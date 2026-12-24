import { useEffect, useState } from 'react';
import { request } from '../api';
import { EditableBarcode } from './EditableBarcode';
import './products.css';

type Unit = { id: string; serialCode: string; state: string };
const stateName: Record<string, string> = {
  available: 'Available',
  sold: 'Sold',
  reserved: 'At an event',
  missing: 'Missing',
  frozen: 'Frozen',
};

/**
 * Every barcode of one model as small tags with a coloured state dot. The super admin can click a
 * tag to change that barcode. A tag matching `highlight` (the search text) is outlined.
 */
export function BarcodeGrid({
  productId,
  highlight = '',
  onChanged,
}: {
  productId: string;
  highlight?: string;
  onChanged?: () => void;
}) {
  const [units, setUnits] = useState<Unit[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    void request<{ units: Unit[] }>(`/admin/products/${productId}/units`).then(
      (result) =>
        live &&
        setUnits(
          [...result.units].sort((a, b) =>
            a.serialCode.localeCompare(b.serialCode, undefined, { numeric: true }),
          ),
        ),
      (reason: Error) => live && setError(reason.message),
    );
    return () => {
      live = false;
    };
  }, [productId]);
  if (error) return <p className="form-error">{error}</p>;
  if (!units) return <p className="muted">Loading barcodes…</p>;
  if (!units.length)
    return <p className="muted">No barcodes yet. They appear when stock is received.</p>;
  const counts = units.reduce<Record<string, number>>(
    (all, u) => ({ ...all, [u.state]: (all[u.state] ?? 0) + 1 }),
    {},
  );
  const needle = highlight.trim().toLowerCase();
  return (
    <div className="barcode-panel">
      <p className="barcode-summary">
        <b>
          {units.length} {units.length === 1 ? 'barcode' : 'barcodes'}
        </b>
        {Object.entries(counts).map(([state, n]) => (
          <span key={state}>
            <i className={`bdot bdot-${state}`} aria-hidden="true" /> {n}{' '}
            {(stateName[state] ?? state).toLowerCase()}
          </span>
        ))}
      </p>
      <div className="barcode-grid">
        {units.map((unit) => (
          <span
            key={unit.id}
            className={`bpill${needle && unit.serialCode.toLowerCase().includes(needle) ? ' is-match' : ''}`}
            title={stateName[unit.state] ?? unit.state}
          >
            <i
              className={`bdot bdot-${unit.state}`}
              aria-label={stateName[unit.state] ?? unit.state}
            />
            <EditableBarcode
              unitId={unit.id}
              serialCode={unit.serialCode}
              onSaved={(next) => {
                setUnits((old) =>
                  old ? old.map((u) => (u.id === unit.id ? { ...u, serialCode: next } : u)) : old,
                );
                onChanged?.();
              }}
            />
          </span>
        ))}
      </div>
    </div>
  );
}
