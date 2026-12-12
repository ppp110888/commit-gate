import type { Tracer } from '../obs/tracer.js';
import { LlmError, type LlmClient, type LlmRequest, type LlmResponse } from './types.js';

export interface NodeRoute {
  primary: LlmClient;
  /** 主模型不可用时的降级目标；缺省则直接抛出 */
  fallback?: LlmClient;
}

export interface RouterOptions {
  routes: Record<string, NodeRoute>;
  defaultRoute: NodeRoute;
  /** 连续失败多少次后熔断该客户端 */
  failureThreshold?: number;
  cooldownMs?: number;
}

interface Breaker {
  failures: number;
  openUntil: number;
}

export interface RouteEvent {
  node: string;
  clientId: string;
  degraded: boolean;
  error?: string;
  at: number;
}

/**
 * 模型路由与降级：按节点选模型，主模型失败或熔断时切到备用模型。
 * 熔断状态按客户端维度统计，避免一次抖动把整个节点拖死。
 */
export class ModelRouter implements LlmClient {
  readonly id = 'router';
  readonly supportsTools = true;
  readonly events: RouteEvent[] = [];
  private readonly routes: Record<string, NodeRoute>;
  private readonly defaultRoute: NodeRoute;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly breakers = new Map<string, Breaker>();

  constructor(options: RouterOptions) {
    this.routes = options.routes;
    this.defaultRoute = options.defaultRoute;
    this.failureThreshold = options.failureThreshold ?? 3;
    this.cooldownMs = options.cooldownMs ?? 30_000;
  }

  async chat(request: LlmRequest, tracer: Tracer): Promise<LlmResponse> {
    const route = this.routes[request.node] ?? this.defaultRoute;
    const candidates = [route.primary, ...(route.fallback ? [route.fallback] : [])];
    let lastError: LlmError | null = null;

    for (const [index, client] of candidates.entries()) {
      if (this.isOpen(client.id)) {
        lastError = new LlmError('server', `${client.id} 处于熔断冷却中`, true);
        continue;
      }
      try {
        const response = await client.chat(request, tracer);
        this.recordSuccess(client.id);
        this.events.push({
          node: request.node,
          clientId: client.id,
          degraded: index > 0,
          at: Date.now(),
        });
        return response;
      } catch (error: unknown) {
        const failure =
          error instanceof LlmError ? error : new LlmError('server', String(error), false);
        lastError = failure;
        this.recordFailure(client.id);
        this.events.push({
          node: request.node,
          clientId: client.id,
          degraded: index > 0,
          error: failure.message,
          at: Date.now(),
        });
        // 鉴权失败说明配置有问题，换备用模型也救不了，直接抛。
        if (failure.kind === 'auth') throw failure;
      }
    }

    throw lastError ?? new LlmError('server', '没有可用模型', false);
  }

  private isOpen(clientId: string): boolean {
    const breaker = this.breakers.get(clientId);
    if (!breaker || breaker.openUntil === 0) return false;
    if (Date.now() >= breaker.openUntil) {
      this.breakers.set(clientId, { failures: 0, openUntil: 0 });
      return false;
    }
    return true;
  }

  private recordFailure(clientId: string): void {
    const breaker = this.breakers.get(clientId) ?? { failures: 0, openUntil: 0 };
    breaker.failures += 1;
    if (breaker.failures >= this.failureThreshold) {
      breaker.openUntil = Date.now() + this.cooldownMs;
    }
    this.breakers.set(clientId, breaker);
  }

  private recordSuccess(clientId: string): void {
    this.breakers.set(clientId, { failures: 0, openUntil: 0 });
  }
}
