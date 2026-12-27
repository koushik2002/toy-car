import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  ClipboardPaste,
  Download,
  PackagePlus,
  Plus,
  ScanBarcode,
  Search,
  Trash2,
} from 'lucide-react';
import { dateTime, money, mutate, request, send } from '../api';
import { Badge, Empty, ErrorPanel, Modal, PageLoading, useUI } from '../ui';
import { useResource } from '../useResource';
import type { AdminProduct } from './Products';
import { PageHeading, rupeesToPaise, useRole } from './shared';

type Supplier = { id: string; name: string; gstin: string; phone: string; email: string };
type ReceiptSummary = {
  id: string;
  receiptNumber: string;
  supplierName: string;
  supplierInvoiceNo: string;
  supplierInvoiceDate: string | null;
  status: 'draft' | 'posted' | 'reversed';
  replacesNumber: string | null;
  replacedByNumber: string | null;
  units: number;
  totalCostPaise: number;
  createdAt: string;
  postedAt: string | null;
  reverseReason: string;
  version: number;
};
type ReceiptLine = {
  productId: string;
  code: string;
  sku: string;
  name: string;
  serialTracking: boolean;
  quantity: number;
  unitCostPaise: number;
};
type Receipt = ReceiptSummary & { supplierId: string; note: string; lines: ReceiptLine[] };
type EditLine = {
  key: string;
  productId: string;
  code: string;
  name: string;
  quantity: string;
  cost: string;
};

const statusWords = { draft: 'Draft', posted: 'In stock', reversed: 'Reversed' } as const;
const statusBadge = { draft: 'pending', posted: 'live', reversed: 'draft' } as const;
let lineCounter = 0;
const lineKey = () => `line-${++lineCounter}`;

export function PurchasesPage() {
  const [status, setStatus] = useState('');
  const [q, setQ] = useState('');
  const [search, setSearch] = useState('');
  useEffect(() => {
    const id = setTimeout(() => setSearch(q.trim()), 300);
    return () => clearTimeout(id);
  }, [q]);
  const query = new URLSearchParams();
  if (status) query.set('status', status);
  if (search) query.set('q', search);
  const list = useResource<{ items: ReceiptSummary[] }>(`/admin/purchases?${query}`);

  async function exportList() {
    const { default: writeXlsxFile } = await import('write-excel-file/browser');
    const header = [
      'Receipt',
      'Supplier',
      'Supplier invoice',
      'Invoice date',
      'Status',
      'Items',
      'Cost ₹',
      'Created',
    ].map((value) => ({ value, fontWeight: 'bold' as const }));
    await writeXlsxFile(
      [
        header,
        ...(list.data?.items ?? []).map((row) =>
          [
            row.receiptNumber,
            row.supplierName,
            row.supplierInvoiceNo,
            row.supplierInvoiceDate ?? '',
            statusWords[row.status],
            row.units,
            row.totalCostPaise / 100,
            new Date(row.createdAt).toLocaleDateString('en-IN'),
          ].map((value) => ({ value })),
        ),
      ],
      { stickyRowsCount: 1 },
    ).toFile(`tiny-kars-purchases-${new Date().toISOString().slice(0, 10)}.xlsx`);
  }

  return (
    <>
      <PageHeading title="PURCHASES.">
        <Link className="btn btn-primary btn-small" to="/admin/purchases/new">
          <Plus size={15} /> New purchase
        </Link>
      </PageHeading>
      <p className="muted">
        Record what you buy from suppliers. Saving a purchase to stock adds the items to the store
        and updates each model&rsquo;s average cost. Costs are only visible to admins.
      </p>
      <div className="admin-toolbar">
        <div className="search-input">
          <Search size={17} />
          <input
            aria-label="Search purchases"
            placeholder="Receipt, supplier or supplier invoice"
            value={q}
            onChange={(event) => setQ(event.target.value)}
          />
        </div>
        <select
          aria-label="Filter purchases"
          value={status}
          onChange={(event) => setStatus(event.target.value)}
        >
          <option value="">All purchases</option>
          <option value="draft">Drafts</option>
          <option value="posted">In stock</option>
          <option value="reversed">Reversed</option>
        </select>
        <button
          className="btn btn-small"
          onClick={() => void exportList()}
          disabled={!list.data?.items.length}
        >
          <Download size={15} /> Export Excel
        </button>
      </div>
      {list.error ? (
        <ErrorPanel error={list.error} retry={list.reload} />
      ) : !list.data ? (
        <PageLoading label="Loading purchases…" />
      ) : list.data.items.length ? (
        <div className="panel table-panel">
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Receipt</th>
                  <th>Supplier</th>
                  <th>Supplier invoice</th>
                  <th>Status</th>
                  <th>Items</th>
                  <th>Cost</th>
                  <th>Created</th>
                </tr>
              </thead>
              <tbody>
                {list.data.items.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <Link to={`/admin/purchases/${row.id}`}>
                        <b>{row.receiptNumber}</b>
                      </Link>
                      {row.replacesNumber && <small>Replaces {row.replacesNumber}</small>}
                    </td>
                    <td>{row.supplierName}</td>
                    <td>
                      {row.supplierInvoiceNo || '—'}
                      {row.supplierInvoiceDate && <small>{row.supplierInvoiceDate}</small>}
                    </td>
                    <td>
                      <Badge status={statusBadge[row.status]} label={statusWords[row.status]} />
                    </td>
                    <td>{row.units}</td>
                    <td>{money(row.totalCostPaise)}</td>
                    <td>{dateTime(row.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <Empty title="No purchases yet" detail="Record a supplier delivery to add its stock." />
      )}
    </>
  );
}

export function PurchaseEditorPage() {
  const { id = 'new' } = useParams();
  const isNew = id === 'new';
  const navigate = useNavigate();
  const ui = useUI();
  const { csrfToken } = useRole();
  const suppliers = useResource<{ items: Supplier[] }>('/admin/suppliers');
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [loadError, setLoadError] = useState<Error | null>(null);
  const [supplierId, setSupplierId] = useState('');
  const [invoiceNo, setInvoiceNo] = useState('');
  const [invoiceDate, setInvoiceDate] = useState('');
  const [note, setNote] = useState('');
  const [lines, setLines] = useState<EditLine[]>([]);
  const [scan, setScan] = useState('');
  const [q, setQ] = useState('');
  const [results, setResults] = useState<AdminProduct[]>([]);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<'supplier' | 'paste' | 'post' | 'edit' | 'reverse' | null>(
    null,
  );

  useEffect(() => {
    if (isNew) return;
    void request<{ receipt: Receipt }>(`/admin/purchases/${id}`).then(
      ({ receipt: loaded }) => {
        setReceipt(loaded);
        setSupplierId(loaded.supplierId);
        setInvoiceNo(loaded.supplierInvoiceNo);
        setInvoiceDate(loaded.supplierInvoiceDate ?? '');
        setNote(loaded.note);
        setLines(
          loaded.lines.map((line) => ({
            key: lineKey(),
            productId: line.productId,
            code: line.code,
            name: line.name,
            quantity: String(line.quantity),
            cost: (line.unitCostPaise / 100).toFixed(2),
          })),
        );
      },
      (reason: Error) => setLoadError(reason),
    );
  }, [id, isNew]);
  useEffect(() => {
    const term = q.trim();
    if (!term) return setResults([]);
    const timer = setTimeout(() => {
      void request<{ items: AdminProduct[] }>(
        `/admin/products?limit=8&q=${encodeURIComponent(term)}`,
      ).then(
        (result) => setResults(result.items),
        () => setResults([]),
      );
    }, 250);
    return () => clearTimeout(timer);
  }, [q]);

  const editable = isNew || receipt?.status === 'draft';
  const total = useMemo(
    () =>
      lines.reduce((sum, line) => sum + rupeesToPaise(line.cost) * (Number(line.quantity) || 0), 0),
    [lines],
  );
  const units = lines.reduce((sum, line) => sum + (Number(line.quantity) || 0), 0);

  function addLine(
    product: { id: string; code: string; name: string },
    quantity = 1,
    cost?: number,
  ) {
    setLines((current) => {
      const existing = current.find((line) => line.productId === product.id);
      if (existing)
        return current.map((line) =>
          line.key === existing.key
            ? {
                ...line,
                quantity: String((Number(line.quantity) || 0) + quantity),
                ...(cost !== undefined ? { cost: (cost / 100).toFixed(2) } : {}),
              }
            : line,
        );
      return [
        ...current,
        {
          key: lineKey(),
          productId: product.id,
          code: product.code,
          name: product.name,
          quantity: String(quantity),
          cost: cost !== undefined ? (cost / 100).toFixed(2) : '',
        },
      ];
    });
  }
  const resolve = (code: string) =>
    request<
      { found: false } | { found: true; product: { id: string; code: string; name: string } }
    >(`/codes/${encodeURIComponent(code)}`);
  async function scanned() {
    const code = scan.trim();
    if (!code) return;
    setScan('');
    try {
      const found = await resolve(code);
      if (!found.found) return setMessage({ ok: false, text: `No model has the code “${code}”.` });
      addLine(found.product);
      setMessage({ ok: true, text: `${found.product.name} added.` });
    } catch {
      setMessage({ ok: false, text: `“${code}” was not checked: connection problem.` });
    }
  }
  /** Rows pasted from Excel: code, quantity, unit cost in ₹ (tab or comma separated). */
  async function pasteRows(text: string) {
    const rows = text
      .split(/\r?\n/)
      .map((line) => line.split(/\t|,/).map((cell) => cell.trim()))
      .filter((cells) => cells[0]);
    let added = 0;
    const problems: string[] = [];
    for (const [code, quantity, cost] of rows) {
      if (/^(code|sku|item)$/i.test(code)) continue;
      try {
        const found = await resolve(code);
        const qty = Number(quantity || 1);
        if (!found.found) problems.push(`${code}: not found`);
        else if (!Number.isInteger(qty) || qty < 1)
          problems.push(`${code}: quantity “${quantity}”`);
        else {
          addLine(found.product, qty, cost ? rupeesToPaise(cost) : undefined);
          added += 1;
        }
      } catch {
        problems.push(`${code}: connection problem`);
      }
    }
    setDialog(null);
    setMessage({
      ok: !problems.length,
      text: `${added} row${added === 1 ? '' : 's'} added.${problems.length ? ` Not added: ${problems.slice(0, 5).join('; ')}${problems.length > 5 ? '…' : ''}` : ''}`,
    });
  }

  function payload() {
    return {
      supplierId,
      supplierInvoiceNo: invoiceNo.trim(),
      supplierInvoiceDate: invoiceDate || null,
      note: note.trim(),
      lines: lines.map((line) => ({
        productId: line.productId,
        quantity: Number(line.quantity),
        unitCostPaise: rupeesToPaise(line.cost),
      })),
      ...(receipt ? { version: receipt.version } : {}),
    };
  }
  function check() {
    if (!supplierId) return 'Choose the supplier.';
    if (!lines.length) return 'Add at least one model.';
    const bad = lines.find(
      (line) =>
        !Number.isInteger(Number(line.quantity)) || Number(line.quantity) < 1 || line.cost === '',
    );
    return bad ? `Give ${bad.name} a whole quantity and a unit cost.` : '';
  }
  async function save(thenPost = false) {
    const problem = check();
    if (problem) return setMessage({ ok: false, text: problem });
    setBusy(true);
    try {
      let saved: Receipt;
      if (isNew)
        saved = (await mutate<{ receipt: Receipt }>('/admin/purchases', payload(), csrfToken))
          .receipt;
      else
        saved = (
          await send<{ receipt: Receipt }>('PUT', `/admin/purchases/${id}`, payload(), csrfToken)
        ).receipt;
      if (thenPost)
        saved = (
          await mutate<{ receipt: Receipt }>(
            `/admin/purchases/${saved.id}/post`,
            { version: saved.version },
            csrfToken,
          )
        ).receipt;
      ui.toast(
        thenPost
          ? `${saved.receiptNumber} saved. Stock added to the store.`
          : `${saved.receiptNumber} saved as a draft.`,
      );
      setReceipt(saved);
      setDialog(null);
      if (isNew) navigate(`/admin/purchases/${saved.id}`, { replace: true });
    } catch (reason) {
      setMessage({ ok: false, text: (reason as Error).message });
    } finally {
      setBusy(false);
    }
  }
  async function withReason(action: 'edit' | 'reverse', reason: string) {
    setBusy(true);
    try {
      const result = await mutate<{ receipt: Receipt }>(
        `/admin/purchases/${id}/${action}`,
        { reason },
        csrfToken,
      );
      setDialog(null);
      if (action === 'edit') {
        ui.toast(
          `Stock from ${receipt?.receiptNumber} taken back out. Edit the copy and save it to stock.`,
        );
        navigate(`/admin/purchases/${result.receipt.id}`);
      } else {
        ui.toast(`${receipt?.receiptNumber} reversed. Its stock was taken back out.`);
        setReceipt(result.receipt);
      }
    } catch (reason) {
      setMessage({ ok: false, text: (reason as Error).message });
    } finally {
      setBusy(false);
    }
  }
  async function remove() {
    if (
      await ui.run(
        () => send('DELETE', `/admin/purchases/${id}`, undefined, csrfToken),
        'Draft deleted.',
      )
    )
      navigate('/admin/purchases');
  }

  if (loadError) return <ErrorPanel error={loadError} retry={() => window.location.reload()} />;
  if (!isNew && !receipt) return <PageLoading label="Opening the purchase…" />;

  return (
    <>
      <Link className="back-link" to="/admin/purchases">
        <ArrowLeft size={15} /> All purchases
      </Link>
      <PageHeading title={isNew ? 'NEW PURCHASE.' : receipt!.receiptNumber}>
        {receipt && (
          <Badge status={statusBadge[receipt.status]} label={statusWords[receipt.status]} />
        )}
      </PageHeading>
      {receipt?.replacesNumber && <p className="muted">Replaces {receipt.replacesNumber}.</p>}
      {receipt?.status === 'reversed' && (
        <p className="muted">
          Reversed{receipt.reverseReason ? `: ${receipt.reverseReason}` : ''}.
          {receipt.replacedByNumber ? ` Replaced by ${receipt.replacedByNumber}.` : ''}
        </p>
      )}
      <div className="panel">
        <div className="billing-field-grid">
          <label>
            Supplier
            <span className="purchase-supplier">
              <select
                value={supplierId}
                disabled={!editable}
                onChange={(event) => setSupplierId(event.target.value)}
                required
              >
                <option value="">Choose a supplier…</option>
                {suppliers.data?.items.map((supplier) => (
                  <option key={supplier.id} value={supplier.id}>
                    {supplier.name}
                  </option>
                ))}
              </select>
              {editable && (
                <button
                  type="button"
                  className="btn btn-small"
                  onClick={() => setDialog('supplier')}
                >
                  <Plus size={14} /> New
                </button>
              )}
            </span>
          </label>
          <label>
            Supplier invoice number
            <input
              value={invoiceNo}
              maxLength={60}
              disabled={!editable}
              onChange={(e) => setInvoiceNo(e.target.value)}
            />
          </label>
          <label>
            Supplier invoice date
            <input
              type="date"
              value={invoiceDate}
              disabled={!editable}
              onChange={(e) => setInvoiceDate(e.target.value)}
            />
          </label>
          <label>
            Note
            <input
              value={note}
              maxLength={500}
              disabled={!editable}
              onChange={(e) => setNote(e.target.value)}
            />
          </label>
        </div>
      </div>
      <div className="panel">
        <h2>ITEMS</h2>
        {editable && (
          <div className="purchase-add">
            <span className="search-input">
              <ScanBarcode size={17} />
              <input
                aria-label="Scan a model to add"
                placeholder="Scan a label"
                value={scan}
                onChange={(event) => setScan(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    void scanned();
                  }
                }}
              />
            </span>
            <span className="search-input">
              <Search size={17} />
              <input
                aria-label="Search a model to add"
                placeholder="Or search name or code"
                value={q}
                onChange={(event) => setQ(event.target.value)}
              />
            </span>
            <button type="button" className="btn btn-small" onClick={() => setDialog('paste')}>
              <ClipboardPaste size={15} /> Paste from Excel
            </button>
          </div>
        )}
        {editable && q.trim() && results.length > 0 && (
          <div className="cr-list">
            {results.map((product) => (
              <div className="cr-list-row" key={product.id}>
                <span>
                  <b>{product.name}</b>
                  <small>{product.code ?? product.sku}</small>
                </span>
                <button
                  className="btn btn-small"
                  onClick={() => {
                    addLine({
                      id: product.id,
                      code: product.code ?? product.sku,
                      name: product.name,
                    });
                    setQ('');
                  }}
                >
                  <Plus size={14} /> Add
                </button>
              </div>
            ))}
          </div>
        )}
        {message && (
          <p
            className={`pos-feedback ${message.ok ? 'ok' : 'bad'}`}
            role={message.ok ? 'status' : 'alert'}
          >
            {message.text}
          </p>
        )}
        {lines.length ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Code</th>
                  <th>Model</th>
                  <th>Quantity</th>
                  <th>Unit cost ₹</th>
                  <th>Line cost</th>
                  {editable && (
                    <th>
                      <span className="sr-only">Remove</span>
                    </th>
                  )}
                </tr>
              </thead>
              <tbody>
                {lines.map((line) => (
                  <tr key={line.key}>
                    <td>{line.code}</td>
                    <td>{line.name}</td>
                    <td>
                      <input
                        className="purchase-number"
                        type="number"
                        min={1}
                        aria-label={`Quantity of ${line.name}`}
                        value={line.quantity}
                        disabled={!editable}
                        onChange={(event) =>
                          setLines((current) =>
                            current.map((item) =>
                              item.key === line.key
                                ? { ...item, quantity: event.target.value }
                                : item,
                            ),
                          )
                        }
                      />
                    </td>
                    <td>
                      <input
                        className="purchase-number"
                        type="number"
                        min={0}
                        step="0.01"
                        aria-label={`Unit cost of ${line.name}`}
                        value={line.cost}
                        disabled={!editable}
                        onChange={(event) =>
                          setLines((current) =>
                            current.map((item) =>
                              item.key === line.key ? { ...item, cost: event.target.value } : item,
                            ),
                          )
                        }
                      />
                    </td>
                    <td>{money(rupeesToPaise(line.cost) * (Number(line.quantity) || 0))}</td>
                    {editable && (
                      <td>
                        <button
                          type="button"
                          className="icon-btn"
                          aria-label={`Remove ${line.name}`}
                          onClick={() =>
                            setLines((current) => current.filter((item) => item.key !== line.key))
                          }
                        >
                          <Trash2 size={15} />
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td colSpan={2}>
                    <b>Total</b>
                  </td>
                  <td>
                    <b>{units}</b>
                  </td>
                  <td />
                  <td>
                    <b>{money(total)}</b>
                  </td>
                  {editable && <td />}
                </tr>
              </tfoot>
            </table>
          </div>
        ) : (
          <Empty title="No items yet" detail="Scan, search, or paste rows from Excel." />
        )}
      </div>
      <div className="cr-editor-actions purchase-actions">
        {editable ? (
          <>
            {!isNew && (
              <button type="button" className="btn" onClick={() => void remove()} disabled={busy}>
                <Trash2 size={15} /> Delete draft
              </button>
            )}
            <button type="button" className="btn" onClick={() => void save(false)} disabled={busy}>
              Save draft
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => {
                const problem = check();
                if (problem) setMessage({ ok: false, text: problem });
                else setDialog('post');
              }}
            >
              <PackagePlus size={15} /> Save to stock
            </button>
          </>
        ) : receipt?.status === 'posted' ? (
          <>
            <button
              type="button"
              className="btn"
              onClick={() => setDialog('reverse')}
              disabled={busy}
            >
              Reverse
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setDialog('edit')}
              disabled={busy}
            >
              Edit
            </button>
          </>
        ) : null}
      </div>
      {dialog === 'post' && (
        <Modal title="Add this purchase to stock?" onClose={() => setDialog(null)}>
          <p>
            {units} item{units === 1 ? '' : 's'} go into the store and on sale online. Average costs
            are updated. After this, changes are made by reversing or editing the purchase.
          </p>
          <div className="cr-editor-actions">
            <button type="button" className="btn" onClick={() => setDialog(null)}>
              Not yet
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => void save(true)}
            >
              Add {units} to stock
            </button>
          </div>
        </Modal>
      )}
      {(dialog === 'edit' || dialog === 'reverse') && (
        <ReasonModal
          title={
            dialog === 'edit'
              ? `Edit ${receipt?.receiptNumber}`
              : `Reverse ${receipt?.receiptNumber}`
          }
          detail={
            dialog === 'edit'
              ? 'Its stock is taken back out and an editable copy opens. Save the copy to stock when it is right.'
              : 'Its stock is taken back out of the store. This is refused if those items were already sold.'
          }
          action={dialog === 'edit' ? 'Take stock out and edit' : 'Reverse purchase'}
          busy={busy}
          onClose={() => setDialog(null)}
          onSubmit={(reason) => void withReason(dialog, reason)}
        />
      )}
      {dialog === 'supplier' && (
        <SupplierModal
          onClose={() => setDialog(null)}
          onSaved={(supplier) => {
            suppliers.reload();
            setSupplierId(supplier.id);
            setDialog(null);
          }}
        />
      )}
      {dialog === 'paste' && (
        <PasteModal onClose={() => setDialog(null)} onPaste={(text) => void pasteRows(text)} />
      )}
    </>
  );
}

function ReasonModal({
  title,
  detail,
  action,
  busy,
  onClose,
  onSubmit,
}: {
  title: string;
  detail: string;
  action: string;
  busy: boolean;
  onClose: () => void;
  onSubmit: (reason: string) => void;
}) {
  return (
    <Modal title={title} onClose={onClose}>
      <form
        onSubmit={(event: FormEvent<HTMLFormElement>) => {
          event.preventDefault();
          onSubmit(String(new FormData(event.currentTarget).get('reason') || '').trim());
        }}
      >
        <p className="muted">{detail}</p>
        <label>
          Reason
          <input name="reason" required minLength={3} maxLength={500} />
        </label>
        <div className="cr-editor-actions">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary" disabled={busy}>
            {action}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function SupplierModal({
  onClose,
  onSaved,
}: {
  onClose: () => void;
  onSaved: (supplier: Supplier) => void;
}) {
  const ui = useUI();
  const { csrfToken } = useRole();
  return (
    <Modal title="New supplier" onClose={onClose}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          void ui.run(async () => {
            const result = await mutate<{ supplier: Supplier }>(
              '/admin/suppliers',
              {
                name: String(data.get('name') || '').trim(),
                gstin: String(data.get('gstin') || '').trim(),
                phone: String(data.get('phone') || '').trim(),
              },
              csrfToken,
            );
            onSaved(result.supplier);
          }, 'Supplier added.');
        }}
      >
        <label>
          Supplier name
          <input name="name" required minLength={2} maxLength={120} />
        </label>
        <label>
          GSTIN (optional)
          <input name="gstin" maxLength={15} />
        </label>
        <label>
          Phone (optional)
          <input name="phone" maxLength={30} />
        </label>
        <div className="cr-editor-actions">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary">Add supplier</button>
        </div>
      </form>
    </Modal>
  );
}

function PasteModal({
  onClose,
  onPaste,
}: {
  onClose: () => void;
  onPaste: (text: string) => void;
}) {
  const [text, setText] = useState('');
  return (
    <Modal title="Paste items from Excel" onClose={onClose}>
      <p className="muted">
        Copy three columns from your sheet: <b>code</b> (or SKU), <b>quantity</b>,{' '}
        <b>unit cost ₹</b>. A header row is skipped.
      </p>
      <label>
        Rows
        <textarea
          rows={8}
          value={text}
          placeholder={'1000061\t12\t650\n1000033\t6\t1200'}
          onChange={(event) => setText(event.target.value)}
        />
      </label>
      <div className="cr-editor-actions">
        <button type="button" className="btn" onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={!text.trim()}
          onClick={() => onPaste(text)}
        >
          Add rows
        </button>
      </div>
    </Modal>
  );
}
