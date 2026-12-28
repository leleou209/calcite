# 01 · Stage S1 施工方案：止血、接线与解封（Wave SW-1）

> **目标**：不改持久化存储格式、不引入新页签，先用最小风险把监督扩散中 **6 处已核实的真实缺陷**、**滞后刹车**、**3 个已写未接核心模块**、**助手聊天 JSON 污染** 与 **自动化验收器自锁** 一次性修干净，使现有监督扩散在 Web 与桌面端双端立即可用、可观测、可及时止损。

---

## S1-A · 实时通道与前端状态机止血（P0）

1. **修复 Web SSE 静默丢弃 `governance_changed`**
   - **病灶**：[streams.ts:360](../../apps/workbench/web/src/api/client/streams.ts#L360) 在 `kind === "graph"` 通道对 `seq: 0` 的 `governance_changed` 执行 `if (event.seq <= lastSeq) return;`（`0 <= 0`），导致 Web 端 100% 丢事件。
   - **方案**：对齐 [electron-ipc-transport.ts:256-258](../../apps/workbench/web/src/api/electron-ipc-transport.ts#L256-L258)，`kind === "graph"` 时改为 `if (event.seq > 0 && event.seq <= lastSeq) return;`，确保无序号的图级广播事件（`seq === 0`）永不被误丢。
2. **修复全量快照刷新误报 `seqGap` 红条**
   - **病灶**：[view-projector.ts:276-289](../../apps/workbench/web/src/features/governance/state/view-projector.ts#L276-L289) 将 `first`/`refresh` 全量快照中 `incoming.seq > previousSeq + 1` 误判为序号跳跃并永久锁死 `needsResync`。
   - **方案**：全量 `governance.view` 响应本身就是权威全量同步，`source === "refresh" || source === "first"` 时强制 `seqGap = false; needsResync = false`。
3. **修复求助申请「拒绝」按钮被误禁**
   - **病灶**：[actions-and-summaries.ts:206](../../apps/workbench/web/src/features/governance/state/actions-and-summaries.ts#L206) 误写 `(id === "resolve.approve" || id === "resolve.reject") && isSupport`。
   - **方案**：改为 `if (id === "resolve.approve" && isSupport)`，允许对 `support` 求助执行 `回答` 或 `拒绝`。
4. **补齐手动开单默认能力 & 右栏断线 Props**
   - **病灶**：[useGovernancePanelDrafts.ts:69](../../apps/workbench/web/src/features/governance/panel/useGovernancePanelDrafts.ts#L69) 默认 `startAllowedPrefabs` 缺 `builtin:commander`；[WorkbenchRightDock.tsx:161-174](../../apps/workbench/web/src/shell/WorkbenchRightDock.tsx#L161-L174) 未传 `onLocateNode` 与 `delegationAuditByOrder`。
   - **方案**：默认能力对齐 `ASSISTANT_GOVERNANCE_DEFAULT_POLICY`（`"builtin:commander, builtin:engineer, builtin:inspector, builtin:reader"`）；在 `WorkbenchRightDock.tsx` 接通 `onLocateNode`（选中画布节点并居中）与 `delegationAuditByOrder`（由后端 `governance.view` 投影返回）。
5. **净化 AI 助手聊天流中的原始治理 JSON 气泡**
   - **病灶**：[assistant-service.ts:343-355,491-501](../../packages/copilot/src/assistant-service.ts#L343-L355) 将 `GOVERNANCE_TURN_STATE_BEGIN {...}` 机器提示落盘为普通 `role: "user"` 气泡并在 [AssistantMessageList.tsx](../../apps/workbench/web/src/features/assistant/AssistantMessageList.tsx) 原文渲染。
   - **方案**：在 `AssistantMessageList.tsx` 中识别治理系统回合标记（`[治理回合 · 系统自动触发]` / `GOVERNANCE_TURN_STATE_BEGIN`），渲染为极简克制的**单行可折叠活动条**（显示订单号/回合意图，默认折叠 JSON 载荷，点开可查调试上下文），同时保持后端落盘与既有协议 100% 兼容。

---

## S1-B · 即时刹车、解卡 RPC 与自动化验收解封（P0）

1. **`pause / stop / takeover` 真即时中止在途回合与工人运行**
   - **病灶**：[host-control.ts:160-264](../../apps/daemon/src/governance/host/host-control.ts#L160-L264) 仅写 WAL 状态，不吊销租约、不中止 `GovernanceRuntime` 正在执行的 LLM 回合，也不取消在途受管工人运行。
   - **方案**：
     - `GovernanceHost` 对 `control(pause | stop | takeover)` 立即调用 `scheduler.revokeOrder(orderId)`（覆盖整棵受影响子树）；
     - 注入可选回调 `onAbortOrders?: (orderIds: readonly string[], runIds: readonly string[]) => void`：由 `GovernanceRuntime` 立即触发对应活跃回合的 `AbortController.abort()`，并由 `RunController.cancel(runId)` 中止该子树内所有在途受管工人运行（`stop` 必中止全部；`pause` 中止指挥官回合与可安全重跑的在途运行，保留已完成产物）。
2. **暴露 `governance.reconcile_model_call` 与 `governance.timeline` 运维 RPC**
   - **病灶**：[host-control.ts:279-294](../../apps/daemon/src/governance/host/host-control.ts#L279-L294) 的 `reconcileModelCall` 与 [governance-runtime.ts:172-209](../../apps/daemon/src/governance-runtime.ts#L172-L209) 的 `TurnTimeline` 无任何 RPC 出口，遇到 `unknown` 模型调用会永久卡死子单验收。
   - **方案**：在 [governance-rpc.ts](../../apps/daemon/src/governance-rpc.ts) 暴露 `governance.reconcile_model_call`（附完整参数校验与人工核对权限检查）与只读 `governance.timeline`（返回按时间倒序分页的回合时间线），方便前端与运维即时排障解卡。
3. **解封受管运行中的只读自动化验收节点 + 修复两处自相矛盾门禁**
   - **病灶**：[managed-run-port.ts:169-274,321](../../packages/contract/src/managed-run-port.ts#L169-L274) 硬禁 `script / judge / verifier` 节点，导致指挥官无法跑单测或独立评审；且 `run_single_node` 模式仍回溯 `reverseAdj` 导致上游放了 `script/judge` 就卡死下游节点；同时 `organizeScope` 允许写工人挂只读 `cabinetMounts`，但 `checkManagedPlan` 却拒之门外。
   - **方案**：
     - 在 `checkManagedPlan` 中放行治理辖区内只读的 `verifier` / `judge` 与受限测试 `script`（需满足无危险越权且在允许节点清单 `allowedUids` 内）；
     - 当 `target.mode === "run_single_node"` 时，只校验目标节点自身（不再误遍历上游 `reverseAdj`）；
     - 放行 `cabinetMounts` 的 `readonly` 挂载在可写工人上使用（禁止 `readwrite` 共享写冲突），消除与 `governance-scope.ts:575-593` 的矛盾。

---

## S1-C · 接通 3 个「已写好未上线」的核心域模块（P1）

1. **接通 `commander-model-resolver.ts` 到 `GovernanceRuntime.runCommanderTurn`**
   - [governance-runtime.ts:1058-1072](../../apps/daemon/src/governance-runtime.ts#L1058-L1072) 不再硬继承 `rootModelOverride`，改为调用 `resolveCommanderModel(...)`（支持：指挥官节点显式配置 > 设置页「指挥官默认模型」> 根会话覆盖），并记录实际 `effectiveProvider / effectiveModel / source`。
2. **接通 `delegation-brief.ts` 到 `commander-port.ts` 与 `governance.view`**
   - 派工 `runStep` / `issueOrder` 时调用 `composeDelegationBrief(...)` 生成自适应详略的真实下属指令，在 `governance.view` 投影中通过 `projectTaskDelegationAudit(...)` 输出 `delegationAuditByOrder`，直接点亮前端 [CommanderDetailTab.tsx:103-160](../../apps/workbench/web/src/features/governance/panel/CommanderDetailTab.tsx#L103-L160) 的「派工与实际模型记录」视图。
3. **接通 `prearranged-plan.ts`（F-05 预先安排自动推进）**
   - 在 `host/index.ts` / `scheduler.ts` 的步骤验收或计划更新提交后调用 `evaluatePrearrangedDispatches(...)`，对已获负责人显式授权且前置依赖就绪的下游步骤自动解锁推进（零破坏现有红队不变量：未显式授权或用户改令/换 `attempt` 立即作废）。

---

## S1 退出标准

- `pnpm typecheck` + `apps/workbench` + `apps/desktop` 零错误；
- 全量治理后端单测/集成测（含 `governance-hardening`、`managed-run`、`governance-rpc`、`governance-requests`、`assistant-l1-l4-capabilities`）全绿，新增针对 Web SSE `seq:0`、`resolve.reject`、`pause/stop` 即时中止、只读 `script/judge` 放行、3 模块接线的单元测试；
- 前端 115 组单测 + Vitest 组件测试 + L3 `sweep/06` 实机治理面板全绿。
