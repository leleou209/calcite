import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { applyThemeToDocument } from "../lib/appearance/apply-tokens.ts";
import { resolveTheme } from "../lib/appearance/resolver.ts";

const WORKBENCH_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const REPO_ROOT = resolve(WORKBENCH_ROOT, "..", "..");

function readWorkbench(rel: string): string {
  return readFileSync(resolve(WORKBENCH_ROOT, rel), "utf8");
}

test("1. IME-safe Enter 门禁：全站 18 个输入框组件均校验 isComposing 与 keyCode === 229", () => {
  const hardenedFiles = [
    "web/src/components/annotations/SelectionCardsBar.tsx",
    "web/src/components/CollabTableModal.tsx",
    "web/src/components/CollectionEditorModal.tsx",
    "web/src/components/settings/LiveAppearancePreview.tsx",
    "web/src/components/Shell.tsx",
    "web/src/components/WiringFlowNodes.tsx",
    "web/src/features/app-specialists/HubBottomComposer.tsx",
    "web/src/features/app-specialists/HubHudAndCanvas.tsx",
    "web/src/features/assistant/AssistantMediaPicker.tsx",
    "web/src/features/editors/focus/FocusConfigColumn.tsx",
    "web/src/features/graphs/GraphVersionsPage.tsx",
    "web/src/features/graphs/StudioGalleryPage.tsx",
    "web/src/features/models/AddProviderModal.tsx",
    "web/src/features/resources/ResourceMountForms.tsx",
    "web/src/units/canvas/view/canvas-nodes-and-edges.tsx",
    "web/src/units/inspector/sections/NodeBundleAndWiringEditors.tsx",
    "web/src/units/inspector/sections/NodeSourceEditor.tsx",
    "web/src/units/node/node-card-controls.tsx",
  ];
  for (const rel of hardenedFiles) {
    const src = readWorkbench(rel);
    assert.match(src, /nativeEvent\.isComposing/, `${rel} 必须检查 nativeEvent.isComposing`);
    assert.match(src, /keyCode\s*(?:===|!==)\s*229/, `${rel} 必须检查 keyCode 229（兼容 Safari/WebKit 乱序）`);
  }
});

test("2. 现代 Web 基线门禁：color-scheme meta、accent-color、scrollbar-width、field-sizing 与 content-visibility", () => {
  const html = readWorkbench("web/index.html");
  assert.match(html, /<meta\s+name="color-scheme"\s+content="light dark"\s*\/?>/);

  const tokensCss = readWorkbench("web/src/styles/00-tokens.css");
  assert.match(tokensCss, /color-scheme:\s*light;/);
  assert.match(tokensCss, /accent-color:\s*var\(--accent-solid\);/);
  assert.match(tokensCss, /--accent:\s*var\(--theme-accent/);

  const darkCss = readWorkbench("web/src/styles/05-features/models-and-settings.css");
  assert.match(darkCss, /color-scheme:\s*dark;/);
  assert.match(darkCss, /accent-color:\s*var\(--accent-solid\);/);

  const shellCss = readWorkbench("web/src/styles/03-shell-and-navigation.css");
  assert.match(shellCss, /\.tb-center\s*\{[^}]*scrollbar-width:\s*none;/);

  const assistantCss = readWorkbench("web/src/styles/05-features/assistant-and-modals.css");
  assert.match(assistantCss, /\.composer-box textarea\s*\{[^}]*field-sizing:\s*content;/);

  const pfCss = readWorkbench("web/src/styles/05-features/prefab-factory-view.css");
  assert.match(pfCss, /\.pf-asset-item\s*\{[^}]*content-visibility:\s*auto;/);
  assert.match(pfCss, /\.pf-asset-item\s*\{[^}]*contain-intrinsic-size:/);
  assert.doesNotMatch(pfCss, /\.pf-drop-overlay\s*\{[^}]*#2563EB/i, "预制件拖放提示禁止硬编码钴蓝");

  const kbCss = readWorkbench("web/src/styles/05-features/knowledge-library.css");
  assert.match(kbCss, /\.kb-book-card\s*\{[^}]*content-visibility:\s*auto;/);
  assert.match(kbCss, /\.kb-book-card\s*\{[^}]*contain-intrinsic-size:/);
});

test("3. 主题派生统一性：applyThemeToDocument 同步 --accent 与全套 --accent-* 语义令牌", () => {
  const vars = new Map<string, string>();
  const dataset: Record<string, string> = {};
  const style = {
    colorScheme: "",
    setProperty: (k: string, v: string) => {
      vars.set(k, v);
    },
  };
  const prevDoc = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = {
    documentElement: { dataset, style },
  };
  try {
    const amberDark = resolveTheme({
      presetId: "warm-obsidian",
      schemePreference: "dark",
      palette: { accentColor: "#F59E0B" },
    });
    applyThemeToDocument(amberDark);
    assert.equal(style.colorScheme, "dark");
    assert.equal(vars.get("--theme-accent"), "#F59E0B");
    assert.equal(vars.get("--accent"), "#F59E0B");
    assert.equal(vars.get("--accent-solid"), "#F59E0B");
    assert.ok(vars.get("--accent-on-solid"), "应自动派生高对比前景色");
    assert.ok(vars.get("--accent-soft")?.includes("#F59E0B"));
    assert.ok(vars.get("--accent-border")?.includes("#F59E0B"));
    assert.ok(vars.get("--accent-ink")?.includes("#F59E0B"));
    assert.ok(vars.get("--accent-glow"));
  } finally {
    if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = prevDoc;
  }
});

test("4. Daemon 静态 HTML 安全响应头：强制严格 CSP（无 unsafe-eval）+ nosniff + DENY", () => {
  const serverSrc = readFileSync(resolve(REPO_ROOT, "apps/daemon/src/server.ts"), "utf8");
  assert.match(serverSrc, /"x-content-type-options":\s*"nosniff"/);
  assert.match(serverSrc, /"referrer-policy":\s*"strict-origin-when-cross-origin"/);
  assert.match(serverSrc, /"x-frame-options"\]\s*=\s*"DENY"/);
  assert.match(serverSrc, /"content-security-policy"/);
  assert.match(serverSrc, /"script-src 'self'"/);
  assert.match(serverSrc, /"object-src 'none'"/);
  assert.match(serverSrc, /"frame-ancestors 'none'"/);
  assert.doesNotMatch(serverSrc, /unsafe-eval/i, "CSP 严禁放行 unsafe-eval");
});
