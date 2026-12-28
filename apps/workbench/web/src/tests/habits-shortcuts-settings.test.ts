/**
 * Unit & Static Standards Tests for Habits & Keyboard Shortcuts Settings Page + Unified Shortcuts Registry.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import {
  SHORTCUT_CATALOG,
  SHORTCUTS_STORAGE_KEY,
  eventToCombo,
  exportShortcutsJson,
  findShortcutConflicts,
  formatComboLabel,
  formatComboTokens,
  getEffectiveBinding,
  importShortcutsJson,
  isReservedCombo,
  isShortcutCustomized,
  matchesShortcut,
  normalizeCombo,
  readShortcutOverrides,
  resetAllShortcuts,
  resetShortcut,
  setCustomShortcut,
} from "../lib/shortcuts-registry.ts";

const webSrc = resolve(import.meta.dirname, "..");
const readSrc = (rel: string): string => readFileSync(resolve(webSrc, rel), "utf8");

function installMemoryStorage(): { store: Map<string, string>; restore: () => void } {
  const store = new Map<string, string>();
  const prev = (globalThis as { localStorage?: Storage }).localStorage;
  const mockStorage: Storage = {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
  (globalThis as { localStorage?: Storage }).localStorage = mockStorage;
  return {
    store,
    restore: () => {
      if (prev === undefined) delete (globalThis as { localStorage?: Storage }).localStorage;
      else (globalThis as { localStorage?: Storage }).localStorage = prev;
    },
  };
}

test("1. Shortcut catalog completeness: covers Global / Canvas / Node Edit with unique IDs & bilingual labels", () => {
  assert.ok(SHORTCUT_CATALOG.length >= 22, `Expected >= 22 shortcuts, got ${SHORTCUT_CATALOG.length}`);
  const ids = SHORTCUT_CATALOG.map((item) => item.id);
  assert.equal(new Set(ids).size, ids.length, "Shortcut IDs must be unique");

  const globalItems = SHORTCUT_CATALOG.filter((i) => i.scope === "global");
  const canvasItems = SHORTCUT_CATALOG.filter((i) => i.scope === "canvas");
  const nodeItems = SHORTCUT_CATALOG.filter((i) => i.scope === "node");
  assert.ok(globalItems.length >= 8, "Global scope must include >= 8 actions");
  assert.ok(canvasItems.length >= 6, "Canvas scope must include >= 6 actions");
  assert.ok(nodeItems.length >= 9, "Node Edit scope must include >= 9 actions");

  for (const item of SHORTCUT_CATALOG) {
    assert.ok(item.labelZh.trim().length > 0, `${item.id} missing labelZh`);
    assert.ok(item.labelEn.trim().length > 0, `${item.id} missing labelEn`);
    assert.ok(item.defaultCombo.trim().length > 0, `${item.id} missing defaultCombo`);
  }
});

test("2. Combo normalization, eventToCombo, formatting & IME rejection", () => {
  assert.equal(normalizeCombo("ctrl+k"), "Mod+K");
  assert.equal(normalizeCombo("Cmd+Shift+z"), "Mod+Shift+Z");
  assert.equal(normalizeCombo("mod++"), "Mod++");
  assert.equal(eventToCombo({ key: "k", ctrlKey: true }), "Mod+K");
  assert.equal(eventToCombo({ key: "?", shiftKey: true }), "?");
  assert.equal(eventToCombo({ key: "Control", ctrlKey: true }), null, "Bare modifier must return null");
  assert.equal(eventToCombo({ key: "k", ctrlKey: true, isComposing: true }), null, "IME composing must return null");
  assert.equal(eventToCombo({ key: "k", ctrlKey: true, keyCode: 229 }), null, "IME keyCode 229 must return null");

  assert.deepEqual(formatComboTokens("Mod+Shift+Z", "other"), ["Ctrl", "Shift", "Z"]);
  assert.deepEqual(formatComboTokens("Mod+K", "mac"), ["Cmd", "K"]);
  assert.equal(formatComboLabel("Mod+,", "other"), "Ctrl+,");
  assert.equal(isReservedCombo("Mod+W"), true);
  assert.equal(isReservedCombo("Alt+F4"), true);
  assert.equal(isReservedCombo("Mod+K"), false);
});

test("3. matchesShortcut honors default combos, alt defaults, IME guard, and custom overrides", () => {
  const { restore } = installMemoryStorage();
  try {
    // Defaults + alt defaults
    assert.equal(matchesShortcut({ key: "k", ctrlKey: true }, "global.commandPalette"), true);
    assert.equal(matchesShortcut({ key: "k", metaKey: true }, "global.commandPalette"), true);
    assert.equal(matchesShortcut({ key: "f" }, "canvas.fitView"), true);
    assert.equal(matchesShortcut({ key: "0", ctrlKey: true }, "canvas.fitView"), true);
    assert.equal(matchesShortcut({ key: "z", ctrlKey: true, shiftKey: true }, "node.redo"), true);
    assert.equal(matchesShortcut({ key: "y", ctrlKey: true }, "node.redo"), true);
    assert.equal(matchesShortcut({ key: "?", shiftKey: true }, "canvas.toggleHelp"), true);
    assert.equal(matchesShortcut({ key: "/", shiftKey: true }, "canvas.toggleHelp"), true);
    assert.equal(matchesShortcut({ key: "Delete" }, "node.delete"), true);
    assert.equal(matchesShortcut({ key: "Backspace" }, "node.delete"), true);

    // IME rejection
    assert.equal(matchesShortcut({ key: "k", ctrlKey: true, isComposing: true }, "global.commandPalette"), false);
    assert.equal(matchesShortcut({ key: "k", ctrlKey: true, keyCode: 229 }, "global.commandPalette"), false);

    // Custom override replaces default + alt default
    const res = setCustomShortcut("canvas.fitView", "Alt+F");
    assert.equal(res.ok, true);
    assert.equal(isShortcutCustomized("canvas.fitView"), true);
    assert.equal(getEffectiveBinding("canvas.fitView"), "Alt+F");
    assert.equal(matchesShortcut({ key: "f", altKey: true }, "canvas.fitView"), true);
    assert.equal(matchesShortcut({ key: "f" }, "canvas.fitView"), false);
    assert.equal(matchesShortcut({ key: "0", ctrlKey: true }, "canvas.fitView"), false);
  } finally {
    restore();
  }
});

test("4. Same-scope conflict detection, cross-scope coexistence, overwrite & reset", () => {
  const { store, restore } = installMemoryStorage();
  try {
    // Cross-scope Mod+B (global.toggleSidebar vs node.toggleBypass) must NOT conflict
    assert.deepEqual(findShortcutConflicts("global.toggleSidebar", "Mod+B"), []);
    assert.deepEqual(findShortcutConflicts("node.toggleBypass", "Mod+B"), []);

    // Same-scope conflict: binding global.toggleAssistant to Mod+E conflicts with global.toggleEditor
    const conflicts = findShortcutConflicts("global.toggleAssistant", "Mod+E");
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0]!.id, "global.toggleEditor");

    // Default mode rejects conflict
    const blocked = setCustomShortcut("global.toggleAssistant", "Mod+E");
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, "conflict");

    // Reserved OS combo is blocked
    const reserved = setCustomShortcut("global.toggleAssistant", "Mod+W");
    assert.equal(reserved.ok, false);
    assert.equal(reserved.reason, "reserved-combo");

    // Non-editable action is rejected
    const fixed = setCustomShortcut("canvas.cancel", "Alt+X");
    assert.equal(fixed.ok, false);
    assert.equal(fixed.reason, "not-editable");

    // Overwrite mode binds target and unbinds displaced default binding
    const overwritten = setCustomShortcut("global.toggleAssistant", "Mod+E", { resolveConflict: "overwrite" });
    assert.equal(overwritten.ok, true);
    assert.equal(getEffectiveBinding("global.toggleAssistant"), "Mod+E");
    assert.equal(getEffectiveBinding("global.toggleEditor"), "");
    assert.equal(matchesShortcut({ key: "e", ctrlKey: true }, "global.toggleAssistant"), true);
    assert.equal(matchesShortcut({ key: "e", ctrlKey: true }, "global.toggleEditor"), false);
    assert.ok(store.has(SHORTCUTS_STORAGE_KEY), "Overrides must persist to localStorage");

    // Reset single action
    resetShortcut("global.toggleEditor");
    assert.equal(getEffectiveBinding("global.toggleEditor"), "Mod+E");
    assert.equal(isShortcutCustomized("global.toggleEditor"), false);

    // Reset all clears storage
    resetAllShortcuts();
    assert.deepEqual(readShortcutOverrides(), {});
    assert.equal(store.has(SHORTCUTS_STORAGE_KEY), false);
  } finally {
    restore();
  }
});

test("5. Export & Import JSON round-trip with sanitization", () => {
  const { restore } = installMemoryStorage();
  try {
    setCustomShortcut("global.toggleAssistant", "Alt+A");
    setCustomShortcut("node.rotatePorts", "Shift+R");
    const exported = exportShortcutsJson();

    resetAllShortcuts();
    assert.deepEqual(readShortcutOverrides(), {});

    const imported = importShortcutsJson(exported);
    assert.equal(imported.importedCount, 2);
    assert.equal(getEffectiveBinding("global.toggleAssistant"), "Alt+A");
    assert.equal(getEffectiveBinding("node.rotatePorts"), "Shift+R");

    // Reserved or unknown entries in imported JSON are sanitized away safely
    const dirty = JSON.stringify({
      calciteShortcuts: 1,
      overrides: {
        "global.toggleEditor": "Mod+W",
        "canvas.cancel": "Alt+C",
        "global.openSettings": "Alt+,",
        "unknown.action": "Mod+P",
      },
    });
    const cleaned = importShortcutsJson(dirty);
    assert.equal(cleaned.importedCount, 1);
    assert.equal(getEffectiveBinding("global.openSettings"), "Alt+,");
    assert.equal(getEffectiveBinding("global.toggleEditor"), "Mod+E");

    assert.throws(() => importShortcutsJson("not-valid-json"));
    assert.throws(() => importShortcutsJson("[]"));
  } finally {
    restore();
  }
});

test("6. Static Settings Page Standards & Wiring Gates for Habits & Shortcuts", () => {
  const workspace = readSrc("components/settings/HabitsShortcutsWorkspace.tsx");
  const habitsSec = readSrc("components/settings/HabitsLanguageSection.tsx");
  const settingsPage = readSrc("features/graphs/SettingsWorkspacePages.tsx");
  const hotkeys = readSrc("shell/useWorkbenchModalsAndHotkeys.ts");
  const canvasShortcuts = readSrc("units/canvas/interaction/canvas-shortcuts.ts");
  const overlays = readSrc("units/canvas/view/CanvasContextOverlays.tsx");
  const css = readSrc("styles/habits-shortcuts.css");

  // Strict SettingsSubnavLayout compliance + 2 subpages
  assert.match(workspace, /<SettingsSubnavLayout/);
  assert.match(workspace, /id:\s*"habits"/);
  assert.match(workspace, /id:\s*"shortcuts"/);
  assert.match(workspace, /habits-shortcuts\.css/);

  // useConfirmDialog mounted in JSX, zero window.confirm/alert/prompt, zero native <select>
  assert.match(workspace, /useConfirmDialog\(\)/);
  assert.match(workspace, /\{confirmDialog\.dialog\}/);
  for (const [name, src] of [
    ["HabitsShortcutsWorkspace.tsx", workspace],
    ["HabitsLanguageSection.tsx", habitsSec],
  ] as const) {
    assert.doesNotMatch(src, /<select[\s>]/i, `${name} must not use native <select>`);
    assert.doesNotMatch(src, /\bwindow\.(confirm|alert|prompt)\b/, `${name} must not use native browser dialogs`);
    assert.doesNotMatch(src, /#(?:fff|ffffff|000|000000)\b/i, `${name} must not hardcode pure white/black hex`);
  }

  // Accessible semantic table + IME guard
  assert.match(workspace, /<table\b/);
  assert.match(workspace, /<thead\b/);
  assert.match(workspace, /<th\s+scope="col"/);
  assert.match(workspace, /nativeEvent\.isComposing/);
  assert.match(workspace, /keyCode\s*===\s*229/);

  // HabitsLanguageSection keeps required testIds & real wired controls
  assert.match(habitsSec, /testId="settings-wheel-mode"/);
  assert.match(habitsSec, /locale-btn-\$\{opt\.id\}/);
  assert.match(habitsSec, /patchThemePrefs/);
  assert.match(habitsSec, /snapToBackdropGrid/);
  assert.match(habitsSec, /motionLevel/);

  // 7th top-level Settings tab wired
  assert.match(settingsPage, /data-testid="settings-tab-habits"/);
  assert.match(settingsPage, /<HabitsShortcutsWorkspace/);

  // Consumers wired to unified shortcuts registry
  assert.match(hotkeys, /matchesShortcut\(event,\s*"global\.toggleAssistant"\)/);
  assert.match(hotkeys, /matchesShortcut\(event,\s*"global\.toggleConsole"\)/);
  assert.match(canvasShortcuts, /matchesShortcut\(event,\s*"global\.commandPalette"\)/);
  assert.match(canvasShortcuts, /matchesShortcut\(event,\s*"node\.toggleBypass"\)/);
  assert.match(overlays, /useShortcutsRegistry\(\)/);
  assert.match(overlays, /data-testid="canvas-shortcuts-customize-btn"/);

  // CSS hygiene: no unguarded .field input
  assert.doesNotMatch(css, /\.field\s+input(?!:not\(\[type="checkbox"\]\))/);
});
