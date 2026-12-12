import type { z } from 'zod';
import type { Tracer } from '../obs/tracer.js';

export interface LlmToolCall {
  id: string;
  name: string;
  /** 原始 JSON 字符串，参数幻觉由工具层校验后回灌 */
  arguments: string;
}

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  name?: string;
  toolCallId?: string;
  toolCalls?: LlmToolCall[];
}

export interface LlmToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LlmSchema {
  name: string;
  zod: z.ZodType<unknown>;
}

export interface LlmRequest {
  /** 调用方节点名：路由、观测与降级都按它区分 */
  node: string;
  messages: LlmMessage[];
  tools?: LlmToolSchema[];
  schema?: LlmSchema;
  temperature?: number;
  maxTokens?: number;
}

export interface LlmUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface LlmResponse {
  model: string;
  content: string | null;
  toolCalls: LlmToolCall[];
  usage: LlmUsage;
  finishReason: string;
  latencyMs: number;
}

export interface LlmClient {
  readonly id: string;
  readonly supportsTools: boolean;
  chat(request: LlmRequest, tracer: Tracer): Promise<LlmResponse>;
}

export type LlmErrorKind =
  | 'auth'
  | 'rate_limit'
  | 'timeout'
  | 'network'
  | 'server'
  | 'invalid_response';

export class LlmError extends Error {
  constructor(
    readonly kind: LlmErrorKind,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'LlmError';
  }
}

export const EMPTY_USAGE: LlmUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
