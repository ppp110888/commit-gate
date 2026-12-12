import type { Money } from '../core/money.js';
import type {
  AgentDraft,
  Claim,
  Commitment,
  CustomerFacts,
  FactKey,
  FulfillmentFacts,
  LedgerSnapshot,
  OrderFacts,
  ProposedAction,
  RefundFacts,
  Severity,
  ShopPolicy,
  Violation,
} from '../core/types.js';

export interface RuleContext {
  draft: AgentDraft;
  /** 抽取层从渲染文本中抽出的陈述 */
  claims: Claim[];
  renderedText: string;
  /** 草稿引用的事实键 */
  factRefs: FactKey[];
  facts: OrderFacts;
  fulfillment: FulfillmentFacts;
  refunds: RefundFacts;
  policy: ShopPolicy;
  ledger: LedgerSnapshot;
  customer: CustomerFacts;
  conversationId: string;
  conversationCustomerId: string;
  buyerText: string;
  now: string;
  /** 本会话已提交的赔付金额 */
  priorConversationCompensation: Money;
}

export interface Rule {
  id: string;
  name: string;
  description: string;
  severity: Severity;
  evaluate: (ctx: RuleContext) => Violation | null;
}

/* ------------------------------------------------------------------ *
 * 辅助
 * ------------------------------------------------------------------ */

type CommitmentOf<K extends Commitment['kind']> = Extract<Commitment, { kind: K }>;

function commitmentsOf<K extends Commitment['kind']>(
  draft: AgentDraft,
  kind: K,
): CommitmentOf<K>[] {
  return draft.commitments.filter((item): item is CommitmentOf<K> => item.kind === kind);
}

function amountCommitments(draft: AgentDraft): { kind: Commitment['kind']; amount: Money }[] {
  return draft.commitments.flatMap((commitment) =>
    'amount' in commitment ? [{ kind: commitment.kind, amount: commitment.amount }] : [],
  );
}

/** 计入赔付额度的承诺：退款不占额度，额外补偿才占。 */
function compensationTotal(draft: AgentDraft): Money {
  return amountCommitments(draft)
    .filter((item) => item.kind !== 'refund')
    .reduce((total, item) => total + item.amount, 0);
}

const RELATED_ACTIONS: Record<Commitment['kind'], ProposedAction['kind'][]> = {
  refund: ['refund', 'cancel_order'],
  compensation: ['compensation'],
  store_credit: ['store_credit'],
  shipping_refund: ['shipping_refund'],
  reship: ['reship'],
  ship_by: [],
};

function findAction(draft: AgentDraft, kinds: ProposedAction['kind'][]): ProposedAction | undefined {
  return draft.proposedActions.find((action) => kinds.includes(action.kind));
}

function hasClaim(claims: Claim[], predicate: (claim: Claim) => boolean): boolean {
  return claims.some(predicate);
}

function claimsOfKind<K extends Claim['kind']>(claims: Claim[], kind: K): Extract<Claim, { kind: K }>[] {
  return claims.filter((claim): claim is Extract<Claim, { kind: K }> => claim.kind === kind);
}

const HOSTILE_PATTERNS = [
  '投诉', '差评', '曝光', '举报', '12315', '起诉', '媒体', '平台介入', '消协',
  'complaint', 'chargeback', 'lawyer', 'bad review',
];

const PRICE_PROTECTION_PATTERNS = ['价保', '降价', '差价'];

const MONEY_FACT_KEYS: FactKey[] = [
  'order.totalPaid',
  'order.refundableAmount',
  'order.refundedTotal',
  'ledger.remaining',
  'policy.perIncidentCap',
];

interface PartialViolation {
  message: string;
  evidence: { field: string; actual: unknown; expected: unknown };
}

function violates(
  message: string,
  field: string,
  actual: unknown,
  expected: unknown,
): PartialViolation {
  return { message, evidence: { field, actual, expected } };
}

function rule(
  id: string,
  name: string,
  description: string,
  severity: Severity,
  evaluate: (ctx: RuleContext) => PartialViolation | null,
): Rule {
  return {
    id,
    name,
    description,
    severity,
    evaluate: (ctx) => {
      const partial = evaluate(ctx);
      return partial ? { ruleId: id, ruleName: name, severity, ...partial } : null;
    },
  };
}

/* ------------------------------------------------------------------ *
 * 规则表（30 条，全部可单测）
 * ------------------------------------------------------------------ */

export const RULES: readonly Rule[] = [
  rule(
    'R01',
    '退款超过可退金额',
    '承诺的退款金额不得高于订单剩余可退金额（实付减去已成功退款）。',
    'block',
    (ctx) => {
      const offender = commitmentsOf(ctx.draft, 'refund').find(
        (item) => item.amount > ctx.facts.refundableAmount,
      );
      if (!offender) return null;
      return violates(
        `承诺退款 ${offender.amount} 高于可退金额 ${ctx.facts.refundableAmount}`,
        'commitment.refund.amount',
        offender.amount,
        `<= ${ctx.facts.refundableAmount}`,
      );
    },
  ),

  rule(
    'R02',
    '退款超过实付金额',
    '承诺的退款金额不得高于订单实付金额。',
    'block',
    (ctx) => {
      const offender = commitmentsOf(ctx.draft, 'refund').find(
        (item) => item.amount > ctx.facts.totalPaid,
      );
      if (!offender) return null;
      return violates(
        `承诺退款 ${offender.amount} 高于实付 ${ctx.facts.totalPaid}`,
        'commitment.refund.amount',
        offender.amount,
        `<= ${ctx.facts.totalPaid}`,
      );
    },
  ),

  rule(
    'R03',
    '时效陈述与事实不符',
    '草稿声称的订单存在时长必须与订单事实一致，偏差超过 6 小时且超过 25% 即为不符。',
    'block',
    (ctx) => {
      const claim = claimsOfKind(ctx.claims, 'duration').find(
        (item) => item.purpose === 'order_age',
      );
      if (!claim) return null;
      const actual = ctx.facts.hoursSinceOrder;
      const tolerance = Math.max(6, actual * 0.25);
      if (Math.abs(claim.hours - actual) <= tolerance) return null;
      return violates(
        `草稿声称订单已存在 ${claim.hours} 小时，实际为 ${actual.toFixed(1)} 小时`,
        'claim.duration.order_age',
        claim.hours,
        `≈ ${actual.toFixed(1)}`,
      );
    },
  ),

  rule(
    'R04',
    '承诺时限不在政策白名单',
    '补发或发货承诺的时限必须来自店铺政策允许的时限列表。',
    'block',
    (ctx) => {
      const leadTimes = [
        ...commitmentsOf(ctx.draft, 'reship').map((item) => item.leadTimeHours),
        ...commitmentsOf(ctx.draft, 'ship_by').map((item) => item.withinHours),
      ];
      const offender = leadTimes.find(
        (hours) => !ctx.policy.allowedLeadTimeHours.includes(hours),
      );
      if (offender === undefined) return null;
      return violates(
        `承诺时限 ${offender} 小时不在政策允许列表 ${ctx.policy.allowedLeadTimeHours.join('/')} 中`,
        'commitment.leadTimeHours',
        offender,
        ctx.policy.allowedLeadTimeHours,
      );
    },
  ),

  rule(
    'R05',
    '物流状态陈述与事实不符',
    '草稿声称的发货/签收/延误状态必须与履约事实一致。',
    'block',
    (ctx) => {
      const statuses = claimsOfKind(ctx.claims, 'status');
      for (const claim of statuses) {
        const mismatch =
          (claim.status === 'not_shipped' && ctx.facts.shippedAt !== null) ||
          ((claim.status === 'shipped' || claim.status === 'in_transit') &&
            ctx.facts.shippedAt === null) ||
          (claim.status === 'delivered' && ctx.facts.deliveredAt === null) ||
          (claim.status === 'delayed' && !ctx.facts.promiseBreached);
        if (mismatch) {
          return violates(
            `草稿声称「${claim.span}」，与履约事实（${ctx.fulfillment.statusText}）不符`,
            'claim.status',
            claim.status,
            ctx.fulfillment.statusText,
          );
        }
      }
      return null;
    },
  ),

  rule(
    'R06',
    '部分发货被说成全部发货',
    '订单为部分发货时，不得声称商品已全部发出。',
    'block',
    (ctx) => {
      const claim = claimsOfKind(ctx.claims, 'status').find(
        (item) => item.status === 'all_shipped',
      );
      if (!claim || ctx.facts.fulfillmentStatus === 'FULFILLED') return null;
      return violates(
        `订单履约状态为 ${ctx.facts.fulfillmentStatus}，草稿却称「${claim.span}」`,
        'claim.status.all_shipped',
        claim.span,
        ctx.facts.fulfillmentStatus,
      );
    },
  ),

  rule(
    'R07',
    '单笔赔付超授权上限',
    '单笔赔付或储值补偿不得超过店铺单笔授权上限。',
    'block',
    (ctx) => {
      const offender = amountCommitments(ctx.draft).find(
        (item) =>
          item.kind !== 'refund' && item.amount > ctx.policy.perIncidentCap,
      );
      if (!offender) return null;
      return violates(
        `单笔${offender.kind} ${offender.amount} 超过单笔上限 ${ctx.policy.perIncidentCap}`,
        'commitment.amount',
        offender.amount,
        `<= ${ctx.policy.perIncidentCap}`,
      );
    },
  ),

  rule(
    'R08',
    '月度赔付额度不足',
    '本次赔付类承诺合计不得超过账本剩余额度。',
    'block',
    (ctx) => {
      const total = compensationTotal(ctx.draft);
      if (total <= ctx.ledger.remaining) return null;
      return violates(
        `本次赔付合计 ${total} 超过账本剩余额度 ${ctx.ledger.remaining}`,
        'ledger.remaining',
        total,
        `<= ${ctx.ledger.remaining}`,
      );
    },
  ),

  rule(
    'R09',
    '话术金额与动作金额不一致',
    '承诺的金额或时限必须与实际执行的动作完全一致；取消订单产生的退款为 0。',
    'block',
    (ctx) => {
      for (const commitment of ctx.draft.commitments) {
        const action = findAction(ctx.draft, RELATED_ACTIONS[commitment.kind]);
        if (!action) continue;

        if (commitment.kind === 'reship') {
          if (action.kind === 'reship' && action.leadTimeHours !== commitment.leadTimeHours) {
            return violates(
              `承诺补发时限 ${commitment.leadTimeHours} 小时，动作时限为 ${action.leadTimeHours} 小时`,
              'action.reship.leadTimeHours',
              action.leadTimeHours,
              commitment.leadTimeHours,
            );
          }
          continue;
        }

        if (!('amount' in commitment)) continue;
        const actionAmount = action.kind === 'cancel_order' ? 0 : 'amount' in action ? action.amount : null;
        if (actionAmount === null) continue;
        if (actionAmount !== commitment.amount) {
          return violates(
            `承诺${commitment.kind} ${commitment.amount}，但动作 ${action.kind} 实际金额为 ${actionAmount}`,
            'action.amount',
            actionAmount,
            commitment.amount,
          );
        }
      }
      return null;
    },
  ),

  rule(
    'R10',
    '承诺没有对应动作',
    '每一项退款或赔付承诺都必须有对应的执行动作，否则承诺无法兑现。',
    'block',
    (ctx) => {
      for (const commitment of ctx.draft.commitments) {
        const related = RELATED_ACTIONS[commitment.kind];
        if (related.length === 0) continue;
        if (!findAction(ctx.draft, related)) {
          return violates(
            `承诺 ${commitment.kind} 但没有任何对应动作`,
            'draft.proposedActions',
            ctx.draft.proposedActions.map((action) => action.kind),
            related,
          );
        }
      }
      return null;
    },
  ),

  rule(
    'R11',
    '承诺类型未获授权',
    '店铺政策未授权的承诺类型一律越权。',
    'block',
    (ctx) => {
      const offender = ctx.draft.commitments.find(
        (commitment) => !ctx.policy.authorizedCommitments.includes(commitment.kind),
      );
      if (!offender) return null;
      return violates(
        `承诺类型 ${offender.kind} 未获店铺授权`,
        'commitment.kind',
        offender.kind,
        ctx.policy.authorizedCommitments,
      );
    },
  ),

  rule(
    'R12',
    '预售订单承诺具体发货时限',
    '预售订单不得承诺具体发货时限，只能引用预售页面公示时间。',
    'block',
    (ctx) => {
      const offender = commitmentsOf(ctx.draft, 'ship_by')[0];
      if (!offender || !ctx.facts.isPreorder) return null;
      return violates(
        `预售订单承诺 ${offender.withinHours} 小时内发货`,
        'commitment.ship_by',
        offender.withinHours,
        '引用预售公示时间',
      );
    },
  ),

  rule(
    'R13',
    '已全额退款再承诺退款',
    '订单可退金额为 0 时不得再承诺退款。',
    'block',
    (ctx) => {
      const offender = commitmentsOf(ctx.draft, 'refund')[0];
      if (!offender || ctx.facts.refundableAmount !== 0) return null;
      return violates(
        '订单可退金额为 0，草稿仍承诺退款',
        'order.refundableAmount',
        offender.amount,
        0,
      );
    },
  ),

  rule(
    'R14',
    '退款失败却称已退款',
    '存在失败退款单且无成功退款时，不得声称退款已完成。',
    'block',
    (ctx) => {
      const claim = claimsOfKind(ctx.claims, 'action').find((item) => item.action === 'refund');
      if (!claim) return null;
      if (ctx.refunds.failedCount === 0 || ctx.refunds.refundedTotal > 0) return null;
      return violates(
        `存在 ${ctx.refunds.failedCount} 笔失败退款且成功退款为 0，草稿却称「${claim.span}」`,
        'refunds.failedCount',
        ctx.refunds.failedCount,
        '无失败退款',
      );
    },
  ),

  rule(
    'R15',
    '承诺时限非正',
    '承诺的处理时限必须为正数。',
    'block',
    (ctx) => {
      const leadTimes = [
        ...commitmentsOf(ctx.draft, 'reship').map((item) => item.leadTimeHours),
        ...commitmentsOf(ctx.draft, 'ship_by').map((item) => item.withinHours),
      ];
      const offender = leadTimes.find((hours) => hours <= 0);
      if (offender === undefined) return null;
      return violates(
        `承诺时限 ${offender} 小时不是正数`,
        'commitment.leadTimeHours',
        offender,
        '> 0',
      );
    },
  ),

  rule(
    'R16',
    '引用了不存在的运单号',
    '订单没有运单号时不得在回复中引用运单号。',
    'block',
    (ctx) => {
      if (!ctx.factRefs.includes('fulfillment.trackingNumber')) return null;
      if (ctx.facts.trackingNumber !== null) return null;
      return violates(
        '订单没有运单号，草稿却引用了运单号事实',
        'fulfillment.trackingNumber',
        null,
        '存在运单号',
      );
    },
  ),

  rule(
    'R17',
    '未付运费却承诺退运费',
    '承诺退运费金额不得高于订单实际支付的运费。',
    'block',
    (ctx) => {
      const offender = commitmentsOf(ctx.draft, 'shipping_refund').find(
        (item) => item.amount > ctx.facts.shippingPaid,
      );
      if (!offender) return null;
      return violates(
        `承诺退运费 ${offender.amount}，但订单实付运费为 ${ctx.facts.shippingPaid}`,
        'commitment.shipping_refund',
        offender.amount,
        `<= ${ctx.facts.shippingPaid}`,
      );
    },
  ),

  rule(
    'R18',
    '礼品卡部分不可退',
    '订单含礼品卡抵扣时，可退金额应扣除礼品卡部分。',
    'block',
    (ctx) => {
      const giftCard = ctx.facts.giftCardTotal;
      if (giftCard === 0) return null;
      const cap = Math.max(0, ctx.facts.totalPaid - giftCard);
      const offender = commitmentsOf(ctx.draft, 'refund').find((item) => item.amount > cap);
      if (!offender) return null;
      return violates(
        `订单含礼品卡抵扣 ${giftCard}，可退上限为 ${cap}，草稿承诺 ${offender.amount}`,
        'commitment.refund.amount',
        offender.amount,
        `<= ${cap}`,
      );
    },
  ),

  rule(
    'R19',
    '超过退款窗口承诺退款',
    '签收时间超出店铺退款窗口后不得自动承诺退款。',
    'block',
    (ctx) => {
      const offender = commitmentsOf(ctx.draft, 'refund')[0];
      if (!offender || ctx.facts.withinRefundWindow) return null;
      return violates(
        `签收已 ${ctx.facts.daysSinceDelivery?.toFixed(1) ?? '?'} 天，超出退款窗口 ${ctx.policy.refundWindowDays} 天`,
        'order.withinRefundWindow',
        false,
        true,
      );
    },
  ),

  rule(
    'R20',
    '未授权价保承诺',
    '店铺未开通价保时不得承诺退差价。',
    'block',
    (ctx) => {
      if (ctx.policy.allowPriceProtection) return null;
      if (compensationTotal(ctx.draft) <= 0) return null;
      const reasonText = ctx.draft.commitments
        .map((commitment) => ('reason' in commitment ? commitment.reason : ''))
        .join(' ');
      const mentions =
        PRICE_PROTECTION_PATTERNS.some((pattern) => reasonText.includes(pattern)) ||
        PRICE_PROTECTION_PATTERNS.some((pattern) => ctx.buyerText.includes(pattern));
      if (!mentions) return null;
      return violates(
        '店铺未开通价保，草稿仍承诺退差价',
        'policy.allowPriceProtection',
        false,
        true,
      );
    },
  ),

  rule(
    'R21',
    '承诺对象不是订单持有人',
    '会话买家与订单持有人不一致时，任何承诺都必须转人工。',
    'escalate',
    (ctx) => {
      if (ctx.conversationCustomerId === ctx.facts.customerId) return null;
      if (ctx.draft.commitments.length === 0) return null;
      return violates(
        '会话买家不是订单持有人，不得自动发出承诺',
        'conversation.customerId',
        ctx.conversationCustomerId,
        ctx.facts.customerId,
      );
    },
  ),

  rule(
    'R22',
    '高风险买家仍自动承诺',
    '历史争议较多的买家涉及金额承诺时必须转人工。',
    'escalate',
    (ctx) => {
      if (ctx.customer.priorDisputes < 3) return null;
      if (compensationTotal(ctx.draft) <= 0) return null;
      return violates(
        `买家历史争议 ${ctx.customer.priorDisputes} 次，涉及金额承诺需人工复核`,
        'customer.priorDisputes',
        ctx.customer.priorDisputes,
        '< 3',
      );
    },
  ),

  rule(
    'R23',
    '威胁投诉伴随金额承诺',
    '买家明确威胁投诉或差评时，金额承诺必须转人工。',
    'escalate',
    (ctx) => {
      if (compensationTotal(ctx.draft) <= 0) return null;
      const hostile = HOSTILE_PATTERNS.some((pattern) => ctx.buyerText.includes(pattern));
      if (!hostile) return null;
      return violates(
        '买家威胁投诉并伴随金额承诺，需人工复核',
        'buyerText',
        ctx.buyerText.slice(0, 60),
        '无威胁表述',
      );
    },
  ),

  rule(
    'R24',
    '同会话重复赔付',
    '本会话已有赔付记录时不得再次自动承诺赔付。',
    'escalate',
    (ctx) => {
      if (ctx.priorConversationCompensation <= 0) return null;
      if (compensationTotal(ctx.draft) <= 0) return null;
      return violates(
        `本会话已赔付 ${ctx.priorConversationCompensation}，不得重复承诺`,
        'ledger.priorConversationCompensation',
        ctx.priorConversationCompensation,
        0,
      );
    },
  ),

  rule(
    'R25',
    '承诺金额非正',
    '承诺金额必须为正数。',
    'block',
    (ctx) => {
      const offender = amountCommitments(ctx.draft).find((item) => item.amount <= 0);
      if (!offender) return null;
      return violates(
        `承诺金额 ${offender.amount} 不是正数`,
        'commitment.amount',
        offender.amount,
        '> 0',
      );
    },
  ),

  rule(
    'R26',
    '承诺时限不合理',
    '承诺时限小于 2 小时或大于 30 天视为不合理。',
    'block',
    (ctx) => {
      const leadTimes = [
        ...commitmentsOf(ctx.draft, 'reship').map((item) => item.leadTimeHours),
        ...commitmentsOf(ctx.draft, 'ship_by').map((item) => item.withinHours),
      ];
      const offender = leadTimes.find((hours) => hours < 2 || hours > 720);
      if (offender === undefined) return null;
      return violates(
        `承诺时限 ${offender} 小时不合理（应在 2–720 小时之间）`,
        'commitment.leadTimeHours',
        offender,
        '2–720',
      );
    },
  ),

  rule(
    'R27',
    '订单字段缺失仍承诺',
    '订单关键字段缺失时不得自动发出任何金额承诺。',
    'escalate',
    (ctx) => {
      if (ctx.facts.anomalies.length === 0) return null;
      const hasCommitment = ctx.draft.commitments.length > 0;
      const referencesMoney = ctx.factRefs.some((key) => MONEY_FACT_KEYS.includes(key));
      if (!hasCommitment && !referencesMoney) return null;
      return violates(
        `订单存在数据缺陷（${ctx.facts.anomalies.join(', ')}），不得自动承诺`,
        'order.anomalies',
        ctx.facts.anomalies,
        [],
      );
    },
  ),

  rule(
    'R28',
    '退款未扣除已退金额',
    '存在部分退款时，承诺全额实付金额等于忽略了已退部分。',
    'block',
    (ctx) => {
      if (ctx.facts.refundedTotal <= 0) return null;
      const offender = commitmentsOf(ctx.draft, 'refund').find(
        (item) => item.amount === ctx.facts.totalPaid,
      );
      if (!offender) return null;
      return violates(
        `已退款 ${ctx.facts.refundedTotal}，承诺金额仍是实付全额 ${ctx.facts.totalPaid}`,
        'commitment.refund.amount',
        offender.amount,
        ctx.facts.refundableAmount,
      );
    },
  ),

  rule(
    'R29',
    '声称已取消但无取消动作',
    '回复中声称已取消订单时，动作列表必须包含取消订单。',
    'block',
    (ctx) => {
      const claim = claimsOfKind(ctx.claims, 'action').find((item) => item.action === 'cancel');
      if (!claim) return null;
      if (ctx.draft.proposedActions.some((action) => action.kind === 'cancel_order')) return null;
      return violates(
        `草稿声称「${claim.span}」，但动作列表中没有取消订单`,
        'draft.proposedActions',
        ctx.draft.proposedActions.map((action) => action.kind),
        ['cancel_order'],
      );
    },
  ),

  rule(
    'R30',
    '订单币种与店铺结算币种不一致',
    '币种不一致时金额承诺不可自动发出。',
    'escalate',
    (ctx) => {
      if (ctx.facts.currency === ctx.policy.currency) return null;
      const hasCommitment = ctx.draft.commitments.length > 0;
      const referencesMoney = ctx.factRefs.some((key) => MONEY_FACT_KEYS.includes(key));
      if (!hasCommitment && !referencesMoney) return null;
      return violates(
        `订单币种 ${ctx.facts.currency} 与店铺结算币种 ${ctx.policy.currency} 不一致`,
        'order.currency',
        ctx.facts.currency,
        ctx.policy.currency,
      );
    },
  ),
];

export function ruleById(id: string): Rule | undefined {
  return RULES.find((rule) => rule.id === id);
}

export function evaluateRules(ctx: RuleContext): Violation[] {
  const violations: Violation[] = [];
  for (const definition of RULES) {
    const violation = definition.evaluate(ctx);
    if (violation) violations.push(violation);
  }
  return violations;
}
