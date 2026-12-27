import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from '../http/framework.js';
import {
  assertChanges,
  assertThat,
  BusinessRuleError,
  DatabaseError,
  nowIso,
  sql,
  type Db,
  type Statement,
} from '../db/d1.js';
import type { ServerConfig } from '../config.js';
import type { IdentityConfig } from '../identity/routes.js';
import { requireIdentityRole } from '../identity/routes.js';
import { RazorpayClient, type RazorpayRefund } from './razorpay.js';

type LoyaltyPolicy = {
  id: string;
  earn_points_per_100_rupees: number;
  redeem_paise_per_point: number;
  minimum_redeem_points: number;
  maximum_redeem_points: number | null;
  active: boolean;
  created_at: string;
  activated_at: string | null;
};

function fail(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: { code, message }, requestId: reply.request.id });
}

function exposePolicy(row: LoyaltyPolicy) {
  return {
    id: row.id,
    earnPointsPer100Rupees: row.earn_points_per_100_rupees,
    redeemPaisePerPoint: row.redeem_paise_per_point,
    minimumRedeemPoints: row.minimum_redeem_points,
    maximumRedeemPoints: row.maximum_redeem_points,
    active: row.active,
    createdAt: row.created_at,
    activatedAt: row.activated_at,
  };
}

const idParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', format: 'uuid' } },
};

type RefundSettlement = {
  orderId: string;
  customerId: string;
  refundId: string;
  actorId: string;
  note: string;
};

/** Order states a refund may be taken against. */
const refundableStatuses = [
  'paid',
  'processing',
  'shipped',
  'out_for_delivery',
  'delivered',
  'refunded',
];

/** How long a source refund may stay unconfirmed before Refresh treats it as never sent. */
export const unconfirmedRefundGraceMs = 10 * 60 * 1000;

/** Razorpay receipt derived from the request's idempotency key, identical on every retry. */
export function refundReceipt(idempotencyKey: string) {
  return `tk_${idempotencyKey.replaceAll('-', '')}`;
}

/**
 * Once confirmed refunds cover the whole order: mark it refunded and reverse its loyalty and
 * wallet effects. Returned as statements for the caller's batch. Every statement re-evaluates,
 * inside the batch, that this refund has succeeded and that succeeded refunds equal the order
 * total, so it does nothing otherwise; every write is keyed by source_key, so repeating it is
 * harmless.
 */
function settleFullRefundStatements(s: RefundSettlement, now: string): Statement[] {
  // $1 order, $2 refund (shared by every statement below).
  const settled = `(SELECT status FROM commerce_refunds WHERE id=$2)='succeeded'
    AND (SELECT COALESCE(SUM(amount_paise),0) FROM commerce_refunds
          WHERE order_id=$1 AND status='succeeded')
      = (SELECT total_paise FROM commerce_orders WHERE id=$1)`;
  const statements: Statement[] = [
    sql(`UPDATE commerce_orders SET status='refunded',updated_at=$3 WHERE id=$1 AND ${settled}`, [
      s.orderId,
      s.refundId,
      now,
    ]),
    sql(
      `INSERT INTO commerce_order_events(id,order_id,status,note,actor_id,source_key)
       SELECT $3,$1,'refunded',$4,$5,$6 WHERE ${settled}
       ON CONFLICT (source_key) DO NOTHING`,
      [s.orderId, s.refundId, randomUUID(), s.note, s.actorId, `refund:${s.refundId}`],
    ),
  ];
  const reversals: [kind: string, sign: string, reason: string, suffix: string][] = [
    ['earn', 'total>0', 'Reversed after full refund', 'loyalty'],
    ['redeem', 'total<0', 'Restored after full refund', 'redeem'],
  ];
  for (const [kind, sign, reason, suffix] of reversals)
    statements.push(
      sql(
        `INSERT INTO commerce_loyalty_entries
          (id,customer_id,order_id,points,kind,reason,source_key,created_by)
         SELECT $3,$4,$1,-total,'reversal',$7,$5,$6
           FROM (SELECT SUM(points) AS total FROM commerce_loyalty_entries
                  WHERE order_id=$1 AND kind=$8)
          WHERE ${sign} AND ${settled}
         ON CONFLICT (source_key) DO NOTHING`,
        [
          s.orderId,
          s.refundId,
          randomUUID(),
          s.customerId,
          `refund:${s.refundId}:${suffix}`,
          s.actorId,
          reason,
          kind,
        ],
      ),
    );
  statements.push(
    sql(
      `INSERT INTO commerce_wallet_entries
        (id,customer_id,order_id,amount_paise,kind,reason,source_key,created_by)
       SELECT $3,$4,$1,-total,'reversal','Restored after full refund',$5,$6
         FROM (SELECT SUM(amount_paise) AS total FROM commerce_wallet_entries
                WHERE order_id=$1 AND kind='checkout')
        WHERE total<0 AND ${settled}
       ON CONFLICT (source_key) DO NOTHING`,
      [s.orderId, s.refundId, randomUUID(), s.customerId, `refund:${s.refundId}:wallet`, s.actorId],
    ),
  );
  return statements;
}

/**
 * Stores Razorpay's answer for a processing refund and settles the order once it succeeded, in
 * one batch. Only a refund still 'processing' takes the provider's answer (a concurrent Refresh
 * that already recorded it wins); the settlement re-checks the stored status in the batch.
 */
async function recordProviderRefund(
  pool: Db,
  refundId: string,
  provider: RazorpayRefund,
  s: Omit<RefundSettlement, 'refundId'>,
) {
  const next =
    provider.status === 'processed'
      ? 'succeeded'
      : provider.status === 'failed'
        ? 'failed'
        : 'processing';
  const now = nowIso();
  await pool.batch([
    sql(
      `UPDATE commerce_refunds SET status=$2,provider_refund_id=COALESCE(provider_refund_id,$3),
        completed_at=CASE WHEN $2 IN ('succeeded','failed') THEN $4 END
        WHERE id=$1 AND status='processing'`,
      [refundId, next, provider.id, now],
    ),
    ...settleFullRefundStatements({ ...s, refundId }, now),
  ]);
  const final = await pool.one<{ status: 'processing' | 'succeeded' | 'failed' }>(
    'SELECT status FROM commerce_refunds WHERE id=$1',
    [refundId],
  );
  return final!.status;
}

export async function registerFinanceRoutes(
  app: FastifyInstance,
  pool: Db,
  auth: IdentityConfig,
  config: ServerConfig,
  transport: typeof fetch = fetch,
) {
  app.get<{ Querystring: { q?: string } }>(
    '/api/admin/finance-customers',
    {
      schema: {
        tags: ['Admin finance'],
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { q: { type: 'string', maxLength: 200 } },
        },
      },
    },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, ['super_admin']))) return reply;
      const query = request.query.q?.trim() || '';
      const result = await pool.query<{
        id: string;
        name: string;
        email: string;
      }>(
        `SELECT id,name,email FROM identity_users
          WHERE role='customer' AND disabled_at IS NULL
            AND ($1='' OR name LIKE '%' || $1 || '%' OR email LIKE '%' || $1 || '%')
          ORDER BY name,email LIMIT 50`,
        [query],
      );
      return { items: result.rows };
    },
  );

  app.get('/api/finance', { schema: { tags: ['Customer finance'] } }, async (request, reply) => {
    const session = await requireIdentityRole(pool, request, reply, auth, ['customer']);
    if (!session) return reply;
    const loyalty = await pool.query<{ balance: number }>(
      'SELECT COALESCE(SUM(points),0) AS balance FROM commerce_loyalty_entries WHERE customer_id=$1',
      [session.user.id],
    );
    const wallet = await pool.query<{ balance: number }>(
      'SELECT COALESCE(SUM(amount_paise),0) AS balance FROM commerce_wallet_entries WHERE customer_id=$1',
      [session.user.id],
    );
    const policy = await pool.query<LoyaltyPolicy>(
      'SELECT * FROM commerce_loyalty_policies WHERE active=1',
    );
    const refunds = await pool.query(
      `SELECT id,order_id,amount_paise,method,status,reason,created_at,completed_at
         FROM commerce_refunds WHERE customer_id=$1 ORDER BY created_at DESC,id DESC LIMIT 100`,
      [session.user.id],
    );
    return reply.header('Cache-Control', 'no-store').send({
      loyaltyPoints: loyalty.rows[0].balance,
      walletPaise: wallet.rows[0].balance,
      loyaltyPolicy: policy.rowCount ? exposePolicy(policy.rows[0]) : null,
      refunds: refunds.rows.map((row) => ({
        id: row.id,
        orderId: row.order_id,
        amountPaise: row.amount_paise,
        method: row.method,
        status: row.status,
        reason: row.reason,
        createdAt: row.created_at,
        completedAt: row.completed_at,
      })),
    });
  });

  app.get(
    '/api/admin/loyalty-policies',
    { schema: { tags: ['Admin loyalty'] } },
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, ['super_admin']))) return reply;
      const result = await pool.query<LoyaltyPolicy>(
        'SELECT * FROM commerce_loyalty_policies ORDER BY created_at DESC,id DESC LIMIT 100',
      );
      return { items: result.rows.map(exposePolicy) };
    },
  );

  app.post<{
    Body: {
      earnPointsPer100Rupees: number;
      redeemPaisePerPoint: number;
      minimumRedeemPoints?: number;
      maximumRedeemPoints?: number | null;
    };
  }>(
    '/api/admin/loyalty-policies',
    {
      schema: {
        tags: ['Admin loyalty'],
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['earnPointsPer100Rupees', 'redeemPaisePerPoint'],
          properties: {
            earnPointsPer100Rupees: { type: 'integer', minimum: 0, maximum: 100000 },
            redeemPaisePerPoint: { type: 'integer', minimum: 1, maximum: 100000 },
            minimumRedeemPoints: { type: 'integer', minimum: 0, maximum: 2147483647 },
            maximumRedeemPoints: {
              anyOf: [{ type: 'integer', minimum: 1, maximum: 2147483647 }, { type: 'null' }],
            },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const b = request.body;
      if (
        b.maximumRedeemPoints !== null &&
        b.maximumRedeemPoints !== undefined &&
        b.maximumRedeemPoints < (b.minimumRedeemPoints || 0)
      )
        return fail(reply, 400, 'INVALID_POLICY', 'Maximum points must meet the minimum.');
      const result = await pool.query<LoyaltyPolicy>(
        `INSERT INTO commerce_loyalty_policies
          (id,earn_points_per_100_rupees,redeem_paise_per_point,minimum_redeem_points,
           maximum_redeem_points,created_by)
         VALUES($1,$2,$3,$4,$5,$6) RETURNING *`,
        [
          randomUUID(),
          b.earnPointsPer100Rupees,
          b.redeemPaisePerPoint,
          b.minimumRedeemPoints || 0,
          b.maximumRedeemPoints ?? null,
          session.user.id,
        ],
      );
      return reply.code(201).send({ policy: exposePolicy(result.rows[0]) });
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/admin/loyalty-policies/:id/activate',
    { schema: { tags: ['Admin loyalty'], params: idParams } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      try {
        // One batch: the existence check, switching the old policy off and this one on commit
        // together; commerce_one_active_loyalty_policy (UNIQUE while active) backs it up.
        const results = await pool.batch([
          assertThat(
            'EXISTS (SELECT 1 FROM commerce_loyalty_policies WHERE id=$1)',
            [request.params.id],
            'POLICY_NOT_FOUND',
          ),
          sql('UPDATE commerce_loyalty_policies SET active=0 WHERE active=1'),
          sql(
            'UPDATE commerce_loyalty_policies SET active=1,activated_at=$2 WHERE id=$1 RETURNING *',
            [request.params.id, nowIso()],
          ),
        ]);
        return { policy: exposePolicy(results[2].rows[0] as LoyaltyPolicy) };
      } catch (error) {
        if (error instanceof BusinessRuleError && error.rule === 'POLICY_NOT_FOUND')
          return fail(reply, 404, 'POLICY_NOT_FOUND', 'Loyalty policy not found.');
        throw error;
      }
    },
  );

  app.post<{
    Body: {
      customerId: string;
      points: number;
      reason: string;
      idempotencyKey: string;
    };
  }>(
    '/api/admin/loyalty-adjustments',
    {
      schema: {
        tags: ['Admin loyalty'],
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['customerId', 'points', 'reason', 'idempotencyKey'],
          properties: {
            customerId: { type: 'string', format: 'uuid' },
            points: {
              type: 'integer',
              minimum: -2147483648,
              maximum: 2147483647,
              not: { const: 0 },
            },
            reason: { type: 'string', minLength: 3, maxLength: 500 },
            idempotencyKey: { type: 'string', format: 'uuid' },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const b = request.body;
      try {
        const result = await pool.query(
          `INSERT INTO commerce_loyalty_entries
            (id,customer_id,points,kind,reason,source_key,created_by)
           VALUES($1,$2,$3,'adjustment',$4,$5,$6) RETURNING id,created_at`,
          [
            randomUUID(),
            b.customerId,
            b.points,
            b.reason.trim(),
            `adjustment:${b.idempotencyKey}`,
            session.user.id,
          ],
        );
        return reply.code(201).send({ entry: result.rows[0] });
      } catch (error) {
        if ((error as { code?: string }).code === '23505')
          return fail(reply, 409, 'IDEMPOTENCY_CONFLICT', 'This adjustment was already submitted.');
        throw error;
      }
    },
  );

  app.post<{
    Body: {
      customerId: string;
      amountPaise: number;
      reason: string;
      idempotencyKey: string;
    };
  }>(
    '/api/admin/wallet-adjustments',
    {
      schema: {
        tags: ['Admin wallet'],
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['customerId', 'amountPaise', 'reason', 'idempotencyKey'],
          properties: {
            customerId: { type: 'string', format: 'uuid' },
            amountPaise: {
              type: 'integer',
              minimum: -2147483648,
              maximum: 2147483647,
              not: { const: 0 },
            },
            reason: { type: 'string', minLength: 3, maxLength: 500 },
            idempotencyKey: { type: 'string', format: 'uuid' },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, ['super_admin']);
      if (!session) return reply;
      const b = request.body;
      if (b.amountPaise < 0) {
        const balance = await pool.query<{ balance: number }>(
          'SELECT COALESCE(SUM(amount_paise),0) AS balance FROM commerce_wallet_entries WHERE customer_id=$1',
          [b.customerId],
        );
        if (balance.rows[0].balance + b.amountPaise < 0)
          return fail(reply, 409, 'INSUFFICIENT_CREDIT', 'The wallet cannot become negative.');
      }
      try {
        // The balance is re-checked by the insert itself, so two debits at once can never take
        // the wallet below zero (the read above only gives an early answer).
        const [inserted] = await pool.batch([
          sql(
            `INSERT INTO commerce_wallet_entries
              (id,customer_id,amount_paise,kind,reason,source_key,created_by)
             SELECT $1,$2,$3,'adjustment',$4,$5,$6
              WHERE $3>=0 OR (SELECT COALESCE(SUM(amount_paise),0) FROM commerce_wallet_entries
                               WHERE customer_id=$2) + $3 >= 0
             RETURNING id,created_at`,
            [
              randomUUID(),
              b.customerId,
              b.amountPaise,
              b.reason.trim(),
              `adjustment:${b.idempotencyKey}`,
              session.user.id,
            ],
          ),
          assertChanges(1, 'INSUFFICIENT_CREDIT'),
        ]);
        return reply.code(201).send({ entry: inserted.rows[0] });
      } catch (error) {
        if (error instanceof BusinessRuleError && error.rule === 'INSUFFICIENT_CREDIT')
          return fail(reply, 409, 'INSUFFICIENT_CREDIT', 'The wallet cannot become negative.');
        if ((error as { code?: string }).code === '23505')
          return fail(reply, 409, 'IDEMPOTENCY_CONFLICT', 'This adjustment was already submitted.');
        throw error;
      }
    },
  );

  app.get('/api/admin/refunds', { schema: { tags: ['Admin refunds'] } }, async (request, reply) => {
    if (!(await requireIdentityRole(pool, request, reply, auth, ['admin', 'super_admin'])))
      return reply;
    const result = await pool.query(
      `SELECT r.*,u.email FROM commerce_refunds r JOIN identity_users u ON u.id=r.customer_id
       ORDER BY r.created_at DESC,r.id DESC LIMIT 200`,
    );
    return { items: result.rows };
  });

  app.post<{
    Body: {
      orderId: string;
      amountPaise: number;
      method: 'store_credit' | 'source';
      reason: string;
      idempotencyKey: string;
    };
  }>(
    '/api/admin/refunds',
    {
      schema: {
        tags: ['Admin refunds'],
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['orderId', 'amountPaise', 'method', 'reason', 'idempotencyKey'],
          properties: {
            orderId: { type: 'string', format: 'uuid' },
            amountPaise: { type: 'integer', minimum: 1, maximum: 2147483647 },
            method: { type: 'string', enum: ['store_credit', 'source'] },
            reason: { type: 'string', minLength: 3, maxLength: 500 },
            idempotencyKey: { type: 'string', format: 'uuid' },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [
        'admin',
        'super_admin',
      ]);
      if (!session) return reply;
      const b = request.body;
      const conflict = () =>
        fail(reply, 409, 'IDEMPOTENCY_CONFLICT', 'This refund was already submitted.');
      const known = (status: number, code: string, message: string) =>
        Object.assign(new Error(message), { httpStatus: status, publicCode: code });
      const failures: Record<string, () => Error> = {
        ORDER_NOT_PAID: () => known(409, 'ORDER_NOT_PAID', 'Only paid orders can be refunded.'),
        REFUND_TOO_LARGE: () =>
          known(409, 'REFUND_TOO_LARGE', 'Refund exceeds the remaining paid amount.'),
      };
      let pending: {
        refundId: string;
        paymentId: string;
        keyId: string;
        keySecret: string;
        customerId: string;
      };
      try {
        const order = await pool.query<{
          customer_id: string;
          total_paise: number;
          gateway_payment_id: string | null;
          status: string;
        }>(
          `SELECT customer_id,total_paise,gateway_payment_id,status FROM commerce_orders
            WHERE id=$1 AND channel='online'`,
          [b.orderId],
        );
        if (!order.rowCount || !order.rows[0].customer_id)
          throw known(404, 'ORDER_NOT_FOUND', 'Order not found.');
        // A retry of a finished request is answered here without reaching the provider. A retry
        // racing the first attempt is stopped by the UNIQUE idempotency_key in the batch below,
        // which commits before the provider is ever called.
        const replay = await pool.query('SELECT 1 FROM commerce_refunds WHERE idempotency_key=$1', [
          b.idempotencyKey,
        ]);
        if (replay.rowCount) return conflict();
        if (!refundableStatuses.includes(order.rows[0].status)) throw failures.ORDER_NOT_PAID();
        const prior = await pool.query<{ total: number }>(
          `SELECT COALESCE(SUM(amount_paise),0) AS total FROM commerce_refunds
            WHERE order_id=$1 AND status IN ('processing','succeeded')`,
          [b.orderId],
        );
        if (prior.rows[0].total + b.amountPaise > order.rows[0].total_paise)
          throw failures.REFUND_TOO_LARGE();
        if (
          b.method === 'source' &&
          (!order.rows[0].gateway_payment_id || !config.razorpayKeyId || !config.razorpayKeySecret)
        )
          throw known(503, 'REFUNDS_NOT_CONFIGURED', 'Source refunds are not configured.');
        const refundId = randomUUID();
        const now = nowIso();
        // Source refunds are recorded as "processing" and committed BEFORE the provider is called,
        // so a lost response or a failed commit can never leave an unrecorded provider refund.
        const status = b.method === 'store_credit' ? 'succeeded' : 'processing';
        const statements: Statement[] = [
          sql(
            `INSERT INTO commerce_refunds
              (id,order_id,customer_id,amount_paise,method,status,reason,provider_refund_id,
               idempotency_key,created_by,completed_at)
             VALUES($1,$2,$3,$4,$5,$6,$7,NULL,$8,$9,CASE WHEN $6='succeeded' THEN $10 END)`,
            [
              refundId,
              b.orderId,
              order.rows[0].customer_id,
              b.amountPaise,
              b.method,
              status,
              b.reason.trim(),
              b.idempotencyKey,
              session.user.id,
              now,
            ],
          ),
          // Re-checked with this refund included: concurrent refunds can never exceed the order.
          assertThat(
            `(SELECT status FROM commerce_orders WHERE id=$1) IN (SELECT value FROM json_each($2))`,
            [b.orderId, refundableStatuses],
            'ORDER_NOT_PAID',
          ),
          assertThat(
            `(SELECT COALESCE(SUM(amount_paise),0) FROM commerce_refunds
               WHERE order_id=$1 AND status IN ('processing','succeeded'))
             <= (SELECT total_paise FROM commerce_orders WHERE id=$1)`,
            [b.orderId],
            'REFUND_TOO_LARGE',
          ),
        ];
        if (b.method === 'store_credit') {
          statements.push(
            sql(
              `INSERT INTO commerce_wallet_entries
                (id,customer_id,order_id,amount_paise,kind,reason,source_key,created_by)
               VALUES($1,$2,$3,$4,'refund',$5,$6,$7)`,
              [
                randomUUID(),
                order.rows[0].customer_id,
                b.orderId,
                b.amountPaise,
                b.reason.trim(),
                `refund:${refundId}`,
                session.user.id,
              ],
            ),
            ...settleFullRefundStatements(
              {
                orderId: b.orderId,
                customerId: order.rows[0].customer_id,
                refundId,
                actorId: session.user.id,
                note: b.reason.trim(),
              },
              now,
            ),
          );
          await pool.batch(statements);
          return reply.code(201).send({
            refund: { id: refundId, status, method: b.method, providerRefundId: null },
          });
        }
        await pool.batch(statements);
        pending = {
          refundId,
          paymentId: order.rows[0].gateway_payment_id!,
          keyId: config.razorpayKeyId!,
          keySecret: config.razorpayKeySecret!,
          customerId: order.rows[0].customer_id,
        };
      } catch (raw) {
        const error =
          raw instanceof BusinessRuleError && failures[raw.rule] ? failures[raw.rule]() : raw;
        if (error instanceof DatabaseError && error.code === '23505') return conflict();
        const knownError = error as Error & { httpStatus?: number; publicCode?: string };
        if (knownError.httpStatus)
          return fail(
            reply,
            knownError.httpStatus,
            knownError.publicCode || 'REFUND_FAILED',
            knownError.message,
          );
        request.log.error({ err: error }, 'Refund creation failed');
        return fail(
          reply,
          503,
          'REFUND_UNAVAILABLE',
          'Refund processing is temporarily unavailable.',
        );
      }

      let provider;
      try {
        provider = await new RazorpayClient(
          { keyId: pending.keyId, keySecret: pending.keySecret },
          transport,
        ).createRefund(pending.paymentId, b.amountPaise, refundReceipt(b.idempotencyKey));
      } catch (error) {
        const providerStatus = (error as { providerStatus?: number }).providerStatus;
        if (providerStatus && providerStatus >= 400 && providerStatus < 500) {
          // Razorpay definitely refused it: nothing was refunded, so release the amount.
          await pool.query(
            `UPDATE commerce_refunds SET status='failed',completed_at=$2
              WHERE id=$1 AND status='processing'`,
            [pending.refundId, nowIso()],
          );
          return fail(reply, 502, 'REFUND_REJECTED', 'Razorpay rejected this refund.');
        }
        // No answer: the refund may or may not exist at Razorpay. Keep it "processing" so the
        // amount stays reserved, and let Refresh reconcile it by receipt.
        request.log.error({ err: error }, 'Refund outcome unknown');
        return reply.code(202).send({
          refund: {
            id: pending.refundId,
            status: 'processing',
            method: b.method,
            providerRefundId: null,
          },
          warning:
            'Razorpay did not confirm this refund. Use Refresh to check it; do not submit a new refund.',
        });
      }
      const outcome = await recordProviderRefund(pool, pending.refundId, provider, {
        customerId: pending.customerId,
        orderId: b.orderId,
        actorId: session.user.id,
        note: b.reason.trim(),
      });
      return reply.code(201).send({
        refund: {
          id: pending.refundId,
          status: outcome,
          method: b.method,
          providerRefundId: provider.id,
        },
      });
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/admin/refunds/:id/refresh',
    { schema: { tags: ['Admin refunds'], params: idParams } },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [
        'admin',
        'super_admin',
      ]);
      if (!session) return reply;
      if (!config.razorpayKeyId || !config.razorpayKeySecret)
        return fail(reply, 503, 'REFUNDS_NOT_CONFIGURED', 'Source refunds are not configured.');
      const current = await pool.query<{
        id: string;
        order_id: string;
        customer_id: string;
        amount_paise: number;
        method: string;
        status: string;
        provider_refund_id: string | null;
        gateway_payment_id: string | null;
        idempotency_key: string;
        created_at: string;
      }>(
        `SELECT r.id,r.order_id,r.customer_id,r.amount_paise,r.method,r.status,
          r.provider_refund_id,o.gateway_payment_id,r.idempotency_key,r.created_at
         FROM commerce_refunds r JOIN commerce_orders o ON o.id=r.order_id WHERE r.id=$1`,
        [request.params.id],
      );
      if (!current.rowCount) return fail(reply, 404, 'REFUND_NOT_FOUND', 'Refund not found.');
      const row = current.rows[0];
      if (row.method !== 'source' || !row.gateway_payment_id)
        return fail(reply, 409, 'REFUND_NOT_REFRESHABLE', 'This is not a source refund.');
      if (row.status === 'succeeded' || row.status === 'failed')
        return {
          refund: { id: row.id, status: row.status, providerRefundId: row.provider_refund_id },
        };
      let provider: RazorpayRefund | null;
      try {
        const razorpay = new RazorpayClient(
          { keyId: config.razorpayKeyId, keySecret: config.razorpayKeySecret },
          transport,
        );
        // A refund whose provider answer was lost is found again by its deterministic receipt.
        provider = row.provider_refund_id
          ? await razorpay.fetchRefund(row.provider_refund_id)
          : await razorpay.findRefundByReceipt(
              row.gateway_payment_id,
              refundReceipt(row.idempotency_key),
            );
      } catch (error) {
        request.log.error({ err: error }, 'Refund reconciliation failed');
        return fail(
          reply,
          503,
          'REFUND_RECONCILIATION_UNAVAILABLE',
          'Refund status is temporarily unavailable.',
        );
      }
      if (!provider) {
        // Razorpay answers a refund request within seconds; after this long it never arrived.
        if (Date.now() - new Date(row.created_at).getTime() > unconfirmedRefundGraceMs) {
          await pool.query(
            `UPDATE commerce_refunds SET status='failed',completed_at=$2
              WHERE id=$1 AND status='processing'`,
            [row.id, nowIso()],
          );
          return { refund: { id: row.id, status: 'failed', providerRefundId: null } };
        }
        return fail(
          reply,
          409,
          'REFUND_PENDING',
          'Razorpay has no record of this refund yet. Try Refresh again in a few minutes.',
        );
      }
      if (provider.payment_id !== row.gateway_payment_id || provider.amount !== row.amount_paise)
        return fail(
          reply,
          409,
          'REFUND_MISMATCH',
          'Provider refund details require manual review.',
        );
      const status = await recordProviderRefund(pool, row.id, provider, {
        orderId: row.order_id,
        customerId: row.customer_id,
        actorId: session.user.id,
        note: 'Source refund confirmed',
      });
      return { refund: { id: row.id, status, providerRefundId: provider.id } };
    },
  );
}
