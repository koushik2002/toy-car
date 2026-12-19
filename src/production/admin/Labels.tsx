import { useEffect, useState, type CSSProperties } from 'react';
import { Plus, Printer, Search, Trash2 } from 'lucide-react';
import { apiBase, request } from '../api';
import { useUI } from '../ui';
import type { AdminProduct } from './Products';
import { PageHeading } from './shared';
import type { LabelLayout } from './Settings';
import { useResource } from '../useResource';

type Pick = {
  product: AdminProduct;
  units: { id: string; serialCode: string }[] | null;
};

/** Builds an A4 sheet of model barcodes and, for numbered cars, one label per physical unit. */
export function LabelsPage() {
  const ui = useUI();
  const [q, setQ] = useState('');
  const [results, setResults] = useState<AdminProduct[]>([]);
  const [picks, setPicks] = useState<Pick[]>([]);
  const [printMode, setPrintMode] = useState<'a4' | 'thermal'>('thermal');
  const layout = useResource<{ layout: LabelLayout }>('/admin/unit-label-layout');
  const width = layout.data?.layout.width_mm ?? 50;
  const height = layout.data?.layout.height_mm ?? 25;
  useEffect(() => {
    const id = setTimeout(() => {
      void request<{ items: AdminProduct[] }>(
        `/admin/products?limit=12${q.trim() ? `&q=${encodeURIComponent(q.trim())}` : ''}`,
      ).then(
        (result) => setResults(result.items),
        () => setResults([]),
      );
    }, 250);
    return () => clearTimeout(id);
  }, [q]);

  async function add(product: AdminProduct) {
    if (picks.some((pick) => pick.product.id === product.id)) return;
    await ui.run(async () => {
      const result = await request<{ units: { id: string; serialCode: string; state: string }[] }>(
        `/admin/products/${product.id}/units`,
      );
      const available = result.units.filter((unit) => unit.state === 'available');
      setPicks((current) => [...current, { product, units: available }]);
    });
  }
  const labels = picks.flatMap((pick) =>
    (pick.units || []).map((unit) => ({
      key: unit.id,
      src: `${apiBase}/admin/units/${unit.id}/label.svg`,
      title: pick.product.name,
      code: unit.serialCode,
    })),
  );

  return (
    <>
      <PageHeading title="LABELS, READY TO STICK." />
      <div className="cr-two-col cr-labels-tools">
        <div className="panel">
          <h2>CHOOSE MODELS</h2>
          <div className="search-input">
            <Search size={17} />
            <input
              aria-label="Search products for labels"
              placeholder="Search name or code"
              value={q}
              onChange={(event) => setQ(event.target.value)}
            />
          </div>
          <div className="cr-list">
            {results.map((product) => (
              <div className="cr-list-row" key={product.id}>
                <span>
                  <b>{product.name}</b>
                  <small>
                    {product.sku} · {product.available} in stock
                    {product.serialTracking ? ' · numbered units' : ''}
                  </small>
                </span>
                <button
                  className="btn btn-small"
                  disabled={picks.some((pick) => pick.product.id === product.id)}
                  onClick={() => void add(product)}
                >
                  <Plus size={14} /> Add
                </button>
              </div>
            ))}
          </div>
        </div>
        <div className="panel">
          <h2>ON THIS SHEET · {labels.length} LABELS</h2>
          {!picks.length && <p className="muted">Add models from the list.</p>}
          <div className="cr-list">
            {picks.map((pick) => (
              <div className="cr-list-row" key={pick.product.id}>
                <span>
                  <b>{pick.product.name}</b>
                  <small>{pick.units?.length || 0} unique physical-unit labels</small>
                </span>
                <span className="table-actions">
                  <button
                    className="icon-btn"
                    aria-label={`Remove ${pick.product.name}`}
                    onClick={() => setPicks(picks.filter((item) => item !== pick))}
                  >
                    <Trash2 size={15} />
                  </button>
                </span>
              </div>
            ))}
          </div>
          <button
            className="btn btn-primary full"
            disabled={!labels.length}
            onClick={() => window.print()}
          >
            <Printer size={17} /> Print labels
          </button>
          <label>
            Printer layout
            <select
              value={printMode}
              onChange={(event) => setPrintMode(event.target.value as 'a4' | 'thermal')}
            >
              <option value="thermal">
                Thermal label · {width} × {height} mm
              </option>
              <option value="a4">A4 label sheet · 3 columns</option>
            </select>
          </label>
          <small className="muted">
            Uses the Windows/macOS print dialog, so a cable-connected printer works through its
            installed driver. Check one test label with your scanner first.
          </small>
        </div>
      </div>
      {labels.length ? (
        <div
          className={`label-sheet ${printMode}`}
          aria-label="Label preview"
          style={
            { '--label-width': `${width}mm`, '--label-height': `${height}mm` } as CSSProperties
          }
        >
          {labels.map((label) => (
            <figure key={label.key}>
              <img src={label.src} alt={`Barcode ${label.code}`} />
              <figcaption>{label.title}</figcaption>
            </figure>
          ))}
        </div>
      ) : (
        <div className="panel">
          <h2>Sample label preview</h2>
          <img
            src={`${apiBase}/admin/label-sample.svg`}
            alt="Sample barcode 100001"
            style={{ width: 'min(100%,340px)', background: 'white' }}
          />
          <p>Choose a model above to print actual labels.</p>
        </div>
      )}
    </>
  );
}
