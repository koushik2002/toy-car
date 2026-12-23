import { useState } from 'react';
import { Plus, Trash2, X } from 'lucide-react';
import './products.css';

/** A sheet column the owner can show or hide; custom ones can also be renamed and deleted. */
export type SheetColumnDef = {
  id: string;
  label: string;
  type: 'text' | 'number' | 'date';
  visible: boolean;
};
export const isCustomColumn = (id: string) => id.startsWith('custom-');

/** The saved layout with any built-in columns missing from it added back, in default order. */
export function withBuiltins(saved: SheetColumnDef[], defaults: SheetColumnDef[]) {
  const known = new Set(saved.map((c) => c.id));
  return [...saved, ...defaults.filter((d) => !known.has(d.id))];
}

/**
 * The Columns panel shared by the Excel-style sheets: tick to show or hide any column, rename or
 * delete the owner's own columns, and add new ones (names must be different). Every change is
 * saved straight away through `onSave`, which throws to show a message.
 */
export function SheetColumnsPanel({
  columns,
  onSave,
  onClose,
  placeholder = 'New column, e.g. Instagram, Birthday, Notes',
}: {
  columns: SheetColumnDef[];
  onSave: (next: SheetColumnDef[]) => Promise<void>;
  onClose: () => void;
  placeholder?: string;
}) {
  const [name, setName] = useState('');
  const [type, setType] = useState<SheetColumnDef['type']>('text');
  const [error, setError] = useState('');
  const save = async (next: SheetColumnDef[]) => {
    setError('');
    try {
      await onSave(next);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  function add() {
    const label = name.trim();
    if (!label) return;
    if (columns.some((c) => c.label.trim().toLowerCase() === label.toLowerCase())) {
      setError(`A column called “${label}” already exists. Choose another name.`);
      return;
    }
    setName('');
    void save([...columns, { id: 'custom-' + crypto.randomUUID(), label, type, visible: true }]);
  }
  return (
    <div className="psheet-columns" role="group" aria-label="Spreadsheet columns">
      <div className="psheet-columns-head">
        <b>Columns</b>
        <button type="button" className="icon-btn" aria-label="Close columns" onClick={onClose}>
          <X size={16} />
        </button>
      </div>
      <ul>
        {columns.map((c) => (
          <li key={c.id}>
            <input
              type="checkbox"
              aria-label={'Show ' + c.label}
              checked={c.visible}
              onChange={(e) =>
                void save(
                  columns.map((d) => (d.id === c.id ? { ...d, visible: e.target.checked } : d)),
                )
              }
            />
            {isCustomColumn(c.id) ? (
              <>
                <input
                  aria-label={'Heading ' + c.id}
                  defaultValue={c.label}
                  onBlur={(e) => {
                    const label = e.target.value.trim();
                    if (label && label !== c.label)
                      void save(columns.map((d) => (d.id === c.id ? { ...d, label } : d)));
                  }}
                />
                <span className="psheet-type">{c.type}</span>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={'Delete column ' + c.label}
                  onClick={() => {
                    if (
                      window.confirm(`Delete the column “${c.label}” and everything typed in it?`)
                    )
                      void save(columns.filter((d) => d.id !== c.id));
                  }}
                >
                  <Trash2 size={15} />
                </button>
              </>
            ) : (
              <span className="psheet-type">{c.label} (built in)</span>
            )}
          </li>
        ))}
      </ul>
      <form
        className="psheet-add"
        onSubmit={(e) => {
          e.preventDefault();
          add();
        }}
      >
        <input
          aria-label="New column name"
          placeholder={placeholder}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <select
          aria-label="New column type"
          value={type}
          onChange={(e) => setType(e.target.value as SheetColumnDef['type'])}
        >
          <option value="text">Text</option>
          <option value="number">Number</option>
          <option value="date">Date</option>
        </select>
        <button className="btn btn-small" disabled={!name.trim()}>
          <Plus size={15} /> Add column
        </button>
      </form>
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
    </div>
  );
}
