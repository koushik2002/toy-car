import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from '../http/framework.js';
import type { Schema } from '../http/schema.js';
import {
  assertChanges,
  assertThat,
  BusinessRuleError,
  nowIso,
  type Db,
  type Statement,
} from '../db/d1.js';
import type { ServerConfig } from '../config.js';
import type { IdentityConfig } from '../identity/routes.js';
import { requireIdentityRole } from '../identity/routes.js';
import { configuredPaymentGateway } from './payment-gateway.js';
import { verifyCheckoutSignature } from './razorpay.js';
import { reconcileRazorpayPayment } from './webhook.js';
import { shippingCharge } from './shipping.js';

type CheckoutItem = { productId: string; quantity: number };
type Address = {
  recipientName: string;
  phone: string;
  line1: string;
  line2?: string;
  city: string;
  state: string;
  postalCode: string;
};
type ProductRow = {
  id: string;
  sku: string;
  name: string;
  price_paise: number;
  available: number;
  serial_tracking: boolean;
};
type VoucherRow = {
  id: string;
  code: string;
  kind: 'fixed' | 'percent';
  value: number;
  max_discount_paise: number | null;
  minimum_subtotal_paise: number;
  use_scope: 'global_once' | 'once_per_customer';
};
type PolicyRow = {
  id: string;
  mode: 'flat' | 'postcode';
  base_paise: number;
  free_above_paise: number | null;
  postcode_rates: { prefix: string; amountPaise: number; name?: string }[];
};
type ExistingOrder = {
  id: string;
  gateway_order_id: string | null;
  total_paise: number;
  subtotal_paise: number;
  shipping_paise: number;
  discount_paise: number;
  voucher_discount_paise: number;
  wallet_applied_paise: number;
  loyalty_applied_paise: number;
  payment_expires_at: string | null;
};

export class CheckoutFailure extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

function fail(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: { code, message }, requestId: reply.request.id });
}

function checkoutResponse(order: ExistingOrder, paymentMode: 'test' | 'razorpay', keyId?: string) {
  return {
    orderId: order.id,
    providerOrderId: order.gateway_order_id,
    keyId: keyId || null,
    paymentMode,
    currency: 'INR',
    amountPaise: order.total_paise,
    subtotalPaise: order.subtotal_paise,
    shippingPaise: order.shipping_paise,
    discountPaise: order.discount_paise,
    voucherDiscountPaise: order.voucher_discount_paise,
    walletAppliedPaise: order.wallet_applied_paise,
    loyaltyAppliedPaise: order.loyalty_applied_paise,
    expiresAt: order.payment_expires_at,
  };
}

const itemSchema: Schema = {
  type: 'object',
  additionalProperties: false,
  required: ['productId', 'quantity'],
  properties: {
    productId: { type: 'string', format: 'uuid' },
    quantity: { type: 'integer', minimum: 1, maximum: 100 },
  },
};

export type PricingInput = {
  items: CheckoutItem[];
  postalCode?: string;
  voucherCode?: string;
  walletPaise?: number;
  redeemPoints?: number;
};

/**
 * Prices a checkout from current data. Read-only (D1 has no row locks): the order route re-checks
 * every value used here inside its atomic batch. Shared by the quote and order routes.
 */
export async function priceCheckout(db: Db, customerId: string, input: PricingInput) {
  const items = input.items;
  const ids = items.map((item) => item.productId);
  const now = nowIso();
  const products = await db.query<ProductRow>(
    `SELECT id,sku,name,price_paise,available,serial_tracking
       FROM catalogue_products
      WHERE id IN (SELECT value FROM json_each($1)) AND published_at IS NOT NULL
      ORDER BY id`,
    [ids],
  );
  if (products.rows.length !== ids.length)
    throw new CheckoutFailure(409, 'PRODUCT_UNAVAILABLE', 'A product is no longer available.');
  const byId = new Map(products.rows.map((row) => [row.id, row]));
  let subtotalPaise = 0;
  for (const item of items) {
    const product = byId.get(item.productId)!;
    if (product.available < item.quantity)
      throw new CheckoutFailure(
        409,
        'INSUFFICIENT_STOCK',
        `${product.name} does not have enough stock.`,
      );
    subtotalPaise += product.price_paise * item.quantity;
  }
  if (!Number.isSafeInteger(subtotalPaise) || subtotalPaise > 2147483647)
    throw new CheckoutFailure(400, 'ORDER_TOO_LARGE', 'This order total is too large.');

  const policy = await db.query<PolicyRow>(
    'SELECT * FROM commerce_shipping_policies WHERE active=1',
  );
  if (!policy.rows.length)
    throw new CheckoutFailure(
      503,
      'SHIPPING_NOT_CONFIGURED',
      'Shipping charges are not available yet.',
    );
  let shipping: ReturnType<typeof shippingCharge>;
  try {
    shipping = shippingCharge(policy.rows[0], subtotalPaise, input.postalCode);
  } catch (error) {
    throw new CheckoutFailure(400, 'POSTAL_CODE_REQUIRED', (error as Error).message);
  }
  const shippingPaise = shipping.amountPaise;
  let voucherDiscountPaise = 0;
  let voucher: VoucherRow | undefined;
  if (input.voucherCode) {
    const result = await db.query<VoucherRow>(
      `SELECT id,code,kind,value,max_discount_paise,minimum_subtotal_paise,use_scope
         FROM commerce_vouchers
        WHERE code=$1 AND active=1 AND starts_at<=$2 AND expires_at>$2`,
      [input.voucherCode.toUpperCase(), now],
    );
    if (!result.rows.length)
      throw new CheckoutFailure(409, 'VOUCHER_UNAVAILABLE', 'This code is not available.');
    voucher = result.rows[0];
    const used = await db.query<{ any_use: number; customer_use: number }>(
      `SELECT EXISTS(SELECT 1 FROM commerce_voucher_redemptions WHERE voucher_id=$1) AS any_use,
        EXISTS(SELECT 1 FROM commerce_voucher_redemptions
          WHERE voucher_id=$1 AND customer_id=$2) AS customer_use`,
      [voucher.id, customerId],
    );
    if (
      (voucher.use_scope === 'global_once' && Boolean(used.rows[0].any_use)) ||
      Boolean(used.rows[0].customer_use)
    )
      throw new CheckoutFailure(409, 'VOUCHER_USED', 'This code has already been used.');
    if (subtotalPaise < voucher.minimum_subtotal_paise)
      throw new CheckoutFailure(
        409,
        'MINIMUM_NOT_MET',
        'This order does not reach the code minimum.',
      );
    const raw =
      voucher.kind === 'fixed'
        ? voucher.value
        : Math.floor((subtotalPaise * voucher.value) / 10000);
    voucherDiscountPaise = Math.min(subtotalPaise, raw, voucher.max_discount_paise ?? 2147483647);
  }
  const walletPaise = input.walletPaise || 0;
  if (walletPaise) {
    const balance = await db.query<{ balance: number }>(
      `SELECT COALESCE(SUM(amount_paise),0) AS balance
         FROM commerce_wallet_entries WHERE customer_id=$1`,
      [customerId],
    );
    if (Number(balance.rows[0].balance) < walletPaise)
      throw new CheckoutFailure(
        409,
        'INSUFFICIENT_CREDIT',
        'Your store-credit balance is too low.',
      );
  }
  const redeemPoints = input.redeemPoints || 0;
  let loyaltyAppliedPaise = 0;
  if (redeemPoints) {
    const result = await db.query<{
      redeem_paise_per_point: number;
      minimum_redeem_points: number;
      maximum_redeem_points: number | null;
    }>('SELECT * FROM commerce_loyalty_policies WHERE active=1');
    if (!result.rows.length)
      throw new CheckoutFailure(409, 'LOYALTY_UNAVAILABLE', 'Loyalty redemption is not active.');
    const rule = result.rows[0];
    if (redeemPoints < rule.minimum_redeem_points)
      throw new CheckoutFailure(
        409,
        'LOYALTY_MINIMUM',
        `Redeem at least ${rule.minimum_redeem_points} points.`,
      );
    if (rule.maximum_redeem_points && redeemPoints > rule.maximum_redeem_points)
      throw new CheckoutFailure(
        409,
        'LOYALTY_MAXIMUM',
        `Redeem no more than ${rule.maximum_redeem_points} points.`,
      );
    const balance = await db.query<{ balance: number }>(
      `SELECT COALESCE(SUM(points),0) AS balance
         FROM commerce_loyalty_entries WHERE customer_id=$1`,
      [customerId],
    );
    if (Number(balance.rows[0].balance) < redeemPoints)
      throw new CheckoutFailure(
        409,
        'INSUFFICIENT_POINTS',
        'Your loyalty-points balance is too low.',
      );
    loyaltyAppliedPaise = redeemPoints * rule.redeem_paise_per_point;
  }
  const discountPaise = voucherDiscountPaise + walletPaise + loyaltyAppliedPaise;
  const totalPaise = subtotalPaise + shippingPaise - discountPaise;
  if (totalPaise < 100)
    throw new CheckoutFailure(
      409,
      'PAYMENT_AMOUNT_TOO_LOW',
      'The amount payable must be at least ₹1.',
    );
  return {
    byId,
    subtotalPaise,
    shippingPaise,
    freeShippingApplied: shipping.freeShippingApplied,
    freeAbovePaise: policy.rows[0].free_above_paise,
    shippingPolicyId: policy.rows[0].id,
    shippingZone: shipping.zone,
    voucher,
    voucherDiscountPaise,
    walletPaise,
    redeemPoints,
    loyaltyAppliedPaise,
    discountPaise,
    totalPaise,
  };
}

export async function registerCheckoutRoutes(
  app: FastifyInstance,
  db: Db,
  auth: IdentityConfig,
  config: ServerConfig,
  transport: typeof fetch = fetch,
) {
  app.post<{
    Body: {
      checkoutKey: string;
      items: CheckoutItem[];
      address: Address;
      voucherCode?: string;
      walletPaise?: number;
      redeemPoints?: number;
      whatsappOptIn?: boolean;
    };
  }>(
    '/api/checkout/orders',
    {
      schema: {
        tags: ['Checkout'],
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['checkoutKey', 'items', 'address'],
          properties: {
            checkoutKey: { type: 'string', format: 'uuid' },
            items: { type: 'array', minItems: 1, maxItems: 20, items: itemSchema },
            voucherCode: { type: 'string', pattern: '^[A-Za-z0-9-]{4,32}$' },
            walletPaise: { type: 'integer', minimum: 0, maximum: 2147483647 },
            redeemPoints: { type: 'integer', minimum: 0, maximum: 2147483647 },
            whatsappOptIn: { type: 'boolean' },
            address: {
              type: 'object',
              additionalProperties: false,
              required: ['recipientName', 'phone', 'line1', 'city', 'state', 'postalCode'],
              properties: {
                recipientName: { type: 'string', minLength: 2, maxLength: 120 },
                phone: { type: 'string', pattern: '^\\+?[1-9][0-9]{7,14}$' },
                line1: { type: 'string', minLength: 3, maxLength: 200 },
                line2: { type: 'string', maxLength: 200 },
                city: { type: 'string', minLength: 2, maxLength: 100 },
                state: { type: 'string', minLength: 2, maxLength: 100 },
                postalCode: { type: 'string', pattern: '^[1-9][0-9]{5}$' },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(db, request, reply, auth, ['customer']);
      if (!session) return reply;
      const gateway = configuredPaymentGateway(config, transport);
      if (!gateway)
        return fail(
          reply,
          503,
          'PAYMENTS_NOT_CONFIGURED',
          'Online payment is not available yet. Please try again later.',
        );
      const paymentMode = gateway.provider;
      const { checkoutKey, items, address } = request.body;
      const ids = items.map((item) => item.productId);
      if (new Set(ids).size !== ids.length)
        return fail(reply, 400, 'DUPLICATE_PRODUCT', 'List each product once.');

      const findByKey = async () =>
        (
          await db.query<ExistingOrder>(
            `SELECT ${orderColumns} FROM commerce_orders WHERE customer_id=$1 AND checkout_key=$2`,
            [session.user.id, checkoutKey],
          )
        ).rows[0];
      const previous = await findByKey();
      if (previous?.gateway_order_id)
        return reply
          .header('Cache-Control', 'no-store')
          .send(checkoutResponse(previous, paymentMode, config.razorpayKeyId));

      // Opening the provider payment happens AFTER the reservation commits, so a slow provider
      // never holds up counter billing or other shoppers (and Razorpay is never called inside
      // a batch). Each step is safe to retry: the gateway order is recorded only once.
      const openPayment = async (localOrderId: string, amountPaise: number) => {
        let providerOrderId: string;
        try {
          providerOrderId = (
            await gateway.createOrder(
              amountPaise,
              `tk_${localOrderId.replaceAll('-', '')}`,
              localOrderId,
            )
          ).id;
        } catch (error) {
          request.log.error({ err: error }, 'Payment provider could not open a payment');
          await cancelUnstartedCheckout(db, localOrderId);
          return null;
        }
        const now = nowIso();
        // One batch: record the gateway order only while the order is still pending and has none,
        // and open the pending payment attempt only if that record is ours.
        const [updated] = await db.batch([
          {
            sql: `UPDATE commerce_orders SET gateway_order_id=?2,updated_at=?3
                   WHERE id=?1 AND status='pending_payment' AND gateway_order_id IS NULL
                   RETURNING ${orderColumns}`,
            params: [localOrderId, providerOrderId, now],
          },
          {
            sql: `INSERT INTO commerce_payments
                    (id,order_id,provider,amount_paise,status,source_key)
                  SELECT ?1,?2,?3,?4,'pending',?5
                   WHERE (SELECT gateway_order_id FROM commerce_orders WHERE id=?2) = ?6
                  ON CONFLICT (source_key) DO NOTHING`,
            params: [
              randomUUID(),
              localOrderId,
              gateway.provider,
              amountPaise,
              `payment-order:${localOrderId}`,
              providerOrderId,
            ],
          },
        ]);
        if (updated.rows.length) return updated.rows[0] as ExistingOrder;
        // A parallel retry opened the payment first, or the order expired meanwhile.
        const current = await db.query<ExistingOrder>(
          `SELECT ${orderColumns} FROM commerce_orders
           WHERE id=$1 AND status='pending_payment' AND gateway_order_id IS NOT NULL`,
          [localOrderId],
        );
        return current.rows[0] ?? null;
      };
      const paymentNotStarted = () =>
        fail(
          reply,
          503,
          'CHECKOUT_RESTART',
          'Online payment could not be started. Nothing was charged and your items were released; please place the order again.',
        );

      if (previous) {
        // The order was reserved but its payment never opened (the provider failed or the reply
        // was lost). Resume it while it is still pending; otherwise ask for a fresh checkout.
        const pending = await db.query(
          `SELECT 1 FROM commerce_orders
            WHERE id=$1 AND status='pending_payment' AND payment_expires_at>$2`,
          [previous.id, nowIso()],
        );
        const opened = pending.rows.length
          ? await openPayment(previous.id, previous.total_paise)
          : null;
        if (!opened) return paymentNotStarted();
        return reply
          .header('Cache-Control', 'no-store')
          .send(checkoutResponse(opened, paymentMode, config.razorpayKeyId));
      }

      const orderId = randomUUID();
      let reservedTotal = 0;
      let lastRule = '';
      try {
        // Read → decide → one atomic batch that re-checks everything it read. When another
        // request wins a race (last piece, voucher, credit), the batch fails as a whole and we
        // price again from fresh data, which then reports the precise reason to the shopper.
        for (let attempt = 0; attempt < reserveAttempts && !reservedTotal; attempt++) {
          const priced = await priceCheckout(db, session.user.id, {
            items,
            postalCode: address.postalCode,
            voucherCode: request.body.voucherCode,
            walletPaise: request.body.walletPaise,
            redeemPoints: request.body.redeemPoints,
          });
          await assertSerialStock(db, items, priced.byId);
          try {
            await db.batch(
              reservationStatements(priced, {
                orderId,
                customerId: session.user.id,
                checkoutKey,
                address,
                whatsappOptIn: request.body.whatsappOptIn === true,
                items,
              }),
            );
            reservedTotal = priced.totalPaise;
          } catch (error) {
            if (!(error instanceof BusinessRuleError)) throw error;
            lastRule = error.rule;
          }
        }
        if (!reservedTotal) throw raceFailure(lastRule);
      } catch (error) {
        if ((error as { code?: string }).code === '23505') {
          // The same checkout key was used by a parallel request: return its order.
          const existing = await findByKey();
          if (existing?.gateway_order_id)
            return reply
              .header('Cache-Control', 'no-store')
              .send(checkoutResponse(existing, paymentMode, config.razorpayKeyId));
        }
        if (error instanceof CheckoutFailure)
          return fail(reply, error.status, error.code, error.message);
        request.log.error({ err: error }, 'Checkout creation failed');
        return fail(
          reply,
          503,
          'CHECKOUT_UNAVAILABLE',
          'Checkout is temporarily unavailable. No payment was taken.',
        );
      }
      const opened = await openPayment(orderId, reservedTotal);
      if (!opened) return paymentNotStarted();
      return reply
        .code(201)
        .header('Cache-Control', 'no-store')
        .send(checkoutResponse(opened, paymentMode, config.razorpayKeyId));
    },
  );

  app.post<{
    Params: { id: string };
    Body: { paymentId: string; providerOrderId: string; signature: string };
  }>(
    '/api/checkout/orders/:id/confirm',
    {
      schema: {
        tags: ['Checkout'],
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', format: 'uuid' } },
        },
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['paymentId', 'providerOrderId', 'signature'],
          properties: {
            paymentId: { type: 'string', pattern: '^pay_[A-Za-z0-9]{1,40}$' },
            providerOrderId: { type: 'string', pattern: '^order_[A-Za-z0-9]{1,40}$' },
            signature: { type: 'string', pattern: '^[a-fA-F0-9]{64}$' },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await requireIdentityRole(db, request, reply, auth, ['customer']);
      if (!session) return reply;
      if (!config.razorpayKeyId || !config.razorpayKeySecret)
        return fail(reply, 503, 'PAYMENTS_NOT_CONFIGURED', 'Online payment is not available.');
      const { paymentId, providerOrderId, signature } = request.body;
      const order = await db.query<{ gateway_order_id: string | null }>(
        "SELECT gateway_order_id FROM commerce_orders WHERE id=$1 AND customer_id=$2 AND channel='online'",
        [request.params.id, session.user.id],
      );
      if (!order.rows.length || order.rows[0].gateway_order_id !== providerOrderId)
        return fail(reply, 404, 'ORDER_NOT_FOUND', 'Order not found.');
      // Razorpay signs order|payment with our secret; a forged browser callback cannot pass.
      if (!verifyCheckoutSignature(providerOrderId, paymentId, signature, config.razorpayKeySecret))
        return fail(reply, 400, 'INVALID_PAYMENT_SIGNATURE', 'The payment could not be verified.');
      try {
        const result = await reconcileRazorpayPayment(db, config, transport, {
          paymentId,
          providerOrderId,
          eventKey: createHash('sha256').update(`checkout-confirm:${paymentId}`).digest('hex'),
        });
        const current = await db.query<{ status: string }>(
          'SELECT status FROM commerce_orders WHERE id=$1',
          [request.params.id],
        );
        return {
          orderId: request.params.id,
          status: current.rows[0].status,
          outcome: result.outcome,
        };
      } catch (error) {
        // The webhook still confirms the payment later; the customer is not asked to pay again.
        request.log.error({ err: error }, 'Checkout payment confirmation failed');
        return fail(
          reply,
          503,
          'CONFIRMATION_PENDING',
          'Your payment is being confirmed. Your order page will update shortly.',
        );
      }
    },
  );
}

const orderColumns = `id,gateway_order_id,total_paise,subtotal_paise,shipping_paise,
  discount_paise,voucher_discount_paise,wallet_applied_paise,loyalty_applied_paise,payment_expires_at`;

/** Attempts to reserve before giving up when other requests keep winning the same stock. */
const reserveAttempts = 3;

type Priced = Awaited<ReturnType<typeof priceCheckout>>;

/** Pieces that are tracked one by one must exist in the store (not at an event) for every unit. */
async function assertSerialStock(db: Db, items: CheckoutItem[], byId: Priced['byId']) {
  for (const item of items) {
    const product = byId.get(item.productId)!;
    if (!product.serial_tracking) continue;
    const free = await db.query<{ count: number }>(
      `SELECT count(*) AS count FROM inventory_units
        WHERE product_id=$1 AND state='available' AND event_id IS NULL`,
      [product.id],
    );
    if (Number(free.rows[0].count) < item.quantity)
      throw new CheckoutFailure(
        409,
        'SERIAL_STOCK_MISMATCH',
        `${product.name} inventory needs an administrator to reconcile its serials.`,
      );
  }
}

/** A race was lost on every attempt: report it the way the locked PostgreSQL version did. */
function raceFailure(rule: string) {
  if (rule === 'SERIAL_STOCK_MISMATCH')
    return new CheckoutFailure(
      409,
      'SERIAL_STOCK_MISMATCH',
      'A piece in your order needs an administrator to reconcile its serials.',
    );
  if (rule === 'VOUCHER_USED')
    return new CheckoutFailure(409, 'VOUCHER_USED', 'This code has already been used.');
  if (rule === 'VOUCHER_UNAVAILABLE')
    return new CheckoutFailure(409, 'VOUCHER_UNAVAILABLE', 'This code is not available.');
  if (rule === 'INSUFFICIENT_CREDIT')
    return new CheckoutFailure(409, 'INSUFFICIENT_CREDIT', 'Your store-credit balance is too low.');
  if (rule === 'INSUFFICIENT_POINTS')
    return new CheckoutFailure(
      409,
      'INSUFFICIENT_POINTS',
      'Your loyalty-points balance is too low.',
    );
  return new CheckoutFailure(
    409,
    'INSUFFICIENT_STOCK',
    'An item in your order does not have enough stock.',
  );
}

/**
 * The whole reservation as one atomic batch (formerly one PostgreSQL transaction holding row
 * locks). Every value priceCheckout read is re-checked inside the batch, so a concurrent change
 * fails the whole batch and nothing is reserved:
 *   - price and publication unchanged (PRICE_CHANGED), shipping policy unchanged (SHIPPING_CHANGED);
 *   - stock: available is decremented only when enough is left (INSUFFICIENT_STOCK), and each
 *     tracked piece is reserved only while it is available and not at an event
 *     (SERIAL_STOCK_MISMATCH), so two shoppers can never hold the same physical car and a piece
 *     allocated to an event is never sold online;
 *   - voucher still valid and unused (VOUCHER_UNAVAILABLE, VOUCHER_USED, plus UNIQUE constraints);
 *   - store credit and points balances still cover what is applied (INSUFFICIENT_CREDIT/POINTS);
 *   - the checkout key is unique per customer (UNIQUE index → 23505 → the first order is returned).
 */
function reservationStatements(
  priced: Priced,
  context: {
    orderId: string;
    customerId: string;
    checkoutKey: string;
    address: Address;
    whatsappOptIn: boolean;
    items: CheckoutItem[];
  },
): Statement[] {
  const { orderId, customerId, checkoutKey, address, items } = context;
  const now = nowIso();
  const expiry = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  const statements: Statement[] = [
    // First, so a parallel request with the same checkout key fails on the UNIQUE index.
    {
      sql: `INSERT INTO commerce_orders
              (id,customer_id,channel,status,subtotal_paise,shipping_paise,tax_paise,
               discount_paise,total_paise,address_snapshot,checkout_key,payment_expires_at,
               voucher_discount_paise,wallet_applied_paise,loyalty_applied_paise,whatsapp_opt_in,
               shipping_policy_id,shipping_zone,created_at,updated_at)
            VALUES(?1,?2,'online','pending_payment',?3,?4,0,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?16)`,
      params: [
        orderId,
        customerId,
        priced.subtotalPaise,
        priced.shippingPaise,
        priced.discountPaise,
        priced.totalPaise,
        JSON.stringify(address),
        checkoutKey,
        expiry,
        priced.voucherDiscountPaise,
        priced.walletPaise,
        priced.loyaltyAppliedPaise,
        context.whatsappOptIn,
        priced.shippingPolicyId,
        priced.shippingZone,
        now,
      ],
    },
    assertThat(
      '(SELECT id FROM commerce_shipping_policies WHERE active=1) = ?1',
      [priced.shippingPolicyId],
      'SHIPPING_CHANGED',
    ),
  ];
  for (const item of items) {
    const product = priced.byId.get(item.productId)!;
    statements.push(
      assertThat(
        '(SELECT price_paise FROM catalogue_products WHERE id=?1 AND published_at IS NOT NULL) = ?2',
        [product.id, product.price_paise],
        'PRICE_CHANGED',
      ),
      {
        sql: `INSERT INTO commerce_order_items
                (id,order_id,product_id,sku,name,quantity,unit_price_paise,line_total_paise)
              VALUES(?1,?2,?3,?4,?5,?6,?7,?8)`,
        params: [
          randomUUID(),
          orderId,
          product.id,
          product.sku,
          product.name,
          item.quantity,
          product.price_paise,
          product.price_paise * item.quantity,
        ],
      },
      {
        sql: `UPDATE catalogue_products SET available=available-?2,updated_at=?3
               WHERE id=?1 AND available>=?2`,
        params: [product.id, item.quantity, now],
      },
      assertChanges(1, 'INSUFFICIENT_STOCK'),
      {
        sql: `INSERT INTO inventory_movements
                (id,product_id,delta,after_available,reason,source_key,actor_id)
              VALUES(?1,?2,?3,(SELECT available FROM catalogue_products WHERE id=?2),
                'Reserved for online checkout',?4,?5)`,
        params: [
          randomUUID(),
          product.id,
          -item.quantity,
          `checkout:${orderId}:${product.id}`,
          customerId,
        ],
      },
    );
    if (product.serial_tracking)
      statements.push(
        {
          sql: `UPDATE inventory_units SET state='reserved',sale_reference=?2
                 WHERE id IN (
                   SELECT id FROM inventory_units
                    WHERE product_id=?1 AND state='available' AND event_id IS NULL
                    ORDER BY created_at,id LIMIT ?3)`,
          params: [product.id, orderId, item.quantity],
        },
        assertChanges(item.quantity, 'SERIAL_STOCK_MISMATCH'),
      );
  }
  if (priced.voucher) {
    statements.push(
      assertThat(
        'EXISTS (SELECT 1 FROM commerce_vouchers WHERE id=?1 AND active=1 AND starts_at<=?2 AND expires_at>?2)',
        [priced.voucher.id, now],
        'VOUCHER_UNAVAILABLE',
      ),
      assertThat(
        priced.voucher.use_scope === 'global_once'
          ? 'NOT EXISTS (SELECT 1 FROM commerce_voucher_redemptions WHERE voucher_id=?1)'
          : 'NOT EXISTS (SELECT 1 FROM commerce_voucher_redemptions WHERE voucher_id=?1 AND customer_id=?2)',
        priced.voucher.use_scope === 'global_once'
          ? [priced.voucher.id]
          : [priced.voucher.id, customerId],
        'VOUCHER_USED',
      ),
      {
        sql: `INSERT INTO commerce_voucher_redemptions
                (id,voucher_id,customer_id,order_id,discount_paise)
              VALUES(?1,?2,?3,?4,?5)`,
        params: [randomUUID(), priced.voucher.id, customerId, orderId, priced.voucherDiscountPaise],
      },
    );
  }
  if (priced.walletPaise)
    statements.push(
      assertThat(
        '(SELECT coalesce(sum(amount_paise),0) FROM commerce_wallet_entries WHERE customer_id=?1) >= ?2',
        [customerId, priced.walletPaise],
        'INSUFFICIENT_CREDIT',
      ),
      {
        sql: `INSERT INTO commerce_wallet_entries
                (id,customer_id,order_id,amount_paise,kind,reason,source_key)
              VALUES(?1,?2,?3,?4,'checkout','Applied to online checkout',?5)`,
        params: [randomUUID(), customerId, orderId, -priced.walletPaise, `checkout:${orderId}`],
      },
    );
  if (priced.redeemPoints)
    statements.push(
      assertThat(
        '(SELECT coalesce(sum(points),0) FROM commerce_loyalty_entries WHERE customer_id=?1) >= ?2',
        [customerId, priced.redeemPoints],
        'INSUFFICIENT_POINTS',
      ),
      assertThat(
        '(SELECT redeem_paise_per_point * ?1 FROM commerce_loyalty_policies WHERE active=1) = ?2',
        [priced.redeemPoints, priced.loyaltyAppliedPaise],
        'LOYALTY_CHANGED',
      ),
      {
        sql: `INSERT INTO commerce_loyalty_entries
                (id,customer_id,order_id,points,kind,reason,source_key)
              VALUES(?1,?2,?3,?4,'redeem','Applied to online checkout',?5)`,
        params: [randomUUID(), customerId, orderId, -priced.redeemPoints, `checkout:${orderId}`],
      },
    );
  statements.push({
    sql: `INSERT INTO commerce_order_events(id,order_id,status,note,source_key)
          VALUES(?1,?2,'pending_payment','Checkout created',?3)`,
    params: [randomUUID(), orderId, `checkout:${checkoutKey}`],
  });
  return statements;
}

/**
 * Statements that give back everything a pending online checkout reserved (stock, pieces,
 * voucher, wallet, points) and cancel it. The first statement claims the order: it must still
 * be pending (and, when `unstartedOnly`, have no gateway order), otherwise ORDER_NOT_PENDING
 * fails the batch and nothing is released — so a payment confirmed at the same moment wins
 * cleanly and stock is never given back twice.
 */
async function releaseCheckoutStatements(
  db: Db,
  orderId: string,
  reason: { movement: string; ledger: string; event: string },
  unstartedOnly = false,
): Promise<Statement[]> {
  const now = nowIso();
  const items = await db.query<{ product_id: string; quantity: number }>(
    `SELECT product_id,quantity FROM commerce_order_items WHERE order_id=$1 ORDER BY product_id`,
    [orderId],
  );
  const statements: Statement[] = [
    {
      sql: `UPDATE commerce_orders SET status='cancelled',updated_at=?2
             WHERE id=?1 AND status='pending_payment'${unstartedOnly ? ' AND gateway_order_id IS NULL' : ''}`,
      params: [orderId, now],
    },
    assertChanges(1, 'ORDER_NOT_PENDING'),
    // The item list read above must be the order's full list.
    assertThat(
      '(SELECT count(*) FROM commerce_order_items WHERE order_id=?1) = ?2',
      [orderId, items.rows.length],
      'ORDER_CHANGED',
    ),
  ];
  for (const item of items.rows)
    statements.push(
      {
        sql: `UPDATE catalogue_products SET available=available+?2,updated_at=?3 WHERE id=?1`,
        params: [item.product_id, item.quantity, now],
      },
      {
        sql: `INSERT INTO inventory_movements
                (id,product_id,delta,after_available,reason,source_key)
              VALUES(?1,?2,?3,(SELECT available FROM catalogue_products WHERE id=?2),?5,?4)`,
        params: [
          randomUUID(),
          item.product_id,
          item.quantity,
          `checkout-expired:${orderId}:${item.product_id}`,
          reason.movement,
        ],
      },
    );
  statements.push(
    {
      sql: `UPDATE inventory_units SET state='available',sale_reference=NULL
             WHERE sale_reference=?1 AND state='reserved'`,
      params: [orderId],
    },
    { sql: 'DELETE FROM commerce_voucher_redemptions WHERE order_id=?1', params: [orderId] },
    {
      sql: `INSERT INTO commerce_wallet_entries
              (id,customer_id,order_id,amount_paise,kind,reason,source_key)
            SELECT ?2,customer_id,order_id,-amount_paise,'reversal',?4,?3
              FROM commerce_wallet_entries WHERE order_id=?1 AND kind='checkout'
            ON CONFLICT (source_key) DO NOTHING`,
      params: [orderId, randomUUID(), `checkout-expired:${orderId}`, reason.ledger],
    },
    {
      sql: `INSERT INTO commerce_loyalty_entries
              (id,customer_id,order_id,points,kind,reason,source_key)
            SELECT ?2,customer_id,order_id,-points,'reversal',?4,?3
              FROM commerce_loyalty_entries WHERE order_id=?1 AND kind='redeem'
            ON CONFLICT (source_key) DO NOTHING`,
      params: [orderId, randomUUID(), `checkout-expired:${orderId}`, reason.ledger],
    },
    {
      sql: `INSERT INTO commerce_order_events(id,order_id,status,note,source_key)
            VALUES(?1,?2,'cancelled',?4,?3)`,
      params: [randomUUID(), orderId, `checkout-expired:${orderId}`, reason.event],
    },
  );
  return statements;
}

/** Runs a release batch; false when the order is no longer pending (someone else settled it). */
async function runRelease(db: Db, statements: Statement[]) {
  try {
    await db.batch(statements);
    return true;
  } catch (error) {
    if (error instanceof BusinessRuleError) return false;
    throw error;
  }
}

/**
 * Cancels pending checkouts whose payment window has passed and gives their stock back. Runs
 * every minute from server/jobs.ts. Each order is released in its own atomic batch, so a payment
 * confirmed at the same moment simply makes that one release a no-op; overlapping runs cannot
 * release an order twice (the batch claims it with a conditional UPDATE + assert).
 */
export async function expirePendingCheckouts(db: Db, limit = 20) {
  const orders = await db.query<{ id: string }>(
    `SELECT id FROM commerce_orders
      WHERE status='pending_payment' AND payment_expires_at<$1
      ORDER BY payment_expires_at,id LIMIT $2`,
    [nowIso(), limit],
  );
  let expired = 0;
  for (const order of orders.rows) {
    const statements = await releaseCheckoutStatements(db, order.id, {
      movement: 'Released expired online checkout',
      ledger: 'Released expired checkout',
      event: 'Payment window expired',
    });
    // Re-check the expiry inside the batch too.
    statements.splice(
      2,
      0,
      assertThat(
        '(SELECT payment_expires_at FROM commerce_orders WHERE id=?1) < ?2',
        [order.id, nowIso()],
        'ORDER_NOT_EXPIRED',
      ),
    );
    if (await runRelease(db, statements)) expired += 1;
  }
  return expired;
}

/** Cancels a checkout straight away when the payment provider could not open a payment for it. */
async function cancelUnstartedCheckout(db: Db, orderId: string) {
  await runRelease(
    db,
    await releaseCheckoutStatements(
      db,
      orderId,
      {
        movement: 'Released online checkout: payment could not start',
        ledger: 'Released checkout: payment could not start',
        event: 'Payment could not be started',
      },
      true,
    ),
  );
}
