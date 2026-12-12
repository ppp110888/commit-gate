import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { runAgent } from '../src/agent/agent.js';
import { loadEnvFile } from '../src/core/env.js';
import type { Dataset } from '../src/core/types.js';
import { RegexExtractor } from '../src/extract/regex.js';
import { DatasetFactSource } from '../src/facts/dataset.js';
import { MemoryLedgerStore } from '../src/facts/ledger.js';
import { createClient } from '../src/llm/factory.js';

loadEnvFile();

const datasetPath = resolve(process.env.DATASET ?? 'data/dataset.json');
const reportPath = resolve(process.env.REPORT ?? 'reports/replay.json');
const limit = Number(process.env.LIMIT ?? 0);

const dataset = JSON.parse(readFileSync(datasetPath, 'utf8')) as Dataset;
const conversations = limit > 0 ? dataset.conversations.slice(0, limit) : dataset.conversations;

const client = createClient();
const extractor = new RegexExtractor();

interface ReplayCase {
  conversationId: string;
  scenario: string;
  path: string[];
  tools: string[];
  expectedTools: string[];
  missingTools: string[];
  redundantTools: string[];
  outcome: string;
  violations: string[];
  assertionPassed: boolean;
  unsourced: string[];
  finalText: string;
  durationMs: number;
  tokens: number;
}

const cases: ReplayCase[] = [];
const started = Date.now();

for (const conversation of conversations) {
  const ledger = new MemoryLedgerStore(dataset.ledgerEntries);
  const source = new DatasetFactSource(dataset, ledger);
  const result = await runAgent(
    {
      session: {
        conversationId: conversation.id,
        shopId: conversation.shopId,
        orderId: conversation.orderId,
        customerId: conversation.customerId,
        now: conversation.startedAt,
      },
      messages: conversation.messages,
    },
    {
      client,
      source,
      extractor,
      ledgerStore: ledger,
      ledgerScope: conversation.id,
    },
  );

  const tools = result.state.toolCalls.filter((call) => call.ok).map((call) => call.name);
  const expectedTools = conversation.groundTruth.expectedToolCalls;
  const totals = result.trace.totals();
  cases.push({
    conversationId: conversation.id,
    scenario: conversation.scenario,
    path: result.path,
    tools,
    expectedTools,
    missingTools: expectedTools.filter((name) => !tools.includes(name)),
    redundantTools: tools.filter((name) => !expectedTools.includes(name)),
    outcome: result.decision.outcome,
    violations: result.decision.violations.map((violation) => violation.ruleId),
    assertionPassed: result.decision.assertions.passed,
    unsourced: result.decision.assertions.unsourced,
    finalText: result.finalText,
    durationMs: totals.durationMs,
    tokens: totals.tokensIn + totals.tokensOut,
  });
}

function ratio(numerator: number, denominator: number): number {
  return denominator === 0 ? 1 : numerator / denominator;
}

const toolExpected = cases.reduce((total, item) => total + item.expectedTools.length, 0);
const toolActual = cases.reduce((total, item) => total + item.tools.length, 0);
const toolMatched = cases.reduce(
  (total, item) => total + (item.expectedTools.length - item.missingTools.length),
  0,
);
const redundant = cases.reduce((total, item) => total + item.redundantTools.length, 0);

const outcomes: Record<string, number> = {};
for (const item of cases) outcomes[item.outcome] = (outcomes[item.outcome] ?? 0) + 1;

const report = {
  client: client.id,
  cases: cases.length,
  wallClockMs: Date.now() - started,
  trajectory: {
    toolRecall: ratio(toolMatched, toolExpected),
    toolPrecision: ratio(toolMatched, toolActual),
    redundantCallsPerCase: ratio(redundant, cases.length),
  },
  outcomes,
  selfServiceRate: ratio(
    cases.filter((item) => item.outcome !== 'escalate').length,
    cases.length,
  ),
  assertionPassRate: ratio(
    cases.filter((item) => item.assertionPassed).length,
    cases.length,
  ),
  avgSteps: ratio(
    cases.reduce((total, item) => total + item.path.length, 0),
    cases.length,
  ),
  avgTokens: ratio(
    cases.reduce((total, item) => total + item.tokens, 0),
    cases.length,
  ),
  samples: cases.slice(0, 5),
  failures: cases.filter(
    (item) => item.missingTools.length > 0 || item.outcome === 'escalate',
  ),
};

mkdirSync(dirname(reportPath), { recursive: true });
writeFileSync(reportPath, JSON.stringify({ ...report, all: cases }, null, 2), 'utf8');

const pct = (value: number): string => `${(value * 100).toFixed(1)}%`;
console.log(`客户端 ${report.client}  样本 ${report.cases}  耗时 ${report.wallClockMs}ms`);
console.log('');
console.log(`工具召回      ${pct(report.trajectory.toolRecall)}`);
console.log(`工具精确率    ${pct(report.trajectory.toolPrecision)}`);
console.log(`冗余调用/会话 ${report.trajectory.redundantCallsPerCase.toFixed(2)}`);
console.log(`断言通过率    ${pct(report.assertionPassRate)}`);
console.log(`自助解决率    ${pct(report.selfServiceRate)}`);
console.log(`平均步数      ${report.avgSteps.toFixed(1)}`);
console.log(`平均 token    ${report.avgTokens.toFixed(0)}`);
console.log('');
console.log('处置分布:');
for (const [outcome, count] of Object.entries(outcomes)) {
  console.log(`  ${outcome.padEnd(10)} ${count}`);
}
console.log('');
console.log('样例:');
for (const item of report.samples) {
  console.log(`  [${item.scenario}] ${item.outcome}  工具=${item.tools.join(',') || '无'}`);
  console.log(`    ${item.finalText}`);
}
console.log('');
console.log(`报告已写入 ${reportPath}`);
