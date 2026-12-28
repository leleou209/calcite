/**
 * 内置组件管理（设置 → 内置组件）单元测试与静态门禁回归测试：
 * 1. 验证纯函数偏好 store（默认值、Cookies 分区映射、字段归一化与上下界裁剪）；
 * 2. 验证 3 栏布局组件与 5 大子页完整接线（内置浏览器 / 内置电脑操控 / EL 画布 / 工作台编辑器 / 扩展预留）；
 * 3. 验证 Electron 主进程与 preload 的 `calcite:browserClearSession` 白名单 IPC；
 * 4. 静态门禁：零原生下拉框、零硬编码纯白/纯黑颜色、零 Emoji。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readWorkbenchPagesSources, readWorkbenchShellSources } from "./support/read-sources.ts";
import {
  BUILTIN_EXCALIDRAW_LIBRARIES,
  FUTURE_EXTENSION_SLOTS,
  defaultBuiltinComponentsPrefs,
  normalizeBuiltinComponentsPrefs,
  resolveBrowserPartition,
} from "../lib/builtin-components-prefs.ts";

const WEB_SRC = resolve(import.meta.dirname, "..");
const REPO_ROOT = resolve(WEB_SRC, "../../../..");

test("defaultBuiltinComponentsPrefs returns complete defaults for all 5 component domains", () => {
  const defs = defaultBuiltinComponentsPrefs();
  assert.equal(defs.schemaVersion, 1);
  assert.equal(defs.activeSubpage, "browser");
  assert.equal(defs.browser.enabled, true);
  assert.equal(defs.browser.cookiePolicy, "persistent");
  assert.equal(defs.desktop.executionVisibility, "background_preferred");
  assert.equal(defs.desktop.pauseOnUserMouseMove, true);
  assert.equal(defs.desktop.multiInstance.enabled, true);
  assert.equal(defs.desktop.multiInstance.maxConcurrentInstances, 2);
  assert.equal(defs.excalidraw.enabled, true);
  assert.equal(defs.excalidraw.defaultSaveDir, "boards");
  assert.equal(defs.excalidraw.libraries.length, BUILTIN_EXCALIDRAW_LIBRARIES.length);
  assert.equal(defs.editor.enabled, true);
  assert.equal(defs.editor.modules.codeMarkdown, true);
  assert.equal(defs.editor.modules.imageStudio, true);
  assert.equal(defs.editor.modules.mediaPlayer, true);
  assert.equal(defs.editor.modules.officePreview, true);
  assert.equal(defs.editor.modules.excalidrawTab, true);
  assert.equal(FUTURE_EXTENSION_SLOTS.length, 3);
});

test("resolveBrowserPartition maps 3 cookie policies and session reset nonce accurately", () => {
  assert.equal(
    resolveBrowserPartition({ cookiePolicy: "persistent", sessionResetNonce: 0 }),
    "persist:calcite-browser",
  );
  assert.equal(
    resolveBrowserPartition({ cookiePolicy: "persistent", sessionResetNonce: 5 }),
    "persist:calcite-browser",
  );
  assert.equal(
    resolveBrowserPartition({ cookiePolicy: "session", sessionResetNonce: 0 }),
    "calcite-browser-session",
  );
  assert.equal(
    resolveBrowserPartition({ cookiePolicy: "session", sessionResetNonce: 3 }),
    "calcite-browser-session-3",
  );
  assert.equal(
    resolveBrowserPartition({ cookiePolicy: "incognito", sessionResetNonce: 0 }),
    "calcite-browser-incognito-0",
  );
  assert.equal(
    resolveBrowserPartition({ cookiePolicy: "incognito", sessionResetNonce: 2 }),
    "calcite-browser-incognito-2",
  );
});

test("normalizeBuiltinComponentsPrefs clamps bounds and recovers cleanly from corrupted input", () => {
  const normalized = normalizeBuiltinComponentsPrefs({
    activeSubpage: "unknown-tab",
    browser: {
      enabled: false,
      cookiePolicy: "invalid-policy",
      sessionResetNonce: -4,
    },
    desktop: {
      executionVisibility: "foreground_confirm",
      multiInstance: {
        enabled: true,
        maxConcurrentInstances: 99,
        isolationMode: "virtual_desktop",
      },
    },
    excalidraw: {
      defaultSaveDir: "  custom-boards  ",
      defaultFileFormat: "obsidian_md",
      exportScale: 3,
      autoSaveIntervalSec: 999,
    },
    editor: {
      fontSize: 40,
      tabSize: 4,
      modules: { imageStudio: false },
    },
  });

  assert.equal(normalized.activeSubpage, "browser");
  assert.equal(normalized.browser.enabled, false);
  assert.equal(normalized.browser.cookiePolicy, "persistent");
  assert.equal(normalized.browser.sessionResetNonce, 0);
  assert.equal(normalized.desktop.executionVisibility, "foreground_confirm");
  assert.equal(normalized.desktop.multiInstance.maxConcurrentInstances, 6);
  assert.equal(normalized.desktop.multiInstance.isolationMode, "virtual_desktop");
  assert.equal(normalized.excalidraw.defaultSaveDir, "custom-boards");
  assert.equal(normalized.excalidraw.defaultFileFormat, "obsidian_md");
  assert.equal(normalized.excalidraw.exportScale, 3);
  assert.equal(normalized.excalidraw.autoSaveIntervalSec, 300);
  assert.equal(normalized.editor.fontSize, 20);
  assert.equal(normalized.editor.tabSize, 4);
  assert.equal(normalized.editor.modules.imageStudio, false);
  assert.equal(normalized.editor.modules.codeMarkdown, true);
});

test("BuiltinComponentsWorkspace and Settings wiring satisfy UI engineering gates", () => {
  const workspaceSrc = readFileSync(resolve(WEB_SRC, "components/BuiltinComponentsWorkspace.tsx"), "utf8");
  const pagesSrc = readWorkbenchPagesSources();
  const browserSrc = readFileSync(resolve(WEB_SRC, "components/BrowserDock.tsx"), "utf8");
  const shellSrc = readWorkbenchShellSources();
  const desktopMainSrc = readFileSync(resolve(REPO_ROOT, "apps/desktop/src/main.ts"), "utf8");
  const desktopPreloadSrc = readFileSync(resolve(REPO_ROOT, "apps/desktop/src/preload.ts"), "utf8");

  // 1. Settings 4th tab wired
  assert.match(pagesSrc, /data-testid="settings-tab-components"/);
  assert.match(pagesSrc, /<BuiltinComponentsWorkspace/);

  // 2. All 5 component subpages present in BuiltinComponentsWorkspace
  for (const id of ["browser", "desktop", "excalidraw", "editor", "extensions"]) {
    assert.match(workspaceSrc, new RegExp(`data-testid="comp-panel-${id}-main"`));
  }

  // 3. BrowserDock uses dynamic resolveBrowserPartition and enabled guard
  assert.match(browserSrc, /resolveBrowserPartition/);
  assert.match(browserSrc, /data-testid="browser-dock-disabled"/);

  // 4. Shell exposes single disclosure menu for secondary workbench tools (Editor elevated to left-rail-editor)
  const sidebarSrc = readFileSync(resolve(REPO_ROOT, "apps/workbench/web/src/components/LeftWorkspaceSidebar.tsx"), "utf8");
  assert.match(sidebarSrc, /compPrefs\.editor\.enabled/);
  assert.match(sidebarSrc, /data-testid="left-rail-editor"/);
  assert.match(shellSrc, /compPrefs\.browser\.enabled/);
  assert.match(shellSrc, /data-testid="topbar-builtin-menu-btn"/);
  assert.doesNotMatch(shellSrc, /testId:\s*"topbar-editor-btn"/);

  // 5. Electron IPC for clearing browser session cookies wired in both main & preload
  assert.match(desktopMainSrc, /calcite:browserClearSession/);
  assert.match(desktopPreloadSrc, /clearBrowserSessionData/);

  // 6. Strict static gates on BuiltinComponentsWorkspace: zero native select, zero hardcoded white/black hex, zero emoji
  assert.doesNotMatch(workspaceSrc, /<select[\s>]/i);
  assert.doesNotMatch(workspaceSrc, /#(?:fff|ffffff|000|000000)\b/i);
  assert.doesNotMatch(workspaceSrc, /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
});
