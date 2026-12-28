/**
 * Wave F2 / Round 2 · 画布调试器纯逻辑：
 * - 节点断点集合管理 + 响应式 pub/sub 存储（供画布节点卡渲染实时断点标记）；
 * - 连线实时数据气泡摘要；
 * - 断点命中检测；
 * - 视觉分组框 / 便签的缩放归一化拖拽与尺寸调整纯计算；
 * - 流水线执行轨迹（Dataflow X-Ray）拓扑排序与快照汇总（零 JSX，可供 `node:test` 直接单测）。
 */
import type { EdgeDef, RunView, SlotMeta, Topology } from "../../../types.ts";

export const ANNOT_MIN_W = 160;
export const ANNOT_MIN_H = 96;

export interface EdgePeekSummary {
  edgeId: string;
  kind: string;
  fromUid: string;
  fromLabel: string;
  fromPort: string;
  toUid: string;
  toLabel: string;
  toPort: string;
  condition?: string;
  upstreamStatus?: string;
  payloadPreview: string;
  charCount: number;
  estimatedTokens: number;
  hasData: boolean;
}

export interface CanvasBreakpointSnapshot {
  readonly breakpoints: ReadonlySet<string>;
  readonly pausedNodeUid: string | null;
}

export interface PipelineTraceStep {
  uid: string;
  label: string;
  primitive: string;
  status: string;
  execMode: string;
  pinned: boolean;
  pinNote?: string;
  hasBreakpoint: boolean;
  isPausedAtBreakpoint: boolean;
  entryCount: number;
  latestEntry?: number;
  durationMs?: number;
  estimatedUsd?: number;
  outputPreview: string;
  fullOutput: string;
  charCount: number;
  estimatedTokens: number;
  error?: string;
}

type BreakpointListener = () => void;

const EMPTY_BREAKPOINT_SNAPSHOT: CanvasBreakpointSnapshot = {
  breakpoints: new Set<string>(),
  pausedNodeUid: null,
};

const breakpointsByGraph = new Map<string, Set<string>>();
const pausedNodeByGraph = new Map<string, string | null>();
const snapshotCacheByGraph = new Map<string, CanvasBreakpointSnapshot>();
const listenersByGraph = new Map<string, Set<BreakpointListener>>();

function bpStorageKey(graphId: string): string {
  return `calcite.canvas.breakpoints.v1:${graphId}`;
}

export function readCanvasBreakpoints(graphId: string): Set<string> {
  if (!graphId || typeof localStorage === "undefined") return new Set();
  try {
    const raw = localStorage.getItem(bpStorageKey(graphId));
    if (!raw) return new Set();
    const arr = JSON.parse(raw) as unknown;
    return Array.isArray(arr) ? new Set(arr.filter((v): v is string => typeof v === "string")) : new Set();
  } catch (err) {
    console.debug("[canvas-debug] breakpoint read skipped:", err);
    return new Set();
  }
}

function ensureGraphBreakpoints(graphId: string): Set<string> {
  let set = breakpointsByGraph.get(graphId);
  if (!set) {
    set = readCanvasBreakpoints(graphId);
    breakpointsByGraph.set(graphId, set);
  }
  return set;
}

function rebuildBreakpointSnapshot(graphId: string): CanvasBreakpointSnapshot {
  const snap: CanvasBreakpointSnapshot = {
    breakpoints: new Set(ensureGraphBreakpoints(graphId)),
    pausedNodeUid: pausedNodeByGraph.get(graphId) ?? null,
  };
  snapshotCacheByGraph.set(graphId, snap);
  return snap;
}

function notifyBreakpointListeners(graphId: string): void {
  rebuildBreakpointSnapshot(graphId);
  const subs = listenersByGraph.get(graphId);
  if (!subs) return;
  for (const listener of subs) listener();
}

export function getCanvasBreakpointsSnapshot(graphId: string): CanvasBreakpointSnapshot {
  if (!graphId) return EMPTY_BREAKPOINT_SNAPSHOT;
  let snap = snapshotCacheByGraph.get(graphId);
  if (!snap) snap = rebuildBreakpointSnapshot(graphId);
  return snap;
}

export function subscribeCanvasBreakpoints(graphId: string, listener: BreakpointListener): () => void {
  if (!graphId) return () => undefined;
  let subs = listenersByGraph.get(graphId);
  if (!subs) {
    subs = new Set();
    listenersByGraph.set(graphId, subs);
  }
  subs.add(listener);
  return () => {
    subs?.delete(listener);
    if (subs && subs.size === 0) listenersByGraph.delete(graphId);
  };
}

export function syncCanvasBreakpointsFromStorage(graphId: string): ReadonlySet<string> {
  if (!graphId) return EMPTY_BREAKPOINT_SNAPSHOT.breakpoints;
  if (typeof localStorage === "undefined") return ensureGraphBreakpoints(graphId);
  const fromStorage = readCanvasBreakpoints(graphId);
  const prev = breakpointsByGraph.get(graphId);
  const changed =
    !prev ||
    prev.size !== fromStorage.size ||
    [...fromStorage].some((uid) => !prev.has(uid));
  if (changed) {
    breakpointsByGraph.set(graphId, fromStorage);
    notifyBreakpointListeners(graphId);
  }
  return ensureGraphBreakpoints(graphId);
}

export function writeCanvasBreakpoints(graphId: string, set: ReadonlySet<string>): void {
  if (!graphId) return;
  breakpointsByGraph.set(graphId, new Set(set));
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(bpStorageKey(graphId), JSON.stringify([...set]));
    } catch (err) {
      console.debug("[canvas-debug] breakpoint persist skipped:", err);
    }
  }
  notifyBreakpointListeners(graphId);
}

export function setCanvasBreakpoints(graphId: string, set: ReadonlySet<string>): Set<string> {
  const next = new Set(set);
  writeCanvasBreakpoints(graphId, next);
  return next;
}

export function setCanvasBreakpointPausedNode(graphId: string, nodeUid: string | null): void {
  if (!graphId) return;
  const prev = pausedNodeByGraph.get(graphId) ?? null;
  if (prev === nodeUid) return;
  pausedNodeByGraph.set(graphId, nodeUid);
  notifyBreakpointListeners(graphId);
}

export function toggleCanvasBreakpoint(current: ReadonlySet<string>, nodeUid: string): Set<string> {
  const next = new Set(current);
  if (next.has(nodeUid)) next.delete(nodeUid);
  else next.add(nodeUid);
  return next;
}

export function computeAnnotationDragPosition(
  orig: { x: number; y: number },
  deltaClient: { dx: number; dy: number },
  zoom: number,
): { x: number; y: number } {
  const safeZoom = Math.max(0.1, Number.isFinite(zoom) ? zoom : 1);
  return {
    x: Math.round(orig.x + deltaClient.dx / safeZoom),
    y: Math.round(orig.y + deltaClient.dy / safeZoom),
  };
}

export function computeAnnotationResizeBounds(
  orig: { w: number; h: number },
  deltaClient: { dx: number; dy: number },
  zoom: number,
  minW = ANNOT_MIN_W,
  minH = ANNOT_MIN_H,
): { w: number; h: number } {
  const safeZoom = Math.max(0.1, Number.isFinite(zoom) ? zoom : 1);
  return {
    w: Math.max(minW, Math.round(orig.w + deltaClient.dx / safeZoom)),
    h: Math.max(minH, Math.round(orig.h + deltaClient.dy / safeZoom)),
  };
}

export function resolveEdgePeekSummary(
  edge: EdgeDef | null | undefined,
  topology: Topology | null | undefined,
  runView: RunView | null | undefined,
  slotContent?: string,
): EdgePeekSummary | null {
  if (!edge || !topology) return null;
  const fromNode = topology.nodes[edge.from];
  const toNode = topology.nodes[edge.to];
  const fromLabel = String(fromNode?.overrides.label ?? edge.from);
  const toLabel = String(toNode?.overrides.label ?? edge.to);
  const runNode = runView?.nodes?.find((n) => n.nodeUid === edge.from);
  const inputFallback = runView?.inputs?.find((inp) => inp.nodeUid === edge.to)?.content ?? "";
  const preview = (slotContent ?? inputFallback ?? runNode?.error ?? "").trim();
  const charCount = preview.length;
  const estimatedTokens = charCount > 0 ? Math.max(1, Math.round(charCount / 2.6)) : 0;
  const cond = edge.conditionRoute?.trim() || undefined;

  return {
    edgeId: edge.id,
    kind: edge.kind,
    fromUid: edge.from,
    fromLabel,
    fromPort: edge.fromPort || "out",
    toUid: edge.to,
    toLabel,
    toPort: edge.toPort || "in",
    ...(cond ? { condition: cond } : {}),
    ...(runNode?.status ? { upstreamStatus: runNode.status } : {}),
    payloadPreview: preview,
    charCount,
    estimatedTokens,
    hasData: charCount > 0,
  };
}

/**
 * 检测本帧运行状态更新中是否有断点节点刚完成或进入运行，避免重复反复暂停同一节点。
 */
export function detectBreakpointHit(
  breakpoints: ReadonlySet<string>,
  prevStatuses: ReadonlyMap<string, string>,
  nextStatuses: ReadonlyMap<string, string>,
  alreadyPausedInRun: ReadonlySet<string>,
): string | null {
  if (breakpoints.size === 0) return null;
  for (const uid of breakpoints) {
    if (alreadyPausedInRun.has(uid)) continue;
    const prev = prevStatuses.get(uid);
    const next = nextStatuses.get(uid);
    if (next && prev !== next && (next === "completed" || next === "done" || next === "running")) {
      return uid;
    }
  }
  return null;
}

/**
 * 按拓扑依赖顺序构建流水线数据流追踪步骤（Dataflow X-Ray），结合 `archive.get_slots_batch` 与 `runView`。
 */
export function buildPipelineTraceSteps(
  topology: Topology | null | undefined,
  runView: RunView | null | undefined,
  slotsByUid: Readonly<Record<string, SlotMeta>> | null | undefined,
  breakpoints?: ReadonlySet<string>,
  pausedNodeUid?: string | null,
): PipelineTraceStep[] {
  if (!topology) return [];
  const activeNodes = Object.values(topology.nodes).filter((n) => n.lifecycle === "active");
  if (activeNodes.length === 0) return [];

  const activeSet = new Set(activeNodes.map((n) => n.uid));
  const labelOf = (uid: string): string => String(topology.nodes[uid]?.overrides.label ?? uid);
  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const n of activeNodes) {
    inDegree.set(n.uid, 0);
    outgoing.set(n.uid, []);
  }

  for (const edge of Object.values(topology.edges ?? {})) {
    if (edge.enabled === false) continue;
    if (!activeSet.has(edge.from) || !activeSet.has(edge.to) || edge.from === edge.to) continue;
    outgoing.get(edge.from)!.push(edge.to);
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
  }

  const compareUids = (a: string, b: string): number =>
    labelOf(a).localeCompare(labelOf(b)) || a.localeCompare(b);

  const queue = activeNodes
    .filter((n) => (inDegree.get(n.uid) ?? 0) === 0)
    .map((n) => n.uid)
    .sort(compareUids);

  const ordered: string[] = [];
  const visited = new Set<string>();
  while (queue.length > 0) {
    const uid = queue.shift()!;
    if (visited.has(uid)) continue;
    visited.add(uid);
    ordered.push(uid);
    const nextBatch: string[] = [];
    for (const target of outgoing.get(uid) ?? []) {
      const rem = (inDegree.get(target) ?? 1) - 1;
      inDegree.set(target, rem);
      if (rem === 0 && !visited.has(target)) nextBatch.push(target);
    }
    if (nextBatch.length > 0) {
      nextBatch.sort(compareUids);
      queue.push(...nextBatch);
    }
  }

  // Append any cycle participants deterministically
  const remaining = activeNodes
    .filter((n) => !visited.has(n.uid))
    .map((n) => n.uid)
    .sort(compareUids);
  ordered.push(...remaining);

  const runNodeByUid = new Map<string, NonNullable<RunView["nodes"]>[number]>();
  for (const rn of runView?.nodes ?? []) runNodeByUid.set(rn.nodeUid, rn);

  return ordered.map((uid) => {
    const node = topology.nodes[uid]!;
    const runNode = runNodeByUid.get(uid);
    const slot = slotsByUid?.[uid];
    const pinObj = slot?.pin;
    const pinned = Boolean(pinObj?.pinned);
    const pinPayloadObj =
      pinObj && typeof (pinObj as { payload?: { content?: unknown } }).payload?.content === "string"
        ? (pinObj as { payload?: { content?: string } }).payload?.content
        : undefined;
    const rawOutput =
      (pinned && pinPayloadObj ? pinPayloadObj : undefined) ??
      slot?.latestRecord?.output?.content ??
      slot?.latestRecord?.output?.error ??
      runNode?.error ??
      "";
    const fullOutput = rawOutput.trim();
    const outputPreview = fullOutput.length > 220 ? `${fullOutput.slice(0, 220)}…` : fullOutput;
    const charCount = fullOutput.length;
    const estimatedTokens = charCount > 0 ? Math.max(1, Math.round(charCount / 2.6)) : 0;
    const status =
      runNode?.status ??
      slot?.latestRecord?.status ??
      (node.execMode !== "active" ? node.execMode : "idle");
    const durationMs = slot?.latestRecord?.cost?.durationMs;
    const estimatedUsd = slot?.latestRecord?.cost?.estimatedUsd ?? runNode?.costUsd;
    const error = runNode?.error ?? slot?.latestRecord?.output?.error;

    return {
      uid,
      label: labelOf(uid),
      primitive: node.primitive,
      status,
      execMode: node.execMode ?? "active",
      pinned,
      ...(pinObj?.note ? { pinNote: pinObj.note } : {}),
      hasBreakpoint: Boolean(breakpoints?.has(uid)),
      isPausedAtBreakpoint: pausedNodeUid === uid,
      entryCount: slot?.entryCount ?? 0,
      ...(slot?.latestEntry !== undefined ? { latestEntry: slot.latestEntry } : {}),
      ...(typeof durationMs === "number" ? { durationMs } : {}),
      ...(typeof estimatedUsd === "number" ? { estimatedUsd } : {}),
      outputPreview,
      fullOutput,
      charCount,
      estimatedTokens,
      ...(error ? { error } : {}),
    };
  });
}
