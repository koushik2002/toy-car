// Runs Tiny Kars locally the way Cloudflare runs it: the real Worker (server/worker.ts) in
// workerd via `wrangler dev`, a local D1 database and R2 bucket, and the Vite dev server for the
// React app. The database lives in LOCAL_DATABASE_DIR (kept between runs) or a temporary folder.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { getPlatformProxy } from 'wrangler';
import { Db, type D1Like } from '../server/db/d1.js';
import { r2BindingStore, type R2BucketLike } from '../server/platform/files.js';
import { localReviewPassword } from './local-review-accounts.js';
import { seedDemo, sellerEmail } from './demo-seed.js';

// The client demo starts with the shop's real stock; tests and reviews use the sample cars.
const realCatalogue = process.env.REAL_CATALOGUE === '1';
if (process.env.NODE_ENV === 'production')
  throw new Error(
    'Local review must use its isolated database; remove production environment settings.',
  );

const apiPort = Number(process.env.LOCAL_API_PORT || 3001);
const webPort = Number(process.env.LOCAL_WEB_PORT || 5173);
const configPath = resolve('wrangler.dev.jsonc');
const keepData = Boolean(process.env.LOCAL_DATABASE_DIR?.trim());
const persistTo = keepData
  ? resolve(process.env.LOCAL_DATABASE_DIR!.trim())
  : await mkdtemp(join(tmpdir(), 'tinykars-local-'));
await mkdir(persistTo, { recursive: true });

const vars: Record<string, string> = {
  PUBLIC_BROWSING: process.env.PUBLIC_BROWSING ?? '0',
  PUBLIC_WEB_URL: `http://127.0.0.1:${webPort}`,
  ALLOWED_ORIGINS: `http://127.0.0.1:${webPort}`,
};

// 1. Migrate and seed through the same local database files wrangler dev will use.
{
  const proxy = await getPlatformProxy<{ DB: D1Like; FILES: R2BucketLike }>({
    configPath,
    persist: { path: join(persistTo, 'v3') },
  });
  try {
    await seedDemo(
      new Db(proxy.env.DB),
      {
        NODE_ENV: 'development',
        OUTBOX_ENCRYPTION_KEY: '11'.repeat(32),
        PAYMENT_TEST_MODE: '1',
        ...vars,
      },
      { real: realCatalogue, files: r2BindingStore(proxy.env.FILES) },
    );
  } finally {
    await proxy.dispose();
  }
}

// 2. The API: the real Worker in workerd.
const wrangler = spawn(
  process.execPath,
  [
    'node_modules/wrangler/bin/wrangler.js',
    'dev',
    '--config',
    configPath,
    '--persist-to',
    persistTo,
    '--ip',
    '127.0.0.1',
    '--port',
    String(apiPort),
    '--test-scheduled',
    '--log-level',
    'warn',
    ...Object.entries(vars).flatMap(([key, value]) => ['--var', `${key}:${value}`]),
  ],
  { stdio: 'inherit', env: process.env },
);

// 3. Background jobs: Cloudflare runs them every minute; locally every 15 seconds.
const tick = setInterval(() => {
  void fetch(`http://127.0.0.1:${apiPort}/__scheduled?cron=*+*+*+*+*`).catch(() => undefined);
}, 15_000);
tick.unref();

// 4. The React app, with /api proxied to the Worker.
const vite: ChildProcess = spawn(
  process.execPath,
  [
    'node_modules/vite/bin/vite.js',
    '--host',
    '127.0.0.1',
    '--port',
    String(webPort),
    '--strictPort',
  ],
  { env: { ...process.env, VITE_API_PROXY: `http://127.0.0.1:${apiPort}` }, stdio: 'inherit' },
);

process.stdout.write(`
Tiny Kars is running locally on the Cloudflare runtime (Workers + D1 + R2).
Website: http://127.0.0.1:${webPort}
Billing: http://127.0.0.1:${webPort}/billing
Seller email: ${sellerEmail}
Customer email: collector@tinykars.local
Super admin email: superadmin@tinykars.local
Admin email: admin@tinykars.local
Delivery staff email: staff@tinykars.local
Password: ${localReviewPassword}

Data: ${keepData ? `kept in ${persistTo}` : 'temporary (erased when you stop)'}.
${realCatalogue ? "Stock: the shop's real invoices (7536 and HWZ-2412-01) and a live demo event." : 'Stock: the 60 sample cars.'}
Razorpay, email and WhatsApp stay disabled until real provider credentials are configured.
Press Ctrl+C to stop.

`);

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(tick);
  vite.kill('SIGTERM');
  wrangler.kill('SIGTERM');
  if (!keepData) await rm(persistTo, { recursive: true, force: true }).catch(() => undefined);
}
process.once('SIGINT', () => void stop().finally(() => process.exit(0)));
process.once('SIGTERM', () => void stop().finally(() => process.exit(0)));
vite.once('exit', () => void stop().finally(() => process.exit(0)));
wrangler.once('exit', () => void stop().finally(() => process.exit(0)));
