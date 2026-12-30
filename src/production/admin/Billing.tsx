import { billSwitches, billText, defaultBillOptions } from '../billOptions';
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

type BillingSettings = Invoice['settings_snapshot'] & {
  id: string;
  active: boolean;
  createdAt: string;
};

export function BillingPage() {
  const { superAdmin } = useRole();
  return (
    <BillingDesk
      settingsPanel={
        superAdmin
          ? (refresh, preview) => <BillingSettingsPanel onActivated={refresh} preview={preview} />
          : undefined
      }
    />
  );
}

function BillingSettingsPanel({
  onActivated,
  preview,
}: {
  onActivated: () => void;
  preview: Invoice;
}) {
  const ui = useUI();
  const { csrfToken } = useRole();
  const list = useResource<{ items: BillingSettings[] }>('/admin/billing-settings');
  const [busy, setBusy] = useState(false);
  const [source, setSource] = useState('');
  const [dirty, setDirty] = useState(false);
  const [sample, setSample] = useState<Invoice | null>(null);
  if (list.error) return <ErrorPanel error={list.error} retry={list.reload} />;
  if (!list.data) return <PageLoading label="Loading bill settings…" />;
  const items = list.data.items;
  const selected =
    items.find((item) => item.id === source) ?? items.find((item) => item.active) ?? items[0];
  const options = { ...defaultBillOptions, ...selected?.printOptions };
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const value = (name: string) => String(data.get(name) ?? '').trim();
    const printOptions = { ...options };
    for (const key of Object.keys(billText) as (keyof typeof billText)[])
      printOptions[key] = value(key);
    for (const key of Object.keys(billSwitches) as (keyof typeof billSwitches)[])
      printOptions[key] = data.has(key);
    const settings = {
      legalName: value('legalName'),
      gstin: value('gstin').toUpperCase() || null,
      invoicePrefix: value('prefix').toUpperCase(),
      defaultTaxBps: Math.round(Number(value('taxPercent')) * 100),
      printOptions,
    };
    if (settings.legalName.length < 2) return ui.toast('Enter the legal business name.', true);
    if ((event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'preview') {
      const beforeTax = preview.subtotal_paise - preview.discount_paise;
      const tax = Math.floor((beforeTax * settings.defaultTaxBps) / 10000);
      setSample({
        ...preview,
        invoice_number: settings.invoicePrefix + ' · Preview',
        tax_paise: tax,
        total_paise: beforeTax + tax,
        settings_snapshot: settings,
      });
      return;
    }
    setBusy(true);
    try {
      const result = await mutate<{ settings: BillingSettings }>(
        '/admin/billing-settings',
        settings,
        csrfToken,
      );
      setSource(result.settings.id);
      setDirty(false);
      list.reload();
      ui.toast('Draft saved. Review it and activate it to use on new bills.');
    } catch (error) {
      ui.toast((error as Error).message, true);
    } finally {
      setBusy(false);
    }
  }
  async function activate() {
    if (!selected || dirty || selected.active) return;
    setBusy(true);
    if (
      await ui.run(
        () => mutate(`/admin/billing-settings/${selected.id}/activate`, {}, csrfToken),
        'New bills now use these settings.',
      )
    ) {
      list.reload();
      onActivated();
    }
    setBusy(false);
  }
  return (
    <section className="panel bill-config">
      <h2>BILL SETTINGS</h2>
      <p className="muted">
        Changes apply to new bills after activation. Issued bills keep their original details.
      </p>
      {selected && (
        <label>
          Settings version
          <select
            disabled={busy}
            value={selected.id}
            onChange={(e) => {
              if (dirty && !window.confirm('Discard unsaved changes to these settings?')) return;
              setSource(e.target.value);
              setDirty(false);
            }}
          >
            {items.map((item) => (
              <option key={item.id} value={item.id}>
                {item.active ? 'Active' : 'Saved'} · {item.legalName} · {item.invoicePrefix} ·{' '}
                {item.defaultTaxBps / 100}% · {dateTime(item.createdAt)}
              </option>
            ))}
          </select>
        </label>
      )}
      <form key={selected?.id} onSubmit={save} onChange={() => setDirty(true)}>
        <fieldset disabled={busy}>
          <legend>Business and tax</legend>
          <div className="billing-field-grid">
            <label>
              Legal business name
              <input
                name="legalName"
                required
                minLength={2}
                maxLength={200}
                defaultValue={selected?.legalName}
              />
            </label>
            <label>
              GSTIN (optional)
              <input
                name="gstin"
                pattern="[0-9A-Za-z]{15}"
                maxLength={15}
                defaultValue={selected?.gstin ?? ''}
              />
            </label>
            <label>
              Invoice prefix
              <input
                name="prefix"
                pattern="[A-Za-z0-9\-]{2,12}"
                required
                defaultValue={selected?.invoicePrefix ?? 'TK'}
              />
            </label>
            <label>
              Tax rate (%)
              <input
                name="taxPercent"
                type="number"
                min="0"
                max="100"
                step="0.01"
                defaultValue={(selected?.defaultTaxBps ?? 0) / 100}
                required
              />
            </label>
          </div>
          <p className="muted">Use accountant-approved rates. Tax appears only when charged.</p>
        </fieldset>
        <fieldset disabled={busy}>
          <legend>Header and footer</legend>
          <div className="billing-field-grid">
            {(Object.keys(billText) as (keyof typeof billText)[]).map((key) => (
              <label key={key}>
                {billText[key][0]}
                <textarea
                  rows={key === 'terms' ? 4 : 2}
                  name={key}
                  maxLength={billText[key][1]}
                  defaultValue={options[key]}
                />
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset disabled={busy}>
          <legend>Show on bills</legend>
          <div className="billing-field-grid">
            {(Object.keys(billSwitches) as (keyof typeof billSwitches)[]).map((key) => (
              <label key={key} className="check-row">
                <input name={key} type="checkbox" defaultChecked={options[key]} />
                {billSwitches[key]}
              </label>
            ))}
          </div>
        </fieldset>
        <div className="cr-actions">
          <button type="submit" className="btn" value="preview" disabled={busy}>
            Preview settings
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={busy || (!dirty && !!selected)}
          >
            <Save size={16} /> Save settings draft
          </button>
          {selected && !selected.active && (
            <button
              className="btn"
              type="button"
              disabled={busy || dirty}
              onClick={() => void activate()}
            >
              Activate for new bills
            </button>
          )}
        </div>
      </form>
      {sample && (
        <Modal title="Bill settings preview" onClose={() => setSample(null)} className="wide-modal">
          <p className="muted">
            {sample.items.length
              ? 'Using the items on your current bill.'
              : 'Add items in New bill first to preview actual prices and tax.'}{' '}
            This preview creates no invoice.
          </p>
          <div className="desk-bill-preview">
            <InvoiceDocument invoice={sample} />
          </div>
        </Modal>
      )}
    </section>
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
