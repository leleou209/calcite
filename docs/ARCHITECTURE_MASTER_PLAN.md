# 方解石（calcite）v2 方法级产品与架构策划案

> **文档性质**：单一真相总策划案（产品领域模型 + 方法契约总览 + 施工路线图）  
> **生效日期**：2026-12-03  
> **替代与收编**：收编并升维 [12-1日讨论计划.md](./12-1日讨论计划.md)（B1/B2/B3/B4）与 [GRAPH_ARCHITECTURE.md](./GRAPH_ARCHITECTURE.md)；取代根目录旧仓重构计划。  
> **底层基座**：TypeScript Monorepo + [pi](https://pi.dev) Agent 内核（单 Agent 思考与动手全权交由 `pi`，方解石专注「多 Agent 固定流程图的编排、留档、回滚、预制件与双核工作台」）。

### 配套方法内部级详设文档（Architecture Spec Suite）

本总纲定义全局模型、方法签名与里程碑；**每个方法的内部算法、状态机、磁盘事务协议、Git 底层命令序列、并发锁与异常边界**均在以下 5 份子系统详设中逐一展开：

| 详设文档 | 对应总纲章节 | 展开的核心内部架构 |
|---|---|---|
| [specs/01-prefab-and-graph-engine.md](./specs/01-prefab-and-graph-engine.md) | §3 | `PrefabRegistry` 继承链环检/字段合并/Apply 影响面、`diagnoseGraph` 13 条规则（含 XOR 死锁检测）、`exclusiveBranchNodes` 编译、`GraphEditor` 6 步原子事务与崩溃自愈 |
| [specs/02-archive-staleness-and-vcs.md](./specs/02-archive-staleness-and-vcs.md) | §4 | `SlotArchiveStore` 写盘一致性与 `clearNodes`/`forkBranch` 算法、`StalenessEngine` 规范化双哈希单趟传播状态机、`GitShadowVcs` 临时索引零污染快照/回滚命令序列、并行 `WorktreeManager` 无工作区冲突预演合并 |
| [specs/03-runtime-executors-and-audit.md](./specs/03-runtime-executors-and-audit.md) | §5 | `MessageFlowRuntime` v2 惰性求值 + `propagateDeadBranch` + 9 步单节点执行管道 + `seedDebugBranchFromRun`、四类执行器内部实现、`@calcite/audit` 脱敏/四目 `attested`/逐字 `acceptance` 算法 |
| [specs/04-copilot-rpc-and-daemon.md](./specs/04-copilot-rpc-and-daemon.md) | §6–§7 | `GraphCopilotService` 上下文压缩与 2 轮自修复闭环、`@calcite/rpc` 5 层分发中间件与错误映射、`DaemonEventHub` SSE `afterSeq` 零丢包零重复无缝续传算法 |
| [specs/05-workbench-ui-and-canvas-mapping.md](./specs/05-workbench-ui-and-canvas-mapping.md) | §8 | 前端三层状态隔离（`ServerTruth` / `Layout` / `Interaction`）、B4 双向无损画布映射算法、5 条核心端到端交互时序与 409 冲突路径 |
| [waves/wave-29-spec.md](./waves/wave-29-spec.md) | 基层升维 | 统一自适应事件循环（按活跃 `sustained` 句柄自动驻留或收敛，无需手动切换图模式）、`EdgeKind: "return"` 确定性回环、持久黑板与 3 组 0-Agent 应用节点（`work_terminal` / `work_browser` / `flow_loop`） |

---

## 0. 产品定位、核心铁律与现有包升维映射

### 0.1 一句话定位
**一款以「固定流程图」为一等公民的双核多 Agent 工程工作台**：用工业级节点图软件的精度（预制件/变体、节点位置层级留档、标脏传播、工作区快照回滚、分叉 A/B 对比、惰性求值），管理由 `pi` 驱动的重型多 Agent 产线。

### 0.2 八条架构铁律（施工红线，不可妥协）
1. **单 Agent 归 `pi`，多 Agent 归 `calcite`**：不重复造 `llm_worker` / 上下文压缩 / 基础文件工具。
2. **轻拓扑与重留档物理分离**：图逻辑定义与预制件覆盖保持纯文本、可进 Git Diff；运行留档、Git 快照、会话与产物独立存放，可按节点定向清空或全量重建。
3. **节点个体有永久身份，禁默认硬删**：预制件实例化后获得永久 `uid` 与位置留档；常态撤下只做 `bypass / mute / archive`，不破坏历史血缘；仅显式二次确认才物理销毁。
4. **局部重做必须同步处理磁盘副作用**：写文件的 `pi` 节点执行前强制留存工作区私有 Git 快照；局部重做时提供真实文件系统回滚，并行写分支自动进隔离 Git Worktree。
5. **只增不覆、可分叉对比**：默认不破坏旧留档；支持手改交接物后 `Pin` 冻结，支持从任意节点槽位分叉（Fork）跑出支线并与原版 A/B 对比。
6. **最小底层原语 + 丰富预制件库 + 基层承重**：内核只维护 `6 + 1` 种基础原语与 `6` 种核心线关系（`required / optional / conditional / reject / error / return`）；业务角色与 0-Agent 应用载体（工作终端、工作浏览器、循环控制）全部通过一等 `NodeClassId` + 预制件表达，本地静态托管、端口探测、退避冷却等基础设施下沉基层，不靠堆砌胶水节点污染画布。
7. **图级共享黑板替代满屏参考线 + 统一自适应运行**：全局规范与共享状态挂在图级黑板（Blackboard），节点按需订阅，杜绝 ComfyUI 式「意大利面连线地狱」；方解石统一只有一种图，运行时按活跃 `sustained` 常驻节点自动在“跑完即收”与“常驻响应信号”间无缝衔接（详设见 [waves/wave-29-spec.md](./waves/wave-29-spec.md)）。
8. **事实与模型声明分离**：`evidence_refs`、`assurance`、`cost`、`workspaceSnapRef` 全部由内核采样写入，模型不可伪造。

### 0.3 对现有 `calcite/` 包的盘点与升维映射

| 包路径 | 当前状态 | v2 动作 | 职责定位 |
|---|---|---|---|
| `packages/contract` | 已有（383 行，7 `NodeKind` + 2 `EdgeAnnotation`） | **升维重构** | 全量 v2 领域契约、端口接口、错误码、旧图迁移契约（零运行时依赖） |
| `packages/prefab` | **新建** | **新增核心包** | Unity 式预制件库、Variant 继承链解析、Override Diff / Apply / Revert、内置预制件 |
| `packages/graph` | 已有（诊断 + 编译） | **升维升级** | 整合 B1 语义诊断（AND/XOR 死锁、Bypass、Prefab、Subgraph）+ B2 原子 `GraphEditor` + 惰性依赖编译 |
| `packages/archive` | **新建** | **新增核心包** | 节点槽位层级留档 `SlotArchiveStore`、哈希标脏传播 `StalenessEngine`、Pin、Fork/Diff 分叉管理 |
| `packages/vcs` | **新建** | **新增核心包** | 工作区副作用控制：`GitShadowVcs`（私有 Ref 快照/回滚/Diff）+ 并行 `WorktreeManager` + 非 Git 降级 |
| `packages/store` | 已有（`GraphStore` / `RunStore` / `EventLog`） | **保留并升级** | 多图包索引 `WorkspaceCatalog`、图版本原子写、事件流增量游标、`tools.jsonl`、`run.json` |
| `packages/runtime` | 已有（DAG/Barrier/REJECT/并发/fanout/spawn） | **升维升级** | 缓存命中跳过、Pin 注入、Bypass/Mute、惰性求值、AND/XOR Join、Retry/Error Port、Budget 熔断、局部重做 |
| `packages/node-agent` | 已有（`PiNodeExecutor`） | **扩展多执行器** | `PiNodeExecutor` v2（留痕/脱敏/账单/黑板注入）+ `ScriptNodeExecutor` + `GateNodeExecutor` + `SubgraphNodeExecutor` |
| `packages/tools` | 已有（verdict/plan/spec/spawn/ask_human） | **扩充工具集** | 升级 `judge_decision`（支持 PASS/REJECT/ROUTE + `conditions[]`）、`blackboard_read/write`、Copilot 建图工具 |
| `packages/artifacts` | 已有（原子写+版本化） | **保留并接入槽位** | 产物与 `nodeUid + entry + branchId` 绑定，支持版本查询与统一 Diff |
| `packages/supervision` | 已有（plan/preflight/intervention） | **保留并接 Gate** | 接入 `GateNodeExecutor` 人工闸门与预算熔断审批 |
| `packages/audit` | **新建**（收编 B3） | **新增核心包** | `RedactionEngine`、`AssuranceEvaluator`（四目+具名命令）、`AcceptanceVerifier`、`RunViewProjector` |
| `packages/copilot` | **新建** | **新增核心包** | 基于 `pi` 的 AI 建图/修图副驾驶，只产出可预览的 `GraphOp[]` 提案 |
| `packages/rpc` | 已有（20+ 最小方法） | **升维扩展** | 全域方法注册表（10 大域）+ 统一错误模型（409/422/404/402） |
| `apps/daemon` | **新建** | **新增应用** | 本地守护进程：HTTP JSON-RPC + SSE 实时事件流 + 文件 Diff 服务 |
| `apps/runner` | 已有（CLI） | **保留并升级** | 兼容 headless CLI 跑图、局部重做、导出报告 |
| `apps/workbench` | **新建**（基于 `design/` 宪法） | **新增前端** | 双核并重工作台：图谱工坊 + 运行任务台（React + TypeScript，接 `apps/daemon`） |

```mermaid
flowchart TB
  subgraph UI["应用层 (apps)"]
    WB["apps/workbench\n双核工作台: 图谱工坊 + 运行任务台"]
    CLI["apps/runner\nHeadless CLI"]
    DM["apps/daemon\nHTTP JSON-RPC + SSE"]
    WB --> DM
  end

  subgraph CORE["核心编排与状态层 (packages)"]
    RPC["@calcite/rpc"]
    COP["@calcite/copilot\nAI 建图/修图副驾驶"]
    PREF["@calcite/prefab\n预制件 / Variant / Override"]
    GR["@calcite/graph\n诊断 / 编译 / 原子编辑"]
    ARC["@calcite/archive\n槽位留档 / 标脏 / Pin / Fork"]
    RT["@calcite/runtime\n局部重做 / 惰性求值 / 熔断 / Error"]
    AUD["@calcite/audit\n留痕 / 脱敏 / Assurance / RunView"]
    SUP["@calcite/supervision\n计划 / 预检 / 闸门 / 干预"]
  end

  subgraph EXEC["执行与基础设施层 (packages)"]
    NA["@calcite/node-agent\nPi / Script / Gate / Subgraph"]
    VCS["@calcite/vcs\nGit Shadow Ref / Worktree"]
    ST["@calcite/store + @calcite/artifacts"]
    CT["@calcite/contract\n零依赖纯契约"]
  end

  DM --> RPC
  CLI --> RT
  RPC --> PREF & GR & ARC & RT & AUD & SUP & COP
  COP --> PREF & GR
  RT --> GR & ARC & VCS & NA & AUD & SUP & ST
  NA --> CT
  PREF & GR & ARC & VCS & AUD & ST --> CT
```

---

## 1. 磁盘目录与存储分层规范（多图包 + 轻重物理分离）

一个用户项目目录（`<workspace>`）下的 `.calcite/` 严格分为 **可进 Git 的轻拓扑层** 与 **本地重留档层**。

```text
<workspace>/
└── .calcite/
    ├── .gitignore                      # 默认忽略 archive/ runs/ worktrees/ sessions/ cache/
    ├── workspace.json                  # 工作区元数据 + 图包注册表 + 默认图包
    ├── prefabs/                        # [轻] 工作区自定义预制件与变体（可进 Git）
    │   ├── eng-backend.prefab.json
    │   └── judge-strict-test.prefab.json
    └── graphs/
        └── <graphId>/                  # 一套独立的图包（多图包并存，按质量/场景切换）
            ├── graph.json              # [轻] 拓扑 + 节点实例(uid/prefabId/overrides/mode) + 边 + 黑板声明
            ├── layout.json             # [轻] 纯 UI 坐标/分组框/折线点（不污染执行逻辑与哈希）
            ├── versions/               # [轻] 不可变图版本历史 + 幂等键索引
            │   ├── index.json
            │   ├── idempotency.jsonl
            │   └── <v>.json
            ├── archive/                # [重] 层级留档核心区（可定向/全量清理）
            │   ├── branches.json       # 分叉树（main / branch-xxx）与当前活跃分支
            │   └── branches/
            │       └── <branchId>/
            │           ├── blackboard.json          # 黑板各槽位当前值与版本号
            │           └── slots/
            │               └── <nodeUid>/
            │                   ├── meta.json        # 槽位索引、Pin 覆盖、最新生效 entry
            │                   ├── entries/
            │                   │   ├── 0001.json    # 第 1 轮完整输入/输出/哈希/成本/快照指针
            │                   │   └── 0002.json    # 第 2 轮（如 REJECT 回流或局部重做）
            │                   └── session/         # 该节点在此分支下的 pi 会话持久化目录
            ├── runs/                   # [重] 每次运行的执行轨迹
            │   └── <runId>/
            │       ├── run.json        # 运行身份（graphId/graphVersion/branchId/goal/status/budget）
            │       ├── graph.snap.json # 运行启动定格快照
            │       ├── events.jsonl    # 只追加有序事件流
            │       ├── tools.jsonl     # 工具留痕（脱敏 + 摘要截断 + 全文开关）
            │       ├── messages.jsonl  # 交接历史（零截断，含 conditions）
            │       ├── cost.json       # 分节点 Token/费用/耗时账单
            │       └── state.json      # 原子检查点（含等待态/局部执行范围）
            └── worktrees/              # [重] 并行写代码节点的临时隔离 Git Worktree（跑完按策略清理）
                └── <runId>-<nodeUid>/
```

**分层红线**：
- 改 `layout.json`（拖节点位置）**绝不**触发 `configHash` 变更、不触发下游标脏、不产生无意义的逻辑版本冲突。
- 导出/分享一套“高质量工程产线”只需打包 `prefabs/ + graph.json + layout.json`，体积几十 KB，天然支持 Git Diff 与 PR 评审。
- 清理 `archive/` 或单个 `slots/<nodeUid>/` 绝不破坏 `graph.json` 拓扑与节点 `uid`。

---

## 2. 领域契约层（`@calcite/contract` v2）—— 完整类型设计

### 2.1 基础原语与旧图无损迁移映射

```ts
/** 6 + 1 底层内核原语（不可随意膨胀；业务角色全部走 Prefab） */
export type NodePrimitive =
  | "source"    // 纯边界：外部输入源（目标、参数、文件清单）
  | "worker"    // pi Agent 工位：读写/只读/规划/研究/写文档均由工具集+输出契约表达
  | "judge"     // pi Agent 裁判：强制产出结构化判定（PASS / REJECT / ROUTE + conditions[]）
  | "script"    // 确定性脚本：不调 LLM，执行受控命令，以退出码+测试框架解析驱动下游
  | "gate"      // 人工闸门：暂停挂起，等人审批、修改内容、或手动选择下一分支
  | "sink"      // 纯边界：原子写入工作区产物并版本化
  | "subgraph"; // 封装复用：引用另一张图包作为黑盒节点

/** 旧 7 种 NodeKind 的无损自动迁移规则（供 loadLegacyGraph 使用） */
export type LegacyNodeKind = "white" | "black" | "engineer" | "inspector" | "planner" | "reader" | "agent";
// 映射表：
// white     -> primitive: "source"
// black     -> primitive: "sink"
// engineer  -> primitive: "worker",  prefabId: "builtin:engineer"
// planner   -> primitive: "worker",  prefabId: "builtin:planner"
// reader    -> primitive: "worker",  prefabId: "builtin:reader"
// agent     -> primitive: "worker",  prefabId: "builtin:agent"
// inspector -> primitive: "judge",   prefabId: "builtin:inspector"
```

### 2.2 Unity 式预制件（Prefab / Variant）与有编号节点个体（Instance）

```ts
export type NodeLifecycle = "active" | "archived";
export type NodeExecMode = "active" | "bypass" | "mute";
export type JoinPolicy = "AND" | "XOR" | "ANY";
export type ToolCapabilityMode = "readonly" | "readwrite" | "custom" | "none";

export interface RetryPolicy {
  maxAttempts: number;         // 默认 1（不重试）；建议 worker 设 2
  backoffMs: number;           // 初始退避毫秒
  retryOn: Array<"rate_limit" | "timeout" | "tool_error" | "schema_error">;
}

export interface OutputContract {
  mode: "text" | "plan_json" | "spec_json" | "verdict" | "route" | "custom_schema";
  toolName?: string;           // 结构化提交工具名（如 submit_plan / judge_decision）
  jsonSchema?: Record<string, unknown>;
  /** 仅 judge 可用：逐字冻结的验收标准清单 */
  acceptance?: string[];
  /** 仅 judge/script 的路由分支名白名单 */
  routes?: string[];
}

export interface NodeConfig {
  label: string;
  persona: string;
  model?: string;
  provider?: string;
  thinkingLevel?: "off" | "low" | "medium" | "high";
  maxTokens?: number;
  toolMode: ToolCapabilityMode;
  tools: string[];             // 工具白名单；toolMode="readonly" 时内核强制剥离写工具
  references: string[];
  outputContract: OutputContract;
  joinPolicy: JoinPolicy;      // 默认 "AND"；条件合流节点用 "XOR"
  retry: RetryPolicy;
  /** 挂载的黑板槽位（避免画满屏参考线） */
  blackboardReads: string[];
  blackboardWrites: string[];
  /** 写文件节点是否允许并行时开启独立 Git Worktree */
  workspaceIsolation: "shared" | "worktree";
  /** 节点执行前是否自动拍 Git 私有快照（默认：readwrite=true, readonly=false） */
  snapshotBeforeRun: boolean;
  /** 可选配置块（按 primitive 生效） */
  source?: { active?: boolean; defaultContent?: string; supply?: "infinite" | "limited"; quota?: number };
  sink?: { outputPath?: string; format?: "raw" | "markdown" | "json" };
  script?: { command: string; cwd?: string; timeoutMs?: number; envAllowList?: string[]; testFramework?: TestFrameworkName };
  gate?: { promptTemplate?: string; allowEditPayload?: boolean; options?: string[] };
  subgraph?: { targetGraphId: string; targetVersion?: number; inputMap: Record<string, string>; outputMap: Record<string, string> };
  fanout?: { workerPrefabId: string; workerOverrides?: Partial<NodeConfig>; parallel?: boolean; join?: "newline" | "json" };
  session?: { persistent?: boolean };
}

/** 预制件资产（类比 Unity Prefab / Prefab Variant） */
export interface NodePrefabDef {
  id: string;                  // 例："builtin:engineer" 或 "ws:eng-rust-strict"
  name: string;
  description: string;
  category: "boundary" | "agent" | "judge" | "control" | "custom";
  icon: string;                // 语义几何图标标识
  primitive: NodePrimitive;
  /** 变体继承：若非空，则先继承父预制件再叠加 defaults（Unity Prefab Variant） */
  extendsPrefabId?: string;
  version: number;
  defaults: Partial<NodeConfig>;
  builtin?: boolean;
}

/** 图内节点个体（类比 Unity Scene 中的 Prefab Instance） */
export interface NodeInstanceDef {
  /** 永久不可变编号（如 "n_001_planner"）；改名不改 uid，档案永久绑定此 uid */
  uid: string;
  /** 来源预制件 ID；支持解绑（undefined = 独立定制节点） */
  prefabId?: string;
  /** 创建/上次同步时的预制件版本号（用于感知预制件升级） */
  syncedPrefabVersion?: number;
  primitive: NodePrimitive;
  /** 仅存相对预制件改过的增量字段（Unity Override Delta） */
  overrides: Partial<NodeConfig>;
  /** 生命周期：普通删除只切为 archived，不毁历史档案 */
  lifecycle: NodeLifecycle;
  /** 运行三态：active 正常 / bypass 透传跳过 / mute 截断支路 */
  execMode: NodeExecMode;
  archivedAt?: number;
  archivedReason?: string;
}
```

### 2.3 线关系、共享黑板与图包拓扑

```ts
/** 5 种核心线关系（P0-08 新增 optional） */
export type EdgeKind =
  | "required"     // 必达数据/控制流（参与 AND Barrier）
  | "conditional"  // 条件分支流（命中 route 才传递，支持 XOR 汇聚与惰性求值）
  | "optional"     // 可选数据流：不参与 Barrier，上游完成即自动投递（旧图 optional 边的正式语义）
  | "reject"       // 打回回流线（仅 judge/script/gate 触发，不参与 Barrier，记入循环留档）
  | "error";       // 异常兜底线（重试耗尽后路由至降级/排障/人工闸门，不炸毁整跑）

export interface EdgeDef {
  id: string;
  from: string;                // source nodeUid
  to: string;                  // target nodeUid
  kind: EdgeKind;
  /** conditional 边必填：匹配 judge/script 返回的 route 名称，或 "*" 默认分支 */
  conditionRoute?: string;
  /** 可选标签（展示在连线中点） */
  label?: string;
  enabled: boolean;
  /** P1-23：因 archive_node 被禁用的边的归档来源 uid；restore_node 只恢复本字段指向自己的边 */
  archivedByNode?: string;
}

/** 图级共享黑板槽位声明 */
export interface BlackboardSlotDef {
  key: string;                 // 如 "project_spec" / "coding_rules" / "open_issues"
  title: string;
  description?: string;
  valueType: "markdown" | "json" | "file_list";
  initialValue?: unknown;
}

export interface CostBudget {
  maxUsd?: number;             // 单次运行费用上限，超额挂起至人工确认
  maxTotalTokens?: number;     // 单次运行总 Token 上限
  maxDurationMs?: number;      // 单次运行最长耗时
}

/** 轻拓扑真相（存于 .calcite/graphs/<graphId>/graph.json） */
export interface GraphTopologyDef {
  schemaVersion: 2;
  id: string;
  name: string;
  description?: string;
  /** 图的质量档位/用途标签，方便双核工作台按场景选图 */
  profileTags: string[];       // 如 ["fast", "engineering", "strict-qa"]
  version: number;
  maxLoopCount: number;        // 默认 5
  defaultBudget?: CostBudget;
  blackboard: Record<string, BlackboardSlotDef>;
  nodes: Record<string, NodeInstanceDef>;
  edges: Record<string, EdgeDef>;
}
```

### 2.4 节点槽位层级留档、标脏状态与分叉模型

```ts
export type AssuranceLevel = "recorded" | "correlated" | "attested";
export type TestFrameworkName = "pytest" | "vitest" | "jest" | "npm_test" | "go_test" | "cargo_test" | "make_test";

export interface ConditionCheck {
  criterion: string;           // 对 runSnapshot 中 acceptance 逐字冻结，禁止改写
  met: true | false | "unverifiable";
  evidenceRef?: string;        // 仅由内核从真实 tool_call/artifact 关联填充
}

export interface CostMetrics {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  estimatedUsd: number;
  durationMs: number;
  model: string;
}

/** 节点某一次进入的完整留档记录（锚定在 graphId + branchId + nodeUid + entry） */
export interface SlotEntryRecord {
  entry: number;               // 从 1 递增（含 REJECT 循环与局部重做）
  runId: string;
  branchId: string;
  nodeUid: string;
  timestamp: number;
  status: "completed" | "failed" | "rejected" | "bypassed" | "waiting";
  /** 入口留档：按入边精确保存收到的全部输入（含循环历史与来源 entry 指针） */
  inputsByEdge: Record<string, { fromNodeUid: string; fromEntry: number; edgeKind: EdgeKind; content: string }>;
  /** 入口读取到的黑板快照版本号 */
  blackboardReadVersions: Record<string, number>;
  rejectReason?: string;
  /** 工作区副作用锚点：本轮执行前/后的私有 Git Ref（用于局部重做回滚与文件 Diff） */
  workspaceSnapBefore?: string;
  workspaceSnapAfter?: string;
  /** 标脏检测双哈希：用于自动计算本记录是否过期 */
  inputHash: string;
  configHash: string;
  /** 出口留档 */
  output: {
    content: string;
    verdict?: "PASS" | "REJECT";
    route?: string;
    reason?: string;
    plan?: string[];
    spec?: Record<string, unknown>;
    conditions?: ConditionCheck[];
    exitCode?: number;
    error?: string;
  };
  /** 本轮产出的文件/产物引用 */
  artifactRefs: Array<{ path: string; version: number; producerNodeUid: string }>;
  /** 本轮工具留痕 ID 列表（指向 tools.jsonl） */
  toolTraceIds: string[];
  /** P0-02：本轮真实下发给每条出边的载荷与哈希（运行时 Step 8 采样写入，标脏比对唯一真相） */
  deliveredByEdge?: Record<string, { content: string; hash: string }>;
  assurance: AssuranceLevel;
  cost?: CostMetrics;
}

/** 节点槽位 Pin（手改交接物并冻结） */
export interface SlotPinState {
  pinned: boolean;
  pinnedAt: number;
  /** 基于哪个 entry 冻结（可空，表示纯手工注入 mock 数据） */
  sourceEntry?: number;
  /** 用户手改或锁定的出口载荷，后续运行直接喂给下游 */
  payload: {
    content: string;
    verdict?: "PASS" | "REJECT";
    route?: string;
    plan?: string[];
    spec?: Record<string, unknown>;
  };
  note?: string;
}

export type StaleStatus = "fresh" | "stale" | "empty" | "pinned" | "muted" | "bypassed";

export interface StaleReason {
  code:
    | "upstream_output_changed"
    | "node_config_changed"
    | "prefab_updated"
    | "blackboard_changed"
    | "upstream_cleared"
    | "upstream_stale"
    | "never_executed";
  sourceId?: string;           // 变动来源的 nodeUid / prefabId / blackboardKey
  detail: string;
}

export interface StaleState {
  nodeUid: string;
  status: StaleStatus;
  latestEntry?: number;
  reasons: StaleReason[];
}

export interface ExecutionBranch {
  id: string;                  // "main" 或 "br-<timestamp>-<rand>"
  name: string;
  parentBranchId?: string;
  forkedAtNodeUid?: string;
  forkedAtEntry?: number;
  createdAt: number;
  description?: string;
  /** P1-33：分叉点铮定快照（workspaceSnapAfter ?? workspaceSnapBefore），供 UI 提示回滚 */
  anchorSnapRef?: string;
  /** P1-33：分叉点黑板快照（按 atEntry 的 blackboardReadVersions 回溯） */
  blackboardSnapshot?: Record<string, { value: unknown; version: number }>;
}
```

---

## 3. 预制件引擎与图编辑内核（`@calcite/prefab` & `@calcite/graph` v2）

### 3.1 `@calcite/prefab` —— `PrefabRegistry` 方法级规范

```ts
export interface OverrideDiff {
  field: keyof NodeConfig;
  prefabValue: unknown;
  instanceValue: unknown;
  /** 来源层级：直接来自 base 还是某个 variant */
  inheritedFromPrefabId: string;
}

export interface PrefabImpactItem {
  graphId: string;
  nodeUid: string;
  nodeLabel: string;
  /** 该字段是否已被该实例局部覆盖（已覆盖则不会被本次更新覆写） */
  overriddenByInstance: boolean;
}

export class PrefabRegistry {
  constructor(opts: { workspaceDir: string; loadBuiltins?: boolean });

  /** 加载内置 + 工作区自定义预制件；若继承链成环或指向不存在父级，立即抛 PrefabError */
  loadAll(): void;

  /** 注册或更新工作区自定义预制件（自动 bump version，原子写盘） */
  save(prefab: Omit<NodePrefabDef, "version"> & { version?: number }): NodePrefabDef;

  get(prefabId: string): NodePrefabDef | undefined;
  list(filter?: { primitive?: NodePrimitive; category?: NodePrefabDef["category"]; query?: string }): NodePrefabDef[];

  /**
   * 解析变体继承链（从根 Base Prefab 到当前 Variant），检测循环继承。
   * 返回按继承顺序排列的数组：[base, variant1, ..., leaf]
   */
  resolveChain(prefabId: string): NodePrefabDef[];

  /**
   * 合成节点最终运行时配置：Base Defaults -> Variant Defaults -> Instance Overrides。
   * 强制不变量：若 toolMode === "readonly"，在此阶段即剥离一切写/执行工具。
   */
  resolveInstance(instance: NodeInstanceDef): NodeConfig;

  /** 计算个体相对预制件的逐字段差异（供 UI Inspector 高亮显示与 Revert/Apply） */
  diffOverrides(instance: NodeInstanceDef): OverrideDiff[];

  /** 预览将某些字段推回预制件时，会影响工作区哪些图的哪些个体节点 */
  previewApplyImpact(
    instance: NodeInstanceDef,
    fields: Array<keyof NodeConfig>,
    allGraphs: GraphTopologyDef[],
  ): PrefabImpactItem[];

  /**
   * 将个体的指定覆盖字段写回所属预制件（禁止写回 builtin 预制件，须走派生 Variant），
   * 并返回清理掉对应 overrides 后的新 NodeInstanceDef。
   */
  applyOverridesToPrefab(
    instance: NodeInstanceDef,
    fields: Array<keyof NodeConfig>,
  ): { updatedPrefab: NodePrefabDef; updatedInstance: NodeInstanceDef };

  /** 一键还原个体的指定字段（或全部字段）回预制件默认值 */
  revertOverrides(instance: NodeInstanceDef, fields?: Array<keyof NodeConfig>): NodeInstanceDef;

  /** 将调教好的个体另存为新预制件（可选作为原预制件的 Variant） */
  saveInstanceAsPrefab(
    instance: NodeInstanceDef,
    meta: { id: string; name: string; description: string; asVariant?: boolean },
  ): NodePrefabDef;
}
```

#### 开箱即用内置预制件（用户拖即用，无需背原语）
| Prefab ID | 底层原语 | 能力与默认工具 | 默认输出契约 |
|---|---|---|---|
| `builtin:source-task` | `source` | 接收任务目标/文件列表 | `text` |
| `builtin:assistant-spec` | `worker` | 只读 + `submit_spec` | `spec_json` |
| `builtin:planner` | `worker` | 只读 + `submit_plan`（可配 fan-out） | `plan_json` |
| `builtin:reader` | `worker` | **强制只读** `[read, grep, find, ls]` | `text` |
| `builtin:engineer` | `worker` | 读写 `[read, write, edit, bash]` + `spawn_agent` + 自动快照 | `text` |
| `builtin:inspector` | `judge` | 只读 + `judge_decision` + `ask_human` | `verdict`（支持冻结 `acceptance[]`） |
| `builtin:router` | `judge` | 只读 + `judge_decision`（输出 `route`） | `route` |
| `builtin:script-test` | `script` | 确定性执行测试命令，解析具名框架计数 | `verdict`（退出码 0=PASS，非 0=REJECT） |
| `builtin:gate-approve` | `gate` | 挂起等待人工审批 / 修改负载 | `verdict` |
| `builtin:sink-artifact` | `sink` | 汇聚并原子版本化写入文件 | `text` |

### 3.2 `@calcite/graph` v2 —— 诊断、编译与原子编辑器（收编 B1 + B2）

#### 诊断规则表（`diagnoseGraph(topology, prefabs)`）
- **Error（阻断编译与 `graph.apply`，HTTP 422）**：
  - `E01 self_loop`：边自环。
  - `E02 unknown_node`：边引用不存在或已 `archived` 的节点 `uid`。
  - `E03 required_cycle`：`required` 边构成死锁环（`reject` / `error` 边不计入）。
  - `E04 reject_invalid_source`：`reject` 边起点不是 `judge` 或 `script`。
  - `E05 reject_to_boundary`：`reject` 边终点是 `source` 或 `sink`。
  - `E06 active_source_has_input`：主动 `source` 有启用的非回流数据入边。
  - `E07 data_from_sink`：`sink` 有非 `error` 数据出边。
  - `E08 judge_no_input`：`judge` 节点没有启用的入边。
  - `E09 missing_prefab`：节点引用的 `prefabId` 不存在或继承链成环。
  - `E10 conditional_missing_route`：`conditional` 边未声明 `conditionRoute`，或起点不是 `judge`/`script`/`gate`。
  - `E11 xor_deadlock_risk`：上游走排他条件分支汇入同一节点，但目标节点 `joinPolicy === "AND"` 且两条入边均为 `required`（强制提示改 `XOR` 或 `conditional`）。
  - `E12 subgraph_cycle`：`subgraph` 节点递归引用了自身图包或形成子图引用环。
  - `E13 unknown_blackboard_key`：节点订阅了未在 `topology.blackboard` 中声明的键。
- **Warning（不阻断，但 UI 显式标记）**：
  - `W01 isolated_node`、`W02 dead_end`、`W03 acceptance_on_non_judge`、`W04 empty_acceptance_array`、`W05 prefab_outdated`（`syncedPrefabVersion < prefab.version`）、`W06 bypass_type_mismatch`（Bypass 的节点前后契约不一致）。

#### 原子编辑器 `GraphEditor`（类与方法签名）

```ts
export type GraphOp =
  | { op: "instantiate_prefab"; uid?: string; prefabId: string; overrides?: Partial<NodeConfig> }
  | { op: "add_custom_node"; uid?: string; primitive: NodePrimitive; config: NodeConfig }
  | { op: "patch_node_overrides"; uid: string; patch: Partial<NodeConfig>; unsetFields?: Array<keyof NodeConfig> }
  | { op: "set_node_exec_mode"; uid: string; execMode: NodeExecMode }
  | { op: "archive_node"; uid: string; reason?: string }
  | { op: "restore_node"; uid: string }
  | { op: "purge_node_hard"; uid: string; confirmUid: string } // 必须 confirmUid === uid 才允许硬删
  | { op: "add_edge"; edge: EdgeDef }
  | { op: "update_edge"; id: string; patch: Partial<Omit<EdgeDef, "id">> }
  | { op: "delete_edge"; id: string }
  | { op: "upsert_blackboard_slot"; slot: BlackboardSlotDef }
  | { op: "delete_blackboard_slot"; key: string }
  | { op: "update_graph_meta"; patch: Partial<Pick<GraphTopologyDef, "name" | "description" | "profileTags" | "maxLoopCount" | "defaultBudget">> }
  | { op: "group_to_subgraph"; nodeUids: string[]; newGraphId: string; subgraphNodeUid?: string };

export interface GraphApplyRequest {
  baseVersion: number;
  idempotencyKey: string;
  ops: GraphOp[];
  message?: string;
}

export type GraphApplyResult =
  | { ok: true; version: number; graph: GraphTopologyDef; warnings: GraphDiagnostic[]; deduplicated: boolean }
  | { ok: false; code: 409; baseVersion: number; currentVersion: number; message: string }
  | { ok: false; code: 422; diagnostics: GraphDiagnostic[]; message: string };

export class GraphEditor {
  constructor(deps: { graphStore: GraphStore; prefabs: PrefabRegistry });

  /** 只读预演：返回模拟应用 ops 后的诊断结果与预览图，不写盘、不 bump 版本 */
  validate(graphId: string, ops: GraphOp[]): { ok: boolean; diagnostics: GraphDiagnostic[]; preview?: GraphTopologyDef };

  /**
   * 串行单写者原子提交：
   * 1. 查 idempotencyKey：已存在则直接返回当时结果（deduplicated=true）；
   * 2. 校验 baseVersion === current.version，不等返回 409（严禁自动 rebase）；
   * 3. 依次应用 ops（uid 不可修改；archive_node 自动禁用关联边但保留边引用以便 restore）；
   * 4. 跑 diagnoseGraph，任一 error 整批回滚返回 422；
   * 5. 原子落盘新版本 + 追加幂等键索引。
   */
  apply(graphId: string, req: GraphApplyRequest): Promise<GraphApplyResult>;
}
```

---

## 4. 槽位层级留档、标脏引擎与工作区快照（`@calcite/archive` & `@calcite/vcs`）

### 4.1 `@calcite/archive` —— `SlotArchiveStore` 方法级规范

```ts
export interface ClearOptions {
  /** 是否连带清空下游所有可达节点的留档 */
  includeDownstream: boolean;
  /** 是否同步重置这些节点的 pi 会话记忆 */
  clearSessions: boolean;
  /** 若清空包含写文件节点，是否把工作区回滚到最上游被清节点的 workspaceSnapBefore */
  rollbackWorkspace?: boolean;
  /** 是否跳过已被用户 Pin 冻结的节点（默认 true，保护手工调试数据） */
  preservePinned?: boolean;
  /** P1-07：显式强制穿透 Pin（默认 false）；为 true 时不再阻断 BFS 且清空 Pin 节点 */
  forceThroughPinned?: boolean;
}

export interface ClearReport {
  clearedNodeUids: string[];
  skippedPinnedUids: string[];
  /** P1-07：被 Pin 截断的边界节点（与 skippedPinnedUids 同集，供 UI 高亮） */
  pinBlockedBoundaryUids?: string[];
  clearedEntryCount: number;
  rolledBackToSnap?: string;
}

export interface BranchDiffReport {
  branchA: string;
  branchB: string;
  nodeDiffs: Array<{
    nodeUid: string;
    entryA?: number;
    entryB?: number;
    outputChanged: boolean;
    verdictA?: string;
    verdictB?: string;
    costDeltaUsd: number;
    workspaceFileDiffs: FileDiffSummary[];
  }>;
}

export class SlotArchiveStore {
  constructor(opts: { workspaceDir: string; vcs?: WorkspaceVcsPort });

  /** 追加写入一条节点入口/出口完整留档（原子写 000N.json + 更新 meta.json） */
  recordEntry(graphId: string, branchId: string, record: Omit<SlotEntryRecord, "entry">): SlotEntryRecord;

  /** 读取节点槽位元信息与最新生效记录 */
  getSlotMeta(graphId: string, branchId: string, nodeUid: string): {
    nodeUid: string;
    latestEntry?: number;
    entryCount: number;
    pin?: SlotPinState;
  };

  /** 按轮次分页读取节点全部历史（含所有循环与打回输入） */
  listEntries(graphId: string, branchId: string, nodeUid: string, opts?: { fromEntry?: number; limit?: number }): SlotEntryRecord[];
  getEntry(graphId: string, branchId: string, nodeUid: string, entry: number): SlotEntryRecord | undefined;

  /** 手改或冻结节点出口数据（n8n Pin + LangGraph Live State Edit 合体） */
  pinSlot(graphId: string, branchId: string, nodeUid: string, pin: Omit<SlotPinState, "pinned" | "pinnedAt">): SlotPinState;
  unpinSlot(graphId: string, branchId: string, nodeUid: string): void;

  /** 黑板读写（每次写入递增该 key 版本号，触发订阅下游的标脏检测） */
  readBlackboard(graphId: string, branchId: string): Record<string, { value: unknown; version: number; updatedBy?: string; updatedAt: number }>;
  writeBlackboard(graphId: string, branchId: string, key: string, value: unknown, updatedBy: string): { version: number };

  /** 定向清理（支持单节点 / 节点+下游）与全图清理 */
  clearNodes(graphId: string, branchId: string, nodeUids: string[], plan: ExecutionPlanV2, opts: ClearOptions): Promise<ClearReport>;
  clearAll(graphId: string, branchId: string, opts: Pick<ClearOptions, "clearSessions" | "rollbackWorkspace" | "preservePinned">): Promise<ClearReport>;

  /** 时间旅行分叉：从指定分支的某节点某轮次克隆上游档案，开启全新独立分支 */
  forkBranch(graphId: string, req: {
    fromBranchId: string;
    atNodeUid: string;
    atEntry?: number;
    name: string;
    description?: string;
    plan: ExecutionPlanV2;
  }): ExecutionBranch;

  listBranches(graphId: string): { activeBranchId: string; branches: ExecutionBranch[] };
  switchBranch(graphId: string, branchId: string): void;

  /** 并排 A/B 对比两条分叉支线的节点产出、费用与磁盘文件 Diff */
  diffBranches(graphId: string, branchA: string, branchB: string, nodeUids?: string[]): Promise<BranchDiffReport>;

  /** 将胜出分支晋升为主分支（可选择同步工作区到该分支最终快照） */
  promoteBranch(graphId: string, branchId: string, opts?: { applyWorkspaceSnap?: boolean }): Promise<void>;
}
```

### 4.2 `@calcite/archive` —— `StalenessEngine`（标脏传播与局部执行规划）

```ts
export type PartialExecTarget =
  | { mode: "full" }                                           // 全图强制重跑（忽略非 Pin 缓存）
  | { mode: "dirty_only" }                                     // 只跑 empty + stale 节点，fresh/pinned 复用
  | { mode: "replay_from_node"; nodeUid: string; rollbackWorkspace?: boolean; forceThroughPinned?: boolean } // 从指定节点向下游重做
  | { mode: "run_single_node"; nodeUid: string }               // 单节点试跑（消费上游最新/Pinned 槽位）
  | { mode: "run_to_node"; nodeUid: string };                  // 惰性运行：只跑到达目标节点所需的上游链

export interface PartialExecPlan {
  target: PartialExecTarget;
  /** 真正需要执行的节点有序集合 */
  nodesToExecute: string[];
  /** 可直接命中缓存/Pin 跳过的节点 */
  nodesReusedFromSlot: string[];
  /** 被 Mute 剪枝或惰性裁剪掉的节点 */
  nodesPruned: string[];
  /** 若需工作区回滚，标明目标快照指针 */
  rollbackSnapRef?: string;
}

export class StalenessEngine {
  /** 仅对影响执行的字段做规范化 SHA-256（排除 UI 布局与注释，防误标脏） */
  static computeConfigHash(config: NodeConfig, primitive: NodePrimitive): string;

  /** 对入边内容 + 订阅黑板版本号做规范化 SHA-256 */
  static computeInputHash(
    inputsByEdge: Record<string, string>,
    blackboardVersions: Record<string, number>,
  ): string;

  /**
   * 按拓扑阶段正序遍历整张图，计算每个节点的 StaleState：
   * - execMode === "mute"   -> status: "muted"
   * - execMode === "bypass" -> status: "bypassed"（透传上游标脏状态给下游）
   * - slot.pin?.pinned      -> status: "pinned"（阻断上游标脏继续往下传播，除非 Pin 自身变化）
   * - 无历史记录             -> status: "empty"
   * - configHash/inputHash/prefab/上游 stale 任一变化 -> status: "stale" + 精确原因列表
   * - 否则                  -> status: "fresh"
   */
  static evaluate(
    plan: ExecutionPlanV2,
    archive: SlotArchiveStore,
    graphId: string,
    branchId: string,
    prefabs: PrefabRegistry,
  ): Record<string, StaleState>;

  /** 根据目标模式与标脏表，生成确定性的局部重做计划 */
  static planPartialExecution(
    plan: ExecutionPlanV2,
    staleness: Record<string, StaleState>,
    target: PartialExecTarget,
    archive: SlotArchiveStore,
    graphId: string,
    branchId: string,
  ): PartialExecPlan;
}
```

### 4.3 `@calcite/vcs` —— 工作区副作用快照与并行 Worktree 隔离

```ts
export interface FileDiffSummary {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  additions: number;
  deletions: number;
  patch?: string;              // 统一 diff 文本（按需加载）
}

export interface WorktreeHandle {
  id: string;
  nodeUid: string;
  dir: string;                 // .calcite/worktrees/<runId>-<nodeUid>
  branchName: string;
  baseSnapRef: string;
}

export interface MergeResult {
  ok: boolean;
  mergedSnapRef?: string;
  conflicts?: string[];        // 若冲突，严禁静默覆盖，返回冲突文件清单转交人工闸门
}

export interface WorkspaceVcsPort {
  readonly kind: "git" | "copy_fallback";
  isGitRepo(workspaceDir: string): Promise<boolean>;

  /**
   * 捕获当前工作区（含未提交与未跟踪非忽略文件）的完整树快照：
   * 使用临时 GIT_INDEX_FILE + `git add -A` + `git write-tree` +
   * `git commit-tree` + `git update-ref refs/calcite/snaps/<snapId>`。
   * 铁律：绝不触碰用户真实的 HEAD、暂存区（.git/index）与分支历史。
   */
  captureSnapshot(workspaceDir: string, meta: { runId: string; nodeUid: string; phase: "before" | "after" }): Promise<string>;

  /**
   * 将工作区恢复至指定快照：
   * mode="backup_dirty_first" 时先自动拍一张 refs/calcite/snaps/pre-restore-<ts> 安全备份，
   * 防止误点回滚丢失用户手改代码。
   */
  restoreSnapshot(workspaceDir: string, snapRef: string, opts?: { mode?: "hard" | "backup_dirty_first" }): Promise<{ backupSnapRef?: string }>;

  diffSnapshots(workspaceDir: string, snapA: string, snapB: string, opts?: { includePatch?: boolean }): Promise<FileDiffSummary[]>;

  /** 为并行写文件节点分配独立 Git Worktree */
  acquireWorktree(workspaceDir: string, req: { runId: string; nodeUid: string; baseSnapRef: string }): Promise<WorktreeHandle>;

  /** 节点通过后尝试把 Worktree 改动合并回主工作区；有冲突则中止合并并上报 conflicts[] */
  mergeWorktree(workspaceDir: string, handle: WorktreeHandle): Promise<MergeResult>;

  releaseWorktree(workspaceDir: string, handle: WorktreeHandle): Promise<void>;
  /** GC 清理超过保留策略的私有 refs/calcite/snaps/* */
  pruneSnapshots(workspaceDir: string, keepSnapRefs: Set<string>): Promise<{ pruned: number }>;
}
```

---

## 5. 运行时引擎 v2、多执行器与审计子系统

### 5.1 `@calcite/runtime` v2 —— `MessageFlowRuntime` 升级设计

#### 核心运行不变量
1. **惰性求值（Lazy Evaluation）**：存在 `conditional` 分支时，先只激活无条件主链；当某个分支被 `judge`/`script`/`gate` 显式选中后，再按需激活该分支专属的准备节点，**绝不提前空跑未命中分支的上游**。
2. **汇合语义分离**：
   - `joinPolicy === "AND"`：等待所有非 `muted` 的 `required` 入边到齐。
   - `joinPolicy === "XOR"`：任一条启用的 `conditional` / `required` 入边到达即触发；若全部上游均已被裁剪/未命中，则本节点自动标为 `skipped` 向下传播，永不死锁。
   - `joinPolicy === "ANY"`：首条入边到达即触发（竞速/快速响应模式）。
3. **三态处理**：
   - `mute`：不执行、不投递，下游按「未触发支路」处理。
   - `bypass`：不调执行器，把聚合后的入口输入原样作为出口内容投递给下游，并记一条 `status: "bypassed"` 留档。
   - `pinned`：不调执行器，直接把 `SlotPinState.payload` 投递给下游并沿用其 `verdict/route`。
4. **缓存命中（`dirty_only` 模式）**：若 `StalenessEngine` 判为 `fresh` 且无强制重跑标记，直接复用 `latestEntry` 的输出投递下游，发 `node_cache_hit` 事件（耗时 0ms、费用 \$0）。
5. **异常与预算护栏**：
   - 执行报错 → 按 `RetryPolicy` 退避重试 → 重试耗尽后若存在启用的 `error` 出边，则封装错误上下文沿 `error` 边投递（不炸毁整跑）；无 `error` 边则整跑 `failed`。
   - 每节点完成后累加 `CostMetrics`；若超过 `CostBudget` 任一阈值，立即发 `budget_exceeded` 并挂起进入 `waiting`（等待人工点「放宽预算继续」或「停止」）。

#### 关键方法签名

```ts
export interface RunInvocation {
  graphId: string;
  branchId: string;
  target: PartialExecTarget;
  goal?: { text: string; source: "user_supplied" | "unknown" };
  budget?: CostBudget;
  resumeRunId?: string;
}

export class MessageFlowRuntime {
  constructor(deps: {
    topology: GraphTopologyDef;
    prefabs: PrefabRegistry;
    archive: SlotArchiveStore;
    vcs: WorkspaceVcsPort;
    runStore: RunStore;
    artifacts: ArtifactStore;
    executors: ExecutorFactory;
    audit: AuditPipeline;
    supervisor?: Supervisor;
    scheduler?: Scheduler;
  });

  /** 主入口：编译 -> 算标脏 -> 生成局部计划 -> 可选回滚快照 -> 批调度执行 -> 落盘报告 */
  run(inv: RunInvocation): Promise<RuntimeReport>;

  /** 运行中控制：优雅暂停（当前批完成后挂起写检查点）、继续、取消（终止运行中子进程/会话） */
  pause(reason?: string): Promise<void>;
  resumeFromWait(decision?: { grantExtraBudgetUsd?: number }): Promise<void>;
  cancel(reason?: string): Promise<void>;

  /** n8n "Debug in Editor"：把历史失败 Run 的所有上游输入快照一键 Pin 到新调试分支 */
  static seedDebugBranchFromRun(deps: {
    graphId: string;
    sourceRunId: string;
    focusNodeUid: string;
    archive: SlotArchiveStore;
    runCatalog: RunCatalog;
  }): Promise<{ branch: ExecutionBranch; pinnedNodeUids: string[] }>;

  // ── 内部关键步骤方法（单测直接覆盖） ──
  private checkJoinReady(rt: NodeRT): boolean;
  private tryServeFromCacheOrPin(rt: NodeRT): SlotEntryRecord | undefined;
  private executeBypass(rt: NodeRT): SlotEntryRecord;
  private executeNodeWithVcsAndRetry(rt: NodeRT): Promise<NodeResult>;
  private routeOutput(rt: NodeRT, result: NodeResult, record: SlotEntryRecord): void;
  private checkBudgetCircuitBreaker(): Promise<"ok" | "cancelled">;
}
```

### 5.2 `@calcite/node-agent` v2 —— 四类执行器统一实现 `NodeExecutor`

```ts
export interface ExecutorFactory {
  create(node: CompiledNodePlan, ctx: ExecutorCreateContext): Promise<NodeExecutor>;
}

/** 1. PiNodeExecutor v2（驱动 worker & judge） */
// 相比 v1 的关键增强：
// - 订阅 pi AgentSession 的 tool_execution_start / tool_execution_end，经 RedactionEngine 脱敏写入 tools.jsonl；
// - P1-02/03：只监听 message_end 且 message.role === "assistant"，直取 usage.cost.total（含 provider 实收），不手算 model.cost；
// - 自动把节点订阅的 blackboardReads 内容渲染为独立系统段注入 ResourceLoader；
// - 挂载 blackboard_write 工具（仅限声明在 blackboardWrites 里的 key）；
// - judge 节点挂载升级版 judge_decision({ verdict, route?, reason, conditions? })，若声明了 acceptance[] 则强制逐条填写；
// - P1-08：会话目录锚定在主工作区 archive/branches/<branchId>/slots/<nodeUid>/session/，绝不由 Worktree execCwd 推导；分支分叉走 SessionManager.forkFrom。

/** 2. ScriptNodeExecutor（驱动 script 原语，零 LLM 成本） */
export class ScriptNodeExecutor implements NodeExecutor {
  // 执行 node.config.script.command（spawn shell:false + args 数组；注入 Windows/POSIX 最小基础环境，envAllowList 只追加，P1-21）；
  // 退出码 0 -> verdict="PASS", route="pass"；非 0 -> verdict="REJECT", route="fail"；
  // 若声明 testFramework，仅对具名框架（pytest/vitest/jest/go test/cargo test/make test）用专用解析器提取 passed/failed/skipped（P1-20）；
  // 产出结构化 Trace 供 AssuranceEvaluator 评为 attested。
}

/** 3. GateNodeExecutor（驱动 gate 原语） */
export class GateNodeExecutor implements NodeExecutor {
  // 调用 supervisor.askGate({ nodeUid, payload, options, allowEditPayload }) 挂起并写 waiting 检查点；
  // 人工回复后：支持直接批准、打回（附理由走 reject 边）、选择路由（走 conditional 边）、或返回编辑后的 payload。
}

/** 4. SubgraphNodeExecutor（驱动 subgraph 原语） */
export class SubgraphNodeExecutor implements NodeExecutor {
  // 加载 targetGraphId@targetVersion，按 inputMap 喂入子图 source，在独立子分支命名空间执行子图，
  // 汇总 outputMap 与子图 CostMetrics 返回父图。
}
```

### 5.3 `@calcite/audit`（收编 B3a / B3b / B3c，防模型造假）

```ts
export class RedactionEngine {
  /** 允许键白名单 + 密钥正则黑名单（API Key/Token/PrivateKey/AIza/sk-）；注释明确 best-effort 非访问控制 */
  redactValue(input: unknown): { value: unknown; redacted: boolean };
}

export class AssuranceEvaluator {
  /**
   * 内核独立判定，模型不可自称：
   * - recorded:   仅自述，无关联工具/产物
   * - correlated: 内核关联到真实 tool_call / artifact / handoff
   * - attested:   满足四目（被验收产物 producerNodeUid !== 当前 judge nodeUid）
   *               + 具名命令模式（pytest/vitest/jest/go test/cargo test/tsc --noEmit/make test/git diff|status；read 不进白名单）
   *               + 真实退出码（及测试框架 passed/failed 计数）
   * 契约注释：attested ≈ SLSA L1，≠ 语义绝对正确，≠ proof。
   */
  evaluate(entry: SlotEntryRecord, traces: ToolTraceRecord[], artifacts: ArtifactProducerIndex): AssuranceLevel;
}

export class AcceptanceVerifier {
  /**
   * 逐字冻结比对：conditions[].criterion 必须与 runSnapshot 中声明的 acceptance[] 严格逐字一致（禁止模糊匹配）。
   * 缺条或改写 -> 标为未通过，强制降级 verdict 为 REJECT；证据不可用/过期 -> 禁止 PASS。
   */
  verify(declared: string[] | undefined, submitted: ConditionCheck[] | undefined, traces: ToolTraceRecord[]): {
    ok: boolean;
    checked: ConditionCheck[];
    violations: string[];
  };
}

export class RunViewProjector {
  /**
   * 纯只读投影（derived: true 恒真），从 run.json + events.jsonl + tools.jsonl + slots 派生：
   * 保证同 seq 多次调用幂等；claim 与 evidence_refs 严格分离。
   */
  project(runId: string): RunView;
}
```

---

## 6. AI 建图 / 修图副驾驶（`@calcite/copilot`）

直接解决「记不住节点有哪些、从零手工搭大图门槛高」的痛点，同时遵守「绝不绕过图编辑内核」红线：

```ts
export interface CopilotProposal {
  id: string;
  summary: string;
  ops: GraphOp[];
  /** 预先通过 GraphEditor.validate() 验证过的诊断结果 */
  diagnostics: GraphDiagnostic[];
  /** 涉及新建的预制件草稿（如需） */
  suggestedPrefabs?: NodePrefabDef[];
}

export class GraphCopilotService {
  constructor(deps: {
    store: GraphPackageStore;
    prefabs: PrefabRegistry;
    /** 可注入会话工厂；默认 PiSessionRunner（P0-06：显式 tools 白名单 + customTools + getActiveToolNames 硬断言） */
    runner: SessionRunner;
  });

  /** 自然语言描述目标流程 -> 最多 2 轮自修复，返回经内核独立复验的提案（不直接写盘） */
  proposeFromPrompt(graphId: string, prompt: string, opts?: { diagnostics?: GraphDiagnostic[] }): Promise<CopilotProposal>;

  /** 根据当前图的诊断 error（如死锁/断连/XOR 缺失），一键生成修复 ops 提案 */
  proposeRepair(graphId: string, diagnostics: GraphDiagnostic[]): Promise<CopilotProposal>;

  /** 确定性图解释（流转/热点/风险），不依赖 LLM */
  explainGraph(graphId: string): string;
}

// P0-06：Copilot 会话只允许 [list_prefabs, inspect_node, validate_ops, submit_proposal]；
// P1-37：validate_ops 支持 suggestedPrefabs —— 在内存覆盖 PrefabRegistry 视图（复制内部 Map、不写盘）后试演。
```

---

## 7. 统一 RPC 方法面（`@calcite/rpc` v2）与本地守护进程（`apps/daemon`）

### 7.1 完整 RPC 方法总表（10 大域）

| 域 | 方法名 | 核心入参 → 返回值 |
|---|---|---|
| **system** | `system.ping` / `system.info` / `system.list_methods` | 版本、工作区路径、VCS 能力（git/fallback）、已注册方法表 |
| **workspace** | `workspace.list_graphs` / `workspace.create_graph` / `workspace.clone_graph` / `workspace.export_graph` | 管理同工作区下的多套图包（按 `profileTags` 筛选切换） |
| **prefab** | `prefab.list` / `prefab.get` / `prefab.save` / `prefab.diff_instance` / `prefab.preview_apply` / `prefab.apply_from_instance` / `prefab.revert_instance` / `prefab.save_from_instance` | Unity 式预制件全生命周期管理 |
| **graph** | `graph.load` / `graph.versions` / `graph.validate` / `graph.apply` / `graph.save_layout` / `graph.load_layout` | 原子编辑（409/422/幂等）+ 布局与逻辑分离持久化 |
| **blackboard** | `blackboard.read` / `blackboard.write` | 读写当前分支的图级共享黑板（自动触发下游标脏） |
| **archive** | `archive.staleness` / `archive.plan_partial` / `archive.get_slot` / `archive.list_entries` / `archive.pin` / `archive.unpin` / `archive.clear_nodes` / `archive.clear_all` | 节点位置层级留档、标脏查询、Pin 手改、定向/全量清理 |
| **branch** | `branch.list` / `branch.fork` / `branch.switch` / `branch.diff` / `branch.promote` | 时间旅行分叉、并排 A/B 对比、胜出分支晋升 |
| **vcs** | `vcs.diff_snapshots` / `vcs.restore_snapshot` | 查看任意节点入口→出口的真实代码文件 Diff，或手动回滚快照 |
| **run** | `run.start` / `run.pause` / `run.resume` / `run.cancel` / `run.list` / `run.view` / `run.events`（`afterSeq` 增量游标）/ `run.tools` / `run.cost` / `run.debug_in_editor` | 全量/局部运行控制、只读投影视图、账单、失败现场拉回画布 |
| **supervise** | `supervise.pending` / `supervise.answer_gate` / `plan.*` / `preflight.*` / `intervention.*` | 人工闸门审批（含负载编辑/分支选择/预算放宽）与监督域 |
| **copilot** | `copilot.propose` / `copilot.repair` / `copilot.explain` | AI 建图/修图提案（返回可预览 `GraphOp[]`） |

### 7.2 守护进程传输层（`apps/daemon`）
- `POST /rpc`：标准 JSON-RPC 2.0；`error.code` 为整数（-32601/-32602/-32000+n），领域码统一放 `error.data.domainCode`（P1-29）。
- `GET /events/stream?graphId=...&runId=...&afterSeq=...`：SSE 实时推送运行事件、节点状态跃迁、工具流式摘要、标脏变化与费用跳动（支持断线 `afterSeq` 零丢包重连）。
- 仅监听 `127.0.0.1` + 启动一次性 Bearer Token（防本地跨站访问）。

---

## 8. 双核工作台前端架构（`apps/workbench`）

视觉与交互严格沿用 [calcite-workbench/SKILL.md](../skills/calcite-workbench/SKILL.md) 17 条设计宪法（暖纸壳层 + 内嵌墨面画布 + 信号黄行动/等待 + 切角 + 可收起 26px 侧栏 + 表单进弹窗），信息架构升级为**双核并重**：

### 8.1 双核工作面分工（共用同一套画布内核组件）

| 核心 | 一级栏目 | 二级子页 | 回答的核心问题与关键交互 |
|---|---|---|---|
| **核 1：图谱工坊** | `01 图谱` | `图库 / 画布工坊 / 预制件库 / 版本` | **怎么设计和管理多套产线？**<br>• 顶栏一键切换当前工作区下的多张图包；<br>• 左侧可折叠**预制件库**（点击/拖拽实例化成有永久 `uid` 的个体）；<br>• 节点卡片自带：**三态开关（Active/Bypass/Mute）+ Pin 锁 + STALE 过期徽章 + Override 蓝点 + 历史费用角标**；<br>• 右侧检查器 3 标签：`配置(含 Override Diff + Apply/Revert)` / `槽位档案(第 1..N 轮输入与输出)` / `黑板与诊断`；<br>• 底部悬浮 **Copilot 建图条**（输入自然语言 → 画布高亮幽灵预览节点/连线 → 点「应用」走 `graph.apply`）。 |
| **核 2：运行任务台** | `02 运行` | `任务启动 / 实时画布 / 分叉对比 / 运行历史` | **怎么用固定图跑任务、盯进度、不满意局部重做？**<br>• 选定一张图包 + 填目标/预算 → 一键启动；<br>• 实时画布上点击任意节点：看入口历次输入（含 REJECT 打回）、出口产出、工具留痕、文件 Diff；<br>• 节点快捷操作栏：**「手改并 Pin」「从此节点重做下游（可选回滚文件）」「分叉 A/B 试跑」「清空本段留档」**；<br>• 失败历史记录支持一键 **「拉入画布调试（Debug in Editor）」**。 |
| **支撑域** | `03 监督` | `闸门队列 / 计划 / 干预` | 集中处理 `gate` 人工审批、预算超额放宽、运行中提问。 |
| **支撑域** | `04 产物` | `产物库 / 文件 Diff / 证据链` | 查看版本化产物、四目 `attested` 证据链与逐条 `acceptance` 核验。 |
| **支撑域** | `05 设置` | `模型与 Provider / 工具权限 / 预算默认` | 管理页只呈现列表 + 按钮弹窗，不摊大表单。 |

### 8.2 画布↔内核双向映射（收编 B4）
在 `packages/graph/src/canvas-mapping.ts` 实现纯函数：
- `toCanvasModel(topology, layout, prefabs, staleness): CanvasScene`
- `extractLayoutPatch(canvas): GraphLayoutDef`（仅布局变动走 `graph.save_layout`，不碰拓扑版本）
- `diffCanvasToOps(prevTopology, nextCanvas): GraphOp[]`（逻辑变动编译成标准 `GraphOp[]` 走 `graph.apply`，无损并显式报告 `gaps`）

---

## 9. 分阶段施工路线图与硬验收标准（M0 → M6）

按「**先立数据底座，再做引擎闭环，最后接守护进程与双核 UI**」分 7 个里程碑。每个里程碑结束必须过**自动化测试 + 对立面探针**，全绿后才进入下一阶段。

| 里程碑 | 核心交付包 | 必须落地的关键能力 | 硬验收标准（全过才算完成） |
|---|---|---|---|
| **M0：契约升维与基座整理** | `@calcite/contract` v2、`@calcite/store` 升级 | 全量 v2 类型定义、`.calcite/` 轻重分层目录管理、`WorkspaceCatalog`（多图包）、旧 7 `NodeKind` 自动无损迁移器 | `pnpm typecheck` 0 错；旧 89 例回归测试经迁移层全绿；`graph.json` 与 `layout.json` 读写分离单测通过 |
| **M1：Unity 预制件与原子图编辑** | `@calcite/prefab`、`@calcite/graph` v2 | 11 个内置预制件、Variant 继承链、Override Diff / Apply / Revert、B1 全部 13 条 Error 诊断（含 AND/XOR 死锁）、B2 `GraphEditor`（409/422/幂等、`archive_node` 保护与 `purge_node_hard` 二次确认） | 预制件继承/环检/Apply 影响面单测；409 冲突不合并、422 回滚不 bump、幂等重试、`archive` 后留档不丢回归全绿 |
| **M2：层级留档、标脏与分叉** | `@calcite/archive` | `SlotArchiveStore`（入口多轮/出口/产物留档）、`StalenessEngine`（双哈希标脏传播与局部执行计划）、手改并 `Pin`、定向/全量清理、时间旅行 `forkBranch` 与 `diffBranches` | 改上游提示词 → 下游自动 `STALE`（且改布局不标脏）；`Pin` 阻断上游标脏；局部清理跳过 Pinned；分叉不污染主线且可 Diff |
| **M3：工作区副作用快照与隔离** | `@calcite/vcs` | `GitShadowVcs`（零污染主分支私有 Ref 快照、安全备份回滚、文件 Diff）、`WorktreeManager`（并行写节点隔离 + 冲突不覆盖检测）、非 Git 降级 | 模拟节点写烂 3 个文件 → 局部重做回滚后工作区字节级还原；主 Git `status/log` 零污染；两并行节点改同一文件触发 `conflicts[]` 而非静默覆盖 |
| **M4：运行时引擎 v2 + 多执行器 + 审计** | `@calcite/runtime` v2、`@calcite/node-agent` v2、`@calcite/tools`、`@calcite/audit` | 缓存命中跳过、Pin/Bypass/Mute、惰性求值、AND/XOR/ANY Join、Retry + Error Port、预算熔断、`Script/Gate/Subgraph` 执行器、`PiNodeExecutor` 留痕/账单/黑板、B3a/b/c（脱敏/四目 `attested`/逐字 `acceptance`/`run.view`） | 无 LLM 集成测试覆盖全部流控与回滚（预计 160+ 用例）；真 `pi` LLM 跑通「规划→检索→编码→单测脚本→质检打回→局部下游重做→分叉对比」端到端闭环 |
| **M5：RPC v2、守护进程与 Copilot** | `@calcite/rpc` v2、`apps/daemon`、`@calcite/copilot` | 全 10 域 RPC 注册表、HTTP+SSE 本地守护进程（`afterSeq` 断线续传）、`Debug in Editor` 失败现场灌入、AI 建图/修图副驾驶（只产可验证 `GraphOp[]`） | RPC 契约测试全绿；SSE 断线重连零丢事件；Copilot 自然语言生成合法图并通过 `GraphEditor.validate` |
| **M6：双核工作台前端** | `apps/workbench` | 基于 `calcite-workbench` 视觉体系落地真前端：图谱工坊（多图切换/预制件拖拽/三态/Override Diff/黑板/Copilot）+ 运行任务台（实时流转/槽位留档检视/手改 Pin/局部重做/分叉 Diff/Debug in Editor/文件 Diff） | 1440/1000/768/390 视口零横向溢出、控制台 0 错；Playwright E2E 跑通「建图 → 跑图 → 看槽位 → 手改 Pin → 局部下游重做 → 分叉对比」真实全链路 |

---

## 10. 施工交接与第一批启动项

本策划案确认后，立即按以下顺序启动 **M0 + M1**：
1. 升级 `packages/contract/src/index.ts`，落地 §2 全量 v2 类型与旧图兼容迁移函数 `migrateLegacyGraphDef()`；
2. 新建 `packages/prefab/`，落地 `PrefabRegistry` 与 11 个开箱即用内置预制件；
3. 升级 `packages/graph/`，落地 13 条 Error 诊断、`GraphEditor`（含 `archive_node` / `set_node_exec_mode` / 409 / 422 / 幂等）与 AND/XOR 编译计划；
4. 补齐对应单测与迁移回归，确保新旧测试 100% 通过后再进入 **M2（`@calcite/archive` 槽位留档与标脏引擎）**。

---

## 11. 红队销项同步（2026-12-04 复验）

> 本节是红队审计报告 `docs/specs/AUDIT-REDTEAM-v2.md` §7《P0/P1 销项核对表》在master 的同步落地。
> **凡本节与正文前面章节冲突者，以本节与代码为准**；正文中已被修订的关键点见下方逐项说明。

### 11.1 契约层（`@calcite/contract` v2）已落地字段

- `EdgeKind` 新增 `"optional"`（P0-08）；`EdgeDefV2` 新增 `archivedByNode?: string`（P1-23）。
- `SlotEntryRecord` 新增 `deliveredByEdge?: Record<edgeId, { content, hash }>`（P0-02）。
- `CompiledNodePlan` 新增 `syncedPrefabVersion?: number`（P1-41）。
- `ClearOptions` 新增 `forceThroughPinned?: boolean`；`ClearReport` 新增 `pinBlockedBoundaryUids?: string[]`（P1-07）。
- `ExecutionBranch` 新增 `anchorSnapRef?: string` 与 `blackboardSnapshot?: Record<key, { value, version }>`（P1-33）。
- `CanvasScene` 新增 `archivedDrawer: CanvasNode[]`（P1-35）。
- 新增 M4 执行器契约：`NodeHooksV2` / `NodeRequestV2` / `NodeResultV2` / `NodeExecutorV2` / `ExecutorFactoryV2` / `ExecutorCreateContextV2`（P1-27）。
- `contract/paths.ts` 新增 `assertSafeFileComponent()`（P0-03）；`vcs/git-exec.ts` 新增 `assertSafeRefComponent()` / `assertSafeSnapRef()`（P1-12）。

### 11.2 运行时（`@calcite/runtime` v2）

- P0-01：`propagateDeadBranch()` + `finalizeUndemanded()`；未命中分支/未需求节点收口为 `skipped`，终态含 `complete/skipped/pruned`，不再误报 `blocked`。
- P0-02：Step 8 写入 `deliveredByEdge` 作为标脏比对唯一真相。
- P0-05：REJECT 回流本轮临时挂起 Pin（`pinSuspended` + `pin_suspended_by_reject`），绝不静默回放。
- P0-07：消费 `rejectResetSubgraph`，多跳 REJECT 重置中间节点。
- P1-01：`rejectCount >= maxLoopCount`。
- P1-04/05/06：`routes ?? []`；`upstreamVerifiedContent()`（required 入边按 edgeId 排序 join）；`plan_json/spec_json` 投递结构化 JSON。
- P1-19：Worktree 节点先 `dispose()` → after 快照 → merge/release。
- P1-38：`pause/resumeFromWait/cancel` 已落地。
- P1-28（部分）：`EventLog` 支持 `toleratePartialTail`，`DaemonEventHub` 4 步零丢包；runtime seq 单一权威与 daemon 持久化接线待收口。

### 11.3 执行器 / 审计（`@calcite/node-agent` v2 / `@calcite/audit`）

- P1-02/03：只监听 `message_end` 且 `role === "assistant"`，直取 `usage.cost.total` + `getSessionStats()` 旁路。
- P1-08（部分）：sessionDir 锚定主工作区，`forkSession()` 封装 `SessionManager.forkFrom`；`archive.forkBranch` 会话拷贝待改 forkFrom。
- P1-20/21：script 分框架专用解析器；`buildScriptEnv` 注入最小基础环境，`envAllowList` 只追加。
- P1-22：`SupervisionStore.saveGate/listGates`，E04 允许 `gate` 作为 reject 源。
- P1-44：`RunViewProjector` 统一 `canonicalJson` 序列化。
- P1-32（未落实）：`RunViewAcceptance` 仍扁平，`RunView` 无 `toolTraces`。

### 11.4 图 / 预制件 / 迁移

- P0-03：预制件文件名编码 `ws__<name>.prefab.json`，以文件内 `id` 为权威。
- P0-08：旧图 optional 数据边迁为 `kind:"optional"`。
- P1-23：`archive_node` 禁用关联边并写 `archivedByNode`；`restore_node` 只恢复指向自己的边；E02 仅检查 enabled 边。
- P1-26（部分）：`builtin:agent` 已补；`tools: []` 与 inspector `toolName` 待收口。
- P1-34：v1 `diagnoseGraph` 与 v2 `diagnoseGraphV2` 并存。
- P1-36：`GraphEditor` 内部 `subgraphLoader` 默认接线 workspace catalog。
- P1-40（部分）：E05 放行被动 source，主动 source 仍拒绝。

### 11.5 留档 / 标脏 / VCS

- P1-07/09/10/31/33/45：见 §4 与 spec 02 修订。
- P0-04：VCS 改真字节级（`hash-object --no-filters` + `cat-file`），强制 `core.autocrlf=false` / `core.symlinks` 无关 / `core.longpaths=true`。
- P1-11~19：commit-tree 补 `-p HEAD` 与固定身份；ref 安全校验；`shell:false` + `:(exclude)`；临时索引集差还原；diff 两次调用；merge-tree 退出码区分；worktree ignored 依赖挂入；dispose 先于 merge/release。
- P1-43（部分）：ignored 排除已显式；`excludedIgnored` 摘要未进端口。

### 11.6 Copilot / RPC / 守护进程

- P0-06：`COPILOT_TOOL_NAMES` 严格 4 个，`PiSessionRunner` 显式白名单 + `customTools` + `getActiveToolNames()` 硬断言。
- P1-29：`rpc/protocol-v2.ts` 整数错误码 + `data.domainCode` + 零依赖参数 schema。
- P1-37：`validate_ops` 支持 `suggestedPrefabs` 内存覆盖预演（零写盘）。
- P1-30（部分）：`WorkspaceWriteLock` 已在 `apps/daemon/write-lock.ts` 实现，待接入快照/回滚/清理路径。
- P1-39（部分）：worktree 短 id；run 目录路径待统一。

### 11.7 仍未收口（详见 AUDIT §7.3）

P1-08 会话 fork、P1-24 幂等事务/跨进程锁、P1-25 跨边界 reject/error 与两阶段原子、P1-26 `tools:[]`/inspector toolName、P1-28 seq 单一权威、P1-30 锁接线、P1-32 RunView 证据链、P1-39 路径、P1-40 source 口径、P1-42 references 内容哈希、P1-43 excludedIgnored 摘要。
