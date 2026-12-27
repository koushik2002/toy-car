import { describe, expect, it } from 'vitest';
import type { Db } from './db/d1.js';
import { createApp } from './app.js';
import { readConfig } from './config.js';

// The health route never queries the database, so none is needed.
const pool = {} as Db;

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
