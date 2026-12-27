import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import type { FastifyInstance } from '../http/framework.js';
import { assertThat, BusinessRuleError, DatabaseError, type Db } from '../db/d1.js';
import type { ServerConfig } from '../config.js';
import { capturedPaymentMatches, RazorpayClient, verifyWebhookSignature } from './razorpay.js';
import { confirmPaidOrder, type PayableOrder } from './payment-confirmation.js';

interface CapturedEvent {
  event?: unknown;
  payload?: { payment?: { entity?: { id?: unknown; order_id?: unknown } } };
}

const paymentIdPattern = /^pay_[A-Za-z0-9]+$/;
const orderIdPattern = /^order_[A-Za-z0-9]+$/;

export async function registerRazorpayWebhook(
  app: FastifyInstance,
  db: Db,
  config: ServerConfig,
  transport: typeof fetch = fetch,
) {
  await app.register(async (scope) => {
    scope.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer' },
      (_request, body, done) => {
        done(null, body);
      },
    );
    scope.post('/api/webhooks/razorpay', { bodyLimit: 262144 }, async (request, reply) => {
      if (!config.razorpayKeyId || !config.razorpayKeySecret || !config.razorpayWebhookSecret)
        return reply.code(503).send({ error: 'Payment webhook is not configured.' });

      const signature = request.headers['x-razorpay-signature'];
      const raw = request.body;
      if (
        !Buffer.isBuffer(raw) ||
        typeof signature !== 'string' ||
        !verifyWebhookSignature(raw, signature, config.razorpayWebhookSecret)
      )
        return reply.code(401).send({ error: 'Invalid webhook signature.' });

      let event: CapturedEvent;
      try {
        event = JSON.parse(raw.toString('utf8')) as CapturedEvent;
      } catch {
        return reply.code(400).send({ error: 'Invalid webhook payload.' });
      }
      if (event.event !== 'payment.captured') return reply.code(200).send({ accepted: true });

      const paymentId = event.payload?.payment?.entity?.id;
      const providerOrderId = event.payload?.payment?.entity?.order_id;
      if (
        typeof paymentId !== 'string' ||
        !paymentIdPattern.test(paymentId) ||
        typeof providerOrderId !== 'string' ||
        !orderIdPattern.test(providerOrderId)
      )
        return reply.code(400).send({ error: 'Invalid payment reference.' });

      try {
        const result = await reconcileRazorpayPayment(db, config, transport, {
          paymentId,
          providerOrderId,
          eventKey: createHash('sha256').update(raw).digest('hex'),
        });
        if (result.outcome === 'unknown_order')
          return reply.code(503).send({ error: 'Order is not available for reconciliation.' });
        return reply
          .code(200)
          .send(result.replay ? { accepted: true, duplicate: true } : { accepted: true });
      } catch (error) {
        request.log.error({ err: error }, 'Razorpay webhook reconciliation failed');
        return reply
          .code(503)
          .send({ error: 'Payment reconciliation is temporarily unavailable.' });
      }
    });
  });
}

export type ReconcileResult = {
  outcome: 'paid' | 'duplicate' | 'requires_review' | 'unknown_order';
  orderId?: string;
  /** True when this exact event was already processed. */
  replay?: boolean;
};

/** How many times a reconciliation re-reads and retries after losing a race to another writer. */
const reconcileAttempts = 4;

/**
 * Confirms a Razorpay payment against its local order. Used by the signed webhook and by the
 * checkout page's signed confirmation, so whichever arrives first marks the order paid and the
 * other is recorded as a duplicate. Payments that cannot be applied are kept for staff review.
 *
 * D1 has no row locks, so this reads, fetches the payment from Razorpay (never inside a batch),
 * decides, and writes the outcome in ONE atomic batch that re-checks what it read:
 *   - the event record (body_sha256 primary key) is inserted in the same batch, so the same
 *     delivery processed twice at once commits once; the loser sees it and reports a replay;
 *   - the order's status and payment are asserted unchanged (ORDER_CHANGED) and confirmPaidOrder
 *     asserts the order is still pending (ORDER_NOT_PENDING), so a second payment, a duplicate
 *     delivery with another body, or the expiry job running at the same moment can never
 *     double-confirm. The loser re-reads and records 'duplicate' or 'requires_review'.
 */
export async function reconcileRazorpayPayment(
  db: Db,
  config: ServerConfig,
  transport: typeof fetch,
  input: { paymentId: string; providerOrderId: string; eventKey: string },
): Promise<ReconcileResult> {
  const { paymentId, providerOrderId, eventKey } = input;
  if (!paymentIdPattern.test(paymentId) || !orderIdPattern.test(providerOrderId))
    throw new Error('Invalid payment reference.');
  let payment: Awaited<ReturnType<RazorpayClient['fetchPayment']>> | null = null;
  let lastError: unknown;
  for (let attempt = 0; attempt < reconcileAttempts; attempt++) {
    const existing = await db.query<{ outcome: ReconcileResult['outcome']; order_id: string }>(
      'SELECT outcome,order_id FROM commerce_payment_events WHERE body_sha256=$1',
      [eventKey],
    );
    if (existing.rows.length)
      return {
        outcome: existing.rows[0].outcome,
        orderId: existing.rows[0].order_id,
        replay: true,
      };
    const orderResult = await db.query<PayableOrder & { total_paise: number }>(
      `SELECT id,status,total_paise,customer_id,subtotal_paise,voucher_discount_paise,
         wallet_applied_paise,loyalty_applied_paise,whatsapp_opt_in,gateway_payment_id FROM commerce_orders
       WHERE gateway_order_id=$1 AND channel='online'`,
      [providerOrderId],
    );
    if (!orderResult.rows.length) return { outcome: 'unknown_order' };
    const order = orderResult.rows[0];
    // A notification or browser callback is only a hint. Fetch the captured payment from
    // Razorpay before changing the local order or making it eligible for fulfilment.
    payment ??= await new RazorpayClient(
      { keyId: config.razorpayKeyId!, keySecret: config.razorpayKeySecret! },
      transport,
    ).fetchPayment(paymentId);
    const matches =
      payment.id === paymentId &&
      capturedPaymentMatches(payment, {
        id: providerOrderId,
        amount: order.total_paise,
        currency: 'INR',
        status: 'created',
      });
    let outcome: 'paid' | 'duplicate' | 'requires_review';
    let reason = '';
    const statements = [
      // What the decision below is based on must still hold when the batch commits.
      assertThat(
        "(SELECT status || ':' || coalesce(gateway_payment_id,'') FROM commerce_orders WHERE id=?1) = ?2",
        [order.id, `${order.status}:${order.gateway_payment_id ?? ''}`],
        'ORDER_CHANGED',
      ),
    ];
    if (!matches) {
      outcome = 'requires_review';
      reason = 'Provider payment does not match captured order amount, currency, or reference.';
    } else if (order.status === 'pending_payment' && !order.gateway_payment_id) {
      statements.push(
        ...(await confirmPaidOrder(
          db,
          order,
          paymentId,
          `razorpay:${paymentId}`,
          'Razorpay captured payment',
        )),
      );
      outcome = 'paid';
    } else if (order.gateway_payment_id === paymentId) {
      outcome = 'duplicate';
    } else {
      outcome = 'requires_review';
      reason = `Order is already ${order.status}; payment needs manual review.`;
    }
    statements.push({
      sql: `INSERT INTO commerce_payment_events
             (body_sha256,provider_payment_id,provider_order_id,order_id,outcome,reason)
            VALUES ($1,$2,$3,$4,$5,$6)`,
      params: [eventKey, paymentId, providerOrderId, order.id, outcome, reason],
    });
    try {
      await db.batch(statements);
      return { outcome, orderId: order.id };
    } catch (error) {
      lastError = error;
      // Another request changed the order, or recorded this very event, first: re-read.
      if (error instanceof BusinessRuleError) continue;
      if (error instanceof DatabaseError && error.code === '23505') continue;
      throw error;
    }
  }
  throw lastError;
}
