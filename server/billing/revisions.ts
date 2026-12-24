import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { requireIdentityRole, type IdentityConfig } from '../identity/routes.js';
import { isEventCashier, lockOpenEvent } from './events.js';
import { SUPER_ONLY_DATE_MESSAGE, todayIstSql } from './access.js';

type Payment = { cash: number; upi: number; card: number };
type Edit = {
  revisionId: string;
  expectedRevision: number;
  customerName: string;
  customerPhone: string;
  serialCodes: string[];
  paymentMethod: 'cash' | 'upi' | 'card' | 'split';
  paymentBreakdown?: Payment;
  discountPaise: number;
  expectedTotalPaise: number;
  settledDeltaPaise: number;
  reason: string;
};
function conflict(message: string): never {
  throw Object.assign(new Error(message), { statusCode: 409 });
}
const amount = { type: 'integer', minimum: 0, maximum: 2147483647 };
export async function registerInvoiceRevisions(
  app: FastifyInstance,
  pool: Pool,
  auth: IdentityConfig,
) {
  app.post<{ Params: { id: string }; Body: Edit }>(
    '/api/billing/invoices/:id/revisions',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', format: 'uuid' } },
        },
        body: {
          type: 'object',
          additionalProperties: false,
          required: [
            'revisionId',
            'expectedRevision',
            'customerName',
            'customerPhone',
            'serialCodes',
            'paymentMethod',
            'discountPaise',
            'expectedTotalPaise',
            'settledDeltaPaise',
            'reason',
          ],
          properties: {
            revisionId: { type: 'string', format: 'uuid' },
            expectedRevision: amount,
            customerName: { type: 'string', minLength: 2, maxLength: 200 },
            customerPhone: { type: 'string', maxLength: 30 },
            serialCodes: {
              type: 'array',
              minItems: 1,
              maxItems: 100,
              uniqueItems: true,
              items: { type: 'string', minLength: 1, maxLength: 80 },
            },
            paymentMethod: { enum: ['cash', 'upi', 'card', 'split'] },
            paymentBreakdown: {
              type: 'object',
              additionalProperties: false,
              required: ['cash', 'upi', 'card'],
              properties: { cash: amount, upi: amount, card: amount },
            },
            discountPaise: amount,
            expectedTotalPaise: amount,
            settledDeltaPaise: { type: 'integer', minimum: -2147483647, maximum: 2147483647 },
            reason: { type: 'string', minLength: 2, maxLength: 500, pattern: '\\S' },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(pool, request, reply, auth, [
        'seller',
        'admin',
        'super_admin',
      ]);
      if (!session) return reply;
      const b = request.body,
        id = request.params.id,
        role = session.user.role;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const {
          rows: [lookup],
        } = await client.query<{ event_id: string | null }>(
          'SELECT event_id FROM billing_invoices WHERE id=$1',
          [id],
        );
        if (!lookup?.event_id) conflict('Only event bills are editable here.');
        const event =
          role === 'super_admin'
            ? (
                await client.query<{
                  id: string;
                  closed_at: Date | null;
                  cash_float_paise: number;
                  closing: {
                    cashCounted: number;
                    upiCounted: number;
                    cardCounted?: number;
                    cashSales: number;
                    upiSales: number;
                    cardSales?: number;
                    cashDifference: number;
                    upiDifference: number;
                    cardDifference?: number;
                    countedStock: Record<string, number>;
                    returnedSerials?: Record<string, string[]>;
                    note: string;
                  } | null;
                }>('SELECT * FROM billing_events WHERE id=$1 FOR UPDATE', [lookup.event_id])
              ).rows[0]
            : await lockOpenEvent(client, lookup.event_id);
        if (!event) conflict('Event not found.');
        const closed = Boolean(event.closed_at);
        // The original drawer count remains the actual observation at closure.
        const closing = closed
          ? (JSON.parse(JSON.stringify(event.closing)) as {
              cashCounted: number;
              upiCounted: number;
              cardCounted?: number;
              cashSales: number;
              upiSales: number;
              cardSales?: number;
              cashDifference: number;
              upiDifference: number;
              cardDifference?: number;
              countedStock: Record<string, number>;
              returnedSerials?: Record<string, string[]>;
              note: string;
            })
          : null;
        const {
          rows: [bill],
        } = await client.query<{
          event_id: string;
          created_by: string;
          revision: number;
          invoice_number: string;
          created_at: Date;
          discount_paise: number;
          payment_method: string;
          payment_breakdown: Payment | null;
          total_paise: number;
          shipping_paise: number;
          settings_snapshot: { defaultTaxBps: number };
          same_day: boolean;
          bill_date_text: string;
        }>(
          `SELECT *, to_char(bill_date,'YYYY-MM-DD') AS bill_date_text, bill_date=${todayIstSql} AS same_day FROM billing_invoices WHERE id=$1 FOR UPDATE`,
          [id],
        );
        // A seller may correct any bill of an event they are assigned to (today's only, below).
        if (role === 'seller' && !(await isEventCashier(client, event.id, session.user.id)))
          conflict('You can edit bills only for events you are assigned to.');
        // Admins and sellers may touch only a bill dated today (India), on a event held today.
        if (
          role !== 'super_admin' &&
          (!bill.same_day ||
            !(
              await client.query(
                `SELECT 1 FROM billing_events WHERE id=$1 AND event_date=${todayIstSql}`,
                [event.id],
              )
            ).rowCount)
        )
          throw Object.assign(new Error(SUPER_ONLY_DATE_MESSAGE), {
            httpStatus: 403,
            publicCode: 'INVOICE_DATE_LOCKED',
          });
        const repeated = await client.query(
          'SELECT 1 FROM billing_invoice_revisions WHERE id=$1 AND invoice_id=$2',
          [b.revisionId, id],
        );
        if (repeated.rowCount) {
          await client.query('COMMIT');
          return { saved: true };
        }
        if (b.expectedRevision !== bill.revision)
          conflict('This bill has changed. Reopen and review it.');
        const {
          rows: [job],
        } = await client.query<{ status: string }>(
          'SELECT status FROM billing_tally_jobs WHERE invoice_id=$1 FOR UPDATE',
          [id],
        );
        if (job?.status === 'processing')
          conflict('Wait for accounting sync to finish before editing.');
        const originalItems = (
          await client.query(
            'SELECT * FROM billing_invoice_items WHERE invoice_id=$1 ORDER BY id',
            [id],
          )
        ).rows;
        const originalUnits = (
          await client.query<{
            unit_id: string;
            serial_code: string;
            product_id: string;
            unit_price_paise: number;
            purchase_price_paise: number | null;
            sticker_price_paise: number | null;
            stock_type: string;
          }>(
            `SELECT u.*,i.product_id,i.unit_price_paise FROM billing_invoice_item_units u JOIN billing_invoice_items i ON i.id=u.invoice_item_id WHERE i.invoice_id=$1`,
            [id],
          )
        ).rows;
        if (originalUnits.length !== originalItems.reduce((sum, item) => sum + item.quantity, 0))
          conflict('This older bill has unnumbered items. Use the recorded correction workflow.');
        const oldById = new Map(originalUnits.map((u) => [u.unit_id, u]));
        const codes = b.serialCodes.map((code) => code.trim().toUpperCase());
        if (new Set(codes).size !== codes.length)
          conflict('Each physical barcode can be added once.');
        const { rows: candidates } = await client.query<{
          id: string;
          serial_code: string;
          product_id: string;
        }>(
          'SELECT id,serial_code,product_id FROM inventory_units WHERE upper(serial_code)=ANY($1::text[])',
          [codes],
        );
        if (candidates.length !== codes.length) conflict('One barcode is no longer valid.');
        const productIds = [
          ...new Set([
            ...candidates.map((u) => u.product_id),
            ...originalUnits.map((u) => u.product_id),
          ]),
        ].sort();
        await client.query(
          'SELECT id FROM catalogue_products WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',
          [productIds],
        );
        const { rows: units } = await client.query<{
          id: string;
          serial_code: string;
          product_id: string;
          state: string;
          sale_reference: string | null;
          sku: string;
          name: string;
          price_paise: number;
          mrp_paise: number;
          purchase_price_paise: number | null;
          stock_type: string;
        }>(
          `SELECT u.id,u.serial_code,u.product_id,u.state,u.sale_reference,p.sku,p.name,p.price_paise,p.mrp_paise,u.purchase_price_paise,u.stock_type
         FROM inventory_units u JOIN catalogue_products p ON p.id=u.product_id WHERE u.id=ANY($1::uuid[]) ORDER BY u.id FOR UPDATE OF u`,
          [[...new Set([...candidates.map((u) => u.id), ...originalUnits.map((u) => u.unit_id)])]],
        );
        const chosen = new Set(candidates.map((u) => u.id));
        const byId = new Map(units.map((u) => [u.id, u]));
        for (const u of units) {
          if (oldById.has(u.id)) {
            if (u.state !== 'sold' || u.sale_reference !== bill.invoice_number)
              conflict('A previously sold car changed state.');
          } else if (closing) {
            if (
              u.state !== 'available' ||
              !closing.returnedSerials?.[u.product_id]?.includes(u.serial_code)
            )
              conflict(`${u.serial_code} is not a verified returned piece in shop stock.`);
          } else if (u.state !== 'reserved' || u.sale_reference !== event.id)
            conflict(`${u.serial_code} is not available at this event.`);
          if (chosen.has(u.id) && !codes.includes(u.serial_code.toUpperCase()))
            conflict('A barcode changed during the edit.');
        }
        const groups = new Map<
          string,
          { productId: string; sku: string; name: string; price: number; units: typeof units }
        >();
        for (const unit of candidates.map((u) => byId.get(u.id)!)) {
          const original = oldById.get(unit.id);
          const price = original?.unit_price_paise ?? unit.price_paise;
          const key = unit.product_id + ':' + price;
          const group = groups.get(key) ?? {
            productId: unit.product_id,
            sku: unit.sku,
            name: unit.name,
            price,
            units: [],
          };
          group.units.push(unit);
          groups.set(key, group);
        }
        const subtotal = [...groups.values()].reduce(
          (sum, row) => sum + row.price * row.units.length,
          0,
        );
        if (role === 'seller' && b.discountPaise !== bill.discount_paise)
          conflict('Only an admin can edit the discount.');
        if (b.discountPaise > subtotal) conflict('Discount exceeds the bill subtotal.');
        const tax = Math.floor(
          ((subtotal - b.discountPaise) * bill.settings_snapshot.defaultTaxBps) / 10000,
        );
        const total = subtotal - b.discountPaise + tax + bill.shipping_paise;
        if (total !== b.expectedTotalPaise || total - bill.total_paise !== b.settledDeltaPaise)
          conflict('Review the new total and payment difference.');
        if (
          Boolean(b.paymentBreakdown) !== (b.paymentMethod === 'split') ||
          (b.paymentBreakdown &&
            Object.values(b.paymentBreakdown).reduce((sum, n) => sum + n, 0) !== total)
        )
          conflict('Payment amounts must match the revised total.');
        for (const unit of units) {
          const was = oldById.has(unit.id),
            now = chosen.has(unit.id);
          if (was === now) continue;
          const delta = now ? 1 : -1;
          const update = await client.query(
            'UPDATE billing_event_stock SET sold=sold+$3 WHERE event_id=$1 AND product_id=$2 AND sold+$3 BETWEEN 0 AND taken',
            [event.id, unit.product_id, delta],
          );
          if (!update.rowCount) conflict('Event stock changed. Review the cars again.');
          if (closing) {
            const updated = await client.query<{ available: number }>(
              'UPDATE catalogue_products SET available=available-$2,updated_at=now() WHERE id=$1 AND available-$2>=0 RETURNING available',
              [unit.product_id, delta],
            );
            if (!updated.rowCount) conflict('Shop stock changed.');
            closing.countedStock[unit.product_id] =
              (closing.countedStock[unit.product_id] ?? 0) - delta;
            if (closing.countedStock[unit.product_id] < 0) conflict('Returned stock changed.');
            const returned = closing.returnedSerials ?? (closing.returnedSerials = {});
            const existing = returned[unit.product_id] ?? [];
            returned[unit.product_id] = now
              ? existing.filter((code) => code !== unit.serial_code)
              : [...existing, unit.serial_code];
            await client.query(
              'INSERT INTO inventory_movements(id,product_id,unit_id,delta,after_available,reason,source_key,actor_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
              [
                randomUUID(),
                unit.product_id,
                unit.id,
                -delta,
                updated.rows[0].available,
                'Closed event bill revision',
                b.revisionId + ':' + unit.id,
                session.user.id,
              ],
            );
          }
          await client.query(
            "UPDATE inventory_units SET state=$2,sold_at=CASE WHEN $2='sold' THEN now() ELSE NULL END,sale_reference=$3 WHERE id=$1",
            [
              unit.id,
              now ? 'sold' : closing ? 'available' : 'reserved',
              now ? bill.invoice_number : closing ? null : event.id,
            ],
          );
        }
        await client.query(
          `INSERT INTO billing_invoice_revisions(id,invoice_id,revision,reason,previous_snapshot,settled_delta_paise,accounting_review,created_by)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            b.revisionId,
            id,
            bill.revision + 1,
            b.reason.trim(),
            JSON.stringify({
              bill: { ...bill, bill_date: bill.bill_date_text },
              items: originalItems,
              units: originalUnits,
              closing: event.closing,
            }),
            b.settledDeltaPaise,
            job?.status === 'sent',
            session.user.id,
          ],
        );
        await client.query("SELECT set_config('tinykars.invoice_revision',$1,true)", [
          b.revisionId,
        ]);
        await client.query(
          'DELETE FROM billing_invoice_item_units WHERE invoice_item_id IN (SELECT id FROM billing_invoice_items WHERE invoice_id=$1)',
          [id],
        );
        await client.query('DELETE FROM billing_invoice_items WHERE invoice_id=$1', [id]);
        let position = 0;
        for (const group of groups.values()) {
          const itemId = randomUUID();
          await client.query(
            `INSERT INTO billing_invoice_items(id,invoice_id,product_id,sku,name,quantity,unit_price_paise,line_total_paise,position,custom_fields)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [
              itemId,
              id,
              group.productId,
              group.sku,
              group.name,
              group.units.length,
              group.price,
              group.price * group.units.length,
              position++,
              JSON.stringify(
                originalItems.find((item) => item.product_id === group.productId)?.custom_fields ??
                  {},
              ),
            ],
          );
          for (const unit of group.units) {
            const previous = oldById.get(unit.id);
            await client.query(
              `INSERT INTO billing_invoice_item_units(invoice_item_id,unit_id,serial_code,purchase_price_paise,sticker_price_paise,stock_type)
          VALUES($1,$2,$3,$4,$5,$6)`,
              [
                itemId,
                unit.id,
                unit.serial_code,
                previous ? previous.purchase_price_paise : unit.purchase_price_paise,
                previous ? previous.sticker_price_paise : unit.mrp_paise,
                previous?.stock_type ?? unit.stock_type,
              ],
            );
          }
        }
        await client.query(
          `UPDATE billing_invoices SET customer_name=$2,customer_phone=$3,subtotal_paise=$4,discount_paise=$5,coupon_discount_paise=$5,tax_paise=$6,total_paise=$7,payment_method=$8,payment_breakdown=$9,revision=revision+1 WHERE id=$1`,
          [
            id,
            b.customerName.trim(),
            b.customerPhone.trim(),
            subtotal,
            b.discountPaise,
            tax,
            total,
            b.paymentMethod,
            b.paymentBreakdown ? JSON.stringify(b.paymentBreakdown) : null,
          ],
        );
        if (closing) {
          const payment = (
            method: string,
            breakdown: Payment | null | undefined,
            amount: number,
            m: keyof Payment,
          ) => breakdown?.[m] ?? (method === m ? amount : 0);
          const delta = (m: keyof Payment) =>
            payment(b.paymentMethod, b.paymentBreakdown, total, m) -
            payment(bill.payment_method, bill.payment_breakdown, bill.total_paise, m);
          const cash = delta('cash'),
            upi = delta('upi'),
            card = delta('card');
          closing.cashSales += cash;
          closing.upiSales += upi;
          closing.cardSales = (closing.cardSales ?? 0) + card;
          closing.cashDifference -= cash;
          closing.upiDifference -= upi;
          closing.cardDifference = (closing.cardDifference ?? 0) - card;
          await client.query('UPDATE billing_events SET closing=$2 WHERE id=$1', [
            event.id,
            JSON.stringify(closing),
          ]);
        }
        await client.query(
          "INSERT INTO identity_audit_log(id,actor_id,action,entity_id,request_id,metadata) VALUES($1,$2,'invoice.revised',$3,$4,$5)",
          [
            randomUUID(),
            session.user.id,
            id,
            request.id,
            JSON.stringify({ revision: bill.revision + 1, settledDeltaPaise: b.settledDeltaPaise }),
          ],
        );
        await client.query('COMMIT');
        return { saved: true };
      } catch (error) {
        await client.query('ROLLBACK');
        if ((error as { statusCode?: number }).statusCode === 409)
          return reply.code(409).send({ error: { message: (error as Error).message } });
        if ((error as { httpStatus?: number }).httpStatus === 403)
          return reply.code(403).send({
            error: { code: 'INVOICE_DATE_LOCKED', message: (error as Error).message },
          });
        throw error;
      } finally {
        client.release();
      }
    },
  );
}
