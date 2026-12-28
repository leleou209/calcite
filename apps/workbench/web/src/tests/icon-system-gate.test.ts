/**
 * 图标系统回归门禁。
 *
 * 目标：之后任何人新增 UI，都不允许再出现 emoji / 颜文字 / Unicode 字体符号充当图标，
 * 也不允许出现裸 Windows 默认图标语义。所有图标必须走 `components/icons/` 的矢量库。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { readWorkbenchStylesBundle } from "./support/read-sources.ts";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const webSrc = resolve(__dirname, "..");
const repoRoot = resolve(webSrc, "../../../..");
const read = (rel: string): string => readFileSync(resolve(webSrc, rel), "utf8");

/** 只允许出现在注释里的 emoji / 颜文字 / Windows 发糊字体符号。 */
const BANNED_GLYPH_RE =
  /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{23E9}-\u{23FA}\u{25A0}-\u{25FF}]|[↗↺↻⇆‖⋯＋－]/u;

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/[^\n]*$/gm, "")
    .replace(/\s\/\/[^\n]*/g, "");
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "tests" || entry.name === "node_modules" || entry.name === "dist") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
      continue;
    }
    if ([".ts", ".tsx", ".css"].includes(extname(entry.name))) out.push(full);
  }
  return out;
}

test("图标门禁 1：生产代码全量扫描（web/src/** 排除 tests）零 emoji / 颜文字 / Unicode 字体图标，全部走矢量图标库", () => {
  const files = walk(webSrc);
  assert.ok(files.length >= 400, `应全量扫描 web/src（当前仅扫到 ${files.length} 个文件）`);
  const offenders: string[] = [];
  for (const file of files) {
    const source = stripComments(readFileSync(file, "utf8"));
    source.split("\n").forEach((line, index) => {
      if (BANNED_GLYPH_RE.test(line)) {
        offenders.push(`${file.replace(webSrc, "").replace(/\\/g, "/")}:${index + 1}: ${line.trim().slice(0, 160)}`);
      }
    });
  }
  assert.deepEqual(
    offenders,
    [],
    `以下位置仍在使用 emoji / 字体符号充当图标，请改用 components/icons 的 UiIcon / ElementIcon：\n${offenders.join("\n")}`,
  );
});

test("图标门禁 2：CSS 不得用 content 字体符号画交互图标", () => {
  const css = stripComments(readWorkbenchStylesBundle());
  const offenders = css
    .split("\n")
    .map((line, index) => ({ line, index: index + 1 }))
    .filter(({ line }) => /content\s*:\s*"[^"]*"/.test(line) && BANNED_GLYPH_RE.test(line))
    .map(({ line, index }) => `styles.css:${index}: ${line.trim()}`);
  assert.deepEqual(offenders, [], `CSS content 不得再画 emoji / 字体图标：\n${offenders.join("\n")}`);
});

test("图标门禁 3：元素图标目录与定义一一对应，覆盖足够多的扩展元素", () => {
  const source = read("components/icons/elements.tsx");
  const catalogBlock = source.match(/export const ELEMENT_ICON_CATALOG[\s\S]*?\n\]\);/)?.[0] ?? "";
  assert.ok(catalogBlock.length > 0, "必须存在 ELEMENT_ICON_CATALOG");
  const catalogNames = [...catalogBlock.matchAll(/\{\s*name:\s*"([a-z0-9-]+)"/g)].map((m) => m[1]!);
  assert.ok(catalogNames.length >= 80, `元素图标目录应保持充足扩展（当前 ${catalogNames.length} 个）`);
  assert.equal(new Set(catalogNames).size, catalogNames.length, "元素图标目录不得重名");

  const defsBlock = source.match(/export const ELEMENT_ICON_DEFS = \{[\s\S]*?\n\} as const satisfies/)?.[0] ?? "";
  assert.ok(defsBlock.length > 0, "必须存在 ELEMENT_ICON_DEFS");
  const defNames = [...defsBlock.matchAll(/^\s{2}"?([a-z0-9-]+)"?:\s/gm)].map((m) => m[1]!);
  assert.ok(defNames.length >= 80, `元素图标定义应覆盖全部目录（当前 ${defNames.length} 个）`);
  const missing = catalogNames.filter((name) => !defNames.includes(name));
  assert.deepEqual(missing, [], `目录中以下图标缺少 ELEMENT_ICON_DEFS 定义：${missing.join(", ")}`);
});

test("图标门禁 4：预制件历史图标只解析为 ASCII 图标名，绝不回写 emoji", () => {
  const source = read("lib/prefab-factory-logic.ts");
  assert.match(source, /PREFAB_ICON_NAME_MAP/);
  assert.match(source, /getPrefabIconName/);
  assert.doesNotMatch(source, /PREFAB_ICON_EMOJI_MAP/);
  assert.doesNotMatch(source, /CLASS_DEFAULT_EMOJI/);
});

test("图标门禁 5：品牌 Logo / favicon / 桌面图标资源齐备", () => {
  assert.equal(existsSync(resolve(webSrc, "../public/calcite-icon.svg")), true);
  assert.equal(existsSync(resolve(webSrc, "../public/calcite-icon.png")), true);
  assert.equal(existsSync(resolve(repoRoot, "apps/desktop/build/icon.ico")), true);
  assert.equal(existsSync(resolve(repoRoot, "apps/desktop/build/icon.png")), true);
  assert.equal(existsSync(resolve(repoRoot, "apps/desktop/build/tray-icon.png")), true);
  const html = readFileSync(resolve(webSrc, "../index.html"), "utf8");
  assert.match(html, /calcite-icon\.svg/);
});