import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Pool } from 'pg';
import type { IdentityConfig } from '../identity/routes.js';
import { requireIdentityRole } from '../identity/routes.js';

function fail(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: { code, message }, requestId: reply.request.id });
}

const idParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', format: 'uuid' } },
} as const;
const draftBody = {
  type: 'object',
  additionalProperties: false,
  required: ['label', 'payload'],
  properties: {
    label: { type: 'string', minLength: 1, maxLength: 80 },
    // The screen's own bill state (lines, customer, payment). It never reserves stock and is
    // re-priced and re-checked by the server when the bill is finally issued.
    payload: { type: 'object', maxProperties: 20 },
    version: { type: 'integer', minimum: 1 },
  },
} as const;

/**
 * Held bills: a cashier can park a bill (customer went to fetch cash) and serve the next person,
 * then recall it. Sellers see only their own held bills; admins see everyone's.
 */
export async function registerBillingDraftRoutes(
  app: FastifyInstance,
  pool: Pool,
  auth: IdentityConfig,
) {
  const roles = ['seller', 'admin', 'super_admin'] as const;

  app.get('/api/billing/drafts', { schema: { tags: ['Billing'] } }, async (request, reply) => {
    const session = await requireIdentityRole(pool, request, reply, auth, [...roles]);
    if (!session) return reply;
    const seller = session.user.role === 'seller';
    const rows = await pool.query(
      `SELECT d.id,d.label,d.payload,d.version,d.updated_at,u.name AS held_by
         FROM billing_drafts d JOIN identity_users u ON u.id=d.created_by
        WHERE true ${seller ? 'AND d.created_by=$1' : ''}
        ORDER BY d.updated_at DESC LIMIT 50`,
      seller ? [session.user.id] : [],
    );
    return reply.header('Cache-Control', 'no-store').send({
      items: rows.rows.map((row) => ({
        id: row.id,
        label: row.label,
        payload: row.payload,
        version: row.version,
        updatedAt: row.updated_at,
        heldBy: row.held_by,
      })),
    });
  });

  app.post<{ Body: { label: string; payload: Record<string, unknown> } }>(
    '/api/billing/drafts',
    { bodyLimit: 256 * 1024, schema: { tags: ['Billing'], body: draftBody } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...roles]);
      if (!session) return reply;
      const count = await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM billing_drafts WHERE created_by=$1',
        [session.user.id],
      );
      if (count.rows[0].n >= 20)
        return fail(reply, 409, 'TOO_MANY_HELD_BILLS', 'Issue or discard some held bills first.');
      const id = randomUUID();
      await pool.query(
        'INSERT INTO billing_drafts(id,created_by,label,payload) VALUES($1,$2,$3,$4)',
        [id, session.user.id, request.body.label.trim(), JSON.stringify(request.body.payload)],
      );
      return reply.code(201).send({ draft: { id, version: 1 } });
    },
  );

  app.put<{
    Params: { id: string };
    Body: { label: string; payload: Record<string, unknown>; version?: number };
  }>(
    '/api/billing/drafts/:id',
    { bodyLimit: 256 * 1024, schema: { tags: ['Billing'], params: idParams, body: draftBody } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...roles]);
      if (!session) return reply;
      const updated = await pool.query<{ version: number }>(
        `UPDATE billing_drafts SET label=$2,payload=$3,version=version+1,updated_at=now()
          WHERE id=$1 AND ($4::uuid IS NULL OR created_by=$4) AND ($5::int IS NULL OR version=$5)
          RETURNING version`,
        [
          request.params.id,
          request.body.label.trim(),
          JSON.stringify(request.body.payload),
          session.user.role === 'seller' ? session.user.id : null,
          request.body.version ?? null,
        ],
      );
      if (!updated.rowCount)
        return fail(
          reply,
          409,
          'DRAFT_CHANGED',
          'This held bill was changed or removed elsewhere.',
        );
      return { draft: { id: request.params.id, version: updated.rows[0].version } };
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/api/billing/drafts/:id',
    { schema: { tags: ['Billing'], params: idParams } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [...roles]);
      if (!session) return reply;
      const seller = session.user.role === 'seller';
      const removed = await pool.query(
        `DELETE FROM billing_drafts WHERE id=$1 ${seller ? 'AND created_by=$2' : ''}`,
        seller ? [request.params.id, session.user.id] : [request.params.id],
      );
      if (!removed.rowCount) return fail(reply, 404, 'DRAFT_NOT_FOUND', 'Held bill not found.');
      return reply.code(204).send();
    },
  );
}
