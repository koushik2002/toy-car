import { randomUUID } from 'node:crypto';
import bwipjs from 'bwip-js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import type { IdentityConfig } from '../identity/routes.js';
import { requireIdentityRole } from '../identity/routes.js';
import {
  elementsSchema,
  labelError,
  renderDesignedLabel,
  sampleUnit,
  type Layout,
} from './label-designer.js';
import { product, productColumns } from './routes.js';
import {
  ensureSeriesPrefix,
  nextProductCode,
  nextUnitCodes,
  seriesKey,
  lockUnitCodes,
} from './series-codes.js';

const idParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', format: 'uuid' } },
} as const;
const productFields = {
  name: { type: 'string', minLength: 1, maxLength: 200 },
  brand: { type: 'string', maxLength: 100 },
  series: { type: 'string', maxLength: 100 },
  manufactureYear: { anyOf: [{ type: 'integer', minimum: 1886, maximum: 2100 }, { type: 'null' }] },
  scale: { type: 'string', maxLength: 50 },
  condition: { type: 'string', maxLength: 50 },
  pricePaise: { type: 'integer', minimum: 0, maximum: 2147483647 },
  purchasePricePaise: {
    anyOf: [{ type: 'integer', minimum: 0, maximum: 2147483647 }, { type: 'null' }],
  },
  mrpPaise: { type: 'integer', minimum: 0, maximum: 2147483647 },
  rare: { type: 'boolean' },
  description: { type: 'string', maxLength: 10000 },
  offer: { anyOf: [{ type: 'string', maxLength: 100 }, { type: 'null' }] },
  variantGroup: { type: 'string', maxLength: 160 },
  variantLabel: { type: 'string', maxLength: 160 },
  serialTracking: { type: 'boolean' },
  lowStockThreshold: { type: 'integer', minimum: 0, maximum: 10000 },
  weightGrams: { anyOf: [{ type: 'integer', minimum: 0, maximum: 1000000 }, { type: 'null' }] },
  lengthMm: { anyOf: [{ type: 'integer', minimum: 0, maximum: 100000 }, { type: 'null' }] },
  widthMm: { anyOf: [{ type: 'integer', minimum: 0, maximum: 100000 }, { type: 'null' }] },
  heightMm: { anyOf: [{ type: 'integer', minimum: 0, maximum: 100000 }, { type: 'null' }] },
} as const;
type ProductBody = {
  sku?: string;
  name?: string;
  brand?: string;
  series?: string;
  manufactureYear?: number | null;
  scale?: string;
  condition?: string;
  pricePaise?: number;
  purchasePricePaise?: number | null;
  mrpPaise?: number;
  rare?: boolean;
  description?: string;
  offer?: string | null;
  variantGroup?: string;
  variantLabel?: string;
  serialTracking?: boolean;
  lowStockThreshold?: number;
  weightGrams?: number | null;
  lengthMm?: number | null;
  widthMm?: number | null;
  heightMm?: number | null;
};
const fields: Record<string, string> = {
  name: 'name',
  brand: 'brand',
  series: 'series',
  manufactureYear: 'manufacture_year',
  scale: 'scale',
  condition: 'condition',
  pricePaise: 'price_paise',
  purchasePricePaise: 'purchase_price_paise',
  mrpPaise: 'mrp_paise',
  rare: 'rare',
  description: 'description',
  offer: 'offer',
  variantGroup: 'variant_group',
  variantLabel: 'variant_label',
  serialTracking: 'serial_tracking',
  lowStockThreshold: 'low_stock_threshold',
  weightGrams: 'weight_grams',
  lengthMm: 'length_mm',
  widthMm: 'width_mm',
  heightMm: 'height_mm',
};

function fail(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: { code, message }, requestId: reply.request.id });
}
type LabelLayout = Layout;

function brandedUnitLabel(serialCode: string, layout: LabelLayout) {
  const barcode = bwipjs.toSVG({
    bcid: 'code128',
    text: serialCode,
    scale: 3,
    height: 10,
    includetext: false,
  });
  const encoded = Buffer.from(barcode).toString('base64');
  const escape = (value: string) =>
    value.replace(
      /[&<>"']/g,
      (character) =>
        ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[character]!,
    );
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${layout.width_mm}mm" height="${layout.height_mm}mm" viewBox="0 0 500 250">
    <rect width="500" height="250" rx="10" fill="#fff"/>
    <g fill="#111" font-family="Arial,Helvetica,sans-serif">
      <text x="22" y="35" font-size="24" font-weight="800" font-style="italic">${escape(layout.brand)}</text>
      <text x="478" y="30" font-size="17" text-anchor="end">${escape(layout.website)}</text>
      <text x="478" y="52" font-size="16" text-anchor="end">${escape(layout.social)}</text>
    </g>
    <image href="data:image/svg+xml;base64,${encoded}" x="26" y="62" width="448" height="135" preserveAspectRatio="none"/>
    <text x="250" y="229" fill="#111" font-family="Arial,Helvetica,sans-serif" font-size="22" font-weight="700" text-anchor="middle">${escape(serialCode)}</text>
  </svg>`;
}
async function tx<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
async function audit(
  client: PoolClient,
  request: FastifyRequest,
  action: string,
  userId: string,
  entityId: string,
  metadata: Record<string, unknown> = {},
) {
  await client.query(
    'INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,metadata) VALUES ($1,$2,$3,$4,$5,$6)',
    [randomUUID(), userId, action, entityId, request.id, JSON.stringify(metadata)],
  );
}
async function loadProduct(pool: Pool, id: string) {
  const result = await pool.query<Record<string, unknown>>(
    `SELECT ${productColumns} FROM catalogue_products p WHERE p.id=$1`,
    [id],
  );
  return result.rows[0]
    ? {
        ...product(result.rows[0]),
        published: !!result.rows[0].published_at,
        serialTracking: result.rows[0].serial_tracking,
        purchasePricePaise: result.rows[0].purchase_price_paise,
        updatedAt: (result.rows[0].updated_at instanceof Date
          ? result.rows[0].updated_at
          : new Date(String(result.rows[0].updated_at))
        ).toISOString(),
        customFields: result.rows[0].custom_fields,
      }
    : null;
}

export async function registerAdminCatalogueRoutes(
  app: FastifyInstance,
  pool: Pool,
  auth: IdentityConfig,
) {
  const roles = ['admin', 'super_admin'] as const;
  app.get('/api/admin/product-sheet/settings', async (request, reply) => {
    if (!(await requireIdentityRole(pool, request, reply, auth, [...roles]))) return reply;
    return (
      await pool.query('SELECT settings FROM catalogue_product_sheet_settings WHERE singleton=true')
    ).rows[0];
  });
  const customTypes = ['text', 'number', 'date', 'dropdown'];
  app.put<{
    Body: {
      columns: {
        id: string;
        label: string;
        visible: boolean;
        width: number;
        pinned: boolean;
        type: string;
        options: string[];
      }[];
    };
  }>(
    '/api/admin/product-sheet/settings',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['columns'],
          properties: {
            columns: {
              type: 'array',
              maxItems: 60,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['id', 'label', 'visible', 'width', 'pinned', 'type', 'options'],
                properties: {
                  id: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,80}$' },
                  label: { type: 'string', minLength: 1, maxLength: 80 },
                  visible: { type: 'boolean' },
                  width: { type: 'integer', minimum: 100, maximum: 500 },
                  pinned: { type: 'boolean' },
                  type: { enum: customTypes },
                  options: {
                    type: 'array',
                    maxItems: 30,
                    items: { type: 'string', maxLength: 80 },
                  },
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const columns = request.body.columns;
      if (new Set(columns.map((c) => c.id)).size !== columns.length)
        return fail(reply, 400, 'COLUMN_DUPLICATE', 'Column IDs must be unique.');
      await tx(pool, async (client) => {
        await client.query(
          'UPDATE catalogue_product_sheet_settings SET settings=$1 WHERE singleton=true',
          [JSON.stringify(request.body)],
        );
        await audit(
          client,
          request,
          'product.sheet_settings',
          session.user.id,
          session.user.id,
          request.body,
        );
      });
      return { saved: true };
    },
  );
  app.post<{
    Body: {
      rows: {
        id: string;
        updatedAt: string;
        values: Record<string, unknown>;
        customFields: Record<string, string>;
      }[];
    };
  }>(
    '/api/admin/product-sheet/save',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['rows'],
          properties: {
            rows: {
              type: 'array',
              minItems: 1,
              maxItems: 100,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['id', 'updatedAt', 'values', 'customFields'],
                properties: {
                  id: { type: 'string', format: 'uuid' },
                  updatedAt: { type: 'string', format: 'date-time' },
                  values: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      ...productFields,
                      sku: {
                        type: 'string',
                        minLength: 3,
                        maxLength: 80,
                        pattern: '^[A-Za-z0-9._-]+$',
                      },
                    },
                  },
                  customFields: {
                    type: 'object',
                    maxProperties: 60,
                    additionalProperties: { type: 'string', maxLength: 500 },
                  },
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const rows = request.body.rows;
      if (new Set(rows.map((r) => r.id)).size !== rows.length)
        return fail(reply, 400, 'ROW_DUPLICATE', 'Each product may be saved once.');
      try {
        await tx(pool, async (client) => {
          await client.query('SELECT pg_advisory_xact_lock(98511435)');
          const settings = (
            await client.query(
              'SELECT settings FROM catalogue_product_sheet_settings WHERE singleton=true',
            )
          ).rows[0].settings;
          const definitions = new Map<string, { type: string; options: string[] }>(
            settings.columns
              ?.filter((c: { id: string }) => c.id.startsWith('custom-'))
              .map((c: { id: string; type: string; options: string[] }) => [c.id, c]) ?? [],
          );
          const ids = rows.map((r) => r.id).sort();
          const locked = await client.query(
            'SELECT * FROM catalogue_products WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',
            [ids],
          );
          const existing = new Map(locked.rows.map((r) => [r.id, r]));
          const invalid = (message: string): never => {
            throw Object.assign(new Error(message), { statusCode: 409 });
          };
          for (const row of rows) {
            const before = existing.get(row.id);
            if (!before || new Date(before.updated_at).toISOString() !== row.updatedAt)
              invalid(
                'A product changed since this sheet was opened. Reload and review the changes.',
              );
            const v = row.values;
            if (typeof v.brand === 'string') v.brand = v.brand.trim() || 'Unknown';
            if (v.serialTracking !== undefined) invalid('Serial tracking is managed by inventory.');
            const sku = String(v.sku ?? before.sku).toUpperCase();
            const stickerNow = Number(v.mrpPaise ?? before.mrp_paise);
            if (stickerNow > 0 && stickerNow < Number(v.pricePaise ?? before.price_paise))
              invalid(sku + ': sticker price must be at least the selling price.');
            if (sku !== String(before.sku).toUpperCase()) {
              const conflict = await client.query(
                'SELECT 1 FROM catalogue_products WHERE upper(sku)=$1 AND id<>$2 UNION ALL SELECT 1 FROM catalogue_product_sku_aliases WHERE sku=$1 AND product_id<>$2',
                [sku, row.id],
              );
              if (conflict.rowCount) invalid(sku + ' is already used by another model.');
              await client.query(
                'INSERT INTO catalogue_product_sku_aliases(sku,product_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
                [String(before.sku).toUpperCase(), row.id],
              );
              await client.query(
                'DELETE FROM catalogue_product_sku_aliases WHERE sku=$1 AND product_id=$2',
                [sku, row.id],
              );
            }
            for (const [key, value] of Object.entries(row.customFields)) {
              const def = definitions.get(key);
              if (
                !def ||
                (value !== '' &&
                  ((def.type === 'number' && !Number.isFinite(Number(value))) ||
                    (def.type === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(value)) ||
                    (def.type === 'dropdown' && !def.options.includes(value))))
              )
                invalid(sku + ': invalid custom field ' + key);
            }
            const entries = Object.entries(v).filter(
              ([key]) => fields[key] && key !== 'serialTracking',
            );
            const params = [
              row.id,
              sku,
              JSON.stringify({ ...before.custom_fields, ...row.customFields }),
              ...entries.map(([, value]) => value),
            ];
            await client.query(
              'UPDATE catalogue_products SET sku=$2,custom_fields=$3,updated_at=now()' +
                entries.map(([key], index) => ',' + fields[key] + '=$' + (index + 4)).join('') +
                ' WHERE id=$1',
              params,
            );
            await audit(client, request, 'product.sheet_updated', session.user.id, row.id, {
              before,
              changes: row,
            });
          }
        });
        return { saved: rows.length };
      } catch (error) {
        if (
          (error as { statusCode?: number }).statusCode === 409 ||
          (error as { code?: string }).code === '23505'
        )
          return fail(reply, 409, 'SHEET_CONFLICT', (error as Error).message);
        throw error;
      }
    },
  );

  app.get('/api/admin/homepage/featured', async (request, reply) => {
    if (!(await requireIdentityRole(pool, request, reply, auth, ['super_admin']))) return reply;
    return {
      items: (
        await pool.query(`SELECT p.id,p.name,p.sku,p.price_paise AS "pricePaise",p.available,
      (SELECT i.url FROM catalogue_product_images i WHERE i.product_id=p.id ORDER BY i.slot LIMIT 1) AS photo
      FROM catalogue_homepage_features f JOIN catalogue_products p ON p.id=f.product_id ORDER BY f.position`)
      ).rows,
    };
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
              maxItems: 8,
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
      const saved = await tx(pool, async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(98511434)');
        const rows = await client.query(
          'SELECT id FROM catalogue_products WHERE id=ANY($1::uuid[]) AND published_at IS NOT NULL',
          [ids],
        );
        if (rows.rowCount !== ids.length) return false;
        await client.query('DELETE FROM catalogue_homepage_features');
        for (const [index, id] of ids.entries())
          await client.query(
            'INSERT INTO catalogue_homepage_features(product_id,position) VALUES($1,$2)',
            [id, index + 1],
          );
        await audit(
          client,
          request,
          'homepage.featured_updated',
          session.user.id,
          session.user.id,
          { productIds: ids },
        );
        return true;
      });
      if (!saved) return fail(reply, 409, 'PRODUCT_UNAVAILABLE', 'Choose published products only.');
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
        `(p.name ILIKE $${values.length} ESCAPE '\\' OR p.sku ILIKE $${values.length} ESCAPE '\\' OR p.brand ILIKE $${values.length} ESCAPE '\\' OR EXISTS(SELECT 1 FROM catalogue_product_sku_aliases a WHERE a.product_id=p.id AND a.sku ILIKE $${values.length} ESCAPE '\\') OR EXISTS(SELECT 1 FROM inventory_units u WHERE u.product_id=p.id AND u.serial_code ILIKE $${values.length} ESCAPE '\\'))`,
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
      const count = await pool.query<{ total: string }>(
        `SELECT count(*)::text AS total FROM catalogue_products p ${where}`,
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
          purchasePricePaise: row.purchase_price_paise,
          updatedAt: (row.updated_at instanceof Date
            ? row.updated_at
            : new Date(String(row.updated_at))
          ).toISOString(),
          customFields: row.custom_fields,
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
        'weight_grams',
        'length_mm',
        'width_mm',
        'height_mm',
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
          row.weight_grams,
          row.length_mm,
          row.width_mm,
          row.height_mm,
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
          // Nothing is required: a blank name becomes "Untitled model" that must be named before
          // it can be published, blank brand/series get neutral defaults, and prices default to 0.
          properties: {
            ...productFields,
            name: { type: 'string', maxLength: 200 },
            sku: { type: 'string', minLength: 3, maxLength: 80, pattern: '^[A-Za-z0-9._-]+$' },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...roles]);
      if (!session) return reply;
      const b = request.body;
      const name = b.name?.trim() ?? '';
      const brand = b.brand?.trim() || 'Unknown';
      const series = b.series?.trim() || 'General';
      const pricePaise = b.pricePaise ?? 0;
      const mrpPaise = b.mrpPaise ?? 0;
      // A sticker price of 0 means "not set"; only a real sticker price must cover the selling price.
      if (mrpPaise > 0 && mrpPaise < pricePaise)
        return fail(reply, 400, 'INVALID_PRICE', 'MRP cannot be lower than the selling price.');
      let item: string;
      try {
        item = await tx(pool, async (client) => {
          const id = randomUUID();
          let sku: string;
          if (b.sku) {
            await ensureSeriesPrefix(client, brand, series);
            sku = b.sku.toUpperCase();
          } else sku = await nextProductCode(client, brand, series);
          await client.query(
            `INSERT INTO catalogue_products(id,sku,name,brand,series,manufacture_year,scale,condition,
        price_paise,mrp_paise,rare,description,offer,variant_group,variant_label,serial_tracking,
        low_stock_threshold,weight_grams,length_mm,width_mm,height_mm)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
            [
              id,
              sku,
              name || 'Untitled model',
              brand,
              series,
              b.manufactureYear ?? null,
              b.scale || '',
              b.condition || 'New',
              pricePaise,
              mrpPaise,
              b.rare || false,
              b.description || '',
              b.offer || null,
              b.variantGroup?.trim() || '',
              b.variantLabel?.trim() || '',
              true,
              b.lowStockThreshold ?? 3,
              b.weightGrams ?? null,
              b.lengthMm ?? null,
              b.widthMm ?? null,
              b.heightMm ?? null,
            ],
          );
          if (b.purchasePricePaise !== undefined)
            await client.query(
              'UPDATE catalogue_products SET purchase_price_paise=$2 WHERE id=$1',
              [id, b.purchasePricePaise],
            );
          if (!name)
            await client.query('UPDATE catalogue_products SET requires_review=true WHERE id=$1', [
              id,
            ]);
          await audit(client, request, 'product.created', session.user.id, id);
          return id;
        });
      } catch (error) {
        if ((error as { code?: string }).code === '23505')
          return fail(reply, 409, 'SKU_CONFLICT', 'This product code is already in use.');
        throw error;
      }
      return reply.code(201).send({ product: await loadProduct(pool, item) });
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
      if (request.body.brand !== undefined)
        request.body.brand = request.body.brand.trim() || 'Unknown';
      if (request.body.serialTracking === false)
        return fail(
          reply,
          400,
          'UNIT_SERIALS_REQUIRED',
          'Every physical car must keep its unique serial barcode.',
        );
      const result = await tx(pool, async (client) => {
        const row = await client.query<{
          available: number;
          serial_tracking: boolean;
          price_paise: number;
          purchase_price_paise: number | null;
          mrp_paise: number;
          series: string;
          brand: string;
        }>(
          'SELECT available,serial_tracking,price_paise,purchase_price_paise,mrp_paise,series,brand FROM catalogue_products WHERE id=$1 FOR UPDATE',
          [request.params.id],
        );
        if (!row.rowCount) return 'missing';
        if (
          session.user.role !== 'super_admin' &&
          request.body.series !== undefined &&
          seriesKey(request.body.brand || row.rows[0].brand, request.body.series) !==
            seriesKey(row.rows[0].brand, row.rows[0].series)
        )
          return 'series';
        if (
          session.user.role !== 'super_admin' &&
          request.body.brand !== undefined &&
          seriesKey(request.body.brand, row.rows[0].series) !==
            seriesKey(row.rows[0].brand, row.rows[0].series)
        )
          return 'series';
        if (
          request.body.serialTracking !== undefined &&
          request.body.serialTracking !== row.rows[0].serial_tracking &&
          (row.rows[0].available > 0 ||
            (
              await client.query(
                `SELECT 1 FROM billing_event_stock s JOIN billing_events e ON e.id=s.event_id
               WHERE s.product_id=$1 AND s.taken>s.sold AND e.closed_at IS NULL LIMIT 1`,
                [request.params.id],
              )
            ).rowCount)
        )
          return 'stock';
        const price = request.body.pricePaise ?? row.rows[0].price_paise;
        const mrp = request.body.mrpPaise ?? row.rows[0].mrp_paise;
        if (mrp > 0 && mrp < price) return 'price';
        const entries = Object.entries(request.body).filter(([key]) => fields[key]);
        const values = entries.map(([, value]) => value);
        const setters = entries.map(([key], index) => `${fields[key]}=$${index + 2}`);
        await client.query(
          `UPDATE catalogue_products SET ${setters.join(',')},updated_at=now() WHERE id=$1`,
          [request.params.id, ...values],
        );
        if (request.body.name?.trim())
          await client.query('UPDATE catalogue_products SET requires_review=false WHERE id=$1', [
            request.params.id,
          ]);
        await audit(client, request, 'product.updated', session.user.id, request.params.id, {
          before: row.rows[0],
          changes: request.body,
        });
        return 'ok';
      });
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
      const result = await tx(pool, async (client) => {
        const rows = await client.query<{ requires_review: boolean; price_paise: number }>(
          'SELECT requires_review,price_paise FROM catalogue_products WHERE id=$1 FOR UPDATE',
          [request.params.id],
        );
        if (!rows.rowCount) return 'missing';
        if (rows.rows[0].requires_review) return 'review';
        if (rows.rows[0].price_paise <= 0) return 'price';
        const media = await client.query<{ count: string }>(
          'SELECT count(*)::text AS count FROM catalogue_product_images WHERE product_id=$1',
          [request.params.id],
        );
        if (Number(media.rows[0].count) < 5) return 'images';
        await client.query(
          'UPDATE catalogue_products SET published_at=COALESCE(published_at,now()),updated_at=now() WHERE id=$1',
          [request.params.id],
        );
        await audit(client, request, 'product.published', session.user.id, request.params.id);
        return 'ok';
      });
      if (result === 'missing') return fail(reply, 404, 'PRODUCT_NOT_FOUND', 'Product not found.');
      if (result === 'images')
        return fail(
          reply,
          409,
          'IMAGES_INCOMPLETE',
          'Add five real product images before publishing.',
        );
      if (result === 'price')
        return fail(
          reply,
          409,
          'PRICE_REQUIRED',
          'Set a selling price before publishing, so the model is not sold for nothing.',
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

  // Removes a model that was never published and has no stock, pieces or history. Anything else
  // must be archived instead, so past bills, purchases and counts keep pointing at it.
  app.delete<{ Params: { id: string } }>(
    '/api/admin/products/:id',
    { schema: { tags: ['Admin catalogue'], params: idParams } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      let outcome: 'ok' | 'missing' | 'published' | 'stock' | 'history';
      try {
        outcome = await tx(pool, async (client) => {
          const row = await client.query<{ published_at: string | null; available: number }>(
            'SELECT published_at,available FROM catalogue_products WHERE id=$1 FOR UPDATE',
            [request.params.id],
          );
          if (!row.rowCount) return 'missing' as const;
          if (row.rows[0].published_at) return 'published' as const;
          if (row.rows[0].available > 0) return 'stock' as const;
          if (
            (
              await client.query('SELECT 1 FROM inventory_units WHERE product_id=$1 LIMIT 1', [
                request.params.id,
              ])
            ).rowCount
          )
            return 'history' as const;
          await client.query('DELETE FROM catalogue_products WHERE id=$1', [request.params.id]);
          await audit(client, request, 'product.deleted', session.user.id, request.params.id);
          return 'ok' as const;
        });
      } catch (error) {
        // A bill, purchase or count still points at this model.
        if ((error as { code?: string }).code === '23503') outcome = 'history';
        else throw error;
      }
      if (outcome === 'missing') return fail(reply, 404, 'PRODUCT_NOT_FOUND', 'Product not found.');
      if (outcome === 'published')
        return fail(
          reply,
          409,
          'PRODUCT_PUBLISHED',
          'Archive this live model first, then it can be deleted.',
        );
      if (outcome === 'stock' || outcome === 'history')
        return fail(
          reply,
          409,
          'PRODUCT_HAS_HISTORY',
          'This model has stock or history, so it cannot be deleted. Keep it archived to hide it from the shop.',
        );
      return { deleted: true };
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/admin/products/:id/archive',
    { schema: { tags: ['Admin catalogue'], params: idParams } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...roles]);
      if (!session) return reply;
      const updated = await tx(pool, async (client) => {
        const result = await client.query(
          'UPDATE catalogue_products SET published_at=NULL,updated_at=now() WHERE id=$1 RETURNING id',
          [request.params.id],
        );
        if (result.rowCount)
          await audit(client, request, 'product.archived', session.user.id, request.params.id);
        return !!result.rowCount;
      });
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
      const row = await pool.query<{ sku: string }>(
        'SELECT sku FROM catalogue_products WHERE id=$1',
        [request.params.id],
      );
      if (!row.rowCount) return fail(reply, 404, 'PRODUCT_NOT_FOUND', 'Product not found.');
      const svg = bwipjs.toSVG({
        bcid: 'code128',
        text: row.rows[0].sku,
        scale: 2,
        height: 12,
        includetext: true,
        textxalign: 'center',
      });
      return reply
        .header('Content-Type', 'image/svg+xml')
        .header('Cache-Control', 'private, no-store')
        .header('Content-Disposition', `inline; filename="${row.rows[0].sku}.svg"`)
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
      const rows = await pool.query<{ id: string; serial_code: string; state: string }>(
        'SELECT id,serial_code,state FROM inventory_units WHERE product_id=$1 ORDER BY created_at DESC,id DESC LIMIT 500',
        [request.params.id],
      );
      return {
        units: rows.rows.map((row) => ({
          id: row.id,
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
      const row = await pool.query<typeof sampleUnit>(
        'SELECT u.serial_code,p.name,p.sku,p.series,p.price_paise,p.mrp_paise FROM inventory_units u JOIN catalogue_products p ON p.id=u.product_id WHERE u.id=$1',
        [request.params.id],
      );
      if (!row.rowCount) return fail(reply, 404, 'UNIT_NOT_FOUND', 'Physical unit not found.');
      const {
        rows: [layout],
      } = await pool.query<LabelLayout>(
        'SELECT * FROM catalogue_unit_label_layout WHERE singleton=true',
      );
      const svg = layout.elements
        ? renderDesignedLabel(layout, row.rows[0])
        : brandedUnitLabel(row.rows[0].serial_code, layout);
      return reply
        .header('Content-Type', 'image/svg+xml')
        .header('Cache-Control', 'private, no-store')
        .header('Content-Disposition', `inline; filename="${row.rows[0].serial_code}.svg"`)
        .send(svg);
    },
  );

  app.get('/api/admin/unit-label-layout', async (request, reply) => {
    if (!(await requireIdentityRole(pool, request, reply, auth, [...roles]))) return reply;
    const {
      rows: [layout],
    } = await pool.query<LabelLayout>(
      'SELECT * FROM catalogue_unit_label_layout WHERE singleton=true',
    );
    return { layout };
  });

  app.get('/api/admin/label-sample.svg', async (request, reply) => {
    if (!(await requireIdentityRole(pool, request, reply, auth, [...roles]))) return reply;
    const {
      rows: [layout],
    } = await pool.query<LabelLayout>(
      'SELECT * FROM catalogue_unit_label_layout WHERE singleton=true',
    );
    return reply
      .type('image/svg+xml')
      .header('Cache-Control', 'no-store')
      .send(
        layout.elements
          ? renderDesignedLabel(layout, sampleUnit)
          : brandedUnitLabel(sampleUnit.serial_code, layout),
      );
  });

  app.put<{
    Body: Partial<LabelLayout> &
      Pick<LabelLayout, 'width_mm' | 'height_mm'> & { templateName?: string };
  }>(
    '/api/admin/unit-label-layout',
    {
      schema: {
        body: {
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
            templateName: { type: 'string', maxLength: 100 },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const { width_mm, height_mm, elements, templateName } = request.body;
      // Brand and the two text lines are optional; a missing line prints as nothing.
      const [brand, website, social] = [
        request.body.brand,
        request.body.website,
        request.body.social,
      ].map((line) => line?.trim() ?? '');
      const validation = labelError({ brand, website, social, width_mm, height_mm, elements });
      if (validation) return fail(reply, 400, 'LABEL_LAYOUT_INVALID', validation);
      await tx(pool, async (client) => {
        await client.query(
          'UPDATE catalogue_unit_label_layout SET brand=$1,website=$2,social=$3,width_mm=$4,height_mm=$5,elements=$6 WHERE singleton=true',
          [brand, website, social, width_mm, height_mm, elements ? JSON.stringify(elements) : null],
        );
        if (templateName?.trim())
          await client.query(
            'INSERT INTO catalogue_label_templates(id,name,layout,created_by) VALUES($1,$2,$3,$4)',
            [
              randomUUID(),
              templateName.trim(),
              JSON.stringify({
                brand,
                website,
                social,
                width_mm,
                height_mm,
                elements: elements ?? null,
              }),
              session.user.id,
            ],
          );
        await audit(
          client,
          request,
          'unit.label_layout_updated',
          session.user.id,
          session.user.id,
          request.body,
        );
      });
      return { saved: true };
    },
  );

  app.get('/api/admin/label-templates', async (request, reply) => {
    if (!(await requireIdentityRole(pool, request, reply, auth, ['super_admin']))) return reply;
    return {
      items: (
        await pool.query(
          'SELECT id,name,layout,created_at FROM catalogue_label_templates ORDER BY created_at DESC LIMIT 100',
        )
      ).rows,
    };
  });

  app.post<{ Body: Partial<LabelLayout> & Pick<LabelLayout, 'width_mm' | 'height_mm'> }>(
    '/api/admin/label-preview',
    {
      schema: {
        body: {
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
        },
      },
    },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, ['super_admin']))) return reply;
      const layout: LabelLayout = {
        ...request.body,
        brand: request.body.brand ?? '',
        website: request.body.website ?? '',
        social: request.body.social ?? '',
      };
      return {
        svg: layout.elements
          ? renderDesignedLabel(layout, sampleUnit)
          : brandedUnitLabel(sampleUnit.serial_code, layout),
        warning: labelError(layout),
      };
    },
  );

  app.post<{ Params: { id: string }; Body: { reason?: string } }>(
    '/api/admin/units/:id/recover',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          additionalProperties: false,
          properties: { reason: { type: 'string', maxLength: 500 } },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const reason = request.body.reason?.trim() || 'Returned to stock';
      const saved = await tx(pool, async (client) => {
        const {
          rows: [unit],
        } = await client.query<{ product_id: string; sale_reference: string }>(
          "SELECT product_id,sale_reference FROM inventory_units WHERE id=$1 AND state='missing'",
          [request.params.id],
        );
        if (!unit) return false;
        await client.query('SELECT id FROM catalogue_products WHERE id=$1 FOR UPDATE', [
          unit.product_id,
        ]);
        const restored = await client.query(
          "UPDATE inventory_units SET state='available',sale_reference=NULL WHERE id=$1 AND state='missing' RETURNING id",
          [request.params.id],
        );
        if (!restored.rowCount) return false;
        const {
          rows: [product],
        } = await client.query<{ available: number }>(
          'UPDATE catalogue_products SET available=available+1,updated_at=now() WHERE id=$1 RETURNING available',
          [unit.product_id],
        );
        await client.query(
          `INSERT INTO inventory_movements(id,product_id,unit_id,delta,after_available,reason,source_key,actor_id)
         VALUES($1,$2,$3,1,$4,$5,$6,$7)`,
          [
            randomUUID(),
            unit.product_id,
            request.params.id,
            product.available,
            reason,
            `unit-recovery:${randomUUID()}`,
            session.user.id,
          ],
        );
        await audit(client, request, 'unit.recovered', session.user.id, request.params.id, {
          eventId: unit.sale_reference,
          reason,
        });
        return true;
      });
      if (!saved)
        return fail(reply, 409, 'UNIT_NOT_MISSING', 'Only a missing car can be recovered.');
      return { saved: true };
    },
  );

  app.get<{ Querystring: { q?: string; limit?: number } }>(
    '/api/admin/units',
    {
      schema: {
        tags: ['Admin catalogue'],
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            q: { type: 'string', maxLength: 100 },
            limit: { type: 'integer', minimum: 1, maximum: 100 },
          },
        },
      },
    },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, [...roles]))) return reply;
      const q = request.query.q?.trim() || '';
      const contains = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
      const result = await pool.query<{
        id: string;
        serial_code: string;
        state: string;
        frozen_reason: string;
        rack: string;
        notes: string;
        condition_note: string;
        stock_type: string;
        stock_source: string;
        purchase_price_paise: number | null;
        custom_fields: Record<string, string>;
        sale_reference: string | null;
        created_at: string;
        product_id: string;
        sku: string;
        name: string;
        brand: string;
        series: string;
        reprint_count: string;
        last_reprinted_at: string | null;
      }>(
        `SELECT u.id,u.serial_code,u.state,u.frozen_reason,u.rack,u.notes,u.condition_note,u.stock_type,u.stock_source,u.purchase_price_paise,u.custom_fields,u.sale_reference,u.created_at,p.id AS product_id,
          p.sku,p.name,p.brand,p.series,count(r.id)::text AS reprint_count,
          max(r.created_at)::text AS last_reprinted_at
         FROM inventory_units u JOIN catalogue_products p ON p.id=u.product_id
         LEFT JOIN inventory_label_reprints r ON r.unit_id=u.id
         WHERE ($1='' OR u.serial_code ILIKE $2 ESCAPE '\\' OR p.sku ILIKE $2 ESCAPE '\\'
           OR p.name ILIKE $2 ESCAPE '\\' OR EXISTS (SELECT 1 FROM inventory_retired_serials r WHERE r.unit_id=u.id AND r.serial_code=upper($1)))
         GROUP BY u.id,p.id ORDER BY CASE WHEN upper(u.serial_code)=upper($1) THEN 0 ELSE 1 END,u.created_at DESC,u.id DESC LIMIT $3`,
        [q, contains, request.query.limit ?? 50],
      );
      return {
        units: result.rows.map((row) => ({
          id: row.id,
          serialCode: row.serial_code,
          state: row.state,
          frozenReason: row.frozen_reason,
          rack: row.rack,
          notes: row.notes,
          conditionNote: row.condition_note,
          stockType: row.stock_type,
          stockSource: row.stock_source,
          purchasePricePaise: row.purchase_price_paise,
          customFields: row.custom_fields,
          saleReference: row.sale_reference,
          createdAt: row.created_at,
          productId: row.product_id,
          sku: row.sku,
          name: row.name,
          brand: row.brand,
          series: row.series,
          reprintCount: Number(row.reprint_count),
          lastReprintedAt: row.last_reprinted_at,
        })),
      };
    },
  );

  app.patch<{
    Params: { id: string };
    Body: {
      rack?: string;
      notes?: string;
      conditionNote?: string;
      stockSource?: 'Vendor' | 'Other' | 'Unknown' | 'Opened pack';
      stockType?: 'Regular' | 'Custom';
      purchasePricePaise?: number | null;
      previousRack?: string;
      previousNotes?: string;
      previousCondition?: string;
      previousSource?: string;
      previousStockType?: string;
      previousPurchasePricePaise?: number | null;
    };
  }>(
    '/api/admin/units/:id/details',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          additionalProperties: false,
          // Send only the fields being changed, each with the value it had when it was loaded.
          minProperties: 1,
          dependencies: {
            rack: ['previousRack'],
            notes: ['previousNotes'],
            conditionNote: ['previousCondition'],
            stockSource: ['previousSource'],
            stockType: ['previousStockType'],
            purchasePricePaise: ['previousPurchasePricePaise'],
          },
          properties: {
            rack: { type: 'string', maxLength: 100 },
            notes: { type: 'string', maxLength: 500 },
            conditionNote: { type: 'string', maxLength: 100 },
            stockSource: { enum: ['Vendor', 'Other', 'Unknown', 'Opened pack'] },
            stockType: { enum: ['Regular', 'Custom'] },
            // null is listed first so the validator does not coerce a missing cost into 0.
            purchasePricePaise: {
              anyOf: [{ type: 'null' }, { type: 'integer', minimum: 0, maximum: 100000000 }],
            },
            previousRack: { type: 'string', maxLength: 100 },
            previousNotes: { type: 'string', maxLength: 500 },
            previousCondition: { type: 'string', maxLength: 100 },
            previousSource: { type: 'string' },
            previousStockType: { type: 'string' },
            previousPurchasePricePaise: {
              anyOf: [{ type: 'null' }, { type: 'integer', minimum: 0 }],
            },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const b = request.body;
      const result = await tx(pool, async (client) => {
        const {
          rows: [before],
        } = await client.query(
          'SELECT rack,notes,condition_note,stock_source,stock_type,purchase_price_paise,state FROM inventory_units WHERE id=$1 FOR UPDATE',
          [request.params.id],
        );
        if (!before) return 'missing';
        const asked: [string, unknown, unknown, unknown][] = [
          ['rack', b.rack, b.previousRack, before.rack],
          ['notes', b.notes, b.previousNotes, before.notes],
          ['condition_note', b.conditionNote, b.previousCondition, before.condition_note],
          ['stock_source', b.stockSource, b.previousSource, before.stock_source],
          ['stock_type', b.stockType, b.previousStockType, before.stock_type],
          [
            'purchase_price_paise',
            b.purchasePricePaise,
            b.previousPurchasePricePaise,
            before.purchase_price_paise,
          ],
        ];
        const changing = asked.filter(([, next]) => next !== undefined);
        if (changing.some(([, , previous, current]) => previous !== current)) return 'stale';
        // A sold piece's cost is already part of an invoice and its profit figures.
        if (b.purchasePricePaise !== undefined && before.state === 'sold') return 'sold';
        const sets = changing.map(([column], i) => `${column}=$${i + 2}`);
        await client.query(`UPDATE inventory_units SET ${sets.join(',')} WHERE id=$1`, [
          request.params.id,
          ...changing.map(([, next]) => next),
        ]);
        await audit(client, request, 'unit.details_updated', session.user.id, request.params.id, {
          before,
          changes: b,
        });
        return 'ok';
      });
      if (result === 'sold')
        return fail(
          reply,
          409,
          'UNIT_SOLD',
          'This piece is already sold, so its purchase cost can no longer be changed.',
        );
      if (result !== 'ok')
        return fail(reply, 409, 'UNIT_CHANGED', 'The piece changed. Refresh before editing.');
      return { saved: true };
    },
  );

  app.post<{
    Params: { id: string };
    Body: {
      expected: number;
      counted: number;
      missingSerials: string[];
      reason: string;
      entryId: string;
    };
  }>(
    '/api/admin/products/:id/count',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['expected', 'counted', 'missingSerials', 'reason', 'entryId'],
          properties: {
            expected: { type: 'integer', minimum: 0 },
            counted: { type: 'integer', minimum: 0 },
            missingSerials: {
              type: 'array',
              maxItems: 10000,
              uniqueItems: true,
              items: { type: 'string', maxLength: 80 },
            },
            reason: { type: 'string', minLength: 3, maxLength: 500 },
            entryId: { type: 'string', format: 'uuid' },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const b = request.body,
        id = request.params.id;
      const result = await tx(pool, async (client) => {
        const {
          rows: [model],
        } = await client.query(
          'SELECT available,serial_tracking FROM catalogue_products WHERE id=$1 FOR UPDATE',
          [id],
        );
        if (!model) return 'missing';
        if (
          (await client.query('SELECT 1 FROM inventory_movements WHERE source_key=$1', [b.entryId]))
            .rowCount
        )
          return 'ok';
        if (
          !model.serial_tracking ||
          model.available !== b.expected ||
          b.counted >= b.expected ||
          b.expected - b.counted !== b.missingSerials.length
        )
          return 'stale';
        const units = await client.query(
          "SELECT id,serial_code FROM inventory_units WHERE product_id=$1 AND state='available' AND serial_code=ANY($2::text[]) FOR UPDATE",
          [id, b.missingSerials],
        );
        if (units.rowCount !== b.missingSerials.length) return 'stale';
        await client.query(
          "UPDATE inventory_units SET state='missing',sale_reference=NULL WHERE id=ANY($1::uuid[])",
          [units.rows.map((u) => u.id)],
        );
        await client.query(
          'UPDATE catalogue_products SET available=$2,updated_at=now() WHERE id=$1',
          [id, b.counted],
        );
        await client.query(
          'INSERT INTO inventory_movements(id,product_id,delta,after_available,reason,source_key,actor_id) VALUES($1,$2,$3,$4,$5,$6,$7)',
          [
            randomUUID(),
            id,
            b.counted - b.expected,
            b.counted,
            b.reason,
            b.entryId,
            session.user.id,
          ],
        );
        await audit(client, request, 'stock.counted', session.user.id, id, {
          ...b,
          unitIds: units.rows.map((u) => u.id),
        });
        return 'ok';
      });
      if (result !== 'ok')
        return fail(
          reply,
          409,
          'COUNT_CHANGED',
          'Review the count and select the exact missing available pieces.',
        );
      return { saved: true };
    },
  );

  app.post<{
    Params: { id: string };
    Body: { targetProductId: string; previousProductId: string; reason?: string; entryId: string };
  }>(
    '/api/admin/units/:id/transfer',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['targetProductId', 'previousProductId', 'entryId'],
          properties: {
            targetProductId: { type: 'string', format: 'uuid' },
            previousProductId: { type: 'string', format: 'uuid' },
            reason: { type: 'string', maxLength: 500 },
            entryId: { type: 'string', format: 'uuid' },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const b = request.body;
      const result = await tx(pool, async (client) => {
        const rows = await client.query(
          'SELECT id,available,serial_tracking FROM catalogue_products WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',
          [[b.previousProductId, b.targetProductId]],
        );
        if (rows.rowCount !== 2 || rows.rows.some((r) => !r.serial_tracking)) return 'stale';
        if (
          (await client.query('SELECT 1 FROM inventory_movements WHERE source_key=$1', [b.entryId]))
            .rowCount
        )
          return 'ok';
        const {
          rows: [unit],
        } = await client.query(
          'SELECT product_id,state,serial_code FROM inventory_units WHERE id=$1 FOR UPDATE',
          [request.params.id],
        );
        if (!unit || unit.product_id !== b.previousProductId || unit.state !== 'available')
          return 'stale';
        const before = rows.rows.find((r) => r.id === b.previousProductId);
        if (!before || before.available < 1) return 'stale';
        for (const [productId, delta, key] of [
          [b.previousProductId, -1, b.entryId],
          [b.targetProductId, 1, b.entryId + ':in'],
        ] as const) {
          const {
            rows: [updated],
          } = await client.query(
            'UPDATE catalogue_products SET available=available+$2,updated_at=now() WHERE id=$1 RETURNING available',
            [productId, delta],
          );
          await client.query(
            'INSERT INTO inventory_movements(id,product_id,unit_id,delta,after_available,reason,source_key,actor_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
            [
              randomUUID(),
              productId,
              request.params.id,
              delta,
              updated.available,
              b.reason?.trim() || 'Moved to another model',
              key,
              session.user.id,
            ],
          );
        }
        await client.query('UPDATE inventory_units SET product_id=$2 WHERE id=$1', [
          request.params.id,
          b.targetProductId,
        ]);
        await audit(client, request, 'unit.transferred', session.user.id, request.params.id, b);
        return 'ok';
      });
      if (result !== 'ok')
        return fail(
          reply,
          409,
          'TRANSFER_CHANGED',
          'Choose a different model and an available piece.',
        );
      return { saved: true };
    },
  );

  app.post<{
    Params: { id: string };
    Body: {
      entryId: string;
      children: { name: string; sellingPricePaise: number; purchasePricePaise: number | null }[];
    };
  }>(
    '/api/admin/units/:id/open-pack',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['entryId', 'children'],
          properties: {
            entryId: { type: 'string', format: 'uuid' },
            children: {
              type: 'array',
              minItems: 2,
              maxItems: 50,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['name', 'sellingPricePaise', 'purchasePricePaise'],
                properties: {
                  name: { type: 'string', minLength: 2, maxLength: 200, pattern: '\\S' },
                  sellingPricePaise: { type: 'integer', minimum: 0, maximum: 10000000 },
                  purchasePricePaise: {
                    anyOf: [{ type: 'integer', minimum: 0, maximum: 10000000 }, { type: 'null' }],
                  },
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...roles]);
      if (!session) return reply;
      const result = await tx(pool, async (client) => {
        const {
          rows: [parent],
        } = await client.query<{ product_id: string }>(
          'SELECT product_id FROM inventory_units WHERE id=$1',
          [request.params.id],
        );
        if (!parent) return { error: 'Pack not found.' };
        const {
          rows: [model],
        } = await client.query<{ brand: string; series: string; available: number }>(
          'SELECT brand,series,available FROM catalogue_products WHERE id=$1 FOR UPDATE',
          [parent.product_id],
        );
        const {
          rows: [unit],
        } = await client.query<{
          state: string;
          serial_code: string;
          purchase_price_paise: number | null;
        }>(
          'SELECT state,serial_code,purchase_price_paise FROM inventory_units WHERE id=$1 FOR UPDATE',
          [request.params.id],
        );
        const duplicate = await client.query(
          'SELECT 1 FROM inventory_movements WHERE source_key=$1',
          [`pack:${request.body.entryId}`],
        );
        if (duplicate.rowCount) return { alreadyOpened: true };
        if (unit.state !== 'available' || model.available < 1)
          return { error: 'Only an available pack can be opened.' };
        const children = request.body.children;
        if (
          unit.purchase_price_paise === null
            ? children.some((c) => c.purchasePricePaise !== null)
            : children.some((c) => c.purchasePricePaise === null) ||
              children.reduce((sum, c) => sum + (c.purchasePricePaise ?? 0), 0) !==
                unit.purchase_price_paise
        )
          return {
            error:
              'Enter child costs that add up to the pack cost, or leave all costs unknown if the pack cost is unknown.',
          };
        // Allocate model codes first to preserve lock order across receipts.
        const models = [];
        for (const child of children) {
          const id = randomUUID(),
            sku = await nextProductCode(client, model.brand, model.series);
          models.push({ id, sku, child });
        }
        const codes = await nextUnitCodes(client, model.brand, model.series, children.length);
        await client.query("UPDATE inventory_units SET state='opened' WHERE id=$1", [
          request.params.id,
        ]);
        await client.query(
          'UPDATE catalogue_products SET available=available-1,updated_at=now() WHERE id=$1',
          [parent.product_id],
        );
        await client.query(
          `INSERT INTO inventory_movements(id,product_id,unit_id,delta,after_available,reason,source_key,actor_id)
          VALUES($1,$2,$3,-1,$4,'Opened pack',$5,$6)`,
          [
            randomUUID(),
            parent.product_id,
            request.params.id,
            model.available - 1,
            `pack:${request.body.entryId}`,
            session.user.id,
          ],
        );
        for (const [index, item] of models.entries()) {
          const childId = randomUUID();
          await client.query(
            `INSERT INTO catalogue_products(id,sku,name,brand,series,price_paise,mrp_paise,available,serial_tracking,purchase_price_paise)
            VALUES($1,$2,$3,$4,$5,$6,$6,1,true,$7)`,
            [
              item.id,
              item.sku,
              item.child.name.trim(),
              model.brand,
              model.series,
              item.child.sellingPricePaise,
              item.child.purchasePricePaise,
            ],
          );
          await client.query(
            `INSERT INTO inventory_units(id,product_id,serial_code,purchase_price_paise,stock_type,stock_source,parent_unit_id)
            VALUES($1,$2,$3,$4,'Custom','Opened pack',$5)`,
            [childId, item.id, codes[index], item.child.purchasePricePaise, request.params.id],
          );
          await client.query(
            `INSERT INTO inventory_movements(id,product_id,unit_id,delta,after_available,reason,source_key,actor_id)
            VALUES($1,$2,$3,1,1,'Loose car from pack',$4,$5)`,
            [
              randomUUID(),
              item.id,
              childId,
              `pack:${request.body.entryId}:${index}`,
              session.user.id,
            ],
          );
        }
        await audit(client, request, 'unit.pack_opened', session.user.id, request.params.id, {
          children: models.map((item, index) => ({ sku: item.sku, serialCode: codes[index] })),
        });
        return { serialCodes: codes };
      });
      if (result.error) return fail(reply, 409, 'PACK_INVALID', result.error);
      return result;
    },
  );

  app.patch<{
    Params: { id: string };
    Body: { serialCode: string; previousSerial: string; reason?: string };
  }>(
    '/api/admin/units/:id/serial',
    {
      schema: {
        tags: ['Admin catalogue'],
        params: idParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['serialCode', 'previousSerial'],
          properties: {
            serialCode: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,80}$' },
            previousSerial: { type: 'string', minLength: 1, maxLength: 80 },
            reason: { type: 'string', maxLength: 500 },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const code = request.body.serialCode.toUpperCase();
      const result = await tx(pool, async (client) => {
        await lockUnitCodes(client);
        const unit = await client.query<{ serial_code: string }>(
          'SELECT serial_code FROM inventory_units WHERE id=$1 FOR UPDATE',
          [request.params.id],
        );
        if (!unit.rowCount) return { status: 'missing' };
        const previous = unit.rows[0].serial_code;
        if (previous !== request.body.previousSerial) return { status: 'stale' };
        if (previous === code) return { status: 'ok' };
        const collision = await client.query<{ name: string; sku: string }>(
          'SELECT p.name,p.sku FROM inventory_units u JOIN catalogue_products p ON p.id=u.product_id WHERE upper(u.serial_code)=$1 AND u.id<>$2',
          [code, request.params.id],
        );
        if (collision.rowCount) return { status: 'duplicate', ...collision.rows[0] };
        if (
          (
            await client.query('SELECT 1 FROM inventory_retired_serials WHERE serial_code=$1', [
              code,
            ])
          ).rowCount
        )
          return { status: 'retired' };
        await client.query('UPDATE inventory_units SET serial_code=$2 WHERE id=$1', [
          request.params.id,
          code,
        ]);
        if (previous.toUpperCase() !== code)
          await client.query(
            'INSERT INTO inventory_retired_serials(serial_code,unit_id) VALUES($1,$2)',
            [previous.toUpperCase(), request.params.id],
          );
        await audit(client, request, 'unit.serial_changed', session.user.id, request.params.id, {
          previousSerial: previous,
          serialCode: code,
          reason: request.body.reason?.trim() ?? '',
        });
        return { status: 'ok' };
      });
      if (result.status === 'missing')
        return fail(reply, 404, 'UNIT_NOT_FOUND', 'Physical unit not found.');
      if (result.status === 'stale')
        return fail(reply, 409, 'SERIAL_CHANGED', 'This barcode changed. Refresh and try again.');
      if (result.status === 'duplicate' && 'name' in result)
        return fail(
          reply,
          409,
          'SERIAL_DUPLICATE',
          `${code} belongs to ${result.name} (${result.sku}). Enter a different barcode.`,
        );
      if (result.status === 'retired')
        return fail(
          reply,
          409,
          'SERIAL_RETIRED',
          'This barcode was retired. Enter a different barcode.',
        );
      return { serialCode: code };
    },
  );

  app.post<{ Params: { id: string }; Body: { reason?: string } }>(
    '/api/admin/units/:id/reprints',
    {
      schema: {
        tags: ['Admin catalogue'],
        params: idParams,
        body: {
          type: 'object',
          additionalProperties: false,
          properties: { reason: { type: 'string', maxLength: 500 } },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const exists = await pool.query('SELECT id FROM inventory_units WHERE id=$1', [
        request.params.id,
      ]);
      if (!exists.rowCount) return fail(reply, 404, 'UNIT_NOT_FOUND', 'Physical unit not found.');
      const id = randomUUID();
      await tx(pool, async (client) => {
        await client.query(
          'INSERT INTO inventory_label_reprints(id,unit_id,printed_by,reason) VALUES($1,$2,$3,$4)',
          [id, request.params.id, session.user.id, request.body.reason?.trim() || 'Damaged label'],
        );
        await audit(client, request, 'unit.label_reprinted', session.user.id, request.params.id, {
          reprintId: id,
        });
      });
      return reply.code(201).send({
        reprintId: id,
        labelUrl: `/api/admin/units/${request.params.id}/label.svg`,
      });
    },
  );

  app.post<{ Params: { id: string }; Body: { frozen: boolean; reason?: string } }>(
    '/api/admin/units/:id/freeze',
    {
      schema: {
        tags: ['Admin catalogue'],
        params: idParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['frozen'],
          properties: {
            frozen: { type: 'boolean' },
            reason: { type: 'string', maxLength: 500 },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const result = await tx(pool, async (client) => {
        const unit = await client.query<{ product_id: string; state: string }>(
          'SELECT product_id,state FROM inventory_units WHERE id=$1 FOR UPDATE',
          [request.params.id],
        );
        if (!unit.rowCount) return 'missing';
        const current = unit.rows[0];
        if (request.body.frozen && current.state !== 'available') return 'unavailable';
        if (!request.body.frozen && current.state !== 'frozen') return 'not_frozen';
        const delta = request.body.frozen ? -1 : 1;
        const state = request.body.frozen ? 'frozen' : 'available';
        await client.query(
          `UPDATE inventory_units SET state=$2,frozen_reason=$3,
             frozen_at=CASE WHEN $2='frozen' THEN now() ELSE NULL END,
             frozen_by=CASE WHEN $2='frozen' THEN $4::uuid ELSE NULL END WHERE id=$1`,
          [
            request.params.id,
            state,
            request.body.frozen ? request.body.reason?.trim() || 'Frozen by super admin' : '',
            session.user.id,
          ],
        );
        const product = await client.query<{ available: number }>(
          'UPDATE catalogue_products SET available=available+$2,updated_at=now() WHERE id=$1 RETURNING available',
          [current.product_id, delta],
        );
        await client.query(
          `INSERT INTO inventory_movements
            (id,product_id,unit_id,delta,after_available,reason,source_key,actor_id)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            randomUUID(),
            current.product_id,
            request.params.id,
            delta,
            product.rows[0].available,
            request.body.frozen ? request.body.reason?.trim() || 'Unit frozen' : 'Unit unfrozen',
            `freeze:${request.params.id}:${randomUUID()}`,
            session.user.id,
          ],
        );
        await audit(
          client,
          request,
          request.body.frozen ? 'unit.frozen' : 'unit.unfrozen',
          session.user.id,
          request.params.id,
        );
        return 'ok';
      });
      if (result === 'missing')
        return fail(reply, 404, 'UNIT_NOT_FOUND', 'Physical unit not found.');
      if (result === 'unavailable')
        return fail(reply, 409, 'UNIT_NOT_AVAILABLE', 'Only an available unit can be frozen.');
      if (result === 'not_frozen')
        return fail(reply, 409, 'UNIT_NOT_FROZEN', 'This unit is not frozen.');
      return { saved: true };
    },
  );

  app.post<{
    Params: { id: string };
    Body: { delta: number; reason: string; idempotencyKey: string; serialCodes?: string[] };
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
            serialCodes: {
              type: 'array',
              maxItems: 100,
              uniqueItems: true,
              items: { type: 'string', minLength: 1, maxLength: 80 },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...roles]);
      if (!session) return reply;
      const { delta, reason, idempotencyKey } = request.body;
      const result = await tx(pool, async (client) => {
        const row = await client.query<{
          available: number;
          serial_tracking: boolean;
          series: string;
          brand: string;
        }>(
          'SELECT available,serial_tracking,series,brand FROM catalogue_products WHERE id=$1 FOR UPDATE',
          [request.params.id],
        );
        if (!row.rowCount) return { kind: 'missing' };
        const previous = await client.query<{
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
        if (row.rows[0].serial_tracking && delta < 0) {
          const codes = request.body.serialCodes ?? [];
          if (codes.length !== -delta) return { kind: 'serials' };
          const units = await client.query<{ id: string }>(
            `SELECT id FROM inventory_units WHERE product_id=$1 AND state='available'
          AND serial_code=ANY($2::text[]) ORDER BY id FOR UPDATE`,
            [request.params.id, codes],
          );
          if (units.rows.length !== -delta) return { kind: 'stock' };
          await client.query(
            "UPDATE inventory_units SET state='quarantine' WHERE id=ANY($1::uuid[])",
            [units.rows.map((unit) => unit.id)],
          );
        }
        if (row.rows[0].serial_tracking && delta > 0) {
          if (!row.rows[0].series.trim()) return { kind: 'series' };
          const codes = await nextUnitCodes(client, row.rows[0].brand, row.rows[0].series, delta);
          for (const code of codes)
            await client.query(
              'INSERT INTO inventory_units(id,product_id,serial_code) VALUES ($1,$2,$3)',
              [randomUUID(), request.params.id, code],
            );
        }
        await client.query(
          'UPDATE catalogue_products SET available=$2,updated_at=now() WHERE id=$1',
          [request.params.id, available],
        );
        const movementId = randomUUID();
        await client.query(
          `INSERT INTO inventory_movements(id,product_id,delta,after_available,reason,source_key,actor_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [
            movementId,
            request.params.id,
            delta,
            available,
            reason.trim(),
            idempotencyKey,
            session.user.id,
          ],
        );
        await audit(client, request, 'inventory.adjusted', session.user.id, request.params.id, {
          beforeAvailable: row.rows[0].available,
          afterAvailable: available,
          delta,
          reason: reason.trim(),
          serialCodes: request.body.serialCodes ?? [],
        });
        return { kind: 'created', movementId, available };
      });
      if (result.kind === 'serials')
        return fail(reply, 400, 'SERIALS_REQUIRED', 'Scan the exact pieces to remove.');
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
