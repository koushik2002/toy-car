import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from '../http/framework.js';
import {
  assertChanges,
  assertThat,
  BusinessRuleError,
  nowIso,
  type Db,
  type Statement,
} from '../db/d1.js';
import type { ServerConfig } from '../config.js';
import type { IdentityConfig } from '../identity/routes.js';
import { requireIdentityRole } from '../identity/routes.js';
import { confirmPaidOrder, type PayableOrder } from './payment-confirmation.js';

function fail(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: { code, message }, requestId: reply.request.id });
}

/**
 * Statements that release a test checkout's reservation. The first statement claims the order
 * (it must still be pending, ORDER_NOT_PENDING otherwise), so the whole release is skipped when
 * a parallel request already resolved it.
 */
async function releaseReservation(
  db: Db,
  orderId: string,
  customerId: string,
  outcome: 'failed' | 'cancelled',
): Promise<Statement[]> {
  const source = `test-payment:${orderId}:${outcome}`;
  const now = nowIso();
  const reason =
    outcome === 'failed'
      ? 'Released after failed test payment'
      : 'Released after cancelled test payment';
  const items = await db.query<{ product_id: string; quantity: number }>(
    'SELECT product_id,quantity FROM commerce_order_items WHERE order_id=$1 ORDER BY product_id',
    [orderId],
  );
  const statements: Statement[] = [
    {
      sql: `UPDATE commerce_orders SET status='cancelled',payment_expires_at=NULL,updated_at=?2
             WHERE id=?1 AND status='pending_payment'`,
      params: [orderId, now],
    },
    assertChanges(1, 'ORDER_NOT_PENDING'),
    assertThat(
      '(SELECT count(*) FROM commerce_order_items WHERE order_id=?1) = ?2',
      [orderId, items.rows.length],
      'ORDER_CHANGED',
    ),
  ];
  for (const item of items.rows)
    statements.push(
      {
        sql: 'UPDATE catalogue_products SET available=available+?2,updated_at=?3 WHERE id=?1',
        params: [item.product_id, item.quantity, now],
      },
      {
        sql: `INSERT INTO inventory_movements
                (id,product_id,delta,after_available,reason,source_key,actor_id)
              VALUES(?1,?2,?3,(SELECT available FROM catalogue_products WHERE id=?2),?4,?5,?6)`,
        params: [
          randomUUID(),
          item.product_id,
          item.quantity,
          reason,
          `${source}:${item.product_id}`,
          customerId,
        ],
      },
    );
  statements.push(
    {
      sql: `UPDATE inventory_units SET state='available',sale_reference=NULL
             WHERE sale_reference=?1 AND state='reserved'`,
      params: [orderId],
    },
    { sql: 'DELETE FROM commerce_voucher_redemptions WHERE order_id=?1', params: [orderId] },
    {
      sql: `INSERT INTO commerce_wallet_entries
              (id,customer_id,order_id,amount_paise,kind,reason,source_key)
            SELECT ?2,customer_id,order_id,-amount_paise,'reversal',?3,?4
              FROM commerce_wallet_entries WHERE order_id=?1 AND kind='checkout'
            ON CONFLICT(source_key) DO NOTHING`,
      params: [orderId, randomUUID(), `Released after ${outcome} test payment`, `${source}:wallet`],
    },
    {
      sql: `INSERT INTO commerce_loyalty_entries
              (id,customer_id,order_id,points,kind,reason,source_key)
            SELECT ?2,customer_id,order_id,-points,'reversal',?3,?4
              FROM commerce_loyalty_entries WHERE order_id=?1 AND kind='redeem'
            ON CONFLICT(source_key) DO NOTHING`,
      params: [
        orderId,
        randomUUID(),
        `Released after ${outcome} test payment`,
        `${source}:loyalty`,
      ],
    },
    {
      sql: `UPDATE commerce_payments SET status=?2 WHERE order_id=?1 AND provider='test' AND status='pending'`,
      params: [orderId, outcome],
    },
    {
      sql: `INSERT INTO commerce_order_events(id,order_id,status,note,actor_id,source_key)
            VALUES(?1,?2,'cancelled',?3,?4,?5)`,
      params: [
        randomUUID(),
        orderId,
        outcome === 'failed' ? 'Local test payment failed' : 'Local test payment cancelled',
        customerId,
        source,
      ],
    },
  );
  return statements;
}

export async function registerTestPaymentRoutes(
  app: FastifyInstance,
  db: Db,
  auth: IdentityConfig,
  config: ServerConfig,
) {
  app.post<{ Params: { id: string; action: 'success' | 'failure' | 'cancel' } }>(
    '/api/test-payments/:id/:action',
    {
      schema: {
        tags: ['Local test payment'],
        params: {
          type: 'object',
          required: ['id', 'action'],
          properties: {
            id: { type: 'string', format: 'uuid' },
            action: { type: 'string', enum: ['success', 'failure', 'cancel'] },
          },
        },
      },
    },
    async (request, reply) => {
      if (!config.paymentTestMode)
        return fail(reply, 404, 'TEST_PAYMENT_DISABLED', 'Local test payments are disabled.');
      const session = await requireIdentityRole(db, request, reply, auth, ['customer']);
      if (!session) return reply;
      // Read → decide → one atomic batch whose first statements re-check the order is still
      // pending. If a parallel request resolves it first, the batch rolls back and the second
      // pass answers from the new state (duplicate or already resolved).
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await db.query<PayableOrder>(
          `SELECT id,status,customer_id,total_paise,subtotal_paise,voucher_discount_paise,
             wallet_applied_paise,loyalty_applied_paise,whatsapp_opt_in,gateway_payment_id
             FROM commerce_orders WHERE id=$1 AND customer_id=$2 AND channel='online'`,
          [request.params.id, session.user.id],
        );
        if (!result.rows.length) return fail(reply, 404, 'ORDER_NOT_FOUND', 'Order not found.');
        const order = result.rows[0];
        const desired = request.params.action === 'success' ? 'paid' : 'cancelled';
        if (order.status === desired) {
          if (desired === 'cancelled') {
            const payment = await db.query<{ status: string }>(
              "SELECT status FROM commerce_payments WHERE order_id=$1 AND provider='test' ORDER BY created_at DESC LIMIT 1",
              [order.id],
            );
            const expected = request.params.action === 'failure' ? 'failed' : 'cancelled';
            if (payment.rows[0]?.status !== expected)
              return fail(
                reply,
                409,
                'PAYMENT_ALREADY_RESOLVED',
                `Test payment is already ${payment.rows[0]?.status || order.status}.`,
              );
          }
          return { status: desired, duplicate: true };
        }
        if (order.status !== 'pending_payment')
          return fail(reply, 409, 'PAYMENT_ALREADY_RESOLVED', `Order is already ${order.status}.`);
        let statements: Statement[];
        if (request.params.action === 'success') {
          const paymentId = `test_pay_${order.id.replaceAll('-', '')}`;
          statements = await confirmPaidOrder(
            db,
            order,
            paymentId,
            `test-payment:${paymentId}`,
            'Payment confirmed by the local test provider',
          );
        } else
          statements = await releaseReservation(
            db,
            order.id,
            session.user.id,
            request.params.action === 'failure' ? 'failed' : 'cancelled',
          );
        try {
          await db.batch(statements);
          return { status: desired, duplicate: false };
        } catch (error) {
          if (!(error instanceof BusinessRuleError) || attempt > 0) throw error;
        }
      }
      throw new Error('unreachable');
    },
  );
}
