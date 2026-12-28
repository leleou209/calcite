/** Wave 9 · 前端与桌面加固单测：零过期媒体 URL、桌面稳定端口与偏好持久化、ComfyUI 多根资源树、顶栏菜单去重与 CodeMirror 懒拆包。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import {
  readKnowledgeAndResourcesUnitSources,
  readWorkbenchPagesSources,
  readWorkbenchShellSources,
} from "./support/read-sources.ts";
import { buildMountRawUrl } from "../api/daemon-client.ts";
import { toMountUri } from "../lib/desktop-bridge.ts";

import { resolve } from "node:path";
const webRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(webRoot, "../../../..");
const read = (rel: string): string => readFileSync(resolve(webRoot, rel), "utf8");

test("W9-1 buildMountRawUrl 支持桌面端无 ticket 固定缓存 URL 且允许 @workspace 浏览", () => {
  const desktopUrl = buildMountRawUrl("http://127.0.0.1:19421", "screenshots", "屏幕截图 2026-11-29 191003.png");
  assert.equal(
    desktopUrl,
    "http://127.0.0.1:19421/api/mounts/screenshots/raw/%E5%B1%8F%E5%B9%95%E6%88%AA%E5%9B%BE%202026-11-29%20191003.png",
  );
  assert.doesNotMatch(desktopUrl, /\?ticket=/, "桌面端不得附加短期 ticket");

  const wsUrl = buildMountRawUrl("http://127.0.0.1:19421", "workspace", "docs/readme.md");
  assert.equal(wsUrl, "http://127.0.0.1:19421/api/mounts/workspace/raw/docs/readme.md");
  assert.equal(toMountUri("workspace", "docs/readme.md"), "mount://workspace/docs/readme.md");
});

test("W9-1 / W9-2 Electron 主进程透明注头 + 稳定首选端口 19421 + 偏好文件持久化", () => {
  const main = readFileSync(resolve(repoRoot, "apps/desktop/src/main.ts"), "utf8");
  assert.match(main, /session\.defaultSession\.webRequest\.onBeforeSendHeaders/);
  assert.match(main, /headers\.Authorization = `Bearer \$\{connection\.token\}`/);
  assert.match(main, /PREFERRED_DESKTOP_PORT = 19421/);
  assert.match(main, /workbench-prefs\.json/);
  assert.match(main, /calcite:readPrefs/);
  assert.match(main, /calcite:writePref/);

  const preload = readFileSync(resolve(repoRoot, "apps/desktop/src/preload.ts"), "utf8");
  assert.match(preload, /readPrefs/);
  assert.match(preload, /writePref/);
});

test("W9-3 ComfyUI + VS Code 多根折叠目录树 / 媒体网格面包屑 / 含子目录开关 / 过滤系统垃圾文件", () => {
  const drawer = readKnowledgeAndResourcesUnitSources();
  assert.match(drawer, /data-testid="resource-multi-tree"/);
  assert.match(drawer, /data-testid="resource-filter-bar"/);
  assert.match(drawer, /data-testid="resource-sort-btn"/);
  assert.match(drawer, /data-testid="media-breadcrumb"/);
  assert.match(drawer, /data-testid="media-include-subdirs"/);
  assert.match(drawer, /isDesktopApp\(\)/);

  const registry = readFileSync(resolve(repoRoot, "apps/daemon/src/mount-registry.ts"), "utf8");
  assert.match(registry, /desktop\.ini/);
  assert.match(registry, /thumbs\.db/);
  assert.match(registry, /\.ds_store/);
  assert.match(registry, /assertSafeBrowseAlias/);
});

test("W9-4 / W9-5 顶栏 ⋯ 零重复项 + 产物页零 Daemon 残字 + 删除死代码 GraphCanvas + CodeMirror 懒加载", () => {
  const shell = readWorkbenchShellSources();
  const extraBlock = shell.slice(shell.indexOf("const EXTRA_PAGES"), shell.indexOf("const NARROW_OVERFLOW_PAGES"));
  assert.doesNotMatch(extraBlock, /label:\s*"图库"/, "桌面 ⋯ 菜单不得重复列出顶栏已有的图库");
  assert.doesNotMatch(extraBlock, /label:\s*"运行历史"/, "桌面 ⋯ 菜单不得重复列出顶栏已有的运行历史");
  assert.doesNotMatch(extraBlock, /label:\s*"产物库"/, "桌面 ⋯ 菜单不得重复列出顶栏已有的产物库");
  assert.doesNotMatch(extraBlock, /label:\s*"实时画布"/, "桌面 ⋯ 菜单不得保留与画布重合的实时画布");

  const pages = readWorkbenchPagesSources();
  assert.doesNotMatch(pages, /老 Daemon 或该节点未记录/);
  assert.doesNotMatch(pages, /老 Daemon 未实现 run\.tools/);

  assert.equal(existsSync(resolve(webRoot, "components/GraphCanvas.tsx")), false, "废弃的旧 SVG GraphCanvas.tsx 应已清除");

  const app = readWorkbenchShellSources();
  assert.match(app, /lazy\(\(\) =>\s*import\("\.\.?\/components\/WorkbenchEditorModal\.tsx"\)/);
  assert.match(app, /hydrateDesktopPrefs\(\)/);
});
