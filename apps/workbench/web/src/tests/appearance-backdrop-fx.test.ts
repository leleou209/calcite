import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  readCanvasUnitSources,
  readPrefabFactoryUnitSources,
  readWorkbenchPagesSources,
} from "./support/read-sources.ts";
import {
  BACKDROP_CATALOG,
  FX_PROFILES,
  MAX_SAVED_APPEARANCE_PROFILES,
  PERSONALITY_PACKS,
  applyAppearanceProfile,
  applyThemeToDocument,
  buildBackdropSvgData,
  buildPrefsFromCuratedStyle,
  buildPrefsFromPersonalityPack,
  computeBackdropMetrics,
  deleteAppearanceProfile,
  exportAppearanceJson,
  exportAppearanceProfileJson,
  getBackdropSpec,
  getPersonalityPack,
  importAppearanceJson,
  isNotebookPattern,
  patchThemePrefs,
  readThemePrefs,
  renameAppearanceProfile,
  resolveTheme,
  saveCurrentAppearanceProfile,
  writeThemePrefs,
} from "../lib/appearance/index.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const webSrc = resolve(__dirname, "..");
const readSrc = (rel: string): string => readFileSync(resolve(webSrc, rel), "utf8");

test("1. 背格目录包含方解石原生点阵 + 4 种作业本 + 工程/几何/纯净（共 10 种）且非点阵默认淡化", () => {
  assert.equal(BACKDROP_CATALOG.length, 10);
  const ids = BACKDROP_CATALOG.map((item) => item.id);
  assert.deepEqual(ids, [
    "dots",
    "notebook-ruled",
    "notebook-grid",
    "notebook-composition",
    "notebook-cornell",
    "cross",
    "blueprint",
    "isometric",
    "hex",
    "blank",
  ]);

  // 点阵保留方解石原版不透明度；其余作业本与工程网格默认柔和淡化
  const dots = getBackdropSpec("dots");
  assert.equal(dots.defaultOpacityLight, 1.0);
  assert.equal(dots.defaultOpacityDark, 1.0);

  for (const spec of BACKDROP_CATALOG) {
    if (spec.id === "dots" || spec.id === "blank") continue;
    assert.ok(spec.defaultOpacityLight <= 0.5, `${spec.id} 浅色背格默认不透明度应柔和淡化 (<=0.5)`);
    assert.ok(spec.defaultOpacityDark <= 0.36, `${spec.id} 夜间背格默认不透明度应柔和淡化 (<=0.36)`);
  }

  assert.equal(isNotebookPattern("notebook-ruled"), true);
  assert.equal(isNotebookPattern("notebook-grid"), true);
  assert.equal(isNotebookPattern("notebook-composition"), true);
  assert.equal(isNotebookPattern("notebook-cornell"), true);
  assert.equal(isNotebookPattern("dots"), false);
  assert.equal(isNotebookPattern("blueprint"), false);
});

test("2. 8 套色彩 × 背格联动个性套组：背格联动开关生效且不破坏用户保留字段", () => {
  assert.equal(PERSONALITY_PACKS.length, 8);
  const warmNotebook = getPersonalityPack("warm-notebook");
  assert.ok(warmNotebook);

  const linkedPrefs = buildPrefsFromPersonalityPack(
    warmNotebook,
    { presetId: "sky-blue", density: "compact", backdrop: { snapToBackdropGrid: true } },
    true,
  );
  const resolvedLinked = resolveTheme(linkedPrefs);
  assert.equal(resolvedLinked.id, "warm-paper");
  assert.equal(resolvedLinked.density, "compact");
  assert.equal(resolvedLinked.backdrop.pattern, "notebook-ruled");
  assert.equal(resolvedLinked.backdrop.snapToBackdropGrid, true);
  assert.ok(resolvedLinked.backdrop.opacity <= 0.5, "暖纸横线作业本默认应为淡雅不透明度");

  // 关闭联动时切换个性包保留用户原本的背格模式
  const unlinkedPrefs = buildPrefsFromPersonalityPack(
    warmNotebook,
    { presetId: "sky-blue", backdrop: { pattern: "blueprint", gap: 32 } },
    false,
  );
  const resolvedUnlinked = resolveTheme(unlinkedPrefs);
  assert.equal(resolvedUnlinked.id, "warm-paper");
  assert.equal(resolvedUnlinked.backdrop.pattern, "blueprint");
  assert.equal(resolvedUnlinked.backdrop.gap, 32);
});

test("3. 背格几何计算：viewport 平移缩放同步、LOD 淡化且彻底无红蓝修订边线", () => {
  const theme = resolveTheme({
    presetId: "warm-paper",
    backdrop: {
      pattern: "notebook-ruled",
      gap: 28,
      weight: 1.0,
      opacity: 0.44,
      adaptiveZoomFade: true,
    },
  });

  const mNormal = computeBackdropMetrics(theme.backdrop, { x: 140, y: -60, zoom: 1 });
  assert.equal(mNormal.scaledGap, 28);
  assert.equal(mNormal.lodFactor, 1, "100% 缩放时 LOD 因子为 1");

  const mZoomOut = computeBackdropMetrics(theme.backdrop, { x: 0, y: 0, zoom: 0.35 });
  assert.ok(mZoomOut.lodFactor < 0.3, "缩小至 35% 时次级纹路应自动淡化");

  assert.equal(theme.backdrop.showMarginLine, false, "背格不得默认渲染红/蓝修订边线");
  const svgData = buildBackdropSvgData(theme.backdrop, { x: 0, y: 0, zoom: 1 }, "test");
  assert.equal(svgData.hasMajorLayer, false);

  const gridTheme = resolveTheme({
    presetId: "mist-green",
    backdrop: { pattern: "notebook-grid", showMajorLines: true },
  });
  assert.equal(buildBackdropSvgData(gridTheme.backdrop, { x: 0, y: 0, zoom: 1 }, "test").hasMajorLayer, true);

  const backdropSrc = readSrc("components/canvas/CanvasBackdrop.tsx");
  assert.doesNotMatch(backdropSrc, /marginLineColor|marginX/, "CanvasBackdrop 不得绘制红/蓝修订边线");
});

test("4. 软特效 Token 与性能总档：applyThemeToDocument 同步全部 --fx-* / --ui-radius-* 与 dataset", () => {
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
    const perfSpec = FX_PROFILES.find((f) => f.id === "performance")!;
    const perfTheme = resolveTheme({
      presetId: "midnight-ink",
      uiStyle: "glass",
      backdrop: { pattern: "blueprint", opacity: 0.2 },
      fx: perfSpec.patch(true, "glass"),
    });
    applyThemeToDocument(perfTheme);

    assert.equal(fakeDoc.documentElement.dataset.backdrop, "blueprint");
    assert.equal(fakeDoc.documentElement.dataset.fxProfile, "performance");
    assert.equal(fakeDoc.documentElement.dataset.fxGlass, "off");
    assert.equal(fakeDoc.documentElement.dataset.fxGlow, "off");
    assert.equal(fakeDoc.documentElement.dataset.fxHalo, "off");
    assert.equal(fakeDoc.documentElement.dataset.fxEdgeFlow, "off");
    assert.equal(fakeDoc.documentElement.dataset.fxMotion, "reduced");
    assert.equal(props.get("--fx-glass-blur"), "0px");
    assert.equal(props.get("--fx-grain-opacity"), "0");
    assert.equal(props.get("--fx-vignette-opacity"), "0");
    assert.equal(props.get("--fx-motion-scale"), "0");
  } finally {
    if (prevDoc === undefined) delete g.document;
    else g.document = prevDoc;
  }
});

test("5. 局部 patch、我的皮肤槽位保存/删除与 JSON 导入导出闭环", () => {
  const store = new Map<string, string>();
  const fakeDoc = {
    documentElement: {
      dataset: {} as Record<string, string>,
      style: { colorScheme: "", setProperty: () => {} },
    },
  };
  const fakeWin = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    },
    dispatchEvent: () => true,
  };
  const g = globalThis as Record<string, unknown>;
  const prevWin = g.window;
  const prevDoc = g.document;
  g.window = fakeWin;
  g.document = fakeDoc;
  try {
    writeThemePrefs({ presetId: "warm-paper" });
    const patched = patchThemePrefs({
      backdrop: { pattern: "notebook-grid", opacity: 0.4, gap: 24 },
      fx: { paperGrainOpacity: 0.04, canvasVignette: 0.1 },
    });
    assert.equal(patched.backdrop.pattern, "notebook-grid");
    assert.equal(patched.backdrop.opacity, 0.4);
    assert.equal(patched.fx.paperGrainOpacity, 0.04);

    const { resolved: withSkin, profile } = saveCurrentAppearanceProfile("我的数学本");
    assert.equal(withSkin.savedProfiles.length, 1);
    assert.equal(withSkin.savedProfiles[0]?.name, "我的数学本");

    const renamed = renameAppearanceProfile(profile.id, "几何手账本");
    assert.equal(renamed.savedProfiles[0]?.name, "几何手账本");
    const singleExport = exportAppearanceProfileJson(profile.id);
    assert.ok(singleExport && singleExport.includes("几何手账本"));

    const exported = exportAppearanceJson();
    writeThemePrefs(buildPrefsFromCuratedStyle(readThemePrefs(), "linear"));
    assert.equal(readThemePrefs().curatedStyleId, "linear");

    const applied = applyAppearanceProfile(profile.id);
    assert.equal(applied.id, "warm-paper");
    assert.equal(applied.backdrop.pattern, "notebook-grid");
    assert.equal(applied.savedProfiles.length, 1);

    writeThemePrefs({ presetId: "midnight-ink", backdrop: { pattern: "dots" } });
    assert.equal(readThemePrefs().presetId, "midnight-ink");

    const imported = importAppearanceJson(exported);
    assert.equal(imported.id, "warm-paper");
    assert.equal(imported.backdrop.pattern, "notebook-grid");
    assert.equal(imported.savedProfiles.length, 1, "导入不应清空已有我的皮肤槽位");

    const afterDel = deleteAppearanceProfile(profile.id);
    assert.equal(afterDel.savedProfiles.length, 0);

    // 风格仓库支持扩展至 24 个槽位上限
    assert.equal(MAX_SAVED_APPEARANCE_PROFILES, 24);
    for (let i = 0; i < 26; i += 1) {
      saveCurrentAppearanceProfile(`风格方案 ${i + 1}`);
    }
    assert.equal(readThemePrefs().savedProfiles?.length, 24);
  } finally {
    if (prevWin === undefined) delete g.window;
    else g.window = prevWin;
    if (prevDoc === undefined) delete g.document;
    else g.document = prevDoc;
  }
});

test("6. 静态架构门禁：CanvasBackdrop 接入主/子画布、点阵沿用原生 React Flow Dots、Pages.tsx 剥离外观巨石", () => {
  const backdropSrc = readSrc("components/canvas/CanvasBackdrop.tsx");
  assert.match(backdropSrc, /effectivePattern === "dots"/);
  assert.match(backdropSrc, /<Background[\s\S]*?variant=\{BackgroundVariant\.Dots\}/);

  const flowCanvasSrc = readCanvasUnitSources();
  assert.match(flowCanvasSrc, /<CanvasBackdrop/);
  assert.match(flowCanvasSrc, /snapToGrid=\{theme\.backdrop\.snapToBackdropGrid\}/);

  const prefabFactorySrc = readPrefabFactoryUnitSources();
  assert.match(prefabFactorySrc, /<CanvasBackdrop/);
  assert.match(prefabFactorySrc, /forceNativeDots=\{!theme\.backdrop\.syncSubCanvas\}/);

  const pagesSrc = readWorkbenchPagesSources();
  assert.match(pagesSrc, /<AppearanceSettingsWorkspace/);

  const settingsFiles = [
    readSrc("components/settings/AppearanceSettingsWorkspace.tsx"),
    readSrc("components/settings/LiveAppearancePreview.tsx"),
    readSrc("components/settings/ThemePaletteSection.tsx"),
    readSrc("components/settings/CanvasBackdropSection.tsx"),
    readSrc("components/settings/SoftFxSection.tsx"),
    readSrc("components/settings/HabitsLanguageSection.tsx"),
  ].join("\n");
  assert.doesNotMatch(settingsFiles, /<select[\s>]/i, "外观设置中心严禁使用原生 <select>");
});
