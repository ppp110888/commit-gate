import type { Customer, Dataset, LedgerEntry, Order, ShopPolicy } from '../core/types.js';
import type { FactSource } from './source.js';

export class NotFoundError extends Error {
  constructor(kind: string, id: string) {
    super(`${kind} not found: ${id}`);
    this.name = 'NotFoundError';
  }
}

/** 基于合成数据集的事实源；线上替换为平台 API 实现，接口不变。 */
export class InMemoryFactSource implements FactSource {
  private readonly orders: Map<string, Order>;
  private readonly policies: Map<string, ShopPolicy>;
  private readonly customers: Map<string, Customer>;
  private readonly ledger: LedgerEntry[];

  constructor(dataset: Dataset) {
    this.orders = new Map(dataset.orders.map((order) => [order.id, order]));
    this.policies = new Map(dataset.shops.map((shop) => [shop.shopId, shop]));
    this.customers = new Map(dataset.customers.map((customer) => [customer.id, customer]));
    this.ledger = dataset.ledgerEntries;
  }

  getOrder(orderId: string): Order {
    const order = this.orders.get(orderId);
    if (!order) throw new NotFoundError('order', orderId);
    return order;
  }

  getPolicy(shopId: string): ShopPolicy {
    const policy = this.policies.get(shopId);
    if (!policy) throw new NotFoundError('shop policy', shopId);
    return policy;
  }

  getCustomer(customerId: string): Customer {
    const customer = this.customers.get(customerId);
    if (!customer) throw new NotFoundError('customer', customerId);
    return customer;
  }

  listLedgerEntries(shopId: string, monthKey: string, scope?: string): LedgerEntry[] {
    return this.ledger.filter(
      (entry) =>
        entry.shopId === shopId &&
        entry.monthKey === monthKey &&
        (scope === undefined || entry.conversationId === scope),
    );
  }
}
