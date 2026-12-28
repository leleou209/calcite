/** Layer C —— 瞬时交互态（不持久化）。 */
import type {
  CopilotProposal,
  EdgeKind,
  LiveStreamToolEvent,
  NodeLiveStreamBuffer,
  NodeStreamDeltaEvent,
  SubgraphBreadcrumb,
  ToolCallTraceItem,
} from "../types.ts";
import type { ImpactPreviewOverlay } from "../lib/stale-trace.ts";

/** W3-3 / R5 内存硬上限：单节点文本 32 KB、思考 16 KB、工具 100 条。 */
export const LIVE_STREAM_TEXT_LIMIT = 32 * 1024;
export const LIVE_STREAM_THINKING_LIMIT = 16 * 1024;
export const LIVE_STREAM_TOOL_LIMIT = 100;

/** 超限时保留「截断提示 + 最新尾部」，返回截断后的值与被丢弃字符数。 */
export function truncateKeepingTail(value: string, limit: number): { value: string; truncatedChars: number } {
  if (limit <= 0) return { value: "", truncatedChars: value.length };
  if (value.length <= limit) return { value, truncatedChars: 0 };
  let tailBudget = Math.max(0, limit - 24);
  let marker = "";
  for (let i = 0; i < 4; i += 1) {
    const omitted = Math.max(0, value.length - tailBudget);
    const nextMarker = `…[已省略 ${omitted} 字符]…`;
    const nextTail = Math.max(0, limit - nextMarker.length);
    marker = nextMarker;
    if (nextTail === tailBudget) break;
    tailBudget = nextTail;
  }
  const tail = tailBudget > 0 ? value.slice(value.length - tailBudget) : "";
  const kept = `${marker}${tail}`;
  return { value: kept.slice(-limit), truncatedChars: Math.max(0, value.length - tail.length) };
}

function emptyBuffer(nodeUid: string, at: number): NodeLiveStreamBuffer {
  return {
    nodeUid,
    text: "",
    thinking: "",
    textChars: 0,
    thinkingChars: 0,
    textTruncatedChars: 0,
    thinkingTruncatedChars: 0,
    toolCalls: [],
    updatedAt: at,
  };
}

export type Core = "studio" | "run";
export type Section = "studio" | "run" | "supervise" | "artifacts" | "settings" | "components";
export type BuiltinComponentTab = "editor" | "browser" | "terminal" | "collab-table" | "app-specialists" | "desktop";
export type StudioSubpage = "gallery" | "canvas" | "prefabs" | "versions";
export type RunSubpage = "launch" | "live" | "diff" | "history";
export type InspectorTab = "config" | "io" | "slots" | "board";

export interface LinkingDraft {
  fromUid: string;
  cursorX: number;
  cursorY: number;
  kind: EdgeKind;
  /** W2-1：出口/入口方向与屏幕起拖点（用于 14px 误触阈值）。 */
  sourcePort?: "out" | "in";
  startClientX?: number;
  startClientY?: number;
}

export interface MarqueeDraft {
  startX: number;
  startY: number;
  curX: number;
  curY: number;
}

export interface HistoryCursor {
  graphId: string | null;
  undoStack: number[];
  redoStack: number[];
  inFlight: boolean;
  externalDrift: boolean;
  lastLayoutUndoAt?: number;
}

export interface ScrubberState {
  runId: string | null;
  liveFollow: boolean;
  cursorIndex: number;
  cursorSeq: number | null;
  playing: boolean;
  playbackRate: 1 | 2;
  newEventsWhilePaused: number;
}

export interface ConflictState {
  method: string;
  baseVersion: number;
  currentVersion: number;
  failedOps: Array<Record<string, unknown>>;
  message?: string;
}

export interface ModalState {
  kind: string;
  payload?: unknown;
}

export interface ToastState {
  id: number;
  text: string;
  tone?: "info" | "warn" | "error" | "success";
}

export interface InteractionState {
  core: Core;
  section: Section;
  subpage: string;
  armedPrefabId: string | null;
  selectedNodeUid: string | null;
  /** 多选（与 selectedNodeUid 双向兼容：primary 始终是其中一个）。 */
  selectedNodeUids: string[];
  selectedEdgeId: string | null;
  inspectorTab: InspectorTab;
  inspectorCollapsed: boolean;
  paletteCollapsed: boolean;
  linkingDraft: LinkingDraft | null;
  lineKind: EdgeKind;
  copilotPreview: CopilotProposal | null;
  conflict: ConflictState | null;
  lastConflictResolution: "pull" | "discard" | null;
  modal: ModalState | null;
  toast: ToastState | null;
  marqueeDraft: MarqueeDraft | null;
  historyCursor: HistoryCursor;
  staleTrace: { focusUid: string; locked: boolean } | null;
  impactPreview: ImpactPreviewOverlay | null;
  scrubber: ScrubberState;
  // ── Wave 3 · Layer C 新增 ───────────────────────────────────────────
  /** W3-4：当前打开的三栏聚焦工作室节点（null = 关闭）。 */
  focusNodeUid: string | null;
  /** W3-3：瞬时实时流缓冲（nodeUid → 截断后的文本/思考/工具栈）。 */
  liveStreams: Record<string, NodeLiveStreamBuffer>;
  /** W3-6：子图下钻导航栈（仅驻内存，支持多层返回）。 */
  graphBreadcrumbs: SubgraphBreadcrumb[];
}

const emptyHistory = (graphId: string | null = null): HistoryCursor => ({
  graphId,
  undoStack: [],
  redoStack: [],
  inFlight: false,
  externalDrift: false,
});

export const emptyScrubber = (runId: string | null = null): ScrubberState => ({
  runId,
  liveFollow: true,
  cursorIndex: 0,
  cursorSeq: null,
  playing: false,
  playbackRate: 1,
  newEventsWhilePaused: 0,
});

const INITIAL: InteractionState = {
  core: "studio",
  section: "studio",
  subpage: "canvas",
  armedPrefabId: null,
  selectedNodeUid: null,
  selectedNodeUids: [],
  selectedEdgeId: null,
  inspectorTab: "config",
  inspectorCollapsed: false,
  paletteCollapsed: false,
  linkingDraft: null,
  lineKind: "required",
  copilotPreview: null,
  conflict: null,
  lastConflictResolution: null,
  modal: null,
  toast: null,
  marqueeDraft: null,
  historyCursor: emptyHistory(),
  staleTrace: null,
  impactPreview: null,
  scrubber: emptyScrubber(),
  focusNodeUid: null,
  liveStreams: {},
  graphBreadcrumbs: [],
};

let toastSeq = 0;

export class InteractionStore {
  private state: InteractionState = INITIAL;
  private readonly listeners = new Set<() => void>();
  /** 独立高频实时流订阅通道：与主状态通道隔离，彻底消除 120ms 流式输出引发的全局画布闪烁。 */
  private readonly streamListeners = new Set<() => void>();
  /** 按节点 uid 精细订阅实时流通道，确保某节点流式输出时其它节点零重渲染。 */
  private readonly nodeStreamListeners = new Map<string, Set<() => void>>();

  getSnapshot = (): InteractionState => this.state;

  getLiveStreamsSnapshot = (): Record<string, NodeLiveStreamBuffer> => this.state.liveStreams;

  getNodeLiveStream = (nodeUid: string): NodeLiveStreamBuffer | undefined => this.state.liveStreams[nodeUid];

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  subscribeStreams = (listener: () => void): (() => void) => {
    this.streamListeners.add(listener);
    return () => this.streamListeners.delete(listener);
  };

  subscribeNodeStream = (nodeUid: string, listener: () => void): (() => void) => {
    let bucket = this.nodeStreamListeners.get(nodeUid);
    if (!bucket) {
      bucket = new Set();
      this.nodeStreamListeners.set(nodeUid, bucket);
    }
    bucket.add(listener);
    return () => {
      const current = this.nodeStreamListeners.get(nodeUid);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.nodeStreamListeners.delete(nodeUid);
    };
  };

  private set(patch: Partial<InteractionState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  private notifyStreams(touchedNodeUids: readonly string[] | "*"): void {
    for (const listener of this.streamListeners) listener();
    if (touchedNodeUids === "*") {
      for (const bucket of this.nodeStreamListeners.values()) {
        for (const listener of bucket) listener();
      }
      return;
    }
    for (const uid of touchedNodeUids) {
      const bucket = this.nodeStreamListeners.get(uid);
      if (!bucket) continue;
      for (const listener of bucket) listener();
    }
  }

  private setLiveStreams(next: Record<string, NodeLiveStreamBuffer>, touchedNodeUids: readonly string[] | "*"): void {
    this.state = { ...this.state, liveStreams: next };
    this.notifyStreams(touchedNodeUids);
  }

  private modeSwitchPatch(core: Core): Partial<InteractionState> {
    if (core === "run") {
      return { armedPrefabId: null, marqueeDraft: null, linkingDraft: null };
    }
    return {
      scrubber: { ...this.state.scrubber, playing: false, liveFollow: true, newEventsWhilePaused: 0 },
    };
  }

  setCore(core: Core): void {
    this.set({
      core,
      section: core,
      subpage: core === "studio" ? "canvas" : "live",
      ...this.modeSwitchPatch(core),
    });
  }

  setSection(section: Section, subpage?: string): void {
    const core: Core =
      section === "studio" ? "studio" : section === "run" ? "run" : this.state.core;
    this.set({
      section,
      core,
      subpage: subpage ?? defaultSubpage(section),
      ...this.modeSwitchPatch(core),
    });
  }

  setSubpage(subpage: string): void {
    this.set({ subpage });
  }

  armPrefab(prefabId: string | null): void {
    this.set({ armedPrefabId: prefabId });
  }

  selectNode(uid: string | null): void {
    this.set({ selectedNodeUid: uid, selectedNodeUids: uid ? [uid] : [], selectedEdgeId: null });
  }

  selectEdge(edgeId: string | null): void {
    this.set({
      selectedEdgeId: edgeId,
      ...(edgeId ? { selectedNodeUid: null, selectedNodeUids: [] } : {}),
    });
  }

  setSelectedNodes(uids: string[]): void {
    const list = [...new Set(uids)];
    this.set({ selectedNodeUids: list, selectedNodeUid: list[0] ?? null });
  }

  toggleSelectNode(uid: string): void {
    const list = [...this.state.selectedNodeUids];
    const index = list.indexOf(uid);
    if (index >= 0) list.splice(index, 1);
    else list.push(uid);
    this.set({ selectedNodeUids: list, selectedNodeUid: list[list.length - 1] ?? null });
  }

  setInspectorTab(tab: InspectorTab): void {
    this.set({ inspectorTab: tab });
  }

  setInspectorCollapsed(collapsed: boolean): void {
    this.set({ inspectorCollapsed: collapsed });
  }

  setPaletteCollapsed(collapsed: boolean): void {
    this.set({ paletteCollapsed: collapsed });
  }

  setLinking(draft: LinkingDraft | null): void {
    this.set({ linkingDraft: draft });
  }

  setLineKind(kind: EdgeKind): void {
    this.set({ lineKind: kind });
  }

  setCopilotPreview(preview: CopilotProposal | null): void {
    this.set({ copilotPreview: preview });
  }

  setMarqueeDraft(draft: MarqueeDraft | null): void {
    this.set({ marqueeDraft: draft });
  }

  setStaleTrace(focusUid: string | null, locked = false): void {
    this.set({ staleTrace: focusUid ? { focusUid, locked } : null });
  }

  setImpactPreview(preview: ImpactPreviewOverlay | null): void {
    this.set({ impactPreview: preview });
  }

  // ── W2-2 追加式版本流游标 ────────────────────────────────

  pushUndoVersion(version: number): void {
    const cursor = this.state.historyCursor;
    const undoStack = [...cursor.undoStack];
    if (undoStack[undoStack.length - 1] !== version) undoStack.push(version);
    this.set({ historyCursor: { ...cursor, undoStack, redoStack: [] } });
  }

  popUndo(currentVersion?: number): number | undefined {
    const cursor = this.state.historyCursor;
    if (cursor.undoStack.length === 0) return undefined;
    const undoStack = [...cursor.undoStack];
    const version = undoStack.pop();
    const redoStack = [...cursor.redoStack];
    if (currentVersion !== undefined) redoStack.push(currentVersion);
    this.set({ historyCursor: { ...cursor, undoStack, redoStack } });
    return version;
  }

  popRedo(currentVersion?: number): number | undefined {
    const cursor = this.state.historyCursor;
    if (cursor.redoStack.length === 0) return undefined;
    const redoStack = [...cursor.redoStack];
    const version = redoStack.pop();
    const undoStack = [...cursor.undoStack];
    if (currentVersion !== undefined) undoStack.push(currentVersion);
    this.set({ historyCursor: { ...cursor, undoStack, redoStack } });
    return version;
  }

  setHistoryInFlight(inFlight: boolean): void {
    this.set({ historyCursor: { ...this.state.historyCursor, inFlight } });
  }

  setExternalDrift(externalDrift: boolean): void {
    this.set({ historyCursor: { ...this.state.historyCursor, externalDrift } });
  }

  markLayoutUndo(at = Date.now()): void {
    this.set({ historyCursor: { ...this.state.historyCursor, lastLayoutUndoAt: at } });
  }

  resetHistory(graphId: string | null = this.state.historyCursor.graphId): void {
    this.set({ historyCursor: emptyHistory(graphId) });
  }

  // ── W2-5 时间轴滑块 ─────────────────────────────────────

  setScrubber(patch: Partial<ScrubberState>): void {
    this.set({ scrubber: { ...this.state.scrubber, ...patch } });
  }

  setScrubberCursor(cursorIndex: number, cursorSeq: number | null): void {
    this.set({
      scrubber: {
        ...this.state.scrubber,
        cursorIndex,
        cursorSeq,
        liveFollow: false,
      },
    });
  }

  setScrubberPlaying(playing: boolean): void {
    this.set({ scrubber: { ...this.state.scrubber, playing } });
  }

  setScrubberNewEvents(count: number): void {
    this.set({ scrubber: { ...this.state.scrubber, newEventsWhilePaused: Math.max(0, count) } });
  }

  scrubberToLive(): void {
    this.set({
      scrubber: {
        ...this.state.scrubber,
        liveFollow: true,
        newEventsWhilePaused: 0,
        playing: false,
      },
    });
  }

  resetScrubber(runId: string | null = null): void {
    this.set({ scrubber: emptyScrubber(runId) });
  }

  // ── Wave 3 · W3-4 聚焦工作室 ────────────────────────────

  openFocusNode(uid: string | null): void {
    this.set({ focusNodeUid: uid });
  }

  // ── Wave 3 · W3-3 瞬时实时流（严格内存上限，防长跑 OOM） ──

  /** 追加一条 `node_stream_delta`；返回命中上限后被丢弃的字符数（0 = 未截断）。 */
  appendStreamDelta(ev: NodeStreamDeltaEvent): number {
    const data = ev.data ?? {};
    const nodeUid = firstString(ev.nodeUid, ev.nodeId, data.nodeUid, data.nodeId);
    const rawChannel = ev.channel ?? data.channel;
    const channel = rawChannel === "thinking" ? "thinking" : rawChannel === "text" ? "text" : null;
    const delta = firstString(ev.delta, data.delta) ?? "";
    if (!nodeUid || !channel || delta.length === 0) return 0;

    const at = typeof ev.timestamp === "number" ? ev.timestamp : Date.now();
    const prev = this.state.liveStreams[nodeUid] ?? emptyBuffer(nodeUid, at);
    let next: NodeLiveStreamBuffer;
    let dropped = 0;
    if (channel === "text") {
      const merged = `${prev.text}${delta}`;
      const truncated = truncateKeepingTail(merged, LIVE_STREAM_TEXT_LIMIT);
      const textChars = prev.textChars + delta.length;
      next = {
        ...prev,
        text: truncated.value,
        textChars,
        textTruncatedChars: Math.max(0, textChars - payloadLength(truncated.value)),
        updatedAt: at,
      };
      dropped = truncated.truncatedChars;
    } else {
      const merged = `${prev.thinking}${delta}`;
      const truncated = truncateKeepingTail(merged, LIVE_STREAM_THINKING_LIMIT);
      const thinkingChars = prev.thinkingChars + delta.length;
      next = {
        ...prev,
        thinking: truncated.value,
        thinkingChars,
        thinkingTruncatedChars: Math.max(0, thinkingChars - payloadLength(truncated.value)),
        updatedAt: at,
      };
      dropped = truncated.truncatedChars;
    }
    this.setLiveStreams({ ...this.state.liveStreams, [nodeUid]: next }, [nodeUid]);
    return Math.max(0, dropped);
  }

  recordToolStart(ev: LiveStreamToolEvent): void {
    const data = ev.data ?? {};
    const nodeUid = firstString(ev.nodeUid, ev.nodeId, data.nodeUid, data.nodeId);
    if (!nodeUid) return;
    const at = typeof ev.startedAt === "number" ? ev.startedAt : typeof ev.timestamp === "number" ? ev.timestamp : Date.now();
    const prev = this.state.liveStreams[nodeUid] ?? emptyBuffer(nodeUid, at);
    const item: ToolCallTraceItem = {
      traceId: firstString(ev.traceId, data.traceId) ?? `tool-${prev.toolCalls.length + 1}-${at}`,
      toolName: firstString(ev.toolName, data.toolName) ?? "tool",
      argsSummary: firstString(ev.argsSummary, data.argsSummary) ?? "",
      startedAt: at,
      status: "running",
    };
    const toolCalls = [...prev.toolCalls, item].slice(-LIVE_STREAM_TOOL_LIMIT);
    this.setLiveStreams(
      { ...this.state.liveStreams, [nodeUid]: { ...prev, toolCalls, updatedAt: at } },
      [nodeUid],
    );
  }

  recordToolFinish(ev: LiveStreamToolEvent): void {
    const data = ev.data ?? {};
    const nodeUid = firstString(ev.nodeUid, ev.nodeId, data.nodeUid, data.nodeId);
    if (!nodeUid) return;
    const at = typeof ev.timestamp === "number" ? ev.timestamp : Date.now();
    const prev = this.state.liveStreams[nodeUid] ?? emptyBuffer(nodeUid, at);
    const traceId = firstString(ev.traceId, data.traceId);
    const durationMs = typeof ev.durationMs === "number" ? ev.durationMs : data.durationMs;
    const isError = ev.isError === true || data.isError === true;
    const status: ToolCallTraceItem["status"] = isError ? "error" : "finished";
    const index = traceId ? lastIndexWhere(prev.toolCalls, (item) => item.traceId === traceId) : prev.toolCalls.length - 1;
    let toolCalls: ToolCallTraceItem[];
    if (index >= 0) {
      toolCalls = prev.toolCalls.map((item, i) =>
        i === index
          ? {
              ...item,
              status,
              finishedAt: at,
              ...(typeof durationMs === "number" ? { durationMs } : {}),
              ...(firstString(ev.resultPreview, data.resultPreview) ? { resultPreview: firstString(ev.resultPreview, data.resultPreview) } : {}),
            }
          : item,
      );
    } else {
      toolCalls = [
        ...prev.toolCalls,
        {
          traceId: traceId ?? `tool-${prev.toolCalls.length + 1}-${at}`,
          toolName: firstString(ev.toolName, data.toolName) ?? "tool",
          argsSummary: firstString(ev.argsSummary, data.argsSummary) ?? "",
          startedAt: at - (typeof durationMs === "number" ? durationMs : 0),
          status,
          finishedAt: at,
          ...(typeof durationMs === "number" ? { durationMs } : {}),
          ...(firstString(ev.resultPreview, data.resultPreview) ? { resultPreview: firstString(ev.resultPreview, data.resultPreview) } : {}),
        },
      ].slice(-LIVE_STREAM_TOOL_LIMIT);
    }
    this.setLiveStreams(
      { ...this.state.liveStreams, [nodeUid]: { ...prev, toolCalls, updatedAt: at } },
      [nodeUid],
    );
  }

  /** Run 切换 / 结束即清空全部瞬时流，绝不让旧 Run 文本残留。 */
  clearLiveStreams(): void {
    if (Object.keys(this.state.liveStreams).length === 0) return;
    this.setLiveStreams({}, "*");
  }

  // ── Wave 3 · W3-6 子图面包屑导航栈 ──────────────────────

  pushSubgraphBreadcrumb(item: SubgraphBreadcrumb): void {
    const list = [...this.state.graphBreadcrumbs];
    const last = list[list.length - 1];
    if (last && last.graphId === item.graphId) list[list.length - 1] = { ...last, ...item };
    else list.push(item);
    this.set({ graphBreadcrumbs: list });
  }

  /** 点击祖先面包屑：截断到该层（含）并返回目标；越界返回 null。 */
  popToBreadcrumb(index: number): SubgraphBreadcrumb | null {
    const list = this.state.graphBreadcrumbs;
    if (index < 0 || index >= list.length) return null;
    const target = list[index]!;
    this.set({ graphBreadcrumbs: list.slice(0, index + 1) });
    return target;
  }

  /** 重置导航栈为单一根节点（root 可传面包屑或 graphId 字符串）。 */
  resetBreadcrumbs(root: SubgraphBreadcrumb | string | null): void {
    const item = typeof root === "string" ? { graphId: root, title: root } : root;
    this.set({ graphBreadcrumbs: item ? [item] : [] });
  }

  // ── 切图 / 切模式清理契约 ───────────────────────────────

  clearTransientOnGraphSwitch(nextGraphId: string): void {
    this.set({
      marqueeDraft: null,
      staleTrace: null,
      impactPreview: null,
      selectedNodeUids: [],
      selectedNodeUid: null,
      selectedEdgeId: null,
      linkingDraft: null,
      historyCursor: emptyHistory(nextGraphId),
      scrubber: emptyScrubber(),
    });
  }

  clearTransientOnModeSwitch(nextMode: Core): void {
    this.set(this.modeSwitchPatch(nextMode));
  }

  openConflict(conflict: ConflictState): void {
    this.set({ conflict, lastConflictResolution: null });
  }

  /** 409 只允许两种显式路径：拉最新版重校验 / 放弃本地修改。 */
  resolveConflict(action: "pull" | "discard"): void {
    this.set({ conflict: null, lastConflictResolution: action });
  }

  openModal(kind: string, payload?: unknown): void {
    this.set({ modal: { kind, payload } });
  }

  closeModal(): void {
    this.set({ modal: null });
  }

  readonly notify = (text: string, tone: ToastState["tone"] = "info"): void => {
    this.set({ toast: { id: ++toastSeq, text, tone } });
  };

  readonly clearToast = (): void => {
    this.set({ toast: null });
  };

  reset(): void {
    const hadStreams = Object.keys(this.state.liveStreams).length > 0;
    this.set({
      ...INITIAL,
      selectedNodeUids: [...INITIAL.selectedNodeUids],
      historyCursor: emptyHistory(),
      scrubber: emptyScrubber(),
      liveStreams: {},
      graphBreadcrumbs: [],
    });
    if (hadStreams) this.notifyStreams("*");
  }
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) if (typeof value === "string" && value.length > 0) return value;
  return undefined;
}

function payloadLength(value: string): number {
  if (!value.startsWith("…[已省略")) return value.length;
  const markerEnd = value.indexOf("]…");
  return markerEnd >= 0 ? value.length - (markerEnd + 2) : value.length;
}

function lastIndexWhere<T>(list: T[], predicate: (item: T) => boolean): number {
  for (let i = list.length - 1; i >= 0; i -= 1) if (predicate(list[i]!)) return i;
  return -1;
}

function defaultSubpage(section: Section): string {
  if (section === "studio") return "canvas";
  if (section === "run") return "live";
  if (section === "supervise") return "gates";
  if (section === "artifacts") return "library";
  if (section === "components") return "editor";
  return "connection";
}
