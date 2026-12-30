import { LabelNumber } from './LabelNumber';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useSearchParams } from 'react-router-dom';
import { Eye, Minus, Plus, Printer, ScanBarcode, TestTube2, Trash2 } from 'lucide-react';
import { money, request } from '../api';
import { Empty, ErrorPanel, Modal, PageLoading } from '../ui';
import { useResource } from '../useResource';
import { PageHeading, useRole } from './shared';
import { LabelDesigner } from './LabelDesigner';
import { LabelView, samplePiece, type LabelPiece, type LabelTemplate } from './labelRender';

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
const sheetCount = (value: number | undefined, fallback: number) =>
  value !== undefined && Number.isInteger(value) && value >= 1 && value <= 50 ? value : fallback;
function loadPaper(): Paper {
  try {
    const saved = JSON.parse(localStorage.getItem(paperKey) || 'null') as Partial<Paper> | null;
    if (saved && (saved.mode === 'roll' || saved.mode === 'sheet'))
      return {
        ...defaultPaper,
        ...saved,
        columns: sheetCount(saved.columns, 3),
        rows: sheetCount(saved.rows, 8),
        startAt: 1,
      };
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
        <LabelDesigner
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
  const [previewing, setPreviewing] = useState(false);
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
    let cancelled = false;
    const images = document.querySelectorAll<HTMLImageElement>('.label-print img');
    void Promise.all(Array.from(images, (img) => img.decode())).then(
      () => {
        if (!cancelled) window.print();
      },
      () => {
        if (cancelled) return;
        done();
        setFeedback({
          ok: false,
          text: 'A label image failed to load. Check the logo before printing again.',
        });
      },
    );
    return () => {
      cancelled = true;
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
                      startAt: Math.min(current.startAt, preset.columns * preset.rows),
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
              ] as [Exclude<keyof Paper, 'mode'>, string][]
            ).map(([key, label]) => (
              <label key={key}>
                {label}
                <LabelNumber
                  value={paper[key]}
                  whole={['columns', 'rows', 'startAt'].includes(key)}
                  min={['columns', 'rows', 'startAt'].includes(key) ? 1 : 0}
                  max={key === 'startAt' ? perSheet : ['columns', 'rows'].includes(key) ? 50 : 300}
                  onValue={(value) =>
                    setPaper((current) => {
                      const next = { ...current, [key]: value };
                      next.startAt = Math.min(next.startAt, next.columns * next.rows);
                      return next;
                    })
                  }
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
          <button className="btn" disabled={!labels.length} onClick={() => setPreviewing(true)}>
            <Eye size={16} /> Print preview
          </button>
          <button className="btn" onClick={() => setPrinting('test')}>
            <TestTube2 size={16} /> Test print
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
      {previewing && (
        <Modal
          title={`Print preview · ${labels.length} label${labels.length === 1 ? '' : 's'} on ${
            paper.mode === 'sheet'
              ? `${sheets.length} A4 sheet${sheets.length === 1 ? '' : 's'}`
              : `${labels.length + blanks} roll page${labels.length === 1 ? '' : 's'}`
          }`}
          onClose={() => setPreviewing(false)}
          className="wide-modal"
        >
          <p className="muted">Exactly what will come out of the printer, page by page.</p>
          <div className={`label-preview-pages ${paper.mode === 'sheet' ? 'is-sheet' : 'is-roll'}`}>
            <LabelPages template={template} paper={paper} sheets={sheets} test={false} numbered />
          </div>
          <div className="cr-editor-actions">
            <button type="button" className="btn" onClick={() => setPreviewing(false)}>
              Close
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                setPreviewing(false);
                setPrinting('labels');
              }}
            >
              <Printer size={16} /> Print {labels.length} label{labels.length === 1 ? '' : 's'}
            </button>
          </div>
        </Modal>
      )}
      {printing &&
        createPortal(
          <div
            className={`label-print ${paper.mode === 'sheet' ? 'label-print-sheet' : 'label-print-roll'}`}
          >
            <LabelPages
              template={template}
              paper={paper}
              sheets={sheets}
              test={printing === 'test'}
            />
          </div>,
          // Printed straight from the page body, so nothing else on the page takes up paper.
          document.body,
        )}
    </div>
  );
}

/** The printed pages: one label per page on a roll, or the A4 sticker-sheet layout. */
function LabelPages({
  template,
  paper,
  sheets,
  test,
  numbered = false,
}: {
  template: LabelTemplate;
  paper: Paper;
  sheets: ({ key: string; piece: LabelPiece } | null)[][];
  test: boolean;
  numbered?: boolean;
}) {
  if (paper.mode === 'sheet')
    return (
      <>
        {sheets.map((page, pageIndex) => (
          <div
            className="label-page"
            key={pageIndex}
            data-page={numbered ? `Sheet ${pageIndex + 1}` : undefined}
          >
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
                  <LabelView template={template} piece={item.piece} test={test} />
                </div>
              ) : null,
            )}
          </div>
        ))}
      </>
    );
  const items = sheets
    .flat()
    .filter((item): item is { key: string; piece: LabelPiece } => item !== null);
  return (
    <>
      {items.map((item, index) =>
        numbered ? (
          <div className="label-roll-page" key={item.key} data-page={`Page ${index + 1}`}>
            <LabelView template={template} piece={item.piece} test={test} />
          </div>
        ) : (
          <LabelView key={item.key} template={template} piece={item.piece} test={test} />
        ),
      )}
    </>
  );
}
