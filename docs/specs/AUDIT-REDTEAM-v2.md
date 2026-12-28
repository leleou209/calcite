# AUDIT-REDTEAM-v2 — 5 份详设 × 真实 `pi` SDK × Windows Git 源码级红队审计

> **审计时点**：2026-12-04 00:54（本地）
> **审计边界**：纯只读。未修改任何代码或已有文档；仅新增本报告。审计期间并行 Agent 正在写 `packages/contract/src/v2-types.ts`、`migrate.ts`、`contract-v2.test.ts`，本报告对它们的结论是**该时点快照**。
> **环境**：Windows 11 Home China 10.0.26300；Node **v24.15.0**；pnpm 11.7.0；Git **2.45.1.windows.1**；`@earendil-works/pi-coding-agent` / `pi-ai` 均为 **1.7.0**。
> **基线**：`pnpm typecheck` 实测 **0 错误**。`pnpm test` 未执行（`node-agent.test.ts` 会命中真实 LLM/网络，且本任务要求只读；89 例基线由 `tests/unit + tests/integration` 的 84 个 `test()` + 6 个 `maybe()` 构成，扣除 1 个 e2e 后正好 89）。
> **证据路径约定**：`PI/` = `apps/runner/node_modules/@earendil-works/pi-coding-agent/dist/`，`PAI/` = `apps/runner/node_modules/@earendil-works/pi-ai/dist/`。

---

## 0. 结论摘要

| 级别 | 数量 | 定义 |
|---|---:|---|
| **P0** | **8** | 不修必炸：API/字段不存在、核心状态机必然卡死、Windows 上必然写坏、或设计目标（字节级还原/无工具越权）已被实测推翻 |
| **P1** | **45** | 高概率逻辑坑/竞态/死锁/跨文档漂移；不修会在 M1–M5 集中爆雷 |
| **P2** | **24** | 清晰度、一致性、可实施性收紧；不影响主流程但会让实现者各写一套 |

**最关键的三个 P0/P1**

1. **P0-01 惰性分支没有终态收口**：任何“judge + 两条互斥条件分支 + 合流”的图，未命中分支的节点永远停在 `idle`，而整跑完成判定只看 `complete`，结果 **每次都会 `blocked`**；`mute` 节点也没有向下游传播 `deadIncoming`，同样卡死。这是 v2 最核心的“惰性求值”卖点，必须先修。
2. **P0-02 `effectiveOutputHash` 与真实投递载荷不是同一对象**：详设用 `sha256(latest.output.content)`，但运行时对 judge PASS 投递的是**上游被验收产出**、planner 投递的是 **plan JSON**、bypass 是聚合载荷、Pin 是 `payload` 对象。下游拿实际收到的 content 去比对，**永远不相等**，于是“每次评估都 stale”或“永远 fresh 不了”。必须由运行时把真实投递载荷/哈希写进 `SlotEntryRecord`。
3. **P0-08 旧图迁移把 optional 数据边映射成 `conditional "*"`**：`E10` 要求 conditional 起点必须是 judge/script/gate，而运行时也只有它们会 `resolveConditionalFan`。`full-graph.json` 的 `planner→engineer`、`source→inspector` 等 optional 边迁移后 **要么 422，要么永不投递**，与 M0“旧图无损迁移、89 例全绿”直接冲突。

---

## 1. P0（不修必炸）

### P0-01 惰性分支 / `mute` 分支没有终态收口，整跑必然 `blocked`

- **位置**：`docs/specs/03-runtime-executors-and-audit.md` §1.2 L45–L51（`demanded` 初始化与 `resolveConditionalFan`）、L53–L68（`propagateDeadBranch`）、L73（`checkJoinReady`）；`docs/ARCHITECTURE_MASTER_PLAN.md` §5.1 L807–L810；`docs/specs/02-archive-staleness-and-vcs.md` §2.2 L143–L149（mute 优先级）。
- **源码实证**：
  - `propagateDeadBranch` 只在 conditional 边“未命中”时由 `resolveConditionalFan` 调用（spec 03 L50–L51）；**没有任何路径在 `mute` 节点完成时调用它**。
  - `exclusiveBranchNodes` 内的节点初始 `demanded=false`（L47），而 `checkJoinReady` 第一行就是 `if (!rt.demanded) return false`（L73）。未选中的分支节点既不会执行，也不会被标记 `pruned/skipped`。
  - 当前运行时的完成判定是 `staticNodes.every((n) => n.state === "complete")`（`packages/runtime/src/index.ts:262-266`）。`idle` 不是 `complete`，所以只要有一条未命中分支，`allComplete=false`，`run_ended` 报 `blocked`。
- **最小精确修法**：
  1. 节点进入 `pruned`（mute / 局部计划裁剪）时，遍历其非 reject/error 出边，写入目标 `deadIncoming` 并调用 `propagateDeadBranch`。
  2. 调度循环结束后增加 `finalizeUndemanded()`：所有仍 `idle` 且 `!demanded` 或“live barrier 入边全死 + pending 空”的节点，显式置 `skipped`/`pruned` 并 emit 事件。
  3. 完成判定把 `complete | skipped | pruned` 视为终态；新增“judge 两互斥分支 + 共享 sink”回归测试，禁止只测单分支。

### P0-02 `effectiveOutputHash` 与运行时真实投递载荷不一致 → 永久假 stale / 永远 fresh 不了

- **位置**：`docs/specs/02-archive-staleness-and-vcs.md` §2.2 L151–L185；`docs/specs/03-runtime-executors-and-audit.md` §2 Step 9 L205。
- **源码/SDK 实证**：
  - spec 02 对 fresh 节点写 `effectiveOutputHash[uid] = sha256(latest.output.content)`（L185），对 Pin 写 `sha256(canonicalJson(slot.pin.payload))`（L153），对 bypass 写“聚合上游 effectiveOutputHash”（L160）。
  - spec 03 明确：judge PASS 向下游投递 `upstreamVerifiedContent`（L205，且该符号未定义）；bypass 投递“聚合 pending”；Pin 投递 `payload`。而下游留档的 `inputsByEdge[e.id].content` 是**实际收到的字符串**。
  - 契约 `SlotEntryRecord` 没有“实际投递载荷/投递哈希”字段（`packages/contract/src/v2-types.ts:533-566`）。于是 judge/planner/bypass/pin 四类节点的哈希与下游记录永远不是同一对象；pin 更是“JSON 对象 vs content 字符串”。
- **最小精确修法**：在 `SlotEntryRecord` 增加 `deliveredByEdge: Record<edgeId, { content: string; hash: string }>`（由运行时 Step 8 内核采样写入），`effectiveOutputHash` 一律取 `deliveredByEdge[e.id].hash`；Pin/bypass 按“实际下发给每条边的 content”生成同一哈希。补 judge PASS、pin、bypass 三条 golden 测试。

### P0-03 Windows 文件名直接使用 `ws:` / `graphId` / `uid` → NTFS ADS，预制件静默“写入成功但扫不到”

- **位置**：`docs/specs/01-prefab-and-graph-engine.md` L13（ID 前缀 `ws:`）、L74（原子写 `<id>.prefab.json`）、L19（扫描 `*.prefab.json`）；`packages/contract/src/paths.ts:33-44`（`assertSafeId` 只挡 `/`、`\`、`.`、`..`）。
- **实测证据**（Node v24 on Windows 11）：
  - `fs.writeFileSync("ws:eng.prefab.json", ...)` **成功**，但 `readdirSync` 只看到零字节文件 `ws`，`*.prefab.json` 扫描不到；读回只能靠 `"ws:eng.prefab.json"` 这个 ADS 路径。
  - `a<b.json` 直接 `ENOENT`；`CON.json` 在本机虽可写，但它属于 Windows 保留设备名，跨版本/工具链不可依赖。
  - `assertSafeId("ws:eng", ...)` 返回通过；`assertSafeId("a:b", ...)` 也通过。
- **最小精确修法**：新增 `assertSafeFileComponent()`：拒绝 `<>:"|?*`、控制字符、尾随 `.`/空格、Windows 设备名（CON/PRN/AUX/NUL/COM1…）；预制件文件名用编码（如 `ws__eng.prefab.json` 或 `sha256(id).slice(0,16).prefab.json`），**以文件内 `id` 为权威**而不是文件名；`graphId`/`nodeUid`/`runId` 直接落盘前同一校验。Windows 上补 ADS 回归测试。

### P0-04 Git 影子快照不是字节级还原，M3 的“字节级还原”验收在默认 Windows Git 下必然失败

- **位置**：`docs/specs/02-archive-staleness-and-vcs.md` §3.1 L202–L232；`docs/ARCHITECTURE_MASTER_PLAN.md` M3 L1041（“回滚后工作区字节级还原”）。
- **实测证据**：
  - 本机 `git config --list --show-origin`：`C:/Program Files/Git/etc/gitconfig` 设置 **`core.autocrlf=true`**、**`core.symlinks=false`**。
  - `core.autocrlf=true` 下，工作区 `a\r\nb\nc\r\n`（混合换行）经 `git add -A` + `git write-tree` + `git read-tree --reset -u` 后变成 `a\r\nb\r\nc\r\n`——**字节不一致**。
  - `.gitattributes` 的 `text/eol` 与 clean/smudge filter 同样会在 `git add` 与 checkout 时改字节；`core.symlinks=false` 会把符号链接检出成普通文本文件。
- **最小精确修法**（二选一，必须写进详设）：
  - **A（推荐，真字节级）**：快照/还原不走 `git add`/`read-tree -u`，改为 `git hash-object -w --no-filters` + `git update-index --add --cacheinfo` 建树，还原用 `git cat-file blob`/`checkout-index` 并显式恢复 mode/符号链接；完全绕开 autocrlf/filter。
  - **B（降级承诺）**：所有 shadow git 命令强制 `-c core.autocrlf=false -c core.safecrlf=false -c core.symlinks=true`，并把 M3 验收改成“文本规范化后还原一致”，同时把 `.gitattributes`/symlink 限制写进 README。

### P0-05 Pin 节点作为 REJECT 回流目标 → 永远回放同一 Pin，固定耗尽 `maxLoopCount`

- **位置**：`docs/specs/02-archive-staleness-and-vcs.md` §1.2 L35–L38（Pin 阻断标脏）；`docs/specs/03-runtime-executors-and-audit.md` §2 Step 1 L93–L98、Step 9 L185–L200。
- **实证**：REJECT 分支设置 `target.forceReady = true`（L197）；但 Step 1 先判 `slot.pin?.pinned`，构造 synthetic record 并直接跳 Step 9 投递（L96–L98）。也就是说 **Pin 优先级高于 forceReady**：上游被 Pin 住后，judge 每轮看到的还是同一份 Pin 内容，必然再次 REJECT，直到 `maxLoopCount` 耗尽。详设没有禁止“Pin 节点成为 reject 目标”的规则。
- **最小精确修法**：在 `diagnoseGraph` 增加 `E14 reject_target_pinned`（或运行时在 forceReady 且 pin 命中时 fail-loud 抛 `pinned_reject_target`）；二选一：
  - 编译期禁止 Pin 节点作为任何 reject 边的 `to`；
  - 或 REJECT 回流本轮**临时挂起 Pin**（emit `pin_suspended_by_reject`），执行真实上游，恢复后 Pin 仍保留。绝不静默回放 Pin。

### P0-06 Copilot 只“挂载 4 个工具”不足以剥离 bash/write；按现详设实现会保留默认读写工具

- **位置**：`docs/specs/04-copilot-rpc-and-daemon.md` §1.1 L18–L22、§1.3 L22–L38。
- **SDK 实证**：
  - `PI/core/sdk.d.ts:34-45`：`tools` 省略时默认启用 `read/bash/edit/write`；`noTools` 只提供 `"all" | "builtin"` 两种抑制模式。
  - `PI/core/sdk.js:148-160`：`allowedToolNames = options.tools ?? ...`；`initialActiveToolNames = selectedToolNames ?? defaultToolNames`。**只传 `customTools` 而不传 `tools` 白名单，内置工具仍然激活**。
  - 现有 `packages/node-agent/src/index.ts:184-199` 已证明正确做法是把 custom 工具名并入 `tools` 白名单。
- **最小精确修法**：Copilot 会话必须显式传：
  ```ts
  tools: ["list_prefabs", "inspect_node", "validate_ops", "submit_proposal"],
  customTools: [...],
  ```
  创建后断言 `session.getActiveToolNames()` 与上述集合严格相等；补安全测试：`write/bash/edit/read` 均不可见。注意 `noTools:"all"` 会把 custom 工具也关掉，单独使用它**不能**达到“只留 4 个工具”的目的。

### P0-07 REJECT 指向非直接上游时，中间节点不会被重置 → 回流无效果或整跑卡死

- **位置**：`docs/specs/03-runtime-executors-and-audit.md` §2 Step 9 L185–L200；`packages/runtime/src/index.ts:463-475`。
- **源码实证**：当前实现只删除 `e.from === target.to && e.to === judge` 的直接数据入边（L472），然后 `target.forceReady=true`（L469）。若 reject 边跨越多跳（judge → 上游 A 的祖先 T，中间还有 B），T 重跑后的产出投递给 B；但 **B 已是 `complete`**，`deliver` 只写 pending、不重新执行（v2 同样没有 reset 规则），judge 永远收不到 T 的新产出，最终 `blocked` 或继续拿旧内容验收。
- **最小精确修法**：
  - 在 `diagnoseGraph` 增加 `E15 reject_not_direct_upstream`，要求 reject 边的 `to` 必须是 judge 的直接 required 上游；或
  - 运行时计算 `target→judge` 的所有非 reject/error 路径，把中间节点重置为 `idle` 并清掉该子链 pending（保留无关 required 入边）。
  - 补 3 跳 reject 回归测试；当前 89 例只覆盖直接 `w→i`。

### P0-08 旧图 optional 数据边迁移成 `conditional "*"`：E10 直接判非法，运行时也永不投递

- **位置**：`packages/contract/src/migrate.ts:245-273`（`required:false` 数据边 → `kind:"conditional"` + `conditionRoute:"*"`）；`docs/ARCHITECTURE_MASTER_PLAN.md` §3.2 E10 L529；`docs/specs/03-runtime-executors-and-audit.md` §1.2 L49–L51（只有 judge/script/gate 完成时调用 `resolveConditionalFan`）。
- **实证**：
  - `apps/runner/examples/full-graph.json` 的 `e4 planner→engineer`、`e6 source→inspector` 均为 `required:false` 数据边；`simulation.json` 的 `e4/e5` 同理。迁移后两条边都是 `conditional "*"`，起点是 worker/source，**命中 E10**（conditional 起点必须 judge/script/gate）。
  - 即使绕过 E10，worker/source 完成后不会调用 `resolveConditionalFan`，这两条边**永远不会被投递**。这与 M0“旧图无损迁移、旧 89 例经迁移层全绿”（master L1038）冲突。
- **最小精确修法**：新增第五种边关系 `EdgeKind: "optional"`（非 Barrier、上游完成即自动投递、不参与条件求值），或把 `conditional"*"` 的语义扩展为“任意 primitive 完成即自动投递”并豁免 E10；`exclusiveBranchNodes` 只对非 `"*"`/路由类 conditional 生效。迁移器、诊断器、运行时、测试必须同一版更新。

---

## 2. P1（高概率逻辑坑 / 竞态 / 死锁 / 跨文档漂移）

### P1-01 `rejectCount > maxLoopCount` 与基线 `>=` 差一，直接打破 89 例

- **位置**：spec 03 §2 Step 9 L194；`packages/runtime/src/index.ts:454`。
- **实证**：现实现是 `if (n.rejectCount >= this.maxLoopCount)`；`tests/integration/runtime.test.ts:139-162` 断言 `maxLoopCount:2` 时 `loops.i === 2` 且 `failed`；`tests/integration/regressions.test.ts:213-243` 断言“图写 1 只 REJECT 1 次”。详设改成 `>` 会允许 `maxLoopCount+1` 次，旧测试必红。
- **修法**：统一为 `>=`（`maxLoopCount` = 允许的拒绝次数上限）；或改测试并明确“maxLoopCount = 允许的返工轮数”，但必须同步 master/README，不能只改详设。

### P1-02 同时监听 `turn_end` 与 `message_end` 会把同一条 assistant 消息的 usage 计算两次

- **位置**：spec 03 §3.1 L237。
- **SDK 实证**：`PA/dist/types.d.ts:461-486` 中 `turn_end.message` 与 `message_end.message` 都是同一条 `AgentMessage`；`PA/dist/agent-loop.js:123` 发 `message_end`，L185 又用**同一 `message`** 发 `turn_end`。`message_end` 还会为 user/toolResult 消息触发（L124、L673）。不做 role 过滤而两边累加 `usage.input/output/cacheRead`，token 与费用会翻倍。
- **修法**：只监听 `message_end` 并以 `message.role === "assistant"` 过滤；或只监听 `turn_end`。把 `message.role` 检查写成类型守卫，补一条“一个 turn 只计一次”的单测。

### P1-03 手算 `model.cost` 单价表会漏掉阶梯价与 provider 实收价；SDK 已算好 `usage.cost` / `getSessionStats()`

- **位置**：spec 03 §3.1 L237。
- **SDK 实证**：`PAI/types.d.ts:299-331`：`Usage` 自带 `cost { input, output, cacheRead, cacheWrite, total, totalFromProvider? }`；`ModelCost` 还带 `tiers`（`PAI/providers/model-schema.d.ts:37-58`）。`AgentSession.getSessionStats()` 直接返回聚合后的 `tokens {input,output,cacheRead,cacheWrite,total}` 与 `cost`（`PI/core/agent-session.d.ts:927-943`）。
- **修法**：`CostMetrics.estimatedUsd` 直接取 `usage.cost.total`（保留 `totalFromProvider` 标记）；整节点费用优先 `session.getSessionStats()`；仅在 provider 不返回 usage 时才用 `model.cost` 兜底，并显式处理 `tiers`。

### P1-04 `outputContract.mode === "route"` 但 `routes` 未声明时，`routes.includes()` 直接 TypeError

- **位置**：spec 03 §2 Step 5 L153–L154。
- **实证**：`OutputContract.routes?: string[]` 是可选字段（`v2-types.ts:83`）。详设直接 `!routes.includes(result.route)`，未做 `routes ?? []` 或编译期强制。
- **修法**：在 `diagnoseGraph`/`compileGraph` 对 `mode==="route"` 且 `routes` 空/缺失报 `E10`（或新 `E16 route_contract_missing`）；运行时用 `const routes = config.outputContract.routes ?? []`，空数组时一律 `judge_invalid_route` 而不是崩溃。

### P1-05 judge PASS 投递的 `upstreamVerifiedContent` 是未定义符号；多 required 入边没有合并规则

- **位置**：spec 03 §2 Step 9 L205。
- **实证**：全文只在 L205 出现该符号；NodeRT 只有 `lastProducedOutput`（L38）。当前 v1 用 `requiredDataInput(n)` 把所有 required 入边内容 `join("\n\n")`（`packages/runtime/src/index.ts:288-296`），v2 详设没有对应定义。
- **修法**：定义 `upstreamVerifiedContent = required 入边按 edgeId 排序后 join("\n\n")`（与 v1 一致），或显式规定“仅 main required 入边”；写入 `rt.lastProducedOutput` 前记录该值，便于审计复现。

### P1-06 planner / `spec_json` 的投递内容从 v1 的结构化 JSON 变成模型话术

- **位置**：spec 03 §2 Step 9 L205（非 judge 一律 `result.content`）；master §5.1 缓存/投递未细化。
- **实证**：v1 运行时对 planner 投递 `JSON.stringify(result.plan, null, 2)`，对带 `spec` 的 agent 投递 `JSON.stringify(result.spec, null, 2)`（`packages/runtime/src/index.ts:513-520`）。v2 详设改成 `result.content`，下游会从“可解析计划”退化为自然语言，`plan_json`/`spec_json` 契约名存实亡，也会加剧 P0-02 的哈希漂移。
- **修法**：在 Step 9 明确 `plan_json` → `JSON.stringify(result.plan)`，`spec_json` → `JSON.stringify(result.spec)`，并把这些派生内容写入 P0-02 的 `deliveredByEdge`。

### P1-07 `clearNodes` / `replay_from_node` 的“遇 Pin 停止穿透”与 BFS 实现自相矛盾，`ClearOptions` 也没有 `forceThroughPinned`

- **位置**：spec 02 §1.2 L46–L53、§2.3 L194；契约 `ClearOptions`（`v2-types.ts:682-693`）。
- **实证**：Step 1 先沿 `forwardAdj` 做完整 BFS 得到 `targetSet`，Step 2 才把 pinned 节点移出；此时**下游早已被收进 targetSet**，“阻断继续清空它的下游”不可能实现。`ClearOptions` 只有 `preservePinned`，没有“显式强制穿透”字段。
- **修法**：BFS 时遇到 `pin.pinned` 且 `preservePinned !== false` 就停止扩展该分支；新增 `forceThroughPinned?: boolean`（默认 false），并在 `ClearReport` 记录被 Pin 截断的边界节点。`replay_from_node` 用同一 BFS 助手。

### P1-08 `forkBranch` 直接拷贝运行中的 `session/`，且 `atEntry` 不截断会话；Worktree 下 cwd 变化会丢会话

- **位置**：spec 02 §1.2 L76–L91；`packages/node-agent/src/index.ts:174-180`（`SessionManager.continueRecent(cwd, sessionDir)`）。
- **SDK 实证**：
  - `PI/core/session-manager.js:1379-1386`：自定义 `sessionDir` 时 `continueRecent` 会按 **cwd** 过滤（`filterCwd` + `sessionCwdMatches`，L446-448）。Worktree 每轮路径不同（`.calcite/worktrees/<runId>-<uid>`），上一轮 session header 的 cwd 与下一轮不相等 → **找不到会话，记忆丢失**。
  - `SessionManager.forkFrom(sourcePath, targetCwd, sessionDir)` 已存在（`PI/core/session-manager.js:1402-1445`），会重写 header 的 cwd 并原子写新文件；直接 `fs.cp` 运行中的 JSONL 既可能拷到半行，也不会改 cwd。
  - `atEntry` 只截断 `entries/0001..000N`，但 `session/` 仍包含全部后续回合；分叉后的 pi 记忆与留档不一致。
- **修法**：分支会话一律走 `SessionManager.forkFrom`（并指定 targetCwd=主工作区），禁止 `fs.cp` 运行中的 session；`atEntry < latestEntry` 时同时从 session 中裁剪对应消息（或对 atNodeUid 强制新开会话）；Worktree 节点的 sessionDir 必须锚定**主工作区** `.calcite/...`，不得从 `execCwd` 推导。

### P1-09 `recordEntry` 先写 entry 再切 meta：崩溃后下一条会覆盖“不可变”的 `000N.json`

- **位置**：spec 02 §1.1 L24–L30。
- **实证**：Step 3 写 `entries/N.json`，Step 4 才更新 `meta.nextEntry=N+1`。若两步之间崩溃，meta 仍是 `nextEntry=N`；下一次 `recordEntry` 会再次 `writeFileAtomic(entries/N.json)`，**覆盖已落盘记录**，直接违反“写完永不改”的不变量。
- **修法**：分配 entry 前扫描 `entries/` 取 `max(existing)+1` 与 `meta.nextEntry` 的较大者；目标文件已存在则 fail-loud `ArchiveCorruptError`（或改用 `wx` 独占创建）。启动时增加 `reconcileMeta()` 修正 `nextEntry/latestEntry`。

### P1-10 黑板写入无并发控制；并行节点会丢更新，同值重写还会无意义 bump 版本

- **位置**：`docs/ARCHITECTURE_MASTER_PLAN.md` §4.1 L650-654（`writeBlackboard` 只返回 version）、spec 03 §2 Step 2/8；`v2-types` 无黑板锁类型。
- **实证**：`MessageFlowRuntime` 同批节点 `Promise.all` 执行（`packages/runtime/src/index.ts:254`），而黑板是 `blackboard.json` 的读-改-写；详设没有 per-key 锁、CAS 或合并协议。两个 readwrite 节点同时写不同 key 会互相覆盖；写相同值也 `version+1`，把订阅下游全部误标脏。
- **修法**：按 `(graphId,branchId,key)` 串行化写入（进程内异步锁 + 写入前重新读盘）；若 `canonicalDeepEqual(old,new)` 则不 bump；跨进程用文件锁或单 daemon 写者。

### P1-11 `git commit-tree` 命令缺少 `-p HEAD`，且未处理空 author identity

- **位置**：spec 02 §3.1 L223。
- **实测证据**：`git commit-tree "$TREE_HASH" -m ...` 生成的是**无父提交**；文档却说“parent 记为当前 HEAD 仅作溯源”。在没有全局 `user.name/user.email` 的环境，实测直接 `fatal: empty ident name (for <>) not allowed`。
- **修法**：命令改为 `git commit-tree "$TREE" -p HEAD -m ...`（空仓库无 HEAD 时省略 `-p`）；显式传 `-c user.name=calcite -c user.email=calcite@localhost`（或 `GIT_AUTHOR_*`/`GIT_COMMITTER_*` env），避免依赖用户全局身份。

### P1-12 快照 Ref 名不安全：ISO 时间戳的 `:` 被 Git 拒绝，`assertSafeId` 又放行 `..`/`@{`/空格/`.lock`

- **位置**：spec 02 §3.1 L226（`${timestamp}`）；`packages/contract/src/paths.ts:33-36`。
- **实测证据**：
  - `git update-ref refs/calcite/snaps/run/n1-before-2026-12-04T10:00:00Z` → `fatal: refusing to update ref with bad name`（exit 128）。
  - `assertSafeId("a..b")` / `"a@{b"` / `"a b"` / `"a.lock"` 全部通过，但 `update-ref` 全部拒绝。
- **修法**：新增 `assertSafeRefComponent()`，按 `git check-ref-format` 规则校验（禁 `..`、`@{`、空白、`~^:?*[\\`、尾随 `.`/`.lock`）；时间戳统一用 `Date.now()` 或 `toISOString().replace(/[:.]/g,"-")`；ref 名建议用 `encodeURIComponent`/hash 后的 uid。

### P1-13 Windows 上把 bash 片段直接交给 `shell:true`：单引号路径、`2>/dev/null`、`|| true` 全部失效

- **位置**：spec 02 §3.1 L209–L212、L248；`docs/specs/03-runtime-executors-and-audit.md` §3.2 L260（`spawn(..., {shell:true})`）。
- **实测证据**：
  - `cmd.exe` 不剥单引号：`git add -A -- . ':!.calcite'` 实测 `fatal: ':!.calcite': '':!.calcite'' is outside repository`；双引号同样被当成路径字符。
  - `cmd.exe` 下 `2>/dev/null` 报 `The system cannot find the path specified.`；`true` 也不保证存在。
  - 用 `spawn("git", ["add","-A","--",".",":(exclude).calcite"], {shell:false})` 才稳定；`:(exclude)` 也避开 `!` 在 cmd 延迟展开下的风险。
- **修法**：VCS 层统一 `execFile/spawn` **shell:false + args 数组 + env: {GIT_INDEX_FILE}`；禁止把 `export`、`|| true`、`2>/dev/null` 写进参数；`.calcite` 排除改用 `:(exclude).calcite`；空 HEAD 用 `spawnSync` 检查 exit 128 后跳过。

### P1-14 `core.longpaths` 未开启：Worktree/深层路径在 260 字符处必炸

- **位置**：spec 02 §3.2 L265（`.calcite/worktrees/<runId>-<nodeUid>`）；本机配置。
- **实测证据**：`git config --get core.longpaths` 无输出；仅在 `Program Files/Git/etc/gitconfig` 有 `core.autocrlf=true`、`core.symlinks=false`。Git for Windows 默认 `core.longpaths=false`。
- **修法**：所有 shadow git 命令强制 `-c core.longpaths=true`；worktree 目录使用短 runId（如 `run-<6位hash>`）；`captureSnapshot` 前检测路径长度并 fail-loud 提示用户开启 long paths。

### P1-15 `restoreSnapshot` 的临时索引语义未定义：空索引无法删除“运行中新增的已跟踪文件”，ignored 文件也永远不还原

- **位置**：spec 02 §3.1 L246–L248。
- **实测证据**：
  - 用**捕获后的索引**执行 `git read-tree --reset -u <snap>`，会删除 `POST` 中存在、SNAP 中不存在的 `new.txt`；用**空索引**执行则只检出目标文件，`new.txt` 仍在，必须靠后续 `ls-files --others` 清理。
  - 若 Step 3.2 使用新的临时索引，`ls-files --others` 会把大量“快照内但不在空索引”的文件误列为多余并删除。
  - `git add -A` 遵循 `.gitignore`，被节点改坏/删除的 ignored 文件（`.env`、`dist/`、`node_modules/`）**不在快照里，无法还原**。
- **修法**：详设写明“先以当前工作区填充临时索引（`read-tree HEAD` + `add -A`），再 `read-tree --reset -u <snap>`，并复用同一个 `GIT_INDEX_FILE` 做 `ls-files --others`”；清理时用 `git ls-tree -r --name-only <snap>` 做集合差，禁止无脑删；明确 ignored 文件不在回滚范围并给出 UI 提示。

### P1-16 `git diff --numstat --name-status` 不能同时给出 status 与增删行数

- **位置**：spec 02 §3.1 L253。
- **实测证据**：同一对 tree 上执行 `git diff --numstat --name-status A B`，输出只有 `M\ta.txt` / `A\tb.txt`（name-status 格式），**没有** `1\t0\ta.txt` 的计数。`--numstat` 单独才有计数。
- **修法**：两次调用（`git diff --numstat` + `git diff --name-status`）按路径合并；或解析 `git diff --raw --numstat` 不存在，别幻想一条命令全拿。

### P1-17 `git merge-tree` 的退出码 1 是“冲突”，128/2 是“参数/树错误”；详设把所有非 0 都当冲突

- **位置**：spec 02 §3.2 L269–L274。
- **实测证据**：冲突合并返回 `exit=1` 并打印 conflict stages；`--merge-base=nope` 返回 `exit=128`（`fatal: could not parse as tree`）。
- **修法**：`exitCode === 0` 成功；`=== 1` 解析冲突；其它值 fail-loud 抛 `VcsError`，绝不能把“仓库损坏”展示成“文件冲突”让人工闸门卡住。

### P1-18 Worktree 是快照检出，不含 `node_modules` / `.env` 等 ignored 依赖；节点在里面根本跑不起来，合并也会丢 ignored 改动

- **位置**：spec 02 §3.2 L265–L267；spec 03 §2 Step 3/6。
- **实证**：`git worktree add --detach <baseSnapRef>` 检出的树来自 `git add -A` 快照，而 `captureSnapshot` 明确遵循 `.gitignore`（L216 注释）；`node_modules`、`.env`、`dist` 不在树里。`PiNodeExecutor` 的 `bash` 在 worktree cwd 执行 `npm test`/`pytest` 会直接失败；节点写入的 ignored 文件也不会进入 `nodeResultRef`，合并时静默丢失。
- **修法**：分配 worktree 后把主工作区的 ignored 依赖（至少 `node_modules`、包管理器缓存、`.env*`）以只读链接/硬链接/复制方式挂入；或在 UI 明确禁止 worktree 节点依赖未跟踪文件。合并阶段额外做 ignored 文件的 manifest diff，冲突时同样转人工。

### P1-19 `releaseWorktree` 发生在 executor dispose 之前：Windows 上 `worktree remove --force` 可能 EBUSY

- **位置**：spec 03 §2 Step 6（合并/释放）与 Step 9（结束后 dispose）；spec 02 §3.2 L276–L277。
- **实证**：当前 `MessageFlowRuntime.run()` 在所有节点结束后才统一 `executor.dispose()`（`packages/runtime/src/index.ts:273`）；而 `mergeWorktree/releaseWorktree` 在 Step 6 就要删除目录。Windows 不允许删除仍被进程作为 cwd 或持有句柄的目录；`git worktree remove --force` 会失败。
- **修法**：worktree 节点在 Step 6 前先 `executor.abort/dispose`（或确保所有子进程退出），`remove` 失败时重试并保留目录；释放顺序写进详设状态机，不能只写“成功合并后 remove”。

### P1-20 Script 测试框架正则与实际输出不符：pytest 失败在 passed 前会漏计数，Jest 的 `Tests:` 冒号直接不匹配

- **位置**：spec 03 §3.2 L252–L258。
- **实测证据**（Node 直接跑详设正则）：
  - `pytest`：`/(\d+) passed(?:,\s*(\d+) failed)?/` 对 `1 failed, 2 passed` 得到 `["2", undefined]`，**失败数丢失**；真实 pytest 经常把 failed 放前面。
  - `jest`：`/Tests\s+(?:(\d+) failed\s*\|\s*)?(\d+) passed/` 对 `Tests:       1 failed, 1 passed, 2 total` 返回 **null**（`Tests` 后是冒号，不是空白；分隔符是逗号不是 `|`）。
  - `vitest` 的 `Tests  1 failed | 2 passed` 才能匹配。
- **修法**：拆成框架专用解析器：pytest 分别抓 `(\d+) failed`、`(\d+) passed`、`(\d+) skipped`；jest 用 `/Tests:\s+(?:(\d+) failed,\s*)?(?:(\d+) passed,)?/`；vitest 保留现正则；go_test 排除缩进子测试；每个解析器用真实样例做表驱动测试。

### P1-21 `envAllowList` 若按字面过滤，Windows 上 `npm/node/pytest` 连启动都做不到

- **位置**：spec 03 §3.2 L259–L262。
- **实证**：Windows 子进程至少需要 `SystemRoot`、`ComSpec`、`PATH`、`PATHEXT`、`TEMP`/`TMP`、`USERPROFILE`、`APPDATA`、`LOCALAPPDATA`；缺 `SystemRoot` 会导致大量 Win32 API/Node 原生模块失败，缺 `PATHEXT` 时 `npm` 解析不到 `npm.cmd`。
- **修法**：`envAllowList` 只作为“额外允许项”，基础环境永远注入上述白名单；在详设给出 Windows/POSIX 两套最小集合与一条 `node -e`/`npm --version` 冒烟测试。

### P1-22 Gate 请求没有持久化落点；`LocalSupervisor` 纯内存，重启后等待态必丢；且 E04 禁止 gate 发 reject 与 `GateDecision.reject` 冲突

- **位置**：spec 03 §3.3 L280–L284；`docs/specs/04-copilot-rpc-and-daemon.md` L123–L126；`packages/runtime/src/supervisor.ts:15-42`；master L527（E04）与 `v2-types.ts` `GateDecision.action`（含 `"reject"`）。
- **实证**：`LocalSupervisor` 用内存 `pending/resolvers` 保存问题；`SupervisionStore` 只有 plans/preflights/interventions（`packages/supervision/src/store.ts:51-84`），没有 `GateRequest` 的 save/get/list。daemon 重启后 `--resume` 读到 `state.json`，但 `ask()` 的 Promise 与问题已不存在，节点永远停在 waiting。另：E04 只允许 judge/script 作为 reject 起点，但 `GateDecision.action: "reject"` 明确让 gate 走 reject 边。
- **修法**：新增 `SupervisionStore.saveGate/listPendingGates/answerGate` 与 `GateRequest` 落盘；`resume` 时重建 resolvers 并回到 waiting；E04 明确允许 `gate` 作为 reject 源（或删除 GateDecision.reject 并只允许 route/approve）。

### P1-23 `archive_node` 禁边与 E02“边指向 archived 即 error”冲突；`EdgeDefV2` 也没有 `archivedByNode` 元字段

- **位置**：spec 01 §2.3 L184–L187；master L520（E02）；`v2-types.ts:255-269`（`EdgeDefV2` 只有 `enabled:boolean`）。
- **实证**：archive_node 保留边记录并 `enabled=false`，同时要求“元标记 archivedByNode=uid”；但契约没有该字段，restore_node 无法区分“因归档禁用”与“用户手动禁用”。若 E02 对 disabled 边也报错，则**每次 archive_node 都会被自己的诊断 422 回滚**，功能不可用。
- **修法**：`EdgeDefV2` 增加 `archivedBy?: string`（或 `originallyEnabled?: boolean`）；E02 明确只检查 `enabled !== false` 的边；restore_node 只恢复 `archivedBy === uid` 的边；补“archive→restore 边状态完全还原”的测试。

### P1-24 `GraphEditor.apply` 的幂等键在崩溃窗口/重启/跨进程下不可靠；且 `GraphStore.save` 仍是第二条写路径

- **位置**：spec 01 §2.3 L168–L207。
- **实证**：Step 5 先写版本文件、graph.json、index，最后才 `appendFileSync(idempotency.jsonl)`（L198–L202）。若在 3 与 4 之间崩溃，版本已推进但幂等键缺失；客户端重试会因 `baseVersion` 过期拿到 409，而不是 `deduplicated`。详设只写“内存索引”，未规定启动时如何从 JSONL 重建。`GraphEditor` 用进程内 `locks`，daemon 与 CLI 两个进程可同时写同一图。另：`GraphStore.save()`（`packages/store/src/graph-store.ts:50-63`）仍在被 RPC `graph.save` 使用，走的是另一套“先版本后 current 再 index”的顺序，二者会互相覆盖。
- **修法**：把 `idempotencyKey` 写进版本 JSON 并在启动扫描 `versions/*.json` 重建索引；幂等记录与版本提交用同一原子文件（或先追加后写版本，崩溃时以幂等记录为准）；加 OS 级文件锁（`proper-lockfile`/mkdir lock）；RPC 只保留 `graph.apply`，`graph.save` 标 deprecated 并转调编辑器。

### P1-25 `group_to_subgraph` 未定义跨边界的 reject/error 边与新图原子性；`forwardAdj/reverseAdj` 是否含 reject/error 也没写

- **位置**：spec 01 §2.3 L188–L193；`ExecutionPlanV2` 注释 `v2-types.ts:462-489`。
- **实证**：组内 judge 的 reject 边指向组外上游时，按“外部入边映射到子图 source 端口”会得到 `sink/source` 边界，直接触发 E05；error 边同理可能穿越。Step 3 还会新建另一张图包（version=1），但原图提交与新图写入不在同一原子事务，崩溃会留下孤儿图或半替换拓扑。`forwardAdj/reverseAdj` 用于 `clearNodes`/`run_to_node`，若包含 reject 边，judge 会被当成其上游的“下游”，分叉/清理范围错误。
- **修法**：group_to_subgraph 前先校验“被切节点集合的 reject/error 边不得跨边界”，否则 422；新图写入采用“先写新图临时目录→原图提交成功后 rename”的两阶段；显式规定 `forwardAdj`/`reverseAdj` 只含 `required`（或 `required+conditional`），reject/error 单独建表。

### P1-26 迁移目标 `builtin:agent` 不存在；`tools: []` 旧语义丢失；inspector 工具名被改成 `judge_decision`

- **位置**：master L172（`agent -> builtin:agent`）；`packages/contract/src/migrate.ts:52-67, 162-171, 218`；master §3.1 内置预制件表只有 `assistant-spec`，没有 `agent`；`packages/node-agent/src/index.ts:160-167`（`tools.length > 0` 才覆盖默认）；`tests/integration/node-agent.test.ts:74`（断言 `inspector_verdict`）。
- **实证**：迁移出的 `agent` 节点引用不存在的 prefab，M1 诊断立即 E09；旧图 `tools: []` 在 v1 表示“用默认工具”，迁移写成 `overrides.tools=[]` 后变成“一个工具都没有”；旧 inspector 实际挂的是 `inspector_verdict`，迁移硬编码 `judge_decision`，prompt/工具测试行为漂移。
- **修法**：新增 `builtin:agent`（或 `agent` 迁移为无 prefabId 的 worker）；`tools` 仅在 `length > 0` 时写入 overrides；inspector 的 `toolName` 迁移为 `inspector_verdict`（v2 若要改名，提供别名并保留旧名）。

### P1-27 v2 执行器/钩子契约缺失：`askGate`、`onToolTrace`、`NodeResult.cost`、`ExecutorFactory`、新 `execute` 形参都不在 contract

- **位置**：spec 03 §2/§3；`packages/contract/src/v2-types.ts`（全文无 `NodeHooks/NodeRequest/NodeResult/ExecutorFactory`）；`packages/contract/src/index.ts:250-282`（v1 `NodeHooks` 只有 `askHuman/spawn`，v1 `NodeResult` 无 `cost/toolTraceIds/artifactRefs/conditions/route`）。
- **实证**：spec 03 的 9 步管道调用 `executor.execute({ node, input, entry, blackboardSlice, cwd, hooks })`，并依赖 `hooks.onToolTrace`、`hooks.askGate`；v2 契约里这些类型完全不存在。实现者若复用 v1 `NodeRequest`，`cwd/blackboardSlice` 丢失，worktree 与黑板注入无法接线。
- **修法**：在 v2-types 增加 `NodeRequestV2`、`NodeResultV2`、`NodeHooksV2`、`ExecutorFactory`、`ExecutorCreateContext`，字段与 spec 03 逐项对齐；`NodeResult.cost?: CostMetrics` 保持可选以免破坏 v1 测试。

### P1-28 SSE：`eventsAfter` 读到半行会抛错；`run_started` 与磁盘 seq 是两个权威，重连可能丢事件

- **位置**：spec 04 §3.2 L91–L112；`packages/store/src/event-log.ts:11-18`、`packages/rpc/src/run-catalog.ts:91-104`；`packages/runtime/src/index.ts:207-214`。
- **实证**：
  - `EventLog.parseLine` 对半行直接 `throw`；`WorkspaceRunCatalog.events()` 同样对任一坏行抛错。运行中 SSE 重连会与 `appendFileSync` 并发读，完全可能读到未写完的最后一行 → 500。
  - `MessageFlowRuntime.run()` 先 `emit("run_started")`（seq=1），**之后**才 `this.seq = max(store.events.seq)`（L214）；`RunStore.emit` 内部又由 `EventLog.append` 重新编号（`event-log.ts:53`）。同一 `run_started` 在内存总线与磁盘中的 seq 不同；重连时按 seq 去重会把 live 的 `run_started` 丢掉，或 worse，把后续事件当成旧事件。
- **修法**：把 seq 分配收敛到单一权威（建议 `RunStore`/`EventLog`），runtime 从 store 取 `nextSeq()` 后再 emit；`eventsAfter` 读取时忽略最后一个无换行的半行（记录审计标记并重试），或写入时用“临时文件+rename”保证整行可见。

### P1-29 RPC 层引用了不存在的 TypeBox 依赖，且 JSON-RPC 2.0 的 `error.code` 被写成字符串

- **位置**：spec 04 §2.1 L52–L65；`packages/rpc/package.json`（依赖只有 contract/store/supervision）；`packages/rpc/src/registry.ts:6-13`（当前响应 shape 是 `{ok,value}`）。
- **实证**：`typebox` 只作为 `@calcite/tools` 的传递依赖存在于 pnpm store，`@calcite/rpc` 没有声明；`register()` 也不接收 paramSchema。JSON-RPC 2.0 规定 `error.code` 必须是整数（保留 -32768..-32000），详设却把 `"GRAPH_VERSION_CONFLICT"` 放进 `code`，同时另起 `httpStatus`。现有 `tests/unit/rpc.test.ts` 断言 `{ok,value,error:{code:"method_not_found"}}`，M5 换协议会直接红。
- **修法**：`@calcite/rpc` 增加 `typebox` 依赖并扩展 `register(method, schema, handler)`；JSON-RPC `code` 用 `-32000 + n` 的整数，领域码放 `error.data.code`；HTTP 状态码只作为传输层提示。为 v1 响应保留适配层或显式升级测试。

### P1-30 `WorkspaceWriteLock` 被引用但从未定义；不同 branch 并发运行会同时写同一工作区

- **位置**：spec 04 §2.2 L77。
- **实证**：`activeRuns` 只按 `(graphId,branchId)` 防重；详设自己承认“不同 branch 可并发，但共用主工作区写文件受工作区级 `WorkspaceWriteLock` 协调”，而 `WorkspaceVcsPort` 与 contract 中没有任何锁接口/文件锁实现。`clearNodes` 的 `rollbackWorkspace` 也可能在另一分支运行时执行（spec 02 §1.2 L55–L60）。
- **修法**：定义 `WorkspaceWriteLock` 端口（acquire/release/withLock），基于 `.calcite/locks/workspace.lock` + `open(..., "wx")`/心跳；所有 `captureSnapshot`、`restoreSnapshot`、`mergeWorktree`、`clearNodes(rollback)`、worktree 节点执行都必须持锁；跨分支并发写默认串行或 fail-loud。

### P1-31 标脏引擎的盲区：`bypassed` 上游不传播、缺失黑板 key 会崩、`references` 文件内容不参与哈希

- **位置**：spec 02 §2.2 L143–L185；`v2-types.ts:79-83`（`references: string[]`）。
- **实证**：
  - 优先级 3 只把 `stale|empty` 视为上游脏（L145–L149）；若上游是 `bypassed` 但自身 stale，下游不会继承。
  - L170 `currentBB[k].version` 对已被删除的黑板 key 直接 TypeError，没有 `unknown_key` 分支。
  - `computeConfigHash` 的白名单包含 `references` 字符串本身；若 `references` 是文件路径，文件内容变化不会标脏，节点会拿旧产物继续跑。
- **修法**：传播状态用递归 `effectiveStale(status)`（`bypassed` 继承上游、`pinned` 终止）；缺失 key 记为 `blackboard_changed` 而不是崩溃；`references` 要么存内容，要么把文件 `sha256/mtime` 纳入 `computeConfigHash`。

### P1-32 `RunViewAcceptance` 扁平结构无法表达多 judge 的逐字验收清单；`RunView` 也缺少 `tools` 证据链

- **位置**：spec 03 §4.4；`v2-types.ts:843-851`（`RunViewAcceptance { declared: string[]; ... }`）。
- **实证**：一张图可以有多个 `judge`，每个 `outputContract.acceptance` 不同；扁平 `declared/checked` 会把不同 judge 的 criterion 混在一起，且同名 criterion 无法区分来源。`RunView` 只含 decisions/artifacts，没有 `tools.jsonl` 的 trace 索引，UI“证据链”无法从 RunView 单独渲染（违背“只读投影”的自足性）。
- **修法**：`RunViewAcceptance` 改为 `byNode: Record<nodeUid, {declared: string[]; checked: ConditionCheck[]; unverifiable: string[]}>`；`RunView` 增加 `toolTraces: ToolTraceRecord[]`（或 traceId 索引 + 按需 RPC）。

### P1-33 `ExecutionBranch` 缺 `anchorSnap` 字段；`forkBranch` 复制的是“当前黑板”而非分叉点历史黑板

- **位置**：spec 02 §1.2 Step 5 L95–L96（记录 `anchorSnap`）；`v2-types.ts:618-629`（`ExecutionBranch` 无该字段）；spec 02 Step 3 L85（复制当前 `blackboard.json`）。
- **实证**：详设说“记录分叉点锚定快照”，但契约无处落盘；`forkBranch` 复制的是分支**当前**黑板值，而时间旅行应回到 `atNodeUid@atEntry` 当时读取的黑板版本（留档里有 `blackboardReadVersions`，但没有历史值）。从一个旧 entry 分叉后，下游会读到“未来”的黑板，`StalenessEngine` 只能把下游全部标脏。
- **修法**：`ExecutionBranch` 增加 `anchorSnapRef?: string` 与 `blackboardSnapshot?: Record<key, {value,version}>`；`forkBranch` 按 atEntry 的 `blackboardReadVersions` 回溯历史值（若无法回溯则 fail-loud 提示），并写入 branches.json。

### P1-34 v2 `diagnoseGraph(topology, prefabs)` 与 v1 同名不同签名；直接替换会打破 89 例

- **位置**：spec 01 §2.1 L76（v2 签名）；`packages/graph/src/index.ts:48`（v1 `diagnoseGraph(graph)`）；`tests/unit/graph.test.ts:94-108,154`（断言 `unknown_node`、`isolated_node`、`reader_not_readonly`、`reject_from_non_inspector`）。
- **实证**：v1 诊断码 `reader_not_readonly`、`reject_from_non_inspector`、`no_source`、`no_sink`、`inspector_no_input`、`planner_no_input`、`fanout_bad_worker` 在 v2 13 条 Error 表中没有对应项；同名替换会让旧测试拿不到这些码。master M1 又要求“旧 89 例全绿”。
- **修法**：v2 诊断导出为 `diagnoseGraphV2(topology, prefabs)`，`@calcite/graph` 内部保留 v1 函数；或在 v2 规则表中显式映射旧码（`reader_not_readonly` → E-readonly、`reject_from_non_inspector` → E04 等），并提供迁移期兼容层。M1 前先冻结测试策略。

### P1-35 `toCanvasModel` 只输出 active 节点到 `nodes`，但 `CanvasScene` 没有 `archivedDrawer` 字段；含 archived 的黄金图往返必产 ops

- **位置**：spec 05 §2.2 L83–L99；`v2-types.ts:915-931`（`CanvasScene { nodes, edges, gaps }`）。
- **实证**：详设说“归档节点单独输出到 `archivedDrawer`，不污染主画布”，但返回类型与契约都没有该字段；同时黄金图要求包含 archived 且 `diffCanvasToOps` 严格返回 `[]`。归档节点在 `toCanvasModel` 被丢弃，`diffCanvasToOps` 对比 `prevTopology`（含 archived）时会把它当成“被删除 → archive_node”，往返不幂等。
- **修法**：`CanvasScene` 增加 `archivedNodes: CanvasNode[]`（或独立 `toArchivedDrawer()`）；`diffCanvasToOps` 对 `lifecycle==="archived"` 节点跳过新增/删除判定；黄金图分别断言主画布与 archivedDrawer。

### P1-36 E12 子图环检测依赖可选 `loadSubgraph`；GraphEditor 不传时环静默放行

- **位置**：spec 01 §2.1 E12 L120–L124。
- **实证**：`diagnoseGraph` 的 `loadSubgraph?` 是可选回调；GraphEditor.apply 的依赖只有 `graphStore/prefabs`（master §3.2），没有 workspace catalog。若实现者不传，E12 对任何 subgraph 节点都是 no-op，嵌套环可以保存并在运行时无限递归（SubgraphNodeExecutor 的 depth<5 只能延迟到运行期）。
- **修法**：GraphEditor 构造时强制注入 `loadSubgraph`（读取 workspace catalog）；存在 subgraph 节点但 loader 缺失时，E12 直接报 error；补“A→B→A 子图环在 apply 阶段 422”的测试。

### P1-37 Copilot 的 `suggestedPrefabs` 没有“保存→校验→应用”闭环，含新预制件的提案必然 validate 失败

- **位置**：spec 04 §1.3 L35–L38；`v2-types.ts:949-960`（`CopilotProposal.suggestedPrefabs`）。
- **实证**：`GraphOp.instantiate_prefab` 只引用已存在的 prefab；`GraphEditor.validate(graphId, ops)` 看不到尚未落盘的 `suggestedPrefabs`，因此任何依赖新预制件的提案都会报 `E09 missing_prefab`，而“应用”按钮的落盘顺序未被定义。
- **修法**：定义提案应用事务：先 `prefab.save`（用户确认）→ 再 `graph.validate` → 再 `graph.apply`；或在 `GraphEditor.validate` 接受 `extraPrefabs` 作为纯预演输入（不写盘）；UI 明确分离“保存预制件”和“应用图”两个确认。

### P1-38 `MessageFlowRuntime` 的 `pause/resumeFromWait/cancel` API 在当前代码中不存在

- **位置**：spec 03 §1（核心方法）、spec 04 §2.2 L79（`stop` 调 `runtime.cancel()`）。
- **实证**：`packages/runtime/src/index.ts` 只有 `run()`、`getPlan()` 与内部 `stepNode`；没有 `pause`、`resumeFromWait`、`cancel`。daemon 的优雅退出、预算挂起恢复、Gate 应答都依赖它们。
- **修法**：M4 先补运行时控制面接口与状态机（`running | paused | waiting | cancelled`），`pause` 在当前批完成后落检查点，`cancel` abort 所有 session/子进程组，`resumeFromWait` 接受预算/门禁决策；daemon 只调这些 API。

### P1-39 运行目录与 Worktree 目录在 master §1、spec 02、spec 04 之间三处不一致

- **位置**：master §1 L129（`graphs/<graphId>/runs/`）、L138（`graphs/<graphId>/worktrees/`） vs master L755（`.calcite/worktrees/<runId>-<nodeUid>`） vs spec 02 L265（`.calcite/worktrees/...`） vs `packages/rpc/src/run-catalog.ts:43`（`<workspace>/runs`）。
- **实证**：同一个 `RunMetaFile`/`events.jsonl` 被三套路径假设读取；`WorkspaceRunCatalog` 读 `<workspace>/runs`，master 写 `.calcite/graphs/<graphId>/runs`，spec 04 的 `run.json` 又暗示 workspace 级。实现者只能猜。
- **修法**：冻结一套路径（推荐 `.calcite/graphs/<graphId>/runs/<runId>/` 与 `.calcite/graphs/<graphId>/worktrees/`，与 §1 一致），同步修改 master L755、spec 02、spec 04、`WorkspaceRunCatalog` 与 runner；在 M0 加路径契约测试。

### P1-40 E05 `reject_to_boundary` 禁止 reject 指向 source，但旧图与旧测试明确存在 reject→white(source)

- **位置**：master L528；`tests/integration/regressions.test.ts:31-57`（S1：`i → s`，`s` 是 white）。
- **实证**：旧语义允许“打回任务源重新供料”；迁移后 `s` 变成 `source`，E05 直接 error，旧图无法 apply。master §2.1 又承诺旧图无损迁移。
- **修法**：E05 只禁止 reject 指向 `sink`；允许 source（作为“重新供料/重述目标”的合法回流），或在迁移时为 source 生成一个内部 replay 节点。同步 runtime 的 source 重供逻辑。

### P1-41 `CompiledNodePlan` 缺 `syncedPrefabVersion`，`StalenessEngine` 的 `prefab_updated` 无法从 plan 计算

- **位置**：spec 02 §2.2 L168–L169（`instance.syncedPrefabVersion < prefab.version`）；`v2-types.ts:432-459`（`CompiledNodePlan` 无该字段）；master §4.2 `evaluate(plan, archive, ...)` 只拿到 plan。
- **实证**：`evaluate` 的入参只有 `ExecutionPlanV2 + archive + prefabs`，而 plan 节点只有 `prefabId`，没有实例的 `syncedPrefabVersion`；实现者只能回头再读 topology，破坏“plan O(1)”的承诺。
- **修法**：`CompiledNodePlan` 增加 `prefabVersion?: number` 与 `syncedPrefabVersion?: number`（编译期从 topology 拷入），或把 `GraphTopologyDef.nodes` 传入 `evaluate` 并在签名中写明。

### P1-42 `references` 若为文件路径，内容变化不会触发标脏（与“配置变更必标脏”的直觉冲突）

- **位置**：spec 02 §2.1 `HASHED_CONFIG_KEYS` L96–L102。
- **实证**：白名单只哈希 `references` 的字符串数组；若 `["docs/rules.md"]` 指向的文件内容被用户修改，configHash 不变、inputHash 不变，节点仍被判 fresh，继续用旧产物。
- **修法**：明确 `references` 是“内容”还是“路径”：若是路径，把每个文件的 `sha256` 纳入 `computeConfigHash`（大文件可用 mtime+size+sha256 缓存）；若是内容，迁移/编辑器必须把文件内容内联。

### P1-43 `git add -A` 遵循 `.gitignore`，导致“节点写坏/删除 ignored 文件”无法回滚，和 M3 的“模拟写烂 3 个文件”验收存在盲区

- **位置**：spec 02 §3.1 L216；master M3 L1041。
- **实证**：`.env`、`dist/`、`node_modules/`、上传缓存都不在快照树；节点删除 `.env` 后，`restoreSnapshot` 既不会恢复它（不在目标树），也不会报告。M3 的“写烂 3 个文件”如果恰好是 ignored 文件，验收会假绿。
- **修法**：明确“快照/回滚范围 = 非 ignored 文件”，在 `captureSnapshot` 返回 `excludedIgnored: string[]` 摘要并在 UI/报告展示；若要覆盖 ignored 文件，改用 P0-04 的 hash-object 方案并单独存储 ignored 清单。

### P1-44 `RunViewProjector` 的“字节级幂等”没有规定序列化规范；对象键序/浮点数/时间字段都会破坏

- **位置**：spec 03 §4.4 L310–L315。
- **实证**：同一 `(runId, asOfSeq)` 从 `run.json + events.jsonl + tools.jsonl + cost.json` 组装时，对象键插入顺序、`Set/Map` 展开、`Date.now()` 字段都会导致 `JSON.stringify` 字节不同；详设没有要求 `canonicalJson` 或字段白名单。
- **修法**：投影结果统一经 `canonicalJson`（contract 已提供）序列化；禁止在投影中读取当前时间/随机数；补“同一输入连续两次 `project()` 字节相等”的测试。

### P1-45 `branch.promote({applyWorkspaceSnap:true})` 没有定义“用哪个快照”

- **位置**：spec 05 时序 3 L136；master §4.1 `promoteBranch` L690。
- **实证**：一个分支有多个节点、多个 `workspaceSnapAfter`；详设没有说取“该分支最后一个 write 节点的 after”还是“分支末端 sink 的 after”。不同实现会恢复出不同工作区。
- **修法**：在 `promoteBranch` 中明确：按 `topoOrder` 找该分支最后一条带 `workspaceSnapAfter` 的记录作为目标；若无写节点则不动工作区；返回实际恢复的 `snapRef` 供审计。

---

## 3. P2（清晰度与一致性收紧）

| 编号 | 位置 | 问题 | 最小修法 |
|---|---|---|---|
| P2-01 | spec 01 §1.2 `diffOverrides` L63–L66 | `fieldOwner.get(k)!` 对 `PRIMITIVE_FALLBACK_DEFAULTS` 字段为 `undefined`，非空断言撒谎 | `inheritedFromPrefabId?: string`，fallback 字段填 `"<primitive-defaults>"` |
| P2-02 | spec 01 E13 L535 | 只检查 `blackboardReads`，未检查 `blackboardWrites` | 读写都校验；未知写 key 同样 E13 |
| P2-03 | spec 01 `loadAll` L15–L21 | `builtin:` 前缀只靠散文禁止；`Object.freeze` 只浅冻结 | `save()`/`loadAll()` 对 `builtin:` 显式拒绝；深冻结嵌套 defaults |
| P2-04 | spec 01 E11 L105–L118 | 只检测两条 `required` 入边；直接 conditional 入 M 的 XOR 死锁漏检；`reach` 会沿其它 splitter 的条件边过度扩张 | 明确 E11 的边类型集合；对 `conditional` 直接入 AND 汇合也检测；`reach` 只沿同一 splitter 的路由 |
| P2-05 | spec 01 `ExecutionPlan` L128–L160 vs `v2-types.ts:462` | 详设叫 `ExecutionPlan`，契约实际叫 `ExecutionPlanV2` | 详设统一改称 `ExecutionPlanV2`，并注明 v1 保留原名 |
| P2-06 | spec 02 §2.1 L112–L117 vs master §4.2 | `computeInputHash` 入参在 master 是 `Record<string,string>`，spec 02 需要 `{content,fromEntry}` | 统一为 `Record<edgeId, SlotInputPayload>` 或 `{content,fromEntry}` |
| P2-07 | spec 02 L650 / master §4.1 | `clearAll` 与 `promoteBranch` 只有签名，没有算法（清理顺序、Pin、会话、回滚） | 各补一段与 `clearNodes` 同构的 5 步算法 |
| P2-08 | spec 02 `forkBranch` Step 2/4 | 新分支目录先建、branches.json 后写；崩溃留孤儿目录 | 启动 `reconcileBranches()` 扫描未注册目录并隔离/回收 |
| P2-09 | spec 02 L232 | “1–5 万文件 80–300ms”在 Windows + Defender/索引器下过于乐观 | 改为区间+基准命令，或标注“取决于磁盘/杀软，冷缓存可能秒级” |
| P2-10 | spec 02 §3.3 | CopyFallback 未处理符号链接、mode、空目录、GC | manifest 增加 `mode/symlinkTarget`；补 `pruneBlobs()` |
| P2-11 | spec 04 §3.3 L123 | `.calcite/daemon.lock` 0600 在 NTFS 上不等于 ACL 限制 | 改用 `icacls` 仅当前用户，或 DPAPI 加密 token |
| P2-12 | spec 04 §3.2/§3.3 | `Origin: file://` 实际是 `null`；SSE 写背压/重放 buffer 无上限 | 允许 `null` 仅配合 token；`res.write` 返回 false 时暂停读盘；buffer 加上限 |
| P2-13 | spec 03 §4.4 | `RunView` 幂等依赖序列化规范；当前无 `canonicalJson` 要求 | 见 P1-44，投影输出强制 canonical |
| P2-14 | spec 01/03 全篇 | 诊断/画布用 `nodeUid`，`GraphDiagnostic` 只有 `nodeId`；`uid/id` 混用 | 契约统一 `nodeUid`，v1 字段保留别名或迁移 |
| P2-15 | spec 05 L27/L90 | `graph.save_layout` 无版本/冲突检测，两标签页会互相覆盖 | `save_layout` 带 `baseLayoutVersion`，冲突返回 409 |
| P2-16 | spec 05 时序 3 L136 | `branch.promote` 的目标快照未定义 | 见 P1-45 |
| P2-17 | spec 05 时序 5 L142–L146 | `graph.validate(failedOps)` 没有 `baseVersion`，failedOps 可能基于旧图 | `validate` 接受 `baseVersion` 并返回逐 op 的前置条件诊断 |
| P2-18 | spec 03 §3.4 | 子图嵌套深度的来源/共享工作区写冲突未定义 | `RunMetaFile.parentRun` 增加 `depth`；子图写节点继承 WorkspaceWriteLock |
| P2-19 | spec 03 §3.1 L239 | `ResourceLoader.getSystemPrompt()` 是 getter，不能“在调用时构造”；黑板内容可注入 prompt | 明确用自定义 `ResourceLoader` 或 `buildSystemPrompt` 选项；黑板章节用分隔符+“不可信数据”声明 |
| P2-20 | spec 03 §3.1 L234/L244 | `≤2000 字符` 对中文是 ~6KB；`abort()` 后立即 `dispose` 可能截断；`subscribe` 返回的 unsubscribe 未保存 | 按 UTF-8 字节截断；`await abort()` 后再 dispose；保存 unsubscribe 并在 dispose 调用 |
| P2-21 | spec 05 §2.2 `diffCanvasToOps` L92–L98 | `add_custom_node` 需要完整 `NodeConfig`，`CanvasNode` 只有 label/primitive | CanvasNode 增加 `configDraft?: NodeConfig`，或禁止画布直接创建 custom 节点 |
| P2-22 | `packages/contract/src/paths.ts` | `assertSafeId` 允许 Windows 保留字/尾随点/冒号（P0-03 的通用版） | 增加 `assertSafeFileComponent`（见 P0-03），所有落盘路径统一调用 |
| P2-23 | spec 01 E12 L120–L124 | `loadSubgraph` 可选导致环检测可被静默关闭 | 见 P1-36；至少在 loader 缺失时把 subgraph 节点标 error |
| P2-24 | master §9 M4 L1042 | “预计 160+ 用例”无分解；“旧 89 例”与 v2 新测试的边界未定义 | 列出 89 例兼容策略 + M4 新增用例矩阵（流控/回滚/审计各类下限） |

---

## 4. 验证记录（可复现）

所有实验在 `mktemp -d` 临时仓库中完成，未触碰 calcite 工作区。

```text
$ git --version
git version 2.45.1.windows.1
$ node --version
v24.15.0
$ git config --list --show-origin | grep -i 'autocrlf\|symlinks\|longpaths'
file:C:/Program Files/Git/etc/gitconfig  core.autocrlf=true
file:C:/Program Files/Git/etc/gitconfig  core.symlinks=false
# core.longpaths 无任何配置
```

| 验证 | 结果 |
|---|---|
| `git add -A -- . ':!.calcite'`（Git Bash） | 成功；`.calcite` 未入树 |
| 同上经 `cmd.exe` 传递单/双引号 | `fatal: ':!.calcite': '':!.calcite'' is outside repository`（exit 128） |
| `git diff --numstat --name-status A B` | 只输出 name-status，无增删计数 |
| `git merge-tree --write-tree` 冲突 | exit 1，输出 conflict stages |
| `git merge-tree --merge-base=nope` | exit 128，`fatal: could not parse as tree` |
| `git update-ref refs/.../n1-before-2026-12-04T10:00:00Z` | exit 128，`refusing to update ref with bad name` |
| `git commit-tree`（空 `GIT_AUTHOR_*`） | `fatal: empty ident name (for <>) not allowed` |
| 空仓库 `git write-tree` | 返回空树 `4b825dc...`；`git read-tree HEAD` exit 128 |
| `core.autocrlf=true` 混合换行 `a\r\nb\nc\r\n` 往返 | 还原为 `a\r\nb\r\nc\r\n`（字节不一致） |
| Node `fs.writeFileSync("ws:eng.prefab.json")` | 成功但 `readdirSync` 只见零字节 `ws`（NTFS ADS） |
| pytest 正则对 `1 failed, 2 passed` | 得到 `["2", undefined]`（失败数丢失） |
| Jest 正则对 `Tests: 1 failed, 1 passed, 2 total` | `null`（冒号/逗号不匹配） |
| `pnpm typecheck` | 0 错误（审计时点） |

### SDK 关键签名核对（1.7.0）

| 详设写法 | 真实 SDK | 结论 |
|---|---|---|
| `session.subscribe(listener)` | `AgentSession.subscribe(listener): () => void`（`PI/core/agent-session.d.ts:401`） | ✅ 存在 |
| `tool_execution_start/end` | 事件存在；`end` 字段 `{toolCallId,toolName,result,isError,durationMs?}`（`PA/dist/types.d.ts:483-493`） | ✅ 存在；`durationMs` 已由 SDK 提供，无需自算 |
| `turn_end` / `message_end` | 事件存在；`turn_end.message` 与 assistant 的 `message_end.message` 是同一对象（`PA/dist/agent-loop.js:123,185`） | ⚠️ 同时监听会双计 usage（P1-02） |
| `usage.input/output/cacheRead` | `AssistantMessage.usage: Usage`（`PAI/types.d.ts:299-331,408`），不在事件顶层 | ⚠️ 必须 `message.role === "assistant"` 后取 |
| `model.cost` | `BaseModel.cost: ModelCost`（`PAI/types.d.ts:674`），含 tiers；`usage.cost.total` 已算好 | ⚠️ 手算会漏阶梯价/实收价（P1-03） |
| `session.abort()` | `abort(): Promise<void>`（`PI/core/agent-session.d.ts:681`） | ✅ 存在（需 await） |
| `SessionManager.inMemory` | `static inMemory(cwd?, options?, entries?)`（`PI/core/session-manager.d.ts:393`） | ✅ 存在 |
| `SessionManager.continueRecent(cwd, sessionDir)` | 自定义 sessionDir 时按 cwd 过滤（`PI/core/session-manager.js:1379-1386,446-448`） | ⚠️ Worktree cwd 变化会丢会话（P1-08） |
| `SessionManager.forkFrom` | `forkFrom(sourcePath,targetCwd,sessionDir?,options?)`（`PI/core/session-manager.d.ts:401`） | ✅ 应替代手工 `fs.cp` |
| `getSessionStats()` | 返回聚合 tokens/cost（`PI/core/agent-session.d.ts:927-943`） | ✅ 建议用于 CostMetrics |
| `createAgentSession` 默认工具 | `tools` 省略时默认 `read/bash/edit/write`（`PI/core/sdk.d.ts:34-45`, `sdk.js:148-160`） | ⚠️ Copilot 必须显式白名单（P0-06） |
| `ResourceLoader.getSystemPrompt()` | `string \| undefined` 的 getter（`PI/core/resource-loader.d.ts:54`） | ⚠️ 需自定义 loader，不能“调用时构造” |

---

## 5. 与并行 M0 契约基座（审计时点）的交叉核对

审计时点 `packages/contract/src/` 已出现 `v2-types.ts`（981 行）、`migrate.ts`（266 行）、`errors.ts`、`canonical.ts`，`tests/unit/contract-v2.test.ts` 已存在，`pnpm typecheck` 通过。核对结论：

- **已对齐**：`NodePrimitive`/`EdgeKind`/`NodeConfig`/`GraphTopologyDef`/`GraphOp`/`SlotEntryRecord`/`WorkspaceVcsPort`/`CopilotProposal` 基本逐字对应 master §2–§8；v1 符号保留、v2 以 `*V2` 命名，避免破坏 89 例。
- **仍缺**：`NodeHooksV2`/`NodeRequestV2`/`NodeResultV2`/`ExecutorFactory`（P1-27）；`CompiledNodePlan.syncedPrefabVersion`（P1-41）；`SlotEntryRecord.deliveredByEdge`（P0-02）；`ExecutionBranch.anchorSnap`（P1-33）；`ClearOptions.forceThroughPinned`（P1-07）；`EdgeDefV2.archivedBy`（P1-23）；`CanvasScene.archivedNodes`（P1-35）。
- **迁移器需回改**：`builtin:agent` 不存在（P1-26）；`tools: []` 语义（P1-26）；optional 数据边 → `conditional "*"`（P0-08）；inspector `toolName`（P1-26）；white/black 额外挂 prefab 与 master §2.1 表不一致（P2）。
- **建议**：M1 开工前先把 P0-08、P1-26、P1-34 的命名/边类型/工具名冻结，再写 `@calcite/graph` v2 与 `@calcite/prefab`；否则三套类型会继续漂移。

---

## 6. 修复顺序建议（最小代价）

1. **M0 收口前**：P0-03（文件名编码）、P0-08 + P1-24 + P1-26（迁移/契约命名）、P1-34（诊断函数命名）。
2. **M1 前**：P1-23（archivedBy）、P1-41（编译字段）、P1-27（执行器契约）。
3. **M2 前**：P0-01、P0-02、P0-05、P0-07、P1-01、P1-07、P1-08、P1-09、P1-10、P1-31、P1-33。
4. **M3 前**：P0-04、P1-11~P1-19、P1-43（VCS Windows 全链路）。
5. **M4 前**：P1-02~P1-06、P1-20~P1-22、P1-38、P1-44。
6. **M5 前**：P0-06、P1-28~P1-30、P1-37、P1-39、P1-45。
7. **M6 前**：P1-35、P2-15~P2-17、P2-21。

---

## 7. P0/P1 销项核对表（2026-12-04 复验）

> 复验方式：逐条比对 `packages/*/src` 与 `tests/unit/*`。状态定义：
> **已落实** = 代码与测试均已落地；**部分落实** = 主路径已落地但存在边界未收口（表中注明）；**未落实** = 未见实现。
> 本表为当前唯一销项真相；正文第 1–2 节的旧描述若与本表冲突，以本表与代码为准。

### 7.1 P0（8/8 已落实）

| 编号 | 状态 | 落地证据 |
|---|---|---|
| P0-01 | ✅ 已落实 | `packages/runtime/src/runtime-v2.ts`：`propagateDeadBranch()`、`finalizeUndemanded()`、`markPruned()`；终态含 `complete/skipped/pruned`，完成判定不再只看 `complete` |
| P0-02 | ✅ 已落实 | 契约 `SlotEntryRecord.deliveredByEdge`；`runtime-v2.ts` Step 8 写入 `delivery.byEdge`；`archive/staleness.ts` `expectedEdgeHash()` 优先取 `deliveredByEdge[edgeId].hash`，Pin 用 `pinDeliveryContent()`，bypass 用聚合载荷 |
| P0-03 | ✅ 已落实 | `contract/paths.ts::assertSafeFileComponent`；`prefab/registry.ts::encodePrefabFileComponent`（`ws__<name>`）；`GraphPackageStore.graphDir` 复用同一校验 |
| P0-04 | ✅ 已落实（方案 A 真字节级） | `vcs/git-shadow.ts`：`git hash-object -w --no-filters --stdin-paths` 建树、`git cat-file --batch` 还原原始 blob、符号链接单独处理；`git-exec.ts` 强制 `core.autocrlf=false` / `core.safecrlf=false` / `core.longpaths=true` |
| P0-05 | ✅ 已落实（方案 B） | `runtime-v2.ts`：`pinSuspended` + `pin_suspended_by_reject` 事件，REJECT 回流本轮临时挂起 Pin；未静默回放 |
| P0-06 | ✅ 已落实 | `copilot/tools.ts::COPILOT_TOOL_NAMES` + `assertCopilotToolAllowlist`；`copilot/service.ts::PiSessionRunner` 显式 `tools` 白名单 + `customTools` 并硬断言 `getActiveToolNames()` |
| P0-07 | ✅ 已落实 | 契约 `ExecutionPlanV2.rejectResetSubgraph`；`graph/reject-reset.ts::computeRejectResetSubgraph`；`runtime-v2.ts` 回流前重置中间节点；`diagnose-v2.ts` W07 仅告警不阻断 |
| P0-08 | ✅ 已落实 | 契约 `EdgeKind` 新增 `"optional"`；`contract/migrate.ts` 旧 optional 数据边迁为 `kind:"optional"`；诊断/运行时/编译同步支持 |

### 7.2 关键 P1

| 编号 | 状态 | 落地证据 / 未收口边界 |
|---|---|---|
| P1-01 | ✅ 已落实 | `runtime-v2.ts` 使用 `rejectCount >= maxLoopCount` |
| P1-02 | ✅ 已落实 | `node-agent/pi-executor-v2.ts` 只监听 `message_end` 且 `message.role === "assistant"`，不监听 `turn_end` |
| P1-03 | ✅ 已落实 | 同文件直取 `usage.cost?.total`，并用 `session.getSessionStats()` 旁路核对 |
| P1-04 | ✅ 已落实 | `runtime-v2.ts` `const routes = contract.routes ?? []`，空数组一律 `judge_invalid_route` |
| P1-05 | ✅ 已落实 | `runtime-v2.ts::upstreamVerifiedContent()`（required 入边按 edgeId 排序 join） |
| P1-06 | ✅ 已落实 | `plan_json` → `JSON.stringify(result.plan)`，`spec_json` → `JSON.stringify(result.spec)`，并写入 `deliveredByEdge` |
| P1-07 | ✅ 已落实 | `archive/slot-store.ts` BFS 遇 Pin 停止穿透 + `forceThroughPinned` + `pinBlockedBoundaryUids`；`staleness.ts::replay_from_node` 同语义 |
| P1-08 | ⚠️ 部分落实 | `node-agent/pi-executor-v2.ts`：sessionDir 锚定主工作区、`forkSession()` 封装 `SessionManager.forkFrom`；但 `archive/slot-store.ts::forkBranch` 仍是原子原子拷贝，未改 session header 的 cwd |
| P1-09 | ✅ 已落实 | `archive/slot-store.ts`：分配前扫描 `max(existing)+1`、目标存在抛 `ArchiveCorruptError`、`reconcileSlotMeta()` |
| P1-10 | ✅ 已落实 | `writeBlackboard` per-(graphId,branchId) 异步锁 + 临界区重读 + `canonicalDeepEqual` 同值不 bump |
| P1-11 | ✅ 已落实 | `vcs/git-shadow.ts::createCommit` 有 HEAD 时 `-p HEAD`；`git-exec.ts::IDENTITY_ENV` 固定 author/committer |
| P1-12 | ✅ 已落实 | `vcs/git-exec.ts::assertSafeRefComponent` + `assertSafeSnapRef`；ref 用 `Date.now()` 且唯一化 |
| P1-13 | ✅ 已落实 | `runGit` 一律 `spawn("git", args, { shell: false })`；排除用 `:(exclude).calcite` |
| P1-14 | ✅ 已落实 | `SHADOW_GIT_CONFIG` 含 `core.longpaths=true`；worktree 目录用短 id |
| P1-15 | ✅ 已落实 | `restoreSnapshot` 用 `ls-files --cached --others --exclude-standard` + 目标树集合差，ignored 不在删除范围 |
| P1-16 | ✅ 已落实 | `diffSnapshots` 分别调用 `--name-status -z` 与 `--numstat -z` 后按路径合并 |
| P1-17 | ✅ 已落实 | `vcs/worktree.ts`：`merge-tree` exit 0 成功 / 1 冲突 / 其它 fail-loud `VcsError` |
| P1-18 | ✅ 已落实 | `vcs/worktree.ts::linkIgnored` 把主工作区 ignored 依赖挂入 worktree |
| P1-19 | ✅ 已落实 | `runtime-v2.ts` Step 6：先 `executor.dispose()` → after 快照 → merge/release |
| P1-20 | ✅ 已落实 | `node-agent/script-executor.ts` 分框架专用解析器（pytest/jest/vitest/go/cargo） |
| P1-21 | ✅ 已落实 | `script-executor.ts::buildScriptEnv` 注入 Windows/POSIX 最小基础变量，`envAllowList` 只追加 |
| P1-22 | ✅ 已落实 | `supervision/store.ts::saveGate/listGates`；`diagnose-v2.ts` E04 允许 `gate` 作为 reject 源 |
| P1-23 | ✅ 已落实 | 契约 `EdgeDefV2.archivedByNode`；`editor.ts` archive/restore 精确复原；E02 只检查 enabled 边 |
| P1-24 | ⚠️ 部分落实 | `GraphPackageStore.reconcileIndex` 以版本文件补齐索引/校正 graph.json；但幂等键仍在版本提交后追加、跨进程文件锁未加 |
| P1-25 | ⚠️ 部分落实 | `group_to_subgraph` 外部边统一映射为 required 端口边；未显式拒绝 reject/error 跨边界，新图两阶段原子写未做 |
| P1-26 | ⚠️ 部分落实 | `builtin:agent` 已补、optional 边已改；但 `tools: []` 仍写入 overrides、inspector `toolName` 仍为 `judge_decision` |
| P1-27 | ✅ 已落实 | 契约 `NodeHooksV2/NodeRequestV2/NodeResultV2/ExecutorFactoryV2/ExecutorCreateContextV2` |
| P1-28 | ⚠️ 部分落实 | `store/event-log.ts::toleratePartialTail` + `apps/daemon/event-hub.ts` 4 步零丢包；但 runtime 事件 seq 单一权威/落盘接线尚未收口（`runtime-v2` 仍为实例内 `++seq`，daemon 未接 `onEvent` 持久化） |
| P1-29 | ✅ 已落实（等价方案） | `rpc/protocol-v2.ts`：JSON-RPC 整数 `code`（-32601/-32602/-32000+n）+ `data.domainCode`；参数校验用零依赖 `RpcV2ParamSchema`，未引 typebox |
| P1-30 | ⚠️ 部分落实 | `apps/daemon/write-lock.ts::WorkspaceWriteLock` 已实现；尚未接入 `captureSnapshot/restoreSnapshot/clearNodes(rollback)` 路径 |
| P1-31 | ✅ 已落实 | `archive/staleness.ts`：`isStaleLike`（bypassed 继承）、缺失黑板 key 视为 0、`prefab_updated` 比对 `syncedPrefabVersion` |
| P1-32 | ❌ 未落实 | 契约 `RunViewAcceptance` 仍扁平；`RunView` 无 `toolTraces`（投影内部有局部 traces，未进契约） |
| P1-33 | ✅ 已落实 | `archive/slot-store.ts::forkBranch` 写 `anchorSnapRef` + `blackboardSnapshot` 到 branches.json |
| P1-34 | ✅ 已落实 | `graph/index.ts` 同时导出 v1 `diagnoseGraph` 与 `diagnoseGraphV2` |
| P1-35 | ✅ 已落实 | 契约 `CanvasScene.archivedDrawer`；`graph/canvas-mapping.ts` 归档节点入抽屉，`diffCanvasToOps` 跳过归档增删 |
| P1-36 | ✅ 已落实 | `graph/editor.ts::subgraphLoader` 默认接线 `store.tryLoad`，E12 在提交阶段真实生效 |
| P1-37 | ✅ 已落实 | `copilot/tools.ts::validate_ops` 用 `withSuggestedPrefabs` 内存覆盖视图（复制内部 Map、`save` 抛错、零写盘） |
| P1-38 | ✅ 已落实 | `runtime-v2.ts`：`pause(reason)` / `resumeFromWait(decision)` / `cancel(reason)` |
| P1-39 | ⚠️ 部分落实 | worktree 目录 `.calcite/worktrees/<短id>`；但 `rpc/run-catalog.ts` 仍 `<workspace>/runs`，与 master §1 的 `.calcite/graphs/<graphId>/runs/` 未统一 |
| P1-40 | ⚠️ 部分落实 | `diagnose-v2.ts` E05 允许**被动** source（`source.active=false`）回流，主动 source 仍拒绝 |
| P1-41 | ✅ 已落实 | 契约 `CompiledNodePlan.syncedPrefabVersion`；`compile-v2.ts` 编译期拷贝 |
| P1-42 | ❌ 未落实 | `archive/staleness.ts` 仍只哈希 `references` 字符串数组，未纳入文件 sha256/mtime |
| P1-43 | ⚠️ 部分落实 | `restoreSnapshot` 显式排除 ignored（代码注释写明边界）；`captureSnapshot` 未返回 `excludedIgnored` 摘要，端口签名未改 |
| P1-44 | ✅ 已落实 | `audit/run-view.ts` 投影统一经 `canonicalJson` 序列化 |
| P1-45 | ✅ 已落实 | `archive/slot-store.ts::promoteBranch` 取最新时间戳且含 `workspaceSnapAfter` 的记录，返回 `{ appliedSnapRef }` |

### 7.3 仍未收口项（下一阶段入口）

1. **P1-08 收口**：`forkBranch` 改用 `SessionManager.forkFrom` 或至少改写 session header cwd；`atEntry < latestEntry` 时同步裁剪/重开会话。
2. **P1-24 收口**：幂等记录与版本提交同事务（或先追加幂等后写版本），并增加跨进程文件锁。
3. **P1-25 收口**：`group_to_subgraph` 拒绝 reject/error 跨边界；新图临时目录 + rename 两阶段。
4. **P1-26 收口**：`tools: []` 不写 overrides（仅在 length>0 时写）；inspector `toolName` 迁移 `inspector_verdict` 或提供别名。
5. **P1-28 收口**：runtime 事件 seq 单一权威（建议由 `RunStore/EventLog` 分配），daemon `onEvent` 持久化接线。
6. **P1-30 收口**：`WorkspaceWriteLock` 接入快照/回滚/清理/worktree 执行路径。
7. **P1-32 / P1-42**：`RunViewAcceptance.byNode` + `RunView.toolTraces`；`references` 文件内容纳入 `computeConfigHash`。
8. **P1-39 / P1-40 / P1-43**：统一 run/worktree 路径；E05 放行被动/主动 source 的最终口径；`excludedIgnored` 摘要。
