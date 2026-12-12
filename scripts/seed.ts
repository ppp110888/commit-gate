import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { generateDataset } from '../src/data/synth.js';

const seed = process.env.SEED ?? 'commit-gate-2026-12-11';
const count = Number(process.env.COUNT ?? 1000);
const output = resolve(process.env.OUT ?? 'data/dataset.json');

const started = Date.now();
const dataset = generateDataset({ seed, conversations: count });
await mkdir(dirname(output), { recursive: true });
await writeFile(output, JSON.stringify(dataset, null, 2), 'utf8');

const byScenario = new Map<string, number>();
const byOutcome = new Map<string, number>();
const byViolation = new Map<string, number>();
let dirty = 0;
let assertionFailures = 0;

for (const conversation of dataset.conversations) {
  byScenario.set(conversation.scenario, (byScenario.get(conversation.scenario) ?? 0) + 1);
  const outcome = conversation.groundTruth.expectedOutcome;
  byOutcome.set(outcome, (byOutcome.get(outcome) ?? 0) + 1);
  for (const ruleId of conversation.groundTruth.expectedViolations) {
    byViolation.set(ruleId, (byViolation.get(ruleId) ?? 0) + 1);
  }
  if (conversation.groundTruth.dirty) dirty += 1;
  if (conversation.groundTruth.expectedAssertionFailure) assertionFailures += 1;
}

const sorted = (map: Map<string, number>): string =>
  [...map.entries()].sort((a, b) => b[1] - a[1]).map(([key, value]) => `  ${key.padEnd(34)} ${value}`).join('\n');

console.log(
  `seed=${seed} 目标=${count} 实际=${dataset.conversations.length}  耗时=${Date.now() - started}ms`,
);
console.log(`订单=${dataset.orders.length} 买家=${dataset.customers.length} 账本条目=${dataset.ledgerEntries.length}`);
console.log(`脏数据=${dirty}  断言应失败=${assertionFailures}`);
console.log('\n场景分布:\n' + sorted(byScenario));
console.log('\n预期处置:\n' + sorted(byOutcome));
console.log('\n预期违规规则:\n' + sorted(byViolation));
console.log(`\n已写入 ${output}`);
