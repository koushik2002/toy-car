import { randomUUID } from 'node:crypto';
import { assertChanges, assertThat, BusinessRuleError, nowIso, type Db } from '../db/d1.js';
import type { FastifyInstance, FastifyReply } from '../http/framework.js';
import type { IdentityConfig } from '../identity/routes.js';
import { requireIdentityRole } from '../identity/routes.js';
import { auditStatement } from './admin.js';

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
        'priceNumber',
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
export async function registerLabelRoutes(app: FastifyInstance, pool: Db, auth: IdentityConfig) {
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
      // The design and its audit entry are written together.
      const [created] = await pool.batch([
        {
          sql: `INSERT INTO label_templates(id,name,width_mm,height_mm,elements,updated_by)
         VALUES($1,$2,$3,$4,$5,$6) RETURNING *`,
          params: [
            id,
            b.name.trim(),
            b.widthMm,
            b.heightMm,
            JSON.stringify(b.elements),
            session.user.id,
          ],
        },
        auditStatement(request, 'label_template.created', session.user.id, id, { name: b.name }),
      ]);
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
      // A save from a stale copy (another laptop) matches no row, which fails the batch.
      let updated;
      try {
        [updated] = await pool.batch([
          {
            sql: `UPDATE label_templates SET name=$3,width_mm=$4,height_mm=$5,elements=$6,updated_by=$7,
           version=version+1,updated_at=$8
          WHERE id=$1 AND ($2 IS NULL OR version=$2) RETURNING *`,
            params: [
              request.params.id,
              b.version ?? null,
              b.name.trim(),
              b.widthMm,
              b.heightMm,
              JSON.stringify(b.elements),
              session.user.id,
              nowIso(),
            ],
          },
          assertChanges(1, 'LABEL_TEMPLATE_CHANGED'),
          auditStatement(request, 'label_template.saved', session.user.id, request.params.id, {
            name: b.name,
          }),
        ]);
      } catch (error) {
        if (error instanceof BusinessRuleError && error.rule === 'LABEL_TEMPLATE_CHANGED')
          return fail(
            reply,
            409,
            'LABEL_TEMPLATE_CHANGED',
            'This design was changed on another laptop or deleted. Reload the page to see the latest.',
          );
        throw error;
      }
      return { template: expose(updated.rows[0]) };
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/admin/label-templates/:id/default',
    { schema: { tags: ['Labels'], params: idParams } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      // One atomic batch: the design must exist, the old default is cleared and the new one set
      // together (the label_templates_one_default index allows only one default at any time).
      try {
        await pool.batch([
          assertThat(
            'EXISTS (SELECT 1 FROM label_templates WHERE id=$1)',
            [request.params.id],
            'LABEL_TEMPLATE_NOT_FOUND',
          ),
          {
            sql: 'UPDATE label_templates SET is_default=0 WHERE is_default=1 AND id<>$1',
            params: [request.params.id],
          },
          {
            sql: 'UPDATE label_templates SET is_default=1 WHERE id=$1',
            params: [request.params.id],
          },
          assertChanges(1, 'LABEL_TEMPLATE_NOT_FOUND'),
          auditStatement(request, 'label_template.default', session.user.id, request.params.id),
        ]);
      } catch (error) {
        if (error instanceof BusinessRuleError && error.rule === 'LABEL_TEMPLATE_NOT_FOUND')
          return fail(reply, 404, 'LABEL_TEMPLATE_NOT_FOUND', 'Label design not found.');
        throw error;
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
      const isDefault = () =>
        fail(
          reply,
          409,
          'LABEL_TEMPLATE_DEFAULT',
          'The default design cannot be deleted. Make another design the default first.',
        );
      const found = await pool.query<{ name: string }>(
        'SELECT name FROM label_templates WHERE id=$1 AND NOT is_default',
        [request.params.id],
      );
      if (!found.rowCount) return isDefault();
      // The design goes only if it is still not the default; its audit entry goes with it.
      try {
        await pool.batch([
          {
            sql: 'DELETE FROM label_templates WHERE id=$1 AND NOT is_default',
            params: [request.params.id],
          },
          assertChanges(1, 'LABEL_TEMPLATE_DEFAULT'),
          auditStatement(request, 'label_template.deleted', session.user.id, request.params.id, {
            name: found.rows[0].name,
          }),
        ]);
      } catch (error) {
        if (error instanceof BusinessRuleError && error.rule === 'LABEL_TEMPLATE_DEFAULT')
          return isDefault();
        throw error;
      }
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
      // D1 cannot bind arrays: both lists are passed as JSON and read with json_each, whose key
      // gives each code's position in the request (array_position in PostgreSQL was 1-based).
      const rows = await pool.query(
        `WITH wanted AS (
           SELECT c.unit_id,c.product_id,j.key + 1 AS pos
             FROM json_each($1) j JOIN catalogue_codes c ON c.code=j.value
         ), pieces AS (
           SELECT u.id,u.code,u.product_id,COALESCE(w.pos,0) AS pos FROM wanted w
             JOIN inventory_units u ON u.id=w.unit_id
           UNION
           SELECT u.id,u.code,u.product_id,COALESCE(w.pos,1000000) FROM inventory_units u
             LEFT JOIN wanted w ON w.unit_id IS NULL AND w.product_id=u.product_id
            WHERE (w.product_id IS NOT NULL OR u.product_id IN (SELECT value FROM json_each($2)))
              AND u.state='available'
         )
         SELECT pc.code,p.name,p.brand,p.scale,p.mrp_paise,p.price_paise,u.sticker_price_paise,u.pieces_total
           FROM pieces pc JOIN inventory_units u ON u.id=pc.id
           JOIN catalogue_products p ON p.id=pc.product_id
          ORDER BY pc.pos,pc.code LIMIT 1000`,
        [codes, products],
      );
      const unknown = await pool.query<{ code: string }>(
        `SELECT j.value AS code FROM json_each($1) j
          WHERE NOT EXISTS (SELECT 1 FROM catalogue_codes c WHERE c.code=j.value)
          ORDER BY j.key`,
        [codes],
      );
      return reply.header('Cache-Control', 'no-store').send({
        items: rows.rows.map((row) => ({
          code: row.code,
          name: row.name,
          brand: row.brand,
          scale: row.scale,
          stickerPricePaise: row.sticker_price_paise,
          pricePaise: row.price_paise,
          mrpPaise: row.mrp_paise,
          piecesTotal: row.pieces_total,
        })),
        // Codes that matched neither a piece nor a model, so the person can check them.
        unknown: unknown.rows.map((row) => row.code),
      });
    },
  );
}
