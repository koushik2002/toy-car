import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from '../http/framework.js';
import {
  assertChanges,
  assertThat,
  BusinessRuleError,
  DatabaseError,
  nextSequence,
  nowIso,
  sql,
  type Db,
  type Statement,
} from '../db/d1.js';
import type { FileStore } from '../platform/files.js';
import type { IdentityConfig } from '../identity/routes.js';
import { requireIdentityRole } from '../identity/routes.js';
import { auditStatement } from '../catalogue/admin.js';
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

/** Dates are stored as 'YYYY-MM-DD' text. */
function day(value: unknown) {
  return value ? String(value).slice(0, 10) : null;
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
    (SELECT COALESCE(sum(quantity*unit_cost_paise),0) FROM purchase_receipt_lines l WHERE l.receipt_id=r.id) AS total_cost,
    (SELECT a.file_name FROM purchase_attachments a WHERE a.receipt_id=r.id) AS attachment_name
   FROM purchase_receipts r JOIN suppliers s ON s.id=r.supplier_id
   LEFT JOIN identity_users u ON u.id=r.created_by
   LEFT JOIN purchase_receipts prev ON prev.id=r.replaces_id`;

/** A random UUID (v4 layout) generated in SQL, for rows written by set-based statements. */
const uuidSql = `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))))`;
/** Reads one field of each element of a JSON array parameter (D1 binds no arrays). */
const field = (name: string, from = 'value') => `json_extract(${from},'$.${name}')`;

/**
 * Rules checked inside the stock-in and reversal batches. Each one fails the whole batch when
 * something changed between reading and writing, so nothing is half-saved.
 */
const ruleFailures: Record<string, [number, string]> = {
  STOCK_CHANGED: [
    409,
    'The stock of a model on this purchase changed while saving (sold, moved or taken to an event). Check it and save again.',
  ],
  PURCHASE_REFERENCE: [400, 'A supplier or model on this purchase does not exist.'],
  PURCHASE_NOT_DRAFT: [409, 'This purchase was already saved.'],
  PURCHASE_NOT_POSTED: [409, 'Only a posted purchase can be reversed.'],
  PURCHASE_STOCK_SOLD: [
    409,
    'Some pieces from this purchase were sold or moved meanwhile, so it cannot be reversed.',
  ],
};

export async function registerPurchaseRoutes(
  app: FastifyInstance,
  db: Db,
  auth: IdentityConfig,
  options: { files: FileStore | null } = { files: null },
) {
  const files = options.files;
  const handled = (reply: FastifyReply, error: unknown) => {
    if (error instanceof PurchaseFailure)
      return fail(reply, error.status, error.code, error.message);
    if (error instanceof BusinessRuleError && ruleFailures[error.rule]) {
      const [status, message] = ruleFailures[error.rule];
      return fail(reply, status, error.rule, message);
    }
    if (error instanceof DatabaseError && error.code === '23505')
      return fail(
        reply,
        409,
        'SKU_TAKEN',
        'A typed SKU is already in use. Leave it blank to get a new one.',
      );
    if (error instanceof DatabaseError && error.code === '23503')
      return fail(
        reply,
        400,
        'PURCHASE_REFERENCE',
        'A supplier or model on this purchase does not exist.',
      );
    throw error;
  };
  const load = async (id: string) => {
    const receipt = await db.query(`${receiptSelect} WHERE r.id=$1`, [id]);
    if (!receipt.rowCount) return null;
    // Piece SKUs are given by a trigger after insert, so they are always read back here.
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
    if (!(await requireIdentityRole(db, request, reply, auth, [...managers]))) return reply;
    const rows = await db.query(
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
      const session = await requireIdentityRole(db, request, reply, auth, [...managers]);
      if (!session) return reply;
      const b = request.body;
      const created = await db.query(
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
      if (!(await requireIdentityRole(db, request, reply, auth, [...managers]))) return reply;
      const values: unknown[] = [];
      const where: string[] = [];
      if (request.query.status) {
        values.push(request.query.status);
        where.push(`r.status=$${values.length}`);
      }
      if (request.query.q?.trim()) {
        values.push(`%${request.query.q.trim().replace(/[\\%_]/g, '\\$&')}%`);
        where.push(
          `(r.receipt_number LIKE $${values.length} ESCAPE '\\' OR s.name LIKE $${values.length} ESCAPE '\\' OR r.supplier_invoice_no LIKE $${values.length} ESCAPE '\\')`,
        );
      }
      const rows = await db.query(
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
      if (!(await requireIdentityRole(db, request, reply, auth, [...managers]))) return reply;
      const receipt = await load(request.params.id);
      return receipt ? { receipt } : fail(reply, 404, 'PURCHASE_NOT_FOUND', 'Purchase not found.');
    },
  );

  /**
   * Stock in: records what came from the supplier in one step. Every row is one piece and gets
   * its own 7-digit SKU with its purchase and sticker price. Models not yet in the shop are
   * created hidden from the website until someone adds a photo and publishes them.
   *
   * D1 has no interactive transaction, so: read and validate everything first, take the receipt
   * number and new model SKUs (sequence-like, before the batch), then write the whole purchase
   * in ONE atomic batch. The batch is set-based — each table gets one INSERT … SELECT FROM
   * json_each(?) with the rows passed as a single JSON parameter — so a 500-row invoice stays
   * far under D1's 100 bound parameters per statement and 1,000 statements per request.
   */
  app.post<{ Body: StockInBody }>(
    '/api/admin/stock-in',
    { bodyLimit: 512 * 1024, schema: { tags: ['Purchases'], body: stockInSchema } },
    async (request, reply) => {
      const session = await requireIdentityRole(db, request, reply, auth, [...managers]);
      if (!session) return reply;
      const actorId = session.user.id;
      const b = request.body;
      const skus = b.rows.map((row) => row.sku?.trim().toUpperCase()).filter(Boolean) as string[];
      if (new Set(skus).size !== skus.length)
        return fail(reply, 400, 'STOCK_IN_SKU', 'The same SKU is typed on two rows.');
      if (skus.length) {
        const taken = await db.query<{ code: string }>(
          'SELECT code FROM catalogue_codes WHERE code IN (SELECT value FROM json_each($1))',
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
        // New models typed on several rows (same name and brand) become one model; the same
        // model from an earlier delivery (same name and brand) gets the new pieces.
        const keyOf = (row: PieceRow) =>
          `${row.name!.trim().toLowerCase()}\u001f${row.brand!.trim().toLowerCase()}`;
        const typedKeys = [...new Set(b.rows.filter((row) => !row.productId).map(keyOf))];
        const known = new Map<string, string>();
        if (typedKeys.length) {
          const existing = await db.query<{ id: string; n: string; b: string }>(
            `SELECT id,lower(trim(name)) AS n,lower(trim(brand)) AS b FROM catalogue_products
              WHERE (lower(trim(name)),lower(trim(brand))) IN
                    (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each($1))
              ORDER BY created_at,id`,
            [typedKeys.map((key) => key.split('\u001f'))],
          );
          for (const row of existing.rows) {
            const key = `${row.n}\u001f${row.b}`;
            if (!known.has(key)) known.set(key, row.id);
          }
        }
        const referenced = [
          ...new Set([
            ...b.rows.flatMap((row) => (row.productId ? [row.productId] : [])),
            ...known.values(),
          ]),
        ];
        const products = new Map<
          string,
          {
            name: string;
            available: number;
            avg_cost_paise: number | null;
            serial_tracking: boolean;
            price_paise: number;
            at_events: number;
          }
        >();
        if (referenced.length) {
          const rows = await db.query<{
            id: string;
            name: string;
            available: number;
            avg_cost_paise: number | null;
            serial_tracking: boolean;
            price_paise: number;
            at_events: number;
          }>(
            `SELECT id,name,available,avg_cost_paise,serial_tracking,price_paise,
               COALESCE((SELECT sum(quantity) FROM event_stock s WHERE s.product_id=p.id),0) AS at_events
               FROM catalogue_products p WHERE id IN (SELECT value FROM json_each($1))`,
            [referenced],
          );
          for (const row of rows.rows) products.set(row.id, row);
        }
        if (products.size !== referenced.length)
          throw new PurchaseFailure(400, 'PURCHASE_REFERENCE', 'A chosen model no longer exists.');
        // An older model counted only by quantity: its pieces on the shelf get SKUs too, so from
        // now on every piece of it can be scanned, sold and traced.
        const converting = referenced.filter((id) => !products.get(id)!.serial_tracking);
        for (const id of converting)
          if (products.get(id)!.at_events > 0)
            throw new PurchaseFailure(
              409,
              'STOCK_AT_EVENT',
              `${products.get(id)!.name} still has pieces at an event. Bring them back before adding new stock of it.`,
            );

        // Numbers are taken like sequences (a failed save skips them; never handed out twice).
        const id = randomUUID();
        const year = new Date(Date.now() + 330 * 60000).getUTCFullYear();
        const receiptNumber = `PR-${year}-${String(await nextSequence(db, 'purchase_receipt_number')).padStart(5, '0')}`;
        const newModels: {
          id: string;
          sku: string;
          name: string;
          brand: string;
          scale: string;
          price: number;
          audit: string;
        }[] = [];
        const productOf: string[] = [];
        for (const row of b.rows) {
          if (row.productId) {
            productOf.push(row.productId);
            continue;
          }
          const key = keyOf(row);
          let productId = known.get(key);
          if (!productId) {
            productId = randomUUID();
            const brand = row.brand!.trim();
            newModels.push({
              id: productId,
              sku: await nextProductCode(db, brand, brand),
              name: row.name!.trim(),
              brand,
              scale: row.scale?.trim() ?? '',
              price: row.stickerPricePaise,
              audit: randomUUID(),
            });
            known.set(key, productId);
          }
          productOf.push(productId);
        }

        // Pieces: typed SKUs first, so generated numbers skip them; then generated ones. A piece
        // without a typed SKU is inserted with a placeholder serial (its id) and code NULL; the
        // trigger gives the next free 7-digit code, then serial_code is set to that code and the
        // placeholder scan code removed — as PostgreSQL's code = serial_code = next code.
        type UnitRow = {
          id: string;
          p: string;
          code: string | null;
          serial: string;
          r: string | null;
          cost: number | null;
          sticker: number;
          pieces: number;
        };
        const units: UnitRow[] = [];
        for (const productId of converting) {
          const p = products.get(productId)!;
          for (let n = 0; n < p.available; n += 1) {
            const unitId = randomUUID();
            units.push({
              id: unitId,
              p: productId,
              code: null,
              serial: unitId,
              r: null,
              cost: p.avg_cost_paise,
              sticker: p.price_paise,
              pieces: 1,
            });
          }
        }
        const pieceRows = b.rows.map((row, index) => {
          const unitId = randomUUID();
          const sku = row.sku?.trim().toUpperCase() || null;
          return {
            id: unitId,
            p: productOf[index],
            code: sku,
            serial: sku ?? unitId,
            r: id,
            cost: row.purchasePricePaise,
            sticker: row.stickerPricePaise,
            pieces: row.piecesInSet ?? 1,
          };
        });
        units.push(...pieceRows.filter((row) => row.code), ...pieceRows.filter((row) => !row.code));
        const generated = units.filter((row) => !row.code).map((row) => row.id);

        // Purchase lines summarise the pieces per model and cost, for Tally and history; and
        // each model's stock, average cost and movement.
        const byProduct = new Map<string, number[]>();
        productOf.forEach((productId, index) =>
          byProduct.set(productId, [...(byProduct.get(productId) ?? []), index]),
        );
        const lines: { id: string; p: string; q: number; cost: number; pos: number }[] = [];
        const perProduct: { p: string; count: number; spent: number; mv: string }[] = [];
        for (const productId of [...byProduct.keys()].sort()) {
          const indexes = byProduct.get(productId)!;
          const byCost = new Map<number, number>();
          for (const index of indexes)
            byCost.set(
              b.rows[index].purchasePricePaise,
              (byCost.get(b.rows[index].purchasePricePaise) ?? 0) + 1,
            );
          for (const [cost, quantity] of byCost)
            lines.push({
              id: randomUUID(),
              p: productId,
              q: quantity,
              cost,
              pos: lines.length + 1,
            });
          perProduct.push({
            p: productId,
            count: indexes.length,
            spent: indexes.reduce((sum, index) => sum + b.rows[index].purchasePricePaise, 0),
            mv: randomUUID(),
          });
        }

        const now = nowIso();
        const statements: Statement[] = [
          sql(
            `INSERT INTO suppliers(id,name,created_by) VALUES($1,$2,$3)
             ON CONFLICT (name_key) DO UPDATE SET active=1`,
            [randomUUID(), b.supplierName.trim(), actorId],
          ),
          // Inserted as a draft; posted at the end of this batch.
          sql(
            `INSERT INTO purchase_receipts(id,receipt_number,supplier_id,supplier_invoice_no,
               supplier_invoice_date,note,shipping_paise,created_by,created_at,updated_at)
             VALUES($1,$2,(SELECT id FROM suppliers WHERE name_key=lower(trim($3))),$4,$5,$6,$7,$8,$9,$9)`,
            [
              id,
              receiptNumber,
              b.supplierName,
              b.supplierInvoiceNo?.trim() ?? '',
              b.supplierInvoiceDate || null,
              b.note?.trim() ?? '',
              b.shippingPaise ?? 0,
              actorId,
              now,
            ],
          ),
        ];
        if (newModels.length)
          statements.push(
            sql(
              `INSERT INTO catalogue_products(id,sku,name,brand,series,scale,price_paise,mrp_paise,serial_tracking)
               SELECT ${field('id')},${field('sku')},${field('name')},${field('brand')},${field('brand')},
                      ${field('scale')},${field('price')},${field('price')},1
                 FROM json_each($1) ORDER BY key`,
              [newModels],
            ),
            sql(
              `INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,metadata)
               SELECT ${field('audit')},$2,'product.created',${field('id')},$3,json_object('source',$4)
                 FROM json_each($1)`,
              [newModels, actorId, request.id, receiptNumber],
            ),
          );
        if (converting.length)
          statements.push(
            // The shelf count read above is still true, nothing is at an event, and the model is
            // still counted by quantity — otherwise the pieces given SKUs would be wrong.
            assertThat(
              `NOT EXISTS (SELECT 1 FROM json_each($1) c JOIN catalogue_products p ON p.id=json_extract(c.value,'$.id')
                 WHERE p.serial_tracking<>0 OR p.available<>json_extract(c.value,'$.available')
                    OR EXISTS (SELECT 1 FROM event_stock s WHERE s.product_id=p.id AND s.quantity>0))`,
              [
                converting.map((productId) => ({
                  id: productId,
                  available: products.get(productId)!.available,
                })),
              ],
              'STOCK_CHANGED',
            ),
            sql(
              'UPDATE catalogue_products SET serial_tracking=1 WHERE id IN (SELECT value FROM json_each($1))',
              [converting],
            ),
          );
        statements.push(
          sql(
            `INSERT INTO inventory_units(id,product_id,code,serial_code,purchase_receipt_id,
               purchase_price_paise,sticker_price_paise,pieces_total,pieces_left,created_at)
             SELECT ${field('id')},${field('p')},${field('code')},${field('serial')},${field('r')},
                    ${field('cost')},${field('sticker')},${field('pieces')},${field('pieces')},$2
               FROM json_each($1) ORDER BY key`,
            [units, now],
          ),
        );
        if (generated.length)
          statements.push(
            sql(
              `DELETE FROM catalogue_codes WHERE kind='serial' AND code=upper(unit_id)
                 AND unit_id IN (SELECT value FROM json_each($1))`,
              [generated],
            ),
            sql(
              'UPDATE inventory_units SET serial_code=code WHERE id IN (SELECT value FROM json_each($1))',
              [generated],
            ),
          );
        statements.push(
          sql(
            `INSERT INTO purchase_receipt_lines(id,receipt_id,product_id,quantity,unit_cost_paise,position)
             SELECT ${field('id')},$2,${field('p')},${field('q')},${field('cost')},${field('pos')}
               FROM json_each($1)`,
            [lines, id],
          ),
          // Stock and average cost (purchase price includes GST and its share of shipping),
          // computed from the row as it is when the batch runs.
          sql(
            `UPDATE catalogue_products SET
               available=available+d.cnt,
               avg_cost_paise=CASE WHEN avg_cost_paise IS NULL OR available+d.at<=0
                 THEN CAST(round(d.spent*1.0/d.cnt) AS INTEGER)
                 ELSE CAST(round((avg_cost_paise*(available+d.at)+d.spent)*1.0/(available+d.at+d.cnt)) AS INTEGER) END,
               updated_at=$2
             FROM (SELECT ${field('p')} AS pid,${field('count')} AS cnt,${field('spent')} AS spent,
                     COALESCE((SELECT sum(quantity) FROM event_stock s WHERE s.product_id=${field('p')}),0) AS at
                     FROM json_each($1)) AS d
            WHERE catalogue_products.id=d.pid`,
            [perProduct, now],
          ),
          assertChanges(perProduct.length, 'PURCHASE_REFERENCE'),
          sql(
            `INSERT INTO inventory_movements(id,product_id,delta,after_available,reason,source_key,actor_id)
             SELECT ${field('mv', 'd.value')},p.id,${field('count', 'd.value')},p.available,$2,'purchase:' || $3 || ':' || p.id,$4
               FROM json_each($1) d JOIN catalogue_products p ON p.id=${field('p', 'd.value')}`,
            [perProduct, `Stock in ${receiptNumber}`, id, actorId],
          ),
          // Saved last: from here on its lines are part of the stock history and never change.
          sql(
            "UPDATE purchase_receipts SET status='posted',posted_at=$2,posted_by=$3 WHERE id=$1 AND status='draft'",
            [id, now, actorId],
          ),
          assertChanges(1, 'PURCHASE_NOT_DRAFT'),
          auditStatement(request, 'purchase.posted', actorId, id, {
            receiptNumber,
            pieces: b.rows.length,
          }),
        );
        await db.batch(statements);
        return reply.code(201).send({ receipt: await load(id) });
      } catch (error) {
        return handled(reply, error);
      }
    },
  );

  /**
   * Takes a posted purchase's stock back out. Refused if those items were already sold.
   * Reads and checks first (for clear messages), then returns the statements for one batch
   * that re-checks everything: the receipt is still posted, every one of its pieces is still
   * available in the store (not sold, reserved or at an event) and each model still has that
   * many in the store.
   */
  async function reverse(id: string, reason: string, actorId: string) {
    const row = await db.one<{ receipt_number: string; status: string }>(
      'SELECT receipt_number,status FROM purchase_receipts WHERE id=$1',
      [id],
    );
    if (!row) throw new PurchaseFailure(404, 'PURCHASE_NOT_FOUND', 'Purchase not found.');
    if (row.status !== 'posted')
      throw new PurchaseFailure(
        409,
        'PURCHASE_NOT_POSTED',
        'Only a posted purchase can be reversed.',
      );
    const totals = await db.query<{
      product_id: string;
      quantity: number;
      cost: number;
      name: string;
      available: number;
      serial_tracking: boolean;
      units_here: number;
    }>(
      `SELECT l.product_id,sum(l.quantity) AS quantity,sum(l.quantity*l.unit_cost_paise) AS cost,
              p.name,p.available,p.serial_tracking,
              (SELECT count(*) FROM inventory_units u WHERE u.purchase_receipt_id=$1 AND u.product_id=l.product_id
                 AND u.state='available' AND u.event_id IS NULL) AS units_here
         FROM purchase_receipt_lines l JOIN catalogue_products p ON p.id=l.product_id
        WHERE l.receipt_id=$1 GROUP BY l.product_id ORDER BY l.product_id`,
      [id],
    );
    for (const p of totals.rows) {
      if (p.available < p.quantity)
        throw new PurchaseFailure(
          409,
          'PURCHASE_STOCK_SOLD',
          `Only ${p.available} × ${p.name} left in the store; ${p.quantity} came in on this purchase. Some were sold or moved.`,
        );
      if (p.serial_tracking && p.units_here !== p.quantity)
        throw new PurchaseFailure(
          409,
          'PURCHASE_STOCK_SOLD',
          `Some ${p.name} units from this purchase were sold or moved.`,
        );
    }
    const numbered = totals.rows.filter((p) => p.serial_tracking);
    const now = nowIso();
    const storeReason = `Purchase ${row.receipt_number} reversed: ${reason}`.slice(0, 500);
    const statements: Statement[] = [
      sql(
        `UPDATE purchase_receipts SET status='reversed',reversed_at=$2,reversed_by=$3,reverse_reason=$4,
           version=version+1,updated_at=$2 WHERE id=$1 AND status='posted'`,
        [id, now, actorId, reason],
      ),
      assertChanges(1, 'PURCHASE_NOT_POSTED'),
    ];
    if (numbered.length)
      statements.push(
        sql(
          `UPDATE inventory_units SET state='quarantine'
            WHERE purchase_receipt_id=$1 AND product_id IN (SELECT value FROM json_each($2))
              AND state='available' AND event_id IS NULL`,
          [id, numbered.map((p) => p.product_id)],
        ),
        // Every piece of this purchase must still be in the store: one sold meanwhile fails it.
        assertChanges(
          numbered.reduce((sum, p) => sum + p.quantity, 0),
          'PURCHASE_STOCK_SOLD',
        ),
      );
    statements.push(
      sql(
        `UPDATE catalogue_products SET
           available=available-d.qty,
           avg_cost_paise=CASE WHEN avg_cost_paise IS NULL OR available+d.at-d.qty<=0 THEN avg_cost_paise
             ELSE max(0,CAST(round((avg_cost_paise*(available+d.at)-d.cost)*1.0/(available+d.at-d.qty)) AS INTEGER)) END,
           updated_at=$2
         FROM (SELECT ${field('p')} AS pid,${field('q')} AS qty,${field('c')} AS cost,
                 COALESCE((SELECT sum(quantity) FROM event_stock s WHERE s.product_id=${field('p')}),0) AS at
                 FROM json_each($1)) AS d
        WHERE catalogue_products.id=d.pid AND catalogue_products.available>=d.qty`,
        [totals.rows.map((p) => ({ p: p.product_id, q: p.quantity, c: p.cost })), now],
      ),
      assertChanges(totals.rows.length, 'PURCHASE_STOCK_SOLD'),
      // One movement per purchase line, each with the store count right after it.
      sql(
        `INSERT INTO inventory_movements(id,product_id,delta,after_available,reason,source_key,actor_id)
         SELECT ${uuidSql},l.product_id,-l.quantity,
                p.available+COALESCE(sum(l.quantity) OVER (PARTITION BY l.product_id ORDER BY l.position
                  ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING),0),
                $2,'purchase-reversal:' || $1 || ':' || l.id,$3
           FROM purchase_receipt_lines l JOIN catalogue_products p ON p.id=l.product_id
          WHERE l.receipt_id=$1`,
        [id, storeReason, actorId],
      ),
    );
    return { statements, receiptNumber: row.receipt_number };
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
      const session = await requireIdentityRole(db, request, reply, auth, [...managers]);
      if (!session) return reply;
      try {
        const reason = request.body.reason.trim();
        const reversal = await reverse(request.params.id, reason, session.user.id);
        await db.batch([
          ...reversal.statements,
          auditStatement(request, 'purchase.reversed', session.user.id, request.params.id, {
            receiptNumber: reversal.receiptNumber,
            reason,
          }),
        ]);
        return { receipt: await load(request.params.id) };
      } catch (error) {
        return handled(reply, error);
      }
    },
  );

  /**
   * The supplier's invoice kept with the purchase: PDF, photo or Excel, up to 5 MB. The file
   * goes to R2 (purchases/<receiptId>/<uuid>); the row keeps its key and size.
   */
  app.put<{ Params: { id: string } }>(
    '/api/admin/purchases/:id/attachment',
    { schema: { tags: ['Purchases'], params: idParams, consumes: ['multipart/form-data'] } },
    async (request, reply) => {
      const session = await requireIdentityRole(db, request, reply, auth, [...managers]);
      if (!session) return reply;
      if (!files)
        return fail(reply, 503, 'FILES_NOT_CONFIGURED', 'Invoice file storage is not available.');
      const exists = await db.query('SELECT 1 FROM purchase_receipts WHERE id=$1', [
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
      const contentType = attachmentTypes[kind];
      const previous = await db.one<{ object_key: string }>(
        'SELECT object_key FROM purchase_attachments WHERE receipt_id=$1',
        [request.params.id],
      );
      // Upload first, then record it; if recording fails the new object is removed again.
      const objectKey = `purchases/${request.params.id}/${randomUUID()}`;
      await files.put(objectKey, bytes, { contentType, cacheControl: 'private, no-store' });
      try {
        await db.batch([
          sql(
            `INSERT INTO purchase_attachments(receipt_id,file_name,content_type,object_key,size_bytes,uploaded_by,uploaded_at)
             VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (receipt_id) DO UPDATE SET file_name=excluded.file_name,
               content_type=excluded.content_type,object_key=excluded.object_key,size_bytes=excluded.size_bytes,
               uploaded_by=excluded.uploaded_by,uploaded_at=excluded.uploaded_at`,
            [
              request.params.id,
              fileName || 'invoice',
              contentType,
              objectKey,
              bytes.length,
              session.user.id,
              nowIso(),
            ],
          ),
          auditStatement(request, 'purchase.attachment', session.user.id, request.params.id, {
            fileName,
          }),
        ]);
      } catch (error) {
        await files.delete(objectKey).catch(() => undefined);
        throw error;
      }
      // The replaced file is no longer referenced.
      if (previous && previous.object_key !== objectKey)
        await files
          .delete(previous.object_key)
          .catch((error) => request.log.warn({ err: error }, 'Old invoice file not removed'));
      return reply.code(201).send({ attachment: { fileName, contentType } });
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/admin/purchases/:id/attachment',
    { schema: { tags: ['Purchases'], params: idParams } },
    async (request, reply) => {
      if (!(await requireIdentityRole(db, request, reply, auth, [...managers]))) return reply;
      if (!files)
        return fail(reply, 503, 'FILES_NOT_CONFIGURED', 'Invoice file storage is not available.');
      const row = await db.one<{ file_name: string; content_type: string; object_key: string }>(
        'SELECT file_name,content_type,object_key FROM purchase_attachments WHERE receipt_id=$1',
        [request.params.id],
      );
      if (!row) return fail(reply, 404, 'NO_ATTACHMENT', 'No invoice file is attached.');
      const stored = await files.get(row.object_key);
      if (!stored) return fail(reply, 404, 'NO_ATTACHMENT', 'No invoice file is attached.');
      return reply
        .header('Content-Type', row.content_type)
        .header('Cache-Control', 'private, no-store')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Content-Disposition', `attachment; filename="${row.file_name.replace(/"/g, '')}"`)
        .send(stored.bytes);
    },
  );
}
