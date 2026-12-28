import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve, join } from "node:path";
import { createCursorLock, cursorForPress, type CursorLockRoot } from "../lib/cursor-standard.ts";

const webRoot = resolve(import.meta.dirname, "..");
const read = (rel: string): string => readFileSync(resolve(webRoot, rel), "utf8");

function listFiles(dir: string, exts: string[]): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "tests" || entry.name === "node_modules" ? [] : listFiles(full, exts);
    return exts.some((ext) => full.endsWith(ext)) ? [full] : [];
  });
}

function fakeRoot(): CursorLockRoot & { attrs: Map<string, string>; props: Map<string, string> } {
  const attrs = new Map<string, string>();
  const props = new Map<string, string>();
  return {
    attrs,
    props,
    setAttribute: (name, value) => void attrs.set(name, value),
    removeAttribute: (name) => void attrs.delete(name),
    style: {
      setProperty: (name, value) => void props.set(name, value),
      removeProperty: (name) => void props.delete(name),
    },
  };
}

test("指针标准 1：按压目标的计算指针 → 锁定语义（拉伸 / 抓取 / 移动 / 十字），其余不锁定", () => {
  assert.equal(cursorForPress("col-resize"), "col-resize");
  assert.equal(cursorForPress("row-resize"), "row-resize");
  assert.equal(cursorForPress("nwse-resize"), "nwse-resize");
  assert.equal(cursorForPress("grab"), "grabbing");
  assert.equal(cursorForPress("grabbing"), "grabbing");
  assert.equal(cursorForPress("move"), "move");
  assert.equal(cursorForPress("crosshair"), "crosshair");
  assert.equal(cursorForPress("url(a.png) 4 4, grab"), "grabbing");
  for (const passive of ["pointer", "text", "default", "auto", "not-allowed", "progress", "zoom-in", "", undefined, null]) {
    assert.equal(cursorForPress(passive as string | null | undefined), null, `不应锁定：${String(passive)}`);
  }
});

test("指针标准 2：按压锁定可叠加、幂等释放，全部释放后彻底恢复", () => {
  const root = fakeRoot();
  const lock = createCursorLock(root);
  assert.equal(lock.current, null);
  const releaseResize = lock.acquire("col-resize");
  assert.equal(root.attrs.get("data-cursor-lock"), "col-resize");
  assert.equal(root.props.get("--cursor-lock"), "col-resize");
  const releaseGrab = lock.acquire("grabbing");
  assert.equal(lock.current, "grabbing", "以最后申请者为准");
  releaseGrab();
  releaseGrab();
  assert.equal(lock.current, "col-resize", "重复释放无副作用，回退到上一层");
  releaseResize();
  assert.equal(lock.current, null);
  assert.equal(root.attrs.has("data-cursor-lock"), false);
  assert.equal(root.props.has("--cursor-lock"), false);
});

test("指针标准 3：三层样式齐备（基线 :where / 禁用与忙碌 !important / 按压锁定），并在入口导入与安装", () => {
  const css = read("styles/cursor-standard.css");
  assert.match(css, /:where\(\s*button,[\s\S]*?\)\s*\{\s*cursor:\s*var\(--cursor-action\);/);
  assert.match(css, /:where\(\[draggable="true"\]\)\s*\{\s*cursor:\s*var\(--cursor-drag\);/);
  assert.match(css, /:where\(\[draggable="true"\]:active\)\s*\{\s*cursor:\s*var\(--cursor-dragging\);/);
  assert.match(css, /:disabled,[\s\S]*?\[aria-disabled="true"\][\s\S]*?\)\s*\{\s*cursor:\s*var\(--cursor-disabled\)\s*!important;/);
  assert.match(css, /\[aria-busy="true"\][\s\S]*?\{\s*cursor:\s*var\(--cursor-busy\)\s*!important;/);
  assert.match(css, /html\[data-cursor-lock\] \*\s*\{\s*cursor:\s*var\(--cursor-lock, default\)\s*!important;/);
  assert.match(css, /:where\(\.modal-layer, \.modal-backdrop, \[aria-modal="true"\]\)\s*\{\s*cursor:\s*default;/);
  const main = read("main.tsx");
  assert.match(main, /import "\.\/styles\/cursor-standard\.css";/);
  assert.match(main, /installCursorStandard\(\);/);
});

test("指针标准 4：全站（CSS 与组件内联样式）只允许使用白名单指针值", () => {
  const allowed = new Set([
    "pointer", "text", "default", "auto", "not-allowed", "progress", "wait", "help",
    "grab", "grabbing", "move", "crosshair", "zoom-in", "zoom-out",
    "col-resize", "row-resize", "ew-resize", "ns-resize", "nesw-resize", "nwse-resize",
    "copy", "no-drop", "inherit", "none",
  ]);
  const offenders: string[] = [];
  for (const file of listFiles(webRoot, [".css", ".tsx", ".ts"])) {
    const src = readFileSync(file, "utf8");
    const patterns = [/cursor\s*:\s*"([a-z-]+)"/g, /cursor:\s*([a-z-]+)(?:\s*!important)?\s*;/g];
    for (const pattern of patterns) {
      for (const match of src.matchAll(pattern)) {
        if (!allowed.has(match[1]!)) offenders.push(`${file.replace(webRoot, "")}: cursor ${match[1]}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});

test("指针标准 5：禁用态选择器里不得声明 cursor: pointer（禁用统一 not-allowed）", () => {
  const offenders: string[] = [];
  for (const file of listFiles(webRoot, [".css"])) {
    const css = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selector = rule[1]!;
      if (/:disabled|\[disabled\]|\[aria-disabled=["']?true["']?\]|\.is-disabled/.test(selector) && /cursor:\s*pointer/.test(rule[2]!)) {
        offenders.push(`${file.replace(webRoot, "")}: ${selector.trim().slice(0, 80)}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});
