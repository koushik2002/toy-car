// One connected day in the shop, driven through the real screens as the real roles, then the
// numbers on different pages are checked against each other. It runs last (file name) and once, on
// desktop, because it changes shared stock and orders.
import { expect, test, type APIRequestContext, type Browser } from '@playwright/test';
import { authFile, findProduct, unique, type Account } from './helpers';

const BLUE_SKU = '482916-P000001';

async function as(browser: Browser, baseURL: string, account: Account) {
  const octet = () => Math.floor(Math.random() * 250) + 1;
  const context = await browser.newContext({
    baseURL,
    storageState: authFile(account),
    // Each acting person looks like their own shopper to the rate limiter.
    extraHTTPHeaders: { 'X-Forwarded-For': `10.${octet()}.${octet()}.${octet()}` },
  });
  return { context, page: await context.newPage() };
}

test('a day in the shop: receive stock, sell, ship, run an event, and the numbers agree', async ({
  browser,
}, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', 'Runs the whole day once, on desktop.');
  test.setTimeout(420_000);
  const baseURL = testInfo.project.use.baseURL as string;
  const u = unique();
  const owner = await as(browser, baseURL, 'superadmin');
  const seller = await as(browser, baseURL, 'seller');
  const admin = await as(browser, baseURL, 'admin');
  const staff = await as(browser, baseURL, 'staff');
  const shopper = await as(browser, baseURL, 'collector');
  const guest = await browser.newContext({ baseURL });
  const api = owner.context.request;

  /** A write call as the owner: the API wants the approved Origin and the CSRF token. */
  async function write(
    ctx: APIRequestContext,
    method: 'POST' | 'PUT' | 'PATCH',
    path: string,
    data: Record<string, unknown> = {},
  ) {
    const me = await (await ctx.get('/api/auth/me')).json();
    return ctx.fetch(path, {
      method,
      data,
      headers: { Origin: baseURL, 'x-csrf-token': me.csrfToken },
    });
  }
  const json = async (ctx: APIRequestContext, path: string) => {
    const response = await ctx.get(path);
    expect(response.ok(), `${path} → ${response.status()}`).toBeTruthy();
    return response.json();
  };
  const blueNow = async () => (await findProduct(owner.page, 'Blue Sports Car')).available;
  const blue = await findProduct(owner.page, 'Blue Sports Car');
  const blueAtStart = blue.available;

  try {
    await test.step('the home page shows the flagship cars on the garage photo', async () => {
      const list = await json(api, '/api/admin/products?status=live&limit=40');
      const ids = list.items
        .filter(
          (p: { images: unknown[]; available: number }) => p.images?.length && p.available > 0,
        )
        .slice(0, 6)
        .map((p: { id: string }) => p.id);
      expect(ids.length).toBe(6);
      const put = await write(api, 'PUT', '/api/admin/homepage/featured', { productIds: ids });
      expect(put.ok()).toBeTruthy();
      const home = await guest.newPage();
      await home.goto('/');
      await expect(home.getByRole('heading', { name: 'Welcome to Tiny Kars' })).toBeAttached();
      await expect(home.locator('.garage-podium')).toHaveCount(6);
      await expect(home.getByRole('link', { name: 'Shop Now', exact: true })).toBeVisible();
    });

    const modelName = `Day Car ${u}`;
    await test.step('the owner receives stock on the Purchases sheet', async () => {
      const page = owner.page;
      await page.goto('/admin/purchases');
      // Row 1: a brand-new model with only what is known. Row 2: more of an existing model.
      await page.getByLabel('Product name row 1').fill(modelName);
      await page.getByLabel('Qty row 1').fill('3');
      await page.getByLabel('Cost row 1').fill('100');
      // A new model's selling price is an optional column, shown from the Columns panel.
      const sellingColumn = async (show: boolean) => {
        await page.getByRole('button', { name: 'Columns', exact: true }).first().click();
        await page.getByLabel('Show Selling (Rs.)').setChecked(show);
        await page.getByRole('button', { name: 'Save columns' }).click();
      };
      await sellingColumn(true);
      await page.getByLabel('Selling row 1').fill('299');
      await page.getByLabel('SKU row 2').fill('Blue Sports');
      await page.getByRole('button', { name: new RegExp(`Blue Sports Car · ${BLUE_SKU}`) }).click();
      await page.getByLabel('Qty row 2').fill('2');
      await page.getByLabel('Cost row 2').fill('90');
      await expect(page.getByTestId('pg-total')).toHaveText('₹480');
      await page.getByRole('button', { name: 'SAVE', exact: true }).click();
      await expect(
        page.getByText('5 cars received. Their unique labels are ready to print.').first(),
      ).toBeVisible();
      await sellingColumn(false);
      // History: grouped by day, the purchase has a suggested name, both lines are listed.
      await expect(page.getByText(/Purchase · /).first()).toBeVisible();
      await expect(page.getByText(modelName).first()).toBeVisible();
      expect(await blueNow()).toBe(blueAtStart + 2);
      const found = await json(api, `/api/admin/products?q=${encodeURIComponent(modelName)}`);
      expect(found.items).toHaveLength(1);
      expect(found.items[0]).toMatchObject({ available: 3, published: false });
    });

    let dayUnits: { id: string; serialCode: string }[] = [];
    await test.step('the 3 new pieces are in Inventory, and a cost can be corrected in the sheet', async () => {
      const page = owner.page;
      await page.goto('/admin/inventory');
      await page.getByRole('tab', { name: 'Individual pieces' }).click();
      await page.getByLabel('Search inventory').fill(modelName);
      await expect(page.locator('.inv-code')).toHaveCount(3);
      await page.getByRole('button', { name: 'Edit', exact: true }).click();
      const firstCode = (await page.locator('.inv-code').first().innerText()).trim();
      await page.getByLabel(`${firstCode} Cost ₹`, { exact: true }).fill('120');
      await page.getByRole('button', { name: /^Save/ }).first().click();
      await expect(page.getByText('Saved 1 piece.')).toBeVisible();
      const units = (await json(api, `/api/admin/units?q=${encodeURIComponent(modelName)}`)).units;
      dayUnits = units;
      expect(units).toHaveLength(3);
      const costs = units
        .map((x: { purchasePricePaise: number }) => x.purchasePricePaise)
        .sort((a: number, b: number) => a - b);
      expect(costs).toEqual([10000, 10000, 12000]);
    });

    let invoiceId = '';
    let invoiceNo = '';
    const buyer = `Walk-in ${u}`;
    await test.step('the seller issues a counter bill and corrects it the same day', async () => {
      const page = seller.page;
      await page.goto('/admin/billing');
      await page.getByLabel('Row 1 SKU').fill(BLUE_SKU);
      await page.getByLabel('Row 1 SKU').press('Enter');
      await expect(page.getByLabel('Row 1 PRODUCT NAME')).toHaveValue('Blue Sports Car');
      await page.getByRole('button', { name: 'Auto-pick 1' }).click();
      await page.getByLabel('Customer name').fill(buyer);
      await page.getByRole('button', { name: 'SUBMIT' }).click();
      await expect(page).toHaveURL(/\/admin\/billing\/invoices\/.+/);
      invoiceId = new URL(page.url()).pathname.split('/').at(-1)!;
      invoiceNo = (await page.getByRole('heading', { name: /^TK-\d{4}-\d+$/ }).innerText()).trim();
      expect(await blueNow()).toBe(blueAtStart + 2 - 1);
      // Today's bill can be corrected by the seller; it is kept as a revision.
      await page.getByLabel('Customer name').fill(`${buyer} (edited)`);
      await page.getByRole('button', { name: 'SUBMIT' }).click();
      await page.getByLabel('Reason (optional)').fill('Spelling');
      await page.getByRole('button', { name: 'Save changes' }).click();
      await page.reload();
      await expect(page.getByLabel('Customer name')).toHaveValue(`${buyer} (edited)`);
      await expect(page.getByText(/1 revision so far/)).toBeVisible();
    });

    await test.step('only the super admin can reach a bill from an earlier date', async () => {
      const page = owner.page;
      await page.goto(`/admin/billing/invoices/${invoiceId}`);
      await page.getByLabel('Bill date').fill('2020-01-02');
      await page.getByRole('button', { name: 'SUBMIT' }).click();
      await page.getByRole('button', { name: 'Save changes' }).click();
      await page.reload();
      await expect(page.getByLabel('Bill date')).toHaveValue('2020-01-02');
      const asOwner = await api.get(`/api/billing/invoices/${invoiceId}`);
      expect(asOwner.status()).toBe(200);
      for (const who of [admin, seller]) {
        const refused = await who.context.request.get(`/api/billing/invoices/${invoiceId}`);
        expect(refused.status()).toBe(403);
      }
      await admin.page.goto(`/admin/billing/invoices/${invoiceId}`);
      await expect(admin.page.getByText('This bill is from an earlier date')).toBeVisible();
      await seller.page.goto('/admin/billing');
      await seller.page.getByRole('button', { name: 'Bill history' }).click();
      await expect(seller.page.getByText(invoiceNo)).toHaveCount(0);
    });

    let orderId = '';
    await test.step('a shopper orders online; it is packed, shipped and delivered', async () => {
      const page = shopper.page;
      await page.goto(`/product/${blue.id}`);
      await page.getByRole('button', { name: 'Buy now' }).click();
      await expect(page).toHaveURL(/\/checkout$/);
      await page.getByRole('button', { name: /Place test order/ }).click();
      await expect(page).toHaveURL(/\/account\/orders\/.+payment=confirmed/);
      orderId = new URL(page.url()).pathname.split('/').at(-1)!;
      expect(await blueNow()).toBe(blueAtStart + 2 - 1 - 1);

      // The owner packs it by scanning the exact car, then ships it.
      const { order } = await json(api, `/api/admin/orders/${orderId}`);
      const packing = owner.page;
      await packing.goto(`/admin/orders/${orderId}`);
      await packing.getByRole('button', { name: 'Start packing' }).click();
      const scan = packing.getByLabel('Scan a car for this order');
      await scan.fill(order.packingSerials[0]);
      await scan.press('Enter');
      await expect(packing.getByText(/1 of 1 verified/)).toBeVisible();
      await packing.getByLabel('Courier').fill('Blue Dart');
      await packing.getByLabel('Tracking number').fill(`BD${u}`);
      await packing.getByRole('button', { name: /Mark shipped/ }).click();
      await expect(packing.locator('.badge').filter({ hasText: 'Shipped' }).first()).toBeVisible();

      // Delivery staff take it from there.
      await staff.page.goto(`/admin/orders/${orderId}`);
      await staff.page.getByRole('button', { name: /Mark out for delivery/ }).click();
      await staff.page.getByLabel('Received by').fill('Asha Rao');
      await staff.page.getByRole('button', { name: /Confirm delivered/ }).click();
      await expect(staff.page.getByText('Received by Asha Rao').first()).toBeVisible();

      // The shopper sees it as delivered.
      await page.reload();
      await expect(page.getByText(/delivered/i).first()).toBeVisible();
    });

    await test.step('an event takes a car away and brings it back, and stock returns', async () => {
      const page = owner.page;
      const serial = dayUnits.find((x) => x.serialCode)!.serialCode;
      await page.goto('/admin/events');
      await page.getByRole('button', { name: 'Add row' }).click();
      await page
        .getByLabel(/Event$/)
        .last()
        .fill(`Day Expo ${u}`);
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(page.getByRole('heading', { name: `Day Expo ${u}` })).toBeVisible();
      const packing = page.getByLabel('Scan a car to take');
      await packing.fill(serial);
      await packing.press('Enter');
      const stock = page.getByRole('region', { name: 'Event stock' });
      await expect(stock.getByRole('row').filter({ hasText: serial })).toContainText('Packed');
      await expect(stock.getByText(/1 car to take/)).toBeVisible();
      await stock.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(stock.getByRole('row').filter({ hasText: serial })).toContainText('At event');
      await expect
        .poll(async () => {
          const found = await json(api, `/api/admin/products?q=${encodeURIComponent(modelName)}`);
          return found.items[0].available;
        })
        .toBe(2);
      // Back from the event: scan it into returns and close; nothing else needs typing.
      await page.getByRole('button', { name: 'Return unsold cars', exact: true }).click();
      const back = page.getByLabel('Scan a car to return');
      await back.fill(serial);
      await back.press('Enter');
      await page.getByRole('button', { name: 'Close and return unsold stock' }).click();
      await expect
        .poll(async () => {
          const found = await json(api, `/api/admin/products?q=${encodeURIComponent(modelName)}`);
          return found.items[0].available;
        })
        .toBe(3);
    });

    await test.step('the numbers agree between pages', async () => {
      // Stock: the shop-front count, the product list and the individual pieces all say the same.
      const units = (await json(api, `/api/admin/products/${blue.id}/units`)).units as {
        state: string;
      }[];
      const shopCount = await blueNow();
      expect(units.filter((x) => x.state === 'available')).toHaveLength(shopCount);
      expect(shopCount).toBe(blueAtStart); // +2 received, −1 counter bill, −1 online order
      const adminList = await json(
        api,
        `/api/admin/products?q=${encodeURIComponent('Blue Sports')}`,
      );
      expect(adminList.items.find((p: { id: string }) => p.id === blue.id).available).toBe(
        shopCount,
      );

      // The dashboard saw today's orders and the counter bill; the collector's order count grew.
      const dash = await json(api, '/api/admin/dashboard');
      expect(dash.todayOrders).toBeGreaterThanOrEqual(1);
      expect(dash.onlineRevenuePaise).toBeGreaterThan(0);
      const people = await json(api, '/api/admin/customers?q=collector@tinykars.local');
      const collector = people.items.find(
        (c: { email: string }) => c.email === 'collector@tinykars.local',
      );
      expect(collector.orders).toBeGreaterThanOrEqual(1);

      // The audit trail recorded what happened, in order.
      const actions = (await json(api, '/api/admin/audit-logs?limit=100')).items.map(
        (row: { action: string }) => row.action,
      ) as string[];
      expect(actions.join(' ')).toMatch(/invoice/i);
      expect(actions).toContain('unit.details_updated');
      expect(actions.join(' ')).toMatch(/order/i);
    });

    await test.step('the theme choice sticks across a reload', async () => {
      const page = owner.page;
      await page.goto('/admin');
      const themed = page.locator('main.admin-workspace');
      const before = await themed.getAttribute('data-theme');
      await page.getByRole('button', { name: /Switch to (dark|light) theme/ }).click();
      const after = await themed.getAttribute('data-theme');
      expect(after).not.toBe(before);
      await page.reload();
      await expect(themed).toHaveAttribute('data-theme', after!);
    });
  } finally {
    await Promise.all([owner, seller, admin, staff, shopper].map((x) => x.context.close()));
    await guest.close();
  }
});
