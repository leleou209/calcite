/**
 * @calcite/daemon · U05 runs —— 共享内部类型、错误类、纯辅助函数与 RunController 窄宿主接口。
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { SlotArchiveStore, PartialExecTarget, SlotEntryRecord } from "@calcite/archive";
import type { FileArtifactStore } from "@calcite/artifacts";
import type { RunViewProjector, ToolTraceLogger } from "@calcite/audit";
import type {
  CostMetrics,
  ExecutorFactoryV2,
  GraphTopologyDef,
  NodeConfig,
  NodePrefabDef,
  NodePrimitive,
  RunKind,
  RunStatus,
  RuntimeEvent,
  WorkspaceVcsPort,
} from "@calcite/contract";
import { redactErrorSecrets, resolveNodeClass } from "@calcite/contract";
import {
  CHAMBER_INPUT_BUS_UID,
  CHAMBER_OUTPUT_BUS_UID,
  CHAMBER_VIRTUAL_IN_PREFIX,
  CHAMBER_VIRTUAL_OUT_PREFIX,
  CHAMBER_VIRTUAL_TEST_SINK_UID,
  diagnoseAuthorityTree,
  type GraphEditor,
  type GraphPackageStore,
} from "@calcite/graph";
import type { CalciteModelService } from "@calcite/node-agent";
import type { PrefabRegistry } from "@calcite/prefab";
import type { CopilotPort } from "@calcite/rpc";
import type { MessageFlowRuntimeV2 } from "@calcite/runtime";
import type {
  RunMetaStore,
  RunStore,
  WorkspaceCatalog as WorkspaceCatalogStore,
} from "@calcite/store";
import type {
  GateDecision as StoredGateDecision,
  GateRequest as StoredGateRequest,
  SupervisionStore,
} from "@calcite/supervision";
import type { DaemonEventHub } from "../../event-hub.ts";
import type { WorkspaceWriteLock } from "../../write-lock.ts";

export interface DaemonRunControllerDeps {
  vault?: import("@calcite/contract").VaultPort;
  workspaceDir: string;
  catalog: WorkspaceCatalogStore;
  packageStore: GraphPackageStore;
  prefabs: PrefabRegistry;
  editor: GraphEditor;
  archive: SlotArchiveStore;
  artifacts: FileArtifactStore;
  supervision: SupervisionStore;
  hub: DaemonEventHub;
  lock: WorkspaceWriteLock;
  vcs: WorkspaceVcsPort;
  executorFactory: ExecutorFactoryV2;
  /** 可选 System One 多输入注意力汇聚评估器。 */
  attentionEvaluator?: import("@calcite/runtime").AttentionJoinEvaluator;
  /** 按子图深度创建执行器工厂（子图递归时透传 subgraphDepth，确保深度熔断真实生效）。 */
  executorFactoryWithDepth?: (subgraphDepth: number) => ExecutorFactoryV2;
  /** 解析 `mount://<alias>/<rel>` 为宿主机真实路径（供 RuntimeV2 sink 附件导出使用）。 */
  resolveMountUri?: (uri: string, mode?: "read" | "write") => string | undefined;
  /** 与 FileArtifactStore 对齐的产物及附件导出根目录。 */
  artifactExportRootDir?: string;
  /** W3-2：内置 Pi ModelService（可选；测试注入 mock executor 时可不配）。 */
  modelService?: CalciteModelService;
  /** 测试注入 mock executor 时跳过模型预检。 */
  skipModelPrecheck?: boolean;
  copilot: CopilotPort;
  /**
   * G22：受管运行结束（成功/失败/中止）后唤醒对应治理域。
   * 只报告受管运行，普通用户运行不触发治理调度。
   */
  onManagedRunEnd?: (domain: { rootGraphId: string; branchId: string }) => void;
  now?: () => number;
}

/** W20-5：非法 goal 类型（非字符串/对象）→ 422。 */
export class UnprocessableGoalError extends Error {
  readonly code = "UNPROCESSABLE_ENTITY";
  constructor(message: string) {
    super(message);
    this.name = "UnprocessableGoalError";
  }
}

/** 业务/参数语义校验失败（HTTP 422 UNPROCESSABLE_ENTITY）。 */
export class UnprocessableEntityError extends Error {
  readonly code = "UNPROCESSABLE_ENTITY";
  readonly httpStatus = 422;
  constructor(message: string) {
    super(message);
    this.name = "UnprocessableEntityError";
  }
}

/** W20-6：RPC 黑板写前置校验失败（code 由 rpc 层映射 422/409）。 */
export class BlackboardWriteError extends Error {
  readonly code: "BLACKBOARD_KEY_NOT_DECLARED" | "VERSION_CONFLICT";
  constructor(code: "BLACKBOARD_KEY_NOT_DECLARED" | "VERSION_CONFLICT", message: string) {
    super(message);
    this.name = "BlackboardWriteError";
    this.code = code;
  }
}

/** W21-2：终态 / 不可恢复运行续跑拒绝（HTTP 409 Conflict）。 */
export class RunNotResumableError extends Error {
  readonly code = "VERSION_CONFLICT";
  readonly httpStatus = 409;
  readonly domainCode = "RUN_NOT_RESUMABLE";
  constructor(runId: string, status: RunStatus) {
    super(`运行已处于不可恢复状态（${status}），拒绝续跑：${runId}`);
    this.name = "RunNotResumableError";
  }
}

/** U1-1：图包存在活跃运行时拒绝删除（HTTP 409 Conflict）。 */
export class GraphBusyError extends Error {
  readonly code = "VERSION_CONFLICT";
  readonly httpStatus = 409;
  readonly domainCode = "GRAPH_BUSY";
  constructor(graphId: string) {
    super(`图包 '${graphId}' 存在活跃运行，请先取消后再删除`);
    this.name = "GraphBusyError";
  }
}

export const STRICT_GRAPH_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
export const PORTABLE_BUNDLE_FORMAT = "calcite.portable.v1";

export const RESUMABLE_RUN_STATUSES: ReadonlySet<RunStatus> = new Set([
  "paused",
  "waiting",
  "interrupted",
]);

export const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set([
  "completed",
  "failed",
  "blocked",
  "cancelled",
]);

export const ERROR_EVENT_TYPES = new Set([
  "node_failed",
  "run_failed",
  "run_ended",
  "node_error_routed",
  "vcs_worktree_unavailable",
  "node_rejected",
]);

export interface ActiveRun {
  runId: string;
  graphId: string;
  branchId: string;
  dir: string;
  runtime: MessageFlowRuntimeV2;
  runStore: RunStore;
  metaStore: RunMetaStore;
  tools: ToolTraceLogger;
  release: () => void;
  status: RunStatus;
  promise: Promise<unknown> | null;
  /** 受管运行（治理 runStep）；成本由订单预留/结算负责，不进入无人唤醒的预算等待。 */
  managed?: boolean;
  /** 终态通知：延后至 release() 与 activeRuns.delete() 之后广播，确保队列续跑不撞锁。 */
  terminalNotice?: { status: RunStatus; error?: string };
}

export interface GateWaiter {
  request: StoredGateRequest;
  resolve: (decision: GateDecisionRecord) => void;
  reject: (err: Error) => void;
}

/** 闸门决策（在监督域结构上附带 ask_human 的 comment / chosenOption 透传字段）。 */
export interface GateDecisionRecord extends StoredGateDecision {
  comment?: string;
  chosenOption?: string;
}

export interface RunSummaryItem {
  runId: string;
  graphId: string;
  branchId: string;
  status: RunStatus;
  goal: string;
  costUsd: number;
  createdAt: number;
  updatedAt: number;
  endedAt: number | null;
  runKind: RunKind;
  targetMode?: PartialExecTarget["mode"];
  parentRun?: { runId: string; nodeUid: string };
  chamberPath?: string[];
  chamberTest?: boolean;
  rootGraphId?: string;
}

export interface RunOutputSummaryItem {
  nodeUid: string;
  label: string;
  graphId: string;
  subRunId?: string;
  parentNodeUid?: string;
  entry: number;
  status: SlotEntryRecord["status"];
  verdict?: "PASS" | "REJECT";
  contentPreview: string;
  artifacts: string[];
  attachmentsCount: number;
  costUsd: number;
}

export interface RunOutputsSummaryResult {
  runId: string;
  graphId: string;
  totalEntries: number;
  outputs: RunOutputSummaryItem[];
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isAbsoluteLocalPath(raw: string): boolean {
  const s = raw.trim();
  if (!s) return false;
  if (/^[a-zA-Z]:[\\/]/.test(s)) return true;
  if (/^\\\\/.test(s)) return true;
  if (/^file:\/\//i.test(s)) return true;
  if (/^\/(?!\/)/.test(s)) return true;
  return false;
}

export function sanitizeSecretsDeep<T>(value: T): T {
  if (typeof value === "string") {
    return redactErrorSecrets(value) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeSecretsDeep(item)) as unknown as T;
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeSecretsDeep(v);
    }
    return out as T;
  }
  return value;
}

export function sanitizeConfigObjectForPortability(
  cfg: Record<string, unknown>,
  opts: {
    stripMountGrants: boolean;
    stripLocalPaths: boolean;
    onMountGrantStripped?: () => void;
    onLocalPathStripped?: (field: string) => void;
  },
): void {
  if (opts.stripMountGrants && "mountGrants" in cfg) {
    const grants = cfg.mountGrants;
    if (Array.isArray(grants) && grants.length > 0) {
      opts.onMountGrantStripped?.();
    }
    delete cfg.mountGrants;
  }
  if (opts.stripLocalPaths) {
    if (isPlainRecord(cfg.script) && typeof cfg.script.cwd === "string" && isAbsoluteLocalPath(cfg.script.cwd)) {
      delete cfg.script.cwd;
      opts.onLocalPathStripped?.("script.cwd");
    }
    if (Array.isArray(cfg.references)) {
      const before = cfg.references.length;
      cfg.references = cfg.references.filter((ref) => {
        if (typeof ref === "string") return !isAbsoluteLocalPath(ref);
        if (isPlainRecord(ref)) {
          const p = typeof ref.path === "string" ? ref.path : typeof ref.uri === "string" ? ref.uri : "";
          return !isAbsoluteLocalPath(p);
        }
        return true;
      });
      if ((cfg.references as unknown[]).length !== before) {
        opts.onLocalPathStripped?.("references");
      }
    }
    if (Array.isArray(cfg.attachments)) {
      const before = cfg.attachments.length;
      cfg.attachments = cfg.attachments.filter((att) => {
        if (isPlainRecord(att) && typeof att.uri === "string") {
          return !isAbsoluteLocalPath(att.uri);
        }
        return true;
      });
      if ((cfg.attachments as unknown[]).length !== before) {
        opts.onLocalPathStripped?.("attachments");
      }
    }
    if (isPlainRecord(cfg.source) && Array.isArray(cfg.source.attachments)) {
      const before = cfg.source.attachments.length;
      cfg.source.attachments = cfg.source.attachments.filter((att) => {
        if (isPlainRecord(att) && typeof att.uri === "string") {
          return !isAbsoluteLocalPath(att.uri);
        }
        return true;
      });
      if ((cfg.source.attachments as unknown[]).length !== before) {
        opts.onLocalPathStripped?.("source.attachments");
      }
    }
  }
}

export function sanitizeGraphNodesForPortability(
  nodesRecord: Record<string, unknown>,
  opts: {
    stripMountGrants: boolean;
    stripLocalPaths: boolean;
    strippedMountNodes: string[];
    strippedPathNodes: string[];
  },
): void {
  for (const [uid, rawNode] of Object.entries(nodesRecord)) {
    if (!isPlainRecord(rawNode)) continue;
    if (isPlainRecord(rawNode.overrides)) {
      sanitizeConfigObjectForPortability(rawNode.overrides, {
        stripMountGrants: opts.stripMountGrants,
        stripLocalPaths: opts.stripLocalPaths,
        onMountGrantStripped: () => {
          if (!opts.strippedMountNodes.includes(uid)) opts.strippedMountNodes.push(uid);
        },
        onLocalPathStripped: () => {
          if (!opts.strippedPathNodes.includes(uid)) opts.strippedPathNodes.push(uid);
        },
      });
      if (isPlainRecord(rawNode.overrides.chamber) && isPlainRecord(rawNode.overrides.chamber.nodes)) {
        sanitizeGraphNodesForPortability(rawNode.overrides.chamber.nodes, opts);
      }
    }
    if (isPlainRecord(rawNode.chamber) && isPlainRecord(rawNode.chamber.nodes)) {
      sanitizeGraphNodesForPortability(rawNode.chamber.nodes, opts);
    }
  }
}

export function sanitizeGraphSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 36);
  if (!cleaned) return "workflow";
  return /^[a-z0-9]/.test(cleaned) ? cleaned : `g-${cleaned}`;
}

export function canonicalPrefabComparable(prefab: NodePrefabDef): string {
  const clone = structuredClone(prefab) as unknown as Record<string, unknown>;
  delete clone.version;
  delete clone.builtin;
  const sortKeys = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortKeys);
    if (isPlainRecord(v)) {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v).sort()) {
        if (v[k] !== undefined) out[k] = sortKeys(v[k]);
      }
      return out;
    }
    return v;
  };
  return JSON.stringify(sortKeys(clone));
}

export function isVirtualChamberWiringUid(uid: string): boolean {
  return (
    uid === CHAMBER_INPUT_BUS_UID ||
    uid === CHAMBER_OUTPUT_BUS_UID ||
    uid === CHAMBER_VIRTUAL_TEST_SINK_UID ||
    uid.startsWith(CHAMBER_VIRTUAL_IN_PREFIX) ||
    uid.startsWith(CHAMBER_VIRTUAL_OUT_PREFIX)
  );
}

/**
 * 判定节点是否真正需要通用 LLM/Chat 模型（与 DefaultExecutorFactoryV2.create 分派严格对齐）。
 */
export function nodeRequiresLlmModel(primitive: NodePrimitive, config: NodeConfig): boolean {
  if (config.externalAgent?.enabled === true) return false;
  if (config.mcpToolNode?.enabled === true) return false;
  if (config.appSpecialist !== undefined) return false;
  if (config.authority?.role === "assistant" || config.assistantProxy !== undefined) return false;
  const nodeClass = resolveNodeClass(primitive, config);
  if (
    nodeClass === "bundle_ops" ||
    nodeClass === "knowledge" ||
    nodeClass === "collection" ||
    nodeClass === "media_image" ||
    nodeClass === "media_video" ||
    nodeClass === "wiring" ||
    nodeClass === "resource" ||
    nodeClass === "delivery" ||
    nodeClass === "script" ||
    nodeClass === "gate" ||
    nodeClass === "chamber" ||
    nodeClass === "subgraph"
  ) {
    return false;
  }
  if (primitive === "judge" && config.verifier?.mode === "compare_picker") {
    return false;
  }
  return primitive === "worker" || primitive === "judge";
}

export function sanitizeRuntimeEventSecrets(ev: RuntimeEvent): RuntimeEvent {
  if (!ev.data || !ERROR_EVENT_TYPES.has(ev.type)) return ev;
  let changed = false;
  let nextData: Record<string, unknown> | undefined;
  for (const key of ["error", "reason", "message"] as const) {
    const val = ev.data[key];
    if (typeof val === "string") {
      const safe = redactErrorSecrets(val);
      if (safe !== val) {
        if (!nextData) nextData = { ...ev.data };
        nextData[key] = safe;
        changed = true;
      }
    }
  }
  return changed && nextData ? { ...ev, data: nextData } : ev;
}

export function mergeCostMetrics(a: CostMetrics, b: CostMetrics): CostMetrics {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    estimatedUsd: a.estimatedUsd + b.estimatedUsd,
    durationMs: a.durationMs + b.durationMs,
    model: b.model || a.model,
  };
}

/**
 * 供 `apps/daemon/src/modules/runs/*` 子模块协作的窄宿主接口。
 */
export interface RunControllerHost {
  readonly d: DaemonRunControllerDeps;
  readonly now: () => number;
  readonly projector: RunViewProjector;
  readonly activeRuns: Map<string, ActiveRun>;
  readonly gateWaiters: Map<string, GateWaiter>;
  readonly runIndex: Map<string, { graphId: string; summary: RunSummaryItem }>;
  runIndexLoaded: boolean;
  readonly graphSeqs: Map<string, number>;
  readonly managedReadSlots: Map<string, { active: number; waiters: Array<() => void> }>;
  readonly managedWriteSlots: Map<string, { active: number; queued: number }>;
  readonly runLifecycleListeners: Set<
    (info: { runId: string; graphId: string; status: RunStatus; error?: string }) => void
  >;
  nextRunId(): string;
  nextGraphSeq(graphId: string): number;
  notifyRunLifecycle(info: { runId: string; graphId: string; status: RunStatus; error?: string }): void;
  activeBranch(graphId: string): string;
  requireTopology(graphId: string): GraphTopologyDef;
  requireRun(runId: string): ActiveRun;
  runDir(graphId: string, runId: string): string;
  findRun(runId: string): { graphId: string; dir: string; metaStore: RunMetaStore; tools: ToolTraceLogger } | undefined;
  isChamberArchiveGraph(graphId: string): boolean;
  acceptanceOf(nodeUid: string, topology: GraphTopologyDef): string[] | undefined;
  runtimeExportOptions(assetGraphId?: string): {
    resolveMountUri?: (uri: string, mode?: "read" | "write") => string | undefined;
    artifactExportRootDir?: string;
    assetGraphId?: string;
  };
  handleRuntimeEvent(
    runId: string,
    runStore: RunStore,
    metaStore: RunMetaStore,
    ev: RuntimeEvent,
  ): void;
  appendToolTrace(
    tools: ToolTraceLogger,
    runId: string,
    trace: import("@calcite/contract").ToolTraceRecord,
    extra?: { subRunId?: string; parentNodeUid?: string },
  ): import("@calcite/audit").ToolTraceLine;
  emitRunEvent(runStore: RunStore, runId: string, ev: RuntimeEvent): RuntimeEvent;
  eventsAfter(runId: string, afterSeq: number): RuntimeEvent[];
  resumeRun(runId: string, grantExtraBudgetUsd?: number): Promise<{ resumed: true }>;
  refreshVcs(): Promise<void>;
  loadLatestRunTopologyForGraph(graphId: string): GraphTopologyDef | undefined;
  startChamberTest(
    graphId: string,
    branchId: string,
    rootTopology: GraphTopologyDef,
    input: Record<string, unknown>,
  ): Promise<{
    runId: string;
    chamberGraphId: string;
    outputPinSinkUids: Record<string, string>;
  }>;
}

export function assertAuthorityStructure(topology: GraphTopologyDef, prefabs: PrefabRegistry): void {
  const errors = diagnoseAuthorityTree(topology, prefabs).filter((diag) => diag.severity === "error");
  if (errors.length === 0) return;
  throw new UnprocessableEntityError(
    `治理结构校验失败，拒绝启动：${errors
      .map((diag) => `[${diag.code}] ${diag.message}`)
      .join("；")}`,
  );
}

export function requireString(v: unknown, name: string): string {
  if (typeof v !== "string" || v.length === 0) throw new Error(`缺少字符串参数：${name}`);
  return v;
}

export function countFilesRecursive(dir: string): number {
  if (!existsSync(dir)) return 0;
  let count = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      count += countFilesRecursive(full);
    } else {
      count += 1;
    }
  }
  return count;
}
