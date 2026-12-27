import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { useSearchParams } from 'react-router-dom';
import bwipjs from 'bwip-js/browser';
import {
  Barcode as BarcodeIcon,
  Copy,
  Image as ImageIcon,
  Minus,
  Plus,
  Printer,
  RectangleHorizontal,
  Save,
  ScanBarcode,
  Star,
  TestTube2,
  Trash2,
  Type,
} from 'lucide-react';
import { money, mutate, request, send } from '../api';
import { Empty, ErrorPanel, PageLoading, useUI } from '../ui';
import { useResource } from '../useResource';
import { PageHeading, useRole } from './shared';

export type LabelField =
  | 'custom'
  | 'code'
  | 'name'
  | 'brandScale'
  | 'brand'
  | 'scale'
  | 'sticker'
  | 'mrp'
  | 'shop'
  | 'set';
export type LabelElement = {
  id: string;
  type: 'text' | 'barcode' | 'line' | 'box' | 'image';
  field?: LabelField;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Custom text, or the words printed before a field ("MRP "). */
  text?: string;
  fontSize?: number;
  bold?: boolean;
  italic?: boolean;
  mono?: boolean;
  align?: 'left' | 'center' | 'right';
  border?: number;
  image?: string;
};
export type LabelTemplate = {
  id: string;
  name: string;
  widthMm: number;
  heightMm: number;
  elements: LabelElement[];
  isDefault: boolean;
  version: number;
};
export type LabelPiece = {
  code: string;
  name: string;
  brand: string;
  scale: string;
  stickerPricePaise: number | null;
  mrpPaise: number;
  piecesTotal: number;
};

const fieldNames: Record<LabelField, string> = {
  code: 'SKU number',
  name: 'Product name',
  brandScale: 'Brand · scale',
  brand: 'Brand',
  scale: 'Scale',
  sticker: 'Sticker price',
  mrp: 'MRP',
  shop: 'Shop name',
  set: 'Set of N',
  custom: 'Your own text',
};
const samplePiece: LabelPiece = {
  code: '1000123',
  name: 'Ferrari F80',
  brand: 'Bburago',
  scale: '1:64',
  stickerPricePaise: 89900,
  mrpPaise: 99900,
  piecesTotal: 1,
};

/** What a text element prints for one piece. */
export function fieldText(element: LabelElement, piece: LabelPiece): string {
  const prefix = element.field === 'custom' ? '' : (element.text ?? '');
  const value = (() => {
    switch (element.field) {
      case 'code':
        return piece.code;
      case 'name':
        return piece.name;
      case 'brandScale':
        return [piece.brand, piece.scale].filter(Boolean).join(' · ');
      case 'brand':
        return piece.brand;
      case 'scale':
        return piece.scale;
      case 'sticker':
        return piece.stickerPricePaise === null ? '' : money(piece.stickerPricePaise);
      case 'mrp':
        return money(piece.mrpPaise);
      case 'shop':
        return 'TINY KARS';
      case 'set':
        return piece.piecesTotal > 1 ? `Set of ${piece.piecesTotal}` : '';
      default:
        return element.text ?? '';
    }
  })();
  return value ? `${prefix}${value}` : '';
}

/** Code 128 barcode drawn in the browser, stretched to its box so it prints at the set size. */
function BarcodeBox({ code }: { code: string }) {
  const svg = useMemo(() => {
    try {
      // Stretched evenly: every bar keeps its proportion, so it still scans.
      return bwipjs
        .toSVG({ bcid: 'code128', text: code, scale: 2, height: 10, paddingwidth: 0 })
        .replace('<svg ', '<svg preserveAspectRatio="none" ');
    } catch {
      return '';
    }
  }, [code]);
  return (
    <span
      className="label-barcode"
      role="img"
      aria-label={`Barcode ${code}`}
      // The SVG comes from the barcode library for our own short code, not from user HTML.
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

/** One label at its real size in millimetres: the same drawing on screen and on paper. */
export function LabelView({
  template,
  piece,
  test = false,
  selected,
  onPointerDown,
}: {
  template: Pick<LabelTemplate, 'widthMm' | 'heightMm' | 'elements'>;
  piece: LabelPiece;
  test?: boolean;
  selected?: string | null;
  onPointerDown?: (
    event: ReactPointerEvent,
    element: LabelElement,
    mode: 'move' | 'resize',
  ) => void;
}) {
  return (
    <div
      className={`label ${test ? 'label-test' : ''}`}
      style={{ width: `${template.widthMm}mm`, height: `${template.heightMm}mm` }}
    >
      {template.elements.map((element) => {
        const style = {
          left: `${element.x}mm`,
          top: `${element.y}mm`,
          width: `${element.w}mm`,
          height: `${element.h}mm`,
        };
        const editing = Boolean(onPointerDown);
        let body: React.ReactNode = null;
        if (element.type === 'barcode') body = <BarcodeBox code={piece.code} />;
        else if (element.type === 'image' && element.image)
          body = <img src={element.image} alt="" className="label-image" />;
        else if (element.type === 'line') body = <span className="label-line" />;
        else if (element.type === 'text') {
          const text = fieldText(element, piece);
          body = (
            <span
              className="label-text"
              style={{
                fontSize: `${element.fontSize ?? 7}pt`,
                fontWeight: element.bold ? 700 : 400,
                fontStyle: element.italic ? 'italic' : 'normal',
                fontFamily: element.mono ? "'Courier New', monospace" : undefined,
                justifyContent:
                  element.align === 'left'
                    ? 'flex-start'
                    : element.align === 'right'
                      ? 'flex-end'
                      : 'center',
                textAlign: element.align ?? 'center',
              }}
            >
              {text || (editing ? `[${fieldNames[element.field ?? 'custom']}]` : '')}
            </span>
          );
        }
        return (
          <div
            key={element.id}
            className={`label-el label-el-${element.type} ${selected === element.id ? 'label-el-selected' : ''}`}
            style={{
              ...style,
              ...(element.type === 'box'
                ? { border: `${element.border ?? 0.3}mm solid #000` }
                : {}),
            }}
            onPointerDown={editing ? (event) => onPointerDown!(event, element, 'move') : undefined}
          >
            {body}
            {editing && selected === element.id && (
              <span
                className="label-resize"
                aria-hidden="true"
                onPointerDown={(event) => {
                  event.stopPropagation();
                  onPointerDown!(event, element, 'resize');
                }}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

/** Label stock the shop can buy: thermal rolls (one label per page) and A4 sticker sheets. */
type Paper = {
  mode: 'roll' | 'sheet';
  columns: number;
  rows: number;
  top: number;
  left: number;
  gapX: number;
  gapY: number;
  startAt: number;
};
const sheetPresets: Record<string, Omit<Paper, 'mode' | 'startAt'> & { name: string }> = {
  'a4-24': {
    name: 'A4 · 24 labels (63.5 × 33.9 mm)',
    columns: 3,
    rows: 8,
    top: 13.1,
    left: 7.2,
    gapX: 2.5,
    gapY: 0,
  },
  'a4-40': {
    name: 'A4 · 40 labels (52.5 × 29.7 mm)',
    columns: 4,
    rows: 10,
    top: 0,
    left: 0,
    gapX: 0,
    gapY: 0,
  },
  'a4-65': {
    name: 'A4 · 65 labels (38.1 × 21.2 mm)',
    columns: 5,
    rows: 13,
    top: 10.7,
    left: 4.7,
    gapX: 2.5,
    gapY: 0,
  },
};
const paperKey = 'tinykars-label-paper';
const defaultPaper: Paper = { mode: 'roll', ...sheetPresets['a4-24'], startAt: 1 };
function loadPaper(): Paper {
  try {
    const saved = JSON.parse(localStorage.getItem(paperKey) || 'null') as Partial<Paper> | null;
    if (saved && (saved.mode === 'roll' || saved.mode === 'sheet'))
      return { ...defaultPaper, ...saved, startAt: 1 };
  } catch {
    // Fall back to the defaults.
  }
  return defaultPaper;
}

export function LabelsPage() {
  const { superAdmin } = useRole();
  const [tab, setTab] = useState<'print' | 'design'>('print');
  // Kept here so the chosen design survives the list reloading after a save or copy.
  const [designId, setDesignId] = useState('');
  const templates = useResource<{ items: LabelTemplate[] }>('/admin/label-templates');
  return (
    <>
      <PageHeading title="LABELS." />
      <div className="collection-tabs" role="tablist" aria-label="Label views">
        <button
          role="tab"
          aria-selected={tab === 'print'}
          className={tab === 'print' ? 'active' : ''}
          onClick={() => setTab('print')}
        >
          Print labels
        </button>
        {superAdmin && (
          <button
            role="tab"
            aria-selected={tab === 'design'}
            className={tab === 'design' ? 'active' : ''}
            onClick={() => setTab('design')}
          >
            Design labels
          </button>
        )}
      </div>
      {templates.error ? (
        <ErrorPanel error={templates.error} retry={templates.reload} />
      ) : !templates.data ? (
        <PageLoading label="Loading label designs…" />
      ) : tab === 'print' ? (
        <PrintLabels templates={templates.data.items} />
      ) : (
        <DesignLabels
          templates={templates.data.items}
          reload={templates.reload}
          currentId={designId}
          setCurrentId={setDesignId}
        />
      )}
    </>
  );
}

function PrintLabels({ templates }: { templates: LabelTemplate[] }) {
  const [params] = useSearchParams();
  const [templateId, setTemplateId] = useState(
    () => templates.find((template) => template.isDefault)?.id ?? templates[0]?.id ?? '',
  );
  const template = templates.find((item) => item.id === templateId) ?? templates[0];
  const [pieces, setPieces] = useState<(LabelPiece & { copies: number })[]>([]);
  const [scan, setScan] = useState('');
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [paper, setPaper] = useState<Paper>(loadPaper);
  const [printing, setPrinting] = useState<'labels' | 'test' | null>(null);
  const scanRef = useRef<HTMLInputElement>(null);
  useEffect(() => localStorage.setItem(paperKey, JSON.stringify(paper)), [paper]);

  async function addCodes(query: string) {
    try {
      const result = await request<{ items: LabelPiece[]; unknown: string[] }>(
        `/admin/label-pieces?${query}`,
      );
      setPieces((current) => {
        const have = new Set(current.map((piece) => piece.code));
        return [
          ...current,
          ...result.items
            .filter((piece) => !have.has(piece.code))
            .map((p) => ({ ...p, copies: 1 })),
        ];
      });
      setFeedback(
        result.unknown.length
          ? { ok: false, text: `Not found: ${result.unknown.join(', ')}` }
          : {
              ok: true,
              text: `${result.items.length} label${result.items.length === 1 ? '' : 's'} added.`,
            },
      );
    } catch (reason) {
      setFeedback({ ok: false, text: (reason as Error).message });
    }
  }
  // SKUs ticked on the stock sheet or a stock in arrive as ?codes=, models from the grid as ?products=.
  useEffect(() => {
    const codes = params.get('codes');
    const products = params.get('products');
    if (!codes && !products) return;
    const query = new URLSearchParams();
    if (codes) query.set('codes', codes);
    if (products) query.set('products', products);
    void addCodes(query.toString());
  }, [params]);

  function scanned() {
    const codes = scan
      .split(/[\s,]+/)
      .map((code) => code.trim())
      .filter(Boolean);
    setScan('');
    if (codes.length) void addCodes(`codes=${encodeURIComponent(codes.join(','))}`);
    scanRef.current?.focus();
  }

  const labels = pieces.flatMap((piece) =>
    Array.from({ length: piece.copies }, (_, index) => ({ key: `${piece.code}-${index}`, piece })),
  );
  const perSheet = paper.columns * paper.rows;
  const blanks =
    paper.mode === 'sheet' ? Math.min(Math.max(0, paper.startAt - 1), perSheet - 1) : 0;
  const printable =
    printing === 'test' ? [{ key: 'test', piece: labels[0]?.piece ?? samplePiece }] : labels;
  const sequence = [...Array.from({ length: blanks }, () => null), ...printable];
  const sheets: (typeof sequence)[] = [];
  for (let at = 0; at < sequence.length; at += perSheet)
    sheets.push(sequence.slice(at, at + perSheet));

  // The browser prints exactly the label size on a roll printer, or an A4 page of stickers.
  useEffect(() => {
    if (!printing || !template) return;
    const style = document.createElement('style');
    style.textContent =
      paper.mode === 'sheet'
        ? '@page { size: 210mm 297mm; margin: 0 }'
        : `@page { size: ${template.widthMm}mm ${template.heightMm}mm; margin: 0 }`;
    document.head.appendChild(style);
    const done = () => setPrinting(null);
    window.addEventListener('afterprint', done, { once: true });
    const timer = window.setTimeout(() => window.print(), 50);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('afterprint', done);
      style.remove();
    };
  }, [printing, paper.mode, template]);

  if (!template)
    return (
      <Empty
        title="No label design yet"
        detail="The super admin can create one under Design labels."
      />
    );
  const previewScale = Math.min(2, 80 / template.widthMm, 60 / template.heightMm);
  const setNumber = (key: keyof Paper, value: string) =>
    setPaper((current) => ({ ...current, [key]: Number(value) || 0 }));
  return (
    <div className="label-print-layout">
      <section className="panel">
        <h2>WHAT TO PRINT</h2>
        <div className="search-input">
          <ScanBarcode size={17} />
          <input
            ref={scanRef}
            aria-label="Scan or type SKUs"
            placeholder="Scan a label, or type SKUs (1000123, 1000124)"
            value={scan}
            onChange={(event) => setScan(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                scanned();
              }
            }}
          />
        </div>
        <p className="muted small-print">
          Tick pieces on the Stock sheet and press Print labels, or scan them here. Scanning a
          model&rsquo;s code adds every piece of it in stock.
        </p>
        {feedback && (
          <p className={feedback.ok ? 'form-success' : 'form-error'} role="status">
            {feedback.text}
          </p>
        )}
        {pieces.length ? (
          <div className="table-wrap">
            <table className="sheet">
              <thead>
                <tr>
                  <th>SKU</th>
                  <th>Product</th>
                  <th>Sticker</th>
                  <th>Copies</th>
                  <th>
                    <span className="sr-only">Remove</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {pieces.map((piece) => (
                  <tr key={piece.code}>
                    <td>
                      <b className="mono">{piece.code}</b>
                    </td>
                    <td>{piece.name}</td>
                    <td>
                      {piece.stickerPricePaise === null ? '—' : money(piece.stickerPricePaise)}
                    </td>
                    <td>
                      <span className="label-copies">
                        <button
                          className="icon-btn"
                          aria-label={`One copy fewer of ${piece.code}`}
                          onClick={() =>
                            setPieces((current) =>
                              current.map((item) =>
                                item.code === piece.code
                                  ? { ...item, copies: Math.max(1, item.copies - 1) }
                                  : item,
                              ),
                            )
                          }
                        >
                          <Minus size={14} />
                        </button>
                        {piece.copies}
                        <button
                          className="icon-btn"
                          aria-label={`One more copy of ${piece.code}`}
                          onClick={() =>
                            setPieces((current) =>
                              current.map((item) =>
                                item.code === piece.code
                                  ? { ...item, copies: Math.min(50, item.copies + 1) }
                                  : item,
                              ),
                            )
                          }
                        >
                          <Plus size={14} />
                        </button>
                      </span>
                    </td>
                    <td>
                      <button
                        className="icon-btn"
                        aria-label={`Remove ${piece.code}`}
                        onClick={() =>
                          setPieces((current) => current.filter((item) => item.code !== piece.code))
                        }
                      >
                        <Trash2 size={15} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty title="Nothing to print yet" detail="Scan or type the SKUs to label." />
        )}
      </section>
      <section className="panel">
        <h2>HOW TO PRINT</h2>
        <label>
          Label design
          <select value={template.id} onChange={(event) => setTemplateId(event.target.value)}>
            {templates.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name} ({item.widthMm} × {item.heightMm} mm)
                {item.isDefault ? ' · default' : ''}
              </option>
            ))}
          </select>
        </label>
        <label>
          Paper
          <select
            value={paper.mode}
            onChange={(event) =>
              setPaper((current) => ({ ...current, mode: event.target.value as Paper['mode'] }))
            }
          >
            <option value="roll">Label printer roll (one label per page)</option>
            <option value="sheet">A4 sticker sheet</option>
          </select>
        </label>
        {paper.mode === 'sheet' && (
          <div className="label-sheet-settings">
            <label className="label-sheet-preset">
              Sheet layout
              <select
                value=""
                onChange={(event) => {
                  const preset = sheetPresets[event.target.value];
                  if (preset) {
                    setPaper((current) => ({
                      ...current,
                      columns: preset.columns,
                      rows: preset.rows,
                      top: preset.top,
                      left: preset.left,
                      gapX: preset.gapX,
                      gapY: preset.gapY,
                    }));
                  }
                }}
              >
                <option value="">Choose a common sheet…</option>
                {Object.entries(sheetPresets).map(([id, preset]) => (
                  <option key={id} value={id}>
                    {preset.name}
                  </option>
                ))}
              </select>
            </label>
            {(
              [
                ['columns', 'Across'],
                ['rows', 'Down'],
                ['top', 'Top margin mm'],
                ['left', 'Left margin mm'],
                ['gapX', 'Gap across mm'],
                ['gapY', 'Gap down mm'],
                ['startAt', 'Start at label no.'],
              ] as [keyof Paper, string][]
            ).map(([key, label]) => (
              <label key={key}>
                {label}
                <input
                  inputMode="decimal"
                  value={String(paper[key])}
                  onChange={(event) => setNumber(key, event.target.value)}
                />
              </label>
            ))}
          </div>
        )}
        <div className="label-preview" aria-label="Label preview">
          {/* Enlarged (up to twice the real size) so small print can be checked first. */}
          <div
            style={{
              width: `${template.widthMm * previewScale}mm`,
              height: `${template.heightMm * previewScale}mm`,
            }}
          >
            <div style={{ transform: `scale(${previewScale})`, transformOrigin: 'top left' }}>
              <LabelView template={template} piece={labels[0]?.piece ?? samplePiece} />
            </div>
          </div>
        </div>
        <p className="muted">
          {labels.length} label{labels.length === 1 ? '' : 's'} · {template.widthMm} ×{' '}
          {template.heightMm} mm
          {paper.mode === 'sheet' && labels.length
            ? ` · ${sheets.length} sheet${sheets.length === 1 ? '' : 's'}`
            : ''}
        </p>
        <div className="cr-actions">
          <button className="btn" onClick={() => setPrinting('test')}>
            <TestTube2 size={16} /> Print one test label
          </button>
          <button
            className="btn btn-primary"
            disabled={!labels.length}
            onClick={() => setPrinting('labels')}
          >
            <Printer size={16} /> Print {labels.length || ''} label{labels.length === 1 ? '' : 's'}
          </button>
        </div>
      </section>
      {printing &&
        createPortal(
          <div
            className={`label-print ${paper.mode === 'sheet' ? 'label-print-sheet' : 'label-print-roll'}`}
          >
            {paper.mode === 'sheet'
              ? sheets.map((page, pageIndex) => (
                  <div className="label-page" key={pageIndex}>
                    {page.map((item, index) =>
                      item ? (
                        <div
                          key={item.key}
                          className="label-slot"
                          style={{
                            left: `${paper.left + (index % paper.columns) * (template.widthMm + paper.gapX)}mm`,
                            top: `${paper.top + Math.floor(index / paper.columns) * (template.heightMm + paper.gapY)}mm`,
                          }}
                        >
                          <LabelView
                            template={template}
                            piece={item.piece}
                            test={printing === 'test'}
                          />
                        </div>
                      ) : null,
                    )}
                  </div>
                ))
              : printable.map((item) => (
                  <LabelView
                    key={item.key}
                    template={template}
                    piece={item.piece}
                    test={printing === 'test'}
                  />
                ))}
          </div>,
          // Printed straight from the page body, so nothing else on the page takes up paper.
          document.body,
        )}
    </div>
  );
}

let elementCounter = 0;
const elementId = (type: string) => `${type}${Date.now().toString(36)}${++elementCounter}`;
const sizePresets: [string, number, number][] = [
  ['50 × 25 mm roll', 50, 25],
  ['38 × 25 mm roll', 38, 25],
  ['50 × 30 mm roll', 50, 30],
  ['63.5 × 33.9 mm (A4, 24)', 63.5, 33.9],
  ['52.5 × 29.7 mm (A4, 40)', 52.5, 29.7],
  ['38.1 × 21.2 mm (A4, 65)', 38.1, 21.2],
];
const round = (value: number) => Math.round(value * 10) / 10;
const snap = (value: number) => Math.round(value * 2) / 2;

/** Shrinks a logo to at most 400 px so a design stays small enough to save. */
function logoDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!/^image\/(png|jpeg)$/.test(file.type)) return reject(new Error('Use a PNG or JPG logo.'));
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, 400 / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      const data = canvas.toDataURL('image/png');
      if (data.length > 190000)
        reject(new Error('This logo is too detailed. Use a simpler image.'));
      else resolve(data);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('This image could not be opened.'));
    };
    img.src = url;
  });
}

function DesignLabels({
  templates,
  reload,
  currentId,
  setCurrentId,
}: {
  templates: LabelTemplate[];
  reload: () => void;
  currentId: string;
  setCurrentId: (id: string) => void;
}) {
  const ui = useUI();
  const { csrfToken } = useRole();
  const saved = templates.find((template) => template.id === currentId) ?? templates[0];
  const [draft, setDraft] = useState<LabelTemplate | null>(saved ?? null);
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const canvasRef = useRef<HTMLDivElement>(null);
  const logoRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    setDraft(saved ?? null);
    setSelected(null);
  }, [saved]);
  const dirty = Boolean(draft && saved && JSON.stringify(draft) !== JSON.stringify(saved));
  // Show the label large enough to work on: about 560 px wide on screen (1 mm = 96/25.4 px).
  const zoom = draft ? Math.min(8, 560 / ((draft.widthMm * 96) / 25.4)) : 3;
  const element = draft?.elements.find((item) => item.id === selected) ?? null;

  const change = (patch: Partial<LabelTemplate>) =>
    setDraft((current) => (current ? { ...current, ...patch } : current));
  const changeElement = (id: string, patch: Partial<LabelElement>) =>
    setDraft((current) =>
      current
        ? {
            ...current,
            elements: current.elements.map((item) =>
              item.id === id ? { ...item, ...patch } : item,
            ),
          }
        : current,
    );
  function add(next: Omit<LabelElement, 'id'>) {
    if (!draft) return;
    if (draft.elements.length >= 40) return ui.toast('A label can hold up to 40 things.', true);
    const id = elementId(next.type);
    change({ elements: [...draft.elements, { ...next, id }] });
    setSelected(id);
  }
  const addText = (field: LabelField) =>
    add({
      type: 'text',
      field,
      x: 1,
      y: 1,
      w: Math.min(30, (draft?.widthMm ?? 40) - 2),
      h: 4,
      fontSize: field === 'sticker' ? 10 : 7,
      bold: field !== 'brandScale',
      align: 'center',
      ...(field === 'custom' ? { text: 'Text' } : {}),
      ...(field === 'mrp' ? { text: 'MRP ' } : {}),
      ...(field === 'code' ? { mono: true } : {}),
    });

  /** Drags move an element or resize it from its corner, in 0.5 mm steps, inside the label. */
  function startDrag(event: ReactPointerEvent, target: LabelElement, mode: 'move' | 'resize') {
    if (!draft) return;
    event.preventDefault();
    setSelected(target.id);
    const pxPerMm = (96 / 25.4) * zoom;
    const start = { x: event.clientX, y: event.clientY };
    const origin = { ...target };
    const limits = { w: draft.widthMm, h: draft.heightMm };
    const move = (moveEvent: PointerEvent) => {
      const dx = (moveEvent.clientX - start.x) / pxPerMm;
      const dy = (moveEvent.clientY - start.y) / pxPerMm;
      if (mode === 'move')
        changeElement(target.id, {
          x: Math.min(Math.max(0, snap(origin.x + dx)), round(limits.w - origin.w)),
          y: Math.min(Math.max(0, snap(origin.y + dy)), round(limits.h - origin.h)),
        });
      else
        changeElement(target.id, {
          w: Math.min(Math.max(0.5, snap(origin.w + dx)), round(limits.w - origin.x)),
          h: Math.min(Math.max(0.5, snap(origin.h + dy)), round(limits.h - origin.y)),
        });
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }
  // Arrow keys nudge the selected element; Delete removes it.
  useEffect(() => {
    if (!element) return;
    function key(event: KeyboardEvent) {
      const tag = (event.target as HTMLElement).tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      const step = event.shiftKey ? 2 : 0.5;
      const moves: Record<string, [number, number]> = {
        ArrowLeft: [-step, 0],
        ArrowRight: [step, 0],
        ArrowUp: [0, -step],
        ArrowDown: [0, step],
      };
      if (moves[event.key]) {
        event.preventDefault();
        const [dx, dy] = moves[event.key];
        changeElement(element!.id, {
          x: Math.max(0, round(element!.x + dx)),
          y: Math.max(0, round(element!.y + dy)),
        });
      } else if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault();
        change({ elements: draft!.elements.filter((item) => item.id !== element!.id) });
        setSelected(null);
      }
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });

  async function save() {
    if (!draft) return;
    setBusy(true);
    const body = {
      name: draft.name.trim() || 'Label',
      widthMm: draft.widthMm,
      heightMm: draft.heightMm,
      elements: draft.elements,
      version: draft.version,
    };
    const ok = await ui.run(
      () => send('PUT', `/admin/label-templates/${draft.id}`, body, csrfToken),
      `“${body.name}” saved. Every laptop now prints this design.`,
    );
    setBusy(false);
    if (ok) reload();
  }
  async function create(copyOf?: LabelTemplate) {
    setBusy(true);
    try {
      const { template } = await mutate<{ template: LabelTemplate }>(
        '/admin/label-templates',
        copyOf
          ? {
              name: `${copyOf.name} copy`.slice(0, 60),
              widthMm: copyOf.widthMm,
              heightMm: copyOf.heightMm,
              elements: copyOf.elements,
            }
          : {
              name: 'New label',
              widthMm: 50,
              heightMm: 25,
              elements: [
                { id: 'barcode', type: 'barcode', field: 'code', x: 4, y: 3, w: 42, h: 12 },
              ],
            },
        csrfToken,
      );
      setCurrentId(template.id);
      reload();
    } catch (reason) {
      ui.toast((reason as Error).message, true);
    } finally {
      setBusy(false);
    }
  }
  async function makeDefault() {
    if (!draft) return;
    if (
      await ui.run(
        () => mutate(`/admin/label-templates/${draft.id}/default`, {}, csrfToken),
        `“${draft.name}” is now the default design.`,
      )
    )
      reload();
  }
  async function remove() {
    if (!draft) return;
    if (
      await ui.run(
        () => send('DELETE', `/admin/label-templates/${draft.id}`, undefined, csrfToken),
        `“${draft.name}” deleted.`,
      )
    ) {
      setCurrentId(templates.find((template) => template.id !== draft.id)?.id ?? '');
      reload();
    }
  }

  if (!draft)
    return (
      <Empty title="No label designs yet" detail="Create the first one.">
        <button className="btn btn-primary" onClick={() => void create()}>
          <Plus size={16} /> New design
        </button>
      </Empty>
    );
  return (
    <div className="label-design-layout">
      <aside className="panel label-design-list">
        <h2>DESIGNS</h2>
        <ul>
          {templates.map((template) => (
            <li key={template.id}>
              <button
                className={template.id === draft.id ? 'active' : ''}
                onClick={() => {
                  if (dirty && !window.confirm('Leave this design without saving your changes?'))
                    return;
                  setCurrentId(template.id);
                }}
              >
                {template.name}
                <small>
                  {template.widthMm} × {template.heightMm} mm
                  {template.isDefault ? ' · default' : ''}
                </small>
              </button>
            </li>
          ))}
        </ul>
        <div className="cr-actions">
          <button className="btn btn-small" disabled={busy} onClick={() => void create()}>
            <Plus size={14} /> New
          </button>
          <button className="btn btn-small" disabled={busy} onClick={() => void create(draft)}>
            <Copy size={14} /> Copy
          </button>
        </div>
        <div className="cr-actions">
          {!draft.isDefault && (
            <button className="btn btn-small" onClick={() => void makeDefault()}>
              <Star size={14} /> Make default
            </button>
          )}
          {!draft.isDefault && (
            <button className="btn btn-small" onClick={() => void remove()}>
              <Trash2 size={14} /> Delete
            </button>
          )}
        </div>
      </aside>
      <section className="panel label-design-canvas">
        <div className="label-design-top">
          <label>
            Design name
            <input
              value={draft.name}
              maxLength={60}
              onChange={(event) => change({ name: event.target.value })}
            />
          </label>
          <label>
            Width mm
            <input
              inputMode="decimal"
              value={draft.widthMm}
              onChange={(event) =>
                change({ widthMm: Math.min(300, Math.max(10, Number(event.target.value) || 10)) })
              }
            />
          </label>
          <label>
            Height mm
            <input
              inputMode="decimal"
              value={draft.heightMm}
              onChange={(event) =>
                change({ heightMm: Math.min(300, Math.max(10, Number(event.target.value) || 10)) })
              }
            />
          </label>
          <label>
            Common sizes
            <select
              value=""
              onChange={(event) => {
                const preset = sizePresets.find(([name]) => name === event.target.value);
                if (preset) change({ widthMm: preset[1], heightMm: preset[2] });
              }}
            >
              <option value="">Choose…</option>
              {sizePresets.map(([name]) => (
                <option key={name}>{name}</option>
              ))}
            </select>
          </label>
        </div>
        <div className="label-design-tools" role="toolbar" aria-label="Add to the label">
          <button
            className="btn btn-small"
            onClick={() =>
              add({
                type: 'barcode',
                field: 'code',
                x: 2,
                y: 2,
                w: Math.min(40, draft.widthMm - 4),
                h: 10,
              })
            }
          >
            <BarcodeIcon size={14} /> Barcode
          </button>
          <select
            aria-label="Add a text field"
            value=""
            onChange={(event) => event.target.value && addText(event.target.value as LabelField)}
          >
            <option value="">+ Text…</option>
            {(Object.keys(fieldNames) as LabelField[]).map((field) => (
              <option key={field} value={field}>
                {fieldNames[field]}
              </option>
            ))}
          </select>
          <button
            className="btn btn-small"
            onClick={() =>
              add({ type: 'line', x: 1, y: draft.heightMm / 2, w: draft.widthMm - 2, h: 0.3 })
            }
          >
            <Minus size={14} /> Line
          </button>
          <button
            className="btn btn-small"
            onClick={() =>
              add({
                type: 'box',
                x: 0.5,
                y: 0.5,
                w: draft.widthMm - 1,
                h: draft.heightMm - 1,
                border: 0.3,
              })
            }
          >
            <RectangleHorizontal size={14} /> Box
          </button>
          <button className="btn btn-small" onClick={() => logoRef.current?.click()}>
            <ImageIcon size={14} /> Logo
          </button>
          <input
            ref={logoRef}
            type="file"
            accept="image/png,image/jpeg"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (!file) return;
              void logoDataUrl(file).then(
                (image) => add({ type: 'image', x: 1, y: 1, w: 10, h: 10, image }),
                (reason: Error) => ui.toast(reason.message, true),
              );
            }}
          />
        </div>
        <div
          className="label-design-stage"
          ref={canvasRef}
          onPointerDown={(event) => {
            if (event.target === event.currentTarget) setSelected(null);
          }}
        >
          <div
            className="label-design-zoom"
            style={{
              width: `${draft.widthMm * zoom}mm`,
              height: `${draft.heightMm * zoom}mm`,
            }}
          >
            <div style={{ transform: `scale(${zoom})`, transformOrigin: 'top left' }}>
              <LabelView
                template={draft}
                piece={samplePiece}
                selected={selected}
                onPointerDown={startDrag}
              />
            </div>
          </div>
        </div>
        <p className="muted small-print">
          Drag to move, drag the corner to resize, arrow keys to nudge (Shift for bigger steps),
          Delete to remove. Shown with a sample car.
        </p>
        <div className="cr-actions">
          <button className="btn btn-primary" disabled={!dirty || busy} onClick={() => void save()}>
            <Save size={16} /> {dirty ? 'Save design' : 'Saved'}
          </button>
          {dirty && (
            <button className="btn" onClick={() => setDraft(saved)}>
              Undo changes
            </button>
          )}
        </div>
      </section>
      <aside className="panel label-design-props">
        <h2>
          {element
            ? element.type === 'text'
              ? fieldNames[element.field ?? 'custom']
              : element.type.toUpperCase()
            : 'SELECT SOMETHING'}
        </h2>
        {element ? (
          <>
            <div className="label-prop-grid">
              {(['x', 'y', 'w', 'h'] as const).map((key) => (
                <label key={key}>
                  {{ x: 'Left mm', y: 'Top mm', w: 'Width mm', h: 'Height mm' }[key]}
                  <input
                    inputMode="decimal"
                    value={element[key]}
                    onChange={(event) =>
                      changeElement(element.id, {
                        [key]: Math.min(
                          300,
                          Math.max(
                            key === 'w' || key === 'h' ? 0.2 : 0,
                            Number(event.target.value) || 0,
                          ),
                        ),
                      })
                    }
                  />
                </label>
              ))}
            </div>
            {element.type === 'text' && (
              <>
                <label>
                  Shows
                  <select
                    value={element.field ?? 'custom'}
                    onChange={(event) =>
                      changeElement(element.id, { field: event.target.value as LabelField })
                    }
                  >
                    {(Object.keys(fieldNames) as LabelField[]).map((field) => (
                      <option key={field} value={field}>
                        {fieldNames[field]}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {element.field === 'custom' ? 'Text' : 'Words before it'}
                  <input
                    value={element.text ?? ''}
                    maxLength={120}
                    onChange={(event) => changeElement(element.id, { text: event.target.value })}
                  />
                </label>
                <label>
                  Font size (pt)
                  <input
                    inputMode="decimal"
                    value={element.fontSize ?? 7}
                    onChange={(event) =>
                      changeElement(element.id, {
                        fontSize: Math.min(72, Math.max(4, Number(event.target.value) || 7)),
                      })
                    }
                  />
                </label>
                <div className="label-prop-toggles">
                  {(['bold', 'italic', 'mono'] as const).map((key) => (
                    <label key={key} className="check-row">
                      <input
                        type="checkbox"
                        checked={Boolean(element[key])}
                        onChange={(event) =>
                          changeElement(element.id, { [key]: event.target.checked })
                        }
                      />
                      {{ bold: 'Bold', italic: 'Italic', mono: 'Typewriter' }[key]}
                    </label>
                  ))}
                </div>
                <label>
                  Align
                  <select
                    value={element.align ?? 'center'}
                    onChange={(event) =>
                      changeElement(element.id, {
                        align: event.target.value as LabelElement['align'],
                      })
                    }
                  >
                    <option value="left">Left</option>
                    <option value="center">Centre</option>
                    <option value="right">Right</option>
                  </select>
                </label>
              </>
            )}
            {element.type === 'box' && (
              <label>
                Border mm
                <input
                  inputMode="decimal"
                  value={element.border ?? 0.3}
                  onChange={(event) =>
                    changeElement(element.id, {
                      border: Math.min(3, Math.max(0, Number(event.target.value) || 0)),
                    })
                  }
                />
              </label>
            )}
            <button
              className="btn btn-small"
              onClick={() => {
                change({ elements: draft.elements.filter((item) => item.id !== element.id) });
                setSelected(null);
              }}
            >
              <Trash2 size={14} /> Remove
            </button>
          </>
        ) : (
          <p className="muted">
            Click something on the label to change its size, text or font. Add more with the buttons
            above the label.
          </p>
        )}
        <div className="label-type-legend">
          <Type size={14} /> Text fields fill in from each piece when printing.
        </div>
      </aside>
    </div>
  );
}
