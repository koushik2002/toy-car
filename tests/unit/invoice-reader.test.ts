import { describe, expect, it } from 'vitest';
import {
  piecesInSet,
  purchasePricePerPiece,
  readDate,
  readInvoice,
  type Line,
} from '../../src/production/admin/invoiceReader';

const line = (...cells: [number, string][]): Line => cells.map(([x, text]) => ({ x, text }));

// Text positions as pdf.js reads them from two real supplier invoices (names changed).
const tallyInvoice: Line[] = [
  line([267, 'TAX INVOICE']),
  line([30, 'SAMPLE TRADERS'], [372, 'Invoice No.'], [467, 'Dated']),
  line([30, '# 1, Main Road'], [372, '7536'], [467, '11-Dec-26']),
  line(
    [30, 'Sl'],
    [122, 'Description of Goods'],
    [283, 'HSN/SAC'],
    [333, 'GST'],
    [362, 'Quantity'],
    [416, 'Rate'],
    [452, 'per'],
    [471, 'Disc. %'],
    [516, 'Amount'],
  ),
  line([30, 'No.'], [333, 'Rate']),
  line(
    [31, '1'],
    [41, '58019N - 1:64 MCLAREN F1 2 PACK PREMI / 2075'],
    [283, '95030020'],
    [339, '5 %'],
    [359, '1.00 nos'],
    [411, '2,075.00'],
    [452, 'nos'],
    [471, '33.33 %'],
    [522, '1,383.40'],
  ),
  line(
    [31, '4'],
    [41, '25851 RD - 1:64 FERRARI F80 / 1075'],
    [283, '95030020'],
    [339, '5 %'],
    [359, '2.00 nos'],
    [411, '1,075.00'],
    [452, 'nos'],
    [471, '33.33 %'],
    [522, '1,433.41'],
  ),
  line(
    [31, '6'],
    [41, 'Bbrago Display Box'],
    [283, '39205111'],
    [334, '18 %'],
    [359, '1.00 nos'],
    [424, '10.00'],
    [452, 'nos'],
    [537, '10.00'],
  ),
  line([522, '2,826.81']),
  line([180, 'Out Put CGST 2.5%'], [426, '2.50'], [451, '%'], [531, '70.66']),
  line([254, 'Total'], [359, '4.00 nos'], [506, 'ī'], [515, '2,968.00']),
  line([309, 'Taxable'], [379, 'CGST'], [445, 'SGST/UTGST'], [530, 'Total']),
  line([270, 'Total:'], [315, '2,826.81'], [404, '70.66'], [485, '70.66'], [536, '141.32']),
];

const shopInvoice: Line[] = [
  line([36, 'INVOICE']),
  line([361, 'Invoice no: HWZ-2412-01'], [488, '·'], [497, 'Order #1382']),
  line([439, 'Date: 24 December 2026']),
  line([36, 'From'], [310, 'Bill to / Ship to']),
  line([36, 'Sample Cars'], [310, 'A Customer']),
  line([44, 'Item'], [311, 'Qty'], [368, 'Price'], [415, 'Your price'], [509, 'Amount']),
  line(
    [44, 'Majorette BMW Edition White M Livery'],
    [324, '1'],
    [362, '₹3,199'],
    [437, '₹2,920'],
    [503, '₹2,920.00'],
  ),
  line([44, 'Set of 6 with collector cards']),
  line(
    [44, 'Majorette BMW Edition Metal Cars'],
    [324, '2'],
    [362, '₹2,343'],
    [437, '₹2,020'],
    [503, '₹4,040.00'],
  ),
  line([44, 'Set of 6']),
  line([330, 'Items (after discount)'], [500, '₹6,960.00']),
  line([330, 'Shipping'], [510, '₹350.00']),
  line([330, 'TOTAL'], [487, '₹7,310.00']),
  line([330, 'Prices include applicable taxes']),
];

describe('supplier invoice reader', () => {
  it('reads a Tally tax invoice: items after discount, GST per line, and the header details', () => {
    const invoice = readInvoice(tallyInvoice);
    expect(invoice).toMatchObject({
      supplierName: 'SAMPLE TRADERS',
      invoiceNo: '7536',
      invoiceDate: '2026-12-11',
      shippingPaise: 0,
      pricesIncludeTax: false,
      invoiceTotalPaise: 296800,
    });
    expect(invoice.items).toEqual([
      {
        description: '58019N - 1:64 MCLAREN F1 2 PACK PREMI / 2075',
        quantity: 1,
        amountPaise: 138340,
        gstPercent: 5,
        piecesInSet: 2,
        scale: '1:64',
      },
      {
        description: '25851 RD - 1:64 FERRARI F80 / 1075',
        quantity: 2,
        amountPaise: 143341,
        gstPercent: 5,
        piecesInSet: 1,
        scale: '1:64',
      },
      {
        description: 'Bbrago Display Box',
        quantity: 1,
        amountPaise: 1000,
        gstPercent: 18,
        piecesInSet: 1,
        scale: '',
      },
    ]);
    // Ferrari F80: ₹1,433.41 for two after the 33.33% discount, plus 5% GST = ₹752.54 each.
    expect(purchasePricePerPiece(invoice.items[1], invoice.items, invoice)).toBe(75254);
  });

  it('reads a shop invoice: your price, sets of 6, shipping shared by value, tax included', () => {
    const invoice = readInvoice(shopInvoice);
    expect(invoice).toMatchObject({
      supplierName: 'Sample Cars',
      invoiceNo: 'HWZ-2412-01',
      invoiceDate: '2026-12-24',
      shippingPaise: 35000,
      pricesIncludeTax: true,
      invoiceTotalPaise: 731000,
    });
    expect(
      invoice.items.map((item) => [item.quantity, item.amountPaise, item.piecesInSet]),
    ).toEqual([
      [1, 292000, 6],
      [2, 404000, 6],
    ]);
    const [white, metal] = invoice.items;
    // ₹2,920 + its share of ₹350 shipping (2,920 / 6,960) = ₹3,066.84 for the set.
    expect(purchasePricePerPiece(white, invoice.items, invoice)).toBe(306684);
    expect(purchasePricePerPiece(metal, invoice.items, invoice)).toBe(212158);
    // Rows the person deletes no longer take a share of shipping.
    expect(purchasePricePerPiece(white, [white], invoice)).toBe(327000);
  });

  it('shares GST printed only as totals by value when lines have no GST column', () => {
    const item = {
      description: 'A',
      quantity: 2,
      amountPaise: 10000,
      gstPercent: null,
      piecesInSet: 1,
      scale: '',
    };
    const other = { ...item, amountPaise: 30000 };
    expect(
      purchasePricePerPiece(item, [item, other], {
        shippingPaise: 0,
        taxTotalPaise: 2000,
        pricesIncludeTax: false,
      }),
    ).toBe(5250);
  });

  it('understands set sizes and the date formats suppliers print', () => {
    expect(piecesInSet('Set of 6 with collector cards')).toBe(6);
    expect(piecesInSet('HOT WHEELS F1 2025 10 PACK')).toBe(10);
    expect(piecesInSet('Ferrari F80')).toBe(1);
    expect(readDate('11-Dec-26')).toBe('2026-12-11');
    expect(readDate('24 December 2026')).toBe('2026-12-24');
    expect(readDate('05/01/2027')).toBe('2027-01-05');
    expect(readDate('2027-01-05')).toBe('2027-01-05');
  });
});
