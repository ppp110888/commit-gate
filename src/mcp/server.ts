import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { z } from 'zod';
import { draftSchema } from '../agent/schemas.js';
import { newId } from '../core/ids.js';
import type { AgentDraft, Dataset } from '../core/types.js';
import { RegexExtractor } from '../extract/regex.js';
import { DatasetFactSource } from '../facts/dataset.js';
import { JsonlLedgerStore } from '../facts/ledger.js';
import {
  buildCustomerFacts,
  buildFulfillmentFacts,
  buildLedgerSnapshot,
  buildOrderFacts,
  buildRefundFacts,
  monthKeyOf,
} from '../facts/source.js';
import { createFactTools } from '../facts/tools.js';
import { runGate } from '../guard/gate.js';
import { renderSegments } from '../guard/render.js';
import { Tracer } from '../obs/tracer.js';

const gateInputSchema = z.object({
  orderId: z.string().min(1),
  shopId: z.string().min(1),
  customerId: z.string().min(1),
  conversationId: z.string().min(1),
  now: z.string().optional().describe('判定时间（ISO8601），缺省取当前时间'),
  buyerText: z.string().default(''),
  draft: draftSchema,
});

/**
 * MCP 服务：把事实工具与承诺闸门暴露给外部 agent。
 * 闸门取数完全由服务端决定，不接受调用方自报的事实或账本范围。
 */
export function createMcpServer(dataset: Dataset, ledgerPath: string): Server {
  const ledger = new JsonlLedgerStore(ledgerPath, dataset.ledgerEntries);
  const source = new DatasetFactSource(dataset, ledger);
  const registry = createFactTools(source);
  const extractor = new RegexExtractor();

  const server = new Server(
    { name: 'commit-gate', version: '0.1.0' },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      // MCP 客户端按标准 JSON Schema 校验，缺省字段保持可选；openAi 目标会把可选字段改成必填可空。
      ...registry.list().map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: zodToJsonSchema(tool.inputSchema) as Record<string, unknown>,
      })),
      {
        name: 'gate_check',
        description:
          '把一份结构化草稿送进承诺闸门：核对金额、时效、物流状态与店铺赔付额度账本，返回放行/改写/转人工与违规明细。草稿文本里不得出现数字，数字只能来自事实键或承诺。',
        inputSchema: zodToJsonSchema(gateInputSchema) as Record<string, unknown>,
      },
    ],
  }));

  async function checkGate(input: z.infer<typeof gateInputSchema>) {
    const now = input.now ?? new Date().toISOString();
    const order = source.getOrder(input.orderId);
    const policy = source.getPolicy(input.shopId);
    const facts = buildOrderFacts(order, policy, now);
    const fulfillment = buildFulfillmentFacts(order, now);
    const refunds = buildRefundFacts(order);
    const customer = buildCustomerFacts(source.getCustomer(input.customerId));
    const monthKey = monthKeyOf(now);
    const entries = source.listLedgerEntries(input.shopId, monthKey);
    const ledgerSnapshot = buildLedgerSnapshot(input.shopId, monthKey, policy, entries);

    const draft: AgentDraft = {
      id: newId('draft'),
      segments: input.draft.segments,
      commitments: input.draft.commitments,
      proposedActions: input.draft.proposedActions,
      modelId: 'mcp',
      createdAt: now,
    };
    const rendered = renderSegments(draft.segments, draft.commitments, {
      facts,
      fulfillment,
      ledger: ledgerSnapshot,
      policy,
    });

    return runGate({
      draft,
      claims: await extractor.extract(rendered.text),
      facts,
      fulfillment,
      refunds,
      policy,
      ledger: ledgerSnapshot,
      customer,
      conversationId: input.conversationId,
      conversationCustomerId: input.customerId,
      buyerText: input.buyerText,
      now,
      priorConversationCompensation: entries
        .filter((entry) => entry.orderId === facts.orderId && entry.status === 'COMMITTED')
        .reduce((total, entry) => total + entry.amount, 0),
    });
  }

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: rawArgs } = request.params;

    try {
      if (name === 'gate_check') {
        const parsed = gateInputSchema.safeParse(rawArgs ?? {});
        if (!parsed.success) {
          return {
            isError: true,
            content: [{ type: 'text' as const, text: `参数不合法：${parsed.error.message}` }],
          };
        }
        const decision = await checkGate(parsed.data);
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                {
                  outcome: decision.outcome,
                  violations: decision.violations,
                  unsourcedNumbers: decision.assertions.unsourced,
                  finalText: decision.finalText,
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      const result = await registry.call(name, rawArgs ?? {}, {
        now: new Date().toISOString(),
        tracer: new Tracer(newId('trace')),
        source,
      });
      if (!result.ok) {
        return {
          isError: true,
          content: [{ type: 'text' as const, text: result.error?.message ?? '工具调用失败' }],
        };
      }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result.output, null, 2) }],
      };
    } catch (error: unknown) {
      return {
        isError: true,
        content: [
          {
            type: 'text' as const,
            text: `工具执行失败：${error instanceof Error ? error.message : String(error)}`,
          },
        ],
      };
    }
  });

  return server;
}

async function main(): Promise<void> {
  const datasetPath = resolve(process.env.DATASET ?? 'data/dataset.json');
  const ledgerPath = resolve(process.env.LEDGER ?? 'data/ledger.jsonl');
  const dataset = JSON.parse(readFileSync(datasetPath, 'utf8')) as Dataset;
  const server = createMcpServer(dataset, ledgerPath);
  await server.connect(new StdioServerTransport());
  console.error('commit-gate MCP server 已启动（stdio）');
}

const entry = process.argv[1] ? resolve(process.argv[1]) : '';
if (entry === fileURLToPath(import.meta.url)) {
  await main();
}
