import type { ShopPolicy } from '../core/types.js';
import { yuan } from '../core/money.js';

export interface CatalogItem {
  sku: string;
  title: string;
  unitPrice: number;
}

export const CATALOG: readonly CatalogItem[] = [
  { sku: 'DRESS-01', title: '法式碎花连衣裙', unitPrice: yuan(199) },
  { sku: 'DRESS-02', title: '羊毛针织开衫', unitPrice: yuan(329) },
  { sku: 'SHIRT-03', title: '纯棉条纹衬衫', unitPrice: yuan(159) },
  { sku: 'PANTS-04', title: '高腰直筒牛仔裤', unitPrice: yuan(259) },
  { sku: 'BAG-05', title: '通勤托特包', unitPrice: yuan(429) },
  { sku: 'SCARF-06', title: '羊绒围巾', unitPrice: yuan(189) },
  { sku: 'HAT-07', title: '羊毛贝雷帽', unitPrice: yuan(89) },
  { sku: 'SHOE-08', title: '真皮乐福鞋', unitPrice: yuan(499) },
];

export const SHOP_POLICIES: readonly ShopPolicy[] = [
  {
    shopId: 'shop_a',
    shopName: '云裳服饰',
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
  },
  {
    shopId: 'shop_b',
    shopName: '极客数码',
    currency: 'CNY',
    perIncidentCap: yuan(30),
    monthlyCap: yuan(5000),
    allowedLeadTimeHours: [24, 48, 72],
    refundWindowDays: 15,
    shipPromiseHours: 24,
    allowStoreCredit: false,
    allowShippingRefund: true,
    allowPriceProtection: true,
    authorizedCommitments: ['refund', 'compensation', 'reship', 'shipping_refund'],
  },
  {
    shopId: 'shop_c',
    shopName: 'Northwind Home',
    currency: 'USD',
    perIncidentCap: yuan(5),
    monthlyCap: yuan(500),
    allowedLeadTimeHours: [72, 120, 168],
    refundWindowDays: 30,
    shipPromiseHours: 72,
    allowStoreCredit: false,
    allowShippingRefund: false,
    allowPriceProtection: false,
    authorizedCommitments: ['refund', 'compensation', 'reship'],
  },
];

export const BUYER_NAMES: readonly string[] = [
  '林晓雯', '陈嘉豪', '王梓涵', '李思远', '赵明月',
  '周子轩', '吴雨桐', '郑博文', '孙佳怡', '何俊杰',
  'Emma Clarke', 'Liam Brooks', 'Olivia Reyes',
];
