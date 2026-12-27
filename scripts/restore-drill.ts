// Backup and restore drill for D1. Exports the source database to an SQL file with Wrangler,
// restores it into a separate EMPTY local database, and proves the copy is complete and usable
// (same row count in every table, the app starts on it, accounts are there). It only reads the
// source; it never writes to it. Run after any schema change and at least once a quarter.
//
//   npm run db:restore-drill                  # source = the local demo database
//   npm run db:restore-drill -- --remote      # source = tiny-kars-staging-d1 on Cloudflare
//
// For a real recovery on Cloudflare, prefer D1 Time Travel (any minute in the last 30 days):
// see docs/d1-runbook.md.
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { getPlatformProxy } from 'wrangler';
import { createApp } from '../server/app.js';
import { orderBackup } from './d1-order-backup.js';
import { Db, type D1Like } from '../server/db/d1.js';

const run = promisify(execFile);
const remote = process.argv.includes('--remote');
const wrangler = resolve('node_modules/wrangler/bin/wrangler.js');
const work = await mkdtemp(join(tmpdir(), 'tiny-kars-drill-'));
const dump = join(work, 'backup.sql');
const restoreDir = join(work, 'restored');

try {
  // 1. Export (read-only on the source). Wrangler exports local databases only from a
  // project's default state folder, so a local source is first copied into a scratch project.
  if (remote) {
    await run(
      process.execPath,
      [
        wrangler,
        'd1',
        'export',
        'tiny-kars-staging-d1',
        '--remote',
        '--config',
        'wrangler.jsonc',
        '--output',
        dump,
      ],
      { maxBuffer: 64 * 1024 * 1024 },
    );
  } else {
    const project = join(work, 'source');
    await mkdir(join(project, '.wrangler'), { recursive: true });
    await cp(
      resolve(process.env.LOCAL_DATABASE_DIR || '.local/client-demo-d1'),
      join(project, '.wrangler', 'state'),
      {
        recursive: true,
      },
    );
    await cp(resolve('wrangler.dev.jsonc'), join(project, 'wrangler.jsonc'));
    await run(
      process.execPath,
      [wrangler, 'd1', 'export', 'tiny-kars-local', '--local', '--output', dump],
      {
        cwd: project,
        maxBuffer: 64 * 1024 * 1024,
      },
    );
  }
  const size = (await stat(dump)).size;
  if (size < 1000) throw new Error('The backup file is unexpectedly small.');

  // 2. Restore into an empty, separate local database (tables, then rows, then rules).
  const ordered = join(work, 'restore.sql');
  await writeFile(ordered, orderBackup(await readFile(dump, 'utf8')));
  await run(
    process.execPath,
    [
      wrangler,
      'd1',
      'execute',
      'tiny-kars-test',
      '--local',
      '--config',
      'server/test-support/wrangler.test.jsonc',
      '--persist-to',
      restoreDir,
      '--file',
      ordered,
      '--yes',
    ],
    { maxBuffer: 64 * 1024 * 1024 },
  );

  // 3. Prove it: every table's row count matches the export, and the app works on the copy.
  const proxy = await getPlatformProxy<{ DB: D1Like }>({
    configPath: resolve('server/test-support/wrangler.test.jsonc'),
    persist: { path: join(restoreDir, 'v3') },
  });
  try {
    const db = new Db(proxy.env.DB);
    const tables = (
      await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
      )
    ).rows.map((row) => row.name);
    const counts: Record<string, number> = {};
    for (const table of tables)
      counts[table] = (await db.one<{ n: number }>(`SELECT count(*) AS n FROM "${table}"`))!.n;
    const expected = await exportedRowCounts(dump);
    for (const [table, rows] of Object.entries(expected)) {
      if (table.startsWith('sqlite_') || table.startsWith('_cf_')) continue;
      if (counts[table] !== rows)
        throw new Error(`${table}: backup has ${rows} rows, restore has ${counts[table]}`);
    }
    const app = await createApp(db, {
      production: false,
      allowedOrigins: ['http://127.0.0.1:5173'],
      publicWebUrl: 'http://127.0.0.1:5173',
      outboxEncryptionKey: '33'.repeat(32),
    });
    const ready = await app.inject({ method: 'GET', url: '/api/health/ready' });
    await app.close();
    if (ready.statusCode !== 200) throw new Error('The app could not start on the restored copy.');
    process.stdout.write(
      `Restore drill passed: ${tables.length} tables, ${counts.identity_users ?? 0} accounts, ` +
        `${counts.inventory_units ?? 0} pieces, ${counts.billing_invoices ?? 0} bills restored from a ${Math.round(size / 1024)} KB backup.\n`,
    );
  } finally {
    await proxy.dispose();
  }
} finally {
  await rm(work, { recursive: true, force: true });
}

/** Rows per table in a Wrangler export (one INSERT statement per row). */
async function exportedRowCounts(file: string) {
  const counts: Record<string, number> = {};
  for (const match of (await readFile(file, 'utf8')).matchAll(/^INSERT INTO "?(\w+)"?/gm))
    counts[match[1]] = (counts[match[1]] ?? 0) + 1;
  return counts;
}
