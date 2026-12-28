/**
 * @calcite/contract domain module — execution
 * Pure types and pure functions (zero Node/DOM/React runtime dependencies).
 */
import type { StructuredErrorInfo } from "../diagnostics.ts";
import type { SpawnRequest, SpawnResult, Supervisor } from "../index.ts";
import type { TriggerRunContext } from "../triggers.ts";
import type { AssuranceLevel, CalciteUiArtifact, ConditionCheck, CostMetrics, PartialExecTarget, StaleStatus, VerdictItemDecision, WorkspaceVcsPort } from "./archive-and-vcs.ts";
import type { CompiledNodePlan, CostBudget, GraphToolCallRequest } from "./graph.ts";
import type { MediaAttachment, NodeMountGrant } from "./media-and-mounts.ts";
import type { AttentionEdgeScore, BundleItem, InputDeliveryMode, PortDataType } from "./nodes.ts";

// ═══════════════════════════════════════════════════════════
// 5 / 3 运行时与审计
// ═══════════════════════════════════════════════════════════

export type RuntimeNodeStatus =
  | "idle" // 尚未就绪
  | "pruned" // 被 Mute 或局部执行计划裁剪
  | "skipped" // 上游条件分支全部未命中（逻辑跳过）
  | "running" // 执行中
  | "sustained" // W29：常驻维持态（工作终端进程存活/工作浏览器宿主活跃，已向下游发出就绪信号并持续监听）
  | "waiting" // 挂起等待人工（Gate / ask_human / 预算超额 / Worktree 冲突）
  | "complete" // 本轮成功或命中缓存/Pin
  | "failed"; // 重试耗尽且无 error 兜底边

export interface RunGoal {
  text: string;
  source: "user_supplied" | "graph_source" | "context_file" | "environment" | "unknown";
  /** 由 graph_source 推导时的来源节点 uid。 */
  derivedFrom?: string;
}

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

/** 运行类型一等分类：正式运行 / 试运行（局部节点或助手试跑）/ 室节点测试或嵌套子运行。 */
export type RunKind = "production" | "trial" | "chamber_test";

/** classifyRunKind 可接受的最小元数据形态（兼容 RunMetaFile / RunSummary / 旧盘档）。 */
export interface RunKindClassifiable {
  runKind?: RunKind;
  chamberTest?: boolean;
  chamberPath?: string[];
  parentRun?: { runId: string; nodeUid: string };
  graphId?: string;
  runId?: string;
  target?: { mode?: PartialExecTarget["mode"] };
}

/** 统一运行类型判定（前后端单一真相）。 */
export function classifyRunKind(meta: RunKindClassifiable): RunKind {
  if (
    meta.runKind === "chamber_test" ||
    meta.chamberTest === true ||
    (meta.chamberPath?.length ?? 0) > 0 ||
    meta.parentRun !== undefined ||
    (typeof meta.graphId === "string" && meta.graphId.includes("__ch_")) ||
    (typeof meta.runId === "string" && meta.runId.includes("__ch_"))
  ) {
    return "chamber_test";
  }
  if (
    meta.runKind === "trial" ||
    (meta.target?.mode !== undefined && meta.target.mode !== "full")
  ) {
    return "trial";
  }
  return "production";
}

/** 运行终态的机器可读原因（run.json / run_ended 事件共用）。 */
export type RunFinalReason =
  | "ok"
  | "stopped_by_user" // W29：持久图经用户主动停机干净释放全部常驻资源
  | "node_failed"
  | "blocked_no_ready"
  | "blocked_no_sink_output"
  | "cancelled"
  | "budget_exceeded"
  | "daemon_restart";

/** W29：常驻节点 / 触发器 / 浏览器 Bridge 向持久图内核推送的异步信号。 */
export interface RuntimeNodeSignal {
  signalId: string;
  nodeUid: string;
  /** 如 "ready" | "sustained" | "stalled" | "exited" | "error" | "browser_event" | "console_error" | "trigger_fired"。 */
  kind: string;
  /** 可选定向触发条件路由名（如 "sustained" / "stalled" / "error" / "exited"）。 */
  route?: string;
  /** 主内容摘要。 */
  content: string;
  /** 分端口信号载荷（portId -> payload）。 */
  portOutputs?: Record<
    string,
    { content: string; attachments?: MediaAttachment[]; dataType?: PortDataType; bundleItems?: BundleItem[] }
  >;
  /** 附加结构化元信息（pid/port/url/exitCode/action 等）。 */
  meta?: Record<string, unknown>;
  timestamp: number;
}

/** 运行时入口调用描述（不落盘；落盘形态见 `RunMetaFile`）。 */
export interface RunInvocation {
  graphId: string;
  branchId: string;
  target: PartialExecTarget;
  goal?: RunGoal;
  budget?: CostBudget;
  resumeRunId?: string;
  /** W21-2：续跑时追加的额外预算（USD），恢复检查点时累加进 extraBudgetUsd。 */
  grantExtraBudgetUsd?: number;
  /** 室节点独立沙箱试跑路径。 */
  chamberPath?: string[];
  /** 室节点独立沙箱试跑派生图 ID。 */
  chamberGraphId?: string;
  /** 是否为室节点独立沙箱试跑。 */
  chamberTest?: boolean;
  /** 一等运行类型分类（正式 / 试跑 / 室节点测试）。 */
  runKind?: RunKind;
  /** 室节点测试或嵌套子运行所属的顶层主图 ID。 */
  rootGraphId?: string;
  /** W28：由定时/文件/Webhook 触发器发起运行时注入的结构化载荷上下文。 */
  triggerContext?: TriggerRunContext;
  /** W29：调用侧单次收束约束（如 CLI 批跑或治理 runStep：非伴随节点完成后自动优雅停机常驻服务，不无限驻留）。 */
  oneshotOnly?: boolean;
  /** W30：按 threadId / sessionId 隔离多用户会话状态与检查点链（缺省退化为单次 runId）。 */
  threadId?: string;
  /** W30：从指定历史检查点分叉重跑（Time-Travel Fork）。 */
  forkFromCheckpointId?: string;
  /** W30：分叉重跑或恢复时同步注入的黑板状态补丁。 */
  statePatch?: Record<string, unknown>;
}

/** 单条工具调用留痕（tools.jsonl；已脱敏 + 摘要截断）。 */
export interface ToolTraceRecord {
  traceId: string;
  runId: string;
  branchId?: string;
  nodeUid: string;
  entry: number;
  toolName: string;
  callId?: string;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  /** 已脱敏参数。 */
  args: unknown;
  /** 已脱敏结果。 */
  result?: unknown;
  exitCode?: number;
  status: "running" | "ok" | "error";
  error?: string;
  truncated?: boolean;
  redacted?: boolean;
}

/** runs/<runId>/run.json：运行身份（非派生真相）。 */
export interface RunMetaFile {
  schemaVersion: 2;
  runId: string;
  graphId: string;
  graphVersion: number;
  branchId: string;
  goal: RunGoal;
  status: RunStatus;
  budget?: CostBudget;
  /** 本次运行的局部执行目标；缺省视为 full。 */
  target?: PartialExecTarget;
  createdAt: number;
  endedAt?: number;
  /** 终态原因（completed/failed/blocked/cancelled/interrupted）。 */
  finalReason?: RunFinalReason;
  /** 人工/RPC 暂停原因（status=paused/waiting 时可选）。 */
  pauseReason?: string;
  /** 子图嵌套运行：父运行与父节点锚点。 */
  parentRun?: { runId: string; nodeUid: string };
  /** 室节点独立沙箱试跑路径。 */
  chamberPath?: string[];
  /** 室节点独立沙箱试跑派生图 ID。 */
  chamberGraphId?: string;
  /** 是否为室节点独立沙箱试跑。 */
  chamberTest?: boolean;
  /** 一等运行类型分类（正式 / 试跑 / 室节点测试）。 */
  runKind?: RunKind;
  /** 室节点测试或嵌套子运行所属的顶层主图 ID。 */
  rootGraphId?: string;
  /** W28：由定时/文件/Webhook 触发器发起运行时注入的结构化载荷上下文。 */
  triggerContext?: TriggerRunContext;
  /** W29：调用侧单次收束约束（如 CLI 批跑或治理 runStep：非伴随节点完成后自动优雅停机常驻服务，不无限驻留）。 */
  oneshotOnly?: boolean;
  /** W30：关联的会话隔离线程 ID。 */
  threadId?: string;
  /** W30：若由历史检查点分叉派生，记录来源检查点 ID。 */
  forkFromCheckpointId?: string;
}

/** RunView 的输入条目。 */
export interface RunViewInput {
  nodeUid: string;
  entry: number;
  content: string;
}

/** RunView 的节点条目。 */
export interface RunViewNode {
  nodeUid: string;
  status: RuntimeNodeStatus;
  /** 最新一轮裁判结论（PASS / REJECT），便于 UI 与审计一眼区分通过与打回。 */
  lastVerdict?: "PASS" | "REJECT";
  /** 最新一轮神经门控命中的全部激活路由分支名列表。 */
  lastRoutes?: string[];
  /** 最新一轮神经门控各候选分支的校准激活概率（0..1）。 */
  lastRouteScores?: Record<string, number>;
  /** 最新一轮决策模型的整体置信度（0..1）。 */
  lastDecisionConfidence?: number;
  /** 最新一轮注意力汇聚各入边评分与裁剪结果（key = edgeId）。 */
  lastAttentionScores?: Record<string, AttentionEdgeScore>;
  latestEntry?: number;
  assurance: AssuranceLevel;
  costUsd: number;
  staleStatus?: StaleStatus;
  /** 节点最近一次失败时的真实错误信息（来自最新槽位 output.error 或 node_failed 事件）。 */
  error?: string;
  /** W29：常驻服务节点（work_terminal / work_browser）当前暴露的元数据（如 url / port / displayMode）。 */
  serviceMeta?: Record<string, unknown>;
}

/** RunView 的判定条目。 */
export interface RunViewDecision {
  nodeUid: string;
  entry: number;
  verdict?: "PASS" | "REJECT";
  route?: string;
  reason?: string;
  conditions?: ConditionCheck[];
}

/** RunView 的验收核验汇总。 */
export interface RunViewAcceptance {
  declared: string[];
  checked: ConditionCheck[];
  unverifiable: string[];
  /** W20-8：本次运行中由 sink 节点真实产出的产物路径列表。 */
  sinkArtifacts?: string[];
  /** W20-8：本次运行期望产出但未完成的 sink 节点 uid 列表。 */
  missingSink?: string[];
}

/** RunView 的费用汇总。 */
export interface RunViewCostSummary {
  totalUsd: number;
  totalTokens: number;
  byNode: Record<string, CostMetrics>;
}

/** RunView 的产物条目。 */
export interface RunViewArtifact {
  path: string;
  version: number;
  producerNodeUid: string;
}

/**
 * 纯只读投影（derived 恒为 true）：从 run.json + events.jsonl + tools.jsonl + slots 派生。
 * 同一 (runId, asOfSeq) 多次投影必须字节级一致。
 */
export interface RunView {
  derived: true;
  runId: string;
  asOfSeq: number;
  graphId: string;
  branchId: string;
  goal: RunGoal;
  status: RunStatus;
  /** W20-8：终态机器可读原因（与 run.json / run_ended 对齐）。 */
  finalReason?: RunFinalReason;
  /** 最近一次失败的真实错误摘要（来自失败节点 error，或 failed/blocked 时的 run_ended/run_failed 事件）。 */
  lastError?: string;
  /** 结构化可恢复诊断对象（统一四要素：code / source / userMessage / recovery / rawDetail）。 */
  lastDiagnostic?: StructuredErrorInfo;
  inputs: RunViewInput[];
  nodes: RunViewNode[];
  decisions: RunViewDecision[];
  acceptance: RunViewAcceptance;
  assurance: AssuranceLevel;
  costSummary: RunViewCostSummary;
  artifacts: RunViewArtifact[];
  /** 一等运行类型分类（由 classifyRunKind 派生）。 */
  runKind?: RunKind;
  /** 室节点测试或嵌套子运行所属的顶层主图 ID。 */
  rootGraphId?: string;
  /** 室节点独立沙箱试跑路径。 */
  chamberPath?: string[];
  /** 是否为室节点独立沙箱试跑。 */
  chamberTest?: boolean;
  /** 子图/室节点嵌套运行的父运行锚点。 */
  parentRun?: { runId: string; nodeUid: string };
  /** 本次运行的局部执行目标。 */
  target?: PartialExecTarget;
  /** W29：当前仍处于 sustained 常驻服务态的节点 UID 列表（仅当存在活跃常驻服务时出现）。 */
  activeServices?: string[];
}

// ═══════════════════════════════════════════════════════════
// M4 执行器 / 钩子标准契约（specs/03 §2–§3，P1-27）
// ═══════════════════════════════════════════════════════════

/** Wave C (RT-4)：结构化节点进度事件（供 mapMode / VideoCompose / ToolNode / FlowLoop 实时流式推送）。 */
export interface NodeProgressEvent {
  phase: string;
  completed: number;
  total: number;
  currentItem?: string;
  message?: string;
  partialAttachments?: MediaAttachment[];
}

/** 运行时注入给执行器的钩子（v2）。 */
export interface NodeHooksV2 {
  askHuman?(nodeUid: string, text: string): Promise<string>;
  /** 人工闸门：运行时构造完整 GateRequest 并等待决策。 */
  askGate?(request: GateRequest): Promise<GateDecision>;
  /** 孕育临时子代理并等待其结果。 */
  spawn?(parentNodeUid: string, req: SpawnRequest): Promise<SpawnResult>;
  /** 工具调用留痕（脱敏后写入 tools.jsonl 的入口）。 */
  onToolTrace?(trace: ToolTraceRecord): void | Promise<void>;
  /** 节点写黑板（仅允许 config.blackboardWrites 或 workBrowser.bridgeBlackboardKeys 声明的 key）。 */
  blackboardWrite?(
    key: string,
    value: unknown,
  ): { version: number } | Promise<{ version: number }>;
  /** W29：实时读取当前分支黑板槽位值（供 work_browser App Bridge 读取实时持久状态）。 */
  blackboardRead?(key: string): unknown;
  /** W3-3：实时流式增量（120ms 节流由执行器负责）。 */
  onStreamDelta?(payload: {
    nodeUid: string;
    entry: number;
    channel: "text" | "thinking";
    delta: string;
    elapsedMs: number;
  }): void;
  onToolStart?(payload: {
    nodeUid: string;
    entry: number;
    traceId: string;
    toolName: string;
    argsSummary: string;
    startedAt: number;
  }): void;
  onToolFinish?(payload: {
    nodeUid: string;
    entry: number;
    traceId: string;
    toolName: string;
    isError: boolean;
    durationMs: number;
    resultPreview: string;
  }): void;
  /** W29：常驻服务节点向持久图运行内核推送异步状态/交互信号。 */
  emitSignal?(
    signal: Omit<RuntimeNodeSignal, "signalId" | "timestamp"> & {
      signalId?: string;
      timestamp?: number;
    },
  ): void;
  /** Wave C (RT-4)：结构化执行进度上报（由运行时转发为 `node_progress` 事件）。 */
  onProgress?(ev: NodeProgressEvent): void;
}
export interface NodeRequestV2 {
  /** 仅限本次受管任务的资料，按需分段读取。 */
  taskMaterials?: readonly import("../governance.ts").TaskMaterial[];
  node: CompiledNodePlan;
  /** 上游交接内容（多入边由运行时按 edgeId 排序聚合）。 */
  input: string;
  /** 第几次进入该节点（1 起；REJECT 回流会递增）。 */
  entry: number;
  rejectReason?: string;
  /** 本节点订阅的黑板只读快照（key → { value, version }）。 */
  blackboardSlice: Record<string, { value: unknown; version: number }>;
  /** 执行根目录（Worktree 隔离时为 worktree 目录）。 */
  cwd: string;
  signal?: AbortSignal;
  hooks?: NodeHooksV2;
  /** W7-1：上游聚合去重后的媒体素材附件（按 uri 去重）。 */
  attachments?: MediaAttachment[];
  /** W7-2：节点挂载授权（透传自 config.mountGrants）。 */
  mountGrants?: NodeMountGrant[];
  /** W8-1：按目标端口 ID 聚合的上游输入载荷（含推导模态、消费策略与打包集合/封包项）。 */
  portInputs?: Record<
    string,
    Array<{
      fromNodeUid: string;
      fromPort?: string;
      content: string;
      attachments?: MediaAttachment[];
      dataType?: PortDataType;
      delivery?: InputDeliveryMode;
      bundleItems?: BundleItem[];
    }>
  >;
  /** 合并类（collection）或封包类（packet）打包输入项。 */
  bundleItems?: BundleItem[];
}

/** 执行器出参（v2）。 */
export interface NodeResultV2 {
  content: string;
  verdict?: "PASS" | "REJECT";
  route?: string;
  /** 稀疏多路激活命中的全部路由分支名列表（长度 > 1 时 runtime 并行唤醒所有匹配条件边）。 */
  routes?: string[];
  /** 各候选分支的校准激活概率（0..1，供画布连线热力展示）。 */
  routeScores?: Record<string, number>;
  /** 决策模型返回的整体置信度（0..1）。 */
  decisionConfidence?: number;
  /** 注意力汇聚各入边打分与裁剪记录（key = edgeId）。 */
  attentionScores?: Record<string, AttentionEdgeScore>;
  reason?: string;
  plan?: string[];
  spec?: Record<string, unknown>;
  conditions?: ConditionCheck[];
  exitCode?: number;
  /** script 执行器的具名测试框架计数。 */
  testCounts?: { passed: number; failed: number; skipped: number };
  cost?: CostMetrics;
  error?: string;
  /** W7-1：执行器回传的媒体素材附件（如 Pi 会话透传的上游图片）。 */
  attachments?: MediaAttachment[];
  /** 合并类（collection）或封包类（packet）打包输出项。 */
  bundleItems?: BundleItem[];
  /** W8-1：按具名输出端口分发的多路载荷（键为 output port id）。 */
  portOutputs?: Record<
    string,
    { content: string; attachments?: MediaAttachment[]; dataType?: PortDataType; bundleItems?: BundleItem[] }
  >;
  /** W27：节点产出的 OpenUI 视图产物（含可选交互状态快照，落盘进槽位留档）。 */
  uiArtifact?: CalciteUiArtifact;
  /** W29：为 true 时节点进入 sustained 常驻维持态（释放当前批、立刻投递初始信号并在后台持续存活）。 */
  sustained?: boolean;
  /** W29：常驻节点或控制流附带的结构化信号元信息（pid/port/url/state/iteration）。 */
  signalMeta?: Record<string, unknown>;
  /** W29：为 true 时沿本节点 return 出边触发确定性控制流回环。 */
  returnTriggered?: boolean;
  /** W29：触发 return 边时携带的状态载荷（透传至目标节点或黑板）。 */
  returnCarryState?: unknown;
  /** W30：单步推理（single_turn）产出的结构化工具调用清单（交给下游 tool-node 执行）。 */
  toolCalls?: GraphToolCallRequest[];
  /** W30：节点原子提交的黑板状态补丁（由运行时按槽位 Reducer 归并写入）。 */
  statePatch?: Record<string, unknown>;
}

/** 统一节点执行器（v2）。 */
export interface NodeExecutorV2 {
  readonly nodeUid: string;
  execute(req: NodeRequestV2): Promise<NodeResultV2>;
  /** 新开：清空节点记忆（新建会话）。 */
  reset(): Promise<void>;
  /** 手动刷新：重建上下文（保留记忆，重算投影）。 */
  refresh(): void;
  /** W29：冷回环（resetMode="cold"）或伴随服务收尾时优雅停止常驻服务。 */
  stopService?(): Promise<void> | void;
  /** Wave C (RT-4)：导出执行器内部无损状态快照（供检查点落盘与崩溃恢复）。 */
  getStateSnapshot?(): unknown;
  /** Wave C (RT-4)：从检查点恢复执行器内部状态快照。 */
  restoreStateSnapshot?(state: unknown): void;
  dispose(): void;
}

/** 执行器创建上下文（v2）。 */
export interface ExecutorCreateContextV2 {
  workspaceDir: string;
  graphId: string;
  runId: string;
  branchId: string;
  /** 治理 runStep 的受管运行：可写 worker 也强制知识库/文件柜只读，避免借运行越权写回。 */
  managedRun?: boolean;
  /** 该节点在本分支下的会话目录（按槽位隔离）。 */
  sessionDir?: string;
  vcs?: WorkspaceVcsPort;
  supervisor?: Supervisor;
  hooks?: NodeHooksV2;
}

/** 执行器工厂（v2）：按 CompiledNodePlan 分派 Pi / Script / Gate / Subgraph 执行器。 */
export interface ExecutorFactoryV2 {
  create(node: CompiledNodePlan, ctx: ExecutorCreateContextV2): Promise<NodeExecutorV2>;
}

// ═══════════════════════════════════════════════════════════
// 3.3 人工闸门
// ═══════════════════════════════════════════════════════════

export interface GateRequest {
  id: string;
  graphId: string;
  runId: string;
  branchId: string;
  nodeUid: string;
  /** W21-3：当前节点槽位 entry 序号，用于重启后按 (runId, nodeUid, entry) 幂等回放人工裁决。 */
  entry?: number;
  prompt: string;
  currentPayload: string;
  /** 可选的下一分支路由名（走 conditional 边）。 */
  options?: string[];
  /** 是否允许人工直接编辑负载后继续。 */
  allowEditPayload: boolean;
  /** W30：由节点级 interrupt 触发时标注中断阶段（执行前 / 执行后）。 */
  interruptPhase?: "before" | "after";
  /** W30：允许人工在审批面板直接编辑的黑板状态键列表。 */
  editableStateKeys?: string[];
  /** W30：中断瞬间的相关黑板状态快照（供人工审阅与修改）。 */
  currentState?: Record<string, unknown>;
  /** W27：可选 OpenUI 动态审批台视图产物（存在时工作台自动升级为定制决策控制台）。 */
  uiArtifact?: CalciteUiArtifact;
  requestedAt: number;
  status?: "pending" | "answered" | "expired";
}

export interface GateDecision {
  requestId: string;
  /** 直接批准 / 打回（附理由走 reject 边）/ 选择路由（走 conditional 边）。 */
  action: "approve" | "reject" | "route";
  route?: string;
  reason?: string;
  /** 人工编辑后的负载（替换原本内容传给下游）。 */
  editedPayload?: string;
  /** W30：人工编辑后的黑板状态补丁（审批通过后按 Reducer 写回黑板）。 */
  editedState?: Record<string, unknown>;
  /** W27：OpenUI 审批台调参放行时的结构化表单值。 */
  formValues?: Record<string, unknown>;
  /** W27：逐条证据对齐局部裁决（通过 / 豁免 / 定向打回 + 批注）。 */
  itemDecisions?: Record<string, VerdictItemDecision>;
  /** W27：提交瞬间的完整 OpenUI 交互状态快照（随槽位留档供 1:1 审计回放）。 */
  uiState?: Record<string, unknown>;
  decidedAt: number;
  decidedBy?: string;
}

