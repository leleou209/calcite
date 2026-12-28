/**
 * Wave F2 / Round 2 · 画布高级工具套件：
 * 1. `CanvasViewportAnnotations`：随画布 60fps 平移缩放的视觉分组框（Group Frame）与便签注释（Sticky Note），
 *    带显式拖拽手柄、右下角自由拉伸与缩放归一化（zoom-normalized）定位；
 * 2. `CanvasPowerToolsHud`：`Ctrl+F` 画布节点检索跳转、选中连线实时数据气泡（避让右侧抽屉）、
 *    响应式节点断点控制（同步画布节点卡徽章）、Mock 固定输出弹窗与流水线执行轨迹抽屉（Dataflow X-Ray）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { ViewportPortal, useReactFlow } from "@xyflow/react";
import { UiIcon } from "../../../components/icons.tsx";
import { dispatchAssistantPrompt } from "../../../features/editor-kernels/editor-ai-events.ts";
import { AssistantFormModal } from "../../../features/assistant/AssistantFormModal.tsx";
import { pickLocale, type LocaleId } from "../../../lib/i18n.ts";
import type { DaemonTransport } from "../../../api/transport.ts";
import type { RunView, Topology } from "../../../types.ts";
import {
  computeAnnotationSpawnPoint,
  createCanvasAnnotation,
  readCanvasAnnotations,
  searchCanvasNodes,
  writeCanvasAnnotations,
  type CanvasAnnotationTone,
  type CanvasVisualAnnotation,
} from "./canvas-annotations-store.ts";
import {
  computeAnnotationDragPosition,
  computeAnnotationResizeBounds,
  detectBreakpointHit,
  getCanvasBreakpointsSnapshot,
  resolveEdgePeekSummary,
  setCanvasBreakpointPausedNode,
  setCanvasBreakpoints,
  subscribeCanvasBreakpoints,
  syncCanvasBreakpointsFromStorage,
  toggleCanvasBreakpoint,
} from "./canvas-debug-logic.ts";
import { CanvasTraceDrawer, useBottomLeftClearance, useRightDrawerLayout } from "./CanvasTraceDrawer.tsx";
import "../../../styles/canvas-power-tools.css";

const TONES: readonly CanvasAnnotationTone[] = ["amber", "blue", "teal", "rose"];

type ArchiveEntrySummary = { output?: { content?: string } };
type ArchiveEntriesRpcResult = ArchiveEntrySummary[] | { entries?: ArchiveEntrySummary[] } | null | undefined;

function extractArchiveEntries(res: ArchiveEntriesRpcResult): ArchiveEntrySummary[] {
  if (Array.isArray(res)) return res;
  return Array.isArray(res?.entries) ? res.entries : [];
}

export interface CanvasAnnotationsHookResult {
  items: CanvasVisualAnnotation[];
  add: (kind: "group" | "sticky", pos?: { x: number; y: number }) => void;
  update: (id: string, patch: Partial<CanvasVisualAnnotation>, persist?: boolean) => void;
  remove: (id: string) => void;
}

export { computeAnnotationSpawnPoint };

export function useCanvasVisualAnnotations(
  graphId: string,
  layoutNodes?: Readonly<Record<string, { x: number; y: number; w?: number; h?: number }>>,
): CanvasAnnotationsHookResult {
  const [items, setItems] = useState<CanvasVisualAnnotation[]>(() => readCanvasAnnotations(graphId));
  const layoutNodesRef = useRef(layoutNodes);
  layoutNodesRef.current = layoutNodes;
  useEffect(() => {
    setItems(readCanvasAnnotations(graphId));
  }, [graphId]);

  const commit = useCallback(
    (updater: (prev: CanvasVisualAnnotation[]) => CanvasVisualAnnotation[], persist = true) => {
      setItems((prev) => {
        const next = updater(prev);
        if (persist) writeCanvasAnnotations(graphId, next);
        return next;
      });
    },
    [graphId],
  );

  return {
    items,
    add: (kind, pos) =>
      commit((prev) => {
        const spawn = pos ?? computeAnnotationSpawnPoint(kind, prev.length, layoutNodesRef.current);
        return [
          ...prev,
          createCanvasAnnotation({
            kind,
            x: spawn.x,
            y: spawn.y,
          }),
        ];
      }),
    update: (id, patch, persist = true) =>
      commit((prev) => prev.map((it) => (it.id === id ? { ...it, ...patch, updatedAt: Date.now() } : it)), persist),
    remove: (id) => commit((prev) => prev.filter((it) => it.id !== id)),
  };
}

export function CanvasViewportAnnotations({
  annotations,
  locale,
}: {
  annotations: CanvasAnnotationsHookResult;
  locale: LocaleId;
}) {
  const rf = useReactFlow();
  const L = (zh: string, en: string) => pickLocale(locale, zh, en);
  if (annotations.items.length === 0) return null;

  const startDrag = (ev: React.PointerEvent, item: CanvasVisualAnnotation, fromGrip = false) => {
    if (ev.button !== 0) return;
    if (!fromGrip && (ev.target as HTMLElement).closest("input, textarea, button, [data-testid='canvas-annot-resize-handle']")) {
      return;
    }
    ev.preventDefault();
    ev.stopPropagation();
    const startX = ev.clientX;
    const startY = ev.clientY;
    const orig = { x: item.x, y: item.y };
    let latest = orig;

    const onMove = (m: PointerEvent) => {
      const zoom = Math.max(0.1, rf.getZoom());
      latest = computeAnnotationDragPosition(orig, { dx: m.clientX - startX, dy: m.clientY - startY }, zoom);
      annotations.update(item.id, latest, false);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      annotations.update(item.id, latest, true);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const startResize = (ev: React.PointerEvent, item: CanvasVisualAnnotation) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    const startX = ev.clientX;
    const startY = ev.clientY;
    const orig = { w: item.w, h: item.h };
    let latest = orig;

    const onMove = (m: PointerEvent) => {
      const zoom = Math.max(0.1, rf.getZoom());
      latest = computeAnnotationResizeBounds(orig, { dx: m.clientX - startX, dy: m.clientY - startY }, zoom);
      annotations.update(item.id, latest, false);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      annotations.update(item.id, latest, true);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  return (
    <ViewportPortal>
      <div className="canvas-annotations-viewport" data-testid="canvas-annotations-layer">
        {annotations.items.map((item) => (
          <div
            key={item.id}
            data-testid={`canvas-annotation-${item.kind}`}
            className={`canvas-annot-card is-${item.kind} tone-${item.tone}`}
            style={{
              transform: `translate(${item.x}px, ${item.y}px)`,
              width: item.w,
              height: item.h,
            }}
            onPointerDown={item.kind === "sticky" ? (ev) => startDrag(ev, item, false) : undefined}
          >
            <div
              className="canvas-annot-head nodrag nopan"
              onPointerDown={(ev) => startDrag(ev, item, false)}
              onMouseDown={(ev) => ev.stopPropagation()}
            >
              <span
                className="canvas-annot-grip nodrag nopan"
                data-testid="canvas-annot-drag-handle"
                role="button"
                tabIndex={-1}
                title={L("按住拖拽移动", "Drag to move")}
                aria-label={L("拖拽移动标注", "Drag annotation")}
                onPointerDown={(ev) => startDrag(ev, item, true)}
                onMouseDown={(ev) => ev.stopPropagation()}
              >
                <UiIcon name="grip" size={11} />
              </span>
              <input
                type="text"
                className="canvas-annot-title nodrag nopan"
                value={item.title}
                onMouseDown={(ev) => ev.stopPropagation()}
                onChange={(e) => annotations.update(item.id, { title: e.target.value })}
                aria-label={L("标注标题", "Annotation Title")}
              />
              <div className="canvas-annot-tools">
                <button
                  type="button"
                  className="icon-btn lite nodrag nopan"
                  title={L("切换配色", "Cycle Tone")}
                  onMouseDown={(ev) => ev.stopPropagation()}
                  onClick={() => {
                    const idx = TONES.indexOf(item.tone);
                    annotations.update(item.id, { tone: TONES[(idx + 1) % TONES.length]! });
                  }}
                >
                  <UiIcon name="palette" size={10} />
                </button>
                <button
                  type="button"
                  className="icon-btn lite nodrag nopan"
                  title={L("删除标注", "Delete Annotation")}
                  onMouseDown={(ev) => ev.stopPropagation()}
                  onClick={() => annotations.remove(item.id)}
                >
                  <UiIcon name="close" size={10} />
                </button>
              </div>
            </div>
            {item.kind === "sticky" && (
              <textarea
                className="canvas-annot-body nodrag nopan"
                value={item.body ?? ""}
                onMouseDown={(ev) => ev.stopPropagation()}
                onChange={(e) => annotations.update(item.id, { body: e.target.value })}
                placeholder={L("写下设计备注或说明…", "Write a note…")}
              />
            )}
            <div
              className="canvas-annot-resize nodrag nopan"
              data-testid="canvas-annot-resize-handle"
              role="separator"
              aria-label={L("调整标注大小", "Resize annotation")}
              title={L("拖拽右下角调整大小", "Drag corner to resize")}
              onPointerDown={(ev) => startResize(ev, item)}
              onMouseDown={(ev) => ev.stopPropagation()}
            />
          </div>
        ))}
      </div>
    </ViewportPortal>
  );
}

export interface CanvasPowerToolsHudProps {
  graphId: string;
  branchId?: string;
  topology: Topology;
  runView: RunView | null;
  activeRunId: string | null;
  selectedNodeUid: string | null;
  selectedEdgeId: string | null;
  inspectorVisible?: boolean;
  locale: LocaleId;
  transport: DaemonTransport;
  annotations: CanvasAnnotationsHookResult;
  onFocusNode: (uid: string) => void;
  onSelectNode: (uid: string) => void;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
}

export function CanvasPowerToolsHud(props: CanvasPowerToolsHudProps) {
  const { graphId, branchId, topology, runView, activeRunId, selectedNodeUid, selectedEdgeId, inspectorVisible, locale, transport, annotations, onFocusNode, onSelectNode, onRefresh, onNotify } = props;
  const L = (zh: string, en: string) => pickLocale(locale, zh, en);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchIdx, setSearchIdx] = useState(0);
  const [traceOpen, setTraceOpen] = useState(false);
  const [traceRefreshTick, setTraceRefreshTick] = useState(0);

  const bpSnap = useSyncExternalStore(
    useCallback((cb) => subscribeCanvasBreakpoints(graphId, cb), [graphId]),
    useCallback(() => getCanvasBreakpointsSnapshot(graphId), [graphId]),
  );
  const breakpoints = bpSnap.breakpoints;
  const pausedAtNode = bpSnap.pausedNodeUid;

  const prevStatusesRef = useRef<Map<string, string>>(new Map());
  const pausedRunSetRef = useRef<{ runId: string | null; hit: Set<string> }>({ runId: null, hit: new Set() });
  const bpBannerRef = useRef<HTMLDivElement | null>(null);
  const powerToolbarRef = useRef<HTMLDivElement | null>(null);

  const [mockPinOpen, setMockPinOpen] = useState(false);
  const [mockPinTargetUid, setMockPinTargetUid] = useState<string | null>(null);
  const [mockPinDraft, setMockPinDraft] = useState("");
  const [mockPinError, setMockPinError] = useState<string | null>(null);
  const [mockPinSaving, setMockPinSaving] = useState(false);
  const [edgeSlotContent, setEdgeSlotContent] = useState<string>("");

  const rightDrawer = useRightDrawerLayout(inspectorVisible);
  const powerToolbarBottomPx = useBottomLeftClearance(powerToolbarRef);

  useEffect(() => {
    syncCanvasBreakpointsFromStorage(graphId);
    setCanvasBreakpointPausedNode(graphId, null);
    setMockPinOpen(false);
    setMockPinTargetUid(null);
  }, [graphId]);

  // Ctrl+F / Cmd+F opens canvas node search when canvas has focus (never hijacks inputs or editors)
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent): void => {
      if (ev.isComposing || ev.keyCode === 229) return;
      const target = ev.target as HTMLElement | null;
      if (
        target &&
        (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) ||
          target.isContentEditable ||
          target.closest(".monaco-editor, .tiptap-shell, .editor-wb-surface, .assistant-drawer, .ide-sidebar-pane"))
      ) {
        return;
      }
      if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && !ev.altKey && ev.key.toLowerCase() === "f") {
        ev.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Watch active run node statuses and pause automatically on breakpointed nodes
  useEffect(() => {
    if (!runView || !activeRunId) {
      prevStatusesRef.current = new Map();
      return;
    }
    if (pausedRunSetRef.current.runId !== activeRunId) {
      pausedRunSetRef.current = { runId: activeRunId, hit: new Set() };
      setCanvasBreakpointPausedNode(graphId, null);
    }
    if (runView.status === "completed" || runView.status === "failed" || runView.status === "cancelled") {
      setCanvasBreakpointPausedNode(graphId, null);
    }
    const nextMap = new Map<string, string>();
    for (const rn of runView.nodes ?? []) nextMap.set(rn.nodeUid, rn.status);
    if (runView.status === "running") {
      const hitUid = detectBreakpointHit(breakpoints, prevStatusesRef.current, nextMap, pausedRunSetRef.current.hit);
      if (hitUid) {
        pausedRunSetRef.current.hit.add(hitUid);
        setCanvasBreakpointPausedNode(graphId, hitUid);
        void transport
          .rpc("run.pause", { runId: activeRunId })
          .then(() => {
            const label = String(topology.nodes[hitUid]?.overrides.label ?? hitUid);
            onNotify(L(`已在断点节点「${label}」暂停，检查数据后可放行`, `Paused at breakpoint "${label}"`), "info");
          })
          .catch((err) => {
            setCanvasBreakpointPausedNode(graphId, null);
            onNotify(L(`断点暂停失败：${(err as Error).message}`, `Breakpoint pause failed: ${(err as Error).message}`), "warn");
          });
      }
    }
    prevStatusesRef.current = nextMap;
  }, [L, activeRunId, breakpoints, graphId, onNotify, runView, topology.nodes, transport]);

  const searchHits = useMemo(() => searchCanvasNodes(topology, runView, searchQuery), [topology, runView, searchQuery]);

  const jumpToHit = (idx: number) => {
    if (searchHits.length === 0) return;
    const safe = ((idx % searchHits.length) + searchHits.length) % searchHits.length;
    setSearchIdx(safe);
    const hit = searchHits[safe]!;
    onSelectNode(hit.uid);
    onFocusNode(hit.uid);
  };

  const selectedEdge = selectedEdgeId ? topology.edges[selectedEdgeId] : null;
  const selectedEdgeFrom = selectedEdge?.from ?? null;

  useEffect(() => {
    if (!selectedEdgeFrom) {
      setEdgeSlotContent("");
      return;
    }
    let cancelled = false;
    void transport
      .rpc<ArchiveEntriesRpcResult>("archive.list_entries", {
        graphId,
        ...(branchId ? { branchId } : {}),
        nodeUid: selectedEdgeFrom,
      })
      .then((res) => {
        if (cancelled) return;
        const list = extractArchiveEntries(res);
        const latest = list[list.length - 1];
        setEdgeSlotContent(latest?.output?.content ?? "");
      })
      .catch(() => {
        if (!cancelled) setEdgeSlotContent("");
      });
    return () => {
      cancelled = true;
    };
  }, [branchId, graphId, selectedEdgeFrom, runView?.asOfSeq, transport]);

  const edgePeek = useMemo(
    () => resolveEdgePeekSummary(selectedEdge, topology, runView, edgeSlotContent || undefined),
    [edgeSlotContent, selectedEdge, topology, runView],
  );
  const selectedNode = selectedNodeUid ? topology.nodes[selectedNodeUid] : null;
  const hasSelectedBreakpoint = Boolean(selectedNodeUid && breakpoints.has(selectedNodeUid));

  const toggleBreakpointForNode = useCallback(
    (uid: string) => {
      const next = toggleCanvasBreakpoint(breakpoints, uid);
      setCanvasBreakpoints(graphId, next);
      if (!next.has(uid) && pausedAtNode === uid) {
        setCanvasBreakpointPausedNode(graphId, null);
      }
      onNotify(next.has(uid) ? L("已设置节点断点", "Breakpoint enabled") : L("已取消节点断点", "Breakpoint removed"), "info");
    },
    [breakpoints, graphId, onNotify, pausedAtNode, locale],
  );

  const openMockPinForNode = (uid: string) => {
    setMockPinTargetUid(uid);
    setMockPinDraft("");
    setMockPinError(null);
    setMockPinOpen(true);
    void transport
      .rpc<ArchiveEntriesRpcResult>("archive.list_entries", {
        graphId,
        ...(branchId ? { branchId } : {}),
        nodeUid: uid,
      })
      .then((res) => {
        const list = extractArchiveEntries(res);
        const latest = list[list.length - 1];
        if (latest?.output?.content) setMockPinDraft(latest.output.content);
      })
      .catch((err) => {
        console.debug("[canvas-mock-pin] preload entries failed:", err);
      });
  };

  const handleSaveMockPin = async () => {
    const targetUid = mockPinTargetUid ?? selectedNodeUid ?? pausedAtNode;
    if (!targetUid) return;
    if (!mockPinDraft.trim()) {
      setMockPinError(
        L(
          "模拟输出内容不能为空（如需取消固定，请点击左下角「解除固定」）",
          "Mock output content cannot be empty (click Unpin to clear)",
        ),
      );
      return;
    }
    setMockPinError(null);
    setMockPinSaving(true);
    try {
      const latestEntry = runView?.nodes?.find((n) => n.nodeUid === targetUid)?.latestEntry;
      await transport.rpc("archive.pin", {
        graphId,
        ...(branchId ? { branchId } : {}),
        nodeUid: targetUid,
        ...(typeof latestEntry === "number" && Number.isInteger(latestEntry) && latestEntry >= 1
          ? { sourceEntry: latestEntry }
          : {}),
        payload: { content: mockPinDraft },
        note: "Mock Pin · 模拟固定输出",
      });
      setMockPinOpen(false);
      setMockPinTargetUid(null);
      setMockPinError(null);
      setTraceRefreshTick((n) => n + 1);
      await onRefresh();
      onNotify(L(`已为节点「${String(topology.nodes[targetUid]?.overrides.label ?? targetUid)}」写入 Mock 固定输出`, "Saved Mock Pin output"), "success");
    } catch (err) {
      setMockPinError(L(`写入 Mock Pin 失败：${(err as Error).message}`, `Mock Pin failed: ${(err as Error).message}`));
      onNotify(L(`写入 Mock Pin 失败：${(err as Error).message}`, `Mock Pin failed: ${(err as Error).message}`), "error");
    } finally {
      setMockPinSaving(false);
    }
  };

  const handleUnpinMock = async () => {
    const targetUid = mockPinTargetUid ?? selectedNodeUid ?? pausedAtNode;
    if (!targetUid) return;
    setMockPinSaving(true);
    try {
      await transport.rpc("archive.unpin", { graphId, ...(branchId ? { branchId } : {}), nodeUid: targetUid });
      setMockPinOpen(false);
      setMockPinTargetUid(null);
      setTraceRefreshTick((n) => n + 1);
      await onRefresh();
      onNotify(L("已解除节点固定输出", "Unpinned node output"), "info");
    } catch (err) {
      onNotify(L(`解除失败：${(err as Error).message}`, `Unpin failed: ${(err as Error).message}`), "warn");
    } finally {
      setMockPinSaving(false);
    }
  };

  const drawerOffsetStyle: CSSProperties =
    rightDrawer.open && rightDrawer.width > 0
      ? ({ "--right-drawer-w": `${rightDrawer.width}px` } as CSSProperties)
      : {};

  const bpBannerStyle: CSSProperties = {
    ...drawerOffsetStyle,
  };
  const pausedNodeStatus = pausedAtNode
    ? runView?.nodes?.find((n) => n.nodeUid === pausedAtNode)?.status
    : undefined;
  const pausedNodeCompleted = pausedNodeStatus === "complete";

  return (
    <>
      {/* 画布左下轻量调试与编排工具条（动态避让底部控制坞与语义滤镜条，零重叠） */}
      <div
        ref={powerToolbarRef}
        className="canvas-power-toolbar"
        data-testid="canvas-power-toolbar"
        style={powerToolbarBottomPx !== null ? ({ bottom: `${powerToolbarBottomPx}px` } as CSSProperties) : undefined}
      >
        <button type="button" className={`canvas-power-btn${searchOpen ? " is-active" : ""}`} data-testid="canvas-search-open-btn" title={L("查找画布节点 (Ctrl+F)", "Find Node (Ctrl+F)")} onClick={() => setSearchOpen((v) => !v)}>
          <UiIcon name="search" size={12} /><span>{L("查找", "Find")}</span>
        </button>
        <button type="button" className="canvas-power-btn" data-testid="canvas-add-group-btn" title={L("新建纯视觉分组框（不影响拓扑执行）", "Add Visual Group Frame")} onClick={() => annotations.add("group")}>
          <UiIcon name="layers" size={12} /><span>{L("分组框", "Group")}</span>
        </button>
        <button type="button" className="canvas-power-btn" data-testid="canvas-add-sticky-btn" title={L("新建画布便签注释", "Add Sticky Note")} onClick={() => annotations.add("sticky")}>
          <UiIcon name="file-text" size={12} /><span>{L("便签", "Note")}</span>
        </button>
        <button type="button" className={`canvas-power-btn${traceOpen ? " is-active" : ""}`} data-testid="canvas-trace-btn" aria-expanded={traceOpen} title={L("打开流水线数据流轨迹（Dataflow X-Ray）", "Open Pipeline Execution Trace (Dataflow X-Ray)")} onClick={() => setTraceOpen((v) => !v)}>
          <UiIcon name="activity" size={12} /><span>{L("轨迹", "Trace")}</span>
        </button>
        {selectedNode && selectedNodeUid && (
          <>
            <button type="button" className={`canvas-power-btn${hasSelectedBreakpoint ? " is-danger" : ""}`} data-testid="canvas-breakpoint-toggle-btn" title={L("为当前节点打/取消运行断点", "Toggle breakpoint on selected node")} onClick={() => toggleBreakpointForNode(selectedNodeUid)}>
              <UiIcon name="stop" size={11} /><span>{hasSelectedBreakpoint ? L("取消断点", "Clear BP") : L("设断点", "Breakpoint")}</span>
            </button>
            <button type="button" className="canvas-power-btn" data-testid="canvas-mock-pin-btn" title={L("手写模拟输出并 Pin 住此节点，跳过上游重跑直接测下游", "Edit & Pin mock output for downstream testing")} onClick={() => openMockPinForNode(selectedNodeUid)}>
              <UiIcon name="pin" size={11} /><span>{L("Mock 固定输出", "Mock Pin")}</span>
            </button>
          </>
        )}
      </div>

      {/* Ctrl+F 画布节点搜索跳转浮框 */}
      {searchOpen && (
        <div className={`canvas-search-bar${rightDrawer.open ? " is-shifted-for-drawer" : ""}`} data-testid="canvas-node-search-bar" style={drawerOffsetStyle}>
          <UiIcon name="search" size={13} />
          <input
            type="text"
            autoFocus
            className="canvas-search-input"
            data-testid="canvas-node-search-input"
            value={searchQuery}
            onChange={(e) => { setSearchQuery(e.target.value); setSearchIdx(0); }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Escape") { setSearchOpen(false); return; }
              if (e.key === "Enter") { e.preventDefault(); jumpToHit(e.shiftKey ? searchIdx - 1 : searchIdx + (searchQuery ? 0 : 1)); }
            }}
            placeholder={L("按名称、ID、类型、提示词或报错状态查找节点…", "Search nodes by label, id, type, prompt, or status…")}
          />
          <span className="mono subtle" style={{ fontSize: 10.5 }}>
            {searchHits.length > 0 ? `${Math.min(searchIdx + 1, searchHits.length)}/${searchHits.length}` : "0/0"}
          </span>
          <button type="button" className="icon-btn lite" disabled={searchHits.length === 0} onClick={() => jumpToHit(searchIdx - 1)}><UiIcon name="chevron-up" size={12} /></button>
          <button type="button" className="icon-btn lite" disabled={searchHits.length === 0} onClick={() => jumpToHit(searchIdx + 1)}><UiIcon name="chevron-down" size={12} /></button>
          <button type="button" className="icon-btn lite" onClick={() => setSearchOpen(false)}><UiIcon name="close" size={12} /></button>
        </div>
      )}

      {/* 断点命中暂停控制条（右下浮停，避让顶部运行栏与画布节点主体） */}
      {pausedAtNode && activeRunId && (
        <div
          ref={bpBannerRef}
          className={`canvas-breakpoint-banner${rightDrawer.open ? " is-shifted-for-drawer" : ""}`}
          data-testid="canvas-breakpoint-banner"
          role="status"
          style={bpBannerStyle}
        >
          <UiIcon name="stop" size={13} />
          <span>
            {pausedNodeCompleted
              ? L(
                  `断点命中：「${String(topology.nodes[pausedAtNode]?.overrides.label ?? pausedAtNode)}」已完成产出，已暂停待检`,
                  `Breakpoint hit after "${String(topology.nodes[pausedAtNode]?.overrides.label ?? pausedAtNode)}" completed — paused for inspection`,
                )
              : L(
                  `断点暂停于「${String(topology.nodes[pausedAtNode]?.overrides.label ?? pausedAtNode)}」`,
                  `Paused at breakpoint "${String(topology.nodes[pausedAtNode]?.overrides.label ?? pausedAtNode)}"`,
                )}
          </span>
          <button
            type="button"
            className="btn tiny primary"
            data-testid="canvas-breakpoint-resume-btn"
            onClick={() => {
              void transport
                .rpc("run.resume", { runId: activeRunId })
                .then(() => {
                  setCanvasBreakpointPausedNode(graphId, null);
                  onNotify(L("已放行断点继续执行", "Resumed from breakpoint"), "success");
                })
                .catch((err) => {
                  onNotify(L(`放行继续失败：${(err as Error).message}`, `Resume failed: ${(err as Error).message}`), "error");
                });
            }}
          >
            {L("放行继续", "Step / Resume")}
          </button>
          <button type="button" className="btn tiny" onClick={() => openMockPinForNode(pausedAtNode)}>
            {L("修改输出", "Edit Output")}
          </button>
        </div>
      )}

      {/* 流水线执行轨迹抽屉（Dataflow X-Ray） */}
      <CanvasTraceDrawer
        open={traceOpen}
        graphId={graphId}
        branchId={branchId}
        topology={topology}
        runView={runView}
        breakpoints={breakpoints}
        pausedNodeUid={pausedAtNode}
        locale={locale}
        transport={transport}
        refreshTick={traceRefreshTick}
        shiftedForDrawer={rightDrawer.open}
        drawerOffsetPx={rightDrawer.width}
        hasEdgePeek={Boolean(edgePeek)}
        onFocusNode={onFocusNode}
        onSelectNode={onSelectNode}
        onOpenMockPin={openMockPinForNode}
        onToggleBreakpoint={toggleBreakpointForNode}
        onNotify={onNotify}
        onClose={() => setTraceOpen(false)}
      />

      {/* 选中连线实时数据载荷气泡（右侧属性/AI 抽屉打开时自动左移避让，100% 不被遮挡） */}
      {edgePeek && (
        <aside
          className={`canvas-edge-peek-card${rightDrawer.open ? " is-shifted-for-drawer" : ""}`}
          data-testid="canvas-edge-peek-card"
          style={drawerOffsetStyle}
        >
          <div className="canvas-edge-peek-head">
            <span className="mono" style={{ fontWeight: 600 }}>
              {edgePeek.fromLabel} [{edgePeek.fromPort}] → {edgePeek.toLabel} [{edgePeek.toPort}]
            </span>
            <span className="ide-count-pill">{edgePeek.kind}</span>
            {edgePeek.hasData && <span className="mono subtle">~{edgePeek.estimatedTokens} tok</span>}
          </div>
          {edgePeek.condition && (
            <div className="canvas-edge-peek-cond mono">
              {L("路由条件：", "Condition: ")}
              {edgePeek.condition}
            </div>
          )}
          <pre className="canvas-edge-peek-body mono">
            {edgePeek.hasData
              ? edgePeek.payloadPreview.slice(0, 600)
              : L("暂无实时流经数据（运行该上游节点后可在此直接透视输出载荷）", "No live payload yet. Run the upstream node to inspect output here.")}
          </pre>
          <div className="canvas-edge-peek-actions">
            {edgePeek.hasData && (
              <button
                type="button"
                className="btn tiny"
                onClick={() => {
                  void navigator.clipboard?.writeText(edgePeek.payloadPreview).catch(() => undefined);
                  onNotify(L("已复制连线载荷", "Copied edge payload"), "info");
                }}
              >
                <UiIcon name="copy" size={11} /> {L("复制", "Copy")}
              </button>
            )}
            <button
              type="button"
              className="btn tiny"
              onClick={() =>
                dispatchAssistantPrompt(
                  L(
                    `请分析连线 ${edgePeek.fromLabel} -> ${edgePeek.toLabel}（类型：${edgePeek.kind}）的数据衔接是否合理：\n\`\`\`\n${edgePeek.payloadPreview.slice(0, 1200) || "(暂无产出)"}\n\`\`\``,
                    `Inspect data flow across edge ${edgePeek.fromLabel} -> ${edgePeek.toLabel}:\n\`\`\`\n${edgePeek.payloadPreview.slice(0, 1200) || "(empty)"}\n\`\`\``,
                  ),
                )
              }
            >
              <UiIcon name="sparkles" size={11} /> {L("AI 分析连线", "Ask AI")}
            </button>
          </div>
        </aside>
      )}

      {/* Mock 固定输出编辑弹窗 */}
      <AssistantFormModal
        open={mockPinOpen}
        title={L("编辑模拟固定输出 (Mock Pin)", "Edit Mock Pinned Output")}
        subtitle={L("将固定输出写入该节点槽位并锁定，下游节点可直接复跑测试，无需消耗上游 LLM", "Pins custom mock output on this node so downstream nodes can test instantly")}
        icon="pin"
        size="md"
        testId="canvas-mock-pin-modal"
        onClose={() => { setMockPinOpen(false); setMockPinTargetUid(null); }}
        onSubmit={() => void handleSaveMockPin()}
        footerLeft={
          <button type="button" className="btn small" disabled={mockPinSaving} onClick={() => void handleUnpinMock()}>
            {L("解除固定", "Unpin")}
          </button>
        }
        footerRight={
          <>
            <button type="button" className="btn small" onClick={() => { setMockPinOpen(false); setMockPinTargetUid(null); }}>
              {L("取消", "Cancel")}
            </button>
            <button type="button" className="btn small primary" data-testid="canvas-mock-pin-save-btn" disabled={mockPinSaving} onClick={() => void handleSaveMockPin()}>
              {mockPinSaving ? L("锁定中…", "Pinning…") : L("保存并锁定输出", "Save & Pin")}
            </button>
          </>
        }
      >
        <label className="afm-field">
          <span>{L("模拟输出正文（文本或 JSON）", "Mock Output Content (Text or JSON)")}</span>
          <textarea
            className="afm-textarea mono"
            data-testid="canvas-mock-pin-textarea"
            rows={8}
            value={mockPinDraft}
            onChange={(e) => {
              setMockPinDraft(e.target.value);
              if (mockPinError) setMockPinError(null);
            }}
            placeholder={L("在此输入供下游测试的固定输出内容…", "Enter mock output payload for downstream nodes…")}
          />
          {mockPinError && (
            <span className="afm-error-text" role="alert" data-testid="canvas-mock-pin-error">
              {mockPinError}
            </span>
          )}
        </label>
      </AssistantFormModal>
    </>
  );
}
