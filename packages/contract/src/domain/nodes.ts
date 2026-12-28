/**
 * @calcite/contract domain module — nodes
 * Pure types and pure functions (zero Node/DOM/React runtime dependencies).
 */
import type { NodeTriggerConfig } from "../triggers.ts";
import type { ExternalAgentRuntimeConfig, McpToolNodeConfig } from "../plugins.ts";
import type { GraphLayoutDef, GraphTopologyDef } from "./graph.ts";
import type {
  BundleOpsNodeConfig,
  CollectionConfig,
  KnowledgeNodeConfig,
  MediaAttachment,
  MediaGenNodeConfig,
  NodeMountGrant,
  SinkNodeConfig,
  SourceNodeConfig,
  VideoComposeConfig,
} from "./media-and-mounts.ts";
import type { BrowserNodeConfig, DesktopNodeConfig, NodeKnowledgeAccessConfig } from "./models-and-tools.ts";

// ═══════════════════════════════════════════════════════════
// 2.1 基础原语与旧图迁移映射
// ═══════════════════════════════════════════════════════════

/** 6 + 1 底层内核原语（不可随意膨胀；业务角色全部走 Prefab）。 */
export type NodePrimitive =
  | "source" // 纯边界：外部输入源（目标、参数、文件清单）
  | "worker" // pi Agent 工位：读写/只读/规划/研究/写文档均由工具集+输出契约表达
  | "judge" // pi Agent 裁判：强制产出结构化判定（PASS / REJECT / ROUTE + conditions[]）
  | "script" // 确定性脚本：不调 LLM，执行受控命令，以退出码+测试框架解析驱动下游
  | "gate" // 人工闸门：暂停挂起，等人审批、修改内容、或手动选择下一分支
  | "sink" // 纯边界：原子写入工作区产物并版本化
  | "subgraph"; // 封装复用：引用另一张图包作为黑盒节点

/** 旧 7 种 NodeKind（仅迁移层使用，新图禁止再出现）。 */
export type LegacyNodeKind =
  | "white"
  | "black"
  | "engineer"
  | "inspector"
  | "planner"
  | "reader"
  | "agent";

// ═══════════════════════════════════════════════════════════
// 2.2 预制件（Prefab / Variant）与有编号节点个体（Instance）
// ═══════════════════════════════════════════════════════════

export type NodeLifecycle = "active" | "archived";
export type NodeExecMode = "active" | "bypass" | "mute";
export type JoinPolicy = "AND" | "XOR" | "ANY";
export type ToolCapabilityMode = "readonly" | "readwrite" | "custom" | "none";
export type TestFrameworkName =
  | "pytest"
  | "vitest"
  | "jest"
  | "npm_test"
  | "go_test"
  | "cargo_test"
  | "make_test";

/** 可重试的错误类别（与运行时 `classifyError` 对齐）。 */
export type RetryErrorKind = "rate_limit" | "timeout" | "tool_error" | "schema_error";

export interface RetryPolicy {
  /** 默认 1（不重试）；建议 worker 设 2。 */
  maxAttempts: number;
  /** 初始退避毫秒（按指数退避）。 */
  backoffMs: number;
  retryOn: RetryErrorKind[];
}

export type OutputContractMode =
  | "text"
  | "plan_json"
  | "spec_json"
  | "verdict"
  | "route"
  | "custom_schema";

export interface OutputContract {
  mode: OutputContractMode;
  /** 结构化提交工具名（如 submit_plan / judge_decision）。 */
  toolName?: string;
  jsonSchema?: Record<string, unknown>;
  /** 仅 judge 可用：逐字冻结的验收标准清单。 */
  acceptance?: string[];
  /** W21-5：证据核验策略（默认 "tool_trace" 强制工具留痕；"none" 仅限无工具纯文本评审）。 */
  evidencePolicy?: "tool_trace" | "none";
  /** 仅 judge/script 的路由分支名白名单。 */
  routes?: string[];
}

/** System One 校准决策模型提供商（如 Google gemini-decision-1 / OpenRouter Jev / Ollama Clef）。 */
export type DecisionGateProviderKind = "auto" | "google" | "openrouter" | "ollama" | "llm_fallback";

/** 决策门控路由模式：互斥单选 vs 神经网络式稀疏多路激活（逐边独立概率 >= 阈值 / Top-K）。 */
export type DecisionGateMode = "choice" | "sparse_noul";

/** 节点级 System One 决策门控配置（用于路由官 / 神经门控分支激活）。 */
export interface DecisionGateConfig {
  /** 是否启用 System One 非自回归校准决策模型（未配置决策模型凭据时自动回退至常规 LLM 路由）。 */
  enabled: boolean;
  /** 门控模式：sparse_noul = 逐边独立概率多路并行稀疏激活；choice = 互斥单选最高概率支路。 */
  mode: DecisionGateMode;
  /** 决策模型渠道（默认 auto：优先 Google gemini-decision-1 → OpenRouter Jev → Ollama Clef → LLM 兜底）。 */
  provider?: DecisionGateProviderKind;
  /** 可选显式决策模型 ID（如 gemini-decision-1 / typesafe/jev-latest / clef-flash）。 */
  model?: string;
  /** sparse_noul 激活阈值（默认 0.65，范围 0.05..0.99）。 */
  threshold?: number;
  /** sparse_noul 最多并行唤醒支路数（0 或未设表示不限制）。 */
  topK?: number;
  /** 最低置信度保护（默认 0.45）：最高激活概率低于该值时自动走回退路由（如 "*" 连给指挥官或人工闸门）。 */
  minConfidence?: number;
  /** 低置信度或无支路命中时的回退路由名（默认 "*"）。 */
  fallbackRoute?: string;
  /** 额外全局判定指令（附带传给 System One 决策模型）。 */
  instructions?: string;
  /** 各路由分支的语义说明（route -> 描述）；未填时自动从下游节点标题/角色推导。 */
  branchCriteria?: Record<string, string>;
}

/** 节点级 System One 注意力汇聚配置（基于批量 Score 原语按相关性分级保留原文 / 压摘要 / 屏蔽噪声）。 */
export interface AttentionJoinConfig {
  /** 是否启用多输入注意力汇聚（仅当收到 >= 2 条入边时生效）。 */
  enabled: boolean;
  /** 决策模型渠道（默认 auto：优先 Google gemini-decision-1 → OpenRouter Jev → Ollama Clef）。 */
  provider?: DecisionGateProviderKind;
  /** 可选显式模型 ID。 */
  model?: string;
  /** 可选显式关注目标（Query）；未填时自动取当前节点的 label + persona。 */
  query?: string;
  /** 高注意力阈值（0..3 刻度期望分，默认 2.0）：>= 该值完整保留原文。 */
  highThreshold?: number;
  /** 中注意力阈值（0..3 刻度期望分，默认 1.0）：>= 该值且 < 高阈值压缩为要点摘要；低于此值直接 Mask 屏蔽。 */
  midThreshold?: number;
  /** 中注意力档摘要最大字符数（默认 280）。 */
  summaryMaxChars?: number;
  /** 保底保留最高分 1 路，防止全部入边被屏蔽导致节点空输入（默认 true）。 */
  keepTopOne?: boolean;
}

/** 单条入边的注意力评估记录（用于审计与画布连线权重可视化）。 */
export interface AttentionEdgeScore {
  edgeId: string;
  fromNodeUid: string;
  fromLabel: string;
  /** 期望相关性分（0..3）。 */
  score: number;
  /** 归一化注意力权重（0..1，即 score / 3）。 */
  weight: number;
  tier: "full" | "summary" | "masked";
  origChars: number;
  keptChars: number;
}


/** 独立节点大类（超越底层 7 原语，真正区分运行语义与专属配置菜单）。 */
export type NodeClassId =
  | "resource"
  | "trigger"
  | "delivery"
  | "agent"
  | "verifier"
  | "media_image"
  | "media_video"
  | "bundle_ops"
  | "knowledge"
  | "collection"
  | "script"
  | "work_terminal"
  | "work_browser"
  | "flow_loop"
  | "gate"
  | "chamber"
  | "subgraph"
  | "wiring";

/** 纯布线元件类型：线头（过线点/扇出）/ 集线器（多路排线过桥）/ 收线盒（无线接收端）/ 出线盒（无线引出端）。 */
export type WiringKind = "reroute" | "hub" | "relay_in" | "relay_out";

/** 集线器或传线盒组的单个命名线头通道。 */
export interface WiringChannelDef {
  /** 通道稳定唯一 ID（收线盒与同组出线盒通过此 ID 严格 1:1 映射）。 */
  id: string;
  /** 线头显示名称（接收端多收一个线头时自动生成，输出端同步呈现同名线头点）。 */
  label: string;
  /** 自动继承自上游端口的数据类型（决定线头颜色与类型提示）。 */
  dataType: PortDataType;
  /** 可选自定义色标。 */
  color?: string;
}

/** 纯布线元件专属配置块（编译期透明缝合为直连边，运行时零开销、零产物）。 */
export interface NodeWiringConfig {
  kind: WiringKind;
  /** 传线盒组唯一标识（relay_in 与 relay_out 通过此 ID 配对，同层画布作用域）。 */
  groupId?: string;
  /** 传线盒组名称（展示在盒体标题与配对下拉列表中，如「角色资产组」）。 */
  groupName?: string;
  /** 组色标（同组收线盒与出线盒共享统一色标，便于一眼辨认配对）。 */
  color?: string;
  /** 集线器 / 传线盒组当前承载的线头通道列表。 */
  channels?: WiringChannelDef[];
  /** 线头节点可选短标签（为空时渲染极简圆点）。 */
  note?: string;
}


/** 高级生产单元的达标配额累计循环配置（产出 N 份合规成果，不足自动回流补产）。 */
export interface QuotaLoopConfig {
  enabled: boolean;
  targetCount: number;
  maxRounds: number;
  refillPrompt?: string;
}

/** 加强验收器配置（自动 AI 验收 / 人工并排对比择优台 + 达标配额累计循环）。 */
export interface VerifierNodeConfig {
  mode?: "ai_verify" | "compare_picker";
  compareView?: "side_by_side" | "diff" | "gallery";
  selectionMode?: "single" | "multi";
  quotaLoop?: QuotaLoopConfig;
}

/** 根据原语与配置推断节点所属一等大类（100% 兼容旧图 JSON）。 */
export function resolveNodeClass(
  primitive: NodePrimitive,
  config?: Partial<NodeConfig> | null,
): NodeClassId {
  if (config?.nodeClass) return config.nodeClass;
  if (config?.wiring) return "wiring";
  if (config?.trigger) return "trigger";
  if (config?.workTerminal) return "work_terminal";
  if (config?.workBrowser) return "work_browser";
  if (config?.flowLoop) return "flow_loop";
  if (config?.collection) return "collection";
  if (config?.videoCompose) return "media_video";
  if (config?.mediaGen) {
    return config.mediaGen.kind === "video" || config.mediaGen.kind === "audio"
      ? "media_video"
      : "media_image";
  }
  if (config?.bundleOps) return "bundle_ops";
  if (config?.knowledge) return "knowledge";
  switch (primitive) {
    case "source":
      return "resource";
    case "sink":
      return "delivery";
    case "judge":
      return "verifier";
    case "script":
      return "script";
    case "gate":
      return "gate";
    case "subgraph":
      return config?.subgraph?.mode === "chamber" ? "chamber" : "subgraph";
    case "worker":
    default:
      return "agent";
  }
}

// ═══════════════════════════════════════════════════════════
// Wave 8 · 强类型多端口与异形方格布局（W8-1 / W8-3）
// ═══════════════════════════════════════════════════════════

/** 节点输入/输出端口数据类型（颜色编码与类型提示依据）。 */
/** W8-1 / W15：端口数据类型（含异构封包 bundle，用于画布强类型连线、颜色编码与多模态传输）。 */
export type PortDataType =
  | "text"
  | "image"
  | "video"
  | "audio"
  | "document"
  | "file"
  | "json"
  | "bundle"
  | "any";

/** 端口出身：declared = 节点契约声明槽；inferred = 连线自动演化生成。 */
export type PortOrigin = "declared" | "inferred";

/** 输入端口消费模式：inline = 直传正文/载荷；on_demand = 仅传轻量清单按需读取；bus_only = 室节点总线透传。 */
export type InputDeliveryMode = "inline" | "on_demand" | "bus_only";

/** 多路打包模式：single = 单路；collection = 同类合并闭包集合；packet = 异构封包透传。 */
export type PortBundleMode = "single" | "collection" | "packet";

/** 打包传输中的单条项（支持同类合并闭包 collection 与异构封包 packet 跨连线透传）。 */
export interface BundleItem {
  id: string;
  label: string;
  dataType: PortDataType;
  fromNodeUid?: string;
  fromPort?: string;
  content: string;
  attachments?: MediaAttachment[];
  delivery?: InputDeliveryMode;
}

/** W15：输入端口语义角色（必需汇合 / 可选 / 参考背景 / 修订回流）。 */
export type InputPortRole = "required" | "optional" | "context" | "feedback";

/** W15 / W29：输出端口语义角色（正常输出 / 驳回打回 / 异常兜底 / 条件路由 / 文件产物 / 控制流回环）。 */
export type OutputPortRole = "normal" | "reject" | "error" | "route" | "artifact" | "return";

export type PortRole = InputPortRole | OutputPortRole;

/** 具名输入或输出端口定义（Port-as-Source-of-Truth）。 */
export interface PortDef {
  id: string;
  label: string;
  dataType: PortDataType;
  /** W15：端口语义角色（输出端决定自动连线类型：normal/reject/error/route/artifact）。 */
  role?: PortRole;
  /** W15：当输出角色为 route 时的路由分支名（如 pass / fix / fast）。 */
  routeKey?: string;
  /** W15：端口用途说明（AI 节点运行时自动注入系统提示词）。 */
  description?: string;
  /** 是否允许同时接入多根连线（聚合为数组）。 */
  multiple?: boolean;
  optional?: boolean;
  /** 端口出身：declared = 能力契约声明；inferred = 连线自动演化生成。缺省视为 declared。 */
  origin?: PortOrigin;
  /** 输入消费方式：inline = 直传；on_demand = 按需清单；bus_only = 室节点总线透传。 */
  delivery?: InputDeliveryMode;
  /** 多路打包语义：single / collection（同类合并闭包） / packet（异构封包）。 */
  bundleMode?: PortBundleMode;
  /** 连线演化时的来源标识（便于断线自动回收与命名溯源）。 */
  inferredFrom?: string;
}

/** 节点自定义多输入 / 多输出端口声明（留空时沿用原语默认端口）。 */
export interface NodePortsConfig {
  inputs?: PortDef[];
  outputs?: PortDef[];
}

/** 方格展示形态（纯展示层，存于 layout.json）。 */
export type NodeShapeMode = "card" | "media" | "compact" | "diamond" | "circle" | "ellipse";

/** Node v2：方格坐标系白模对称联动模式。 */
export type GridSymmetryMode = "none" | "horizontal" | "vertical" | "both";
/** Node v2：45° 外角斜切方向（如 SD 卡右上切角 "tr"）。 */
export type CornerChamfer = "tl" | "tr" | "bl" | "br";
/** Node v2：端口槽位挂载边。 */
export type SocketEdgeSide = "left" | "right" | "top" | "bottom";
/** Node v2：白模方格区域语义角色。 */
export type GridCellRole = "body" | "wing" | "header";

/** Node v2：白模方格坐标系中的单个占格。 */
export interface GridCellDef {
  col: number;
  row: number;
  role: GridCellRole;
  chamfer?: CornerChamfer;
}

/** Node v2：多边形顶点坐标（以 cellSize 为单位格，支持整格或半格对齐）。 */
export interface GeometryVertex {
  x: number;
  y: number;
}

/** Node v2：锚定在白模轮廓边上的端口槽位。 */
export interface NodeSocketAnchorDef {
  portId: string;
  direction: "in" | "out";
  side: SocketEdgeSide;
  slotIndex?: number;
  /** 顶点多边形边索引（直接拖点沿外轮廓任意边停靠时持久化）。 */
  edgeIndex?: number;
  /** 锚点在该边上的归一化参数 t ∈ [0.05, 0.95]。 */
  t?: number;
}

/** Node v2：与渲染管线解耦的节点方格白模几何蓝图（纯视觉几何层，不污染执行哈希）。 */
export interface NodeGeometryBlueprint {
  version: 2;
  /** 预设起手模具标识（如 "rect" | "sd-card" | "convex-wing" | "t-cap" | "stepped-chip" | "custom" | "custom-polygon"）。 */
  moldId?: string;
  /** 几何表达模式：grid = 离散方格矩阵（默认）；polygon = 自由顶点连线闭合多边形。 */
  mode?: "grid" | "polygon";
  /** 单位格边长（px），默认 28。 */
  cellSize?: 24 | 28 | 32;
  /** 展开态占格矩阵（单连通多边形；mode="polygon" 时可为空数组）。 */
  cells: GridCellDef[];
  /** mode="polygon" 时的闭合多边形顶点环（单位：格，>= 3 个顶点，顺时针）。 */
  vertices?: GeometryVertex[];
  /** 可选收缩态占格矩阵；缺省按同基因自动塌缩。 */
  collapsedCells?: GridCellDef[];
  /** 随端口增多或主画布拉伸自动伸展的弹性列/行索引。 */
  elasticCols: number[];
  elasticRows: number[];
  /** 弹性伸展或现场拉伸时的对称联动规则。 */
  symmetry: GridSymmetryMode;
  /** 统一外轮廓圆角（px）。 */
  cornerRadius?: number;
  defaultInputSide?: SocketEdgeSide;
  defaultOutputSide?: SocketEdgeSide;
  defaultParamSocketSide?: SocketEdgeSide;
  socketAnchors?: NodeSocketAnchorDef[];
}

/** 节点端口拓扑朝向（0° 左→右 / 90° 上→下 / 180° 右→左 / 270° 下→上；文字永远正立）。 */
export type NodeOrientation = 0 | 90 | 180 | 270;

/** W14：内化系统功能格确定性操作类型（零代码、100% 确定性执行）。 */
export type SystemOpName =
  | "doc_parse"
  | "table_ops"
  | "template_merge"
  | "rule_router"
  | "http_request"
  | "file_export"
  | "state_patch";

/** 零代码黑板状态归并操作类型（供 builtin:state-reducer 与 systemOp:"state_patch" 使用）。 */
export type StatePatchOpKind = "set" | "increment" | "append" | "merge" | "trim_messages";

export interface StatePatchOpDef {
  key: string;
  op: StatePatchOpKind;
  /** 静态值、JSON 字面量或表达式（支持 "$input" / "$json.<path>" / "$blackboard.<key>"）。 */
  value?: unknown;
  /** increment 步长（默认 1）。 */
  delta?: number;
  /** trim_messages / append 最大保留条数。 */
  maxItems?: number;
}

/** script 原语的专属配置块。 */
export interface ScriptNodeConfig {
  /** W8-1/W14："command" | "js" | "python" | "system"（内化零代码系统功能格）。 */
  runtime?: "command" | "js" | "python" | "system";
  command: string;
  /** W8-1：内置 JS 或 Python 脚本源码。 */
  code?: string;
  /**
   * 工作区代码文件模块路径（相对工作区根，如 `nodes/orders.ts`、`nodes/scorer.py`）。
   * 指定后直接作为工作区真实模块执行（支持导入兄弟节点文件与 `node_modules`/`.venv` 依赖，并可在 Monaco+LSP 中直接编辑）。
   */
  entryFile?: string;
  /** 可选导出函数名（JS/TS 默认 `default` 回退 `run`；Python 指定后直接调用对应函数，缺省按脚本主入口运行）。 */
  exportName?: string;
  /** W14：当 runtime === "system" 时指定系统功能格算子与可视化表单参数。 */
  systemOp?: SystemOpName;
  systemParams?: Record<string, unknown>;
  cwd?: string;
  timeoutMs?: number;
  envAllowList?: string[];
  testFramework?: TestFrameworkName;
}

/** W29：工作终端节点五态信号。 */
export type WorkTerminalSignalState = "starting" | "sustained" | "stalled" | "exited" | "error";

export interface WorkTerminalCommandStep {
  id: string;
  label?: string;
  command: string;
  /** 仅末步可设为 true：作为常驻守护进程维持运行，不等待退出。 */
  longRunning?: boolean;
  /** 单步超时毫秒（同步步默认 120_000；longRunning 步表示就绪等待超时，默认 60_000）。 */
  timeoutMs?: number;
}

export interface WorkTerminalReadinessProbe {
  kind: "stdout_regex" | "tcp_port" | "http_ok" | "stable_ms";
  /** stdout_regex 的匹配模式（支持捕获组提取 port/url）。 */
  pattern?: string;
  /** tcp_port / http_ok 目标端口或 URL（仅限本机 127.0.0.1 / localhost）。 */
  port?: number;
  url?: string;
  /** stable_ms 持续存活毫秒（默认 2000）。 */
  stableMs?: number;
}

/** W29：工作终端节点专属配置（有序命令序列 + 常驻进程看护 + 五态信号）。 */
export interface WorkTerminalNodeConfig {
  steps: WorkTerminalCommandStep[];
  cwd?: string;
  shell?: "powershell" | "cmd" | "bash";
  envAllowList?: string[];
  readiness?: WorkTerminalReadinessProbe;
  /** 停滞判定毫秒（0 表示关闭；开启时须 >= 1000）。 */
  stallTimeoutMs?: number;
  /** 致命报错正则（stdout/stderr 命中即发射 error 信号）。 */
  errorPattern?: string;
  /** 绑定展示到顶部 TerminalDock 终端网格（默认 true）。 */
  attachToTerminalDock?: boolean;
  /** 冷重启前是否清空该节点旧缓冲。 */
  clearOnRestart?: boolean;
}

/** W29：工作浏览器节点专属配置（隐藏/标签页/独立窗 + 本地受控静态托管 / 端口监听 + 轻量 Bridge）。 */
export type WorkBrowserDisplayMode = "headless" | "dock_tab" | "standalone_window";
export type WorkBrowserSourceMode = "file_bundle" | "port_watch" | "url";
export type WorkBrowserLifecycleMode = "live_host" | "oneshot_inspect";

export interface WorkBrowserNodeConfig {
  displayMode: WorkBrowserDisplayMode;
  sourceMode: WorkBrowserSourceMode;
  /** 缺省规则：headless 默认 "oneshot_inspect"；dock_tab / standalone_window 默认 "live_host"。 */
  lifecycleMode?: WorkBrowserLifecycleMode;
  /** file_bundle 模式：入口相对路径或构建目录（须经 PathSandbox 校验；也可由上游 files 端口注入）。 */
  entryPath?: string;
  /** port_watch 模式：监听本机端口（1..65535，也可由上游 url/port 端口注入）。 */
  watchPort?: number;
  /** port_watch 模式：相对路径（默认 "/"）。 */
  watchPath?: string;
  /** url 模式：显式 http:// 或 https:// 地址。 */
  url?: string;
  /** 文件变更或上游重新投递时自动热刷新页面（默认 true）。 */
  autoReload?: boolean;
  /** Session 隔离策略（默认 "session"，独占 nodeUid partition）。 */
  cookiePolicy?: "persistent" | "session" | "incognito";
  /** 是否开启受一次性 Token 与白名单约束的同源本地 Bridge（默认 false）。 */
  enableAppBridge?: boolean;
  /** 允许页面 Bridge 读写的黑板槽位白名单。 */
  bridgeBlackboardKeys?: string[];
  /** 独立窗口初始尺寸（仅 standalone_window 模式生效）。 */
  windowSize?: { width: number; height: number; title?: string };
}

/** W29：确定性循环与回环节点配置（循环激发器 + Go Back 回环）。 */
export type FlowLoopRole = "driver" | "go_back";
export type FlowLoopMode = "for_each" | "count" | "while";

export interface FlowLoopConditionConfig {
  kind: "non_empty" | "contains" | "regex" | "equals" | "json_truthy" | "always";
  pattern?: string;
  jsonPath?: string;
  negate?: boolean;
}

export interface FlowLoopNodeConfig {
  role: FlowLoopRole;
  /** role === "driver" 时的循环驱动模式。 */
  mode?: FlowLoopMode;
  /** W30：执行模式，"serial" 为原有顺序循环（默认），"parallel_map" 为动态并行扇出。 */
  executionMode?: "serial" | "parallel_map";
  /** W30：parallel_map 并发上限（默认 4，最大 32）。 */
  maxConcurrency?: number;
  /** W30 / RT-1：parallel_map 单项失败策略（默认 "fail_fast"；"continue" 与 "collect_partial" 保留成功项）。 */
  onItemError?: "fail_fast" | "collect_partial" | "continue";
  /** RT-1：for_each 模式下可选 JSON 路径（如 "scenes" / "tasks"），从上游对象提取待迭代数组。 */
  inputJsonPath?: string;
  /** RT-1：parallel_map 单项内容哈希缓存（默认工作区自动开启；false 关闭）。 */
  memoizeItems?: boolean;
  /** RT-1：重跑时仅执行失败/变更项，复用已成功缓存项（默认 true）。 */
  retryFailedItemsOnly?: boolean;
  /** count 模式的固定次数。 */
  count?: number;
  /** while / go_back 模式的确定性条件判断（禁止调 LLM）。 */
  condition?: FlowLoopConditionConfig;
  /** 最大迭代保护上限（默认 100）。 */
  maxIterations: number;
  /** 轮间冷却毫秒（默认 0；持续监听回环须 >= 100）。 */
  cooldownMs?: number;
  /** driver 结束后如何聚合各轮 body 产出（"array_json" | "newline" | "last"）。 */
  collectMode?: "array_json" | "newline" | "last";
  /** go_back 触发 return 边时透传给目标或黑板的状态键。 */
  carryStateKey?: string;
}


/** gate 原语的专属配置块。 */
export interface GateNodeConfig {
  promptTemplate?: string;
  allowEditPayload?: boolean;
  /** W30：允许人工在审批界面直接编辑并写回的黑板状态键列表。 */
  editableStateKeys?: string[];
  options?: string[];
  /** W27：OpenUI 动态审批台模式（auto 自动检测上游 DSL 或按场景生成；dsl 使用 uiTemplate；classic 强制经典卡片）。 */
  uiMode?: "auto" | "dsl" | "classic";
  /** W27：可选 OpenUI Lang 模板，运行时将通过 $data 注入上下文事实数据。 */
  uiTemplate?: string;
}

/** W30：子图 / 室节点动态并行 Map-Reduce 扇出配置（对应 LangGraph Send）。 */
export interface SubgraphMapModeConfig {
  enabled: boolean;
  /** 并发执行上限（默认 4，上限 32）。 */
  maxConcurrency?: number;
  /** 单项出错策略：fail_fast 任一失败即终止；collect_partial / continue 保留成功项与错误摘要。 */
  onItemError?: "fail_fast" | "collect_partial" | "continue";
  /** 可选 JSON 路径（如 "tasks" / "items"），从上游 JSON 对象中提取待扇出数组。 */
  inputJsonPath?: string;
  /** RT-1：按 (item + sideInputs + targetHash) 持久化单项缓存（默认工作区自动开启；false 禁用）。 */
  memoizeItems?: boolean;
  /** RT-1：重跑时仅执行失败/新增/变更项，其余命中缓存零费用复放（默认 true）。 */
  retryFailedItemsOnly?: boolean;
}

/** subgraph 原语的专属配置块。 */
/** 图编辑提交模式：draft = 覆写草稿 graph.json 不建版本；snapshot = 递增版本号并写入不可变版本快照。 */
export type GraphCommitMode = "draft" | "snapshot";

/** 子图/室（芯片）节点配置。 */
export interface SubgraphNodeConfig {
  /** external = 引用外部图包（默认）；chamber = 内联室/芯片封装（支持任意层嵌套，无机械深度上限）。 */
  mode?: "external" | "chamber";
  targetGraphId: string;
  targetVersion?: number;
  inputMap: Record<string, string>;
  outputMap: Record<string, string>;
  /** W30：开启动态并行 Map-Reduce 模式（上游输入数组时自动并发派生 N 路子图执行并汇总）。 */
  mapMode?: SubgraphMapModeConfig;
  /** chamber 模式内联保存的局部小图拓扑（含 __chamber_in__ / __chamber_out__ 总排节点）。 */
  inlineGraph?: GraphTopologyDef;
  /** chamber 模式内部画布坐标布局（视觉层）。 */
  inlineLayout?: GraphLayoutDef;
}

/** W30：Agent 节点步态（autonomous=内置完整工具循环；single_turn=仅单次 LLM 推理，将 tool_calls 交给下游 tool-node）。 */
export type AgentStepMode = "autonomous" | "single_turn";

/** W30：节点与黑板状态槽的自动绑定配置（自动读取 messages 历史并按 Reducer 归并写回）。 */
export interface NodeStateBindingConfig {
  /** 绑定的 `messages` 黑板槽位键（如 "messages"）。 */
  messagesKey?: string;
  /** 是否自动把本节点的用户输入 / 助手输出追加到 messagesKey（默认 true）。 */
  autoAppendMessages?: boolean;
  /** 额外自动读取的状态槽键。 */
  readKeys?: string[];
  /** 将本节点主输出归并写入的黑板槽键。 */
  writeKey?: string;
}

/** W30：任意节点级 HITL 断点中断配置（对应 LangGraph interrupt_before / interrupt_after）。 */
export interface NodeInterruptConfig {
  /** 执行节点前暂停等待人工审批或改写入参。 */
  before?: boolean;
  /** 执行节点后暂停等待人工审批或改写产出再向下游投递。 */
  after?: boolean;
  /** 自定义提示文案模板（支持 {nodeUid} / {input}）。 */
  promptTemplate?: string;
  /** 允许人工直接修改载荷（默认 true）。 */
  allowEditPayload?: boolean;
  /** 允许人工一并修改的黑板状态键列表。 */
  editableStateKeys?: string[];
}

/** W30：标准工具执行节点（builtin:tool-node，对应 LangGraph ToolNode）配置。 */
export interface ToolNodeConfig {
  enabled: boolean;
  /** 放行执行的内置工具名白名单（如 read / write / edit / ls / grep / find / bash / web_search）。 */
  tools?: string[];
  /** 放行执行的 MCP 服务器 ID 列表（如 builtin-web-search）。 */
  mcpServers?: string[];
  /** 放行执行的并发 CLI 工具套件 ID 列表。 */
  cliToolKits?: string[];
  /** 放行访问的知识库与 Obsidian 式记忆仓（Vault）权限。 */
  knowledgeAccess?: NodeConfig["knowledgeAccess"];
  /** 是否并行执行同一轮多个 tool_calls（默认 true）。 */
  parallel?: boolean;
  /** 并行度上限（默认 4，最大 16）。 */
  maxConcurrency?: number;
  /** 单条工具调用报错时是否封装为 error tool message 继续回传给 LLM（默认 true）。 */
  continueOnError?: boolean;
  /** 将标准 role="tool" 结果自动归并写入的黑板 messages 槽位键。 */
  messagesKey?: string;
  /** 执行完毕后是否自动沿 return 边回流上游 LLM 节点（默认 true）。 */
  autoReturn?: boolean;
  /** 单次工具调用超时毫秒（默认 30000）。 */
  timeoutMs?: number;
}

/** v2 fan-out 配置（区别于 v1 `FanoutConfig`；RT-1 已接入有界并发扇出执行器）。 */
export interface FanoutNodeConfig {
  workerPrefabId: string;
  workerOverrides?: Partial<NodeConfig>;
  parallel?: boolean;
  /** RT-1：最大并发数（默认 4，上限 32；parallel === false 时强制为 1）。 */
  maxConcurrency?: number;
  /** RT-1：单项出错策略（默认 "fail_fast"；"continue" / "collect_partial" 保留成功项）。 */
  onItemError?: "fail_fast" | "collect_partial" | "continue";
  /** RT-1：可选 JSON 路径（如 "tasks" / "scenes"），从非 plan_json 节点输出提取数组。 */
  inputJsonPath?: string;
  /** RT-1：按内容哈希缓存单项成果以支持失败后局部重跑（默认工作区自动开启；false 禁用）。 */
  memoizeItems?: boolean;
  /** RT-1：重跑时仅执行失败/变更项（默认 true）。 */
  retryFailedItemsOnly?: boolean;
  join?: "newline" | "json";
}

/** v2 节点会话配置（区别于 v1 `SessionConfig`）。 */
export interface SessionNodeConfig {
  persistent?: boolean;
  /** 会话目录覆盖；缺省 = 槽位隔离目录。迁移自旧 `SessionConfig.path`。 */
  path?: string;
}

/** Unity [SerializeField] / ComfyUI 风格对外暴露的可调参数控件类型。 */
export type ExposedControlType =
  | "text"
  | "textarea"
  | "number"
  | "slider"
  | "select"
  | "boolean"
  | "seed";

/** 下拉选择类控件的选项项。 */
export interface ExposedControlOption {
  value: string;
  label: string;
}

/** 节点 / 预制件对外暴露的单个调值控件定义。 */
export interface ExposedControlDef {
  key: string;
  label: string;
  type: ExposedControlType;
  defaultValue?: string | number | boolean;
  description?: string;
  /** 绑定到真实 NodeConfig 字段路径（如 "mediaGen.aspectRatio"、"mediaGen.count"、"persona"、"verifier.quotaLoop.targetCount"、"thinkingLevel"），或室节点内部 "chamber:<innerUid>:<fieldPath>" */
  bindPath?: string;
  min?: number;
  max?: number;
  step?: number;
  options?: ExposedControlOption[];
  /** 是否直接在画布节点卡片上展示为 ComfyUI 风格内联调值控件（默认 true） */
  showOnCard?: boolean;
  /** Node v2：是否允许一键转为边上的输入端口槽位（默认对有 bindPath 或模板变量的微参启用）。 */
  socketable?: boolean;
  unit?: string;
}

/**
 * 节点最终运行时配置（Prefab Defaults → Variant Defaults → Instance Overrides 合成结果）。
 * 注意：这里只描述「影响执行」的字段；纯展示字段（坐标/分组/颜色）归 `GraphLayoutDef`。
 */
export type AuthorityRole = "assistant" | "commander" | "worker" | "supervisor";

/** 指挥官/助手挂载的专属 skill 引用（skill 内容由运行时注册表解析）。 */
export interface AuthoritySkillRef {
  skillId: string;
  version?: number;
  params?: Record<string, string | number | boolean>;
}

/**
 * 节点在图中的治理角色。
 * - assistant：AI 助手节点（秘书/总协调，全局，不显示辖区色，不可成为芯片成员）；
 * - commander：指挥官（编号 + 层级 + 父指挥官 + 辖区色 + skills）；
 * - worker：普通工作 agent（默认，无结构权）。
 */
export interface AuthorityConfig {
  role: AuthorityRole;
  /** 指挥官编号（如 C-01），不是“直属/子指挥”这类角色名。 */
  commanderId?: string;
  /** 层级（L1/L2…），由任务决定，深度不固定。 */
  level?: number;
  /** 上级指挥官编号；L1 为空。 */
  parentCommanderId?: string;
  /** 该节点所属的直辖指挥官（worker/验收等非指挥官节点用；用于辖区与权限计算）。 */
  ownerCommanderId?: string;
  /** 辖区标识；缺省可由 commanderId 派生。 */
  scopeId?: string;
  /** 辖区特征色（子辖区覆盖局部，但仍隶属父辖区）。 */
  color?: string;
  /** 专属 skills；assistant 节点可挂全局 skills，commander 挂辖区私有 skills。 */
  skills?: AuthoritySkillRef[];
  /** assistant 为 global；commander 为 scope。 */
  supervision?: "global" | "scope";
  /** AI 助手节点绑定的侧边栏助手会话。 */
  threadId?: string;
  threadTitle?: string;
}

/** AI 助手不能进入芯片；芯片内用监听器/控制器代理其会话能力。 */
export interface AssistantProxyConfig {
  mode: "listener" | "controller";
  /** 绑定的侧边栏助手会话。 */
  threadId?: string;
  threadTitle?: string;
}

/**
 * 独一应用专员服务节点配置（模式 4）：
 * - 画布内同 `appId` 最多存在一个专员服务节点（如全图独一「微信专员」卡），不同 `appId` 可自由共存；
 * - 运行时所有发给该节点的任务均直接路由至全局 `AppSpecialistRuntime` 同应用优先级队列，与业务节点无线派单完全同源。
 */
export interface AppSpecialistNodeConfig {
  /** 绑定的独一应用专员 ID（如 "wechat" / "netease" / "zcode" 或自定义专员 ID）。 */
  appId: string;
  /** 默认工单模式：read（默认只读安全）/ write（由专员自主安全守门）。 */
  defaultMode?: "read" | "write";
  /** 可选默认目标提示（如微信 "文件传输助手"）。 */
  targetHint?: string;
  /** 默认工单排队优先级。 */
  priority?: "high" | "normal" | "low";
}

/**
 * 共享节点属主：owner 必须是所有 sharer 的共同上级（LCA）；共享者只读/引用。
 * 这里先落图结构不变量，运行时写权限由同一 owner/LCA 校验。
 */
export interface SharedNodeConfig {
  ownerCommanderId: string;
  sharerCommanderIds: string[];
  mode?: "read" | "readwrite";
}

export interface CommanderGoalState {
  id: string;
  title: string;
  status?: "pending" | "active" | "done" | "blocked";
  note?: string;
}

export interface CommanderDiffusionAutoVerifyConfig {
  enabled: boolean;
  prefabId?: string;
  maxAutoReworks?: number;
}

/** 监督扩散与自动负载均衡策略（挂载于 CommanderNodeConfig.diffusionPolicy）。 */
export interface CommanderDiffusionPolicy {
  strategy?: "least_loaded" | "round_robin" | "ephemeral_burst";
  maxConcurrency?: number;
  backpressure?: boolean;
  autoVerify?: CommanderDiffusionAutoVerifyConfig;
}

/** 指挥官 order → goal → plan 运行时状态（持久化在节点 overrides，供会话恢复与向上报告）。 */
export interface CommanderNodeConfig {
  /** 当前收到的 order（用户/上级下达）。 */
  currentOrder?: string;
  /** order 拆解出的阶段性 goal。 */
  goals?: CommanderGoalState[];
  /** 当前 plan 面板文本。 */
  plan?: string;
  /** 向上报告；未报告不算完成。 */
  report?: string;
  /** 经验记忆库。 */
  memory?: string;
  /** 错题本。 */
  mistakeBook?: string;
  /** 运行状态：order 未完成时恢复会话继续跑。 */
  status?: "idle" | "parsing_order" | "planning" | "executing" | "reporting" | "done" | "rework";
  /** 监督扩散与自动负载均衡策略。 */
  diffusionPolicy?: CommanderDiffusionPolicy;
}

export interface NodeConfig {
  label: string;
  persona: string;
  model?: string;
  provider?: string;
  thinkingLevel?: "off" | "low" | "medium" | "high";
  maxTokens?: number;
  toolMode: ToolCapabilityMode;
  /** 工具白名单；toolMode="readonly" 时内核强制剥离写/执行工具。 */
  tools: string[];
  references: string[];
  outputContract: OutputContract;
  /** 默认 "AND"；条件合流节点用 "XOR"。 */
  joinPolicy: JoinPolicy;
  retry: RetryPolicy;
  /** 挂载的黑板槽位（避免画满屏参考线）。 */
  blackboardReads: string[];
  blackboardWrites: string[];
  /** 写文件节点是否允许并行时开启独立 Git Worktree。 */
  workspaceIsolation: "shared" | "worktree";
  /** 节点执行前是否自动拍 Git 私有快照（默认：readwrite=true, readonly=false）。 */
  snapshotBeforeRun: boolean;
  /** 显式一等节点大类（缺省由 resolveNodeClass 自动推断，100% 向后兼容）。 */
  nodeClass?: NodeClassId;
  /** 可选配置块（按节点大类生效）。 */
  source?: SourceNodeConfig;
  /** W28：一等画布触发器节点配置（定时调度 / 文件监听 / 本地 Webhook）。 */
  trigger?: NodeTriggerConfig;
  sink?: SinkNodeConfig;
  script?: ScriptNodeConfig;
  /** W29：工作终端节点配置（有序命令序列 + 常驻进程看护 + 五态信号）。 */
  workTerminal?: WorkTerminalNodeConfig;
  /** W29：工作浏览器节点配置（三态显示 + 本地静态托管 / 端口监听 + 轻量 Bridge）。 */
  workBrowser?: WorkBrowserNodeConfig;
  /** W29：确定性循环激发器 / Go Back 回环节点配置。 */
  flowLoop?: FlowLoopNodeConfig;
  gate?: GateNodeConfig;
  subgraph?: SubgraphNodeConfig;
  mediaGen?: MediaGenNodeConfig;
  /** 本地 FFmpeg 确定性视频合成节点配置（builtin:media-video-compose）。 */
  videoCompose?: VideoComposeConfig;
  bundleOps?: BundleOpsNodeConfig;
  knowledge?: KnowledgeNodeConfig;
  /** 集合节点：资源栏/文件夹/相册/文档篮/产物篮。 */
  collection?: CollectionConfig;
  verifier?: VerifierNodeConfig;
  wiring?: NodeWiringConfig;
  fanout?: FanoutNodeConfig;
  session?: SessionNodeConfig;
  /** W7-2：本节点被授权的外部资源挂载（运行时透传给执行器）。 */
  mountGrants?: NodeMountGrant[];
  /** W8-1：自定义强类型多输入/多输出端口声明。 */
  ports?: NodePortsConfig;
  /** W14：本节点额外授权挂载的 MCP 服务器 ID 列表（来自全局工具与 MCP 仓库）。 */
  mcpServers?: string[];
  /** 本节点额外授权并发挂载的 CLI 应用工具套件 ID 列表（来自全局工具仓库 CLI 分类）。 */
  cliToolKits?: string[];
  /** 节点级全局记忆仓库（Vault）与知识图书馆（KB）工具套件访问策略（缺省跟随 toolMode）。 */
  knowledgeAccess?: NodeKnowledgeAccessConfig;
  /** 长期只读文件柜。稳定 ID，不触发工作流，不授予全馆权限。 */
  cabinetMounts?: string[];
  /**
   * W20：planner 专用载体路径（工作区相对路径）。
   * 设置后执行器挂载 `submit_spec` 工具：一次调用同时原子落盘载体并登记 plan，消除 plan/载体双源漂移。
   */
  specCarrierPath?: string;
  /** Unity [SerializeField] / ComfyUI 风格对外暴露的可调参数控件清单。 */
  exposedControls?: ExposedControlDef[];
  /** 节点级调值参数实例值（key → 标量值，与 Prefab defaults.paramValues 按键浅合并）。 */
  paramValues?: Record<string, string | number | boolean>;
  /** Node v2：已由微参控件转为输入端口槽位的参数 key 清单（支持从上游连线动态喂值）。 */
  socketizedParams?: string[];
  /** 节点级 AI 工具提示词覆写（key 为内置工具 ID 或 `mcp__<server>__<tool>`；仅影响发给 LLM 的工具描述，不混入人类注释）。 */
  toolPromptOverrides?: Record<string, string>;
  /** 节点级内置浏览器控制策略（仅当节点授权 browser_* 工具时生效）。 */
  browser?: BrowserNodeConfig;
  /** 节点级内置电脑控制护栏（仅当节点授权 desktop_* 工具时生效）。 */
  desktop?: DesktopNodeConfig;
  /** 治理角色（AI 助手 / 指挥官 / 普通 worker）与专属 skills。 */
  authority?: AuthorityConfig;
  /** AI 助手代理（监听器/控制器）：用于芯片内承接 AI 助手能力。 */
  assistantProxy?: AssistantProxyConfig;
  /** 独一应用专员服务节点绑定（模式 4：画布内按 appId 独一，直接路由至全局专员工单队列）。 */
  appSpecialist?: AppSpecialistNodeConfig;
  /** System One 校准决策模型门控配置（支持单选 Choice 与稀疏多路并行激活 Sparse Noul）。 */
  decisionGate?: DecisionGateConfig;
  /** System One 注意力汇聚配置（多路入边按相关性动态分配原文/摘要/屏蔽）。 */
  attentionJoin?: AttentionJoinConfig;
  /** 指挥官 order/goal/plan/report/memory 运行时状态。 */
  commander?: CommanderNodeConfig;
  /** 共享节点属主与共享者（owner 必须是所有共享者的 LCA）。 */
  sharedNode?: SharedNodeConfig;
  /** W30：Agent 执行步态（autonomous 默认全自动 / single_turn 单步输出 tool_calls）。 */
  stepMode?: AgentStepMode;
  /** W30：黑板状态槽自动绑定（messages 上下文自动读取与 Reducer 归并）。 */
  stateBinding?: NodeStateBindingConfig;
  /** W30：任意节点级 HITL 断点中断（interrupt.before / interrupt.after）。 */
  interrupt?: NodeInterruptConfig;
  /** W30：标准工具执行节点（builtin:tool-node）配置。 */
  toolNode?: ToolNodeConfig;
  /** Route B Stage 1：外部 CLI Agent 运行时配置（builtin:agent-codex / Claude / ACP）。 */
  externalAgent?: ExternalAgentRuntimeConfig;
  /** Route B Stage 1：0-LLM 确定性 MCP 单工具节点配置（builtin:mcp-tool-node）。 */
  mcpToolNode?: McpToolNodeConfig;
}

