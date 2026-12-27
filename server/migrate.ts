import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { readConfig } from './config.js';

const migrations = [
  new URL('./identity/schema.sql', import.meta.url),
  new URL('./catalogue/schema.sql', import.meta.url),
  new URL('./identity/002_mfa.sql', import.meta.url),
  new URL('./catalogue/002_operations.sql', import.meta.url),
  new URL('./identity/003_roles.sql', import.meta.url),
  new URL('./commerce/001_orders.sql', import.meta.url),
  new URL('./catalogue/003_series_codes.sql', import.meta.url),
  new URL('./commerce/002_shipping.sql', import.meta.url),
  new URL('./commerce/003_vouchers.sql', import.meta.url),
  new URL('./commerce/004_payment_events.sql', import.meta.url),
  new URL('./commerce/005_notifications.sql', import.meta.url),
  new URL('./commerce/006_checkout.sql', import.meta.url),
  new URL('./commerce/007_finance.sql', import.meta.url),
  new URL('./commerce/008_whatsapp.sql', import.meta.url),
  new URL('./billing/001_billing.sql', import.meta.url),
  new URL('./commerce/009_storefront.sql', import.meta.url),
  new URL('./catalogue/004_variants.sql', import.meta.url),
  new URL('./catalogue/005_backend_admin.sql', import.meta.url),
  new URL('./commerce/010_end_to_end.sql', import.meta.url),
  new URL('./billing/002_seller_portal.sql', import.meta.url),
  new URL('./billing/003_test_payment_snapshot.sql', import.meta.url),
  new URL('./commerce/011_payment_reviews.sql', import.meta.url),
  new URL('./catalogue/006_scan_codes.sql', import.meta.url),
  new URL('./catalogue/007_catalogue_grid.sql', import.meta.url),
  new URL('./billing/004_split_payments_drafts.sql', import.meta.url),
  new URL('./events/001_events.sql', import.meta.url),
  new URL('./purchases/001_purchases.sql', import.meta.url),
  new URL('./billing/005_bill_edits.sql', import.meta.url),
  new URL('./events/002_event_announcement.sql', import.meta.url),
  new URL('./purchases/002_stock_in.sql', import.meta.url),
  new URL('./catalogue/008_stock_sheet.sql', import.meta.url),
  new URL('./catalogue/009_label_templates.sql', import.meta.url),
  new URL('./billing/006_billing_desk.sql', import.meta.url),
  new URL('./events/003_event_times.sql', import.meta.url),
  new URL('./catalogue/010_piece_skus.sql', import.meta.url),
];

async function applyMigrations(client: pg.PoolClient, atomic = false) {
  await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name text PRIMARY KEY, checksum char(64) NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  for (const source of migrations) {
    const name = fileURLToPath(source).split('/').slice(-2).join('/');
    const sql = await readFile(source, 'utf8');
    const checksum = createHash('sha256').update(sql).digest('hex');
    const prior = await client.query<{ checksum: string }>(
      'SELECT checksum FROM schema_migrations WHERE name=$1',
      [name],
    );
    if (prior.rowCount) {
      if (prior.rows[0].checksum !== checksum)
        throw new Error(`Migration changed after application: ${name}`);
      continue;
    }
    if (!atomic) await client.query('BEGIN');
    try {
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (name,checksum) VALUES ($1,$2)', [
        name,
        checksum,
      ]);
      if (!atomic) await client.query('COMMIT');
    } catch (error) {
      if (!atomic) await client.query('ROLLBACK');
      throw new Error(`Migration failed: ${name}`, { cause: error });
    }
  }
}

// One-time staging cutover for PR #3. The legacy branch used billing_events and
// an incompatible migration chain. Preserve the entire old schema and restore
// login identities and compatible shop settings in the same transaction.
async function recoverLegacyStaging(client: pg.PoolClient) {
  if (process.env.PUBLIC_WEB_URL !== 'https://staging.tinykars.com') return false;
  const legacy = await client.query(`SELECT to_regclass('public.schema_migrations') AS history`);
  if (!legacy.rows[0].history) return false;
  const marker = await client.query(`SELECT name FROM public.schema_migrations
    WHERE name='billing/004_events.sql'`);
  if (!marker.rowCount) return false;

  await client.query('BEGIN');
  try {
    await client.query('ALTER SCHEMA public RENAME TO tinykars_legacy_staging_20261227');
    await client.query('CREATE SCHEMA public');
    await client.query('SET LOCAL search_path TO public');
    await applyMigrations(client, true);
    await client.query(`INSERT INTO identity_users
      (id,name,email,password_hash,role,email_verified_at,disabled_at,auth_version,created_at,updated_at,phone)
      SELECT id,name,email,password_hash,role,email_verified_at,disabled_at,auth_version,created_at,updated_at,phone
      FROM tinykars_legacy_staging_20261227.identity_users`);
    await client.query(`INSERT INTO identity_mfa (user_id,secret_ciphertext,last_counter,created_at)
      SELECT user_id,secret_ciphertext,last_counter,created_at
      FROM tinykars_legacy_staging_20261227.identity_mfa`);
    await client.query(`INSERT INTO billing_settings
      (id,legal_name,gstin,invoice_prefix,default_tax_bps,active,created_by,created_at,activated_at)
      SELECT id,legal_name,gstin,invoice_prefix,default_tax_bps,active,created_by,created_at,activated_at
      FROM tinykars_legacy_staging_20261227.billing_settings`);
    await client.query(`INSERT INTO commerce_shipping_policies
      (id,mode,base_paise,free_above_paise,postcode_rates,active,created_by,created_at,activated_at)
      SELECT id,mode,base_paise,free_above_paise,postcode_rates,active,created_by,created_at,activated_at
      FROM tinykars_legacy_staging_20261227.commerce_shipping_policies`);
    await client.query('COMMIT');
    console.info('Legacy staging schema archived; new schema and existing accounts are ready.');
    return true;
  } catch (error) {
    await client.query('ROLLBACK');
    throw new Error('Legacy staging schema cutover failed; original schema retained', {
      cause: error,
    });
  }
}

export async function migrate(pool: pg.Pool) {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(98701027)');
    if (!(await recoverLegacyStaging(client))) await applyMigrations(client);
  } finally {
    await client.query('SELECT pg_advisory_unlock(98701027)');
    client.release();
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const pool = new pg.Pool({ connectionString: readConfig().databaseUrl });
  migrate(pool)
    .then(() => console.log('Migrations applied.'))
    .finally(() => pool.end());
}
