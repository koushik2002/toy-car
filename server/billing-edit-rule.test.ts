import { describe, expect, it } from 'vitest';
import { editRule } from './billing/routes.js';

const bill = { channel: 'offline', created_by: 'seller-1', issued_today: true, closed: false };
const as = (role: string, id = 'someone') => ({ id, role });

describe('who may edit or cancel an issued counter bill', () => {
  it('lets the super admin change any bill of any date', () => {
    expect(editRule({ ...bill, issued_today: false }, as('super_admin'))).toBeNull();
  });
  it('lets an admin change any bill issued today, but not older ones', () => {
    expect(editRule(bill, as('admin'))).toBeNull();
    expect(editRule({ ...bill, issued_today: false }, as('admin'))?.code).toBe(
      'EDIT_WINDOW_CLOSED',
    );
  });
  it('lets a seller change only their own bills, only on the day', () => {
    expect(editRule(bill, as('seller', 'seller-1'))).toBeNull();
    expect(editRule(bill, as('seller', 'seller-2'))?.code).toBe('INVOICE_NOT_FOUND');
    expect(editRule({ ...bill, issued_today: false }, as('seller', 'seller-1'))?.code).toBe(
      'EDIT_WINDOW_CLOSED',
    );
  });
  it('never changes online invoices or bills already cancelled or replaced', () => {
    expect(editRule({ ...bill, channel: 'online' }, as('super_admin'))?.code).toBe(
      'ONLINE_INVOICE',
    );
    expect(editRule({ ...bill, closed: true }, as('super_admin'))?.code).toBe('INVOICE_CLOSED');
  });
});
