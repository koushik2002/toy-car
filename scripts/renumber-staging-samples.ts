import pg from 'pg';
import { readConfig } from '../server/config.js';
import { lockUnitCodes, nextUnitCodes } from '../server/catalogue/series-codes.js';

// Run before receiving real stock. Default output is a dry-run list of the
// eligible legacy labels. Existing numeric serials and historical invoice
// snapshots are retained.
const config = readConfig();
if (
  config.publicWebUrl !== 'https://staging.tinykars.com' &&
  config.publicWebUrl !== 'https://staging.tinykars.com/'
)
  throw new Error('Sample renumbering is limited to the Tiny Kars staging environment.');
const apply = process.argv.includes('--apply');
const pool = new pg.Pool({ connectionString: config.databaseUrl });
const client = await pool.connect();
try {
  await client.query('BEGIN');
  await lockUnitCodes(client);
  const { rows } = await client.query<{
    id: string;
    serial_code: string;
    name: string;
    sku: string;
  }>(
    `SELECT u.id,u.serial_code,p.name,p.sku FROM inventory_units u JOIN catalogue_products p ON p.id=u.product_id
       WHERE u.serial_code !~ '^[0-9]+$' ORDER BY u.created_at,u.id FOR UPDATE OF u`,
  );
  if (!apply) {
    console.log(JSON.stringify({ mode: 'dry-run', units: rows }, null, 2));
    await client.query('ROLLBACK');
  } else {
    const mapping = [];
    for (const unit of rows) {
      const [code] = await nextUnitCodes(client, '', '', 1);
      await client.query(
        'INSERT INTO inventory_retired_serials(serial_code,unit_id) VALUES($1,$2)',
        [unit.serial_code.toUpperCase(), unit.id],
      );
      await client.query('UPDATE inventory_units SET serial_code=$2 WHERE id=$1', [unit.id, code]);
      mapping.push({ ...unit, newSerial: code });
    }
    await client.query('COMMIT');
    console.log(JSON.stringify({ mode: 'applied', mapping }, null, 2));
  }
} catch (error) {
  await client.query('ROLLBACK');
  throw error;
} finally {
  client.release();
  await pool.end();
}
