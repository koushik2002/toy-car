import { useState } from 'react';
import { X } from 'lucide-react';
import './products.css';
import './audit.css';

/** A built-in column that can be shown or hidden (read-only sheets have no custom columns). */
export type KitColumn = { id: string; label: string };

/** Remembers which columns are hidden, per sheet, in this browser only. Falls back to all shown. */
export function useHiddenColumns(storageKey: string) {
  const [hidden, setHidden] = useState<string[]>(() => {
    try {
      const saved = JSON.parse(window.localStorage.getItem(storageKey) || '[]') as unknown;
      return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : [];
    } catch {
      return [];
    }
  });
  function toggle(id: string, show: boolean) {
    const next = show ? hidden.filter((h) => h !== id) : [...new Set([...hidden, id])];
    setHidden(next);
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      /* private window: the choice just lasts until the page is closed */
    }
  }
  return { hidden, toggle, isShown: (id: string) => !hidden.includes(id) };
}

/** The Columns panel for sheets whose columns are fixed: tick to show or hide, nothing else. */
export function ColumnsToggle({
  columns,
  isShown,
  onToggle,
  onClose,
  note,
}: {
  columns: KitColumn[];
  isShown: (id: string) => boolean;
  onToggle: (id: string, show: boolean) => void;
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
      <ul className="kit-columns">
        {columns.map((c) => (
          <li key={c.id}>
            <label>
              <input
                type="checkbox"
                aria-label={'Show ' + c.label}
                checked={isShown(c.id)}
                onChange={(e) => onToggle(c.id, e.target.checked)}
              />
              {c.label}
            </label>
          </li>
        ))}
      </ul>
      {note && <p className="muted kit-note">{note}</p>}
    </div>
  );
}

/** Saves rows as a CSV file that opens correctly in Excel (UTF-8 with a byte-order mark). */
export function downloadCsv(filename: string, rows: string[][]) {
  const quote = (v: string) => `"${v.replace(/"/g, '""')}"`;
  const csv = rows.map((row) => row.map(quote).join(',')).join('\r\n');
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob(['﻿', csv], { type: 'text/csv' }));
  link.download = filename;
  link.click();
  URL.revokeObjectURL(link.href);
}
