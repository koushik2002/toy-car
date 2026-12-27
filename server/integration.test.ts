import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from './app.js';
import { migrate } from './migrate.js';
import { decryptPayload, hashToken } from './identity/security.js';
import argon2 from 'argon2';
import { pruneIdentity, sendPendingEmails } from './notifications/worker.js';
import type { ServerConfig } from './config.js';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import sharp from 'sharp';
import { registerRazorpayWebhook } from './commerce/webhook.js';
import { sendOrderConfirmations } from './commerce/notification-worker.js';
import { expirePendingCheckouts } from './commerce/checkout.js';

const url = process.env.TEST_DATABASE_URL;
const suite = describe.skipIf(!url);
// The local PGlite adapter serves one connection at a time, so truly simultaneous requests are
// only exercised against real PostgreSQL (CI); locally the same requests run one after another.
const simultaneously = <T>(tasks: (() => Promise<T>)[]): Promise<T[]> =>
  process.env.TEST_DATABASE_ISOLATED === '1'
    ? tasks.reduce<Promise<T[]>>(
        async (done, task) => [...(await done), await task()],
        Promise.resolve([]),
      )
    : Promise.all(tasks.map((task) => task()));
suite('production catalogue and identity against PostgreSQL', () => {
  const schema = `tinykars_test_${randomBytes(5).toString('hex')}`;
  const config: ServerConfig = {
    databaseUrl: url!,
    port: 3001,
    production: false,
    allowedOrigins: ['http://localhost:5173'],
    publicWebUrl: 'http://localhost:5173',
    outboxEncryptionKey: randomBytes(32).toString('hex'),
    resendApiKey: 'test-key',
    emailFrom: 'Tiny Kars <test@example.com>',
  };
  let adminPool: pg.Pool;
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof createApp>>;
  const origin = { origin: config.allowedOrigins[0] };
  const email = `buyer-${randomUUID()}@example.com`;

  beforeAll(async () => {
    adminPool = new pg.Pool({ connectionString: url });
    if (process.env.TEST_DATABASE_ISOLATED !== '1')
      await adminPool.query(`CREATE SCHEMA ${schema}`);
    pool = new pg.Pool({
      connectionString: url,
      ...(process.env.TEST_DATABASE_ISOLATED === '1'
        ? {}
        : { options: `-c search_path=${schema}` }),
    });
    await migrate(pool);
    await migrate(pool);
    app = await createApp(pool, config);
  }, 30000);
  afterAll(async () => {
    await app?.close();
    await pool?.end();
    if (adminPool) {
      if (process.env.TEST_DATABASE_ISOLATED !== '1')
        await adminPool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await adminPool.end();
    }
    vi.unstubAllGlobals();
  });

  it('rejects draft products and handles filters, prices, galleries and bad input', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/products' })).statusCode).toBe(401);
    const readerId = randomUUID();
    const readerToken = randomBytes(32).toString('base64url');
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,email_verified_at) VALUES($1,'Reader',$2,'unused',now())`,
      [readerId, `reader-${readerId}@example.com`],
    );
    await pool.query(
      `INSERT INTO identity_sessions(token_hash,user_id,auth_version,role_at_issue,expires_at) VALUES($1,$2,1,'customer',now()+interval '1 hour')`,
      [hashToken(readerToken), readerId],
    );
    const headers = { cookie: `tk_session=${readerToken}` };
    const visible = randomUUID();
    const secondVisible = randomUUID();
    const draft = randomUUID();
    await pool.query(
      `INSERT INTO catalogue_products
        (id,sku,name,brand,series,manufacture_year,scale,condition,price_paise,mrp_paise,
         available,rare,offer,popularity_score,published_at)
      VALUES ($1,'TK-101','Blue Sports Car','Acme','Road',2025,'1:64','Mint',129900,149900,
              2,true,'QA Deal',99,now()),
             ($2,'TK-103','Budget Sports Car','Other','Track',2024,'1:43','New',89900,99900,
              1,false,NULL,1,now()),
             ($3,'TK-102','Secret Draft','Acme','Road',2025,'1:64','New',90000,90000,
              1,false,NULL,0,NULL)`,
      [visible, secondVisible, draft],
    );
    await pool.query(
      `INSERT INTO catalogue_product_images(product_id,slot,url,alt) VALUES ($1,1,'https://example.com/one.jpg','Front'),($1,5,'https://example.com/five.jpg','Back')`,
      [visible],
    );
    const response = await app.inject({
      method: 'GET',
      url: '/api/products?brand=Acme&year=2025&maxPrice=130000&inStock=true',
      headers,
    });
    expect(response.statusCode).toBe(200);
    const contract = await app.inject({ method: 'GET', url: '/api/openapi.json' });
    expect(contract.statusCode).toBe(200);
    expect(contract.json().paths['/api/products']).toBeDefined();
    expect(response.json().total).toBe(1);
    expect(response.json().items[0].images.map((image: { slot: number }) => image.slot)).toEqual([
      1, 5,
    ]);
    const everyFilter = await app.inject({
      method: 'GET',
      url: '/api/products?series=Road&scale=1%3A64&condition=Mint&minPrice=120000&rare=true&offer=QA%20Deal&sort=price-desc',
      headers,
    });
    expect(everyFilter.statusCode).toBe(200);
    expect(everyFilter.json().items.map((item: { id: string }) => item.id)).toEqual([visible]);
    const firstPage = await app.inject({
      method: 'GET',
      url: '/api/products?sort=price-asc&limit=1',
      headers,
    });
    expect(firstPage.json()).toMatchObject({ total: 2, nextCursor: '1' });
    expect(firstPage.json().items[0].id).toBe(secondVisible);
    const secondPage = await app.inject({
      method: 'GET',
      url: `/api/products?sort=price-asc&limit=1&cursor=${firstPage.json().nextCursor}`,
      headers,
    });
    expect(secondPage.json()).toMatchObject({ total: 2, nextCursor: null });
    expect(secondPage.json().items[0].id).toBe(visible);
    expect(
      (await app.inject({ method: 'GET', url: `/api/products/${draft}`, headers })).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/products?minPrice=200000&maxPrice=100000',
          headers,
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (await app.inject({ method: 'GET', url: '/api/products?sort=evil', headers })).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({ method: 'GET', url: '/api/products?q=%27%20OR%201%3D1--', headers })
      ).json().total,
    ).toBe(0);
  });

  it('requires email verification, protects sessions, and revokes reset sessions', async () => {
    const password = 'a secure passphrase 123';
    const register = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      headers: origin,
      payload: { name: 'Buyer', email, password, role: 'admin' },
    });
    expect(register.statusCode).toBe(400);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/register',
          headers: origin,
          payload: { name: 'Buyer', email, password },
        })
      ).statusCode,
    ).toBe(202);
    const user = await pool.query<{ role: string }>(
      'SELECT role FROM identity_users WHERE email=$1',
      [email],
    );
    expect(user.rows[0].role).toBe('customer');
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          headers: origin,
          payload: { email, password },
        })
      ).statusCode,
    ).toBe(403);
    const mail = await pool.query<{ encrypted_payload: string }>(
      "SELECT encrypted_payload FROM identity_outbox WHERE kind='verify_email' ORDER BY created_at DESC LIMIT 1",
    );
    const verifyUrl = new URL(
      decryptPayload(mail.rows[0].encrypted_payload, config.outboxEncryptionKey).url,
    );
    const verifyToken = new URLSearchParams(verifyUrl.hash.slice(1)).get('token');
    expect(verifyToken).toBeTruthy();
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/verify-email',
          headers: origin,
          payload: { token: verifyToken },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/verify-email',
          headers: origin,
          payload: { token: verifyToken },
        })
      ).statusCode,
    ).toBe(400);
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: origin,
      payload: { email, password },
    });
    expect(login.statusCode).toBe(200);
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const csrf = login.json().csrfToken;
    expect(
      (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).json().user
        .email,
    ).toBe(email);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/logout',
          headers: { ...origin, cookie },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/forgot-password',
          headers: origin,
          payload: { email },
        })
      ).statusCode,
    ).toBe(202);
    const resetMail = await pool.query<{ encrypted_payload: string }>(
      "SELECT encrypted_payload FROM identity_outbox WHERE kind='reset_password' ORDER BY created_at DESC LIMIT 1",
    );
    const resetUrl = new URL(
      decryptPayload(resetMail.rows[0].encrypted_payload, config.outboxEncryptionKey).url,
    );
    const resetToken = new URLSearchParams(resetUrl.hash.slice(1)).get('token');
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/reset-password',
          headers: origin,
          payload: { token: resetToken, password: 'a new secure passphrase 456' },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/reset-password',
          headers: origin,
          payload: { token: resetToken, password: 'another password 789' },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).json().user,
    ).toBeNull();
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          headers: origin,
          payload: { email, password },
        })
      ).statusCode,
    ).toBe(401);
    const freshLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: origin,
      payload: { email, password: 'a new secure passphrase 456' },
    });
    expect(freshLogin.statusCode).toBe(200);
    const freshCookie = String(freshLogin.headers['set-cookie']).split(';')[0];
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/logout',
          headers: { ...origin, cookie: freshCookie, 'x-csrf-token': freshLogin.json().csrfToken },
          payload: {},
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: freshCookie } })
      ).json().user,
    ).toBeNull();
    expect(csrf).toMatch(/^[a-f0-9]{64}$/);
  });

  it('rejects expired verification links and signs team members in with a password', async () => {
    const another = `staff-${randomUUID()}@example.com`;
    const password = 'a long unique passphrase 345';
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/register',
          headers: origin,
          payload: { name: 'Another Buyer', email: another, password },
        })
      ).statusCode,
    ).toBe(202);
    const result = await pool.query<{ encrypted_payload: string; token_hash: string }>(
      `SELECT o.encrypted_payload,t.token_hash FROM identity_outbox o
      JOIN identity_tokens t ON o.event_key=t.purpose || ':' || t.token_hash JOIN identity_users u ON u.id=t.user_id WHERE u.email=$1`,
      [another],
    );
    const link = new URL(
      decryptPayload(result.rows[0].encrypted_payload, config.outboxEncryptionKey).url,
    );
    const token = new URLSearchParams(link.hash.slice(1)).get('token');
    await pool.query(
      "UPDATE identity_tokens SET expires_at=now()-interval '1 second' WHERE token_hash=$1",
      [result.rows[0].token_hash],
    );
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/verify-email',
          headers: origin,
          payload: { token },
        })
      ).statusCode,
    ).toBe(400);
    await pool.query(
      "UPDATE identity_users SET email_verified_at=now(),role='admin' WHERE email=$1",
      [another],
    );
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          headers: origin,
          payload: { email: another, password },
        })
      ).statusCode,
    ).toBe(200);
  });

  it('signs an admin in with a password and invalidates role-changed sessions', async () => {
    const adminEmail = `admin-${randomUUID()}@example.com`;
    const password = 'a long administrator password 123';
    const id = randomUUID();
    const hash = await argon2.hash(password, { type: argon2.argon2id });
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
      VALUES ($1,'Test Admin',$2,$3,'admin',now())`,
      [id, adminEmail, hash],
    );
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          headers: origin,
          payload: { email: adminEmail, password: 'not the right password' },
        })
      ).statusCode,
    ).toBe(401);
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: origin,
      payload: { email: adminEmail, password },
    });
    expect(login.statusCode).toBe(200);
    expect(login.json().user.role).toBe('admin');
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    expect(
      (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).json().user
        .role,
    ).toBe('admin');
    await pool.query("UPDATE identity_users SET role='customer' WHERE id=$1", [id]);
    expect(
      (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).json().user,
    ).toBeNull();
  });

  it('lets only the super admin assign a team role and signs the person out', async () => {
    const adminEmail = `owner-${randomUUID()}@example.com`;
    const adminId = randomUUID();
    const candidateEmail = `staff-${randomUUID()}@example.com`;
    const candidateId = randomUUID();
    const password = 'a long role test password 123';
    const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
      VALUES($1,'Owner',$2,$3,'super_admin',now()),($4,'Staff Candidate',$5,$3,'customer',now())`,
      [adminId, adminEmail, passwordHash, candidateId, candidateEmail],
    );
    const adminLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: origin,
      payload: { email: adminEmail, password },
    });
    expect(adminLogin.statusCode).toBe(200);
    const adminHeaders = {
      ...origin,
      cookie: String(adminLogin.headers['set-cookie']).split(';')[0],
      'x-csrf-token': adminLogin.json().csrfToken,
    };
    const candidateLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: origin,
      payload: { email: candidateEmail, password },
    });
    expect(candidateLogin.statusCode).toBe(200);
    const candidateCookie = String(candidateLogin.headers['set-cookie']).split(';')[0];
    const candidateHeaders = {
      ...origin,
      cookie: candidateCookie,
      'x-csrf-token': candidateLogin.json().csrfToken,
    };
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/admin/users/assign-role',
          headers: candidateHeaders,
          payload: { email: candidateEmail, role: 'admin' },
        })
      ).statusCode,
    ).toBe(403);
    const assigned = await app.inject({
      method: 'POST',
      url: '/api/admin/users/assign-role',
      headers: adminHeaders,
      payload: { email: candidateEmail, role: 'staff' },
    });
    expect(assigned.statusCode).toBe(200);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          headers: { cookie: candidateCookie },
        })
      ).json().user,
    ).toBeNull();
    const again = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: origin,
      payload: { email: candidateEmail, password },
    });
    expect(again.json().user.role).toBe('staff');
  });

  it('keeps order history private and allows only valid staff delivery transitions', async () => {
    const password = 'order history password 123';
    const hash = await argon2.hash(password, { type: argon2.argon2id });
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
      VALUES($1,'Order Buyer',$2,$7,'customer',now()),($3,'Other Buyer',$4,$7,'customer',now()),
      ($5,'Delivery Staff',$6,$7,'staff',now()),($8,'Fulfilment Admin',$9,$7,'admin',now())`,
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
      VALUES($1,$2,'online','paid',12000,500,0,0,12500,$3,now())`,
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
    const hash = await argon2.hash(password, { type: argon2.argon2id });
    const ownerId = randomUUID();
    const buyerId = randomUUID();
    const ownerEmail = `shipping-owner-${randomUUID()}@example.com`;
    const buyerEmail = `shipping-buyer-${randomUUID()}@example.com`;
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
      VALUES($1,'Shipping Owner',$2,$5,'super_admin',now()),
        ($3,'Shipping Buyer',$4,$5,'customer',now())`,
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
      available,published_at) VALUES($1,$2,'Shipping Car','Acme','Road',12000,12000,2,now())`,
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
    const hash = await argon2.hash(password, { type: argon2.argon2id });
    const ownerId = randomUUID();
    const buyerId = randomUUID();
    const ownerEmail = `voucher-owner-${randomUUID()}@example.com`;
    const buyerEmail = `voucher-buyer-${randomUUID()}@example.com`;
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
      VALUES($1,'Voucher Owner',$2,$5,'super_admin',now()),
        ($3,'Voucher Buyer',$4,$5,'customer',now())`,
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
      available,published_at) VALUES($1,$2,'Voucher Car','Acme','Road',12000,12000,2,now())`,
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

  it('protects catalogue writes and generates unique SKUs and serials', async () => {
    const adminEmail = `catalogue-${randomUUID()}@example.com`;
    const password = 'a long catalogue password 123';
    const id = randomUUID();
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
      VALUES($1,'Catalogue Admin',$2,$3,'super_admin',now())`,
      [id, adminEmail, await argon2.hash(password, { type: argon2.argon2id })],
    );
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: origin,
      payload: {
        email: adminEmail,
        password,
      },
    });
    expect(login.statusCode).toBe(200);
    const headers = {
      ...origin,
      cookie: String(login.headers['set-cookie']).split(';')[0],
      'x-csrf-token': login.json().csrfToken,
    };
    const body = {
      name: 'Classic Car',
      brand: 'Acme',
      series: 'Road Legends',
      pricePaise: 150000,
      mrpPaise: 180000,
      serialTracking: true,
    };
    expect(
      (await app.inject({ method: 'POST', url: '/api/admin/products', payload: body })).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/admin/products',
          headers: { ...origin, cookie: headers.cookie },
          payload: body,
        })
      ).statusCode,
    ).toBe(403);
    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/products',
      headers,
      payload: body,
    });
    expect(created.statusCode).toBe(201);
    const productId = created.json().product.id;
    expect(created.json().product.sku).toMatch(/^\d{6}-P\d{6}$/);
    const seriesPrefix = created.json().product.sku.slice(0, 6);
    const prefixes = await app.inject({ method: 'GET', url: '/api/admin/series-codes', headers });
    expect(prefixes.statusCode).toBe(200);
    expect(prefixes.json().items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ brand: 'Acme', series: 'Road Legends', prefix: seriesPrefix }),
      ]),
    );
    const otherSeries = await app.inject({
      method: 'POST',
      url: '/api/admin/products',
      headers,
      payload: { ...body, name: 'Racing Car', series: 'Racing Legends' },
    });
    expect(otherSeries.statusCode).toBe(201);
    expect(otherSeries.json().product.sku.slice(0, 6)).not.toBe(seriesPrefix);
    const otherBrand = await app.inject({
      method: 'POST',
      url: '/api/admin/products',
      headers,
      payload: { ...body, name: 'Another Brand Car', brand: 'Other', series: 'Road Legends' },
    });
    expect(otherBrand.statusCode).toBe(201);
    expect(otherBrand.json().product.sku.slice(0, 6)).not.toBe(seriesPrefix);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/admin/products/${productId}/publish`,
          headers,
        })
      ).statusCode,
    ).toBe(409);
    const key = randomUUID();
    const stock = await app.inject({
      method: 'POST',
      url: `/api/admin/products/${productId}/stock`,
      headers,
      payload: { delta: 2, reason: 'Initial stock intake', idempotencyKey: key },
    });
    expect(stock.statusCode).toBe(200);
    expect(stock.json().available).toBe(2);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/admin/products/${productId}/stock`,
          headers,
          payload: { delta: 2, reason: 'Initial stock intake', idempotencyKey: key },
        })
      ).json().kind,
    ).toBe('existing');
    const units = await pool.query<{ serial_code: string }>(
      'SELECT serial_code FROM inventory_units WHERE product_id=$1',
      [productId],
    );
    expect(units.rows).toHaveLength(2);
    expect(new Set(units.rows.map((unit) => unit.serial_code)).size).toBe(2);
    expect(units.rows.every((unit) => unit.serial_code.startsWith(`${seriesPrefix}-U`))).toBe(true);
    const listedUnits = await app.inject({
      method: 'GET',
      url: `/api/admin/products/${productId}/units`,
      headers,
    });
    expect(listedUnits.statusCode).toBe(200);
    expect(listedUnits.json().units).toHaveLength(2);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/admin/units/${listedUnits.json().units[0].id}/label.svg`,
          headers,
        })
      ).body,
    ).toContain('<svg');
    const label = await app.inject({
      method: 'GET',
      url: `/api/admin/products/${productId}/label.svg`,
      headers,
    });
    expect(label.statusCode).toBe(200);
    expect(label.body).toContain('<svg');
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: `/api/admin/products/${productId}/images/1`,
          headers,
        })
      ).statusCode,
    ).toBe(503);

    const send = vi.spyOn(S3Client.prototype, 'send').mockImplementation(async () => ({}) as never);
    const mediaApp = await createApp(pool, {
      ...config,
      mediaPublicBaseUrl: 'https://cdn.example.com',
      r2Endpoint: 'https://r2.example.com',
      r2AccessKeyId: 'test',
      r2SecretAccessKey: 'test-secret',
      r2Bucket: 'catalogue',
    });
    try {
      const png = await sharp({
        create: { width: 400, height: 400, channels: 3, background: '#dd0000' },
      })
        .png()
        .toBuffer();
      for (const slot of [1, 2, 3, 4, 5]) {
        const boundary = `----tinykars-${randomUUID()}`;
        const upload = Buffer.concat([
          Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="car.png"\r\nContent-Type: image/png\r\n\r\n`,
          ),
          png,
          Buffer.from(`\r\n--${boundary}--\r\n`),
        ]);
        const response = await mediaApp.inject({
          method: 'PUT',
          url: `/api/admin/products/${productId}/images/${slot}`,
          headers: { ...headers, 'content-type': `multipart/form-data; boundary=${boundary}` },
          payload: upload,
        });
        expect(response.statusCode).toBe(201);
        expect(response.json().image.url).toContain('.webp');
      }
      expect(send.mock.calls.some((call) => call[0] instanceof PutObjectCommand)).toBe(true);
      expect(
        (
          await mediaApp.inject({
            method: 'POST',
            url: `/api/admin/products/${productId}/publish`,
            headers,
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (await mediaApp.inject({ method: 'GET', url: `/api/products/${productId}`, headers }))
          .statusCode,
      ).toBe(200);
    } finally {
      await mediaApp.close();
      send.mockRestore();
    }
  });

  it('sends the encrypted outbox with stable provider idempotency keys', async () => {
    const deliverTo = `deliver-${randomUUID()}@example.com`;
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/register',
          headers: origin,
          payload: {
            name: 'Delivery Test',
            email: deliverTo,
            password: 'a long delivery password 123',
          },
        })
      ).statusCode,
    ).toBe(202);
    const job = await pool.query<{ id: string }>(
      `SELECT o.id FROM identity_outbox o
      JOIN identity_tokens t ON o.event_key=t.purpose || ':' || t.token_hash
      JOIN identity_users u ON u.id=t.user_id WHERE u.email=$1`,
      [deliverTo],
    );
    const calls: { headers: Headers; body: string }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, options: RequestInit) => {
        calls.push({ headers: new Headers(options.headers), body: String(options.body) });
        return new Response(JSON.stringify({ id: 'email_test_1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );
    expect(await sendPendingEmails(pool, config)).toBeGreaterThan(0);
    expect(calls[0].headers.get('Idempotency-Key')).toMatch(/^[a-f0-9-]{36}$/);
    expect(calls.some((call) => call.body.includes(deliverTo))).toBe(true);
    const sent = await pool.query<{ status: string; encrypted_payload: string }>(
      'SELECT status,encrypted_payload FROM identity_outbox WHERE id=$1',
      [job.rows[0].id],
    );
    expect(sent.rows[0]).toEqual({ status: 'sent', encrypted_payload: '' });
    const inactive = await pool.query<{ encrypted_payload: string }>(
      "SELECT encrypted_payload FROM identity_outbox WHERE last_error='action_link_inactive'",
    );
    expect(inactive.rowCount).toBeGreaterThan(0);
    expect(inactive.rows.every((row) => row.encrypted_payload === '')).toBe(true);
  });

  it('retains encrypted failed mail for a bounded retry with the same provider key', async () => {
    const retryTo = `retry-${randomUUID()}@example.com`;
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/register',
          headers: origin,
          payload: { name: 'Retry Test', email: retryTo, password: 'a long retry password 123' },
        })
      ).statusCode,
    ).toBe(202);
    const job = await pool.query<{ id: string }>(
      `SELECT o.id FROM identity_outbox o
      JOIN identity_tokens t ON o.event_key=t.purpose || ':' || t.token_hash
      JOIN identity_users u ON u.id=t.user_id WHERE u.email=$1`,
      [retryTo],
    );
    const id = job.rows[0].id;
    const keys: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, options: RequestInit) => {
        keys.push(new Headers(options.headers).get('Idempotency-Key') || '');
        return new Response('{}', {
          status: keys.length === 1 ? 503 : 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );
    expect(await sendPendingEmails(pool, config)).toBe(1);
    const failed = await pool.query<{
      status: string;
      attempts: number;
      last_error: string;
      encrypted_payload: string;
    }>('SELECT status,attempts,last_error,encrypted_payload FROM identity_outbox WHERE id=$1', [
      id,
    ]);
    expect(failed.rows[0]).toMatchObject({
      status: 'pending',
      attempts: 1,
      last_error: 'provider_http_503',
    });
    expect(failed.rows[0].encrypted_payload).not.toBe('');
    await pool.query('UPDATE identity_outbox SET available_at=now() WHERE id=$1', [id]);
    expect(await sendPendingEmails(pool, config)).toBe(1);
    expect(keys).toEqual([id, id]);
    const sent = await pool.query<{ status: string; encrypted_payload: string }>(
      'SELECT status,encrypted_payload FROM identity_outbox WHERE id=$1',
      [id],
    );
    expect(sent.rows[0]).toEqual({ status: 'sent', encrypted_payload: '' });
  });

  it('erases stale account-link payloads and expired attempt buckets', async () => {
    const id = randomUUID();
    const key = randomBytes(32).toString('hex');
    await pool.query(
      `INSERT INTO identity_outbox(id,event_key,kind,encrypted_payload,created_at)
      VALUES ($1,$2,'verify_email','encrypted-old-link',now()-interval '8 days')`,
      [id, `old:${id}`],
    );
    await pool.query(
      `INSERT INTO identity_throttle(key_hash,window_start)
      VALUES ($1,now()-interval '2 days')`,
      [key],
    );
    await pruneIdentity(pool);
    const old = await pool.query<{ status: string; encrypted_payload: string }>(
      'SELECT status,encrypted_payload FROM identity_outbox WHERE id=$1',
      [id],
    );
    expect(old.rows[0]).toEqual({ status: 'failed', encrypted_payload: '' });
    expect(
      (await pool.query('SELECT 1 FROM identity_throttle WHERE key_hash=$1', [key])).rowCount,
    ).toBe(0);
  });

  it('creates checkout atomically, reuses idempotency keys and releases abandoned stock', async () => {
    const buyerId = randomUUID();
    const buyerEmail = `checkout-${randomUUID()}@example.com`;
    const password = 'checkout customer password 123';
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Checkout Buyer',$2,$3,'customer',now())`,
      [buyerId, buyerEmail, await argon2.hash(password, { type: argon2.argon2id })],
    );
    const productId = randomUUID();
    await pool.query(
      `INSERT INTO catalogue_products
        (id,sku,name,brand,series,price_paise,mrp_paise,available,published_at)
       VALUES($1,$2,'Checkout Car','Acme','Road',12000,12000,2,now())`,
      [productId, `CHECKOUT-${randomUUID()}`],
    );
    await pool.query('UPDATE commerce_shipping_policies SET active=false WHERE active=true');
    const policyOwner = await pool.query<{ id: string }>(
      "SELECT id FROM identity_users WHERE role='super_admin' LIMIT 1",
    );
    const ownerId = policyOwner.rows[0]?.id || buyerId;
    const policyId = randomUUID();
    await pool.query(
      `INSERT INTO commerce_shipping_policies
        (id,mode,base_paise,free_above_paise,created_by,active,activated_at)
       VALUES($1,'flat',600,NULL,$2,true,now())`,
      [policyId, ownerId],
    );
    const voucherId = randomUUID();
    const voucherCode = `PAY-${randomUUID().slice(0, 8).toUpperCase()}`;
    await pool.query(
      `INSERT INTO commerce_vouchers
        (id,code,kind,value,minimum_subtotal_paise,use_scope,expires_at,created_by)
       VALUES($1,$2,'fixed',500,10000,'once_per_customer',now()+interval '1 day',$3)`,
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
        "UPDATE commerce_orders SET payment_expires_at=now()-interval '1 second' WHERE id=$1",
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
       VALUES($1,'Slow Checkout Buyer',$2,$3,'customer',now())`,
      [buyerId, buyerEmail, await argon2.hash(password, { type: argon2.argon2id })],
    );
    const productId = randomUUID();
    await pool.query(
      `INSERT INTO catalogue_products
        (id,sku,name,brand,series,price_paise,mrp_paise,available,published_at)
       VALUES($1,$2,'Slow Checkout Car','Acme','Road',12000,12000,3,now())`,
      [productId, `SLOW-${randomUUID()}`],
    );
    await pool.query('UPDATE commerce_shipping_policies SET active=false WHERE active=true');
    await pool.query(
      `INSERT INTO commerce_shipping_policies
        (id,mode,base_paise,free_above_paise,created_by,active,activated_at)
       VALUES($1,'flat',600,NULL,$2,true,now())`,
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

      // While the provider is still answering, the product row is free for the counter desk.
      const slow = order(randomUUID());
      await called;
      const probe = await pool.connect();
      try {
        await probe.query('BEGIN');
        await probe.query('SELECT 1 FROM catalogue_products WHERE id=$1 FOR UPDATE NOWAIT', [
          productId,
        ]);
        await probe.query('ROLLBACK');
      } finally {
        probe.release();
      }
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

  it('configures loyalty, exposes customer balances and issues idempotent store-credit refunds', async () => {
    const password = 'finance workflow password 123';
    const hash = await argon2.hash(password, { type: argon2.argon2id });
    const ownerId = randomUUID();
    const buyerId = randomUUID();
    const ownerEmail = `finance-owner-${randomUUID()}@example.com`;
    const buyerEmail = `finance-buyer-${randomUUID()}@example.com`;
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Finance Owner',$2,$5,'super_admin',now()),
         ($3,'Finance Buyer',$4,$5,'customer',now())`,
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
    const hash = await argon2.hash(password, { type: argon2.argon2id });
    const ownerId = randomUUID();
    const buyerId = randomUUID();
    const ownerEmail = `refund-owner-${randomUUID()}@example.com`;
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Refund Owner',$2,$5,'super_admin',now()),
         ($3,'Refund Buyer',$4,$5,'customer',now())`,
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
        `SELECT status,count(*)::int AS n FROM commerce_refunds WHERE order_id=$1 GROUP BY status ORDER BY status`,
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

  it('lets a seller issue an offline invoice and safely hands it to a Tally connector', async () => {
    const password = 'billing workflow password 123';
    const hash = await argon2.hash(password, { type: argon2.argon2id });
    const ownerId = randomUUID();
    const sellerId = randomUUID();
    const customerId = randomUUID();
    const ownerEmail = `billing-owner-${randomUUID()}@example.com`;
    const sellerEmail = `billing-seller-${randomUUID()}@example.com`;
    const customerEmail = `billing-customer-${randomUUID()}@example.com`;
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Billing Owner',$2,$5,'super_admin',now()),
         ($3,'Billing Seller',$4,$5,'seller',now())`,
      [ownerId, ownerEmail, sellerId, sellerEmail, hash],
    );
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Billing Customer',$2,$3,'customer',now())`,
      [customerId, customerEmail, hash],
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
    const sellerLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: origin,
      payload: { email: sellerEmail, password },
    });
    const customerLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: origin,
      payload: { email: customerEmail, password },
    });
    expect(sellerLogin.statusCode).toBe(200);
    const ownerHeaders = {
      ...origin,
      cookie: String(ownerLogin.headers['set-cookie']).split(';')[0],
      'x-csrf-token': ownerLogin.json().csrfToken,
    };
    const sellerHeaders = {
      ...origin,
      cookie: String(sellerLogin.headers['set-cookie']).split(';')[0],
      'x-csrf-token': sellerLogin.json().csrfToken,
    };
    const customerHeaders = {
      ...origin,
      cookie: String(customerLogin.headers['set-cookie']).split(';')[0],
      'x-csrf-token': customerLogin.json().csrfToken,
    };
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/admin/billing-settings',
          headers: sellerHeaders,
          payload: {
            legalName: 'Tiny Kars',
            invoicePrefix: 'TK',
            defaultTaxBps: 0,
          },
        })
      ).statusCode,
    ).toBe(403);
    const settings = await app.inject({
      method: 'POST',
      url: '/api/admin/billing-settings',
      headers: ownerHeaders,
      payload: { legalName: 'Tiny Kars', invoicePrefix: 'TK', defaultTaxBps: 1800 },
    });
    expect(settings.statusCode).toBe(201);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/admin/billing-settings/${settings.json().settings.id}/activate`,
          headers: ownerHeaders,
        })
      ).statusCode,
    ).toBe(200);
    const productId = randomUUID();
    const productSku = `INVOICE-${randomUUID()}`;
    await pool.query(
      `INSERT INTO catalogue_products
        (id,sku,name,brand,series,price_paise,mrp_paise,available,published_at)
       VALUES($1,$2,'Invoice Car','Acme','Billing',10000,10000,3,now())`,
      [productId, productSku],
    );
    const barcodeLookup = await app.inject({
      method: 'GET',
      url: `/api/billing/products?q=${encodeURIComponent(productSku)}`,
      headers: sellerHeaders,
    });
    expect(barcodeLookup.statusCode).toBe(200);
    expect(barcodeLookup.json().items).toEqual([
      expect.objectContaining({
        id: productId,
        sku: productSku,
        // A model has an internal M number; 7-digit SKUs belong to pieces only.
        barcode: expect.stringMatching(/^M\d{6}$/),
        pricePaise: 10000,
        available: 3,
      }),
    ]);
    const idempotencyKey = randomUUID();
    const issued = await app.inject({
      method: 'POST',
      url: '/api/billing/invoices',
      headers: sellerHeaders,
      payload: {
        channel: 'offline',
        customerName: 'Walk-in Collector',
        customerPhone: '919876543210',
        paymentMethod: 'upi',
        items: [{ productId, quantity: 2 }],
        idempotencyKey,
      },
    });
    expect(issued.statusCode, issued.body).toBe(201);
    expect(issued.json().invoice).toMatchObject({
      channel: 'offline',
      subtotal_paise: 20000,
      tax_paise: 3600,
      total_paise: 23600,
    });
    expect(String(issued.json().invoice.invoice_number)).toMatch(/^TK-\d{4}-\d{6}$/);
    expect(
      (await pool.query('SELECT available FROM catalogue_products WHERE id=$1', [productId]))
        .rows[0].available,
    ).toBe(1);
    const repeated = await app.inject({
      method: 'POST',
      url: '/api/billing/invoices',
      headers: sellerHeaders,
      payload: {
        channel: 'offline',
        customerName: 'Walk-in Collector',
        items: [{ productId, quantity: 2 }],
        idempotencyKey,
      },
    });
    expect(repeated.statusCode).toBe(200);
    expect(repeated.json().invoice.id).toBe(issued.json().invoice.id);
    expect(
      (await pool.query('SELECT available FROM catalogue_products WHERE id=$1', [productId]))
        .rows[0].available,
    ).toBe(1);
    const downloaded = await app.inject({
      method: 'GET',
      url: `/api/billing/invoices/${issued.json().invoice.id}/download`,
      headers: sellerHeaders,
    });
    expect(downloaded.statusCode).toBe(200);
    expect(downloaded.headers['content-disposition']).toContain('.html');
    expect(downloaded.body).toContain(productSku);
    const onlineOrderId = randomUUID();
    await pool.query(
      `INSERT INTO commerce_orders
        (id,customer_id,channel,status,subtotal_paise,shipping_paise,tax_paise,discount_paise,
         total_paise,address_snapshot,paid_at,gateway_payment_id)
       VALUES($1,$2,'online','paid',10000,600,0,0,10600,$3,now(),'test_pay_invoice')`,
      [
        onlineOrderId,
        customerId,
        JSON.stringify({
          recipientName: 'Billing Customer',
          phone: '9876543210',
          line1: '1 Invoice Road',
          city: 'Bengaluru',
          state: 'Karnataka',
          postalCode: '560001',
        }),
      ],
    );
    await pool.query(
      `INSERT INTO commerce_order_items
        (id,order_id,product_id,sku,name,quantity,unit_price_paise,line_total_paise)
       VALUES($1,$2,$3,$4,'Invoice Car',1,10000,10000)`,
      [randomUUID(), onlineOrderId, productId, productSku],
    );
    const onlineInvoice = await app.inject({
      method: 'POST',
      url: '/api/billing/invoices',
      headers: ownerHeaders,
      payload: { channel: 'online', orderId: onlineOrderId, idempotencyKey: randomUUID() },
    });
    expect(onlineInvoice.statusCode, onlineInvoice.body).toBe(201);
    expect(onlineInvoice.json().invoice.payment_method).toBe('test');
    const customerDownload = await app.inject({
      method: 'GET',
      url: `/api/orders/${onlineOrderId}/invoice/download`,
      headers: customerHeaders,
    });
    expect(customerDownload.statusCode).toBe(200);
    expect(customerDownload.headers['content-disposition']).toContain('.html');
    expect(customerDownload.body).toContain(productSku);
    expect(customerDownload.body).toContain('Local test payment');
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/billing/invoices',
          headers: sellerHeaders,
          payload: {
            channel: 'online',
            orderId: randomUUID(),
            idempotencyKey: randomUUID(),
          },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/admin/billing/invoices/${issued.json().invoice.id}/corrections`,
          headers: sellerHeaders,
          payload: {
            kind: 'note',
            reason: 'Seller must not alter invoice history',
            idempotencyKey: randomUUID(),
          },
        })
      ).statusCode,
    ).toBe(403);
    const correctionKey = randomUUID();
    const correction = await app.inject({
      method: 'POST',
      url: `/api/admin/billing/invoices/${issued.json().invoice.id}/corrections`,
      headers: ownerHeaders,
      payload: {
        kind: 'credit_note',
        reason: 'Accountant-approved correction record',
        amountPaise: 1000,
        idempotencyKey: correctionKey,
      },
    });
    expect(correction.statusCode).toBe(201);
    expect(correction.json().correction.correction_number).toMatch(/-C\d{4}$/);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/admin/billing/invoices/${issued.json().invoice.id}/corrections`,
          headers: ownerHeaders,
          payload: {
            kind: 'credit_note',
            reason: 'Accountant-approved correction record',
            amountPaise: 1000,
            idempotencyKey: correctionKey,
          },
        })
      ).statusCode,
    ).toBe(200);
    const correctedInvoice = await app.inject({
      method: 'GET',
      url: `/api/billing/invoices/${issued.json().invoice.id}`,
      headers: ownerHeaders,
    });
    expect(correctedInvoice.json().invoice.total_paise).toBe(23600);
    expect(correctedInvoice.json().invoice.corrections).toHaveLength(1);
    const secondInvoice = await app.inject({
      method: 'POST',
      url: '/api/billing/invoices',
      headers: sellerHeaders,
      payload: {
        channel: 'offline',
        customerName: 'Second Walk-in Collector',
        paymentMethod: 'cash',
        items: [{ productId, quantity: 1 }],
        idempotencyKey: randomUUID(),
      },
    });
    expect(secondInvoice.statusCode).toBe(201);
    const connectorApp = await createApp(pool, {
      ...config,
      tallyConnectorSecret: 'a-strong-tally-connector-secret',
    });
    try {
      expect(
        (
          await connectorApp.inject({
            method: 'POST',
            url: '/api/connectors/tally/claim',
            headers: { authorization: 'Bearer wrong-secret' },
          })
        ).statusCode,
      ).toBe(401);
      const claim = await connectorApp.inject({
        method: 'POST',
        url: '/api/connectors/tally/claim',
        headers: { authorization: 'Bearer a-strong-tally-connector-secret' },
      });
      expect(claim.statusCode).toBe(200);
      const job = claim
        .json()
        .jobs.find(
          (item: { invoice: { id: string } }) => item.invoice.id === issued.json().invoice.id,
        );
      expect(job).toBeTruthy();
      expect(job.exportReference).toBe(job.id);
      expect(job.payload).toMatchObject({
        format: 'tiny-kars-tally-v1',
        exportReference: job.id,
        sale: { channel: 'offline', paymentMethod: 'upi' },
        amounts: { subtotalPaise: 20000, taxPaise: 3600, totalPaise: 23600 },
      });
      const secondJob = claim
        .json()
        .jobs.find(
          (item: { invoice: { id: string } }) =>
            item.invoice.id === secondInvoice.json().invoice.id,
        );
      expect(secondJob).toBeTruthy();
      const completed = await connectorApp.inject({
        method: 'POST',
        url: `/api/connectors/tally/${job.id}/complete`,
        headers: { authorization: 'Bearer a-strong-tally-connector-secret' },
        payload: {
          leaseToken: claim.json().leaseToken,
          success: true,
          externalId: 'TALLY-VOUCHER-1',
        },
      });
      expect(completed.statusCode).toBe(200);
      expect(completed.json().job.status).toBe('sent');
      const duplicateReference = await connectorApp.inject({
        method: 'POST',
        url: `/api/connectors/tally/${secondJob.id}/complete`,
        headers: { authorization: 'Bearer a-strong-tally-connector-secret' },
        payload: {
          leaseToken: claim.json().leaseToken,
          success: true,
          externalId: 'TALLY-VOUCHER-1',
        },
      });
      expect(duplicateReference.statusCode).toBe(409);
      expect(duplicateReference.json().error.code).toBe('TALLY_REFERENCE_EXISTS');
    } finally {
      await connectorApp.close();
    }
  });

  it('keeps counter bills to on-sale stock and corrections within the bill', async () => {
    const password = 'billing rules password 123';
    const hash = await argon2.hash(password, { type: argon2.argon2id });
    const sellerId = randomUUID();
    const adminId = randomUUID();
    const sellerEmail = `rules-seller-${randomUUID()}@example.com`;
    const adminEmail = `rules-admin-${randomUUID()}@example.com`;
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Rules Seller',$2,$5,'seller',now()),($3,'Rules Admin',$4,$5,'admin',now())`,
      [sellerId, sellerEmail, adminId, adminEmail, hash],
    );
    await pool.query(
      `INSERT INTO billing_settings(id,legal_name,invoice_prefix,default_tax_bps,active,created_by,activated_at)
       SELECT $1,'Tiny Kars','TK',0,true,$2,now()
        WHERE NOT EXISTS (SELECT 1 FROM billing_settings WHERE active)`,
      [randomUUID(), adminId],
    );
    const onSale = randomUUID();
    const draft = randomUUID();
    await pool.query(
      `INSERT INTO catalogue_products
        (id,sku,name,brand,series,price_paise,mrp_paise,available,published_at)
       VALUES($1,$2,'On Sale Car','Acme','Rules',10000,10000,5,now()),
             ($3,$4,'Draft Car','Acme','Rules',10000,10000,5,NULL)`,
      [onSale, `RULES-${randomUUID()}`, draft, `RULES-${randomUUID()}`],
    );
    const headersFor = async (email: string) => {
      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: origin,
        payload: { email, password },
      });
      return {
        ...origin,
        cookie: String(login.headers['set-cookie']).split(';')[0],
        'x-csrf-token': login.json().csrfToken,
      };
    };
    const seller = await headersFor(sellerEmail);
    const admin = await headersFor(adminEmail);
    const bill = (headers: Record<string, string>, extra: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: '/api/billing/invoices',
        headers,
        payload: {
          channel: 'offline',
          idempotencyKey: randomUUID(),
          customerName: 'Walk-in customer',
          paymentMethod: 'cash',
          items: [{ productId: onSale, quantity: 1 }],
          ...extra,
        },
      });
    const correct = (invoiceId: string, kind: string, amountPaise: number) =>
      app.inject({
        method: 'POST',
        url: `/api/admin/billing/invoices/${invoiceId}/corrections`,
        headers: admin,
        payload: {
          kind,
          reason: 'Customer returned the car',
          amountPaise,
          idempotencyKey: randomUUID(),
        },
      });
    const counterToday = async () =>
      (await app.inject({ method: 'GET', url: '/api/admin/dashboard', headers: admin })).json()
        .offlineRevenueTodayPaise as number;

    // Nobody can bill a product that is not on sale.
    const unpublished = await bill(seller, { items: [{ productId: draft, quantity: 1 }] });
    expect(unpublished.statusCode).toBe(409);
    expect(unpublished.json().error.code).toBe('PRODUCT_UNAVAILABLE');
    expect(
      (await pool.query('SELECT available FROM catalogue_products WHERE id=$1', [draft])).rows[0]
        .available,
    ).toBe(5);

    const before = await counterToday();
    const issued = await bill(seller, {});
    expect(issued.statusCode, issued.body).toBe(201);
    const invoice = issued.json().invoice as { id: string; total_paise: number };
    const total = invoice.total_paise;
    expect(await counterToday()).toBe(before + total);

    // A correction can never exceed what is left on the bill, even when two arrive together.
    expect((await correct(invoice.id, 'credit_note', total + 1)).json().error.code).toBe(
      'CORRECTION_TOO_LARGE',
    );
    const part = Math.ceil(total * 0.6);
    const together = await simultaneously([
      () => correct(invoice.id, 'credit_note', part),
      () => correct(invoice.id, 'credit_note', part),
    ]);
    expect(together.map((response) => response.statusCode).sort()).toEqual([201, 400]);
    expect(await counterToday()).toBe(before + total - part);

    // A voided bill drops out of today's takings and accepts no further money corrections.
    expect((await correct(invoice.id, 'void_notice', total - part)).statusCode).toBe(201);
    expect(await counterToday()).toBe(before);
    expect((await correct(invoice.id, 'credit_note', 1)).json().error.code).toBe('INVOICE_VOID');
    expect((await correct(invoice.id, 'note', 0)).statusCode).toBe(201);
  });

  it('resolves 7-digit codes, SKUs and old serials and sells exactly the scanned unit', async () => {
    const password = 'scan codes password 123';
    const hash = await argon2.hash(password, { type: argon2.argon2id });
    const sellerId = randomUUID();
    const buyerId = randomUUID();
    const sellerEmail = `scan-seller-${randomUUID()}@example.com`;
    const buyerEmail = `scan-buyer-${randomUUID()}@example.com`;
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Scan Seller',$2,$5,'seller',now()),($3,'Scan Buyer',$4,$5,'customer',now())`,
      [sellerId, sellerEmail, buyerId, buyerEmail, hash],
    );
    await pool.query(
      `INSERT INTO billing_settings(id,legal_name,invoice_prefix,default_tax_bps,active,created_by,activated_at)
       SELECT $1,'Tiny Kars','TK',0,true,$2,now()
        WHERE NOT EXISTS (SELECT 1 FROM billing_settings WHERE active)`,
      [randomUUID(), sellerId],
    );
    const serialProduct = randomUUID();
    const bulkProduct = randomUUID();
    const serialSku = `SCAN-${randomUUID()}`;
    await pool.query(
      `INSERT INTO catalogue_products
        (id,sku,name,brand,series,price_paise,mrp_paise,available,published_at,serial_tracking)
       VALUES($1,$2,'Numbered Car','Acme','Scan',50000,50000,3,now(),true),
             ($3,$4,'Bulk Car','Acme','Scan',10000,10000,5,now(),false)`,
      [serialProduct, serialSku, bulkProduct, `SCAN-${randomUUID()}`],
    );
    const unitIds = [randomUUID(), randomUUID(), randomUUID()];
    for (const [index, id] of unitIds.entries())
      await pool.query(
        `INSERT INTO inventory_units(id,product_id,serial_code,created_at)
         VALUES($1,$2,$3,now() + make_interval(secs => $4))`,
        [id, serialProduct, `OLD-SERIAL-${randomUUID()}`, index],
      );
    const codes = await pool.query<{ id: string; code: string; serial_code: string }>(
      'SELECT id,code,serial_code FROM inventory_units WHERE product_id=$1 ORDER BY created_at',
      [serialProduct],
    );
    const productCode = (
      await pool.query<{ code: string }>('SELECT code FROM catalogue_products WHERE id=$1', [
        serialProduct,
      ])
    ).rows[0].code;
    // Models take internal M numbers, so the 7-digit series is left to the pieces.
    expect(productCode).toMatch(/^M\d{6}$/);
    for (const unit of codes.rows) expect(unit.code).toMatch(/^[1-9]\d{6}$/);

    const headersFor = async (email: string) => {
      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: origin,
        payload: { email, password },
      });
      return {
        ...origin,
        cookie: String(login.headers['set-cookie']).split(';')[0],
        'x-csrf-token': login.json().csrfToken,
      };
    };
    const seller = await headersFor(sellerEmail);
    const buyer = await headersFor(buyerEmail);
    const scan = (code: string, headers = seller) =>
      app.inject({ method: 'GET', url: `/api/codes/${encodeURIComponent(code)}`, headers });

    // The 7-digit code, the SKU (any case) and an old serial label all resolve.
    expect((await scan(productCode)).json()).toMatchObject({
      match: 'product',
      product: { id: serialProduct, code: productCode, serialTracking: true, available: 3 },
    });
    expect((await scan(serialSku.toLowerCase())).json().product.id).toBe(serialProduct);
    const second = codes.rows[1];
    expect((await scan(second.serial_code)).json()).toMatchObject({
      match: 'unit',
      unit: { id: second.id, code: second.code, state: 'available' },
    });
    expect((await scan('9999999')).json()).toEqual({ found: false, code: '9999999' });
    expect((await scan(productCode, buyer)).statusCode).toBe(403);

    const bill = (items: Record<string, unknown>[]) =>
      app.inject({
        method: 'POST',
        url: '/api/billing/invoices',
        headers: seller,
        payload: {
          channel: 'offline',
          idempotencyKey: randomUUID(),
          customerName: 'Walk-in customer',
          paymentMethod: 'cash',
          items,
        },
      });
    // The second unit is sold, not the oldest one.
    const issued = await bill([
      { productId: serialProduct, quantity: 1, unitCodes: [second.code] },
    ]);
    expect(issued.statusCode, issued.body).toBe(201);
    const invoiceNumber = issued.json().invoice.invoice_number as string;
    expect(issued.json().invoice.items[0].serial_codes).toEqual([second.serial_code]);
    const states = await pool.query<{ id: string; state: string }>(
      'SELECT id,state FROM inventory_units WHERE product_id=$1 ORDER BY created_at',
      [serialProduct],
    );
    expect(states.rows.map((row) => row.state)).toEqual(['available', 'sold', 'available']);
    // Scanning the sold unit again says where it went and cannot be sold twice.
    expect((await scan(second.code)).json().unit).toMatchObject({
      state: 'sold',
      soldOn: invoiceNumber,
    });
    const again = await bill([{ productId: serialProduct, quantity: 1, unitCodes: [second.code] }]);
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('UNIT_NOT_AVAILABLE');
    // Unit codes must match the quantity and only apply to serial-tracked models.
    expect(
      (
        await bill([{ productId: serialProduct, quantity: 2, unitCodes: [codes.rows[0].code] }])
      ).json().error.code,
    ).toBe('UNIT_CODES_INVALID');
    expect(
      (
        await bill([{ productId: bulkProduct, quantity: 1, unitCodes: [codes.rows[0].code] }])
      ).json().error.code,
    ).toBe('UNIT_CODES_INVALID');
    // A unit of a different model is refused.
    const otherUnit = (
      await pool.query<{ code: string }>(
        `SELECT u.code FROM inventory_units u WHERE u.product_id<>$1 AND u.state='available' LIMIT 1`,
        [serialProduct],
      )
    ).rows[0];
    if (otherUnit)
      expect(
        (
          await bill([{ productId: serialProduct, quantity: 1, unitCodes: [otherUnit.code] }])
        ).json().error.code,
      ).toBe('UNIT_NOT_AVAILABLE');
    expect(
      (await pool.query('SELECT available FROM catalogue_products WHERE id=$1', [serialProduct]))
        .rows[0].available,
    ).toBe(2);
  });

  it('saves Excel-style grid edits row by row with version checks, audit and SKU aliases', async () => {
    const password = 'catalogue grid password 123';
    const hash = await argon2.hash(password, { type: argon2.argon2id });
    const ids = { owner: randomUUID(), admin: randomUUID(), seller: randomUUID() };
    const emails = {
      owner: `grid-owner-${randomUUID()}@example.com`,
      admin: `grid-admin-${randomUUID()}@example.com`,
      seller: `grid-seller-${randomUUID()}@example.com`,
    };
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Grid Owner',$2,$7,'super_admin',now()),($3,'Grid Admin',$4,$7,'admin',now()),
             ($5,'Grid Seller',$6,$7,'seller',now())`,
      [ids.owner, emails.owner, ids.admin, emails.admin, ids.seller, emails.seller, hash],
    );
    const headersFor = async (email: string) => {
      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: origin,
        payload: { email, password },
      });
      return {
        ...origin,
        cookie: String(login.headers['set-cookie']).split(';')[0],
        'x-csrf-token': login.json().csrfToken,
      };
    };
    const owner = await headersFor(emails.owner);
    const admin = await headersFor(emails.admin);
    const seller = await headersFor(emails.seller);
    const tag = randomUUID().slice(0, 8);
    const products = [randomUUID(), randomUUID(), randomUUID()];
    for (const [index, id] of products.entries())
      await pool.query(
        `INSERT INTO catalogue_products(id,sku,name,brand,series,price_paise,mrp_paise,available)
         VALUES($1,$2,$3,'Acme','Grid',10000,12000,4)`,
        [id, `GRID-${tag}-${index}`, `Grid Car ${tag} ${index}`],
      );

    const category = await app.inject({
      method: 'POST',
      url: '/api/admin/categories',
      headers: admin,
      payload: { name: `Muscle ${tag}` },
    });
    expect(category.statusCode).toBe(201);
    const categoryId = category.json().category.id as string;
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/admin/categories',
          headers: admin,
          payload: { name: ` muscle ${tag.toUpperCase()} ` },
        })
      ).statusCode,
    ).toBe(409);

    const grid = await app.inject({
      method: 'GET',
      url: `/api/admin/catalogue-grid?q=${tag}&sort=name&dir=asc`,
      headers: admin,
    });
    expect(grid.statusCode).toBe(200);
    const rows = grid.json().rows as { id: string; version: number; code: string }[];
    expect(rows.map((row) => row.id)).toEqual(products);
    expect(
      (await app.inject({ method: 'GET', url: '/api/admin/catalogue-grid', headers: seller }))
        .statusCode,
    ).toBe(403);

    const save = (body: Record<string, unknown>) =>
      app.inject({
        method: 'PATCH',
        url: '/api/admin/catalogue-grid',
        headers: admin,
        payload: body,
      });
    const batchId = randomUUID();
    const saved = await save({
      batchId,
      rows: [
        {
          id: products[0],
          version: 1,
          changes: { pricePaise: 9000, categoryId, offer: ' Diwali ' },
        },
        { id: products[1], version: 7, changes: { name: 'Stale edit' } },
        { id: products[2], version: 1, changes: { pricePaise: 20000 } },
        { id: products[2], version: 1, changes: { available: 99 } },
      ],
    });
    expect(saved.statusCode, saved.body).toBe(200);
    const results = saved.json().results as {
      id: string;
      status: string;
      errors?: object;
      row?: { version: number };
    }[];
    expect(results.map((result) => result.status)).toEqual([
      'ok',
      'conflict',
      'invalid',
      'invalid',
    ]);
    expect(results[0].row).toMatchObject({
      version: 2,
      pricePaise: 9000,
      categoryId,
      offer: 'Diwali',
    });
    expect(results[1].row).toMatchObject({ version: 1, name: `Grid Car ${tag} 1` });
    expect(results[2].errors).toHaveProperty('pricePaise');
    expect(results[3].errors).toHaveProperty('available');
    const audits = await pool.query<{ field: string }>(
      `SELECT metadata->>'field' AS field FROM identity_audit_log
        WHERE action='product.cell_updated' AND metadata->>'batchId'=$1 ORDER BY metadata->>'field'`,
      [batchId],
    );
    expect(audits.rows.map((row) => row.field)).toEqual(['categoryId', 'offer', 'pricePaise']);
    expect(
      (await pool.query('SELECT available FROM catalogue_products WHERE id=$1', [products[2]]))
        .rows[0].available,
    ).toBe(4);
    const filtered = await app.inject({
      method: 'GET',
      url: `/api/admin/catalogue-grid?categoryId=${categoryId}`,
      headers: admin,
    });
    expect((filtered.json().rows as { id: string }[]).map((row) => row.id)).toEqual([products[0]]);

    // Only the super admin may change a SKU; the old one keeps scanning.
    const oldSku = `GRID-${tag}-0`;
    const newSku = `grid-${tag}-renamed`;
    const rename = (headers: Record<string, string>, sku: string, version: number) =>
      app.inject({
        method: 'POST',
        url: `/api/admin/products/${products[0]}/sku`,
        headers,
        payload: { sku, version },
      });
    expect((await rename(admin, newSku, 2)).statusCode).toBe(403);
    expect((await rename(owner, newSku, 1)).statusCode).toBe(409);
    expect((await rename(owner, `GRID-${tag}-1`, 2)).json().error.code).toBe('SKU_CONFLICT');
    const renamed = await rename(owner, newSku, 2);
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect(renamed.json().row).toMatchObject({ sku: newSku.toUpperCase(), version: 3 });
    for (const code of [oldSku, newSku])
      expect(
        (await app.inject({ method: 'GET', url: `/api/codes/${code}`, headers: seller })).json()
          .product.id,
      ).toBe(products[0]);
  });

  it('takes split payments that must match the total', async () => {
    const password = 'split payment password 123';
    const hash = await argon2.hash(password, { type: argon2.argon2id });
    const ids = { one: randomUUID(), two: randomUUID(), admin: randomUUID() };
    const emails = {
      one: `split-one-${randomUUID()}@example.com`,
      two: `split-two-${randomUUID()}@example.com`,
      admin: `split-admin-${randomUUID()}@example.com`,
    };
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Split One',$2,$7,'seller',now()),($3,'Split Two',$4,$7,'seller',now()),
             ($5,'Split Admin',$6,$7,'admin',now())`,
      [ids.one, emails.one, ids.two, emails.two, ids.admin, emails.admin, hash],
    );
    await pool.query(
      `INSERT INTO billing_settings(id,legal_name,invoice_prefix,default_tax_bps,active,created_by,activated_at)
       SELECT $1,'Tiny Kars','TK',0,true,$2,now()
        WHERE NOT EXISTS (SELECT 1 FROM billing_settings WHERE active)`,
      [randomUUID(), ids.admin],
    );
    const tax = (
      await pool.query<{ default_tax_bps: number }>(
        'SELECT default_tax_bps FROM billing_settings WHERE active',
      )
    ).rows[0].default_tax_bps;
    const productId = randomUUID();
    await pool.query(
      `INSERT INTO catalogue_products(id,sku,name,brand,series,price_paise,mrp_paise,available,published_at)
       VALUES($1,$2,'Split Car','Acme','Split',100000,100000,5,now())`,
      [productId, `SPLIT-${randomUUID()}`],
    );
    const total = 100000 + Math.floor((100000 * tax) / 10000);
    const headersFor = async (email: string) => {
      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: origin,
        payload: { email, password },
      });
      return {
        ...origin,
        cookie: String(login.headers['set-cookie']).split(';')[0],
        'x-csrf-token': login.json().csrfToken,
      };
    };
    const one = await headersFor(emails.one);
    const bill = (extra: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: '/api/billing/invoices',
        headers: one,
        payload: {
          channel: 'offline',
          idempotencyKey: randomUUID(),
          customerName: 'Walk-in customer',
          items: [{ productId, quantity: 1 }],
          ...extra,
        },
      });

    // Tenders must add up to the server's total, never the screen's.
    const short = await bill({
      payments: [
        { method: 'cash', amountPaise: 50000 },
        { method: 'upi', amountPaise: total - 50001 },
      ],
    });
    expect(short.statusCode).toBe(400);
    expect(short.json().error.code).toBe('PAYMENT_TOTAL_MISMATCH');
    expect(
      (await pool.query('SELECT available FROM catalogue_products WHERE id=$1', [productId]))
        .rows[0].available,
    ).toBe(5);

    // A split bill records each tender.
    const split = await bill({
      payments: [
        { method: 'cash', amountPaise: 50000 },
        { method: 'upi', amountPaise: total - 50000, reference: 'UPI-REF-42' },
      ],
    });
    expect(split.statusCode, split.body).toBe(201);
    expect(split.json().invoice).toMatchObject({ payment_method: 'split', total_paise: total });
    expect(split.json().invoice.payments).toEqual([
      { method: 'cash', amount_paise: 50000, reference: '' },
      { method: 'upi', amount_paise: total - 50000, reference: 'UPI-REF-42' },
    ]);
    const html = await app.inject({
      method: 'GET',
      url: `/api/billing/invoices/${split.json().invoice.id}/download`,
      headers: one,
    });
    expect(html.body).toContain('Cash ₹500.00 + UPI');
    // A single-method bill still gets its tender row.
    const single = await bill({ paymentMethod: 'card' });
    expect(single.json().invoice.payments).toEqual([
      { method: 'card', amount_paise: total, reference: '' },
    ]);
    await expect(
      pool.query('UPDATE billing_invoice_payments SET amount_paise=1 WHERE invoice_id=$1', [
        single.json().invoice.id,
      ]),
    ).rejects.toThrow('immutable');
  });

  it('freezes stock online while it is at an event, sells it there and brings it back', async () => {
    const password = 'event stock password 123';
    const hash = await argon2.hash(password, { type: argon2.argon2id });
    const ids = { admin: randomUUID(), seller: randomUUID(), owner: randomUUID() };
    const emails = {
      admin: `event-admin-${randomUUID()}@example.com`,
      seller: `event-seller-${randomUUID()}@example.com`,
      owner: `event-owner-${randomUUID()}@example.com`,
    };
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Event Admin',$2,$5,'admin',now()),($3,'Event Seller',$4,$5,'seller',now()),
             ($6,'Event Owner',$7,$5,'super_admin',now())`,
      [ids.admin, emails.admin, ids.seller, emails.seller, hash, ids.owner, emails.owner],
    );
    await pool.query(
      `INSERT INTO billing_settings(id,legal_name,invoice_prefix,default_tax_bps,active,created_by,activated_at)
       SELECT $1,'Tiny Kars','TK',0,true,$2,now()
        WHERE NOT EXISTS (SELECT 1 FROM billing_settings WHERE active)`,
      [randomUUID(), ids.admin],
    );
    const bulk = randomUUID();
    const numbered = randomUUID();
    await pool.query(
      `INSERT INTO catalogue_products(id,sku,name,brand,series,price_paise,mrp_paise,available,published_at,serial_tracking)
       VALUES($1,$2,'Event Bulk Car','Acme','Event',20000,20000,3,now(),false),
             ($3,$4,'Event Numbered Car','Acme','Event',90000,90000,2,now(),true)`,
      [bulk, `EVT-${randomUUID()}`, numbered, `EVT-${randomUUID()}`],
    );
    for (const id of [randomUUID(), randomUUID()])
      await pool.query('INSERT INTO inventory_units(id,product_id,serial_code) VALUES($1,$2,$3)', [
        id,
        numbered,
        `EVT-UNIT-${randomUUID()}`,
      ]);
    const codes = await pool.query<{ id: string; code: string }>(
      `SELECT p.code, p.id FROM catalogue_products p WHERE p.id=ANY($1::uuid[])
       UNION ALL SELECT u.code, u.id FROM inventory_units u WHERE u.product_id=$2 ORDER BY 1`,
      [[bulk, numbered], numbered],
    );
    const codeOf = (id: string) => codes.rows.find((row) => row.id === id)!.code;
    const unitIds = (
      await pool.query<{ id: string }>(
        'SELECT id FROM inventory_units WHERE product_id=$1 ORDER BY created_at,id',
        [numbered],
      )
    ).rows.map((row) => row.id);
    const headersFor = async (email: string) => {
      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: origin,
        payload: { email, password },
      });
      return {
        ...origin,
        cookie: String(login.headers['set-cookie']).split(';')[0],
        'x-csrf-token': login.json().csrfToken,
      };
    };
    const admin = await headersFor(emails.admin);
    const seller = await headersFor(emails.seller);
    const today = (
      await pool.query<{ d: string }>(
        "SELECT to_char((now() AT TIME ZONE 'Asia/Kolkata')::date,'YYYY-MM-DD') AS d",
      )
    ).rows[0].d;
    const created = await app.inject({
      method: 'POST',
      url: '/api/events',
      headers: admin,
      payload: {
        name: 'Comic Con Hyderabad',
        venue: 'HITEX Hall 3',
        startsOn: today,
        endsOn: today,
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    // It starts today, so it is live at once; this test packs it first, as if made the day before.
    expect(created.json().event.status).toBe('live');
    await pool.query("UPDATE events SET status='planned' WHERE id=$1", [created.json().event.id]);
    const event = created.json().event as { id: string; version: number };
    // The website message is the super admin's: an admin cannot switch it on.
    const announce = (headers: Record<string, string>, payload: Record<string, unknown>) =>
      app.inject({ method: 'PATCH', url: `/api/events/${event.id}`, headers, payload });
    expect(
      (await announce(admin, { showMessage: true, version: event.version })).json().error.code,
    ).toBe('FORBIDDEN');
    const owner = await headersFor(emails.owner);
    // Only https links, so "Get directions" can never run a script.
    expect(
      (await announce(owner, { mapUrl: 'javascript:alert(1)', version: event.version })).statusCode,
    ).toBe(400);
    const announced = await announce(owner, {
      stall: 'Hall 3, Stall 12',
      mapUrl: 'https://maps.app.goo.gl/hitex-hall-3',
      timings: '10 am – 8 pm',
      highlight: 'Show-only prices on Hot Wheels premium',
      showMessage: true,
      version: event.version,
    });
    expect(announced.statusCode, announced.body).toBe(200);
    event.version = announced.json().event.version;
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/events',
          headers: seller,
          payload: { name: 'Not allowed', startsOn: today, endsOn: today },
        })
      ).statusCode,
    ).toBe(403);
    const announcement = await app.inject({
      method: 'GET',
      url: '/api/storefront/event-announcement',
    });
    // No free-text note is needed: shoppers get the template filled from these details.
    expect(announcement.json().announcement).toMatchObject({
      name: 'Comic Con Hyderabad',
      venue: 'HITEX Hall 3',
      stall: 'Hall 3, Stall 12',
      mapUrl: 'https://maps.app.goo.gl/hitex-hall-3',
      timings: '10 am – 8 pm',
      highlight: 'Show-only prices on Hot Wheels premium',
      homeMessage: '',
    });

    const scan = (code: string, direction: 'out' | 'back', key = randomUUID()) =>
      app.inject({
        method: 'POST',
        url: `/api/events/${event.id}/scan`,
        headers: seller,
        payload: { code, direction, idempotencyKey: key },
      });
    const store = async (id: string) =>
      (await pool.query('SELECT available FROM catalogue_products WHERE id=$1', [id])).rows[0]
        .available as number;
    // Packing: two bulk cars and one numbered unit go to the stall.
    const firstKey = randomUUID();
    expect((await scan(codeOf(bulk), 'out', firstKey)).json()).toMatchObject({
      atEvent: 1,
      storeAvailable: 2,
    });
    expect((await scan(codeOf(bulk), 'out', firstKey)).json()).toEqual({ replay: true });
    expect((await scan(codeOf(bulk), 'out')).json()).toMatchObject({
      atEvent: 2,
      storeAvailable: 1,
    });
    expect((await scan(codeOf(unitIds[1]), 'out')).statusCode).toBe(200);
    expect(await store(bulk)).toBe(1);
    expect(await store(numbered)).toBe(1);
    expect((await scan(codeOf(unitIds[1]), 'out')).json().error.code).toBe('UNIT_AT_EVENT');
    // The website now offers only what is left in the store, and says where the rest is.
    const shop = (
      await app.inject({ method: 'GET', url: `/api/products/${bulk}`, headers: seller })
    ).json();
    expect(shop.product ?? shop).toMatchObject({ available: 1, atEvent: 'Comic Con Hyderabad' });

    const bill = (items: Record<string, unknown>[], extra: Record<string, unknown> = {}) =>
      app.inject({
        method: 'POST',
        url: '/api/billing/invoices',
        headers: seller,
        payload: {
          channel: 'offline',
          idempotencyKey: randomUUID(),
          customerName: 'Event visitor',
          paymentMethod: 'upi',
          items,
          ...extra,
        },
      });
    // The unit at the event cannot be sold at the shop counter, nor billed before the event opens.
    expect(
      (await bill([{ productId: numbered, quantity: 1, unitCodes: [codeOf(unitIds[1])] }])).json()
        .error.code,
    ).toBe('UNIT_NOT_AVAILABLE');
    expect(
      (await bill([{ productId: bulk, quantity: 1 }], { eventId: event.id })).json().error.code,
    ).toBe('EVENT_NOT_LIVE');
    const live = await app.inject({
      method: 'PATCH',
      url: `/api/events/${event.id}`,
      headers: admin,
      payload: { status: 'live', version: event.version },
    });
    expect(live.json().event).toMatchObject({ status: 'live', atStall: 3 });
    // Selling at the event uses the stall's stock; the store is untouched.
    const sold = await bill(
      [
        { productId: bulk, quantity: 1 },
        { productId: numbered, quantity: 1, unitCodes: [codeOf(unitIds[1])] },
      ],
      { eventId: event.id },
    );
    expect(sold.statusCode, sold.body).toBe(201);
    expect(sold.json().invoice.event_id).toBe(event.id);
    expect(await store(bulk)).toBe(1);
    expect(await store(numbered)).toBe(1);
    expect(
      (await bill([{ productId: bulk, quantity: 2 }], { eventId: event.id })).json().error.code,
    ).toBe('INSUFFICIENT_STOCK');

    // Bringing the last bulk car back puts it on sale online again.
    expect((await scan(codeOf(bulk), 'back')).json()).toMatchObject({
      atEvent: 0,
      storeAvailable: 2,
    });
    expect((await scan(codeOf(bulk), 'back')).json().error.code).toBe('NOT_AT_EVENT');
    const board = await app.inject({
      method: 'GET',
      url: `/api/events/${event.id}`,
      headers: seller,
    });
    expect(
      (board.json().board as { productId: string }[]).find((row) => row.productId === bulk),
    ).toMatchObject({ taken: 2, returned: 1, sold: 1, atStall: 0, store: 2 });

    // "Return everything" puts the stall back on sale with a reason, without scanning.
    await scan(codeOf(bulk), 'out');
    const close = () =>
      app.inject({ method: 'POST', url: `/api/events/${event.id}/close`, headers: admin });
    const returned = await app.inject({
      method: 'POST',
      url: `/api/events/${event.id}/return-all`,
      headers: admin,
      payload: { reason: 'End of day, counted by hand' },
    });
    expect(returned.json()).toEqual({ returned: 1 });
    expect(await store(bulk)).toBe(2);
    // Ending the event puts whatever is still at the stall back on the website too.
    await scan(codeOf(bulk), 'out');
    expect(await store(bulk)).toBe(1);
    expect((await close()).json()).toEqual({ closed: true, returned: 1 });
    expect(await store(bulk)).toBe(2);
    expect(
      (await app.inject({ method: 'GET', url: '/api/storefront/event-announcement' })).json()
        .announcement,
    ).toBeNull();
    expect((await scan(codeOf(bulk), 'out')).json().error.code).toBe('EVENT_CLOSED');
    const audit = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM event_movements WHERE event_id=$1',
      [event.id],
    );
    expect(audit.rows[0].n).toBe(10);
  });

  it('stocks in supplier deliveries piece by piece with their own SKUs and prices', async () => {
    const password = 'purchase password 123';
    const hash = await argon2.hash(password, { type: argon2.argon2id });
    const ids = { admin: randomUUID(), seller: randomUUID() };
    const emails = {
      admin: `buy-admin-${randomUUID()}@example.com`,
      seller: `buy-seller-${randomUUID()}@example.com`,
    };
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Buy Admin',$2,$5,'admin',now()),($3,'Buy Seller',$4,$5,'seller',now())`,
      [ids.admin, emails.admin, ids.seller, emails.seller, hash],
    );
    // An older model counted only by quantity, with 2 on the shelf.
    const older = randomUUID();
    const brand = `Acme ${randomUUID().slice(0, 6)}`;
    await pool.query(
      `INSERT INTO catalogue_products(id,sku,name,brand,series,price_paise,mrp_paise,available,serial_tracking,published_at)
       VALUES($1,$2,'Older Car',$3,$3,30000,30000,2,false,now())`,
      [older, `BUY-${randomUUID()}`, brand],
    );
    const headersFor = async (email: string) => {
      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: origin,
        payload: { email, password },
      });
      return {
        ...origin,
        cookie: String(login.headers['set-cookie']).split(';')[0],
        'x-csrf-token': login.json().csrfToken,
      };
    };
    const admin = await headersFor(emails.admin);
    const seller = await headersFor(emails.seller);
    const call = (method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) =>
      app.inject({ method, url, headers: admin, ...(payload ? { payload } : {}) });
    const supplierName = `Diecast Traders ${randomUUID().slice(0, 6)}`;
    const piece = (name: string, purchase: number, sticker: number, piecesInSet = 1) => ({
      name,
      brand,
      scale: '1:64',
      purchasePricePaise: purchase,
      stickerPricePaise: sticker,
      piecesInSet,
    });

    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/admin/stock-in',
          headers: seller,
          payload: { supplierName, rows: [piece('Ferrari F80', 75254, 99900)] },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await call('POST', '/api/admin/stock-in', {
          supplierName,
          rows: [{ name: 'No brand', purchasePricePaise: 1, stickerPricePaise: 1 }],
        })
      ).json().error.code,
    ).toBe('STOCK_IN_ROW');

    // Two F80s at different sticker prices, a set of 6, and two more of the older model.
    const saved = await call('POST', '/api/admin/stock-in', {
      supplierName,
      supplierInvoiceNo: '7536',
      supplierInvoiceDate: '2026-12-11',
      shippingPaise: 35000,
      rows: [
        piece('Ferrari F80', 75254, 99900),
        piece('Ferrari F80', 75254, 89900),
        piece('BMW Edition Set', 306684, 399900, 6),
        { productId: older, purchasePricePaise: 12000, stickerPricePaise: 25000 },
        { productId: older, purchasePricePaise: 12000, stickerPricePaise: 28000 },
      ],
    });
    expect(saved.statusCode, saved.body).toBe(201);
    const receipt = saved.json().receipt as {
      id: string;
      receiptNumber: string;
      status: string;
      units: number;
      totalCostPaise: number;
      pieces: {
        code: string;
        name: string;
        purchasePricePaise: number;
        stickerPricePaise: number;
        piecesTotal: number;
        piecesLeft: number;
        state: string;
      }[];
    };
    expect(receipt).toMatchObject({
      status: 'posted',
      units: 5,
      totalCostPaise: 75254 * 2 + 306684 + 24000,
    });
    expect(receipt.receiptNumber).toMatch(/^PR-\d{4}-\d{5}$/);
    expect(receipt.pieces).toHaveLength(5);
    expect(receipt.pieces.every((p) => /^[1-9]\d{6}$/.test(p.code))).toBe(true);
    expect(new Set(receipt.pieces.map((p) => p.code)).size).toBe(5);
    expect(receipt.pieces.find((p) => p.name === 'BMW Edition Set')).toMatchObject({
      piecesTotal: 6,
      piecesLeft: 6,
      purchasePricePaise: 306684,
      stickerPricePaise: 399900,
      state: 'available',
    });
    // Every scanned SKU resolves to its own piece.
    const code = receipt.pieces[0].code;
    const resolved = (await call('GET', `/api/codes/${code}`)).json();
    expect(resolved.found).toBe(true);

    // New models are created once, hidden from the website, at the lowest sticker price.
    const f80 = await pool.query<{
      id: string;
      price_paise: number;
      available: number;
      published_at: Date | null;
      serial_tracking: boolean;
    }>(
      'SELECT id,price_paise,available,published_at,serial_tracking FROM catalogue_products WHERE name=$1 AND brand=$2',
      ['Ferrari F80', brand],
    );
    expect(f80.rows).toHaveLength(1);
    expect(f80.rows[0]).toMatchObject({
      price_paise: 89900,
      available: 2,
      published_at: null,
      serial_tracking: true,
    });
    // The older model's 2 shelf pieces got SKUs too; it now counts 4 pieces.
    const olderNow = await pool.query<{
      available: number;
      serial_tracking: boolean;
      price_paise: number;
    }>('SELECT available,serial_tracking,price_paise FROM catalogue_products WHERE id=$1', [older]);
    expect(olderNow.rows[0]).toEqual({ available: 4, serial_tracking: true, price_paise: 25000 });
    expect(
      (await pool.query('SELECT 1 FROM inventory_units WHERE product_id=$1', [older])).rowCount,
    ).toBe(4);
    // A second delivery of the same model by name adds to it rather than duplicating it.
    const again = await call('POST', '/api/admin/stock-in', {
      supplierName,
      rows: [piece('Ferrari F80', 70000, 85000)],
    });
    expect(again.statusCode, again.body).toBe(201);
    expect(
      (
        await pool.query('SELECT price_paise,available FROM catalogue_products WHERE id=$1', [
          f80.rows[0].id,
        ])
      ).rows[0],
    ).toEqual({ price_paise: 85000, available: 3 });
    // Selling the cheapest piece moves the website price to the next lowest.
    // Selling the cheapest piece moves the website price to the next lowest.
    await pool.query("UPDATE inventory_units SET state='sold' WHERE purchase_receipt_id=$1", [
      again.json().receipt.id,
    ]);
    await pool.query('UPDATE catalogue_products SET available=available-1 WHERE id=$1', [
      f80.rows[0].id,
    ]);

    expect(
      (await pool.query('SELECT price_paise FROM catalogue_products WHERE id=$1', [f80.rows[0].id]))
        .rows[0].price_paise,
    ).toBe(89900);

    // The supplier's invoice is kept privately with the purchase; the type comes from its bytes.
    const boundary = 'tinykarsboundary';
    const upload = (name: string, bytes: Buffer, headers = admin) =>
      app.inject({
        method: 'PUT',
        url: `/api/admin/purchases/${receipt.id}/attachment`,
        headers: { ...headers, 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload: Buffer.concat([
          Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/pdf\r\n\r\n`,
          ),
          bytes,
          Buffer.from(`\r\n--${boundary}--\r\n`),
        ]),
      });
    const pdf = Buffer.from('%PDF-1.4\n% invoice 7536\n');
    expect((await upload('invoice.pdf', pdf, seller)).statusCode).toBe(403);
    expect(
      (await upload('fake.pdf', Buffer.from('<html>not a pdf</html>'))).json().error.code,
    ).toBe('INVALID_FILE');
    const attached = await upload('Sales_7536.pdf', pdf);
    expect(attached.statusCode, attached.body).toBe(201);
    const download = await call('GET', `/api/admin/purchases/${receipt.id}/attachment`);
    expect(download.headers['content-type']).toBe('application/pdf');
    expect(download.headers['content-disposition']).toContain('Sales_7536.pdf');
    expect(download.rawPayload.equals(pdf)).toBe(true);
    const listed = (await call('GET', '/api/admin/purchases'))
      .json()
      .items.find((row: { id: string }) => row.id === receipt.id);
    expect(listed).toMatchObject({
      attachment: { fileName: 'Sales_7536.pdf' },
      shippingPaise: 35000,
    });
    await expect(
      pool.query('UPDATE purchase_receipt_lines SET quantity=1 WHERE receipt_id=$1', [receipt.id]),
    ).rejects.toThrow('immutable');

    // Undo takes the pieces back out; refused once any piece from it is sold.
    const undone = await call('POST', `/api/admin/purchases/${receipt.id}/reverse`, {
      reason: 'Wrong supplier invoice',
    });
    expect(undone.statusCode, undone.body).toBe(200);
    expect(undone.json().receipt.status).toBe('reversed');
    expect(
      (await pool.query('SELECT available FROM catalogue_products WHERE id=$1', [f80.rows[0].id]))
        .rows[0].available,
    ).toBe(0);
    const third = await call('POST', '/api/admin/stock-in', {
      supplierName,
      rows: [piece('Ferrari F80', 70000, 85000)],
    });
    await pool.query("UPDATE inventory_units SET state='sold' WHERE purchase_receipt_id=$1", [
      third.json().receipt.id,
    ]);
    const refused = await call('POST', `/api/admin/purchases/${third.json().receipt.id}/reverse`, {
      reason: 'Too late',
    });
    expect(refused.json().error.code).toBe('PURCHASE_STOCK_SOLD');
  });

  it('keeps one stock sheet row per SKU with purchase, sticker and sold price and profit', async () => {
    const password = 'stock sheet password 123';
    const hash = await argon2.hash(password, { type: argon2.argon2id });
    const ids = { admin: randomUUID(), owner: randomUUID(), seller: randomUUID() };
    const emails = {
      admin: `sheet-admin-${randomUUID()}@example.com`,
      owner: `sheet-owner-${randomUUID()}@example.com`,
      seller: `sheet-seller-${randomUUID()}@example.com`,
    };
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Sheet Admin',$2,$7,'admin',now()),($3,'Sheet Owner',$4,$7,'super_admin',now()),
             ($5,'Sheet Seller',$6,$7,'seller',now())`,
      [ids.admin, emails.admin, ids.owner, emails.owner, ids.seller, emails.seller, hash],
    );
    await pool.query(
      `INSERT INTO billing_settings(id,legal_name,invoice_prefix,default_tax_bps,active,created_by,activated_at)
       SELECT $1,'Tiny Kars','TK',0,true,$2,now()
        WHERE NOT EXISTS (SELECT 1 FROM billing_settings WHERE active)`,
      [randomUUID(), ids.admin],
    );
    const headersFor = async (email: string) => {
      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: origin,
        payload: { email, password },
      });
      return {
        ...origin,
        cookie: String(login.headers['set-cookie']).split(';')[0],
        'x-csrf-token': login.json().csrfToken,
      };
    };
    const admin = await headersFor(emails.admin);
    const owner = await headersFor(emails.owner);
    const seller = await headersFor(emails.seller);
    const name = `Sheet Car ${randomUUID().slice(0, 8)}`;
    const saved = await app.inject({
      method: 'POST',
      url: '/api/admin/stock-in',
      headers: admin,
      payload: {
        supplierName: `Sheet Supplier ${randomUUID().slice(0, 6)}`,
        rows: [
          { name, brand: 'Acme', purchasePricePaise: 30000, stickerPricePaise: 50000 },
          { name, brand: 'Acme', purchasePricePaise: 30000, stickerPricePaise: 50000 },
        ],
      },
    });
    expect(saved.statusCode, saved.body).toBe(201);
    const [first, second] = saved.json().receipt.pieces as { code: string; productId: string }[];
    await pool.query('UPDATE catalogue_products SET published_at=now() WHERE id=$1', [
      first.productId,
    ]);
    const sheet = async (query: string, headers = admin) =>
      app.inject({ method: 'GET', url: `/api/admin/stock-sheet?${query}`, headers });
    expect((await sheet(`q=${first.code}`, seller)).statusCode).toBe(403);
    const before = (await sheet(`q=${encodeURIComponent(name)}`)).json();
    expect(before.total, JSON.stringify(before)).toBe(2);
    expect(before.items[0]).toMatchObject({
      name,
      brand: 'Acme',
      purchasePricePaise: 30000,
      stickerPricePaise: 50000,
      soldPricePaise: null,
      profitPaise: null,
      status: 'in_stock',
    });

    // Sold on a bill with a discount, paid partly in cash and partly by UPI. Earlier tests may
    // have switched on GST; the bill total follows whatever rate is active.
    const taxBps = (
      await pool.query<{ default_tax_bps: number }>(
        'SELECT default_tax_bps FROM billing_settings WHERE active',
      )
    ).rows[0].default_tax_bps;
    const billTotal = 45000 + Math.floor((45000 * taxBps) / 10000);
    const issued = await app.inject({
      method: 'POST',
      url: '/api/billing/invoices',
      headers: admin,
      payload: {
        channel: 'offline',
        idempotencyKey: randomUUID(),
        customerName: 'Walk-in customer',
        discountPaise: 5000,
        payments: [
          { method: 'cash', amountPaise: 20000 },
          { method: 'upi', amountPaise: billTotal - 20000 },
        ],
        items: [{ productId: first.productId, quantity: 1, unitCodes: [first.code] }],
      },
    });
    expect(issued.statusCode, issued.body).toBe(201);
    const invoice = issued.json().invoice as {
      invoice_number: string;
      subtotal_paise: number;
      discount_paise: number;
    };
    const soldPrice = invoice.subtotal_paise - invoice.discount_paise;
    const sold = (await sheet(`q=${first.code}`)).json();
    expect(sold.items[0]).toMatchObject({
      code: first.code,
      status: 'sold',
      soldVia: 'counter',
      soldPricePaise: soldPrice,
      profitPaise: soldPrice - 30000,
      billNo: invoice.invoice_number,
      payment: `CASH ₹200.00 + UPI ₹${((billTotal - 20000) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`,
    });
    expect(sold.items[0].soldAt).toBeTruthy();
    // Filters and totals: the bill number finds the piece; status narrows the rows.
    expect((await sheet(`q=${invoice.invoice_number}`)).json().total).toBe(1);
    const totals = (await sheet(`q=${encodeURIComponent(name)}`)).json().totals;
    expect(totals).toEqual({
      pieces: 2,
      soldPieces: 1,
      purchasePaise: 60000,
      soldPaise: soldPrice,
      profitPaise: soldPrice - 30000,
    });
    expect(
      (await sheet(`q=${encodeURIComponent(name)}&status=in_stock`))
        .json()
        .items.map((row: { code: string }) => row.code),
    ).toEqual([second.code]);
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    expect(
      (await sheet(`q=${encodeURIComponent(name)}&soldFrom=${today}&soldTo=${today}`)).json().total,
    ).toBe(1);

    // Cancelling the bill puts the piece back and clears its sale.
    const cancelled = await app.inject({
      method: 'POST',
      url: `/api/billing/invoices/${issued.json().invoice.id}/cancel`,
      headers: owner,
      payload: { reason: 'Customer changed their mind' },
    });
    expect(cancelled.statusCode, cancelled.body).toBe(201);
    expect((await sheet(`q=${first.code}`)).json().items[0]).toMatchObject({
      status: 'in_stock',
      soldPricePaise: null,
      billNo: null,
    });

    // Only the super admin corrects prices or takes a piece out.
    const patch = (headers: Record<string, string>, payload: Record<string, unknown>) =>
      app.inject({ method: 'PATCH', url: `/api/admin/units/${second.code}`, headers, payload });
    expect((await patch(admin, { stickerPricePaise: 45000 })).statusCode).toBe(403);
    const repriced = await patch(owner, { stickerPricePaise: 45000 });
    expect(repriced.statusCode, repriced.body).toBe(200);
    expect(repriced.json().unit).toMatchObject({
      stickerPricePaise: 45000,
      purchasePricePaise: 30000,
    });
    expect(
      (
        await pool.query('SELECT price_paise FROM catalogue_products WHERE id=$1', [
          first.productId,
        ])
      ).rows[0].price_paise,
    ).toBe(45000);
    const remove = (headers: Record<string, string>) =>
      app.inject({
        method: 'POST',
        url: `/api/admin/units/${second.code}/remove`,
        headers,
        payload: { reason: 'Box crushed' },
      });
    expect((await remove(admin)).statusCode).toBe(403);
    const removed = await remove(owner);
    expect(removed.statusCode, removed.body).toBe(200);
    expect(removed.json().unit).toMatchObject({ status: 'removed', removedReason: 'Box crushed' });
    expect((await remove(owner)).json().error.code).toBe('UNIT_NOT_IN_STOCK');
    expect(
      (await pool.query('SELECT available FROM catalogue_products WHERE id=$1', [first.productId]))
        .rows[0].available,
    ).toBe(1);
  });

  it('keeps label designs on the server for the super admin and prints one label per piece', async () => {
    const password = 'label password 123';
    const hash = await argon2.hash(password, { type: argon2.argon2id });
    const ids = { admin: randomUUID(), owner: randomUUID() };
    const emails = {
      admin: `label-admin-${randomUUID()}@example.com`,
      owner: `label-owner-${randomUUID()}@example.com`,
    };
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Label Admin',$2,$5,'admin',now()),($3,'Label Owner',$4,$5,'super_admin',now())`,
      [ids.admin, emails.admin, ids.owner, emails.owner, hash],
    );
    const headersFor = async (email: string) => {
      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: origin,
        payload: { email, password },
      });
      return {
        ...origin,
        cookie: String(login.headers['set-cookie']).split(';')[0],
        'x-csrf-token': login.json().csrfToken,
      };
    };
    const admin = await headersFor(emails.admin);
    const owner = await headersFor(emails.owner);
    const call = (
      headers: Record<string, string>,
      method: 'GET' | 'POST' | 'PUT' | 'DELETE',
      url: string,
      payload?: Record<string, unknown>,
    ) => app.inject({ method, url, headers, ...(payload ? { payload } : {}) });

    // A starting design ships with the shop and is the default.
    const listed = (await call(admin, 'GET', '/api/admin/label-templates')).json().items as {
      id: string;
      isDefault: boolean;
      elements: { type: string }[];
    }[];
    const standard = listed.find((template) => template.isDefault)!;
    expect(standard.elements.map((element) => element.type)).toContain('barcode');

    const design = {
      name: 'Price tag 38 × 25',
      widthMm: 38,
      heightMm: 25,
      elements: [
        { id: 'bar', type: 'barcode', field: 'code', x: 2, y: 2, w: 34, h: 10 },
        {
          id: 'mrp',
          type: 'text',
          field: 'mrp',
          text: 'MRP ',
          x: 1,
          y: 13,
          w: 36,
          h: 4,
          fontSize: 8,
          bold: true,
          align: 'center',
        },
        {
          id: 'logo',
          type: 'image',
          x: 1,
          y: 18,
          w: 6,
          h: 6,
          image: 'data:image/png;base64,iVBORw0KGgo=',
        },
      ],
    };
    expect((await call(admin, 'POST', '/api/admin/label-templates', design)).statusCode).toBe(403);
    const bad = await call(owner, 'POST', '/api/admin/label-templates', {
      ...design,
      elements: [{ id: 'x', type: 'image', x: 0, y: 0, w: 5, h: 5, image: 'javascript:alert(1)' }],
    });
    expect(bad.statusCode).toBe(400);
    const created = await call(owner, 'POST', '/api/admin/label-templates', design);
    expect(created.statusCode, created.body).toBe(201);
    const template = created.json().template as { id: string; version: number };
    const saved = await call(owner, 'PUT', `/api/admin/label-templates/${template.id}`, {
      ...design,
      name: 'Price tag',
      version: template.version,
    });
    expect(saved.statusCode, saved.body).toBe(200);
    // A save from a stale copy (another laptop) is refused rather than overwriting.
    expect(
      (
        await call(owner, 'PUT', `/api/admin/label-templates/${template.id}`, {
          ...design,
          version: template.version,
        })
      ).json().error.code,
    ).toBe('LABEL_TEMPLATE_CHANGED');
    expect(
      (await call(owner, 'POST', `/api/admin/label-templates/${template.id}/default`)).statusCode,
    ).toBe(200);
    const after = (await call(admin, 'GET', '/api/admin/label-templates')).json().items as {
      id: string;
      isDefault: boolean;
    }[];
    expect(after.filter((item) => item.isDefault).map((item) => item.id)).toEqual([template.id]);
    expect(
      (await call(owner, 'DELETE', `/api/admin/label-templates/${template.id}`)).json().error.code,
    ).toBe('LABEL_TEMPLATE_DEFAULT');
    await call(owner, 'POST', `/api/admin/label-templates/${standard.id}/default`);
    expect(
      (await call(admin, 'DELETE', `/api/admin/label-templates/${template.id}`)).statusCode,
    ).toBe(403);
    expect(
      (await call(owner, 'DELETE', `/api/admin/label-templates/${template.id}`)).statusCode,
    ).toBe(204);

    // One label per piece: a SKU prints its piece, a model prints every piece of it in stock.
    const name = `Label Car ${randomUUID().slice(0, 8)}`;
    const stocked = await call(admin, 'POST', '/api/admin/stock-in', {
      supplierName: `Label Supplier ${randomUUID().slice(0, 6)}`,
      rows: [
        { name, brand: 'Acme', purchasePricePaise: 10000, stickerPricePaise: 19900 },
        {
          name,
          brand: 'Acme',
          purchasePricePaise: 10000,
          stickerPricePaise: 24900,
          piecesInSet: 6,
        },
      ],
    });
    const pieces = stocked.json().receipt.pieces as { code: string; productId: string }[];
    const one = await call(admin, 'GET', `/api/admin/label-pieces?codes=${pieces[1].code},9999999`);
    expect(one.json()).toEqual({
      items: [
        expect.objectContaining({
          code: pieces[1].code,
          name,
          stickerPricePaise: 24900,
          piecesTotal: 6,
        }),
      ],
      unknown: ['9999999'],
    });
    const model = await call(
      admin,
      'GET',
      `/api/admin/label-pieces?products=${pieces[0].productId}`,
    );
    expect(
      model
        .json()
        .items.map((item: { code: string }) => item.code)
        .sort(),
    ).toEqual(pieces.map((piece) => piece.code).sort());
  });

  it('bills one row per SKU at its sticker price, with row discounts, set cars and coupons', async () => {
    const password = 'desk password 123';
    const hash = await argon2.hash(password, { type: argon2.argon2id });
    const ids = { admin: randomUUID(), seller: randomUUID(), owner: randomUUID() };
    const emails = {
      admin: `desk-admin-${randomUUID()}@example.com`,
      seller: `desk-seller-${randomUUID()}@example.com`,
      owner: `desk-owner-${randomUUID()}@example.com`,
    };
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Desk Admin',$2,$7,'admin',now()),($3,'Desk Seller',$4,$7,'seller',now()),
             ($5,'Desk Owner',$6,$7,'super_admin',now())`,
      [ids.admin, emails.admin, ids.seller, emails.seller, ids.owner, emails.owner, hash],
    );
    await pool.query(
      `INSERT INTO billing_settings(id,legal_name,invoice_prefix,default_tax_bps,active,created_by,activated_at)
       SELECT $1,'Tiny Kars','TK',0,true,$2,now()
        WHERE NOT EXISTS (SELECT 1 FROM billing_settings WHERE active)`,
      [randomUUID(), ids.admin],
    );
    const taxBps = (
      await pool.query<{ default_tax_bps: number }>(
        'SELECT default_tax_bps FROM billing_settings WHERE active',
      )
    ).rows[0].default_tax_bps;
    const withTax = (paise: number) => paise + Math.floor((paise * taxBps) / 10000);
    const headersFor = async (email: string) => {
      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: origin,
        payload: { email, password },
      });
      return {
        ...origin,
        cookie: String(login.headers['set-cookie']).split(';')[0],
        'x-csrf-token': login.json().csrfToken,
      };
    };
    const admin = await headersFor(emails.admin);
    const seller = await headersFor(emails.seller);
    const owner = await headersFor(emails.owner);
    // Fresh stock in: two F80s at different sticker prices and a set of 6. Not on the website.
    const name = `Desk F80 ${randomUUID().slice(0, 6)}`;
    const setName = `Desk BMW Set ${randomUUID().slice(0, 6)}`;
    const stocked = await app.inject({
      method: 'POST',
      url: '/api/admin/stock-in',
      headers: admin,
      payload: {
        supplierName: `Desk Supplier ${randomUUID().slice(0, 6)}`,
        rows: [
          { name, brand: 'Bburago', purchasePricePaise: 75000, stickerPricePaise: 99900 },
          { name, brand: 'Bburago', purchasePricePaise: 75000, stickerPricePaise: 89900 },
          {
            name: setName,
            brand: 'Majorette',
            purchasePricePaise: 300000,
            stickerPricePaise: 399900,
            piecesInSet: 6,
          },
        ],
      },
    });
    expect(stocked.statusCode, stocked.body).toBe(201);
    // SKUs are given out model by model, so each piece is found by its sticker price.
    const stockedPieces = stocked.json().receipt.pieces as {
      code: string;
      productId: string;
      stickerPricePaise: number;
    }[];
    const find = (sticker: number) => stockedPieces.find((p) => p.stickerPricePaise === sticker)!;
    const [dear, cheap, set] = [find(99900), find(89900), find(399900)];
    const bill = (headers: Record<string, string>, payload: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: '/api/billing/invoices',
        headers,
        payload: {
          channel: 'offline',
          idempotencyKey: randomUUID(),
          customerName: 'Walk-in customer',
          ...payload,
        },
      });
    const piece = async (code: string) =>
      (
        await pool.query(
          `SELECT state,sold_price_paise,sold_via,pieces_left,pieces_sold_paise FROM inventory_units WHERE code=$1`,
          [code],
        )
      ).rows[0];

    // Without a scanned label an unpublished model is not on sale; with its SKU it is.
    expect(
      (
        await bill(seller, {
          paymentMethod: 'cash',
          items: [{ productId: dear.productId, quantity: 1 }],
        })
      ).json().error.code,
    ).toBe('PRODUCT_UNAVAILABLE');
    // Sellers cannot give row discounts.
    expect(
      (
        await bill(seller, {
          paymentMethod: 'cash',
          items: [
            { productId: dear.productId, quantity: 1, unitCodes: [dear.code], discountPaise: 100 },
          ],
        })
      ).statusCode,
    ).toBe(403);

    // Two SKUs of the same model: two rows, each at its own sticker price, in the order scanned.
    const two = await bill(admin, {
      payments: [
        { method: 'cash', amountPaise: 50000 },
        { method: 'upi', amountPaise: withTax(99900 + 89900 - 10000) - 50000 },
      ],
      items: [
        { productId: cheap.productId, quantity: 1, unitCodes: [cheap.code] },
        { productId: dear.productId, quantity: 1, unitCodes: [dear.code], discountPaise: 10000 },
      ],
    });
    expect(two.statusCode, two.body).toBe(201);
    const twoInvoice = two.json().invoice as {
      id: string;
      subtotal_paise: number;
      discount_paise: number;
    };
    expect(twoInvoice).toMatchObject({ subtotal_paise: 189800, discount_paise: 10000 });
    const view = (
      await app.inject({
        method: 'GET',
        url: `/api/billing/invoices/${twoInvoice.id}`,
        headers: admin,
      })
    ).json();
    expect(
      view.invoice.items.map(
        (item: { sku: string; unit_price_paise: number; discount_paise: number }) => [
          item.sku,
          item.unit_price_paise,
          item.discount_paise,
        ],
      ),
    ).toEqual([
      [cheap.code, 89900, 0],
      [dear.code, 99900, 10000],
    ]);
    expect(await piece(dear.code)).toMatchObject({
      state: 'sold',
      sold_price_paise: 89900,
      sold_via: 'counter',
    });
    expect(await piece(cheap.code)).toMatchObject({ state: 'sold', sold_price_paise: 89900 });

    // Single cars from the set, by a seller at a price per car: the set stays with 4 left.
    const firstCars = await bill(seller, {
      paymentMethod: 'cash',
      items: [
        {
          productId: set.productId,
          quantity: 2,
          unitCodes: [set.code],
          pieceSale: true,
          unitPricePaise: 70000,
        },
      ],
    });
    expect(firstCars.statusCode, firstCars.body).toBe(201);
    expect(await piece(set.code)).toMatchObject({
      state: 'available',
      pieces_left: 4,
      pieces_sold_paise: 140000,
      sold_price_paise: null,
    });
    const setStock = async () =>
      (await pool.query('SELECT available FROM catalogue_products WHERE id=$1', [set.productId]))
        .rows[0].available;
    expect(await setStock()).toBe(1);
    expect(
      (
        await bill(seller, {
          paymentMethod: 'cash',
          items: [
            {
              productId: set.productId,
              quantity: 5,
              unitCodes: [set.code],
              pieceSale: true,
              unitPricePaise: 70000,
            },
          ],
        })
      ).json().error.code,
    ).toBe('PIECES_LEFT');
    // The whole set cannot be sold as one piece any more, only its remaining cars.
    expect(
      (
        await bill(seller, {
          paymentMethod: 'cash',
          items: [
            {
              productId: set.productId,
              quantity: 1,
              unitCodes: [cheap.code],
              pieceSale: true,
              unitPricePaise: 70000,
            },
          ],
        })
      ).statusCode,
    ).toBe(409);
    const lastCars = await bill(seller, {
      paymentMethod: 'cash',
      items: [
        {
          productId: set.productId,
          quantity: 4,
          unitCodes: [set.code],
          pieceSale: true,
          unitPricePaise: 65000,
        },
      ],
    });
    expect(lastCars.statusCode, lastCars.body).toBe(201);
    expect(await piece(set.code)).toMatchObject({
      state: 'sold',
      pieces_left: 0,
      pieces_sold_paise: 400000,
      sold_price_paise: 400000,
    });
    expect(await setStock()).toBe(0);
    const sheet = (
      await app.inject({
        method: 'GET',
        url: `/api/admin/stock-sheet?q=${set.code}`,
        headers: admin,
      })
    ).json();
    expect(sheet.items[0]).toMatchObject({
      status: 'sold',
      soldPricePaise: 400000,
      profitPaise: 100000,
    });
    // Cancelling the first bill puts its 2 cars back: the set is in stock again with 2 left.
    const cancelled = await app.inject({
      method: 'POST',
      url: `/api/billing/invoices/${firstCars.json().invoice.id}/cancel`,
      headers: owner,
      payload: { reason: 'Customer returned the cars' },
    });
    expect(cancelled.statusCode, cancelled.body).toBe(201);
    expect(await piece(set.code)).toMatchObject({
      state: 'available',
      pieces_left: 2,
      pieces_sold_paise: 260000,
      sold_price_paise: null,
    });
    expect(await setStock()).toBe(1);

    // A shop coupon, usable once: anyone may apply it; it is freed when its bill is cancelled.
    const coupon = `DESK${randomUUID().slice(0, 6).toUpperCase()}`;
    await pool.query(
      `INSERT INTO commerce_vouchers(id,code,kind,value,minimum_subtotal_paise,use_scope,expires_at,created_by)
       VALUES($1,$2,'percent',1000,0,'global_once',now()+interval '1 day',$3)`,
      [randomUUID(), coupon, ids.owner],
    );
    expect(
      (
        await bill(seller, {
          couponCode: 'NOPE-1234',
          paymentMethod: 'cash',
          items: [
            {
              productId: set.productId,
              quantity: 1,
              unitCodes: [set.code],
              pieceSale: true,
              unitPricePaise: 70000,
            },
          ],
        })
      ).json().error.code,
    ).toBe('COUPON_INVALID');
    const couponBill = await bill(seller, {
      couponCode: coupon.toLowerCase(),
      paymentMethod: 'cash',
      items: [
        {
          productId: set.productId,
          quantity: 1,
          unitCodes: [set.code],
          pieceSale: true,
          unitPricePaise: 70000,
        },
      ],
    });
    expect(couponBill.statusCode, couponBill.body).toBe(201);
    expect(couponBill.json().invoice).toMatchObject({
      coupon_code: coupon,
      coupon_discount_paise: 7000,
      discount_paise: 7000,
      total_paise: withTax(63000),
    });
    expect(await piece(set.code)).toMatchObject({
      pieces_left: 1,
      pieces_sold_paise: 260000 + 63000,
    });
    expect(
      (
        await bill(seller, {
          couponCode: coupon,
          paymentMethod: 'cash',
          items: [
            {
              productId: set.productId,
              quantity: 1,
              unitCodes: [set.code],
              pieceSale: true,
              unitPricePaise: 70000,
            },
          ],
        })
      ).json().error.code,
    ).toBe('COUPON_USED');
    await app.inject({
      method: 'POST',
      url: `/api/billing/invoices/${couponBill.json().invoice.id}/cancel`,
      headers: owner,
      payload: { reason: 'Wrong coupon' },
    });
    expect(
      (
        await pool.query('SELECT 1 FROM billing_coupon_uses WHERE invoice_id=$1', [
          couponBill.json().invoice.id,
        ])
      ).rowCount,
    ).toBe(0);
    expect(await piece(set.code)).toMatchObject({ pieces_left: 2, pieces_sold_paise: 260000 });
  });

  it('opens and closes events on their times and reports every piece with its profit', async () => {
    const password = 'clock password 123';
    const hash = await argon2.hash(password, { type: argon2.argon2id });
    const ids = { admin: randomUUID(), seller: randomUUID() };
    const emails = {
      admin: `clock-admin-${randomUUID()}@example.com`,
      seller: `clock-seller-${randomUUID()}@example.com`,
    };
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Clock Admin',$2,$5,'admin',now()),($3,'Clock Seller',$4,$5,'seller',now())`,
      [ids.admin, emails.admin, ids.seller, emails.seller, hash],
    );
    await pool.query(
      `INSERT INTO billing_settings(id,legal_name,invoice_prefix,default_tax_bps,active,created_by,activated_at)
       SELECT $1,'Tiny Kars','TK',0,true,$2,now()
        WHERE NOT EXISTS (SELECT 1 FROM billing_settings WHERE active)`,
      [randomUUID(), ids.admin],
    );
    const taxBps = (
      await pool.query<{ default_tax_bps: number }>(
        'SELECT default_tax_bps FROM billing_settings WHERE active',
      )
    ).rows[0].default_tax_bps;
    const headersFor = async (email: string) => {
      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: origin,
        payload: { email, password },
      });
      return {
        ...origin,
        cookie: String(login.headers['set-cookie']).split(';')[0],
        'x-csrf-token': login.json().csrfToken,
      };
    };
    const admin = await headersFor(emails.admin);
    const seller = await headersFor(emails.seller);
    const { runEventClock } = await import('./events/routes.js');
    // India time a few minutes either side of now, as the date-time picker sends it.
    const ist = (offsetMinutes: number) =>
      new Date(Date.now() + offsetMinutes * 60000 + 330 * 60000).toISOString().slice(0, 16);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/events',
          headers: admin,
          payload: { name: 'Backwards', startsAt: ist(60), endsAt: ist(30) },
        })
      ).json().error.code,
    ).toBe('EVENT_DATES');
    const created = await app.inject({
      method: 'POST',
      url: '/api/events',
      headers: admin,
      payload: {
        name: `Clock Expo ${randomUUID().slice(0, 6)}`,
        startsAt: ist(10),
        endsAt: ist(120),
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const event = created.json().event as {
      id: string;
      status: string;
      startsAt: string;
      endsAt: string;
    };
    expect(event).toMatchObject({ status: 'planned', startsAt: ist(10), endsAt: ist(120) });
    // Sales open by themselves once the start time comes.
    await runEventClock(pool);
    expect(
      (await pool.query('SELECT status FROM events WHERE id=$1', [event.id])).rows[0].status,
    ).toBe('planned');
    await pool.query("UPDATE events SET starts_at=now()-interval '1 minute' WHERE id=$1", [
      event.id,
    ]);
    await runEventClock(pool);
    const status = async () =>
      (await pool.query('SELECT status,auto_closed FROM events WHERE id=$1', [event.id])).rows[0];
    expect(await status()).toEqual({ status: 'live', auto_closed: false });

    const brand = `Clock ${randomUUID().slice(0, 6)}`;
    const stocked = await app.inject({
      method: 'POST',
      url: '/api/admin/stock-in',
      headers: admin,
      payload: {
        supplierName: `Clock Supplier ${randomUUID().slice(0, 6)}`,
        rows: [
          { name: 'Sold Car', brand, purchasePricePaise: 50000, stickerPricePaise: 80000 },
          { name: 'Unsold Car', brand, purchasePricePaise: 40000, stickerPricePaise: 60000 },
          {
            name: 'Six Set',
            brand,
            purchasePricePaise: 120000,
            stickerPricePaise: 180000,
            piecesInSet: 6,
          },
        ],
      },
    });
    const pieces = stocked.json().receipt.pieces as {
      code: string;
      productId: string;
      name: string;
    }[];
    const piece = (name: string) => pieces.find((p) => p.name === name)!;
    for (const p of pieces)
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/events/${event.id}/scan`,
            headers: seller,
            payload: { code: p.code, direction: 'out', idempotencyKey: randomUUID() },
          })
        ).statusCode,
      ).toBe(200);
    const sell = (items: Record<string, unknown>[], total: number) =>
      app.inject({
        method: 'POST',
        url: '/api/billing/invoices',
        headers: admin,
        payload: {
          channel: 'offline',
          eventId: event.id,
          idempotencyKey: randomUUID(),
          customerName: 'Expo visitor',
          payments: [{ method: 'upi', amountPaise: total + Math.floor((total * taxBps) / 10000) }],
          items,
        },
      });
    const first = await sell(
      [
        {
          productId: piece('Sold Car').productId,
          quantity: 1,
          unitCodes: [piece('Sold Car').code],
          discountPaise: 5000,
        },
      ],
      75000,
    );
    expect(first.statusCode, first.body).toBe(201);
    const cars = await sell(
      [
        {
          productId: piece('Six Set').productId,
          quantity: 2,
          unitCodes: [piece('Six Set').code],
          pieceSale: true,
          unitPricePaise: 35000,
        },
      ],
      70000,
    );
    expect(cars.statusCode, cars.body).toBe(201);

    // Past its end time the clock closes it: unsold pieces go back on the website.
    await pool.query("UPDATE events SET ends_at=now()-interval '1 second' WHERE id=$1", [event.id]);
    expect(await runEventClock(pool)).toBe(1);
    expect(await runEventClock(pool)).toBe(0);
    expect(await status()).toEqual({ status: 'closed', auto_closed: true });
    const unit = async (code: string) =>
      (
        await pool.query('SELECT state,event_id,pieces_left FROM inventory_units WHERE code=$1', [
          code,
        ])
      ).rows[0];
    expect(await unit(piece('Unsold Car').code)).toEqual({
      state: 'available',
      event_id: null,
      pieces_left: 1,
    });
    expect(await unit(piece('Six Set').code)).toEqual({
      state: 'available',
      event_id: null,
      pieces_left: 4,
    });
    expect(
      (
        await pool.query('SELECT available FROM catalogue_products WHERE id=$1', [
          piece('Unsold Car').productId,
        ])
      ).rows[0].available,
    ).toBe(1);

    // The report: every piece, what it sold for, its profit and the payments.
    expect(
      (await app.inject({ method: 'GET', url: `/api/events/${event.id}/report`, headers: seller }))
        .statusCode,
    ).toBe(403);
    const report = (
      await app.inject({ method: 'GET', url: `/api/events/${event.id}/report`, headers: admin })
    ).json().report;
    expect(report.event).toMatchObject({ status: 'closed', autoClosed: true });
    expect(report.totals).toMatchObject({
      piecesTaken: 3,
      piecesSold: 1,
      setsPartSold: 1,
      returned: 1,
      atEvent: 0,
      bills: 2,
      soldPaise: 75000 + 70000,
      costPaise: 50000 + 40000,
      profitPaise: 25000 + 30000,
    });
    expect(report.payments).toEqual([{ method: 'upi', amountPaise: report.totals.collectedPaise }]);
    const byName = (name: string) => report.pieces.find((p: { name: string }) => p.name === name);
    expect(byName('Sold Car')).toMatchObject({
      outcome: 'sold',
      soldPaise: 75000,
      profitPaise: 25000,
    });
    expect(byName('Six Set')).toMatchObject({
      outcome: 'part_sold',
      carsSold: 2,
      costPaise: 40000,
    });
    expect(byName('Unsold Car')).toMatchObject({ outcome: 'returned', soldPaise: null });

    const pdf = await app.inject({
      method: 'GET',
      url: `/api/events/${event.id}/report.pdf`,
      headers: admin,
    });
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect(pdf.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');
    const invoice = await app.inject({
      method: 'GET',
      url: `/api/billing/invoices/${first.json().invoice.id}/pdf`,
      headers: admin,
    });
    expect(invoice.headers['content-type']).toBe('application/pdf');
    expect(invoice.headers['content-disposition']).toMatch(/\.pdf"$/);
    expect(invoice.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('keeps the 7-digit series for pieces, lets the super admin change a SKU and type one at stock in', async () => {
    const password = 'sku password 123';
    const hash = await argon2.hash(password, { type: argon2.argon2id });
    const ids = { admin: randomUUID(), owner: randomUUID() };
    const emails = {
      admin: `sku-admin-${randomUUID()}@example.com`,
      owner: `sku-owner-${randomUUID()}@example.com`,
    };
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Sku Admin',$2,$5,'admin',now()),($3,'Sku Owner',$4,$5,'super_admin',now())`,
      [ids.admin, emails.admin, ids.owner, emails.owner, hash],
    );
    const headersFor = async (email: string) => {
      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: origin,
        payload: { email, password },
      });
      return {
        ...origin,
        cookie: String(login.headers['set-cookie']).split(';')[0],
        'x-csrf-token': login.json().csrfToken,
      };
    };
    const admin = await headersFor(emails.admin);
    const owner = await headersFor(emails.owner);
    const typed = `${Math.floor(100000 + Math.random() * 899999)}`;
    const name = `Sku Car ${randomUUID().slice(0, 6)}`;
    const stockIn = (rows: Record<string, unknown>[]) =>
      app.inject({
        method: 'POST',
        url: '/api/admin/stock-in',
        headers: admin,
        payload: { supplierName: `Sku Supplier ${randomUUID().slice(0, 6)}`, rows },
      });
    const row = { name, brand: 'Acme', purchasePricePaise: 10000, stickerPricePaise: 20000 };
    expect(
      (
        await stockIn([
          { ...row, sku: typed },
          { ...row, sku: typed },
        ])
      ).json().error.code,
    ).toBe('STOCK_IN_SKU');
    // One piece keeps the number already printed on it; the other gets the next 7-digit SKU.
    const saved = await stockIn([{ ...row, sku: typed }, row]);
    expect(saved.statusCode, saved.body).toBe(201);
    const pieces = saved.json().receipt.pieces as { code: string; productId: string }[];
    const codes = pieces.map((piece) => piece.code).sort();
    expect(codes).toContain(typed);
    const generated = codes.find((code) => code !== typed)!;
    expect(generated).toMatch(/^[1-9]\d{6}$/);
    expect((await stockIn([{ ...row, sku: typed }])).json().error.code).toBe('SKU_TAKEN');
    // The model itself takes an internal number outside the 7-digit series.
    const model = await pool.query<{ code: string }>(
      'SELECT code FROM catalogue_products WHERE id=$1',
      [pieces[0].productId],
    );
    expect(model.rows[0].code).toMatch(/^M\d{6}$/);

    // Changing a SKU: super admin only, never to a number in use; the old label still scans.
    const change = (headers: Record<string, string>, from: string, to: string) =>
      app.inject({
        method: 'PATCH',
        url: `/api/admin/units/${from}`,
        headers,
        payload: { code: to },
      });
    expect((await change(admin, generated, 'TK-OLD-1')).statusCode).toBe(403);
    expect((await change(owner, generated, typed)).json().error.code).toBe('SKU_TAKEN');
    const changed = await change(owner, generated, 'tk-old-1');
    expect(changed.statusCode, changed.body).toBe(200);
    expect(changed.json().unit).toMatchObject({ code: 'TK-OLD-1', name });
    const scan = async (code: string) =>
      (await app.inject({ method: 'GET', url: `/api/codes/${code}`, headers: admin })).json();
    expect((await scan('TK-OLD-1')).unit.code).toBe('TK-OLD-1');
    expect((await scan(generated)).unit.code).toBe('TK-OLD-1');
    // The stock sheet lists the model's pieces under their current SKUs.
    const sheet = (
      await app.inject({
        method: 'GET',
        url: `/api/admin/stock-sheet?productId=${pieces[0].productId}`,
        headers: admin,
      })
    ).json();
    expect(sheet.items.map((item: { code: string }) => item.code).sort()).toEqual(
      ['TK-OLD-1', typed].sort(),
    );
  });

  it('edits a bill by credit note and replacement, cancels bills and puts stock back', async () => {
    const password = 'bill edit password 123';
    const hash = await argon2.hash(password, { type: argon2.argon2id });
    const ids = { one: randomUUID(), two: randomUUID(), admin: randomUUID() };
    const emails = {
      one: `edit-one-${randomUUID()}@example.com`,
      two: `edit-two-${randomUUID()}@example.com`,
      admin: `edit-admin-${randomUUID()}@example.com`,
    };
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Edit One',$2,$7,'seller',now()),($3,'Edit Two',$4,$7,'seller',now()),
             ($5,'Edit Admin',$6,$7,'admin',now())`,
      [ids.one, emails.one, ids.two, emails.two, ids.admin, emails.admin, hash],
    );
    await pool.query(
      `INSERT INTO billing_settings(id,legal_name,invoice_prefix,default_tax_bps,active,created_by,activated_at)
       SELECT $1,'Tiny Kars','TK',0,true,$2,now()
        WHERE NOT EXISTS (SELECT 1 FROM billing_settings WHERE active)`,
      [randomUUID(), ids.admin],
    );
    // Earlier tests may have activated a tax rate; totals follow whatever is active.
    const taxBps = (
      await pool.query<{ default_tax_bps: number }>(
        'SELECT default_tax_bps FROM billing_settings WHERE active',
      )
    ).rows[0].default_tax_bps;
    const bulk = randomUUID();
    const numbered = randomUUID();
    await pool.query(
      `INSERT INTO catalogue_products(id,sku,name,brand,series,price_paise,mrp_paise,available,published_at,serial_tracking)
       VALUES($1,$2,'Edit Bulk Car','Acme','Edit',10000,10000,5,now(),false),
             ($3,$4,'Edit Numbered Car','Acme','Edit',50000,50000,1,now(),true)`,
      [bulk, `EDIT-${randomUUID()}`, numbered, `EDIT-${randomUUID()}`],
    );
    const unitId = randomUUID();
    await pool.query('INSERT INTO inventory_units(id,product_id,serial_code) VALUES($1,$2,$3)', [
      unitId,
      numbered,
      `EDIT-UNIT-${randomUUID()}`,
    ]);
    const unitCode = (
      await pool.query<{ code: string }>('SELECT code FROM inventory_units WHERE id=$1', [unitId])
    ).rows[0].code;
    const headersFor = async (email: string) => {
      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: origin,
        payload: { email, password },
      });
      return {
        ...origin,
        cookie: String(login.headers['set-cookie']).split(';')[0],
        'x-csrf-token': login.json().csrfToken,
      };
    };
    const one = await headersFor(emails.one);
    const two = await headersFor(emails.two);
    const admin = await headersFor(emails.admin);
    const stock = async (id: string) =>
      (await pool.query('SELECT available FROM catalogue_products WHERE id=$1', [id])).rows[0]
        .available as number;
    const issued = await app.inject({
      method: 'POST',
      url: '/api/billing/invoices',
      headers: one,
      payload: {
        channel: 'offline',
        idempotencyKey: randomUUID(),
        customerName: 'Walk-in customer',
        paymentMethod: 'cash',
        items: [
          { productId: bulk, quantity: 2 },
          { productId: numbered, quantity: 1, unitCodes: [unitCode] },
        ],
      },
    });
    expect(issued.statusCode, issued.body).toBe(201);
    const original = issued.json().invoice as { id: string; invoice_number: string };
    expect(await stock(bulk)).toBe(3);
    expect(await stock(numbered)).toBe(0);
    const view = (headers: Record<string, string>, id = original.id) =>
      app.inject({ method: 'GET', url: `/api/billing/invoices/${id}`, headers });
    expect((await view(one)).json()).toMatchObject({ canEdit: true });
    expect((await view(admin)).json()).toMatchObject({ canEdit: true });

    const replace = (headers: Record<string, string>, key = randomUUID()) =>
      app.inject({
        method: 'POST',
        url: `/api/billing/invoices/${original.id}/replace`,
        headers,
        payload: {
          reason: 'Customer kept only one car',
          idempotencyKey: key,
          customerName: 'Walk-in customer',
          paymentMethod: 'upi',
          items: [{ productId: bulk, quantity: 1 }],
        },
      });
    // Another seller cannot touch it; the issuing seller can, the same day.
    expect((await replace(two)).statusCode).toBe(404);
    const key = randomUUID();
    const replaced = await replace(one, key);
    expect(replaced.statusCode, replaced.body).toBe(201);
    const replacement = replaced.json().invoice as Record<string, unknown>;
    expect(replacement).toMatchObject({
      replaces_invoice_id: original.id,
      edit_reason: 'Customer kept only one car',
      payment_method: 'upi',
      total_paise: 10000 + Math.floor((10000 * taxBps) / 10000),
      replaces: { id: original.id, number: original.invoice_number },
    });
    expect(replacement.invoice_number).not.toBe(original.invoice_number);
    expect((await replace(one, key)).json().invoice.id).toBe(replacement.id);
    // Stock: the original's two cars and the unit came back; the replacement took one car.
    expect(await stock(bulk)).toBe(4);
    expect(await stock(numbered)).toBe(1);
    expect(
      (await pool.query('SELECT state FROM inventory_units WHERE id=$1', [unitId])).rows[0].state,
    ).toBe('available');
    const before = (await view(one)).json();
    expect(before.invoice).toMatchObject({
      cancelled: true,
      replaced_by: { id: replacement.id },
    });
    expect(before.canEdit).toBe(false);
    expect((await replace(one)).json().error.code).toBe('INVOICE_CLOSED');
    const jobs = await pool.query<{ correction_id: string | null }>(
      'SELECT correction_id FROM billing_tally_jobs WHERE invoice_id=$1 ORDER BY created_at',
      [original.id],
    );
    expect(jobs.rows.map((row) => row.correction_id === null)).toEqual([true, false]);

    // An admin cancels the replacement the same day; its car goes back to the store.
    const cancelled = await app.inject({
      method: 'POST',
      url: `/api/billing/invoices/${replacement.id}/cancel`,
      headers: admin,
      payload: { reason: 'Customer changed their mind' },
    });
    expect(cancelled.statusCode, cancelled.body).toBe(201);
    expect(cancelled.json().invoice.cancelled).toBe(true);
    expect(await stock(bulk)).toBe(5);
    const lines = await pool.query<{ restocked_to: string; quantity: number }>(
      `SELECT l.restocked_to,l.quantity FROM billing_correction_lines l
         JOIN billing_invoice_corrections c ON c.id=l.correction_id WHERE c.invoice_id=$1`,
      [replacement.id],
    );
    expect(lines.rows).toEqual([{ restocked_to: 'store', quantity: 1 }]);

    // A cancelled event sale goes back to the stall while the event is open.
    const eventId = randomUUID();
    await pool.query(
      `INSERT INTO events(id,name,starts_on,ends_on,status,created_by)
       VALUES($1,'Edit Fair',current_date,current_date,'live',$2)`,
      [eventId, ids.admin],
    );
    await pool.query('UPDATE catalogue_products SET available=available-2 WHERE id=$1', [bulk]);
    await pool.query('INSERT INTO event_stock(event_id,product_id,quantity) VALUES($1,$2,2)', [
      eventId,
      bulk,
    ]);
    const stallSale = await app.inject({
      method: 'POST',
      url: '/api/billing/invoices',
      headers: one,
      payload: {
        channel: 'offline',
        idempotencyKey: randomUUID(),
        customerName: 'Fair visitor',
        paymentMethod: 'cash',
        eventId,
        items: [{ productId: bulk, quantity: 2 }],
      },
    });
    expect(stallSale.statusCode, stallSale.body).toBe(201);
    await app.inject({
      method: 'POST',
      url: `/api/billing/invoices/${stallSale.json().invoice.id}/cancel`,
      headers: one,
      payload: { reason: 'Wrong item scanned' },
    });
    expect(
      (
        await pool.query('SELECT quantity FROM event_stock WHERE event_id=$1 AND product_id=$2', [
          eventId,
          bulk,
        ])
      ).rows[0].quantity,
    ).toBe(2);
    expect(await stock(bulk)).toBe(3);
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
    const hash = await argon2.hash(password, { type: argon2.argon2id });
    const buyerId = randomUUID();
    const adminId = randomUUID();
    const buyerEmail = `confirm-buyer-${randomUUID()}@example.com`;
    const adminEmail = `confirm-admin-${randomUUID()}@example.com`;
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Confirm Buyer',$2,$5,'customer',now()),($3,'Confirm Admin',$4,$5,'admin',now())`,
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
    const webhookApp = Fastify();
    const webhookConfig = {
      ...config,
      razorpayKeyId: 'rzp_test_example',
      razorpayKeySecret: 'test-secret',
      razorpayWebhookSecret: 'webhook-secret',
    };
    await registerRazorpayWebhook(webhookApp, pool, webhookConfig, transport);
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
});
