import { billPresentation } from './billOptions';
import { dateTime, money, type Invoice } from './api';

const paymentWords: Record<string, string> = {
  cash: 'Cash',
  upi: 'UPI',
  card: 'Card',
  bank_transfer: 'Bank transfer',
  online: 'Paid online',
  test: 'Local test payment',
};

/** Printable invoice in the demo's bill layout. Used by billing and the customer's order page. */
export function InvoiceDocument({
  invoice,
  className = '',
}: {
  invoice: Invoice;
  className?: string;
}) {
  const settings = invoice.settings_snapshot;
  const opts = billPresentation(settings, invoice.items);
  const taxRate = settings.defaultTaxBps / 100;
  const showHsn = invoice.items.some((item) => item.hsn);
  return (
    <article
      className={`bill-document ${className}`}
      aria-label={`Invoice ${invoice.invoice_number}`}
    >
      <header className="bill-heading">
        <img
          src={`${import.meta.env.BASE_URL}assets/brand/logo.jpg`}
          alt="Tiny Kars"
          width="100"
          height="100"
        />
        <div>
          <h2>{settings.legalName}</h2>
          {opts.businessAddress && <p>{opts.businessAddress}</p>}
          {opts.contactLine && <p>{opts.contactLine}</p>}
          {settings.gstin && <p>GSTIN: {settings.gstin}</p>}
        </div>
        <div>
          <h3>{settings.gstin ? 'TAX INVOICE' : 'INVOICE'}</h3>
          <b>{invoice.invoice_number}</b>
          <p>{dateTime(invoice.created_at)} IST</p>
          {opts.showChannel && (
            <p>{invoice.channel === 'online' ? 'Online order' : 'Counter sale'}</p>
          )}
        </div>
      </header>
      <section className="bill-customer">
        <small>BILL TO</small>
        <h3>{invoice.customer_name}</h3>
        {invoice.customer_address && <p>{invoice.customer_address}</p>}
        {opts.showContact && (invoice.customer_phone || invoice.customer_email) && (
          <p>{[invoice.customer_phone, invoice.customer_email].filter(Boolean).join(' · ')}</p>
        )}
      </section>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              {opts.showRowNumbers && <th>Sl no</th>}
              {opts.showSku && <th>SKU</th>}
              <th>Product name</th>
              {showHsn && <th>HSN</th>}
              <th>Qty</th>
              <th>Price</th>
              {opts.showDiscount && <th>Disc (₹)</th>}
              <th>Net price</th>
            </tr>
          </thead>
          <tbody>
            {invoice.items.map((item, index) => (
              <tr key={index}>
                {opts.showRowNumbers && <td>{index + 1}</td>}
                {opts.showSku && <td>{item.sku && item.sku !== 'CUSTOM' ? item.sku : '—'}</td>}
                <td>{item.name}</td>
                {showHsn && <td>{item.hsn || '—'}</td>}
                <td>{item.quantity}</td>
                <td>{money(item.unit_price_paise)}</td>
                {opts.showDiscount && (
                  <td>{item.discount_paise ? `−${money(item.discount_paise)}` : '—'}</td>
                )}
                <td>{money(item.line_total_paise - (item.discount_paise ?? 0))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="bill-totals">
        {opts.showQuantity && (
          <p>
            <span>Items</span>
            <b>{opts.quantity}</b>
          </p>
        )}
        <p>
          <span>Subtotal</span>
          <b>{money(invoice.subtotal_paise)}</b>
        </p>
        {invoice.discount_paise > 0 && (
          <p>
            <span>
              Discount
              {invoice.coupon_code ? ` (incl. coupon ${invoice.coupon_code})` : ''}
            </span>
            <b>−{money(invoice.discount_paise)}</b>
          </p>
        )}
        {(invoice.shipping_paise > 0 || opts.showFreeShipping) && (
          <p>
            <span>Shipping</span>
            <b>{invoice.shipping_paise ? money(invoice.shipping_paise) : 'FREE'}</b>
          </p>
        )}
        {invoice.tax_paise > 0 && (
          <p>
            <span>{taxRate ? `Tax (${taxRate}%)` : 'Tax'}</span>
            <b>{money(invoice.tax_paise)}</b>
          </p>
        )}
        <p className="bill-grand-total">
          <span>Total</span>
          <strong>{money(invoice.total_paise)}</strong>
        </p>
        {(invoice.payments?.length ?? 0) > 1
          ? invoice.payments!.map((tender, index) => (
              <p key={index}>
                <span>
                  Paid by {paymentWords[tender.method] || tender.method}
                  {tender.reference ? ` · ${tender.reference}` : ''}
                </span>
                <b>{money(tender.amount_paise)}</b>
              </p>
            ))
          : invoice.payment_method && (
              <p>
                <span>Payment</span>
                <b>{paymentWords[invoice.payment_method] || invoice.payment_method}</b>
              </p>
            )}
      </div>
      {invoice.note && <p className="bill-note">{invoice.note}</p>}
      {opts.terms && <p className="bill-note">{opts.terms}</p>}
      <footer>
        {opts.footer && <p>{opts.footer}</p>}
        <small>Issued invoices cannot be changed.</small>
      </footer>
    </article>
  );
}
