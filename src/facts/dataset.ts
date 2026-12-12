import type { Customer, Dataset, Order, ShopPolicy } from '../core/types.js';
import type { LedgerStore } from './ledger.js';
import { NotFoundError } from './memory.js';
import type { FactSource } from './source.js';

/**
 * 数据集事实源：订单、买家、政策来自合成数据集，账本来自可持久化的 LedgerStore。
 * 线上把订单与政策换成平台 API 实现即可，工具层与闸门不用改。
 */
export class DatasetFactSource implements FactSource {
  private readonly orders: Map<string, Order>;
  private readonly policies: Map<string, ShopPolicy>;
  private readonly customers: Map<string, Customer>;

  constructor(
    dataset: Dataset,
    private readonly ledger: LedgerStore,
  ) {
    this.orders = new Map(dataset.orders.map((order) => [order.id, order]));
    this.policies = new Map(dataset.shops.map((shop) => [shop.shopId, shop]));
    this.customers = new Map(dataset.customers.map((customer) => [customer.id, customer]));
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

  listLedgerEntries(shopId: string, monthKey: string, scope?: string) {
    return this.ledger.list(shopId, monthKey, scope);
  }
}
