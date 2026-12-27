// Local developer tool: prints the newest active account link for an address from the LOCAL D1
// database (the one `wrangler dev` uses), so sign-up and password reset can be tested without an
// email provider. It never touches the remote database.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readConfig } from './config.js';
import { decryptPayload } from './identity/security.js';

const DATABASE = 'tiny-kars-staging-d1';

if (process.env.NODE_ENV === 'production')
  throw new Error('Development email inspection is disabled in production.');
if (process.env.ALLOW_DEV_EMAIL_INSPECTION !== '1')
  throw new Error('Set ALLOW_DEV_EMAIL_INSPECTION=1 for local email inspection.');
const address = process.argv[2]?.toLowerCase();
if (!address || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address))
  throw new Error('Usage: npm run dev:email -- customer@example.com');
const config = readConfig();

// wrangler d1 execute takes SQL text, not bound parameters: quote the address as an SQL string
// literal (single quotes doubled) after the format check above.
const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
const query = `SELECT o.kind,o.encrypted_payload FROM identity_outbox o
  JOIN identity_tokens t ON o.event_key=t.purpose || ':' || t.token_hash
  JOIN identity_users u ON u.id=t.user_id
  WHERE u.email=${literal(address)} AND t.consumed_at IS NULL
    AND t.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
  ORDER BY o.created_at DESC LIMIT 1`;

const { stdout } = await promisify(execFile)(
  'npx',
  ['wrangler', 'd1', 'execute', DATABASE, '--local', '--json', '--command', query],
  { maxBuffer: 10 * 1024 * 1024 },
);
const output = JSON.parse(stdout) as { results?: { kind: string; encrypted_payload: string }[] }[];
const row = output[0]?.results?.[0];
if (!row) throw new Error('No active account email for this address.');
const payload = decryptPayload(row.encrypted_payload, config.outboxEncryptionKey);
// Local developer terminal only. This command is excluded from the production entry point.
console.log(`${row.kind}: ${payload.url}`);
