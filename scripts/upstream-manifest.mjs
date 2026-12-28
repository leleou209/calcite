/**
 * 方解石（Calcite）全仓上游依赖分层清单（唯一真相源 SSOT）。
 *
 * 将全部外部依赖、本机驱动与协议明确划分为三档治理策略：
 * - Tier 1 (`heavy-active`)：核心重依赖上游，高频积极跟进（每 1–2 周巡检）；
 * - Tier 2 (`feature-driven`)：主力编辑器/画布功能增量上游，按季度或按需跟进；
 * - Tier 3 (`stable-frozen`)：稳定维持 / 已自研封装替代上游（如终端 UI `@xterm/xterm`），原则冻结锁版，仅高危 CVE 或平台失效时升级。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

export const TIER_META = {
  "heavy-active": {
    rank: 1,
    labelZh: "Tier 1 · 核心重依赖上游（积极跟进）",
    labelEn: "Tier 1 · Heavy Active Upstreams",
    cadence: "每 1–2 周巡检，小步试升 + 契约门禁验证",
    policy: "直接影响 AI 体验、模型列表/协议适配、无头桌面操控与桌面壳安全，必须持续跟进。",
  },
  "feature-driven": {
    rank: 2,
    labelZh: "Tier 2 · 功能增量上游（按需跟进）",
    labelEn: "Tier 2 · Feature-Driven Upstreams",
    cadence: "按季度或明确有新特性 / 严重 Bug 修复需求时跟进",
    policy: "画布、代码/文档编辑器与测试自动化引擎，有功能需求或安全需求时再升，不追日更。",
  },
  "stable-frozen": {
    rank: 3,
    labelZh: "Tier 3 · 稳定维持 / 已自研替代上游（冻结锁版）",
    labelEn: "Tier 3 · Stable Maintenance / Frozen Upstreams",
    cadence: "默认冻结，仅高危 CVE 或 OS/运行时破坏时升级",
    policy: "已深度自研封装（如终端页面不再借用原版壳）或纯底层稳定工具，避免无意义升版引入回归。",
  },
};

/**
 * @typedef {Object} UpstreamEntry
 * @property {string} id
 * @property {"heavy-active" | "feature-driven" | "stable-frozen"} tier
 * @property {"npm" | "binary" | "protocol"} source
 * @property {string} [npmPackage]
 * @property {string[]} [coversPackages]
 * @property {string} area
 * @property {string} why
 * @property {string[]} couplingPoints
 * @property {string} [upgradeNotes]
 */

/** @type {readonly UpstreamEntry[]} */
export const UPSTREAM_REGISTRY = [
  // ── Tier 1: 核心重依赖上游（高频积极跟进） ──
  {
    id: "pi-coding-agent",
    tier: "heavy-active",
    source: "npm",
    npmPackage: "@earendil-works/pi-coding-agent",
    coversPackages: ["@earendil-works/pi-coding-agent"],
    area: "AI Agent 内核 / 会话 / 工具 / Skills / 打包 WASM 资产",
    why: "方解石全套节点 Agent、助手与子智能体运行时底座；上游高频迭代，直接决定 Agent 能力、Compaction、Prompt Caching 与新运行时体验。",
    couplingPoints: [
      "pnpm-workspace.yaml (catalog + minimumReleaseAgeExclude)",
      "packages/node-agent/src/pi-executor-v2.ts & core/*",
      "packages/copilot/src/service.ts & tools/*",
      "scripts/esbuild-pi-compat.mjs (package-manager.js globSync shim + __dirname banner)",
      "apps/desktop/scripts/build.mjs (asarWorkerUrlPlugin + image-resize-worker.js + photon_rs_bg.wasm + quickjs.wasm)",
    ],
    upgradeNotes: "试升前必跑 `pnpm upstream:check:offline` + `tests/unit/upstream-pi-and-cua-contract.test.ts` + `tests/unit/pi-bundle-assets.test.ts` + `node apps/desktop/scripts/build.mjs`。",
  },
  {
    id: "pi-ai",
    tier: "heavy-active",
    source: "npm",
    npmPackage: "@earendil-works/pi-ai",
    coversPackages: ["@earendil-works/pi-ai"],
    area: "模型列表 / 供应商目录 / 线协议适配 / OAuth 订阅通道",
    why: "直接提供 44+ 内置厂商、1,690+ 内置模型、11 种线协议与 OAuth 凭证接口；影响新模型上线速度、定价/上下文元数据、思考参数与账号订阅登录。",
    couplingPoints: [
      "pnpm-workspace.yaml (catalog)",
      "packages/node-agent/src/model-service.ts (ModelRuntime + stream/complete 网络代理包装)",
      "packages/node-agent/src/models-and-network/provider-catalog-helpers.ts (FEATURED_PROVIDERS / BUILTIN_RESERVED)",
      "packages/contract/src/model-classification.ts (FAMILY_RULES / 世代与模态自动分类)",
      "packages/node-agent/src/account-channels.ts & gemini-account-provider.ts",
    ],
    upgradeNotes: "每次升版必须比对 `docs/pi-model-catalog-baseline.json`：核查新增/移除厂商、新增线协议、OAuth 变化，以及 `model-classification.ts` 是否出现未识别新家族。",
  },
  {
    id: "cua-driver",
    tier: "heavy-active",
    source: "binary",
    area: "桌面操控 / WGC 后台抓屏 / UIA 辅助功能树 / 应用专员",
    why: "应用专员操控宿主机原生软件（微信、ZCode、任意桌面 GUI）与实机 QA 集群的核心驱动；跨版本常新增后台操控、元素定位与窗口穿透能力。",
    couplingPoints: [
      "apps/daemon/src/system-capabilities.ts (二进制路径探测与 MCP 自动注册)",
      "packages/node-agent/src/app-specialist/cua-runner.ts (list_windows JSON/文本行解析 + MCP 工具桥接)",
      "packages/node-agent/src/app-specialist/onboarding.ts (UIA 只读探测)",
    ],
    upgradeNotes: "升级本机 `cua-driver` 后核查 `cua-driver --version`、`list_windows` 输出格式与 MCP 工具清单，并跑 CUA 契约单测。",
  },
  {
    id: "electron",
    tier: "heavy-active",
    source: "npm",
    npmPackage: "electron",
    coversPackages: ["electron"],
    area: "桌面壳运行时 / Chromium 内核 / 内置浏览器 <webview>",
    why: "决定桌面版内置浏览器、HTML5/WebGL 预览能力、webRequest 鉴权隔离与安全补丁；小版本积极跟进，大版本按月评估。",
    couplingPoints: [
      "apps/desktop/package.json",
      "apps/desktop/src/main.ts (webRequest 鉴权守卫 + webviewTag 沙箱)",
      "apps/desktop/src/browser-bridge.ts & work-browser-host.ts",
      "apps/desktop/scripts/build.mjs (与 @lydell/node-pty ABI 对齐)",
    ],
    upgradeNotes: "跨主版本升级必须联跑 `pnpm test:desktop` 与 `06-electron-real-app-editors-e2e.spec.ts`，并验证离线打包 `electronDist`。",
  },
  {
    id: "node-pty",
    tier: "heavy-active",
    source: "npm",
    npmPackage: "@lydell/node-pty",
    coversPackages: ["@lydell/node-pty"],
    area: "交互式终端后端 ConPTY / PTY 原生二进制",
    why: "虽已自研终端前端页面（不追 xterm 生态），但后端 PTY 原生二进制强依赖 Windows ConPTY 修复与 Node/Electron ABI 兼容，需保持小步跟进。",
    couplingPoints: [
      "apps/daemon/package.json",
      "apps/daemon/src/terminal-session-manager.ts",
      "apps/desktop/scripts/build.mjs (copyNodePtyPackages)",
    ],
  },
  {
    id: "external-cli-and-mcp-protocols",
    tier: "heavy-active",
    source: "protocol",
    area: "Claude Code / Codex / Gemini CLI 凭证与流协议 + MCP 规范",
    why: "无 npm 强依赖，但外部编码 Agent 与本机 CLI 一键导入登录强依赖上游凭证文件路径与 JSONL 流事件格式。",
    couplingPoints: [
      "packages/node-agent/src/account-channels.ts (~/.codex/auth.json, ~/.claude/.credentials.json, ~/.gemini/oauth_creds.json)",
      "packages/node-agent/src/external-agent-parsers.ts (codex-jsonl / claude-stream-json / acp-stdio)",
      "packages/node-agent/src/mcp-bridge.ts",
    ],
  },

  // ── Tier 2: 功能增量上游（按季度或按需跟进） ──
  {
    id: "typebox",
    tier: "feature-driven",
    source: "npm",
    npmPackage: "typebox",
    coversPackages: ["typebox"],
    area: "工具参数 Schema 校验（与 Pi 协同）",
    why: "工具定义 Schema 库，保持与 `pi-coding-agent` 兼容的大版本一致即可，仅随 Pi 升版或需新特性时跟进。",
    couplingPoints: ["pnpm-workspace.yaml (catalog)", "packages/node-agent/src/*", "packages/copilot/src/tools/*"],
  },
  {
    id: "monaco-editor",
    tier: "feature-driven",
    source: "npm",
    npmPackage: "monaco-editor",
    coversPackages: ["monaco-editor"],
    area: "代码与 Diff 编辑器内核",
    why: "核心代码编辑体验成熟，按需跟随语言高亮或严重内存/输入法修复。",
    couplingPoints: ["apps/workbench/package.json", "apps/workbench/web/src/features/editor-kernels/MonacoCodeMount.tsx"],
  },
  {
    id: "xyflow",
    tier: "feature-driven",
    source: "npm",
    npmPackage: "@xyflow/react",
    coversPackages: ["@xyflow/react"],
    area: "多 Agent 编排画布引擎",
    why: "主画布节点/连线/缩略图引擎，仅在需要性能优化或交互新特性时跟进。",
    couplingPoints: ["apps/workbench/package.json", "apps/workbench/web/src/units/canvas/*"],
  },
  {
    id: "dockview",
    tier: "feature-driven",
    source: "npm",
    npmPackage: "dockview-react",
    coversPackages: ["dockview-react"],
    area: "工作台多标签停靠与分屏引擎",
    why: "顶层与编辑器分屏底座，稳定后按需升级。",
    couplingPoints: ["apps/workbench/package.json", "apps/workbench/web/src/features/workbench-dock/*"],
  },
  {
    id: "excalidraw",
    tier: "feature-driven",
    source: "npm",
    npmPackage: "@excalidraw/excalidraw",
    coversPackages: ["@excalidraw/excalidraw"],
    area: "无限画板与图像标注引擎",
    why: "已在 `vite.config.ts` 中深度做离线字体自托管与 CDN 拦截补丁，仅按需跟进并必测离线字体插件。",
    couplingPoints: ["apps/workbench/package.json", "apps/workbench/vite.config.ts (excalidrawOfflineAssetsPlugin)"],
  },
  {
    id: "tiptap",
    tier: "feature-driven",
    source: "npm",
    npmPackage: "@tiptap/core",
    coversPackages: [
      "@tiptap/core",
      "@tiptap/extension-image",
      "@tiptap/extension-list",
      "@tiptap/extension-table",
      "@tiptap/extensions",
      "@tiptap/markdown",
      "@tiptap/pm",
      "@tiptap/react",
      "@tiptap/starter-kit",
    ],
    area: "Markdown 所见即所得编辑内核",
    why: "9 个联动子包必须同版本升降，按需跟进即可。",
    couplingPoints: ["apps/workbench/package.json", "apps/workbench/web/src/features/editor-kernels/TiptapRichMarkdownEditor.tsx"],
  },
  {
    id: "fortune-sheet",
    tier: "feature-driven",
    source: "npm",
    npmPackage: "@fortune-sheet/react",
    coversPackages: ["@fortune-sheet/react"],
    area: "在线电子表格（CSV/XLSX）编辑器",
    why: "表格编辑体验增量时按需升级。",
    couplingPoints: ["apps/workbench/package.json", "apps/workbench/web/src/features/editor-kernels/FortuneSheetMount.tsx"],
  },
  {
    id: "mermaid",
    tier: "feature-driven",
    source: "npm",
    npmPackage: "mermaid",
    coversPackages: ["mermaid"],
    area: "Markdown 流程图与架构图渲染",
    why: "按需跟进新图表类型或渲染修复。",
    couplingPoints: ["apps/workbench/package.json"],
  },
  {
    id: "typescript",
    tier: "feature-driven",
    source: "npm",
    npmPackage: "typescript",
    coversPackages: ["typescript"],
    area: "TS 编译器 + 随包离线 Open LSP 引擎",
    why: "同时作为构建期编译器与桌面安装包内嵌 LSP 语义引擎（`dist/typescript-runtime/`），按季度评估升级。",
    couplingPoints: ["package.json", "apps/desktop/scripts/build.mjs (copyMinimalTypeScriptRuntime)"],
  },
  {
    id: "playwright-core",
    tier: "feature-driven",
    source: "npm",
    npmPackage: "playwright-core",
    coversPackages: ["playwright-core"],
    area: "全栈测试床自动化引擎",
    why: "仅在配合新版本 Electron 或 Chromium 调试协议变动时同步升级。",
    couplingPoints: ["package.json", "tests/testbed/*"],
  },

  // ── Tier 3: 稳定维持 / 已自研封装替代上游（冻结锁版） ──
  {
    id: "xterm",
    tier: "stable-frozen",
    source: "npm",
    npmPackage: "@xterm/xterm",
    coversPackages: ["@xterm/xterm", "@xterm/addon-fit", "@xterm/addon-unicode11", "@xterm/addon-web-links"],
    area: "终端渲染组件（页面与交互已全量自研，不追原版生态）",
    why: "方解石终端页的标签、底栏整合、主题、快捷键与重放已完全自研封装，底层 canvas/VT100 渲染在 6.0 极其稳定，冻结维持即可。",
    couplingPoints: ["apps/workbench/package.json", "apps/workbench/web/src/components/TerminalDock.tsx"],
  },
  {
    id: "codemirror",
    tier: "stable-frozen",
    source: "npm",
    npmPackage: "@codemirror/view",
    coversPackages: [
      "@codemirror/autocomplete",
      "@codemirror/commands",
      "@codemirror/lang-javascript",
      "@codemirror/lang-json",
      "@codemirror/lang-markdown",
      "@codemirror/lang-python",
      "@codemirror/language",
      "@codemirror/search",
      "@codemirror/state",
      "@codemirror/view",
      "@lezer/highlight",
    ],
    area: "轻量辅助代码视图（主编辑器已切换 Monaco）",
    why: "稳定维持，仅在安全修复时动。",
    couplingPoints: ["apps/workbench/package.json"],
  },
  {
    id: "office-and-doc-renderers",
    tier: "stable-frozen",
    source: "npm",
    npmPackage: "pdf-lib",
    coversPackages: [
      "pdf-lib",
      "@pdf-lib/fontkit",
      "docx-preview",
      "pptx-preview",
      "epubjs",
      "react-markdown",
      "remark-gfm",
      "lz-string",
    ],
    area: "Office / PDF / EPUB / Markdown 解析渲染库",
    why: "已完成深度暗黑模式（如 docx-preview glareWhite=0）与回写闭环适配，冻结维持避免样式/解析破坏。",
    couplingPoints: ["apps/daemon/package.json", "apps/workbench/package.json"],
  },
  {
    id: "react-and-radix-ui",
    tier: "stable-frozen",
    source: "npm",
    npmPackage: "react",
    coversPackages: [
      "react",
      "react-dom",
      "@radix-ui/react-context-menu",
      "@radix-ui/react-dropdown-menu",
      "@radix-ui/react-select",
    ],
    area: "前端基础 UI 框架与无样式原语",
    why: "刻意稳定在 React 18.3（规避 React 19 类型与三方库生态破坏），仅接受安全补丁。",
    couplingPoints: ["apps/workbench/package.json"],
  },
  {
    id: "build-packaging-and-static-drivers",
    tier: "stable-frozen",
    source: "npm",
    npmPackage: "esbuild",
    coversPackages: [
      "esbuild",
      "vite",
      "@vitejs/plugin-react",
      "electron-builder",
      "ffmpeg-static",
      "tsx",
      "vitest",
      "@vitest/coverage-v8",
      "happy-dom",
      "@testing-library/jest-dom",
      "@testing-library/react",
      "@testing-library/user-event",
      "@types/node",
      "@types/react",
      "@types/react-dom",
    ],
    area: "构建打包器 / 测试运行器 / 静态媒体与 Parsec VDD 驱动",
    why: "esbuild 刻意锁 `0.21.5` 防 Windows 临时文件 Access Denied；ffmpeg-static 与 Parsec VDD (0.45.0.0) 为成熟静态二进制，冻结维持即可。",
    couplingPoints: ["pnpm-workspace.yaml (overrides)", "apps/desktop/electron-builder.yml", "apps/desktop/scripts/build.mjs"],
  },
];

/** 根据 npm 包名反查所属分层条目。 */
export function findUpstreamEntryForPackage(pkgName) {
  return UPSTREAM_REGISTRY.find(
    (entry) => entry.npmPackage === pkgName || (Array.isArray(entry.coversPackages) && entry.coversPackages.includes(pkgName)),
  );
}

/** 解析 `pnpm-workspace.yaml` 中的 `catalog:` 键值（零外部 YAML 依赖）。 */
export function readCatalogVersions(repoRoot) {
  const file = join(repoRoot, "pnpm-workspace.yaml");
  if (!existsSync(file)) return {};
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  /** @type {Record<string, string>} */
  const catalog = {};
  let inCatalog = false;
  for (const raw of lines) {
    if (/^catalog:\s*$/.test(raw)) {
      inCatalog = true;
      continue;
    }
    if (inCatalog) {
      if (/^\S/.test(raw)) {
        inCatalog = false;
        continue;
      }
      const trimmed = raw.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const m = /^["']?([^"':\s]+)["']?\s*:\s*["']?([^"'\s#]+)["']?/.exec(trimmed);
      if (m) catalog[m[1]] = m[2];
    }
  }
  return catalog;
}

/** 扫描仓库内所有工作区 + desktop `package.json` 的外部依赖（剔除 `workspace:*`、`dist/`、`release/`、`node_modules/`）。 */
export function collectWorkspaceDependencies(repoRoot) {
  const catalog = readCatalogVersions(repoRoot);
  const pkgFiles = [join(repoRoot, "package.json")];
  for (const base of ["packages", "apps"]) {
    const dir = join(repoRoot, base);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = join(dir, entry.name, "package.json");
      if (existsSync(candidate)) pkgFiles.push(candidate);
    }
  }

  /** @type {Map<string, { name: string; specs: Set<string>; resolvedSpecs: Set<string>; files: Set<string> }>} */
  const byPkg = new Map();
  for (const file of pkgFiles) {
    const rel = relative(repoRoot, file).replace(/\\/g, "/");
    const pkg = JSON.parse(readFileSync(file, "utf8"));
    for (const sec of ["dependencies", "devDependencies", "optionalDependencies"]) {
      const block = pkg[sec];
      if (!block || typeof block !== "object") continue;
      for (const [name, rawSpec] of Object.entries(block)) {
        if (typeof rawSpec !== "string" || rawSpec.startsWith("workspace:")) continue;
        const resolved = rawSpec === "catalog:" ? (catalog[name] ?? rawSpec) : rawSpec;
        let rec = byPkg.get(name);
        if (!rec) {
          rec = { name, specs: new Set(), resolvedSpecs: new Set(), files: new Set() };
          byPkg.set(name, rec);
        }
        rec.specs.add(rawSpec);
        rec.resolvedSpecs.add(resolved);
        rec.files.add(rel);
      }
    }
  }
  return { catalog, dependencies: byPkg };
}

export function resolveRepoRoot() {
  return resolve(import.meta.dirname, "..");
}
