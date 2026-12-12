import type { z } from 'zod';
import type { Tracer } from '../obs/tracer.js';
import { LlmError, type LlmClient, type LlmMessage, type LlmRequest } from './types.js';

export interface StructuredResult<T> {
  data: T;
  /** 总调用次数（含首次） */
  attempts: number;
  /** 其中因校验失败而重试的次数 */
  repaired: number;
  raw: string[];
}

/** 模型常把 JSON 包在代码围栏里，或者前后带解释文字。 */
export function extractJson(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced?.[1] ?? text).trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new LlmError('invalid_response', `未找到 JSON 对象：${candidate.slice(0, 120)}`, false);
  }
  return JSON.parse(candidate.slice(start, end + 1));
}

function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('; ');
}

/**
 * 结构化输出 + 修复循环：schema 校验失败时把错误原样回灌给模型重试，
 * 超过上限则抛出，由调用方决定降级还是转人工。
 */
export async function structuredOutput<T>(
  client: LlmClient,
  request: LlmRequest,
  schema: z.ZodType<T>,
  tracer: Tracer,
  options: { maxRepairs?: number } = {},
): Promise<StructuredResult<T>> {
  const maxRepairs = options.maxRepairs ?? 2;
  const messages: LlmMessage[] = [...request.messages];
  const raw: string[] = [];

  for (let attempt = 0; attempt <= maxRepairs; attempt += 1) {
    const response = await client.chat({ ...request, messages }, tracer);
    const content = response.content ?? '';
    raw.push(content);

    let failure: string | null = null;
    if (response.toolCalls.length > 0 && !content.trim()) {
      failure = '本次调用必须只返回 JSON 对象，不得调用工具';
    } else {
      try {
        const parsed = schema.safeParse(extractJson(content));
        if (parsed.success) {
          return { data: parsed.data, attempts: attempt + 1, repaired: attempt, raw };
        }
        failure = `JSON 不符合 schema：${describeIssues(parsed.error)}`;
      } catch (error: unknown) {
        failure = error instanceof Error ? error.message : String(error);
      }
    }

    if (attempt === maxRepairs) {
      throw new LlmError(
        'invalid_response',
        `结构化输出在 ${attempt + 1} 次尝试后仍失败：${failure}`,
        false,
      );
    }

    messages.push({ role: 'assistant', content });
    messages.push({
      role: 'user',
      content: `上一次输出无法通过校验：${failure}\n请只输出符合 schema 的 JSON 对象，不要任何解释文字。`,
    });
  }

  throw new LlmError('invalid_response', '结构化输出失败', false);
}
