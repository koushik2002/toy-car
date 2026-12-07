import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { requireIdentityRole, type IdentityConfig } from '../identity/routes.js';

import { renderEventReport } from './event-report.js';

const tags = ['Events'];
const uuid = { type: 'string', format: 'uuid' };
const amount = { type: 'integer', minimum: 0, maximum: 100000000 };
const quantity = { type: 'integer', minimum: 1, maximum: 10000 };
const string = (minLength: number, maxLength: number) => ({
  type: 'string',
  minLength,
  maxLength,
  ...(minLength ? { pattern: '\\S' } : {}),
});
const shape = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const params = shape({ id: uuid });
const eventColumns =
  'id,name,event_date::text AS event_date,cash_float_paise,created_by,created_at,closed_by,closed_at,closing';

type Stock = { product_id: string; taken: number; sold: number; sku: string; name: string };
type Closing = {
  cashCounted: number;
  upiCounted: number;
  cashDifference: number;
  upiDifference: number;
  note: string;
  countedStock: Record<string, number>;
};
type Event = {
  id: string;
  name: string;
  event_date: string;
  cash_float_paise: number;
  closed_at: Date | null;
  closing: Closing | null;
};
type SaleItem = {
  sku: string;
  name: string;
  quantity: number;
  unit_price_paise: number;
  line_total_paise: number;
};
type StockEntry = { productId: string; quantity: number; serialCodes?: string[] };
type Action =
  | ({ kind: 'stock' } & StockEntry)
  | { kind: 'stock-batch'; items: StockEntry[] }
  | { kind: 'expense'; description: string; amountPaise: number; method: 'cash' | 'upi' }
  | {
      kind: 'close';
      cashPaise: number;
      upiPaise: number;
      note: string;
      countedStock: Record<string, number>;
      returnedSerials?: Record<string, string[]>;
    };

function conflict(message: string): never {
  throw Object.assign(new Error(message), { statusCode: 409 });
}

const serialCodesSchema = {
  type: 'array',
  maxItems: 10000,
  uniqueItems: true,
  items: { type: 'string', minLength: 1, maxLength: 80 },
};

export async function lockOpenEvent(client: PoolClient, id: string) {
  const result = await client.query<Event>('SELECT * FROM billing_events WHERE id=$1 FOR UPDATE', [
    id,
  ]);
  if (!result.rows[0] || result.rows[0].closed_at) conflict('Choose an open event.');
  return result.rows[0];
}

async function eventStock(client: PoolClient, id: string) {
  return (
    await client.query<Stock>(
      `SELECT s.*,p.sku,p.name FROM billing_event_stock s JOIN catalogue_products p ON p.id=s.product_id
     WHERE s.event_id=$1 ORDER BY s.product_id`,
      [id],
    )
  ).rows;
}

async function eventLedger(client: PoolClient, id: string, includeItems = false) {
  const sales = (
    await client.query<{
      id: string;
      invoice_number: string;
      customer_name: string;
      payment_method: string;
      subtotal_paise: number;
      shipping_paise: number;
      discount_paise: number;
      tax_paise: number;
      total_paise: number;
      created_at: Date;
    }>(
      `SELECT id,invoice_number,customer_name,payment_method,subtotal_paise,shipping_paise,
        discount_paise,tax_paise,total_paise,created_at
     FROM billing_invoices WHERE event_id=$1 ORDER BY created_at,id`,
      [id],
    )
  ).rows;
  const expenses = (
    await client.query<{
      id: string;
      description: string;
      method: string;
      amount_paise: number;
      created_at: Date;
      created_by: string;
    }>('SELECT * FROM billing_event_expenses WHERE event_id=$1 ORDER BY created_at,id', [id])
  ).rows;
  const cashSales = sales.reduce(
    (sum, sale) => sum + (sale.payment_method === 'cash' ? sale.total_paise : 0),
    0,
  );
  const upiSales = sales.reduce(
    (sum, sale) => sum + (sale.payment_method === 'upi' ? sale.total_paise : 0),
    0,
  );
  const cashExpenses = expenses.reduce(
    (sum, row) => sum + (row.method === 'cash' ? row.amount_paise : 0),
    0,
  );
  const upiExpenses = expenses.reduce(
    (sum, row) => sum + (row.method === 'upi' ? row.amount_paise : 0),
    0,
  );
  const itemsBySale = new Map<string, SaleItem[]>();
  if (includeItems && sales.length) {
    const { rows } = await client.query<SaleItem & { invoice_id: string }>(
      `SELECT l.invoice_id,l.sku,l.name,l.quantity,l.unit_price_paise,l.line_total_paise
       FROM billing_invoice_items l JOIN billing_invoices i ON i.id=l.invoice_id
       WHERE i.event_id=$1 ORDER BY l.invoice_id,l.id`,
      [id],
    );
    for (const { invoice_id, ...item } of rows) {
      const items = itemsBySale.get(invoice_id) || [];
      items.push(item);
      itemsBySale.set(invoice_id, items);
    }
  }
  return {
    sales: sales.map((sale) => ({ ...sale, items: itemsBySale.get(sale.id) || [] })),
    expenses,
    cashSales,
    upiSales,
    cashExpenses,
    upiExpenses,
  };
}

async function loadEvent(pool: Pool, id: string) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const {
      rows: [event],
    } = await client.query<Event>(`SELECT ${eventColumns} FROM billing_events WHERE id=$1`, [id]);
    if (!event) return null;
    return { event, stock: await eventStock(client, id), ...(await eventLedger(client, id, true)) };
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

export type EventReport = NonNullable<Awaited<ReturnType<typeof loadEvent>>>;

async function moveStock(
  client: PoolClient,
  eventId: string,
  productId: string,
  delta: number,
  actorId: string,
  serialCodes: string[] = [],
) {
  const product = (
    await client.query<{ available: number; serial_tracking: boolean }>(
      `UPDATE catalogue_products SET available=available+$2,updated_at=now()
     WHERE id=$1 AND available+$2>=0 AND ($2>0 OR published_at IS NOT NULL)
     RETURNING available,serial_tracking`,
      [productId, delta],
    )
  ).rows[0];
  if (!product) conflict('The product does not have enough stock to take to the event.');
  if (serialCodes.length && !product.serial_tracking)
    conflict('This product does not have individual serial labels.');
  if (product.serial_tracking) {
    if (delta < 0 && serialCodes.length > -delta)
      conflict('There are more scanned serials than the event quantity.');
    let exactIds: string[] = [];
    if (delta < 0 && serialCodes.length) {
      const exact = await client.query<{ id: string }>(
        `SELECT id FROM inventory_units WHERE product_id=$1 AND state='available'
          AND serial_code=ANY($2::text[]) ORDER BY id FOR UPDATE`,
        [productId, serialCodes],
      );
      if (exact.rowCount !== serialCodes.length)
        conflict('A scanned serial is frozen, sold, reserved, or belongs to another product.');
      exactIds = exact.rows.map((unit) => unit.id);
      await client.query(
        "UPDATE inventory_units SET state='reserved',sale_reference=$2 WHERE id=ANY($1::uuid[])",
        [exactIds, eventId],
      );
    }
    const remaining = delta < 0 ? -delta - exactIds.length : 0;
    const transfer =
      delta < 0
        ? remaining
          ? await client.query(
              `UPDATE inventory_units SET state='reserved',sale_reference=$2
               WHERE id IN (SELECT id FROM inventory_units WHERE product_id=$1 AND state='available'
                 AND NOT(id=ANY($4::uuid[])) ORDER BY created_at,id LIMIT $3 FOR UPDATE)`,
              [productId, eventId, remaining, exactIds],
            )
          : { rowCount: 0 }
        : await client.query(
            `UPDATE inventory_units SET state='available',sale_reference=NULL
             WHERE product_id=$1 AND sale_reference=$2 AND state='reserved'`,
            [productId, eventId],
          );
    if ((transfer.rowCount || 0) + exactIds.length !== Math.abs(delta))
      conflict('Serial stock needs to be reconciled.');
  }
  const id = randomUUID();
  await client.query(
    `INSERT INTO inventory_movements(id,product_id,delta,after_available,reason,source_key,actor_id)
     VALUES($1,$2,$3,$4,$5,$6,$7)`,
    [
      id,
      productId,
      delta,
      product.available,
      delta < 0 ? 'Stock taken to event' : 'Unsold stock returned from event',
      `event:${eventId}:${id}`,
      actorId,
    ],
  );
}

export async function registerEventRoutes(app: FastifyInstance, pool: Pool, auth: IdentityConfig) {
  const roles = ['admin', 'super_admin'] as const;
  app.get('/api/admin/events', { schema: { tags } }, async (request, reply) => {
    if (!(await requireIdentityRole(pool, request, reply, auth, [...roles]))) return reply;
    const result = await pool.query(
      `SELECT ${eventColumns} FROM billing_events
       ORDER BY closed_at IS NULL DESC,event_date DESC,created_at DESC`,
    );
    return { items: result.rows };
  });
  app.post<{ Body: { id: string; name: string; eventDate: string; cashFloatPaise: number } }>(
    '/api/admin/events',
    {
      schema: {
        tags,
        body: shape({
          id: uuid,
          name: string(2, 120),
          eventDate: { type: 'string', format: 'date' },
          cashFloatPaise: amount,
        }),
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...roles]);
      if (!session) return reply;
      const b = request.body;
      if (b.name.trim().length < 2)
        return reply.code(400).send({ error: { message: 'Enter an event name.' } });
      await pool.query(
        `WITH created AS (
           INSERT INTO billing_events(id,name,event_date,cash_float_paise,created_by)
           VALUES($1,$2,$3,$4,$5) ON CONFLICT(id) DO NOTHING RETURNING id
         )
         INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id)
         SELECT $6,$5,'event.created',id,$7 FROM created`,
        [
          b.id,
          b.name.trim(),
          b.eventDate,
          b.cashFloatPaise,
          session.user.id,
          randomUUID(),
          request.id,
        ],
      );
      return reply.code(201).send({ id: b.id });
    },
  );
  app.get<{ Params: { id: string } }>(
    '/api/admin/events/:id',
    { schema: { tags, params } },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, [...roles]))) return reply;
      const report = await loadEvent(pool, request.params.id);
      if (!report) return reply.code(404).send({ error: { message: 'Event not found.' } });
      return report;
    },
  );
  app.patch<{
    Params: { id: string };
    Body: { name?: string; eventDate?: string; cashFloatPaise?: number };
  }>(
    '/api/admin/events/:id',
    {
      schema: {
        tags,
        params,
        body: {
          type: 'object',
          additionalProperties: false,
          minProperties: 1,
          properties: {
            name: string(2, 120),
            eventDate: { type: 'string', format: 'date' },
            cashFloatPaise: amount,
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const current = await pool.query<Event>(
        `SELECT ${eventColumns} FROM billing_events WHERE id=$1`,
        [request.params.id],
      );
      if (!current.rowCount)
        return reply.code(404).send({ error: { message: 'Event not found.' } });
      const before = current.rows[0];
      const next = {
        name: request.body.name?.trim() || before.name,
        eventDate: request.body.eventDate || before.event_date.slice(0, 10),
        cashFloatPaise: request.body.cashFloatPaise ?? before.cash_float_paise,
      };
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          'UPDATE billing_events SET name=$2,event_date=$3,cash_float_paise=$4 WHERE id=$1',
          [request.params.id, next.name, next.eventDate, next.cashFloatPaise],
        );
        await client.query(
          `INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,metadata)
           VALUES($1,$2,'event.edited',$3,$4,$5)`,
          [
            randomUUID(),
            session.user.id,
            request.params.id,
            request.id,
            JSON.stringify({ before, after: next }),
          ],
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
      return { saved: true };
    },
  );
  app.get<{ Params: { id: string } }>(
    '/api/admin/events/:id/report.pdf',
    { schema: { tags, params } },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, [...roles]))) return reply;
      const report = await loadEvent(pool, request.params.id);
      if (!report) return reply.code(404).send({ error: { message: 'Event not found.' } });
      return reply
        .header('Cache-Control', 'private, no-store')
        .header(
          'Content-Disposition',
          `attachment; filename="tiny-kars-event-${report.event.id}.pdf"`,
        )
        .type('application/pdf')
        .send(renderEventReport(report));
    },
  );
  app.post<{ Params: { id: string }; Body: Action & { entryId: string } }>(
    '/api/admin/events/:id/entries',
    {
      schema: {
        tags,
        params,
        body: {
          oneOf: [
            shape(
              {
                kind: { const: 'stock' },
                entryId: uuid,
                productId: uuid,
                quantity,
                serialCodes: serialCodesSchema,
              },
              ['kind', 'entryId', 'productId', 'quantity'],
            ),
            shape({
              kind: { const: 'stock-batch' },
              entryId: uuid,
              items: {
                type: 'array',
                minItems: 1,
                maxItems: 100,
                items: shape({ productId: uuid, quantity, serialCodes: serialCodesSchema }),
              },
            }),
            shape({
              kind: { const: 'expense' },
              entryId: uuid,
              description: string(2, 200),
              amountPaise: { ...amount, minimum: 1 },
              method: { enum: ['cash', 'upi'] },
            }),
            shape(
              {
                kind: { const: 'close' },
                entryId: uuid,
                cashPaise: amount,
                upiPaise: { ...amount, minimum: -amount.maximum },
                note: string(0, 500),
                countedStock: {
                  type: 'object',
                  additionalProperties: { type: 'integer', minimum: 0, maximum: 2147483647 },
                },
                returnedSerials: { type: 'object', additionalProperties: serialCodesSchema },
              },
              ['kind', 'entryId', 'cashPaise', 'upiPaise', 'note', 'countedStock'],
            ),
          ],
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...roles]);
      if (!session) return reply;
      const b = request.body;
      const id = request.params.id;
      const actorId = session.user.id;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        // Lock before looking up the retry key so submissions and closure are serialized.
        const current = await client.query('SELECT id FROM billing_events WHERE id=$1 FOR UPDATE', [
          id,
        ]);
        if (!current.rowCount) conflict('Event not found.');
        const prior = await client.query(
          'SELECT id FROM identity_audit_log WHERE id=$1 AND entity_id=$2',
          [b.entryId, id],
        );
        if (prior.rowCount) return { saved: true };
        const event = await lockOpenEvent(client, id);
        if (b.kind === 'stock' || b.kind === 'stock-batch') {
          const items = b.kind === 'stock' ? [b] : b.items;
          for (const item of [...items].sort((a, b) => a.productId.localeCompare(b.productId))) {
            if (b.kind === 'stock-batch' && item.serialCodes?.length !== item.quantity)
              conflict('Scan one unique serial for each car in the batch.');
            await moveStock(
              client,
              id,
              item.productId,
              -item.quantity,
              actorId,
              item.serialCodes || [],
            );
            await client.query(
              `INSERT INTO billing_event_stock(event_id,product_id,taken) VALUES($1,$2,$3)
               ON CONFLICT(event_id,product_id) DO UPDATE SET taken=billing_event_stock.taken+excluded.taken`,
              [id, item.productId, item.quantity],
            );
          }
        } else if (b.kind === 'expense') {
          if (b.description.trim().length < 2) conflict('Enter an expense description.');
          await client.query(
            'INSERT INTO billing_event_expenses(id,event_id,description,amount_paise,method,created_by) VALUES($1,$2,$3,$4,$5,$6)',
            [b.entryId, id, b.description.trim(), b.amountPaise, b.method, actorId],
          );
        } else {
          const stock = await eventStock(client, id);
          if (
            Object.keys(b.countedStock).length !== stock.length ||
            stock.some((row) => b.countedStock[row.product_id] !== row.taken - row.sold)
          )
            conflict('Count and reconcile every unsold product before closing.');
          for (const [productId, codes] of Object.entries(b.returnedSerials || {})) {
            if (!codes.length || b.countedStock[productId] !== codes.length)
              conflict('Scan every returned car for each model counted by barcode.');
            const exact = await client.query(
              `SELECT id FROM inventory_units
               WHERE product_id::text=$1 AND sale_reference=$2 AND state='reserved'
                 AND serial_code=ANY($3::text[])`,
              [productId, id, codes],
            );
            if (exact.rowCount !== codes.length)
              conflict('A scanned return is no longer reserved for this event.');
          }
          const { cashSales, upiSales, cashExpenses, upiExpenses } = await eventLedger(client, id);
          const cashDifference = b.cashPaise - (event.cash_float_paise + cashSales - cashExpenses);
          const upiDifference = b.upiPaise - (upiSales - upiExpenses);
          if ((cashDifference || upiDifference) && !b.note.trim())
            conflict('Explain the payment difference before closing.');
          for (const row of stock)
            if (row.taken > row.sold)
              await moveStock(client, id, row.product_id, row.taken - row.sold, actorId);
          const closing = {
            cashSales,
            upiSales,
            cashExpenses,
            upiExpenses,
            cashCounted: b.cashPaise,
            upiCounted: b.upiPaise,
            cashDifference,
            upiDifference,
            note: b.note.trim(),
            countedStock: b.countedStock,
          };
          await client.query(
            'UPDATE billing_events SET closing=$2,closed_at=now(),closed_by=$3 WHERE id=$1',
            [id, JSON.stringify(closing), actorId],
          );
        }
        await client.query(
          'INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,metadata) VALUES($1,$2,$3,$4,$5,$6)',
          [
            b.entryId,
            actorId,
            `event.${b.kind}`,
            id,
            request.id,
            JSON.stringify(
              b.kind === 'stock'
                ? { productId: b.productId, quantity: b.quantity }
                : b.kind === 'stock-batch'
                  ? { items: b.items }
                  : {},
            ),
          ],
        );
        await client.query('COMMIT');
        return { saved: true };
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    },
  );
}
