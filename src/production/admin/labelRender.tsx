import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import bwipjs from 'bwip-js/browser';
import { money } from '../api';

/** What a text element shows: a detail of the piece being printed, or your own words. */
export type LabelField =
  | 'custom'
  | 'code'
  | 'name'
  | 'brandScale'
  | 'brand'
  | 'scale'
  | 'sticker'
  | 'priceNumber'
  | 'mrp'
  | 'shop'
  | 'set'
  | 'date';
export type Symbology = 'code128' | 'code39' | 'ean13' | 'qrcode';
export type LabelElement = {
  id: string;
  type: 'text' | 'barcode' | 'qr' | 'line' | 'box' | 'ellipse' | 'image';
  field?: LabelField;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Turned on the label: 0, 90, 180 or 270 degrees. */
  rotate?: number;
  /** Custom text, or the words printed before a field ("MRP "). */
  text?: string;
  fontSize?: number;
  fontFamily?: 'sans' | 'condensed' | 'serif' | 'mono';
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  /** The old "typewriter" switch, kept for designs saved before font choices. */
  mono?: boolean;
  align?: 'left' | 'center' | 'right';
  vAlign?: 'top' | 'middle' | 'bottom';
  /** Shrinks the text until it fits its box. */
  autoFit?: boolean;
  /** White text on a black box. */
  invert?: boolean;
  border?: number;
  /** Shapes: filled black instead of an outline. */
  fill?: boolean;
  radius?: number;
  symbology?: Symbology;
  /** Barcodes: print the number under the bars. */
  showText?: boolean;
  image?: string;
  locked?: boolean;
  hidden?: boolean;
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
  pricePaise?: number;
  mrpPaise: number;
  piecesTotal: number;
};

export const fieldNames: Record<LabelField, string> = {
  code: 'SKU number',
  name: 'Product name',
  brandScale: 'Brand · scale',
  brand: 'Brand',
  scale: 'Scale',
  sticker: 'Sticker price',
  priceNumber: 'Price without currency (000179)',
  mrp: 'MRP',
  shop: 'Shop name',
  set: 'Set of N',
  date: "Today's date",
  custom: 'Your own text',
};
export const samplePiece: LabelPiece = {
  code: '1000123',
  name: 'Ferrari F80',
  brand: 'Bburago',
  scale: '1:64',
  stickerPricePaise: 89900,
  mrpPaise: 99900,
  // Shown as a set while designing, so a "Set of N" badge is visible.
  piecesTotal: 6,
};
const families = {
  sans: 'Arial, Helvetica, sans-serif',
  condensed: "'Arial Narrow', 'Roboto Condensed', Arial, sans-serif",
  serif: "Georgia, 'Times New Roman', serif",
  mono: "'Courier New', Courier, monospace",
} as const;

/** What a text element prints for one piece. */
export function fieldText(element: LabelElement, piece: LabelPiece): string {
  const prefix = !element.field || element.field === 'custom' ? '' : (element.text ?? '');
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
      case 'priceNumber': {
        // Use the same fallback as billing. Preserve paise and never truncate larger amounts.
        const paise = piece.stickerPricePaise ?? piece.pricePaise;
        if (paise == null) return '';
        const whole = String(Math.floor(paise / 100)).padStart(6, '0');
        return whole + (paise % 100 ? '.' + String(paise % 100).padStart(2, '0') : '');
      }
      case 'mrp':
        return money(piece.mrpPaise);
      case 'shop':
        return 'TINY KARS';
      case 'set':
        return piece.piecesTotal > 1 ? `Set of ${piece.piecesTotal}` : '';
      case 'date':
        return new Date().toLocaleDateString('en-IN', {
          day: '2-digit',
          month: 'short',
          year: 'numeric',
        });
      default:
        return element.text ?? '';
    }
  })();
  return value ? `${prefix}${value}` : '';
}

/**
 * A barcode or QR code drawn in the browser and stretched to its box, so it prints at exactly
 * the size set. A number that a barcode type cannot hold (EAN-13 needs 12 or 13 digits) shows
 * a note instead of a code that would not scan.
 */
function CodeBox({
  value,
  symbology,
  showText,
}: {
  value: string;
  symbology: Symbology;
  showText: boolean;
}) {
  const svg = useMemo(() => {
    try {
      return bwipjs
        .toSVG({
          bcid: symbology,
          text: value,
          scale: 2,
          ...(symbology === 'qrcode'
            ? {}
            : { height: 10, includetext: showText, textxalign: 'center' }),
          paddingwidth: 0,
          paddingheight: 0,
        })
        .replace(
          '<svg ',
          `<svg preserveAspectRatio="${symbology === 'qrcode' ? 'xMidYMid meet' : 'none'}" `,
        );
    } catch {
      return '';
    }
  }, [value, symbology, showText]);
  if (!svg)
    return (
      <span className="label-code-error">
        {symbology === 'ean13' ? 'EAN-13 needs 12–13 digits' : 'Cannot draw this code'}
      </span>
    );
  return (
    <span
      className="label-barcode"
      role="img"
      aria-label={`${symbology === 'qrcode' ? 'QR code' : 'Barcode'} ${value}`}
      // The SVG comes from the barcode library for our own short code, not from user HTML.
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

/** Text that can shrink, a step at a time, until it fits inside its box. */
function FitText({
  element,
  text,
  editing,
  onText,
  onEndEdit,
}: {
  element: LabelElement;
  text: string;
  editing: boolean;
  onText?: (text: string) => void;
  onEndEdit?: () => void;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const base = element.fontSize ?? 7;
  const [size, setSize] = useState(base);
  const typing = Boolean(onText);
  useLayoutEffect(() => {
    if (typing) return;
    if (!element.autoFit) {
      setSize(base);
      return;
    }
    const box = ref.current;
    if (!box) return;
    let next = base;
    box.style.fontSize = `${next}pt`;
    while (
      next > 4 &&
      (box.scrollWidth > box.clientWidth + 1 || box.scrollHeight > box.clientHeight + 1)
    ) {
      next -= 0.5;
      box.style.fontSize = `${next}pt`;
    }
    setSize(next);
  }, [
    typing,
    base,
    element.autoFit,
    text,
    element.w,
    element.h,
    element.fontFamily,
    element.bold,
    element.italic,
  ]);
  return (
    <span
      ref={ref}
      className="label-text"
      style={{
        fontSize: `${size}pt`,
        fontWeight: element.bold ? 700 : 400,
        fontStyle: element.italic ? 'italic' : 'normal',
        textDecoration: element.underline ? 'underline' : undefined,
        fontFamily: families[element.fontFamily ?? (element.mono ? 'mono' : 'sans')],
        justifyContent:
          element.align === 'left'
            ? 'flex-start'
            : element.align === 'right'
              ? 'flex-end'
              : 'center',
        alignItems:
          element.vAlign === 'top'
            ? 'flex-start'
            : element.vAlign === 'bottom'
              ? 'flex-end'
              : 'center',
        textAlign: element.align ?? 'center',
        background: element.invert ? '#000' : undefined,
        color: element.invert ? '#fff' : undefined,
      }}
    >
      {onText ? (
        <input
          autoFocus
          className="inline-label-text"
          aria-label="Edit sticker text"
          maxLength={120}
          value={element.text ?? ''}
          onChange={(event) => onText(event.currentTarget.value)}
          onFocus={(event) => event.currentTarget.select()}
          onBlur={onEndEdit}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === 'Escape') event.currentTarget.blur();
          }}
        />
      ) : (
        text || (editing ? `[${fieldNames[element.field ?? 'custom']}]` : '')
      )}
    </span>
  );
}

/** One label at its real size in millimetres: the same drawing on screen and on paper. */
export function LabelView({
  template,
  piece,
  test = false,
  selected = [],
  onPointerDown,
  onEdit,
  onSelectLayer,
  inlineId,
  onText,
  onEndEdit,
}: {
  template: Pick<LabelTemplate, 'widthMm' | 'heightMm' | 'elements'>;
  piece: LabelPiece;
  test?: boolean;
  selected?: string[];
  onEdit?: (element: LabelElement) => void;
  onSelectLayer?: (element: LabelElement) => void;
  inlineId?: string | null;
  onText?: (id: string, text: string) => void;
  onEndEdit?: () => void;
  onPointerDown?: (
    event: ReactPointerEvent,
    element: LabelElement,
    mode: 'move' | 'resize',
  ) => void;
}) {
  const editing = Boolean(onPointerDown);
  return (
    <div
      className={`label ${test ? 'label-test' : ''}`}
      style={{ width: `${template.widthMm}mm`, height: `${template.heightMm}mm` }}
    >
      {template.elements.map((element) => {
        if (element.hidden && !editing) return null;
        const isSelected = selected.includes(element.id);
        let body: React.ReactNode = null;
        if (element.type === 'barcode' || element.type === 'qr')
          body = (
            <CodeBox
              value={element.field === 'custom' ? element.text || piece.code : piece.code}
              symbology={element.type === 'qr' ? 'qrcode' : (element.symbology ?? 'code128')}
              showText={Boolean(element.showText)}
            />
          );
        else if (element.type === 'image' && (element.image || element.field === 'shop'))
          body = (
            <img
              src={element.image ?? '/assets/brand/label-logo.png'}
              alt=""
              draggable={false}
              className="label-image"
            />
          );
        else if (element.type === 'line') body = <span className="label-line" />;
        else if (element.type === 'text')
          body = (
            <FitText
              element={element}
              text={fieldText(element, piece)}
              editing={editing}
              onText={
                isSelected && inlineId === element.id && onText
                  ? (text) => onText(element.id, text)
                  : undefined
              }
              onEndEdit={onEndEdit}
            />
          );
        const shape =
          element.type === 'box' || element.type === 'ellipse'
            ? {
                border: element.fill ? undefined : `${element.border ?? 0.3}mm solid #000`,
                background: element.fill ? '#000' : undefined,
                borderRadius:
                  element.type === 'ellipse'
                    ? '50%'
                    : element.radius
                      ? `${element.radius}mm`
                      : undefined,
              }
            : {};
        return (
          <div
            key={element.id}
            className={`label-el label-el-${element.type} ${isSelected ? 'label-el-selected' : ''} ${element.hidden ? 'label-el-hidden' : ''} ${element.locked ? 'label-el-locked' : ''}`}
            style={{
              left: `${element.x}mm`,
              top: `${element.y}mm`,
              width: `${element.w}mm`,
              height: `${element.h}mm`,
              transform: element.rotate ? `rotate(${element.rotate}deg)` : undefined,
              ...shape,
            }}
            onPointerDown={editing ? (event) => onPointerDown!(event, element, 'move') : undefined}
            onClick={
              onSelectLayer
                ? (e) => {
                    if (!e.shiftKey && !e.metaKey && !e.ctrlKey) onSelectLayer(element);
                  }
                : undefined
            }
            onDoubleClick={onEdit ? () => onEdit(element) : undefined}
          >
            {body}
            {editing && isSelected && selected.length === 1 && !element.locked && (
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

let counter = 0;
export const elementId = (type: string) => `${type}${Date.now().toString(36)}${++counter}`;

/**
 * Ready-made layouts, like a label app's template gallery: each lays out its elements to fit
 * the label size chosen.
 */
export const layouts: {
  id: string;
  name: string;
  hint: string;
  make: (w: number, h: number) => LabelElement[];
}[] = [
  {
    id: 'price-tag',
    name: 'Price tag',
    hint: 'Name, barcode, SKU, price',
    make: (w, h) => [
      {
        id: elementId('text'),
        type: 'text',
        field: 'name',
        x: 1,
        y: 0.6,
        w: w - 2,
        h: h * 0.16,
        fontSize: 7,
        bold: true,
        autoFit: true,
      },
      {
        id: elementId('barcode'),
        type: 'barcode',
        field: 'code',
        symbology: 'code128',
        x: w * 0.08,
        y: h * 0.19,
        w: w * 0.84,
        h: h * 0.4,
      },
      {
        id: elementId('text'),
        type: 'text',
        field: 'code',
        x: 1,
        y: h * 0.61,
        w: w - 2,
        h: h * 0.13,
        fontSize: 7,
        bold: true,
        fontFamily: 'mono',
      },
      {
        id: elementId('text'),
        type: 'text',
        field: 'sticker',
        x: 1,
        y: h * 0.76,
        w: w - 2,
        h: h * 0.2,
        fontSize: 10,
        bold: true,
      },
    ],
  },
  {
    id: 'barcode-only',
    name: 'Barcode only',
    hint: 'Big barcode with the SKU under it',
    make: (w, h) => [
      {
        id: elementId('barcode'),
        type: 'barcode',
        field: 'code',
        symbology: 'code128',
        showText: true,
        x: w * 0.06,
        y: h * 0.1,
        w: w * 0.88,
        h: h * 0.8,
      },
    ],
  },
  {
    id: 'shelf',
    name: 'Shelf tag',
    hint: 'Shop name bar, name, brand, big price',
    make: (w, h) => [
      {
        id: elementId('text'),
        type: 'text',
        field: 'shop',
        x: 0,
        y: 0,
        w,
        h: h * 0.2,
        fontSize: 7,
        bold: true,
        invert: true,
      },
      {
        id: elementId('text'),
        type: 'text',
        field: 'name',
        x: 1,
        y: h * 0.22,
        w: w - 2,
        h: h * 0.18,
        fontSize: 7,
        bold: true,
        autoFit: true,
      },
      {
        id: elementId('text'),
        type: 'text',
        field: 'brandScale',
        x: 1,
        y: h * 0.4,
        w: w - 2,
        h: h * 0.12,
        fontSize: 6,
      },
      {
        id: elementId('barcode'),
        type: 'barcode',
        field: 'code',
        symbology: 'code128',
        x: 1.5,
        y: h * 0.55,
        w: w * 0.5,
        h: h * 0.3,
      },
      {
        id: elementId('text'),
        type: 'text',
        field: 'code',
        x: 1.5,
        y: h * 0.86,
        w: w * 0.5,
        h: h * 0.12,
        fontSize: 5,
        fontFamily: 'mono',
      },
      {
        id: elementId('text'),
        type: 'text',
        field: 'sticker',
        x: w * 0.55,
        y: h * 0.55,
        w: w * 0.43,
        h: h * 0.42,
        fontSize: 12,
        bold: true,
        autoFit: true,
        align: 'right',
      },
    ],
  },
  {
    id: 'qr-tag',
    name: 'QR tag',
    hint: 'QR code with name and price beside it',
    make: (w, h) => [
      { id: elementId('qr'), type: 'qr', field: 'code', x: 1, y: 1, w: h - 2, h: h - 2 },
      {
        id: elementId('text'),
        type: 'text',
        field: 'name',
        x: h,
        y: 1,
        w: w - h - 1,
        h: h * 0.4,
        fontSize: 7,
        bold: true,
        autoFit: true,
        align: 'left',
      },
      {
        id: elementId('text'),
        type: 'text',
        field: 'code',
        x: h,
        y: h * 0.42,
        w: w - h - 1,
        h: h * 0.2,
        fontSize: 6,
        fontFamily: 'mono',
        align: 'left',
      },
      {
        id: elementId('text'),
        type: 'text',
        field: 'sticker',
        x: h,
        y: h * 0.62,
        w: w - h - 1,
        h: h * 0.35,
        fontSize: 10,
        bold: true,
        align: 'left',
      },
    ],
  },
  {
    id: 'set-label',
    name: 'Set label',
    hint: 'For boxed sets: "Set of 6" badge',
    make: (w, h) => [
      {
        id: elementId('text'),
        type: 'text',
        field: 'name',
        x: 1,
        y: 0.6,
        w: w * 0.68,
        h: h * 0.3,
        fontSize: 7,
        bold: true,
        autoFit: true,
        align: 'left',
      },
      {
        id: elementId('box'),
        type: 'box',
        x: w * 0.72,
        y: 0.8,
        w: w * 0.26,
        h: h * 0.28,
        radius: 1.5,
      },
      {
        id: elementId('text'),
        type: 'text',
        field: 'set',
        x: w * 0.72,
        y: 0.8,
        w: w * 0.26,
        h: h * 0.28,
        fontSize: 6,
        bold: true,
        autoFit: true,
      },
      {
        id: elementId('barcode'),
        type: 'barcode',
        field: 'code',
        symbology: 'code128',
        x: w * 0.06,
        y: h * 0.36,
        w: w * 0.88,
        h: h * 0.32,
      },
      {
        id: elementId('text'),
        type: 'text',
        field: 'code',
        x: 1,
        y: h * 0.69,
        w: w * 0.5,
        h: h * 0.28,
        fontSize: 7,
        bold: true,
        fontFamily: 'mono',
        align: 'left',
      },
      {
        id: elementId('text'),
        type: 'text',
        field: 'sticker',
        x: w * 0.5,
        y: h * 0.69,
        w: w * 0.48,
        h: h * 0.28,
        fontSize: 10,
        bold: true,
        align: 'right',
      },
    ],
  },
  {
    id: 'blank',
    name: 'Blank',
    hint: 'Start from an empty label',
    make: () => [],
  },
];
/** Positions to one decimal place, as the size boxes show them. */
export const tidy = (elements: LabelElement[]) =>
  elements.map((element) => ({
    ...element,
    x: Math.round(element.x * 10) / 10,
    y: Math.round(element.y * 10) / 10,
    w: Math.round(element.w * 10) / 10,
    h: Math.round(element.h * 10) / 10,
  }));
