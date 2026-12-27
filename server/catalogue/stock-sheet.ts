import { randomUUID } from 'node:crypto';
import {
  assertChanges,
  assertThat,
  BusinessRuleError,
  DatabaseError,
  nowIso,
  registerColumns,
  type Db,
  type Statement,
} from '../db/d1.js';
import type { FastifyInstance, FastifyReply } from '../http/framework.js';
import type { IdentityConfig } from '../identity/routes.js';
import { requireIdentityRole } from '../identity/routes.js';
import { auditStatement } from './admin.js';

// The payment split of a piece's bill comes back as a JSON array (formatted below).
registerColumns('json', ['payment_parts']);

function fail(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: { code, message }, requestId: reply.request.id });
}
const managers = ['admin', 'super_admin'] as const;
const statuses = ['in_stock', 'at_event', 'ordered', 'sold', 'removed'] as const;
type Status = (typeof statuses)[number];
type SheetQuery = {
  status?: Status;
  eventId?: string;
  productId?: string;
  q?: string;
  soldFrom?: string;
  soldTo?: string;
  limit?: number;
  offset?: number;
};

/** Status of a piece as the shop says it, from its stock state and event. */
const statusSql = `CASE
    WHEN u.state='available' AND u.event_id IS NOT NULL THEN 'at_event'
    WHEN u.state='available' THEN 'in_stock'
    WHEN u.state='reserved' THEN 'ordered'
    WHEN u.state='sold' THEN 'sold'
    ELSE 'removed' END`;

// The bill a piece was sold on (SQLite has no LATERAL: the first matching invoice per piece is
// picked by a scalar subquery, as LIMIT 1 did). Its payment split is formatted in expose(),
// e.g. "CASH ₹500.00 + UPI ₹1,000.00".
const invoiceJoin = `LEFT JOIN billing_invoices inv ON inv.id=(
    SELECT bi.id FROM billing_invoice_item_units iu
      JOIN billing_invoice_items it ON it.id=iu.invoice_item_id
      JOIN billing_invoices bi ON bi.id=it.invoice_id
     WHERE iu.unit_id=u.id AND bi.invoice_number=u.sale_reference
     LIMIT 1)`;
const sheetColumns = `u.code,u.product_id,p.name,p.brand,p.scale,u.pieces_total,u.pieces_left,
    u.purchase_price_paise,u.sticker_price_paise,u.sold_price_paise,u.sold_via,u.sold_at,
    ${statusSql} AS status,e.name AS event_name,u.removed_reason,
    COALESCE(inv.invoice_number,o.order_number,u.sale_reference) AS bill_no,
    (SELECT json_group_array(json_object('method',pm.method,'amount',pm.amount_paise) ORDER BY pm.position)
       FROM billing_invoice_payments pm WHERE pm.invoice_id=inv.id) AS payment_parts,
    o.id AS online_order_id,
    r.receipt_number AS stock_in,s.name AS supplier,u.created_at AS received_at`;
const sheetFrom = `FROM inventory_units u
  JOIN catalogue_products p ON p.id=u.product_id
  ${invoiceJoin}
  LEFT JOIN events e ON e.id=COALESCE(u.event_id,inv.event_id)
  LEFT JOIN purchase_receipts r ON r.id=u.purchase_receipt_id
  LEFT JOIN suppliers s ON s.id=r.supplier_id
  LEFT JOIN commerce_orders o ON u.sold_via='website' AND o.id=u.sale_reference`;

/** Rupees with Indian digit grouping, e.g. 123456789 paise → "12,34,567.89". */
export function indianRupees(paise: number) {
  const negative = paise < 0;
  const whole = Math.floor(Math.abs(paise) / 100);
  const fraction = String(Math.abs(paise) % 100).padStart(2, '0');
  // The last three digits form one group; every two digits before them form another.
  let digits = String(whole);
  const groups = [digits.slice(-3)];
  digits = digits.slice(0, -3);
  while (digits) {
    groups.unshift(digits.slice(-2));
    digits = digits.slice(0, -2);
  }
  return (negative ? '-' : '') + groups.join(',') + '.' + fraction;
}

/** "CASH ₹200.00 + UPI ₹250.00", or "Online" for a website order, or null. */
function paymentText(row: Record<string, unknown>) {
  const parts = (row.payment_parts as { method: string; amount: number }[] | null) ?? [];
  if (parts.length)
    return parts
      .map(
        (part) => `${part.method.replaceAll('_', ' ').toUpperCase()} ₹${indianRupees(part.amount)}`,
      )
      .join(' + ');
  return row.online_order_id ? 'Online' : null;
}

function expose(row: Record<string, unknown>) {
  const purchase = row.purchase_price_paise as number | null;
  const sold = row.sold_price_paise as number | null;
  return {
    code: row.code,
    productId: row.product_id,
    name: row.name,
    brand: row.brand,
    scale: row.scale,
    piecesTotal: row.pieces_total,
    piecesLeft: row.pieces_left,
    purchasePricePaise: purchase,
    stickerPricePaise: row.sticker_price_paise,
    soldPricePaise: sold,
    profitPaise: sold !== null && purchase !== null ? sold - purchase : null,
    status: row.status,
    soldVia: row.sold_via,
    eventName: row.event_name,
    billNo: row.status === 'sold' || row.status === 'ordered' ? row.bill_no : null,
    payment: row.status === 'sold' ? paymentText(row) : null,
    soldAt: row.sold_at,
    removedReason: row.removed_reason || null,
    stockIn: row.stock_in,
    supplier: row.supplier,
    receivedAt: row.received_at,
  };
}

export async function registerStockSheetRoutes(
  app: FastifyInstance,
  pool: Db,
  auth: IdentityConfig,
) {
  app.get<{ Querystring: SheetQuery }>(
    '/api/admin/stock-sheet',
    {
      schema: {
        tags: ['Stock sheet'],
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            status: { type: 'string', enum: [...statuses] },
            eventId: { type: 'string', format: 'uuid' },
            productId: { type: 'string', format: 'uuid' },
            q: { type: 'string', maxLength: 100 },
            soldFrom: { type: 'string', format: 'date' },
            soldTo: { type: 'string', format: 'date' },
            limit: { type: 'integer', minimum: 1, maximum: 1000, default: 100 },
            offset: { type: 'integer', minimum: 0, maximum: 1000000, default: 0 },
          },
        },
      },
    },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, [...managers]))) return reply;
      const query = request.query;
      const values: unknown[] = [];
      const where: string[] = [];
      const add = (sql: (n: number) => string, value: unknown) => {
        values.push(value);
        where.push(sql(values.length));
      };
      if (query.status) add((n) => `${statusSql}=$${n}`, query.status);
      if (query.eventId) add((n) => `(u.event_id=$${n} OR inv.event_id=$${n})`, query.eventId);
      if (query.productId) add((n) => `u.product_id=$${n}`, query.productId);
      if (query.q?.trim())
        add(
          (n) =>
            `(u.code LIKE $${n} ESCAPE '\\' OR p.name LIKE $${n} ESCAPE '\\' OR p.brand LIKE $${n} ESCAPE '\\' OR inv.invoice_number LIKE $${n} ESCAPE '\\')`,
          `%${query.q.trim().replace(/[\\%_]/g, '\\$&')}%`,
        );
      // Sold dates are the shop's calendar days in India.
      if (query.soldFrom) add((n) => `date(u.sold_at,'+330 minutes') >= $${n}`, query.soldFrom);
      if (query.soldTo) add((n) => `date(u.sold_at,'+330 minutes') <= $${n}`, query.soldTo);
      const from = `${sheetFrom} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`;
      // One after the other: the local single-connection database cannot run them together.
      const rows = await pool.query(
        `SELECT ${sheetColumns} ${from} ORDER BY u.code DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
        [...values, query.limit ?? 100, query.offset ?? 0],
      );
      const totals = await pool.query<{
        pieces: string;
        purchase: string;
        sold: string;
        sold_purchase: string;
        sold_count: string;
      }>(
        `SELECT count(*) AS pieces,COALESCE(sum(u.purchase_price_paise),0) AS purchase,
             COALESCE(sum(CASE WHEN u.state='sold' THEN u.sold_price_paise END),0) AS sold,
             COALESCE(sum(CASE WHEN u.state='sold' THEN u.purchase_price_paise END),0) AS sold_purchase,
             sum(CASE WHEN u.state='sold' THEN 1 ELSE 0 END) AS sold_count
             ${from}`,
        values,
      );
      const t = totals.rows[0];
      return reply.header('Cache-Control', 'no-store').send({
        items: rows.rows.map(expose),
        total: Number(t.pieces),
        totals: {
          pieces: Number(t.pieces),
          soldPieces: Number(t.sold_count),
          purchasePaise: Number(t.purchase),
          soldPaise: Number(t.sold),
          profitPaise: Number(t.sold) - Number(t.sold_purchase),
        },
      });
    },
  );

  const codeParams = {
    type: 'object',
    required: ['code'],
    properties: { code: { type: 'string', pattern: '^[A-Za-z0-9-]{1,30}$' } },
  } as const;

  /**
   * The super admin corrects a piece's purchase or sticker price, or changes its SKU (its
   * barcode), for example to match a number already printed on the box. The old SKU keeps
   * scanning, so labels already stuck on still work.
   */
  app.patch<{
    Params: { code: string };
    Body: { purchasePricePaise?: number; stickerPricePaise?: number; code?: string };
  }>(
    '/api/admin/units/:code',
    {
      schema: {
        tags: ['Stock sheet'],
        params: codeParams,
        body: {
          type: 'object',
          additionalProperties: false,
          minProperties: 1,
          properties: {
            purchasePricePaise: { type: 'integer', minimum: 0, maximum: 100000000 },
            stickerPricePaise: { type: 'integer', minimum: 0, maximum: 100000000 },
            code: { type: 'string', pattern: '^[A-Za-z0-9-]{3,30}$' },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const b = request.body;
      const current = request.params.code.toUpperCase();
      const wanted = b.code?.trim().toUpperCase();
      const before = await pool.query<{
        id: string;
        product_id: string;
        purchase_price_paise: number | null;
        sticker_price_paise: number | null;
      }>(
        'SELECT id,product_id,purchase_price_paise,sticker_price_paise FROM inventory_units WHERE code=$1',
        [current],
      );
      const notFound = () =>
        fail(reply, 404, 'UNIT_NOT_FOUND', `No piece has the SKU ${request.params.code}.`);
      const taken = () =>
        fail(
          reply,
          409,
          'SKU_TAKEN',
          `${wanted} is already the SKU or barcode of another piece or model.`,
        );
      if (!before.rowCount) return notFound();
      const unit = before.rows[0];
      const changesCode = Boolean(wanted && wanted !== current);
      if (changesCode) {
        const existing = await pool.query('SELECT 1 FROM catalogue_codes WHERE code=$1', [wanted]);
        if (existing.rowCount) return taken();
      }
      // One atomic batch. Every write matches the piece only while it still has the SKU that was
      // read, so of two changes racing on the same piece exactly one applies; the other finds no
      // piece with that SKU any more (as it would have after waiting for a row lock).
      const statements: Statement[] = [
        {
          sql: `UPDATE inventory_units SET purchase_price_paise=COALESCE($3,purchase_price_paise),
             sticker_price_paise=COALESCE($4,sticker_price_paise) WHERE id=$1 AND code=$2`,
          params: [unit.id, current, b.purchasePricePaise ?? null, b.stickerPricePaise ?? null],
        },
        assertChanges(1, 'UNIT_CHANGED'),
      ];
      if (changesCode)
        statements.push(
          assertThat(
            'NOT EXISTS (SELECT 1 FROM catalogue_codes WHERE code=$1)',
            [wanted],
            'SKU_TAKEN',
          ),
          {
            sql: 'UPDATE inventory_units SET code=$3 WHERE id=$1 AND code=$2',
            params: [unit.id, current, wanted],
          },
          assertChanges(1, 'UNIT_CHANGED'),
          // The old number stays as a second label of the same piece.
          {
            sql: "UPDATE catalogue_codes SET kind='serial' WHERE code=$1 AND unit_id=$2",
            params: [current, unit.id],
          },
          {
            sql: "INSERT INTO catalogue_codes(code,product_id,unit_id,kind) VALUES($1,$2,$3,'unit')",
            params: [wanted, unit.product_id, unit.id],
          },
          auditStatement(request, 'unit.sku_changed', session.user.id, unit.id, {
            from: current,
            to: wanted,
          }),
        );
      if (b.purchasePricePaise !== undefined || b.stickerPricePaise !== undefined)
        statements.push(
          auditStatement(request, 'unit.prices_changed', session.user.id, unit.id, {
            code: request.params.code,
            before: {
              purchasePricePaise: unit.purchase_price_paise,
              stickerPricePaise: unit.sticker_price_paise,
            },
            after: b,
          }),
        );
      try {
        await pool.batch(statements);
      } catch (error) {
        if (error instanceof BusinessRuleError && error.rule === 'UNIT_CHANGED') return notFound();
        if (error instanceof BusinessRuleError && error.rule === 'SKU_TAKEN') return taken();
        if (error instanceof DatabaseError && error.code === '23505')
          return fail(reply, 409, 'SKU_TAKEN', `${wanted} is already used by another piece.`);
        throw error;
      }
      return { unit: await loadUnit(changesCode ? wanted! : current) };
    },
  );

  /** Takes a damaged or missing piece out of stock and off the website, with the reason. */
  app.post<{ Params: { code: string }; Body: { reason: string } }>(
    '/api/admin/units/:code/remove',
    {
      schema: {
        tags: ['Stock sheet'],
        params: codeParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['reason'],
          properties: { reason: { type: 'string', minLength: 3, maxLength: 300 } },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const code = request.params.code.toUpperCase();
      const reason = request.body.reason.trim();
      const unit = await pool.query<{ id: string; product_id: string }>(
        'SELECT id,product_id FROM inventory_units WHERE code=$1',
        [code],
      );
      if (!unit.rowCount)
        return fail(reply, 404, 'UNIT_NOT_FOUND', `No piece has the SKU ${request.params.code}.`);
      const { id, product_id: productId } = unit.rows[0];
      const now = nowIso();
      // One atomic batch: the piece leaves stock only if it is still in the store (not sold,
      // ordered or at an event), and the model count, movement and audit entry go with it.
      try {
        await pool.batch([
          {
            sql: `UPDATE inventory_units SET state='quarantine',removed_reason=$2,removed_at=$3
                   WHERE id=$1 AND state='available' AND event_id IS NULL`,
            params: [id, reason, now],
          },
          assertChanges(1, 'UNIT_NOT_IN_STOCK'),
          {
            sql: 'UPDATE catalogue_products SET available=available-1,updated_at=$2 WHERE id=$1',
            params: [productId, now],
          },
          assertChanges(1, 'PRODUCT_NOT_FOUND'),
          {
            sql: `INSERT INTO inventory_movements(id,product_id,unit_id,delta,after_available,reason,source_key,actor_id)
                  SELECT $1,$2,$3,-1,available,$4,$5,$6 FROM catalogue_products WHERE id=$2`,
            params: [
              randomUUID(),
              productId,
              id,
              `SKU ${request.params.code} removed: ${reason}`.slice(0, 500),
              `unit-removed:${id}`,
              session.user.id,
            ],
          },
          assertChanges(1, 'MOVEMENT_NOT_RECORDED'),
          auditStatement(request, 'unit.removed', session.user.id, id, {
            code: request.params.code,
            reason,
          }),
        ]);
      } catch (error) {
        if (error instanceof BusinessRuleError && error.rule === 'UNIT_NOT_IN_STOCK')
          return fail(
            reply,
            409,
            'UNIT_NOT_IN_STOCK',
            'Only a piece that is in stock (not sold, ordered or at an event) can be removed.',
          );
        throw error;
      }
      return { unit: await loadUnit(request.params.code) };
    },
  );

  async function loadUnit(code: string) {
    const row = await pool.query(`SELECT ${sheetColumns} ${sheetFrom} WHERE u.code=$1`, [code]);
    return expose(row.rows[0]);
  }
}
