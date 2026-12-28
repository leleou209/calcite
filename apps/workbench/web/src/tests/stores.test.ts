import { test } from "node:test";
import assert from "node:assert/strict";
import { InteractionStore } from "../store/interaction-store.ts";
import { LayoutStore } from "../store/layout-store.ts";
import { ServerTruthStore } from "../store/server-truth.ts";
import type { Topology } from "../types.ts";

function topology(version = 7): Topology {
  return {
    schemaVersion: 2,
    id: "g",
    name: "G",
    profileTags: [],
    version,
    maxLoopCount: 5,
    blackboard: {},
    nodes: {
      n1: { uid: "n1", primitive: "worker", overrides: { label: "N1", persona: "", toolMode: "readwrite", tools: [], references: [], outputContract: { mode: "text" }, joinPolicy: "AND", retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] }, blackboardReads: [], blackboardWrites: [], workspaceIsolation: "shared", snapshotBeforeRun: false }, lifecycle: "active", execMode: "active" },
    },
    edges: {},
  };
}

test("ServerTruth：RPC 镜像更新、订阅通知、不可变快照", () => {
  const store = new ServerTruthStore();
  let notified = 0;
  const off = store.subscribe(() => notified++);
  const before = store.getSnapshot();
  store.loadGraph({ graph: topology(7), diagnostics: [{ code: "W01", severity: "warning", message: "w" }] });
  const after = store.getSnapshot();
  assert.notEqual(after, before);
  assert.equal(after.topology?.version, 7);
  assert.equal(after.activeGraphId, "g");
  assert.equal(after.diagnostics.length, 1);
  assert.ok(notified >= 1);
  store.updateNodeOverride("n1", { model: "opus" });
  assert.equal(store.getSnapshot().topology?.nodes.n1?.overrides.model, "opus");
  assert.equal(after.topology?.nodes.n1?.overrides.model, undefined, "旧快照不得被原地修改");
  off();
});

test("Layer 隔离：拖动画布只改 Layout，不触碰 ServerTruth.topology.version", async () => {
  const server = new ServerTruthStore();
  server.loadGraph({ graph: topology(7) });
  let saved = 0;
  let savedLayout: unknown;
  const layout = new LayoutStore({
    debounceMs: 20,
    onSave: (l) => { saved++; savedLayout = l; },
  });
  layout.applyLayout({ schemaVersion: 1, graphId: "g", nodes: { n1: { x: 0, y: 0, w: 176, h: 84 } }, viewport: { tx: 0, ty: 0, scale: 1 } });
  layout.setNodePosition("n1", 13, 19, { snap: true });
  assert.equal(saved, 0, "防抖窗口内不得写盘");
  await sleep(45);
  assert.equal(saved, 1);
  const state = layout.getSnapshot();
  assert.deepEqual({ x: state.nodes.n1!.x, y: state.nodes.n1!.y }, { x: 16, y: 16 }, "释放时 8px 吸附");
  assert.equal(server.getSnapshot().topology?.version, 7, "layout 绝不递增 topology.version");
  assert.ok(savedLayout);
  layout.setNodePosition("n1", 20, 20, { persist: false });
  await sleep(30);
  assert.equal(saved, 1, "persist:false 不触发保存");
  layout.dispose();
});

test("Interaction：409 冲突状态流只允许 pull / discard 两条显式路径", () => {
  const store = new InteractionStore();
  assert.equal(store.getSnapshot().conflict, null);
  store.openConflict({ method: "graph.apply", baseVersion: 3, currentVersion: 5, failedOps: [{ op: "patch_node_overrides", uid: "n1" }], message: "conflict" });
  assert.equal(store.getSnapshot().conflict?.currentVersion, 5);
  assert.equal(store.getSnapshot().lastConflictResolution, null);
  store.resolveConflict("pull");
  assert.equal(store.getSnapshot().conflict, null);
  assert.equal(store.getSnapshot().lastConflictResolution, "pull");

  store.openConflict({ method: "graph.apply", baseVersion: 1, currentVersion: 2, failedOps: [] });
  store.resolveConflict("discard");
  assert.equal(store.getSnapshot().lastConflictResolution, "discard");
});

test("Interaction：双核切换 / 武装放置 / 检查器折叠互不污染 ServerTruth", () => {
  const server = new ServerTruthStore();
  server.loadGraph({ graph: topology(7) });
  const before = server.getSnapshot();
  const ui = new InteractionStore();
  ui.setCore("run");
  ui.setSubpage("diff");
  ui.armPrefab("builtin:engineer");
  ui.setInspectorCollapsed(true);
  ui.setLineKind("reject");
  assert.equal(ui.getSnapshot().core, "run");
  assert.equal(ui.getSnapshot().subpage, "diff");
  assert.equal(ui.getSnapshot().armedPrefabId, "builtin:engineer");
  assert.equal(ui.getSnapshot().inspectorCollapsed, true);
  assert.equal(ui.getSnapshot().lineKind, "reject");
  assert.equal(server.getSnapshot(), before, "Interaction 变化不得改 ServerTruth 引用");
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("Interaction：selectedNodeUids 与 selectedNodeUid 双向同步", () => {
  const ui = new InteractionStore();
  ui.selectNode("n1");
  assert.deepEqual(ui.getSnapshot().selectedNodeUids, ["n1"]);
  assert.equal(ui.getSnapshot().selectedNodeUid, "n1");

  ui.toggleSelectNode("n2");
  assert.deepEqual(ui.getSnapshot().selectedNodeUids, ["n1", "n2"]);
  assert.equal(ui.getSnapshot().selectedNodeUid, "n2");

  ui.toggleSelectNode("n1");
  assert.deepEqual(ui.getSnapshot().selectedNodeUids, ["n2"]);
  assert.equal(ui.getSnapshot().selectedNodeUid, "n2");

  ui.setSelectedNodes(["a", "b", "a"]);
  assert.deepEqual(ui.getSnapshot().selectedNodeUids, ["a", "b"]);
  assert.equal(ui.getSnapshot().selectedNodeUid, "a");

  ui.selectEdge("e1");
  assert.equal(ui.getSnapshot().selectedNodeUid, null);
  assert.deepEqual(ui.getSnapshot().selectedNodeUids, []);
});

test("Interaction：切图清理瞬时浮层与布局撤销栈", () => {
  const ui = new InteractionStore();
  ui.setMarqueeDraft({ startX: 0, startY: 0, curX: 10, curY: 10 });
  ui.setStaleTrace("n1", true);
  ui.setImpactPreview({ sourceNodeUid: "n1", mode: "dirty_only", nodeRoles: {}, highlightedEdgeIds: new Set(), rerunCount: 0, reuseCount: 0, pinGuardCount: 0, savedUsdEstimate: 0 });
  ui.setLinking({ fromUid: "n1", cursorX: 1, cursorY: 1, kind: "required", sourcePort: "out", startClientX: 0, startClientY: 0 });
  ui.pushUndoVersion(3);
  ui.setSelectedNodes(["n1", "n2"]);

  ui.clearTransientOnGraphSwitch("g2");
  const state = ui.getSnapshot();
  assert.equal(state.marqueeDraft, null);
  assert.equal(state.staleTrace, null);
  assert.equal(state.impactPreview, null);
  assert.equal(state.linkingDraft, null);
  assert.deepEqual(state.selectedNodeUids, []);
  assert.equal(state.selectedNodeUid, null);
  assert.equal(state.historyCursor.graphId, "g2");
  assert.deepEqual(state.historyCursor.undoStack, []);
});

test("Interaction：切模式清理（run 清武装/浮层，studio 停回放并回 LIVE）", () => {
  const ui = new InteractionStore();
  ui.armPrefab("builtin:engineer");
  ui.setMarqueeDraft({ startX: 0, startY: 0, curX: 1, curY: 1 });
  ui.setLinking({ fromUid: "n1", cursorX: 0, cursorY: 0, kind: "required" });
  ui.selectNode("n1");

  ui.setCore("run");
  let state = ui.getSnapshot();
  assert.equal(state.armedPrefabId, null);
  assert.equal(state.marqueeDraft, null);
  assert.equal(state.linkingDraft, null);
  assert.equal(state.selectedNodeUid, "n1", "Run Deck 仍需保留选中节点");

  ui.setScrubber({ playing: true, liveFollow: false, cursorIndex: 3 });
  ui.setCore("studio");
  state = ui.getSnapshot();
  assert.equal(state.scrubber.playing, false);
  assert.equal(state.scrubber.liveFollow, true);
});

test("Interaction：historyCursor Undo/Redo 状态机与 inFlight", () => {
  const ui = new InteractionStore();
  ui.pushUndoVersion(6);
  ui.pushUndoVersion(7);
  ui.pushUndoVersion(7);
  assert.deepEqual(ui.getSnapshot().historyCursor.undoStack, [6, 7]);

  assert.equal(ui.popUndo(8), 7);
  assert.deepEqual(ui.getSnapshot().historyCursor.redoStack, [8]);
  assert.equal(ui.popUndo(6), 6);
  assert.equal(ui.popUndo(), undefined);

  assert.equal(ui.popRedo(9), 6, "redo 按最近撤销顺序 LIFO 回放");
  assert.equal(ui.popRedo(), 8);
  assert.equal(ui.popRedo(), undefined);
  ui.setHistoryInFlight(true);
  assert.equal(ui.getSnapshot().historyCursor.inFlight, true);
  ui.resetHistory("g2");
  assert.equal(ui.getSnapshot().historyCursor.graphId, "g2");
  assert.deepEqual(ui.getSnapshot().historyCursor.undoStack, []);
});

test("Layout：setNodesPositions + recordUndo 最多 10 步回退", () => {
  const layout = new LayoutStore({ debounceMs: 20 });
  layout.applyLayout({ schemaVersion: 1, graphId: "g", nodes: { n1: { x: 0, y: 0, w: 184, h: 92 } }, viewport: { tx: 0, ty: 0, scale: 1 } });
  for (let i = 1; i <= 12; i++) {
    layout.setNodesPositions({ n1: { x: i * 10, y: 0 } }, { recordUndo: true, persist: false });
  }
  assert.equal(layout.canUndoLayout(), true);
  let undone = 0;
  while (layout.undoLastLayoutBatch()) undone++;
  assert.equal(undone, 10, "本地布局撤销栈上限 10 步");
  assert.equal(layout.canUndoLayout(), false);
  layout.dispose();
});

test("Layout：moveNodesDelta 批量增量 + 零拓扑版本污染", async () => {
  const server = new ServerTruthStore();
  server.loadGraph({ graph: topology(7) });
  const before = server.getSnapshot();
  const layout = new LayoutStore({ debounceMs: 20 });
  layout.applyLayout({ schemaVersion: 1, graphId: "g", nodes: { n1: { x: 0, y: 0, w: 184, h: 92 }, n2: { x: 100, y: 100, w: 184, h: 92 } }, viewport: { tx: 0, ty: 0, scale: 1 } });

  layout.moveNodesDelta(["n1", "n2"], 16, -8, { persist: false });
  const moved = layout.getSnapshot().nodes;
  assert.deepEqual({ x: moved.n1!.x, y: moved.n1!.y }, { x: 16, y: -8 });
  assert.deepEqual({ x: moved.n2!.x, y: moved.n2!.y }, { x: 116, y: 92 });

  layout.moveNodesDelta(["n1", "n2"], 16, -8, { persist: false });
  assert.equal(layout.getSnapshot().nodes.n1!.x, 32, "增量基于当前坐标，不累积浮点漂移");
  assert.equal(server.getSnapshot(), before, "布局变更绝不修改 ServerTruth 引用");
  assert.equal(server.getSnapshot().topology?.version, 7);
  layout.dispose();
});

test("Layout：reset 清空 layoutUndoStack", () => {
  const layout = new LayoutStore();
  layout.applyLayout({ schemaVersion: 1, graphId: "g", nodes: { n1: { x: 0, y: 0, w: 184, h: 92 } }, viewport: { tx: 0, ty: 0, scale: 1 } });
  layout.setNodesPositions({ n1: { x: 10, y: 10 } }, { recordUndo: true });
  assert.equal(layout.canUndoLayout(), true);
  layout.reset("g2");
  assert.equal(layout.canUndoLayout(), false);
});

test("ServerTruth：runEvents 按 seq 去重升序，切 Run 自动隔离", () => {
  const store = new ServerTruthStore();
  store.appendRunEvent("r1", { seq: 2, type: "b" });
  store.appendRunEvent("r1", { seq: 1, type: "a" });
  store.appendRunEvent("r1", { seq: 2, type: "b2" });
  assert.deepEqual(store.getSnapshot().runEvents.map((event) => event.seq), [1, 2]);
  assert.equal(store.getSnapshot().runEvents[1]!.type, "b2", "同 seq 后到者覆盖");
  assert.equal(store.getSnapshot().runEventsRunId, "r1");

  store.appendRunEvent("r2", { seq: 9, type: "x" });
  assert.deepEqual(store.getSnapshot().runEvents.map((event) => event.seq), [9]);
  assert.equal(store.getSnapshot().runEventsRunId, "r2");

  store.setRunEvents("r3", [{ seq: 5, type: "c" }, { seq: 4, type: "d" }, { seq: 5, type: "c2" }]);
  assert.deepEqual(store.getSnapshot().runEvents.map((event) => event.seq), [4, 5]);
  store.clearRunEvents();
  assert.deepEqual(store.getSnapshot().runEvents, []);
  assert.equal(store.getSnapshot().runEventsRunId, null);
});

test("Layout：同图刷新拉回旧 layout.json 不得抹掉刚拖放的未落盘节点坐标；切图则完整替换", async () => {
  const saved: Array<Record<string, { x: number; y: number }>> = [];
  const layout = new LayoutStore({
    debounceMs: 500,
    onSave: async (incoming) => {
      saved.push(
        Object.fromEntries(Object.entries(incoming.nodes).map(([k, v]) => [k, { x: v.x, y: v.y }])),
      );
    },
  });
  layout.applyLayout({
    schemaVersion: 1,
    graphId: "g1",
    nodes: { n1: { x: 40, y: 80, w: 268, h: 152 } },
    viewport: { tx: 0, ty: 0, scale: 1 },
  });

  // 拖放新节点到 (620, -140)，尚未 flush 落盘
  layout.setNodesPositions({ n_dropped: { x: 620, y: -140, w: 296, h: 216 } }, { persist: true });
  // 并发 SSE / load_layout 拉回不含 n_dropped 的旧布局
  layout.applyLayout({
    schemaVersion: 1,
    graphId: "g1",
    nodes: { n1: { x: 40, y: 80, w: 268, h: 152 } },
    viewport: { tx: 0, ty: 0, scale: 1 },
  });

  assert.deepEqual(
    { x: layout.getSnapshot().nodes.n_dropped?.x, y: layout.getSnapshot().nodes.n_dropped?.y },
    { x: 620, y: -140 },
    "同图并发 applyLayout 必须保留刚拖放节点的本地坐标",
  );

  // flush 后落盘且移出脏集
  await layout.flush();
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0]!.n_dropped, { x: 620, y: -140 });

  // 切到另一张图 g2 时不保留 g1 的节点
  layout.applyLayout({
    schemaVersion: 1,
    graphId: "g2",
    nodes: { other: { x: 10, y: 20, w: 268, h: 152 } },
    viewport: { tx: 0, ty: 0, scale: 1 },
  });
  assert.equal(layout.getSnapshot().nodes.n_dropped, undefined);
  assert.equal(layout.getSnapshot().nodes.other?.x, 10);
  layout.dispose();
});
