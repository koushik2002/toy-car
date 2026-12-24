// End-to-end journeys against the real app, API and seeded database started by the config.
// The database lives for the whole run and is shared by the desktop and mobile projects, so
// tests create uniquely named data and one-way order changes run on desktop only.
import { readFile } from 'node:fs/promises';
import AxeBuilder from '@axe-core/playwright';
import PDFDocument from 'pdfkit';
import { expect, test, type Page } from '@playwright/test';
import {
  authFile,
  expectNoHorizontalScroll,
  findOrderId,
  findProduct,
  openMenuIfMobile,
  unique,
} from './helpers';

const desktopOnly = 'Moves a shared seeded order one way; covered once on desktop.';
const browserProblems = new WeakMap<Page, string[]>();

// The API rate-limits per shopper address and trusts the dev proxy's forwarded address. Each test
// acts as its own shopper so a full run is not throttled as if it were one very busy person.
test.beforeEach(async ({ context, page }) => {
  const octet = () => Math.floor(Math.random() * 250) + 1;
  await context.setExtraHTTPHeaders({ 'X-Forwarded-For': `10.${octet()}.${octet()}.${octet()}` });
  const problems: string[] = [];
  browserProblems.set(page, problems);
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(`console: ${message.text()}`);
  });
});

test.afterEach(async ({ page }) => {
  expect(browserProblems.get(page) || [], 'browser console/page errors').toEqual([]);
});

async function seriousViolations(page: Page) {
  const results = await new AxeBuilder({ page }).analyze();
  return results.violations
    .filter((violation) => ['critical', 'serious'].includes(violation.impact || ''))
    .map((violation) => `${violation.id}: ${violation.nodes.map((n) => n.target).join(' | ')}`);
}

test.describe('guest', () => {
  test('sees the hero, must sign in to browse, and returns to the shop after signing in', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Welcome to Tiny Kars' })).toBeVisible();
    const artwork = page.getByRole('img', { name: /Sprint D, the Tiny Kars crew captain/ });
    await expect(artwork).toBeVisible();
    await expect
      .poll(() => artwork.evaluate((image: HTMLImageElement) => image.naturalWidth))
      .toBe(1600);
    await expect(page.getByText('Sign in to see the full collection.').first()).toBeVisible();

    await page.getByRole('link', { name: 'Shop Now', exact: true }).click();
    await expect(page).toHaveURL(/\/account\/login\?next=%2Fshop/);
    await page.getByLabel('Email address').fill('collector@tinykars.local');
    await page.getByLabel('Password').fill('TinyKarsLocal!2026');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page).toHaveURL(/\/shop$/);
    await expect(page.getByRole('heading', { name: 'THE COLLECTION.' })).toBeVisible();
  });

  test('registration and password reset explain themselves', async ({ page }) => {
    await page.goto('/account/register');
    await page.getByLabel('Your name').fill('New Collector');
    await page.getByLabel('Email address').fill(`new-${unique()}@example.com`);
    // Hint text is part of each label's name, so password fields are found by field name.
    await page.locator('input[name="password"]').fill('a long password 123');
    await page.locator('input[name="confirm"]').fill('a different password 456');
    await page.getByRole('button', { name: 'Create account' }).click();
    await expect(page.getByRole('alert')).toContainText('The two passwords do not match.');
    await page.locator('input[name="confirm"]').fill('a long password 123');
    await page.getByRole('button', { name: 'Create account' }).click();
    await expect(page.getByRole('status')).toContainText(/verification link/i);

    await page.goto('/account/forgot');
    await page.getByLabel('Email address').fill('nobody@example.com');
    await page.getByRole('button', { name: 'Email me a reset link' }).click();
    await expect(page.getByRole('status')).toContainText(/link/i);
  });

  test('home page has no serious accessibility problems and the skip link works', async ({
    page,
  }) => {
    await page.goto('/');
    expect(await seriousViolations(page)).toEqual([]);
    await page.keyboard.press('Tab');
    const skip = page.getByRole('link', { name: 'Skip to content' });
    await expect(skip).toBeFocused();
    await skip.press('Enter');
    await expect(page.locator('#main-content')).toBeFocused();
  });
});

test.describe('shopper', () => {
  test.use({ storageState: authFile('collector') });

  test('filters the collection by brand and scale and clears the filters', async ({ page }) => {
    await page.goto('/shop');
    const count = page.locator('.shop-toolbar [role="status"]');
    await expect(count).toContainText('61');
    const mobile = await page.getByRole('button', { name: /^Filters/ }).isVisible();
    if (mobile) await page.getByRole('button', { name: /^Filters/ }).click();
    const filters = mobile ? page.getByRole('dialog') : page.getByLabel('Product filters');
    await filters.getByRole('checkbox', { name: /Hot Wheels/ }).click();
    await expect(page).toHaveURL(/brand=Hot\+Wheels/);
    await filters.getByRole('button', { name: '1:64', exact: true }).click();
    await expect(page).toHaveURL(/scale=1%3A64/);
    if (mobile) {
      await expect(filters.getByRole('button', { name: /Show \d+ collectibles/ })).toBeVisible();
      await filters.getByRole('button', { name: /Show \d+ collectibles/ }).click();
    }
    await expect(page.getByRole('heading', { name: 'HOT WHEELS.' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Remove filter Hot Wheels' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Remove filter 1:64' })).toBeVisible();
    for (const card of await page.locator('.shop-grid .product-meta').all())
      await expect(card).toContainText('Hot Wheels');

    await page.getByLabel('Sort products').selectOption('price-asc');
    await expect(page).toHaveURL(/sort=price-asc/);
    await page.getByRole('button', { name: 'Clear all' }).click();
    await expect(page.getByRole('heading', { name: 'THE COLLECTION.' })).toBeVisible();
    await expect(count).toContainText('61');
  });

  test('inspects a product, checks delivery and adds it to the garage', async ({ page }) => {
    const product = await findProduct(page, 'Blue Sports Car');
    await page.goto(`/product/${product.id}`);
    await expect(page.getByRole('heading', { name: 'Blue Sports Car', level: 1 })).toBeVisible();
    const views = page.getByRole('group', { name: /Product views/ }).getByRole('button');
    await expect(views).toHaveCount(5);
    await views.nth(2).click();
    await expect(views.nth(2)).toHaveAttribute('aria-pressed', 'true');

    await page.getByRole('button', { name: /^Zoom / }).click();
    const zoom = page.getByRole('dialog', { name: 'Blue Sports Car' });
    await expect(zoom).toBeVisible();
    await zoom.getByRole('button', { name: 'Next view' }).click();
    await zoom.getByRole('button', { name: 'Close dialog' }).click();
    await expect(zoom).toBeHidden();

    await page.getByLabel('Delivery PIN code').fill('560001');
    await page.getByRole('button', { name: /^Check/ }).click();
    await expect(page.getByText('Delivery to 560001: ₹79.')).toBeVisible();

    await expect(page.getByRole('button', { name: 'Open cart, 0 items' })).toBeVisible();
    await page.getByRole('button', { name: /Add to cart/ }).click();
    await expect(page.getByRole('button', { name: 'Open cart, 1 items' })).toBeVisible();
    await page.getByRole('button', { name: 'Open cart, 1 items' }).click();
    const drawer = page.getByRole('dialog', { name: 'Shopping cart (1)' });
    await expect(drawer.getByText(/₹200 away from free delivery/)).toBeVisible();
    await drawer.getByRole('button', { name: 'Close dialog' }).click();

    await page.goto('/cart');
    await expect(page.getByRole('link', { name: 'Blue Sports Car' }).first()).toBeVisible();
    await expect(page.getByText(/away from free delivery/)).toBeVisible();
    await page.reload();
    await expect(page.getByRole('link', { name: 'Blue Sports Car' }).first()).toBeVisible();
    await page.getByLabel('Cart voucher code').fill('TINY10');
    await page.getByRole('button', { name: 'Apply' }).click();
    await expect(page.getByRole('status')).toContainText('saves ₹129.90');
    await expect(page.locator('.summary-card')).toContainText('₹1,248.10');
  });

  test('shows database-backed product variations and switches SKU', async ({ page }) => {
    const product = await findProduct(page, 'Nissan Skyline GT-R (R34)');
    await page.goto(`/product/${product.id}`);
    const variations = page.getByRole('list', { name: /Variations of Nissan Skyline/ });
    await expect(variations.getByRole('listitem')).toHaveCount(3);
    const currentSku = await page.locator('.detail-tags span').last().textContent();
    await variations.locator('a:not(.active)').first().click();
    await expect(page.locator('.detail-tags span').last()).not.toHaveText(currentSku || '');
  });

  test('checkout shows the saved address and a live server quote with TINY10', async ({ page }) => {
    const product = await findProduct(page, 'Blue Sports Car');
    await page.goto(`/product/${product.id}`);
    await page.getByRole('button', { name: 'Buy now' }).click();
    await expect(page).toHaveURL(/\/checkout$/);
    await expect(page.getByRole('heading', { name: 'BRING THEM HOME.' })).toBeVisible();
    await expect(page.getByRole('button', { name: /Bengaluru · 560001/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(page.getByLabel('PIN code')).toHaveValue('560001');
    const summary = page.locator('.totals');
    await expect(summary).toContainText('₹79');
    await expect(summary).toContainText('₹1,378');

    await page.getByLabel('Voucher code').fill('TINY10');
    await page.getByRole('button', { name: 'Apply' }).click();
    await expect(summary).toContainText('Voucher TINY10');
    await expect(summary).toContainText('−₹129.90');
    await expect(summary).toContainText('₹1,248.10');
    await expect(page.getByText(/safe test-payment adapter/i)).toBeVisible();
    await expect(page.getByRole('button', { name: /Place test order/ })).toBeEnabled();
  });

  test('places a server-priced test order and opens its confirmation', async ({
    page,
    browser,
  }, testInfo) => {
    test.skip(testInfo.project.name === 'mobile', desktopOnly);
    const product = await findProduct(page, 'Blue Sports Car');
    await page.goto(`/product/${product.id}`);
    await page.getByRole('button', { name: 'Buy now' }).click();
    await expect(page).toHaveURL(/\/checkout$/);
    await expect(page.getByRole('button', { name: /Place test order/ })).toBeEnabled();
    await page.getByRole('button', { name: /Place test order/ }).click();
    await expect(page).toHaveURL(/\/account\/orders\/.+payment=confirmed/);
    const orderId = new URL(page.url()).pathname.split('/').at(-1);
    await expect(page.getByText('PAYMENT CONFIRMED', { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: /^TK-\d{4}-\d+$/ })).toBeVisible();
    await page.getByRole('link', { name: /View invoice TK-/ }).click();
    await expect(page.getByRole('link', { name: 'Download invoice' })).toBeVisible();
    const manager = await browser.newContext({
      baseURL: new URL(page.url()).origin,
      storageState: authFile('superadmin'),
    });
    try {
      const response = await manager.request.get(`/api/admin/orders/${orderId}`);
      expect(response.ok()).toBeTruthy();
      const { packingSerials } = (await response.json()).order;
      expect(packingSerials).toHaveLength(1);
      const packingPage = await manager.newPage();
      await packingPage.goto(`/admin/orders/${orderId}`);
      await packingPage.getByRole('button', { name: 'Start packing' }).click();
      const scan = packingPage.getByLabel('Scan a car for this order');
      const ship = packingPage.getByRole('button', { name: 'Mark shipped' });
      await expect(ship).toBeDisabled();
      await scan.fill('WRONG-CAR');
      await scan.press('Enter');
      await expect(packingPage.getByText(/not assigned to this order/)).toBeVisible();
      await expect(ship).toBeDisabled();
      await scan.fill(packingSerials[0]);
      await scan.press('Enter');
      await expect(packingPage.getByText(/1 of 1 verified/)).toBeVisible();
      await expect(ship).toBeEnabled();
    } finally {
      await manager.close();
    }
  });

  test('saves a model to the wishlist and removes it', async ({ page }, testInfo) => {
    // Each project uses its own model so the shared account's wishlist never overlaps.
    const product = await findProduct(
      page,
      testInfo.project.name === 'mobile' ? 'Porsche 911 GT3 RS' : 'Blue Sports Car',
    );
    await page.goto(`/product/${product.id}`);
    await page.getByRole('button', { name: 'Save to wishlist' }).click();
    await expect(page.getByRole('button', { name: 'Remove from wishlist' })).toBeVisible();
    await page.goto('/wishlist');
    await expect(page.getByRole('heading', { name: 'YOUR GRAIL LIST.' })).toBeVisible();
    const heart = page.getByRole('button', { name: `Remove ${product.name} from wishlist` });
    await expect(heart).toBeVisible();
    await heart.click();
    await expect(heart).toBeHidden();
  });

  test('storefront pages have no serious accessibility problems', async ({ page }) => {
    const product = await findProduct(page, 'Blue Sports Car');
    for (const path of ['/shop', `/product/${product.id}`, '/cart', '/account']) {
      await page.goto(path);
      await page.waitForLoadState('networkidle');
      expect(await seriousViolations(page), path).toEqual([]);
    }
  });
});

test.describe('customer account', () => {
  test.use({ storageState: authFile('collector') });

  test('lists past orders and shows courier tracking on a shipped order', async ({ page }) => {
    await page.goto('/account');
    await expect(page.getByRole('heading', { name: 'HEY, LOCAL.' })).toBeVisible();
    for (const [number, status] of [
      ['TK-2026-1001', /Delivered|Return/],
      ['TK-2026-1002', /Shipped|Delivered/],
      ['TK-2026-1003', /Being packed|Shipped|Out for delivery/i],
      ['TK-2026-1004', /Payment confirmed|Cancel/i],
    ] as const) {
      const card = page.locator('.order-card', { hasText: number });
      await expect(card).toBeVisible();
      await expect(card.locator('.badge').first()).toHaveText(status);
    }
    const id = await findOrderId(page, 'TK-2026-1002');
    await page.goto(`/account/orders/${id}`);
    await expect(page.getByRole('heading', { name: 'TK-2026-1002' })).toBeVisible();
    await expect(page.getByText(/Blue Dart · Tracking BD\d+/)).toBeVisible();
  });

  test('adds and deletes a delivery address', async ({ page }) => {
    const city = `Testpur ${unique()}`;
    await page.goto('/account/addresses');
    await page.getByRole('button', { name: 'Add address' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add a delivery address' });
    await dialog.getByLabel('Full name').fill('Asha Rao');
    await dialog.getByLabel('Mobile number').fill('9876543210');
    await dialog.getByLabel('House number and street').fill('7 Lake View Road');
    await dialog.getByLabel('City').fill(city);
    await dialog.getByLabel('State').fill('Karnataka');
    await dialog.getByLabel('PIN code').fill('560034');
    await dialog.getByRole('button', { name: 'Save address' }).click();
    await expect(dialog).toBeHidden();
    await page.getByRole('button', { name: `Delete the ${city} address` }).click();
    const confirm = page.getByRole('dialog', { name: 'Delete this address?' });
    await confirm
      .getByRole('button', { name: /Delete/ })
      .last()
      .click();
    await expect(page.getByRole('button', { name: `Delete the ${city} address` })).toBeHidden();
  });

  test('edits the profile and validates the change-password form', async ({ page }) => {
    await page.goto('/account/profile');
    const name = page.getByLabel('Name', { exact: true });
    await expect(name).toHaveValue('Local Collector');
    await name.fill(`Local Collector ${unique()}`);
    await page.getByRole('button', { name: 'Save profile' }).click();
    await expect(page.getByText('Profile saved.')).toBeVisible();
    await page.reload();
    await expect(name).toHaveValue(/Local Collector [A-Z0-9]{6}/);
    await name.fill('Local Collector');
    await page.getByRole('button', { name: 'Save profile' }).click();
    await expect(page.getByText('Profile saved.')).toBeVisible();

    await page.goto('/account/security');
    await page.getByLabel('Current password').fill('TinyKarsLocal!2026');
    await page.locator('input[name="newPassword"]').fill('a brand new password 1');
    await page.locator('input[name="confirm"]').fill('something else entirely 2');
    await page.getByRole('button', { name: 'Change password' }).click();
    await expect(page.getByRole('alert')).toContainText(/match/i);
  });

  test('requests a return on a recently delivered order', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name === 'mobile', desktopOnly);
    const id = await findOrderId(page, 'TK-2026-1001');
    await page.goto(`/account/orders/${id}`);
    await page.getByRole('button', { name: 'Request a return' }).click();
    const dialog = page.getByRole('dialog', { name: 'Request a return' });
    await dialog.getByRole('textbox').fill('The card arrived bent at one corner.');
    await dialog.getByRole('button', { name: 'Submit return request' }).click();
    await expect(page.getByText('Return under review')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Request a return' })).toBeHidden();
  });
});

test.describe('control room (super admin)', () => {
  test.use({ storageState: authFile('superadmin') });

  test('dashboard shows figures, charts and latest orders', async ({ page }) => {
    await page.goto('/admin');
    await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible();
    await expect(page.locator('.kpi')).toHaveCount(9);
    await expect(page.getByRole('heading', { name: 'Needs attention' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'ORDERS, LAST 30 DAYS' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'SALES BY BRAND' })).toBeVisible();
    await expect(page.locator('.recharts-surface').first()).toBeVisible();
    await expect(page.getByRole('link', { name: 'TK-2026-1001' })).toBeVisible();
    expect(await seriousViolations(page)).toEqual([]);
  });

  test('opens purchases, individual stock and the live barcode designer', async ({ page }) => {
    await page.goto('/admin/purchases');
    await expect(page.getByRole('heading', { name: 'Purchases', exact: true })).toBeVisible();
    // The entry sheet sits at the top of the page, ready to type into; no dialog to open.
    await expect(page.getByLabel('Purchase date')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Purchase history' })).toBeVisible();
    await page.getByLabel('SKU row 1').fill('Blue Sports');
    await page.getByRole('button', { name: /Blue Sports Car · 482916-P000001/ }).click();
    await expect(page.getByLabel('SKU row 1')).toHaveValue('482916-P000001');
    // Nothing else is required to record a purchase: no supplier, invoice, cost or quantity.
    await page.getByRole('radio', { name: 'Record only' }).check();
    await page.getByRole('button', { name: 'SAVE', exact: true }).click();
    await expect(page.locator('.pg-saved')).toContainText('Purchase recorded in history.');
    await expect(page.getByLabel('SKU row 1')).toHaveValue('');
    await page.goto('/admin/inventory');
    await page.getByRole('tab', { name: 'Individual pieces' }).click();
    // Row actions are a label icon plus a "More actions" menu holding the rarer actions.
    await expect(page.getByRole('link', { name: /^View label for / }).first()).toBeVisible();
    await page
      .getByRole('button', { name: /^More actions for / })
      .first()
      .click();
    await expect(page.getByRole('menuitem', { name: 'Barcode & freeze' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toBeHidden();
    // Edit turns the editable columns into spreadsheet cells with a save bar.
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    // Rack, condition and notes are no longer columns; source, type and cost are editable.
    await expect(page.getByRole('columnheader', { name: 'Rack' })).toHaveCount(0);
    await expect(page.getByRole('columnheader', { name: 'Notes' })).toHaveCount(0);
    const cost = page.getByLabel(/ Cost ₹$/).first();
    const oldCost = await cost.inputValue();
    await cost.fill('123.45');
    await expect(page.getByText('1 change in 1 piece')).toBeVisible();
    await page.getByRole('button', { name: 'Discard' }).click();
    await expect(cost).toHaveValue(oldCost);
    await page.getByRole('button', { name: 'Done' }).click();
    await page.goto('/admin/settings');
    await expect(page.getByRole('button', { name: 'Label templates', exact: true })).toHaveCount(0);
    // Barcode labels: printer size, add an item, how many labels, text lines, preview.
    await page.goto('/admin/labels');
    await page.getByLabel('Printer & size').selectOption({ label: 'Thermal · 38 × 25 mm' });
    await page.getByRole('button', { name: 'Add item' }).click();
    await page.getByLabel('Find item').fill('482916-P000001');
    await page.getByLabel('Matching items').getByRole('button').first().click();
    const count = page.getByLabel(/^No\. of labels for /).first();
    await expect(count).not.toHaveValue('0');
    await count.fill('1');
    await page.getByLabel('Line 2').selectOption('Custom text');
    await page.getByLabel('Line 2 text').fill('QA label');
    await expect(page.getByRole('status').filter({ hasText: /^1 label$/ })).toBeVisible();
    await page.getByRole('button', { name: 'Preview' }).click();
    const sample = page.getByLabel('Label preview');
    await expect(sample.getByRole('img', { name: /^Barcode / })).toHaveCount(1);
    await expect(sample.getByText('QA label')).toBeVisible();
    await page.keyboard.press('Escape');
    // Custom design: add a sideways text and see it on the preview.
    await page.getByRole('button', { name: 'Custom design' }).click();
    const addBar = page.getByRole('toolbar', { name: 'Add to label' });
    const editBar = page.getByRole('toolbar', { name: 'Edit selected' });
    await addBar.getByRole('button', { name: 'Text', exact: true }).click();
    await editBar.getByLabel('Text', { exact: true }).fill('SIDE');
    await editBar.getByRole('button', { name: 'Rotate right' }).click();
    await editBar.getByRole('button', { name: 'Bold' }).click();
    await addBar.getByRole('button', { name: 'Box', exact: true }).click();
    await editBar.getByRole('button', { name: 'Undo' }).click();
    await expect(page.getByRole('button', { name: 'Box', exact: true })).toHaveCount(1);
    await page.getByRole('button', { name: 'Preview' }).click();
    await expect(sample.getByText('SIDE')).toBeVisible();
    await expect(sample.getByRole('img', { name: /^Barcode / })).toHaveCount(1);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Simple' }).click();
  });

  test('edits listed product cells and reviews a shelf count', async ({ page }) => {
    await page.goto('/admin/products');
    await page.getByLabel('Search products').fill('Blue Sports');
    await page.getByRole('button', { name: 'Edit products' }).click();
    // Every barcode is its own row; editing a model's price on its first row changes them all.
    const price = page.getByLabel('482916-P000001 Selling ₹', { exact: true }).first();
    await expect(price).toBeVisible();
    const old = await price.inputValue();
    await price.fill('1250');
    await page.getByRole('button', { name: /^Save 1 change/ }).click();
    await page.getByRole('button', { name: 'Save changes', exact: true }).click();
    await expect(page.getByRole('button', { name: /^Save 0 changes/ })).toBeDisabled();
    // Restore the fixture for the remaining shopper and billing tests.
    await price.fill(old);
    await page.getByRole('button', { name: /^Save 1 change/ }).click();
    await page.getByRole('button', { name: 'Save changes', exact: true }).click();
    await expect(page.getByRole('button', { name: /^Save 0 changes/ })).toBeDisabled();
    await page.goto('/admin/inventory');
    await page.getByLabel('Search inventory').fill('Blue Sports');
    await page.getByRole('button', { name: 'Count stock', exact: true }).first().click();
    await expect(page.getByLabel('Physical count')).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Mark the selected pieces missing' }),
    ).toBeDisabled();
    await page.getByRole('button', { name: 'Close dialog' }).click();
  });

  test('finds a car and opens the full edit form with five photo slots', async ({ page }) => {
    await page.goto('/admin/products');
    await page.getByLabel('Search products').fill('Blue Sports');
    const edit = page.getByRole('button', { name: 'Edit Blue Sports Car' }).first();
    await expect(edit).toBeVisible();
    await edit.click();
    const dialog = page.getByRole('dialog');
    for (const label of [
      'Model name',
      'Brand',
      'Series',
      'Year of manufacture',
      'Scale',
      'Condition',
      'Selling price (₹)',
      'Sticker price (MRP) (₹)',
      'Low-stock alert at',
      'Description',
    ])
      await expect(
        dialog.getByLabel(new RegExp(`^${label.replace(/[()₹]/g, '\\$&')}`)).first(),
      ).toBeVisible();
    await expect(dialog.locator('input[type="file"]')).toHaveCount(5);
  });

  test('packs, sells, returns and records missing event units, then downloads the PDF', async ({
    page,
  }, testInfo) => {
    const product = await findProduct(page, 'Blue Sports Car');
    const second = await findProduct(page, 'Nissan Skyline GT-R (R34)');
    async function states(productId = product.id) {
      const response = await page.request.get(`/api/admin/products/${productId}/units`);
      expect(response.ok()).toBeTruthy();
      return (await response.json()).units as { serialCode: string; state: string }[];
    }
    const codes = (await states())
      .filter((unit) => unit.state === 'available')
      .slice(0, 4)
      .map((unit) => unit.serialCode);
    expect(codes).toHaveLength(4);
    const secondCodes = (await states(second.id))
      .filter((unit) => unit.state === 'available')
      .slice(0, 2)
      .map((unit) => unit.serialCode);
    expect(secondCodes).toHaveLength(2);
    const name = `Collectors Expo ${unique()}`;
    await page.goto('/admin/events');
    await page.getByRole('button', { name: 'Add row' }).click();
    await page
      .getByLabel(/Event$/)
      .last()
      .fill(name);
    await page.getByLabel(/Date$/).last().fill('2026-11-28');
    await page
      .getByLabel(/Starting cash/)
      .last()
      .fill('100');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('heading', { name })).toBeVisible();
    const packing = page.getByLabel('Scan a car to take');
    for (const code of [...codes, ...secondCodes, codes[0]]) {
      await packing.fill(code);
      await packing.press('Enter');
      await expect(packing).toHaveValue('');
    }
    await expect(page.getByText(/already on this packing list/)).toBeVisible();
    const stockSheet = page.getByRole('region', { name: 'Event stock' });
    await expect(stockSheet.getByText('6 cars to take')).toBeVisible();
    await page.screenshot({
      path: `artifacts/final-qa/event-packing-${testInfo.project.name}.png`,
      fullPage: true,
    });
    await stockSheet.getByRole('button', { name: 'Save', exact: true }).click();
    // One row per car, loaded back from the server.
    const stockRow = (code: string) => stockSheet.getByRole('row').filter({ hasText: code });
    await expect(page.getByText('6 cars · 6 at event · 0 sold · 0 returned')).toBeVisible();
    await expect(stockRow(codes[0])).toContainText(product.name);
    await expect(stockRow(codes[0])).toContainText('At event');
    expect(
      (await states()).filter((unit) => codes.includes(unit.serialCode)).map((unit) => unit.state),
    ).toEqual(['reserved', 'reserved', 'reserved', 'reserved']);

    await expect(stockRow(secondCodes[1])).toContainText(second.name);
    await expectNoHorizontalScroll(page);

    await page.getByRole('button', { name: 'Make a sale', exact: true }).click();
    await expect(packing).toBeHidden();
    const sale = page.locator('#event-sell');
    await sale.getByLabel('Customer name').fill('Event Collector');
    const scanner = sale.getByLabel('Scan a car to sell');
    for (const sku of [codes[0], codes[1], codes[0]]) {
      await scanner.fill(sku);
      await scanner.press('Enter');
    }
    await expect(sale.getByText('This barcode is already on the bill.')).toBeVisible();
    await scanner.fill(secondCodes[0]);
    await scanner.press('Enter');
    await expect(sale.getByLabel('Row 1 QTY')).toHaveValue('2');
    await expect(sale.getByLabel('Row 2 QTY')).toHaveValue('1');
    await sale.getByRole('button', { name: 'Put the balance in UPI' }).click();
    await sale.getByRole('button', { name: 'SUBMIT' }).click();
    await expect(page).toHaveURL(/\/admin\/billing\/invoices\//);
    await page.getByRole('link', { name: 'Next customer' }).click();
    await page
      .getByRole('button', { name: /Bill history/ })
      .first()
      .click();
    await expect(page.getByRole('link', { name: /^TK-\d{4}-\d{6}$/ })).toBeVisible();
    await expect(page.getByText(new RegExp(`^2 × ${product.name}`))).toBeVisible();
    await page.getByRole('button', { name: /Cash & expenses/ }).click();
    const expenses = page.getByRole('region', { name: 'Recorded expenses' });
    await expenses.getByRole('button', { name: 'Add row' }).click();
    await expenses.getByLabel(/Description$/).fill('Table fee');
    await expenses.getByLabel(/Amount ₹$/).fill('25');
    await expenses.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(expenses.getByLabel('Table fee Description')).toHaveValue('Table fee');

    await page.getByRole('button', { name: 'Return unsold cars', exact: true }).click();
    const returned = page.getByLabel('Scan a car to return');
    await returned.fill(codes[0]);
    await returned.press('Enter');
    await expect(page.getByText(/not an unsold car from this event/)).toBeVisible();
    await returned.fill(codes[2]);
    await returned.press('Enter');
    const counts = page.getByRole('region', { name: 'Count returns' });
    const countRow = (model: string) => counts.getByRole('row').filter({ hasText: model });
    await expect(countRow(product.name).getByRole('cell').nth(4)).toHaveText('2');
    await expect(countRow(product.name).getByRole('cell').nth(6)).toHaveText('1');
    await expect(
      countRow(product.name).getByText(new RegExp(`1 missing: ${codes[3]}`)),
    ).toBeVisible();
    // The missing-cars summary appears once every line has been counted.
    await returned.fill(secondCodes[1]);
    await returned.press('Enter');
    await expect(countRow(second.name).getByRole('cell').nth(5)).toHaveText('1');
    await expect(page.getByText('1 car will be marked missing')).toBeVisible();
    await page
      .getByLabel('Reason for missing cars (optional)')
      .fill('Missing during the final count');
    const reconcile = page.getByRole('region', { name: 'Reconcile payments' });
    await reconcile.getByLabel('Cash Counted ₹').fill('75');
    await reconcile
      .getByLabel('UPI Counted ₹')
      .fill(String((product.pricePaise * 2 + second.pricePaise) / 100));
    await page.getByRole('button', { name: 'Close and return unsold stock' }).click();
    await expect(stockRow(secondCodes[0])).toContainText(/Sold\s*TK-/);
    await expect(stockRow(secondCodes[1])).toContainText('Returned');
    await expect(
      page
        .getByRole('region', { name: 'Payment summary' })
        .getByRole('row')
        .filter({ hasText: /^Difference/ }),
    ).toContainText('₹0');
    await expect(stockRow(codes[3])).toContainText('Missing');
    await expect(page.getByRole('button', { name: 'SUBMIT' })).toHaveCount(0);
    const [report] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('link', { name: 'Download event PDF' }).click(),
    ]);
    expect(report.suggestedFilename()).toMatch(/\.pdf$/);
    expect((await readFile(await report.path())).subarray(0, 5).toString()).toBe('%PDF-');
    await page.reload();
    await expect(
      page.getByText('6 cars · 0 at event · 3 sold · 2 returned · 1 missing'),
    ).toBeVisible();
    const finalStates = new Map((await states()).map((unit) => [unit.serialCode, unit.state]));
    expect(codes.map((code) => finalStates.get(code))).toEqual([
      'sold',
      'sold',
      'available',
      'missing',
    ]);
    await page.goto('/admin/billing');
    const counterScanner = page.getByLabel('Scan barcode');
    await counterScanner.fill(codes[3]);
    await counterScanner.press('Enter');
    await expect(page.getByText('This car is missing.')).toBeVisible();
    await expect(page.getByLabel('Row 1 SKU')).toHaveValue('');
    await page.goto('/admin/settings');
    await page.getByLabel('Search unique serials').fill(codes[3]);
    const found = page.getByRole('row').filter({ hasText: codes[3] });
    page.once('dialog', (dialog) => void dialog.accept('Found while unpacking equipment'));
    await found.getByRole('button', { name: /Return .*to stock/ }).click();
    await expect(found.getByText(/^available$/i)).toBeVisible();
    await page.goto('/admin/events');
    await page.getByLabel('Search events').fill('No matching event ' + unique());
    await expect(
      page.getByText('No matching events. Try another search or clear the status filter.'),
    ).toBeVisible();
  });

  test('receives a PDF as additional stock and prevents duplicate receipt', async ({ page }) => {
    const before = await findProduct(page, 'Blue Sports Car');
    const makePdf = () =>
      new Promise<Buffer>((resolve, reject) => {
        const document = new PDFDocument();
        const chunks: Buffer[] = [];
        document.on('data', (chunk: Buffer) => chunks.push(chunk));
        document.on('end', () => resolve(Buffer.concat(chunks)));
        document.on('error', reject);
        document.text(`Supplier invoice test ${unique()}`);
        document.text('482916-P000001 Blue Sports Car Qty: 2');
        document.end();
      });
    const invoiceReference = unique();
    await page.goto('/admin/products');
    const openReceipt = async () => {
      await page.getByRole('button', { name: 'Receive PDF' }).click();
      await page.getByLabel('Supplier invoice PDF').setInputFiles({
        name: 'supplier-invoice.pdf',
        mimeType: 'application/pdf',
        buffer: await makePdf(),
      });
      await expect(page.getByLabel('SKU row 1')).toHaveValue('482916-P000001');
      await expect(page.getByLabel('Qty row 1')).toHaveValue('2');
      // The SKU lookup has matched the existing model once its name shows in the grid.
      await expect(
        page.getByRole('dialog').getByText('Blue Sports Car', { exact: true }),
      ).toBeVisible();
      await page.getByLabel('Supplier', { exact: true }).fill('Sample Supplier');
      await page.getByLabel('Bill number', { exact: true }).fill(invoiceReference);
    };
    await openReceipt();
    await expectNoHorizontalScroll(page);
    const draftName = `Supplier Model ${unique()}`;
    // The PDF leaves a blank row ready. A blank SKU with a product name is a new draft model.
    await page.getByLabel('Product name row 2').fill(draftName);
    await page.getByLabel('Qty row 2').fill('1');
    await page.getByLabel('Cost row 2').fill('200');
    // Like the sale invoice: the total, what was paid and the balance follow the lines.
    await page.getByRole('button', { name: 'CASH', exact: true }).click();
    await page.getByLabel('Paid amount').fill('150');
    await expect(page.getByTestId('pg-balance')).toHaveText('₹50');
    const submit = page.getByRole('button', { name: 'SAVE', exact: true });
    await submit.click();
    await expect(
      page.getByText('3 cars received. Their unique labels are ready to print.'),
    ).toBeVisible();
    await page.getByRole('link', { name: 'Print labels for this purchase' }).click();
    await expect(page.getByRole('status').filter({ hasText: /^3 labels$/ })).toBeVisible();
    await page
      .getByLabel(/^No\. of labels for /)
      .first()
      .fill('0');
    await expect(page.getByRole('status').filter({ hasText: /^[12] labels?$/ })).toBeVisible();
    await page.getByRole('button', { name: 'Preview' }).click();
    const preview = page.getByLabel('Label preview').getByRole('img');
    await expect(preview).not.toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.goto('/admin/products');
    const draftResponse = await page.request.get(
      `/api/admin/products?q=${encodeURIComponent(draftName)}`,
    );
    expect(draftResponse.ok()).toBeTruthy();
    const draft = (await draftResponse.json()).items.find(
      (item: { name: string }) => item.name === draftName,
    );
    expect(draft).toMatchObject({ published: false, available: 1 });
    const labels = await page.request.get(`/api/admin/products/${draft.id}/units`);
    expect((await labels.json()).units).toHaveLength(1);
    await openReceipt();
    await submit.click();
    await expect(page.getByText('This supplier invoice has already been received.')).toBeVisible();
    expect((await findProduct(page, 'Blue Sports Car')).available).toBe(before.available + 2);
  });

  test('downloads the CSV template and imports a new draft model', async ({ page }) => {
    await page.goto('/admin/products');
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: /Download template/ }).click();
    expect((await download).suggestedFilename()).toMatch(/\.csv$/);

    const suffix = unique();
    const series = `E2E ${suffix}`;
    const name = `E2E Roadster ${suffix}`;
    await page.getByRole('button', { name: /Import CSV/ }).click();
    const dialog = page.getByRole('dialog', { name: 'Import products from CSV' });
    await dialog.locator('input[type="file"]').setInputFiles({
      name: 'catalogue.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from(
        `name,brand,series,price,mrp,stock\n${name},Tiny Kars,${series},499,599,4\n`,
      ),
    });
    await expect(dialog.getByText(name)).toBeVisible();
    await dialog.getByRole('button', { name: /Commit|Import \d+|Add \d+/ }).click();
    await expect(dialog).toBeHidden();
    await page.getByLabel('Search products').fill(name);
    const row = page.getByRole('row', { name: new RegExp(name) }).first();
    await expect(row).toBeVisible();
    await expect(row).toContainText('Draft');
  });

  test('adjusts stock and sees it in the movement log', async ({ page }) => {
    const note = `E2E delivery ${unique()}`;
    await page.goto('/admin/inventory');
    await page.getByLabel('Search inventory').fill('Blue Sports');
    const adjust = page.getByRole('button', { name: /^Adjust .* stock$/ }).first();
    await adjust.click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Quantity change').fill('2');
    await dialog.getByLabel('Additional note').fill(note);
    await dialog.getByRole('button', { name: 'Save adjustment' }).click();
    await expect(dialog).toBeHidden();
    await page.getByRole('tab', { name: 'Movement log' }).click();
    await page.getByLabel('Search inventory').fill(note);
    await expect(page.getByText(note)).toBeVisible();
  });

  test('reviews collectors, offers, Tally, labels and team codes', async ({ page }) => {
    await page.goto('/admin/customers');
    await page.getByLabel('Search customers').fill('collector@tinykars.local');
    const collector = page.getByRole('row', { name: /Local Collector/ });
    await expect(collector).toBeVisible();
    await collector.getByRole('button', { name: /View collector/ }).click();
    const customer = page.getByRole('dialog');
    await expect(customer).toContainText('TK-2026-1001');
    await customer.getByRole('button', { name: 'Close dialog' }).click();

    await page.goto('/admin/offers');
    const vouchers = page.getByRole('region', { name: 'Vouchers sheet' });
    await expect(vouchers.getByText('TINY10')).toBeVisible();
    await expect(page.getByRole('region', { name: 'Shipping rules sheet' })).toBeVisible();

    await page.goto('/admin/finance');
    await expect(page.getByRole('heading', { name: 'Loyalty & refunds' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Refunds sheet' })).toBeVisible();
    await page.getByRole('tab', { name: 'Loyalty rules' }).click();
    await expect(page.getByRole('region', { name: 'Loyalty rules sheet' })).toBeVisible();

    await page.goto('/admin/tally');
    await expect(page.getByRole('heading', { name: /NOT CONNECTED YET/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /Retry all failed/ })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Columns' })).toBeVisible();

    await page.goto('/admin/labels');
    await page.getByRole('button', { name: 'Add item' }).click();
    await page.getByLabel('Find item').fill('Blue Sports');
    await page.getByLabel('Matching items').getByRole('button').first().click();
    await page.getByRole('button', { name: 'Preview' }).click();
    const label = page
      .getByLabel('Label preview')
      .getByRole('img', { name: /^Barcode / })
      .first();
    await expect(label).toBeVisible();
    await expect
      .poll(() => label.evaluate((image: HTMLImageElement) => image.naturalWidth))
      .toBeGreaterThan(0);

    await page.goto('/admin/team');
    await expect(page.getByRole('heading', { name: /SERIES CODE PREFIXES/ })).toBeVisible();
    await expect(page.getByText(/^\d{6}$/).first()).toBeVisible();
    await expect(
      page.getByLabel('Team sheet').getByRole('button', { name: 'Add row' }),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: /^Disable Local Admin$/ })).toBeVisible();

    await page.goto('/admin/audit');
    await expect(page.getByRole('heading', { name: 'Audit logs' })).toBeVisible();
    await expect(page.getByRole('table')).toBeVisible();
    await expect(page.getByText(/Read-only audit trail/)).toBeVisible();
    await expect(page.getByLabel('Filter by action')).toBeVisible();
  });

  test('ships a packed order with courier and tracking', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name === 'mobile', desktopOnly);
    const id = await findOrderId(page, 'TK-2026-1003', true);
    await page.goto(`/admin/orders/${id}`);
    await expect(page.getByRole('heading', { name: 'TK-2026-1003' })).toBeVisible();
    const ship = page.getByRole('button', { name: /Mark shipped/ });
    await ship.click();
    // Courier and tracking are required, so the browser blocks the empty form.
    await expect(page.getByLabel('Courier')).toHaveJSProperty('validity.valid', false);
    await page.getByLabel('Courier').fill('Blue Dart');
    await page.getByLabel('Tracking number').fill(`BD${unique()}`);
    await ship.click();
    await expect(page.locator('.badge').filter({ hasText: 'Shipped' }).first()).toBeVisible();
    await page.getByRole('button', { name: /Mark out for delivery/ }).click();
    await expect(
      page
        .locator('.badge')
        .filter({ hasText: /Out For Delivery/i })
        .first(),
    ).toBeVisible();
    await expect(page.getByLabel('Received by')).toBeVisible();
  });
});

test.describe('delivery staff', () => {
  test.use({ storageState: authFile('staff') });

  test('sees only orders and confirms a delivery', async ({ page }, testInfo) => {
    await page.goto('/admin/products');
    await expect(page).toHaveURL(/\/admin\/orders$/);
    await expect(page.getByRole('heading', { name: 'Orders & delivery', level: 1 })).toBeVisible();
    // Delivery staff land on the parcels they can act on.
    await expect(
      page.getByRole('button', { name: /Shipped \/ out for delivery/, pressed: true }),
    ).toBeVisible();
    const nav = page.getByRole('navigation', { name: 'Control room navigation' });
    await expect(nav.getByRole('link')).toHaveCount(1);
    await expect(nav.getByRole('link', { name: /Orders & delivery/ })).toBeVisible();

    test.skip(testInfo.project.name === 'mobile', desktopOnly);
    const id = await findOrderId(page, 'TK-2026-1002', true);
    await page.goto(`/admin/orders/${id}`);
    await expect(page.getByRole('button', { name: /Mark shipped|Start packing/ })).toHaveCount(0);
    await page.getByRole('button', { name: /Mark out for delivery/ }).click();
    await page.getByLabel('Received by').fill('Asha Rao');
    await page.getByRole('button', { name: /Confirm delivered/ }).click();
    await expect(page.getByText('Received by Asha Rao').first()).toBeVisible();
  });
});

test.describe('seller billing desk', () => {
  test.use({ storageState: authFile('seller') });

  test('issues a UPI counter bill without discount powers', async ({ page, browser }, testInfo) => {
    await page.goto('/admin');
    await expect(page).toHaveURL(/\/admin\/billing$/);
    await expect(page.getByRole('heading', { name: 'Billing desk', exact: true })).toBeVisible();
    const nav = page.getByRole('navigation', { name: 'Billing shortcuts' });
    await expect(nav.getByRole('link', { name: 'Customer view' })).toHaveAttribute('href', '/shop');
    await expect(nav.getByRole('link', { name: 'Account' })).toHaveAttribute('href', '/account');
    await expect(page.getByRole('status').getByText(/Scan a barcode or type a SKU/)).toBeVisible();
    await expect(page.getByRole('columnheader', { name: 'SL NO' })).toBeVisible();
    await expect(page.getByRole('columnheader', { name: 'NET PRICE' })).toBeVisible();
    if (testInfo.project.name === 'desktop') {
      await expect(page.getByLabel('Scan barcode')).toBeInViewport();
    }
    // A seller cannot discount or change prices: those cells are read-only.
    await expect(page.getByLabel('Coupon discount (Rs.)')).toBeDisabled();
    await expect(page.getByLabel('Row 1 DISC (Rs.)')).toBeDisabled();
    await expect(page.getByLabel('Row 1 PRICE')).toBeDisabled();
    await expect(page.getByLabel('Invoice number')).toBeDisabled();
    await expect(page.getByLabel('Bill date')).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Billing settings' })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Invoice a paid online order' })).toHaveCount(0);
    await page.screenshot({
      path: `artifacts/final-qa/seller-billing-${testInfo.project.name}.png`,
      fullPage: true,
    });

    const customerName = `Walk-in ${unique()}`;
    await page.getByLabel('Customer name').fill(customerName);
    let scannedSerials: string[] = [];
    if (testInfo.project.name === 'mobile') {
      const admin = await browser.newContext({
        baseURL: new URL(page.url()).origin,
        storageState: authFile('superadmin'),
      });
      try {
        const product = await findProduct(await admin.newPage(), 'Blue Sports Car');
        const response = await admin.request.get(`/api/admin/products/${product.id}/units`);
        expect(response.ok()).toBeTruthy();
        const { units } = (await response.json()) as {
          units: { state: string; serialCode: string }[];
        };
        scannedSerials = units
          .filter((unit) => unit.state === 'available')
          .slice(0, 2)
          .map((unit) => unit.serialCode);
      } finally {
        await admin.close();
      }
      expect(scannedSerials).toHaveLength(2);
      const scanner = page.getByLabel('Scan barcode');
      let releaseLookup!: () => void;
      const firstLookup = new Promise<void>((resolve) => {
        releaseLookup = resolve;
      });
      await page.route(
        (url) =>
          url.pathname === '/api/billing/products' &&
          url.searchParams.get('q') === scannedSerials[0],
        async (route) => {
          await firstLookup;
          await route.continue();
        },
        { times: 1 },
      );
      try {
        for (const serial of [...scannedSerials, scannedSerials[0]]) {
          await scanner.fill(serial);
          await scanner.press('Enter');
          await expect(scanner).toHaveValue('');
        }
        await expect(page.getByText('Adding 3 items…')).toBeVisible();
        await expect(page.getByRole('button', { name: 'SUBMIT' })).toBeDisabled();
      } finally {
        releaseLookup();
      }
      await expect(page.getByText('This barcode is already on the bill.')).toBeVisible();
      await expect(page.getByLabel('Row 1 QTY')).toHaveValue('2');
      await expect(page.getByText('Numbered cars 2 of 2')).toBeVisible();
      await expect(scanner).toBeFocused();
      await scanner.fill('UNKNOWN-UNIT-TEST');
      await scanner.press('Enter');
      await expect(page.getByText(/No numbered car matches UNKNOWN-UNIT-TEST/)).toBeVisible();
      await expect(page.getByLabel('Row 1 QTY')).toHaveValue('2');
    } else {
      // Typing a SKU into the sheet suggests the model and fills its name and price.
      const picker = page.getByLabel('Row 1 SKU');
      await picker.fill('482916-P000001');
      await expect(page.getByRole('option', { name: /Blue Sports Car/ })).toBeVisible();
      await picker.press('Enter');
      await expect(page.getByLabel('Row 1 PRODUCT NAME')).toHaveValue('Blue Sports Car');
      await expect(page.getByLabel('Row 1 PRICE')).toHaveValue('1299');
      await expect(page.getByText('Numbered cars 0 of 1')).toBeVisible();
      const admin = await browser.newContext({
        baseURL: new URL(page.url()).origin,
        storageState: authFile('superadmin'),
      });
      try {
        const model = await findProduct(await admin.newPage(), 'Blue Sports Car');
        const response = await admin.request.get(`/api/admin/products/${model.id}/units`);
        expect(response.ok()).toBeTruthy();
        const serial = (await response.json()).units.find(
          (unit: { state: string }) => unit.state === 'available',
        ).serialCode;
        const scanner = page.getByLabel('Scan barcode');
        await scanner.fill(serial);
        await scanner.press('Enter');
        scannedSerials = [serial];
        await expect(page.getByLabel('Row 1 QTY')).toHaveValue('1');
        await expect(page.getByText('Numbered cars 1 of 1')).toBeVisible();
      } finally {
        await admin.close();
      }
    }
    // A cashier may need to look at an event before finishing a sale.
    await page
      .getByRole('navigation', { name: 'Billing shortcuts' })
      .getByRole('link', { name: 'Events' })
      .click();
    await page
      .getByRole('navigation', { name: 'Event shortcuts' })
      .getByRole('link', { name: 'Billing' })
      .click();
    await expect(page.getByLabel('Row 1 QTY')).toHaveValue(String(scannedSerials.length));
    await page.reload();
    await expect(page.getByLabel('Row 1 QTY')).toHaveValue(String(scannedSerials.length));
    await expect(page.getByLabel('Row 1 PRICE')).toHaveValue('1299');
    await expect(page.getByTestId('inv-grand')).toHaveText(
      scannedSerials.length === 2 ? '₹2,598' : '₹1,299',
    );
    await expectNoHorizontalScroll(page);
    await page.screenshot({
      path: `artifacts/final-qa/seller-cart-${testInfo.project.name}.png`,
      fullPage: true,
    });
    await page.getByRole('button', { name: 'Put the balance in UPI' }).click();
    await page.getByRole('button', { name: 'SUBMIT' }).click();
    await expect(page).toHaveURL(/\/admin\/billing\/invoices\//);
    await expect(page.getByRole('heading', { name: /^TK-\d{4}-\d{6}$/ })).toBeVisible();
    await expect(page.getByRole('button', { name: 'PRINT', exact: true })).toBeVisible();
    await page.screenshot({
      path: `artifacts/final-qa/offline-invoice-${testInfo.project.name}.png`,
      fullPage: true,
    });
    const download = page.waitForEvent('download');
    await page.getByRole('link', { name: /Download invoice/ }).click();
    expect((await download).suggestedFilename()).toMatch(/^TK-\d{4}-\d{6}\.html$/);
    await expect(page.getByLabel('UPI amount')).not.toHaveValue('');
    await expect(page.getByLabel('Customer name')).toHaveValue(customerName);
    // The bill dated today stays editable for the seller who made it.
    await expect(page.getByLabel('Row 1 QTY')).toBeEnabled();
    if (scannedSerials.length) {
      const invoiceId = new URL(page.url()).pathname.split('/').at(-1);
      const response = await page.request.get(`/api/billing/invoices/${invoiceId}`);
      expect(response.ok()).toBeTruthy();
      expect((await response.json()).invoice.items[0].serial_codes).toEqual(
        [...scannedSerials].sort(),
      );
    }
    await page.goto('/admin/billing');
    await page.getByRole('button', { name: 'Bill history' }).click();
    await expect(page.getByRole('heading', { name: 'Today’s bills' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Invoice a paid online order' })).toHaveCount(0);
    await expect(page.getByRole('row').filter({ hasText: customerName }).first()).toBeVisible();
  });
});

test.describe('phone layout', () => {
  test.use({ storageState: authFile('collector') });

  test('menu opens and no screen scrolls sideways', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'mobile', 'Phone-width checks.');
    await page.goto('/');
    await openMenuIfMobile(page);
    await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Close navigation' })).toBeVisible();
    const product = await findProduct(page, 'Blue Sports Car');
    for (const path of ['/', '/shop', `/product/${product.id}`, '/account', '/cart']) {
      await page.goto(path);
      await page.waitForLoadState('networkidle');
      await expectNoHorizontalScroll(page);
    }
  });
});

test.describe('phone layout for the billing desk', () => {
  test.use({ storageState: authFile('seller') });

  test('billing fits a phone screen', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'mobile', 'Phone-width checks.');
    await page.goto('/admin/billing');
    await expect(page.getByRole('heading', { name: 'Billing desk', exact: true })).toBeVisible();
    await expectNoHorizontalScroll(page);
  });
});
