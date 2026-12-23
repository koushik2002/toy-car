import { Fragment, useEffect, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  Columns3,
  Download,
  Lock,
  Search,
} from 'lucide-react';
import { dateTime, request } from '../api';
import { Empty, ErrorPanel, useUI } from '../ui';
import { useResource } from '../useResource';
import { PageHeading } from './shared';
import { ColumnsToggle, downloadCsv, useHiddenColumns } from './AuditSheetKit';

type AuditEntry = {
  id: string;
  action: string;
  entityId: string | null;
  requestId: string;
  metadata: Record<string, unknown>;
  createdAt: string;
  actor: { id?: string; name: string; email: string; role: string } | null;
};
type Page = { items: AuditEntry[]; total: number };
const pageSize = 50;
const columns = [
  { id: 'when', label: 'When (IST)' },
  { id: 'action', label: 'Action' },
  { id: 'who', label: 'Who' },
  { id: 'entity', label: 'Entity' },
  { id: 'request', label: 'Request' },
  { id: 'details', label: 'What changed' },
];

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const show = (value: unknown) =>
  value === undefined || value === null || value === ''
    ? '—'
    : typeof value === 'string'
      ? value
      : JSON.stringify(value);

/** Splits an entry's metadata into before/after changes and plain facts. */
function describe(meta: Record<string, unknown>) {
  const changes: { field: string; before: unknown; after: unknown }[] = [];
  const facts: { field: string; value: unknown }[] = [];
  const rest = { ...meta };
  if ((isObject(meta.before) || isObject(meta.after)) && !('from' in meta && 'to' in meta)) {
    const before = isObject(meta.before) ? meta.before : {};
    const after = isObject(meta.after) ? meta.after : {};
    for (const field of new Set([...Object.keys(before), ...Object.keys(after)]))
      changes.push({ field, before: before[field], after: after[field] });
    delete rest.before;
    delete rest.after;
  } else if ('from' in meta && 'to' in meta) {
    changes.push({ field: 'value', before: meta.from, after: meta.to });
    delete rest.from;
    delete rest.to;
  }
  for (const [field, value] of Object.entries(rest)) facts.push({ field, value });
  return { changes, facts };
}
const summary = (meta: Record<string, unknown>) => {
  const { changes, facts } = describe(meta);
  const parts = [
    ...changes.map((c) => `${c.field}: ${show(c.before)} → ${show(c.after)}`),
    ...facts.map((f) => `${f.field}: ${show(f.value)}`),
  ];
  return parts.join(' · ');
};

function Detail({ entry }: { entry: AuditEntry }) {
  const meta = entry.metadata || {};
  const { changes, facts } = describe(meta);
  return (
    <>
      {!changes.length && !facts.length && <p className="muted">No extra details were logged.</p>}
      {changes.length > 0 && (
        <table className="kit-diff" aria-label="Before and after">
          <thead>
            <tr>
              <th>Field</th>
              <th>Before</th>
              <th>After</th>
            </tr>
          </thead>
          <tbody>
            {changes.map((c) => (
              <tr key={c.field}>
                <td>{c.field}</td>
                <td className="kit-before">{show(c.before)}</td>
                <td className="kit-after">{show(c.after)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {facts.length > 0 && (
        <table className="kit-diff" aria-label="Details">
          <tbody>
            {facts.map((f) => (
              <tr key={f.field}>
                <th scope="row">{f.field}</th>
                <td>{show(f.value)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <details className="kit-raw">
        <summary>Raw record</summary>
        <pre>{JSON.stringify(meta, null, 2)}</pre>
      </details>
    </>
  );
}

export function AuditLogsPage() {
  const ui = useUI();
  const [q, setQ] = useState('');
  const [search, setSearch] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [actorId, setActorId] = useState('');
  const [action, setAction] = useState('');
  const [offset, setOffset] = useState(0);
  const [panel, setPanel] = useState(false);
  const [open, setOpen] = useState<string[]>([]);
  const cols = useHiddenColumns('tinykars.audit-hidden-columns');
  useEffect(() => {
    const timer = setTimeout(() => {
      setSearch(q.trim());
      setOffset(0);
    }, 300);
    return () => clearTimeout(timer);
  }, [q]);
  const filters = new URLSearchParams();
  if (search) filters.set('q', search);
  if (from) filters.set('from', from);
  if (to) filters.set('to', to);
  if (actorId) filters.set('actorId', actorId);
  if (action) filters.set('action', action);
  const filterText = filters.toString();
  const logs = useResource<Page>(
    `/admin/audit-logs?limit=${pageSize}&offset=${offset}${filterText ? `&${filterText}` : ''}`,
  );
  const options = useResource<{
    actions: string[];
    actors: { id: string; name: string; email: string }[];
  }>('/admin/audit-logs/filters');
  const items = logs.data?.items ?? [];
  const total = logs.data?.total ?? 0;
  const shown = (id: string) => cols.isShown(id);
  const visibleCount = columns.filter((c) => shown(c.id)).length + 1;
  const filtered = !!(search || from || to || actorId || action);
  const change = (apply: () => void) => {
    apply();
    setOffset(0);
    setOpen([]);
  };

  async function exportCsv() {
    try {
      const rows: AuditEntry[] = [];
      // Every entry matching the filters (up to 5,000), not just the page on screen.
      for (let at = 0; at < 5000; at += 100) {
        const page = await request<Page>(
          `/admin/audit-logs?limit=100&offset=${at}${filterText ? `&${filterText}` : ''}`,
        );
        rows.push(...page.items);
        if (at + 100 >= page.total) break;
      }
      const picked = columns.filter((c) => shown(c.id));
      const cell = (e: AuditEntry, id: string) =>
        id === 'when'
          ? e.createdAt
          : id === 'action'
            ? e.action
            : id === 'who'
              ? e.actor
                ? `${e.actor.name} <${e.actor.email}> (${e.actor.role})`
                : 'System'
              : id === 'entity'
                ? (e.entityId ?? '')
                : id === 'request'
                  ? e.requestId
                  : summary(e.metadata || {});
      downloadCsv('tiny-kars-audit-log.csv', [
        picked.map((c) => c.label),
        ...rows.map((e) => picked.map((c) => cell(e, c.id))),
      ]);
    } catch (error) {
      ui.toast((error as Error).message, true);
    }
  }

  return (
    <>
      <PageHeading title="EVERY ADMIN ACTION, ACCOUNTED FOR." />
      <section className="panel table-panel psheet" aria-label="Audit log sheet">
        <div className="kit-bar">
          <div className="kit-filters">
            <div className="search-input">
              <Search size={17} />
              <input
                aria-label="Search audit logs"
                placeholder="Search action, person or entity ID"
                value={q}
                onChange={(event) => setQ(event.target.value)}
              />
            </div>
            <label className="kit-field">
              From
              <input
                type="date"
                aria-label="From date"
                value={from}
                max={to || undefined}
                onChange={(e) => change(() => setFrom(e.target.value))}
              />
            </label>
            <label className="kit-field">
              To
              <input
                type="date"
                aria-label="To date"
                value={to}
                min={from || undefined}
                onChange={(e) => change(() => setTo(e.target.value))}
              />
            </label>
            <select
              aria-label="Filter by person"
              value={actorId}
              onChange={(e) => change(() => setActorId(e.target.value))}
            >
              <option value="">Everyone</option>
              {options.data?.actors.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
            <select
              aria-label="Filter by action"
              value={action}
              onChange={(e) => change(() => setAction(e.target.value))}
            >
              <option value="">All actions</option>
              {options.data?.actions.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>
            {filtered && (
              <button
                type="button"
                className="btn btn-small"
                onClick={() => {
                  setQ('');
                  change(() => {
                    setSearch('');
                    setFrom('');
                    setTo('');
                    setActorId('');
                    setAction('');
                  });
                }}
              >
                Clear filters
              </button>
            )}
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
              onClick={() => void exportCsv()}
              disabled={!items.length}
            >
              <Download size={15} /> CSV
            </button>
          </div>
        </div>
        <p className="muted kit-lock" title="Audit entries cannot be edited or deleted by anyone.">
          <Lock size={14} aria-hidden="true" />
          <span>
            Read-only audit trail. Entries are append-only, so there is no editing or deleting.
          </span>
        </p>
        {panel && (
          <ColumnsToggle
            columns={columns}
            isShown={cols.isShown}
            onToggle={cols.toggle}
            onClose={() => setPanel(false)}
            note="Only the columns shown here, and the filters above, go into the CSV."
          />
        )}
        {logs.error ? (
          <ErrorPanel error={logs.error} retry={logs.reload} />
        ) : (
          <div className="table-wrap product-sheet csheet kit-sheet">
            <table>
              <thead>
                <tr>
                  <th>
                    <span className="psheet-sr">Expand</span>
                  </th>
                  {columns.map((c) => shown(c.id) && <th key={c.id}>{c.label}</th>)}
                </tr>
              </thead>
              <tbody>
                {items.map((entry) => {
                  const isOpen = open.includes(entry.id);
                  const text = summary(entry.metadata || {});
                  return (
                    <Fragment key={entry.id}>
                      <tr className={isOpen ? 'kit-open' : undefined}>
                        <td className="psheet-rowact">
                          <button
                            type="button"
                            className="icon-btn"
                            aria-expanded={isOpen}
                            aria-label={`${isOpen ? 'Hide' : 'Show'} details of ${entry.action}`}
                            onClick={() =>
                              setOpen(
                                isOpen ? open.filter((id) => id !== entry.id) : [...open, entry.id],
                              )
                            }
                          >
                            {isOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                          </button>
                        </td>
                        {shown('when') && <td>{dateTime(entry.createdAt)}</td>}
                        {shown('action') && (
                          <td>
                            <b>{entry.action}</b>
                          </td>
                        )}
                        {shown('who') && (
                          <td>
                            {entry.actor ? (
                              <>
                                {entry.actor.name}
                                <small>
                                  {entry.actor.email} · {entry.actor.role}
                                </small>
                              </>
                            ) : (
                              'System'
                            )}
                          </td>
                        )}
                        {shown('entity') && (
                          <td>
                            <code>{entry.entityId || '—'}</code>
                          </td>
                        )}
                        {shown('request') && (
                          <td>
                            <code>{entry.requestId}</code>
                          </td>
                        )}
                        {shown('details') && (
                          <td className="kit-wrap">
                            {text ? (text.length > 120 ? `${text.slice(0, 120)}…` : text) : '—'}
                          </td>
                        )}
                      </tr>
                      {isOpen && (
                        <tr className="kit-detail">
                          <td colSpan={visibleCount}>
                            <Detail entry={entry} />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {logs.loading && <p className="muted psheet-note">Loading…</p>}
        {logs.data && !items.length && (
          <Empty
            title={filtered ? 'No audit actions match these filters' : 'No audit actions yet'}
          />
        )}
        {logs.data && total > 0 && (
          <div className="kit-pager">
            <button
              type="button"
              className="btn btn-small"
              disabled={!offset}
              onClick={() => setOffset(Math.max(0, offset - pageSize))}
            >
              <ArrowLeft size={15} /> Newer
            </button>
            <span>
              {offset + 1}–{Math.min(offset + pageSize, total)} of {total}
              {filtered ? ' matching' : ''}
            </span>
            <button
              type="button"
              className="btn btn-small"
              disabled={offset + pageSize >= total}
              onClick={() => setOffset(offset + pageSize)}
            >
              Older <ArrowRight size={15} />
            </button>
          </div>
        )}
      </section>
    </>
  );
}
