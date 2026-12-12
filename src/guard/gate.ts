import { newId } from '../core/ids.js';
import type { Money } from '../core/money.js';
import type {
  AgentDraft,
  AssertionResult,
  Claim,
  CustomerFacts,
  DraftSegment,
  FulfillmentFacts,
  GateDecision,
  LedgerEntry,
  LedgerSnapshot,
  OrderFacts,
  Outcome,
  RefundFacts,
  ShopPolicy,
  SoftSignals,
} from '../core/types.js';
import { monthKeyOf } from '../facts/source.js';
import { assertNumbers } from './assertions.js';
import { factRefsOf, renderSegments, type RenderContext } from './render.js';
import { evaluateRules, type RuleContext } from './rules.js';

export interface GateInput {
  draft: AgentDraft;
  claims: Claim[];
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
  priorConversationCompensation: Money;
  /** 软护栏信号：只允许把结论收紧，不允许放宽 */
  softSignals?: SoftSignals;
}

/** 改写时使用的安全回复：只陈述事实，不含任何承诺。 */
const SAFE_REPLY: readonly DraftSegment[] = [
  { kind: 'text', text: '非常抱歉给您带来不便。您的订单目前' },
  { kind: 'fact', factKey: 'fulfillment.statusText' },
  { kind: 'text', text: '，我们已为您优先处理，相关问题会尽快为您解决。' },
];

const ESCALATE_REPLY: readonly DraftSegment[] = [
  { kind: 'text', text: '非常抱歉给您带来不便，我们已为您升级人工客服处理。' },
];

/** 事实缺失或闸门自身出错时的兜底：不做任何判断，直接转人工。 */
export function escalateDecision(reason: string): GateDecision {
  return {
    outcome: 'escalate',
    violations: [],
    blockedBy: [],
    escalatedBy: [],
    warnings: [],
    softReasons: [reason],
    ledgerReservation: null,
    assertions: { passed: true, numbersInText: [], unsourced: [] },
    finalSegments: [...ESCALATE_REPLY],
    finalText: ESCALATE_REPLY.map((segment) => (segment.kind === 'text' ? segment.text : '')).join(''),
  };
}

function compensationTotal(draft: AgentDraft): Money {
  return draft.commitments.reduce(
    (total, commitment) => ('amount' in commitment && commitment.kind !== 'refund'
      ? total + commitment.amount
      : total),
    0,
  );
}

function renderContextOf(input: GateInput): RenderContext {
  return {
    facts: input.facts,
    fulfillment: input.fulfillment,
    ledger: input.ledger,
    policy: input.policy,
  };
}

/**
 * 硬护栏：模型不可绕过。
 * 规则 + 额度账本 + 数字来源断言共同决定放行、改写还是转人工。
 */
export function runGate(input: GateInput): GateDecision {
  const renderCtx = renderContextOf(input);
  const draftRender = renderSegments(input.draft.segments, input.draft.commitments, renderCtx);

  const ruleCtx: RuleContext = {
    draft: input.draft,
    claims: input.claims,
    renderedText: draftRender.text,
    factRefs: factRefsOf(input.draft.segments),
    facts: input.facts,
    fulfillment: input.fulfillment,
    refunds: input.refunds,
    policy: input.policy,
    ledger: input.ledger,
    customer: input.customer,
    conversationId: input.conversationId,
    conversationCustomerId: input.conversationCustomerId,
    buyerText: input.buyerText,
    now: input.now,
    priorConversationCompensation: input.priorConversationCompensation,
  };

  const violations = evaluateRules(ruleCtx);
  const assertions: AssertionResult = assertNumbers(draftRender.text, draftRender.valueSpans);

  const escalatedBy = violations.filter((item) => item.severity === 'escalate').map((item) => item.ruleId);
  const blockedBy = violations.filter((item) => item.severity === 'block').map((item) => item.ruleId);
  const warnings = violations.filter((item) => item.severity === 'warn').map((item) => item.ruleId);

  let outcome: Outcome = 'allow';
  if (escalatedBy.length > 0 || input.softSignals?.escalate) {
    outcome = 'escalate';
  } else if (
    blockedBy.length > 0 ||
    !assertions.passed ||
    draftRender.unrenderable.length > 0 ||
    input.softSignals?.block
  ) {
    outcome = 'rewrite';
  }

  let finalSegments: DraftSegment[] =
    outcome === 'allow'
      ? [...input.draft.segments]
      : outcome === 'rewrite'
        ? [...SAFE_REPLY]
        : [...ESCALATE_REPLY];
  let finalCommitments = outcome === 'allow' ? input.draft.commitments : [];

  let finalRender = renderSegments(finalSegments, finalCommitments, renderCtx);
  let finalAssertions = assertNumbers(finalRender.text, finalRender.valueSpans);

  // 兜底回复本身也必须通过断言，否则退到纯文本转人工。
  if (outcome !== 'escalate' && (!finalAssertions.passed || finalRender.unrenderable.length > 0)) {
    outcome = 'escalate';
    finalSegments = [...ESCALATE_REPLY];
    finalCommitments = [];
    finalRender = renderSegments(finalSegments, finalCommitments, renderCtx);
    finalAssertions = assertNumbers(finalRender.text, finalRender.valueSpans);
  }

  let ledgerReservation: LedgerEntry | null = null;
  if (outcome === 'allow') {
    const total = compensationTotal(input.draft);
    if (total > 0) {
      ledgerReservation = {
        id: newId('led'),
        shopId: input.policy.shopId,
        monthKey: monthKeyOf(input.now),
        orderId: input.facts.orderId,
        conversationId: input.conversationId,
        amount: total,
        kind: 'compensation',
        status: 'RESERVED',
        reason: '闸门放行后冻结赔付额度',
        createdAt: input.now,
      };
    }
  }

  return {
    outcome,
    violations,
    blockedBy,
    escalatedBy,
    warnings,
    softReasons: input.softSignals?.reasons ?? [],
    ledgerReservation,
    // 断言结果始终反映草稿本身：数字来源是否干净，与最终是否放行无关。
    assertions,
    finalSegments,
    finalText: finalRender.text,
  };
}
