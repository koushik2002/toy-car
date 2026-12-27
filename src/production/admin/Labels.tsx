import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import bwipjs from 'bwip-js/browser';
import { Minus, Plus, Printer, ScanBarcode, Search, TestTube2, Trash2 } from 'lucide-react';
import { money, request } from '../api';
import { Empty, useUI } from '../ui';
import type { AdminProduct } from './Products';
import { PageHeading } from './shared';

type LabelProduct = {
  id: string;
  code: string;
  sku: string;
  name: string;
  brand: string;
  scale: string;
  pricePaise: number;
  mrpPaise: number;
  available: number;
  serialTracking: boolean;
};
type Pick = { product: LabelProduct; copies: number; units: { id: string; code: string }[] | null };

/** Label stock the shop can buy: thermal rolls (one label per page) and A4 sticker sheets. */
const presets = {
  'thermal-50x25': { name: 'Thermal roll · 50 × 25 mm', label: [50, 25], sheet: null },
  'thermal-38x25': { name: 'Thermal roll · 38 × 25 mm', label: [38, 25], sheet: null },
  'thermal-50x30': { name: 'Thermal roll · 50 × 30 mm', label: [50, 30], sheet: null },
  'a4-24': {
    name: 'A4 sheet · 24 labels (63.5 × 33.9 mm)',
    label: [63.5, 33.9],
    sheet: { columns: 3, rows: 8, top: 13.1, left: 7.2, gapX: 2.5, gapY: 0 },
  },
  'a4-65': {
    name: 'A4 sheet · 65 labels (38.1 × 21.2 mm)',
    label: [38.1, 21.2],
    sheet: { columns: 5, rows: 13, top: 10.7, left: 4.7, gapX: 2.5, gapY: 0 },
  },
} as const;
type PresetId = keyof typeof presets;
type Fields = {
  name: boolean;
  brand: boolean;
  price: boolean;
  mrp: boolean;
  code: boolean;
  shop: boolean;
};
type Settings = { preset: PresetId; fields: Fields; startAt: number };
const settingsKey = 'tinykars-label-settings';
const defaults: Settings = {
  preset: 'thermal-50x25',
  fields: { name: true, brand: false, price: true, mrp: true, code: true, shop: false },
  startAt: 1,
};
const fieldNames: Record<keyof Fields, string> = {
  name: 'Model name',
  brand: 'Brand and scale',
  price: 'Price',
  mrp: 'MRP (incl. of all taxes)',
  code: 'Code under the barcode',
  shop: 'Shop name',
};

function loadSettings(): Settings {
  try {
    const saved = JSON.parse(localStorage.getItem(settingsKey) || 'null') as Settings | null;
    if (saved && saved.preset in presets)
      return { ...defaults, ...saved, fields: { ...defaults.fields, ...saved.fields } };
  } catch {
    // Fall back to the defaults below.
  }
  return defaults;
}

const fromAdmin = (product: AdminProduct): LabelProduct => ({
  id: product.id,
  code: product.code ?? product.sku,
  sku: product.sku,
  name: product.name,
  brand: product.brand,
  scale: product.scale,
  pricePaise: product.pricePaise,
  mrpPaise: product.mrpPaise,
  available: product.available,
  serialTracking: product.serialTracking,
});

/** Code 128 barcode drawn in the browser, sized in millimetres for the label. */
function Barcode({ code, heightMm }: { code: string; heightMm: number }) {
  const svg = useMemo(() => {
    try {
      // Stretched evenly to the label width: every bar keeps its proportion, so it still scans.
      return bwipjs
        .toSVG({ bcid: 'code128', text: code, scale: 2, height: heightMm, paddingwidth: 0 })
        .replace('<svg ', '<svg preserveAspectRatio="none" ');
    } catch {
      return '';
    }
  }, [code, heightMm]);
  return (
    <span
      className="label-barcode"
      style={{ height: `${heightMm}mm` }}
      role="img"
      aria-label={`Barcode ${code}`}
      // The SVG comes from the barcode library for our own short code, not from user HTML.
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

function Label({
  product,
  code,
  fields,
  size,
  test = false,
}: {
  product: LabelProduct;
  code: string;
  fields: Fields;
  size: readonly [number, number];
  test?: boolean;
}) {
  const [width, height] = size;
  const small = height < 24 || width < 40;
  const textRows =
    (fields.name ? 1 : 0) +
    (fields.brand ? 1 : 0) +
    (fields.price || fields.mrp ? 1 : 0) +
    (fields.shop ? 1 : 0);
  // The barcode gets whatever height the chosen text leaves, never less than 7 mm.
  const barHeight = Math.max(
    7,
    Math.min(16, height - 4 - textRows * (small ? 2.8 : 3.4) - (fields.code ? 3 : 0)),
  );
  return (
    <div
      className={`label ${small ? 'label-small' : ''} ${test ? 'label-test' : ''}`}
      style={{ width: `${width}mm`, height: `${height}mm` }}
    >
      {fields.shop && <span className="label-shop">TINY KARS</span>}
      {fields.name && <span className="label-name">{product.name}</span>}
      {fields.brand && (
        <span className="label-meta">
          {[product.brand, product.scale].filter(Boolean).join(' · ')}
        </span>
      )}
      <Barcode code={code} heightMm={barHeight} />
      {fields.code && <span className="label-code">{code}</span>}
      {(fields.price || fields.mrp) && (
        <span className="label-price">
          {fields.price && <b>{money(product.pricePaise)}</b>}
          {fields.mrp && <span>MRP {money(product.mrpPaise)} incl. of all taxes</span>}
        </span>
      )}
    </div>
  );
}

/** Designs and prints barcode labels for models and for each numbered unit. */
export function LabelsPage() {
  const ui = useUI();
  const [params] = useSearchParams();
  const [settings, setSettings] = useState<Settings>(loadSettings);
  const [q, setQ] = useState('');
  const [results, setResults] = useState<AdminProduct[]>([]);
  const [picks, setPicks] = useState<Pick[]>([]);
  const [scan, setScan] = useState('');
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [printing, setPrinting] = useState<'labels' | 'test' | null>(null);
  const scanRef = useRef<HTMLInputElement>(null);
  const preset = presets[settings.preset];

  useEffect(() => localStorage.setItem(settingsKey, JSON.stringify(settings)), [settings]);
  useEffect(() => {
    const id = setTimeout(() => {
      void request<{ items: AdminProduct[] }>(
        `/admin/products?limit=12${q.trim() ? `&q=${encodeURIComponent(q.trim())}` : ''}`,
      ).then(
        (result) => setResults(result.items),
        () => setResults([]),
      );
    }, 250);
    return () => clearTimeout(id);
  }, [q]);
  // Rows selected in the catalogue grid arrive as ?products=id,id.
  useEffect(() => {
    const ids = (params.get('products') || '').split(',').filter(Boolean).slice(0, 200);
    if (!ids.length) return;
    void Promise.all(
      ids.map((id) =>
        request<{ product: AdminProduct }>(`/admin/products/${id}`).then(
          (result) => fromAdmin(result.product),
          () => null,
        ),
      ),
    ).then((products) =>
      setPicks(
        products
          .filter((product): product is LabelProduct => product !== null)
          .map((product) => ({ product, copies: 1, units: null })),
      ),
    );
  }, [params]);

  function add(product: LabelProduct) {
    setPicks((current) =>
      current.some((pick) => pick.product.id === product.id)
        ? current.map((pick) =>
            pick.product.id === product.id && !pick.units
              ? { ...pick, copies: pick.copies + 1 }
              : pick,
          )
        : [...current, { product, copies: 1, units: null }],
    );
  }
  async function scanned() {
    const code = scan.trim();
    if (!code) return;
    setScan('');
    try {
      const found = await request<
        | { found: false }
        | {
            found: true;
            product: LabelProduct & { image: string | null };
            unit: { id: string; code: string } | null;
          }
      >(`/codes/${encodeURIComponent(code)}`);
      if (!found.found)
        return setFeedback({ ok: false, text: `No product or unit has the code “${code}”.` });
      const product = { ...found.product, brand: found.product.brand, scale: found.product.scale };
      if (found.unit) {
        const unit = found.unit;
        setPicks((current) => {
          const existing = current.find((pick) => pick.product.id === product.id);
          if (!existing) return [...current, { product, copies: 0, units: [unit] }];
          if (existing.units?.some((item) => item.id === unit.id)) return current;
          return current.map((pick) =>
            pick.product.id === product.id
              ? { ...pick, units: [...(pick.units ?? []), unit] }
              : pick,
          );
        });
        setFeedback({ ok: true, text: `Unit ${unit.code} of ${product.name} added.` });
      } else {
        add(product);
        setFeedback({ ok: true, text: `${product.name} added.` });
      }
    } catch {
      setFeedback({
        ok: false,
        text: `“${code}” was not checked: connection problem. Scan again.`,
      });
    } finally {
      scanRef.current?.focus();
    }
  }
  async function loadUnits(pick: Pick) {
    await ui.run(async () => {
      const result = await request<{ units: { id: string; code: string; state: string }[] }>(
        `/admin/products/${pick.product.id}/units`,
      );
      const units = result.units.filter((unit) => unit.state === 'available');
      setPicks((current) =>
        current.map((item) =>
          item.product.id === pick.product.id ? { ...item, units, copies: 0 } : item,
        ),
      );
    });
  }
  const setCopies = (id: string, copies: number) =>
    setPicks((current) =>
      current.map((pick) =>
        pick.product.id === id ? { ...pick, copies: Math.max(0, Math.min(500, copies)) } : pick,
      ),
    );

  const labels = picks.flatMap((pick) => [
    ...Array.from({ length: pick.copies }, (_, index) => ({
      key: `${pick.product.id}-${index}`,
      product: pick.product,
      code: pick.product.code,
    })),
    ...(pick.units ?? []).map((unit) => ({ key: unit.id, product: pick.product, code: unit.code })),
  ]);
  const sheet = preset.sheet;
  const perSheet = sheet ? sheet.columns * sheet.rows : 1;
  const blanks = sheet ? Math.min(Math.max(0, settings.startAt - 1), perSheet - 1) : 0;

  // The browser prints exactly the chosen label size: one label per page on a roll printer,
  // the sticker layout on A4.
  useEffect(() => {
    if (!printing) return;
    const style = document.createElement('style');
    style.textContent = sheet
      ? '@page { size: 210mm 297mm; margin: 0 }'
      : `@page { size: ${preset.label[0]}mm ${preset.label[1]}mm; margin: 0 }`;
    document.head.appendChild(style);
    const done = () => setPrinting(null);
    window.addEventListener('afterprint', done, { once: true });
    const timer = window.setTimeout(() => window.print(), 50);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('afterprint', done);
      style.remove();
    };
  }, [printing, preset, sheet]);

  const printable: { key: string; product: LabelProduct; code: string }[] =
    printing === 'test'
      ? [
          {
            key: 'test',
            product: labels[0]?.product ?? sampleProduct,
            code: labels[0]?.code ?? '1000001',
          },
        ]
      : labels;
  // Skipped positions on a partly used A4 sheet come first, as empty cells.
  const sequence = [...Array.from({ length: blanks }, () => null), ...printable];

  return (
    <>
      <PageHeading title="LABELS, READY TO STICK." />
      <div className="label-designer">
        <section className="panel">
          <h2>1 · WHAT TO PRINT</h2>
          <label htmlFor="label-scan">Scan to add</label>
          <span className="search-input">
            <ScanBarcode size={17} />
            <input
              id="label-scan"
              ref={scanRef}
              autoComplete="off"
              placeholder="Scan a product or unit label"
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
          {feedback && (
            <p
              className={`pos-feedback ${feedback.ok ? 'ok' : 'bad'}`}
              role={feedback.ok ? 'status' : 'alert'}
            >
              {feedback.text}
            </p>
          )}
          <span className="search-input">
            <Search size={17} />
            <input
              aria-label="Search products for labels"
              placeholder="Or search name or code"
              value={q}
              onChange={(event) => setQ(event.target.value)}
            />
          </span>
          {q.trim() && (
            <div className="cr-list">
              {results.map((product) => (
                <div className="cr-list-row" key={product.id}>
                  <span>
                    <b>{product.name}</b>
                    <small>
                      {product.code ?? product.sku} · {product.available} in stock
                    </small>
                  </span>
                  <button className="btn btn-small" onClick={() => add(fromAdmin(product))}>
                    <Plus size={14} /> Add
                  </button>
                </div>
              ))}
            </div>
          )}
          {picks.length ? (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Model</th>
                    <th>Labels</th>
                    <th>
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {picks.map((pick) => (
                    <tr key={pick.product.id}>
                      <td>
                        <b>{pick.product.name}</b>
                        <small>
                          {pick.product.code} · {pick.product.available} in stock
                        </small>
                        {pick.units && pick.units.length > 0 && (
                          <small>
                            {pick.units.length} unit label{pick.units.length > 1 ? 's' : ''}
                          </small>
                        )}
                      </td>
                      <td>
                        <span className="pos-qty">
                          <button
                            type="button"
                            aria-label={`Fewer labels for ${pick.product.name}`}
                            onClick={() => setCopies(pick.product.id, pick.copies - 1)}
                          >
                            <Minus size={14} />
                          </button>
                          <input
                            type="number"
                            min={0}
                            max={500}
                            aria-label={`Labels for ${pick.product.name}`}
                            value={pick.copies}
                            onChange={(event) =>
                              setCopies(pick.product.id, Number(event.target.value))
                            }
                          />
                          <button
                            type="button"
                            aria-label={`More labels for ${pick.product.name}`}
                            onClick={() => setCopies(pick.product.id, pick.copies + 1)}
                          >
                            <Plus size={14} />
                          </button>
                        </span>
                      </td>
                      <td>
                        <span className="table-actions">
                          <button
                            type="button"
                            className="btn btn-small"
                            onClick={() => setCopies(pick.product.id, pick.product.available)}
                          >
                            One per item in stock
                          </button>
                          {pick.product.serialTracking && (
                            <button
                              type="button"
                              className="btn btn-small"
                              onClick={() => void loadUnits(pick)}
                            >
                              One per numbered unit
                            </button>
                          )}
                          <button
                            type="button"
                            className="icon-btn"
                            aria-label={`Remove ${pick.product.name}`}
                            onClick={() =>
                              setPicks((current) =>
                                current.filter((item) => item.product.id !== pick.product.id),
                              )
                            }
                          >
                            <Trash2 size={15} />
                          </button>
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty
              title="No labels yet"
              detail="Scan a label, search, or select rows in Products and choose Print labels."
            />
          )}
        </section>
        <section className="panel">
          <h2>2 · LABEL STOCK AND LAYOUT</h2>
          <label>
            Label size
            <select
              value={settings.preset}
              onChange={(event) =>
                setSettings({ ...settings, preset: event.target.value as PresetId })
              }
            >
              {Object.entries(presets).map(([id, item]) => (
                <option key={id} value={id}>
                  {item.name}
                </option>
              ))}
            </select>
          </label>
          {sheet && (
            <label>
              Start at label number (for a partly used sheet)
              <input
                type="number"
                min={1}
                max={perSheet}
                value={settings.startAt}
                onChange={(event) =>
                  setSettings({
                    ...settings,
                    startAt: Math.max(1, Math.min(perSheet, Number(event.target.value))),
                  })
                }
              />
            </label>
          )}
          <fieldset className="label-fields">
            <legend>Show on the label</legend>
            {(Object.keys(fieldNames) as (keyof Fields)[]).map((field) => (
              <label className="check-row" key={field}>
                <input
                  type="checkbox"
                  checked={settings.fields[field]}
                  onChange={(event) =>
                    setSettings({
                      ...settings,
                      fields: { ...settings.fields, [field]: event.target.checked },
                    })
                  }
                />
                {fieldNames[field]}
              </label>
            ))}
          </fieldset>
          <p className="muted">
            Prints through your normal printer dialog. For a thermal printer choose the same label
            size in its settings, scale 100% and no margins. Print one test label and scan it before
            a batch.
          </p>
          <div className="cr-editor-actions">
            <button type="button" className="btn" onClick={() => setPrinting('test')}>
              <TestTube2 size={15} /> Print a test label
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!labels.length}
              onClick={() => setPrinting('labels')}
            >
              <Printer size={15} /> Print {labels.length} label{labels.length === 1 ? '' : 's'}
            </button>
          </div>
        </section>
      </div>
      <section className="panel">
        <h2>3 · PREVIEW (ACTUAL SIZE)</h2>
        {labels.length ? (
          <div className="label-preview" aria-label="Label preview">
            {labels.slice(0, 24).map((item) => (
              <Label
                key={item.key}
                product={item.product}
                code={item.code}
                fields={settings.fields}
                size={preset.label}
              />
            ))}
            {labels.length > 24 && <p className="muted">…and {labels.length - 24} more.</p>}
          </div>
        ) : (
          <Empty title="Nothing to preview" detail="Add models above to see their labels." />
        )}
      </section>
      {printing && (
        <div
          className={`label-print ${sheet ? 'label-print-sheet' : 'label-print-roll'}`}
          aria-hidden="true"
        >
          {sheet
            ? Array.from({ length: Math.ceil(sequence.length / perSheet) }, (_, page) => (
                <div
                  className="label-page"
                  key={page}
                  style={{
                    paddingTop: `${sheet.top}mm`,
                    paddingLeft: `${sheet.left}mm`,
                    gridTemplateColumns: `repeat(${sheet.columns}, ${preset.label[0]}mm)`,
                    gridAutoRows: `${preset.label[1]}mm`,
                    columnGap: `${sheet.gapX}mm`,
                    rowGap: `${sheet.gapY}mm`,
                  }}
                >
                  {sequence
                    .slice(page * perSheet, (page + 1) * perSheet)
                    .map((item, index) =>
                      item ? (
                        <Label
                          key={`${item.key}-${index}`}
                          product={item.product}
                          code={item.code}
                          fields={settings.fields}
                          size={preset.label}
                          test={printing === 'test'}
                        />
                      ) : (
                        <span key={`blank-${index}`} />
                      ),
                    )}
                </div>
              ))
            : printable.map((item) => (
                <Label
                  key={item.key}
                  product={item.product}
                  code={item.code}
                  fields={settings.fields}
                  size={preset.label}
                  test={printing === 'test'}
                />
              ))}
        </div>
      )}
    </>
  );
}

const sampleProduct: LabelProduct = {
  id: 'sample',
  code: '1000001',
  sku: 'SAMPLE',
  name: 'Test label · scan me',
  brand: 'Tiny Kars',
  scale: '1:64',
  pricePaise: 99900,
  mrpPaise: 129900,
  available: 0,
  serialTracking: false,
};
