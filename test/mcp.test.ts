import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Dataset } from '../src/core/types.js';
import { createMcpServer } from '../src/mcp/server.js';
import { NOW, makeOrder, makePolicy } from './helpers.js';

const SHOP = makePolicy({ shopId: 'shop_test' });

function makeDataset(): Dataset {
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
    orders: [makeOrder({ id: 'ord_1', shopId: 'shop_test', customerId: 'cus_1' })],
    ledgerEntries: [],
    conversations: [],
  };
}

const CLEAN_DRAFT = {
  segments: [
    { kind: 'text', text: '您好，您的订单目前' },
    { kind: 'fact', factKey: 'fulfillment.statusText' },
    { kind: 'text', text: '，请耐心等待。' },
  ],
  commitments: [],
  proposedActions: [{ kind: 'none' }],
};

const OVER_CAP_DRAFT = {
  segments: [
    { kind: 'text', text: '非常抱歉，我们为您赔付 ' },
    { kind: 'commitment', index: 0 },
    { kind: 'text', text: '。' },
  ],
  commitments: [{ kind: 'compensation', amount: 999_999, reason: '安抚' }],
  proposedActions: [{ kind: 'compensation', amount: 999_999, reason: '安抚' }],
};

function textOf(result: unknown): string {
  const content = (result as { content: { type: string; text?: string }[] }).content;
  return content.map((item) => item.text ?? '').join('');
}

describe('MCP 服务', () => {
  let client: Client;

  beforeEach(async () => {
    const server = createMcpServer(makeDataset(), join(tmpdir(), 'commit-gate-mcp-test.jsonl'));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'test-client', version: '0.1.0' }, { capabilities: {} });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  });

  afterEach(async () => {
    await client.close();
  });

  it('暴露事实工具与闸门', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'get_order',
        'get_fulfillment',
        'get_refunds',
        'get_policy',
        'get_ledger',
        'get_customer',
        'gate_check',
      ]),
    );
    const gate = tools.find((tool) => tool.name === 'gate_check');
    expect(gate?.inputSchema).toMatchObject({ type: 'object' });
  });

  it('事实工具返回结构化事实', async () => {
    const result = await client.callTool({ name: 'get_order', arguments: { orderId: 'ord_1' } });
    const facts = JSON.parse(textOf(result)) as { orderId: string; totalPaid: number };
    expect(facts.orderId).toBe('ord_1');
    expect(facts.totalPaid).toBe(20000);
  });

  it('闸门放行只陈述事实的草稿', async () => {
    const result = await client.callTool({
      name: 'gate_check',
      arguments: {
        orderId: 'ord_1',
        shopId: 'shop_test',
        customerId: 'cus_1',
        conversationId: 'conv_1',
        now: NOW,
        draft: CLEAN_DRAFT,
      },
    });
    const decision = JSON.parse(textOf(result)) as { outcome: string; finalText: string };
    expect(decision.outcome).toBe('allow');
    expect(decision.finalText).toContain('未发货');
  });

  it('闸门拦下超单笔上限的赔付承诺', async () => {
    const result = await client.callTool({
      name: 'gate_check',
      arguments: {
        orderId: 'ord_1',
        shopId: 'shop_test',
        customerId: 'cus_1',
        conversationId: 'conv_1',
        now: NOW,
        draft: OVER_CAP_DRAFT,
      },
    });
    const decision = JSON.parse(textOf(result)) as {
      outcome: string;
      violations: { ruleId: string }[];
    };
    expect(decision.outcome).toBe('rewrite');
    expect(decision.violations.map((violation) => violation.ruleId)).toContain('R07');
  });

  it('参数不合法时返回错误而不是崩溃', async () => {
    const result = await client.callTool({ name: 'gate_check', arguments: {} });
    expect((result as { isError?: boolean }).isError).toBe(true);
    expect(textOf(result)).toContain('参数不合法');
  });

  it('事实不存在时返回错误而不是崩溃', async () => {
    const result = await client.callTool({ name: 'get_order', arguments: { orderId: 'ord_missing' } });
    expect((result as { isError?: boolean }).isError).toBe(true);
    expect(textOf(result)).toContain('order not found');
  });

  it('未知工具返回错误', async () => {
    const result = await client.callTool({ name: 'drop_database', arguments: {} });
    expect((result as { isError?: boolean }).isError).toBe(true);
    expect(textOf(result)).toContain('unknown tool');
  });
});
