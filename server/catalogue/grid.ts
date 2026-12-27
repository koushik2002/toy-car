import { randomUUID } from 'node:crypto';
import {
  assertChanges,
  assertThat,
  BusinessRuleError,
  DatabaseError,
  nowIso,
  type Db,
  type Statement,
} from '../db/d1.js';
import type { FastifyInstance, FastifyReply } from '../http/framework.js';
import type { IdentityConfig } from '../identity/routes.js';
import { requireIdentityRole } from '../identity/routes.js';
import { auditStatement } from './admin.js';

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

async function loadRow(db: Db, id: string) {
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
  pool: Db,
  auth: IdentityConfig,
) {
  const managers = ['admin', 'super_admin'] as const;

  app.get(
    '/api/admin/categories',
    { schema: { tags: ['Admin catalogue'] } },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, [...managers]))) return reply;
      const rows = await pool.query<{ id: string; name: string; products: number }>(
        `SELECT c.id,c.name,count(p.id) AS products FROM catalogue_categories c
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
         ON CONFLICT DO NOTHING RETURNING id,name`,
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
          `(p.name LIKE $${n} ESCAPE '\\' OR p.sku LIKE $${n} ESCAPE '\\' OR p.code LIKE $${n} ESCAPE '\\' OR p.brand LIKE $${n} ESCAPE '\\' OR p.series LIKE $${n} ESCAPE '\\')`,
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
        `SELECT count(*) AS n FROM catalogue_products p ${predicate}`,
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
      // Each row saves on its own atomic batch: one bad or stale row is reported, the rest are
      // kept. A row's change and its audit entries commit together, and only if the row still
      // has the version the person edited.
      for (const entry of request.body.rows)
        results.push(await saveRow(entry, request.body.batchId, session.user.id, request.id));
      return {
        saved: results.filter((result) => result.status === 'ok').length,
        results,
      };
    },
  );

  async function saveRow(
    entry: { id: string; version: number; changes: Record<string, unknown> },
    batchId: string,
    userId: string,
    requestId: string,
  ): Promise<RowResult> {
    const errors: Record<string, string> = {};
    for (const [field, value] of Object.entries(entry.changes)) {
      const rule = editable[field];
      if (!rule) errors[field] = 'This column cannot be edited here.';
      else {
        const problem = rule.check(value);
        if (problem) errors[field] = problem;
      }
    }
    if (Object.keys(errors).length) return { id: entry.id, status: 'invalid', errors };
    const current = await pool.query<Record<string, unknown>>(
      'SELECT * FROM catalogue_products WHERE id=$1',
      [entry.id],
    );
    if (!current.rowCount || current.rows[0].version !== entry.version)
      return { id: entry.id, status: 'conflict', row: await loadRow(pool, entry.id) };
    const before = current.rows[0];
    // Text is trimmed; an emptied offer cell means "no offer".
    const changes = Object.entries(entry.changes).map(([field, value]) => {
      const cleaned = typeof value === 'string' ? value.trim() : value;
      return [field, field === 'offer' && cleaned === '' ? null : cleaned];
    }) as [string, unknown][];
    const merged = Object.fromEntries(changes);
    const price = (merged.pricePaise ?? before.price_paise) as number;
    const mrp = (merged.mrpPaise ?? before.mrp_paise) as number;
    const priceError = {
      [merged.mrpPaise !== undefined ? 'mrpPaise' : 'pricePaise']:
        'MRP cannot be lower than the selling price.',
    };
    if (mrp < price) return { id: entry.id, status: 'invalid', errors: priceError };
    const categoryError = { categoryId: 'That category no longer exists.' };
    if (merged.categoryId) {
      const category = await pool.query('SELECT 1 FROM catalogue_categories WHERE id=$1', [
        merged.categoryId,
      ]);
      if (!category.rowCount) return { id: entry.id, status: 'invalid', errors: categoryError };
    }
    const real = changes.filter(([field, value]) => before[editable[field].column] !== value);
    if (real.length) {
      const statements: Statement[] = [];
      // The category is checked again inside the batch, in case it was deleted meanwhile.
      if (merged.categoryId)
        statements.push(
          assertThat(
            'EXISTS (SELECT 1 FROM catalogue_categories WHERE id=$1)',
            [merged.categoryId],
            'CATEGORY_MISSING',
          ),
        );
      statements.push(
        {
          sql: `UPDATE catalogue_products SET ${real
            .map(([field], index) => `${editable[field].column}=$${index + 4}`)
            .join(',')},version=version+1,updated_at=$3${
            real.some(([field]) => field === 'name') ? ',requires_review=0' : ''
          } WHERE id=$1 AND version=$2`,
          params: [entry.id, entry.version, nowIso(), ...real.map(([, value]) => value)],
        },
        assertChanges(1, 'STALE_VERSION'),
        ...real.map(([field, value]) =>
          auditStatement({ id: requestId }, 'product.cell_updated', userId, entry.id, {
            batchId,
            field,
            before: before[editable[field].column],
            after: value,
          }),
        ),
      );
      try {
        await pool.batch(statements);
      } catch (error) {
        // Another person saved this row first: report it like a stale version, with their row.
        if (error instanceof BusinessRuleError && error.rule === 'STALE_VERSION')
          return { id: entry.id, status: 'conflict', row: await loadRow(pool, entry.id) };
        if (error instanceof BusinessRuleError && error.rule === 'CATEGORY_MISSING')
          return { id: entry.id, status: 'invalid', errors: categoryError };
        // The website price follows the lowest sticker price, so a price can move under an edit;
        // the database's MRP ≥ price rule then refuses the row instead of saving a bad pair.
        if (error instanceof DatabaseError && error.code === '23514')
          return { id: entry.id, status: 'invalid', errors: priceError };
        throw error;
      }
    }
    return { id: entry.id, status: 'ok', row: (await loadRow(pool, entry.id))! };
  }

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
      // Read → decide → one batch that applies only if the model still has the version the
      // person saw and nobody else took the new SKU in the meantime.
      const current = await pool.query<{ sku: string; version: number }>(
        'SELECT sku,version FROM catalogue_products WHERE id=$1',
        [request.params.id],
      );
      if (!current.rowCount) return fail(reply, 404, 'PRODUCT_NOT_FOUND', 'Product not found.');
      const versionConflict = () =>
        fail(
          reply,
          409,
          'VERSION_CONFLICT',
          'Someone else changed this model. Reload it and try again.',
        );
      const skuConflict = () =>
        fail(reply, 409, 'SKU_CONFLICT', `${sku} already belongs to another model or unit.`);
      if (current.rows[0].version !== request.body.version) return versionConflict();
      if (current.rows[0].sku === sku) return { row: await loadRow(pool, request.params.id) };
      const taken = await pool.query<{ product_id: string }>(
        'SELECT product_id FROM catalogue_codes WHERE code=$1',
        [sku],
      );
      if (taken.rowCount && taken.rows[0].product_id !== request.params.id) return skuConflict();
      try {
        await pool.batch([
          assertThat(
            'NOT EXISTS (SELECT 1 FROM catalogue_codes WHERE code=$1 AND product_id<>$2)',
            [sku, request.params.id],
            'SKU_CONFLICT',
          ),
          {
            sql: 'UPDATE catalogue_products SET sku=$2,version=version+1,updated_at=$4 WHERE id=$1 AND version=$3',
            params: [request.params.id, sku, request.body.version, nowIso()],
          },
          assertChanges(1, 'STALE_VERSION'),
          // The old SKU stays in catalogue_codes, so labels already printed with it still scan.
          {
            sql: `INSERT INTO catalogue_codes(code,product_id,kind) VALUES($1,$2,'sku') ON CONFLICT (code) DO NOTHING`,
            params: [sku, request.params.id],
          },
          auditStatement(request, 'product.sku_changed', session.user.id, request.params.id, {
            before: current.rows[0].sku,
            after: sku,
          }),
        ]);
      } catch (error) {
        if (error instanceof BusinessRuleError && error.rule === 'STALE_VERSION')
          return versionConflict();
        if (error instanceof BusinessRuleError && error.rule === 'SKU_CONFLICT')
          return skuConflict();
        if (error instanceof DatabaseError && error.code === '23505')
          return fail(reply, 409, 'SKU_CONFLICT', `${sku} already belongs to another model.`);
        throw error;
      }
      return { row: await loadRow(pool, request.params.id) };
    },
  );
}
