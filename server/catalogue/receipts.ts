import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { requireIdentityRole, type IdentityConfig } from '../identity/routes.js';
import { nextProductCode, nextUnitCodes } from './series-codes.js';

type Line = {
  quantity: number;
  purchasePricePaise?: number;
  stockType?: 'Regular' | 'Custom';
  stockSource?: 'Vendor' | 'Other' | 'Unknown';
} & ({ sku: string } | { name: string; brand: string; series: string; pricePaise: number });

const quantity = { type: 'integer', minimum: 1, maximum: 1000 };
const text = (maxLength: number) => ({ type: 'string', minLength: 2, maxLength, pattern: '\\S' });
const line = (properties: Record<string, unknown>) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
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
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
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
  app.get('/api/admin/supplier-receipts', async (request, reply) => {
    if (!(await requireIdentityRole(pool, request, reply, auth, ['admin', 'super_admin'])))
      return reply;
    const result =
      await pool.query(`SELECT r.id,COALESCE(r.supplier_name,r.supplier_key) AS supplier,
       COALESCE(r.invoice_reference,r.invoice_key) AS invoice_reference,
       COALESCE(r.purchase_date,r.received_at::date)::text AS purchase_date,r.record_only,
       COALESCE((SELECT json_agg(i ORDER BY i.id) FROM catalogue_supplier_receipt_items i WHERE i.receipt_id=r.id),'[]'::json) AS items
       FROM catalogue_supplier_receipts r ORDER BY COALESCE(r.purchase_date,r.received_at::date) DESC,r.received_at DESC LIMIT 500`);
    return reply.header('Cache-Control', 'no-store').send({ items: result.rows });
  });
  app.post<{
    Body: {
      fileHash?: string;
      supplier: string;
      invoiceReference: string;
      items: Line[];
      purchaseDate?: string;
      recordOnly?: boolean;
    };
  }>(
    '/api/admin/supplier-receipts',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['supplier', 'invoiceReference', 'items'],
          properties: {
            fileHash: { type: 'string', pattern: '^[0-9a-f]{64}$' },
            purchaseDate: { type: 'string', format: 'date' },
            recordOnly: { type: 'boolean' },
            supplier: text(160),
            invoiceReference: { type: 'string', minLength: 1, maxLength: 120, pattern: '\\S' },
            items: {
              type: 'array',
              minItems: 1,
              maxItems: 50,
              items: {
                oneOf: [
                  {
                    ...line({ sku: { type: 'string', pattern: '^[A-Z0-9._-]{3,80}$' }, quantity }),
                    properties: {
                      sku: { type: 'string', pattern: '^[A-Z0-9._-]{3,80}$' },
                      quantity,
                      purchasePricePaise: { type: 'integer', minimum: 0, maximum: 2147483647 },
                      stockType: { enum: ['Regular', 'Custom'] },
                      stockSource: { enum: ['Vendor', 'Other', 'Unknown'] },
                    },
                  },
                  {
                    ...line({
                      name: text(200),
                      brand: text(100),
                      series: text(100),
                      pricePaise: { type: 'integer', minimum: 1, maximum: 10000000 },
                      quantity,
                    }),
                    properties: {
                      name: text(200),
                      brand: text(100),
                      series: text(100),
                      pricePaise: { type: 'integer', minimum: 1, maximum: 10000000 },
                      quantity,
                      purchasePricePaise: { type: 'integer', minimum: 0, maximum: 2147483647 },
                      stockType: { enum: ['Regular', 'Custom'] },
                      stockSource: { enum: ['Vendor', 'Other', 'Unknown'] },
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
      const fileHash =
        request.body.fileHash ??
        createHash('sha256')
          .update(
            JSON.stringify([
              request.body.supplier.trim().toLowerCase(),
              request.body.invoiceReference.trim().toLowerCase(),
            ]),
          )
          .digest('hex');
      const supplier = request.body.supplier.trim().replace(/\s+/g, ' ');
      const invoiceReference = request.body.invoiceReference.trim().replace(/\s+/g, ' ');
      const actor = session.user.id;
      const total = items.reduce((sum, item) => sum + item.quantity, 0);
      if (total > 1000)
        return reply.code(400).send({ error: { message: 'Receive up to 1,000 cars per PDF.' } });
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const receiptId = randomUUID();
        const receipt = await client.query(
          `INSERT INTO catalogue_supplier_receipts(id,file_sha256,received_by,supplier_key,invoice_key,supplier_name,invoice_reference,purchase_date,record_only)
           VALUES($1,$2,$3,$4,$5,$6,$7,COALESCE($8::date,CURRENT_DATE),$9) ON CONFLICT DO NOTHING`,
          [
            receiptId,
            fileHash,
            actor,
            supplier.toLowerCase(),
            invoiceReference.toLowerCase(),
            supplier,
            invoiceReference,
            request.body.purchaseDate ?? null,
            request.body.recordOnly ?? false,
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
        const invalidSku = existingSkus.find((sku) => !bySku.get(sku)?.serial_tracking);
        if (invalidSku) {
          await client.query('ROLLBACK');
          return reply.code(409).send({
            error: {
              message: bySku.has(invalidSku)
                ? `Enable unique serial tracking for ${invalidSku} before receiving it.`
                : `SKU ${invalidSku} was not found. Check the code or choose New model.`,
            },
          });
        }
        for (const item of items) {
          if (
            !('sku' in item) &&
            [item.name, item.brand, item.series].some((field) => field.trim().length < 2)
          ) {
            await client.query('ROLLBACK');
            return reply.code(400).send({
              error: { message: 'Enter a model name, brand and series for each new model.' },
            });
          }
        }
        const productIds: string[] = [];
        for (const [index, item] of items.entries()) {
          const product =
            'sku' in item
              ? bySku.get(item.sku)!
              : {
                  id: randomUUID(),
                  brand: item.brand.trim(),
                  series: item.series.trim(),
                };
          if (!('sku' in item)) {
            const sku = await nextProductCode(client, product.brand, product.series);
            await client.query(
              `INSERT INTO catalogue_products(id,sku,name,brand,series,price_paise,mrp_paise,serial_tracking)
             VALUES($1,$2,$3,$4,$5,$6,$6,true)`,
              [product.id, sku, item.name.trim(), product.brand, product.series, item.pricePaise],
            );
          }
          const receiptItemId = randomUUID();
          await client.query(
            `INSERT INTO catalogue_supplier_receipt_items(id,receipt_id,product_id,sku,name,quantity,purchase_price_paise,sticker_price_paise,selling_price_paise)
             SELECT $1,$2,id,sku,name,$3,$4,mrp_paise,price_paise FROM catalogue_products WHERE id=$5`,
            [receiptItemId, receiptId, item.quantity, item.purchasePricePaise ?? null, product.id],
          );
          if (!request.body.recordOnly && item.purchasePricePaise !== undefined)
            await client.query(
              'UPDATE catalogue_products SET purchase_price_paise=$2 WHERE id=$1',
              [product.id, item.purchasePricePaise],
            );
          if (request.body.recordOnly) {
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
          units: request.body.recordOnly ? 0 : total,
          productIds,
          recordOnly: request.body.recordOnly ?? false,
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
