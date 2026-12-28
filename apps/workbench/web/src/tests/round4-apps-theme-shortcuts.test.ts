/**
 * Round 4 Frontend Unit & Static Contract Tests:
 * - Bug #1 (P0): UI entry path normalization (`normalizeAppUiEntry` & `normalizeCustomAppUiEntry`)
 * - Bug #3 (P1): Spec v2 Theme-Pack extraction, token sanitization, DOM injection, localStorage persistence & boot restore
 * - Bug #4, #10, #11 & Feature 1: App Studio uninstall confirm dialog, Edit Source path resolution, localized error copy, non-contradictory core badges
 * - Bug #8 (P2): Global OS clipboard/edit shortcut protection (`Mod+C/V/X/A/Z`) & cross-scope global-vs-canvas/node conflict detection
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import {
  localizeAppApiError,
  normalizeAppUiEntry,
  normalizePluginRecord,
  resolveWorkspaceAppSourcePath,
} from "../features/plugins/plugin-manager-helpers.ts";
import { applyThemeToDocument } from "../lib/appearance/apply-tokens.ts";
import { resolveTheme } from "../lib/appearance/resolver.ts";
import {
  ACTIVE_THEME_PACK_STORAGE_KEY,
  applyInstalledThemePack,
  clearActiveThemePack,
  extractInstalledThemePacks,
  readActiveThemePack,
  reapplyActiveThemePackToDocument,
  sanitizeThemePackTokens,
} from "../lib/appearance-theme.ts";
import {
  findShortcutConflicts,
  importShortcutsJson,
  isReservedCombo,
  resetAllShortcuts,
  sanitizeShortcutOverrides,
  setCustomShortcut,
} from "../lib/shortcuts-registry.ts";

const webSrc = resolve(import.meta.dirname, "..");
const readSrc = (rel: string): string => readFileSync(resolve(webSrc, rel), "utf8");

function installMockDomAndStorage(): {
  props: Map<string, string>;
  dataset: Record<string, string>;
  storage: Map<string, string>;
  restore: () => void;
} {
  const props = new Map<string, string>();
  const dataset: Record<string, string> = {};
  const storage = new Map<string, string>();
  const prevStorage = (globalThis as { localStorage?: Storage }).localStorage;
  const prevDoc = (globalThis as { document?: Document }).document;

  const mockStorage: Storage = {
    get length() { return storage.size; },
    clear() { storage.clear(); },
    getItem(k: string) { return storage.has(k) ? storage.get(k)! : null; },
    key(i: number) { return [...storage.keys()][i] ?? null; },
    removeItem(k: string) { storage.delete(k); },
    setItem(k: string, v: string) { storage.set(k, String(v)); },
  };
  const mockStyle = {
    colorScheme: "",
    setProperty(k: string, v: string) { props.set(k, v); },
    getPropertyValue(k: string) { return props.get(k) ?? ""; },
    removeProperty(k: string) { props.delete(k); return ""; },
  };
  const mockDoc = {
    documentElement: {
      style: mockStyle,
      dataset,
    },
  };

  (globalThis as { localStorage?: Storage }).localStorage = mockStorage;
  (globalThis as { document?: unknown }).document = mockDoc;

  return {
    props,
    dataset,
    storage,
    restore: () => {
      if (prevStorage === undefined) delete (globalThis as { localStorage?: Storage }).localStorage;
      else (globalThis as { localStorage?: Storage }).localStorage = prevStorage;
      if (prevDoc === undefined) delete (globalThis as { document?: Document }).document;
      else (globalThis as { document?: Document }).document = prevDoc;
    },
  };
}

describe("Round 4 · Bug #1 (App UI Entry Normalization)", () => {
  it("strips accidental leading slashes and ui/ prefix to eliminate /ui/ui/index.html 404s", () => {
    assert.equal(normalizeAppUiEntry(undefined), "index.html");
    assert.equal(normalizeAppUiEntry(""), "index.html");
    assert.equal(normalizeAppUiEntry("index.html"), "index.html");
    assert.equal(normalizeAppUiEntry("/index.html"), "index.html");
    assert.equal(normalizeAppUiEntry("ui/index.html"), "index.html");
    assert.equal(normalizeAppUiEntry("/ui/index.html"), "index.html");
    assert.equal(normalizeAppUiEntry("UI/views/dashboard.html"), "views/dashboard.html");
    assert.equal(normalizeAppUiEntry("\\ui\\sub\\app.html"), "sub/app.html");

    const surfaceSrc = readSrc("features/workbench-dock/MediaAndAppSurfaces.tsx");
    const modalSrc = readSrc("features/plugins/AppScaffoldModal.tsx");
    assert.match(surfaceSrc, /normalizeAppUiEntry\(uiEntry\)/);
    assert.match(surfaceSrc, /normalizeResolvedAppUiUrl/);
    assert.match(modalSrc, /normalizeAppUiEntry\(/);
  });
});

describe("Round 4 · Bug #3 (Spec v2 Theme-Pack Extraction, Injection, Persistence & Boot Restore)", () => {
  it("extracts Spec v2 theme packs, sanitizes CSS tokens, injects & persists live, restores across boot, and clears cleanly", () => {
    const env = installMockDomAndStorage();
    try {
      const sanitized = sanitizeThemePackTokens({
        "--bg": "#11161f",
        "--accent": "#38bdf8",
        "--evil-expr": "expression(alert(1))",
        "--evil-url": "url(https://evil.example/x.png)",
        "--evil-semi": "#fff; background: red",
        "not-a-css-var": "#123456",
      });
      assert.deepEqual(sanitized, { "--bg": "#11161f", "--accent": "#38bdf8" });

      const packs = extractInstalledThemePacks({
        ok: true,
        apps: [
          {
            manifest: {
              id: "solaris-slate",
              name: "Solaris Slate",
              version: "0.2.0",
              apiVersion: "2",
              category: "theme",
              contributes: {
                themes: [
                  {
                    id: "theme:solaris-slate",
                    name: "Solaris Slate",
                    scheme: "dark",
                    tokens: {
                      "--bg": "#11161f",
                      "--surface": "#171e2a",
                      "--surface-2": "#1e2736",
                      "--ink": "#e8edf5",
                      "--ink-muted": "#94a3b8",
                      "--accent": "#38bdf8",
                      "--accent-soft": "#163047",
                      "--border": "#2a3548",
                      "--canvas-bg": "#0d121a",
                    },
                  },
                ],
              },
            },
          },
        ],
      });
      assert.equal(packs.length, 1);
      assert.equal(packs[0]!.id, "solaris-slate");
      assert.equal(packs[0]!.appId, "solaris-slate");
      assert.equal(packs[0]!.scheme, "dark");

      // Apply base light theme first
      const baseLight = resolveTheme({ presetId: "sky-blue", schemePreference: "light" });
      applyThemeToDocument(baseLight);
      assert.equal(env.dataset.colorScheme, "light");

      // Apply installed theme pack
      const applied = applyInstalledThemePack(packs[0]!);
      assert.ok(applied);
      assert.equal(env.storage.has(ACTIVE_THEME_PACK_STORAGE_KEY), true);
      assert.equal(env.dataset.themePack, "solaris-slate");
      assert.equal(env.dataset.colorScheme, "dark");
      assert.equal(env.props.get("--bg"), "#11161f");
      assert.equal(env.props.get("--accent"), "#38bdf8");
      assert.equal(env.props.get("--canvas-bg"), "#0d121a");
      assert.equal(env.props.get("--surface-1"), "#171e2a", "bridges --surface onto --surface-1");
      assert.equal(env.props.get("--text-1"), "#e8edf5", "bridges --ink onto --text-1");
      assert.equal(readActiveThemePack()?.id, "solaris-slate");

      // Simulate cold F5 boot: clear DOM style/dataset while keeping localStorage, then run applyThemeToDocument(baseLight)
      env.props.clear();
      delete env.dataset.themePack;
      applyThemeToDocument(baseLight);
      assert.equal(env.dataset.themePack, "solaris-slate", "boot-time applyThemeToDocument must restore persisted theme pack");
      assert.equal(env.props.get("--accent"), "#38bdf8");
      assert.equal(env.props.get("--canvas-bg"), "#0d121a");
      assert.ok(reapplyActiveThemePackToDocument());

      // Clear theme pack -> removes persisted pack & restores underlying base light theme
      clearActiveThemePack();
      assert.equal(env.storage.has(ACTIVE_THEME_PACK_STORAGE_KEY), false);
      assert.equal(env.dataset.themePack, undefined);
      assert.equal(env.dataset.colorScheme, "light");
      assert.equal(env.props.get("--bg"), undefined);
      assert.equal(env.props.get("--canvas-bg"), baseLight.canvasBg);
    } finally {
      env.restore();
    }
  });

  it("wires AppearanceSettingsWorkspace and StyleVaultSection with required Spec v2 Theme Pack testids", () => {
    const ws = readSrc("components/settings/AppearanceSettingsWorkspace.tsx");
    const vault = readSrc("components/settings/StyleVaultSection.tsx");
    assert.match(ws, /fetchInstalledThemePacks/);
    assert.match(ws, /InstalledThemePacksPanel/);
    assert.match(vault, /data-testid=\{`theme-pack-card-\$\{pack\.id\}`\}/);
    assert.match(vault, /data-testid=\{`theme-pack-apply-\$\{pack\.id\}`\}/);
    assert.match(vault, /data-testid="theme-pack-clear-btn"/);
  });
});

describe("Round 4 · Bugs #4, #10, #11 & Feature 1 (App Studio Uninstall, Edit Source, Localized Copy, Clean Badges)", () => {
  it("maps raw backend error codes to clean Chinese/English copy and resolves Edit Source paths accurately", () => {
    for (const code of ["app_already_exists", "invalid_package", "invalid_pkg_zip", "forbidden", "forbidden_path", "zip_slip_rejected", "cannot_uninstall_builtin"]) {
      const zh = localizeAppApiError(code, "zh-CN");
      const en = localizeAppApiError(code, "en-US");
      assert.notEqual(zh, code, `zh-CN must localize raw error code ${code}`);
      assert.notEqual(en, code, `en-US must localize raw error code ${code}`);
    }

    assert.equal(
      resolveWorkspaceAppSourcePath({ id: "release-radar", kind: "workspace", hasSurfaceUi: true, entryUiPath: "ui/index.html" }),
      ".calcite/apps/release-radar/ui/index.html",
    );
    assert.equal(
      resolveWorkspaceAppSourcePath({ id: "solaris-slate", kind: "workspace", category: "theme", hasThemes: true }),
      ".calcite/apps/solaris-slate/calcite-app.json",
    );
    assert.equal(
      resolveWorkspaceAppSourcePath({ id: "builtin:codex-agent", kind: "builtin", hasSurfaceUi: false }),
      null,
    );
    assert.equal(
      resolveWorkspaceAppSourcePath({ id: "user-app", kind: "user", hasSurfaceUi: true }),
      null,
    );

    // Theme-pack record must not claim hasSurfaceUi even when declaring ui:surface permission
    const themeRec = normalizePluginRecord({
      source: "workspace",
      trusted: true,
      manifest: {
        id: "solaris-slate",
        name: "Solaris Slate",
        version: "0.1.0",
        apiVersion: "2",
        kind: "workspace",
        category: "theme",
        permissions: ["ui:surface"],
        contributes: { themes: [{ id: "theme:solaris-slate", name: "Solaris Slate", scheme: "dark", tokens: { "--bg": "#11161f" } }] },
      },
    });
    assert.ok(themeRec);
    assert.equal(themeRec.hasThemes, true);
    assert.equal(themeRec.hasSurfaceUi, false);
  });

  it("verifies PluginManagerPanel mounts Uninstall ConfirmDialog, Edit Source, deduplicated normalizeBaseUrl, and accurate badges", () => {
    const panel = readSrc("features/plugins/PluginManagerPanel.tsx");
    const modal = readSrc("features/plugins/AppScaffoldModal.tsx");
    assert.match(panel, /useConfirmDialog\(\)/);
    assert.match(panel, /\{uninstallConfirm\.dialog\}/);
    assert.match(panel, /data-testid=\{`plugin-uninstall-\$\{app\.id\}`\}/);
    assert.match(panel, /data-testid=\{`plugin-edit-source-\$\{app\.id\}`\}/);
    assert.match(panel, /dispatchOpenWorkspaceFile/);
    assert.match(panel, /核心能力 · 入口可调/);
    assert.match(panel, /核心内核 · 常驻/);
    assert.doesNotMatch(panel, /function normalizeBaseUrl\(/, "normalizeBaseUrl must be deduplicated into plugin-manager-helpers.ts");
    assert.doesNotMatch(modal, /function normalizeBaseUrl\(/, "normalizeBaseUrl must be deduplicated into plugin-manager-helpers.ts");
  });
});

describe("Round 4 · Bug #8 (Shortcuts Clipboard Protection & Cross-Scope Conflict Checks)", () => {
  it("blocks OS clipboard/edit combos on global scope while preserving node-scope bindings and detecting global-vs-canvas/node conflicts", () => {
    const env = installMockDomAndStorage();
    try {
      resetAllShortcuts();

      // Global scope rejects OS clipboard/edit combos
      for (const combo of ["Mod+C", "Mod+V", "Mod+X", "Mod+A", "Mod+Z"]) {
        assert.equal(isReservedCombo(combo, "global"), true, `${combo} must be reserved in global scope`);
        assert.equal(isReservedCombo(combo, "node"), false, `${combo} must remain allowed in node scope`);
        const blocked = setCustomShortcut("global.commandPalette", combo);
        assert.equal(blocked.ok, false);
        assert.equal(blocked.reason, "reserved-combo");
        // Even with overwrite flag, reserved clipboard combos cannot be forced onto global commands
        const blockedOverwrite = setCustomShortcut("global.commandPalette", combo, { resolveConflict: "overwrite" });
        assert.equal(blockedOverwrite.ok, false);
        assert.equal(blockedOverwrite.reason, "reserved-combo");
      }

      // Node scope preserves Mod+C / Mod+V / Mod+Z / Mod+A
      assert.equal(setCustomShortcut("node.copy", "Mod+C").ok, true);
      assert.equal(setCustomShortcut("node.paste", "Mod+V").ok, true);
      assert.equal(setCustomShortcut("node.undo", "Mod+Z").ok, true);

      // Sanitization & JSON import drop global clipboard overrides cleanly
      const sanitized = sanitizeShortcutOverrides({
        "global.commandPalette": "Mod+C",
        "global.toggleAssistant": "Mod+V",
        "global.toggleConsole": "Alt+Shift+J",
      });
      assert.deepEqual(sanitized, { "global.toggleConsole": "Alt+Shift+J" });

      const imported = importShortcutsJson(
        JSON.stringify({
          calciteShortcuts: 1,
          overrides: { "global.commandPalette": "Mod+X", "global.toggleSidebar": "Alt+Shift+B" },
        }),
      );
      assert.deepEqual(imported.overrides, { "global.toggleSidebar": "Alt+Shift+B" });

      resetAllShortcuts();

      // Cross-scope conflicts between global and node/canvas ARE detected
      const nodeConflict = findShortcutConflicts("global.commandPalette", "Mod+D");
      assert.equal(nodeConflict.length, 1);
      assert.equal(nodeConflict[0]!.id, "node.duplicate");

      const canvasConflict = findShortcutConflicts("global.toggleAssistant", "F");
      assert.equal(canvasConflict.length, 1);
      assert.equal(canvasConflict[0]!.id, "canvas.fitView");

      const reverseConflict = findShortcutConflicts("node.duplicate", "Mod+K");
      assert.equal(reverseConflict.length, 1);
      assert.equal(reverseConflict[0]!.id, "global.commandPalette");

      const canvasVsGlobal = findShortcutConflicts("canvas.fitView", "Mod+K");
      assert.equal(canvasVsGlobal.length, 1);
      assert.equal(canvasVsGlobal[0]!.id, "global.commandPalette");

      // Documented intentional coexistence pair (global.toggleSidebar <-> node.toggleBypass on Mod+B) remains allowed
      assert.deepEqual(findShortcutConflicts("global.toggleSidebar", "Mod+B"), []);
      assert.deepEqual(findShortcutConflicts("node.toggleBypass", "Mod+B"), []);
    } finally {
      env.restore();
    }
  });
});
