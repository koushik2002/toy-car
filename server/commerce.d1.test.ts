// Orders, delivery, shipping, vouchers, loyalty and refunds (D1)
// Ported from server/integration.test.ts (PostgreSQL) to run against a local D1 database in
// Miniflare. Each file gets a fresh database with every migration applied.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from './app.js';
import { csrfTokenFor, hashToken } from './identity/security.js';
import { hashPassword } from './identity/passwords.js';
import type { ServerConfig } from './config.js';
import type { Db } from './db/d1.js';
import { r2BindingStore, type R2BucketLike } from './platform/files.js';
import { createTestDatabase } from './test-support/d1.js';

// D1 serialises writes but requests still interleave, so these run truly at the same time.
const simultaneously = <T>(tasks: (() => Promise<T>)[]): Promise<T[]> =>
  Promise.all(tasks.map((task) => task()));

describe('Orders, delivery, shipping, vouchers, loyalty and refunds (D1)', () => {
  const config: ServerConfig = {
    production: false,
    allowedOrigins: ['http://localhost:5173'],
    publicWebUrl: 'http://localhost:5173',
    outboxEncryptionKey: randomBytes(32).toString('hex'),
    resendApiKey: 'test-key',
    emailFrom: 'Tiny Kars <test@example.com>',
  };
  let harness: Awaited<ReturnType<typeof createTestDatabase>>;
  let pool: Db;
  let app: Awaited<ReturnType<typeof createApp>>;
  const origin = { origin: config.allowedOrigins[0] };

  beforeAll(async () => {
    harness = await createTestDatabase();
    pool = harness.db;
    app = await createApp(pool, config, {
      files: r2BindingStore((harness.env as unknown as { FILES: R2BucketLike }).FILES),
    });
  }, 60000);
  afterAll(async () => {
    await app?.close();
    await harness?.dispose();
    vi.unstubAllGlobals();
  });

  it('keeps order history private and allows only valid staff delivery transitions', async () => {
    const password = 'order history password 123';
    const hash = await hashPassword(password);
    const customerId = randomUUID();
    const otherId = randomUUID();
    const staffId = randomUUID();
    const adminId = randomUUID();
    const customerEmail = `order-${randomUUID()}@example.com`;
    const otherEmail = `other-${randomUUID()}@example.com`;
    const staffEmail = `delivery-${randomUUID()}@example.com`;
    const adminEmail = `fulfilment-${randomUUID()}@example.com`;
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
      VALUES($1,'Order Buyer',$2,$7,'customer',strftime('%Y-%m-%dT%H:%M:%fZ','now')),($3,'Other Buyer',$4,$7,'customer',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      ($5,'Delivery Staff',$6,$7,'staff',strftime('%Y-%m-%dT%H:%M:%fZ','now')),($8,'Fulfilment Admin',$9,$7,'admin',strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
      [
        customerId,
        customerEmail,
        otherId,
        otherEmail,
        staffId,
        staffEmail,
        hash,
        adminId,
        adminEmail,
      ],
    );
    const login = async (emailAddress: string) => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: origin,
        payload: { email: emailAddress, password },
      });
      expect(response.statusCode).toBe(200);
      return {
        ...origin,
        cookie: String(response.headers['set-cookie']).split(';')[0],
        'x-csrf-token': response.json().csrfToken,
      };
    };
    const customerHeaders = await login(customerEmail);
    const otherHeaders = await login(otherEmail);
    const staffHeaders = await login(staffEmail);
    const adminHeaders = await login(adminEmail);
    const productId = randomUUID();
    const orderId = randomUUID();
    await pool.query(
      `INSERT INTO catalogue_products(id,sku,name,brand,price_paise,mrp_paise)
      VALUES($1,$2,'Order Car','Acme',12000,12000)`,
      [productId, `ORDER-${randomUUID()}`],
    );
    await pool.query(
      `INSERT INTO commerce_orders(id,customer_id,channel,status,subtotal_paise,
      shipping_paise,tax_paise,discount_paise,total_paise,address_snapshot,paid_at)
      VALUES($1,$2,'online','paid',12000,500,0,0,12500,$3,strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
      [orderId, customerId, JSON.stringify({ city: 'Hyderabad' })],
    );
    await pool.query(
      `INSERT INTO commerce_order_items(id,order_id,product_id,sku,name,quantity,
      unit_price_paise,line_total_paise) VALUES($1,$2,$3,'ORDER-CAR','Order Car',1,12000,12000)`,
      [randomUUID(), orderId, productId],
    );
    await pool.query(`INSERT INTO commerce_order_events(id,order_id,status) VALUES($1,$2,'paid')`, [
      randomUUID(),
      orderId,
    ]);
    expect(
      (await app.inject({ method: 'GET', url: '/api/orders', headers: customerHeaders })).json()
        .items,
    ).toHaveLength(1);
    expect(
      (await app.inject({ method: 'GET', url: '/api/orders', headers: otherHeaders })).json().items,
    ).toHaveLength(0);
    expect(
      (await app.inject({ method: 'GET', url: `/api/orders/${orderId}`, headers: otherHeaders }))
        .statusCode,
    ).toBe(404);
    expect(
      (await app.inject({ method: 'GET', url: '/api/admin/orders', headers: otherHeaders }))
        .statusCode,
    ).toBe(403);
    const statusUrl = `/api/admin/orders/${orderId}/status`;
    expect(
      (
        await app.inject({
          method: 'POST',
          url: statusUrl,
          headers: staffHeaders,
          payload: { status: 'shipped', idempotencyKey: randomUUID() },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: statusUrl,
          headers: staffHeaders,
          payload: { status: 'delivered', idempotencyKey: randomUUID() },
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: statusUrl,
          headers: adminHeaders,
          payload: { status: 'processing', idempotencyKey: randomUUID() },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: statusUrl,
          headers: adminHeaders,
          payload: { status: 'shipped', idempotencyKey: randomUUID() },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: statusUrl,
          headers: staffHeaders,
          payload: { status: 'out_for_delivery', idempotencyKey: randomUUID() },
        })
      ).statusCode,
    ).toBe(200);
    const key = randomUUID();
    const delivered = await app.inject({
      method: 'POST',
      url: statusUrl,
      headers: staffHeaders,
      payload: { status: 'delivered', note: 'Handed to customer', idempotencyKey: key },
    });
    expect(delivered.statusCode).toBe(200);
    expect(delivered.json().order.status).toBe('delivered');
    expect(
      (
        await app.inject({
          method: 'POST',
          url: statusUrl,
          headers: staffHeaders,
          payload: { status: 'delivered', note: 'Handed to customer', idempotencyKey: key },
        })
      ).json().status,
    ).toBe('existing');
    const detail = await app.inject({
      method: 'GET',
      url: `/api/orders/${orderId}`,
      headers: customerHeaders,
    });
    expect(detail.json().order.timeline.map((event: { status: string }) => event.status)).toEqual([
      'paid',
      'processing',
      'shipped',
      'out_for_delivery',
      'delivered',
    ]);
    expect(detail.json().order.address.city).toBe('Hyderabad');
    const queued = await pool.query<{ kind: string }>(
      'SELECT kind FROM commerce_notification_outbox WHERE order_id=$1 ORDER BY kind',
      [orderId],
    );
    expect(queued.rows.map((row) => row.kind)).toEqual(['order_delivered', 'order_shipped']);
    // Later mail tests count the whole outbox, so this order's progress emails are cleared here.
    await pool.query('DELETE FROM commerce_notification_outbox WHERE order_id=$1', [orderId]);
  });

  it('lets only the super admin activate shipping and prices quotes from server products', async () => {
    const password = 'shipping policy password 123';
    const hash = await hashPassword(password);
    const ownerId = randomUUID();
    const buyerId = randomUUID();
    const ownerEmail = `shipping-owner-${randomUUID()}@example.com`;
    const buyerEmail = `shipping-buyer-${randomUUID()}@example.com`;
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
      VALUES($1,'Shipping Owner',$2,$5,'super_admin',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        ($3,'Shipping Buyer',$4,$5,'customer',strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
      [ownerId, ownerEmail, buyerId, buyerEmail, hash],
    );
    const ownerLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: origin,
      payload: {
        email: ownerEmail,
        password,
      },
    });
    const buyerLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: origin,
      payload: { email: buyerEmail, password },
    });
    expect(ownerLogin.statusCode).toBe(200);
    expect(buyerLogin.statusCode).toBe(200);
    const ownerHeaders = {
      ...origin,
      cookie: String(ownerLogin.headers['set-cookie']).split(';')[0],
      'x-csrf-token': ownerLogin.json().csrfToken,
    };
    const buyerHeaders = {
      ...origin,
      cookie: String(buyerLogin.headers['set-cookie']).split(';')[0],
      'x-csrf-token': buyerLogin.json().csrfToken,
    };
    const productId = randomUUID();
    await pool.query(
      `INSERT INTO catalogue_products(id,sku,name,brand,series,price_paise,mrp_paise,
      available,published_at) VALUES($1,$2,'Shipping Car','Acme','Road',12000,12000,2,strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
      [productId, `SHIP-${randomUUID()}`],
    );
    const quotePayload = { items: [{ productId, quantity: 1 }], postalCode: '500001' };
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/shipping/quote',
          headers: buyerHeaders,
          payload: quotePayload,
        })
      ).statusCode,
    ).toBe(503);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/admin/shipping-policies',
          headers: buyerHeaders,
          payload: { mode: 'flat', basePaise: 500 },
        })
      ).statusCode,
    ).toBe(403);
    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/shipping-policies',
      headers: ownerHeaders,
      payload: {
        mode: 'postcode',
        basePaise: 1000,
        freeAbovePaise: 20000,
        postcodeRates: [
          { prefix: '50', amountPaise: 800 },
          { prefix: '5000', amountPaise: 600 },
        ],
      },
    });
    expect(created.statusCode).toBe(201);
    const policyId = created.json().policy.id;
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/admin/shipping-policies/${policyId}/activate`,
          headers: ownerHeaders,
        })
      ).statusCode,
    ).toBe(200);
    const quote = await app.inject({
      method: 'POST',
      url: '/api/shipping/quote',
      headers: buyerHeaders,
      payload: quotePayload,
    });
    expect(quote.statusCode).toBe(200);
    expect(quote.json()).toMatchObject({
      shippingPaise: 600,
      subtotalPaise: 12000,
      policyId,
      quoteOnly: true,
    });
    const free = await app.inject({
      method: 'POST',
      url: '/api/shipping/quote',
      headers: buyerHeaders,
      payload: { items: [{ productId, quantity: 2 }], postalCode: '500001' },
    });
    expect(free.json().shippingPaise).toBe(0);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/shipping/quote',
          headers: buyerHeaders,
          payload: { items: [{ productId, quantity: 3 }], postalCode: '500001' },
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/shipping/quote',
          headers: buyerHeaders,
          payload: {
            items: [
              { productId, quantity: 1 },
              { productId, quantity: 1 },
            ],
            postalCode: '500001',
          },
        })
      ).statusCode,
    ).toBe(400);
  });

  it('lets the super admin create a one-use voucher and previews only eligible discounts', async () => {
    const password = 'voucher policy password 123';
    const hash = await hashPassword(password);
    const ownerId = randomUUID();
    const buyerId = randomUUID();
    const ownerEmail = `voucher-owner-${randomUUID()}@example.com`;
    const buyerEmail = `voucher-buyer-${randomUUID()}@example.com`;
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
      VALUES($1,'Voucher Owner',$2,$5,'super_admin',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        ($3,'Voucher Buyer',$4,$5,'customer',strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
      [ownerId, ownerEmail, buyerId, buyerEmail, hash],
    );
    const ownerLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: origin,
      payload: {
        email: ownerEmail,
        password,
      },
    });
    const buyerLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: origin,
      payload: { email: buyerEmail, password },
    });
    expect(ownerLogin.statusCode).toBe(200);
    expect(buyerLogin.statusCode).toBe(200);
    const ownerHeaders = {
      ...origin,
      cookie: String(ownerLogin.headers['set-cookie']).split(';')[0],
      'x-csrf-token': ownerLogin.json().csrfToken,
    };
    const buyerHeaders = {
      ...origin,
      cookie: String(buyerLogin.headers['set-cookie']).split(';')[0],
      'x-csrf-token': buyerLogin.json().csrfToken,
    };
    const productId = randomUUID();
    await pool.query(
      `INSERT INTO catalogue_products(id,sku,name,brand,series,price_paise,mrp_paise,
      available,published_at) VALUES($1,$2,'Voucher Car','Acme','Road',12000,12000,2,strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
      [productId, `VOUCHER-${randomUUID()}`],
    );
    const code = `SAVE-${randomUUID().slice(0, 8).toUpperCase()}`;
    const body = {
      code,
      kind: 'fixed',
      value: 500,
      minimumSubtotalPaise: 10000,
      useScope: 'global_once',
      expiresAt: new Date(Date.now() + 86400000).toISOString(),
    };
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/admin/vouchers',
          headers: buyerHeaders,
          payload: body,
        })
      ).statusCode,
    ).toBe(403);
    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/vouchers',
      headers: ownerHeaders,
      payload: body,
    });
    expect(created.statusCode).toBe(201);
    const voucherId = created.json().voucher.id;
    const preview = await app.inject({
      method: 'POST',
      url: '/api/vouchers/preview',
      headers: buyerHeaders,
      payload: { code, items: [{ productId, quantity: 1 }] },
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({
      discountPaise: 500,
      subtotalPaise: 12000,
      quoteOnly: true,
      useScope: 'global_once',
    });
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/admin/vouchers',
          headers: ownerHeaders,
          payload: body,
        })
      ).statusCode,
    ).toBe(409);
    const orderId = randomUUID();
    await pool.query(
      `INSERT INTO commerce_orders(id,customer_id,channel,status,subtotal_paise,
      shipping_paise,tax_paise,discount_paise,total_paise)
      VALUES($1,$2,'online','paid',12000,0,0,500,11500)`,
      [orderId, buyerId],
    );
    await pool.query(
      `INSERT INTO commerce_voucher_redemptions(id,voucher_id,customer_id,order_id,
      discount_paise) VALUES($1,$2,$3,$4,500)`,
      [randomUUID(), voucherId, buyerId, orderId],
    );
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/vouchers/preview',
          headers: buyerHeaders,
          payload: { code, items: [{ productId, quantity: 1 }] },
        })
      ).statusCode,
    ).toBe(409);
  });

  it('configures loyalty, exposes customer balances and issues idempotent store-credit refunds', async () => {
    const password = 'finance workflow password 123';
    const hash = await hashPassword(password);
    const ownerId = randomUUID();
    const buyerId = randomUUID();
    const ownerEmail = `finance-owner-${randomUUID()}@example.com`;
    const buyerEmail = `finance-buyer-${randomUUID()}@example.com`;
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Finance Owner',$2,$5,'super_admin',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
         ($3,'Finance Buyer',$4,$5,'customer',strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
      [ownerId, ownerEmail, buyerId, buyerEmail, hash],
    );
    const ownerLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: origin,
      payload: {
        email: ownerEmail,
        password,
      },
    });
    const buyerLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: origin,
      payload: { email: buyerEmail, password },
    });
    const ownerHeaders = {
      ...origin,
      cookie: String(ownerLogin.headers['set-cookie']).split(';')[0],
      'x-csrf-token': ownerLogin.json().csrfToken,
    };
    const buyerHeaders = {
      ...origin,
      cookie: String(buyerLogin.headers['set-cookie']).split(';')[0],
      'x-csrf-token': buyerLogin.json().csrfToken,
    };
    const policy = await app.inject({
      method: 'POST',
      url: '/api/admin/loyalty-policies',
      headers: ownerHeaders,
      payload: {
        earnPointsPer100Rupees: 5,
        redeemPaisePerPoint: 100,
        minimumRedeemPoints: 10,
        maximumRedeemPoints: 500,
      },
    });
    expect(policy.statusCode).toBe(201);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/admin/loyalty-policies/${policy.json().policy.id}/activate`,
          headers: ownerHeaders,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/admin/loyalty-adjustments',
          headers: ownerHeaders,
          payload: {
            customerId: buyerId,
            points: 100,
            reason: 'Opening loyalty balance',
            idempotencyKey: randomUUID(),
          },
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/admin/wallet-adjustments',
          headers: ownerHeaders,
          payload: {
            customerId: buyerId,
            amountPaise: 2000,
            reason: 'Opening store credit',
            idempotencyKey: randomUUID(),
          },
        })
      ).statusCode,
    ).toBe(201);
    const before = await app.inject({ method: 'GET', url: '/api/finance', headers: buyerHeaders });
    expect(before.statusCode, before.body).toBe(200);
    expect(before.json()).toMatchObject({ loyaltyPoints: 100, walletPaise: 2000 });
    const orderId = randomUUID();
    await pool.query(
      `INSERT INTO commerce_orders(id,customer_id,channel,status,subtotal_paise,
        shipping_paise,tax_paise,discount_paise,total_paise)
       VALUES($1,$2,'online','paid',10000,0,0,0,10000)`,
      [orderId, buyerId],
    );
    await pool.query(
      `INSERT INTO commerce_loyalty_entries
        (id,customer_id,order_id,points,kind,reason,source_key)
       VALUES($1,$2,$3,5,'earn','Earned from paid order',$4)`,
      [randomUUID(), buyerId, orderId, `order:${orderId}:earn`],
    );
    const idempotencyKey = randomUUID();
    const refunded = await app.inject({
      method: 'POST',
      url: '/api/admin/refunds',
      headers: ownerHeaders,
      payload: {
        orderId,
        amountPaise: 10000,
        method: 'store_credit',
        reason: 'Customer approved store credit',
        idempotencyKey,
      },
    });
    expect(refunded.statusCode).toBe(201);
    expect(refunded.json().refund).toMatchObject({ status: 'succeeded', method: 'store_credit' });
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/admin/refunds',
          headers: ownerHeaders,
          payload: {
            orderId,
            amountPaise: 10000,
            method: 'store_credit',
            reason: 'Customer approved store credit',
            idempotencyKey,
          },
        })
      ).statusCode,
    ).toBe(409);
    const after = await app.inject({ method: 'GET', url: '/api/finance', headers: buyerHeaders });
    expect(after.json()).toMatchObject({ loyaltyPoints: 100, walletPaise: 12000 });
    expect(
      (await pool.query('SELECT status FROM commerce_orders WHERE id=$1', [orderId])).rows[0]
        .status,
    ).toBe('refunded');
  });

  it('never sends a source refund to Razorpay twice and recovers a lost provider response', async () => {
    const password = 'source refund password 123';
    const hash = await hashPassword(password);
    const ownerId = randomUUID();
    const buyerId = randomUUID();
    const ownerEmail = `refund-owner-${randomUUID()}@example.com`;
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Refund Owner',$2,$5,'super_admin',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
         ($3,'Refund Buyer',$4,$5,'customer',strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
      [ownerId, ownerEmail, buyerId, `refund-buyer-${randomUUID()}@example.com`, hash],
    );
    const orderId = randomUUID();
    const paymentId = `pay_${randomBytes(6).toString('hex')}`;
    await pool.query(
      `INSERT INTO commerce_orders(id,customer_id,channel,status,subtotal_paise,
        shipping_paise,tax_paise,discount_paise,total_paise,gateway_payment_id)
       VALUES($1,$2,'online','paid',10000,0,0,0,10000,$3)`,
      [orderId, buyerId, paymentId],
    );
    // A fake Razorpay that keeps the refunds it created, can lose its reply, or can refuse.
    const created: {
      id: string;
      payment_id: string;
      amount: number;
      status: string;
      receipt: string;
    }[] = [];
    let mode: 'ok' | 'lose-reply' | 'refuse' = 'ok';
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    const transport = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname.replace('/v1', '');
      if (init?.method === 'POST' && path === `/payments/${paymentId}/refund`) {
        if (mode === 'refuse') return json({ error: { code: 'BAD_REQUEST_ERROR' } }, 400);
        const body = JSON.parse(String(init.body)) as { amount: number; receipt: string };
        const refund = {
          id: `rfnd_${randomBytes(6).toString('hex')}`,
          payment_id: paymentId,
          amount: body.amount,
          status: 'processed',
          receipt: body.receipt,
        };
        created.push(refund);
        if (mode === 'lose-reply') throw new Error('socket hang up');
        return json(refund);
      }
      if (path === `/payments/${paymentId}/refunds`) return json({ items: created });
      const fetched = created.find((refund) => path === `/refunds/${refund.id}`);
      return fetched ? json(fetched) : json({}, 404);
    }) as unknown as typeof fetch;
    const refundApp = await createApp(
      pool,
      {
        ...config,
        razorpayKeyId: 'rzp_test_refunds',
        razorpayKeySecret: 'refund-secret',
        razorpayWebhookSecret: 'refund-webhook-secret',
      },
      { razorpayTransport: transport },
    );
    try {
      const login = await refundApp.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: origin,
        payload: { email: ownerEmail, password },
      });
      const headers = {
        ...origin,
        cookie: String(login.headers['set-cookie']).split(';')[0],
        'x-csrf-token': login.json().csrfToken,
      };
      const refund = (amountPaise: number, idempotencyKey: string) =>
        refundApp.inject({
          method: 'POST',
          url: '/api/admin/refunds',
          headers,
          payload: {
            orderId,
            amountPaise,
            method: 'source',
            reason: 'Damaged on arrival',
            idempotencyKey,
          },
        });

      // 1. Razorpay refunds the money but its reply is lost.
      mode = 'lose-reply';
      const lostKey = randomUUID();
      const lost = await refund(4000, lostKey);
      expect(lost.statusCode, lost.body).toBe(202);
      expect(lost.json().refund).toMatchObject({ status: 'processing', providerRefundId: null });
      // 2. Staff retry the same request: refused before Razorpay is called again.
      mode = 'ok';
      expect((await refund(4000, lostKey)).statusCode).toBe(409);
      expect(created).toHaveLength(1);
      // 3. Refresh finds the refund by its receipt and records it.
      const refreshed = await refundApp.inject({
        method: 'POST',
        url: `/api/admin/refunds/${lost.json().refund.id}/refresh`,
        headers,
      });
      expect(refreshed.statusCode, refreshed.body).toBe(200);
      expect(refreshed.json().refund).toMatchObject({
        status: 'succeeded',
        providerRefundId: created[0].id,
      });
      // 4. A double-click sends two identical requests at once: only one reaches Razorpay.
      const doubleKey = randomUUID();
      const both = await simultaneously([
        () => refund(3000, doubleKey),
        () => refund(3000, doubleKey),
      ]);
      expect(both.map((response) => response.statusCode).sort()).toEqual([201, 409]);
      expect(created).toHaveLength(2);
      // 5. A definite refusal releases the amount instead of reserving it.
      mode = 'refuse';
      const refused = await refund(3000, randomUUID());
      expect(refused.statusCode).toBe(502);
      mode = 'ok';
      const last = await refund(3000, randomUUID());
      expect(last.statusCode, last.body).toBe(201);
      expect(last.json().refund.status).toBe('succeeded');
      expect(created).toHaveLength(3);
      expect(created.reduce((sum, item) => sum + item.amount, 0)).toBe(10000);
      // Nothing beyond the paid amount can be refunded, and the order is closed out.
      expect((await refund(1, randomUUID())).json().error.code).toBe('REFUND_TOO_LARGE');
      const rows = await pool.query<{ status: string; n: number }>(
        `SELECT status,count(*) AS n FROM commerce_refunds WHERE order_id=$1 GROUP BY status ORDER BY status`,
        [orderId],
      );
      expect(rows.rows).toEqual([
        { status: 'failed', n: 1 },
        { status: 'succeeded', n: 3 },
      ]);
      expect(
        (await pool.query('SELECT status FROM commerce_orders WHERE id=$1', [orderId])).rows[0]
          .status,
      ).toBe('refunded');
    } finally {
      await refundApp.close();
    }
  });

  describe('races and rollbacks on D1', () => {
    /** A verified account with a live session, skipping the login throttle. */
    async function account(role: 'customer' | 'staff' | 'admin' | 'super_admin') {
      const id = randomUUID();
      const token = randomBytes(32).toString('base64url');
      await pool.query(
        `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
         VALUES($1,$2,$3,$4,$5,strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
        [id, `${role} racer`, `${role}-race-${id}@example.com`, 'scrypt$unused', role],
      );
      await pool.query(
        `INSERT INTO identity_sessions(token_hash,user_id,auth_version,role_at_issue,expires_at)
         VALUES($1,$2,1,$3,strftime('%Y-%m-%dT%H:%M:%fZ','now','+1 hours'))`,
        [hashToken(token), id, role],
      );
      return {
        id,
        headers: {
          ...origin,
          cookie: `tk_session=${token}`,
          'x-csrf-token': csrfTokenFor(token, config.outboxEncryptionKey),
        },
      };
    }

    async function product(available: number, price = 20000) {
      const id = randomUUID();
      await pool.query(
        `INSERT INTO catalogue_products(id,sku,name,brand,series,price_paise,mrp_paise,available,published_at)
         VALUES($1,$2,'Race Car','Acme','Road',$3,$3,$4,strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
        [id, `RACE-${id.slice(0, 8)}`, price, available],
      );
      return id;
    }

    async function order(customerId: string, productId: string, status = 'paid', total = 20000) {
      const id = randomUUID();
      await pool.query(
        `INSERT INTO commerce_orders(id,customer_id,channel,status,subtotal_paise,shipping_paise,
          tax_paise,discount_paise,total_paise,address_snapshot,paid_at)
         VALUES($1,$2,'online',$3,$4,0,0,0,$4,'{}',strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
        [id, customerId, status, total],
      );
      await pool.query(
        `INSERT INTO commerce_order_items(id,order_id,product_id,sku,name,quantity,unit_price_paise,
          line_total_paise) VALUES($1,$2,$3,'RACE','Race Car',1,$4,$4)`,
        [randomUUID(), id, productId, total],
      );
      return id;
    }

    const balances = async (customerId: string) => ({
      wallet: (await pool.one<{ total: number }>(
        'SELECT COALESCE(SUM(amount_paise),0) AS total FROM commerce_wallet_entries WHERE customer_id=$1',
        [customerId],
      ))!.total,
      points: (await pool.one<{ total: number }>(
        'SELECT COALESCE(SUM(points),0) AS total FROM commerce_loyalty_entries WHERE customer_id=$1',
        [customerId],
      ))!.total,
    });
    const available = async (productId: string) =>
      (await pool.one<{ available: number }>(
        'SELECT available FROM catalogue_products WHERE id=$1',
        [productId],
      ))!.available;
    const orderStatus = async (orderId: string) =>
      (await pool.one<{ status: string }>('SELECT status FROM commerce_orders WHERE id=$1', [
        orderId,
      ]))!.status;

    async function storeCreditCancelRequest(
      customer: { id: string; headers: object },
      orderId: string,
    ) {
      const requested = await app.inject({
        method: 'POST',
        url: `/api/orders/${orderId}/requests`,
        headers: customer.headers as Record<string, string>,
        payload: {
          kind: 'cancel',
          reason: 'Please refund to store credit',
          refundPreference: 'store_credit',
        },
      });
      expect(requested.statusCode, requested.body).toBe(201);
      return requested.json().order.requests[0].id as string;
    }

    it('uses a one-use voucher only once when two checkouts redeem it at the same moment', async () => {
      const owner = await account('super_admin');
      const buyers = [await account('customer'), await account('customer')];
      const productId = await product(5);
      await pool.query('UPDATE commerce_shipping_policies SET active=0 WHERE active');
      await pool.query(
        `INSERT INTO commerce_shipping_policies(id,mode,base_paise,created_by,active,activated_at)
         VALUES($1,'flat',500,$2,1,strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
        [randomUUID(), owner.id],
      );
      const local = await createApp(pool, { ...config, paymentTestMode: true });
      try {
        const code = `RACE-${randomUUID().slice(0, 8).toUpperCase()}`;
        const created = await local.inject({
          method: 'POST',
          url: '/api/admin/vouchers',
          headers: owner.headers,
          payload: {
            code,
            kind: 'fixed',
            value: 1000,
            minimumSubtotalPaise: 10000,
            useScope: 'global_once',
            expiresAt: new Date(Date.now() + 86400000).toISOString(),
          },
        });
        expect(created.statusCode, created.body).toBe(201);
        const checkout = (buyer: { headers: Record<string, string> }) =>
          local.inject({
            method: 'POST',
            url: '/api/checkout/orders',
            headers: buyer.headers,
            payload: {
              checkoutKey: randomUUID(),
              items: [{ productId, quantity: 1 }],
              voucherCode: code,
              address: {
                recipientName: 'Race Buyer',
                phone: '9876543210',
                line1: '1 Race Street',
                city: 'Pune',
                state: 'Maharashtra',
                postalCode: '411001',
              },
            },
          });
        const results = await simultaneously(buyers.map((buyer) => () => checkout(buyer)));
        expect(
          results.map((result) => result.statusCode).sort(),
          results.map((r) => r.body).join('\n'),
        ).toEqual([201, 409]);
        const loser = results.find((result) => result.statusCode === 409)!;
        expect(['VOUCHER_USED', 'VOUCHER_UNAVAILABLE']).toContain(loser.json().error.code);
        const redemptions = await pool.query(
          `SELECT r.id FROM commerce_voucher_redemptions r JOIN commerce_vouchers v ON v.id=r.voucher_id
            WHERE v.code=$1`,
          [code],
        );
        expect(redemptions.rowCount).toBe(1);
        // The losing checkout reserved nothing: exactly one piece left the shelf.
        expect(await available(productId)).toBe(4);
      } finally {
        await local.close();
      }
    });

    it('refunds a request approved twice at once only once and restores stock once', async () => {
      const admin = await account('admin');
      const customer = await account('customer');
      const productId = await product(3);
      const orderId = await order(customer.id, productId);
      const requestId = await storeCreditCancelRequest(customer, orderId);
      const before = await balances(customer.id);
      const approve = () =>
        app.inject({
          method: 'POST',
          url: `/api/admin/order-requests/${requestId}/resolve`,
          headers: admin.headers,
          payload: { decision: 'approved', note: 'Approved twice by accident' },
        });
      const results = await simultaneously([approve, approve]);
      const codes = results.map((result) => result.statusCode).sort();
      expect(codes[0]).toBe(200);
      expect([404, 409]).toContain(codes[1]);
      expect(await orderStatus(orderId)).toBe('refunded');
      expect(
        (await pool.query('SELECT id FROM commerce_refunds WHERE order_id=$1', [orderId])).rowCount,
      ).toBe(1);
      expect(
        (await pool.query('SELECT id FROM inventory_movements WHERE product_id=$1', [productId]))
          .rowCount,
      ).toBe(1);
      expect(await available(productId)).toBe(4);
      expect((await balances(customer.id)).wallet).toBe(before.wallet + 20000);

      // Two different refunds of the full amount at once: the second exceeds the order and fails.
      const other = await order(customer.id, productId, 'delivered', 15000);
      const refund = () =>
        app.inject({
          method: 'POST',
          url: '/api/admin/refunds',
          headers: admin.headers,
          payload: {
            orderId: other,
            amountPaise: 15000,
            method: 'store_credit',
            reason: 'Full refund race',
            idempotencyKey: randomUUID(),
          },
        });
      const refunds = await simultaneously([refund, refund]);
      expect(refunds.map((result) => result.statusCode).sort()).toEqual([201, 409]);
      expect(refunds.find((result) => result.statusCode === 409)!.json().error.code).toBe(
        'REFUND_TOO_LARGE',
      );
      expect((await balances(customer.id)).wallet).toBe(before.wallet + 35000);
      expect(await orderStatus(other)).toBe('refunded');
    });

    it('never lets two wallet debits at once take store credit below zero', async () => {
      const owner = await account('super_admin');
      const customer = await account('customer');
      const adjust = (amountPaise: number) =>
        app.inject({
          method: 'POST',
          url: '/api/admin/wallet-adjustments',
          headers: owner.headers,
          payload: {
            customerId: customer.id,
            amountPaise,
            reason: 'Race adjustment',
            idempotencyKey: randomUUID(),
          },
        });
      expect((await adjust(2000)).statusCode).toBe(201);
      const debits = await simultaneously([() => adjust(-1500), () => adjust(-1500)]);
      expect(debits.map((result) => result.statusCode).sort()).toEqual([201, 409]);
      expect((await balances(customer.id)).wallet).toBe(500);
    });

    it('keeps a cancellation and a delivery step from both winning', async () => {
      const admin = await account('admin');
      const staff = await account('staff');
      const customer = await account('customer');
      const productId = await product(10);
      // 1. The customer cancels while the shop starts preparing: exactly one of them wins.
      for (let round = 0; round < 3; round++) {
        const orderId = await order(customer.id, productId);
        const [cancel, prepare] = await simultaneously([
          () =>
            app.inject({
              method: 'POST',
              url: `/api/orders/${orderId}/requests`,
              headers: customer.headers,
              payload: { kind: 'cancel', reason: 'Changed my mind' },
            }),
          () =>
            app.inject({
              method: 'POST',
              url: `/api/admin/orders/${orderId}/status`,
              headers: admin.headers,
              payload: { status: 'processing', idempotencyKey: randomUUID() },
            }),
        ]);
        const openRequests = (
          await pool.query(
            "SELECT id FROM commerce_order_requests WHERE order_id=$1 AND status='open'",
            [orderId],
          )
        ).rowCount;
        if (cancel.statusCode === 201) {
          expect(prepare.json().error.code).toBe('CANCELLATION_PENDING');
          expect(await orderStatus(orderId)).toBe('paid');
          expect(openRequests).toBe(1);
        } else {
          expect(cancel.json().error.code).toBe('REQUEST_NOT_ALLOWED');
          expect(prepare.statusCode).toBe(200);
          expect(await orderStatus(orderId)).toBe('processing');
          expect(openRequests).toBe(0);
        }
      }
      // 2. Delivery staff mark an order delivered while an admin refunds it in full: the order
      //    ends refunded and is never moved on to "delivered" after the refund.
      for (let round = 0; round < 3; round++) {
        const orderId = await order(customer.id, productId, 'out_for_delivery');
        const [delivered, refunded] = await simultaneously([
          () =>
            app.inject({
              method: 'POST',
              url: `/api/admin/orders/${orderId}/status`,
              headers: staff.headers,
              payload: { status: 'delivered', idempotencyKey: randomUUID() },
            }),
          () =>
            app.inject({
              method: 'POST',
              url: '/api/admin/refunds',
              headers: admin.headers,
              payload: {
                orderId,
                amountPaise: 20000,
                method: 'store_credit',
                reason: 'Cancelled at the door',
                idempotencyKey: randomUUID(),
              },
            }),
        ]);
        expect(refunded.statusCode, refunded.body).toBe(201);
        expect([200, 409]).toContain(delivered.statusCode);
        if (delivered.statusCode === 409)
          expect(delivered.json().error.code).toBe('INVALID_TRANSITION');
        expect(await orderStatus(orderId)).toBe('refunded');
        const timeline = (
          await pool.query<{ status: string }>(
            'SELECT status FROM commerce_order_events WHERE order_id=$1 ORDER BY created_at,rowid',
            [orderId],
          )
        ).rows.map((row) => row.status);
        expect(timeline.at(-1)).toBe('refunded');
      }
    });

    it('leaves balances, stock and the request untouched when recording a refund fails', async () => {
      const admin = await account('admin');
      const customer = await account('customer');
      const productId = await product(2);
      const orderId = await order(customer.id, productId);
      await pool.query(
        `INSERT INTO commerce_loyalty_entries(id,customer_id,order_id,points,kind,reason,source_key)
         VALUES($1,$2,$3,7,'earn','Order award',$4)`,
        [randomUUID(), customer.id, orderId, `race:${orderId}:earn`],
      );
      const requestId = await storeCreditCancelRequest(customer, orderId);
      const before = await balances(customer.id);
      // Simulate a failure late in the batch (after the refund, wallet and loyalty rows).
      await pool.query(
        `CREATE TRIGGER test_fail_restock BEFORE INSERT ON inventory_movements
         WHEN NEW.reason='Restocked after approved cancellation'
         BEGIN SELECT RAISE(ABORT, 'simulated storage failure'); END`,
      );
      try {
        const failed = await app.inject({
          method: 'POST',
          url: `/api/admin/order-requests/${requestId}/resolve`,
          headers: admin.headers,
          payload: { decision: 'approved', note: 'This attempt fails' },
        });
        expect(failed.statusCode).toBe(500);
      } finally {
        await pool.query('DROP TRIGGER test_fail_restock');
      }
      expect(await balances(customer.id)).toEqual(before);
      expect(await available(productId)).toBe(2);
      expect(await orderStatus(orderId)).toBe('paid');
      expect(
        (await pool.query('SELECT id FROM commerce_refunds WHERE order_id=$1', [orderId])).rowCount,
      ).toBe(0);
      expect(
        (await pool.one<{ status: string }>(
          'SELECT status FROM commerce_order_requests WHERE id=$1',
          [requestId],
        ))!.status,
      ).toBe('open');

      // The same failure on the refunds desk: nothing is recorded and the order stays paid.
      await pool.query(
        `CREATE TRIGGER test_fail_wallet BEFORE INSERT ON commerce_wallet_entries
         WHEN NEW.kind='refund' BEGIN SELECT RAISE(ABORT, 'simulated storage failure'); END`,
      );
      try {
        const failed = await app.inject({
          method: 'POST',
          url: '/api/admin/refunds',
          headers: admin.headers,
          payload: {
            orderId,
            amountPaise: 20000,
            method: 'store_credit',
            reason: 'This attempt fails too',
            idempotencyKey: randomUUID(),
          },
        });
        expect(failed.json().error.code).toBe('REFUND_UNAVAILABLE');
      } finally {
        await pool.query('DROP TRIGGER test_fail_wallet');
      }
      expect(await balances(customer.id)).toEqual(before);
      expect(await orderStatus(orderId)).toBe('paid');
      expect(
        (await pool.query('SELECT id FROM commerce_refunds WHERE order_id=$1', [orderId])).rowCount,
      ).toBe(0);

      // Once the fault is gone, the same approval succeeds and applies everything exactly once.
      const approved = await app.inject({
        method: 'POST',
        url: `/api/admin/order-requests/${requestId}/resolve`,
        headers: admin.headers,
        payload: { decision: 'approved', note: 'Second attempt' },
      });
      expect(approved.statusCode, approved.body).toBe(200);
      expect(await balances(customer.id)).toEqual({
        wallet: before.wallet + 20000,
        points: before.points - 7,
      });
      expect(await available(productId)).toBe(3);
    });
  });
});
