import { LabelNumber } from './LabelNumber';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  AlignCenterHorizontal,
  AlignCenterVertical,
  AlignEndHorizontal,
  AlignEndVertical,
  AlignHorizontalSpaceAround,
  AlignStartHorizontal,
  AlignStartVertical,
  AlignVerticalSpaceAround,
  ArrowDownToLine,
  ArrowUpToLine,
  Barcode as BarcodeIcon,
  CalendarDays,
  Circle,
  Copy,
  CopyPlus,
  Download,
  Eye,
  EyeOff,
  Grid3x3,
  Image as ImageIcon,
  LayoutTemplate,
  Lock,
  Minus,
  Plus,
  QrCode,
  Redo2,
  RotateCw,
  Save,
  Square,
  Star,
  Trash2,
  Type,
  Undo2,
  Unlock,
  Upload,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { mutate, send } from '../api';
import { Empty, Modal, useUI } from '../ui';
import { useRole } from './shared';
import {
  elementId,
  fieldNames,
  layouts,
  LabelView,
  samplePiece,
  tidy,
  type LabelElement,
  type LabelField,
  type LabelTemplate,
} from './labelRender';

type Draft = Pick<
  LabelTemplate,
  'id' | 'name' | 'widthMm' | 'heightMm' | 'elements' | 'version' | 'isDefault'
>;
const sizePresets: [string, number, number][] = [
  ['50 × 25 mm roll', 50, 25],
  ['38 × 25 mm roll', 38, 25],
  ['50 × 30 mm roll', 50, 30],
  ['40 × 30 mm roll', 40, 30],
  ['60 × 40 mm roll', 60, 40],
  ['63.5 × 33.9 mm (A4, 24)', 63.5, 33.9],
  ['52.5 × 29.7 mm (A4, 40)', 52.5, 29.7],
  ['38.1 × 21.2 mm (A4, 65)', 38.1, 21.2],
];
const imageBudget = 285000; // Reserve room for text and layout metadata within the API limit.
const pxPerMm = 96 / 25.4;
const round = (value: number) => Math.round(value * 10) / 10;
const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);
function rotateDelta(x: number, y: number, degrees: number) {
  switch ((degrees + 360) % 360) {
    case 90:
      return [-y, x];
    case 180:
      return [-x, -y];
    case 270:
      return [y, -x];
    default:
      return [x, y];
  }
}
// Coordinates are stored before rotating about the centre. A vertical price can
// therefore have an unrotated right edge beyond the sticker.
function position(e: LabelElement, paper: Draft, x: number, y: number) {
  const inset = e.rotate === 90 || e.rotate === 270 ? (e.w - e.h) / 2 : 0;
  return {
    x: round(clamp(x, Math.max(0, -inset), paper.widthMm - e.w + inset)),
    y: round(clamp(y, Math.max(0, inset), paper.heightMm - e.h - inset)),
  };
}
const layerName = (element: LabelElement) =>
  element.type === 'text'
    ? element.field === 'custom'
      ? `“${(element.text || 'Text').slice(0, 18)}”`
      : fieldNames[element.field ?? 'custom']
    : {
        barcode: 'Barcode',
        qr: 'QR code',
        line: 'Line',
        box: 'Rectangle',
        ellipse: 'Circle',
        image: 'Image',
      }[element.type];

// Keep transparent logos as PNG. Reduce resolution progressively to stay inside
// the per-image and total request limits, even for detailed phone screenshots.
async function logoDataUrl(file: File, maxPx = 400, budget = 190000): Promise<string> {
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) throw new Error('Use a PNG, JPG or WebP image.');
  const url = URL.createObjectURL(file);
  const img = new Image();
  try {
    img.src = url;
    await img.decode();
  } catch {
    throw new Error('This image could not be opened. Try another PNG, JPG or WebP.');
  } finally {
    URL.revokeObjectURL(url);
  }
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  if (!context) throw new Error('This browser could not prepare the logo.');
  for (let limit = maxPx; limit >= 64; limit = Math.floor(limit * 0.8)) {
    const scale = Math.min(1, limit / Math.max(img.width, img.height));
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    context.imageSmoothingQuality = 'high';
    context.drawImage(img, 0, 0, canvas.width, canvas.height);
    const data =
      file.type === 'image/jpeg'
        ? canvas.toDataURL('image/jpeg', 0.9)
        : canvas.toDataURL('image/png');
    if (data.length <= budget && data.startsWith('data:image/')) return data;
  }
  throw new Error('The design has no space for this image. Remove an image and try again.');
}

/** Millimetre ruler along the top or the left of the label. */
function Ruler({
  length,
  zoom,
  vertical = false,
}: {
  length: number;
  zoom: number;
  vertical?: boolean;
}) {
  const ticks = [];
  for (let mm = 0; mm <= Math.floor(length); mm += 1) {
    const major = mm % 10 === 0;
    const mid = mm % 5 === 0;
    ticks.push(
      <span
        key={mm}
        className={`ruler-tick ${major ? 'major' : mid ? 'mid' : ''}`}
        style={vertical ? { top: mm * pxPerMm * zoom } : { left: mm * pxPerMm * zoom }}
      >
        {major && <i>{mm}</i>}
      </span>,
    );
  }
  return (
    <div
      className={`ruler ${vertical ? 'ruler-v' : 'ruler-h'}`}
      style={vertical ? { height: length * pxPerMm * zoom } : { width: length * pxPerMm * zoom }}
      aria-hidden="true"
    >
      {ticks}
    </div>
  );
}

/**
 * The label designer, laid out like a label-printing app: designs on the left, the label with
 * rulers in the middle, and the selected element's settings and the layers on the right.
 */
export function LabelDesigner({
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
  const [draft, setDraft] = useState<Draft | null>(saved ?? null);
  const [past, setPast] = useState<Draft[]>([]);
  const [future, setFuture] = useState<Draft[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [zoomBy, setZoomBy] = useState(1);
  const [grid, setGrid] = useState(true);
  const [gallery, setGallery] = useState(false);
  // The label fills the space the screen gives it at 100%.
  const stageRef = useRef<HTMLDivElement>(null);
  const hasDraft = draft !== null;
  const [stageWidth, setStageWidth] = useState(600);
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const observer = new ResizeObserver(([entry]) => setStageWidth(entry.contentRect.width));
    observer.observe(stage);
    return () => observer.disconnect();
  }, [hasDraft]);
  const [busy, setBusy] = useState(false);
  const clipboard = useRef<LabelElement[]>([]);
  const imageRef = useRef<HTMLInputElement>(null);
  const importRef = useRef<HTMLInputElement>(null);
  const [inlineId, setInlineId] = useState<string | null>(null);
  const moved = useRef(false);
  const editTextRef = useRef<HTMLInputElement>(null);
  const replacing = useRef<string | null>(null);
  function chooseImage(id: string | null) {
    replacing.current = id;
    imageRef.current?.click();
  }
  async function loadImage(file: File) {
    if (!draft) return;
    const id = replacing.current;
    const used = draft.elements.reduce(
      (sum, e) => sum + (e.id !== id ? (e.image?.length ?? 0) : 0),
      0,
    );
    setBusy(true);
    try {
      const image = await logoDataUrl(file, 400, Math.min(190000, imageBudget - used));
      if (draftRef.current?.id !== draft.id) return;
      if (id) patchElements([id], () => ({ image }));
      else add({ type: 'image', x: 1, y: 1, w: 10, h: 10, image });
    } catch (reason) {
      ui.toast((reason as Error).message, true);
    } finally {
      setBusy(false);
    }
  }
  const draftRef = useRef(draft);
  draftRef.current = draft;

  useEffect(() => {
    setDraft(saved ?? null);
    setPast([]);
    setFuture([]);
    setSelected([]);
  }, [saved]);
  const dirty = Boolean(draft && saved && JSON.stringify(draft) !== JSON.stringify(saved));
  // About 600 px wide on screen at 100%, never more than 10× real size.
  const fitZoom = draft
    ? Math.max(0.5, Math.min(10, (stageWidth - 40) / (draft.widthMm * pxPerMm)))
    : 3;
  const zoom = fitZoom * zoomBy;
  const step = grid ? 0.5 : 0.1;
  const snap = (value: number) => Math.round(value / step) * step;
  const chosen = draft?.elements.filter((element) => selected.includes(element.id)) ?? [];
  const one = chosen.length === 1 ? chosen[0] : null;
  const canEditSelection = chosen.length > 0 && !chosen.some((e) => e.locked);

  function editLayer(element: LabelElement) {
    setSelected([element.id]);
    if (element.locked) return;
    if (element.type === 'text' && (!element.field || element.field === 'custom')) {
      setInlineId(element.id);
    } else if (
      element.type === 'text' ||
      (element.field === 'custom' && ['barcode', 'qr'].includes(element.type))
    ) {
      requestAnimationFrame(() => {
        editTextRef.current?.focus();
        editTextRef.current?.select();
      });
    }
  }

  /** Every change goes through here, so it can be undone. */
  const commit = useCallback((change: (current: Draft) => Draft) => {
    const current = draftRef.current;
    if (!current) return;
    setPast((list) => [...list.slice(-99), current]);
    setFuture([]);
    setDraft(change(current));
  }, []);
  const patchElements = (ids: string[], patch: (element: LabelElement) => Partial<LabelElement>) =>
    commit((current) => ({
      ...current,
      elements: current.elements.map((element) =>
        ids.includes(element.id) ? { ...element, ...patch(element) } : element,
      ),
    }));
  const undo = () => {
    if (!past.length || !draft) return;
    setFuture((list) => [draft, ...list]);
    setDraft(past[past.length - 1]);
    setPast((list) => list.slice(0, -1));
  };
  const redo = () => {
    if (!future.length || !draft) return;
    setPast((list) => [...list, draft]);
    setDraft(future[0]);
    setFuture((list) => list.slice(1));
  };

  function add(element: Omit<LabelElement, 'id'>) {
    if (!draft) return;
    if (draft.elements.length >= 40) return ui.toast('A label can hold up to 40 things.', true);
    const id = elementId(element.type);
    commit((current) => ({ ...current, elements: [...current.elements, { ...element, id }] }));
    setSelected([id]);
    if (element.type === 'text' && element.field === 'custom') setInlineId(id);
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
      bold: field !== 'brandScale' && field !== 'date',
      align: 'center',
      ...(field === 'custom' ? { text: 'Text' } : {}),
      ...(field === 'mrp' ? { text: 'MRP ' } : {}),
      ...(field === 'code' ? { fontFamily: 'mono' as const } : {}),
    });
  const remove = () => {
    if (!canEditSelection) return;
    commit((current) => ({
      ...current,
      elements: current.elements.filter((element) => !selected.includes(element.id)),
    }));
    setSelected([]);
  };
  const duplicate = (from = chosen) => {
    if (!from.length || !draft) return;
    if (draft.elements.length + from.length > 40)
      return ui.toast('A label can hold up to 40 things.', true);
    if ([...draft.elements, ...from].reduce((n, e) => n + (e.image?.length ?? 0), 0) > imageBudget)
      return ui.toast('The design has no space for another copy of this image.', true);
    const copies = from.map((element) => ({
      ...element,
      id: elementId(element.type),
      ...position(element, draft, element.x + 1, element.y + 1),
      locked: false,
    }));
    commit((current) => ({ ...current, elements: [...current.elements, ...copies] }));
    setSelected(copies.map((copy) => copy.id));
  };
  /** Lines up the chosen things: with each other, or with the label when only one is chosen. */
  function align(edge: 'left' | 'centerX' | 'right' | 'top' | 'middle' | 'bottom') {
    if (!draft || !chosen.length) return;
    const box =
      chosen.length === 1
        ? { x: 0, y: 0, r: draft.widthMm, b: draft.heightMm }
        : {
            x: Math.min(...chosen.map((e) => e.x)),
            y: Math.min(...chosen.map((e) => e.y)),
            r: Math.max(...chosen.map((e) => e.x + e.w)),
            b: Math.max(...chosen.map((e) => e.y + e.h)),
          };
    patchElements(selected, (e) => {
      if (e.locked) return {};
      switch (edge) {
        case 'left':
          return { x: round(box.x) };
        case 'centerX':
          return { x: round((box.x + box.r) / 2 - e.w / 2) };
        case 'right':
          return { x: round(box.r - e.w) };
        case 'top':
          return { y: round(box.y) };
        case 'middle':
          return { y: round((box.y + box.b) / 2 - e.h / 2) };
        default:
          return { y: round(box.b - e.h) };
      }
    });
  }
  /** Spaces three or more chosen things evenly across or down. */
  function distribute(axis: 'x' | 'y') {
    if (chosen.length < 3) return ui.toast('Choose three or more things to space evenly.', true);
    const size = axis === 'x' ? 'w' : 'h';
    const sorted = [...chosen].sort((a, b) => a[axis] - b[axis]);
    const start = sorted[0][axis];
    const end = sorted[sorted.length - 1][axis] + sorted[sorted.length - 1][size];
    const gap = (end - start - sorted.reduce((sum, e) => sum + e[size], 0)) / (sorted.length - 1);
    const positions = new Map<string, number>();
    let at = start;
    for (const e of sorted) {
      positions.set(e.id, round(at));
      at += e[size] + gap;
    }
    patchElements(selected, (e) => ({ [axis]: positions.get(e.id) }));
  }
  function order(where: 'front' | 'back') {
    commit((current) => {
      const picked = current.elements.filter((e) => selected.includes(e.id));
      const rest = current.elements.filter((e) => !selected.includes(e.id));
      return {
        ...current,
        elements: where === 'front' ? [...rest, ...picked] : [...picked, ...rest],
      };
    });
  }
  function moveLayer(id: string, by: -1 | 1) {
    commit((current) => {
      const list = [...current.elements];
      const at = list.findIndex((e) => e.id === id);
      const to = clamp(at + by, 0, list.length - 1);
      const [item] = list.splice(at, 1);
      list.splice(to, 0, item);
      return { ...current, elements: list };
    });
  }

  /** Drags move the chosen things (or resize one from its corner), snapped, inside the label. */
  function startDrag(event: ReactPointerEvent, target: LabelElement, mode: 'move' | 'resize') {
    if (!draft) return;
    event.preventDefault();
    event.stopPropagation();
    // Leave the inspector when selecting a layer, so arrow keys nudge the selection.
    if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur();
    moved.current = mode === 'resize';
    const additive = event.shiftKey || event.metaKey || event.ctrlKey;
    let ids = selected;
    if (additive && mode === 'move') {
      ids = selected.includes(target.id)
        ? selected.filter((id) => id !== target.id)
        : [...selected, target.id];
      setSelected(ids);
      return;
    }
    if (!selected.includes(target.id)) {
      ids = [target.id];
      setSelected(ids);
    }
    const movable = draft.elements.filter((e) => ids.includes(e.id) && !e.locked);
    if (!movable.length) return;
    const start = { x: event.clientX, y: event.clientY };
    const origins = new Map(movable.map((e) => [e.id, { ...e }]));
    let pushed = false;
    const move = (moveEvent: PointerEvent) => {
      const dx = (moveEvent.clientX - start.x) / (pxPerMm * zoom);
      const dy = (moveEvent.clientY - start.y) / (pxPerMm * zoom);
      if (!pushed) {
        if (Math.hypot(moveEvent.clientX - start.x, moveEvent.clientY - start.y) < 3) return;
        // One undo step for the whole drag.
        setPast((list) => [...list.slice(-99), draftRef.current!]);
        setFuture([]);
        moved.current = true;
        pushed = true;
      }
      setDraft((current) =>
        current
          ? {
              ...current,
              elements: current.elements.map((e) => {
                const o = origins.get(e.id);
                if (!o) return e;
                if (mode === 'move')
                  return { ...e, ...position(o, current, snap(o.x + dx), snap(o.y + dy)) };
                const rotation = o.rotate ?? 0;
                const [dw, dh] = rotateDelta(dx, dy, -rotation);
                const sideways = o.rotate === 90 || o.rotate === 270;
                const w = round(
                  clamp(snap(o.w + dw), 0.3, sideways ? current.heightMm : current.widthMm),
                );
                const h = round(
                  clamp(snap(o.h + dh), 0.3, sideways ? current.widthMm : current.heightMm),
                );
                // Keep the opposite corner fixed as the centre of rotation moves.
                const [mx, my] = rotateDelta(w - o.w, h - o.h, rotation);
                const x = o.x + (mx - (w - o.w)) / 2;
                const y = o.y + (my - (h - o.h)) / 2;
                return { ...e, w, h, ...position({ ...o, w, h }, current, x, y) };
              }),
            }
          : current,
      );
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }

  // Keyboard: arrows nudge, Delete removes, Ctrl+Z/Y undo/redo, Ctrl+C/V/D copy, paste, duplicate.
  useEffect(() => {
    function key(event: KeyboardEvent) {
      const tag = (event.target as HTMLElement).tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      const mod = event.metaKey || event.ctrlKey;
      const k = event.key.toLowerCase();
      if (mod && k === 'z') {
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
      } else if (mod && k === 'y') {
        event.preventDefault();
        redo();
      } else if (mod && k === 'a' && draft) {
        event.preventDefault();
        setSelected(draft.elements.map((e) => e.id));
      } else if (mod && k === 'c' && chosen.length) {
        clipboard.current = chosen.map((e) => ({ ...e }));
      } else if (mod && k === 'v' && clipboard.current.length) {
        event.preventDefault();
        duplicate(clipboard.current);
      } else if (mod && k === 'd') {
        event.preventDefault();
        duplicate();
      } else if ((event.key === 'Delete' || event.key === 'Backspace') && selected.length) {
        event.preventDefault();
        remove();
      } else if (event.key.startsWith('Arrow') && selected.length) {
        event.preventDefault();
        const by = event.shiftKey ? 2 : step;
        const [dx, dy] = {
          ArrowLeft: [-by, 0],
          ArrowRight: [by, 0],
          ArrowUp: [0, -by],
          ArrowDown: [0, by],
        }[event.key] as [number, number];
        patchElements(selected, (e) =>
          e.locked || !draft ? {} : position(e, draft, e.x + dx, e.y + dy),
        );
      } else if (event.key === 'Escape') setSelected([]);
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
      elements: tidy(draft.elements),
      version: draft.version,
    };
    const ok = await ui.run(
      () => send('PUT', `/admin/label-templates/${draft.id}`, body, csrfToken),
      `“${body.name}” saved. Every laptop now prints this design.`,
    );
    setBusy(false);
    if (ok) reload();
  }
  /** Saves the design as a file, to keep a copy or bring it to another shop laptop. */
  function exportDesign() {
    if (!draft) return;
    const file = {
      format: 'tiny-kars-label-v1',
      name: draft.name,
      widthMm: draft.widthMm,
      heightMm: draft.heightMm,
      elements: tidy(draft.elements),
    };
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' }),
    );
    const link = document.createElement('a');
    link.href = url;
    link.download = `${draft.name.replace(/[^\w-]+/g, '-') || 'label'}.label.json`;
    link.click();
    URL.revokeObjectURL(url);
  }
  /**
   * Imports a design file exported here, or a picture of the label the shop already uses: the
   * picture becomes a new design's locked background, to place the barcode and text over it.
   */
  async function importDesign(file: File) {
    try {
      if (/^image\/(png|jpeg|webp)$/.test(file.type)) {
        const image = await logoDataUrl(file, 700);
        const size = await new Promise<[number, number]>((resolve) => {
          const img = new Image();
          img.onload = () => resolve([img.width, img.height]);
          img.onerror = () => resolve([2, 1]);
          img.src = image;
        });
        // A 50 mm wide label shaped like the picture; the size can be changed after.
        const widthMm = 50;
        const heightMm = clamp(round((widthMm * size[1]) / size[0]), 10, 300);
        const created = await create({
          name: `Imported ${file.name.replace(/\.[^.]+$/, '')}`.slice(0, 60),
          widthMm,
          heightMm,
          elements: [
            {
              id: elementId('image'),
              type: 'image',
              x: 0,
              y: 0,
              w: widthMm,
              h: heightMm,
              image,
              locked: true,
            },
          ],
        });
        if (created)
          ui.toast('Picture imported as a locked background. Add the barcode and text over it.');
        return;
      }
      const data = JSON.parse(await file.text()) as Partial<{
        format: string;
        name: string;
        widthMm: number;
        heightMm: number;
        elements: LabelElement[];
      }>;
      if (
        data.format !== 'tiny-kars-label-v1' ||
        typeof data.widthMm !== 'number' ||
        typeof data.heightMm !== 'number' ||
        !Array.isArray(data.elements)
      )
        throw new Error('This is not a label design exported from here.');
      const created = await create({
        name: String(data.name || 'Imported label').slice(0, 60),
        widthMm: clamp(data.widthMm, 10, 300),
        heightMm: clamp(data.heightMm, 10, 300),
        // Fresh ids, so an imported design never clashes with one already here.
        elements: data.elements
          .slice(0, 40)
          .map((element) => ({ ...element, id: elementId(element.type) })),
      });
      if (created) ui.toast('Design imported. Make it the default to print with it every time.');
    } catch (reason) {
      ui.toast(`Could not import: ${(reason as Error).message}`, true);
    }
  }
  async function create(body: {
    name: string;
    widthMm: number;
    heightMm: number;
    elements: LabelElement[];
  }) {
    setBusy(true);
    try {
      const { template } = await mutate<{ template: LabelTemplate }>(
        '/admin/label-templates',
        {
          name: body.name,
          widthMm: body.widthMm,
          heightMm: body.heightMm,
          elements: tidy(body.elements),
        },
        csrfToken,
      );
      setCurrentId(template.id);
      setGallery(false);
      reload();
      return true;
    } catch (reason) {
      ui.toast((reason as Error).message, true);
      return false;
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
  async function removeDesign() {
    if (!draft || !window.confirm(`Delete the design “${draft.name}”?`)) return;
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
      <Empty title="No label designs yet" detail="Start from a ready-made layout.">
        <button className="btn btn-primary" onClick={() => setGallery(true)}>
          <LayoutTemplate size={16} /> New design
        </button>
        {gallery && (
          <Gallery
            busy={busy}
            onClose={() => setGallery(false)}
            onPick={(body) => void create(body)}
          />
        )}
      </Empty>
    );
  const tool = (label: string, icon: React.ReactNode, action: () => void, disabled = false) => (
    <button
      type="button"
      className="tool"
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={action}
    >
      {icon}
    </button>
  );
  return (
    <div className="designer">
      <section className="panel designer-designs">
        <div className="designer-designs-head">
          <h2>DESIGNS</h2>
          <div className="cr-actions">
            <button className="btn btn-small" onClick={() => importRef.current?.click()}>
              <Upload size={15} /> Import
            </button>
            <button className="btn btn-small" onClick={exportDesign}>
              <Download size={15} /> Export
            </button>
            <button className="btn btn-primary btn-small" onClick={() => setGallery(true)}>
              <LayoutTemplate size={15} /> New from a layout
            </button>
          </div>
          <input
            ref={importRef}
            type="file"
            accept=".json,application/json,image/png,image/jpeg,image/webp"
            hidden
            aria-label="Import a label design or picture"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) void importDesign(file);
            }}
          />
        </div>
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
                <span className="designer-thumb" aria-hidden="true">
                  <span
                    style={{
                      transform: `scale(${Math.min(1.1, 52 / (template.widthMm * pxPerMm))})`,
                    }}
                  >
                    <LabelView template={template} piece={samplePiece} />
                  </span>
                </span>
                <span>
                  {template.name}
                  <small>
                    {template.widthMm} × {template.heightMm} mm
                    {template.isDefault ? ' · default' : ''}
                  </small>
                </span>
              </button>
            </li>
          ))}
        </ul>
        <div className="cr-actions">
          <button
            className="btn btn-small"
            disabled={busy}
            onClick={() => void create({ ...draft, name: `${draft.name} copy`.slice(0, 60) })}
          >
            <Copy size={14} /> Copy design
          </button>
          {!draft.isDefault && (
            <>
              <button className="btn btn-small" onClick={() => void makeDefault()}>
                <Star size={14} /> Make default
              </button>
              <button className="btn btn-small" onClick={() => void removeDesign()}>
                <Trash2 size={14} /> Delete
              </button>
            </>
          )}
        </div>
      </section>

      <section className="panel designer-work">
        <div className="designer-top">
          <input
            className="designer-name"
            aria-label="Design name"
            value={draft.name}
            maxLength={60}
            onChange={(event) => setDraft({ ...draft, name: event.target.value })}
          />
          <div className="designer-size">
            W
            <LabelNumber
              label="Width mm"
              min={10}
              value={draft.widthMm}
              onValue={(widthMm) => commit((c) => ({ ...c, widthMm }))}
            />
            × H
            <LabelNumber
              label="Height mm"
              min={10}
              value={draft.heightMm}
              onValue={(heightMm) => commit((c) => ({ ...c, heightMm }))}
            />
            mm
          </div>
          <select
            aria-label="Common sizes"
            value=""
            onChange={(event) => {
              const preset = sizePresets.find(([name]) => name === event.target.value);
              if (preset) commit((c) => ({ ...c, widthMm: preset[1], heightMm: preset[2] }));
            }}
          >
            <option value="">Label size…</option>
            {sizePresets.map(([name]) => (
              <option key={name}>{name}</option>
            ))}
          </select>
          <button
            className="btn btn-primary btn-small"
            disabled={!dirty || busy}
            onClick={() => void save()}
          >
            <Save size={15} /> {dirty ? 'Save design' : 'Saved'}
          </button>
        </div>

        <div className="designer-toolbar" role="toolbar" aria-label="Label tools">
          <div className="tool-group">
            {tool('Undo (Ctrl+Z)', <Undo2 size={16} />, undo, !past.length)}
            {tool('Redo (Ctrl+Shift+Z)', <Redo2 size={16} />, redo, !future.length)}
          </div>
          <div className="tool-group" aria-label="Add">
            <select
              className="tool-select"
              aria-label="Add a text field"
              value=""
              onChange={(event) => event.target.value && addText(event.target.value as LabelField)}
            >
              <option value="">＋ Text</option>
              {(Object.keys(fieldNames) as LabelField[]).map((field) => (
                <option key={field} value={field}>
                  {fieldNames[field]}
                </option>
              ))}
            </select>
            {tool('Add barcode', <BarcodeIcon size={16} />, () =>
              add({
                type: 'barcode',
                field: 'code',
                symbology: 'code128',
                x: 2,
                y: 2,
                w: Math.min(40, draft.widthMm - 4),
                h: Math.min(10, draft.heightMm - 4),
              }),
            )}
            {tool('Add QR code', <QrCode size={16} />, () => {
              const side = Math.min(14, draft.heightMm - 2, draft.widthMm - 2);
              add({ type: 'qr', field: 'code', x: 1, y: 1, w: side, h: side });
            })}
            {tool('Add text', <Type size={16} />, () => addText('custom'))}
            {tool("Add today's date", <CalendarDays size={16} />, () => addText('date'))}
            {tool('Add image or logo', <ImageIcon size={16} />, () => chooseImage(null), busy)}
            {tool('Add line', <Minus size={16} />, () =>
              add({
                type: 'line',
                x: 1,
                y: round(draft.heightMm / 2),
                w: draft.widthMm - 2,
                h: 0.3,
              }),
            )}
            {tool('Add rectangle', <Square size={16} />, () =>
              add({
                type: 'box',
                x: 0.5,
                y: 0.5,
                w: draft.widthMm - 1,
                h: draft.heightMm - 1,
                border: 0.3,
              }),
            )}
            {tool('Add circle', <Circle size={16} />, () =>
              add({ type: 'ellipse', x: 2, y: 2, w: 8, h: 8, border: 0.3 }),
            )}
          </div>
          <div className="tool-group" aria-label="Arrange">
            {tool('Duplicate (Ctrl+D)', <CopyPlus size={16} />, () => duplicate(), !chosen.length)}
            {tool(
              'Rotate 90°',
              <RotateCw size={16} />,
              () => patchElements(selected, (e) => ({ rotate: ((e.rotate ?? 0) + 90) % 360 })),
              !canEditSelection,
            )}
            {tool(
              'Bring to front',
              <ArrowUpToLine size={16} />,
              () => order('front'),
              !canEditSelection,
            )}
            {tool(
              'Send to back',
              <ArrowDownToLine size={16} />,
              () => order('back'),
              !canEditSelection,
            )}
            {tool('Delete (Del)', <Trash2 size={16} />, remove, !canEditSelection)}
          </div>
          <div className="tool-group" aria-label="Align">
            {tool(
              'Align left',
              <AlignStartVertical size={16} />,
              () => align('left'),
              !canEditSelection,
            )}
            {tool(
              'Centre across',
              <AlignCenterVertical size={16} />,
              () => align('centerX'),
              !canEditSelection,
            )}
            {tool(
              'Align right',
              <AlignEndVertical size={16} />,
              () => align('right'),
              !canEditSelection,
            )}
            {tool(
              'Align top',
              <AlignStartHorizontal size={16} />,
              () => align('top'),
              !canEditSelection,
            )}
            {tool(
              'Centre down',
              <AlignCenterHorizontal size={16} />,
              () => align('middle'),
              !canEditSelection,
            )}
            {tool(
              'Align bottom',
              <AlignEndHorizontal size={16} />,
              () => align('bottom'),
              !canEditSelection,
            )}
            {tool(
              'Space evenly across',
              <AlignHorizontalSpaceAround size={16} />,
              () => distribute('x'),
              !canEditSelection || chosen.length < 3,
            )}
            {tool(
              'Space evenly down',
              <AlignVerticalSpaceAround size={16} />,
              () => distribute('y'),
              !canEditSelection || chosen.length < 3,
            )}
          </div>
          <div className="tool-group" aria-label="View">
            {tool('Zoom out', <ZoomOut size={16} />, () =>
              setZoomBy((z) => Math.max(0.5, z - 0.25)),
            )}
            <button
              type="button"
              className="tool tool-text"
              title="Fit to screen"
              onClick={() => setZoomBy(1)}
            >
              {Math.round(zoomBy * 100)}%
            </button>
            {tool('Zoom in', <ZoomIn size={16} />, () => setZoomBy((z) => Math.min(3, z + 0.25)))}
            <button
              type="button"
              className={`tool ${grid ? 'tool-on' : ''}`}
              title="Snap to a 0.5 mm grid"
              aria-label="Snap to grid"
              aria-pressed={grid}
              onClick={() => setGrid(!grid)}
            >
              <Grid3x3 size={16} />
            </button>
          </div>
          <input
            ref={imageRef}
            aria-label="Label image file"
            type="file"
            accept="image/png,image/jpeg,image/webp"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (!file) return;
              void loadImage(file);
            }}
          />
        </div>

        <div
          className="designer-stage"
          ref={stageRef}
          onPointerDown={(event) => {
            if (event.target === event.currentTarget) setSelected([]);
          }}
        >
          <div className="designer-rulers">
            <span className="ruler-corner" aria-hidden="true">
              mm
            </span>
            <Ruler length={draft.widthMm} zoom={zoom} />
            <Ruler length={draft.heightMm} zoom={zoom} vertical />
            <div
              className={`designer-canvas ${grid ? 'with-grid' : ''}`}
              style={
                {
                  width: draft.widthMm * pxPerMm * zoom,
                  height: draft.heightMm * pxPerMm * zoom,
                  '--grid': `${pxPerMm * zoom}px`,
                } as React.CSSProperties
              }
              onPointerDown={(event) => {
                if (event.target === event.currentTarget) setSelected([]);
              }}
            >
              <div style={{ transform: `scale(${zoom})`, transformOrigin: 'top left' }}>
                <LabelView
                  template={draft}
                  piece={samplePiece}
                  selected={selected}
                  onPointerDown={startDrag}
                  inlineId={inlineId}
                  onText={(id, text) => patchElements([id], () => ({ text }))}
                  onEndEdit={() => setInlineId(null)}
                  onSelectLayer={(element) => {
                    if (!moved.current && selected.length <= 1) editLayer(element);
                  }}
                  onEdit={(element) => {
                    if (element.type === 'image' && !element.locked) chooseImage(element.id);
                  }}
                />
              </div>
            </div>
          </div>
        </div>
        <p className="muted small-print">
          Click text to type. SKU and price come from stock. Double-click a logo to replace it.
          Shift-click to select more. Drag to move, drag the red corner to resize. Arrow keys nudge,
          Ctrl+Z undoes, Ctrl+D duplicates. Shown with a sample car.
        </p>
      </section>

      <aside className="panel designer-props">
        <Properties
          key={selected.join(',')}
          draft={draft}
          chosen={chosen}
          editTextRef={editTextRef}
          replaceImage={() => one && chooseImage(one.id)}
          one={one}
          patch={(patch) => patchElements(selected, () => patch)}
        />
        <h2 className="designer-layers-title">LAYERS</h2>
        <ul className="designer-layers">
          {[...draft.elements].reverse().map((element) => (
            <li key={element.id} className={selected.includes(element.id) ? 'active' : ''}>
              <button
                className="layer-name"
                onClick={(event) => {
                  if (!event.shiftKey) editLayer(element);
                  else
                    setSelected((current) =>
                      current.includes(element.id)
                        ? current.filter((id) => id !== element.id)
                        : [...current, element.id],
                    );
                }}
              >
                {layerName(element)}
              </button>
              <button
                className="tool"
                aria-label={`${element.hidden ? 'Show' : 'Hide'} ${layerName(element)}`}
                title={element.hidden ? 'Hidden: not printed' : 'Hide'}
                onClick={() => patchElements([element.id], (e) => ({ hidden: !e.hidden }))}
              >
                {element.hidden ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
              <button
                className="tool"
                aria-label={`${element.locked ? 'Unlock' : 'Lock'} ${layerName(element)}`}
                title={element.locked ? 'Unlock to edit' : 'Lock'}
                onClick={() => patchElements([element.id], (e) => ({ locked: !e.locked }))}
              >
                {element.locked ? <Lock size={14} /> : <Unlock size={14} />}
              </button>
              <button
                className="tool"
                aria-label={`Move ${layerName(element)} up`}
                disabled={element.locked || element === draft.elements.at(-1)}
                onClick={() => moveLayer(element.id, 1)}
              >
                <Plus size={12} />
              </button>
              <button
                className="tool"
                aria-label={`Move ${layerName(element)} down`}
                disabled={element.locked || element === draft.elements[0]}
                onClick={() => moveLayer(element.id, -1)}
              >
                <Minus size={12} />
              </button>
            </li>
          ))}
        </ul>
      </aside>
      {gallery && (
        <Gallery
          busy={busy}
          onClose={() => setGallery(false)}
          onPick={(body) => void create(body)}
        />
      )}
    </div>
  );
}

/** Settings of what is chosen: position and size, text, barcode type, shape. */
function Properties({
  draft,
  chosen,
  editTextRef,
  replaceImage,
  one,
  patch,
}: {
  draft: Draft;
  chosen: LabelElement[];
  editTextRef: React.RefObject<HTMLInputElement | null>;
  replaceImage: () => void;
  one: LabelElement | null;
  patch: (patch: Partial<LabelElement>) => void;
}) {
  if (!chosen.length)
    return (
      <>
        <h2>LABEL</h2>
        <p className="muted">
          {draft.widthMm} × {draft.heightMm} mm · {draft.elements.length} thing
          {draft.elements.length === 1 ? '' : 's'} on it. Click something on the label to change it,
          or add more with the toolbar.
        </p>
      </>
    );
  const allText = chosen.every((e) => e.type === 'text');
  const first = chosen[0];
  const number = (key: 'x' | 'y' | 'w' | 'h', label: string) => (
    <label key={key}>
      {label}
      {one ? (
        <LabelNumber
          min={key === 'w' || key === 'h' ? 0.3 : 0}
          value={one[key]}
          onValue={(n) => patch({ [key]: n })}
        />
      ) : (
        <input disabled placeholder="mixed" />
      )}
    </label>
  );
  return (
    <>
      <h2>{one ? layerName(one).toUpperCase() : `${chosen.length} CHOSEN`}</h2>
      {chosen.some((e) => e.locked) && (
        <p className="muted">Selection includes a locked layer. Unlock it in Layers to edit it.</p>
      )}
      <fieldset className="layer-controls" disabled={chosen.some((e) => e.locked)}>
        {one?.type === 'image' && (
          <>
            <button className="btn btn-small" type="button" onClick={replaceImage}>
              Replace image or logo
            </button>
            <p className="muted small-print">
              PNG, JPG or WebP. Text inside a picture is part of the image. Use Add text for
              editable wording.
            </p>
          </>
        )}
        <div className="label-prop-grid">
          {number('x', 'Left mm')}
          {number('y', 'Top mm')}
          {number('w', 'Width mm')}
          {number('h', 'Height mm')}
        </div>
        {allText && (
          <>
            {one && (
              <>
                <label>
                  Shows
                  <select
                    value={one.field ?? 'custom'}
                    onChange={(event) => {
                      const field = event.target.value as LabelField;
                      patch({
                        field,
                        text: field === 'custom' && one.field === 'shop' ? 'TINY KARS' : '',
                      });
                    }}
                  >
                    {(Object.keys(fieldNames) as LabelField[]).map((field) => (
                      <option key={field} value={field}>
                        {fieldNames[field]}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {!one.field || one.field === 'custom' ? 'Text' : 'Words before it'}
                  <input
                    ref={editTextRef}
                    value={one.text ?? ''}
                    maxLength={120}
                    onChange={(event) => patch({ text: event.target.value })}
                  />
                </label>
                {one.field && one.field !== 'custom' && (
                  <>
                    <p className="muted small-print">
                      This value comes from{' '}
                      {one.field === 'shop' ? 'the shop name' : 'the selected field'}. Fixed text
                      prints the same on every sticker.
                    </p>
                    <button
                      className="btn btn-small"
                      type="button"
                      onClick={() => {
                        patch({
                          field: 'custom',
                          text: one.field === 'shop' ? 'TINY KARS' : (one.text ?? ''),
                        });
                        requestAnimationFrame(() => editTextRef.current?.focus());
                      }}
                    >
                      Use fixed text
                    </button>
                  </>
                )}
              </>
            )}
            <div className="label-prop-grid">
              <label>
                Font
                <select
                  value={first.fontFamily ?? (first.mono ? 'mono' : 'sans')}
                  onChange={(event) =>
                    patch({
                      fontFamily: event.target.value as LabelElement['fontFamily'],
                      mono: false,
                    })
                  }
                >
                  <option value="sans">Arial</option>
                  <option value="condensed">Narrow</option>
                  <option value="serif">Serif</option>
                  <option value="mono">Typewriter</option>
                </select>
              </label>
              <label>
                Size (pt)
                <LabelNumber
                  value={first.fontSize ?? 7}
                  min={4}
                  max={72}
                  onValue={(fontSize) => patch({ fontSize })}
                />
              </label>
            </div>
            <div className="segmented" role="group" aria-label="Text style">
              {(
                [
                  ['bold', 'B'],
                  ['italic', 'I'],
                  ['underline', 'U'],
                  ['invert', 'White on black'],
                  ['autoFit', 'Shrink to fit'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={Boolean(first[key])}
                  className={first[key] ? 'on' : ''}
                  onClick={() => patch({ [key]: !first[key] })}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="segmented" role="group" aria-label="Align across">
              {(['left', 'center', 'right'] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={(first.align ?? 'center') === value}
                  className={(first.align ?? 'center') === value ? 'on' : ''}
                  onClick={() => patch({ align: value })}
                >
                  {value === 'center' ? 'Centre' : value[0].toUpperCase() + value.slice(1)}
                </button>
              ))}
            </div>
            <div className="segmented" role="group" aria-label="Align down">
              {(['top', 'middle', 'bottom'] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={(first.vAlign ?? 'middle') === value}
                  className={(first.vAlign ?? 'middle') === value ? 'on' : ''}
                  onClick={() => patch({ vAlign: value })}
                >
                  {value[0].toUpperCase() + value.slice(1)}
                </button>
              ))}
            </div>
          </>
        )}
        {one?.type === 'barcode' && (
          <>
            <label>
              Barcode type
              <select
                value={one.symbology ?? 'code128'}
                onChange={(event) =>
                  patch({ symbology: event.target.value as LabelElement['symbology'] })
                }
              >
                <option value="code128">Code 128 (works with any SKU)</option>
                <option value="code39">Code 39</option>
                <option value="ean13">EAN-13 (12–13 digits only)</option>
              </select>
            </label>
            <label className="check-row">
              <input
                type="checkbox"
                checked={Boolean(one.showText)}
                onChange={(event) => patch({ showText: event.target.checked })}
              />
              Print the number under the bars
            </label>
          </>
        )}
        {(one?.type === 'barcode' || one?.type === 'qr') && (
          <label>
            Holds
            <select
              value={one.field === 'custom' ? 'custom' : 'code'}
              onChange={(event) => {
                patch({ field: event.target.value as LabelField });
                if (event.target.value === 'custom')
                  requestAnimationFrame(() => editTextRef.current?.focus());
              }}
            >
              <option value="code">The piece&rsquo;s SKU</option>
              <option value="custom">Fixed text (same on every label)</option>
            </select>
          </label>
        )}
        {(one?.type === 'barcode' || one?.type === 'qr') && one.field === 'custom' && (
          <label>
            Text in the code
            <input
              ref={editTextRef}
              value={one.text ?? ''}
              maxLength={120}
              onChange={(event) => patch({ text: event.target.value })}
              placeholder="https://tinykars.in"
            />
          </label>
        )}
        {(first.type === 'box' || first.type === 'ellipse') && (
          <>
            <label className="check-row">
              <input
                type="checkbox"
                checked={Boolean(first.fill)}
                onChange={(event) => patch({ fill: event.target.checked })}
              />
              Fill black
            </label>
            {!first.fill && (
              <label>
                Border mm
                <LabelNumber
                  value={first.border ?? 0.3}
                  min={0}
                  max={3}
                  onValue={(border) => patch({ border })}
                />
              </label>
            )}
            {first.type === 'box' && (
              <label>
                Rounded corners mm
                <LabelNumber
                  value={first.radius ?? 0}
                  min={0}
                  max={20}
                  onValue={(radius) => patch({ radius })}
                />
              </label>
            )}
          </>
        )}
        <label>
          Turn
          <select
            value={String(first.rotate ?? 0)}
            onChange={(event) => patch({ rotate: Number(event.target.value) })}
          >
            <option value="0">Upright</option>
            <option value="90">90° right</option>
            <option value="180">Upside down</option>
            <option value="270">90° left</option>
          </select>
        </label>
      </fieldset>
    </>
  );
}

/** Ready-made layouts at the label size you choose, like a label app's template gallery. */
function Gallery({
  busy,
  onClose,
  onPick,
}: {
  busy: boolean;
  onClose: () => void;
  onPick: (body: {
    name: string;
    widthMm: number;
    heightMm: number;
    elements: LabelElement[];
  }) => void;
}) {
  const [size, setSize] = useState<[number, number]>([50, 25]);
  return (
    <Modal title="New label design" onClose={onClose} className="wide-modal">
      <label>
        Label size
        <select
          value={`${size[0]}x${size[1]}`}
          onChange={(event) =>
            setSize(event.target.value.split('x').map(Number) as [number, number])
          }
        >
          {sizePresets.map(([name, w, h]) => (
            <option key={name} value={`${w}x${h}`}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <div className="gallery">
        {layouts.map((layout) => {
          const elements = layout.make(size[0], size[1]);
          const scale = Math.min(1.6, 180 / (size[0] * pxPerMm));
          return (
            <button
              key={layout.id}
              type="button"
              className="gallery-card"
              disabled={busy}
              onClick={() =>
                onPick({
                  name: `${layout.name} ${size[0]} × ${size[1]}`,
                  widthMm: size[0],
                  heightMm: size[1],
                  elements,
                })
              }
            >
              <span className="gallery-preview" style={{ height: size[1] * pxPerMm * scale + 16 }}>
                <span style={{ transform: `scale(${scale})`, transformOrigin: 'top left' }}>
                  <LabelView
                    template={{ widthMm: size[0], heightMm: size[1], elements }}
                    piece={samplePiece}
                  />
                </span>
              </span>
              <b>{layout.name}</b>
              <small>{layout.hint}</small>
            </button>
          );
        })}
      </div>
    </Modal>
  );
}
