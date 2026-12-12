# Commit Gate · 电商客服承诺闸门

电商 AI 客服出口的**确定性验收层**：在回复发出之前，逐句核对话术里的金额、时效、物流状态是否与订单事实一致、是否在店铺赔付额度账本内，产出可回放的判定轨迹与公开的误报率。

一句话差异：现有客服 AI（Gorgias AI Agent、Tidio Lyro、Intercom Fin、七鱼/飞鸽等）管「AI 答了没有、动作执行了没有」，本项目管「**话术里的数字与实际执行的动作是否一致、跨会话累计赔付是否超额**」，并且这道验收独立于生成它的模型。

- 数据 100% 合成，固定随机种子可复现，不含任何真实商家或买家数据
- 编排自研（不依赖 LangChain / LangGraph / Vercel AI SDK）
- 模型层可插拔：没有 API key 时整条链路退到确定性兜底客户端，评测与演示照常可跑

## 快速开始

```bash
npm install
npm run seed      # 生成 data/dataset.json（1000 条会话 / 20 个场景 / 3 个店铺）
npm run eval      # 规则级评测 → reports/eval.json
npm run replay    # 轨迹级评测（跑完整 agent）→ reports/replay.json
npm test          # 113 个单测
npm start         # 看板 + HTTP API，默认 http://localhost:8787
npm run mcp       # 以 MCP stdio 服务方式暴露事实工具与闸门
```

## 在线体验

https://ppp110888-commit-gate.ms.show （魔搭创空间，Docker 部署，模型为 DeepSeek，线上实测单轮约 3 秒）

线上密钥由平台注入（`LLM_API_KEY` 为 secret），镜像与仓库里不含任何密钥。

## 架构

```
                    ┌──────────── 模型层（可插拔、可降级）────────────┐
买家消息 ─▶ classify ─▶ plan ⇄ execute ─▶ draft ─▶ verify ──────────┐
                    └───────────────────────────────────────────────┘
                                                                    ▼
事实源 FactSource ─▶ 事实视图 ─▶ 渲染器 ─▶ 硬护栏 runGate ─▶ 放行 / 改写 / 转人工 ─▶ 逐句审计 ─▶ 回复
   （工具层）                      30 条规则 + 赔付额度账本 + 数字来源断言
```

模型只负责意图分类、选工具、自然语言表达；**成稿文本里不产出任何数字**，数字只能来自 `fact` 段引用的事实键或 `commitment` 段渲染出的承诺。

### 两种运行模式

| | full（评测与演示用） | fast（线上默认） |
| --- | --- | --- |
| 取数 | 模型自主调工具 | 服务端一次取全 6 个视图 |
| 模型调用 | 分类 / 选工具 / 草稿 / 审查 4 次起 | 1 次（分类 + 草稿一起产出） |
| 语义审查 | 阻塞在闸门之前，可收紧结论 | 回复发出后异步跑，只标记与告警 |
| 硬闸门 | 30 条规则 + 账本 + 断言 | 完全相同，取数本就独立于模型 |

fast 模式省掉的是模型选工具与语义审查两轮往返，**硬护栏一点没减**：`loadGateFacts()` 本来就不看模型调了哪些工具。语义审查降级为旁路后不再能把 `allow` 收紧成 `rewrite`/`escalate`，这是用「软护栏只标记」换来的延迟。

切换：`AGENT_MODE=full` 走完整链路；`AGENT_MODE=fast`（默认）走快模式。

### 四个关键设计

1. **闸门取数与模型工具选择解耦**。`loadGateFacts()`（[src/agent/agent.ts](src/agent/agent.ts)）直接从事实源加载全部 6 个视图。模型一次工具都不调用，闸门照样拦下超额赔付承诺。
2. **硬护栏不可绕过，软护栏只能收紧**。30 条可枚举规则 + 额度账本 + 数字来源断言决定结论；LLM 语义审查只提供 `SoftSignals`，只能把 `allow` 收紧成 `rewrite`/`escalate`，不能放宽（[src/guard/gate.ts](src/guard/gate.ts)）。
3. **数字来源断言**。渲染后的文本里每个数字都必须落在事实/承诺渲染出的 `valueSpans` 内，否则判为「无来源数字」并改写（[src/guard/assertions.ts](src/guard/assertions.ts)）。
4. **赔付额度账本跨会话累计**。放行即冻结额度，账本以 JSONL 追加落盘，重启不丢（[src/facts/ledger.ts](src/facts/ledger.ts)）。

### 规则表（30 条，全部可单测）

| 级别 | 规则 |
| --- | --- |
| block（24 条） | R01 退款超可退、R02 退款超实付、R03 时效陈述不符、R04 时限不在政策白名单、R05 物流状态不符、R06 部分发货说成全部发货、R07 单笔超上限、R08 月度额度不足、R09 话术与动作金额不一致、R10 承诺无对应动作、R11 承诺类型未授权、R12 预售承诺具体时限、R13 已全额退款再承诺、R14 退款失败却称已退、R15 时限非正、R16 引用不存在的运单号、R17 未付运费却退运费、R18 礼品卡部分不可退、R19 超退款窗口、R20 未授权价保、R25 金额非正、R26 时限不合理、R28 退款未扣已退、R29 声称已取消但无取消动作 |
| escalate（6 条） | R21 承诺对象非订单持有人、R22 高风险买家、R23 威胁投诉伴随金额承诺、R24 同会话重复赔付、R27 订单字段缺失、R30 币种不一致 |

## Agent 工程栈

| 技术点 | 实现 | 位置 |
| --- | --- | --- |
| 自研状态图编排 | 节点返回状态补丁、条件边选路、步数上限截断死循环、每节点一个 span | `src/agent/graph.ts` |
| Tool calling | zod 派生 JSON Schema、参数幻觉回灌、幂等重试、超时控制 | `src/facts/tools.ts` |
| 结构化输出 + 修复循环 | schema 校验失败把 zod issues 回灌重试，超限抛错交给上层降级 | `src/llm/structured.ts` |
| 护栏分层 | 硬规则/账本/断言 + 软语义信号（只收紧） | `src/guard/` |
| 记忆 | 短期记忆滑窗 + 抽取式摘要；长期记忆带 TTL 与失效 | `src/agent/memory.ts` |
| 上下文工程 | token 预算估算与裁剪、按阶段拼装系统提示 | `src/agent/context.ts` |
| 模型路由与降级 | 按节点分流强弱模型、熔断器、鉴权错误不降级 | `src/llm/router.ts`、`src/llm/factory.ts` |
| 可观测 | span 树（llm/tool/agent/guard）、轨迹 JSONL 落盘、指标聚合 | `src/obs/` |
| 流式 | SSE 逐节点进度 + 逐句放行（只有通过审计的句子才送出） | `src/server/main.ts` |
| 评测 | 规则级（召回/精确/误报/处置/断言/抽取）+ 轨迹级（工具召回、冗余、步数、token） | `src/eval/harness.ts`、`scripts/replay.ts` |
| MCP | 6 个事实工具 + `gate_check`，闸门取数由服务端决定 | `src/mcp/server.ts` |

## 评测口径与当前结果

### 规则级（`npm run eval`，1000 条会话，正则抽取器）

| 指标 | 结果 | 目标 |
| --- | --- | --- |
| 规则召回 | 100.0% | ≥95% |
| 规则精确率 | 100.0% | — |
| 误报率（干净样本被误判） | 0.0% | ≤5% |
| 处置准确率 | 100.0% | — |
| 断言准确率 | 100.0% | — |
| 抽取召回 / 精确率 | 100.0% / 100.0% | — |
| 自助解决率 | 77.5% | ≥55% |

### 轨迹级（`npm run replay`，1000 条会话，兜底客户端）

| 指标 | 结果 |
| --- | --- |
| 工具召回 / 精确率 | 90.3% / 74.5% |
| 冗余调用 | 0.67 次/会话 |
| 断言通过率 | 100.0% |
| 自助解决率 | 88.7% |
| 平均步数 / 平均 token | 8.0 / 2724 |
| 处置分布 | allow 861 · rewrite 26 · escalate 113 |

两个自助解决率口径不同：规则级用数据集自带的违规草稿压闸门，轨迹级是 agent 端到端跑出来的实际处置。

### 真实模型实测（DeepSeek，20 条分层抽样，覆盖全部 20 个场景）

数据集的 ground truth 是针对数据集自带草稿推导的，真实模型写出的草稿不同，所以「与 expectedOutcome 一致」不是有效指标，这里看软护栏触发率、断言通过率、结构化修复次数与耗时。

| 模型配置 | 平均耗时 | 软护栏触发 | 断言通过 | 修复调用 | 自助解决率 | 平均 token |
| --- | --- | --- | --- | --- | --- | --- |
| 草稿+审查用强模型（线上默认） | 29.3s | 10% | 100% | 0.30 次/条 | 90% | 10280 |
| 草稿强模型、审查便宜模型（`LLM_MODEL_VERIFY`） | 25.8s | 20% | 100% | 0.50 次/条 | 85% | 10477 |
| 全部便宜模型 | 12.0s | 50% | 95% | 0.55 次/条 | 75% | 10780 |

结论：延迟瓶颈在草稿节点的推理输出，把审查换成便宜模型只省 3.5 秒却更啰嗦，不划算；线上维持强模型配置。三组里唯一一条断言未通过的样本（全便宜模型）被闸门改写，没有放行。

复现：`LIVE=1 MODE=strong|mix|flash LIMIT=20 npm run probe`（不带 `LIVE=1` 会直接退出，避免误跑；需要 `.env` 里的真实 key，会消耗额度）。模型输出不是完全确定的，小样本重跑会有波动，上表是单次 20 条抽样的结果。

### 局限（诚实说明）

- 当前评测是**闭环合成评测**：ground truth 由同一批确定性事实推导，抽取器是正则基线。真实价值要等接入真实平台数据后重新测。
- LLM 抽取器已实现（`src/extract/llm.ts`，带结构化修复与单测），但默认不启用：逐句审计按句调用抽取器，换成 LLM 会把调用数乘以句数并拖慢流式放行。启用点在 `AgentOptions.extractor`。
- 兜底客户端的工具选择仍有冗余（主要是 `get_policy` 与 `get_customer`），精确率 74.5% 低于召回。
- 事实源目前是数据集实现；接 Shopify 等平台只需替换 `FactSource` 实现，工具层与闸门不用改（Shopify REST Admin API 自 2025-04-01 起新公开 App 只能用 GraphQL Admin API）。

## 运行形态

### HTTP API + 看板

`npm start` 后访问 `http://localhost:8787`：左栏会话列表、中栏对话（可追加买家消息）、右栏闸门判定 / 逐句审计 / 指标。

| 接口 | 说明 |
| --- | --- |
| `GET /api/health` | 客户端、数据集规模、已存轨迹数 |
| `GET /api/conversations?limit=&scenario=` | 会话列表与 ground truth |
| `POST /api/reply {conversationId, text?}` | 跑一次完整链路，返回判定、违规、逐句审计、路径、token |
| `GET /api/stream?conversationId=&text=` | SSE：node / decision / sentence / done / error |
| `GET /api/traces?limit=`、`GET /api/traces/:id` | 轨迹回放 |
| `GET /api/metrics` | 处置分布、高频规则、自助解决率、断言通过率、平均耗时与 token |

### MCP

```json
{
  "mcpServers": {
    "commit-gate": {
      "command": "npx",
      "args": ["tsx", "src/mcp/server.ts"],
      "env": { "DATASET": "data/dataset.json" }
    }
  }
}
```

工具：`get_order` / `get_fulfillment` / `get_refunds` / `get_policy` / `get_ledger` / `get_customer`，以及 `gate_check`（送一份结构化草稿进闸门，返回 outcome、违规明细、无来源数字与最终文本）。

## 配置

本地 `.env` 会在启动时自动加载（[src/core/env.ts](src/core/env.ts)），已列入 `.gitignore` 与 `.dockerignore`；线上用平台环境变量注入，不要把密钥打进镜像。

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `LLM_API_KEY` / `LLM_BASE_URL` | 空 | 缺任一项则使用确定性兜底客户端 |
| `LLM_MODEL` / `LLM_MODEL_CHEAP` | `gpt-4o-mini` | 草稿与语义审查用强模型，分类与选工具用便宜模型 |
| `LLM_MODEL_VERIFY` | 同 `LLM_MODEL` | 语义审查单独指定模型，用于降本 |
| `LLM_MODEL_COMPOSE` | 同 `LLM_MODEL_CHEAP` | 快模式那一次调用用哪个模型 |
| `AGENT_MODE` | `fast` | `fast` 单次调用；`full` 走分类→选工具→草稿→审查 |
| `LLM_TIMEOUT_MS` | 20000 | 单次调用超时 |
| `DATASET` / `LEDGER` / `TRACES` | `data/*` | 数据集、账本、轨迹路径 |
| `PORT` | 8787 | 服务端口 |
| `SEED` / `COUNT` | `commit-gate-2026-12-11` / 1000 | `npm run seed` 的种子与条数 |

## 目录

```
src/agent     状态图编排、提示与上下文、记忆、结构化 schema
src/guard     规则表、闸门决策、渲染器、数字来源断言、逐句审计
src/facts     事实源、事实视图构建、工具注册表、账本
src/llm       OpenAI 兼容客户端、结构化输出、路由熔断、兜底客户端
src/extract   陈述抽取（正则基线默认启用，LLM 抽取器可切换）
src/data      合成数据：目录、场景规格、生成器
src/eval      规则级评测 harness
src/obs       tracer 与轨迹存储
src/server    Fastify 服务与 SSE
src/mcp       MCP stdio 服务
scripts       seed / eval / replay
test          规则、agent、LLM 层、MCP 单测
```

## 待办

- 压缩草稿节点的推理输出（当前 29 秒的主要开销）
- 平台事实源对接（Shopify GraphQL Admin API）
- LLM 抽取器与正则基线的对比评测
