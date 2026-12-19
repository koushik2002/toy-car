import { chromium, expect } from '@playwright/test';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const browser = await chromium.launch(
  existsSync('/Applications/Google Chrome.app') ? { channel: 'chrome' } : {},
);
try {
  for (const width of [1366, 390, 360, 1024]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.setDefaultTimeout(3500);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('request', (req) => {
      if (req.url().startsWith('http')) errors.push(req.url());
    });
    await page.goto(pathToFileURL('artifacts/Tiny-Kars-Billing-Preview.html').href);
    const btn = (name) => page.getByRole('button', { name, exact: true });
    const live = page.locator('main > div:not([hidden])');
    const scan = async (code) => {
      const field = page.getByRole('textbox', { name: 'Scan barcode' });
      await field.fill(code);
      await field.press('Enter');
    };
    async function shot(state) {
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({
        path: 'artifacts/billing-' + state + '-' + width + '.png',
        fullPage: true,
      });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    }
    await scan('100001');
    await scan('100002');
    await expect(live.locator('.item')).toHaveCount(1);
    await expect(live.locator('.qty')).toHaveText('2');
    await shot('grouped');
    await scan('100001');
    await expect(page.getByRole('status')).toContainText('already on this bill');
    await expect(live.locator('.qty')).toHaveText('2');
    await live.locator('.model').click();
    await btn('Remove 100001').click();
    await expect(live.locator('.qty')).toHaveText('1');
    await scan('100001');
    await live.locator('.model').click();
    await scan('100004');
    await expect(live.locator('.item')).toHaveCount(2);
    await page.getByLabel('Discount for Nissan GT-R').first().fill('100');
    await btn('Split').click();
    await page.getByRole('textbox', { name: 'Cash amount' }).fill('500');
    const upi = page.getByRole('textbox', { name: 'UPI amount' });
    await expect(upi).toHaveValue('700');
    await upi.fill('699');
    await expect(btn('Generate Bill')).toBeDisabled();
    await expect(page.getByRole('alert')).toContainText('₹1 still due');
    await upi.fill('701');
    await expect(btn('Generate Bill')).toBeDisabled();
    await upi.fill('700');
    await upi.blur();
    await shot('new');
    await btn('Events').click();
    await expect(page.getByRole('textbox', { name: 'Scan barcode' })).toBeFocused();
    await scan('100001');
    await expect(page.getByRole('status')).toContainText('Shop counter');
    await scan('100101');
    await scan('100102');
    await scan('100102');
    await expect(live.locator('.qty')).toHaveText('2');
    await btn('Billing').click();
    await expect(live.locator('.due strong')).toHaveText('₹1,200');
    await btn('Generate Bill').click();
    await expect(live.locator('.receipt')).toContainText('TK-1043');
    if (width === 1366) {
      await page.pdf({ path: 'artifacts/Tiny-Kars-Sample-Bill.pdf', format: 'A4' });
    }
    await page.evaluate(() => {
      window.print = () => (window.printCalls = (window.printCalls ?? 0) + 1);
    });
    await btn('Print / Save PDF').click();
    await btn('Print / Save PDF').click();
    expect(await page.evaluate(() => window.printCalls)).toBe(2);
    await btn('Next customer').click();
    await scan('100002');
    await expect(page.getByRole('status')).toContainText('already sold');
    await btn('Bill History').click();
    await expect(live.locator('.historyRows>div:not(.head)')).toHaveCount(4);
    await shot('history');
    await page
      .getByRole('searchbox')
      .or(page.getByRole('textbox', { name: 'Search bills' }))
      .fill('100002');
    await expect(btn('View')).toHaveCount(1);
    await btn('View').click();
    await expect(live.locator('.receipt')).toContainText('₹1,200');
    await btn('Back').click();
    await btn('New Bill').click();
    await scan('100003');
    await btn('UPI').click();
    await btn('Generate Bill').click();
    await expect(live.locator('.receipt')).toContainText('TK-1044');
    expect(errors).toEqual([]);
    console.log(
      width +
        'px passed · grouping, duplicates, removal, split, event, saving, reprint, history, UPI',
    );
    await page.close();
  }
} finally {
  await browser.close();
}
