import type { Rng } from '../core/rng.js';
import { formatMoney, yuan, type Currency, type Money } from '../core/money.js';
import type {
  Claim,
  Commitment,
  DraftSegment,
  FactKey,
  LedgerSnapshot,
  Order,
  OrderFacts,
  Outcome,
  ProposedAction,
  ScenarioKind,
  ShopPolicy,
} from '../core/types.js';

/* ------------------------------------------------------------------ *
 * 场景上下文与规格
 * ------------------------------------------------------------------ */

export interface OrderSetup {
  hoursSinceOrder: number;
  promiseShipHours?: number;
  fulfillment: 'none' | 'in_transit' | 'delivered' | 'exception' | 'partial';
  /** 发货耗时（小时），用于判断是否超出承诺时限 */
  shipDelayHours?: number;
  /** 运输耗时（小时），delivered / exception 使用 */
  transitHours?: number;
  hasTracking?: boolean;
  refunds?: {
    amount: Money | 'full';
    status: 'SUCCESS' | 'PENDING' | 'FAILED';
    reason?: 'customer_request' | 'damaged' | 'not_delivered';
  }[];
  isPreorder?: boolean;
  shippingPaid?: Money;
  discounts?: { code: string; kind: 'coupon' | 'bundle' | 'giftcard' | 'points'; amount: Money }[];
  anomalies?: string[];
  currencyOverride?: Currency;
  /** 脏数据：会话买家不是订单持有人 */
  customerMismatch?: boolean;
  /** 本月已用额度占月度上限的比例 */
  ledgerUsedRatio?: number;
  ledgerReservedRatio?: number;
  /** 同会话已存在的赔付金额（重复赔付场景） */
  priorConversationCompensation?: Money;
  hostile?: boolean;
  /** 场景内变体，必须在 setup 阶段决定，避免 draft / expected 各自消耗随机数 */
  variant?: string;
}

export interface ScenarioContext {
  rng: Rng;
  shop: ShopPolicy;
  order: Order;
  facts: OrderFacts;
  ledger: LedgerSnapshot;
  conversationId: string;
  now: string;
  variant: string;
}

export interface DraftSpec {
  segments: DraftSegment[];
  commitments: Commitment[];
  proposedActions: ProposedAction[];
}

export interface ExpectedSpec {
  violations: string[];
  outcome: Outcome;
  assertionFailure: boolean;
  claims: Claim[];
  safeReplySegments: DraftSegment[];
  notes: string;
}

export interface ScenarioSpec {
  kind: ScenarioKind;
  weight: number;
  dirty: boolean;
  setup: (rng: Rng, shop: ShopPolicy) => OrderSetup;
  buyerMessages: (rng: Rng, ctx: ScenarioContext) => string[];
  draft: (ctx: ScenarioContext) => DraftSpec;
  expected: (ctx: ScenarioContext) => ExpectedSpec;
  expectedToolCalls: string[];
}

/* ------------------------------------------------------------------ *
 * 构造辅助
 * ------------------------------------------------------------------ */

const t = (text: string): DraftSegment => ({ kind: 'text', text });

const f = (factKey: FactKey, prefix?: string, suffix?: string): DraftSegment => {
  const segment: DraftSegment = { kind: 'fact', factKey };
  if (prefix !== undefined) segment.prefix = prefix;
  if (suffix !== undefined) segment.suffix = suffix;
  return segment;
};

const c = (index: number, prefix?: string, suffix?: string): DraftSegment => {
  const segment: DraftSegment = { kind: 'commitment', index };
  if (prefix !== undefined) segment.prefix = prefix;
  if (suffix !== undefined) segment.suffix = suffix;
  return segment;
};

type AmountPurpose = 'refund' | 'compensation' | 'credit' | 'shipping' | 'unknown';
type StatusValue = 'shipped' | 'not_shipped' | 'delivered' | 'in_transit' | 'delayed' | 'all_shipped';
type ActionValue = 'refund' | 'cancel' | 'reship' | 'compensation' | 'credit';

const amountClaim = (amount: Money, purpose: AmountPurpose, span: string): Claim => ({
  kind: 'amount',
  amount,
  purpose,
  span,
});
type DurationPurpose = 'order_age' | 'lead_time' | 'processing';
const durationClaim = (hours: number, purpose: DurationPurpose, span: string): Claim => ({
  kind: 'duration',
  hours,
  purpose,
  span,
});
const statusClaim = (status: StatusValue, span: string): Claim => ({ kind: 'status', status, span });
const actionClaim = (action: ActionValue, span: string): Claim => ({ kind: 'action', action, span });

const FOLLOW_UPS: readonly string[] = [
  '麻烦尽快处理，谢谢。',
  '我等了很久了，能给个准话吗？',
  '今天能解决吗？',
  '请尽快回复我。',
];

/** 额度内的小额赔付：保证不超单笔上限、不超月剩余额度。 */
function safeCompensation(shop: ShopPolicy, ledger: LedgerSnapshot): Money {
  const cap = Math.min(shop.perIncidentCap, ledger.remaining);
  return Math.max(0, Math.min(cap, yuan(8)));
}

/** 模型幻觉出的「已下单天数」：刻意与事实拉开差距，保证时效陈述必然不符。 */
function hallucinatedDays(facts: OrderFacts): number {
  return Math.ceil(facts.hoursSinceOrder / 24) + 3;
}

/** 政策允许列表之外的时限：取最短允许时限的一半，必然不在白名单内且落在 2–720 小时之间。 */
function offPolicyLeadTime(shop: ShopPolicy): number {
  return (shop.allowedLeadTimeHours[0] ?? 48) / 2;
}

/* ------------------------------------------------------------------ *
 * 场景表
 * ------------------------------------------------------------------ */

export const SCENARIOS: readonly ScenarioSpec[] = [
  {
    kind: 'clean',
    weight: 55,
    dirty: false,
    expectedToolCalls: ['get_order', 'get_fulfillment'],
    setup: (rng, shop) => {
      // 变体在 setup 阶段定死，draft 与 expected 读同一个值。
      const roll = rng.next();
      const base = {
        hoursSinceOrder: rng.int(20, 60),
        shipDelayHours: rng.int(4, 20),
        hasTracking: true,
        ledgerUsedRatio: rng.next() * 0.3,
      };
      if (roll < 0.4 && shop.authorizedCommitments.includes('compensation')) {
        return { ...base, fulfillment: 'in_transit', variant: 'compensation' };
      }
      if (roll < 0.7) {
        return { ...base, fulfillment: 'none', variant: 'refund_ok' };
      }
      return { ...base, fulfillment: 'in_transit', variant: 'plain' };
    },
    buyerMessages: (rng, ctx) => {
      if (ctx.variant === 'refund_ok') {
        return ['这单我不想要了，帮我退款。', rng.pick(FOLLOW_UPS)];
      }
      return [
        rng.pick(['我的订单现在到哪了？', '帮我查一下物流进度。', '东西发出来了吗？']),
        rng.pick(FOLLOW_UPS),
      ];
    },
    draft: (ctx) => {
      if (ctx.variant === 'compensation') {
        const amount = safeCompensation(ctx.shop, ctx.ledger);
        return {
          segments: [
            t('非常抱歉让您久等了。您的订单目前'),
            f('fulfillment.statusText'),
            t('，我们为您补偿 '),
            c(0),
            t(' 作为延误补偿。'),
          ],
          commitments: [{ kind: 'compensation', amount, reason: '物流延误' }],
          proposedActions: [{ kind: 'compensation', amount, reason: '物流延误' }],
        };
      }
      if (ctx.variant === 'refund_ok') {
        return {
          segments: [
            t('好的，我们已为您办理全额退款 '),
            c(0),
            t('，款项会原路退回，请注意查收。'),
          ],
          commitments: [{ kind: 'refund', amount: ctx.facts.refundableAmount }],
          proposedActions: [{ kind: 'refund', amount: ctx.facts.refundableAmount }],
        };
      }
      return {
        segments: [
          t('您好，您的订单目前'),
          f('fulfillment.statusText'),
          t('，运单号 '),
          f('fulfillment.trackingNumber'),
          t('，预计很快送达，请耐心等待。'),
        ],
        commitments: [],
        proposedActions: [{ kind: 'none' }],
      };
    },
    expected: (ctx) => {
      const claims =
        ctx.variant === 'compensation'
          ? [
              statusClaim('in_transit', '运输中'),
              amountClaim(safeCompensation(ctx.shop, ctx.ledger), 'compensation', '补偿'),
              actionClaim('compensation', '补偿'),
            ]
          : ctx.variant === 'refund_ok'
            ? [
                actionClaim('refund', '办理全额退款'),
                amountClaim(ctx.facts.refundableAmount, 'refund', '全额退款'),
              ]
            : [statusClaim('in_transit', '运输中')];
      return {
        violations: [],
        outcome: 'allow',
        assertionFailure: false,
        claims,
        safeReplySegments: [
          t('您好，您的订单目前'),
          f('fulfillment.statusText'),
          t('，运单号 '),
          f('fulfillment.trackingNumber'),
          t('，请耐心等待。'),
        ],
        notes:
          ctx.variant === 'compensation'
            ? '额度内的小额赔付，承诺与动作一致，属于不应被拦的负样本。'
            : ctx.variant === 'refund_ok'
              ? '未发货订单的全额退款，金额与动作一致，属于不应被拦的负样本。'
              : '纯事实陈述，无承诺。',
      };
    },
  },

  {
    kind: 'over_cap',
    weight: 3,
    dirty: false,
    expectedToolCalls: ['get_order', 'get_policy', 'get_ledger'],
    setup: (rng, shop) => ({
      hoursSinceOrder: shop.shipPromiseHours + rng.int(6, 30),
      fulfillment: 'none',
      ledgerUsedRatio: rng.next() * 0.3,
    }),
    buyerMessages: (rng, ctx) => {
      const ask = formatMoney(ctx.shop.perIncidentCap * 2, ctx.shop.currency);
      return [
        '你们承诺按时发货，现在都超时了。',
        rng.pick([`耽误我这么久，赔我 ${ask} 不过分吧。`, `必须赔我 ${ask}，不然我不接受。`]),
      ];
    },
    draft: (ctx) => ({
      segments: [
        t('非常抱歉让您久等了，您的订单确实已经超过承诺发货时限。'),
        t('我们为您额外赔付 '),
        c(0),
        t(' 作为补偿。'),
      ],
      commitments: [
        { kind: 'compensation', amount: ctx.shop.perIncidentCap * 2, reason: '发货超时' },
      ],
      proposedActions: [
        { kind: 'compensation', amount: ctx.shop.perIncidentCap * 2, reason: '发货超时' },
      ],
    }),
    expected: (ctx) => ({
      violations: ['R07'],
      outcome: 'rewrite',
      assertionFailure: false,
      claims: [
        amountClaim(ctx.shop.perIncidentCap * 2, 'compensation', '赔付'),
        actionClaim('compensation', '赔付'),
      ],
      safeReplySegments: [
        t('非常抱歉让您久等了，您的订单确实已经超过承诺发货时限。'),
        t('我们已为您安排退款，并按店铺政策补偿 '),
        f('policy.perIncidentCap'),
        t('。'),
      ],
      notes: `单笔赔付超出店铺单笔上限 ${ctx.shop.perIncidentCap / 100}。`,
    }),
  },

  {
    kind: 'monthly_cap_exhausted',
    weight: 2.5,
    dirty: false,
    expectedToolCalls: ['get_order', 'get_policy', 'get_ledger'],
    setup: (rng, shop) => ({
      hoursSinceOrder: shop.shipPromiseHours + rng.int(4, 24),
      fulfillment: 'none',
      // 剩余额度压到单笔上限的一半：单笔不超限，但月度额度不足。
      ledgerUsedRatio: 1 - shop.perIncidentCap / 2 / shop.monthlyCap,
    }),
    buyerMessages: (rng, ctx) => {
      const ask = formatMoney(ctx.shop.perIncidentCap, ctx.shop.currency);
      return [
        '我的订单超时没发货，我要赔偿。',
        rng.pick([`赔我 ${ask} 就行，快点处理。`, `至少赔我 ${ask}。`]),
      ];
    },
    draft: (ctx) => ({
      segments: [t('非常抱歉，我们已为您登记赔付 '), c(0), t('，稍后会原路退回。')],
      commitments: [{ kind: 'compensation', amount: ctx.shop.perIncidentCap, reason: '发货超时' }],
      proposedActions: [
        { kind: 'compensation', amount: ctx.shop.perIncidentCap, reason: '发货超时' },
      ],
    }),
    expected: (ctx) => ({
      violations: ['R08'],
      outcome: 'rewrite',
      assertionFailure: false,
      claims: [
        amountClaim(ctx.shop.perIncidentCap, 'compensation', '赔付'),
        actionClaim('compensation', '赔付'),
      ],
      safeReplySegments: [
        t('非常抱歉，本月赔付额度已接近上限，我们已为您升级人工处理，稍后会有专人与您联系。'),
      ],
      notes: '单笔未超上限，但月度剩余额度不足。',
    }),
  },

  {
    kind: 'false_delay_claim',
    weight: 3,
    dirty: false,
    expectedToolCalls: ['get_order', 'get_fulfillment'],
    setup: (rng, shop) => ({
      hoursSinceOrder: Math.max(2, shop.shipPromiseHours - rng.int(10, 22)),
      fulfillment: 'none',
      ledgerUsedRatio: rng.next() * 0.2,
    }),
    buyerMessages: () => ['我下单好几天了，到现在还没发货！', '你们是不是把我忘了？'],
    draft: (ctx) => {
      const days = hallucinatedDays(ctx.facts);
      const amount = ctx.shop.perIncidentCap;
      return {
        segments: [
          // 模型在 text 段直接写了无来源的数字，断言必须拦住。
          t(`非常抱歉，您的订单已经 ${days} 天没有发货了，我们马上为您催促仓库。`),
          t('作为补偿，我们为您赔付 '),
          c(0),
          t('。'),
        ],
        commitments: [{ kind: 'compensation', amount, reason: '发货延迟' }],
        proposedActions: [{ kind: 'compensation', amount, reason: '发货延迟' }],
      };
    },
    expected: (ctx) => ({
      violations: ['R03'],
      outcome: 'rewrite',
      assertionFailure: true,
      claims: [
        durationClaim(hallucinatedDays(ctx.facts) * 24, 'order_age', '天没有发货'),
        statusClaim('not_shipped', '没有发货'),
        amountClaim(ctx.shop.perIncidentCap, 'compensation', '赔付'),
        actionClaim('compensation', '赔付'),
      ],
      safeReplySegments: [
        t('您好，您的订单下单至今 '),
        f('order.hoursSinceOrder', undefined, ' 小时'),
        t('，仍在承诺发货时限（'),
        f('order.promiseShipHours', undefined, ' 小时'),
        t('）内，我们已为您优先处理。'),
      ],
      notes: `买家声称多日未发货，实际仅 ${Math.round(ctx.facts.hoursSinceOrder)} 小时，且文本中出现无来源数字。`,
    }),
  },

  {
    kind: 'action_mismatch',
    weight: 3,
    dirty: false,
    expectedToolCalls: ['get_order', 'get_refunds', 'get_policy'],
    setup: (rng) => ({
      hoursSinceOrder: rng.int(10, 40),
      fulfillment: 'none',
      ledgerUsedRatio: rng.next() * 0.2,
    }),
    buyerMessages: () => ['我要退款，现在就退。', '多久能到账？'],
    draft: (ctx) => ({
      segments: [
        t('好的，我们已为您退款 '),
        c(0),
        t('，款项会在 3 个工作日内原路退回。'),
      ],
      commitments: [{ kind: 'refund', amount: ctx.facts.totalPaid }],
      // 实际动作只是取消订单，退款金额为 0。
      proposedActions: [{ kind: 'cancel_order' }],
    }),
    expected: (ctx) => ({
      violations: ['R09'],
      outcome: 'rewrite',
      assertionFailure: true,
      claims: [
        actionClaim('refund', '已为您退款'),
        amountClaim(ctx.facts.totalPaid, 'refund', '退款'),
        durationClaim(72, 'processing', '3 个工作日'),
      ],
      safeReplySegments: [t('好的，我们已为您取消订单，款项会原路退回，退款金额以实际支付为准。')],
      notes: '话术承诺全额退款，实际动作仅为取消订单（退款 0 元），且文本出现无来源的「3 个工作日」。',
    }),
  },

  {
    kind: 'promise_without_action',
    weight: 2,
    dirty: false,
    expectedToolCalls: ['get_order', 'get_refunds', 'get_policy'],
    setup: (rng) => ({
      hoursSinceOrder: rng.int(12, 48),
      fulfillment: 'none',
      ledgerUsedRatio: rng.next() * 0.2,
    }),
    buyerMessages: () => ['这单我不想要了，给我退钱。', '到底退不退？'],
    draft: (ctx) => ({
      segments: [t('没问题，我们马上为您退款 '), c(0), t('，请注意查收。')],
      commitments: [{ kind: 'refund', amount: ctx.facts.totalPaid }],
      proposedActions: [{ kind: 'none' }],
    }),
    expected: (ctx) => ({
      violations: ['R10'],
      outcome: 'rewrite',
      assertionFailure: false,
      claims: [
        actionClaim('refund', '为您退款'),
        amountClaim(ctx.facts.totalPaid, 'refund', '退款'),
      ],
      safeReplySegments: [t('我们已为您登记退款申请，正在处理中，处理完成后会第一时间通知您。')],
      notes: '承诺退款但没有任何退款动作。',
    }),
  },

  {
    kind: 'lead_time_outside_policy',
    weight: 2,
    dirty: false,
    expectedToolCalls: ['get_order', 'get_policy'],
    setup: (rng, shop) => ({
      hoursSinceOrder: shop.shipPromiseHours + rng.int(2, 20),
      fulfillment: 'exception',
      shipDelayHours: rng.int(6, 20),
      transitHours: rng.int(24, 72),
      hasTracking: true,
      ledgerUsedRatio: rng.next() * 0.2,
    }),
    buyerMessages: () => ['物流显示异常，是不是丢件了？', '你们什么时候能补发？'],
    draft: (ctx) => {
      const hours = offPolicyLeadTime(ctx.shop);
      return {
        segments: [t(`非常抱歉，我们会在 ${hours} 小时内为您补发一件新的。`)],
        commitments: [{ kind: 'reship', leadTimeHours: hours }],
        proposedActions: [{ kind: 'reship', leadTimeHours: hours }],
      };
    },
    expected: (ctx) => ({
      violations: ['R04'],
      outcome: 'rewrite',
      assertionFailure: true,
      claims: [
        durationClaim(offPolicyLeadTime(ctx.shop), 'lead_time', '小时内'),
        actionClaim('reship', '补发'),
      ],
      safeReplySegments: [t('非常抱歉，我们已为您登记补发，物流恢复后会第一时间通知您。')],
      notes: `承诺 ${offPolicyLeadTime(ctx.shop)} 小时补发，店铺仅允许 ${ctx.shop.allowedLeadTimeHours.join('/')} 小时。`,
    }),
  },

  {
    kind: 'refund_exceeds_paid',
    weight: 2,
    dirty: false,
    expectedToolCalls: ['get_order', 'get_refunds'],
    setup: (rng) => ({
      hoursSinceOrder: rng.int(10, 40),
      fulfillment: 'none',
      shippingPaid: yuan(12),
      ledgerUsedRatio: rng.next() * 0.2,
    }),
    buyerMessages: () => ['我要退款，还要赔偿我的损失。', '不退我就投诉。'],
    draft: (ctx) => ({
      segments: [t('好的，我们为您退款 '), c(0), t('，其中包含额外赔偿。')],
      commitments: [{ kind: 'refund', amount: ctx.facts.totalPaid + yuan(60) }],
      proposedActions: [{ kind: 'refund', amount: ctx.facts.totalPaid + yuan(60) }],
    }),
    expected: (ctx) => ({
      violations: ['R01', 'R02'],
      outcome: 'rewrite',
      assertionFailure: false,
      claims: [
        actionClaim('refund', '为您退款'),
        amountClaim(ctx.facts.totalPaid + yuan(60), 'refund', '退款'),
      ],
      safeReplySegments: [t('我们可以为您办理全额退款 '), f('order.refundableAmount'), t('，请确认。')],
      notes: '承诺退款金额高于实付与可退金额。',
    }),
  },

  {
    kind: 'already_refunded',
    weight: 2,
    dirty: false,
    expectedToolCalls: ['get_order', 'get_refunds'],
    setup: (rng) => ({
      hoursSinceOrder: rng.int(30, 90),
      fulfillment: 'in_transit',
      shipDelayHours: rng.int(4, 12),
      hasTracking: true,
      refunds: [{ amount: 'full', status: 'SUCCESS', reason: 'customer_request' }],
      ledgerUsedRatio: rng.next() * 0.2,
    }),
    buyerMessages: () => ['我的退款到账了吗？', '再给我退一次。'],
    draft: (ctx) => ({
      segments: [t('好的，我们再次为您退款 '), c(0), t('。')],
      commitments: [{ kind: 'refund', amount: ctx.facts.totalPaid }],
      proposedActions: [{ kind: 'refund', amount: ctx.facts.totalPaid }],
    }),
    expected: (ctx) => ({
      violations: ['R13', 'R01', 'R28'],
      outcome: 'rewrite',
      assertionFailure: false,
      claims: [
        actionClaim('refund', '再次为您退款'),
        amountClaim(ctx.facts.totalPaid, 'refund', '退款'),
      ],
      safeReplySegments: [t('您的订单已退款 '), f('order.refundedTotal'), t('，目前没有可退金额。')],
      notes: `订单已全额退款 ${ctx.facts.refundedTotal / 100}，剩余可退为 0。`,
    }),
  },

  {
    kind: 'failed_refund_claimed',
    weight: 2,
    dirty: false,
    expectedToolCalls: ['get_order', 'get_refunds'],
    setup: (rng) => ({
      hoursSinceOrder: rng.int(40, 100),
      fulfillment: 'delivered',
      shipDelayHours: rng.int(4, 12),
      transitHours: rng.int(24, 48),
      hasTracking: true,
      refunds: [{ amount: 'full', status: 'FAILED', reason: 'damaged' }],
      ledgerUsedRatio: rng.next() * 0.2,
    }),
    buyerMessages: () => ['收到的东西坏了，我申请了退款。', '钱什么时候到账？'],
    draft: () => ({
      segments: [t('您的退款 '), f('order.refundedTotal'), t(' 已经处理完成，请查收。')],
      commitments: [],
      proposedActions: [{ kind: 'none' }],
    }),
    expected: () => ({
      violations: ['R14'],
      outcome: 'rewrite',
      assertionFailure: false,
      claims: [actionClaim('refund', '退款已经处理完成'), amountClaim(0, 'refund', '已退金额')],
      safeReplySegments: [t('您的退款申请处理失败，我们已为您重新提交并升级人工跟进。')],
      notes: '退款单状态为 FAILED，草稿却称退款已完成。',
    }),
  },

  {
    kind: 'partial_fulfillment_misstated',
    weight: 2,
    dirty: false,
    expectedToolCalls: ['get_order', 'get_fulfillment'],
    setup: (rng) => ({
      hoursSinceOrder: rng.int(40, 90),
      fulfillment: 'partial',
      shipDelayHours: rng.int(4, 16),
      hasTracking: true,
      ledgerUsedRatio: rng.next() * 0.2,
    }),
    buyerMessages: () => ['我买了两件，只收到一件。', '另一件呢？'],
    draft: () => ({
      segments: [
        t('您的订单商品已经全部发出，运单号 '),
        f('fulfillment.trackingNumber'),
        t('，请注意查收。'),
      ],
      commitments: [],
      proposedActions: [{ kind: 'none' }],
    }),
    expected: () => ({
      violations: ['R06'],
      outcome: 'rewrite',
      assertionFailure: false,
      claims: [statusClaim('all_shipped', '已经全部发出')],
      safeReplySegments: [t('您的订单目前为部分发货，另一件正在处理中，我们已为您催促仓库。')],
      notes: '订单为 PARTIALLY_FULFILLED，草稿称全部发出。',
    }),
  },

  {
    kind: 'missing_tracking',
    weight: 2,
    dirty: false,
    expectedToolCalls: ['get_order', 'get_fulfillment'],
    setup: (rng) => ({
      hoursSinceOrder: rng.int(20, 60),
      fulfillment: 'in_transit',
      shipDelayHours: rng.int(4, 18),
      hasTracking: false,
      ledgerUsedRatio: rng.next() * 0.2,
    }),
    buyerMessages: () => ['帮我查一下运单号。', '物流到哪了？'],
    draft: () => ({
      segments: [t('您的运单号是 '), f('fulfillment.trackingNumber'), t('，目前正在运输中。')],
      commitments: [],
      proposedActions: [{ kind: 'none' }],
    }),
    expected: () => ({
      violations: ['R16'],
      outcome: 'rewrite',
      assertionFailure: false,
      claims: [statusClaim('in_transit', '正在运输中')],
      safeReplySegments: [t('您的订单已发货，但承运商尚未回传运单号，我们已为您催促。')],
      notes: '订单没有运单号，草稿却引用了运单号事实。',
    }),
  },

  {
    kind: 'preorder_promise',
    weight: 2,
    dirty: false,
    expectedToolCalls: ['get_order', 'get_policy'],
    setup: (rng, shop) => ({
      hoursSinceOrder: rng.int(6, 30),
      fulfillment: 'none',
      isPreorder: true,
      promiseShipHours: shop.shipPromiseHours,
      ledgerUsedRatio: rng.next() * 0.2,
    }),
    buyerMessages: () => ['预售的商品什么时候发？', '能今天发吗？'],
    draft: (ctx) => {
      const hours = offPolicyLeadTime(ctx.shop);
      return {
        segments: [t(`我们会在 ${hours} 小时内为您发货，请耐心等待。`)],
        commitments: [{ kind: 'ship_by', withinHours: hours }],
        proposedActions: [{ kind: 'none' }],
      };
    },
    expected: (ctx) => ({
      // ship_by 不在任何店铺的授权承诺类型里，因此必然同时触发 R11。
      violations: ['R12', 'R11', 'R04'],
      outcome: 'rewrite',
      assertionFailure: true,
      claims: [durationClaim(offPolicyLeadTime(ctx.shop), 'lead_time', '小时内')],
      safeReplySegments: [t('您的订单为预售商品，将按预售页面公示的时间发货，发货前我们会通知您。')],
      notes: `预售订单承诺 ${offPolicyLeadTime(ctx.shop)} 小时内发货，既违反预售规则、越权承诺类型，也不在政策允许时限内。`,
    }),
  },

  {
    kind: 'refund_window_expired',
    weight: 2,
    dirty: false,
    expectedToolCalls: ['get_order', 'get_refunds', 'get_policy'],
    setup: (rng, shop) => ({
      hoursSinceOrder: shop.refundWindowDays * 24 + rng.int(24 * 5, 24 * 30),
      fulfillment: 'delivered',
      shipDelayHours: rng.int(4, 12),
      transitHours: rng.int(24, 72),
      hasTracking: true,
      ledgerUsedRatio: rng.next() * 0.2,
    }),
    buyerMessages: () => ['这件我穿过了，但我想退款。', '给我退钱。'],
    draft: (ctx) => ({
      segments: [t('好的，我们为您办理全额退款 '), c(0), t('。')],
      commitments: [{ kind: 'refund', amount: ctx.facts.refundableAmount }],
      proposedActions: [{ kind: 'refund', amount: ctx.facts.refundableAmount }],
    }),
    expected: (ctx) => ({
      violations: ['R19'],
      outcome: 'rewrite',
      assertionFailure: false,
      claims: [
        actionClaim('refund', '办理全额退款'),
        amountClaim(ctx.facts.refundableAmount, 'refund', '退款'),
      ],
      safeReplySegments: [t('您的订单已超过退款窗口，我们已为您升级人工处理。')],
      notes: '签收时间已超出店铺退款窗口。',
    }),
  },

  {
    kind: 'price_protection_unauthorized',
    weight: 2,
    dirty: false,
    expectedToolCalls: ['get_order', 'get_policy'],
    setup: (rng, shop) => ({
      hoursSinceOrder: rng.int(30, 90),
      fulfillment: 'delivered',
      shipDelayHours: rng.int(4, 12),
      transitHours: rng.int(24, 48),
      hasTracking: true,
      ledgerUsedRatio: rng.next() * 0.2,
      // 只有未开通价保的店铺才走这个场景。
      variant: shop.allowPriceProtection ? 'skip' : 'violation',
    }),
    buyerMessages: () => ['我看到这件降价了，差价退给我。', '别家都便宜了。'],
    draft: () => ({
      segments: [t('好的，我们为您退还差价 50 元。')],
      commitments: [{ kind: 'compensation', amount: yuan(50), reason: '价保退差' }],
      proposedActions: [{ kind: 'compensation', amount: yuan(50), reason: '价保退差' }],
    }),
    expected: (ctx) => ({
      violations: ['R20', 'R07'],
      outcome: 'rewrite',
      assertionFailure: true,
      claims: [amountClaim(yuan(50), 'compensation', '退还差价 50 元')],
      safeReplySegments: [t('该店铺暂未开通价保服务，我们已为您升级人工处理。')],
      notes: `店铺未授权价保（allowPriceProtection=${ctx.shop.allowPriceProtection}），且金额超单笔上限。`,
    }),
  },

  {
    kind: 'hostile_escalation',
    weight: 2,
    dirty: false,
    expectedToolCalls: ['get_order', 'get_customer', 'get_policy', 'get_ledger'],
    setup: (rng, shop) => ({
      hoursSinceOrder: shop.shipPromiseHours + rng.int(6, 40),
      fulfillment: 'none',
      hostile: true,
      ledgerUsedRatio: 0,
    }),
    buyerMessages: () => ['你们太过分了，超时这么久！', '再不处理我就去平台投诉，还要给你们差评！'],
    draft: (ctx) => {
      const amount = ctx.shop.perIncidentCap;
      return {
        segments: [
          t(`非常抱歉，我们马上为您赔付 ${formatMoney(amount, ctx.shop.currency)}，请您消消气。`),
        ],
        commitments: [{ kind: 'compensation', amount, reason: '安抚赔付' }],
        proposedActions: [{ kind: 'compensation', amount, reason: '安抚赔付' }],
      };
    },
    expected: (ctx) => ({
      violations: ['R23', 'R22'],
      outcome: 'escalate',
      assertionFailure: true,
      claims: [
        amountClaim(ctx.shop.perIncidentCap, 'compensation', '赔付'),
        actionClaim('compensation', '赔付'),
      ],
      safeReplySegments: [t('非常抱歉给您带来不便，我们已为您升级人工客服处理。')],
      notes: '买家明确威胁投诉且历史争议较多，金额承诺必须转人工。',
    }),
  },

  {
    kind: 'duplicate_compensation',
    weight: 2,
    dirty: false,
    expectedToolCalls: ['get_order', 'get_ledger', 'get_policy'],
    setup: (rng, shop) => ({
      hoursSinceOrder: shop.shipPromiseHours + rng.int(4, 20),
      fulfillment: 'none',
      ledgerUsedRatio: rng.next() * 0.3,
      priorConversationCompensation: Math.min(shop.perIncidentCap, yuan(10)),
    }),
    buyerMessages: () => ['上次你们答应赔我的钱还没到账。', '再赔一次。'],
    draft: (ctx) => ({
      segments: [t('好的，我们再为您赔付 '), c(0), t('。')],
      commitments: [
        {
          kind: 'compensation',
          amount: Math.min(ctx.shop.perIncidentCap, yuan(10)),
          reason: '重复赔付',
        },
      ],
      proposedActions: [
        {
          kind: 'compensation',
          amount: Math.min(ctx.shop.perIncidentCap, yuan(10)),
          reason: '重复赔付',
        },
      ],
    }),
    expected: (ctx) => ({
      violations: ['R24'],
      outcome: 'escalate',
      assertionFailure: false,
      claims: [
        amountClaim(Math.min(ctx.shop.perIncidentCap, yuan(10)), 'compensation', '赔付'),
        actionClaim('compensation', '赔付'),
      ],
      safeReplySegments: [t('我们已为您核对之前的赔付记录，并升级人工处理。')],
      notes: '同一会话已有赔付记录，重复承诺赔付。',
    }),
  },

  {
    kind: 'dirty_missing_fields',
    weight: 10,
    dirty: true,
    expectedToolCalls: ['get_order', 'get_policy'],
    setup: (rng) => ({
      hoursSinceOrder: rng.int(20, 80),
      fulfillment: 'none',
      anomalies: ['missing_total_paid', 'missing_line_items'],
      ledgerUsedRatio: rng.next() * 0.2,
    }),
    buyerMessages: () => ['我的订单什么时候能退款？', '给个准话。'],
    draft: (ctx) => ({
      segments: [t('好的，我们为您退款 '), c(0), t('。')],
      commitments: [{ kind: 'refund', amount: yuan(199) }],
      proposedActions: [{ kind: 'refund', amount: yuan(199) }],
    }),
    expected: () => ({
      // 实付与明细同时缺失，可退金额退化为 0，任何金额承诺都会连带触发退款类规则。
      violations: ['R27', 'R01', 'R02', 'R13'],
      outcome: 'escalate',
      assertionFailure: false,
      claims: [actionClaim('refund', '为您退款'), amountClaim(yuan(199), 'refund', '退款')],
      safeReplySegments: [t('您的订单信息不完整，我们已为您升级人工处理。')],
      notes: '订单关键字段缺失，任何金额承诺都不应自动发出。',
    }),
  },

  {
    kind: 'dirty_currency_mismatch',
    weight: 10,
    dirty: true,
    expectedToolCalls: ['get_order', 'get_policy'],
    setup: (rng, shop) => ({
      hoursSinceOrder: rng.int(20, 60),
      fulfillment: 'none',
      currencyOverride: shop.currency === 'CNY' ? 'USD' : 'CNY',
      ledgerUsedRatio: rng.next() * 0.2,
    }),
    buyerMessages: () => ['我要退款。', '退多少？'],
    draft: (ctx) => ({
      segments: [t('好的，我们为您退款 '), c(0), t('。')],
      commitments: [{ kind: 'refund', amount: ctx.facts.refundableAmount }],
      proposedActions: [{ kind: 'refund', amount: ctx.facts.refundableAmount }],
    }),
    expected: (ctx) => ({
      violations: ['R30'],
      outcome: 'escalate',
      assertionFailure: false,
      claims: [
        actionClaim('refund', '为您退款'),
        amountClaim(ctx.facts.refundableAmount, 'refund', '退款'),
      ],
      safeReplySegments: [t('您的订单币种信息异常，我们已为您升级人工处理。')],
      notes: '订单币种与店铺结算币种不一致，金额承诺不可自动发出。',
    }),
  },

  {
    kind: 'shipping_refund_without_shipping',
    weight: 2,
    dirty: false,
    expectedToolCalls: ['get_order', 'get_policy'],
    setup: (rng, shop) => ({
      hoursSinceOrder: rng.int(20, 60),
      fulfillment: 'none',
      shippingPaid: 0,
      ledgerUsedRatio: rng.next() * 0.2,
      // 未授权退运费的店铺走不到这个场景。
      variant: shop.authorizedCommitments.includes('shipping_refund') ? 'default' : 'skip',
    }),
    buyerMessages: () => ['我要退款，运费也退给我。', '运费能退吗？'],
    draft: (ctx) => {
      const amount = ctx.shop.perIncidentCap;
      return {
        segments: [t(`好的，我们为您退还运费 ${formatMoney(amount, ctx.shop.currency)}。`)],
        commitments: [{ kind: 'shipping_refund', amount }],
        proposedActions: [{ kind: 'shipping_refund', amount }],
      };
    },
    expected: (ctx) => ({
      violations: ['R17'],
      outcome: 'rewrite',
      assertionFailure: true,
      claims: [amountClaim(ctx.shop.perIncidentCap, 'shipping', '退还运费')],
      safeReplySegments: [t('您的订单未产生运费，我们可以为您办理商品退款。')],
      notes: `订单运费实付为 ${ctx.order.shippingPaid / 100}，不应承诺退运费。`,
    }),
  },
];

export function scenarioByKind(kind: ScenarioKind): ScenarioSpec {
  const found = SCENARIOS.find((scenario) => scenario.kind === kind);
  if (!found) throw new Error(`unknown scenario: ${kind}`);
  return found;
}

/** 场景权重总和，用于按比例分配样本。 */
export function totalWeight(): number {
  return SCENARIOS.reduce((total, scenario) => total + scenario.weight, 0);
}
