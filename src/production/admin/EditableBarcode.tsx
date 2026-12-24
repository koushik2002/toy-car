import { useState } from 'react';
import { request, send } from '../api';
import { useUI } from '../ui';
import { useRole } from './shared';

const serialPattern = /^[A-Za-z0-9_-]{1,80}$/;

/**
 * A piece's barcode. The super admin clicks it to change it in place: Enter or clicking away
 * saves, Esc cancels. The old number is kept by the server so labels already printed still scan.
 */
export function EditableBarcode({
  unitId,
  serialCode,
  onSaved,
}: {
  /** The piece's id; when it is not known the piece is found by its barcode. */
  unitId?: string;
  serialCode: string;
  onSaved: (next: string) => void;
}) {
  const { superAdmin, csrfToken } = useRole();
  const ui = useUI();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(serialCode);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  if (!superAdmin) return <b className="barcode-code">{serialCode}</b>;

  async function save() {
    const next = value.trim();
    if (next === serialCode) {
      setEditing(false);
      setError('');
      return;
    }
    if (!serialPattern.test(next)) {
      setError(next ? 'Letters, numbers, - or _ only.' : 'A car needs a barcode.');
      return;
    }
    setBusy(true);
    try {
      let id = unitId;
      if (!id) {
        const found = await request<{ units: { id: string; serialCode: string }[] }>(
          `/admin/units?limit=5&q=${encodeURIComponent(serialCode)}`,
        );
        id = found.units.find((u) => u.serialCode === serialCode)?.id;
        if (!id) throw new Error('This barcode could not be found. Reload and try again.');
      }
      await send(
        'PATCH',
        `/admin/units/${id}/serial`,
        { serialCode: next, previousSerial: serialCode },
        csrfToken,
      );
      setEditing(false);
      setError('');
      ui.toast(`Barcode changed to ${next}. Print a new label.`);
      onSaved(next);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (!editing)
    return (
      <button
        type="button"
        className="barcode-code barcode-edit"
        title="Click to change this barcode"
        aria-label={`Change barcode ${serialCode}`}
        onClick={() => {
          setValue(serialCode);
          setEditing(true);
        }}
      >
        {serialCode}
      </button>
    );
  return (
    <span className="barcode-editing">
      <input
        autoFocus
        aria-label={`New barcode for ${serialCode}`}
        value={value}
        maxLength={80}
        disabled={busy}
        aria-invalid={!!error}
        onChange={(e) => setValue(e.target.value)}
        onBlur={() => void save()}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            void save();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            setEditing(false);
            setError('');
          }
        }}
      />
      {error && (
        <small role="alert" className="barcode-error">
          {error}
        </small>
      )}
    </span>
  );
}
