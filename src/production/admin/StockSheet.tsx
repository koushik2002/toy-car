import { useEffect, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ArrowLeft, ArrowRight, Download, Pencil, Printer, Search } from 'lucide-react';
import { dateTime, money, mutate, request, send } from '../api';
import { Empty, Modal, useUI } from '../ui';
import { useResource } from '../useResource';
import { StockActions } from './StockActions';
import { rupeesToPaise, useRole } from './shared';

export type SheetRow = {
  code: string;
  productId: string;
  name: string;
  brand: string;
  scale: string;
  piecesTotal: number;
  piecesLeft: number;
  purchasePricePaise: number | null;
  stickerPricePaise: number | null;
  soldPricePaise: number | null;
  profitPaise: number | null;
  status: 'in_stock' | 'at_event' | 'ordered' | 'sold' | 'removed';
  soldVia: 'website' | 'event' | 'counter' | null;
  eventName: string | null;
  billNo: string | null;
  payment: string | null;
  soldAt: string | null;
  removedReason: string | null;
  stockIn: string | null;
  supplier: string | null;
  receivedAt: string;
};
type Totals = {
  pieces: number;
  soldPieces: number;
  purchasePaise: number;
  soldPaise: number;
  profitPaise: number;
};
type Page = { items: SheetRow[]; total: number; totals: Totals };

const statusWords: Record<SheetRow['status'], string> = {
  in_stock: 'In stock',
  at_event: 'At event',
  ordered: 'Ordered online',
  sold: 'Sold',
  removed: 'Removed',
};
const statusBadge: Record<SheetRow['status'], string> = {
  in_stock: 'status-success',
  at_event: 'status-pending',
  ordered: 'status-pending',
  sold: 'status-live',
  removed: 'status-failed',
};
const viaWords = { website: 'Website', event: 'Event', counter: 'Billing desk' } as const;
const pageSize = 100;
const maybe = (paise: number | null) => (paise === null ? '—' : money(paise));
const where = (row: SheetRow) =>
  row.eventName ??
  (row.soldVia ? viaWords[row.soldVia] : row.status === 'ordered' ? 'Website' : '');
const setText = (row: SheetRow) =>
  row.piecesTotal > 1 ? `${row.piecesLeft} of ${row.piecesTotal} left` : '';

/** Every piece the shop has had, one row per SKU, like the shop's own Excel sheet. */
export function StockSheet() {
  const { superAdmin } = useRole();
  // "See pieces" on the products page opens the sheet for one model.
  const [params, setParams] = useSearchParams();
  const model = params.get('model');
  const [q, setQ] = useState('');
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [eventId, setEventId] = useState('');
  const [soldFrom, setSoldFrom] = useState('');
  const [soldTo, setSoldTo] = useState('');
  const [offset, setOffset] = useState(0);
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<SheetRow | null>(null);
  const [exporting, setExporting] = useState(false);
  useEffect(() => {
    const id = setTimeout(() => {
      setSearch(q.trim());
      setOffset(0);
    }, 300);
    return () => clearTimeout(id);
  }, [q]);
  const filter = new URLSearchParams();
  if (search) filter.set('q', search);
  if (status) filter.set('status', status);
  if (eventId) filter.set('eventId', eventId);
  if (model) filter.set('productId', model);
  if (soldFrom) filter.set('soldFrom', soldFrom);
  if (soldTo) filter.set('soldTo', soldTo);
  const sheet = useResource<Page>(
    `/admin/stock-sheet?${filter}&limit=${pageSize}&offset=${offset}`,
  );
  const events = useResource<{ items: { id: string; name: string }[] }>('/events');
  const rows = sheet.data?.items ?? [];
  const totals = sheet.data?.totals;
  const allTicked = rows.length > 0 && rows.every((row) => ticked.has(row.code));
  const tick = (code: string) =>
    setTicked((current) => {
      const next = new Set(current);
      if (next.has(code)) next.delete(code);
      else next.add(code);
      return next;
    });
  const changeFilter = (apply: () => void) => {
    apply();
    setOffset(0);
  };

  const ui = useUI();
  const total = sheet.data?.total ?? 0;
  const exportDisabled = !total || exporting || search !== q.trim();
  async function exportSheet(format: 'pdf' | 'excel') {
    setExporting(true);
    try {
      const all: SheetRow[] = [];
      for (let at = 0; at < total; at += 1000) {
        const page = await request<Page>(`/admin/stock-sheet?${filter}&limit=1000&offset=${at}`);
        if (
          page.total !== total ||
          page.items.length !== Math.min(1000, total - at) ||
          page.totals.purchasePaise !== totals?.purchasePaise ||
          page.totals.soldPaise !== totals.soldPaise ||
          page.totals.profitPaise !== totals.profitPaise
        )
          throw new Error('Stock changed during export. Refresh the sheet and try again.');
        all.push(...page.items);
      }
      if (format === 'pdf' && totals) {
        const { stockReport } = await import('./stockPdf');
        return await stockReport(
          'Stock sheet',
          [
            ['SKU', 60],
            ['Product', 143],
            ['Status', 80],
            ['Purchase', 62],
            ['Sticker', 62],
            ['Sold', 62],
            ['Profit', 60],
          ],
          all.map((row) => [
            row.code,
            row.name,
            statusWords[row.status],
            maybe(row.purchasePricePaise),
            maybe(row.stickerPricePaise),
            maybe(row.soldPricePaise),
            maybe(row.profitPaise),
          ]),
          `${totals.pieces} pieces · Purchase ${money(totals.purchasePaise)} · Sales ${money(totals.soldPaise)} · Profit ${money(totals.profitPaise)}`,
        );
      }
      const { default: writeXlsxFile } = await import('write-excel-file/browser');
      const header = [
        'SKU',
        'Product name',
        'Brand',
        'Scale',
        'Pieces in set',
        'Purchase price ₹',
        'Sticker price ₹',
        'Sold price ₹',
        'Profit ₹',
        'Status',
        'Sold at',
        'Bill no',
        'Payment',
        'Sold on',
        'Stock in',
        'Supplier',
        'Received',
        'Removed because',
      ].map((value) => ({ value, fontWeight: 'bold' as const }));
      const rupees = (paise: number | null) => (paise === null ? '' : paise / 100);
      await writeXlsxFile(
        [
          header,
          ...all.map((row) =>
            [
              row.code,
              row.name,
              row.brand,
              row.scale,
              row.piecesTotal > 1 ? setText(row) : 1,
              rupees(row.purchasePricePaise),
              rupees(row.stickerPricePaise),
              rupees(row.soldPricePaise),
              rupees(row.profitPaise),
              statusWords[row.status],
              where(row),
              row.billNo ?? '',
              row.payment ?? '',
              row.soldAt ? new Date(row.soldAt).toLocaleDateString('en-IN') : '',
              row.stockIn ?? '',
              row.supplier ?? '',
              new Date(row.receivedAt).toLocaleDateString('en-IN'),
              row.removedReason ?? '',
            ].map((value) => ({ value })),
          ),
        ],
        { stickyRowsCount: 1 },
      ).toFile(`tiny-kars-stock-sheet-${new Date().toISOString().slice(0, 10)}.xlsx`);
    } finally {
      setExporting(false);
    }
  }

  return (
    <>
      <div className="admin-toolbar stock-sheet-filters">
        <div className="search-input">
          <Search size={17} />
          <input
            aria-label="Search stock sheet"
            placeholder="SKU, product, brand or bill no."
            value={q}
            onChange={(event) => setQ(event.target.value)}
          />
        </div>
        <select
          aria-label="Status"
          value={status}
          onChange={(event) => changeFilter(() => setStatus(event.target.value))}
        >
          <option value="">Every status</option>
          {Object.entries(statusWords).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        <select
          aria-label="Event"
          value={eventId}
          onChange={(event) => changeFilter(() => setEventId(event.target.value))}
        >
          <option value="">Every event</option>
          {events.data?.items.map((event) => (
            <option key={event.id} value={event.id}>
              {event.name}
            </option>
          ))}
        </select>
        <label className="stock-sheet-date">
          Sold from
          <input
            type="date"
            value={soldFrom}
            onChange={(event) => changeFilter(() => setSoldFrom(event.target.value))}
          />
        </label>
        <label className="stock-sheet-date">
          to
          <input
            type="date"
            value={soldTo}
            onChange={(event) => changeFilter(() => setSoldTo(event.target.value))}
          />
        </label>
      </div>
      {model && (
        <p className="notice">
          Showing the pieces of one model{rows[0] ? `: ${rows[0].name}` : ''}.{' '}
          <button
            type="button"
            className="link-button"
            onClick={() => {
              const next = new URLSearchParams(params);
              next.delete('model');
              setParams(next, { replace: true });
            }}
          >
            Show every piece
          </button>
        </p>
      )}
      <div className="stock-sheet-bar">
        {totals && (
          <p>
            <b>{totals.pieces}</b> pieces · bought for <b>{money(totals.purchasePaise)}</b> ·{' '}
            <b>{totals.soldPieces}</b> sold for <b>{money(totals.soldPaise)}</b> · profit{' '}
            <b className={totals.profitPaise < 0 ? 'red' : 'saving'}>{money(totals.profitPaise)}</b>
          </p>
        )}
        <div className="stock-sheet-actions">
          {ticked.size > 0 && (
            <Link
              className="btn btn-primary btn-small"
              to={`/admin/labels?codes=${[...ticked].slice(0, 500).join(',')}`}
            >
              <Printer size={15} /> Print {ticked.size} label{ticked.size === 1 ? '' : 's'}
            </Link>
          )}
          <button
            className="btn btn-small"
            disabled={exportDisabled}
            onClick={() => void ui.run(() => exportSheet('excel'))}
          >
            <Download size={15} /> {exporting ? 'Preparing…' : 'Download Excel'}
          </button>
          <StockActions disabled={exportDisabled} exportPdf={() => exportSheet('pdf')} />
        </div>
      </div>
      <div className="panel table-panel">
        <div className="table-wrap">
          <table className="sheet stock-sheet">
            <thead>
              <tr>
                <th>
                  <input
                    type="checkbox"
                    aria-label="Tick every row on this page"
                    checked={allTicked}
                    onChange={() =>
                      setTicked((current) => {
                        const next = new Set(current);
                        for (const row of rows)
                          if (allTicked) next.delete(row.code);
                          else next.add(row.code);
                        return next;
                      })
                    }
                  />
                </th>
                <th>SKU</th>
                <th>Product</th>
                <th>Purchase</th>
                <th>Sticker</th>
                <th>Sold</th>
                <th>Profit</th>
                <th>Status</th>
                <th>Sold at</th>
                <th>Bill no.</th>
                <th>Payment</th>
                <th>Sold on</th>
                {superAdmin && (
                  <th>
                    <span className="sr-only">Edit</span>
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.code}>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`Tick ${row.code}`}
                      checked={ticked.has(row.code)}
                      onChange={() => tick(row.code)}
                    />
                  </td>
                  <td>
                    <b className="mono">{row.code}</b>
                  </td>
                  <td>
                    {row.name}
                    <small>
                      {[row.brand, row.scale, setText(row)].filter(Boolean).join(' · ')}
                    </small>
                  </td>
                  <td>{maybe(row.purchasePricePaise)}</td>
                  <td>{maybe(row.stickerPricePaise)}</td>
                  <td>{maybe(row.soldPricePaise)}</td>
                  <td className={row.profitPaise !== null && row.profitPaise < 0 ? 'red' : ''}>
                    {maybe(row.profitPaise)}
                  </td>
                  <td>
                    <span className={`badge ${statusBadge[row.status]}`}>
                      {statusWords[row.status]}
                    </span>
                    {row.removedReason && <small>{row.removedReason}</small>}
                  </td>
                  <td>{where(row) || '—'}</td>
                  <td>{row.billNo ?? '—'}</td>
                  <td>{row.payment ?? '—'}</td>
                  <td>{row.soldAt ? dateTime(row.soldAt) : '—'}</td>
                  {superAdmin && (
                    <td>
                      <button
                        className="icon-btn"
                        aria-label={`Edit ${row.code}`}
                        onClick={() => setEditing(row)}
                      >
                        <Pencil size={15} />
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {sheet.loading && <p className="muted">Loading…</p>}
        {sheet.error && (
          <Empty title="The stock sheet could not be loaded" detail={sheet.error.message} />
        )}
        {sheet.data && !rows.length && (
          <Empty
            title="No pieces match"
            detail="Choose Add stock to record a delivery and assign barcodes."
          />
        )}
      </div>
      {total > pageSize && (
        <div className="cr-pager">
          <button
            className="btn btn-small"
            disabled={offset === 0}
            onClick={() => setOffset(Math.max(0, offset - pageSize))}
          >
            <ArrowLeft size={15} /> Previous
          </button>
          <span>
            {offset + 1}–{Math.min(offset + pageSize, total)} of {total}
          </span>
          <button
            className="btn btn-small"
            disabled={offset + pageSize >= total}
            onClick={() => setOffset(offset + pageSize)}
          >
            Next <ArrowRight size={15} />
          </button>
        </div>
      )}
      {editing && (
        <EditPiece
          row={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            sheet.reload();
          }}
        />
      )}
    </>
  );
}

/** Super admin only: correct a piece's prices, or take a damaged or missing piece out. */
function EditPiece({
  row,
  onClose,
  onSaved,
}: {
  row: SheetRow;
  onClose: () => void;
  onSaved: () => void;
}) {
  const ui = useUI();
  const { csrfToken } = useRole();
  const [busy, setBusy] = useState(false);
  async function savePrices(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const sku = String(data.get('sku') || '')
      .trim()
      .toUpperCase();
    setBusy(true);
    const ok = await ui.run(
      () =>
        send(
          'PATCH',
          `/admin/units/${row.code}`,
          {
            purchasePricePaise: rupeesToPaise(data.get('purchase')),
            stickerPricePaise: rupeesToPaise(data.get('sticker')),
            ...(sku && sku !== row.code ? { code: sku } : {}),
          },
          csrfToken,
        ),
      sku && sku !== row.code
        ? `SKU changed to ${sku}. The old number ${row.code} still scans.`
        : `${row.code} saved.`,
    );
    setBusy(false);
    if (ok) onSaved();
  }
  async function remove(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const reason = String(new FormData(event.currentTarget).get('reason') || '').trim();
    setBusy(true);
    const ok = await ui.run(
      () => mutate(`/admin/units/${row.code}/remove`, { reason }, csrfToken),
      `${row.code} taken out of stock.`,
    );
    setBusy(false);
    if (ok) onSaved();
  }
  const rupees = (paise: number | null) => (paise === null ? '' : (paise / 100).toFixed(2));
  return (
    <Modal title={`Edit ${row.code}`} onClose={onClose}>
      <p className="muted">
        {row.name} · {row.brand}
      </p>
      <form onSubmit={(event) => void savePrices(event)} className="stock-sheet-edit">
        <label className="stock-sheet-sku">
          SKU (barcode)
          <input
            name="sku"
            required
            minLength={3}
            maxLength={30}
            pattern="[A-Za-z0-9-]+"
            defaultValue={row.code}
          />
        </label>
        <label>
          Purchase price ₹
          <input
            name="purchase"
            inputMode="decimal"
            required
            defaultValue={rupees(row.purchasePricePaise)}
          />
        </label>
        <label>
          Sticker price ₹
          <input
            name="sticker"
            inputMode="decimal"
            required
            defaultValue={rupees(row.stickerPricePaise)}
          />
        </label>
        <button className="btn btn-primary" disabled={busy}>
          Save
        </button>
      </form>
      {row.status === 'in_stock' && (
        <form onSubmit={(event) => void remove(event)} className="stock-sheet-remove">
          <h3>Damaged or missing?</h3>
          <p className="muted">Takes this piece out of stock and off the website.</p>
          <label>
            Reason
            <input name="reason" required minLength={3} maxLength={300} placeholder="Box crushed" />
          </label>
          <button className="btn" disabled={busy}>
            Take out of stock
          </button>
        </form>
      )}
    </Modal>
  );
}
