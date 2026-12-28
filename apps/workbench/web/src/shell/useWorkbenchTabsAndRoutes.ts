import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import type { ProjectListResult } from "../api/transport.ts";
import { interaction, serverTruth } from "../store/index.ts";
import type { BuiltinComponentTab } from "../store/interaction-store.ts";
import type { DataKnowledgeSubtab } from "../components/DataKnowledgeHub.tsx";
import type { LeftSidebarBookmark } from "../components/LeftWorkspaceSidebar.tsx";
import type { ConsoleTab } from "../components/BottomConsole.tsx";
import type { TriggersHubInitialFocus } from "../components/TriggersHubPage.tsx";
import { editorBufferStore } from "../features/workbench-dock/editor-buffer-store.ts";
import {
  clearEditorDocSplit,
  closeAllEditorDocs,
  closeEditorDoc,
  closeOtherEditorDocs,
  closeRightEditorDocs,
  createDiffEditorDocEntry,
  createFileEditorDocEntry,
  createNodeEditorDocEntry,
  focusEditorDoc,
  openOrFocusEditorDoc,
  reorderEditorDocs,
  setEditorDocDirty,
  toggleEditorDocSplit,
  togglePinEditorDoc,
  type EditorDocStripState,
} from "../features/workbench-dock/editor-doc-strip-state.ts";
import type { TopLevelDockState } from "../features/workbench-dock/top-level-dock-state.ts";
import {
  CALCITE_DKH_SUBTAB_EVENT,
  migrateDocViewOnRename,
  normalizeDataKnowledgeSubtab,
  patchPersistedDocView,
  readPersistedDataKnowledgeSubtab,
  readPersistedWorkbenchSession,
  writePersistedDataKnowledgeSubtab,
  writePersistedWorkbenchSession,
  type PersistedDocViewState,
  type PersistedWorkbenchSession,
} from "../lib/workbench-tab-persistence.ts";
import {
  activateTab,
  closeAllTabs,
  closeOtherTabs,
  closeTab,
  closeTabsToRight,
  makeCanvasTabId,
  makeVersionsTabId,
  openOrFocusTab,
  syncCanvasTabsWithGraphs,
  type AnyWorkbenchTabKind,
  type WorkbenchTabKind,
  type WorkbenchTabState,
} from "../lib/workbench-tabs.ts";
import { getTabPageLabel, normalizeLegacyTabKind } from "./tab-page-registry.ts";
import { pickLocale, type LocaleId } from "../lib/i18n.ts";
import type { GraphSummary, Topology } from "../types.ts";

export interface UseWorkbenchTabsAndRoutesOptions {
  localeRef: MutableRefObject<LocaleId>;
  project: ProjectListResult;
  section: string;
  subpage: string;
  activeGraphId: string | null;
  workspaceGraphs: GraphSummary[];
  topology: Topology | null;
  hasDraftChanges: boolean;
  booting: boolean;
  connectionConnected: boolean;
  changeGraph: (graphId: string) => Promise<void>;
  closeRightDock: () => void;
  setEditorOpen: (open: boolean) => void;
  setBrowserOpen: (open: boolean) => void;
  setTerminalOpen: (open: boolean) => void;
  setCollabTableOpen: (open: boolean) => void;
  setInspectorOpen: (open: boolean) => void;
  setInspectorNodeUid: (uid: string | null) => void;
  onConfirmAction?: (req: { title: string; message: string; confirmLabel?: string; cancelLabel?: string; tone?: "warn" | "danger" | "primary"; onConfirm: () => void }) => void;
}

export function useWorkbenchTabsAndRoutes(opts: UseWorkbenchTabsAndRoutesOptions) {
  const { localeRef } = opts;
  const tabScopeKey = opts.project.activeProjectId || opts.project.activeWorkspaceDir || "default";
  const initialSessionRef = useRef<PersistedWorkbenchSession | null>(null);
  if (!initialSessionRef.current) {
    initialSessionRef.current = readPersistedWorkbenchSession(tabScopeKey);
  }
  const initialSession = initialSessionRef.current;

  const [leftSidebarOpen, setLeftSidebarOpen] = useState<boolean>(() => initialSession.leftSidebar?.open ?? false);
  const [leftSidebarBookmark, setLeftSidebarBookmark] = useState<LeftSidebarBookmark>(
    () => initialSession.leftSidebar?.bookmark ?? "workspace",
  );
  const userCollapsedSidebarRef = useRef(initialSession.leftSidebar?.open === false);
  const [tabState, setTabState] = useState<WorkbenchTabState>(() => initialSession.topbar);
  const [editorDocState, setEditorDocState] = useState<EditorDocStripState>(() => initialSession.editorDocs);
  const [docViews, setDocViews] = useState<Record<string, PersistedDocViewState>>(() => initialSession.docViews);
  const [persistedTopLevelDock, setPersistedTopLevelDock] = useState<TopLevelDockState | undefined>(
    () => initialSession.topLevelDock,
  );
  const [hydratedScopeKey, setHydratedScopeKey] = useState<string>(tabScopeKey);
  const [sessionRevision, setSessionRevision] = useState<number>(0);
  const prevScopeRef = useRef<string>(tabScopeKey);
  const syncSectionToTabRef = useRef<(target: WorkbenchTabState["tabs"][number] | undefined) => void>(() => undefined);
  const [consoleTab, setConsoleTab] = useState<ConsoleTab>("vars");
  const [consoleNonce, setConsoleNonce] = useState(0);
  const [consoleToggleNonce, setConsoleToggleNonce] = useState(0);
  const [consoleCollapseNonce, setConsoleCollapseNonce] = useState(0);
  const [dataKnowledgeSubtab, setDataKnowledgeSubtab] = useState<DataKnowledgeSubtab>(
    () => initialSession.dataKnowledgeSubtab ?? readPersistedDataKnowledgeSubtab() ?? "overview",
  );
  const [focusedSpecialistAppId, setFocusedSpecialistAppId] = useState<string | null>(null);
  const [triggersHubFocus, setTriggersHubFocus] = useState<TriggersHubInitialFocus | null>(null);
  const [pendingLocateTrigger, setPendingLocateTrigger] = useState<{
    graphId: string;
    nodeUid: string;
    nonce: number;
  } | null>(null);

  const toggleLeftSidebar = useCallback((next?: boolean): void => {
    setLeftSidebarOpen((prev) => {
      const resolved = typeof next === "boolean" ? next : !prev;
      userCollapsedSidebarRef.current = !resolved;
      return resolved;
    });
  }, []);

  /** Context-smart Push Sidebar opener for editor/file/diff workflows (respects explicit user collapse). */
  const ensureSidebarForEditor = useCallback((): void => {
    if (userCollapsedSidebarRef.current) return;
    setLeftSidebarBookmark((cur) => (cur === "search" || cur === "scm" || cur === "resources" ? cur : "resources"));
    setLeftSidebarOpen((prev) => (prev ? prev : true));
  }, []);

  useEffect(() => {
    if (prevScopeRef.current === tabScopeKey) return;
    prevScopeRef.current = tabScopeKey;
    const session = readPersistedWorkbenchSession(tabScopeKey);
    setTabState(session.topbar);
    setEditorDocState(session.editorDocs);
    setDocViews(session.docViews);
    setPersistedTopLevelDock(session.topLevelDock);
    if (session.leftSidebar) {
      setLeftSidebarOpen(session.leftSidebar.open);
      setLeftSidebarBookmark(session.leftSidebar.bookmark);
      userCollapsedSidebarRef.current = !session.leftSidebar.open;
    } else {
      setLeftSidebarOpen(false);
      setLeftSidebarBookmark("workspace");
      userCollapsedSidebarRef.current = false;
    }
    setDataKnowledgeSubtab(session.dataKnowledgeSubtab ?? readPersistedDataKnowledgeSubtab() ?? "overview");
    setHydratedScopeKey(tabScopeKey);
    setSessionRevision((rev) => rev + 1);

    const restoredActive = session.topbar.tabs.find((t) => t.id === session.topbar.activeTabId);
    if (restoredActive && restoredActive.kind !== "canvas" && restoredActive.kind !== "versions") {
      syncSectionToTabRef.current(restoredActive);
    } else if (interaction.getSnapshot().section !== "studio") {
      interaction.setSection("studio", "canvas");
    }
  }, [tabScopeKey]);

  useEffect(() => {
    const onDkhSubtab = (ev: Event): void => {
      const next = normalizeDataKnowledgeSubtab((ev as CustomEvent<{ subtab?: string }>).detail?.subtab);
      if (!next) return;
      setDataKnowledgeSubtab(next);
      setTabState((prev) => {
        const idx = prev.tabs.findIndex((t) => t.id === "data-knowledge");
        if (idx < 0 || prev.tabs[idx]!.params?.subtab === next) return prev;
        const nextTabs = prev.tabs.slice();
        nextTabs[idx] = { ...nextTabs[idx]!, params: { ...(nextTabs[idx]!.params ?? {}), subtab: next } };
        return { ...prev, tabs: nextTabs };
      });
    };
    window.addEventListener(CALCITE_DKH_SUBTAB_EVENT, onDkhSubtab);
    return () => window.removeEventListener(CALCITE_DKH_SUBTAB_EVENT, onDkhSubtab);
  }, []);

  useEffect(() => {
    if (hydratedScopeKey !== tabScopeKey) return;
    if (opts.booting && !opts.project.activeProjectId && !opts.project.activeWorkspaceDir) return;
    writePersistedWorkbenchSession(tabScopeKey, {
      version: 1,
      topbar: tabState,
      ...(persistedTopLevelDock ? { topLevelDock: persistedTopLevelDock } : {}),
      editorDocs: editorDocState,
      docViews,
      leftSidebar: { open: leftSidebarOpen, bookmark: leftSidebarBookmark },
      dataKnowledgeSubtab,
    });
  }, [
    hydratedScopeKey,
    tabScopeKey,
    opts.booting,
    opts.project.activeProjectId,
    opts.project.activeWorkspaceDir,
    tabState,
    persistedTopLevelDock,
    editorDocState,
    docViews,
    leftSidebarOpen,
    leftSidebarBookmark,
    dataKnowledgeSubtab,
  ]);

  useEffect(() => {
    if (hydratedScopeKey !== tabScopeKey) return;
    const canPruneEmpty = !opts.booting && opts.connectionConnected;
    setTabState((prev) => {
      let next = syncCanvasTabsWithGraphs(
        prev,
        opts.workspaceGraphs,
        opts.activeGraphId,
        opts.hasDraftChanges,
        { pruneWhenEmpty: canPruneEmpty },
      );
      const activeGraphExists =
        !opts.activeGraphId ||
        !canPruneEmpty ||
        opts.workspaceGraphs.some((item) => item.graphId === opts.activeGraphId);
      if (opts.activeGraphId && activeGraphExists && next.tabs.length === 0 && !next.explicitEmpty) {
        const g = opts.workspaceGraphs.find((item) => item.graphId === opts.activeGraphId);
        next = openOrFocusTab(next, {
          id: makeCanvasTabId(opts.activeGraphId),
          kind: "canvas",
          graphId: opts.activeGraphId,
          title: g?.name ?? opts.topology?.name ?? opts.activeGraphId,
          dirty: opts.hasDraftChanges,
        });
      }
      return next;
    });
  }, [hydratedScopeKey, tabScopeKey, opts.booting, opts.connectionConnected, opts.workspaceGraphs, opts.activeGraphId, opts.topology?.name, opts.hasDraftChanges]);

  const openConsole = useCallback((tab?: ConsoleTab): void => {
    setConsoleTab(tab ?? "vars");
    setConsoleNonce((value) => value + 1);
  }, []);

  const collapseConsole = useCallback((): void => {
    setConsoleCollapseNonce((value) => value + 1);
  }, []);

  const titleForKind = useCallback((kind: Exclude<AnyWorkbenchTabKind, "canvas" | "versions">): string => {
    const loc = localeRef.current;
    const normalized = normalizeLegacyTabKind(kind);
    if (!normalized) return String(kind);
    return getTabPageLabel(normalized.kind, loc !== "en-US");
  }, [localeRef]);

  const openSettingsTab = useCallback((tab: "models" | "tools" | "appearance"): void => {
    interaction.setSection("settings", tab === "models" ? "connection" : tab);
    window.dispatchEvent(new CustomEvent("calcite:settings-tab", { detail: { tab } }));
  }, []);

  const openGraphInTab = useCallback((graphId: string): void => {
    const g = serverTruth.getSnapshot().workspaceGraphs.find((item) => item.graphId === graphId);
    setTabState((prev) =>
      openOrFocusTab(prev, {
        id: makeCanvasTabId(graphId),
        kind: "canvas",
        graphId,
        title: g?.name ?? graphId,
      }),
    );
    interaction.setSection("studio", "canvas");
    if (graphId && graphId !== serverTruth.getSnapshot().activeGraphId) {
      void opts.changeGraph(graphId);
    }
  }, [opts.changeGraph]);

  const openKindTab = useCallback((kind: Exclude<AnyWorkbenchTabKind, "canvas" | "versions">, subtabArg?: string): void => {
    const normalized = normalizeLegacyTabKind(kind);
    const canonicalKind = (normalized?.kind ?? kind) as Exclude<WorkbenchTabKind, "canvas" | "versions">;
    const explicitSubtab = normalizeDataKnowledgeSubtab(subtabArg) ?? normalized?.subtab;
    const effectiveSubtab =
      canonicalKind === "data-knowledge"
        ? (explicitSubtab ?? readPersistedDataKnowledgeSubtab() ?? "overview")
        : undefined;
    if (effectiveSubtab) {
      setDataKnowledgeSubtab(effectiveSubtab);
      writePersistedDataKnowledgeSubtab(effectiveSubtab);
    }
    setTabState((prev) =>
      openOrFocusTab(prev, {
        id: canonicalKind,
        kind: canonicalKind,
        title: titleForKind(canonicalKind),
        ...(effectiveSubtab ? { params: { subtab: effectiveSubtab } } : {}),
      }),
    );
    if (canonicalKind === "factory") {
      interaction.setSection("studio", "prefabs");
    } else if (canonicalKind === "missions") {
      interaction.setSection("studio", "missions");
    } else if (canonicalKind === "data-knowledge") {
      opts.setEditorOpen(false);
      opts.setBrowserOpen(false);
      opts.setTerminalOpen(false);
      opts.setCollabTableOpen(false);
      interaction.setSection("studio", "knowledge");
    } else if (canonicalKind === "triggers") {
      interaction.setSection("studio", "triggers");
    } else if (canonicalKind === "settings") {
      interaction.setSection("settings", subtabArg ?? "connection");
      if (subtabArg) {
        window.dispatchEvent(new CustomEvent("calcite:settings-tab", { detail: { tab: subtabArg } }));
      }
    } else {
      opts.setEditorOpen(false);
      opts.setBrowserOpen(false);
      opts.setTerminalOpen(false);
      opts.setCollabTableOpen(false);
      if (canonicalKind === "editor") {
        ensureSidebarForEditor();
      }
      interaction.setSection("components", canonicalKind);
    }
  }, [ensureSidebarForEditor, opts.setBrowserOpen, opts.setCollabTableOpen, opts.setEditorOpen, opts.setTerminalOpen, titleForKind]);

  const openFileEditorTab = useCallback(
    (input: {
      mountAlias?: string;
      relPath: string;
      name?: string;
      line?: number;
      readonly?: boolean;
      uri?: string;
      mimeType?: string;
      sizeBytes?: number;
    }): string => {
      const entry = createFileEditorDocEntry({
        mountAlias: input.mountAlias,
        relPath: input.relPath,
        fileName: input.name,
        line: input.line,
        lineNonce: input.line ? Date.now() : undefined,
        readonly: input.readonly,
        uri: input.uri,
        mimeType: input.mimeType,
        sizeBytes: input.sizeBytes,
      });
      opts.setEditorOpen(false);
      opts.setBrowserOpen(false);
      opts.setTerminalOpen(false);
      opts.setCollabTableOpen(false);
      setEditorDocState((prev) => openOrFocusEditorDoc(prev, entry));
      setTabState((prev) =>
        openOrFocusTab(prev, {
          id: "editor",
          kind: "editor",
          title: titleForKind("editor"),
        }),
      );
      ensureSidebarForEditor();
      interaction.setSection("components", "editor");
      return entry.id;
    },
    [ensureSidebarForEditor, opts.setBrowserOpen, opts.setCollabTableOpen, opts.setEditorOpen, opts.setTerminalOpen, titleForKind],
  );

  const openDiffEditorTab = useCallback(
    (input: { path: string; staged?: boolean; title?: string }): string => {
      const entry = createDiffEditorDocEntry({
        path: input.path,
        staged: input.staged,
        title: input.title,
      });
      opts.setEditorOpen(false);
      opts.setBrowserOpen(false);
      opts.setTerminalOpen(false);
      opts.setCollabTableOpen(false);
      setEditorDocState((prev) => openOrFocusEditorDoc(prev, entry));
      setTabState((prev) =>
        openOrFocusTab(prev, {
          id: "editor",
          kind: "editor",
          title: titleForKind("editor"),
        }),
      );
      ensureSidebarForEditor();
      interaction.setSection("components", "editor");
      return entry.id;
    },
    [ensureSidebarForEditor, opts.setBrowserOpen, opts.setCollabTableOpen, opts.setEditorOpen, opts.setTerminalOpen, titleForKind],
  );

  const openNodeEditorTab = useCallback(
    (nodeUid: string, title?: string): string => {
      const entry = createNodeEditorDocEntry({ nodeUid, title });
      opts.setEditorOpen(false);
      opts.setBrowserOpen(false);
      opts.setTerminalOpen(false);
      opts.setCollabTableOpen(false);
      setEditorDocState((prev) => openOrFocusEditorDoc(prev, entry));
      setTabState((prev) =>
        openOrFocusTab(prev, {
          id: "editor",
          kind: "editor",
          title: titleForKind("editor"),
        }),
      );
      interaction.setSection("components", "editor");
      return entry.id;
    },
    [opts.setBrowserOpen, opts.setCollabTableOpen, opts.setEditorOpen, opts.setTerminalOpen, titleForKind],
  );

  const selectEditorDoc = useCallback((docId: string): void => setEditorDocState((prev) => focusEditorDoc(prev, docId)), []);
  const closeEditorDocEntry = useCallback((docId: string): void => setEditorDocState((prev) => closeEditorDoc(prev, docId)), []);
  const closeOtherEditorDocEntries = useCallback((keepId: string): void => setEditorDocState((prev) => closeOtherEditorDocs(prev, keepId)), []);
  const closeRightEditorDocEntries = useCallback((pivotId: string): void => setEditorDocState((prev) => closeRightEditorDocs(prev, pivotId)), []);
  const closeAllEditorDocEntries = useCallback((): void => setEditorDocState(closeAllEditorDocs()), []);
  const togglePinEditorDocEntry = useCallback((docId: string): void => setEditorDocState((prev) => togglePinEditorDoc(prev, docId)), []);
  const reorderEditorDocEntries = useCallback((fromId: string, toId: string): void => setEditorDocState((prev) => reorderEditorDocs(prev, fromId, toId)), []);
  const toggleEditorDocSplitEntry = useCallback((targetDocId?: string): void => setEditorDocState((prev) => toggleEditorDocSplit(prev, targetDocId)), []);
  const clearEditorDocSplitEntry = useCallback((): void => setEditorDocState((prev) => clearEditorDocSplit(prev)), []);
  const setEditorDocDirtyEntry = useCallback((docId: string, dirty: boolean): void => setEditorDocState((prev) => setEditorDocDirty(prev, docId, dirty)), []);
  const updateDocViewEntry = useCallback((docId: string, patch: Partial<PersistedDocViewState>): void => setDocViews((prev) => patchPersistedDocView(prev, docId, patch)), []);
  const migrateDocViewEntry = useCallback((oldDocId: string, newDocId: string): void => setDocViews((prev) => migrateDocViewOnRename(prev, oldDocId, newDocId)), []);

  // Mirror any unsaved document inside `[编辑器]` onto the single topbar `editor` tab dirty indicator.
  const anyEditorDocDirty = useMemo(() => editorDocState.docs.some((d) => Boolean(d.dirty)), [editorDocState.docs]);
  useEffect(() => {
    setTabState((prev) => {
      const idx = prev.tabs.findIndex((t) => t.id === "editor");
      if (idx < 0 || Boolean(prev.tabs[idx]!.dirty) === anyEditorDocDirty) return prev;
      const nextTabs = prev.tabs.slice();
      nextTabs[idx] = { ...nextTabs[idx]!, dirty: anyEditorDocDirty };
      return { ...prev, tabs: nextTabs };
    });
  }, [anyEditorDocDirty]);

  const editorDocs = useMemo(
    () => ({
      state: editorDocState, docViews, focus: selectEditorDoc, close: closeEditorDocEntry,
      closeOthers: closeOtherEditorDocEntries, closeRight: closeRightEditorDocEntries, closeAll: closeAllEditorDocEntries,
      togglePin: togglePinEditorDocEntry, reorder: reorderEditorDocEntries,
      toggleSplit: toggleEditorDocSplitEntry, clearSplit: clearEditorDocSplitEntry,
      setDirty: setEditorDocDirtyEntry, updateDocView: updateDocViewEntry, migrateDocView: migrateDocViewEntry,
    }),
    [
      editorDocState, docViews, selectEditorDoc, closeEditorDocEntry, closeOtherEditorDocEntries, closeRightEditorDocEntries,
      closeAllEditorDocEntries, togglePinEditorDocEntry, reorderEditorDocEntries, toggleEditorDocSplitEntry, clearEditorDocSplitEntry,
      setEditorDocDirtyEntry, updateDocViewEntry, migrateDocViewEntry,
    ],
  );

  const locateCanvasTrigger = useCallback((gid: string, nodeUid: string): void => {
    opts.closeRightDock();
    openGraphInTab(gid);
    const snap = serverTruth.getSnapshot();
    if (snap.activeGraphId === gid && snap.topology?.id === gid && snap.topology.nodes[nodeUid]) {
      interaction.selectNode(nodeUid);
      opts.setInspectorNodeUid(nodeUid);
      opts.setInspectorOpen(true);
      setPendingLocateTrigger(null);
    } else {
      setPendingLocateTrigger({ graphId: gid, nodeUid, nonce: Date.now() });
    }
  }, [openGraphInTab, opts.closeRightDock, opts.setInspectorNodeUid, opts.setInspectorOpen]);

  useEffect(() => {
    if (!pendingLocateTrigger) return;
    if (
      opts.activeGraphId === pendingLocateTrigger.graphId &&
      opts.topology?.id === pendingLocateTrigger.graphId &&
      opts.topology.nodes[pendingLocateTrigger.nodeUid]
    ) {
      const uid = pendingLocateTrigger.nodeUid;
      setPendingLocateTrigger(null);
      interaction.selectNode(uid);
      opts.setInspectorNodeUid(uid);
      opts.setInspectorOpen(true);
    }
  }, [pendingLocateTrigger, opts.activeGraphId, opts.topology, opts.setInspectorNodeUid, opts.setInspectorOpen]);

  const openTriggersTab = useCallback((tOpts?: { selectedId?: string; createForUnit?: { unitType: "graph" | "assistant"; unitId: string } }): void => {
    if (tOpts?.selectedId || tOpts?.createForUnit) {
      setTriggersHubFocus({
        ...(tOpts.selectedId ? { selectedId: tOpts.selectedId } : {}),
        ...(tOpts.createForUnit ? { createForUnit: tOpts.createForUnit } : {}),
        nonce: Date.now(),
      });
    }
    openKindTab("triggers");
  }, [openKindTab]);

  const openAppSpecialistsTab = useCallback((appId?: string): void => {
    if (appId) setFocusedSpecialistAppId(appId);
    openKindTab("app-specialists");
  }, [openKindTab]);

  const openCustomAppTab = useCallback((app: { id: string; name: string; entryUiPath?: string }): string => {
    const cleanId = app.id.trim();
    const tabId = `app:${cleanId}`;
    const title = app.name.trim() || cleanId;
    setTabState((prev) =>
      openOrFocusTab(prev, {
        id: tabId,
        kind: "app-specialists",
        title,
        params: {
          customAppId: cleanId,
          customAppTitle: title,
          ...(app.entryUiPath ? { customAppUiEntry: app.entryUiPath } : {}),
        },
      }),
    );
    interaction.setSection("components", "app-specialists");
    return tabId;
  }, []);

  const openVersionsTab = useCallback((subpage?: "versions" | "branches" | "gallery", targetGraphId?: string): void => {
    const snap = serverTruth.getSnapshot();
    const gid = targetGraphId ?? snap.activeGraphId;
    const g = snap.workspaceGraphs.find((item) => item.graphId === gid);
    setTabState((prev) =>
      openOrFocusTab(prev, {
        id: makeVersionsTabId(gid),
        kind: "versions",
        graphId: gid ?? undefined,
        title: g?.name
          ? pickLocale(localeRef.current, `${g.name} · 版本与分支`, `${g.name} · Versions`)
          : pickLocale(localeRef.current, "版本与分支", "Versions & Branches"),
      }),
    );
    if (targetGraphId && targetGraphId !== snap.activeGraphId) {
      void opts.changeGraph(targetGraphId);
    }
    interaction.setSection("studio", subpage ?? "versions");
  }, [localeRef, opts.changeGraph]);

  const syncSectionToTab = useCallback((target: WorkbenchTabState["tabs"][number] | undefined): void => {
    if (!target) {
      interaction.setSection("studio", "canvas");
      return;
    }
    if (target.kind === "canvas") {
      interaction.setSection("studio", "canvas");
      if (target.graphId && target.graphId !== serverTruth.getSnapshot().activeGraphId) {
        void opts.changeGraph(target.graphId);
      }
    } else if (target.kind === "factory") {
      interaction.setSection("studio", "prefabs");
    } else if (target.kind === "missions") {
      interaction.setSection("studio", "missions");
    } else if (target.kind === "data-knowledge") {
      const sub = target.params?.subtab as DataKnowledgeSubtab | undefined;
      if (sub) setDataKnowledgeSubtab(sub);
      interaction.setSection("studio", "knowledge");
    } else if (target.kind === "triggers") {
      interaction.setSection("studio", "triggers");
    } else if (target.kind === "versions") {
      interaction.setSection("studio", "versions");
      if (target.graphId && target.graphId !== serverTruth.getSnapshot().activeGraphId) {
        void opts.changeGraph(target.graphId);
      }
    } else if (target.kind === "settings") {
      interaction.setSection("settings", "connection");
    } else {
      interaction.setSection("components", target.kind);
    }
  }, [opts.changeGraph]);
  syncSectionToTabRef.current = syncSectionToTab;

  const activateWorkbenchTab = useCallback((tabId: string): void => {
    const target = tabState.tabs.find((t) => t.id === tabId);
    if (!target) return;
    setTabState((prev) => activateTab(prev, tabId));
    syncSectionToTab(target);
  }, [tabState.tabs, syncSectionToTab]);

  const runWithEditorDirtyGuard = useCallback((closingIds: readonly string[], proceed: () => void): void => {
    if (!closingIds.includes("editor")) { proceed(); return; }
    const dirtyDocs = editorDocState.docs.filter((d) => d.dirty);
    if (dirtyDocs.length === 0 && !editorBufferStore.hasDirty()) {
      editorBufferStore.clearAll();
      proceed();
      return;
    }
    if (!opts.onConfirmAction) {
      editorBufferStore.clearAll();
      proceed();
      return;
    }
    const isEn = localeRef.current === "en-US";
    const names = dirtyDocs.slice(0, 3).map((d) => d.title).join(isEn ? ", " : "、");
    opts.onConfirmAction({
      title: isEn ? "Discard Unsaved Editor Changes?" : "放弃编辑器未保存更改？",
      message: isEn
        ? `Editor has unsaved changes${names ? ` (${names})` : ""}. Closing the tab will discard them.`
        : `编辑器中仍有未保存草稿${names ? `（${names}）` : ""}，关闭页签将放弃这些修改。`,
      confirmLabel: isEn ? "Discard & Close" : "放弃并关闭",
      cancelLabel: isEn ? "Cancel" : "取消",
      tone: "danger",
      onConfirm: () => {
        editorBufferStore.clearAll();
        proceed();
      },
    });
  }, [editorDocState.docs, localeRef, opts.onConfirmAction]);

  const closeWorkbenchTab = useCallback((tabId: string): void => {
    runWithEditorDirtyGuard([tabId], () => {
      const next = closeTab(tabState, tabId);
      setTabState(next);
      syncSectionToTab(next.tabs.find((t) => t.id === next.activeTabId));
    });
  }, [runWithEditorDirtyGuard, tabState, syncSectionToTab]);

  const closeOtherWorkbenchTabs = useCallback((keepTabId: string): void => {
    const closingIds = tabState.tabs.filter((t) => t.id !== keepTabId).map((t) => t.id);
    runWithEditorDirtyGuard(closingIds, () => {
      const next = closeOtherTabs(tabState, keepTabId);
      setTabState(next);
      syncSectionToTab(next.tabs.find((t) => t.id === next.activeTabId));
    });
  }, [runWithEditorDirtyGuard, tabState, syncSectionToTab]);

  const closeRightWorkbenchTabs = useCallback((pivotTabId: string): void => {
    const idx = tabState.tabs.findIndex((t) => t.id === pivotTabId);
    const closingIds = idx >= 0 ? tabState.tabs.slice(idx + 1).map((t) => t.id) : [];
    runWithEditorDirtyGuard(closingIds, () => {
      const next = closeTabsToRight(tabState, pivotTabId);
      setTabState(next);
      syncSectionToTab(next.tabs.find((t) => t.id === next.activeTabId));
    });
  }, [runWithEditorDirtyGuard, tabState, syncSectionToTab]);

  const closeAllWorkbenchTabs = useCallback((): void => {
    const closingIds = tabState.tabs.map((t) => t.id);
    runWithEditorDirtyGuard(closingIds, () => {
      setTabState(closeAllTabs());
      syncSectionToTab(undefined);
    });
  }, [runWithEditorDirtyGuard, tabState.tabs, syncSectionToTab]);

  useEffect(() => {
    if (hydratedScopeKey !== tabScopeKey) return;
    const sec = opts.section;
    const sub = opts.subpage;
    const liveSnap = interaction.getSnapshot();
    if (liveSnap.section !== sec || liveSnap.subpage !== sub) return;
    if (sec === "run" && (sub === "history" || sub === "diff" || sub === "launch" || sub === "environments")) {
      if (sub === "environments") {
        openKindTab("desktop");
        return;
      }
      openConsole(sub === "diff" ? "diff" : "history");
      interaction.setSection("studio", "canvas");
      return;
    }
    if (sec === "artifacts") {
      openConsole("artifacts");
      interaction.setSection("studio", "canvas");
      return;
    }
    if (sec === "supervise") {
      openConsole("approvals");
      interaction.setSection("studio", "canvas");
      return;
    }
    if (sec === "studio" && sub === "prefabs") {
      setTabState((prev) => openOrFocusTab(prev, { id: "factory", kind: "factory", title: titleForKind("factory") }));
    } else if (sec === "studio" && sub === "missions") {
      setTabState((prev) => openOrFocusTab(prev, { id: "missions", kind: "missions", title: titleForKind("missions") }));
    } else if (sec === "studio" && sub === "knowledge") {
      setTabState((prev) =>
        openOrFocusTab(prev, { id: "data-knowledge", kind: "data-knowledge", title: titleForKind("data-knowledge"), params: { subtab: dataKnowledgeSubtab } }),
      );
    } else if (sec === "studio" && sub === "triggers") {
      setTabState((prev) => openOrFocusTab(prev, { id: "triggers", kind: "triggers", title: titleForKind("triggers") }));
    } else if (sec === "studio" && (sub === "versions" || sub === "gallery" || sub === "branches")) {
      const gid = opts.activeGraphId;
      const g = opts.workspaceGraphs.find((item) => item.graphId === gid);
      const canOpen = !gid || opts.workspaceGraphs.length === 0 || Boolean(g);
      if (canOpen) {
        setTabState((prev) =>
          openOrFocusTab(prev, {
            id: makeVersionsTabId(gid),
            kind: "versions",
            graphId: gid ?? undefined,
            title: g?.name
              ? pickLocale(localeRef.current, `${g.name} · 版本与分支`, `${g.name} · Versions`)
              : pickLocale(localeRef.current, "版本与分支", "Versions & Branches"),
          }),
        );
      }
    } else if (sec === "studio" && opts.activeGraphId) {
      const g = opts.workspaceGraphs.find((item) => item.graphId === opts.activeGraphId);
      setTabState((prev) => {
        if (prev.explicitEmpty && prev.tabs.length === 0) return prev;
        return openOrFocusTab(prev, {
          id: makeCanvasTabId(opts.activeGraphId!),
          kind: "canvas",
          graphId: opts.activeGraphId!,
          title: g?.name ?? opts.topology?.name ?? opts.activeGraphId!,
          dirty: opts.hasDraftChanges,
        });
      });
    } else if (sec === "components") {
      if (sub === "collab-table") {
        setDataKnowledgeSubtab("tables");
        setTabState((prev) =>
          openOrFocusTab(prev, { id: "data-knowledge", kind: "data-knowledge", title: titleForKind("data-knowledge"), params: { subtab: "tables" } }),
        );
        return;
      }
      const k: Exclude<WorkbenchTabKind, "canvas" | "versions" | "factory" | "missions" | "data-knowledge" | "triggers" | "settings"> =
        sub === "browser" || sub === "terminal" || sub === "app-specialists" || sub === "desktop" ? sub : "editor";
      setTabState((prev) => {
        const active = prev.activeTabId ? prev.tabs.find((t) => t.id === prev.activeTabId) : undefined;
        if (k === "app-specialists" && active?.kind === "app-specialists" && active.params?.customAppId) return prev;
        if (k === "editor" && active?.kind === "editor") return prev;
        return openOrFocusTab(prev, { id: k, kind: k, title: titleForKind(k) });
      });
    } else if (sec === "settings") {
      setTabState((prev) => openOrFocusTab(prev, { id: "settings", kind: "settings", title: titleForKind("settings") }));
    }
  }, [hydratedScopeKey, tabScopeKey, opts.section, opts.subpage, opts.activeGraphId, opts.workspaceGraphs, opts.topology?.name, opts.hasDraftChanges, openConsole, openKindTab, titleForKind, dataKnowledgeSubtab, localeRef]);

  const isEmptyTabsRoute = tabState.tabs.length === 0 && Boolean(tabState.explicitEmpty);
  const isCanvasRoute = !opts.booting && !isEmptyTabsRoute && opts.connectionConnected && Boolean(opts.topology) &&
    ((opts.section === "studio" && !["gallery", "prefabs", "missions", "versions", "branches", "knowledge", "triggers"].includes(opts.subpage)) ||
      (opts.section === "run" && !["launch", "diff", "history"].includes(opts.subpage)));
  const isFactoryRoute = !opts.booting && opts.connectionConnected && opts.section === "studio" &&
    (opts.subpage === "prefabs" || opts.subpage === "missions" || opts.subpage === "knowledge" || opts.subpage === "triggers");
  const isComponentsRoute = !opts.booting && opts.connectionConnected && opts.section === "components";
  const openBuiltinComponentPage = useCallback((tab: BuiltinComponentTab): void => { openKindTab(tab); }, [openKindTab]);

  return {
    leftSidebarOpen, leftSidebarBookmark, setLeftSidebarBookmark, toggleLeftSidebar,
    tabState, setTabState, persistedTopLevelDock, setPersistedTopLevelDock, sessionRevision,
    consoleTab, consoleNonce, consoleToggleNonce, setConsoleToggleNonce, consoleCollapseNonce, collapseConsole,
    dataKnowledgeSubtab, focusedSpecialistAppId, triggersHubFocus,
    openConsole, openSettingsTab, openGraphInTab, openKindTab, openVersionsTab, openTriggersTab,
    openAppSpecialistsTab, openCustomAppTab, openFileEditorTab, openDiffEditorTab, openNodeEditorTab,
    editorDocs, openBuiltinComponentPage, locateCanvasTrigger,
    activateWorkbenchTab, closeWorkbenchTab, closeOtherWorkbenchTabs, closeRightWorkbenchTabs, closeAllWorkbenchTabs,
    isCanvasRoute, isFactoryRoute, isComponentsRoute,
  };
}
