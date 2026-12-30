// Database access for Cloudflare D1 (SQLite).
//
// D1 has no interactive transactions: each statement commits on its own, and the only atomic
// unit is `batch()`, which runs its statements in one transaction and rolls all of them back if
// any statement fails. Workflows that used BEGIN … SELECT … FOR UPDATE … COMMIT in PostgreSQL
// are written as: read (no locks) → decide → one batch of writes that re-checks every
// assumption inside the batch. A check is an INSERT into the `assert_ok` view, whose INSTEAD OF
// trigger raises an error when the condition is false, so the whole batch rolls back:
//
//   await db.batch([
//     sql`UPDATE inventory_units SET status='sold' WHERE id=?1 AND status='available'`, …
//     assertChanges(1, 'UNIT_UNAVAILABLE'),   // fails the batch if another sale won the race
//     …
//   ]);
//
// A conditional UPDATE that matches no rows does not fail a batch by itself; always follow it
// with assertChanges() when the workflow depends on it.

export type Row = Record<string, unknown>;
export type SqlValue = string | number | null | ArrayBuffer;

export interface QueryResult<T = Row> {
  rows: T[];
  rowCount: number;
}

export interface Statement {
  sql: string;
  params: unknown[];
}

/** The subset of the D1 binding this module uses (the real binding and Miniflare's proxy both fit). */
export interface D1Like {
  prepare(query: string): {
    bind(...values: unknown[]): D1StatementLike;
  } & D1StatementLike;
  batch(statements: D1StatementLike[]): Promise<D1ResultLike[]>;
  exec(query: string): Promise<unknown>;
}
interface D1StatementLike {
  all(): Promise<D1ResultLike>;
}
interface D1ResultLike {
  results?: Row[];
  meta?: { changes?: number; rows_read?: number; rows_written?: number };
}

/** Business rule failure raised inside a batch by assert_ok, e.g. UNIT_UNAVAILABLE. */
export class BusinessRuleError extends Error {
  constructor(
    public rule: string,
    message?: string,
  ) {
    super(message ?? `Business rule failed: ${rule}`);
  }
}

/**
 * Constraint failure, shaped like node-postgres errors so existing handlers keep working:
 * code 23505 unique, 23503 foreign key, 23514 check, 23502 not null, P0001 trigger rule.
 */
export class DatabaseError extends Error {
  constructor(
    message: string,
    public code: string,
    public table?: string,
    public columns: string[] = [],
    public constraint?: string,
  ) {
    super(message);
  }
}

// Column names whose SQLite values are converted back to PostgreSQL's JavaScript types.
// Booleans are stored as 0/1 and JSON as text. Computed aliases are listed here too.
export const booleanColumns = new Set([
  'active',
  'auto_closed',
  'is_default',
  'privileged',
  'rare',
  'requires_review',
  'serial_tracking',
  'show_message',
  'whatsapp_opt_in',
]);
export const jsonColumns = new Set([
  'address_snapshot',
  'elements',
  'errors',
  'metadata',
  'normalized',
  'payload',
  'postcode_rates',
  'raw',
  'print_options',
  'settings_snapshot',
]);

export function registerColumns(kind: 'boolean' | 'json', names: string[]) {
  for (const name of names) (kind === 'boolean' ? booleanColumns : jsonColumns).add(name);
}

/** Tagged template or plain call: sql`…` with ?1 placeholders, or sql(text, params). */
export function sql(text: string | TemplateStringsArray, ...rest: unknown[]): Statement {
  if (typeof text === 'string') return { sql: text, params: (rest[0] as unknown[]) ?? [] };
  // Template form: interpolations become numbered parameters.
  let query = text[0];
  for (let index = 0; index < rest.length; index++) query += `?${index + 1}${text[index + 1]}`;
  return { sql: query, params: rest };
}

/** Fails the batch with `rule` unless the previous write changed exactly `expected` rows. */
export function assertChanges(expected: number, rule: string): Statement {
  return {
    sql: 'INSERT INTO assert_ok(ok, code) SELECT changes() = ?1, ?2',
    params: [expected, rule],
  };
}

/** Fails the batch with `rule` unless the previous write changed at least one row. */
export function assertChanged(rule: string): Statement {
  return { sql: 'INSERT INTO assert_ok(ok, code) SELECT changes() > 0, ?1', params: [rule] };
}

/**
 * Fails the batch with `rule` unless `condition` (an SQL boolean expression) is true when this
 * statement runs. Parameters in `condition` are numbered from ?1; the rule name is appended.
 */
export function assertThat(condition: string, params: unknown[], rule: string): Statement {
  const query = toSqlitePlaceholders(condition);
  return {
    sql: `INSERT INTO assert_ok(ok, code) SELECT coalesce((${query}), 0), ?${params.length + 1}`,
    params: [...params, rule],
  };
}

// PostgreSQL's $1 placeholders → SQLite's ?1 (outside quoted strings and identifiers).
export function toSqlitePlaceholders(query: string) {
  let output = '';
  let quote: string | null = null;
  for (let index = 0; index < query.length; index++) {
    const char = query[index];
    if (quote) {
      output += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      output += char;
      continue;
    }
    if (char === '$' && /\d/.test(query[index + 1] ?? '')) {
      output += '?';
      continue;
    }
    output += char;
  }
  return output;
}

export function toSqliteValue(value: unknown): SqlValue {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string') return value;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof ArrayBuffer) return value;
  if (ArrayBuffer.isView(value))
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
  return JSON.stringify(value);
}

function fromSqliteRow(row: Row): Row {
  for (const key of Object.keys(row)) {
    const value = row[key];
    if (value === null || value === undefined) continue;
    if (booleanColumns.has(key) && typeof value === 'number') row[key] = value !== 0;
    else if (jsonColumns.has(key) && typeof value === 'string') {
      try {
        row[key] = JSON.parse(value);
      } catch {
        // Leave non-JSON text untouched.
      }
    }
  }
  return row;
}

const constraintPattern =
  /(UNIQUE|FOREIGN KEY|CHECK|NOT NULL) constraint failed(?::\s*([^:]+?))?(?::\s*SQLITE_|$)/;

export function translateError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  const business = /BUSINESS:([A-Z0-9_]+)/.exec(message);
  if (business) return new BusinessRuleError(business[1]);
  const rule = /RULE:([A-Za-z0-9_ .,'-]+?)(?::\s*SQLITE_|$)/.exec(message);
  if (rule) return new DatabaseError(rule[1].trim(), 'P0001');
  const constraint = constraintPattern.exec(message);
  if (constraint) {
    const kind = constraint[1];
    const detail = (constraint[2] ?? '').trim();
    const code =
      kind === 'UNIQUE'
        ? '23505'
        : kind === 'FOREIGN KEY'
          ? '23503'
          : kind === 'CHECK'
            ? '23514'
            : '23502';
    // "UNIQUE constraint failed: inventory_units.code, inventory_units.x" or "CHECK constraint failed: name"
    const columns = detail
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    const table = columns[0]?.includes('.') ? columns[0].split('.')[0] : undefined;
    return new DatabaseError(
      message,
      code,
      table,
      columns.map((column) => column.split('.').pop()!),
      kind === 'CHECK' ? detail : undefined,
    );
  }
  return error instanceof Error ? error : new Error(message);
}

export class Db {
  constructor(private d1: D1Like) {}

  get binding() {
    return this.d1;
  }

  private prepare(statement: Statement) {
    const prepared = this.d1.prepare(toSqlitePlaceholders(statement.sql));
    return statement.params.length
      ? prepared.bind(...statement.params.map(toSqliteValue))
      : prepared;
  }

  /** Runs one statement (it commits on its own). Same result shape as node-postgres. */
  async query<T = Row>(text: string, params: unknown[] = []): Promise<QueryResult<T>> {
    try {
      const result = await this.prepare({ sql: text, params }).all();
      const rows = (result.results ?? []).map(fromSqliteRow) as T[];
      return { rows, rowCount: rows.length || (result.meta?.changes ?? 0) };
    } catch (error) {
      throw translateError(error);
    }
  }

  async one<T = Row>(text: string, params: unknown[] = []): Promise<T | null> {
    return (await this.query<T>(text, params)).rows[0] ?? null;
  }

  /** Runs statements atomically: all of them commit, or none do. */
  async batch(statements: Statement[]): Promise<QueryResult[]> {
    if (!statements.length) return [];
    try {
      const results = await this.d1.batch(statements.map((statement) => this.prepare(statement)));
      return results.map((result) => {
        const rows = (result.results ?? []).map(fromSqliteRow);
        return { rows, rowCount: rows.length || (result.meta?.changes ?? 0) };
      });
    } catch (error) {
      throw translateError(error);
    }
  }

  async exec(script: string) {
    try {
      await this.d1.exec(script);
    } catch (error) {
      throw translateError(error);
    }
  }
}

/** ISO-8601 UTC with milliseconds, matching what node-postgres produced for timestamptz. */
export const nowIso = () => new Date().toISOString();

/** SQL expression for "now" in the stored timestamp format. */
export const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

/**
 * Takes the next number from a named sequence (see migrations/0002_rules.sql). Like a PostgreSQL
 * sequence it commits immediately: a number is never handed out twice, even if the work that
 * took it later fails.
 */
export async function nextSequence(db: Db, name: string): Promise<number> {
  const row = await db.one<{ value: number }>(
    'UPDATE sequences SET value = value + 1 WHERE name = ?1 RETURNING value',
    [name],
  );
  if (!row) throw new Error(`Unknown sequence ${name}`);
  return row.value;
}

/** Normalises any date input to the stored ISO-8601 UTC format, so text comparisons sort correctly. */
export function toIso(value: string | number | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`Invalid date: ${String(value)}`);
  return date.toISOString();
}

/**
 * SQL for "column is one of these values": D1 cannot bind arrays, so pass the list as one JSON
 * parameter. Usage: `WHERE id IN ${inJson(1)}` with params [JSON.stringify(ids)] — or simply
 * pass the array (it is serialised to JSON automatically).
 */
export const inJson = (parameter: number) => `(SELECT value FROM json_each(?${parameter}))`;

/** Splits rows into chunks so one statement stays under D1's 100 bound parameters. */
export function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size)
    chunks.push(items.slice(index, index + size));
  return chunks;
}
