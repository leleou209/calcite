/**
 * Stage K0 · Pure Node unit tests for Workbench Kernel v2 Registry,
 * ResourceUri / DocumentHandler routing, ContextBus, and bidirectional App Center prefs sync.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  BUILTIN_CALCITE_APPS,
  APP_CENTER_ENABLED_STORAGE_KEY,
  WorkbenchKernelRegistry,
  buildResourceUri,
  isBuiltinAppEnabled,
  isCalciteResourceUri,
  parseResourceUri,
  readAppCenterEnabledMap,
  subscribeAppCenterEnabled,
  toggleBuiltinAppEnabled,
  type ActiveContextSnapshot,
  type CalciteAppManifest,
} from "../shell/workbench-kernel.ts";
import {
  patchBuiltinComponentsPrefs,
  readBuiltinComponentsPrefs,
} from "../lib/builtin-components-prefs.ts";
import {
  readWorkbenchModulesPrefs,
  writeWorkbenchModulesPrefs,
} from "../lib/canvas-prefs.ts";

function installMemoryStorage(): { store: Map<string, string>; restore: () => void } {
  const store = new Map<string, string>();
  const storage = {
    getItem(key: string): string | null {
      return store.has(key) ? store.get(key)! : null;
    },
    setItem(key: string, value: string): void {
      store.set(key, String(value));
    },
    removeItem(key: string): void {
      store.delete(key);
    },
    clear(): void {
      store.clear();
    },
    key(index: number): string | null {
      return [...store.keys()][index] ?? null;
    },
    get length(): number {
      return store.size;
    },
  };
  const g = globalThis as Record<string, unknown>;
  const prevStorage = g.localStorage;
  const prevWindow = g.window;
  g.localStorage = storage;
  g.window = {
    localStorage: storage,
    dispatchEvent: () => true,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
  return {
    store,
    restore: () => {
      if (prevStorage === undefined) delete g.localStorage;
      else g.localStorage = prevStorage;
      if (prevWindow === undefined) delete g.window;
      else g.window = prevWindow;
    },
  };
}

test("K0 WorkbenchKernelRegistry: seeds all 23 BUILTIN_CALCITE_APPS, filters surfaces by slot, and guards core apps", () => {
  const kernel = new WorkbenchKernelRegistry();
  const allApps = kernel.listApps();
  assert.equal(allApps.length, BUILTIN_CALCITE_APPS.length);
  assert.equal(allApps.length, 23);

  const coreApps = kernel.listApps("core");
  assert.equal(coreApps.length, 7);
  assert.ok(coreApps.every((a) => !a.detachable));

  const mainSurfaces = kernel.listSurfaces("main");
  assert.ok(mainSurfaces.length >= 6);
  assert.ok(mainSurfaces.every((s) => s.allowedSlots.includes("main")));
  assert.equal(kernel.getSurface("surface:flow-canvas")?.appId, "builtin:flow-canvas");

  // Core non-detachable apps cannot be unregistered
  assert.equal(kernel.unregisterApp("builtin:flow-canvas"), false);
  assert.ok(kernel.getApp("builtin:flow-canvas"));

  // Dynamic workspace app registration + unregistration
  const customApp: CalciteAppManifest = {
    id: "workspace:storyboard-pro",
    name: "Storyboard Pro",
    version: "2.1.0",
    apiVersion: "2",
    kind: "workspace",
    category: "editor",
    detachable: true,
    permissions: ["ui:surface", "fs:read"],
    requiresMcp: ["ffmpeg-mcp"],
    contributes: {
      surfaces: [
        {
          id: "surface:storyboard-pro",
          appId: "workspace:storyboard-pro",
          role: "editor",
          labels: { zh: "分镜工坊", en: "Storyboard Pro" },
          allowedSlots: ["main", "floating"],
          defaultSlot: "main",
          instanceMode: "per-resource",
          keepAlive: "keep-alive-while-open",
          onWorkspaceSwitch: "close",
          detachable: true,
          icon: "film",
          order: 160,
        },
      ],
      documentHandlers: [
        {
          id: "handler:storyboard-pro",
          appId: "workspace:storyboard-pro",
          surfaceId: "surface:storyboard-pro",
          labels: { zh: "分镜工坊", en: "Storyboard Pro" },
          schemes: ["workspace", "artifact"],
          extensions: [".storyboard.json"],
          priority: 120,
          capabilities: ["read", "write", "preview"],
        },
      ],
    },
  };

  let registryEvents = 0;
  const unsub = kernel.subscribeRegistry(() => {
    registryEvents += 1;
  });
  kernel.registerApp(customApp);
  assert.equal(registryEvents, 1);
  assert.equal(kernel.getSurface("surface:storyboard-pro")?.appId, "workspace:storyboard-pro");
  assert.equal(
    kernel.resolveHandler("workspace://ws/shots/scene1.storyboard.json")?.id,
    "handler:storyboard-pro",
  );

  assert.equal(kernel.unregisterApp("workspace:storyboard-pro"), true);
  assert.equal(registryEvents, 2);
  assert.equal(kernel.getSurface("surface:storyboard-pro"), undefined);
  assert.equal(
    kernel.resolveHandler("workspace://ws/shots/scene1.storyboard.json")?.id,
    "handler:code-editor",
  );
  unsub();
});

test("K0 ResourceUri & DocumentHandler routing: deterministic resolution and traversal rejection", () => {
  const kernel = new WorkbenchKernelRegistry();

  const built = buildResourceUri({
    scheme: "workspace",
    authority: "local",
    path: "boards/arch.excalidraw.md",
    query: { rev: 2 },
    fragment: "L10",
  });
  const parsed = parseResourceUri(built);
  assert.equal(parsed?.scheme, "workspace");
  assert.equal(parsed?.path, "/boards/arch.excalidraw.md");
  assert.equal(parsed?.query.rev, "2");
  assert.equal(parsed?.fragment, "L10");

  // Compound extension `.excalidraw.md` beats `.md`
  assert.equal(kernel.resolveHandler(built)?.id, "handler:excalidraw-board");
  const candidates = kernel.listHandlersForUri(built);
  assert.deepEqual(
    candidates.map((h) => h.id),
    ["handler:excalidraw-board", "handler:code-editor"],
  );
  // Preferred handler override works cleanly
  assert.equal(
    kernel.resolveHandler(built, { preferredHandlerId: "handler:code-editor" })?.id,
    "handler:code-editor",
  );

  // Core scheme & extension routing matrix
  assert.equal(kernel.resolveHandler("graph://ws/g_main")?.id, "handler:flow-canvas");
  assert.equal(kernel.resolveHandler("workspace://ws/src/app.ts")?.id, "handler:code-editor");
  assert.equal(kernel.resolveHandler("git-diff://ws/src/app.ts")?.id, "handler:diff-viewer");
  assert.equal(kernel.resolveHandler("workspace://ws/renders/frame.png")?.id, "handler:image-studio");
  assert.equal(kernel.resolveHandler("artifact://run1/final.mp4")?.id, "handler:media-player");
  assert.equal(kernel.resolveHandler("terminal://ws/term-1")?.id, "handler:terminal");
  assert.equal(kernel.resolveHandler("browser://ws/tab-1")?.id, "handler:browser");
  assert.equal(kernel.resolveHandler("workspace://ws/data/metrics.csv")?.id, "handler:data-table-file");

  // Security: traversal & NUL bytes rejected cleanly
  assert.equal(isCalciteResourceUri("workspace://ws/../secret.env"), false);
  assert.equal(isCalciteResourceUri("workspace://ws/a%00b.ts"), false);
  assert.equal(kernel.resolveHandler("workspace://ws/../secret.env"), null);
  assert.deepEqual(kernel.listHandlersForUri("workspace://ws/../secret.env"), []);
});

test("K0 ContextBus: publishActiveContext merges state, notifies subscribers, and clears cleanly", () => {
  const kernel = new WorkbenchKernelRegistry();
  const seen: Array<ActiveContextSnapshot | null> = [];
  const unsub = kernel.subscribeActiveContext((snap) => seen.push(snap));

  assert.equal(kernel.getActiveContext(), null);
  const first = kernel.publishActiveContext({
    uri: "workspace://ws/src/pipeline.ts",
    surfaceId: "surface:code-editor",
    filePath: "src/pipeline.ts",
    languageId: "typescript",
  });
  assert.equal(first.filePath, "src/pipeline.ts");
  assert.ok(first.updatedAt > 0);

  const second = kernel.publishActiveContext({
    selectionText: "export function run() {}",
    selectionRange: { startLine: 4, endLine: 9 },
  });
  assert.equal(second.filePath, "src/pipeline.ts");
  assert.equal(second.selectionRange?.startLine, 4);

  kernel.clearActiveContext();
  assert.equal(kernel.getActiveContext(), null);
  assert.equal(seen.length, 3);
  assert.equal(seen[2], null);

  unsub();
  kernel.publishActiveContext({ graphId: "g_after_unsub" });
  assert.equal(seen.length, 3);
});

test("K0 Bidirectional App Center Prefs Sync: builtin-components-prefs, WorkbenchModulesPrefs & appCenter storage", () => {
  const env = installMemoryStorage();
  try {
    let listenerCalls = 0;
    const unsub = subscribeAppCenterEnabled(() => {
      listenerCalls += 1;
    });

    // Default: all built-in apps enabled
    const initial = readAppCenterEnabledMap();
    assert.equal(initial["builtin:flow-canvas"], true);
    assert.equal(initial["builtin:terminal"], true);
    assert.equal(initial["builtin:browser"], true);
    assert.equal(initial["builtin:triggers"], true);

    // Core non-detachable app cannot be disabled
    assert.equal(toggleBuiltinAppEnabled("builtin:flow-canvas", false), true);
    assert.equal(isBuiltinAppEnabled("builtin:flow-canvas"), true);

    // Built-in component prefs 1:1 sync (app center -> builtin-components-prefs)
    toggleBuiltinAppEnabled("builtin:terminal", false);
    assert.equal(readBuiltinComponentsPrefs().terminal.enabled, false);
    assert.equal(isBuiltinAppEnabled("builtin:terminal"), false);

    toggleBuiltinAppEnabled("builtin:browser", false);
    assert.equal(readBuiltinComponentsPrefs().browser.enabled, false);

    toggleBuiltinAppEnabled("builtin:code-editor", false);
    assert.equal(readBuiltinComponentsPrefs().editor.modules.codeMarkdown, false);

    toggleBuiltinAppEnabled("builtin:excalidraw-board", false);
    assert.equal(readBuiltinComponentsPrefs().excalidraw.enabled, false);
    assert.equal(readBuiltinComponentsPrefs().editor.modules.excalidrawTab, false);

    // Reverse direction (builtin-components-prefs -> app center)
    patchBuiltinComponentsPrefs((prev) => ({
      ...prev,
      collabTable: { ...prev.collabTable, enabled: false },
    }));
    assert.equal(isBuiltinAppEnabled("builtin:data-knowledge"), false);

    // WorkbenchModulesPrefs 1:1 sync
    toggleBuiltinAppEnabled("builtin:mission-room", false);
    assert.equal(readWorkbenchModulesPrefs().showMissionRoom, false);
    assert.equal(isBuiltinAppEnabled("builtin:mission-room"), false);
    writeWorkbenchModulesPrefs({ showAssistantDock: false });
    assert.equal(isBuiltinAppEnabled("builtin:assistant-brain"), false);

    // Extra detachable apps persisted under `calcite.appCenter.enabled.v1`
    toggleBuiltinAppEnabled("builtin:triggers", false);
    toggleBuiltinAppEnabled("builtin:git-scm", false);
    assert.equal(isBuiltinAppEnabled("builtin:triggers"), false);
    assert.equal(isBuiltinAppEnabled("builtin:git-scm"), false);
    const persisted = JSON.parse(env.store.get(APP_CENTER_ENABLED_STORAGE_KEY) ?? "{}") as Record<string, boolean>;
    assert.equal(persisted["builtin:triggers"], false);
    assert.equal(persisted["builtin:git-scm"], false);
    assert.ok(listenerCalls >= 5);

    unsub();
  } finally {
    env.restore();
  }
});
