import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import type { LedgerEntry } from '../core/types.js';

export interface LedgerStore {
  list(shopId: string, monthKey: string, scope?: string): LedgerEntry[];
  append(entry: LedgerEntry): void;
}

function matches(entry: LedgerEntry, shopId: string, monthKey: string, scope?: string): boolean {
  return (
    entry.shopId === shopId &&
    entry.monthKey === monthKey &&
    (scope === undefined || entry.conversationId === scope)
  );
}

export class MemoryLedgerStore implements LedgerStore {
  private readonly entries: LedgerEntry[];

  constructor(seed: readonly LedgerEntry[] = []) {
    this.entries = [...seed];
  }

  list(shopId: string, monthKey: string, scope?: string): LedgerEntry[] {
    return this.entries.filter((entry) => matches(entry, shopId, monthKey, scope));
  }

  append(entry: LedgerEntry): void {
    this.entries.push(entry);
  }

  all(): LedgerEntry[] {
    return [...this.entries];
  }
}

/**
 * 追加式账本：只有运行期产生的条目落盘，合成数据集里的历史条目只在内存里。
 * 重启不会重复写入种子数据，冻结与提交记录则跨进程保留。
 */
export class JsonlLedgerStore implements LedgerStore {
  private readonly entries: LedgerEntry[];

  constructor(
    private readonly file: string,
    seed: readonly LedgerEntry[] = [],
  ) {
    const persisted: LedgerEntry[] = [];
    if (existsSync(file)) {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        persisted.push(JSON.parse(trimmed) as LedgerEntry);
      }
    }
    this.entries = [...seed, ...persisted];
  }

  list(shopId: string, monthKey: string, scope?: string): LedgerEntry[] {
    return this.entries.filter((entry) => matches(entry, shopId, monthKey, scope));
  }

  append(entry: LedgerEntry): void {
    this.entries.push(entry);
    appendFileSync(this.file, `${JSON.stringify(entry)}\n`, 'utf8');
  }

  all(): LedgerEntry[] {
    return [...this.entries];
  }
}
