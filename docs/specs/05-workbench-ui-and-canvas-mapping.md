# 详设 05：双核工作台前端状态架构（`apps/workbench`）与画布双向映射（B4）

> 本文档是 [ARCHITECTURE_MASTER_PLAN.md](../ARCHITECTURE_MASTER_PLAN.md) §8 的**方法与交互内部级展开**，严格遵循 [calcite-workbench/SKILL.md](../../skills/calcite-workbench/SKILL.md) 17 条视觉与交互宪法，解决「高频画布交互 vs 严格乐观锁后端真相」的架构张力。

---

## 1. 前端状态三层隔离架构

画布工作台最容易写崩的原因是把「60fps 拖节点坐标」「后端乐观锁拓扑真相」「实时运行事件流」揉在一个 React State 里。前端严格拆分为 **3 个独立 Store（Zustand / 外部 Store + `useSyncExternalStore`）**：

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ Layer A: ServerTruthStore（后端权威只读镜像，单一真相源）                  │
│  • workspaceGraphs[] / activeGraphId / activeBranchId                   │
│  • topology: GraphTopologyDef (含 version 乐观锁号)                      │
│  • prefabs: Record<string, NodePrefabDef>                               │
│  • staleness: Record<string, StaleState>                                │
│  • slotMetaMap: Record<nodeUid, SlotMeta>                               │
│  • activeRunView: RunView | null / pendingGates[]                       │
│  ※ 更新途径：仅由 RPC 响应与 SSE 增量事件写入；UI 控件绝不直接 mutate！   │
├─────────────────────────────────────────────────────────────────────────┤
│ Layer B: LayoutStore（纯视觉布局态，独立持久化到 layout.json）             │
│  • nodePositions: Record<uid, { x, y, w, h }>                           │
│  • viewport: { tx, ty, scale }                                          │
│  • groups: Record<groupId, { label, rect, color }>                      │
│  ※ 拖节点时 60fps 本地即时更新 + 释放 8px 吸附 + 500ms 防抖调              │
│    `graph.save_layout`；绝不触发 topology.version 递增与下游标脏！        │
├─────────────────────────────────────────────────────────────────────────┤
│ Layer C: InteractionStore（瞬时交互态，不持久化）                          │
│  • activeCore: "studio" | "run"   （双核切换：图谱工坊 / 运行任务台）      │
│  • armedPrefabId: string | null   （预制件放置武装态）                     │
│  • selectedNodeUid / selectedEdgeId / inspectorTab                      │
│  • linkingDraft: { fromUid, fromPort, cursorX, cursorY } | null         │
│  • copilotPreview: CopilotProposal | null （画布上以幽灵虚线叠加预览）     │
│  • conflictModal: { baseVersion, currentVersion, failedOps } | null     │
│  • collapsedPanels: { palette, inspector, blackboard }                  │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## 2. 画布 ↔ 内核双向无损映射（`@calcite/graph/src/canvas-mapping.ts`，收编 B4）

### 2.1 数据模型
```ts
export interface CanvasNode {
  uid: string;
  label: string;
  primitive: NodePrimitive;
  prefabId?: string;
  x: number; y: number; w: number; h: number;
  execMode: NodeExecMode;
  lifecycle: NodeLifecycle;
  staleStatus: StaleStatus;
  staleReasons: StaleReason[];
  overrideCount: number;           // >0 时节点角标亮蓝点（Unity Override 提示）
  prefabOutdated: boolean;         // syncedPrefabVersion < prefab.version
  pinned: boolean;
  latestEntry?: number;
  lastCostUsd?: number;
  liveRunStatus?: RuntimeNodeStatus;
}

export interface CanvasEdge {
  id: string;
  from: string;
  to: string;
  kind: EdgeKind;                  // 决定线型：实线/虚线/警示回环/红色异常线
  conditionRoute?: string;
  label?: string;
  enabled: boolean;
  animated: boolean;               // 运行态正在投递时开启 stroke-dashoffset 流动
}

export interface CanvasMappingGap {
  path: string;
  reason: string;
}

// P1-35：CanvasScene 已内置 archivedDrawer；归档节点不污染主画布。
export interface CanvasScene {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  gaps: CanvasMappingGap[];
  archivedDrawer: CanvasNode[];
}
```

### 2.2 三个纯函数内部算法（双向幂等铁律）

1. **`toCanvasModel(topology, layout, prefabs, staleness, slotMeta, runView?): CanvasScene`**
   - 遍历 `Object.values(topology.nodes)`；`lifecycle === "active"` 进主画布 `nodes`，`archived` 进 `archivedDrawer`（P1-35）；
   - 从 `layout.nodes[uid]` 读取 `{ x, y, w, h }`；缺失坐标的新节点（如 Copilot 刚生成的）自动运行确定性分层布局 `autoLayoutMissingNodes(topology, layout)`（按 `topoOrder` 计算列、`stageIndex * 240` 排 X、同层按序排 Y），绝不堆叠在 `(0, 0)`。
   - 计算 `overrideCount = prefabs.diffOverrides(node).length`。
   - **无损原则**：若 `topology` 含画布暂不支持展示的扩展字段，显式写入 `gaps[]`，不静默丢弃。

2. **`extractLayoutPatch(canvasNodes, groups, viewport): GraphLayoutDef`**
   - 仅提取坐标、尺寸、分组框，完全剥离所有业务逻辑字段，直接提交 `graph.save_layout`。

3. **`diffCanvasToOps(prevTopology, nextDraft): { ops: GraphOp[]; gaps: CanvasMappingGap[] }`**
   - 对比 `prevTopology` 与画布逻辑草稿：
     - 新增节点 → `instantiate_prefab`（有 `prefabId`）或 `add_custom_node`；
     - 节点字段变化 → 计算精确 `patch_node_overrides`（区分 `patch` 与 `unsetFields`）；
     - 节点三态切换 → `set_node_exec_mode`；
     - 画布按 Delete 键删除节点 → **默认编译为 `archive_node`**（绝不直接生成 `purge_node_hard`，保护历史档案！）；
     - 边的增删改 → `add_edge / update_edge / delete_edge`；
   - **双向幂等单测要求**：使用「包含全部可选字段（7 原语 + 5 线型（含 optional） + 黑板 + fanout + acceptance + bypass/mute + archived）」的完整黄金图，验证 `toCanvasModel` → 零修改还原 → `diffCanvasToOps` 产出的 `ops` 严格为空数组 `[]` 且 `gaps` 为空！
   - **P1-35**：`diffCanvasToOps` 对 `lifecycle === "archived"` 节点跳过新增/删除判定，避免往返不幂等。

---

## 3. 五条核心端到端交互时序规范

### 时序 1：预制件实例化 + Unity Override 差异 + Apply to Prefab
1. 用户从左侧可折叠 `Prefab Palette` 点击或拖拽「代码工程师」到画布坐标 `(x, y)`。
2. 前端生成客户端 `idempotencyKey = crypto.randomUUID()`，并行：
   - 调 `graph.apply({ baseVersion, idempotencyKey, ops: [{ op: "instantiate_prefab", prefabId: "builtin:engineer" }] })`；
   - 成功后写 `layout.json` 落定 `(x, y)`。
3. 用户在右侧 Inspector 修改该节点的 `persona` 与 `model`：
   - 调 `graph.apply` 下发 `patch_node_overrides`；
   - Inspector 调 `prefab.diff_instance`：被改动的两个字段左侧出现**信号蓝竖条**，旁边显示 `[还原 Revert]` 与 `[推回预制件 Apply]` 按钮。
4. 用户点 `[推回预制件 Apply]`：
   - 若为 `builtin:` 预制件：弹出 `<dialog>` 提示「内置预制件只读，是否派生为工作区变体（Prefab Variant）？」→ 调 `prefab.save_from_instance({ asVariant: true })`。
   - 若为 `ws:` 预制件：先调 `prefab.preview_apply` 在弹窗里列出「将影响本工作区 2 张图的 3 个节点（其中 1 个已局部覆盖不受影响）」，用户点确认后调 `prefab.apply_from_instance`。

### 时序 2：查看节点层级留档 + 手改并 Pin + 局部下游重做（含工作区回滚）
1. 在运行任务台点击画布上的 `n_002_planner` 节点，右侧 Inspector 自动切到「槽位档案」标签：
   - 顶部轮次切换条：`#01` / `#02 (REJECT回流)` / `#03 (当前)`；
   - 上半区折叠展示**入口留档**（按入边列出上游内容与来源 `#entry`，以及读取的黑板版本）；
   - 下半区展示**出口留档**（文本/JSON 计划、Token 费用、Assurance 徽章、关联文件 Diff 按钮）。
2. 用户发现 `#03` 的计划有 1 条步骤写偏，直接点「编辑并 Pin」：
   - 在弹窗中改完那 1 行 → 点确认 → 调 `archive.pin` → 节点角标亮起黄色 `PINNED` 锁徽章，`StalenessEngine` 自动将所有下游标为 `STALE（上游规划师已修改）`。
3. 用户在节点快捷条点「从此节点下游重做」：
   - 弹出确认弹窗（调 `archive.plan_partial({ mode: "replay_from_node", nodeUid })` 预览）：
     - 列出「将跳过并复用缓存：2 个上游节点（省约 \$0.14）」「将重新执行：3 个下游节点」；
     - 勾选框：`[x] 同步将工作区磁盘代码回滚到节点 n_003_engineer 执行前的私有快照（自动备份当前脏改动）`；
   - 点确认 → 调 `run.start({ target: { mode: "replay_from_node", nodeUid, rollbackWorkspace: true } })`。

### 时序 3：时间旅行分叉 A/B 对比（Fork & Diff）
1. 用户想试试把 `n_003_engineer` 换另一个模型或提示词，但不想毁掉当前分支产出：
   - 在节点菜单点「在此分叉试跑（Fork）」→ 调 `branch.fork` 开新分支 `br-try-opus` 并自动切入该分支；
   - 改配置 → 点「只跑过期节点（`dirty_only`）」；
2. 跑完后顶栏切到「分叉对比」二级子页：
   - 调 `branch.diff(main, br-try-opus)` → 左右双栏对比每个下游节点的结论、验收通过率、耗时费用、以及 `vcs.diff_snapshots` 真实代码差异；
   - 选中更优分支点「晋升为主分支（Promote）」→ 调 `branch.promote({ applyWorkspaceSnap: true })`，后端取最新时间戳且含 `workspaceSnapAfter` 的记录回滚并返回 `{ appliedSnapRef }`（P1-45）。

### 时序 4：失败现场一键拉回画布（Debug in Editor）
1. 在「运行历史」表格里看到某次失败运行 `run-1203-9a2f`（挂在 `n_005_inspector`）：
2. 点击行尾「拉入画布调试」→ 调 `run.debug_in_editor({ sourceRunId, focusNodeUid })`；
3. 前端自动切换到新建的调试分支，画布上上游所有节点已带 `PINNED` 锁，聚焦到 `n_005_inspector` 并展开错误原因与工具留痕，用户调完直接点「单节点试跑（`run_single_node`）」。

### 时序 5：409 乐观锁冲突处理（严格禁止静默覆盖）
1. 当 `graph.apply` 返回 `409 Conflict { baseVersion, currentVersion }`（例如另一标签页或 CLI/Copilot 刚更新了图）：
2. 前端绝不自动重试或合并，立即打开 `conflictModal`：
   - 展示冲突版本差；
   - 提供两个显式动作：**「拉取最新版并重新校验我的修改」**（重拉 `graph.load` → 调 `graph.validate(failedOps)` 展示新旧 Diff 后由人工点「确认提交」）或 **「放弃本地未提交修改」**。

---

## 4. 红队销项修订（2026-12-04 已落地）

> 本节为 AUDIT-REDTEAM-v2 §7 在 spec 05 的同步；与前述正文冲突处以本节为准。

- **P1-35**：`CanvasScene.archivedDrawer` 已落地；`toCanvasModel` 归档节点入抽屉，`diffCanvasToOps` 跳过归档增删，黄金图往返幂等。
- **P1-45**：`branch.promote({ applyWorkspaceSnap: true })` 目标快照规则已冻结（最新时间戳且含 `workspaceSnapAfter`），返回 `{ appliedSnapRef }`。
- **P1-37（UI 侧）**：含 `suggestedPrefabs` 的 Copilot 提案需先「保存预制件」再「应用图」，两个确认分离；内存预演已能提前拦截非法提案。
