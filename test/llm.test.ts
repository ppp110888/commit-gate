import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createClient } from '../src/llm/factory.js';
import { ModelRouter } from '../src/llm/router.js';
import { extractJson, structuredOutput } from '../src/llm/structured.js';
import {
  EMPTY_USAGE,
  LlmError,
  type LlmClient,
  type LlmRequest,
  type LlmResponse,
} from '../src/llm/types.js';
import { Tracer } from '../src/obs/tracer.js';

interface FakeClient extends LlmClient {
  calls: LlmRequest[];
}

function fakeClient(
  id: string,
  reply: (request: LlmRequest, attempt: number) => string | null,
): FakeClient {
  const calls: LlmRequest[] = [];
  return {
    id,
    supportsTools: true,
    calls,
    async chat(request: LlmRequest): Promise<LlmResponse> {
      const attempt = calls.length;
      calls.push(request);
      return {
        model: id,
        content: reply(request, attempt),
        toolCalls: [],
        usage: EMPTY_USAGE,
        finishReason: 'stop',
        latencyMs: 0,
      };
    },
  };
}

function failingClient(id: string, error: LlmError): FakeClient {
  const calls: LlmRequest[] = [];
  return {
    id,
    supportsTools: true,
    calls,
    async chat(request: LlmRequest): Promise<LlmResponse> {
      calls.push(request);
      throw error;
    },
  };
}

const request = (node: string): LlmRequest => ({
  node,
  messages: [{ role: 'user', content: '你好' }],
});

const answerSchema = z.object({ answer: z.string(), score: z.number().int() });

describe('extractJson', () => {
  it('剥掉代码围栏', () => {
    expect(extractJson('```json\n{"answer":"ok","score":1}\n```')).toEqual({ answer: 'ok', score: 1 });
  });

  it('容忍前后的解释文字', () => {
    expect(extractJson('好的，结果如下：{"answer":"ok","score":2} 以上。')).toEqual({
      answer: 'ok',
      score: 2,
    });
  });

  it('找不到 JSON 时抛出不可重试错误', () => {
    expect(() => extractJson('抱歉，我无法回答')).toThrowError(LlmError);
  });
});

describe('structuredOutput', () => {
  it('首次就通过校验时不重试', async () => {
    const client = fakeClient('ok', () => '{"answer":"ok","score":1}');
    const result = await structuredOutput(client, request('draft'), answerSchema, new Tracer('t'));

    expect(result.data).toEqual({ answer: 'ok', score: 1 });
    expect(result.attempts).toBe(1);
    expect(result.repaired).toBe(0);
  });

  it('校验失败时把错误回灌并修复成功', async () => {
    const client = fakeClient('repair', (_request, attempt) =>
      attempt === 0 ? '{"answer":"ok","score":"高"}' : '{"answer":"ok","score":3}',
    );
    const result = await structuredOutput(client, request('draft'), answerSchema, new Tracer('t'), {
      maxRepairs: 2,
    });

    expect(result.data.score).toBe(3);
    expect(result.repaired).toBe(1);
    expect(client.calls).toHaveLength(2);
    const repairMessage = client.calls[1]?.messages.at(-1);
    expect(repairMessage?.role).toBe('user');
    expect(repairMessage?.content).toContain('上一次输出无法通过校验');
    expect(repairMessage?.content).toContain('score');
  });

  it('超过修复上限后抛出', async () => {
    const client = fakeClient('broken', () => '{"answer":1,"score":"高"}');
    await expect(
      structuredOutput(client, request('draft'), answerSchema, new Tracer('t'), { maxRepairs: 1 }),
    ).rejects.toThrowError(/结构化输出在 2 次尝试后仍失败/);
    expect(client.calls).toHaveLength(2);
  });

  it('模型只回工具调用而没有 JSON 时判为失败', async () => {
    const client: LlmClient = {
      id: 'toolonly',
      supportsTools: true,
      async chat(): Promise<LlmResponse> {
        return {
          model: 'toolonly',
          content: null,
          toolCalls: [{ id: 'call_1', name: 'get_order', arguments: '{}' }],
          usage: EMPTY_USAGE,
          finishReason: 'tool_calls',
          latencyMs: 0,
        };
      },
    };
    await expect(
      structuredOutput(client, request('draft'), answerSchema, new Tracer('t'), { maxRepairs: 0 }),
    ).rejects.toThrowError(/不得调用工具/);
  });
});

describe('ModelRouter', () => {
  it('主模型可用时不走降级', async () => {
    const primary = fakeClient('primary', () => 'ok');
    const fallback = fakeClient('fallback', () => 'fallback');
    const router = new ModelRouter({
      routes: { draft: { primary, fallback } },
      defaultRoute: { primary, fallback },
    });

    const response = await router.chat(request('draft'), new Tracer('t'));

    expect(response.content).toBe('ok');
    expect(fallback.calls).toHaveLength(0);
    expect(router.events.at(-1)?.degraded).toBe(false);
  });

  it('主模型失败时降级到备用模型', async () => {
    const primary = failingClient('primary', new LlmError('rate_limit', '429', true));
    const fallback = fakeClient('fallback', () => 'fallback');
    const router = new ModelRouter({
      routes: { draft: { primary, fallback } },
      defaultRoute: { primary, fallback },
    });

    const response = await router.chat(request('draft'), new Tracer('t'));

    expect(response.content).toBe('fallback');
    expect(router.events.at(-1)?.degraded).toBe(true);
  });

  it('连续失败达阈值后熔断主模型', async () => {
    const primary = failingClient('primary', new LlmError('server', '500', true));
    const fallback = fakeClient('fallback', () => 'fallback');
    const router = new ModelRouter({
      routes: { draft: { primary, fallback } },
      defaultRoute: { primary, fallback },
      failureThreshold: 2,
      cooldownMs: 60_000,
    });

    await router.chat(request('draft'), new Tracer('t'));
    await router.chat(request('draft'), new Tracer('t'));
    await router.chat(request('draft'), new Tracer('t'));

    expect(primary.calls).toHaveLength(2);
    expect(fallback.calls).toHaveLength(3);
  });

  it('鉴权失败不降级，直接抛出', async () => {
    const primary = failingClient('primary', new LlmError('auth', 'invalid api key', false));
    const fallback = fakeClient('fallback', () => 'fallback');
    const router = new ModelRouter({
      routes: { draft: { primary, fallback } },
      defaultRoute: { primary, fallback },
    });

    await expect(router.chat(request('draft'), new Tracer('t'))).rejects.toThrowError('invalid api key');
    expect(fallback.calls).toHaveLength(0);
  });

  it('冷却结束后恢复主模型', async () => {
    let healthy = false;
    const primary = fakeClient('primary', () => {
      if (!healthy) throw new LlmError('server', '500', true);
      return 'primary';
    });
    const fallback = fakeClient('fallback', () => 'fallback');
    const router = new ModelRouter({
      routes: { draft: { primary, fallback } },
      defaultRoute: { primary, fallback },
      failureThreshold: 1,
      cooldownMs: 30,
    });

    await router.chat(request('draft'), new Tracer('t'));
    healthy = true;
    await new Promise((resolve) => setTimeout(resolve, 50));
    const response = await router.chat(request('draft'), new Tracer('t'));

    expect(response.content).toBe('primary');
    expect(primary.calls).toHaveLength(2);
  });

  it('没有备用模型时把主模型错误抛给调用方', async () => {
    const primary = failingClient('primary', new LlmError('timeout', '超时', true));
    const router = new ModelRouter({
      routes: {},
      defaultRoute: { primary },
    });

    await expect(router.chat(request('classify'), new Tracer('t'))).rejects.toThrowError('超时');
  });
});

describe('模型装配', () => {
  function routeId(client: LlmClient, node: string): string {
    const routes = (client as unknown as { routes: Record<string, { primary: LlmClient } | undefined> }).routes;
    const route = routes[node];
    if (!route) throw new Error(`缺少 ${node} 路由`);
    return route.primary.id;
  }

  it('缺 API key 时退到兜底客户端', () => {
    expect(createClient({}).id).toBe('mock');
  });

  it('语义审查可单独指定模型，其余节点不受影响', () => {
    const client = createClient({
      LLM_API_KEY: 'k',
      LLM_BASE_URL: 'https://example.com/v1',
      LLM_MODEL: 'strong',
      LLM_MODEL_CHEAP: 'cheap',
      LLM_MODEL_VERIFY: 'verify-only',
    });

    expect(routeId(client, 'draft')).toBe('openai:strong');
    expect(routeId(client, 'classify')).toBe('openai:cheap');
    expect(routeId(client, 'verify')).toBe('openai:verify-only');
  });

  it('不配 LLM_MODEL_VERIFY 时审查沿用强模型', () => {
    const client = createClient({
      LLM_API_KEY: 'k',
      LLM_BASE_URL: 'https://example.com/v1',
      LLM_MODEL: 'strong',
    });

    expect(routeId(client, 'verify')).toBe('openai:strong');
  });
});
