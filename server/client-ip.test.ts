import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from './app.js';
import { readConfig } from './config.js';

// The pool is never queried by the health route, so no database is needed.
const pool = new pg.Pool({ connectionString: 'postgresql://127.0.0.1:1/unused' });
afterAll(() => pool.end());

async function remaining(app: Awaited<ReturnType<typeof createApp>>, forwardedFor: string) {
  const response = await app.inject({
    method: 'GET',
    url: '/api/health/live',
    headers: { 'x-forwarded-for': forwardedFor },
  });
  return Number(response.headers['x-ratelimit-remaining']);
}

describe('rate limits key on a client IP visitors cannot forge', () => {
  const base = {
    DATABASE_URL: 'postgresql://127.0.0.1:1/unused',
    OUTBOX_ENCRYPTION_KEY: '11'.repeat(32),
  };
  it('ignores X-Forwarded-For when no proxy is configured', async () => {
    const app = await createApp(pool, readConfig(base));
    try {
      const first = await remaining(app, '203.0.113.1');
      // A different forged address must not get a fresh allowance.
      expect(await remaining(app, '203.0.113.2')).toBe(first - 1);
    } finally {
      await app.close();
    }
  });
  it('reads the address the trusted proxy appended, not what the visitor prepended', async () => {
    const app = await createApp(pool, readConfig({ ...base, TRUST_PROXY_HOPS: '1' }));
    try {
      const first = await remaining(app, 'forged-1, 198.51.100.7');
      expect(await remaining(app, 'forged-2, 198.51.100.7')).toBe(first - 1);
      // A genuinely different shopper has their own allowance.
      expect(await remaining(app, '198.51.100.8')).toBe(first);
    } finally {
      await app.close();
    }
  });
});
