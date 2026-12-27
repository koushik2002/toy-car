// Fills a deployed STAGING site with test data through its public API, signed in as the super
// admin, exactly as the screens do it: the shop's two real supplier invoices through Stock in,
// their categories through the products grid, and a live demo event with three pieces at the
// stall. It needs no database access and refuses to touch a site that already has stock.
//
//   npm run seed:staging -- https://staging.tinykars.com
//
// You are asked for the super admin's email and password (the password is not shown).
import { randomUUID } from 'node:crypto';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { demoEvent, realInvoices } from './real-catalogue.js';

const base = (process.argv[2] ?? '').replace(/\/$/, '');
if (!/^https?:\/\//.test(base))
  throw new Error('Give the site address, e.g. https://staging.tinykars.com');
if (
  /(^|\.)tinykars\.com$/.test(new URL(base).hostname) &&
  !new URL(base).hostname.startsWith('staging.')
)
  throw new Error('This script is for staging only. It never runs against the live shop.');
if (!stdin.isTTY) throw new Error('Run this in a Terminal so the password can be typed privately.');

const ask = createInterface({ input: stdin, output: stdout });
const email = (await ask.question('Super admin email: ')).trim();
ask.close();
const password = await hiddenPrompt('Password: ');

let cookie = '';
let csrf = '';
async function call<T = Record<string, unknown>>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      origin: base,
      ...(cookie ? { cookie } : {}),
      ...(csrf && method !== 'GET' ? { 'x-csrf-token': csrf } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const setCookie = response.headers
    .getSetCookie()
    .find((value) => value.startsWith('tk_session='));
  if (setCookie) cookie = setCookie.split(';')[0];
  const text = await response.text();
  if (!response.ok)
    throw new Error(`${method} ${path} failed (${response.status}): ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

const login = await call<{ csrfToken: string; user: { role: string } }>('POST', '/api/auth/login', {
  email,
  password,
});
csrf = login.csrfToken;
if (login.user?.role !== 'super_admin') throw new Error('Sign in with the super admin account.');

const sheet = await call<{ total: number }>('GET', '/api/admin/stock-sheet?limit=1');
if (sheet.total > 0)
  throw new Error(`This site already has ${sheet.total} pieces in stock. Nothing was changed.`);

for (const invoice of realInvoices) {
  const result = await call<{ receipt: { receiptNumber: string } }>('POST', '/api/admin/stock-in', {
    supplierName: invoice.supplier.name,
    supplierInvoiceNo: invoice.invoiceNo,
    supplierInvoiceDate: invoice.invoiceDate,
    shippingPaise: invoice.shippingPaise,
    note: `Supplier invoice ${invoice.invoiceNo} (staging test data)`,
    rows: invoice.lines.flatMap((line) =>
      Array.from({ length: line.qty }, () => ({
        name: line.name,
        brand: invoice.brand,
        scale: line.scale,
        purchasePricePaise: line.purchase,
        stickerPricePaise: line.sticker,
        piecesInSet: line.pieces,
      })),
    ),
  });
  stdout.write(
    `Stocked in ${invoice.supplier.name} ${invoice.invoiceNo} as ${result.receipt?.receiptNumber ?? 'a new receipt'}.\n`,
  );
}

// Categories through the products grid, like editing the Category column.
const categories = new Map<string, string>();
for (const name of new Set(
  realInvoices.flatMap((invoice) => invoice.lines.map((line) => line.category)),
)) {
  await call('POST', '/api/admin/categories', { name }).catch(() => undefined); // already there is fine
}
for (const item of (
  await call<{ items: { id: string; name: string }[] }>('GET', '/api/admin/categories')
).items)
  categories.set(item.name, item.id);
const grid = await call<{ rows: { id: string; version: number; name: string }[] }>(
  'GET',
  '/api/admin/catalogue-grid?limit=200',
);
const changes = grid.rows.flatMap((row) => {
  const line = realInvoices
    .flatMap((invoice) => invoice.lines)
    .find((item) => item.name === row.name);
  const categoryId = line && categories.get(line.category);
  return categoryId ? [{ id: row.id, version: row.version, changes: { categoryId } }] : [];
});
if (changes.length)
  await call('PATCH', '/api/admin/catalogue-grid', { batchId: randomUUID(), rows: changes });

// A live demo event: started 10 minutes ago, ends in 2 days (India time, as the form sends it).
const istLocal = (date: Date) => new Date(date.getTime() + 330 * 60_000).toISOString().slice(0, 16);
const created = await call<{ event: { id: string } }>('POST', '/api/events', {
  name: demoEvent.name,
  venue: demoEvent.venue,
  startsAt: istLocal(new Date(Date.now() - 10 * 60_000)),
  endsAt: istLocal(new Date(Date.now() + 2 * 86_400_000)),
});
const pieces = await call<{ items: { code: string; name: string; status: string }[] }>(
  'GET',
  '/api/admin/stock-sheet?limit=100',
);
for (const name of demoEvent.takeOut) {
  const piece = pieces.items.find((item) => item.name === name && item.status === 'in_stock');
  if (piece)
    await call('POST', `/api/events/${created.event.id}/scan`, {
      code: piece.code,
      direction: 'out',
      idempotencyKey: randomUUID(),
    });
}
await call('POST', '/api/auth/logout', {});
stdout.write(
  `Done: ${pieces.items.length} pieces in stock, demo event "${demoEvent.name}" is live with ${demoEvent.takeOut.length} pieces at the stall.\n`,
);

function hiddenPrompt(label: string) {
  return new Promise<string>((resolve) => {
    stdout.write(label);
    stdin.setRawMode(true);
    stdin.resume();
    let value = '';
    const onData = (chunk: Buffer) => {
      for (const char of chunk.toString('utf8')) {
        if (char === '\r' || char === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          stdout.write('\n');
          resolve(value);
          return;
        }
        if (char === '\u0003') process.exit(1);
        value = char === '\u007f' ? value.slice(0, -1) : value + char;
      }
    };
    stdin.on('data', onData);
  });
}
