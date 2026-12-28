/**
 * @calcite/copilot —— 助手根治理工具类型与常量（M1 · G17）。
 */
import type { Governance as G } from "@calcite/contract";
import { ASSISTANT_WRITE_OR_EXEC_TOOLS } from "../tools.ts";

/** 助手根必选基础治理工具名（所有治理宿主均装配，保持 11 项稳定契约）。 */
export const ASSISTANT_GOVERNANCE_TOOL_NAMES = [
  "governance_start",
  "governance_view",
  "governance_plan",
  "governance_delegate",
  "governance_organize",
  "governance_decide",
  "governance_sign",
  "governance_report",
  "governance_request",
  "governance_revise_root",
  "governance_stop_root",
] as const;

/** 助手根 Swarm 条件扩展治理工具名（按宿主批量/直派/留言板/中途纠偏能力动态装配）。 */
export const ASSISTANT_GOVERNANCE_SWARM_TOOL_NAMES = [
  "governance_dispatch_batch",
  "governance_run_step",
  "governance_review_step",
  "governance_board_post",
  "governance_steer",
] as const;

/** 自主治理回合（dispatch）仅保留的精简只读/知识架助手工具，剥离 validate_ops 及无关交互/UI/专员工具。 */
export const GOVERNANCE_TURN_ASSISTANT_TOOL_ALLOWLIST: ReadonlySet<string> = new Set<string>([
  "read_workspace_file",
  "search_workspace_files",
  "browse_directory",
  "list_prefabs",
  "inspect_node",
  "inspect_graph",
  "vault_tree",
  "vault_search",
  "vault_read",
  "vault_write",
  "vault_append",
  "web_search",
]);

/**
 * 治理绑定会话必须隐藏并拒绝的助手工具：
 * 直接写图/执行工具 + submit_proposal（提案经 UI apply 会走 graph.apply，绕过治理端口）。
 */
export const ASSISTANT_GOVERNANCE_FORBIDDEN_TOOLS: ReadonlySet<string> = new Set<string>([
  ...ASSISTANT_WRITE_OR_EXEC_TOOLS,
  "submit_proposal",
  "build_graph_patch",
  "run_and_diagnose",
]);

export type AssistantGovernanceToolName = (typeof ASSISTANT_GOVERNANCE_TOOL_NAMES)[number];

/** 开单输入：threadId / domain / 幂等键由宿主补入，模型不可提供。 */
export interface AssistantGovernanceStartInput {
  objective: string;
  criteria: G.Order["criteria"];
  /** 默认无预算路径可省略/部分提交；cost 缺省 0，结构上限由宿主补齐。 */
  limits?: Partial<G.Limits> & { maxCostMicros?: number };
  /** 可选硬截止（仅用户经受信任控制路径设置；助手工具不暴露模型可写硬截止）。 */
  deadlineMs?: number;
  mode: G.Order["mode"];
  policy: Omit<G.Policy, "revision">;
  idempotencyKey: string;
  /** 显式取代当前会话的活跃根任务（旧根停止并保留历史，随后创建新根任务）。 */
  supersede?: { orderId: string; expectedRevision: number; reason?: string };
  /** 显式允许与现有活跃根任务并发运行（默认 false 保留 active_root_exists 防护）。 */
  allowConcurrent?: boolean;
}

export interface AssistantGovernanceActiveRoot {
  orderId: string;
  revision: number;
  status: G.Order["status"];
  objective: string;
  criteria: readonly { id: string; text: string }[];
  deadlineMs?: number;
  deadlineSource?: G.DeadlineSource;
  blockedByDeadlineMs?: number;
  activeReportId?: string;
  hold?: G.Order["hold"];
  requirements?: readonly G.Requirement[];
}

export interface AssistantGovernanceReviseRootInput {
  orderId: string;
  expectedRevision: number;
  requirement: string;
  criteria?: readonly { id: string; text: string }[];
  idempotencyKey: string;
}

export interface AssistantGovernanceStopRootInput {
  orderId: string;
  expectedRevision: number;
  reason: string;
  action?: "stop" | "supersede";
  idempotencyKey: string;
}

/**
 * governance_start 省略 policy 时使用的产品默认策略。
 *
 * 必须允许扩散与真实交付：`builtin:commander` 用于创建顶层指挥官，
 * `builtin:engineer` 提供工作区读写/命令执行，`builtin:reader` 供只读检索；
 * 但绝不预填组织计划、节点名单或下级数量。宿主仍会按自己的可授予能力上限复核（authorizeStart）。
 */
export const ASSISTANT_GOVERNANCE_DEFAULT_POLICY: Readonly<Omit<G.Policy, "revision">> = Object.freeze({
  allowedPrefabIds: ["builtin:commander", "builtin:engineer", "builtin:reader"],
  allowCreation: true,
  allowDelegation: true,
  humanFinalReview: true,
});

/** governance_start 的 deadlineMs 是绝对 epoch 毫秒；最早为 now + 60s。 */
export const ASSISTANT_GOVERNANCE_MIN_DEADLINE_AHEAD_MS = 60_000;
/** governance_start 的 deadlineMs 最晚为 now + 7d。 */
export const ASSISTANT_GOVERNANCE_MAX_DEADLINE_AHEAD_MS = 7 * 24 * 60 * 60 * 1000;

export function defaultStartPolicy(): Omit<G.Policy, "revision"> {
  return {
    allowedPrefabIds: [...ASSISTANT_GOVERNANCE_DEFAULT_POLICY.allowedPrefabIds],
    allowCreation: ASSISTANT_GOVERNANCE_DEFAULT_POLICY.allowCreation,
    allowDelegation: ASSISTANT_GOVERNANCE_DEFAULT_POLICY.allowDelegation,
    humanFinalReview: ASSISTANT_GOVERNANCE_DEFAULT_POLICY.humanFinalReview,
  };
}

export interface AssistantGovernanceDispatchResult {
  /** 宿主本轮实际领取的回合数（含非本会话的回合）。 */
  claimed: number;
  /** 其中交给本助手会话处理的回合数。 */
  handled: number;
}

/** 一个已领取的治理回合。ctx/port 由 host 在领取时绑定，模型无法伪造。 */
export interface AssistantGovernanceUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  estimatedUsd?: number;
  model?: string;
}

/** 宿主与回合提供者共享的计量槽：模型用量、取消来源与“已提交后续做”标记。 */
export interface AssistantGovernanceMeter {
  actualMicros?: number;
  usage?: AssistantGovernanceUsage;
  cancelSource?: string;
  yielded?: boolean;
  lastAction?: string;
}

/** 单条 proof 的产物摘录（有界，含 digest；用于逐条核对冻结标准）。 */
export interface GovernanceArtifactExcerpt {
  runId?: string;
  reportId?: string;
  status: string;
  digest: string;
  path?: string;
  bytes: number;
  excerpt: string;
  truncated: boolean;
  /** 完整产物实际扫描的字节数（未触发扫描上限时等于 bytes）。 */
  scannedBytes?: number;
  /** 返回给上级的摘录字节数。 */
  excerptBytes?: number;
  /** 是否因扫描上限只扫描了产物前缀（`truncated` 仅表示摘录裁剪）。 */
  truncatedForScan?: boolean;
}

/** 负向声明（不存在/未找到/0 命中/not found/missing 等）与验收快照的差异提示。 */
export interface GovernanceNegativeClaimHint {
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
export interface GovernanceProofEvidence {
  criterionId: string;
  ref: string;
  artifact?: GovernanceArtifactExcerpt;
  /** 只提示：完整产物扫描中找不到标准关键词（含 scannedBytes），绝不自动拒收。 */
  evidenceHint?: string;
  /** 只提示：报告称负向但验收快照已存在/状态变化（changed=true），不改判。 */
  negativeClaimHint?: GovernanceNegativeClaimHint;
}

/** 一份待验收子报告的冻结标准与证据视图。 */
export interface GovernanceChildReportEvidence {
  orderId: string;
  reportId: string;
  attempt: number;
  status: G.Order["status"];
  objective: string;
  criteria: Array<{ id: string; text: string }>;
  proofs: GovernanceProofEvidence[];
}

export interface AssistantGovernanceClaim {
  readJournal?: () => G.JournalEntry[];
  teamBrief?: G.TeamBrief;
  ctx: G.TurnContext;
  state: G.OrderWrite;
  members: G.Member[];
  reports: G.Report[];
  children: G.Order[];
  requests: G.RequestRecord[];
  messages: G.Mail[];
  /** 本任务与直属子任务的多轮交流线程。 */
  threads?: G.DiscussionThread[];
  /** 直属下级等待助手批阅/答复的线程（proposal / help / milestone / final）。 */
  pendingChildThreads?: G.DiscussionThread[];
  /** 已收到用户答复、需要沿原问题链回传给下级的升级项。 */
  returnedEscalations?: {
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
  /** 当前图谱关联的可查阅/可维护文件柜入口。 */
  mountedCabinets?: { id: string; title: string; folder: string; writable: boolean }[];
  /** 自动挂载的任务知识架摘要（含 brief/contracts/constraints 指针与摘要）。 */
  missionCabinet?: G.MissionCabinetInfo;
  /** 运行时临时工人摘要（不改永久画布）。 */
  ephemeralWorkers?: G.EphemeralWorkerSummary[];
  /** 团队留言板近期消息（只读投影）。 */
  boardMessages?: unknown[];
  childReports?: GovernanceChildReportEvidence[];
  port: G.CommanderPort;
  actionId(tool: string, toolCallId: string): string;
  meter?: AssistantGovernanceMeter;
  modelOverride?: { provider?: string; model?: string };
  turnBudgetMs?: number;
}

/** SW-3 共享留言板发帖入参（发送者身份由宿主注入，模型不可提供）。 */
export interface AssistantGovernanceBoardPostInput {
  orderId?: string;
  kind?: "brief" | "update" | "handoff" | "steer" | "question" | "verdict";
  body: string;
  mentions?: readonly string[];
  attachments?: readonly {
    kind: "file" | "diff" | "selection" | "run" | "proof";
    ref: string;
    label?: string;
  }[];
  idempotencyKey: string;
}

/** SW-2 中途纠偏入参（发送者身份由宿主注入）。 */
export interface AssistantGovernanceSteerInput {
  orderId: string;
  message: string;
}

/** 助手根与治理宿主之间的唯一端口。 */
export interface AssistantGovernanceHost {
  readonly domain: G.Domain;
  readonly endpoint: G.Endpoint;
  start(input: AssistantGovernanceStartInput): { orderId: string; revision: number } | Promise<{ orderId: string; revision: number }>;
  view(input?: { orderId?: string; cursor?: string; limit?: number }): G.View | Promise<G.View>;
  listActiveRoots?(): AssistantGovernanceActiveRoot[] | Promise<AssistantGovernanceActiveRoot[]>;
  reviseRoot?(input: AssistantGovernanceReviseRootInput): G.Receipt | Promise<G.Receipt>;
  stopRoot?(input: AssistantGovernanceStopRootInput): G.Receipt | Promise<G.Receipt>;
  postBoardMessage?(input: AssistantGovernanceBoardPostInput): unknown | Promise<unknown>;
  steerOrder?(input: AssistantGovernanceSteerInput): unknown | Promise<unknown>;
  dispatch(handler: (claim: AssistantGovernanceClaim) => Promise<void>): Promise<AssistantGovernanceDispatchResult>;
  reviewRoot(ruling: G.Ruling): G.Receipt | Promise<G.Receipt>;
  authorizeStart(policy: Omit<G.Policy, "revision">, input: AssistantGovernanceStartInput): void;
}

export interface AssistantGovernanceToolDeps {
  host: AssistantGovernanceHost;
  threadId: string;
  turnId: string;
  claim?: AssistantGovernanceClaim;
  reserveRootStart?: () => void;
  onRootStarted?: (orderId: string) => void;
  now?: () => number;
}

export interface AssistantGovernanceRootView {
  order: G.Order;
  goals: G.Goal[];
  steps: G.Step[];
}

/** 报告可引用的已验收工作：运行 runId 与已验收子报告 report id。 */
export interface GovernanceAcceptedWork {
  runs: string[];
  childReports: string[];
}

export interface AssistantGovernanceScopedView {
  domain: G.Domain;
  endpoint: G.Endpoint;
  roots: AssistantGovernanceRootView[];
  children: AssistantGovernanceRootView[];
  pending: { orderId: string; report: G.Report }[];
  requests: G.RequestRecord[];
  balances: G.Balance[];
  policies: Record<string, G.Policy>;
  members: G.Member[];
  acceptedWorkByOrder: Record<string, GovernanceAcceptedWork>;
  reviewEvidenceByOrder?: Record<string, GovernanceChildReportEvidence>;
  threads?: G.DiscussionThread[];
  /** SW-3：共享留言板近期动态（最多 30 条）。 */
  boardMessages?: unknown[];
  /** SW-1/SW-2：可见订单的委派模型来源与审计算账视图。 */
  delegationAuditByOrder?: Record<string, unknown>;
  /** 任务自动挂载的知识架摘要。 */
  missionCabinet?: G.MissionCabinetInfo;
  missionCabinetsByOrder?: Record<string, G.MissionCabinetInfo>;
  /** 可见订单下的活跃运行时临时工人。 */
  ephemeralWorkers?: G.EphemeralWorkerSummary[];
  /** 整单 Worktree 聚合 Diff 摘要。 */
  orderWorktreeSummary?: unknown;
  /** 按订单投影的成本计量。 */
  orderCostByOrder?: Record<string, G.OrderCostSummary>;
}

export interface GovernanceTurnPromptInput {
  endpoint: G.Endpoint;
  claim: AssistantGovernanceClaim;
  view: AssistantGovernanceScopedView;
}
