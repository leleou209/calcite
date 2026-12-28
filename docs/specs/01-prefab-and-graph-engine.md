# 详设 01：预制件引擎（`@calcite/prefab`）与图引擎（`@calcite/graph` v2）内部架构

> 本文档是 [ARCHITECTURE_MASTER_PLAN.md](../ARCHITECTURE_MASTER_PLAN.md) §3 的**方法内部实现级展开**，精确规定数据结构、核心算法、事务协议、并发控制与边界异常处理。

---

## 1. `@calcite/prefab` 内部架构

### 1.1 内存索引与加载管线

`PrefabRegistry` 内部维护两张不可变快照表与一条单调版本号：
- `builtins: Map<string, NodePrefabDef>`：随包内置的 11 个只读预制件（ID 前缀 `builtin:`），启动时冻结（`Object.freeze`），**任何写接口禁止覆写 `builtin:` 前缀**。
- `workspacePrefabs: Map<string, NodePrefabDef>`：从 `<workspace>/.calcite/prefabs/*.prefab.json` 加载的工作区预制件（ID 前缀 `ws:`）。
- `chainCache: Map<string, NodePrefabDef[]>`：继承链解析缓存；每次 `save()` 或 `loadAll()` 时清空失效，避免陈旧缓存。

```text
loadAll()
  ├─ 1. 装载 builtin 预制件表
  ├─ 2. 扫描 .calcite/prefabs/*.prefab.json（按文件名排序，保证确定性）
  ├─ 3. 逐个校验 schema（id 安全校验 assertSafeId、primitive 合法、version >= 1）
  │     └─ 任一文件 JSON 损坏或结构非法：立即抛 PrefabCorruptError（绝不静默跳过）
  └─ 4. 对所有预制件执行 resolveChain(id) 预检：
        └─ 检测悬空父级（missing parent）或循环继承（A -> B -> A），直接抛 PrefabCycleError
```

### 1.2 核心方法内部算法

#### 1) `resolveChain(prefabId: string): NodePrefabDef[]`
- **输入**：目标预制件 ID。
- **算法**：
  1. 若 `chainCache.has(prefabId)` 直接返回浅拷贝。
  2. 初始化 `visited = new Set<string>()`，`stack: NodePrefabDef[] = []`，`curId = prefabId`，`maxDepth = 16`（硬深度护栏防畸形链）。
  3. 循环：
     - 若 `visited.has(curId)` → 抛 `PrefabError("prefab_cycle", [...visited, curId])`。
     - 查找 `def = workspacePrefabs.get(curId) ?? builtins.get(curId)`；不存在则抛 `PrefabError("prefab_not_found", curId)`。
     - `visited.add(curId)`，`stack.push(def)`；若 `stack.length > maxDepth` 抛 `PrefabError("prefab_depth_exceeded")`。
     - 若 `!def.extendsPrefabId` 结束循环；否则 `curId = def.extendsPrefabId`。
  4. 反转 `stack` 得到 `[rootBase, variant1, ..., leaf]`。
  5. **一致性不变量检查**：链中所有预制件的 `primitive` 必须与 `rootBase.primitive` 完全一致；不一致则抛 `PrefabError("prefab_primitive_mismatch")`（禁止 `worker` 变体继承 `judge`）。
  6. 写入 `chainCache` 并返回。

#### 2) `resolveInstance(instance: NodeInstanceDef): NodeConfig`
- **合成顺序**：`PRIMITIVE_FALLBACK_DEFAULTS[instance.primitive]` → `chain[0].defaults` → ... → `chain[k].defaults` → `instance.overrides`。
- **字段合并策略（关键，避免数组/嵌套对象合并歧义）**：
  - **标量与数组字段**（`label / persona / model / tools / references / blackboardReads / blackboardWrites`）：**后者整值覆盖前者**（不是数组 concat，否则子变体或实例永远无法“删掉父级里的某个工具或参考资料”）。
  - **受控嵌套对象**（`outputContract / retry / source / sink / script / gate / subgraph / fanout / session`）：**浅层键合并**（`{ ...baseObj, ...patchObj }`），若 `patchObj` 显式传 `undefined` 则删除该子键。
- **安全与不变量强收敛（合并完成后必须执行）**：
  1. 若最终 `toolMode === "readonly"`：强制从 `tools` 过滤掉写/执行工具集 `WRITE_TOOLS = new Set(["write", "edit", "bash", "spawn_agent", "blackboard_write"])`，无论 `overrides.tools` 写了什么。
  2. 若 `instance.primitive === "source" || instance.primitive === "sink"`：强制 `toolMode = "none"`, `tools = []`, `snapshotBeforeRun = false`。
  3. 若 `snapshotBeforeRun` 未显式指定：当 `primitive === "worker" && toolMode === "readwrite"` 时默认 `true`，其余默认 `false`。
  4. 返回深度冻结或新拷贝的 `NodeConfig`。

#### 3) `diffOverrides(instance: NodeInstanceDef): OverrideDiff[]`
- **作用**：给 UI Inspector 渲染 Unity 式「蓝线差异高亮」与单字段 Revert/Apply。
- **算法**：
  1. 若 `!instance.prefabId` 返回 `[]`（独立节点无预制件基准）。
  2. 先按 `resolveChain(instance.prefabId)` 合成**纯预制件基准配置 `prefabBase`**，同时记录每个字段最终是由链上哪一层定义的 `fieldOwner: Map<keyof NodeConfig, string>`。
  3. 遍历 `Object.keys(instance.overrides)` 中的每个字段 `k`：
     - 用 `canonicalDeepEqual(prefabBase[k], instance.overrides[k])` 比较。
     - 若**不相等**，推入 `{ field: k, prefabValue: prefabBase[k], instanceValue: instance.overrides[k], inheritedFromPrefabId: fieldOwner.get(k)! }`。
     - 若**相等**（用户改了又改回原值），视为无真实差异（不显示假蓝点）。

#### 4) `previewApplyImpact(instance, fields, allGraphs)` & `applyOverridesToPrefab(instance, fields)`
- **为什么必须分两步**：改预制件会波及工作区里多张图的多个个体，必须先展示影响面让用户确认。
- **`previewApplyImpact` 算法**：
  1. 取 `targetId = instance.prefabId`；若 `targetId` 以 `builtin:` 开头，抛出 `PrefabError("cannot_modify_builtin")`（UI 引导走 `saveInstanceAsPrefab({ asVariant: true })`）。
  2. 找出所有直接或间接继承 `targetId` 的预制件集合 `affectedPrefabIds`。
  3. 遍历 `allGraphs` 中所有 `lifecycle === "active"` 的节点 `n`：
     - 若 `n.prefabId` 在 `affectedPrefabIds` 内且 `n.uid !== instance.uid`：
       - 对每个 `f in fields` 检查 `Object.prototype.hasOwnProperty.call(n.overrides, f)`，标记 `overriddenByInstance`（已被覆盖的实例不受影响，未覆盖的实例下次运行会标脏 `prefab_updated`）。
- **`applyOverridesToPrefab` 算法**：
  1. 校验 `targetId` 存在且非 `builtin:`。
  2. 克隆 `targetPrefab`，将 `fields` 对应值从 `instance.overrides` 写入 `targetPrefab.defaults`，`version += 1`。
  3. 调用 `save(targetPrefab)`（原子写 `<id>.prefab.json`）。
  4. 构造 `updatedInstance`：从 `instance.overrides` 删除这批 `fields`，更新 `syncedPrefabVersion = targetPrefab.version`。
  5. **注意**：`updatedInstance` 的落盘由调用方经 `GraphEditor.apply()` 完成（保持图单一写者铁律）。

---

## 2. `@calcite/graph` v2 内部架构

### 2.1 `diagnoseGraphV2(topology, prefabs, opts?)` —— 13 条 Error 的精确图算法

> 命名：v2 诊断导出为 `diagnoseGraphV2`；v1 `diagnoseGraph(graph)` 保留在 `@calcite/graph` 中，两者同名不同签名，切勿直接替换（P1-34）。

诊断器是**纯函数、零 I/O**，输入 `topology` + `prefabs`，输出有序 `GraphDiagnostic[]`（按 `severity: error -> warning`，再按 `code -> nodeId -> edgeId` 排序，确保单测与 UI 展示稳定）。

#### 预处理索引（只建一次，O(V + E)）
- `activeNodes`：`lifecycle === "active"` 的节点集合（`archived` 节点不参与执行，但边若仍指向 `archived` 节点记 `E02`）。
- `resolvedMap`：对每个 `activeNode` 尝试 `prefabs.resolveInstance(n)`；抛 `PrefabError` 则记 `E09 missing_prefab` 并跳过该节点的语义检查。
- `enabledEdges`：`edge.enabled !== false` 的边集合。

#### 关键难点规则内部算法

1. **`E03 required_cycle`（强连通死锁检测）**
   - 仅取 `edge.kind === "required"` 且两端节点均为 `active` 且 `execMode !== "mute"` 的边建有向邻接表。
   - **重要**：`reject` 边与 `error` 边绝不入图（它们是合法的异步/异常反馈环）。
   - 三色 DFS（0=未访、1=栈中、2=完成）找环，命中时把精确环路路径 `n1 -> n2 -> ... -> n1` 写入 `message`。

2. **`E11 xor_deadlock_risk`（条件分支合流死锁检测 — Dify/BPMN 核心坑）**
   - **问题场景**：节点 `J`（judge）发出两条 `conditional` 边分别走分支 `A` 和分支 `B`，然后 `A -> M` 与 `B -> M` 都是 `required` 边，而节点 `M` 的 `joinPolicy === "AND"`。一旦运行时 `J` 只走 `A`，`M` 永远等不到 `B` 而死锁。
   - **精确检测算法**：
     1. 找出所有拥有 ≥2 条不同 `conditionRoute` 出边的分叉源 `splitters`（`judge / script / gate`）。
     2. 对每个分叉源 `S` 的每条条件路由 `r`，从 `r` 的目标节点做正向 BFS（沿 `required` + `conditional` 边），得到每条路由的可达节点集 `reach(S, r)`。
     3. 对任意节点 `M`：若 `M` 存在 ≥2 条入边 `e1, e2`，其起点 `u1, u2` 分别**只属于**同一个 `S` 的**互斥路由集合**（即 `u1 ∈ reach(S, r1) \ reach(S, r2)` 且 `u2 ∈ reach(S, r2) \ reach(S, r1)`），并且 `M.joinPolicy === "AND"` 且 `e1, e2` 均为 `required`：
        → 报告 `E11 xor_deadlock_risk`（指向 `nodeId: M.uid`，明确指出冲突分叉源 `S` 与建议改为 `joinPolicy: "XOR"`）。

3. **`E12 subgraph_cycle`（跨图包嵌套环检测）**
   - `diagnoseGraphV2(topology, prefabs, opts?)` 的 `opts.loadSubgraph?` 是对外可选回调；**`GraphEditor` 始终注入内部 `subgraphLoader`（`store.tryLoad` + 本次待提交子图）**，因此提交阶段 E12 真实生效，不会被静默关闭（P1-36）。
   - 对所有 `primitive === "subgraph"` 节点做 DFS 展开引用图包 ID，维护 `ancestors = Set([topology.id])`；若遇到已在 `ancestors` 中的 `targetGraphId` 立即报 `E12`；最大嵌套深度限制为 5 层。

4. **`W06 bypass_type_mismatch`（Bypass 节点契约检查）**
   - 当 `node.execMode === "bypass"` 且该节点原本是 `judge`（有 `reject` 或 `conditional` 出边）：
     - 发出 Warning：Bypass 后透传文本不包含结构化 `verdict/route`，其 `reject` 出边本轮不会触发，`conditional` 出边仅走 `"*"` 默认分支（若无 `"*"` 则下游被裁剪）。

5. **`optional` 边语义（P0-08）与 E10**
   - `EdgeKind` 实为 **5 种**：`required / conditional / optional / reject / error`。
   - `optional`：**不参与 Barrier**，上游完成后自动投递，不参与条件路由求值；旧图 `required:false` 数据边一律迁为 `optional`，不再借用 `conditional "*"`。
   - `E10_conditional_invalid_source`：`conditional` 边起点必须是 `judge / script / gate`；`optional` 边不受此限。
   - `E02_unknown_node` **只检查 `enabled !== false` 的边**；因 `archive_node` 被禁用的边不报 E02（P1-23）。
   - `E04_reject_invalid_source` 允许起点为 `judge / script / gate`（P1-22：gate 可走 reject）；`E05_reject_to_boundary` 禁止指向 `sink`，且仅拒绝**主动 source**（`source.active !== false`），被动 source 允许回流（P1-40）。
   - `W07_reject_not_direct_upstream`：reject 跨多跳仅告警，运行时按 `rejectResetSubgraph` 重置中间节点（P0-07）。

### 2.2 `compileGraphV2(topology, prefabs)` —— 编译产物升级

`ExecutionPlanV2`（契约命名；v1 `ExecutionPlan` 同名不同义，勿混）在现有字段基础上新增以下预计算表，让运行时 O(1) 决策：

```ts
export interface CompiledNodePlan {
  uid: string;
  primitive: NodePrimitive;
  prefabId?: string;
  execMode: NodeExecMode;
  config: NodeConfig;                 // 经 PrefabRegistry 合成后的最终只读配置
  configHash: string;                 // 供 StalenessEngine 直接消费
  incoming: string[];                 // 全部启用入边 ID
  outgoing: string[];                 // 全部启用出边 ID
  barrierIncoming: string[];          // 参与 AND/XOR/ANY 汇合的入边（排除 reject & error）
  rejectIncoming: string[];           // 会触发本节点 forceReady 的打回入边
  rejectOutgoing: string[];           // 本节点可发出的打回出边
  errorOutgoing: string[];            // 本节点失败耗尽后的异常出边
  conditionalOutgoing: Record<string, string[]>; // routeName -> edgeIds[]
  /** P1-41：实例创建/上次同步的预制件版本，供 prefab_updated 直接消费 */
  syncedPrefabVersion?: number;
}

export interface ExecutionPlanV2 {
  graphId: string;
  version: number;
  maxLoopCount: number;
  defaultBudget?: CostBudget;
  blackboard: Record<string, BlackboardSlotDef>;
  nodes: Record<string, CompiledNodePlan>;
  edges: Record<string, EdgeDefV2>;
  /** 正向拓扑分层（用于标脏单趟传播） */
  topoOrder: string[];
  /** 反向邻接表（用于 run_to_node 与惰性求值祖先追溯） */
  reverseAdj: Record<string, string[]>;
  /** 正向数据邻接表（用于 replay_from_node 与 clearNodes 下游波及） */
  forwardAdj: Record<string, string[]>;
  /** 条件悬挂子图映射：edgeId -> 仅通过该条件边可达的专属节点集合（供惰性求值） */
  exclusiveBranchNodes: Record<string, string[]>;
  /** P0-07：reject 边 -> 需重置的中间节点集合（多跳回流） */
  rejectResetSubgraph?: Record<string, string[]>;
}
```

#### `exclusiveBranchNodes` 计算算法（惰性求值基石）
- 对每条 `conditional` 边 `ce`：
  1. 先计算**不走任何 `conditional` 边**时，从所有无入边源节点出发可达的「无条件骨架节点集 `unconditionalCore`」。
  2. 对 `ce` 的目标节点做正向 BFS（沿 `required` 边），凡是不在 `unconditionalCore` 内、且**上游所有非条件入边也都不在 `unconditionalCore`** 的节点，归入 `exclusiveBranchNodes[ce.id]`。
  3. **效果**：运行时在 `ce` 被真正路由命中前，`exclusiveBranchNodes[ce.id]` 内即便有无入边的独立检索/准备节点（仅服务于该分支），也不会提前启动，彻底避免未走分支空烧 token。

### 2.3 `GraphEditor` —— 串行原子提交与节点生命周期保护

#### 并发模型：Per-Graph 异步互斥锁
`GraphEditor` 内部维护 `locks: Map<string, Promise<void>>`。同一 `graphId` 的所有 `apply()` 调用串行排队进入临界区，不同 `graphId` 互不阻塞。

#### `apply(graphId, req)` 的 6 步原子事务协议

```text
apply(graphId, { baseVersion, idempotencyKey, ops, message })
  │
  ├─ Step 1 [幂等检查]
  │   读 versions/<graphId>/idempotency.jsonl 内存索引：
  │   若已存在 idempotencyKey -> 直接加载当时记录的 version 并返回 { ok: true, deduplicated: true }
  │
  ├─ Step 2 [乐观锁校验]
  │   读取当前 graph.json 得到 current（若不存在且 baseVersion===0 则为空图）：
  │   若 current.version !== baseVersion -> 立即返回 { ok: false, code: 409, baseVersion, currentVersion: current.version }
  │   ※ 铁律：严禁自动 rebase 或合并！UI 必须重拉图 + 重验证 + 人工确认。
  │
  ├─ Step 3 [内存深拷贝试演 ops]
  │   draft = structuredClone(current)
  │   逐条执行 op（任一 op 违反前置条件如 uid 不存在/重复，直接抛 OpInvalidError 转 422）：
  │   • instantiate_prefab: 生成永久 uid（如 "n_004_engineer"），校验 prefab 存在，写 syncedPrefabVersion
  │   • patch_node_overrides: 合并 patch 并 delete unsetFields（不改 uid、不改 primitive）
  │   • archive_node: 设 lifecycle="archived", archivedAt=now；
  │       将其所有关联边标记 enabled=false + 元标记 archivedByNode=uid（不删边记录，便于 restore！）
  │   • restore_node: 设 lifecycle="active"；恢复仅因本节点归档而被禁用的边（前提对端节点也是 active）
  │   • purge_node_hard: 强校验 confirmUid === uid；删除节点与所有关联边；返回待清理槽位清单交调用方确认
  │   • group_to_subgraph:
  │       1) 校验 nodeUids 均为 active；
  │       2) 切割边：内部边搬进新图包；外部入边映射到子图 source 端口；外部出边映射到子图 sink 端口；
  │       3) 创建新图包 newGraphId（version=1），原图替换为单个 subgraph 节点并重连外部边
  │
  ├─ Step 4 [编译期全量诊断]
  │   diagnostics = diagnoseGraph(draft, prefabs)
  │   若存在 severity === "error" -> 整批回滚（未动磁盘），返回 { ok: false, code: 422, diagnostics }
  │
  ├─ Step 5 [原子落盘（按顺序防崩溃撕裂）]
  │   draft.version = current.version + 1
  │   1) writeFileAtomic(versions/<graphId>/<v>.json, draft)     // 1. 先落不可变版本
  │   2) writeFileAtomic(graphs/<graphId>/graph.json, draft)     // 2. 再切换当前图
  │   3) writeFileAtomic(versions/<graphId>/index.json, newIdx)  // 3. 更新索引
  │   4) appendFileSync(idempotency.jsonl, { key, version, ts }) // 4. 记录幂等键
  │
  └─ Step 6 [返回结果]
      返回 { ok: true, version: draft.version, graph: draft, warnings, deduplicated: false }
```

#### 两种写入语义：版本（version）与小变化（minor）

`GraphApplyRequest.mode`：

- **`"version"`（默认）**：按上述 Step 5 追加不可变版本，版本号 +1。**仅用户显式动作**（界面「一键应用」、手动编辑节点/连线）使用。
- **`"minor"`**：就地覆盖 `graph.json`（版本号不变），只追加 `versions/<graphId>/minor.jsonl`（`{seq, at, version, hash, message}`）；不写 `versions/<v>.json`、不改 `index.json`。AI 迭代 / 后台修图一律走此模式，避免版本号被机器刷屏。
  - 幂等：`idempotency.jsonl` 记录带 `minor:true` + `minorSeq`；去重时回读 `graph.json`（而非不存在的 `versions/<v>.json`）。
  - 广播：仍发 `graph_version_bumped`，`data.minor=true` 且 `version` 不变，工作台据此重拉内容。
  - 小变化会随下一次用户确认的版本一起固化进快照，不会丢失。

#### 崩溃自愈规则（修复旧 `REVIEW-2026-11-30` 延后项）
启动加载 `GraphStore` 时，若发现 `versions/<v>.json` 已存在但 `index.json` 中缺失该版本号（说明崩溃发生在 Step 5.1 与 5.3 之间）：
- `GraphStore.reconcileIndex(graphId)` 扫描 `versions/*.json`，以已落盘的完整 JSON 文件为准补齐索引并校正 `graph.json` 指向最大有效版本号，彻底消除三写非原子窗口。

---

## 3. 红队销项修订（2026-12-04 已落地）

> 本节为 AUDIT-REDTEAM-v2 §7 在 spec 01 的同步；与前述正文冲突处以本节为准。

- **P0-03**：预制件文件名统一 `encodePrefabFileComponent` → `ws__<name>.prefab.json`；`assertSafeFileComponent` 拒绝 `<>:"/|?*`、控制字符、尾随点/空格与 Windows 设备名；文件内 `id` 为权威。
- **P0-08**：新增 `EdgeKind "optional"`；旧图 `required:false` 数据边迁为 `optional`；`conditional` 起点限 `judge/script/gate`（E10），`optional"*"` 不再存在。
- **P1-23**：`EdgeDefV2.archivedByNode`；`archive_node` 只禁用边并打标记，`restore_node` 只恢复 `archivedByNode === uid` 的边；E02 只看 enabled 边。
- **P1-26（部分）**：已补 `builtin:agent`；`tools` 仅在 length>0 时写入 overrides（`tools: []` 待收口）；inspector `toolName` 待迁移 `inspector_verdict`。
- **P1-34**：v1 `diagnoseGraph(graph)` 与 v2 `diagnoseGraphV2(topology, prefabs, opts?)` 并存。
- **P1-36**：`GraphEditor` 内部 `subgraphLoader`（`store.tryLoad` + 待提交子图）默认接线，E12 不再可被静默关闭。
- **P1-40（部分）**：E05 禁止 reject 指向 `sink` 与**主动 source**；被动 source（`source.active=false`）允许回流。
- **P1-41**：`CompiledNodePlan.syncedPrefabVersion` 编译期从 topology 拷入；`ExecutionPlanV2.rejectResetSubgraph` 供多跳 REJECT 重置。

---

## 4. Wave 29 基层升维同步：`return` 确定性回环与三类应用节点契约（2026-12-24）

> 完整方法级详案见 [waves/wave-29-spec.md](../waves/wave-29-spec.md)；本节同步 `@calcite/prefab` 与 `@calcite/graph` v2 的基层增量契约。

1. **受控嵌套配置块扩展（`PrefabRegistry.resolveInstance`）**：
   - 浅层键合并白名单新增 `workTerminal / workBrowser / flowLoop`，确保 Variant 继承与实例 Override 无损合并且透传至 `CompiledNodePlan`。
2. **第 6 种语义边 `EdgeKind: "return"` 与健全度/流水线检测规则（`diagnoseGraphV2`，顺延自既有 `E13_unknown_blackboard_key`）**：
   - `return` 边定位为**确定性代码控制流回环/状态跳转**（不参与 `E03` 环检、不进 `barrierIncoming`、剔除出 `reverseAdj`），与面向审校打回的 `reject` 边语义隔离；
   - **既有规则联动**：`E13_unknown_blackboard_key` 同步校验 `workBrowser.bridgeBlackboardKeys`；`W02_dead_end` 豁免常驻 `work_browser(live_host)` 与 `work_terminal(longRunning)`；`W06_bypass_type_mismatch` 覆盖 `flow_loop`；
   - **`E14_return_invalid_source`**：`return` 起点必须为确定性节点（`script` 或 `gate`）；
   - **`E15_return_invalid_target`**：`return` 不得指向 `sink` 或主动 `source`，且 `edge.to` 必须是 `edge.from` 的正向祖先；
   - **`E16_return_guard_and_agent`**：`continuous === true` 须 `cooldownMs >= 100`，否则 `maxIterations >= 1`；回环体包含 `worker / judge` 且未设 `allowAgentInLoop: true` 时阻断报错（显式放行降级为 `W10`）；
   - **`E19–E22` 节点自身配置与拓扑健全度**：校验 `work_terminal`（仅末步允许 `longRunning`、探针正则/端口/本机防 SSRF）、`work_browser`（缺源/路径越界/禁 `file://`）、`flow_loop`（`driver` 闭环性与 `done` 防自锁、`go_back` 悬空分级）、嵌套 `return` 边禁跨室与禁交叉重叠；另有 `W11`（环内外部 `AND` 入边提示）。
3. **编译产物与标脏缓存联动（`compileGraphV2` & `return-reset.ts`）**：
   - `CompiledNodePlan` 新增 `returnIncoming / returnOutgoing`；`ExecutionPlanV2` 新增 `returnResetSubgraph`；`reverseAdj` 剔除 `return` 边防止 `run_to_node` 误拉下游；
   - `HASHED_CONFIG_KEYS` 纳入 `workTerminal / workBrowser / flowLoop`；常驻 `work_terminal(longRunning)` 与 `work_browser` 禁止命中旧槽缓存假就绪。
