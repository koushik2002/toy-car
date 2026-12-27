import { randomUUID } from 'node:crypto';
import { assertChanges, assertThat, nowIso, type Db, type Statement } from '../db/d1.js';

export type PayableOrder = {
  id: string;
  status: string;
  customer_id: string;
  subtotal_paise: number;
  total_paise: number;
  voucher_discount_paise: number;
  wallet_applied_paise: number;
  loyalty_applied_paise: number;
  whatsapp_opt_in: boolean;
  gateway_payment_id: string | null;
};

/**
 * Builds the provider-independent effects of a confirmed payment as statements for the caller's
 * atomic batch (D1 has no interactive transactions). Reads happen here, before the batch; every
 * assumption is re-checked inside the batch:
 *   - the order is still pending and has no payment (ORDER_NOT_PENDING), so a duplicate webhook,
 *     a browser callback racing the webhook, or the expiry job can never double-confirm;
 *   - every piece the checkout reserved is sold and none is at an event (UNIT_NOT_SOLD), so a
 *     piece is never sold twice or sold online from an event stall.
 * If any check fails the whole batch rolls back: order, payment, pieces, points and
 * notifications stay exactly as they were.
 */
export async function confirmPaidOrder(
  db: Db,
  order: PayableOrder,
  paymentId: string,
  sourceKey: string,
  note: string,
  enqueueNotifications = true,
): Promise<Statement[]> {
  const now = nowIso();
  const provider = paymentId.startsWith('test_pay_') ? 'test' : 'razorpay';
  const loyalty = await db.query<{ earn_points_per_100_rupees: number }>(
    'SELECT earn_points_per_100_rupees FROM commerce_loyalty_policies WHERE active=1',
  );
  const statements: Statement[] = [
    {
      sql: `UPDATE commerce_orders SET status='paid',gateway_payment_id=?2,
              paid_at=?3,payment_expires_at=NULL,updated_at=?3
             WHERE id=?1 AND status='pending_payment' AND gateway_payment_id IS NULL`,
      params: [order.id, paymentId, now],
    },
    assertChanges(1, 'ORDER_NOT_PENDING'),
    {
      sql: `UPDATE commerce_payments SET status='captured',provider_payment_id=?3,captured_at=?4
             WHERE order_id=?1 AND provider=?2 AND status='pending'`,
      params: [order.id, provider, paymentId, now],
    },
    // Only when no pending attempt was updated just above (changes() is the previous statement's).
    {
      sql: `INSERT INTO commerce_payments
              (id,order_id,provider,provider_payment_id,amount_paise,status,source_key,captured_at)
            SELECT ?1,?2,?3,?4,?5,'captured',?6,?7 WHERE changes()=0
            ON CONFLICT(source_key) DO NOTHING`,
      params: [randomUUID(), order.id, provider, paymentId, order.total_paise, sourceKey, now],
    },
    // Each piece keeps what it sold for online: its price less its share of any voucher.
    {
      sql: `UPDATE inventory_units SET state='sold',sold_at=?2,sold_via='website',
              sold_price_paise=(
                SELECT CAST(round(oi.unit_price_paise * CAST(o.subtotal_paise - o.voucher_discount_paise AS REAL)
                                  / max(o.subtotal_paise, 1)) AS INTEGER)
                  FROM commerce_order_items oi JOIN commerce_orders o ON o.id=oi.order_id
                 WHERE oi.order_id=?1 AND oi.product_id=inventory_units.product_id LIMIT 1)
             WHERE sale_reference=?1 AND state='reserved' AND event_id IS NULL`,
      params: [order.id, now],
    },
    assertThat(
      "NOT EXISTS (SELECT 1 FROM inventory_units WHERE sale_reference=?1 AND state='reserved')",
      [order.id],
      'UNIT_NOT_SOLD',
    ),
    {
      sql: `INSERT INTO commerce_order_item_units(order_item_id,unit_id,serial_code)
            SELECT oi.id,u.id,u.serial_code FROM inventory_units u
              JOIN commerce_order_items oi ON oi.order_id=?1 AND oi.product_id=u.product_id
             WHERE u.sale_reference=?1 AND u.state='sold'
            ON CONFLICT(unit_id) DO NOTHING`,
      params: [order.id],
    },
  ];
  if (loyalty.rows.length) {
    const eligiblePaise = Math.max(
      0,
      order.subtotal_paise -
        order.voucher_discount_paise -
        order.wallet_applied_paise -
        order.loyalty_applied_paise,
    );
    const points = Math.floor(eligiblePaise / 10000) * loyalty.rows[0].earn_points_per_100_rupees;
    if (points > 0)
      statements.push({
        sql: `INSERT INTO commerce_loyalty_entries
                (id,customer_id,order_id,points,kind,reason,source_key)
              VALUES(?1,?2,?3,?4,'earn','Earned from paid order',?5)
              ON CONFLICT (source_key) DO NOTHING`,
        params: [randomUUID(), order.customer_id, order.id, points, `order:${order.id}:earn`],
      });
  }
  statements.push({
    sql: `INSERT INTO commerce_order_events(id,order_id,status,note,source_key)
          VALUES (?1,?2,'paid',?3,?4)`,
    params: [randomUUID(), order.id, note, sourceKey],
  });
  if (enqueueNotifications)
    statements.push({
      sql: `INSERT INTO commerce_notification_outbox(id,order_id,kind)
            VALUES (?1,?2,'payment_confirmed') ON CONFLICT (order_id,kind) DO NOTHING`,
      params: [randomUUID(), order.id],
    });
  if (enqueueNotifications && order.whatsapp_opt_in)
    statements.push({
      sql: `INSERT INTO commerce_notification_outbox(id,order_id,kind)
            VALUES (?1,?2,'whatsapp_payment_confirmed')
            ON CONFLICT (order_id,kind) DO NOTHING`,
      params: [randomUUID(), order.id],
    });
  return statements;
}
