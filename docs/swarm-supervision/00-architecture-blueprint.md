# 00 · 全景架构蓝图：从事务型监督扩散到 Swarm 级多 Agent 引擎

## 1. 现状客观评估：我们的强项与真实短板

方解石既有监督扩散（`apps/daemon/src/governance/**` + `packages/graph/src/governance-scope.ts` + `packages/node-agent/src/governance/*` + `packages/copilot/src/governance/*`）已具备远超一般脚本型多 Agent 框架的**工程级权威与事务底座**：
- OS 级单写租约 + 哈希链 `fsync` `commits.jsonl` WAL（`journal.ts`、`store.ts`）；
- 严密的有向无环计划状态机与乐观并发幂等回执（`order.ts`、`plan.ts`）；
- 写锁内二次复核的 `GraphEditor` 权威作用域收敛（`governance-scope.ts`、`effects.ts`）；
- 微美元双账本核算与可默认零配额运行（`budget.ts`、`accounting.ts`、`run-budget.ts`）；
- 不可伪造的 SHA-256 证据谱系与负向声明校验（`commander-port.ts`、`review-evidence.ts`）；
- 宿主机级 `WorktreeManager` 与三路 `git merge-tree` 原语已在 `@calcite/vcs` 就绪（`packages/vcs/src/worktree.ts`）。

但在「**实机派出一支多 Agent 队伍并发完成复杂工程任务**」的场景下，实扫源码暴露出 **6 大结构断层**：

1. **假并发与共享目录写冲突**：`GovernanceRuntime.pump` 写死 `limit = 1`、`host/index.ts` 用串行 `for` 跑回合；`write-lock.ts` 的 `usesWorktree` 全仓 0 处调用，所有可写工人排队互斥改同一个主工作目录。
2. **极重冷启动与单写回合税**：双端工具硬限「每轮 1 次治理写操作」，空图启动第 1 个工人需 7 轮串行 LLM；每回合销毁重开 `inMemory` Pi 会话丢光上下文与 Prompt Cache；动态工人永久污染画布且无法退役。
3. **单边树邮筒缺乏 Swarm 协作**：`scheduler.ts` 只支持父↔子通信，无共享留言板、无同级互助、无 `@点名` 唤醒、无中途主动向运行中指挥官纠偏。
4. **黑盒执行与滞后刹车**：指挥官流式事件发向无人订阅的私有 `run-gov-<hash>`；Web 端 SSE `0 <= 0` 丢弃全部 `governance_changed`；画布指挥官节点冻在静态 `待命`；`pause/stop` 不中止在途回合与工人运行。
5. **自动化验收被自锁 + 容错粒度过粗**：`checkManagedPlan` 硬禁 `script / judge / verifier` 节点；单厂商额度耗尽直接冻结整个域；工人 `maxToolCalls`/`maxWallClockMs` 默认 `0`、本地返工无上限。
6. **360px 窄抽屉 ERP 工单体验**：与 AI 助手互斥的窄抽屉硬塞 3 栏 + 6 子页签；`proof.ref`/`runId` 不可点击；开单默认漏 `builtin:commander`；助手聊天被原始 `GOVERNANCE_TURN_STATE_BEGIN` JSON 气泡刷屏。

---

## 2. 目标架构图（Calcite Swarm-Grade Supervision）

```mermaid
flowchart TB
  subgraph UI["前端交互层（零教学横幅 · 双表面协同）"]
    MissionTab["全宽任务作战室（左花名册/订单树 · 中共享留言板 @点名 · 右可点击证据/Diff）"]
    QuickDock["360px 右栏快捷动态/待办抽屉（含未读数标 · 一键进作战室）"]
    LiveCanvas["活态画布（指挥官实时状态脉动 / 进度徽标 / 唯一包络 / 双向直达）"]
    Launcher["一句话零摩擦开团（自动建会话 · 自动组队 / 复用画布团队）"]
  end

  subgraph BUS["实时事件与 RPC 总线（Web SSE & Electron IPC 同构）"]
    RPC["governance.* RPC（含 timeline / steer / board / worktree.land / reconcileModelCall）"]
    SSE["Graph SSE 实时流（governance_changed seq=0 放行 + ephemeral turn_delta / tool_call / roster）"]
  end

  subgraph ENGINE["Daemon 治理调度引擎（并行 · 持久会话 · 厂商隔离）"]
    Pump["并行调度泵（Promise.allSettled up to parallelism · 单单互斥）"]
    Board["共享留言板 & 通用邮筒（父↔子 / 同级 / @mention 唤醒 / 主动 amendOrder）"]
    SessionPool["按 (orderId, attempt) 持久化的指挥官 Pi 会话 + mid-flight steer 队列"]
    WAL["权威 WAL 与状态机（commits.jsonl · prearranged-plan · delegation-brief · model-resolver）"]
    Watchdog["熔断与自愈（厂商级额度隔离 · maxToolCalls/maxStepReworks · 死锁探测）"]
  end

  subgraph EXEC["隔离执行与自动化验收层"]
    WT["@calcite/vcs Worktree 池（每可写步骤/子单独立 worktree · usesWorktree=true）"]
    Ephemeral["临时工人池（不脏永久画布 · 完结自动 GC）"]
    Verifier["自动化验收闸门（放行只读 script/verifier/judge · 退出码与 Diff 挂证据）"]
    Land["验收后串行三路 merge-tree 落盘（冲突自动升级 / 拒绝秒回滚）"]
  end

  UI <--> BUS
  BUS <--> ENGINE
  Pump --> SessionPool
  Pump --> Board
  Pump <--> WAL
  Watchdog --> Pump
  Pump --> WT
  WT --> Ephemeral
  Ephemeral --> Verifier
  Verifier -->|"reviewStep(accept)"| Land
```

---

## 3. 必须完整继承的 6 条不可触碰不变量

任何 Stage S1/S2/S3 改动均不得破坏既有红队基线：
1. **身份不可伪造**：actor 与 session 仅来自执行器上下文或 RPC 会话，绝不采信模型自报。
2. **图写唯一受控通道**：`bounded` 与 `proposal` 改图必经 `effects.ts` + `GraphEditor` 写锁内复核；临时工人池独立于持久化拓扑，不破坏图谱一致性。
3. **默认零强制预算门槛**：维持 `costMicros: 0` 免填预算开单，兼容旧有额度在途单核算。
4. **终审分层防重签**：`humanFinalReview` 终审权归用户（可在开团时由用户显式切换自动交付模式），已验收禁重签，新报告不继承旧批。
5. **固定锁序与短事务 WAL**：维持「运行锁 → 图锁」，`commits.jsonl` 仍为唯一串行短事务写点。
6. **普通产线零污染**：未启用监督扩散/Swarm 的普通产线画布与运行零订单、零多余审批、零额外开销。

---

## 4. 三层纵贯收益映射

| 底层内核演进 | 逻辑能力跃迁 | 用户实机体验 |
|---|---|---|
| Stage S1：SSE/状态机修复 + 真刹车 + 3 模块接线 + 放行只读验收节点 | 零静默丢事件、点停即停、自动推进授权步骤、工人可跑真单测 | Web 与桌面端状态实时同步，开单即可派指挥官，助手聊天干净无 JSON 刷屏，点暂停立刻止损 |
| Stage S2：Worktree 隔离 + 并行泵 + 批量派工 + 临时工人池 + 实时流 | 多名作者并发改代码互不踩踏、1 轮拉齐团队、长上下文免重算、流式可观测 | 速度提升数倍、画布保持整洁、实时看清每个 Agent 正在执行哪条命令、验收通过自动 merge |
| Stage S3：全宽任务作战室 + `@点名` 共享留言板 + 一句话开团 + 活态画布 | 从「被动审工单」转为「主控带队实时协作」 | 一句话拉起团队，同屏看成员进度与留言板，随时 `@C-01` 纠偏、点证据直看 Diff 并一键签收 |
