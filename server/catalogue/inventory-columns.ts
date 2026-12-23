import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { requireIdentityRole, type IdentityConfig } from '../identity/routes.js';

/** A column of the Individual pieces sheet: a built-in one the owner can hide, or one of their own. */
export type InventoryColumn = {
  id: string;
  label: string;
  type: 'text' | 'number' | 'date';
  visible: boolean;
};
/** Built-in editable columns. Their order and visibility are saved with the custom ones. */
export const builtinInventoryColumns = ['stockType', 'stockSource', 'cost'];
const isCustom = (id: string) => id.startsWith('custom-');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function loadColumns(db: Pick<Pool, 'query'>): Promise<InventoryColumn[]> {
  const result = await db.query<{ settings: { columns?: InventoryColumn[] } }>(
    'SELECT settings FROM inventory_sheet_settings WHERE singleton=true',
  );
  return result.rows[0]?.settings.columns ?? [];
}

export async function registerInventoryColumns(
  app: FastifyInstance,
  pool: Pool,
  auth: IdentityConfig,
) {
  app.get('/api/admin/inventory-columns', async (request, reply) => {
    if (!(await requireIdentityRole(pool, request, reply, auth, ['admin', 'super_admin'])))
      return reply;
    return reply.header('Cache-Control', 'no-store').send({ columns: await loadColumns(pool) });
  });

  app.put<{ Body: { columns: InventoryColumn[] } }>(
    '/api/admin/inventory-columns',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['columns'],
          properties: {
            columns: {
              type: 'array',
              maxItems: 30 + builtinInventoryColumns.length,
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
      if (columns.some((c) => !isCustom(c.id) && !builtinInventoryColumns.includes(c.id)))
        return bad('Custom column IDs start with custom-.');
      if (columns.filter((c) => isCustom(c.id)).length > 30)
        return bad('Add up to 30 custom columns.');
      if (new Set(columns.map((c) => c.label.toLowerCase())).size !== columns.length)
        return bad('Give each column a different name.');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const before = await loadColumns(client);
        const removed = before
          .map((c) => c.id)
          .filter((id) => isCustom(id) && !columns.some((c) => c.id === id));
        await client.query('UPDATE inventory_sheet_settings SET settings=$1 WHERE singleton=true', [
          JSON.stringify({ columns }),
        ]);
        // Deleting a column deletes its values, so a later column with the same ID starts empty.
        if (removed.length)
          await client.query(
            `UPDATE inventory_units SET custom_fields=custom_fields - $1::text[]
             WHERE custom_fields ?| $1::text[]`,
            [removed],
          );
        await client.query(
          `INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,metadata)
           VALUES($1,$2,'inventory.columns_saved',$2,$3,$4)`,
          [randomUUID(), session.user.id, request.id, JSON.stringify({ columns, removed })],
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

  // Saves the owner's own column values for one piece. A blank value clears the field.
  app.patch<{ Params: { id: string }; Body: { customFields: Record<string, string> } }>(
    '/api/admin/units/:id/custom-fields',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['customFields'],
          properties: {
            customFields: {
              type: 'object',
              minProperties: 1,
              maxProperties: 30,
              propertyNames: { pattern: '^custom-[A-Za-z0-9_-]{1,80}$' },
              additionalProperties: { type: 'string', maxLength: 500 },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const { id } = request.params;
      if (!uuid.test(id))
        return reply.code(400).send({ error: { message: 'Invalid piece reference.' } });
      const defined = new Set((await loadColumns(pool)).map((c) => c.id));
      const entries = Object.entries(request.body.customFields).map(
        ([key, value]) => [key, value.trim()] as const,
      );
      const unknown = entries.find(([key]) => !defined.has(key));
      if (unknown)
        return reply
          .code(400)
          .send({ error: { message: 'Unknown column. Reload and try again.' } });
      const set = Object.fromEntries(entries.filter(([, value]) => value));
      const clear = entries.filter(([, value]) => !value).map(([key]) => key);
      const result = await pool.query(
        `UPDATE inventory_units SET custom_fields=(custom_fields - $2::text[]) || $3::jsonb
         WHERE id=$1 RETURNING custom_fields`,
        [id, clear, JSON.stringify(set)],
      );
      if (!result.rowCount) return reply.code(404).send({ error: { message: 'Piece not found.' } });
      await pool.query(
        `INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,metadata)
         VALUES($1,$2,'inventory.unit_custom_fields_updated',$3,$4,$5)`,
        [randomUUID(), session.user.id, id, request.id, JSON.stringify({ set, clear })],
      );
      return { saved: true, customFields: result.rows[0].custom_fields };
    },
  );
}
