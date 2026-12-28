# 方解石（Calcite）监督扩散 → Swarm 级多 Agent 引擎升级计划

> **目录定位**：本目录沉淀方解石从既有 **U13 监督扩散（事务型权威与账本状态机）** 演进为 **Swarm 级实机多 Agent 作战引擎** 的完整设计蓝图、分阶段施工方案与验收门禁。  
> **创建日期**：2026-12-23 · **所在分支**：`refactor/unitization`  
> **设计底线**：**零推倒重写**，完整保留已通过 Wave 25/26 红队核验的 WAL 哈希链、权威树、微美元双账本与防伪签不变量；严格遵循全仓统一术语（`项目 → 产线 → 版本与分支`、`预制件`、`子流程`）与**零教学横幅极简美学**。

---

## 文档导航

| 文档 | 内容与阅读时机 |
|---|---|
| [00-architecture-blueprint.md](./00-architecture-blueprint.md) | 全景诊断（6 大 Swarm 断层 + 6 个实测真实缺陷）、目标架构图、6 条不可触碰红队不变量与前后端事件/契约总览 |
| [01-stage-s1-stabilize-and-wire.md](./01-stage-s1-stabilize-and-wire.md) | **Stage S1 · 止血、接线与解封**：修完 6 个实测 Bug、即时中止在途回合/工人、接通 3 个已写未接模块、净化助手 JSON 气泡、解禁自动化验收节点 |
| [02-stage-s2-parallel-worktree-and-stream.md](./02-stage-s2-parallel-worktree-and-stream.md) | **Stage S2 · Swarm 并发内核**：Worktree 真并发隔离与验收后三路 Merge、打破 `limit=1` 并行泵与复合派工、临时工人池、持久会话与中途 `steer`、指挥官实时流与厂商级额度隔离 |
| [03-stage-s3-mission-room-board-and-canvas.md](./03-stage-s3-mission-room-board-and-canvas.md) | **Stage S3 · Swarm 作战室与活态画布**：全宽任务作战室页签（花名册 / `@成员` 共享留言板 / 可点击证据 Diff）、一句话零摩擦开团、同级通信邮筒升级、画布指挥官活态脉动与双向直达 |
| [04-wave-execution-and-acceptance-gates.md](./04-wave-execution-and-acceptance-gates.md) | **波次施工总表与门禁矩阵**：Wave SW-1 / SW-2 / SW-3 并行文件分工、既有测试与架构门禁（`AG-01~AG-13`、AST 禁词、TB-05 几何、L1–L4）退出标准 |

---

## 与既有文档的关系

- **继承自 [supervision-diffusion](../supervision-diffusion/README.md) 与 [U13 监督扩散详章](../unitization-refactor/chapters/U13-supervision-governance.md)**：保留所有已落盘的 `commits.jsonl` 持久化格式、权威边界与红队安全底线；将 `U13` 中待合拢的 `F-05`（`prearranged-plan.ts`）与 `§2.4`（`delegation-brief.ts` + `commander-model-resolver.ts`）直接纳入 **Stage S1** 闭环。
- **对齐 [U02 工作台基座](../unitization-refactor/chapters/U02-ui-kit-openui-and-workbench-shell.md) 与 [11 页签与全局底栏](../unitization-refactor/11-tab-page-and-bottom-dock-unit.md)**：Stage S3 引入的「任务作战室」页签将严格走单一页签注册表与 `AG-11`/`AG-12` 契约，不绕过壳层标准。

---

## 三阶段推进总看板

| 阶段 | 代号 | 核心目标 | 当前状态 |
|---|---|---|---|
| **Stage S1** | `Wave SW-1` | 止血 6 处真实缺陷 + 即时刹车 + 接通 3 个纯域模块 + 净化聊天流 + 解禁自动化验收节点 | **已完成（全量门禁全绿）** |
| **Stage S2** | `Wave SW-2` | Worktree 并发写入与验收落盘 + 并行调度泵/复合派工 + 临时工人池 + 持久会话/流式直播 + 死循环/厂商熔断 | **已完成（全量门禁全绿）** |
| **Stage S3** | `Wave SW-3` | 全宽任务作战室 + 共享留言板与 `@点名` 唤醒 + 一句话开团 + 画布指挥官活态脉动与去重包络 | **已完成（全栈 L1–L4 与真机截图验收通过）** |
