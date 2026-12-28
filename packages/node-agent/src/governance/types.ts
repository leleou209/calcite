/**
 * G16 · Pi 指挥官治理工具类型与常量。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Governance as G } from "@calcite/contract";
import {
  COMMANDER_GOVERNANCE_TOOLS,
  type CommanderGovernanceToolId,
} from "../authority-skills.ts";

export type GovernanceToolId = CommanderGovernanceToolId;

export const GOVERNANCE_READONLY_TOOLS: readonly GovernanceToolId[] = COMMANDER_GOVERNANCE_TOOLS
  .filter((tool) => !tool.write)
  .map((tool) => tool.id);

export const GOVERNANCE_WRITE_TOOLS: readonly GovernanceToolId[] = COMMANDER_GOVERNANCE_TOOLS
  .filter((tool) => tool.write)
  .map((tool) => tool.id);

export const GOVERNANCE_TOOL_NAMES: readonly GovernanceToolId[] = COMMANDER_GOVERNANCE_TOOLS.map(
  (tool) => tool.id,
);

/** 条件挂载的扩展治理工具名（批派与横向留言板，按宿主能力动态注入）。 */
export const GOVERNANCE_EXTENDED_TOOL_NAMES = [
  "governance_dispatch_batch",
  "boardPost",
] as const;

export type GovernanceExtendedToolId = (typeof GOVERNANCE_EXTENDED_TOOL_NAMES)[number];

/** 归档产物摘要：让新会话在不读盘的前提下核对运行产出（不塞整份产物）。 */
export interface RunArtifactSummary {
  runId: string;
  nodeUid: string;
  /** 槽位留档轮次（1 起）。 */
  entry: number;
  status: string;
  /** 输出载荷的规范化摘要（与结果回执同一个算法）。 */
  digest: string;
  /** 归档条目相对工作区路径。 */
  path: string;
  bytes: number;
  /** 前若干行截断，只用于判断产出是否切题。 */
  head: string;
}

/** 与 proof 一起给出的产物摘录（有界，含 digest；用于逐条核对标准）。 */
export interface ReviewArtifactExcerpt {
  runId?: string;
  reportId?: string;
  status: string;
  digest: string;
  path?: string;
  bytes: number;
  excerpt: string;
  truncated: boolean;
  scannedBytes?: number;
  excerptBytes?: number;
  truncatedForScan?: boolean;
}

/** 负向声明（不存在/未找到/0 命中/not found/missing 等）与验收快照的差异提示。 */
export interface ReviewNegativeClaimHint {
  claim: string;
  observedAt: string;
  acceptanceAt: string;
  path?: string;
  matchedPath?: string;
  current: { exists: boolean; bytes?: number; matches?: number };
  changed: boolean;
  hint?: string;
}

/** 单条 proof 的验收证据。 */
export interface ReviewProofEvidence {
  criterionId: string;
  ref: string;
  artifact?: ReviewArtifactExcerpt;
  evidenceHint?: string;
  negativeClaimHint?: ReviewNegativeClaimHint;
}

/** 一份待验收子报告的冻结标准与证据视图。 */
export interface ChildReportEvidence {
  orderId: string;
  reportId: string;
  attempt: number;
  status: G.Order["status"];
  objective: string;
  criteria: Array<{ id: string; text: string }>;
  proofs: ReviewProofEvidence[];
}

/** 宿主为一回合注入的治理端口；收件箱参与动作编号派生，但绝不来自模型参数。 */
export interface GovernanceTurn {
  readJournal?: () => G.JournalEntry[];
  teamBrief?: G.TeamBrief;
  port: G.CommanderPort & G.CommanderPortExtensions;
  ctx: G.TurnContext;
  inbox: readonly string[];
  messages?: readonly G.Mail[];
  threads?: readonly G.DiscussionThread[];
  pendingChildThreads?: readonly G.DiscussionThread[];
  returnedEscalations?: readonly {
    fromOrderId: string;
    threadId: string;
    sourceKind: "report" | "request";
    sourceId: string;
    answer: string;
    childOrderId: string;
    childThreadId?: string;
    childReportId?: string;
    childRequestId?: string;
    references?: G.TaskReference[];
  }[];
  mountedCabinets?: readonly { id: string; title: string; folder: string; writable: boolean }[];
  /** 自动挂载的任务知识架摘要（含 brief/contracts/constraints 指针与摘要）。 */
  missionCabinet?: G.MissionCabinetInfo;
  /** 本任务活跃的运行时临时工人摘要（不改永久画布）。 */
  ephemeralWorkers?: readonly G.EphemeralWorkerSummary[];
  /** 团队留言板近期消息（只读投影）。 */
  boardMessages?: readonly unknown[];
  /** 可选宿主直连横向发帖回调（当 port.postBoardMessage 未提供时的兜底入口）。 */
  postBoardMessage?: (input: G.BoardPostInput) => Promise<G.BoardPostResult> | G.BoardPostResult;
  requests?: readonly G.RequestRecord[];
  children?: readonly G.Order[];
  reports?: readonly G.Report[];
  artifacts?: readonly RunArtifactSummary[];
  childReports?: readonly ChildReportEvidence[];
  snapshot?: {
    handoff?: G.OrderWrite["handoff"];
    order: G.Order;
    goals: readonly G.Goal[];
    steps: readonly G.Step[];
  };
  acceptedWork?: { runs?: readonly string[]; childReports?: readonly string[] };
  release?: () => void | Promise<void>;
  modelOverride?: { provider?: string; model?: string };
  requestTimeoutMs?: number;
  keepLease?: () => void;
}

/** 挂载到 Pi 的一次性工具集；回合结束后必须 close。 */
export interface GovernanceToolset {
  readonly tools: ToolDefinition[];
  readonly names: readonly GovernanceToolId[];
  readonly actionId: string;
  readonly closed: boolean;
  readonly wrote: boolean;
  close(): Promise<void>;
}

export interface IssueOrderArgs {
  references?: G.TaskReference[];
  stepId: string;
  objective: string;
  criteria: G.Order["criteria"];
  limits: (Partial<G.Limits> & { maxCostMicros?: number }) | undefined;
}

export interface RunStepArgs {
  stepId: string;
  target: G.StepTarget;
}

export interface ReviewArgs {
  target: G.ReviewTarget;
  decision: G.Decision;
}

export interface ReviewStepArgs {
  stepId: string;
  runId: string;
  decision: G.Decision;
}

export interface WaitArgs {
  stepIds: string[];
  untilMs: number;
}

export type BoardPostArgs = G.BoardPostInput;
