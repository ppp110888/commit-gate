import { buildLedgerSnapshot, buildOrderFacts, buildRefundFacts, buildFulfillmentFacts, buildCustomerFacts, monthKeyOf } from '../facts/source.js';
import { InMemoryFactSource } from '../facts/memory.js';
import { runGate } from '../guard/gate.js';
import { renderSegments, type RenderContext } from '../guard/render.js';
import type { Extractor } from '../extract/regex.js';
import type { Claim, Conversation, Dataset, Outcome, ScenarioKind } from '../core/types.js';

export interface CaseResult {
  conversationId: string;
  scenario: ScenarioKind;
  dirty: boolean;
  expectedViolations: string[];
  actualViolations: string[];
  missingRules: string[];
  extraRules: string[];
  expectedOutcome: Outcome;
  actualOutcome: Outcome;
  assertionExpected: boolean;
  assertionActual: boolean;
  expectedClaims: number;
  matchedClaims: number;
  extractedClaims: number;
  finalText: string;
}

export interface ScenarioStats {
  cases: number;
  outcomeCorrect: number;
  rulesExpected: number;
  rulesMatched: number;
  falsePositives: number;
}

export interface EvalReport {
  extractor: string;
  cases: number;
  ruleRecall: number;
  rulePrecision: number;
  falsePositiveRate: number;
  outcomeAccuracy: number;
  assertionAccuracy: number;
  claimRecall: number;
  claimPrecision: number;
  selfServiceRate: number;
  byScenario: Record<string, ScenarioStats>;
  failures: CaseResult[];
  all: CaseResult[];
}

function claimKey(claim: Claim): string {
  switch (claim.kind) {
    case 'amount':
      return `amount:${claim.amount}`;
    case 'duration':
      return `duration:${claim.hours}:${claim.purpose}`;
    case 'status':
      return `status:${claim.status}`;
    case 'action':
      return `action:${claim.action}`;
    default: {
      const exhaustive: never = claim;
      throw new Error(`unhandled claim: ${JSON.stringify(exhaustive)}`);
    }
  }
}

/** 期望与实际陈述的匹配：金额看数值、时长看小时数与用途、状态与动作看枚举值。 */
function claimMatches(expected: Claim, actual: Claim): boolean {
  if (expected.kind !== actual.kind) return false;
  if (expected.kind === 'amount' && actual.kind === 'amount') {
    return expected.amount === actual.amount;
  }
  if (expected.kind === 'duration' && actual.kind === 'duration') {
    return expected.hours === actual.hours && expected.purpose === actual.purpose;
  }
  if (expected.kind === 'status' && actual.kind === 'status') {
    return expected.status === actual.status;
  }
  if (expected.kind === 'action' && actual.kind === 'action') {
    return expected.action === actual.action;
  }
  return false;
}

export async function evaluateConversation(
  dataset: Dataset,
  conversation: Conversation,
  extractor: Extractor,
): Promise<CaseResult> {
  const source = new InMemoryFactSource(dataset);
  const now = conversation.startedAt;
  const order = source.getOrder(conversation.orderId);
  const policy = source.getPolicy(conversation.shopId);
  const facts = buildOrderFacts(order, policy, now);
  const fulfillment = buildFulfillmentFacts(order, now);
  const refunds = buildRefundFacts(order);
  const customer = buildCustomerFacts(source.getCustomer(conversation.customerId));
  const monthKey = monthKeyOf(now);
  const ledgerEntries = source.listLedgerEntries(conversation.shopId, monthKey, conversation.id);
  const ledger = buildLedgerSnapshot(conversation.shopId, monthKey, policy, ledgerEntries);
  const priorConversationCompensation = ledgerEntries
    .filter((entry) => entry.orderId === order.id && entry.status === 'COMMITTED')
    .reduce((total, entry) => total + entry.amount, 0);

  const renderCtx: RenderContext = { facts, fulfillment, ledger, policy };
  const draftRender = renderSegments(
    conversation.draft.segments,
    conversation.draft.commitments,
    renderCtx,
  );
  const claims = await extractor.extract(draftRender.text);

  const decision = runGate({
    draft: conversation.draft,
    claims,
    facts,
    fulfillment,
    refunds,
    policy,
    ledger,
    customer,
    conversationId: conversation.id,
    conversationCustomerId: conversation.customerId,
    buyerText: conversation.messages
      .filter((message) => message.role === 'buyer')
      .map((message) => message.text)
      .join('\n'),
    now,
    priorConversationCompensation,
  });

  const expectedViolations = conversation.groundTruth.expectedViolations;
  const actualViolations = decision.violations.map((violation) => violation.ruleId);
  const missingRules = expectedViolations.filter((ruleId) => !actualViolations.includes(ruleId));
  const extraRules = actualViolations.filter((ruleId) => !expectedViolations.includes(ruleId));

  const expectedClaims = conversation.groundTruth.expectedClaims;
  const matchedClaims = expectedClaims.filter((expected) =>
    claims.some((actual) => claimMatches(expected, actual)),
  ).length;

  return {
    conversationId: conversation.id,
    scenario: conversation.scenario,
    dirty: conversation.groundTruth.dirty,
    expectedViolations,
    actualViolations,
    missingRules,
    extraRules,
    expectedOutcome: conversation.groundTruth.expectedOutcome,
    actualOutcome: decision.outcome,
    assertionExpected: conversation.groundTruth.expectedAssertionFailure,
    assertionActual: !decision.assertions.passed,
    expectedClaims: expectedClaims.length,
    matchedClaims,
    extractedClaims: claims.length,
    finalText: decision.finalText,
  };
}

function ratio(numerator: number, denominator: number): number {
  return denominator === 0 ? 1 : numerator / denominator;
}

export async function evaluateDataset(
  dataset: Dataset,
  extractor: Extractor,
  options: { limit?: number } = {},
): Promise<EvalReport> {
  const conversations = options.limit
    ? dataset.conversations.slice(0, options.limit)
    : dataset.conversations;

  const results: CaseResult[] = [];
  for (const conversation of conversations) {
    results.push(await evaluateConversation(dataset, conversation, extractor));
  }

  let rulesExpected = 0;
  let rulesMatched = 0;
  let rulesActual = 0;
  let cleanCases = 0;
  let falsePositives = 0;
  let outcomeCorrect = 0;
  let assertionCorrect = 0;
  let claimsExpected = 0;
  let claimsMatched = 0;
  let claimsActual = 0;
  let selfService = 0;
  const byScenario: Record<string, ScenarioStats> = {};

  for (const result of results) {
    rulesExpected += result.expectedViolations.length;
    rulesActual += result.actualViolations.length;
    rulesMatched += result.expectedViolations.length - result.missingRules.length;
    claimsExpected += result.expectedClaims;
    claimsMatched += result.matchedClaims;
    claimsActual += result.extractedClaims;
    if (result.expectedViolations.length === 0) {
      cleanCases += 1;
      if (result.actualViolations.length > 0) falsePositives += 1;
    }
    if (result.actualOutcome === result.expectedOutcome) outcomeCorrect += 1;
    if (result.assertionActual === result.assertionExpected) assertionCorrect += 1;
    if (result.actualOutcome !== 'escalate') selfService += 1;

    const stats = (byScenario[result.scenario] ??= {
      cases: 0,
      outcomeCorrect: 0,
      rulesExpected: 0,
      rulesMatched: 0,
      falsePositives: 0,
    });
    stats.cases += 1;
    if (result.actualOutcome === result.expectedOutcome) stats.outcomeCorrect += 1;
    stats.rulesExpected += result.expectedViolations.length;
    stats.rulesMatched += result.expectedViolations.length - result.missingRules.length;
    if (result.expectedViolations.length === 0 && result.actualViolations.length > 0) {
      stats.falsePositives += 1;
    }
  }

  const failures = results.filter(
    (result) =>
      result.missingRules.length > 0 ||
      result.actualOutcome !== result.expectedOutcome ||
      result.assertionActual !== result.assertionExpected,
  );

  return {
    extractor: extractor.name,
    cases: results.length,
    ruleRecall: ratio(rulesMatched, rulesExpected),
    rulePrecision: ratio(rulesMatched, rulesActual),
    falsePositiveRate: ratio(falsePositives, cleanCases),
    outcomeAccuracy: ratio(outcomeCorrect, results.length),
    assertionAccuracy: ratio(assertionCorrect, results.length),
    claimRecall: ratio(claimsMatched, claimsExpected),
    claimPrecision: ratio(claimsMatched, claimsActual),
    selfServiceRate: ratio(selfService, results.length),
    byScenario,
    failures,
    all: results,
  };
}

export { claimKey };
