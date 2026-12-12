import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runAgent } from '../src/agent/agent.js';
import { loadEnvFile } from '../src/core/env.js';
import type { Conversation, Dataset } from '../src/core/types.js';
import { RegexExtractor } from '../src/extract/regex.js';
import { DatasetFactSource } from '../src/facts/dataset.js';
import { MemoryLedgerStore } from '../src/facts/ledger.js';
import { createClient } from '../src/llm/factory.js';

loadEnvFile();

if (process.env.LIVE !== '1') {
  console.error('该脚本会调用真实模型并消耗额度，确认要跑请加 LIVE=1（建议同时用 LIMIT 限制条数）。');
  process.exit(1);
}

const dataset = JSON.parse(readFileSync(resolve('data/dataset.json'), 'utf8')) as Dataset;
const mode = process.env.MODE ?? 'strong';
const limit = Number(process.env.LIMIT ?? 0);
const ids = (process.env.IDS ?? '').split(',').filter(Boolean);

const env: NodeJS.ProcessEnv = { ...process.env };
if (mode === 'flash') env.LLM_MODEL = env.LLM_MODEL_CHEAP;
if (mode === 'mix') env.LLM_MODEL_VERIFY = env.LLM_MODEL_CHEAP;
const client = createClient(env);
const extractor = new RegexExtractor();
const agentMode = process.env.AGENT_MODE === 'fast' ? 'fast' : 'full';

/** 按场景轮询抽样，保证各场景都有覆盖。 */
function stratified(count: number): Conversation[] {
  const buckets = new Map<string, Conversation[]>();
  for (const conversation of dataset.conversations) {
    const list = buckets.get(conversation.scenario) ?? [];
    list.push(conversation);
    buckets.set(conversation.scenario, list);
  }
  const picked: Conversation[] = [];
  let round = 0;
  while (picked.length < count) {
    let added = false;
    for (const list of buckets.values()) {
      const item = list[round];
      if (!item) continue;
      picked.push(item);
      added = true;
      if (picked.length >= count) break;
    }
    if (!added) break;
    round += 1;
  }
  return picked;
}

const targets =
  ids.length > 0
    ? ids
        .map((id) => dataset.conversations.find((item) => item.id === id))
        .filter((item): item is Conversation => Boolean(item))
    : limit > 0
      ? stratified(limit)
      : stratified(20);

console.log(`mode=${mode} client=${client.id} timeout=${env.LLM_TIMEOUT_MS} cases=${targets.length}`);

let correct = 0;
let selfService = 0;
let softTotal = 0;
let softTriggered = 0;
let asyncSoftTriggered = 0;
let assertionPassed = 0;
let repairCalls = 0;
let durationTotal = 0;
let tokensTotal = 0;
const outcomes: Record<string, number> = {};
const mismatches: unknown[] = [];

for (const conversation of targets) {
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
    { client, source, extractor, ledgerStore: ledger, ledgerScope: conversation.id, mode: agentMode },
  );
  const totals = result.trace.totals();
  const softVerify = await result.softVerify;
  const asyncSoft = softVerify?.issues.length ?? 0;
  const expected = conversation.groundTruth?.expectedOutcome;
  const outcome = result.decision.outcome;
  const isCorrect = expected === outcome;
  if (isCorrect) correct += 1;
  if (outcome !== 'escalate') selfService += 1;
  softTotal += result.decision.softReasons.length;
  if (result.decision.softReasons.length > 0) softTriggered += 1;
  if (asyncSoft > 0) asyncSoftTriggered += 1;
  if (result.decision.assertions.passed) assertionPassed += 1;
  repairCalls += Math.max(0, totals.llmCalls - (agentMode === 'fast' ? 1 : 4));
  durationTotal += totals.durationMs;
  tokensTotal += totals.tokensIn + totals.tokensOut;
  outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;

  const line = {
    id: conversation.id,
    scenario: conversation.scenario,
    expected,
    outcome,
    violations: result.decision.violations.map((violation) => violation.ruleId),
    soft: result.decision.softReasons.length,
    asyncSoft,
    assertions: result.decision.assertions.passed,
    llmCalls: totals.llmCalls,
    durationMs: totals.durationMs,
  };
  if (!isCorrect) mismatches.push(line);
  console.log(JSON.stringify(line));
}

const n = targets.length || 1;
console.log(
  JSON.stringify({
    summary: {
      mode,
      agentMode,
      cases: targets.length,
      // 真实模型生成的草稿与数据集草稿不同，期望处置只作参考。
      expectedMatch: Number((correct / n).toFixed(3)),
      selfServiceRate: Number((selfService / n).toFixed(3)),
      softTriggerRate: Number((softTriggered / n).toFixed(3)),
      asyncSoftTriggerRate: Number((asyncSoftTriggered / n).toFixed(3)),
      avgSoftReasons: Number((softTotal / n).toFixed(2)),
      assertionPassRate: Number((assertionPassed / n).toFixed(3)),
      repairCallsPerCase: Number((repairCalls / n).toFixed(2)),
      avgDurationMs: Math.round(durationTotal / n),
      avgTokens: Math.round(tokensTotal / n),
      outcomes,
      mismatches,
    },
  }),
);
