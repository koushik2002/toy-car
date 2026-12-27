import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import type { IdentityConfig } from '../identity/routes.js';
import { requireIdentityRole } from '../identity/routes.js';
import { audit } from '../catalogue/admin.js';
import { nextProductCode } from '../catalogue/series-codes.js';

function fail(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: { code, message }, requestId: reply.request.id });
}
class PurchaseFailure extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}
const idParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', format: 'uuid' } },
} as const;
const managers = ['admin', 'super_admin'] as const;
/** One row per physical piece, as on the client's own sheet. */
type PieceRow = {
  productId?: string;
  name?: string;
  brand?: string;
  scale?: string;
  purchasePricePaise: number;
  stickerPricePaise: number;
  piecesInSet?: number;
  /** A SKU already printed on the piece; left out, the next 7-digit number is given. */
  sku?: string;
};
type StockInBody = {
  supplierName: string;
  supplierInvoiceNo?: string;
  supplierInvoiceDate?: string | null;
  shippingPaise?: number;
  note?: string;
  rows: PieceRow[];
};
const paise = { type: 'integer', minimum: 0, maximum: 100000000 } as const;
const stockInSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['supplierName', 'rows'],
  properties: {
    supplierName: { type: 'string', minLength: 2, maxLength: 120 },
    supplierInvoiceNo: { type: 'string', maxLength: 60 },
    supplierInvoiceDate: { anyOf: [{ type: 'string', format: 'date' }, { type: 'null' }] },
    shippingPaise: paise,
    note: { type: 'string', maxLength: 500 },
    rows: {
      type: 'array',
      minItems: 1,
      maxItems: 500,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['purchasePricePaise', 'stickerPricePaise'],
        properties: {
          productId: { type: 'string', format: 'uuid' },
          name: { type: 'string', maxLength: 200 },
          brand: { type: 'string', maxLength: 100 },
          scale: { type: 'string', maxLength: 20 },
          purchasePricePaise: paise,
          stickerPricePaise: paise,
          piecesInSet: { type: 'integer', minimum: 1, maximum: 100 },
          sku: { type: 'string', pattern: '^$|^[A-Za-z0-9-]{3,30}$' },
        },
      },
    },
  },
} as const;
const attachmentTypes: Record<string, string> = {
  pdf: 'application/pdf',
  jpg: 'image/jpeg',
  png: 'image/png',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};
/** The file type from its first bytes, never from the name the browser sent. */
export function sniffAttachment(bytes: Buffer): keyof typeof attachmentTypes | null {
  if (bytes.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return 'png';
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04)
    return 'xlsx';
  return null;
}

function day(value: unknown) {
  if (!(value instanceof Date)) return value ? String(value).slice(0, 10) : null;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
}
function exposeReceipt(row: Record<string, unknown>) {
  return {
    id: row.id,
    receiptNumber: row.receipt_number,
    supplierId: row.supplier_id,
    supplierName: row.supplier_name,
    supplierInvoiceNo: row.supplier_invoice_no,
    supplierInvoiceDate: day(row.supplier_invoice_date),
    note: row.note,
    status: row.status,
    replacesId: row.replaces_id,
    replacesNumber: row.replaces_number ?? null,
    replacedByNumber: row.replaced_by_number ?? null,
    version: row.version,
    lineCount: Number(row.line_count ?? 0),
    units: Number(row.units ?? 0),
    totalCostPaise: Number(row.total_cost ?? 0),
    createdAt: row.created_at,
    postedAt: row.posted_at,
    reversedAt: row.reversed_at,
    reverseReason: row.reverse_reason,
    createdBy: row.created_by_name ?? null,
    shippingPaise: Number(row.shipping_paise ?? 0),
    attachment: row.attachment_name ? { fileName: row.attachment_name } : null,
  };
}
const receiptSelect = `SELECT r.*,s.name AS supplier_name,u.name AS created_by_name,
    prev.receipt_number AS replaces_number,
    (SELECT n.receipt_number FROM purchase_receipts n WHERE n.replaces_id=r.id ORDER BY n.created_at DESC LIMIT 1) AS replaced_by_number,
    (SELECT count(*) FROM purchase_receipt_lines l WHERE l.receipt_id=r.id) AS line_count,
    (SELECT COALESCE(sum(quantity),0) FROM purchase_receipt_lines l WHERE l.receipt_id=r.id) AS units,
    (SELECT COALESCE(sum(quantity::bigint*unit_cost_paise),0) FROM purchase_receipt_lines l WHERE l.receipt_id=r.id) AS total_cost,
    (SELECT a.file_name FROM purchase_attachments a WHERE a.receipt_id=r.id) AS attachment_name
   FROM purchase_receipts r JOIN suppliers s ON s.id=r.supplier_id
   LEFT JOIN identity_users u ON u.id=r.created_by
   LEFT JOIN purchase_receipts prev ON prev.id=r.replaces_id`;

export async function registerPurchaseRoutes(
  app: FastifyInstance,
  pool: Pool,
  auth: IdentityConfig,
) {
  const transaction = async <T>(work: (client: PoolClient) => Promise<T>) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  };
  const handled = (reply: FastifyReply, error: unknown) => {
    if (error instanceof PurchaseFailure)
      return fail(reply, error.status, error.code, error.message);
    if ((error as { code?: string }).code === '23505')
      return fail(
        reply,
        409,
        'SKU_TAKEN',
        'A typed SKU is already in use. Leave it blank to get a new one.',
      );
    if ((error as { code?: string }).code === '23503')
      return fail(
        reply,
        400,
        'PURCHASE_REFERENCE',
        'A supplier or model on this purchase does not exist.',
      );
    throw error;
  };
  const load = async (db: Pool | PoolClient, id: string) => {
    const receipt = await db.query(`${receiptSelect} WHERE r.id=$1`, [id]);
    if (!receipt.rowCount) return null;
    const pieces = await db.query(
      `SELECT u.code,u.product_id,p.name,p.brand,p.scale,u.purchase_price_paise,u.sticker_price_paise,
              u.pieces_total,u.pieces_left,u.state,u.event_id
         FROM inventory_units u JOIN catalogue_products p ON p.id=u.product_id
        WHERE u.purchase_receipt_id=$1 ORDER BY u.code`,
      [id],
    );
    return {
      ...exposeReceipt(receipt.rows[0]),
      pieces: pieces.rows.map((row) => ({
        code: row.code,
        productId: row.product_id,
        name: row.name,
        brand: row.brand,
        scale: row.scale,
        purchasePricePaise: row.purchase_price_paise,
        stickerPricePaise: row.sticker_price_paise,
        piecesTotal: row.pieces_total,
        piecesLeft: row.pieces_left,
        state: row.event_id && row.state === 'available' ? 'at_event' : row.state,
      })),
    };
  };

  app.get('/api/admin/suppliers', { schema: { tags: ['Purchases'] } }, async (request, reply) => {
    if (!(await requireIdentityRole(pool, request, reply, auth, [...managers]))) return reply;
    const rows = await pool.query(
      'SELECT id,name,gstin,phone,email,active FROM suppliers ORDER BY name_key LIMIT 500',
    );
    return { items: rows.rows };
  });

  app.post<{ Body: { name: string; gstin?: string; phone?: string; email?: string } }>(
    '/api/admin/suppliers',
    {
      schema: {
        tags: ['Purchases'],
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['name'],
          properties: {
            name: { type: 'string', minLength: 2, maxLength: 120 },
            gstin: { type: 'string', maxLength: 15 },
            phone: { type: 'string', maxLength: 30 },
            email: { type: 'string', maxLength: 320 },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...managers]);
      if (!session) return reply;
      const b = request.body;
      const created = await pool.query(
        `INSERT INTO suppliers(id,name,gstin,phone,email,created_by) VALUES($1,$2,$3,$4,$5,$6)
         ON CONFLICT (name_key) DO NOTHING RETURNING id,name,gstin,phone,email,active`,
        [
          randomUUID(),
          b.name.trim(),
          b.gstin?.trim() ?? '',
          b.phone?.trim() ?? '',
          b.email?.trim() ?? '',
          session.user.id,
        ],
      );
      if (!created.rowCount)
        return fail(
          reply,
          409,
          'SUPPLIER_EXISTS',
          `A supplier called “${b.name.trim()}” already exists.`,
        );
      return reply.code(201).send({ supplier: created.rows[0] });
    },
  );

  app.get<{ Querystring: { status?: string; q?: string } }>(
    '/api/admin/purchases',
    {
      schema: {
        tags: ['Purchases'],
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            status: { type: 'string', enum: ['draft', 'posted', 'reversed'] },
            q: { type: 'string', maxLength: 100 },
          },
        },
      },
    },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, [...managers]))) return reply;
      const values: unknown[] = [];
      const where: string[] = [];
      if (request.query.status) {
        values.push(request.query.status);
        where.push(`r.status=$${values.length}`);
      }
      if (request.query.q?.trim()) {
        values.push(`%${request.query.q.trim().replace(/[\\%_]/g, '\\$&')}%`);
        where.push(
          `(r.receipt_number ILIKE $${values.length} ESCAPE '\\' OR s.name ILIKE $${values.length} ESCAPE '\\' OR r.supplier_invoice_no ILIKE $${values.length} ESCAPE '\\')`,
        );
      }
      const rows = await pool.query(
        `${receiptSelect} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY r.created_at DESC LIMIT 1000`,
        values,
      );
      return reply
        .header('Cache-Control', 'no-store')
        .send({ items: rows.rows.map(exposeReceipt) });
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/admin/purchases/:id',
    { schema: { tags: ['Purchases'], params: idParams } },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, [...managers]))) return reply;
      const receipt = await load(pool, request.params.id);
      return receipt ? { receipt } : fail(reply, 404, 'PURCHASE_NOT_FOUND', 'Purchase not found.');
    },
  );

  /**
   * Stock in: records what came from the supplier in one step. Every row is one piece and gets
   * its own 7-digit SKU with its purchase and sticker price. Models not yet in the shop are
   * created hidden from the website until someone adds a photo and publishes them.
   */
  app.post<{ Body: StockInBody }>(
    '/api/admin/stock-in',
    { bodyLimit: 512 * 1024, schema: { tags: ['Purchases'], body: stockInSchema } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...managers]);
      if (!session) return reply;
      const b = request.body;
      const skus = b.rows.map((row) => row.sku?.trim().toUpperCase()).filter(Boolean) as string[];
      if (new Set(skus).size !== skus.length)
        return fail(reply, 400, 'STOCK_IN_SKU', 'The same SKU is typed on two rows.');
      if (skus.length) {
        const taken = await pool.query<{ code: string }>(
          'SELECT code FROM catalogue_codes WHERE code=ANY($1::text[])',
          [skus],
        );
        if (taken.rowCount)
          return fail(
            reply,
            409,
            'SKU_TAKEN',
            `Already in use: ${taken.rows.map((row) => row.code).join(', ')}. Leave the SKU blank to get a new one.`,
          );
      }
      for (const [index, row] of b.rows.entries())
        if (!row.productId && (!row.name?.trim() || !row.brand?.trim()))
          return fail(
            reply,
            400,
            'STOCK_IN_ROW',
            `Row ${index + 1}: choose a model, or type the product name and brand of a new one.`,
          );
      try {
        const id = await transaction(async (client) => {
          const supplier = await client.query<{ id: string }>(
            `INSERT INTO suppliers(id,name,created_by) VALUES($1,$2,$3)
             ON CONFLICT (name_key) DO UPDATE SET active=true RETURNING id`,
            [randomUUID(), b.supplierName.trim(), session.user.id],
          );
          const id = randomUUID();
          const number = await client.query<{ value: string }>(
            `SELECT 'PR-' || to_char(now() AT TIME ZONE 'Asia/Kolkata','YYYY') || '-' ||
               lpad(nextval('purchase_receipt_number_seq')::text,5,'0') AS value`,
          );
          const receiptNumber = number.rows[0].value;
          await client.query(
            `INSERT INTO purchase_receipts(id,receipt_number,supplier_id,supplier_invoice_no,
               supplier_invoice_date,note,shipping_paise,created_by)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
            [
              id,
              receiptNumber,
              supplier.rows[0].id,
              b.supplierInvoiceNo?.trim() ?? '',
              b.supplierInvoiceDate || null,
              b.note?.trim() ?? '',
              b.shippingPaise ?? 0,
              session.user.id,
            ],
          );

          // New models typed on several rows (same name and brand) become one model.
          const created = new Map<string, string>();
          const productOf: string[] = [];
          for (const row of b.rows) {
            if (row.productId) {
              productOf.push(row.productId);
              continue;
            }
            const name = row.name!.trim();
            const brand = row.brand!.trim();
            const key = `${name.toLowerCase()}\u001f${brand.toLowerCase()}`;
            let productId = created.get(key);
            if (!productId) {
              // The same model from an earlier delivery (same name and brand) gets the new pieces.
              const existing = await client.query<{ id: string }>(
                `SELECT id FROM catalogue_products WHERE lower(btrim(name))=lower($1)
                   AND lower(btrim(brand))=lower($2) ORDER BY created_at LIMIT 1`,
                [name, brand],
              );
              productId = existing.rows[0]?.id;
              if (productId) created.set(key, productId);
            }
            if (!productId) {
              productId = randomUUID();
              const sku = await nextProductCode(client, brand, brand);
              await client.query(
                `INSERT INTO catalogue_products(id,sku,name,brand,series,scale,price_paise,mrp_paise,serial_tracking)
                 VALUES($1,$2,$3,$4,$4,$5,$6,$6,true)`,
                [productId, sku, name, brand, row.scale?.trim() ?? '', row.stickerPricePaise],
              );
              await audit(client, request, 'product.created', session.user.id, productId, {
                source: receiptNumber,
              });
              created.set(key, productId);
            }
            productOf.push(productId);
          }

          // Products are locked in one order, the same lock checkout and billing use.
          const byProduct = new Map<string, number[]>();
          productOf.forEach((productId, index) =>
            byProduct.set(productId, [...(byProduct.get(productId) ?? []), index]),
          );
          let position = 0;
          for (const productId of [...byProduct.keys()].sort()) {
            const indexes = byProduct.get(productId)!;
            const product = await client.query<{
              name: string;
              available: number;
              avg_cost_paise: number | null;
              serial_tracking: boolean;
              price_paise: number;
              at_events: number;
            }>(
              `SELECT name,available,avg_cost_paise,serial_tracking,price_paise,
                 COALESCE((SELECT sum(quantity) FROM event_stock s WHERE s.product_id=p.id),0)::int AS at_events
                 FROM catalogue_products p WHERE id=$1 FOR UPDATE`,
              [productId],
            );
            const p = product.rows[0];
            if (!p)
              throw new PurchaseFailure(
                400,
                'PURCHASE_REFERENCE',
                'A chosen model no longer exists.',
              );
            if (!p.serial_tracking) {
              // An older model counted only by quantity: its pieces on the shelf get SKUs too,
              // so from now on every piece of it can be scanned, sold and traced.
              if (p.at_events > 0)
                throw new PurchaseFailure(
                  409,
                  'STOCK_AT_EVENT',
                  `${p.name} still has pieces at an event. Bring them back before adding new stock of it.`,
                );
              for (let n = 0; n < p.available; n += 1)
                await client.query(
                  `INSERT INTO inventory_units(id,product_id,code,serial_code,purchase_price_paise,sticker_price_paise)
                   SELECT $1,$2,c,c,$3,$4 FROM catalogue_next_scan_code() c`,
                  [randomUUID(), productId, p.avg_cost_paise, p.price_paise],
                );
              await client.query('UPDATE catalogue_products SET serial_tracking=true WHERE id=$1', [
                productId,
              ]);
            }
            for (const index of indexes) {
              const row = b.rows[index];
              const pieces = row.piecesInSet ?? 1;
              const sku = row.sku?.trim().toUpperCase() || null;
              await client.query(
                `INSERT INTO inventory_units(id,product_id,code,serial_code,purchase_receipt_id,
                   purchase_price_paise,sticker_price_paise,pieces_total,pieces_left)
                 SELECT $1,$2,c,c,$3,$4,$5,$6,$6
                   FROM (SELECT COALESCE($7::text, catalogue_next_scan_code()) AS c) given`,
                [
                  randomUUID(),
                  productId,
                  id,
                  row.purchasePricePaise,
                  row.stickerPricePaise,
                  pieces,
                  sku,
                ],
              );
            }
            // Purchase lines summarise the pieces per model and cost, for Tally and history.
            const byCost = new Map<number, number>();
            for (const index of indexes)
              byCost.set(
                b.rows[index].purchasePricePaise,
                (byCost.get(b.rows[index].purchasePricePaise) ?? 0) + 1,
              );
            for (const [cost, quantity] of byCost) {
              position += 1;
              await client.query(
                `INSERT INTO purchase_receipt_lines(id,receipt_id,product_id,quantity,unit_cost_paise,position)
                 VALUES($1,$2,$3,$4,$5,$6)`,
                [randomUUID(), id, productId, quantity, cost, position],
              );
            }
            const count = indexes.length;
            const spent = indexes.reduce((sum, index) => sum + b.rows[index].purchasePricePaise, 0);
            const onHand = p.available + p.at_events;
            const average =
              p.avg_cost_paise === null || onHand <= 0
                ? Math.round(spent / count)
                : Math.round((p.avg_cost_paise * onHand + spent) / (onHand + count));
            const updated = await client.query<{ available: number }>(
              `UPDATE catalogue_products SET available=available+$2,avg_cost_paise=$3,updated_at=now()
                WHERE id=$1 RETURNING available`,
              [productId, count, average],
            );
            await client.query(
              `INSERT INTO inventory_movements(id,product_id,delta,after_available,reason,source_key,actor_id)
               VALUES($1,$2,$3,$4,$5,$6,$7)`,
              [
                randomUUID(),
                productId,
                count,
                updated.rows[0].available,
                `Stock in ${receiptNumber}`,
                `purchase:${id}:${productId}`,
                session.user.id,
              ],
            );
          }
          // Saved last: from here on its lines are part of the stock history and never change.
          await client.query(
            "UPDATE purchase_receipts SET status='posted',posted_at=now(),posted_by=$2 WHERE id=$1",
            [id, session.user.id],
          );
          await audit(client, request, 'purchase.posted', session.user.id, id, {
            receiptNumber,
            pieces: b.rows.length,
          });
          return id;
        });
        return reply.code(201).send({ receipt: await load(pool, id) });
      } catch (error) {
        return handled(reply, error);
      }
    },
  );

  /** Takes a posted purchase's stock back out. Refused if those items were already sold. */
  async function reverse(client: PoolClient, id: string, reason: string, actorId: string) {
    const receipt = await client.query<{ receipt_number: string; status: string }>(
      'SELECT receipt_number,status FROM purchase_receipts WHERE id=$1 FOR UPDATE',
      [id],
    );
    const row = receipt.rows[0];
    if (!row) throw new PurchaseFailure(404, 'PURCHASE_NOT_FOUND', 'Purchase not found.');
    if (row.status !== 'posted')
      throw new PurchaseFailure(
        409,
        'PURCHASE_NOT_POSTED',
        'Only a posted purchase can be reversed.',
      );
    const lines = await client.query<{
      id: string;
      product_id: string;
      quantity: number;
      unit_cost_paise: number;
    }>(
      'SELECT id,product_id,quantity,unit_cost_paise FROM purchase_receipt_lines WHERE receipt_id=$1 ORDER BY product_id,position',
      [id],
    );
    for (const line of lines.rows) {
      const product = await client.query<{
        name: string;
        available: number;
        avg_cost_paise: number | null;
        serial_tracking: boolean;
        at_events: number;
      }>(
        `SELECT name,available,avg_cost_paise,serial_tracking,
           COALESCE((SELECT sum(quantity) FROM event_stock s WHERE s.product_id=p.id),0)::int AS at_events
           FROM catalogue_products p WHERE id=$1 FOR UPDATE`,
        [line.product_id],
      );
      const p = product.rows[0];
      if (p.available < line.quantity)
        throw new PurchaseFailure(
          409,
          'PURCHASE_STOCK_SOLD',
          `Only ${p.available} × ${p.name} left in the store; ${line.quantity} came in on this purchase. Some were sold or moved.`,
        );
      if (p.serial_tracking) {
        const units = await client.query(
          `UPDATE inventory_units SET state='quarantine'
            WHERE id IN (SELECT id FROM inventory_units WHERE purchase_receipt_id=$1 AND product_id=$2
              AND state='available' AND event_id IS NULL ORDER BY code LIMIT $3 FOR UPDATE)
            RETURNING id`,
          [id, line.product_id, line.quantity],
        );
        if (units.rowCount !== line.quantity)
          throw new PurchaseFailure(
            409,
            'PURCHASE_STOCK_SOLD',
            `Some ${p.name} units from this purchase were sold or moved.`,
          );
      }
      const onHand = p.available + p.at_events;
      const remaining = onHand - line.quantity;
      const average =
        p.avg_cost_paise === null || remaining <= 0
          ? p.avg_cost_paise
          : Math.max(
              0,
              Math.round(
                (p.avg_cost_paise * onHand - line.unit_cost_paise * line.quantity) / remaining,
              ),
            );
      const updated = await client.query<{ available: number }>(
        'UPDATE catalogue_products SET available=available-$2,avg_cost_paise=$3,updated_at=now() WHERE id=$1 RETURNING available',
        [line.product_id, line.quantity, average],
      );
      await client.query(
        `INSERT INTO inventory_movements(id,product_id,delta,after_available,reason,source_key,actor_id)
         VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [
          randomUUID(),
          line.product_id,
          -line.quantity,
          updated.rows[0].available,
          `Purchase ${row.receipt_number} reversed: ${reason}`.slice(0, 500),
          `purchase-reversal:${id}:${line.id}`,
          actorId,
        ],
      );
    }
    await client.query(
      "UPDATE purchase_receipts SET status='reversed',reversed_at=now(),reversed_by=$2,reverse_reason=$3,version=version+1 WHERE id=$1",
      [id, actorId, reason],
    );
    return row.receipt_number;
  }

  const reasonBody = {
    type: 'object',
    additionalProperties: false,
    required: ['reason'],
    properties: { reason: { type: 'string', minLength: 3, maxLength: 500 } },
  } as const;

  app.post<{ Params: { id: string }; Body: { reason: string } }>(
    '/api/admin/purchases/:id/reverse',
    { schema: { tags: ['Purchases'], params: idParams, body: reasonBody } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...managers]);
      if (!session) return reply;
      try {
        await transaction(async (client) => {
          const number = await reverse(
            client,
            request.params.id,
            request.body.reason.trim(),
            session.user.id,
          );
          await audit(client, request, 'purchase.reversed', session.user.id, request.params.id, {
            receiptNumber: number,
            reason: request.body.reason.trim(),
          });
        });
        return { receipt: await load(pool, request.params.id) };
      } catch (error) {
        return handled(reply, error);
      }
    },
  );

  /** The supplier's invoice kept with the purchase: PDF, photo or Excel, up to 5 MB. */
  app.put<{ Params: { id: string } }>(
    '/api/admin/purchases/:id/attachment',
    { schema: { tags: ['Purchases'], params: idParams, consumes: ['multipart/form-data'] } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...managers]);
      if (!session) return reply;
      const exists = await pool.query('SELECT 1 FROM purchase_receipts WHERE id=$1', [
        request.params.id,
      ]);
      if (!exists.rowCount) return fail(reply, 404, 'PURCHASE_NOT_FOUND', 'Purchase not found.');
      let bytes: Buffer;
      let fileName: string;
      try {
        const file = await request.file();
        if (!file || file.fieldname !== 'file') throw new Error('no file');
        bytes = await file.toBuffer();
        fileName = (file.filename || 'invoice').replace(/[^\w .()-]/g, '_').slice(0, 200);
      } catch {
        return fail(reply, 400, 'INVALID_FILE', 'Attach one file under 5 MB.');
      }
      const kind = sniffAttachment(bytes);
      if (!kind || bytes.length > 5 * 1024 * 1024)
        return fail(
          reply,
          400,
          'INVALID_FILE',
          'Attach the invoice as a PDF, JPG, PNG or Excel (.xlsx) file under 5 MB.',
        );
      await pool.query(
        `INSERT INTO purchase_attachments(receipt_id,file_name,content_type,bytes,uploaded_by)
         VALUES($1,$2,$3,$4,$5) ON CONFLICT (receipt_id) DO UPDATE SET file_name=excluded.file_name,
           content_type=excluded.content_type,bytes=excluded.bytes,uploaded_by=excluded.uploaded_by,
           uploaded_at=now()`,
        [request.params.id, fileName || 'invoice', attachmentTypes[kind], bytes, session.user.id],
      );
      await audit(pool, request, 'purchase.attachment', session.user.id, request.params.id, {
        fileName,
      });
      return reply.code(201).send({ attachment: { fileName, contentType: attachmentTypes[kind] } });
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/admin/purchases/:id/attachment',
    { schema: { tags: ['Purchases'], params: idParams } },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, [...managers]))) return reply;
      const file = await pool.query<{ file_name: string; content_type: string; bytes: Buffer }>(
        'SELECT file_name,content_type,bytes FROM purchase_attachments WHERE receipt_id=$1',
        [request.params.id],
      );
      if (!file.rowCount) return fail(reply, 404, 'NO_ATTACHMENT', 'No invoice file is attached.');
      const row = file.rows[0];
      return reply
        .header('Content-Type', row.content_type)
        .header('Cache-Control', 'private, no-store')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Content-Disposition', `attachment; filename="${row.file_name.replace(/"/g, '')}"`)
        .send(row.bytes);
    },
  );
}
