import { zodToJsonSchema } from 'zod-to-json-schema';
import { LlmError, type LlmClient, type LlmRequest, type LlmResponse, type LlmUsage } from './types.js';
import type { Tracer } from '../obs/tracer.js';

export interface OpenAiOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
  maxRetries?: number;
  /** 供应商不支持 json_schema 时自动退到 json_object */
  supportsJsonSchema?: boolean;
}

interface ChatCompletionResponse {
  model?: string;
  choices?: {
    finish_reason?: string;
    message?: {
      content?: string | null;
      tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[];
    };
  }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  error?: { message?: string; type?: string };
}

const RETRYABLE_STATUS = new Set([408, 409, 429, 500, 502, 503, 504]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * OpenAI 兼容客户端：只依赖 fetch，baseUrl 可换成任何兼容网关。
 * 重试只针对可重试错误，鉴权与参数错误直接抛给上层降级。
 */
export class OpenAiClient implements LlmClient {
  readonly id: string;
  readonly supportsTools = true;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private jsonSchemaMode: 'schema' | 'object';

  constructor(options: OpenAiOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.maxRetries = options.maxRetries ?? 2;
    this.jsonSchemaMode = options.supportsJsonSchema === false ? 'object' : 'schema';
    this.id = `openai:${options.model}`;
  }

  async chat(request: LlmRequest, tracer: Tracer): Promise<LlmResponse> {
    const span = tracer.start('llm', `${request.node}:${this.model}`, {
      node: request.node,
      messages: request.messages.length,
      tools: request.tools?.length ?? 0,
      structured: Boolean(request.schema),
    });
    const started = Date.now();

    try {
      const response = await this.send(request);
      const latencyMs = Date.now() - started;
      tracer.end(span, {
        model: response.model,
        finishReason: response.finishReason,
        toolCalls: response.toolCalls.length,
        tokensIn: response.usage.promptTokens,
        tokensOut: response.usage.completionTokens,
        latencyMs,
      });
      return { ...response, latencyMs };
    } catch (error: unknown) {
      tracer.fail(span, error);
      throw error;
    }
  }

  private async send(request: LlmRequest): Promise<LlmResponse> {
    const body: Record<string, unknown> = {
      model: this.model,
      messages: request.messages.map((message) => {
        const mapped: Record<string, unknown> = { role: message.role, content: message.content };
        if (message.name) mapped.name = message.name;
        if (message.toolCallId) mapped.tool_call_id = message.toolCallId;
        if (message.toolCalls?.length) {
          mapped.tool_calls = message.toolCalls.map((call) => ({
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: call.arguments },
          }));
        }
        return mapped;
      }),
      temperature: request.temperature ?? 0,
    };
    if (request.maxTokens) body.max_tokens = request.maxTokens;
    if (request.tools?.length) {
      body.tools = request.tools.map((tool) => ({
        type: 'function',
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      }));
    }
    if (request.schema) {
      body.response_format =
        this.jsonSchemaMode === 'schema'
          ? {
              type: 'json_schema',
              json_schema: {
                name: request.schema.name,
                strict: false,
                schema: zodToJsonSchema(request.schema.zod, { target: 'openAi' }),
              },
            }
          : { type: 'json_object' };
    }

    let lastError: LlmError | null = null;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const res = await fetch(`${this.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });

        const payload = (await res.json().catch(() => null)) as ChatCompletionResponse | null;

        if (!res.ok) {
          const message = payload?.error?.message ?? `HTTP ${res.status}`;
          // 部分兼容网关不认 json_schema，退到 json_object 再试一次。
          if (res.status === 400 && request.schema && this.jsonSchemaMode === 'schema') {
            this.jsonSchemaMode = 'object';
            return this.send(request);
          }
          const retryable = RETRYABLE_STATUS.has(res.status);
          lastError = new LlmError(
            res.status === 401 || res.status === 403 ? 'auth' : retryable ? 'server' : 'invalid_response',
            message,
            retryable,
          );
          if (!retryable) throw lastError;
          await sleep(200 * 2 ** attempt);
          continue;
        }

        const choice = payload?.choices?.[0];
        if (!choice?.message) {
          throw new LlmError('invalid_response', '响应缺少 message', false);
        }

        const usage: LlmUsage = {
          promptTokens: payload?.usage?.prompt_tokens ?? 0,
          completionTokens: payload?.usage?.completion_tokens ?? 0,
          totalTokens: payload?.usage?.total_tokens ?? 0,
        };

        return {
          model: payload?.model ?? this.model,
          content: choice.message.content ?? null,
          toolCalls: (choice.message.tool_calls ?? []).flatMap((call) =>
            call.function?.name
              ? [
                  {
                    id: call.id ?? `call_${call.function.name}`,
                    name: call.function.name,
                    arguments: call.function.arguments ?? '{}',
                  },
                ]
              : [],
          ),
          usage,
          finishReason: choice.finish_reason ?? 'stop',
          latencyMs: 0,
        };
      } catch (error: unknown) {
        if (error instanceof LlmError) {
          lastError = error;
          if (!error.retryable) throw error;
        } else if (error instanceof Error && error.name === 'AbortError') {
          lastError = new LlmError('timeout', `请求超时 ${this.timeoutMs}ms`, true);
        } else {
          lastError = new LlmError('network', error instanceof Error ? error.message : String(error), true);
        }
        if (attempt === this.maxRetries) break;
        await sleep(200 * 2 ** attempt);
      } finally {
        clearTimeout(timer);
      }
    }

    throw lastError ?? new LlmError('server', '未知失败', false);
  }
}
