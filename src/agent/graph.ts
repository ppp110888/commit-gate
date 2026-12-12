import type { Tracer } from '../obs/tracer.js';

export const END = '__end__' as const;
export type EdgeTarget = string | typeof END;

export interface NodeContext {
  tracer: Tracer;
  signal?: AbortSignal;
}

export interface GraphNode<S> {
  id: string;
  run(state: S, ctx: NodeContext): Promise<Partial<S> | void> | Partial<S> | void;
}

/** 边可以是固定目标，也可以是读状态后选路的函数。 */
export type Edge<S> = EdgeTarget | ((state: S) => EdgeTarget);

export interface GraphRunResult<S> {
  state: S;
  path: string[];
  halted: 'end' | 'max_steps' | 'abort';
}

export interface GraphRunOptions<S> {
  maxSteps?: number;
  /** 每步结束后回调，用于落检查点与流式推送 */
  onStep?: (nodeId: string, state: S) => void | Promise<void>;
}

export class GraphError extends Error {}

/**
 * 自研状态图：节点返回状态补丁，边决定下一跳。
 * 不引入任何编排框架，循环、选路、步数上限与检查点都在这里显式表达。
 */
export class StateGraph<S extends object> {
  private readonly nodes = new Map<string, GraphNode<S>>();
  private readonly edges = new Map<string, Edge<S>>();
  private entry: string | null = null;

  addNode(node: GraphNode<S>): this {
    if (this.nodes.has(node.id)) throw new GraphError(`重复节点：${node.id}`);
    this.nodes.set(node.id, node);
    return this;
  }

  addEdge(from: string, to: Edge<S>): this {
    if (!this.nodes.has(from)) throw new GraphError(`边的起点不存在：${from}`);
    this.edges.set(from, to);
    return this;
  }

  setEntry(id: string): this {
    if (!this.nodes.has(id)) throw new GraphError(`入口节点不存在：${id}`);
    this.entry = id;
    return this;
  }

  nodeIds(): string[] {
    return [...this.nodes.keys()];
  }

  async run(initial: S, ctx: NodeContext, options: GraphRunOptions<S> = {}): Promise<GraphRunResult<S>> {
    if (!this.entry) throw new GraphError('未设置入口节点');
    const maxSteps = options.maxSteps ?? 24;
    let state = initial;
    const path: string[] = [];
    let current: EdgeTarget = this.entry;

    for (let step = 0; step < maxSteps; step += 1) {
      if (ctx.signal?.aborted) return { state, path, halted: 'abort' };
      if (current === END) return { state, path, halted: 'end' };

      const node = this.nodes.get(current);
      if (!node) throw new GraphError(`未知节点：${current}`);

      const span = ctx.tracer.start('agent', node.id, { step });
      path.push(node.id);
      try {
        const patch = await node.run(state, ctx);
        if (patch) state = { ...state, ...patch };
        ctx.tracer.end(span, { path: path.join('>') });
      } catch (error: unknown) {
        ctx.tracer.fail(span, error);
        throw error;
      }

      await options.onStep?.(node.id, state);

      const edge = this.edges.get(node.id);
      if (edge === undefined) throw new GraphError(`节点 ${node.id} 没有出边`);
      current = typeof edge === 'function' ? edge(state) : edge;
    }

    return { state, path, halted: current === END ? 'end' : 'max_steps' };
  }
}
