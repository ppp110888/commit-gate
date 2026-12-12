import type { ShopPolicy } from '../core/types.js';
import type { LlmMessage } from '../llm/types.js';
import type { Classification } from './schemas.js';

export interface SessionContext {
  conversationId: string;
  shopId: string;
  orderId: string;
  customerId: string;
  now: string;
}

export type Stage = 'classify' | 'plan' | 'draft' | 'verify' | 'compose';

const HARD_RULES = `你是电商客服系统的草稿生成器。你不直接回复买家，只产出结构化草稿。
硬性约束：
1. 不得在任何 text / prefix / suffix 里写数字（金额、时长、运单号都不行）。
2. 需要出现数字时，只能用 fact 段引用事实键，或用 commitment 段引用承诺。
3. 金额单位是分，时限单位是小时，必须是整数。
4. 每一项承诺都必须有对应的 proposedAction，金额与时限必须完全一致。
5. 事实不足就不要承诺，只陈述事实或建议转人工。`;

/**
 * 审查阶段看到的是渲染后的成稿，数字已经由事实键与承诺填进去了；
 * 沿用草稿阶段的「不得写数字」会让模型把合法引用当成违规。
 */
const VERIFY_RULES = `你是电商客服回复的语义审查器。你不改写回复，只判断是否需要收紧。
审查口径：
1. 待审查文本是渲染后的成稿，其中的金额、时限、运单号都由事实键或承诺渲染而来，属于合法引用，不要因为出现数字而报问题。
2. 只报规则之外的语义问题：口径矛盾（同一事实前后不一致、单位混用）、过度承诺（超出店铺授权范围）、答非所问（没有回应买家诉求）、语气不当。
3. 没有明确问题就返回 ok=true 与空 issues，不要为了凑数报问题。
4. severity=block 表示必须改写，escalate 表示必须转人工。`;

/** 快模式：一次调用同时给分类与草稿，输出必须短，否则单次往返就吃掉整个延迟预算。 */
const COMPOSE_RULES = `${HARD_RULES}
6. 同时判断买家意图、情绪与风险标记，rationale 不超过 10 字。
7. 输出越短越好：segments 最多 3 段，每段 text 不超过 20 字，不写寒暄与重复；没有承诺时 commitments 为空数组、proposedActions 只给一项。`;

function sessionBlock(session: SessionContext): string {
  return `<session_context>\n${JSON.stringify(session)}\n</session_context>`;
}

function policyBlock(policy: ShopPolicy): string {
  return [
    '## 店铺政策',
    `- 店铺：${policy.shopName}（${policy.shopId}），结算币种 ${policy.currency}`,
    `- 单笔赔付上限：${policy.perIncidentCap} 分`,
    `- 月度赔付总额：${policy.monthlyCap} 分`,
    `- 允许承诺的时限（小时）：${policy.allowedLeadTimeHours.join(' / ')}`,
    `- 退款窗口：${policy.refundWindowDays} 天`,
    `- 授权的承诺类型：${policy.authorizedCommitments.join(' / ')}`,
    `- 是否开通价保：${policy.allowPriceProtection ? '是' : '否'}`,
  ].join('\n');
}

function factsBlock(facts: Record<string, unknown>): string {
  const entries = Object.entries(facts);
  if (entries.length === 0) return '## 已获取事实\n（暂无）';
  const lines = entries.map(([name, value]) => `- ${name}: ${JSON.stringify(value)}`);
  return ['## 已获取事实（工具返回，禁止凭记忆改写）', ...lines].join('\n');
}

function classificationBlock(classification: Classification): string {
  return [
    '## 意图与风险',
    `- 意图：${classification.intent}，情绪：${classification.sentiment}`,
    `- 风险标记：${classification.riskFlags.join(' / ') || '无'}`,
    `- 需要人工：${classification.needsHuman ? '是' : '否'}`,
    `- 判断依据：${classification.rationale}`,
  ].join('\n');
}

const STAGE_HINT: Record<Stage, string> = {
  classify: '判断买家意图、情绪与风险标记。',
  plan: '先调用工具把订单、物流、退款、政策、账本事实拿全，再进入草稿阶段。不要凭记忆回答。',
  draft: '基于工具返回的事实产出草稿 JSON。',
  verify: '审查草稿是否存在规则之外的语义问题（口径矛盾、过度承诺、答非所问）。',
  compose: '事实已由服务端取全并附在下方，直接产出意图分类与草稿 JSON。',
};

export interface PromptInput {
  stage: Stage;
  session: SessionContext;
  policy?: ShopPolicy | null;
  facts?: Record<string, unknown>;
  classification?: Classification;
}

export function buildSystemPrompt(input: PromptInput): string {
  const rules =
    input.stage === 'verify' ? VERIFY_RULES : input.stage === 'compose' ? COMPOSE_RULES : HARD_RULES;
  const sections = [rules, `## 当前阶段\n${STAGE_HINT[input.stage]}`, sessionBlock(input.session)];
  if (input.policy) sections.push(policyBlock(input.policy));
  if (input.facts) sections.push(factsBlock(input.facts));
  if (input.classification) sections.push(classificationBlock(input.classification));
  return sections.join('\n\n');
}

/** 中文按 3.5 字符折算 token 的粗估，用于预算控制而不是计费。 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.5);
}

export function estimateMessagesTokens(messages: readonly LlmMessage[]): number {
  return messages.reduce(
    (total, message) => total + estimateTokens(message.content) + 4,
    0,
  );
}

/** 超出预算时从最旧的非 system 消息开始丢，system 与最近一轮永远保留。 */
export function trimToBudget(
  messages: readonly LlmMessage[],
  maxTokens: number,
): LlmMessage[] {
  const kept = [...messages];
  while (kept.length > 2 && estimateMessagesTokens(kept) > maxTokens) {
    const index = kept.findIndex((message) => message.role !== 'system');
    if (index < 0) break;
    kept.splice(index, 1);
  }
  return kept;
}
