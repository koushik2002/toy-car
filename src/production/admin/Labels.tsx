import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { Eye, Plus, Printer, Save, Search, X } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { apiBase, money, request, send } from '../api';
import { Modal } from '../ui';
import { PageHeading, useRole } from './shared';
import {
  BarcodeDesigner,
  DesignedLabel,
  defaultDesign,
  type Design,
  type LabelData,
} from './BarcodeDesigner';
import { useResource } from '../useResource';
import './labels.css';

type Piece = {
  id: string;
  serialCode: string;
  productId: string;
  name: string;
  sku: string;
  pricePaise: number;
  mrpPaise: number;
};
type Row = {
  key: string;
  productId: string;
  name: string;
  sku: string;
  pricePaise: number;
  mrpPaise: number;
  pieces: { id: string; serialCode: string }[];
  count: number;
};
type Field = 'shop' | 'product' | 'price' | 'mrp' | 'none' | 'custom';
type LineKey = 'header' | 'line1' | 'line2';
type TextSettings = Record<LineKey, { field: Field; custom: string }>;
type Size = { id: string; label: string; w: number; h: number; sheet?: SheetGrid };
type SheetGrid = { cols: number; rows: number; top: number; left: number; gap: number };

const sizes: Size[] = [
  { id: 't50x25', label: 'Thermal · 50 × 25 mm', w: 50, h: 25 },
  { id: 't38x25', label: 'Thermal · 38 × 25 mm', w: 38, h: 25 },
  {
    id: 'a4-65',
    label: 'A4 sheet · 65 labels (38 × 21 mm)',
    w: 38,
    h: 21,
    sheet: { cols: 5, rows: 13, top: 12, left: 5, gap: 2.5 },
  },
  {
    id: 'a4-24',
    label: 'A4 sheet · 24 labels (64 × 34 mm)',
    w: 64,
    h: 34,
    sheet: { cols: 3, rows: 8, top: 12.5, left: 7, gap: 2 },
  },
];
const fields: [Field, string][] = [
  ['shop', 'Shop name'],
  ['product', 'Product name'],
  ['price', 'Selling price'],
  ['mrp', 'MRP'],
  ['none', 'None'],
  ['custom', 'Custom text'],
];
const lines: [LineKey, string][] = [
  ['header', 'Header'],
  ['line1', 'Line 1'],
  ['line2', 'Line 2'],
];
const defaults: TextSettings = {
  header: { field: 'shop', custom: '' },
  line1: { field: 'product', custom: '' },
  line2: { field: 'price', custom: '' },
};
const STORE = 'tinykars.barcode-labels';

type Mode = 'simple' | 'custom';

function loadSaved(): { size: string; text: TextSettings; mode: Mode } {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE) ?? '{}') as {
      size?: string;
      text?: Partial<TextSettings>;
      mode?: Mode;
    };
    const text = { ...defaults };
    for (const [key] of lines) {
      const line = saved.text?.[key];
      if (line && fields.some(([f]) => f === line.field))
        text[key] = { field: line.field, custom: String(line.custom ?? '').slice(0, 40) };
    }
    const size = sizes.some((s) => s.id === saved.size) ? saved.size! : sizes[0].id;
    return { size, text, mode: saved.mode === 'custom' ? 'custom' : 'simple' };
  } catch {
    return { size: sizes[0].id, text: defaults, mode: 'simple' };
  }
}

function toRows(pieces: Piece[]): Row[] {
  const rows = new Map<string, Row>();
  for (const p of pieces) {
    const row = rows.get(p.productId) ?? {
      key: p.productId,
      productId: p.productId,
      name: p.name,
      sku: p.sku,
      pricePaise: p.pricePaise,
      mrpPaise: p.mrpPaise,
      pieces: [],
      count: 0,
    };
    row.pieces.push({ id: p.id, serialCode: p.serialCode });
    row.count = row.pieces.length;
    rows.set(p.productId, row);
  }
  return [...rows.values()];
}

type Label = { key: string; code: string; texts: string[]; data: LabelData };

function LabelArt({ label }: { label: Label }) {
  return (
    <div className="bc-label">
      {label.texts[0] && <b className="bc-text">{label.texts[0]}</b>}
      <img
        src={`${apiBase}/admin/barcode.svg?text=${encodeURIComponent(label.code)}`}
        alt={`Barcode ${label.code}`}
      />
      <span className="bc-code">{label.code}</span>
      {label.texts[1] && <span className="bc-text">{label.texts[1]}</span>}
      {label.texts[2] && <span className="bc-text">{label.texts[2]}</span>}
    </div>
  );
}

/** The labels laid out as they print: one per page on thermal rolls, a grid on A4 sheets. */
function Sheet({
  labels,
  size,
  className,
  design,
}: {
  labels: Label[];
  size: Size;
  className: string;
  design: Design | null;
}) {
  const art = (label: Label) =>
    design ? (
      <div key={label.key} className="bc-cell">
        <DesignedLabel design={design} data={label.data} w={size.w} h={size.h} />
      </div>
    ) : (
      <LabelArt key={label.key} label={label} />
    );
  const style = {
    '--mm': '1mm',
    '--bc-w': `${size.w}mm`,
    '--bc-h': `${size.h}mm`,
    '--bc-font': `${size.h <= 21 ? 5.6 : size.h <= 25 ? 6.4 : 8}pt`,
  } as CSSProperties;
  if (!size.sheet)
    return (
      <div className={`${className} bc-thermal`} style={style}>
        {labels.map(art)}
      </div>
    );
  const grid = size.sheet;
  const perPage = grid.cols * grid.rows;
  const pages = Array.from({ length: Math.ceil(labels.length / perPage) }, (_, i) =>
    labels.slice(i * perPage, (i + 1) * perPage),
  );
  return (
    <div className={`${className} bc-a4`} style={style}>
      {pages.map((page, index) => (
        <div
          key={index}
          className="bc-page"
          style={{
            padding: `${grid.top}mm ${grid.left}mm`,
            gridTemplateColumns: `repeat(${grid.cols}, ${size.w}mm)`,
            gridAutoRows: `${size.h}mm`,
            columnGap: `${grid.gap}mm`,
          }}
        >
          {page.map(art)}
        </div>
      ))}
    </div>
  );
}

/** Vyapar-style barcode printing: printer size, items and how many, three text lines, print. */
export function LabelsPage() {
  const [params] = useSearchParams();
  const receiptParam = params.get('receipt') ?? '';
  const serialParam = params.get('serial') ?? '';
  const saved = useRef(loadSaved());
  const [sizeId, setSizeId] = useState(saved.current.size);
  const [text, setText] = useState<TextSettings>(saved.current.text);
  const [rows, setRows] = useState<Row[]>([]);
  const [status, setStatus] = useState('');
  const [adding, setAdding] = useState(false);
  const [q, setQ] = useState('');
  const [results, setResults] = useState<Piece[] | null>(null);
  const [preview, setPreview] = useState(false);
  const [printing, setPrinting] = useState(false);
  const [mode, setMode] = useState<Mode>(saved.current.mode);
  const [designs, setDesigns] = useState<Record<string, Design>>({});
  const [drafts, setDrafts] = useState<Record<string, Design>>({});
  const [designStatus, setDesignStatus] = useState('');
  const { superAdmin, csrfToken } = useRole();
  const layout = useResource<{ layout: { brand?: string } }>('/admin/unit-label-layout');
  const shop = layout.data?.layout.brand?.trim() || 'Tiny Kars';
  const size = sizes.find((s) => s.id === sizeId) ?? sizes[0];
  const savedDesign = designs[sizeId] ?? null;
  const design = drafts[sizeId] ?? savedDesign ?? defaultDesign(size.w, size.h);
  const dirty = !!drafts[sizeId];

  useEffect(() => {
    request<{ designs: Record<string, Design> }>('/admin/barcode-designs').then(
      (data) => setDesigns(data.designs),
      () => undefined,
    );
  }, []);

  async function saveDesign() {
    setDesignStatus('Saving…');
    try {
      const result = await send<{ design: Design }>(
        'PUT',
        `/admin/barcode-designs/${sizeId}`,
        { elements: design.elements },
        csrfToken,
      );
      setDesigns((d) => ({ ...d, [sizeId]: result.design }));
      setDrafts(({ [sizeId]: _saved, ...rest }) => rest);
      setDesignStatus('Saved');
    } catch (reason) {
      setDesignStatus((reason as Error).message);
    }
  }

  useEffect(() => {
    try {
      localStorage.setItem(STORE, JSON.stringify({ size: sizeId, text, mode }));
    } catch {
      // Private windows may block storage; the choices still work for this visit.
    }
  }, [sizeId, text, mode]);

  // Deep links from Purchases (?receipt=) and from a piece (?serial=) start with those cars.
  useEffect(() => {
    if (!receiptParam && !serialParam) return;
    const controller = new AbortController();
    const query = receiptParam
      ? `receiptId=${encodeURIComponent(receiptParam)}&sort=oldest&limit=500`
      : `q=${encodeURIComponent(serialParam)}&state=all&limit=50`;
    setStatus('Loading…');
    request<{ items: Piece[] }>(`/admin/label-pieces?${query}`, { signal: controller.signal })
      .then(({ items }) => {
        const pieces = serialParam
          ? items.filter((p) => p.serialCode.toLowerCase() === serialParam.toLowerCase())
          : items;
        setRows(toRows(pieces));
        setStatus(
          pieces.length
            ? ''
            : receiptParam
              ? 'No available pieces from this purchase.'
              : `No piece ${serialParam}.`,
        );
      })
      .catch((reason: Error) => {
        if (!controller.signal.aborted) setStatus(reason.message);
      });
    return () => controller.abort();
  }, [receiptParam, serialParam]);

  useEffect(() => {
    const search = q.trim();
    if (!adding || !search) {
      setResults(null);
      return;
    }
    const controller = new AbortController();
    const id = setTimeout(() => {
      request<{ items: Piece[] }>(`/admin/label-pieces?q=${encodeURIComponent(search)}&limit=200`, {
        signal: controller.signal,
      }).then(
        ({ items }) => setResults(items),
        () => !controller.signal.aborted && setResults([]),
      );
    }, 250);
    return () => {
      clearTimeout(id);
      controller.abort();
    };
  }, [q, adding]);

  const models = results ? toRows(results).slice(0, 8) : [];

  async function addModel(model: Row) {
    setAdding(false);
    setQ('');
    if (rows.some((r) => r.productId === model.productId)) return;
    try {
      const { items } = await request<{ items: Piece[] }>(
        `/admin/label-pieces?productId=${model.productId}&sort=oldest&limit=500`,
      );
      const [row] = toRows(items);
      if (row) setRows((current) => [...current.filter((r) => r.key !== row.key), row]);
    } catch (reason) {
      setStatus((reason as Error).message);
    }
  }

  const value = (line: LineKey, row: Row) => {
    const { field, custom } = text[line];
    if (field === 'shop') return shop;
    if (field === 'product') return row.name;
    if (field === 'price') return money(row.pricePaise);
    if (field === 'mrp') return `MRP ${money(row.mrpPaise)}`;
    if (field === 'custom') return custom.trim();
    return '';
  };
  const labels: Label[] = rows.flatMap((row) => {
    const texts = lines.map(([line]) => value(line, row));
    const base = {
      shop,
      product: row.name,
      price: money(row.pricePaise),
      mrp: `MRP ${money(row.mrpPaise)}`,
    };
    return row.pieces.slice(0, row.count).map((piece) => ({
      key: piece.id,
      code: piece.serialCode,
      texts,
      data: { ...base, code: piece.serialCode },
    }));
  });
  const sample: LabelData = labels[0]?.data ?? {
    code: '100001',
    shop,
    product: 'Product name',
    price: money(49900),
    mrp: `MRP ${money(59900)}`,
  };
  const printDesign = mode === 'custom' ? design : null;
  const total = labels.length;

  // Printing waits for every barcode picture, so a half-loaded sheet never reaches the printer.
  useEffect(() => {
    if (!printing) return;
    let cancelled = false;
    const images = [...document.querySelectorAll<HTMLImageElement>('.bc-print img')];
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
    });
    return () => {
      cancelled = true;
    };
  }, [printing]);

  const pageRule = size.sheet
    ? '@page { size: A4; margin: 0; }'
    : `@page { size: ${size.w}mm ${size.h}mm; margin: 0; }`;

  return (
    <>
      <PageHeading title="Barcode labels" />
      <div className="bc-screen">
        <section className="panel bc-panel" aria-label="Printer">
          <label className="bc-field">
            <span>Printer & size</span>
            <select value={sizeId} onChange={(event) => setSizeId(event.target.value)}>
              {sizes.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
          </label>
        </section>

        <section className="panel bc-panel" aria-label="Items">
          <h2>Items</h2>
          {status && (
            <p className="muted" role="status">
              {status}
            </p>
          )}
          {rows.length > 0 && (
            <div className="bc-table">
              <table>
                <thead>
                  <tr>
                    <th>Item name</th>
                    <th className="num">In stock</th>
                    <th className="num">No. of labels</th>
                    <th aria-label="Remove" />
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.key}>
                      <td>
                        <b>{row.name}</b>
                      </td>
                      <td className="num">{row.pieces.length}</td>
                      <td className="num">
                        <input
                          type="number"
                          inputMode="numeric"
                          min={0}
                          max={row.pieces.length}
                          aria-label={`No. of labels for ${row.name}`}
                          value={row.count}
                          onChange={(event) => {
                            const count = Math.max(
                              0,
                              Math.min(row.pieces.length, Math.round(Number(event.target.value))),
                            );
                            setRows((current) =>
                              current.map((r) =>
                                r.key === row.key ? { ...r, count: count || 0 } : r,
                              ),
                            );
                          }}
                        />
                      </td>
                      <td>
                        <button
                          type="button"
                          className="bc-remove"
                          aria-label={`Remove ${row.name}`}
                          onClick={() =>
                            setRows((current) => current.filter((r) => r.key !== row.key))
                          }
                        >
                          <X size={16} />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {adding ? (
            <div className="bc-add">
              <div className="search-input">
                <Search size={17} />
                <input
                  autoFocus
                  aria-label="Find item"
                  placeholder="Model, SKU or barcode"
                  value={q}
                  onChange={(event) => setQ(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') setAdding(false);
                    if (event.key === 'Enter' && models[0]) void addModel(models[0]);
                  }}
                />
                <button
                  type="button"
                  className="bc-remove"
                  aria-label="Close search"
                  onClick={() => {
                    setAdding(false);
                    setQ('');
                  }}
                >
                  <X size={16} />
                </button>
              </div>
              {results && (
                <ul className="bc-results" aria-label="Matching items">
                  {models.map((model) => (
                    <li key={model.productId}>
                      <button type="button" onClick={() => void addModel(model)}>
                        <b>{model.name}</b>
                      </button>
                    </li>
                  ))}
                  {!models.length && <li className="muted">No items in stock</li>}
                </ul>
              )}
            </div>
          ) : (
            <button type="button" className="btn" onClick={() => setAdding(true)}>
              <Plus size={16} /> Add item
            </button>
          )}
        </section>

        <section className="panel bc-panel" aria-label="Label design">
          <div className="bc-design-head">
            <h2>Label design</h2>
            <div className="bc-modes" role="group" aria-label="Design type">
              <button
                type="button"
                className="btn btn-small"
                aria-pressed={mode === 'simple'}
                onClick={() => setMode('simple')}
              >
                Simple
              </button>
              <button
                type="button"
                className="btn btn-small"
                aria-pressed={mode === 'custom'}
                onClick={() => setMode('custom')}
              >
                Custom design
              </button>
            </div>
          </div>
          {mode === 'simple' ? (
            <>
              <div className="bc-lines">
                {lines.map(([line, name]) => (
                  <div key={line} className="bc-line">
                    <label className="bc-field">
                      <span>{name}</span>
                      <select
                        value={text[line].field}
                        onChange={(event) =>
                          setText((t) => ({
                            ...t,
                            [line]: { ...t[line], field: event.target.value as Field },
                          }))
                        }
                      >
                        {fields.map(([field, fieldName]) => (
                          <option key={field} value={field}>
                            {fieldName}
                          </option>
                        ))}
                      </select>
                    </label>
                    {text[line].field === 'custom' && (
                      <input
                        aria-label={`${name} text`}
                        maxLength={40}
                        value={text[line].custom}
                        onChange={(event) =>
                          setText((t) => ({
                            ...t,
                            [line]: { ...t[line], custom: event.target.value },
                          }))
                        }
                      />
                    )}
                  </div>
                ))}
              </div>
            </>
          ) : (
            <>
              <BarcodeDesigner
                key={sizeId}
                design={design}
                w={size.w}
                h={size.h}
                data={sample}
                onChange={(next) => {
                  setDrafts((d) => ({ ...d, [sizeId]: next }));
                  setDesignStatus('');
                }}
              />
              {superAdmin && (
                <div className="bc-actions bc-design-save">
                  <span role="status">
                    {designStatus || (dirty ? 'Unsaved changes' : savedDesign ? 'Saved' : '')}
                  </span>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={!dirty || designStatus === 'Saving…'}
                    onClick={() => void saveDesign()}
                  >
                    <Save size={16} /> Save design
                  </button>
                </div>
              )}
            </>
          )}
        </section>

        <div className="bc-actions">
          <span role="status">
            <b>{total}</b> {total === 1 ? 'label' : 'labels'}
          </span>
          <button type="button" className="btn" disabled={!total} onClick={() => setPreview(true)}>
            <Eye size={16} /> Preview
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!total || printing}
            onClick={() => setPrinting(true)}
          >
            <Printer size={16} /> Print
          </button>
        </div>
      </div>

      {preview && (
        <Modal title="Preview" onClose={() => setPreview(false)} className="bc-modal">
          <div className="bc-preview-wrap" aria-label="Label preview" role="region">
            <Sheet labels={labels} size={size} className="bc-preview" design={printDesign} />
          </div>
          <div className="bc-actions">
            <span>
              <b>{total}</b> {total === 1 ? 'label' : 'labels'} · {size.label}
            </span>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!total || printing}
              onClick={() => setPrinting(true)}
            >
              <Printer size={16} /> Print
            </button>
          </div>
        </Modal>
      )}
      {total > 0 &&
        createPortal(
          <div className="bc-print" aria-hidden="true">
            <style>{`@media print { ${pageRule} }`}</style>
            <Sheet labels={labels} size={size} className="bc-sheet" design={printDesign} />
          </div>,
          document.body,
        )}
    </>
  );
}
