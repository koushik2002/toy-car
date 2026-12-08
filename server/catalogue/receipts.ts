import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { requireIdentityRole, type IdentityConfig } from '../identity/routes.js';
import { nextProductCode, nextUnitCodes } from './series-codes.js';

type Line = { quantity: number } & (
  { sku: string } | { name: string; brand: string; series: string; pricePaise: number }
);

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
  app.post<{
    Body: { fileHash: string; supplier: string; invoiceReference: string; items: Line[] };
  }>(
    '/api/admin/supplier-receipts',
    {
      schema: {
        body: line({
          fileHash: { type: 'string', pattern: '^[0-9a-f]{64}$' },
          supplier: text(160),
          invoiceReference: { type: 'string', minLength: 1, maxLength: 120, pattern: '\\S' },
          items: {
            type: 'array',
            minItems: 1,
            maxItems: 50,
            items: {
              oneOf: [
                line({ sku: { type: 'string', pattern: '^[A-Z0-9._-]{3,80}$' }, quantity }),
                line({
                  name: text(200),
                  brand: text(100),
                  series: text(100),
                  pricePaise: { type: 'integer', minimum: 1, maximum: 10000000 },
                  quantity,
                }),
              ],
            },
          },
        }),
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [
        'admin',
        'super_admin',
      ]);
      if (!session) return reply;
      const { fileHash, items } = request.body;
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
          `INSERT INTO catalogue_supplier_receipts(id,file_sha256,received_by,supplier_key,invoice_key)
           VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
          [receiptId, fileHash, actor, supplier.toLowerCase(), invoiceReference.toLowerCase()],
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
          WHERE sku=ANY($1::text[]) ORDER BY id FOR UPDATE`,
          [existingSkus],
        );
        const bySku = new Map(existing.map((row) => [row.sku, row]));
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
          for (let left = item.quantity; left > 0; left -= 100) {
            const codes = await nextUnitCodes(
              client,
              product.brand,
              product.series,
              Math.min(100, left),
            );
            for (const code of codes)
              await client.query(
                'INSERT INTO inventory_units(id,product_id,serial_code) VALUES($1,$2,$3)',
                [randomUUID(), product.id, code],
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
        return reply.code(201).send({ alreadyReceived: false, units: total, productIds });
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
  );
}
