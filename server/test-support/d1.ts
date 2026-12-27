// A fresh local D1 database for tests, running in Miniflare (workerd's real SQLite and D1
// batch semantics), with every migration applied.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getPlatformProxy } from 'wrangler';
import { Db, type D1Like } from '../db/d1.js';
import type { R2BucketLike } from '../platform/files.js';
import { applyMigrations } from '../db/migrations.js';

const configPath = new URL('./wrangler.test.jsonc', import.meta.url).pathname;

export async function createTestDatabase() {
  const persistTo = await mkdtemp(join(tmpdir(), 'tinykars-d1-'));
  const proxy = await getPlatformProxy<{ DB: D1Like; FILES: R2BucketLike }>({
    configPath,
    persist: { path: persistTo },
  });
  const db = new Db(proxy.env.DB);
  await applyMigrations(db);
  return {
    db,
    env: proxy.env,
    persistTo,
    async dispose() {
      await proxy.dispose();
      await rm(persistTo, { recursive: true, force: true });
    },
  };
}
