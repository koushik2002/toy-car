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
/** Free text that may be blank or missing. */
const optionalText = (maxLength: number) => ({ type: ['string', 'null'], maxLength });
const customFieldsSchema = {
  type: 'object',
  maxProperties: 30,
  propertyNames: { pattern: '^[A-Za-z0-9_-]{1,80}$' },
  additionalProperties: { type: 'string', maxLength: 500 },
};

const scopeTables = {
  events: 'billing_events',
  stock: 'billing_event_stock',
  expenses: 'billing_event_expenses',
} as const;
type Scope = keyof typeof scopeTables;
type CustomFields = Record<string, string>;
/** Merges edited values into stored ones; a blank value removes the key. */
function mergeFields(stored: CustomFields | null, edits: CustomFields) {
  const next = { ...stored, ...edits };
  for (const key of Object.keys(next)) if (!next[key].trim()) delete next[key];
  return next;
}
const shape = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const scopeParams = shape({ scope: { enum: ['events', 'stock', 'expenses'] } });
const params = shape({ id: uuid });
const eventColumns =
  'id,name,event_date::text AS event_date,cash_float_paise,created_by,created_at,closed_by,closed_at,closing,custom_fields';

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
  uncounted?: string[];
  countedStock: Record<string, number>;
  returnedSerials?: Record<string, string[]>;
  missingUnits?: EventUnit[];
  missingReason?: string;
};
type Event = {
  id: string;
  name: string | null;
  event_date: string | null;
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
type StockEntry = {
  productId: string;
  quantity: number;
  serialCodes?: string[];
  customFields?: CustomFields;
};
type Action =
  | ({ kind: 'stock' } & StockEntry)
  | { kind: 'stock-batch'; items: StockEntry[] }
  | {
      kind: 'expense';
      description?: string | null;
      amountPaise: number;
      method: 'cash' | 'upi';
      customFields?: CustomFields;
    }
  | {
      kind: 'cash-adjustment';
      direction: 'in' | 'out';
      amountPaise: number;
      reason?: string | null;
    }
  | { kind: 'stock-release'; serialCode: string; reason?: string | null }
  | { kind: 'stock-remove'; productId: string; reason?: string | null }
  | {
      kind: 'close';
      cashPaise?: number | null;
      upiPaise?: number | null;
      cardPaise?: number | null;
      note?: string | null;
      countedStock: Record<string, number>;
      returnedSerials?: Record<string, string[]>;
      missingSerials?: string[];
      missingReason?: string | null;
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

type SheetColumn = {
  id: string;
  label: string;
  type: 'text' | 'number' | 'date';
  visible: boolean;
};
type SheetSettings = { columns: SheetColumn[]; hidden: string[] };
async function sheetSettings(client: Pool | PoolClient, scope: Scope): Promise<SheetSettings> {
  const { rows } = await client.query<{ settings: Partial<SheetSettings> }>(
    'SELECT settings FROM billing_event_sheet_settings WHERE scope=$1',
    [scope],
  );
  return { columns: rows[0]?.settings.columns ?? [], hidden: rows[0]?.settings.hidden ?? [] };
}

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

type CarRow = {
  key: string;
  productId: string;
  unitId: string | null;
  barcode: string;
  sku: string;
  name: string;
  brand: string;
  scale: string;
  pricePaise: number;
  quantity: number;
  sold: number;
  status: 'at_event' | 'sold' | 'returned' | 'missing';
  invoiceId: string | null;
  invoiceNumber: string | null;
  customFields: CustomFields;
};

/** Every car of an event, one row each (models without numbered units are one row with a quantity). */
async function eventCars(client: Pool | PoolClient, id: string): Promise<CarRow[] | null> {
  const {
    rows: [event],
  } = await client.query<{ closed_at: Date | null; closing: Closing | null }>(
    'SELECT closed_at,closing FROM billing_events WHERE id=$1',
    [id],
  );
  if (!event) return null;
  const returned = Object.values(event.closing?.returnedSerials ?? {}).flat();
  const missing = (event.closing?.missingUnits ?? []).map((unit) => unit.serial_code);
  const { rows: units } = await client.query<{
    unit_id: string;
    serial_code: string;
    state: string;
    product_id: string;
    sku: string;
    name: string;
    brand: string;
    scale: string;
    price_paise: number;
    invoice_id: string | null;
    invoice_number: string | null;
    custom_fields: CustomFields | null;
  }>(
    `SELECT u.id AS unit_id,u.serial_code,u.state,p.id AS product_id,p.sku,p.name,p.brand,p.scale,p.price_paise,
       s.invoice_id,s.invoice_number,st.custom_fields
     FROM inventory_units u JOIN catalogue_products p ON p.id=u.product_id
     LEFT JOIN LATERAL (
       SELECT i.id AS invoice_id,i.invoice_number FROM billing_invoice_item_units iu
       JOIN billing_invoice_items it ON it.id=iu.invoice_item_id
       JOIN billing_invoices i ON i.id=it.invoice_id
       WHERE iu.unit_id=u.id AND i.event_id=$1 AND u.state='sold' AND u.sale_reference=i.invoice_number
       ORDER BY i.created_at DESC LIMIT 1
     ) s ON true
     LEFT JOIN billing_event_stock st ON st.event_id=$1 AND st.product_id=u.product_id
     WHERE (u.sale_reference=$1::text AND u.state IN ('reserved','missing'))
        OR s.invoice_id IS NOT NULL
        OR u.serial_code=ANY($2::text[])
     ORDER BY p.name,u.serial_code`,
    [id, [...returned, ...missing]],
  );
  const returnedSet = new Set(returned);
  const cars: CarRow[] = units.map((unit) => ({
    key: unit.unit_id,
    productId: unit.product_id,
    unitId: unit.unit_id,
    barcode: unit.serial_code,
    sku: unit.sku,
    name: unit.name,
    brand: unit.brand,
    scale: unit.scale,
    pricePaise: unit.price_paise,
    quantity: 1,
    sold: unit.invoice_id ? 1 : 0,
    status: unit.invoice_id
      ? 'sold'
      : !event.closed_at
        ? 'at_event'
        : returnedSet.has(unit.serial_code)
          ? 'returned'
          : 'missing',
    invoiceId: unit.invoice_id,
    invoiceNumber: unit.invoice_number,
    customFields: unit.custom_fields ?? {},
  }));
  const { rows: loose } = await client.query<{
    product_id: string;
    taken: number;
    sold: number;
    sku: string;
    name: string;
    brand: string;
    scale: string;
    price_paise: number;
    custom_fields: CustomFields | null;
  }>(
    `SELECT s.product_id,s.taken,s.sold,s.custom_fields,p.sku,p.name,p.brand,p.scale,p.price_paise
     FROM billing_event_stock s JOIN catalogue_products p ON p.id=s.product_id
     WHERE s.event_id=$1 AND NOT p.serial_tracking ORDER BY p.name`,
    [id],
  );
  for (const line of loose)
    cars.push({
      key: line.product_id,
      productId: line.product_id,
      unitId: null,
      barcode: line.sku,
      sku: line.sku,
      name: line.name,
      brand: line.brand,
      scale: line.scale,
      pricePaise: line.price_paise,
      quantity: line.taken,
      sold: line.sold,
      status: line.sold >= line.taken ? 'sold' : event.closed_at ? 'returned' : 'at_event',
      invoiceId: null,
      invoiceNumber: null,
      customFields: line.custom_fields ?? {},
    });
  return cars;
}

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
         ORDER BY e.event_date DESC NULLS LAST,e.name`,
        [session.user.id],
      );
      return { items: result.rows };
    }
    const result = await pool.query(
      `SELECT ${eventColumns},
         COALESCE((SELECT sum(taken)::int FROM billing_event_stock WHERE event_id=billing_events.id),0) AS cars_taken,
         COALESCE((SELECT sum(total_paise)::int FROM billing_invoices WHERE event_id=billing_events.id),0) AS sales_paise
       FROM billing_events
       ORDER BY closed_at IS NULL DESC,event_date DESC NULLS LAST,created_at DESC`,
    );
    return { items: result.rows };
  });
  app.post<{
    Body: {
      id: string;
      name?: string | null;
      eventDate?: string | null;
      cashFloatPaise?: number;
      customFields?: CustomFields;
    };
  }>(
    '/api/admin/events',
    {
      schema: {
        tags,
        body: shape(
          {
            id: uuid,
            name: optionalText(120),
            eventDate: { type: ['string', 'null'], format: 'date' },
            cashFloatPaise: amount,
            customFields: customFieldsSchema,
          },
          ['id'],
        ),
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...roles]);
      if (!session) return reply;
      const b = request.body;
      await pool.query(
        `WITH created AS (
           INSERT INTO billing_events(id,name,event_date,cash_float_paise,created_by,custom_fields)
           VALUES($1,$2,$3,$4,$5,$8) ON CONFLICT(id) DO NOTHING RETURNING id
         )
         INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id)
         SELECT $6,$5,'event.created',id,$7 FROM created`,
        [
          b.id,
          b.name?.trim() || null,
          b.eventDate || null,
          b.cashFloatPaise ?? 0,
          session.user.id,
          randomUUID(),
          request.id,
          JSON.stringify(mergeFields(null, b.customFields ?? {})),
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
  app.get<{ Params: { id: string } }>(
    '/api/admin/events/:id/units',
    { schema: { tags, params } },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, [...roles]))) return reply;
      const items = await eventCars(pool, request.params.id);
      if (!items) return reply.code(404).send({ error: { message: 'Event not found.' } });
      return reply.header('Cache-Control', 'no-store').send({ items });
    },
  );
  app.get<{ Params: { id: string }; Querystring: { q: string } }>(
    '/api/admin/events/:id/find',
    {
      schema: {
        tags,
        params,
        querystring: shape({ q: string(1, 100) }),
      },
    },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, [...roles]))) return reply;
      const query = request.query.q.trim();
      const columns =
        'p.id AS "productId",p.sku,p.name,p.brand,p.scale,p.price_paise AS "pricePaise",p.serial_tracking AS "serialTracking"';
      const unit = await pool.query(
        `SELECT ${columns},u.id AS "unitId",u.serial_code AS barcode,u.state,u.sale_reference AS "saleReference"
         FROM inventory_units u JOIN catalogue_products p ON p.id=u.product_id
         WHERE upper(u.serial_code)=upper($1) LIMIT 1`,
        [query],
      );
      if (unit.rowCount)
        return reply.header('Cache-Control', 'no-store').send({ unit: unit.rows[0], products: [] });
      const contains = `%${query.replace(/[\\%_]/g, '\\$&')}%`;
      const products = await pool.query(
        `SELECT ${columns},p.available FROM catalogue_products p
         WHERE p.published_at IS NOT NULL AND (p.sku ILIKE $1 ESCAPE '\\' OR p.name ILIKE $1 ESCAPE '\\')
         ORDER BY CASE WHEN upper(p.sku)=upper($2) THEN 0 ELSE 1 END,p.name,p.id LIMIT 12`,
        [contains, query],
      );
      return reply.header('Cache-Control', 'no-store').send({ products: products.rows });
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
    Body: {
      name?: string | null;
      eventDate?: string | null;
      cashFloatPaise?: number;
      customFields?: CustomFields;
    };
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
            name: optionalText(120),
            eventDate: { type: ['string', 'null'], format: 'date' },
            cashFloatPaise: amount,
            customFields: customFieldsSchema,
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
        const given = (key: 'name' | 'eventDate') => Object.hasOwn(request.body, key);
        const next = {
          name: given('name') ? request.body.name?.trim() || null : before.name,
          eventDate: given('eventDate')
            ? request.body.eventDate || null
            : (before.event_date?.slice(0, 10) ?? null),
          customFields: request.body.customFields
            ? mergeFields(
                (before as unknown as { custom_fields: CustomFields }).custom_fields,
                request.body.customFields,
              )
            : (before as unknown as { custom_fields: CustomFields }).custom_fields,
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
          'UPDATE billing_events SET name=$2,event_date=$3,cash_float_paise=$4,closing=$5,custom_fields=$6 WHERE id=$1',
          [
            request.params.id,
            next.name,
            next.eventDate,
            next.cashFloatPaise,
            next.closing,
            JSON.stringify(next.customFields),
          ],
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
  app.delete<{ Params: { id: string } }>(
    '/api/admin/events/:id',
    { schema: { tags, params } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const found = await client.query('SELECT id FROM billing_events WHERE id=$1 FOR UPDATE', [
          request.params.id,
        ]);
        if (!found.rowCount) {
          await client.query('ROLLBACK');
          return reply.code(404).send({ error: { message: 'Event not found.' } });
        }
        const used = await client.query(
          `SELECT (SELECT count(*) FROM billing_event_stock WHERE event_id=$1)
                + (SELECT count(*) FROM billing_invoices WHERE event_id=$1)
                + (SELECT count(*) FROM billing_event_expenses WHERE event_id=$1)
                + (SELECT count(*) FROM billing_event_cash_adjustments WHERE event_id=$1) AS n`,
          [request.params.id],
        );
        if (Number(used.rows[0].n))
          conflict('This event already has stock, bills, expenses or cash entries, so it is kept.');
        await client.query('DELETE FROM billing_event_sellers WHERE event_id=$1', [
          request.params.id,
        ]);
        await client.query('DELETE FROM billing_events WHERE id=$1', [request.params.id]);
        await client.query(
          `INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id)
           VALUES($1,$2,'event.deleted',$3,$4)`,
          [randomUUID(), session.user.id, request.params.id, request.id],
        );
        await client.query('COMMIT');
        return { deleted: true };
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
  );
  app.get<{ Params: { scope: Scope } }>(
    '/api/admin/event-columns/:scope',
    { schema: { tags, params: scopeParams } },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, [...roles]))) return reply;
      return reply
        .header('Cache-Control', 'no-store')
        .send(await sheetSettings(pool, request.params.scope));
    },
  );
  app.put<{ Params: { scope: Scope }; Body: SheetSettings }>(
    '/api/admin/event-columns/:scope',
    {
      schema: {
        tags,
        params: scopeParams,
        body: shape({
          columns: {
            type: 'array',
            maxItems: 30,
            items: shape({
              id: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,80}$' },
              label: { type: 'string', minLength: 1, maxLength: 60, pattern: '\\S' },
              type: { enum: ['text', 'number', 'date'] },
              visible: { type: 'boolean' },
            }),
          },
          hidden: { type: 'array', maxItems: 60, items: { type: 'string', maxLength: 80 } },
        }),
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...roles]);
      if (!session) return reply;
      const scope = request.params.scope;
      const columns = request.body.columns.map((column) => ({
        ...column,
        label: column.label.trim().replace(/\s+/g, ' '),
      }));
      if (new Set(columns.map((column) => column.id)).size !== columns.length)
        return reply.code(400).send({ error: { message: 'Column IDs must be unique.' } });
      if (new Set(columns.map((column) => column.label.toLowerCase())).size !== columns.length)
        return reply.code(400).send({ error: { message: 'Give each column a different name.' } });
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const before = await sheetSettings(client, scope);
        const removed = before.columns
          .map((column) => column.id)
          .filter((id) => !columns.some((column) => column.id === id));
        await client.query('UPDATE billing_event_sheet_settings SET settings=$2 WHERE scope=$1', [
          scope,
          JSON.stringify({ columns, hidden: request.body.hidden }),
        ]);
        // Deleting a column deletes its values, so a later column with the same ID starts empty.
        if (removed.length)
          await client.query(
            `UPDATE ${scopeTables[scope]} SET custom_fields=custom_fields - $1::text[]
             WHERE custom_fields ?| $1::text[]`,
            [removed],
          );
        await client.query(
          `INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,metadata)
           VALUES($1,$2,'event.columns_changed',NULL,$3,$4)`,
          [
            randomUUID(),
            session.user.id,
            request.id,
            JSON.stringify({ scope, before, after: request.body }),
          ],
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
      return { columns, hidden: request.body.hidden };
    },
  );
  app.put<{
    Params: { id: string };
    Body: { rows: { productId: string; customFields: CustomFields }[] };
  }>(
    '/api/admin/events/:id/stock-fields',
    {
      schema: {
        tags,
        params,
        body: shape({
          rows: {
            type: 'array',
            minItems: 1,
            maxItems: 500,
            items: shape({ productId: uuid, customFields: customFieldsSchema }),
          },
        }),
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...roles]);
      if (!session) return reply;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        for (const row of request.body.rows) {
          const found = await client.query<{ custom_fields: CustomFields }>(
            'SELECT custom_fields FROM billing_event_stock WHERE event_id=$1 AND product_id=$2 FOR UPDATE',
            [request.params.id, row.productId],
          );
          if (!found.rowCount) conflict('That product is not on this event.');
          await client.query(
            'UPDATE billing_event_stock SET custom_fields=$3 WHERE event_id=$1 AND product_id=$2',
            [
              request.params.id,
              row.productId,
              JSON.stringify(mergeFields(found.rows[0].custom_fields, row.customFields)),
            ],
          );
        }
        await client.query(
          `INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,metadata)
           VALUES($1,$2,'event.stock_fields',$3,$4,$5)`,
          [
            randomUUID(),
            session.user.id,
            request.params.id,
            request.id,
            JSON.stringify(request.body.rows),
          ],
        );
        await client.query('COMMIT');
        return { saved: true };
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
  );
  const expenseParams = shape({ id: uuid, expenseId: uuid });
  type ExpenseParams = { id: string; expenseId: string };
  app.patch<{
    Params: ExpenseParams;
    Body: {
      description?: string | null;
      amountPaise?: number;
      method?: 'cash' | 'upi';
      customFields?: CustomFields;
    };
  }>(
    '/api/admin/events/:id/expenses/:expenseId',
    {
      schema: {
        tags,
        params: expenseParams,
        body: {
          type: 'object',
          additionalProperties: false,
          minProperties: 1,
          properties: {
            description: optionalText(200),
            amountPaise: { ...amount, minimum: 1 },
            method: { enum: ['cash', 'upi'] },
            customFields: customFieldsSchema,
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...roles]);
      if (!session) return reply;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await lockOpenEvent(client, request.params.id);
        const found = await client.query<{
          description: string | null;
          amount_paise: number;
          method: string;
          custom_fields: CustomFields;
        }>('SELECT * FROM billing_event_expenses WHERE id=$1 AND event_id=$2 FOR UPDATE', [
          request.params.expenseId,
          request.params.id,
        ]);
        const before = found.rows[0];
        if (!before) conflict('Expense not found.');
        const b = request.body;
        await client.query(
          'UPDATE billing_event_expenses SET description=$3,amount_paise=$4,method=$5,custom_fields=$6 WHERE id=$1 AND event_id=$2',
          [
            request.params.expenseId,
            request.params.id,
            Object.hasOwn(b, 'description') ? b.description?.trim() || null : before.description,
            b.amountPaise ?? before.amount_paise,
            b.method ?? before.method,
            JSON.stringify(
              b.customFields
                ? mergeFields(before.custom_fields, b.customFields)
                : before.custom_fields,
            ),
          ],
        );
        await client.query(
          `INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,metadata)
           VALUES($1,$2,'event.expense_edited',$3,$4,$5)`,
          [
            randomUUID(),
            session.user.id,
            request.params.id,
            request.id,
            JSON.stringify({ expenseId: request.params.expenseId, before, after: b }),
          ],
        );
        await client.query('COMMIT');
        return { saved: true };
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
  );
  app.delete<{ Params: ExpenseParams }>(
    '/api/admin/events/:id/expenses/:expenseId',
    { schema: { tags, params: expenseParams } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...roles]);
      if (!session) return reply;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await lockOpenEvent(client, request.params.id);
        const removed = await client.query(
          'DELETE FROM billing_event_expenses WHERE id=$1 AND event_id=$2 RETURNING description,amount_paise,method',
          [request.params.expenseId, request.params.id],
        );
        if (!removed.rowCount) conflict('Expense not found.');
        await client.query(
          `INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,metadata)
           VALUES($1,$2,'event.expense_deleted',$3,$4,$5)`,
          [
            randomUUID(),
            session.user.id,
            request.params.id,
            request.id,
            JSON.stringify({ expenseId: request.params.expenseId, ...removed.rows[0] }),
          ],
        );
        await client.query('COMMIT');
        return { deleted: true };
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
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
                customFields: customFieldsSchema,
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
                items: shape(
                  {
                    productId: uuid,
                    quantity,
                    serialCodes: serialCodesSchema,
                    customFields: customFieldsSchema,
                  },
                  ['productId', 'quantity'],
                ),
              },
            }),
            shape(
              {
                kind: { const: 'expense' },
                entryId: uuid,
                description: optionalText(200),
                amountPaise: { ...amount, minimum: 1 },
                method: { enum: ['cash', 'upi'] },
                customFields: customFieldsSchema,
              },
              ['kind', 'entryId', 'amountPaise', 'method'],
            ),
            shape(
              {
                kind: { const: 'cash-adjustment' },
                entryId: uuid,
                direction: { enum: ['in', 'out'] },
                amountPaise: { ...amount, minimum: 1 },
                reason: optionalText(500),
              },
              ['kind', 'entryId', 'direction', 'amountPaise'],
            ),
            shape(
              {
                kind: { const: 'stock-release' },
                entryId: uuid,
                serialCode: string(1, 80),
                reason: optionalText(500),
              },
              ['kind', 'entryId', 'serialCode'],
            ),
            shape(
              {
                kind: { const: 'stock-remove' },
                entryId: uuid,
                productId: uuid,
                reason: optionalText(500),
              },
              ['kind', 'entryId', 'productId'],
            ),
            shape(
              {
                kind: { const: 'close' },
                entryId: uuid,
                cashPaise: { type: ['null', 'integer'], minimum: 0, maximum: amount.maximum },
                upiPaise: {
                  type: ['null', 'integer'],
                  minimum: -amount.maximum,
                  maximum: amount.maximum,
                },
                cardPaise: { type: ['null', 'integer'], minimum: 0, maximum: amount.maximum },
                note: optionalText(500),
                countedStock: {
                  type: 'object',
                  additionalProperties: { type: 'integer', minimum: 0, maximum: 2147483647 },
                },
                returnedSerials: { type: 'object', additionalProperties: serialCodesSchema },
                missingSerials: serialCodesSchema,
                missingReason: optionalText(500),
              },
              ['kind', 'entryId', 'countedStock'],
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
          b.kind === 'stock-remove' ||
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
              `INSERT INTO billing_event_stock(event_id,product_id,taken,custom_fields) VALUES($1,$2,$3,$4)
               ON CONFLICT(event_id,product_id) DO UPDATE SET taken=billing_event_stock.taken+excluded.taken,
                 custom_fields=billing_event_stock.custom_fields||excluded.custom_fields`,
              [
                id,
                item.productId,
                item.quantity,
                JSON.stringify(mergeFields(null, item.customFields ?? {})),
              ],
            );
          }
          auditDetails =
            b.kind === 'stock' ? { productId: b.productId, quantity: b.quantity } : { items };
        } else if (b.kind === 'expense') {
          await client.query(
            'INSERT INTO billing_event_expenses(id,event_id,description,amount_paise,method,created_by,custom_fields) VALUES($1,$2,$3,$4,$5,$6,$7)',
            [
              b.entryId,
              id,
              b.description?.trim() || null,
              b.amountPaise,
              b.method,
              actorId,
              JSON.stringify(mergeFields(null, b.customFields ?? {})),
            ],
          );
        } else if (b.kind === 'cash-adjustment') {
          const reason = b.reason?.trim() || null;
          const deltaPaise = b.direction === 'in' ? b.amountPaise : -b.amountPaise;
          await client.query(
            'INSERT INTO billing_event_cash_adjustments(id,event_id,delta_paise,reason,created_by) VALUES($1,$2,$3,$4,$5)',
            [b.entryId, id, deltaPaise, reason, actorId],
          );
          auditDetails = { deltaPaise, reason };
        } else if (b.kind === 'stock-release') {
          const reason = b.reason?.trim() || null;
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
        } else if (b.kind === 'stock-remove') {
          const row = (await eventStock(client, id)).find(
            (item) => item.product_id === b.productId,
          );
          if (!row) conflict('This product is not on the event.');
          if (row.sold > 0) conflict('Cars from this line were already sold, so it is kept.');
          const codes = (await eventUnits(client, id))
            .filter((unit) => unit.product_id === row.product_id)
            .map((unit) => unit.serial_code);
          await moveStock(
            client,
            id,
            row.product_id,
            row.taken,
            actorId,
            row.serial_tracking ? codes : [],
            'Event stock correction',
          );
          await client.query(
            'DELETE FROM billing_event_stock WHERE event_id=$1 AND product_id=$2',
            [id, row.product_id],
          );
          auditDetails = {
            productId: row.product_id,
            quantity: row.taken,
            reason: b.reason ?? null,
          };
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
          const note = b.note?.trim() || '';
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
          }
          if (
            confirmed.size !== missingUnits.length ||
            missingUnits.some((unit) => !confirmed.has(unit.serial_code))
          )
            conflict('Review and confirm the exact missing serials before closing.');
          const { cashSales, upiSales, cardSales, cashExpenses, upiExpenses, cashAdjustmentPaise } =
            await eventLedger(client, id);
          // A total that was not counted is simply missing: it is recorded as matching the books.
          const expectedCash =
            event.cash_float_paise + cashSales - cashExpenses + cashAdjustmentPaise;
          const expectedUpi = upiSales - upiExpenses;
          const cashCounted = b.cashPaise ?? expectedCash;
          const upiCounted = b.upiPaise ?? expectedUpi;
          const cardCounted = b.cardPaise ?? cardSales;
          const uncounted = [
            ...(b.cashPaise == null ? ['cash'] : []),
            ...(b.upiPaise == null ? ['upi'] : []),
            ...(cardSales && b.cardPaise == null ? ['card'] : []),
          ];
          const cashDifference = cashCounted - expectedCash;
          const upiDifference = upiCounted - expectedUpi;
          const cardDifference = cardCounted - cardSales;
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
            cardCounted,
            cardDifference,
            cashExpenses,
            upiExpenses,
            cashCounted,
            upiCounted,
            cashDifference,
            upiDifference,
            note,
            ...(uncounted.length ? { uncounted } : {}),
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
