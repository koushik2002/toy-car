import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import {
  AArrowDown,
  AArrowUp,
  AlignCenter,
  AlignLeft,
  AlignRight,
  Bold,
  BringToFront,
  Copy,
  Hash,
  Image,
  ImageUp,
  IndianRupee,
  Italic,
  ListRestart,
  Minus,
  Package,
  Plus,
  Redo2,
  RotateCcw,
  RotateCw,
  SendToBack,
  Square,
  Store,
  Tag,
  Trash2,
  Type,
  Undo2,
} from 'lucide-react';
import { apiBase } from '../api';

export type ElementType =
  'barcode' | 'code' | 'text' | 'shop' | 'product' | 'price' | 'mrp' | 'logo' | 'line' | 'box';
export type DesignElement = {
  id: string;
  type: ElementType;
  x: number;
  y: number;
  w: number;
  h: number;
  size: number;
  bold: boolean;
  italic?: boolean;
  align: 'left' | 'center' | 'right';
  rotate: 0 | 90 | 180 | 270;
  stroke?: number;
  text?: string;
  src?: string;
};
export type Design = { elements: DesignElement[] };
export type LabelData = { code: string; shop: string; product: string; price: string; mrp: string };

const names: Record<ElementType, string> = {
  barcode: 'Barcode',
  code: 'Barcode no.',
  text: 'Text',
  shop: 'Shop name',
  product: 'Product name',
  price: 'Price',
  mrp: 'MRP',
  logo: 'Logo',
  line: 'Line',
  box: 'Box',
};
const addButtons: [ElementType, ReactNode][] = [
  ['text', <Type key="i" size={15} />],
  ['logo', <Image key="i" size={15} />],
  ['shop', <Store key="i" size={15} />],
  ['product', <Package key="i" size={15} />],
  ['price', <IndianRupee key="i" size={15} />],
  ['mrp', <Tag key="i" size={15} />],
  ['code', <Hash key="i" size={15} />],
  ['line', <Minus key="i" size={15} />],
  ['box', <Square key="i" size={15} />],
];
const GRID = 0.5;
const LOGO_MAX = 300 * 1024;
const snap = (value: number) => Math.round(value / GRID) * GRID;
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
const fontFor = (h: number) => Math.max(4, Math.round((h / 0.3528) * 0.78 * 2) / 2);
const isText = (type: ElementType) => !['barcode', 'logo', 'line', 'box'].includes(type);
const isShape = (type: ElementType) => type === 'line' || type === 'box';
let counter = 0;
const newId = () => `e${Date.now().toString(36)}${(counter++).toString(36)}`;

/** A starting design that looks like the simple label: shop, barcode, number, product, price. */
export function defaultDesign(w: number, h: number): Design {
  const row = (type: ElementType, y: number, height: number, bold = false): DesignElement => ({
    id: type,
    type,
    x: 1,
    y: snap(y),
    w: w - 2,
    h: snap(height),
    size: fontFor(snap(height)),
    bold,
    align: 'center',
    rotate: 0,
  });
  return {
    elements: [
      row('shop', h * 0.02, h * 0.16, true),
      { ...row('barcode', h * 0.19, h * 0.42), x: snap(w * 0.08), w: w - 2 * snap(w * 0.08) },
      row('code', h * 0.61, h * 0.13),
      row('product', h * 0.74, h * 0.12),
      row('price', h * 0.86, h * 0.12, true),
    ],
  };
}

function Body({ el, data }: { el: DesignElement; data: LabelData }) {
  if (el.type === 'barcode')
    return (
      <img
        src={`${apiBase}/admin/barcode.svg?text=${encodeURIComponent(data.code)}`}
        alt={`Barcode ${data.code}`}
        draggable={false}
      />
    );
  if (el.type === 'logo') return <img src={el.src} alt="Logo" draggable={false} />;
  if (el.type === 'line') return <i className="bc-rule" />;
  if (el.type === 'box') return <i className="bc-frame" />;
  const text =
    el.type === 'code'
      ? data.code
      : el.type === 'text'
        ? (el.text ?? '')
        : el.type === 'shop'
          ? data.shop
          : el.type === 'product'
            ? data.product
            : el.type === 'price'
              ? data.price
              : data.mrp;
  return <span>{text}</span>;
}

function boxStyle(el: DesignElement): CSSProperties {
  const turned = el.rotate === 90 || el.rotate === 270;
  const iw = turned ? el.h : el.w;
  const ih = turned ? el.w : el.h;
  return {
    left: `calc(var(--mm) * ${el.x})`,
    top: `calc(var(--mm) * ${el.y})`,
    width: `calc(var(--mm) * ${el.w})`,
    height: `calc(var(--mm) * ${el.h})`,
    ['--inner-w' as string]: `calc(var(--mm) * ${iw})`,
    ['--inner-h' as string]: `calc(var(--mm) * ${ih})`,
    ['--rot' as string]: `${el.rotate}deg`,
    ['--fs' as string]: `calc(var(--mm) * ${el.size * 0.3528})`,
    ['--stroke' as string]: `calc(var(--mm) * ${el.stroke ?? 0.3})`,
    ['--rule-w' as string]: iw >= ih ? '100%' : `calc(var(--mm) * ${el.stroke ?? 0.3})`,
    ['--rule-h' as string]: iw >= ih ? `calc(var(--mm) * ${el.stroke ?? 0.3})` : '100%',
    fontWeight: el.bold ? 700 : 400,
    fontStyle: el.italic ? 'italic' : 'normal',
    justifyContent:
      el.align === 'left' ? 'flex-start' : el.align === 'right' ? 'flex-end' : 'center',
    textAlign: el.align,
  };
}

function Inner({ el, data }: { el: DesignElement; data: LabelData }) {
  const kind = isText(el.type) ? 'txt' : isShape(el.type) ? 'shape' : 'pic';
  return (
    <div className={`bc-el-inner bc-el-${kind}`}>
      <Body el={el} data={data} />
    </div>
  );
}

/** One printed label drawn from a saved design; --mm sets the scale (1mm when printing). */
export function DesignedLabel({
  design,
  data,
  w,
  h,
}: {
  design: Design;
  data: LabelData;
  w: number;
  h: number;
}) {
  return (
    <div
      className="bc-design"
      style={{ width: `calc(var(--mm) * ${w})`, height: `calc(var(--mm) * ${h})` }}
    >
      {design.elements.map((el) => (
        <div key={el.id} className="bc-el" style={boxStyle(el)}>
          <Inner el={el} data={data} />
        </div>
      ))}
    </div>
  );
}

function Tool({
  icon,
  label,
  onClick,
  disabled,
  pressed,
}: {
  icon: ReactNode;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  pressed?: boolean;
}) {
  return (
    <button
      type="button"
      className="bc-tool"
      disabled={disabled}
      aria-pressed={pressed}
      onClick={onClick}
    >
      {icon}
      <span>{label}</span>
    </button>
  );
}

/** A small label design app: add elements, drag and resize them, and edit the selected one. */
export function BarcodeDesigner({
  design,
  w,
  h,
  data,
  onChange,
}: {
  design: Design;
  w: number;
  h: number;
  data: LabelData;
  onChange: (design: Design) => void;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const replacing = useRef(false);
  const drag = useRef<{
    id: string;
    mode: 'move' | 'size';
    x: number;
    y: number;
    start: DesignElement;
    moved: boolean;
  } | null>(null);
  const past = useRef<Design[]>([]);
  const future = useRef<Design[]>([]);
  const lastKey = useRef<{ key: string; at: number } | null>(null);
  const [, setHistoryTick] = useState(0);
  const [scale, setScale] = useState(10);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState('');
  const current = design.elements.find((e) => e.id === selected) ?? null;

  useEffect(() => {
    const node = wrap.current;
    if (!node) return;
    const fit = () => setScale(clamp((node.clientWidth - 30) / w, 3, 12));
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(node);
    return () => observer.disconnect();
  }, [w]);

  /** Every change goes through here, so Undo can step back. Typing in one field counts once. */
  function commit(next: Design, key?: string) {
    const now = Date.now();
    const same = key && lastKey.current?.key === key && now - lastKey.current.at < 1200;
    if (!same) {
      past.current = [...past.current.slice(-49), design];
      future.current = [];
    }
    lastKey.current = key ? { key, at: now } : null;
    onChange(next);
    setHistoryTick((n) => n + 1);
  }
  function undo() {
    const previous = past.current.pop();
    if (!previous) return;
    future.current.push(design);
    lastKey.current = null;
    onChange(previous);
    setHistoryTick((n) => n + 1);
  }
  function redo() {
    const next = future.current.pop();
    if (!next) return;
    past.current.push(design);
    lastKey.current = null;
    onChange(next);
    setHistoryTick((n) => n + 1);
  }

  const fit = (e: DesignElement): DesignElement => {
    const next = { ...e };
    next.w = clamp(next.w, 1, w);
    next.h = clamp(next.h, 1, h);
    next.x = clamp(next.x, 0, w - next.w);
    next.y = clamp(next.y, 0, h - next.h);
    return next;
  };
  const patched = (id: string, patch: Partial<DesignElement>): Design => ({
    elements: design.elements.map((e) => (e.id === id ? fit({ ...e, ...patch }) : e)),
  });
  const edit = (patch: Partial<DesignElement>, key?: string) =>
    current && commit(patched(current.id, patch), key && `${current.id}:${key}`);

  function add(type: ElementType, src?: string) {
    const size =
      type === 'logo'
        ? { w: Math.min(8, w - 2), h: Math.min(8, h - 2) }
        : type === 'line'
          ? { w: Math.min(30, w - 2), h: 1 }
          : type === 'box'
            ? { w: Math.min(30, w - 2), h: Math.min(12, h - 2) }
            : { w: Math.min(24, w - 2), h: 4 };
    const el: DesignElement = {
      id: newId(),
      type,
      x: snap((w - size.w) / 2),
      y: snap((h - size.h) / 2),
      ...size,
      size: 8,
      bold: false,
      align: 'center',
      rotate: 0,
      ...(type === 'text' ? { text: 'Text' } : {}),
      ...(isShape(type) ? { stroke: 0.3 } : {}),
      ...(src ? { src } : {}),
    };
    commit({ elements: [...design.elements, el] });
    setSelected(el.id);
  }

  function pickLogo(picked: File | undefined) {
    if (!picked) return;
    if (!['image/png', 'image/jpeg', 'image/svg+xml'].includes(picked.type))
      return setError('Logo must be PNG, JPG or SVG.');
    if (picked.size > LOGO_MAX) return setError('Logo must be 300 KB or smaller.');
    setError('');
    const reader = new FileReader();
    reader.onload = () => {
      const src = String(reader.result);
      if (replacing.current && current?.type === 'logo') edit({ src });
      else add('logo', src);
    };
    reader.readAsDataURL(picked);
  }
  function openLogo(replace: boolean) {
    replacing.current = replace;
    file.current?.click();
  }

  function rotate(by: 90 | -90) {
    if (!current) return;
    const rotate = (((current.rotate + by) % 360) + 360) % 360;
    const { cx, cy } = { cx: current.x + current.w / 2, cy: current.y + current.h / 2 };
    edit({
      rotate: rotate as DesignElement['rotate'],
      w: current.h,
      h: current.w,
      x: snap(cx - current.h / 2),
      y: snap(cy - current.w / 2),
    });
  }
  function remove() {
    if (!current || current.type === 'barcode') return;
    commit({ elements: design.elements.filter((e) => e.id !== current.id) });
    setSelected(null);
  }
  function duplicate() {
    if (!current || current.type === 'barcode') return;
    const copy = fit({ ...current, id: newId(), x: current.x + 1, y: current.y + 1 });
    commit({ elements: [...design.elements, copy] });
    setSelected(copy.id);
  }
  function layer(front: boolean) {
    if (!current) return;
    const rest = design.elements.filter((e) => e.id !== current.id);
    commit({ elements: front ? [...rest, current] : [current, ...rest] });
  }

  function start(event: PointerEvent<HTMLElement>, el: DesignElement, mode: 'move' | 'size') {
    event.stopPropagation();
    setSelected(el.id);
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    drag.current = { id: el.id, mode, x: event.clientX, y: event.clientY, start: el, moved: false };
  }
  function move(event: PointerEvent<HTMLElement>) {
    const d = drag.current;
    if (!d) return;
    const dx = (event.clientX - d.x) / scale;
    const dy = (event.clientY - d.y) / scale;
    const patch =
      d.mode === 'move'
        ? { x: snap(d.start.x + dx), y: snap(d.start.y + dy) }
        : {
            w: clamp(snap(d.start.w + dx), 1, w - d.start.x),
            h: clamp(snap(d.start.h + dy), 1, h - d.start.y),
          };
    if (!d.moved) {
      // The whole drag is one Undo step.
      d.moved = true;
      commit(patched(d.id, patch));
    } else onChange(patched(d.id, patch));
  }
  const end = () => {
    drag.current = null;
  };

  function onKey(event: KeyboardEvent<HTMLDivElement>) {
    const typing = (event.target as HTMLElement).closest('input, select, textarea');
    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.key.toLowerCase() === 'z') {
      if (typing) return;
      event.preventDefault();
      if (event.shiftKey) redo();
      else undo();
      return;
    }
    if (mod && event.key.toLowerCase() === 'y' && !typing) {
      event.preventDefault();
      redo();
      return;
    }
    if (typing || !current) return;
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      remove();
      return;
    }
    const step = {
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
      ArrowUp: [0, -1],
      ArrowDown: [0, 1],
    }[event.key];
    if (!step) return;
    event.preventDefault();
    const by = event.shiftKey ? 1 : GRID;
    edit({ x: current.x + step[0] * by, y: current.y + step[1] * by }, 'nudge');
  }

  const off = !current;
  const textOff = off || !isText(current.type);
  const fixed = off || current.type === 'barcode';

  return (
    <div className="bc-designer" onKeyDown={onKey}>
      <div className="bc-toolbar" role="toolbar" aria-label="Add to label">
        <div className="bc-group">
          {addButtons.map(([type, icon]) => (
            <Tool
              key={type}
              icon={icon}
              label={names[type]}
              onClick={() => (type === 'logo' ? openLogo(false) : add(type))}
            />
          ))}
        </div>
        <div className="bc-group">
          <Tool
            icon={<ListRestart size={15} />}
            label="Reset"
            onClick={() => {
              commit(defaultDesign(w, h));
              setSelected(null);
            }}
          />
        </div>
      </div>
      <div className="bc-toolbar" role="toolbar" aria-label="Edit selected">
        <div className="bc-group">
          <Tool
            icon={<Undo2 size={15} />}
            label="Undo"
            disabled={!past.current.length}
            onClick={undo}
          />
          <Tool
            icon={<Redo2 size={15} />}
            label="Redo"
            disabled={!future.current.length}
            onClick={redo}
          />
        </div>
        <div className="bc-group">
          <Tool
            icon={<RotateCcw size={15} />}
            label="Rotate left"
            disabled={off}
            onClick={() => rotate(-90)}
          />
          <Tool
            icon={<RotateCw size={15} />}
            label="Rotate right"
            disabled={off}
            onClick={() => rotate(90)}
          />
        </div>
        <div className="bc-group">
          <Tool
            icon={<Bold size={15} />}
            label="Bold"
            disabled={textOff}
            pressed={!textOff && current.bold}
            onClick={() => edit({ bold: !current?.bold })}
          />
          <Tool
            icon={<Italic size={15} />}
            label="Italic"
            disabled={textOff}
            pressed={!textOff && !!current.italic}
            onClick={() => edit({ italic: !current?.italic })}
          />
          <Tool
            icon={<AArrowDown size={15} />}
            label="A−"
            disabled={textOff}
            onClick={() => edit({ size: clamp((current?.size ?? 8) - 0.5, 3, 40) }, 'size')}
          />
          <input
            className="bc-num"
            type="number"
            min={3}
            max={40}
            step={0.5}
            aria-label="Font size"
            disabled={textOff}
            value={textOff ? '' : current.size}
            onChange={(event) =>
              edit({ size: clamp(Number(event.target.value) || 3, 3, 40) }, 'size')
            }
          />
          <Tool
            icon={<AArrowUp size={15} />}
            label="A+"
            disabled={textOff}
            onClick={() => edit({ size: clamp((current?.size ?? 8) + 0.5, 3, 40) }, 'size')}
          />
        </div>
        <div className="bc-group">
          {(
            [
              ['left', 'Left', <AlignLeft key="i" size={15} />],
              ['center', 'Center', <AlignCenter key="i" size={15} />],
              ['right', 'Right', <AlignRight key="i" size={15} />],
            ] as const
          ).map(([align, label, icon]) => (
            <Tool
              key={align}
              icon={icon}
              label={label}
              disabled={textOff}
              pressed={!textOff && current.align === align}
              onClick={() => edit({ align })}
            />
          ))}
        </div>
        <div className="bc-group">
          <Tool icon={<Copy size={15} />} label="Duplicate" disabled={fixed} onClick={duplicate} />
          <Tool
            icon={<BringToFront size={15} />}
            label="Bring to front"
            disabled={off}
            onClick={() => layer(true)}
          />
          <Tool
            icon={<SendToBack size={15} />}
            label="Send to back"
            disabled={off}
            onClick={() => layer(false)}
          />
          <Tool icon={<Trash2 size={15} />} label="Delete" disabled={fixed} onClick={remove} />
        </div>
        {current?.type === 'text' && (
          <div className="bc-group">
            <input
              className="bc-text-input"
              aria-label="Text"
              maxLength={60}
              value={current.text ?? ''}
              onChange={(event) => edit({ text: event.target.value }, 'text')}
            />
          </div>
        )}
        {current?.type === 'logo' && (
          <div className="bc-group">
            <Tool
              icon={<ImageUp size={15} />}
              label="Replace logo"
              onClick={() => openLogo(true)}
            />
          </div>
        )}
        {current && isShape(current.type) && (
          <div className="bc-group">
            <Tool
              icon={<Minus size={15} />}
              label="Thinner"
              disabled={(current.stroke ?? 0.3) <= 0.1}
              onClick={() =>
                edit({
                  stroke: clamp(Math.round(((current.stroke ?? 0.3) - 0.1) * 10) / 10, 0.1, 3),
                })
              }
            />
            <span className="bc-stroke">{(current.stroke ?? 0.3).toFixed(1)} mm</span>
            <Tool
              icon={<Plus size={15} />}
              label="Thicker"
              disabled={(current.stroke ?? 0.3) >= 3}
              onClick={() =>
                edit({
                  stroke: clamp(Math.round(((current.stroke ?? 0.3) + 0.1) * 10) / 10, 0.1, 3),
                })
              }
            />
          </div>
        )}
      </div>
      <input
        ref={file}
        type="file"
        hidden
        aria-label="Logo file"
        accept="image/png,image/jpeg,image/svg+xml"
        onChange={(event) => {
          pickLogo(event.target.files?.[0]);
          event.target.value = '';
        }}
      />
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <div className="bc-canvas-wrap" ref={wrap}>
        <div
          className="bc-canvas"
          style={{ ['--mm' as string]: `${scale}px` }}
          onPointerDown={() => setSelected(null)}
          aria-label="Label design"
          role="group"
        >
          <div
            className="bc-design"
            style={{ width: `calc(var(--mm) * ${w})`, height: `calc(var(--mm) * ${h})` }}
          >
            {design.elements.map((el) => (
              <div
                key={el.id}
                className={`bc-el bc-el-edit${el.id === selected ? ' bc-el-selected' : ''}`}
                style={boxStyle(el)}
                tabIndex={0}
                role="button"
                aria-label={`${names[el.type]}${el.type === 'text' ? ` ${el.text ?? ''}` : ''}`}
                aria-pressed={el.id === selected}
                onPointerDown={(event) => start(event, el, 'move')}
                onPointerMove={move}
                onPointerUp={end}
                onPointerCancel={end}
                onFocus={() => setSelected(el.id)}
              >
                <Inner el={el} data={data} />
                {el.id === selected && (
                  <span
                    className="bc-handle"
                    aria-hidden="true"
                    onPointerDown={(event) => start(event, el, 'size')}
                    onPointerMove={move}
                    onPointerUp={end}
                    onPointerCancel={end}
                  />
                )}
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
