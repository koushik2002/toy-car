/**
 * The client's real stock for the local demo, entered the way Stock in does it: one row per piece
 * with its own 7-digit SKU. Prices are in paise and include GST.
 *
 * - Supplier invoice 7536 (Manoghna Enterprises, 11 Dec 2026): purchase price = amount after the
 *   supplier's 33.33% discount plus 5% GST; sticker price = the MRP printed on the invoice line.
 *   The display box on the invoice is not stock.
 * - Supplier invoice HWZ-2412-01 (HW Zone, 24 Dec 2026): prices include tax; purchase price = the
 *   line's "your price" plus its share of the ₹350 shipping by value; sticker price = the printed
 *   price. Each line is a boxed set of 6 sold whole or car by car.
 *
 * Brand, category and scale are a best reading of the invoice text; the shop can change them
 * on the products page. Models stay hidden from the website until their five photos are added.
 *
 * Then one live demo event takes three pieces out to the stall, so the client can see how stock
 * goes into an event. Nothing is sold. scripts/demo-seed.ts enters all of it through the API.
 */
type Line = {
  name: string;
  scale: string;
  category: string;
  qty: number;
  purchase: number;
  sticker: number;
  pieces: number;
};
type Invoice = {
  supplier: { name: string; gstin: string; phone: string };
  invoiceNo: string;
  invoiceDate: string;
  shippingPaise: number;
  brand: string;
  lines: Line[];
};

export const realInvoices: Invoice[] = [
  {
    supplier: { name: 'Manoghna Enterprises', gstin: '29AKPPM0261L1ZP', phone: '9880214254' },
    invoiceNo: '7536',
    invoiceDate: '2026-12-11',
    shippingPaise: 0,
    brand: 'Bburago',
    lines: [
      {
        name: 'McLaren F1 2 Pack Premium',
        scale: '1:64',
        category: 'Formula 1',
        qty: 1,
        purchase: 145257,
        sticker: 207500,
        pieces: 2,
      },
      {
        name: 'Ferrari F1 2 Pack Premium',
        scale: '1:64',
        category: 'Formula 1',
        qty: 1,
        purchase: 145257,
        sticker: 207500,
        pieces: 2,
      },
      {
        name: 'Porsche 911 GT3 R',
        scale: '',
        category: 'Racing & GT',
        qty: 1,
        purchase: 209661,
        sticker: 299500,
        pieces: 1,
      },
      {
        name: 'Ferrari F80',
        scale: '1:64',
        category: 'Supercars',
        qty: 2,
        purchase: 75254,
        sticker: 107500,
        pieces: 1,
      },
      {
        name: 'Oracle Red Bull Racing RB21',
        scale: '',
        category: 'Formula 1',
        qty: 1,
        purchase: 83655,
        sticker: 119500,
        pieces: 1,
      },
    ],
  },
  {
    supplier: { name: 'HW Zone', gstin: '', phone: '+91 99251 92357' },
    invoiceNo: 'HWZ-2412-01',
    invoiceDate: '2026-12-24',
    shippingPaise: 35000,
    brand: 'Majorette',
    lines: [
      {
        name: 'Majorette BMW Edition White M Livery',
        scale: '',
        category: 'Sets',
        qty: 1,
        purchase: 306684,
        sticker: 319900,
        pieces: 6,
      },
      {
        name: 'Majorette BMW Edition Metal Cars',
        scale: '',
        category: 'Sets',
        qty: 2,
        purchase: 212158,
        sticker: 234300,
        pieces: 6,
      },
    ],
  },
];

export const demoEvent = {
  name: 'Bengaluru Diecast Meet (demo)',
  venue: 'Palace Grounds, Hall 2, Stall 14',
  // One piece of each of these models goes to the stall.
  takeOut: ['Ferrari F80', 'Oracle Red Bull Racing RB21', 'Majorette BMW Edition Metal Cars'],
};
