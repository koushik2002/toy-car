// Backup and restore drill: dumps the source database, restores the dump into a separate EMPTY
// database, and proves the copy is complete and usable. Run it after enabling backups and at
// least once a quarter. It only reads the source; it never writes to it.
//
//   SOURCE_DATABASE_URL=postgresql://...  RESTORE_DATABASE_URL=postgresql://.../tinykars_drill \
//   npm run db:restore-drill
//
// Needs pg_dump and pg_restore at the same major version as the server (or newer).
import { execFile } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import pg from 'pg';
import { createApp } from '../server/app.js';
import { migrate } from '../server/migrate.js';

const run = promisify(execFile);
const source = process.env.SOURCE_DATABASE_URL;
const target = process.env.RESTORE_DATABASE_URL;
if (!source || !target) {
  throw new Error(
    'Set SOURCE_DATABASE_URL and RESTORE_DATABASE_URL (an empty, separate database).',
  );
}
const where = (url: string) => {
  const parsed = new URL(url);
  return `${parsed.hostname}:${parsed.port || 5432}${parsed.pathname}`;
};
if (where(source) === where(target))
  throw new Error('The restore target must be a different database.');

// Tables whose rows must survive a restore exactly; money and stock records first.
const checked = [
  'schema_migrations',
  'identity_users',
  'catalogue_products',
  'catalogue_product_images',
  'inventory_units',
  'inventory_movements',
  'commerce_orders',
  'commerce_order_items',
  'commerce_payments',
  'commerce_refunds',
  'commerce_wallet_entries',
  'commerce_loyalty_entries',
  'billing_invoices',
  'billing_invoice_items',
  'billing_invoice_corrections',
  'identity_audit_log',
];

const sourcePool = new pg.Pool({ connectionString: source, max: 2 });
const targetPool = new pg.Pool({ connectionString: target, max: 2 });
const folder = await mkdtemp(join(tmpdir(), 'tinykars-drill-'));
const dumpFile = join(folder, 'tinykars.dump');
try {
  const existing = await targetPool.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema='public'",
  );
  if (existing.rows[0].n) throw new Error('The restore target is not empty; use a fresh database.');

  // Counts are read in the same snapshot pg_dump uses, so an active shop still compares exactly.
  const snapshot = await sourcePool.connect();
  let expected: Record<string, number>;
  let started: number;
  try {
    await snapshot.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const id = (await snapshot.query<{ id: string }>('SELECT pg_export_snapshot() AS id')).rows[0]
      .id;
    expected = {};
    for (const table of checked)
      expected[table] = (
        await snapshot.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)
      ).rows[0].n;
    started = Date.now();
    await run('pg_dump', [
      '--format=custom',
      '--no-owner',
      `--snapshot=${id}`,
      '--file',
      dumpFile,
      source,
    ]);
  } finally {
    await snapshot.query('COMMIT').catch(() => undefined);
    snapshot.release();
  }
  const dumpSeconds = (Date.now() - started) / 1000;
  const size = (await stat(dumpFile)).size;

  const restoreStarted = Date.now();
  await run('pg_restore', ['--no-owner', '--exit-on-error', '--dbname', target, dumpFile]);
  const restoreSeconds = (Date.now() - restoreStarted) / 1000;

  const mismatches: string[] = [];
  for (const table of checked) {
    const actual = (
      await targetPool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)
    ).rows[0].n;
    if (actual !== expected[table])
      mismatches.push(`${table}: expected ${expected[table]}, got ${actual}`);
  }
  // The restored copy must accept the app's migrations unchanged (checksums match) and serve.
  await migrate(targetPool);
  const app = await createApp(targetPool, {
    databaseUrl: target,
    port: 0,
    production: false,
    allowedOrigins: ['http://localhost'],
    publicWebUrl: 'http://localhost',
    outboxEncryptionKey: '0'.repeat(64),
  });
  const ready = await app.inject({ method: 'GET', url: '/api/health/ready' });
  await app.close();
  // Issued invoices must still be protected after a restore.
  let invoicesProtected = true;
  try {
    await targetPool.query('UPDATE billing_invoices SET customer_name=customer_name');
    invoicesProtected =
      (await targetPool.query('SELECT 1 FROM billing_invoices LIMIT 1')).rowCount === 0;
  } catch {
    invoicesProtected = true;
  }

  const report = {
    status:
      mismatches.length || ready.statusCode !== 200 || !invoicesProtected ? 'failed' : 'passed',
    dumpMegabytes: Number((size / 1024 / 1024).toFixed(2)),
    dumpSeconds,
    restoreSeconds,
    rows: expected,
    mismatches,
    restoredApiReady: ready.statusCode === 200,
    invoicesProtected,
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (report.status !== 'passed') process.exitCode = 1;
} finally {
  await rm(folder, { recursive: true, force: true });
  await sourcePool.end();
  await targetPool.end();
}
