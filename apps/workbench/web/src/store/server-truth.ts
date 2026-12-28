/** Layer A —— 后端权威只读镜像。UI 只能通过 RPC 响应/SSE 事件写入。 */
import {
  reduceGovernanceStreamEvent,
  summarizeGovernanceViewToLiveSnapshot,
} from "../lib/governance-wiring.ts";
import type {
  BlackboardEntry,
  RunSummary,
  Branch,
  ConnectionHealth,
  Diagnostic,
  GateRequest,
  GraphSummary,
  ModelCatalogItem,
  ModelDefaultsConfig,
  PausingState,
  Prefab,
  ProviderSummary,
  RunEfficiencyMetrics,
  RunView,
  RunViewNode,
  RuntimeEvent,
  SlotMeta,
  StaleState,
  Topology,
} from "../types.ts";

export type LiveCommanderStatus =
  | "idle"
  | "planning"
  | "working"
  | "waiting"
  | "awaiting_review"
  | "blocked"
  | "done";

export interface LiveCommanderState {
  orderId: string;
  status: LiveCommanderStatus;
  activeTool?: string;
  progressLabel?: string;
  pendingReview?: boolean;
  updatedAt: number;
}

export interface GovernanceLiveSnapshot {
  governancePendingCount: number;
  governanceActiveCount: number;
  liveCommanderStates: Record<string, LiveCommanderState>;
}

export interface GovernanceStreamEventLike {
  type: string;
  timestamp?: number;
  data?: Record<string, unknown>;
}

export { summarizeGovernanceViewToLiveSnapshot };

/** 只依赖 rpc 的最小传输接口，避免 Store 反向耦合整个 DaemonTransport。 */
export interface RpcTransport {
  rpc<T = unknown>(method: string, params?: unknown): Promise<T>;
}

export interface ConnectionState {
  mode: "live" | "demo";
  baseUrl: string;
  connected: boolean;
  error?: string;
}

export interface ServerTruthState {
  workspaceGraphs: GraphSummary[];
  activeGraphId: string | null;
  activeBranchId: string | null;
  topology: Topology | null;
  prefabs: Record<string, Prefab>;
  staleness: Record<string, StaleState>;
  slotMetaMap: Record<string, SlotMeta>;
  activeRunView: RunView | null;
  /** 当前 activeRunId 的全量事件流（按 seq 升序去重）。 */
  runEvents: RuntimeEvent[];
  /** 防切 Run 串数据：事件流归属的 runId。 */
  runEventsRunId: string | null;
  runSummaries: RunSummary[];
  pendingGates: GateRequest[];
  blackboard: Record<string, BlackboardEntry>;
  diagnostics: Diagnostic[];
  branches: Branch[];
  versions: Array<{ version: number; timestamp: number; message?: string }>;
  connection: ConnectionState;
  // ── Wave 3 · Layer A 新增（全部由 RPC 响应 / SSE 事件写入） ──────────
  providers: ProviderSummary[];
  models: ModelCatalogItem[];
  modelDefaults: ModelDefaultsConfig;
  activeRunMetrics: RunEfficiencyMetrics | null;
  connectionHealth: ConnectionHealth;
  /** W3-8：细粒度暂停反馈（running → pausing → paused）。 */
  pausingState: PausingState;
  /** W22-4：挂载/媒体文件刷新代次，用于驱使缩略图与预览重新拉取。 */
  mediaRevision: number;
  /** SW-3：顶栏/滑块待处理治理数（待验收 + 待用户拍板请示）。 */
  governancePendingCount: number;
  /** SW-3：当前产线/分支下活跃治理任务数（未终态）。 */
  governanceActiveCount: number;
  /** SW-3：按指挥官节点 uid 索引的实时运行态（供画布脉冲与叠加层消费）。 */
  liveCommanderStates: Record<string, LiveCommanderState>;
}

const TERMINAL_RUN_STATUSES = new Set([
  "completed",
  "failed",
  "blocked",
  "cancelled",
  "interrupted",
]);

/** Sliding window cap for in-memory SSE runEvents to bound RAM and avoid O(N^2) cloning on long runs. */
export const MAX_RUN_EVENTS = 1500;

function trimRunEventsWindow(events: RuntimeEvent[]): RuntimeEvent[] {
  return events.length > MAX_RUN_EVENTS ? events.slice(events.length - MAX_RUN_EVENTS) : events;
}

const INITIAL: ServerTruthState = {
  workspaceGraphs: [],
  activeGraphId: null,
  activeBranchId: null,
  topology: null,
  prefabs: {},
  staleness: {},
  slotMetaMap: {},
  activeRunView: null,
  runEvents: [],
  runEventsRunId: null,
  runSummaries: [],
  pendingGates: [],
  blackboard: {},
  diagnostics: [],
  branches: [],
  versions: [],
  connection: { mode: "demo", baseUrl: "", connected: false },
  providers: [],
  models: [],
  modelDefaults: {},
  activeRunMetrics: null,
  connectionHealth: "demo",
  pausingState: "idle",
  mediaRevision: 0,
  governancePendingCount: 0,
  governanceActiveCount: 0,
  liveCommanderStates: {},
};

/** `run_paused` 等事件 → 细粒度暂停状态机的纯函数映射。 */
export function pausingStateForEvent(type: string, current: PausingState): PausingState {
  switch (type) {
    case "run_pausing":
      return "pausing";
    case "run_paused":
      return "paused";
    case "run_resumed":
    case "run_finished":
    case "run_ended":
    case "run_cancelled":
    case "run_started":
      return "idle";
    default:
      return current;
  }
}

/**
 * 乐观 0ms 事件投影：将单条实时 SSE 运行事件直接归约到 RunView（供主图 ServerTruthStore 与室节点局部 runView 共用）。
 */
export function applyOptimisticRunEventToView(view: RunView, event: RuntimeEvent): RunView {
  const evData = event.data as Record<string, unknown> | undefined;
  const uid =
    (typeof event.nodeId === "string" && event.nodeId) ||
    (typeof evData?.nodeUid === "string" && evData.nodeUid) ||
    (typeof evData?.nodeId === "string" && evData.nodeId) ||
    "";

  const patchNodes = (
    updates: Array<{
      nodeUid: string;
      status: RunViewNode["status"];
      error?: string | null;
      lastVerdict?: "PASS" | "REJECT";
      skipIfSustained?: boolean;
    }>,
    nextRunStatus: RunView["status"] = view.status,
  ): RunView => {
    if (updates.length === 0 && nextRunStatus === view.status) return view;
    let nodes = view.nodes;
    let changed = nextRunStatus !== view.status;
    for (const u of updates) {
      if (!u.nodeUid) continue;
      const idx = nodes.findIndex((item) => item.nodeUid === u.nodeUid);
      const existing = idx >= 0 ? nodes[idx]! : null;
      if (u.skipIfSustained && existing?.status === "sustained") continue;
      const nextError =
        u.error === null
          ? undefined
          : u.error !== undefined
            ? u.error
            : u.status === "running" || u.status === "complete" || u.status === "idle"
              ? undefined
              : existing?.error;
      const nextVerdict = u.lastVerdict !== undefined ? u.lastVerdict : existing?.lastVerdict;
      if (
        existing &&
        existing.status === u.status &&
        existing.error === nextError &&
        existing.lastVerdict === nextVerdict
      ) {
        continue;
      }
      const patchedNode: RunViewNode = existing
        ? {
            ...existing,
            status: u.status,
            ...(nextError !== undefined ? { error: nextError } : {}),
            ...(nextVerdict !== undefined ? { lastVerdict: nextVerdict } : {}),
          }
        : {
            nodeUid: u.nodeUid,
            status: u.status,
            ...(nextError !== undefined ? { error: nextError } : {}),
            ...(nextVerdict !== undefined ? { lastVerdict: nextVerdict } : {}),
          };
      if (nextError === undefined && "error" in patchedNode) {
        delete patchedNode.error;
      }
      if (nodes === view.nodes) nodes = view.nodes.slice();
      if (idx >= 0) nodes[idx] = patchedNode;
      else nodes.push(patchedNode);
      changed = true;
    }
    return changed ? { ...view, status: nextRunStatus, nodes } : view;
  };

  switch (event.type) {
    case "node_started":
      return uid ? patchNodes([{ nodeUid: uid, status: "running", error: null }]) : view;
    case "gate_waiting":
      return uid
        ? patchNodes(
            [{ nodeUid: uid, status: "waiting" }],
            view.status === "running" ? "waiting" : view.status,
          )
        : view;
    case "gate_answered":
      return uid
        ? patchNodes(
            [{ nodeUid: uid, status: "running" }],
            view.status === "waiting" ? "running" : view.status,
          )
        : view;
    case "node_sustained":
      return uid ? patchNodes([{ nodeUid: uid, status: "sustained", error: null }]) : view;
    case "node_service_stopped":
      return uid ? patchNodes([{ nodeUid: uid, status: "complete" }]) : view;
    case "node_completed":
    case "node_bypassed":
    case "node_cache_hit":
    case "node_pinned_hit":
    case "node_error_routed": {
      const verdict = evData?.verdict === "PASS" || evData?.verdict === "REJECT" ? evData.verdict : undefined;
      return uid
        ? patchNodes([{ nodeUid: uid, status: "complete", error: null, ...(verdict ? { lastVerdict: verdict } : {}) }])
        : view;
    }
    case "node_rejected":
      return uid ? patchNodes([{ nodeUid: uid, status: "complete", lastVerdict: "REJECT" }]) : view;
    case "node_failed": {
      const raw = evData?.error ?? evData?.message ?? evData?.reason;
      const errStr = typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
      return uid
        ? patchNodes([{ nodeUid: uid, status: "failed", ...(errStr ? { error: errStr } : {}) }])
        : view;
    }
    case "node_skipped":
      return uid ? patchNodes([{ nodeUid: uid, status: "skipped" }]) : view;
    case "node_pruned":
      if (evData?.reason === "not_in_partial_plan") return view;
      return uid ? patchNodes([{ nodeUid: uid, status: "pruned" }]) : view;
    case "reject_reset":
    case "return_loop_triggered": {
      const targets = (evData?.chain ?? evData?.resetChain ?? evData?.targets) as unknown;
      const keepSustained = event.type === "return_loop_triggered" && evData?.resetMode !== "cold";
      const updates: Array<{ nodeUid: string; status: RunViewNode["status"]; error?: null; skipIfSustained?: boolean }> = [];
      if (Array.isArray(targets)) {
        for (const t of targets) {
          if (typeof t === "string" && t) {
            updates.push({ nodeUid: t, status: "idle", error: null, skipIfSustained: keepSustained });
          }
        }
      }
      if (uid) updates.push({ nodeUid: uid, status: "idle", error: null });
      return patchNodes(updates);
    }
    default:
      return view;
  }
}

export class ServerTruthStore {
  private state: ServerTruthState = INITIAL;
  private readonly listeners = new Set<() => void>();
  private transport: RpcTransport | null = null;

  constructor(opts: { transport?: RpcTransport } = {}) {
    this.transport = opts.transport ?? null;
  }

  /** 允许 App 在 transport 切换后重新注入（Demo ↔ Live）。 */
  setTransport(transport: RpcTransport | null): void {
    this.transport = transport;
  }

  getSnapshot = (): ServerTruthState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private set(patch: Partial<ServerTruthState>): void {
    this.state = { ...this.state, ...patch };
    this.notify();
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  private notifyScheduled = false;

  /**
   * 高频事件（SSE 逐条追加）专用：状态立即写入（getSnapshot 始终最新），
   * 但同一微任务内的多条事件只通知订阅者一次，避免每条事件都触发一轮渲染。
   */
  private setCoalesced(patch: Partial<ServerTruthState>): void {
    this.state = { ...this.state, ...patch };
    if (this.notifyScheduled) return;
    this.notifyScheduled = true;
    queueMicrotask(() => {
      this.notifyScheduled = false;
      this.notify();
    });
  }

  setGraphs(graphs: GraphSummary[]): void {
    this.set({ workspaceGraphs: graphs });
  }

  setActiveGraph(graphId: string): void {
    const graphChanged = graphId !== this.state.activeGraphId;
    this.set({
      activeGraphId: graphId,
      ...(graphChanged
        ? { governancePendingCount: 0, governanceActiveCount: 0, liveCommanderStates: {} }
        : {}),
    });
  }

  setActiveBranch(branchId: string): void {
    const branchChanged = branchId !== this.state.activeBranchId;
    this.set({
      activeBranchId: branchId,
      ...(branchChanged
        ? { governancePendingCount: 0, governanceActiveCount: 0, liveCommanderStates: {} }
        : {}),
    });
  }

  setPrefabs(prefabs: Prefab[]): void {
    this.set({ prefabs: Object.fromEntries(prefabs.map((p) => [p.id, p])) });
  }

  loadGraph(payload: unknown): void {
    const obj = (payload ?? {}) as Record<string, unknown>;
    const graph = (obj.graph ?? payload) as Topology;
    if (!graph || typeof graph.id !== "string") return;
    const graphChanged = graph.id !== this.state.activeGraphId;
    this.set({
      activeGraphId: graph.id,
      topology: graph,
      ...(graphChanged
        ? { governancePendingCount: 0, governanceActiveCount: 0, liveCommanderStates: {} }
        : {}),
      ...(Array.isArray(obj.diagnostics) ? { diagnostics: obj.diagnostics as Diagnostic[] } : {}),
      ...(Array.isArray(obj.versions) ? { versions: obj.versions as ServerTruthState["versions"] } : {}),
    });
  }

  setTopology(topology: Topology): void {
    this.set({ topology, activeGraphId: topology.id });
  }

  setStaleness(staleness: Record<string, StaleState>): void {
    this.set({ staleness });
  }

  setSlotMeta(meta: Record<string, SlotMeta>): void {
    this.set({ slotMetaMap: meta });
  }

  setRunView(runView: RunView | null): void {
    const prevRunId = this.state.activeRunView?.runId ?? null;
    const shouldResetPausing =
      runView === null ||
      runView.runId !== prevRunId ||
      TERMINAL_RUN_STATUSES.has(runView.status);
    this.set({
      activeRunView: runView,
      ...(shouldResetPausing ? { pausingState: "idle" as PausingState } : {}),
    });
  }

  /**
   * 原子批处理运行态同步：将 RunView / 待审闸门 / 过期状态 / 黑板 / 运行摘要 / 槽位合并为单次通知，
   * 每次同步至多触发 1 次 React 重渲染，彻底消除多次独立 set 引发的画面抖动。
   */
  batchRunSync(patch: {
    runView?: RunView | null;
    pendingGates?: GateRequest[];
    staleness?: Record<string, StaleState>;
    blackboard?: Record<string, BlackboardEntry>;
    runSummaries?: RunSummary[];
    slotMetaMap?: Record<string, SlotMeta>;
  }): void {
    const nextPatch: Partial<ServerTruthState> = {};
    if ("runView" in patch && patch.runView !== undefined) {
      const runView = patch.runView;
      const prevRunId = this.state.activeRunView?.runId ?? null;
      const shouldResetPausing =
        runView === null ||
        runView.runId !== prevRunId ||
        TERMINAL_RUN_STATUSES.has(runView.status);
      nextPatch.activeRunView = runView;
      if (shouldResetPausing) nextPatch.pausingState = "idle";
    }
    if (patch.pendingGates !== undefined) nextPatch.pendingGates = patch.pendingGates;
    if (patch.staleness !== undefined) nextPatch.staleness = patch.staleness;
    if (patch.blackboard !== undefined) nextPatch.blackboard = patch.blackboard;
    if (patch.runSummaries !== undefined) nextPatch.runSummaries = patch.runSummaries;
    if (patch.slotMetaMap !== undefined) nextPatch.slotMetaMap = patch.slotMetaMap;
    if (Object.keys(nextPatch).length === 0) return;
    this.set(nextPatch);
  }

  /** 乐观 0ms 事件流修补：直接把单条 SSE 运行事件归约进当前 activeRunView。 */
  applyOptimisticRunEvent(runId: string, event: RuntimeEvent): void {
    const view = this.state.activeRunView;
    if (!view || view.runId !== runId) return;
    const next = applyOptimisticRunEventToView(view, event);
    if (next !== view) this.set({ activeRunView: next });
  }

  /**
   * 乐观 0ms 节点状态修补：SSE 收到 node_started / node_completed / node_failed / gate_waiting 等事件时
   * 立即更新 activeRunView.nodes（无须等待 120ms 轮询防抖），随后再由 syncRunState 权威对账。
   */
  patchActiveRunNodeStatus(
    runId: string,
    nodeUid: string,
    status: RunViewNode["status"],
    opts?: { error?: string; lastVerdict?: "PASS" | "REJECT" },
  ): void {
    const view = this.state.activeRunView;
    if (!view || view.runId !== runId || !nodeUid) return;
    const idx = view.nodes.findIndex((item) => item.nodeUid === nodeUid);
    const existing = idx >= 0 ? view.nodes[idx]! : null;
    const nextError =
      opts?.error !== undefined
        ? opts.error
        : status === "running" || status === "complete"
          ? undefined
          : existing?.error;
    const nextVerdict = opts?.lastVerdict !== undefined ? opts.lastVerdict : existing?.lastVerdict;
    const nextRunStatus = status === "waiting" && view.status === "running" ? "waiting" : view.status;
    if (
      existing &&
      existing.status === status &&
      existing.error === nextError &&
      existing.lastVerdict === nextVerdict &&
      nextRunStatus === view.status
    ) {
      return;
    }
    const patchedNode: RunViewNode = existing
      ? {
          ...existing,
          status,
          ...(nextError !== undefined ? { error: nextError } : {}),
          ...(nextVerdict !== undefined ? { lastVerdict: nextVerdict } : {}),
        }
      : {
          nodeUid,
          status,
          ...(nextError !== undefined ? { error: nextError } : {}),
          ...(nextVerdict !== undefined ? { lastVerdict: nextVerdict } : {}),
        };
    if (nextError === undefined && "error" in patchedNode) {
      delete patchedNode.error;
    }
    const nodes =
      idx >= 0
        ? view.nodes.map((item, i) => (i === idx ? patchedNode : item))
        : [...view.nodes, patchedNode];
    this.set({
      activeRunView: {
        ...view,
        status: nextRunStatus,
        nodes,
      },
    });
  }

  bumpMediaRevision(): void {
    this.set({ mediaRevision: this.state.mediaRevision + 1 });
  }

  /** 全量替换当前 Run 的事件流（按 seq 去重升序，保留最新 MAX_RUN_EVENTS 窗口）。 */
  setRunEvents(runId: string, events: RuntimeEvent[]): void {
    const persistent = events.filter((event) => event.ephemeral !== true);
    const map = new Map<number, RuntimeEvent>();
    for (const event of persistent) map.set(event.seq, event);
    let pausingState = this.state.pausingState;
    for (const event of persistent) pausingState = pausingStateForEvent(event.type, pausingState);
    const sorted = [...map.values()].sort((a, b) => a.seq - b.seq);
    this.set({
      runEvents: trimRunEventsWindow(sorted),
      runEventsRunId: runId,
      pausingState,
    });
  }

  /** SSE 增量追加：切 Run 时自动重置，绝不让旧 Run 事件串入新 Run；ephemeral 一律拒收；滑动窗口封顶 MAX_RUN_EVENTS。 */
  appendRunEvent(runId: string, event: RuntimeEvent): void {
    // R3：瞬时流事件只属于 InteractionStore.liveStreams，绝不污染持久化 seq 轴。
    if (event.ephemeral === true) return;
    const pausingState = pausingStateForEvent(event.type, this.state.pausingState);
    if (this.state.runEventsRunId !== null && this.state.runEventsRunId !== runId) {
      this.setCoalesced({ runEvents: [event], runEventsRunId: runId, pausingState });
      return;
    }
    const prev = this.state.runEvents;
    const last = prev.length > 0 ? prev[prev.length - 1]! : null;
    // 快速路径：seq 单调递增（绝大多数情况）直接追加，免去每条事件全量重建 Map + 排序。
    if (last === null || event.seq > last.seq) {
      const next = prev.length >= MAX_RUN_EVENTS
        ? [...prev.slice(prev.length - MAX_RUN_EVENTS + 1), event]
        : [...prev, event];
      this.setCoalesced({ runEvents: next, runEventsRunId: runId, pausingState });
      return;
    }
    if (event.seq === last.seq) {
      this.setCoalesced({ runEvents: [...prev.slice(0, -1), event], runEventsRunId: runId, pausingState });
      return;
    }
    const map = new Map(prev.map((item) => [item.seq, item]));
    map.set(event.seq, event);
    this.setCoalesced({
      runEvents: trimRunEventsWindow([...map.values()].sort((a, b) => a.seq - b.seq)),
      runEventsRunId: runId,
      pausingState,
    });
  }

  clearRunEvents(): void {
    this.set({ runEvents: [], runEventsRunId: null, pausingState: "idle" });
  }

  setPendingGates(gates: GateRequest[]): void {
    this.set({ pendingGates: gates });
  }

  setRunSummaries(runs: RunSummary[]): void {
    this.set({ runSummaries: runs });
  }

  setBlackboard(board: Record<string, BlackboardEntry>): void {
    this.set({ blackboard: board });
  }

  setDiagnostics(diagnostics: Diagnostic[]): void {
    this.set({ diagnostics });
  }

  setBranches(branches: Branch[], activeBranchId?: string): void {
    this.set({
      branches,
      ...(activeBranchId ? { activeBranchId } : {}),
    });
  }

  setVersions(versions: ServerTruthState["versions"]): void {
    this.set({ versions });
  }

  setConnection(connection: Partial<ConnectionState>): void {
    this.set({ connection: { ...this.state.connection, ...connection } });
  }

  // ── Wave 3 · W3-1 / W3-5 / W3-8 Layer A 动作 ─────────────────────────

  setProviders(providers: ProviderSummary[]): void {
    this.set({ providers });
  }

  setModels(models: ModelCatalogItem[]): void {
    this.set({ models });
  }

  setModelDefaults(modelDefaults: ModelDefaultsConfig): void {
    this.set({ modelDefaults });
  }

  setActiveRunMetrics(metrics: RunEfficiencyMetrics | null): void {
    this.set({ activeRunMetrics: metrics });
  }

  setConnectionHealth(connectionHealth: ConnectionHealth): void {
    this.set({ connectionHealth });
  }

  setPausingState(pausingState: PausingState): void {
    this.set({ pausingState });
  }

  /** W3-8：收到 run_paused / run_resumed 等事件时推进细粒度状态机。 */
  noteRunEvent(type: string): void {
    this.set({ pausingState: pausingStateForEvent(type, this.state.pausingState) });
  }

  // ── Wave SW-3 · 轻量实时治理遥测（不触碰完整图拓扑） ──────────────────

  resetGovernanceLiveState(): void {
    if (
      this.state.governancePendingCount === 0 &&
      this.state.governanceActiveCount === 0 &&
      Object.keys(this.state.liveCommanderStates).length === 0
    ) {
      return;
    }
    this.set({
      governancePendingCount: 0,
      governanceActiveCount: 0,
      liveCommanderStates: {},
    });
  }

  setGovernanceLiveSnapshot(snapshot: GovernanceLiveSnapshot): void {
    this.set({
      governancePendingCount: Math.max(0, snapshot.governancePendingCount),
      governanceActiveCount: Math.max(0, snapshot.governanceActiveCount),
      liveCommanderStates: snapshot.liveCommanderStates,
    });
  }

  /**
   * 消费图通道瞬时治理事件（governance_turn_started / governance_turn_delta /
   * governance_tool_call / governance_turn_finished / governance_stall_warning），
   * 仅增量更新 `liveCommanderStates`，绝不触发拓扑重载。
   */
  applyGovernanceStreamEvent(event: GovernanceStreamEventLike): void {
    const reduced = reduceGovernanceStreamEvent({
      activeGraphId: this.state.activeGraphId,
      activeBranchId: this.state.activeBranchId,
      prevStates: this.state.liveCommanderStates,
      event,
    });
    if (!reduced) return;
    const nextMap = {
      ...this.state.liveCommanderStates,
      [reduced.nodeUid]: reduced.entry,
    };
    const nextActiveCount =
      this.state.governanceActiveCount === 0 &&
      (reduced.entry.status === "working" || reduced.entry.status === "planning")
        ? 1
        : this.state.governanceActiveCount;
    const patch: Partial<ServerTruthState> = {
      liveCommanderStates: nextMap,
      ...(nextActiveCount !== this.state.governanceActiveCount
        ? { governanceActiveCount: nextActiveCount }
        : {}),
    };
    if (reduced.coalesce) this.setCoalesced(patch);
    else this.set(patch);
  }

  private requireTransport(): RpcTransport {
    if (!this.transport) throw new Error("ServerTruthStore 尚未注入 transport，无法刷新 Layer A");
    return this.transport;
  }

  /** 拉取 Provider 摘要（密钥永远只有脱敏 mask）。 */
  async refreshProviders(): Promise<ProviderSummary[]> {
    const providers = await this.requireTransport().rpc<ProviderSummary[]>("model.list_providers", {});
    this.setProviders(providers);
    return providers;
  }

  /** 拉取模型目录（可选按 Provider / 仅已配置过滤）。 */
  async refreshModels(params: { providerId?: string; onlyConfigured?: boolean } = {}): Promise<ModelCatalogItem[]> {
    const models = await this.requireTransport().rpc<ModelCatalogItem[]>("model.list_models", params);
    this.setModels(models);
    return models;
  }

  /** 拉取当前 Run 的效率指标（耗时瀑布 / 并行加速比 / 缓存复用）。 */
  async refreshRunMetrics(runId: string): Promise<RunEfficiencyMetrics> {
    const metrics = await this.requireTransport().rpc<RunEfficiencyMetrics>("run.metrics", { runId });
    this.setActiveRunMetrics(metrics);
    return metrics;
  }

  updateNodeOverride(uid: string, patch: Record<string, unknown>): void {
    const topology = this.state.topology;
    if (!topology) return;
    const target = topology.nodes[uid];
    if (!target) return;
    this.setTopology({
      ...topology,
      nodes: {
        ...topology.nodes,
        [uid]: { ...target, overrides: { ...target.overrides, ...patch } },
      },
    });
  }

  reset(): void {
    this.set({ ...INITIAL });
  }
}
