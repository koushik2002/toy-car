// Secure super admin provisioning for the D1 database.
//
// Run from a private terminal (never from CI or anything that records output):
//   PROVISION_ADMIN=1 npm run admin:provision -- owner@example.com          (local D1)
//   PROVISION_ADMIN=1 npm run admin:provision:remote -- owner@example.com   (staging D1)
//
// The password is typed twice without echo, hashed here with scrypt, and written — hash only —
// into a private (0600) SQL file inside a fresh temporary directory, which `wrangler d1 execute`
// applies and which is deleted afterwards whatever happens. Neither the password nor the hash is
// ever printed. Running it again for the same address resets the password, makes the account a
// verified, active super admin, bumps auth_version and revokes existing sessions.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { hashPassword } from './passwords.js';

export const DATABASE = 'tiny-kars-staging-d1';
const MIN_PASSWORD = 12;
const MAX_PASSWORD = 128;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** An SQL string literal: wrangler executes a file, so values are quoted, not bound. */
export function sqlLiteral(value: string) {
  if ([...value].some((char) => char.charCodeAt(0) < 0x20))
    throw new Error('Control characters are not allowed.');
  return `'${value.replaceAll("'", "''")}'`;
}

export interface ProvisionInput {
  email: string;
  passwordHash: string;
  userId?: string;
  auditId?: string;
  now?: string;
}

/** The provisioning statements (parameterless; every value is an escaped literal). */
export function buildProvisionSql(input: ProvisionInput): string {
  const email = sqlLiteral(input.email.toLowerCase());
  const hash = sqlLiteral(input.passwordHash);
  const now = sqlLiteral(input.now ?? new Date().toISOString());
  const userId = sqlLiteral(input.userId ?? randomUUID());
  const auditId = sqlLiteral(input.auditId ?? randomUUID());
  const user = `(SELECT id FROM identity_users WHERE email=${email})`;
  return [
    `INSERT INTO identity_users (id,name,email,password_hash,role,email_verified_at,auth_version,created_at,updated_at)
VALUES (${userId},'Tiny Kars Super Admin',${email},${hash},'super_admin',${now},1,${now},${now})
ON CONFLICT (email) DO UPDATE SET
  role='super_admin',
  password_hash=excluded.password_hash,
  email_verified_at=COALESCE(identity_users.email_verified_at, excluded.email_verified_at),
  disabled_at=NULL,
  auth_version=identity_users.auth_version+1,
  updated_at=excluded.updated_at;`,
    `UPDATE identity_sessions SET revoked_at=${now} WHERE revoked_at IS NULL AND user_id=${user};`,
    `UPDATE identity_tokens SET consumed_at=${now} WHERE consumed_at IS NULL AND user_id=${user};`,
    `INSERT INTO identity_audit_log (id,actor_id,action,entity_id,request_id)
SELECT ${auditId},id,'super_admin.provisioned',id,'private-cli' FROM identity_users WHERE email=${email};`,
  ].join('\n');
}

/** Reads one line from the terminal without echoing it. */
function readHidden(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    const chars: string[] = [];
    process.stdout.write(prompt);
    const finish = () => {
      input.off('data', onData);
      input.setRawMode(false);
      input.pause();
      process.stdout.write('\n');
    };
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') {
          finish();
          resolve(chars.join(''));
          return;
        }
        if (char === '\u0003' || char === '\u0004') {
          finish();
          reject(new Error('Cancelled.'));
          return;
        }
        if (char === '\u007f' || char === '\b') chars.pop();
        else if (char >= ' ') chars.push(char);
      }
    };
    input.setEncoding('utf8');
    input.setRawMode(true);
    input.resume();
    input.on('data', onData);
  });
}

function runWrangler(args: string[], secret: string) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn('npx', ['wrangler', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    // Wrangler may echo SQL in an error message: redact the hash before showing anything.
    const forward = (target: NodeJS.WriteStream) => (data: Buffer) =>
      target.write(data.toString('utf8').replaceAll(secret, '[redacted]'));
    child.stdout.on('data', forward(process.stdout));
    child.stderr.on('data', forward(process.stderr));
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`wrangler exited with code ${code}`)),
    );
  });
}

async function main() {
  if (process.env.PROVISION_ADMIN !== '1' || !process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(
      'Run in a private terminal with PROVISION_ADMIN=1. Never run this through pipes, CI or application logs.',
    );
  }
  const args = process.argv.slice(2);
  const remote = args.includes('--remote');
  const unknown = args.filter(
    (arg) => arg.startsWith('--') && arg !== '--remote' && arg !== '--local',
  );
  const positional = args.filter((arg) => !arg.startsWith('--'));
  const email = positional[0]?.toLowerCase();
  if (remote && args.includes('--local')) throw new Error('Choose either --local or --remote.');
  if (unknown.length || positional.length !== 1 || !email || !EMAIL_PATTERN.test(email))
    throw new Error('Usage: npm run admin:provision[:remote] -- owner@example.com');

  const password = await readHidden(`New password for ${email} (${MIN_PASSWORD}+ characters): `);
  if (password.length < MIN_PASSWORD || password.length > MAX_PASSWORD)
    throw new Error(`The password must be ${MIN_PASSWORD} to ${MAX_PASSWORD} characters.`);
  if ((await readHidden('Type it again: ')) !== password)
    throw new Error('The passwords do not match.');

  const passwordHash = await hashPassword(password);
  const directory = await mkdtemp(join(tmpdir(), 'tinykars-provision-'));
  const file = join(directory, 'provision.sql');
  try {
    await writeFile(file, buildProvisionSql({ email, passwordHash }), { mode: 0o600, flag: 'wx' });
    await runWrangler(
      ['d1', 'execute', DATABASE, '--file', file, remote ? '--remote' : '--local', '--yes'],
      passwordHash,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  process.stdout.write(
    `Super admin ready: ${email} (${remote ? 'remote staging' : 'local'} database). Existing sessions for this account were signed out.\nStore the password in the client-owned password manager.\n`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'Provisioning failed.'}\n`);
    process.exitCode = 1;
  }
}
