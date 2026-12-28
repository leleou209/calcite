import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import type { DaemonTransport } from "../api/transport.ts";
import { isMethodNotFoundError } from "../api/daemon-client.ts";
import {
  MODEL_NOT_CONFIGURED_EVENT,
  isModelNotConfiguredError,
  modelNotConfiguredDetail,
  type ModelNotConfiguredDetail,
} from "../components/wave3-ui-logic.ts";

const SESSION_KEY = "calcite.workbench.session";
const MODEL_CATALOG_METHODS = new Set(["model.list_providers", "model.list_models"]);
export const MODEL_NOTICE_CLEAR_EVENT = "calcite:model-notice-clear";

export interface SessionPrefs {
  connection?: { baseUrl: string; token: string };
  ui?: { section?: string; subpage?: string; graphId?: string; branchId?: string; paletteCollapsed?: boolean; inspectorCollapsed?: boolean };
}

export function defaultDaemonBaseUrl(): string {
  if (typeof window !== "undefined" && /^https?:$/.test(window.location.protocol)) return window.location.origin;
  return "http://127.0.0.1:19420";
}

export function loadSession(): SessionPrefs {
  try {
    const raw = localStorage.getItem(SESSION_KEY) ?? sessionStorage.getItem(SESSION_KEY);
    return raw ? (JSON.parse(raw) as SessionPrefs) : {};
  } catch { return {}; }
}

export function saveSession(patch: SessionPrefs): void {
  try {
    const current = loadSession();
    const next: SessionPrefs = { ...current, ...patch, ui: { ...(current.ui ?? {}), ...(patch.ui ?? {}) } };
    next.connection = "connection" in patch ? patch.connection : current.connection;
    const serialized = JSON.stringify(next);
    localStorage.setItem(SESSION_KEY, serialized);
    sessionStorage.setItem(SESSION_KEY, serialized);
  } catch (err) { console.debug("[workbench-session] failed to persist session:", err); }
}

export function readBootstrapNonce(): string | null {
  if (typeof window === "undefined") return null;
  try { return new URLSearchParams(window.location.search).get("bootstrap"); } catch { return null; }
}

export function eraseBootstrapFromUrl(): void {
  if (typeof window === "undefined" || typeof window.history?.replaceState !== "function") return;
  try { window.history.replaceState(null, "", window.location.pathname + window.location.hash); } catch (err) { console.debug("[workbench-session] failed to clean bootstrap URL:", err); }
}

export function extractMethodList(info: unknown): string[] | undefined {
  if (!info || typeof info !== "object") return undefined;
  const methods = (info as { methods?: unknown }).methods;
  return Array.isArray(methods) ? methods.filter((m): m is string => typeof m === "string") : undefined;
}

export function withModelGuard(inner: DaemonTransport, initialMethods?: string[]): DaemonTransport {
  let modelCatalogAvailable: boolean | null = initialMethods ? initialMethods.includes("model.list_providers") : null;
  let methodProbePromise: Promise<boolean | null> | null = null;
  const probeModelCatalog = async (): Promise<boolean | null> => {
    if (modelCatalogAvailable !== null) return modelCatalogAvailable;
    if (!methodProbePromise) {
      methodProbePromise = inner.rpc<unknown>("system.list_methods", {})
        .then((methods) => (Array.isArray(methods) ? (modelCatalogAvailable = methods.includes("model.list_providers")) : null))
        .catch(() => null);
    }
    return methodProbePromise;
  };
  return {
    mode: inner.mode,
    rpc: async <T = unknown>(method: string, params?: unknown): Promise<T> => {
      if (MODEL_CATALOG_METHODS.has(method)) {
        if (modelCatalogAvailable === false) return [] as unknown as T;
        if (modelCatalogAvailable === null && (await probeModelCatalog()) === false) return [] as unknown as T;
      }
      try {
        const res = await inner.rpc<T>(method, params);
        if (method === "run.start") window.dispatchEvent(new CustomEvent(MODEL_NOTICE_CLEAR_EVENT));
        else if (method === "system.info") { const ms = extractMethodList(res); if (ms) modelCatalogAvailable = ms.includes("model.list_providers"); }
        else if (method === "system.list_methods" && Array.isArray(res)) modelCatalogAvailable = res.includes("model.list_providers");
        return res;
      } catch (err) {
        if (MODEL_CATALOG_METHODS.has(method) && isMethodNotFoundError(err)) modelCatalogAvailable = false;
        if (method === "run.start" && isModelNotConfiguredError(err)) window.dispatchEvent(new CustomEvent(MODEL_NOT_CONFIGURED_EVENT, { detail: modelNotConfiguredDetail(err) }));
        throw err;
      }
    },
    subscribeRun: (runId, onEvent, opts) => inner.subscribeRun(runId, onEvent, opts),
    subscribeGraph: (graphId, onEvent, opts) => inner.subscribeGraph(graphId, onEvent, opts),
    subscribeAssistant: (threadId, onEvent, opts) => inner.subscribeAssistant(threadId, onEvent, opts),
    ...(typeof inner.subscribeTerminal === "function" ? { subscribeTerminal: (s: string, cb: Parameters<NonNullable<DaemonTransport["subscribeTerminal"]>>[1], o?: Parameters<NonNullable<DaemonTransport["subscribeTerminal"]>>[2]) => inner.subscribeTerminal!(s, cb, o) } : {}),
    ...(typeof inner.issueMediaTicket === "function" ? { issueMediaTicket: () => inner.issueMediaTicket!() } : {}),
    ...(typeof inner.getToken === "function" ? { getToken: () => inner.getToken!() } : {}),
  };
}
import type { ModelCatalogItem, ProviderSummary } from "../types.ts";
import { interaction, serverTruth } from "../store/index.ts";
import {
  CALCITE_PREFS_CHANGED_EVENT,
  readPanelSizes,
  writePanelSizes,
  type WorkbenchPanelSizes,
} from "../lib/canvas-prefs.ts";
import { openOrFocusTab, type WorkbenchTabState } from "../lib/workbench-tabs.ts";
import { matchesShortcut } from "../lib/shortcuts-registry.ts";
import { pickLocale, type LocaleId } from "../lib/i18n.ts";
import type { ProjectModalTab } from "../components/ProjectModal.tsx";
import type { EditorExternalTarget, EditorFileOpenRequest } from "../components/WorkbenchEditorModal.tsx";
import type { SelectionDraftController } from "../lib/conversation-annotations.ts";

export interface UseWorkbenchModalsAndHotkeysOptions {
  localeRef: MutableRefObject<LocaleId>;
  transportRef: MutableRefObject<DaemonTransport>;
  transportMode?: DaemonTransport["mode"];
  booting: boolean;
  reloadingWorkspace?: boolean;
  connectionConnected: boolean;
  isCanvasRoute?: boolean;
  workspaceGraphsLength?: number;
  section: string;
  subpage: string;
  activeGraphId: string | null;
  activeProjectId: string;
  activeWorkspaceDir: string;
  paletteCollapsed: boolean;
  inspectorCollapsed: boolean;
  activeBranchId: string | null;
  modelNotice: ModelNotConfiguredDetail | null;
  setModelNotice: (n: ModelNotConfiguredDetail | null) => void;
  annotationController: SelectionDraftController;
  toggleAssistant: () => void;
  toggleLeftSidebar: () => void;
  setTabState: (updater: (prev: WorkbenchTabState) => WorkbenchTabState) => void;
  setConsoleToggleNonce: (updater: (prev: number) => number) => void;
  setEditorExternal: (ext: EditorExternalTarget | null) => void;
  setEditorOpen: (updater: boolean | ((prev: boolean) => boolean)) => void;
  /** 可选：优先在顶栏统一编辑器页签中打开/聚焦（缺省回退 setEditorOpen）。 */
  openEditorTab?: () => void;
  /** 可选：统一底部控制台终端开关回调（缺省回退 setTerminalOpen）。 */
  onToggleConsoleTerminal?: () => void;
  /** 可选：是否存在未保存的编辑器文档（用于 beforeunload 保护）。 */
  hasDirtyEditorDocs?: boolean;
  setTerminalOpen: (updater: boolean | ((prev: boolean) => boolean)) => void;
  openEditorFile: (req: Omit<EditorFileOpenRequest, "nonce">) => void;
  openEditorForNode: (nodeUid?: string) => void;
  openInspector: (nodeUid?: string | null, tab?: "config" | "io" | "slots") => void;
  setAssistantRequestedThreadId: (id: string | null) => void;
  setInspectorOpen: (open: boolean) => void;
  setAssistantOpen: (open: boolean) => void;
  openTriggersTab: (opts?: { selectedId?: string; createForUnit?: { unitType: "graph" | "assistant"; unitId: string } }) => void;
  openAppSpecialistsTab: (appId?: string) => void;
  saveSnapshot: (message?: string) => Promise<void>;
  refreshGraphs: () => Promise<void>;
  saveSession: (patch: {
    ui: {
      section: string;
      subpage: string;
      graphId?: string;
      branchId?: string;
      paletteCollapsed: boolean;
      inspectorCollapsed: boolean;
    };
  }) => void;
}

export function useWorkbenchModalsAndHotkeys(opts: UseWorkbenchModalsAndHotkeysOptions) {
  const { localeRef } = opts;
  const [projectModalOpen, setProjectModalOpen] = useState(false);
  const [projectModalTab, setProjectModalTab] = useState<ProjectModalTab>("workspace");
  const [guideOpen, setGuideOpen] = useState(false);
  const [panelSizes, setPanelSizes] = useState<WorkbenchPanelSizes>(() => readPanelSizes());
  const [rightDrawerResizing, setRightDrawerResizing] = useState(false);
  const panelResizeRafRef = useRef<number | null>(null);
  const panelResizePatchRef = useRef<Partial<WorkbenchPanelSizes>>({});
  const isCanvasRouteRef = useRef(opts.isCanvasRoute);
  isCanvasRouteRef.current = opts.isCanvasRoute;

  const openProjectModal = useCallback((tab: ProjectModalTab = "workspace"): void => {
    setProjectModalTab(tab);
    setProjectModalOpen(true);
  }, []);

  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent): void => {
      if (opts.annotationController.hasAnyUnsentDrafts() || opts.hasDirtyEditorDocs) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [opts.annotationController, opts.hasDirtyEditorDocs]);

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent): void => {
      if (ev.isComposing || ev.keyCode === 229) return;
      const target = ev.target as HTMLElement | null;
      if (target && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable || target.closest(".xterm, .cm-content"))) {
        return;
      }
      if (matchesShortcut(ev, "global.toggleTerminal")) {
        ev.preventDefault();
        if (opts.onToggleConsoleTerminal) opts.onToggleConsoleTerminal();
        else opts.setTerminalOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [opts.onToggleConsoleTerminal, opts.setTerminalOpen]);

  useEffect(() => {
    const onPrefs = (): void => {
      const next = readPanelSizes();
      setPanelSizes((prev) =>
        prev.leftDrawerWidth === next.leftDrawerWidth &&
        prev.rightDrawerWidth === next.rightDrawerWidth &&
        prev.bottomConsoleHeight === next.bottomConsoleHeight
          ? prev
          : next,
      );
    };
    window.addEventListener(CALCITE_PREFS_CHANGED_EVENT, onPrefs);
    return () => {
      window.removeEventListener(CALCITE_PREFS_CHANGED_EVENT, onPrefs);
      if (panelResizeRafRef.current !== null) {
        cancelAnimationFrame(panelResizeRafRef.current);
        panelResizeRafRef.current = null;
      }
    };
  }, []);

  const updatePanelSize = useCallback((patch: Partial<WorkbenchPanelSizes>): void => {
    panelResizePatchRef.current = { ...panelResizePatchRef.current, ...patch };
    if (panelResizeRafRef.current !== null) return;
    panelResizeRafRef.current = requestAnimationFrame(() => {
      panelResizeRafRef.current = null;
      const merged = panelResizePatchRef.current;
      panelResizePatchRef.current = {};
      const next = writePanelSizes(merged);
      setPanelSizes((prev) =>
        prev.leftDrawerWidth === next.leftDrawerWidth &&
        prev.rightDrawerWidth === next.rightDrawerWidth &&
        prev.bottomConsoleHeight === next.bottomConsoleHeight
          ? prev
          : next,
      );
    });
  }, []);

  useEffect(() => {
    const onResize = (): void => {
      if (typeof window !== "undefined" && window.innerWidth <= 1100) interaction.setPaletteCollapsed(true);
    };
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // 全局热键（由 shortcuts-registry 统一驱动，默认 Ctrl/Cmd+I/J/E/B/,/S）。
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229) return;
      const target = event.target as HTMLElement | null;
      if (target && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable || target.closest(".cm-content"))) return;
      if (matchesShortcut(event, "global.toggleAssistant")) {
        event.preventDefault();
        opts.toggleAssistant();
      } else if (matchesShortcut(event, "global.toggleEditor")) {
        event.preventDefault();
        opts.setEditorExternal(null);
        if (opts.openEditorTab) opts.openEditorTab();
        else opts.setEditorOpen((open) => !open);
      } else if (matchesShortcut(event, "global.toggleSidebar")) {
        event.preventDefault();
        opts.toggleLeftSidebar();
      } else if (matchesShortcut(event, "global.openSettings")) {
        event.preventDefault();
        opts.setTabState((prev) => openOrFocusTab(prev, { id: "settings", kind: "settings", title: pickLocale(localeRef.current, "工作台设置", "Settings") }));
        interaction.setSection("settings", "connection");
      } else if (matchesShortcut(event, "global.saveSnapshot")) {
        if (event.defaultPrevented || isCanvasRouteRef.current === false) return;
        if (target?.closest(".editor-wb-surface, .editor-workbench-surface, .ide-editor-pane, .monaco-editor, .tiptap-shell, .doc-surface")) return;
        if (typeof document !== "undefined" && document.querySelector('[role="dialog"], [aria-modal="true"]')) return;
        event.preventDefault();
        void opts.saveSnapshot();
      }
    };
    const onOpenEditorEvent = (event: Event): void => {
      const detail = (event as CustomEvent<{ nodeUid?: string; external?: EditorExternalTarget }>).detail;
      if (detail?.external) {
        opts.setEditorExternal(detail.external);
        opts.setEditorOpen(true);
      } else {
        opts.openEditorForNode(detail?.nodeUid);
      }
    };
    const onOpenMediaEvent = (event: Event): void => {
      const detail = (event as CustomEvent<{ src?: string; title?: string; kind?: "image" | "video" }>).detail;
      const src = String(detail?.src ?? "").trim();
      if (!src) return;
      opts.openEditorFile({
        kind: detail?.kind === "video" ? "video" : "image",
        title: detail?.title || (detail?.kind === "video" ? "视频预览" : "图片预览"),
        uri: src,
      });
    };
    const onOpenFileEvent = (event: Event): void => {
      const detail = (event as CustomEvent<Omit<EditorFileOpenRequest, "nonce">>).detail;
      if (!detail || !detail.kind || !detail.title) return;
      opts.openEditorFile(detail);
    };
    const onOpenAssistantThreadEvent = (event: Event): void => {
      const detail = (event as CustomEvent<{ threadId?: string }>).detail;
      const threadId = String(detail?.threadId ?? "").trim();
      if (!threadId) return;
      opts.setAssistantRequestedThreadId(threadId);
      opts.setInspectorOpen(false);
      opts.setAssistantOpen(true);
    };
    const onConsoleToggleCapture = (event: KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229) return;
      if (!matchesShortcut(event, "global.toggleConsole")) return;
      const target = event.target as HTMLElement | null;
      if (target && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable || target.closest(".cm-content"))) return;
      event.preventDefault();
      event.stopPropagation();
      opts.setConsoleToggleNonce((v) => v + 1);
    };
    const onSaveSnapshotEvent = (): void => { void opts.saveSnapshot(); };
    window.addEventListener("keydown", onConsoleToggleCapture, { capture: true });
    window.addEventListener("keydown", onKey);
    window.addEventListener("calcite:open-editor", onOpenEditorEvent as EventListener);
    window.addEventListener("calcite:open-media", onOpenMediaEvent as EventListener);
    window.addEventListener("calcite:open-file", onOpenFileEvent as EventListener);
    window.addEventListener("calcite:open-assistant-thread", onOpenAssistantThreadEvent as EventListener);
    window.addEventListener("calcite:save-snapshot", onSaveSnapshotEvent);
    return () => {
      window.removeEventListener("keydown", onConsoleToggleCapture, { capture: true });
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("calcite:open-editor", onOpenEditorEvent as EventListener);
      window.removeEventListener("calcite:open-media", onOpenMediaEvent as EventListener);
      window.removeEventListener("calcite:open-file", onOpenFileEvent as EventListener);
      window.removeEventListener("calcite:open-assistant-thread", onOpenAssistantThreadEvent as EventListener);
      window.removeEventListener("calcite:save-snapshot", onSaveSnapshotEvent);
    };
  }, [localeRef, opts.openEditorFile, opts.openEditorForNode, opts.openEditorTab, opts.saveSnapshot, opts.setAssistantOpen, opts.setAssistantRequestedThreadId, opts.setConsoleToggleNonce, opts.setEditorExternal, opts.setEditorOpen, opts.setInspectorOpen, opts.setTabState, opts.toggleAssistant, opts.toggleLeftSidebar]);

  useEffect(() => {
    opts.setModelNotice(null);
  }, [opts.section, opts.subpage, opts.activeGraphId, opts.activeProjectId, opts.activeWorkspaceDir, opts.setModelNotice]);

  useEffect(() => {
    if (opts.booting || !opts.connectionConnected) return;
    if (opts.section === "studio" && (opts.subpage === "gallery" || opts.subpage === "versions" || opts.subpage === "branches")) {
      void opts.refreshGraphs();
    }
  }, [opts.booting, opts.connectionConnected, opts.section, opts.subpage, opts.refreshGraphs]);

  useEffect(() => {
    if (!opts.modelNotice) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") opts.setModelNotice(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [opts.modelNotice, opts.setModelNotice]);

  useEffect(() => {
    const onFocusNode = (event: Event): void => {
      const nodeUid = (event as CustomEvent<{ nodeUid?: string }>).detail?.nodeUid;
      if (!nodeUid) return;
      opts.openInspector(nodeUid);
      if (interaction.getSnapshot().section === "run") interaction.setSubpage("live");
      else interaction.setSection("studio", "canvas");
    };
    window.addEventListener("calcite:focus-node", onFocusNode as EventListener);
    return () => window.removeEventListener("calcite:focus-node", onFocusNode as EventListener);
  }, [opts.openInspector]);

  useEffect(() => {
    const onOpenTriggers = (ev: Event): void => {
      const detail = (ev as CustomEvent<{ selectedId?: string; createForUnit?: { unitType: "graph" | "assistant"; unitId: string } }>).detail;
      opts.openTriggersTab(detail);
    };
    window.addEventListener("calcite:open-triggers-hub", onOpenTriggers);
    return () => window.removeEventListener("calcite:open-triggers-hub", onOpenTriggers);
  }, [opts.openTriggersTab]);

  useEffect(() => {
    const onOpenSpecialists = (ev: Event): void => {
      const detail = (ev as CustomEvent<{ appId?: string }>).detail;
      opts.openAppSpecialistsTab(detail?.appId);
    };
    window.addEventListener("calcite:open-app-specialists", onOpenSpecialists);
    return () => window.removeEventListener("calcite:open-app-specialists", onOpenSpecialists);
  }, [opts.openAppSpecialistsTab]);

  useEffect(() => {
    const onOpenDesktopEnv = (): void => {
      opts.setTabState((prev) =>
        openOrFocusTab(prev, {
          id: "desktop",
          kind: "desktop",
          title: pickLocale(localeRef.current, "桌面操控", "Desktop Control"),
        }),
      );
      interaction.setSection("components", "desktop");
    };
    window.addEventListener("calcite:open-desktop-env", onOpenDesktopEnv);
    return () => window.removeEventListener("calcite:open-desktop-env", onOpenDesktopEnv);
  }, [localeRef, opts.setTabState]);

  const prevSectionRef = useRef(opts.section);
  useEffect(() => {
    const prev = prevSectionRef.current;
    prevSectionRef.current = opts.section;
    if (prev !== "settings" || opts.section === "settings") return;
    const t = opts.transportRef.current;
    void Promise.all([
      t.rpc<ProviderSummary[]>("model.list_providers", {}).catch(() => null),
      t.rpc<ModelCatalogItem[]>("model.list_models", {}).catch(() => null),
      t.rpc<{
        defaultModel?: { providerId: string; modelId: string };
        copilotModel?: { providerId: string; modelId: string };
        thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
        commanderDefault?: { providerId: string; modelId: string } | null;
      }>("system.info", {}).catch(() => null),
    ]).then(([providers, models, sysInfo]) => {
      if (providers) serverTruth.setProviders(providers);
      if (models) serverTruth.setModels(models);
      if (sysInfo) {
        serverTruth.setModelDefaults({
          schemaVersion: 1,
          ...(sysInfo.defaultModel ? { defaultProviderId: sysInfo.defaultModel.providerId, defaultModelId: sysInfo.defaultModel.modelId } : {}),
          ...(sysInfo.copilotModel ? { copilotProviderId: sysInfo.copilotModel.providerId, copilotModelId: sysInfo.copilotModel.modelId } : {}),
          ...(sysInfo.thinkingLevel ? { thinkingLevel: sysInfo.thinkingLevel } : {}),
          ...(sysInfo.commanderDefault !== undefined ? { commanderDefault: sysInfo.commanderDefault } : {}),
        } as Parameters<typeof serverTruth.setModelDefaults>[0]);
      }
    });
  }, [opts.section, opts.transportRef]);

  useEffect(() => {
    opts.saveSession({
      ui: {
        section: opts.section,
        subpage: opts.subpage,
        ...(opts.activeGraphId ? { graphId: opts.activeGraphId } : {}),
        ...(opts.activeBranchId ? { branchId: opts.activeBranchId } : {}),
        paletteCollapsed: opts.paletteCollapsed,
        inspectorCollapsed: opts.inspectorCollapsed,
      },
    });
  }, [opts.section, opts.subpage, opts.paletteCollapsed, opts.inspectorCollapsed, opts.activeGraphId, opts.activeBranchId, opts.saveSession]);

  return {
    projectModalOpen,
    setProjectModalOpen,
    projectModalTab,
    openProjectModal,
    guideOpen,
    setGuideOpen,
    panelSizes,
    updatePanelSize,
    rightDrawerResizing,
    setRightDrawerResizing,
  };
}
