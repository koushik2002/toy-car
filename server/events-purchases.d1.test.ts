// Events, stock in and piece SKUs (D1)
// Ported from server/integration.test.ts (PostgreSQL) to run against a local D1 database in
// Miniflare. Each file gets a fresh database with every migration applied.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from './app.js';
import { hashPassword } from './identity/passwords.js';
import type { ServerConfig } from './config.js';
import { assertChanges, assertThat, NOW, sql, type Db } from './db/d1.js';
import { r2BindingStore, type R2BucketLike } from './platform/files.js';
import { createTestDatabase } from './test-support/d1.js';

// D1 serialises writes but requests still interleave, so these run truly at the same time.
// The test harness types only the DB binding; the R2 bucket binding is FILES.
const filesOf = (harness: { env: unknown }) => (harness.env as { FILES: R2BucketLike }).FILES;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// Starting the competing write a little later on some rounds lets each side win sometimes.
const staggers = [0, 0, 5, 15, 40, 80];

const simultaneously = <T>(tasks: (() => Promise<T>)[]): Promise<T[]> =>
  Promise.all(tasks.map((task) => task()));

describe('Events, stock in and piece SKUs (D1)', () => {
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
    app = await createApp(pool, config, { files: r2BindingStore(filesOf(harness)) });
  }, 60000);
  afterAll(async () => {
    await app?.close();
    await harness?.dispose();
    vi.unstubAllGlobals();
  });

  it('freezes stock online while it is at an event, sells it there and brings it back', async () => {
    const password = 'event stock password 123';
    const hash = await hashPassword(password);
    const ids = { admin: randomUUID(), seller: randomUUID(), owner: randomUUID() };
    const emails = {
      admin: `event-admin-${randomUUID()}@example.com`,
      seller: `event-seller-${randomUUID()}@example.com`,
      owner: `event-owner-${randomUUID()}@example.com`,
    };
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Event Admin',$2,$5,'admin',${NOW}),($3,'Event Seller',$4,$5,'seller',${NOW}),
             ($6,'Event Owner',$7,$5,'super_admin',${NOW})`,
      [ids.admin, emails.admin, ids.seller, emails.seller, hash, ids.owner, emails.owner],
    );
    await pool.query(
      `INSERT INTO billing_settings(id,legal_name,invoice_prefix,default_tax_bps,active,created_by,activated_at)
       SELECT $1,'Tiny Kars','TK',0,true,$2,${NOW}
        WHERE NOT EXISTS (SELECT 1 FROM billing_settings WHERE active)`,
      [randomUUID(), ids.admin],
    );
    const bulk = randomUUID();
    const numbered = randomUUID();
    await pool.query(
      `INSERT INTO catalogue_products(id,sku,name,brand,series,price_paise,mrp_paise,available,published_at,serial_tracking)
       VALUES($1,$2,'Event Bulk Car','Acme','Event',20000,20000,3,${NOW},false),
             ($3,$4,'Event Numbered Car','Acme','Event',90000,90000,2,${NOW},true)`,
      [bulk, `EVT-${randomUUID()}`, numbered, `EVT-${randomUUID()}`],
    );
    for (const id of [randomUUID(), randomUUID()])
      await pool.query('INSERT INTO inventory_units(id,product_id,serial_code) VALUES($1,$2,$3)', [
        id,
        numbered,
        `EVT-UNIT-${randomUUID()}`,
      ]);
    const codes = await pool.query<{ id: string; code: string }>(
      `SELECT p.code, p.id FROM catalogue_products p WHERE p.id IN (SELECT value FROM json_each($1))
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
    const today = (await pool.query<{ d: string }>("SELECT date('now','+330 minutes') AS d"))
      .rows[0].d;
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
      'SELECT count(*) AS n FROM event_movements WHERE event_id=$1',
      [event.id],
    );
    expect(audit.rows[0].n).toBe(10);
  });

  it('stocks in supplier deliveries piece by piece with their own SKUs and prices', async () => {
    const password = 'purchase password 123';
    const hash = await hashPassword(password);
    const ids = { admin: randomUUID(), seller: randomUUID() };
    const emails = {
      admin: `buy-admin-${randomUUID()}@example.com`,
      seller: `buy-seller-${randomUUID()}@example.com`,
    };
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Buy Admin',$2,$5,'admin',${NOW}),($3,'Buy Seller',$4,$5,'seller',${NOW})`,
      [ids.admin, emails.admin, ids.seller, emails.seller, hash],
    );
    // An older model counted only by quantity, with 2 on the shelf.
    const older = randomUUID();
    const brand = `Acme ${randomUUID().slice(0, 6)}`;
    await pool.query(
      `INSERT INTO catalogue_products(id,sku,name,brand,series,price_paise,mrp_paise,available,serial_tracking,published_at)
       VALUES($1,$2,'Older Car',$3,$3,30000,30000,2,false,${NOW})`,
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
    // A blank brand late in an upload must not save earlier pieces or reserve their SKUs.
    const firstSku = 'TEST-' + randomUUID().slice(0, 12);
    const invalid = await call('POST', '/api/admin/stock-in', {
      supplierName,
      rows: [
        { ...piece('First car', 100, 200), sku: firstSku },
        { ...piece('Second car', 100, 200), brand: '   ' },
      ],
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('STOCK_IN_ROW');
    expect(
      (await pool.query('SELECT code FROM catalogue_codes WHERE code=$1', [firstSku.toUpperCase()]))
        .rowCount,
    ).toBe(0);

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

  it('opens and closes events on their times and reports every piece with its profit', async () => {
    const password = 'clock password 123';
    const hash = await hashPassword(password);
    const ids = { admin: randomUUID(), seller: randomUUID() };
    const emails = {
      admin: `clock-admin-${randomUUID()}@example.com`,
      seller: `clock-seller-${randomUUID()}@example.com`,
    };
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Clock Admin',$2,$5,'admin',${NOW}),($3,'Clock Seller',$4,$5,'seller',${NOW})`,
      [ids.admin, emails.admin, ids.seller, emails.seller, hash],
    );
    await pool.query(
      `INSERT INTO billing_settings(id,legal_name,invoice_prefix,default_tax_bps,active,created_by,activated_at)
       SELECT $1,'Tiny Kars','TK',0,true,$2,${NOW}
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
    await pool.query(
      "UPDATE events SET starts_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 minute') WHERE id=$1",
      [event.id],
    );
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
    await pool.query(
      "UPDATE events SET ends_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 second') WHERE id=$1",
      [event.id],
    );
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
    const hash = await hashPassword(password);
    const ids = { admin: randomUUID(), owner: randomUUID() };
    const emails = {
      admin: `sku-admin-${randomUUID()}@example.com`,
      owner: `sku-owner-${randomUUID()}@example.com`,
    };
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Sku Admin',$2,$5,'admin',${NOW}),($3,'Sku Owner',$4,$5,'super_admin',${NOW})`,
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
  // ---------------------------------------------------------------------------------------------
  // Races and rollbacks on D1: every workflow is one atomic batch that re-checks its reads.
  // ---------------------------------------------------------------------------------------------
  const staff = async (role: 'admin' | 'seller' | 'super_admin') => {
    const password = `race password ${randomUUID()}`;
    const emailAddress = `race-${role}-${randomUUID()}@example.com`;
    const id = randomUUID();
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
       VALUES($1,'Race Staff',$2,$3,$4,${NOW})`,
      [id, emailAddress, await hashPassword(password), role],
    );
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: origin,
      payload: { email: emailAddress, password },
    });
    expect(login.statusCode, login.body).toBe(200);
    return {
      id,
      headers: {
        ...origin,
        cookie: String(login.headers['set-cookie']).split(';')[0],
        'x-csrf-token': login.json().csrfToken as string,
      },
    };
  };
  const stockIn = async (headers: Record<string, string>, rows: Record<string, unknown>[]) =>
    app.inject({
      method: 'POST',
      url: '/api/admin/stock-in',
      headers,
      payload: { supplierName: `Race Supplier ${randomUUID().slice(0, 6)}`, rows },
    });
  const createEvent = async (headers: Record<string, string>, name: string) => {
    const ist = (offsetMinutes: number) =>
      new Date(Date.now() + offsetMinutes * 60000 + 330 * 60000).toISOString().slice(0, 16);
    const created = await app.inject({
      method: 'POST',
      url: '/api/events',
      headers,
      payload: { name, startsAt: ist(-5), endsAt: ist(120) },
    });
    expect(created.statusCode, created.body).toBe(201);
    return created.json().event as { id: string; status: string };
  };
  const scanOut = (
    headers: Record<string, string>,
    eventId: string,
    code: string,
    key = randomUUID(),
  ) =>
    app.inject({
      method: 'POST',
      url: `/api/events/${eventId}/scan`,
      headers,
      payload: { code, direction: 'out', idempotencyKey: key },
    });
  /** What checkout does when it reserves a store piece (conditional writes + asserts, one batch). */
  const reserveOnline = (unitId: string, productId: string) =>
    pool.batch([
      sql`UPDATE inventory_units SET state='reserved' WHERE id=${unitId} AND state='available' AND event_id IS NULL`,
      assertChanges(1, 'UNIT_UNAVAILABLE'),
      sql`UPDATE catalogue_products SET available=available-1 WHERE id=${productId} AND available>=1`,
      assertChanges(1, 'INSUFFICIENT_STOCK'),
    ]);
  /** What counter billing does when it sells a store piece. */
  const sellAtCounter = (unitId: string, productId: string) =>
    pool.batch([
      sql`UPDATE inventory_units SET state='sold',sold_via='counter',sold_price_paise=1000 WHERE id=${unitId} AND state='available' AND event_id IS NULL`,
      assertChanges(1, 'UNIT_UNAVAILABLE'),
      sql`UPDATE catalogue_products SET available=available-1 WHERE id=${productId} AND available>=1`,
      assertChanges(1, 'INSUFFICIENT_STOCK'),
    ]);
  /** What billing does when it sells a piece at a live event's stall. */
  const sellAtStall = (eventId: string, unitId: string, productId: string) =>
    pool.batch([
      assertThat("(SELECT status FROM events WHERE id=$1)='live'", [eventId], 'EVENT_NOT_LIVE'),
      sql`UPDATE event_stock SET quantity=quantity-1 WHERE event_id=${eventId} AND product_id=${productId} AND quantity>=1`,
      assertChanges(1, 'INSUFFICIENT_STOCK'),
      sql`UPDATE inventory_units SET state='sold',sold_via='event',sold_price_paise=1000 WHERE id=${unitId} AND state='available' AND event_id=${eventId}`,
      assertChanges(1, 'UNIT_UNAVAILABLE'),
      sql`INSERT INTO event_movements(id,event_id,product_id,unit_id,kind,quantity,source_key) VALUES(${randomUUID()},${eventId},${productId},${unitId},'sold',1,${`sale:${randomUUID()}`})`,
    ]);
  const unitsOf = async (productId: string) =>
    (
      await pool.query<{ id: string; code: string; state: string; event_id: string | null }>(
        'SELECT id,code,state,event_id FROM inventory_units WHERE product_id=$1 ORDER BY code',
        [productId],
      )
    ).rows;
  const availableOf = async (productId: string) =>
    (await pool.one<{ available: number }>('SELECT available FROM catalogue_products WHERE id=$1', [
      productId,
    ]))!.available;

  it('lets exactly one of an event allocation and an online checkout take the same piece', async () => {
    const admin = await staff('admin');
    const saved = await stockIn(
      admin.headers,
      Array.from({ length: 6 }, () => ({
        name: 'Race Car',
        brand: `Race ${randomUUID().slice(0, 6)}`,
        purchasePricePaise: 10000,
        stickerPricePaise: 20000,
      })).map((row, _index, all) => ({ ...row, brand: all[0].brand })),
    );
    expect(saved.statusCode, saved.body).toBe(201);
    const pieces = saved.json().receipt.pieces as { code: string; productId: string }[];
    const productId = pieces[0].productId;
    const event = await createEvent(admin.headers, `Race Expo ${randomUUID().slice(0, 6)}`);
    const ids = new Map((await unitsOf(productId)).map((unit) => [unit.code, unit.id]));

    // One race per piece, in turn; the checkout starts later on some, so each side wins some.
    const outcomes: { taken: boolean; reserved: boolean }[] = [];
    for (const [index, piece] of pieces.entries())
      outcomes.push(
        await (async () => {
          const [scan, online] = await Promise.allSettled([
            scanOut(admin.headers, event.id, piece.code),
            pause([0, 0, 2, 10, 60, 250][index]).then(() =>
              reserveOnline(ids.get(piece.code)!, productId),
            ),
          ]);
          const taken = scan.status === 'fulfilled' && scan.value.statusCode === 200;
          const reserved = online.status === 'fulfilled';
          if (!taken && scan.status === 'fulfilled')
            expect(['UNIT_NOT_AVAILABLE', 'NOT_AVAILABLE_IN_STORE']).toContain(
              scan.value.json().error.code,
            );
          if (process.env.RACE_LOG) console.log('allocation race', { taken, reserved });
          return { taken, reserved };
        })(),
      );
    // Exactly one side wins every piece.
    for (const outcome of outcomes) expect(outcome.taken !== outcome.reserved).toBe(true);
    const units = await unitsOf(productId);
    const atEvent = units.filter((unit) => unit.event_id === event.id);
    expect(atEvent.every((unit) => unit.state === 'available')).toBe(true);
    expect(
      units.filter((unit) => unit.state === 'reserved').every((unit) => unit.event_id === null),
    ).toBe(true);
    expect(atEvent.length).toBe(outcomes.filter((outcome) => outcome.taken).length);
    // Store, stall and pieces agree.
    expect(await availableOf(productId)).toBe(0);
    const stall = await pool.one<{ quantity: number }>(
      'SELECT quantity FROM event_stock WHERE event_id=$1 AND product_id=$2',
      [event.id, productId],
    );
    expect(stall?.quantity ?? 0).toBe(atEvent.length);
    const moved = await pool.one<{ n: number }>(
      "SELECT count(*) AS n FROM event_movements WHERE event_id=$1 AND kind='out'",
      [event.id],
    );
    expect(moved!.n).toBe(atEvent.length);

    // The same scan sent twice at once moves one piece; the other is a replay.
    const spare = await stockIn(admin.headers, [
      { name: 'Spare Car', brand: 'Race Spare', purchasePricePaise: 1000, stickerPricePaise: 2000 },
    ]);
    const spareCode = spare.json().receipt.pieces[0].code as string;
    const key = randomUUID();
    const twice = await simultaneously([
      () => scanOut(admin.headers, event.id, spareCode, key),
      () => scanOut(admin.headers, event.id, spareCode, key),
    ]);
    expect(twice.map((response) => response.statusCode)).toEqual([200, 200]);
    expect(twice.filter((response) => response.json().replay === true)).toHaveLength(1);
    expect(
      (await pool.one<{ n: number }>(
        'SELECT count(*) AS n FROM event_movements WHERE source_key=$1',
        [`scan:${key}`],
      ))!.n,
    ).toBe(1);
  });

  it('closes an event on the clock without racing a stall sale in flight', async () => {
    const { runEventClock } = await import('./events/routes.js');
    const admin = await staff('admin');
    for (let round = 0; round < 3; round += 1) {
      const brand = `Stall ${randomUUID().slice(0, 6)}`;
      const saved = await stockIn(
        admin.headers,
        Array.from({ length: 3 }, () => ({
          name: 'Stall Car',
          brand,
          purchasePricePaise: 10000,
          stickerPricePaise: 20000,
        })),
      );
      const pieces = saved.json().receipt.pieces as { code: string; productId: string }[];
      const productId = pieces[0].productId;
      const event = await createEvent(admin.headers, `Clock Race ${randomUUID().slice(0, 6)}`);
      expect(event.status).toBe('live');
      for (const piece of pieces)
        expect((await scanOut(admin.headers, event.id, piece.code)).statusCode).toBe(200);
      const target = (await unitsOf(productId)).find((unit) => unit.code === pieces[0].code)!;
      await pool.query(
        `UPDATE events SET ends_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 second') WHERE id=$1`,
        [event.id],
      );

      const [sale, clock] = await Promise.allSettled([
        pause(staggers[round * 2]).then(() => sellAtStall(event.id, target.id, productId)),
        runEventClock(pool),
      ]);
      if (process.env.RACE_LOG) console.log('clock race', { sale: sale.status });
      expect(clock.status).toBe('fulfilled');
      const sold = sale.status === 'fulfilled';
      if (!sold)
        expect(String((sale as PromiseRejectedResult).reason?.rule)).toMatch(/EVENT_NOT_LIVE/);
      const units = await unitsOf(productId);
      const event_ = await pool.one<{ status: string; auto_closed: boolean }>(
        'SELECT status,auto_closed FROM events WHERE id=$1',
        [event.id],
      );
      expect(event_).toEqual({ status: 'closed', auto_closed: true });
      // Nothing is left at the closed event, and every unsold piece is back online.
      expect(
        units.filter((unit) => unit.state === 'available').every((unit) => unit.event_id === null),
      ).toBe(true);
      expect(units.filter((unit) => unit.state === 'sold')).toHaveLength(sold ? 1 : 0);
      expect(await availableOf(productId)).toBe(sold ? 2 : 3);
      const stall = await pool.one<{ quantity: number }>(
        'SELECT quantity FROM event_stock WHERE event_id=$1 AND product_id=$2',
        [event.id, productId],
      );
      expect(stall!.quantity).toBe(0);
      const back = await pool.one<{ n: number | null }>(
        "SELECT sum(quantity) AS n FROM event_movements WHERE event_id=$1 AND kind='back'",
        [event.id],
      );
      expect(back!.n).toBe(sold ? 2 : 3);
    }
  });

  it('gives every piece its own SKU when several stock-ins save at once, and rolls back a failed one', async () => {
    const admin = await staff('admin');
    const before = await pool.one<{ n: number }>('SELECT count(*) AS n FROM purchase_receipts');
    const responses = await simultaneously(
      Array.from(
        { length: 5 },
        (_, n) => () =>
          stockIn(
            admin.headers,
            Array.from({ length: 4 }, (_unused, index) => ({
              name: `Parallel Car ${n}-${index % 2}`,
              brand: 'Parallel',
              purchasePricePaise: 5000 + index,
              stickerPricePaise: 9000,
            })),
          ),
      ),
    );
    expect(responses.map((response) => response.statusCode)).toEqual([201, 201, 201, 201, 201]);
    const codes = responses.flatMap((response) =>
      (response.json().receipt.pieces as { code: string }[]).map((piece) => piece.code),
    );
    expect(codes).toHaveLength(20);
    expect(new Set(codes).size).toBe(20);
    expect(codes.every((code) => /^[1-9]\d{6}$/.test(code))).toBe(true);
    // Each code scans to exactly its piece; the piece's serial is its code; no placeholders left.
    const registered = await pool.query<{ code: string; serial_code: string; kind: string }>(
      `SELECT c.code,u.serial_code,c.kind FROM catalogue_codes c JOIN inventory_units u ON u.id=c.unit_id
        WHERE u.code IN (SELECT value FROM json_each($1))`,
      [codes],
    );
    expect(registered.rows).toHaveLength(20);
    expect(
      registered.rows.every((row) => row.kind === 'unit' && row.serial_code === row.code),
    ).toBe(true);
    const numbers = new Set(
      responses.map((response) => response.json().receipt.receiptNumber as string),
    );
    expect(numbers.size).toBe(5);

    // Two stock-ins typing the same SKU at once: one saves, the other leaves nothing behind.
    const typed = `TYPED-${randomUUID().slice(0, 8).toUpperCase()}`;
    const brand = `Rollback ${randomUUID().slice(0, 6)}`;
    const raced = await simultaneously([
      () =>
        stockIn(admin.headers, [
          { name: 'Typed A', brand, purchasePricePaise: 1, stickerPricePaise: 2, sku: typed },
          { name: 'Typed A2', brand, purchasePricePaise: 1, stickerPricePaise: 2 },
        ]),
      () =>
        stockIn(admin.headers, [
          { name: 'Typed B', brand, purchasePricePaise: 1, stickerPricePaise: 2, sku: typed },
          { name: 'Typed B2', brand, purchasePricePaise: 1, stickerPricePaise: 2 },
        ]),
    ]);
    expect(raced.map((response) => response.statusCode).sort()).toEqual([201, 409]);
    expect(raced.find((response) => response.statusCode === 409)!.json().error.code).toBe(
      'SKU_TAKEN',
    );
    const after = await pool.one<{ n: number }>('SELECT count(*) AS n FROM purchase_receipts');
    expect(after!.n).toBe(before!.n + 6);
    const models = await pool.query<{ name: string }>(
      'SELECT name FROM catalogue_products WHERE brand=$1',
      [brand],
    );
    expect(models.rows).toHaveLength(2);
    const pieces = await pool.one<{ n: number }>(
      'SELECT count(*) AS n FROM inventory_units u JOIN catalogue_products p ON p.id=u.product_id WHERE p.brand=$1',
      [brand],
    );
    expect(pieces!.n).toBe(2);
  });

  it('lets exactly one of a reversal and a sale win, and keeps the books straight', async () => {
    const admin = await staff('admin');
    for (let round = 0; round < 3; round += 1) {
      const saved = await stockIn(
        admin.headers,
        Array.from({ length: 3 }, () => ({
          name: 'Reverse Car',
          brand: `Reverse ${round} ${randomUUID().slice(0, 4)}`,
          purchasePricePaise: 10000,
          stickerPricePaise: 20000,
        })).map((row, _index, all) => ({ ...row, brand: all[0].brand })),
      );
      expect(saved.statusCode, saved.body).toBe(201);
      const receipt = saved.json().receipt as {
        id: string;
        pieces: { code: string; productId: string }[];
      };
      const productId = receipt.pieces[0].productId;
      const target = (await unitsOf(productId))[0];
      const [reversal, sale] = await Promise.allSettled([
        app.inject({
          method: 'POST',
          url: `/api/admin/purchases/${receipt.id}/reverse`,
          headers: admin.headers,
          payload: { reason: 'Race test' },
        }),
        pause(staggers[round * 2]).then(() => sellAtCounter(target.id, productId)),
      ]);
      expect(reversal.status).toBe('fulfilled');
      const reversed = reversal.status === 'fulfilled' && reversal.value.statusCode === 200;
      const sold = sale.status === 'fulfilled';
      if (process.env.RACE_LOG) console.log('reversal race', { reversed, sold });
      expect(reversed !== sold).toBe(true);
      const status = await pool.one<{ status: string }>(
        'SELECT status FROM purchase_receipts WHERE id=$1',
        [receipt.id],
      );
      const units = await unitsOf(productId);
      if (reversed) {
        expect(status!.status).toBe('reversed');
        expect(units.every((unit) => unit.state === 'quarantine')).toBe(true);
        expect(await availableOf(productId)).toBe(0);
      } else {
        expect(
          (
            reversal as PromiseFulfilledResult<{ json: () => { error: { code: string } } }>
          ).value.json().error.code,
        ).toBe('PURCHASE_STOCK_SOLD');
        expect(status!.status).toBe('posted');
        expect(units.filter((unit) => unit.state === 'available')).toHaveLength(2);
        expect(units.filter((unit) => unit.state === 'sold')).toHaveLength(1);
        expect(await availableOf(productId)).toBe(2);
        // A failed reversal wrote no movement.
        const movements = await pool.one<{ n: number }>(
          "SELECT count(*) AS n FROM inventory_movements WHERE substr(source_key,1,length($1)+18)='purchase-reversal:' || $1",
          [receipt.id],
        );
        expect(movements!.n).toBe(0);
      }
    }
  });

  it('keeps the supplier invoice in R2, readable after a restart, and replaces it cleanly', async () => {
    const admin = await staff('admin');
    const saved = await stockIn(admin.headers, [
      { name: 'Invoice Car', brand: 'Invoice', purchasePricePaise: 1000, stickerPricePaise: 2000 },
    ]);
    const receiptId = saved.json().receipt.id as string;
    const boundary = 'tinykarsr2boundary';
    const upload = (target: typeof app, name: string, bytes: Buffer) =>
      target.inject({
        method: 'PUT',
        url: `/api/admin/purchases/${receiptId}/attachment`,
        headers: { ...admin.headers, 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload: Buffer.concat([
          Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
          ),
          bytes,
          Buffer.from(`\r\n--${boundary}--\r\n`),
        ]),
      });
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      randomBytes(64),
    ]);
    const first = await upload(app, 'photo.png', png);
    expect(first.statusCode, first.body).toBe(201);
    expect(first.json().attachment).toEqual({ fileName: 'photo.png', contentType: 'image/png' });
    const row = await pool.one<{ object_key: string; size_bytes: number; content_type: string }>(
      'SELECT object_key,size_bytes,content_type FROM purchase_attachments WHERE receipt_id=$1',
      [receiptId],
    );
    expect(row!.object_key).toMatch(new RegExp(`^purchases/${receiptId}/[0-9a-f-]{36}$`));
    expect(row).toMatchObject({ size_bytes: png.length, content_type: 'image/png' });
    const bucket = filesOf(harness);
    const object = await bucket.get(row!.object_key);
    expect(Buffer.from(await object!.arrayBuffer()).equals(png)).toBe(true);

    // A fresh app instance (as after a restart or on another Worker) serves the same file.
    const restarted = await createApp(pool, config, { files: r2BindingStore(bucket) });
    const download = await restarted.inject({
      method: 'GET',
      url: `/api/admin/purchases/${receiptId}/attachment`,
      headers: admin.headers,
    });
    expect(download.statusCode).toBe(200);
    expect(download.headers['content-type']).toBe('image/png');
    expect(download.headers['content-disposition']).toContain('photo.png');
    expect(download.rawPayload.equals(png)).toBe(true);

    // Replacing it points the row at a new object and removes the old one.
    const pdf = Buffer.from('%PDF-1.4\n% replacement\n');
    expect((await upload(restarted, 'invoice.pdf', pdf)).statusCode).toBe(201);
    const replaced = await pool.one<{ object_key: string }>(
      'SELECT object_key FROM purchase_attachments WHERE receipt_id=$1',
      [receiptId],
    );
    expect(replaced!.object_key).not.toBe(row!.object_key);
    expect(await bucket.get(row!.object_key)).toBeNull();
    await restarted.close();

    // Without file storage configured, upload and download say so instead of failing.
    const noFiles = await createApp(pool, config, { files: null });
    expect((await upload(noFiles, 'invoice.pdf', pdf)).statusCode).toBe(503);
    expect(
      (
        await noFiles.inject({
          method: 'GET',
          url: `/api/admin/purchases/${receiptId}/attachment`,
          headers: admin.headers,
        })
      ).json().error.code,
    ).toBe('FILES_NOT_CONFIGURED');
    await noFiles.close();
  });
});
