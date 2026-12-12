import type { Claim } from '../core/types.js';
import type { Extractor } from '../extract/regex.js';
import type { Tracer } from '../obs/tracer.js';
import { assertNumbers } from './assertions.js';
import type { ValueSpan } from './render.js';

export interface SentenceSpan {
  text: string;
  start: number;
  end: number;
}

export interface SentenceAudit {
  text: string;
  numbers: { raw: string; source: string | null }[];
  unsourced: string[];
  claims: Claim[];
}

export function splitSentences(text: string): SentenceSpan[] {
  const spans: SentenceSpan[] = [];
  for (const match of text.matchAll(/[^。！？!?\n]+[。！？!?\n]?/g)) {
    const raw = match[0];
    if (!raw.trim()) continue;
    const start = match.index ?? 0;
    spans.push({ text: raw, start, end: start + raw.length });
  }
  return spans;
}

/**
 * 逐句审计：把成稿拆成句子，逐句给出数字来源与抽取出的陈述。
 * 用于看板展示「这句话里的数字从哪来」，也用于流式输出前的逐句放行。
 */
export async function auditSentences(
  text: string,
  valueSpans: readonly ValueSpan[],
  extractor: Extractor,
  tracer?: Tracer,
): Promise<SentenceAudit[]> {
  const audits: SentenceAudit[] = [];
  for (const sentence of splitSentences(text)) {
    const local = valueSpans
      .filter((span) => span.start >= sentence.start && span.end <= sentence.end)
      .map((span) => ({
        ...span,
        start: span.start - sentence.start,
        end: span.end - sentence.start,
      }));
    const assertion = assertNumbers(sentence.text, local);
    audits.push({
      text: sentence.text,
      numbers: assertion.numbersInText,
      unsourced: assertion.unsourced,
      claims: await extractor.extract(sentence.text, tracer),
    });
  }
  return audits;
}
