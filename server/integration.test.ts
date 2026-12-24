import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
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
import { runOnlineInvoiceJobs } from './billing/online-invoices.js';
import { expirePendingCheckouts } from './commerce/checkout.js';

const url = process.env.TEST_DATABASE_URL;
const suite = describe.skipIf(!url);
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

  it('backfills remaining legacy event stock while preserving already assigned serials', async () => {
    const [actor, productId, eventId, closedEventId, existingUnit] = Array.from({ length: 5 }, () =>
      randomUUID(),
    );
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO identity_users(id,name,email,password_hash) VALUES($1,'Migration Test',$2,'unused')`,
        [actor, `${actor}@example.com`],
      );
      await client.query(
        `INSERT INTO catalogue_products(id,sku,name,brand,series,price_paise,mrp_paise,available)
         VALUES($1,$2,'Legacy car','Acme','Road',100,100,3)`,
        [productId, `LEG-${productId}`],
      );
      await client.query(
        `INSERT INTO billing_events(id,name,event_date,created_by,cash_float_paise,closed_at)
         VALUES($1,'Open event',current_date,$3,0,NULL),($2,'Closed event',current_date,$3,0,now())`,
        [eventId, closedEventId, actor],
      );
      await client.query(
        `INSERT INTO billing_event_stock(event_id,product_id,taken,sold)
         VALUES($1,$3,3,1),($2,$3,2,0)`,
        [eventId, closedEventId, productId],
      );
      await client.query(
        `INSERT INTO inventory_units(id,product_id,serial_code,state,sale_reference)
         VALUES($1,$2,'EXISTING-UNIT','reserved',$3)`,
        [existingUnit, productId, eventId],
      );
      await client.query(
        await readFile(
          new URL('./catalogue/007_reserved_unit_serials.sql', import.meta.url),
          'utf8',
        ),
      );
      const { rows } = await client.query(
        'SELECT id,serial_code,state,sale_reference FROM inventory_units WHERE product_id=$1',
        [productId],
      );
      expect(rows).toHaveLength(2);
      expect(rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: existingUnit, serial_code: 'EXISTING-UNIT' }),
          expect.objectContaining({ serial_code: expect.stringMatching(/^TK-R-U\d{10}$/) }),
        ]),
      );
      expect(rows.every((row) => row.state === 'reserved' && row.sale_reference === eventId)).toBe(
        true,
      );
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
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

  it('protects catalogue writes, stages CSV, commits once and generates unique SKUs and serials', async () => {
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
    expect(units.rows.every((unit) => /^\d{6,}$/.test(unit.serial_code))).toBe(true);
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
    const csv =
      'name,brand,series,price_paise,mrp_paise,serial_tracking\nToy Racer,Acme,Road Legends,10000,12000,true\nToy Coupe,Acme,Road Legends,20000,20000,false\n';
    const staged = await app.inject({
      method: 'POST',
      url: '/api/admin/imports',
      headers,
      payload: { csv },
    });
    expect(staged.statusCode).toBe(201);
    expect(staged.json().errorCount).toBe(0);
    const jobId = staged.json().jobId;
    expect(
      (await app.inject({ method: 'POST', url: `/api/admin/imports/${jobId}/commit`, headers }))
        .statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({ method: 'POST', url: `/api/admin/imports/${jobId}/commit`, headers })
      ).json().status,
    ).toBe('committed');
    const imported = await pool.query<{ sku: string }>(
      "SELECT sku FROM catalogue_products WHERE name IN ('Toy Racer','Toy Coupe')",
    );
    expect(imported.rows).toHaveLength(2);
    expect(new Set(imported.rows.map((row) => row.sku)).size).toBe(2);
    expect(imported.rows.every((row) => row.sku.startsWith(`${seriesPrefix}-P`))).toBe(true);
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/admin/imports',
      headers,
      payload: { csv: 'name,brand,series,price_paise,mrp_paise\nBad,Acme,Road Legends,20,10\n' },
    });
    expect(invalid.statusCode).toBe(201);
    expect(invalid.json().errorCount).toBe(1);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/admin/imports/${invalid.json().jobId}/commit`,
          headers,
        })
      ).statusCode,
    ).toBe(409);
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

  it('lets a seller issue an offline invoice and safely hands it to a Tally connector', async () => {
    const password = 'billing workflow password 123';
    const hash = await argon2.hash(password, { type: argon2.argon2id });
    const ownerId = randomUUID();
    const sellerId = randomUUID();
    const managerId = randomUUID();
    const customerId = randomUUID();
    const ownerEmail = `billing-owner-${randomUUID()}@example.com`;
    const sellerEmail = `billing-seller-${randomUUID()}@example.com`;
    const managerEmail = `billing-manager-${randomUUID()}@example.com`;
    const customerEmail = `billing-customer-${randomUUID()}@example.com`;
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Billing Owner',$2,$5,'super_admin',now()),
         ($3,'Billing Seller',$4,$5,'seller',now()),
         ($6,'Billing Manager',$7,$5,'admin',now())`,
      [ownerId, ownerEmail, sellerId, sellerEmail, hash, managerId, managerEmail],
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
    const managerLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: origin,
      payload: { email: managerEmail, password },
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
    const managerHeaders = {
      ...origin,
      cookie: String(managerLogin.headers['set-cookie']).split(';')[0],
      'x-csrf-token': managerLogin.json().csrfToken,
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
        barcode: productSku,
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

    const eventId = randomUUID();
    const eventPath = `/api/admin/events/${eventId}`;
    const entry = (payload: Record<string, unknown>, headers = ownerHeaders) =>
      app.inject({
        method: 'POST',
        url: `${eventPath}/entries`,
        headers,
        payload: { entryId: randomUUID(), ...payload },
      });
    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/events',
      headers: ownerHeaders,
      payload: {
        id: eventId,
        name: 'Collectors Expo',
        eventDate: '2026-11-28',
        cashFloatPaise: 5000,
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    expect(
      (await app.inject({ method: 'GET', url: eventPath, headers: sellerHeaders })).statusCode,
    ).toBe(403);

    const eventProduct = randomUUID();
    await pool.query(
      `INSERT INTO catalogue_products
        (id,sku,name,brand,series,price_paise,mrp_paise,available,published_at,serial_tracking)
       VALUES($1,$2,'Event Model','Acme','Billing',10000,10000,4,now(),true)`,
      [eventProduct, `EVENT-${eventProduct}`],
    );
    for (let index = 0; index < 4; index++)
      await pool.query('INSERT INTO inventory_units(id,product_id,serial_code) VALUES($1,$2,$3)', [
        randomUUID(),
        eventProduct,
        `${eventProduct}-${index}`,
      ]);
    const stockEntry = {
      entryId: randomUUID(),
      kind: 'stock',
      productId: eventProduct,
      quantity: 4,
      serialCodes: [0, 1, 2, 3].map((index) => `${eventProduct}-${index}`),
    };
    const reserved = await entry(stockEntry);
    expect(reserved.statusCode, reserved.body).toBe(200);
    expect((await entry(stockEntry)).statusCode).toBe(200);
    const stockRelease = {
      kind: 'stock-release',
      serialCode: `${eventProduct}-3`,
      reason: 'Packed by mistake',
    };
    expect((await entry(stockRelease, managerHeaders)).statusCode).toBe(403);
    const released = await entry(stockRelease);
    expect(released.statusCode, released.body).toBe(200);
    const cashIn = {
      kind: 'cash-adjustment',
      direction: 'in',
      amountPaise: 2000,
      reason: 'Added change',
    };
    const cashOut = {
      kind: 'cash-adjustment',
      direction: 'out',
      amountPaise: 500,
      reason: 'Removed change',
    };
    expect((await entry(cashIn, managerHeaders)).statusCode).toBe(403);
    expect((await entry(cashIn)).statusCode).toBe(200);
    expect((await entry(cashOut)).statusCode).toBe(200);
    const secondProduct = randomUUID();
    const secondSku = `EVENT-SECOND-${secondProduct}`;
    await pool.query(
      `INSERT INTO catalogue_products
        (id,sku,name,brand,series,price_paise,mrp_paise,available,published_at)
       VALUES($1,$2,'Second Event Model','Acme','Billing',20000,20000,3,now())`,
      [secondProduct, secondSku],
    );
    expect((await entry({ kind: 'stock', productId: secondProduct, quantity: 3 })).statusCode).toBe(
      200,
    );
    const stock = async () =>
      (await pool.query('SELECT available FROM catalogue_products WHERE id=$1', [eventProduct]))
        .rows[0].available;
    expect(await stock()).toBe(1);
    const sale = (
      method: string,
      headers = ownerHeaders,
      key = randomUUID(),
      quantity = 1,
      paymentBreakdown?: { cash: number; upi: number; card: number },
    ) =>
      app.inject({
        method: 'POST',
        url: '/api/billing/invoices',
        headers,
        payload: {
          eventId,
          channel: 'offline',
          paymentMethod: method,
          ...(paymentBreakdown ? { paymentBreakdown } : {}),
          idempotencyKey: key,
          customerName: 'Event collector',
          items: [
            {
              productId: eventProduct,
              quantity,
              serialCodes: [`${eventProduct}-${method === 'cash' ? 0 : 1}`],
            },
            ...(method === 'cash' ? [{ productId: secondProduct, quantity: 2 }] : []),
          ],
        },
      });
    expect((await sale('cash', sellerHeaders)).statusCode).toBe(403);
    expect(
      (await sale('split', ownerHeaders, randomUUID(), 1, { cash: 100, upi: 100, card: 100 }))
        .statusCode,
    ).toBe(400);
    const cashKey = randomUUID();
    const cashSale = await sale('cash', ownerHeaders, cashKey);
    expect(cashSale.statusCode, cashSale.body).toBe(201);
    const retry = await sale('cash', ownerHeaders, cashKey);
    expect(retry.json().invoice.id).toBe(cashSale.json().invoice.id);
    const cashierAccess = await app.inject({
      method: 'PUT',
      url: `${eventPath}/cashier`,
      headers: ownerHeaders,
      payload: { email: sellerEmail, assigned: true },
    });
    expect(cashierAccess.statusCode, cashierAccess.body).toBe(200);
    const cashierEvent = await app.inject({
      method: 'GET',
      url: eventPath,
      headers: sellerHeaders,
    });
    expect(cashierEvent.statusCode).toBe(200);
    expect(cashierEvent.json()).not.toHaveProperty('cashSales');
    const splitKey = randomUUID();
    const splitBreakdown = { cash: 1800, upi: 8000, card: 2000 };
    const splitSale = await sale('split', sellerHeaders, splitKey, 1, splitBreakdown);
    expect(splitSale.statusCode, splitSale.body).toBe(201);
    expect(splitSale.json().invoice.payment_breakdown).toEqual(splitBreakdown);
    expect(
      (await sale('split', sellerHeaders, splitKey, 1, splitBreakdown)).json().invoice.id,
    ).toBe(splitSale.json().invoice.id);
    expect((await sale('cash', ownerHeaders, randomUUID(), 2)).statusCode).toBe(409);
    expect(await stock()).toBe(1);
    expect(
      (
        await entry({
          kind: 'expense',
          description: 'Table fee',
          amountPaise: 1000,
          method: 'cash',
        })
      ).statusCode,
    ).toBe(200);
    const closing = {
      kind: 'close',
      countedStock: { [eventProduct]: 1, [secondProduct]: 1 },
      returnedSerials: { [eventProduct]: [`${eventProduct}-2`] },
      cashPaise: 66300,
      upiPaise: 8000,
      cardPaise: 2000,
      note: '',
    };
    expect(
      (await entry({ ...closing, countedStock: { [eventProduct]: 0, [secondProduct]: 1 } }))
        .statusCode,
    ).toBe(409);
    // A cash difference no longer needs an explanation; it is recorded as the difference.
    const closed = await entry(closing);
    expect(closed.statusCode, closed.body).toBe(200);
    expect(await stock()).toBe(2);
    expect((await sale('cash')).statusCode).toBe(409);
    const detail = await app.inject({ method: 'GET', url: eventPath, headers: ownerHeaders });
    expect(detail.json()).toMatchObject({
      stock: expect.arrayContaining([
        expect.objectContaining({ product_id: eventProduct, taken: 3, sold: 2 }),
        expect.objectContaining({ product_id: secondProduct, taken: 3, sold: 2 }),
      ]),
      sales: expect.arrayContaining([
        expect.objectContaining({
          id: cashSale.json().invoice.id,
          payment_method: 'cash',
          total_paise: 59000,
          items: expect.arrayContaining([
            expect.objectContaining({ name: 'Event Model', quantity: 1, line_total_paise: 10000 }),
            expect.objectContaining({ sku: secondSku, quantity: 2, line_total_paise: 40000 }),
          ]),
        }),
      ]),
      event: { closing: { cashDifference: 0, upiDifference: 0 } },
      cashSales: 60800,
      upiSales: 8000,
      cardSales: 2000,
      cashExpenses: 1000,
      cashAdjustmentPaise: 1500,
    });
    const edit = await app.inject({
      method: 'PATCH',
      url: eventPath,
      headers: ownerHeaders,
      payload: { cashFloatPaise: 5100 },
    });
    expect(edit.statusCode, edit.body).toBe(200);
    const afterEdit = await app.inject({ method: 'GET', url: eventPath, headers: ownerHeaders });
    expect(afterEdit.json().event).toMatchObject({
      cash_float_paise: 5100,
      closing: { cashCounted: 66300, cashDifference: -100 },
    });
    const pdfPath = `${eventPath}/report.pdf`;
    const pdf = await app.inject({ method: 'GET', url: pdfPath, headers: ownerHeaders });
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect(pdf.headers['content-disposition']).toContain('attachment');
    expect(pdf.headers['cache-control']).toBe('private, no-store');
    expect(pdf.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.rawPayload.toString('latin1')).toContain('%%EOF');
    expect(
      (await app.inject({ method: 'GET', url: pdfPath, headers: sellerHeaders })).statusCode,
    ).toBe(403);
    expect((await app.inject({ method: 'GET', url: pdfPath })).statusCode).toBe(401);
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS count FROM inventory_units WHERE product_id=$1 AND state='sold'",
          [eventProduct],
        )
      ).rows[0].count,
    ).toBe(2);

    // Events are spreadsheet-style: nothing is mandatory and owners add their own columns.
    const blankId = randomUUID();
    const blankPath = `/api/admin/events/${blankId}`;
    const blank = await app.inject({
      method: 'POST',
      url: '/api/admin/events',
      headers: managerHeaders,
      payload: { id: blankId },
    });
    expect(blank.statusCode, blank.body).toBe(201);
    const blankDetail = await app.inject({ method: 'GET', url: blankPath, headers: ownerHeaders });
    expect(blankDetail.json().event).toMatchObject({
      name: null,
      event_date: null,
      cash_float_paise: 0,
    });
    expect(
      (await app.inject({ method: 'GET', url: '/api/admin/events', headers: ownerHeaders }))
        .json()
        .items.find((item: { id: string }) => item.id === blankId),
    ).toMatchObject({ name: null, cars_taken: 0, sales_paise: 0 });
    const columnsPath = '/api/admin/event-columns/stock';
    const rack = { id: 'custom-rack-1', label: 'Rack', type: 'text', visible: true };
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: columnsPath,
          headers: managerHeaders,
          payload: {
            columns: [rack, { ...rack, id: 'custom-rack-2', label: ' rack ' }],
            hidden: [],
          },
        })
      ).statusCode,
    ).toBe(400);
    const savedColumns = await app.inject({
      method: 'PUT',
      url: columnsPath,
      headers: managerHeaders,
      payload: { columns: [rack], hidden: ['sold'] },
    });
    expect(savedColumns.statusCode, savedColumns.body).toBe(200);
    expect(
      (await app.inject({ method: 'GET', url: columnsPath, headers: ownerHeaders })).json(),
    ).toEqual({ columns: [rack], hidden: ['sold'] });
    expect(
      (await app.inject({ method: 'GET', url: columnsPath, headers: sellerHeaders })).statusCode,
    ).toBe(403);
    const loose = randomUUID();
    await pool.query(
      `INSERT INTO catalogue_products(id,sku,name,brand,series,price_paise,mrp_paise,available,published_at)
       VALUES($1,$2,'Loose Model','Acme','Billing',5000,5000,5,now())`,
      [loose, `EVENT-LOOSE-${loose}`],
    );
    const blankEntry = (payload: Record<string, unknown>, headers = ownerHeaders) =>
      app.inject({
        method: 'POST',
        url: `${blankPath}/entries`,
        headers,
        payload: { entryId: randomUUID(), ...payload },
      });
    expect(
      (
        await blankEntry({
          kind: 'stock',
          productId: loose,
          quantity: 2,
          customFields: { 'custom-rack-1': 'R7' },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: `${blankPath}/stock-fields`,
          headers: managerHeaders,
          payload: { rows: [{ productId: loose, customFields: { 'custom-rack-1': 'R8' } }] },
        })
      ).statusCode,
    ).toBe(200);
    const withExpense = await blankEntry({ kind: 'expense', amountPaise: 700, method: 'upi' });
    expect(withExpense.statusCode, withExpense.body).toBe(200);
    expect(
      (await blankEntry({ kind: 'cash-adjustment', direction: 'in', amountPaise: 100 })).statusCode,
    ).toBe(200);
    const listed = (
      await app.inject({ method: 'GET', url: blankPath, headers: ownerHeaders })
    ).json();
    expect(listed.stock[0].custom_fields).toEqual({ 'custom-rack-1': 'R8' });
    expect(listed.expenses[0]).toMatchObject({ description: null, amount_paise: 700 });
    expect(listed.cashAdjustments[0]).toMatchObject({ reason: null, delta_paise: 100 });
    const expensePath = `${blankPath}/expenses/${listed.expenses[0].id}`;
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: expensePath,
          headers: managerHeaders,
          payload: {
            description: 'Stall',
            amountPaise: 900,
            customFields: { 'custom-rack-1': 'x' },
          },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (await app.inject({ method: 'GET', url: blankPath, headers: ownerHeaders })).json()
        .expenses[0],
    ).toMatchObject({ description: 'Stall', amount_paise: 900 });
    expect(
      (await app.inject({ method: 'DELETE', url: expensePath, headers: managerHeaders }))
        .statusCode,
    ).toBe(200);
    // Removing a stock line needs the super admin; an event with data cannot be deleted.
    expect(
      (await blankEntry({ kind: 'stock-remove', productId: loose }, managerHeaders)).statusCode,
    ).toBe(403);
    expect((await blankEntry({ kind: 'stock-remove', productId: loose })).statusCode).toBe(200);
    expect(
      (await pool.query('SELECT available FROM catalogue_products WHERE id=$1', [loose])).rows[0]
        .available,
    ).toBe(5);
    expect(
      (await app.inject({ method: 'DELETE', url: blankPath, headers: ownerHeaders })).statusCode,
    ).toBe(409);
    // Closing without counting totals or writing a note records "as expected", not an error.
    expect((await blankEntry({ kind: 'stock', productId: loose, quantity: 1 })).statusCode).toBe(
      200,
    );
    const bareClose = await blankEntry({ kind: 'close', countedStock: { [loose]: 0 } });
    expect(bareClose.statusCode, bareClose.body).toBe(409);
    const quietClose = await blankEntry({ kind: 'close', countedStock: { [loose]: 1 } });
    expect(quietClose.statusCode, quietClose.body).toBe(200);
    expect(
      (await app.inject({ method: 'GET', url: blankPath, headers: ownerHeaders })).json().event
        .closing,
    ).toMatchObject({ cashDifference: 0, upiDifference: 0, note: '', uncounted: ['cash', 'upi'] });
    const emptyId = randomUUID();
    await app.inject({
      method: 'POST',
      url: '/api/admin/events',
      headers: ownerHeaders,
      payload: { id: emptyId, name: '', customFields: { 'custom-rack-1': 'Hall' } },
    });
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/admin/events/${emptyId}`,
          headers: ownerHeaders,
        })
      ).json().event,
    ).toMatchObject({ name: null, custom_fields: { 'custom-rack-1': 'Hall' } });
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/admin/events/${emptyId}`,
          headers: managerHeaders,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/admin/events/${emptyId}`,
          headers: ownerHeaders,
        })
      ).statusCode,
    ).toBe(200);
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
    await pool.query(
      `INSERT INTO billing_invoices(id,idempotency_key,invoice_number,order_id,customer_id,channel,
        customer_name,subtotal_paise,shipping_paise,tax_paise,total_paise,settings_snapshot,created_by)
       VALUES($1,$2,$3,$4,$5,'online','WhatsApp Customer',12000,500,0,12500,'{}',$5)`,
      [randomUUID(), randomUUID(), `WHATSAPP-${orderId}`, orderId, customer.rows[0].id],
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

  it('issues one invoice after verified Razorpay capture before sending email and WhatsApp', async () => {
    await pool.query('DELETE FROM commerce_notification_outbox');
    await pool.query('DELETE FROM billing_online_invoice_jobs');
    const customer = await pool.query<{ id: string }>(
      'SELECT id FROM identity_users WHERE email=$1',
      [email],
    );
    const orderId = randomUUID();
    const gatewayOrderId = `order_${randomBytes(8).toString('hex')}`;
    const paymentId = `pay_${randomBytes(8).toString('hex')}`;
    await pool.query(
      `INSERT INTO commerce_orders(id,customer_id,channel,status,subtotal_paise,
       shipping_paise,tax_paise,discount_paise,total_paise,gateway_order_id,address_snapshot,whatsapp_opt_in)
       VALUES($1,$2,'online','pending_payment',12000,500,0,0,12500,$3,$4,true)`,
      [orderId, customer.rows[0].id, gatewayOrderId, JSON.stringify({ phone: '+91 98765 43210' })],
    );
    const productId = randomUUID();
    const sku = `CHECKOUT-${productId}`;
    const serial = `CHECKOUT-UNIT-${productId}`;
    await pool.query(
      `INSERT INTO catalogue_products(id,sku,name,brand,series,price_paise,mrp_paise,available,serial_tracking)
       VALUES($1,$2,'Checkout car','Tiny Kars','Checkout',12000,12000,0,true)`,
      [productId, sku],
    );
    await pool.query(
      `INSERT INTO commerce_order_items(id,order_id,product_id,sku,name,quantity,unit_price_paise,line_total_paise)
       VALUES($1,$2,$3,$4,'Checkout car',1,12000,12000)`,
      [randomUUID(), orderId, productId, sku],
    );
    await pool.query(
      `INSERT INTO inventory_units(id,product_id,serial_code,state,sale_reference)
       VALUES($1,$2,$3,'reserved',$4)`,
      [randomUUID(), productId, serial, orderId],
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
      metaWhatsAppToken: 'meta-test-token',
      metaWhatsAppPhoneNumberId: '1234567890',
      metaWhatsAppTemplateName: 'tiny_kars_payment_confirmed',
      metaWhatsAppTemplateLanguage: 'en',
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
      expect(
        (
          await pool.query('SELECT 1 FROM commerce_notification_outbox WHERE order_id=$1', [
            orderId,
          ])
        ).rowCount,
      ).toBe(0);
      expect(
        (await pool.query('SELECT 1 FROM billing_online_invoice_jobs WHERE order_id=$1', [orderId]))
          .rowCount,
      ).toBe(0);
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
      const notices = await pool.query(
        'SELECT kind,status FROM commerce_notification_outbox WHERE order_id=$1 ORDER BY kind',
        [orderId],
      );
      expect(notices.rows).toEqual([
        { kind: 'payment_confirmed', status: 'pending' },
        { kind: 'whatsapp_payment_confirmed', status: 'pending' },
      ]);
      const notificationTransport = vi.fn(async (url: string, init: RequestInit) => {
        if (new URL(url).hostname === 'graph.facebook.com') {
          expect(new URL(url).pathname).toMatch(/\/1234567890\/messages$/);
          expect(JSON.parse(String(init.body))).toMatchObject({
            messaging_product: 'whatsapp',
            to: '919876543210',
            template: {
              name: 'tiny_kars_payment_confirmed',
              language: { code: 'en' },
              components: [
                {
                  type: 'body',
                  parameters: [
                    expect.objectContaining({ type: 'text' }),
                    expect.objectContaining({ type: 'text' }),
                    { type: 'text', text: '₹125.00' },
                    {
                      type: 'text',
                      text: `${webhookConfig.publicWebUrl}/account/orders/${orderId}`,
                    },
                  ],
                },
              ],
            },
          });
          return new Response(JSON.stringify({ messages: [{ id: 'wamid.capture-test' }] }), {
            status: 200,
          });
        }
        const mail = JSON.parse(String(init.body)) as { to: string[]; text: string };
        expect(mail.to).toEqual([email]);
        expect(mail.text).toContain(orderId);
        expect(mail.text).toContain('₹125.00');
        expect(mail.text).toContain(`/account/orders/${orderId}/invoice`);
        return new Response(JSON.stringify({ id: 'email_provider_1' }), { status: 200 });
      }) as unknown as typeof fetch;
      expect(await sendOrderConfirmations(pool, webhookConfig, notificationTransport)).toBe(0);
      expect(notificationTransport).not.toHaveBeenCalled();
      const {
        rows: [activeSetting],
      } = await pool.query<{ id: string }>(
        'UPDATE billing_settings SET active=false WHERE active=true RETURNING id',
      );
      try {
        await runOnlineInvoiceJobs(pool);
        expect(
          (
            await pool.query('SELECT 1 FROM billing_online_invoice_jobs WHERE order_id=$1', [
              orderId,
            ])
          ).rowCount,
        ).toBe(1);
      } finally {
        await pool.query('UPDATE billing_settings SET active=true WHERE id=$1', [activeSetting.id]);
      }
      await runOnlineInvoiceJobs(pool);
      await runOnlineInvoiceJobs(pool);
      const invoice = await pool.query(
        `SELECT i.invoice_number,i.total_paise,iu.serial_code
           FROM billing_invoices i JOIN billing_invoice_items item ON item.invoice_id=i.id
           JOIN billing_invoice_item_units iu ON iu.invoice_item_id=item.id
           WHERE i.order_id=$1`,
        [orderId],
      );
      expect(invoice.rows).toEqual([
        { invoice_number: expect.stringMatching(/^TK-/), total_paise: 12500, serial_code: serial },
      ]);
      expect(await sendOrderConfirmations(pool, webhookConfig, notificationTransport)).toBe(2);
      expect(await sendOrderConfirmations(pool, webhookConfig, notificationTransport)).toBe(0);
      expect(notificationTransport).toHaveBeenCalledTimes(2);
      expect(
        (
          await pool.query(
            'SELECT kind,status,provider_id FROM commerce_notification_outbox WHERE order_id=$1 ORDER BY kind',
            [orderId],
          )
        ).rows,
      ).toEqual([
        { kind: 'payment_confirmed', status: 'sent', provider_id: 'email_provider_1' },
        { kind: 'whatsapp_payment_confirmed', status: 'sent', provider_id: 'wamid.capture-test' },
      ]);
    } finally {
      await webhookApp.close();
    }
  });
  it('lets only the super admin edit any bill while admins and sellers keep to today', async () => {
    const password = 'sheet billing password 123';
    const hash = await argon2.hash(password, { type: argon2.argon2id });
    const accounts = {
      owner: { id: randomUUID(), role: 'super_admin' },
      manager: { id: randomUUID(), role: 'admin' },
      seller: { id: randomUUID(), role: 'seller' },
      driver: { id: randomUUID(), role: 'staff' },
    } as Record<string, { id: string; role: string; headers?: Record<string, string> }>;
    for (const [name, account] of Object.entries(accounts)) {
      const email = `sheet-${name}-${randomUUID()}@example.com`;
      await pool.query(
        `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
         VALUES($1,$2,$3,$4,$5,now())`,
        [account.id, `Sheet ${name}`, email, hash, account.role],
      );
      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: origin,
        payload: { email, password },
      });
      account.headers = {
        ...origin,
        cookie: String(login.headers['set-cookie']).split(';')[0],
        'x-csrf-token': login.json().csrfToken,
      };
    }
    const owner = accounts.owner.headers!,
      manager = accounts.manager.headers!,
      seller = accounts.seller.headers!,
      driver = accounts.driver.headers!;
    const previousSettings = (
      await pool.query<{ id: string }>('SELECT id FROM billing_settings WHERE active')
    ).rows[0]?.id;
    await pool.query('UPDATE billing_settings SET active=false WHERE active');
    await pool.query(
      `INSERT INTO billing_settings(id,legal_name,invoice_prefix,default_tax_bps,active,created_by,activated_at)
       VALUES($1,'Sheet Test Shop','SH',0,true,$2,now())`,
      [randomUUID(), accounts.owner.id],
    );
    const tracked = randomUUID(),
      loose = randomUUID();
    await pool.query(
      `INSERT INTO catalogue_products(id,sku,name,brand,series,price_paise,mrp_paise,available,published_at,serial_tracking)
       VALUES($1,$2,'Sheet Tracked','Acme','Sheet',10000,10000,3,now(),true),
             ($3,$4,'Sheet Loose','Acme','Sheet',5000,5000,5,now(),false)`,
      [tracked, `SHEET-T-${tracked}`, loose, `SHEET-L-${loose}`],
    );
    const unitIds = [randomUUID(), randomUUID(), randomUUID()];
    for (const [index, unitId] of unitIds.entries())
      await pool.query('INSERT INTO inventory_units(id,product_id,serial_code) VALUES($1,$2,$3)', [
        unitId,
        tracked,
        `SHEETU-${tracked}-${index}`,
      ]);
    const serial = (index: number) => `SHEETU-${tracked}-${index}`;
    const states = async () =>
      (
        await pool.query<{ serial_code: string; state: string; sale_reference: string | null }>(
          'SELECT serial_code,state,sale_reference FROM inventory_units WHERE product_id=$1 ORDER BY serial_code',
          [tracked],
        )
      ).rows;
    const available = async (id: string) =>
      (await pool.query('SELECT available FROM catalogue_products WHERE id=$1', [id])).rows[0]
        .available;

    // Nothing is mandatory: no customer, no payment, no coupon.
    const blank = await app.inject({
      method: 'POST',
      url: '/api/billing/invoices',
      headers: seller,
      payload: {
        channel: 'offline',
        items: [{ productId: loose, quantity: 1 }],
        idempotencyKey: randomUUID(),
      },
    });
    expect(blank.statusCode, blank.body).toBe(201);
    expect(blank.json().invoice).toMatchObject({
      customer_name: '',
      payment_method: '',
      coupon_code: '',
      total_paise: 5000,
    });
    expect(blank.json().invoice.bill_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // A bill still needs a product.
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/billing/invoices',
          headers: seller,
          payload: { channel: 'offline', items: [], idempotencyKey: randomUUID() },
        })
      ).statusCode,
    ).toBe(400);

    // Only the super admin may choose an old bill date when creating.
    const oldPayload = (key: string) => ({
      channel: 'offline',
      billDate: '2024-01-05',
      customerName: 'Long ago',
      paymentMethod: 'cash',
      items: [
        { productId: tracked, quantity: 1, serialCodes: [serial(0)] },
        { productId: loose, quantity: 2 },
      ],
      idempotencyKey: key,
    });
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/billing/invoices',
          headers: manager,
          payload: oldPayload(randomUUID()),
        })
      ).statusCode,
    ).toBe(403);
    const old = await app.inject({
      method: 'POST',
      url: '/api/billing/invoices',
      headers: owner,
      payload: oldPayload(randomUUID()),
    });
    expect(old.statusCode, old.body).toBe(201);
    const oldId = old.json().invoice.id as string;
    expect(old.json().invoice).toMatchObject({ bill_date: '2024-01-05', total_paise: 20000 });
    expect(await available(tracked)).toBe(2);
    expect(await available(loose)).toBe(2);

    // Older bills are closed to admins, sellers and delivery staff, but open to the super admin.
    for (const headers of [manager, seller, driver]) {
      for (const url of [
        `/api/billing/invoices/${oldId}`,
        `/api/billing/invoices/${oldId}/download`,
      ])
        expect((await app.inject({ method: 'GET', url, headers })).statusCode).toBe(403);
    }
    expect(
      (await app.inject({ method: 'GET', url: `/api/billing/invoices/${oldId}`, headers: owner }))
        .statusCode,
    ).toBe(200);
    const listFor = async (headers: Record<string, string>) =>
      (
        await app.inject({
          method: 'GET',
          url: '/api/billing/invoices?from=2000-01-01',
          headers,
        })
      ).json().items as { id: string }[];
    expect((await listFor(owner)).some((row) => row.id === oldId)).toBe(true);
    expect((await listFor(manager)).some((row) => row.id === oldId)).toBe(false);
    expect((await listFor(manager)).some((row) => row.id === blank.json().invoice.id)).toBe(true);
    const edit = (id: string, headers: Record<string, string>, body: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: `/api/billing/invoices/${id}/edit`,
        headers,
        payload: { revisionId: randomUUID(), ...body },
      });
    const baseEdit = {
      expectedRevision: 0,
      expectedTotalPaise: 20000,
      customerName: 'Long ago',
      items: [
        { productId: tracked, quantity: 1, serialCodes: [serial(0)] },
        { productId: loose, quantity: 2 },
      ],
    };
    expect((await edit(oldId, manager, baseEdit)).statusCode).toBe(403);
    expect((await edit(oldId, seller, baseEdit)).statusCode).toBe(403);
    expect((await edit(oldId, driver, baseEdit)).statusCode).toBe(403);

    // The super admin changes every field: number, date, customer, lines, coupon and payments.
    const oldNumber = old.json().invoice.invoice_number as string;
    const mismatch = await edit(oldId, owner, {
      ...baseEdit,
      invoiceNumber: 'SH-OLD-1',
      couponCode: 'DIWALI',
      couponDiscountPaise: 500,
      expectedTotalPaise: 24500,
      items: [
        {
          productId: tracked,
          quantity: 2,
          serialCodes: [serial(1), serial(2)],
          unitPricePaise: 11000,
        },
        { productId: loose, quantity: 1, unitPricePaise: 3000 },
      ],
      paymentMethod: 'split',
      paymentBreakdown: { cash: 1000, upi: 1000, card: 0 },
    });
    // 22000 + 3000 - 500 = 24500 but only 2000 was assigned to a payment mode.
    expect(mismatch.statusCode, mismatch.body).toBe(400);
    expect(mismatch.json().error.message).toContain('short');
    expect(await states()).toEqual([
      expect.objectContaining({ serial_code: serial(0), state: 'sold' }),
      expect.objectContaining({ serial_code: serial(1), state: 'available' }),
      expect.objectContaining({ serial_code: serial(2), state: 'available' }),
    ]);
    const edited = await edit(oldId, owner, {
      ...baseEdit,
      invoiceNumber: 'SH-OLD-1',
      billDate: '2023-12-31',
      customerName: 'Renamed Buyer',
      customerPhone: '9000000001',
      note: 'Corrected after audit',
      couponCode: 'DIWALI',
      couponDiscountPaise: 500,
      expectedTotalPaise: 24500,
      items: [
        {
          productId: tracked,
          quantity: 2,
          serialCodes: [serial(1), serial(2)],
          unitPricePaise: 11000,
          customFields: { 'custom-colour': 'Red' },
        },
        { productId: loose, quantity: 1, unitPricePaise: 3000, lineDiscountPaise: 0 },
      ],
      paymentMethod: 'split',
      paymentBreakdown: { cash: 14500, upi: 10000, card: 0 },
      reason: 'Audit correction',
    });
    expect(edited.statusCode, edited.body).toBe(200);
    const after = (
      await app.inject({ method: 'GET', url: `/api/billing/invoices/${oldId}`, headers: owner })
    ).json().invoice;
    expect(after).toMatchObject({
      invoice_number: 'SH-OLD-1',
      bill_date: '2023-12-31',
      customer_name: 'Renamed Buyer',
      customer_phone: '9000000001',
      coupon_code: 'DIWALI',
      coupon_discount_paise: 500,
      discount_paise: 500,
      subtotal_paise: 25000,
      total_paise: 24500,
      payment_method: 'split',
      revision: 1,
    });
    expect(after.items).toEqual([
      expect.objectContaining({
        sku: `SHEET-T-${tracked}`,
        quantity: 2,
        unit_price_paise: 11000,
        custom_fields: { 'custom-colour': 'Red' },
        serial_codes: [serial(1), serial(2)],
      }),
      expect.objectContaining({ quantity: 1, unit_price_paise: 3000 }),
    ]);
    expect(after.revisions).toEqual([
      expect.objectContaining({
        revision: 1,
        reason: 'Audit correction',
        settled_delta_paise: 4500,
        previous: expect.objectContaining({
          invoice_number: oldNumber,
          bill_date: '2024-01-05',
          customer_name: 'Long ago',
          total_paise: 20000,
        }),
      }),
    ]);
    // Cars swapped back and forth, loose stock follows the quantity, sold cars carry the new number.
    expect(await states()).toEqual([
      expect.objectContaining({ serial_code: serial(0), state: 'available', sale_reference: null }),
      expect.objectContaining({
        serial_code: serial(1),
        state: 'sold',
        sale_reference: 'SH-OLD-1',
      }),
      expect.objectContaining({
        serial_code: serial(2),
        state: 'sold',
        sale_reference: 'SH-OLD-1',
      }),
    ]);
    expect(await available(tracked)).toBe(1);
    expect(await available(loose)).toBe(3);
    expect(
      (
        await pool.query(
          "SELECT 1 FROM identity_audit_log WHERE action='invoice.revised' AND entity_id=$1",
          [oldId],
        )
      ).rowCount,
    ).toBe(1);
    // A stale form, an unknown car and a duplicate number are all refused without changing anything.
    expect((await edit(oldId, owner, { ...baseEdit, expectedRevision: 0 })).statusCode).toBe(409);
    expect(
      (
        await edit(oldId, owner, {
          ...baseEdit,
          expectedRevision: 1,
          invoiceNumber: blank.json().invoice.invoice_number,
          expectedTotalPaise: 24500,
          items: after.items.map(
            (item: {
              product_id: string;
              quantity: number;
              serial_codes: string[];
              unit_price_paise: number;
            }) => ({
              productId: item.product_id,
              quantity: item.quantity,
              serialCodes: item.serial_codes.length ? item.serial_codes : undefined,
              unitPricePaise: item.unit_price_paise,
            }),
          ),
          paymentMethod: 'split',
          paymentBreakdown: { cash: 14500, upi: 10000, card: 0 },
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await edit(oldId, owner, {
          ...baseEdit,
          expectedRevision: 1,
          expectedTotalPaise: 10000,
          items: [{ productId: tracked, quantity: 1, serialCodes: ['NO-SUCH-CAR'] }],
        })
      ).statusCode,
    ).toBe(409);

    // Admin and seller edit today's bill only; some fields stay super-admin only.
    const todayId = blank.json().invoice.id as string;
    const today = {
      expectedRevision: 0,
      expectedTotalPaise: 10000,
      items: [{ productId: loose, quantity: 2 }],
      paymentMethod: 'upi',
    };
    expect(
      (
        await edit(todayId, seller, {
          ...today,
          couponDiscountPaise: 100,
          expectedTotalPaise: 9900,
        })
      ).statusCode,
    ).toBe(403);
    expect((await edit(todayId, manager, { ...today, invoiceNumber: 'SH-HACK' })).statusCode).toBe(
      403,
    );
    expect((await edit(todayId, manager, { ...today, billDate: '2024-01-01' })).statusCode).toBe(
      403,
    );
    const byManager = await edit(todayId, manager, {
      ...today,
      customerName: 'Walk-in',
      couponDiscountPaise: 1000,
      expectedTotalPaise: 9000,
    });
    expect(byManager.statusCode, byManager.body).toBe(200);
    const bySeller = await edit(todayId, seller, {
      expectedRevision: 1,
      expectedTotalPaise: 15000,
      items: [{ productId: loose, quantity: 3 }],
      couponDiscountPaise: 1000,
      paymentMethod: '',
    });
    expect(bySeller.statusCode, bySeller.body).toBe(409);
    const bySeller2 = await edit(todayId, seller, {
      expectedRevision: 1,
      expectedTotalPaise: 14000,
      items: [{ productId: loose, quantity: 3 }],
      couponDiscountPaise: 1000,
      paymentMethod: '',
    });
    expect(bySeller2.statusCode, bySeller2.body).toBe(200);
    expect(await available(loose)).toBe(1);
    const todayBill = (
      await app.inject({ method: 'GET', url: `/api/billing/invoices/${todayId}`, headers: manager })
    ).json().invoice;
    expect(todayBill).toMatchObject({ total_paise: 14000, payment_method: '', revision: 2 });
    expect(todayBill.revisions).toHaveLength(2);

    // Custom columns: define, store per line, then deleting the column removes its values.
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/api/billing/sheet-columns',
          headers: seller,
          payload: { columns: [] },
        })
      ).statusCode,
    ).toBe(403);
    const columns = [{ id: 'custom-colour', label: 'Colour', type: 'text', visible: true }];
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/api/billing/sheet-columns',
          headers: manager,
          payload: { columns: [...columns, { ...columns[0], id: 'custom-two', label: 'colour' }] },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/api/billing/sheet-columns',
          headers: manager,
          payload: { columns },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({ method: 'GET', url: '/api/billing/sheet-columns', headers: seller })
      ).json().columns,
    ).toEqual(columns);
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/api/billing/sheet-columns',
          headers: manager,
          payload: { columns: [] },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({ method: 'GET', url: `/api/billing/invoices/${oldId}`, headers: owner })
      ).json().invoice.items[0].custom_fields,
    ).toEqual({});

    // Event bills: the same rule set, with the event's own stock kept consistent.
    const eventId = randomUUID();
    await pool.query(
      `INSERT INTO billing_events(id,name,event_date,created_by,cash_float_paise)
       VALUES($1,'Sheet event',(now() AT TIME ZONE 'Asia/Kolkata')::date,$2,0)`,
      [eventId, accounts.owner.id],
    );
    const eventSerials = [`SHEETE-${tracked}-0`, `SHEETE-${tracked}-1`];
    for (const code of eventSerials)
      await pool.query(
        `INSERT INTO inventory_units(id,product_id,serial_code,state,sale_reference)
         VALUES($1,$2,$3,'reserved',$4)`,
        [randomUUID(), tracked, code, eventId],
      );
    await pool.query(
      'INSERT INTO billing_event_stock(event_id,product_id,taken,sold) VALUES($1,$2,2,0)',
      [eventId, tracked],
    );
    const eventStates = async () =>
      (
        await pool.query<{ serial_code: string; state: string }>(
          'SELECT serial_code,state FROM inventory_units WHERE serial_code=ANY($1::text[]) ORDER BY serial_code',
          [eventSerials],
        )
      ).rows.map((row) => row.state);
    const eventBill = await app.inject({
      method: 'POST',
      url: '/api/billing/invoices',
      headers: owner,
      payload: {
        channel: 'offline',
        eventId,
        items: [{ productId: tracked, quantity: 1, serialCodes: [eventSerials[0]] }],
        idempotencyKey: randomUUID(),
      },
    });
    expect(eventBill.statusCode, eventBill.body).toBe(201);
    // Unspecified payment on an event bill is recorded as cash so the cash-up still adds up.
    expect(eventBill.json().invoice).toMatchObject({ payment_method: 'cash' });
    const eventBillId = eventBill.json().invoice.id as string;
    const swapped = await edit(eventBillId, owner, {
      expectedRevision: 0,
      expectedTotalPaise: 10000,
      items: [{ productId: tracked, quantity: 1, serialCodes: [eventSerials[1]] }],
      paymentMethod: 'cash',
    });
    expect(swapped.statusCode, swapped.body).toBe(200);
    expect(await eventStates()).toEqual(['reserved', 'sold']);
    expect(
      (await pool.query('SELECT sold FROM billing_event_stock WHERE event_id=$1', [eventId]))
        .rows[0].sold,
    ).toBe(1);
    // Event bills follow the same date rule: after the bill date moves into the past only the
    // super admin can touch it.
    expect(
      (
        await edit(eventBillId, owner, {
          expectedRevision: 1,
          expectedTotalPaise: 10000,
          billDate: '2024-02-02',
          items: [{ productId: tracked, quantity: 1, serialCodes: [eventSerials[1]] }],
          paymentMethod: 'cash',
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await edit(eventBillId, manager, {
          expectedRevision: 2,
          expectedTotalPaise: 10000,
          items: [{ productId: tracked, quantity: 1, serialCodes: [eventSerials[1]] }],
          paymentMethod: 'cash',
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/billing/invoices/${eventBillId}/revisions`,
          headers: manager,
          payload: {
            revisionId: randomUUID(),
            expectedRevision: 2,
            customerName: 'Nope',
            customerPhone: '',
            serialCodes: [eventSerials[1]],
            paymentMethod: 'cash',
            discountPaise: 0,
            expectedTotalPaise: 10000,
            settledDeltaPaise: 0,
            reason: 'Late edit',
          },
        })
      ).statusCode,
    ).toBe(403);
    // A closed event: the super admin can still swap a car and the cash-up follows the payment.
    await pool.query(
      `UPDATE inventory_units SET state='available',sale_reference=NULL WHERE serial_code=$1`,
      [eventSerials[0]],
    );
    await pool.query('UPDATE catalogue_products SET available=available+1 WHERE id=$1', [tracked]);
    await pool.query(`UPDATE billing_events SET closed_at=now(),closing=$2 WHERE id=$1`, [
      eventId,
      JSON.stringify({
        cashCounted: 10000,
        upiCounted: 0,
        cardCounted: 0,
        cashSales: 10000,
        upiSales: 0,
        cardSales: 0,
        cashDifference: 0,
        upiDifference: 0,
        cardDifference: 0,
        countedStock: { [tracked]: 1 },
        returnedSerials: { [tracked]: [eventSerials[0]] },
        note: '',
      }),
    ]);
    expect(
      (
        await edit(eventBillId, manager, {
          expectedRevision: 2,
          expectedTotalPaise: 10000,
          items: [{ productId: tracked, quantity: 1, serialCodes: [eventSerials[1]] }],
          paymentMethod: 'cash',
        })
      ).statusCode,
    ).toBe(403);
    const closedEdit = await edit(eventBillId, owner, {
      expectedRevision: 2,
      expectedTotalPaise: 10000,
      items: [{ productId: tracked, quantity: 1, serialCodes: [eventSerials[0]] }],
      paymentMethod: 'upi',
    });
    expect(closedEdit.statusCode, closedEdit.body).toBe(200);
    expect(await eventStates()).toEqual(['sold', 'available']);
    const closedRow = (
      await pool.query<{ closing: Record<string, unknown> }>(
        'SELECT closing FROM billing_events WHERE id=$1',
        [eventId],
      )
    ).rows[0].closing;
    expect(closedRow).toMatchObject({
      cashSales: 0,
      upiSales: 10000,
      cashDifference: 10000,
      returnedSerials: { [tracked]: [eventSerials[1]] },
    });
    if (previousSettings) {
      await pool.query('UPDATE billing_settings SET active=false WHERE active');
      await pool.query('UPDATE billing_settings SET active=true WHERE id=$1', [previousSettings]);
    }
  });

  it('lists every car of an event with its live status, one row per car', async () => {
    const password = 'event cars password 123';
    const hash = await argon2.hash(password, { type: argon2.argon2id });
    const ownerId = randomUUID();
    const email = `event-cars-${randomUUID()}@example.com`;
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Event Cars Owner',$2,$3,'super_admin',now())`,
      [ownerId, email, hash],
    );
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: origin,
      payload: { email, password },
    });
    const owner = {
      ...origin,
      cookie: String(login.headers['set-cookie']).split(';')[0],
      'x-csrf-token': login.json().csrfToken,
    };
    const previousSettings = (
      await pool.query<{ id: string }>('SELECT id FROM billing_settings WHERE active')
    ).rows[0]?.id;
    await pool.query('UPDATE billing_settings SET active=false WHERE active');
    await pool.query(
      `INSERT INTO billing_settings(id,legal_name,invoice_prefix,default_tax_bps,active,created_by,activated_at)
       VALUES($1,'Event Cars Shop','EC',0,true,$2,now())`,
      [randomUUID(), ownerId],
    );
    const tracked = randomUUID(),
      loose = randomUUID();
    await pool.query(
      `INSERT INTO catalogue_products(id,sku,name,brand,series,scale,price_paise,mrp_paise,available,published_at,serial_tracking)
       VALUES($1,$2,'Cars Tracked','Acme','Cars','1:64',12000,12000,3,now(),true),
             ($3,$4,'Cars Loose','Acme','Cars','1:43',5000,5000,4,now(),false)`,
      [tracked, `CARS-T-${tracked}`, loose, `CARS-L-${loose}`],
    );
    const serials = [0, 1, 2].map((index) => `CARSU-${tracked}-${index}`);
    for (const code of serials)
      await pool.query('INSERT INTO inventory_units(id,product_id,serial_code) VALUES($1,$2,$3)', [
        randomUUID(),
        tracked,
        code,
      ]);
    const eventId = randomUUID();
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/admin/events',
          headers: owner,
          payload: { id: eventId, name: 'Cars expo' },
        })
      ).statusCode,
    ).toBe(201);
    const path = `/api/admin/events/${eventId}`;
    const found = await app.inject({
      method: 'GET',
      url: `${path}/find?q=${serials[0].toLowerCase()}`,
      headers: owner,
    });
    expect(found.json().unit).toMatchObject({
      barcode: serials[0],
      brand: 'Acme',
      scale: '1:64',
      pricePaise: 12000,
      state: 'available',
    });
    const entry = (payload: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: `${path}/entries`,
        headers: owner,
        payload: { entryId: randomUUID(), ...payload },
      });
    const taken = await entry({
      kind: 'stock-batch',
      items: [{ productId: tracked, quantity: 3, serialCodes: serials }],
    });
    expect(taken.statusCode, taken.body).toBe(200);
    expect((await entry({ kind: 'stock', productId: loose, quantity: 2 })).statusCode).toBe(200);
    const cars = async () =>
      (await app.inject({ method: 'GET', url: `${path}/units`, headers: owner })).json().items as {
        barcode: string;
        status: string;
        quantity: number;
        invoiceNumber: string;
      }[];
    expect((await cars()).map((car) => [car.barcode, car.status, car.quantity])).toEqual([
      [serials[0], 'at_event', 1],
      [serials[1], 'at_event', 1],
      [serials[2], 'at_event', 1],
      [`CARS-L-${loose}`, 'at_event', 2],
    ]);
    const bill = await app.inject({
      method: 'POST',
      url: '/api/billing/invoices',
      headers: owner,
      payload: {
        channel: 'offline',
        eventId,
        paymentMethod: 'cash',
        items: [{ productId: tracked, quantity: 1, serialCodes: [serials[0]] }],
        idempotencyKey: randomUUID(),
      },
    });
    expect(bill.statusCode, bill.body).toBe(201);
    const sold = (await cars())[0];
    expect(sold).toMatchObject({
      status: 'sold',
      invoiceId: bill.json().invoice.id,
      invoiceNumber: bill.json().invoice.invoice_number,
    });
    const closed = await entry({
      kind: 'close',
      countedStock: { [tracked]: 1, [loose]: 2 },
      returnedSerials: { [tracked]: [serials[1]] },
      missingSerials: [serials[2]],
    });
    expect(closed.statusCode, closed.body).toBe(200);
    expect((await cars()).map((car) => car.status)).toEqual([
      'sold',
      'returned',
      'missing',
      'returned',
    ]);
    await pool.query('UPDATE billing_settings SET active=false WHERE active');
    if (previousSettings)
      await pool.query('UPDATE billing_settings SET active=true WHERE id=$1', [previousSettings]);
  });
});
