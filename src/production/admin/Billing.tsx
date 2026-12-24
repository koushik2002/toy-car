import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ArrowLeft, Download, Pencil, Printer, ReceiptText, Save, Settings2 } from 'lucide-react';
import './products.css';
import { ApiError, dateTime, money, mutate, apiBase } from '../api';
import { EditEventBill } from './EditEventBill';
import { InvoiceDocument } from '../InvoiceDocument';
import { Badge, Empty, ErrorPanel, PageLoading, useUI } from '../ui';
import { useResource } from '../useResource';
import { newKey, PageHeading, rupeesToPaise, useRole } from './shared';
import { InvoiceSheet, type EventBilling } from './InvoiceSheet';
import { InvoiceRevisions } from './InvoiceRevisions';
import { todayIst, type SavedInvoice } from './invoiceModel';
import { EditableBarcode } from './EditableBarcode';

type InvoiceSummary = {
  id: string;
  invoice_number: string;
  order_id: string | null;
  channel: 'online' | 'offline';
  customer_name: string;
  customer_phone: string;
  coupon_code: string;
  total_paise: number;
  created_at: string;
  bill_date: string;
  payment_method: string;
  payment_breakdown: { cash: number; upi: number; card: number } | null;
  stock_type: string;
  event_id: string | null;
};
type EligibleOrder = {
  id: string;
  total_paise: number;
  status: string;
  created_at: string;
  customer_name: string;
  email: string;
};
type BillingSettings = {
  id: string;
  legalName: string;
  gstin: string | null;
  invoicePrefix: string;
  defaultTaxBps: number;
  active: boolean;
};
const payments = [
  ['cash', 'Cash'],
  ['upi', 'UPI'],
  ['card', 'Card'],
  ['bank_transfer', 'Bank transfer'],
] as const;
const paymentLabel = (invoice: InvoiceSummary) => {
  if (invoice.payment_breakdown)
    return (['cash', 'upi', 'card'] as const)
      .filter((m) => invoice.payment_breakdown![m] > 0)
      .map((m) => m.toUpperCase())
      .join(' + ');
  if (!invoice.payment_method) return '—';
  return invoice.payment_method === 'upi' ? 'UPI' : invoice.payment_method.replaceAll('_', ' ');
};

export function BillingPage({ event }: { event?: EventBilling } = {}) {
  const ui = useUI();
  const navigate = useNavigate();
  const { csrfToken, manager, superAdmin } = useRole();
  const [queryParams] = useSearchParams();
  const [view, setView] = useState<'counter' | 'history' | 'settings'>(() =>
    superAdmin && !event && queryParams.get('view') === 'settings' ? 'settings' : 'counter',
  );
  const [historyQuery, setHistoryQuery] = useState('');
  const [stockFilter, setStockFilter] = useState('all');
  const today = todayIst();
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [historyPayment, setHistoryPayment] = useState('');
  const [historyOffset, setHistoryOffset] = useState(0);
  const [busy, setBusy] = useState(false);
  const historyParams = new URLSearchParams();
  if (historyQuery.trim()) historyParams.set('q', historyQuery.trim());
  if (stockFilter !== 'all') historyParams.set('stock', stockFilter);
  if (superAdmin && from) historyParams.set('from', from);
  if (superAdmin && to) historyParams.set('to', to);
  if (event) historyParams.set('eventId', event.id);
  if (historyPayment) historyParams.set('payment', historyPayment);
  const invoices = useResource<{ items: InvoiceSummary[]; total: number; totalPaise: number }>(
    view === 'history' ? `/billing/invoices?${historyParams}&offset=${historyOffset}` : null,
  );
  const eligible = useResource<{ items: EligibleOrder[] }>(
    manager && !event && view === 'history' ? '/billing/eligible-orders' : null,
  );
  const active = useResource<{ settings: BillingSettings | null }>('/billing/settings/active');

  async function invoiceOnline(submission: FormEvent<HTMLFormElement>) {
    submission.preventDefault();
    const orderId = String(new FormData(submission.currentTarget).get('orderId') || '');
    setBusy(true);
    await ui.run(async () => {
      const result = await mutate<{ invoice: { id: string } }>(
        '/billing/invoices',
        { channel: 'online', orderId, idempotencyKey: newKey() },
        csrfToken,
      );
      navigate(`/admin/billing/invoices/${result.invoice.id}`);
    }, 'Online invoice issued.');
    setBusy(false);
  }

  return (
    <>
      {!event && <PageHeading title="Billing desk" />}
      {event && (
        <div className="billing-context">
          <span>{event.name} · Selling</span>
        </div>
      )}
      <div className="billing-page inv-desk">
        <div className="billing-actions" role="group" aria-label="Billing views">
          <button
            type="button"
            className="btn"
            aria-pressed={view === 'counter'}
            onClick={() => setView('counter')}
          >
            New bill
          </button>
          <button
            type="button"
            className="btn"
            aria-pressed={view === 'history'}
            onClick={() => setView('history')}
          >
            Bill history
          </button>
          {superAdmin && !event && (
            <button
              type="button"
              className="btn"
              aria-pressed={view === 'settings'}
              onClick={() => setView('settings')}
            >
              Billing settings
            </button>
          )}
        </div>
        {view === 'counter' && (
          <>
            {active.data?.settings === null && (
              <p className="form-error" role="alert">
                Billing settings must be activated before issuing a bill.
              </p>
            )}
            <InvoiceSheet
              mode="new"
              event={event}
              onSaved={(id) => navigate(`/admin/billing/invoices/${id}`)}
            />
          </>
        )}
        {view === 'history' && (
          <>
            {manager && !event && (
              <div className="panel">
                <h2>Invoice a paid online order</h2>
                {eligible.error ? (
                  <ErrorPanel error={eligible.error} retry={eligible.reload} />
                ) : eligible.loading ? (
                  <p role="status">Loading paid orders…</p>
                ) : eligible.data?.items.length ? (
                  <form className="cr-inline-form" onSubmit={invoiceOnline}>
                    <label>
                      Order
                      <select name="orderId" required>
                        {eligible.data.items.map((order) => (
                          <option key={order.id} value={order.id}>
                            {order.customer_name} · {money(order.total_paise)} ·{' '}
                            {dateTime(order.created_at)}
                          </option>
                        ))}
                      </select>
                    </label>
                    <button className="btn btn-primary" disabled={busy}>
                      Issue online invoice
                    </button>
                  </form>
                ) : (
                  <p className="muted">Every paid online order already has an invoice.</p>
                )}
              </div>
            )}
            <div className="panel table-panel">
              <h2>{superAdmin ? 'All bills' : 'Today’s bills'}</h2>
              <p className="muted">
                {superAdmin
                  ? 'Search every bill or choose a date range. Open any bill to edit it.'
                  : 'You can open and edit bills dated today (India time). Earlier bills are kept by the super admin.'}
              </p>
              <div className="admin-toolbar">
                {superAdmin && (
                  <>
                    <button
                      type="button"
                      className="btn btn-small"
                      onClick={() => {
                        setFrom(today);
                        setTo(today);
                        setHistoryOffset(0);
                      }}
                    >
                      Today
                    </button>
                    <button
                      type="button"
                      className="btn btn-small"
                      onClick={() => {
                        setFrom('');
                        setTo('');
                        setHistoryOffset(0);
                      }}
                    >
                      All dates
                    </button>
                  </>
                )}
                <input
                  aria-label="Search bills"
                  value={historyQuery}
                  onChange={(e) => {
                    setHistoryQuery(e.target.value);
                    setHistoryOffset(0);
                  }}
                  placeholder="Bill, customer, model or barcode"
                />
                <select
                  aria-label="Stock type"
                  value={stockFilter}
                  onChange={(e) => {
                    setStockFilter(e.target.value);
                    setHistoryOffset(0);
                  }}
                >
                  <option value="all">All stock</option>
                  <option>Regular</option>
                  <option>Custom</option>
                  <option>Mixed</option>
                </select>
                {superAdmin && (
                  <>
                    <label>
                      From
                      <input
                        type="date"
                        value={from}
                        onChange={(e) => {
                          setFrom(e.target.value);
                          setHistoryOffset(0);
                        }}
                      />
                    </label>
                    <label>
                      To
                      <input
                        type="date"
                        value={to}
                        onChange={(e) => {
                          setTo(e.target.value);
                          setHistoryOffset(0);
                        }}
                      />
                    </label>
                  </>
                )}
                <select
                  aria-label="Filter payment"
                  value={historyPayment}
                  onChange={(e) => {
                    setHistoryPayment(e.target.value);
                    setHistoryOffset(0);
                  }}
                >
                  <option value="">All payments</option>
                  {[...payments, ['split', 'Split']].map(([m, label]) => (
                    <option key={m} value={m}>
                      {label}
                    </option>
                  ))}
                </select>
                <a
                  className="btn btn-small"
                  href={`${apiBase}/billing/invoices?${historyParams}&export=csv`}
                  download
                >
                  Export Excel (CSV)
                </a>
              </div>
              {invoices.data && (
                <p>
                  <strong>{money(invoices.data.totalPaise)}</strong> · {invoices.data.total}{' '}
                  matching bills
                </p>
              )}
              {invoices.error ? (
                <ErrorPanel error={invoices.error} retry={invoices.reload} />
              ) : invoices.loading ? (
                <p role="status">Loading bills…</p>
              ) : invoices.data?.items.length ? (
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Invoice</th>
                        <th>Date</th>
                        <th>Customer</th>
                        <th>Sale</th>
                        <th>Stock</th>
                        <th>Payment</th>
                        <th>Total</th>
                        <th>
                          <span className="psheet-sr">Edit</span>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {invoices.data.items.map((invoice) => (
                        <tr key={invoice.id}>
                          <td>
                            <Link to={`/admin/billing/invoices/${invoice.id}`}>
                              {invoice.invoice_number}
                            </Link>
                          </td>
                          <td className="nowrap">{invoice.bill_date}</td>
                          <td>
                            {invoice.customer_name || <span className="muted">Walk-in</span>}
                            {invoice.customer_phone && <small> {invoice.customer_phone}</small>}
                          </td>
                          <td>
                            <Badge
                              status={invoice.channel === 'online' ? 'shipped' : 'confirmed'}
                              label={
                                invoice.channel === 'online'
                                  ? 'Online'
                                  : invoice.event_id
                                    ? 'Event'
                                    : 'Counter'
                              }
                            />
                          </td>
                          <td>{invoice.stock_type}</td>
                          <td>{paymentLabel(invoice)}</td>
                          <td className="nowrap">{money(invoice.total_paise)}</td>
                          <td>
                            <Link
                              className="btn btn-small"
                              to={`/admin/billing/invoices/${invoice.id}`}
                              aria-label={`Edit ${invoice.invoice_number}`}
                            >
                              <Pencil size={14} /> Edit
                            </Link>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <Empty title="No matching bills" />
              )}
              {!!invoices.data && invoices.data.total > 50 && (
                <div className="billing-actions">
                  <button
                    className="btn"
                    disabled={historyOffset === 0}
                    onClick={() => setHistoryOffset(Math.max(0, historyOffset - 50))}
                  >
                    Previous
                  </button>
                  <button
                    className="btn"
                    disabled={historyOffset + 50 >= invoices.data.total}
                    onClick={() => setHistoryOffset(historyOffset + 50)}
                  >
                    Next
                  </button>
                </div>
              )}
            </div>
          </>
        )}
        {view === 'settings' && superAdmin && <BillingSettingsPanel onActivated={active.reload} />}
      </div>
    </>
  );
}

function BillingSettingsPanel({ onActivated }: { onActivated: () => void }) {
  const ui = useUI();
  const { csrfToken } = useRole();
  const list = useResource<{ items: BillingSettings[] }>('/admin/billing-settings');
  const [busy, setBusy] = useState(false);
  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    if (
      await ui.run(
        () =>
          mutate(
            '/admin/billing-settings',
            {
              legalName: String(data.get('legalName') || '').trim(),
              gstin:
                String(data.get('gstin') || '')
                  .trim()
                  .toUpperCase() || null,
              invoicePrefix: String(data.get('prefix') || '')
                .trim()
                .toUpperCase(),
              defaultTaxBps: Math.round(Number(data.get('taxPercent') || 0) * 100),
            },
            csrfToken,
          ),
        'Settings saved as a draft. Activate them to use on new bills.',
      )
    ) {
      form.reset();
      list.reload();
    }
    setBusy(false);
  }
  async function activate(settings: BillingSettings) {
    if (
      await ui.run(
        () => mutate(`/admin/billing-settings/${settings.id}/activate`, {}, csrfToken),
        'New bills now use these settings.',
      )
    ) {
      list.reload();
      onActivated();
    }
  }
  return (
    <details className="panel billing-settings">
      <summary>
        <Settings2 size={18} />
        Business & tax settings<span>Legal name · GSTIN · invoice prefix · tax rate</span>
      </summary>
      <p className="muted">
        Enter only accountant-approved values. Each issued bill keeps a copy of the settings it
        used.
      </p>
      <form onSubmit={create}>
        <div className="billing-field-grid">
          <label>
            Legal business name
            <input name="legalName" required minLength={2} maxLength={200} />
          </label>
          <label>
            GSTIN (optional)
            <input name="gstin" pattern="[0-9A-Za-z]{15}" maxLength={15} />
          </label>
          <label>
            Invoice prefix
            <input name="prefix" pattern="[A-Za-z0-9-]{2,12}" required placeholder="TK" />
          </label>
          <label>
            Tax rate (%)
            <input
              name="taxPercent"
              type="number"
              min="0"
              max="100"
              step="0.01"
              defaultValue="0"
              required
            />
          </label>
        </div>
        <button className="btn btn-primary" disabled={busy}>
          <Save size={16} /> Save settings draft
        </button>
      </form>
      <div className="cr-list">
        {list.data?.items.map((settings) => (
          <div className="cr-list-row" key={settings.id}>
            <span>
              <b>
                {settings.legalName} · {settings.invoicePrefix}
              </b>
              <small>
                {settings.gstin ? `GSTIN ${settings.gstin}` : 'No GSTIN'} · tax{' '}
                {settings.defaultTaxBps / 100}%
              </small>
            </span>
            {settings.active ? (
              <Badge status="live" label="Active" />
            ) : (
              <button
                className="btn btn-small"
                type="button"
                onClick={() => void activate(settings)}
              >
                Activate
              </button>
            )}
          </div>
        ))}
      </div>
    </details>
  );
}

export function InvoicePage() {
  const { id } = useParams();
  const { manager, superAdmin } = useRole();
  const [editingEvent, setEditingEvent] = useState(false);
  const [printing, setPrinting] = useState(false);
  const invoice = useResource<{ invoice: SavedInvoice }>(id ? `/billing/invoices/${id}` : null);
  const pricing = useResource<{
    items: {
      name: string;
      sku: string;
      serial_code: string | null;
      purchase_price_paise: number | null;
      sticker_price_paise: number | null;
      unit_price_paise: number;
      line_discount_paise: number;
      quantity: number;
    }[];
  }>(manager && id && invoice.data ? `/admin/billing/invoices/${id}/prices` : null);
  // The customer copy prints on its own: mark it printable, open the print dialog, then unmark.
  useEffect(() => {
    if (!printing) return;
    const done = () => setPrinting(false);
    window.addEventListener('afterprint', done, { once: true });
    const timer = window.setTimeout(() => window.print(), 60);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('afterprint', done);
    };
  }, [printing]);
  if (invoice.loading) return <PageLoading label="Loading invoice…" />;
  if (invoice.error || !invoice.data)
    return (
      <div className="billing-page">
        <PageHeading title="Invoice" kicker="TINY KARS / BILL" />
        {invoice.error instanceof ApiError && invoice.error.status === 403 ? (
          <Empty
            title="This bill is from an earlier date"
            detail={`${invoice.error.message} Bills dated today open from Bill history.`}
          />
        ) : (
          <ErrorPanel
            error={invoice.error || new Error('Invoice not found.')}
            retry={invoice.reload}
          />
        )}
        <Link className="btn" to="/admin/billing">
          <ArrowLeft size={16} /> Back to the billing desk
        </Link>
      </div>
    );
  const value = invoice.data.invoice;
  return (
    <div className={`billing-page inv-desk${printing ? ' printing-copy' : ''}`}>
      <PageHeading title={value.invoice_number} kicker="TINY KARS / BILL" />
      <div className="billing-actions inv-page-actions">
        <Link
          className="btn"
          to={value.event_id ? `/admin/events/${value.event_id}?sell=1` : '/admin/billing'}
        >
          <ArrowLeft size={16} /> Next customer
        </Link>
        {value.event_id && (superAdmin || value.bill_date === todayIst()) && (
          <button className="btn" onClick={() => setEditingEvent(true)}>
            Edit event bill (cars only)
          </button>
        )}
        {value.order_id && (
          <Link className="btn" to={`/admin/orders/${value.order_id}`}>
            Open order
          </Link>
        )}
        <button className="btn" onClick={() => setPrinting(true)}>
          <Printer size={17} /> Print customer copy
        </button>
        <a
          className="btn"
          href={`${apiBase}/billing/invoices/${value.id}/download`}
          download={`${value.invoice_number}.html`}
        >
          <Download size={17} /> Download invoice
        </a>
      </div>
      <div className="notice">
        <ReceiptText size={18} />
        <span>
          Issued {dateTime(value.created_at)} IST · Bill date {value.bill_date}
          {value.revision ? ` · Revision ${value.revision}` : ''}.
        </span>
      </div>
      <InvoiceSheet
        key={`${value.id}:${value.revision ?? 0}`}
        mode="edit"
        invoice={value}
        onSaved={() => {
          invoice.reload();
          pricing.reload();
        }}
      />
      {printing && <InvoiceDocument invoice={value} className="invoice-only bill-screen-preview" />}
      {editingEvent && (
        <EditEventBill
          invoice={value}
          onClose={() => setEditingEvent(false)}
          onSaved={() => {
            setEditingEvent(false);
            invoice.reload();
            pricing.reload();
          }}
        />
      )}
      <InvoiceRevisions revisions={value.revisions ?? []} />
      {manager && pricing.data && (
        <details className="panel">
          <summary>Private purchase, sticker and sold prices</summary>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Product</th>
                  <th>Barcode</th>
                  <th>Purchase</th>
                  <th>Sticker</th>
                  <th>Sold before bill discount</th>
                </tr>
              </thead>
              <tbody>
                {pricing.data.items.map((row, index) => (
                  <tr key={index}>
                    <td>{row.name}</td>
                    <td>
                      {row.serial_code ? (
                        <EditableBarcode serialCode={row.serial_code} onSaved={pricing.reload} />
                      ) : (
                        '—'
                      )}
                    </td>
                    <td>
                      {row.purchase_price_paise === null
                        ? 'Unknown'
                        : money(row.purchase_price_paise)}
                    </td>
                    <td>
                      {row.sticker_price_paise === null
                        ? 'Unknown'
                        : money(row.sticker_price_paise)}
                    </td>
                    <td>
                      {money(
                        row.unit_price_paise - Math.floor(row.line_discount_paise / row.quantity),
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
      {!!value.corrections?.length && (
        <section className="panel invoice-corrections">
          <h2>Correction history</h2>
          <p className="muted">
            Corrections recorded before bills became editable stay here as append-only records.
          </p>
          <div className="cr-list">
            {value.corrections.map((correction) => (
              <div className="cr-list-row" key={correction.id}>
                <span>
                  <b>{correction.correction_number}</b>
                  <small>
                    {correction.kind.replaceAll('_', ' ')} · {dateTime(correction.created_at)}
                  </small>
                  <small>{correction.reason}</small>
                </span>
                {correction.amount_paise > 0 && <b>{money(correction.amount_paise)}</b>}
              </div>
            ))}
          </div>
        </section>
      )}
      {manager && id && <InvoiceCorrectionForm invoiceId={id} onSaved={invoice.reload} />}
    </div>
  );
}

function InvoiceCorrectionForm({ invoiceId, onSaved }: { invoiceId: string; onSaved: () => void }) {
  const ui = useUI();
  const { csrfToken } = useRole();
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    const saved = await ui.run(
      () =>
        mutate(
          `/admin/billing/invoices/${invoiceId}/corrections`,
          {
            kind: String(data.get('kind')),
            reason: String(data.get('reason') || '').trim(),
            amountPaise: rupeesToPaise(String(data.get('amount') || '0')),
            idempotencyKey: newKey(),
          },
          csrfToken,
        ),
      'Correction recorded without changing the issued invoice.',
    );
    if (saved) {
      form.reset();
      onSaved();
    }
    setBusy(false);
  }
  return (
    <details className="panel billing-settings">
      <summary>
        <Settings2 size={18} /> Record an invoice correction
      </summary>
      <p className="muted">
        This adds an audited note or credit/void notice. It never overwrites the issued invoice.
      </p>
      <form onSubmit={submit}>
        <div className="billing-field-grid">
          <label>
            Correction type
            <select name="kind" required defaultValue="note">
              <option value="note">Correction note</option>
              <option value="credit_note">Credit-note record</option>
              <option value="void_notice">Void notice</option>
            </select>
          </label>
          <label>
            Amount (₹, if applicable)
            <input name="amount" type="number" min="0" step="0.01" defaultValue="0" />
          </label>
        </div>
        <label>
          Reason
          <textarea name="reason" required minLength={3} maxLength={1000} />
        </label>
        <button className="btn btn-primary" disabled={busy}>
          <Save size={16} /> {busy ? 'Recording…' : 'Record correction'}
        </button>
      </form>
    </details>
  );
}
