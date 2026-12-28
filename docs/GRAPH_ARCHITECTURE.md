# calcite 图架构层设计

> 方解石提纯内核的「图架构层」：图怎么定义、怎么编译、怎么运行、怎么持久化与恢复。
> 单 Agent 的思考/动手能力来自 pi 内核；本层只负责**多 Agent 的协作语义**。

## 1. 分层

```
图定义(GraphDef) → 诊断/编译(ExecutionPlan) → 运行时(MessageFlowRuntime) → 节点执行器(NodeExecutor=pi 会话)
                          ↑                          ↑
                     GraphStore（版本/快照）      RunStore（事件/检查点/消息）
```

- **contract**：类型 + 端口（NodeExecutor / EventSink / CheckpointStore / ArtifactStore），零依赖。
- **graph**：纯逻辑，无 I/O。
- **runtime**：只编排，不碰 LLM/文件。
- **node-agent / tools / artifacts / store**：端口实现，可替换。

## 2. 节点种类契约

| kind | 角色 | 输入 | 输出 | 工具约束 | 运行时行为 |
|---|---|---|---|---|---|
| `white` | 输入源 | 无必需入边 | 默认内容 / 上游注入 | 无 | **纯节点**，不调 LLM；`active=true` 推送 `defaultContent`，`supply=limited` 限量 |
| `engineer` | 执行 | 交接内容 | 产出 | 默认 read/write/bash + 领域工具 | 产出复制到所有下游数据边；只能报错不能提问 |
| `inspector` | 验收 | 产出 + 可选验收条件 | 判定 | `inspector_verdict` + 只读 | 结构化判定；PASS→**原产出**下游；REJECT→沿 reject 边回流 |
| `black` | 输出 | 汇聚多上游 | 文件产物 | 无 | **纯节点**，不调 LLM；原子写 + 版本化 |
| `planner` | 规划 | 目标 | 子任务清单 | `submit_plan` | 清单以 JSON 交付下游 |
| `reader` | 检索 | 目标 | 素材 | **强制只读**（read/grep/find/ls），声明里的写类工具被剥离 | 只读，不写 |
| `agent` | 通用 | 交接内容 | 产出 | 由 persona/边契约表达 | 可选 `assistant.submit_spec` 出结构化需求 |

## 3. 边与 Barrier

- `required` 边 = **Barrier**：节点的**所有** required 入边都到齐才开工。
- `optional` 边：本批次没有就跳过，不阻塞。
- **`reject` 边永不作为 Barrier**（反馈通道；算入屏障会死锁）。
- `reject` 边起点必须是 `inspector`（诊断 error）。
- 运行期图拓扑只读；编辑产生新图/新版本。

## 4. 运行时状态机

节点状态：`idle → running → complete | failed`；REJECT 把上游打回 `idle`（`forceReady`）。

```
每步：取所有 (idle 且 (forceReady 或 Barrier 到齐)) 的节点 → 逐个执行 → 投递 → 写检查点
终止：无就绪节点 → 全部 complete/failed = completed，否则 blocked；失败即 failed
```

- 执行器返回 `verdict=REJECT`：`rejectCount++`；`>= maxLoopCount` → failed；否则 reason 沿 reject 边回流。
- 执行器返回 `error`：节点 failed，整跑 failed。
- 节点消息（含 REJECT 理由）逐条落 `messages.jsonl`。

## 5. 持久化与恢复

| 内容 | 位置 | 语义 |
|---|---|---|
| 事件流 | `runs/<runId>/events.jsonl` | 只追加、零截断、可重放；seq 单调，重开回填 |
| 检查点 | `runs/<runId>/state.json` | 每步后原子写；含节点状态/循环/pending |
| 节点消息 | `runs/<runId>/messages.jsonl` | 交接历史 |
| 图版本 | `graphs/versions/<id>/<n>.json` | 保存 bump 版本 + 索引 |
| 运行快照 | `graphs/runs/<id>/<runId>.json` | 启动定格「当时那张图」 |

恢复：`--resume --run-id` 从最新检查点续跑；崩溃那一轮重做（**至少一次**语义）。
损坏行直接报错，不静默截断。

## 6. 上限（limits）

只保留**真正接线**的两个上限（未接线的不写进契约）：

| 变量 | 含义 | 默认 |
|---|---|---|
| `CALCITE_MAX_LOOP` | REJECT 循环上限（0 = 首次 REJECT 即失败） | 5 |
| `CALCITE_MAX_CONCURRENT` | 同批 ready 节点并发上限（0 = 不限） | 0 |

- `resolveLimits()` 三级覆盖（默认 < env < 显式），用于展示；
- `resolveExplicitLimits()` 只返回**显式且合法**的字段供运行时覆盖图级值——
  非法 env 一律忽略，不会回默认后静默盖掉图里的声明。
- 工具轮数 / HTTP 超时 / 上下文压缩属 pi 内核侧设置，本框架不重复摆旋钮。

## 7. 并发与调度

- 同一批 ready 节点**并行执行**；`ConcurrencyScheduler` 控制并发上限（`maxConcurrent`，0=不限）。
- `Scheduler` 是端口（`tryAcquire` / `release` / `running`），预算（token）维度留待扩展。
- 检查点**按批**写（一批跑完再落），事件序号同步分配不会撞号。
- 上限同样受 `resolveLimits()` 三级覆盖（env：`CALCITE_MAX_CONCURRENT`）。

## 8. 监督与交互（骨架）

- `Supervisor` 端口 + `LocalSupervisor`：`ask()` 挂起、`list()` 列出待答、`answer()` 应答。
- 节点用 `ask_human` 工具发起提问（目前 inspector）；运行时发 `run_waiting` / `run_resumed`，
  检查点状态 `waiting`。无人值守时可注入 `autoAnswer`。
- 计划审批 / preflight / 干预的完整语义待后续层补齐（端口已在）。

## 9. 动态孕育（spawn）

- 节点（engineer/agent）可经 `spawn_agent` 工具**孕育临时子代理**：运行时用同一 `createExecutor`
  建一个一次性 NodePlan，串行于父节点回合内执行，结果回传工具输出。
- 事件进同一条流：`spawn_started` / `spawn_completed` / `spawn_failed`；子代理 id 默认 `spawn-<父>-<n>`。
- 子代理失败**不拖垮整跑**（工具拿到 isError，父节点自行决定如何处理）。
- 骨架边界：子代理不是图节点，不进 Barrier/检查点；真正的**动态图拓扑**（fan-out 成 N 个图节点）未做。

## 10. 动态图拓扑（fan-out）

- 节点声明 `fanout`（工人模板 + join 方式）且产出清单时，运行时**展开成 N 个临时工人节点**，
   id = `<父>#<序号>`，同批受 `maxConcurrent` 约束并行执行，结果**按清单顺序**汇聚给下游。
- 事件：`fanout_expanded` / `fanout_worker_started` / `fanout_worker_completed` / `fanout_worker_failed`；
   consumes 进主流，检查点可见（可重放）。单个工人失败**不拖垮整跑**。
- 与 `spawn_agent` 的区别：spawn 是**回合内子代理**（不进图、不并发）；fan-out 是**图内展开**
  （进调度器并发、进事件/检查点）。两者可组合。

## 11. 对外契约面

- `packages/rpc`：`RpcRegistry`（白名单 + 分发）+ `createRpcRegistry`（最小方法面）+
  `WorkspaceRunCatalog`（只读 run 查询）。**传输层不在本仓库**。
- 方法集：system / graph / run / supervise，以 `system.list_methods` 为单一真相。
- 详见 [RPC_SURFACE.md](RPC_SURFACE.md)。

## 12. 测试金字塔

| 层 | 位置 | 内容 |
|---|---|---|
| 单元 | `tests/unit/` | graph 诊断/编译、store 原子写/事件/版本、limits |
| 集成 | `tests/integration/` | 假执行器跑 Barrier/可选/REJECT/上限/纯节点/失败/恢复 |
| 端到端 | `tests/e2e/` | 真 LLM 全图（7 种类 + 回流），产物落盘 |

## 13. 全图示例

`apps/runner/examples/full-graph.json`：white→planner→reader→engineer→inspector→agent→black，
含 1 条可选边（planner→engineer）、1 条可选验收条件（source→inspector）、1 条 reject 回流。
真跑结果：inspect 首次 REJECT（脚本路径不符）→ 工程师返工 → PASS → 产物 `outputs/script.py` 可运行。


## Wave 30：LangGraph 级图 Agent 基层与节点套件（2026-12）

在不增加底层 7 原语的前提下，补齐了用图单元组装 LangGraph 式 Agent 的全部核心机制（详见 `docs/waves/wave-30-spec.md`）：

1. **黑板 `messages` + 字段级 Reducer**：支持 `replace / append / append_by_id / merge_shallow`，多路写入与 `statePatch` 原子归并。
2. **显式 ReAct 回路（`builtin:agent-llm-step` ↔ `builtin:tool-node`）**：`worker.stepMode="single_turn"` 仅单步推理并输出 `tool_calls / final`；`builtin:tool-node` 0-LLM 并行执行工具、归并 `role="tool"` 消息并沿 `return` 边回流；静态诊断原生放行受 `maxIterations` 约束的标准 ReAct 回路。
3. **节点级 HITL 断点（`interrupt.before / after`）**：任意节点可勾选前置/后置人工中断并改写载荷或黑板状态（`editedPayload / editedState`）。
4. **动态并发 Map-Reduce（`subgraph.mapMode`）**：`chamber` 与子图支持按数组动态并发派生 N 路子执行并有序汇总。
5. **`threadId` 多会话 Checkpointer 与 Time-Travel Fork**：Webhook 通过 `sessionKeyPath` 提取 `threadId`，运行时按线程隔离黑板与检查点链，支持 `forkFromCheckpointId` 分叉重跑。
