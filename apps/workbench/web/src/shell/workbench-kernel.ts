/**
 * Calcite Workbench Kernel v2 · Pure TypeScript Registry, ResourceUri Router, Context Bus
 * & Bidirectional Built-in App Center Persistence Adapter (zero React runtime deps).
 */
import {
  BUILTIN_CALCITE_APPS, BUILTIN_CALCITE_SURFACES, BUILTIN_DOCUMENT_HANDLERS,
  buildResourceUri, getBuiltinCalciteApp, isCalciteResourceUri,
  matchDocumentHandlers, parseResourceUri, resolveDocumentHandler,
  type ActiveContextDiagnostic, type ActiveContextSnapshot, type BilingualLabels,
  type BuildResourceUriInput, type CalciteAppCategory, type CalciteAppContributes,
  type CalciteAppKind, type CalciteAppManifest, type CalciteAppPermission,
  type CalciteResourceScheme, type DocumentHandlerCapability,
  type DocumentHandlerDescriptor, type ParsedResourceUri,
  type SurfaceDescriptor, type SurfaceSlot,
} from "../../../../../packages/contract/src/workbench-kernel.ts";
import {
  patchBuiltinComponentsPrefs, readBuiltinComponentsPrefs, subscribeBuiltinComponentsPrefs,
  type BuiltinComponentsPrefsSnapshot,
} from "../lib/builtin-components-prefs.ts";
import {
  CALCITE_PREFS_CHANGED_EVENT, readWorkbenchModulesPrefs, writeWorkbenchModulesPrefs,
  type WorkbenchModulesPrefs,
} from "../lib/canvas-prefs.ts";
import {
  APP_CENTER_CHANGED_EVENT,
  APP_CENTER_ENABLED_STORAGE_KEY,
  workbenchContextBus,
  type ActiveContextListener,
  type ActiveContextPatch,
} from "./workbench-context-bus.ts";

export {
  APP_CENTER_CHANGED_EVENT,
  APP_CENTER_ENABLED_STORAGE_KEY,
  BUILTIN_CALCITE_APPS, BUILTIN_CALCITE_SURFACES, BUILTIN_DOCUMENT_HANDLERS,
  buildResourceUri, getBuiltinCalciteApp, isCalciteResourceUri,
  matchDocumentHandlers, parseResourceUri, resolveDocumentHandler,
};
export type {
  ActiveContextDiagnostic, ActiveContextListener, ActiveContextPatch, ActiveContextSnapshot,
  BilingualLabels, BuildResourceUriInput,
  CalciteAppCategory, CalciteAppContributes, CalciteAppKind, CalciteAppManifest,
  CalciteAppPermission, CalciteResourceScheme, DocumentHandlerCapability,
  DocumentHandlerDescriptor, ParsedResourceUri, SurfaceDescriptor, SurfaceSlot,
};

export type KernelRegistryListener = () => void;

const CATEGORY_ORDER: Readonly<Record<CalciteAppCategory, number>> = {
  core: 0, editor: 1, tool: 2, manager: 3, agent: 4, theme: 5,
};

export class WorkbenchKernelRegistry {
  private readonly apps = new Map<string, CalciteAppManifest>();
  private readonly surfaces = new Map<string, SurfaceDescriptor>();
  private readonly handlers = new Map<string, DocumentHandlerDescriptor>();
  private readonly registryListeners = new Set<KernelRegistryListener>();
  private readonly contextListeners = new Set<ActiveContextListener>();
  private activeContext: ActiveContextSnapshot | null = null;
  private readonly sharedContextBus: boolean;

  constructor(seedApps: readonly CalciteAppManifest[] = BUILTIN_CALCITE_APPS, sharedContextBus = false) {
    this.sharedContextBus = sharedContextBus;
    for (const app of seedApps) this.registerAppInternal(app);
  }

  private registerAppInternal(manifest: CalciteAppManifest): void {
    if (this.apps.has(manifest.id)) this.removeContributions(manifest.id);
    this.apps.set(manifest.id, manifest);
    for (const surface of manifest.contributes?.surfaces ?? []) this.surfaces.set(surface.id, surface);
    for (const handler of manifest.contributes?.documentHandlers ?? []) this.handlers.set(handler.id, handler);
  }

  private removeContributions(appId: string): void {
    for (const [surfaceId, surface] of this.surfaces.entries()) {
      if (surface.appId === appId) this.surfaces.delete(surfaceId);
    }
    for (const [handlerId, handler] of this.handlers.entries()) {
      if (handler.appId === appId) this.handlers.delete(handlerId);
    }
  }

  private emitRegistryChange(): void {
    for (const cb of this.registryListeners) {
      try { cb(); } catch (err) { console.debug("[WorkbenchKernel] registry listener error:", err); }
    }
  }

  private emitContextChange(): void {
    for (const cb of this.contextListeners) {
      try { cb(this.activeContext); } catch (err) { console.debug("[WorkbenchKernel] context listener error:", err); }
    }
  }

  registerApp(manifest: CalciteAppManifest): void {
    if (!manifest?.id || !manifest.id.trim()) throw new Error("CalciteAppManifest requires a non-empty id");
    this.registerAppInternal(manifest);
    this.emitRegistryChange();
  }

  unregisterApp(appId: string): boolean {
    const existing = this.apps.get(appId);
    if (!existing || (existing.kind === "builtin" && !existing.detachable)) return false;
    this.removeContributions(appId);
    this.apps.delete(appId);
    this.emitRegistryChange();
    return true;
  }

  getApp(appId: string): CalciteAppManifest | undefined {
    return this.apps.get(appId);
  }

  listApps(category?: CalciteAppCategory): CalciteAppManifest[] {
    const items = [...this.apps.values()].filter((app) => !category || app.category === category);
    items.sort((a, b) => {
      const catDiff = (CATEGORY_ORDER[a.category] ?? 99) - (CATEGORY_ORDER[b.category] ?? 99);
      if (catDiff !== 0) return catDiff;
      const aOrder = a.contributes?.surfaces?.[0]?.order ?? 999;
      const bOrder = b.contributes?.surfaces?.[0]?.order ?? 999;
      return aOrder !== bOrder ? aOrder - bOrder : a.id.localeCompare(b.id);
    });
    return items;
  }

  listSurfaces(slot?: SurfaceSlot): SurfaceDescriptor[] {
    const items = [...this.surfaces.values()].filter((s) => !slot || s.allowedSlots.includes(slot));
    items.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    return items;
  }

  getSurface(id: string): SurfaceDescriptor | undefined {
    return this.surfaces.get(id);
  }

  listHandlers(): DocumentHandlerDescriptor[] {
    return [...this.handlers.values()];
  }

  listHandlersForUri(uri: string, mimeType?: string): DocumentHandlerDescriptor[] {
    return matchDocumentHandlers(uri, this.listHandlers(), mimeType);
  }

  resolveHandler(uri: string, opts?: { preferredHandlerId?: string; mimeType?: string }): DocumentHandlerDescriptor | null {
    return resolveDocumentHandler(uri, this.listHandlers(), opts);
  }

  subscribeRegistry(cb: KernelRegistryListener): () => void {
    this.registryListeners.add(cb);
    return () => { this.registryListeners.delete(cb); };
  }

  publishActiveContext(patch: ActiveContextPatch): ActiveContextSnapshot {
    if (this.sharedContextBus) return workbenchContextBus.publish(patch);
    const next: ActiveContextSnapshot = { ...(this.activeContext ?? { updatedAt: 0 }), ...patch, updatedAt: Date.now() };
    this.activeContext = next;
    this.emitContextChange();
    return next;
  }

  getActiveContext(): ActiveContextSnapshot | null {
    return this.sharedContextBus ? workbenchContextBus.get() : this.activeContext;
  }

  clearActiveContext(): void {
    if (this.sharedContextBus) {
      workbenchContextBus.clear();
      return;
    }
    if (this.activeContext === null) return;
    this.activeContext = null;
    this.emitContextChange();
  }

  subscribeActiveContext(cb: ActiveContextListener): () => void {
    if (this.sharedContextBus) return workbenchContextBus.subscribe(cb);
    this.contextListeners.add(cb);
    return () => { this.contextListeners.delete(cb); };
  }
}

export const workbenchKernel = new WorkbenchKernelRegistry(BUILTIN_CALCITE_APPS, true);

// ── Bidirectional Built-in App Center Persistence Adapter ──

const appCenterListeners = new Set<() => void>();

function readRawExtraAppFlags(): Record<string, boolean> {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(APP_CENTER_ENABLED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "boolean") out[key] = value;
    }
    return out;
  } catch (err) {
    console.debug("[WorkbenchKernel] Failed to read app center prefs:", err);
    return {};
  }
}

function notifyAppCenterListeners(): void {
  for (const cb of appCenterListeners) {
    try { cb(); } catch (err) { console.debug("[WorkbenchKernel] App center listener error:", err); }
  }
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new CustomEvent(APP_CENTER_CHANGED_EVENT));
  }
}

function writeRawExtraAppFlags(flags: Record<string, boolean>): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(APP_CENTER_ENABLED_STORAGE_KEY, JSON.stringify(flags));
  } catch (err) {
    console.debug("[WorkbenchKernel] Failed to persist app center prefs:", err);
  }
  notifyAppCenterListeners();
}

function resolveBuiltinAppEnabled(
  app: CalciteAppManifest,
  bp: BuiltinComponentsPrefsSnapshot,
  mp: WorkbenchModulesPrefs,
  extra: Readonly<Record<string, boolean>>,
): boolean {
  switch (app.id) {
    case "builtin:assistant-brain": return mp.showAssistantDock;
    case "builtin:mission-room": return mp.showMissionRoom;
    case "builtin:code-editor": return bp.editor.modules.codeMarkdown;
    case "builtin:image-studio": return bp.editor.modules.imageStudio;
    case "builtin:media-player": return bp.editor.modules.mediaPlayer;
    case "builtin:excalidraw-board": return bp.excalidraw.enabled;
    case "builtin:terminal": return bp.terminal.enabled;
    case "builtin:browser": return bp.browser.enabled;
    case "builtin:data-knowledge": return bp.collabTable.enabled;
    default: return !app.detachable ? true : extra[app.id] !== false;
  }
}

export function readAppCenterEnabledMap(): Record<string, boolean> {
  const bp = readBuiltinComponentsPrefs();
  const mp = readWorkbenchModulesPrefs();
  const extra = readRawExtraAppFlags();
  const map: Record<string, boolean> = {};
  for (const app of BUILTIN_CALCITE_APPS) map[app.id] = resolveBuiltinAppEnabled(app, bp, mp, extra);
  return map;
}

export function isBuiltinAppEnabled(appId: string): boolean {
  return readAppCenterEnabledMap()[appId] !== false;
}

export function toggleBuiltinAppEnabled(appId: string, nextEnabled?: boolean): boolean {
  const app = getBuiltinCalciteApp(appId);
  if (!app) return true;
  const target = typeof nextEnabled === "boolean" ? nextEnabled : !isBuiltinAppEnabled(appId);
  switch (appId) {
    case "builtin:assistant-brain":
      writeWorkbenchModulesPrefs({ showAssistantDock: target });
      notifyAppCenterListeners();
      return target;
    case "builtin:mission-room":
      writeWorkbenchModulesPrefs({ showMissionRoom: target });
      notifyAppCenterListeners();
      return target;
    case "builtin:code-editor":
      patchBuiltinComponentsPrefs((p) => ({ ...p, editor: { ...p.editor, modules: { ...p.editor.modules, codeMarkdown: target } } }));
      notifyAppCenterListeners();
      return target;
    case "builtin:image-studio":
      patchBuiltinComponentsPrefs((p) => ({ ...p, editor: { ...p.editor, modules: { ...p.editor.modules, imageStudio: target } } }));
      notifyAppCenterListeners();
      return target;
    case "builtin:media-player":
      patchBuiltinComponentsPrefs((p) => ({ ...p, editor: { ...p.editor, modules: { ...p.editor.modules, mediaPlayer: target } } }));
      notifyAppCenterListeners();
      return target;
    case "builtin:excalidraw-board":
      patchBuiltinComponentsPrefs((p) => ({
        ...p,
        excalidraw: { ...p.excalidraw, enabled: target },
        editor: { ...p.editor, modules: { ...p.editor.modules, excalidrawTab: target } },
      }));
      notifyAppCenterListeners();
      return target;
    case "builtin:terminal":
      patchBuiltinComponentsPrefs((p) => ({ ...p, terminal: { ...p.terminal, enabled: target } }));
      notifyAppCenterListeners();
      return target;
    case "builtin:browser":
      patchBuiltinComponentsPrefs((p) => ({ ...p, browser: { ...p.browser, enabled: target } }));
      notifyAppCenterListeners();
      return target;
    case "builtin:data-knowledge":
      patchBuiltinComponentsPrefs((p) => ({ ...p, collabTable: { ...p.collabTable, enabled: target } }));
      notifyAppCenterListeners();
      return target;
    default: {
      if (!app.detachable) return true;
      const flags = readRawExtraAppFlags();
      flags[appId] = target;
      writeRawExtraAppFlags(flags);
      return target;
    }
  }
}

export function subscribeAppCenterEnabled(cb: () => void): () => void {
  appCenterListeners.add(cb);
  const offBuiltin = subscribeBuiltinComponentsPrefs(cb);
  const onPrefs = (): void => cb();
  const onStorage = (ev: StorageEvent): void => {
    if (ev.key === APP_CENTER_ENABLED_STORAGE_KEY) cb();
  };
  if (typeof window !== "undefined") {
    window.addEventListener(CALCITE_PREFS_CHANGED_EVENT, onPrefs);
    window.addEventListener("storage", onStorage);
  }
  return () => {
    appCenterListeners.delete(cb);
    offBuiltin();
    if (typeof window !== "undefined") {
      window.removeEventListener(CALCITE_PREFS_CHANGED_EVENT, onPrefs);
      window.removeEventListener("storage", onStorage);
    }
  };
}
