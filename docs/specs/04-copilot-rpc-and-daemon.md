# 详设 04：AI 副驾驶（`@calcite/copilot`）、RPC 协议（`@calcite/rpc` v2）与守护进程（`apps/daemon`）内部架构

> 本文档是 [ARCHITECTURE_MASTER_PLAN.md](../ARCHITECTURE_MASTER_PLAN.md) §6–§7 的**方法内部实现级展开**，精确规定 AI 建图自修复闭环、RPC 中间件管道与错误码协议、以及 SSE 零丢包断线续传的并发衔接算法。

---

## 1. `@calcite/copilot` —— `GraphCopilotService` 内部架构

### 1.1 设计原则：受限工具 + 自动预演自修复 + 永不偷写磁盘
AI 副驾驶底层同样跑在 `pi` `AgentSession` 上，但**彻底剥离**文件写入与 bash 工具，只提供 4 个图域受限工具，并且**只吐出经过 `GraphEditor.validate()` 校验的 `CopilotProposal`**，最终落盘权 100% 归用户点击确认后的 `GraphEditor.apply()`。

### 1.2 上下文压缩装配（防大图撑爆 Prompt）
每次调用 `proposeFromPrompt` / `proposeRepair` 前，`buildCopilotContext(graphId)` 构造紧凑上下文：
1. **预制件精简目录**：每个预制件只传 `{ id, name, primitive, toolMode, outputMode, oneLineDesc }`（单条 ≤240 字节，30 个预制件不到 2K tokens；240 而非 120，是为中文/emoji 名称留出一句话描述的预算）。
2. **当前图摘要**：只传 `{ id, version, blackboardKeys, nodes: [{ uid, prefabId, label, execMode, overridesKeys }], edges: [{ id, from, to, kind, conditionRoute }] }`——**不传**冗长 `persona` 全文与历史留档，需要看某节点详情时由模型调 `inspect_node(uid)` 按需读取。
3. **诊断清单**：若为修图模式，直接附带 `diagnoseGraph()` 的结构化 `GraphDiagnostic[]`。

### 1.3 `proposeFromPrompt` / `proposeRepair` 内部自修复闭环

```text
proposeFromPrompt(graphId, userPrompt, opts)
  ├─ 1. 构造一次性内存态 pi 会话（SessionManager.inMemory），挂载受限工具：
  │     • list_prefabs(filter?)        — 按类别查可用预制件
  │     • inspect_node(uid)            — 查看指定节点完整配置
  │     • validate_ops(ops[], suggestedPrefabs?) — 调 GraphEditor.validate(graphId, ops)，
  │       若带 suggestedPrefabs 则在内存覆盖 PrefabRegistry 视图后试演（P1-37，不写盘）
  │     • submit_proposal(summary, ops[], suggestedPrefabs?) — 提交最终提案（写入 proposalSink）
  │     P0-06：会话必须显式传 tools: [list_prefabs, inspect_node, validate_ops, submit_proposal]
  │            + customTools，创建后断言 getActiveToolNames() 严格等于该集合。
  │
  ├─ 2. 自动自修复循环（最多 2 轮校正）：
  │     Round 1: 把用户需求 + 精简上下文喂给模型，要求先调 validate_ops 再 submit_proposal；
  │     校验 proposalSink.ops：
  │       再由内核独立执行一次 GraphEditor.validate(graphId, ops)（不轻信模型声称“已通过”；
  │       若提案带 suggestedPrefabs，同样在内存覆盖视图下复验，P1-37）；
  │       - 若 errors.length === 0 -> 跳出循环，直接返回 CopilotProposal！
  │       - 若 errors.length > 0 且 round < 2 ->
  │           把真实 errors[] 经 sendUserMessage 回喂模型要求修正 ops（例如自动补齐 XOR 汇合或修正 reject 起点）；
  │
  └─ 3. 返回 CopilotProposal { id, summary, ops, diagnostics, suggestedPrefabs }
        ※ 即便 2 轮后仍有未解 error，也如实连同 diagnostics 返回给前端（禁用“直接应用”按钮，高亮红标供人工改）。
```

---

## 2. `@calcite/rpc` v2 内部中间件管道与统一错误协议

### 2.1 分层分发管道（`RpcRegistry.dispatch(ctx, method, params)`）

```text
Incoming JSON-RPC Request { id, method, params }
  │
  ├─ Layer 1 [白名单查找]
  │   查 methods.get(method) -> 不存在返回标准错误 code = -32601 (METHOD_NOT_FOUND)
  │
  ├─ Layer 2 [TypeBox 参数契约校验]
  │   所有注册方法必须声明 TypeBox paramSchema；
  │   校验失败立即返回 code = -32602 (INVALID_PARAMS) + 精确字段路径列表（绝不让 undefined 透进内核）
  │
  ├─ Layer 3 [路径与 ID 安全守门]
  │   自动对含 graphId / runId / branchId / nodeUid / prefabId 的参数执行 assertSafeId；
  │   对含 path 的参数执行 assertSafeRelativePath（防路径穿越在入口统一拦截）
  │
  ├─ Layer 4 [业务执行 + 领域错误映射]
  │   调用 handler(params, ctx)
  │   捕获领域异常并映射为标准 JSON-RPC 2.0 整数错误（P1-29）：
  │     error.code 为整数（-32601 / -32602 / -32000+n），领域码放 error.data.domainCode；
  │     error.httpStatus 仅作传输层提示，error.data 携带结构化数据：
  │     • GraphConflictError      -> http 409, domainCode: GRAPH_VERSION_CONFLICT
  │     • CompileError / OpError  -> http 422, domainCode: GRAPH_VALIDATION_FAILED
  │     • BudgetExceededError     -> http 402, domainCode: BUDGET_EXCEEDED
  │     • ResourceNotFoundError   -> http 404, domainCode: RESOURCE_NOT_FOUND
  │     • ArchiveCorruptError     -> http 500, domainCode: STORAGE_CORRUPT（fail-loud）
  │     • PrefabError             -> http 422, domainCode: PREFAB_ERROR
  │
  └─ Layer 5 [结构化响应]
      返回 { jsonrpc: "2.0", id, result } 或 { jsonrpc: "2.0", id, error: { code, message, httpStatus, data } }
```

### 2.2 `RunController` 进程内运行管理器（接在 `apps/daemon` 中）
负责把无状态的 RPC 映射到有状态的活跃运行实例：
- `activeRuns: Map<string, { runtime: MessageFlowRuntime; supervisor: LocalSupervisor; abort: AbortController; graphId: string; branchId: string }>`
- **防同分支并发写撞车锁**：同一 `(graphId, branchId)` 同时只允许 **1 个**活跃运行（不同 `graphId` 或不同 `branchId` 可并发跑，但若共用主工作区写文件，受工作区级 `WorkspaceWriteLock` 协调）。
- `start()`：创建 `RunStore`、写 `run.json`、调用 `graphStore.snapshotRun()` 定格拓扑快照、挂接 `EventBusSink` 后异步启动 `runtime.run()`，立即返回 `{ runId }`（不阻塞 HTTP 请求）。
- `stop(runId)`：调用 `runtime.cancel()` + 清理 `activeRuns`。
- **P1-30（部分）**：`WorkspaceWriteLock`（`apps/daemon/write-lock.ts`）已实现，需接入 `captureSnapshot/restoreSnapshot/clearNodes(rollback)/worktree` 路径。
- **P1-39（部分）**：run 目录当前仍 `<workspace>/runs`，与 §1 的 `.calcite/graphs/<graphId>/runs/` 待统一。

---

## 3. `apps/daemon` 本地守护进程与 SSE 无缝续传架构

### 3.1 为什么 SSE 断线重连容易漏事件 / 重复事件？
常见踩坑写法：先读磁盘 `events.jsonl` 发历史，再订阅内存 `EventBus`——**在“读完磁盘”到“挂上订阅”的几毫秒窗口里产生的事件会永久丢失**；反过来如果先订阅再读磁盘，又会出现重复事件。

### 3.2 `DaemonEventHub` 零丢包、零重复精确算法

```text
GET /events/stream?runId=R&afterSeq=K
  │
  ├─ Step 1 [先挂内存缓冲订阅，不立即写 socket]
  │   创建 buffer: RuntimeEvent[] = []
  │   sub = eventBus.subscribe(runId, (ev) => {
  │     if (replaying) buffer.push(ev)
  │     else writeSseFrame(res, ev)
  │   })
  │
  ├─ Step 2 [从磁盘回放 seq > K 的历史事件]
  │   lastSentSeq = K
  │   diskEvents = runCatalog.eventsAfter(runId, K) // 顺序扫描 events.jsonl，返回 seq > K
  │                // P1-28：读取支持 toleratePartialTail，忽略并发追加的未换行半行
  │   for ev of diskEvents:
  │     writeSseFrame(res, ev)
  │     lastSentSeq = ev.seq
  │
  ├─ Step 3 [原子排空缓冲并切换直推（按 seq 去重）]
  │   for ev of buffer:
  │     if ev.seq > lastSentSeq:
  │       writeSseFrame(res, ev)
  │       lastSentSeq = ev.seq
  │   buffer.length = 0
  │   replaying = false
  │
  └─ Step 4 [保活与清理]
      每 15s 发送 `: ping\n\n` 心跳；
      res.on("close") -> sub.unsubscribe()，零内存泄漏。
```

- **额外订阅频道**：除 `runId` 级事件流外，提供 `graphId` 级控制通道 `GET /events/stream?graphId=G`，推送 `graph_version_bumped`、`staleness_updated`、`blackboard_updated`、`branch_switched`，保证多标签页/双核视图实时同步。

### 3.3 安全边界与生命周期管理
1. **本地绑定与鉴权**：默认仅绑定 `127.0.0.1:<port>`（随机空闲端口或 `--port 19420`），启动时生成 32 字节随机 `CALCITE_DAEMON_TOKEN` 写入 `.calcite/daemon.lock`（权限 `0600`），所有 `/rpc` 与 `/events/stream` 请求校验 `Authorization: Bearer <token>`（SSE 支持短期 ticket query 参数）并校验 `Origin` 仅允许 `http://127.0.0.1:*` / `http://localhost:*` / `file://`。
2. **工作区写互斥**：所有快照/回滚/局部清理与 worktree 写节点执行需持 `WorkspaceWriteLock`（P1-30），跨分支并发写默认串行。
3. **优雅退出（`SIGINT / SIGTERM`）**：
   - 遍历 `activeRuns` 调用 `runtime.pause("daemon_shutdown")`（等待最多 5s 让当前节点落完检查点 `state.json`，超时强杀子进程组）；
   - 释放未合并的临时锁，删除 `.calcite/daemon.lock`，确保下次重启可直接 `run.resume`。

---

## 4. 红队销项修订（2026-12-04 已落地）

> 本节为 AUDIT-REDTEAM-v2 §7 在 spec 04 的同步；与前述正文冲突处以本节为准。

- **P0-06**：Copilot 会话显式 `tools` 白名单（4 个）+ `customTools`，创建后硬断言 `getActiveToolNames()`。
- **P1-28（部分）**：`EventLog` 支持 `toleratePartialTail`；`DaemonEventHub` 4 步零丢包；runtime seq 单一权威/落盘接线待收口。
- **P1-29**：`rpc/protocol-v2.ts` 采用标准 JSON-RPC 2.0 整数 `error.code` + `data.domainCode` + 零依赖参数 schema。
- **P1-30（部分）**：`WorkspaceWriteLock` 已在 `apps/daemon/write-lock.ts` 实现，待接入快照/回滚/清理/worktree。
- **P1-37**：`validate_ops` 支持 `suggestedPrefabs` 内存覆盖预演（零写盘）。
- **P1-39（部分）**：worktree 短 id；run 目录路径待统一。
