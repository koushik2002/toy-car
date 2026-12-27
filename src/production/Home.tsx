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
import { imageUrl, money, request, type CatalogueProduct, type CatalogueResult } from './api';
import { useSession } from './session';
import { useCart } from './cart';
import { ProductCard } from './ProductCard';
import { useBrowsable, useEventAnnouncement, useOffers, useOverview } from './Layout';
import { Modal } from './ui';
import { useResource } from './useResource';
import './garage.css';
import { EventMessage } from './EventMessage';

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
};
const budgets = [499, 799, 999, 1499];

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

function scaleRatio(scale: string) {
  return Number(/^1:(\d+)$/.exec(scale)?.[1]) || 0;
}

function ScaleCar({ scale }: { scale: string }) {
  const ratio = scaleRatio(scale);
  // Compare the same 4.5 m coupe at each scale. Some catalogue entries are sets, without a ratio.
  const length = ratio > 0 ? 450 / ratio : null;
  return (
    <>
      <span className="scale-art" aria-hidden="true">
        <svg
          viewBox="0 0 240 88"
          style={{ width: length ? Math.min(100, length * 4) + '%' : '70%' }}
        >
          <path
            fill="currentColor"
            d="M4 60l4-15 8-6 49-11 32-18q7-4 19-4h32q10 0 20 6l24 15 36 5 6 8-2 19-8 6h-14a23 23 0 0 0-46 0H76a23 23 0 0 0-46 0H9z"
          />
          <path
            fill="#131a25"
            d="M75 28l28-16 10-2h20l-4 17zm61-1 3-17h9q7 0 16 6l14 10zm-58 29 78-8-8 11H80zM7 54l23-4-4 9H6zm212-17h13v6h-15z"
          />
          <path
            fill="none"
            stroke="#fff"
            strokeWidth="2"
            d="M10 45l20-4-9 5H10m24-9 135-7m-67-20 12-2h34"
          />
          <path
            fill="none"
            stroke="#111b2a"
            strokeWidth="2"
            d="M81 32l3 18m65-19-5 17m-10-12h9m59-4 6-8h22"
          />
          {[53, 187].map((x) => (
            <g key={x} transform={`translate(${x} 65)`}>
              <circle r="20" fill="#0a101a" stroke="currentColor" strokeWidth="2" />
              <circle r="13" fill="none" stroke="#f5f7ff" strokeWidth="2" />
              <path d="M0-13V13M-13 0H13M-9-9 9 9M9-9-9 9" stroke="#a8b6c6" strokeWidth="2" />
              <circle r="5" fill="currentColor" />
            </g>
          ))}
        </svg>
      </span>
      <strong>{scale}</strong>
      {length && <small>≈ {Number(length.toFixed(1))} cm</small>}
    </>
  );
}

export function HomePage() {
  const browsable = useBrowsable();
  const { user } = useSession();
  const overview = useOverview();
  const freeAbove = useCart().freeShippingAbovePaise;
  const [tab, setTab] = useState(0);
  const [page, setPage] = useState(0);
  const [offset, setOffset] = useState(0);
  const featuredPool = useProducts(browsable ? `${tabs[tab].query}&limit=12` : null);
  const rare = useProducts(browsable ? 'rare=true&limit=12' : null);
  const flagship = useResource<{
    items: { id: string; name: string; brand: string; pricePaise: number; photo: string | null }[];
  }>('/homepage/featured');

  const [brokenPhotos, setBrokenPhotos] = useState<string[]>([]);
  const podiumCars = (flagship.data?.items ?? [])
    .filter((car) => imageUrl(car.photo) && !brokenPhotos.includes(car.id))
    .slice(0, 6);
  const podiumIds = new Set(podiumCars.map((car) => car.id));
  const featured = featuredPool
    ? [
        ...featuredPool.filter((p) => !podiumIds.has(p.id)),
        ...featuredPool.filter((p) => podiumIds.has(p.id)),
      ].slice(page * 4, page * 4 + 4)
    : null;
  const offerName = useOffers()[0] || '';

  const emptyShop = overview?.productCount === 0;
  const availableScales = overview
    ? overview.scales.map(({ name }) => name).sort((a, b) => scaleRatio(b) - scaleRatio(a))
    : Object.keys(scaleWords);
  const rareItems = rare ?? [];
  const visibleRare = rareItems.slice(offset, offset + 3);

  return (
    <>
      <EventPopup />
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
                <span>{car.brand}</span>
              </span>
            ))}
            {podiumCars.map((car, i) => (
              <Link
                key={car.id}
                to={`/product/${car.id}`}
                className={`garage-podium garage-podium-${i + 1}`}
                aria-label={`${car.name} by ${car.brand}, ${money(car.pricePaise)}`}
              >
                <img
                  src={imageUrl(car.photo)}
                  onError={() => setBrokenPhotos((ids) => [...ids, car.id])}
                  alt=""
                  loading="eager"
                />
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
                <img
                  src={imageUrl(car.photo)}
                  onError={() => setBrokenPhotos((ids) => [...ids, car.id])}
                  alt=""
                  loading="lazy"
                />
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
      <div className="promise-strip garage-promises">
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
        <section className="container brand-section garage-brands">
          <div className="section-kicker">SHOP BY BRAND</div>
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
      {browsable && !emptyShop && (
        <section className="container drops-section garage-drops">
          <div className="section-top">
            <div>
              <span className="eyebrow red">STRAIGHT TO YOUR SHELF</span>
              <h2>
                YOUR NEXT <em>OBSESSION.</em>
              </h2>
            </div>
            <Link to={`/shop?${tabs[tab].query}`} className="text-link">
              View all {tabs[tab].label.toLowerCase()} <ArrowUpRight size={17} />
            </Link>
          </div>
          <div className="collection-tabs" role="tablist" aria-label="Featured collection">
            {tabs.map((item, index) => (
              <button
                key={item.label}
                role="tab"
                aria-selected={tab === index}
                className={tab === index ? 'active' : ''}
                onClick={() => {
                  setTab(index);
                  setPage(0);
                }}
              >
                {item.label}
                {index === 0 && <span>JUST IN</span>}
              </button>
            ))}
          </div>
          <div className="product-grid" aria-busy={!featured}>
            <ProductRow items={featured} count={4} />
          </div>
          {featured && !featured.length && (
            <p className="muted">New models are being photographed. Check back soon.</p>
          )}
          {featuredPool && featuredPool.length > 4 && (
            <div className="garage-pager">
              <button
                className="icon-btn bordered"
                aria-label="Previous models"
                disabled={page === 0}
                onClick={() => setPage(page - 1)}
              >
                <ChevronLeft />
              </button>
              <span role="status">
                {page * 4 + 1}–{Math.min((page + 1) * 4, featuredPool.length)} of{' '}
                {featuredPool.length} picks
              </span>
              <button
                className="icon-btn bordered"
                aria-label="Next models"
                disabled={(page + 1) * 4 >= featuredPool.length}
                onClick={() => setPage(page + 1)}
              >
                <ChevronRight />
              </button>
            </div>
          )}
        </section>
      )}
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
      {!emptyShop && availableScales.length > 0 && (
        <section className="container scale-section garage-scales">
          <div className="section-top">
            <div>
              <span className="eyebrow red">THE SIZE GUIDE</span>
              <h2>
                SHOP BY <em>SCALE.</em>
              </h2>
            </div>
          </div>
          <p className="scale-note">
            See how a 4.5 metre car fits on your shelf. Actual lengths vary by model.
          </p>
          <div className="scale-guide">
            {availableScales.map((scale) => (
              <Link key={scale} to={`/shop?scale=${encodeURIComponent(scale)}`}>
                <ScaleCar scale={scale} />
                <span>
                  {scaleWords[scale] ?? 'Shop this scale'}
                  <ArrowUpRight size={17} />
                </span>
              </Link>
            ))}
          </div>
          <div className="budget-row">
            <span>SHOP BY BUDGET</span>
            {budgets.map((budget) => (
              <Link key={budget} to={`/shop?maxPrice=${budget * 100}`}>
                Up to {money(budget * 100)} <ArrowUpRight size={14} />
              </Link>
            ))}
          </div>
        </section>
      )}
      {!browsable && (
        <section className="container garage-invite">
          <h2>Sign in to see the full collection.</h2>
          <div className="home-signin-actions">
            <Link className="btn btn-primary" to="/shop">
              Sign in <ArrowRight size={17} />
            </Link>
            <Link className="btn" to="/account/register">
              Create an account
            </Link>
          </div>
        </section>
      )}
      {browsable && (rareItems.length > 0 || !rare) && (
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
              </div>
            </div>
            <div className="product-grid rare-grid">
              <ProductRow items={rare ? visibleRare : null} count={3} />
            </div>
          </div>
        </section>
      )}
      {browsable && !emptyShop && (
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
          <Link className="btn btn-primary" to={user ? '/shop' : '/account/register'}>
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
      )}
    </>
  );
}

/** Once a day per visitor, the event message pops up on the home page during the event. */
function EventPopup() {
  const announcement = useEventAnnouncement();
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const key = announcement ? `tinykars-event-popup-${announcement.id}-${today}` : '';
  const [dismissed, setDismissed] = useState(false);
  if (!announcement || dismissed || localStorage.getItem(key)) return null;
  const close = () => {
    localStorage.setItem(key, '1');
    setDismissed(true);
  };
  return (
    <Modal title={`Tiny Kars at ${announcement.name}`} onClose={close} className="event-popup">
      <EventMessage event={announcement} />
      <button type="button" className="btn btn-primary" onClick={close}>
        Got it
      </button>
    </Modal>
  );
}
