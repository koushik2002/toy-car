import type { Db } from '../db/d1.js';
import type { FastifyInstance } from '../http/framework.js';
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
    /** Quantity at the event asked about, when an event was given. */
    eventQuantity?: number;
    /** The open event holding stock of this model, if any (for "At event" messages). */
    atEvent: string | null;
  };
  unit: {
    id: string;
    code: string;
    serialCode: string;
    state: UnitState;
    soldAt: string | null;
    /** Invoice number for counter sales, order number for online sales. */
    soldOn: string | null;
    /** The event this unit is at, if it was taken to one. */
    eventId: string | null;
    eventName: string | null;
    /** This piece's own price, printed on its label. */
    stickerPricePaise: number | null;
    /** A boxed set: how many cars it holds and how many are still in it. */
    piecesTotal: number;
    piecesLeft: number;
  } | null;
};

/** Normalises a scanned or typed code the way catalogue_codes stores it. */
export const normaliseCode = (raw: string) => raw.trim().toUpperCase();

/** Resolves any scanned code (7-digit code, SKU or older serial) to its product or unit. */
export async function resolveCode(
  db: Pick<Db, 'query'>,
  raw: string,
  eventId?: string,
): Promise<ScannedCode | null> {
  const code = normaliseCode(raw);
  if (!code || code.length > 80) return null;
  const result = await db.query<Record<string, unknown>>(
    `SELECT c.unit_id,
        p.id,p.code,p.sku,p.name,p.brand,p.series,p.scale,p.price_paise,p.mrp_paise,p.available,
        p.published_at IS NOT NULL AS on_sale,p.serial_tracking,
        (SELECT url FROM catalogue_product_images i WHERE i.product_id=p.id ORDER BY slot LIMIT 1) AS image,
        u.code AS unit_code,u.serial_code,u.state,u.sold_at,u.event_id,ue.name AS event_name,
        u.sticker_price_paise,u.pieces_total,u.pieces_left,
        COALESCE(o.order_number,u.sale_reference) AS sold_on,
        (SELECT quantity FROM event_stock es WHERE es.product_id=p.id AND es.event_id=$2) AS event_quantity,
        (SELECT e.name FROM event_stock es JOIN events e ON e.id=es.event_id
          WHERE es.product_id=p.id AND es.quantity>0 AND e.status<>'closed' ORDER BY e.starts_on LIMIT 1) AS at_event
       FROM catalogue_codes c
       JOIN catalogue_products p ON p.id=c.product_id
       LEFT JOIN inventory_units u ON u.id=c.unit_id
       LEFT JOIN events ue ON ue.id=u.event_id
       LEFT JOIN commerce_orders o ON o.id=u.sale_reference
      WHERE c.code=$1`,
    [code, eventId ?? null],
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
      onSale: Boolean(row.on_sale),
      serialTracking: Boolean(row.serial_tracking),
      image: (row.image as string | null) ?? null,
      ...(eventId ? { eventQuantity: (row.event_quantity as number | null) ?? 0 } : {}),
      atEvent: (row.at_event as string | null) ?? null,
    },
    unit: row.unit_id
      ? {
          id: row.unit_id as string,
          code: row.unit_code as string,
          serialCode: row.serial_code as string,
          state: row.state as UnitState,
          // Stored as ISO-8601 UTC text, the same string the API returned before.
          soldAt: (row.sold_at as string | null) ?? null,
          soldOn: (row.sold_on as string | null) ?? null,
          eventId: (row.event_id as string | null) ?? null,
          eventName: (row.event_name as string | null) ?? null,
          stickerPricePaise: (row.sticker_price_paise as number | null) ?? null,
          piecesTotal: (row.pieces_total as number) ?? 1,
          piecesLeft: (row.pieces_left as number) ?? 1,
        }
      : null,
  };
}

export async function registerCodeRoutes(app: FastifyInstance, pool: Db, auth: IdentityConfig) {
  app.get<{ Params: { code: string }; Querystring: { event?: string } }>(
    '/api/codes/:code',
    {
      schema: {
        tags: ['Scanning'],
        params: {
          type: 'object',
          required: ['code'],
          properties: { code: { type: 'string', minLength: 1, maxLength: 80 } },
        },
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { event: { type: 'string', format: 'uuid' } },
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
      const found = await resolveCode(pool, request.params.code, request.query.event);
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
