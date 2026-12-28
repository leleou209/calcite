# 详设 03：运行时引擎 v2（`@calcite/runtime`）、四类执行器与审计子系统（`@calcite/audit`）内部架构

> 本文档是 [ARCHITECTURE_MASTER_PLAN.md](../ARCHITECTURE_MASTER_PLAN.md) §5 的**方法内部实现级展开**，精确规定状态机、惰性求值、AND/XOR 汇合、9 步单节点执行管道、预算熔断、失败拉回画布调试、四类执行器与防造假审计算法。

---

## 1. `MessageFlowRuntime` v2 内部状态机与数据结构

### 1.1 运行期内存节点态 `NodeRT`

```ts
export type RuntimeNodeStatus =
  | "idle"       // 尚未就绪
  | "pruned"     // 被 Mute 或局部执行计划裁剪（不执行）
  | "skipped"    // 上游条件分支全部未命中（逻辑跳过，向下传播 skipped）
  | "running"    // 执行中
  | "waiting"    // 挂起等待人工（Gate / ask_human / 预算超额 / Worktree 冲突）
  | "complete"   // 本轮成功或命中缓存/Pin
  | "failed";    // 重试耗尽且无 error 兜底边

interface NodeRT {
  plan: CompiledNodePlan;
  executor: NodeExecutor | null;
  status: RuntimeNodeStatus;
  /** 按入边收集本轮到达的载荷：edgeId -> { fromNodeUid, fromEntry, edgeKind, content } */
  pending: Map<string, IncomingPayload>;
  /** 已被明确判定为「本轮永不会到达」的入边集合（来源 muted/pruned/skipped/未命中路由） */
  deadIncoming: Set<string>;
  /** 惰性求值开关：位于 exclusiveBranchNodes 里的节点初始为 false，直到其分支被路由命中 */
  demanded: boolean;
  /** REJECT 回流强制就绪（绕过 Barrier） */
  forceReady: boolean;
  rejectCount: number;
  lastRejectReason?: string;
  /** 最近一次收到的原始业务输入（回流时连同被验收产出一起喂回，防无状态执行器失明） */
  lastOriginalInput: string;
  /** 节点最后一次有效产出（供 judge PASS 时透传原产出，而非评审话术） */
  lastProducedOutput?: string;
  suppliedEdges: Record<string, number>; // source limited 配额按出口计数
}
```

### 1.2 惰性求值（Lazy Evaluation）与 AND/XOR/ANY 汇合判定算法

#### 初始化 `demanded` 标记
1. 收集 `plan.exclusiveBranchNodes` 的并集 `conditionalSubgraphSet`。
2. 凡是不在 `conditionalSubgraphSet` 中的节点（且在 `partialPlan.nodesToExecute` 或 `nodesReusedFromSlot` 内），初始 `demanded = true`；在 `conditionalSubgraphSet` 中的节点初始 `demanded = false`。
3. 当一个 `judge / script / gate` 完成并产生 `route = R` 时，调用 `resolveConditionalFan(nodeUid, route)`：
   - 对每一条 `conditional` 出边 `ce`：
     - **命中**（`ce.conditionRoute === R` 或兜底 `"*"` 且无精确匹配）：将 `exclusiveBranchNodes[ce.id]` 中所有节点设为 `demanded = true`（若含该分支专属的独立源节点则立刻具备就绪资格），并把数据投递进 `target.pending.set(ce.id, payload)`；
     - **未命中**：将 `ce.id` 写入 `target.deadIncoming.add(ce.id)`，并递归调用 `propagateDeadBranch(ce.to)`！

#### `propagateDeadBranch(uid)`（彻底消灭条件分支合流死锁）
```text
propagateDeadBranch(uid):
  rt = nodes.get(uid)
  if rt.status !== "idle": return
  aliveBarrierEdges = rt.plan.barrierIncoming.filter(eid => !rt.deadIncoming.has(eid))
  // 若节点原本有 barrier 入边，但现在全死光了且 pending 为空：
  if rt.plan.barrierIncoming.length > 0 && aliveBarrierEdges.length === 0 && rt.pending.size === 0:
    rt.status = "skipped"
    emit("node_skipped", uid, undefined, { reason: "all_incoming_branches_unmatched" })
    // 向下游所有出边传播 deadIncoming
    for outEdgeId of rt.plan.outgoing:
      e = plan.edges[outEdgeId]
      if e.kind === "reject" || e.kind === "error": continue
      nodes.get(e.to).deadIncoming.add(outEdgeId)
      propagateDeadBranch(e.to)
```

#### `finalizeUndemanded()`（P0-01 终态收口）
调度循环结束后必须调用一次：
```text
finalizeUndemanded():
  for rt of nodes:
    if rt.status !== "idle": continue
    if !rt.demanded:
      rt.status = "skipped"; emit("node_skipped", { reason: "not_demanded" }); continue
    live = rt.plan.barrierIncoming.filter(eid => !rt.deadIncoming.has(eid))
    if rt.plan.barrierIncoming.length > 0 && live.length === 0 && rt.pending.size === 0:
      rt.status = "skipped"; emit("node_skipped", { reason: "all_incoming_branches_unmatched" }); continue
    if live.length === 0 && rt.pending.size === 0 && rt.plan.barrierIncoming.length === 0:
      rt.status = "skipped"; emit("node_skipped", { reason: "upstream_failed" })
```
**完成判定**：`complete | skipped | pruned` 均为终态；`resolveFinalOutcome()` 不再把普通 `skipped` 当作 `blocked`，但 **W20-8 终态验收门**规定：若本次运行存在期望交付的活跃 `sink` 节点（`demandedSinks.length > 0`）且 `completedSinks.length === 0`（如条件分支全不命中导致全 skipped 零交付），终态必须落 `blocked` + `finalReason: "blocked_no_sink_output"`。

#### `checkJoinReady(rt: NodeRT): boolean`
```text
if rt.status !== "idle" || !rt.demanded: return false
if rt.forceReady: return true

// 特殊：无 barrier 入边的节点（如 source 或独立准备节点）
if rt.plan.barrierIncoming.length === 0:
  return true

liveBarriers = rt.plan.barrierIncoming.filter(eid => !rt.deadIncoming.has(eid))
arrivedBarriers = liveBarriers.filter(eid => rt.pending.has(eid))

switch (rt.plan.config.joinPolicy):
  case "AND":
    // 所有「仍然存活」的 required 入边均已到达（muted/unmatched 已进入 deadIncoming，不阻塞）
    requiredLive = liveBarriers.filter(eid => plan.edges[eid].kind === "required")
    if requiredLive.length === 0: return arrivedBarriers.length > 0
    return requiredLive.every(eid => rt.pending.has(eid))

  case "XOR":
    // 排他汇合（Dify Variable Aggregator 语义）：任一存活入边到达即触发
    return arrivedBarriers.length >= 1

  case "ANY":
    // 竞速模式：任一入边到达即触发
    return rt.pending.size >= 1
```

---

## 2. 单节点 9 步执行管道（`executeNodePipeline`）

每一批 `ready` 节点进入并行调度前，先做 **Worktree 隔离分组**：
- 统计本批中满足 `config.toolMode === "readwrite"` 的节点数 `writeNodes`。
- 若 `writeNodes.length >= 2`：
  - 若 `vcs.kind === "git"`：为其中 `workspaceIsolation === "worktree"` 的节点分配独立 Worktree（公用同一 `batchBaseSnap`）；
  - 若 `vcs.kind === "copy_fallback"`（非 Git 目录）：**强制降级为串行**（本批只放行 1 个写节点，其余下一轮再跑），并发 `vcs_fallback_serial_writes` 事件。

随后每个节点严格按以下 **9 步管道** 执行：

```text
executeNodePipeline(rt: NodeRT):
  ├─ Step 1 [短路检查：Mute / Bypass / Pin / Fresh Cache]
  │   • if execMode === "mute" -> rt.status = "pruned"; return
  │   • if slot.pin?.pinned && !rt.pinSuspended -> 构造 synthetic record（沿用 pin.payload），emit("node_pinned_hit") -> 跳至 Step 9 投递
  │     （P0-05：REJECT 回流目标若被 Pin，本轮临时挂起 Pin，绝不静默回放）
  │   • if execMode === "bypass" -> 聚合 pending 为 content，写 status="bypassed" 留档，emit("node_bypassed") -> 跳至 Step 9 投递
  │   • if partialPlan.nodesReusedFromSlot.includes(uid) && !rt.forceReady ->
  │       读 latestEntry 留档，emit("node_cache_hit", { entry, savedUsd: latest.cost?.estimatedUsd }) -> 跳至 Step 9 投递
  │
  ├─ Step 2 [入口输入与黑板装配]
  │   • 聚合 rt.pending 为规范化 inputsByEdge；
  │   • 若为 REJECT 回流（rt.forceReady === true）：
  │       组合输入 = `[原始任务]\n${rt.lastOriginalInput}\n\n[被验收的产出]\n${rt.lastProducedOutput}\n\n[验收打回理由]\n${rt.lastRejectReason}`；
  │     否则保存 rt.lastOriginalInput = formattedInput；
  │   • 读取 archive.readBlackboard(graphId, branchId)，截取本节点声明的 blackboardReads 快照与版本号表；
  │   • 计算 inputHash = StalenessEngine.computeInputHash(...)、configHash = rt.plan.configHash。
  │
  ├─ Step 3 [工作区前置快照与 Worktree 准备]
  │   • 若 config.snapshotBeforeRun === true（默认所有 readwrite 节点）：
  │       snapBefore = await vcs.captureSnapshot(cwd, { runId, nodeUid: uid, phase: "before" })
  │   • 若本节点分配了 Worktree：execCwd = worktreeHandle.dir，否则 execCwd = workspaceDir。
  │
  ├─ Step 4 [执行 + RetryPolicy 退避重试]
  │   attempt = 0; lastErr = undefined
  │   while (attempt < max(1, config.retry.maxAttempts)):
  │     attempt++
  │     try:
  │       result = await executor.execute({ node: rt.plan, input, entry, blackboardSlice, cwd: execCwd, hooks })
  │       if !result.error: break
  │       errKind = classifyError(result.error) // rate_limit | timeout | tool_error | schema_error | fatal
  │       if !config.retry.retryOn.includes(errKind) || attempt >= maxAttempts: break
  │       emit("node_retry_scheduled", uid, undefined, { attempt, errKind, delayMs })
  │       await sleep(config.retry.backoffMs * Math.pow(2, attempt - 1))
  │     catch (ex):
  │       result = { content: "", error: ex.message }
  │
  ├─ Step 5 [运行时输出契约强校验（收编 B1 运行时检查）]
  │   • 若 !result.error：
  │     - outputContract.mode === "plan_json" && !result.plan -> 置 result.error = "planner_missing_plan"
  │     - outputContract.mode === "spec_json" && !result.spec -> 置 result.error = "assistant_missing_spec"
  │     - primitive === "judge" && outputContract.mode === "verdict" && !result.verdict ->
  │         **W20-8 supersede**（替代原「强制 REJECT」语义）：置 result.error = "judge_missing_verdict"（归入 schema_error，享受一次定向契约修复重试；仍缺失时若有 error 边则路由至降级节点并转 complete，无 error 边则 node_failed / run failed）。
  │     - primitive === "judge" && outputContract.mode === "route" &&
  │       !(contract.routes ?? []).includes(result.route) -> 置 result.error = "judge_invalid_route"（P1-04：routes ?? []，绝不 TypeError）
  │
  ├─ Step 6 [工作区后置快照 + Worktree 合并冲突处理]
  │   • 若 snapBefore 存在：
  │       snapAfter = await vcs.captureSnapshot(execCwd, { runId, nodeUid: uid, phase: "after" })
  │   • 若使用了 Worktree 且 !result.error：
  │       // P1-19：先 dispose 执行器（释放句柄），再快照/合并/release
  │       executor.dispose?.();
  │       mergeRes = await vcs.mergeWorktree(workspaceDir, worktreeHandle)
  │       if !mergeRes.ok:
  │         // 发生并发文件冲突：严禁覆盖，挂起等待人工决策
  │         emit("worktree_merge_conflict", uid, undefined, { conflicts: mergeRes.conflicts })
  │         await supervisor.askConflictResolution({ nodeUid: uid, conflicts: mergeRes.conflicts, worktreeDir })
  │       else:
  │         await vcs.releaseWorktree(workspaceDir, worktreeHandle)
  │
  ├─ Step 7 [审计与防造假核验（@calcite/audit）]
  │   • 若 primitive === "judge" && config.outputContract.acceptance?.length：
  │       accCheck = AcceptanceVerifier.verify(declared, result.conditions, nodeTraces)
  │       if !accCheck.ok && result.verdict === "PASS":
  │         // 逐字校验失败或证据不可用：强行剥夺 PASS！
  │         result.verdict = "REJECT"
  │         result.reason = `[验收核验未通过] ${accCheck.violations.join("；")}`
  │   • assurance = AssuranceEvaluator.evaluate(draftRecord, nodeTraces, artifactIndex)
  │
  ├─ Step 8 [写入槽位层级留档 + 节点账单累计]
  │   • record = archive.recordEntry(graphId, branchId, {
  │       runId, branchId, nodeUid: uid, timestamp, status,
  │       inputsByEdge, blackboardReadVersions, rejectReason: rt.lastRejectReason,
  │       workspaceSnapBefore: snapBefore, workspaceSnapAfter: snapAfter,
  │       inputHash, configHash, output: result, artifactRefs, toolTraceIds, assurance, cost: result.cost,
  │       deliveredByEdge: delivery.byEdge   // P0-02：真实投递载荷，标脏比对唯一真相
  │     })
  │   • 累加 costLedger.add(uid, result.cost)；同步追加 messages.jsonl。
  │
  └─ Step 9 [路由投递 & 预算熔断检查]
      • 情况 A（result.error 存在）：
          若 rt.plan.errorOutgoing.length > 0：
            将错误详情封装为 ErrorPayload 沿所有 error 出边投递，本节点标 complete(with_error)，**整跑不炸**；
          否则：
            rt.status = "failed"，emit("node_failed")，触发整跑终止。
      • 情况 B（verdict === "REJECT"）：
          rt.rejectCount++
          // P1-01：maxLoopCount 是允许的拒绝次数上限，用 >=
          if rt.rejectCount >= maxLoopCount:
            走异常分支（若有 error 边）或整跑 failed（code: "max_loop_exceeded"）；
          else if rt.plan.rejectOutgoing.length === 0:
            整跑 failed（code: "missing_reject_edge"）；
          else:
            沿**所有可用** reject 边回流上游 target：
              // P0-07：消费 rejectResetSubgraph，把 target→judge 路径上的中间节点一并重置为 idle
              for mid of plan.rejectResetSubgraph[edgeId] ?? []: resetNode(mid)
              target.status = "idle"; target.forceReady = true; target.lastRejectReason = result.reason；
              若 target 被 Pin -> 本轮临时挂起（pinSuspended=true，emit pin_suspended_by_reject）
              仅清掉来自回流子链的数据 pending（保留其余不相关的 required 入边，防止多入边死锁）。
      • 情况 C（正常完成 / PASS / ROUTE）：
          rt.status = "complete"; rt.forceReady = false;
          // 铁律：judge PASS 向下游投递的是「上游被验收的原产出」，不是评审话术！
          // P1-05：upstreamVerifiedContent = required 入边按 edgeId 排序后 join("\n\n")
          deliverContent = (primitive === "judge") ? this.upstreamVerifiedContent(rt) : result.content;
          rt.lastProducedOutput = deliverContent;
          // P1-06：plan_json / spec_json 投递结构化 JSON
          if (contract.mode === "plan_json" && result.plan !== undefined)
            deliverContent = JSON.stringify(result.plan);
          if (contract.mode === "spec_json" && result.spec !== undefined)
            deliverContent = JSON.stringify(result.spec);
          - 若有 conditionalOutgoing：调用 resolveConditionalFan(uid, result.route ?? "pass")；
          - 沿所有 required 出边投递 deliverContent（记录 { fromNodeUid: uid, fromEntry: record.entry }）。
      • 预算熔断检查（checkBudgetCircuitBreaker）：
          若 costLedger.totalUsd > budget.maxUsd 或 totalTokens > budget.maxTotalTokens：
            emit("budget_exceeded", uid, undefined, { totalUsd, limitUsd: budget.maxUsd })
            挂起 snapshot("waiting") -> 等人工选择 { grantExtraBudgetUsd } 或 { cancel: true }。
```

### 2.1 `seedDebugBranchFromRun`（n8n "Debug in Editor" 内部实现）
```text
seedDebugBranchFromRun({ graphId, sourceRunId, focusNodeUid, archive, runCatalog }):
  1. 从 runs/<sourceRunId>/run.json 读出源分支 sourceBranchId 与 graph.snap.json；
  2. 计算 focusNodeUid 的所有直接上游与祖先集合 upstreamSet = reverseBFS(focusNodeUid)；
  3. 调用 archive.forkBranch(graphId, { fromBranchId: sourceBranchId, atNodeUid: focusNodeUid, name: `debug-${sourceRunId.slice(-6)}` })；
  4. 对 focusNodeUid 的每一个直接上游 u：
     取源运行中 u 最后一次产出的记录 rec，调用 archive.pinSlot(graphId, newBranch.id, u, { sourceEntry: rec.entry, payload: rec.output, note: `从失败运行 ${sourceRunId} 自动锁定` })；
  5. 若 focusNodeUid 有 workspaceSnapBefore，提示前端可一键回滚磁盘到失败前状态；
  6. 返回 { branch: newBranch, pinnedNodeUids } -> 前端自动切换画布到此调试分支并选中 focusNodeUid！
```

---

## 3. 四类执行器内部实现细节（`@calcite/node-agent` v2）

### 3.1 `PiNodeExecutor` v2（驱动 `worker` & `judge`）
1. **工具留痕订阅桥接**：
   - 在 `createAgentSession()` 后立即 `session.subscribe((ev) => ...)`：
   - 监听 `tool_execution_start`：分配 `traceId`、记 `startTs`、经 `RedactionEngine.redactValue(ev.args)` 脱敏、生成 ≤2000 字符摘要（超出标 `truncated: true`），经 `hooks.onToolTrace` 写入 `tools.jsonl` 并推 `tool_call_started` 事件到 `events.jsonl`。
   - 监听 `tool_execution_end`：算 `durationMs`、脱敏结果与错误、写结束记录并推 `tool_call_ended`。
2. **成本与 Token 计量**（P1-02/03）：
   - **只监听 `message_end` 且 `message.role === "assistant"`**，绝不监听 `turn_end`（同一 assistant message 会被双发，双计必翻倍）；
   - 费用直取 `usage.cost?.total`（provider 实收 / catalog 估算），不再手算 `model.cost` 单价表；用 `session.getSessionStats()` 做旁路核对。
3. **黑板注入与写回**：
   - 构造 `ResourceLoader.getSystemPrompt()` 时，将 `blackboardSlice` 渲染为带版本号的只读章节 `## 共享黑板上下文（只读快照）`；
   - 若 `node.config.blackboardWrites.length > 0`，向 `customTools` 挂载 `blackboard_write(key, value)` 工具（严格校验 `key ∈ blackboardWrites`，越权写立即返回 `isError: true`）。
4. **会话分支隔离**（P1-08）：
   - `sessionDir` 强制锚定**主工作区** `.calcite/graphs/<graphId>/archive/branches/<branchId>/slots/<nodeUid>/session/`，绝不由 Worktree 的 `execCwd` 推导；
   - 分支分叉统一走 `SessionManager.forkFrom(sourcePath, targetCwd, sessionDir)`，禁止手工 `fs.cp` 运行中的 JSONL。
5. **优雅取消**：
   - 接收 `AbortSignal`，取消时调用 `session.abort()` 并释放资源。

### 3.2 `ScriptNodeExecutor`（驱动 `script` 原语）
1. **进程隔离与强杀**：
   - 使用 `child_process.spawn(command, args, { shell: false, cwd, env: buildScriptEnv(envAllowList), detached: process.platform !== "win32" })`（P1-13/21：Windows/POSIX 最小基础环境永远注入，`envAllowList` 只追加）；
   - 超时或 `AbortSignal` 触发时，Windows 走 `taskkill /pid <pid> /T /F`，POSIX 走 `process.kill(-pid, "SIGKILL")`，杜绝遗留孤儿进程。
2. **具名测试框架解析器（严格按 5 条落地定义，绝不编造假精确）**：
   - 仅当 `script.testFramework` 为以下 7 个具名框架之一时，用**框架专用解析器**提取 `{ passed, failed, skipped }`（P1-20）：
     - `pytest`：分别抽 `(\d+) failed` / `(\d+) passed` / `(\d+) skipped`（failed 可能出现在 passed 之前，不能依赖顺序）；
     - `jest`：抽 `Tests:` 行的 `(\d+) failed` / `(\d+) passed`；
     - `vitest`：抽 `(\d+) failed \| (\d+) passed`；
     - `go_test`：统计 `--- PASS:` / `--- FAIL:` 行数；
     - `cargo_test`：`test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored`；
     - `npm_test` / `make_test`：仅认退出码 + 原始输出摘要。
   - 其余任意命令**只认 `命令模式 + exitCode`**。
3. **退出码映射**：`exitCode === 0` → `{ verdict: "PASS", route: "pass" }`；非 0 → `{ verdict: "REJECT", route: "fail", reason: stderrTail }`。

### 3.3 `GateNodeExecutor`（驱动 `gate` 原语）
- 调用 `hooks.askGate({ nodeUid, prompt, currentPayload, options, allowEditPayload })`。
- 运行时立刻将 `GateRequest` 写入 `SupervisionStore`，更新检查点 `status = "waiting"` 并推 SSE 事件 `gate_waiting`。
- 进程哪怕在等待期间重启：`--resume` 读取 `state.json` + 未决 `GateRequest` 重新进入等待态，用户应答后继续向下投递（支持返回 `editedPayload` 直接替换原本内容传给下游）。

### 3.4 `SubgraphNodeExecutor`（驱动 `subgraph` 原语）
- 校验当前嵌套深度 `depth < 5`（防运行时动态环）；
- 加载 `targetGraphId@targetVersion`，将父输入按 `inputMap` 写入子图 `source` 节点；
- 以独立子运行 ID `${parentRunId}__sub_${nodeUid}` 启动嵌套 `MessageFlowRuntime`（透传同一 `vcs` 与父级剩余 `CostBudget`）；
- 子图完成后收集 `outputMap` 对应 `sink` 产出与子图总 `CostMetrics`，汇总返回父节点。

---

## 4. `@calcite/audit` 内部算法详设（收编 B3a / B3b / B3c）

### 4.1 `RedactionEngine`（单一脱敏出处）
- **键名黑名单**（大小写不敏感匹配即整值替换为 `"[REDACTED]"`）：`apiKey / api_key / token / secret / password / authorization / cookie / privateKey / accessKey`。
- **值正则黑名单**（扫描所有字符串值，命中子串局部掩码保留前 4 后 2 字符）：
  - `sk-[A-Za-z0-9_-]{20,}`（OpenAI/Anthropic 等）
  - `AIza[0-9A-Za-z_-]{35}`（Google API Key）
  - `gh[pousr]_[A-Za-z0-9]{30,}`（GitHub Token）
  - `-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----`
  - `Bearer\s+[A-Za-z0-9._-]{20,}`
- 命中任一规则即置 `redacted: true`；注释显式声明「best-effort 日志脱敏，不替代权限隔离」。

### 4.2 `AssuranceEvaluator.evaluate()`（内核独立四目裁定）

```text
1. 检查本轮是否有关联的 toolTraceIds（真实存在于 tools.jsonl 且 status === "ok"）或 artifactRefs：
   若全无 -> 返回 "recorded"（纯模型自述）。

2. 检查是否满足 "attested" 全部 4 条充要条件：
   a) 四目原则：所有被引用产物的 producerNodeUid !== 当前节点 nodeUid
      （反例：若 judge 自己写了测试文件又自己跑通，不构成四目，降级为 "correlated"）；
   b) 具名验证命令：在 nodeTraces 中至少存在一条 bash/script 记录，其命令命中白名单：
      ^(pytest|python -m pytest|python -m unittest|vitest|npx vitest|jest|npm test|pnpm test|go test|cargo test|tsc --noEmit|make test|git (status|diff|log))\b
      ※ 铁律：单纯调用 `read` 工具绝不进入白名单！
   c) 真实退出码：该记录 exitCode === 0（若为测试框架则同时核验 failed === 0 且 passed > 0）；
   d) 未过期：该验证命令执行时间 >= 被验收产物的最后写入时间。

3. 满足全部 4 条 -> 返回 "attested"；否则 -> 返回 "correlated"。
```

### 4.3 `AcceptanceVerifier.verify()`（逐字冻结校验）
1. 若 `declared === undefined`：未声明验收清单，直接放行 `{ ok: true, checked: [] }`。
2. 若 `declared.length === 0`：放行但记录 `warning`（空清单）。
3. 逐条比对 `declared[i]`：
   - 在 `submitted` 中查找 **严格全等** `c.criterion === declared[i]` 的条目（**严禁 trim/大小写忽略/语义相似模糊匹配**，防止模型偷换验收标准！）；
   - 找不到（缺条或被改写）→ 记入 `violations` 并生成 `{ criterion: declared[i], met: false }`；
   - 找到但 `met === true` 时：检查其关联的 `evidenceRef` 是否指向 `traces` 中真实且有效的记录；若证据不存在或已过期 → 强制改为 `met: "unverifiable"` 并记入 `violations`（**证据不可用时禁止 PASS**）。
4. 仅当 `violations.length === 0` 且所有条 `met === true` 时返回 `ok: true`；**绝不计算百分比或总分**。

### 4.4 `RunViewProjector.project(runId)`（幂等只读投影）
- 输入：`run.json` + `events.jsonl`（截至 `lastSeq`）+ `tools.jsonl` + `cost.json` + `slots` 对应记录。
- 输出：`RunView`（强制含 `derived: true`、`asOfSeq: lastSeq`、`goal`、`inputs[]`、`nodes[]`、`decisions[]`、`acceptance`、`assurance`、`costSummary`、`artifacts[]`）。
- **P1-44**：投影统一经 `canonicalJson` 序列化（键序无关、忽略 undefined），同一 `(runId, asOfSeq)` 字节级一致。
- **P1-32（未落实）**：`acceptance` 仍扁平；`RunView` 尚未带 `toolTraces`，证据链索引待补。

---

## 5. 红队销项修订（2026-12-04 已落地）

> 本节为 AUDIT-REDTEAM-v2 §7 在 spec 03 的同步；与前述正文冲突处以本节为准。

- **P0-01**：`finalizeUndemanded()` + `propagateDeadBranch()`；终态含 `complete/skipped/pruned`。
- **P0-02**：Step 8 写 `deliveredByEdge`；标脏比对以它为先。
- **P0-05**：REJECT 回流临时挂起 Pin（`pin_suspended_by_reject`）。
- **P0-07**：`rejectResetSubgraph` 重置多跳中间节点；诊断侧 W07 仅告警。
- **P1-01**：`rejectCount >= maxLoopCount`。
- **P1-02/03**：只监听 `message_end` + `role==="assistant"`；`usage.cost.total` + `getSessionStats()`。
- **P1-04/05/06**：`routes ?? []`；`upstreamVerifiedContent()`；`plan_json/spec_json` 结构化投递。
- **P1-08（部分）**：sessionDir 锚定主工作区 + `forkFrom` 封装；`archive.forkBranch` 待改。
- **P1-19**：Worktree 先 dispose 再快照/合并/release。
- **P1-20/21**：script 分框架解析器 + 最小基础环境。
- **P1-22**：Gate 请求持久化（`SupervisionStore.saveGate`）；E04 允许 gate。
- **P1-38**：`pause/resumeFromWait/cancel`。
- **P1-44**：RunView `canonicalJson` 幂等。
- **仍未收口**：P1-28（runtime seq 单一权威/落盘接线）、P1-32（RunView 证据链）。

---

## 6. Wave 29 基层升维同步：持久图内核（Persistent Graph）、`sustained` 态与确定性应用执行器（2026-12-24）

> 完整方法级详案见 [waves/wave-29-spec.md](../waves/wave-29-spec.md)；本节同步 `@calcite/runtime` 与 `@calcite/node-agent` 的基层增量状态机与执行器契约。

### 6.1 统一自适应事件循环与 `sustained` 维持态
- **零手动模式切换**：图谱不再区分 `pipeline` / `persistent` 两种图类型；引擎参照 Node.js 事件循环，当 `collectReady()` 为空时：
  - 若无活跃 `sustained` 节点且无冷却回环定时器 → 立即收敛结束并返回 `completed`（100% 兼容既有流水线图）；
  - 若存在活跃 `sustained` 节点（如常驻 `work_terminal` / `work_browser`）且调用方未指定 `oneshotOnly: true` → 自动进入 `await waitForNextSignal()` 零忙等驻留，持续响应状态迁移信号（`sustained / stalled / exited / error / browser_event / console_error`）并局部重激活下游，直至全部常驻服务退出或用户点击停机。
- **`RuntimeNodeStatus` 新增 `"sustained"`**：常驻服务节点满足就绪探针后不进入 `complete`，而是转入 `sustained` 释放当前批并立刻向下游发射初始信号，后台持续存活。
- **持久黑板**：运行期间 `blackboard` 跨信号、跨 `return` 回环保持状态不被清空；标记 `persistAcrossRuns: true` 的槽位落盘保留。

### 6.2 `return` 边热/冷回环重置（`applyReturnReset`）
- 依据编译期 `returnResetSubgraph[edgeId]` 重置 `{ edge.to } ∪ 中间节点`，遵守 `maxIterations` 与可取消 `cooldownMs` 冷却定时器；
- **保留外部 `AND Barrier` 载荷**：清理 `pending` 时只清来源在 `chain ∪ { edge.from }` 内部的旧载荷，保留来自循环外部静态上游的 `pending`，防止第 2 轮卡死在 `AND` 屏障；
  - **`warm`（热回环，默认）**：保留范围内处于 `sustained` 的常驻进程与工作浏览器实例，仅重置逻辑节点；
  - **`cold`（冷回环）**：先优雅停止范围内常驻服务（杀进程树/关静态托管）再全部复位重跑。

### 6.3 新增确定性应用执行器、缓存豁免与统一停机协议
- **`WorkTerminalExecutor`**（`work_terminal`）：对接 `TerminalSessionManager`，按序执行 `steps`，末步 `longRunning` 配合就绪探针与停滞看门狗发射五态信号；
- **`WorkBrowserExecutor`**（`work_browser`）：支持 `headless / dock_tab / standalone_window` 三态显示与 `live_host / oneshot_inspect` 双生命形态，文件载入经 Daemon 基层只读静态 HTTP 服务（严守 `PathSandbox` 与 `<webview>` 禁 `file://` 红线），端口监听自动就绪重连，按需开启白名单轻量 Bridge；
- **`FlowLoopExecutor`**（`flow_loop`）：确定性 `for_each / count / while` 驱动器与 `go_back` 条件回环器；
- **旧槽缓存豁免**：常驻 `work_terminal(longRunning)` 与 `work_browser` 每次运行跳过旧槽复用，强制真实启动/探测，杜绝“拿昨日槽位假装今日服务在线”；
- **终态裁定与统一停机清理**：持久图无 `sink` 时停机落 `completed (finalReason: "stopped_by_user")`，不误报 `blocked_no_sink_output`；流水线图中的临时伴随常驻终端在全部非伴随节点完成后自动优雅停机；停机/切项目/Daemon 退出统一经 `AbortSignal` 逆序 `dispose()`（终端 `killProcessTree`、浏览器关静态端口与独立窗），严守「先释放运行锁再广播终态」不变量。
