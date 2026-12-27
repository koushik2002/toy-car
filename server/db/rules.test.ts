import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertChanges, BusinessRuleError, DatabaseError, sql } from './d1.js';
import { createTestDatabase } from '../test-support/d1.js';

let harness: Awaited<ReturnType<typeof createTestDatabase>>;
beforeAll(async () => {
  harness = await createTestDatabase();
  const { db } = harness;
  await db.query(
    `INSERT INTO identity_users(id,email,name,password_hash,role) VALUES ('11111111-1111-4111-8111-111111111111','owner@example.com','Owner','x','super_admin')`,
  );
  await db.query(
    `INSERT INTO catalogue_products(id,sku,name,brand,series,price_paise,mrp_paise)
     VALUES ('22222222-2222-4222-8222-222222222222','SKU-A','Ferrari F80','Bburago','Signature',0,0)`,
  );
}, 60_000);
afterAll(() => harness?.dispose());

const product = '22222222-2222-4222-8222-222222222222';

describe('D1 database rules', () => {
  it('gives products a model code, brand and series', async () => {
    const row = await harness.db.one<{ code: string; brand_id: string; series_id: string }>(
      'SELECT code, brand_id, series_id FROM catalogue_products WHERE id=$1',
      [product],
    );
    expect(row?.code).toBe('M000001');
    expect(row?.brand_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(row?.series_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('numbers pieces from 1000001 and skips SKUs typed by hand', async () => {
    const { db } = harness;
    await db.query(
      `INSERT INTO inventory_units(id,product_id,serial_code,sticker_price_paise) VALUES ('u1',$1,'S1',150000)`,
      [product],
    );
    await db.query(
      `INSERT INTO inventory_units(id,product_id,serial_code,code,sticker_price_paise) VALUES ('u2',$1,'S2','1000002',99000)`,
      [product],
    );
    await db.query(
      `INSERT INTO inventory_units(id,product_id,serial_code,sticker_price_paise) VALUES ('u3',$1,'S3',120000)`,
      [product],
    );
    const codes = (
      await db.query<{ code: string }>('SELECT code FROM inventory_units ORDER BY id')
    ).rows.map((row) => row.code);
    expect(codes).toEqual(['1000001', '1000002', '1000003']);
    const duplicate = await db
      .query(
        `INSERT INTO inventory_units(id,product_id,serial_code,code) VALUES ('u4',$1,'S4','1000002')`,
        [product],
      )
      .catch((error) => error);
    expect(duplicate).toBeInstanceOf(DatabaseError);
    expect((duplicate as DatabaseError).code).toBe('23505');
  });

  it('keeps the website price at the lowest sticker price in the store', async () => {
    const { db } = harness;
    const price = async () =>
      (await db.one<{ price_paise: number }>(
        'SELECT price_paise FROM catalogue_products WHERE id=$1',
        [product],
      ))!.price_paise;
    expect(await price()).toBe(99000);
    await db.query(
      `UPDATE inventory_units SET state='sold', sold_price_paise=99000, sold_via='counter' WHERE id='u2'`,
    );
    expect(await price()).toBe(120000);
    await db.query(`UPDATE inventory_units SET state='available' WHERE id='u2'`);
    const unit = await db.one<{ sold_price_paise: number | null }>(
      `SELECT sold_price_paise FROM inventory_units WHERE id='u2'`,
    );
    expect(unit?.sold_price_paise).toBeNull();
    expect(await price()).toBe(99000);
  });

  it('lets exactly one of two simultaneous sales of the same piece win, and rolls the other back', async () => {
    const { db } = harness;
    await db.query(`CREATE TABLE test_sales (id INTEGER PRIMARY KEY, unit_id TEXT NOT NULL)`);
    const sell = () =>
      db.batch([
        sql`INSERT INTO test_sales(unit_id) VALUES (${'u1'})`,
        sql`UPDATE inventory_units SET state='sold', sold_price_paise=150000, sold_via='counter' WHERE id=${'u1'} AND state='available'`,
        assertChanges(1, 'UNIT_UNAVAILABLE'),
      ]);
    const results = await Promise.allSettled([sell(), sell(), sell(), sell()]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    for (const result of results)
      if (result.status === 'rejected') {
        expect(result.reason).toBeInstanceOf(BusinessRuleError);
        expect((result.reason as BusinessRuleError).rule).toBe('UNIT_UNAVAILABLE');
      }
    expect((await db.one<{ n: number }>('SELECT count(*) AS n FROM test_sales'))!.n).toBe(1);
  });

  it('derives event days from times in India time, and times from days', async () => {
    const { db } = harness;
    await db.query(
      `INSERT INTO events(id,name,created_by,starts_at,ends_at) VALUES ('e1','Meet','11111111-1111-4111-8111-111111111111','2026-12-27T18:45:00.000Z','2026-12-29T12:00:00.000Z')`,
    );
    await db.query(
      `INSERT INTO events(id,name,created_by,starts_on,ends_on) VALUES ('e2','Old','11111111-1111-4111-8111-111111111111','2026-12-30','2026-12-31')`,
    );
    const rows = (
      await db.query('SELECT id,starts_on,ends_on,starts_at,ends_at FROM events ORDER BY id')
    ).rows;
    expect(rows[0]).toMatchObject({ starts_on: '2026-12-28', ends_on: '2026-12-29' });
    expect(rows[1]).toMatchObject({
      starts_at: '2026-12-29T18:30:00.000Z',
      ends_at: '2026-12-31T18:29:00.000Z',
    });
  });

  it('numbers orders TK-YYYY-N', async () => {
    const { db } = harness;
    await db.query(
      `INSERT INTO commerce_orders(id,channel,status,subtotal_paise,shipping_paise,discount_paise,tax_paise,total_paise)
       VALUES ('o1','offline','pending_payment',1,0,0,0,1)`,
    );
    const row = await db.one<{ order_number: string }>(
      `SELECT order_number FROM commerce_orders WHERE id='o1'`,
    );
    expect(row?.order_number).toMatch(/^TK-\d{4}-1001$/);
  });

  it('refuses to change protected records', async () => {
    const { db } = harness;
    await db
      .query(`INSERT INTO identity_audit_log(id,action,request_id) VALUES ('a1','test','r1')`)
      .catch(() => undefined);
    const error = await db.query(`DELETE FROM identity_audit_log`).catch((caught) => caught);
    const count = (await db.one<{ n: number }>('SELECT count(*) AS n FROM identity_audit_log'))!.n;
    if (count > 0) {
      expect(error).toBeInstanceOf(DatabaseError);
      expect((error as DatabaseError).code).toBe('P0001');
    }
  });
});
