import { useEffect, useState, type CSSProperties } from 'react';
import { Plus, Printer, Search, Trash2 } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import { apiBase, request } from '../api';
import { useUI } from '../ui';
import type { AdminProduct } from './Products';
import { PageHeading } from './shared';
import type { LabelLayout } from './Settings';
import { useResource } from '../useResource';

type PickProduct = { id: string; name: string };
type Pick = {
  product: PickProduct;
  units: { id: string; serialCode: string }[];
  selected: string[];
};

/** Builds an A4 sheet of model barcodes and, for numbered cars, one label per physical unit. */
export function LabelsPage() {
  const ui = useUI();
  const [params] = useSearchParams();
  const receiptId = params.get('receipt');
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

  const receipt = useResource<{
    units: { id: string; serialCode: string; productId: string; name: string }[];
  }>(receiptId ? `/admin/supplier-receipts/${receiptId}/labels` : null);
  useEffect(() => {
    if (!receipt.data) return;
    const groups = new Map<string, Pick>();
    for (const unit of receipt.data.units) {
      const group = groups.get(unit.productId) ?? {
        product: { id: unit.productId, name: unit.name },
        units: [],
        selected: [],
      };
      group.units.push(unit);
      group.selected.push(unit.id);
      groups.set(unit.productId, group);
    }
    setPicks([...groups.values()]);
  }, [receipt.data]);
  function selectUnits(productId: string, selected: string[]) {
    setPicks((current) =>
      current.map((pick) => (pick.product.id === productId ? { ...pick, selected } : pick)),
    );
  }
  async function add(product: AdminProduct) {
    if (picks.some((pick) => pick.product.id === product.id)) return;
    await ui.run(async () => {
      const result = await request<{ units: { id: string; serialCode: string; state: string }[] }>(
        `/admin/products/${product.id}/units`,
      );
      const available = result.units.filter((unit) => unit.state === 'available');
      setPicks((current) => [
        ...current,
        { product, units: available, selected: available.map((unit) => unit.id) },
      ]);
    });
  }
  const labels = picks.flatMap((pick) =>
    pick.units
      .filter((unit) => pick.selected.includes(unit.id))
      .map((unit) => ({
        key: unit.id,
        src: `${apiBase}/admin/units/${unit.id}/label.svg`,
        title: pick.product.name,
        code: unit.serialCode,
      })),
  );

  return (
    <>
      <PageHeading title="Barcode labels">
        <Link className="btn" to="/admin/settings?section=templates">
          Edit label template
        </Link>
        <Link className="btn" to="/admin/settings?section=barcodes">
          Reprint one barcode
        </Link>
      </PageHeading>
      {receiptId && (
        <p className="notice" role={receipt.error ? 'alert' : 'status'}>
          {receipt.loading
            ? 'Finding cars received in this purchase…'
            : receipt.error
              ? receipt.error.message
              : receipt.data?.units.length
                ? 'Labels from this purchase. Choose the exact cars to print below.'
                : 'No available cars from this purchase. Use Reprint one barcode to retrieve a previous label.'}
        </p>
      )}
      <div className="cr-two-col cr-labels-tools">
        <div className="panel">
          <h2>1. Choose products</h2>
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
          <h2>2. Choose pieces · {labels.length} labels selected</h2>
          {!picks.length && <p className="muted">Add models from the list.</p>}
          <div className="cr-list">
            {picks.map((pick) => (
              <div key={pick.product.id} className="label-pick">
                <div className="cr-list-row">
                  <span>
                    <b>{pick.product.name}</b>
                    <small>
                      {pick.selected.length} of {pick.units.length} labels selected
                    </small>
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
                <details open={pick.units.length <= 15 || undefined}>
                  <summary>Choose individual barcodes</summary>
                  <div className="label-selection">
                    <button
                      type="button"
                      className="btn btn-small"
                      onClick={() =>
                        selectUnits(
                          pick.product.id,
                          pick.units.map((unit) => unit.id),
                        )
                      }
                    >
                      Select all
                    </button>
                    <button
                      type="button"
                      className="btn btn-small"
                      onClick={() => selectUnits(pick.product.id, [])}
                    >
                      Select none
                    </button>
                    {pick.units.map((unit) => (
                      <label className="check-row" key={unit.id}>
                        <input
                          type="checkbox"
                          checked={pick.selected.includes(unit.id)}
                          onChange={(e) =>
                            selectUnits(
                              pick.product.id,
                              e.target.checked
                                ? [...pick.selected, unit.id]
                                : pick.selected.filter((id) => id !== unit.id),
                            )
                          }
                        />
                        {unit.serialCode}
                      </label>
                    ))}
                  </div>
                </details>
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
