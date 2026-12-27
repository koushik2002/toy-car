import { useMemo, useState } from 'react';
import { ArrowRight, FileSpreadsheet, Save } from 'lucide-react';
import { money, mutate } from '../api';
import { Modal, useUI } from '../ui';
import { useRole } from './shared';

type ImportPreview = {
  jobId: string;
  rowCount: number;
  errorCount: number;
  preview: {
    rowNumber: number;
    action: 'create' | 'update' | 'invalid';
    name: string;
    sku: string;
    brand: string;
    series: string;
    pricePaise?: number;
    stock: number | null;
    errors: string[];
  }[];
};

/** Fields a spreadsheet column can fill. Keys are the server's import columns. */
const targets: [key: string, label: string][] = [
  ['', 'Skip this column'],
  ['code', 'Code (7-digit scan code)'],
  ['sku', 'SKU'],
  ['name', 'Model name'],
  ['brand', 'Brand'],
  ['series', 'Series'],
  ['category', 'Category'],
  ['manufacture_year', 'Year'],
  ['scale', 'Scale'],
  ['condition', 'Condition'],
  ['price', 'Selling price ₹'],
  ['mrp', 'MRP ₹'],
  ['stock', 'Stock count (replaces the current count)'],
  ['low_stock_threshold', 'Low-stock alert'],
  ['rare', 'Rare (yes / no)'],
  ['offer', 'Offer'],
  ['description', 'Description'],
  ['serial_tracking', 'Numbered units (yes / no)'],
  ['variant_group', 'Variant group'],
  ['variant_label', 'Variant label'],
];
const labelOf = Object.fromEntries(targets);
/** Header words people use in their own sheets, matched after tidying case and punctuation. */
const synonyms: Record<string, string[]> = {
  code: ['code', 'scan code', 'barcode', 'item code', 'tiny kars code'],
  sku: ['sku', 'article', 'article no', 'item no', 'model no', 'part no'],
  name: ['name', 'model', 'model name', 'product', 'product name', 'item', 'item name', 'car'],
  brand: ['brand', 'make', 'manufacturer'],
  series: ['series', 'line', 'collection'],
  category: ['category', 'type', 'group'],
  manufacture_year: ['year', 'manufacture year', 'model year', 'year of manufacture'],
  scale: ['scale', 'size'],
  condition: ['condition', 'state'],
  price: ['price', 'selling price', 'sale price', 'rate', 'sp', 'our price', 'sticker price'],
  mrp: ['mrp', 'list price', 'max retail price', 'maximum retail price'],
  low_stock_threshold: [
    'low stock threshold',
    'low stock',
    'alert at',
    'reorder level',
    'min stock',
  ],
  rare: ['rare'],
  offer: ['offer', 'promotion', 'deal'],
  description: ['description', 'details', 'notes'],
  serial_tracking: ['numbered', 'serial tracking', 'serial', 'numbered units'],
  variant_group: ['variant group'],
  variant_label: ['variant label', 'variant', 'colour', 'color'],
};
const tidy = (header: string) =>
  header
    .toLowerCase()
    .replace(/₹|\(rs\.?\)|\(inr\)|rs\.?$/g, '')
    .replace(/[_\-.:/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
function guess(header: string) {
  // Stock overwrites the count, so it is only picked for the template's own "stock" column.
  if (header.trim() === 'stock') return 'stock';
  const word = tidy(header);
  for (const [key, words] of Object.entries(synonyms)) if (words.includes(word)) return key;
  return '';
}

type SavedMapping = { name: string; columns: Record<string, string> };
const savedKey = 'tinykars-import-mappings';
const loadSaved = (): SavedMapping[] => {
  try {
    return JSON.parse(localStorage.getItem(savedKey) || '[]') as SavedMapping[];
  } catch {
    return [];
  }
};

/** Small CSV reader for the shop's own files (quotes, commas and new lines inside quotes). */
function parseCsv(text: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const source = text.replace(/^\uFEFF/, '');
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (quoted) {
      if (char === '"' && source[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') {
      row.push(cell);
      cell = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && source[index + 1] === '\n') index += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += char;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((cells) => cells.some((value) => value.trim()));
}
const asText = (value: unknown) =>
  value === null || value === undefined
    ? ''
    : value instanceof Date
      ? value.toISOString().slice(0, 10)
      : typeof value === 'boolean'
        ? value
          ? 'yes'
          : 'no'
        : String(value).trim();
const csvCell = (value: string) =>
  /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;

export function ExcelImportDialog({
  onClose,
  onDone,
}: {
  onClose: () => void;
  onDone: () => void;
}) {
  const ui = useUI();
  const { csrfToken } = useRole();
  const [fileName, setFileName] = useState('');
  const [rows, setRows] = useState<string[][]>([]);
  const [mapping, setMapping] = useState<string[]>([]);
  const [saved, setSaved] = useState<SavedMapping[]>(loadSaved);
  const [saveName, setSaveName] = useState('');
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const headers = rows[0] ?? [];
  const body = rows.slice(1);

  const used = mapping.filter(Boolean);
  const duplicates = used.filter((key, index) => used.indexOf(key) !== index);
  const problem = useMemo(() => {
    if (!headers.length) return '';
    if (duplicates.length) return `${labelOf[duplicates[0]]} is chosen for more than one column.`;
    const has = (key: string) => mapping.includes(key);
    const canCreate = ['name', 'brand', 'series', 'price', 'mrp'].every(has);
    if (!canCreate && !has('sku') && !has('code'))
      return 'Choose which column has the Code or SKU (to update models), or map name, brand, series, price and MRP (to add models).';
    if (used.length < 2) return 'Choose at least one column to change besides the code.';
    return '';
  }, [headers.length, duplicates, mapping, used.length]);

  async function choose(file: File) {
    setError('');
    setPreview(null);
    if (file.size > 5 * 1024 * 1024) return setError('Choose a file under 5 MB, or split it.');
    setBusy(true);
    try {
      let data: string[][];
      if (/\.xlsx$/i.test(file.name)) {
        const { readSheet } = await import('read-excel-file/browser');
        data = (await readSheet(file))
          .map((row) => row.map(asText))
          .filter((row) => row.some(Boolean));
      } else data = parseCsv(await file.text());
      if (data.length < 2)
        throw new Error('The sheet needs a header row and at least one row of models.');
      if (data.length > 5001) throw new Error('Import at most 5,000 rows at a time.');
      const auto = data[0].map(guess);
      // When the sheet names models by code, its SKU column is left alone.
      if (auto.includes('code')) auto.forEach((key, index) => key === 'sku' && (auto[index] = ''));
      setFileName(file.name);
      setRows(data);
      setMapping(auto);
      // A file in the template's own layout needs no matching: check it straight away.
      const template = data[0].every(
        (header, index) => auto[index] && header.trim() === auto[index],
      );
      if (template) await stage(data, auto);
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function applySaved(name: string) {
    const chosen = saved.find((item) => item.name === name);
    if (!chosen) return;
    setMapping(headers.map((header) => chosen.columns[tidy(header)] ?? ''));
  }
  function saveMapping() {
    const name = saveName.trim();
    if (!name) return;
    const columns = Object.fromEntries(
      headers.map((header, index) => [tidy(header), mapping[index] ?? '']).filter(([, key]) => key),
    );
    const next = [...saved.filter((item) => item.name !== name), { name, columns }];
    localStorage.setItem(savedKey, JSON.stringify(next));
    setSaved(next);
    setSaveName('');
    ui.toast(`Column matching saved as “${name}”.`);
  }

  async function stage(data = rows, map = mapping) {
    setError('');
    const columns = map.map((key, index) => ({ key, index })).filter((column) => column.key);
    const csv = [
      columns.map((column) => column.key).join(','),
      ...data
        .slice(1)
        .map((row) => columns.map((column) => csvCell(row[column.index] ?? '')).join(',')),
    ].join('\n');
    if (csv.length > 900 * 1024)
      return setError('This sheet is too large for one import. Split it into smaller files.');
    setBusy(true);
    try {
      setPreview(await mutate<ImportPreview>('/admin/imports', { csv }, csrfToken));
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function commit() {
    if (!preview) return;
    setBusy(true);
    const creates = preview.preview.filter((row) => row.action === 'create').length;
    if (
      await ui.run(
        () => mutate(`/admin/imports/${preview.jobId}/commit`, {}, csrfToken),
        `${preview.rowCount} rows imported.${creates ? ' New models are drafts until their photos are added.' : ''}`,
      )
    )
      onDone();
    setBusy(false);
  }

  return (
    <Modal title="Import products from Excel or CSV" onClose={onClose} className="wide-modal">
      <p>
        Use your own spreadsheet (.xlsx or .csv). Match its columns once and save the matching for
        next time. For models that already exist, only the cells you fill in change: a blank cell
        keeps the current value. Nothing is saved until you press Import.
      </p>
      <label className="upload-label">
        <FileSpreadsheet size={16} />{' '}
        {fileName ? `Change file (${fileName})` : 'Choose a spreadsheet'}
        <input
          type="file"
          accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          disabled={busy}
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (file) void choose(file);
          }}
        />
      </label>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {headers.length > 0 && !preview && (
        <>
          <div className="import-mapping-tools">
            {saved.length > 0 && (
              <label>
                Use a saved matching
                <select defaultValue="" onChange={(event) => applySaved(event.target.value)}>
                  <option value="">Choose…</option>
                  {saved.map((item) => (
                    <option key={item.name}>{item.name}</option>
                  ))}
                </select>
              </label>
            )}
            <label>
              Save this matching as
              <span className="import-save">
                <input
                  value={saveName}
                  placeholder="e.g. Supplier price list"
                  onChange={(e) => setSaveName(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-small"
                  disabled={!saveName.trim()}
                  onClick={saveMapping}
                >
                  <Save size={14} /> Save
                </button>
              </span>
            </label>
          </div>
          <div className="table-wrap">
            <table className="import-mapping">
              <thead>
                <tr>
                  <th>Column in your sheet</th>
                  <th>Example</th>
                  <th>Goes into</th>
                </tr>
              </thead>
              <tbody>
                {headers.map((header, index) => (
                  <tr key={`${header}-${index}`}>
                    <td>
                      <b>{header || `Column ${index + 1}`}</b>
                    </td>
                    <td className="muted">{body.find((row) => row[index])?.[index] ?? '—'}</td>
                    <td>
                      <select
                        aria-label={`Field for column ${header || index + 1}`}
                        value={mapping[index] ?? ''}
                        onChange={(event) =>
                          setMapping((current) =>
                            current.map((key, i) => (i === index ? event.target.value : key)),
                          )
                        }
                      >
                        {targets.map(([key, label]) => (
                          <option key={key} value={key}>
                            {label}
                          </option>
                        ))}
                      </select>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {mapping.includes('stock') && (
            <p className="pos-feedback bad" role="note">
              The stock column replaces each model&rsquo;s current count. Sales since this sheet was
              made would be lost. For deliveries, use Purchases instead.
            </p>
          )}
          {problem && <p className="form-error">{problem}</p>}
          <button
            className="btn btn-primary full"
            disabled={busy || Boolean(problem)}
            onClick={() => void stage()}
          >
            Check {body.length} rows <ArrowRight size={17} />
          </button>
        </>
      )}
      {preview && (
        <>
          <p role="status">
            <b>{preview.rowCount} rows</b> ·{' '}
            {preview.errorCount ? (
              <span className="red">{preview.errorCount} need fixing before import</span>
            ) : (
              <span className="saving">ready to import</span>
            )}
            {preview.rowCount > preview.preview.length &&
              ` · showing the first ${preview.preview.length}`}
          </p>
          <div className="table-wrap cr-import-table">
            <table>
              <thead>
                <tr>
                  <th>Row</th>
                  <th>Model</th>
                  <th>Brand / series</th>
                  <th>Price</th>
                  <th>Stock</th>
                  <th>SKU</th>
                  <th>Action</th>
                  <th>Problems</th>
                </tr>
              </thead>
              <tbody>
                {preview.preview.map((row) => (
                  <tr key={row.rowNumber} className={row.errors.length ? 'cr-row-error' : ''}>
                    <td>{row.rowNumber}</td>
                    <td>{row.name || '—'}</td>
                    <td>
                      {row.brand || '—'}
                      <small>{row.series}</small>
                    </td>
                    <td>
                      {row.pricePaise !== undefined && row.pricePaise !== null
                        ? money(row.pricePaise)
                        : '—'}
                    </td>
                    <td>{row.stock ?? 'unchanged'}</td>
                    <td>{row.sku}</td>
                    <td>
                      {row.action === 'create'
                        ? 'New model'
                        : row.action === 'update'
                          ? 'Update'
                          : 'Fix'}
                    </td>
                    <td>{row.errors.length ? row.errors.join(' ') : '✓'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="cr-editor-actions">
            <button type="button" className="btn" onClick={() => setPreview(null)} disabled={busy}>
              Back to column matching
            </button>
            <button
              className="btn btn-primary"
              disabled={busy || preview.errorCount > 0}
              onClick={() => void commit()}
            >
              Import {preview.rowCount} rows <ArrowRight size={17} />
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}
