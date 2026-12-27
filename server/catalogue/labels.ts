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
const mm = { type: 'number', minimum: 0, maximum: 300 } as const;
/** One thing on the label. Everything a person can set is bounded here. */
const elementSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'type', 'x', 'y', 'w', 'h'],
  properties: {
    id: { type: 'string', minLength: 1, maxLength: 40, pattern: '^[A-Za-z0-9_-]+$' },
    type: { type: 'string', enum: ['text', 'barcode', 'qr', 'line', 'box', 'ellipse', 'image'] },
    field: {
      type: 'string',
      enum: [
        'custom',
        'code',
        'name',
        'brandScale',
        'brand',
        'scale',
        'sticker',
        'mrp',
        'shop',
        'set',
        'date',
      ],
    },
    rotate: { type: 'integer', enum: [0, 90, 180, 270] },
    fontFamily: { type: 'string', enum: ['sans', 'condensed', 'serif', 'mono'] },
    underline: { type: 'boolean' },
    vAlign: { type: 'string', enum: ['top', 'middle', 'bottom'] },
    autoFit: { type: 'boolean' },
    invert: { type: 'boolean' },
    fill: { type: 'boolean' },
    radius: { type: 'number', minimum: 0, maximum: 20 },
    symbology: { type: 'string', enum: ['code128', 'code39', 'ean13', 'qrcode'] },
    showText: { type: 'boolean' },
    locked: { type: 'boolean' },
    hidden: { type: 'boolean' },
    x: mm,
    y: mm,
    w: { type: 'number', minimum: 0.2, maximum: 300 },
    h: { type: 'number', minimum: 0.2, maximum: 300 },
    text: { type: 'string', maxLength: 120 },
    fontSize: { type: 'number', minimum: 4, maximum: 72 },
    bold: { type: 'boolean' },
    italic: { type: 'boolean' },
    mono: { type: 'boolean' },
    align: { type: 'string', enum: ['left', 'center', 'right'] },
    border: { type: 'number', minimum: 0, maximum: 3 },
    // A small logo, inline so the label prints without fetching anything.
    image: {
      type: 'string',
      maxLength: 200000,
      pattern: '^data:image/(png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$',
    },
  },
} as const;
const templateBody = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'widthMm', 'heightMm', 'elements'],
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 60 },
    widthMm: { type: 'number', minimum: 10, maximum: 300 },
    heightMm: { type: 'number', minimum: 10, maximum: 300 },
    elements: { type: 'array', maxItems: 40, items: elementSchema },
    version: { type: 'integer', minimum: 1 },
  },
} as const;
type TemplateBody = {
  name: string;
  widthMm: number;
  heightMm: number;
  elements: Record<string, unknown>[];
  version?: number;
};
const idParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', format: 'uuid' } },
} as const;

function expose(row: Record<string, unknown>) {
  return {
    id: row.id,
    name: row.name,
    widthMm: Number(row.width_mm),
    heightMm: Number(row.height_mm),
    elements: row.elements,
    isDefault: row.is_default,
    version: row.version,
    updatedAt: row.updated_at,
  };
}
/** Inline logos add up: a whole design stays under 300 KB. */
const bodyLimit = 320 * 1024;

export async function registerLabelRoutes(app: FastifyInstance, pool: Pool, auth: IdentityConfig) {
  app.get(
    '/api/admin/label-templates',
    { schema: { tags: ['Labels'] } },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, [...managers]))) return reply;
      const rows = await pool.query(
        'SELECT * FROM label_templates ORDER BY is_default DESC, lower(name), created_at',
      );
      return reply.header('Cache-Control', 'no-store').send({ items: rows.rows.map(expose) });
    },
  );

  app.post<{ Body: TemplateBody }>(
    '/api/admin/label-templates',
    { bodyLimit, schema: { tags: ['Labels'], body: templateBody } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const b = request.body;
      const id = randomUUID();
      const created = await pool.query(
        `INSERT INTO label_templates(id,name,width_mm,height_mm,elements,updated_by)
         VALUES($1,$2,$3,$4,$5,$6) RETURNING *`,
        [id, b.name.trim(), b.widthMm, b.heightMm, JSON.stringify(b.elements), session.user.id],
      );
      await audit(pool, request, 'label_template.created', session.user.id, id, { name: b.name });
      return reply.code(201).send({ template: expose(created.rows[0]) });
    },
  );

  app.put<{ Params: { id: string }; Body: TemplateBody }>(
    '/api/admin/label-templates/:id',
    { bodyLimit, schema: { tags: ['Labels'], params: idParams, body: templateBody } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const b = request.body;
      const updated = await pool.query(
        `UPDATE label_templates SET name=$3,width_mm=$4,height_mm=$5,elements=$6,updated_by=$7,
           version=version+1,updated_at=now()
          WHERE id=$1 AND ($2::int IS NULL OR version=$2) RETURNING *`,
        [
          request.params.id,
          b.version ?? null,
          b.name.trim(),
          b.widthMm,
          b.heightMm,
          JSON.stringify(b.elements),
          session.user.id,
        ],
      );
      if (!updated.rowCount)
        return fail(
          reply,
          409,
          'LABEL_TEMPLATE_CHANGED',
          'This design was changed on another laptop or deleted. Reload the page to see the latest.',
        );
      await audit(pool, request, 'label_template.saved', session.user.id, request.params.id, {
        name: b.name,
      });
      return { template: expose(updated.rows[0]) };
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/admin/label-templates/:id/default',
    { schema: { tags: ['Labels'], params: idParams } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(77213904)');
        const exists = await client.query('SELECT 1 FROM label_templates WHERE id=$1', [
          request.params.id,
        ]);
        if (!exists.rowCount) {
          await client.query('ROLLBACK');
          return fail(reply, 404, 'LABEL_TEMPLATE_NOT_FOUND', 'Label design not found.');
        }
        await client.query('UPDATE label_templates SET is_default=false WHERE is_default');
        await client.query('UPDATE label_templates SET is_default=true WHERE id=$1', [
          request.params.id,
        ]);
        await audit(client, request, 'label_template.default', session.user.id, request.params.id);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
      return { ok: true };
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/api/admin/label-templates/:id',
    { schema: { tags: ['Labels'], params: idParams } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const removed = await pool.query(
        'DELETE FROM label_templates WHERE id=$1 AND NOT is_default RETURNING name',
        [request.params.id],
      );
      if (!removed.rowCount)
        return fail(
          reply,
          409,
          'LABEL_TEMPLATE_DEFAULT',
          'The default design cannot be deleted. Make another design the default first.',
        );
      await audit(pool, request, 'label_template.deleted', session.user.id, request.params.id, {
        name: removed.rows[0].name,
      });
      return reply.code(204).send();
    },
  );

  /**
   * What goes on each label: one row per piece. A piece's SKU prints its own label; a model's
   * code (or ?products=) prints one label for every piece of it in stock.
   */
  app.get<{ Querystring: { codes?: string; products?: string } }>(
    '/api/admin/label-pieces',
    {
      schema: {
        tags: ['Labels'],
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            codes: { type: 'string', maxLength: 6000, pattern: '^[A-Za-z0-9._,-]*$' },
            products: { type: 'string', maxLength: 8000, pattern: '^[0-9a-f,-]*$' },
          },
        },
      },
    },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, [...managers]))) return reply;
      const list = (value?: string) =>
        [
          ...new Set(
            (value ?? '')
              .split(',')
              .map((item) => item.trim())
              .filter(Boolean),
          ),
        ].slice(0, 500);
      const codes = list(request.query.codes).map((code) => code.toUpperCase());
      const products = list(request.query.products).filter((id) =>
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id),
      );
      const rows = await pool.query(
        `WITH wanted AS (
           SELECT c.unit_id,c.product_id,array_position($1::text[],c.code) AS pos
             FROM catalogue_codes c WHERE c.code=ANY($1::text[])
         ), pieces AS (
           SELECT u.id,u.code,u.product_id,COALESCE(w.pos,0) AS pos FROM wanted w
             JOIN inventory_units u ON u.id=w.unit_id
           UNION
           SELECT u.id,u.code,u.product_id,COALESCE(w.pos,1000000) FROM inventory_units u
             LEFT JOIN wanted w ON w.unit_id IS NULL AND w.product_id=u.product_id
            WHERE (w.product_id IS NOT NULL OR u.product_id=ANY($2::uuid[]))
              AND u.state='available'
         )
         SELECT pc.code,p.name,p.brand,p.scale,p.mrp_paise,u.sticker_price_paise,u.pieces_total
           FROM pieces pc JOIN inventory_units u ON u.id=pc.id
           JOIN catalogue_products p ON p.id=pc.product_id
          ORDER BY pc.pos,pc.code LIMIT 1000`,
        [codes, products],
      );
      const unknown = await pool.query<{ code: string }>(
        `SELECT t.code FROM unnest($1::text[]) AS t(code)
          WHERE NOT EXISTS (SELECT 1 FROM catalogue_codes c WHERE c.code=t.code)`,
        [codes],
      );
      return reply.header('Cache-Control', 'no-store').send({
        items: rows.rows.map((row) => ({
          code: row.code,
          name: row.name,
          brand: row.brand,
          scale: row.scale,
          stickerPricePaise: row.sticker_price_paise,
          mrpPaise: row.mrp_paise,
          piecesTotal: row.pieces_total,
        })),
        // Codes that matched neither a piece nor a model, so the person can check them.
        unknown: unknown.rows.map((row) => row.code),
      });
    },
  );
}
