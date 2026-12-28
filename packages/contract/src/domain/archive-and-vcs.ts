/**
 * @calcite/contract domain module — archive-and-vcs
 * Pure types and pure functions (zero Node/DOM/React runtime dependencies).
 */
import type { EdgeKind } from "./graph.ts";
import type { MediaAttachment } from "./media-and-mounts.ts";
import type { AttentionEdgeScore, BundleItem, PortDataType } from "./nodes.ts";

// ═══════════════════════════════════════════════════════════
// 2.4 / 4 槽位层级留档、标脏与分叉
// ═══════════════════════════════════════════════════════════

export type AssuranceLevel = "recorded" | "correlated" | "attested";

export interface ConditionCheck {
  /** 对 runSnapshot 中 acceptance 逐字冻结，禁止改写。 */
  criterion: string;
  met: true | false | "unverifiable";
  /** 仅由内核从真实 tool_call/artifact 关联填充。 */
  evidenceRef?: string;
  /** W21-5：人类可读的证据说明（如文件行号/核验摘要），与机器 traceId 语义分离。 */
  evidenceNote?: string;
}

export interface CostMetrics {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  estimatedUsd: number;
  durationMs: number;
  model: string;
  /** Provider 未返回 usage 时按字符数估算兜底（同时发射 cost_usage_missing 事件）。 */
  estimated?: boolean;
}

/** 入边载荷留档。 */
export interface SlotInputPayload {
  fromNodeUid: string;
  fromEntry: number;
  edgeKind: EdgeKind;
  content: string;
  /** W7-1：随该入边投递的媒体素材附件。 */
  attachments?: MediaAttachment[];
  /** 连线推导的数据模态类型。 */
  dataType?: PortDataType;
  /** 合并类（collection）或封包类（packet）结构化打包项。 */
  bundleItems?: BundleItem[];
}

/** 出口载荷（留档或 Pin 共用）。 */
/** W27：OpenUI 三位一体交互视图产物（DSL 原文 + 系统直注事实数据 + 可回放交互状态）。 */
export type CalciteUiFormat = "openui-v1";
export type CalciteUiKind = "assistant" | "gate" | "judge" | "governance" | "deliverable";

export interface CalciteUiArtifact {
  format: CalciteUiFormat;
  dsl: string;
  dataBindings?: Record<string, unknown>;
  interactionState?: Record<string, unknown>;
  summaryText?: string;
  meta?: {
    title?: string;
    kind?: CalciteUiKind;
    generatedAt?: number;
  };
}

export type VerdictItemAction = "approve" | "waive" | "reject";

export interface VerdictItemDecision {
  decision: VerdictItemAction;
  note?: string;
}

export interface SlotOutputPayload {
  content: string;
  verdict?: "PASS" | "REJECT";
  route?: string;
  /** 稀疏多路激活命中的全部路由分支名列表（神经门控并行唤醒）。 */
  routes?: string[];
  /** 各候选分支的校准激活概率（0..1，供画布连线热力与审计展示）。 */
  routeScores?: Record<string, number>;
  /** 决策模型给出的整体置信度（0..1）。 */
  decisionConfidence?: number;
  /** 注意力汇聚各入边打分与裁剪记录（key = edgeId）。 */
  attentionScores?: Record<string, AttentionEdgeScore>;
  reason?: string;
  plan?: string[];
  /** 合并类（collection）或封包类（packet）打包透传项。 */
  bundleItems?: BundleItem[];
  spec?: Record<string, unknown>;
  conditions?: ConditionCheck[];
  exitCode?: number;
  error?: string;
  /** W7-1：本节点产出的媒体素材附件（source 透传 / 执行器回传）。 */
  attachments?: MediaAttachment[];
  /** W27：与本槽位输出绑定的可回放 OpenUI 视图产物。 */
  uiArtifact?: CalciteUiArtifact;
}

/** 产物引用（版本化写入的锚点）。 */
export interface ArtifactRef {
  path: string;
  version: number;
  producerNodeUid: string;
}

/** 节点某一次进入的完整留档记录（锚定 graphId + branchId + nodeUid + entry）。 */
export interface SlotEntryRecord {
  /** 从 1 递增（含 REJECT 循环与局部重做）。 */
  entry: number;
  runId: string;
  branchId: string;
  nodeUid: string;
  timestamp: number;
  status: "completed" | "failed" | "rejected" | "bypassed" | "waiting";
  /** 入口留档：按入边精确保存收到的全部输入。 */
  inputsByEdge: Record<string, SlotInputPayload>;
  /** 入口读取到的黑板快照版本号。 */
  blackboardReadVersions: Record<string, number>;
  rejectReason?: string;
  /** 工作区副作用锚点：本轮执行前/后的私有 Git Ref。 */
  workspaceSnapBefore?: string;
  workspaceSnapAfter?: string;
  /** 标脏检测双哈希。 */
  inputHash: string;
  configHash: string;
  /**
   * 实际投递载荷与哈希（P0-02）：edgeId → 真正下发给该边的 content 及其规范化 SHA-256。
   * judge PASS / planner plan_json / bypass / Pin 一律以本字段为 effectiveOutputHash 唯一来源。
   */
  deliveredByEdge?: Record<string, { content: string; hash: string }>;
  /** 出口留档。 */
  output: SlotOutputPayload;
  /** W27：顶层直达的可回放 OpenUI 视图产物（与 output.uiArtifact 保持一致，便于离线审计回放）。 */
  uiArtifact?: CalciteUiArtifact;
  /** 本轮产出的文件/产物引用。 */
  artifactRefs: ArtifactRef[];
  /** 本轮工具留痕 ID 列表（指向 tools.jsonl）。 */
  toolTraceIds: string[];
  assurance: AssuranceLevel;
  cost?: CostMetrics;
}

/** Pin 冻结时锁定的出口载荷。 */
export interface SlotPinPayload {
  content: string;
  verdict?: "PASS" | "REJECT";
  route?: string;
  plan?: string[];
  spec?: Record<string, unknown>;
}

/** 节点槽位 Pin（手改交接物并冻结）。 */
export interface SlotPinState {
  pinned: boolean;
  pinnedAt: number;
  /** 基于哪个 entry 冻结（可空 = 纯手工注入 mock 数据）。 */
  sourceEntry?: number;
  /** 用户手改或锁定的出口载荷，后续运行直接喂给下游。 */
  payload: SlotPinPayload;
  note?: string;
}

export type StaleStatus = "fresh" | "stale" | "empty" | "pinned" | "muted" | "bypassed";

export type StaleReasonCode =
  | "upstream_output_changed"
  | "node_config_changed"
  | "prefab_updated"
  | "blackboard_changed"
  | "upstream_cleared"
  | "upstream_stale"
  | "never_executed";

export interface StaleReason {
  code: StaleReasonCode;
  /** 变动来源的 nodeUid / prefabId / blackboardKey。 */
  sourceId?: string;
  detail: string;
}

export interface StaleState {
  nodeUid: string;
  status: StaleStatus;
  latestEntry?: number;
  reasons: StaleReason[];
}

export interface ExecutionBranch {
  /** "main" 或 "br-<timestamp>-<rand>"。 */
  id: string;
  name: string;
  parentBranchId?: string;
  forkedAtNodeUid?: string;
  forkedAtEntry?: number;
  createdAt: number;
  description?: string;
  /** 分叉点锚定的工作区私有快照（切换分支执行时提示可回滚到此）。 */
  anchorSnap?: string;
}

// ── 局部执行规划与清理 ──

export type PartialExecTarget =
  | { mode: "full" }
  | { mode: "dirty_only" }
  | { mode: "replay_from_node"; nodeUid: string; rollbackWorkspace?: boolean }
  | { mode: "run_single_node"; nodeUid: string; rollbackWorkspace?: boolean }
  | { mode: "run_to_node"; nodeUid: string };

export interface PartialExecPlan {
  target: PartialExecTarget;
  /** 真正需要执行的节点有序集合。 */
  nodesToExecute: string[];
  /** 可直接命中缓存/Pin 跳过的节点。 */
  nodesReusedFromSlot: string[];
  /** 被 Mute 剪枝或惰性裁剪掉的节点。 */
  nodesPruned: string[];
  /** 若需工作区回滚，标明目标快照指针。 */
  rollbackSnapRef?: string;
}

export interface ClearOptions {
  /** 是否连带清空下游所有可达节点的留档。 */
  includeDownstream: boolean;
  /** 是否同步重置这些节点的 pi 会话记忆。 */
  clearSessions: boolean;
  /** 若清空包含写文件节点，是否把工作区回滚到最上游被清节点的 workspaceSnapBefore。 */
  rollbackWorkspace?: boolean;
  /** 是否跳过已被用户 Pin 冻结的节点（默认 true）。 */
  preservePinned?: boolean;
  /** 显式强制穿透 Pin 边界（默认 false；开启时 preservePinned 不再阻断 BFS 扩散）。 */
  forceThroughPinned?: boolean;
}

export interface ClearReport {
  clearedNodeUids: string[];
  skippedPinnedUids: string[];
  clearedEntryCount: number;
  rolledBackToSnap?: string;
  /** 因 Pin 保护而被截断扩散的边界节点 uid（UI 提示用户是否强制穿透）。 */
  pinBlockedBoundaryUids?: string[];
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

// ═══════════════════════════════════════════════════════════
// 4.3 工作区副作用控制（@calcite/vcs 端口）
// ═══════════════════════════════════════════════════════════

export interface FileDiffSummary {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  additions: number;
  deletions: number;
  /** 统一 diff 文本（按需加载；超限截断）。 */
  patch?: string;
  /** 单文件超限被截断时置 true。 */
  truncated?: boolean;
}

export interface WorktreeHandle {
  id: string;
  nodeUid: string;
  /** .calcite/worktrees/<runId>-<nodeUid> */
  dir: string;
  branchName: string;
  baseSnapRef: string;
}

export interface MergeResult {
  ok: boolean;
  mergedSnapRef?: string;
  /** 若冲突，严禁静默覆盖，返回冲突文件清单转交人工闸门。 */
  conflicts?: string[];
}

export interface WorkspaceVcsPort {
  readonly kind: "git" | "copy_fallback";
  /** 非 Git 降级时为 false，运行时强制同批写节点串行。 */
  readonly supportsParallelWriteIsolation?: boolean;

  isGitRepo(workspaceDir: string): Promise<boolean>;

  /** 捕获工作区完整树快照（临时索引 + 私有 refs，绝不触碰 HEAD/暂存区）。 */
  captureSnapshot(
    workspaceDir: string,
    meta: { runId: string; nodeUid: string; phase: "before" | "after" },
  ): Promise<string>;

  /** 将工作区恢复至指定快照（默认先备份当前脏改动）。 */
  restoreSnapshot(
    workspaceDir: string,
    snapRef: string,
    opts?: { mode?: "hard" | "backup_dirty_first" },
  ): Promise<{ backupSnapRef?: string }>;

  diffSnapshots(
    workspaceDir: string,
    snapA: string,
    snapB: string,
    opts?: { includePatch?: boolean },
  ): Promise<FileDiffSummary[]>;

  acquireWorktree(
    workspaceDir: string,
    req: { runId: string; nodeUid: string; baseSnapRef: string },
  ): Promise<WorktreeHandle>;

  mergeWorktree(workspaceDir: string, handle: WorktreeHandle): Promise<MergeResult>;

  releaseWorktree(workspaceDir: string, handle: WorktreeHandle): Promise<void>;

  /** GC 清理超过保留策略的私有 refs/calcite/snaps/*。 */
  pruneSnapshots(workspaceDir: string, keepSnapRefs: Set<string>): Promise<{ pruned: number }>;
}

