/**
 * @calcite/contract —— 方解石的领域契约层（纯类型 + 端口，零运行时依赖）
 *
 * 单一真相：图 = 边。这里定义图域、运行时事件、以及核心依赖的端口
 * （NodeExecutor / EventSink / ArtifactStore）。任何具体实现（pi、SQLite、
 * 本地文件）都通过端口接入，核心域不反向依赖它们。
 */

// ═══════════════════════════════════════════════════════════
// 图域
// ═══════════════════════════════════════════════════════════

/** 节点种类。语义与旧方解石一致。 */
export type NodeKind =
  | "white" // 输入源：主动推送 / 被动拉取
  | "agent" // 通用可执行 Agent（无职业语义）
  | "engineer" // 执行：产出，只能报错不能提问
  | "inspector" // 验收：PASS / REJECT，唯一能提问的角色
  | "black" // 输出：汇聚写入文件
  | "planner" // 规划器：大目标 → 子任务清单
  | "reader"; // 检索器：只读检索，为下游供素材

/** 边注解：数据流 / 拒绝反馈流。 */
export type EdgeAnnotation = "data" | "reject";

export interface EdgeDef {
  id: string;
  from: string;
  to: string;
  /** required 边 = Barrier：上游未到齐，下游不开工。 */
  required: boolean;
  annotation?: EdgeAnnotation;
  enabled?: boolean;
}

export interface WhiteConfig {
  /** true=主动推送，false=被动拉取。 */
  active?: boolean;
  defaultContent?: string;
  supply?: "infinite" | "limited";
  /** limited 模式下**每个出口**的供应次数，默认 1（按出口分别计数）。 */
  quota?: number;
}

export interface BlackConfig {
  outputPath?: string;
}

/** 规划器配置。 */
export interface PlannerConfig {
  /** 子任务清单工具名，默认 submit_plan。 */
  tool?: string;
}

/** 检索器配置。 */
export interface ReaderConfig {
  /** 只读工具白名单；缺省 = [read, grep, find, ls]。声明即强制（写类工具一律剥离）。 */
  tools?: string[];
}

/** 动态展开（fan-out）配置：把节点的清单展开成 N 个临时工人节点。 */
export interface FanoutConfig {
  worker: {
    kind: NodeKind;
    persona: string;
    tools?: string[];
    model?: string;
  };
  /** 是否并行（默认 true，仍受 maxConcurrent 限制）。 */
  parallel?: boolean;
  /** 结果汇聚方式：newline（默认）| json。 */
  join?: "newline" | "json";
}

/** 通用 Agent 配置（**显式 opt-in** 才挂载，不设则挂）。 */
export interface AssistantConfig {
  /** 需求工具名；不配置 assistant 则不挂载。设空串等同不挂载。 */
  tool?: string;
}

/** 结构化需求（由 AI 助手产出）。 */
export interface Spec {
  name: string;
  language: string;
  description: string;
  features: string[];
  acceptance: string[];
}

export interface SessionConfig {
  /** 是否持久化节点记忆（旧 session_policy）。 */
  persistent?: boolean;
  /** 持久化目录（相对工作区）。缺省 = <workspace>/sessions/<nodeId>。 */
  path?: string;
}

export interface NodeDef {
  id: string;
  name?: string;
  kind: NodeKind;
  /** 本体上下文（persona）。 */
  persona: string;
  model?: string;
  /** 工具白名单：pi 内置工具名 + calcite 自定义工具名。 */
  tools?: string[];
  /** 附加到 system prompt 的参考资料。 */
  references?: string[];
  /** 单轮最大输出 token（透传 pi 模型）。 */
  maxTokens?: number;
  session?: SessionConfig;
  white?: WhiteConfig;
  black?: BlackConfig;
  planner?: PlannerConfig;
  reader?: ReaderConfig;
  assistant?: AssistantConfig;
  fanout?: FanoutConfig;
}

export interface GraphDef {
  id: string;
  name?: string;
  version?: string;
  nodes: Record<string, NodeDef>;
  edges: Record<string, EdgeDef>;
  /** REJECT 循环上限，默认 5；0 = 首次 REJECT 即失败。 */
  maxLoopCount?: number;
  metadata?: Record<string, unknown>;
}

// ═══════════════════════════════════════════════════════════
// 编译产物
// ═══════════════════════════════════════════════════════════

export interface GraphDiagnostic {
  code: string;
  severity: "error" | "warning";
  message: string;
  nodeId?: string;
  edgeId?: string;
}

export interface NodePlan {
  id: string;
  name: string;
  kind: NodeKind;
  persona: string;
  tools: string[];
  model?: string;
  references?: string[];
  maxTokens?: number;
  session?: SessionConfig;
  white?: WhiteConfig;
  black?: BlackConfig;
  planner?: PlannerConfig;
  reader?: ReaderConfig;
  assistant?: AssistantConfig;
  fanout?: FanoutConfig;
  incoming: string[];
  outgoing: string[];
  requiredIncoming: string[];
  optionalIncoming: string[];
}

export interface EdgeChannelPlan {
  edgeId: string;
  from: string;
  to: string;
  required: boolean;
  annotation: EdgeAnnotation;
  enabled: boolean;
}

export interface ExecutionPlan {
  graphId: string;
  name: string;
  version: string;
  maxLoopCount: number;
  nodes: NodePlan[];
  edges: EdgeChannelPlan[];
  /** 按 required 边计算的拓扑阶段（Barrier 语义）。 */
  stages: string[][];
  /** 黑块汇：nodeId → outputPath。 */
  blackSinks: Record<string, string>;
}

export class CompileError extends Error {
  readonly graphId: string;
  readonly diagnostics: GraphDiagnostic[];

  constructor(graphId: string, diagnostics: GraphDiagnostic[]) {
    super(`编译图 '${graphId}' 失败：${diagnostics.map((d) => `[${d.code}] ${d.message}`).join("；")}`);
    this.name = "CompileError";
    this.graphId = graphId;
    this.diagnostics = diagnostics;
  }
}

// ═══════════════════════════════════════════════════════════
// 运行时
// ═══════════════════════════════════════════════════════════

export type NodeStateName =
  | "idle"
  | "ready"
  | "running"
  | "waiting"
  | "complete"
  | "failed";

/** 调度器端口：并发上限 / 预算准入。0 = 不限。 */
export interface Scheduler {
  readonly limit: number;
  /** 尝试占用一个并发槽；返回是否准入。 */
  tryAcquire(nodeId: string): boolean;
  release(nodeId: string): void;
  running(): string[];
}

/** 人类提问（监督层）。 */
export interface Question {
  id: string;
  nodeId: string;
  text: string;
  timestamp: number;
}

/** 监督端口：向人类提问并等待应答。 */
export interface Supervisor {
  ask(question: Omit<Question, "id" | "timestamp">): Promise<string>;
}

/** 孕育请求：父节点要求运行时创建一个临时子代理。 */
export interface SpawnRequest {
  /** 子代理 id；缺省由运行时生成。 */
  childId?: string;
  kind: NodeKind;
  persona: string;
  /** 子任务输入。 */
  input: string;
  tools?: string[];
}

export interface SpawnResult {
  childId: string;
  content: string;
  error?: string;
}

/** 传给节点执行器的钩子。 */
export interface NodeHooks {
  askHuman?(nodeId: string, text: string): Promise<string>;
  /** 孕育临时子代理并等待其结果（受控、串行于父节点回合内）。 */
  spawn?(parentNodeId: string, req: SpawnRequest): Promise<SpawnResult>;
}

/** 交接内容。骨架阶段为纯文本，后续可扩展为结构化块。 */
export type HandoffContent = string;

export interface NodeRequest {
  node: NodePlan;
  /** 上游交接内容（首个节点为空串）。 */
  input: HandoffContent;
  /** 第几次进入该节点（1 起；REJECT 回流会递增）。 */
  entry: number;
  /** 若为 REJECT 回流，携带验收理由。 */
  rejectReason?: string;
  /** 运行时注入的钩子（如监督提问）。 */
  hooks?: NodeHooks;
}

export interface NodeResult {
  content: HandoffContent;
  /** inspector 的结构化判定（由工具给出，不解析文本）。 */
  verdict?: "PASS" | "REJECT";
  reason?: string;
  /** planner 的结构化子任务清单（由工具给出）。 */
  plan?: string[];
  /** AI 助手的结构化需求（由工具给出）。 */
  spec?: Spec;
  error?: string;
}

export interface RuntimeEvent {
  seq: number;
  type: string;
  nodeId?: string;
  edgeId?: string;
  timestamp: number;
  data?: Record<string, unknown>;
}

export interface RuntimeReport {
  graphId: string;
  status: "completed" | "failed" | "blocked";
  events: RuntimeEvent[];
  outputs: Record<string, string>;
  loops: Record<string, number>;
}

// ═══════════════════════════════════════════════════════════
// 端口（核心依赖的边界）
// ═══════════════════════════════════════════════════════════

/** 节点执行器：一个节点一个实现（pi 会话是参考实现）。 */
export interface NodeExecutor {
  readonly nodeId: string;
  execute(req: NodeRequest): Promise<NodeResult>;
  /** 新开：清空节点记忆（新建会话）。 */
  reset(): Promise<void>;
  /** 手动刷新：重建上下文（保留记忆，重算投影）。 */
  refresh(): void;
  dispose(): void;
}

/** 事件汇：全量、有序、可重放。 */
export interface EventSink {
  emit(event: RuntimeEvent): void;
  list(): RuntimeEvent[];
}

export {
  isSafeRelativePath,
  isSafeId,
  assertSafeId,
  assertSafeFileComponent,
  assertSafeRelativePath,
  resolveWithin,
} from "./paths.ts";

/**
 * 检查点与恢复：运行时状态快照。
 * nodeState.pending 记录每条入边已到齐的消息（edgeId → content），
 * 恢复时据此重建 Barrier 现场。
 */
export interface PendingPayloadSnapshot {
  fromNodeUid: string;
  fromEntry: number;
  edgeKind: "required" | "optional" | "conditional" | "error" | "reject" | "return";
  content: string;
  attachments?: unknown[];
}

export interface NodeStateSnapshot {
  state: "idle" | "running" | "complete" | "failed";
  /** W21-1 / W29：完整 v2 节点状态（区分 idle/pruned/skipped/running/sustained/waiting/complete/failed）。 */
  runtimeStatus?: "idle" | "pruned" | "skipped" | "running" | "sustained" | "waiting" | "complete" | "failed";
  /** W21-1：是否被本次运行需求（严禁从 state !== "idle" 反推）。 */
  demanded?: boolean;
  entry: number;
  rejectCount: number;
  pending: Record<string, string>;
  /** W21-1：无损入边载荷（保留 fromEntry 与多模态 attachments）。 */
  pendingPayloads?: Record<string, PendingPayloadSnapshot>;
  /** W21-1：已判定不可达的入边集合（条件/异常未命中）。 */
  deadIncoming?: string[];
  /** REJECT 回流强制就绪（恢复时必须保留，否则 Barrier 永不开）。 */
  forceReady: boolean;
  /** W21-1：最近一次打回理由/原始输入/产出（用于重启后保持打回上下文）。 */
  lastRejectReason?: string;
  lastOriginalInput?: string;
  lastProducedOutput?: string;
  /** W21-1：P0-05 本轮挂起 Pin 标记。 */
  pinSuspended?: boolean;
  /** W21-1：source 节点按边已供应次数。 */
  suppliedEdges?: Record<string, number>;
  /** Wave C (RT-4)：执行器内部无损状态快照（如 FlowLoop 迭代进度）。 */
  executorState?: unknown;
}

export interface RuntimeBudgetSnapshot {
  totalUsd: number;
  totalTokens: number;
  extraBudgetUsd: number;
  startedAt?: number;
  /** W21-R4：已累计活跃运行耗时（排除暂停/等待/离线窗口），供 maxDurationMs 跨恢复精确计费。 */
  elapsedMs?: number;
  /** W21-R4：已放宽的额外时长预算（毫秒）。 */
  extraDurationMs?: number;
  /** W21-R4：已放宽的额外 Token 预算。 */
  extraTotalTokens?: number;
}

export interface RuntimeStateSnapshot {
  /** W21-1：检查点版本（缺失 = N-1 兼容快照；2 = 无损 v2 快照）。 */
  checkpointVersion?: 2;
  status: "running" | "paused" | "waiting" | "completed" | "failed" | "blocked" | "cancelled" | "interrupted";
  nodeState: Record<string, NodeStateSnapshot>;
  loops: Record<string, number>;
  outputs: Record<string, string>;
  /** W21-1：累计费用、token 与已批准追加额度。 */
  budget?: RuntimeBudgetSnapshot;
  /** W21-1：冻结的原始局部执行计划，避免续跑针对已变更留档重算出错。 */
  partialPlan?: unknown;
  /** W21-1：所有节点当前产出缓存（含非 sink 节点）。 */
  nodeOutputs?: Record<string, string>;
  /** W29/W30：return 回环边已执行计数（edgeId → count），用于断点恢复保留循环轮次。 */
  returnCounts?: Record<string, number>;
  /** Wave C (RT-4)：各节点执行器内部状态快照映射（nodeUid → executor snapshot）。 */
  executorStates?: Record<string, unknown>;
}

/** 节点消息（交接历史，零截断）。 */
export interface NodeMessage {
  nodeId: string;
  entry: number;
  input: string;
  output: string;
  verdict?: "PASS" | "REJECT";
  reason?: string;
  timestamp: number;
}

/** 事件流 + 检查点：全量、有序、可重放、可恢复。 */
export interface CheckpointStore extends EventSink {
  /** 写一份状态检查点（原子写，幂等覆盖最新）。 */
  checkpoint(state: RuntimeStateSnapshot, seq: number): void;
  latestCheckpoint(): { seq: number; state: RuntimeStateSnapshot } | undefined;
  appendMessage(msg: NodeMessage): void;
  listMessages(): NodeMessage[];
}

/** 产物域：原子写 + 版本化 + 冲突上报。 */
export interface ArtifactWrite {
  path: string;
  content: string;
  /** 期望的当前版本；缺省 = 不校验。 */
  expectedVersion?: number;
}

export interface ArtifactResult {
  ok: boolean;
  path: string;
  version: number;
  conflict?: string;
  error?: string;
}

export interface ArtifactStore {
  write(w: ArtifactWrite): Promise<ArtifactResult>;
  read(path: string): Promise<string | undefined>;
}

/** Wave C (RT-3)：内容寻址二进制大对象去重与血缘存储端口（由 @calcite/artifacts BlobStore 实现）。 */
export interface BlobStorePutMeta {
  mimeType?: string;
  ext?: string;
  producerNodeUid?: string;
  runId?: string;
  branchId?: string;
  entry?: number;
  sourceName?: string;
}

export interface BlobStorePutResult {
  blobHash: string;
  blobPath: string;
  blobUri: string;
  mimeType: string;
  sizeBytes: number;
  ext: string;
  deduplicated: boolean;
}

export interface BlobStorePort {
  putFile(filePath: string, meta?: BlobStorePutMeta): BlobStorePutResult;
  putBuffer(buf: Uint8Array, meta?: BlobStorePutMeta): BlobStorePutResult;
  getBlobPath(hash: string): string | undefined;
}

// ═══════════════════════════════════════════════════════════
// v2 契约（M0：非破坏性增量）
//
// 以下导出全部为新增符号；v1 的 `EdgeDef` / `ExecutionPlan` / `NodeKind`
// 保持原名原义不变。v2 中同名但语义不同的类型改以 `EdgeDefV2` /
// `ExecutionPlanV2` / `LegacyNodeKind` 导出，详见各定义处注释。
// ═══════════════════════════════════════════════════════════

export * from "./v2-types.ts";
export * from "./hashed-config-keys.ts";
export * from "./desktop-perception.ts";
export * from "./execution-environment.ts";
export * from "./tool-catalog.ts";
export * from "./secret-redactor.ts";
export * from "./diagnostics.ts";
export * from "./v2-ports.ts";
export * from "./errors.ts";
export * from "./canonical.ts";
export * from "./migrate.ts";
export * from "./conversation-selection.ts";
export * from "./knowledge-library.ts";
export * from "./vault.ts";
export * from "./system-capabilities.ts";
export * from "./app-specialist.ts";
export * from "./model-classification.ts";
export * from "./model-rankings.ts";
export * from "./triggers.ts";
export * from "./node-unit-spec.ts";
export * from "./selection-adapter.ts";
export * from "./storage-layout.ts";
export * from "./managed-run-port.ts";
export * from "./plugins.ts";
export * from "./workbench-kernel.ts";
export type * as Governance from "./governance.ts";
export { parseWorkerTuning, workerTuningKeys } from "./governance.ts";
export {
  missionBrief,
  parseHandoff,
  parseTaskReferences,
  REPORT_KINDS,
  NON_FINAL_DECISION_KINDS,
  effectiveReportKind,
  parseEscalationLink,
  isValidDeadlineMs,
  isExpired,
  nextWakeAt,
  remainingTurnMs,
} from "./governance.ts";
