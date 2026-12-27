// Identity, sessions, team roles and email outbox (D1)
// Ported from server/integration.test.ts (PostgreSQL) to run against a local D1 database in
// Miniflare. Each file gets a fresh database with every migration applied.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from './app.js';
import { decryptPayload, hashToken } from './identity/security.js';
import { hashPassword } from './identity/passwords.js';
import { pruneIdentity, sendPendingEmails } from './notifications/worker.js';
import type { ServerConfig } from './config.js';
import type { Db } from './db/d1.js';
import { r2BindingStore, type R2BucketLike } from './platform/files.js';
import { createTestDatabase } from './test-support/d1.js';
import { registerRazorpayWebhook } from './commerce/webhook.js';
import { sendOrderConfirmations } from './commerce/notification-worker.js';
import { expirePendingCheckouts } from './commerce/checkout.js';

// D1 serialises writes but requests still interleave, so these run truly at the same time.
const simultaneously = <T>(tasks: (() => Promise<T>)[]): Promise<T[]> =>
  Promise.all(tasks.map((task) => task()));

describe('Identity, sessions, team roles and email outbox (D1)', () => {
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
  const email = `buyer-${randomUUID()}@example.com`;

  beforeAll(async () => {
    harness = await createTestDatabase();
    pool = harness.db;
    app = await createApp(pool, config, { files: r2BindingStore(harness.env.FILES as R2BucketLike) });
  }, 60000);
  afterAll(async () => {
    await app?.close();
    await harness?.dispose();
    vi.unstubAllGlobals();
  });

  it('requires email verification, protects sessions, and revokes reset sessions', async () => {
    const password = 'a secure passphrase 123';
    const register = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      headers: origin,
      payload: { name: 'Buyer', email, password, role: 'admin' },
    });
    expect(register.statusCode).toBe(400);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/register',
          headers: origin,
          payload: { name: 'Buyer', email, password },
        })
      ).statusCode,
    ).toBe(202);
    const user = await pool.query<{ role: string }>(
      'SELECT role FROM identity_users WHERE email=$1',
      [email],
    );
    expect(user.rows[0].role).toBe('customer');
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          headers: origin,
          payload: { email, password },
        })
      ).statusCode,
    ).toBe(403);
    const mail = await pool.query<{ encrypted_payload: string }>(
      "SELECT encrypted_payload FROM identity_outbox WHERE kind='verify_email' ORDER BY created_at DESC LIMIT 1",
    );
    const verifyUrl = new URL(
      decryptPayload(mail.rows[0].encrypted_payload, config.outboxEncryptionKey).url,
    );
    const verifyToken = new URLSearchParams(verifyUrl.hash.slice(1)).get('token');
    expect(verifyToken).toBeTruthy();
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/verify-email',
          headers: origin,
          payload: { token: verifyToken },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/verify-email',
          headers: origin,
          payload: { token: verifyToken },
        })
      ).statusCode,
    ).toBe(400);
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: origin,
      payload: { email, password },
    });
    expect(login.statusCode).toBe(200);
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const csrf = login.json().csrfToken;
    expect(
      (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).json().user
        .email,
    ).toBe(email);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/logout',
          headers: { ...origin, cookie },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/forgot-password',
          headers: origin,
          payload: { email },
        })
      ).statusCode,
    ).toBe(202);
    const resetMail = await pool.query<{ encrypted_payload: string }>(
      "SELECT encrypted_payload FROM identity_outbox WHERE kind='reset_password' ORDER BY created_at DESC LIMIT 1",
    );
    const resetUrl = new URL(
      decryptPayload(resetMail.rows[0].encrypted_payload, config.outboxEncryptionKey).url,
    );
    const resetToken = new URLSearchParams(resetUrl.hash.slice(1)).get('token');
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/reset-password',
          headers: origin,
          payload: { token: resetToken, password: 'a new secure passphrase 456' },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/reset-password',
          headers: origin,
          payload: { token: resetToken, password: 'another password 789' },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).json().user,
    ).toBeNull();
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          headers: origin,
          payload: { email, password },
        })
      ).statusCode,
    ).toBe(401);
    const freshLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: origin,
      payload: { email, password: 'a new secure passphrase 456' },
    });
    expect(freshLogin.statusCode).toBe(200);
    const freshCookie = String(freshLogin.headers['set-cookie']).split(';')[0];
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/logout',
          headers: { ...origin, cookie: freshCookie, 'x-csrf-token': freshLogin.json().csrfToken },
          payload: {},
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: freshCookie } })
      ).json().user,
    ).toBeNull();
    expect(csrf).toMatch(/^[a-f0-9]{64}$/);
  });

  it('rejects expired verification links and signs team members in with a password', async () => {
    const another = `staff-${randomUUID()}@example.com`;
    const password = 'a long unique passphrase 345';
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/register',
          headers: origin,
          payload: { name: 'Another Buyer', email: another, password },
        })
      ).statusCode,
    ).toBe(202);
    const result = await pool.query<{ encrypted_payload: string; token_hash: string }>(
      `SELECT o.encrypted_payload,t.token_hash FROM identity_outbox o
      JOIN identity_tokens t ON o.event_key=t.purpose || ':' || t.token_hash JOIN identity_users u ON u.id=t.user_id WHERE u.email=$1`,
      [another],
    );
    const link = new URL(
      decryptPayload(result.rows[0].encrypted_payload, config.outboxEncryptionKey).url,
    );
    const token = new URLSearchParams(link.hash.slice(1)).get('token');
    await pool.query(
      "UPDATE identity_tokens SET expires_at=now()-interval '1 second' WHERE token_hash=$1",
      [result.rows[0].token_hash],
    );
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/verify-email',
          headers: origin,
          payload: { token },
        })
      ).statusCode,
    ).toBe(400);
    await pool.query(
      "UPDATE identity_users SET email_verified_at=now(),role='admin' WHERE email=$1",
      [another],
    );
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          headers: origin,
          payload: { email: another, password },
        })
      ).statusCode,
    ).toBe(200);
  });

  it('signs an admin in with a password and invalidates role-changed sessions', async () => {
    const adminEmail = `admin-${randomUUID()}@example.com`;
    const password = 'a long administrator password 123';
    const id = randomUUID();
    const hash = await argon2.hash(password, { type: argon2.argon2id });
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
      VALUES ($1,'Test Admin',$2,$3,'admin',now())`,
      [id, adminEmail, hash],
    );
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          headers: origin,
          payload: { email: adminEmail, password: 'not the right password' },
        })
      ).statusCode,
    ).toBe(401);
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: origin,
      payload: { email: adminEmail, password },
    });
    expect(login.statusCode).toBe(200);
    expect(login.json().user.role).toBe('admin');
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    expect(
      (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).json().user
        .role,
    ).toBe('admin');
    await pool.query("UPDATE identity_users SET role='customer' WHERE id=$1", [id]);
    expect(
      (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).json().user,
    ).toBeNull();
  });

  it('lets only the super admin assign a team role and signs the person out', async () => {
    const adminEmail = `owner-${randomUUID()}@example.com`;
    const adminId = randomUUID();
    const candidateEmail = `staff-${randomUUID()}@example.com`;
    const candidateId = randomUUID();
    const password = 'a long role test password 123';
    const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
    await pool.query(
      `INSERT INTO identity_users(id,name,email,password_hash,role,email_verified_at)
      VALUES($1,'Owner',$2,$3,'super_admin',now()),($4,'Staff Candidate',$5,$3,'customer',now())`,
      [adminId, adminEmail, passwordHash, candidateId, candidateEmail],
    );
    const adminLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: origin,
      payload: { email: adminEmail, password },
    });
    expect(adminLogin.statusCode).toBe(200);
    const adminHeaders = {
      ...origin,
      cookie: String(adminLogin.headers['set-cookie']).split(';')[0],
      'x-csrf-token': adminLogin.json().csrfToken,
    };
    const candidateLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: origin,
      payload: { email: candidateEmail, password },
    });
    expect(candidateLogin.statusCode).toBe(200);
    const candidateCookie = String(candidateLogin.headers['set-cookie']).split(';')[0];
    const candidateHeaders = {
      ...origin,
      cookie: candidateCookie,
      'x-csrf-token': candidateLogin.json().csrfToken,
    };
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/admin/users/assign-role',
          headers: candidateHeaders,
          payload: { email: candidateEmail, role: 'admin' },
        })
      ).statusCode,
    ).toBe(403);
    const assigned = await app.inject({
      method: 'POST',
      url: '/api/admin/users/assign-role',
      headers: adminHeaders,
      payload: { email: candidateEmail, role: 'staff' },
    });
    expect(assigned.statusCode).toBe(200);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          headers: { cookie: candidateCookie },
        })
      ).json().user,
    ).toBeNull();
    const again = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: origin,
      payload: { email: candidateEmail, password },
    });
    expect(again.json().user.role).toBe('staff');
  });

  it('sends the encrypted outbox with stable provider idempotency keys', async () => {
    const deliverTo = `deliver-${randomUUID()}@example.com`;
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/register',
          headers: origin,
          payload: {
            name: 'Delivery Test',
            email: deliverTo,
            password: 'a long delivery password 123',
          },
        })
      ).statusCode,
    ).toBe(202);
    const job = await pool.query<{ id: string }>(
      `SELECT o.id FROM identity_outbox o
      JOIN identity_tokens t ON o.event_key=t.purpose || ':' || t.token_hash
      JOIN identity_users u ON u.id=t.user_id WHERE u.email=$1`,
      [deliverTo],
    );
    const calls: { headers: Headers; body: string }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, options: RequestInit) => {
        calls.push({ headers: new Headers(options.headers), body: String(options.body) });
        return new Response(JSON.stringify({ id: 'email_test_1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );
    expect(await sendPendingEmails(pool, config)).toBeGreaterThan(0);
    expect(calls[0].headers.get('Idempotency-Key')).toMatch(/^[a-f0-9-]{36}$/);
    expect(calls.some((call) => call.body.includes(deliverTo))).toBe(true);
    const sent = await pool.query<{ status: string; encrypted_payload: string }>(
      'SELECT status,encrypted_payload FROM identity_outbox WHERE id=$1',
      [job.rows[0].id],
    );
    expect(sent.rows[0]).toEqual({ status: 'sent', encrypted_payload: '' });
    const inactive = await pool.query<{ encrypted_payload: string }>(
      "SELECT encrypted_payload FROM identity_outbox WHERE last_error='action_link_inactive'",
    );
    expect(inactive.rowCount).toBeGreaterThan(0);
    expect(inactive.rows.every((row) => row.encrypted_payload === '')).toBe(true);
  });

  it('retains encrypted failed mail for a bounded retry with the same provider key', async () => {
    const retryTo = `retry-${randomUUID()}@example.com`;
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/register',
          headers: origin,
          payload: { name: 'Retry Test', email: retryTo, password: 'a long retry password 123' },
        })
      ).statusCode,
    ).toBe(202);
    const job = await pool.query<{ id: string }>(
      `SELECT o.id FROM identity_outbox o
      JOIN identity_tokens t ON o.event_key=t.purpose || ':' || t.token_hash
      JOIN identity_users u ON u.id=t.user_id WHERE u.email=$1`,
      [retryTo],
    );
    const id = job.rows[0].id;
    const keys: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, options: RequestInit) => {
        keys.push(new Headers(options.headers).get('Idempotency-Key') || '');
        return new Response('{}', {
          status: keys.length === 1 ? 503 : 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );
    expect(await sendPendingEmails(pool, config)).toBe(1);
    const failed = await pool.query<{
      status: string;
      attempts: number;
      last_error: string;
      encrypted_payload: string;
    }>('SELECT status,attempts,last_error,encrypted_payload FROM identity_outbox WHERE id=$1', [
      id,
    ]);
    expect(failed.rows[0]).toMatchObject({
      status: 'pending',
      attempts: 1,
      last_error: 'provider_http_503',
    });
    expect(failed.rows[0].encrypted_payload).not.toBe('');
    await pool.query('UPDATE identity_outbox SET available_at=now() WHERE id=$1', [id]);
    expect(await sendPendingEmails(pool, config)).toBe(1);
    expect(keys).toEqual([id, id]);
    const sent = await pool.query<{ status: string; encrypted_payload: string }>(
      'SELECT status,encrypted_payload FROM identity_outbox WHERE id=$1',
      [id],
    );
    expect(sent.rows[0]).toEqual({ status: 'sent', encrypted_payload: '' });
  });

  it('erases stale account-link payloads and expired attempt buckets', async () => {
    const id = randomUUID();
    const key = randomBytes(32).toString('hex');
    await pool.query(
      `INSERT INTO identity_outbox(id,event_key,kind,encrypted_payload,created_at)
      VALUES ($1,$2,'verify_email','encrypted-old-link',now()-interval '8 days')`,
      [id, `old:${id}`],
    );
    await pool.query(
      `INSERT INTO identity_throttle(key_hash,window_start)
      VALUES ($1,now()-interval '2 days')`,
      [key],
    );
    await pruneIdentity(pool);
    const old = await pool.query<{ status: string; encrypted_payload: string }>(
      'SELECT status,encrypted_payload FROM identity_outbox WHERE id=$1',
      [id],
    );
    expect(old.rows[0]).toEqual({ status: 'failed', encrypted_payload: '' });
    expect(
      (await pool.query('SELECT 1 FROM identity_throttle WHERE key_hash=$1', [key])).rowCount,
    ).toBe(0);
  });
});
