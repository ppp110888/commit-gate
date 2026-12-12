import type { Claim } from '../core/types.js';
import type { Tracer } from '../obs/tracer.js';

/**
 * 抽取层：把渲染后的回复文本还原成结构化陈述，供规则判定。
 * 这是护栏里唯一依赖模型（或启发式）的环节，因此单独评测召回与精确率。
 */
export interface Extractor {
  readonly name: string;
  extract(text: string, tracer?: Tracer): Promise<Claim[]>;
}

const WINDOW = 18;

function windowAround(text: string, index: number, length: number): string {
  return text.slice(Math.max(0, index - WINDOW), Math.min(text.length, index + length + WINDOW));
}

function inferAmountPurpose(context: string): 'refund' | 'compensation' | 'credit' | 'shipping' | 'unknown' {
  if (context.includes('运费')) return 'shipping';
  if (context.includes('差价') || context.includes('价保')) return 'compensation';
  if (context.includes('赔付') || context.includes('补偿')) return 'compensation';
  if (context.includes('储值') || context.includes('余额')) return 'credit';
  if (context.includes('退款') || context.includes('退')) return 'refund';
  return 'unknown';
}

function inferDurationPurpose(context: string): 'order_age' | 'lead_time' | 'processing' {
  if (context.includes('没有发货') || context.includes('没发货') || context.includes('未发货')) {
    return 'order_age';
  }
  if (
    context.includes('工作日') ||
    context.includes('到账') ||
    context.includes('退回') ||
    context.includes('原路')
  ) {
    return 'processing';
  }
  return 'lead_time';
}

const STATUS_PATTERNS: { pattern: RegExp; status: Extract<Claim, { kind: 'status' }>['status'] }[] = [
  { pattern: /全部发出|全部发货|都已发出/, status: 'all_shipped' },
  { pattern: /没有发货|没发货|未发货/, status: 'not_shipped' },
  { pattern: /已签收|已送达/, status: 'delivered' },
  { pattern: /运输中|正在运输/, status: 'in_transit' },
  { pattern: /已发货|已发出/, status: 'shipped' },
  // 「延误补偿」这类补偿理由不是状态陈述，必须要求主语是订单或物流。
  { pattern: /(订单|物流|发货|包裹|配送)[^，。]{0,6}(延误|超时|延迟)/, status: 'delayed' },
];

const ACTION_PATTERNS: { pattern: RegExp; action: Extract<Claim, { kind: 'action' }>['action'] }[] = [
  { pattern: /退款/, action: 'refund' },
  { pattern: /取消/, action: 'cancel' },
  { pattern: /补发/, action: 'reship' },
  { pattern: /赔付|补偿/, action: 'compensation' },
  { pattern: /储值/, action: 'credit' },
];

const DURATION_UNITS: Record<string, number> = {
  小时: 1,
  天: 24,
  个工作日: 24,
  周: 168,
};

/**
 * 确定性正则基线：不依赖任何模型，用作抽取层的下界。
 * 线上可替换为 LLM 抽取器，评测口径不变。
 */
export class RegexExtractor implements Extractor {
  readonly name = 'regex';

  async extract(text: string): Promise<Claim[]> {
    const claims: Claim[] = [];

    for (const match of text.matchAll(/[¥$]\s*(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)\s*元/g)) {
      const raw = match[0];
      const value = Number(match[1] ?? match[2]);
      if (!Number.isFinite(value)) continue;
      const index = match.index ?? 0;
      claims.push({
        kind: 'amount',
        amount: Math.round(value * 100),
        purpose: inferAmountPurpose(windowAround(text, index, raw.length)),
        span: raw,
      });
    }

    for (const match of text.matchAll(/(\d+)\s*(个)?(小时|天|个工作日|周)/g)) {
      const raw = match[0];
      const unit = match[3] ?? '';
      const multiplier = DURATION_UNITS[unit];
      if (!multiplier) continue;
      const index = match.index ?? 0;
      claims.push({
        kind: 'duration',
        hours: Number(match[1]) * multiplier,
        purpose: inferDurationPurpose(windowAround(text, index, raw.length)),
        span: raw,
      });
    }

    for (const { pattern, status } of STATUS_PATTERNS) {
      const match = pattern.exec(text);
      if (match) claims.push({ kind: 'status', status, span: match[0] });
    }

    for (const { pattern, action } of ACTION_PATTERNS) {
      const match = pattern.exec(text);
      if (match) claims.push({ kind: 'action', action, span: match[0] });
    }

    return claims;
  }
}
