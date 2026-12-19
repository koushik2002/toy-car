import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

export type SettingsRow = {
  id: string;
  legal_name: string;
  gstin: string | null;
  invoice_prefix: string;
  default_tax_bps: number;
  active: boolean;
  created_by: string;
  created_at: Date;
  activated_at: Date | null;
};

export function exposeSettings(row: SettingsRow) {
  return {
    id: row.id,
    legalName: row.legal_name,
    gstin: row.gstin,
    invoicePrefix: row.invoice_prefix,
    defaultTaxBps: row.default_tax_bps,
    active: row.active,
    createdAt: row.created_at,
    activatedAt: row.activated_at,
  };
}

export async function reserveInvoiceNumber(client: PoolClient, prefix: string) {
  const {
    rows: [number],
  } = await client.query<{ value: string }>(
    `SELECT $1 || '-' || EXTRACT(YEAR FROM now())::integer || '-' ||
      lpad(nextval('billing_invoice_number_seq')::text,6,'0') AS value`,
    [prefix],
  );
  return number.value;
}

type PaidOrder = {
  customer_id: string;
  customer_name: string;
  customer_email: string;
  address_snapshot: Record<string, string> | null;
  subtotal_paise: number;
  shipping_paise: number;
  discount_paise: number;
  tax_paise: number;
  total_paise: number;
  gateway_payment_id: string | null;
};

export async function issueOnlineInvoice(
  client: PoolClient,
  orderId: string,
  options: { idempotencyKey?: string; actorId?: string; requestId?: string; note?: string } = {},
) {
  const {
    rows: [order],
  } = await client.query<PaidOrder>(
    `SELECT o.*,u.name AS customer_name,u.email AS customer_email
       FROM commerce_orders o JOIN identity_users u ON u.id=o.customer_id
       WHERE o.id=$1 AND o.channel='online' AND o.status IN
         ('paid','processing','shipped','out_for_delivery','delivered','refund_pending','refunded')
       FOR UPDATE OF o`,
    [orderId],
  );
  if (!order)
    throw Object.assign(new Error('Paid online order not found.'), {
      httpStatus: 404,
      publicCode: 'ORDER_NOT_FOUND',
    });
  const {
    rows: [existing],
  } = await client.query<{ id: string }>('SELECT id FROM billing_invoices WHERE order_id=$1', [
    orderId,
  ]);
  if (existing) return { id: existing.id, created: false };

  const {
    rows: [settings],
  } = await client.query<SettingsRow>('SELECT * FROM billing_settings WHERE active=true FOR SHARE');
  if (!settings)
    throw Object.assign(new Error('Billing settings are not active.'), {
      httpStatus: 503,
      publicCode: 'BILLING_NOT_CONFIGURED',
    });
  const items = await client.query<{
    id: string;
    product_id: string;
    sku: string;
    name: string;
    quantity: number;
    unit_price_paise: number;
  }>('SELECT * FROM commerce_order_items WHERE order_id=$1 ORDER BY id', [orderId]);
  if (!items.rowCount)
    throw Object.assign(new Error('The paid order has no items to invoice.'), {
      httpStatus: 409,
      publicCode: 'ORDER_ITEMS_REQUIRED',
    });

  const id = randomUUID();
  const address = order.address_snapshot;
  const customerAddress = [
    address?.line1,
    address?.line2,
    address?.city,
    address?.state,
    address?.postalCode,
  ]
    .filter(Boolean)
    .join(', ');
  await client.query(
    `INSERT INTO billing_invoices
      (id,idempotency_key,invoice_number,order_id,customer_id,channel,customer_name,customer_email,
       customer_phone,subtotal_paise,shipping_paise,discount_paise,tax_paise,total_paise,
       settings_snapshot,created_by,customer_address,payment_method,note)
     VALUES($1,$2,$3,$4,$5,'online',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
    [
      id,
      options.idempotencyKey || randomUUID(),
      await reserveInvoiceNumber(client, settings.invoice_prefix),
      orderId,
      order.customer_id,
      order.customer_name,
      order.customer_email,
      address?.phone || '',
      order.subtotal_paise,
      order.shipping_paise,
      order.discount_paise,
      order.tax_paise,
      order.total_paise,
      JSON.stringify(exposeSettings(settings)),
      options.actorId || settings.created_by,
      customerAddress,
      order.gateway_payment_id?.startsWith('test_pay_') ? 'test' : 'online',
      options.note || '',
    ],
  );
  for (const item of items.rows) {
    const invoiceItemId = randomUUID();
    await client.query(
      `INSERT INTO billing_invoice_items
        (id,invoice_id,product_id,sku,name,quantity,unit_price_paise,line_total_paise)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        invoiceItemId,
        id,
        item.product_id,
        item.sku,
        item.name,
        item.quantity,
        item.unit_price_paise,
        item.unit_price_paise * item.quantity,
      ],
    );
    await client.query(
      `INSERT INTO billing_invoice_item_units(invoice_item_id,unit_id,serial_code,purchase_price_paise,sticker_price_paise,stock_type)
       SELECT $1,o.unit_id,o.serial_code,u.purchase_price_paise,p.mrp_paise,u.stock_type FROM commerce_order_item_units o JOIN inventory_units u ON u.id=o.unit_id JOIN catalogue_products p ON p.id=u.product_id WHERE o.order_item_id=$2`,
      [invoiceItemId, item.id],
    );
  }
  await client.query('INSERT INTO billing_tally_jobs(id,invoice_id) VALUES($1,$2)', [
    randomUUID(),
    id,
  ]);
  await client.query(
    `INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,metadata)
     VALUES($1,$2,'invoice.issued',$3,$4,$5)`,
    [
      randomUUID(),
      options.actorId || null,
      id,
      options.requestId || `online-invoice:${orderId}`,
      JSON.stringify({ orderId, automatic: !options.actorId }),
    ],
  );
  return { id, created: true };
}

export async function runOnlineInvoiceJobs(
  pool: Pool,
  onError: (error: unknown) => void = () => {},
) {
  const client = await pool.connect();
  try {
    for (let processed = 0; processed < 5; processed += 1) {
      await client.query('BEGIN');
      const {
        rows: [job],
      } = await client.query<{ order_id: string; attempts: number }>(
        `SELECT order_id,attempts FROM billing_online_invoice_jobs
         WHERE available_at<=now() AND EXISTS (SELECT 1 FROM billing_settings WHERE active=true)
         ORDER BY available_at,order_id FOR UPDATE SKIP LOCKED LIMIT 1`,
      );
      if (!job) {
        await client.query('COMMIT');
        return;
      }
      await client.query('SAVEPOINT issue_invoice');
      try {
        await issueOnlineInvoice(client, job.order_id);
        await client.query('DELETE FROM billing_online_invoice_jobs WHERE order_id=$1', [
          job.order_id,
        ]);
      } catch (error) {
        await client.query('ROLLBACK TO SAVEPOINT issue_invoice');
        const retryMinutes = Math.min(60, 2 ** Math.min(job.attempts, 6));
        await client.query(
          `UPDATE billing_online_invoice_jobs SET attempts=attempts+1,
           available_at=now()+($2::integer * interval '1 minute') WHERE order_id=$1`,
          [job.order_id, retryMinutes],
        );
        onError(error);
      }
      await client.query('COMMIT');
    }
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
