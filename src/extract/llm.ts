import { z } from 'zod';
import type { Claim } from '../core/types.js';
import { structuredOutput } from '../llm/structured.js';
import type { LlmClient, LlmMessage } from '../llm/types.js';
import { Tracer } from '../obs/tracer.js';
import type { Extractor } from './regex.js';

const claimSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('amount'),
    amount: z.number().int().describe('金额，单位分'),
    purpose: z.enum(['refund', 'compensation', 'credit', 'shipping', 'unknown']),
    span: z.string().describe('原文片段'),
  }),
  z.object({
    kind: z.literal('duration'),
    hours: z.number().int().describe('时长，单位小时'),
    purpose: z.enum(['order_age', 'lead_time', 'processing']),
    span: z.string().describe('原文片段'),
  }),
  z.object({
    kind: z.literal('status'),
    status: z.enum(['shipped', 'not_shipped', 'delivered', 'in_transit', 'delayed', 'all_shipped']),
    span: z.string().describe('原文片段'),
  }),
  z.object({
    kind: z.literal('action'),
    action: z.enum(['refund', 'cancel', 'reship', 'compensation', 'credit']),
    span: z.string().describe('原文片段'),
  }),
]);

const extractionSchema = z.object({ claims: z.array(claimSchema) });

const SYSTEM_PROMPT = `你是客服回复的陈述抽取器。把给定文本里的金额、时长、物流状态与动作承诺抽成结构化陈述，供确定性规则判定。
口径：
1. 金额一律换算成「分」的整数（¥12.50 → 1250）。
2. 时长一律换算成「小时」的整数（3 天 → 72）。
3. duration.purpose：order_age 表示声称订单已存在多久；lead_time 表示承诺的处理时限；processing 表示到账等处理周期。
4. status 只抽物流状态陈述；「延误补偿」这类补偿理由里的延误不算状态。
5. action 只抽回复里声称会执行或已执行的动作。
6. span 必须是原文里出现的片段。
7. 文本里没有对应内容就返回空数组，不要臆造。`;

/**
 * LLM 抽取器：把正则基线换成模型抽取，评测口径不变。
 * 逐句审计会对每个句子调用一次，成本与延迟都高于正则基线，因此默认不启用。
 */
export class LlmExtractor implements Extractor {
  readonly name = 'llm';
  private readonly client: LlmClient;
  private readonly maxRepairs: number;

  constructor(client: LlmClient, options: { maxRepairs?: number } = {}) {
    this.client = client;
    this.maxRepairs = options.maxRepairs ?? 1;
  }

  async extract(text: string, tracer: Tracer = new Tracer('extract')): Promise<Claim[]> {
    const messages: LlmMessage[] = [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: text },
    ];
    const result = await structuredOutput(
      this.client,
      {
        node: 'extract',
        messages,
        schema: { name: 'claims', zod: extractionSchema },
        temperature: 0,
      },
      extractionSchema,
      tracer,
      { maxRepairs: this.maxRepairs },
    );
    return result.data.claims;
  }
}
