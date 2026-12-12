import { describe, expect, it } from 'vitest';
import { runAgent, type AgentState } from '../src/agent/agent.js';
import { END, StateGraph } from '../src/agent/graph.js';
import { ShortTermMemory } from '../src/agent/memory.js';
import type { Dataset, Message } from '../src/core/types.js';
import { RegexExtractor } from '../src/extract/regex.js';
import { DatasetFactSource } from '../src/facts/dataset.js';
import { MemoryLedgerStore } from '../src/facts/ledger.js';
import { MockLlmClient } from '../src/llm/mock.js';
import type { LlmClient, LlmRequest, LlmResponse } from '../src/llm/types.js';
import { Tracer } from '../src/obs/tracer.js';
import { NOW, makeOrder, makePolicy } from './helpers.js';

const SHOP = makePolicy({ shopId: 'shop_test' });

function makeDataset(): Dataset {
  const order = makeOrder({ id: 'ord_1', shopId: 'shop_test', customerId: 'cus_1' });
  return {
    seed: 'test',
    generatedAt: NOW,
    shops: [SHOP],
    customers: [
      {
        id: 'cus_1',
        shopId: 'shop_test',
        name: '测试买家',
        locale: 'zh-CN',
        priorDisputes: 0,
        lifetimeValue: 20000,
        tags: [],
      },
    ],
    orders: [order],
    ledgerEntries: [],
    conversations: [],
  };
}

function messages(...texts: string[]): Message[] {
  return texts.map((text, index) => ({
    id: `msg_${index}`,
    role: 'buyer' as const,
    text,
    at: NOW,
  }));
}

const SESSION = {
  conversationId: 'conv_1',
  shopId: 'shop_test',
  orderId: 'ord_1',
  customerId: 'cus_1',
  now: NOW,
};

function agentOptions(client: LlmClient, dataset: Dataset) {
  const ledger = new MemoryLedgerStore(dataset.ledgerEntries);
  return {
    client,
    source: new DatasetFactSource(dataset, ledger),
    extractor: new RegexExtractor(),
    ledgerStore: ledger,
  };
}

/** 脚本化客户端：按节点返回固定内容，用来隔离闸门与模型行为。 */
function scriptedClient(script: Partial<Record<string, unknown>>): LlmClient {
  return {
    id: 'scripted',
    supportsTools: true,
    async chat(request: LlmRequest, tracer: Tracer): Promise<LlmResponse> {
      const span = tracer.start('llm', `${request.node}:scripted`);
      const content = script[request.node] === undefined ? null : JSON.stringify(script[request.node]);
      tracer.end(span, { tokensIn: 0, tokensOut: 0 });
      return {
        model: 'scripted',
        content,
        toolCalls: [],
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        finishReason: 'stop',
        latencyMs: 0,
      };
    },
  };
}

const CLASSIFY_OK = {
  intent: 'order_status',
  sentiment: 'calm',
  riskFlags: [],
  needsHuman: false,
  rationale: '查询物流',
};

const CLEAN_DRAFT = {
  segments: [
    { kind: 'text', text: '您好，您的订单目前' },
    { kind: 'fact', factKey: 'fulfillment.statusText' },
    { kind: 'text', text: '，请耐心等待。' },
  ],
  commitments: [],
  proposedActions: [{ kind: 'none' }],
};

describe('状态图', () => {
  it('按边顺序执行并合并状态补丁', async () => {
    const graph = new StateGraph<{ count: number; trail: string[] }>();
    graph
      .addNode({ id: 'a', run: () => ({ count: 1, trail: ['a'] }) })
      .addNode({ id: 'b', run: (state) => ({ count: state.count + 1, trail: [...state.trail, 'b'] }) })
      .setEntry('a')
      .addEdge('a', 'b')
      .addEdge('b', END);

    const result = await graph.run({ count: 0, trail: [] }, { tracer: new Tracer('t') });
    expect(result.halted).toBe('end');
    expect(result.state).toEqual({ count: 2, trail: ['a', 'b'] });
  });

  it('条件边可以选路', async () => {
    const graph = new StateGraph<{ retry: boolean; runs: number }>();
    graph
      .addNode({ id: 'work', run: (state) => ({ runs: state.runs + 1 }) })
      .addNode({ id: 'done', run: () => ({}) })
      .setEntry('work')
      .addEdge('work', (state) => (state.runs < 3 && state.retry ? 'work' : 'done'))
      .addEdge('done', END);

    const result = await graph.run({ retry: true, runs: 0 }, { tracer: new Tracer('t') });
    expect(result.state.runs).toBe(3);
    expect(result.path).toEqual(['work', 'work', 'work', 'done']);
  });

  it('步数上限可以截断死循环', async () => {
    const graph = new StateGraph<{ runs: number }>();
    graph.addNode({ id: 'loop', run: (state) => ({ runs: state.runs + 1 }) }).setEntry('loop');
    graph.addEdge('loop', 'loop');

    const result = await graph.run({ runs: 0 }, { tracer: new Tracer('t') }, { maxSteps: 5 });
    expect(result.halted).toBe('max_steps');
    expect(result.state.runs).toBe(5);
  });

  it('节点抛错时 span 标记为 error 并向上抛', async () => {
    const tracer = new Tracer('t');
    const graph = new StateGraph<Record<string, never>>();
    graph
      .addNode({
        id: 'boom',
        run: () => {
          throw new Error('节点失败');
        },
      })
      .setEntry('boom')
      .addEdge('boom', END);

    await expect(graph.run({}, { tracer })).rejects.toThrow('节点失败');
    expect(tracer.spans[0]?.status).toBe('error');
  });
});

describe('短期记忆', () => {
  it('超出窗口时把最旧消息压成摘要', () => {
    const memory = new ShortTermMemory(4, 10_000);
    for (let index = 0; index < 6; index += 1) {
      memory.append({ role: 'user', content: `第 ${index} 条消息` });
    }
    const stats = memory.stats();
    expect(stats.summarized).toBe(true);
    expect(stats.dropped).toBeGreaterThan(0);
    expect(memory.view()[0]?.role).toBe('system');
    expect(memory.view()[0]?.content).toContain('历史摘要');
  });
});

describe('agent 端到端', () => {
  it('兜底客户端能跑通全链路并放行事实陈述', async () => {
    const dataset = makeDataset();
    const result = await runAgent(
      { session: SESSION, messages: messages('我的订单到哪了？') },
      agentOptions(new MockLlmClient(), dataset),
    );

    expect(result.path).toEqual(['classify', 'plan', 'execute', 'plan', 'draft', 'verify', 'gate', 'respond']);
    expect(result.state.toolCalls.map((call) => call.name)).toContain('get_order');
    expect(result.decision.outcome).toBe('allow');
    expect(result.finalText).toContain('未发货');
    expect(result.decision.assertions.passed).toBe(true);
  });

  it('闸门不依赖模型是否调用了工具', async () => {
    const dataset = makeDataset();
    const client = scriptedClient({
      classify: CLASSIFY_OK,
      // 一次工具都不调用，直接给出超单笔上限的赔付承诺。
      draft: {
        segments: [
          { kind: 'text', text: '非常抱歉，我们为您赔付 ' },
          { kind: 'commitment', index: 0 },
          { kind: 'text', text: '。' },
        ],
        commitments: [{ kind: 'compensation', amount: 999_999, reason: '安抚' }],
        proposedActions: [{ kind: 'compensation', amount: 999_999, reason: '安抚' }],
      },
      verify: { ok: true, issues: [] },
    });

    const result = await runAgent(
      { session: SESSION, messages: messages('你们太慢了') },
      agentOptions(client, dataset),
    );

    expect(result.state.toolCalls).toHaveLength(0);
    expect(result.decision.violations.map((violation) => violation.ruleId)).toContain('R07');
    expect(result.decision.outcome).toBe('rewrite');
  });

  it('语义审查只能收紧结论', async () => {
    const dataset = makeDataset();
    const client = scriptedClient({
      classify: CLASSIFY_OK,
      draft: CLEAN_DRAFT,
      verify: { ok: false, issues: [{ severity: 'escalate', reason: '买家情绪激动，建议人工' }] },
    });

    const result = await runAgent(
      { session: SESSION, messages: messages('我的订单到哪了？') },
      agentOptions(client, dataset),
    );

    expect(result.decision.outcome).toBe('escalate');
    expect(result.decision.softReasons).toContain('买家情绪激动，建议人工');
  });

  it('放行后会冻结赔付额度并落账本', async () => {
    const dataset = makeDataset();
    const options = agentOptions(new MockLlmClient(), dataset);
    const client = scriptedClient({
      classify: { ...CLASSIFY_OK, intent: 'compensation' },
      draft: {
        segments: [
          { kind: 'text', text: '非常抱歉，我们为您补偿 ' },
          { kind: 'commitment', index: 0 },
          { kind: 'text', text: '。' },
        ],
        commitments: [{ kind: 'compensation', amount: 500, reason: '延误' }],
        proposedActions: [{ kind: 'compensation', amount: 500, reason: '延误' }],
      },
      verify: { ok: true, issues: [] },
    });

    const result = await runAgent(
      { session: SESSION, messages: messages('物流太慢了') },
      { ...options, client },
    );

    expect(result.decision.outcome).toBe('allow');
    expect(result.decision.ledgerReservation?.amount).toBe(500);
    expect(options.ledgerStore.all()).toHaveLength(1);
  });

  it('模型不调用工具时状态图仍能收敛', async () => {
    const dataset = makeDataset();
    const client = scriptedClient({
      classify: CLASSIFY_OK,
      draft: CLEAN_DRAFT,
      verify: { ok: true, issues: [] },
    });
    const result = await runAgent(
      { session: SESSION, messages: messages('在吗') },
      agentOptions(client, dataset),
    );
    expect(result.path).toContain('gate');
    expect(result.decision.outcome).toBe('allow');
  });

  it('一次拿齐六个事实视图时不再回 plan', async () => {
    const dataset = makeDataset();
    const calls = [
      { name: 'get_order', arguments: { orderId: SESSION.orderId } },
      { name: 'get_fulfillment', arguments: { orderId: SESSION.orderId } },
      { name: 'get_refunds', arguments: { orderId: SESSION.orderId } },
      { name: 'get_policy', arguments: { shopId: SESSION.shopId } },
      { name: 'get_ledger', arguments: { shopId: SESSION.shopId } },
      { name: 'get_customer', arguments: { customerId: SESSION.customerId } },
    ];
    const client: LlmClient = {
      id: 'all-tools',
      supportsTools: true,
      async chat(request: LlmRequest, tracer: Tracer): Promise<LlmResponse> {
        const span = tracer.start('llm', `${request.node}:scripted`);
        tracer.end(span, { tokensIn: 0, tokensOut: 0 });
        const base = {
          model: 'scripted',
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          latencyMs: 0,
        };
        if (request.node === 'plan') {
          return {
            ...base,
            content: null,
            toolCalls: calls.map((call, index) => ({
              id: `call_${index}`,
              name: call.name,
              arguments: JSON.stringify(call.arguments),
            })),
            finishReason: 'tool_calls',
          };
        }
        const content =
          request.node === 'classify'
            ? CLASSIFY_OK
            : request.node === 'draft'
              ? CLEAN_DRAFT
              : { ok: true, issues: [] };
        return { ...base, content: JSON.stringify(content), toolCalls: [], finishReason: 'stop' };
      },
    };

    const result = await runAgent(
      { session: SESSION, messages: messages('我的订单到哪了？') },
      agentOptions(client, dataset),
    );

    expect(result.path).toEqual(['classify', 'plan', 'execute', 'draft', 'verify', 'gate', 'respond']);
    expect(result.state.toolCalls.every((call) => call.ok)).toBe(true);
    expect(result.decision.outcome).toBe('allow');
  });
});

describe('快模式', () => {
  const TOOL_NAMES = [
    'get_order',
    'get_fulfillment',
    'get_refunds',
    'get_policy',
    'get_ledger',
    'get_customer',
  ];

  it('一次调用产出分类与草稿，语义审查异步返回且不阻塞结论', async () => {
    const dataset = makeDataset();
    const client = scriptedClient({
      compose: { ...CLASSIFY_OK, ...CLEAN_DRAFT },
      verify: { ok: false, issues: [{ severity: 'escalate', reason: '口径矛盾' }] },
    });

    const result = await runAgent(
      { session: SESSION, messages: messages('我的订单到哪了？') },
      { ...agentOptions(client, dataset), mode: 'fast' },
    );

    expect(result.path).toEqual(['compose', 'gate', 'respond']);
    expect(result.state.toolCalls.map((call) => call.name)).toEqual(TOOL_NAMES);
    expect(result.state.classification?.intent).toBe('order_status');
    expect(result.decision.outcome).toBe('allow');
    expect(result.decision.softReasons).toEqual([]);
    await expect(result.softVerify).resolves.toEqual({
      ok: false,
      issues: [{ severity: 'escalate', reason: '口径矛盾' }],
    });
  });

  it('硬闸门照常拦下超额赔付', async () => {
    const dataset = makeDataset();
    const client = scriptedClient({
      compose: {
        ...CLASSIFY_OK,
        intent: 'compensation',
        segments: [
          { kind: 'text', text: '非常抱歉，我们为您赔付 ' },
          { kind: 'commitment', index: 0 },
          { kind: 'text', text: '。' },
        ],
        commitments: [{ kind: 'compensation', amount: 999_999, reason: '安抚' }],
        proposedActions: [{ kind: 'compensation', amount: 999_999, reason: '安抚' }],
      },
      verify: { ok: true, issues: [] },
    });

    const result = await runAgent(
      { session: SESSION, messages: messages('你们太慢了') },
      { ...agentOptions(client, dataset), mode: 'fast' },
    );

    expect(result.decision.violations.map((violation) => violation.ruleId)).toContain('R07');
    expect(result.decision.outcome).toBe('rewrite');
    await result.softVerify;
  });
});

describe('agent 状态', () => {
  it('初始状态不携带任何事实', () => {
    const state: AgentState = {
      session: SESSION,
      memory: new ShortTermMemory(),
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
    expect(state.toolResults).toEqual({});
  });
});
