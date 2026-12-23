import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { Plus, Redo2, RotateCcw, Undo2, X } from 'lucide-react';
import { send } from '../api';
import { useRole } from './shared';
import './products.css';
import './labels.css';

export type LabelLayout = {
  brand: string;
  website: string;
  social: string;
  width_mm: number;
  height_mm: number;
  elements?: LabelElement[] | null;
};

export type LabelElement = {
  kind:
    | 'barcode'
    | 'serial'
    | 'logo'
    | 'brand'
    | 'website'
    | 'social'
    | 'name'
    | 'sku'
    | 'series'
    | 'price'
    | 'sticker'
    | 'text';
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  fontSize: number;
  font: 'Arial' | 'Georgia' | 'Courier New';
  bold: boolean;
  align: 'start' | 'middle' | 'end';
  rotation: number;
};
const kinds: LabelElement['kind'][] = [
  'barcode',
  'serial',
  'logo',
  'brand',
  'website',
  'social',
  'name',
  'sku',
  'series',
  'price',
  'sticker',
  'text',
];
const element = (
  kind: LabelElement['kind'],
  x = 20,
  y = 20,
  width = 200,
  height = 35,
): LabelElement => ({
  kind,
  text: 'Text',
  x,
  y,
  width,
  height,
  fontSize: 20,
  font: 'Arial',
  bold: false,
  align: 'start',
  rotation: 0,
});
const starter = () => [
  element('logo', 15, 8, 95, 65),
  { ...element('brand', 120, 8, 360, 34), bold: true, fontSize: 25 },
  { ...element('website', 120, 43, 360, 28), fontSize: 18 },
  element('barcode', 25, 76, 450, 125),
  { ...element('serial', 25, 210, 450, 32), bold: true, align: 'middle' as const, fontSize: 24 },
];
export function cleanLayout(layout: LabelLayout): LabelLayout {
  return {
    brand: layout.brand.trim(),
    website: layout.website.trim(),
    social: layout.social.trim(),
    width_mm: layout.width_mm,
    height_mm: layout.height_mm,
    elements: layout.elements ?? null,
  };
}
const kindLabel: Record<LabelElement['kind'], string> = {
  barcode: 'Barcode',
  serial: 'Barcode number',
  logo: 'Logo',
  brand: 'Brand',
  website: 'Website',
  social: 'Social line',
  name: 'Model name',
  sku: 'SKU',
  series: 'Series',
  price: 'Price',
  sticker: 'MRP sticker',
  text: 'Custom text',
};
const numberFields = [
  ['x', 'Left', 0, 500],
  ['y', 'Top', 0, 250],
  ['width', 'Width', 10, 500],
  ['height', 'Height', 10, 250],
  ['fontSize', 'Text size', 8, 72],
] as const;

export function LabelDesigner({
  layout,
  onChange,
  onWarning,
}: {
  layout: LabelLayout;
  onChange: (value: LabelLayout) => void;
  onWarning: (text: string) => void;
}) {
  const { csrfToken } = useRole();
  const [selected, select] = useState(0),
    [kind, setKind] = useState<LabelElement['kind']>('text');
  const [preview, setPreview] = useState(''),
    [warning, setWarning] = useState('');
  const [past, setPast] = useState<LabelLayout[]>([]),
    [future, setFuture] = useState<LabelLayout[]>([]);
  const stage = useRef<HTMLDivElement>(null);
  const drag = useRef<{
    index: number;
    startX: number;
    startY: number;
    x: number;
    y: number;
    before: LabelLayout;
  } | null>(null);
  const elements = layout.elements ?? [];
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const next = cleanLayout(layout);
      void send<{ svg: string; warning: string }>(
        'POST',
        '/admin/label-preview',
        next,
        csrfToken,
      ).then(
        (result) => {
          if (cancelled) return;
          setPreview('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(result.svg));
          setWarning(result.warning);
          onWarning(result.warning);
        },
        (error) => {
          if (!cancelled) {
            setWarning(error.message);
            onWarning(error.message);
          }
        },
      );
    }, 180);
    let cancelled = false;
    onWarning('Updating preview…');
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [layout, csrfToken, onWarning]);
  function commit(next: LabelLayout) {
    setPast((previous) => [...previous.slice(-29), layout]);
    setFuture([]);
    onChange(next);
  }
  function update(index: number, changes: Partial<LabelElement>) {
    commit({
      ...layout,
      elements: elements.map((e, i) => (i === index ? { ...e, ...changes } : e)),
    });
  }
  function undo() {
    const previous = past.at(-1);
    if (!previous) return;
    setPast(past.slice(0, -1));
    setFuture([layout, ...future]);
    onChange(previous);
    select(0);
  }
  function redo() {
    if (!future[0]) return;
    setPast([...past, layout]);
    onChange(future[0]);
    setFuture(future.slice(1));
    select(0);
  }
  function reset() {
    commit({ ...layout, elements: starter() });
    select(0);
  }
  function startDrag(event: PointerEvent<HTMLButtonElement>, index: number) {
    select(index);
    const e = elements[index];
    if (!e) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = {
      index,
      startX: event.clientX,
      startY: event.clientY,
      x: e.x,
      y: e.y,
      before: layout,
    };
  }
  function move(event: PointerEvent<HTMLButtonElement>) {
    const current = drag.current,
      rect = stage.current?.getBoundingClientRect();
    if (!current || !rect) return;
    const e = elements[current.index];
    if (!e) return;
    const x = Math.round(
      Math.max(
        0,
        Math.min(500 - e.width, current.x + ((event.clientX - current.startX) * 500) / rect.width),
      ),
    );
    const y = Math.round(
      Math.max(
        0,
        Math.min(
          250 - e.height,
          current.y + ((event.clientY - current.startY) * 250) / rect.height,
        ),
      ),
    );
    onChange({
      ...layout,
      elements: elements.map((value, index) =>
        index === current.index ? { ...value, x, y } : value,
      ),
    });
  }
  function endDrag() {
    if (drag.current) {
      const before = drag.current.before;
      setPast((previous) => [...previous.slice(-29), before]);
      setFuture([]);
      drag.current = null;
    }
  }
  const item = elements[selected];
  return (
    <section className="label-designer lbl-designer" aria-label="Label designer">
      <div className="lbl-designer-top">
        <div>
          <h3>Live label preview</h3>
          <p className="muted">Sample 100001 · Drag an element, or type exact positions below.</p>
        </div>
        <div className="lbl-designer-tools">
          <button type="button" className="btn btn-small" disabled={!past.length} onClick={undo}>
            <Undo2 size={15} /> Undo
          </button>
          <button type="button" className="btn btn-small" disabled={!future.length} onClick={redo}>
            <Redo2 size={15} /> Redo
          </button>
          {layout.elements ? (
            <button type="button" className="btn btn-small" onClick={reset}>
              <RotateCcw size={15} /> Reset layout
            </button>
          ) : (
            <button type="button" className="btn btn-primary btn-small" onClick={reset}>
              Customize layout
            </button>
          )}
        </div>
      </div>
      <div className="lbl-stage-wrap">
        <div
          className="label-design-stage"
          ref={stage}
          style={{ aspectRatio: layout.width_mm + '/' + layout.height_mm }}
        >
          {preview && <img src={preview} alt="Sample label preview" />}
          {elements.map((e, index) => (
            <button
              type="button"
              aria-label={'Select ' + e.kind + ' ' + (index + 1)}
              key={index}
              className={index === selected ? 'selected' : ''}
              style={{
                left: e.x / 5 + '%',
                top: e.y / 2.5 + '%',
                width: e.width / 5 + '%',
                height: e.height / 2.5 + '%',
                transform: `rotate(${e.rotation}deg)`,
              }}
              onPointerDown={(event) => startDrag(event, index)}
              onPointerMove={move}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
              onClick={() => select(index)}
            />
          ))}
        </div>
        {warning && (
          <p role="alert" className="form-error">
            {warning}
          </p>
        )}
      </div>
      {layout.elements && (
        <div className="psheet lbl-elements">
          <div className="table-wrap product-sheet csheet">
            <table>
              <thead>
                <tr>
                  <th>#</th>
                  <th>Element</th>
                  {numberFields.map(([key, label]) => (
                    <th key={key} className="num">
                      {label}
                    </th>
                  ))}
                  <th>Font</th>
                  <th>Align</th>
                  <th>Rotate</th>
                  <th>Bold</th>
                  <th className="psheet-rowact">
                    <span className="psheet-sr">Delete</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {elements.map((e, index) => {
                  const name = `${kindLabel[e.kind]} ${index + 1}`;
                  return (
                    <tr
                      key={index}
                      className={index === selected ? 'lbl-picked' : undefined}
                      onFocus={() => select(index)}
                    >
                      <td>{index + 1}</td>
                      <td>
                        <b>{kindLabel[e.kind]}</b>
                        {e.kind === 'text' && (
                          <input
                            aria-label={`Text of ${name}`}
                            value={e.text}
                            maxLength={160}
                            placeholder="Custom text"
                            onChange={(event) => update(index, { text: event.target.value })}
                          />
                        )}
                      </td>
                      {numberFields.map(([key, label, min, max]) => (
                        <td key={key}>
                          <input
                            className="num"
                            type="number"
                            min={min}
                            max={max}
                            aria-label={`${label} of ${name}`}
                            value={e[key]}
                            onChange={(event) =>
                              update(index, { [key]: Number(event.target.value) })
                            }
                          />
                        </td>
                      ))}
                      <td>
                        <select
                          aria-label={`Font of ${name}`}
                          value={e.font}
                          onChange={(event) =>
                            update(index, { font: event.target.value as LabelElement['font'] })
                          }
                        >
                          {['Arial', 'Georgia', 'Courier New'].map((font) => (
                            <option key={font}>{font}</option>
                          ))}
                        </select>
                      </td>
                      <td>
                        <select
                          aria-label={`Alignment of ${name}`}
                          value={e.align}
                          onChange={(event) =>
                            update(index, { align: event.target.value as LabelElement['align'] })
                          }
                        >
                          <option value="start">Left</option>
                          <option value="middle">Centre</option>
                          <option value="end">Right</option>
                        </select>
                      </td>
                      <td>
                        <select
                          aria-label={`Rotation of ${name}`}
                          value={e.rotation}
                          onChange={(event) =>
                            update(index, { rotation: Number(event.target.value) })
                          }
                        >
                          {[0, 90, 180, 270].map((r) => (
                            <option key={r} value={r}>
                              {r}°
                            </option>
                          ))}
                        </select>
                      </td>
                      <td className="lbl-check">
                        <input
                          type="checkbox"
                          aria-label={`Bold ${name}`}
                          checked={e.bold}
                          onChange={(event) => update(index, { bold: event.target.checked })}
                        />
                      </td>
                      <td className="psheet-rowact">
                        {e.kind !== 'barcode' && (
                          <button
                            type="button"
                            className="icon-btn"
                            aria-label={`Remove ${name}`}
                            onClick={() => {
                              commit({
                                ...layout,
                                elements: elements.filter((_, i) => i !== index),
                              });
                              select(Math.max(0, index - 1));
                            }}
                          >
                            <X size={15} />
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="psheet-foot">
            <select
              aria-label="Element to add"
              value={kind}
              onChange={(e) => setKind(e.target.value as LabelElement['kind'])}
            >
              {kinds.map((k) => (
                <option key={k} value={k}>
                  {kindLabel[k]}
                </option>
              ))}
            </select>
            <button
              className="btn btn-small"
              type="button"
              disabled={
                elements.length >= 30 ||
                (kind === 'barcode' && elements.some((e) => e.kind === 'barcode'))
              }
              onClick={() => {
                commit({ ...layout, elements: [...elements, element(kind)] });
                select(elements.length);
              }}
            >
              <Plus size={15} /> Add row
            </button>
            <span className="muted">
              {item ? `Editing ${kindLabel[item.kind]} ${selected + 1}. ` : ''}
              The barcode is the one thing a label needs, so it cannot be removed.
            </span>
          </div>
        </div>
      )}
    </section>
  );
}
