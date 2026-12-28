/**
 * 内置组件管理偏好与持久化中心（零第三方依赖，可被 Node 原生单测直接导入）：
 * 覆盖五大模块：
 * 1. 内置浏览器（BrowserDock）：启停、三档全局 Cookies / Session 策略、第三方 Cookie 拦截、代理跟随与会话重置；
 * 2. 内置电脑操控（Desktop Control）：启停、后台静默/前台悬浮/严格确认三模式、人为动鼠标暂停、多实例隔离测试配置；
 * 3. EL 画布（Excalidraw）：启停、保存目录、.excalidraw / Obsidian .excalidraw.md 格式、.excalidrawlib 素材库仓库、网格/导出设置；
 * 4. 工作台编辑器（WorkbenchEditorModal）：启停、子功能块独立开关、代码排版与变量自动补全偏好；
 * 5. 未来内置组件扩展预留（内置终端 / 数据库查看器 / PDF 批注器）。
 */

export type BuiltinComponentSubpage =
  | "browser"
  | "desktop"
  | "terminal"
  | "collab-table"
  | "excalidraw"
  | "editor"
  | "extensions";

export type TerminalDefaultShell = "powershell" | "cmd" | "bash";

export interface TerminalComponentPrefs {
  enabled: boolean;
  defaultShell: TerminalDefaultShell;
  fontSize: number;
  maxOutputLines: number;
  confirmDangerousCommands: boolean;
}

export interface CollabTableComponentPrefs {
  enabled: boolean;
  defaultExportFormat: "csv" | "jsonl";
  compactRows: boolean;
}

export type BrowserCookiePolicy = "persistent" | "session" | "incognito";

export type BrowserSearchEngineId = "bing" | "google" | "baidu" | "duckduckgo" | "custom";

export type DesktopExecutionVisibility = "background_preferred" | "foreground_hud" | "foreground_confirm";

export type DesktopMultiInstanceIsolation = "shared_desktop" | "isolated_windows" | "virtual_desktop";

export type ExcalidrawDefaultFormat = "excalidraw" | "obsidian_md";

export interface BrowserComponentPrefs {
  enabled: boolean;
  /** 三档全局 Cookies 策略：persistent（持久化）/ session（仅本次会话内存）/ incognito（无痕禁用落盘）。 */
  cookiePolicy: BrowserCookiePolicy;
  blockThirdPartyCookies: boolean;
  followSystemProxy: boolean;
  allowBackgroundRun: boolean;
  defaultHomeUrl: string;
  /** 默认搜索引擎（地址栏与新标签页搜索框共用）。 */
  searchEngineId: BrowserSearchEngineId;
  /** 自定义搜索引擎 URL 模板（需包含 `%s` 占位符，例如 `https://www.google.com/search?q=%s`）。 */
  customSearchUrlTemplate: string;
  /** 当存在全局收藏夹条目时，是否在浏览器地址栏下方展示紧凑书签栏。 */
  showBookmarksBar: boolean;
  /** 每次点击「一键清除 Cookies 与站点数据」递增，用于立即重建干净 webview 分区。 */
  sessionResetNonce: number;
}

export interface DesktopControlComponentPrefs {
  /** 执行显隐模式：后台静默优先 / 前台可见+悬浮提示 / 严格前台+每步确认。 */
  executionVisibility: DesktopExecutionVisibility;
  /** 检测到用户主动移动鼠标时自动暂停操控。 */
  pauseOnUserMouseMove: boolean;
  /** 多实例隔离测试方向配置。 */
  multiInstance: {
    enabled: boolean;
    maxConcurrentInstances: number;
    isolationMode: DesktopMultiInstanceIsolation;
    autoCleanupTestWindows: boolean;
  };
}

export interface ExcalidrawLibraryItem {
  id: string;
  name: string;
  source: "builtin" | "local" | "url";
  location: string;
  enabled: boolean;
  descriptionZh?: string;
  descriptionEn?: string;
}

export interface ExcalidrawComponentPrefs {
  enabled: boolean;
  defaultSaveDir: string;
  defaultFileFormat: ExcalidrawDefaultFormat;
  showGrid: boolean;
  followTheme: boolean;
  autoSaveIntervalSec: number;
  exportScale: 1 | 2 | 3;
  exportWithBackground: boolean;
  libraries: ExcalidrawLibraryItem[];
}

export interface EditorSubmoduleToggles {
  codeMarkdown: boolean;
  imageStudio: boolean;
  mediaPlayer: boolean;
  officePreview: boolean;
  excalidrawTab: boolean;
}

export interface EditorComponentPrefs {
  enabled: boolean;
  modules: EditorSubmoduleToggles;
  fontSize: number;
  wordWrap: boolean;
  tabSize: 2 | 4;
  lineNumbers: boolean;
  codeFolding: boolean;
  variableAutocomplete: boolean;
  autoSave: boolean;
}

export interface FutureExtensionSlot {
  id: "collab-review-board" | "pdf-annotator" | "media-timeline";
  nameZh: string;
  nameEn: string;
  descZh: string;
  descEn: string;
  phase: string;
  watchlist: boolean;
}

export interface BuiltinComponentsPrefsSnapshot {
  schemaVersion: 1;
  activeSubpage: BuiltinComponentSubpage;
  browser: BrowserComponentPrefs;
  desktop: DesktopControlComponentPrefs;
  terminal: TerminalComponentPrefs;
  collabTable: CollabTableComponentPrefs;
  excalidraw: ExcalidrawComponentPrefs;
  editor: EditorComponentPrefs;
  extensionsWatchlist: Record<string, boolean>;
}

export const BUILTIN_COMPONENTS_STORAGE_KEY = "calcite.builtinComponentsPrefs.v1";

export const BUILTIN_EXCALIDRAW_LIBRARIES: ReadonlyArray<ExcalidrawLibraryItem> = [
  {
    id: "builtin-flowchart",
    name: "流程图与架构基元",
    source: "builtin",
    location: "builtin://excalidraw/flowchart-kit.excalidrawlib",
    enabled: true,
    descriptionZh: "泳道、节点框、判断菱形与数据存储图标",
    descriptionEn: "Swimlanes, architecture blocks, decision diamonds, and storage shapes",
  },
  {
    id: "builtin-ui-wireframe",
    name: "产品线框与界面组件",
    source: "builtin",
    location: "builtin://excalidraw/wireframe-ui.excalidrawlib",
    enabled: true,
    descriptionZh: "窗口壳、侧栏菜单、卡片、弹窗与按钮草图组件",
    descriptionEn: "Window shells, sidebar menus, cards, modals, and button sketches",
  },
  {
    id: "builtin-annotation",
    name: "截图批注与审查标记",
    source: "builtin",
    location: "builtin://excalidraw/review-annotations.excalidrawlib",
    enabled: true,
    descriptionZh: "序号标牌、高亮红框、指引导向箭头与问题便签",
    descriptionEn: "Numbered callouts, highlight boxes, pointer arrows, and sticky notes",
  },
];

export const FUTURE_EXTENSION_SLOTS: ReadonlyArray<Omit<FutureExtensionSlot, "watchlist">> = [
  {
    id: "collab-review-board",
    nameZh: "多 Agent 协同批注审阅板",
    nameEn: "Multi-Agent Collaborative Review Board",
    descZh: "集中审阅多 Agent 产出的文档、代码 Diff 与截图，支持贴批注与一键定向返工。",
    descEn: "Review multi-agent docs, diffs, and screenshots with pinned comments and targeted rework.",
    phase: "Roadmap · Phase 2",
  },
  {
    id: "pdf-annotator",
    nameZh: "PDF 与多页文档批注器",
    nameEn: "PDF & Document Annotator",
    descZh: "支持高亮摘录、截图引用直插工作流节点与多模态 AI 联读。",
    descEn: "Highlight excerpts, clip regions directly into workflow nodes, and read with AI.",
    phase: "Roadmap · Phase 2",
  },
  {
    id: "media-timeline",
    nameZh: "多轨音视频协同剪辑台",
    nameEn: "Collaborative Media Timeline",
    descZh: "对生成的视频/配音/字幕产物做片段拼接、时间轴批注与一键导出。",
    descEn: "Assemble generated video, voiceover, and subtitle clips with timeline annotations.",
    phase: "Roadmap · Phase 3",
  },
];

export function defaultBuiltinComponentsPrefs(): BuiltinComponentsPrefsSnapshot {
  return {
    schemaVersion: 1,
    activeSubpage: "browser",
    browser: {
      enabled: true,
      cookiePolicy: "persistent",
      blockThirdPartyCookies: false,
      followSystemProxy: true,
      allowBackgroundRun: true,
      defaultHomeUrl: "about:blank",
      searchEngineId: "bing",
      customSearchUrlTemplate: "",
      showBookmarksBar: true,
      sessionResetNonce: 0,
    },
    desktop: {
      executionVisibility: "background_preferred",
      pauseOnUserMouseMove: true,
      multiInstance: {
        enabled: true,
        maxConcurrentInstances: 2,
        isolationMode: "isolated_windows",
        autoCleanupTestWindows: true,
      },
    },
    terminal: {
      enabled: true,
      defaultShell: "powershell",
      fontSize: 12,
      maxOutputLines: 2000,
      confirmDangerousCommands: true,
    },
    collabTable: {
      enabled: true,
      defaultExportFormat: "csv",
      compactRows: false,
    },
    excalidraw: {
      enabled: true,
      defaultSaveDir: "boards",
      defaultFileFormat: "excalidraw",
      showGrid: true,
      followTheme: true,
      autoSaveIntervalSec: 15,
      exportScale: 2,
      exportWithBackground: true,
      libraries: BUILTIN_EXCALIDRAW_LIBRARIES.map((item) => ({ ...item })),
    },
    editor: {
      enabled: true,
      modules: {
        codeMarkdown: true,
        imageStudio: true,
        mediaPlayer: true,
        officePreview: true,
        excalidrawTab: true,
      },
      fontSize: 13,
      wordWrap: true,
      tabSize: 2,
      lineNumbers: true,
      codeFolding: true,
      variableAutocomplete: true,
      autoSave: false,
    },
    extensionsWatchlist: {},
  };
}

/** 按全局 Cookies 策略计算 Electron `<webview partition>` 标识。 */
export function resolveBrowserPartition(browser: Pick<BrowserComponentPrefs, "cookiePolicy" | "sessionResetNonce">): string {
  const nonce = Number.isFinite(browser.sessionResetNonce) && browser.sessionResetNonce > 0 ? browser.sessionResetNonce : 0;
  if (browser.cookiePolicy === "persistent") {
    return "persist:calcite-browser";
  }
  if (browser.cookiePolicy === "session") {
    return nonce > 0 ? `calcite-browser-session-${nonce}` : "calcite-browser-session";
  }
  return `calcite-browser-incognito-${nonce}`;
}

/** 校验并归一化偏好对象（容错旧版本或损坏字段）。 */
export function normalizeBuiltinComponentsPrefs(raw: unknown): BuiltinComponentsPrefsSnapshot {
  const base = defaultBuiltinComponentsPrefs();
  if (!raw || typeof raw !== "object") return base;
  const obj = raw as Partial<BuiltinComponentsPrefsSnapshot>;
  const sub = obj.activeSubpage;
  const activeSubpage: BuiltinComponentSubpage =
    sub === "browser" ||
    sub === "desktop" ||
    sub === "terminal" ||
    sub === "collab-table" ||
    sub === "excalidraw" ||
    sub === "editor" ||
    sub === "extensions"
      ? sub
      : base.activeSubpage;

  const b = (obj.browser && typeof obj.browser === "object" ? obj.browser : {}) as Partial<BrowserComponentPrefs>;
  const cookiePolicy: BrowserCookiePolicy =
    b.cookiePolicy === "persistent" || b.cookiePolicy === "session" || b.cookiePolicy === "incognito"
      ? b.cookiePolicy
      : base.browser.cookiePolicy;
  const searchEngineId: BrowserSearchEngineId =
    b.searchEngineId === "bing" ||
    b.searchEngineId === "google" ||
    b.searchEngineId === "baidu" ||
    b.searchEngineId === "duckduckgo" ||
    b.searchEngineId === "custom"
      ? b.searchEngineId
      : base.browser.searchEngineId;

  const d = (obj.desktop && typeof obj.desktop === "object" ? obj.desktop : {}) as Partial<DesktopControlComponentPrefs>;
  const executionVisibility: DesktopExecutionVisibility =
    d.executionVisibility === "background_preferred" ||
    d.executionVisibility === "foreground_hud" ||
    d.executionVisibility === "foreground_confirm"
      ? d.executionVisibility
      : base.desktop.executionVisibility;
  const mi = (d.multiInstance && typeof d.multiInstance === "object"
    ? d.multiInstance
    : {}) as Partial<DesktopControlComponentPrefs["multiInstance"]>;
  const isolationMode: DesktopMultiInstanceIsolation =
    mi.isolationMode === "shared_desktop" ||
    mi.isolationMode === "isolated_windows" ||
    mi.isolationMode === "virtual_desktop"
      ? mi.isolationMode
      : base.desktop.multiInstance.isolationMode;
  const maxConcRaw = Number(mi.maxConcurrentInstances);
  const maxConcurrentInstances = Number.isFinite(maxConcRaw)
    ? Math.max(1, Math.min(6, Math.round(maxConcRaw)))
    : base.desktop.multiInstance.maxConcurrentInstances;

  const el = (obj.excalidraw && typeof obj.excalidraw === "object" ? obj.excalidraw : {}) as Partial<ExcalidrawComponentPrefs>;
  const defaultFileFormat: ExcalidrawDefaultFormat =
    el.defaultFileFormat === "excalidraw" || el.defaultFileFormat === "obsidian_md"
      ? el.defaultFileFormat
      : base.excalidraw.defaultFileFormat;
  const exportScale: 1 | 2 | 3 =
    el.exportScale === 1 || el.exportScale === 2 || el.exportScale === 3 ? el.exportScale : base.excalidraw.exportScale;
  const autoSaveRaw = Number(el.autoSaveIntervalSec);
  const autoSaveIntervalSec = Number.isFinite(autoSaveRaw) && autoSaveRaw >= 0 ? Math.min(300, Math.round(autoSaveRaw)) : base.excalidraw.autoSaveIntervalSec;

  const ed = (obj.editor && typeof obj.editor === "object" ? obj.editor : {}) as Partial<EditorComponentPrefs>;
  const mod = (ed.modules && typeof ed.modules === "object" ? ed.modules : {}) as Partial<EditorSubmoduleToggles>;
  const fontRaw = Number(ed.fontSize);
  const fontSize = Number.isFinite(fontRaw) ? Math.max(11, Math.min(20, Math.round(fontRaw))) : base.editor.fontSize;
  const tabSize: 2 | 4 = ed.tabSize === 4 ? 4 : 2;

  const term = (obj.terminal && typeof obj.terminal === "object" ? obj.terminal : {}) as Partial<TerminalComponentPrefs>;
  const defaultShell: TerminalDefaultShell =
    term.defaultShell === "powershell" || term.defaultShell === "cmd" || term.defaultShell === "bash"
      ? term.defaultShell
      : base.terminal.defaultShell;
  const termFontRaw = Number(term.fontSize);
  const termFontSize = Number.isFinite(termFontRaw) ? Math.max(10, Math.min(18, Math.round(termFontRaw))) : base.terminal.fontSize;
  const termLinesRaw = Number(term.maxOutputLines);
  const maxOutputLines = Number.isFinite(termLinesRaw) ? Math.max(200, Math.min(10_000, Math.round(termLinesRaw))) : base.terminal.maxOutputLines;

  const ct = (obj.collabTable && typeof obj.collabTable === "object" ? obj.collabTable : {}) as Partial<CollabTableComponentPrefs>;
  const defaultExportFormat: "csv" | "jsonl" = ct.defaultExportFormat === "jsonl" ? "jsonl" : "csv";

  return {
    schemaVersion: 1,
    activeSubpage,
    browser: {
      enabled: typeof b.enabled === "boolean" ? b.enabled : base.browser.enabled,
      cookiePolicy,
      blockThirdPartyCookies: typeof b.blockThirdPartyCookies === "boolean" ? b.blockThirdPartyCookies : base.browser.blockThirdPartyCookies,
      followSystemProxy: typeof b.followSystemProxy === "boolean" ? b.followSystemProxy : base.browser.followSystemProxy,
      allowBackgroundRun: typeof b.allowBackgroundRun === "boolean" ? b.allowBackgroundRun : base.browser.allowBackgroundRun,
      defaultHomeUrl: typeof b.defaultHomeUrl === "string" && b.defaultHomeUrl.trim() ? b.defaultHomeUrl.trim() : base.browser.defaultHomeUrl,
      searchEngineId,
      customSearchUrlTemplate:
        typeof b.customSearchUrlTemplate === "string" ? b.customSearchUrlTemplate.trim().slice(0, 500) : base.browser.customSearchUrlTemplate,
      showBookmarksBar: typeof b.showBookmarksBar === "boolean" ? b.showBookmarksBar : base.browser.showBookmarksBar,
      sessionResetNonce: typeof b.sessionResetNonce === "number" && Number.isFinite(b.sessionResetNonce) ? Math.max(0, Math.floor(b.sessionResetNonce)) : 0,
    },
    desktop: {
      executionVisibility,
      pauseOnUserMouseMove: typeof d.pauseOnUserMouseMove === "boolean" ? d.pauseOnUserMouseMove : base.desktop.pauseOnUserMouseMove,
      multiInstance: {
        enabled: typeof mi.enabled === "boolean" ? mi.enabled : base.desktop.multiInstance.enabled,
        maxConcurrentInstances,
        isolationMode,
        autoCleanupTestWindows: typeof mi.autoCleanupTestWindows === "boolean" ? mi.autoCleanupTestWindows : base.desktop.multiInstance.autoCleanupTestWindows,
      },
    },
    terminal: {
      enabled: typeof term.enabled === "boolean" ? term.enabled : base.terminal.enabled,
      defaultShell,
      fontSize: termFontSize,
      maxOutputLines,
      confirmDangerousCommands:
        typeof term.confirmDangerousCommands === "boolean"
          ? term.confirmDangerousCommands
          : base.terminal.confirmDangerousCommands,
    },
    collabTable: {
      enabled: typeof ct.enabled === "boolean" ? ct.enabled : base.collabTable.enabled,
      defaultExportFormat,
      compactRows: typeof ct.compactRows === "boolean" ? ct.compactRows : base.collabTable.compactRows,
    },
    excalidraw: {
      enabled: typeof el.enabled === "boolean" ? el.enabled : base.excalidraw.enabled,
      defaultSaveDir: typeof el.defaultSaveDir === "string" && el.defaultSaveDir.trim() ? el.defaultSaveDir.trim().replace(/^\/+|\/+$/g, "") : base.excalidraw.defaultSaveDir,
      defaultFileFormat,
      showGrid: typeof el.showGrid === "boolean" ? el.showGrid : base.excalidraw.showGrid,
      followTheme: typeof el.followTheme === "boolean" ? el.followTheme : base.excalidraw.followTheme,
      autoSaveIntervalSec,
      exportScale,
      exportWithBackground: typeof el.exportWithBackground === "boolean" ? el.exportWithBackground : base.excalidraw.exportWithBackground,
      libraries: Array.isArray(el.libraries) && el.libraries.length > 0 ? el.libraries : base.excalidraw.libraries,
    },
    editor: {
      enabled: typeof ed.enabled === "boolean" ? ed.enabled : base.editor.enabled,
      modules: {
        codeMarkdown: typeof mod.codeMarkdown === "boolean" ? mod.codeMarkdown : base.editor.modules.codeMarkdown,
        imageStudio: typeof mod.imageStudio === "boolean" ? mod.imageStudio : base.editor.modules.imageStudio,
        mediaPlayer: typeof mod.mediaPlayer === "boolean" ? mod.mediaPlayer : base.editor.modules.mediaPlayer,
        officePreview: typeof mod.officePreview === "boolean" ? mod.officePreview : base.editor.modules.officePreview,
        excalidrawTab: typeof mod.excalidrawTab === "boolean" ? mod.excalidrawTab : base.editor.modules.excalidrawTab,
      },
      fontSize,
      wordWrap: typeof ed.wordWrap === "boolean" ? ed.wordWrap : base.editor.wordWrap,
      tabSize,
      lineNumbers: typeof ed.lineNumbers === "boolean" ? ed.lineNumbers : base.editor.lineNumbers,
      codeFolding: typeof ed.codeFolding === "boolean" ? ed.codeFolding : base.editor.codeFolding,
      variableAutocomplete: typeof ed.variableAutocomplete === "boolean" ? ed.variableAutocomplete : base.editor.variableAutocomplete,
      autoSave: typeof ed.autoSave === "boolean" ? ed.autoSave : base.editor.autoSave,
    },
    extensionsWatchlist:
      obj.extensionsWatchlist && typeof obj.extensionsWatchlist === "object"
        ? { ...(obj.extensionsWatchlist as Record<string, boolean>) }
        : {},
  };
}

const listeners = new Set<() => void>();

export function readBuiltinComponentsPrefs(): BuiltinComponentsPrefsSnapshot {
  if (typeof window === "undefined" || !window.localStorage) {
    return defaultBuiltinComponentsPrefs();
  }
  try {
    const raw = window.localStorage.getItem(BUILTIN_COMPONENTS_STORAGE_KEY);
    if (!raw) return defaultBuiltinComponentsPrefs();
    return normalizeBuiltinComponentsPrefs(JSON.parse(raw));
  } catch {
    return defaultBuiltinComponentsPrefs();
  }
}

export function writeBuiltinComponentsPrefs(next: BuiltinComponentsPrefsSnapshot): void {
  const normalized = normalizeBuiltinComponentsPrefs(next);
  if (typeof window !== "undefined" && window.localStorage) {
    try {
      window.localStorage.setItem(BUILTIN_COMPONENTS_STORAGE_KEY, JSON.stringify(normalized));
    } catch (err) {
      console.debug("[builtin-components-prefs] failed to persist prefs:", err);
    }
  }
  for (const fn of listeners) {
    try {
      fn();
    } catch (err) {
      console.debug("[builtin-components-prefs] subscriber error:", err);
    }
  }
}

export function patchBuiltinComponentsPrefs(
  updater: (prev: BuiltinComponentsPrefsSnapshot) => BuiltinComponentsPrefsSnapshot,
): BuiltinComponentsPrefsSnapshot {
  const next = normalizeBuiltinComponentsPrefs(updater(readBuiltinComponentsPrefs()));
  writeBuiltinComponentsPrefs(next);
  return next;
}

export function subscribeBuiltinComponentsPrefs(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}
