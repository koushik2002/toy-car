import { useState } from 'react';
import { X } from 'lucide-react';
import './products.css';

/** Which columns of a sheet are shown. Kept in this browser, so each person sets their own view. */
export function useColumnVisibility(storageKey: string, ids: string[]) {
  const read = () => {
    try {
      const saved = JSON.parse(window.localStorage.getItem(storageKey) ?? 'null') as
        string[] | null;
      return Array.isArray(saved) ? saved : null;
    } catch {
      return null;
    }
  };
  const [hidden, setHidden] = useState<string[]>(() => read() ?? []);
  function set(id: string, visible: boolean) {
    setHidden((current) => {
      const next = visible ? current.filter((item) => item !== id) : [...current, id];
      try {
        window.localStorage.setItem(storageKey, JSON.stringify(next));
      } catch {
        /* The view just is not remembered. */
      }
      return next;
    });
  }
  return { isVisible: (id: string) => !hidden.includes(id), set, ids };
}

/** The Columns panel for sheets whose columns are fixed: tick to show or hide each one. */
export function ColumnToggles({
  columns,
  isVisible,
  onChange,
  onClose,
  note,
}: {
  columns: { id: string; label: string }[];
  isVisible: (id: string) => boolean;
  onChange: (id: string, visible: boolean) => void;
  onClose: () => void;
  note?: string;
}) {
  return (
    <div className="psheet-columns" role="group" aria-label="Spreadsheet columns">
      <div className="psheet-columns-head">
        <b>Columns</b>
        <button type="button" className="icon-btn" aria-label="Close columns" onClick={onClose}>
          <X size={16} />
        </button>
      </div>
      <ul>
        {columns.map((column) => (
          <li key={column.id}>
            <label className="set-colrow">
              <input
                type="checkbox"
                checked={isVisible(column.id)}
                onChange={(event) => onChange(column.id, event.target.checked)}
              />
              {column.label}
            </label>
          </li>
        ))}
      </ul>
      {note && <p className="muted set-colnote">{note}</p>}
    </div>
  );
}
