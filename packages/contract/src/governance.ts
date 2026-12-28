import type { GraphTopologyDef, GraphOp, NodeConfig, PartialExecTarget } from "./v2-types.ts";
import type {
  BoardAttachment,
  BoardPostInput,
  BoardPostKind,
  BoardPostResult,
  CommanderPortExtensions,
  EphemeralStepSpec,
  EphemeralWorkerSummary,
  MissionCabinetFileInfo,
  MissionCabinetInfo,
  OrderCostSummary,
} from "./governance/extensions.ts";
export type {
  BoardAttachment,
  BoardPostInput,
  BoardPostKind,
  BoardPostResult,
  CommanderPortExtensions,
  EphemeralStepSpec,
  EphemeralWorkerSummary,
  MissionCabinetFileInfo,
  MissionCabinetInfo,
  OrderCostSummary,
};

export const workerTuningKeys = ["persona", "provider", "model", "thinkingLevel", "maxTokens"] as const;
export type WorkerTuning = Partial<Pick<NodeConfig, typeof workerTuningKeys[number]>>;

/** Shared by the Pi adapter, durable command boundary and graph overrides. */
export function parseWorkerTuning(raw: unknown): WorkerTuning {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(raw)) || !Reflect.ownKeys(raw).length) {
    throw new Error("请提供非空的工作节点参数");
  }
  const result: WorkerTuning = {};
  for (const key of Reflect.ownKeys(raw)) {
    const desc = Object.getOwnPropertyDescriptor(raw, key);
    if (!desc || !("value" in desc)) throw new Error("工作节点参数只接受数据字段");
    const value: unknown = desc.value;
    if (key === "maxTokens") {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
        throw new Error("工作节点 maxTokens 必须是正整数");
      }
      result.maxTokens = value;
    } else if (key === "thinkingLevel") {
      if (value !== "off" && value !== "low" && value !== "medium" && value !== "high") {
        throw new Error("工作节点 thinkingLevel 请选择 off、low、medium 或 high");
      }
      result.thinkingLevel = value;
    } else if (key === "persona" || key === "provider" || key === "model") {
      if (typeof value !== "string" || !value.trim()) throw new Error(`工作节点 ${key} 不能为空`);
      result[key] = value.trim();
    } else {
      throw new Error(`无法调整工作节点参数 ${String(key)}，可选字段为 ${workerTuningKeys.join("、")}`);
    }
  }
  if (result.provider && !result.model) throw new Error("更换 provider 时请一并指定 model");
  return result;
}

// 00-final-plan.md
export interface GovernanceHost {
  recover(): Promise<void>
  dispatchReady(nowMs: number, limit: number): Promise<number>
  reconcileRun(runId: string): Promise<void>
  close(reason: "switch" | "shutdown"): Promise<void>
}
export type Revision = { version: number; minorSeq: number; hash: string; authorityHash: string }
export type TaskReference = {
  source: "resource" | "vault" | "work"
  ref: string
  revision?: number
  purpose?: string
}
/** Private execution snapshot, never a field of the topology or the order journal. */
export type TaskMaterial = TaskReference & { content: string; digest: string }

export function parseTaskReferences(raw: unknown): TaskReference[] {
  if (!Array.isArray(raw)) throw new Error("请以列表提交任务引用");
  return Array.from(raw, (item: unknown) => {
    if (!item || typeof item !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(item)) ||
        Reflect.ownKeys(item).some(key => !["source","ref","purpose","revision"].includes(String(key)) ||
          !("value" in Object.getOwnPropertyDescriptor(item, key)!))) throw new Error("请核对任务引用字段");
    const {source, ref, revision, purpose} = item as TaskReference;
    if (!Object.hasOwn(item,"ref") || !Object.hasOwn(item,"source") ||
        !["work","resource","vault"].includes(source) || typeof ref !== "string" || !ref.trim() ||
        /[\u0000-\u001f]/.test(ref) || (purpose !== undefined && (typeof purpose !== "string" || !purpose.trim())) ||
        (revision !== undefined && (source !== "vault" || !Number.isSafeInteger(revision) || revision < 1))) {
      throw new Error("请提供有效的资料来源和地址。仅知识文档支持指定正整数版本");
    }
    return {source, ref: ref.trim(), ...(purpose ? {purpose:purpose.trim()} : {}), ...(revision ? {revision} : {})};
  });
}

export type ManagedRun = Domain & {
  references?: TaskReference[]
  temporary?: WorkerTuning
  guidance?: string
  ephemeral?: EphemeralStepSpec
  ownedPaths?: string[]
  actionId: string; orderId: string; attempt: number; stepId: string
  expected: Revision; target: Extract<PartialExecTarget,{ mode: "run_to_node" | "run_single_node" }>
  policyRevision: number; chamberPath: string[]
}
export interface ManagedRunPort {
  startManaged(req: ManagedRun): Promise<{ runId: string; snapshotHash: string }>
  findByAction(domain: Domain, actionId: string): Promise<RunLookup>
}
export type RunLookup =
  | { state: "not_started" }
  | { state: "registered" | "running" | "ended"; runId: string; snapshotHash: string }
  | { state: "unknown"; reason: string }

// 00-final-plan.md
export type FixedTeamPort = Pick<CommanderPort,
  "inspectScope" | "updatePlan" | "issueOrder" | "runStep" |
  "report" | "review" | "reviewStep" | "wait">

// 01-scope-kernel.md
export type Domain = { rootGraphId: string; branchId: string }
export type NodeKey = Domain & { chamberPath: string[]; nodeUid: string }
export type Endpoint =
  | (Domain & { kind: "assistant"; threadId: string })
  | (NodeKey & { kind: "commander"; incarnation: string })
export type OwnerRef = { kind: "assistant" } | { kind: "commander"; commanderId: string }

// 01-scope-kernel.md
export type Member = {
  tuning?: { defaults: WorkerTuning; cabinetMounts?: string[]; models: { provider: string; model: string; reasoning: boolean }[] }
  key: NodeKey; memberRef: string; incarnation: string; owner?: OwnerRef
  commanderId?: string; active: boolean
}
/** Scheduling snapshot (read slots + exclusive write lock). Never a reservation or an authorization. */
export type TeamBrief = {
  mode: Order["mode"]
  creation?: boolean
  delegation?: boolean
  issuer: string
  deadlineMs?: number
  deadlineSource?: DeadlineSource
  parallelism: number
  active: number
  queued: number
  localFree?: number
  writeBlocked: boolean
  /** 可写受管运行当前持锁/排队数（仅观测，不构成预留或授权）。 */
  writableActive?: number
  writableQueued?: number
  members: { uid: string; role: "worker" | "commander"; prefab?: string; label?: string; busy: boolean }[]
}
export type Capability = {
  prefabId: string; revisionHash: string; purpose: string
  inputs: string[]; outputs: string[]; allowedBindings: string[]
  access: "read" | "write" | "management" | "approval"
}
export type ScopeIndex = {
  revision: Revision
  byAddress: ReadonlyMap<string, Member>
  commanders: ReadonlyMap<string, NodeKey>
  children: ReadonlyMap<string, readonly NodeKey[]>
}
export type Intent =
  | { kind: "create"; ref: string; prefabId: string; purpose: string }
  | { kind: "wire"; from: string; outPort: string; to: string; inPort: string }
  | { kind: "configure"; ref: string; inputBindings: Record<string,string> }
export type ScopeBatch = {
  expected: Revision; actionId: string; policyRevision: number
  prefabHashes: Record<string,string>; intents: Intent[]
  /** 预演时授权产物的摘要；锁内复核重新展开后必须与之一致。 */
  opsDigest?: string
}
/**
 * 图提案的服务端预演。previewRef 由整份批次内容寻址；调用方只能引用，
 * 不能拼装操作。批准时据此还原唯一具体差异。
 */
export type ScopePreview = { previewRef: string; batch: ScopeBatch }
export interface ScopeKernel {
  derive(domain: Domain, graph: GraphTopologyDef, revision: Revision): ScopeIndex
  authorize(ctx: TurnContext, index: ScopeIndex, batch: ScopeBatch): GraphOp[]
  commonOwner(index: ScopeIndex, consumers: readonly NodeKey[]): OwnerRef
}

// 02-capability-diffusion.md
/** 硬截止来源：仅宿主写入；user=用户显式设置，inherited=继承根任务，legacy=旧日志无来源回放投影。 */
export type DeadlineSource = "user" | "inherited" | "legacy";
export type DeadlineFields = {
  deadlineMs?: number
  deadlineSource?: DeadlineSource
  blockedByDeadlineMs?: number
}
export type ChangeDeadline = {
  action: "setDeadline"
  deadlineMs: number | null
  resumeAfterChange: boolean
  /** 可选：旧树存在独立/来源不明的 legacy 子期限时，须用户显式确认后一并调整。 */
  includeLegacyChildren?: boolean
}
export type GovernanceControlAction =
  | { action: "pause" | "resume" | "stop" | "takeover"; reason: string }
  | (ChangeDeadline & { reason: string })

export function isValidDeadlineMs(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** 仅在存在有效硬截止且 nowMs >= deadlineMs 时返回 true；无硬截止永不过期。 */
export function isExpired(order: DeadlineFields | undefined, nowMs: number): boolean {
  if (!order || !isValidDeadlineMs(order.deadlineMs)) return false;
  return nowMs >= order.deadlineMs;
}

/** 取订单硬截止与显式等待时刻中的较早者；两者均无时返回 undefined（仅事件唤醒）。 */
export function nextWakeAt(order: DeadlineFields | undefined, untilMs?: number): number | undefined {
  const d = order && isValidDeadlineMs(order.deadlineMs) ? order.deadlineMs : undefined;
  const u = isValidDeadlineMs(untilMs) ? untilMs : undefined;
  if (d !== undefined && u !== undefined) return Math.min(d, u);
  return d ?? u;
}

/** 单回合剩余预算：无硬截止返回技术上限 capMs；有硬截止返回 max(0, min(capMs, deadlineMs - nowMs))，绝不用最小 1 秒越过硬期限。 */
export function remainingTurnMs(order: DeadlineFields | undefined, nowMs: number, capMs: number): number {
  const safeCap = Number.isFinite(capMs) && capMs > 0 ? Math.floor(capMs) : 0;
  if (!order || !isValidDeadlineMs(order.deadlineMs)) return safeCap;
  return Math.max(0, Math.min(safeCap, order.deadlineMs - nowMs));
}

/** 根任务追加需求（用户对话中对活跃根任务的补充/变更；追加式，不改写历史）。 */
export type Requirement = { kind: "requirement"; id: string; text: string }
export type Order = {
  references?: TaskReference[]
  /** 追加式需求补充（仅根任务由用户/助手追加，不覆盖既有目标、标准与成果）。 */
  requirements?: readonly Requirement[]
  id: string; parent?: { orderId: string; stepId: string }
  issuer: Endpoint; assignee: Endpoint; attempt: number; revision: number
  mode: "proposal" | "bounded"; policyRevision: number; activeReportId?: string
  objective: string; criteria: readonly { id: string; text: string }[]
  limits: Limits
  /** 可选用户硬截止（UTC 正安全整数毫秒）；缺省表示无硬截止。 */
  deadlineMs?: number
  deadlineSource?: DeadlineSource
  /** 到期阻塞发生时记录的原硬截止时刻（持久化事实，用于区分普通暂停与到期阻塞）。 */
  blockedByDeadlineMs?: number
  status: "issued" | "running" | "awaiting_review" | "accepted" | "cancelled" | "superseded"
  hold?: "paused" | "budget" | "blocked" | "waiting"
}
export type Goal = { id: string; title: string; status: "pending" | "active" | "done" | "blocked" | "void"; reason?: string }
export type Step = {
  id: string; goalId: string; needs: string[]; expected: string
  assignee: Endpoint | (NodeKey & { kind: "worker"; incarnation: string })
  graphRevision?: Revision
  status: "pending" | "ready" | "running" | "review" | "accepted" | "blocked" | "void"
  execution?: { kind: "run"; runId: string; actionId: string } | { kind: "child"; orderId: string }
}
export const REPORT_KINDS = ["progress", "proposal", "help", "milestone", "final"] as const;
export type ReportKind = typeof REPORT_KINDS[number];
export const NON_FINAL_DECISION_KINDS = ["acknowledge", "approve", "revise", "answer", "hold_escalated"] as const;
export type NonFinalDecisionKind = typeof NON_FINAL_DECISION_KINDS[number];

export type EscalationLink = {
  orderId: string
  threadId?: string
  reportId?: string
  requestId?: string
}

export function parseEscalationLink(raw: unknown): EscalationLink {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(raw))) {
    throw new Error("请提供有效的上级关联问题引用");
  }
  const allowed = new Set(["orderId", "threadId", "reportId", "requestId"]);
  for (const key of Reflect.ownKeys(raw)) {
    const desc = Object.getOwnPropertyDescriptor(raw, key);
    if (!allowed.has(String(key)) || !desc || !("value" in desc)) {
      throw new Error(`上级关联引用包含未支持字段 ${String(key)}`);
    }
  }
  const rec = raw as Record<string, unknown>;
  if (typeof rec.orderId !== "string" || !rec.orderId.trim()) {
    throw new Error("上级关联引用缺少 orderId");
  }
  const opt = (k: "threadId" | "reportId" | "requestId") => {
    if (rec[k] === undefined) return {};
    if (typeof rec[k] !== "string" || !(rec[k] as string).trim()) {
      throw new Error(`上级关联引用字段 ${k} 不能为空`);
    }
    return { [k]: (rec[k] as string).trim() };
  };
  return {
    orderId: rec.orderId.trim(),
    ...opt("threadId"),
    ...opt("reportId"),
    ...opt("requestId"),
  };
}

export function effectiveReportKind(report: Pick<Report, "final" | "kind">): ReportKind {
  return report.kind ?? (report.final ? "final" : "progress");
}

export type Proof = { criterionId: string; ref: string; digest: string; runId?: string }
export type Report = {
  id: string; orderId: string; attempt: number; seq: number; basedOnRevision: number
  final: boolean; summary: string; proofs: Proof[]
  /** 五种交流行为：progress / proposal / help / milestone / final；缺省按 final 兼容推导。 */
  kind?: ReportKind
  /** 多轮交流线程标识；同线程可反复请示、批阅与补充，无需重建订单。 */
  threadId?: string
  /** 本条交流所回应的前置报告或批阅编号。 */
  inReplyTo?: string
  /** 可选关联本订单具体步骤；单个步骤遇阻时其他步骤仍可继续。 */
  stepId?: string
  /** 随本次汇报、方案请示或阶段交付附带的资料引用。 */
  references?: TaskReference[]
  /** 若本次请示/求助来自下级问题升级，记录原下级问题以便上级答复后沿链回传。 */
  escalatedFrom?: EscalationLink
}
export type ThreadEntry =
  | {
      kind: "report"; id: string; seq: number; atRevision: number
      reportKind: ReportKind; summary: string; stepId?: string
      inReplyTo?: string; references?: TaskReference[]; proofsCount: number
      escalatedFrom?: EscalationLink
    }
  | {
      kind: "ruling"; reportId: string; decision: Decision
    }
export type DiscussionThread = {
  threadId: string; orderId: string; attempt: number; latestKind: ReportKind
  stepId?: string; latestReportId: string; latestReportSeq: number
  status: "open" | "escalated" | "answered" | "closed"
  escalatedFrom?: EscalationLink
  entries: ThreadEntry[]
}
export type ReviewTarget = { orderId: string; attempt: number; reportId: string; reportSeq: number; expectedRevision: number }
export type Handoff = { strategy?: string; decision?: string; next?: string };
export type JournalEntry = { revision: number; attempt: number; note?: Handoff; changes: string[] };
export type PlanUpdate = (PlanInput & { handoff?: Handoff }) | { handoff: Handoff };

export function parseHandoff(raw: unknown): Handoff {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !Reflect.ownKeys(raw).length)
    throw new Error("请填写统筹方案、重要决定及原因或下一步");
  const note: Handoff = {};
  for (const key of Reflect.ownKeys(raw)) {
    if (key !== "strategy" && key !== "decision" && key !== "next") throw new Error(`未知交接字段 ${String(key)}`);
    const value: unknown = Object.getOwnPropertyDescriptor(raw,key)?.value;
    if (typeof value !== "string" || !value.trim()) throw new Error(`交接字段 ${key} 需要非空文本`);
    note[key] = value.trim();
  }
  return note;
}

export type MissionBriefContext = {
  /** 本任务下仍活跃或刚收到回复的交流线程。 */
  ownThreads?: readonly DiscussionThread[]
  /** 直属下级等待我批阅/答复的交流线程（不含已结项或纯进度通报）。 */
  pendingChildThreads?: readonly DiscussionThread[]
  /** 我方待决的下级申请（求助/权限/图提案等）。 */
  pendingRequests?: readonly RequestRecord[]
  /** 已收到上级答复、需要我沿原问题链回传给下级的关联升级。 */
  returnedEscalations?: readonly { fromOrderId: string; threadId: string; answer: string; childOrderId: string; childThreadId?: string }[]
  /** 当前节点长期挂载的辖区文件柜入口（只展示标题与引用，不注入正文）。 */
  mountedCabinets?: readonly { id: string; title: string; folder: string; writable?: boolean }[]
  /** 当前活跃成员摘要（谁在工作、谁空闲）。 */
  team?: TeamBrief
};

/** Rebuild live progress and 6-question recovery brief independently of the last model-authored note. */
export function missionBrief(
  state: Pick<OrderWrite,"order"|"handoff"> & { steps: readonly Step[] },
  extra?: MissionBriefContext,
) {
  const {steps, handoff, order} = state;
  const active = steps.filter(s => s.status !== "void");
  const open = active.filter(s => s.status !== "accepted");
  const lines: string[] = [];
  const compact = (s: string, max = 240) => s.length > max ? s.slice(0, max) + "…" : s;
  if (order.blockedByDeadlineMs !== undefined) {
    const due = new Date(order.blockedByDeadlineMs);
    lines.push(`已因用户硬截止（${Number.isFinite(due.valueOf()) ? due.toISOString() : order.blockedByDeadlineMs}）暂停新派发，待用户延期/解除或终止。`);
  }
  if (handoff && handoff.attempt === order.attempt) {
    const note = handoff.note;
    if (note.strategy) lines.push("总体方案 " + compact(note.strategy));
    if (note.decision) lines.push("上次决定与理由 " + compact(note.decision));
    if (note.next && (!active.length || open.length))
      lines.push("上次拟办（以当前进展为准） " + compact(note.next));
  } else if (handoff) {
    lines.push("已进入新一轮返工，旧方案与决定可查工作日志。");
  }
  if (active.length) {
    const pending = (["blocked","review","ready","running","pending"] as const).flatMap(status =>
      open.filter(s => s.status === status));
    lines.push(`步骤已验收 ${active.length-open.length}/${active.length}。` +
      (open.length ? "尚缺 " + pending.slice(0,8).map(s=>s.id+"["+s.status+"]").join("、") + (open.length > 8 ? "…" : "")
        : "核对最终交付、验收标准与报告状态。"));
    const focus = pending[0];
    if (focus) lines.push(`当前缺口 ${focus.id} · ${focus.expected.slice(0,160)}`);
  }
  const waitingDecisions: string[] = [];
  for (const thread of extra?.pendingChildThreads ?? []) {
    const last = thread.entries.find(e => e.kind === "report" && e.id === thread.latestReportId);
    const preview = last && last.kind === "report" ? compact(last.summary, 90) : "";
    waitingDecisions.push(`${thread.orderId}/${thread.threadId}[${thread.latestKind}] ${preview}`.trim());
  }
  for (const req of extra?.pendingRequests ?? []) {
    if (req.state !== "pending") continue;
    const detail = req.input.kind === "support" ? req.input.question : req.input.reason;
    waitingDecisions.push(`申请 ${req.id}[${req.input.kind}] ${compact(detail, 90)}`);
  }
  if (waitingDecisions.length) {
    lines.push(`待我决定（${waitingDecisions.length}）：${waitingDecisions.slice(0, 5).join("；")}${waitingDecisions.length > 5 ? "…" : ""}`);
  }
  if (extra?.returnedEscalations?.length) {
    lines.push(
      `上级已答复待回传（${extra.returnedEscalations.length}）：` +
      extra.returnedEscalations.slice(0, 4).map(item =>
        `子单 ${item.childOrderId}${item.childThreadId ? "/" + item.childThreadId : ""} ← ${compact(item.answer, 90)}`
      ).join("；"),
    );
  }
  const ownOpen = (extra?.ownThreads ?? []).filter(t => t.attempt === order.attempt &&
    (t.status === "open" || t.status === "escalated"));
  if (ownOpen.length) {
    lines.push(
      `等待上级确认（${ownOpen.length}，其他无冲突步骤可继续）：` +
      ownOpen.slice(0, 4).map(t => `${t.threadId}[${t.status === "escalated" ? "上级确认中" : t.latestKind}]`).join("、"),
    );
  }
  if (extra?.mountedCabinets?.length) {
    lines.push(
      `辖区文件柜入口：${extra.mountedCabinets.slice(0, 6).map(c =>
        `${c.title}（cabinetId://${c.id}，目录 ${c.folder}${c.writable ? "，可写" : "，只读"}）`
      ).join("；")}`,
    );
  }
  return lines;
}

export type PlanInput = {
  goals: Pick<Goal,"id"|"title">[]
  steps: (Pick<Step,"id"|"goalId"|"needs"|"expected"> & { assigneeRef: string })[]
}
export type ReportInput = {
  final?: boolean
  kind?: ReportKind
  summary: string
  proofs?: Pick<Proof,"criterionId"|"ref">[]
  threadId?: string
  inReplyTo?: string
  stepId?: string
  references?: TaskReference[]
  escalatedFrom?: EscalationLink
}
export type StepTarget = {
  mode: "run_to_node" | "run_single_node"
  memberRef?: string
  ephemeral?: EphemeralStepSpec
  temporary?: WorkerTuning
  references?: TaskReference[]
  /** 可选：本次运行附带给工作节点的具体指导、批阅修正或上下文说明。 */
  guidance?: string
}
export type ToolCall = TurnContext & { actionId: string }
export type TurnContext = { actor: Endpoint; orderId: string; attempt: number; lease: number; revision: number }
export type Receipt = { actionId: string; orderId: string; revision: number; outcome: "applied" | "pending" | "blocked"; ref?: string }
export interface CommanderPort {
  inspectScope(ctx: TurnContext, workerRef?: string): Promise<readonly Member[]>
  listCapabilities(ctx: TurnContext, query: string): Promise<Capability[]>
  updatePlan(ctx: ToolCall, input: PlanUpdate): Promise<Receipt>
  organizeScope(ctx: ToolCall, intents: Intent[]): Promise<Receipt>
  issueOrder(ctx: ToolCall, stepId: string, objective: string, criteria: Order["criteria"], limits: Limits, references?: TaskReference[]): Promise<Receipt>
  runStep(ctx: ToolCall, stepId: string, target: StepTarget): Promise<Receipt>
  report(ctx: ToolCall, submission: ReportInput): Promise<Receipt>
  review(ctx: ToolCall, target: ReviewTarget, decision: Decision): Promise<Receipt>
  reviewStep(ctx: ToolCall, stepId: string, runId: string, decision: Decision): Promise<Receipt>
  requestSupport(ctx: ToolCall, request: RequestInput): Promise<Receipt>
  resolveRequest(ctx: ToolCall, resolution: Resolution): Promise<Receipt>
  wait(ctx: ToolCall, stepIds: string[], untilMs: number): Promise<Receipt>
}

// 02-capability-diffusion.md
export type PlanState = { goals: readonly Goal[]; steps: readonly Step[] }
export type PlanCheck =
  | { ok: true; state: PlanState; readyIds: string[] }
  | { ok: false; reason: "invalid" | "cycle" | "locked" | "unresolved"; path: string[] }
export interface PlanKernel {
  check(raw: unknown, previous: PlanState, members: ReadonlyMap<string, Step["assignee"]>): PlanCheck
}

// 03-acl-and-bus.md
export type Envelope<T> = {
  id: string
  from: Endpoint | (Domain & { kind: "system"; actionId: string })
  to: Endpoint
  orderId: string
  attempt: number
  parentOrderId?: string
  planStepId?: string
  causationId?: string
  runId?: string
  idempotencyKey: string
  payload: T
}

// 03-acl-and-bus.md
export type Limits = {
  costMicros: number; maxNodes: number; maxDepth: number; parallelism: number
  maxAttempts: number; maxIdleTurns: number
}
export type Decision =
  | { kind: "accept"; reason?: string; references?: TaskReference[] }
  | { kind: "supplement" | "rework"; reason: string; criterionIds: string[]; references?: TaskReference[] }
  | {
      kind: NonFinalDecisionKind
      reason: string
      references?: TaskReference[]
      /** 可选：告知下属在等待确认期间先推进的其他工作或注意范围。 */
      nextGuidance?: string
      /** 可选：仅当 kind === "hold_escalated" 时，可在同一原子提交里向上级发起关联请示/求助。 */
      escalate?: {
        kind?: "proposal" | "help"
        summary: string
        references?: TaskReference[]
      }
    }
export type Trigger =
  | { kind: "message"; envelopeId: string }
  | { kind: "run"; runId: string; actionId: string }
  | { kind: "deadline"; dueMs: number }
  | { kind: "continue"; revision: number }
export type Claim = { ctx: TurnContext; triggers: Trigger[]; expiresMs: number }
export interface GovernanceStore {
  claimReady(nowMs: number, limit: number): Promise<Claim[]>
  commit(actor: CommitActor, change: Change): Promise<Receipt>
  lookup(actor: CommitActor, domain: Domain, actionId: string): Promise<Receipt | undefined>
  release(ctx: TurnContext, reason: "wait" | "yield" | "failed"): Promise<void>
  recover(nowMs: number): Promise<void>
}
export type CommitActor =
  | { kind: "turn"; ctx: TurnContext }
  | { kind: "user"; sessionRef: string }
  | { kind: "system"; causeId: string }
export type OrderWrite = {
  handoff?: { revision: number; attempt: number; note: Handoff }
  expectedRevision: number | null
  order: Order; goals: Goal[]; steps: Step[]
  idleTurns?: number
  wait?: { stepIds: string[]; untilMs?: number }
}
export type BudgetOp = {
  entryId: string; accountId: string; reservationId: string; micros: number
} & (
  | { kind: "grant"; approvalId: string }
  | { kind: "reserve"; forOrderId: string; stepId: string }
  | { kind: "settle" | "release"; sourceActionId: string }
)
export type Effect = { effectId: string; orderId: string; attempt: number } & (
  | { kind: "graph"; batch: ScopeBatch }
  | { kind: "run"; request: ManagedRun }
)
export type EffectResult = { effectId: string } & (
  | { state: "committed"; ref: string; digest: string; revision?: Revision }
  | {
      state: "failed" | "unknown"; reason: string
      code?: "conflict" | "validation" | "unauthorized" | "stale_preview" | "ambiguous"
    }
)
export type Ruling = { target: ReviewTarget; decision: Decision }
export type Mail = Envelope<Order | Report | Ruling | RequestRecord | Resolution | Trigger | Requirement>
export type Change = Domain & {
  actionId: string; requestHash: string; primaryOrderId: string
  writes: OrderWrite[]; ledger: BudgetOp[]; reports: Report[]; rulings: Ruling[]
  requests: RequestRecord[]; resolutions: Resolution[]
  policies: { orderId: string; expectedRevision: number | null; policy: Policy }[]
  previews: ScopePreview[]
  consumedIds: string[]; outgoing: Mail[]
  effects: Effect[]; results: EffectResult[]; auditRef: string; receipt: Receipt
}

// 04-product-delivery.md
export type Mutation = Domain & { orderId: string; expectedRevision: number; idempotencyKey: string }
export type Policy = {
  revision: number; allowedPrefabIds: string[]; allowCreation: boolean
  allowDelegation: boolean; humanFinalReview: boolean
}
export type RequestInput = { reason: string; stepId?: string } & (
  | { kind: "budget"; additionalMicros: number }
  | {
      kind: "support"; question: string
      references?: TaskReference[]
      threadId?: string
      escalatedFrom?: EscalationLink
      /** 可选：向上级/用户请示时附带的备选方案，便于直接拍板。 */
      options?: string[]
      /** 可选：本级管理者/AI 助手作为代理人的推荐判断。 */
      recommendation?: string
    }
  | { kind: "permission"; requestedPrefabIds: string[] }
  | { kind: "retire" | "share"; memberRefs: string[] }
  | { kind: "experience"; evidenceRefs: string[]; lesson: string }
)
export type RequestRecord = {
  id: string; orderId: string; attempt: number; revision: number
  requester: Endpoint | "user"; recipient: Endpoint | "user"; digest: string
  state: "pending" | "approved" | "rejected" | "expired" | "applied" | "failed"
  input: RequestInput | { kind: "graph"; reason: string; previewRef: string; expected: Revision }
}
export type Resolution = {
  requestId: string; expectedRequestRevision: number; digest: string
  outcome: "approve" | "reject" | "answer"; reason: string
  references?: TaskReference[]
  nextGuidance?: string
}
export type Balance = { orderId: string; authorized: number; spent: number; reserved: number; available: number }
export type ActionView = { receipt: Receipt; state: "pending" | "applied" | "failed" | "unknown"
  refs?: Record<string,string>; diagnostic?: { source: string; cause: string; impact: string; recovery: string } }
export type View = Domain & {
  seq: number; orders: Order[]; goalsByOrder: Record<string,Goal[]>
  stepsByOrder: Record<string,Step[]>; pending: { orderId: string; report: Report }[]
  members: Member[]; requests: RequestRecord[]; balances: Balance[]
  policies: Record<string,Policy>; nextCursor?: string
  previews: Record<string,{ digest: string; changes: string[]; estimatedMicros: number; recovery: string }>
  /** 活跃与历史多轮交流线程（含五类行为、批阅意见与升级关联）。 */
  threads?: DiscussionThread[]
  /** 任务自动挂载的知识架摘要（主聚焦根任务）。 */
  missionCabinet?: MissionCabinetInfo
  /** 按订单索引的任务知识架摘要。 */
  missionCabinetsByOrder?: Record<string, MissionCabinetInfo>
  /** 运行时临时工人快照（不改永久画布）。 */
  ephemeralWorkers?: EphemeralWorkerSummary[]
  /** 团队留言板近期消息。 */
  boardMessages?: unknown[]
  /** 委派审计与模型来源投影。 */
  delegationAuditByOrder?: Record<string, unknown>
  /** 整单 Worktree 聚合 Diff 摘要。 */
  orderWorktreeSummary?: unknown
  /** 按订单投影的简单成本计量。 */
  orderCostByOrder?: Record<string, OrderCostSummary>
}
export interface GovernanceRpc {
  "governance.start"(p: Domain & {
    threadId: string; objective: string; criteria: Order["criteria"]; limits?: Partial<Limits>
    deadlineMs?: number; mode: "proposal" | "bounded"; policy: Omit<Policy,"revision">; idempotencyKey: string
    allowConcurrent?: boolean
  }): Promise<{ orderId: string; revision: number }>
  "governance.view"(p: Domain & { orderId?: string; cursor?: string; limit?: number; previewRef?: string }): Promise<View>
  "governance.control"(p: Mutation & GovernanceControlAction): Promise<Receipt>
  "governance.review"(p: Mutation & ReviewTarget & { decision: Decision }): Promise<Receipt>
  "governance.request"(p: Mutation & { input: RequestInput }): Promise<Receipt>
  "governance.resolve"(p: Mutation & { resolution: Resolution }): Promise<Receipt>
  "governance.policy"(p: Mutation & { expectedPolicyRevision: number; policy: Omit<Policy,"revision"> }): Promise<Receipt>
  "governance.action"(p: Domain & { idempotencyKey: string }): Promise<ActionView>
}
