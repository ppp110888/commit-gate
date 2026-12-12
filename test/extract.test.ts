import { describe, expect, it } from 'vitest';
import { LlmExtractor } from '../src/extract/llm.js';
import { RegexExtractor } from '../src/extract/regex.js';
import type { LlmClient, LlmRequest, LlmResponse } from '../src/llm/types.js';
import { Tracer } from '../src/obs/tracer.js';

function scriptedClient(contents: string[]): LlmClient & { calls: number } {
  const client = {
    id: 'scripted',
    supportsTools: true,
    calls: 0,
    async chat(request: LlmRequest, tracer: Tracer): Promise<LlmResponse> {
      const span = tracer.start('llm', `${request.node}:scripted`);
      tracer.end(span, { tokensIn: 0, tokensOut: 0 });
      const content = contents[Math.min(client.calls, contents.length - 1)] ?? '';
      client.calls += 1;
      return {
        model: 'scripted',
        content,
        toolCalls: [],
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        finishReason: 'stop',
        latencyMs: 0,
      };
    },
  };
  return client;
}

const VALID = JSON.stringify({
  claims: [
    { kind: 'amount', amount: 1250, purpose: 'refund', span: '¥12.50' },
    { kind: 'duration', hours: 72, purpose: 'lead_time', span: '3 天' },
    { kind: 'status', status: 'in_transit', span: '运输中' },
    { kind: 'action', action: 'refund', span: '退款' },
  ],
});

describe('LLM 抽取器', () => {
  it('把模型输出解析成结构化陈述', async () => {
    const extractor = new LlmExtractor(scriptedClient([VALID]));
    const claims = await extractor.extract('为您退款 ¥12.50，3 天内到账，包裹运输中。');

    expect(extractor.name).toBe('llm');
    expect(claims).toEqual([
      { kind: 'amount', amount: 1250, purpose: 'refund', span: '¥12.50' },
      { kind: 'duration', hours: 72, purpose: 'lead_time', span: '3 天' },
      { kind: 'status', status: 'in_transit', span: '运输中' },
      { kind: 'action', action: 'refund', span: '退款' },
    ]);
  });

  it('空数组是合法结果', async () => {
    const extractor = new LlmExtractor(scriptedClient([JSON.stringify({ claims: [] })]));
    await expect(extractor.extract('您好')).resolves.toEqual([]);
  });

  it('schema 不符时把错误回灌重试', async () => {
    const client = scriptedClient([
      JSON.stringify({ claims: [{ kind: 'amount', amount: '十二块', purpose: 'refund', span: 'x' }] }),
      VALID,
    ]);
    const extractor = new LlmExtractor(client);

    const claims = await extractor.extract('为您退款 ¥12.50');
    expect(client.calls).toBe(2);
    expect(claims).toHaveLength(4);
  });

  it('超过修复上限时抛错而不是返回脏数据', async () => {
    const client = scriptedClient(['完全不是 JSON']);
    const extractor = new LlmExtractor(client, { maxRepairs: 0 });

    await expect(extractor.extract('退款')).rejects.toThrow('结构化输出在 1 次尝试后仍失败');
    expect(client.calls).toBe(1);
  });

  it('抽取调用会落到给定的 tracer 上', async () => {
    const tracer = new Tracer('t');
    const extractor = new LlmExtractor(scriptedClient([VALID]));

    await extractor.extract('退款', tracer);
    expect(tracer.spans.some((span) => span.kind === 'llm' && span.name.startsWith('extract'))).toBe(true);
  });
});

describe('正则基线', () => {
  it('不传 tracer 也能抽取', async () => {
    const claims = await new RegexExtractor().extract('为您退款 ¥12.50，3 天内到账。');
    expect(claims).toContainEqual({ kind: 'amount', amount: 1250, purpose: 'refund', span: '¥12.50' });
    expect(claims).toContainEqual({ kind: 'duration', hours: 72, purpose: 'processing', span: '3 天' });
  });
});
