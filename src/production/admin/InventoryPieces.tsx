import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { apiBase, money, mutate, send, request } from '../api';
import { Modal, ErrorPanel, Empty } from '../ui';
import { useResource } from '../useResource';
import { newKey, rupeesToPaise, useRole } from './shared';

type Unit = {
  id: string;
  productId: string;
  rack: string;
  notes: string;
  conditionNote: string;
  saleReference: string | null;
  serialCode: string;
  name: string;
  sku: string;
  state: string;
  stockType: string;
  stockSource: string;
  purchasePricePaise: number | null;
};
export function InventoryPieces({ search }: { search: string }) {
  const { superAdmin } = useRole();
  const resource = useResource<{ units: Unit[] }>(
    `/admin/units?limit=100&q=${encodeURIComponent(search)}`,
  );
  const [editing, setEditing] = useState<Unit | null>(null);
  const [pack, setPack] = useState<Unit | null>(null);
  if (resource.error) return <ErrorPanel error={resource.error} retry={resource.reload} />;
  return (
    <section className="panel table-panel">
      <p className="muted">
        Scan a barcode or search a model to find an individual car. Showing up to 100 matching
        pieces.
      </p>
      {resource.loading ? (
        <p role="status">Loading pieces…</p>
      ) : !resource.data?.units.length ? (
        <Empty title="No matching pieces" />
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Barcode</th>
                <th>Product / SKU</th>
                <th>State</th>
                <th>Type / source</th>
                <th>Rack</th>
                <th>Condition</th>
                <th>Notes</th>
                <th>Purchase cost</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {resource.data.units.map((u) => (
                <tr key={u.id}>
                  <td>{u.serialCode}</td>
                  <td>
                    {u.name}
                    <small>{u.sku}</small>
                  </td>
                  <td>{u.state}</td>
                  <td>
                    {u.stockType}
                    <small>{u.stockSource}</small>
                  </td>
                  <td>{u.rack || '—'}</td>
                  <td>{u.conditionNote || '—'}</td>
                  <td>{u.notes || '—'}</td>
                  <td>{u.purchasePricePaise == null ? 'Unknown' : money(u.purchasePricePaise)}</td>
                  <td>
                    <div className="table-actions">
                      <a
                        className="btn btn-small"
                        href={`${apiBase}/admin/units/${u.id}/label.svg`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        View label
                      </a>
                      {superAdmin && (
                        <button
                          type="button"
                          className="btn btn-small"
                          onClick={() => setEditing(u)}
                        >
                          Edit stock details
                        </button>
                      )}
                      {superAdmin && (
                        <Link
                          className="btn btn-small"
                          to={`/admin/settings?serial=${encodeURIComponent(u.serialCode)}`}
                        >
                          Barcode & freeze
                        </Link>
                      )}
                      {u.state === 'available' && (
                        <button type="button" className="btn btn-small" onClick={() => setPack(u)}>
                          Open pack
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {editing && (
        <PieceDetails
          unit={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            resource.reload();
          }}
        />
      )}
      {pack && (
        <PackDialog
          unit={pack}
          onClose={() => setPack(null)}
          onSaved={() => {
            setPack(null);
            resource.reload();
          }}
        />
      )}
    </section>
  );
}
function PackDialog({
  unit,
  onClose,
  onSaved,
}: {
  unit: Unit;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { csrfToken } = useRole();
  const [count, setCount] = useState(6);
  const createRows = (quantity: number) =>
    Array.from({ length: quantity }, (_, i) => ({
      name: `${unit.name} · piece ${i + 1}`,
      price: '',
      cost:
        unit.purchasePricePaise === null
          ? ''
          : String(
              (Math.floor(unit.purchasePricePaise / quantity) +
                (i < unit.purchasePricePaise % quantity ? 1 : 0)) /
                100,
            ),
    }));
  const [rows, setRows] = useState(() => createRows(6));
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [entryId] = useState(newKey);
  const total = rows.reduce((sum, row) => sum + rupeesToPaise(row.cost), 0);
  const valid = unit.purchasePricePaise === null || total === unit.purchasePricePaise;
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!valid || busy) return;
    setBusy(true);
    setError('');
    try {
      await mutate(
        `/admin/units/${unit.id}/open-pack`,
        {
          entryId,
          children: rows.map((row) => ({
            name: row.name.trim(),
            sellingPricePaise: rupeesToPaise(row.price),
            purchasePricePaise: unit.purchasePricePaise === null ? null : rupeesToPaise(row.cost),
          })),
        },
        csrfToken,
      );
      onSaved();
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title="Open a pack" onClose={onClose} className="wide-modal">
      <form onSubmit={save}>
        <p>
          {unit.name} · {unit.serialCode}
        </p>
        <label>
          Number of loose cars
          <input
            type="number"
            min="2"
            max="50"
            value={count}
            required
            disabled={busy}
            onChange={(e) => {
              const number = Number(e.target.value);
              setCount(number);
              if (Number.isInteger(number) && number >= 2 && number <= 50)
                setRows(createRows(number));
            }}
          />
        </label>
        <p>
          Pack cost {unit.purchasePricePaise === null ? 'Unknown' : money(unit.purchasePricePaise)}{' '}
          · allocated {unit.purchasePricePaise === null ? 'Unknown' : money(total)}
        </p>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Piece name</th>
                <th>Purchase price (₹)</th>
                <th>Selling price (₹)</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, i) => (
                <tr key={i}>
                  <td>
                    <input
                      aria-label={`Piece ${i + 1} name`}
                      value={row.name}
                      required
                      minLength={2}
                      maxLength={200}
                      onChange={(e) =>
                        setRows(rows.map((r, j) => (j === i ? { ...r, name: e.target.value } : r)))
                      }
                    />
                  </td>
                  <td>
                    <input
                      aria-label={`Piece ${i + 1} cost`}
                      type="number"
                      min="0"
                      step=".01"
                      disabled={unit.purchasePricePaise === null || busy}
                      required={unit.purchasePricePaise !== null}
                      value={row.cost}
                      placeholder="Unknown"
                      onChange={(e) =>
                        setRows(rows.map((r, j) => (j === i ? { ...r, cost: e.target.value } : r)))
                      }
                    />
                  </td>
                  <td>
                    <input
                      aria-label={`Piece ${i + 1} selling price`}
                      required
                      type="number"
                      min="0"
                      step=".01"
                      value={row.price}
                      onChange={(e) =>
                        setRows(rows.map((r, j) => (j === i ? { ...r, price: e.target.value } : r)))
                      }
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!valid && <p role="alert">The child costs must equal the pack cost.</p>}
        {error && (
          <p role="alert" className="form-error">
            {error}
          </p>
        )}
        <p>
          Review: one pack leaves stock, {rows.length} individually numbered custom cars enter
          stock.
        </p>
        <button className="btn btn-primary" disabled={busy || !valid || count !== rows.length}>
          Confirm pack opening
        </button>
      </form>
    </Modal>
  );
}

function PieceDetails({
  unit,
  onClose,
  onSaved,
}: {
  unit: Unit;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { csrfToken } = useRole(),
    [rack, setRack] = useState(unit.rack),
    [notes, setNotes] = useState(unit.notes),
    [conditionNote, setCondition] = useState(unit.conditionNote),
    [source, setSource] = useState(unit.stockSource),
    [target, setTarget] = useState(''),
    [targetSku, setTargetSku] = useState(''),
    [targetName, setTargetName] = useState(''),
    [reason, setReason] = useState(''),
    [key] = useState(newKey),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await send(
        'PATCH',
        `/admin/units/${unit.id}/details`,
        {
          rack,
          notes,
          conditionNote,
          stockSource: source,
          previousRack: unit.rack,
          previousNotes: unit.notes,
          previousCondition: unit.conditionNote,
          previousSource: unit.stockSource,
        },
        csrfToken,
      );
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function find() {
    try {
      const result = await request<{ items: { id: string; sku: string; name: string }[] }>(
        `/admin/products?q=${encodeURIComponent(targetSku)}`,
      );
      const match = result.items.find(
        (p) => p.sku.toUpperCase() === targetSku.trim().toUpperCase(),
      );
      if (!match) throw new Error('Enter an existing SKU.');
      setTarget(match.id);
      setTargetName(match.name);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  async function transfer() {
    setBusy(true);
    try {
      await mutate(
        `/admin/units/${unit.id}/transfer`,
        { targetProductId: target, previousProductId: unit.productId, reason, entryId: key },
        csrfToken,
      );
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title={'Barcode & freeze ' + unit.serialCode} onClose={onClose}>
      <form className="billing-form" onSubmit={save}>
        <label>
          Rack
          <input value={rack} onChange={(e) => setRack(e.target.value)} maxLength={100} />
        </label>
        <label>
          Condition
          <input
            value={conditionNote}
            onChange={(e) => setCondition(e.target.value)}
            maxLength={100}
          />
        </label>
        <label>
          Notes
          <textarea value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500} />
        </label>
        <label>
          Source
          <select value={source} onChange={(e) => setSource(e.target.value)}>
            {['Vendor', 'Other', 'Unknown', 'Opened pack'].map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </label>
        <button className="btn btn-primary" disabled={busy}>
          Save details
        </button>
      </form>
      {unit.state === 'available' && (
        <div className="billing-form">
          <h3>Correct model assignment</h3>
          <label>
            New model SKU
            <input
              value={targetSku}
              onChange={(e) => {
                setTargetSku(e.target.value);
                setTarget('');
              }}
            />
          </label>
          <button className="btn" onClick={() => void find()}>
            Find model
          </button>
          {targetName && (
            <p>
              Move {unit.serialCode} from {unit.name} to {targetName}.
            </p>
          )}
          <label>
            Reason
            <input value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
          <button
            className="btn"
            disabled={!target || target === unit.productId || reason.trim().length < 3 || busy}
            onClick={() => void transfer()}
          >
            Confirm transfer
          </button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </Modal>
  );
}
