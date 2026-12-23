import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Columns3, Download, Printer, Search } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import { apiBase, date, request } from '../api';
import { Empty, ErrorPanel } from '../ui';
import { PageHeading, useRole } from './shared';
import type { LabelLayout } from './LabelDesigner';
import { ColumnToggles, useColumnVisibility } from './SettingsColumns';
import { useResource } from '../useResource';
import './products.css';
import './labels.css';

type Piece = {
  id: string;
  serialCode: string;
  state: string;
  createdAt: string;
  customFields: Record<string, string>;
  productId: string;
  name: string;
  sku: string;
  brand: string;
  series: string;
  receiptId: string | null;
  receiptName: string | null;
  reprintCount: number;
};
type Result = {
  items: Piece[];
  total: number;
  models: { id: string; name: string }[];
  receipts: { id: string; name: string; date: string }[];
};
type PieceColumn = { id: string; label: string; visible: boolean };

const LIMIT = 500;
const PREVIEW = 60;
const states = ['available', 'reserved', 'sold', 'quarantine', 'frozen', 'missing', 'opened'];
const builtins = [
  { id: 'model', label: 'Model' },
  { id: 'sku', label: 'SKU' },
  { id: 'series', label: 'Series' },
  { id: 'state', label: 'State' },
  { id: 'purchase', label: 'Purchase' },
  { id: 'added', label: 'Added' },
  { id: 'reprints', label: 'Reprints' },
];
const title = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

/** The pieces-to-print sheet: filter, tick the cars, set copies, then print the queue. */
export function LabelsPage() {
  const { superAdmin } = useRole();
  const [params] = useSearchParams();
  const receiptParam = params.get('receipt') ?? '';
  const serialParam = params.get('serial') ?? '';
  const [q, setQ] = useState(serialParam);
  const [search, setSearch] = useState(serialParam.trim());
  const [productId, setProductId] = useState('');
  const [receiptId, setReceiptId] = useState(receiptParam);
  const [state, setState] = useState('available');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [panel, setPanel] = useState(false);
  const [printMode, setPrintMode] = useState<'a4' | 'thermal'>('thermal');
  const [result, setResult] = useState<Result | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [loading, setLoading] = useState(true);
  const [reloads, setReloads] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [copies, setCopies] = useState<Record<string, number>>({});
  const known = useRef(new Map<string, Piece>());
  const autoSelect = useRef(!!receiptParam || !!serialParam);
  const [printing, setPrinting] = useState(false);
  const [fullSheet, setFullSheet] = useState(false);

  const layout = useResource<{ layout: LabelLayout }>('/admin/unit-label-layout');
  const pieceColumns = useResource<{ columns: PieceColumn[] }>('/admin/inventory-columns');
  const custom = useMemo(
    () => (pieceColumns.data?.columns ?? []).filter((c) => c.id.startsWith('custom-')),
    [pieceColumns.data],
  );
  const allColumns = useMemo(() => [...builtins, ...custom], [custom]);
  const visibility = useColumnVisibility(
    'tinykars.labels.columns',
    allColumns.map((c) => c.id),
  );
  const shown = allColumns.filter((c) => visibility.isVisible(c.id));
  const width = layout.data?.layout.width_mm ?? 50;
  const height = layout.data?.layout.height_mm ?? 25;

  useEffect(() => {
    const id = setTimeout(() => setSearch(q.trim()), 250);
    return () => clearTimeout(id);
  }, [q]);

  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ state, limit: String(LIMIT) });
    if (search) query.set('q', search);
    if (productId) query.set('productId', productId);
    if (receiptId) query.set('receiptId', receiptId);
    if (from) query.set('from', from);
    if (to) query.set('to', to);
    setLoading(true);
    void request<Result>(`/admin/label-pieces?${query}`, { signal: controller.signal }).then(
      (data) => {
        if (controller.signal.aborted) return;
        for (const piece of data.items) known.current.set(piece.id, piece);
        setResult(data);
        setError(null);
        setLoading(false);
        if (autoSelect.current) {
          autoSelect.current = false;
          const exact = serialParam
            ? data.items.filter((p) => p.serialCode.toLowerCase() === serialParam.toLowerCase())
            : data.items;
          setSelected(new Set(exact.map((p) => p.id)));
        }
      },
      (reason: Error) => {
        if (controller.signal.aborted) return;
        setError(reason);
        setLoading(false);
      },
    );
    return () => controller.abort();
  }, [search, productId, receiptId, state, from, to, reloads, serialParam]);

  const items = result?.items ?? [];
  const copiesOf = (id: string) => copies[id] ?? 1;
  const queue = [...selected]
    .map((id) => known.current.get(id))
    .filter((piece): piece is Piece => !!piece);
  const labels = queue.flatMap((piece) =>
    Array.from({ length: copiesOf(piece.id) }, (_, index) => ({
      key: `${piece.id}-${index}`,
      src: `${apiBase}/admin/units/${piece.id}/label.svg`,
      code: piece.serialCode,
      title: piece.name,
    })),
  );
  const tooMany = labels.length > LIMIT;
  const allShown = items.length > 0 && items.every((p) => selected.has(p.id));

  function toggle(id: string, on: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }
  function toggleAll(on: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      for (const piece of items) {
        if (on) next.add(piece.id);
        else next.delete(piece.id);
      }
      return next;
    });
  }
  function onKey(event: React.KeyboardEvent<HTMLInputElement>, row: number) {
    const delta =
      event.key === 'Enter' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (!delta) return;
    const next = document.querySelector<HTMLInputElement>(`[data-label-copies="${row + delta}"]`);
    if (!next) return;
    event.preventDefault();
    next.focus();
    next.select();
  }
  // Printing waits for the label pictures, so a half-loaded sheet never reaches the printer.
  const printNow = useRef(false);
  useEffect(() => {
    if (!printing) return;
    let cancelled = false;
    const images = [...document.querySelectorAll<HTMLImageElement>('.label-sheet img')];
    void Promise.all(
      images.map((img) =>
        img.complete
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              img.addEventListener('load', () => resolve(), { once: true });
              img.addEventListener('error', () => resolve(), { once: true });
            }),
      ),
    ).then(() => {
      if (cancelled) return;
      setPrinting(false);
      window.print();
      window.addEventListener('afterprint', () => setFullSheet(false), { once: true });
    });
    return () => {
      cancelled = true;
    };
  }, [printing]);
  function printSelected() {
    if (labels.length && !tooMany) {
      setFullSheet(true);
      setPrinting(true);
    }
  }
  function printAllFiltered() {
    printNow.current = true;
    setSelected(new Set(items.map((p) => p.id)));
  }
  useEffect(() => {
    if (!printNow.current || !selected.size) return;
    printNow.current = false;
    setFullSheet(true);
    setPrinting(true);
  }, [selected]);

  const cell = (piece: Piece, id: string) =>
    id === 'model'
      ? piece.name
      : id === 'sku'
        ? piece.sku
        : id === 'series'
          ? piece.series
          : id === 'state'
            ? title(piece.state)
            : id === 'purchase'
              ? (piece.receiptName ?? '')
              : id === 'added'
                ? date(piece.createdAt)
                : id === 'reprints'
                  ? String(piece.reprintCount)
                  : (piece.customFields?.[id] ?? '');
  function exportCsv() {
    const quote = (v: string) => `"${v.replace(/"/g, '""')}"`;
    const csv = [
      ['Barcode', ...shown.map((c) => c.label), 'Copies'],
      ...items.map((p) => [
        p.serialCode,
        ...shown.map((c) => cell(p, c.id)),
        selected.has(p.id) ? String(copiesOf(p.id)) : '',
      ]),
    ]
      .map((row) => row.map(quote).join(','))
      .join('\r\n');
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob(['﻿', csv], { type: 'text/csv' }));
    link.download = 'tiny-kars-label-pieces.csv';
    link.click();
    URL.revokeObjectURL(link.href);
  }

  const receiptMessage = receiptParam
    ? loading
      ? 'Finding cars received in this purchase…'
      : error
        ? error.message
        : items.length
          ? 'Labels from this purchase. Untick any car you do not want to print.'
          : 'No available cars from this purchase. Change the State filter to see the others.'
    : '';

  return (
    <>
      <PageHeading title="Barcode labels">
        {superAdmin && (
          <>
            <Link className="btn" to="/admin/settings?section=templates">
              Edit label template
            </Link>
            <Link className="btn" to="/admin/settings?section=barcodes">
              Reprint one barcode
            </Link>
          </>
        )}
      </PageHeading>
      {receiptParam && (
        <p className="notice" role={error ? 'alert' : 'status'}>
          {receiptMessage}
        </p>
      )}
      <div className="ptools lbl-tools">
        <div className="ptools-filters">
          <div className="search-input">
            <Search size={17} />
            <input
              aria-label="Search pieces for labels"
              placeholder="Barcode, model or SKU"
              value={q}
              onChange={(event) => setQ(event.target.value)}
            />
          </div>
          <select
            aria-label="Model"
            value={productId}
            onChange={(event) => setProductId(event.target.value)}
          >
            <option value="">All models</option>
            {result?.models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
          <select
            aria-label="Purchase"
            value={receiptId}
            onChange={(event) => setReceiptId(event.target.value)}
          >
            <option value="">All purchases</option>
            {result?.receipts.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name} · {date(r.date)}
              </option>
            ))}
          </select>
          <select
            aria-label="State"
            value={state}
            onChange={(event) => setState(event.target.value)}
          >
            <option value="available">Available</option>
            <option value="all">Every state</option>
            {states
              .filter((s) => s !== 'available')
              .map((s) => (
                <option key={s} value={s}>
                  {title(s)}
                </option>
              ))}
          </select>
          <label className="lbl-date">
            <span>Added from</span>
            <input
              type="date"
              aria-label="Added from"
              value={from}
              max={to || undefined}
              onChange={(event) => setFrom(event.target.value)}
            />
          </label>
          <label className="lbl-date">
            <span>to</span>
            <input
              type="date"
              aria-label="Added to"
              value={to}
              min={from || undefined}
              onChange={(event) => setTo(event.target.value)}
            />
          </label>
        </div>
        <div className="ptools-main">
          <button
            type="button"
            className="btn"
            aria-expanded={panel}
            onClick={() => setPanel(!panel)}
          >
            <Columns3 size={16} /> Columns
          </button>
          <button type="button" className="btn" disabled={!items.length} onClick={exportCsv}>
            <Download size={16} /> CSV
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!labels.length || tooMany || printing}
            onClick={printSelected}
          >
            <Printer size={16} /> Print {labels.length ? `${labels.length} ` : ''}selected
          </button>
        </div>
      </div>
      <section className="panel table-panel psheet" aria-label="Pieces to print">
        <div className="psheet-bar lbl-bar">
          <p role="status">
            <b>{selected.size}</b> {selected.size === 1 ? 'piece' : 'pieces'} selected ·{' '}
            <b>{labels.length}</b> {labels.length === 1 ? 'label' : 'labels'} to print
            {result && (
              <>
                {' '}
                · showing {items.length}
                {result.total > items.length ? ` of ${result.total}` : ''} matching
              </>
            )}
          </p>
          <div className="psheet-actions">
            {selected.size > 0 && (
              <button
                type="button"
                className="btn btn-small"
                onClick={() => setSelected(new Set())}
              >
                Clear selection
              </button>
            )}
            <button
              type="button"
              className="btn btn-small"
              disabled={!items.length || printing}
              onClick={printAllFiltered}
            >
              <Printer size={15} /> Print all {items.length || ''} filtered
            </button>
          </div>
        </div>
        {panel && (
          <ColumnToggles
            columns={allColumns}
            isVisible={visibility.isVisible}
            onChange={visibility.set}
            onClose={() => setPanel(false)}
            note="Your own piece columns come from Inventory, where the super admin adds, renames and deletes them. The barcode, tick box and copies always show."
          />
        )}
        {result && result.total > items.length && (
          <p className="muted psheet-note" role="status">
            Only the first {items.length} of {result.total} matching pieces are listed. Narrow the
            filters to reach the rest.
          </p>
        )}
        {tooMany && (
          <p className="form-error psheet-note" role="alert">
            {labels.length} labels is more than one print run ({LIMIT}). Lower the copies or untick
            some pieces.
          </p>
        )}
        {error ? (
          <ErrorPanel error={error} retry={() => setReloads((n) => n + 1)} />
        ) : (
          <div className="table-wrap product-sheet csheet lbl-sheet-table">
            <table>
              <thead>
                <tr>
                  <th className="lbl-check">
                    <input
                      type="checkbox"
                      aria-label="Select every listed piece"
                      checked={allShown}
                      onChange={(event) => toggleAll(event.target.checked)}
                    />
                  </th>
                  <th>Barcode</th>
                  {shown.map((c) => (
                    <th key={c.id} className={c.id === 'reprints' ? 'num' : undefined}>
                      {c.label}
                    </th>
                  ))}
                  <th className="num">Copies</th>
                </tr>
              </thead>
              <tbody>
                {items.map((piece, row) => (
                  <tr key={piece.id} className={selected.has(piece.id) ? 'lbl-picked' : undefined}>
                    <td className="lbl-check">
                      <input
                        type="checkbox"
                        aria-label={`Select ${piece.serialCode}`}
                        checked={selected.has(piece.id)}
                        onChange={(event) => toggle(piece.id, event.target.checked)}
                      />
                    </td>
                    <td>
                      <b>{piece.serialCode}</b>
                    </td>
                    {shown.map((c) => (
                      <td key={c.id} className={c.id === 'reprints' ? 'num' : undefined}>
                        {cell(piece, c.id) || '—'}
                      </td>
                    ))}
                    <td>
                      <input
                        className="num"
                        type="number"
                        min={1}
                        max={50}
                        inputMode="numeric"
                        aria-label={`Copies of ${piece.serialCode}`}
                        data-label-copies={row}
                        value={copiesOf(piece.id)}
                        onChange={(event) => {
                          const value = Math.max(
                            1,
                            Math.min(50, Math.round(Number(event.target.value)) || 1),
                          );
                          setCopies((c) => ({ ...c, [piece.id]: value }));
                          if (value > 1) toggle(piece.id, true);
                        }}
                        onKeyDown={(event) => onKey(event, row)}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {loading && <p className="muted psheet-note">Loading pieces…</p>}
        {!loading && !error && !items.length && (
          <Empty
            title="No pieces match"
            detail="Change the filters, or receive a purchase to create numbered cars."
          />
        )}
      </section>
      <section className="panel lbl-queue" aria-label="Print queue">
        <div className="lbl-queue-head">
          <h2>Print queue</h2>
          <label className="lbl-printer">
            <span>Printer layout</span>
            <select
              value={printMode}
              onChange={(event) => setPrintMode(event.target.value as 'a4' | 'thermal')}
            >
              <option value="thermal">
                Thermal label · {width} × {height} mm
              </option>
              <option value="a4">A4 label sheet · 3 columns</option>
            </select>
          </label>
        </div>
        <p className="muted">
          {labels.length
            ? `${labels.length} ${labels.length === 1 ? 'label' : 'labels'} from ${queue.length} ${queue.length === 1 ? 'piece' : 'pieces'}. Set copies in the sheet above.`
            : 'Tick pieces in the sheet to build the queue.'}{' '}
          Printing uses the Windows or macOS print dialog, so a cable-connected printer works
          through its installed driver. Check one test label with your scanner first.
          {labels.length > PREVIEW &&
            ` The preview shows the first ${PREVIEW}; printing includes all ${labels.length}.`}
        </p>
      </section>
      {labels.length && !tooMany ? (
        <div
          className={`label-sheet ${printMode}`}
          aria-label="Label preview"
          style={
            { '--label-width': `${width}mm`, '--label-height': `${height}mm` } as CSSProperties
          }
        >
          {(fullSheet ? labels : labels.slice(0, PREVIEW)).map((label) => (
            <figure key={label.key}>
              <img src={label.src} alt={`Barcode ${label.code}`} />
              <figcaption>{label.title}</figcaption>
            </figure>
          ))}
        </div>
      ) : (
        <div className="panel lbl-sample">
          <h2>Sample label preview</h2>
          <div className="lbl-paper">
            <img src={`${apiBase}/admin/label-sample.svg`} alt="Sample barcode 100001" />
          </div>
          <p className="muted">Tick pieces above to see the real labels here.</p>
        </div>
      )}
    </>
  );
}
