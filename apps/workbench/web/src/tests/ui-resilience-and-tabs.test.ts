/**
 * 工作台空标签页、Radix 浮层防关闭频闪与前端白屏防线回归测试。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readWorkbenchShellSources, readWorkbenchStylesBundle } from "./support/read-sources.ts";
import {
  closeTab,
  createEmptyTabState,
  makeCanvasTabId,
  openOrFocusTab,
} from "../lib/workbench-tabs.ts";

const WEB_SRC = resolve(import.meta.dirname, "..");

test("1. workbench-tabs：关闭最后一个标签页进入 explicitEmpty 空态，重新打开页签自动退出空态", () => {
  let st = createEmptyTabState();
  assert.equal(st.explicitEmpty, undefined);

  st = openOrFocusTab(st, { id: makeCanvasTabId("g1"), kind: "canvas", graphId: "g1", title: "画布 1" });
  assert.equal(st.tabs.length, 1);
  assert.equal(st.explicitEmpty, false);

  // 关闭最后一个标签页，保持空数组并标记 explicitEmpty = true
  st = closeTab(st, makeCanvasTabId("g1"));
  assert.equal(st.tabs.length, 0);
  assert.equal(st.activeTabId, null);
  assert.equal(st.explicitEmpty, true);

  // 再次打开任意工具页签后，退出空态
  st = openOrFocusTab(st, { id: "terminal", kind: "terminal", title: "工作区终端" });
  assert.equal(st.tabs.length, 1);
  assert.equal(st.activeTabId, "terminal");
  assert.equal(st.explicitEmpty, false);
});

test("2. 静态门禁：Radix 浮层（CalciteMenu / CalciteSelect）关闭不再回落 popUp 入场动画导致频闪", () => {
  const css = readWorkbenchStylesBundle();

  const menuBase = css.match(/\.calcite-menu-content\s*\{[^}]*\}/)?.[0] ?? "";
  const selectBase = css.match(/\.calcite-select-content\s*\{[^}]*\}/)?.[0] ?? "";
  assert.ok(menuBase.length > 0, "必须存在 .calcite-menu-content 基础规则");
  assert.ok(selectBase.length > 0, "必须存在 .calcite-select-content 基础规则");
  assert.doesNotMatch(menuBase, /animation\s*:\s*popUp/i, ".calcite-menu-content 基础类不得写无条件 popUp 入场动画，否则关闭态会回落重播导致频闪");
  assert.doesNotMatch(selectBase, /animation\s*:\s*popUp/i, ".calcite-select-content 基础类不得写无条件 popUp 入场动画，否则关闭态会回落重播导致频闪");

  assert.match(css, /@keyframes calcite-popover-out/);
  assert.match(css, /\.calcite-menu-content\[data-state="closed"\]/);
  assert.match(css, /animation:\s*calcite-popover-out\s+90ms\s+ease-in\s+forwards/);
  assert.match(css, /pointer-events:\s*none;/);
});

test("3. 静态门禁：全应用与单页签双层 ErrorBoundary + Vite 过期分包自愈 + 空标签起始页接线", () => {
  const mainSrc = readFileSync(resolve(WEB_SRC, "main.tsx"), "utf8");
  const appSrc = readWorkbenchShellSources();
  const ebSrc = readFileSync(resolve(WEB_SRC, "components/ErrorBoundary.tsx"), "utf8");
  const emptySrc = readFileSync(resolve(WEB_SRC, "components/WorkbenchEmptyView.tsx"), "utf8");

  assert.match(mainSrc, /<ErrorBoundary scope="app">/);
  assert.match(mainSrc, /vite:preloadError/);
  assert.match(appSrc, /<ErrorBoundary[\s\S]*?scope="pane"/);
  assert.match(appSrc, /<WorkbenchEmptyView/);
  assert.match(appSrc, /(?:props\.)?tabState\.tabs\.length === 0 && (?:props\.)?tabState\.explicitEmpty/);
  assert.match(ebSrc, /Failed to fetch dynamically imported module/);
  assert.match(ebSrc, /tryAutoReloadOnChunkError/);
  assert.match(emptySrc, /data-testid="wb-empty-tabs-view"/);
});
