# 02 · Stage S2 施工方案：Swarm 并发内核、Worktree 隔离与实时流（Wave SW-2）

> **目标**：将监督扩散的执行引擎从「串行单写 + 共享目录 + 无状态黑盒回合」彻底升级为 **Swarm 级真并发引擎**：多工人独立 Worktree 并行写代码、验收后三路 Merge 落盘、多指挥官并行调度、1 轮复合派工、临时工人池不脏画布、指挥官长会话与中途纠偏、毫秒级流式事件上推与厂商级熔断自愈。

---

## S2-A · `@calcite/vcs` Worktree 真并发写入与「验收落盘」闭环（D1）

### 1. 隔离分配与并发写锁旁路
- 在 [run-lifecycle.ts:144-160](../../apps/daemon/src/modules/runs/run-lifecycle.ts#L144-L160) 与 [managed-run-bridge.ts:95-117](../../apps/daemon/src/modules/runs/managed-run-bridge.ts#L95-L117)：
  - 当受管步骤为可写模式且目标工作区是有效 Git 仓库（支持 `git worktree`）时，经 `@calcite/vcs` `WorktreeManager` 为该 `(orderId, stepId, attempt)` 分配独立 detached worktree（自动复挂 `node_modules` junction，零重复安装）；
  - 向 [write-lock.ts:73](../../apps/daemon/src/write-lock.ts#L73) 传入 `{ mode: "write", usesWorktree: true }`，彻底解除并发可写步骤之间的全局串行排队；非 Git 目录安全回退为既有串行写锁。
- 将 `worktreePath`、`baseHead`、`branchRef`、`diffStat` 写入 `managed.json` 与 `SlotEntryRecord` 元数据。

### 2. 验收通过才 Merge 落盘（Land / Discard）
- **验证阶段**：工人产出仅留在独立 worktree，同一步骤的只读验证器/测试脚本直接在该 worktree 内执行（产出真实命令退出码与 `git diff --stat`）。
- **落盘阶段**：当 `reviewStep(accept)` 或根单 `review(accept)` 提交时，进入短时串行主工作区锁执行 `vcs.mergeWorktree`（三路 `git merge-tree --write-tree`）：
  - 干净合并 → 写入主工作区并清理 worktree，回执附 `landedCommit / filesChanged`；
  - 发生冲突 → 保留 worktree 不覆盖主目录，向指挥官返回结构化冲突文件清单并自动转入 `rework` 或 `conflict_escalation` 请求。
- **拒绝 / 取消阶段**：`reviewStep(rework/reject)` 或 `control(stop)` 直接 `vcs.removeWorktree`，主工作区零脏文件残留。

---

## S2-B · 并行调度泵、复合派工与临时工人池（D2 & D4）

### 1. 打破 `limit = 1` 串行瓶颈
- [governance-runtime.ts:888](../../apps/daemon/src/governance-runtime.ts#L888) 与 [host/index.ts:466-610](../../apps/daemon/src/governance/host/index.ts#L466-L610)：
  - 将固定 `limit = 1` 改为尊重域并发上限 `Math.min(orderParallelism, DOMAIN_MAX_CONCURRENT_TURNS)`（默认 4）；
  - 将 `openTeam.dispatch` 的串行 `for (const claim of claims)` 升级为按 `orderId` 隔离锁的 `Promise.allSettled` 并发执行，保持底层 WAL 提交仍走唯一短事务队列（零破坏 `expectedRevision` 与锁序）。

### 2. 复合回合批量派工（消灭 7 轮冷启动税）
- 在双端治理工具（`packages/node-agent/src/governance/tool-builder.ts` & `packages/copilot/src/governance/tool-builder.ts`）保留默认防乱写保护的同时，新增受控批量动作 **`governance_dispatch_batch`**（单回合原子执行 `organizeScope + updatePlan + N × (runStep | issueOrder)`，总受 `maxNodes / parallelism` 上限约束）；
- 允许根助手在「Swarm 一句话开团」策略下直接派发工人或一步 `spawn_team`，将空图冷启动从 **7 轮压缩至 1–2 轮**。

### 3. 临时工人池（Ephemeral Swarm Pool，零污染永久画布）
- 区分两类成员：
  - **画布常驻成员**：用户在产线画布上显式摆放的指挥官与工作节点；
  - **临时 Swarm 工人**（`ephemeral: true`, 绑定 `orderId`）：存储在治理运行态花名册与订单投影中（由前端任务室与画布临时覆层展示），**不向持久化 `GraphTopologyDef` 写入永久节点**；订单完结或被 `retire` 后自动回收，彻底解决画布越跑越脏与 `maxNodes` 泄漏问题；同时在 `requests.ts` 补齐 `retire` 能力。

---

## S2-C · 指挥官持久会话、中途 `steer` 与实时流式直播（D4）

1. **按 `(orderId, attempt)` 持久化指挥官 Pi 会话**
   - 修改 [pi-executor-v2.ts:767-768](../../packages/node-agent/src/pi-executor-v2.ts#L767-L768)：治理回合不再每轮销毁 `inMemory` 会话，改为按 `(domainHash, orderId, attempt)` 持久化恢复并沿用上下文压缩策略，大幅保留 Prompt Cache 与多步推理连贯性；订单终结或换 `attempt` 时清理旧会话。
2. **中途纠偏 `governance.steer` API**
   - 新增 RPC `governance.steer({ rootGraphId, branchId, orderId, message, attachments? })`：
     - 若目标指挥官空闲/等待 → 写入消息并立刻唤醒执行新一轮；
     - 若目标指挥官正在执行 → 写入活跃会话的 steering 队列，在当前工具调用间隙无缝注入（无需粗暴 `takeover` 冻结全队）。
3. **实时流式事件上推至 Graph SSE**
   - 将 [executor-factory-assembler.ts:154-182](../../apps/daemon/src/kernel/executor-factory-assembler.ts#L154-L182) 中原本发往无人订阅 `run-gov-<hash>` 的流式钩子，通过 `DaemonEventHub.publishEphemeral` 转发到图级 SSE 通道（事件名：`governance_turn_started` / `governance_turn_delta` / `governance_tool_call` / `governance_turn_finished`，携带 `orderId / actor / phase / toolName / inputTokens / outputTokens / estimatedUsd`）。

---

## S2-D · 厂商级额度隔离、自动化验收门禁与死循环熔断（D5 & D6）

1. **按 `(providerId, credentialFingerprint)` 精细隔离额度阻塞**
   - [governance-runtime.ts:304-315](../../apps/daemon/src/governance-runtime.ts#L304-L315) 不再冻结整个域，只阻塞命中该受限凭据的指挥官/步骤；支持配置有序 `fallbackModels`，命中限流/额度墙时记录原因并热切备用模型继续会话（不丢历史上下文）。
2. **默认有界防死循环护栏**
   - 为受管工人开启合理默认上限（如 `maxToolCalls: 48`、`maxWallClockMs: 300_000`，可在策略中覆写）；
   - 在 [commander-port.ts:704-755](../../apps/daemon/src/governance/commander-port.ts#L704-L755) 为本地 `runStep ↔ reviewStep(rework)` 增设 `maxStepReworks`（默认 3 次），超限强制升级 `support` 请求，堵死无限返工漏洞；
   - 定期巡检无期限 `waiting-child` 子树，检测孤立阻塞并触发自愈提醒。
3. **机械化验收证据**
   - 验收标准支持可选 `requiredCheck`（命令或只读验证节点），将真实退出码、测试摘要、Worktree `git diff --stat` 绑定至 `proof` 证据，让 `reviewStep(accept)` 不再只靠关键词文本匹配。

---

## S2 退出标准

- 新增实测：2 名可写工人在隔离 Git Worktree 中并发修改不同文件互不阻塞，验收通过后三路合并落盘、拒绝后主目录保持干净；
- 新增实测：双子指挥官真并行执行回合（验证总耗时接近单回合而非 2 倍串行）；
- 新增实测：`governance_turn_delta` 与 `governance_tool_call` 通过真实 Web SSE 实时送达；
- 新增实测：单厂商额度熔断不影响另一健康厂商指挥官推进；本地返工超限自动升级求助。
