import { useEffect, useState } from 'react';
import { apiBase, request } from '../api';
import { Badge, Empty, Modal } from '../ui';
import { EditableBarcode } from './EditableBarcode';

type Unit = { id: string; serialCode: string; state: string };
const tone: Record<string, string> = {
  available: 'live',
  sold: 'delivered',
  reserved: 'shipped',
  missing: 'failed',
};

/**
 * Every barcode of one model with its state. The super admin can click a barcode to change it.
 * Opened by clicking a model's name on the Products and Inventory pages.
 */
export function BarcodesDialog({
  productId,
  name,
  onClose,
}: {
  productId: string;
  name: string;
  onClose: () => void;
}) {
  const [units, setUnits] = useState<Unit[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    void request<{ units: Unit[] }>(`/admin/products/${productId}/units`).then(
      (result) => setUnits(result.units),
      (reason: Error) => setError(reason.message),
    );
  }, [productId]);
  const inStock = units?.filter((u) => u.state === 'available').length ?? 0;
  return (
    <Modal title={`Barcodes · ${name}`} onClose={onClose} className="wide-modal">
      {error && <p className="form-error">{error}</p>}
      {!units && !error && <p className="muted">Loading…</p>}
      {units && !units.length && (
        <Empty title="No barcodes yet" detail="Receive stock to create them." />
      )}
      {units && units.length > 0 && (
        <>
          <p className="muted">
            {units.length} {units.length === 1 ? 'barcode' : 'barcodes'} · {inStock} in stock
          </p>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Barcode</th>
                  <th>State</th>
                  <th>Label</th>
                </tr>
              </thead>
              <tbody>
                {units.map((unit) => (
                  <tr key={unit.id}>
                    <td>
                      <EditableBarcode
                        unitId={unit.id}
                        serialCode={unit.serialCode}
                        onSaved={(next) =>
                          setUnits((old) =>
                            old
                              ? old.map((u) => (u.id === unit.id ? { ...u, serialCode: next } : u))
                              : old,
                          )
                        }
                      />
                    </td>
                    <td>
                      <Badge status={tone[unit.state] ?? 'pending'} label={unit.state} />
                    </td>
                    <td>
                      <a
                        className="text-link"
                        href={`${apiBase}/admin/units/${unit.id}/label.svg`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        Print label
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </Modal>
  );
}
