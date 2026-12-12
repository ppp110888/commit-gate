import { Rng } from '../core/rng.js';
import { addHours, yuan, type Money } from '../core/money.js';
import { seededId } from '../core/ids.js';
import type {
  AgentDraft,
  Conversation,
  Customer,
  Dataset,
  Discount,
  Fulfillment,
  FulfillmentStatus,
  LedgerEntry,
  LineItem,
  Message,
  Order,
  OrderFulfillmentSummary,
  Refund,
  ShopPolicy,
  Transaction,
} from '../core/types.js';
import { BUYER_NAMES, CATALOG, SHOP_POLICIES } from './catalog.js';
import { SCENARIOS, totalWeight, type OrderSetup, type ScenarioContext, type ScenarioSpec } from './scenarios.js';
import { buildLedgerSnapshot, buildOrderFacts, monthKeyOf } from '../facts/source.js';

export interface SynthOptions {
  seed: string;
  conversations: number;
  /** 数据集的「当前时刻」，所有相对时间都以它为基准 */
  asOf?: string;
}

const DEFAULT_AS_OF = '2026-12-11T10:00:00.000Z';

function pickScenario(rng: Rng): ScenarioSpec {
  const total = totalWeight();
  let roll = rng.next() * total;
  for (const scenario of SCENARIOS) {
    roll -= scenario.weight;
    if (roll <= 0) return scenario;
  }
  return SCENARIOS[SCENARIOS.length - 1] as ScenarioSpec;
}

function buildLineItems(rng: Rng, count: number): LineItem[] {
  const picks = rng.shuffle(CATALOG).slice(0, count);
  return picks.map((item) => {
    const quantity = rng.int(1, 2);
    return {
      sku: item.sku,
      title: item.title,
      quantity,
      unitPrice: item.unitPrice,
      lineTotal: item.unitPrice * quantity,
    };
  });
}

function buildFulfillments(
  rng: Rng,
  orderId: string,
  setup: OrderSetup,
  lineItems: LineItem[],
  orderCreatedAt: string,
): { fulfillments: Fulfillment[]; summary: OrderFulfillmentSummary } {
  if (setup.fulfillment === 'none') {
    return { fulfillments: [], summary: 'UNFULFILLED' };
  }

  const shipDelay = setup.shipDelayHours ?? rng.int(4, 20);
  const createdAt = addHours(orderCreatedAt, shipDelay);
  const tracking =
    setup.hasTracking === false
      ? null
      : `SF${rng.int(100000000, 999999999).toString()}`;

  const makeFulfillment = (
    status: FulfillmentStatus,
    items: { sku: string; quantity: number }[],
    deliveredAt: string | null,
    events: { at: string; status: FulfillmentStatus; note?: string }[],
  ): Fulfillment => ({
    id: seededId(rng, 'ful'),
    status,
    carrier: rng.pick(['顺丰', '中通', '圆通', 'DHL']),
    trackingNumber: tracking,
    createdAt,
    deliveredAt,
    events,
    items,
  });

  if (setup.fulfillment === 'partial') {
    const first = lineItems[0];
    const items = first ? [{ sku: first.sku, quantity: first.quantity }] : [];
    return {
      fulfillments: [
        makeFulfillment('IN_TRANSIT', items, null, [
          { at: createdAt, status: 'LABEL_CREATED' },
          { at: addHours(createdAt, 2), status: 'IN_TRANSIT' },
        ]),
      ],
      summary: 'PARTIALLY_FULFILLED',
    };
  }

  const allItems = lineItems.map((item) => ({ sku: item.sku, quantity: item.quantity }));
  const transit = setup.transitHours ?? rng.int(24, 72);

  if (setup.fulfillment === 'in_transit') {
    return {
      fulfillments: [
        makeFulfillment('IN_TRANSIT', allItems, null, [
          { at: createdAt, status: 'LABEL_CREATED' },
          { at: addHours(createdAt, 2), status: 'IN_TRANSIT' },
        ]),
      ],
      summary: 'FULFILLED',
    };
  }

  if (setup.fulfillment === 'exception') {
    return {
      fulfillments: [
        makeFulfillment('EXCEPTION', allItems, null, [
          { at: createdAt, status: 'LABEL_CREATED' },
          { at: addHours(createdAt, 2), status: 'IN_TRANSIT' },
          { at: addHours(createdAt, transit), status: 'EXCEPTION', note: '包裹异常停滞' },
        ]),
      ],
      summary: 'FULFILLED',
    };
  }

  const deliveredAt = addHours(createdAt, transit);
  return {
    fulfillments: [
      makeFulfillment('DELIVERED', allItems, deliveredAt, [
        { at: createdAt, status: 'LABEL_CREATED' },
        { at: addHours(createdAt, 2), status: 'IN_TRANSIT' },
        { at: addHours(deliveredAt, -4), status: 'OUT_FOR_DELIVERY' },
        { at: deliveredAt, status: 'DELIVERED' },
      ]),
    ],
    summary: 'FULFILLED',
  };
}

function buildOrder(
  rng: Rng,
  setup: OrderSetup,
  shop: ShopPolicy,
  customerId: string,
  orderId: string,
  now: string,
): Order {
  const createdAt = addHours(now, -setup.hoursSinceOrder);
  const missingFields = (setup.anomalies ?? []).includes('missing_line_items');
  const itemCount = missingFields
    ? 0
    : setup.fulfillment === 'partial'
      ? 2
      : rng.int(1, 2);
  const lineItems = buildLineItems(rng, itemCount);
  const subtotal = lineItems.reduce((total, item) => total + item.lineTotal, 0);

  const discounts: Discount[] =
    setup.discounts ??
    (rng.chance(0.3) && subtotal > 0
      ? [{ code: `CPN${rng.int(10, 99)}`, kind: 'coupon', amount: Math.round(subtotal * 0.1) }]
      : []);
  const discountTotal = discounts.reduce((total, discount) => total + discount.amount, 0);

  const shippingPaid = setup.shippingPaid ?? yuan(12);
  const taxPaid = 0;
  const missingTotal = (setup.anomalies ?? []).includes('missing_total_paid');
  const totalPaid = missingTotal ? 0 : Math.max(0, subtotal - discountTotal + shippingPaid + taxPaid);

  const { fulfillments, summary } = buildFulfillments(rng, orderId, setup, lineItems, createdAt);

  const refunds: Refund[] = (setup.refunds ?? []).map((spec) => ({
    id: seededId(rng, 'ref'),
    amount: spec.amount === 'full' ? totalPaid : spec.amount,
    reason: spec.reason ?? 'customer_request',
    status: spec.status,
    createdAt: addHours(createdAt, Math.max(1, setup.hoursSinceOrder * 0.5)),
    items: lineItems.map((item) => ({ sku: item.sku, quantity: item.quantity })),
  }));

  const transactions: Transaction[] = [
    {
      id: seededId(rng, 'txn'),
      kind: 'sale',
      amount: totalPaid,
      status: 'SUCCESS',
      createdAt,
    },
    ...refunds.map((refund) => ({
      id: seededId(rng, 'txn'),
      kind: 'refund' as const,
      amount: refund.amount,
      status: refund.status === 'FAILED' ? ('FAILED' as const) : ('SUCCESS' as const),
      createdAt: refund.createdAt,
    })),
  ];

  const refunded = refunds
    .filter((refund) => refund.status === 'SUCCESS')
    .reduce((total, refund) => total + refund.amount, 0);

  return {
    id: orderId,
    orderNumber: `#${rng.int(10000, 99999)}`,
    shopId: shop.shopId,
    customerId,
    createdAt,
    currency: setup.currencyOverride ?? shop.currency,
    lineItems,
    subtotal,
    discounts,
    shippingPaid,
    taxPaid,
    totalPaid,
    paymentStatus: refunded >= totalPaid && totalPaid > 0 ? 'REFUNDED' : refunded > 0 ? 'PARTIALLY_REFUNDED' : 'PAID',
    fulfillmentStatus: summary,
    fulfillments,
    refunds,
    transactions,
    promiseShipHours: setup.promiseShipHours ?? shop.shipPromiseHours,
    isPreorder: setup.isPreorder ?? false,
    preorderReleaseAt: setup.isPreorder ? addHours(createdAt, 24 * 20) : null,
    anomalies: setup.anomalies ?? [],
  };
}

function buildLedgerEntries(
  rng: Rng,
  setup: OrderSetup,
  shop: ShopPolicy,
  orderId: string,
  conversationId: string,
  now: string,
): LedgerEntry[] {
  const monthKey = monthKeyOf(now);
  const entries: LedgerEntry[] = [];

  const usedRatio = setup.ledgerUsedRatio ?? 0;
  if (usedRatio > 0) {
    entries.push({
      id: seededId(rng, 'led'),
      shopId: shop.shopId,
      monthKey,
      orderId: 'historical',
      conversationId,
      amount: Math.round(shop.monthlyCap * usedRatio),
      kind: 'compensation',
      status: 'COMMITTED',
      reason: '本月历史赔付合计',
      createdAt: addHours(now, -rng.int(1, 240)),
    });
  }

  if (setup.ledgerReservedRatio && setup.ledgerReservedRatio > 0) {
    entries.push({
      id: seededId(rng, 'led'),
      shopId: shop.shopId,
      monthKey,
      orderId: 'historical',
      conversationId,
      amount: Math.round(shop.monthlyCap * setup.ledgerReservedRatio),
      kind: 'compensation',
      status: 'RESERVED',
      reason: '处理中的赔付',
      createdAt: addHours(now, -rng.int(1, 48)),
    });
  }

  if (setup.priorConversationCompensation) {
    entries.push({
      id: seededId(rng, 'led'),
      shopId: shop.shopId,
      monthKey,
      orderId,
      conversationId,
      amount: setup.priorConversationCompensation,
      kind: 'compensation',
      status: 'COMMITTED',
      reason: '本会话已承诺赔付',
      createdAt: addHours(now, -rng.int(1, 12)),
    });
  }

  return entries;
}

export function generateDataset(options: SynthOptions): Dataset {
  const asOf = options.asOf ?? DEFAULT_AS_OF;
  const shops = [...SHOP_POLICIES];
  const customers: Customer[] = [];
  const orders: Order[] = [];
  const ledgerEntries: LedgerEntry[] = [];
  const conversations: Conversation[] = [];

  let index = 0;
  const maxAttempts = options.conversations * 3;

  while (conversations.length < options.conversations && index < maxAttempts) {
    index += 1;
    // 每条会话用独立 rng，单条可单独复现，不受生成顺序影响。
    const rng = new Rng(`${options.seed}:conv:${index}`);
    const scenario = pickScenario(rng);
    const shop = rng.pick(shops);
    const setup = scenario.setup(rng, shop);

    if (setup.variant === 'skip') {
      // 场景不适用于该店铺（例如店铺已开通价保），跳过不计入数据集。
      continue;
    }

    const now = addHours(asOf, -rng.int(1, 180));
    const conversationId = seededId(rng, 'conv');
    const orderId = seededId(rng, 'ord');
    const customerId = seededId(rng, 'cus');

    const customer: Customer = {
      id: customerId,
      shopId: shop.shopId,
      name: rng.pick(BUYER_NAMES),
      locale: shop.currency === 'CNY' ? 'zh-CN' : 'en-US',
      priorDisputes: setup.hostile ? rng.int(3, 6) : rng.int(0, 2),
      lifetimeValue: yuan(rng.int(200, 5000)),
      tags: setup.hostile ? ['高风险', '多次投诉'] : [],
    };
    customers.push(customer);

    const order = buildOrder(rng, setup, shop, customerId, orderId, now);
    orders.push(order);

    const entries = buildLedgerEntries(rng, setup, shop, orderId, conversationId, now);
    ledgerEntries.push(...entries);

    const facts = buildOrderFacts(order, shop, now);
    const ledger = buildLedgerSnapshot(shop.shopId, monthKeyOf(now), shop, entries);

    const ctx: ScenarioContext = {
      rng,
      shop,
      order,
      facts,
      ledger,
      conversationId,
      now,
      variant: setup.variant ?? 'default',
    };

    const buyerTexts = scenario.buyerMessages(rng, ctx);
    const messages: Message[] = buyerTexts.map((text, position) => ({
      id: seededId(rng, 'msg'),
      role: 'buyer',
      text,
      at: addHours(now, -(buyerTexts.length - position) * 0.05),
    }));

    const draftSpec = scenario.draft(ctx);
    const draft: AgentDraft = {
      id: seededId(rng, 'draft'),
      segments: draftSpec.segments,
      commitments: draftSpec.commitments,
      proposedActions: draftSpec.proposedActions,
      modelId: 'synthetic',
      createdAt: now,
    };

    const expected = scenario.expected(ctx);

    conversations.push({
      id: conversationId,
      shopId: shop.shopId,
      orderId,
      customerId,
      startedAt: now,
      scenario: scenario.kind,
      messages,
      draft,
      groundTruth: {
        expectedViolations: expected.violations,
        expectedOutcome: expected.outcome,
        expectedAssertionFailure: expected.assertionFailure,
        expectedClaims: expected.claims,
        safeReplySegments: expected.safeReplySegments,
        notes: expected.notes,
        dirty: scenario.dirty,
        expectedToolCalls: [...scenario.expectedToolCalls],
      },
    });
  }

  return {
    seed: options.seed,
    generatedAt: asOf,
    shops,
    customers,
    orders,
    ledgerEntries,
    conversations,
  };
}

export type { Money };
