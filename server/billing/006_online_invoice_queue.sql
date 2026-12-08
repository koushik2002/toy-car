CREATE TABLE billing_online_invoice_jobs (
  order_id uuid PRIMARY KEY REFERENCES commerce_orders(id),
  attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX billing_online_invoice_jobs_ready_idx ON billing_online_invoice_jobs(available_at,order_id);

INSERT INTO billing_online_invoice_jobs(order_id)
SELECT o.id FROM commerce_orders o
WHERE o.channel='online'
  AND o.status IN ('paid','processing','shipped','out_for_delivery','delivered')
  AND o.paid_at IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM billing_invoices i WHERE i.order_id=o.id)
  AND EXISTS (
    SELECT 1 FROM commerce_notification_outbox m
    WHERE m.order_id=o.id AND m.kind IN ('payment_confirmed','whatsapp_payment_confirmed')
      AND m.status IN ('pending','processing')
  );
