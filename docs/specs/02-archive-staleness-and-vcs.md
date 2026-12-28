# 详设 02：层级留档（`@calcite/archive`）、标脏引擎与工作区 VCS（`@calcite/vcs`）内部架构

> 本文档是 [ARCHITECTURE_MASTER_PLAN.md](../ARCHITECTURE_MASTER_PLAN.md) §4 的**方法内部实现级展开**，精确规定节点位置留档、双哈希标脏传播、手改 Pin、分叉对比、以及零污染 Git 私有快照与并行 Worktree 隔离的内部实现。

---

## 1. `@calcite/archive` —— `SlotArchiveStore` 内部架构

### 1.1 磁盘一致性协议

每个分支下每个节点个体的槽位目录结构：
```text
.calcite/graphs/<graphId>/archive/branches/<branchId>/slots/<nodeUid>/
├── meta.json            # { nodeUid, nextEntry, latestEntry, pin?, clearedAt? }
├── entries/
│   ├── 0001.json        # SlotEntryRecord（不可变，写完永不改）
│   └── 0002.json
└── session/             # pi SessionManager 目录（按分支隔离）
```

**写盘不变量**：
- `entries/000N.json` 一旦落盘即为**不可变记录**；哪怕用户手改输出，也是写进 `meta.json.pin`，**绝不篡改原始历史 `000N.json`**，保证审计与时间旅行永远真实。
- `recordEntry()` 采用**先写记录再切指针**：
  1. 获取 `(graphId, branchId, nodeUid)` 异步锁；
  2. 读 `meta.json`（不存在则初始化 `{ nextEntry: 1 }`）；
  3. **P1-09 崩溃窗口防护**：先扫描 `entries/` 取 `max(existing)+1`，与 `meta.nextEntry` 取较大者作为 `entry`；若目标文件已存在立刻抛 `ArchiveCorruptError`（绝不覆写不可变记录）；
  4. `writeFileAtomic(entries/${pad4(entry)}.json, fullRecord)`；
  5. 更新 `meta.nextEntry = entry + 1`, `meta.latestEntry = entry` 并 `writeFileAtomic(meta.json)`；
  6. 释放锁并返回 `fullRecord`。
- 额外提供 `reconcileSlotMeta(graphId, branchId, nodeUid)`：以 `entries/` 实际最大轮次向上修复 `meta.nextEntry/latestEntry`（只向上，不回收编号）。
- 读盘遇到损坏 JSON 直接抛 `ArchiveCorruptError(filePath)`，绝不静默当空槽位覆盖重编号。

### 1.2 核心方法内部算法

#### 1) `pinSlot(graphId, branchId, nodeUid, pin)` & `unpinSlot(...)`
- **作用**：融合 n8n Pin Data 与 LangGraph Live State Edit。
- **内部流程**：
  1. 校验 `pin.payload.content` 存在；若提供 `pin.sourceEntry`，验证对应 `entries/000N.json` 存在。
  2. 原子更新 `meta.json.pin = { pinned: true, pinnedAt: Date.now(), ...pin }`。
  3. **重要语义**：Pin 不会删除旧 `entries/*`，取消 Pin（`unpinSlot`）后槽位立刻恢复指向原本的 `latestEntry` 并重新参与 `StalenessEngine` 正常标脏计算。

#### 2) `clearNodes(graphId, branchId, nodeUids, plan, opts)`
用户对某段下游不满意、要求定向清空时的精确执行流程：
```text
clearNodes(graphId, branchId, seedUids, plan, opts)
  ├─ Step 1 [BFS 计算目标集合 + Pinned 阻断（P1-07）]
  │   blockPinned = opts.preservePinned !== false && opts.forceThroughPinned !== true
  │   从 seedUids 沿 plan.forwardAdj 做 BFS：
  │     遇到 slot.pin?.pinned 且 blockPinned -> 不加入清空集，记入 skippedPinnedUids，
  │       且**立刻停止向下扩展**（下游不受波及）；否则加入 targetSet 并继续扩展。
  │   includeDownstream !== true 时只处理 seedUids。
  │
  ├─ Step 2 [可选：工作区副作用回滚（极关键！）]
  │   若 opts.rollbackWorkspace === true 且存在 vcs：
  │     1) 按 plan.topoOrder 找出待清集合中「最上游」且存在 workspaceSnapBefore 的节点 firstWriteNode；
  │     2) 取其最新生效记录的 snapRef = latestRecord.workspaceSnapBefore；
  │     3) 若存在 snapRef，调用 vcs.restoreSnapshot(workspaceDir, snapRef, { mode: "backup_dirty_first" })；
  │        （先自动备份当前磁盘脏改动，再回滚磁盘文件，彻底消除半成品污染）
  │
  ├─ Step 3 [清理槽位与会话]
  │   对每个待清 uid：
  │     1) 移动/清空 entries/*.json（或归入 .trash/<ts>/ 以便 24h 内反悔），重置 meta.latestEntry = undefined；
  │     2) 若 opts.clearSessions === true：清空 slots/<uid>/session/ 目录（强制 pi 下次重新开会话，不残留错误记忆）。
  │
  └─ Step 4 [返回 ClearReport]
      返回 { clearedNodeUids, skippedPinnedUids, pinBlockedBoundaryUids, clearedEntryCount, rolledBackToSnap }
```

#### 3) `forkBranch(graphId, { fromBranchId, atNodeUid, atEntry, name, plan })`
时间旅行分叉（不覆盖原支线，用于 A/B 试跑对比）：
```text
forkBranch(...)
  ├─ Step 1 [划分「保留上游」与「待重跑下游」]
  │   1) 计算 atNodeUid 的所有真下游集合 downstream = BFS(atNodeUid, plan.forwardAdj) \ {atNodeUid}；
  │   2) 其他所有节点均视为「分叉点及之前」的保留集 keepSet；
  │   3) 校验 fromBranchId 中 atNodeUid 的目标 entry（默认 latestEntry）存在。
  │
  ├─ Step 2 [创建新分支目录]
  │   生成 newBranchId = `br-${stamp}-${rand4}`；
  │   创建 archive/branches/<newBranchId>/slots/。
  │
  ├─ Step 3 [复制留档与独立会话]
  │   1) 拷贝 blackboard.json 到新分支，并写 blackboardSnapshot（按 atEntry 留档的 blackboardReadVersions 回溯，P1-33）；
  │   2) 对 keepSet 中每个 uid：
  │      - 若 uid === atNodeUid 且指定了 atEntry：仅拷贝 entries/0001..000{atEntry}.json，设 latestEntry = atEntry；
  │      - 其余节点拷贝其全部 entries/ 与 meta.json；
  │      - 拷贝 slots/<uid>/session/（确保新分支上 pi 继续对话绝不污染原分支会话文件；长会话应改走 SessionManager.forkFrom，P1-08 待收口）；
  │   3) downstream 中的节点在新分支下保持空槽位（等待后续重跑）。
  │
  ├─ Step 4 [注册分支元信息]
  │   原子更新 archive/branches.json，追加 ExecutionBranch，但不强制切换 activeBranchId（由调用方决定是否 switchBranch）。
  │
  └─ Step 5 [工作区提示]
      记录分叉点锚定快照 anchorSnapRef = atRecord.workspaceSnapAfter ?? atRecord.workspaceSnapBefore，
      并写入 branches.json（UI 据此提示可回滚至 anchorSnapRef 再跑新支线）。
```

#### 4) `diffBranches(graphId, branchA, branchB, nodeUids?)`
- 遍历目标节点（默认取两侧分支 `slots/` 目录的并集，按 nodeUid 排序；签名未传 plan）：
  1. 分别取 `recA = latestEntry(branchA, uid)`、`recB = latestEntry(branchB, uid)`；
  2. 对比 `output.content`、`output.verdict`、`cost.estimatedUsd`；
  3. 若两侧均有 `workspaceSnapAfter`，调用 `vcs.diffSnapshots(ws, recA.workspaceSnapAfter, recB.workspaceSnapAfter, { includePatch: false })` 汇总本节点造成的文件级差异；
  4. 返回 `BranchDiffReport` 供双栏 A/B 视图展示。

#### 5) `promoteBranch(graphId, branchId, opts?)`（P1-45）
- 选取规则：扫描该分支所有槽位最新留档，取**最新时间戳且含 `workspaceSnapAfter`** 的记录作为目标快照；无则不动工作区。
- `opts.applyWorkspaceSnap === true` 且存在 vcs 时调用 `vcs.restoreSnapshot(workspaceDir, snapRef, { mode: "backup_dirty_first" })`。
- 无论是否有快照，都返回 `{ appliedSnapRef }`（无快照为 `undefined`，不静默吞错）；随后把 `activeBranchId` 切到该分支。

---

## 2. `StalenessEngine` —— 双哈希标脏传播与局部执行规划

### 2.1 规范化哈希计算（防误标脏铁律）

#### `canonicalJson(value: unknown): string`
- 递归对所有 Object 的 key 按字典序排序；
- 忽略值为 `undefined` 的属性；
- 数组保持顺序；
- 最终输出紧凑 JSON 字符串并计算 `sha256` hex。

#### `computeConfigHash(config: NodeConfig, primitive: NodePrimitive): string`
**显式白名单机制**（只哈希真正影响执行结果的字段，排除 `label`、`description`、UI 坐标等纯展示字段）：
```ts
const HASHED_CONFIG_KEYS = [
  "persona", "model", "provider", "thinkingLevel", "maxTokens",
  "toolMode", "tools", "references", "outputContract", "joinPolicy",
  "blackboardReads", "source", "sink", "script", "gate", "subgraph", "fanout",
] as const;
```
- **好处**：用户给节点重命名、调布局、改重试次数或改超时，**绝不会**导致下游全部误标脏重烧钱！

#### `computeInputHash(inputsByEdge, blackboardVersions): string`
- 入参统一为 `Record<edgeId, SlotInputPayload>`（兼容旧调用方的 `Record<edgeId, string>`，P2-06 已收口）；
- 对 `inputsByEdge` 按 `edgeId` 排序，取 `{ edgeId, content, fromEntry }`；
- 对 `blackboardVersions` 按 `key` 排序，取 `{ key, version }`；
- `sha256(canonicalJson({ inputs, blackboardVersions }))`。

### 2.2 `evaluate()` —— 拓扑序单趟标脏传播状态机

按 `plan.topoOrder` 依次评估每个节点 `u`，维护结果表 `result: Record<string, StaleState>` 与「有效出口载荷指纹表」`effectiveOutputHash: Record<string, string>`：

```text
for uid of plan.topoOrder:
  node = plan.nodes[uid]
  slot = archive.getSlotMeta(graphId, branchId, uid)
  latest = slot.latestEntry ? archive.getEntry(graphId, branchId, uid, slot.latestEntry) : undefined

  // 优先级 1：Mute 静音截断
  if node.execMode === "mute":
    result[uid] = { status: "muted", reasons: [] }
    continue

  // 优先级 2：Pin 冻结（阻断上游标脏继续往下传播！）
  if slot.pin?.pinned:
    result[uid] = { status: "pinned", latestEntry: slot.latestEntry, reasons: [] }
    // P0-02：与下游 inputsByEdge.content 同一比较域（content 优先，否则 plan/spec 序列化串）
    effectiveOutputHash[uid] = sha256(pinDeliveryContent(slot.pin.payload))
    continue

  // 优先级 3：Bypass 旁路直通（透传上游标脏状态）
  if node.execMode === "bypass":
    // P1-31：bypassed 且带上游标脏也视为脏，继续向下透传
    upstreamStale = 任意非 mute 入边来源 u ∈ result 且 status ∈ {stale, empty}
                       或 (status === "bypassed" 且 reasons.length > 0)
    result[uid] = { status: "bypassed", reasons: upstreamStale ? [upstream_stale] : [] }
    effectiveOutputHash[uid] = latest
      ? sha256(latest.output.content)             // P0-02：实际聚合载荷内容
      : 聚合上游 effectiveOutputHash
    continue

  // 优先级 4：空槽位（从未跑过或已被清空）
  if !latest:
    result[uid] = { status: "empty", reasons: [{ code: "never_executed", detail: "节点尚无留档" }] }
    continue

  // 优先级 5：逐项核对标脏原因（可同时命多条，全部如实报告给 UI）
  reasons = []
  1) 配置检查：if latest.configHash !== node.configHash -> push("node_config_changed")
  2) 预制件版本检查：if instance.prefabId && instance.syncedPrefabVersion < prefab.version -> push("prefab_updated")
  3) 黑板检查：对每个 k in node.config.blackboardReads：
     // P1-31：缺失 key 优雅视为 version=0，绝不 TypeError
     if (currentBB[k]?.version ?? 0) !== latest.blackboardReadVersions[k] -> push("blackboard_changed", sourceId: k)
  4) 上游检查：对每条启用的入边 e (from -> uid, kind !== "reject" && kind !== "error")：
     - 若 result[from].status === "muted" -> 跳过
     - 若 result[from].status === "empty" -> push("upstream_cleared", sourceId: from)
     - 若 result[from].status === "stale" -> push("upstream_stale", sourceId: from)
     - 若 result[from].status === "bypassed" 且 reasons.length > 0 -> push("upstream_stale", sourceId: from)
     - 否则比对实际入边输入：
       expected = latestOf(from).deliveredByEdge?.[e.id]?.hash
                  ?? (result[from].status === "pinned" ? sha256(pinDeliveryContent(pin.payload)) : effectiveOutputHash[from])
       若 sha256(latest.inputsByEdge[e.id]?.content ?? "") !== expected
       -> push("upstream_output_changed", sourceId: from)

  if reasons.length > 0:
    result[uid] = { status: "stale", latestEntry: latest.entry, reasons }
  else:
    result[uid] = { status: "fresh", latestEntry: latest.entry, reasons: [] }
    effectiveOutputHash[uid] = sha256(latest.output.content)
```

### 2.3 `planPartialExecution()` —— 5 种局部运行模式的规划算法

| 模式 | `nodesToExecute` 计算规则 | `nodesReusedFromSlot` | `rollbackSnapRef` 确定规则 |
|---|---|---|---|
| `full` | 全部非 `muted` 且非 `pinned` 节点 | 所有 `pinned` 节点 | 无（全新跑） |
| `dirty_only` | 所有 `status ∈ {empty, stale}` 节点（及因它们重跑而必须连带重跑的下游非 `pinned` 节点） | 所有 `fresh` 与 `pinned` 节点 | 最上游 `readwrite` 待执行节点的 `workspaceSnapBefore`（如用户勾选回滚） |
| `replay_from_node(X)` | 从 `X` 沿 `forwardAdj` BFS 收集的 `{X} ∪ downstream(X)`，剔除 `muted` 与 `pinned`（遇 `pinned` 默认停止穿透；`forceThroughPinned=true` 时继续扩展，P1-07） | 所有不在执行集内、但作为执行集边界上游的 `fresh/pinned` 节点（含被强制穿透的 Pin） | 若 `rollbackWorkspace=true`：取 `X` 的最新记录 `workspaceSnapBefore`（若 `X` 无快照则向最近祖先写节点回溯） |
| `run_single_node(X)` | 仅 `{X}`（校验其所有非 mute 必达上游均有 `latestEntry` 或 `pin`，否则报 `missing_upstream_slot`） | 所有直接上游节点 | 可选 `X.workspaceSnapBefore` |
| `run_to_node(X)` | 从 `X` 沿 `reverseAdj` 反向 BFS 得到全部祖先集 `ancestors(X) ∪ {X}`；其中 `status ∈ {empty, stale}` 者进执行集，其余 `nodesPruned` | `ancestors(X)` 中 `fresh/pinned` 节点 | 无 |

---

## 3. `@calcite/vcs` —— 零污染 Git 私有快照与并行 Worktree 内部架构

### 3.1 `GitShadowVcs` —— 真字节级影子快照（P0-04 方案 A）

普通 `git stash` / `git commit` 会污染用户 `HEAD`、暂存区与 `git log`，且 `git add`/`read-tree -u` 会应用 `core.autocrlf` 与 `.gitattributes` 改字节。落地实现**完全绕开 filter/checkout**：

#### 统一命令基座（`git-exec.ts`）
```text
SHADOW_GIT_CONFIG = [-c core.longpaths=true, -c core.autocrlf=false,
                     -c core.safecrlf=false, -c core.quotepath=false]
IDENTITY_ENV     = { GIT_AUTHOR_NAME/EMAIL=calcite@localhost,
                     GIT_COMMITTER_NAME/EMAIL=calcite@localhost, GIT_TERMINAL_PROMPT=0 }
runGit = spawn("git", [...SHADOW_GIT_CONFIG, ...args], { shell: false, windowsHide: true })
```
- 所有 ref 组件先过 `assertSafeRefComponent` / `assertSafeSnapRef`（禁 `..`、`@{`、空白、`~^:?*[\\`、尾随 `.`/`.lock`，P1-12）；
- 时间戳用 `Date.now()`（不用 ISO 的 `:`），同毫秒重复时追加 `-1/-2…` 唯一化。

#### `captureSnapshot(workspaceDir, meta)`
```text
1) 遍历工作区（排除 .calcite/），区分普通文件与符号链接；
2) 普通文件：git hash-object -w --no-filters --stdin-paths  -> 原始字节直接进 object DB；
   符号链接：git hash-object -w --no-filters --stdin      -> 链接目标字符串作为 blob；
3) 用 git update-index --add --cacheinfo 在临时索引中建 tree（不碰 .git/index）；
4) git write-tree 得 TREE_HASH；
5) git commit-tree $TREE_HASH（有 HEAD 时 -p HEAD，P1-11）+ 固定身份；
6) git update-ref refs/calcite/snaps/<runId>/<nodeUid>-<phase>-<Date.now()>[-n]；
7) finally 删除临时索引。
```
- **ignored 文件不在快照范围**（`.gitignore` 语义）；这是显式边界（P1-43），UI 需提示。

#### `restoreSnapshot(workspaceDir, snapRef, opts)`
```text
restoreSnapshot(ws, snapRef, { mode = "backup_dirty_first" })
  ├─ Step 1  git rev-parse --verify "${snapRef}^{tree}"，失败抛 VcsError("snapshot_not_found")
  ├─ Step 2  若 backup_dirty_first：先 captureSnapshot(safety/pre-restore) 备份当前脏改动
  ├─ Step 3  git ls-tree -r -z <snapRef> 枚举目标树；git cat-file --batch 取原始 blob，
  │          按 mode 精确写回（符号链接恢复为链接，P0-04）
  ├─ Step 4  集合差删除：git ls-files --cached --others --exclude-standard 枚举当前工作区，
  │          凡不在目标树中的一律删除；.git/ 与 .calcite/ 双重 assert 拒绝删除
  └─ Step 5  返回 { backupSnapRef }
```

#### `diffSnapshots(ws, snapA, snapB, opts)`
- **两次调用**再按路径合并（P1-16）：`git diff --name-status -z A B` 取 status，`git diff --numstat -z A B` 取 additions/deletions；
- 详尽模式 `includePatch: true` 时 `git diff --unified=3 A B -- <paths>`，单文件超 512KB 标 `truncated: true`。

### 3.2 `WorktreeManager` —— 并行写代码节点的隔离与无损合并

**何时启用 Worktree**：
在同一并发执行批次 `batch` 中，若存在 **≥2 个**节点同时满足 `config.toolMode === "readwrite"` 且 `config.workspaceIsolation === "worktree"`：

1. **分配阶段（`acquireWorktree`）**：
   - 在批次启动前拍一张公共基线快照 `baseSnapRef`；
   - 为每个并行写节点执行：`git worktree add --detach ".calcite/worktrees/<短id>" "${baseSnapRef}"`（目录名用短 hash，P1-14）；
   - **挂入 ignored 依赖**（`linkIgnored`：`node_modules` / `.env*` / 包管理器缓存等以只读链接/硬链接方式进入 worktree，P1-18）；失败则回滚刚创建的 worktree 并抛 `VcsError`；
   - 把 `PiNodeExecutor` 的 `cwd` 指向该 Worktree 目录，但 **sessionDir 仍锚定主工作区**（P1-08）。
2. **合并阶段（`mergeWorktree`，按批次内确定性节点 UID 顺序串行合回）**：
   - 节点执行完毕先 `executor.dispose()`（P1-19），再在 Worktree 内拍最终提交 `nodeResultRef`；
   - 先做**无工作区三方合并预演**：`git merge-tree --write-tree --merge-base="$baseSnapRef" "$currentMainSnap" "$nodeResultRef"`；
   - **退出码语义（P1-17）**：`0` 成功；`1` 解析 `conflicts[]`；其它值 fail-loud 抛 `VcsError`（绝不把仓库损坏当冲突展示）；
   - **情况 A（0，无冲突）**：写新 ref `mergedSnapRef`，`restoreSnapshot(ws, mergedSnapRef, { mode: "hard" })` 原子更新主工作区；
   - **情况 B（1，冲突）**：保留 worktree 目录，返回 `{ ok: false, conflicts }`，运行时挂起人工闸门。
3. **释放阶段（`releaseWorktree`）**：
   - 成功合并后 `git worktree remove --force` + `git worktree prune`；Windows EBUSY 时重试并保留目录，绝不强删仍被占用的目录。

### 3.3 非 Git 目录降级实现（`CopyFallbackVcs`）
若用户工作区尚未初始化 Git：
- 在 `.calcite/cache/blobs/` 下建立内容寻址文件池（按文件 SHA-256 存内容，相同文件多轮快照自动去重）；
- 每次 `captureSnapshot` 只写一份轻量清清单 JSON（`relativePath -> { sha256, mode, size }`，排除 `.calcite/`、`node_modules/`、`dist/`；符号链接记 `symlinkTarget`）；
- `pruneBlobs()` 按引用计数回收不可达 blob；
- `acquireWorktree` 不支持真 worktree，自动向调度器声明 `supportsParallelWriteIsolation = false`，运行时强制将同批多个 `readwrite` 节点降级为**串行执行**并打一条 `vcs_fallback_serial_writes` 日志，绝不偷偷并行踩脚！

---

## 4. 红队销项修订（2026-12-04 已落地）

> 本节为 AUDIT-REDTEAM-v2 §7 在 spec 02 的同步；与前述正文冲突处以本节为准。

- **P0-02**：`SlotEntryRecord.deliveredByEdge`；`evaluate` 比对上游边时优先取 `deliveredByEdge[e.id].hash`，Pin 用 `pinDeliveryContent`，bypass 用聚合载荷 `output.content`。
- **P0-04 / P1-11~19**：VCS 已改真字节级 `hash-object --no-filters` + `cat-file`；统一 `SHADOW_GIT_CONFIG`（longpaths/autocrlf/safecrlf/quotepath）；固定 author/committer；`assertSafeRefComponent`；`shell:false` + `:(exclude)`；还原用 `ls-tree` + 集合差；diff 两次调用；merge-tree 退出码区分；worktree 挂入 ignored 依赖；dispose 先于 merge/release。
- **P1-07**：`clearNodes` BFS 阶段即被 Pin 阻断；`forceThroughPinned` + `pinBlockedBoundaryUids`；`replay_from_node` 同语义。
- **P1-09**：`recordEntry` 分配前扫描 `max(existing)+1`，冲突抛 `ArchiveCorruptError`；新增 `reconcileSlotMeta()`。
- **P1-10**：`writeBlackboard` per-(graphId,branchId) 异步锁 + 临界区重读 + `canonicalDeepEqual` 同值不 bump。
- **P1-31**：bypassed 继承上游标脏；缺失黑板 key 视为 version=0；`prefab_updated` 比对 `syncedPrefabVersion`。
- **P1-33**：`forkBranch` 写 `anchorSnapRef` + `blackboardSnapshot`。
- **P1-45**：`promoteBranch` 取最新时间戳且含 `workspaceSnapAfter` 的记录，返回 `{ appliedSnapRef }`。
- **仍未收口**：P1-08（`forkBranch` 会话应改 `SessionManager.forkFrom` 并裁剪 atEntry 后会话）、P1-43（`captureSnapshot` 未返回 `excludedIgnored` 摘要）。
