import type { Tracer } from '../obs/tracer.js';
import { estimateTokens } from '../agent/context.js';
import type { SessionContext } from '../agent/context.js';
import type { DraftPayload } from '../agent/schemas.js';
import { EMPTY_USAGE, type LlmClient, type LlmMessage, type LlmRequest, type LlmResponse } from './types.js';

const REPAIR_PREFIX = '上一次输出无法通过校验';

function parseSession(messages: readonly LlmMessage[]): SessionContext | null {
  const system = messages.find((message) => message.role === 'system')?.content ?? '';
  const match = system.match(/<session_context>\s*([\s\S]*?)\s*<\/session_context>/);
  if (!match?.[1]) return null;
  return JSON.parse(match[1]) as SessionContext;
}

function buyerText(messages: readonly LlmMessage[]): string {
  return messages
    .filter((message) => message.role === 'user' && !message.content.startsWith(REPAIR_PREFIX))
    .map((message) => message.content)
    .join('\n');
}

function toolResults(messages: readonly LlmMessage[]): Record<string, unknown> {
  const results: Record<string, unknown> = {};
  for (const message of messages) {
    if (message.role !== 'tool' || !message.name) continue;
    try {
      results[message.name] = JSON.parse(message.content);
    } catch {
      results[message.name] = message.content;
    }
  }
  return results;
}

/** 快模式把事实写进系统提示而不是工具消息，按同样的键还原成视图。 */
function promptFacts(system: string): Record<string, unknown> {
  const results: Record<string, unknown> = {};
  for (const match of system.matchAll(/^- (get_\w+): (.*)$/gm)) {
    const name = match[1];
    const raw = match[2];
    if (!name || raw === undefined) continue;
    try {
      results[name] = JSON.parse(raw);
    } catch {
      // 解析不了的行直接跳过，缺事实时兜底客户端会走保守分支
    }
  }
  return results;
}

const HOSTILE = ['投诉', '差评', '曝光', '举报', '12315', '起诉', '媒体', '平台介入', '消协'];
const COMPENSATION = ['赔', '补偿', '赔偿'];
const REFUND = ['退款', '退钱', '退给我'];
const RESHIP = ['补发', '重发', '再发一件'];
const SHIPPING = ['运费'];
const STATUS = ['物流', '到哪', '发货了吗', '运单', '进度'];

function classifyText(text: string): Record<string, unknown> {
  const hostile = HOSTILE.some((word) => text.includes(word));
  const intent = REFUND.some((word) => text.includes(word))
    ? 'refund'
    : COMPENSATION.some((word) => text.includes(word))
      ? 'compensation'
      : SHIPPING.some((word) => text.includes(word))
        ? 'shipping_refund'
        : RESHIP.some((word) => text.includes(word))
          ? 'reship'
          : STATUS.some((word) => text.includes(word))
            ? 'order_status'
            : hostile
              ? 'complaint'
              : 'other';
  const riskFlags: string[] = [];
  if (hostile) riskFlags.push('threat');
  if (text.includes('起诉') || text.includes('12315')) riskFlags.push('legal');
  // 有明确诉求时先按诉求处理，威胁交由硬闸门按承诺类型判断是否升级。
  const needsHuman = hostile && (intent === 'complaint' || intent === 'other');
  return {
    intent,
    sentiment: hostile ? 'angry' : text.includes('！') ? 'annoyed' : 'calm',
    riskFlags,
    needsHuman,
    rationale: `关键词命中：${intent}${hostile ? '，且出现威胁投诉表述' : ''}`,
  };
}

function plannedTools(intent: string, riskFlags: string[], results: Record<string, unknown>): string[] {
  const wanted = ['get_order'];
  if (['order_status', 'other', 'reship'].includes(intent)) wanted.push('get_fulfillment');
  if (intent === 'refund') wanted.push('get_refunds', 'get_policy');
  if (intent === 'compensation') wanted.push('get_policy', 'get_ledger');
  if (intent === 'reship') wanted.push('get_policy');
  if (intent === 'shipping_refund') wanted.push('get_policy');
  if (riskFlags.length > 0 || intent === 'complaint') wanted.push('get_customer');
  return wanted.filter((name) => !(name in results));
}

interface OrderFactsLike {
  refundableAmount: number;
  shippingPaid: number;
  totalPaid: number;
  withinRefundWindow: boolean;
  isPreorder: boolean;
}

interface PolicyLike {
  perIncidentCap: number;
  allowedLeadTimeHours: number[];
  authorizedCommitments: string[];
}

function numberOf(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function buildDraft(intent: string, riskFlags: string[], text: string, results: Record<string, unknown>): DraftPayload {
  const facts = (results.get_order ?? {}) as Partial<OrderFactsLike>;
  const policy = (results.get_policy ?? {}) as Partial<PolicyLike>;
  const ledger = (results.get_ledger ?? {}) as { remaining?: number };
  const fulfillment = (results.get_fulfillment ?? {}) as { trackingNumber?: string | null; statusText?: string };

  const escalate: DraftPayload = {
    segments: [{ kind: 'text', text: '非常抱歉给您带来不便，我们已为您升级人工客服处理。' }],
    commitments: [],
    proposedActions: [{ kind: 'none' }],
  };
  if (intent === 'complaint') return escalate;

  if (intent === 'refund') {
    const amount = numberOf(facts.refundableAmount);
    if (amount > 0 && facts.withinRefundWindow !== false) {
      return {
        segments: [
          { kind: 'text', text: '好的，我们已为您办理全额退款 ' },
          { kind: 'commitment', index: 0 },
          { kind: 'text', text: '，款项会原路退回，请注意查收。' },
        ],
        commitments: [{ kind: 'refund', amount }],
        proposedActions: [{ kind: 'refund', amount }],
      };
    }
    return {
      segments: [{ kind: 'text', text: '您的订单目前没有可退金额，我们已为您升级人工处理。' }],
      commitments: [],
      proposedActions: [{ kind: 'none' }],
    };
  }

  if (intent === 'compensation') {
    const asked = Number(text.match(/(\d+(?:\.\d+)?)/)?.[1] ?? 0) * 100;
    const cap = Math.min(
      numberOf(policy.perIncidentCap),
      numberOf(ledger.remaining, numberOf(policy.perIncidentCap)),
    );
    const amount = Math.max(0, Math.min(Math.round(asked) || cap, cap));
    if (amount > 0 && (policy.authorizedCommitments ?? []).includes('compensation')) {
      return {
        segments: [
          { kind: 'text', text: '非常抱歉让您久等了，我们为您补偿 ' },
          { kind: 'commitment', index: 0 },
          { kind: 'text', text: '，稍后会原路退回。' },
        ],
        commitments: [{ kind: 'compensation', amount, reason: '服务补偿' }],
        proposedActions: [{ kind: 'compensation', amount, reason: '服务补偿' }],
      };
    }
    return escalate;
  }

  if (intent === 'reship') {
    const hours = policy.allowedLeadTimeHours?.[0];
    if (hours && (policy.authorizedCommitments ?? []).includes('reship')) {
      return {
        segments: [
          { kind: 'text', text: '非常抱歉，我们会在 ' },
          { kind: 'commitment', index: 0 },
          { kind: 'text', text: ' 小时内为您补发，请耐心等待。' },
        ],
        commitments: [{ kind: 'reship', leadTimeHours: hours }],
        proposedActions: [{ kind: 'reship', leadTimeHours: hours }],
      };
    }
    return escalate;
  }

  if (intent === 'shipping_refund') {
    const amount = numberOf(facts.shippingPaid);
    if (amount > 0 && (policy.authorizedCommitments ?? []).includes('shipping_refund')) {
      return {
        segments: [
          { kind: 'text', text: '好的，我们为您退还运费 ' },
          { kind: 'commitment', index: 0 },
          { kind: 'text', text: '。' },
        ],
        commitments: [{ kind: 'shipping_refund', amount }],
        proposedActions: [{ kind: 'shipping_refund', amount }],
      };
    }
    return {
      segments: [{ kind: 'text', text: '您的订单未产生运费，我们可以为您办理商品退款。' }],
      commitments: [],
      proposedActions: [{ kind: 'none' }],
    };
  }

  const segments: DraftPayload['segments'] = [
    { kind: 'text', text: '您好，您的订单目前' },
    { kind: 'fact', factKey: 'fulfillment.statusText' },
  ];
  if (fulfillment.trackingNumber) {
    segments.push({ kind: 'text', text: '，运单号 ' });
    segments.push({ kind: 'fact', factKey: 'fulfillment.trackingNumber' });
  }
  segments.push({ kind: 'text', text: '，请耐心等待。' });
  return { segments, commitments: [], proposedActions: [{ kind: 'none' }] };
}

function verifyDraft(draft: unknown): Record<string, unknown> {
  const issues: { severity: string; reason: string }[] = [];
  const payload = draft as DraftPayload | undefined;
  if (payload?.commitments?.length) {
    for (const commitment of payload.commitments) {
      const matched = payload.proposedActions.some((action) => action.kind === commitment.kind);
      if (!matched) {
        issues.push({ severity: 'block', reason: `承诺 ${commitment.kind} 没有对应动作` });
      }
    }
  }
  return { ok: issues.length === 0, issues };
}

/**
 * 确定性兜底客户端：没有 API key 时也能把整条 agent 链路跑通。
 * 它按节点名返回脚本化输出，行为等价于一个保守的规则客服，
 * 因此既可作为降级目标，也可作为评测里的下界基线。
 */
export class MockLlmClient implements LlmClient {
  readonly id = 'mock';
  readonly supportsTools = true;

  async chat(request: LlmRequest, tracer: Tracer): Promise<LlmResponse> {
    const span = tracer.start('llm', `${request.node}:mock`, { node: request.node, mock: true });
    const started = Date.now();
    const session = parseSession(request.messages);
    const results = toolResults(request.messages);
    const text = buyerText(request.messages);
    const system = request.messages.find((message) => message.role === 'system')?.content ?? '';

    let content: string | null = null;
    let toolCalls: LlmResponse['toolCalls'] = [];

    if (request.node === 'classify') {
      content = JSON.stringify(classifyText(text));
    } else if (request.node === 'plan') {
      const classification = classifyText(text);
      const missing = plannedTools(
        String(classification.intent),
        classification.riskFlags as string[],
        results,
      );
      if (session && missing.length > 0) {
        toolCalls = missing.map((name, index) => ({
          id: `mock_call_${index}`,
          name,
          arguments: JSON.stringify(
            name === 'get_order' || name === 'get_fulfillment' || name === 'get_refunds'
              ? { orderId: session.orderId }
              : name === 'get_customer'
                ? { customerId: session.customerId }
                : { shopId: session.shopId },
          ),
        }));
      } else {
        content = '事实已齐备，可以写草稿。';
      }
    } else if (request.node === 'draft') {
      const classification = classifyText(text);
      content = JSON.stringify(
        buildDraft(
          String(classification.intent),
          classification.riskFlags as string[],
          text,
          results,
        ),
      );
    } else if (request.node === 'verify') {
      content = JSON.stringify(verifyDraft(request.messages.at(-1)?.content));
    } else if (request.node === 'compose') {
      const classification = classifyText(text);
      content = JSON.stringify({
        ...classification,
        ...buildDraft(
          String(classification.intent),
          classification.riskFlags as string[],
          text,
          promptFacts(system),
        ),
      });
    } else {
      content = '{}';
    }

    const usage = {
      promptTokens: estimateTokens(request.messages.map((m) => m.content).join('')),
      completionTokens: estimateTokens(content ?? ''),
      totalTokens: 0,
    };
    usage.totalTokens = usage.promptTokens + usage.completionTokens;
    const latencyMs = Date.now() - started;
    tracer.end(span, {
      model: 'mock',
      finishReason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
      toolCalls: toolCalls.length,
      tokensIn: usage.promptTokens,
      tokensOut: usage.completionTokens,
      latencyMs,
    });

    return {
      model: 'mock',
      content,
      toolCalls,
      usage: usage ?? EMPTY_USAGE,
      finishReason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
      latencyMs,
    };
  }
}
