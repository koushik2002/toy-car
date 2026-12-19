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

type Stock = {
  product_id: string;
  taken: number;
  sold: number;
  sku: string;
  name: string;
  serial_tracking: boolean;
};
type EventUnit = { product_id: string; serial_code: string };
type Closing = {
  cashCounted: number;
  upiCounted: number;
  cardCounted?: number;
  cardDifference?: number;
  cashDifference: number;
  upiDifference: number;
  note: string;
  countedStock: Record<string, number>;
  returnedSerials?: Record<string, string[]>;
  missingUnits?: EventUnit[];
  missingReason?: string;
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
  | { kind: 'cash-adjustment'; direction: 'in' | 'out'; amountPaise: number; reason: string }
  | { kind: 'stock-release'; serialCode: string; reason: string }
  | {
      kind: 'close';
      cashPaise: number;
      upiPaise: number;
      cardPaise?: number;
      note: string;
      countedStock: Record<string, number>;
      returnedSerials?: Record<string, string[]>;
      missingSerials?: string[];
      missingReason?: string;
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

export async function isEventCashier(client: Pool | PoolClient, eventId: string, sellerId: string) {
  const result = await client.query(
    'SELECT 1 FROM billing_event_sellers WHERE event_id=$1 AND seller_id=$2',
    [eventId, sellerId],
  );
  return Boolean(result.rowCount);
}

async function eventStock(client: PoolClient, id: string) {
  return (
    await client.query<Stock>(
      `SELECT s.*,p.sku,p.name,p.serial_tracking FROM billing_event_stock s JOIN catalogue_products p ON p.id=s.product_id
     WHERE s.event_id=$1 ORDER BY s.product_id`,
      [id],
    )
  ).rows;
}

async function eventUnits(client: PoolClient, id: string) {
  return (
    await client.query<EventUnit>(
      `SELECT product_id,serial_code FROM inventory_units
       WHERE sale_reference=$1 AND state='reserved' ORDER BY product_id,serial_code`,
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
      payment_breakdown: { cash: number; upi: number; card: number } | null;
      subtotal_paise: number;
      shipping_paise: number;
      discount_paise: number;
      tax_paise: number;
      total_paise: number;
      created_at: Date;
    }>(
      `SELECT id,invoice_number,customer_name,payment_method,payment_breakdown,subtotal_paise,shipping_paise,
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
  const cashAdjustments = (
    await client.query<{ id: string; delta_paise: number; reason: string; created_at: Date }>(
      'SELECT id,delta_paise,reason,created_at FROM billing_event_cash_adjustments WHERE event_id=$1 ORDER BY created_at,id',
      [id],
    )
  ).rows;
  const methodSales = (method: 'cash' | 'upi' | 'card') =>
    sales.reduce(
      (sum, sale) =>
        sum +
        (sale.payment_breakdown?.[method] ??
          (sale.payment_method === method ? sale.total_paise : 0)),
      0,
    );
  const cashSales = methodSales('cash');
  const upiSales = methodSales('upi');
  const cardSales = methodSales('card');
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
    cardSales,
    cashExpenses,
    upiExpenses,
    cashAdjustments,
    cashAdjustmentPaise: cashAdjustments.reduce((sum, row) => sum + row.delta_paise, 0),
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
    return {
      event,
      stock: await eventStock(client, id),
      expectedUnits: event.closed_at ? [] : await eventUnits(client, id),
      ...(await eventLedger(client, id, true)),
    };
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
  reason = delta < 0 ? 'Stock taken to event' : 'Unsold stock returned from event',
) {
  const product = (
    await client.query<{ available: number; serial_tracking: boolean }>(
      `UPDATE catalogue_products SET available=available+$2,updated_at=now()
     WHERE id=$1 AND available+$2>=0 AND ($2>0 OR published_at IS NOT NULL OR serial_tracking)
     RETURNING available,serial_tracking`,
      [productId, delta],
    )
  ).rows[0];
  if (!product) conflict('The product does not have enough stock to take to the event.');
  if (serialCodes.length && !product.serial_tracking)
    conflict('This product does not have individual serial labels.');
  if (product.serial_tracking) {
    if (delta < 0 && serialCodes.length !== -delta)
      conflict('Scan every numbered car before taking it to the event.');
    const transfer =
      delta < 0
        ? await client.query(
            `UPDATE inventory_units SET state='reserved',sale_reference=$2
             WHERE product_id=$1 AND state='available' AND serial_code=ANY($3::text[])`,
            [productId, eventId, serialCodes],
          )
        : await client.query(
            `UPDATE inventory_units SET state='available',sale_reference=NULL
             WHERE product_id=$1 AND sale_reference=$2 AND state='reserved'
               AND ($3::text[] IS NULL OR serial_code=ANY($3::text[]))`,
            [productId, eventId, serialCodes.length ? serialCodes : null],
          );
    if (transfer.rowCount !== Math.abs(delta))
      conflict('A serial is unavailable or the physical stock needs to be reconciled.');
  }
  const id = randomUUID();
  await client.query(
    `INSERT INTO inventory_movements(id,product_id,delta,after_available,reason,source_key,actor_id)
     VALUES($1,$2,$3,$4,$5,$6,$7)`,
    [id, productId, delta, product.available, reason, `event:${eventId}:${id}`, actorId],
  );
}

export async function registerEventRoutes(app: FastifyInstance, pool: Pool, auth: IdentityConfig) {
  const roles = ['admin', 'super_admin'] as const;
  app.get('/api/admin/events', { schema: { tags } }, async (request, reply) => {
    const session = await requireIdentityRole(pool, request, reply, auth, [...roles, 'seller']);
    if (!session) return reply;
    if (session.user.role === 'seller') {
      const result = await pool.query(
        `SELECT e.id,e.name,e.event_date::text,e.closed_at FROM billing_events e
         JOIN billing_event_sellers a ON a.event_id=e.id WHERE a.seller_id=$1 AND e.closed_at IS NULL
         ORDER BY e.event_date DESC,e.name`,
        [session.user.id],
      );
      return { items: result.rows };
    }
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
      const session = await requireIdentityRole(pool, request, reply, auth, [...roles, 'seller']);
      if (!session) return reply;
      const seller = session.user.role === 'seller';
      if (seller && !(await isEventCashier(pool, request.params.id, session.user.id)))
        return reply.code(403).send({ error: { message: 'You are not assigned to this event.' } });
      const report = await loadEvent(pool, request.params.id);
      if (!report) return reply.code(404).send({ error: { message: 'Event not found.' } });
      if (seller) {
        const { id, name, event_date, closed_at } = report.event;
        return { event: { id, name, event_date, closed_at }, stock: report.stock };
      }
      const cashiers = await pool.query<{ email: string }>(
        `SELECT u.email FROM billing_event_sellers a JOIN identity_users u ON u.id=a.seller_id
         WHERE a.event_id=$1 AND u.role='seller' ORDER BY u.email`,
        [request.params.id],
      );
      return { ...report, cashiers: cashiers.rows.map((row) => row.email) };
    },
  );
  app.put<{ Params: { id: string }; Body: { email: string; assigned: boolean } }>(
    '/api/admin/events/:id/cashier',
    {
      schema: {
        params,
        body: shape({
          email: { type: 'string', format: 'email', maxLength: 320 },
          assigned: { type: 'boolean' },
        }),
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await lockOpenEvent(client, request.params.id);
        const {
          rows: [seller],
        } = await client.query<{ id: string }>(
          "SELECT id FROM identity_users WHERE lower(email)=lower($1) AND role='seller'",
          [request.body.email],
        );
        if (!seller) conflict('Enter the email of an existing seller account.');
        const values = [request.params.id, seller.id];
        if (request.body.assigned)
          await client.query(
            'INSERT INTO billing_event_sellers(event_id,seller_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
            values,
          );
        else
          await client.query(
            'DELETE FROM billing_event_sellers WHERE event_id=$1 AND seller_id=$2',
            values,
          );
        await client.query(
          `INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,metadata)
         VALUES($1,$2,'event.cashier_assignment',$3,$4,$5)`,
          [
            randomUUID(),
            session.user.id,
            request.params.id,
            request.id,
            JSON.stringify({ sellerId: seller.id, assigned: request.body.assigned }),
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
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const {
          rows: [before],
        } = await client.query<Event>(
          `SELECT ${eventColumns} FROM billing_events WHERE id=$1 FOR UPDATE`,
          [request.params.id],
        );
        if (!before) {
          await client.query('ROLLBACK');
          return reply.code(404).send({ error: { message: 'Event not found.' } });
        }
        const next = {
          name: request.body.name?.trim() || before.name,
          eventDate: request.body.eventDate || before.event_date.slice(0, 10),
          cashFloatPaise: request.body.cashFloatPaise ?? before.cash_float_paise,
          closing: before.closing && {
            ...before.closing,
            cashDifference:
              before.closing.cashDifference +
              before.cash_float_paise -
              (request.body.cashFloatPaise ?? before.cash_float_paise),
          },
        };
        await client.query(
          'UPDATE billing_events SET name=$2,event_date=$3,cash_float_paise=$4,closing=$5 WHERE id=$1',
          [request.params.id, next.name, next.eventDate, next.cashFloatPaise, next.closing],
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
            shape({
              kind: { const: 'cash-adjustment' },
              entryId: uuid,
              direction: { enum: ['in', 'out'] },
              amountPaise: { ...amount, minimum: 1 },
              reason: string(2, 500),
            }),
            shape({
              kind: { const: 'stock-release' },
              entryId: uuid,
              serialCode: string(1, 80),
              reason: string(2, 500),
            }),
            shape(
              {
                kind: { const: 'close' },
                entryId: uuid,
                cashPaise: amount,
                upiPaise: { ...amount, minimum: -amount.maximum },
                cardPaise: amount,
                note: string(0, 500),
                countedStock: {
                  type: 'object',
                  additionalProperties: { type: 'integer', minimum: 0, maximum: 2147483647 },
                },
                returnedSerials: { type: 'object', additionalProperties: serialCodesSchema },
                missingSerials: serialCodesSchema,
                missingReason: string(0, 500),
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
      const owner = session.user.role === 'super_admin';
      if (
        !owner &&
        (b.kind === 'cash-adjustment' ||
          b.kind === 'stock-release' ||
          (b.kind === 'close' && b.missingSerials?.length))
      )
        return reply
          .code(403)
          .send({ error: { message: 'Only the super admin can approve this change.' } });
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
        let auditDetails: Record<string, unknown> = {};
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
          auditDetails =
            b.kind === 'stock' ? { productId: b.productId, quantity: b.quantity } : { items };
        } else if (b.kind === 'expense') {
          if (b.description.trim().length < 2) conflict('Enter an expense description.');
          await client.query(
            'INSERT INTO billing_event_expenses(id,event_id,description,amount_paise,method,created_by) VALUES($1,$2,$3,$4,$5,$6)',
            [b.entryId, id, b.description.trim(), b.amountPaise, b.method, actorId],
          );
        } else if (b.kind === 'cash-adjustment') {
          const reason = b.reason.trim();
          if (reason.length < 2) conflict('Enter a reason for moving cash.');
          const deltaPaise = b.direction === 'in' ? b.amountPaise : -b.amountPaise;
          await client.query(
            'INSERT INTO billing_event_cash_adjustments(id,event_id,delta_paise,reason,created_by) VALUES($1,$2,$3,$4,$5)',
            [b.entryId, id, deltaPaise, reason, actorId],
          );
          auditDetails = { deltaPaise, reason };
        } else if (b.kind === 'stock-release') {
          const reason = b.reason.trim();
          if (reason.length < 2) conflict('Enter a reason for correcting event stock.');
          const serial = b.serialCode.trim().toUpperCase();
          const unit = (await eventUnits(client, id)).find(
            (item) => item.serial_code.toUpperCase() === serial,
          );
          if (!unit) conflict('Scan an unsold car from this event.');
          const row = (await eventStock(client, id)).find(
            (item) => item.product_id === unit.product_id,
          );
          if (!row || row.taken <= row.sold) conflict('This car has no remaining event stock.');
          await moveStock(
            client,
            id,
            unit.product_id,
            1,
            actorId,
            [unit.serial_code],
            'Event stock correction',
          );
          if (row.taken === 1)
            await client.query(
              'DELETE FROM billing_event_stock WHERE event_id=$1 AND product_id=$2',
              [id, unit.product_id],
            );
          else
            await client.query(
              'UPDATE billing_event_stock SET taken=taken-1 WHERE event_id=$1 AND product_id=$2',
              [id, unit.product_id],
            );
          auditDetails = { serialCode: unit.serial_code, productId: unit.product_id, reason };
        } else {
          const stock = await eventStock(client, id);
          if (
            Object.keys(b.countedStock).length !== stock.length ||
            stock.some(
              (row) =>
                !Object.hasOwn(b.countedStock, row.product_id) ||
                b.countedStock[row.product_id] > row.taken - row.sold,
            )
          )
            conflict('Count and reconcile every unsold product before closing.');
          const expectedUnits = await eventUnits(client, id);
          if (
            stock.some(
              (row) =>
                row.serial_tracking &&
                b.countedStock[row.product_id] !==
                  (b.returnedSerials?.[row.product_id]?.length || 0),
            )
          )
            conflict('Scan every numbered car that came back before closing.');
          const unitsByCode = new Map(
            expectedUnits.map((unit) => [unit.serial_code, unit.product_id]),
          );
          for (const [productId, codes] of Object.entries(b.returnedSerials || {})) {
            if (!codes.length || b.countedStock[productId] !== codes.length)
              conflict('Scan every returned car for each model counted by barcode.');
            if (codes.some((code) => unitsByCode.get(code) !== productId))
              conflict('A scanned return is no longer reserved for this event.');
          }
          const shortages = new Map(
            stock
              .filter((row) => b.countedStock[row.product_id] < row.taken - row.sold)
              .map((row) => [row.product_id, row]),
          );
          if (shortages.size && !owner)
            conflict('Ask the super admin to review missing cars before closing.');
          const returned = new Set(Object.values(b.returnedSerials || {}).flat());
          const missingUnits = expectedUnits.filter(
            (unit) => shortages.has(unit.product_id) && !returned.has(unit.serial_code),
          );
          const missingReason = b.missingReason?.trim() || '';
          const confirmed = new Set(b.missingSerials);
          if (shortages.size) {
            for (const [productId, row] of shortages) {
              const counted = b.countedStock[productId];
              if (!row.serial_tracking || (b.returnedSerials?.[productId]?.length || 0) !== counted)
                conflict('Scan every returned car for each model with missing pieces.');
              if (
                missingUnits.filter((unit) => unit.product_id === productId).length !==
                row.taken - row.sold - counted
              )
                conflict('Reserved stock has changed. Review the packing list again.');
            }
            if (missingReason.length < 2) conflict('Enter a reason for the missing cars.');
          }
          if (
            confirmed.size !== missingUnits.length ||
            missingUnits.some((unit) => !confirmed.has(unit.serial_code))
          )
            conflict('Review and confirm the exact missing serials before closing.');
          const { cashSales, upiSales, cardSales, cashExpenses, upiExpenses, cashAdjustmentPaise } =
            await eventLedger(client, id);
          const cashDifference =
            b.cashPaise - (event.cash_float_paise + cashSales - cashExpenses + cashAdjustmentPaise);
          const upiDifference = b.upiPaise - (upiSales - upiExpenses);
          if (cardSales && b.cardPaise === undefined)
            conflict('Enter the actual card total before closing.');
          const cardDifference = (b.cardPaise ?? 0) - cardSales;
          if ((cashDifference || upiDifference || cardDifference) && !b.note.trim())
            conflict('Explain the payment difference before closing.');
          if (missingUnits.length) {
            const updated = await client.query(
              `UPDATE inventory_units SET state='missing' WHERE state='reserved' AND sale_reference=$1
               AND serial_code=ANY($2::text[])`,
              [id, missingUnits.map((unit) => unit.serial_code)],
            );
            if (updated.rowCount !== missingUnits.length)
              conflict('Reserved stock has changed. Review the missing cars again.');
          }
          for (const row of stock) {
            const count = b.countedStock[row.product_id];
            if (count) await moveStock(client, id, row.product_id, count, actorId);
          }
          const closing = {
            cashSales,
            upiSales,
            cardSales,
            cardCounted: b.cardPaise ?? 0,
            cardDifference,
            cashExpenses,
            upiExpenses,
            cashCounted: b.cashPaise,
            upiCounted: b.upiPaise,
            cashDifference,
            upiDifference,
            note: b.note.trim(),
            countedStock: b.countedStock,
            returnedSerials: b.returnedSerials ?? {},
            ...(missingUnits.length ? { missingUnits, missingReason } : {}),
          };
          await client.query(
            'UPDATE billing_events SET closing=$2,closed_at=now(),closed_by=$3 WHERE id=$1',
            [id, JSON.stringify(closing), actorId],
          );
          if (missingUnits.length) auditDetails = { missingUnits, missingReason };
        }
        await client.query(
          'INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,metadata) VALUES($1,$2,$3,$4,$5,$6)',
          [b.entryId, actorId, `event.${b.kind}`, id, request.id, JSON.stringify(auditDetails)],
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
