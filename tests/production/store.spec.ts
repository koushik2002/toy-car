// End-to-end journeys against the real app, API and seeded database started by the config.
// The database lives for the whole run and is shared by the desktop and mobile projects, so
// tests create uniquely named data and one-way order changes run on desktop only.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { PDFDocument } from 'pdf-lib';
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

// The API rate-limits per shopper address and trusts the one dev-proxy hop's forwarded address. Each test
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
  test('guests can browse, add to cart and sign in only at checkout', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: /Welcome to Tiny Kars/i })).toBeVisible();
    await expect(page.locator('.garage-podium')).toHaveCount(6);
    await page.getByRole('link', { name: /shop now/i }).click();
    await expect(page).toHaveURL(/\/shop$/);
    await expect(page.getByRole('heading', { name: 'THE COLLECTION.' })).toBeVisible();
    const product = await findProduct(page, 'Blue Sports Car');
    await page.goto(`/product/${product.id}`);
    await page.getByRole('button', { name: /Add to your garage/ }).click();
    await page.goto('/cart');
    await expect(page.getByRole('link', { name: 'Blue Sports Car' }).first()).toBeVisible();
    await page.getByRole('link', { name: 'Sign in to check out' }).click();
    await expect(page).toHaveURL(/\/account\/login\?next=%2Fcheckout/);
    await page.getByLabel('Email address').fill('collector@tinykars.local');
    await page.getByLabel('Password').fill('TinyKarsLocal!2026');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page).toHaveURL(/\/checkout$/);
    await expect(page.getByRole('heading', { name: 'BRING THEM HOME.' })).toBeVisible();
    await expect(page.locator('.totals')).toContainText('₹1,378');
    await page.goto('/cart');
    await expect(page.getByRole('link', { name: 'Blue Sports Car' }).first()).toBeVisible();
  });

  test('guests can use scale and budget filters without signing in', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('link', { name: 'Up to ₹499' }).click();
    await expect(page).toHaveURL(/shop\?maxPrice=49900/);
    await page.goBack();
    const scale = page.locator('.scale-guide').getByRole('link', { name: /1:64/ });
    await expect(scale).toContainText('≈ 7 cm');
    await scale.click();
    await expect(page).toHaveURL(/\/shop\?scale=1%3A64/);
    await expect(page.locator('.shop-grid .product-card').first()).toContainText('1:64');
    await expectNoHorizontalScroll(page);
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

  test('pages through the garage and opens the active collection', async ({ page }) => {
    await page.goto('/');
    const garage = page.locator('.drops-section');
    const cards = garage.locator('.product-name');
    await expect(cards).toHaveCount(4);
    const first = await cards.evaluateAll((links) => links.map((a) => a.getAttribute('href')));
    await garage.getByRole('button', { name: 'Next models' }).click();
    await expect(garage.getByRole('status')).toContainText('5–8');
    const second = await cards.evaluateAll((links) => links.map((a) => a.getAttribute('href')));
    expect(second.every((id) => !first.includes(id))).toBeTruthy();
    await garage.getByRole('tab', { name: 'Best sellers' }).click();
    await expect(garage.getByRole('button', { name: 'Previous models' })).toBeDisabled();
    await expectNoHorizontalScroll(page);
    await garage.getByRole('link', { name: 'View all best sellers' }).click();
    await expect(page.getByLabel('Sort products')).toHaveValue('popular');
  });

  test('finds a series, recovers from no matches and clears the search box', async ({ page }) => {
    await page.goto('/shop');
    const search = page.getByRole('textbox', { name: 'Search models, brands, or series' });
    await search.fill('Collector Series');
    await expect(page.locator('.search-suggestions').getByText('Blue Sports Car')).toBeVisible();
    await search.press('Enter');
    await expect(page).toHaveURL(/shop\?q=Collector%20Series/);
    await expect(
      page.locator('.shop-grid').getByText('Blue Sports Car', { exact: true }),
    ).toBeVisible();
    await search.fill('no-such-model-9999');
    await search.press('Enter');
    await expect(page.getByRole('heading', { name: 'No matching models' })).toBeVisible();
    await page.getByRole('button', { name: 'Reset filters' }).click();
    await expect(search).toHaveValue('');
    await expect(page.locator('.shop-grid .product-card').first()).toBeVisible();
    await expectNoHorizontalScroll(page);
  });

  test('shows a collection update without pointless filters when nothing is published', async ({
    page,
  }) => {
    await page.route('**/api/products**', (route) =>
      route.fulfill({
        json: route.request().url().endsWith('/overview')
          ? {
              brands: [],
              scales: [],
              productCount: 0,
              rareCount: 0,
              priceRangePaise: { min: 0, max: 0 },
              shipping: null,
            }
          : {
              items: [],
              total: 0,
              nextCursor: null,
              facets: { brands: [], series: [], scales: [], conditions: [], years: [], offers: [] },
            },
      }),
    );
    await page.goto('/shop');
    await expect(page.getByRole('heading', { name: /COMING SOON/ })).toBeVisible();
    await expect(page.getByLabel('Sort products')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^Filters/ })).toHaveCount(0);
    await expect(page.getByRole('search')).toHaveCount(0);
    await expectNoHorizontalScroll(page);
    await page.getByRole('link', { name: 'Back to home' }).click();
    await expect(page.getByRole('link', { name: /Shop Now/i })).toBeVisible();
    await expect(page.locator('.scale-section')).toHaveCount(0);
  });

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
    await page.getByRole('button', { name: /Add to your garage/ }).click();
    await expect(page.getByRole('button', { name: 'Open cart, 1 items' })).toBeVisible();
    await page.getByRole('button', { name: 'Open cart, 1 items' }).click();
    const drawer = page.getByRole('dialog', { name: 'Your garage (1)' });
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
  }, testInfo) => {
    test.skip(testInfo.project.name === 'mobile', desktopOnly);
    const product = await findProduct(page, 'Blue Sports Car');
    await page.goto(`/product/${product.id}`);
    await page.getByRole('button', { name: 'Buy now' }).click();
    await expect(page).toHaveURL(/\/checkout$/);
    await expect(page.getByRole('button', { name: /Place test order/ })).toBeEnabled();
    await page.getByRole('button', { name: /Place test order/ }).click();
    await expect(page).toHaveURL(/\/account\/orders\/.+payment=confirmed/);
    await expect(page.getByText('PAYMENT CONFIRMED', { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: /^TK-\d{4}-\d+$/ })).toBeVisible();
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
    await expect(page.getByRole('heading', { name: 'THE GARAGE, AT A GLANCE.' })).toBeVisible();
    await expect(page.locator('.kpi')).toHaveCount(8);
    await expect(page.getByRole('heading', { name: 'ORDERS, LAST 30 DAYS' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'SALES BY BRAND' })).toBeVisible();
    await expect(page.locator('.recharts-surface').first()).toBeVisible();
    await expect(page.getByRole('link', { name: 'TK-2026-1001' })).toBeVisible();
    expect(await seriousViolations(page)).toEqual([]);
  });

  test('finds a car and opens the full edit form with five photo slots', async ({ page }) => {
    await page.goto('/admin/products');
    await page.getByLabel('Search products').fill('Blue Sports');
    const edit = page.getByRole('button', { name: 'Edit Blue Sports Car' });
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
      'MRP (₹)',
      'Low-stock alert at',
      'Description',
    ])
      await expect(
        dialog.getByLabel(new RegExp(`^${label.replace(/[()₹]/g, '\\$&')}`)).first(),
      ).toBeVisible();
    await expect(dialog.locator('input[type="file"]')).toHaveCount(5);
  });

  test('edits a price in the Excel-style grid, reviews it and keeps it after reload', async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name === 'mobile', desktopOnly);
    await page.goto('/admin/products');
    await page.getByLabel('Search products').fill('Ferrari F40');
    // Rows are addressed by their stable id: AG Grid may briefly redraw a row while saving.
    await expect(page.locator('.ag-row[row-index="0"] [col-id="name"]').first()).toHaveText(
      'Ferrari F40',
    );
    const firstRow = page.locator('.ag-row[row-index="0"]').first();
    const rowId = await firstRow.getAttribute('row-id');
    const cell = (column: string) =>
      page.locator(`.ag-row[row-id="${rowId}"] [col-id="${column}"]`).first();
    const price = cell('pricePaise');
    const name = await cell('name').innerText();
    // A selling price above MRP is refused and stays marked for fixing.
    const current = Number((await price.innerText()).replace(/[^\d.]/g, ''));
    await price.dblclick();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.type('999999');
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(price).toHaveClass(/cell-error/);
    await expect(page.getByRole('region', { name: 'Unsaved changes' })).toBeVisible();
    await page.getByRole('button', { name: 'Discard' }).click();
    await expect(page.getByRole('region', { name: 'Unsaved changes' })).toBeHidden();
    await expect(price).not.toHaveClass(/cell-error/);
    const next = `${Math.max(1, current - 1 - Math.floor(Math.random() * 20))}`;
    await price.dblclick();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.type(next);
    await page.keyboard.press('Enter');
    await expect(price).toHaveClass(/cell-dirty/);
    const bar = page.getByRole('region', { name: 'Unsaved changes' });
    await expect(bar).toContainText('1 unsaved change');
    await bar.getByRole('button', { name: 'Review' }).click();
    const review = page.getByRole('dialog', { name: 'Review changes' });
    await expect(review).toContainText(name);
    await expect(review).toContainText(`₹${next}.00`);
    await review.getByRole('button', { name: /^Save 1 change/ }).click();
    await expect(bar).toBeHidden();
    await page.reload();
    await page.getByLabel('Search products').fill(name);
    await expect(cell('pricePaise')).toHaveText(`₹${Number(next).toLocaleString('en-IN')}`);
  });

  test('adjusts stock and sees it in the movement log', async ({ page }) => {
    const note = `E2E delivery ${unique()}`;
    await page.goto('/admin/inventory');
    await page.getByRole('tab', { name: /Stock by model/ }).click();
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
    await expect(page.getByText('TINY10')).toBeVisible();

    await page.goto('/admin/tally');
    await expect(page.getByRole('heading', { name: /NOT CONNECTED YET/ })).toBeVisible();

    await page.goto('/admin/labels');
    // This test is signed in as super admin and can design labels.
    await expect(page.getByRole('tab', { name: 'Design labels' })).toBeVisible();
    // The barcode is drawn in the browser at the label's real size and has visible bars.
    const label = page.getByLabel('Label preview').getByRole('img').first();
    await expect(label).toBeVisible();
    await expect(label).toHaveAccessibleName(/^Barcode \d{7}$/);
    expect((await label.boundingBox())!.width).toBeGreaterThan(50);
    expect(await label.locator('svg path, svg rect').count()).toBeGreaterThan(0);

    await page.goto('/admin/team');
    await expect(page.getByRole('heading', { name: /SERIES CODE PREFIXES/ })).toBeVisible();
    await expect(page.getByText(/^\d{6}$/).first()).toBeVisible();

    await page.goto('/admin/audit');
    await expect(page.getByRole('heading', { name: 'AUDIT LOGS.' })).toBeVisible();
    await expect(page.getByRole('table')).toBeVisible();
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
    const nav = page.getByRole('navigation', { name: 'Control room navigation' });
    // Delivery staff see their orders and the events they pack for, nothing else.
    await expect(nav.getByRole('link')).toHaveText(['Events', 'Orders & delivery']);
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

  test('issues a UPI bill from the desk without discount powers', async ({ page }, testInfo) => {
    await page.goto('/admin');
    await expect(page).toHaveURL(/\/admin\/billing$/);
    await expect(page.getByRole('heading', { name: 'BILLING DESK.' })).toBeVisible();
    const nav = page.getByRole('navigation', { name: 'Control room navigation' });
    await expect(page.getByRole('tab', { name: 'Bill settings' })).toHaveCount(0);
    // Sellers see the billing desk and events (to scan stall stock), nothing else.
    await expect(nav.getByRole('link')).toHaveText(['Billing desk', 'Events']);
    await expect(page.getByRole('button', { name: /Custom item/ })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: /INVOICE A PAID WEBSITE ORDER/ })).toHaveCount(
      0,
    );
    await page.screenshot({
      path: `artifacts/final-qa/seller-billing-${testInfo.project.name}.png`,
      fullPage: true,
    });

    // The scan box is ready on arrival, so the first scan needs no click.
    const scan = page.getByLabel('Scan a label or type a SKU');
    await expect(scan).toBeFocused();
    await page.getByLabel('Name', { exact: true }).fill(`Walk-in ${unique()}`);
    // A scanner types the code and presses Enter in one burst; the desk adds it at once.
    await scan.fill('482916-P000001');
    await scan.press('Enter');
    const rows = page.locator('table.desk-table tbody tr');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('Blue Sports Car');
    await expect(page.getByLabel('Last scanned')).toContainText('Blue Sports Car');
    // An older model without SKUs: scanning it again adds one more to its row.
    await scan.fill('482916-P000001');
    await scan.press('Enter');
    await expect(page.getByLabel('Row 1 quantity')).toHaveValue('2');
    await expect(rows).toHaveCount(1);
    await expect(page.getByLabel('Row 1 discount')).toBeDisabled();
    await scan.fill('NO-SUCH-CODE-1');
    await scan.press('Enter');
    await expect(
      page.getByRole('status').filter({ hasText: 'No piece has the SKU' }),
    ).toBeVisible();
    await page.getByLabel('Row 1 quantity').fill('1');
    // One tap: the whole bill is paid by UPI.
    await page.getByRole('radio', { name: 'UPI' }).click();
    await page.getByRole('button', { name: 'Submit' }).click();
    await expect(page).toHaveURL(/\/admin\/billing\/invoices\//);
    await expect(page.getByRole('heading', { name: /^TK-\d{4}-\d{6}$/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /Print \/ Save PDF/ })).toBeVisible();
    await page.screenshot({
      path: `artifacts/final-qa/offline-invoice-${testInfo.project.name}.png`,
      fullPage: true,
    });
    const download = page.waitForEvent('download');
    await page.getByRole('link', { name: /Download invoice/ }).click();
    expect((await download).suggestedFilename()).toMatch(/^TK-\d{4}-\d{6}\.html$/);
    await expect(page.getByText('UPI')).toBeVisible();
  });

  test('takes a split cash and UPI payment', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name === 'mobile', desktopOnly);
    await page.goto('/admin/billing');
    const scan = page.getByLabel('Scan a label or type a SKU');
    await scan.fill('482916-P000001');
    await scan.press('Enter');
    await expect(page.locator('table.desk-table tbody tr')).toHaveCount(1);
    await page.getByRole('radio', { name: 'Split' }).click();
    await page.getByLabel('Cash amount').fill('100');
    await expect(page.getByText('To collect ₹1,199')).toBeVisible();
    await page.getByRole('button', { name: 'Put the rest on UPI' }).click();
    await expect(page.getByText('Paid in full')).toBeVisible();
    await page.getByRole('button', { name: 'Submit' }).click();
    await expect(page).toHaveURL(/\/admin\/billing\/invoices\//);
    await expect(page.getByText('Paid by Cash')).toBeVisible();
    await expect(page.getByText(/Paid by UPI/)).toBeVisible();
  });

  test('edits its own bill the same day: original cancelled, replacement tagged Edited', async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name === 'mobile', desktopOnly);
    await page.goto('/admin/billing');
    const scan = page.getByLabel('Scan a label or type a SKU');
    for (let index = 0; index < 2; index += 1) {
      await scan.fill('482916-P000001');
      await scan.press('Enter');
    }
    await expect(page.getByLabel('Row 1 quantity')).toHaveValue('2');
    await page.getByRole('button', { name: 'Submit' }).click();
    const original = page.getByRole('heading', { name: /^TK-\d{4}-\d{6}$/ });
    await expect(original).toBeVisible();
    const originalNumber = await original.innerText();
    await page.getByRole('button', { name: 'Edit bill' }).click();
    await expect(page.locator('.pos-editing')).toContainText(`Editing ${originalNumber}.`);
    await expect(page.getByLabel('Row 1 quantity')).toHaveValue('2');
    await page.getByLabel('Row 1 quantity').fill('1');
    await page.getByLabel('Reason for editing').fill('Customer returned one car');
    await page.getByRole('button', { name: 'Submit' }).click();
    await expect(page.getByText(`Edited bill. Replaces`)).toBeVisible();
    await expect(page.getByText('Edited', { exact: true })).toBeVisible();
    await page.getByRole('link', { name: originalNumber }).click();
    await expect(page.getByText('Replaced', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Edit bill' })).toHaveCount(0);
  });
});

test.describe('admin billing desk', () => {
  test.use({ storageState: authFile('admin') });

  test('bills each SKU at its sticker price, single cars from a set and a row discount', async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name === 'mobile', desktopOnly);
    const brand = `E2E Desk ${unique()}`;
    await page.goto('/admin/billing');
    const csrf = ((await (await page.request.get('/api/auth/me')).json()) as { csrfToken: string })
      .csrfToken;
    const stocked = await page.request.post('/api/admin/stock-in', {
      headers: { 'X-CSRF-Token': csrf, Origin: new URL(page.url()).origin },
      data: {
        supplierName: `E2E Supplier ${unique()}`,
        rows: [
          { name: 'Ferrari F80', brand, purchasePricePaise: 75254, stickerPricePaise: 99900 },
          {
            name: 'BMW Set',
            brand,
            purchasePricePaise: 306684,
            stickerPricePaise: 399900,
            piecesInSet: 6,
          },
        ],
      },
    });
    expect(stocked.status()).toBe(201);
    const pieces = (
      (await stocked.json()) as { receipt: { pieces: { code: string; name: string }[] } }
    ).receipt.pieces;
    const f80 = pieces.find((piece) => piece.name === 'Ferrari F80')!.code;
    const set = pieces.find((piece) => piece.name === 'BMW Set')!.code;
    await page.goto('/admin/billing');
    await page.getByLabel('Selling at').selectOption('');
    const scan = page.getByLabel('Scan a label or type a SKU');
    await scan.fill(f80);
    await scan.press('Enter');
    await scan.fill(set);
    await scan.press('Enter');
    const rows = page.locator('table.desk-table tbody tr');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText(f80);
    await expect(rows.nth(0)).toContainText('₹999');
    await expect(rows.nth(1)).toContainText('Whole set of 6');
    // Scanning the same label twice is refused.
    await scan.fill(f80);
    await scan.press('Enter');
    await expect(
      page.getByRole('status').filter({ hasText: 'already on this bill' }),
    ).toBeVisible();
    await rows
      .nth(1)
      .getByRole('button', { name: /Sell single cars instead/ })
      .click();
    await page.getByLabel('Row 2 quantity').fill('2');
    await page.getByLabel('Row 2 price').fill('700');
    await page.getByLabel('Row 1 discount').fill('49');
    await expect(page.locator('.desk-grand')).toContainText('₹2,350');
    await page.getByRole('radio', { name: 'Card' }).click();
    await page.getByRole('button', { name: 'Submit' }).click();
    await expect(page.getByRole('heading', { name: /^TK-\d{4}-\d{6}$/ })).toBeVisible();
    await expect(page.getByText(f80)).toBeVisible();
    await expect(page.getByText(/BMW Set · 2 cars from a set of 6/)).toBeVisible();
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
    await expect(page.getByRole('heading', { name: 'BILLING DESK.' })).toBeVisible();
    await expectNoHorizontalScroll(page);
  });
});

test.describe('events', () => {
  test.use({ storageState: authFile('superadmin') });

  test('taking stock to an event freezes it online and bringing it back unfreezes it', async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name === 'mobile', desktopOnly);
    const product = await findProduct(page, '1969 Chevrolet Camaro');
    const code = (
      (await (await page.request.get(`/api/admin/products/${product.id}`)).json()) as {
        product: { code: string; available: number };
      }
    ).product;
    const name = `E2E Fair ${unique()}`;
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    await page.goto('/admin/events');
    await page.getByRole('button', { name: 'New event' }).click();
    const dialog = page.getByRole('dialog', { name: 'New event' });
    await dialog.getByLabel('Event name').fill(name);
    await dialog.getByLabel('Starts').fill(`${today}T00:00`);
    await dialog.getByLabel('Ends').fill(`${today}T23:59`);
    await dialog.getByRole('button', { name: 'Create event' }).click();
    await page.getByRole('link', { name }).click();

    const scan = page.getByLabel(/Scan items to take out/);
    for (let index = 0; index < code.available; index += 1) {
      await scan.fill(code.code);
      await scan.press('Enter');
      await expect(page.locator('.pos-feedback')).toContainText(`${index + 1} at the stall`);
    }
    await page.goto(`/product/${product.id}`);
    await expect(page.getByText(`At event · ${name}`)).toBeVisible();

    await page.goBack();
    await expect(page.locator('.event-clock')).toContainText('closes by itself');
    // One comes back by scanning; ending the event returns the rest without scanning.
    await page.getByRole('radio', { name: /Bring back/ }).click();
    const back = page.getByLabel(/Scan items coming back/);
    await back.fill(code.code);
    await back.press('Enter');
    await expect(page.locator('.pos-feedback')).toContainText('brought back');
    page.once('dialog', (dialog) => void dialog.accept());
    await page.getByRole('button', { name: 'End event now' }).click();
    await expect(page.getByText('Closed', { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'EVENT REPORT' })).toBeVisible();
    const report = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download report (PDF)' }).click();
    expect((await report).suggestedFilename()).toMatch(/^tiny-kars-event-.+\.pdf$/);
    await page.goto(`/product/${product.id}`);
    await expect(page.getByText(`At event · ${name}`)).toHaveCount(0);
  });

  test('builds the event-day message from the super admin details and shows shoppers directions', async ({
    page,
    browser,
  }, testInfo) => {
    test.skip(testInfo.project.name === 'mobile', desktopOnly);
    const name = `E2E Expo ${unique()}`;
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    await page.goto('/admin/events');
    await page.getByRole('button', { name: 'New event' }).click();
    const dialog = page.getByRole('dialog', { name: 'New event' });
    await dialog.getByLabel('Event name').fill(name);
    await dialog.getByLabel('Starts').fill(`${today}T00:00`);
    await dialog.getByLabel('Ends').fill(`${today}T23:59`);
    await dialog.getByRole('button', { name: 'Create event' }).click();
    await page.getByRole('link', { name }).click();
    await page.getByLabel('Venue', { exact: true }).fill('HITEX Exhibition Centre');
    await page.getByLabel('Stall or hall').fill('Hall 2, Stall 18');
    await page.getByLabel('Map link for directions').fill('https://maps.app.goo.gl/e2e');
    await page.getByLabel('Opening hours').fill('11 am – 9 pm');
    const preview = page.locator('.event-popup-preview');
    await expect(preview).toContainText('Hall 2, Stall 18, HITEX Exhibition Centre');
    await expect(preview).toContainText('11 am – 9 pm');
    await page.getByLabel(/Show this message/).check();
    await page.getByRole('button', { name: 'Save message' }).click();
    await expect(page.getByText('Shoppers will see:')).toBeVisible();

    // A shopper opening the shop today gets the message once, with directions.
    const shopper = await browser.newContext({ storageState: authFile('collector') });
    const shop = await shopper.newPage();
    await shop.goto('/');
    const popup = shop.getByRole('dialog', { name: `Tiny Kars at ${name}` });
    await expect(popup).toContainText('Hall 2, Stall 18, HITEX Exhibition Centre');
    await expect(popup.getByRole('link', { name: 'Get directions' })).toHaveAttribute(
      'href',
      'https://maps.app.goo.gl/e2e',
    );
    await popup.getByRole('button', { name: 'Got it' }).click();
    await shop.reload();
    await expect(shop.locator('.announcement-event')).toContainText(`Tiny Kars is at ${name}`);
    await expect(shop.getByRole('dialog')).toHaveCount(0);
    await shopper.close();

    // Switch it off again so other tests start from a quiet home page.
    await page.getByLabel(/Show this message/).uncheck();
    await page.getByRole('button', { name: 'Save message' }).click();
    await expect(page.getByText('Preview (switched off):')).toBeVisible();
  });
});

test.describe('purchases', () => {
  test.use({ storageState: authFile('admin') });

  test('reveals a missing brand or invalid price on a distant row without saving', async ({
    page,
  }) => {
    await page.goto('/admin/purchases/new');
    const { default: writeXlsxFile } = await import('write-excel-file/node');
    const buffer = await writeXlsxFile([
      ['PRODUCT NAME', 'PRODUCT BRAND', 'COST PRICE', 'STICKER PRICE', 'QTY'],
      ['Roadster', 'Acme', 120, 200, 23],
      ['Roadster', '', 120, -10, 1],
    ]).toBuffer();
    await page.getByLabel('Supplier invoice file').setInputFiles({
      name: 'review.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer,
    });
    await expect(page.getByLabel('Row 24 SKU')).toBeAttached();
    await page.getByLabel('Supplier', { exact: true }).fill('Sample supplier');
    const save = page.getByRole('button', { name: 'Save and give SKUs' });
    const brand = page.getByLabel('Row 24 brand');
    const attempts: string[] = [];
    page.on('request', (req) => {
      if (req.url().endsWith('/api/admin/stock-in')) attempts.push(req.method());
    });
    await save.click();
    await expect(page.locator('.form-error')).toContainText('Row 24: type the brand.');
    await expect(brand).toBeFocused();
    await expect(brand).toBeInViewport();
    await brand.fill('Acme');
    await save.click();
    await expect(page.getByLabel('Row 24 sticker price')).toBeFocused();
    await expect(page.getByLabel('Row 24 sticker price')).toBeInViewport();
    await page.getByRole('button', { name: 'Add row' }).click();
    await expect(page.getByLabel('Row 25 product name')).toBeFocused();
    await expect(page.getByLabel('Row 25 product name')).toBeInViewport();
    expect(attempts).toEqual([]);
  });

  test('can reach both ends of a long stock sheet from the first row', async ({ page }) => {
    await page.goto('/admin/purchases/new');
    const { default: writeXlsxFile } = await import('write-excel-file/node');
    const buffer = await writeXlsxFile([
      ['PRODUCT NAME', 'QTY'],
      ['Roadster', 24],
    ]).toBuffer();
    await page.getByLabel('Supplier invoice file').setInputFiles({
      name: 'delivery.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer,
    });
    await expect(page.getByLabel('Row 24 SKU')).toBeAttached();
    const sheet = page.locator('.table-wrap:has(table.sheet)');
    await sheet.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    const left = page.getByRole('button', { name: 'Scroll columns left' });
    const right = page.getByRole('button', { name: 'Scroll columns right' });
    await expect(right).toBeInViewport();
    await expect(left).toBeDisabled();
    await expect(page.getByLabel('Row 1 SKU')).toBeInViewport();
    await expect(
      page.getByRole('button', { name: 'Delete row 1', exact: true }),
    ).not.toBeInViewport();
    await right.click();
    await expect(left).toBeEnabled();
    const slider = page.getByRole('slider', { name: 'Scroll stock columns' });
    await slider.press('End');
    await expect(right).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Delete row 1', exact: true })).toBeInViewport();
    await page.getByLabel('Row 1 sticker price').fill('399');
    await left.click();
    await expect(right).toBeEnabled();
    await slider.press('Home');
    await expect(left).toBeDisabled();
    await expect(page.getByLabel('Row 1 SKU')).toBeInViewport();
    await expect(page.getByLabel('Row 1 sticker price')).toHaveValue('399');
    await sheet.evaluate((el) => el.scrollTo(el.scrollWidth, el.scrollHeight));
    await expect(right).toBeDisabled();
    await expect(page.getByRole('columnheader', { name: 'Margin ₹' })).toBeInViewport();
    await expect(page.getByRole('button', { name: 'Delete row 24' })).toBeInViewport();
    await expectNoHorizontalScroll(page);
    await page.setViewportSize({ width: 2200, height: 900 });
    await expect(slider).toBeHidden();
  });

  test('shows the eight Excel columns first and imports the downloaded template', async ({
    page,
  }) => {
    await page.goto('/admin/purchases/new');
    await page.getByRole('button', { name: 'Preview sample formats' }).click();
    const preview = page.getByRole('dialog', { name: 'Stock upload formats' });
    await expect(preview.getByRole('columnheader')).toHaveText([
      'PRODUCT NAME',
      'PRODUCT BRAND',
      'SCALE',
      'QTY',
      'PIECES IN SET',
      'COST PRICE',
      'STICKER PRICE',
      'SKU',
    ]);
    await expect(preview).toContainText('manual entry');
    await expectNoHorizontalScroll(page);
    const sample = page.waitForEvent('download');
    await preview.getByRole('button', { name: 'Download Excel template' }).click();
    const file = await sample;
    expect(file.suggestedFilename()).toBe('tiny-kars-stock-template.xlsx');
    await page.keyboard.press('Escape');
    const upload = page.getByLabel('Supplier invoice file');
    const mimeType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    await upload.setInputFiles({
      name: file.suggestedFilename(),
      mimeType,
      buffer: await readFile(await file.path()),
    });
    await expect(page.getByText('3 pieces read from the sheet')).toBeVisible();
    await expect(page.getByLabel('Row 1 product name')).toHaveValue('Roadster');
    await expect(page.getByLabel('Row 2 brand')).toHaveValue('Hot Wheels');
    await expect(page.getByLabel('Row 2 scale')).toHaveValue('1:64');
    await expect(page.getByLabel('Row 2 SKU')).toHaveValue('');
    await expect(page.getByLabel('Row 3 pieces in set')).toHaveValue('1');
    await expect(page.getByLabel('Row 3 purchase price')).toHaveValue('330');
    await expect(page.getByLabel('Row 3 sticker price')).toHaveValue('399');
    const { default: writeXlsxFile } = await import('write-excel-file/node');
    for (const qty of [1.5, 501]) {
      const buffer = await writeXlsxFile([
        ['PRODUCT NAME', 'QTY'],
        ['Car', qty],
      ]).toBuffer();
      await upload.setInputFiles({ name: 'invalid.xlsx', mimeType, buffer });
      await expect(page.locator('.form-error')).toContainText(
        qty > 500 ? 'exceeds 500' : 'positive whole number',
      );
      await expect(page.locator('.stock-in-file')).toContainText(file.suggestedFilename());
    }
  });

  test('previews and imports the sample PDF, assigns barcodes and exports stock', async ({
    page,
  }) => {
    await page.goto('/admin/purchases');
    const add = page.getByRole('link', { name: 'Add stock' });
    const pdf = page.getByRole('button', { name: 'Export PDF' });
    await expect(add).toBeVisible();
    const left = (await pdf.boundingBox())!;
    const right = (await add.boundingBox())!;
    expect(Math.abs(left.y - right.y)).toBeLessThan(3);
    expect(right.x).toBeGreaterThanOrEqual(left.x + left.width);
    await expectNoHorizontalScroll(page);
    await add.click();
    await page.getByRole('button', { name: 'Preview sample formats' }).click();
    const preview = page.getByRole('dialog', { name: 'Stock upload formats' });
    await preview.getByRole('button', { name: 'PDF invoice' }).click();
    await expect(preview).toContainText('2 lines → 3 barcodes');
    const sample = page.waitForEvent('download');
    await preview.getByRole('button', { name: 'Download sample PDF' }).click();
    const file = await sample;
    await preview.getByRole('button', { name: 'Close dialog' }).click();
    const supplier = page.getByLabel('Supplier', { exact: true });
    await expect(supplier).toHaveValue('');
    await page.getByLabel('Supplier invoice file').setInputFiles({
      name: file.suggestedFilename(),
      mimeType: 'application/pdf',
      buffer: await readFile(await file.path()),
    });
    await expect(page.getByText('Read 2 lines (3 pieces)', { exact: false })).toBeVisible();
    await expect(supplier).toHaveValue('Sample Diecast Supply');
    await expect(page.getByLabel('Supplier invoice no.')).toHaveValue('SAMPLE-001');
    await expect(page.getByLabel('Invoice date')).toHaveValue('2026-12-01');
    await expect(page.getByLabel('Shipping ₹')).toHaveValue('30.00');
    for (const [index, price] of ['165.00', '165.00', '330.00'].entries()) {
      await expect(page.getByLabel(`Row ${index + 1} purchase price`)).toHaveAttribute(
        'placeholder',
        price,
      );
      await expect(page.getByLabel(`Row ${index + 1} SKU`)).toHaveValue('');
    }
    await expectNoHorizontalScroll(page);
    const reference = 'TEST-' + unique();
    await page.getByLabel('Supplier invoice no.').fill(reference);
    await page.getByRole('button', { name: 'Fill blank sticker prices' }).click();
    await page.getByRole('button', { name: 'Save and give SKUs' }).click();
    await expect(page.getByRole('heading', { name: /^PR-/ })).toBeVisible();
    const skus = page.locator('table.sheet tbody tr td:first-child');
    await expect(skus).toHaveCount(3);
    const codes = (await skus.allInnerTexts()).map((code) => code.trim());
    expect(new Set(codes).size).toBe(3);
    for (const code of codes) expect(code).toMatch(/^[1-9]\d{6}$/);
    await expect(page.getByRole('link', { name: 'Print labels' })).toHaveAttribute(
      'href',
      '/admin/labels?codes=' + codes.join(','),
    );
    await page.getByRole('link', { name: 'Print labels' }).click();
    await page.getByRole('button', { name: 'Print preview' }).click();
    const labels = page.getByRole('dialog', { name: /Print preview · 3 labels/ });
    for (const code of codes) {
      await expect(labels.getByRole('img', { name: 'Barcode ' + code })).toBeVisible();
    }
    await expectNoHorizontalScroll(page);
    await page.keyboard.press('Escape');
    for (const [path, label, search, title] of [
      ['purchases', 'Search stock in', reference, 'Stock in'],
      ['inventory', 'Search stock sheet', codes[0], 'Stock sheet'],
    ]) {
      await page.goto('/admin/' + path);
      await page.getByLabel(label).fill(search);
      await expect(page.locator('table tbody tr')).toHaveCount(1);
      await expect(page.locator('table tbody')).toContainText(search);
      const report = page.waitForEvent('download');
      await pdf.click();
      const document = await PDFDocument.load(await readFile(await (await report).path()));
      expect(document.getTitle()).toBe(title);
      expect(document.getPageCount()).toBe(1);
      await expectNoHorizontalScroll(page);
    }
  });

  test('stocks in a delivery from an Excel sheet and gives every piece its own SKU', async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name === 'mobile', desktopOnly);
    const brand = `E2E Brand ${unique()}`;
    const { default: writeXlsxFile } = await import('write-excel-file/node');
    // The shop's own sheet layout: one row per piece, with a quantity column for repeats.
    const buffer = await writeXlsxFile([
      ['SKU', 'PRODUCT NAME', 'SCALE', 'PRODUCT BRAND', 'COST PRICE', 'STICKER PRICE', 'QTY'].map(
        (value) => ({ value }),
      ),
      ['', 'Nissan Skyline GT-R', '1:64', brand, 1389, 1399, 2].map((value) => ({ value })),
      ['', 'Porsche 911 GT3 R', '1:64', brand, 3990, 4000, 1].map((value) => ({ value })),
    ]).toBuffer();
    await page.goto('/admin/purchases/new');
    await page.getByLabel('Supplier invoice file').setInputFiles({
      name: 'delivery.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer,
    });
    await expect(page.getByText('3 pieces read from the sheet')).toBeVisible();
    await expect(page.getByLabel('Row 2 product name')).toHaveValue('Nissan Skyline GT-R');
    await expect(page.getByLabel('Row 3 sticker price')).toHaveValue('4000');
    await page.getByLabel('Supplier', { exact: true }).fill(`E2E Supplier ${unique()}`);
    await page.getByRole('button', { name: 'Save and give SKUs' }).click();
    await expect(page.getByRole('heading', { name: /^PR-/ })).toBeVisible();
    const skus = page.locator('table.sheet tbody tr td:first-child');
    await expect(skus).toHaveCount(3);
    for (const text of await skus.allInnerTexts()) expect(text.trim()).toMatch(/^[1-9]\d{6}$/);
    await expect(page.getByRole('link', { name: 'Print labels' })).toHaveAttribute(
      'href',
      /\/admin\/labels\?codes=\d{7},\d{7},\d{7}$/,
    );

    // The stock sheet lists the three pieces, ready to tick for labels.
    await page.goto('/admin/inventory');
    await page.getByLabel('Search stock sheet').fill(brand);
    const rows = page.locator('table.stock-sheet tbody tr');
    await expect(rows).toHaveCount(3);
    await expect(rows.first()).toContainText('In stock');
    await expect(page.locator('.stock-sheet-bar')).toContainText('3 pieces');
    await page.getByLabel('Tick every row on this page').check();
    await expect(page.getByRole('link', { name: 'Print 3 labels' })).toBeVisible();
  });
});

test.describe('label designer', () => {
  test.use({ storageState: authFile('superadmin') });

  test('edits existing sticker text and replaces a detailed logo without changing the SKU', async ({
    page,
  }) => {
    await page.goto('/admin/labels');
    const preview = page.getByLabel('Label preview');
    await expect(preview).toContainText('www.tinykars.com');
    await expect(preview).toContainText('Insta : @tinykars');
    await expect(preview).toContainText('000899');
    await expect(preview).not.toContainText('₹');
    await expect(preview.locator('img')).toHaveJSProperty('naturalWidth', 400);
    await page.getByRole('tab', { name: 'Design labels' }).click();
    await page.getByRole('button', { name: 'Copy design' }).click();
    await expect(page.getByLabel('Design name')).toHaveValue(/ copy$/);
    const copy = 'Logo test ' + unique();
    await page.getByLabel('Design name').fill(copy);
    const canvas = page.locator('.designer-canvas');
    await canvas.getByText('www.tinykars.com', { exact: true }).click();
    const text = page.getByLabel('Edit sticker text');
    await expect(text).toBeFocused();
    await text.fill('tinykars.com');
    await text.press('Enter');
    await expect(canvas.getByText('tinykars.com', { exact: true })).toBeVisible();
    await canvas.locator('.label-image').click();
    const replace = page.getByRole('button', { name: 'Replace image or logo' });
    await expect(replace).toBeVisible();
    await expectNoHorizontalScroll(page);
    const [picker] = await Promise.all([
      page.waitForEvent('filechooser'),
      replace.click({ timeout: 5000 }),
    ]);
    // A detailed transparent PNG would overflow the former one-shot PNG limit.
    const { randomBytes } = await import('node:crypto');
    const { default: sharp } = await import('sharp');
    const buffer = await sharp(randomBytes(600 * 600 * 4), {
      raw: { width: 600, height: 600, channels: 4 },
    })
      .png()
      .toBuffer();
    await picker.setFiles({ name: 'detailed.png', mimeType: 'image/png', buffer });
    await expect(canvas.locator('.label-image')).toHaveAttribute('src', /^data:image\/png;base64,/);
    const url = await canvas.locator('.label-image').getAttribute('src');
    expect(url!.length).toBeLessThanOrEqual(190000);
    await page.getByRole('button', { name: 'Save design' }).click();
    await expect(page.getByRole('button', { name: 'Saved' })).toBeVisible();
    await page.reload();
    const design = page.getByLabel('Label design');
    const option = design.locator('option', { hasText: copy });
    await design.selectOption((await option.getAttribute('value'))!);
    await expect(preview.getByText('tinykars.com', { exact: true })).toBeVisible();
    await expect(preview.locator('.label-image')).toHaveAttribute('src', url!);
    await expect(preview.getByRole('img', { name: 'Barcode 1000123' })).toBeVisible();
    await expectNoHorizontalScroll(page);
  });

  test('designs a label by adding, dragging and saving, then prints with it', async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name === 'mobile', desktopOnly);
    const name = `E2E tag ${unique()}`;
    await page.goto('/admin/labels');
    await page.getByRole('tab', { name: 'Design labels' }).click();
    // Start from a ready-made layout, like a label app's template gallery.
    await page.getByRole('button', { name: 'New from a layout' }).click();
    const gallery = page.getByRole('dialog', { name: 'New label design' });
    await gallery.getByRole('button', { name: /Shelf tag/ }).click();
    await expect(page.getByLabel('Design name')).toHaveValue(/^Shelf tag 50 × 25$/);
    await page.getByLabel('Design name').fill(name);
    await page.getByLabel('Add a text field').selectOption('custom');
    await page.getByLabel('Text', { exact: true }).fill('COLLECTOR GRADE');
    const added = page.locator('.designer-canvas .label-el-selected');
    await expect(added).toContainText('COLLECTOR GRADE');
    // Dragging moves it in 0.5 mm steps; the position boxes follow, and undo puts it back.
    const before = await page.getByLabel('Left mm').inputValue();
    const box = (await added.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 40, box.y + box.height / 2, { steps: 5 });
    await page.mouse.up();
    await expect(page.getByLabel('Left mm')).not.toHaveValue(before);
    await page.getByRole('button', { name: 'Undo (Ctrl+Z)' }).click();
    await expect(page.getByLabel('Left mm')).toHaveValue(before);
    await page.getByRole('button', { name: 'Add QR code' }).click();
    await expect(
      page.locator('.designer-canvas').getByRole('img', { name: /^QR code \d{7}$/ }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Save design' }).click();
    await expect(page.getByRole('button', { name: 'Saved' })).toBeVisible();
    await page.getByRole('tab', { name: 'Print labels' }).click();
    const option = page.getByLabel('Label design').locator('option', { hasText: name });
    await page.getByLabel('Label design').selectOption((await option.getAttribute('value'))!);
    await expect(page.getByLabel('Label preview')).toContainText('COLLECTOR GRADE');
    await expect(
      page.getByLabel('Label preview').getByRole('img', { name: /^QR code/ }),
    ).toBeVisible();
  });
});

test.describe('previews, themes and label files', () => {
  test.use({ storageState: authFile('superadmin') });

  test('switches dark and light mode and remembers it', async ({ page }) => {
    await page.goto('/admin/billing');
    await expect(page.locator('body')).toHaveClass(/staff-light/);
    await page.getByRole('button', { name: 'Switch to dark mode' }).click();
    await expect(page.locator('body')).not.toHaveClass(/staff-light/);
    await page.reload();
    await expect(page.getByRole('button', { name: 'Switch to light mode' })).toBeVisible();
    await page.getByRole('button', { name: 'Switch to light mode' }).click();
    await expect(page.locator('body')).toHaveClass(/staff-light/);
  });

  test('previews a bill before saving it', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name === 'mobile', desktopOnly);
    await page.goto('/admin/billing');
    const scan = page.getByLabel('Scan a label or type a SKU');
    await scan.fill('482916-P000001');
    await scan.press('Enter');
    await page.getByRole('button', { name: 'Preview' }).click();
    const preview = page.getByRole('dialog', { name: 'Bill preview' });
    await expect(preview).toContainText('Blue Sports Car');
    await expect(preview).toContainText('Number given on submit');
    await expect(preview).not.toContainText('Not charged');
    await expect(preview.getByText(/^Tax/)).toHaveCount(0);
    await preview.getByRole('button', { name: 'Back to the bill' }).click();
    await expect(page.locator('table.desk-table tbody tr')).toHaveCount(1);
  });

  test('exports a label design, imports it back and previews the print', async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name === 'mobile', desktopOnly);
    await page.goto('/admin/labels');
    await page.getByRole('tab', { name: 'Design labels' }).click();
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export', exact: true }).click();
    const file = JSON.parse(
      await (await import('node:fs/promises')).readFile((await (await download).path())!, 'utf8'),
    );
    expect(file.format).toBe('tiny-kars-label-v1');
    const name = `E2E imported ${unique()}`;
    await page.getByLabel('Import a label design or picture').setInputFiles({
      name: 'shop.label.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ ...file, name })),
    });
    await expect(page.getByRole('button', { name: new RegExp(name) })).toBeVisible();
    await expect(page.getByLabel('Design name')).toHaveValue(name);

    // Two fresh pieces to label: the roll preview shows one page per label.
    const csrf = ((await (await page.request.get('/api/auth/me')).json()) as { csrfToken: string })
      .csrfToken;
    const stocked = await page.request.post('/api/admin/stock-in', {
      headers: { 'X-CSRF-Token': csrf, Origin: new URL(page.url()).origin },
      data: {
        supplierName: `E2E Supplier ${unique()}`,
        rows: ['101692', '101693'].map((sku, index) => ({
          sku,
          name: `E2E Label Car ${unique()}`,
          brand: 'Acme',
          purchasePricePaise: 10000,
          stickerPricePaise: index ? 19900 : 17900,
        })),
      },
    });
    const codes = (
      (await stocked.json()) as { receipt: { pieces: { code: string }[] } }
    ).receipt.pieces.map((piece) => piece.code);
    await page.goto(`/admin/labels?codes=${codes.join(',')}`);
    await expect(page.locator('table.sheet tbody tr')).toHaveCount(2);
    await page.getByLabel('Paper').selectOption('roll');
    await page.getByRole('button', { name: 'Print preview' }).click();
    const pages = page.locator('.label-preview-pages .label-roll-page');
    await expect(pages).toHaveCount(2);
    for (const [sku, price] of [
      ['101692', '000179'],
      ['101693', '000199'],
    ]) {
      const sticker = pages.filter({ hasText: sku });
      await expect(sticker.getByRole('img', { name: 'Barcode ' + sku })).toBeVisible();
      await expect(sticker.locator('.label-el-text').filter({ hasText: price })).toHaveCSS(
        'transform',
        'matrix(0, 1, -1, 0, 0, 0)',
      );
      await expect(sticker).not.toContainText(/₹|Rs\.?/);
    }
    await page.evaluate(() => {
      window.print = () => {
        document.body.dataset.printReady = 'yes';
      };
    });
    await page.getByRole('dialog').getByRole('button', { name: 'Print 2 labels' }).click();
    await expect(page.locator('body')).toHaveAttribute('data-print-ready', 'yes');
    await page.emulateMedia({ media: 'print' });
    await expect(page.locator('.label-print .label-image').first()).toHaveJSProperty(
      'naturalWidth',
      400,
    );
    await page.pdf({
      path: 'artifacts/tiny-kars-sticker.pdf',
      preferCSSPageSize: true,
      printBackground: true,
      pageRanges: '1',
    });
  });
});

test.describe('print settings', () => {
  test.use({ storageState: authFile('superadmin') });
  test('edits decimal sizes, text, codes, shapes, layers and sheet settings', async ({ page }) => {
    test.setTimeout(75000);
    await page.goto('/admin/labels');
    await page.getByRole('tab', { name: 'Design labels' }).click();
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await button('Copy design').click();
    const name = 'Settings ' + unique();
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
      .toBeLessThanOrEqual(page.viewportSize()!.width + 1);
    await expect(page.getByLabel('Design name')).toHaveValue(/ copy$/);
    await page.getByLabel('Design name').fill(name);
    const canvas = page.locator('.designer-canvas');
    const props = page.locator('.designer-props');
    async function number(field: ReturnType<Page['getByLabel']>, value: string) {
      await field.fill('');
      await field.pressSequentially(value);
      await field.press('Tab');
      await expect(field).toHaveValue(value);
    }
    await number(page.locator('.designer-top').getByLabel('Width mm'), '52.5');
    await number(page.locator('.designer-top').getByLabel('Height mm'), '29.7');
    await canvas.getByText('Insta : @tinykars', { exact: true }).click();
    await page.keyboard.type('Social @tinykars');
    await page.keyboard.press('Enter');
    await expect(props.getByLabel('Text', { exact: true })).toHaveValue('Social @tinykars');
    for (const [field, value] of [
      ['Left mm', '13.5'],
      ['Top mm', '5.4'],
      ['Width mm', '27.1'],
      ['Height mm', '4.2'],
      ['Size (pt)', '8.5'],
    ])
      await number(props.getByLabel(field), value);
    await props.getByLabel('Font').selectOption('serif');
    for (const name of ['B', 'I', 'U', 'White on black', 'Shrink to fit', 'Left', 'Top']) {
      await props.getByRole('button', { name, exact: true }).click();
    }
    await props.getByLabel('Turn').selectOption('180');
    await button('Rotate 90°').click();
    await expect(props.getByLabel('Turn')).toHaveValue('270');
    await button('Undo (Ctrl+Z)').click();
    await button('Redo (Ctrl+Shift+Z)').click();
    await props.getByLabel('Turn').selectOption('0');
    await canvas.getByText('000899', { exact: true }).click();
    await expect(props.getByLabel('Words before it')).toBeFocused();
    await expect(props.getByLabel('Shows')).toHaveValue('priceNumber');
    await button('Add text').click();
    await page.getByLabel('Edit sticker text').fill('Extra');
    await page.keyboard.press('Enter');
    for (const name of [
      'Duplicate (Ctrl+D)',
      'Bring to front',
      'Send to back',
      'Delete (Del)',
      'Hide “Extra”',
      'Show “Extra”',
      'Lock “Extra”',
      '“Extra”',
    ])
      await button(name).click();
    await expect(props.getByLabel('Left mm')).toBeDisabled();
    await expect(button('Delete (Del)')).toBeDisabled();
    await expect(button('Rotate 90°')).toBeDisabled();
    await page.keyboard.press('Delete');
    await button('Unlock “Extra”').click();
    await expect(button('Delete (Del)')).toBeEnabled();
    for (const direction of [
      'Align left',
      'Align top',
      'Centre across',
      'Centre down',
      'Align right',
      'Align bottom',
    ])
      await button(direction).click();
    await button('Move “Extra” down').click();
    await button('Move “Extra” up').click();
    await button('Add barcode').click();
    await props.getByLabel('Barcode type').selectOption('code39');
    await props.getByLabel('Print the number under the bars').check();
    await props.getByLabel('Holds').selectOption('custom');
    await props.getByLabel('Text in the code').fill('ABC123');
    await expect(canvas.getByRole('img', { name: 'Barcode ABC123' })).toBeVisible();
    await button('Add QR code').click();
    await props.getByLabel('Holds').selectOption('custom');
    await props.getByLabel('Text in the code').fill('https://tinykars.com');
    await button('Add rectangle').click();
    await number(props.getByLabel('Border mm'), '0.5');
    await number(props.getByLabel('Rounded corners mm'), '1.2');
    await props.getByLabel('Fill black').check();
    for (const name of ['Add circle', 'Add line', 'Zoom in', 'Zoom out', 'Snap to grid'])
      await button(name).click();
    await expectNoHorizontalScroll(page);
    await button('Save design').click();
    await expect(button('Saved')).toBeVisible();
    await page.reload();
    const design = page.getByLabel('Label design');
    await design.selectOption(
      (await design.locator('option', { hasText: name }).getAttribute('value'))!,
    );
    const preview = page.getByLabel('Label preview');
    await expect(preview).toContainText('Social @tinykars');
    await expect(preview.getByRole('img', { name: 'Barcode ABC123' })).toBeVisible();
    await expect(preview.getByRole('img', { name: 'QR code https://tinykars.com' })).toBeVisible();
    await page.getByLabel('Paper').selectOption('sheet');
    await page.getByLabel('Sheet layout').selectOption('a4-40');
    const firstLabel = page.getByLabel('Start at label no.');
    await number(firstLabel, '40');
    await number(page.getByLabel('Across', { exact: true }), '3');
    await number(page.getByLabel('Down', { exact: true }), '8');
    await expect(firstLabel).toHaveValue('24');
    await number(firstLabel, '1');
    await number(page.getByLabel('Left margin mm'), '3.2');
    await number(page.getByLabel('Gap across mm'), '1.4');
    await number(page.getByLabel('Gap down mm'), '1.2');
    await number(page.getByLabel('Top margin mm'), '2.5');
    await page.reload();
    await expect(page.getByLabel('Top margin mm')).toHaveValue('2.5');
  });

  test('previews, saves and activates bill options and keeps issued bills unchanged', async ({
    page,
  }, info) => {
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const tab = (name: string) => page.getByRole('tab', { name, exact: true });
    const footer = 'Thanks for visiting ' + unique();
    await page.goto('/admin/billing');
    await button('Custom item').click();
    await page.getByLabel('Row 1 item').fill('Display case');
    await page.getByLabel('Row 1 price').fill('200');
    await tab('Bill settings').click();
    await expect(page.getByLabel('Legal business name')).toHaveValue('Tiny Kars');
    const version = page.getByLabel('Settings version');
    const original = await version.inputValue();
    await page.getByLabel('Business address').fill('Shop 10, Main Road');
    await page.getByLabel('Shop contact or website').fill('tinykars.com');
    await page.getByLabel('Thank-you message').fill(footer);
    await page.getByLabel('Returns or exchange terms').fill('Keep your bill for exchanges.');
    for (const label of [
      'SKU column',
      'Row numbers',
      'Discount column when unused',
      'Shipping row when free',
      'Sale channel',
      'Customer phone and email',
    ])
      await page.getByLabel(label).uncheck();
    await page.getByLabel('Total item count').check();
    await tab('New bill').click();
    await tab('Bill settings').click();
    await expect(page.getByLabel('Thank-you message')).toHaveValue(footer);
    await page.getByLabel('Tax rate (%)').fill('5');
    await button('Preview settings').click();
    const modal = page.getByRole('dialog');
    await expect(modal).toContainText('Tax (5%)');
    await expect(modal).toContainText('₹210');
    await expect(modal).toContainText(footer);
    await page.keyboard.press('Escape');
    await page.getByLabel('Tax rate (%)').fill('0');
    await expectNoHorizontalScroll(page);
    await page.screenshot({
      path: 'artifacts/final-qa/bill-settings-' + info.project.name + '.png',
      fullPage: true,
    });
    await button('Save settings draft').click();
    await expect(button('Activate for new bills')).toBeEnabled();
    await button('Activate for new bills').click();
    await expect(version.locator('option:checked')).toHaveText(/^Active/);
    await tab('New bill').click();
    await button('Preview').click();
    await expect(modal).toContainText(footer);
    await expect(modal).not.toContainText(/Not charged|Shipping|SKU|Counter sale/);
    await expect(modal.getByText(/^Tax/)).toHaveCount(0);
    await modal.getByRole('button', { name: 'Submit', exact: true }).click();
    await expect(page).toHaveURL(/\/billing\/invoices\//);
    const issuedUrl = page.url();
    const invoice = page.locator('.bill-document');
    await expect(invoice).toContainText(footer);
    await expect(invoice).toContainText('Shop 10, Main Road');
    await expect(invoice).not.toContainText(/Not charged|Shipping|SKU|Counter sale/);
    await page.emulateMedia({ media: 'print' });
    await expect(invoice).toBeVisible();
    await expect(invoice.getByText(/^Tax/)).toHaveCount(0);
    await page.emulateMedia({ media: 'screen' });
    for (const [title, ext] of [
      ['Download invoice', 'html'],
      ['Download PDF', 'pdf'],
    ]) {
      const download = page.waitForEvent('download');
      await page.getByRole('link', { name: title, exact: true }).click();
      const file = await download;
      const data = await readFile((await file.path())!);
      if (ext === 'html') {
        expect(data.toString()).toContain(footer);
        expect(data.toString()).not.toMatch(/<span>Tax|<span>Shipping|Item \/ SKU/);
      } else {
        expect((await PDFDocument.load(data)).getPageCount()).toBe(1);
        const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
        const task = getDocument({
          data: new Uint8Array(data),
          standardFontDataUrl: process.cwd() + '/node_modules/pdfjs-dist/standard_fonts/',
        });
        try {
          const pdf = await task.promise;
          const content = await (await pdf.getPage(1)).getTextContent();
          const words = content.items.map((item) => ('str' in item ? item.str : '')).join(' ');
          expect(words).toContain(footer);
          expect(words).toMatch(/Items\s+1/);
          expect(words).not.toMatch(/\b(GST|Tax|Shipping|SKU|Disc)\b|Counter sale/);
        } finally {
          await task.destroy();
        }
        await file.saveAs('artifacts/final-qa/custom-bill-' + info.project.name + '.pdf');
      }
    }
    await page.goto('/admin/billing');
    await tab('Bill settings').click();
    await version.selectOption(original);
    await button('Activate for new bills').click();
    await expect(version.locator('option:checked')).toHaveText(/^Active/);
    await page.goto(issuedUrl);
    await expect(invoice).toContainText(footer);
  });
});
