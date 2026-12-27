import { randomUUID } from 'node:crypto';
import { assertChanges, nowIso, sql, type Db, type Statement } from '../db/d1.js';

export type FullStoreCreditRefund = {
  orderId: string;
  customerId: string;
  amountPaise: number;
  reason: string;
  idempotencyKey: string;
  actorId: string;
  restock: boolean;
};

/**
 * Plans a full store-credit refund of an order. It only reads (the order's items, when the stock
 * goes back on the shelf) and returns the statements; the caller runs them in its own batch so
 * the refund commits together with whatever decided it (e.g. resolving the customer's request).
 *
 * In-batch guarantees:
 * - the refund row's UNIQUE idempotency_key makes a second attempt fail the whole batch (23505),
 *   so a refund, its wallet credit and its restock happen at most once;
 * - ORDER_ALREADY_REFUNDED fails the batch if the order was refunded by a concurrent request;
 * - every ledger and stock-movement row carries a UNIQUE source_key derived from the refund.
 */
export async function issueFullStoreCreditRefund(
  db: Db,
  input: FullStoreCreditRefund,
): Promise<{ refundId: string; statements: Statement[] }> {
  const refundId = randomUUID();
  const now = nowIso();
  const items = input.restock
    ? (
        await db.query<{ product_id: string; quantity: number }>(
          'SELECT product_id,quantity FROM commerce_order_items WHERE order_id=$1 ORDER BY id',
          [input.orderId],
        )
      ).rows
    : [];
  const statements: Statement[] = [
    // Claim the order first: a concurrent refund that already finished makes this match 0 rows.
    sql(
      `UPDATE commerce_orders SET status='refunded',updated_at=$2
        WHERE id=$1 AND status NOT IN ('refunded','cancelled','pending_payment')`,
      [input.orderId, now],
    ),
    assertChanges(1, 'ORDER_ALREADY_REFUNDED'),
    sql(
      `INSERT INTO commerce_refunds
        (id,order_id,customer_id,amount_paise,method,status,reason,idempotency_key,
         created_by,completed_at)
       VALUES($1,$2,$3,$4,'store_credit','succeeded',$5,$6,$7,$8)`,
      [
        refundId,
        input.orderId,
        input.customerId,
        input.amountPaise,
        input.reason,
        input.idempotencyKey,
        input.actorId,
        now,
      ],
    ),
    sql(
      `INSERT INTO commerce_wallet_entries
        (id,customer_id,order_id,amount_paise,kind,reason,source_key,created_by)
       VALUES($1,$2,$3,$4,'refund',$5,$6,$7)`,
      [
        randomUUID(),
        input.customerId,
        input.orderId,
        input.amountPaise,
        input.reason,
        `refund:${refundId}`,
        input.actorId,
      ],
    ),
    sql(
      `INSERT INTO commerce_loyalty_entries
        (id,customer_id,order_id,points,kind,reason,source_key,created_by)
       SELECT $2,$3,$1,-total,'reversal','Reversed after full refund',$4,$5
         FROM (SELECT SUM(points) AS total FROM commerce_loyalty_entries
                WHERE order_id=$1 AND kind='earn')
        WHERE total>0
       ON CONFLICT(source_key) DO NOTHING`,
      [input.orderId, randomUUID(), input.customerId, `refund:${refundId}:earn`, input.actorId],
    ),
    sql(
      `INSERT INTO commerce_loyalty_entries
        (id,customer_id,order_id,points,kind,reason,source_key,created_by)
       SELECT $2,$3,$1,-total,'reversal','Restored after full refund',$4,$5
         FROM (SELECT SUM(points) AS total FROM commerce_loyalty_entries
                WHERE order_id=$1 AND kind='redeem')
        WHERE total<0
       ON CONFLICT(source_key) DO NOTHING`,
      [input.orderId, randomUUID(), input.customerId, `refund:${refundId}:redeem`, input.actorId],
    ),
    sql(
      `INSERT INTO commerce_wallet_entries
        (id,customer_id,order_id,amount_paise,kind,reason,source_key,created_by)
       SELECT $2,$3,$1,-total,'reversal','Restored after full refund',$4,$5
         FROM (SELECT SUM(amount_paise) AS total FROM commerce_wallet_entries
                WHERE order_id=$1 AND kind='checkout')
        WHERE total<0
       ON CONFLICT(source_key) DO NOTHING`,
      [input.orderId, randomUUID(), input.customerId, `refund:${refundId}:wallet`, input.actorId],
    ),
  ];
  if (input.restock) {
    for (const item of items) {
      statements.push(
        sql(`UPDATE catalogue_products SET available=available+$2,updated_at=$3 WHERE id=$1`, [
          item.product_id,
          item.quantity,
          now,
        ]),
        sql(
          `INSERT INTO inventory_movements
            (id,product_id,delta,after_available,reason,source_key,actor_id)
           VALUES($1,$2,$3,(SELECT available FROM catalogue_products WHERE id=$2),
             'Restocked after approved cancellation',$4,$5)`,
          [
            randomUUID(),
            item.product_id,
            item.quantity,
            `refund:${refundId}:${item.product_id}`,
            input.actorId,
          ],
        ),
      );
    }
    statements.push(
      sql(
        `UPDATE inventory_units SET state='available',sold_at=NULL,sale_reference=NULL
          WHERE sale_reference=$1 AND state='sold'`,
        [input.orderId],
      ),
      sql('DELETE FROM commerce_voucher_redemptions WHERE order_id=$1', [input.orderId]),
    );
  }
  statements.push(
    sql(
      `INSERT INTO commerce_order_events(id,order_id,status,note,actor_id,source_key)
       VALUES($1,$2,'refunded',$3,$4,$5)`,
      [randomUUID(), input.orderId, input.reason, input.actorId, `refund:${refundId}`],
    ),
  );
  return { refundId, statements };
}
