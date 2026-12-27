// Online checkout, Razorpay payments and confirmations (D1)
// Ported from server/integration.test.ts (PostgreSQL) to run against a local D1 database in
// Miniflare. Each file gets a fresh database with every migration applied.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from './app.js';
import { hashPassword } from './identity/passwords.js';
import type { ServerConfig } from './config.js';
import { assertChanges, NOW, type Db } from './db/d1.js';
import { createHttpApp } from './http/framework.js';
import { r2BindingStore, type R2BucketLike } from './platform/files.js';
import { createTestDatabase } from './test-support/d1.js';
import { reconcileRazorpayPayment, registerRazorpayWebhook } from './commerce/webhook.js';
import { sendOrderConfirmations } from './commerce/notification-worker.js';
import { expirePendingCheckouts } from './commerce/checkout.js';

// D1 serialises writes but requests still interleave, so these run truly at the same time.
const simultaneously = <T>(tasks: (() => Promise<T>)[]): Promise<T[]> =>
  Promise.all(tasks.map((task) => task()));

describe('Online checkout, Razorpay payments and confirmations (D1)', () => {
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
  const email = `buyer-${randomUUID()}@example.com`;

  beforeAll(async () => {
    harness = await createTestDatabase();
    pool = harness.db;
    app = await createApp(pool, config, {
      files: r2BindingStore((harness.env as unknown as { FILES: R2BucketLike }).FILES),
    });
    // The shared customer used by the notification and webhook tests.
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Shared Buyer',$2,$3,'customer',${NOW})`,
      [randomUUID(), email, await hashPassword('shared buyer password 123')],
    );
  }, 60000);
  afterAll(async () => {
    await app?.close();
    await harness?.dispose();
    vi.unstubAllGlobals();
  });

  it('creates checkout atomically, reuses idempotency keys and releases abandoned stock', async () => {
    const buyerId = randomUUID();
    const buyerEmail = `checkout-${randomUUID()}@example.com`;
    const password = 'checkout customer password 123';
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Checkout Buyer',$2,$3,'customer',${NOW})`,
      [buyerId, buyerEmail, await hashPassword(password)],
    );
    const productId = randomUUID();
    await pool.query(
      `INSERT INTO catalogue_products
        (id,sku,name,brand,series,price_paise,mrp_paise,available,published_at)
       VALUES($1,$2,'Checkout Car','Acme','Road',12000,12000,2,${NOW})`,
      [productId, `CHECKOUT-${randomUUID()}`],
    );
    await pool.query('UPDATE commerce_shipping_policies SET active=0 WHERE active=1');
    const policyOwner = await pool.query<{ id: string }>(
      "SELECT id FROM identity_users WHERE role='super_admin' LIMIT 1",
    );
    const ownerId = policyOwner.rows[0]?.id || buyerId;
    const policyId = randomUUID();
    await pool.query(
      `INSERT INTO commerce_shipping_policies
        (id,mode,base_paise,free_above_paise,created_by,active,activated_at)
       VALUES($1,'flat',600,NULL,$2,1,${NOW})`,
      [policyId, ownerId],
    );
    const voucherId = randomUUID();
    const voucherCode = `PAY-${randomUUID().slice(0, 8).toUpperCase()}`;
    await pool.query(
      `INSERT INTO commerce_vouchers
        (id,code,kind,value,minimum_subtotal_paise,use_scope,expires_at,created_by)
       VALUES($1,$2,'fixed',500,10000,'once_per_customer',strftime('%Y-%m-%dT%H:%M:%fZ','now','+1 day'),$3)`,
      [voucherId, voucherCode, ownerId],
    );
    const provider = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { amount: number };
      return new Response(
        JSON.stringify({
          id: `order_${randomBytes(8).toString('hex')}`,
          amount: body.amount,
          currency: 'INR',
          status: 'created',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;
    const checkoutConfig = {
      ...config,
      razorpayKeyId: 'rzp_test_checkout',
      razorpayKeySecret: 'checkout-secret',
      razorpayWebhookSecret: 'checkout-webhook-secret',
    };
    const checkoutApp = await createApp(pool, checkoutConfig, { razorpayTransport: provider });
    try {
      const login = await checkoutApp.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: origin,
        payload: { email: buyerEmail, password },
      });
      expect(login.statusCode).toBe(200);
      const headers = {
        ...origin,
        cookie: String(login.headers['set-cookie']).split(';')[0],
        'x-csrf-token': login.json().csrfToken,
      };
      const checkoutKey = randomUUID();
      const payload = {
        checkoutKey,
        items: [{ productId, quantity: 1 }],
        voucherCode,
        address: {
          recipientName: 'Checkout Buyer',
          phone: '919876543210',
          line1: '10 Collector Street',
          city: 'Hyderabad',
          state: 'Telangana',
          postalCode: '500001',
        },
      };
      const first = await checkoutApp.inject({
        method: 'POST',
        url: '/api/checkout/orders',
        headers,
        payload,
      });
      expect(first.statusCode).toBe(201);
      expect(first.json()).toMatchObject({
        subtotalPaise: 12000,
        shippingPaise: 600,
        discountPaise: 500,
        amountPaise: 12100,
        currency: 'INR',
      });
      const retry = await checkoutApp.inject({
        method: 'POST',
        url: '/api/checkout/orders',
        headers,
        payload,
      });
      expect(retry.statusCode).toBe(200);
      expect(retry.json().orderId).toBe(first.json().orderId);
      expect(provider).toHaveBeenCalledTimes(1);
      expect(
        (await pool.query('SELECT available FROM catalogue_products WHERE id=$1', [productId]))
          .rows[0].available,
      ).toBe(1);
      expect(
        (
          await pool.query('SELECT 1 FROM commerce_voucher_redemptions WHERE order_id=$1', [
            first.json().orderId,
          ])
        ).rowCount,
      ).toBe(1);
      await pool.query(
        "UPDATE commerce_orders SET payment_expires_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 second') WHERE id=$1",
        [first.json().orderId],
      );
      expect(await expirePendingCheckouts(pool)).toBe(1);
      expect(
        (await pool.query('SELECT available FROM catalogue_products WHERE id=$1', [productId]))
          .rows[0].available,
      ).toBe(2);
      expect(
        (await pool.query('SELECT status FROM commerce_orders WHERE id=$1', [first.json().orderId]))
          .rows[0].status,
      ).toBe('cancelled');
      expect(
        (
          await pool.query('SELECT 1 FROM commerce_voucher_redemptions WHERE order_id=$1', [
            first.json().orderId,
          ])
        ).rowCount,
      ).toBe(0);
    } finally {
      await checkoutApp.close();
    }

    const testCheckoutApp = await createApp(pool, { ...config, paymentTestMode: true });
    try {
      const login = await testCheckoutApp.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: origin,
        payload: { email: buyerEmail, password },
      });
      const headers = {
        ...origin,
        cookie: String(login.headers['set-cookie']).split(';')[0],
        'x-csrf-token': login.json().csrfToken,
      };
      expect(
        (await testCheckoutApp.inject({ method: 'GET', url: '/api/config' })).json().commerce,
      ).toMatchObject({ checkoutEnabled: true, paymentMode: 'test' });
      const response = await testCheckoutApp.inject({
        method: 'POST',
        url: '/api/checkout/orders',
        headers,
        payload: {
          checkoutKey: randomUUID(),
          items: [{ productId, quantity: 1 }],
          address: {
            recipientName: 'Checkout Buyer',
            phone: '919876543210',
            line1: '10 Collector Street',
            city: 'Hyderabad',
            state: 'Telangana',
            postalCode: '500001',
          },
        },
      });
      expect(response.statusCode).toBe(201);
      expect(response.json()).toMatchObject({ paymentMode: 'test', amountPaise: 12600 });
      expect(
        (
          await pool.query('SELECT status FROM commerce_orders WHERE id=$1', [
            response.json().orderId,
          ])
        ).rows[0].status,
      ).toBe('pending_payment');
      const confirmed = await testCheckoutApp.inject({
        method: 'POST',
        url: `/api/test-payments/${response.json().orderId}/success`,
        headers,
      });
      expect(confirmed.json()).toEqual({ status: 'paid', duplicate: false });
      expect(
        (
          await testCheckoutApp.inject({
            method: 'POST',
            url: `/api/test-payments/${response.json().orderId}/success`,
            headers,
          })
        ).json(),
      ).toEqual({ status: 'paid', duplicate: true });
      const paid = await pool.query<{ status: string; gateway_payment_id: string }>(
        'SELECT status,gateway_payment_id FROM commerce_orders WHERE id=$1',
        [response.json().orderId],
      );
      expect(paid.rows[0].status).toBe('paid');
      expect(paid.rows[0].gateway_payment_id).toMatch(/^test_pay_/);
      expect(
        (
          await pool.query(
            "SELECT 1 FROM commerce_payments WHERE order_id=$1 AND provider='test' AND status='captured'",
            [response.json().orderId],
          )
        ).rowCount,
      ).toBe(1);
      expect(
        (
          await pool.query(
            "SELECT 1 FROM commerce_order_events WHERE order_id=$1 AND status='paid'",
            [response.json().orderId],
          )
        ).rowCount,
      ).toBe(1);
      expect(
        (
          await pool.query('SELECT 1 FROM commerce_notification_outbox WHERE order_id=$1', [
            response.json().orderId,
          ])
        ).rowCount,
      ).toBe(1);
      await pool.query('DELETE FROM commerce_notification_outbox WHERE order_id=$1', [
        response.json().orderId,
      ]);
      for (const action of ['failure', 'cancel'] as const) {
        const pending = await testCheckoutApp.inject({
          method: 'POST',
          url: '/api/checkout/orders',
          headers,
          payload: {
            checkoutKey: randomUUID(),
            items: [{ productId, quantity: 1 }],
            address: {
              recipientName: 'Checkout Buyer',
              phone: '919876543210',
              line1: '10 Collector Street',
              city: 'Hyderabad',
              state: 'Telangana',
              postalCode: '500001',
            },
          },
        });
        expect(pending.statusCode).toBe(201);
        expect(
          (await pool.query('SELECT available FROM catalogue_products WHERE id=$1', [productId]))
            .rows[0].available,
        ).toBe(0);
        const resolved = await testCheckoutApp.inject({
          method: 'POST',
          url: `/api/test-payments/${pending.json().orderId}/${action}`,
          headers,
        });
        expect(resolved.json()).toEqual({ status: 'cancelled', duplicate: false });
        expect(
          (
            await pool.query(
              "SELECT status FROM commerce_payments WHERE order_id=$1 AND provider='test'",
              [pending.json().orderId],
            )
          ).rows[0].status,
        ).toBe(action === 'failure' ? 'failed' : 'cancelled');
        expect(
          (await pool.query('SELECT available FROM catalogue_products WHERE id=$1', [productId]))
            .rows[0].available,
        ).toBe(1);
        expect(
          (
            await testCheckoutApp.inject({
              method: 'POST',
              url: `/api/test-payments/${pending.json().orderId}/${action}`,
              headers,
            })
          ).json().duplicate,
        ).toBe(true);
      }
    } finally {
      await testCheckoutApp.close();
    }
  });

  it('opens the provider payment without holding stock locks and releases stock when it fails', async () => {
    const buyerId = randomUUID();
    const buyerEmail = `slow-checkout-${randomUUID()}@example.com`;
    const password = 'slow checkout password 123';
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Slow Checkout Buyer',$2,$3,'customer',${NOW})`,
      [buyerId, buyerEmail, await hashPassword(password)],
    );
    const productId = randomUUID();
    await pool.query(
      `INSERT INTO catalogue_products
        (id,sku,name,brand,series,price_paise,mrp_paise,available,published_at)
       VALUES($1,$2,'Slow Checkout Car','Acme','Road',12000,12000,3,${NOW})`,
      [productId, `SLOW-${randomUUID()}`],
    );
    await pool.query('UPDATE commerce_shipping_policies SET active=0 WHERE active=1');
    await pool.query(
      `INSERT INTO commerce_shipping_policies
        (id,mode,base_paise,free_above_paise,created_by,active,activated_at)
       VALUES($1,'flat',600,NULL,$2,1,${NOW})`,
      [randomUUID(), buyerId],
    );
    let mode: 'slow' | 'fail' | 'ok' = 'slow';
    let release!: () => void;
    let calledResolve!: () => void;
    const called = new Promise<void>((resolve) => (calledResolve = resolve));
    const provider = vi.fn(async (_url: string, init: RequestInit) => {
      if (mode === 'fail') return new Response('{}', { status: 500 });
      if (mode === 'slow') {
        calledResolve();
        await new Promise<void>((resolve) => (release = resolve));
      }
      const body = JSON.parse(String(init.body)) as { amount: number };
      return new Response(
        JSON.stringify({
          id: `order_${randomBytes(8).toString('hex')}`,
          amount: body.amount,
          currency: 'INR',
          status: 'created',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;
    const checkoutApp = await createApp(
      pool,
      {
        ...config,
        razorpayKeyId: 'rzp_test_slow',
        razorpayKeySecret: 'slow-secret',
        razorpayWebhookSecret: 'slow-webhook-secret',
      },
      { razorpayTransport: provider },
    );
    try {
      const login = await checkoutApp.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: origin,
        payload: { email: buyerEmail, password },
      });
      const headers = {
        ...origin,
        cookie: String(login.headers['set-cookie']).split(';')[0],
        'x-csrf-token': login.json().csrfToken,
      };
      const order = (checkoutKey: string) =>
        checkoutApp.inject({
          method: 'POST',
          url: '/api/checkout/orders',
          headers,
          payload: {
            checkoutKey,
            items: [{ productId, quantity: 1 }],
            address: {
              recipientName: 'Slow Buyer',
              phone: '919876543210',
              line1: '10 Collector Street',
              city: 'Hyderabad',
              state: 'Telangana',
              postalCode: '500001',
            },
          },
        });
      const available = async () =>
        (await pool.query('SELECT available FROM catalogue_products WHERE id=$1', [productId]))
          .rows[0].available;

      // While the provider is still answering, the reservation has already committed and the
      // product row is free for the counter desk (a write to it commits straight away).
      const slow = order(randomUUID());
      await called;
      const probe = await pool.batch([
        {
          sql: 'UPDATE catalogue_products SET updated_at=updated_at WHERE id=?1',
          params: [productId],
        },
      ]);
      expect(probe[0].rowCount).toBe(1);
      expect(await available()).toBe(2);
      release();
      expect((await slow).statusCode).toBe(201);

      // The provider refuses: the reservation is released at once, not after 15 minutes.
      mode = 'fail';
      const failedKey = randomUUID();
      const failed = await order(failedKey);
      expect(failed.statusCode).toBe(503);
      expect(failed.json().error.code).toBe('CHECKOUT_RESTART');
      expect(await available()).toBe(2);
      // Retrying the released attempt asks for a fresh checkout instead of reusing it.
      mode = 'ok';
      const callsBefore = (provider as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
      expect((await order(failedKey)).json().error.code).toBe('CHECKOUT_RESTART');
      expect((provider as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBe(
        callsBefore,
      );
      const fresh = await order(randomUUID());
      expect(fresh.statusCode).toBe(201);
      expect(await available()).toBe(1);
      const statuses = await pool.query<{ status: string }>(
        `SELECT o.status FROM commerce_orders o JOIN commerce_order_items i ON i.order_id=o.id
          WHERE i.product_id=$1 ORDER BY o.created_at`,
        [productId],
      );
      expect(statuses.rows.map((row) => row.status)).toEqual([
        'pending_payment',
        'cancelled',
        'pending_payment',
      ]);
    } finally {
      await checkoutApp.close();
    }
  });

  it('sends an opted-in WhatsApp confirmation through the approved template contract', async () => {
    const customer = await pool.query<{ id: string }>(
      'SELECT id FROM identity_users WHERE email=$1',
      [email],
    );
    const orderId = randomUUID();
    await pool.query(
      `INSERT INTO commerce_orders(id,customer_id,channel,status,subtotal_paise,
        shipping_paise,tax_paise,discount_paise,total_paise,address_snapshot,whatsapp_opt_in)
       VALUES($1,$2,'online','paid',12000,500,0,0,12500,$3,true)`,
      [orderId, customer.rows[0].id, JSON.stringify({ phone: '+91 98765 43210' })],
    );
    await pool.query(
      `INSERT INTO commerce_notification_outbox(id,order_id,kind)
       VALUES($1,$2,'whatsapp_payment_confirmed')`,
      [randomUUID(), orderId],
    );
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const transport = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ messages: [{ id: 'wamid.test-1' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    expect(
      await sendOrderConfirmations(
        pool,
        {
          ...config,
          resendApiKey: undefined,
          emailFrom: undefined,
          metaWhatsAppToken: 'meta-test-token',
          metaWhatsAppPhoneNumberId: '1234567890',
          metaWhatsAppTemplateName: 'tiny_kars_payment_confirmed',
          metaWhatsAppTemplateLanguage: 'en',
          metaGraphApiVersion: 'v24.0',
        },
        transport,
      ),
    ).toBe(1);
    expect(calls[0].url).toBe('https://graph.facebook.com/v24.0/1234567890/messages');
    expect(calls[0].body).toMatchObject({
      messaging_product: 'whatsapp',
      to: '919876543210',
      type: 'template',
      template: { name: 'tiny_kars_payment_confirmed' },
    });
    expect(
      (
        await pool.query(
          'SELECT status,provider_id FROM commerce_notification_outbox WHERE order_id=$1',
          [orderId],
        )
      ).rows[0],
    ).toEqual({ status: 'sent', provider_id: 'wamid.test-1' });
  });

  it('confirms a paid checkout from the signed browser callback and lists late payments for review', async () => {
    const password = 'payment review password 123';
    const hash = await hashPassword(password);
    const buyerId = randomUUID();
    const adminId = randomUUID();
    const buyerEmail = `confirm-buyer-${randomUUID()}@example.com`;
    const adminEmail = `confirm-admin-${randomUUID()}@example.com`;
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Confirm Buyer',$2,$5,'customer',${NOW}),($3,'Confirm Admin',$4,$5,'admin',${NOW})`,
      [buyerId, buyerEmail, adminId, adminEmail, hash],
    );
    const keySecret = 'confirm-secret';
    const paidOrder = randomUUID();
    const lateOrder = randomUUID();
    const paidGateway = `order_${randomBytes(8).toString('hex')}`;
    const lateGateway = `order_${randomBytes(8).toString('hex')}`;
    const paidPayment = `pay_${randomBytes(8).toString('hex')}`;
    const latePayment = `pay_${randomBytes(8).toString('hex')}`;
    await pool.query(
      `INSERT INTO commerce_orders(id,customer_id,channel,status,subtotal_paise,
       shipping_paise,tax_paise,discount_paise,total_paise,gateway_order_id)
       VALUES($1,$3,'online','pending_payment',12000,500,0,0,12500,$2),
             ($4,$3,'online','cancelled',12000,500,0,0,12500,$5)`,
      [paidOrder, paidGateway, buyerId, lateOrder, lateGateway],
    );
    const payments: Record<string, string> = {
      [paidPayment]: paidGateway,
      [latePayment]: lateGateway,
    };
    const transport = vi.fn(async (input: string | URL | Request) => {
      const id = new URL(String(input)).pathname.split('/').pop()!;
      return new Response(
        JSON.stringify({
          id,
          order_id: payments[id],
          amount: 12500,
          currency: 'INR',
          status: 'captured',
          captured: true,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;
    const paymentApp = await createApp(
      pool,
      {
        ...config,
        razorpayKeyId: 'rzp_test_confirm',
        razorpayKeySecret: keySecret,
        razorpayWebhookSecret: 'confirm-webhook-secret',
      },
      { razorpayTransport: transport },
    );
    try {
      const headersFor = async (loginEmail: string) => {
        const login = await paymentApp.inject({
          method: 'POST',
          url: '/api/auth/login',
          headers: origin,
          payload: { email: loginEmail, password },
        });
        return {
          ...origin,
          cookie: String(login.headers['set-cookie']).split(';')[0],
          'x-csrf-token': login.json().csrfToken,
        };
      };
      const buyer = await headersFor(buyerEmail);
      const admin = await headersFor(adminEmail);
      const sign = (gateway: string, payment: string) =>
        createHmac('sha256', keySecret).update(`${gateway}|${payment}`).digest('hex');
      const confirm = (order: string, gateway: string, payment: string, signature: string) =>
        paymentApp.inject({
          method: 'POST',
          url: `/api/checkout/orders/${order}/confirm`,
          headers: buyer,
          payload: { paymentId: payment, providerOrderId: gateway, signature },
        });

      // A forged callback is rejected; the genuine one marks the order paid immediately.
      const forged = await confirm(paidOrder, paidGateway, paidPayment, 'ab'.repeat(32));
      expect(forged.statusCode).toBe(400);
      const genuine = await confirm(
        paidOrder,
        paidGateway,
        paidPayment,
        sign(paidGateway, paidPayment),
      );
      expect(genuine.statusCode, genuine.body).toBe(200);
      expect(genuine.json()).toMatchObject({ status: 'paid', outcome: 'paid' });
      const again = await confirm(
        paidOrder,
        paidGateway,
        paidPayment,
        sign(paidGateway, paidPayment),
      );
      expect(again.json()).toMatchObject({ status: 'paid' });

      // A payment for an order that already expired is never applied, but staff can see it.
      const late = await confirm(
        lateOrder,
        lateGateway,
        latePayment,
        sign(lateGateway, latePayment),
      );
      expect(late.json()).toMatchObject({ status: 'cancelled', outcome: 'requires_review' });
      const reviews = await paymentApp.inject({
        method: 'GET',
        url: '/api/admin/payment-reviews',
        headers: admin,
      });
      expect(reviews.statusCode).toBe(200);
      const review = (
        reviews.json().items as { key: string; paymentId: string; orderStatus: string }[]
      ).find((item) => item.paymentId === latePayment);
      expect(review).toMatchObject({ orderStatus: 'cancelled' });
      expect(
        (
          await paymentApp.inject({
            method: 'GET',
            url: '/api/admin/payment-reviews',
            headers: buyer,
          })
        ).statusCode,
      ).toBe(403);
      const dashboard = async () =>
        (
          await paymentApp.inject({ method: 'GET', url: '/api/admin/dashboard', headers: admin })
        ).json().paymentReviews as number;
      const open = await dashboard();
      expect(open).toBeGreaterThanOrEqual(1);
      const resolve = () =>
        paymentApp.inject({
          method: 'POST',
          url: `/api/admin/payment-reviews/${review!.key}/resolve`,
          headers: admin,
          payload: { note: 'Refunded in the Razorpay dashboard' },
        });
      expect((await resolve()).statusCode).toBe(201);
      expect((await resolve()).statusCode).toBe(409);
      expect(await dashboard()).toBe(open - 1);
      const resolved = await paymentApp.inject({
        method: 'GET',
        url: '/api/admin/payment-reviews?resolved=true',
        headers: admin,
      });
      expect(
        (resolved.json().items as { paymentId: string; resolution: { note: string } }[]).find(
          (item) => item.paymentId === latePayment,
        )?.resolution.note,
      ).toBe('Refunded in the Razorpay dashboard');
    } finally {
      await paymentApp.close();
    }
  });

  it('reconciles only signed captured Razorpay payments and handles retries safely', async () => {
    await pool.query('DELETE FROM commerce_notification_outbox');
    const customer = await pool.query<{ id: string }>(
      'SELECT id FROM identity_users WHERE email=$1',
      [email],
    );
    const orderId = randomUUID();
    const gatewayOrderId = `order_${randomBytes(8).toString('hex')}`;
    const paymentId = `pay_${randomBytes(8).toString('hex')}`;
    await pool.query(
      `INSERT INTO commerce_orders(id,customer_id,channel,status,subtotal_paise,
       shipping_paise,tax_paise,discount_paise,total_paise,gateway_order_id)
       VALUES($1,$2,'online','pending_payment',12000,500,0,0,12500,$3)`,
      [orderId, customer.rows[0].id, gatewayOrderId],
    );
    let amount = 12500;
    let providerFails = false;
    const transport = vi.fn(async () => {
      if (providerFails) return new Response('{}', { status: 503 });
      return new Response(
        JSON.stringify({
          id: paymentId,
          order_id: gatewayOrderId,
          amount,
          currency: 'INR',
          status: 'captured',
          captured: true,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;
    const webhookApp = createHttpApp();
    const webhookConfig = {
      ...config,
      razorpayKeyId: 'rzp_test_example',
      razorpayKeySecret: 'test-secret',
      razorpayWebhookSecret: 'webhook-secret',
    };
    await registerRazorpayWebhook(webhookApp.instance, pool, webhookConfig, transport);
    const event = JSON.stringify({
      event: 'payment.captured',
      payload: { payment: { entity: { id: paymentId, order_id: gatewayOrderId } } },
    });
    const signed = (body: string) => ({
      'content-type': 'application/json',
      'x-razorpay-signature': createHmac('sha256', webhookConfig.razorpayWebhookSecret)
        .update(body)
        .digest('hex'),
    });
    const send = (body: string, signature = signed(body)) =>
      webhookApp.inject({
        method: 'POST',
        url: '/api/webhooks/razorpay',
        headers: signature,
        payload: body,
      });
    try {
      expect(
        (await send(event, { ...signed(event), 'x-razorpay-signature': 'bad' })).statusCode,
      ).toBe(401);
      expect(transport).not.toHaveBeenCalled();
      providerFails = true;
      expect((await send(event)).statusCode).toBe(503);
      expect(
        (await pool.query('SELECT status FROM commerce_orders WHERE id=$1', [orderId])).rows[0]
          .status,
      ).toBe('pending_payment');
      providerFails = false;
      amount = 12000;
      expect((await send(event)).statusCode).toBe(200);
      expect(
        (await pool.query('SELECT status FROM commerce_orders WHERE id=$1', [orderId])).rows[0]
          .status,
      ).toBe('pending_payment');
      const review = await pool.query(
        'SELECT outcome FROM commerce_payment_events WHERE order_id=$1',
        [orderId],
      );
      expect(review.rows[0].outcome).toBe('requires_review');
      // A later valid provider event can still settle the order after the mismatch is resolved.
      amount = 12500;
      const retryEvent = JSON.stringify({ ...JSON.parse(event), created_at: Date.now() });
      expect((await send(retryEvent)).statusCode).toBe(200);
      expect((await send(retryEvent)).json()).toMatchObject({ accepted: true, duplicate: true });
      const settled = await pool.query(
        'SELECT status,gateway_payment_id,paid_at FROM commerce_orders WHERE id=$1',
        [orderId],
      );
      expect(settled.rows[0].status).toBe('paid');
      expect(settled.rows[0].gateway_payment_id).toBe(paymentId);
      expect(settled.rows[0].paid_at).toBeTruthy();
      expect(
        (
          await pool.query(
            "SELECT 1 FROM commerce_order_events WHERE order_id=$1 AND status='paid'",
            [orderId],
          )
        ).rowCount,
      ).toBe(1);
      const notices = await pool.query<{ id: string; status: string }>(
        'SELECT id,status FROM commerce_notification_outbox WHERE order_id=$1',
        [orderId],
      );
      expect(notices.rows).toHaveLength(1);
      expect(notices.rows[0].status).toBe('pending');
      const mailTransport = vi.fn(async (_url: string, init: RequestInit) => {
        const mail = JSON.parse(String(init.body)) as { to: string[]; text: string };
        expect(mail.to).toEqual([email]);
        expect(mail.text).toContain(orderId);
        expect(mail.text).toContain('₹125.00');
        return new Response(JSON.stringify({ id: 'email_provider_1' }), { status: 200 });
      }) as unknown as typeof fetch;
      expect(await sendOrderConfirmations(pool, webhookConfig, mailTransport)).toBe(1);
      expect(await sendOrderConfirmations(pool, webhookConfig, mailTransport)).toBe(0);
      expect(
        (
          await pool.query('SELECT status FROM commerce_notification_outbox WHERE order_id=$1', [
            orderId,
          ])
        ).rows[0].status,
      ).toBe('sent');
    } finally {
      await webhookApp.close();
    }
  });
  // ---------------------------------------------------------------------------------------------
  // D1 concurrency and rollback: the PostgreSQL version relied on row locks and transactions;
  // these prove the atomic batches keep the same guarantees.
  // ---------------------------------------------------------------------------------------------
  const shopperPassword = 'race shopper password 123';
  const address = {
    recipientName: 'Race Buyer',
    phone: '919876543210',
    line1: '10 Collector Street',
    city: 'Hyderabad',
    state: 'Telangana',
    postalCode: '500001',
  };
  const newCustomer = async (label: string) => {
    const id = randomUUID();
    const customerEmail = `${label}-${randomUUID()}@example.com`;
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,$2,$3,$4,'customer',${NOW})`,
      [id, `Race ${label}`, customerEmail, await hashPassword(shopperPassword)],
    );
    return { id, email: customerEmail };
  };
  const loginAs = async (target: Awaited<ReturnType<typeof createApp>>, loginEmail: string) => {
    const login = await target.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: origin,
      payload: { email: loginEmail, password: shopperPassword },
    });
    expect(login.statusCode, login.body).toBe(200);
    return {
      ...origin,
      cookie: String(login.headers['set-cookie']).split(';')[0],
      'x-csrf-token': login.json().csrfToken as string,
    };
  };
  const activeShipping = async (ownerId: string) => {
    await pool.query('UPDATE commerce_shipping_policies SET active=0 WHERE active=1');
    await pool.query(
      `INSERT INTO commerce_shipping_policies
        (id,mode,base_paise,free_above_paise,created_by,active,activated_at)
       VALUES($1,'flat',600,NULL,$2,1,${NOW})`,
      [randomUUID(), ownerId],
    );
  };
  /** A published, piece-tracked product with `pieces` physical cars in the store. */
  const newPieceProduct = async (pieces: number) => {
    const productId = randomUUID();
    await pool.query(
      `INSERT INTO catalogue_products
        (id,sku,name,brand,series,price_paise,mrp_paise,available,published_at,serial_tracking)
       VALUES($1,$2,'Last Piece Car','Acme','Road',12000,12000,$3,${NOW},1)`,
      [productId, `PIECE-${randomUUID()}`, pieces],
    );
    const unitIds: string[] = [];
    for (let index = 0; index < pieces; index++) {
      const unitId = randomUUID();
      unitIds.push(unitId);
      await pool.query('INSERT INTO inventory_units(id,product_id,serial_code) VALUES($1,$2,$3)', [
        unitId,
        productId,
        `SER-${randomUUID()}`,
      ]);
    }
    return { productId, unitIds };
  };
  const placeOrder = (
    target: Awaited<ReturnType<typeof createApp>>,
    headers: Record<string, string>,
    productId: string,
    checkoutKey = randomUUID(),
  ) =>
    target.inject({
      method: 'POST',
      url: '/api/checkout/orders',
      headers,
      payload: { checkoutKey, items: [{ productId, quantity: 1 }], address },
    });
  const one = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
    (await pool.query<T>(text, params)).rows[0];
  const count = async (text: string, params: unknown[] = []) =>
    Number((await one<{ n: number }>(`SELECT count(*) AS n FROM (${text})`, params)).n);

  it('lets exactly one of two shoppers buying the last piece at the same moment hold it', async () => {
    const first = await newCustomer('race-a');
    const second = await newCustomer('race-b');
    await activeShipping(first.id);
    const { productId, unitIds } = await newPieceProduct(1);
    const testApp = await createApp(pool, { ...config, paymentTestMode: true });
    try {
      const [headersA, headersB] = [
        await loginAs(testApp, first.email),
        await loginAs(testApp, second.email),
      ];
      const results = await simultaneously([
        () => placeOrder(testApp, headersA, productId),
        () => placeOrder(testApp, headersB, productId),
      ]);
      const statuses = results.map((result) => result.statusCode).sort();
      expect(statuses).toEqual([201, 409]);
      const winner = results.find((result) => result.statusCode === 201)!;
      const loser = results.find((result) => result.statusCode === 409)!;
      expect(loser.json().error.code).toBe('INSUFFICIENT_STOCK');
      const unit = await one<{ state: string; sale_reference: string }>(
        'SELECT state,sale_reference FROM inventory_units WHERE id=$1',
        [unitIds[0]],
      );
      expect(unit).toEqual({ state: 'reserved', sale_reference: winner.json().orderId });
      expect(
        (
          await one<{ available: number }>('SELECT available FROM catalogue_products WHERE id=$1', [
            productId,
          ])
        ).available,
      ).toBe(0);
      // The loser's batch rolled back completely: no order, item, movement or reservation.
      expect(
        await count('SELECT 1 FROM commerce_order_items WHERE product_id=$1', [productId]),
      ).toBe(1);
      expect(
        await count(
          "SELECT 1 FROM inventory_movements WHERE product_id=$1 AND reason='Reserved for online checkout'",
          [productId],
        ),
      ).toBe(1);
      expect(
        await count('SELECT 1 FROM commerce_orders WHERE customer_id IN ($1,$2)', [
          first.id,
          second.id,
        ]),
      ).toBe(1);
      // Paying for the winning order sells that piece exactly once.
      const winnerCustomer = await one<{ customer_id: string }>(
        'SELECT customer_id FROM commerce_orders WHERE id=$1',
        [winner.json().orderId],
      );
      const winnerHeaders = winnerCustomer.customer_id === first.id ? headersA : headersB;
      const paid = await testApp.inject({
        method: 'POST',
        url: `/api/test-payments/${winner.json().orderId}/success`,
        headers: winnerHeaders,
      });
      expect(paid.json()).toEqual({ status: 'paid', duplicate: false });
      expect(
        await one('SELECT state,sold_via,sold_price_paise FROM inventory_units WHERE id=$1', [
          unitIds[0],
        ]),
      ).toEqual({ state: 'sold', sold_via: 'website', sold_price_paise: 12000 });
      expect(
        await count('SELECT 1 FROM commerce_order_item_units WHERE unit_id=$1', [unitIds[0]]),
      ).toBe(1);
    } finally {
      await testApp.close();
    }
  });

  it('confirms a payment once when the same webhook arrives twice at the same moment', async () => {
    const buyer = await newCustomer('webhook-race');
    const { productId, unitIds } = await newPieceProduct(1);
    const orderId = randomUUID();
    const gatewayOrderId = `order_${randomBytes(8).toString('hex')}`;
    const paymentId = `pay_${randomBytes(8).toString('hex')}`;
    await pool.batch([
      {
        sql: `INSERT INTO commerce_orders(id,customer_id,channel,status,subtotal_paise,
                shipping_paise,tax_paise,discount_paise,total_paise,gateway_order_id)
              VALUES(?1,?2,'online','pending_payment',12000,500,0,0,12500,?3)`,
        params: [orderId, buyer.id, gatewayOrderId],
      },
      {
        sql: `INSERT INTO commerce_order_items(id,order_id,product_id,sku,name,quantity,unit_price_paise,line_total_paise)
              VALUES(?1,?2,?3,'PIECE','Last Piece Car',1,12000,12000)`,
        params: [randomUUID(), orderId, productId],
      },
      {
        sql: `UPDATE inventory_units SET state='reserved',sale_reference=?2 WHERE id=?1`,
        params: [unitIds[0], orderId],
      },
      { sql: 'UPDATE catalogue_products SET available=0 WHERE id=?1', params: [productId] },
    ]);
    const transport = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: paymentId,
            order_id: gatewayOrderId,
            amount: 12500,
            currency: 'INR',
            status: 'captured',
            captured: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    ) as unknown as typeof fetch;
    const hookConfig = {
      ...config,
      razorpayKeyId: 'rzp_test_race',
      razorpayKeySecret: 'race-secret',
      razorpayWebhookSecret: 'race-webhook-secret',
    };
    const hookApp = createHttpApp();
    await registerRazorpayWebhook(hookApp.instance, pool, hookConfig, transport);
    const event = JSON.stringify({
      event: 'payment.captured',
      payload: { payment: { entity: { id: paymentId, order_id: gatewayOrderId } } },
    });
    const deliver = () =>
      hookApp.inject({
        method: 'POST',
        url: '/api/webhooks/razorpay',
        headers: {
          'content-type': 'application/json',
          'x-razorpay-signature': createHmac('sha256', hookConfig.razorpayWebhookSecret)
            .update(event)
            .digest('hex'),
        },
        payload: event,
      });
    try {
      // Two identical deliveries and the browser callback (a different event key) at once.
      const [a, b, callback] = await simultaneously<unknown>([
        deliver,
        deliver,
        () =>
          reconcileRazorpayPayment(pool, hookConfig, transport, {
            paymentId,
            providerOrderId: gatewayOrderId,
            eventKey: 'c'.repeat(64),
          }),
      ]);
      const deliveries = [a, b] as Awaited<ReturnType<typeof deliver>>[];
      expect(deliveries.map((response) => response.statusCode)).toEqual([200, 200]);
      expect(['paid', 'duplicate']).toContain((callback as { outcome: string }).outcome);
      expect(
        await one('SELECT status,gateway_payment_id FROM commerce_orders WHERE id=$1', [orderId]),
      ).toEqual({
        status: 'paid',
        gateway_payment_id: paymentId,
      });
      expect(
        await count("SELECT 1 FROM commerce_order_events WHERE order_id=$1 AND status='paid'", [
          orderId,
        ]),
      ).toBe(1);
      expect(
        await count("SELECT 1 FROM commerce_payments WHERE order_id=$1 AND status='captured'", [
          orderId,
        ]),
      ).toBe(1);
      // One confirmation job, however many deliveries.
      expect(
        await count('SELECT 1 FROM commerce_notification_outbox WHERE order_id=$1', [orderId]),
      ).toBe(1);
      expect(
        await count("SELECT 1 FROM commerce_payment_events WHERE order_id=$1 AND outcome='paid'", [
          orderId,
        ]),
      ).toBe(1);
      expect(
        await count(
          "SELECT 1 FROM commerce_payment_events WHERE order_id=$1 AND outcome='requires_review'",
          [orderId],
        ),
      ).toBe(0);
      expect(await one('SELECT state FROM inventory_units WHERE id=$1', [unitIds[0]])).toEqual({
        state: 'sold',
      });
      expect(
        await count('SELECT 1 FROM commerce_order_item_units WHERE unit_id=$1', [unitIds[0]]),
      ).toBe(1);
      // A later redelivery is a replay and changes nothing.
      expect((await deliver()).json()).toEqual({ accepted: true, duplicate: true });
      expect(
        await count("SELECT 1 FROM commerce_order_events WHERE order_id=$1 AND status='paid'", [
          orderId,
        ]),
      ).toBe(1);
    } finally {
      await hookApp.close();
    }
  });

  it('rolls an interrupted payment confirmation back completely', async () => {
    const buyer = await newCustomer('interrupted');
    const { productId, unitIds } = await newPieceProduct(1);
    const orderId = randomUUID();
    const gatewayOrderId = `order_${randomBytes(8).toString('hex')}`;
    const paymentId = `pay_${randomBytes(8).toString('hex')}`;
    await pool.batch([
      {
        sql: `INSERT INTO commerce_orders(id,customer_id,channel,status,subtotal_paise,
                shipping_paise,tax_paise,discount_paise,total_paise,gateway_order_id)
              VALUES(?1,?2,'online','pending_payment',12000,500,0,0,12500,?3)`,
        params: [orderId, buyer.id, gatewayOrderId],
      },
      {
        sql: `INSERT INTO commerce_order_items(id,order_id,product_id,sku,name,quantity,unit_price_paise,line_total_paise)
              VALUES(?1,?2,?3,'PIECE','Last Piece Car',1,12000,12000)`,
        params: [randomUUID(), orderId, productId],
      },
      {
        sql: `UPDATE inventory_units SET state='reserved',sale_reference=?2 WHERE id=?1`,
        params: [unitIds[0], orderId],
      },
      {
        sql: `INSERT INTO commerce_payments(id,order_id,provider,amount_paise,status,source_key)
              VALUES(?1,?2,'razorpay',12500,'pending',?3)`,
        params: [randomUUID(), orderId, `payment-order:${orderId}`],
      },
    ]);
    // An invalid row the confirmation will collide with near the END of its batch: the paid
    // order event's source key is already taken (by a row on another order).
    const blocker = randomUUID();
    await pool.query(
      `INSERT INTO commerce_orders(id,customer_id,channel,status,subtotal_paise,
         shipping_paise,tax_paise,discount_paise,total_paise)
       VALUES($1,$2,'online','cancelled',100,0,0,0,100)`,
      [blocker, buyer.id],
    );
    await pool.query(
      `INSERT INTO commerce_order_events(id,order_id,status,note,source_key)
       VALUES($1,$2,'cancelled','blocker',$3)`,
      [randomUUID(), blocker, `razorpay:${paymentId}`],
    );
    const transport = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: paymentId,
            order_id: gatewayOrderId,
            amount: 12500,
            currency: 'INR',
            status: 'captured',
            captured: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    ) as unknown as typeof fetch;
    const hookConfig = {
      ...config,
      razorpayKeyId: 'rzp_test_interrupt',
      razorpayKeySecret: 'interrupt-secret',
      razorpayWebhookSecret: 'interrupt-webhook-secret',
    };
    await expect(
      reconcileRazorpayPayment(pool, hookConfig, transport, {
        paymentId,
        providerOrderId: gatewayOrderId,
        eventKey: 'd'.repeat(64),
      }),
    ).rejects.toThrow();
    // Nothing from the failed batch is visible: order, payment, piece, jobs and events unchanged.
    expect(
      await one('SELECT status,gateway_payment_id,paid_at FROM commerce_orders WHERE id=$1', [
        orderId,
      ]),
    ).toEqual({ status: 'pending_payment', gateway_payment_id: null, paid_at: null });
    expect(
      await one('SELECT status,provider_payment_id FROM commerce_payments WHERE order_id=$1', [
        orderId,
      ]),
    ).toEqual({
      status: 'pending',
      provider_payment_id: null,
    });
    expect(
      await one('SELECT state,sale_reference,sold_at FROM inventory_units WHERE id=$1', [
        unitIds[0],
      ]),
    ).toEqual({
      state: 'reserved',
      sale_reference: orderId,
      sold_at: null,
    });
    expect(
      await count('SELECT 1 FROM commerce_order_item_units WHERE unit_id=$1', [unitIds[0]]),
    ).toBe(0);
    expect(
      await count('SELECT 1 FROM commerce_notification_outbox WHERE order_id=$1', [orderId]),
    ).toBe(0);
    expect(await count('SELECT 1 FROM commerce_order_events WHERE order_id=$1', [orderId])).toBe(0);
    expect(
      await count('SELECT 1 FROM commerce_payment_events WHERE body_sha256=$1', ['d'.repeat(64)]),
    ).toBe(0);
  });

  it('cancels a failed payment attempt completely and lets the shopper retry and pay', async () => {
    const buyer = await newCustomer('retry');
    await activeShipping(buyer.id);
    const { productId, unitIds } = await newPieceProduct(1);
    const testApp = await createApp(pool, { ...config, paymentTestMode: true });
    try {
      const headers = await loginAs(testApp, buyer.email);
      const attempt = await placeOrder(testApp, headers, productId);
      expect(attempt.statusCode).toBe(201);
      const failed = await testApp.inject({
        method: 'POST',
        url: `/api/test-payments/${attempt.json().orderId}/failure`,
        headers,
      });
      expect(failed.json()).toEqual({ status: 'cancelled', duplicate: false });
      expect(
        await one('SELECT state,sale_reference FROM inventory_units WHERE id=$1', [unitIds[0]]),
      ).toEqual({
        state: 'available',
        sale_reference: null,
      });
      // Paying the failed attempt afterwards is refused: it was released.
      const late = await testApp.inject({
        method: 'POST',
        url: `/api/test-payments/${attempt.json().orderId}/success`,
        headers,
      });
      expect(late.statusCode).toBe(409);
      expect(late.json().error.code).toBe('PAYMENT_ALREADY_RESOLVED');
      // The retry reserves the same piece again and pays for it.
      const retry = await placeOrder(testApp, headers, productId);
      expect(retry.statusCode).toBe(201);
      const [paid, paidAgain] = await simultaneously([
        () =>
          testApp.inject({
            method: 'POST',
            url: `/api/test-payments/${retry.json().orderId}/success`,
            headers,
          }),
        () =>
          testApp.inject({
            method: 'POST',
            url: `/api/test-payments/${retry.json().orderId}/success`,
            headers,
          }),
      ]);
      expect([paid.json().duplicate, paidAgain.json().duplicate].sort()).toEqual([false, true]);
      expect(
        await one('SELECT available FROM catalogue_products WHERE id=$1', [productId]),
      ).toEqual({ available: 0 });
      expect(
        await one('SELECT state,sale_reference FROM inventory_units WHERE id=$1', [unitIds[0]]),
      ).toEqual({
        state: 'sold',
        sale_reference: retry.json().orderId,
      });
      const payments = await pool.query<{ order_id: string; status: string }>(
        `SELECT order_id,status FROM commerce_payments WHERE order_id IN ($1,$2) ORDER BY status`,
        [attempt.json().orderId, retry.json().orderId],
      );
      expect(payments.rows).toEqual([
        { order_id: retry.json().orderId, status: 'captured' },
        { order_id: attempt.json().orderId, status: 'failed' },
      ]);
      expect(
        await count("SELECT 1 FROM commerce_order_events WHERE order_id=$1 AND status='paid'", [
          retry.json().orderId,
        ]),
      ).toBe(1);
      expect(
        await count('SELECT 1 FROM commerce_notification_outbox WHERE order_id=$1', [
          retry.json().orderId,
        ]),
      ).toBe(1);
    } finally {
      await testApp.close();
    }
  });

  it('never sells a piece online that an event took, even when both happen at the same moment', async () => {
    const buyer = await newCustomer('event-race');
    await activeShipping(buyer.id);
    const eventId = randomUUID();
    await pool.query(
      `INSERT INTO events(id,name,created_by,starts_at,ends_at,status)
       VALUES($1,'Race Day Expo',$2,strftime('%Y-%m-%dT%H:%M:%fZ','now','+1 day'),
              strftime('%Y-%m-%dT%H:%M:%fZ','now','+2 days'),'planned')`,
      [eventId, buyer.id],
    );
    // The events module's allocation, as one atomic batch with the same in-batch checks.
    const allocate = (productId: string, unitId: string) =>
      pool.batch([
        {
          sql: `UPDATE catalogue_products SET available=available-1 WHERE id=?1 AND available>=1`,
          params: [productId],
        },
        assertChanges(1, 'UNIT_UNAVAILABLE'),
        {
          sql: `UPDATE inventory_units SET event_id=?2 WHERE id=?1 AND state='available' AND event_id IS NULL`,
          params: [unitId, eventId],
        },
        assertChanges(1, 'UNIT_UNAVAILABLE'),
        {
          sql: `INSERT INTO event_stock(event_id,product_id,quantity) VALUES(?1,?2,1)
                ON CONFLICT (event_id,product_id) DO UPDATE SET quantity=event_stock.quantity+1`,
          params: [eventId, productId],
        },
      ]);
    const testApp = await createApp(pool, { ...config, paymentTestMode: true });
    try {
      const headers = await loginAs(testApp, buyer.email);

      // Event first: the online checkout is refused and the piece stays at the event.
      const atEvent = await newPieceProduct(1);
      await allocate(atEvent.productId, atEvent.unitIds[0]);
      const refused = await placeOrder(testApp, headers, atEvent.productId);
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.code).toBe('INSUFFICIENT_STOCK');
      // Even if the store count were wrong, a piece at an event is never reserved online.
      await pool.query('UPDATE catalogue_products SET available=1 WHERE id=$1', [
        atEvent.productId,
      ]);
      const mismatch = await placeOrder(testApp, headers, atEvent.productId);
      expect(mismatch.statusCode).toBe(409);
      expect(mismatch.json().error.code).toBe('SERIAL_STOCK_MISMATCH');
      expect(
        await one('SELECT state,event_id FROM inventory_units WHERE id=$1', [atEvent.unitIds[0]]),
      ).toEqual({
        state: 'available',
        event_id: eventId,
      });

      // Checkout first: the event allocation is refused as a whole.
      const online = await newPieceProduct(1);
      expect((await placeOrder(testApp, headers, online.productId)).statusCode).toBe(201);
      await expect(allocate(online.productId, online.unitIds[0])).rejects.toMatchObject({
        rule: 'UNIT_UNAVAILABLE',
      });
      expect(
        await count('SELECT 1 FROM event_stock WHERE event_id=$1 AND product_id=$2', [
          eventId,
          online.productId,
        ]),
      ).toBe(0);

      // The event takes the piece after checkout priced it but before its batch commits: the
      // batch's own checks refuse the stale reservation and nothing is reserved.
      const stale = await newPieceProduct(1);
      const realBatch = pool.batch.bind(pool);
      let interleaved = false;
      const spy = vi.spyOn(pool, 'batch').mockImplementation(async (statements) => {
        if (!interleaved && statements[0]?.sql.includes('INSERT INTO commerce_orders')) {
          interleaved = true;
          await realBatch([
            {
              sql: 'UPDATE catalogue_products SET available=available-1 WHERE id=?1',
              params: [stale.productId],
            },
            {
              sql: 'UPDATE inventory_units SET event_id=?2 WHERE id=?1',
              params: [stale.unitIds[0], eventId],
            },
          ]);
        }
        return realBatch(statements);
      });
      try {
        const late = await placeOrder(testApp, headers, stale.productId);
        expect(interleaved).toBe(true);
        expect(late.statusCode).toBe(409);
        expect(late.json().error.code).toBe('INSUFFICIENT_STOCK');
      } finally {
        spy.mockRestore();
      }
      expect(
        await count('SELECT 1 FROM commerce_order_items WHERE product_id=$1', [stale.productId]),
      ).toBe(0);
      expect(
        await one('SELECT state,event_id FROM inventory_units WHERE id=$1', [stale.unitIds[0]]),
      ).toEqual({
        state: 'available',
        event_id: eventId,
      });

      // At the same moment: exactly one of them gets the piece.
      for (let round = 0; round < 3; round++) {
        const raced = await newPieceProduct(1);
        const [checkout, allocation] = await simultaneously<unknown>([
          () => placeOrder(testApp, headers, raced.productId),
          () =>
            allocate(raced.productId, raced.unitIds[0]).then(
              () => 'allocated',
              (error: { rule?: string }) => error.rule,
            ),
        ]);
        const sold = (checkout as Awaited<ReturnType<typeof placeOrder>>).statusCode === 201;
        expect(sold ? allocation : 'allocated').toBe(sold ? 'UNIT_UNAVAILABLE' : allocation);
        const unit = await one<{ state: string; event_id: string | null }>(
          'SELECT state,event_id FROM inventory_units WHERE id=$1',
          [raced.unitIds[0]],
        );
        expect(unit).toEqual(
          sold ? { state: 'reserved', event_id: null } : { state: 'available', event_id: eventId },
        );
        expect(
          await one('SELECT available FROM catalogue_products WHERE id=$1', [raced.productId]),
        ).toEqual({ available: 0 });
        expect(
          await count('SELECT 1 FROM event_stock WHERE product_id=$1 AND quantity>0', [
            raced.productId,
          ]),
        ).toBe(sold ? 0 : 1);
      }
    } finally {
      await testApp.close();
    }
  });
  it('settles a payment racing the expiry job one way only: paid, or released and listed for review', async () => {
    const buyer = await newCustomer('expiry-race');
    for (let round = 0; round < 3; round++) {
      const { productId, unitIds } = await newPieceProduct(1);
      const orderId = randomUUID();
      const gatewayOrderId = `order_${randomBytes(8).toString('hex')}`;
      const paymentId = `pay_${randomBytes(8).toString('hex')}`;
      await pool.batch([
        {
          sql: `INSERT INTO commerce_orders(id,customer_id,channel,status,subtotal_paise,
                  shipping_paise,tax_paise,discount_paise,total_paise,gateway_order_id,payment_expires_at)
                VALUES(?1,?2,'online','pending_payment',12000,500,0,0,12500,?3,
                  strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 second'))`,
          params: [orderId, buyer.id, gatewayOrderId],
        },
        {
          sql: `INSERT INTO commerce_order_items(id,order_id,product_id,sku,name,quantity,unit_price_paise,line_total_paise)
                VALUES(?1,?2,?3,'PIECE','Last Piece Car',1,12000,12000)`,
          params: [randomUUID(), orderId, productId],
        },
        {
          sql: `UPDATE inventory_units SET state='reserved',sale_reference=?2 WHERE id=?1`,
          params: [unitIds[0], orderId],
        },
        { sql: 'UPDATE catalogue_products SET available=0 WHERE id=?1', params: [productId] },
      ]);
      const transport = vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              id: paymentId,
              order_id: gatewayOrderId,
              amount: 12500,
              currency: 'INR',
              status: 'captured',
              captured: true,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
      ) as unknown as typeof fetch;
      const [result] = await simultaneously<unknown>([
        () =>
          reconcileRazorpayPayment(
            pool,
            { ...config, razorpayKeyId: 'rzp_test_expiry', razorpayKeySecret: 'expiry-secret' },
            transport,
            {
              paymentId,
              providerOrderId: gatewayOrderId,
              eventKey: randomBytes(32).toString('hex'),
            },
          ),
        () => expirePendingCheckouts(pool),
      ]);
      const outcome = (result as { outcome: string }).outcome;
      const order = await one<{ status: string }>(
        'SELECT status FROM commerce_orders WHERE id=$1',
        [orderId],
      );
      const unit = await one<{ state: string }>('SELECT state FROM inventory_units WHERE id=$1', [
        unitIds[0],
      ]);
      const stock = await one<{ available: number }>(
        'SELECT available FROM catalogue_products WHERE id=$1',
        [productId],
      );
      if (outcome === 'paid') {
        expect(order.status).toBe('paid');
        expect(unit.state).toBe('sold');
        expect(stock.available).toBe(0);
      } else {
        expect(outcome).toBe('requires_review');
        expect(order.status).toBe('cancelled');
        expect(unit.state).toBe('available');
        expect(stock.available).toBe(1);
      }
      expect(
        await count(
          "SELECT 1 FROM commerce_order_events WHERE order_id=$1 AND status IN ('paid','cancelled')",
          [orderId],
        ),
      ).toBe(1);
    }
  });
});
