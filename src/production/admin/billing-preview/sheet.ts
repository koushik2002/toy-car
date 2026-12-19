export type Piece = {
  serial: string;
  sku: string;
  name: string;
  price: number;
  photo: string;
  kind: 'Regular' | 'Custom';
  place: 'Shop counter' | 'Pune Auto Fair';
};
export type Row = Omit<Piece, 'serial'> & { serials: string[]; discount: number };
export type Draft = {
  pieces: Piece[];
  discounts: Record<string, string>;
  feedback: string;
  error: boolean;
};
export const emptyDraft = (): Draft => ({ pieces: [], discounts: {}, feedback: '', error: false });
export function paise(value: string) {
  return value === ''
    ? 0
    : /^\d{1,7}(\.\d{0,2})?$/.test(value)
      ? Math.round(Number(value) * 100)
      : NaN;
}
export function groupPieces(draft: Draft): Row[] {
  const lines = new Map<string, Row>();
  for (const { serial, ...piece } of draft.pieces) {
    const key = piece.sku;
    const row = lines.get(key) ?? {
      ...piece,
      serials: [],
      discount: paise(draft.discounts[key] ?? ''),
    };
    row.serials.push(serial);
    lines.set(key, row);
  }
  return [...lines.values()];
}
export function scanPiece(
  draft: Draft,
  code: string,
  stock: Piece[],
  place: Piece['place'],
  sold: Set<string>,
): Draft {
  const serial = code.trim().toUpperCase();
  const piece = stock.find((p) => p.serial === serial);
  const fail = (feedback: string) => ({ ...draft, error: true, feedback });
  if (!piece) return fail('Barcode not found. Choose Find product to look it up.');
  if (sold.has(serial)) return fail(serial + ' was already sold.');
  if (piece.place !== place)
    return fail(serial + ' belongs to ' + piece.place + '. Check your location.');
  if (draft.pieces.some((p) => p.serial === serial))
    return fail(serial + ' is already on this bill. Scan the next car.');
  return {
    ...draft,
    pieces: [...draft.pieces, piece],
    feedback: piece.name + ' · ' + serial + ' added',
    error: false,
  };
}
export function removePiece(draft: Draft, serial: string): Draft {
  const pieces = draft.pieces.filter((p) => p.serial !== serial);
  const discounts = Object.fromEntries(
    Object.entries(draft.discounts).filter(([sku]) => pieces.some((piece) => piece.sku === sku)),
  );
  return { ...draft, pieces, discounts, feedback: serial + ' removed', error: false };
}
