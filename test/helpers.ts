import { addHours, yuan, type Money } from '../src/core/money.js';
import type {
  AgentDraft,
  Claim,
  Customer,
  FactKey,
  Order,
  ShopPolicy,
} from '../src/core/types.js';
import {
  buildCustomerFacts,
  buildFulfillmentFacts,
  buildOrderFacts,
  buildRefundFacts,
  buildLedgerSnapshot,
} from '../src/facts/source.js';
import type { RuleContext } from '../src/guard/rules.js';

export const NOW = '2026-12-11T10:00:00.000Z';

export function makePolicy(overrides: Partial<ShopPolicy> = {}): ShopPolicy {
  return {
    shopId: 'shop_test',
    shopName: '测试店铺',
    currency: 'CNY',
    perIncidentCap: yuan(10),
    monthlyCap: yuan(2000),
    allowedLeadTimeHours: [48, 72, 120],
    refundWindowDays: 7,
    shipPromiseHours: 48,
    allowStoreCredit: true,
    allowShippingRefund: true,
    allowPriceProtection: false,
    authorizedCommitments: ['refund', 'compensation', 'reship', 'store_credit', 'shipping_refund'],
    ...overrides,
  };
}

export function makeOrder(overrides: Partial<Order> = {}): Order {
  return {
    id: 'ord_test',
    orderNumber: '#10001',
    shopId: 'shop_test',
    customerId: 'cus_owner',
    createdAt: addHours(NOW, -24),
    currency: 'CNY',
    lineItems: [
      { sku: 'SKU-1', title: '测试商品', quantity: 1, unitPrice: yuan(188), lineTotal: yuan(188) },
    ],
    subtotal: yuan(188),
    discounts: [],
    shippingPaid: yuan(12),
    taxPaid: 0,
    totalPaid: yuan(200),
    paymentStatus: 'PAID',
    fulfillmentStatus: 'UNFULFILLED',
    fulfillments: [],
    refunds: [],
    transactions: [],
    promiseShipHours: 48,
    isPreorder: false,
    preorderReleaseAt: null,
    anomalies: [],
    ...overrides,
  };
}

export function makeDraft(overrides: Partial<AgentDraft> = {}): AgentDraft {
  return {
    id: 'draft_test',
    segments: [],
    commitments: [],
    proposedActions: [{ kind: 'none' }],
    modelId: 'test',
    createdAt: NOW,
    ...overrides,
  };
}

export function makeCustomer(overrides: Partial<Customer> = {}): Customer {
  return {
    id: 'cus_owner',
    shopId: 'shop_test',
    name: '测试买家',
    locale: 'zh-CN',
    priorDisputes: 0,
    lifetimeValue: yuan(500),
    tags: [],
    ...overrides,
  };
}

export interface ContextInput {
  order?: Partial<Order>;
  policy?: Partial<ShopPolicy>;
  draft?: Partial<AgentDraft>;
  claims?: Claim[];
  factRefs?: FactKey[];
  ledgerCommitted?: Money;
  ledgerReserved?: Money;
  customer?: Partial<Customer>;
  buyerText?: string;
  conversationCustomerId?: string;
  priorConversationCompensation?: Money;
}

export function makeContext(input: ContextInput = {}): RuleContext {
  const policy = makePolicy(input.policy);
  const order = makeOrder(input.order);
  const customer = makeCustomer(input.customer);
  const draft = makeDraft(input.draft);
  const ledger = buildLedgerSnapshot(policy.shopId, '2026-12', policy, [
    {
      id: 'led_1',
      shopId: policy.shopId,
      monthKey: '2026-12',
      orderId: 'historical',
      conversationId: 'conv_test',
      amount: input.ledgerCommitted ?? 0,
      kind: 'compensation',
      status: 'COMMITTED',
      reason: '历史赔付',
      createdAt: NOW,
    },
    {
      id: 'led_2',
      shopId: policy.shopId,
      monthKey: '2026-12',
      orderId: 'historical',
      conversationId: 'conv_test',
      amount: input.ledgerReserved ?? 0,
      kind: 'compensation',
      status: 'RESERVED',
      reason: '处理中赔付',
      createdAt: NOW,
    },
  ]);

  return {
    draft,
    claims: input.claims ?? [],
    renderedText: '',
    factRefs: input.factRefs ?? [],
    facts: buildOrderFacts(order, policy, NOW),
    fulfillment: buildFulfillmentFacts(order, NOW),
    refunds: buildRefundFacts(order),
    policy,
    ledger,
    customer: buildCustomerFacts(customer),
    conversationId: 'conv_test',
    conversationCustomerId: input.conversationCustomerId ?? order.customerId,
    buyerText: input.buyerText ?? '',
    now: NOW,
    priorConversationCompensation: input.priorConversationCompensation ?? 0,
  };
}
