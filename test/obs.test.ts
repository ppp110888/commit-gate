import { describe, expect, it } from 'vitest';
import { Tracer } from '../src/obs/tracer.js';

describe('Tracer.totals', () => {
  it('父子 span 时间重叠时不重复计入耗时', async () => {
    const tracer = new Tracer('t');
    const agent = tracer.start('agent', 'draft');
    const llm = tracer.start('llm', 'draft:model');
    await new Promise((resolve) => setTimeout(resolve, 30));
    tracer.end(llm, { tokensIn: 10, tokensOut: 5 });
    const tool = tracer.start('tool', 'get_order');
    await new Promise((resolve) => setTimeout(resolve, 10));
    tracer.end(tool);
    tracer.end(agent);

    const totals = tracer.totals();
    expect(totals.llmCalls).toBe(1);
    expect(totals.toolCalls).toBe(1);
    expect(totals.tokensIn).toBe(10);
    expect(totals.tokensOut).toBe(5);
    // 墙钟约 40ms，远小于父子相加的 80ms。
    expect(totals.durationMs).toBeLessThan(70);
    expect(totals.durationMs).toBeGreaterThanOrEqual(35);
  });

  it('没有 span 时各项为 0', () => {
    expect(new Tracer('t').totals()).toEqual({
      llmCalls: 0,
      toolCalls: 0,
      tokensIn: 0,
      tokensOut: 0,
      durationMs: 0,
    });
  });
});
