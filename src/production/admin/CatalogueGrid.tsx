import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AllCommunityModule,
  ModuleRegistry,
  colorSchemeDark,
  themeQuartz,
  type CellClassParams,
  type CellValueChangedEvent,
  type ColDef,
  type GridApi,
  type ICellRendererParams,
  type ITooltipParams,
  type ValueParserParams,
} from 'ag-grid-community';
import { AgGridReact } from 'ag-grid-react';
import { useNavigate } from 'react-router-dom';
import { Barcode, Columns3, Download, Pencil, RotateCcw, Save, Tag } from 'lucide-react';
import { apiBase, money, mutate, request, send } from '../api';
import { Modal, useUI } from '../ui';
import { newKey, useRole } from './shared';
import { conditions, scales } from './Products';

ModuleRegistry.registerModules([AllCommunityModule]);

export type GridRow = {
  id: string;
  version: number;
  code: string;
  sku: string;
  name: string;
  brand: string;
  series: string;
  categoryId: string | null;
  category: string | null;
  manufactureYear: number | null;
  scale: string;
  condition: string;
  pricePaise: number;
  mrpPaise: number;
  available: number;
  lowStockThreshold: number;
  rare: boolean;
  offer: string | null;
  avgCostPaise: number | null;
  published: boolean;
  serialTracking: boolean;
  requiresReview: boolean;
  image: string | null;
};
type Category = { id: string; name: string; products: number };
type SaveResult =
  | { id: string; status: 'ok'; row: GridRow }
  | { id: string; status: 'conflict'; row: GridRow | null }
  | { id: string; status: 'invalid'; errors: Record<string, string> };

/** Fields a manager can change in place; everything else is read-only in the grid. */
const editableFields = [
  'name',
  'categoryId',
  'manufactureYear',
  'scale',
  'condition',
  'pricePaise',
  'mrpPaise',
  'lowStockThreshold',
  'rare',
  'offer',
] as const;
type EditableField = (typeof editableFields)[number];
const fieldLabels: Record<EditableField, string> = {
  name: 'Name',
  categoryId: 'Category',
  manufactureYear: 'Year',
  scale: 'Scale',
  condition: 'Condition',
  pricePaise: 'Selling price',
  mrpPaise: 'MRP',
  lowStockThreshold: 'Low-stock alert',
  rare: 'Rare',
  offer: 'Offer',
};
const viewKey = 'tinykars-catalogue-grid-columns';

const theme = themeQuartz.withPart(colorSchemeDark).withParams({
  backgroundColor: '#11161e',
  foregroundColor: '#f5f5f0',
  headerBackgroundColor: '#161c26',
  borderColor: '#272e3a',
  accentColor: '#ef3340',
  fontFamily: 'inherit',
  fontSize: 13,
  rowHeight: 34,
  headerHeight: 36,
  spacing: 6,
});

const rupees = (paise: number | null | undefined) =>
  paise === null || paise === undefined ? '' : (paise / 100).toFixed(2);
const toPaise = (value: unknown) => {
  const number = Number(String(value ?? '').replace(/[₹,\s]/g, ''));
  return Number.isFinite(number) && number >= 0 ? Math.round(number * 100) : null;
};
const toBoolean = (value: unknown) => {
  const text = String(value ?? '')
    .trim()
    .toLowerCase();
  if (['yes', 'y', 'true', '1', '✓'].includes(text)) return true;
  if (['no', 'n', 'false', '0', ''].includes(text)) return false;
  return null;
};

export function CatalogueGrid({
  query,
  reloadKey,
  onOpen,
  onToggle,
}: {
  query: string;
  reloadKey: number;
  onOpen: (id: string) => void;
  onToggle: (row: GridRow) => void;
}) {
  const ui = useUI();
  const navigate = useNavigate();
  const { csrfToken, superAdmin } = useRole();
  const api = useRef<GridApi<GridRow> | null>(null);
  const [rows, setRows] = useState<GridRow[] | null>(null);
  const [total, setTotal] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [categories, setCategories] = useState<Category[]>([]);
  // Unsaved edits per row, plus the version they were made against.
  const [dirty, setDirty] = useState<
    Record<string, { version: number; changes: Partial<GridRow> }>
  >({});
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const original = useRef<Record<string, GridRow>>({});
  const [errors, setErrors] = useState<Record<string, Record<string, string>>>({});
  const [reviewing, setReviewing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [selection, setSelection] = useState<GridRow[]>([]);
  const [columnsOpen, setColumnsOpen] = useState(false);
  const [hidden, setHidden] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(viewKey) || '[]') as string[];
    } catch {
      return [];
    }
  });
  const [renaming, setRenaming] = useState<GridRow | null>(null);
  const [newCategory, setNewCategory] = useState(false);

  const load = useCallback(async () => {
    setLoadError('');
    try {
      const [grid, cats] = await Promise.all([
        request<{ rows: GridRow[]; total: number }>(`/admin/catalogue-grid?${query}&limit=5000`),
        request<{ items: Category[] }>('/admin/categories'),
      ]);
      // Changing the search or filters must not throw away unsaved edits: they are re-applied
      // to rows still in view, and rows filtered out keep their edits and are still saved (a
      // row someone else changed meanwhile is reported as a conflict when saving).
      const pending = dirtyRef.current;
      const kept = Object.fromEntries(
        Object.keys(pending)
          .filter((id) => original.current[id])
          .map((id) => [id, original.current[id]]),
      );
      original.current = { ...kept, ...Object.fromEntries(grid.rows.map((row) => [row.id, row])) };
      setRows(grid.rows.map((row) => ({ ...row, ...(pending[row.id]?.changes ?? {}) })));
      setTotal(grid.total);
      setCategories(cats.items);
    } catch (reason) {
      setLoadError((reason as Error).message);
    }
  }, [query]);
  useEffect(() => {
    void load();
  }, [load, reloadKey]);

  const changeCount = Object.values(dirty).reduce(
    (sum, entry) => sum + Object.keys(entry.changes).length,
    0,
  );
  // Leaving with unsaved edits loses work; let the browser warn first.
  useEffect(() => {
    if (!changeCount) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [changeCount]);

  const categoryName = useCallback(
    (id: string | null) => categories.find((category) => category.id === id)?.name ?? '',
    [categories],
  );

  const isDirty = (params: CellClassParams<GridRow>) =>
    !!params.data && params.colDef.field! in (dirty[params.data.id]?.changes ?? {});
  const hasError = (params: CellClassParams<GridRow>) =>
    !!params.data && !!errors[params.data.id]?.[params.colDef.field!];
  const cellClassRules = { 'cell-dirty': isDirty, 'cell-error': hasError };
  const errorTip = (params: ITooltipParams<GridRow>) => {
    const field = (params.colDef as ColDef<GridRow> | undefined)?.field;
    return params.data && field ? errors[params.data.id]?.[field] : undefined;
  };

  const columns = useMemo<ColDef<GridRow>[]>(
    () => [
      {
        headerName: '',
        colId: 'select',
        checkboxSelection: true,
        headerCheckboxSelection: true,
        headerCheckboxSelectionFilteredOnly: true,
        width: 44,
        pinned: 'left',
        sortable: false,
        filter: false,
        resizable: false,
        suppressHeaderMenuButton: true,
      },
      {
        field: 'code',
        headerName: 'Code',
        width: 100,
        pinned: 'left',
        filter: 'agTextColumnFilter',
      },
      {
        field: 'name',
        headerName: 'Name',
        width: 240,
        pinned: 'left',
        editable: true,
        filter: 'agTextColumnFilter',
        cellClassRules,
        tooltipValueGetter: errorTip,
      },
      {
        field: 'sku',
        headerName: 'SKU',
        width: 150,
        filter: 'agTextColumnFilter',
        tooltipValueGetter: () =>
          superAdmin ? 'Double-click to change the SKU' : 'Only the super admin can change a SKU',
        onCellDoubleClicked: (event) => superAdmin && event.data && setRenaming(event.data),
      },
      { field: 'brand', headerName: 'Brand', width: 130, filter: 'agTextColumnFilter' },
      { field: 'series', headerName: 'Series', width: 130, filter: 'agTextColumnFilter' },
      {
        field: 'categoryId',
        headerName: 'Category',
        width: 140,
        editable: true,
        filter: 'agTextColumnFilter',
        cellEditor: 'agSelectCellEditor',
        cellEditorParams: { values: ['', ...categories.map((category) => category.id)] },
        valueFormatter: (params) => categoryName(params.value) || '—',
        filterValueGetter: (params) => categoryName(params.data?.categoryId ?? null),
        refData: Object.fromEntries([
          ['', '— none —'],
          ...categories.map((category) => [category.id, category.name]),
        ]),
        valueParser: (params: ValueParserParams<GridRow>) => {
          const text = String(params.newValue ?? '').trim();
          if (!text) return null;
          const match = categories.find(
            (category) =>
              category.id === text || category.name.toLowerCase() === text.toLowerCase(),
          );
          return match ? match.id : params.oldValue;
        },
        cellClassRules,
        tooltipValueGetter: errorTip,
      },
      {
        field: 'scale',
        headerName: 'Scale',
        width: 90,
        editable: true,
        cellEditor: 'agSelectCellEditor',
        cellEditorParams: { values: ['', ...scales] },
        filter: 'agTextColumnFilter',
        cellClassRules,
        tooltipValueGetter: errorTip,
      },
      {
        field: 'condition',
        headerName: 'Condition',
        width: 120,
        editable: true,
        cellEditor: 'agSelectCellEditor',
        cellEditorParams: { values: conditions },
        filter: 'agTextColumnFilter',
        cellClassRules,
        tooltipValueGetter: errorTip,
      },
      {
        field: 'manufactureYear',
        headerName: 'Year',
        width: 80,
        editable: true,
        cellDataType: 'number',
        filter: 'agNumberColumnFilter',
        valueParser: (params) => {
          const text = String(params.newValue ?? '').trim();
          return text ? Number(text) : null;
        },
        cellClassRules,
        tooltipValueGetter: errorTip,
      },
      {
        field: 'pricePaise',
        headerName: 'Price ₹',
        width: 110,
        type: 'rightAligned',
        editable: true,
        filter: 'agNumberColumnFilter',
        // Shown and edited in rupees; stored in paise.
        valueGetter: (params) => (params.data ? params.data.pricePaise / 100 : null),
        valueSetter: (params) => {
          const paise = toPaise(params.newValue);
          if (paise === null || !params.data) return false;
          params.data.pricePaise = paise;
          return true;
        },
        valueFormatter: (params) => (params.value === null ? '' : money(params.value * 100)),
        cellEditor: 'agNumberCellEditor',
        cellEditorParams: { min: 0, precision: 2 },
        cellClassRules,
        tooltipValueGetter: errorTip,
      },
      {
        field: 'mrpPaise',
        headerName: 'MRP ₹',
        width: 110,
        type: 'rightAligned',
        editable: true,
        filter: 'agNumberColumnFilter',
        // Shown and edited in rupees; stored in paise.
        valueGetter: (params) => (params.data ? params.data.mrpPaise / 100 : null),
        valueSetter: (params) => {
          const paise = toPaise(params.newValue);
          if (paise === null || !params.data) return false;
          params.data.mrpPaise = paise;
          return true;
        },
        valueFormatter: (params) => (params.value === null ? '' : money(params.value * 100)),
        cellEditor: 'agNumberCellEditor',
        cellEditorParams: { min: 0, precision: 2 },
        cellClassRules,
        tooltipValueGetter: errorTip,
      },
      {
        field: 'avgCostPaise',
        headerName: 'Avg cost ₹',
        width: 110,
        type: 'rightAligned',
        filter: 'agNumberColumnFilter',
        valueGetter: (params) =>
          params.data?.avgCostPaise === null || !params.data
            ? null
            : params.data.avgCostPaise / 100,
        valueFormatter: (params) => (params.value === null ? '—' : money(params.value * 100)),
        tooltipValueGetter: () => 'Moving average of what you paid, from saved purchases.',
      },
      {
        colId: 'margin',
        headerName: 'Margin',
        width: 90,
        type: 'rightAligned',
        filter: 'agNumberColumnFilter',
        valueGetter: (params) =>
          params.data && params.data.avgCostPaise !== null && params.data.pricePaise > 0
            ? Math.round(
                ((params.data.pricePaise - params.data.avgCostPaise) / params.data.pricePaise) *
                  100,
              )
            : null,
        valueFormatter: (params) => (params.value === null ? '—' : `${params.value}%`),
        cellClass: (params) => (params.value !== null && params.value < 0 ? 'cell-low' : ''),
      },
      {
        field: 'available',
        headerName: 'Stock',
        width: 90,
        type: 'rightAligned',
        filter: 'agNumberColumnFilter',
        tooltipValueGetter: () => 'Change stock from Inventory, so every change has a reason.',
        cellClass: (params) =>
          params.data && params.data.available <= params.data.lowStockThreshold ? 'cell-low' : '',
      },
      {
        field: 'lowStockThreshold',
        headerName: 'Alert at',
        width: 90,
        type: 'rightAligned',
        editable: true,
        cellDataType: 'number',
        filter: 'agNumberColumnFilter',
        cellClassRules,
        tooltipValueGetter: errorTip,
      },
      {
        field: 'rare',
        headerName: 'Rare',
        width: 80,
        editable: true,
        cellDataType: 'boolean',
        cellClassRules,
        tooltipValueGetter: errorTip,
      },
      {
        field: 'offer',
        headerName: 'Offer',
        width: 140,
        editable: true,
        filter: 'agTextColumnFilter',
        valueParser: (params) => String(params.newValue ?? '').trim() || null,
        cellClassRules,
        tooltipValueGetter: errorTip,
      },
      {
        colId: 'status',
        headerName: 'Status',
        width: 120,
        valueGetter: (params) =>
          params.data?.requiresReview ? 'Needs name' : params.data?.published ? 'Live' : 'Draft',
        filter: 'agTextColumnFilter',
      },
      {
        colId: 'actions',
        headerName: 'Actions',
        width: 190,
        pinned: 'right',
        sortable: false,
        filter: false,
        suppressHeaderMenuButton: true,
        cellRenderer: (params: ICellRendererParams<GridRow>) =>
          params.data ? (
            <span className="grid-actions">
              <button
                type="button"
                className="icon-btn"
                aria-label={`Edit ${params.data.name}`}
                onClick={() => onOpen(params.data!.id)}
              >
                <Pencil size={15} />
              </button>
              <a
                className="icon-btn"
                aria-label={`Print barcode for ${params.data.name}`}
                href={`${apiBase}/admin/products/${params.data.id}/label.svg`}
                target="_blank"
                rel="noreferrer"
              >
                <Barcode size={15} />
              </a>
              <button
                type="button"
                className="btn btn-small"
                onClick={() => onToggle(params.data!)}
              >
                {params.data.published ? 'Archive' : 'Publish'}
              </button>
            </span>
          ) : null,
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [categories, dirty, errors, superAdmin],
  );

  useEffect(() => {
    api.current?.setColumnsVisible(
      columns.map((column) => (column.colId ?? column.field) as string),
      true,
    );
    if (hidden.length) api.current?.setColumnsVisible(hidden, false);
    localStorage.setItem(viewKey, JSON.stringify(hidden));
  }, [hidden, columns]);

  function changed(event: CellValueChangedEvent<GridRow>) {
    const field = event.colDef.field as EditableField | undefined;
    if (!field || !editableFields.includes(field) || !event.data) return;
    const id = event.data.id;
    const base = original.current[id];
    setDirty((current) => {
      const entry = current[id] ?? { version: base.version, changes: {} };
      const changes = { ...entry.changes };
      if (event.data![field] === base[field]) delete changes[field];
      else (changes as Record<string, unknown>)[field] = event.data![field];
      const next = { ...current };
      if (Object.keys(changes).length) next[id] = { version: entry.version, changes };
      else delete next[id];
      return next;
    });
    setErrors((current) => {
      if (!current[id]?.[field]) return current;
      const rowErrors = { ...current[id] };
      delete rowErrors[field];
      return { ...current, [id]: rowErrors };
    });
  }

  /** Pastes a block copied from Excel (tab-separated) starting at the focused cell. */
  function paste(text: string) {
    const grid = api.current;
    const focused = grid?.getFocusedCell();
    if (!grid || !focused || !text.trim()) return false;
    const cells = text
      .replace(/\r/g, '')
      .replace(/\n$/, '')
      .split('\n')
      .map((line) => line.split('\t'));
    const displayed = grid.getAllDisplayedColumns();
    const startColumn = displayed.findIndex((column) => column === focused.column);
    let applied = 0;
    let skipped = 0;
    cells.forEach((values, rowOffset) => {
      const node = grid.getDisplayedRowAtIndex(focused.rowIndex + rowOffset);
      if (!node?.data) return;
      values.forEach((raw, columnOffset) => {
        const column = displayed[startColumn + columnOffset];
        const field = column?.getColDef().field as EditableField | undefined;
        if (!column || !field || !editableFields.includes(field)) return void (skipped += 1);
        let value: unknown = raw.trim();
        if (field === 'pricePaise' || field === 'mrpPaise') value = toPaise(raw);
        else if (field === 'rare') value = toBoolean(raw);
        else if (field === 'manufactureYear' || field === 'lowStockThreshold')
          value =
            raw.trim() === '' ? (field === 'manufactureYear' ? null : undefined) : Number(raw);
        else if (field === 'categoryId') {
          const match = categories.find(
            (category) => category.name.toLowerCase() === raw.trim().toLowerCase(),
          );
          value = raw.trim() ? match?.id : null;
        } else if (field === 'offer') value = raw.trim() || null;
        if (value === undefined || (typeof value === 'number' && Number.isNaN(value)))
          return void (skipped += 1);
        node.setDataValue(column.getColId(), value);
        applied += 1;
      });
    });
    ui.toast(
      skipped
        ? `Pasted ${applied} cells. ${skipped} could not be used (read-only column or unreadable value).`
        : `Pasted ${applied} cells. Review and save when ready.`,
      skipped > 0,
    );
    return true;
  }

  /** Ctrl+D: copy the top selected row's value in the focused column to the other selected rows. */
  function fillDown() {
    const grid = api.current;
    const focused = grid?.getFocusedCell();
    const field = focused?.column.getColDef().field as EditableField | undefined;
    if (!grid || !focused || !field || !editableFields.includes(field)) return;
    const nodes = grid.getSelectedNodes().sort((a, b) => (a.rowIndex ?? 0) - (b.rowIndex ?? 0));
    if (nodes.length < 2) {
      ui.toast(
        'Select two or more rows (tick boxes), then press Ctrl+D in the column to fill.',
        true,
      );
      return;
    }
    const value = nodes[0].data![field];
    nodes.slice(1).forEach((node) => node.setDataValue(focused.column.getColId(), value));
    ui.toast(
      `Filled ${nodes.length - 1} rows with ${fieldLabels[field]} from the first selected row.`,
    );
  }

  function discard() {
    setRows((current) => (current ?? []).map((row) => ({ ...original.current[row.id] })));
    setDirty({});
    setErrors({});
  }

  async function save() {
    setSaving(true);
    try {
      const payload = Object.entries(dirty).map(([id, entry]) => ({
        id,
        version: entry.version,
        changes: entry.changes,
      }));
      const result = await send<{ saved: number; results: SaveResult[] }>(
        'PATCH',
        '/admin/catalogue-grid',
        { batchId: newKey(), rows: payload },
        csrfToken,
      );
      const nextDirty = { ...dirty };
      const nextErrors: Record<string, Record<string, string>> = {};
      const conflicts: string[] = [];
      for (const item of result.results) {
        if (item.status === 'ok' || item.status === 'conflict') {
          delete nextDirty[item.id];
          if (item.row) {
            original.current[item.id] = item.row;
            api.current?.getRowNode(item.id)?.setData({ ...item.row });
          }
          if (item.status === 'conflict') conflicts.push(item.row?.name ?? item.id);
        } else nextErrors[item.id] = item.errors;
      }
      setDirty(nextDirty);
      setErrors(nextErrors);
      setReviewing(false);
      const invalid = Object.keys(nextErrors).length;
      ui.toast(
        [
          `${result.saved} rows saved.`,
          conflicts.length
            ? `${conflicts.length} changed by someone else meanwhile and were reloaded: ${conflicts.join(', ')}.`
            : '',
          invalid ? `${invalid} rows need fixing (red cells; hover for the reason).` : '',
        ]
          .filter(Boolean)
          .join(' '),
        conflicts.length > 0 || invalid > 0,
      );
    } catch (reason) {
      ui.toast((reason as Error).message, true);
    } finally {
      setSaving(false);
    }
  }

  async function exportView() {
    const grid = api.current;
    if (!grid) return;
    const { default: writeXlsxFile } = await import('write-excel-file/browser');
    const visible = grid
      .getAllDisplayedColumns()
      .filter((column) => !['select', 'actions'].includes(column.getColId()));
    const header = visible.map((column) => ({
      value: column.getColDef().headerName ?? column.getColId(),
      fontWeight: 'bold' as const,
    }));
    const data: { value: string | number | boolean | undefined }[][] = [];
    grid.forEachNodeAfterFilterAndSort((node) => {
      if (!node.data) return;
      data.push(
        visible.map((column) => {
          const field = column.getColDef().field as keyof GridRow | undefined;
          const row = node.data!;
          if (field === 'pricePaise' || field === 'mrpPaise') return { value: row[field] / 100 };
          if (field === 'categoryId') return { value: categoryName(row.categoryId) };
          if (field === 'rare') return { value: row.rare ? 'Yes' : 'No' };
          const value = field ? row[field] : grid.getCellValue({ rowNode: node, colKey: column });
          return {
            value: value === null || value === undefined ? undefined : (value as string | number),
          };
        }),
      );
    });
    await writeXlsxFile([header, ...data], {
      stickyRowsCount: 1,
      columns: visible.map((column) => ({
        width: Math.max(10, Math.round(column.getActualWidth() / 8)),
      })),
    }).toFile(`tiny-kars-catalogue-${new Date().toISOString().slice(0, 10)}.xlsx`);
  }

  const selectedStock = selection.reduce((sum, row) => sum + row.available, 0);
  const selectedValue = selection.reduce((sum, row) => sum + row.available * row.pricePaise, 0);

  return (
    <div className="grid-shell">
      <div className="grid-toolbar">
        <button type="button" className="btn btn-small" onClick={() => void exportView()}>
          <Download size={15} /> Export Excel
        </button>
        <span className="grid-menu">
          <button
            type="button"
            className="btn btn-small"
            aria-expanded={columnsOpen}
            onClick={() => setColumnsOpen(!columnsOpen)}
          >
            <Columns3 size={15} /> Columns
          </button>
          {columnsOpen && (
            <span className="grid-menu-panel" role="group" aria-label="Show or hide columns">
              {columns
                .filter(
                  (column) =>
                    !['select', 'actions', 'code', 'name'].includes(
                      (column.colId ?? column.field) as string,
                    ),
                )
                .map((column) => {
                  const id = (column.colId ?? column.field) as string;
                  return (
                    <label key={id} className="check-row">
                      <input
                        type="checkbox"
                        checked={!hidden.includes(id)}
                        onChange={(event) =>
                          setHidden(
                            event.target.checked ? hidden.filter((h) => h !== id) : [...hidden, id],
                          )
                        }
                      />
                      {column.headerName}
                    </label>
                  );
                })}
            </span>
          )}
        </span>
        <button
          type="button"
          className="btn btn-small"
          disabled={!selection.length}
          onClick={() =>
            navigate(`/admin/labels?products=${selection.map((row) => row.id).join(',')}`)
          }
        >
          <Barcode size={15} /> Print labels for selected
        </button>
        <button type="button" className="btn btn-small" onClick={() => setNewCategory(true)}>
          <Tag size={15} /> New category
        </button>
        <span className="muted grid-hint">
          Click a cell and type, or paste from Excel. Ctrl+D fills down selected rows. Ctrl+Z
          undoes.
        </span>
      </div>
      {loadError ? (
        <div className="panel">
          <p className="form-error" role="alert">
            Products could not be loaded: {loadError}
          </p>
          <button className="btn" type="button" onClick={() => void load()}>
            Try again
          </button>
        </div>
      ) : (
        <div
          className="grid-frame"
          onPaste={(event) => {
            const target = event.target as HTMLElement;
            if (target.closest('input, textarea')) return;
            if (paste(event.clipboardData.getData('text/plain'))) event.preventDefault();
          }}
          onKeyDown={(event) => {
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'd') {
              event.preventDefault();
              fillDown();
            }
          }}
        >
          <AgGridReact<GridRow>
            theme={theme}
            rowData={rows ?? undefined}
            loading={rows === null}
            columnDefs={columns}
            defaultColDef={{ sortable: true, resizable: true, filter: true }}
            getRowId={(params) => params.data.id}
            rowSelection="multiple"
            suppressRowClickSelection
            // Every column is in the page, so browser find (Ctrl+F) and screen readers see it.
            suppressColumnVirtualisation
            undoRedoCellEditing
            undoRedoCellEditingLimit={50}
            stopEditingWhenCellsLoseFocus
            enterNavigatesVerticallyAfterEdit
            tooltipShowDelay={300}
            quickFilterText=""
            onGridReady={(event) => {
              api.current = event.api;
              if (hidden.length) event.api.setColumnsVisible(hidden, false);
            }}
            onCellValueChanged={changed}
            onSelectionChanged={(event) => setSelection(event.api.getSelectedRows())}
            overlayNoRowsTemplate="No models match. Clear a filter or add a model."
          />
        </div>
      )}
      <div className="grid-status" role="status">
        <span>
          {rows ? `${rows.length} of ${total} models` : 'Loading…'}
          {total > 5000 && ' · showing the first 5,000; narrow the search to see the rest'}
        </span>
        {selection.length > 0 && (
          <span>
            {selection.length} selected · stock {selectedStock} · value {money(selectedValue)}
          </span>
        )}
      </div>
      {changeCount > 0 && (
        <div className="grid-savebar" role="region" aria-label="Unsaved changes">
          <span>
            <b>{changeCount}</b> unsaved {changeCount === 1 ? 'change' : 'changes'} in{' '}
            {Object.keys(dirty).length} {Object.keys(dirty).length === 1 ? 'row' : 'rows'}
          </span>
          <button type="button" className="btn btn-small" onClick={discard}>
            <RotateCcw size={14} /> Discard
          </button>
          <button type="button" className="btn btn-small" onClick={() => setReviewing(true)}>
            Review
          </button>
          <button
            type="button"
            className="btn btn-primary btn-small"
            disabled={saving}
            onClick={() => void save()}
          >
            <Save size={14} /> {saving ? 'Saving…' : 'Save changes'}
          </button>
        </div>
      )}
      {reviewing && (
        <Modal title="Review changes" onClose={() => setReviewing(false)} className="wide-modal">
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Model</th>
                  <th>Column</th>
                  <th>Before</th>
                  <th>After</th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(dirty).flatMap(([id, entry]) =>
                  Object.entries(entry.changes).map(([field, after]) => {
                    const before = original.current[id][field as EditableField];
                    const show = (value: unknown) =>
                      field === 'pricePaise' || field === 'mrpPaise'
                        ? `₹${rupees(value as number)}`
                        : field === 'categoryId'
                          ? categoryName(value as string | null) || '—'
                          : field === 'rare'
                            ? value
                              ? 'Yes'
                              : 'No'
                            : String(value ?? '—');
                    return (
                      <tr key={`${id}-${field}`}>
                        <td>{original.current[id].name}</td>
                        <td>{fieldLabels[field as EditableField]}</td>
                        <td>{show(before)}</td>
                        <td>
                          <b>{show(after)}</b>
                        </td>
                      </tr>
                    );
                  }),
                )}
              </tbody>
            </table>
          </div>
          <div className="cr-editor-actions">
            <button type="button" className="btn" onClick={() => setReviewing(false)}>
              Keep editing
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={saving}
              onClick={() => void save()}
            >
              <Save size={15} /> Save {changeCount} {changeCount === 1 ? 'change' : 'changes'}
            </button>
          </div>
        </Modal>
      )}
      {renaming && (
        <SkuDialog
          row={renaming}
          onClose={() => setRenaming(null)}
          onSaved={(row) => {
            original.current[row.id] = row;
            api.current?.getRowNode(row.id)?.setData({ ...row });
            setRenaming(null);
          }}
        />
      )}
      {newCategory && (
        <CategoryDialog
          onClose={() => setNewCategory(false)}
          onSaved={(category) => {
            setCategories((current) =>
              [...current, { ...category, products: 0 }].sort((a, b) =>
                a.name.localeCompare(b.name),
              ),
            );
            setNewCategory(false);
          }}
        />
      )}
    </div>
  );
}

function SkuDialog({
  row,
  onClose,
  onSaved,
}: {
  row: GridRow;
  onClose: () => void;
  onSaved: (row: GridRow) => void;
}) {
  const ui = useUI();
  const { csrfToken } = useRole();
  const [sku, setSku] = useState(row.sku);
  const [busy, setBusy] = useState(false);
  return (
    <Modal title={`Change SKU · ${row.name}`} onClose={onClose}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          setBusy(true);
          void ui
            .run(async () => {
              const result = await mutate<{ row: GridRow }>(
                `/admin/products/${row.id}/sku`,
                { sku: sku.trim(), version: row.version },
                csrfToken,
              );
              onSaved(result.row);
            }, 'SKU changed. Labels with the old SKU still scan.')
            .finally(() => setBusy(false));
        }}
      >
        <p className="muted">
          The scan code {row.code} does not change. Labels already printed with {row.sku} will keep
          scanning; past invoices keep the SKU they were issued with.
        </p>
        <label>
          New SKU
          <input
            required
            minLength={3}
            maxLength={80}
            pattern="[A-Za-z0-9._\-]+"
            value={sku}
            onChange={(event) => setSku(event.target.value)}
          />
        </label>
        <div className="cr-editor-actions">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn btn-primary"
            disabled={busy || sku.trim().toUpperCase() === row.sku}
          >
            Change SKU
          </button>
        </div>
      </form>
    </Modal>
  );
}

function CategoryDialog({
  onClose,
  onSaved,
}: {
  onClose: () => void;
  onSaved: (category: { id: string; name: string }) => void;
}) {
  const ui = useUI();
  const { csrfToken } = useRole();
  const [name, setName] = useState('');
  return (
    <Modal title="New category" onClose={onClose}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void ui.run(async () => {
            const result = await mutate<{ category: { id: string; name: string } }>(
              '/admin/categories',
              { name: name.trim() },
              csrfToken,
            );
            onSaved(result.category);
          }, 'Category added. Choose it in the Category column.');
        }}
      >
        <label>
          Category name
          <input
            required
            maxLength={80}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <div className="cr-editor-actions">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary">Add category</button>
        </div>
      </form>
    </Modal>
  );
}
