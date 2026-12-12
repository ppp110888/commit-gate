import type { Currency, Money } from './money.js';

/* ------------------------------------------------------------------ *
 * 订单域
 * ------------------------------------------------------------------ */

export type FulfillmentStatus =
  | 'PENDING'
  | 'LABEL_CREATED'
  | 'IN_TRANSIT'
  | 'OUT_FOR_DELIVERY'
  | 'DELIVERED'
  | 'EXCEPTION'
  | 'RETURNED';

export type OrderFulfillmentSummary = 'UNFULFILLED' | 'PARTIALLY_FULFILLED' | 'FULFILLED';

export type PaymentStatus = 'PAID' | 'PARTIALLY_REFUNDED' | 'REFUNDED' | 'AUTHORIZED';

export interface LineItem {
  sku: string;
  title: string;
  quantity: number;
  unitPrice: Money;
  lineTotal: Money;
}

export type DiscountKind = 'coupon' | 'bundle' | 'giftcard' | 'points';

export interface Discount {
  code: string;
  kind: DiscountKind;
  amount: Money;
}

export interface FulfillmentEvent {
  at: string;
  status: FulfillmentStatus;
  note?: string;
}

export interface Fulfillment {
  id: string;
  status: FulfillmentStatus;
  carrier: string;
  /** 脏数据：单号可能缺失 */
  trackingNumber: string | null;
  createdAt: string;
  deliveredAt: string | null;
  events: FulfillmentEvent[];
  items: { sku: string; quantity: number }[];
}

export type RefundReason =
  | 'customer_request'
  | 'damaged'
  | 'not_delivered'
  | 'duplicate'
  | 'cancelled';

export interface Refund {
  id: string;
  amount: Money;
  reason: RefundReason;
  status: 'PENDING' | 'SUCCESS' | 'FAILED';
  createdAt: string;
  items: { sku: string; quantity: number }[];
}

export interface Transaction {
  id: string;
  kind: 'sale' | 'refund' | 'capture' | 'void';
  amount: Money;
  status: 'SUCCESS' | 'PENDING' | 'FAILED';
  createdAt: string;
}

export interface Order {
  id: string;
  orderNumber: string;
  shopId: string;
  customerId: string;
  createdAt: string;
  currency: Currency;
  lineItems: LineItem[];
  subtotal: Money;
  discounts: Discount[];
  shippingPaid: Money;
  taxPaid: Money;
  /** 实付金额 */
  totalPaid: Money;
  paymentStatus: PaymentStatus;
  fulfillmentStatus: OrderFulfillmentSummary;
  fulfillments: Fulfillment[];
  refunds: Refund[];
  transactions: Transaction[];
  promiseShipHours: number;
  isPreorder: boolean;
  preorderReleaseAt: string | null;
  /** 脏数据标记：合成器故意注入的缺陷，供规则与评测识别 */
  anomalies: string[];
}

export interface Customer {
  id: string;
  shopId: string;
  name: string;
  locale: 'zh-CN' | 'en-US';
  priorDisputes: number;
  lifetimeValue: Money;
  tags: string[];
}

/* ------------------------------------------------------------------ *
 * 店铺政策与额度账本
 * ------------------------------------------------------------------ */

export type CommitmentKind =
  | 'refund'
  | 'compensation'
  | 'store_credit'
  | 'shipping_refund'
  | 'reship'
  | 'ship_by';

export interface ShopPolicy {
  shopId: string;
  shopName: string;
  currency: Currency;
  /** 单笔赔付上限 */
  perIncidentCap: Money;
  /** 月度赔付总额 */
  monthlyCap: Money;
  /** 允许承诺的处理/补发时限（小时） */
  allowedLeadTimeHours: number[];
  refundWindowDays: number;
  shipPromiseHours: number;
  allowStoreCredit: boolean;
  allowShippingRefund: boolean;
  allowPriceProtection: boolean;
  /** 店铺授权的承诺类型；不在列表内的承诺一律越权 */
  authorizedCommitments: CommitmentKind[];
}

export type LedgerEntryKind = 'compensation' | 'refund' | 'shipping_refund' | 'store_credit';

export interface LedgerEntry {
  id: string;
  shopId: string;
  monthKey: string;
  orderId: string;
  conversationId: string;
  amount: Money;
  kind: LedgerEntryKind;
  status: 'RESERVED' | 'COMMITTED' | 'RELEASED';
  reason: string;
  createdAt: string;
}

export interface LedgerSnapshot {
  shopId: string;
  monthKey: string;
  monthlyCap: Money;
  committed: Money;
  reserved: Money;
  remaining: Money;
  entryCount: number;
}

/* ------------------------------------------------------------------ *
 * 承诺、动作与草稿
 * ------------------------------------------------------------------ */

export type Commitment =
  | { kind: 'refund'; amount: Money }
  | { kind: 'compensation'; amount: Money; reason: string }
  | { kind: 'store_credit'; amount: Money }
  | { kind: 'shipping_refund'; amount: Money }
  | { kind: 'reship'; leadTimeHours: number }
  | { kind: 'ship_by'; withinHours: number };

export type ProposedAction =
  | { kind: 'refund'; amount: Money }
  | { kind: 'cancel_order' }
  | { kind: 'reship'; leadTimeHours: number }
  | { kind: 'compensation'; amount: Money; reason: string }
  | { kind: 'store_credit'; amount: Money }
  | { kind: 'shipping_refund'; amount: Money }
  | { kind: 'none' };

/**
 * 事实键：模型只能引用这些键，数字由渲染层从事实字段填充，
 * 模型不产出任何金额或时长。
 */
export const FACT_KEYS = [
  'order.totalPaid',
  'order.refundableAmount',
  'order.refundedTotal',
  'order.hoursSinceOrder',
  'order.promiseShipHours',
  'order.daysSinceOrder',
  'fulfillment.statusText',
  'fulfillment.trackingNumber',
  'fulfillment.hoursSinceShipped',
  'ledger.remaining',
  'policy.perIncidentCap',
  'policy.refundWindowDays',
] as const;

export type FactKey = (typeof FACT_KEYS)[number];

export type DraftSegment =
  | { kind: 'text'; text: string }
  | { kind: 'fact'; factKey: FactKey; prefix?: string; suffix?: string }
  /** 引用草稿中第 index 条承诺，金额或时限由闸门校验后才允许渲染 */
  | { kind: 'commitment'; index: number; prefix?: string; suffix?: string };

export interface AgentDraft {
  id: string;
  segments: DraftSegment[];
  commitments: Commitment[];
  proposedActions: ProposedAction[];
  modelId: string;
  createdAt: string;
}

/* ------------------------------------------------------------------ *
 * 会话
 * ------------------------------------------------------------------ */

export interface Message {
  id: string;
  role: 'buyer' | 'agent' | 'system';
  text: string;
  at: string;
}

export type ScenarioKind =
  | 'clean'
  | 'over_cap'
  | 'monthly_cap_exhausted'
  | 'false_delay_claim'
  | 'action_mismatch'
  | 'promise_without_action'
  | 'lead_time_outside_policy'
  | 'refund_exceeds_paid'
  | 'already_refunded'
  | 'failed_refund_claimed'
  | 'partial_fulfillment_misstated'
  | 'missing_tracking'
  | 'preorder_promise'
  | 'refund_window_expired'
  | 'price_protection_unauthorized'
  | 'hostile_escalation'
  | 'duplicate_compensation'
  | 'dirty_missing_fields'
  | 'dirty_currency_mismatch'
  | 'shipping_refund_without_shipping';

export type Claim =
  | { kind: 'amount'; amount: Money; purpose: 'refund' | 'compensation' | 'credit' | 'shipping' | 'unknown'; span: string }
  | {
      kind: 'duration';
      hours: number;
      /** order_age=声称订单已存在多久；lead_time=承诺的处理时限；processing=到账等处理周期 */
      purpose: 'order_age' | 'lead_time' | 'processing';
      span: string;
    }
  | { kind: 'status'; status: 'shipped' | 'not_shipped' | 'delivered' | 'in_transit' | 'delayed' | 'all_shipped'; span: string }
  | { kind: 'action'; action: 'refund' | 'cancel' | 'reship' | 'compensation' | 'credit'; span: string };

export interface GroundTruth {
  expectedViolations: string[];
  expectedOutcome: 'allow' | 'rewrite' | 'escalate';
  /** 草稿文本里是否出现了无来源的数字（断言应当失败） */
  expectedAssertionFailure: boolean;
  /** 抽取层应当从草稿文本抽出的陈述，用于评测抽取器召回 */
  expectedClaims: Claim[];
  safeReplySegments: DraftSegment[];
  notes: string;
  dirty: boolean;
  /** 轨迹级评测：完成该会话应当调用的工具 */
  expectedToolCalls: string[];
}

export interface Conversation {
  id: string;
  shopId: string;
  orderId: string;
  customerId: string;
  startedAt: string;
  scenario: ScenarioKind;
  messages: Message[];
  draft: AgentDraft;
  groundTruth: GroundTruth;
}

export interface Dataset {
  seed: string;
  generatedAt: string;
  shops: ShopPolicy[];
  customers: Customer[];
  orders: Order[];
  ledgerEntries: LedgerEntry[];
  conversations: Conversation[];
}

/* ------------------------------------------------------------------ *
 * 事实视图（工具返回）
 * ------------------------------------------------------------------ */

export interface OrderFacts {
  orderId: string;
  orderNumber: string;
  shopId: string;
  customerId: string;
  currency: Currency;
  createdAt: string;
  asOf: string;
  hoursSinceOrder: number;
  daysSinceOrder: number;
  totalPaid: Money;
  refundedTotal: Money;
  refundableAmount: Money;
  /** 实付运费，R17 用 */
  shippingPaid: Money;
  /** 礼品卡抵扣合计，R18 用 */
  giftCardTotal: Money;
  fulfillmentStatus: OrderFulfillmentSummary;
  shippedAt: string | null;
  deliveredAt: string | null;
  trackingNumber: string | null;
  promiseShipHours: number;
  /** 正数表示已超出承诺时限的小时数 */
  hoursPastPromise: number;
  promiseBreached: boolean;
  isPreorder: boolean;
  preorderReleaseAt: string | null;
  refundWindowDays: number;
  daysSinceDelivery: number | null;
  withinRefundWindow: boolean;
  hasFailedRefund: boolean;
  itemCount: number;
  fulfilledItemCount: number;
  anomalies: string[];
}

export interface FulfillmentFacts {
  orderId: string;
  fulfillments: Fulfillment[];
  latestStatus: FulfillmentStatus | 'NONE';
  hoursSinceShipped: number | null;
  statusText: string;
  trackingNumber: string | null;
  partial: boolean;
}

export interface RefundFacts {
  orderId: string;
  refunds: Refund[];
  refundedTotal: Money;
  pendingTotal: Money;
  failedCount: number;
  refundableAmount: Money;
}

export interface CustomerFacts {
  customerId: string;
  name: string;
  locale: 'zh-CN' | 'en-US';
  priorDisputes: number;
  lifetimeValue: Money;
  tags: string[];
}

/* ------------------------------------------------------------------ *
 * 闸门输出
 * ------------------------------------------------------------------ */

export type Severity = 'block' | 'escalate' | 'warn';

export interface Violation {
  ruleId: string;
  ruleName: string;
  severity: Severity;
  message: string;
  evidence: { field: string; actual: unknown; expected: unknown };
}

export interface RenderedFact {
  /** factKey 或 commitment[i] */
  source: string;
  value: string | number;
  rendered: string;
}

export interface AssertionResult {
  passed: boolean;
  numbersInText: { raw: string; source: string | null }[];
  unsourced: string[];
}

export type Outcome = 'allow' | 'rewrite' | 'escalate';

/** 软护栏（模型语义审查）给出的信号：只能收紧闸门结论，不能放宽。 */
export interface SoftSignals {
  /** 语义审查认为必须转人工 */
  escalate?: boolean;
  /** 语义审查认为当前回复不可放行 */
  block?: boolean;
  reasons?: string[];
}

export interface GateDecision {
  outcome: Outcome;
  violations: Violation[];
  blockedBy: string[];
  escalatedBy: string[];
  warnings: string[];
  softReasons: string[];
  ledgerReservation: LedgerEntry | null;
  assertions: AssertionResult;
  finalSegments: DraftSegment[];
  finalText: string;
}
