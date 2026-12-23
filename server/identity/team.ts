import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { ensureSeriesPrefix, seriesKey } from '../catalogue/series-codes.js';
import { requireIdentityRole, type IdentityConfig, type IdentityRole } from './routes.js';

/** A column of the Team sheet: a built-in one the owner can hide, or one of their own. */
export type TeamColumn = {
  id: string;
  label: string;
  type: 'text' | 'number' | 'date';
  visible: boolean;
};
export const builtinTeamColumns = ['email', 'role', 'status', 'notes', 'added'];
const isCustom = (id: string) => id.startsWith('custom-');
const assignable = ['customer', 'seller', 'staff', 'admin'] as const;
const idParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', format: 'uuid' } },
} as const;

function problem(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: { code, message }, requestId: reply.request.id });
}

async function loadColumns(db: Pick<Pool, 'query'>): Promise<TeamColumn[]> {
  const result = await db.query<{ settings: { columns?: TeamColumn[] } }>(
    'SELECT settings FROM team_sheet_settings WHERE singleton=true',
  );
  return result.rows[0]?.settings.columns ?? [];
}

async function audit(
  db: Pick<PoolClient, 'query'>,
  actorId: string,
  action: string,
  entityId: string | null,
  requestId: string,
  metadata: unknown,
) {
  await db.query(
    `INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,metadata)
     VALUES($1,$2,$3,$4,$5,$6)`,
    [randomUUID(), actorId, action, entityId, requestId, JSON.stringify(metadata)],
  );
}

/** True when somebody other than `exceptId` is an active super admin (so one always remains). */
async function otherSuperAdmin(client: PoolClient, exceptId: string) {
  const rows = await client.query(
    `SELECT id FROM identity_users WHERE role='super_admin' AND disabled_at IS NULL AND id<>$1
     FOR UPDATE`,
    [exceptId],
  );
  return (rows.rowCount ?? 0) > 0;
}

export async function registerTeamRoutes(app: FastifyInstance, pool: Pool, auth: IdentityConfig) {
  const superOnly = (request: Parameters<typeof requireIdentityRole>[1], reply: FastifyReply) =>
    requireIdentityRole(pool, request, reply, auth, ['super_admin']);

  app.get('/api/admin/team', { schema: { tags: ['Admin team'] } }, async (request, reply) => {
    const session = await superOnly(request, reply);
    if (!session) return reply;
    const rows = await pool.query<{
      id: string;
      name: string;
      email: string;
      role: IdentityRole;
      disabled_at: Date | null;
      email_verified_at: Date | null;
      created_at: Date;
      team_notes: string | null;
      custom_fields: Record<string, string>;
    }>(
      `SELECT id,name,email,role,disabled_at,email_verified_at,created_at,team_notes,custom_fields
         FROM identity_users WHERE role<>'customer'
        ORDER BY CASE role WHEN 'super_admin' THEN 0 WHEN 'admin' THEN 1 WHEN 'staff' THEN 2 ELSE 3 END,
                 lower(name),id LIMIT 500`,
    );
    return reply.header('Cache-Control', 'no-store').send({
      items: rows.rows.map((row) => ({
        id: row.id,
        name: row.name,
        email: row.email,
        role: row.role,
        disabled: row.disabled_at !== null,
        verified: row.email_verified_at !== null,
        createdAt: row.created_at,
        notes: row.team_notes ?? '',
        customFields: row.custom_fields ?? {},
        self: row.id === session.user.id,
      })),
    });
  });

  app.get('/api/admin/team-columns', async (request, reply) => {
    if (!(await superOnly(request, reply))) return reply;
    return reply.header('Cache-Control', 'no-store').send({ columns: await loadColumns(pool) });
  });

  app.put<{ Body: { columns: TeamColumn[] } }>(
    '/api/admin/team-columns',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['columns'],
          properties: {
            columns: {
              type: 'array',
              maxItems: 30 + builtinTeamColumns.length,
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
      const session = await superOnly(request, reply);
      if (!session) return reply;
      const columns = request.body.columns.map((column) => ({
        ...column,
        label: column.label.trim().replace(/\s+/g, ' '),
      }));
      const bad = (message: string) => reply.code(400).send({ error: { message } });
      if (new Set(columns.map((c) => c.id)).size !== columns.length)
        return bad('Column IDs must be unique.');
      if (columns.some((c) => !isCustom(c.id) && !builtinTeamColumns.includes(c.id)))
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
        await client.query('UPDATE team_sheet_settings SET settings=$1 WHERE singleton=true', [
          JSON.stringify({ columns }),
        ]);
        if (removed.length)
          await client.query(
            `UPDATE identity_users SET custom_fields=custom_fields - $1::text[]
             WHERE role<>'customer' AND custom_fields ?| $1::text[]`,
            [removed],
          );
        await audit(client, session.user.id, 'team.columns_saved', null, request.id, {
          columns,
          removed,
        });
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

  // Gives an existing, verified account team access. Only the email is needed.
  app.post<{
    Body: { email: string; role?: 'seller' | 'staff' | 'admin'; name?: string; notes?: string };
  }>(
    '/api/admin/team',
    {
      schema: {
        tags: ['Admin team'],
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['email'],
          properties: {
            email: {
              type: 'string',
              minLength: 3,
              maxLength: 254,
              pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$',
            },
            role: { enum: ['seller', 'staff', 'admin'] },
            name: { type: 'string', maxLength: 100 },
            notes: { type: 'string', maxLength: 500 },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await superOnly(request, reply);
      if (!session) return reply;
      const role = request.body.role ?? 'seller';
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const found = await client.query<{
          id: string;
          name: string;
          role: IdentityRole;
          email_verified_at: Date | null;
          disabled_at: Date | null;
        }>(
          'SELECT id,name,role,email_verified_at,disabled_at FROM identity_users WHERE email=$1 FOR UPDATE',
          [request.body.email.trim().toLowerCase()],
        );
        const user = found.rows[0];
        let failure: [number, string, string] | null = null;
        if (!user)
          failure = [
            404,
            'USER_NOT_FOUND',
            'No account has this email yet. Ask the person to create and verify their account first.',
          ];
        else if (!user.email_verified_at)
          failure = [409, 'USER_NOT_VERIFIED', 'This account has not verified its email yet.'];
        else if (user.disabled_at)
          failure = [409, 'USER_DISABLED', 'This account is disabled. Enable it from the sheet.'];
        else if (user.role !== 'customer')
          failure = [409, 'ALREADY_TEAM', 'This person is already on the team.'];
        if (failure) {
          await client.query('ROLLBACK');
          return problem(reply, ...failure);
        }
        const name = request.body.name?.trim();
        await client.query(
          `UPDATE identity_users SET role=$2,auth_version=auth_version+1,
             name=COALESCE(NULLIF($3,''),name),team_notes=NULLIF($4,''),updated_at=now() WHERE id=$1`,
          [user.id, role, name ?? '', request.body.notes?.trim() ?? ''],
        );
        await client.query(
          'UPDATE identity_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL',
          [user.id],
        );
        await audit(client, session.user.id, 'user.role_changed', user.id, request.id, {
          from: user.role,
          to: role,
          via: 'team sheet',
        });
        await client.query('COMMIT');
        return reply.code(201).send({ id: user.id, role });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
  );

  // Edits one member's name, role, note or own-column values. Every field is optional.
  app.patch<{
    Params: { id: string };
    Body: {
      name?: string;
      role?: (typeof assignable)[number];
      notes?: string;
      customFields?: Record<string, string>;
    };
  }>(
    '/api/admin/team/:id',
    {
      schema: {
        tags: ['Admin team'],
        params: idParams,
        body: {
          type: 'object',
          additionalProperties: false,
          minProperties: 1,
          properties: {
            name: { type: 'string', maxLength: 100 },
            role: { enum: [...assignable] },
            notes: { type: 'string', maxLength: 500 },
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
      const session = await superOnly(request, reply);
      if (!session) return reply;
      const { role, notes, customFields } = request.body;
      const entries = Object.entries(customFields ?? {}).map(([k, v]) => [k, v.trim()] as const);
      if (entries.length) {
        const defined = new Set((await loadColumns(pool)).map((c) => c.id));
        if (entries.some(([key]) => !defined.has(key)))
          return problem(reply, 400, 'UNKNOWN_COLUMN', 'Unknown column. Reload and try again.');
      }
      const set = Object.fromEntries(entries.filter(([, value]) => value));
      const clear = entries.filter(([, value]) => !value).map(([key]) => key);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const found = await client.query<{ id: string; email: string; role: IdentityRole }>(
          `SELECT id,email,role FROM identity_users WHERE id=$1 AND role<>'customer' FOR UPDATE`,
          [request.params.id],
        );
        const member = found.rows[0];
        let failure: [number, string, string] | null = null;
        if (!member) failure = [404, 'MEMBER_NOT_FOUND', 'Team member not found.'];
        else if (role && role !== member.role) {
          if (member.id === session.user.id)
            failure = [409, 'SELF_ROLE_CHANGE', 'Super admins cannot change their own role here.'];
          else if (member.role === 'super_admin' && !(await otherSuperAdmin(client, member.id)))
            failure = [409, 'LAST_SUPER_ADMIN', 'The last super admin cannot be demoted.'];
        }
        if (failure) {
          await client.query('ROLLBACK');
          return problem(reply, ...failure);
        }
        const roleChanged = !!role && role !== member.role;
        const name = request.body.name?.trim();
        await client.query(
          `UPDATE identity_users SET
             name=CASE WHEN $2::text IS NULL THEN name WHEN $2='' THEN split_part(email,'@',1) ELSE $2 END,
             team_notes=CASE WHEN $3::text IS NULL THEN team_notes ELSE NULLIF($3,'') END,
             role=CASE WHEN $4::boolean THEN $5 ELSE role END,
             auth_version=CASE WHEN $4::boolean THEN auth_version+1 ELSE auth_version END,
             custom_fields=(custom_fields - $6::text[]) || $7::jsonb, updated_at=now()
           WHERE id=$1`,
          [
            member.id,
            name ?? null,
            notes === undefined ? null : notes.trim(),
            roleChanged,
            role ?? member.role,
            clear,
            JSON.stringify(set),
          ],
        );
        if (roleChanged) {
          await client.query(
            'UPDATE identity_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL',
            [member.id],
          );
          await audit(client, session.user.id, 'user.role_changed', member.id, request.id, {
            from: member.role,
            to: role,
            via: 'team sheet',
          });
        }
        if (name !== undefined || notes !== undefined || entries.length)
          await audit(client, session.user.id, 'team.updated', member.id, request.id, {
            name,
            notes,
            set,
            clear,
          });
        await client.query('COMMIT');
        return { saved: true, roleChanged };
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
  );

  // Disabling signs the person out everywhere and blocks sign-in; nothing is deleted.
  app.post<{ Params: { id: string }; Body: { disabled: boolean } }>(
    '/api/admin/team/:id/status',
    {
      schema: {
        tags: ['Admin team'],
        params: idParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['disabled'],
          properties: { disabled: { type: 'boolean' } },
        },
      },
    },
    async (request, reply) => {
      const session = await superOnly(request, reply);
      if (!session) return reply;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const found = await client.query<{ id: string; role: IdentityRole; disabled_at: Date }>(
          `SELECT id,role,disabled_at FROM identity_users WHERE id=$1 AND role<>'customer' FOR UPDATE`,
          [request.params.id],
        );
        const member = found.rows[0];
        let failure: [number, string, string] | null = null;
        if (!member) failure = [404, 'MEMBER_NOT_FOUND', 'Team member not found.'];
        else if (request.body.disabled && member.id === session.user.id)
          failure = [409, 'SELF_DISABLE', 'You cannot disable your own account.'];
        else if (
          request.body.disabled &&
          member.role === 'super_admin' &&
          !(await otherSuperAdmin(client, member.id))
        )
          failure = [409, 'LAST_SUPER_ADMIN', 'The last super admin cannot be disabled.'];
        if (failure) {
          await client.query('ROLLBACK');
          return problem(reply, ...failure);
        }
        await client.query(
          `UPDATE identity_users SET disabled_at=CASE WHEN $2::boolean THEN COALESCE(disabled_at,now()) END,
             auth_version=auth_version+1,updated_at=now() WHERE id=$1`,
          [member.id, request.body.disabled],
        );
        if (request.body.disabled)
          await client.query(
            'UPDATE identity_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL',
            [member.id],
          );
        await audit(
          client,
          session.user.id,
          request.body.disabled ? 'team.disabled' : 'team.enabled',
          member.id,
          request.id,
          {},
        );
        await client.query('COMMIT');
        return { disabled: request.body.disabled };
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
  );

  // Registers a brand and series so it gets its permanent six-digit prefix before any product.
  app.post<{ Body: { brand: string; series: string } }>(
    '/api/admin/series-codes',
    {
      schema: {
        tags: ['Admin team'],
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['brand', 'series'],
          properties: {
            brand: { type: 'string', maxLength: 100, pattern: '\\S' },
            series: { type: 'string', maxLength: 100, pattern: '\\S' },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await superOnly(request, reply);
      if (!session) return reply;
      const brand = request.body.brand.trim();
      const series = request.body.series.trim();
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const existing = await client.query(
          'SELECT 1 FROM catalogue_series_codes WHERE series_key=$1',
          [seriesKey(brand, series)],
        );
        const { prefix } = await ensureSeriesPrefix(client, brand, series);
        const created = !existing.rowCount;
        if (created)
          await audit(client, session.user.id, 'series_code.created', null, request.id, {
            brand,
            series,
            prefix,
          });
        await client.query('COMMIT');
        return reply.code(created ? 201 : 200).send({ brand, series, prefix, created });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
  );
}
