/**
 * 内置浏览器体验升级回归测试与静态门禁：
 * 1. Omnibox 智能识别（网址 vs 搜索引擎）与自定义引擎模板校验；
 * 2. 全局网页收藏夹与最近访问历史纯函数 CRUD / 去重 / 排序；
 * 3. 多标签页状态管理与 Omnibox 联想排序；
 * 4. 静态门禁：inline 满宽修复、多标签、target="_blank" 拦截、新标签页与引擎设置接线。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readWorkbenchStylesBundle } from "./support/read-sources.ts";
import { resolve } from "node:path";
import {
  BROWSER_SEARCH_ENGINES,
  buildOmniboxSuggestions,
  buildSearchUrl,
  closeBrowserTabInList,
  createBrowserTab,
  findBookmarkByUrl,
  formatRelativeVisitTime,
  isLikelyUrlInput,
  isValidCustomSearchTemplate,
  recordHistoryVisit,
  removeBookmarkById,
  removeHistoryEntryById,
  resolveOmniboxInput,
  resolveSearchEngine,
  toggleBookmarkPinned,
  upsertBookmark,
} from "../lib/browser-state-store.ts";
import { defaultBuiltinComponentsPrefs, normalizeBuiltinComponentsPrefs } from "../lib/builtin-components-prefs.ts";

const WEB_SRC = resolve(import.meta.dirname, "..");
const REPO_ROOT = resolve(WEB_SRC, "../../../..");

test("1. Omnibox 智能识别：准确区分网址与关键词，并按默认或自定义引擎生成搜索链接", () => {
  assert.equal(isLikelyUrlInput("https://github.com/calcite"), true);
  assert.equal(isLikelyUrlInput("localhost:3000/dashboard"), true);
  assert.equal(isLikelyUrlInput("127.0.0.1:8080"), true);
  assert.equal(isLikelyUrlInput("docs.python.org/3/"), true);
  assert.equal(isLikelyUrlInput("方解石 浏览器设计"), false);
  assert.equal(isLikelyUrlInput("react hooks"), false);
  assert.equal(isLikelyUrlInput("3.14"), false);

  // 空串 / about:blank -> 起始页
  assert.deepEqual(resolveOmniboxInput(""), { kind: "blank", url: "" });
  assert.deepEqual(resolveOmniboxInput("about:blank"), { kind: "blank", url: "" });

  // 域名与本地地址
  assert.deepEqual(resolveOmniboxInput("github.com/trending"), {
    kind: "url",
    url: "https://github.com/trending",
  });
  assert.deepEqual(resolveOmniboxInput("localhost:5173"), {
    kind: "url",
    url: "http://localhost:5173",
  });

  // 关键词搜索
  const bingRes = resolveOmniboxInput("方解石 工作流", { searchEngineId: "bing" });
  assert.equal(bingRes.kind, "search");
  assert.equal(bingRes.engineId, "bing");
  assert.match(bingRes.url, /^https:\/\/www\.bing\.com\/search\?q=/);

  const baiduUrl = buildSearchUrl("Electron webview", { searchEngineId: "baidu" });
  assert.equal(baiduUrl, "https://www.baidu.com/s?wd=Electron%20webview");

  // 自定义引擎校验与非法回退
  assert.equal(isValidCustomSearchTemplate("https://kagi.com/search?q=%s"), true);
  assert.equal(isValidCustomSearchTemplate("javascript:alert(%s)"), false);
  assert.equal(isValidCustomSearchTemplate("https://kagi.com/search"), false);

  const customEngine = resolveSearchEngine({
    searchEngineId: "custom",
    customSearchUrlTemplate: "https://kagi.com/search?q=%s",
  });
  assert.equal(customEngine.id, "custom");
  assert.equal(
    buildSearchUrl("calcite", { searchEngineId: "custom", customSearchUrlTemplate: "https://kagi.com/search?q=%s" }),
    "https://kagi.com/search?q=calcite",
  );

  // 非法自定义模板回退 Bing
  const fallback = resolveSearchEngine({ searchEngineId: "custom", customSearchUrlTemplate: "invalid" });
  assert.equal(fallback.id, "bing");
  assert.ok(BROWSER_SEARCH_ENGINES.length >= 5);
});

test("2. 全局网页收藏夹与最近访问记录：去重、更新、置顶、排序与清空", () => {
  let bms = upsertBookmark([], { url: "https://github.com", title: "GitHub", folder: "开发", pinned: true }, 1000);
  assert.equal(bms.length, 1);
  assert.equal(findBookmarkByUrl(bms, "https://github.com/")?.title, "GitHub");

  // 同 URL 更新而非重复插入
  bms = upsertBookmark(bms, { url: "https://github.com/", title: "GitHub Home", folder: "常用" }, 2000);
  assert.equal(bms.length, 1);
  assert.equal(bms[0]!.title, "GitHub Home");
  assert.equal(bms[0]!.folder, "常用");

  bms = toggleBookmarkPinned(bms, bms[0]!.id, 3000);
  assert.equal(bms[0]!.pinned, false);

  bms = removeBookmarkById(bms, bms[0]!.id);
  assert.equal(bms.length, 0);

  // 最近访问历史去重与计数递增、按最近访问时间倒序
  let hist = recordHistoryVisit([], { url: "https://a.example.com", title: "Page A" }, 1000);
  hist = recordHistoryVisit(hist, { url: "https://b.example.com", title: "Page B" }, 2000);
  hist = recordHistoryVisit(hist, { url: "https://a.example.com", title: "Page A Updated" }, 3000);
  assert.equal(hist.length, 2);
  assert.equal(hist[0]!.url, "https://a.example.com/");
  assert.equal(hist[0]!.title, "Page A Updated");
  assert.equal(hist[0]!.visitCount, 2);

  hist = removeHistoryEntryById(hist, hist[0]!.id);
  assert.equal(hist.length, 1);
  assert.equal(formatRelativeVisitTime(1000, "zh-CN", 25_000), "刚刚");
  assert.equal(formatRelativeVisitTime(0, "en-US", 5 * 60 * 1000), "5m ago");
});

test("3. 多标签页管理与 Omnibox 联想排序", () => {
  const t1 = createBrowserTab("https://a.example.com", "A");
  const t2 = createBrowserTab("https://b.example.com", "B");
  const t3 = createBrowserTab("");
  assert.equal(t3.url, "");

  // 关闭当前激活标签时切到相邻标签
  const closedMiddle = closeBrowserTabInList([t1, t2, t3], t2.id, t2.id);
  assert.equal(closedMiddle.tabs.length, 2);
  assert.equal(closedMiddle.activeTabId, t3.id);

  // 关闭最后一个标签时重置为空白起始页而非空列表
  const closedLast = closeBrowserTabInList([t1], t1.id, t1.id);
  assert.equal(closedLast.tabs.length, 1);
  assert.equal(closedLast.tabs[0]!.url, "");

  // Omnibox 联想同时合并直达/搜索 + 收藏夹 + 历史
  const bms = upsertBookmark([], { url: "https://docs.example.com", title: "Calcite Docs", folder: "文档" }, 1000);
  const hist = recordHistoryVisit([], { url: "https://blog.example.com", title: "Calcite Release" }, 2000);
  const suggestions = buildOmniboxSuggestions("calcite", bms, hist, { searchEngineId: "bing" }, "zh-CN");
  assert.equal(suggestions[0]!.kind, "search");
  assert.equal(suggestions[1]!.kind, "bookmark");
  assert.equal(suggestions[2]!.kind, "history");
});

test("4. BuiltinComponentsPrefs 默认值与归一化兼容新浏览器字段", () => {
  const defs = defaultBuiltinComponentsPrefs();
  assert.equal(defs.browser.searchEngineId, "bing");
  assert.equal(defs.browser.customSearchUrlTemplate, "");
  assert.equal(defs.browser.showBookmarksBar, true);

  const normalized = normalizeBuiltinComponentsPrefs({
    browser: {
      searchEngineId: "google",
      customSearchUrlTemplate: "  https://search.example.com/?q=%s  ",
      showBookmarksBar: false,
    },
  });
  assert.equal(normalized.browser.searchEngineId, "google");
  assert.equal(normalized.browser.customSearchUrlTemplate, "https://search.example.com/?q=%s");
  assert.equal(normalized.browser.showBookmarksBar, false);

  const fallback = normalizeBuiltinComponentsPrefs({
    browser: { searchEngineId: "nonexistent" },
  });
  assert.equal(fallback.browser.searchEngineId, "bing");
});

test("5. 静态门禁：整页满宽修复、多标签/收藏夹/历史接线与 Electron target=_blank 拦截", () => {
  const browserDock = readFileSync(resolve(WEB_SRC, "components/BrowserDock.tsx"), "utf8");
  const ntp = readFileSync(resolve(WEB_SRC, "components/BrowserNewTabPage.tsx"), "utf8");
  const workspace = readFileSync(resolve(WEB_SRC, "components/BuiltinComponentsWorkspace.tsx"), "utf8");
  const styles = readWorkbenchStylesBundle();
  const desktopMain = readFileSync(resolve(REPO_ROOT, "apps/desktop/src/main.ts"), "utf8");
  const desktopPreload = readFileSync(resolve(REPO_ROOT, "apps/desktop/src/preload.ts"), "utf8");

  // 整页模式不再被 max-width 卡死在 860px
  assert.match(browserDock, /maxWidth:\s*"none"/);
  assert.match(styles, /\.browser-dock\.is-inline\s*\{[\s\S]*max-width:\s*none;/);

  // 多标签、新标签起始页、收藏夹、最近访问与搜索引擎入口
  assert.match(browserDock, /data-testid="browser-dock-tabbar"/);
  assert.match(browserDock, /data-testid="browser-dock-new-tab"/);
  assert.match(browserDock, /data-testid="browser-dock-bookmarks-btn"/);
  assert.match(browserDock, /data-testid="browser-dock-history-btn"/);
  assert.match(browserDock, /data-testid="browser-dock-engine-btn"/);
  assert.match(browserDock, /<BrowserNewTabPage/);
  assert.match(browserDock, /onBrowserNewTabRequest/);
  assert.match(ntp, /data-testid="browser-ntp"/);
  assert.match(ntp, /data-testid="browser-ntp-bookmarks"/);
  assert.match(ntp, /data-testid="browser-ntp-history"/);

  // 设置页包含搜索引擎、书签栏开关与统计
  assert.match(workspace, /testId="comp-browser-search-engine"/);
  assert.match(workspace, /data-testid="comp-browser-show-bookmarks-bar"/);
  assert.match(workspace, /data-testid="comp-browser-bookmarks-count"/);
  assert.match(workspace, /data-testid="comp-browser-history-count"/);

  // Electron 主进程与 preload 拦截 webview 新窗口并转发新标签事件
  assert.match(desktopMain, /web-contents-created/);
  assert.match(desktopMain, /calcite:browserNewTabRequest/);
  assert.match(desktopPreload, /onBrowserNewTabRequest/);

  // 零原生 <select>
  assert.doesNotMatch(browserDock, /<select[\s>]/i);
  assert.doesNotMatch(ntp, /<select[\s>]/i);
});
