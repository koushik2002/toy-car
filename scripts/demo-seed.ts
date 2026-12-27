// Fills a local D1 database for review: demo accounts, shop settings, and either the shop's real
// stock (supplier invoices 7536 and HWZ-2412-01, plus a live demo event) or the 60 sample cars.
// Real stock goes in through the API the Stock in and Events screens use, so the demo data is
// shaped exactly like what the shop will enter.
import { randomBytes, randomUUID } from 'node:crypto';
import { createApp } from '../server/app.js';
import { readConfig, type ConfigEnv } from '../server/config.js';
import type { Db } from '../server/db/d1.js';
import { applyMigrations } from '../server/db/migrations.js';
import { hashPassword } from '../server/identity/passwords.js';
import { csrfTokenFor, hashToken } from '../server/identity/security.js';
import type { FileStore } from '../server/platform/files.js';
import { localReviewAccounts, localReviewPassword } from './local-review-accounts.js';
import { realInvoices, demoEvent } from './real-catalogue.js';
import { sampleImagePrefix, seedSampleCatalogue, seedSampleOrders } from './sample-catalogue.js';

export const sellerEmail = 'seller@tinykars.local';
const sellerId = 'b0400df5-42d5-4237-997f-3006f65f693c';

export async function seedDemo(
  db: Db,
  settings: ConfigEnv,
  options: { real: boolean; files?: FileStore | null },
) {
  await applyMigrations(db);
  const seeded = await db.one(
    "SELECT id FROM identity_users WHERE email='collector@tinykars.local'",
  );
  if (seeded) return false;

  const now = new Date().toISOString();
  const passwordHash = await hashPassword(localReviewPassword);
  await db.query(
    `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at) VALUES(?1,'Local Billing Seller',?2,?3,'seller',?4)`,
    [sellerId, sellerEmail, passwordHash, now],
  );
  const collectorId = randomUUID();
  await db.query(
    `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at,phone)
     VALUES(?1,'Local Collector','collector@tinykars.local',?2,'customer',?3,'9876500001')`,
    [collectorId, passwordHash, now],
  );
  for (const account of localReviewAccounts)
    await db.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at) VALUES(?1,?2,?3,?4,?5,?6)`,
      [randomUUID(), account.name, account.email, passwordHash, account.role, now],
    );
  await db.query(
    `INSERT INTO billing_settings(id,legal_name,invoice_prefix,default_tax_bps,active,created_by,activated_at)
     VALUES(?1,'Tiny Kars','TK',0,1,?2,?3)`,
    [randomUUID(), sellerId, now],
  );
  const owner = (await db.one<{ id: string }>(
    "SELECT id FROM identity_users WHERE email='superadmin@tinykars.local'",
  ))!.id;

  if (options.real) await seedRealStock(db, settings, owner, options.files ?? null);
  else {
    const productId = '0eb971bc-3ff2-4b74-a89f-b23a2ee04555';
    await db.query(
      `INSERT INTO catalogue_products(id,sku,name,brand,series,manufacture_year,scale,condition,price_paise,mrp_paise,
         available,description,published_at)
       VALUES(?1,'482916-P000001','Blue Sports Car','Tiny Kars','Collector Series',2026,'1:64','New',129900,149900,10,
         'Local production walkthrough product.',?2)`,
      [productId, now],
    );
    for (let slot = 1; slot <= 5; slot += 1)
      await db.query(
        'INSERT INTO catalogue_product_images(product_id,slot,url,alt) VALUES(?1,?2,?3,?4)',
        [
          productId,
          slot,
          `${sampleImagePrefix}car-1-view-${slot}.webp`,
          `Blue Sports Car view ${slot}`,
        ],
      );
    const sampleProducts = await seedSampleCatalogue(db, sellerId);
    await db.batch(
      [productId, ...sampleProducts.slice(0, 5)].map((id, index) => ({
        sql: 'INSERT INTO catalogue_homepage_features(product_id,position) VALUES(?1,?2)',
        params: [id, index + 1],
      })),
    );
    await seedSampleOrders(db, collectorId, sampleProducts);
  }

  // Points and store credit so the loyalty screens have something to show (append-only records).
  await db.query(
    `INSERT INTO commerce_loyalty_policies(id,earn_points_per_100_rupees,redeem_paise_per_point,minimum_redeem_points,
       maximum_redeem_points,active,created_by,activated_at)
     SELECT ?1,2,100,50,500,1,?2,?3 WHERE NOT EXISTS (SELECT 1 FROM commerce_loyalty_policies WHERE active=1)`,
    [randomUUID(), owner, now],
  );
  await db.query(
    `INSERT INTO commerce_loyalty_entries(id,customer_id,points,kind,reason,source_key,created_by)
     VALUES(?1,?2,250,'adjustment','Opening local demo balance','local-demo:loyalty',?3) ON CONFLICT(source_key) DO NOTHING`,
    [randomUUID(), collectorId, owner],
  );
  await db.query(
    `INSERT INTO commerce_wallet_entries(id,customer_id,amount_paise,kind,reason,source_key,created_by)
     VALUES(?1,?2,25000,'adjustment','Opening local demo balance','local-demo:wallet',?3) ON CONFLICT(source_key) DO NOTHING`,
    [randomUUID(), collectorId, owner],
  );
  return true;
}

/** Enters both supplier invoices through Stock in, sets categories, and opens the demo event. */
async function seedRealStock(
  db: Db,
  settings: ConfigEnv,
  ownerId: string,
  files: FileStore | null,
) {
  const config = readConfig(settings);
  const app = await createApp(db, config, { files });
  const token = randomBytes(32).toString('base64url');
  await db.query(
    `INSERT INTO identity_sessions(token_hash,user_id,auth_version,role_at_issue,expires_at)
     VALUES(?1,?2,1,'super_admin',?3)`,
    [hashToken(token), ownerId, new Date(Date.now() + 3_600_000).toISOString()],
  );
  const headers = {
    cookie: `tk_session=${token}`,
    origin: config.allowedOrigins[0],
    'x-csrf-token': csrfTokenFor(token, config.outboxEncryptionKey),
  };
  const call = async (method: string, url: string, payload?: unknown) => {
    const response = await app.inject({ method, url, headers, payload: payload as object });
    if (response.statusCode >= 300)
      throw new Error(`${method} ${url} → ${response.statusCode}: ${response.body}`);
    return response.json();
  };

  for (const invoice of realInvoices) {
    await call('POST', '/api/admin/stock-in', {
      supplierName: invoice.supplier.name,
      supplierInvoiceNo: invoice.invoiceNo,
      supplierInvoiceDate: invoice.invoiceDate,
      shippingPaise: invoice.shippingPaise,
      note: `Supplier invoice ${invoice.invoiceNo}`,
      rows: invoice.lines.flatMap((line) =>
        Array.from({ length: line.qty }, () => ({
          name: line.name,
          brand: invoice.brand,
          scale: line.scale,
          purchasePricePaise: line.purchase,
          stickerPricePaise: line.sticker,
          piecesInSet: line.pieces,
        })),
      ),
    });
    // Categories are a best reading of the invoice text; the shop can change them.
    for (const line of invoice.lines) {
      await db.query(
        `INSERT INTO catalogue_categories(id,name,created_by) VALUES(?1,?2,?3) ON CONFLICT (name_key) DO NOTHING`,
        [randomUUID(), line.category, ownerId],
      );
      await db.query(
        `UPDATE catalogue_products SET category_id=(SELECT id FROM catalogue_categories WHERE name_key=lower(trim(?1)))
          WHERE name=?2`,
        [line.category, line.name],
      );
    }
  }

  // A live event (started 10 minutes ago, ends in 2 days) with three pieces at the stall.
  const created = await call('POST', '/api/events', {
    name: demoEvent.name,
    venue: demoEvent.venue,
    startsAt: istLocal(new Date(Date.now() - 10 * 60_000)),
    endsAt: istLocal(new Date(Date.now() + 2 * 86_400_000)),
  });
  const eventId = (created.event ?? created).id as string;
  for (const name of demoEvent.takeOut) {
    const unit = await db.one<{ code: string }>(
      `SELECT u.code FROM inventory_units u JOIN catalogue_products p ON p.id=u.product_id
        WHERE p.name=?1 AND u.state='available' AND u.event_id IS NULL ORDER BY u.code DESC LIMIT 1`,
      [name],
    );
    if (unit)
      await call('POST', `/api/events/${eventId}/scan`, {
        code: unit.code,
        direction: 'out',
        idempotencyKey: randomUUID(),
      });
  }
  await db.query('DELETE FROM identity_sessions WHERE token_hash=?1', [hashToken(token)]);
  await app.close();
}

/** "YYYY-MM-DDTHH:MM" in India time, the format the event form sends. */
function istLocal(date: Date) {
  return new Date(date.getTime() + 330 * 60_000).toISOString().slice(0, 16);
}
