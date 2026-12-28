/** Workbench 前端本地视图模型（不反向依赖后端包，避免把 Node 代码打进 bundle）。 */
import type { CalciteUiArtifact, VerdictItemDecision } from "@calcite/openui";
import type { ModelClassificationView } from "./lib/model-classification.ts";
import type { ExposedControlDef, NodeGeometryBlueprint } from "./types/node-geometry-types.ts";
export type { CalciteUiArtifact, VerdictItemDecision };
export type Primitive = "source" | "worker" | "judge" | "script" | "gate" | "sink" | "subgraph";
export type ExecMode = "active" | "bypass" | "mute";
export type EdgeKind = "required" | "optional" | "conditional" | "reject" | "error" | "return";
export type StaleStatus = "fresh" | "stale" | "empty" | "pinned" | "muted" | "bypassed";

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
export type PortOrigin = "declared" | "inferred";
export type InputDeliveryMode = "inline" | "on_demand" | "bus_only";
export type PortBundleMode = "single" | "collection" | "packet";
export type InputPortRole = "required" | "optional" | "context" | "feedback";
export type OutputPortRole = "normal" | "reject" | "error" | "route" | "artifact" | "return";
export type PortRole = InputPortRole | OutputPortRole;

export interface PortDef {
  id: string;
  label: string;
  dataType: PortDataType;
  role?: PortRole;
  routeKey?: string;
  description?: string;
  multiple?: boolean;
  optional?: boolean;
  origin?: PortOrigin;
  delivery?: InputDeliveryMode;
  bundleMode?: PortBundleMode;
  inferredFrom?: string;
}
export interface NodePortsConfig {
  inputs?: PortDef[];
  outputs?: PortDef[];
}
export type NodeShapeMode = "card" | "media" | "compact" | "diamond" | "circle" | "ellipse";
export type NodeOrientation = 0 | 90 | 180 | 270;
export type {
  CornerChamfer,
  ExposedControlDef,
  ExposedControlOption,
  ExposedControlType,
  GeometryVertex,
  GridCellDef,
  GridCellRole,
  GridSymmetryMode,
  NodeGeometryBlueprint,
  NodeRailConfig,
  NodeSocketAnchorDef,
  PortOverflowMode,
  SocketEdgeSide,
} from "./types/node-geometry-types.ts";

export type AuthorityRole = "assistant" | "commander" | "worker" | "supervisor";

export interface AuthoritySkillRef {
  skillId: string;
  version?: number;
  params?: Record<string, string | number | boolean>;
}

export interface AuthorityConfig {
  role: AuthorityRole;
  commanderId?: string;
  level?: number;
  parentCommanderId?: string;
  /** 非指挥官节点所属的直辖指挥官，用于辖区/权限计算。 */
  ownerCommanderId?: string;
  scopeId?: string;
  color?: string;
  skills?: AuthoritySkillRef[];
  supervision?: "global" | "scope";
  threadId?: string;
  threadTitle?: string;
}

/** AI 助手不能进入芯片；芯片内用监听器/控制器代理其会话能力。 */
export interface AssistantProxyConfig {
  mode: "listener" | "controller";
  threadId?: string;
  threadTitle?: string;
}

/** 独一应用专员服务节点绑定配置（模式 4）。 */
export interface AppSpecialistNodeConfig {
  appId: string;
  defaultMode?: "read" | "write";
  targetHint?: string;
  priority?: "high" | "normal" | "low";
}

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

export interface CommanderNodeConfig {
  currentOrder?: string;
  goals?: CommanderGoalState[];
  plan?: string;
  report?: string;
  memory?: string;
  mistakeBook?: string;
  status?: "idle" | "parsing_order" | "planning" | "executing" | "reporting" | "done" | "rework";
}

/** System One 校准决策模型提供商（与 @calcite/contract 严格对齐）。 */
export type DecisionGateProviderKind = "auto" | "google" | "openrouter" | "ollama" | "llm_fallback";

/** 决策门控路由模式：互斥单选 vs 神经网络式稀疏多路激活。 */
export type DecisionGateMode = "choice" | "sparse_noul";

/** 节点级 System One 决策门控配置（用于路由官 / 神经门控分类分支激活）。 */
export interface DecisionGateConfig {
  enabled: boolean;
  mode: DecisionGateMode;
  provider?: DecisionGateProviderKind;
  model?: string;
  threshold?: number;
  topK?: number;
  minConfidence?: number;
  fallbackRoute?: string;
  instructions?: string;
  branchCriteria?: Record<string, string>;
}

/** 节点级 System One 注意力汇聚配置（与 @calcite/contract 严格对齐）。 */
export interface AttentionJoinConfig {
  enabled: boolean;
  provider?: DecisionGateProviderKind;
  model?: string;
  query?: string;
  highThreshold?: number;
  midThreshold?: number;
  summaryMaxChars?: number;
  keepTopOne?: boolean;
}

import type {
  AgentStepMode,
  KnowledgeNodeConfig,
  NodeInterruptConfig,
  NodeMountGrant,
  NodeStateBindingConfig,
  SubgraphMapModeConfig,
  ToolNodeConfig,
  VerifierNodeConfig,
} from "./types-graph-agent.ts";
export * from "./types-graph-agent.ts";

export interface NodeConfig {
  label: string;
  persona: string;
  model?: string;
  provider?: string;
  toolMode: "readonly" | "readwrite" | "custom" | "none";
  tools: string[];
  references: string[];
  outputContract: { mode: string; toolName?: string; acceptance?: string[]; routes?: string[] };
  joinPolicy: "AND" | "XOR" | "ANY";
  retry: { maxAttempts: number; backoffMs: number; retryOn: string[] };
  blackboardReads: string[];
  blackboardWrites: string[];
  workspaceIsolation: "shared" | "worktree";
  snapshotBeforeRun: boolean;
  /** 节点大类（与后端 @calcite/contract NodeClassId 对齐）。 */
  nodeClass?: NodeClassId;
  /** Wave 7：source / sink / 挂载权限增量字段（全向后兼容）。 */
  source?: SourceNodeConfig;
  sink?: SinkNodeConfig;
  mediaGen?: MediaGenNodeConfig;
  bundleOps?: BundleOpsNodeConfig;
  knowledge?: KnowledgeNodeConfig;
  collection?: CollectionConfig;
  verifier?: VerifierNodeConfig;
  wiring?: NodeWiringConfig;
  mountGrants?: NodeMountGrant[];
  gate?: { promptTemplate?: string; allowEditPayload?: boolean; options?: string[] };
  script?: {
    runtime?: "command" | "js" | "python" | "system";
    command: string;
    code?: string;
    systemOp?: "doc_parse" | "table_ops" | "template_merge" | "rule_router" | "http_request" | "file_export";
    systemParams?: Record<string, unknown>;
    timeoutMs?: number;
    testFramework?: string;
  };
  workTerminal?: Record<string, unknown>; workBrowser?: Record<string, unknown>; flowLoop?: Record<string, unknown>;
  subgraph?: {
    mode?: "external" | "chamber";
    targetGraphId: string;
    targetVersion?: number;
    inputVersion?: number;
    inputMap: Record<string, string>;
    outputMap: Record<string, string>;
    mapMode?: SubgraphMapModeConfig;
    inlineGraph?: Topology;
    inlineLayout?: Layout;
  };
  /** Wave 8：自定义强类型多输入/多输出端口声明。 */
  ports?: NodePortsConfig;
  /** Wave 14：节点级额外挂载的 MCP 服务器 ID 列表。 */
  mcpServers?: string[];
  /** 节点级并发挂载的 CLI 应用工具套件 ID 列表。 */
  cliToolKits?: string[];
  /** 节点级全局记忆仓库（Vault）与知识图书馆（KB）工具套件访问策略。 */
  knowledgeAccess?: NodeKnowledgeAccessConfig;
  /** 长期只读文件柜。稳定 ID，不触发工作流，不授予全馆权限。 */
  cabinetMounts?: string[];
  /** Unity [SerializeField] / ComfyUI 风格对外暴露的可调参数控件清单。 */
  exposedControls?: ExposedControlDef[];
  /** 节点级调值参数实例值（key → 标量值）。 */
  paramValues?: Record<string, string | number | boolean>;
  /** Node v2：已由微参控件转为输入端口槽位的参数 key 清单。 */
  socketizedParams?: string[];
  /** 节点级 AI 工具提示词覆写（key 为内置工具 ID 或 `mcp__<server>__<tool>`）。 */
  toolPromptOverrides?: Record<string, string>;
  /** 节点级内置浏览器控制策略。 */
  browser?: BrowserNodeConfig;
  /** 节点级内置电脑控制护栏策略。 */
  desktop?: DesktopNodeConfig;
  /** 治理角色（AI 助手 / 指挥官 / worker）与专属 skills。 */
  authority?: AuthorityConfig;
  /** AI 助手代理（监听器/控制器）。 */
  assistantProxy?: AssistantProxyConfig;
  /** 独一应用专员服务节点绑定（模式 4）。 */
  appSpecialist?: AppSpecialistNodeConfig;
  /** 指挥官 order/goal/plan/report/memory 运行时状态。 */
  commander?: CommanderNodeConfig;
  /** 共享节点属主与共享者（owner 必须是所有共享者的 LCA）。 */
  sharedNode?: SharedNodeConfig;
  /** 节点级 System One 神经门控路由 / 分类分支激活配置。 */
  decisionGate?: DecisionGateConfig;
  /** 节点级 System One 注意力汇聚配置（>=2 条入边时按相关性保留原文 / 压摘要 / 屏蔽噪声）。 */
  attentionJoin?: AttentionJoinConfig;
  /** Wave 28：画布一等触发器节点配置（定时调度 / 文件监听 / 本地 Webhook）。 */
  trigger?: NodeTriggerConfig;
  /** Wave 30：LangGraph 级图 Agent 步态 / 状态绑定 / 节点断点中断 / ToolNode。 */
  stepMode?: AgentStepMode;
  stateBinding?: NodeStateBindingConfig;
  interrupt?: NodeInterruptConfig;
  toolNode?: ToolNodeConfig;
}

export type ToolRiskLevel = "readonly" | "write" | "exec" | "browser" | "system";
export type ToolCategory =
  | "file"
  | "exec"
  | "office"
  | "vault"
  | "knowledge"
  | "graph"
  | "human"
  | "browser"
  | "desktop";

export type NodeKnowledgeAccessMode = "readwrite" | "readonly" | "off";

export interface NodeKnowledgeAccessConfig {
  vault?: NodeKnowledgeAccessMode;
  knowledgeLibrary?: NodeKnowledgeAccessMode;
}

export interface ToolHumanAnnotation {
  summary: string;
  summaryEn?: string;
  notes?: string;
  riskLevel: ToolRiskLevel;
  examples?: string[];
}

export interface ToolMetadataOverride {
  humanNote?: string;
  aiPrompt?: string;
}

export interface DesktopControlSettings {
  enabled: boolean;
  defaultWindowScope?: string;
  defaultMaxSteps: number;
  captureEveryStep: boolean;
  killSwitchHint?: string;
  executionVisibility?: "background_preferred" | "foreground_hud" | "foreground_confirm";
  pauseOnUserMouseMove?: boolean;
  multiInstance?: {
    enabled: boolean;
    maxConcurrentInstances: number;
    isolationMode: "shared_desktop" | "isolated_windows" | "virtual_desktop";
    autoCleanupTestWindows: boolean;
  };
}

export interface DesktopControlStatus {
  platform: string;
  supported: boolean;
  enabled: boolean;
  emergencyStopped: boolean;
  emergencyStopReason?: string;
  activeWindowScope?: string;
  killSwitchHint: string;
}

export interface BrowserNodeConfig {
  startUrl?: string;
  allowedDomains?: string[];
  blockedDomains?: string[];
  requireHumanOnSensitive?: boolean;
  autoScreenshot?: boolean;
}

export interface DesktopNodeConfig {
  windowScope?: string;
  maxSteps?: number;
  captureEveryStep?: boolean;
  allowLaunchApp?: boolean;
}

export interface WebSourceSnapshot {
  url: string;
  finalUrl?: string;
  title: string;
  markdown: string;
  excerpt?: string;
  links?: Array<{ text: string; href: string }>;
  fetchedAt: number;
  fetchModeUsed: "fast" | "browser";
  statusCode?: number;
  screenshotUri?: string;
  faviconUrl?: string;
  charCount?: number;
}

export interface WebSourceConfig {
  url: string;
  fetchMode?: "fast" | "browser";
  refreshPolicy?: "cached" | "always";
  waitSelector?: string;
  maxChars?: number;
  includeScreenshot?: boolean;
  cachedSnapshot?: WebSourceSnapshot;
}

export interface McpToolInfo {
  name: string;
  description?: string;
  humanNote?: string;
  aiPromptOverride?: string;
  effectiveAiPrompt?: string;
  estimatedTokens?: number;
}

export type WebSearchProviderPreset = "tavily" | "brave" | "serper" | "exa" | "custom";
export type WebSearchAuthMode = "auto" | "bearer" | "body_api_key" | "header";
export type BuiltinMcpKind = "web_search";

export interface WebSearchMcpConfig {
  provider: WebSearchProviderPreset;
  endpoint: string;
  apiKey?: string;
  apiKeyMask?: string;
  hasApiKey?: boolean;
  clearApiKey?: boolean;
  authMode?: WebSearchAuthMode;
  authHeaderName?: string;
  defaultMaxResults?: number;
  searchDepth?: "basic" | "advanced";
  includeAnswer?: boolean;
  timeoutMs?: number;
  headers?: Record<string, string>;
}

export interface McpServerConfig {
  id: string;
  name: string;
  transport: "stdio" | "http" | "sse" | "builtin";
  builtinKind?: BuiltinMcpKind;
  webSearch?: WebSearchMcpConfig;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  description?: string;
  humanNote?: string;
  toolOverrides?: Record<string, ToolMetadataOverride>;
  enabled: boolean;
  cachedTools?: McpToolInfo[];
  lastCheckedAt?: number;
  lastStatus?: "ok" | "error";
  lastError?: string;
}

export interface CliToolCommandSpec {
  name: string;
  description?: string;
  subcommandArgs?: string[];
  usage?: string;
  readOnly?: boolean;
  humanNote?: string;
  aiPromptOverride?: string;
  effectiveAiPrompt?: string;
  estimatedTokens?: number;
}

export interface CliToolKitConfig {
  id: string;
  name: string;
  category?: string;
  command: string;
  baseArgs?: string[];
  cwd?: string;
  env?: Record<string, string>;
  appPath?: string;
  description?: string;
  humanNote?: string;
  skillPrompt?: string;
  jsonFlag?: string;
  timeoutMs?: number;
  forbiddenArgs?: string[];
  allowFreeArgs?: boolean;
  commands?: CliToolCommandSpec[];
  toolOverrides?: Record<string, ToolMetadataOverride>;
  source?: "manual" | "assistant" | "cli-anything";
  enabled: boolean;
  lastCheckedAt?: number;
  lastStatus?: "ok" | "error";
  lastVersion?: string;
  lastHelpExcerpt?: string;
  lastError?: string;
}

export interface OfficeSlideObject {
  shapePath: string[];
  kind: "title" | "text" | "picture" | "shape" | "table" | "chart" | "group" | "other";
  name: string;
  text?: string;
  bounds?: readonly [number, number, number, number];
  previewKey?: string;
  order: number;
}

export interface OfficeSlideTextBlock {
  id: string;
  kind: "title" | "body" | "notes";
  text: string;
  shapePath?: string[];
}

export interface ParsedOfficeDocResult {
  kind: "pdf" | "docx" | "doc" | "odt" | "rtf" | "pptx" | "xlsx" | "csv" | "epub" | "ebook";
  title: string;
  markdown: string;
  uri?: string;
  absPath?: string;
  sourceExt?: string;
  readOnlyReason?: string;
  bookMeta?: {
    author?: string;
    language?: string;
    publisher?: string;
    drmProtected?: boolean;
  };
  pages?: Array<{
    index: number;
    title?: string;
    text: string;
    notes?: string;
    part?: string;
    displayIndex?: number;
    blocks?: OfficeSlideTextBlock[];
    objects?: OfficeSlideObject[];
    warnings?: string[];
  }>;
  sheets?: Array<{ name: string; headers: string[]; rows: string[][] }>;
  meta: {
    sizeBytes: number;
    pageCount?: number;
    sheetCount?: number;
    rowCount?: number;
    wordCount: number;
  };
}

export interface NodeInstance {
  uid: string;
  prefabId?: string;
  primitive: Primitive;
  overrides: Partial<NodeConfig>;
  lifecycle: "active" | "archived";
  execMode: ExecMode;
  syncedPrefabVersion?: number;
}

export interface EdgeDef {
  id: string;
  from: string;
  to: string;
  fromPort?: string;
  toPort?: string;
  kind: EdgeKind;
  conditionRoute?: string;
  label?: string;
  enabled: boolean;
  returnPolicy?: { resetMode: "warm" | "cold"; maxIterations?: number; cooldownMs?: number; continuous?: boolean };
}

export interface Topology {
  schemaVersion: 2;
  id: string;
  name: string;
  description?: string;
  profileTags: string[];
  version: number;
  maxLoopCount: number;
  blackboard: Record<string, { key: string; title: string; valueType: string; reducer?: "replace" | "append" | "append_by_id" | "merge_shallow"; initialValue?: unknown; persistAcrossRuns?: boolean }>;
  nodes: Record<string, NodeInstance>;
  edges: Record<string, EdgeDef>;
}

export type PrefabAssetKind = "node" | "chamber" | "pack";

export interface PrefabPresentationDefaults {
  w?: number;
  h?: number;
  shape?: NodeShapeMode;
  orientation?: NodeOrientation;
  accentColor?: string;
  surfaceColor?: string;
  borderRadius?: number;
  showPortLabels?: boolean;
  aspectRatio?: string;
  cardSections?: string[];
  geometry?: NodeGeometryBlueprint;
}

export interface PrefabPackNodeDef {
  localId: string;
  prefabId?: string;
  primitive: Primitive;
  overrides: Partial<NodeConfig>;
  layout: Partial<LayoutEntry> & { x: number; y: number };
}

export interface PrefabPackEdgeDef {
  fromLocalId: string;
  toLocalId: string;
  fromPort?: string;
  toPort?: string;
  kind: EdgeKind;
  conditionRoute?: string;
  label?: string;
}

export interface PrefabPackDef {
  nodes: PrefabPackNodeDef[];
  edges: PrefabPackEdgeDef[];
}

export interface Prefab {
  id: string;
  name: string;
  description: string;
  category: string;
  icon: string;
  primitive: Primitive;
  extendsPrefabId?: string;
  version: number;
  defaults: Partial<NodeConfig>;
  builtin?: boolean;
  assetKind?: PrefabAssetKind;
  presentation?: PrefabPresentationDefaults;
  pack?: PrefabPackDef;
  archived?: boolean;
  annotation?: { summary?: string; notes?: string; tags?: string[] };
  aiPrompt?: string;
  canonical?: { nameEn: string; descriptionEn: string; usageHintEn?: string };
}

export interface GraphSummary {
  graphId: string;
  name: string;
  description?: string;
  profileTags: string[];
  version: number;
  updatedAt?: number;
}

export interface LayoutEntry {
  x: number;
  y: number;
  w: number;
  h: number;
  shape?: NodeShapeMode;
  orientation?: NodeOrientation;
  mediaRotation?: NodeOrientation;
  aspectRatio?: string;
  accentColor?: string;
  surfaceColor?: string;
  borderRadius?: number;
  showPortLabels?: boolean;
  /** 实例级卡片展示模块覆写（未设置时自动继承预制件 presentation.cardSections）。 */
  cardSections?: string[];
  /** 是否在画布上手动调整过尺寸（false 时自动跟随预制件默认宽高同步更新）。 */
  sizeCustomized?: boolean;
  /** ComfyUI 风格单行折叠态（保留端口手柄与标题，收起卡片主体）。 */
  collapsed?: boolean;
  /** Node v2：实例级白模几何蓝图覆写。 */
  geometry?: NodeGeometryBlueprint;
  /** Node v2：主画布现场手动拉伸产生的弹性格数增量。 */
  gridResizeDelta?: { cols?: number; rows?: number };
}
export interface Viewport { tx: number; ty: number; scale: number }
export interface Layout {
  schemaVersion: 1;
  graphId: string;
  nodes: Record<string, LayoutEntry>;
  groups?: Record<string, { id: string; label: string; rect: { x: number; y: number; w: number; h: number }; color?: string }>;
  viewport?: Viewport;
}

export type TraceNodeRole =
  | "focus"
  | "root_cause"
  | "upstream_chain"
  | "downstream_affected"
  | "pin_boundary"
  | "muted_boundary";

export type ImpactNodeRole = "rerun" | "reuse" | "pin_guard" | "muted";

/** 与后端 RuntimeEvent 同构的前端只读事件（Store/时间轴消费）。 */
export interface RuntimeEvent {
  seq: number;
  type: string;
  nodeId?: string;
  edgeId?: string;
  timestamp?: number;
  data?: Record<string, unknown>;
  /** Wave 3：内存直推的瞬时事件（node_stream_delta / tool_call_*），绝不进入持久化 seq 轴。 */
  ephemeral?: boolean;
}

export interface StaleReason {
  code: string;
  sourceId?: string;
  detail: string;
}

export interface StaleState {
  nodeUid: string;
  status: StaleStatus;
  latestEntry?: number;
  reasons: StaleReason[];
}

export interface SlotMeta {
  nodeUid: string;
  latestEntry?: number;
  entryCount: number;
  pin?: { pinned: boolean; pinnedAt: number; sourceEntry?: number; note?: string };
  latestRecord?: SlotEntry;
}

export interface SlotEntry {
  entry: number;
  status: string;
  timestamp: number;
  inputsByEdge: Record<string, { fromNodeUid: string; fromEntry: number; edgeKind: string; content: string }>;
  output: { content: string; verdict?: string; route?: string; reason?: string; error?: string; attachments?: MediaAttachment[]; plan?: string[]; spec?: Record<string, unknown>; conditions?: Array<{ criterion: string; met: boolean | "unverifiable"; evidenceRef?: string }>; uiArtifact?: CalciteUiArtifact };
  uiArtifact?: CalciteUiArtifact;
  cost?: { inputTokens: number; outputTokens: number; cacheReadTokens: number; estimatedUsd: number; durationMs: number; model: string };
  assurance: "recorded" | "correlated" | "attested";
  toolTraceIds: string[];
  artifactRefs?: Array<{ path: string; version: number; producerNodeUid: string }>;
  workspaceSnapBefore?: string;
  workspaceSnapAfter?: string;
}

export interface Diagnostic {
  code: string;
  severity: "error" | "warning";
  message: string;
  nodeId?: string;
  edgeId?: string;
}

export interface RunNode {
  nodeUid: string;
  status: "idle" | "pruned" | "skipped" | "running" | "sustained" | "waiting" | "complete" | "failed";
  serviceMeta?: Record<string, unknown>;
  lastVerdict?: "PASS" | "REJECT";
  lastRoutes?: string[];
  lastRouteScores?: Record<string, number>;
  lastDecisionConfidence?: number;
  lastAttentionScores?: Record<string, {
    edgeId: string;
    fromNodeUid: string;
    fromLabel: string;
    score: number;
    weight: number;
    tier: "full" | "summary" | "masked";
    origChars: number;
    keptChars: number;
  }>;
  latestEntry?: number;
  assurance?: string;
  costUsd?: number;
  staleStatus?: StaleStatus;
  error?: string;
}

export type RunViewNode = RunNode;

export type RunKind = "production" | "trial" | "chamber_test";

export type RunStatus =
  | "pending"
  | "running"
  | "paused"
  | "waiting"
  | "completed"
  | "failed"
  | "blocked"
  | "interrupted"
  | "cancelled";

export type RunFinalReason =
  | "ok"
  | "stopped_by_user"
  | "node_failed"
  | "blocked_no_ready"
  | "blocked_no_sink_output"
  | "cancelled"
  | "budget_exceeded"
  | "daemon_restart";

export type DiagnosticRecoveryAction =
  | "open_settings_model"
  | "open_settings_tools"
  | "open_node_inspector"
  | "open_browser_dock"
  | "focus_failed_node"
  | "open_console"
  | "retry_from_node"
  | "reload_graph";

export interface StructuredErrorInfo {
  code: string;
  source?: {
    graphId?: string;
    chamberPath?: string[];
    nodeUid?: string;
    nodeLabel?: string;
    innerRunId?: string;
    innerNodeUid?: string;
    innerNodeLabel?: string;
    toolName?: string;
    field?: string;
  };
  userMessage: string;
  userMessageEn?: string;
  recovery?: {
    action: DiagnosticRecoveryAction;
    label: string;
    labelEn?: string;
    targetNodeUid?: string;
  };
  rawDetail?: string;
}

export interface RunView {
  derived: true;
  runId: string;
  asOfSeq: number;
  graphId: string;
  branchId: string;
  goal: { text: string; source: "user_supplied" | "graph_source" | "context_file" | "environment" | "unknown"; derivedFrom?: string };
  status: RunStatus;
  finalReason?: RunFinalReason;
  activeServices?: string[];
  inputs: Array<{ nodeUid: string; entry: number; content: string }>;
  nodes: RunNode[];
  decisions: Array<{ nodeUid: string; entry: number; verdict?: string; route?: string; reason?: string }>;
  acceptance: {
    declared: string[];
    checked: Array<{ criterion: string; met: boolean | "unverifiable"; evidenceRef?: string }>;
    unverifiable: string[];
    sinkArtifacts?: string[];
    missingSink?: string[];
  };
  assurance: string;
  costSummary: { totalUsd: number; totalTokens: number; byNode: Record<string, unknown> };
  artifacts: Array<{ path: string; version: number; producerNodeUid: string }>;
  /** W2-5：asOfSeq 投影时由 blackboard_written 事件重建的黑板切片。 */
  blackboardAtSeq?: Record<string, { value: unknown; version: number; updatedBy?: string }>;
  lastError?: string;
  lastDiagnostic?: StructuredErrorInfo;
  runKind?: RunKind;
  targetMode?: string;
  chamberPath?: string[];
  chamberGraphId?: string;
  chamberTest?: boolean;
  parentRun?: { runId: string; nodeUid: string };
  rootGraphId?: string;
}

export interface Branch {
  id: string;
  name: string;
  parentBranchId?: string;
  forkedAtNodeUid?: string;
  forkedAtEntry?: number;
  createdAt: number;
  description?: string;
}

export interface GateRequest {
  id: string;
  graphId: string;
  runId: string;
  branchId: string;
  nodeUid: string;
  prompt: string;
  currentPayload: string;
  options?: string[];
  allowEditPayload: boolean;
  uiArtifact?: CalciteUiArtifact;
  requestedAt: number;
  status?: string;
}

export interface BlackboardEntry { value: unknown; version: number; updatedBy?: string; updatedAt?: number }

export interface CopilotProposal {
  id: string;
  summary: string;
  ops: Array<Record<string, unknown>>;
  diagnostics: Diagnostic[];
  suggestedPrefabs?: Prefab[];
}

export interface RunSummary {
  runId: string;
  graphId: string;
  goal: string;
  status: string;
  costUsd?: number;
  createdAt?: number;
  updatedAt: number;
  lastError?: string;
  lastDiagnostic?: StructuredErrorInfo;
  runKind?: RunKind;
  targetMode?: string;
  chamberPath?: string[];
  chamberGraphId?: string;
  chamberTest?: boolean;
  parentRun?: { runId: string; nodeUid: string };
  rootGraphId?: string;
}

export interface ArtifactSummary {
  path: string;
  version: number;
  producerNodeUid: string;
  updatedAt: number;
  size: number;
}

export interface GraphApplyResult {
  ok: boolean;
  version?: number;
  graph?: Topology;
  warnings?: Diagnostic[];
  code?: 409 | 422;
  baseVersion?: number;
  currentVersion?: number;
  diagnostics?: Diagnostic[];
  message?: string;
  deduplicated?: boolean;
  restoredFrom?: number;
}

// ═══════════════════════════════════════════════════════════════════════
// Wave 3 · W3-1 Provider / Model（前端仅镜像脱敏摘要，绝不含明文 Key）
// ═══════════════════════════════════════════════════════════════════════

export type CustomProviderApi =
  | "openai-completions"
  | "openai-responses"
  | "anthropic-messages"
  | "google-generative-ai";

export interface CustomModelInput {
  id: string;
  name?: string;
  reasoning?: boolean;
  /** 默认 128000。 */
  contextWindow?: number;
  /** 默认 8192。 */
  maxTokens?: number;
  inputCostPerMillion?: number;
  outputCostPerMillion?: number;
  cacheReadCostPerMillion?: number;
}

export interface UpsertCustomProviderInput {
  providerId: string;
  name: string;
  api: CustomProviderApi;
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  models: CustomModelInput[];
}

export interface ProviderSummary {
  id: string;
  name: string;
  kind: "builtin" | "custom";
  api?: string;
  baseUrl?: string;
  configured: boolean;
  authSource?: "stored" | "runtime" | "environment" | "fallback" | "models_json_key" | "models_json_command";
  authType?: "api_key" | "oauth";
  supportsApiKey?: boolean;
  supportsOAuth?: boolean;
  oauthLabel?: string;
  isSubscription?: boolean;
  accountHint?: string;
  /** 脱敏预览，如 "sk-a***9f2a"；后端绝不返回明文 Key。 */
  keyMask?: string;
  modelCount: number;
  enabledModelIds: string[];
  sampleModelIds?: string[];
  defaultModelId?: string;
  /** 首屏渐进披露默认展示的热门厂商。 */
  featured?: boolean;
}

export interface ModelCatalogItem {
  providerId: string;
  id: string;
  name: string;
  reasoning: boolean;
  contextWindow: number;
  maxTokens: number;
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  configured: boolean;
  loaded?: boolean;
  input?: Array<"text" | "image">;
  /** CH-C（C-P2-01）：模型单次图像请求张数上限；缺省 = 未知模型，不设上限。 */
  maxImagesPerRequest?: number;
  /** daemon 自动分类（家族 / 世代 / 档位 / 状态 / 能力标签）；缺失时前端用同一算法兜底。 */
  classification?: ModelClassificationView;
}

export interface TestConnectionResult {
  ok: boolean;
  providerId: string;
  modelId: string;
  latencyMs: number;
  replyPreview?: string;
  error?: string;
  routeUsed?: "direct" | "proxy";
  proxyUrl?: string;
  routeReason?: string;
}

export interface AccountChannelAuthMethod {
  id: string;
  kind: "oauth_browser" | "oauth_device" | "oauth_copy_code" | "cli_import" | "token_paste" | "api_key";
  labelZh: string;
  labelEn: string;
  descriptionZh: string;
  descriptionEn: string;
  providerId: string;
  oauthMethod?: string;
  guideUrl?: string;
}

export interface CliAuthDetection {
  providerId: string;
  available: boolean;
  sourceLabel: string;
  sourcePath: string;
  hint?: string;
}

export interface AccountChannelInfo {
  id: "chatgpt" | "gemini" | "claude";
  titleZh: string;
  titleEn: string;
  tierLabelZh: string;
  tierLabelEn: string;
  summaryZh: string;
  summaryEn: string;
  primaryProviderId: string;
  relatedProviderIds: string[];
  configured: boolean;
  authType?: "api_key" | "oauth";
  accountHint?: string;
  models: Array<{
    providerId: string;
    id: string;
    name: string;
    contextWindow: number;
    reasoning: boolean;
  }>;
  methods: AccountChannelAuthMethod[];
  acquisitionStepsZh: string[];
  acquisitionStepsEn: string[];
  cliDetection?: CliAuthDetection;
}

export interface OAuthLoginPromptSnapshot {
  type: "text" | "secret" | "select" | "manual_code";
  message: string;
  placeholder?: string;
  options?: Array<{ id: string; label: string; description?: string }>;
}

export interface OAuthLoginSessionSnapshot {
  sessionId: string;
  providerId: string;
  status: "pending" | "waiting_auth" | "waiting_input" | "exchanging" | "succeeded" | "failed" | "cancelled";
  authUrl?: string;
  instructions?: string;
  deviceCode?: {
    userCode: string;
    verificationUri: string;
    intervalSeconds?: number;
    expiresInSeconds?: number;
  };
  pendingPrompt?: OAuthLoginPromptSnapshot;
  statusMessage?: string;
  error?: string;
  accountHint?: string;
  startedAt: number;
  updatedAt: number;
}

export type ProxyGlobalMode = "smart" | "system" | "custom" | "builtin" | "direct";
export type ChannelRouteMode = "auto" | "direct" | "proxy";

export interface ProxyScopeConfig {
  models: boolean;
  browser: boolean;
  terminal: boolean;
  scripts: boolean;
}

export interface HostTunSnapshot {
  active: boolean;
  interfaces: string[];
  detectedAt: number;
  detail?: string;
}

export interface LocalProxyGatewaySnapshot {
  running: boolean;
  url?: string;
  port?: number;
  error?: string;
}

export interface BuiltinTunnelCoreStatus {
  installed: boolean;
  binaryPath?: string;
  source?: "managed" | "custom" | "detected";
  version?: string;
  running: boolean;
  proxyUrl?: string;
  yieldedByTun: boolean;
  error?: string;
  detectedCandidates?: string[];
}

export interface ProxySubscriptionSummary {
  id: string;
  name: string;
  urlMasked: string;
  nodeCount: number;
  updatedAt?: number;
  lastError?: string;
  format?: "clash_yaml" | "uri_list";
}

export interface ProxyTunnelNode {
  name: string;
  type: string;
  server?: string;
  port?: number;
  subscriptionId: string;
  latencyMs?: number;
  reachable?: boolean;
  testedAt?: number;
}

export interface BuiltinTunnelState {
  core: BuiltinTunnelCoreStatus;
  subscriptions: ProxySubscriptionSummary[];
  activeSubscriptionId?: string;
  nodes: ProxyTunnelNode[];
  activeNodeName?: string;
  selectionMode: "manual" | "auto_fastest";
}

export interface NetworkProxyRule {
  target: string;
  scope: "provider" | "model" | "host";
  route: ChannelRouteMode;
  note?: string;
  updatedAt: number;
}

export interface SystemProxySnapshot {
  enabled: boolean;
  proxyUrl?: string;
  httpProxy?: string;
  httpsProxy?: string;
  socksProxy?: string;
  bypassList: string[];
  pacUrl?: string;
  source: "windows_registry" | "env" | "macos_scutil" | "manual" | "none";
  detectedAt: number;
  error?: string;
}

export interface SpeedProbeRouteResult {
  reachable: boolean;
  latencyMs?: number;
  statusCode?: number;
  error?: string;
}

export interface ChannelSpeedProbeResult {
  providerId: string;
  modelId?: string;
  endpointUrl: string;
  host: string;
  probedAt: number;
  direct: SpeedProbeRouteResult;
  proxy?: SpeedProbeRouteResult;
  recommendedRoute: "direct" | "proxy";
  reason: string;
}

export interface NetworkProxyConfig {
  schemaVersion: 1;
  followSystemProxy: boolean;
  mode: ProxyGlobalMode;
  customProxyUrl?: string;
  bypassHosts: string[];
  rules: NetworkProxyRule[];
  smartLatencyDeltaMs: number;
  probeCache: Record<string, ChannelSpeedProbeResult>;
  scopes?: ProxyScopeConfig;
  autoYieldOnTun?: boolean;
  builtinSmartRouting?: boolean;
  builtinCorePath?: string;
}

export interface EffectiveChannelRoute {
  providerId: string;
  providerName: string;
  endpointUrl?: string;
  host?: string;
  manualRoute: ChannelRouteMode;
  effectiveRoute: "direct" | "proxy";
  proxyUrl?: string;
  decisionSource:
    | "local_bypass"
    | "manual_model_rule"
    | "manual_provider_rule"
    | "manual_host_rule"
    | "global_direct"
    | "global_proxy"
    | "smart_probe"
    | "smart_domestic_direct"
    | "smart_overseas_proxy"
    | "tun_yield_direct"
    | "no_active_proxy";
  reason: string;
  probe?: ChannelSpeedProbeResult;
}

export interface NetworkProxyState {
  config: NetworkProxyConfig;
  systemProxy: SystemProxySnapshot;
  activeProxyUrl?: string;
  channels: EffectiveChannelRoute[];
  tun?: HostTunSnapshot;
  gateway?: LocalProxyGatewaySnapshot;
  builtinTunnel?: BuiltinTunnelState;
}

export interface ModelDefaultsConfig {
  schemaVersion?: 1;
  defaultProviderId?: string;
  defaultModelId?: string;
  copilotProviderId?: string;
  copilotModelId?: string;
  thinkingLevel?: "off" | "low" | "medium" | "high";
}

/** `system.info` 的 Wave 3 扩展字段（旧字段保持原样，全部向后兼容）。 */
export interface SystemInfo {
  version?: string;
  workspace?: string;
  vcsKind?: string;
  methods?: number;
  /** 内置 Pi 内核独立目录（绝不读取本机 ~/.pi）。 */
  agentDir?: string;
  configuredProviders?: number;
  defaultModel?: { providerId: string; modelId: string };
  copilotModel?: { providerId: string; modelId: string };
}

export type GraphTemplateId =
  | "blank"
  | "multi_loop_dev"
  | "parallel_review"
  | "app_headless_flow"
  | "zero_agent_local_app"
  | "langgraph_react_agent"
  | "copy_image_to_video"
  | "supervised_diffusion_swarm";

// ═══════════════════════════════════════════════════════════════════════
// Wave 3 · W3-5 执行效率指标（与 packages/audit/src/metrics.ts 字段一致）
// ═══════════════════════════════════════════════════════════════════════

/** 与 `packages/audit/src/metrics.ts` 的 `NodeTimingSpan` 逐字段一致。 */
export interface NodeTimingSpan {
  nodeUid: string;
  entry: number;
  kind: string;
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  status: "done" | "failed" | "aborted" | "skipped" | "cached";
  costUsd: number;
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
}

/** 与 `packages/audit/src/metrics.ts` 的 `RunEfficiencyMetrics` 逐字段一致。 */
// ═══════════════════════════════════════════════════════════
// Wave 28 · 触发器与定时任务前端视图契约
// ═══════════════════════════════════════════════════════════

export type TriggerKind = "schedule" | "file_watch" | "webhook";
export type ScheduleMode = "cron" | "interval" | "once";
export type MisfirePolicy = "skip" | "run_once" | "catch_up_latest";
export type TriggerConcurrencyPolicy = "skip" | "queue" | "parallel";
export type TriggerFailurePolicy = "none" | "notify" | "escalate_assistant";
export type FileWatchEventType = "create" | "modify" | "delete";
export type WebhookAuthMode = "bearer" | "hmac_sha256" | "header_token";
export type WebhookResponseMode = "async_202" | "sync_json" | "sse_stream";
export type TriggerSourceKind = "canvas_node" | "standalone";
export type TriggerUnitType = "graph" | "assistant" | "orphan";
export type TriggerLiveStatus =
  | "idle"
  | "armed"
  | "running"
  | "queued"
  | "waiting_approval"
  | "error"
  | "paused"
  | "completed";
export type TriggerFireOutcome =
  | "running"
  | "succeeded"
  | "failed"
  | "skipped"
  | "waiting_approval"
  | "cancelled";
export type TriggerFireReason = "schedule" | "misfire" | "file_watch" | "webhook" | "manual";

export interface ScheduleTriggerConfig {
  mode: ScheduleMode;
  cron?: string;
  intervalSec?: number;
  onceAtIso?: string;
  timezone?: string;
  misfirePolicy?: MisfirePolicy;
  misfireGraceMs?: number;
}

export interface FileWatchTriggerConfig {
  watchRoot: "workspace" | "mount";
  mountAlias?: string;
  subpath?: string;
  includeGlobs?: string[];
  excludeGlobs?: string[];
  events?: FileWatchEventType[];
  debounceMs?: number;
  cooldownMs?: number;
}

export interface WebhookTriggerConfig {
  authMode: WebhookAuthMode;
  secretHeader?: string;
  allowedMethods?: Array<"POST" | "PUT">;
  maxBodyBytes?: number;
  rateLimitPerMin?: number;
  responseMode?: WebhookResponseMode;
  syncTimeoutMs?: number;
  responseNodeUid?: string;
  responseBlackboardKey?: string;
  sessionKeyPath?: string;
}

export interface GraphRunTriggerTarget {
  kind: "graph_run";
  graphId: string;
  branchId?: string;
  entryNodeUid?: string;
  runMode?: "from_trigger" | "full" | "dirty_only";
  goalTemplate?: string;
}

export interface AssistantMessageTriggerTarget {
  kind: "assistant_message";
  graphId?: string;
  threadId?: string;
  threadTitle?: string;
  newThreadEachRun?: boolean;
  promptTemplate: string;
  permissionTier?: "readonly" | "copilot" | "autonomous";
}

export interface GovernanceStartTriggerTarget {
  kind: "governance_start";
  graphId?: string;
  branchId?: string;
  threadId?: string;
  objectiveTemplate: string;
  criteria?: Array<{ id: string; title: string; required?: boolean }>;
  mode?: "proposal" | "bounded";
  humanFinalReview?: boolean;
}

export type TriggerTarget =
  | GraphRunTriggerTarget
  | AssistantMessageTriggerTarget
  | GovernanceStartTriggerTarget;

export interface NodeTriggerConfig {
  kind: TriggerKind;
  enabled: boolean;
  schedule?: ScheduleTriggerConfig;
  fileWatch?: FileWatchTriggerConfig;
  webhook?: WebhookTriggerConfig;
  concurrencyPolicy?: TriggerConcurrencyPolicy;
  maxQueueDepth?: number;
  onFailure?: TriggerFailurePolicy;
  failureEscalateThreadId?: string;
  payloadTemplate?: string;
  branchId?: string;
  runMode?: "from_trigger" | "full";
  goalTemplate?: string;
}

export interface TriggerRuntimeState {
  status: TriggerLiveStatus;
  nextFireAt?: number;
  lastFiredAt?: number;
  lastCompletedAt?: number;
  lastStatus?: TriggerFireOutcome;
  lastError?: string;
  lastRunId?: string;
  lastGraphId?: string;
  lastThreadId?: string;
  lastOrderId?: string;
  activeFireCount: number;
  queuedCount: number;
  totalFireCount: number;
  consecutiveFailures: number;
  webhookUrl?: string;
  webhookSecretMasked?: string;
  watcherError?: string;
}

export interface WorkspaceTriggerItem {
  id: string;
  source: TriggerSourceKind;
  graphId?: string;
  nodeUid?: string;
  prefabId?: string;
  name: string;
  description?: string;
  kind: TriggerKind;
  enabled: boolean;
  schedule?: ScheduleTriggerConfig;
  fileWatch?: FileWatchTriggerConfig;
  webhook?: WebhookTriggerConfig;
  target: TriggerTarget;
  concurrencyPolicy: TriggerConcurrencyPolicy;
  maxQueueDepth?: number;
  onFailure: TriggerFailurePolicy;
  failureEscalateThreadId?: string;
  payloadTemplate?: string;
  unitType: TriggerUnitType;
  unitId: string;
  unitName: string;
  createdAt?: number;
  updatedAt?: number;
  runtime: TriggerRuntimeState;
}

export interface TriggerFolderGroup {
  unitType: TriggerUnitType;
  unitId: string;
  unitName: string;
  items: WorkspaceTriggerItem[];
  totalCount: number;
  enabledCount: number;
  activeCount: number;
  errorCount: number;
  waitingCount: number;
}

export interface TriggerHistoryRecord {
  fireId: string;
  triggerId: string;
  triggerName: string;
  source: TriggerSourceKind;
  kind: TriggerKind;
  unitType: TriggerUnitType;
  unitId: string;
  unitName: string;
  targetKind: TriggerTarget["kind"];
  reason: TriggerFireReason;
  status: TriggerFireOutcome;
  firedAt: number;
  completedAt?: number;
  durationMs?: number;
  payloadPreview?: string;
  changedFiles?: string[];
  runId?: string;
  graphId?: string;
  threadId?: string;
  orderId?: string;
  escalatedThreadId?: string;
  skipReason?: string;
  error?: string;
}

export interface TriggerListResult {
  items: WorkspaceTriggerItem[];
  folders: TriggerFolderGroup[];
  summary: {
    total: number;
    enabled: number;
    active: number;
    error: number;
    waiting: number;
  };
}

export interface CronPreviewResult {
  valid: boolean;
  error?: string;
  timezone: string;
  descriptionZh?: string;
  descriptionEn?: string;
  nextRuns: number[];
}

export interface RunEfficiencyMetrics {
  runId: string;
  totalDurationMs: number;
  /** 所有活跃区间并集（真实执行跨度，不含调度空闲）。 */
  criticalPathMs: number;
  parallelSpeedup: number;
  schedulerOverheadMs: number;
  totalNodesExecuted: number;
  cacheHitNodes: number;
  savedUsdEstimate: number;
  rejectRounds: number;
  totalCostUsd: number;
  totalTokens: number;
  cacheReadRatio: number;
  spans: NodeTimingSpan[];
}

// ═══════════════════════════════════════════════════════════════════════
// Wave 3 · W3-3 瞬时实时流（仅驻 Layer C 内存，绝不写 events.jsonl）
// ═══════════════════════════════════════════════════════════════════════

/** `node_stream_delta` 事件的宽松入参（兼容扁平和 RuntimeEvent.data 包裹两种形态）。 */
export interface NodeStreamDeltaEvent {
  nodeUid?: string;
  nodeId?: string;
  entry?: number;
  channel?: "text" | "thinking";
  delta?: string;
  accumulatedChars?: number;
  elapsedMs?: number;
  timestamp?: number;
  /** RuntimeEvent.data 包裹形态。 */
  data?: Record<string, unknown>;
}

export interface ToolCallTraceItem {
  traceId: string;
  toolName: string;
  argsSummary: string;
  startedAt: number;
  status: "running" | "finished" | "error";
  finishedAt?: number;
  durationMs?: number;
  resultPreview?: string;
}

export interface NodeLiveStreamBuffer {
  nodeUid: string;
  /** 截断后的文本（≤ 32 KB，保留截断提示 + 最新尾部）。 */
  text: string;
  /** 截断后的思考流（≤ 16 KB）。 */
  thinking: string;
  /** 累计接收字符数（截断前）。 */
  textChars: number;
  thinkingChars: number;
  /** 因内存上限被丢弃的字符数。 */
  textTruncatedChars: number;
  thinkingTruncatedChars: number;
  toolCalls: ToolCallTraceItem[];
  updatedAt: number;
}

export interface LiveStreamToolEvent {
  nodeUid?: string;
  nodeId?: string;
  entry?: number;
  traceId?: string;
  toolName?: string;
  argsSummary?: string;
  startedAt?: number;
  isError?: boolean;
  durationMs?: number;
  resultPreview?: string;
  timestamp?: number;
  data?: Record<string, unknown>;
}

// ═══════════════════════════════════════════════════════════════════════
// Wave 3 · W3-6 子图面包屑 / W3-8 连接健康与暂停状态
// ═══════════════════════════════════════════════════════════════════════

export interface SubgraphBreadcrumb {
  graphId: string;
  title: string;
  /** 通过父图哪个 subgraph 节点下钻而来。 */
  viaNodeUid?: string;
}

export type ConnectionHealth = "connected" | "reconnecting" | "auth_failed" | "demo";

export type PausingState = "idle" | "pausing" | "paused";

// ═══════════════════════════════════════════════════════════════════════
// Wave 7 · 多模态素材附件 & 多目录资源引入器（Resource Mounter）
// ═══════════════════════════════════════════════════════════════════════

export type MediaAttachmentKind = "image" | "text" | "file" | "audio" | "video";

export interface MediaAttachment {
  id: string;
  kind: MediaAttachmentKind;
  /** 逻辑 URI：mount://<alias>/<rel> 或工作区相对路径（绝不存大 Base64）。 */
  uri: string;
  mimeType: string;
  name?: string;
  sha256?: string;
  sizeBytes?: number;
  width?: number;
  height?: number;
}

export interface VideoParseConfig {
  enabled?: boolean;
  intervalSec?: number;
  maxFrames?: number;
  frameWidth?: number;
}

export interface SourceNodeConfig {
  active?: boolean;
  defaultContent?: string;
  supply?: "infinite" | "limited";
  quota?: number;
  mode?: "goal" | "text" | "media" | "files" | "web";
  attachments?: MediaAttachment[];
  web?: WebSourceConfig;
  video?: VideoParseConfig;
}

export interface SinkNodeConfig {
  outputPath?: string;
  format?: "raw" | "markdown" | "json";
  previewMode?: "markdown" | "image" | "json" | "raw";
  writeFile?: boolean;
  writeMode?: "overwrite" | "append" | "timestamped";
  exportAttachments?: boolean;
}

export type CollectionKind = "shelf" | "folder" | "album" | "document" | "basket";

export interface CollectionFolderConfig {
  uri?: string;
  includeSubdirs?: boolean;
  manifestHash?: string;
  syncedAt?: number;
}

export interface CollectionConfig {
  kind: CollectionKind;
  title?: string;
  items: MediaAttachment[];
  folder?: CollectionFolderConfig;
  outputPath?: string;
  saveManifest?: boolean;
  autoFromProducerUid?: string;
  autoMode?: "live" | "snapshot";
  mergedFromUids?: string[];
}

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
  | "script" | "work_terminal" | "work_browser" | "flow_loop"
  | "gate"
  | "chamber"
  | "subgraph"
  | "wiring";

export type WiringKind = "reroute" | "hub" | "relay_in" | "relay_out";

export interface WiringChannelDef {
  id: string;
  label: string;
  dataType: PortDataType;
  color?: string;
}

export interface NodeWiringConfig {
  kind: WiringKind;
  groupId?: string;
  groupName?: string;
  color?: string;
  channels?: WiringChannelDef[];
  note?: string;
}

export type MediaGenKind = "image" | "video" | "game_asset";

export interface MediaGenNodeConfig {
  kind: MediaGenKind;
  prompt?: string;
  negativePrompt?: string;
  aspectRatio?: string;
  resolution?: string;
  count?: number;
  seed?: number;
  durationSec?: number;
  fps?: number;
  stylePreset?: string;
  referenceRole?: "base" | "style" | "first_frame" | "last_frame" | "mask";
  outputDir?: string;
}

export interface BundleSwitchRule {
  id: string;
  label: string;
  portId: string;
  matchType: "contains" | "regex" | "data_type" | "json_equals" | "not_empty";
  value?: string;
  jsonField?: string;
}

export interface BundleOpsNodeConfig {
  mode: "pack" | "unpack" | "switch";
  packStrategy?: "collection" | "packet";
  unpackStrategy?: "by_type" | "by_field";
  unpackFields?: string[];
  rules?: BundleSwitchRule[];
  defaultPortId?: string;
}
