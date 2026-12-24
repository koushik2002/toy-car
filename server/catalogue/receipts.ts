import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { requireIdentityRole, type IdentityConfig } from '../identity/routes.js';
import { nextProductCode, nextUnitCodes } from './series-codes.js';

// Only two things are required: something that identifies the product (an SKU or a new model
// name) and, when stock is received, a quantity. Everything else may simply be missing.
type Line = {
  quantity?: number;
  purchasePricePaise?: number;
  customFields?: Record<string, string>;
  stockType?: 'Regular' | 'Custom';
  stockSource?: 'Vendor' | 'Other' | 'Unknown';
} & (
  | { sku: string }
  | { name: string; brand?: string; series?: string; pricePaise?: number; mrpPaise?: number }
);

const quantity = { type: 'integer', minimum: 1, maximum: 1000 };
const optionalText = (maxLength: number) => ({ type: 'string', maxLength });
const rupees = { type: 'integer', minimum: 0, maximum: 10000000 };
/** Placeholder for a new model's missing brand or series; the model is flagged for review. */
const missing = 'Unknown';
export type PurchaseColumn = {
  id: string;
  label: string;
  type: 'text' | 'number' | 'date';
  visible: boolean;
};
const customFields = {
  type: 'object',
  maxProperties: 30,
  propertyNames: { pattern: '^[A-Za-z0-9_-]{1,80}$' },
  additionalProperties: { type: 'string', maxLength: 500 },
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function purchaseColumns(db: Pick<Pool, 'query'>): Promise<PurchaseColumn[]> {
  const result = await db.query<{ settings: { columns?: PurchaseColumn[] } }>(
    'SELECT settings FROM catalogue_purchase_sheet_settings WHERE singleton=true',
  );
  return result.rows[0]?.settings.columns ?? [];
}

/** Built-in sheet columns. Their order and visibility are saved with the custom ones. */
export const builtinColumns = [
  'date',
  'supplier',
  'invoice',
  'sku',
  'name',
  'brand',
  'series',
  'quantity',
  'cost',
  'sticker',
  'price',
  'costTotal',
  'stockType',
  'stockSource',
];
const isCustom = (id: string) => id.startsWith('custom-');

/** Returns the first key that is not a defined custom purchase column, if any. */
function unknownField(fields: Record<string, string> | undefined, columns: PurchaseColumn[]) {
  const known = new Set(columns.map((column) => column.id).filter(isCustom));
  return Object.keys(fields ?? {}).find((key) => !known.has(key));
}

/** Drops blank values and trims the rest so stored custom fields stay tidy. */
const cleanFields = (fields: Record<string, string> | undefined) =>
  Object.fromEntries(
    Object.entries(fields ?? {})
      .map(([key, value]) => [key, value.trim()])
      .filter(([, value]) => value !== ''),
  );

const lineExtras = {
  quantity,
  purchasePricePaise: { type: 'integer', minimum: 0, maximum: 2147483647 },
  stockType: { enum: ['Regular', 'Custom'] },
  stockSource: { enum: ['Vendor', 'Other', 'Unknown'] },
  customFields,
};
const clean = (value: string | undefined) => value?.trim().replace(/\s+/g, ' ') || '';

type PurchaseFields = {
  name: string;
  purchaseDate: string;
  supplier: string;
  invoiceReference: string;
};
type PaymentMode = 'cash' | 'upi' | 'card' | 'bank' | 'credit';
/** What was paid to the supplier and how; both optional, null clears them. */
type PaymentFields = { paidPaise?: number | null; paymentMode?: PaymentMode | null };
type PurchaseEdit = Partial<PurchaseFields> &
  PaymentFields & { previous?: Partial<PurchaseFields> & PaymentFields };
type LinePrices = {
  purchasePricePaise?: number | null;
  stickerPricePaise?: number | null;
  sellingPricePaise?: number | null;
};
type LineEdit = LinePrices & {
  customFields?: Record<string, string>;
  previous?: LinePrices & { customFields?: Record<string, string> };
};
const priceColumns = {
  purchasePricePaise: 'purchase_price_paise',
  stickerPricePaise: 'sticker_price_paise',
  sellingPricePaise: 'selling_price_paise',
} as const;

/** A refusal raised inside an edit transaction; the route rolls back and replies with it. */
class EditError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
const staleMessage = (what: string) =>
  `${what} was changed by someone else after you opened it. Reload the history and try again.`;

const blankableDate = { type: 'string', anyOf: [{ maxLength: 0 }, { format: 'date' }] };
// Null is listed first so Fastify does not coerce a null into 0 or ''.
const paymentFields = {
  paidPaise: { anyOf: [{ type: 'null' }, { type: 'integer', minimum: 0, maximum: 2147483647 }] },
  paymentMode: { anyOf: [{ type: 'null' }, { enum: ['cash', 'upi', 'card', 'bank', 'credit'] }] },
};
const purchaseFields = {
  name: optionalText(160),
  purchaseDate: blankableDate,
  supplier: optionalText(160),
  invoiceReference: optionalText(120),
  ...paymentFields,
};
const purchaseEditSchema = {
  type: 'object',
  additionalProperties: false,
  minProperties: 1,
  properties: {
    ...purchaseFields,
    previous: { type: 'object', additionalProperties: false, properties: purchaseFields },
  },
};
const price = { type: ['integer', 'null'], minimum: 0, maximum: 2147483647 };
const linePrices = {
  purchasePricePaise: price,
  stickerPricePaise: price,
  sellingPricePaise: price,
};
const lineEditSchema = {
  type: 'object',
  additionalProperties: false,
  minProperties: 1,
  properties: {
    ...linePrices,
    customFields,
    previous: {
      type: 'object',
      additionalProperties: false,
      properties: { ...linePrices, customFields },
    },
  },
};
const withId = (schema: { properties: Record<string, unknown> }) => ({
  ...schema,
  required: ['id'],
  properties: { id: { type: 'string', format: 'uuid' }, ...schema.properties },
});

export async function registerSupplierReceipts(
  app: FastifyInstance,
  pool: Pool,
  auth: IdentityConfig,
) {
  app.get<{ Params: { id: string } }>(
    '/api/admin/supplier-receipts/:id/labels',
    async (request, reply) => {
      if (!(await requireIdentityRole(pool, request, reply, auth, ['admin', 'super_admin'])))
        return reply;
      const { id } = request.params;
      if (!uuid.test(id))
        return reply.code(400).send({ error: { message: 'Invalid purchase reference.' } });
      const result = await pool.query(
        `SELECT u.id,u.serial_code AS "serialCode",p.id AS "productId",p.name
       FROM inventory_units u JOIN catalogue_supplier_receipt_items i ON i.id=u.receipt_item_id
       JOIN catalogue_products p ON p.id=u.product_id
       WHERE i.receipt_id=$1 AND u.state='available' ORDER BY p.name,u.serial_code`,
        [id],
      );
      return { units: result.rows };
    },
  );
  app.get('/api/admin/purchase-columns', async (request, reply) => {
    if (!(await requireIdentityRole(pool, request, reply, auth, ['admin', 'super_admin'])))
      return reply;
    return reply.header('Cache-Control', 'no-store').send({ columns: await purchaseColumns(pool) });
  });
  app.put<{ Body: { columns: PurchaseColumn[] } }>(
    '/api/admin/purchase-columns',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['columns'],
          properties: {
            columns: {
              type: 'array',
              maxItems: 30 + builtinColumns.length,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['id', 'label', 'type', 'visible'],
                properties: {
                  id: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,80}$' },
                  label: { type: 'string', minLength: 1, maxLength: 60, pattern: '\\S' },
                  type: { enum: ['text', 'number', 'date'] },
                  visible: { type: 'boolean' },
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [
        'admin',
        'super_admin',
      ]);
      if (!session) return reply;
      const columns = request.body.columns.map((column) => ({
        ...column,
        label: column.label.trim().replace(/\s+/g, ' '),
      }));
      if (new Set(columns.map((column) => column.id)).size !== columns.length)
        return reply.code(400).send({ error: { message: 'Column IDs must be unique.' } });
      if (columns.some((column) => !isCustom(column.id) && !builtinColumns.includes(column.id)))
        return reply
          .code(400)
          .send({ error: { message: 'Custom column IDs start with custom-.' } });
      if (columns.filter((column) => isCustom(column.id)).length > 30)
        return reply.code(400).send({ error: { message: 'Add up to 30 custom columns.' } });
      if (new Set(columns.map((column) => column.label.toLowerCase())).size !== columns.length)
        return reply.code(400).send({ error: { message: 'Give each column a different name.' } });
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const before = await purchaseColumns(client);
        const removed = before
          .map((column) => column.id)
          .filter((id) => isCustom(id) && !columns.some((column) => column.id === id));
        await client.query(
          'UPDATE catalogue_purchase_sheet_settings SET settings=$1 WHERE singleton=true',
          [JSON.stringify({ columns })],
        );
        // Deleting a column deletes its values, so a later column with the same ID starts empty.
        if (removed.length)
          await client.query(
            `UPDATE catalogue_supplier_receipt_items SET custom_fields=custom_fields - $1::text[]
             WHERE custom_fields ?| $1::text[]`,
            [removed],
          );
        await client.query(
          `INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,metadata)
           VALUES($1,$2,'catalogue.purchase_columns_saved',$2,$3,$4)`,
          [randomUUID(), session.user.id, request.id, JSON.stringify({ columns, removed })],
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
      return { columns };
    },
  );
  const editRoute = <Body>(
    method: 'PATCH',
    url: string,
    body: Record<string, unknown>,
    roles: ('admin' | 'super_admin')[],
    run: (
      client: PoolClient,
      body: Body,
      params: Record<string, string>,
      audit: (action: string, entity: string, metadata: unknown) => Promise<void>,
    ) => Promise<unknown>,
  ) =>
    app.route<{ Body: Body; Params: Record<string, string> }>({
      method,
      url,
      schema: { body },
      handler: async (request, reply) => {
        const session = await requireIdentityRole(pool, request, reply, auth, roles);
        if (!session) return reply;
        if (request.params.id !== undefined && !uuid.test(request.params.id))
          return reply.code(400).send({ error: { message: 'Invalid purchase reference.' } });
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const result = await run(
            client,
            request.body as Body,
            request.params,
            (action, entity, data) =>
              client
                .query(
                  `INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,metadata)
                 VALUES($1,$2,$3,$4,$5,$6)`,
                  [randomUUID(), session.user.id, action, entity, request.id, JSON.stringify(data)],
                )
                .then(() => undefined),
          );
          await client.query('COMMIT');
          return result;
        } catch (error) {
          await client.query('ROLLBACK');
          if (error instanceof EditError)
            return reply.code(error.status).send({ error: { message: error.message } });
          if ((error as { code?: string }).code === '23505')
            return reply.code(409).send({
              error: { message: 'Another purchase already has this vendor and invoice number.' },
            });
          throw error;
        } finally {
          client.release();
        }
      },
    });

  /** Applies one purchase's header edits after checking nobody changed them meanwhile. */
  async function editPurchase(client: PoolClient, id: string, edit: PurchaseEdit) {
    const {
      rows: [current],
    } = await client.query<
      Record<keyof PurchaseFields, string> & {
        paidPaise: number | null;
        paymentMode: PaymentMode | null;
      }
    >(
      `SELECT COALESCE(name,'') AS name,COALESCE(purchase_date,received_at::date)::text AS "purchaseDate",
         COALESCE(supplier_name,supplier_key,'') AS supplier,
         COALESCE(invoice_reference,invoice_key,'') AS "invoiceReference",
         paid_paise AS "paidPaise",payment_mode AS "paymentMode"
       FROM catalogue_supplier_receipts WHERE id=$1 FOR UPDATE`,
      [id],
    );
    if (!current) throw new EditError(404, 'That purchase was not found.');
    for (const [key, before] of Object.entries(edit.previous ?? {}))
      if (
        key === 'paidPaise' || key === 'paymentMode'
          ? current[key] !== before
          : current[key as keyof PurchaseFields] !== clean(before as string)
      )
        throw new EditError(409, staleMessage(current.name || 'a purchase'));
    const sets: string[] = [];
    const values: unknown[] = [id];
    const set = (column: string, value: unknown) => {
      values.push(value);
      sets.push(`${column}=$${values.length}`);
    };
    if (edit.name !== undefined) set('name', clean(edit.name).slice(0, 160) || null);
    if (edit.purchaseDate !== undefined) set('purchase_date', edit.purchaseDate || null);
    if (edit.supplier !== undefined) {
      set('supplier_name', clean(edit.supplier) || null);
      set('supplier_key', clean(edit.supplier).toLowerCase() || null);
    }
    if (edit.invoiceReference !== undefined) {
      set('invoice_reference', clean(edit.invoiceReference) || null);
      set('invoice_key', clean(edit.invoiceReference).toLowerCase() || null);
    }
    if (edit.paidPaise !== undefined) set('paid_paise', edit.paidPaise);
    if (edit.paymentMode !== undefined) set('payment_mode', edit.paymentMode);
    if (sets.length)
      await client.query(
        `UPDATE catalogue_supplier_receipts SET ${sets.join(',')} WHERE id=$1`,
        values,
      );
    const {
      rows: [after],
    } = await client.query(
      `SELECT id,name,COALESCE(purchase_date,received_at::date)::text AS purchase_date,
         supplier_name AS supplier,invoice_reference,paid_paise,payment_mode
       FROM catalogue_supplier_receipts WHERE id=$1`,
      [id],
    );
    return after;
  }

  /** Applies one line's edits; a corrected cost also reaches its unsold pieces. */
  async function editLine(
    client: PoolClient,
    id: string,
    edit: LineEdit,
    columns: PurchaseColumn[],
  ) {
    const unknown =
      unknownField(edit.customFields, columns) ??
      unknownField(edit.previous?.customFields, columns);
    if (unknown) throw new EditError(400, `Column ${unknown} is not a purchase column.`);
    const {
      rows: [current],
    } = await client.query<{
      name: string;
      purchase_price_paise: number | null;
      sticker_price_paise: number | null;
      selling_price_paise: number | null;
      custom_fields: Record<string, string>;
      record_only: boolean;
    }>(
      `SELECT i.name,i.purchase_price_paise,i.sticker_price_paise,i.selling_price_paise,i.custom_fields,r.record_only
       FROM catalogue_supplier_receipt_items i JOIN catalogue_supplier_receipts r ON r.id=i.receipt_id
       WHERE i.id=$1 FOR UPDATE OF i`,
      [id],
    );
    if (!current) throw new EditError(404, 'That purchase line was not found.');
    const previous = edit.previous ?? {};
    const stale =
      (['purchasePricePaise', 'stickerPricePaise', 'sellingPricePaise'] as const).some(
        (key) => previous[key] !== undefined && previous[key] !== current[priceColumns[key]],
      ) ||
      Object.entries(previous.customFields ?? {}).some(
        ([key, value]) => (current.custom_fields[key] ?? '') !== value.trim(),
      );
    if (stale) throw new EditError(409, staleMessage(current.name));
    const sets: string[] = [];
    const values: unknown[] = [id];
    for (const key of ['purchasePricePaise', 'stickerPricePaise', 'sellingPricePaise'] as const)
      if (edit[key] !== undefined) {
        values.push(edit[key]);
        sets.push(`${priceColumns[key]}=$${values.length}`);
      }
    if (edit.customFields) {
      const set = cleanFields(edit.customFields);
      values.push(
        JSON.stringify(set),
        Object.keys(edit.customFields).filter((k) => !(k in set)),
      );
      // Merge: a blank value clears that one field and leaves the line's other fields alone.
      sets.push(
        `custom_fields=(custom_fields - $${values.length}::text[]) || $${values.length - 1}::jsonb`,
      );
    }
    let unitsUpdated = 0;
    if (sets.length)
      await client.query(
        `UPDATE catalogue_supplier_receipt_items SET ${sets.join(',')} WHERE id=$1`,
        values,
      );
    // Sold pieces keep the cost captured on their bill; opened packs split their cost among the
    // loose cars, so only pieces still in stock follow the corrected purchase cost.
    if (edit.purchasePricePaise !== undefined && !current.record_only)
      unitsUpdated =
        (
          await client.query(
            `UPDATE inventory_units SET purchase_price_paise=$2
             WHERE receipt_item_id=$1 AND state IN ('available','reserved','quarantine','frozen','missing')`,
            [id, edit.purchasePricePaise],
          )
        ).rowCount ?? 0;
    const {
      rows: [after],
    } = await client.query(
      `SELECT id,purchase_price_paise,sticker_price_paise,selling_price_paise,custom_fields
       FROM catalogue_supplier_receipt_items WHERE id=$1`,
      [id],
    );
    return { ...after, customFields: after.custom_fields, unitsUpdated };
  }

  editRoute<LineEdit>(
    'PATCH',
    '/api/admin/supplier-receipts/items/:id',
    lineEditSchema,
    ['admin', 'super_admin'],
    async (client, body, params, audit) => {
      const line = await editLine(client, params.id, body, await purchaseColumns(client));
      await audit('catalogue.purchase_line_updated', params.id, body);
      return line;
    },
  );
  editRoute<PurchaseEdit>(
    'PATCH',
    '/api/admin/supplier-receipts/:id',
    purchaseEditSchema,
    ['admin', 'super_admin'],
    async (client, body, params, audit) => {
      const purchase = await editPurchase(client, params.id, body);
      await audit(
        body.name !== undefined && Object.keys(body).length === 1
          ? 'catalogue.purchase_renamed'
          : 'catalogue.purchase_updated',
        params.id,
        body,
      );
      return purchase;
    },
  );
  // The history's Edit mode saves every changed purchase and line together, or none of them.
  editRoute<{
    purchases?: (PurchaseEdit & { id: string })[];
    lines?: (LineEdit & { id: string })[];
  }>(
    'PATCH',
    '/api/admin/supplier-receipts',
    {
      type: 'object',
      additionalProperties: false,
      minProperties: 1,
      properties: {
        purchases: {
          type: 'array',
          maxItems: 200,
          items: withId(purchaseEditSchema),
        },
        lines: { type: 'array', maxItems: 500, items: withId(lineEditSchema) },
      },
    },
    ['super_admin'],
    async (client, body, _params, audit) => {
      const columns = await purchaseColumns(client);
      const purchases = [];
      const lines = [];
      for (const { id, ...edit } of body.purchases ?? []) {
        if (!uuid.test(id)) throw new EditError(400, 'Invalid purchase reference.');
        purchases.push(await editPurchase(client, id, edit));
        await audit('catalogue.purchase_updated', id, edit);
      }
      for (const { id, ...edit } of body.lines ?? []) {
        if (!uuid.test(id)) throw new EditError(400, 'Invalid purchase line reference.');
        lines.push(await editLine(client, id, edit, columns));
        await audit('catalogue.purchase_line_updated', id, edit);
      }
      return { purchases, lines };
    },
  );
  app.get('/api/admin/supplier-receipts', async (request, reply) => {
    if (!(await requireIdentityRole(pool, request, reply, auth, ['admin', 'super_admin'])))
      return reply;
    const result =
      await pool.query(`SELECT r.id,COALESCE(r.supplier_name,r.supplier_key) AS supplier,
       COALESCE(r.invoice_reference,r.invoice_key) AS invoice_reference,
       COALESCE(r.purchase_date,r.received_at::date)::text AS purchase_date,r.record_only,r.name,
       r.paid_paise,r.payment_mode,
       COALESCE((SELECT json_agg(i ORDER BY i.id) FROM catalogue_supplier_receipt_items i WHERE i.receipt_id=r.id),'[]'::json) AS items
       FROM catalogue_supplier_receipts r ORDER BY COALESCE(r.purchase_date,r.received_at::date) DESC,r.received_at DESC LIMIT 500`);
    return reply.header('Cache-Control', 'no-store').send({ items: result.rows });
  });
  app.post<{
    Body: {
      fileHash?: string;
      name?: string;
      supplier?: string;
      invoiceReference?: string;
      items: Line[];
      purchaseDate?: string;
      recordOnly?: boolean;
    } & PaymentFields;
  }>(
    '/api/admin/supplier-receipts',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['items'],
          properties: {
            fileHash: { type: 'string', pattern: '^[0-9a-f]{64}$' },
            purchaseDate: { type: 'string', format: 'date' },
            recordOnly: { type: 'boolean' },
            name: optionalText(160),
            supplier: optionalText(160),
            invoiceReference: optionalText(120),
            ...paymentFields,
            items: {
              type: 'array',
              minItems: 1,
              maxItems: 50,
              items: {
                oneOf: [
                  {
                    type: 'object',
                    additionalProperties: false,
                    required: ['sku'],
                    properties: {
                      sku: { type: 'string', pattern: '^[A-Z0-9._-]{3,80}$' },
                      ...lineExtras,
                    },
                  },
                  {
                    type: 'object',
                    additionalProperties: false,
                    required: ['name'],
                    properties: {
                      name: { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' },
                      brand: optionalText(100),
                      series: optionalText(100),
                      pricePaise: rupees,
                      mrpPaise: rupees,
                      ...lineExtras,
                    },
                  },
                ],
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [
        'admin',
        'super_admin',
      ]);
      if (!session) return reply;
      const { items } = request.body;
      const recordOnly = request.body.recordOnly ?? false;
      const supplier = clean(request.body.supplier);
      const invoiceReference = clean(request.body.invoiceReference);
      const name = clean(request.body.name);
      // Duplicate protection needs an invoice number (or the PDF itself); without one each save
      // is a separate purchase.
      const fileHash =
        request.body.fileHash ??
        createHash('sha256')
          .update(
            invoiceReference
              ? JSON.stringify([supplier.toLowerCase(), invoiceReference.toLowerCase()])
              : `unreferenced:${randomUUID()}`,
          )
          .digest('hex');
      const actor = session.user.id;
      if (!recordOnly && items.some((item) => item.quantity === undefined))
        return reply.code(400).send({
          error: { message: 'Enter a quantity for each line that receives stock.' },
        });
      for (const item of items)
        if (!('sku' in item) && (item.mrpPaise ?? 0) > 0 && item.mrpPaise! < (item.pricePaise ?? 0))
          return reply
            .code(400)
            .send({ error: { message: 'Sticker price cannot be less than the selling price.' } });
      const total = items.reduce((sum, item) => sum + (item.quantity ?? 0), 0);
      if (total > 1000)
        return reply.code(400).send({ error: { message: 'Receive up to 1,000 cars per PDF.' } });
      if (items.some((item) => item.customFields)) {
        const columns = await purchaseColumns(pool);
        const unknown = items.map((item) => unknownField(item.customFields, columns)).find(Boolean);
        if (unknown)
          return reply
            .code(400)
            .send({ error: { message: `Column ${unknown} is not a purchase column.` } });
      }
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const receiptId = randomUUID();
        const receipt = await client.query(
          `INSERT INTO catalogue_supplier_receipts(id,file_sha256,received_by,supplier_key,invoice_key,supplier_name,invoice_reference,purchase_date,record_only,name,paid_paise,payment_mode)
           VALUES($1,$2,$3,$4,$5,$6,$7,COALESCE($8::date,CURRENT_DATE),$9,$10,$11,$12) ON CONFLICT DO NOTHING`,
          [
            receiptId,
            fileHash,
            actor,
            supplier.toLowerCase() || null,
            invoiceReference.toLowerCase() || null,
            supplier || null,
            invoiceReference || null,
            request.body.purchaseDate ?? null,
            recordOnly,
            name.slice(0, 160) || null,
            request.body.paidPaise ?? null,
            request.body.paymentMode ?? null,
          ],
        );
        if (!receipt.rowCount) {
          await client.query('COMMIT');
          return { alreadyReceived: true };
        }
        const existingSkus = items.flatMap((item) => ('sku' in item ? [item.sku] : []));
        const { rows: existing } = await client.query<{
          id: string;
          sku: string;
          brand: string;
          series: string;
          serial_tracking: boolean;
        }>(
          `SELECT id,sku,brand,series,serial_tracking FROM catalogue_products
          WHERE upper(sku)=ANY($1::text[]) OR id IN(SELECT product_id FROM catalogue_product_sku_aliases WHERE sku=ANY($1::text[])) ORDER BY id FOR UPDATE`,
          [existingSkus],
        );
        const bySku = new Map(existing.map((row) => [row.sku.toUpperCase(), row]));
        const aliases = await client.query<{ sku: string; product_id: string }>(
          'SELECT sku,product_id FROM catalogue_product_sku_aliases WHERE sku=ANY($1::text[])',
          [existingSkus],
        );
        for (const alias of aliases.rows) {
          const model = existing.find((row) => row.id === alias.product_id);
          if (model) bySku.set(alias.sku, model);
        }
        // Recording history needs no barcodes, so serial tracking matters only when receiving.
        const invalidSku = existingSkus.find(
          (sku) => !bySku.has(sku) || (!recordOnly && !bySku.get(sku)!.serial_tracking),
        );
        if (invalidSku) {
          await client.query('ROLLBACK');
          return reply.code(409).send({
            error: {
              message: bySku.has(invalidSku)
                ? `Enable unique serial tracking for ${invalidSku} before receiving it.`
                : `SKU ${invalidSku} was not found. Check the code, or leave the SKU blank and enter a model name.`,
            },
          });
        }
        const productIds: string[] = [];
        for (const [index, item] of items.entries()) {
          const product =
            'sku' in item
              ? bySku.get(item.sku)!
              : {
                  id: randomUUID(),
                  brand: clean(item.brand) || missing,
                  series: clean(item.series) || missing,
                };
          if (!('sku' in item)) {
            const sku = await nextProductCode(client, product.brand, product.series);
            const price = item.pricePaise ?? 0;
            // A new model stays an unpublished draft; flag it when details were left out.
            const incomplete = !clean(item.brand) || !clean(item.series) || !item.pricePaise;
            await client.query(
              `INSERT INTO catalogue_products(id,sku,name,brand,series,price_paise,mrp_paise,serial_tracking,requires_review)
             VALUES($1,$2,$3,$4,$5,$6,$7,true,$8)`,
              [
                product.id,
                sku,
                clean(item.name),
                product.brand,
                product.series,
                price,
                item.mrpPaise ?? 0,
                incomplete,
              ],
            );
          }
          const receiptItemId = randomUUID();
          await client.query(
            `INSERT INTO catalogue_supplier_receipt_items(id,receipt_id,product_id,sku,name,quantity,purchase_price_paise,sticker_price_paise,selling_price_paise,custom_fields)
             SELECT $1,$2,id,sku,name,$3,$4,mrp_paise,price_paise,$6 FROM catalogue_products WHERE id=$5`,
            [
              receiptItemId,
              receiptId,
              item.quantity ?? null,
              item.purchasePricePaise ?? null,
              product.id,
              JSON.stringify(cleanFields(item.customFields)),
            ],
          );
          if (!recordOnly && item.purchasePricePaise !== undefined)
            await client.query(
              'UPDATE catalogue_products SET purchase_price_paise=$2 WHERE id=$1',
              [product.id, item.purchasePricePaise],
            );
          if (recordOnly || item.quantity === undefined) {
            productIds.push(product.id);
            continue;
          }
          for (let left = item.quantity; left > 0; left -= 100) {
            const codes = await nextUnitCodes(
              client,
              product.brand,
              product.series,
              Math.min(100, left),
            );
            for (const code of codes)
              await client.query(
                'INSERT INTO inventory_units(id,product_id,serial_code,receipt_item_id,purchase_price_paise,stock_type,stock_source) VALUES($1,$2,$3,$4,$5,$6,$7)',
                [
                  randomUUID(),
                  product.id,
                  code,
                  receiptItemId,
                  item.purchasePricePaise ?? null,
                  item.stockType ?? 'Regular',
                  item.stockSource ?? 'Vendor',
                ],
              );
          }
          const {
            rows: [updated],
          } = await client.query<{ available: number }>(
            'UPDATE catalogue_products SET available=available+$2,updated_at=now() WHERE id=$1 RETURNING available',
            [product.id, item.quantity],
          );
          await client.query(
            `INSERT INTO inventory_movements(id,product_id,delta,after_available,reason,source_key,actor_id)
           VALUES($1,$2,$3,$4,'Received on supplier invoice',$5,$6)`,
            [
              randomUUID(),
              product.id,
              item.quantity,
              updated.available,
              `supplier:${receiptId}:${index}`,
              actor,
            ],
          );
          productIds.push(product.id);
        }
        await client.query(
          `INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,metadata)
         VALUES($1,$2,'catalogue.supplier_stock_received',$3,$4,$5)`,
          [
            randomUUID(),
            actor,
            receiptId,
            request.id,
            JSON.stringify({ productIds, units: total, supplier, invoiceReference }),
          ],
        );
        await client.query('COMMIT');
        return reply.code(201).send({
          alreadyReceived: false,
          receiptId,
          units: recordOnly ? 0 : total,
          productIds,
          recordOnly,
        });
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
  );
}
