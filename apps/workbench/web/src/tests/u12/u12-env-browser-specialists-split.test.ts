/**
 * U12 前端拆分与 AG-01/AG-02/AG-06 静态门禁测试。
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

const WEB_SRC = path.resolve(import.meta.dirname, "../..");
const INLINE_STYLE_RE = /<style(?![a-zA-Z0-9_-])/g;
const AG02_HEX_RE = /#(?:ffffff|fff|000000|000|f8fafc|111111|111)(?![0-9a-fA-F])/gi;

function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (/\.(?:ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const SHELL_FILES = [
  "components/AppSpecialistsHub.tsx",
  "components/AppSpecialistOnboardingModal.tsx",
  "components/BuiltinComponentsWorkspace.tsx",
  "components/BrowserDock.tsx",
] as const;

test("U12 frontend shells and extracted feature modules satisfy AG-06 (<= 800L), AG-01 (0 <style>), AG-02 (0 hex)", () => {
  const allTargets = [
    ...SHELL_FILES.map((rel) => path.join(WEB_SRC, rel)),
    ...walkFiles(path.join(WEB_SRC, "features/app-specialists")),
    ...walkFiles(path.join(WEB_SRC, "features/browser")),
    ...walkFiles(path.join(WEB_SRC, "features/environment")),
  ];

  assert.ok(allTargets.length >= 14, `Expected >= 14 U12 frontend files, found ${allTargets.length}`);

  for (const full of allTargets) {
    const rel = path.relative(WEB_SRC, full).replace(/\\/g, "/");
    const src = readFileSync(full, "utf8");
    const lines = src.split(/\r?\n/).length;
    assert.ok(lines <= 800, `[AG-06] ${rel} has ${lines} lines (limit: 800)`);
    assert.equal(src.match(INLINE_STYLE_RE)?.length ?? 0, 0, `[AG-01] ${rel} must have 0 inline <style> tags`);
    assert.equal(src.match(AG02_HEX_RE)?.length ?? 0, 0, `[AG-02] ${rel} must have 0 hardcoded AG-02 hex colors`);
  }
});

test("app-specialists.css exists, is <= 60 KB, has 0 AG-02 hex, and is imported by hub & onboarding shells", () => {
  const cssPath = path.join(WEB_SRC, "styles/05-features/app-specialists.css");
  assert.ok(existsSync(cssPath), "styles/05-features/app-specialists.css must exist");
  const bytes = statSync(cssPath).size;
  assert.ok(bytes <= 60 * 1024, `app-specialists.css is ${bytes} bytes (limit: 61440)`);
  const css = readFileSync(cssPath, "utf8");
  assert.equal(css.match(AG02_HEX_RE)?.length ?? 0, 0, "app-specialists.css must have 0 AG-02 hex literals");

  const hubSrc = readFileSync(path.join(WEB_SRC, "components/AppSpecialistsHub.tsx"), "utf8");
  const modalSrc = readFileSync(path.join(WEB_SRC, "components/AppSpecialistOnboardingModal.tsx"), "utf8");
  assert.match(hubSrc, /import\s+["']\.\.\/styles\/05-features\/app-specialists\.css["']/);
  assert.match(modalSrc, /import\s+["']\.\.\/styles\/05-features\/app-specialists\.css["']/);
});

test("U12 shell exports and key data-testid contracts are preserved", () => {
  const hubSrc = readFileSync(path.join(WEB_SRC, "components/AppSpecialistsHub.tsx"), "utf8");
  const modalSrc = readFileSync(path.join(WEB_SRC, "components/AppSpecialistOnboardingModal.tsx"), "utf8");
  const compSrc = readFileSync(path.join(WEB_SRC, "components/BuiltinComponentsWorkspace.tsx"), "utf8");
  const browserSrc = readFileSync(path.join(WEB_SRC, "components/BrowserDock.tsx"), "utf8");

  assert.match(hubSrc, /export function AppSpecialistsHub/);
  assert.match(hubSrc, /export type \{ AppSpecialistsHubProps \}/);
  assert.match(hubSrc, /data-testid="app-specialists-hub"/);

  assert.match(modalSrc, /export function AppSpecialistOnboardingModal/);
  assert.match(modalSrc, /export interface AppSpecialistOnboardingModalProps/);
  assert.match(modalSrc, /data-testid="as-onboarding-modal"/);

  assert.match(compSrc, /export function BuiltinComponentsWorkspace/);
  assert.match(compSrc, /export interface BuiltinComponentsWorkspaceProps/);
  assert.match(compSrc, /data-testid="builtin-components-workspace"/);

  assert.match(browserSrc, /export function BrowserDock/);
  assert.match(browserSrc, /export interface BrowserDockProps/);
  assert.match(browserSrc, /export function humanizePreviewError/);
  assert.match(browserSrc, /export function normalizeBrowserUrl/);
  assert.match(browserSrc, /data-testid="browser-dock"/);
});
