import bwipjs from 'bwip-js';
import { readFileSync } from 'node:fs';

export type Element = {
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
export type Layout = {
  brand: string;
  website: string;
  social: string;
  width_mm: number;
  height_mm: number;
  elements?: Element[] | null;
};
type Unit = {
  serial_code: string;
  name: string;
  sku: string;
  series: string;
  price_paise: number;
  mrp_paise: number;
};
export const sampleUnit: Unit = {
  serial_code: '100001',
  name: 'Nissan GT-R',
  sku: 'TK-002',
  series: 'JDM',
  price_paise: 50000,
  mrp_paise: 59900,
};
export const elementSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'kind',
    'text',
    'x',
    'y',
    'width',
    'height',
    'fontSize',
    'font',
    'bold',
    'align',
    'rotation',
  ],
  properties: {
    kind: {
      enum: [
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
      ],
    },
    text: { type: 'string', maxLength: 160 },
    x: { type: 'number', minimum: 0, maximum: 500 },
    y: { type: 'number', minimum: 0, maximum: 250 },
    width: { type: 'number', minimum: 10, maximum: 500 },
    height: { type: 'number', minimum: 10, maximum: 250 },
    fontSize: { type: 'number', minimum: 8, maximum: 72 },
    font: { enum: ['Arial', 'Georgia', 'Courier New'] },
    bold: { type: 'boolean' },
    align: { enum: ['start', 'middle', 'end'] },
    rotation: { enum: [0, 90, 180, 270] },
  },
} as const;
export const elementsSchema = {
  anyOf: [{ type: 'null' }, { type: 'array', minItems: 1, maxItems: 30, items: elementSchema }],
} as const;

export function labelError(layout: Layout) {
  if (!layout.elements) return '';
  if (layout.elements.filter((e) => e.kind === 'barcode').length !== 1)
    return 'Add exactly one scannable barcode.';
  for (const e of layout.elements) {
    const rotated = e.rotation === 90 || e.rotation === 270;
    const x = e.x + e.width / 2,
      y = e.y + e.height / 2;
    const w = rotated ? e.height : e.width,
      h = rotated ? e.width : e.height;
    if (x - w / 2 < 0 || y - h / 2 < 0 || x + w / 2 > 500 || y + h / 2 > 250)
      return 'An element extends outside the label.';
    if (e.kind === 'barcode' && (e.width < 210 || e.height < 55))
      return 'Make the barcode wider and taller for reliable scanning.';
  }
  const bounds = (e: Element) => {
    const rotated = e.rotation === 90 || e.rotation === 270;
    const width = rotated ? e.height : e.width,
      height = rotated ? e.width : e.height;
    return {
      left: e.x + (e.width - width) / 2,
      right: e.x + (e.width + width) / 2,
      top: e.y + (e.height - height) / 2,
      bottom: e.y + (e.height + height) / 2,
    };
  };
  const barcode = bounds(layout.elements.find((e) => e.kind === 'barcode')!);
  for (const element of layout.elements.filter((e) => e.kind !== 'barcode')) {
    const other = bounds(element);
    if (
      other.left < barcode.right &&
      other.right > barcode.left &&
      other.top < barcode.bottom &&
      other.bottom > barcode.top
    )
      return 'Keep other elements clear of the barcode.';
  }
  return '';
}
const escape = (s: unknown) =>
  String(s)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
let logo = '';
function logoData() {
  if (logo) return logo;
  for (const path of [
    new URL('../../public/assets/brand/logo.jpg', import.meta.url),
    '/usr/share/nginx/html/assets/brand/logo.jpg',
  ]) {
    try {
      logo = readFileSync(path).toString('base64');
      return logo;
    } catch {
      /* Try the deployed asset path. */
    }
  }
  return '';
}
export function renderDesignedLabel(layout: Layout, unit: Unit) {
  const barcode = Buffer.from(
    bwipjs.toSVG({
      bcid: 'code128',
      text: unit.serial_code,
      scale: 3,
      height: 10,
      paddingwidth: 10,
      paddingheight: 2,
      includetext: false,
    }),
  ).toString('base64');
  const values: Partial<Record<Element['kind'], string>> = {
    serial: unit.serial_code,
    brand: layout.brand,
    website: layout.website,
    social: layout.social,
    name: unit.name,
    sku: unit.sku,
    series: unit.series,
    price: `Rs. ${(unit.price_paise / 100).toFixed(2)}`,
    sticker: `MRP ${(unit.mrp_paise / 100).toFixed(2)}`,
  };
  const elements = layout.elements ?? [];
  const body = elements
    .map((e, index) => {
      const transform = `rotate(${e.rotation} ${e.x + e.width / 2} ${e.y + e.height / 2})`;
      let content: string;
      if (e.kind === 'barcode' || e.kind === 'logo') {
        const url =
          e.kind === 'barcode'
            ? `data:image/svg+xml;base64,${barcode}`
            : `data:image/jpeg;base64,${logoData()}`;
        content = `<image href="${url}" x="${e.x}" y="${e.y}" width="${e.width}" height="${e.height}" preserveAspectRatio="${e.kind === 'barcode' ? 'none' : 'xMidYMid meet'}"/>`;
      } else {
        const x =
          e.align === 'middle' ? e.x + e.width / 2 : e.align === 'end' ? e.x + e.width : e.x;
        content = `<clipPath id="clip${index}"><rect x="${e.x}" y="${e.y}" width="${e.width}" height="${e.height}"/></clipPath><text clip-path="url(#clip${index})" x="${x}" y="${e.y + e.fontSize}" font-family="${e.font}" font-size="${e.fontSize}" font-weight="${e.bold ? '700' : '400'}" text-anchor="${e.align}" fill="#111">${escape(values[e.kind] ?? e.text)}</text>`;
      }
      return `<g transform="${transform}">${content}</g>`;
    })
    .join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${layout.width_mm}mm" height="${layout.height_mm}mm" viewBox="0 0 500 250" preserveAspectRatio="none"><rect width="500" height="250" fill="white"/>${body}</svg>`;
}
