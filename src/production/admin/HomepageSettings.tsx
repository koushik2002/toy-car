import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowDown, ArrowUp, Columns3, Plus, Search, X } from 'lucide-react';
import { money, request, send } from '../api';
import { Empty, Photo, useUI } from '../ui';
import { ColumnToggles, useColumnVisibility } from './SettingsColumns';
import { useRole } from './shared';
import './products.css';
import './settings.css';

type Item = {
  id: string;
  name: string;
  sku: string;
  pricePaise: number;
  available?: number;
  photo?: string | null;
};
const MAX = 8;
const columns = [
  { id: 'photo', label: 'Photo' },
  { id: 'sku', label: 'SKU' },
  { id: 'price', label: 'Price' },
  { id: 'stock', label: 'In stock' },
];

/** The cars on the homepage garage pedestals, as a sheet in homepage order (super admin only). */
export function HomepageSettings({ onDirty }: { onDirty: (dirty: boolean) => void }) {
  const ui = useUI();
  const { csrfToken } = useRole();
  const [items, setItems] = useState<Item[]>([]);
  const [saved, setSaved] = useState<string[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Item[]>([]);
  const [busy, setBusy] = useState(false);
  const [panel, setPanel] = useState(false);
  const visibility = useColumnVisibility(
    'tinykars.homepage.columns',
    columns.map((c) => c.id),
  );
  const shown = columns.filter((c) => visibility.isVisible(c.id));
  const ids = items.map((i) => i.id);
  const dirty = ids.join() !== saved.join();
  useEffect(() => onDirty(dirty), [dirty, onDirty]);

  useEffect(() => {
    void request<{ items: Item[] }>('/admin/homepage/featured').then(
      (r) => {
        setItems(r.items);
        setSaved(r.items.map((i) => i.id));
        setLoaded(true);
      },
      (e: Error) => {
        ui.toast(e.message, true);
        setLoaded(true);
      },
    );
    // Only fetch on entry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (!adding) return;
    const timer = setTimeout(() => {
      void request<{ items: (Item & { images: { url: string }[] })[] }>(
        `/admin/products?status=live&limit=12&q=${encodeURIComponent(query)}`,
      ).then(
        (r) => setResults(r.items.map((p) => ({ ...p, photo: p.images[0]?.url }))),
        () => setResults([]),
      );
    }, 250);
    return () => clearTimeout(timer);
  }, [query, adding]);

  function move(index: number, direction: number) {
    const target = index + direction;
    if (target < 0 || target >= items.length) return;
    const next = [...items];
    [next[index], next[target]] = [next[target], next[index]];
    setItems(next);
  }
  async function save() {
    setBusy(true);
    const ok = await ui.run(
      () => send('PUT', '/admin/homepage/featured', { productIds: ids }, csrfToken),
      'Homepage updated.',
    );
    if (ok) setSaved(ids);
    setBusy(false);
  }
  const candidates = results.filter((p) => !items.some((i) => i.id === p.id));

  return (
    <section className="panel table-panel psheet" aria-label="Homepage featured cars sheet">
      <div className="psheet-bar">
        <p>
          <b>Homepage featured cars</b> · up to {MAX} published models. The first six that are in
          stock and have a photo sit on the homepage garage pedestals; the rest step in when one
          sells out. Photos and prices follow the product registry. The list may also be empty.
        </p>
        <div className="psheet-actions">
          <button
            type="button"
            className="btn btn-small"
            aria-expanded={panel}
            onClick={() => setPanel(!panel)}
          >
            <Columns3 size={15} /> Columns
          </button>
          {dirty && (
            <>
              <span className="psheet-count" role="status">
                Unsaved changes
              </span>
              <button
                type="button"
                className="btn btn-small"
                disabled={busy}
                onClick={async () => {
                  const again = await request<{ items: Item[] }>('/admin/homepage/featured');
                  setItems(again.items);
                }}
              >
                Discard
              </button>
            </>
          )}
          <button
            className="btn btn-primary btn-small"
            type="button"
            disabled={busy || !dirty}
            onClick={() => void save()}
          >
            {busy ? 'Saving…' : 'Publish featured cars'}
          </button>
        </div>
      </div>
      {panel && (
        <ColumnToggles
          columns={columns}
          isVisible={visibility.isVisible}
          onChange={visibility.set}
          onClose={() => setPanel(false)}
          note="The order, the model name and the row buttons always show."
        />
      )}
      <div className="table-wrap product-sheet csheet">
        <table>
          <thead>
            <tr>
              <th>Order</th>
              <th>Model</th>
              {shown.map((c) => (
                <th key={c.id} className={c.id === 'price' || c.id === 'stock' ? 'num' : undefined}>
                  {c.label}
                </th>
              ))}
              <th>
                <span className="psheet-sr">Remove</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {items.map((p, index) => (
              <tr key={p.id}>
                <td className="set-order">
                  <span>{index + 1}</span>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`Move ${p.name} up`}
                    disabled={index === 0 || busy}
                    onClick={() => move(index, -1)}
                  >
                    <ArrowUp size={15} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`Move ${p.name} down`}
                    disabled={index === items.length - 1 || busy}
                    onClick={() => move(index, 1)}
                  >
                    <ArrowDown size={15} />
                  </button>
                </td>
                <td>
                  <b>{p.name}</b>
                </td>
                {shown.map((c) => (
                  <td
                    key={c.id}
                    className={c.id === 'price' || c.id === 'stock' ? 'num' : undefined}
                  >
                    {c.id === 'photo' ? (
                      p.photo ? (
                        <span className="set-thumb">
                          <Photo url={p.photo} alt="" />
                        </span>
                      ) : (
                        '—'
                      )
                    ) : c.id === 'sku' ? (
                      p.sku || '—'
                    ) : c.id === 'price' ? (
                      money(p.pricePaise)
                    ) : p.available === undefined ? (
                      '—'
                    ) : (
                      p.available
                    )}
                  </td>
                ))}
                <td className="psheet-rowact">
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`Remove ${p.name} from the homepage`}
                    disabled={busy}
                    onClick={() => setItems(items.filter((i) => i.id !== p.id))}
                  >
                    <X size={16} />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {loaded && !items.length && (
        <Empty
          title="No featured cars"
          detail="The homepage shows its own picks until you add some. Use Add row."
        />
      )}
      {adding && (
        <div className="set-picker">
          <div className="search-input">
            <Search size={17} />
            <input
              aria-label="Find featured product"
              placeholder="Search product name or SKU"
              value={query}
              autoFocus
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <ul>
            {candidates.map((p) => (
              <li key={p.id}>
                <span>
                  {p.name} <small>{p.sku}</small> · {money(p.pricePaise)}
                </span>
                <button
                  type="button"
                  className="btn btn-small"
                  disabled={items.length >= MAX || busy}
                  onClick={() => setItems([...items, p])}
                >
                  <Plus size={14} /> Add
                </button>
              </li>
            ))}
            {!candidates.length && <li className="muted">No other live models match.</li>}
          </ul>
        </div>
      )}
      <div className="psheet-foot">
        <button
          type="button"
          className="btn btn-small"
          aria-expanded={adding}
          disabled={items.length >= MAX && !adding}
          onClick={() => setAdding(!adding)}
        >
          <Plus size={15} /> {adding ? 'Close picker' : 'Add row'}
        </button>
        <span className="muted">
          {items.length} of {MAX} used.
        </span>
        <Link className="btn btn-small" to="/admin/products">
          Edit product photos & prices
        </Link>
        <Link className="btn btn-small" to="/">
          View homepage
        </Link>
      </div>
    </section>
  );
}
