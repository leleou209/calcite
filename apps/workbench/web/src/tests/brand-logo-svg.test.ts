/**
 * 矢量自适应方解石 Logo 单测：
 * - 验证 `CalciteMark` 渲染内联矢量 SVG（零位图 `<img>`、六面光学晶体 + 双折射内核 + 晶棱高光）
 * - 验证 React `useId()` 多实例 `<defs>` 渐变 ID 绝对唯一、无碰撞
 * - 验证所有 `<linearGradient>` 停靠点绑定 `--calcite-logo-*` CSS 变量，且 `brand-logo.css`
 *   使用 `color-mix(in oklab, ...)` 随画布背景/表面/文字/强调色与明暗模式自适应联动
 * - 验证 `tile={true}` vs `tile={false}`、局部 `palette` 预览、以及无障碍 `role="img"` / `aria-hidden`
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const __dirname = dirname(fileURLToPath(import.meta.url));
const webSrc = resolve(__dirname, "..");
const brandPath = resolve(webSrc, "components/icons/brand.tsx");
const cssPath = resolve(webSrc, "styles/brand-logo.css");
const faviconPath = resolve(webSrc, "../public/calcite-icon.svg");

interface BrandModuleExports {
  CalciteMark: React.ComponentType<{
    size?: number;
    tile?: boolean;
    label?: string;
    decorative?: boolean;
    palette?: { bg?: string; surface?: string; accent?: string; dark?: boolean };
    className?: string;
    style?: React.CSSProperties;
    "aria-hidden"?: boolean | "true" | "false";
  }>;
  CalciteWordmark: React.ComponentType<{ size?: number }>;
  CalciteLogo: React.ComponentType<{
    size?: number;
    wordmark?: boolean;
    tile?: boolean;
    palette?: { bg?: string; surface?: string; accent?: string; dark?: boolean };
  }>;
}

function loadBrandModule(): BrandModuleExports {
  const source = readFileSync(brandPath, "utf8");
  const transpiled = ts.transpileModule(source, {
    fileName: brandPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  });

  const baseRequire = createRequire(brandPath);
  const customRequire = (specifier: string): unknown => {
    if (specifier.endsWith(".css")) return {};
    return baseRequire(specifier);
  };

  const moduleObj: { exports: Partial<BrandModuleExports> } = { exports: {} };
  const wrapper = new vm.Script(
    `(function(exports, require, module, __filename, __dirname) {\n${transpiled.outputText}\n})`,
    { filename: brandPath },
  );
  const runner = wrapper.runInThisContext() as (
    exports: Partial<BrandModuleExports>,
    req: (id: string) => unknown,
    mod: { exports: Partial<BrandModuleExports> },
    filename: string,
    dir: string,
  ) => void;
  runner(moduleObj.exports, customRequire, moduleObj, brandPath, dirname(brandPath));
  return moduleObj.exports as BrandModuleExports;
}

const brandMod = loadBrandModule();

test("1. CalciteMark 渲染内联 64x64 矢量菱面体 SVG，零位图 <img>，且含 6 光学切面 + 双折射内核 + 晶棱高光", () => {
  const html = renderToStaticMarkup(React.createElement(brandMod.CalciteMark, { size: 32 }));
  assert.doesNotMatch(html, /<img\b/i, "CalciteMark 不得再渲染位图 <img>");
  assert.match(html, /^<svg\b[^>]*viewBox="0 0 64 64"/);
  assert.match(html, /width="32"[^>]*height="32"/);
  assert.match(html, /data-part="tile"/);
  assert.match(html, /data-part="crystal"/);
  assert.match(html, /data-part="core"/);
  assert.match(html, /data-part="ridges"/);

  const facetMatches = [...html.matchAll(/data-facet="([a-z-]+)"/g)].map((m) => m[1]);
  assert.deepEqual(facetMatches, [
    "left-upper",
    "right-upper",
    "left-lower",
    "right-lower",
    "bottom-left",
    "bottom-right",
  ]);
});

test("2. 多实例并发渲染时，React useId() 生成严格唯一的 <linearGradient> ID 且所有 url(#...) 闭合指向已定义渐变", () => {
  const tree = React.createElement(
    "div",
    null,
    React.createElement(brandMod.CalciteMark, { size: 24 }),
    React.createElement(brandMod.CalciteMark, { size: 18 }),
    React.createElement(brandMod.CalciteMark, { size: 15, tile: false }),
  );
  const html = renderToStaticMarkup(tree);
  const svgs = html.match(/<svg\b[\s\S]*?<\/svg>/g) ?? [];
  assert.equal(svgs.length, 3, "应渲染 3 个独立 SVG 实例");

  const allGradientIds: string[] = [];
  for (const svg of svgs) {
    const localIds = [...svg.matchAll(/<linearGradient\s+id="([^"]+)"/g)].map((m) => m[1]!);
    assert.ok(localIds.length >= 5, "每个实例都应声明完整晶体渐变组");
    const localSet = new Set(localIds);
    assert.equal(localSet.size, localIds.length, "单实例内部不得存在重复渐变 ID");

    const refs = [...svg.matchAll(/url\(#([^)]+)\)/g)].map((m) => m[1]!);
    assert.ok(refs.length >= 6, "晶体路径必须引用渐变定义");
    for (const ref of refs) {
      assert.ok(localSet.has(ref), `渐变引用 url(#${ref}) 必须命中同实例 <defs>`);
    }
    allGradientIds.push(...localIds);
  }

  assert.equal(
    new Set(allGradientIds).size,
    allGradientIds.length,
    `多实例间出现重复 SVG 渐变 ID：${allGradientIds.join(", ")}`,
  );
});

test("3. tile={true} 与 tile={false} 正确切换圆角底板与裸晶体放大布局", () => {
  const withTile = renderToStaticMarkup(React.createElement(brandMod.CalciteMark, { size: 24, tile: true }));
  const withoutTile = renderToStaticMarkup(React.createElement(brandMod.CalciteMark, { size: 24, tile: false }));

  assert.match(withTile, /data-tile="on"/);
  assert.match(withTile, /data-part="tile"/);
  assert.match(withTile, /stop-color="var\(--calcite-logo-tile-1\)"/);
  assert.match(withTile, /stop-color="var\(--calcite-logo-rim\)"/);

  assert.match(withoutTile, /data-tile="off"/);
  assert.doesNotMatch(withoutTile, /data-part="tile"/);
  assert.match(withoutTile, /data-part="crystal"[^>]*transform="translate\(32 32\) scale\(1\.18\) translate\(-32 -32\)"/);
  assert.match(withoutTile, /stop-color="var\(--calcite-logo-stop-1\)"/);
  assert.match(withoutTile, /stop-color="var\(--calcite-logo-core-1\)"/);
});

test("4. 渐变全部由 CSS 变量动态驱动，并支持局部 palette 调色盘作用域预览", () => {
  const html = renderToStaticMarkup(React.createElement(brandMod.CalciteMark, { size: 24 }));
  const requiredCssVars = [
    "--calcite-logo-tile-1",
    "--calcite-logo-tile-2",
    "--calcite-logo-rim",
    "--calcite-logo-stop-1",
    "--calcite-logo-stop-2",
    "--calcite-logo-stop-3",
    "--calcite-logo-core-1",
    "--calcite-logo-core-2",
    "--calcite-logo-ridge",
  ];
  for (const token of requiredCssVars) {
    assert.ok(html.includes(`var(${token})`), `CalciteMark SVG 必须引用 ${token}`);
  }

  const scoped = renderToStaticMarkup(
    React.createElement(brandMod.CalciteMark, {
      size: 28,
      palette: { bg: "#000000", surface: "#0B0B0F", accent: "#7C8CFF", dark: true },
    }),
  );
  assert.match(scoped, /data-logo-custom="true"/);
  assert.match(scoped, /data-logo-scheme="dark"/);
  assert.match(scoped, /--calcite-logo-in-bg:#000000/);
  assert.match(scoped, /--calcite-logo-in-surface:#0B0B0F/);
  assert.match(scoped, /--calcite-logo-in-accent:#7C8CFF/);
});

test("5. 无障碍语义：独立 CalciteMark 具备 role=img 与 aria-label，CalciteLogo 伴随文字时自动 aria-hidden=true", () => {
  const standalone = renderToStaticMarkup(React.createElement(brandMod.CalciteMark, { size: 24 }));
  assert.match(standalone, /role="img"/);
  assert.match(standalone, /aria-label="Calcite"/);
  assert.doesNotMatch(standalone, /aria-hidden="true"/);

  const customLabel = renderToStaticMarkup(
    React.createElement(brandMod.CalciteMark, { size: 24, label: "方解石品牌图标" }),
  );
  assert.match(customLabel, /role="img"/);
  assert.match(customLabel, /aria-label="方解石品牌图标"/);

  const logoWithWordmark = renderToStaticMarkup(React.createElement(brandMod.CalciteLogo, { size: 24, wordmark: true }));
  assert.match(logoWithWordmark, /aria-hidden="true"/);
  assert.doesNotMatch(logoWithWordmark, /role="img"/);
  assert.match(logoWithWordmark, /方解石/);
  assert.match(logoWithWordmark, /CALCITE/);

  const logoMarkOnly = renderToStaticMarkup(React.createElement(brandMod.CalciteLogo, { size: 24, wordmark: false }));
  assert.match(logoMarkOnly, /role="img"/);
  assert.match(logoMarkOnly, /aria-label="Calcite"/);
  assert.doesNotMatch(logoMarkOnly, /aria-hidden="true"/);
});

test("6. 源码与 CSS 静态门禁：brand.tsx 零硬编码黑白 hex、零 as any、零位图导入；brand-logo.css 使用 oklab color-mix 覆盖明暗双模", () => {
  const brandSrc = readFileSync(brandPath, "utf8");
  assert.match(brandSrc, /import "\.\.\/\.\.\/styles\/brand-logo\.css";/);
  assert.match(brandSrc, /\buseId\b/);
  assert.doesNotMatch(brandSrc, /<img\b/i);
  assert.doesNotMatch(brandSrc, /#(?:fff|ffffff|000|000000)\b/i, "brand.tsx 严禁硬编码黑白 hex");
  assert.doesNotMatch(brandSrc, /\bas\s+any\b/);
  assert.ok(brandSrc.split(/\r?\n/).length < 800);

  const cssSrc = readFileSync(cssPath, "utf8");
  assert.doesNotMatch(cssSrc, /#(?:fff|ffffff)\b/i, "brand-logo.css 严禁硬编码刺眼纯白 #fff/#ffffff");
  assert.match(cssSrc, /:root\s*\{[\s\S]*?--calcite-logo-stop-1:\s*color-mix\([\s\S]*?in oklab/);
  assert.match(cssSrc, /\[data-color-scheme="dark"\]\s*\{[\s\S]*?--calcite-logo-tile-1:\s*color-mix\([\s\S]*?in oklab/);
  assert.match(cssSrc, /--calcite-canvas-bg/);
  assert.match(cssSrc, /--surface-1/);
  assert.match(cssSrc, /--surface-2/);
  assert.match(cssSrc, /--text-1/);
  assert.match(cssSrc, /--accent/);
  assert.match(cssSrc, /\.calcite-mark-svg\[data-logo-custom="true"\]/);

  const faviconSrc = readFileSync(faviconPath, "utf8");
  assert.match(faviconSrc, /viewBox="0 0 64 64"/);
  assert.match(faviconSrc, /@media \(prefers-color-scheme: dark\)/);
  assert.match(faviconSrc, /M32 8 L17 22 L24 27 L34 17 Z/);
});
