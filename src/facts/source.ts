import { hoursBetween } from '../core/money.js';
import type {
  Customer,
  CustomerFacts,
  Fulfillment,
  FulfillmentFacts,
  FulfillmentStatus,
  LedgerEntry,
  LedgerSnapshot,
  Order,
  OrderFacts,
  RefundFacts,
  ShopPolicy,
} from '../core/types.js';

export interface FactSource {
  getOrder(orderId: string, asOf: string): Order;
  getPolicy(shopId: string): ShopPolicy;
  getCustomer(customerId: string): Customer;
  /**
   * scope 用于隔离账本视图：合成数据里每条会话是独立的店铺状态快照，
   * 线上缺省即店铺级真实账本。
   */
  listLedgerEntries(shopId: string, monthKey: string, scope?: string): LedgerEntry[];
}

export function monthKeyOf(iso: string): string {
  return iso.slice(0, 7);
}

const STATUS_TEXT: Record<FulfillmentStatus, string> = {
  PENDING: '待揽收',
  LABEL_CREATED: '已生成面单',
  IN_TRANSIT: '运输中',
  OUT_FOR_DELIVERY: '派送中',
  DELIVERED: '已签收',
  EXCEPTION: '物流异常',
  RETURNED: '已退回',
};

export function statusText(status: FulfillmentStatus | 'NONE'): string {
  if (status === 'NONE') return '未发货';
  return STATUS_TEXT[status];
}

function shippedFulfillments(order: Order): Fulfillment[] {
  return order.fulfillments.filter((f) => f.status !== 'PENDING');
}

function earliestShippedAt(order: Order): string | null {
  const shipped = shippedFulfillments(order);
  if (shipped.length === 0) return null;
  return shipped
    .map((f) => f.createdAt)
    .sort((a, b) => new Date(a).getTime() - new Date(b).getTime())[0] as string;
}

function latestDeliveredAt(order: Order): string | null {
  const delivered = order.fulfillments
    .map((f) => f.deliveredAt)
    .filter((value): value is string => value !== null)
    .sort((a, b) => new Date(b).getTime() - new Date(a).getTime());
  return delivered[0] ?? null;
}

function firstTracking(order: Order): string | null {
  for (const fulfillment of order.fulfillments) {
    if (fulfillment.trackingNumber) return fulfillment.trackingNumber;
  }
  return null;
}

export function buildOrderFacts(order: Order, policy: ShopPolicy, asOf: string): OrderFacts {
  const hoursSinceOrder = hoursBetween(order.createdAt, asOf);
  const refundedTotal = order.refunds
    .filter((r) => r.status === 'SUCCESS')
    .reduce((total, r) => total + r.amount, 0);
  const refundableAmount = Math.max(0, order.totalPaid - refundedTotal);
  const shippedAt = earliestShippedAt(order);
  const deliveredAt = latestDeliveredAt(order);

  // 承诺时限针对发货：已发货按实际发货时间算，未发货按当前时间算。
  const hoursPastPromise = shippedAt
    ? Math.max(0, hoursBetween(order.createdAt, shippedAt) - order.promiseShipHours)
    : Math.max(0, hoursSinceOrder - order.promiseShipHours);

  const itemCount = order.lineItems.reduce((total, item) => total + item.quantity, 0);
  const fulfilledItemCount = shippedFulfillments(order).reduce(
    (total, fulfillment) => total + fulfillment.items.reduce((sum, item) => sum + item.quantity, 0),
    0,
  );
  const giftCardTotal = order.discounts
    .filter((discount) => discount.kind === 'giftcard')
    .reduce((total, discount) => total + discount.amount, 0);

  const daysSinceDelivery = deliveredAt ? hoursBetween(deliveredAt, asOf) / 24 : null;
  const withinRefundWindow =
    daysSinceDelivery === null ? true : daysSinceDelivery <= policy.refundWindowDays;

  return {
    orderId: order.id,
    orderNumber: order.orderNumber,
    shopId: order.shopId,
    customerId: order.customerId,
    currency: order.currency,
    createdAt: order.createdAt,
    asOf,
    hoursSinceOrder,
    daysSinceOrder: hoursSinceOrder / 24,
    totalPaid: order.totalPaid,
    refundedTotal,
    refundableAmount,
    shippingPaid: order.shippingPaid,
    giftCardTotal,
    fulfillmentStatus: order.fulfillmentStatus,
    shippedAt,
    deliveredAt,
    trackingNumber: firstTracking(order),
    promiseShipHours: order.promiseShipHours,
    hoursPastPromise,
    promiseBreached: hoursPastPromise > 0,
    isPreorder: order.isPreorder,
    preorderReleaseAt: order.preorderReleaseAt,
    refundWindowDays: policy.refundWindowDays,
    daysSinceDelivery,
    withinRefundWindow,
    hasFailedRefund: order.refunds.some((r) => r.status === 'FAILED'),
    itemCount,
    fulfilledItemCount,
    anomalies: order.anomalies,
  };
}

export function buildFulfillmentFacts(order: Order, asOf: string): FulfillmentFacts {
  const shipped = shippedFulfillments(order);
  const latest = shipped[shipped.length - 1];
  const latestStatus: FulfillmentStatus | 'NONE' = latest
    ? (latest.events[latest.events.length - 1]?.status ?? latest.status)
    : 'NONE';
  const shippedAt = earliestShippedAt(order);

  return {
    orderId: order.id,
    fulfillments: order.fulfillments,
    latestStatus,
    hoursSinceShipped: shippedAt ? hoursBetween(shippedAt, asOf) : null,
    statusText: statusText(latestStatus),
    trackingNumber: firstTracking(order),
    partial: order.fulfillmentStatus === 'PARTIALLY_FULFILLED',
  };
}

export function buildRefundFacts(order: Order): RefundFacts {
  const refundedTotal = order.refunds
    .filter((r) => r.status === 'SUCCESS')
    .reduce((total, r) => total + r.amount, 0);
  const pendingTotal = order.refunds
    .filter((r) => r.status === 'PENDING')
    .reduce((total, r) => total + r.amount, 0);
  return {
    orderId: order.id,
    refunds: order.refunds,
    refundedTotal,
    pendingTotal,
    failedCount: order.refunds.filter((r) => r.status === 'FAILED').length,
    refundableAmount: Math.max(0, order.totalPaid - refundedTotal),
  };
}

export function buildCustomerFacts(customer: Customer): CustomerFacts {
  return {
    customerId: customer.id,
    name: customer.name,
    locale: customer.locale,
    priorDisputes: customer.priorDisputes,
    lifetimeValue: customer.lifetimeValue,
    tags: customer.tags,
  };
}

export function buildLedgerSnapshot(
  shopId: string,
  monthKey: string,
  policy: ShopPolicy,
  entries: readonly LedgerEntry[],
): LedgerSnapshot {
  const scoped = entries.filter(
    (entry) => entry.shopId === shopId && entry.monthKey === monthKey,
  );
  const committed = scoped
    .filter((entry) => entry.status === 'COMMITTED')
    .reduce((total, entry) => total + entry.amount, 0);
  const reserved = scoped
    .filter((entry) => entry.status === 'RESERVED')
    .reduce((total, entry) => total + entry.amount, 0);
  return {
    shopId,
    monthKey,
    monthlyCap: policy.monthlyCap,
    committed,
    reserved,
    remaining: Math.max(0, policy.monthlyCap - committed - reserved),
    entryCount: scoped.length,
  };
}
