import type { FastifyInstance, FastifyReply } from '../http/framework.js';
import type { Db } from '../db/d1.js';
import type { IdentityConfig } from '../identity/routes.js';
import { requireIdentityRole } from '../identity/routes.js';

function fail(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: { code, message }, requestId: reply.request.id });
}

/**
 * Payments Razorpay captured that could not be applied automatically: they arrived after the
 * order expired, did not match the order, or were a second payment. Staff refund or reconcile
 * them in Razorpay and record what they did here.
 */
export async function registerPaymentReviewRoutes(
  app: FastifyInstance,
  db: Db,
  auth: IdentityConfig,
) {
  app.get<{ Querystring: { resolved?: boolean } }>(
    '/api/admin/payment-reviews',
    {
      schema: {
        tags: ['Admin payments'],
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { resolved: { type: 'boolean' } },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(db, request, reply, auth, ['admin', 'super_admin']);
      if (!session) return reply;
      const rows = await db.query<Record<string, string | number | null>>(
        `SELECT e.body_sha256 AS key,e.provider_payment_id,e.provider_order_id,e.reason,
           e.received_at,o.id AS order_id,o.order_number,o.status AS order_status,o.total_paise,
           u.name AS customer_name,u.email AS customer_email,
           r.note,r.resolved_at,ru.name AS resolved_by
          FROM commerce_payment_events e
          LEFT JOIN commerce_orders o ON o.id=e.order_id
          LEFT JOIN identity_users u ON u.id=o.customer_id
          LEFT JOIN commerce_payment_review_resolutions r ON r.event_key=e.body_sha256
          LEFT JOIN identity_users ru ON ru.id=r.resolved_by
         WHERE e.outcome='requires_review' AND (r.event_key IS NULL) = $1
         ORDER BY e.received_at DESC LIMIT 200`,
        [!request.query.resolved],
      );
      return {
        items: rows.rows.map((row) => ({
          key: String(row.key).trim(),
          paymentId: row.provider_payment_id,
          providerOrderId: row.provider_order_id,
          reason: row.reason,
          receivedAt: row.received_at,
          orderId: row.order_id,
          orderNumber: row.order_number,
          orderStatus: row.order_status,
          totalPaise: row.total_paise,
          customerName: row.customer_name,
          customerEmail: row.customer_email,
          resolution: row.resolved_at
            ? { note: row.note, resolvedAt: row.resolved_at, resolvedBy: row.resolved_by }
            : null,
        })),
      };
    },
  );

  app.post<{ Params: { key: string }; Body: { note: string } }>(
    '/api/admin/payment-reviews/:key/resolve',
    {
      schema: {
        tags: ['Admin payments'],
        params: {
          type: 'object',
          required: ['key'],
          properties: { key: { type: 'string', pattern: '^[a-f0-9]{64}$' } },
        },
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['note'],
          properties: { note: { type: 'string', minLength: 3, maxLength: 500 } },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(db, request, reply, auth, ['admin', 'super_admin']);
      if (!session) return reply;
      const event = await db.query(
        "SELECT 1 FROM commerce_payment_events WHERE body_sha256=$1 AND outcome='requires_review'",
        [request.params.key],
      );
      if (!event.rows.length)
        return fail(reply, 404, 'REVIEW_NOT_FOUND', 'Payment review not found.');
      const inserted = await db.query(
        `INSERT INTO commerce_payment_review_resolutions(event_key,note,resolved_by)
         VALUES($1,$2,$3) ON CONFLICT (event_key) DO NOTHING`,
        [request.params.key, request.body.note.trim(), session.user.id],
      );
      if (!inserted.rowCount)
        return fail(reply, 409, 'REVIEW_ALREADY_RESOLVED', 'This payment was already resolved.');
      return reply.code(201).send({ resolved: true });
    },
  );
}
