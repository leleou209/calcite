/**
 * Track F3 · 网页资源卡片、画布 URL 拖拽、图标与浏览器/桌面安全护栏单元测试与静态门禁。
 *
 * 使用 Node 原生 `node:test` + `node:assert/strict`（零 vitest 依赖）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  listWorkbenchFiles,
  readCanvasUnitSources,
  readEnvBrowserSpecialistsUnitSources,
  readInspectorUnitSources,
  readNodeUnitSources,
  readPrefabFactoryUnitSources,
  readToolsUnitSources,
  readWorkbenchDirSources,
} from "./support/read-sources.ts";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const __dirname = dirname(fileURLToPath(import.meta.url));
const webSrc = resolve(__dirname, "..");
const repoRoot = resolve(__dirname, "../../../../..");

const readWeb = (rel: string): string => readFileSync(resolve(webSrc, rel), "utf8");
const readRepo = (rel: string): string => readFileSync(resolve(repoRoot, rel), "utf8");

type ExtractDroppedWebUrlFn = (
  dataTransferLike: { getData(type: string): string } | null | undefined,
) => string | null;

/**
 * 从 canvas 单元源码中提取真实导出的纯函数 `extractDroppedWebUrl` 并转译为可执行函数，
 * 使 Node 原生测试无需 DOM/CSS loader 也能直接运行组件中的真实实现。
 */
function loadRealExtractDroppedWebUrl(): ExtractDroppedWebUrlFn {
  let fnText: string | null = null;
  let foundRel: string | null = null;
  for (const rel of listWorkbenchFiles("units/canvas", [".ts", ".tsx"])) {
    const source = readWeb(rel);
    if (!source.includes("extractDroppedWebUrl")) continue;
    const sf = ts.createSourceFile(rel, source, ts.ScriptTarget.ES2022, true, rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    for (const stmt of sf.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === "extractDroppedWebUrl") {
        const isExported = Boolean(stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
        assert.equal(isExported, true, `extractDroppedWebUrl 必须从 ${rel} 导出`);
        fnText = source.slice(stmt.getStart(sf), stmt.getEnd());
        foundRel = rel;
        break;
      }
    }
    if (fnText) break;
  }
  assert.ok(fnText && foundRel, "units/canvas 中未找到导出的 extractDroppedWebUrl 函数");
  assert.match(readWeb("components/FlowCanvas.tsx"), /export\s*\{[^}]*\bextractDroppedWebUrl\b[^}]*\}/, "FlowCanvas.tsx 应继续对外 re-export extractDroppedWebUrl");
  const stripped = fnText.replace(/^export\s+/, "");
  const transpiled = ts.transpileModule(stripped, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.None,
    },
  });
  return new Function(`${transpiled.outputText}\nreturn extractDroppedWebUrl;`)() as ExtractDroppedWebUrlFn;
}

const makeDataTransfer = (map: Record<string, string>) => ({
  getData(type: string): string {
    return map[type] ?? "";
  },
});

test("1. extractDroppedWebUrl：接受合法 http/https URL 与含 # 注释的 text/uri-list，拒绝危险协议与普通文本", () => {
  const extractDroppedWebUrl = loadRealExtractDroppedWebUrl();

  // 合法 https / http URL（text/plain）
  assert.equal(
    extractDroppedWebUrl(makeDataTransfer({ "text/plain": "https://example.com/docs?q=1#top" })),
    "https://example.com/docs?q=1#top",
  );
  assert.equal(
    extractDroppedWebUrl(makeDataTransfer({ "text/plain": "  http://localhost:3000/dashboard  " })),
    "http://localhost:3000/dashboard",
  );

  // 合法 text/uri-list（含 RFC 2483 `#` 注释行与空行）
  assert.equal(
    extractDroppedWebUrl(
      makeDataTransfer({
        "text/uri-list": "# Dragged from browser\r\n\r\nhttps://calcite.dev/guide/web-source\r\nhttps://fallback.example.com",
      }),
    ),
    "https://calcite.dev/guide/web-source",
  );

  // text/uri-list 仅有注释时回落到 text/plain
  assert.equal(
    extractDroppedWebUrl(
      makeDataTransfer({
        "text/uri-list": "# comment only\n",
        "text/plain": "https://docs.python.org/3/",
      }),
    ),
    "https://docs.python.org/3/",
  );

  // 严格拒绝危险协议：javascript: / file: / data:
  assert.equal(
    extractDroppedWebUrl(makeDataTransfer({ "text/plain": "javascript:alert(1)" })),
    null,
  );
  assert.equal(
    extractDroppedWebUrl(makeDataTransfer({ "text/uri-list": "javascript:void(0)" })),
    null,
  );
  assert.equal(
    extractDroppedWebUrl(makeDataTransfer({ "text/plain": "file:///C:/Users/demo/secret.txt" })),
    null,
  );
  assert.equal(
    extractDroppedWebUrl(makeDataTransfer({ "text/uri-list": "file:///etc/passwd" })),
    null,
  );
  assert.equal(
    extractDroppedWebUrl(makeDataTransfer({ "text/plain": "data:text/html,<h1>x</h1>" })),
    null,
  );

  // 严格拒绝方解石自身本地媒体接口 URL（避免画布内误拖图片时把 /mounts/raw 或 /api/assets 当成外部网页复制出新节点）
  assert.equal(
    extractDroppedWebUrl(makeDataTransfer({ "text/uri-list": "http://127.0.0.1:4391/mounts/raw?alias=screenshots&path=a.png" })),
    null,
  );
  assert.equal(
    extractDroppedWebUrl(makeDataTransfer({ "text/plain": "http://localhost:4391/api/assets/g1/assets/demo.png" })),
    null,
  );
  assert.equal(
    extractDroppedWebUrl(makeDataTransfer({ "text/uri-list": "http://127.0.0.1:4391/api/mounts/raw?alias=workspace&path=hero.jpg" })),
    null,
  );

  // 严格拒绝普通非 URL 文本、含空格文本与多行文本
  assert.equal(
    extractDroppedWebUrl(makeDataTransfer({ "text/plain": "这是一段普通中文文本" })),
    null,
  );
  assert.equal(
    extractDroppedWebUrl(makeDataTransfer({ "text/plain": "https://example.com with spaces" })),
    null,
  );
  assert.equal(
    extractDroppedWebUrl(makeDataTransfer({ "text/plain": "https://a.com\nhttps://b.com" })),
    null,
  );
  assert.equal(
    extractDroppedWebUrl(makeDataTransfer({})),
    null,
  );
  assert.equal(extractDroppedWebUrl(null), null);
});

test("2. 静态门禁：6 个核心组件零原生 <select> 标签", () => {
  const targets: Array<[string, string]> = [
    ["env-browser-specialists", readEnvBrowserSpecialistsUnitSources()],
    ["tools", readToolsUnitSources()],
    ["inspector", readInspectorUnitSources()],
    ["prefab-factory", readPrefabFactoryUnitSources()],
    ["node", readNodeUnitSources()],
    ["canvas", readCanvasUnitSources()],
  ];
  const stripComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  for (const [label, src] of targets) {
    assert.doesNotMatch(
      stripComments(src),
      /<select[\s>]/i,
      `${label} 严禁使用原生 <select>，必须统一使用 CalciteSelect`,
    );
  }
});

test("3. 静态门禁：ToolsMcpMenu 包含人类备注与 AI 提示词双轨分离 + 桌面控制安全护栏设置", () => {
  const src = readToolsUnitSources();

  // 人类备注（humanNote）与 AI 工具提示词（aiPrompt / aiPromptOverride）双轨分离
  assert.match(src, /humanNote/);
  assert.match(src, /aiPromptOverride|effectiveAiPrompt/);
  assert.match(src, /aiPrompt/);

  // 桌面控制安全护栏（总开关、窗口作用域锁、最大步数、急停/解除）
  assert.match(src, /DesktopControlSettings/);
  assert.match(src, /defaultWindowScope/);
  assert.match(src, /defaultMaxSteps/);
  assert.match(src, /captureEveryStep/);
  assert.match(src, /tools\.update_desktop_settings/);
  assert.match(src, /desktop\.emergency_stop/);
  assert.match(src, /desktop\.reset_stop/);
});

test("4. 静态门禁：CalciteFlowNode 渲染 source.mode === 'web' 卡片（URL 栏、快照预览、抓取回调、双操作员护栏徽章）", () => {
  const src = readNodeUnitSources();

  // source.mode === "web" 卡片骨架与类名
  assert.match(src, /data\.sourceMode\s*===\s*"web"/);
  assert.match(src, /className="web-source-card/);
  assert.match(src, /className="web-source-urlbar"/);
  assert.match(src, /className="web-source-thumb"/);
  assert.match(src, /className="web-source-meta"/);

  // URL 编辑与 IME 防护、静态/浏览器模式徽章、抓取按钮与回调、空态文案
  assert.match(src, /onFetchWebSource\?:\s*\(nodeUid:\s*string\)\s*=>\s*void/);
  assert.match(src, /cachedSnapshot/);
  assert.match(src, /screenshotUri/);
  assert.match(src, /粘贴网址或拖入链接后点击抓取/);
  assert.match(src, /静态/);
  assert.match(src, /浏览器/);
  assert.match(src, /抓取/);

  // 浏览器操作员与桌面操控员紧凑徽章
  assert.match(src, /builtin:browser-operator/);
  assert.match(src, /builtin:desktop-operator/);
  assert.match(src, /窗口锁:/);
  assert.match(src, /未设窗口锁/);
  assert.match(src, /≤\s*\{maxSteps\}\s*步/);

  // 零彩虹 !important 边框
  assert.doesNotMatch(src, /border[^;]*!important/i);
});

test("5. 静态门禁：FlowCanvas 接线 web.fetch_preview、拖拽 URL 自动创建与 calcite:create-web-source 事件", () => {
  const src = readCanvasUnitSources();

  assert.match(src, /export function extractDroppedWebUrl\(/);
  assert.match(src, /"web\.fetch_preview"/);
  assert.match(src, /onFetchWebSource:/);
  assert.match(src, /window\.addEventListener\("calcite:create-web-source"/);
  assert.match(src, /builtin:source-web/);
  assert.match(src, /fetchMode:\s*"browser"/);
  assert.match(src, /op:\s*"patch_node_overrides"/);
});

test("6. 静态门禁：icons.tsx 暴露 globe 与 monitor 极简矢量图标", () => {
  const src = readWeb("components/icons/index.tsx");
  const ui = readWorkbenchDirSources("components/icons");

  assert.match(src, /export const IconGlobe\b/);
  assert.match(src, /export const IconMonitor\b/);
  assert.match(ui, /globe: \(/);
  assert.match(ui, /monitor: \(/);
});

test("7. 静态门禁：Electron 主进程 main.ts 强制执行 will-attach-webview 安全守卫（nodeIntegration = false）", () => {
  const src = readRepo("apps/desktop/src/main.ts");

  assert.match(src, /will-attach-webview/);
  assert.match(src, /webPreferences\.nodeIntegration\s*=\s*false/);
  assert.match(src, /webPreferences\.contextIsolation\s*=\s*true/);
  assert.match(src, /webPreferences\.sandbox\s*=\s*true/);
  assert.match(src, /delete webPreferences\.preload/);
});
