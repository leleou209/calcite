/**
 * Wave Opt — Shell, Hotkeys, App Center, QuickConnect, Canvas Drag/Undo,
 * BottomConsole/LiveStream & React/Canvas/Bundle Performance regression suite.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { LayoutStore, nextCanvasHistoryClock } from "../store/layout-store.ts";
import { MAX_RUN_EVENTS, ServerTruthStore } from "../store/server-truth.ts";

const WEB_SRC = resolve(import.meta.dirname, "..");
const readSrc = (rel: string): string => readFileSync(resolve(WEB_SRC, rel), "utf8");

test("1. LayoutStore: multi-node drag, arrow nudge, undo/redo stacks & monotonic history clock", () => {
  const layout = new LayoutStore({ debounceMs: 50 });
  layout.applyLayout({
    schemaVersion: 1,
    graphId: "g_drag",
    nodes: {
      n1: { x: 100, y: 100, w: 200, h: 120 },
      n2: { x: 400, y: 100, w: 200, h: 120 },
      n3: { x: 700, y: 100, w: 200, h: 120 },
    },
    viewport: { tx: 0, ty: 0, scale: 1 },
  });

  // Strict monotonic clock even within same millisecond
  const t0 = nextCanvasHistoryClock();
  const t1 = nextCanvasHistoryClock();
  const t2 = nextCanvasHistoryClock();
  assert.ok(t1 > t0 && t2 > t1, "history clock must be strictly monotonic");

  // Multi-node batch drag persists all moved nodes in one undo step
  layout.setNodesPositions(
    { n1: { x: 140, y: 120 }, n2: { x: 440, y: 120 }, n3: { x: 740, y: 120 } },
    { persist: false, recordUndo: true },
  );
  const dragUndoAt = layout.peekLastUndoTimestamp();
  assert.ok(typeof dragUndoAt === "number" && dragUndoAt > t2);

  // Arrow nudge records undo step with strictly newer timestamp
  layout.moveNodesDelta(["n1", "n2"], 8, -8, { persist: false, recordUndo: true });
  const nudgeUndoAt = layout.peekLastUndoTimestamp();
  assert.ok(typeof nudgeUndoAt === "number" && nudgeUndoAt > dragUndoAt);
  assert.equal(layout.getSnapshot().nodes.n1?.x, 148);
  assert.equal(layout.getSnapshot().nodes.n2?.y, 112);
  assert.equal(layout.canRedoLayout(), false);

  // Undo nudge -> restores post-drag coords and populates redo stack
  assert.equal(layout.undoLastLayoutBatch(), true);
  assert.equal(layout.getSnapshot().nodes.n1?.x, 140);
  assert.equal(layout.getSnapshot().nodes.n2?.y, 120);
  assert.equal(layout.canRedoLayout(), true);
  assert.ok((layout.peekLastRedoTimestamp() ?? 0) > nudgeUndoAt);

  // Undo multi-node drag -> restores all 3 nodes atomically
  assert.equal(layout.undoLastLayoutBatch(), true);
  assert.equal(layout.getSnapshot().nodes.n1?.x, 100);
  assert.equal(layout.getSnapshot().nodes.n2?.x, 400);
  assert.equal(layout.getSnapshot().nodes.n3?.x, 700);
  assert.equal(layout.canUndoLayout(), false);

  // Redo restores drag, then redo restores nudge
  assert.equal(layout.redoLastLayoutBatch(), true);
  assert.equal(layout.getSnapshot().nodes.n1?.x, 140);
  assert.equal(layout.getSnapshot().nodes.n3?.x, 740);

  // New layout edit clears remaining redo stack
  layout.setNodePosition("n1", 200, 200, { persist: false, recordUndo: true });
  assert.equal(layout.canRedoLayout(), false);

  // clearRedo & reset clean up both stacks
  assert.equal(layout.undoLastLayoutBatch(), true);
  assert.equal(layout.canRedoLayout(), true);
  layout.clearRedo();
  assert.equal(layout.canRedoLayout(), false);
  layout.reset("g_other");
  assert.equal(layout.canUndoLayout(), false);
  assert.equal(layout.canRedoLayout(), false);
  layout.dispose();
});

test("2. ServerTruthStore: caps runEvents sliding window at MAX_RUN_EVENTS (1500)", () => {
  assert.equal(MAX_RUN_EVENTS, 1500);
  const store = new ServerTruthStore();

  // Fast path: 1,700 monotonic events -> retains newest 1,500 (seq 201..1700)
  for (let seq = 1; seq <= 1700; seq += 1) {
    store.appendRunEvent("run_long", { seq, type: "tick" });
  }
  const snap = store.getSnapshot();
  assert.equal(snap.runEvents.length, MAX_RUN_EVENTS);
  assert.equal(snap.runEvents[0]?.seq, 201);
  assert.equal(snap.runEvents[snap.runEvents.length - 1]?.seq, 1700);

  // Out-of-order slow path stays capped and sorted
  store.appendRunEvent("run_long", { seq: 1699, type: "tick_updated" });
  assert.equal(store.getSnapshot().runEvents.length, MAX_RUN_EVENTS);
  assert.equal(store.getSnapshot().runEvents.find((e) => e.seq === 1699)?.type, "tick_updated");

  // Ephemeral events never pollute persistent runEvents
  store.appendRunEvent("run_long", { seq: 9999, type: "token_delta", ephemeral: true });
  assert.equal(store.getSnapshot().runEvents[store.getSnapshot().runEvents.length - 1]?.seq, 1700);

  // Bulk setRunEvents also enforces window cap
  const bulk = Array.from({ length: 2200 }, (_, i) => ({ seq: i + 1, type: "bulk" }));
  store.setRunEvents("run_bulk", bulk);
  assert.equal(store.getSnapshot().runEvents.length, MAX_RUN_EVENTS);
  assert.equal(store.getSnapshot().runEvents[0]?.seq, 701);
  assert.equal(store.getSnapshot().runEvents[MAX_RUN_EVENTS - 1]?.seq, 2200);
});

test("3. Shell, Hotkeys, App Center & QuickConnect polish contracts", () => {
  const emptyView = readSrc("components/WorkbenchEmptyView.tsx");
  const scenarioMatches = emptyView.match(/data-testid="wb-empty-scenarios-section"/g) ?? [];
  assert.equal(scenarioMatches.length, 1, "WorkbenchEmptyView must render exactly one scenarios section");
  assert.doesNotMatch(emptyView, /DeepSeek 就绪|DeepSeek Ready/);

  const shell = readSrc("components/Shell.tsx");
  assert.doesNotMatch(shell, /desktop-win-controls[\s\S]{0,200}style=\{\{\s*height:\s*50\s*\}\}/);
  assert.match(shell, /subscribeAppCenterEnabled/);
  assert.match(shell, /showAssistantDock/);

  const dockShell = readSrc("shell/useWorkbenchDockShell.ts");
  assert.match(dockShell, /const next = removeTopLevelDockPane\(topLevelDockRef\.current,\s*tabId\)/);
  assert.match(dockShell, /matchesShortcut\(ev,\s*"global\.toggleSidebar"\)/);
  assert.match(dockShell, /matchesShortcut\(ev,\s*"node\.toggleBypass"\)/);
  assert.match(dockShell, /matchesShortcut\(ev,\s*"global\.toggleTerminal"\)/);
  assert.match(dockShell, /target\.closest\("\.xterm"\)/);
  assert.match(dockShell, /script:\s*\{\s*runtime:\s*"python",\s*code:/);
  assert.match(dockShell, /script:\s*\{\s*runtime:\s*"js",\s*code:/);
  assert.match(dockShell, /source:\s*\{\s*active:\s*true,\s*mode:\s*"text",\s*defaultContent:/);
  assert.match(dockShell, /const applyDockPreset = useCallback/);

  const hotkeys = readSrc("shell/useWorkbenchModalsAndHotkeys.ts");
  assert.match(hotkeys, /openEditorTab\?:\s*\(\) => void/);
  assert.match(hotkeys, /hasDirtyEditorDocs\?:\s*boolean/);
  assert.match(hotkeys, /opts\.annotationController\.hasAnyUnsentDrafts\(\)\s*\|\|\s*opts\.hasDirtyEditorDocs/);
  assert.match(hotkeys, /if \(opts\.openEditorTab\) opts\.openEditorTab\(\)/);

  const app = readSrc("App.tsx");
  assert.match(app, /calcite:force-open-blackboard/);
  assert.match(app, /onApplyDockPreset=\{dockShell\.applyDockPreset\}/);
  assert.match(app, /onTopologyApplied=\{ws\.handleTopologyApplied\}/);
  assert.match(app, /showAssistantDock=\{showAssistantDock\}/);
  assert.match(app, /assistantContextOpen/);

  const sidebar = readSrc("components/LeftWorkspaceSidebar.tsx");
  assert.match(sidebar, /data-testid="sidebar-app-center-btn"/);
  assert.match(sidebar, /data-testid="sidebar-plugins-market-btn"/);
  assert.doesNotMatch(sidebar, /left-rail-nodes/);
  assert.match(sidebar, /subscribeAppCenterEnabled/);

  const pluginPanel = readSrc("features/plugins/PluginManagerPanel.tsx");
  assert.match(pluginPanel, /data-readonly="true"/);
  assert.match(pluginPanel, /data-testid="module-toggle-assistant-dock"/);
  assert.match(pluginPanel, /data-testid="module-toggle-mission-room"/);

  const quickConnect = readSrc("features/models/QuickConnectSetupDrawer.tsx");
  assert.match(quickConnect, /useState<string \| null>\(null\)/);
  assert.match(quickConnect, /value=\{baseUrlOverride \?\? preset\.baseUrl\}/);
  assert.doesNotMatch(quickConnect, /场景 2|Scenario 2/);
  assert.match(quickConnect, /if \(event\.isComposing \|\| event\.keyCode === 229\) return;/);

  const quickOpen = readSrc("features/workbench-dock/UnifiedQuickOpenModal.tsx");
  assert.match(quickOpen, /if \(ev\.nativeEvent\.isComposing \|\| ev\.keyCode === 229\) return;/);

  const modalsHost = readSrc("shell/GlobalModalsHost.tsx");
  assert.match(modalsHost, /if \(!server\.topology\)[\s\S]*?await props\.createTemplate\(\{\s*template:\s*"blank"/);
});

test("4. Canvas Drag/Undo, Edge Click Contract, BottomConsole & LiveStream ergonomics", () => {
  const drag = readSrc("units/canvas/interaction/useCanvasNodeDragAndContext.ts");
  assert.match(drag, /\(_event,\s*node,\s*draggedNodes\)/);
  assert.match(drag, /layoutStore\.setNodesPositions\(updates,\s*\{\s*persist:\s*true,\s*recordUndo:\s*true\s*\}\)/);
  assert.match(drag, /if \(!rightDockOpen\)\s*\{\s*propsRef\.current\.onOpenEdgeInspector\?\.\(edge\.id\);/);

  const workspace = readSrc("shell/useWorkbenchWorkspace.ts");
  assert.match(workspace, /nextCanvasHistoryClock/);
  assert.match(workspace, /layoutStore\.peekLastUndoTimestamp\(\)/);
  assert.match(workspace, /layoutStore\.peekLastRedoTimestamp\(\)/);
  assert.match(workspace, /layoutStore\.redoLastLayoutBatch\(\)/);

  const shortcuts = readSrc("units/canvas/interaction/canvas-shortcuts.ts");
  assert.match(shortcuts, /moveNodesDelta\(selIds,\s*dx,\s*dy,\s*\{\s*snap:\s*false,\s*persist:\s*true,\s*recordUndo:\s*true\s*\}\)/);
  assert.match(shortcuts, /layoutStore\.redoLastLayoutBatch\(\)/);

  const floating = readSrc("units/canvas/view/CanvasFloatingControls.tsx");
  assert.match(floating, /layoutStore\.redoLastLayoutBatch\(\)/);

  const bottomConsole = readSrc("components/BottomConsole.tsx");
  assert.match(bottomConsole, /pinnedGraphMismatch/);
  assert.match(bottomConsole, /data-testid="bottom-dock-pinned-mismatch-banner"/);
  assert.match(bottomConsole, /data-testid="bottom-dock-jump-pinned-btn"/);
  assert.match(bottomConsole, /toggleTabNonce/);
  assert.match(bottomConsole, /expandedHeight/);

  const panes = readSrc("components/BottomConsolePanes.tsx");
  const selIdx = panes.indexOf("if (selectedNodeUid && !isChamberBusNode(selectedNodeUid))");
  const runIdx = panes.indexOf('const running = run?.nodes.find((node) => node.status === "running")');
  assert.ok(selIdx > 0 && runIdx > selIdx, "BottomConsolePanes must prioritize valid selectedNodeUid over first running node");

  const stream = readSrc("components/LiveStreamPanel.tsx");
  assert.match(stream, /const REMARK_PLUGINS = \[remarkGfm\];/);
  assert.match(stream, /AUTO_SCROLL_BOTTOM_THRESHOLD_PX = 24/);
  assert.match(stream, /onScroll=\{handleOutputScroll\}/);
  assert.match(stream, /data-testid="stream-copy-btn"/);
  assert.match(stream, /useDeferredValue\(/);
  assert.match(stream, /<ShimmerText/);
});

test("5. High-ROI React, Canvas & Bundle performance optimizations", () => {
  const mainContent = readSrc("shell/WorkbenchMainContent.tsx");
  assert.match(mainContent, /handleFlowOpenModelSettings = useStableCallback/);
  assert.match(mainContent, /handleFlowOpenFactoryTab = useStableCallback/);
  assert.match(mainContent, /handleFlowResumeRun = useStableCallback/);
  assert.match(mainContent, /handleFlowOpenMissionRoom = useStableCallback/);

  const minimap = readSrc("units/canvas/view/CanvasMinimapAndStats.tsx");
  assert.match(minimap, /export const CanvasMinimapAndStats = memo\(/);
  assert.match(minimap, /const CanvasOverlayContributionsBridge = memo\(/);
  assert.match(minimap, /<CanvasOverlayContributionsBridge/);
  const bridgeIdx = minimap.indexOf("const CanvasOverlayContributionsBridge");
  const mainCompIdx = minimap.indexOf("export const CanvasMinimapAndStats");
  const useViewportIdx = minimap.indexOf("useViewport()");
  assert.ok(useViewportIdx > bridgeIdx && useViewportIdx < mainCompIdx, "useViewport() must live ONLY inside CanvasOverlayContributionsBridge");

  const cssTs = readSrc("units/canvas/view/canvas-style-css.ts");
  assert.match(cssTs, /\.react-flow__node\.dragging\s*\{[^}]*transition:\s*none\s*!important;/);
  const nodeFlowKf = cssTs.match(/@keyframes calcite-node-flow\s*\{[\s\S]*?\n\}/)?.[0] ?? "";
  const portMagnetKf = cssTs.match(/@keyframes calcite-port-magnet\s*\{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.ok(nodeFlowKf.length > 0 && portMagnetKf.length > 0);
  assert.doesNotMatch(nodeFlowKf, /box-shadow/, "calcite-node-flow keyframes must not animate box-shadow");
  assert.doesNotMatch(portMagnetKf, /box-shadow/, "calcite-port-magnet keyframes must not animate box-shadow");

  const settings = readSrc("features/graphs/SettingsWorkspacePages.tsx");
  for (const mod of [
    "ToolsMcpMenu",
    "BuiltinComponentsWorkspace",
    "NetworkProxyPanel",
    "EnvironmentCapabilitiesWorkspace",
    "AppearanceSettingsWorkspace",
    "HabitsShortcutsWorkspace",
    "PluginManagerPanel",
  ]) {
    assert.match(settings, new RegExp(`const ${mod} = lazy\\(`), `${mod} must be React.lazy() code-split`);
  }

  const uiKit = readSrc("ui-kit/index.ts");
  assert.doesNotMatch(uiKit, /export\s*\{[^}]*\bMarkdownField\b/, "ui-kit/index.ts must not eagerly re-export MarkdownField at runtime");
  assert.doesNotMatch(uiKit, /export\s*\{[^}]*\bMarkdownView\b/, "ui-kit/index.ts must not eagerly re-export MarkdownView at runtime");
  assert.match(uiKit, /export type\s*\{[\s\S]*?MarkdownFieldProps/);
});
