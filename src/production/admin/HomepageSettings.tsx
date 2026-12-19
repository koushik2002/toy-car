import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { money, request, send } from '../api';
import { useRole } from './shared';
type Item = { id: string; name: string; sku: string; pricePaise: number; photo?: string | null };
export function HomepageSettings() {
  const { csrfToken } = useRole();
  const [items, setItems] = useState<Item[]>([]),
    [query, setQuery] = useState(''),
    [results, setResults] = useState<Item[]>([]),
    [status, setStatus] = useState(''),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    void request<{ items: Item[] }>('/admin/homepage/featured').then(
      (r) => setItems(r.items),
      (e) => setStatus(e.message),
    );
  }, []);
  useEffect(() => {
    const timer = setTimeout(() => {
      void request<{ items: (Item & { images: { url: string }[] })[] }>(
        `/admin/products?status=live&limit=12&q=${encodeURIComponent(query)}`,
      ).then(
        (r) => setResults(r.items.map((p) => ({ ...p, photo: p.images[0]?.url }))),
        () => setResults([]),
      );
    }, 250);
    return () => clearTimeout(timer);
  }, [query]);
  function move(index: number, direction: number) {
    const next = [...items];
    const target = index + direction;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    setItems(next);
  }
  async function save() {
    setBusy(true);
    try {
      await send(
        'PUT',
        '/admin/homepage/featured',
        { productIds: items.map((item) => item.id) },
        csrfToken,
      );
      setStatus('Homepage updated.');
    } catch (error) {
      setStatus((error as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="panel">
      <h2>Homepage featured cars</h2>
      <p>Choose up to eight published models. Photos and prices follow the product registry.</p>
      <input
        aria-label="Find featured product"
        placeholder="Search product name or SKU"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      <div className="cr-list">
        {results
          .filter((p) => !items.some((i) => i.id === p.id))
          .map((p) => (
            <div className="cr-list-row" key={p.id}>
              <span>
                {p.name} · {money(p.pricePaise)}
              </span>
              <button
                type="button"
                className="btn btn-small"
                disabled={items.length >= 8 || busy}
                onClick={() => setItems([...items, p])}
              >
                Add
              </button>
            </div>
          ))}
      </div>
      <h3>Homepage order</h3>
      <div className="cr-list">
        {items.map((p, index) => (
          <div className="cr-list-row" key={p.id}>
            <span>
              {index + 1}. {p.name}
              <small>
                {p.sku} · {money(p.pricePaise)}
              </small>
            </span>
            <div className="table-actions">
              <button
                type="button"
                disabled={index === 0 || busy}
                className="btn btn-small"
                onClick={() => move(index, -1)}
              >
                Up
              </button>
              <button
                type="button"
                disabled={index === items.length - 1 || busy}
                className="btn btn-small"
                onClick={() => move(index, 1)}
              >
                Down
              </button>
              <button
                type="button"
                disabled={busy}
                className="btn btn-small"
                onClick={() => setItems(items.filter((i) => i.id !== p.id))}
              >
                Remove
              </button>
            </div>
          </div>
        ))}
      </div>
      <div className="billing-actions">
        <button
          className="btn btn-primary"
          type="button"
          disabled={busy}
          onClick={() => void save()}
        >
          Publish featured cars
        </button>
        <Link className="btn" to="/admin/products">
          Edit product photos & prices
        </Link>
        <Link className="btn" to="/">
          View homepage
        </Link>
      </div>
      <p role="status">{status}</p>
    </section>
  );
}
