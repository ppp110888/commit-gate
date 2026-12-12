export type SpanKind = 'agent' | 'tool' | 'llm' | 'guard' | 'render' | 'memory';

export interface Span {
  id: string;
  traceId: string;
  parentId: string | null;
  kind: SpanKind;
  name: string;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
  status: 'ok' | 'error' | 'running';
  attributes: Record<string, unknown>;
  error?: string;
}

let spanSeq = 0;

function nextSpanId(): string {
  spanSeq += 1;
  return `sp_${spanSeq.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * 轻量 span 树：agent / tool / llm / guard 各占一层，
 * 用于回放、看板与成本统计。字段命名对齐 OTel 习惯，便于以后导出。
 */
export class Tracer {
  readonly traceId: string;
  readonly spans: Span[] = [];
  private stack: Span[] = [];

  constructor(traceId: string) {
    this.traceId = traceId;
  }

  start(kind: SpanKind, name: string, attributes: Record<string, unknown> = {}): Span {
    const parent = this.stack[this.stack.length - 1] ?? null;
    const span: Span = {
      id: nextSpanId(),
      traceId: this.traceId,
      parentId: parent ? parent.id : null,
      kind,
      name,
      startedAt: Date.now(),
      endedAt: null,
      durationMs: null,
      status: 'running',
      attributes,
    };
    this.spans.push(span);
    this.stack.push(span);
    return span;
  }

  end(span: Span, attributes: Record<string, unknown> = {}): void {
    span.endedAt = Date.now();
    span.durationMs = span.endedAt - span.startedAt;
    span.attributes = { ...span.attributes, ...attributes };
    const idx = this.stack.lastIndexOf(span);
    if (idx >= 0) this.stack.splice(idx, 1);
  }

  fail(span: Span, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.end(span, { errorMessage: message });
    span.status = 'error';
    span.error = message;
  }

  /** span 未闭合时（异常路径）也能安全收尾。 */
  finishAll(): void {
    while (this.stack.length > 0) {
      const span = this.stack[this.stack.length - 1] as Span;
      this.end(span, { unfinished: true });
      span.status = 'error';
      span.error = span.error ?? 'span not closed';
    }
  }

  totals(): { llmCalls: number; toolCalls: number; tokensIn: number; tokensOut: number; durationMs: number } {
    let llmCalls = 0;
    let toolCalls = 0;
    let tokensIn = 0;
    let tokensOut = 0;
    let startedAt = Number.POSITIVE_INFINITY;
    let endedAt = 0;
    for (const span of this.spans) {
      if (span.kind === 'llm') {
        llmCalls += 1;
        tokensIn += Number(span.attributes.tokensIn ?? 0);
        tokensOut += Number(span.attributes.tokensOut ?? 0);
      }
      if (span.kind === 'tool') toolCalls += 1;
      // 父子 span 时间重叠，累加会把耗时翻倍；这里取首尾墙钟。
      startedAt = Math.min(startedAt, span.startedAt);
      endedAt = Math.max(endedAt, span.endedAt ?? span.startedAt);
    }
    const durationMs = this.spans.length === 0 ? 0 : endedAt - startedAt;
    return { llmCalls, toolCalls, tokensIn, tokensOut, durationMs };
  }

  toJSON(): Span[] {
    return this.spans;
  }
}
