import { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, X } from 'lucide-react';
import { money, send, type CatalogueProduct } from '../api';
import { Modal, Photo, useUI } from '../ui';
import { useResource } from '../useResource';
import { useRole } from './shared';

type Car = Pick<CatalogueProduct, 'id' | 'name' | 'brand' | 'pricePaise'> & {
  photo: string | null;
};

export function GarageSettings({ close }: { close: () => void }) {
  const { csrfToken } = useRole();
  const ui = useUI();
  const current = useResource<{ items: Car[] }>('/admin/homepage/featured');
  const [selection, setSelection] = useState<Car[] | null>(null);
  const cars = selection ?? current.data?.items ?? [];
  const [busy, setBusy] = useState(false);
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setQuery(input.trim()), 250);
    return () => clearTimeout(timer);
  }, [input]);
  const results = useResource<{ items: CatalogueProduct[] }>(
    cars.length === 6 ? null : '/products?inStock=true&limit=12&q=' + encodeURIComponent(query),
  );
  const choices = (results.data?.items ?? []).filter(
    (p) => p.images[0]?.url && !p.requiresReview && !cars.some((c) => c.id === p.id),
  );
  function move(index: number, by: number) {
    const copy = [...cars];
    [copy[index], copy[index + by]] = [copy[index + by], copy[index]];
    setSelection(copy);
  }
  async function save() {
    setBusy(true);
    const saved = await ui.run(
      () =>
        send('PUT', '/admin/homepage/featured', { productIds: cars.map((c) => c.id) }, csrfToken),
      'Homepage updated.',
    );
    setBusy(false);
    if (saved) close();
  }
  return (
    <Modal
      title="Homepage cars"
      onClose={() => {
        if (!busy) close();
      }}
      className="garage-settings"
    >
      <p>
        Choose up to six published cars, left to right. Everyone can see their photos and prices.
        Sold-out cars are hidden. Empty spaces show the original artwork.
      </p>
      {current.error ? (
        <p role="alert">{current.error.message}</p>
      ) : current.loading ? (
        <p>Loading…</p>
      ) : (
        <>
          <div className="garage-settings-row">
            <strong>{cars.length} of 6 selected</strong>
            <button
              className="btn btn-primary btn-small"
              disabled={!selection || busy}
              onClick={() => void save()}
            >
              {busy ? 'Saving…' : 'Save homepage'}
            </button>
          </div>
          {cars.map((car, index) => (
            <div className="garage-settings-row" key={car.id}>
              <Photo url={car.photo} alt="" />
              <span>
                {index + 1}. {car.name}
                <small>
                  {car.brand} · {money(car.pricePaise)}
                </small>
              </span>
              <button
                className="icon-btn"
                aria-label={'Move ' + car.name + ' left'}
                disabled={busy || index === 0}
                onClick={() => move(index, -1)}
              >
                <ArrowUp size={16} />
              </button>
              <button
                className="icon-btn"
                aria-label={'Move ' + car.name + ' right'}
                disabled={busy || index === cars.length - 1}
                onClick={() => move(index, 1)}
              >
                <ArrowDown size={16} />
              </button>
              <button
                className="icon-btn"
                aria-label={'Remove ' + car.name}
                disabled={busy}
                onClick={() => setSelection(cars.filter((c) => c.id !== car.id))}
              >
                <X size={16} />
              </button>
            </div>
          ))}
          {cars.length < 6 && (
            <>
              <label>
                Find a car to add
                <input
                  value={input}
                  maxLength={100}
                  onChange={(event) => setInput(event.target.value)}
                  placeholder="Search by name, brand or SKU"
                />
              </label>
              {results.error ? (
                <p role="alert">{results.error.message}</p>
              ) : results.loading ? (
                <p>Searching…</p>
              ) : !choices.length ? (
                <p>
                  {query
                    ? 'No available matches. Try another name.'
                    : 'Publish an in-stock model with five photos to feature it here.'}
                </p>
              ) : (
                choices.map((car) => (
                  <div className="garage-settings-row" key={car.id}>
                    <Photo url={car.images[0].url} alt="" />
                    <span>
                      {car.name}
                      <small>
                        {car.brand} · {money(car.pricePaise)}
                      </small>
                    </span>
                    <button
                      className="btn btn-small"
                      disabled={busy}
                      aria-label={'Add ' + car.name}
                      onClick={() => setSelection([...cars, { ...car, photo: car.images[0].url }])}
                    >
                      Add
                    </button>
                  </div>
                ))
              )}
            </>
          )}
        </>
      )}
    </Modal>
  );
}
