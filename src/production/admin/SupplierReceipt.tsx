import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import pdfWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { mutate, request } from '../api';
import { Modal } from '../ui';
import { rupeesToPaise, useRole } from './shared';

type DraftLine = {
  id: string;
  mode: 'existing' | 'new';
  sku: string;
  name: string;
  brand: string;
  series: string;
  quantity: string;
  price: string;
  cost: string;
  stockType: 'Regular' | 'Custom';
  stockSource: 'Vendor' | 'Other' | 'Unknown';
};

const newLine = (): DraftLine => ({
  id: crypto.randomUUID(),
  mode: 'existing',
  sku: '',
  name: '',
  brand: '',
  series: '',
  quantity: '',
  price: '',
  cost: '',
  stockType: 'Regular',
  stockSource: 'Vendor',
});

async function readInvoice(bytes: ArrayBuffer) {
  const pdfjs = await import('pdfjs-dist');
  pdfjs.GlobalWorkerOptions.workerSrc = pdfWorker;
  const task = pdfjs.getDocument({ data: bytes });
  try {
    const document = await task.promise;
    if (document.numPages > 30) throw new Error('Choose an invoice with up to 30 pages.');
    const rows: string[] = [];
    for (let page = 1; page <= document.numPages; page += 1) {
      const content = await (await document.getPage(page)).getTextContent();
      const byRow = new Map<number, { x: number; text: string }[]>();
      for (const item of content.items) {
        if (!('str' in item) || !item.str.trim()) continue;
        const position = Math.round(item.transform[5] / 3) * 3;
        const row = byRow.get(position) || [];
        row.push({ x: item.transform[4], text: item.str.trim() });
        byRow.set(position, row);
      }
      rows.push(
        ...[...byRow]
          .sort(([a], [b]) => b - a)
          .map(([, row]) =>
            row
              .sort((a, b) => a.x - b.x)
              .map((cell) => cell.text)
              .join('  '),
          ),
      );
    }
    return rows;
  } finally {
    await task.destroy();
  }
}

function ExistingProductField({
  sku,
  index,
  update,
}: {
  sku: string;
  index: number;
  update: (sku: string) => void;
}) {
  const [matches, setMatches] = useState<{ sku: string; name: string }[]>([]);
  const [label, setLabel] = useState('');
  useEffect(() => {
    if (sku.trim().length < 2) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void request<{ items: { sku: string; name: string }[] }>(
        `/admin/products?limit=6&q=${encodeURIComponent(sku.trim())}`,
        { signal: controller.signal },
      ).then(
        (r) => {
          if (!controller.signal.aborted) setMatches(r.items);
        },
        () => {},
      );
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [sku]);
  const exact = matches.find((item) => item.sku.toUpperCase() === sku.trim().toUpperCase());
  return (
    <div className="receipt-product-lookup">
      <label>
        Tiny Kars SKU {index + 1}
        <input
          required
          minLength={3}
          maxLength={80}
          value={sku}
          placeholder="Search name or SKU"
          onChange={(e) => {
            setLabel('');
            setMatches([]);
            update(e.target.value);
          }}
        />
      </label>
      {exact || label ? (
        <small>{exact?.name ?? label}</small>
      ) : (
        sku.trim().length >= 2 &&
        matches.length > 0 && (
          <div className="receipt-product-options">
            {matches.map((item) => (
              <button
                key={item.sku}
                type="button"
                className="btn btn-small"
                onClick={() => {
                  setLabel(item.name);
                  update(item.sku);
                }}
              >
                {item.name} · {item.sku}
              </button>
            ))}
          </div>
        )
      )}
    </div>
  );
}

export function SupplierReceipt({
  onClose,
  onDone,
  returnLabel = 'Back to products',
}: {
  onClose: () => void;
  onDone: () => void;
  returnLabel?: string;
}) {
  const { csrfToken } = useRole();
  const [source, setSource] = useState<{ hash: string; rows: string[] }>();
  const [lines, setLines] = useState<DraftLine[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [result, setResult] = useState<{
    alreadyReceived: boolean;
    units?: number;
    recordOnly?: boolean;
    receiptId?: string;
  }>();
  const [reviewed, setReviewed] = useState(false);
  const [recordOnly, setRecordOnly] = useState(false);

  async function select(file: File) {
    setSource(undefined);
    setResult(undefined);
    setReviewed(false);
    setMessage('');
    if (file.size > 10 * 1024 * 1024) {
      setMessage('Choose a PDF under 10 MB.');
      return;
    }
    setBusy(true);
    try {
      const bytes = await file.arrayBuffer();
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      const hash = Array.from(new Uint8Array(digest), (byte) =>
        byte.toString(16).padStart(2, '0'),
      ).join('');
      const rows = await readInvoice(bytes);
      let quantityLast = false;
      const suggestions = rows
        .flatMap((row) => {
          if (/^\s*(?:sku|(?:item|model)\s+code)\s{2,}.+?\s{2,}(?:qty|quantity)\s*$/i.test(row)) {
            quantityLast = true;
            return [];
          }
          const match = row.match(
            quantityLast
              ? /^([\w.-]{3,80})\s{2,}([^\d].+?)\s{2,}(\d{1,4})$/i
              : /^([\w.-]{3,80})\s+(.+?)\s+(?:qty|quantity)\s*:?\s*(\d{1,4})$/i,
          );
          if (!match || /^(?:total|subtotal|invoice|amount)$/i.test(match[1])) return [];
          return [
            { ...newLine(), sku: match[1].toUpperCase(), name: match[2], quantity: match[3] },
          ];
        })
        .slice(0, 50);
      setSource({ hash, rows });
      setLines(suggestions.length ? suggestions : [newLine()]);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not read this PDF.');
    } finally {
      setBusy(false);
    }
  }

  function update(id: string, changes: Partial<DraftLine>) {
    setLines((current) => current.map((line) => (line.id === id ? { ...line, ...changes } : line)));
    setReviewed(false);
  }

  async function receive(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!source || !reviewed || busy) return;
    const fields = new FormData(event.currentTarget);
    setBusy(true);
    setMessage('');
    try {
      const items = lines.map((line) => ({
        quantity: Number(line.quantity),
        stockType: line.stockType,
        stockSource: line.stockSource,
        ...(line.cost !== '' ? { purchasePricePaise: rupeesToPaise(line.cost) } : {}),
        ...(line.mode === 'existing'
          ? { sku: line.sku.trim().toUpperCase() }
          : {
              name: line.name.trim(),
              brand: line.brand.trim(),
              series: line.series.trim(),
              pricePaise: rupeesToPaise(line.price),
            }),
      }));
      setResult(
        await mutate(
          '/admin/supplier-receipts',
          {
            ...(source.hash ? { fileHash: source.hash } : {}),
            purchaseDate: String(fields.get('purchaseDate')),
            recordOnly,
            items,
            supplier: String(fields.get('supplier') || '').trim(),
            invoiceReference: String(fields.get('invoiceReference') || '').trim(),
          },
          csrfToken,
        ),
      );
      onDone();
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title="Add purchase" onClose={onClose} className="wide-modal">
      {result ? (
        <>
          <p role="status">
            {result.alreadyReceived
              ? 'This supplier invoice has already been received.'
              : result.recordOnly
                ? 'Purchase recorded in history.'
                : `${result.units} cars received. Their unique labels are ready to print.`}
          </p>
          <div className="cr-editor-actions">
            {result.receiptId && !result.recordOnly && !result.alreadyReceived && (
              <Link
                className="btn btn-primary"
                to={`/admin/labels?receipt=${result.receiptId}`}
                onClick={onClose}
              >
                Print labels for this purchase
              </Link>
            )}
            <button type="button" className="btn" onClick={onClose}>
              {returnLabel}
            </button>
          </div>
        </>
      ) : (
        <>
          <p>
            Choose how to enter this vendor purchase. Review the quantities before receiving stock.
          </p>
          <button
            className="btn"
            type="button"
            disabled={busy}
            onClick={() => {
              setSource({ hash: '', rows: [] });
              setLines([newLine()]);
              setReviewed(false);
            }}
          >
            Enter purchase manually
          </button>
          <label>
            Supplier invoice PDF
            <input
              type="file"
              accept=".pdf,application/pdf"
              disabled={busy}
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) void select(file);
              }}
            />
          </label>
          {busy && !source && <p role="status">Reading the PDF…</p>}
          {message && (
            <p className="form-error" role="alert">
              {message}
            </p>
          )}
          {source && (
            <form onSubmit={receive}>
              <label>
                Purchase date
                <input
                  type="date"
                  name="purchaseDate"
                  required
                  defaultValue={new Date().toLocaleDateString('sv-SE', {
                    timeZone: 'Asia/Kolkata',
                  })}
                />
              </label>
              <label>
                Purchase action
                <select
                  value={recordOnly ? 'record' : 'receive'}
                  onChange={(e) => {
                    setRecordOnly(e.target.value === 'record');
                    setReviewed(false);
                  }}
                >
                  <option value="receive">Receive stock and create barcodes</option>
                  <option value="record">Record purchase only</option>
                </select>
              </label>
              <div className="billing-field-grid">
                <label>
                  Supplier name
                  <input name="supplier" required minLength={2} maxLength={160} />
                </label>
                <label>
                  Supplier invoice number
                  <input name="invoiceReference" required maxLength={120} />
                </label>
              </div>
              <p>
                Match each line to a Tiny Kars SKU or create a new model. Enter the number of cars
                in this delivery.
              </p>
              {source.rows.length ? (
                <details className="event-manual">
                  <summary>Read the text from the PDF</summary>
                  <pre className="supplier-pdf-text">{source.rows.join('\n')}</pre>
                </details>
              ) : source.hash ? (
                <p>
                  No selectable text was found. Read the PDF separately and enter the lines below.
                </p>
              ) : null}
              <fieldset className="event-entry-fields" disabled={busy}>
                {lines.map((line, index) => (
                  <div className="event-return-item" key={line.id}>
                    <div className="billing-field-grid">
                      <label>
                        Model type {index + 1}
                        <select
                          value={line.mode}
                          onChange={(event) =>
                            update(line.id, {
                              mode: event.target.value === 'new' ? 'new' : 'existing',
                            })
                          }
                        >
                          <option value="existing">Existing model</option>
                          <option value="new">New model</option>
                        </select>
                      </label>
                      <label>
                        Quantity received {index + 1}
                        <input
                          type="number"
                          min="1"
                          max="1000"
                          step="1"
                          required
                          value={line.quantity}
                          onChange={(event) => update(line.id, { quantity: event.target.value })}
                        />
                      </label>
                      <label>
                        Purchase price per car (₹) {index + 1}
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          value={line.cost}
                          placeholder="Unknown"
                          onChange={(e) => update(line.id, { cost: e.target.value })}
                        />
                      </label>
                      <label>
                        Stock type
                        <select
                          value={line.stockType}
                          onChange={(e) =>
                            update(line.id, { stockType: e.target.value as DraftLine['stockType'] })
                          }
                        >
                          <option>Regular</option>
                          <option>Custom</option>
                        </select>
                      </label>
                      {line.stockType === 'Custom' && (
                        <label>
                          Source
                          <select
                            value={line.stockSource}
                            onChange={(e) =>
                              update(line.id, {
                                stockSource: e.target.value as DraftLine['stockSource'],
                              })
                            }
                          >
                            <option>Vendor</option>
                            <option>Other</option>
                            <option>Unknown</option>
                          </select>
                        </label>
                      )}
                      {line.mode === 'existing' ? (
                        <ExistingProductField
                          sku={line.sku}
                          index={index}
                          update={(sku) => update(line.id, { sku })}
                        />
                      ) : (
                        <>
                          <label>
                            Model name {index + 1}
                            <input
                              required
                              minLength={2}
                              maxLength={200}
                              value={line.name}
                              onChange={(event) => update(line.id, { name: event.target.value })}
                            />
                          </label>
                          <label>
                            Brand {index + 1}
                            <input
                              required
                              minLength={2}
                              maxLength={100}
                              value={line.brand}
                              onChange={(event) => update(line.id, { brand: event.target.value })}
                            />
                          </label>
                          <label>
                            Series {index + 1}
                            <input
                              required
                              minLength={2}
                              maxLength={100}
                              value={line.series}
                              onChange={(event) => update(line.id, { series: event.target.value })}
                            />
                          </label>
                          <label>
                            Selling price (₹) {index + 1}
                            <input
                              type="number"
                              required
                              min="0.01"
                              max="100000"
                              step="0.01"
                              value={line.price}
                              onChange={(event) => update(line.id, { price: event.target.value })}
                            />
                          </label>
                        </>
                      )}
                    </div>
                    {line.mode === 'existing' && line.name && (
                      <p className="muted">PDF description · {line.name}</p>
                    )}
                    <button
                      type="button"
                      className="btn btn-small"
                      disabled={lines.length === 1}
                      onClick={() => {
                        setLines(lines.filter((entry) => entry.id !== line.id));
                        setReviewed(false);
                      }}
                    >
                      Remove line {index + 1}
                    </button>
                  </div>
                ))}
                <button
                  className="btn btn-small"
                  type="button"
                  disabled={lines.length >= 50}
                  onClick={() => {
                    setLines([...lines, newLine()]);
                    setReviewed(false);
                  }}
                >
                  Add another line
                </button>
              </fieldset>
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={reviewed}
                  onChange={(event) => setReviewed(event.target.checked)}
                />
                I checked these models and quantities against the delivery.
              </label>
              <button className="btn btn-primary" disabled={!reviewed || busy}>
                {busy ? 'Saving…' : recordOnly ? 'Record purchase' : 'Receive stock'}
              </button>
            </form>
          )}
        </>
      )}
    </Modal>
  );
}
