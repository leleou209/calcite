/**
 * 外观设置三分区改造（总览 / 定制 / 风格仓库与成型 UI 风格）专项回归测试。
 * 覆盖：SettingsSubnavLayout 三分区架构、8 套双模正方形色格（无重复明暗长条）、
 * 8 套品牌矢量徽章正方形方格（SSR 实测）、Style Vault 确认弹窗挂载与 IME 门禁、
 * 零硬编码黑白 hex、零原生 select/dialog 与无 HabitsLanguageSection 残留。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import {
  COLOR_TONES,
  CURATED_UI_STYLES,
  buildPrefsFromColorTone,
  buildPrefsFromCuratedStyle,
  resolveTheme,
  type CuratedStyleId,
} from "../lib/appearance/index.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const webSrc = resolve(__dirname, "..");
const readSrc = (rel: string): string => readFileSync(resolve(webSrc, rel), "utf8");

const OWNED_TSX_FILES = [
  "components/settings/AppearanceSettingsWorkspace.tsx",
  "components/settings/AppearanceOverviewSection.tsx",
  "components/settings/AppearanceCustomizeSection.tsx",
  "components/settings/StyleVaultSection.tsx",
  "components/settings/CuratedStyleLogos.tsx",
  "components/settings/LiveAppearancePreview.tsx",
  "components/settings/ThemePaletteSection.tsx",
  "components/settings/CanvasBackdropSection.tsx",
  "components/settings/SoftFxSection.tsx",
] as const;

interface CuratedLogosModule {
  CURATED_STYLE_LOGO_IDS: readonly CuratedStyleId[];
  CuratedStyleLogo: React.ComponentType<{
    styleId: CuratedStyleId;
    size?: number;
    accentColor: string;
    inkColor: string;
    canvasBg: string;
    surfaceBg: string;
    dark: boolean;
  }>;
}

function loadTsxModule<T>(absPath: string, mocks: Record<string, unknown> = {}): T {
  const source = readFileSync(absPath, "utf8");
  const transpiled = ts.transpileModule(source, {
    fileName: absPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  });

  const baseRequire = createRequire(absPath);
  const customRequire = (specifier: string): unknown => {
    if (specifier.endsWith(".css")) return {};
    if (specifier in mocks) return mocks[specifier];
    return baseRequire(specifier);
  };

  const moduleObj: { exports: Partial<T> } = { exports: {} };
  const wrapper = new vm.Script(
    `(function(exports, require, module, __filename, __dirname) {\n${transpiled.outputText}\n})`,
    { filename: absPath },
  );
  const runner = wrapper.runInThisContext() as (
    exports: Partial<T>,
    req: (id: string) => unknown,
    mod: { exports: Partial<T> },
    filename: string,
    dir: string,
  ) => void;
  runner(moduleObj.exports, customRequire, moduleObj, absPath, dirname(absPath));
  return moduleObj.exports as T;
}

test("1. 外观工作区采用 SettingsSubnavLayout 三分区架构并彻底剥离 HabitsLanguageSection", () => {
  const ws = readSrc("components/settings/AppearanceSettingsWorkspace.tsx");
  assert.match(ws, /<SettingsSubnavLayout/);
  assert.match(ws, /data-testid="settings-appearance-panel"/);
  assert.match(ws, /data-testid=\{`appearance-tab-\$\{item\.id\}`\}/);
  assert.match(ws, /"overview"/);
  assert.match(ws, /"customize"/);
  assert.match(ws, /"vault"/);
  assert.match(ws, /data-testid="theme-scheme-light"/);
  assert.match(ws, /data-testid="theme-scheme-dark"/);
  assert.match(ws, /data-testid="theme-scheme-system"/);
  assert.match(ws, /appearance-revamp\.css/);
  assert.doesNotMatch(ws, /HabitsLanguageSection/, "外观设置工作区不得再挂载 HabitsLanguageSection");

  const tokensCss = readSrc("styles/appearance-tokens.css");
  assert.match(
    tokensCss,
    /^@import\s+"\.\/appearance-style-variants\.css";/,
    "appearance-tokens.css 顶部必须引入 appearance-style-variants.css",
  );

  const revampCss = readSrc("styles/appearance-revamp.css");
  assert.ok(revampCss.split(/\r?\n/).length < 800, "appearance-revamp.css 必须严格小于 800 行");
  assert.match(revampCss, /\.tone-swatch-tile\s*\{[\s\S]*?aspect-ratio:\s*1\s*\/\s*1;/);
  assert.match(revampCss, /\.curated-style-tile\s*\{[\s\S]*?aspect-ratio:\s*1\s*\/\s*1;/);
});

test("2. 定制区 UI 色调为 8 套双模正方形色格（零重复明暗长条）并保留全部色槽与组件风格", () => {
  const themeSrc = readSrc("components/settings/ThemePaletteSection.tsx");
  assert.doesNotMatch(themeSrc, /theme-group-light/, "不得再渲染重复的浅色主题长条列表");
  assert.doesNotMatch(themeSrc, /theme-group-dark/, "不得再渲染重复的夜间模式长条列表");
  assert.doesNotMatch(themeSrc, /personality-packs-group/, "旧个性长条组已升级为风格仓库正方形方格");
  assert.match(themeSrc, /buildPrefsFromColorTone/);
  assert.match(themeSrc, /COLOR_TONES\.map/);
  assert.match(themeSrc, /data-testid=\{`tone-swatch-\$\{tone\.id\}`\}/);
  assert.match(themeSrc, /data-testid="theme-custom-bg"/);
  assert.match(themeSrc, /data-testid="theme-custom-dot"/);
  assert.match(themeSrc, /data-testid="theme-custom-dot-size"/);
  assert.match(themeSrc, /data-testid="theme-custom-accent"/);
  assert.match(themeSrc, /data-testid="theme-advanced-palette-toggle"/);

  const softFxSrc = readSrc("components/settings/SoftFxSection.tsx");
  assert.match(softFxSrc, /UI_STYLE_OPTIONS\.map/);
  assert.match(softFxSrc, /data-testid=\{`ui-style-\$\{opt\.id\}`\}/);
  assert.match(softFxSrc, /data-testid=\{`ui-density-\$\{opt\.id\}`\}/);

  // 验证色调切昼夜不丢失 toneId / backdrop / uiStyle
  const baseTone = buildPrefsFromColorTone(
    { presetId: "sky-blue", uiStyle: "editorial", backdrop: { pattern: "blueprint" } },
    "sage-mist",
  );
  const darkSage = resolveTheme({ ...baseTone, schemePreference: "dark" });
  const lightSage = resolveTheme({ ...baseTone, schemePreference: "light" });
  assert.equal(darkSage.toneId, "sage-mist");
  assert.equal(lightSage.toneId, "sage-mist");
  assert.equal(darkSage.uiStyle, "editorial");
  assert.equal(darkSage.backdrop.pattern, "blueprint");
  assert.notEqual(darkSage.canvasBg, lightSage.canvasBg);
});

test("3. CuratedStyleLogos SSR 验证：全部 8 套成型风格均输出纯矢量 SVG（零位图 img、多实例 ID 隔离）", () => {
  const brandMod = loadTsxModule<{ CalciteMark: React.ComponentType<Record<string, unknown>> }>(
    resolve(webSrc, "components/icons/brand.tsx"),
  );
  const logosMod = loadTsxModule<CuratedLogosModule>(
    resolve(webSrc, "components/settings/CuratedStyleLogos.tsx"),
    { "../icons.tsx": { CalciteMark: brandMod.CalciteMark } },
  );

  assert.deepEqual(
    logosMod.CURATED_STYLE_LOGO_IDS,
    CURATED_UI_STYLES.map((s) => s.id),
  );

  for (const style of CURATED_UI_STYLES) {
    const svgHtml = renderToStaticMarkup(
      React.createElement(logosMod.CuratedStyleLogo, {
        styleId: style.id,
        size: 32,
        accentColor: "#2563EB",
        inkColor: "#17171A",
        canvasBg: "#EAF2FB",
        surfaceBg: "#FFFFFF",
        dark: false,
      }),
    );
    assert.match(svgHtml, /<svg[\s>]/, `${style.id} 必须渲染纯矢量 SVG`);
    assert.doesNotMatch(svgHtml, /<img[\s>]/i, `${style.id} 严禁使用位图 <img>`);
    if (style.id === "calcite") {
      assert.match(svgHtml, /data-calcite-mark="vector"/);
      assert.match(svgHtml, /data-tile="off"/);
    } else {
      assert.match(svgHtml, new RegExp(`data-curated-emblem="${style.id}"`));
    }
  }

  // 多实例渲染 Linear 徽章验证 clipPath ID 无碰撞
  const doubleLinear = renderToStaticMarkup(
    React.createElement(
      React.Fragment,
      null,
      React.createElement(logosMod.CuratedStyleLogo, {
        styleId: "linear",
        accentColor: "#5E6AD2",
        inkColor: "#16181D",
        canvasBg: "#F7F8FA",
        surfaceBg: "#FFFFFF",
        dark: false,
      }),
      React.createElement(logosMod.CuratedStyleLogo, {
        styleId: "linear",
        accentColor: "#828FFF",
        inkColor: "#F4F5F8",
        canvasBg: "#0D0E12",
        surfaceBg: "#16171F",
        dark: true,
      }),
    ),
  );
  const clipIds = [...doubleLinear.matchAll(/<clipPath id="([^"]+)"/g)].map((m) => m[1]!);
  assert.equal(clipIds.length, 2);
  assert.notEqual(clipIds[0], clipIds[1], "多个 Linear 徽章实例的 clipPath ID 必须唯一");
});

test("4. 风格仓库与成型 UI 风格 + 总览区关键接线、签名配色与 ConfirmDialog/IME 门禁", () => {
  const vaultSrc = readSrc("components/settings/StyleVaultSection.tsx");
  assert.match(vaultSrc, /CURATED_UI_STYLES\.map/);
  assert.match(vaultSrc, /data-testid=\{`curated-style-\$\{style\.id\}`\}/);
  assert.match(vaultSrc, /data-testid="theme-link-backdrop-toggle"/);
  assert.match(vaultSrc, /data-testid="appearance-style-vault"/);
  assert.match(vaultSrc, /buildPrefsFromCuratedStyle/);
  assert.match(vaultSrc, /applyRecommendedScheme:\s*true/);
  assert.match(vaultSrc, /useConfirmDialog\(\)/);
  assert.match(vaultSrc, /\{confirmDialog\.dialog\}/);
  assert.match(vaultSrc, /nativeEvent\.isComposing/);
  assert.match(vaultSrc, /keyCode\s*!==\s*229/);

  const overviewSrc = readSrc("components/settings/AppearanceOverviewSection.tsx");
  assert.match(overviewSrc, /<CalciteMark size=\{38\} \/>/);
  assert.match(overviewSrc, /data-testid="theme-reset-btn"/);
  assert.match(overviewSrc, /data-testid="theme-custom-badge"/);
  assert.match(overviewSrc, /<LiveAppearancePreview/);
  assert.match(overviewSrc, /data-testid="appearance-jump-customize"/);
  assert.match(overviewSrc, /data-testid="appearance-jump-vault"/);

  // 签名风格直出验证：Antigravity 纯黑 OLED / DeepSeek 冰白鲸蓝 / Claude 暖羊皮纸
  const ag = resolveTheme(buildPrefsFromCuratedStyle({ presetId: "sky-blue" }, "antigravity", { applyRecommendedScheme: true }));
  assert.equal(ag.canvasBg, "#000000");
  assert.equal(ag.colorScheme, "dark");

  const ds = resolveTheme(buildPrefsFromCuratedStyle({ presetId: "midnight-ink" }, "deepseek", { applyRecommendedScheme: true }));
  assert.equal(ds.canvasBg, "#F8FAFF");
  assert.equal(ds.accentColor, "#4D6BFE");
  assert.equal(ds.colorScheme, "light");

  const cl = resolveTheme(buildPrefsFromCuratedStyle({ presetId: "midnight-ink" }, "claude", { applyRecommendedScheme: true }));
  assert.equal(cl.canvasBg, "#FAF9F5");
  assert.equal(cl.accentColor, "#D97757");
  assert.equal(cl.colorScheme, "light");
});

test("5. 硬性工程门禁：全部外观 TSX 文件 <800 行、零硬编码黑白 hex、零 as any、零原生 select/dialog", () => {
  const rawHexBlackWhiteRe = /#(?:fff(?:fff)?|000(?:000)?)\b/i;
  for (const rel of OWNED_TSX_FILES) {
    const src = readSrc(rel);
    const lines = src.split(/\r?\n/).length;
    assert.ok(lines < 800, `${rel} 行数 ${lines} 超出 800 行红线`);
    assert.doesNotMatch(src, rawHexBlackWhiteRe, `${rel} 禁止硬编码黑白十六进制色值`);
    assert.doesNotMatch(src, /\bas\s+any\b/, `${rel} 禁止使用 as any`);
    assert.doesNotMatch(src, /<select[\s>]/i, `${rel} 禁止使用原生 <select>`);
    assert.doesNotMatch(src, /window\.(?:confirm|alert|prompt)/, `${rel} 禁止使用原生弹窗`);
  }
});
