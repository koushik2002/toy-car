import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { send, request } from '../api';
import { useRole } from './shared';
import type { LabelLayout } from './Settings';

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
    brand: layout.brand,
    website: layout.website,
    social: layout.social,
    width_mm: layout.width_mm,
    height_mm: layout.height_mm,
    elements: layout.elements ?? null,
  };
}
export function LabelDesigner({
  layout,
  onChange,
  onWarning,
  onTemplate,
}: {
  layout: LabelLayout;
  onChange: (value: LabelLayout) => void;
  onWarning: (text: string) => void;
  onTemplate: (name: string) => void;
}) {
  const { csrfToken } = useRole();
  const [selected, select] = useState(0),
    [kind, setKind] = useState<LabelElement['kind']>('text');
  const [preview, setPreview] = useState(''),
    [warning, setWarning] = useState(''),
    [name, setName] = useState('');
  const [saved, setSaved] = useState<{ id: string; name: string; layout: LabelLayout }[]>([]);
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
  const item = elements[selected];
  useEffect(() => {
    void request<{ items: typeof saved }>('/admin/label-templates').then(
      (r) => setSaved(r.items),
      () => {},
    );
  }, []);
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
  function update(changes: Partial<LabelElement>) {
    commit({
      ...layout,
      elements: elements.map((e, i) => (i === selected ? { ...e, ...changes } : e)),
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
  return (
    <section className="label-designer">
      <h3>Live label preview</h3>
      <p className="muted">Sample 100001 · Drag elements or enter exact positions below.</p>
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
      <div className="billing-actions">
        {!layout.elements && (
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              commit({ ...layout, elements: starter() });
              select(0);
            }}
          >
            Customize layout
          </button>
        )}
        <button type="button" className="btn btn-small" disabled={!past.length} onClick={undo}>
          Undo
        </button>
        <button type="button" className="btn btn-small" disabled={!future.length} onClick={redo}>
          Redo
        </button>
        <button
          type="button"
          className="btn btn-small"
          onClick={() => {
            commit({ ...layout, elements: starter() });
            select(0);
          }}
        >
          Reset layout
        </button>
      </div>
      {layout.elements && (
        <>
          <div className="billing-field-grid">
            <label>
              Add element
              <select
                value={kind}
                onChange={(e) => setKind(e.target.value as LabelElement['kind'])}
              >
                {kinds.map((k) => (
                  <option key={k}>{k}</option>
                ))}
              </select>
            </label>
            <button
              className="btn"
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
              Add element
            </button>
            <label>
              Edit element
              <select value={selected} onChange={(e) => select(Number(e.target.value))}>
                {elements.map((e, i) => (
                  <option key={i} value={i}>
                    {i + 1}. {e.kind}
                  </option>
                ))}
              </select>
            </label>
            <button
              className="btn"
              type="button"
              disabled={!item || item.kind === 'barcode'}
              onClick={() => {
                commit({ ...layout, elements: elements.filter((_, i) => i !== selected) });
                select(Math.max(0, selected - 1));
              }}
            >
              Remove chosen element
            </button>
          </div>
          {item && (
            <div className="billing-field-grid">
              {item.kind === 'text' && (
                <label>
                  Custom text
                  <input
                    value={item.text}
                    maxLength={160}
                    onChange={(e) => update({ text: e.target.value })}
                  />
                </label>
              )}
              {(['x', 'y', 'width', 'height', 'fontSize'] as const).map((key) => (
                <label key={key}>
                  {
                    {
                      x: 'Left',
                      y: 'Top',
                      width: 'Width',
                      height: 'Height',
                      fontSize: 'Text size',
                    }[key]
                  }
                  <input
                    type="number"
                    min={key === 'x' || key === 'y' ? 0 : key === 'fontSize' ? 8 : 10}
                    max={key === 'fontSize' ? 72 : key === 'y' || key === 'height' ? 250 : 500}
                    value={item[key]}
                    onChange={(e) => update({ [key]: Number(e.target.value) })}
                  />
                </label>
              ))}
              <label>
                Font
                <select
                  value={item.font}
                  onChange={(e) => update({ font: e.target.value as LabelElement['font'] })}
                >
                  {['Arial', 'Georgia', 'Courier New'].map((font) => (
                    <option key={font}>{font}</option>
                  ))}
                </select>
              </label>
              <label>
                Alignment
                <select
                  value={item.align}
                  onChange={(e) => update({ align: e.target.value as LabelElement['align'] })}
                >
                  <option value="start">Left</option>
                  <option value="middle">Centre</option>
                  <option value="end">Right</option>
                </select>
              </label>
              <label>
                Rotation
                <select
                  value={item.rotation}
                  onChange={(e) => update({ rotation: Number(e.target.value) })}
                >
                  {[0, 90, 180, 270].map((r) => (
                    <option key={r}>{r}</option>
                  ))}
                </select>
              </label>
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={item.bold}
                  onChange={(e) => update({ bold: e.target.checked })}
                />
                Bold
              </label>
            </div>
          )}
        </>
      )}
      <div className="billing-field-grid">
        <label>
          Save as template (optional)
          <input
            value={name}
            maxLength={100}
            onChange={(e) => {
              setName(e.target.value);
              onTemplate(e.target.value);
            }}
            placeholder="e.g. 50 mm thermal"
          />
        </label>
        <label>
          Load saved template
          <select
            defaultValue=""
            onChange={(e) => {
              const found = saved.find((t) => t.id === e.target.value);
              if (found) {
                commit(cleanLayout(found.layout));
                select(0);
              }
            }}
          >
            <option value="">Choose template</option>
            {saved.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </label>
      </div>
    </section>
  );
}
