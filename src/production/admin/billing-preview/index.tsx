import { useState, useRef, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ArrowRight,
  Barcode,
  CalendarDays,
  Check,
  ChevronDown,
  CircleCheck,
  ClipboardList,
  CreditCard,
  Download,
  History,
  IndianRupee,
  Landmark,
  Plus,
  Printer,
  ReceiptText,
  Search,
  ShoppingBasket,
  Split,
  Store,
  Trash2,
  Undo2,
  UserRound,
  X,
} from 'lucide-react';
import '@fontsource/dm-sans/latin-400.css';
import '@fontsource/dm-sans/latin-600.css';
import '@fontsource/dm-sans/latin-700.css';
import './sheet.css';
import logo from '../../../../public/assets/brand/logo.jpg';
import supra from '../../../../public/assets/products/car-0-small.webp';
import nissan from '../../../../public/assets/products/car-1-small.webp';
import mustang from '../../../../public/assets/products/car-2-small.webp';
import {
  emptyDraft,
  groupPieces,
  paise,
  removePiece,
  scanPiece,
  type Piece,
  type Row,
} from './sheet';

const store = 'Shop counter',
  fair = 'Pune Auto Fair';
const pieces: Piece[] = ([store, fair] as const).flatMap((place, i) => [
  ...[1, 2, 3].map((n) => ({
    name: 'Nissan GT-R',
    photo: nissan,
    sku: 'TK-002',
    price: 50000,
    kind: 'Regular' as const,
    serial: String(100000 + 100 * i + n),
    place,
  })),
  {
    name: 'Ford Mustang',
    photo: mustang,
    sku: 'TK-003',
    price: 30000,
    kind: 'Custom',
    serial: String(100004 + 100 * i),
    place,
  },
  {
    name: 'Toyota Supra',
    photo: supra,
    sku: 'TK-004',
    price: 45000,
    kind: 'Regular',
    serial: String(100005 + 100 * i),
    place,
  },
]);
const currency = (n: number) =>
  isFinite(n)
    ? '₹' +
      (n / 100).toLocaleString('en-IN', {
        minimumFractionDigits: n % 100 ? 2 : 0,
        maximumFractionDigits: 2,
      })
    : '—';
const when = (date: Date) =>
  date.toLocaleDateString('en-GB', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
const methods = ['Cash', 'UPI', 'Card'] as const;
type Mode = (typeof methods)[number] | 'Split';
type Bill = {
  id: string;
  date: Date;
  place: Piece['place'];
  customer: string;
  phone: string;
  rows: Row[];
  amounts: number[];
  total: number;
  coupon: number;
};
const zero = ['', '', ''];
const paidBy = (bill: Bill) =>
  methods.filter((_, i) => bill.amounts[i] > 0).join(' + ') || 'No charge';
const kindOf = (b: Bill) =>
  new Set(b.rows.map((r) => r.kind)).size > 1 ? 'Mixed' : b.rows[0].kind;
const today = new Date();
function sampleBill(id: string, index: number, method: number, name: string): Bill {
  const unit = { ...pieces[index], serial: '98' + id };
  return {
    id: 'TK-' + id,
    date: today,
    place: store,
    customer: name,
    phone: '',
    rows: groupPieces({ ...emptyDraft(), pieces: [unit] }),
    amounts: methods.map((_, i) => (method === i ? unit.price : 0)),
    total: unit.price,
    coupon: 0,
  };
}
const samples = [
  sampleBill('1042', 0, 1, 'Sagar'),
  sampleBill('1041', 3, 0, 'Walk-in'),
  sampleBill('1040', 4, 2, 'Asha'),
];

function Summary({ bill, back, next }: { bill: Bill; back: () => void; next: () => void }) {
  return (
    <section className="card receipt">
      <div className="receiptHead">
        <CircleCheck size={32} />
        <div>
          <h2>Sample bill {bill.id}</h2>
          <p>
            {bill.place} · {when(bill.date)}
          </p>
        </div>
      </div>
      <p>
        {bill.customer} {bill.phone}
      </p>
      {bill.rows.map((r) => (
        <div className="line" key={r.sku}>
          <div>
            <b>
              {r.name} × {r.serials.length}
            </b>
            <small>
              {r.serials.join(', ')}
              {r.discount > 0 ? ' · Discount ' + currency(r.discount) : ''}
            </small>
          </div>
          <b>{currency(r.price * r.serials.length - r.discount)}</b>
        </div>
      ))}
      {bill.coupon > 0 && (
        <div className="line">
          Coupon <b>−{currency(bill.coupon)}</b>
        </div>
      )}
      <h2 className="line">
        Total <span>{currency(bill.total)}</span>
      </h2>
      {methods.map(
        (m, i) =>
          !!bill.amounts[i] && (
            <div className="line" key={m}>
              {m}
              <b>{currency(bill.amounts[i])}</b>
            </div>
          ),
      )}
      <p>Sample only · No money collected</p>
      <div className="tools noPrint">
        <button onClick={back}>Back</button>
        <button onClick={() => window.print()}>
          <Printer /> Print / Save PDF
        </button>
        <button className="primary" onClick={next}>
          Next customer <ArrowRight />
        </button>
      </div>
    </section>
  );
}

function HistorySheet({ bills, open }: { bills: Bill[]; open: (b: Bill) => void }) {
  const [query, search] = useState(''),
    [kind, filter] = useState('All'),
    [method, select] = useState('All'),
    [date, setDate] = useState('today');
  const visible = bills.filter(
    (b) =>
      (date === 'all' || when(b.date) === when(today)) &&
      (kind === 'All' || kindOf(b) === kind || b.rows.some((row) => row.kind === kind)) &&
      (method === 'All' ||
        paidBy(b).includes(method) ||
        (method === 'Split' && b.amounts.filter(Boolean).length > 1)) &&
      [b.id, b.customer, b.phone, b.place, ...b.rows.flatMap((r) => [r.name, r.sku, ...r.serials])]
        .join(' ')
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const total = visible.reduce((n, b) => n + b.total, 0);
  function download() {
    const csv = [
      ['Date', 'Invoice', 'Customer', 'Stock', 'Payment', 'Amount (INR)'],
      ...visible.map((b) => [
        when(b.date),
        b.id,
        b.customer,
        kindOf(b),
        paidBy(b),
        (b.total / 100).toFixed(2),
      ]),
    ]
      .map((row) =>
        row
          .map((v) => '"' + v.replace(/^[\s]*[=+@-]/, "'$&").replaceAll('"', '""') + '"')
          .join(','),
      )
      .join('\r\n');
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob(['\uFEFF' + csv], { type: 'text/csv' }));
    link.download = 'sample-bills.csv';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
  return (
    <section className="card history">
      <div className="tools">
        <label className="search">
          <Search />
          <input
            aria-label="Search bills"
            value={query}
            onChange={(e) => search(e.target.value)}
            placeholder="Bill, customer or barcode"
          />
        </label>
        <select aria-label="Date" value={date} onChange={(e) => setDate(e.target.value)}>
          <option value="today">Today</option>
          <option value="all">All dates</option>
        </select>
        <select aria-label="Stock type" value={kind} onChange={(e) => filter(e.target.value)}>
          <option value="All">All stock</option>
          {['Regular', 'Custom', 'Mixed'].map((k) => (
            <option key={k}>{k}</option>
          ))}
        </select>
        <select aria-label="Payment method" value={method} onChange={(e) => select(e.target.value)}>
          <option value="All">All payments</option>
          {[...methods, 'Split'].map((k) => (
            <option key={k}>{k}</option>
          ))}
        </select>
        <button onClick={download}>
          <Download />
          Export CSV
        </button>
      </div>
      <div className="metrics">
        {[
          ['Total sales', currency(total)],
          ['Received', currency(total)],
          ['Balance', currency(0)],
          ['Bills', visible.length],
        ].map(([k, v]) => (
          <div key={k}>
            <small>{k}</small>
            <strong>{v}</strong>
          </div>
        ))}
      </div>
      <div className="historyRows">
        <div className="head">
          <span>Bill no.</span>
          <span>Date</span>
          <span>Customer</span>
          <span>Stock</span>
          <span>Payment</span>
          <span>Amount</span>
          <span>Actions</span>
        </div>
        {visible.map((b) => (
          <div key={b.id}>
            <b>{b.id}</b>
            <span>{when(b.date)}</span>
            <span>
              {b.customer}
              <small>{b.place}</small>
            </span>
            <span>{kindOf(b)}</span>
            <span>{paidBy(b)}</span>
            <b>{currency(b.total)}</b>
            <button onClick={() => open(b)}>View</button>
          </div>
        ))}
        {!visible.length && <p>No matching bills. Try a different filter.</p>}
      </div>
    </section>
  );
}

function Desk({
  active,
  place,
  bills,
  save,
  history,
  openHistory,
}: {
  active: boolean;
  place: Piece['place'];
  bills: Bill[];
  save: (b: Bill) => void;
  history: boolean;
  openHistory: (value: boolean) => void;
}) {
  const [draft, setDraft] = useState(emptyDraft);
  const [method, choose] = useState<Mode>('Cash'),
    [split, divide] = useState(zero);
  const [name, setName] = useState(''),
    [phone, setPhone] = useState(''),
    [coupon, setCoupon] = useState('');
  const [find, setFind] = useState(false),
    [query, setQuery] = useState(''),
    [detail, expand] = useState(''),
    [bill, show] = useState<Bill | null>(null);
  const [customer, details] = useState(false);
  const scan = useRef<HTMLInputElement>(null);
  const rows = groupPieces(draft);
  const sold = new Set(bills.flatMap((b) => b.rows.flatMap((r) => r.serials)));
  const options = pieces.filter(
    (p) =>
      p.place === place && !sold.has(p.serial) && !draft.pieces.some((s) => s.serial === p.serial),
  );
  const available = options.filter((p) =>
    [p.name, p.serial, p.sku].join(' ').toLowerCase().includes(query.toLowerCase()),
  );
  const subtotal = rows.reduce((n, r) => n + r.serials.length * r.price, 0);
  const discount = rows.reduce((n, r) => n + r.discount, 0);
  const promo = coupon.trim().toUpperCase();
  const couponAmount =
    promo === 'TINY50' ? Math.min(10000, Math.floor((subtotal - discount) / 2)) : 0;
  const total = subtotal - discount - couponAmount;
  const amounts =
    method === 'Split' ? split.map(paise) : methods.map((m) => (m === method ? total : 0));
  const due = total - amounts.reduce((n, v) => n + v, 0);
  const error = rows.some((r) => !isFinite(r.discount) || r.discount > r.price * r.serials.length)
    ? 'Check the discount on each row.'
    : promo && promo !== 'TINY50'
      ? 'Use TINY50 or clear the coupon.'
      : !isFinite(due)
        ? 'Check payment amounts.'
        : due !== 0
          ? currency(Math.abs(due)) + (due > 0 ? ' still due' : ' overpaid')
          : '';
  function focus() {
    scan.current?.focus({ preventScroll: true });
  }
  useEffect(() => {
    if (active && !history && !bill && window.matchMedia('(pointer:fine)').matches) focus();
  }, [active, history, bill]);
  function add(code: string) {
    if (!code.trim()) return;
    setDraft((current) => scanPiece(current, code, pieces, place, sold));
    if (scan.current) scan.current.value = '';
    setFind(false);
    setQuery('');
    focus();
  }
  function remove(serial: string) {
    setDraft((current) => removePiece(current, serial));
    focus();
  }
  function clear() {
    setDraft(emptyDraft());
    choose('Cash');
    divide(zero);
    setName('');
    setPhone('');
    setCoupon('');
    details(false);
    expand('');
    setFind(false);
    setQuery('');
    if (scan.current) scan.current.value = '';
  }
  function generate() {
    if (error || !rows.length || bill) return;
    const next = {
      id: 'TK-' + (1040 + bills.length),
      date: new Date(),
      place,
      customer: name.trim() || 'Walk-in',
      phone,
      rows,
      amounts,
      total,
      coupon: couponAmount,
    };
    save(next);
    show(next);
    clear();
  }
  function payment(i: number, value: string) {
    const copy = [...split];
    copy[i] = value;
    if (i === 0 && (!copy[2] || paise(copy[2]) === 0)) {
      copy[1] =
        value && isFinite(paise(value)) ? String(Math.max(0, total - paise(value)) / 100) : '';
    }
    divide(copy);
  }
  const [savedFromHistory, fromHistory] = useState(false);
  if (bill)
    return (
      <Summary
        bill={bill}
        back={() => {
          show(null);
          openHistory(savedFromHistory);
        }}
        next={() => {
          show(null);
          openHistory(false);
        }}
      />
    );
  return (
    <>
      <div className="tabs">
        <button aria-pressed={!history} onClick={() => openHistory(false)}>
          <ReceiptText />
          New Bill
        </button>
        <button aria-pressed={history} onClick={() => openHistory(true)}>
          <History />
          Bill History
        </button>
      </div>
      {history ? (
        <HistorySheet
          bills={bills.filter((b) => b.place === place)}
          open={(b) => {
            fromHistory(true);
            show(b);
          }}
        />
      ) : (
        <div className="desk">
          <div className="entry">
            <section className="card scanner">
              <div className="spread">
                <h2>
                  <Barcode /> Scan barcode
                </h2>
                <button
                  className="link"
                  onClick={() => {
                    setFind(!find);
                    setQuery('');
                  }}
                >
                  <Search />
                  {find ? 'Close search' : 'Find product'}
                </button>
              </div>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  add(scan.current?.value || '');
                }}
              >
                <input
                  ref={scan}
                  aria-label="Scan barcode"
                  placeholder="Scan or type a barcode"
                  autoComplete="off"
                  inputMode="numeric"
                />
                <button className="dark">
                  <Plus /> Add
                </button>
              </form>
              {find && (
                <div className="results">
                  <input
                    autoFocus
                    aria-label="Find a car"
                    placeholder="Search model, SKU or barcode"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                  {available.map((p) => (
                    <button key={p.serial} onClick={() => add(p.serial)}>
                      {p.name} · {p.serial} <Plus />
                    </button>
                  ))}
                  {!available.length && <small>No available pieces match.</small>}
                </div>
              )}
              <div className="samples">
                <small>Try a scan</small>
                {options.slice(0, 5).map((p) => (
                  <button key={p.serial} title={p.name} onClick={() => add(p.serial)}>
                    {p.serial}
                  </button>
                ))}
                {!options.length && <small>No more sample pieces here.</small>}
              </div>
              {draft.feedback && (
                <div className={draft.error ? 'notice bad' : 'notice'} role="status">
                  {draft.error ? null : <Check />}
                  {draft.feedback}
                </div>
              )}
            </section>
            <section className="card sheet">
              <div className="spread pad">
                <h2>
                  Bill items <em>{draft.pieces.length}</em>
                </h2>
                <button
                  className="link"
                  disabled={!draft.pieces.length}
                  onClick={() => remove(draft.pieces.at(-1)!.serial)}
                >
                  <Undo2 />
                  Undo last scan
                </button>
              </div>
              <div className="grid head">
                <span>No.</span>
                <span>SKU</span>
                <span>Product name</span>
                <span>Qty</span>
                <span>Price</span>
                <span>Disc. ₹</span>
                <span>Net price</span>
                <span />
              </div>
              {!rows.length && (
                <div className="empty">
                  <ShoppingBasket />
                  <b>Scan your first car</b>
                  <small>
                    Try {options[0]?.serial || 'a barcode'} above to start a sample bill.
                  </small>
                </div>
              )}
              {rows.map((r, i) => (
                <div key={r.sku} className="product">
                  <div className="grid item">
                    <span>{i + 1}</span>
                    <span>{r.sku}</span>
                    <button
                      className="model"
                      onClick={() => expand(detail === r.sku ? '' : r.sku)}
                      aria-expanded={detail === r.sku}
                    >
                      <img src={r.photo} alt="" />
                      <span>
                        {r.name}
                        <small>
                          {r.serials.length} {r.serials.length === 1 ? 'barcode' : 'barcodes'}{' '}
                          <ChevronDown />
                        </small>
                      </span>
                    </button>
                    <b className="qty">{r.serials.length}</b>
                    <span className="price">{currency(r.price)}</span>
                    <label className="disc">
                      <span>Disc. ₹</span>
                      <input
                        aria-label={'Discount for ' + r.name}
                        inputMode="decimal"
                        placeholder="0"
                        value={draft.discounts[r.sku] || ''}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            discounts: { ...draft.discounts, [r.sku]: e.target.value },
                          })
                        }
                      />
                    </label>
                    <b className="net">{currency(r.price * r.serials.length - r.discount)}</b>
                    <button
                      className="icon"
                      aria-label={'Remove one ' + r.name}
                      title="Remove last piece"
                      onClick={() => remove(r.serials.at(-1)!)}
                    >
                      <Trash2 />
                    </button>
                  </div>
                  {detail === r.sku && (
                    <div className="codes">
                      {r.serials.map((code) => (
                        <button
                          key={code}
                          aria-label={'Remove ' + code}
                          onClick={() => remove(code)}
                        >
                          {code} <X />
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ))}
              <div className="spread foot">
                <span>
                  {rows.length} {rows.length === 1 ? 'model' : 'models'} · {draft.pieces.length}{' '}
                  {draft.pieces.length === 1 ? 'piece' : 'pieces'}
                </span>
                <b>Subtotal {currency(subtotal)}</b>
              </div>
            </section>
            <section className="card optional">
              <button className="link" aria-expanded={customer} onClick={() => details(!customer)}>
                <UserRound /> {name || 'Walk-in customer'} <small>Optional details</small>
                <ChevronDown />
              </button>
              {customer && (
                <div className="tools">
                  <input
                    aria-label="Name"
                    placeholder="Customer name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                  <input
                    type="tel"
                    aria-label="Mobile"
                    placeholder="Mobile number"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                  />
                </div>
              )}
            </section>
          </div>
          <aside className="card pay">
            <div className="spread">
              <h2>Payment</h2>
              <span className="location">Bill no. assigned on save</span>
            </div>
            <div className="due">
              <small>Amount to pay</small>
              <strong>{currency(total)}</strong>
            </div>
            <div className="line">
              Subtotal <b>{currency(subtotal)}</b>
            </div>
            <div className="line">
              Discount <b>−{currency(discount + couponAmount)}</b>
            </div>
            <details>
              <summary>Apply coupon</summary>
              <input
                aria-label="Coupon"
                value={coupon}
                placeholder="Try TINY50"
                onChange={(e) => setCoupon(e.target.value)}
              />
              <small>Sample TINY50 · 50% off, up to ₹100</small>
            </details>
            <h3>Payment method</h3>
            <div className="methods">
              {(
                [
                  ['Cash', IndianRupee],
                  ['UPI', Landmark],
                  ['Card', CreditCard],
                  ['Split', Split],
                ] as const
              ).map(([mode, Icon]) => (
                <button key={mode} aria-pressed={mode === method} onClick={() => choose(mode)}>
                  <Icon />
                  {mode}
                </button>
              ))}
            </div>
            {method === 'Split' && (
              <div className="split">
                {methods.map((m, i) => (
                  <label key={m}>
                    {m} ₹
                    <input
                      aria-label={m + ' amount'}
                      placeholder="0"
                      inputMode="decimal"
                      value={split[i]}
                      onChange={(e) => payment(i, e.target.value)}
                    />
                  </label>
                ))}
              </div>
            )}
            {error ? (
              <p role="alert" className="notice bad">
                {error}
              </p>
            ) : (
              method === 'Split' && (
                <p className="notice" role="status">
                  ₹0 remaining
                </p>
              )
            )}
            <button
              className="primary issue"
              onClick={() => {
                fromHistory(false);
                generate();
              }}
              disabled={!rows.length || !!error}
            >
              Generate Bill <ArrowRight />
            </button>
            <small className="hint">Sample only · No stock or money moves</small>
          </aside>
        </div>
      )}
    </>
  );
}
function App() {
  const [place, locate] = useState<Piece['place']>(store),
    [bills, setBills] = useState(samples);
  const [history, openHistory] = useState(false);
  return (
    <>
      <nav className="noPrint">
        <img src={logo} alt="Tiny Kars" />
        <small>SELLER DESK</small>
        {(
          [
            ['Billing', store, ReceiptText],
            ['Events', fair, CalendarDays],
          ] as const
        ).map(([title, value, Icon]) => (
          <button
            aria-pressed={place === value}
            key={title}
            onClick={() => {
              locate(value);
              openHistory(false);
            }}
          >
            <Icon />
            {title}
          </button>
        ))}
        <div className="demo">
          <ClipboardList />
          Billing preview<small>Sample data resets when you reload.</small>
        </div>
      </nav>
      <main>
        <header className="noPrint">
          <h1>{place === store ? 'Billing' : 'Event billing'}</h1>
          <span>
            <Store />
            {place}
          </span>
          <time>{when(today)}</time>
        </header>
        {([store, fair] as const).map((location) => (
          <div hidden={location !== place} key={location}>
            <Desk
              active={location === place}
              place={location}
              bills={bills}
              save={(b) => setBills((prev) => [b, ...prev])}
              history={history}
              openHistory={openHistory}
            />
          </div>
        ))}
      </main>
    </>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
