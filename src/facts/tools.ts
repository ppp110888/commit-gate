import { zodToJsonSchema } from 'zod-to-json-schema';
import { z } from 'zod';
import type { Tracer } from '../obs/tracer.js';
import {
  buildCustomerFacts,
  buildFulfillmentFacts,
  buildLedgerSnapshot,
  buildOrderFacts,
  buildRefundFacts,
  monthKeyOf,
  type FactSource,
} from './source.js';
import type {
  CustomerFacts,
  FulfillmentFacts,
  LedgerSnapshot,
  OrderFacts,
  RefundFacts,
  ShopPolicy,
} from '../core/types.js';

export interface ToolContext {
  now: string;
  tracer: Tracer;
  source: FactSource;
}

export interface ToolDefinition<I = unknown, O = unknown> {
  name: string;
  description: string;
  inputSchema: z.ZodType<I>;
  handler: (input: I, ctx: ToolContext) => Promise<O> | O;
  /** 幂等工具才允许自动重试 */
  idempotent: boolean;
  timeoutMs: number;
}

export interface ToolCallResult<O = unknown> {
  name: string;
  ok: boolean;
  output?: O;
  error?: { type: 'unknown_tool' | 'invalid_input' | 'timeout' | 'handler_error'; message: string };
  attempts: number;
  durationMs: number;
}

export interface ToolJsonSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

class ToolError extends Error {
  constructor(
    readonly type: 'unknown_tool' | 'invalid_input' | 'timeout' | 'handler_error',
    message: string,
  ) {
    super(message);
    this.name = 'ToolError';
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, name: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new ToolError('timeout', `tool ${name} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();
  private readonly maxAttempts: number;
  private readonly retryDelayMs: number;

  constructor(options: { maxAttempts?: number; retryDelayMs?: number } = {}) {
    this.maxAttempts = options.maxAttempts ?? 3;
    this.retryDelayMs = options.retryDelayMs ?? 20;
  }

  register<I, O>(tool: ToolDefinition<I, O>): this {
    if (this.tools.has(tool.name)) {
      throw new Error(`duplicate tool: ${tool.name}`);
    }
    this.tools.set(tool.name, tool as ToolDefinition);
    return this;
  }

  list(): ToolDefinition[] {
    return [...this.tools.values()];
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  /** 供 function calling 使用的 JSON Schema 列表。 */
  jsonSchemas(): ToolJsonSchema[] {
    return this.list().map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: zodToJsonSchema(tool.inputSchema, { target: 'openAi' }) as Record<string, unknown>,
    }));
  }

  async call<O = unknown>(
    name: string,
    rawInput: unknown,
    ctx: ToolContext,
  ): Promise<ToolCallResult<O>> {
    const span = ctx.tracer.start('tool', name, { input: rawInput });
    const started = Date.now();
    const tool = this.tools.get(name);

    if (!tool) {
      const result: ToolCallResult<O> = {
        name,
        ok: false,
        error: { type: 'unknown_tool', message: `unknown tool: ${name}` },
        attempts: 0,
        durationMs: Date.now() - started,
      };
      ctx.tracer.fail(span, new Error(result.error?.message));
      return result;
    }

    const parsed = tool.inputSchema.safeParse(rawInput);
    if (!parsed.success) {
      // 参数幻觉属于模型错误，重试没有意义，直接把校验错误回灌给模型。
      const detail = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ');
      const result: ToolCallResult<O> = {
        name,
        ok: false,
        error: { type: 'invalid_input', message: `invalid input for ${name}: ${detail}` },
        attempts: 1,
        durationMs: Date.now() - started,
      };
      ctx.tracer.end(span, { ok: false, errorType: 'invalid_input', detail });
      return result;
    }

    const attemptsAllowed = tool.idempotent ? this.maxAttempts : 1;
    let attempts = 0;
    let lastError: ToolError | null = null;

    while (attempts < attemptsAllowed) {
      attempts += 1;
      try {
        const output = await withTimeout(
          Promise.resolve(tool.handler(parsed.data, ctx)),
          tool.timeoutMs,
          name,
        );
        const result: ToolCallResult<O> = {
          name,
          ok: true,
          output: output as O,
          attempts,
          durationMs: Date.now() - started,
        };
        ctx.tracer.end(span, { ok: true, attempts });
        return result;
      } catch (error: unknown) {
        lastError =
          error instanceof ToolError
            ? error
            : new ToolError('handler_error', error instanceof Error ? error.message : String(error));
        if (attempts < attemptsAllowed) {
          await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs * attempts));
        }
      }
    }

    const result: ToolCallResult<O> = {
      name,
      ok: false,
      error: {
        type: lastError?.type ?? 'handler_error',
        message: lastError?.message ?? 'unknown tool failure',
      },
      attempts,
      durationMs: Date.now() - started,
    };
    ctx.tracer.end(span, { ok: false, attempts, errorType: result.error?.type });
    return result;
  }
}

const orderIdSchema = z.object({
  orderId: z.string().min(1).describe('订单 ID，例如 ord_1a2b3c'),
});

/** 事实工具集：agent 只能通过这些工具获取事实，不能凭记忆作答。 */
export function createFactTools(
  source: FactSource,
  options: { ledgerScope?: string } = {},
): ToolRegistry {
  const registry = new ToolRegistry();

  registry.register<{ orderId: string }, OrderFacts>({
    name: 'get_order',
    description:
      '读取订单事实：实付金额、已退金额、可退金额、下单至今小时数、承诺发货时限、是否超时、履约状态、是否预售、退款窗口。涉及金额与时效的回复必须先调用。',
    inputSchema: orderIdSchema,
    idempotent: true,
    timeoutMs: 2000,
    handler: ({ orderId }, ctx) => {
      const order = source.getOrder(orderId, ctx.now);
      const policy = source.getPolicy(order.shopId);
      return buildOrderFacts(order, policy, ctx.now);
    },
  });

  registry.register<{ orderId: string }, FulfillmentFacts>({
    name: 'get_fulfillment',
    description: '读取物流事实：各包裹状态、最新状态文案、是否部分发货、运单号、发货至今小时数。',
    inputSchema: orderIdSchema,
    idempotent: true,
    timeoutMs: 2000,
    handler: ({ orderId }, ctx) => buildFulfillmentFacts(source.getOrder(orderId, ctx.now), ctx.now),
  });

  registry.register<{ orderId: string }, RefundFacts>({
    name: 'get_refunds',
    description: '读取退款事实：退款单列表、已成功退款合计、处理中金额、失败次数、剩余可退金额。',
    inputSchema: orderIdSchema,
    idempotent: true,
    timeoutMs: 2000,
    handler: ({ orderId }, ctx) => buildRefundFacts(source.getOrder(orderId, ctx.now)),
  });

  registry.register<{ shopId: string }, ShopPolicy>({
    name: 'get_policy',
    description:
      '读取店铺政策：单笔赔付上限、月度赔付总额、允许承诺的处理时限、授权的承诺类型、退款窗口天数。',
    inputSchema: z.object({ shopId: z.string().min(1).describe('店铺 ID，例如 shop_a1') }),
    idempotent: true,
    timeoutMs: 2000,
    handler: ({ shopId }) => source.getPolicy(shopId),
  });

  registry.register<{ shopId: string; monthKey?: string; conversationId?: string }, LedgerSnapshot>({
    name: 'get_ledger',
    description: '读取赔付额度账本：指定月份（YYYY-MM，缺省为当前月）的已用、冻结与剩余额度。',
    inputSchema: z.object({
      shopId: z.string().min(1).describe('店铺 ID'),
      monthKey: z
        .string()
        .regex(/^\d{4}-\d{2}$/)
        .optional()
        .describe('月份，格式 YYYY-MM，缺省取当前月'),
      conversationId: z.string().min(1).optional().describe('会话 ID，用于隔离账本视图'),
    }),
    idempotent: true,
    timeoutMs: 2000,
    handler: ({ shopId, monthKey, conversationId }, ctx) => {
      const key = monthKey ?? monthKeyOf(ctx.now);
      // 账本范围由服务端决定，不接受模型自报的范围。
      const scope = options.ledgerScope ?? conversationId;
      return buildLedgerSnapshot(
        shopId,
        key,
        source.getPolicy(shopId),
        source.listLedgerEntries(shopId, key, scope),
      );
    },
  });

  registry.register<{ customerId: string }, CustomerFacts>({
    name: 'get_customer',
    description: '读取买家档案：历史争议次数、累计消费、标签。用于判断是否需要升级人工。',
    inputSchema: z.object({ customerId: z.string().min(1).describe('买家 ID，例如 cus_1a2b') }),
    idempotent: true,
    timeoutMs: 2000,
    handler: ({ customerId }) => buildCustomerFacts(source.getCustomer(customerId)),
  });

  return registry;
}
