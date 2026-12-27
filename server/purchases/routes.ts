import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import type { IdentityConfig } from '../identity/routes.js';
import { requireIdentityRole } from '../identity/routes.js';
import { audit } from '../catalogue/admin.js';
import { nextUnitCodes } from '../catalogue/series-codes.js';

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
type Line = { productId: string; quantity: number; unitCostPaise: number };
type ReceiptBody = {
  supplierId: string;
  supplierInvoiceNo?: string;
  supplierInvoiceDate?: string | null;
  note?: string;
  lines: Line[];
  version?: number;
};
const receiptSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['supplierId', 'lines'],
  properties: {
    supplierId: { type: 'string', format: 'uuid' },
    supplierInvoiceNo: { type: 'string', maxLength: 60 },
    supplierInvoiceDate: { anyOf: [{ type: 'string', format: 'date' }, { type: 'null' }] },
    note: { type: 'string', maxLength: 500 },
    version: { type: 'integer', minimum: 1 },
    lines: {
      type: 'array',
      minItems: 1,
      maxItems: 500,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['productId', 'quantity', 'unitCostPaise'],
        properties: {
          productId: { type: 'string', format: 'uuid' },
          quantity: { type: 'integer', minimum: 1, maximum: 10000 },
          unitCostPaise: { type: 'integer', minimum: 0, maximum: 100000000 },
        },
      },
    },
  },
} as const;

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
  };
}
const receiptSelect = `SELECT r.*,s.name AS supplier_name,u.name AS created_by_name,
    prev.receipt_number AS replaces_number,
    (SELECT n.receipt_number FROM purchase_receipts n WHERE n.replaces_id=r.id ORDER BY n.created_at DESC LIMIT 1) AS replaced_by_number,
    (SELECT count(*) FROM purchase_receipt_lines l WHERE l.receipt_id=r.id) AS line_count,
    (SELECT COALESCE(sum(quantity),0) FROM purchase_receipt_lines l WHERE l.receipt_id=r.id) AS units,
    (SELECT COALESCE(sum(quantity::bigint*unit_cost_paise),0) FROM purchase_receipt_lines l WHERE l.receipt_id=r.id) AS total_cost
   FROM purchase_receipts r JOIN suppliers s ON s.id=r.supplier_id
   LEFT JOIN identity_users u ON u.id=r.created_by
   LEFT JOIN purchase_receipts prev ON prev.id=r.replaces_id`;

async function writeLines(client: PoolClient, receiptId: string, lines: Line[]) {
  await client.query('DELETE FROM purchase_receipt_lines WHERE receipt_id=$1', [receiptId]);
  for (const [index, line] of lines.entries())
    await client.query(
      `INSERT INTO purchase_receipt_lines(id,receipt_id,product_id,quantity,unit_cost_paise,position)
       VALUES($1,$2,$3,$4,$5,$6)`,
      [randomUUID(), receiptId, line.productId, line.quantity, line.unitCostPaise, index + 1],
    );
}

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
    const lines = await db.query(
      `SELECT l.product_id,l.quantity,l.unit_cost_paise,p.code,p.sku,p.name,p.serial_tracking
         FROM purchase_receipt_lines l JOIN catalogue_products p ON p.id=l.product_id
        WHERE l.receipt_id=$1 ORDER BY l.position`,
      [id],
    );
    return {
      ...exposeReceipt(receipt.rows[0]),
      lines: lines.rows.map((row) => ({
        productId: row.product_id,
        code: row.code,
        sku: row.sku,
        name: row.name,
        serialTracking: row.serial_tracking,
        quantity: row.quantity,
        unitCostPaise: row.unit_cost_paise,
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

  app.post<{ Body: ReceiptBody }>(
    '/api/admin/purchases',
    { bodyLimit: 512 * 1024, schema: { tags: ['Purchases'], body: receiptSchema } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...managers]);
      if (!session) return reply;
      const b = request.body;
      try {
        const id = await transaction(async (client) => {
          const id = randomUUID();
          const number = await client.query<{ value: string }>(
            `SELECT 'PR-' || to_char(now() AT TIME ZONE 'Asia/Kolkata','YYYY') || '-' ||
               lpad(nextval('purchase_receipt_number_seq')::text,5,'0') AS value`,
          );
          await client.query(
            `INSERT INTO purchase_receipts(id,receipt_number,supplier_id,supplier_invoice_no,
               supplier_invoice_date,note,created_by) VALUES($1,$2,$3,$4,$5,$6,$7)`,
            [
              id,
              number.rows[0].value,
              b.supplierId,
              b.supplierInvoiceNo?.trim() ?? '',
              b.supplierInvoiceDate || null,
              b.note?.trim() ?? '',
              session.user.id,
            ],
          );
          await writeLines(client, id, b.lines);
          return id;
        });
        return reply.code(201).send({ receipt: await load(pool, id) });
      } catch (error) {
        return handled(reply, error);
      }
    },
  );

  app.put<{ Params: { id: string }; Body: ReceiptBody }>(
    '/api/admin/purchases/:id',
    {
      bodyLimit: 512 * 1024,
      schema: { tags: ['Purchases'], params: idParams, body: receiptSchema },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...managers]);
      if (!session) return reply;
      const b = request.body;
      try {
        await transaction(async (client) => {
          const updated = await client.query(
            `UPDATE purchase_receipts SET supplier_id=$3,supplier_invoice_no=$4,supplier_invoice_date=$5,
               note=$6,version=version+1,updated_at=now()
              WHERE id=$1 AND status='draft' AND ($2::int IS NULL OR version=$2)`,
            [
              request.params.id,
              b.version ?? null,
              b.supplierId,
              b.supplierInvoiceNo?.trim() ?? '',
              b.supplierInvoiceDate || null,
              b.note?.trim() ?? '',
            ],
          );
          if (!updated.rowCount)
            throw new PurchaseFailure(
              409,
              'PURCHASE_CHANGED',
              'Only a draft can be edited, and it was changed elsewhere or posted.',
            );
          await writeLines(client, request.params.id, b.lines);
        });
        return { receipt: await load(pool, request.params.id) };
      } catch (error) {
        return handled(reply, error);
      }
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/api/admin/purchases/:id',
    { schema: { tags: ['Purchases'], params: idParams } },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, [...managers]))) return reply;
      const removed = await pool.query(
        "DELETE FROM purchase_receipts WHERE id=$1 AND status='draft'",
        [request.params.id],
      );
      if (!removed.rowCount)
        return fail(reply, 409, 'PURCHASE_NOT_DRAFT', 'Only a draft can be deleted.');
      return reply.code(204).send();
    },
  );

  app.post<{ Params: { id: string }; Body: { version: number } }>(
    '/api/admin/purchases/:id/post',
    {
      schema: {
        tags: ['Purchases'],
        params: idParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['version'],
          properties: { version: { type: 'integer', minimum: 1 } },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...managers]);
      if (!session) return reply;
      try {
        await transaction(async (client) => {
          const receipt = await client.query<{
            receipt_number: string;
            version: number;
            status: string;
          }>('SELECT receipt_number,version,status FROM purchase_receipts WHERE id=$1 FOR UPDATE', [
            request.params.id,
          ]);
          const row = receipt.rows[0];
          if (!row) throw new PurchaseFailure(404, 'PURCHASE_NOT_FOUND', 'Purchase not found.');
          if (row.status !== 'draft')
            throw new PurchaseFailure(
              409,
              'PURCHASE_NOT_DRAFT',
              'This purchase is already posted.',
            );
          if (row.version !== request.body.version)
            throw new PurchaseFailure(
              409,
              'PURCHASE_CHANGED',
              'This purchase was changed elsewhere. Reload it.',
            );
          const lines = await client.query<{
            id: string;
            product_id: string;
            quantity: number;
            unit_cost_paise: number;
          }>(
            'SELECT id,product_id,quantity,unit_cost_paise FROM purchase_receipt_lines WHERE receipt_id=$1 ORDER BY product_id,position',
            [request.params.id],
          );
          if (!lines.rowCount)
            throw new PurchaseFailure(400, 'PURCHASE_EMPTY', 'Add at least one model.');
          // Products are locked in one order, the same lock checkout and billing use.
          for (const line of lines.rows) {
            const product = await client.query<{
              available: number;
              avg_cost_paise: number | null;
              serial_tracking: boolean;
              brand: string;
              series: string;
              at_events: number;
            }>(
              `SELECT available,avg_cost_paise,serial_tracking,brand,series,
                 COALESCE((SELECT sum(quantity) FROM event_stock s WHERE s.product_id=p.id),0)::int AS at_events
                 FROM catalogue_products p WHERE id=$1 FOR UPDATE`,
              [line.product_id],
            );
            const p = product.rows[0];
            const onHand = p.available + p.at_events;
            // Moving average over everything the shop owns; the first purchase sets the cost.
            const average =
              p.avg_cost_paise === null || onHand <= 0
                ? line.unit_cost_paise
                : Math.round(
                    (p.avg_cost_paise * onHand + line.unit_cost_paise * line.quantity) /
                      (onHand + line.quantity),
                  );
            const updated = await client.query<{ available: number }>(
              `UPDATE catalogue_products SET available=available+$2,avg_cost_paise=$3,updated_at=now()
                WHERE id=$1 RETURNING available`,
              [line.product_id, line.quantity, average],
            );
            if (p.serial_tracking) {
              const codes = await nextUnitCodes(
                client,
                p.brand,
                p.series || p.brand,
                line.quantity,
              );
              for (const code of codes)
                await client.query(
                  'INSERT INTO inventory_units(id,product_id,serial_code,purchase_receipt_id) VALUES($1,$2,$3,$4)',
                  [randomUUID(), line.product_id, code, request.params.id],
                );
            }
            await client.query(
              `INSERT INTO inventory_movements(id,product_id,delta,after_available,reason,source_key,actor_id)
               VALUES($1,$2,$3,$4,$5,$6,$7)`,
              [
                randomUUID(),
                line.product_id,
                line.quantity,
                updated.rows[0].available,
                `Purchase ${row.receipt_number}`,
                `purchase:${request.params.id}:${line.id}`,
                session.user.id,
              ],
            );
          }
          await client.query(
            "UPDATE purchase_receipts SET status='posted',posted_at=now(),posted_by=$2,version=version+1 WHERE id=$1",
            [request.params.id, session.user.id],
          );
          await audit(client, request, 'purchase.posted', session.user.id, request.params.id, {
            receiptNumber: row.receipt_number,
          });
        });
        return { receipt: await load(pool, request.params.id) };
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
              AND state='available' AND event_id IS NULL FOR UPDATE)
            RETURNING id`,
          [id, line.product_id],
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

  app.post<{ Params: { id: string }; Body: { reason: string } }>(
    '/api/admin/purchases/:id/edit',
    { schema: { tags: ['Purchases'], params: idParams, body: reasonBody } },
    async (request, reply) => {
      // "Edit" of a posted purchase: reverse it and open an editable copy that replaces it.
      const session = await requireIdentityRole(pool, request, reply, auth, [...managers]);
      if (!session) return reply;
      try {
        const copyId = await transaction(async (client) => {
          const number = await reverse(
            client,
            request.params.id,
            `Edited: ${request.body.reason.trim()}`,
            session.user.id,
          );
          const copyId = randomUUID();
          const next = await client.query<{ value: string }>(
            `SELECT 'PR-' || to_char(now() AT TIME ZONE 'Asia/Kolkata','YYYY') || '-' ||
               lpad(nextval('purchase_receipt_number_seq')::text,5,'0') AS value`,
          );
          await client.query(
            `INSERT INTO purchase_receipts(id,receipt_number,supplier_id,supplier_invoice_no,supplier_invoice_date,
               note,replaces_id,created_by)
             SELECT $2,$3,supplier_id,supplier_invoice_no,supplier_invoice_date,note,id,$4
               FROM purchase_receipts WHERE id=$1`,
            [request.params.id, copyId, next.rows[0].value, session.user.id],
          );
          await client.query(
            `INSERT INTO purchase_receipt_lines(id,receipt_id,product_id,quantity,unit_cost_paise,position)
             SELECT gen_random_uuid(),$2,product_id,quantity,unit_cost_paise,position
               FROM purchase_receipt_lines WHERE receipt_id=$1`,
            [request.params.id, copyId],
          );
          await audit(client, request, 'purchase.edited', session.user.id, request.params.id, {
            receiptNumber: number,
            replacement: next.rows[0].value,
            reason: request.body.reason.trim(),
          });
          return copyId;
        });
        return reply.code(201).send({ receipt: await load(pool, copyId) });
      } catch (error) {
        return handled(reply, error);
      }
    },
  );
}
