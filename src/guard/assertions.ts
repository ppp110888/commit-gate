import type { AssertionResult } from '../core/types.js';
import type { ValueSpan } from './render.js';

const NUMBER_PATTERN = /[¥$]?\d+(?:\.\d+)?/g;

/**
 * 数字来源断言：成稿里的每一个数字都必须落在事实或已校验承诺渲染出的区间内。
 * 模型在 text / prefix / suffix 里自己写的数字一律判为无来源。
 */
export function assertNumbers(text: string, valueSpans: readonly ValueSpan[]): AssertionResult {
  const numbersInText: AssertionResult['numbersInText'] = [];
  const unsourced: string[] = [];

  for (const match of text.matchAll(NUMBER_PATTERN)) {
    const raw = match[0];
    const start = match.index ?? 0;
    const end = start + raw.length;
    const span = valueSpans.find((item) => start >= item.start && end <= item.end);
    numbersInText.push({ raw, source: span ? span.source : null });
    if (!span) unsourced.push(raw);
  }

  return { passed: unsourced.length === 0, numbersInText, unsourced };
}
