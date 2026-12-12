import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { RegexExtractor } from '../src/extract/regex.js';
import { evaluateDataset } from '../src/eval/harness.js';
import type { Dataset } from '../src/core/types.js';

const datasetPath = resolve(process.env.DATASET ?? 'data/dataset.json');
const reportPath = resolve(process.env.REPORT ?? 'reports/eval.json');
const limit = process.env.LIMIT ? Number(process.env.LIMIT) : undefined;

const dataset = JSON.parse(await readFile(datasetPath, 'utf8')) as Dataset;
const extractor = new RegexExtractor();

const started = Date.now();
const report = await evaluateDataset(dataset, extractor, { limit });
const elapsed = Date.now() - started;

const pct = (value: number): string => `${(value * 100).toFixed(1)}%`;

console.log(`数据集 ${datasetPath}`);
console.log(`抽取器 ${report.extractor}  样本 ${report.cases}  耗时 ${elapsed}ms\n`);
console.log(`规则召回      ${pct(report.ruleRecall)}   目标 ≥95%`);
console.log(`规则精确率    ${pct(report.rulePrecision)}`);
console.log(`误报率        ${pct(report.falsePositiveRate)}   目标 ≤5%`);
console.log(`处置准确率    ${pct(report.outcomeAccuracy)}`);
console.log(`断言准确率    ${pct(report.assertionAccuracy)}`);
console.log(`抽取召回      ${pct(report.claimRecall)}`);
console.log(`抽取精确率    ${pct(report.claimPrecision)}`);
console.log(`自助解决率    ${pct(report.selfServiceRate)}   目标 ≥55%`);

console.log('\n分场景:');
for (const [scenario, stats] of Object.entries(report.byScenario).sort(
  (a, b) => b[1].cases - a[1].cases,
)) {
  const outcome = pct(stats.outcomeCorrect / stats.cases);
  const recall = stats.rulesExpected === 0 ? '—' : pct(stats.rulesMatched / stats.rulesExpected);
  console.log(
    `  ${scenario.padEnd(34)} n=${String(stats.cases).padStart(4)}  处置=${outcome.padStart(6)}  规则召回=${recall.padStart(6)}  误报=${stats.falsePositives}`,
  );
}

const failures = report.failures.slice(0, 12);
if (failures.length > 0) {
  console.log(`\n失败样例（前 ${failures.length} / 共 ${report.failures.length}）:`);
  for (const failure of failures) {
    console.log(
      `  ${failure.conversationId} [${failure.scenario}] 期望=${failure.expectedOutcome} 实际=${failure.actualOutcome} 漏=${failure.missingRules.join(',') || '-'} 多=${failure.extraRules.join(',') || '-'} 断言期望=${failure.assertionExpected} 实际=${failure.assertionActual}`,
    );
  }
}

await mkdir(dirname(reportPath), { recursive: true });
await writeFile(
  reportPath,
  JSON.stringify({ ...report, failures: report.failures, all: undefined }, null, 2),
  'utf8',
);
console.log(`\n报告已写入 ${reportPath}`);
