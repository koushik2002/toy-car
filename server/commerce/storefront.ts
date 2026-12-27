import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from '../http/framework.js';
import {
  assertChanges,
  assertThat,
  BusinessRuleError,
  nowIso,
  sql,
  type Db,
  type Statement,
} from '../db/d1.js';
import { hashPassword, verifyPassword } from '../identity/passwords.js';
import type { IdentityConfig } from '../identity/routes.js';
import { requireIdentityRole } from '../identity/routes.js';
import { product, productColumns } from '../catalogue/routes.js';
import { CheckoutFailure, priceCheckout } from './checkout.js';

const idParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', format: 'uuid' } },
};
const addressBody = {
  type: 'object',
  additionalProperties: false,
  required: ['recipientName', 'phone', 'line1', 'city', 'state', 'postalCode'],
  properties: {
    recipientName: { type: 'string', minLength: 2, maxLength: 120 },
    phone: { type: 'string', pattern: '^\\+?[1-9][0-9]{7,14}$' },
    line1: { type: 'string', minLength: 3, maxLength: 200 },
    line2: { type: 'string', maxLength: 200 },
    city: { type: 'string', minLength: 2, maxLength: 100 },
    state: { type: 'string', minLength: 2, maxLength: 100 },
    postalCode: { type: 'string', pattern: '^[1-9][0-9]{5}$' },
    isDefault: { type: 'boolean' },
  },
};
type AddressBody = {
  recipientName: string;
  phone: string;
  line1: string;
  line2?: string;
  city: string;
  state: string;
  postalCode: string;
  isDefault?: boolean;
};

function fail(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: { code, message }, requestId: reply.request.id });
}

function exposeAddress(row: Record<string, unknown>) {
  return {
    id: row.id,
    recipientName: row.recipient_name,
    phone: row.phone,
    line1: row.line1,
    line2: row.line2,
    city: row.city,
    state: row.state,
    postalCode: row.postal_code,
    isDefault: row.is_default,
  };
}

export async function registerStorefrontRoutes(
  app: FastifyInstance,
  pool: Db,
  auth: IdentityConfig,
) {
  // Lives under /api/products so it follows the same browsing rule as the catalogue itself.
  app.get(
    '/api/products/overview',
    { schema: { tags: ['Catalogue'] } },
    async (_request, reply) => {
      const counts = await pool.query<{ brand: string; series: string; total: number }>(
        `SELECT brand,series,count(*) AS total FROM catalogue_products
        WHERE published_at IS NOT NULL GROUP BY brand,series ORDER BY brand,series`,
      );
      const scales = await pool.query<{ scale: string; total: number }>(
        `SELECT scale,count(*) AS total FROM catalogue_products
        WHERE published_at IS NOT NULL AND scale<>'' GROUP BY scale ORDER BY scale`,
      );
      // rare_count, not rare: "rare" is a boolean column name and would be read back as true/false.
      const stats = await pool.query<{
        rare_count: number;
        total: number;
        min: number;
        max: number;
      }>(
        `SELECT COALESCE(sum(CASE WHEN rare THEN 1 ELSE 0 END),0) AS rare_count, count(*) AS total,
         COALESCE(min(price_paise),0) AS min, COALESCE(max(price_paise),0) AS max
         FROM catalogue_products WHERE published_at IS NOT NULL`,
      );
      const shipping = await pool.query<{ free_above_paise: number | null; base_paise: number }>(
        'SELECT free_above_paise,base_paise FROM commerce_shipping_policies WHERE active=1',
      );
      const brands = new Map<string, { name: string; total: number; series: string[] }>();
      for (const row of counts.rows) {
        const entry = brands.get(row.brand) || { name: row.brand, total: 0, series: [] };
        entry.total += row.total;
        if (row.series) entry.series.push(row.series);
        brands.set(row.brand, entry);
      }
      return reply.header('Cache-Control', 'private, no-store').send({
        brands: [...brands.values()],
        scales: scales.rows.map((row) => ({ name: row.scale, total: row.total })),
        rareCount: stats.rows[0].rare_count,
        productCount: stats.rows[0].total,
        priceRangePaise: { min: stats.rows[0].min, max: stats.rows[0].max },
        shipping: shipping.rowCount
          ? {
              freeAbovePaise: shipping.rows[0].free_above_paise,
              basePaise: shipping.rows[0].base_paise,
            }
          : null,
      });
    },
  );

  app.post<{
    Body: {
      items: { productId: string; quantity: number }[];
      postalCode?: string;
      voucherCode?: string;
      walletPaise?: number;
      redeemPoints?: number;
    };
  }>(
    '/api/checkout/quote',
    {
      schema: {
        tags: ['Checkout'],
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['items'],
          properties: {
            items: {
              type: 'array',
              minItems: 1,
              maxItems: 20,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['productId', 'quantity'],
                properties: {
                  productId: { type: 'string', format: 'uuid' },
                  quantity: { type: 'integer', minimum: 1, maximum: 100 },
                },
              },
            },
            postalCode: { type: 'string', pattern: '^[1-9][0-9]{5}$' },
            voucherCode: { type: 'string', pattern: '^[A-Za-z0-9-]{4,32}$' },
            walletPaise: { type: 'integer', minimum: 0, maximum: 2147483647 },
            redeemPoints: { type: 'integer', minimum: 0, maximum: 2147483647 },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['customer']);
      if (!session) return reply;
      const ids = request.body.items.map((item) => item.productId);
      if (new Set(ids).size !== ids.length)
        return fail(reply, 400, 'DUPLICATE_PRODUCT', 'List each product once.');
      let price: Awaited<ReturnType<typeof priceCheckout>> | CheckoutFailure;
      try {
        // Same pricing as a real order. Pricing only reads, so a quote never reserves stock or codes.
        price = await priceCheckout(pool, session.user.id, request.body);
      } catch (error) {
        if (!(error instanceof CheckoutFailure)) throw error;
        price = error;
      }
      if (price instanceof CheckoutFailure)
        return fail(reply, price.status, price.code, price.message);
      return reply.header('Cache-Control', 'no-store').send({
        subtotalPaise: price.subtotalPaise,
        shippingPaise: price.shippingPaise,
        freeShippingApplied: price.freeShippingApplied,
        freeAbovePaise: price.freeAbovePaise,
        shippingZone: price.shippingZone,
        voucherDiscountPaise: price.voucherDiscountPaise,
        walletAppliedPaise: price.walletPaise,
        loyaltyAppliedPaise: price.loyaltyAppliedPaise,
        discountPaise: price.discountPaise,
        totalPaise: price.totalPaise,
      });
    },
  );

  app.get('/api/account/addresses', { schema: { tags: ['Account'] } }, async (request, reply) => {
    const session = await requireIdentityRole(pool, request, reply, auth, ['customer']);
    if (!session) return reply;
    const rows = await pool.query<Record<string, unknown>>(
      `SELECT * FROM customer_addresses WHERE customer_id=$1
        ORDER BY is_default DESC,created_at,id LIMIT 20`,
      [session.user.id],
    );
    return reply.header('Cache-Control', 'no-store').send({ items: rows.rows.map(exposeAddress) });
  });

  /**
   * Saves an address in one batch. The 20-address limit, "first address is the default" and
   * "only one default" are decided inside the batch (customer_one_default_address is UNIQUE), so
   * two saves at once cannot exceed the limit or leave two defaults.
   */
  async function saveAddress(customerId: string, body: AddressBody, id?: string) {
    const existing = await pool.query<{ total: number }>(
      'SELECT count(*) AS total FROM customer_addresses WHERE customer_id=$1',
      [customerId],
    );
    if (!id && existing.rows[0].total >= 20) return 'limit' as const;
    const now = nowIso();
    const values = [
      body.recipientName.trim(),
      body.phone.replace(/[\s()-]/g, ''),
      body.line1.trim(),
      body.line2?.trim() || '',
      body.city.trim(),
      body.state.trim(),
      body.postalCode,
    ];
    const statements: Statement[] = [];
    if (id)
      statements.push(
        assertThat(
          'EXISTS (SELECT 1 FROM customer_addresses WHERE id=$1 AND customer_id=$2)',
          [id, customerId],
          'ADDRESS_NOT_FOUND',
        ),
      );
    if (body.isDefault === true)
      statements.push(
        sql('UPDATE customer_addresses SET is_default=0 WHERE customer_id=$1 AND is_default', [
          customerId,
        ]),
      );
    if (id)
      statements.push(
        sql(
          `UPDATE customer_addresses SET recipient_name=$3,phone=$4,line1=$5,line2=$6,city=$7,
             state=$8,postal_code=$9,is_default=(is_default OR $10),updated_at=$11
           WHERE id=$1 AND customer_id=$2 RETURNING *`,
          [id, customerId, ...values, body.isDefault === true, now],
        ),
        assertChanges(1, 'ADDRESS_NOT_FOUND'),
      );
    else
      statements.push(
        sql(
          `INSERT INTO customer_addresses
            (id,customer_id,recipient_name,phone,line1,line2,city,state,postal_code,is_default)
           SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,
             ($10 OR NOT EXISTS (SELECT 1 FROM customer_addresses WHERE customer_id=$2))
            WHERE (SELECT count(*) FROM customer_addresses WHERE customer_id=$2) < 20
           RETURNING *`,
          [randomUUID(), customerId, ...values, body.isDefault === true],
        ),
        assertChanges(1, 'ADDRESS_LIMIT'),
      );
    try {
      const results = await pool.batch(statements);
      const saved = results.find((result) => result.rows[0]?.customer_id === customerId);
      return saved ? exposeAddress(saved.rows[0]) : ('missing' as const);
    } catch (error) {
      if (error instanceof BusinessRuleError && error.rule === 'ADDRESS_NOT_FOUND')
        return 'missing' as const;
      if (error instanceof BusinessRuleError && error.rule === 'ADDRESS_LIMIT')
        return 'limit' as const;
      throw error;
    }
  }

  app.post<{ Body: AddressBody }>(
    '/api/account/addresses',
    { schema: { tags: ['Account'], body: addressBody } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['customer']);
      if (!session) return reply;
      const address = await saveAddress(session.user.id, request.body);
      if (address === 'limit')
        return fail(reply, 409, 'ADDRESS_LIMIT', 'You can save up to 20 addresses.');
      return reply.code(201).send({ address });
    },
  );

  app.put<{ Params: { id: string }; Body: AddressBody }>(
    '/api/account/addresses/:id',
    { schema: { tags: ['Account'], params: idParams, body: addressBody } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['customer']);
      if (!session) return reply;
      const address = await saveAddress(session.user.id, request.body, request.params.id);
      if (address === 'missing' || address === 'limit')
        return fail(reply, 404, 'ADDRESS_NOT_FOUND', 'Address not found.');
      return { address };
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/api/account/addresses/:id',
    { schema: { tags: ['Account'], params: idParams } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['customer']);
      if (!session) return reply;
      // Delete and promote the oldest remaining address to default in one batch.
      const [removed] = await pool.batch([
        sql('DELETE FROM customer_addresses WHERE id=$1 AND customer_id=$2 RETURNING is_default', [
          request.params.id,
          session.user.id,
        ]),
        sql(
          `UPDATE customer_addresses SET is_default=1 WHERE id=(
             SELECT id FROM customer_addresses WHERE customer_id=$1 ORDER BY created_at,id LIMIT 1)
             AND NOT EXISTS (SELECT 1 FROM customer_addresses WHERE customer_id=$1 AND is_default)`,
          [session.user.id],
        ),
      ]);
      if (!removed.rows.length) return fail(reply, 404, 'ADDRESS_NOT_FOUND', 'Address not found.');
      return { status: 'deleted' };
    },
  );

  app.get('/api/account/profile', { schema: { tags: ['Account'] } }, async (request, reply) => {
    const session = await requireIdentityRole(pool, request, reply, auth, [
      'customer',
      'seller',
      'staff',
      'admin',
      'super_admin',
    ]);
    if (!session) return reply;
    const row = await pool.query<{ name: string; email: string; phone: string }>(
      'SELECT name,email,phone FROM identity_users WHERE id=$1',
      [session.user.id],
    );
    return reply.header('Cache-Control', 'no-store').send({ profile: row.rows[0] });
  });

  app.put<{ Body: { name: string; phone?: string } }>(
    '/api/account/profile',
    {
      schema: {
        tags: ['Account'],
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['name'],
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 100 },
            phone: { type: 'string', pattern: '^$|^\\+?[1-9][0-9]{7,14}$' },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [
        'customer',
        'seller',
        'staff',
        'admin',
        'super_admin',
      ]);
      if (!session) return reply;
      const name = request.body.name.trim();
      if (!name) return fail(reply, 400, 'NAME_REQUIRED', 'Enter your name.');
      const row = await pool.query<{ name: string; email: string; phone: string }>(
        `UPDATE identity_users SET name=$2,phone=$3,updated_at=$4 WHERE id=$1
         RETURNING name,email,phone`,
        [session.user.id, name, request.body.phone?.replace(/[\s()-]/g, '') || '', nowIso()],
      );
      return { profile: row.rows[0] };
    },
  );

  app.post<{ Body: { currentPassword: string; newPassword: string } }>(
    '/api/account/password',
    {
      schema: {
        tags: ['Account'],
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['currentPassword', 'newPassword'],
          properties: {
            currentPassword: { type: 'string', minLength: 1, maxLength: 128 },
            newPassword: { type: 'string', minLength: 12, maxLength: 128 },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [
        'customer',
        'seller',
        'staff',
        'admin',
        'super_admin',
      ]);
      if (!session) return reply;
      const user = await pool.query<{ password_hash: string }>(
        'SELECT password_hash FROM identity_users WHERE id=$1',
        [session.user.id],
      );
      const currentHash = user.rows[0].password_hash;
      const incorrect = () =>
        fail(reply, 400, 'PASSWORD_INCORRECT', 'Your current password is not correct.');
      if (!(await verifyPassword(currentHash, request.body.currentPassword))) return incorrect();
      const hash = await hashPassword(request.body.newPassword);
      try {
        // Bumping auth_version signs out every other device; this session is carried forward.
        // The update applies only if the hash is still the one just verified, so a concurrent
        // password change elsewhere is not silently overwritten.
        await pool.batch([
          sql(
            `UPDATE identity_users SET password_hash=$2,auth_version=auth_version+1,updated_at=$4
              WHERE id=$1 AND password_hash=$3`,
            [session.user.id, hash, currentHash, nowIso()],
          ),
          assertChanges(1, 'PASSWORD_CHANGED'),
          sql(
            `UPDATE identity_sessions
                SET auth_version=(SELECT auth_version FROM identity_users WHERE id=$2)
              WHERE token_hash=$1`,
            [session.tokenHash, session.user.id],
          ),
          sql(
            `INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id)
             VALUES($1,$2,'identity.password_changed',$2,$3)`,
            [randomUUID(), session.user.id, request.id],
          ),
        ]);
      } catch (error) {
        if (error instanceof BusinessRuleError && error.rule === 'PASSWORD_CHANGED')
          return incorrect();
        throw error;
      }
      return { message: 'Password changed. Other devices have been signed out.' };
    },
  );

  app.get('/api/wishlist', { schema: { tags: ['Account'] } }, async (request, reply) => {
    const session = await requireIdentityRole(pool, request, reply, auth, ['customer']);
    if (!session) return reply;
    const rows = await pool.query<Record<string, unknown>>(
      `SELECT ${productColumns} FROM customer_wishlist w
         JOIN catalogue_products p ON p.id=w.product_id
        WHERE w.customer_id=$1 AND p.published_at IS NOT NULL
        ORDER BY w.created_at DESC LIMIT 200`,
      [session.user.id],
    );
    const alerts = await pool.query<{ product_id: string }>(
      'SELECT product_id FROM catalogue_restock_requests WHERE customer_id=$1 AND notified_at IS NULL',
      [session.user.id],
    );
    return reply.header('Cache-Control', 'no-store').send({
      items: rows.rows.map(product),
      restockAlerts: alerts.rows.map((row) => row.product_id),
    });
  });

  app.put<{ Params: { id: string } }>(
    '/api/wishlist/:id',
    { schema: { tags: ['Account'], params: idParams } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['customer']);
      if (!session) return reply;
      const result = await pool.query(
        `INSERT INTO customer_wishlist(customer_id,product_id)
         SELECT $1,id FROM catalogue_products WHERE id=$2 AND published_at IS NOT NULL
         ON CONFLICT DO NOTHING`,
        [session.user.id, request.params.id],
      );
      const exists = await pool.query(
        'SELECT 1 FROM customer_wishlist WHERE customer_id=$1 AND product_id=$2',
        [session.user.id, request.params.id],
      );
      if (!result.rowCount && !exists.rowCount)
        return fail(reply, 404, 'PRODUCT_NOT_FOUND', 'We could not find this model.');
      return { saved: true };
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/api/wishlist/:id',
    { schema: { tags: ['Account'], params: idParams } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['customer']);
      if (!session) return reply;
      await pool.query('DELETE FROM customer_wishlist WHERE customer_id=$1 AND product_id=$2', [
        session.user.id,
        request.params.id,
      ]);
      return { saved: false };
    },
  );

  app.put<{ Params: { id: string } }>(
    '/api/restock-alerts/:id',
    { schema: { tags: ['Account'], params: idParams } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['customer']);
      if (!session) return reply;
      const result = await pool.query(
        `INSERT INTO catalogue_restock_requests(customer_id,product_id)
         SELECT $1,id FROM catalogue_products WHERE id=$2 AND published_at IS NOT NULL
         ON CONFLICT (customer_id,product_id) DO UPDATE SET notified_at=NULL,created_at=$3`,
        [session.user.id, request.params.id, nowIso()],
      );
      if (!result.rowCount)
        return fail(reply, 404, 'PRODUCT_NOT_FOUND', 'We could not find this model.');
      return { requested: true };
    },
  );
}
