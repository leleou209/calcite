/**
 * 方解石工程开发规范自动化门禁（docs/standards/* 永久防回归守门测试）。
 *
 * 将文档中的核心红线固化为每次 `pnpm test` 必跑的机械检查，防止后续迭代走样：
 * 1. 规范文档与 AGENTS.md / CLAUDE.md 入口完整性；
 * 2. 内置工具双通道分离（人类注释 annotation 与精简英文 aiPrompt 严格拆离）；
 * 3. 内置预制件三件套完备（canonical + annotation + aiPrompt）；
 * 4. 全站组件零原生 <select>、节点内弧裁切壳、Hub 左锚定防漂移、BottomConsole 动态高度、12px 拉伸热区；
 * 5. Electron 内嵌 WebView 沙箱安全守卫。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BUILTIN_TOOL_CATALOG, estimatePromptTokens } from "@calcite/contract";
import { BUILTIN_PREFABS } from "@calcite/prefab";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

test("规范门禁 1：docs/standards 全部 6 份规范文档齐备且已被 AGENTS.md 与 CLAUDE.md 引用", () => {
  const requiredDocs = [
    "docs/standards/README.md",
    "docs/standards/01-error-and-diagnostics-standard.md",
    "docs/standards/02-ui-visual-and-interaction-standard.md",
    "docs/standards/03-extension-and-feature-playbooks.md",
    "docs/standards/04-architecture-and-state-standard.md",
    "docs/standards/05-feature-completeness-audit.md",
  ];
  for (const rel of requiredDocs) {
    assert.ok(existsSync(join(REPO_ROOT, rel)), `缺少规范文档：${rel}`);
  }
  const agents = readFileSync(join(REPO_ROOT, "AGENTS.md"), "utf8");
  const claude = readFileSync(join(REPO_ROOT, "CLAUDE.md"), "utf8");
  assert.match(agents, /docs\/standards\/README\.md/);
  assert.match(agents, /01-error-and-diagnostics-standard\.md/);
  assert.match(agents, /02-ui-visual-and-interaction-standard\.md/);
  assert.match(claude, /docs\/standards\/README\.md/);
});

test("规范门禁 2：全部内置工具严格分离人类注释（annotation）与精简英文 AI 提示词（aiPrompt）", () => {
  assert.ok(BUILTIN_TOOL_CATALOG.length >= 31);
  for (const tool of BUILTIN_TOOL_CATALOG) {
    assert.ok(tool.annotation?.summary?.trim().length > 0, `工具 ${tool.id} 缺少 annotation.summary`);
    assert.ok(tool.annotation?.riskLevel, `工具 ${tool.id} 缺少 annotation.riskLevel`);
    assert.ok(tool.aiPrompt?.trim().length > 0, `工具 ${tool.id} 缺少 aiPrompt`);
    assert.ok(
      !/[\u4e00-\u9fff]/.test(tool.aiPrompt),
      `工具 ${tool.id} 的内置 aiPrompt 必须保持英文以节省 Token，发现中文：${tool.aiPrompt}`,
    );
    assert.ok(
      estimatePromptTokens(tool.aiPrompt) <= 60,
      `工具 ${tool.id} 的内置 aiPrompt 过长（>${60} tokens），请保持精简`,
    );
  }
});

test("规范门禁 3：全部内置预制件均携带 canonical、annotation 与 aiPrompt", () => {
  assert.ok(BUILTIN_PREFABS.length >= 45);
  for (const def of BUILTIN_PREFABS) {
    assert.ok(def.canonical?.nameEn && def.canonical?.descriptionEn, `预制件 ${def.id} 缺少英文 canonical`);
    assert.ok(def.annotation?.summary?.trim().length, `预制件 ${def.id} 缺少人类注释 annotation.summary`);
    assert.ok(def.aiPrompt?.trim().length, `预制件 ${def.id} 缺少专给 AI 的 aiPrompt`);
  }
});

test("规范门禁 4：Workbench 全站组件零原生 <select>、防顶角外溢、Hub 零漂移与舒适拖拽热区", () => {
  const webSrcDir = join(REPO_ROOT, "apps/workbench/web/src");
  const compDir = join(webSrcDir, "components");
  const collectFiles = (dir: string, pattern: RegExp, skipDir?: string): string[] => {
    const results: string[] = [];
    const walk = (curr: string): void => {
      for (const entry of readdirSync(curr, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name === skipDir) continue;
        const full = join(curr, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (pattern.test(entry.name)) results.push(full);
      }
    };
    walk(dir);
    return results;
  };
  const readCombined = (paths: string[]): string =>
    paths.map((p) => readFileSync(p, "utf8")).join("\n");

  const stripComments = (src: string): string =>
    src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const tsxFiles = collectFiles(webSrcDir, /\.tsx$/, "tests");
  for (const full of tsxFiles) {
    const src = stripComments(readFileSync(full, "utf8"));
    assert.ok(!/<select[\s>]/i.test(src), `组件 ${full.slice(webSrcDir.length + 1)} 禁止使用原生 <select>，必须使用 <CalciteSelect>`);
  }

  const flowNode = readCombined([
    join(compDir, "CalciteFlowNode.tsx"),
    ...collectFiles(join(webSrcDir, "units/node"), /\.(ts|tsx)$/),
  ]);
  assert.match(flowNode, /className="calcite-node-clip"/, "CalciteFlowNode 必须保留 .calcite-node-clip 内弧裁切壳");
  assert.match(flowNode, /computeInnerBorderRadius/, "CalciteFlowNode 必须按外圆角扣减边框计算内弧圆角");

  const pages = readCombined([
    join(compDir, "Pages.tsx"),
    ...collectFiles(join(webSrcDir, "features/graphs"), /\.(ts|tsx)$/),
    ...collectFiles(join(webSrcDir, "features/runs"), /\.(ts|tsx)$/),
  ]);
  const hubHeaderMatches = pages.match(/className="page-head hub-page-head"/g) ?? [];
  assert.ok(hubHeaderMatches.length >= 3, `三大中心页均须使用 .page-head.hub-page-head 防切页漂移，实际=${hubHeaderMatches.length}`);

  const styles = readCombined([
    join(webSrcDir, "styles.css"),
    ...collectFiles(join(webSrcDir, "styles"), /\.css$/),
  ]);
  assert.match(styles, /\.main:has\(\.page\)\s*\{\s*scrollbar-gutter:\s*stable;/, "滚动页必须启用 scrollbar-gutter: stable");

  const bottomConsole = readFileSync(join(compDir, "BottomConsole.tsx"), "utf8");
  assert.match(bottomConsole, /expandedHeight/, "BottomConsole 必须支持随 bodyHeight 动态伸缩高度");

  const flowCanvas = readCombined([
    join(compDir, "FlowCanvas.tsx"),
    ...collectFiles(join(webSrcDir, "units/canvas"), /\.(ts|tsx)$/),
  ]);
  assert.match(flowCanvas, /\.react-flow__resize-control\.line\.bottom[\s\S]*?height:\s*12px\s*!important/, "NodeResizer 底边热区须保持 >=12px");
});

test("规范门禁 5：Electron 主进程强制保留 will-attach-webview 沙箱隔离守卫", () => {
  const mainTs = readFileSync(join(REPO_ROOT, "apps/desktop/src/main.ts"), "utf8");
  assert.match(mainTs, /will-attach-webview/);
  assert.match(mainTs, /webPreferences\.nodeIntegration\s*=\s*false/);
  assert.match(mainTs, /webPreferences\.contextIsolation\s*=\s*true/);
  assert.match(mainTs, /webPreferences\.sandbox\s*=\s*true/);
});
