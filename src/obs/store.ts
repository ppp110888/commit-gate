import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import type { Span } from './tracer.js';

export interface TraceRecord {
  id: string;
  conversationId: string;
  at: string;
  client: string;
  path: string[];
  tools: string[];
  outcome: string;
  violations: string[];
  softReasons: string[];
  assertionPassed: boolean;
  unsourced: string[];
  finalText: string;
  totals: { llmCalls: number; toolCalls: number; tokensIn: number; tokensOut: number; durationMs: number };
  spans: Span[];
}

/** 轨迹落盘：JSONL 追加，重启后仍可回放与统计。 */
export class TraceStore {
  private readonly records: TraceRecord[] = [];

  constructor(private readonly file: string) {
    if (!existsSync(file)) return;
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        this.records.push(JSON.parse(trimmed) as TraceRecord);
      } catch {
        // 损坏的行直接跳过，避免一条脏数据让整个看板起不来
      }
    }
  }

  append(record: TraceRecord): void {
    this.records.push(record);
    appendFileSync(this.file, `${JSON.stringify(record)}\n`, 'utf8');
  }

  recent(limit: number): TraceRecord[] {
    return this.records.slice(-limit).reverse();
  }

  get(id: string): TraceRecord | undefined {
    return this.records.find((record) => record.id === id);
  }

  /** 只更新内存里的记录：异步语义审查的结果晚于轨迹落盘，JSONL 保留发出时的快照。 */
  patch(id: string, patch: Partial<TraceRecord>): void {
    const record = this.records.find((item) => item.id === id);
    if (record) Object.assign(record, patch);
  }

  all(): TraceRecord[] {
    return [...this.records];
  }
}
