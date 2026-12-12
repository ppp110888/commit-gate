import { formatMoney } from '../core/money.js';
import type {
  Commitment,
  DraftSegment,
  FactKey,
  FulfillmentFacts,
  LedgerSnapshot,
  OrderFacts,
  RenderedFact,
  ShopPolicy,
} from '../core/types.js';

export interface RenderContext {
  facts: OrderFacts;
  fulfillment: FulfillmentFacts;
  ledger: LedgerSnapshot;
  policy: ShopPolicy;
}

export interface ValueSpan {
  start: number;
  end: number;
  source: string;
}

export interface RenderResult {
  text: string;
  /** 每个由事实或承诺渲染出来的值在文本中的区间，断言只信任这些区间内的数字 */
  valueSpans: ValueSpan[];
  renderedFacts: RenderedFact[];
  /** 值为空、无法渲染的事实键 */
  unrenderable: string[];
}

function resolveFact(
  factKey: FactKey,
  ctx: RenderContext,
): { rendered: string | null; value: string | number | null } {
  const { facts, fulfillment, ledger, policy } = ctx;
  switch (factKey) {
    case 'order.totalPaid':
      return { rendered: formatMoney(facts.totalPaid, facts.currency), value: facts.totalPaid };
    case 'order.refundableAmount':
      return {
        rendered: formatMoney(facts.refundableAmount, facts.currency),
        value: facts.refundableAmount,
      };
    case 'order.refundedTotal':
      return {
        rendered: formatMoney(facts.refundedTotal, facts.currency),
        value: facts.refundedTotal,
      };
    case 'order.hoursSinceOrder':
      return { rendered: String(Math.round(facts.hoursSinceOrder)), value: facts.hoursSinceOrder };
    case 'order.promiseShipHours':
      return { rendered: String(facts.promiseShipHours), value: facts.promiseShipHours };
    case 'order.daysSinceOrder':
      return { rendered: String(Math.round(facts.daysSinceOrder)), value: facts.daysSinceOrder };
    case 'fulfillment.statusText':
      return { rendered: fulfillment.statusText, value: fulfillment.statusText };
    case 'fulfillment.trackingNumber':
      return {
        rendered: fulfillment.trackingNumber,
        value: fulfillment.trackingNumber,
      };
    case 'fulfillment.hoursSinceShipped':
      return fulfillment.hoursSinceShipped === null
        ? { rendered: null, value: null }
        : {
            rendered: String(Math.round(fulfillment.hoursSinceShipped)),
            value: fulfillment.hoursSinceShipped,
          };
    case 'ledger.remaining':
      return { rendered: formatMoney(ledger.remaining, policy.currency), value: ledger.remaining };
    case 'policy.perIncidentCap':
      return {
        rendered: formatMoney(policy.perIncidentCap, policy.currency),
        value: policy.perIncidentCap,
      };
    case 'policy.refundWindowDays':
      return { rendered: String(policy.refundWindowDays), value: policy.refundWindowDays };
    default: {
      const exhaustive: never = factKey;
      throw new Error(`unhandled fact key: ${String(exhaustive)}`);
    }
  }
}

function resolveCommitment(
  commitment: Commitment,
  ctx: RenderContext,
): { rendered: string; value: string | number } {
  if ('amount' in commitment) {
    return {
      rendered: formatMoney(commitment.amount, ctx.facts.currency),
      value: commitment.amount,
    };
  }
  if (commitment.kind === 'reship') {
    return { rendered: String(commitment.leadTimeHours), value: commitment.leadTimeHours };
  }
  return { rendered: String(commitment.withinHours), value: commitment.withinHours };
}

export function factRefsOf(segments: readonly DraftSegment[]): FactKey[] {
  return segments.flatMap((segment) => (segment.kind === 'fact' ? [segment.factKey] : []));
}

/**
 * 把结构化草稿渲染成文本。模型写的 text / prefix / suffix 原样输出，
 * 但只有 fact 与 commitment 渲染出的值会被记入 valueSpans——断言据此判断数字来源。
 */
export function renderSegments(
  segments: readonly DraftSegment[],
  commitments: readonly Commitment[],
  ctx: RenderContext,
): RenderResult {
  let text = '';
  const valueSpans: ValueSpan[] = [];
  const renderedFacts: RenderedFact[] = [];
  const unrenderable: string[] = [];

  for (const segment of segments) {
    if (segment.kind === 'text') {
      text += segment.text;
      continue;
    }

    if (segment.kind === 'fact') {
      if (segment.prefix) text += segment.prefix;
      const resolved = resolveFact(segment.factKey, ctx);
      if (resolved.rendered === null) {
        unrenderable.push(segment.factKey);
      } else {
        const start = text.length;
        text += resolved.rendered;
        valueSpans.push({ start, end: text.length, source: segment.factKey });
        renderedFacts.push({
          source: segment.factKey,
          value: resolved.value as string | number,
          rendered: resolved.rendered,
        });
      }
      if (segment.suffix) text += segment.suffix;
      continue;
    }

    const commitment = commitments[segment.index];
    if (segment.prefix) text += segment.prefix;
    if (!commitment) {
      unrenderable.push(`commitment[${segment.index}]`);
    } else {
      const resolved = resolveCommitment(commitment, ctx);
      const start = text.length;
      text += resolved.rendered;
      valueSpans.push({ start, end: text.length, source: `commitment[${segment.index}]` });
      renderedFacts.push({
        source: `commitment[${segment.index}]`,
        value: resolved.value,
        rendered: resolved.rendered,
      });
    }
    if (segment.suffix) text += segment.suffix;
  }

  return { text, valueSpans, renderedFacts, unrenderable };
}
