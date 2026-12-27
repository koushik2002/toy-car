import { randomUUID } from 'node:crypto';
import {
  assertChanges,
  assertThat,
  BusinessRuleError,
  sql,
  type Db,
  type Statement,
} from '../db/d1.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from '../http/framework.js';
import type { Schema } from '../http/schema.js';
import { hashPassword, verifyPassword } from './passwords.js';
import { csrfTokenFor, encryptPayload, hashToken, newToken, tokenMatches } from './security.js';

export interface IdentityConfig {
  emailPasswordEnabled: boolean;
  production: boolean;
  allowedOrigins: string[];
  publicWebUrl: string;
  outboxEncryptionKey: string;
}

export type IdentityRole = 'customer' | 'seller' | 'staff' | 'admin' | 'super_admin';
export interface IdentityUser {
  id: string;
  name: string;
  email: string;
  role: IdentityRole;
  emailVerified: boolean;
}

interface UserRow {
  id: string;
  name: string;
  email: string;
  role: IdentityRole;
  email_verified_at: string | null;
  disabled_at: string | null;
  password_hash: string;
  auth_version: number;
}

export const SESSION_COOKIE = 'tk_session';
const SESSION_SECONDS = 60 * 60 * 24 * 7;
const passwordSchema = { type: 'string', minLength: 12, maxLength: 128 } as const;
const emailSchema = {
  type: 'string',
  minLength: 3,
  maxLength: 254,
  pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$',
} as const;
const tokenSchema = { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' } as const;
const messageResponse: Schema = {
  type: 'object',
  required: ['message'],
  properties: { message: { type: 'string' } },
};
const sessionResponse: Schema = {
  type: 'object',
  required: ['user', 'csrfToken'],
  properties: {
    user: {
      anyOf: [
        { type: 'null' },
        {
          type: 'object',
          required: ['id', 'name', 'email', 'role', 'emailVerified'],
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            email: { type: 'string' },
            role: { type: 'string', enum: ['customer', 'seller', 'staff', 'admin', 'super_admin'] },
            emailVerified: { type: 'boolean' },
          },
        },
      ],
    },
    csrfToken: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  },
};

function exposeUser(row: UserRow): IdentityUser {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    emailVerified: row.email_verified_at !== null,
  };
}

function fail(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: { code, message }, requestId: reply.request.id });
}

function requireOrigin(request: FastifyRequest, reply: FastifyReply, config: IdentityConfig) {
  if (!request.headers.origin || !config.allowedOrigins.includes(request.headers.origin)) {
    fail(reply, 403, 'ORIGIN_NOT_ALLOWED', 'This request did not come from an approved website.');
    return false;
  }
  if (request.headers['sec-fetch-site'] === 'cross-site') {
    fail(reply, 403, 'ORIGIN_NOT_ALLOWED', 'This request did not come from an approved website.');
    return false;
  }
  return true;
}

function setSession(reply: FastifyReply, token: string, production: boolean) {
  reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: production,
    sameSite: 'lax',
    path: '/api',
    maxAge: SESSION_SECONDS,
  });
}

function clearSession(reply: FastifyReply, production: boolean) {
  reply.clearCookie(SESSION_COOKIE, {
    httpOnly: true,
    secure: production,
    sameSite: 'lax',
    path: '/api',
  });
}

// D1 has no interactive transactions. Each former BEGIN … COMMIT block is now one atomic
// db.batch(): read without locks, decide in JavaScript, then write everything in a single batch
// that re-checks (assertChanges / assertThat) every assumption made from the earlier read, so a
// concurrent change makes the whole batch roll back instead of leaving partial rows.

function auditStatement(request: FastifyRequest, action: string, userId: string): Statement {
  return sql(
    'INSERT INTO identity_audit_log (id,actor_id,action,entity_id,request_id) VALUES ($1,$2,$3,$2,$4)',
    [randomUUID(), userId, action, request.id],
  );
}

const THROTTLE_WINDOW_MS = 15 * 60 * 1000;

async function throttle(db: Db, action: string, email: string, maximum: number) {
  // One upsert statement is atomic in D1 (writes are serialised), so concurrent attempts each
  // count exactly once.
  const now = new Date();
  const windowStart = new Date(now.getTime() - THROTTLE_WINDOW_MS).toISOString();
  const result = await db.query<{ attempts: number }>(
    `INSERT INTO identity_throttle (key_hash,window_start,attempts) VALUES ($1,$2,1)
     ON CONFLICT (key_hash) DO UPDATE SET
       attempts = CASE WHEN identity_throttle.window_start < $3
         THEN 1 ELSE identity_throttle.attempts + 1 END,
       window_start = CASE WHEN identity_throttle.window_start < $3
         THEN $2 ELSE identity_throttle.window_start END
     RETURNING attempts`,
    [hashToken(`${action}:${email}`), now.toISOString(), windowStart],
  );
  return Number(result.rows[0].attempts) <= maximum;
}

/** Statements that replace any open link of this purpose and queue the encrypted email. */
function enqueueTokenStatements(
  user: Pick<UserRow, 'id' | 'name' | 'email'>,
  purpose: 'verify_email' | 'reset_password',
  config: IdentityConfig,
  now: string,
): Statement[] {
  const token = newToken();
  const tokenHash = hashToken(token);
  const lifetimeMs = purpose === 'verify_email' ? 24 * 60 * 60 * 1000 : 30 * 60 * 1000;
  const expiresAt = new Date(Date.parse(now) + lifetimeMs);
  const url = new URL(
    purpose === 'verify_email' ? '/account/verify' : '/account/reset',
    config.publicWebUrl,
  );
  url.hash = `token=${token}`;
  return [
    sql(
      `UPDATE identity_tokens SET consumed_at = $3
       WHERE user_id=$1 AND purpose=$2 AND consumed_at IS NULL`,
      [user.id, purpose, now],
    ),
    sql(
      'INSERT INTO identity_tokens (token_hash,user_id,purpose,expires_at,created_at) VALUES ($1,$2,$3,$4,$5)',
      [tokenHash, user.id, purpose, expiresAt.toISOString(), now],
    ),
    sql('INSERT INTO identity_outbox (id,event_key,kind,encrypted_payload) VALUES ($1,$2,$3,$4)', [
      randomUUID(),
      `${purpose}:${tokenHash}`,
      purpose,
      encryptPayload(
        { to: user.email, name: user.name, url: url.href, expiresAt: expiresAt.toISOString() },
        config.outboxEncryptionKey,
      ),
    ]),
  ];
}

/** True when the batch failed one of our in-batch checks (or a unique race we expect). */
function isRule(error: unknown, ...rules: string[]) {
  return error instanceof BusinessRuleError && rules.includes(error.rule);
}

export async function getIdentitySession(
  db: Db,
  request: FastifyRequest,
  config: IdentityConfig,
): Promise<{ user: IdentityUser; csrfToken: string; tokenHash: string } | null> {
  if (!config.emailPasswordEnabled) return null;
  const token = request.cookies[SESSION_COOKIE];
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const tokenHash = hashToken(token);
  const result = await db.query<UserRow>(
    `SELECT u.* FROM identity_sessions s JOIN identity_users u ON u.id=s.user_id
     WHERE s.token_hash=$1 AND s.expires_at > $2 AND s.revoked_at IS NULL
       AND s.auth_version=u.auth_version AND s.role_at_issue=u.role AND u.disabled_at IS NULL
       AND u.email_verified_at IS NOT NULL`,
    [tokenHash, new Date().toISOString()],
  );
  if (!result.rows.length) return null;
  return {
    user: exposeUser(result.rows[0]),
    csrfToken: csrfTokenFor(token, config.outboxEncryptionKey),
    tokenHash,
  };
}

/** Authorisation helper: every future privileged route must call this server-side. */
export async function requireIdentityRole(
  db: Db,
  request: FastifyRequest,
  reply: FastifyReply,
  config: IdentityConfig,
  roles: IdentityRole[],
) {
  const session = await getIdentitySession(db, request, config);
  if (!session) {
    fail(reply, 401, 'AUTHENTICATION_REQUIRED', 'Please sign in to continue.');
    return null;
  }
  if (!roles.includes(session.user.role)) {
    fail(reply, 403, 'FORBIDDEN', 'Your account cannot perform this action.');
    return null;
  }
  if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
    if (!requireOrigin(request, reply, config)) return null;
    const csrf = request.headers['x-csrf-token'];
    if (!tokenMatches(typeof csrf === 'string' ? csrf : undefined, session.csrfToken)) {
      fail(reply, 403, 'CSRF_INVALID', 'Refresh this page before trying again.');
      return null;
    }
  }
  return session;
}

export async function registerIdentityRoutes(app: FastifyInstance, db: Db, config: IdentityConfig) {
  // Verified against when the email is unknown, so a miss costs the same time as a wrong password.
  const dummyHash = await hashPassword(newToken());
  await app.register(async function identityRoutes(scope) {
    scope.addHook('onRequest', async (request, reply) => {
      reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
      if (request.method !== 'GET') {
        if (!config.emailPasswordEnabled)
          return fail(reply, 503, 'AUTH_DISABLED', 'Account access is not available yet.');
        if (!requireOrigin(request, reply, config)) return reply;
      }
    });

    scope.get(
      '/api/auth/me',
      { schema: { tags: ['Identity'], response: { 200: sessionResponse } } },
      async (request) => {
        const session = await getIdentitySession(db, request, config);
        return { user: session?.user ?? null, csrfToken: session?.csrfToken ?? null };
      },
    );

    scope.post<{ Body: { name: string; email: string; password: string } }>(
      '/api/auth/register',
      {
        schema: {
          tags: ['Identity'],
          body: {
            type: 'object',
            additionalProperties: false,
            required: ['name', 'email', 'password'],
            properties: {
              name: { type: 'string', minLength: 1, maxLength: 100 },
              email: emailSchema,
              password: passwordSchema,
            },
          },
          response: { 202: messageResponse },
        },
      },
      async (request, reply) => {
        const email = request.body.email.toLowerCase();
        const name = request.body.name.trim();
        if (!name) return fail(reply, 400, 'INVALID_NAME', 'Enter your name.');
        if (!(await throttle(db, 'register', email, 3)))
          return fail(reply, 429, 'RATE_LIMITED', 'Please wait before trying again.');
        // Always hash, including duplicate addresses, to reduce account-existence timing differences.
        const passwordHash = await hashPassword(request.body.password);
        const now = new Date().toISOString();
        const user = { id: randomUUID(), name, email };
        try {
          // Atomic: the account, its verification link, the queued email and the audit entry are
          // written together. If the address already exists (including a simultaneous
          // registration that won the race), ON CONFLICT inserts nothing and the assert rolls the
          // whole batch back, so no orphan token or email is left behind.
          await db.batch([
            sql(
              `INSERT INTO identity_users (id,name,email,password_hash,created_at,updated_at)
               VALUES ($1,$2,$3,$4,$5,$5) ON CONFLICT (email) DO NOTHING`,
              [user.id, name, email, passwordHash, now],
            ),
            assertChanges(1, 'EMAIL_TAKEN'),
            ...enqueueTokenStatements(user, 'verify_email', config, now),
            auditStatement(request, 'account.registered', user.id),
          ]);
        } catch (error) {
          if (!isRule(error, 'EMAIL_TAKEN')) throw error;
        }
        return reply.code(202).send({
          message:
            'If this address can be registered, a verification link will arrive by email. Open it before signing in.',
        });
      },
    );

    scope.post<{ Body: { email: string; password: string } }>(
      '/api/auth/login',
      {
        schema: {
          tags: ['Identity'],
          body: {
            type: 'object',
            additionalProperties: false,
            required: ['email', 'password'],
            properties: {
              email: emailSchema,
              password: passwordSchema,
            },
          },
          response: { 200: sessionResponse },
        },
      },
      async (request, reply) => {
        const email = request.body.email.toLowerCase();
        if (!(await throttle(db, 'login', email, 10)))
          return fail(
            reply,
            429,
            'RATE_LIMITED',
            'Too many attempts. Please wait 15 minutes before trying again.',
          );
        const candidate = await db.one<UserRow>('SELECT * FROM identity_users WHERE email=$1', [
          email,
        ]);
        const passwordOk = await verifyPassword(
          candidate?.password_hash ?? dummyHash,
          request.body.password,
        );
        if (!candidate || !passwordOk || candidate.disabled_at)
          return fail(reply, 401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
        if (!candidate.email_verified_at)
          return fail(
            reply,
            403,
            'EMAIL_NOT_VERIFIED',
            'Verify your email before signing in. You can request a new link using Forgot password.',
          );
        const token = newToken();
        const now = new Date();
        const previous = request.cookies[SESSION_COOKIE];
        let user: IdentityUser | null = null;
        try {
          // Atomic. The session copies auth_version and role from the user row *as it is when the
          // batch runs*, and only if the password checked above is still the current one and the
          // account is still active and verified (formerly SELECT … FOR UPDATE + re-check).
          const results = await db.batch([
            ...(previous
              ? [
                  sql('UPDATE identity_sessions SET revoked_at=$2 WHERE token_hash=$1', [
                    hashToken(previous),
                    now.toISOString(),
                  ]),
                ]
              : []),
            sql(
              `INSERT INTO identity_sessions (token_hash,user_id,auth_version,role_at_issue,expires_at,created_at)
               SELECT $1,id,auth_version,role,$3,$4 FROM identity_users
               WHERE id=$2 AND password_hash=$5 AND disabled_at IS NULL AND email_verified_at IS NOT NULL
                 AND role IN ('customer','seller','staff','admin','super_admin')`,
              [
                hashToken(token),
                candidate.id,
                new Date(now.getTime() + SESSION_SECONDS * 1000).toISOString(),
                now.toISOString(),
                candidate.password_hash,
              ],
            ),
            assertChanges(1, 'ACCOUNT_CHANGED'),
            auditStatement(request, 'session.created', candidate.id),
            sql('SELECT * FROM identity_users WHERE id=$1', [candidate.id]),
          ]);
          const current = results[results.length - 1].rows[0] as unknown as UserRow | undefined;
          user = current ? exposeUser(current) : null;
        } catch (error) {
          if (!isRule(error, 'ACCOUNT_CHANGED')) throw error;
        }
        if (!user)
          return fail(reply, 401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
        setSession(reply, token, config.production);
        return { user, csrfToken: csrfTokenFor(token, config.outboxEncryptionKey) };
      },
    );

    scope.post(
      '/api/auth/logout',
      {
        schema: { tags: ['Identity'], response: { 200: messageResponse } },
      },
      async (request, reply) => {
        const session = await getIdentitySession(db, request, config);
        if (session) {
          const csrf = request.headers['x-csrf-token'];
          if (!tokenMatches(typeof csrf === 'string' ? csrf : undefined, session.csrfToken))
            return fail(reply, 403, 'CSRF_INVALID', 'Refresh this page before trying again.');
          await db.batch([
            sql('UPDATE identity_sessions SET revoked_at=$2 WHERE token_hash=$1', [
              session.tokenHash,
              new Date().toISOString(),
            ]),
            auditStatement(request, 'session.revoked', session.user.id),
          ]);
        }
        clearSession(reply, config.production);
        return { message: 'You have signed out.' };
      },
    );

    scope.post<{ Body: { email: string } }>(
      '/api/auth/forgot-password',
      {
        schema: {
          tags: ['Identity'],
          body: {
            type: 'object',
            additionalProperties: false,
            required: ['email'],
            properties: { email: emailSchema },
          },
          response: { 202: messageResponse },
        },
      },
      async (request, reply) => {
        const email = request.body.email.toLowerCase();
        if (!(await throttle(db, 'forgot', email, 3)))
          return fail(reply, 429, 'RATE_LIMITED', 'Please wait before requesting another email.');
        const user = await db.one<UserRow>('SELECT * FROM identity_users WHERE email=$1', [email]);
        if (user && !user.disabled_at && ['customer', 'seller'].includes(user.role)) {
          const verified = user.email_verified_at !== null;
          const now = new Date().toISOString();
          try {
            // Atomic: old links are consumed, the new link and email are queued, and the request
            // is audited — only if the account is still eligible and still in the verified state
            // the link type was chosen for.
            await db.batch([
              assertThat(
                `(SELECT count(*) FROM identity_users WHERE id=$1 AND disabled_at IS NULL
                   AND role IN ('customer','seller') AND (email_verified_at IS NOT NULL) = $2) = 1`,
                [user.id, verified ? 1 : 0],
                'ACCOUNT_CHANGED',
              ),
              ...enqueueTokenStatements(
                user,
                verified ? 'reset_password' : 'verify_email',
                config,
                now,
              ),
              auditStatement(request, 'account.recovery_requested', user.id),
            ]);
          } catch (error) {
            if (!isRule(error, 'ACCOUNT_CHANGED')) throw error;
          }
        }
        return reply
          .code(202)
          .send({ message: 'If an eligible account exists, we will email a link to continue.' });
      },
    );

    scope.post<{ Body: { token: string } }>(
      '/api/auth/verify-email',
      {
        schema: {
          tags: ['Identity'],
          body: {
            type: 'object',
            additionalProperties: false,
            required: ['token'],
            properties: { token: tokenSchema },
          },
          response: { 200: messageResponse },
        },
      },
      async (request, reply) => {
        const tokenHash = hashToken(request.body.token);
        const lookup = await db.one<{ user_id: string }>(
          "SELECT user_id FROM identity_tokens WHERE token_hash=$1 AND purpose='verify_email'",
          [tokenHash],
        );
        let verified = false;
        if (lookup) {
          const now = new Date().toISOString();
          try {
            // Atomic: the token is consumed only if still unused and unexpired (the conditional
            // UPDATE + assert also makes two simultaneous clicks verify exactly once), and only
            // while the account is active.
            await db.batch([
              assertThat(
                '(SELECT count(*) FROM identity_users WHERE id=$1 AND disabled_at IS NULL) = 1',
                [lookup.user_id],
                'TOKEN_INVALID',
              ),
              sql(
                `UPDATE identity_tokens SET consumed_at=$2 WHERE token_hash=$1 AND purpose='verify_email'
                 AND consumed_at IS NULL AND expires_at > $2`,
                [tokenHash, now],
              ),
              assertChanges(1, 'TOKEN_INVALID'),
              sql(
                'UPDATE identity_users SET email_verified_at=COALESCE(email_verified_at,$2),updated_at=$2 WHERE id=$1',
                [lookup.user_id, now],
              ),
              auditStatement(request, 'account.email_verified', lookup.user_id),
            ]);
            verified = true;
          } catch (error) {
            if (!isRule(error, 'TOKEN_INVALID')) throw error;
          }
        }
        if (!verified)
          return fail(
            reply,
            400,
            'TOKEN_INVALID',
            'This link has expired or has already been used. Request a new email.',
          );
        return { message: 'Email verified. You can now sign in.' };
      },
    );

    scope.post<{ Body: { token: string; password: string } }>(
      '/api/auth/reset-password',
      {
        schema: {
          tags: ['Identity'],
          body: {
            type: 'object',
            additionalProperties: false,
            required: ['token', 'password'],
            properties: { token: tokenSchema, password: passwordSchema },
          },
          response: { 200: messageResponse },
        },
      },
      async (request, reply) => {
        const tokenHash = hashToken(request.body.token);
        const passwordHash = await hashPassword(request.body.password);
        const lookup = await db.one<{ user_id: string }>(
          "SELECT user_id FROM identity_tokens WHERE token_hash=$1 AND purpose='reset_password'",
          [tokenHash],
        );
        let changed = false;
        if (lookup) {
          const now = new Date().toISOString();
          try {
            // Atomic: consume the link (once), set the new password, bump auth_version, revoke
            // every session and every other open link, and audit — or none of it.
            await db.batch([
              assertThat(
                `(SELECT count(*) FROM identity_users WHERE id=$1 AND disabled_at IS NULL
                   AND email_verified_at IS NOT NULL AND role IN ('customer','seller')) = 1`,
                [lookup.user_id],
                'TOKEN_INVALID',
              ),
              sql(
                `UPDATE identity_tokens SET consumed_at=$2 WHERE token_hash=$1 AND purpose='reset_password'
                 AND consumed_at IS NULL AND expires_at > $2`,
                [tokenHash, now],
              ),
              assertChanges(1, 'TOKEN_INVALID'),
              sql(
                'UPDATE identity_users SET password_hash=$1,auth_version=auth_version+1,updated_at=$3 WHERE id=$2',
                [passwordHash, lookup.user_id, now],
              ),
              sql(
                'UPDATE identity_sessions SET revoked_at=$2 WHERE user_id=$1 AND revoked_at IS NULL',
                [lookup.user_id, now],
              ),
              sql(
                'UPDATE identity_tokens SET consumed_at=$2 WHERE user_id=$1 AND consumed_at IS NULL',
                [lookup.user_id, now],
              ),
              auditStatement(request, 'account.password_reset', lookup.user_id),
            ]);
            changed = true;
          } catch (error) {
            if (!isRule(error, 'TOKEN_INVALID')) throw error;
          }
        }
        if (!changed)
          return fail(
            reply,
            400,
            'TOKEN_INVALID',
            'This link has expired or has already been used. Request a new email.',
          );
        clearSession(reply, config.production);
        return { message: 'Password updated. Sign in with your new password.' };
      },
    );
  });
}
