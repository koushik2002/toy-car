import { randomUUID } from 'node:crypto';
import bwipjs from 'bwip-js';
import {
  assertChanges,
  BusinessRuleError,
  chunk,
  DatabaseError,
  nowIso,
  type Db,
  type Statement,
} from '../db/d1.js';
import type { FastifyInstance, FastifyReply } from '../http/framework.js';
import type { IdentityConfig } from '../identity/routes.js';
import { requireIdentityRole } from '../identity/routes.js';
import { product, productColumns } from './routes.js';
import { ensureSeriesPrefix, nextProductCode, nextUnitCodes, seriesKey } from './series-codes.js';

const idParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', format: 'uuid' } },
} as const;
const productFields = {
  name: { type: 'string', minLength: 1, maxLength: 200 },
  brand: { type: 'string', minLength: 1, maxLength: 100 },
  series: { type: 'string', minLength: 1, maxLength: 100 },
  manufactureYear: { anyOf: [{ type: 'integer', minimum: 1886, maximum: 2100 }, { type: 'null' }] },
  scale: { type: 'string', maxLength: 50 },
  condition: { type: 'string', minLength: 1, maxLength: 50 },
  pricePaise: { type: 'integer', minimum: 0, maximum: 2147483647 },
  mrpPaise: { type: 'integer', minimum: 0, maximum: 2147483647 },
  rare: { type: 'boolean' },
  description: { type: 'string', maxLength: 10000 },
  offer: { anyOf: [{ type: 'string', maxLength: 100 }, { type: 'null' }] },
  variantGroup: { type: 'string', maxLength: 160 },
  variantLabel: { type: 'string', maxLength: 160 },
  serialTracking: { type: 'boolean' },
  lowStockThreshold: { type: 'integer', minimum: 0, maximum: 10000 },
} as const;
type ProductBody = {
  sku?: string;
  name: string;
  brand: string;
  series: string;
  manufactureYear?: number | null;
  scale?: string;
  condition?: string;
  pricePaise: number;
  mrpPaise: number;
  rare?: boolean;
  description?: string;
  offer?: string | null;
  variantGroup?: string;
  variantLabel?: string;
  serialTracking?: boolean;
  lowStockThreshold?: number;
};
const fields: Record<string, string> = {
  name: 'name',
  brand: 'brand',
  series: 'series',
  manufactureYear: 'manufacture_year',
  scale: 'scale',
  condition: 'condition',
  pricePaise: 'price_paise',
  mrpPaise: 'mrp_paise',
  rare: 'rare',
  description: 'description',
  offer: 'offer',
  variantGroup: 'variant_group',
  variantLabel: 'variant_label',
  serialTracking: 'serial_tracking',
  lowStockThreshold: 'low_stock_threshold',
};

function fail(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: { code, message }, requestId: reply.request.id });
}
/** How many times a read → decide → batch workflow is retried when a concurrent write wins. */
const attempts = 5;

/**
 * Runs a read → decide → batch workflow again when its batch failed one of the in-batch checks
 * named in `rules` (a concurrent request changed what was read). The next run reads the new
 * state, so it either succeeds or returns the same answer the request would get afterwards.
 */
export async function retryOnRace<T>(work: () => Promise<T>, rules: string[]): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if (
        attempt >= attempts ||
        !(error instanceof BusinessRuleError) ||
        !rules.includes(error.rule)
      )
        throw error;
    }
  }
}

/**
 * The audit-log INSERT as a statement, so callers can put it in the same atomic batch as the
 * change it records (an audited change and its audit entry commit together or not at all).
 */
export function auditStatement(
  request: { id: string },
  action: string,
  userId: string,
  entityId: string,
  metadata: Record<string, unknown> = {},
): Statement {
  return {
    sql: 'INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,metadata) VALUES ($1,$2,$3,$4,$5,$6)',
    params: [randomUUID(), userId, action, entityId, request.id, JSON.stringify(metadata)],
  };
}

/** Writes one audit entry on its own. Inside a workflow, prefer auditStatement() in its batch. */
export async function audit(
  client: Pick<Db, 'query'>,
  request: { id: string },
  action: string,
  userId: string,
  entityId: string,
  metadata: Record<string, unknown> = {},
) {
  const statement = auditStatement(request, action, userId, entityId, metadata);
  await client.query(statement.sql, statement.params);
}
async function loadProduct(pool: Db, id: string) {
  const result = await pool.query<Record<string, unknown>>(
    `SELECT ${productColumns} FROM catalogue_products p WHERE p.id=$1`,
    [id],
  );
  return result.rows[0]
    ? {
        ...product(result.rows[0]),
        published: !!result.rows[0].published_at,
        serialTracking: result.rows[0].serial_tracking,
      }
    : null;
}

export async function registerAdminCatalogueRoutes(
  app: FastifyInstance,
  pool: Db,
  auth: IdentityConfig,
) {
  const roles = ['admin', 'super_admin'] as const;

  const garageQuery = `SELECT p.id,p.name,p.brand,p.price_paise AS "pricePaise",
    (SELECT i.url FROM catalogue_product_images i WHERE i.product_id=p.id ORDER BY i.slot LIMIT 1) AS photo
    FROM catalogue_homepage_features f JOIN catalogue_products p ON p.id=f.product_id`;
  // The rest of the catalogue still follows the site's sign-in rule.
  app.get('/api/homepage/featured', async (_request, reply) => {
    const { rows } = await pool.query(`${garageQuery}
      WHERE p.published_at IS NOT NULL AND p.requires_review=0 AND p.available>0
        AND EXISTS (SELECT 1 FROM catalogue_product_images i WHERE i.product_id=p.id AND i.url<>'')
      ORDER BY f.position LIMIT 6`);
    return reply.header('Cache-Control', 'no-store').send({ items: rows });
  });
  app.get('/api/admin/homepage/featured', async (request, reply) => {
    if (!(await requireIdentityRole(pool, request, reply, auth, ['super_admin']))) return reply;
    const { rows } = await pool.query(`${garageQuery} ORDER BY f.position`);
    return reply.header('Cache-Control', 'private, no-store').send({ items: rows });
  });
  app.put<{ Body: { productIds: string[] } }>(
    '/api/admin/homepage/featured',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['productIds'],
          properties: {
            productIds: {
              type: 'array',
              maxItems: 6,
              uniqueItems: true,
              items: { type: 'string', format: 'uuid' },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const ids = request.body.productIds;
      const statements: Statement[] = [
        { sql: 'DELETE FROM catalogue_homepage_features', params: [] },
      ];
      for (const [index, id] of ids.entries()) {
        statements.push(
          {
            sql: `INSERT INTO catalogue_homepage_features(product_id,position)
          SELECT id,$2 FROM catalogue_products WHERE id=$1 AND published_at IS NOT NULL AND requires_review=0
            AND EXISTS (SELECT 1 FROM catalogue_product_images WHERE product_id=$1 AND url<>'')`,
            params: [id, index + 1],
          },
          assertChanges(1, 'FEATURE_UNAVAILABLE'),
        );
      }
      statements.push(
        auditStatement(request, 'homepage.featured_updated', session.user.id, session.user.id, {
          productIds: ids,
        }),
      );
      try {
        await pool.batch(statements);
      } catch (error) {
        if (error instanceof BusinessRuleError && error.rule === 'FEATURE_UNAVAILABLE')
          return fail(
            reply,
            409,
            'FEATURE_UNAVAILABLE',
            'Select published models with photos. Remove any drafts from the list.',
          );
        throw error;
      }
      return { saved: true };
    },
  );
  app.get(
    '/api/admin/series-codes',
    { schema: { tags: ['Admin catalogue'] } },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, [...roles]))) return reply;
      const rows = await pool.query<{ brand_name: string; series_name: string; prefix: string }>(
        'SELECT brand_name,series_name,prefix FROM catalogue_series_codes ORDER BY brand_name,series_name LIMIT 500',
      );
      return {
        items: rows.rows.map((row) => ({
          brand: row.brand_name,
          series: row.series_name,
          prefix: row.prefix,
        })),
      };
    },
  );
  type AdminListQuery = {
    q?: string;
    brand?: string;
    status?: 'live' | 'draft';
    lowStock?: boolean;
    limit?: number;
    offset?: number;
  };
  function adminFilter(query: AdminListQuery) {
    const values: unknown[] = [];
    const where: string[] = [];
    if (query.q?.trim()) {
      values.push(`%${query.q.trim().replace(/[\\%_]/g, '\\$&')}%`);
      where.push(
        `(p.name LIKE $${values.length} ESCAPE '\\' OR p.sku LIKE $${values.length} ESCAPE '\\' OR p.brand LIKE $${values.length} ESCAPE '\\' OR p.code LIKE $${values.length} ESCAPE '\\')`,
      );
    }
    if (query.brand) {
      values.push(query.brand);
      where.push(`p.brand = $${values.length}`);
    }
    if (query.status === 'live') where.push('p.published_at IS NOT NULL');
    if (query.status === 'draft') where.push('p.published_at IS NULL');
    if (query.lowStock) where.push('p.available <= p.low_stock_threshold');
    return { values, where: where.length ? `WHERE ${where.join(' AND ')}` : '' };
  }
  const adminListQuery = {
    type: 'object',
    additionalProperties: false,
    properties: {
      q: { type: 'string', maxLength: 100 },
      brand: { type: 'string', maxLength: 100 },
      status: { type: 'string', enum: ['live', 'draft'] },
      lowStock: { type: 'boolean' },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
      offset: { type: 'integer', minimum: 0, maximum: 100000 },
    },
  } as const;
  app.get<{ Querystring: AdminListQuery }>(
    '/api/admin/products',
    { schema: { tags: ['Admin catalogue'], querystring: adminListQuery } },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, [...roles]))) return reply;
      const { limit = 30, offset = 0 } = request.query;
      const { values, where } = adminFilter(request.query);
      const count = await pool.query<{ total: number }>(
        `SELECT count(*) AS total FROM catalogue_products p ${where}`,
        values,
      );
      const result = await pool.query<Record<string, unknown>>(
        `SELECT ${productColumns} FROM catalogue_products p ${where}
      ORDER BY p.created_at DESC,p.id DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
        [...values, limit, offset],
      );
      const brands = await pool.query<{ brand: string }>(
        'SELECT DISTINCT brand FROM catalogue_products ORDER BY brand LIMIT 500',
      );
      return {
        items: result.rows.map((row) => ({
          ...product(row),
          published: !!row.published_at,
          serialTracking: row.serial_tracking,
        })),
        total: Number(count.rows[0].total),
        brands: brands.rows.map((row) => row.brand),
      };
    },
  );
  app.get<{ Querystring: AdminListQuery }>(
    '/api/admin/products/export.csv',
    { schema: { tags: ['Admin catalogue'], querystring: adminListQuery } },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, [...roles]))) return reply;
      const { values, where } = adminFilter(request.query);
      const result = await pool.query<Record<string, unknown>>(
        `SELECT p.* FROM catalogue_products p ${where} ORDER BY p.brand,p.series,p.name LIMIT 20000`,
        values,
      );
      const columns = [
        'sku',
        'name',
        'brand',
        'series',
        'manufacture_year',
        'scale',
        'condition',
        'price',
        'mrp',
        'stock',
        'low_stock_threshold',
        'rare',
        'offer',
        'serial_tracking',
        'variant_group',
        'variant_label',
        'description',
      ];
      // Formula-looking cells are prefixed so spreadsheet apps never execute them.
      const cell = (value: unknown) => {
        let text = value === null || value === undefined ? '' : String(value);
        if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
        return `"${text.replaceAll('"', '""')}"`;
      };
      const rupees = (paise: unknown) => (Number(paise) / 100).toFixed(2);
      const lines = result.rows.map((row) =>
        [
          row.sku,
          row.name,
          row.brand,
          row.series,
          row.manufacture_year,
          row.scale,
          row.condition,
          rupees(row.price_paise),
          rupees(row.mrp_paise),
          row.available,
          row.low_stock_threshold,
          row.rare,
          row.offer,
          row.serial_tracking,
          row.variant_group,
          row.variant_label,
          row.description,
        ]
          .map(cell)
          .join(','),
      );
      return reply
        .header('Content-Type', 'text/csv; charset=utf-8')
        .header('Content-Disposition', 'attachment; filename="tiny-kars-products.csv"')
        .header('Cache-Control', 'no-store')
        .send(`\uFEFF${[columns.join(','), ...lines].join('\r\n')}\r\n`);
    },
  );
  app.get<{ Params: { id: string } }>(
    '/api/admin/products/:id',
    { schema: { tags: ['Admin catalogue'], params: idParams } },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, [...roles]))) return reply;
      const item = await loadProduct(pool, request.params.id);
      return item ? { product: item } : fail(reply, 404, 'PRODUCT_NOT_FOUND', 'Product not found.');
    },
  );

  app.post<{ Body: ProductBody }>(
    '/api/admin/products',
    {
      schema: {
        tags: ['Admin catalogue'],
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['name', 'brand', 'series', 'pricePaise', 'mrpPaise'],
          properties: {
            ...productFields,
            sku: { type: 'string', minLength: 3, maxLength: 80, pattern: '^[A-Za-z0-9._-]+$' },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...roles]);
      if (!session) return reply;
      const b = request.body;
      if (!b.name.trim() || !b.brand.trim() || !b.series.trim())
        return fail(
          reply,
          400,
          'INVALID_PRODUCT',
          'Product name, brand and series cannot be blank.',
        );
      if (b.mrpPaise < b.pricePaise)
        return fail(reply, 400, 'INVALID_PRICE', 'MRP cannot be lower than the selling price.');
      const id = randomUUID();
      try {
        // Codes are taken first (each commits on its own, like a sequence); the product and its
        // audit entry are then written together in one atomic batch.
        let sku: string;
        if (b.sku) {
          await ensureSeriesPrefix(pool, b.brand, b.series);
          sku = b.sku.toUpperCase();
        } else sku = await nextProductCode(pool, b.brand, b.series);
        await pool.batch([
          {
            sql: `INSERT INTO catalogue_products(id,sku,name,brand,series,manufacture_year,scale,condition,
        price_paise,mrp_paise,rare,description,offer,variant_group,variant_label,serial_tracking,
        low_stock_threshold)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
            params: [
              id,
              sku,
              b.name.trim(),
              b.brand.trim(),
              b.series.trim(),
              b.manufactureYear ?? null,
              b.scale || '',
              b.condition || 'New',
              b.pricePaise,
              b.mrpPaise,
              b.rare || false,
              b.description || '',
              b.offer || null,
              b.variantGroup?.trim() || '',
              b.variantLabel?.trim() || '',
              b.serialTracking || false,
              b.lowStockThreshold ?? 3,
            ],
          },
          auditStatement(request, 'product.created', session.user.id, id),
        ]);
      } catch (error) {
        if (error instanceof DatabaseError && error.code === '23505')
          return fail(reply, 409, 'SKU_CONFLICT', 'This product code is already in use.');
        throw error;
      }
      return reply.code(201).send({ product: await loadProduct(pool, id) });
    },
  );

  app.patch<{ Params: { id: string }; Body: Partial<ProductBody> }>(
    '/api/admin/products/:id',
    {
      schema: {
        tags: ['Admin catalogue'],
        params: idParams,
        body: {
          type: 'object',
          additionalProperties: false,
          minProperties: 1,
          properties: productFields,
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...roles]);
      if (!session) return reply;
      // Read → decide → one batch whose UPDATE only matches the row as it was read (same version,
      // and no stock if serial tracking changes); a concurrent change makes it retry from the top.
      const result = await retryOnRace(async () => {
        const row = await pool.query<{
          available: number;
          serial_tracking: boolean;
          price_paise: number;
          mrp_paise: number;
          series: string;
          brand: string;
          version: number;
        }>(
          'SELECT available,serial_tracking,price_paise,mrp_paise,series,brand,version FROM catalogue_products WHERE id=$1',
          [request.params.id],
        );
        if (!row.rowCount) return 'missing';
        const { version, ...before } = row.rows[0];
        if (
          request.body.series !== undefined &&
          seriesKey(request.body.brand || row.rows[0].brand, request.body.series) !==
            seriesKey(row.rows[0].brand, row.rows[0].series)
        )
          return 'series';
        if (
          request.body.brand !== undefined &&
          seriesKey(request.body.brand, row.rows[0].series) !==
            seriesKey(row.rows[0].brand, row.rows[0].series)
        )
          return 'series';
        const trackingChanges =
          request.body.serialTracking !== undefined &&
          request.body.serialTracking !== row.rows[0].serial_tracking;
        if (trackingChanges && row.rows[0].available > 0) return 'stock';
        const price = request.body.pricePaise ?? row.rows[0].price_paise;
        const mrp = request.body.mrpPaise ?? row.rows[0].mrp_paise;
        if (mrp < price) return 'price';
        const entries = Object.entries(request.body).filter(([key]) => fields[key]);
        const values = entries.map(([, value]) => value);
        const setters = entries.map(([key], index) => `${fields[key]}=$${index + 4}`);
        if (request.body.name?.trim()) setters.push('requires_review=0');
        await pool.batch([
          {
            sql: `UPDATE catalogue_products SET ${setters.join(',')},version=version+1,updated_at=$3
                   WHERE id=$1 AND version=$2${trackingChanges ? ' AND available=0' : ''}`,
            params: [request.params.id, version, nowIso(), ...values],
          },
          assertChanges(1, 'PRODUCT_CHANGED'),
          auditStatement(request, 'product.updated', session.user.id, request.params.id, {
            before,
            changes: request.body,
          }),
        ]);
        return 'ok';
      }, ['PRODUCT_CHANGED']);
      if (result === 'missing') return fail(reply, 404, 'PRODUCT_NOT_FOUND', 'Product not found.');
      if (result === 'stock')
        return fail(
          reply,
          409,
          'SERIAL_TRACKING_LOCKED',
          'Serial tracking cannot change while stock is available.',
        );
      if (result === 'series')
        return fail(
          reply,
          409,
          'SERIES_LOCKED',
          'Brand and series cannot change after a code is assigned. Create a new draft for a different brand or series.',
        );
      if (result === 'price')
        return fail(reply, 400, 'INVALID_PRICE', 'MRP cannot be lower than the selling price.');
      return { product: await loadProduct(pool, request.params.id) };
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/admin/products/:id/publish',
    { schema: { tags: ['Admin catalogue'], params: idParams } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...roles]);
      if (!session) return reply;
      const result = await retryOnRace(async () => {
        const rows = await pool.query<{ requires_review: boolean; images: number }>(
          `SELECT requires_review,
             (SELECT count(*) FROM catalogue_product_images WHERE product_id=p.id) AS images
             FROM catalogue_products p WHERE id=$1`,
          [request.params.id],
        );
        if (!rows.rowCount) return 'missing';
        if (rows.rows[0].requires_review) return 'review';
        if (Number(rows.rows[0].images) < 5) return 'images';
        // The conditions are checked again in the UPDATE itself, so an image removed or a review
        // flag set in the meantime stops the publish.
        const now = nowIso();
        await pool.batch([
          {
            sql: `UPDATE catalogue_products SET published_at=COALESCE(published_at,$2),updated_at=$2
                   WHERE id=$1 AND requires_review=0
                     AND (SELECT count(*) FROM catalogue_product_images WHERE product_id=$1)>=5`,
            params: [request.params.id, now],
          },
          assertChanges(1, 'PUBLISH_CONDITIONS_CHANGED'),
          auditStatement(request, 'product.published', session.user.id, request.params.id),
        ]);
        return 'ok';
      }, ['PUBLISH_CONDITIONS_CHANGED']);
      if (result === 'missing') return fail(reply, 404, 'PRODUCT_NOT_FOUND', 'Product not found.');
      if (result === 'images')
        return fail(
          reply,
          409,
          'IMAGES_INCOMPLETE',
          'Add five real product images before publishing.',
        );
      if (result === 'review')
        return fail(
          reply,
          409,
          'REVIEW_REQUIRED',
          'Replace the temporary import identifier with the real product name before publishing.',
        );
      return { product: await loadProduct(pool, request.params.id) };
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/admin/products/:id/archive',
    { schema: { tags: ['Admin catalogue'], params: idParams } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...roles]);
      if (!session) return reply;
      let updated = true;
      try {
        await pool.batch([
          {
            sql: 'UPDATE catalogue_products SET published_at=NULL,updated_at=$2 WHERE id=$1',
            params: [request.params.id, nowIso()],
          },
          assertChanges(1, 'PRODUCT_NOT_FOUND'),
          auditStatement(request, 'product.archived', session.user.id, request.params.id),
        ]);
      } catch (error) {
        if (!(error instanceof BusinessRuleError && error.rule === 'PRODUCT_NOT_FOUND'))
          throw error;
        updated = false;
      }
      return updated
        ? { product: await loadProduct(pool, request.params.id) }
        : fail(reply, 404, 'PRODUCT_NOT_FOUND', 'Product not found.');
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/admin/products/:id/label.svg',
    { schema: { tags: ['Admin catalogue'], params: idParams } },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, [...roles]))) return reply;
      const row = await pool.query<{ sku: string; code: string }>(
        'SELECT sku,code FROM catalogue_products WHERE id=$1',
        [request.params.id],
      );
      if (!row.rowCount) return fail(reply, 404, 'PRODUCT_NOT_FOUND', 'Product not found.');
      // The short 7-digit code fits small thermal labels; the older SKU still scans as an alias.
      const svg = bwipjs.toSVG({
        bcid: 'code128',
        text: row.rows[0].code,
        scale: 2,
        height: 12,
        includetext: true,
        textxalign: 'center',
      });
      return reply
        .header('Content-Type', 'image/svg+xml')
        .header('Cache-Control', 'private, no-store')
        .header('Content-Disposition', `inline; filename="${row.rows[0].code}.svg"`)
        .send(svg);
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/admin/products/:id/units',
    { schema: { tags: ['Admin catalogue'], params: idParams } },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, [...roles]))) return reply;
      const exists = await pool.query('SELECT id FROM catalogue_products WHERE id=$1', [
        request.params.id,
      ]);
      if (!exists.rowCount) return fail(reply, 404, 'PRODUCT_NOT_FOUND', 'Product not found.');
      const rows = await pool.query<{
        id: string;
        serial_code: string;
        code: string;
        state: string;
      }>(
        'SELECT id,serial_code,code,state FROM inventory_units WHERE product_id=$1 ORDER BY created_at DESC,id DESC LIMIT 500',
        [request.params.id],
      );
      return {
        units: rows.rows.map((row) => ({
          id: row.id,
          code: row.code,
          serialCode: row.serial_code,
          state: row.state,
        })),
      };
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/admin/units/:id/label.svg',
    { schema: { tags: ['Admin catalogue'], params: idParams } },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, [...roles]))) return reply;
      const row = await pool.query<{ code: string }>(
        'SELECT code FROM inventory_units WHERE id=$1',
        [request.params.id],
      );
      if (!row.rowCount) return fail(reply, 404, 'UNIT_NOT_FOUND', 'Physical unit not found.');
      const svg = bwipjs.toSVG({
        bcid: 'code128',
        text: row.rows[0].code,
        scale: 2,
        height: 12,
        includetext: true,
        textxalign: 'center',
      });
      return reply
        .header('Content-Type', 'image/svg+xml')
        .header('Cache-Control', 'private, no-store')
        .header('Content-Disposition', `inline; filename="${row.rows[0].code}.svg"`)
        .send(svg);
    },
  );

  app.post<{
    Params: { id: string };
    Body: { delta: number; reason: string; idempotencyKey: string };
  }>(
    '/api/admin/products/:id/stock',
    {
      schema: {
        tags: ['Admin catalogue'],
        params: idParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['delta', 'reason', 'idempotencyKey'],
          properties: {
            delta: { type: 'integer', minimum: -100, maximum: 100, not: { const: 0 } },
            reason: { type: 'string', minLength: 3, maxLength: 500 },
            idempotencyKey: { type: 'string', format: 'uuid' },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...roles]);
      if (!session) return reply;
      const { delta, reason, idempotencyKey } = request.body;
      type Outcome =
        | { kind: 'missing' | 'stock' | 'series' | 'conflict' }
        | { kind: 'existing' | 'created'; movementId: string; available: number };
      // Read → decide → one batch. The batch only applies if the stock count is still the one
      // read (so after_available is exact) and every piece taken out is still in the store; the
      // UNIQUE idempotency key stops a duplicate request. Any of these makes the whole batch roll
      // back and the workflow run again against the new state.
      const result = await retryOnRace<Outcome>(async () => {
        const row = await pool.query<{
          available: number;
          serial_tracking: boolean;
          series: string;
          brand: string;
        }>('SELECT available,serial_tracking,series,brand FROM catalogue_products WHERE id=$1', [
          request.params.id,
        ]);
        if (!row.rowCount) return { kind: 'missing' };
        const previous = await pool.query<{
          id: string;
          product_id: string;
          delta: number;
          reason: string;
          after_available: number;
        }>(
          'SELECT id,product_id,delta,reason,after_available FROM inventory_movements WHERE source_key=$1',
          [idempotencyKey],
        );
        if (previous.rowCount)
          return previous.rows[0].product_id === request.params.id &&
            previous.rows[0].delta === delta &&
            previous.rows[0].reason === reason.trim()
            ? {
                kind: 'existing',
                movementId: previous.rows[0].id,
                available: previous.rows[0].after_available,
              }
            : { kind: 'conflict' };
        const available = row.rows[0].available + delta;
        if (available < 0) return { kind: 'stock' };
        const statements: Statement[] = [];
        if (row.rows[0].serial_tracking && delta < 0) {
          const units = await pool.query<{ id: string }>(
            `SELECT id FROM inventory_units WHERE product_id=$1 AND state='available' AND event_id IS NULL
          ORDER BY created_at,id LIMIT $2`,
            [request.params.id, -delta],
          );
          if (units.rows.length !== -delta) return { kind: 'stock' };
          const ids = units.rows.map((unit) => unit.id);
          statements.push(
            {
              sql: `UPDATE inventory_units SET state='quarantine'
                     WHERE id IN (SELECT value FROM json_each($1)) AND state='available' AND event_id IS NULL`,
              params: [ids],
            },
            assertChanges(ids.length, 'UNIT_UNAVAILABLE'),
          );
        }
        if (row.rows[0].serial_tracking && delta > 0) {
          if (!row.rows[0].series.trim()) return { kind: 'series' };
          const codes = await nextUnitCodes(pool, row.rows[0].brand, row.rows[0].series, delta);
          // The 7-digit SKU of each piece is assigned by the inventory_unit_codes trigger.
          for (const group of chunk(codes, 30))
            statements.push({
              sql: `INSERT INTO inventory_units(id,product_id,serial_code) VALUES ${group
                .map((_, index) => `($${index * 3 + 1},$${index * 3 + 2},$${index * 3 + 3})`)
                .join(',')}`,
              params: group.flatMap((code) => [randomUUID(), request.params.id, code]),
            });
        }
        const movementId = randomUUID();
        statements.push(
          {
            sql: 'UPDATE catalogue_products SET available=$2,updated_at=$4 WHERE id=$1 AND available=$3',
            params: [request.params.id, available, row.rows[0].available, nowIso()],
          },
          assertChanges(1, 'STOCK_CHANGED'),
          {
            sql: `INSERT INTO inventory_movements(id,product_id,delta,after_available,reason,source_key,actor_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            params: [
              movementId,
              request.params.id,
              delta,
              available,
              reason.trim(),
              idempotencyKey,
              session.user.id,
            ],
          },
          auditStatement(request, 'inventory.adjusted', session.user.id, request.params.id, {
            beforeAvailable: row.rows[0].available,
            afterAvailable: available,
            delta,
            reason: reason.trim(),
          }),
        );
        try {
          await pool.batch(statements);
        } catch (error) {
          // The same key won a race: run again, which finds and returns the first result.
          if (
            error instanceof DatabaseError &&
            error.code === '23505' &&
            error.columns.includes('source_key')
          )
            throw new BusinessRuleError('DUPLICATE_REQUEST');
          throw error;
        }
        return { kind: 'created', movementId, available };
      }, ['STOCK_CHANGED', 'UNIT_UNAVAILABLE', 'DUPLICATE_REQUEST']);
      if (result.kind === 'missing')
        return fail(reply, 404, 'PRODUCT_NOT_FOUND', 'Product not found.');
      if (result.kind === 'stock')
        return fail(
          reply,
          409,
          'INSUFFICIENT_STOCK',
          'This adjustment would make available stock negative.',
        );
      if (result.kind === 'series')
        return fail(
          reply,
          409,
          'SERIES_REQUIRED',
          'Add a series before assigning physical unit codes.',
        );
      if (result.kind === 'conflict')
        return fail(
          reply,
          409,
          'IDEMPOTENCY_CONFLICT',
          'This request key was used for a different adjustment.',
        );
      return result;
    },
  );
}
