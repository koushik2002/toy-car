import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ArrowRight, ChevronRight, SlidersHorizontal, X } from 'lucide-react';
import { catalogueQuery, money, request, type CatalogueProduct, type CatalogueResult } from './api';
import { ProductCard } from './ProductCard';
import { useOverview } from './Layout';
import { Empty, ErrorPanel, Modal } from './ui';

const budgets = [499, 799, 999, 1499];

export function ShopPage() {
  const [params, setParams] = useSearchParams();
  const overview = useOverview();
  const [drawer, setDrawer] = useState(false);
  const [items, setItems] = useState<CatalogueProduct[]>([]);
  const [result, setResult] = useState<CatalogueResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const pagination = useRef<AbortController | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [attempt, setAttempt] = useState(0);

  const brand = params.get('brand') || '';
  const series = params.get('series') || '';
  const scale = params.get('scale') || '';
  const condition = params.get('condition') || '';
  const year = params.get('year') || '';
  const q = params.get('q') || '';
  const rare = params.get('rare') === 'true';
  const inStock = params.get('inStock') === 'true';
  const offer = params.get('offer') || '';
  const sort = params.get('sort') || 'newest';
  // The slider works in whole rupees; the API filters in paise.
  const ceilingRupees = Math.max(
    1500,
    Math.ceil((overview?.priceRangePaise.max ?? 2999900) / 100 / 50) * 50,
  );
  const maxPrice = params.get('maxPrice') ? Number(params.get('maxPrice')) / 100 : ceilingRupees;
  const [slider, setSlider] = useState(maxPrice);
  useEffect(() => setSlider(maxPrice), [maxPrice]);

  const query = (() => {
    const copy = new URLSearchParams(params);
    copy.delete('cursor');
    return catalogueQuery(copy);
  })();

  useEffect(() => {
    const controller = new AbortController();
    setLoadingMore(false);
    setLoading(true);
    setError(null);
    void request<CatalogueResult>(`/products?${query}`, { signal: controller.signal }).then(
      (value) => {
        if (controller.signal.aborted) return;
        setResult(value);
        setItems(value.items);
        setLoading(false);
      },
      (reason: Error) => {
        if (controller.signal.aborted) return;
        setItems([]);
        setResult(null);
        setError(reason);
        setLoading(false);
      },
    );
    return () => {
      controller.abort();
      pagination.current?.abort();
    };
  }, [query, attempt]);

  async function loadMore() {
    if (!result?.nextCursor || loadingMore) return;
    const controller = new AbortController();
    pagination.current = controller;
    setError(null);
    setLoadingMore(true);
    try {
      const next = await request<CatalogueResult>(
        `/products?${query}&cursor=${encodeURIComponent(result.nextCursor)}`,
        { signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      setItems((current) => [...current, ...next.items]);
      setResult(next);
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason as Error);
    } finally {
      if (!controller.signal.aborted) setLoadingMore(false);
    }
  }

  function change(key: string, value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    if (key === 'brand') next.delete('series');
    next.delete('cursor');
    setParams(next);
  }

  const brands = overview?.brands ?? [];
  const seriesList = brand
    ? (brands.find((entry) => entry.name === brand)?.series ?? [])
    : (result?.facets.series ?? []);
  const scales = overview?.scales.map((entry) => entry.name) ?? result?.facets.scales ?? [];
  const conditions = result?.facets.conditions ?? [];
  const total = result?.total ?? 0;
  const chips = [...params.entries()].filter(([key]) => !['sort', 'cursor'].includes(key));
  const chipLabel = (key: string, value: string) =>
    key === 'maxPrice'
      ? `Under ${money(Number(value))}`
      : key === 'inStock'
        ? 'In stock'
        : key === 'rare'
          ? 'Rare finds'
          : key === 'q'
            ? `“${value}”`
            : key === 'year'
              ? `Made in ${value}`
              : value;

  const clearFilters = () => setParams(sort === 'newest' ? {} : { sort });
  const emptyShop = !loading && !error && !total && result?.facets.brands.length === 0;
  const filterBody = (
    <>
      <div className="filter-heading">
        <h3>{drawer ? (chips.length ? `${chips.length} selected` : 'All models') : 'Filters'}</h3>
        <button className="text-link" disabled={!chips.length} onClick={clearFilters}>
          Reset
        </button>
      </div>
      {brands.length > 0 && (
        <fieldset>
          <legend>Brand</legend>
          <div className="brand-options">
            {brands.map((entry) => (
              <label className="check-row" key={entry.name}>
                <input
                  type="checkbox"
                  checked={brand === entry.name}
                  onChange={() => change('brand', brand === entry.name ? '' : entry.name)}
                />
                <span>{entry.name}</span>
                <small>{entry.total}</small>
              </label>
            ))}
          </div>
        </fieldset>
      )}
      {seriesList.length > 0 && (
        <fieldset>
          <legend>Series</legend>
          <select
            aria-label="Filter by series"
            value={series}
            onChange={(event) => change('series', event.target.value)}
          >
            <option value="">All series</option>
            {seriesList.map((value) => (
              <option key={value}>{value}</option>
            ))}
          </select>
        </fieldset>
      )}
      {scales.length > 0 && (
        <fieldset>
          <legend>Scale</legend>
          <div className="filter-scale">
            {scales.map((value) => (
              <button
                key={value}
                className={scale === value ? 'active' : ''}
                aria-pressed={scale === value}
                onClick={() => change('scale', scale === value ? '' : value)}
              >
                {value}
              </button>
            ))}
          </div>
        </fieldset>
      )}
      <fieldset>
        <legend>
          Maximum price <span>{money(slider * 100)}</span>
        </legend>
        <input
          className="price-range"
          aria-label="Maximum price"
          type="range"
          min="0"
          max={ceilingRupees}
          step="50"
          value={Math.min(slider, ceilingRupees)}
          onChange={(event) => setSlider(Number(event.target.value))}
          onPointerUp={() =>
            change('maxPrice', slider >= ceilingRupees ? '' : String(slider * 100))
          }
          onKeyUp={() => change('maxPrice', slider >= ceilingRupees ? '' : String(slider * 100))}
        />
        <div className="range-labels">
          <span>₹0</span>
          <span>{money(ceilingRupees * 100)}</span>
        </div>
        <div className="quick-budgets">
          {budgets.map((value) => (
            <button
              className={maxPrice === value ? 'active' : ''}
              aria-pressed={maxPrice === value}
              key={value}
              onClick={() => change('maxPrice', maxPrice === value ? '' : String(value * 100))}
            >
              Under {money(value * 100)}
            </button>
          ))}
        </div>
      </fieldset>
      {conditions.length > 0 && (
        <fieldset>
          <legend>Condition</legend>
          {conditions.map((value) => (
            <label key={value} className="check-row">
              <input
                type="checkbox"
                checked={condition === value}
                onChange={() => change('condition', condition === value ? '' : value)}
              />
              {value}
            </label>
          ))}
        </fieldset>
      )}
      {!!result?.facets.years.length && (
        <fieldset>
          <legend>Year of manufacture</legend>
          <select
            aria-label="Filter by year of manufacture"
            value={year}
            onChange={(event) => change('year', event.target.value)}
          >
            <option value="">Any year</option>
            {(result?.facets.years ?? []).map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
        </fieldset>
      )}
      <fieldset>
        <legend>Availability</legend>
        <label className="check-row">
          <input
            type="checkbox"
            checked={inStock}
            onChange={() => change('inStock', inStock ? '' : 'true')}
          />
          In stock only
        </label>
        <label className="check-row">
          <input
            type="checkbox"
            checked={rare}
            onChange={() => change('rare', rare ? '' : 'true')}
          />
          ✦ Rare finds only
        </label>
        {(result?.facets.offers ?? []).map((value) => (
          <label className="check-row" key={value}>
            <input
              type="checkbox"
              checked={offer === value}
              onChange={() => change('offer', offer === value ? '' : value)}
            />
            {value}
          </label>
        ))}
      </fieldset>
    </>
  );

  const heading = rare
    ? 'THE RARE FINDS.'
    : offer
      ? `${offer.toUpperCase()}.`
      : q
        ? `THE SEARCH: ${q.toUpperCase()}`
        : brand
          ? `${brand.toUpperCase()}.`
          : scale
            ? `${scale} SCALE.`
            : 'THE COLLECTION.';

  return (
    <div className="container page shop-page">
      <div className="breadcrumbs">
        <Link to="/">Home</Link>
        <ChevronRight size={13} />
        The collection
      </div>
      {emptyShop ? (
        <section className="collection-soon">
          <span className="eyebrow yellow">TINY KARS · THE COLLECTION</span>
          <h1>
            NEW MODELS
            <br />
            COMING SOON.
          </h1>
          <p>
            We’re getting the first cars ready for the shop. Check back here for photos, prices and
            availability.
          </p>
          <Link className="btn btn-primary" to="/">
            Back to home <ArrowRight size={17} />
          </Link>
        </section>
      ) : (
        <>
          <div className="page-heading">
            <h1>{heading}</h1>
            {offer && <p>Models marked {offer}. Offer terms are confirmed at checkout.</p>}
          </div>
          <div className="shop-layout">
            <aside className="filter-sidebar" aria-label="Product filters">
              {filterBody}
            </aside>
            <div className="shop-results" aria-busy={loading}>
              <div className="shop-toolbar">
                <span role="status">
                  <strong>{loading ? '…' : total}</strong>{' '}
                  {total === 1 ? 'collectible' : 'collectibles'}
                </span>
                <button className="btn btn-small filter-mobile" onClick={() => setDrawer(true)}>
                  <SlidersHorizontal size={16} /> Filters{chips.length ? ` (${chips.length})` : ''}
                </button>
                <label className="sort-label">
                  Sort by{' '}
                  <select
                    value={sort}
                    aria-label="Sort products"
                    onChange={(event) => change('sort', event.target.value)}
                  >
                    <option value="newest">Latest drops</option>
                    <option value="popular">Best sellers</option>
                    <option value="price-asc">Price: low to high</option>
                    <option value="price-desc">Price: high to low</option>
                  </select>
                </label>
              </div>
              {chips.length > 0 && (
                <div className="active-filters">
                  {chips.map(([key, value]) => (
                    <button
                      key={key}
                      aria-label={`Remove filter ${chipLabel(key, value)}`}
                      onClick={() => change(key, '')}
                    >
                      {chipLabel(key, value)}
                      <X size={12} />
                    </button>
                  ))}
                  <button onClick={clearFilters}>Clear all</button>
                </div>
              )}
              {loading ? (
                <div className="product-grid shop-grid" aria-label="Loading products">
                  {Array.from({ length: 6 }, (_, i) => (
                    <div key={i} className="skeleton skeleton-card" />
                  ))}
                </div>
              ) : error && !items.length ? (
                <ErrorPanel error={error} retry={() => setAttempt((value) => value + 1)} />
              ) : items.length ? (
                <>
                  <div className="product-grid shop-grid">
                    {items.map((product) => (
                      <ProductCard key={product.id} product={product} />
                    ))}
                  </div>
                  {error && <p role="alert">Couldn’t load more models. Try again.</p>}
                  {result?.nextCursor && (
                    <button className="btn load-more" disabled={loadingMore} onClick={loadMore}>
                      {loadingMore ? 'Loading…' : 'Load more collectibles'} <ArrowRight size={16} />
                    </button>
                  )}
                  <p className="result-caption">
                    Showing {items.length} of {total} models · Prices shown in INR
                  </p>
                </>
              ) : (
                <Empty
                  title="No matching models"
                  detail={
                    chips.length
                      ? 'No models match these filters. Try widening your search.'
                      : 'The collection is being prepared. Please check back soon.'
                  }
                >
                  {chips.length > 0 && (
                    <button className="btn btn-primary" onClick={clearFilters}>
                      Reset filters
                    </button>
                  )}
                </Empty>
              )}
            </div>
          </div>
        </>
      )}
      {drawer && !emptyShop && (
        <Modal title="Filter models" onClose={() => setDrawer(false)} className="drawer">
          <div className="drawer-body mobile-filters">
            {filterBody}
            <button className="btn btn-primary full" onClick={() => setDrawer(false)}>
              {loading
                ? 'Updating…'
                : `Show ${total} ${total === 1 ? 'collectible' : 'collectibles'}`}{' '}
              <ArrowRight size={16} />
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
