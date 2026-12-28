# 04 · 分波次施工总表与全栈验收门禁矩阵

> **推进策略**：按 **Wave SW-1 → Wave SW-2 → Wave SW-3** 严格串行波次、波次内按无交集文件分工多 Agent 并行推进；每个波次以 **L1 编译 + L2 单测/门禁 + L3 实机验证** 全绿为硬退出条件，杜绝带病进入下一波。

---

## 1. Wave SW-1（Stage S1 · 止血、接线与解封）

| 并行线 | 专属文件范围（严格无交集） | 核心交付 | 必跑验证 |
|---|---|---|---|
| **SW1-A**<br>前端实时通道、状态机与助手净化 | `apps/workbench/web/src/api/client/streams.ts`、`features/governance/state/{view-projector,actions-and-summaries}.ts`、`features/governance/panel/useGovernancePanelDrafts.ts`、`shell/WorkbenchRightDock.tsx`、`features/assistant/AssistantMessageList.tsx`、`styles/05-features/assistant-and-modals.css` + 对应前端单测 | ① Web SSE `seq:0` 放行<br>② 消除全量刷新假 `seqGap`<br>③ 放行 `support` 申请的 `resolve.reject`<br>④ 开单默认补回 `builtin:commander`<br>⑤ 接通 `onLocateNode` 与 `delegationAuditByOrder`<br>⑥ 折叠渲染 `GOVERNANCE_TURN_STATE_BEGIN` JSON 气泡 | `governance-view.test.ts`、`governance-wiring.test.ts`、`assistant-hud-upgrade.test.ts`、`ag01-ag02-ratchet`、`ag13` |
| **SW1-B**<br>即时刹车、运维 RPC 与验收节点解封 | `apps/daemon/src/governance/host/{host-control,host-types,index}.ts`、`apps/daemon/src/governance-rpc.ts`、`apps/daemon/src/governance-runtime.ts`（中止句柄 + `timeline` 读方法）、`packages/contract/src/managed-run-port.ts`、`apps/daemon/src/bootstrap.ts` + 对应后端单测 | ① `pause/stop/takeover` 立即吊销租约并中止活跃回合与在途受管工人<br>② 暴露 `governance.reconcile_model_call` 与 `governance.timeline` RPC<br>③ `checkManagedPlan` 放行只读 `script/verifier/judge`，修复 `run_single_node` 回溯 `reverseAdj` 与只读 `cabinetMounts` 矛盾 | `governance-hardening`、`governance-rpc`、`managed-run`、`governance-runstep-recovery` |
| **SW1-C**<br>3 个已写未接纯域模块上线 | `apps/daemon/src/governance/commander-port.ts`、`apps/daemon/src/governance/host/host-queries.ts`、`apps/daemon/src/governance/scheduler.ts`（仅接入 `prearranged-plan` 回调，不改邮筒拓扑）+ 集成测试 | ① `runCommanderTurn` 接入 `commander-model-resolver.ts`（并输出实际模型与来源）<br>② 派工接入 `delegation-brief.ts`，`governance.view` 透出 `delegationAuditByOrder`<br>③ 接入 `prearranged-plan.ts`（F-05 授权跨步骤自动推进） | `delegation-brief`、`prearranged-plan`、`commander-model-resolver`、全量 `tests/unit` + `tests/integration` |

---

## 2. Wave SW-2（Stage S2 · Swarm 并发内核）

| 并行线 | 专属文件范围 | 核心交付 |
|---|---|---|
| **SW2-A**<br>Worktree 并发与验收落盘 | `apps/daemon/src/modules/runs/{run-lifecycle,managed-run-bridge}.ts`、`apps/daemon/src/write-lock.ts`、`apps/daemon/src/governance/{effects,review-evidence}.ts`、`packages/vcs/src/worktree.ts` | 每可写步骤分配独立 detached worktree + `usesWorktree: true`；验收通过串行三路 `merge-tree` 落盘，拒绝/停止秒清理 |
| **SW2-B**<br>并行泵、复合派工与临时工人池 | `apps/daemon/src/governance-runtime.ts`、`apps/daemon/src/governance/host/index.ts`、`apps/daemon/src/governance/requests.ts`、`packages/node-agent/src/governance/tool-builder.ts`、`packages/copilot/src/governance/tool-builder.ts` | `Promise.allSettled` 并行调度；`governance_dispatch_batch` 1 轮批量派工；临时工人池（不脏画布 + `retire` GC） |
| **SW2-C**<br>持久会话、流式直播与自愈熔断 | `packages/node-agent/src/pi-executor-v2.ts`、`apps/daemon/src/kernel/executor-factory-assembler.ts`、`apps/daemon/src/governance/{commander-port,run-budget}.ts`、`apps/daemon/src/governance-rpc.ts` | 按 `(orderId, attempt)` 持久化指挥官 Pi 会话 + `governance.steer` 中途注入；指挥官流式事件上推至 Graph SSE；按凭据隔离额度 + `maxToolCalls`/`maxStepReworks` 熔断 |

---

## 3. Wave SW-3（Stage S3 · Swarm 作战室、留言板与活态画布）

| 并行线 | 专属文件范围 | 核心交付 |
|---|---|---|
| **SW3-A**<br>共享留言板与通用邮筒协议 | `apps/daemon/src/governance/{threads,scheduler,order,host/*}.ts`、`apps/daemon/src/governance-rpc.ts`、`packages/contract/src/governance.ts` | 域级 `BoardMessage` 持久化、`@mention` 同级唤醒与 `amendOrder` 任意子单主动纠偏 |
| **SW3-B**<br>全宽任务作战室与一句话开团 | `apps/workbench/web/src/shell/tab-page-registry.ts`、`features/governance/mission/**`、`features/governance/panel/*`、`components/GovernancePanel.tsx`、`components/LeftWorkspaceSidebar.tsx` | 注册 `missions` 标准页签（三栏：花名册/订单树 · `@点名` 实时留言板 · 可点击证据/Diff 验收器）；一句话零摩擦开团；右栏瘦身为 `待办 / 动态` 双视图 + 顶部未读圆点 |
| **SW3-C**<br>画布活态同步与去重包络 | `apps/workbench/web/src/store/server-truth.ts`、`units/canvas/model/flow-graph-builder.ts`、`units/canvas/view/CanvasMinimapAndStats.tsx`、`components/GovernanceOverlay.tsx`、`units/node/kinds/management-and-collection-views.tsx` | `serverTruth` 托管轻量治理活态；合并重叠包络；指挥官节点实时脉动与进度角标；画布 ↔ 作战室双向直达 |

---

## 4. 全栈硬门禁与验收清单（每波必过）

- **L1 编译与静态门禁**：
  - `pnpm typecheck` + `pnpm --filter @calcite/workbench typecheck` + `pnpm --dir apps/desktop typecheck` 0 错；
  - `AG-01`（0 内联 `<style>`）、`AG-02`（0 新增裸 Hex）、`AG-05`（零逆向依赖）、`AG-06`/`AG-13d`（所有新增与修改的 `.ts/.tsx` 严格 `<= 800` 行）、`icon-system-gate`（0 禁用 Unicode 图标）、`ux-plain-chinese-copy` AST 禁词门禁（0 `图包/系统原件/室节点/Unity 同步` 回潮）。
- **L2 单元与组件测试**：
  - 后端 `pnpm test`（`tests/unit` + `tests/integration` 全部通过，含红队不变量与新增并发/Worktree/留言板单测）；
  - 前端 `pnpm --filter @calcite/workbench run test:unit` + `test:components` 全部通过。
- **L3 实机浏览器与视觉审查**：
  - `pnpm test:ui:sweep`（全部 Playwright 实机用例 + `1440×900` / `1200×800` / `390×844` TB-05 零溢出 + `en-US` 暗色零中文泄露）；
  - 真机 Chromium 视觉截图逐张核查（作战室、留言板 `@点名`、活态画布、右栏瘦身抽屉、Diff 验收面板）。
- **L4 桌面端构建与冒烟**：
  - `pnpm --filter @calcite/workbench build` + `pnpm --dir apps/desktop build` + `pnpm test:desktop` 全部通过。
