import { useCallback, useEffect, useMemo, useState } from 'react';
import { Columns3, Copy, Plus, Trash2, Upload } from 'lucide-react';
import { dateTime, request, send } from '../api';
import { Empty, useUI } from '../ui';
import { LabelDesigner, cleanLayout, type LabelLayout } from './LabelDesigner';
import { ColumnToggles, useColumnVisibility } from './SettingsColumns';
import { useRole } from './shared';
import './products.css';
import './labels.css';
import './settings.css';

type Template = { id: string; name: string; layout: LabelLayout; created_at: string };
const columns = [
  { id: 'size', label: 'Size' },
  { id: 'design', label: 'Design' },
  { id: 'created', label: 'Created' },
];
const blank = (layout: LabelLayout): LabelLayout => ({
  ...layout,
  brand: layout.brand ?? '',
  website: layout.website ?? '',
  social: layout.social ?? '',
});

/** The label designer plus the sheet of saved templates (super admin only). */
export function SettingsTemplates({ onDirty }: { onDirty: (dirty: boolean) => void }) {
  const ui = useUI();
  const { csrfToken } = useRole();
  const [layout, setLayout] = useState<LabelLayout>();
  const [saved, setSaved] = useState('');
  const [warning, setWarning] = useState('');
  const [templateName, setTemplateName] = useState('');
  const [saving, setSaving] = useState(false);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [names, setNames] = useState<Record<string, string>>({});
  const [panel, setPanel] = useState(false);
  const [busy, setBusy] = useState('');
  const visibility = useColumnVisibility(
    'tinykars.templates.columns',
    columns.map((c) => c.id),
  );

  const loadTemplates = useCallback(async () => {
    try {
      setTemplates((await request<{ items: Template[] }>('/admin/label-templates')).items);
    } catch (error) {
      ui.toast((error as Error).message, true);
    }
    // ui changes identity on every toast; the list only loads on entry and after changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void request<{ layout: LabelLayout }>('/admin/unit-label-layout', {
      signal: controller.signal,
    }).then(
      (result) => {
        const next = blank(result.layout);
        setLayout(next);
        setSaved(JSON.stringify(cleanLayout(next)));
      },
      (error: Error) => {
        if (!controller.signal.aborted) ui.toast(error.message, true);
      },
    );
    void loadTemplates();
    return () => controller.abort();
    // Only fetch on entry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const layoutDirty = !!layout && JSON.stringify(cleanLayout(layout)) !== saved;
  const renamed = Object.keys(names).length;
  const dirty = layoutDirty || renamed > 0 || !!templateName.trim();
  useEffect(() => onDirty(dirty), [dirty, onDirty]);
  const sizeOk =
    !!layout &&
    Number.isInteger(layout.width_mm) &&
    Number.isInteger(layout.height_mm) &&
    layout.width_mm >= 40 &&
    layout.width_mm <= 100 &&
    layout.height_mm >= 20 &&
    layout.height_mm <= 60;
  const canSave =
    !!layout && sizeOk && !warning && !saving && (layoutDirty || !!templateName.trim());

  async function saveLayout() {
    if (!layout || !canSave) return;
    setSaving(true);
    const ok = await ui.run(
      () =>
        send(
          'PUT',
          '/admin/unit-label-layout',
          {
            ...cleanLayout(layout),
            ...(templateName.trim() ? { templateName: templateName.trim() } : {}),
          },
          csrfToken,
        ),
      'Label layout saved.',
    );
    setSaving(false);
    if (!ok) return;
    setSaved(JSON.stringify(cleanLayout(layout)));
    if (templateName.trim()) {
      setTemplateName('');
      await loadTemplates();
    }
  }
  const nameOf = (t: Template) => names[t.id] ?? t.name;
  async function saveNames() {
    setBusy('names');
    let done = 0;
    for (const [id, name] of Object.entries(names)) {
      try {
        await send('PATCH', `/admin/label-templates/${id}`, { name: name.trim() }, csrfToken);
        done++;
        setNames(({ [id]: _saved, ...rest }) => rest);
      } catch (error) {
        ui.toast((error as Error).message, true);
      }
    }
    if (done) {
      ui.toast(`Renamed ${done} template${done === 1 ? '' : 's'}.`);
      await loadTemplates();
    }
    setBusy('');
  }
  async function addFromCurrent(source?: Template) {
    const base = source?.layout ?? (layout ? cleanLayout(layout) : undefined);
    if (!base) return;
    setBusy(source?.id ?? 'new');
    const ok = await ui.run(
      () =>
        send(
          'POST',
          '/admin/label-templates',
          {
            name: source ? `${source.name || 'Untitled'} (copy)` : '',
            layout: cleanLayout(blank(base)),
          },
          csrfToken,
        ),
      source ? 'Template duplicated.' : 'Template added. Give it a name in the Name column.',
    );
    if (ok) await loadTemplates();
    setBusy('');
  }
  async function remove(t: Template) {
    if (
      !window.confirm(
        `Delete the template “${t.name || 'Untitled'}”? Labels already printed are not affected.`,
      )
    )
      return;
    setBusy(t.id);
    const ok = await ui.run(
      () => send('DELETE', `/admin/label-templates/${t.id}`, undefined, csrfToken),
      'Template deleted.',
    );
    if (ok) {
      setNames(({ [t.id]: _gone, ...rest }) => rest);
      await loadTemplates();
    }
    setBusy('');
  }
  function use(t: Template) {
    if (layoutDirty && !window.confirm('Replace the layout you are editing with this template?'))
      return;
    setLayout(blank(t.layout));
  }
  const shown = useMemo(() => columns.filter((c) => visibility.isVisible(c.id)), [visibility]);

  if (!layout) return <p className="muted">Loading the label layout…</p>;
  return (
    <>
      <section className="panel set-panel" aria-label="Label layout">
        <div className="set-head">
          <div>
            <h2>Label layout</h2>
            <p className="muted">
              The layout every new label prints with. Every line is optional; leave one empty and it
              is left off the label. Only the size is needed, so the printer knows the paper.
            </p>
          </div>
        </div>
        <div className="set-fields">
          <label>
            <span>Brand on label</span>
            <input
              maxLength={18}
              value={layout.brand}
              onChange={(event) => setLayout({ ...layout, brand: event.target.value })}
            />
          </label>
          <label>
            <span>Website line</span>
            <input
              maxLength={25}
              value={layout.website}
              onChange={(event) => setLayout({ ...layout, website: event.target.value })}
            />
          </label>
          <label>
            <span>Social line</span>
            <input
              maxLength={27}
              value={layout.social}
              onChange={(event) => setLayout({ ...layout, social: event.target.value })}
            />
          </label>
          <label>
            <span>Label width (mm)</span>
            <input
              type="number"
              min={40}
              max={100}
              value={Number.isFinite(layout.width_mm) ? layout.width_mm : ''}
              onChange={(event) => setLayout({ ...layout, width_mm: Number(event.target.value) })}
            />
          </label>
          <label>
            <span>Label height (mm)</span>
            <input
              type="number"
              min={20}
              max={60}
              value={Number.isFinite(layout.height_mm) ? layout.height_mm : ''}
              onChange={(event) => setLayout({ ...layout, height_mm: Number(event.target.value) })}
            />
          </label>
        </div>
        {!sizeOk && (
          <p className="form-error" role="alert">
            Width is 40 to 100 mm and height is 20 to 60 mm, in whole millimetres.
          </p>
        )}
        <LabelDesigner layout={layout} onChange={setLayout} onWarning={setWarning} />
        <div className="set-save">
          <label className="set-inline">
            <span>Save as template (optional)</span>
            <input
              value={templateName}
              maxLength={100}
              placeholder="e.g. 50 mm thermal"
              onChange={(event) => setTemplateName(event.target.value)}
            />
          </label>
          <div className="set-save-actions">
            {dirty && (
              <span className="psheet-count" role="status">
                Unsaved changes
              </span>
            )}
            {layoutDirty && (
              <button
                type="button"
                className="btn"
                disabled={saving}
                onClick={() => {
                  setLayout(JSON.parse(saved) as LabelLayout);
                  setTemplateName('');
                }}
              >
                Discard
              </button>
            )}
            <button
              type="button"
              className="btn btn-primary"
              disabled={!canSave}
              onClick={() => void saveLayout()}
            >
              {saving ? 'Saving…' : 'Save label layout'}
            </button>
          </div>
        </div>
      </section>

      <section className="panel table-panel psheet" aria-label="Label templates sheet">
        <div className="psheet-bar">
          <p>
            <b>Saved templates</b> · {templates.length}. Use one to load it into the designer above,
            then Save label layout to make it live.
          </p>
          <div className="psheet-actions">
            <button
              type="button"
              className="btn btn-small"
              aria-expanded={panel}
              onClick={() => setPanel(!panel)}
            >
              <Columns3 size={15} /> Columns
            </button>
            {renamed > 0 && (
              <>
                <span className="psheet-count" role="status">
                  {renamed} {renamed === 1 ? 'rename' : 'renames'}
                </span>
                <button
                  type="button"
                  className="btn btn-small"
                  disabled={busy === 'names'}
                  onClick={() => setNames({})}
                >
                  Discard
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-small"
                  disabled={busy === 'names'}
                  onClick={() => void saveNames()}
                >
                  {busy === 'names' ? 'Saving…' : 'Save names'}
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
            note="The name and the row buttons always show."
          />
        )}
        <div className="table-wrap product-sheet csheet">
          <table>
            <thead>
              <tr>
                <th>Name</th>
                {shown.map((c) => (
                  <th key={c.id}>{c.label}</th>
                ))}
                <th>
                  <span className="psheet-sr">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {templates.map((t) => (
                <tr key={t.id}>
                  <td className={names[t.id] !== undefined ? 'sheet-changed' : undefined}>
                    <input
                      aria-label={`Name of template ${t.name || 'untitled'}`}
                      value={nameOf(t)}
                      maxLength={100}
                      placeholder="—"
                      onChange={(event) => {
                        const value = event.target.value;
                        setNames((old) => {
                          const rest = { ...old };
                          delete rest[t.id];
                          return value === t.name ? rest : { ...rest, [t.id]: value };
                        });
                      }}
                    />
                  </td>
                  {shown.map((c) => (
                    <td key={c.id}>
                      {c.id === 'size'
                        ? `${t.layout.width_mm} × ${t.layout.height_mm} mm`
                        : c.id === 'design'
                          ? t.layout.elements
                            ? `Custom · ${t.layout.elements.length} elements`
                            : 'Classic'
                          : dateTime(t.created_at)}
                    </td>
                  ))}
                  <td className="set-rowact">
                    <button
                      type="button"
                      className="btn btn-small"
                      aria-label={`Use template ${t.name || 'untitled'}`}
                      onClick={() => use(t)}
                    >
                      <Upload size={14} /> Use
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      title="Duplicate"
                      aria-label={`Duplicate template ${t.name || 'untitled'}`}
                      disabled={busy === t.id}
                      onClick={() => void addFromCurrent(t)}
                    >
                      <Copy size={15} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      title="Delete"
                      aria-label={`Delete template ${t.name || 'untitled'}`}
                      disabled={busy === t.id}
                      onClick={() => void remove(t)}
                    >
                      <Trash2 size={15} />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!templates.length && (
          <Empty
            title="No saved templates yet"
            detail="Add a row to save the layout above as a template."
          />
        )}
        <div className="psheet-foot">
          <button
            type="button"
            className="btn btn-small"
            disabled={busy === 'new' || !!warning || !sizeOk}
            onClick={() => void addFromCurrent()}
          >
            <Plus size={15} /> Add row
          </button>
          <span className="muted">
            A new row saves the layout shown above. The name is optional; type one in the Name
            column.
          </span>
        </div>
      </section>
    </>
  );
}
