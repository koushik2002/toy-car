// Catalogue, products, grid, stock sheet and labels (D1)
// Ported from server/integration.test.ts (PostgreSQL) to run against a local D1 database in
// Miniflare. Each file gets a fresh database with every migration applied.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from './app.js';
import { decryptPayload, hashToken } from './identity/security.js';
import { hashPassword } from './identity/passwords.js';
import { pruneIdentity, sendPendingEmails } from './notifications/worker.js';
import type { ServerConfig } from './config.js';
import type { Db } from './db/d1.js';
import { r2BindingStore, type R2BucketLike } from './platform/files.js';
import { createTestDatabase } from './test-support/d1.js';
import { registerRazorpayWebhook } from './commerce/webhook.js';
import { sendOrderConfirmations } from './commerce/notification-worker.js';
import { expirePendingCheckouts } from './commerce/checkout.js';

// D1 serialises writes but requests still interleave, so these run truly at the same time.
const simultaneously = <T>(tasks: (() => Promise<T>)[]): Promise<T[]> =>
  Promise.all(tasks.map((task) => task()));

describe('Catalogue, products, grid, stock sheet and labels (D1)', () => {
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
    app = await createApp(pool, config, { files: r2BindingStore(harness.env.FILES as R2BucketLike) });
  }, 60000);
  afterAll(async () => {
    await app?.close();
    await harness?.dispose();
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
});
