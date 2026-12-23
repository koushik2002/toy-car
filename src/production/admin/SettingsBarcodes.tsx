import { Fragment, useEffect, useState, type KeyboardEvent } from 'react';
import {
  Check,
  Columns3,
  Download,
  LockKeyhole,
  Pencil,
  Printer,
  Search,
  UnlockKeyhole,
} from 'lucide-react';
import { apiBase, dateTime, mutate, request, send } from '../api';
import { Badge, Empty, useUI } from '../ui';
import { ColumnToggles, useColumnVisibility } from './SettingsColumns';
import { useRole } from './shared';
import './products.css';
import './settings.css';

type Unit = {
  id: string;
  serialCode: string;
  state: string;
  frozenReason: string;
  sku: string;
  name: string;
  brand: string;
  series: string;
  reprintCount: number;
  lastReprintedAt: string | null;
};
const columns = [
  { id: 'model', label: 'Model' },
  { id: 'sku', label: 'SKU' },
  { id: 'series', label: 'Brand / series' },
  { id: 'state', label: 'State' },
  { id: 'reprints', label: 'Reprints' },
];
const serialPattern = /^[A-Za-z0-9_-]{1,80}$/;

/** Find a barcode, correct it, reprint a damaged label, or freeze a car (super admin only). */
export function SettingsBarcodes({
  initialQuery,
  onDirty,
}: {
  initialQuery: string;
  onDirty: (dirty: boolean) => void;
}) {
  const ui = useUI();
  const { csrfToken } = useRole();
  const [q, setQ] = useState(initialQuery);
  const [units, setUnits] = useState<Unit[] | null>(null);
  const [editing, setEditing] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState('');
  const [panel, setPanel] = useState(false);
  const visibility = useColumnVisibility(
    'tinykars.barcodes.columns',
    columns.map((c) => c.id),
  );
  const shown = columns.filter((c) => visibility.isVisible(c.id));
  const changed = Object.keys(drafts).length;
  useEffect(() => onDirty(changed > 0), [changed, onDirty]);

  async function load(value = q.trim()) {
    const result = await request<{ units: Unit[] }>(
      `/admin/units?limit=100${value ? `&q=${encodeURIComponent(value)}` : ''}`,
    );
    setUnits(result.units);
  }
  useEffect(() => {
    const id = setTimeout(() => {
      void load(q.trim()).catch((reason: Error) => ui.toast(reason.message, true));
    }, 250);
    return () => clearTimeout(id);
    // load is intentionally driven by the debounced query.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);

  const serialOf = (unit: Unit) => drafts[unit.id] ?? unit.serialCode;
  function update(unit: Unit, value: string) {
    setDrafts((old) => {
      const rest = { ...old };
      delete rest[unit.id];
      return value === unit.serialCode ? rest : { ...rest, [unit.id]: value };
    });
  }
  function onKey(event: KeyboardEvent<HTMLInputElement>, row: number) {
    const delta =
      event.key === 'Enter' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (!delta) return;
    const next = document.querySelector<HTMLInputElement>(`[data-barcode-cell="${row + delta}"]`);
    if (!next) return;
    event.preventDefault();
    next.focus();
    next.select();
  }
  async function save() {
    if (saving || !changed) return;
    setSaving(true);
    const failed: Record<string, string> = {};
    let saved = 0;
    for (const unit of units ?? []) {
      const next = drafts[unit.id]?.trim();
      if (next === undefined) continue;
      if (!serialPattern.test(next)) {
        failed[unit.id] = next
          ? 'Use letters, numbers, dashes or underscores only (up to 80).'
          : 'A car needs a barcode so it can be scanned.';
        continue;
      }
      try {
        await send(
          'PATCH',
          `/admin/units/${unit.id}/serial`,
          { serialCode: next, previousSerial: unit.serialCode },
          csrfToken,
        );
        saved++;
        setDrafts(({ [unit.id]: _done, ...rest }) => rest);
      } catch (error) {
        failed[unit.id] = (error as Error).message;
      }
    }
    setErrors(failed);
    setSaving(false);
    const bad = Object.keys(failed).length;
    if (saved) await load();
    if (bad) ui.toast(`${saved} saved, ${bad} could not be saved. See the highlighted rows.`, true);
    else if (saved) ui.toast('Barcode changed. Print the replacement label.');
  }
  function stopEditing() {
    if (changed && !window.confirm(`Discard ${changed} unsaved changes?`)) return;
    setDrafts({});
    setErrors({});
    setEditing(false);
  }
  async function recover(unit: Unit) {
    const reason = window.prompt(`Why is ${unit.serialCode} returning to stock? (optional)`);
    if (reason === null) return;
    setBusy(unit.id);
    if (
      await ui.run(
        () =>
          mutate(
            `/admin/units/${unit.id}/recover`,
            reason.trim() ? { reason: reason.trim() } : {},
            csrfToken,
          ),
        `${unit.serialCode} is available again.`,
      )
    )
      await load();
    setBusy('');
  }
  async function reprint(unit: Unit) {
    const popup = window.open('', '_blank');
    setBusy(unit.id);
    const ok = await ui.run(async () => {
      await mutate(`/admin/units/${unit.id}/reprints`, { reason: 'Damaged label' }, csrfToken);
      if (popup) popup.location.href = `${apiBase}/admin/units/${unit.id}/label.svg`;
      else window.location.assign(`${apiBase}/admin/units/${unit.id}/label.svg`);
      await load();
    }, `Reprint recorded for ${unit.serialCode}.`);
    if (!ok) popup?.close();
    setBusy('');
  }
  async function freeze(unit: Unit, frozen: boolean) {
    const reason = frozen ? window.prompt('Reason for freezing this physical car? (optional)') : '';
    if (frozen && reason === null) return;
    setBusy(unit.id);
    if (
      await ui.run(
        () =>
          mutate(
            `/admin/units/${unit.id}/freeze`,
            { frozen, ...(frozen && reason?.trim() ? { reason: reason.trim() } : {}) },
            csrfToken,
          ),
        frozen ? `${unit.serialCode} is frozen.` : `${unit.serialCode} is available again.`,
      )
    )
      await load();
    setBusy('');
  }
  function exportCsv() {
    const quote = (v: string) => `"${v.replace(/"/g, '""')}"`;
    const csv = [
      ['Barcode', 'Model', 'SKU', 'Brand', 'Series', 'State', 'Reprints'],
      ...(units ?? []).map((u) => [
        u.serialCode,
        u.name,
        u.sku,
        u.brand,
        u.series,
        u.state,
        String(u.reprintCount),
      ]),
    ]
      .map((row) => row.map(quote).join(','))
      .join('\r\n');
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob(['﻿', csv], { type: 'text/csv' }));
    link.download = 'tiny-kars-barcodes.csv';
    link.click();
    URL.revokeObjectURL(link.href);
  }

  return (
    <section className="panel table-panel psheet" aria-label="Barcodes sheet">
      <div className="psheet-bar">
        <div className="search-input">
          <Search size={17} />
          <input
            aria-label="Search unique serials"
            placeholder="Scan serial or search model / SKU"
            value={q}
            onChange={(event) => setQ(event.target.value)}
          />
        </div>
        <div className="psheet-actions">
          <button
            type="button"
            className="btn btn-small"
            aria-expanded={panel}
            onClick={() => setPanel(!panel)}
          >
            <Columns3 size={15} /> Columns
          </button>
          <button
            type="button"
            className="btn btn-small"
            disabled={!units?.length}
            onClick={exportCsv}
          >
            <Download size={15} /> CSV
          </button>
          <button
            type="button"
            className={`btn btn-small${editing ? ' is-on' : ''}`}
            aria-pressed={editing}
            onClick={() => (editing ? stopEditing() : setEditing(true))}
          >
            {editing ? <Check size={15} /> : <Pencil size={15} />} {editing ? 'Done' : 'Edit'}
          </button>
          {changed > 0 && (
            <>
              <span className="psheet-count" role="status">
                {changed} {changed === 1 ? 'barcode' : 'barcodes'} changed
              </span>
              <button
                type="button"
                className="btn btn-small"
                disabled={saving}
                onClick={() => {
                  setDrafts({});
                  setErrors({});
                }}
              >
                Discard
              </button>
              <button
                type="button"
                className="btn btn-primary btn-small"
                disabled={saving}
                onClick={() => void save()}
              >
                {saving ? 'Saving…' : 'Save changes'}
              </button>
            </>
          )}
        </div>
      </div>
      {panel && (
        <ColumnToggles
          columns={columns}
          isVisible={visibility.isVisible}
          onChange={visibility.set}
          onClose={() => setPanel(false)}
          note="The barcode and the row buttons always show."
        />
      )}
      {editing && (
        <p className="muted csheet-hint">
          Click a barcode and type the new one. Enter moves down. The old barcode is retired for
          good, so print a replacement label afterwards. No reason is needed.
        </p>
      )}
      <div className="table-wrap product-sheet csheet">
        <table>
          <thead>
            <tr>
              <th>Barcode</th>
              {shown.map((c) => (
                <th key={c.id} className={c.id === 'reprints' ? 'num' : undefined}>
                  {c.label}
                </th>
              ))}
              <th>
                <span className="psheet-sr">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {units?.map((unit, row) => {
              const error = errors[unit.id];
              return (
                <Fragment key={unit.id}>
                  <tr className={error ? 'inv-row-failed' : undefined}>
                    {editing ? (
                      <td className={drafts[unit.id] !== undefined ? 'sheet-changed' : undefined}>
                        <input
                          aria-label={`Barcode of ${unit.name} ${unit.serialCode}`}
                          data-barcode-cell={row}
                          value={serialOf(unit)}
                          maxLength={80}
                          readOnly={saving}
                          onChange={(event) => update(unit, event.target.value)}
                          onKeyDown={(event) => onKey(event, row)}
                        />
                      </td>
                    ) : (
                      <td>
                        <b>{unit.serialCode}</b>
                      </td>
                    )}
                    {shown.map((c) => (
                      <td key={c.id} className={c.id === 'reprints' ? 'num' : undefined}>
                        {c.id === 'model' ? (
                          unit.name || '—'
                        ) : c.id === 'sku' ? (
                          unit.sku || '—'
                        ) : c.id === 'series' ? (
                          [unit.brand, unit.series].filter(Boolean).join(' · ') || '—'
                        ) : c.id === 'state' ? (
                          <>
                            <Badge
                              status={unit.state === 'available' ? 'live' : 'pending'}
                              label={unit.state}
                            />
                            {unit.frozenReason && <small>{unit.frozenReason}</small>}
                          </>
                        ) : (
                          <>
                            {unit.reprintCount}
                            {unit.lastReprintedAt && (
                              <small>Last {dateTime(unit.lastReprintedAt)}</small>
                            )}
                          </>
                        )}
                      </td>
                    ))}
                    <td className="set-rowact">
                      <a
                        className="icon-btn"
                        href={`${apiBase}/admin/units/${unit.id}/label.svg`}
                        download={`${unit.serialCode}.svg`}
                        aria-label={`Download ${unit.serialCode}`}
                        title="Download barcode"
                      >
                        <Download size={16} />
                      </a>
                      <button
                        className="btn btn-small"
                        disabled={busy === unit.id}
                        aria-label={`Reprint ${unit.serialCode}`}
                        onClick={() => void reprint(unit)}
                      >
                        <Printer size={15} /> Reprint
                      </button>
                      {unit.state === 'available' && (
                        <button
                          className="btn btn-small"
                          disabled={busy === unit.id}
                          aria-label={`Freeze ${unit.serialCode}`}
                          onClick={() => void freeze(unit, true)}
                        >
                          <LockKeyhole size={15} /> Freeze
                        </button>
                      )}
                      {unit.state === 'frozen' && (
                        <button
                          className="btn btn-small"
                          disabled={busy === unit.id}
                          aria-label={`Unfreeze ${unit.serialCode}`}
                          onClick={() => void freeze(unit, false)}
                        >
                          <UnlockKeyhole size={15} /> Unfreeze
                        </button>
                      )}
                      {unit.state === 'missing' && (
                        <button
                          className="btn btn-small"
                          disabled={busy === unit.id}
                          onClick={() => void recover(unit)}
                        >
                          Return to stock
                        </button>
                      )}
                    </td>
                  </tr>
                  {error && (
                    <tr className="inv-error-row">
                      <td colSpan={shown.length + 2}>
                        <span role="alert">
                          {unit.serialCode} was not saved: {error}
                        </span>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
      {units && !units.length && <Empty title="No serial matches this search" />}
      {!units && <p className="muted psheet-note">Loading unique serials…</p>}
      <p className="muted psheet-note">
        Barcodes are created when a purchase is received, so there is no Add row here; a car is
        never deleted, only frozen or retired, to keep the stock history true.
      </p>
    </section>
  );
}
