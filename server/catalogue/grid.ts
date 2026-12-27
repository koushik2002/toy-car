import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import type { IdentityConfig } from '../identity/routes.js';
import { requireIdentityRole } from '../identity/routes.js';
import { audit } from './admin.js';

function fail(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: { code, message }, requestId: reply.request.id });
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Check = (value: unknown) => string | null;
const text =
  (min: number, max: number, label: string): Check =>
  (value) =>
    typeof value === 'string' && value.trim().length >= min && value.trim().length <= max
      ? null
      : min
        ? `${label} needs ${min}–${max} characters.`
        : `${label} can have at most ${max} characters.`;
const whole =
  (min: number, max: number, label: string, nullable = false): Check =>
  (value) =>
    (nullable && value === null) ||
    (Number.isInteger(value) && (value as number) >= min && (value as number) <= max)
      ? null
      : `${label} must be a whole number from ${min} to ${max}.`;

/**
 * Cells the grid may change directly. Stock is deliberately absent: quantities change only
 * through an adjustment with a reason, so the movement log stays complete. Codes, brand and
 * series are also absent (codes never change; brand/series are fixed once a code exists).
 */
const editable: Record<string, { column: string; check: Check }> = {
  name: { column: 'name', check: text(1, 200, 'Name') },
  categoryId: {
    column: 'category_id',
    check: (value) =>
      value === null || (typeof value === 'string' && uuidPattern.test(value))
        ? null
        : 'Choose a category from the list.',
  },
  manufactureYear: { column: 'manufacture_year', check: whole(1886, 2100, 'Year', true) },
  scale: { column: 'scale', check: text(0, 50, 'Scale') },
  condition: { column: 'condition', check: text(1, 50, 'Condition') },
  pricePaise: { column: 'price_paise', check: whole(0, 10_000_000, 'Selling price') },
  mrpPaise: { column: 'mrp_paise', check: whole(0, 10_000_000, 'MRP') },
  lowStockThreshold: {
    column: 'low_stock_threshold',
    check: whole(0, 10_000, 'Low-stock alert'),
  },
  rare: {
    column: 'rare',
    check: (value) => (typeof value === 'boolean' ? null : 'Rare must be yes or no.'),
  },
  offer: {
    column: 'offer',
    check: (value) =>
      value === null || (typeof value === 'string' && value.length <= 100)
        ? null
        : 'Offer can have at most 100 characters.',
  },
};

const sortable: Record<string, string> = {
  code: 'p.code',
  sku: 'p.sku',
  name: 'p.name',
  brand: 'p.brand',
  series: 'p.series',
  category: 'c.name',
  scale: 'p.scale',
  condition: 'p.condition',
  pricePaise: 'p.price_paise',
  mrpPaise: 'p.mrp_paise',
  available: 'p.available',
  lowStockThreshold: 'p.low_stock_threshold',
  updatedAt: 'p.updated_at',
};

type GridQuery = {
  q?: string;
  brand?: string;
  categoryId?: string;
  status?: 'live' | 'draft';
  lowStock?: boolean;
  sort?: string;
  dir?: 'asc' | 'desc';
  offset?: number;
  limit?: number;
};

export function gridRow(row: Record<string, unknown>) {
  return {
    id: row.id,
    version: row.version,
    code: row.code,
    sku: row.sku,
    name: row.name,
    brand: row.brand,
    series: row.series,
    categoryId: row.category_id,
    category: row.category_name ?? null,
    manufactureYear: row.manufacture_year,
    scale: row.scale,
    condition: row.condition,
    pricePaise: row.price_paise,
    mrpPaise: row.mrp_paise,
    available: row.available,
    lowStockThreshold: row.low_stock_threshold,
    rare: row.rare,
    offer: row.offer,
    avgCostPaise: row.avg_cost_paise ?? null,
    published: row.published_at !== null,
    serialTracking: row.serial_tracking,
    requiresReview: row.requires_review,
    image: row.image ?? null,
    updatedAt: row.updated_at,
  };
}
const gridColumns = `p.id,p.version,p.code,p.sku,p.name,p.brand,p.series,p.category_id,c.name AS category_name,
  p.manufacture_year,p.scale,p.condition,p.price_paise,p.mrp_paise,p.available,p.low_stock_threshold,
  p.rare,p.offer,p.published_at,p.serial_tracking,p.requires_review,p.updated_at,p.avg_cost_paise,
  (SELECT url FROM catalogue_product_images i WHERE i.product_id=p.id ORDER BY slot LIMIT 1) AS image`;

async function loadRow(db: Pool | PoolClient, id: string) {
  const result = await db.query<Record<string, unknown>>(
    `SELECT ${gridColumns} FROM catalogue_products p
       LEFT JOIN catalogue_categories c ON c.id=p.category_id WHERE p.id=$1`,
    [id],
  );
  return result.rowCount ? gridRow(result.rows[0]) : null;
}

type RowResult =
  | { id: string; status: 'ok'; row: ReturnType<typeof gridRow> }
  | { id: string; status: 'conflict'; row: ReturnType<typeof gridRow> | null }
  | { id: string; status: 'invalid'; errors: Record<string, string> };

export async function registerCatalogueGridRoutes(
  app: FastifyInstance,
  pool: Pool,
  auth: IdentityConfig,
) {
  const managers = ['admin', 'super_admin'] as const;

  app.get(
    '/api/admin/categories',
    { schema: { tags: ['Admin catalogue'] } },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, [...managers]))) return reply;
      const rows = await pool.query<{ id: string; name: string; products: number }>(
        `SELECT c.id,c.name,count(p.id)::int AS products FROM catalogue_categories c
         LEFT JOIN catalogue_products p ON p.category_id=c.id GROUP BY c.id ORDER BY c.name_key`,
      );
      return { items: rows.rows };
    },
  );

  app.post<{ Body: { name: string } }>(
    '/api/admin/categories',
    {
      schema: {
        tags: ['Admin catalogue'],
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['name'],
          properties: { name: { type: 'string', minLength: 1, maxLength: 80 } },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...managers]);
      if (!session) return reply;
      const name = request.body.name.trim();
      if (!name) return fail(reply, 400, 'CATEGORY_NAME_REQUIRED', 'Give the category a name.');
      const created = await pool.query<{ id: string; name: string }>(
        `INSERT INTO catalogue_categories(id,name,created_by) VALUES($1,$2,$3)
         ON CONFLICT (name_key) DO NOTHING RETURNING id,name`,
        [randomUUID(), name, session.user.id],
      );
      if (!created.rowCount)
        return fail(reply, 409, 'CATEGORY_EXISTS', `A category called “${name}” already exists.`);
      return reply.code(201).send({ category: created.rows[0] });
    },
  );

  app.get<{ Querystring: GridQuery }>(
    '/api/admin/catalogue-grid',
    {
      schema: {
        tags: ['Admin catalogue'],
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            q: { type: 'string', maxLength: 200 },
            brand: { type: 'string', maxLength: 100 },
            categoryId: { type: 'string', maxLength: 36 },
            status: { type: 'string', enum: ['live', 'draft'] },
            lowStock: { type: 'boolean' },
            sort: { type: 'string', enum: Object.keys(sortable) },
            dir: { type: 'string', enum: ['asc', 'desc'] },
            offset: { type: 'integer', minimum: 0, maximum: 100000 },
            limit: { type: 'integer', minimum: 1, maximum: 5000 },
          },
        },
      },
    },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, [...managers]))) return reply;
      const query = request.query;
      const values: unknown[] = [];
      const where: string[] = [];
      if (query.q?.trim()) {
        values.push(`%${query.q.trim().replace(/[\\%_]/g, '\\$&')}%`);
        const n = values.length;
        where.push(
          `(p.name ILIKE $${n} ESCAPE '\\' OR p.sku ILIKE $${n} ESCAPE '\\' OR p.code ILIKE $${n} ESCAPE '\\' OR p.brand ILIKE $${n} ESCAPE '\\' OR p.series ILIKE $${n} ESCAPE '\\')`,
        );
      }
      if (query.brand) {
        values.push(query.brand);
        where.push(`p.brand=$${values.length}`);
      }
      if (query.categoryId === 'none') where.push('p.category_id IS NULL');
      else if (query.categoryId && uuidPattern.test(query.categoryId)) {
        values.push(query.categoryId);
        where.push(`p.category_id=$${values.length}`);
      }
      if (query.status === 'live') where.push('p.published_at IS NOT NULL');
      if (query.status === 'draft') where.push('p.published_at IS NULL');
      if (query.lowStock) where.push('p.available<=p.low_stock_threshold');
      const predicate = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const order = `${sortable[query.sort ?? 'updatedAt']} ${query.dir === 'asc' ? 'ASC' : 'DESC'} NULLS LAST, p.id`;
      const limit = query.limit ?? 200;
      const total = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM catalogue_products p ${predicate}`,
        values,
      );
      const rows = await pool.query<Record<string, unknown>>(
        `SELECT ${gridColumns} FROM catalogue_products p
           LEFT JOIN catalogue_categories c ON c.id=p.category_id
           ${predicate} ORDER BY ${order} LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
        [...values, limit, query.offset ?? 0],
      );
      const brands = await pool.query<{ brand: string }>(
        'SELECT DISTINCT brand FROM catalogue_products ORDER BY brand LIMIT 500',
      );
      return reply.header('Cache-Control', 'no-store').send({
        rows: rows.rows.map(gridRow),
        total: total.rows[0].n,
        brands: brands.rows.map((row) => row.brand),
      });
    },
  );

  app.patch<{
    Body: {
      batchId: string;
      rows: { id: string; version: number; changes: Record<string, unknown> }[];
    };
  }>(
    '/api/admin/catalogue-grid',
    {
      bodyLimit: 1024 * 1024,
      schema: {
        tags: ['Admin catalogue'],
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['batchId', 'rows'],
          properties: {
            batchId: { type: 'string', format: 'uuid' },
            rows: {
              type: 'array',
              minItems: 1,
              maxItems: 500,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['id', 'version', 'changes'],
                properties: {
                  id: { type: 'string', format: 'uuid' },
                  version: { type: 'integer', minimum: 1 },
                  changes: { type: 'object', minProperties: 1, maxProperties: 20 },
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...managers]);
      if (!session) return reply;
      const results: RowResult[] = [];
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        // Each row saves on its own: one bad or stale row is reported, the rest are kept.
        for (const entry of request.body.rows) {
          const errors: Record<string, string> = {};
          for (const [field, value] of Object.entries(entry.changes)) {
            const rule = editable[field];
            if (!rule) errors[field] = 'This column cannot be edited here.';
            else {
              const problem = rule.check(value);
              if (problem) errors[field] = problem;
            }
          }
          if (Object.keys(errors).length) {
            results.push({ id: entry.id, status: 'invalid', errors });
            continue;
          }
          await client.query('SAVEPOINT grid_row');
          try {
            const current = await client.query<Record<string, unknown>>(
              'SELECT * FROM catalogue_products WHERE id=$1 FOR UPDATE',
              [entry.id],
            );
            if (!current.rowCount || current.rows[0].version !== entry.version) {
              await client.query('RELEASE SAVEPOINT grid_row');
              results.push({
                id: entry.id,
                status: 'conflict',
                row: await loadRow(client, entry.id),
              });
              continue;
            }
            const before = current.rows[0];
            // Text is trimmed; an emptied offer cell means "no offer".
            const changes = Object.entries(entry.changes).map(([field, value]) => {
              const cleaned = typeof value === 'string' ? value.trim() : value;
              return [field, field === 'offer' && cleaned === '' ? null : cleaned];
            }) as [string, unknown][];
            const merged = Object.fromEntries(changes);
            const price = (merged.pricePaise ?? before.price_paise) as number;
            const mrp = (merged.mrpPaise ?? before.mrp_paise) as number;
            if (mrp < price) {
              await client.query('ROLLBACK TO SAVEPOINT grid_row');
              results.push({
                id: entry.id,
                status: 'invalid',
                errors: {
                  [merged.mrpPaise !== undefined ? 'mrpPaise' : 'pricePaise']:
                    'MRP cannot be lower than the selling price.',
                },
              });
              continue;
            }
            if (merged.categoryId) {
              const category = await client.query(
                'SELECT 1 FROM catalogue_categories WHERE id=$1',
                [merged.categoryId],
              );
              if (!category.rowCount) {
                await client.query('ROLLBACK TO SAVEPOINT grid_row');
                results.push({
                  id: entry.id,
                  status: 'invalid',
                  errors: { categoryId: 'That category no longer exists.' },
                });
                continue;
              }
            }
            const real = changes.filter(
              ([field, value]) => before[editable[field].column] !== value,
            );
            if (real.length) {
              await client.query(
                `UPDATE catalogue_products SET ${real
                  .map(([field], index) => `${editable[field].column}=$${index + 2}`)
                  .join(',')},version=version+1,updated_at=now()${
                  real.some(([field]) => field === 'name') ? ',requires_review=false' : ''
                } WHERE id=$1`,
                [entry.id, ...real.map(([, value]) => value)],
              );
              for (const [field, value] of real)
                await audit(client, request, 'product.cell_updated', session.user.id, entry.id, {
                  batchId: request.body.batchId,
                  field,
                  before: before[editable[field].column],
                  after: value,
                });
            }
            await client.query('RELEASE SAVEPOINT grid_row');
            results.push({ id: entry.id, status: 'ok', row: (await loadRow(client, entry.id))! });
          } catch (error) {
            await client.query('ROLLBACK TO SAVEPOINT grid_row');
            throw error;
          }
        }
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
      return {
        saved: results.filter((result) => result.status === 'ok').length,
        results,
      };
    },
  );

  app.post<{ Params: { id: string }; Body: { sku: string; version: number } }>(
    '/api/admin/products/:id/sku',
    {
      schema: {
        tags: ['Admin catalogue'],
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', format: 'uuid' } },
        },
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['sku', 'version'],
          properties: {
            sku: { type: 'string', minLength: 3, maxLength: 80, pattern: '^[A-Za-z0-9._-]+$' },
            version: { type: 'integer', minimum: 1 },
          },
        },
      },
    },
    async (request, reply) => {
      // Changing a SKU affects printed labels and reports, so only the super admin may do it.
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const sku = request.body.sku.toUpperCase();
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const current = await client.query<{ sku: string; version: number }>(
          'SELECT sku,version FROM catalogue_products WHERE id=$1 FOR UPDATE',
          [request.params.id],
        );
        if (!current.rowCount) {
          await client.query('ROLLBACK');
          return fail(reply, 404, 'PRODUCT_NOT_FOUND', 'Product not found.');
        }
        if (current.rows[0].version !== request.body.version) {
          await client.query('ROLLBACK');
          return fail(
            reply,
            409,
            'VERSION_CONFLICT',
            'Someone else changed this model. Reload it and try again.',
          );
        }
        if (current.rows[0].sku === sku) {
          await client.query('ROLLBACK');
          return { row: await loadRow(pool, request.params.id) };
        }
        const taken = await client.query<{ product_id: string }>(
          'SELECT product_id FROM catalogue_codes WHERE code=$1',
          [sku],
        );
        if (taken.rowCount && taken.rows[0].product_id !== request.params.id) {
          await client.query('ROLLBACK');
          return fail(
            reply,
            409,
            'SKU_CONFLICT',
            `${sku} already belongs to another model or unit.`,
          );
        }
        await client.query(
          'UPDATE catalogue_products SET sku=$2,version=version+1,updated_at=now() WHERE id=$1',
          [request.params.id, sku],
        );
        // The old SKU stays in catalogue_codes, so labels already printed with it still scan.
        await client.query(
          `INSERT INTO catalogue_codes(code,product_id,kind) VALUES($1,$2,'sku') ON CONFLICT (code) DO NOTHING`,
          [sku, request.params.id],
        );
        await audit(client, request, 'product.sku_changed', session.user.id, request.params.id, {
          before: current.rows[0].sku,
          after: sku,
        });
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        if ((error as { code?: string }).code === '23505')
          return fail(reply, 409, 'SKU_CONFLICT', `${sku} already belongs to another model.`);
        throw error;
      } finally {
        client.release();
      }
      return { row: await loadRow(pool, request.params.id) };
    },
  );
}
