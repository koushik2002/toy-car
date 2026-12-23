import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { requireIdentityRole, type IdentityConfig } from '../identity/routes.js';

/** A column of the Customers sheet: a built-in one the owner can hide, or one of their own. */
export type CustomerColumn = {
  id: string;
  label: string;
  type: 'text' | 'number' | 'date';
  visible: boolean;
};
export const builtinCustomerColumns = ['email', 'phone', 'city', 'joined', 'orders', 'lifetime'];
const isCustom = (id: string) => id.startsWith('custom-');

async function loadColumns(db: Pick<Pool, 'query'>): Promise<CustomerColumn[]> {
  const result = await db.query<{ settings: { columns?: CustomerColumn[] } }>(
    'SELECT settings FROM customer_sheet_settings WHERE singleton=true',
  );
  return result.rows[0]?.settings.columns ?? [];
}

export async function registerCustomerSheet(
  app: FastifyInstance,
  pool: Pool,
  auth: IdentityConfig,
) {
  app.get('/api/admin/customer-columns', async (request, reply) => {
    if (!(await requireIdentityRole(pool, request, reply, auth, ['admin', 'super_admin'])))
      return reply;
    return reply.header('Cache-Control', 'no-store').send({ columns: await loadColumns(pool) });
  });

  app.put<{ Body: { columns: CustomerColumn[] } }>(
    '/api/admin/customer-columns',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['columns'],
          properties: {
            columns: {
              type: 'array',
              maxItems: 30 + builtinCustomerColumns.length,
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
      if (columns.some((c) => !isCustom(c.id) && !builtinCustomerColumns.includes(c.id)))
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
        await client.query('UPDATE customer_sheet_settings SET settings=$1 WHERE singleton=true', [
          JSON.stringify({ columns }),
        ]);
        // Deleting a column deletes its values, so a later column with the same ID starts empty.
        if (removed.length)
          await client.query(
            `UPDATE identity_users SET custom_fields=custom_fields - $1::text[]
             WHERE custom_fields ?| $1::text[]`,
            [removed],
          );
        await client.query(
          `INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,metadata)
           VALUES($1,$2,'customers.columns_saved',$2,$3,$4)`,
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

  // Changes a collector's name or phone and the owner's own column values. Email stays as is,
  // because it is how the collector signs in. A blank custom value clears that field.
  app.patch<{
    Params: { id: string };
    Body: { name?: string; phone?: string; customFields?: Record<string, string> };
  }>(
    '/api/admin/customers/:id',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', format: 'uuid' } },
        },
        body: {
          type: 'object',
          additionalProperties: false,
          minProperties: 1,
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 100, pattern: '\\S' },
            phone: { type: 'string', pattern: '^(\\+?[1-9][0-9]{7,14})?$' },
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
      const { name, phone, customFields } = request.body;
      const entries = Object.entries(customFields ?? {}).map(([k, v]) => [k, v.trim()] as const);
      if (entries.length) {
        const defined = new Set((await loadColumns(pool)).map((c) => c.id));
        if (entries.some(([key]) => !defined.has(key)))
          return reply
            .code(400)
            .send({ error: { message: 'Unknown column. Reload and try again.' } });
      }
      const set = Object.fromEntries(entries.filter(([, value]) => value));
      const clear = entries.filter(([, value]) => !value).map(([key]) => key);
      const result = await pool.query<{ custom_fields: Record<string, string> }>(
        `UPDATE identity_users SET name=COALESCE($2,name), phone=COALESCE($3,phone),
           custom_fields=(custom_fields - $4::text[]) || $5::jsonb, updated_at=now()
         WHERE id=$1 AND role='customer' RETURNING custom_fields`,
        [request.params.id, name?.trim() ?? null, phone ?? null, clear, JSON.stringify(set)],
      );
      if (!result.rowCount)
        return reply.code(404).send({ error: { message: 'Customer not found.' } });
      await pool.query(
        `INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,metadata)
         VALUES($1,$2,'customers.updated',$3,$4,$5)`,
        [
          randomUUID(),
          session.user.id,
          request.params.id,
          request.id,
          JSON.stringify({ name, phone, set, clear }),
        ],
      );
      return { saved: true, customFields: result.rows[0].custom_fields };
    },
  );
}
