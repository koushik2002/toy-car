import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import type { IdentityConfig } from '../identity/routes.js';
import { requireIdentityRole } from '../identity/routes.js';

export type UnitState = 'available' | 'reserved' | 'sold' | 'quarantine';

export type ScannedCode = {
  code: string;
  match: 'product' | 'unit';
  product: {
    id: string;
    code: string;
    sku: string;
    name: string;
    brand: string;
    series: string;
    scale: string;
    pricePaise: number;
    mrpPaise: number;
    available: number;
    onSale: boolean;
    serialTracking: boolean;
    image: string | null;
  };
  unit: {
    id: string;
    code: string;
    serialCode: string;
    state: UnitState;
    soldAt: string | null;
    /** Invoice number for counter sales, order number for online sales. */
    soldOn: string | null;
  } | null;
};

/** Normalises a scanned or typed code the way catalogue_codes stores it. */
export const normaliseCode = (raw: string) => raw.trim().toUpperCase();

/** Resolves any scanned code (7-digit code, SKU or older serial) to its product or unit. */
export async function resolveCode(db: Pool | PoolClient, raw: string): Promise<ScannedCode | null> {
  const code = normaliseCode(raw);
  if (!code || code.length > 80) return null;
  const result = await db.query<Record<string, unknown>>(
    `SELECT c.unit_id,
        p.id,p.code,p.sku,p.name,p.brand,p.series,p.scale,p.price_paise,p.mrp_paise,p.available,
        p.published_at IS NOT NULL AS on_sale,p.serial_tracking,
        (SELECT url FROM catalogue_product_images i WHERE i.product_id=p.id ORDER BY slot LIMIT 1) AS image,
        u.code AS unit_code,u.serial_code,u.state,u.sold_at,
        COALESCE(o.order_number,u.sale_reference) AS sold_on
       FROM catalogue_codes c
       JOIN catalogue_products p ON p.id=c.product_id
       LEFT JOIN inventory_units u ON u.id=c.unit_id
       LEFT JOIN commerce_orders o ON o.id::text=u.sale_reference
      WHERE c.code=$1`,
    [code],
  );
  if (!result.rowCount) return null;
  const row = result.rows[0];
  return {
    code,
    match: row.unit_id ? 'unit' : 'product',
    product: {
      id: row.id as string,
      code: row.code as string,
      sku: row.sku as string,
      name: row.name as string,
      brand: row.brand as string,
      series: row.series as string,
      scale: row.scale as string,
      pricePaise: row.price_paise as number,
      mrpPaise: row.mrp_paise as number,
      available: row.available as number,
      onSale: row.on_sale as boolean,
      serialTracking: row.serial_tracking as boolean,
      image: (row.image as string | null) ?? null,
    },
    unit: row.unit_id
      ? {
          id: row.unit_id as string,
          code: row.unit_code as string,
          serialCode: row.serial_code as string,
          state: row.state as UnitState,
          soldAt: (row.sold_at as Date | null)?.toISOString() ?? null,
          soldOn: (row.sold_on as string | null) ?? null,
        }
      : null,
  };
}

export async function registerCodeRoutes(app: FastifyInstance, pool: Pool, auth: IdentityConfig) {
  app.get<{ Params: { code: string } }>(
    '/api/codes/:code',
    {
      schema: {
        tags: ['Scanning'],
        params: {
          type: 'object',
          required: ['code'],
          properties: { code: { type: 'string', minLength: 1, maxLength: 80 } },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [
        'seller',
        'staff',
        'admin',
        'super_admin',
      ]);
      if (!session) return reply;
      // An unknown code is an ordinary answer at a counter, not an error.
      const found = await resolveCode(pool, request.params.code);
      return reply
        .header('Cache-Control', 'no-store')
        .send(
          found
            ? { found: true, ...found }
            : { found: false, code: normaliseCode(request.params.code) },
        );
    },
  );
}
