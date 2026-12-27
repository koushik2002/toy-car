import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  Ban,
  Download,
  Pencil,
  Printer,
  ReceiptText,
  Save,
  Settings2,
} from 'lucide-react';
import { dateTime, money, mutate, apiBase, type Invoice } from '../api';
import { InvoiceDocument } from '../InvoiceDocument';
import { BillingDesk } from './BillingDesk';
import { Badge, ErrorPanel, Modal, PageLoading, useUI } from '../ui';
import { useResource } from '../useResource';
import { newKey, PageHeading, rupeesToPaise, useRole } from './shared';

type BillingSettings = {
  id: string;
  legalName: string;
  gstin: string | null;
  invoicePrefix: string;
  defaultTaxBps: number;
  active: boolean;
};

/** The billing desk, with the shop's invoice settings below it for the super admin. */
export function BillingPage() {
  const { superAdmin } = useRole();
  return (
    <BillingDesk
      settingsPanel={superAdmin ? <BillingSettingsPanel onActivated={() => {}} /> : null}
    />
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
  const ui = useUI();
  const navigate = useNavigate();
  const { manager, csrfToken } = useRole();
  const invoice = useResource<{
    invoice: Invoice;
    canEdit: boolean;
    editBlockedReason: string | null;
  }>(id ? `/billing/invoices/${id}` : null);
  const [cancelling, setCancelling] = useState(false);
  // "Print" on the billing desk opens the new bill here and prints it straight away.
  const [params, setParams] = useSearchParams();
  const loaded = Boolean(invoice.data);
  useEffect(() => {
    if (!loaded || params.get('print') !== '1') return;
    setParams({}, { replace: true });
    const timer = window.setTimeout(() => window.print(), 300);
    return () => window.clearTimeout(timer);
  }, [loaded, params, setParams]);
  if (invoice.loading) return <PageLoading label="Loading invoice…" />;
  if (invoice.error || !invoice.data)
    return (
      <ErrorPanel error={invoice.error || new Error('Invoice not found.')} retry={invoice.reload} />
    );
  const value = invoice.data.invoice;
  const closed = value.cancelled || !!value.replaced_by;
  return (
    <div className="billing-page">
      <PageHeading title={value.invoice_number} kicker="TINY KARS / ISSUED BILL">
        {value.replaces && <Badge status="pending" label="Edited" />}
        {value.replaced_by ? (
          <Badge status="draft" label="Replaced" />
        ) : (
          value.cancelled && <Badge status="failed" label="Cancelled" />
        )}
      </PageHeading>
      {value.replaces && (
        <p className="notice">
          Edited bill. Replaces{' '}
          <Link to={`/admin/billing/invoices/${value.replaces.id}`}>{value.replaces.number}</Link>
          {value.edit_reason ? `: ${value.edit_reason}` : '.'}
        </p>
      )}
      {value.replaced_by && (
        <p className="notice">
          This bill was edited and replaced by{' '}
          <Link to={`/admin/billing/invoices/${value.replaced_by.id}`}>
            {value.replaced_by.number}
          </Link>
          . It stays on record, cancelled by a credit note.
        </p>
      )}
      <div className="billing-actions">
        <Link className="btn" to="/admin/billing">
          <ArrowLeft size={16} /> Billing desk
        </Link>
        {value.order_id && (
          <Link className="btn" to={`/admin/orders/${value.order_id}`}>
            Open order
          </Link>
        )}
        <button className="btn btn-primary" onClick={() => window.print()}>
          <Printer size={17} /> Print / Save PDF
        </button>
        {invoice.data.canEdit && (
          <>
            <button className="btn" onClick={() => navigate(`/admin/billing?edit=${value.id}`)}>
              <Pencil size={16} /> Edit bill
            </button>
            <button className="btn" onClick={() => setCancelling(true)}>
              <Ban size={16} /> Cancel bill
            </button>
          </>
        )}
        <a
          className="btn"
          href={`${apiBase}/billing/invoices/${value.id}/download`}
          download={`${value.invoice_number}.html`}
        >
          <Download size={17} /> Download invoice
        </a>
        <a
          className="btn"
          href={`${apiBase}/billing/invoices/${value.id}/pdf`}
          download={`${value.invoice_number}.pdf`}
        >
          <Download size={17} /> Download PDF
        </a>
      </div>
      <div className="notice">
        <ReceiptText size={18} />
        <span>
          Issued {dateTime(value.created_at)} IST.{' '}
          {closed
            ? 'This bill is closed.'
            : invoice.data.canEdit
              ? 'Editing keeps this bill on record: it is cancelled by a credit note and a new bill is issued.'
              : (invoice.data.editBlockedReason ?? 'Issued bills cannot be changed.')}
        </span>
      </div>
      <InvoiceDocument invoice={value} className="invoice-only bill-screen-preview" />
      {!!value.corrections?.length && (
        <section className="panel invoice-corrections">
          <h2>Correction history</h2>
          <p className="muted">
            The issued invoice remains unchanged. These records are append-only.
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
      {manager && id && !closed && (
        <InvoiceCorrectionForm invoiceId={id} onSaved={invoice.reload} />
      )}
      {cancelling && (
        <Modal title={`Cancel ${value.invoice_number}`} onClose={() => setCancelling(false)}>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              const reason = String(new FormData(event.currentTarget).get('reason') || '').trim();
              void ui
                .run(
                  () => mutate(`/billing/invoices/${value.id}/cancel`, { reason }, csrfToken),
                  'Bill cancelled. Its items are back in stock.',
                )
                .then((ok) => {
                  if (ok) {
                    setCancelling(false);
                    invoice.reload();
                  }
                });
            }}
          >
            <p className="muted">
              A credit note cancels the full bill and its items go back into stock. The bill itself
              stays on record. Refund the customer the way they paid.
            </p>
            <label>
              Reason
              <input name="reason" required minLength={3} maxLength={500} />
            </label>
            <div className="cr-editor-actions">
              <button type="button" className="btn" onClick={() => setCancelling(false)}>
                Keep the bill
              </button>
              <button className="btn btn-primary">Cancel bill</button>
            </div>
          </form>
        </Modal>
      )}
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
