import { registerColumns, type Db } from '../db/d1.js';
import type { FastifyInstance } from '../http/framework.js';

// The computed `images` column of productColumns is JSON text; the D1 adapter parses it back.
registerColumns('json', ['images']);

const querySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    q: { type: 'string', maxLength: 100 },
    brand: { type: 'string', maxLength: 100 },
    series: { type: 'string', maxLength: 100 },
    scale: { type: 'string', maxLength: 50 },
    condition: { type: 'string', maxLength: 50 },
    year: { type: 'integer', minimum: 1886, maximum: 2100 },
    minPrice: { type: 'integer', minimum: 0 },
    maxPrice: { type: 'integer', minimum: 0 },
    inStock: { type: 'boolean' },
    rare: { type: 'boolean' },
    offer: { type: 'string', maxLength: 100 },
    sort: { type: 'string', enum: ['newest', 'price-asc', 'price-desc', 'popular'] },
    cursor: { type: 'string', maxLength: 32, pattern: '^[0-9]+$' },
    limit: { type: 'integer', minimum: 1, maximum: 48 },
  },
} as const;

interface Filters {
  q?: string;
  brand?: string;
  series?: string;
  scale?: string;
  condition?: string;
  year?: number;
  minPrice?: number;
  maxPrice?: number;
  inStock?: boolean;
  rare?: boolean;
  offer?: string;
  sort?: 'newest' | 'price-asc' | 'price-desc' | 'popular';
  cursor?: string;
  limit?: number;
}

type Row = Record<string, unknown>;

export function product(row: Row) {
  return {
    id: row.id,
    sku: row.sku,
    code: row.code,
    name: row.name,
    brand: row.brand,
    series: row.series,
    manufactureYear: row.manufacture_year,
    scale: row.scale,
    condition: row.condition,
    pricePaise: row.price_paise,
    mrpPaise: row.mrp_paise,
    available: row.available,
    lowStockThreshold: row.low_stock_threshold,
    rare: row.rare,
    description: row.description,
    offer: row.offer,
    variantGroup: row.variant_group,
    variantLabel: row.variant_label,
    requiresReview: row.requires_review ?? false,
    images: (typeof row.images === 'string' ? JSON.parse(row.images) : row.images) || [],
    // Shown to shoppers as "At event" while the website has none left.
    atEvent: row.at_event ?? null,
    createdAt: row.created_at,
  };
}

export const productColumns = `p.*, (SELECT json_group_array(json_object('slot',i.slot,'url',i.url,'alt',i.alt) ORDER BY i.slot)
  FROM catalogue_product_images i WHERE i.product_id=p.id) AS images,
  (SELECT e.name FROM event_stock es JOIN events e ON e.id=es.event_id
    WHERE es.product_id=p.id AND es.quantity>0 AND e.status<>'closed' ORDER BY e.starts_on LIMIT 1) AS at_event`;

export async function registerCatalogueRoutes(app: FastifyInstance, pool: Db) {
  app.get<{ Querystring: Filters }>(
    '/api/products',
    { schema: { tags: ['Catalogue'], querystring: querySchema } },
    async (request, reply) => {
      const f = request.query;
      if (f.minPrice !== undefined && f.maxPrice !== undefined && f.minPrice > f.maxPrice) {
        return reply.code(400).send({
          error: {
            code: 'INVALID_PRICE_RANGE',
            message: 'Minimum price cannot exceed maximum price.',
          },
          requestId: request.id,
        });
      }
      const values: unknown[] = [];
      const where = ['p.published_at IS NOT NULL'];
      const add = (field: string, value: unknown, operator = '=') => {
        values.push(value);
        where.push(`${field} ${operator} $${values.length}`);
      };
      if (f.q?.trim()) {
        values.push(`%${f.q.trim().replace(/[\\%_]/g, '\\$&')}%`);
        where.push(
          `(p.name LIKE $${values.length} ESCAPE '\\' OR p.brand LIKE $${values.length} ESCAPE '\\' OR p.series LIKE $${values.length} ESCAPE '\\' OR p.sku LIKE $${values.length} ESCAPE '\\')`,
        );
      }
      if (f.brand) add('p.brand', f.brand);
      if (f.series) add('p.series', f.series);
      if (f.scale) add('p.scale', f.scale);
      if (f.condition) add('p.condition', f.condition);
      if (f.year !== undefined) add('p.manufacture_year', f.year);
      if (f.minPrice !== undefined) add('p.price_paise', f.minPrice, '>=');
      if (f.maxPrice !== undefined) add('p.price_paise', f.maxPrice, '<=');
      if (f.inStock) where.push('p.available > 0');
      if (f.rare) where.push('p.rare = 1');
      if (f.offer) add('p.offer', f.offer);
      const predicate = where.join(' AND ');
      const count = await pool.query<{ total: number }>(
        `SELECT count(*) AS total FROM catalogue_products p WHERE ${predicate}`,
        values,
      );
      const total = Number(count.rows[0].total);
      const limit = f.limit ?? 24;
      const offset = Number(f.cursor ?? '0');
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100000) {
        return reply.code(400).send({
          error: { code: 'INVALID_CURSOR', message: 'This page could not be found.' },
          requestId: request.id,
        });
      }
      const order = {
        newest: 'p.created_at DESC, p.id DESC',
        'price-asc': 'p.price_paise ASC, p.id ASC',
        'price-desc': 'p.price_paise DESC, p.id DESC',
        popular: 'p.popularity_score DESC, p.id DESC',
      }[f.sort ?? 'newest'];
      const rows = await pool.query<Row>(
        `SELECT ${productColumns} FROM catalogue_products p WHERE ${predicate} ORDER BY ${order} LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
        [...values, limit, offset],
      );
      // Each facet is a JSON array of the distinct values (SQLite has no ARRAY()).
      const distinct = (column: string, extra = '', direction = 'ASC') =>
        `(SELECT json_group_array(${column}) FROM (SELECT DISTINCT ${column} FROM catalogue_products
           WHERE published_at IS NOT NULL${extra} ORDER BY ${column} ${direction}))`;
      const facetRow = (
        await pool.query<Record<string, string>>(`SELECT
      ${distinct('brand')} AS brands,
      ${distinct('series', " AND series <> ''")} AS series,
      ${distinct('scale', " AND scale <> ''")} AS scales,
      ${distinct('condition')} AS conditions,
      ${distinct('manufacture_year', ' AND manufacture_year IS NOT NULL', 'DESC')} AS years,
      ${distinct('offer', ' AND offer IS NOT NULL')} AS offers`)
      ).rows[0];
      const facets = {
        brands: JSON.parse(facetRow.brands) as string[],
        series: JSON.parse(facetRow.series) as string[],
        scales: JSON.parse(facetRow.scales) as string[],
        conditions: JSON.parse(facetRow.conditions) as string[],
        years: JSON.parse(facetRow.years) as number[],
        offers: JSON.parse(facetRow.offers) as string[],
      };
      reply.header('Cache-Control', 'private, no-store');
      return {
        items: rows.rows.map(product),
        nextCursor: offset + limit < total ? String(offset + limit) : null,
        total,
        facets,
      };
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/products/:id',
    {
      schema: {
        tags: ['Catalogue'],
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', format: 'uuid' } },
        },
      },
    },
    async (request, reply) => {
      const result = await pool.query<Row>(
        `SELECT ${productColumns} FROM catalogue_products p WHERE p.id=$1 AND p.published_at IS NOT NULL`,
        [request.params.id],
      );
      if (!result.rowCount)
        return reply.code(404).send({
          error: { code: 'PRODUCT_NOT_FOUND', message: 'We could not find this model.' },
          requestId: request.id,
        });
      reply.header('Cache-Control', 'private, no-store');
      const current = result.rows[0];
      const variants = current.variant_group
        ? await pool.query<Row>(
            `SELECT ${productColumns} FROM catalogue_products p
              WHERE p.variant_group=$1 AND p.published_at IS NOT NULL
              ORDER BY p.variant_label,p.price_paise,p.id`,
            [current.variant_group],
          )
        : null;
      return {
        product: product(current),
        variants: variants ? variants.rows.map(product) : [],
      };
    },
  );
}
