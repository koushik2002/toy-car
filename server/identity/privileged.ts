import { randomUUID } from 'node:crypto';
import { assertChanges, assertThat, BusinessRuleError, sql, type Db } from '../db/d1.js';
import type { FastifyInstance, FastifyReply } from '../http/framework.js';
import type { IdentityConfig, IdentityRole } from './routes.js';
import { requireIdentityRole } from './routes.js';

function fail(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: { code, message }, requestId: reply.request.id });
}

// How often to re-read and retry when a simultaneous change to the same person wins the race.
const MAX_ATTEMPTS = 3;

export async function registerPrivilegedIdentityRoutes(
  app: FastifyInstance,
  db: Db,
  config: IdentityConfig,
) {
  app.post<{ Body: { email: string; role: 'customer' | 'seller' | 'staff' | 'admin' } }>(
    '/api/admin/users/assign-role',
    {
      schema: {
        tags: ['Admin identity'],
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['email', 'role'],
          properties: {
            email: {
              type: 'string',
              minLength: 3,
              maxLength: 254,
              pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$',
            },
            role: { type: 'string', enum: ['customer', 'seller', 'staff', 'admin'] },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(db, request, reply, config, ['super_admin']);
      if (!session) return reply;
      const email = request.body.email.trim().toLowerCase();
      let result: 'missing' | 'self' | 'unchanged' | 'updated' = 'missing';
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        const user = await db.one<{
          id: string;
          role: IdentityRole;
          email_verified_at: string | null;
        }>(
          'SELECT id,role,email_verified_at FROM identity_users WHERE email=$1 AND disabled_at IS NULL',
          [email],
        );
        if (!user?.email_verified_at) result = 'missing';
        else if (user.id === session.user.id) result = 'self';
        else if (user.role === request.body.role) result = 'unchanged';
        else {
          const now = new Date().toISOString();
          try {
            // Atomic (formerly BEGIN … SELECT … FOR UPDATE … COMMIT): the role changes only if
            // the person still has the role read above and is still active and verified, and
            // the acting super admin still holds that role. Bumping auth_version and revoking
            // sessions in the same batch signs the person out everywhere.
            await db.batch([
              assertThat(
                `(SELECT count(*) FROM identity_users WHERE id=$1 AND role='super_admin'
                   AND disabled_at IS NULL) = 1`,
                [session.user.id],
                'ACTOR_NOT_SUPER_ADMIN',
              ),
              sql(
                `UPDATE identity_users SET role=$2,auth_version=auth_version+1,updated_at=$4
                 WHERE id=$1 AND role=$3 AND disabled_at IS NULL AND email_verified_at IS NOT NULL`,
                [user.id, request.body.role, user.role, now],
              ),
              assertChanges(1, 'ROLE_STALE'),
              sql(
                'UPDATE identity_sessions SET revoked_at=$2 WHERE user_id=$1 AND revoked_at IS NULL',
                [user.id, now],
              ),
              sql(
                `INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,metadata)
                 VALUES($1,$2,'user.role_changed',$3,$4,$5)`,
                [
                  randomUUID(),
                  session.user.id,
                  user.id,
                  request.id,
                  JSON.stringify({ from: user.role, to: request.body.role }),
                ],
              ),
            ]);
            result = 'updated';
          } catch (error) {
            if (error instanceof BusinessRuleError && error.rule === 'ACTOR_NOT_SUPER_ADMIN')
              return fail(reply, 403, 'FORBIDDEN', 'Your account cannot perform this action.');
            // Someone changed this person at the same moment: read again and decide afresh.
            if (
              error instanceof BusinessRuleError &&
              error.rule === 'ROLE_STALE' &&
              attempt < MAX_ATTEMPTS
            )
              continue;
            throw error;
          }
        }
        break;
      }
      if (result === 'missing')
        return fail(reply, 404, 'USER_NOT_FOUND', 'Use a verified, active customer account.');
      if (result === 'self')
        return fail(
          reply,
          409,
          'SELF_ROLE_CHANGE',
          'Super admins cannot change their own role here.',
        );
      return { status: result, role: request.body.role };
    },
  );
}
