import type { LlmMessage } from '../llm/types.js';

export type Summarizer = (messages: LlmMessage[]) => string;

/** 缺省摘要器：抽取式，不调用模型，保证上下文压缩是确定性的。 */
export const extractiveSummarizer: Summarizer = (messages) => {
  const buyer = messages
    .filter((message) => message.role === 'user')
    .map((message) => message.content.replace(/\s+/g, ' ').slice(0, 60));
  const tools = [...new Set(messages.filter((m) => m.role === 'tool' && m.name).map((m) => m.name))];
  const parts = [`买家诉求：${buyer.join(' / ') || '无'}`];
  if (tools.length > 0) parts.push(`已调用工具：${tools.join('、')}`);
  return parts.join('；');
};

/**
 * 短期记忆：滑动窗口 + 摘要。超出预算时把最旧的一批消息压成一条摘要，
 * 保证送进模型的上下文长度可控，同时不丢关键诉求。
 */
export class ShortTermMemory {
  private readonly messages: LlmMessage[] = [];
  private summary: string | null = null;
  private dropped = 0;

  constructor(
    private readonly maxMessages = 14,
    private readonly maxChars = 8000,
  ) {}

  append(message: LlmMessage): void {
    this.messages.push(message);
    if (this.messages.length > this.maxMessages || this.chars() > this.maxChars) {
      this.compact(extractiveSummarizer);
    }
  }

  /** 把最旧的一半压成摘要；摘要本身不计入窗口。 */
  compact(summarize: Summarizer): void {
    if (this.messages.length <= 2) return;
    const cut = Math.ceil(this.messages.length / 2);
    const older = this.messages.splice(0, cut);
    this.dropped += older.length;
    const next = summarize(older);
    this.summary = this.summary ? `${this.summary}；${next}` : next;
  }

  private chars(): number {
    return this.messages.reduce((total, message) => total + message.content.length, 0);
  }

  /** 送进模型的视图：摘要在前，窗口在后。 */
  view(): LlmMessage[] {
    const prefix: LlmMessage[] = this.summary
      ? [{ role: 'system', content: `【历史摘要】${this.summary}` }]
      : [];
    return [...prefix, ...this.messages];
  }

  all(): LlmMessage[] {
    return [...this.messages];
  }

  stats(): { kept: number; dropped: number; summarized: boolean } {
    return { kept: this.messages.length, dropped: this.dropped, summarized: this.summary !== null };
  }
}

interface CacheEntry {
  value: unknown;
  expiresAt: number;
}

/**
 * 长期记忆：店铺政策与额度账本这类跨轮次稳定的事实。
 * 带 TTL 与显式失效，避免账本变更后继续用旧额度做判断。
 */
export class LongTermMemory {
  private readonly cache = new Map<string, CacheEntry>();

  get<T>(key: string): T | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return undefined;
    }
    return entry.value as T;
  }

  set(key: string, value: unknown, ttlMs: number): void {
    this.cache.set(key, { value, expiresAt: Date.now() + ttlMs });
  }

  invalidate(prefix: string): void {
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(prefix)) this.cache.delete(key);
    }
  }

  size(): number {
    return this.cache.size;
  }
}
