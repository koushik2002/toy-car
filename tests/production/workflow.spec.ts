import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { localReviewPassword } from '../../scripts/local-review-accounts';
import { unique, openMenuIfMobile, expectNoHorizontalScroll } from './helpers';

// Use the same three physical pieces throughout. Only the browser interacts with the store.
test('receive, photograph, publish and sell stock, then reconcile the invoice', async ({
  page,
  browser,
}, info) => {
  test.setTimeout(90000);
  page.setDefaultTimeout(7500);
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(message.text());
  });
  const nav = page.getByRole('navigation', { name: 'Control room navigation' });
  const visit = (name: string) => nav.getByRole('link', { name, exact: true }).click();
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const snapshot = (step: string) =>
    page.screenshot({
      path: 'artifacts/final-qa/journey-' + step + '-' + info.project.name + '.png',
    });
  async function login(role: string) {
    await page.goto('/account/login');
    await page.getByLabel('Email address').fill(role + '@tinykars.local');
    await page.getByLabel('Password').fill(localReviewPassword);
    await button('Sign in').click();
    await expect(nav).toBeVisible();
  }
  async function logout() {
    await button('Sign out').click();
    await expect(page).toHaveURL(/\/account\/login/);
  }
  async function findCoupe(target: Page) {
    const search = target.getByRole('textbox', { name: 'Search models, brands, or series' });
    await search.fill(coupe);
    await search.press('Enter');
    await target.getByRole('link', { name: 'View ' + coupe, exact: true }).click();
    await expect(target.getByRole('heading', { name: coupe, level: 1 })).toBeVisible();
    await expectNoHorizontalScroll(target);
  }
  const brand = 'Track ' + unique();
  const coupe = 'Coupe ' + unique();
  const truck = 'Truck ' + unique();
  const stock = page.locator('table.stock-sheet tbody tr');
  const codes =
    await test.step('Receive two coupes and one truck and print-preview their individual barcodes', async () => {
      await login('superadmin');
      await visit('Stock in');
      await page.getByRole('link', { name: 'Add stock' }).click();
      await page.getByLabel('Supplier', { exact: true }).fill('Local supplier');
      await page.getByLabel('Supplier invoice no.').fill('TEST-' + unique());
      for (const [index, name] of [coupe, coupe, truck].entries()) {
        if (index) await button('Add row').click();
        const row = (field: string) =>
          page.getByLabel('Row ' + (index + 1) + ' ' + field, { exact: true });
        await row('product name').fill(name);
        await row('brand').fill(brand);
        await row('scale').fill('1:64');
        await row('purchase price').fill(name === coupe ? '250' : '400');
        await row('sticker price').fill(name === coupe ? '399' : '601');
      }
      await button('Save and give SKUs').click();
      await expect(page.getByRole('heading', { name: /^PR-/ })).toBeVisible();
      const pieces = page.locator('table.sheet tbody tr');
      await expect(pieces).toHaveCount(3);
      const result = [];
      for (const name of [coupe, truck]) {
        const rows = pieces.filter({ hasText: name }).locator('td:first-child');
        await expect(rows).toHaveCount(name === coupe ? 2 : 1);
        result.push(...(await rows.allInnerTexts()).map((text) => text.trim()));
      }
      expect(new Set(result).size).toBe(3);
      await snapshot('receipt');
      await page.getByRole('link', { name: 'Print labels' }).click();
      await button('Print preview').click();
      const labels = page.getByRole('dialog', { name: /Print preview · 3 labels/ });
      for (const code of result)
        await expect(labels.getByRole('img', { name: 'Barcode ' + code })).toBeVisible();
      await page.keyboard.press('Escape');
      await visit('Stock sheet');
      await page.getByLabel('Search stock sheet').fill(brand);
      await expect(stock.filter({ hasText: 'In stock' })).toHaveCount(3);
      return result;
    });
  const dialog = page.getByRole('dialog');
  async function editCoupe() {
    await visit('Products');
    await page.getByLabel('Search products').fill(coupe);
    await button('Edit ' + coupe).click();
    await expect(dialog).toBeVisible();
  }
  await test.step('Edit the draft and add all five product photos', async () => {
    await editCoupe();
    await dialog.getByLabel('Description').fill('Limited racing edition');
    await button('Save changes').click();
    await expect(page.getByText('Collectible saved.')).toBeVisible();
    await button('Close dialog').click();
    await editCoupe();
    await expect(dialog.getByLabel('Description')).toHaveValue('Limited racing edition');
    const publish = button('Publish to the shop');
    for (let index = 0; index < 5; index++) {
      await expect(publish).toBeDisabled();
      const uploaded = page.waitForResponse(
        (response) =>
          response.request().method() === 'PUT' && response.url().includes('/products/'),
      );
      await dialog
        .locator('input[type=file]')
        .nth(index)
        .setInputFiles('public/assets/products/car-' + index + '.webp');
      const response = await uploaded;
      expect(response.ok(), await response.text()).toBe(true);
      await expect(dialog).toContainText('FIVE PRODUCT VIEWS · ' + (index + 1) + '/5');
    }
    await publish.click();
    await expect(button('Archive (hide from shop)')).toBeVisible();
    await expect
      .poll(() => dialog.evaluate((el) => el.scrollWidth - el.clientWidth))
      .toBeLessThanOrEqual(1);
    await snapshot('photos');
    await button('Close dialog').click();
    await visit('Dashboard');
    await page.getByRole('link', { name: 'Shop', exact: true }).click();
    await page.getByRole('link', { name: /shop now/i }).click();
    await findCoupe(page);
    await expect(page.locator('.detail-stock')).toContainText('Only 2 left');
    await expect(button('Buy now')).toHaveCount(0);
    await snapshot('admin-shop');
    await openMenuIfMobile(page);
    await page.getByRole('link', { name: /Control room/ }).click();
    await expect(nav).toBeVisible();
    await logout();
  });
  await test.step('Browse the published model as a guest and open every photo', async () => {
    await page.goto('/shop?q=' + encodeURIComponent(coupe));
    await page.getByRole('link', { name: 'View ' + coupe, exact: true }).click();
    await expect(page.getByText('Limited racing edition')).toBeVisible();
    const views = page.getByRole('button', { name: /^Show .+ view$/ });
    await expect(views).toHaveCount(5);
    for (let index = 0; index < 5; index++) {
      await views.nth(index).click();
      const photo = page.locator('.detail-image img');
      await expect(photo).toHaveAttribute(
        'src',
        new RegExp('/products/[^/]+/' + (index + 1) + '/'),
      );
      await expect
        .poll(() => photo.evaluate((node) => (node as HTMLImageElement).naturalWidth))
        .toBeGreaterThan(0);
    }
    await snapshot('shop');
  });
  const lines = page.locator('table.desk-table tbody tr');
  async function scan(code: string) {
    const input = page.getByLabel('Scan a label or type a SKU');
    await input.fill(code);
    await input.press('Enter');
  }
  const billNo =
    await test.step('As seller scan two different pieces, check duplicate protection and issue a split bill', async () => {
      await login('seller');
      await expect(nav.getByRole('link', { name: 'Products' })).toHaveCount(0);
      await scan(codes[0]);
      await expect(lines).toHaveCount(1);
      await scan(codes[0]);
      await expect(
        page.getByRole('status').filter({ hasText: 'already on this bill' }),
      ).toBeVisible();
      await expect(lines).toHaveCount(1);
      await scan(codes[2]);
      await expect(lines).toHaveCount(2);
      await expect(page.locator('.desk-grand')).toContainText('₹1,000');
      await page.getByRole('radio', { name: 'Split' }).click();
      await page.getByLabel('Cash amount').fill('400');
      await expect(page.getByText('To collect ₹600')).toBeVisible();
      await button('Put the rest on UPI').click();
      await expect(page.getByText('Paid in full')).toBeVisible();
      await button('Preview').click();
      const bill = page.locator('.bill-document');
      await expect(bill).toContainText(coupe);
      await expect(bill).toContainText(truck);
      await expect(bill.getByText(/^Tax/)).toHaveCount(0);
      await expect(bill.locator('.bill-grand-total')).toContainText('₹1,000');
      await dialog.getByRole('button', { name: 'Submit', exact: true }).click();
      const heading = page.getByRole('heading', { name: /^TK-\d{4}-\d{6}$/ });
      await expect(heading).toBeVisible();
      await expect(bill.locator('p').filter({ hasText: 'Paid by Cash' })).toContainText('₹400');
      await expect(bill.locator('p').filter({ hasText: 'Paid by UPI' })).toContainText('₹600');
      await expect(bill.getByText(/^Tax/)).toHaveCount(0);
      await snapshot('invoice');
      return heading.innerText();
    });
  await test.step('Reopen the stored bill, download its PDF and prevent a repeat sale', async () => {
    await visit('Billing desk');
    await page.getByRole('tab', { name: 'Bills' }).click();
    await page.getByRole('link', { name: billNo, exact: true }).click();
    await expect(page.getByRole('heading', { name: billNo })).toBeVisible();
    await page.reload();
    await expect(page.locator('.bill-grand-total')).toContainText('₹1,000');
    const download = page.waitForEvent('download');
    await page.getByRole('link', { name: 'Download PDF' }).click();
    const file = await download;
    expect(file.suggestedFilename()).toBe(billNo + '.pdf');
    await file.saveAs('artifacts/final-qa/journey-invoice-' + info.project.name + '.pdf');
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const task = getDocument({
      data: new Uint8Array(await readFile((await file.path())!)),
      standardFontDataUrl: process.cwd() + '/node_modules/pdfjs-dist/standard_fonts/',
    });
    try {
      const pdf = await task.promise;
      const content = await (await pdf.getPage(1)).getTextContent();
      const words = content.items
        .map((item) => ('str' in item ? item.str : ''))
        .join(' ')
        .replace(/\s+/g, ' ');
      for (const value of [
        billNo,
        coupe,
        truck,
        codes[0],
        codes[2],
        'Grand total Rs. 1,000.00',
        'Cash Rs. 400.00 + UPI Rs. 600.00',
      ])
        expect(words).toContain(value);
      expect(words).not.toMatch(/\bTax\b/);
    } finally {
      await task.destroy();
    }
    await visit('Billing desk');
    await scan(codes[0]);
    await expect(page.getByRole('status').filter({ hasText: 'already sold' })).toBeVisible();
    await expect(lines).toHaveCount(0);
    await logout();
  });
  await test.step('Reconcile the invoice against piece states, model counts and movement history as admin', async () => {
    await login('admin');
    await visit('Stock sheet');
    await page.getByLabel('Search stock sheet').fill(brand);
    await expect(stock).toHaveCount(3);
    for (const code of [codes[0], codes[2]]) {
      const row = stock.filter({ hasText: code });
      await expect(row).toContainText('Sold');
      await expect(row).toContainText(billNo);
    }
    await expect(stock.filter({ hasText: codes[1] })).toContainText('In stock');
    await snapshot('stock');
    await page.getByRole('tab', { name: /Stock by model/ }).click();
    const search = page.getByLabel('Search inventory');
    for (const [name, count] of [
      [coupe, 1],
      [truck, 0],
    ] as const) {
      await search.fill(name);
      await expect(page.getByRole('row').filter({ hasText: name }).locator('.badge')).toHaveText(
        new RegExp('^' + count + '\\b'),
      );
    }
    await page.getByRole('tab', { name: 'Movement log' }).click();
    await search.fill(coupe);
    await expect(
      page.getByRole('row').filter({ hasText: coupe }).filter({ hasText: '2 → 1' }),
    ).toBeVisible();
  });
  await test.step('Purchase the last coupe in a fresh customer browser and reopen its invoice', async () => {
    const shopper = await browser.newPage();
    shopper.setDefaultTimeout(9000);
    shopper.on('pageerror', (error) => problems.push(error.message));
    shopper.on('console', (message) => {
      if (message.type() === 'error') problems.push(message.text());
    });
    try {
      await shopper.goto('/');
      await shopper.getByRole('link', { name: /shop now/i }).click();
      await findCoupe(shopper);
      await expect(shopper.locator('.detail-stock')).toContainText('Only 1 left');
      await shopper.getByRole('button', { name: /Add to your garage/ }).click();
      await shopper.getByRole('button', { name: 'Open cart, 1 items' }).click();
      await shopper.getByRole('link', { name: 'View full garage' }).click();
      await expect(shopper.locator('.summary-card')).toContainText('₹399');
      await shopper.getByRole('link', { name: 'Sign in to check out' }).click();
      await expect(shopper).toHaveURL(/account\/login\?next=%2Fcheckout/);
      await shopper.getByLabel('Email address').fill('collector@tinykars.local');
      await shopper.getByLabel('Password').fill(localReviewPassword);
      await shopper.getByRole('button', { name: 'Sign in', exact: true }).click();
      await expect(shopper).toHaveURL(/\/checkout$/);
      const summary = shopper.locator('.totals');
      await expect(summary).toContainText('₹79');
      await expect(summary).toContainText('₹478');
      await shopper.getByRole('button', { name: /Place test order/ }).click();
      await expect(shopper.getByText('PAYMENT CONFIRMED', { exact: true })).toBeVisible();
      const heading = shopper.getByRole('heading', { name: /^TK-\d{4}-\d+$/ });
      const order = await heading.innerText();
      await shopper.getByRole('link', { name: 'My orders' }).click();
      const card = shopper.locator('.order-card').filter({ hasText: order });
      await expect(card).toContainText(coupe);
      await expect(card).toContainText('₹478');
      await card.getByRole('link', { name: 'View order' }).click();
      await expect(shopper.locator('.invoice-pending')).toBeVisible();
      await test.step('Issue the paid online order invoice from the admin collector history', async () => {
        await visit('Collectors');
        await page.getByLabel('Search customers').fill('collector@tinykars.local');
        await page
          .getByRole('row')
          .filter({ hasText: 'collector@tinykars.local' })
          .getByRole('button', { name: 'View collector' })
          .click();
        await expect(dialog).toContainText('Loyalty points');
        await expect(dialog).toContainText('Store credit');
        const orderLink = dialog.getByRole('link', { name: order, exact: true });
        await expect(orderLink).toBeVisible();
        await snapshot('collector');
        await orderLink.click();
        await expect(page.getByRole('heading', { name: order })).toBeVisible();
        await expect(page.getByText(coupe, { exact: true }).first()).toBeVisible();

        await button('Issue invoice').click();
        await expect(page.locator('.bill-grand-total')).toContainText('₹478');
      });
      await shopper.reload();
      await shopper.getByRole('link', { name: /View invoice/ }).click();
      await expect(shopper.locator('.bill-grand-total')).toContainText('₹478');
      await expect(shopper.locator('.bill-document')).toContainText(coupe);
      await shopper.screenshot({
        path: 'artifacts/final-qa/journey-customer-' + info.project.name + '.png',
        fullPage: true,
      });
      const download = shopper.waitForEvent('download');
      await shopper.getByRole('link', { name: 'Download invoice' }).click();
      const file = await download;
      expect(await readFile((await file.path())!, 'utf8')).toContain(coupe);
      await shopper.goto('/admin');
      await expect(shopper.getByText('This area is for the Tiny Kars team')).toBeVisible();
      await expect(
        shopper.getByRole('navigation', { name: 'Control room navigation' }),
      ).toHaveCount(0);
      await shopper.goto('/');
      await findCoupe(shopper);
      await expect(shopper.locator('.detail-stock')).toContainText('Sold out');
    } finally {
      await shopper.close();
    }
  });
  await test.step('Verify the last unit is gone and archive the listing', async () => {
    await editCoupe();
    await expect(dialog).toContainText('0 pieces in stock');
    await button('Archive (hide from shop)').click();
    await expect(button('Publish to the shop')).toBeVisible();
    await button('Close dialog').click();
    await logout();
  });
  expect(problems).toEqual([]);
});
