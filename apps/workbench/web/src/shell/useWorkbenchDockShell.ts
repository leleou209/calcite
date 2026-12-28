/**
 * Top-Level Workbench Tab Free-Docking & Persistent Push Sidebar Shell Hook (`useWorkbenchDockShell` — Track E2).
 *
 * Orchestrates:
 * - Pure top-level workbench tab splitting (`TopLevelDockState`) with ZERO double tab bars in single-pane mode;
 * - Multi-open file / diff / media topbar tabs + live Git changed badge & diff staging/discarding;
 * - Bidirectional Code <-> AI Assistant & Canvas node insertion bridges;
 * - Context Bus LSP diagnostics count sync into Bottom Problems;
 * - Capture-phase IME-safe global IDE hotkeys (`Ctrl+P`, `Ctrl+Shift+P`, `Ctrl+B`, `Ctrl+Shift+F`, `Ctrl+Shift+G`, `Ctrl+``, `Ctrl+\`).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DaemonTransport } from "../api/transport.ts";
import {
  createWorkspaceIdeClient,
  type WorkspaceConfigResponse,
  type WorkspaceIdeClient,
} from "../api/workspace-ide-client.ts";
import type { ConsoleTab, IdeConsoleTab } from "../components/BottomConsole.tsx";
import type { LeftSidebarBookmark } from "../components/LeftWorkspaceSidebar.tsx";
import type { DockProblemItem } from "../features/workbench-dock/BottomDockIdePanels.tsx";
import type { CodeInsertFilePayload, CodeSelectionPayload } from "../features/workbench-dock/CodeDocumentSurface.tsx";
import { editorBufferStore } from "../features/workbench-dock/editor-buffer-store.ts";
import type { EditorDocumentEntry } from "../features/workbench-dock/editor-doc-strip-state.ts";
import { formatSaveAllSummary, saveAllDirtyEditorDocs } from "../features/workbench-dock/round5-ux-helpers.ts";
import type { QuickOpenAppEntry, UnifiedCommandItem } from "../features/workbench-dock/UnifiedQuickOpenModal.tsx";
import {
  createSinglePaneDockState,
  cycleTopLevelDockFocus,
  focusTopLevelDockPane,
  focusTopLevelDockPaneByIndex,
  isTabInTopLevelDock,
  mergeTopLevelDockToSingle,
  removeTopLevelDockPane,
  splitTopLevelTab,
  swapTopLevelDockPanes,
  syncTopLevelDockWithOpenTabs,
  toggleTopLevelSplitDirection,
  type TopLevelDockState,
  type TopLevelSplitDirection,
} from "../features/workbench-dock/top-level-dock-state.ts";
import {
  CALCITE_TOP_DOCK_ACTION_EVENT,
  TOP_LEVEL_SPLIT_PRESETS,
  clearPersistedDockLayout,
  isEditableEventTarget,
  normalizeWorkspaceRelPath,
  pickDockPartnerTabId,
  preferredPrefabForWorkspacePath,
  workspacePathBasename,
  type CalciteDockPreset,
  type TopLevelDockActionDetail,
  type TopLevelSplitPresetId,
} from "../features/workbench-dock/dock-layout-helpers.ts";
import { pickLocale, type LocaleId } from "../lib/i18n.ts";
import { notifyMountsChanged } from "../lib/desktop-bridge.ts";
import { isChamberBusUid } from "../lib/port-wiring.ts";
import { evaluateGraphReadiness } from "../lib/quick-wire-priorities.ts";
import { matchesShortcut } from "../lib/shortcuts-registry.ts";
import type { AnyWorkbenchTabKind } from "../lib/workbench-tabs.ts";
import { interaction, layoutStore } from "../store/index.ts";
import type { ServerTruthState } from "../store/server-truth.ts";
import type { Topology } from "../types.ts";
import type { ActiveContextDiagnostic } from "../../../../../packages/contract/src/workbench-kernel.ts";
import { workbenchContextBus } from "./workbench-context-bus.ts";
import { workbenchKernel } from "./workbench-kernel.ts";

export interface DraggingTabInfo {
  readonly id: string;
  readonly title?: string;
}

export interface UseWorkbenchDockShellOptions {
  locale: LocaleId; booting: boolean; workspaceKey: string; server: ServerTruthState;
  activeTopology: Topology | null; transport: DaemonTransport; authToken: string;
  openTabIds: readonly string[]; activeTabId: string | null;
  initialTopLevelDock?: TopLevelDockState; sessionRevision?: number;
  onTopLevelDockChange?: (next: TopLevelDockState | undefined) => void;
  onRefreshLight: () => Promise<void>;
  onTopologyApplied: (graph: Topology, meta?: { hash?: string; draft?: boolean }) => void;
  onActivateTab: (tabId: string) => void;
  onOpenFileEditorTab: (input: { mountAlias?: string; relPath: string; name?: string; line?: number; readonly?: boolean }) => string;
  onOpenDiffEditorTab: (input: { path: string; staged?: boolean; title?: string }) => string;
  onOpenCustomAppTab: (app: { id: string; name: string; entryUiPath?: string }) => string;
  onOpenAssistant: (prefill?: string) => void;
  onSelectLeftBookmark: (bookmark: LeftSidebarBookmark) => void;
  onToggleLeftSidebar: (next?: boolean) => void;
  onOpenConsoleTab: (tab: ConsoleTab) => void;
  onToggleConsoleTab?: (tab: ConsoleTab) => void;
  onCollapseConsole?: () => void;
  onOpenKindTab?: (kind: Exclude<AnyWorkbenchTabKind, "canvas" | "versions">, subtabArg?: string) => void;
  onOpenGraphTab?: (graphId: string) => void;
  onOpenSettingsTab: (subtab?: string) => void;
  editorDocs?: readonly EditorDocumentEntry[];
  onSetEditorDocDirty?: (docId: string, dirty: boolean) => void;
  onToggleEditorDocSplit?: (docId?: string) => void;
}

function isInTerminalElement(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && Boolean(target.closest(".xterm"));
}

function isSidebarShortcutBlockedTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.closest(".xterm")) return true;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable && !target.closest(".cm-editor");
}

export function useWorkbenchDockShell(opts: UseWorkbenchDockShellOptions) {
  const { locale, booting, workspaceKey, server, activeTopology, authToken, openTabIds, activeTabId } = opts;
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);

  const optsRef = useRef(opts);
  optsRef.current = opts;

  const client: WorkspaceIdeClient = useMemo(
    () => createWorkspaceIdeClient({ baseUrl: server.connection.baseUrl, token: authToken }),
    [authToken, server.connection.baseUrl],
  );

  const [topLevelDock, setTopLevelDock] = useState<TopLevelDockState>(
    () => opts.initialTopLevelDock ?? createSinglePaneDockState(activeTabId),
  );
  const topLevelDockRef = useRef<TopLevelDockState>(topLevelDock);
  topLevelDockRef.current = topLevelDock;
  const skipDockPersistRef = useRef(true);
  const lastSessionRevRef = useRef(opts.sessionRevision ?? 0);
  const [draggingTab, setDraggingTab] = useState<DraggingTabInfo | null>(null);
  const [quickOpenOpen, setQuickOpenOpen] = useState(false);
  const [quickOpenMode, setQuickOpenMode] = useState<"files" | "commands">("files");
  const [gitChangedCount, setGitChangedCount] = useState(0);
  const [gitRefreshNonce, setGitRefreshNonce] = useState(0);
  const [searchFocusNonce, setSearchFocusNonce] = useState(0);
  const [recentFilePaths, setRecentFilePaths] = useState<string[]>([]);
  const [workspaceConfig, setWorkspaceConfig] = useState<WorkspaceConfigResponse | null>(null);
  const [discoveredApps, setDiscoveredApps] = useState<QuickOpenAppEntry[]>([]);
  const [liveLspDiagnostics, setLiveLspDiagnostics] = useState<readonly ActiveContextDiagnostic[]>(
    () => workbenchContextBus.get()?.diagnostics ?? [],
  );

  useEffect(() => workbenchContextBus.subscribe((snap) => setLiveLspDiagnostics(snap?.diagnostics ?? [])), []);
  useEffect(() => { setDraggingTab(null); }, [workspaceKey]);

  useEffect(() => {
    const rev = opts.sessionRevision ?? 0;
    if (rev === lastSessionRevRef.current) return;
    lastSessionRevRef.current = rev;
    skipDockPersistRef.current = true;
    setTopLevelDock(opts.initialTopLevelDock ?? createSinglePaneDockState(optsRef.current.activeTabId));
  }, [opts.sessionRevision, opts.initialTopLevelDock]);

  useEffect(() => {
    if (skipDockPersistRef.current) { skipDockPersistRef.current = false; return; }
    optsRef.current.onTopLevelDockChange?.(topLevelDock.active && topLevelDock.panes.length >= 2 ? topLevelDock : undefined);
  }, [topLevelDock]);

  const openTabIdsKey = openTabIds.join("\u0001");
  useEffect(() => { setTopLevelDock((prev) => syncTopLevelDockWithOpenTabs(prev, openTabIds)); }, [openTabIdsKey]);

  useEffect(() => {
    if (!activeTabId) return;
    setTopLevelDock((prev) => {
      if (!prev.active) return prev.focusedTabId === activeTabId ? prev : { ...prev, focusedTabId: activeTabId };
      return isTabInTopLevelDock(prev, activeTabId) ? focusTopLevelDockPane(prev, activeTabId) : prev;
    });
  }, [activeTabId]);

  const splitActive = topLevelDock.active && topLevelDock.panes.length >= 2 && (!activeTabId || isTabInTopLevelDock(topLevelDock, activeTabId));

  const dockedTabIds = useMemo<readonly string[]>(
    () => (splitActive ? topLevelDock.panes.map((p) => p.tabId) : []),
    [splitActive, topLevelDock.panes],
  );

  const splitTab = useCallback(
    (incomingTabId: string, direction: TopLevelSplitDirection = "right") => {
      const cleanIncoming = incomingTabId.trim();
      if (!cleanIncoming) return;
      const curOpen = optsRef.current.openTabIds;
      const curActive = optsRef.current.activeTabId;
      if (!curOpen.includes(cleanIncoming)) return;

      setTopLevelDock((prev) => {
        const currentlyInSplit =
          prev.active &&
          prev.panes.length >= 2 &&
          Boolean(curActive && isTabInTopLevelDock(prev, curActive));

        if (currentlyInSplit) {
          let anchor: string | null = prev.focusedTabId ?? curActive ?? prev.panes[0]?.tabId ?? null;
          if (!anchor || anchor === cleanIncoming) {
            anchor = prev.panes.find((p) => p.tabId !== cleanIncoming)?.tabId ?? pickDockPartnerTabId(curOpen, cleanIncoming);
          }
          if (!anchor || anchor === cleanIncoming) return prev;
          return splitTopLevelTab(prev, anchor, cleanIncoming, direction);
        }

        let primary: string | null = curActive && curOpen.includes(curActive) ? curActive : null;
        if (!primary || primary === cleanIncoming) {
          primary = pickDockPartnerTabId(curOpen, cleanIncoming);
        }
        if (!primary || primary === cleanIncoming) return prev;
        return splitTopLevelTab(createSinglePaneDockState(primary), primary, cleanIncoming, direction);
      });

      optsRef.current.onActivateTab(cleanIncoming);
    },
    [],
  );

  const focusDockPane = useCallback((tabId: string) => {
    setTopLevelDock((prev) => focusTopLevelDockPane(prev, tabId));
    if (optsRef.current.activeTabId !== tabId) {
      optsRef.current.onActivateTab(tabId);
    }
  }, []);

  const removeDockPane = useCallback((tabId: string) => {
    const next = removeTopLevelDockPane(topLevelDockRef.current, tabId);
    topLevelDockRef.current = next;
    setTopLevelDock(next);
    if (next.focusedTabId && optsRef.current.activeTabId === tabId) {
      optsRef.current.onActivateTab(next.focusedTabId);
    }
  }, []);

  const mergeDockToSingle = useCallback(() => {
    const keep = optsRef.current.activeTabId;
    setTopLevelDock((prev) => mergeTopLevelDockToSingle(prev, keep ?? prev.focusedTabId ?? prev.panes[0]?.tabId ?? null));
  }, []);

  const swapDockPanes = useCallback(() => setTopLevelDock((prev) => swapTopLevelDockPanes(prev)), []);
  const flipDockSplitDirection = useCallback(() => setTopLevelDock((prev) => toggleTopLevelSplitDirection(prev)), []);
  const cycleDockFocus = useCallback((delta: 1 | -1 = 1) => {
    const next = cycleTopLevelDockFocus(topLevelDockRef.current, delta);
    if (next === topLevelDockRef.current) return;
    topLevelDockRef.current = next;
    setTopLevelDock(next);
    if (next.focusedTabId && optsRef.current.activeTabId !== next.focusedTabId) optsRef.current.onActivateTab(next.focusedTabId);
  }, []);
  const focusDockPaneByIndex = useCallback((idx: number) => {
    const next = focusTopLevelDockPaneByIndex(topLevelDockRef.current, idx);
    if (next === topLevelDockRef.current) return;
    topLevelDockRef.current = next;
    setTopLevelDock(next);
    if (next.focusedTabId && optsRef.current.activeTabId !== next.focusedTabId) optsRef.current.onActivateTab(next.focusedTabId);
  }, []);

  const applyTopLevelSplitPreset = useCallback((presetId: TopLevelSplitPresetId) => {
    const cur = optsRef.current;
    const preset = TOP_LEVEL_SPLIT_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    const canvasTabId = cur.openTabIds.find((id) => id.startsWith("canvas:")) ?? (cur.server.activeGraphId ? `canvas:${cur.server.activeGraphId}` : null);
    const primaryId = preset.primaryKind === "canvas" ? canvasTabId : preset.primaryKind;
    if (preset.primaryKind !== "canvas") cur.onOpenKindTab?.(preset.primaryKind);
    cur.onOpenKindTab?.(preset.secondaryKind);
    if (!primaryId || primaryId === preset.secondaryKind) return;
    const next = splitTopLevelTab(createSinglePaneDockState(primaryId), primaryId, preset.secondaryKind, preset.direction);
    topLevelDockRef.current = next;
    setTopLevelDock(next);
  }, []);

  useEffect(() => {
    const onDockAction = (ev: Event): void => {
      const detail = (ev as CustomEvent<TopLevelDockActionDetail>).detail;
      if (!detail) return;
      if (detail.action === "swap") swapDockPanes();
      else if (detail.action === "flip") flipDockSplitDirection();
      else if (detail.action === "cycle") cycleDockFocus(detail.delta ?? 1);
      else if (detail.action === "preset") applyTopLevelSplitPreset(detail.presetId);
    };
    window.addEventListener(CALCITE_TOP_DOCK_ACTION_EVENT, onDockAction);
    return () => window.removeEventListener(CALCITE_TOP_DOCK_ACTION_EVENT, onDockAction);
  }, [applyTopLevelSplitPreset, cycleDockFocus, flipDockSplitDirection, swapDockPanes]);

  const applyDockPreset = useCallback(
    (preset: CalciteDockPreset) => {
      const cur = optsRef.current;
      const canvasTabId =
        cur.openTabIds.find((id) => id.startsWith("canvas:")) ??
        (cur.server.activeGraphId ? `canvas:${cur.server.activeGraphId}` : null);
      if (preset === "reset") {
        clearPersistedDockLayout(cur.workspaceKey);
        mergeDockToSingle();
        if (canvasTabId && cur.openTabIds.includes(canvasTabId)) cur.onActivateTab(canvasTabId);
        return;
      }
      if (preset === "canvas-only") {
        mergeDockToSingle();
        cur.onToggleLeftSidebar(false);
        cur.onCollapseConsole?.();
        if (canvasTabId && cur.openTabIds.includes(canvasTabId)) cur.onActivateTab(canvasTabId);
        return;
      }
      if (cur.onOpenKindTab) cur.onOpenKindTab("editor");
      else if (cur.openTabIds.includes("editor")) cur.onActivateTab("editor");
      if (canvasTabId) {
        const next = splitTopLevelTab(createSinglePaneDockState(canvasTabId), canvasTabId, "editor", "right");
        topLevelDockRef.current = next;
        setTopLevelDock(next);
      }
      if (preset === "tri-pane-studio") {
        cur.onOpenConsoleTab("terminal");
      }
    },
    [mergeDockToSingle],
  );

  const handleTabDragChange = useCallback((tabId: string | null, title?: string) => {
    if (!tabId) {
      setDraggingTab(null);
      return;
    }
    setDraggingTab({ id: tabId, ...(title ? { title } : {}) });
  }, []);

  const handleDropTabOnZone = useCallback(
    (tabId: string, direction: TopLevelSplitDirection) => {
      setDraggingTab(null);
      splitTab(tabId, direction);
    },
    [splitTab],
  );

  const recordRecentFile = useCallback((relPath: string) => {
    const clean = normalizeWorkspaceRelPath(relPath);
    if (!clean) return;
    setRecentFilePaths((prev) => [clean, ...prev.filter((p) => p !== clean)].slice(0, 20));
  }, []);

  const refreshGitCount = useCallback(async () => {
    if (booting || !server.connection.connected || !server.connection.baseUrl) return;
    try {
      const st = await client.gitStatus();
      setGitChangedCount(st.ok && st.isGitRepo ? st.staged.length + st.unstaged.length + st.untracked.length : 0);
    } catch (err) {
      console.debug("[WorkbenchDockShell] Git status refresh skipped:", err);
      setGitChangedCount(0);
    }
  }, [booting, client, server.connection.baseUrl, server.connection.connected]);

  const refreshDiscoveredApps = useCallback(async () => {
    if (booting || !server.connection.connected || !server.connection.baseUrl) return;
    try {
      const res = await client.listApps();
      const rawList = Array.isArray(res.apps) ? res.apps : Array.isArray(res.plugins) ? res.plugins : [];
      const parsed: QuickOpenAppEntry[] = [];
      for (const item of rawList) {
        const appId = item.manifest?.id?.trim();
        if (!appId || appId.startsWith("builtin:")) continue;
        if (item.trusted !== false) {
          try {
            const c = item.manifest.category;
            const category = c === "core" || c === "editor" || c === "manager" || c === "agent" || c === "theme" ? c : "tool";
            const rawSurfaces = item.manifest.contributes?.surfaces ?? [];
            workbenchKernel.registerApp({
              id: appId, name: item.manifest.name || appId, version: item.manifest.version || "0.1.0",
              apiVersion: "2", kind: "workspace", category, detachable: true, permissions: ["ui:surface"],
              ...(item.manifest.description ? { description: item.manifest.description } : {}),
              ...(item.manifest.descriptionZh ? { descriptionZh: item.manifest.descriptionZh } : {}),
              contributes: {
                surfaces: rawSurfaces.map((s, idx) => ({
                  id: s.id || `${appId}:surface-${idx}`, appId, role: "tool",
                  labels: { zh: s.labels?.zh || item.manifest.name || appId, en: s.labels?.en || item.manifest.name || appId },
                  allowedSlots: ["main"], defaultSlot: "main", instanceMode: "singleton",
                  keepAlive: "unmount-on-blur", onWorkspaceSwitch: "close", detachable: true, icon: "box", order: 80 + idx,
                })),
              },
            });
          } catch (regErr) { console.debug("[WorkbenchDockShell] registerApp skipped:", regErr); }
        }
        parsed.push({ appId, name: item.manifest.name || appId, description: item.manifest.description, uiEntry: item.manifest.contributes?.surfaces?.[0]?.uiEntry });
      }
      setDiscoveredApps(parsed);
    } catch (err) {
      console.debug("[WorkbenchDockShell] Discovered apps fetch skipped:", err);
    }
  }, [booting, client, server.connection.baseUrl, server.connection.connected]);

  useEffect(() => {
    if (booting || !server.connection.connected || !server.connection.baseUrl) return;
    let alive = true;
    void client
      .workspaceConfig()
      .then((cfg) => {
        if (alive && cfg?.ok) setWorkspaceConfig(cfg);
      })
      .catch((err) => {
        console.debug("[WorkbenchDockShell] Workspace config unavailable:", err);
      });
    void refreshGitCount();
    void refreshDiscoveredApps();
    return () => {
      alive = false;
    };
  }, [booting, client, refreshDiscoveredApps, refreshGitCount, server.connection.baseUrl, server.connection.connected, workspaceKey]);

  const openCodeFile = useCallback(
    (rawPath: string, openOpts?: { line?: number; mountAlias?: string; title?: string; readonly?: boolean }) => {
      const relPath = normalizeWorkspaceRelPath(rawPath.replace(/^workspace:\/\/[^/]*\/?/, ""));
      if (!relPath) return;
      recordRecentFile(relPath);
      optsRef.current.onOpenFileEditorTab({
        mountAlias: openOpts?.mountAlias ?? "workspace",
        relPath,
        name: openOpts?.title ?? workspacePathBasename(relPath),
        line: openOpts?.line,
        readonly: openOpts?.readonly,
      });
    },
    [recordRecentFile],
  );

  const openDiffFile = useCallback((path: string, staged = false) => {
    const relPath = normalizeWorkspaceRelPath(path);
    if (!relPath) return;
    optsRef.current.onOpenDiffEditorTab({ path: relPath, staged });
  }, []);

  const openCustomApp = useCallback(
    (app: { id: string; name: string; entryUiPath?: string }) => {
      void refreshDiscoveredApps();
      optsRef.current.onOpenCustomAppTab(app);
    },
    [refreshDiscoveredApps],
  );

  const handleFileSaved = useCallback(
    (savedPath: string) => {
      recordRecentFile(savedPath);
      setGitRefreshNonce((n) => n + 1);
      notifyMountsChanged();
      void refreshGitCount();
    },
    [recordRecentFile, refreshGitCount],
  );

  const openCodeFileInSplit = useCallback(
    (rawPath: string, openOpts?: { line?: number; mountAlias?: string; title?: string; readonly?: boolean }) => {
      const cur = optsRef.current;
      const prevTab = cur.activeTabId;
      const relPath = normalizeWorkspaceRelPath(rawPath.replace(/^workspace:\/\/[^/]*\/?/, ""));
      if (!relPath) return;
      const docId = cur.onOpenFileEditorTab({ mountAlias: openOpts?.mountAlias ?? "workspace", relPath, name: openOpts?.title, line: openOpts?.line, readonly: openOpts?.readonly });
      recordRecentFile(relPath);
      if (prevTab && prevTab !== "editor") {
        const next = splitTopLevelTab(createSinglePaneDockState(prevTab), prevTab, "editor", "right");
        topLevelDockRef.current = next; setTopLevelDock(next);
      } else {
        const partner = cur.editorDocs?.find((d) => d.id !== docId);
        if (partner) cur.onToggleEditorDocSplit?.(partner.id);
      }
    },
    [recordRecentFile],
  );

  const openGraphInSplit = useCallback((graphId: string) => {
    const cur = optsRef.current;
    const prevTab = cur.activeTabId;
    const targetId = `canvas:${graphId}`;
    cur.onOpenGraphTab?.(graphId);
    const primary = prevTab && prevTab !== targetId ? prevTab : pickDockPartnerTabId(cur.openTabIds, targetId);
    if (primary && primary !== targetId) {
      const next = splitTopLevelTab(createSinglePaneDockState(primary), primary, targetId, "right");
      topLevelDockRef.current = next; setTopLevelDock(next);
    }
  }, []);

  const handleSaveAllDirtyFiles = useCallback(async () => {
    const cur = optsRef.current;
    const res = await saveAllDirtyEditorDocs({ docs: cur.editorDocs ?? [], client, onDocSaved: handleFileSaved, onDocDirtyChange: cur.onSetEditorDocDirty });
    const summary = formatSaveAllSummary(res, cur.locale);
    interaction.notify(summary.message, summary.tone);
  }, [client, handleFileSaved]);

  const handleStageDiff = useCallback(
    async (path: string) => {
      await client.gitStage({ paths: [path] });
      setGitRefreshNonce((n) => n + 1);
      void refreshGitCount();
      interaction.notify(L(`已暂存 ${workspacePathBasename(path)}`, `Staged ${workspacePathBasename(path)}`), "success");
    },
    [L, client, refreshGitCount],
  );

  const handleUnstageDiff = useCallback(
    async (path: string) => {
      await client.gitUnstage({ paths: [path] });
      setGitRefreshNonce((n) => n + 1);
      void refreshGitCount();
      interaction.notify(L(`已取消暂存 ${workspacePathBasename(path)}`, `Unstaged ${workspacePathBasename(path)}`), "info");
    },
    [L, client, refreshGitCount],
  );

  const handleDiscardDiff = useCallback(
    async (path: string) => {
      await client.gitDiscard({ path });
      editorBufferStore.notifyFilesChanged([path]);
      setGitRefreshNonce((n) => n + 1);
      void refreshGitCount();
      interaction.notify(L(`已还原 ${workspacePathBasename(path)}`, `Discarded changes in ${workspacePathBasename(path)}`), "info");
    },
    [L, client, refreshGitCount],
  );

  const handleSendSelectionToAssistant = useCallback(
    (payload: CodeSelectionPayload) => {
      const ctx = workbenchContextBus.get();
      const diags = (ctx?.diagnostics ?? []).slice(0, 6);
      const diagSummary = diags.length > 0
        ? `\n${L("当前 LSP 诊断：", "Active LSP diagnostics:")}\n${diags.map((d) => `- [${d.severity}] L${d.line ?? 1}: ${d.message}`).join("\n")}\n`
        : "";
      const range = payload.startLine === payload.endLine ? `L${payload.startLine}` : `L${payload.startLine}-L${payload.endLine}`;
      const snippet = payload.text.trim().slice(0, 3000);
      const prefill = snippet
        ? L(
            `请结合工作区文件 \`${payload.filePath}\` (${range}) 协助分析或修改以下代码：\n\`\`\`\n${snippet}\n\`\`\`${diagSummary}`,
            `Please review or update \`${payload.filePath}\` (${range}):\n\`\`\`\n${snippet}\n\`\`\`${diagSummary}`,
          )
        : L(
            `请结合工作区文件 \`${payload.filePath}\` (${range}) 提供建议或联动当前产线：${diagSummary}`,
            `Please assist with \`${payload.filePath}\` (${range}) and connect with the active pipeline:${diagSummary}`,
          );
      optsRef.current.onOpenAssistant(prefill);
    },
    [L],
  );

  const handleInsertFileToCanvas = useCallback(
    async (payload: CodeInsertFilePayload) => {
      const cur = optsRef.current;
      const topo = cur.activeTopology ?? cur.server.topology;
      if (!topo) {
        interaction.notify(L("请先打开或新建一条产线后再插入画布节点", "Open or create a pipeline before inserting a node"), "warn");
        return;
      }
      const relPath = normalizeWorkspaceRelPath(payload.path);
      const label = workspacePathBasename(relPath);
      const prefabId = preferredPrefabForWorkspacePath(relPath);
      const uid = `n_ide_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const existingCoords = Object.values(layoutStore.getSnapshot().nodes);
      const minX = existingCoords.length > 0 ? Math.min(...existingCoords.map((item) => item.x)) : 80;
      const maxX = existingCoords.length > 0 ? Math.max(...existingCoords.map((item) => item.x + (item.w ?? 300))) : 80;
      const maxBottom = existingCoords.length > 0 ? Math.max(...existingCoords.map((item) => item.y + (item.h ?? 220))) : 160;
      const placeBelow = existingCoords.length >= 2;
      const nextX = placeBelow ? Math.round(minX) : Math.round(maxX + 80);
      const nextY = placeBelow ? Math.round(maxBottom + 64) : 180;
      layoutStore.setNodePosition(uid, nextX, nextY, { persist: true });

      const fileRefUri = `mount://workspace/${relPath}`;
      const overrides: Record<string, unknown> =
        prefabId === "builtin:script-py"
          ? { label, references: [fileRefUri], script: { runtime: "python", code: payload.contentExcerpt || `# Source: ${relPath}\n` }, description: `Linked from ${relPath}` }
          : prefabId === "builtin:script-js"
            ? { label, references: [fileRefUri], script: { runtime: "js", code: payload.contentExcerpt || `// Source: ${relPath}\n` }, description: `Linked from ${relPath}` }
            : { label, references: [fileRefUri], source: { active: true, mode: "text", defaultContent: payload.contentExcerpt || `File: ${relPath}` }, description: `Linked from ${relPath}` };

      try {
        const res = await cur.transport.rpc<{ graph?: Topology; hash?: string }>("graph.apply", {
          graphId: topo.id,
          baseVersion: topo.version,
          idempotencyKey: `ide-insert-${uid}`,
          commitMode: "draft",
          message: `Insert workspace file node ${relPath}`,
          ops: [{ op: "instantiate_prefab", prefabId, uid, overrides }],
        });
        if (res?.graph) cur.onTopologyApplied(res.graph, { hash: res.hash, draft: true });
        else await cur.onRefreshLight();
        interaction.selectNode(uid);
        interaction.notify(L(`已将「${label}」插入画布节点`, `Inserted "${label}" onto canvas`), "success");
      } catch (err) {
        layoutStore.removeNode(uid, { persist: true });
        const msg = err instanceof Error ? err.message : String(err);
        interaction.notify(L(`插入画布节点失败：${msg}`, `Failed to insert canvas node: ${msg}`), "error");
      }
    },
    [L],
  );

  const ideProblems = useMemo<DockProblemItem[]>(() => {
    const out: DockProblemItem[] = [];
    if (activeTopology) {
      const readinessIssues = evaluateGraphReadiness({
        topology: activeTopology,
        prefabsById: server.prefabs,
        models: server.models,
        ...(server.modelDefaults ? { modelDefaults: server.modelDefaults } : {}),
        locale,
      });
      for (const issue of readinessIssues) {
        out.push({
          id: `readiness:${issue.id}`,
          severity: issue.severity === "error" ? "error" : "warning",
          source: "readiness",
          code: issue.actionKind,
          message: `${issue.title} — ${issue.detail}`,
          ...(issue.targetNodeUid ? { nodeUid: issue.targetNodeUid } : {}),
        });
      }
    }
    for (const rn of server.activeRunView?.nodes ?? []) {
      if (rn.status === "failed" && rn.error) {
        out.push({
          id: `runtime:${rn.nodeUid}`,
          severity: "error",
          source: "runtime",
          message: rn.error,
          nodeUid: rn.nodeUid,
          nodeLabel: String(activeTopology?.nodes[rn.nodeUid]?.overrides.label || rn.nodeUid),
        });
      }
    }
    return out;
  }, [activeTopology, locale, server.activeRunView?.nodes, server.modelDefaults, server.models, server.prefabs]);

  const totalProblemsCount = ideProblems.length + liveLspDiagnostics.length;

  const openSearchSidebar = useCallback(() => {
    optsRef.current.onSelectLeftBookmark("search");
    optsRef.current.onToggleLeftSidebar(true);
    setSearchFocusNonce((n) => n + 1);
  }, []);

  const openResourcesSidebar = useCallback(() => {
    optsRef.current.onSelectLeftBookmark("resources");
    optsRef.current.onToggleLeftSidebar(true);
  }, []);

  const ideCommands = useMemo<UnifiedCommandItem[]>(
    () => [
      { id: "ide.saveAll", label: "保存全部未保存文件", labelEn: "Save All Unsaved Files", category: "Editor", icon: "save", run: () => handleSaveAllDirtyFiles() },
      { id: "ide.search", label: "全局搜索与替换", labelEn: "Global Search & Replace", category: "IDE", shortcut: "Ctrl+Shift+F", icon: "search", run: () => openSearchSidebar() },
      {
        id: "ide.git", label: "Git 源代码管理", labelEn: "Git Source Control", category: "IDE", shortcut: "Ctrl+Shift+G", icon: "git-branch",
        run: () => { optsRef.current.onSelectLeftBookmark("scm"); optsRef.current.onToggleLeftSidebar(true); setGitRefreshNonce((n) => n + 1); },
      },
      { id: "dock.split.right", label: "向右分屏当前页签", labelEn: "Split Active Tab Right", category: "Layout", shortcut: "Ctrl+\\", icon: "panel-right", run: () => { const cur = optsRef.current.activeTabId; if (cur) splitTab(cur, "right"); } },
      { id: "dock.swap", label: "交换分屏窗格位置", labelEn: "Swap Split Panes", category: "Layout", icon: "repeat", run: () => swapDockPanes() },
      { id: "dock.flip", label: "切换左右/上下分屏 (H↔V)", labelEn: "Flip Split Direction (H↔V)", category: "Layout", icon: "split", run: () => flipDockSplitDirection() },
      { id: "dock.unsplit", label: "退出分屏（合并为单栏视图）", labelEn: "Merge Split Panes to Single View", category: "Layout", icon: "merge", run: () => mergeDockToSingle() },
      { id: "ide.terminal", label: "开关底部集成终端", labelEn: "Toggle Bottom Integrated Terminal", category: "Tools", shortcut: "Ctrl+`", icon: "terminal", run: () => { const cur = optsRef.current; if (cur.onToggleConsoleTab) cur.onToggleConsoleTab("terminal" as IdeConsoleTab); else cur.onOpenConsoleTab("terminal" as IdeConsoleTab); } },
      { id: "ide.problems", label: "打开底部问题诊断（画布 + LSP）", labelEn: "Open Bottom Problems (Graph + LSP)", category: "Tools", icon: "info", run: () => optsRef.current.onOpenConsoleTab("problems" as IdeConsoleTab) },
      { id: "ide.apps", label: "打开方解石应用中心（App Studio）", labelEn: "Open Calcite App Center (App Studio)", category: "Apps", icon: "box", run: () => optsRef.current.onOpenSettingsTab("plugins") },
    ],
    [flipDockSplitDirection, handleSaveAllDirtyFiles, mergeDockToSingle, openSearchSidebar, splitTab, swapDockPanes],
  );

  // Capture-phase IME-safe global IDE hotkeys (`Ctrl+P`, `Ctrl+Shift+P`, `Ctrl+B`, `Ctrl+Shift+F`, `Ctrl+Shift+G`, `Ctrl+``, `Ctrl+\`).
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent): void => {
      if (ev.isComposing || ev.keyCode === 229) return;
      const inTerminal = isInTerminalElement(ev.target);

      // Respect shortcuts-registry for `global.toggleSidebar` without stealing `node.toggleBypass` when canvas nodes are selected.
      if (matchesShortcut(ev, "global.toggleSidebar")) {
        if (isSidebarShortcutBlockedTarget(ev.target)) return;
        const interSnap = interaction.getSnapshot();
        const topo = optsRef.current.activeTopology ?? optsRef.current.server.topology;
        const onStudioCanvas =
          interSnap.section === "studio" &&
          !["gallery", "prefabs", "missions", "versions", "branches", "knowledge", "triggers"].includes(interSnap.subpage);
        const hasSelectedCanvasNodes =
          onStudioCanvas &&
          Boolean(topo) &&
          interSnap.selectedNodeUids.some((uid) => !isChamberBusUid(uid) && Boolean(topo?.nodes[uid]));
        if (hasSelectedCanvasNodes && matchesShortcut(ev, "node.toggleBypass")) {
          return;
        }
        ev.preventDefault();
        ev.stopImmediatePropagation();
        optsRef.current.onToggleLeftSidebar();
        return;
      }

      // Respect shortcuts-registry for `global.toggleTerminal` and toggle (open & close) the bottom console terminal outside `.xterm`/editable inputs.
      if (matchesShortcut(ev, "global.toggleTerminal")) {
        if (isEditableEventTarget(ev.target)) return;
        ev.preventDefault();
        ev.stopImmediatePropagation();
        const cur = optsRef.current;
        if (cur.onToggleConsoleTab) cur.onToggleConsoleTab("terminal");
        else cur.onOpenConsoleTab("terminal");
        return;
      }

      // Alt+1 / Alt+2 split pane focus switching (guarded against editable targets).
      if (ev.altKey && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey && splitActive && !isEditableEventTarget(ev.target)) {
        if (ev.key === "1" || ev.code === "Digit1") { ev.preventDefault(); ev.stopPropagation(); focusDockPaneByIndex(0); return; }
        if (ev.key === "2" || ev.code === "Digit2") { ev.preventDefault(); ev.stopPropagation(); focusDockPaneByIndex(1); return; }
      }

      const mod = ev.ctrlKey || ev.metaKey;
      if (!mod || ev.altKey) return;
      const keyLower = ev.key.toLowerCase();

      if (keyLower === "p") {
        if (inTerminal) return;
        ev.preventDefault();
        ev.stopPropagation();
        setQuickOpenMode(ev.shiftKey ? "commands" : "files");
        setQuickOpenOpen(true);
        return;
      }
      if (ev.shiftKey && keyLower === "f") {
        if (inTerminal) return;
        ev.preventDefault();
        ev.stopPropagation();
        openSearchSidebar();
        return;
      }
      if (ev.shiftKey && keyLower === "g") {
        if (inTerminal) return;
        ev.preventDefault();
        ev.stopPropagation();
        optsRef.current.onSelectLeftBookmark("scm");
        optsRef.current.onToggleLeftSidebar(true);
        setGitRefreshNonce((n) => n + 1);
        return;
      }
      if (!ev.shiftKey && (ev.key === "\\" || ev.code === "Backslash") && !isEditableEventTarget(ev.target)) {
        ev.preventDefault();
        ev.stopPropagation();
        if (splitActive) mergeDockToSingle();
        else if (optsRef.current.activeTabId && optsRef.current.openTabIds.length >= 2) splitTab(optsRef.current.activeTabId, "right");
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [focusDockPaneByIndex, mergeDockToSingle, openSearchSidebar, splitActive, splitTab]);

  return {
    client, topLevelDock, splitActive, dockedTabIds, draggingTab,
    splitTab, focusDockPane, removeDockPane, mergeDockToSingle, swapDockPanes, flipDockSplitDirection, cycleDockFocus, applyDockPreset, applyTopLevelSplitPreset,
    handleTabDragChange, handleDropTabOnZone,
    openCodeFile, openCodeFileInSplit, openGraphInSplit, openDiffFile, openCustomApp, openResourcesSidebar, openSearchSidebar,
    handleFileSaved, handleSaveAllDirtyFiles, handleStageDiff, handleUnstageDiff, handleDiscardDiff,
    handleSendSelectionToAssistant, handleInsertFileToCanvas,
    workspaceConfig, discoveredApps, refreshDiscoveredApps,
    quickOpenOpen, setQuickOpenOpen, quickOpenMode, recentFilePaths,
    gitChangedCount, setGitChangedCount, gitRefreshNonce, searchFocusNonce,
    ideProblems, totalProblemsCount, ideCommands,
  };
}
