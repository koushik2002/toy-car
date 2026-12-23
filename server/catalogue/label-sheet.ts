import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { requireIdentityRole, type IdentityConfig } from '../identity/routes.js';
import { elementsSchema, labelError, type Layout } from './label-designer.js';

const states = ['available', 'reserved', 'sold', 'quarantine', 'frozen', 'missing', 'opened'];
const uuidPattern = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
const idParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', pattern: uuidPattern } },
} as const;
const layoutSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['width_mm', 'height_mm'],
  properties: {
    brand: { type: 'string', maxLength: 18 },
    website: { type: 'string', maxLength: 25 },
    social: { type: 'string', maxLength: 27 },
    width_mm: { type: 'integer', minimum: 40, maximum: 100 },
    height_mm: { type: 'integer', minimum: 20, maximum: 60 },
    elements: elementsSchema,
  },
} as const;
type LayoutBody = Partial<Layout> & Pick<Layout, 'width_mm' | 'height_mm'>;
const normalise = (layout: LayoutBody): Layout => ({
  brand: layout.brand?.trim() ?? '',
  website: layout.website?.trim() ?? '',
  social: layout.social?.trim() ?? '',
  width_mm: layout.width_mm,
  height_mm: layout.height_mm,
  elements: layout.elements ?? null,
});

/** The Barcode labels pieces sheet, and creating, renaming and deleting saved label templates. */
export async function registerLabelSheet(app: FastifyInstance, pool: Pool, auth: IdentityConfig) {
  // Pieces to print: filter by model, purchase, date added and state; search by barcode.
  app.get<{
    Querystring: {
      q?: string;
      productId?: string;
      receiptId?: string;
      state?: string;
      from?: string;
      to?: string;
      limit?: number;
    };
  }>(
    '/api/admin/label-pieces',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            q: { type: 'string', maxLength: 100 },
            productId: { type: 'string', pattern: uuidPattern },
            receiptId: { type: 'string', pattern: uuidPattern },
            state: { enum: [...states, 'all'] },
            from: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
            to: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
            limit: { type: 'integer', minimum: 1, maximum: 500 },
          },
        },
      },
    },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, ['admin', 'super_admin'])))
        return reply;
      const { q, productId, receiptId, from, to } = request.query;
      const state = request.query.state ?? 'available';
      const search = q?.trim() ?? '';
      const contains = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
      const where = `($1='' OR u.serial_code ILIKE $2 ESCAPE '\\' OR p.sku ILIKE $2 ESCAPE '\\' OR p.name ILIKE $2 ESCAPE '\\')
         AND ($3::uuid IS NULL OR u.product_id=$3)
         AND ($4::uuid IS NULL OR i.receipt_id=$4)
         AND ($5='all' OR u.state=$5)
         AND ($6::date IS NULL OR u.created_at>=$6::date)
         AND ($7::date IS NULL OR u.created_at<$7::date+1)`;
      const params = [
        search,
        contains,
        productId ?? null,
        receiptId ?? null,
        state,
        from ?? null,
        to ?? null,
      ];
      const from_ = `FROM inventory_units u JOIN catalogue_products p ON p.id=u.product_id
         LEFT JOIN catalogue_supplier_receipt_items i ON i.id=u.receipt_item_id
         LEFT JOIN catalogue_supplier_receipts r ON r.id=i.receipt_id`;
      // One after another: a single database connection can serve them all.
      const rows = await pool.query(
        `SELECT u.id,u.serial_code AS "serialCode",u.state,u.created_at AS "createdAt",u.custom_fields AS "customFields",
           p.id AS "productId",p.name,p.sku,p.brand,p.series,r.id AS "receiptId",
           COALESCE(r.name,r.supplier_name,r.invoice_reference) AS "receiptName",
           (SELECT count(*)::int FROM inventory_label_reprints x WHERE x.unit_id=u.id) AS "reprintCount"
         ${from_} WHERE ${where}
         ORDER BY u.created_at DESC,u.id DESC LIMIT $8`,
        [...params, request.query.limit ?? 200],
      );
      const total = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n ${from_} WHERE ${where}`,
        params,
      );
      const models = await pool.query(
        `SELECT p.id,p.name FROM catalogue_products p
         WHERE EXISTS (SELECT 1 FROM inventory_units u WHERE u.product_id=p.id) ORDER BY p.name LIMIT 1000`,
      );
      const receipts = await pool.query(
        `SELECT r.id,COALESCE(r.name,r.supplier_name,r.invoice_reference,'Purchase') AS name,
           COALESCE(r.purchase_date,r.received_at::date)::text AS date
         FROM catalogue_supplier_receipts r
         WHERE EXISTS (SELECT 1 FROM catalogue_supplier_receipt_items i JOIN inventory_units u ON u.receipt_item_id=i.id WHERE i.receipt_id=r.id)
         ORDER BY COALESCE(r.purchase_date,r.received_at::date) DESC,r.received_at DESC LIMIT 300`,
      );
      return reply.header('Cache-Control', 'no-store').send({
        items: rows.rows,
        total: total.rows[0].n,
        models: models.rows,
        receipts: receipts.rows,
      });
    },
  );

  const requireSuper = (
    request: Parameters<typeof requireIdentityRole>[1],
    reply: Parameters<typeof requireIdentityRole>[2],
  ) => requireIdentityRole(pool, request, reply, auth, ['super_admin']);
  const audit = (
    client: Pick<Pool, 'query'>,
    requestId: string,
    action: string,
    actor: string,
    entity: string,
    metadata: Record<string, unknown>,
  ) =>
    client.query(
      'INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,metadata) VALUES ($1,$2,$3,$4,$5,$6)',
      [randomUUID(), actor, action, entity, requestId, JSON.stringify(metadata)],
    );

  // A new saved template, from a layout (a duplicate, or the one being designed).
  app.post<{ Body: { name?: string; layout: LayoutBody } }>(
    '/api/admin/label-templates',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['layout'],
          properties: { name: { type: 'string', maxLength: 100 }, layout: layoutSchema },
        },
      },
    },
    async (request, reply) => {
      const session = await requireSuper(request, reply);
      if (!session) return reply;
      const layout = normalise(request.body.layout);
      const invalid = labelError(layout);
      if (invalid)
        return reply.code(400).send({ error: { code: 'LABEL_LAYOUT_INVALID', message: invalid } });
      const id = randomUUID();
      const name = request.body.name?.trim() ?? '';
      await pool.query(
        'INSERT INTO catalogue_label_templates(id,name,layout,created_by) VALUES($1,$2,$3,$4)',
        [id, name, JSON.stringify(layout), session.user.id],
      );
      await audit(pool, request.id, 'label.template_created', session.user.id, id, { name });
      return reply.code(201).send({ id });
    },
  );

  app.patch<{ Params: { id: string }; Body: { name: string } }>(
    '/api/admin/label-templates/:id',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['name'],
          properties: { name: { type: 'string', maxLength: 100 } },
        },
      },
    },
    async (request, reply) => {
      const session = await requireSuper(request, reply);
      if (!session) return reply;
      const name = request.body.name.trim();
      const result = await pool.query<{ name: string }>(
        `UPDATE catalogue_label_templates t SET name=$2,updated_at=now()
         FROM (SELECT name FROM catalogue_label_templates WHERE id=$1) old
         WHERE t.id=$1 RETURNING old.name`,
        [request.params.id, name],
      );
      if (!result.rowCount)
        return reply.code(404).send({ error: { message: 'Template not found.' } });
      await audit(pool, request.id, 'label.template_renamed', session.user.id, request.params.id, {
        from: result.rows[0].name,
        to: name,
      });
      return { saved: true };
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/api/admin/label-templates/:id',
    { schema: { params: idParams } },
    async (request, reply) => {
      const session = await requireSuper(request, reply);
      if (!session) return reply;
      const result = await pool.query<{ name: string }>(
        'DELETE FROM catalogue_label_templates WHERE id=$1 RETURNING name',
        [request.params.id],
      );
      if (!result.rowCount)
        return reply.code(404).send({ error: { message: 'Template not found.' } });
      await audit(pool, request.id, 'label.template_deleted', session.user.id, request.params.id, {
        name: result.rows[0].name,
      });
      return { deleted: true };
    },
  );
}
