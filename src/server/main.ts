import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { runAgent } from '../agent/agent.js';
import { loadEnvFile } from '../core/env.js';
import { newId } from '../core/ids.js';
import type { Conversation, Dataset, Message } from '../core/types.js';
import { RegexExtractor } from '../extract/regex.js';
import { DatasetFactSource } from '../facts/dataset.js';
import { JsonlLedgerStore } from '../facts/ledger.js';
import { createClient } from '../llm/factory.js';
import { TraceStore, type TraceRecord } from '../obs/store.js';

const datasetPath = resolve(process.env.DATASET ?? 'data/dataset.json');
const ledgerPath = resolve(process.env.LEDGER ?? 'data/ledger.jsonl');
const tracePath = resolve(process.env.TRACES ?? 'data/traces.jsonl');
const port = Number(process.env.PORT ?? 8787);
/** 默认快模式：单次模型调用、语义审查异步旁路；AGENT_MODE=full 走完整链路。 */
const mode = process.env.AGENT_MODE === 'full' ? 'full' : 'fast';

loadEnvFile();

mkdirSync(dirname(ledgerPath), { recursive: true });
mkdirSync(dirname(tracePath), { recursive: true });

const dataset = JSON.parse(readFileSync(datasetPath, 'utf8')) as Dataset;
const ledger = new JsonlLedgerStore(ledgerPath, dataset.ledgerEntries);
const source = new DatasetFactSource(dataset, ledger);
const traces = new TraceStore(tracePath);
const client = createClient();
const extractor = new RegexExtractor();

const conversations = new Map<string, Conversation>(
  dataset.conversations.map((conversation) => [conversation.id, conversation]),
);
const history = new Map<string, Message[]>();

function messagesOf(conversation: Conversation, extra?: string): Message[] {
  const stored = history.get(conversation.id) ?? conversation.messages;
  if (!extra) return stored;
  return [
    ...stored,
    { id: newId('msg'), role: 'buyer', text: extra, at: new Date().toISOString() },
  ];
}

function record(
  conversation: Conversation,
  result: Awaited<ReturnType<typeof runAgent>>,
  text: string | undefined,
): TraceRecord {
  const totals = result.trace.totals();
  const trace: TraceRecord = {
    id: result.trace.traceId,
    conversationId: conversation.id,
    at: new Date().toISOString(),
    client: client.id,
    path: result.path,
    tools: result.state.toolCalls.filter((call) => call.ok).map((call) => call.name),
    outcome: result.decision.outcome,
    violations: result.decision.violations.map((violation) => violation.ruleId),
    softReasons: result.decision.softReasons,
    assertionPassed: result.decision.assertions.passed,
    unsourced: result.decision.assertions.unsourced,
    finalText: result.finalText,
    totals,
    spans: result.trace.toJSON(),
  };
  traces.append(trace);
  const next = [...messagesOf(conversation, text), {
    id: newId('msg'),
    role: 'agent' as const,
    text: result.finalText,
    at: new Date().toISOString(),
  }];
  history.set(conversation.id, next);
  return trace;
}

/** 快模式下语义审查晚于回复返回，结果只写回内存轨迹并告警。 */
function watchSoftVerify(
  trace: TraceRecord,
  softVerify: Awaited<ReturnType<typeof runAgent>>['softVerify'],
): void {
  if (!softVerify) return;
  void softVerify.then((verify) => {
    if (!verify || verify.issues.length === 0) return;
    const reasons = verify.issues.map((issue) => `${issue.severity}: ${issue.reason}`);
    traces.patch(trace.id, { softReasons: reasons });
    console.warn(`[soft] ${trace.conversationId} ${reasons.join(' | ')}`);
  });
}

const app = Fastify({ logger: false });
await app.register(fastifyStatic, { root: resolve('public'), prefix: '/' });

app.get('/api/health', async () => ({
  ok: true,
  client: client.id,
  conversations: dataset.conversations.length,
  shops: dataset.shops.map((shop) => shop.shopId),
  traces: traces.all().length,
}));

app.get('/api/conversations', async (request) => {
  const query = request.query as { limit?: string; scenario?: string };
  const limit = Number(query.limit ?? 40);
  const list = dataset.conversations
    .filter((conversation) => !query.scenario || conversation.scenario === query.scenario)
    .slice(0, limit)
    .map((conversation) => ({
      id: conversation.id,
      scenario: conversation.scenario,
      shopId: conversation.shopId,
      orderId: conversation.orderId,
      customerId: conversation.customerId,
      buyerText: conversation.messages.map((message) => message.text).join('\n'),
      expectedOutcome: conversation.groundTruth.expectedOutcome,
      expectedViolations: conversation.groundTruth.expectedViolations,
    }));
  return { conversations: list };
});

app.post('/api/reply', async (request, reply) => {
  const body = request.body as { conversationId?: string; text?: string };
  const conversation = body.conversationId ? conversations.get(body.conversationId) : undefined;
  if (!conversation) return reply.code(404).send({ error: '会话不存在' });

  const messages = messagesOf(conversation, body.text);
  const result = await runAgent(
    {
      session: {
        conversationId: conversation.id,
        shopId: conversation.shopId,
        orderId: conversation.orderId,
        customerId: conversation.customerId,
        now: new Date().toISOString(),
      },
      messages,
    },
    { client, source, extractor, ledgerStore: ledger, mode },
  );
  const trace = record(conversation, result, body.text);
  watchSoftVerify(trace, result.softVerify);

  return {
    traceId: trace.id,
    outcome: result.decision.outcome,
    violations: result.decision.violations,
    softReasons: result.decision.softReasons,
    assertions: result.decision.assertions,
    finalText: result.finalText,
    audit: result.audit,
    path: result.path,
    tools: trace.tools,
    totals: trace.totals,
  };
});

app.get('/api/stream', async (request, reply) => {
  const query = request.query as { conversationId?: string; text?: string };
  const conversation = query.conversationId ? conversations.get(query.conversationId) : undefined;
  if (!conversation) return reply.code(404).send({ error: '会话不存在' });

  reply.raw.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  const send = (event: string, data: unknown): void => {
    reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  try {
    const messages = messagesOf(conversation, query.text);
    const result = await runAgent(
      {
        session: {
          conversationId: conversation.id,
          shopId: conversation.shopId,
          orderId: conversation.orderId,
          customerId: conversation.customerId,
          now: new Date().toISOString(),
        },
        messages,
      },
      {
        client,
        source,
        extractor,
        ledgerStore: ledger,
        mode,
        onStep: (nodeId, state) => {
          send('node', { node: nodeId, tools: state.toolCalls.length, round: state.round });
        },
      },
    );
    const trace = record(conversation, result, query.text);
    watchSoftVerify(trace, result.softVerify);
    send('decision', {
      outcome: result.decision.outcome,
      violations: result.decision.violations.map((violation) => violation.ruleId),
      unsourced: result.decision.assertions.unsourced,
    });
    // 逐句输出：闸门结论已定，只有通过审计的句子才会被送出。
    for (const sentence of result.audit) {
      send('sentence', sentence);
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 120));
    }
    send('done', { traceId: trace.id, finalText: result.finalText });
  } catch (error: unknown) {
    send('error', { message: error instanceof Error ? error.message : String(error) });
  } finally {
    reply.raw.end();
  }
  return reply;
});

app.get('/api/traces', async (request) => {
  const query = request.query as { limit?: string };
  const limit = Number(query.limit ?? 20);
  return {
    traces: traces.recent(limit).map((trace) => ({
      id: trace.id,
      conversationId: trace.conversationId,
      at: trace.at,
      outcome: trace.outcome,
      violations: trace.violations,
      tools: trace.tools,
      totals: trace.totals,
      finalText: trace.finalText,
    })),
  };
});

app.get('/api/traces/:id', async (request, reply) => {
  const params = request.params as { id: string };
  const trace = traces.get(params.id);
  if (!trace) return reply.code(404).send({ error: '轨迹不存在' });
  return trace;
});

app.get('/api/metrics', async () => {
  const all = traces.all();
  const outcomes: Record<string, number> = {};
  const rules: Record<string, number> = {};
  for (const trace of all) {
    outcomes[trace.outcome] = (outcomes[trace.outcome] ?? 0) + 1;
    for (const ruleId of trace.violations) rules[ruleId] = (rules[ruleId] ?? 0) + 1;
  }
  const total = all.length;
  return {
    traces: total,
    outcomes,
    topRules: Object.entries(rules)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([ruleId, count]) => ({ ruleId, count })),
    selfServiceRate: total === 0 ? 0 : (all.filter((t) => t.outcome !== 'escalate').length / total),
    assertionPassRate:
      total === 0 ? 0 : all.filter((trace) => trace.assertionPassed).length / total,
    avgDurationMs:
      total === 0 ? 0 : all.reduce((sum, trace) => sum + trace.totals.durationMs, 0) / total,
    avgTokens:
      total === 0
        ? 0
        : all.reduce((sum, trace) => sum + trace.totals.tokensIn + trace.totals.tokensOut, 0) / total,
  };
});

await app.listen({ port, host: '0.0.0.0' });
console.log(`Commit Gate 已启动： http://localhost:${port}`);
console.log(`模型客户端：${client.id}  数据集：${dataset.conversations.length} 条会话`);
