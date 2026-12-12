import { MockLlmClient } from './mock.js';
import { OpenAiClient } from './openai.js';
import { ModelRouter } from './router.js';
import type { LlmClient } from './types.js';

/**
 * 模型装配：没有配置 API key 时整条链路退到确定性兜底客户端，
 * 配了 key 则按节点分流——分类与选工具用便宜模型，写草稿与语义审查用强模型，
 * 任何一级失败都降级到兜底客户端而不是让会话失败。
 */
export function createClient(env: NodeJS.ProcessEnv = process.env): LlmClient {
  const mock = new MockLlmClient();
  const apiKey = env.LLM_API_KEY;
  const baseUrl = env.LLM_BASE_URL;
  if (!apiKey || !baseUrl) return mock;

  const strong = new OpenAiClient({
    baseUrl,
    apiKey,
    model: env.LLM_MODEL ?? 'gpt-4o-mini',
    timeoutMs: Number(env.LLM_TIMEOUT_MS ?? 20_000),
  });
  const cheap = env.LLM_MODEL_CHEAP
    ? new OpenAiClient({ baseUrl, apiKey, model: env.LLM_MODEL_CHEAP })
    : strong;
  const verify = env.LLM_MODEL_VERIFY
    ? new OpenAiClient({ baseUrl, apiKey, model: env.LLM_MODEL_VERIFY })
    : strong;
  // 快模式只有一次调用，延迟预算决定了它默认走便宜模型。
  const compose = env.LLM_MODEL_COMPOSE
    ? new OpenAiClient({ baseUrl, apiKey, model: env.LLM_MODEL_COMPOSE })
    : cheap;

  return new ModelRouter({
    routes: {
      classify: { primary: cheap, fallback: mock },
      plan: { primary: cheap, fallback: mock },
      draft: { primary: strong, fallback: mock },
      verify: { primary: verify, fallback: mock },
      compose: { primary: compose, fallback: mock },
    },
    defaultRoute: { primary: strong, fallback: mock },
  });
}
