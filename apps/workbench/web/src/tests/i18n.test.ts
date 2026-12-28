import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  CALCITE_LOCALE_CHANGED_EVENT,
  DEFAULT_LOCALE,
  LOCALE_OPTIONS,
  applyLocaleToDocument,
  localizeNodeClass,
  localizePaletteGroup,
  localizePrefab,
  readLocale,
  saveLocale,
  t,
  type LocaleId,
} from "../lib/i18n.ts";
import { NODE_CLASS_REGISTRY, PALETTE_GROUPS } from "../lib/node-kind-registry.ts";
import type { NodeClassId, Prefab } from "../types.ts";

const ALL_NODE_CLASSES: readonly NodeClassId[] = [
  "resource",
  "delivery",
  "agent",
  "verifier",
  "media_image",
  "media_video",
  "bundle_ops",
  "knowledge",
  "script",
  "gate",
  "chamber",
  "subgraph",
  "wiring",
];

function makePrefab(partial: Partial<Prefab> & Pick<Prefab, "id" | "name" | "description">): Prefab {
  return {
    category: "agent",
    icon: "bot",
    primitive: "worker",
    version: 1,
    defaults: {},
    ...partial,
  };
}

test("i18n public contract: defaults, options, and Node/SSR safety", () => {
  assert.equal(DEFAULT_LOCALE, "zh-CN");
  assert.equal(CALCITE_LOCALE_CHANGED_EVENT, "calcite:locale-changed");
  assert.equal(LOCALE_OPTIONS.length, 2);
  assert.deepEqual(
    LOCALE_OPTIONS.map((o) => o.id),
    ["zh-CN", "en-US"],
  );
  assert.equal(readLocale(), "zh-CN");
  assert.doesNotThrow(() => applyLocaleToDocument("en-US"));
});

test("readLocale & saveLocale persist to localStorage, update document, dispatch event, and bridge desktop prefs", () => {
  const storage = new Map<string, string>();
  const dispatched: Array<{ type: string; detail: unknown }> = [];
  const desktopWrites: Array<{ key: string; value: unknown }> = [];

  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevDocument = (globalThis as Record<string, unknown>).document;

  const mockDocumentElement = { lang: "", dataset: {} as Record<string, string> };
  const mockWindow = {
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, value);
      },
    },
    dispatchEvent: (event: Event) => {
      dispatched.push({
        type: event.type,
        detail: (event as CustomEvent).detail,
      });
      return true;
    },
    calciteDesktop: {
      isDesktop: true,
      platform: "win32",
      getDaemonConnection: async () => ({ baseUrl: "", token: "" }),
      pickDirectory: async () => null,
      pickFiles: async () => [],
      getPathForFile: () => "",
      revealInFolder: async () => undefined,
      notify: () => undefined,
      writePref: async (key: string, value: unknown) => {
        desktopWrites.push({ key, value });
        return true;
      },
    },
  };

  try {
    (globalThis as Record<string, unknown>).window = mockWindow;
    (globalThis as Record<string, unknown>).document = { documentElement: mockDocumentElement };

    // Missing or invalid values fall back to zh-CN
    assert.equal(readLocale(), "zh-CN");
    storage.set("calcite.locale.v1", "fr-FR");
    assert.equal(readLocale(), "zh-CN");

    // Save en-US
    const saved = saveLocale("en-US");
    assert.equal(saved, "en-US");
    assert.equal(storage.get("calcite.locale.v1"), "en-US");
    assert.equal(readLocale(), "en-US");
    assert.equal(mockDocumentElement.lang, "en-US");
    assert.equal(mockDocumentElement.dataset.locale, "en-US");
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0]?.type, CALCITE_LOCALE_CHANGED_EVENT);
    assert.equal(dispatched[0]?.detail, "en-US");
    assert.deepEqual(desktopWrites, [{ key: "locale", value: "en-US" }]);

    // Save back to zh-CN
    const savedZh = saveLocale("zh-CN");
    assert.equal(savedZh, "zh-CN");
    assert.equal(readLocale(), "zh-CN");
    assert.equal(mockDocumentElement.lang, "zh-CN");
    assert.equal(mockDocumentElement.dataset.locale, "zh-CN");
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
    if (prevDocument === undefined) {
      delete (globalThis as Record<string, unknown>).document;
    } else {
      (globalThis as Record<string, unknown>).document = prevDocument;
    }
  }
});

test("t() covers topbar 5 spaces, topbar controls, and settings appearance/language keys in both locales", () => {
  const expectedPairs: Array<[Parameters<typeof t>[0], string, string]> = [
    ["nav.canvas", "画布", "Canvas"],
    ["nav.graphs", "产线与版本", "Pipelines & Versions"],
    ["nav.factory", "预制件工厂", "Prefab Factory"],
    ["nav.runRoom", "运行室", "Run Room"],
    ["nav.settings", "设置", "Settings"],
    ["topbar.resources", "资源", "Resources"],
    ["topbar.assistant", "AI 助手", "AI Assistant"],
    ["topbar.save", "保存版本", "Save Version"],
    ["topbar.dirtySave", "有改动 · 保存版本", "Modified · Save Version"],
    ["topbar.saving", "保存中…", "Saving…"],
    ["topbar.saved", "已保存", "Saved"],
    ["topbar.run", "运行", "Run"],
    ["topbar.running", "运行中", "Running"],
    ["topbar.switchWorkspace", "切换项目", "Switch Project"],
    ["topbar.switchGraph", "切换产线", "Switch Pipeline"],
    ["topbar.noGraph", "暂无产线", "No Pipelines"],
    ["topbar.newGraph", "+ 新建产线…", "+ New Pipeline…"],
    ["topbar.runTitle", "运行当前产线", "Run current pipeline"],
    ["graphs.tabGallery", "全部产线", "All Pipelines"],
    ["graphs.newGraph", "新建产线", "New Pipeline"],
    ["graphs.galleryTitle", "产线库", "Pipeline Library"],
  ];

  for (const [key, zh, en] of expectedPairs) {
    assert.equal(t(key, "zh-CN"), zh, `zh-CN mismatch for ${key}`);
    assert.equal(t(key, "en-US"), en, `en-US mismatch for ${key}`);
    assert.doesNotMatch(en, /[\u4e00-\u9fff]/, `en-US must not leak CJK for ${key}`);
  }

  const settingsKeys: Array<Parameters<typeof t>[0]> = [
    "settings.appearance",
    "settings.lightThemes",
    "settings.darkThemes",
    "settings.uiStyle",
    "settings.density",
    "settings.language",
    "settings.languageHint",
    "settings.customColors",
    "settings.resetTheme",
  ];
  for (const key of settingsKeys) {
    const zh = t(key, "zh-CN");
    const en = t(key, "en-US");
    assert.ok(zh.length > 0 && zh !== key, `missing zh-CN value for ${key}`);
    assert.ok(en.length > 0 && en !== key, `missing en-US value for ${key}`);
    assert.notEqual(zh, en, `zh-CN and en-US should differ for ${key}`);
  }
});

test("localizePrefab handles canonical English, builtin fallback, custom ws:* passthrough, and zh-CN", () => {
  // 1) Prefab with explicit canonical English
  const withCanonical = makePrefab({
    id: "builtin:engineer",
    name: "代码工程师",
    description: "读写文件、执行命令",
    builtin: true,
    canonical: {
      nameEn: "Software Engineer",
      descriptionEn: "Edits repository files and runs shell commands safely",
      usageHintEn: "Use for implementation tasks",
    },
  });
  assert.deepEqual(localizePrefab(withCanonical, "en-US"), {
    name: "Software Engineer",
    description: "Edits repository files and runs shell commands safely",
  });
  assert.deepEqual(localizePrefab(withCanonical, "zh-CN"), {
    name: "代码工程师",
    description: "读写文件、执行命令",
  });

  // 2) Builtin prefab without canonical falls back to built-in English map
  const builtinFallback = makePrefab({
    id: "builtin:wiring-reroute",
    name: "线头（过线点）",
    description: "纯布线过线折点",
    builtin: true,
  });
  const enFallback = localizePrefab(builtinFallback, "en-US");
  assert.equal(enFallback.name, "Reroute Dot");
  assert.ok(enFallback.description.toLowerCase().includes("wiring"));
  assert.deepEqual(localizePrefab(builtinFallback, "zh-CN"), {
    name: "线头（过线点）",
    description: "纯布线过线折点",
  });

  // 3) User-authored ws:* prefab preserves name/description verbatim in both locales
  const customWs = makePrefab({
    id: "ws:brand-copywriter",
    name: "品牌主笔",
    description: "按品牌手册润色产品发布文案",
    builtin: false,
  });
  for (const loc of ["zh-CN", "en-US"] as readonly LocaleId[]) {
    assert.deepEqual(localizePrefab(customWs, loc), {
      name: "品牌主笔",
      description: "按品牌手册润色产品发布文案",
    });
  }
});

test("localizeNodeClass covers all 13 NodeClassId values including wiring", () => {
  assert.equal(ALL_NODE_CLASSES.length, 13);
  for (const nodeClass of ALL_NODE_CLASSES) {
    const zh = localizeNodeClass(nodeClass, "zh-CN");
    const en = localizeNodeClass(nodeClass, "en-US");
    assert.equal(zh, NODE_CLASS_REGISTRY[nodeClass].label, `zh-CN label mismatch for ${nodeClass}`);
    assert.ok(en.length > 0 && en !== nodeClass, `en-US label missing for ${nodeClass}`);
    assert.notEqual(zh, en, `en-US label should differ from zh-CN for ${nodeClass}`);
  }
});

test("localizePaletteGroup covers all 10 palette groups and passes through unknown keys", () => {
  assert.equal(PALETTE_GROUPS.length, 10);
  for (const group of PALETTE_GROUPS) {
    const zh = localizePaletteGroup(group.key, "zh-CN");
    const en = localizePaletteGroup(group.key, "en-US");
    assert.equal(zh, group.label, `zh-CN palette group mismatch for ${group.key}`);
    assert.ok(en.length > 0 && en !== group.key, `en-US palette group missing for ${group.key}`);
    assert.notEqual(zh, en, `en-US palette group should differ from zh-CN for ${group.key}`);
  }
  assert.equal(localizePaletteGroup("unknown-group", "en-US"), "unknown-group");
});

test("Shell.tsx integrates useLocale and t from i18n.ts", () => {
  const shellSrc = readFileSync(resolve(import.meta.dirname, "../components/Shell.tsx"), "utf8");
  assert.match(shellSrc, /from "\.\.\/lib\/i18n\.ts"/);
  assert.match(shellSrc, /useLocale\(\)/);
  assert.match(shellSrc, /t\("topbar\.brandName",\s*locale\)/);
  assert.match(shellSrc, /t\("topbar\.assistant",\s*locale\)/);
});
