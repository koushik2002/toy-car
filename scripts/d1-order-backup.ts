// Puts a `wrangler d1 export` file in a safe order for restoring into an empty database: every
// table first, then every row, then indexes, views and triggers. Wrangler writes each table's
// rows straight after that table (alphabetically), so rows can arrive before the tables their
// foreign keys point to, and rules (triggers) would fire again on restored rows.
//
//   npx tsx scripts/d1-order-backup.ts backup.sql restore.sql
import { readFile, writeFile } from 'node:fs/promises';
import { splitStatements } from '../server/db/migrations.js';

export function orderBackup(sql: string) {
  const groups: Record<
    'pragma' | 'table' | 'row' | 'index' | 'view' | 'trigger' | 'other',
    string[]
  > = {
    pragma: [],
    table: [],
    row: [],
    index: [],
    view: [],
    trigger: [],
    other: [],
  };
  for (const statement of splitStatements(sql)) {
    const head = statement.trimStart().slice(0, 40).toUpperCase();
    if (head.startsWith('PRAGMA')) groups.pragma.push(statement);
    else if (head.startsWith('CREATE TABLE')) groups.table.push(statement);
    else if (head.startsWith('INSERT')) groups.row.push(statement);
    else if (head.startsWith('CREATE INDEX') || head.startsWith('CREATE UNIQUE INDEX'))
      groups.index.push(statement);
    else if (head.startsWith('CREATE VIEW')) groups.view.push(statement);
    else if (head.startsWith('CREATE TRIGGER')) groups.trigger.push(statement);
    else groups.other.push(statement);
  }
  return [
    ...groups.pragma,
    ...groups.table,
    ...groups.row,
    ...groups.index,
    ...groups.view,
    ...groups.trigger,
    ...groups.other,
  ]
    .map((statement) => `${statement};`)
    .join('\n');
}

if (process.argv[1]?.endsWith('d1-order-backup.ts')) {
  const [input, output] = process.argv.slice(2);
  if (!input || !output)
    throw new Error('Usage: npx tsx scripts/d1-order-backup.ts backup.sql restore.sql');
  await writeFile(output, orderBackup(await readFile(input, 'utf8')));
  process.stdout.write(`Wrote ${output}\n`);
}
