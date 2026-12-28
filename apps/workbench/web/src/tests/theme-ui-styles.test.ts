import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readWorkbenchPagesSources, readWorkbenchStylesBundle } from "./support/read-sources.ts";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CALCITE_THEME_CHANGED_EVENT,
  COLOR_TONES,
  CURATED_UI_STYLES,
  DEFAULT_THEME_PRESET_ID,
  THEME_PRESETS,
  UI_DENSITY_OPTIONS,
  UI_STYLE_OPTIONS,
  applyThemeToDocument,
  buildPrefsFromColorTone,
  buildPrefsFromCuratedStyle,
  computeLogoGradientVars,
  getColorTone,
  getCuratedStyle,
  getThemePreset,
  isDarkTheme,
  readThemePrefs,
  resolveCuratedStylePalette,
  resolveTheme,
  writeThemePrefs,
  type ThemePrefs,
} from "../lib/theme-prefs.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const webSrc = resolve(__dirname, "..");
const readSrc = (rel: string): string => readFileSync(resolve(webSrc, rel), "utf8");

test("1. 主题预设清单：4 套浅色 + 3 套高质感暗黑模式（共 7 套）与 isDarkTheme 判定", () => {
  assert.equal(DEFAULT_THEME_PRESET_ID, "sky-blue");
  assert.equal(THEME_PRESETS.length, 7);

  const lightPresets = THEME_PRESETS.filter((p) => p.colorScheme === "light");
  const darkPresets = THEME_PRESETS.filter((p) => p.colorScheme === "dark");
  assert.deepEqual(
    lightPresets.map((p) => p.id),
    ["sky-blue", "warm-paper", "cloud-gray", "mist-green"],
  );
  assert.deepEqual(
    darkPresets.map((p) => p.id),
    ["midnight-ink", "comfy-graphite", "warm-obsidian"],
  );

  for (const preset of lightPresets) {
    assert.equal(isDarkTheme(preset), false, `${preset.id} 应为浅色主题`);
    assert.match(preset.textPrimary, /^#[0-9A-Fa-f]{6}$/);
  }
  for (const preset of darkPresets) {
    assert.equal(isDarkTheme(preset), true, `${preset.id} 应为夜间主题`);
    assert.match(preset.textPrimary, /^#[0-9A-Fa-f]{6}$/);
    assert.match(preset.textSecondary, /^#[0-9A-Fa-f]{6}$/);
    assert.match(preset.textMuted, /^#[0-9A-Fa-f]{6}$/);
  }

  const midnight = getThemePreset("midnight-ink");
  assert.equal(midnight.name, "深邃夜幕");
  assert.equal(midnight.canvasBg, "#0F172A");
  assert.equal(midnight.surfaceBg, "#182338");
  assert.equal(midnight.accentColor, "#38BDF8");

  const graphite = getThemePreset("comfy-graphite");
  assert.equal(graphite.name, "暗黑工坊");
  assert.equal(graphite.canvasBg, "#14161A");
  assert.equal(graphite.accentColor, "#F59E0B");

  const obsidian = getThemePreset("warm-obsidian");
  assert.equal(obsidian.name, "暖夜黑曜");
  assert.equal(obsidian.canvasBg, "#191714");
  assert.equal(obsidian.accentColor, "#EAB308");
});

test("2. UI 风格类型（studio / sharp / glass / editorial / brutalist）与界面密度（comfortable / compact）枚举", () => {
  assert.deepEqual(
    UI_STYLE_OPTIONS.map((o) => o.id),
    ["studio", "sharp", "glass", "editorial", "brutalist"],
  );
  assert.deepEqual(
    UI_DENSITY_OPTIONS.map((o) => o.id),
    ["comfortable", "compact"],
  );
});

test("3. resolveTheme 默认值、自定义覆盖、非法输入净化与向下兼容", () => {
  const defaultResolved = resolveTheme({ presetId: "sky-blue" });
  assert.equal(defaultResolved.colorScheme, "light");
  assert.equal(defaultResolved.uiStyle, "studio");
  assert.equal(defaultResolved.density, "comfortable");

  const customized = resolveTheme({
    presetId: "comfy-graphite",
    customCanvasBg: "#121418",
    customDotColor: "#3A4150",
    customDotSize: 2.3,
    customAccentColor: "#F97316",
    uiStyle: "sharp",
    density: "compact",
  });
  assert.equal(customized.colorScheme, "dark");
  assert.equal(customized.canvasBg, "#121418");
  assert.equal(customized.dotColor, "#3A4150");
  assert.equal(customized.dotSize, 2.3);
  assert.equal(customized.accentColor, "#F97316");
  assert.equal(customized.uiStyle, "sharp");
  assert.equal(customized.density, "compact");

  const sanitized = resolveTheme({
    presetId: "midnight-ink",
    customCanvasBg: "invalid",
    customDotSize: 999,
    uiStyle: "neon-broken" as unknown as ThemePrefs["uiStyle"],
    density: "ultra" as unknown as ThemePrefs["density"],
  });
  assert.equal(sanitized.canvasBg, "#0F172A");
  assert.equal(sanitized.dotSize, 3.2);
  assert.equal(sanitized.uiStyle, "studio");
  assert.equal(sanitized.density, "comfortable");
});

test("4. localStorage 读写持久化与旧版 calcite.themePrefs.v1 向下兼容", () => {
  const store = new Map<string, string>();
  const dispatched: Array<{ type: string; detail: unknown }> = [];
  const cssProps = new Map<string, string>();
  const fakeDoc = {
    documentElement: {
      dataset: {} as Record<string, string>,
      style: {
        colorScheme: "",
        setProperty: (k: string, v: string) => cssProps.set(k, v),
      },
    },
  };
  const fakeWin = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    },
    dispatchEvent: (ev: Event) => {
      dispatched.push({ type: ev.type, detail: (ev as CustomEvent).detail });
      return true;
    },
  };

  const g = globalThis as Record<string, unknown>;
  const prevWin = g.window;
  const prevDoc = g.document;
  g.window = fakeWin;
  g.document = fakeDoc;
  try {
    // 模拟旧版仅有 presetId 的持久化 JSON
    store.set("calcite.themePrefs.v1", JSON.stringify({ presetId: "warm-paper" }));
    const legacyPrefs = readThemePrefs();
    assert.equal(legacyPrefs.presetId, "warm-paper");
    const legacyResolved = resolveTheme(legacyPrefs);
    assert.equal(legacyResolved.uiStyle, "studio");
    assert.equal(legacyResolved.density, "comfortable");

    // 写入暗黑主题 + glass + compact
    const saved = writeThemePrefs({
      presetId: "warm-obsidian",
      uiStyle: "glass",
      density: "compact",
    });
    assert.equal(saved.id, "warm-obsidian");
    assert.equal(saved.uiStyle, "glass");
    assert.equal(saved.density, "compact");
    assert.equal(fakeDoc.documentElement.dataset.theme, "warm-obsidian");
    assert.equal(fakeDoc.documentElement.dataset.colorScheme, "dark");
    assert.equal(fakeDoc.documentElement.dataset.uiStyle, "glass");
    assert.equal(fakeDoc.documentElement.dataset.density, "compact");
    assert.equal(dispatched.at(-1)?.type, CALCITE_THEME_CHANGED_EVENT);

    // 再次读取应完整保留
    const reread = readThemePrefs();
    assert.equal(reread.presetId, "warm-obsidian");
    assert.equal(reread.uiStyle, "glass");
    assert.equal(reread.density, "compact");
  } finally {
    if (prevWin === undefined) delete g.window;
    else g.window = prevWin;
    if (prevDoc === undefined) delete g.document;
    else g.document = prevDoc;
  }
});

test("5. applyThemeToDocument 同步亮/暗两套全部语义 CSS 变量与 dataset", () => {
  const props = new Map<string, string>();
  const fakeDoc = {
    documentElement: {
      dataset: {} as Record<string, string>,
      style: {
        colorScheme: "",
        setProperty: (k: string, v: string) => props.set(k, v),
      },
    },
  };
  const g = globalThis as Record<string, unknown>;
  const prevDoc = g.document;
  g.document = fakeDoc;
  try {
    // 浅色主题基线
    const light = resolveTheme({ presetId: "sky-blue", uiStyle: "studio", density: "comfortable" });
    applyThemeToDocument(light);
    assert.equal(fakeDoc.documentElement.dataset.theme, "sky-blue");
    assert.equal(fakeDoc.documentElement.dataset.colorScheme, "light");
    assert.equal(fakeDoc.documentElement.dataset.uiStyle, "studio");
    assert.equal(fakeDoc.documentElement.dataset.density, "comfortable");
    assert.equal(fakeDoc.documentElement.style.colorScheme, "light");
    assert.equal(props.get("--primary-bg"), "#17171A");
    assert.equal(props.get("--primary-fg"), "#FFFDF9");
    assert.equal(props.get("--node-bg"), "#FFFFFF");

    // 暗色主题切换
    props.clear();
    const dark = resolveTheme({ presetId: "midnight-ink", uiStyle: "sharp", density: "compact" });
    applyThemeToDocument(dark);
    assert.equal(fakeDoc.documentElement.dataset.theme, "midnight-ink");
    assert.equal(fakeDoc.documentElement.dataset.colorScheme, "dark");
    assert.equal(fakeDoc.documentElement.dataset.uiStyle, "sharp");
    assert.equal(fakeDoc.documentElement.dataset.density, "compact");
    assert.equal(fakeDoc.documentElement.style.colorScheme, "dark");

    const requiredVars: Array<[string, string]> = [
      ["--calcite-canvas-bg", "#0F172A"],
      ["--calcite-dot-color", "#334155"],
      ["--calcite-canvas-dot", "#334155"],
      ["--canvas-bg", "#0F172A"],
      ["--canvas-dot", "#334155"],
      ["--calcite-topbar-bg", "#111B2E"],
      ["--topbar-bg", "#111B2E"],
      ["--drawer-bg", "#111B2E"],
      ["--console-bg", "#111B2E"],
      ["--shell-bg", "#0F172A"],
      ["--surface-0", "#0F172A"],
      ["--surface-1", "#182338"],
      ["--surface-2", "#1E293B"],
      ["--border", "#2B3A55"],
      ["--border-strong", "#3F5172"],
      ["--text-1", "#F1F5F9"],
      ["--text-2", "#CBD5E1"],
      ["--text-3", "#94A3B8"],
      ["--node-bg", "#182338"],
      ["--node-border", "#2B3A55"],
      ["--node-text-1", "#F1F5F9"],
      ["--node-text-2", "#CBD5E1"],
      ["--theme-accent", "#38BDF8"],
      ["--primary-bg", "#38BDF8"],
      ["--paper", "#0F172A"],
      ["--paper-2", "#111B2E"],
      ["--white", "#182338"],
      ["--ink", "#F1F5F9"],
    ];
    for (const [key, expected] of requiredVars) {
      assert.equal(props.get(key), expected, `${key} 应为 ${expected}`);
    }
    assert.ok(props.get("--primary-fg"), "--primary-fg 应有高对比文字色");
    assert.ok(props.get("--float-bg"), "--float-bg 应已写入");
    assert.ok(props.get("--surface-hover"), "--surface-hover 应已写入");
  } finally {
    if (prevDoc === undefined) delete g.document;
    else g.document = prevDoc;
  }
});

test("6. 静态门禁：styles.css 包含完整暗黑模式 + UI 风格 + 密度规则且 SettingsPage 接入完整", () => {
  const css = readWorkbenchStylesBundle();
  assert.match(css, /\[data-color-scheme="dark"\]/);
  assert.match(css, /\[data-ui-style="sharp"\]/);
  assert.match(css, /\[data-ui-style="glass"\]/);
  assert.match(css, /\[data-ui-style="editorial"\]/);
  assert.match(css, /\[data-ui-style="brutalist"\]/);
  assert.match(css, /\[data-density="compact"\]/);
  assert.match(css, /--calcite-logo-tile-1/);
  assert.match(css, /--calcite-logo-rim/);
  assert.match(css, /--calcite-logo-ridge/);

  const html = readFileSync(resolve(webSrc, "../index.html"), "utf8");
  assert.match(html, /<meta\s+name="color-scheme"\s+content="light dark"/);

  // 关键暗黑模式表面覆盖验证
  assert.match(css, /\[data-color-scheme="dark"\]\s+\.calcite-flow-node-card/);
  assert.match(css, /\[data-color-scheme="dark"\]\s+\.wiring-box-node/);
  assert.match(css, /\[data-color-scheme="dark"\]\s+\.pf-preview-card/);
  assert.match(css, /\[data-color-scheme="dark"\]\s+\.calcite-menu-content/);
  assert.match(css, /\[data-color-scheme="dark"\]\s+\.assistant-drawer/);
  assert.match(css, /\[data-color-scheme="dark"\]\s+\.calcite-md/);

  // Pages.tsx / features/graphs 挂载独立拆出的外观与习惯工作区（零原生 <select> + 完整静态接线门禁）
  const pages = readWorkbenchPagesSources();
  assert.doesNotMatch(pages, /<select[\s>]/i, "Pages / features 严禁使用原生 <select>");
  assert.match(pages, /<AppearanceSettingsWorkspace/);

  const appearanceBundle = [
    readSrc("components/settings/AppearanceSettingsWorkspace.tsx"),
    readSrc("components/settings/ThemePaletteSection.tsx"),
    readSrc("components/settings/SoftFxSection.tsx"),
    readSrc("components/settings/HabitsLanguageSection.tsx"),
  ].join("\n");
  assert.doesNotMatch(appearanceBundle, /<select[\s>]/i, "外观设置中心严禁使用原生 <select>");
  assert.match(appearanceBundle, /LOCALE_OPTIONS/);
  assert.match(appearanceBundle, /data-testid="theme-custom-badge"/);
  assert.match(appearanceBundle, /data-testid="theme-scheme-light"/);
  assert.match(appearanceBundle, /data-testid="theme-scheme-dark"/);
  assert.match(appearanceBundle, /data-testid=\{`ui-style-\$\{opt\.id\}`\}/);
  assert.match(appearanceBundle, /data-testid=\{`ui-density-\$\{opt\.id\}`\}/);
  assert.match(appearanceBundle, /data-testid=\{`locale-btn-\$\{opt\.id\}`\}/);
});

test("7. 双模架构：8 套独立 COLOR_TONES 与 8 套零重叠 CURATED_UI_STYLES 支持无损明暗切换", () => {
  assert.equal(COLOR_TONES.length, 8);
  assert.deepEqual(
    COLOR_TONES.map((t) => t.id),
    [
      "sky-calcite",
      "parchment-terracotta",
      "neutral-emerald",
      "oled-obsidian",
      "ice-whale",
      "iris-slate",
      "sage-mist",
      "amber-graphite",
    ],
  );
  for (const tone of COLOR_TONES) {
    assert.match(tone.light.canvasBg, /^#[0-9A-Fa-f]{6}$/);
    assert.match(tone.dark.canvasBg, /^#[0-9A-Fa-f]{6}$/);
    assert.match(tone.light.accentColor, /^#[0-9A-Fa-f]{6}$/);
    assert.match(tone.dark.accentColor, /^#[0-9A-Fa-f]{6}$/);
    assert.match(tone.light.edgeColor, /^#[0-9A-Fa-f]{6}$/);
    assert.match(tone.dark.edgeColor, /^#[0-9A-Fa-f]{6}$/);
  }

  assert.equal(CURATED_UI_STYLES.length, 8);
  assert.deepEqual(
    CURATED_UI_STYLES.map((s) => s.id),
    ["calcite", "claude", "chatgpt", "antigravity", "deepseek", "linear", "notion", "geek-workshop"],
  );

  // Antigravity 默认推荐纯黑 OLED 暗色，切晴日时保留 antigravity + oled-obsidian 风格与 brutalist 外观
  const agPrefs = buildPrefsFromCuratedStyle({ presetId: "sky-blue" }, "antigravity");
  const agDark = resolveTheme(agPrefs);
  assert.equal(agDark.curatedStyleId, "antigravity");
  assert.equal(agDark.toneId, "oled-obsidian");
  assert.equal(agDark.colorScheme, "dark");
  assert.equal(agDark.canvasBg, "#000000");
  assert.equal(agDark.uiStyle, "brutalist");
  assert.equal(agDark.backdrop.pattern, "cross");
  assert.equal(agDark.backdrop.opacity, 0.3);

  const agLight = resolveTheme({ ...agPrefs, schemePreference: "light" });
  assert.equal(agLight.curatedStyleId, "antigravity");
  assert.equal(agLight.toneId, "oled-obsidian");
  assert.equal(agLight.colorScheme, "light");
  assert.equal(agLight.canvasBg, "#FAFAFC");
  assert.equal(agLight.uiStyle, "brutalist");
  assert.equal(agLight.backdrop.pattern, "cross");
  assert.equal(agLight.backdrop.opacity, 0.42);

  // Notion 纸墨定制色板与 ChatGPT 单色 CTA 覆盖
  const notionLight = resolveCuratedStylePalette("notion", "light");
  assert.equal(notionLight.canvasBg, "#F7F6F3");
  assert.equal(notionLight.accentColor, "#B7791F");
  const notionDark = resolveCuratedStylePalette("notion", "dark");
  assert.equal(notionDark.canvasBg, "#191919");
  assert.equal(notionDark.accentColor, "#D69E2E");

  const gptPrefs = buildPrefsFromCuratedStyle({ presetId: "sky-blue" }, "chatgpt");
  const gptLight = resolveTheme(gptPrefs);
  assert.equal(gptLight.primaryBg, "#0D0D0D");
  assert.equal(gptLight.primaryFg, "#FFFFFF");
  const gptDark = resolveTheme({ ...gptPrefs, schemePreference: "dark" });
  assert.equal(gptDark.primaryBg, "#ECECEC");
  assert.equal(gptDark.primaryFg, "#171717");

  // 独立双模色调切换不丢弃用户 UI 风格与当前昼夜模式
  const tonePrefs = buildPrefsFromColorTone(
    { presetId: "midnight-ink", schemePreference: "dark", uiStyle: "editorial" },
    "ice-whale",
  );
  const iceDark = resolveTheme(tonePrefs);
  assert.equal(iceDark.toneId, "ice-whale");
  assert.equal(iceDark.curatedStyleId, null);
  assert.equal(iceDark.colorScheme, "dark");
  assert.equal(iceDark.canvasBg, getColorTone("ice-whale").dark.canvasBg);
  assert.equal(iceDark.uiStyle, "editorial");

  const iceLight = resolveTheme({ ...tonePrefs, schemePreference: "light" });
  assert.equal(iceLight.toneId, "ice-whale");
  assert.equal(iceLight.colorScheme, "light");
  assert.equal(iceLight.canvasBg, getColorTone("ice-whale").light.canvasBg);

  // 旧版 presetId 仅切 schemePreference 时也自动映射到对应双模色调而不丢弃暖纸/护眼色系
  const warmDark = resolveTheme({ presetId: "warm-paper", schemePreference: "dark" });
  assert.equal(warmDark.toneId, "parchment-terracotta");
  assert.equal(warmDark.colorScheme, "dark");
  assert.equal(warmDark.canvasBg, "#1F1E1D");
  assert.ok(getCuratedStyle("deepseek")?.recommendedScheme === "light");
});

test("8. applyThemeToDocument 动态 Logo 渐变变量（OKLAB、零 glareWhite）与 primaryBg/primaryFg 覆盖", () => {
  const props = new Map<string, string>();
  const fakeDoc = {
    documentElement: {
      dataset: {} as Record<string, string>,
      style: {
        colorScheme: "",
        setProperty: (k: string, v: string) => props.set(k, v),
      },
    },
  };
  const g = globalThis as Record<string, unknown>;
  const prevDoc = g.document;
  g.document = fakeDoc;
  try {
    const agDark = resolveTheme(buildPrefsFromCuratedStyle({ presetId: "sky-blue" }, "antigravity"));
    applyThemeToDocument(agDark);
    assert.equal(fakeDoc.documentElement.dataset.tone, "oled-obsidian");
    assert.equal(fakeDoc.documentElement.dataset.curatedStyle, "antigravity");
    assert.equal(fakeDoc.documentElement.dataset.uiStyle, "brutalist");
    assert.equal(fakeDoc.documentElement.style.colorScheme, "dark");

    const darkLogoVars = computeLogoGradientVars(true);
    for (const key of Object.keys(darkLogoVars)) {
      const val = props.get(key);
      assert.ok(val && val.includes("color-mix(in oklab,"), `${key} 应使用 OKLAB color-mix`);
      assert.doesNotMatch(val, /#ffffff/i, `${key} 夜间模式禁止使用纯白 glareWhite`);
    }

    props.clear();
    const gptLight = resolveTheme(buildPrefsFromCuratedStyle({ presetId: "sky-blue" }, "chatgpt"));
    applyThemeToDocument(gptLight);
    assert.equal(props.get("--primary-bg"), "#0D0D0D");
    assert.equal(props.get("--primary-fg"), "#FFFFFF");
    assert.ok(props.get("--calcite-logo-tile-1")?.includes("color-mix(in oklab,"));
  } finally {
    if (prevDoc === undefined) delete g.document;
    else g.document = prevDoc;
  }
});
