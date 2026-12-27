// Proves data survives a restart of the Cloudflare runtime: writes through the app into a local
// D1 database, shuts workerd down completely, starts a new one on the same files and reads the
// data back through the app. Run: npm run verify:persistence
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { getPlatformProxy } from 'wrangler';
import { createApp } from '../server/app.js';
import type { ServerConfig } from '../server/config.js';
import { Db, type D1Like } from '../server/db/d1.js';
import { applyMigrations } from '../server/db/migrations.js';
import { hashPassword } from '../server/identity/passwords.js';
import { csrfTokenFor, hashToken } from '../server/identity/security.js';

const dataDir = await mkdtemp(join(tmpdir(), 'tiny-kars-persistence-'));
const config: ServerConfig = {
  production: false,
  allowedOrigins: ['http://127.0.0.1:5173'],
  publicWebUrl: 'http://127.0.0.1:5173',
  outboxEncryptionKey: '22'.repeat(32),
};
const ownerId = randomUUID();
const token = randomBytes(32).toString('base64url');

async function open() {
  const proxy = await getPlatformProxy<{ DB: D1Like }>({
    configPath: resolve('server/test-support/wrangler.test.jsonc'),
    persist: { path: dataDir },
  });
  const db = new Db(proxy.env.DB);
  await applyMigrations(db);
  const app = await createApp(db, config);
  const ready = await app.inject({ method: 'GET', url: '/api/health/ready' });
  if (ready.statusCode !== 200) throw new Error(`Readiness failed: ${ready.body}`);
  return { proxy, db, app };
}
const headers = {
  cookie: `tk_session=${token}`,
  origin: config.allowedOrigins[0],
  'x-csrf-token': csrfTokenFor(token, config.outboxEncryptionKey),
};

try {
  // First run: an owner account, a session, and a stock-in through the API.
  const first = await open();
  await first.db.query(
    `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at) VALUES(?1,'Owner',?2,?3,'super_admin',?4)`,
    [
      ownerId,
      `owner-${ownerId}@example.com`,
      await hashPassword('persistence check password'),
      new Date().toISOString(),
    ],
  );
  await first.db.query(
    `INSERT INTO identity_sessions(token_hash,user_id,auth_version,role_at_issue,expires_at) VALUES(?1,?2,1,'super_admin',?3)`,
    [hashToken(token), ownerId, new Date(Date.now() + 3_600_000).toISOString()],
  );
  const stockIn = await first.app.inject({
    method: 'POST',
    url: '/api/admin/stock-in',
    headers,
    payload: {
      supplierName: 'Persistence Supplier',
      rows: [
        {
          name: 'Persistence Car',
          brand: 'Tiny Kars',
          purchasePricePaise: 50000,
          stickerPricePaise: 80000,
        },
      ],
    },
  });
  if (stockIn.statusCode >= 300) throw new Error(`Stock in failed: ${stockIn.body}`);
  const before = await first.db.one<{ code: string }>(
    `SELECT u.code FROM inventory_units u JOIN catalogue_products p ON p.id=u.product_id WHERE p.name='Persistence Car'`,
  );
  await first.app.close();
  await first.proxy.dispose(); // workerd stops; only the files on disk remain

  // Second run: a new runtime on the same files.
  const second = await open();
  const after = await second.db.one<{ code: string }>(
    `SELECT u.code FROM inventory_units u JOIN catalogue_products p ON p.id=u.product_id WHERE p.name='Persistence Car'`,
  );
  const sheet = await second.app.inject({
    method: 'GET',
    url: `/api/admin/stock-sheet?q=${before?.code}`,
    headers,
  });
  await second.app.close();
  await second.proxy.dispose();
  if (before?.code === undefined || after?.code !== before.code)
    throw new Error('The piece did not survive the restart.');
  if (sheet.statusCode !== 200 || !sheet.body.includes(before.code))
    throw new Error(`The session or stock sheet did not survive the restart: ${sheet.statusCode}`);
  process.stdout.write(
    `Persistence check passed: piece ${before.code} and the signed-in session survived a full restart.\n`,
  );
} finally {
  await rm(dataDir, { recursive: true, force: true });
}
