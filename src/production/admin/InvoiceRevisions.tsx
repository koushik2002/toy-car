import { dateTime, money } from '../api';
import { paymentWords, type RevisionEntry } from './invoiceModel';
import './invoice.css';

const payText = (previous: NonNullable<RevisionEntry['previous']>) =>
  previous.payment_breakdown
    ? (['cash', 'upi', 'card'] as const)
        .filter((m) => previous.payment_breakdown![m] > 0)
        .map((m) => `${m.toUpperCase()} ${money(previous.payment_breakdown![m])}`)
        .join(' + ')
    : (paymentWords[previous.payment_method ?? ''] ?? previous.payment_method ?? '');

/** Every saved edit of a bill with what the bill said before it. Newest first. */
export function InvoiceRevisions({ revisions }: { revisions: RevisionEntry[] }) {
  if (!revisions.length) return null;
  return (
    <section className="panel inv-revisions" aria-label="Revision history">
      <h2>Revision history</h2>
      <p className="muted">
        Each edit keeps the earlier version here. {revisions.length}{' '}
        {revisions.length === 1 ? 'revision' : 'revisions'} so far.
      </p>
      <ol>
        {[...revisions].reverse().map((r) => (
          <li key={r.revision}>
            <div className="inv-rev-head">
              <b>Revision {r.revision}</b>
              <span>
                {dateTime(r.created_at)} IST{r.created_by_name ? ` · ${r.created_by_name}` : ''}
              </span>
              <span className={r.settled_delta_paise ? 'inv-rev-delta' : 'muted'}>
                Total {r.settled_delta_paise > 0 ? '+' : r.settled_delta_paise < 0 ? '−' : ''}
                {money(Math.abs(r.settled_delta_paise))}
              </span>
              {r.accounting_review && (
                <span className="inv-rev-flag">Accounting correction required</span>
              )}
            </div>
            <p>{r.reason}</p>
            {r.previous && (
              <details>
                <summary>Before this edit</summary>
                <dl>
                  {r.previous.invoice_number && (
                    <>
                      <dt>Invoice no.</dt>
                      <dd>{r.previous.invoice_number}</dd>
                    </>
                  )}
                  {r.previous.bill_date && (
                    <>
                      <dt>Date</dt>
                      <dd>{r.previous.bill_date}</dd>
                    </>
                  )}
                  <dt>Customer</dt>
                  <dd>
                    {r.previous.customer_name || 'Walk-in'}
                    {r.previous.customer_phone ? ` · ${r.previous.customer_phone}` : ''}
                  </dd>
                  {r.previous.coupon_code && (
                    <>
                      <dt>Coupon</dt>
                      <dd>{r.previous.coupon_code}</dd>
                    </>
                  )}
                  <dt>Payment</dt>
                  <dd>{payText(r.previous)}</dd>
                  {r.previous.total_paise !== null && (
                    <>
                      <dt>G. total</dt>
                      <dd>{money(r.previous.total_paise)}</dd>
                    </>
                  )}
                </dl>
                <ul>
                  {r.previous.items.map((item, i) => (
                    <li key={i}>
                      {item.name} <small>{item.sku}</small> · {item.quantity} ×{' '}
                      {money(item.unit_price_paise)}
                      {item.line_discount_paise ? ` − ${money(item.line_discount_paise)}` : ''}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}
