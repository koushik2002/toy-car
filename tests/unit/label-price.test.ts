import { expect, it } from 'vitest';
import { fieldText, samplePiece, type LabelElement } from '../../src/production/admin/labelRender';

const price: LabelElement = {
  id: 'price',
  type: 'text',
  x: 0,
  y: 0,
  w: 16,
  h: 4,
  field: 'priceNumber',
};

it('prints the sticker price as padded rupees, preserving paise, zero and large amounts', () => {
  for (const [stickerPricePaise, expected] of [
    [17900, '000179'],
    [17950, '000179.50'],
    [0, '000000'],
    [100000000, '1000000'],
    [null, '000299'],
  ] as const) {
    expect(fieldText(price, { ...samplePiece, pricePaise: 29900, stickerPricePaise })).toBe(
      expected,
    );
  }
  expect(fieldText(price, { ...samplePiece, stickerPricePaise: null })).toBe('');
});

it('keeps the SKU independent from the price and prints older fixed text once', () => {
  expect(fieldText({ ...price, field: 'code' }, samplePiece)).toBe(samplePiece.code);
  expect(fieldText({ ...price, field: undefined, text: 'Tiny Kars' }, samplePiece)).toBe(
    'Tiny Kars',
  );
});
