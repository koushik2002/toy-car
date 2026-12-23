import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowRight,
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  PackageCheck,
  ShieldCheck,
  Sparkles,
  ShoppingCart,
  Truck,
} from 'lucide-react';
import { money, request, type CatalogueProduct, type CatalogueResult } from './api';
import { useResource } from './useResource';
import { useSession } from './session';
import { useCart } from './cart';
import { ProductCard } from './ProductCard';
import { useBrowsable, useOffers, useOverview } from './Layout';

const tabs = [
  { label: 'Fresh drops', query: 'sort=newest' },
  { label: 'Best sellers', query: 'sort=popular' },
  { label: 'Rare finds', query: 'rare=true&sort=newest' },
] as const;
const scaleWords: Record<string, string> = {
  '1:64': 'Pocket icons',
  '1:43': 'Desk favourites',
  '1:32': 'A closer look',
  '1:24': 'Statement pieces',
  '1:18': 'Centre of attention',
  '1:12': 'The showpiece',
  '1:100': 'Tiny treasures',
};
const budgets = [499, 799, 999, 1499];
/** "1:64" -> 64, so scales can be ordered; unknown formats sort last. */
const scaleSize = (scale: string) => Number(scale.split(':')[1]) || 0;

function useProducts(query: string | null) {
  const [items, setItems] = useState<CatalogueProduct[] | null>(null);
  useEffect(() => {
    if (!query) {
      setItems(null);
      return;
    }
    let live = true;
    setItems(null);
    void request<CatalogueResult>(`/products?${query}`).then(
      (result) => live && setItems(result.items),
      () => live && setItems([]),
    );
    return () => {
      live = false;
    };
  }, [query]);
  return items;
}

function ProductRow({ items, count }: { items: CatalogueProduct[] | null; count: number }) {
  if (!items)
    return (
      <>
        {Array.from({ length: count }, (_, i) => (
          <div key={i} className="skeleton skeleton-card" />
        ))}
      </>
    );
  return (
    <>
      {items.map((product) => (
        <ProductCard key={product.id} product={product} />
      ))}
    </>
  );
}

function SignInPrompt() {
  return (
    <div className="home-signin panel">
      <span className="eyebrow red">MEMBERS-ONLY GARAGE</span>
      <h3>Sign in to see the full collection.</h3>
      <p>
        Sign in to browse all cars, check stock and shop the latest drops. Creating an account takes
        a minute.
      </p>
      <div className="home-signin-actions">
        <Link className="btn btn-primary" to="/account/login">
          Sign in <ArrowRight size={17} />
        </Link>
        <Link className="btn" to="/account/register">
          Create an account
        </Link>
      </div>
    </div>
  );
}

export function HomePage() {
  const flagship = useResource<{
    items: { id: string; name: string; brand: string; pricePaise: number; photo: string | null }[];
  }>('/homepage/featured');
  const browsable = useBrowsable();
  const { user } = useSession();
  const overview = useOverview();
  const freeAbove = useCart().freeShippingAbovePaise;
  const [tab, setTab] = useState(0);
  const [offset, setOffset] = useState(0);
  const featuredPool = useProducts(browsable ? `${tabs[tab].query}&limit=10` : null);
  const rare = useProducts(browsable ? 'rare=true&limit=12' : null);
  const offerName = useOffers()[0] || '';
  const shop = (path: string) => (browsable ? path : '/account/login');

  // The garage photo has six pedestals; flagship cars with a photo take them in admin order.
  const podiumCars = (flagship.data?.items ?? []).filter((car) => car.photo).slice(0, 6);
  // Fresh drops / best sellers skip cars already standing on the pedestals.
  const podiumIds = new Set(podiumCars.map((car) => car.id));
  const featured = featuredPool
    ? [
        ...featuredPool.filter((product) => !podiumIds.has(product.id)),
        ...featuredPool.filter((product) => podiumIds.has(product.id)),
      ].slice(0, 4)
    : null;
  // Scale tiles follow the scales actually in stock, smallest models first.
  const scaleTiles = overview?.scales.length
    ? overview.scales
        .filter((scale) => scale.total > 0)
        .sort((a, b) => scaleSize(b.name) - scaleSize(a.name))
    : Object.keys(scaleWords).map((name) => ({ name, total: 0 }));
  const rareItems = rare ?? [];
  const visibleRare = rareItems.slice(offset, offset + 3);

  return (
    <>
      <section className="garage-hero" aria-labelledby="garage-hero-title">
        <h1 id="garage-hero-title" className="garage-hero-title">
          Welcome to Tiny Kars
        </h1>
        <div className="garage-hero-art">
          <div className="garage-stage">
            <img
              src={`${import.meta.env.BASE_URL}assets/tiny-kars-garage.webp`}
              alt="Sprint D, the Tiny Kars crew captain, in the collector's garage"
              width="1600"
              height="900"
              fetchPriority="high"
            />
            <span className="garage-stage-mask" aria-hidden="true" />
            <span className="garage-logo" aria-hidden="true">
              <img src={`${import.meta.env.BASE_URL}assets/brand/logo.jpg`} alt="" />
            </span>
            {podiumCars.map((car, i) => (
              <span
                key={`plate-${car.id}`}
                className={`garage-plate garage-plate-${i + 1}`}
                aria-hidden="true"
              >
                {car.brand}
              </span>
            ))}
            {podiumCars.map((car, i) => (
              <Link
                key={car.id}
                to={`/product/${car.id}`}
                className={`garage-podium garage-podium-${i + 1}`}
                aria-label={`${car.name} by ${car.brand}, ${money(car.pricePaise)}`}
              >
                <img src={car.photo!} alt="" loading="eager" />
                <span className="garage-podium-price">{money(car.pricePaise)}</span>
                <span className="garage-podium-name">{car.name}</span>
              </Link>
            ))}
            <Link className="garage-shop-link garage-stage-shop" to="/shop">
              <ShoppingCart aria-hidden="true" /> Shop Now <ArrowRight aria-hidden="true" />
            </Link>
          </div>
        </div>
        {podiumCars.length > 0 && (
          <div className="garage-mobile-cars" aria-label="Flagship cars">
            {podiumCars.map((car) => (
              <Link key={car.id} to={`/product/${car.id}`}>
                <img src={car.photo!} alt="" loading="lazy" />
                <span>
                  <small>{car.brand}</small>
                  <strong>{car.name}</strong>
                  <b>{money(car.pricePaise)}</b>
                </span>
              </Link>
            ))}
          </div>
        )}
        <div className="garage-hero-actions">
          <Link className="garage-shop-link" to="/shop">
            <ShoppingCart size={21} aria-hidden="true" /> Shop Now{' '}
            <ArrowRight size={18} aria-hidden="true" />
          </Link>
        </div>
      </section>
      <div className="promise-strip">
        <div className="container">
          <span>
            <ShieldCheck size={21} />
            <b>Collector-graded</b>
            <small>Every detail matters</small>
          </span>
          <span>
            <Truck size={21} />
            <b>48-hour dispatch</b>
            <small>Your garage can't wait</small>
          </span>
          <span>
            <PackageCheck size={21} />
            <b>Packed with care</b>
            <small>Arrives shelf-ready</small>
          </span>
          <span>
            <Sparkles size={21} />
            <b>New drops, always</b>
            <small>Keep the hunt alive</small>
          </span>
        </div>
      </div>
      {browsable && !!overview?.brands.length && (
        <section className="container brand-section">
          <div className="section-kicker">THE NAMES YOU KNOW. THE MODELS YOU WANT.</div>
          <div className="brand-rail">
            {overview.brands.map((brand, i) => (
              <Link
                key={brand.name}
                to={`/shop?brand=${encodeURIComponent(brand.name)}`}
                className={`brand-tile brand-${i % 9}`}
              >
                <strong>{brand.name}</strong>
                <span>
                  {brand.total} {brand.total === 1 ? 'model' : 'models'} <ArrowUpRight size={13} />
                </span>
              </Link>
            ))}
          </div>
        </section>
      )}
      <section className="container drops-section">
        <div className="section-top">
          <div>
            <span className="eyebrow red">STRAIGHT TO YOUR SHELF</span>
            <h2>
              YOUR NEXT <em>OBSESSION.</em>
            </h2>
          </div>
          <Link to={shop('/shop')} className="text-link">
            Shop the collection <ArrowUpRight size={17} />
          </Link>
        </div>
        {browsable ? (
          <>
            <div className="collection-tabs" role="tablist" aria-label="Featured collection">
              {tabs.map((item, index) => (
                <button
                  key={item.label}
                  role="tab"
                  aria-selected={tab === index}
                  className={tab === index ? 'active' : ''}
                  onClick={() => setTab(index)}
                >
                  {item.label}
                  {index === 0 && <span>JUST IN</span>}
                </button>
              ))}
              <span className="tabs-caption">Good things come in small scales.</span>
            </div>
            <div className="product-grid">
              <ProductRow items={featured} count={4} />
            </div>
            {featured && !featured.length && (
              <p className="muted">New models are being photographed. Check back soon.</p>
            )}
          </>
        ) : (
          <SignInPrompt />
        )}
      </section>
      {browsable && offerName && (
        <section className="container">
          <div className="offer-banner">
            <div className="offer-stamp">
              {offerName.split(' ')[0].toUpperCase()}
              <br />
              {offerName.split(' ').slice(1).join(' ').toUpperCase() || 'OFFER'}{' '}
              <span>01 / 64</span>
            </div>
            <div>
              <span className="eyebrow">LITTLE PRICE. BIG PERSONALITY.</span>
              <h2>
                THREE'S A <em>COLLECTION.</em>
              </h2>
              <p>
                Explore the models marked <strong>{offerName}</strong>. Your shelf will thank you.
              </p>
            </div>
            <Link to={`/shop?offer=${encodeURIComponent(offerName)}`} className="btn btn-dark">
              See the offer <ArrowUpRight size={19} />
            </Link>
          </div>
        </section>
      )}
      <section className="container scale-section">
        <div className="section-top">
          <div>
            <span className="eyebrow red">FIND YOUR PERFECT FIT</span>
            <h2>
              A WORLD IN <em>MINIATURE.</em>
            </h2>
          </div>
          <span className="muted">The scale is small. The passion isn't.</span>
        </div>
        <div className="scale-grid">
          {scaleTiles.map((scale, i) => (
            <Link key={scale.name} to={shop(`/shop?scale=${encodeURIComponent(scale.name)}`)}>
              <span className="scale-no">{String(i + 1).padStart(2, '0')}</span>
              <strong>{scale.name}</strong>
              <span>
                {scale.total
                  ? `${scaleWords[scale.name] ? `${scaleWords[scale.name]} · ` : ''}${scale.total} ${scale.total === 1 ? 'model' : 'models'}`
                  : scaleWords[scale.name]}
                <ArrowUpRight size={17} />
              </span>
            </Link>
          ))}
        </div>
        <div className="budget-row">
          <span>EVERY COLLECTOR. EVERY BUDGET.</span>
          {budgets.map((budget) => (
            <Link key={budget} to={shop(`/shop?maxPrice=${budget * 100}`)}>
              Under {money(budget * 100)} <ArrowUpRight size={14} />
            </Link>
          ))}
        </div>
      </section>
      {(!browsable || rareItems.length > 0 || !rare) && (
        <section className="rare-section">
          <div className="container">
            <div className="section-top">
              <div>
                <span className="eyebrow yellow">✦ THE THRILL OF THE HUNT</span>
                <h2>
                  HARD TO FIND.
                  <br />
                  <em>EASY TO FALL FOR.</em>
                </h2>
              </div>
              <div className="rare-section-actions">
                <p>
                  Chase pieces. Treasure hunts. Shelf legends.
                  <br />
                  When they're gone, they're gone.
                </p>
                {browsable && (
                  <div>
                    <button
                      className="icon-btn bordered"
                      aria-label="Previous rare models"
                      disabled={offset === 0}
                      onClick={() => setOffset(Math.max(0, offset - 1))}
                    >
                      <ChevronLeft />
                    </button>
                    <button
                      className="icon-btn bordered"
                      aria-label="Next rare models"
                      disabled={offset >= rareItems.length - 3}
                      onClick={() => setOffset(Math.min(rareItems.length - 3, offset + 1))}
                    >
                      <ChevronRight />
                    </button>
                    <Link className="text-link" to="/shop?rare=true">
                      All rare finds <ArrowUpRight size={17} />
                    </Link>
                  </div>
                )}
              </div>
            </div>
            {browsable ? (
              <div className="product-grid rare-grid">
                <ProductRow items={rare ? visibleRare : null} count={3} />
              </div>
            ) : (
              <SignInPrompt />
            )}
          </div>
        </section>
      )}
      <section className="container closing-section">
        <span className="eyebrow red">MORE THAN METAL. MORE THAN MINIATURE.</span>
        <h2>
          EVERY GREAT GARAGE
          <br />
          STARTS WITH <em>ONE CAR.</em>
        </h2>
        <p>
          Your first mainline. Your dream JDM. That impossible-to-find chase.
          <br />
          Whatever drives you, there's a little something here for it.
        </p>
        <Link className="garage-shop-link" to={user ? shop('/shop') : '/account/register'}>
          {user ? 'Make some shelf space' : 'Join the collectors'} <ArrowUpRight size={18} />
        </Link>
        <div className="closing-trust">
          <span>
            <Truck size={17} />{' '}
            {freeAbove ? `Free delivery above ${money(freeAbove)}` : 'Pan-India delivery'}
          </span>
          <span>
            <ShieldCheck size={17} /> Secure checkout
          </span>
          <span>
            <PackageCheck size={17} /> 7-day returns
          </span>
        </div>
      </section>
    </>
  );
}
