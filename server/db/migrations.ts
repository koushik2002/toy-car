// Applies the SQL files in /migrations to a D1 database, in order, once each.
//
// Production and staging use Wrangler (`wrangler d1 migrations apply`), which records applied
// files in the d1_migrations table. Tests and local scripts use this module so they can build a
// fresh database quickly; it records files in the same table, so both stay compatible.
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { Db } from './d1.js';

export const migrationsDir = fileURLToPath(new URL('../../migrations/', import.meta.url));

/** Splits a migration into statements, keeping CREATE TRIGGER … BEGIN … END; blocks whole. */
export function splitStatements(script: string): string[] {
  const statements: string[] = [];
  let current = '';
  let quote: string | null = null;
  let depth = 0; // inside BEGIN … END of a trigger
  const lines = script.split('\n');
  for (const line of lines) {
    let text = '';
    for (let index = 0; index < line.length; index++) {
      const char = line[index];
      if (quote) {
        text += char;
        if (char === quote) quote = null;
        continue;
      }
      if (char === '-' && line[index + 1] === '-') break; // comment
      if (char === "'" || char === '"') quote = char;
      text += char;
    }
    const words = text.toUpperCase();
    if (/\bBEGIN\b\s*$/.test(words) || /^\s*BEGIN\b/.test(words)) depth++;
    current += text + '\n';
    if (depth > 0 && /^\s*END;\s*$/.test(words)) {
      depth--;
      if (depth === 0) {
        statements.push(current.trim().replace(/;$/, ''));
        current = '';
      }
      continue;
    }
    if (depth > 0 && /\bEND;\s*$/.test(words) && /\bBEGIN\b/.test(words)) {
      depth--;
      statements.push(current.trim().replace(/;$/, ''));
      current = '';
      continue;
    }
    if (depth === 0 && text.trimEnd().endsWith(';')) {
      const statement = current.trim().replace(/;$/, '');
      if (statement) statements.push(statement);
      current = '';
    }
  }
  if (current.trim()) statements.push(current.trim());
  return statements.filter(Boolean);
}

export async function applyMigrations(db: Db, directory = migrationsDir) {
  await db.query(
    `CREATE TABLE IF NOT EXISTS d1_migrations (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       name TEXT UNIQUE,
       applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
     )`,
  );
  const applied = new Set(
    (await db.query<{ name: string }>('SELECT name FROM d1_migrations')).rows.map(
      (row) => row.name,
    ),
  );
  const files = (await readdir(directory)).filter((file) => file.endsWith('.sql')).sort();
  for (const file of files) {
    if (applied.has(file)) continue;
    const statements = splitStatements(
      await readFile(new URL(file, `file://${directory}`), 'utf8'),
    );
    // D1 runs a batch as one transaction: a migration applies completely or not at all.
    await db.batch([
      ...statements.map((statement) => ({ sql: statement, params: [] })),
      { sql: 'INSERT INTO d1_migrations(name) VALUES (?1)', params: [file] },
    ]);
  }
}
