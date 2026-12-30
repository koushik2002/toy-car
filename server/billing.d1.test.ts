// Billing desk, counter bills, split payments and bill edits (D1)
// Ported from server/integration.test.ts (PostgreSQL) to run against a local D1 database in
// Miniflare. Each file gets a fresh database with every migration applied.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from './app.js';
import { hashPassword } from './identity/passwords.js';
import type { ServerConfig } from './config.js';
import type { Db } from './db/d1.js';
import { r2BindingStore, type R2BucketLike } from './platform/files.js';
import { createTestDatabase } from './test-support/d1.js';

// D1 serialises writes but requests still interleave, so these run truly at the same time.
const simultaneously = <T>(tasks: (() => Promise<T>)[]): Promise<T[]> =>
  Promise.all(tasks.map((task) => task()));

describe('Billing desk, counter bills, split payments and bill edits (D1)', () => {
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

  it('lets a seller issue an offline invoice and safely hands it to a Tally connector', async () => {
    const password = 'billing workflow password 123';
    const hash = await hashPassword(password);
    const ownerId = randomUUID();
    const sellerId = randomUUID();
    const customerId = randomUUID();
    const ownerEmail = `billing-owner-${randomUUID()}@example.com`;
    const sellerEmail = `billing-seller-${randomUUID()}@example.com`;
    const customerEmail = `billing-customer-${randomUUID()}@example.com`;
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Billing Owner',$2,$5,'super_admin',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
         ($3,'Billing Seller',$4,$5,'seller',strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
      [ownerId, ownerEmail, sellerId, sellerEmail, hash],
    );
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Billing Customer',$2,$3,'customer',strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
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
    for (const printOptions of [
      { showSku: 'yes' },
      { terms: 'x'.repeat(401) },
      { hideTax: true },
    ]) {
      const invalid = await app.inject({
        method: 'POST',
        url: '/api/admin/billing-settings',
        headers: ownerHeaders,
        payload: { legalName: 'Tiny Kars', invoicePrefix: 'TK', defaultTaxBps: 0, printOptions },
      });
      expect(invalid.statusCode).toBe(400);
    }
    const printOptions = {
      footer: 'Thanks <collector>',
      terms: 'Keep your receipt.',
      showFreeShipping: false,
      showQuantity: true,
    };
    const settings = await app.inject({
      method: 'POST',
      url: '/api/admin/billing-settings',
      headers: ownerHeaders,
      payload: { legalName: 'Tiny Kars', invoicePrefix: 'TK', defaultTaxBps: 1800, printOptions },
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
       VALUES($1,$2,'Invoice Car','Acme','Billing',10000,10000,3,strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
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
    expect(downloaded.body).toContain('Thanks &lt;collector&gt;');
    expect(downloaded.body).toContain('Keep your receipt.');
    expect(downloaded.body).toContain('<span>Tax</span><b>₹36.00</b>');
    expect(downloaded.body).not.toContain('<span>Shipping</span>');
    expect(downloaded.body).toContain('<span>Items</span><b>2</b>');
    expect(issued.json().invoice.settings_snapshot.printOptions).toEqual(printOptions);
    const onlineOrderId = randomUUID();
    await pool.query(
      `INSERT INTO commerce_orders
        (id,customer_id,channel,status,subtotal_paise,shipping_paise,tax_paise,discount_paise,
         total_paise,address_snapshot,paid_at,gateway_payment_id)
       VALUES($1,$2,'online','paid',10000,600,0,0,10600,$3,strftime('%Y-%m-%dT%H:%M:%fZ','now'),'test_pay_invoice')`,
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
    expect(customerDownload.body).not.toContain('<span>Tax</span>');
    expect(customerDownload.body).toContain('<span>Shipping</span><b>₹6.00</b>');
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
    const hash = await hashPassword(password);
    const sellerId = randomUUID();
    const adminId = randomUUID();
    const sellerEmail = `rules-seller-${randomUUID()}@example.com`;
    const adminEmail = `rules-admin-${randomUUID()}@example.com`;
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Rules Seller',$2,$5,'seller',strftime('%Y-%m-%dT%H:%M:%fZ','now')),($3,'Rules Admin',$4,$5,'admin',strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
      [sellerId, sellerEmail, adminId, adminEmail, hash],
    );
    await pool.query(
      `INSERT INTO billing_settings(id,legal_name,invoice_prefix,default_tax_bps,active,created_by,activated_at)
       SELECT $1,'Tiny Kars','TK',0,true,$2,strftime('%Y-%m-%dT%H:%M:%fZ','now')
        WHERE NOT EXISTS (SELECT 1 FROM billing_settings WHERE active)`,
      [randomUUID(), adminId],
    );
    const onSale = randomUUID();
    const draft = randomUUID();
    await pool.query(
      `INSERT INTO catalogue_products
        (id,sku,name,brand,series,price_paise,mrp_paise,available,published_at)
       VALUES($1,$2,'On Sale Car','Acme','Rules',10000,10000,5,strftime('%Y-%m-%dT%H:%M:%fZ','now')),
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
    const hash = await hashPassword(password);
    const sellerId = randomUUID();
    const buyerId = randomUUID();
    const sellerEmail = `scan-seller-${randomUUID()}@example.com`;
    const buyerEmail = `scan-buyer-${randomUUID()}@example.com`;
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Scan Seller',$2,$5,'seller',strftime('%Y-%m-%dT%H:%M:%fZ','now')),($3,'Scan Buyer',$4,$5,'customer',strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
      [sellerId, sellerEmail, buyerId, buyerEmail, hash],
    );
    await pool.query(
      `INSERT INTO billing_settings(id,legal_name,invoice_prefix,default_tax_bps,active,created_by,activated_at)
       SELECT $1,'Tiny Kars','TK',0,true,$2,strftime('%Y-%m-%dT%H:%M:%fZ','now')
        WHERE NOT EXISTS (SELECT 1 FROM billing_settings WHERE active)`,
      [randomUUID(), sellerId],
    );
    const serialProduct = randomUUID();
    const bulkProduct = randomUUID();
    const serialSku = `SCAN-${randomUUID()}`;
    await pool.query(
      `INSERT INTO catalogue_products
        (id,sku,name,brand,series,price_paise,mrp_paise,available,published_at,serial_tracking)
       VALUES($1,$2,'Numbered Car','Acme','Scan',50000,50000,3,strftime('%Y-%m-%dT%H:%M:%fZ','now'),true),
             ($3,$4,'Bulk Car','Acme','Scan',10000,10000,5,strftime('%Y-%m-%dT%H:%M:%fZ','now'),false)`,
      [serialProduct, serialSku, bulkProduct, `SCAN-${randomUUID()}`],
    );
    const unitIds = [randomUUID(), randomUUID(), randomUUID()];
    for (const [index, id] of unitIds.entries())
      await pool.query(
        `INSERT INTO inventory_units(id,product_id,serial_code,created_at)
         VALUES($1,$2,$3,strftime('%Y-%m-%dT%H:%M:%fZ','now','+' || $4 || ' seconds'))`,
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

  it('takes split payments that must match the total', async () => {
    const password = 'split payment password 123';
    const hash = await hashPassword(password);
    const ids = { one: randomUUID(), two: randomUUID(), admin: randomUUID() };
    const emails = {
      one: `split-one-${randomUUID()}@example.com`,
      two: `split-two-${randomUUID()}@example.com`,
      admin: `split-admin-${randomUUID()}@example.com`,
    };
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Split One',$2,$7,'seller',strftime('%Y-%m-%dT%H:%M:%fZ','now')),($3,'Split Two',$4,$7,'seller',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
             ($5,'Split Admin',$6,$7,'admin',strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
      [ids.one, emails.one, ids.two, emails.two, ids.admin, emails.admin, hash],
    );
    await pool.query(
      `INSERT INTO billing_settings(id,legal_name,invoice_prefix,default_tax_bps,active,created_by,activated_at)
       SELECT $1,'Tiny Kars','TK',0,true,$2,strftime('%Y-%m-%dT%H:%M:%fZ','now')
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
       VALUES($1,$2,'Split Car','Acme','Split',100000,100000,5,strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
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

  it('bills one row per SKU at its sticker price, with row discounts, set cars and coupons', async () => {
    const password = 'desk password 123';
    const hash = await hashPassword(password);
    const ids = { admin: randomUUID(), seller: randomUUID(), owner: randomUUID() };
    const emails = {
      admin: `desk-admin-${randomUUID()}@example.com`,
      seller: `desk-seller-${randomUUID()}@example.com`,
      owner: `desk-owner-${randomUUID()}@example.com`,
    };
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Desk Admin',$2,$7,'admin',strftime('%Y-%m-%dT%H:%M:%fZ','now')),($3,'Desk Seller',$4,$7,'seller',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
             ($5,'Desk Owner',$6,$7,'super_admin',strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
      [ids.admin, emails.admin, ids.seller, emails.seller, ids.owner, emails.owner, hash],
    );
    await pool.query(
      `INSERT INTO billing_settings(id,legal_name,invoice_prefix,default_tax_bps,active,created_by,activated_at)
       SELECT $1,'Tiny Kars','TK',0,true,$2,strftime('%Y-%m-%dT%H:%M:%fZ','now')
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
       VALUES($1,$2,'percent',1000,0,'global_once',strftime('%Y-%m-%dT%H:%M:%fZ','now','+1 day'),$3)`,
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

  it('edits a bill by credit note and replacement, cancels bills and puts stock back', async () => {
    const password = 'bill edit password 123';
    const hash = await hashPassword(password);
    const ids = { one: randomUUID(), two: randomUUID(), admin: randomUUID() };
    const emails = {
      one: `edit-one-${randomUUID()}@example.com`,
      two: `edit-two-${randomUUID()}@example.com`,
      admin: `edit-admin-${randomUUID()}@example.com`,
    };
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Edit One',$2,$7,'seller',strftime('%Y-%m-%dT%H:%M:%fZ','now')),($3,'Edit Two',$4,$7,'seller',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
             ($5,'Edit Admin',$6,$7,'admin',strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
      [ids.one, emails.one, ids.two, emails.two, ids.admin, emails.admin, hash],
    );
    await pool.query(
      `INSERT INTO billing_settings(id,legal_name,invoice_prefix,default_tax_bps,active,created_by,activated_at)
       SELECT $1,'Tiny Kars','TK',0,true,$2,strftime('%Y-%m-%dT%H:%M:%fZ','now')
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
       VALUES($1,$2,'Edit Bulk Car','Acme','Edit',10000,10000,5,strftime('%Y-%m-%dT%H:%M:%fZ','now'),false),
             ($3,$4,'Edit Numbered Car','Acme','Edit',50000,50000,1,strftime('%Y-%m-%dT%H:%M:%fZ','now'),true)`,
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
       VALUES($1,'Edit Fair',date('now','+330 minutes'),date('now','+330 minutes'),'live',$2)`,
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

  describe('races and rollbacks on D1 (atomic batches)', () => {
    const password = 'race password 123';
    const ids = { one: randomUUID(), two: randomUUID(), admin: randomUUID(), owner: randomUUID() };
    let one: Record<string, string>;
    let two: Record<string, string>;
    let admin: Record<string, string>;
    let taxBps = 0;
    const withTax = (paise: number) => paise + Math.floor((paise * taxBps) / 10000);
    const headersFor = async (email: string) => {
      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: origin,
        payload: { email, password },
      });
      expect(login.statusCode, login.body).toBe(200);
      return {
        ...origin,
        cookie: String(login.headers['set-cookie']).split(';')[0],
        'x-csrf-token': login.json().csrfToken,
      };
    };
    const bill = (headers: Record<string, string>, payload: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: '/api/billing/invoices',
        headers,
        payload: {
          channel: 'offline',
          idempotencyKey: randomUUID(),
          customerName: 'Walk-in customer',
          paymentMethod: 'cash',
          ...payload,
        },
      });
    const newProduct = async (available: number, serial: boolean, price = 10000) => {
      const id = randomUUID();
      await pool.query(
        `INSERT INTO catalogue_products
          (id,sku,name,brand,series,price_paise,mrp_paise,available,published_at,serial_tracking)
         VALUES($1,$2,$3,'Acme','Race',$4,$4,$5,strftime('%Y-%m-%dT%H:%M:%fZ','now'),$6)`,
        [id, `RACE-${randomUUID()}`, `Race Car ${id.slice(0, 6)}`, price, available, serial],
      );
      return id;
    };
    const newUnit = async (productId: string, piecesTotal = 1, piecesLeft = piecesTotal) => {
      const id = randomUUID();
      await pool.query(
        `INSERT INTO inventory_units(id,product_id,serial_code,sticker_price_paise,pieces_total,pieces_left)
         VALUES($1,$2,$3,$4,$5,$6)`,
        [id, productId, `RACE-UNIT-${randomUUID()}`, 20000, piecesTotal, piecesLeft],
      );
      const row = await pool.one<{ code: string }>('SELECT code FROM inventory_units WHERE id=$1', [
        id,
      ]);
      return { id, code: row!.code };
    };
    const available = async (productId: string) =>
      (await pool.one<{ available: number }>(
        'SELECT available FROM catalogue_products WHERE id=$1',
        [productId],
      ))!.available;
    const unit = async (id: string) =>
      (await pool.one<Record<string, unknown>>(
        'SELECT state,pieces_left,pieces_sold_paise,sold_price_paise,sale_reference FROM inventory_units WHERE id=$1',
        [id],
      ))!;
    const count = async (query: string, params: unknown[]) =>
      Number((await pool.one<{ n: number }>(query, params))!.n);

    beforeAll(async () => {
      const hash = await hashPassword(password);
      const email = (key: string) => `race-${key}-${ids[key as keyof typeof ids]}@example.com`;
      await pool.query(
        `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
         VALUES($1,'Race One',$2,$9,'seller',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
               ($3,'Race Two',$4,$9,'seller',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
               ($5,'Race Admin',$6,$9,'admin',strftime('%Y-%m-%dT%H:%M:%fZ','now')),
               ($7,'Race Owner',$8,$9,'super_admin',strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
        [
          ids.one,
          email('one'),
          ids.two,
          email('two'),
          ids.admin,
          email('admin'),
          ids.owner,
          email('owner'),
          hash,
        ],
      );
      await pool.query(
        `INSERT INTO billing_settings(id,legal_name,invoice_prefix,default_tax_bps,active,created_by,activated_at)
         SELECT $1,'Tiny Kars','TK',0,1,$2,strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE NOT EXISTS (SELECT 1 FROM billing_settings WHERE active=1)`,
        [randomUUID(), ids.admin],
      );
      taxBps = (await pool.one<{ default_tax_bps: number }>(
        'SELECT default_tax_bps FROM billing_settings WHERE active=1',
      ))!.default_tax_bps;
      one = await headersFor(email('one'));
      two = await headersFor(email('two'));
      admin = await headersFor(email('admin'));
    });

    it('sells one physical car once when two staff scan it at the same moment', async () => {
      const productId = await newProduct(2, true);
      const car = await newUnit(productId);
      await newUnit(productId);
      const items = [{ productId, quantity: 1, unitCodes: [car.code] }];
      const results = await simultaneously([
        () => bill(one, { items }),
        () => bill(two, { items }),
      ]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
      expect(results.find((r) => r.statusCode === 409)!.json().error.code).toBe(
        'UNIT_NOT_AVAILABLE',
      );
      expect(await unit(car.id)).toMatchObject({ state: 'sold' });
      expect(await available(productId)).toBe(1);
      expect(
        await count('SELECT count(*) AS n FROM billing_invoice_item_units WHERE unit_id=$1', [
          car.id,
        ]),
      ).toBe(1);
      expect(
        await count(
          `SELECT count(*) AS n FROM inventory_movements WHERE product_id=$1 AND reason='Offline invoice sale'`,
          [productId],
        ),
      ).toBe(1);
    });

    it('never oversells the last single cars of a set when bills arrive together', async () => {
      const productId = await newProduct(1, true);
      const set = await newUnit(productId, 3, 2);
      const sellOne = (headers: Record<string, string>) =>
        bill(headers, {
          items: [
            {
              productId,
              quantity: 1,
              unitCodes: [set.code],
              pieceSale: true,
              unitPricePaise: 5000,
            },
          ],
        });
      // Three single cars asked for, two left: exactly two bills go through.
      const results = await simultaneously([
        () => sellOne(one),
        () => sellOne(two),
        () => sellOne(admin),
      ]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([201, 201, 409]);
      // The loser sees the set sold out (as with PostgreSQL), or the count change if it raced to the end.
      expect(['UNIT_NOT_AVAILABLE', 'PIECES_LEFT']).toContain(
        results.find((r) => r.statusCode === 409)!.json().error.code,
      );
      expect(await unit(set.id)).toMatchObject({
        state: 'sold',
        pieces_left: 0,
        pieces_sold_paise: 10000,
        sold_price_paise: 10000,
      });
      // The set left the store once, when its last car went.
      expect(await available(productId)).toBe(0);

      // Two bills each wanting the last 2 cars of another set: one wins, never negative.
      const productTwo = await newProduct(1, true);
      const setTwo = await newUnit(productTwo, 4, 2);
      const sellTwo = (headers: Record<string, string>) =>
        bill(headers, {
          items: [
            {
              productId: productTwo,
              quantity: 2,
              unitCodes: [setTwo.code],
              pieceSale: true,
              unitPricePaise: 5000,
            },
          ],
        });
      const pair = await simultaneously([() => sellTwo(one), () => sellTwo(two)]);
      expect(pair.map((r) => r.statusCode).sort()).toEqual([201, 409]);
      expect(await unit(setTwo.id)).toMatchObject({
        state: 'sold',
        pieces_left: 0,
        pieces_sold_paise: 10000,
      });
      expect(await available(productTwo)).toBe(0);
    });

    it('leaves no invoice, payment, coupon use or stock change when a bill fails mid-way', async () => {
      const productId = await newProduct(3, true);
      const car = await newUnit(productId);
      const bulk = await newProduct(4, false);
      const coupon = `ROLL${randomUUID().slice(0, 6).toUpperCase()}`;
      const voucherId = randomUUID();
      await pool.query(
        `INSERT INTO commerce_vouchers(id,code,kind,value,minimum_subtotal_paise,use_scope,expires_at,created_by)
         VALUES($1,$2,'fixed',1000,0,'global_once',strftime('%Y-%m-%dT%H:%M:%fZ','now','+1 day'),$3)`,
        [voucherId, coupon, ids.owner],
      );
      const movementsBefore = await count('SELECT count(*) AS n FROM inventory_movements', []);
      const invoicesBefore = await count('SELECT count(*) AS n FROM billing_invoices', []);
      // Forces the batch to fail at the last payment row, after the stock, the invoice, its
      // rows and the coupon use were already written inside the same batch.
      await pool.exec(
        "CREATE TRIGGER test_interrupt_bill BEFORE INSERT ON billing_invoice_payments WHEN NEW.reference = 'INTERRUPT' BEGIN SELECT RAISE(ABORT, 'simulated outage'); END;",
      );
      const idempotencyKey = randomUUID();
      const total = withTax(20000 + 10000 - 1000);
      const payload = {
        idempotencyKey,
        couponCode: coupon,
        paymentMethod: undefined,
        payments: [
          { method: 'cash', amountPaise: 10000 },
          { method: 'upi', amountPaise: total - 10000, reference: 'INTERRUPT' },
        ],
        items: [
          { productId, quantity: 1, unitCodes: [car.code] },
          { productId: bulk, quantity: 1 },
        ],
      };
      try {
        const failed = await bill(one, payload);
        expect(failed.statusCode, failed.body).toBe(503);
        expect(failed.json().error.code).toBe('BILLING_UNAVAILABLE');
      } finally {
        await pool.exec('DROP TRIGGER test_interrupt_bill;');
      }
      expect(await count('SELECT count(*) AS n FROM billing_invoices', [])).toBe(invoicesBefore);
      expect(
        await count('SELECT count(*) AS n FROM billing_invoices WHERE idempotency_key=$1', [
          idempotencyKey,
        ]),
      ).toBe(0);
      expect(
        await count(
          `SELECT count(*) AS n FROM billing_invoice_payments p
            WHERE NOT EXISTS (SELECT 1 FROM billing_invoices i WHERE i.id=p.invoice_id)`,
          [],
        ),
      ).toBe(0);
      expect(
        await count('SELECT count(*) AS n FROM billing_coupon_uses WHERE voucher_id=$1', [
          voucherId,
        ]),
      ).toBe(0);
      expect(await unit(car.id)).toMatchObject({ state: 'available', sale_reference: null });
      expect(await available(productId)).toBe(3);
      expect(await available(bulk)).toBe(4);
      expect(await count('SELECT count(*) AS n FROM inventory_movements', [])).toBe(
        movementsBefore,
      );
      // Nothing half-written blocks the retry: the same submission now goes through once.
      const retried = await bill(one, payload);
      expect(retried.statusCode, retried.body).toBe(201);
      expect(retried.json().invoice).toMatchObject({ coupon_code: coupon, total_paise: total });
      expect(await unit(car.id)).toMatchObject({ state: 'sold' });
      expect(await available(productId)).toBe(2);
      expect(await available(bulk)).toBe(3);
    });

    it('lets a use-once coupon go on only one of two bills made at the same moment', async () => {
      const productId = await newProduct(5, false);
      const coupon = `ONCE${randomUUID().slice(0, 6).toUpperCase()}`;
      const voucherId = randomUUID();
      await pool.query(
        `INSERT INTO commerce_vouchers(id,code,kind,value,minimum_subtotal_paise,use_scope,expires_at,created_by)
         VALUES($1,$2,'fixed',500,0,'global_once',strftime('%Y-%m-%dT%H:%M:%fZ','now','+1 day'),$3)`,
        [voucherId, coupon, ids.owner],
      );
      const withCoupon = (headers: Record<string, string>) =>
        bill(headers, { couponCode: coupon, items: [{ productId, quantity: 1 }] });
      const results = await simultaneously([() => withCoupon(one), () => withCoupon(two)]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([201, 400]);
      expect(results.find((r) => r.statusCode === 400)!.json().error.code).toBe('COUPON_USED');
      expect(
        await count('SELECT count(*) AS n FROM billing_coupon_uses WHERE voucher_id=$1', [
          voucherId,
        ]),
      ).toBe(1);
      // The refused bill took no stock.
      expect(await available(productId)).toBe(4);
    });

    it('lets only one of an edit and a cancellation of the same bill win', async () => {
      const productId = await newProduct(5, false);
      const car = await newUnit(await newProduct(1, true));
      const issued = await bill(one, {
        items: [
          { productId, quantity: 2 },
          {
            productId: (await pool.one<{ product_id: string }>(
              'SELECT product_id FROM inventory_units WHERE id=$1',
              [car.id],
            ))!.product_id,
            quantity: 1,
            unitCodes: [car.code],
          },
        ],
      });
      expect(issued.statusCode, issued.body).toBe(201);
      const original = issued.json().invoice as { id: string };
      expect(await available(productId)).toBe(3);
      const [edit, cancel] = await simultaneously([
        () =>
          app.inject({
            method: 'POST',
            url: `/api/billing/invoices/${original.id}/replace`,
            headers: one,
            payload: {
              reason: 'Customer kept one car',
              idempotencyKey: randomUUID(),
              customerName: 'Walk-in customer',
              paymentMethod: 'cash',
              items: [{ productId, quantity: 1 }],
            },
          }),
        () =>
          app.inject({
            method: 'POST',
            url: `/api/billing/invoices/${original.id}/cancel`,
            headers: admin,
            payload: { reason: 'Customer returned everything' },
          }),
      ]);
      expect([edit.statusCode, cancel.statusCode].sort()).toEqual([201, 409]);
      const loser = edit.statusCode === 409 ? edit : cancel;
      expect(loser.json().error.code).toBe('INVOICE_CLOSED');
      // Exactly one credit note, and stock matches whichever won.
      expect(
        await count(
          `SELECT count(*) AS n FROM billing_invoice_corrections WHERE invoice_id=$1 AND kind='void_notice'`,
          [original.id],
        ),
      ).toBe(1);
      const replacements = await count(
        'SELECT count(*) AS n FROM billing_invoices WHERE replaces_invoice_id=$1',
        [original.id],
      );
      expect(replacements).toBe(edit.statusCode === 201 ? 1 : 0);
      expect(await available(productId)).toBe(edit.statusCode === 201 ? 4 : 5);
      expect(await unit(car.id)).toMatchObject({ state: 'available' });
    });

    it('lets an edit sell again the very piece its cancellation puts back', async () => {
      const serial = await newProduct(1, true);
      const car = await newUnit(serial);
      const issued = await bill(one, {
        items: [{ productId: serial, quantity: 1, unitCodes: [car.code] }],
      });
      expect(issued.statusCode, issued.body).toBe(201);
      const replaced = await app.inject({
        method: 'POST',
        url: `/api/billing/invoices/${issued.json().invoice.id}/replace`,
        headers: one,
        payload: {
          reason: 'Customer name was wrong',
          idempotencyKey: randomUUID(),
          customerName: 'Correct Customer',
          paymentMethod: 'upi',
          items: [{ productId: serial, quantity: 1, unitCodes: [car.code] }],
        },
      });
      expect(replaced.statusCode, replaced.body).toBe(201);
      expect(replaced.json().invoice).toMatchObject({ customer_name: 'Correct Customer' });
      expect(await unit(car.id)).toMatchObject({
        state: 'sold',
        sale_reference: replaced.json().invoice.invoice_number,
      });
      expect(await available(serial)).toBe(0);
    });
  });
});
