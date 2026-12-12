import { newId } from '../core/ids.js';
import type {
  AgentDraft,
  Claim,
  CustomerFacts,
  FulfillmentFacts,
  GateDecision,
  LedgerSnapshot,
  Message,
  OrderFacts,
  RefundFacts,
  ShopPolicy,
  SoftSignals,
} from '../core/types.js';
import type { Extractor } from '../extract/regex.js';
import { createFactTools, type ToolRegistry } from '../facts/tools.js';
import {
  buildCustomerFacts,
  buildFulfillmentFacts,
  buildLedgerSnapshot,
  buildOrderFacts,
  buildRefundFacts,
  monthKeyOf,
  type FactSource,
} from '../facts/source.js';
import type { LedgerStore } from '../facts/ledger.js';
import { escalateDecision, runGate } from '../guard/gate.js';
import { renderSegments } from '../guard/render.js';
import { auditSentences, type SentenceAudit } from '../guard/segments.js';
import type { LlmClient, LlmMessage, LlmToolCall } from '../llm/types.js';
import { structuredOutput } from '../llm/structured.js';
import { Tracer } from '../obs/tracer.js';
import { buildSystemPrompt, trimToBudget, type SessionContext } from './context.js';
import { END, StateGraph, type GraphNode, type NodeContext } from './graph.js';
import { LongTermMemory, ShortTermMemory } from './memory.js';
import {
  classificationSchema,
  composeSchema,
  draftSchema,
  verifySchema,
  type Classification,
  type ComposePayload,
  type DraftPayload,
  type VerifyResult,
} from './schemas.js';

export interface AgentState {
  session: SessionContext;
  memory: ShortTermMemory;
  classification: Classification | null;
  pendingToolCalls: LlmToolCall[];
  toolResults: Record<string, unknown>;
  toolCalls: { name: string; ok: boolean; attempts: number }[];
  round: number;
  draft: AgentDraft | null;
  draftRepairs: number;
  verify: VerifyResult | null;
  decision: GateDecision | null;
  finalText: string;
  audit: SentenceAudit[];
  degraded: string[];
}

export interface AgentOptions {
  client: LlmClient;
  source: FactSource;
  extractor: Extractor;
  /** 账本落盘；缺省则只返回冻结条目不持久化 */
  ledgerStore?: LedgerStore;
  /** 账本视图范围：回放合成数据时按会话隔离，线上留空取店铺全量 */
  ledgerScope?: string;
  /**
   * full：分类 → 选工具 → 草稿 → 语义审查，模型自主取数；
   * fast：事实由服务端取全，一次调用产出分类与草稿，语义审查异步旁路。
   */
  mode?: 'full' | 'fast';
  maxToolRounds?: number;
  maxRepairs?: number;
  /** 上下文预算（估算 token） */
  contextBudget?: number;
  longTerm?: LongTermMemory;
  signal?: AbortSignal;
  /** 每个节点执行完回调，供 SSE 推送进度 */
  onStep?: (nodeId: string, state: AgentState) => void | Promise<void>;
}

export interface AgentRunInput {
  session: SessionContext;
  messages: Message[];
}

export interface AgentRunResult {
  state: AgentState;
  decision: GateDecision;
  finalText: string;
  audit: SentenceAudit[];
  path: string[];
  trace: Tracer;
  /** fast 模式下语义审查在回复发出后异步进行，不阻塞返回 */
  softVerify?: Promise<VerifyResult | null>;
}

const FACT_VIEWS = ['get_order', 'get_fulfillment', 'get_refunds', 'get_policy', 'get_ledger', 'get_customer'] as const;

function asView<T>(results: Record<string, unknown>, name: string): T | null {
  const value = results[name];
  return value === undefined || value === null ? null : (value as T);
}

function hasAllFacts(state: AgentState): boolean {
  return FACT_VIEWS.every((name) => {
    const value = state.toolResults[name];
    return value !== undefined && value !== null;
  });
}

/**
 * 快模式注入提示前去掉包裹与退款明细：写草稿只需要汇总字段，
 * 明细留给闸门判断。JSON.stringify 会忽略 undefined，注入内容因此变短。
 */
function slimFacts(results: Record<string, unknown>): Record<string, unknown> {
  const slim = { ...results };
  const fulfillment = results.get_fulfillment;
  if (fulfillment && typeof fulfillment === 'object') {
    slim.get_fulfillment = { ...(fulfillment as Record<string, unknown>), fulfillments: undefined };
  }
  const refunds = results.get_refunds;
  if (refunds && typeof refunds === 'object') {
    slim.get_refunds = { ...(refunds as Record<string, unknown>), refunds: undefined };
  }
  return slim;
}

function toolContent(output: unknown, error: { type: string; message: string } | undefined): string {
  if (error) return JSON.stringify({ error: error.type, message: error.message });
  return JSON.stringify(output ?? null);
}

/**
 * 客服 agent：分类 → 计划/执行工具循环 → 草稿 → 语义审查 → 硬闸门 → 回复。
 * 编排是自研状态图，模型只负责意图、选工具与自然语言，数字一律由事实渲染。
 */
export function createAgentGraph(options: AgentOptions): StateGraph<AgentState> {
  const registry: ToolRegistry = createFactTools(options.source, {
    ledgerScope: options.ledgerScope,
  });
  const maxToolRounds = options.maxToolRounds ?? 4;
  const maxRepairs = options.maxRepairs ?? 2;
  const budget = options.contextBudget ?? 6000;
  const longTerm = options.longTerm ?? new LongTermMemory();

  const graph = new StateGraph<AgentState>();

  graph.addNode({
    id: 'classify',
    run: async (state, ctx) => {
      const messages: LlmMessage[] = [
        { role: 'system', content: buildSystemPrompt({ stage: 'classify', session: state.session }) },
        ...state.memory.view(),
      ];
      const result = await structuredOutput(
        options.client,
        {
          node: 'classify',
          messages: trimToBudget(messages, budget),
          schema: { name: 'classification', zod: classificationSchema },
          temperature: 0,
        },
        classificationSchema,
        ctx.tracer,
        { maxRepairs },
      );
      return { classification: result.data, degraded: [...state.degraded, ...(result.repaired > 0 ? ['classify'] : [])] };
    },
  });

  graph.addNode({
    id: 'plan',
    run: async (state, ctx) => {
      const policy = longTerm.get<ShopPolicy>(`policy:${state.session.shopId}`) ?? null;
      const messages: LlmMessage[] = [
        {
          role: 'system',
          content: buildSystemPrompt({
            stage: 'plan',
            session: state.session,
            policy,
            facts: state.toolResults,
            classification: state.classification ?? undefined,
          }),
        },
        ...state.memory.view(),
      ];
      const response = await options.client.chat(
        {
          node: 'plan',
          messages: trimToBudget(messages, budget),
          tools: registry.jsonSchemas(),
          temperature: 0,
        },
        ctx.tracer,
      );

      const assistant: LlmMessage = {
        role: 'assistant',
        content: response.content ?? '',
        ...(response.toolCalls.length > 0 ? { toolCalls: response.toolCalls } : {}),
      };
      state.memory.append(assistant);
      return {
        pendingToolCalls: response.toolCalls,
        round: state.round + 1,
      };
    },
  });

  graph.addNode({
    id: 'execute',
    run: async (state, ctx) => {
      const toolResults = { ...state.toolResults };
      const toolCalls = [...state.toolCalls];
      const degraded = [...state.degraded];

      for (const call of state.pendingToolCalls) {
        let rawInput: unknown = {};
        try {
          rawInput = JSON.parse(call.arguments || '{}');
        } catch {
          rawInput = {};
          degraded.push(`tool_args:${call.name}`);
        }
        const result = await registry.call(call.name, rawInput, {
          now: state.session.now,
          tracer: ctx.tracer,
          source: options.source,
        });
        toolCalls.push({ name: call.name, ok: result.ok, attempts: result.attempts });
        state.memory.append({
          role: 'tool',
          name: call.name,
          toolCallId: call.id,
          content: toolContent(result.output, result.error),
        });
        if (result.ok && FACT_VIEWS.includes(call.name as (typeof FACT_VIEWS)[number])) {
          toolResults[call.name] = result.output;
          if (call.name === 'get_policy') {
            longTerm.set(`policy:${state.session.shopId}`, result.output, 10 * 60_000);
          }
        }
      }

      return { toolResults, toolCalls, pendingToolCalls: [], degraded };
    },
  });

  graph.addNode({
    id: 'draft',
    run: async (state, ctx) => {
      const policy = asView<ShopPolicy>(state.toolResults, 'get_policy');
      const messages: LlmMessage[] = [
        {
          role: 'system',
          content: buildSystemPrompt({
            stage: 'draft',
            session: state.session,
            policy,
            facts: state.toolResults,
            classification: state.classification ?? undefined,
          }),
        },
        ...state.memory.view(),
      ];
      const result = await structuredOutput(
        options.client,
        {
          node: 'draft',
          messages: trimToBudget(messages, budget),
          schema: { name: 'agent_draft', zod: draftSchema },
          temperature: 0,
        },
        draftSchema,
        ctx.tracer,
        { maxRepairs },
      );
      const payload: DraftPayload = result.data;
      const draft: AgentDraft = {
        id: newId('draft'),
        segments: payload.segments,
        commitments: payload.commitments,
        proposedActions: payload.proposedActions,
        modelId: options.client.id,
        createdAt: state.session.now,
      };
      return { draft, draftRepairs: result.repaired };
    },
  });

  graph.addNode({
    id: 'verify',
    run: async (state, ctx) => ({ verify: await runVerify(state, options, ctx.tracer) }),
  });

  graph.addNode(gateNode(options));
  graph.addNode(respondNode(options, longTerm));

  graph.setEntry('classify');
  graph.addEdge('classify', 'plan');
  graph.addEdge('plan', (state) =>
    state.pendingToolCalls.length > 0 && state.round < maxToolRounds ? 'execute' : 'draft',
  );
  // 六个事实视图都拿到后再回 plan 只是让模型确认「没有更多工具要调」，
  // 真实模型这一轮要花 7–12 秒；事实齐了直接写草稿。
  graph.addEdge('execute', (state) => (hasAllFacts(state) ? 'draft' : 'plan'));
  graph.addEdge('draft', 'verify');
  graph.addEdge('verify', 'gate');
  graph.addEdge('gate', 'respond');
  graph.addEdge('respond', END);

  return graph;
}

/** 语义审查：full 模式阻塞在闸门之前，fast 模式在回复发出后异步跑。 */
async function runVerify(
  state: AgentState,
  options: AgentOptions,
  tracer: Tracer,
): Promise<VerifyResult> {
  if (!state.draft) return { ok: true, issues: [] };
  const { facts, fulfillment, policy, ledger } = loadGateFacts(state, options);
  const rendered = renderSegments(state.draft.segments, state.draft.commitments, {
    facts,
    fulfillment,
    ledger,
    policy,
  });
  const messages: LlmMessage[] = [
    {
      role: 'system',
      content: buildSystemPrompt({
        stage: 'verify',
        session: state.session,
        policy,
        facts: state.toolResults,
        classification: state.classification ?? undefined,
      }),
    },
    {
      role: 'user',
      content: `待审查的成稿（其中数字均由事实键或承诺渲染生成）：\n${rendered.text}\n\n买家原话：\n${state.memory
        .all()
        .filter((message) => message.role === 'user')
        .map((message) => message.content)
        .join('\n')}`,
    },
  ];
  const result = await structuredOutput(
    options.client,
    {
      node: 'verify',
      messages: trimToBudget(messages, options.contextBudget ?? 6000),
      schema: { name: 'verify_result', zod: verifySchema },
      temperature: 0,
    },
    verifySchema,
    tracer,
    { maxRepairs: options.maxRepairs ?? 2 },
  );
  return result.data;
}

function gateNode(options: AgentOptions): GraphNode<AgentState> {
  return {
    id: 'gate',
    run: async (state, ctx) => {
      const span = ctx.tracer.start('guard', 'gate');
      try {
        const decision = await decide(state, options, ctx);
        ctx.tracer.end(span, {
          outcome: decision.outcome,
          violations: decision.violations.map((violation) => violation.ruleId),
          unsourced: decision.assertions.unsourced.length,
        });
        return { decision };
      } catch (error: unknown) {
        ctx.tracer.fail(span, error);
        return { decision: escalateDecision(`闸门执行失败：${error instanceof Error ? error.message : String(error)}`) };
      }
    },
  };
}

function respondNode(options: AgentOptions, longTerm: LongTermMemory): GraphNode<AgentState> {
  return {
    id: 'respond',
    run: async (state, ctx) => {
      const decision = state.decision ?? escalateDecision('未产生决策');
      if (decision.ledgerReservation && options.ledgerStore) {
        options.ledgerStore.append(decision.ledgerReservation);
        longTerm.invalidate(`ledger:${state.session.shopId}`);
      }
      state.memory.append({ role: 'assistant', content: decision.finalText });

      const { facts, fulfillment, policy, ledger } = loadGateFacts(state, options);
      const finalRender = renderSegments(
        decision.finalSegments,
        decision.outcome === 'allow' ? (state.draft?.commitments ?? []) : [],
        { facts, fulfillment, ledger, policy },
      );
      const audit = await auditSentences(
        finalRender.text,
        finalRender.valueSpans,
        options.extractor,
        ctx.tracer,
      );

      return { finalText: decision.finalText, audit };
    },
  };
}

/**
 * 快模式：事实由服务端一次取全，模型只做一次调用（分类 + 草稿）。
 * 省掉的是模型选工具与语义审查两轮往返；硬闸门取数与判定完全不变。
 */
export function createFastGraph(options: AgentOptions): StateGraph<AgentState> {
  const registry: ToolRegistry = createFactTools(options.source, {
    ledgerScope: options.ledgerScope,
  });
  const maxRepairs = options.maxRepairs ?? 2;
  const budget = options.contextBudget ?? 6000;
  const longTerm = options.longTerm ?? new LongTermMemory();

  const graph = new StateGraph<AgentState>();

  graph.addNode({
    id: 'compose',
    run: async (state, ctx) => {
      const { session } = state;
      const inputs: Record<string, unknown> = {
        get_order: { orderId: session.orderId },
        get_fulfillment: { orderId: session.orderId },
        get_refunds: { orderId: session.orderId },
        get_policy: { shopId: session.shopId },
        get_ledger: { shopId: session.shopId },
        get_customer: { customerId: session.customerId },
      };
      const toolResults: Record<string, unknown> = {};
      const toolCalls = [...state.toolCalls];
      const degraded = [...state.degraded];

      for (const name of FACT_VIEWS) {
        const result = await registry.call(name, inputs[name], {
          now: session.now,
          tracer: ctx.tracer,
          source: options.source,
        });
        toolCalls.push({ name, ok: result.ok, attempts: result.attempts });
        if (result.ok) toolResults[name] = result.output;
        else degraded.push(`tool:${name}`);
      }

      const policy = asView<ShopPolicy>(toolResults, 'get_policy');
      const messages: LlmMessage[] = [
        {
          role: 'system',
          content: buildSystemPrompt({
            stage: 'compose',
            session,
            policy,
            facts: slimFacts(toolResults),
          }),
        },
        ...state.memory.view(),
      ];
      const result = await structuredOutput(
        options.client,
        {
          node: 'compose',
          messages: trimToBudget(messages, budget),
          schema: { name: 'agent_compose', zod: composeSchema },
          temperature: 0,
        },
        composeSchema,
        ctx.tracer,
        { maxRepairs },
      );
      const payload: ComposePayload = result.data;
      const classification: Classification = {
        intent: payload.intent,
        sentiment: payload.sentiment,
        riskFlags: payload.riskFlags,
        needsHuman: payload.needsHuman,
        rationale: payload.rationale,
      };
      const draft: AgentDraft = {
        id: newId('draft'),
        segments: payload.segments,
        commitments: payload.commitments,
        proposedActions: payload.proposedActions,
        modelId: options.client.id,
        createdAt: session.now,
      };
      return {
        toolResults,
        toolCalls,
        classification,
        draft,
        draftRepairs: result.repaired,
        degraded: [...degraded, ...(result.repaired > 0 ? ['compose'] : [])],
      };
    },
  });

  graph.addNode(gateNode(options));
  graph.addNode(respondNode(options, longTerm));

  graph.setEntry('compose');
  graph.addEdge('compose', 'gate');
  graph.addEdge('gate', 'respond');
  graph.addEdge('respond', END);

  return graph;
}

/**
 * 闸门取数：完全独立于模型调用了哪些工具。
 * 模型可以不查账本，但闸门不会因此放过超额的赔付承诺。
 */
function loadGateFacts(state: AgentState, options: AgentOptions) {
  const { session } = state;
  const order = options.source.getOrder(session.orderId, session.now);
  const policy = options.source.getPolicy(session.shopId);
  const facts = buildOrderFacts(order, policy, session.now);
  const fulfillment = buildFulfillmentFacts(order, session.now);
  const refunds = buildRefundFacts(order);
  const customer = buildCustomerFacts(options.source.getCustomer(session.customerId));
  const monthKey = monthKeyOf(session.now);
  const entries = options.source.listLedgerEntries(session.shopId, monthKey, options.ledgerScope);
  const ledger = buildLedgerSnapshot(session.shopId, monthKey, policy, entries);
  const priorConversationCompensation = entries
    .filter((entry) => entry.orderId === facts.orderId && entry.status === 'COMMITTED')
    .reduce((total, entry) => total + entry.amount, 0);

  return { facts, fulfillment, refunds, policy, ledger, customer, priorConversationCompensation };
}

async function decide(
  state: AgentState,
  options: AgentOptions,
  ctx: NodeContext,
): Promise<GateDecision> {
  if (!state.draft) return escalateDecision('没有可校验的草稿');

  const { facts, fulfillment, refunds, policy, ledger, customer, priorConversationCompensation } =
    loadGateFacts(state, options);

  const rendered = renderSegments(state.draft.segments, state.draft.commitments, {
    facts,
    fulfillment,
    ledger,
    policy,
  });
  const claims: Claim[] = await options.extractor.extract(rendered.text, ctx.tracer);

  const issues = state.verify?.issues ?? [];
  const softSignals: SoftSignals = {
    escalate: issues.some((issue) => issue.severity === 'escalate'),
    block: issues.some((issue) => issue.severity === 'block'),
    reasons: issues.map((issue) => issue.reason),
  };

  return runGate({
    draft: state.draft,
    claims,
    facts,
    fulfillment,
    refunds,
    policy,
    ledger,
    customer,
    conversationId: state.session.conversationId,
    conversationCustomerId: state.session.customerId,
    buyerText: state.memory
      .all()
      .filter((message) => message.role === 'user')
      .map((message) => message.content)
      .join('\n'),
    now: state.session.now,
    priorConversationCompensation,
    softSignals,
  });
}

export async function runAgent(
  input: AgentRunInput,
  options: AgentOptions,
): Promise<AgentRunResult> {
  const tracer = new Tracer(newId('trace'));
  const memory = new ShortTermMemory();
  for (const message of input.messages) {
    memory.append({ role: message.role === 'buyer' ? 'user' : 'assistant', content: message.text });
  }

  const initial: AgentState = {
    session: input.session,
    memory,
    classification: null,
    pendingToolCalls: [],
    toolResults: {},
    toolCalls: [],
    round: 0,
    draft: null,
    draftRepairs: 0,
    verify: null,
    decision: null,
    finalText: '',
    audit: [],
    degraded: [],
  };

  const mode = options.mode ?? 'full';
  const graph = mode === 'fast' ? createFastGraph(options) : createAgentGraph(options);
  const run = await graph.run(
    initial,
    { tracer, signal: options.signal },
    { maxSteps: 24, onStep: options.onStep },
  );

  const decision = run.state.decision ?? escalateDecision('状态图未到达闸门');
  const result: AgentRunResult = {
    state: run.state,
    decision,
    finalText: run.state.finalText || decision.finalText,
    audit: run.state.audit,
    path: run.path,
    trace: tracer,
  };

  if (mode === 'fast') {
    // 语义审查只做标记与告警：回复已经发出，不能再靠它收紧结论。
    // 推迟到下一个宏任务启动，调用方在 runAgent 返回后立刻读 totals 时不会把审查算进去。
    result.softVerify = new Promise<VerifyResult | null>((resolve) => {
      setTimeout(() => {
        runVerify(run.state, options, tracer).then(resolve, (error: unknown) => {
          console.error('异步语义审查失败：', error);
          resolve(null);
        });
      }, 0);
    });
  }

  return result;
}
