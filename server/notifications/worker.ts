import { randomUUID } from 'node:crypto';
import type { ServerConfig } from '../config.js';
import { sql, type Db } from '../db/d1.js';
import { decryptPayload } from '../identity/security.js';

interface Job {
  id: string;
  event_key: string;
  kind: 'verify_email' | 'reset_password';
  encrypted_payload: string;
  attempts: number;
}

const LEASE_MS = 2 * 60 * 1000;
const BATCH_SIZE = 5;
const MAX_ATTEMPTS = 8;
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const isoAgo = (ms: number, from = Date.now()) => new Date(from - ms).toISOString();

/**
 * Sends queued account emails. Each row is first claimed with one conditional UPDATE that takes
 * a two-minute lease (status='processing', lease_owner=this run). D1 runs writes one at a time,
 * so when two cron runs overlap the second UPDATE no longer matches the rows the first claimed:
 * each email is handed to exactly one run. If a run dies after calling the provider, the lease
 * expires and the email is retried with the same Idempotency-Key (the outbox row id), so the
 * provider still delivers it once.
 */
export async function sendPendingEmails(db: Db, config: ServerConfig) {
  if (!config.resendApiKey || !config.emailFrom) return 0;
  const leaseOwner = randomUUID();
  const now = new Date();
  const claimed = await db.query<Job>(
    `UPDATE identity_outbox SET status='processing', attempts=attempts+1,
    lease_until=$2, lease_owner=$1
    WHERE id IN (
      SELECT id FROM identity_outbox
      WHERE (status='pending' AND available_at <= $3)
         OR (status='processing' AND lease_until < $3)
      ORDER BY created_at LIMIT ${BATCH_SIZE}
    ) RETURNING id,event_key,kind,encrypted_payload,attempts`,
    [leaseOwner, new Date(now.getTime() + LEASE_MS).toISOString(), now.toISOString()],
  );
  for (const job of claimed.rows) await processJob(db, config, job, leaseOwner);
  return claimed.rows.length;
}

function failureCodeFor(error: unknown) {
  if (!(error instanceof Error)) return 'delivery_error';
  const providerStatus = /^Email provider returned (\d{3})$/.exec(error.message)?.[1];
  if (providerStatus) return `provider_http_${providerStatus}`;
  return error.name === 'TimeoutError' ? 'provider_timeout' : 'delivery_error';
}

/** Delivers one claimed email; every write is conditional on this run still owning the lease. */
async function processJob(db: Db, config: ServerConfig, job: Job, leaseOwner: string) {
  try {
    const active = await db.query(
      `SELECT 1 FROM identity_tokens WHERE purpose || ':' || token_hash=$1
       AND consumed_at IS NULL AND expires_at > $2`,
      [job.event_key, new Date().toISOString()],
    );
    if (!active.rows.length) {
      await db.query(
        `UPDATE identity_outbox SET status='failed',lease_until=NULL,lease_owner=NULL,
         encrypted_payload='',last_error='action_link_inactive'
         WHERE id=$1 AND status='processing' AND lease_owner=$2`,
        [job.id, leaseOwner],
      );
      return;
    }
    const payload = decryptPayload(job.encrypted_payload, config.outboxEncryptionKey);
    const subject =
      job.kind === 'verify_email' ? 'Verify your Tiny Kars email' : 'Reset your Tiny Kars password';
    const text = `${payload.name},\n\n${job.kind === 'verify_email' ? 'Verify your email' : 'Reset your password'} using this link:\n${payload.url}\n\nThis link expires at ${payload.expiresAt}. If you did not request this, ignore this email.`;
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: `Bearer ${config.resendApiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': job.id,
      },
      body: JSON.stringify({ from: config.emailFrom, to: [payload.to], subject, text }),
    });
    if (!response.ok) throw new Error(`Email provider returned ${response.status}`);
    const body = (await response.json()) as { id?: string };
    await db.query(
      `UPDATE identity_outbox SET status='sent',sent_at=$4,lease_until=NULL,lease_owner=NULL,provider_id=$2,last_error=NULL,encrypted_payload=''
      WHERE id=$1 AND status='processing' AND lease_owner=$3`,
      [job.id, body.id || null, leaseOwner, new Date().toISOString()],
    );
  } catch (error) {
    const status = job.attempts >= MAX_ATTEMPTS ? 'failed' : 'pending';
    const failureCode = failureCodeFor(error);
    const retryAt = new Date(Date.now() + Math.min(60, 2 ** job.attempts) * MINUTE_MS);
    // Never persist provider bodies or exception strings: they can contain action links.
    await db.query(
      `UPDATE identity_outbox SET status=$2,available_at=$3,
      lease_until=NULL,lease_owner=NULL,last_error=$5
      WHERE id=$1 AND status='processing' AND lease_owner=$4`,
      [job.id, status, retryAt.toISOString(), leaseOwner, failureCode],
    );
  }
}

/** Erase stale action URLs and bound authentication/notification table growth. */
export async function pruneIdentity(db: Db) {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const weekAgo = isoAgo(7 * DAY_MS, now);
  // One batch: a single round trip, and the clean-up either fully applies or not at all.
  await db.batch([
    sql(
      `UPDATE identity_outbox SET status='failed',encrypted_payload='',
       lease_until=NULL,lease_owner=NULL,last_error='action_link_expired'
       WHERE status IN ('pending','processing','failed') AND created_at < $1`,
      [weekAgo],
    ),
    sql(
      `DELETE FROM identity_outbox
       WHERE status IN ('sent','failed') AND created_at < $1`,
      [isoAgo(30 * DAY_MS, now)],
    ),
    sql('DELETE FROM identity_tokens WHERE expires_at < $1 OR consumed_at < $1', [weekAgo]),
    sql('DELETE FROM identity_sessions WHERE expires_at < $1 OR revoked_at < $1', [weekAgo]),
    sql('DELETE FROM identity_mfa_pending WHERE expires_at < $1', [nowIso]),
    sql('DELETE FROM identity_throttle WHERE window_start < $1', [isoAgo(DAY_MS, now)]),
  ]);
}
