import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Pool } from 'pg';
import type { IdentityConfig } from '../identity/routes.js';
import { requireIdentityRole } from '../identity/routes.js';
import { audit } from './admin.js';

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

// The bill a piece was sold on, with its payment split, e.g. "Cash ₹500.00 + Upi ₹1,000.00".
const invoiceJoin = `LEFT JOIN LATERAL (
    SELECT bi.invoice_number,bi.event_id,
      (SELECT string_agg(upper(replace(pm.method,'_',' ')) || ' ₹' ||
              to_char(pm.amount_paise/100.0,'FM99,99,99,990.00'),' + ' ORDER BY pm.position)
         FROM billing_invoice_payments pm WHERE pm.invoice_id=bi.id) AS payment
      FROM billing_invoice_item_units iu
      JOIN billing_invoice_items it ON it.id=iu.invoice_item_id
      JOIN billing_invoices bi ON bi.id=it.invoice_id
     WHERE iu.unit_id=u.id AND bi.invoice_number=u.sale_reference
     LIMIT 1) inv ON true`;
const sheetColumns = `u.code,u.product_id,p.name,p.brand,p.scale,u.pieces_total,u.pieces_left,
    u.purchase_price_paise,u.sticker_price_paise,u.sold_price_paise,u.sold_via,u.sold_at,
    ${statusSql} AS status,e.name AS event_name,u.removed_reason,
    COALESCE(inv.invoice_number,o.order_number,u.sale_reference) AS bill_no,
    COALESCE(inv.payment,CASE WHEN o.id IS NOT NULL THEN 'Online' END) AS payment,
    r.receipt_number AS stock_in,s.name AS supplier,u.created_at AS received_at`;
const sheetFrom = `FROM inventory_units u
  JOIN catalogue_products p ON p.id=u.product_id
  ${invoiceJoin}
  LEFT JOIN events e ON e.id=COALESCE(u.event_id,inv.event_id)
  LEFT JOIN purchase_receipts r ON r.id=u.purchase_receipt_id
  LEFT JOIN suppliers s ON s.id=r.supplier_id
  LEFT JOIN commerce_orders o ON u.sold_via='website' AND o.id::text=u.sale_reference`;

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
    payment: row.status === 'sold' ? row.payment : null,
    soldAt: row.sold_at,
    removedReason: row.removed_reason || null,
    stockIn: row.stock_in,
    supplier: row.supplier,
    receivedAt: row.received_at,
  };
}

export async function registerStockSheetRoutes(
  app: FastifyInstance,
  pool: Pool,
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
            `(u.code ILIKE $${n} ESCAPE '\\' OR p.name ILIKE $${n} ESCAPE '\\' OR p.brand ILIKE $${n} ESCAPE '\\' OR inv.invoice_number ILIKE $${n} ESCAPE '\\')`,
          `%${query.q.trim().replace(/[\\%_]/g, '\\$&')}%`,
        );
      // Sold dates are the shop's calendar days in India.
      if (query.soldFrom)
        add((n) => `(u.sold_at AT TIME ZONE 'Asia/Kolkata')::date >= $${n}::date`, query.soldFrom);
      if (query.soldTo)
        add((n) => `(u.sold_at AT TIME ZONE 'Asia/Kolkata')::date <= $${n}::date`, query.soldTo);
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
             COALESCE(sum(u.sold_price_paise) FILTER (WHERE u.state='sold'),0) AS sold,
             COALESCE(sum(u.purchase_price_paise) FILTER (WHERE u.state='sold'),0) AS sold_purchase,
             count(*) FILTER (WHERE u.state='sold') AS sold_count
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
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const before = await client.query<{
          id: string;
          product_id: string;
          purchase_price_paise: number | null;
          sticker_price_paise: number | null;
        }>(
          'SELECT id,product_id,purchase_price_paise,sticker_price_paise FROM inventory_units WHERE code=$1 FOR UPDATE',
          [current],
        );
        if (!before.rowCount) {
          await client.query('ROLLBACK');
          return fail(reply, 404, 'UNIT_NOT_FOUND', `No piece has the SKU ${request.params.code}.`);
        }
        await client.query(
          `UPDATE inventory_units SET purchase_price_paise=COALESCE($2,purchase_price_paise),
             sticker_price_paise=COALESCE($3,sticker_price_paise) WHERE id=$1`,
          [before.rows[0].id, b.purchasePricePaise ?? null, b.stickerPricePaise ?? null],
        );
        if (wanted && wanted !== current) {
          const taken = await client.query('SELECT 1 FROM catalogue_codes WHERE code=$1', [wanted]);
          if (taken.rowCount) {
            await client.query('ROLLBACK');
            return fail(
              reply,
              409,
              'SKU_TAKEN',
              `${wanted} is already the SKU or barcode of another piece or model.`,
            );
          }
          await client.query('UPDATE inventory_units SET code=$2 WHERE id=$1', [
            before.rows[0].id,
            wanted,
          ]);
          // The old number stays as a second label of the same piece.
          await client.query("UPDATE catalogue_codes SET kind='serial' WHERE code=$1", [current]);
          await client.query(
            "INSERT INTO catalogue_codes(code,product_id,unit_id,kind) VALUES($1,$2,$3,'unit')",
            [wanted, before.rows[0].product_id, before.rows[0].id],
          );
          await audit(client, request, 'unit.sku_changed', session.user.id, before.rows[0].id, {
            from: current,
            to: wanted,
          });
        }
        if (b.purchasePricePaise !== undefined || b.stickerPricePaise !== undefined)
          await audit(client, request, 'unit.prices_changed', session.user.id, before.rows[0].id, {
            code: request.params.code,
            before: {
              purchasePricePaise: before.rows[0].purchase_price_paise,
              stickerPricePaise: before.rows[0].sticker_price_paise,
            },
            after: b,
          });
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        if ((error as { code?: string }).code === '23505')
          return fail(reply, 409, 'SKU_TAKEN', `${wanted} is already used by another piece.`);
        throw error;
      } finally {
        client.release();
      }
      return { unit: await loadUnit(wanted ?? current) };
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
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const unit = await client.query<{ id: string; product_id: string }>(
          'SELECT id,product_id FROM inventory_units WHERE code=$1',
          [request.params.code.toUpperCase()],
        );
        if (!unit.rowCount) {
          await client.query('ROLLBACK');
          return fail(reply, 404, 'UNIT_NOT_FOUND', `No piece has the SKU ${request.params.code}.`);
        }
        // The model is locked first, the same order checkout and billing use.
        await client.query('SELECT 1 FROM catalogue_products WHERE id=$1 FOR UPDATE', [
          unit.rows[0].product_id,
        ]);
        const removed = await client.query(
          `UPDATE inventory_units SET state='quarantine',removed_reason=$2,removed_at=now()
            WHERE id=$1 AND state='available' AND event_id IS NULL RETURNING id`,
          [unit.rows[0].id, request.body.reason.trim()],
        );
        if (!removed.rowCount) {
          await client.query('ROLLBACK');
          return fail(
            reply,
            409,
            'UNIT_NOT_IN_STOCK',
            'Only a piece that is in stock (not sold, ordered or at an event) can be removed.',
          );
        }
        const product = await client.query<{ available: number }>(
          'UPDATE catalogue_products SET available=available-1,updated_at=now() WHERE id=$1 RETURNING available',
          [unit.rows[0].product_id],
        );
        await client.query(
          `INSERT INTO inventory_movements(id,product_id,unit_id,delta,after_available,reason,source_key,actor_id)
           VALUES($1,$2,$3,-1,$4,$5,$6,$7)`,
          [
            randomUUID(),
            unit.rows[0].product_id,
            unit.rows[0].id,
            product.rows[0].available,
            `SKU ${request.params.code} removed: ${request.body.reason.trim()}`.slice(0, 500),
            `unit-removed:${unit.rows[0].id}`,
            session.user.id,
          ],
        );
        await audit(client, request, 'unit.removed', session.user.id, unit.rows[0].id, {
          code: request.params.code,
          reason: request.body.reason.trim(),
        });
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
      return { unit: await loadUnit(request.params.code) };
    },
  );

  async function loadUnit(code: string) {
    const row = await pool.query(`SELECT ${sheetColumns} ${sheetFrom} WHERE u.code=$1`, [code]);
    return expose(row.rows[0]);
  }
}
