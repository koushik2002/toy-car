import { randomBytes, randomUUID } from 'node:crypto';
import argon2 from 'argon2';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from './app.js';
import { migrate } from './migrate.js';
import { csrfTokenFor, hashToken } from './identity/security.js';
import type { ServerConfig } from './config.js';
import type { IdentityRole } from './identity/routes.js';

const url = process.env.TEST_DATABASE_URL;
const suite = describe.skipIf(!url);
suite('storefront, account and operations features against PostgreSQL', () => {
  const schema = `tinykars_store_${randomBytes(5).toString('hex')}`;
  const config: ServerConfig = {
    databaseUrl: url!,
    port: 3001,
    production: false,
    allowedOrigins: ['http://localhost:5173'],
    publicWebUrl: 'http://localhost:5173',
    outboxEncryptionKey: randomBytes(32).toString('hex'),
  };
  let adminPool: pg.Pool;
  let pool: pg.Pool;
  let app: Awaited<ReturnType<typeof createApp>>;
  const origin = { origin: config.allowedOrigins[0] };

  /** Creates a verified account with a live session, skipping the email and MFA steps. */
  async function account(role: IdentityRole, password = 'unused password value') {
    const id = randomUUID();
    const token = randomBytes(32).toString('base64url');
    const hash = await argon2.hash(password, { type: argon2.argon2id, memoryCost: 19456 });
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,$2,$3,$4,$5,now())`,
      [id, `${role} person`, `${role}-${id}@example.com`, hash, role],
    );
    await pool.query(
      `INSERT INTO identity_sessions(token_hash,user_id,auth_version,role_at_issue,expires_at)
       VALUES($1,$2,1,$3,now()+interval '1 hour')`,
      [hashToken(token), id, role],
    );
    return {
      id,
      token,
      headers: {
        ...origin,
        cookie: `tk_session=${token}`,
        'x-csrf-token': csrfTokenFor(token, config.outboxEncryptionKey),
      },
    };
  }

  async function publishedProduct(fields: { price?: number; available?: number; brand?: string }) {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO catalogue_products
        (id,sku,name,brand,series,scale,price_paise,mrp_paise,available,published_at)
       VALUES($1,$2,'Test Car',$3,'Street','1:64',$4,$4,$5,now())`,
      [
        id,
        `STORE-${id.slice(0, 8)}`,
        fields.brand || 'Storefront Brand',
        fields.price ?? 50000,
        fields.available ?? 5,
      ],
    );
    return id;
  }

  async function paidOrder(customerId: string, productId: string, status = 'paid') {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO commerce_orders(id,customer_id,channel,status,subtotal_paise,shipping_paise,
        tax_paise,discount_paise,total_paise,address_snapshot,paid_at,delivered_at)
       VALUES($1,$2,'online',$3,50000,0,0,0,50000,$4,now(),
        CASE WHEN $3='delivered' THEN now() END)`,
      [id, customerId, status, JSON.stringify({ city: 'Pune', phone: '9876543210' })],
    );
    await pool.query(
      `INSERT INTO commerce_order_items(id,order_id,product_id,sku,name,quantity,unit_price_paise,
        line_total_paise) VALUES($1,$2,$3,'STORE','Test Car',1,50000,50000)`,
      [randomUUID(), id, productId],
    );
    return id;
  }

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
    app = await createApp(pool, config);
  }, 30000);
  afterAll(async () => {
    // Other suites share the local database, so shop-wide settings made here are switched off.
    if (pool) {
      await pool.query('UPDATE commerce_shipping_policies SET active=false WHERE active');
      await pool.query('UPDATE billing_settings SET active=false WHERE active');
      await pool.query('DELETE FROM commerce_notification_outbox');
    }
    await app?.close();
    await pool?.end();
    if (adminPool) {
      if (process.env.TEST_DATABASE_ISOLATED !== '1')
        await adminPool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await adminPool.end();
    }
  });

  it('assigns readable order numbers to every order', async () => {
    const customer = await account('customer');
    const order = await paidOrder(customer.id, await publishedProduct({}));
    const row = await pool.query<{ order_number: string }>(
      'SELECT order_number FROM commerce_orders WHERE id=$1',
      [order],
    );
    expect(row.rows[0].order_number).toMatch(/^TK-\d{4}-\d{4,}$/);
    const list = await app.inject({ method: 'GET', url: '/api/orders', headers: customer.headers });
    expect(list.json().items[0]).toMatchObject({
      orderNumber: row.rows[0].order_number,
      itemCount: 1,
      firstItemName: 'Test Car',
    });
  });

  it('keeps public browsing off unless the shop enables it', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/products' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/config' })).json().catalogue).toEqual({
      publicBrowsing: false,
    });
    const open = await createApp(pool, { ...config, publicBrowsing: true });
    try {
      expect((await open.inject({ method: 'GET', url: '/api/products' })).statusCode).toBe(200);
      expect((await open.inject({ method: 'GET', url: '/api/products/overview' })).statusCode).toBe(
        200,
      );
      // Public browsing never opens customer actions to signed-out visitors.
      expect(
        (
          await open.inject({
            method: 'PUT',
            url: `/api/wishlist/${randomUUID()}`,
            headers: origin,
          })
        ).statusCode,
      ).toBe(401);
    } finally {
      await open.close();
    }
  });

  it('returns explicit sellable variations from the database', async () => {
    const customer = await account('customer');
    const first = randomUUID();
    const second = randomUUID();
    const group = `variant-${randomUUID()}`;
    await pool.query(
      `INSERT INTO catalogue_products
        (id,sku,name,brand,series,scale,condition,price_paise,mrp_paise,available,
         variant_group,variant_label,published_at)
       VALUES($1,$3,'Variant Car','Tiny Kars','Road','1:64','New',49900,59900,2,$5,'Red · 1:64',now()),
             ($2,$4,'Variant Car','Tiny Kars','Road','1:43','New',79900,89900,1,$5,'Blue · 1:43',now())`,
      [first, second, `VAR-${first.slice(0, 8)}`, `VAR-${second.slice(0, 8)}`, group],
    );
    const response = await app.inject({
      method: 'GET',
      url: `/api/products/${first}`,
      headers: customer.headers,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().product).toMatchObject({ id: first, variantGroup: group });
    expect(response.json().variants).toHaveLength(2);
    expect(
      response.json().variants.map((item: { variantLabel: string }) => item.variantLabel),
    ).toEqual(['Blue · 1:43', 'Red · 1:64']);
  });

  it('signs staff, admin and super admin in with email and password only', async () => {
    const password = 'team password value 1';
    for (const role of ['staff', 'admin', 'super_admin'] as const) {
      const member = await account(role, password);
      const email = (
        await pool.query<{ email: string }>('SELECT email FROM identity_users WHERE id=$1', [
          member.id,
        ])
      ).rows[0].email;
      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: origin,
        payload: { email, password },
      });
      expect(login.json().user.role).toBe(role);
    }
  });

  it('summarises brands, series, scales and free shipping for menus', async () => {
    const customer = await account('customer');
    const brand = `Overview ${randomUUID().slice(0, 6)}`;
    await publishedProduct({ brand });
    await publishedProduct({ brand });
    const response = await app.inject({
      method: 'GET',
      url: '/api/products/overview',
      headers: customer.headers,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().brands.find((entry: { name: string }) => entry.name === brand)).toEqual({
      name: brand,
      total: 2,
      series: ['Street'],
    });
    expect(response.json().scales.some((s: { name: string }) => s.name === '1:64')).toBe(true);
  });

  it('quotes the same total checkout would charge, without reserving stock', async () => {
    const customer = await account('customer');
    const admin = await account('super_admin');
    const productId = await publishedProduct({ price: 40000, available: 3 });
    await pool.query('UPDATE commerce_shipping_policies SET active=false WHERE active');
    await pool.query(
      `INSERT INTO commerce_shipping_policies(id,mode,base_paise,free_above_paise,created_by,active,activated_at)
       VALUES($1,'flat',7900,100000,$2,true,now())`,
      [randomUUID(), admin.id],
    );
    const code = `SAVE${randomUUID().slice(0, 6).toUpperCase()}`;
    await pool.query(
      `INSERT INTO commerce_vouchers(id,code,kind,value,minimum_subtotal_paise,use_scope,
        starts_at,expires_at,created_by)
       VALUES($1,$2,'fixed',5000,0,'once_per_customer',now()-interval '1 day',now()+interval '1 day',$3)`,
      [randomUUID(), code, admin.id],
    );
    const quote = await app.inject({
      method: 'POST',
      url: '/api/checkout/quote',
      headers: customer.headers,
      payload: { items: [{ productId, quantity: 2 }], voucherCode: code },
    });
    expect(quote.statusCode).toBe(200);
    expect(quote.json()).toMatchObject({
      subtotalPaise: 80000,
      shippingPaise: 7900,
      voucherDiscountPaise: 5000,
      discountPaise: 5000,
      totalPaise: 82900,
      freeAbovePaise: 100000,
    });
    const free = await app.inject({
      method: 'POST',
      url: '/api/checkout/quote',
      headers: customer.headers,
      payload: { items: [{ productId, quantity: 3 }] },
    });
    expect(free.json(), JSON.stringify(free.json())).toMatchObject({
      shippingPaise: 0,
      freeShippingApplied: true,
    });
    const stock = await pool.query('SELECT available FROM catalogue_products WHERE id=$1', [
      productId,
    ]);
    expect(stock.rows[0].available).toBe(3);
    expect(
      (
        await pool.query(
          'SELECT 1 FROM commerce_voucher_redemptions r JOIN commerce_vouchers v ON v.id=r.voucher_id WHERE v.code=$1',
          [code],
        )
      ).rowCount,
    ).toBe(0);
    const tooMany = await app.inject({
      method: 'POST',
      url: '/api/checkout/quote',
      headers: customer.headers,
      payload: { items: [{ productId, quantity: 4 }] },
    });
    expect(tooMany.json().error.code).toBe('INSUFFICIENT_STOCK');
  });

  it('saves, defaults, edits and deletes only the owner’s addresses', async () => {
    const customer = await account('customer');
    const other = await account('customer');
    const address = {
      recipientName: 'Asha Rao',
      phone: '9876543210',
      line1: '12 MG Road',
      city: 'Bengaluru',
      state: 'Karnataka',
      postalCode: '560001',
    };
    const first = await app.inject({
      method: 'POST',
      url: '/api/account/addresses',
      headers: customer.headers,
      payload: address,
    });
    expect(first.statusCode).toBe(201);
    expect(first.json().address.isDefault).toBe(true);
    const second = await app.inject({
      method: 'POST',
      url: '/api/account/addresses',
      headers: customer.headers,
      payload: { ...address, city: 'Mysuru', postalCode: '570001', isDefault: true },
    });
    expect(second.json().address.isDefault).toBe(true);
    const list = await app.inject({
      method: 'GET',
      url: '/api/account/addresses',
      headers: customer.headers,
    });
    expect(list.json().items.map((item: { city: string }) => item.city)).toEqual([
      'Mysuru',
      'Bengaluru',
    ]);
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: `/api/account/addresses/${first.json().address.id}`,
          headers: other.headers,
          payload: address,
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/account/addresses/${second.json().address.id}`,
          headers: customer.headers,
        })
      ).statusCode,
    ).toBe(200);
    const after = await app.inject({
      method: 'GET',
      url: '/api/account/addresses',
      headers: customer.headers,
    });
    expect(after.json().items).toHaveLength(1);
    expect(after.json().items[0].isDefault).toBe(true);
  });

  it('updates the profile and changes the password while keeping only this session', async () => {
    const password = 'original password 123';
    const customer = await account('customer', password);
    const otherDevice = randomBytes(32).toString('base64url');
    await pool.query(
      `INSERT INTO identity_sessions(token_hash,user_id,auth_version,role_at_issue,expires_at)
       VALUES($1,$2,1,'customer',now()+interval '1 hour')`,
      [hashToken(otherDevice), customer.id],
    );
    const profile = await app.inject({
      method: 'PUT',
      url: '/api/account/profile',
      headers: customer.headers,
      payload: { name: 'Asha', phone: '9876543210' },
    });
    expect(profile.json().profile).toMatchObject({ name: 'Asha', phone: '9876543210' });
    const wrong = await app.inject({
      method: 'POST',
      url: '/api/account/password',
      headers: customer.headers,
      payload: { currentPassword: 'not the password', newPassword: 'brand new password 456' },
    });
    expect(wrong.json().error.code).toBe('PASSWORD_INCORRECT');
    const changed = await app.inject({
      method: 'POST',
      url: '/api/account/password',
      headers: customer.headers,
      payload: { currentPassword: password, newPassword: 'brand new password 456' },
    });
    expect(changed.statusCode).toBe(200);
    expect(
      (await app.inject({ method: 'GET', url: '/api/auth/me', headers: customer.headers })).json()
        .user.id,
    ).toBe(customer.id);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          headers: { cookie: `tk_session=${otherDevice}` },
        })
      ).json().user,
    ).toBeNull();
  });

  it('keeps a private wishlist and records back-in-stock requests', async () => {
    const customer = await account('customer');
    const other = await account('customer');
    const productId = await publishedProduct({ available: 0 });
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: `/api/wishlist/${productId}`,
          headers: customer.headers,
        })
      ).statusCode,
    ).toBe(200);
    await app.inject({
      method: 'PUT',
      url: `/api/wishlist/${productId}`,
      headers: customer.headers,
    });
    await app.inject({
      method: 'PUT',
      url: `/api/restock-alerts/${productId}`,
      headers: customer.headers,
    });
    const mine = await app.inject({
      method: 'GET',
      url: '/api/wishlist',
      headers: customer.headers,
    });
    expect(mine.json().items.map((item: { id: string }) => item.id)).toEqual([productId]);
    expect(mine.json().restockAlerts).toEqual([productId]);
    expect(
      (await app.inject({ method: 'GET', url: '/api/wishlist', headers: other.headers })).json()
        .items,
    ).toEqual([]);
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: `/api/wishlist/${randomUUID()}`,
          headers: customer.headers,
        })
      ).statusCode,
    ).toBe(404);
    await app.inject({
      method: 'DELETE',
      url: `/api/wishlist/${productId}`,
      headers: customer.headers,
    });
    expect(
      (await app.inject({ method: 'GET', url: '/api/wishlist', headers: customer.headers })).json()
        .items,
    ).toEqual([]);
  });

  it('lets a customer request cancellation, blocks shipping and lets an admin resolve it', async () => {
    const customer = await account('customer');
    const admin = await account('admin');
    const orderId = await paidOrder(customer.id, await publishedProduct({}));
    const request = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/requests`,
      headers: customer.headers,
      payload: { kind: 'cancel', reason: 'Ordered the wrong colour' },
    });
    expect(request.statusCode).toBe(201);
    expect(request.json().order.requests[0]).toMatchObject({ kind: 'cancel', status: 'open' });
    const duplicate = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/requests`,
      headers: customer.headers,
      payload: { kind: 'cancel', reason: 'Again' },
    });
    expect(duplicate.json().error.code).toBe('REQUEST_OPEN');
    await app.inject({
      method: 'POST',
      url: `/api/admin/orders/${orderId}/status`,
      headers: admin.headers,
      payload: { status: 'processing', idempotencyKey: randomUUID() },
    });
    const listed = await app.inject({
      method: 'GET',
      url: '/api/admin/orders?request=open',
      headers: admin.headers,
    });
    // Shipping stays blocked while the request is open, and the order desk can filter for it.
    expect(listed.json().items.some((item: { id: string }) => item.id === orderId)).toBe(true);
    const open = await pool.query<{ id: string }>(
      "SELECT id FROM commerce_order_requests WHERE order_id=$1 AND status='open'",
      [orderId],
    );
    expect(open.rowCount).toBe(1);
    const resolved = await app.inject({
      method: 'POST',
      url: `/api/admin/order-requests/${open.rows[0].id}/resolve`,
      headers: admin.headers,
      payload: { decision: 'rejected', note: 'Already packed for you' },
    });
    expect(resolved.statusCode).toBe(200);
    expect(resolved.json().order.requests[0].status).toBe('rejected');
  });

  it('only accepts cancellations before preparation and returns inside the window', async () => {
    const customer = await account('customer');
    const admin = await account('admin');
    const productId = await publishedProduct({});
    const paid = await paidOrder(customer.id, productId);
    await app.inject({
      method: 'POST',
      url: `/api/orders/${paid}/requests`,
      headers: customer.headers,
      payload: { kind: 'cancel', reason: 'Changed my mind' },
    });
    const blocked = await app.inject({
      method: 'POST',
      url: `/api/admin/orders/${paid}/status`,
      headers: admin.headers,
      payload: { status: 'processing', idempotencyKey: randomUUID() },
    });
    expect(blocked.json().error.code).toBe('CANCELLATION_PENDING');
    const delivered = await paidOrder(customer.id, productId, 'delivered');
    const lateCancel = await app.inject({
      method: 'POST',
      url: `/api/orders/${delivered}/requests`,
      headers: customer.headers,
      payload: { kind: 'cancel', reason: 'Too late now' },
    });
    expect(lateCancel.json().error.code).toBe('REQUEST_NOT_ALLOWED');
    const returned = await app.inject({
      method: 'POST',
      url: `/api/orders/${delivered}/requests`,
      headers: customer.headers,
      payload: { kind: 'return', reason: 'Card arrived bent' },
    });
    expect(returned.statusCode).toBe(201);
    expect(returned.json().order.timeline.at(-1)).toMatchObject({
      status: 'return_requested',
      note: 'Card arrived bent',
    });
    const old = await paidOrder(customer.id, productId, 'delivered');
    await pool.query(
      "UPDATE commerce_orders SET delivered_at=now()-interval '8 days' WHERE id=$1",
      [old],
    );
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/orders/${old}/requests`,
          headers: customer.headers,
          payload: { kind: 'return', reason: 'Too late' },
        })
      ).json().error.code,
    ).toBe('REQUEST_NOT_ALLOWED');
  });

  it('applies an approved store-credit cancellation once and reverses balances', async () => {
    const customer = await account('customer');
    const admin = await account('admin');
    const productId = await publishedProduct({ available: 5 });
    const orderId = await paidOrder(customer.id, productId);
    await pool.query('UPDATE catalogue_products SET available=4 WHERE id=$1', [productId]);
    await pool.query(
      `INSERT INTO commerce_loyalty_entries
        (id,customer_id,order_id,points,kind,reason,source_key)
       VALUES($1,$2,$3,5,'earn','Order award',$4),
             ($5,$2,$3,-2,'redeem','Checkout redemption',$6)`,
      [
        randomUUID(),
        customer.id,
        orderId,
        `test:${orderId}:earn`,
        randomUUID(),
        `test:${orderId}:redeem`,
      ],
    );
    await pool.query(
      `INSERT INTO commerce_wallet_entries
        (id,customer_id,order_id,amount_paise,kind,reason,source_key)
       VALUES($1,$2,$3,-1000,'checkout','Checkout credit',$4)`,
      [randomUUID(), customer.id, orderId, `test:${orderId}:wallet`],
    );
    const requested = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/requests`,
      headers: customer.headers,
      payload: {
        kind: 'cancel',
        reason: 'Please add this to store credit',
        refundPreference: 'store_credit',
      },
    });
    const requestId = requested.json().order.requests[0].id;
    const approved = await app.inject({
      method: 'POST',
      url: `/api/admin/order-requests/${requestId}/resolve`,
      headers: admin.headers,
      payload: { decision: 'approved', note: 'Approved for store credit' },
    });
    expect(approved.statusCode).toBe(200);
    expect(approved.json().order.status).toBe('refunded');
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/admin/order-requests/${requestId}/resolve`,
          headers: admin.headers,
          payload: { decision: 'approved' },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await pool.query(
          'SELECT count(*)::integer AS total FROM commerce_refunds WHERE order_id=$1',
          [orderId],
        )
      ).rows[0].total,
    ).toBe(1);
    expect(
      (
        await pool.query(
          'SELECT COALESCE(SUM(points),0)::integer AS balance FROM commerce_loyalty_entries WHERE customer_id=$1',
          [customer.id],
        )
      ).rows[0].balance,
    ).toBe(0);
    expect(
      (
        await pool.query(
          'SELECT COALESCE(SUM(amount_paise),0)::integer AS balance FROM commerce_wallet_entries WHERE customer_id=$1',
          [customer.id],
        )
      ).rows[0].balance,
    ).toBe(50000);
    expect(
      (await pool.query('SELECT available FROM catalogue_products WHERE id=$1', [productId]))
        .rows[0].available,
    ).toBe(5);
  });

  it('records courier, tracking and recipient as the order moves', async () => {
    const customer = await account('customer');
    const admin = await account('admin');
    const orderId = await paidOrder(customer.id, await publishedProduct({}));
    const step = (payload: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: `/api/admin/orders/${orderId}/status`,
        headers: admin.headers,
        payload: { ...payload, idempotencyKey: randomUUID() },
      });
    await step({ status: 'processing' });
    await step({ status: 'shipped', courier: 'Blue Dart', trackingNumber: 'BD123' });
    await step({ status: 'out_for_delivery' });
    const done = await step({ status: 'delivered', recipient: 'Asha Rao' });
    expect(done.json().order).toMatchObject({
      courier: 'Blue Dart',
      trackingNumber: 'BD123',
      deliveryRecipient: 'Asha Rao',
      canReturn: true,
    });
    expect(done.json().order.timeline.map((e: { note: string }) => e.note)).toEqual([
      '',
      'Blue Dart · Tracking BD123',
      '',
      'Received by Asha Rao',
    ]);
    const search = await app.inject({
      method: 'GET',
      url: '/api/admin/orders?q=BD123',
      headers: admin.headers,
    });
    expect(search.json().items.map((item: { id: string }) => item.id)).toEqual([orderId]);
  });

  it('shows dashboard figures, customers and stock movements to admins only', async () => {
    const admin = await account('admin');
    const seller = await account('seller');
    const customer = await account('customer');
    await paidOrder(customer.id, await publishedProduct({}));
    const dashboard = await app.inject({
      method: 'GET',
      url: '/api/admin/dashboard',
      headers: admin.headers,
    });
    expect(dashboard.statusCode).toBe(200);
    expect(dashboard.json().daily).toHaveLength(30);
    expect(dashboard.json().todayOrders).toBeGreaterThan(0);
    expect(dashboard.json().onlineRevenuePaise).toBeGreaterThan(0);
    expect(
      (await app.inject({ method: 'GET', url: '/api/admin/dashboard', headers: seller.headers }))
        .statusCode,
    ).toBe(403);
    const customers = await app.inject({
      method: 'GET',
      url: `/api/admin/customers?q=${encodeURIComponent(customer.id)}`,
      headers: admin.headers,
    });
    expect(customers.json().items[0]).toMatchObject({ id: customer.id, orders: 1 });
    const detail = await app.inject({
      method: 'GET',
      url: `/api/admin/customers/${customer.id}`,
      headers: admin.headers,
    });
    expect(detail.json().orders).toHaveLength(1);
    const productId = await publishedProduct({ available: 2 });
    await app.inject({
      method: 'POST',
      url: `/api/admin/products/${productId}/stock`,
      headers: admin.headers,
      payload: { delta: 3, reason: 'Received a carton', idempotencyKey: randomUUID() },
    });
    const movements = await app.inject({
      method: 'GET',
      url: `/api/admin/inventory/movements?productId=${productId}`,
      headers: admin.headers,
    });
    expect(movements.json().items[0]).toMatchObject({
      before: 2,
      after: 5,
      delta: 3,
      reason: 'Received a carton',
    });
    const audit = await app.inject({
      method: 'GET',
      url: '/api/admin/audit-logs?action=inventory.adjusted',
      headers: admin.headers,
    });
    expect(audit.statusCode).toBe(200);
    expect(audit.json().items[0]).toMatchObject({
      action: 'inventory.adjusted',
      entityId: productId,
    });
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/admin/audit-logs',
          headers: customer.headers,
        })
      ).statusCode,
    ).toBe(403);
  });

  it('persists a customer-owned cart without trusting stored prices', async () => {
    const customer = await account('customer');
    const other = await account('customer');
    const productId = await publishedProduct({ price: 76500, available: 4 });
    const saved = await app.inject({
      method: 'PUT',
      url: '/api/cart',
      headers: customer.headers,
      payload: { items: [{ productId, quantity: 2 }] },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({ saved: true, itemCount: 1 });
    const mine = await app.inject({ method: 'GET', url: '/api/cart', headers: customer.headers });
    expect(mine.json().items[0]).toMatchObject({
      productId,
      quantity: 2,
      pricePaise: 76500,
      purchasable: true,
    });
    expect(
      (await app.inject({ method: 'GET', url: '/api/cart', headers: other.headers })).json().items,
    ).toEqual([]);
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/api/cart',
          headers: customer.headers,
          payload: {
            items: [
              { productId, quantity: 1 },
              { productId, quantity: 2 },
            ],
          },
        })
      ).statusCode,
    ).toBe(400);
  });

  it('imports rupee prices with opening stock and exports a spreadsheet-safe CSV', async () => {
    const admin = await account('admin');
    const series = `Import ${randomUUID().slice(0, 6)}`;
    const csv = [
      'name,brand,series,price,mrp,stock,rare,offer,serial_tracking,low_stock_threshold',
      `Mustang,Hot Wheels,${series},"₹1,249.50",1499,3,yes,Starter Garage,yes,2`,
      `"=HYPERLINK(""x"")",Hot Wheels,${series},249,349,0,no,,no,`,
    ].join('\n');
    const staged = await app.inject({
      method: 'POST',
      url: '/api/admin/imports',
      headers: admin.headers,
      payload: { csv },
    });
    expect(staged.statusCode).toBe(201);
    expect(staged.json().errorCount).toBe(0);
    expect(staged.json().preview[0]).toMatchObject({ pricePaise: 124950, stock: 3 });
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/admin/imports/${staged.json().jobId}/commit`,
          headers: admin.headers,
        })
      ).statusCode,
    ).toBe(200);
    const product = await pool.query<{
      id: string;
      available: number;
      rare: boolean;
      offer: string;
      low_stock_threshold: number;
    }>(
      'SELECT id,available,rare,offer,low_stock_threshold FROM catalogue_products WHERE series=$1 AND name=$2',
      [series, 'Mustang'],
    );
    expect(product.rows[0]).toMatchObject({
      available: 3,
      rare: true,
      offer: 'Starter Garage',
      low_stock_threshold: 2,
    });
    const units = await pool.query('SELECT 1 FROM inventory_units WHERE product_id=$1', [
      product.rows[0].id,
    ]);
    expect(units.rowCount).toBe(3);
    const imported = await pool.query<{ sku: string }>(
      'SELECT sku FROM catalogue_products WHERE id=$1',
      [product.rows[0].id],
    );
    const updateCsv = [
      'sku,name,brand,series,price,mrp,stock,serial_tracking,variant_group,variant_label',
      `${imported.rows[0].sku},,Hot Wheels,${series},1299.50,1499,4,yes,mustang-colours,Red`,
    ].join('\n');
    const updateStage = await app.inject({
      method: 'POST',
      url: '/api/admin/imports',
      headers: admin.headers,
      payload: { csv: updateCsv },
    });
    expect(updateStage.json().preview[0]).toMatchObject({
      action: 'update',
      name: '(Admin review required)',
      errors: [],
    });
    const updateCommit = await app.inject({
      method: 'POST',
      url: `/api/admin/imports/${updateStage.json().jobId}/commit`,
      headers: admin.headers,
    });
    expect(updateCommit.json()).toMatchObject({
      status: 'committed',
      summary: { update: 1 },
    });
    const updated = await pool.query(
      'SELECT name,available,requires_review,variant_group,variant_label FROM catalogue_products WHERE id=$1',
      [product.rows[0].id],
    );
    expect(updated.rows[0]).toMatchObject({
      name: 'IMPORT-ROW-2',
      available: 4,
      requires_review: true,
      variant_group: 'mustang-colours',
      variant_label: 'Red',
    });
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/admin/products/${product.rows[0].id}/publish`,
          headers: admin.headers,
        })
      ).json().error.code,
    ).toBe('REVIEW_REQUIRED');
    const bad = await app.inject({
      method: 'POST',
      url: '/api/admin/imports',
      headers: admin.headers,
      payload: { csv: `name,brand,series,price,mrp\nCar,Brand,${series},abc,10` },
    });
    expect(bad.json().preview[0].errors.join(' ')).toContain('rupee amount');
    const exported = await app.inject({
      method: 'GET',
      url: `/api/admin/products/export.csv?q=${encodeURIComponent('HYPERLINK')}`,
      headers: admin.headers,
    });
    expect(exported.headers['content-type']).toContain('text/csv');
    expect(exported.body).toContain(`"'=HYPERLINK(""x"")"`);
    expect(exported.body.split('\r\n')[0]).toContain('price,mrp,stock');
  });

  it('issues counter bills with address, payment, shipping and limits seller extras', async () => {
    const seller = await account('seller');
    const admin = await account('super_admin');
    const productId = await publishedProduct({ price: 100000, available: 5 });
    await pool.query('UPDATE catalogue_products SET serial_tracking=true WHERE id=$1', [productId]);
    for (let index = 1; index <= 5; index += 1)
      await pool.query('INSERT INTO inventory_units(id,product_id,serial_code) VALUES($1,$2,$3)', [
        randomUUID(),
        productId,
        `BILL-${productId.slice(0, 8)}-${index}`,
      ]);
    await pool.query('UPDATE billing_settings SET active=false WHERE active');
    await pool.query(
      `INSERT INTO billing_settings(id,legal_name,invoice_prefix,default_tax_bps,active,created_by,activated_at)
       VALUES($1,'Tiny Kars','TKS',1800,true,$2,now())`,
      [randomUUID(), admin.id],
    );
    const base = {
      channel: 'offline',
      customerName: 'Walk In',
      customerAddress: '5 Market Street, Pune',
      paymentMethod: 'upi',
      note: 'Gift wrap',
      shippingPaise: 5000,
    };
    const sellerDiscount = await app.inject({
      method: 'POST',
      url: '/api/billing/invoices',
      headers: seller.headers,
      payload: {
        ...base,
        discountPaise: 1000,
        items: [{ productId, quantity: 1 }],
        idempotencyKey: randomUUID(),
      },
    });
    expect(sellerDiscount.statusCode).toBe(403);
    const active = await app.inject({
      method: 'GET',
      url: '/api/billing/settings/active',
      headers: seller.headers,
    });
    expect(active.json().settings).toMatchObject({ invoicePrefix: 'TKS', defaultTaxBps: 1800 });
    const incomplete = await app.inject({
      method: 'POST',
      url: '/api/billing/invoices',
      headers: seller.headers,
      payload: { ...base, items: [{ productId, quantity: 1 }], idempotencyKey: randomUUID() },
    });
    expect(incomplete.json().error.code).toBe('SERIAL_QUANTITY_MISMATCH');
    const layout = {
      brand: 'TINY & KARS',
      website: 'tinykars.com',
      social: '@tinykars',
      width_mm: 60,
      height_mm: 30,
    };
    const layoutUpdate = (headers: typeof admin.headers) =>
      app.inject({
        method: 'PUT',
        url: '/api/admin/unit-label-layout',
        headers,
        payload: layout,
      });
    expect((await layoutUpdate(seller.headers)).statusCode).toBe(403);
    expect((await layoutUpdate(admin.headers)).statusCode).toBe(200);
    const {
      rows: [sampleUnit],
    } = await pool.query<{ id: string; serial_code: string }>(
      'SELECT id,serial_code FROM inventory_units WHERE product_id=$1 ORDER BY serial_code LIMIT 1',
      [productId],
    );
    const label = await app.inject({
      method: 'GET',
      url: `/api/admin/units/${sampleUnit.id}/label.svg`,
      headers: admin.headers,
    });
    expect(label.statusCode).toBe(200);
    expect(label.body).toContain('width="60mm" height="30mm"');
    expect(label.body).toContain('TINY &amp; KARS');
    expect(label.body).toContain(sampleUnit.serial_code);
    const sellerBill = await app.inject({
      method: 'POST',
      url: '/api/billing/invoices',
      headers: seller.headers,
      payload: {
        ...base,
        items: [
          { productId, quantity: 1, hsn: '9503', serialCodes: [`BILL-${productId.slice(0, 8)}-1`] },
        ],
        idempotencyKey: randomUUID(),
      },
    });
    expect(sellerBill.statusCode).toBe(201);
    expect(sellerBill.json().invoice).toMatchObject({
      customer_address: '5 Market Street, Pune',
      payment_method: 'upi',
      note: 'Gift wrap',
      subtotal_paise: 100000,
      shipping_paise: 5000,
      tax_paise: 18000,
      total_paise: 123000,
    });
    expect(sellerBill.json().invoice.items[0].hsn).toBe('9503');
    expect(sellerBill.json().invoice.items[0].serial_codes).toHaveLength(1);
    const adminBill = await app.inject({
      method: 'POST',
      url: '/api/billing/invoices',
      headers: admin.headers,
      payload: {
        ...base,
        discountPaise: 20000,
        items: [
          { productId, quantity: 1, serialCodes: [`BILL-${productId.slice(0, 8)}-2`] },
          { name: 'Display case', unitPricePaise: 30000, quantity: 1 },
        ],
        idempotencyKey: randomUUID(),
      },
    });
    expect(adminBill.statusCode).toBe(201);
    // (100000 + 30000 - 20000) × 18% tax, plus 5000 shipping.
    expect(adminBill.json().invoice).toMatchObject({
      subtotal_paise: 130000,
      discount_paise: 20000,
      tax_paise: 19800,
      total_paise: 134800,
    });
    expect(
      adminBill.json().invoice.items.find((item: { sku: string }) => item.sku !== 'CUSTOM')
        .serial_codes,
    ).toHaveLength(1);
    const sellerInvoices = await app.inject({
      method: 'GET',
      url: '/api/billing/invoices',
      headers: seller.headers,
    });
    expect(sellerInvoices.json().items.map((invoice: { id: string }) => invoice.id)).toContain(
      sellerBill.json().invoice.id,
    );
    // Today's counter bills are open to every seller, whoever made them (owner's rule).
    expect(sellerInvoices.json().items.map((invoice: { id: string }) => invoice.id)).toContain(
      adminBill.json().invoice.id,
    );
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/billing/invoices/${adminBill.json().invoice.id}`,
          headers: seller.headers,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/billing/invoices/${adminBill.json().invoice.id}/download`,
          headers: seller.headers,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/billing/eligible-orders',
          headers: seller.headers,
        })
      ).statusCode,
    ).toBe(403);
    const sku = (
      await pool.query<{ sku: string }>('SELECT sku FROM catalogue_products WHERE id=$1', [
        productId,
      ])
    ).rows[0].sku;
    const lookup = await app.inject({
      method: 'GET',
      url: `/api/billing/products?q=${encodeURIComponent(sku)}`,
      headers: seller.headers,
    });
    expect(lookup.json().items[0]).toMatchObject({
      id: productId,
      sku,
      barcode: sku,
      pricePaise: 100000,
      available: 3,
    });
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/admin/products/${productId}/stock`,
          headers: seller.headers,
          payload: { delta: 1, reason: 'Not allowed', idempotencyKey: randomUUID() },
        })
      ).statusCode,
    ).toBe(403);
    for (const url of ['/api/admin/vouchers', '/api/admin/refunds'])
      expect((await app.inject({ method: 'GET', url, headers: seller.headers })).statusCode).toBe(
        403,
      );
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/admin/users/assign-role',
          headers: seller.headers,
          payload: { email: 'nobody@example.com', role: 'admin' },
        })
      ).statusCode,
    ).toBe(403);
    const dashboard = await app.inject({
      method: 'GET',
      url: '/api/admin/dashboard',
      headers: admin.headers,
    });
    expect(dashboard.json().offlineBillsToday).toBeGreaterThanOrEqual(2);
    expect(dashboard.json().offlineRevenueTodayPaise).toBeGreaterThanOrEqual(257800);
    const stock = await pool.query('SELECT available FROM catalogue_products WHERE id=$1', [
      productId,
    ]);
    expect(stock.rows[0].available).toBe(3);
  });

  it('shows a customer the invoice for their own order only', async () => {
    const customer = await account('customer');
    const other = await account('customer');
    const admin = await account('super_admin');
    const orderId = await paidOrder(customer.id, await publishedProduct({}));
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/orders/${orderId}/invoice`,
          headers: customer.headers,
        })
      ).statusCode,
    ).toBe(404);
    const issued = await app.inject({
      method: 'POST',
      url: '/api/billing/invoices',
      headers: admin.headers,
      payload: { channel: 'online', orderId, idempotencyKey: randomUUID() },
    });
    expect(issued.statusCode).toBe(201);
    const mine = await app.inject({
      method: 'GET',
      url: `/api/orders/${orderId}/invoice`,
      headers: customer.headers,
    });
    expect(mine.json().invoice.invoice_number).toBe(issued.json().invoice.invoice_number);
    expect(mine.json().invoice.customer_address).toContain('Pune');
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/orders/${orderId}/invoice`,
          headers: other.headers,
        })
      ).statusCode,
    ).toBe(404);
    const detail = await app.inject({
      method: 'GET',
      url: `/api/orders/${orderId}`,
      headers: customer.headers,
    });
    expect(detail.json().order.invoice.invoiceNumber).toBe(issued.json().invoice.invoice_number);
  });

  it('completes the persistent commerce lifecycle from browse through delivery', async () => {
    const customer = await account('customer');
    const owner = await account('super_admin');
    const productId = await publishedProduct({ price: 25000, available: 2 });
    const local = await createApp(pool, { ...config, paymentTestMode: true });
    try {
      const shipping = await local.inject({
        method: 'POST',
        url: '/api/admin/shipping-policies',
        headers: owner.headers,
        payload: {
          mode: 'postcode',
          basePaise: 9900,
          freeAbovePaise: 100000,
          postcodeRates: [{ prefix: '560', amountPaise: 4900, name: 'Bengaluru zone' }],
        },
      });
      expect(shipping.statusCode).toBe(201);
      await local.inject({
        method: 'POST',
        url: `/api/admin/shipping-policies/${shipping.json().policy.id}/activate`,
        headers: owner.headers,
      });
      const loyalty = await local.inject({
        method: 'POST',
        url: '/api/admin/loyalty-policies',
        headers: owner.headers,
        payload: {
          earnPointsPer100Rupees: 2,
          redeemPaisePerPoint: 100,
          minimumRedeemPoints: 1,
          maximumRedeemPoints: 100,
        },
      });
      await local.inject({
        method: 'POST',
        url: `/api/admin/loyalty-policies/${loyalty.json().policy.id}/activate`,
        headers: owner.headers,
      });
      const voucherCode = `FLOW-${randomUUID().slice(0, 8).toUpperCase()}`;
      await local.inject({
        method: 'POST',
        url: '/api/admin/vouchers',
        headers: owner.headers,
        payload: {
          code: voucherCode,
          kind: 'fixed',
          value: 1000,
          useScope: 'once_per_customer',
          expiresAt: new Date(Date.now() + 86400000).toISOString(),
        },
      });
      await pool.query('UPDATE billing_settings SET active=false WHERE active');
      const settings = await local.inject({
        method: 'POST',
        url: '/api/admin/billing-settings',
        headers: owner.headers,
        payload: { legalName: 'Tiny Kars Test', invoicePrefix: 'TKT', defaultTaxBps: 0 },
      });
      await local.inject({
        method: 'POST',
        url: `/api/admin/billing-settings/${settings.json().settings.id}/activate`,
        headers: owner.headers,
      });

      const browse = await local.inject({
        method: 'GET',
        url: `/api/products?q=${encodeURIComponent('Test Car')}`,
        headers: customer.headers,
      });
      expect(browse.json().items.some((item: { id: string }) => item.id === productId)).toBe(true);
      expect(
        (
          await local.inject({
            method: 'PUT',
            url: '/api/cart',
            headers: customer.headers,
            payload: { items: [{ productId, quantity: 1 }] },
          })
        ).statusCode,
      ).toBe(200);
      const quote = await local.inject({
        method: 'POST',
        url: '/api/checkout/quote',
        headers: customer.headers,
        payload: {
          items: [{ productId, quantity: 1 }],
          postalCode: '560001',
          voucherCode,
        },
      });
      expect(quote.json()).toMatchObject({
        subtotalPaise: 25000,
        shippingPaise: 4900,
        shippingZone: 'Bengaluru zone',
        voucherDiscountPaise: 1000,
        totalPaise: 28900,
      });
      const checkout = await local.inject({
        method: 'POST',
        url: '/api/checkout/orders',
        headers: customer.headers,
        payload: {
          checkoutKey: randomUUID(),
          items: [{ productId, quantity: 1 }],
          voucherCode,
          whatsappOptIn: true,
          address: {
            recipientName: 'Flow Customer',
            phone: '919876543210',
            line1: '1 Test Street',
            city: 'Bengaluru',
            state: 'Karnataka',
            postalCode: '560001',
          },
        },
      });
      expect(checkout.statusCode).toBe(201);
      const orderId = checkout.json().orderId;
      const stored = await pool.query(
        'SELECT status,shipping_paise,shipping_zone,shipping_policy_id FROM commerce_orders WHERE id=$1',
        [orderId],
      );
      expect(stored.rows[0]).toMatchObject({
        status: 'pending_payment',
        shipping_paise: 4900,
        shipping_zone: 'Bengaluru zone',
        shipping_policy_id: shipping.json().policy.id,
      });
      await local.inject({
        method: 'POST',
        url: `/api/test-payments/${orderId}/success`,
        headers: customer.headers,
      });
      expect(
        (
          await pool.query('SELECT kind FROM commerce_notification_outbox WHERE order_id=$1', [
            orderId,
          ])
        ).rows
          .map((row) => row.kind)
          .sort(),
      ).toEqual(['payment_confirmed', 'whatsapp_payment_confirmed']);
      const invoice = await local.inject({
        method: 'POST',
        url: '/api/billing/invoices',
        headers: owner.headers,
        payload: { channel: 'online', orderId, idempotencyKey: randomUUID() },
      });
      expect(invoice.statusCode).toBe(201);
      expect(invoice.json().invoice.invoice_number).toMatch(/^TKT-\d{4}-\d{6}$/);
      const finance = await local.inject({
        method: 'GET',
        url: '/api/finance',
        headers: customer.headers,
      });
      expect(finance.json().loyaltyPoints).toBeGreaterThan(0);
      const history = await local.inject({
        method: 'GET',
        url: '/api/orders',
        headers: customer.headers,
      });
      expect(history.json().items.some((item: { id: string }) => item.id === orderId)).toBe(true);
      for (const status of ['processing', 'shipped', 'out_for_delivery', 'delivered'] as const) {
        const moved = await local.inject({
          method: 'POST',
          url: `/api/admin/orders/${orderId}/status`,
          headers: owner.headers,
          payload: {
            status,
            idempotencyKey: randomUUID(),
            ...(status === 'shipped'
              ? { courier: 'Local test courier', trackingNumber: 'TEST-TRACK-1' }
              : {}),
            ...(status === 'delivered' ? { recipient: 'Flow Customer' } : {}),
          },
        });
        expect(moved.statusCode).toBe(200);
      }
      expect(
        (
          await local.inject({
            method: 'GET',
            url: `/api/orders/${orderId}`,
            headers: customer.headers,
          })
        ).json().order.status,
      ).toBe('delivered');
    } finally {
      await local.close();
    }
  });

  it('freezes and reprints an exact car only as super admin, then restores its availability', async () => {
    const owner = await account('super_admin');
    const manager = await account('admin');
    const seller = await account('seller');
    const productId = await publishedProduct({ available: 2 });
    const unitId = randomUUID();
    const serialCode = `FREEZE-${unitId.slice(0, 12)}`;
    await pool.query('UPDATE catalogue_products SET serial_tracking=true WHERE id=$1', [productId]);
    await pool.query(
      'INSERT INTO inventory_units(id,product_id,serial_code) VALUES($1,$2,$3),($4,$2,$5)',
      [unitId, productId, serialCode, randomUUID(), `${serialCode}-OTHER`],
    );
    const freeze = (headers: typeof owner.headers, frozen: boolean) =>
      app.inject({
        method: 'POST',
        url: `/api/admin/units/${unitId}/freeze`,
        headers,
        payload: { frozen, reason: 'Test frozen car' },
      });
    const state = async () =>
      (
        await app.inject({
          method: 'GET',
          url: `/api/billing/products?q=${encodeURIComponent(serialCode)}`,
          headers: seller.headers,
        })
      ).json().items[0];
    const unit = async () =>
      (
        await app.inject({
          method: 'GET',
          url: `/api/admin/units?q=${encodeURIComponent(serialCode)}`,
          headers: owner.headers,
        })
      )
        .json()
        .units.find((candidate: { id: string }) => candidate.id === unitId);

    expect(await state()).toMatchObject({
      scannedUnitId: unitId,
      scannedUnitState: 'available',
      available: 2,
    });
    expect((await freeze(seller.headers, true)).statusCode).toBe(403);
    expect((await freeze(manager.headers, true)).statusCode).toBe(403);
    expect((await freeze(owner.headers, true)).statusCode).toBe(200);
    expect((await freeze(owner.headers, true)).statusCode).toBe(409);
    expect(await state()).toMatchObject({ scannedUnitState: 'frozen', available: 1 });

    await pool.query('UPDATE billing_settings SET active=false WHERE active');
    await pool.query(
      `INSERT INTO billing_settings(id,legal_name,invoice_prefix,default_tax_bps,active,created_by,activated_at)
       VALUES($1,'Tiny Kars','TKF',0,true,$2,now())`,
      [randomUUID(), owner.id],
    );
    const sale = await app.inject({
      method: 'POST',
      url: '/api/billing/invoices',
      headers: seller.headers,
      payload: {
        channel: 'offline',
        customerName: 'Walk-in customer',
        paymentMethod: 'cash',
        idempotencyKey: randomUUID(),
        items: [{ productId, quantity: 1, serialCodes: [serialCode] }],
      },
    });
    expect(sale.statusCode).toBe(409);
    expect(await state()).toMatchObject({ scannedUnitState: 'frozen', available: 1 });
    expect((await freeze(owner.headers, false)).statusCode).toBe(200);
    expect(await state()).toMatchObject({ scannedUnitState: 'available', available: 2 });

    const reprint = (headers: typeof owner.headers) =>
      app.inject({
        method: 'POST',
        url: `/api/admin/units/${unitId}/reprints`,
        headers,
        payload: { reason: 'Damaged label' },
      });
    expect((await reprint(seller.headers)).statusCode).toBe(403);
    expect((await unit()).reprintCount).toBe(0);
    const recorded = await reprint(owner.headers);
    expect(recorded.statusCode).toBe(201);
    expect(await unit()).toMatchObject({ serialCode, reprintCount: 1, state: 'available' });
    const label = await app.inject({
      method: 'GET',
      url: recorded.json().labelUrl,
      headers: owner.headers,
    });
    expect(label.statusCode).toBe(200);
    expect(label.headers['content-type']).toContain('image/svg+xml');
    expect(label.body).toContain(serialCode);
  });

  it('records vendor purchases without duplicating stock and keeps per-piece cost private', async () => {
    const admin = await account('super_admin');
    const seller = await account('seller');
    const productId = await publishedProduct({ price: 50000, available: 0 });
    const product = (
      await pool.query('SELECT sku FROM catalogue_products WHERE id=$1', [productId])
    ).rows[0];
    await pool.query('UPDATE catalogue_products SET serial_tracking=true WHERE id=$1', [productId]);
    const vendor = 'Vendor ' + randomUUID();
    const receipt = (invoiceReference: string, recordOnly: boolean, purchasePricePaise: number) =>
      app.inject({
        method: 'POST',
        url: '/api/admin/supplier-receipts',
        headers: admin.headers,
        payload: {
          supplier: vendor,
          invoiceReference,
          recordOnly,
          items: [{ sku: product.sku.toUpperCase(), quantity: 2, purchasePricePaise }],
        },
      });
    expect((await receipt('OLD', true, 20000)).statusCode).toBe(201);
    expect((await receipt('NEW', false, 25000)).statusCode).toBe(201);
    expect((await receipt('NEW', false, 25000)).json().alreadyReceived).toBe(true);
    const units = await pool.query(
      'SELECT serial_code,purchase_price_paise FROM inventory_units WHERE product_id=$1',
      [productId],
    );
    expect(units.rows).toHaveLength(2);
    expect(
      units.rows.every(
        (unit) => unit.purchase_price_paise === 25000 && /^\d{6,}$/.test(unit.serial_code),
      ),
    ).toBe(true);
    const history = await app.inject({
      method: 'GET',
      url: '/api/admin/supplier-receipts',
      headers: admin.headers,
    });
    expect(
      history.json().items.filter((item: { supplier: string }) => item.supplier === vendor),
    ).toHaveLength(2);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/admin/supplier-receipts',
          headers: seller.headers,
        })
      ).statusCode,
    ).toBe(403);
    const lookup = await app.inject({
      method: 'GET',
      url: `/api/billing/products?q=${units.rows[0].serial_code}`,
      headers: seller.headers,
    });
    expect(lookup.json().items[0]).not.toHaveProperty('purchasePricePaise');
  });

  it('keeps owner-defined purchase columns and edits one line at a time', async () => {
    const admin = await account('admin');
    const seller = await account('seller');
    const productId = await publishedProduct({ price: 40000, available: 0 });
    await pool.query('UPDATE catalogue_products SET serial_tracking=true WHERE id=$1', [productId]);
    const { sku } = (
      await pool.query('SELECT sku FROM catalogue_products WHERE id=$1', [productId])
    ).rows[0];
    const columns = (payload: object, headers: Record<string, string> = admin.headers) =>
      app.inject({ method: 'PUT', url: '/api/admin/purchase-columns', headers, payload });
    const defined = [
      { id: 'custom-batch', label: 'Batch', type: 'text', visible: true },
      { id: 'custom-shelf', label: 'Shelf', type: 'number', visible: false },
    ];
    expect((await columns({ columns: defined }, seller.headers)).statusCode).toBe(403);
    expect(
      (await columns({ columns: [defined[0], { ...defined[1], label: 'batch' }] })).statusCode,
    ).toBe(400);
    expect((await columns({ columns: defined })).statusCode).toBe(200);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/admin/purchase-columns',
          headers: admin.headers,
        })
      ).json().columns,
    ).toEqual(defined);

    const receive = (customFields: Record<string, string>, invoiceReference = randomUUID()) =>
      app.inject({
        method: 'POST',
        url: '/api/admin/supplier-receipts',
        headers: admin.headers,
        payload: {
          supplier: 'Column Vendor',
          invoiceReference,
          recordOnly: true,
          items: [{ sku: sku.toUpperCase(), quantity: 1, customFields }],
        },
      });
    expect((await receive({ 'custom-unknown': 'x' })).statusCode).toBe(400);
    expect((await receive({ 'custom-batch': 'x'.repeat(501) })).statusCode).toBe(400);
    const created = await receive({ 'custom-batch': ' B-7 ', 'custom-shelf': '' });
    expect(created.statusCode).toBe(201);
    const receiptId = created.json().receiptId;
    const history = await app.inject({
      method: 'GET',
      url: '/api/admin/supplier-receipts',
      headers: admin.headers,
    });
    const line = history.json().items.find((item: { id: string }) => item.id === receiptId)
      .items[0];
    expect(line.custom_fields).toEqual({ 'custom-batch': 'B-7' });

    const edit = (payload: object, headers: Record<string, string> = admin.headers) =>
      app.inject({
        method: 'PATCH',
        url: `/api/admin/supplier-receipts/items/${line.id}`,
        headers,
        payload,
      });
    expect((await edit({ customFields: { 'custom-shelf': '4' } }, seller.headers)).statusCode).toBe(
      403,
    );
    const badCsrf = { ...admin.headers, 'x-csrf-token': 'not-the-token' };
    expect((await edit({ customFields: { 'custom-shelf': '4' } }, badCsrf)).statusCode).toBe(403);
    expect((await edit({ customFields: { 'custom-nope': '4' } })).statusCode).toBe(400);
    const edited = await edit({ customFields: { 'custom-shelf': '4' } });
    expect(edited.statusCode).toBe(200);
    expect(edited.json().customFields).toEqual({ 'custom-batch': 'B-7', 'custom-shelf': '4' });
    expect((await edit({ customFields: { 'custom-batch': '' } })).json().customFields).toEqual({
      'custom-shelf': '4',
    });
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/admin/supplier-receipts/items/${randomUUID()}`,
          headers: admin.headers,
          payload: { customFields: {} },
        })
      ).statusCode,
    ).toBe(404);

    // Deleting a column removes its stored values.
    expect((await columns({ columns: [defined[0]] })).statusCode).toBe(200);
    const stored = await pool.query(
      'SELECT custom_fields FROM catalogue_supplier_receipt_items WHERE id=$1',
      [line.id],
    );
    expect(stored.rows[0].custom_fields).toEqual({});
  });

  it('edits saved purchases in place with stale-edit protection', async () => {
    const owner = await account('super_admin');
    const admin = await account('admin');
    const seller = await account('seller');
    const productId = await publishedProduct({ price: 40000, available: 0 });
    await pool.query('UPDATE catalogue_products SET serial_tracking=true WHERE id=$1', [productId]);
    const { sku } = (
      await pool.query('SELECT sku FROM catalogue_products WHERE id=$1', [productId])
    ).rows[0];
    const vendor = 'Edit Vendor ' + randomUUID();
    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/supplier-receipts',
      headers: owner.headers,
      payload: {
        supplier: vendor,
        invoiceReference: 'E-1',
        purchaseDate: '2026-12-01',
        items: [{ sku: sku.toUpperCase(), quantity: 2, purchasePricePaise: 1000 }],
      },
    });
    expect(created.statusCode).toBe(201);
    const receiptId = created.json().receiptId;
    const { id: lineId } = (
      await pool.query('SELECT id FROM catalogue_supplier_receipt_items WHERE receipt_id=$1', [
        receiptId,
      ])
    ).rows[0];
    const units = await pool.query(
      'SELECT id FROM inventory_units WHERE receipt_item_id=$1 ORDER BY id',
      [lineId],
    );
    await pool.query("UPDATE inventory_units SET state='sold' WHERE id=$1", [units.rows[0].id]);
    const bulk = (payload: object, headers: Record<string, string> = owner.headers) =>
      app.inject({ method: 'PATCH', url: '/api/admin/supplier-receipts', headers, payload });
    const edit = {
      purchases: [
        {
          id: receiptId,
          supplier: 'Renamed Vendor ' + vendor,
          invoiceReference: '',
          purchaseDate: '2026-11-30',
          name: 'Corrected purchase',
          previous: { supplier: vendor, invoiceReference: 'E-1' },
        },
      ],
      lines: [
        {
          id: lineId,
          purchasePricePaise: 1500,
          stickerPricePaise: null,
          previous: { purchasePricePaise: 1000 },
        },
      ],
    };
    // Only a super admin may bulk-edit the history; other roles are refused.
    expect((await bulk(edit, admin.headers)).statusCode).toBe(403);
    expect((await bulk(edit, seller.headers)).statusCode).toBe(403);
    const saved = await bulk(edit);
    expect(saved.statusCode).toBe(200);
    expect(saved.json().lines[0]).toMatchObject({
      purchase_price_paise: 1500,
      sticker_price_paise: null,
      unitsUpdated: 1,
    });
    expect(saved.json().purchases[0]).toMatchObject({
      name: 'Corrected purchase',
      purchase_date: '2026-11-30',
      invoice_reference: null,
    });
    // Unsold pieces follow the corrected cost; the sold piece keeps the cost on its bill.
    const costs = await pool.query(
      'SELECT id,purchase_price_paise FROM inventory_units WHERE receipt_item_id=$1',
      [lineId],
    );
    expect(Object.fromEntries(costs.rows.map((row) => [row.id, row.purchase_price_paise]))).toEqual(
      { [units.rows[0].id]: 1000, [units.rows[1].id]: 1500 },
    );
    // A stale previous value refuses the whole save, including the purchase name change.
    const stale = await bulk({
      purchases: [{ id: receiptId, name: 'Should not stick' }],
      lines: [{ id: lineId, purchasePricePaise: 1700, previous: { purchasePricePaise: 1000 } }],
    });
    expect(stale.statusCode).toBe(409);
    expect(
      (await pool.query('SELECT name FROM catalogue_supplier_receipts WHERE id=$1', [receiptId]))
        .rows[0].name,
    ).toBe('Corrected purchase');
    // Managers can still edit one purchase or one line at a time.
    const one = await app.inject({
      method: 'PATCH',
      url: `/api/admin/supplier-receipts/items/${lineId}`,
      headers: admin.headers,
      payload: { sellingPricePaise: 45000, previous: { sellingPricePaise: 40000 } },
    });
    expect(one.statusCode).toBe(200);
    expect(one.json()).toMatchObject({ selling_price_paise: 45000, unitsUpdated: 0 });
    const header = (payload: object, headers: Record<string, string> = admin.headers) =>
      app.inject({
        method: 'PATCH',
        url: `/api/admin/supplier-receipts/${receiptId}`,
        headers,
        payload,
      });
    expect((await header({ supplier: 'x' }, seller.headers)).statusCode).toBe(403);
    expect((await header({ purchaseDate: 'not a date' })).statusCode).toBe(400);
    expect((await header({ purchaseDate: '' })).json().purchase_date).toMatch(/^\d{4}-/);
    // Two purchases cannot share a vendor and invoice number.
    const other = await app.inject({
      method: 'POST',
      url: '/api/admin/supplier-receipts',
      headers: owner.headers,
      payload: {
        supplier: 'Clash Vendor',
        invoiceReference: 'C-1',
        recordOnly: true,
        items: [{ sku: sku.toUpperCase() }],
      },
    });
    expect(other.statusCode).toBe(201);
    expect((await header({ supplier: 'Clash Vendor', invoiceReference: 'C-1' })).statusCode).toBe(
      409,
    );
  });

  it('saves purchases with only what is known and names them', async () => {
    const admin = await account('admin');
    const seller = await account('seller');
    const post = (payload: object) =>
      app.inject({
        method: 'POST',
        url: '/api/admin/supplier-receipts',
        headers: admin.headers,
        payload,
      });
    const modelName = `Mystery car ${randomUUID()}`;
    // No supplier, invoice, cost, brand, series or prices: the line is still received.
    const bare = await post({ items: [{ name: modelName, quantity: 1 }] });
    expect(bare.statusCode).toBe(201);
    expect(bare.json()).toMatchObject({ alreadyReceived: false, units: 1 });
    const draft = (
      await pool.query(
        `SELECT brand,series,price_paise,mrp_paise,published_at,requires_review,available
         FROM catalogue_products WHERE name=$1`,
        [modelName],
      )
    ).rows[0];
    expect(draft).toMatchObject({
      brand: 'Unknown',
      series: 'Unknown',
      price_paise: 0,
      mrp_paise: 0,
      published_at: null,
      requires_review: true,
      available: 1,
    });
    // Without an invoice number, two saves are two purchases rather than a duplicate.
    expect((await post({ items: [{ name: modelName + ' B', quantity: 1 }] })).json()).toMatchObject(
      { alreadyReceived: false },
    );
    // Receiving stock needs a quantity; recording history does not.
    expect((await post({ items: [{ name: 'No quantity' }] })).statusCode).toBe(400);
    const untracked = await publishedProduct({ price: 30000, available: 0 });
    const { sku } = (
      await pool.query('SELECT sku FROM catalogue_products WHERE id=$1', [untracked])
    ).rows[0];
    const recorded = await post({
      recordOnly: true,
      name: '  December restock  ',
      supplier: '',
      invoiceReference: '',
      items: [{ sku: sku.toUpperCase() }],
    });
    expect(recorded.statusCode).toBe(201);
    // Sticker below selling is the one price rule the catalogue enforces.
    expect(
      (await post({ items: [{ name: 'Cheap', quantity: 1, pricePaise: 5000, mrpPaise: 4000 }] }))
        .statusCode,
    ).toBe(400);
    const stickered = await post({
      items: [{ name: modelName + ' S', quantity: 1, pricePaise: 5000, mrpPaise: 6000 }],
    });
    expect(stickered.statusCode).toBe(201);
    expect(
      (
        await pool.query('SELECT mrp_paise,requires_review FROM catalogue_products WHERE name=$1', [
          modelName + ' S',
        ])
      ).rows[0],
    ).toEqual({ mrp_paise: 6000, requires_review: true });

    const history = async () =>
      (
        await app.inject({
          method: 'GET',
          url: '/api/admin/supplier-receipts',
          headers: admin.headers,
        })
      )
        .json()
        .items.find((item: { id: string }) => item.id === recorded.json().receiptId);
    expect(await history()).toMatchObject({
      name: 'December restock',
      supplier: null,
      invoice_reference: null,
      items: [{ quantity: null }],
    });
    const rename = (name: string, headers: Record<string, string> = admin.headers) =>
      app.inject({
        method: 'PATCH',
        url: `/api/admin/supplier-receipts/${recorded.json().receiptId}`,
        headers,
        payload: { name },
      });
    expect((await rename('Seller rename', seller.headers)).statusCode).toBe(403);
    expect((await rename('Year-end stock')).json()).toMatchObject({ name: 'Year-end stock' });
    expect((await history()).name).toBe('Year-end stock');
    expect((await rename('   ')).json().name).toBeNull();
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/admin/supplier-receipts/${randomUUID()}`,
          headers: admin.headers,
          payload: { name: 'x' },
        })
      ).statusCode,
    ).toBe(404);
  });

  it('lets a model be saved with almost nothing filled in, and keeps it off the shop until it is ready', async () => {
    const owner = await account('super_admin');
    const call = (method: 'POST' | 'PATCH', url: string, payload: Record<string, unknown> = {}) =>
      app.inject({ method, url, headers: owner.headers, payload });
    // Nothing is required: a blank name, brand, series and prices are all fine.
    const created = await call('POST', '/api/admin/products');
    expect(created.statusCode, created.body).toBe(201);
    const product = created.json().product;
    expect(product).toMatchObject({
      name: 'Untitled model',
      brand: 'Unknown',
      series: 'General',
      pricePaise: 0,
      mrpPaise: 0,
    });
    const id = product.id as string;
    // It cannot go live unnamed, unpriced or without photos.
    const publish = async () => (await call('POST', `/api/admin/products/${id}/publish`)).json();
    expect((await publish()).error.code).toBe('REVIEW_REQUIRED');
    // A name and a selling price are enough; a sticker price of 0 means "not set".
    expect(
      (await call('PATCH', `/api/admin/products/${id}`, { name: 'Named car' })).statusCode,
    ).toBe(200);
    expect((await publish()).error.code).toBe('PRICE_REQUIRED');
    expect(
      (await call('PATCH', `/api/admin/products/${id}`, { pricePaise: 25000 })).statusCode,
    ).toBe(200);
    expect((await publish()).error.code).toBe('IMAGES_INCOMPLETE');
    // A sticker price that is set must still cover the selling price.
    const low = await call('PATCH', `/api/admin/products/${id}`, { mrpPaise: 100 });
    expect(low.statusCode).toBe(400);
    expect(low.json().error.code).toBe('INVALID_PRICE');
    expect((await call('PATCH', `/api/admin/products/${id}`, { mrpPaise: 30000 })).statusCode).toBe(
      200,
    );
    // A blank brand falls back to "Unknown" instead of failing.
    const blank = await call('PATCH', `/api/admin/products/${id}`, { brand: '', series: '' });
    expect(blank.statusCode, blank.body).toBe(200);
    expect(blank.json().product.brand).toBe('Unknown');
    // A CSV row with only a name previews cleanly.
    const csv = await call('POST', '/api/admin/imports', {
      csv: 'name,brand,series,price,mrp\nCSV only name,,,,\n',
    });
    expect(csv.statusCode, csv.body).toBe(201);
    expect(csv.json().preview[0]).toMatchObject({
      brand: 'Unknown',
      series: 'General',
      pricePaise: 0,
    });
    expect(csv.json().preview[0].errors).toEqual([]);
  });

  it('lets the super admin add, fill and delete their own inventory columns', async () => {
    const owner = await account('super_admin');
    const manager = await account('admin');
    const productId = await publishedProduct({ available: 1 });
    await pool.query('UPDATE catalogue_products SET serial_tracking=true WHERE id=$1', [productId]);
    const unitId = randomUUID();
    await pool.query('INSERT INTO inventory_units(id,product_id,serial_code) VALUES($1,$2,$3)', [
      unitId,
      productId,
      `COL-${unitId.slice(0, 12)}`,
    ]);
    const call = (
      method: 'GET' | 'PUT' | 'PATCH',
      url: string,
      payload?: Record<string, unknown>,
      headers = owner.headers,
    ) => app.inject({ method, url, headers, payload });
    const shelf = { id: 'custom-shelf-1', label: 'Shelf', type: 'text', visible: true };
    const builtin = ['stockType', 'stockSource', 'cost'].map((id) => ({
      id,
      label: id,
      type: 'text',
      visible: true,
    }));
    // Only the super admin may change the layout; admins can read it.
    expect(
      (await call('PUT', '/api/admin/inventory-columns', { columns: [shelf] }, manager.headers))
        .statusCode,
    ).toBe(403);
    expect(
      (await call('GET', '/api/admin/inventory-columns', undefined, manager.headers)).statusCode,
    ).toBe(200);
    const saved = await call('PUT', '/api/admin/inventory-columns', {
      columns: [...builtin, shelf],
    });
    expect(saved.statusCode, saved.body).toBe(200);
    // A duplicate name or an unknown built-in id is refused.
    expect(
      (
        await call('PUT', '/api/admin/inventory-columns', {
          columns: [...builtin, shelf, { ...shelf, id: 'custom-two', label: 'shelf' }],
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (await call('PUT', '/api/admin/inventory-columns', { columns: [{ ...shelf, id: 'bogus' }] }))
        .statusCode,
    ).toBe(400);
    // Values: set, read back with the pieces list, clear with a blank, reject unknown columns.
    const patch = (customFields: Record<string, string>, headers = owner.headers) =>
      call('PATCH', `/api/admin/units/${unitId}/custom-fields`, { customFields }, headers);
    expect((await patch({ 'custom-shelf-1': 'A3' })).statusCode).toBe(200);
    expect((await patch({ 'custom-shelf-1': 'A3' }, manager.headers)).statusCode).toBe(403);
    expect((await patch({ 'custom-nope': 'x' })).statusCode).toBe(400);
    const listed = await call(
      'GET',
      `/api/admin/units?q=${encodeURIComponent(`COL-${unitId.slice(0, 12)}`)}`,
    );
    expect(listed.json().units[0].customFields).toEqual({ 'custom-shelf-1': 'A3' });
    expect((await patch({ 'custom-shelf-1': '  ' })).statusCode).toBe(200);
    expect((await patch({ 'custom-shelf-1': 'B1' })).statusCode).toBe(200);
    // Deleting the column deletes its values everywhere.
    expect(
      (await call('PUT', '/api/admin/inventory-columns', { columns: builtin })).statusCode,
    ).toBe(200);
    const after = await pool.query('SELECT custom_fields FROM inventory_units WHERE id=$1', [
      unitId,
    ]);
    expect(after.rows[0].custom_fields).toEqual({});
  });

  it('deletes a never-published empty draft but keeps models that have stock, pieces or are live', async () => {
    const owner = await account('super_admin');
    const manager = await account('admin');
    const remove = (id: string, headers = owner.headers) =>
      app.inject({ method: 'DELETE', url: `/api/admin/products/${id}`, headers });
    const draft = (
      await app.inject({
        method: 'POST',
        url: '/api/admin/products',
        headers: owner.headers,
        payload: {},
      })
    ).json().product.id as string;
    expect((await remove(draft, manager.headers)).statusCode).toBe(403);
    expect((await remove(draft)).statusCode).toBe(200);
    expect((await remove(draft)).statusCode).toBe(404);
    const live = await publishedProduct({ available: 0 });
    const published = await remove(live);
    expect(published.statusCode).toBe(409);
    expect(published.json().error.code).toBe('PRODUCT_PUBLISHED');
    const withPiece = (
      await app.inject({
        method: 'POST',
        url: '/api/admin/products',
        headers: owner.headers,
        payload: { name: 'Has piece' },
      })
    ).json().product.id as string;
    await pool.query('INSERT INTO inventory_units(id,product_id,serial_code) VALUES($1,$2,$3)', [
      randomUUID(),
      withPiece,
      `DEL-${withPiece.slice(0, 12)}`,
    ]);
    const kept = await remove(withPiece);
    expect(kept.statusCode).toBe(409);
    expect(kept.json().error.code).toBe('PRODUCT_HAS_HISTORY');
  });

  it('lets the super admin edit collectors and add their own customer columns', async () => {
    const owner = await account('super_admin');
    const manager = await account('admin');
    const shopper = await account('customer');
    const call = (
      method: 'GET' | 'PUT' | 'PATCH',
      url: string,
      payload?: Record<string, unknown>,
      headers = owner.headers,
    ) => app.inject({ method, url, headers, payload });
    const builtin = ['email', 'phone', 'city', 'joined', 'orders', 'lifetime'].map((id) => ({
      id,
      label: id,
      type: 'text',
      visible: true,
    }));
    const insta = { id: 'custom-insta', label: 'Instagram', type: 'text', visible: true };
    expect(
      (await call('PUT', '/api/admin/customer-columns', { columns: [insta] }, manager.headers))
        .statusCode,
    ).toBe(403);
    expect(
      (await call('GET', '/api/admin/customer-columns', undefined, manager.headers)).statusCode,
    ).toBe(200);
    expect(
      (await call('PUT', '/api/admin/customer-columns', { columns: [...builtin, insta] }))
        .statusCode,
    ).toBe(200);
    expect(
      (
        await call('PUT', '/api/admin/customer-columns', {
          columns: [...builtin, insta, { ...insta, id: 'custom-two', label: 'INSTAGRAM' }],
        })
      ).statusCode,
    ).toBe(400);
    const patch = (payload: Record<string, unknown>, headers = owner.headers) =>
      call('PATCH', `/api/admin/customers/${shopper.id}`, payload, headers);
    // Only the super admin may change a collector.
    expect((await patch({ name: 'Nope' }, manager.headers)).statusCode).toBe(403);
    expect((await patch({ name: 'Renamed Collector', phone: '+919876543210' })).statusCode).toBe(
      200,
    );
    expect((await patch({ phone: '12ab' })).statusCode).toBe(400);
    expect((await patch({ name: '   ' })).statusCode).toBe(400);
    expect((await patch({ customFields: { 'custom-unknown': 'x' } })).statusCode).toBe(400);
    expect((await patch({ customFields: { 'custom-insta': '@them' } })).statusCode).toBe(200);
    const listed = await call('GET', '/api/admin/customers?q=Renamed');
    const found = listed.json().items.find((c: { id: string }) => c.id === shopper.id);
    expect(found).toMatchObject({
      name: 'Renamed Collector',
      phone: '+919876543210',
      customFields: { 'custom-insta': '@them' },
    });
    // A blank clears the value; deleting the column removes every collector's value.
    expect((await patch({ phone: '' })).statusCode).toBe(200);
    expect((await patch({ customFields: { 'custom-insta': '@again' } })).statusCode).toBe(200);
    expect(
      (await call('PUT', '/api/admin/customer-columns', { columns: builtin })).statusCode,
    ).toBe(200);
    const left = await pool.query('SELECT phone,custom_fields FROM identity_users WHERE id=$1', [
      shopper.id,
    ]);
    expect(left.rows[0]).toEqual({ phone: '', custom_fields: {} });
    // Staff and seller accounts are not collectors.
    const seller = await account('seller');
    expect(
      (await call('PATCH', `/api/admin/customers/${seller.id}`, { name: 'x' })).statusCode,
    ).toBe(404);
  });

  it('finds a product by any one of its barcodes', async () => {
    const owner = await account('super_admin');
    const productId = await publishedProduct({ available: 2 });
    await pool.query('UPDATE catalogue_products SET serial_tracking=true WHERE id=$1', [productId]);
    const [first, second] = [
      `FIND-${randomUUID().slice(0, 10)}`,
      `FIND-${randomUUID().slice(0, 10)}`,
    ];
    await pool.query(
      'INSERT INTO inventory_units(id,product_id,serial_code) VALUES($1,$2,$3),($4,$2,$5)',
      [randomUUID(), productId, first, randomUUID(), second],
    );
    const search = async (q: string) =>
      (
        await app.inject({
          method: 'GET',
          url: `/api/admin/products?q=${encodeURIComponent(q)}`,
          headers: owner.headers,
        })
      ).json().items as { id: string; barcodes: string[] }[];
    for (const code of [first, second]) {
      const found = await search(code);
      expect(found.map((item) => item.id)).toEqual([productId]);
      expect(found[0].barcodes).toEqual(expect.arrayContaining([first, second]));
    }
    expect(await search(`${first}-nope`)).toEqual([]);
  });

  it('edits only the fields sent for one piece, including an unknown cost, and protects sold pieces', async () => {
    const owner = await account('super_admin');
    const manager = await account('admin');
    const productId = await publishedProduct({ available: 2 });
    await pool.query('UPDATE catalogue_products SET serial_tracking=true WHERE id=$1', [productId]);
    const unitId = randomUUID(),
      soldId = randomUUID();
    await pool.query(
      "INSERT INTO inventory_units(id,product_id,serial_code,state,purchase_price_paise) VALUES($1,$2,$3,'available',NULL),($4,$2,$5,'sold',2500)",
      [unitId, productId, `EDIT-${unitId.slice(0, 12)}`, soldId, `SOLD-${soldId.slice(0, 12)}`],
    );
    const patch = (id: string, payload: Record<string, unknown>, headers = owner.headers) =>
      app.inject({ method: 'PATCH', url: `/api/admin/units/${id}/details`, headers, payload });
    const row = async (id: string) =>
      (
        await pool.query(
          'SELECT stock_type,stock_source,purchase_price_paise,rack FROM inventory_units WHERE id=$1',
          [id],
        )
      ).rows[0];
    // An unknown cost (null) is a valid "previous" value, and untouched fields stay as they were.
    const first = await patch(unitId, {
      purchasePricePaise: 12345,
      previousPurchasePricePaise: null,
      stockType: 'Custom',
      previousStockType: 'Regular',
    });
    expect(first.statusCode, first.body).toBe(200);
    expect(await row(unitId)).toMatchObject({
      stock_type: 'Custom',
      stock_source: 'Unknown',
      purchase_price_paise: 12345,
      rack: '',
    });
    // A stale previous value is refused, and nothing changes.
    expect(
      (await patch(unitId, { purchasePricePaise: 1, previousPurchasePricePaise: null })).statusCode,
    ).toBe(409);
    expect((await row(unitId)).purchase_price_paise).toBe(12345);
    // Blank cost back to unknown; a field needs its previous value; negative cost is invalid.
    expect(
      (await patch(unitId, { purchasePricePaise: null, previousPurchasePricePaise: 12345 }))
        .statusCode,
    ).toBe(200);
    expect((await row(unitId)).purchase_price_paise).toBeNull();
    expect((await patch(unitId, { purchasePricePaise: 5 })).statusCode).toBe(400);
    expect(
      (await patch(unitId, { purchasePricePaise: -5, previousPurchasePricePaise: null }))
        .statusCode,
    ).toBe(400);
    expect((await patch(unitId, {})).statusCode).toBe(400);
    // The old full-body form still works.
    expect(
      (
        await patch(unitId, {
          rack: 'R1',
          previousRack: '',
          notes: '',
          previousNotes: '',
          conditionNote: '',
          previousCondition: '',
          stockSource: 'Vendor',
          previousSource: 'Unknown',
        })
      ).statusCode,
    ).toBe(200);
    expect((await row(unitId)).rack).toBe('R1');
    // A sold piece keeps its cost, but its other details can still be edited.
    const sold = await patch(soldId, { purchasePricePaise: 9, previousPurchasePricePaise: 2500 });
    expect(sold.statusCode).toBe(409);
    expect(sold.json().error.code).toBe('UNIT_SOLD');
    expect((await row(soldId)).purchase_price_paise).toBe(2500);
    // Only the super admin may edit pieces.
    expect(
      (await patch(unitId, { stockType: 'Regular', previousStockType: 'Custom' }, manager.headers))
        .statusCode,
    ).toBe(403);
  });

  it('opens a pack once and revises an event bill with the exact swapped unit', async () => {
    const admin = await account('super_admin');
    const seller = await account('seller');
    const productId = await publishedProduct({ price: 60000, available: 1 });
    const parent = randomUUID(),
      packCode = 'PACK-' + parent;
    await pool.query('UPDATE catalogue_products SET serial_tracking=true WHERE id=$1', [productId]);
    await pool.query(
      'INSERT INTO inventory_units(id,product_id,serial_code,purchase_price_paise) VALUES($1,$2,$3,30000)',
      [parent, productId, packCode],
    );
    const children = [
      { name: 'Loose A', sellingPricePaise: 50000, purchasePricePaise: 15000 },
      { name: 'Loose B', sellingPricePaise: 50000, purchasePricePaise: 15000 },
    ];
    const entryId = randomUUID();
    const open = () =>
      app.inject({
        method: 'POST',
        url: `/api/admin/units/${parent}/open-pack`,
        headers: admin.headers,
        payload: { entryId, children },
      });
    const opened = await open();
    expect(opened.statusCode, opened.body).toBe(200);
    expect((await open()).json().alreadyOpened).toBe(true);
    const { rows: units } = await pool.query(
      'SELECT id,product_id,serial_code,stock_type FROM inventory_units WHERE parent_unit_id=$1 ORDER BY serial_code',
      [parent],
    );
    expect(units).toHaveLength(2);
    expect(units.every((unit) => unit.stock_type === 'Custom')).toBe(true);
    const eventId = randomUUID();
    await pool.query(
      "INSERT INTO billing_events(id,name,event_date,cash_float_paise,created_by) VALUES($1,'Revision test',(now() AT TIME ZONE 'Asia/Kolkata')::date,0,$2)",
      [eventId, admin.id],
    );
    await pool.query('INSERT INTO billing_event_sellers(event_id,seller_id) VALUES($1,$2)', [
      eventId,
      seller.id,
    ]);
    for (const unit of units) {
      const reserved = await app.inject({
        method: 'POST',
        url: `/api/admin/events/${eventId}/entries`,
        headers: admin.headers,
        payload: {
          kind: 'stock',
          productId: unit.product_id,
          quantity: 1,
          serialCodes: [unit.serial_code],
          entryId: randomUUID(),
        },
      });
      expect(reserved.statusCode, reserved.body).toBe(200);
    }
    await pool.query('UPDATE billing_settings SET active=false WHERE active');
    await pool.query(
      "INSERT INTO billing_settings(id,legal_name,invoice_prefix,default_tax_bps,active,created_by,activated_at) VALUES($1,'Tiny Kars','REV',0,true,$2,now())",
      [randomUUID(), admin.id],
    );
    const sale = await app.inject({
      method: 'POST',
      url: '/api/billing/invoices',
      headers: seller.headers,
      payload: {
        channel: 'offline',
        eventId,
        customerName: 'Test customer',
        paymentMethod: 'cash',
        idempotencyKey: randomUUID(),
        items: [
          { productId: units[0].product_id, quantity: 1, serialCodes: [units[0].serial_code] },
        ],
      },
    });
    expect(sale.statusCode, sale.body).toBe(201);
    const id = sale.json().invoice.id;
    const payload = {
      revisionId: randomUUID(),
      expectedRevision: 0,
      customerName: 'Corrected customer',
      customerPhone: '',
      serialCodes: [units[1].serial_code],
      paymentMethod: 'split',
      paymentBreakdown: { cash: 10000, upi: 40000, card: 0 },
      discountPaise: 0,
      expectedTotalPaise: 50000,
      settledDeltaPaise: 0,
      reason: 'Swapped cars',
    };
    const edit = () =>
      app.inject({
        method: 'POST',
        url: `/api/billing/invoices/${id}/revisions`,
        headers: seller.headers,
        payload,
      });
    const revised = await edit();
    expect(revised.statusCode, revised.body).toBe(200);
    expect((await edit()).statusCode).toBe(200);
    const current = await app.inject({
      method: 'GET',
      url: `/api/billing/invoices/${id}`,
      headers: seller.headers,
    });
    expect(current.json().invoice).toMatchObject({
      revision: 1,
      customer_name: 'Corrected customer',
      payment_method: 'split',
      total_paise: 50000,
    });
    expect(current.json().invoice.items[0].serial_codes).toEqual([units[1].serial_code]);
    const states = await pool.query(
      'SELECT state FROM inventory_units WHERE parent_unit_id=$1 ORDER BY serial_code',
      [parent],
    );
    expect(states.rows.map((row) => row.state)).toEqual(['reserved', 'sold']);
    const ledger = await app.inject({
      method: 'GET',
      url: `/api/admin/events/${eventId}`,
      headers: admin.headers,
    });
    expect(ledger.json()).toMatchObject({ cashSales: 10000, upiSales: 40000 });
    const close = await app.inject({
      method: 'POST',
      url: `/api/admin/events/${eventId}/entries`,
      headers: admin.headers,
      payload: {
        kind: 'close',
        entryId: randomUUID(),
        cashPaise: 10000,
        upiPaise: 40000,
        cardPaise: 0,
        note: '',
        countedStock: { [units[0].product_id]: 1, [units[1].product_id]: 0 },
        returnedSerials: { [units[0].product_id]: [units[0].serial_code] },
        missingSerials: [],
      },
    });
    expect(close.statusCode, close.body).toBe(200);
    const corrected = await app.inject({
      method: 'POST',
      url: `/api/billing/invoices/${id}/revisions`,
      headers: admin.headers,
      payload: {
        ...payload,
        revisionId: randomUUID(),
        expectedRevision: 1,
        serialCodes: [units[0].serial_code],
        paymentBreakdown: { cash: 20000, upi: 30000, card: 0 },
        reason: 'Closed event correction',
      },
    });
    expect(corrected.statusCode, corrected.body).toBe(200);
    const closedReport = await app.inject({
      method: 'GET',
      url: `/api/admin/events/${eventId}`,
      headers: admin.headers,
    });
    expect(closedReport.json()).toMatchObject({
      cashSales: 20000,
      upiSales: 30000,
      event: { closing: { cashDifference: -10000, upiDifference: 10000 } },
    });
  });

  it('atomically edits spreadsheet rows and reconciles an exact shelf count', async () => {
    const owner = await account('super_admin');
    const seller = await account('seller');
    const productId = await publishedProduct({ price: 50000, available: 2 });
    await pool.query('UPDATE catalogue_products SET serial_tracking=true WHERE id=$1', [productId]);
    const codes = ['COUNT-' + randomUUID(), 'COUNT-' + randomUUID()];
    for (const code of codes)
      await pool.query('INSERT INTO inventory_units(id,product_id,serial_code) VALUES($1,$2,$3)', [
        randomUUID(),
        productId,
        code,
      ]);
    const details = await app.inject({
      method: 'GET',
      url: `/api/admin/products/${productId}`,
      headers: owner.headers,
    });
    const product = details.json().product;
    const settings = await app.inject({
      method: 'PUT',
      url: '/api/admin/product-sheet/settings',
      headers: owner.headers,
      payload: {
        columns: [
          {
            id: 'custom-colour',
            label: 'Colour',
            visible: true,
            width: 140,
            pinned: false,
            type: 'dropdown',
            options: ['Red', 'Blue'],
          },
        ],
      },
    });
    expect(settings.statusCode, settings.body).toBe(200);
    const payload = {
      rows: [
        {
          id: productId,
          updatedAt: product.updatedAt,
          values: { sku: 'EDIT-' + randomUUID(), brand: 'Corrected brand', pricePaise: 45000 },
          customFields: { 'custom-colour': 'Red' },
        },
      ],
    };
    const edit = (headers: typeof owner.headers) =>
      app.inject({ method: 'POST', url: '/api/admin/product-sheet/save', headers, payload });
    expect((await edit(seller.headers)).statusCode).toBe(403);
    const edited = await edit(owner.headers);
    expect(edited.statusCode, edited.body).toBe(200);
    expect((await edit(owner.headers)).statusCode).toBe(409);
    const countPayload = {
      expected: 2,
      counted: 1,
      missingSerials: [codes[1]],
      reason: 'One car missing',
      entryId: randomUUID(),
    };
    const count = () =>
      app.inject({
        method: 'POST',
        url: `/api/admin/products/${productId}/count`,
        headers: owner.headers,
        payload: countPayload,
      });
    const counted = await count();
    expect(counted.statusCode, counted.body).toBe(200);
    expect((await count()).statusCode).toBe(200);
    expect(
      (await pool.query('SELECT state FROM inventory_units WHERE serial_code=$1', [codes[0]]))
        .rows[0].state,
    ).toBe('available');
    expect(
      (await pool.query('SELECT state FROM inventory_units WHERE serial_code=$1', [codes[1]]))
        .rows[0].state,
    ).toBe('missing');
    const publicProduct = await app.inject({
      method: 'GET',
      url: `/api/products/${productId}`,
      headers: seller.headers,
    });
    expect(publicProduct.body).not.toContain('custom-colour');
  });

  it('allows only the super admin to change a unique barcode and retires the previous code', async () => {
    const owner = await account('super_admin');
    const seller = await account('seller');
    const productId = await publishedProduct({ price: 50000, available: 2 });
    const id = randomUUID(),
      other = randomUUID();
    const code = 'EDIT-' + id,
      duplicate = 'EDIT-' + other;
    await pool.query(
      'INSERT INTO inventory_units(id,product_id,serial_code) VALUES($1,$2,$3),($4,$2,$5)',
      [id, productId, code, other, duplicate],
    );
    const change = (headers: typeof owner.headers, serialCode: string, previousSerial = code) =>
      app.inject({
        method: 'PATCH',
        url: `/api/admin/units/${id}/serial`,
        headers,
        payload: { serialCode, previousSerial, reason: 'Correct label' },
      });
    // Use compact serials valid under the API.
    expect((await change(seller.headers, '999900')).statusCode).toBe(403);
    const blocked = await change(owner.headers, duplicate.toLowerCase());
    expect(blocked.statusCode, blocked.body).toBe(409);
    expect(blocked.json().error.message).toContain(duplicate.toUpperCase());
    expect((await change(owner.headers, '999900')).statusCode).toBe(200);
    expect((await change(owner.headers, '999901')).statusCode).toBe(409);
    expect((await change(owner.headers, code, '999900')).statusCode).toBe(409);
    const unit = await pool.query(
      'SELECT serial_code,state,product_id FROM inventory_units WHERE id=$1',
      [id],
    );
    expect(unit.rows[0]).toMatchObject({
      serial_code: '999900',
      state: 'available',
      product_id: productId,
    });
    const lookup = await app.inject({
      method: 'GET',
      url: '/api/billing/products?q=999900',
      headers: seller.headers,
    });
    expect(lookup.json().items[0].scannedUnitId).toBe(id);
  });

  it('stores physical dimensions while rejecting negative weight and disabled serial tracking', async () => {
    const owner = await account('super_admin');
    const productId = await publishedProduct({ available: 0 });
    const url = `/api/admin/products/${productId}`;
    const dimensions = { weightGrams: 75, lengthMm: 60, widthMm: 25, heightMm: 30 };
    const update = (payload: Record<string, unknown>) =>
      app.inject({ method: 'PATCH', url, headers: owner.headers, payload });
    expect((await update(dimensions)).statusCode).toBe(200);
    const product = await app.inject({ method: 'GET', url, headers: owner.headers });
    expect(product.json().product).toMatchObject(dimensions);
    expect((await update({ weightGrams: -1 })).statusCode).toBe(400);
    expect((await update({ serialTracking: false })).json().error.code).toBe(
      'UNIT_SERIALS_REQUIRED',
    );
  });

  it('limits percentage vouchers to 50 percent and ₹100 and rejects non-Indian PIN formats', async () => {
    const owner = await account('super_admin');
    const customer = await account('customer');
    const productId = await publishedProduct({ price: 50000, available: 2 });
    await pool.query('UPDATE commerce_shipping_policies SET active=false WHERE active');
    await pool.query(
      `INSERT INTO commerce_shipping_policies(id,mode,base_paise,created_by,active,activated_at)
       VALUES($1,'flat',0,$2,true,now())`,
      [randomUUID(), owner.id],
    );
    const code = `CAP-${randomUUID().slice(0, 8)}`;
    const voucher = {
      code,
      kind: 'percent',
      value: 5000,
      maxDiscountPaise: 10000,
      useScope: 'once_per_customer',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    };
    const create = (payload: typeof voucher) =>
      app.inject({ method: 'POST', url: '/api/admin/vouchers', headers: owner.headers, payload });
    expect((await create({ ...voucher, value: 5001 })).statusCode).toBe(400);
    expect((await create({ ...voucher, maxDiscountPaise: 10001 })).statusCode).toBe(400);
    expect((await create(voucher)).statusCode).toBe(201);
    const quote = (postalCode: string) =>
      app.inject({
        method: 'POST',
        url: '/api/checkout/quote',
        headers: customer.headers,
        payload: { postalCode, items: [{ productId, quantity: 1 }], voucherCode: code },
      });
    const valid = await quote('560001');
    expect(valid.statusCode).toBe(200);
    expect(valid.json().voucherDiscountPaise).toBe(10000);
    expect((await quote('90210')).statusCode).toBe(400);
  });

  it('manages the team sheet: optional fields, disable not delete, custom columns, no self lock-out', async () => {
    const owner = await account('super_admin');
    const admin = await account('admin');
    const person = await account('customer');
    const email = (await pool.query('SELECT email FROM identity_users WHERE id=$1', [person.id]))
      .rows[0].email as string;
    const call = (
      method: 'GET' | 'POST' | 'PATCH' | 'PUT',
      url: string,
      who = owner,
      payload?: object,
    ) => app.inject({ method, url, headers: who.headers, payload });
    // Only the super admin sees or changes the team.
    expect((await call('GET', '/api/admin/team', admin)).statusCode).toBe(403);
    expect((await call('POST', '/api/admin/team', admin, { email })).statusCode).toBe(403);
    // Only an email is needed; role defaults to seller and name/notes stay as they were.
    expect(
      (await call('POST', '/api/admin/team', owner, { email: 'nobody@example.com' })).statusCode,
    ).toBe(404);
    const added = await call('POST', '/api/admin/team', owner, { email });
    expect(added.statusCode).toBe(201);
    expect(added.json()).toMatchObject({ id: person.id, role: 'seller' });
    expect((await call('POST', '/api/admin/team', owner, { email })).statusCode).toBe(409);
    const listed = (await call('GET', '/api/admin/team')).json().items;
    expect(listed.find((m: { id: string }) => m.id === person.id)).toMatchObject({
      role: 'seller',
      notes: '',
      disabled: false,
    });
    // A blank name or note is accepted; a custom column holds its value.
    expect(
      (await call('PATCH', `/api/admin/team/${person.id}`, owner, { name: '', notes: '' }))
        .statusCode,
    ).toBe(200);
    const columnId = `custom-${randomUUID()}`;
    expect(
      (
        await call('PATCH', `/api/admin/team/${person.id}`, owner, {
          customFields: { [columnId]: 'x' },
        })
      ).statusCode,
    ).toBe(400);
    const columns = [{ id: columnId, label: 'Shift', type: 'text', visible: true }];
    expect((await call('PUT', '/api/admin/team-columns', owner, { columns })).statusCode).toBe(200);
    expect(
      (
        await call('PUT', '/api/admin/team-columns', owner, {
          columns: [...columns, { ...columns[0], id: 'custom-b' }],
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await call('PATCH', `/api/admin/team/${person.id}`, owner, {
          notes: 'Weekends',
          role: 'staff',
          customFields: { [columnId]: 'Night' },
        })
      ).statusCode,
    ).toBe(200);
    const edited = (await call('GET', '/api/admin/team'))
      .json()
      .items.find((m: { id: string }) => m.id === person.id);
    expect(edited).toMatchObject({
      role: 'staff',
      notes: 'Weekends',
      customFields: { [columnId]: 'Night' },
    });
    // The super admin cannot lock themselves out, and accounts are disabled rather than deleted.
    expect(
      (await call('POST', `/api/admin/team/${owner.id}/status`, owner, { disabled: true }))
        .statusCode,
    ).toBe(409);
    expect(
      (await call('PATCH', `/api/admin/team/${owner.id}`, owner, { role: 'admin' })).statusCode,
    ).toBe(409);
    expect(
      (await call('POST', `/api/admin/team/${person.id}/status`, owner, { disabled: true }))
        .statusCode,
    ).toBe(200);
    const sessions = await pool.query(
      'SELECT 1 FROM identity_sessions WHERE user_id=$1 AND revoked_at IS NULL',
      [person.id],
    );
    expect(sessions.rowCount).toBe(0);
    expect(
      (await pool.query('SELECT disabled_at FROM identity_users WHERE id=$1', [person.id])).rows[0]
        .disabled_at,
    ).not.toBeNull();
    expect(
      (await call('POST', `/api/admin/team/${person.id}/status`, owner, { disabled: false }))
        .statusCode,
    ).toBe(200);
    expect(
      (await call('PATCH', `/api/admin/team/${person.id}`, owner, { role: 'customer' })).statusCode,
    ).toBe(200);
    expect(
      (await call('GET', '/api/admin/team'))
        .json()
        .items.some((m: { id: string }) => m.id === person.id),
    ).toBe(false);
    const audit = await call('GET', `/api/admin/audit-logs?actorId=${owner.id}&limit=100`);
    expect(audit.json().items.map((e: { action: string }) => e.action)).toEqual(
      expect.arrayContaining([
        'team.disabled',
        'team.enabled',
        'team.updated',
        'team.columns_saved',
      ]),
    );
    // A series prefix is registered once and is permanent.
    const brand = `Brand ${randomUUID().slice(0, 6)}`;
    const code = await call('POST', '/api/admin/series-codes', owner, {
      brand,
      series: 'Mainline',
    });
    expect(code.statusCode).toBe(201);
    expect(code.json().prefix).toMatch(/^\d{6}$/);
    const again = await call('POST', '/api/admin/series-codes', owner, {
      brand: brand.toUpperCase(),
      series: 'mainline',
    });
    expect(again.json()).toMatchObject({ created: false, prefix: code.json().prefix });
    expect(
      (await call('POST', '/api/admin/series-codes', admin, { brand, series: 'X' })).statusCode,
    ).toBe(403);
    expect(
      (await call('POST', '/api/admin/series-codes', owner, { brand: ' ', series: 'X' }))
        .statusCode,
    ).toBe(400);
  });

  it('filters the audit trail by date and offers filter options, and retries failed Tally bills for managers only', async () => {
    const admin = await account('admin');
    const seller = await account('seller');
    const get = (url: string, who = admin) =>
      app.inject({ method: 'GET', url, headers: who.headers });
    await pool.query(
      `INSERT INTO identity_audit_log(id,actor_id,action,request_id,created_at,metadata)
       VALUES($1,$2,'test.dated',$3,'2020-03-04T10:00:00+05:30',$4)`,
      [
        randomUUID(),
        admin.id,
        `req-${randomUUID()}`,
        JSON.stringify({ before: { a: 1 }, after: { a: 2 } }),
      ],
    );
    const inRange = await get(
      '/api/admin/audit-logs?action=test.dated&from=2020-03-04&to=2020-03-04',
    );
    expect(inRange.json().total).toBe(1);
    expect(inRange.json().items[0].metadata).toEqual({ before: { a: 1 }, after: { a: 2 } });
    expect(
      (await get('/api/admin/audit-logs?action=test.dated&from=2020-03-05')).json().total,
    ).toBe(0);
    expect((await get('/api/admin/audit-logs?action=test.dated&to=2020-03-03')).json().total).toBe(
      0,
    );
    expect((await get('/api/admin/audit-logs?from=not-a-date')).statusCode).toBe(400);
    const options = (await get('/api/admin/audit-logs/filters')).json();
    expect(options.actions).toContain('test.dated');
    expect(options.actors.some((a: { id: string }) => a.id === admin.id)).toBe(true);
    expect((await get('/api/admin/audit-logs/filters', seller)).statusCode).toBe(403);
    // The audit trail stays append-only.
    await expect(
      pool.query("DELETE FROM identity_audit_log WHERE action='test.dated'"),
    ).rejects.toThrow(/append-only/);
    const jobs = await get('/api/admin/tally-jobs');
    expect(jobs.json()).toMatchObject({
      counts: expect.any(Object),
      connectorConfigured: expect.any(Boolean),
    });
    const retry = (who: typeof admin) =>
      app.inject({
        method: 'POST',
        url: '/api/admin/tally-jobs/retry-failed',
        headers: who.headers,
        payload: {},
      });
    expect((await retry(seller)).statusCode).toBe(403);
    expect((await retry(admin)).statusCode).toBe(200);
  });

  it('lists label pieces with filters, keeps label layout fields optional and manages templates', async () => {
    const owner = await account('super_admin');
    const manager = await account('admin');
    const staff = await account('staff');
    const productId = await publishedProduct({ available: 2 });
    const serial = `LBLP-${randomUUID().slice(0, 8)}`.toUpperCase();
    await pool.query('UPDATE catalogue_products SET serial_tracking=true WHERE id=$1', [productId]);
    await pool.query('INSERT INTO inventory_units(id,product_id,serial_code) VALUES($1,$2,$3)', [
      randomUUID(),
      productId,
      serial,
    ]);
    const pieces = (who: typeof owner, query: string) =>
      app.inject({ method: 'GET', url: `/api/admin/label-pieces?${query}`, headers: who.headers });
    expect((await pieces(staff, '')).statusCode).toBe(403);
    const found = await pieces(manager, `q=${serial}&state=all`);
    expect(found.statusCode).toBe(200);
    expect(found.json().items).toHaveLength(1);
    expect(found.json().items[0]).toMatchObject({ serialCode: serial, productId });
    expect((await pieces(manager, `q=${serial}&state=frozen`)).json().items).toHaveLength(0);
    expect(
      (
        await pieces(manager, `q=${serial}&productId=${productId}&from=2000-01-01&to=2999-01-01`)
      ).json().items,
    ).toHaveLength(1);
    expect((await pieces(manager, 'from=not-a-date')).statusCode).toBe(400);
    // Brand and the text lines are optional; only the size is needed.
    const save = (payload: object, who = owner) =>
      app.inject({
        method: 'PUT',
        url: '/api/admin/unit-label-layout',
        headers: who.headers,
        payload,
      });
    expect((await save({ width_mm: 50, height_mm: 25 }, manager)).statusCode).toBe(403);
    expect((await save({ width_mm: 50, height_mm: 25 })).statusCode).toBe(200);
    expect(
      (await save({ brand: '', width_mm: 50, height_mm: 25, templateName: '' })).statusCode,
    ).toBe(200);
    const layout = (
      await app.inject({
        method: 'GET',
        url: '/api/admin/unit-label-layout',
        headers: manager.headers,
      })
    ).json().layout;
    expect(layout).toMatchObject({ brand: '', width_mm: 50 });
    // Templates: add without a name, rename, duplicate, delete; super admin only.
    const call = (
      method: 'POST' | 'PATCH' | 'DELETE',
      url: string,
      who = owner,
      payload?: object,
    ) => app.inject({ method, url, headers: who.headers, payload });
    const body = { layout: { width_mm: 60, height_mm: 30 } };
    expect((await call('POST', '/api/admin/label-templates', manager, body)).statusCode).toBe(403);
    const made = await call('POST', '/api/admin/label-templates', owner, body);
    expect(made.statusCode).toBe(201);
    const id = made.json().id as string;
    expect(
      (await call('PATCH', `/api/admin/label-templates/${id}`, manager, { name: 'x' })).statusCode,
    ).toBe(403);
    expect(
      (await call('PATCH', `/api/admin/label-templates/${id}`, owner, { name: ' 60 mm ' }))
        .statusCode,
    ).toBe(200);
    const list = async () =>
      (
        await app.inject({
          method: 'GET',
          url: '/api/admin/label-templates',
          headers: owner.headers,
        })
      ).json().items as { id: string; name: string }[];
    expect((await list()).find((t) => t.id === id)?.name).toBe('60 mm');
    expect((await call('DELETE', `/api/admin/label-templates/${id}`, owner)).statusCode).toBe(200);
    expect((await call('DELETE', `/api/admin/label-templates/${id}`, owner)).statusCode).toBe(404);
    expect((await list()).some((t) => t.id === id)).toBe(false);
    const audited = await pool.query(
      'SELECT action FROM identity_audit_log WHERE entity_id=$1 ORDER BY created_at',
      [id],
    );
    expect(audited.rows.map((r) => r.action)).toEqual([
      'label.template_created',
      'label.template_renamed',
      'label.template_deleted',
    ]);
    // Barcode corrections and returning a car need no reason.
    const unit = (await pool.query('SELECT id FROM inventory_units WHERE serial_code=$1', [serial]))
      .rows[0].id as string;
    const changed = await app.inject({
      method: 'PATCH',
      url: `/api/admin/units/${unit}/serial`,
      headers: owner.headers,
      payload: { serialCode: `${serial}X`, previousSerial: serial },
    });
    expect(changed.statusCode).toBe(200);
  });

  it('edits, disables and deletes vouchers, with optional dates and sheet columns', async () => {
    const owner = await account('super_admin');
    const admin = await account('admin');
    const call = (
      method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
      path: string,
      who: { headers: Record<string, string> },
      payload?: unknown,
    ) => app.inject({ method, url: `/api/admin/${path}`, headers: who.headers, payload } as never);
    const code = `OPT-${randomUUID().slice(0, 6).toUpperCase()}`;
    // Only a kind and a value are needed: no expiry, no one-use rule, no minimum.
    const made = await call('POST', 'vouchers', owner, { code, kind: 'fixed', value: 2500 });
    expect(made.statusCode).toBe(201);
    const voucher = made.json().voucher;
    expect(voucher).toMatchObject({
      expiresAt: null,
      useScope: 'global_once',
      minimumSubtotalPaise: 0,
    });
    expect((await call('GET', 'vouchers', admin)).statusCode).toBe(200);
    for (const [method, path] of [
      ['POST', 'vouchers'],
      ['PATCH', `vouchers/${voucher.id}`],
      ['DELETE', `vouchers/${voucher.id}`],
    ] as const)
      expect((await call(method, path, admin, { kind: 'fixed', value: 1 })).statusCode).toBe(403);
    const patched = await call('PATCH', `vouchers/${voucher.id}`, owner, {
      value: 3000,
      minimumSubtotalPaise: 10000,
      expiresAt: '2030-01-01T00:00:00.000Z',
    });
    expect(patched.json().voucher).toMatchObject({ value: 3000, minimumSubtotalPaise: 10000 });
    const cleared = await call('PATCH', `vouchers/${voucher.id}`, owner, { expiresAt: null });
    expect(cleared.json().voucher.expiresAt).toBeNull();
    expect(
      (await call('PATCH', `vouchers/${voucher.id}`, owner, { kind: 'percent', value: 6000 }))
        .statusCode,
    ).toBe(400);
    // Custom columns: unknown ones are refused, defined ones are stored and cleared when blank.
    expect(
      (await call('PATCH', `vouchers/${voucher.id}`, owner, { customFields: { 'custom-x': 'a' } }))
        .statusCode,
    ).toBe(400);
    const columns = [{ id: 'custom-x', label: 'Campaign', type: 'text', visible: true }];
    expect((await call('PUT', 'voucher-columns', admin, { columns })).statusCode).toBe(403);
    expect((await call('PUT', 'voucher-columns', owner, { columns })).statusCode).toBe(200);
    expect(
      (
        await call('PUT', 'voucher-columns', owner, {
          columns: [...columns, { ...columns[0], id: 'custom-y' }],
        })
      ).statusCode,
    ).toBe(400);
    expect((await call('GET', 'voucher-columns', admin)).json().columns).toEqual(columns);
    const tagged = await call('PATCH', `vouchers/${voucher.id}`, owner, {
      customFields: { 'custom-x': ' Diwali ' },
    });
    expect(tagged.json().voucher.customFields).toEqual({ 'custom-x': 'Diwali' });
    // A voucher that has been used on an order is kept; an unused one can be deleted.
    const customer = await account('customer');
    const orderId = await paidOrder(customer.id, await publishedProduct({}));
    await pool.query(
      `INSERT INTO commerce_voucher_redemptions(id,voucher_id,customer_id,order_id,discount_paise)
       VALUES($1,$2,$3,$4,100)`,
      [randomUUID(), voucher.id, customer.id, orderId],
    );
    expect((await call('DELETE', `vouchers/${voucher.id}`, owner)).statusCode).toBe(409);
    expect(
      (await call('PATCH', `vouchers/${voucher.id}`, owner, { code: 'RENAMED-1' })).statusCode,
    ).toBe(409);
    expect(
      (await call('PATCH', `vouchers/${voucher.id}`, owner, { active: false })).statusCode,
    ).toBe(200);
    const spare = (await call('POST', 'vouchers', owner, { kind: 'percent', value: 1000 })).json()
      .voucher;
    expect((await call('DELETE', `vouchers/${spare.id}`, owner)).statusCode).toBe(200);
    expect((await call('DELETE', `vouchers/${spare.id}`, owner)).statusCode).toBe(404);
    const audited = await pool.query(
      'SELECT action FROM identity_audit_log WHERE entity_id=$1 ORDER BY created_at',
      [spare.id],
    );
    expect(audited.rows.map((r) => r.action)).toEqual(['voucher.created', 'voucher.deleted']);
  });

  it('edits and deletes shipping rules with an audit trail and optional values', async () => {
    const owner = await account('super_admin');
    const admin = await account('admin');
    const call = (
      method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
      path: string,
      who: { headers: Record<string, string> },
      payload?: unknown,
    ) => app.inject({ method, url: `/api/admin/${path}`, headers: who.headers, payload } as never);
    // Only the way of charging is needed; a postcode rule may start with no zones.
    const made = await call('POST', 'shipping-policies', owner, { mode: 'postcode' });
    expect(made.statusCode).toBe(201);
    const policy = made.json().policy;
    expect(policy).toMatchObject({
      basePaise: 0,
      freeAbovePaise: null,
      postcodeRates: [],
      name: null,
    });
    expect((await call('GET', 'shipping-policies', admin)).statusCode).toBe(200);
    expect(
      (await call('PATCH', `shipping-policies/${policy.id}`, admin, { basePaise: 1 })).statusCode,
    ).toBe(403);
    const edited = await call('PATCH', `shipping-policies/${policy.id}`, owner, {
      name: ' Metro ',
      basePaise: 6900,
      freeAbovePaise: 150000,
      postcodeRates: [{ prefix: '560', amountPaise: 4900, name: 'Bengaluru' }],
    });
    expect(edited.json().policy).toMatchObject({
      name: 'Metro',
      basePaise: 6900,
      freeAbovePaise: 150000,
    });
    expect(
      (
        await call('PATCH', `shipping-policies/${policy.id}`, owner, {
          mode: 'flat',
          postcodeRates: [{ prefix: '1', amountPaise: 1 }],
        })
      ).statusCode,
    ).toBe(400);
    const flat = await call('PATCH', `shipping-policies/${policy.id}`, owner, {
      mode: 'flat',
      freeAbovePaise: null,
    });
    expect(flat.json().policy).toMatchObject({
      mode: 'flat',
      freeAbovePaise: null,
      postcodeRates: [],
    });
    // The live rule cannot be deleted; a draft can.
    expect(
      (await call('POST', `shipping-policies/${policy.id}/activate`, owner, {})).statusCode,
    ).toBe(200);
    expect((await call('DELETE', `shipping-policies/${policy.id}`, owner)).statusCode).toBe(409);
    const draft = (
      await call('POST', 'shipping-policies', owner, { mode: 'flat', basePaise: null })
    ).json().policy;
    expect((await call('DELETE', `shipping-policies/${draft.id}`, owner)).statusCode).toBe(200);
    expect((await call('DELETE', `shipping-policies/${draft.id}`, owner)).statusCode).toBe(404);
    const audited = await pool.query(
      'SELECT action,metadata FROM identity_audit_log WHERE entity_id=$1 ORDER BY created_at',
      [policy.id],
    );
    expect(audited.rows.map((r) => r.action)).toEqual([
      'shipping_policy.created',
      'shipping_policy.updated',
      'shipping_policy.updated',
      'shipping_policy.activated',
    ]);
    expect(audited.rows[1].metadata.before.basePaise).toBe(0);
    expect(audited.rows[1].metadata.after.basePaise).toBe(6900);
    await pool.query('UPDATE commerce_shipping_policies SET active=false WHERE active');
  });

  it('records refunds and adjustments without a reason, audit-logged, and lists balances', async () => {
    const owner = await account('super_admin');
    const admin = await account('admin');
    const seller = await account('seller');
    const customer = await account('customer');
    const orderId = await paidOrder(customer.id, await publishedProduct({}));
    const call = (
      method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
      path: string,
      who: { headers: Record<string, string> },
      payload?: unknown,
    ) => app.inject({ method, url: `/api/admin/${path}`, headers: who.headers, payload } as never);
    // A refund needs an order and an amount; the reason is optional and stored as missing.
    const refund = await call('POST', 'refunds', admin, {
      orderId,
      amountPaise: 12000,
      method: 'store_credit',
      idempotencyKey: randomUUID(),
    });
    expect(refund.statusCode).toBe(201);
    const refundId = refund.json().refund.id;
    const listed = (await call('GET', 'refunds', admin))
      .json()
      .items.find((r: { id: string }) => r.id === refundId);
    expect(listed).toMatchObject({ reason: null, email: expect.any(String) });
    expect(listed.order_number).toMatch(/^TK-/);
    expect((await call('GET', 'refunds', seller)).statusCode).toBe(403);
    // Adjustments stay with the super admin, need no reason, and are audit-logged.
    const adjustment = (reason?: string) => ({
      customerId: customer.id,
      points: 40,
      idempotencyKey: randomUUID(),
      ...(reason === undefined ? {} : { reason }),
    });
    expect((await call('POST', 'loyalty-adjustments', admin, adjustment())).statusCode).toBe(403);
    expect((await call('POST', 'loyalty-adjustments', owner, adjustment())).statusCode).toBe(201);
    expect((await call('POST', 'loyalty-adjustments', owner, adjustment(''))).statusCode).toBe(201);
    expect(
      (
        await call('POST', 'wallet-adjustments', owner, {
          customerId: customer.id,
          amountPaise: -50000,
          idempotencyKey: randomUUID(),
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await call('POST', 'wallet-adjustments', owner, {
          customerId: randomUUID(),
          amountPaise: 100,
          idempotencyKey: randomUUID(),
        })
      ).statusCode,
    ).toBe(404);
    const balances = await call('GET', 'finance-balances', admin);
    expect(balances.statusCode).toBe(200);
    expect(balances.json().items.find((c: { id: string }) => c.id === customer.id)).toMatchObject({
      points: 80,
      walletPaise: 12000,
    });
    const ledger = (await call('GET', 'finance-ledger', admin)).json().items as {
      email: string;
      kind: string;
      reason: string | null;
    }[];
    expect(
      ledger.filter((e) => e.email.startsWith('customer-') && e.kind === 'adjustment'),
    ).toEqual(expect.arrayContaining([expect.objectContaining({ reason: null })]));
    const logged = await pool.query(
      `SELECT action FROM identity_audit_log WHERE entity_id=ANY($1::uuid[]) ORDER BY action`,
      [[refundId, customer.id]],
    );
    expect(logged.rows.map((r) => r.action)).toEqual(
      expect.arrayContaining(['refund.created', 'loyalty.adjusted']),
    );
    // Custom columns on refund rows; amounts and statuses are never editable.
    const columns = [{ id: 'custom-ticket', label: 'Ticket', type: 'text', visible: true }];
    expect((await call('PUT', 'refund-columns', owner, { columns })).statusCode).toBe(200);
    expect(
      (
        await call('PATCH', `refunds/${refundId}`, admin, {
          customFields: { 'custom-ticket': '1' },
        })
      ).statusCode,
    ).toBe(403);
    const noted = await call('PATCH', `refunds/${refundId}`, owner, {
      customFields: { 'custom-ticket': 'T-9' },
    });
    expect(noted.json().customFields).toEqual({ 'custom-ticket': 'T-9' });
    expect((await call('PATCH', `refunds/${refundId}`, owner, { amountPaise: 1 })).statusCode).toBe(
      400,
    );
  });

  it('edits and deletes loyalty rules with audit and optional limits', async () => {
    const owner = await account('super_admin');
    const admin = await account('admin');
    const call = (
      method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
      path: string,
      who: { headers: Record<string, string> },
      payload?: unknown,
    ) => app.inject({ method, url: `/api/admin/${path}`, headers: who.headers, payload } as never);
    // Only the value of one point is needed.
    const made = await call('POST', 'loyalty-policies', owner, { redeemPaisePerPoint: 50 });
    expect(made.statusCode).toBe(201);
    const policy = made.json().policy;
    expect(policy).toMatchObject({
      earnPointsPer100Rupees: 0,
      minimumRedeemPoints: 0,
      maximumRedeemPoints: null,
    });
    expect((await call('GET', 'loyalty-policies', admin)).statusCode).toBe(200);
    expect(
      (await call('PATCH', `loyalty-policies/${policy.id}`, admin, { earnPointsPer100Rupees: 1 }))
        .statusCode,
    ).toBe(403);
    const edited = await call('PATCH', `loyalty-policies/${policy.id}`, owner, {
      name: 'Festive',
      earnPointsPer100Rupees: 5,
      minimumRedeemPoints: 10,
      maximumRedeemPoints: 100,
    });
    expect(edited.json().policy).toMatchObject({
      name: 'Festive',
      earnPointsPer100Rupees: 5,
      maximumRedeemPoints: 100,
    });
    expect(
      (await call('PATCH', `loyalty-policies/${policy.id}`, owner, { maximumRedeemPoints: 5 }))
        .statusCode,
    ).toBe(400);
    const open = await call('PATCH', `loyalty-policies/${policy.id}`, owner, {
      maximumRedeemPoints: null,
    });
    expect(open.json().policy.maximumRedeemPoints).toBeNull();
    expect(
      (await call('POST', `loyalty-policies/${policy.id}/activate`, owner, {})).statusCode,
    ).toBe(200);
    expect((await call('DELETE', `loyalty-policies/${policy.id}`, owner)).statusCode).toBe(409);
    const draft = (
      await call('POST', 'loyalty-policies', owner, { redeemPaisePerPoint: 10 })
    ).json().policy;
    expect((await call('DELETE', `loyalty-policies/${draft.id}`, owner)).statusCode).toBe(200);
    const audited = await pool.query(
      'SELECT action FROM identity_audit_log WHERE entity_id=$1 ORDER BY created_at',
      [policy.id],
    );
    expect(audited.rows.map((r) => r.action)).toEqual([
      'loyalty_policy.created',
      'loyalty_policy.updated',
      'loyalty_policy.updated',
      'loyalty_policy.activated',
    ]);
    await pool.query('UPDATE commerce_loyalty_policies SET active=false WHERE active');
  });

  it('serves Code 128 barcode pictures and lists label pieces oldest first with prices', async () => {
    const owner = await account('super_admin');
    const manager = await account('admin');
    const staff = await account('staff');
    const barcode = (who: typeof owner, text: string) =>
      app.inject({
        method: 'GET',
        url: `/api/admin/barcode.svg?text=${encodeURIComponent(text)}`,
        headers: who.headers,
      });
    expect((await barcode(staff, 'ABC-123')).statusCode).toBe(403);
    expect((await barcode(manager, 'bad code!')).statusCode).toBe(400);
    expect((await barcode(manager, 'x'.repeat(81))).statusCode).toBe(400);
    const svg = await barcode(owner, 'ABC-123');
    expect(svg.statusCode).toBe(200);
    expect(svg.headers['content-type']).toContain('image/svg+xml');
    expect(svg.headers['cache-control']).toContain('max-age');
    expect(svg.body).toContain('<svg');
    const productId = await publishedProduct({ available: 2 });
    const prefix = `LBLO-${randomUUID().slice(0, 6)}`.toUpperCase();
    await pool.query('UPDATE catalogue_products SET serial_tracking=true WHERE id=$1', [productId]);
    for (const [index, age] of ['2 days', '1 day'].entries())
      await pool.query(
        `INSERT INTO inventory_units(id,product_id,serial_code,created_at) VALUES($1,$2,$3,now()-$4::interval)`,
        [randomUUID(), productId, `${prefix}-${index}`, age],
      );
    const list = async (sort: string) =>
      (
        await app.inject({
          method: 'GET',
          url: `/api/admin/label-pieces?productId=${productId}&q=${prefix}&sort=${sort}`,
          headers: manager.headers,
        })
      ).json().items as { serialCode: string; pricePaise: number; mrpPaise: number }[];
    const oldest = await list('oldest');
    expect(oldest.map((p) => p.serialCode)).toEqual([`${prefix}-0`, `${prefix}-1`]);
    expect(typeof oldest[0].pricePaise).toBe('number');
    expect(oldest[0].mrpPaise).toBeGreaterThanOrEqual(oldest[0].pricePaise);
    expect((await list('newest')).map((p) => p.serialCode)).toEqual([`${prefix}-1`, `${prefix}-0`]);
  });

  it('records what was paid on a purchase and lets a super admin correct it', async () => {
    const owner = await account('super_admin');
    const manager = await account('admin');
    const productId = await publishedProduct({ available: 0 });
    const { sku } = (
      await pool.query('SELECT sku FROM catalogue_products WHERE id=$1', [productId])
    ).rows[0];
    const post = (payload: object) =>
      app.inject({
        method: 'POST',
        url: '/api/admin/supplier-receipts',
        headers: manager.headers,
        payload: { recordOnly: true, items: [{ sku: sku.toUpperCase(), quantity: 2 }], ...payload },
      });
    expect((await post({ paymentMode: 'cheque' })).statusCode).toBe(400);
    expect((await post({ paidPaise: -1 })).statusCode).toBe(400);
    expect((await post({ paidPaise: 1.5 })).statusCode).toBe(400);
    // Both are optional; null stays null rather than becoming 0.
    const blank = await post({ paidPaise: null, paymentMode: null });
    expect(blank.statusCode).toBe(201);
    const paid = await post({ paidPaise: 15000, paymentMode: 'upi' });
    expect(paid.statusCode).toBe(201);
    const listed = (
      await app.inject({
        method: 'GET',
        url: '/api/admin/supplier-receipts',
        headers: manager.headers,
      })
    ).json().items as { id: string; paid_paise: number | null; payment_mode: string | null }[];
    expect(listed.find((p) => p.id === blank.json().receiptId)).toMatchObject({
      paid_paise: null,
      payment_mode: null,
    });
    expect(listed.find((p) => p.id === paid.json().receiptId)).toMatchObject({
      paid_paise: 15000,
      payment_mode: 'upi',
    });
    const receiptId = paid.json().receiptId;
    const bulk = (purchase: object) =>
      app.inject({
        method: 'PATCH',
        url: '/api/admin/supplier-receipts',
        headers: owner.headers,
        payload: { purchases: [{ id: receiptId, ...purchase }] },
      });
    // A stale previous value is refused; a fresh one may clear the amount and switch to credit.
    expect((await bulk({ paidPaise: 0, previous: { paidPaise: 99 } })).statusCode).toBe(409);
    const corrected = await bulk({
      paidPaise: null,
      paymentMode: 'credit',
      previous: { paidPaise: 15000, paymentMode: 'upi' },
    });
    expect(corrected.statusCode).toBe(200);
    expect(corrected.json().purchases[0]).toMatchObject({
      paid_paise: null,
      payment_mode: 'credit',
    });
    expect((await bulk({ paymentMode: 'barter' })).statusCode).toBe(400);
  });

  it('saves one barcode label design per printer size for super admins, validated and audited', async () => {
    const owner = await account('super_admin');
    const manager = await account('admin');
    const staff = await account('staff');
    const put = (who: typeof owner, size: string, payload: object) =>
      app.inject({
        method: 'PUT',
        url: `/api/admin/barcode-designs/${size}`,
        headers: who.headers,
        payload,
      });
    const get = (who: typeof owner) =>
      app.inject({ method: 'GET', url: '/api/admin/barcode-designs', headers: who.headers });
    const base = { size: 8, bold: false, align: 'center', rotate: 0 };
    const barcode = { id: 'bc', type: 'barcode', x: 2, y: 4, w: 46, h: 12, ...base };
    const logo = `data:image/png;base64,${Buffer.from('logo').toString('base64')}`;
    const elements = [
      barcode,
      { id: 't1', type: 'text', x: 0, y: 0, w: 4, h: 20, ...base, rotate: 90, text: 'Side' },
      { id: 'l1', type: 'logo', x: 40, y: 17, w: 8, h: 8, ...base, src: logo },
      { id: 'r1', type: 'line', x: 5, y: 17, w: 30, h: 1, ...base, stroke: 0.4 },
      { id: 'b1', type: 'box', x: 0, y: 0, w: 50, h: 25, ...base, stroke: 0.3 },
      { id: 'i1', type: 'price', x: 5, y: 19, w: 30, h: 5, ...base, italic: true },
    ];
    expect((await get(staff)).statusCode).toBe(403);
    expect((await put(manager, 't50x25', { elements })).statusCode).toBe(403);
    expect((await put(owner, 'a5', { elements })).statusCode).toBe(400);
    expect((await put(owner, 't50x25', { elements: elements.slice(1) })).statusCode).toBe(400);
    expect((await put(owner, 't50x25', { elements: [...elements, barcode] })).statusCode).toBe(400);
    expect(
      (await put(owner, 't50x25', { elements: [{ ...barcode, x: 10, w: 45 }] })).statusCode,
    ).toBe(400);
    expect(
      (await put(owner, 't50x25', { elements: [{ ...barcode, type: 'video' }] })).statusCode,
    ).toBe(400);
    expect(
      (await put(owner, 't50x25', { elements: [{ ...barcode, rotate: 45 }] })).statusCode,
    ).toBe(400);
    const thick = { ...elements[3], stroke: 4 };
    expect((await put(owner, 't50x25', { elements: [barcode, thick] })).statusCode).toBe(400);
    const script = { ...elements[2], src: 'data:text/html;base64,PHNjcmlwdD4=' };
    expect((await put(owner, 't50x25', { elements: [barcode, script] })).statusCode).toBe(400);
    const big = { ...elements[2], src: `data:image/png;base64,${'A'.repeat(420000)}` };
    expect((await put(owner, 't50x25', { elements: [barcode, big] })).statusCode).toBe(400);
    const saved = await put(owner, 't50x25', { elements });
    expect(saved.statusCode).toBe(200);
    const designs = (await get(manager)).json().designs;
    expect(designs.t50x25.elements).toEqual(elements);
    expect(designs['a4-65']).toBeUndefined();
    const audited = await pool.query(
      `SELECT metadata FROM identity_audit_log WHERE action='label.design_saved' AND actor_id=$1`,
      [owner.id],
    );
    expect(audited.rows[0].metadata).toMatchObject({ size: 't50x25', elements: 6 });
  });
});
