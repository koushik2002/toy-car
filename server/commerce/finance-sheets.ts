import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { requireIdentityRole, type IdentityConfig } from '../identity/routes.js';

/** A column of an Offers or Finance sheet: a built-in one the owner can hide, or one of their own. */
export type SheetColumn = {
  id: string;
  label: string;
  type: 'text' | 'number' | 'date';
  visible: boolean;
};
export type SheetName = 'vouchers' | 'shipping' | 'loyalty' | 'refunds';
type Db = Pick<Pool, 'query'>;
const isCustom = (id: string) => id.startsWith('custom-');

export async function loadColumns(db: Db, sheet: SheetName): Promise<SheetColumn[]> {
  const result = await db.query<{ settings: { columns?: SheetColumn[] } }>(
    'SELECT settings FROM commerce_sheet_settings WHERE sheet=$1',
    [sheet],
  );
  return result.rows[0]?.settings.columns ?? [];
}

export async function writeAudit(
  db: Db,
  actorId: string,
  action: string,
  entityId: string,
  requestId: string,
  metadata: unknown,
) {
  await db.query(
    `INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,metadata)
     VALUES($1,$2,$3,$4,$5,$6)`,
    [randomUUID(), actorId, action, entityId, requestId, JSON.stringify(metadata ?? {})],
  );
}

export const customFieldsSchema = {
  type: 'object',
  minProperties: 1,
  maxProperties: 30,
  propertyNames: { pattern: '^custom-[A-Za-z0-9_-]{1,80}$' },
  additionalProperties: { type: 'string', maxLength: 500 },
} as const;

/** Splits typed values into those to store and those (blank) to clear; unknown columns throw. */
export async function splitCustomFields(
  db: Db,
  sheet: SheetName,
  customFields: Record<string, string> | undefined,
) {
  const entries = Object.entries(customFields ?? {}).map(([k, v]) => [k, v.trim()] as const);
  if (entries.length) {
    const defined = new Set((await loadColumns(db, sheet)).map((c) => c.id));
    if (entries.some(([key]) => !defined.has(key)))
      throw Object.assign(new Error('Unknown column. Reload and try again.'), { httpStatus: 400 });
  }
  return {
    set: Object.fromEntries(entries.filter(([, value]) => value)),
    clear: entries.filter(([, value]) => !value).map(([key]) => key),
  };
}

/** GET and PUT of one sheet's column layout (admins read, only the super admin changes it). */
export function registerSheetColumns(
  app: FastifyInstance,
  pool: Pool,
  auth: IdentityConfig,
  options: { sheet: SheetName; path: string; builtin: string[]; table: string; label: string },
) {
  const { sheet, path, builtin, table, label } = options;
  app.get(path, async (request, reply) => {
    if (!(await requireIdentityRole(pool, request, reply, auth, ['admin', 'super_admin'])))
      return reply;
    return reply
      .header('Cache-Control', 'no-store')
      .send({ columns: await loadColumns(pool, sheet) });
  });
  app.put<{ Body: { columns: SheetColumn[] } }>(
    path,
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['columns'],
          properties: {
            columns: {
              type: 'array',
              maxItems: 30 + builtin.length,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['id', 'label', 'type', 'visible'],
                properties: {
                  id: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,80}$' },
                  label: { type: 'string', minLength: 1, maxLength: 60, pattern: '\\S' },
                  type: { enum: ['text', 'number', 'date'] },
                  visible: { type: 'boolean' },
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const columns = request.body.columns.map((column) => ({
        ...column,
        label: column.label.trim().replace(/\s+/g, ' '),
      }));
      const bad = (message: string) => reply.code(400).send({ error: { message } });
      if (new Set(columns.map((c) => c.id)).size !== columns.length)
        return bad('Column IDs must be unique.');
      if (columns.some((c) => !isCustom(c.id) && !builtin.includes(c.id)))
        return bad('Custom column IDs start with custom-.');
      if (columns.filter((c) => isCustom(c.id)).length > 30)
        return bad('Add up to 30 custom columns.');
      if (new Set(columns.map((c) => c.label.toLowerCase())).size !== columns.length)
        return bad('Give each column a different name.');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const before = await loadColumns(client, sheet);
        const removed = before
          .map((c) => c.id)
          .filter((id) => isCustom(id) && !columns.some((c) => c.id === id));
        await client.query('UPDATE commerce_sheet_settings SET settings=$2 WHERE sheet=$1', [
          sheet,
          JSON.stringify({ columns }),
        ]);
        // Deleting a column deletes its values, so a later column with the same ID starts empty.
        if (removed.length)
          await client.query(
            `UPDATE ${table} SET custom_fields=custom_fields - $1::text[]
             WHERE custom_fields ?| $1::text[]`,
            [removed],
          );
        await writeAudit(
          client,
          session.user.id,
          `${label}.columns_saved`,
          session.user.id,
          request.id,
          {
            columns,
            removed,
          },
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
      return { columns };
    },
  );
}
