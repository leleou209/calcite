/**
 * Sprint v0.7.0 · Journey 12 — Compact 2-Row Resource Explorer + Right-Click Context Menu
 * (Create / Rename Name+Ext), Universal Horizontal Wheel Scrolling (Document Strip & Topbar),
 * Subtle Icon-Only `+` Ghost Button, All Format-Specific Rich Lazy Document Surfaces
 * (Markdown Split+TOC, Structured JSON Tree+Profile, CSV Interactive Table, SVG Checkerboard,
 * Sandboxed HTML Iframe, Binary Hex Guard), Live Open-Standard TypeScript LSP, Git Side-by-Side
 * Diff & Commit, Topbar `[Canvas] | [编辑器]` Split, Stage K2 `.calcite-pkg` App Studio,
 * Dark `glareWhite === 0` & Blocking TB-05 Geometry Audit.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { Page } from "playwright-core";
import { buildZipEntries, parseOfficeBuffer } from "@calcite/node-agent";
import { seedScriptOnlyGraph } from "../../fixtures/seed-projects.ts";
import { startIsolatedDaemon } from "../../harness/daemon-sandbox.ts";
import { auditViewportGeometry, type GeometryAuditReport } from "../../harness/geometry-audit.ts";
import { attachPageWatchdog, type PageWatchdog } from "../../harness/page-watchdog.ts";
import { DEFAULT_UI_DIST_DIR, launchTestbedBrowser, loadTestbedConfig } from "../../playwright.config.ts";
import { writeReleaseGateSummary } from "../../reporters/release-gate-summary.ts";

async function captureV070Screenshot(page: Page, runOutputDir: string, filename: string): Promise<string> {
  mkdirSync(runOutputDir, { recursive: true });
  const outPath = join(runOutputDir, filename);
  await page.screenshot({ path: outPath, fullPage: false });
  const brainDir = process.env.CALCITE_BRAIN_SCREENSHOT_DIR?.trim();
  if (brainDir) {
    mkdirSync(brainDir, { recursive: true });
    copyFileSync(outPath, join(brainDir, filename));
  }
  return outPath;
}

async function auditDarkModeZeroGlareWhite(page: Page, label: string): Promise<void> {
  const result = await page.evaluate(() => {
    const g = globalThis as Record<string, any>;
    const doc = g.document;
    const win = g.window;
    const scheme = String(doc.documentElement.dataset.colorScheme ?? "");
    const offenders: Array<{ tag: string; testId: string | null; bg: string; w: number; h: number }> = [];
    const nodes = doc.querySelectorAll("div, section, aside, header, main, nav, button, input, textarea, [role='dialog']");
    for (const el of nodes) {
      const style = win.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity || "1") < 0.1) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 48 || rect.height < 24) continue;
      if (rect.bottom < 0 || rect.right < 0 || rect.top > win.innerHeight || rect.left > win.innerWidth) continue;
      const m = style.backgroundColor.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/i);
      if (!m) continue;
      const r = Number(m[1]);
      const gr = Number(m[2]);
      const b = Number(m[3]);
      const a = m[4] !== undefined ? Number(m[4]) : 1;
      if (a >= 0.85 && r >= 242 && gr >= 242 && b >= 242) {
        offenders.push({
          tag: el.tagName.toLowerCase(),
          testId: el.getAttribute("data-testid"),
          bg: style.backgroundColor,
          w: Math.round(rect.width),
          h: Math.round(rect.height),
        });
      }
    }
    return { scheme, offenders };
  });
  assert.equal(result.scheme, "dark", `[${label}] html[data-color-scheme] 必须为 dark`);
  assert.equal(
    result.offenders.length,
    0,
    `[${label}] 暗色模式存在 glareWhite 刺眼白底元素: ${JSON.stringify(result.offenders.slice(0, 5))}`,
  );
}

function assertV070BundleGate(): { entryName: string; entryKib: number; lazyChunks: string[] } {
  const indexHtmlPath = join(DEFAULT_UI_DIST_DIR, "index.html");
  assert.ok(existsSync(indexHtmlPath), `缺少构建产物：${indexHtmlPath}`);
  const html = readFileSync(indexHtmlPath, "utf8");
  const match = html.match(/src="\/?(assets\/index-[^"]+\.js)"/i);
  assert.ok(match?.[1], "index.html 中未找到入口 index-*.js");
  const entryName = match[1].replace(/^assets\//, "");
  const assetsDir = join(DEFAULT_UI_DIST_DIR, "assets");
  const entryBytes = statSync(join(assetsDir, entryName)).size;
  const entryKib = Math.round((entryBytes / 1024) * 100) / 100;
  assert.ok(entryKib < 1100, `入口 JS ${entryName} (${entryKib} KiB) 超出 1,100 KiB 门禁`);

  const files = readdirSync(assetsDir);
  const expectedPrefixes = [
    "vendor-dockview-",
    "TopLevelTabDockHost-",
    "TopbarTabDropOverlay-",
    "EditorWorkbenchSurface-",
    "MarkdownDocumentSurface-",
    "StructuredDataSurface-",
    "CsvTableDocumentSurface-",
    "VisualMarkupAndBinarySurfaces-",
    "OfficeStudioPane-",
    "MediaAndAppSurfaces-",
    "WorkspaceSearchManager-",
    "GitSourceControlManager-",
    "UnifiedQuickOpenModal-",
    "BottomDockIdePanels-",
  ];
  const lazyChunks: string[] = [];
  for (const prefix of expectedPrefixes) {
    const found = files.find((f) => f.startsWith(prefix) && f.endsWith(".js"));
    assert.ok(found, `缺少懒加载分块 ${prefix}*.js`);
    lazyChunks.push(found);
  }
  return { entryName, entryKib, lazyChunks };
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

function buildMinimalOle2Doc(unicodeText: string, asciiText: string): Buffer {
  const sectorSize = 512;
  const textStartOffset = 0x200;
  const unicodeBuf = Buffer.from(unicodeText, "utf16le");
  const asciiStartOffset = textStartOffset + unicodeBuf.length + (unicodeBuf.length % 2);
  const asciiBuf = Buffer.from(asciiText, "latin1");
  const wordDoc = Buffer.alloc(Math.max(4096, asciiStartOffset + asciiBuf.length + 16));
  wordDoc.writeUInt16LE(0xa5ec, 0);
  wordDoc.writeUInt16LE(0x0200, 10);
  unicodeBuf.copy(wordDoc, textStartOffset);
  asciiBuf.copy(wordDoc, asciiStartOffset);

  const plcPcdLen = 3 * 4 + 2 * 8;
  const clx = Buffer.alloc(1 + 4 + plcPcdLen);
  clx[0] = 0x02;
  clx.writeUInt32LE(plcPcdLen, 1);
  clx.writeUInt32LE(0, 5);
  clx.writeUInt32LE(unicodeText.length, 9);
  clx.writeUInt32LE(unicodeText.length + asciiText.length, 13);
  clx.writeUInt32LE(textStartOffset, 5 + 12 + 2);
  clx.writeUInt32LE(((asciiStartOffset << 1) | 0x40000000) >>> 0, 5 + 12 + 8 + 2);

  const tableStream = Buffer.alloc(4096);
  clx.copy(tableStream, 0);
  wordDoc.writeUInt32LE(0, 0x01a2);
  wordDoc.writeUInt32LE(clx.length, 0x01a6);

  const wordSectors = Math.ceil(wordDoc.length / sectorSize);
  const tblSectors = Math.ceil(tableStream.length / sectorSize);
  const wordStartSec = 2;
  const tblStartSec = wordStartSec + wordSectors;
  const totalSectors = tblStartSec + tblSectors;

  const header = Buffer.alloc(sectorSize, 0xff);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(header, 0);
  header.writeUInt16LE(0x003e, 24);
  header.writeUInt16LE(0x0003, 26);
  header.writeUInt16LE(0xfffe, 28);
  header.writeUInt16LE(9, 30);
  header.writeUInt16LE(6, 32);
  header.writeUInt32LE(0, 40);
  header.writeUInt32LE(1, 44);
  header.writeInt32LE(1, 48);
  header.writeUInt32LE(0, 52);
  header.writeUInt32LE(4096, 56);
  header.writeInt32LE(-2, 60);
  header.writeUInt32LE(0, 64);
  header.writeInt32LE(-2, 68);
  header.writeUInt32LE(0, 72);
  header.writeInt32LE(0, 76);

  const fatSec = Buffer.alloc(sectorSize, 0xff);
  fatSec.writeInt32LE(-3, 0);
  fatSec.writeInt32LE(-2, 4);
  for (let i = 0; i < wordSectors; i += 1) fatSec.writeInt32LE(i + 1 < wordSectors ? wordStartSec + i + 1 : -2, (wordStartSec + i) * 4);
  for (let i = 0; i < tblSectors; i += 1) fatSec.writeInt32LE(i + 1 < tblSectors ? tblStartSec + i + 1 : -2, (tblStartSec + i) * 4);

  const writeDir = (buf: Buffer, slot: number, name: string, type: number, startSec: number, size: number) => {
    const off = slot * 128;
    const nameBuf = Buffer.from(`${name}\0`, "utf16le");
    nameBuf.copy(buf, off);
    buf.writeUInt16LE(nameBuf.length, off + 64);
    buf[off + 66] = type;
    buf[off + 67] = 1;
    buf.writeInt32LE(-1, off + 68);
    buf.writeInt32LE(-1, off + 72);
    buf.writeInt32LE(slot === 0 ? 1 : -1, off + 76);
    buf.writeInt32LE(startSec, off + 116);
    buf.writeUInt32LE(size, off + 120);
  };
  const dirSec = Buffer.alloc(sectorSize, 0);
  writeDir(dirSec, 0, "Root Entry", 5, -2, 0);
  writeDir(dirSec, 1, "WordDocument", 2, wordStartSec, wordDoc.length);
  writeDir(dirSec, 2, "1Table", 2, tblStartSec, tableStream.length);

  const out = Buffer.alloc((1 + totalSectors) * sectorSize);
  header.copy(out, 0);
  fatSec.copy(out, sectorSize);
  dirSec.copy(out, 2 * sectorSize);
  wordDoc.copy(out, (1 + wordStartSec) * sectorSize);
  tableStream.copy(out, (1 + tblStartSec) * sectorSize);
  return out;
}

function buildMinimalChineseEpub(): Buffer {
  return buildZipEntries([
    { name: "mimetype", data: "application/epub+zip", store: true },
    {
      name: "META-INF/container.xml",
      data: '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    },
    {
      name: "OEBPS/content.opf",
      data:
        '<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/opf" version="2.0">' +
        '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>方解石架构手记</dc:title><dc:creator>林深</dc:creator><dc:language>zh-CN</dc:language><dc:publisher>Calcite Press</dc:publisher></metadata>' +
        '<manifest><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/></manifest>' +
        '<spine toc="ncx"><itemref idref="c1"/><itemref idref="c2"/></spine></package>',
    },
    {
      name: "OEBPS/toc.ncx",
      data:
        '<?xml version="1.0" encoding="utf-8"?><ncx><navMap>' +
        '<navPoint id="n1"><navLabel><text>第一章：多模态工作台</text></navLabel><content src="ch1.xhtml"/></navPoint>' +
        '<navPoint id="n2"><navLabel><text>第二章：弹性分块与安全护栏</text></navLabel><content src="ch2.xhtml"/></navPoint>' +
        "</navMap></ncx>",
    },
    {
      name: "OEBPS/ch1.xhtml",
      data: "<html><body><p>方解石支持 <strong>EPUB / MOBI / AZW3 / FB2</strong> 与旧版二进制文档原生阅读，内置章节目录、字号调节与阅读进度持久化。</p><h3>核心设计原则</h3><p>全格式按需懒加载解析，暗色模式下保持柔和对比度与零刺眼白底，随时一键转为可编辑 Word 文档。</p></body></html>",
    },
    {
      name: "OEBPS/ch2.xhtml",
      data: "<html><body><p>四层大文件防崩溃护栏保证 3 MB 单行压缩包毫秒级只读打开，自动暂停语法高亮、自动换行与 LSP，彻底告别 HTTP 413 与渲染进程 OOM。</p></body></html>",
    },
  ]);
}

test(
  "L3 journeys/j12: Compact Resource Explorer + Context Menu, All Rich Document Surfaces, Office & PDF Direct Editing Studio, Horizontal Wheel Scroll, Open LSP, Diff & App Studio",
  { timeout: 300_000 },
  async (t) => {
    const bundle = assertV070BundleGate();

    const startedAtIso = new Date().toISOString();
    const config = loadTestbedConfig({ runId: undefined });
    const daemon = await startIsolatedDaemon({ uiDistDir: DEFAULT_UI_DIST_DIR });
    let browserHandle: Awaited<ReturnType<typeof launchTestbedBrowser>> | undefined;
    let watchdog: PageWatchdog | undefined;
    let geometry: GeometryAuditReport | undefined;
    let passed = false;
    const notes: string[] = [
      `entry=${bundle.entryName} (${bundle.entryKib} KiB < 1100 KiB)`,
      `lazyCount=${bundle.lazyChunks.length}`,
    ];

    t.after(async () => {
      let traces: string[] = [];
      try {
        if (!passed && browserHandle) {
          traces = await browserHandle.saveTraceOnFailure("j12-v070-rich-surfaces");
        }
        if (watchdog) {
          writeReleaseGateSummary({
            runId: config.runId,
            runOutputDir: config.runOutputDir,
            suite: "journeys/j12-kernel-dockview-apps-and-lsp",
            browserLabel: browserHandle?.browserLabel ?? "not-launched",
            startedAtIso,
            finishedAtIso: new Date().toISOString(),
            passed,
            watchdog: watchdog.getSummary(),
            geometry,
            traces,
            notes,
          });
        }
      } finally {
        watchdog?.dispose();
        await browserHandle?.close().catch(() => {});
        await daemon.stop();
      }
    });

    // 1. Seed real git workspace + TypeScript LSP + Python + JSON + CSV + SVG + HTML + Binary fixtures
    const ws = daemon.workspaceDir;
    mkdirSync(join(ws, "src"), { recursive: true });
    mkdirSync(join(ws, "scripts"), { recursive: true });
    writeFileSync(join(ws, ".gitignore"), ".calcite/\n", "utf8");
    writeFileSync(
      join(ws, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "Bundler",
            strict: true,
            allowImportingTsExtensions: true,
            noEmit: true,
          },
          include: ["src/**/*"],
        },
        null,
        2,
      ),
      "utf8",
    );
    writeFileSync(
      join(ws, "package.json"),
      JSON.stringify(
        {
          name: "calcite-v070-studio-demo",
          version: "0.7.0",
          private: true,
          scripts: {
            dev: "calcite dev --port 19421",
            build: "calcite build --strict",
            test: "node --test tests/**/*.test.ts",
          },
          dependencies: {
            "@calcite/sdk": "^0.7.0",
            "@calcite/openui": "^0.7.0",
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    writeFileSync(
      join(ws, "metrics.csv"),
      [
        "stage,latency_ms,status,owner",
        "copy_draft,420,ready,writer-agent",
        "keyframe_gen,1850,ready,vision-agent",
        "video_compose,3120,running,ffmpeg-worker",
        "qa_verify,290,queued,verifier-agent",
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      join(ws, "badge.svg"),
      [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 180 48" width="180" height="48">',
        '  <rect x="2" y="2" width="176" height="44" rx="10" fill="#1e293b" stroke="#38bdf8" stroke-width="2" />',
        '  <circle cx="26" cy="24" r="9" fill="#38bdf8" />',
        '  <text x="46" y="29" fill="#e2e8f0" font-family="sans-serif" font-size="14" font-weight="700">Calcite v0.7</text>',
        "</svg>",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(ws, "preview.html"),
      [
        "<!doctype html>",
        '<html><body style="margin:0;padding:18px;background:#0f172a;color:#e2e8f0;font-family:sans-serif">',
        "<h1>Calcite HTML Sandbox Preview</h1>",
        "<p>Rendered safely inside a strict sandboxed iframe.</p>",
        "</body></html>",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(ws, "archive.bin"),
      Buffer.concat([
        Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00]),
        Buffer.from("CalciteV070BinaryHeadSamplePayload-0123456789ABCDEF", "ascii"),
        Buffer.from([0x00, 0xff, 0x10, 0x20, 0x30, 0x40, 0x50, 0x60]),
      ]),
    );
    writeFileSync(
      join(ws, "src", "pipeline.ts"),
      [
        "export interface PipelineMetrics {",
        "  steps: number;",
        "  status: 'ready' | 'done';",
        "}",
        "",
        "/** Runs the Calcite deterministic pipeline and returns step metrics. */",
        "export function runCalcitePipeline(steps = 3): PipelineMetrics {",
        "  return { steps, status: 'ready' };",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(ws, "src", "consumer.ts"),
      [
        'import { runCalcitePipeline } from "./pipeline.ts";',
        "",
        "export const latestMetrics = runCalcitePipeline(4);",
        "export const brokenCount: number = latestMetrics;",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(ws, "scripts", "analyze.py"),
      [
        "CALCITE_DOCK_SEARCH_TOKEN = 'calcite-doc-strip-ok'",
        "",
        "def summarize(items):",
        "    return {'count': len(items), 'token': CALCITE_DOCK_SEARCH_TOKEN}",
        "",
      ].join("\n"),
      "utf8",
    );

    runGit(ws, ["init"]);
    runGit(ws, ["config", "user.name", "Calcite Testbed"]);
    runGit(ws, ["config", "user.email", "testbed@calcite.local"]);
    runGit(ws, [
      "add",
      ".gitignore",
      "tsconfig.json",
      "package.json",
      "metrics.csv",
      "badge.svg",
      "preview.html",
      "archive.bin",
      "src/pipeline.ts",
      "src/consumer.ts",
      "scripts/analyze.py",
    ]);
    runGit(ws, ["commit", "-m", "Initial v0.7.0 workspace seed"]);

    const seeded = await seedScriptOnlyGraph(daemon, {
      graphId: "tb-j12-v070",
      name: "Calcite Studio Graph",
    });
    const canvasTabId = `canvas:${seeded.graphId}`;
    notes.push(`seeded graph=${seeded.graphId} v${seeded.version}`);

    // 2. Launch browser & verify clean topbar + universal 4-bookmark Push left rail + compact 2-row Resource header
    browserHandle = await launchTestbedBrowser(config);
    notes.push(`browser=${browserHandle.browserLabel}`);
    const { page } = await browserHandle.newPage({ viewport: { width: 1440, height: 900 } });
    watchdog = attachPageWatchdog(page, {
      screenshotDir: config.runOutputDir,
      ignoreConsolePatterns: [
        // Playwright's own addInitScript is intentionally blocked inside VisualMarkupDocumentSurface's strict <iframe sandbox="" srcDoc>.
        /Blocked script execution in 'about:srcdoc' because the document's frame is sandboxed/i,
      ],
      ignoreHttpUrlPatterns: [
        // Chromium's built-in PDFium viewer extension aborts its internal stream URLs when a PDF <iframe> switches view or cache-bust reloads.
        /^chrome-extension:\/\/mhjfbmdgcfjbbpaeojofohoefgiehjai\//i,
      ],
    });

    await page.goto(daemon.uiUrl, { waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
    await page.locator('[data-testid="flow-canvas"]').first().waitFor({ state: "visible", timeout: 20_000 });
    await page.locator(".react-flow__node").first().waitFor({ state: "visible", timeout: 15_000 });
    await page.waitForLoadState("networkidle").catch(() => {});

    assert.equal(await page.locator('[data-testid="dock-preset-switcher"]').count(), 0, "顶栏不得存在 preset 按钮组");
    assert.equal(await page.locator('[data-testid="left-rail-nodes"]').count(), 0, "全局左侧栏禁止出现画布专属节点书签");
    assert.equal(await page.locator('[data-testid="left-activity-rail"] .left-rail-segment').count(), 5, "全局左侧栏应严格保持 5 书签（项目/编辑/资源/搜索/Git）");
    assert.equal(await page.locator('[data-testid="top-level-dock-host"]').count(), 0, "单页签态不得挂载 TopLevelTabDockHost");

    // Open Push Resources sidebar & verify Push geometry + Compact 2-Row Header (< 120px total height!)
    await page.locator('[data-testid="left-rail-resources"]').first().click();
    await page.locator('[data-testid="left-pane-resources"]').first().waitFor({ state: "visible", timeout: 8_000 });
    await page.locator('[data-testid="mount-chip-workspace"]').first().waitFor({ state: "visible", timeout: 10_000 });

    const resourceLayout = await page.evaluate(() => {
      const g = globalThis as Record<string, any>;
      const sidebar = g.document.querySelector('[data-testid="left-workspace-sidebar"]');
      const main = g.document.querySelector(".app-main-content");
      const row1 = g.document.querySelector('[data-testid="mount-source-bar"]');
      const row2 = g.document.querySelector('[data-testid="resource-filter-bar"]');
      if (!sidebar || !main || !row1 || !row2) return null;
      const sr = sidebar.getBoundingClientRect();
      const mr = main.getBoundingClientRect();
      const r1 = row1.getBoundingClientRect();
      const r2 = row2.getBoundingClientRect();
      return {
        sidebarWidth: Math.round(sr.width),
        sidebarRight: Math.round(sr.right),
        mainLeft: Math.round(mr.left),
        headerHeight: Math.round(r2.bottom - r1.top),
        row1Height: Math.round(r1.height),
        row2Height: Math.round(r2.height),
      };
    });
    assert.ok(resourceLayout && resourceLayout.sidebarWidth > 200, `左侧 Push 侧栏宽度异常: ${JSON.stringify(resourceLayout)}`);
    assert.ok(resourceLayout.mainLeft >= resourceLayout.sidebarRight - 2, `Push 侧栏不得遮挡主区: ${JSON.stringify(resourceLayout)}`);
    assert.ok(
      resourceLayout.headerHeight > 0 && resourceLayout.headerHeight < 120,
      `资源栏 2 行压缩顶栏总高应 < 120px，实得=${JSON.stringify(resourceLayout)}`,
    );
    const sortBoundsCheck = await page.evaluate(() => {
      const g = globalThis as Record<string, any>;
      const sidebar = g.document.querySelector('[data-testid="left-workspace-sidebar"]');
      const sortBtn = g.document.querySelector('[data-testid="resource-sort-btn"]');
      if (!sidebar || !sortBtn) return null;
      const sr = sidebar.getBoundingClientRect();
      const br = sortBtn.getBoundingClientRect();
      return { sidebarRight: Math.round(sr.right), sortRight: Math.round(br.right), sortWidth: Math.round(br.width) };
    });
    assert.ok(
      sortBoundsCheck && sortBoundsCheck.sortWidth >= 30 && sortBoundsCheck.sortRight <= sortBoundsCheck.sidebarRight + 1,
      `Row 2 排序按钮不得被侧栏右边缘裁切: ${JSON.stringify(sortBoundsCheck)}`,
    );
    notes.push(`resourceHeaderHeight=${resourceLayout.headerHeight}px`);

    // Verify compact Resource Explorer dropdowns (`视图 ▾`, `类型 ▾`, `排序 ▾`) open & close cleanly
    await page.locator('[data-testid="resource-view-dropdown-btn"]').first().click();
    await page.locator('[data-testid="resource-view-dropdown"]').first().waitFor({ state: "visible", timeout: 5_000 });
    await page.keyboard.press("Escape");
    await page.locator('[data-testid="resource-type-dropdown-btn"]').first().click();
    await page.locator('[data-testid="resource-type-dropdown"]').first().waitFor({ state: "visible", timeout: 5_000 });
    await page.keyboard.press("Escape");
    await page.locator('[data-testid="resource-sort-btn"]').first().click();
    await page.locator('[data-testid="resource-sort-dropdown"]').first().waitFor({ state: "visible", timeout: 5_000 });
    await page.keyboard.press("Escape");

    // Verify Ctrl+B toggle + Canvas-exclusive Nodes drawer
    await page.keyboard.press("Control+b");
    await page.waitForFunction(
      () => (globalThis as Record<string, any>).document.querySelector('[data-testid="left-workspace-sidebar"]')?.getAttribute("data-open") === "false",
      { timeout: 6_000 },
    );
    await page.keyboard.press("Control+b");
    await page.waitForFunction(
      () => (globalThis as Record<string, any>).document.querySelector('[data-testid="left-workspace-sidebar"]')?.getAttribute("data-open") === "true",
      { timeout: 6_000 },
    );
    await page.locator('[data-testid="canvas-nodes-drawer-btn"]').first().click();
    await page.locator('[data-testid="canvas-nodes-drawer"]').first().waitFor({ state: "visible", timeout: 6_000 });
    await page.locator('[data-testid="canvas-nodes-drawer-close"]').first().click();
    await page.locator('[data-testid="canvas-nodes-drawer"]').waitFor({ state: "hidden", timeout: 6_000 });

    // Switch to Dark Mode via Ctrl+K -> toggle_theme
    const canvasBox = await page.locator('[data-testid="flow-canvas"]').first().boundingBox();
    assert.ok(canvasBox, "无法获取 flow-canvas 边界");
    await page.mouse.click(canvasBox.x + canvasBox.width - 48, canvasBox.y + 48);
    await page.keyboard.press("Control+k");
    await page.locator('[data-testid="canvas-command-palette"]').first().waitFor({ state: "visible", timeout: 6_000 });
    await page.locator('[data-testid="canvas-command-palette-input"]').first().fill("theme");
    await page.locator('[data-testid="cmd-palette-item-command"][data-command-id="toggle_theme"]').first().click();
    await page.waitForFunction(
      () => String((globalThis as Record<string, any>).document.documentElement.dataset.colorScheme ?? "") === "dark",
      { timeout: 6_000 },
    );

    // 3. Resource Explorer Right-Click Context Menu: Create `draft.txt` -> Rename (name+ext) to `notes.md` -> MarkdownDocumentSurface!
    const wsRootHeader = page.locator('[data-testid="mount-chip-workspace"] .resource-root-header').first();
    await wsRootHeader.waitFor({ state: "visible", timeout: 8_000 });
    await wsRootHeader.click({ button: "right" });
    await page.locator('[data-testid="resource-context-menu"]').first().waitFor({ state: "visible", timeout: 6_000 });
    await page.locator('[data-testid="res-ctx-new-file"]').first().click();
    await page.locator('[data-testid="resource-newfile-form"]').first().waitFor({ state: "visible", timeout: 6_000 });
    await page.locator('[data-testid="resource-newfile-input"]').first().fill("draft.txt");
    await page.locator('[data-testid="resource-newfile-submit"]').first().click();

    const draftDocId = "editor:file:workspace:draft.txt";
    await page.locator(`[data-testid="editor-doc-tab-${draftDocId}"]`).first().waitFor({ state: "visible", timeout: 10_000 });
    assert.ok(existsSync(join(ws, "draft.txt")), "资源栏右键新建应在磁盘真实创建 draft.txt");

    // Ensure workspace root is expanded so `draft.txt` row is visible, then right-click -> Rename to `notes.md`
    const draftEntry = page.locator('[data-testid="mount-entry-workspace-draft.txt"]').first();
    if (!(await draftEntry.isVisible().catch(() => false))) {
      await page.locator('[data-testid="mount-chip-workspace"] .resource-root-toggle').first().click();
    }
    await draftEntry.waitFor({ state: "visible", timeout: 10_000 });
    await draftEntry.click({ button: "right" });
    await page.locator('[data-testid="resource-context-menu"]').first().waitFor({ state: "visible", timeout: 6_000 });
    await page.locator('[data-testid="res-ctx-rename"]').first().click();
    const renameInput = page.locator('[data-testid="resource-rename-input"]').first();
    await renameInput.waitFor({ state: "visible", timeout: 6_000 });
    await renameInput.fill("notes.md");
    await renameInput.press("Enter");

    const notesEntry = page.locator('[data-testid="mount-entry-workspace-notes.md"]').first();
    await notesEntry.waitFor({ state: "visible", timeout: 10_000 });
    assert.ok(existsSync(join(ws, "notes.md")), "重命名后磁盘应存在 notes.md");
    assert.ok(!existsSync(join(ws, "draft.txt")), "重命名后旧文件 draft.txt 应被移除");

    // Write structured Markdown into `notes.md` with Chinese Mermaid flowchart + 2:1 CJK Box-Drawing Art + TOC headings
    writeFileSync(
      join(ws, "notes.md"),
      [
        "# Calcite v0.7.1 Studio Notes",
        "",
        "Multi-format native editing with **persisted view state**, live Mermaid SVG rendering, and 2:1 CJK box-art alignment.",
        "",
        "## Rich Document Surfaces",
        "",
        "```mermaid",
        "flowchart LR",
        '  A["摄像头"] --> B["手势识别 (MediaPipe)"] --> C["对局状态机"] --> D["ESP32 下位机"]',
        "```",
        "",
        "## 系统拓扑字符画 (2:1 等宽对齐)",
        "",
        "```text",
        "┌────────── PC (上位机 / Python) ──────────┐",
        "│  摄像头 ──► 手势识别 (MediaPipe)         │",
        "│  对局引擎 ──► 串口指令 (115200 bps)      │",
        "├──────────────────────────────────────────┤",
        "│  ESP32 下位机 ──► 舵机 / LED 阵列响应    │",
        "└──────────────────────────────────────────┘",
        "```",
        "",
        "## Quick Verification Snippet",
        "",
        "```ts",
        "export const status = runCalcitePipeline(4);",
        "```",
        "",
      ].join("\n"),
      "utf8",
    );
    // Close stale `draft.txt` doc tab and open `notes.md` directly from Resource Tree
    await page.locator(`[data-testid="editor-doc-close-${draftDocId}"]`).first().click();
    await notesEntry.click();
    const notesDocId = "editor:file:workspace:notes.md";
    await page.locator(`[data-testid="editor-doc-tab-${notesDocId}"]`).first().waitFor({ state: "visible", timeout: 10_000 });
    assert.equal((await page.locator(`[data-testid="editor-doc-badge-${notesDocId}"]`).textContent())?.trim(), "MD");

    const mdSurface = page.locator('[data-testid="markdown-document-surface"]').first();
    await mdSurface.waitFor({ state: "visible", timeout: 12_000 });
    assert.equal(await mdSurface.getAttribute("data-md-view"), "preview", "Markdown 初始默认应为仅查看 (preview) 模式");
    await mdSurface.locator('[data-testid="md-preview-pane"]').first().waitFor({ state: "visible", timeout: 8_000 });
    const initialMermaidSvg = mdSurface.locator('[data-testid="md-mermaid-block"][data-mermaid-state="ready"] .calcite-md-mermaid-svg-host svg').first();
    await initialMermaidSvg.waitFor({ state: "visible", timeout: 15_000 });
    const initialSvgBox = await initialMermaidSvg.boundingBox();
    assert.ok(initialSvgBox && initialSvgBox.width > 120 && initialSvgBox.height > 40, `首次仅查看预览 Mermaid SVG 尺寸异常: ${JSON.stringify(initialSvgBox)}`);
    await mdSurface.locator('[data-testid="md-boxart-block"][data-box-art="true"]').first().waitFor({ state: "visible", timeout: 8_000 });
    await mdSurface.locator('[data-testid="md-toc-toggle"]').first().click();
    await mdSurface.locator('[data-testid="md-toc-list"]').first().waitFor({ state: "visible", timeout: 6_000 });
    assert.ok(
      ((await mdSurface.locator('[data-testid="md-toc-list"]').textContent()) ?? "").includes("Rich Document Surfaces"),
      "Markdown TOC 应提取二级标题",
    );

    // 4. Verify ALL format-specific rich document surfaces start in view-first mode (JSON tree, CSV table, SVG preview, HTML preview, Binary hex)
    // 4a. `package.json` -> StructuredDataSurface (defaults to `tree`)
    await page.locator('[data-testid="mount-entry-workspace-package.json"]').first().click();
    const sdSurface = page.locator('[data-testid="structured-data-surface"]').first();
    await sdSurface.waitFor({ state: "visible", timeout: 12_000 });
    assert.equal(await sdSurface.getAttribute("data-sd-view"), "tree", "JSON/YAML/TOML 初始默认应为仅查看结构树 (tree) 模式");
    await sdSurface.locator('[data-testid="sd-profile-banner"]').first().waitFor({ state: "visible", timeout: 8_000 });
    await sdSurface.locator('[data-testid="sd-tree-view"]').first().waitFor({ state: "visible", timeout: 8_000 });
    await sdSurface.locator('[data-testid="sd-format-btn"]').first().waitFor({ state: "visible", timeout: 8_000 });
    assert.equal(
      await sdSurface.locator('[data-testid="sd-parse-status"]').first().getAttribute("data-valid"),
      "true",
      "package.json 语法校验应通过",
    );

    // 4b. `metrics.csv` -> CsvTableDocumentSurface (table mode, filter, source toggle & back)
    await page.locator('[data-testid="mount-entry-workspace-metrics.csv"]').first().click();
    const csvSurface = page.locator('[data-testid="csv-table-document-surface"]').first();
    await csvSurface.waitFor({ state: "visible", timeout: 12_000 });
    assert.equal(await csvSurface.getAttribute("data-csv-view"), "table", "CSV 默认应为 table 视图");
    await csvSurface.locator('[data-testid="csv-data-table"]').first().waitFor({ state: "visible", timeout: 8_000 });
    const csvFilter = csvSurface.locator('[data-testid="csv-filter-input"]').first();
    await csvFilter.fill("ffmpeg");
    await page.waitForFunction(() => {
      const rows = (globalThis as Record<string, any>).document.querySelectorAll('[data-testid="csv-data-table"] tbody tr');
      return rows.length === 1;
    }, { timeout: 6_000 });
    await csvFilter.fill("");
    await csvSurface.locator('[data-testid="csv-mode-source"]').first().click();
    await page.waitForFunction(
      () => (globalThis as Record<string, any>).document.querySelector('[data-testid="csv-table-document-surface"]')?.getAttribute("data-csv-view") === "source",
      { timeout: 6_000 },
    );
    await csvSurface.locator('[data-testid="csv-mode-table"]').first().click();
    await csvSurface.locator('[data-testid="csv-data-table"]').first().waitFor({ state: "visible", timeout: 8_000 });

    // 4c. `badge.svg` -> VisualMarkupDocumentSurface (defaults to `preview` SVG checkerboard)
    await page.locator('[data-testid="mount-entry-workspace-badge.svg"]').first().click();
    const svgSurface = page.locator('[data-testid="visual-markup-surface"][data-vm-kind="svg"]').first();
    await svgSurface.waitFor({ state: "visible", timeout: 12_000 });
    assert.equal(await svgSurface.getAttribute("data-vm-view"), "preview", "SVG 初始默认应为仅查看 (preview) 模式");
    await svgSurface.locator('[data-testid="vm-svg-preview-img"]').first().waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(
      (await page.locator('[data-testid="editor-doc-badge-editor:file:workspace:badge.svg"]').textContent())?.trim(),
      "SVG",
    );

    // 4d. `preview.html` -> VisualMarkupDocumentSurface (defaults to `preview` strict sandbox="" iframe)
    await page.locator('[data-testid="mount-entry-workspace-preview.html"]').first().click();
    const htmlSurface = page.locator('[data-testid="visual-markup-surface"][data-vm-kind="html"]').first();
    await htmlSurface.waitFor({ state: "visible", timeout: 12_000 });
    assert.equal(await htmlSurface.getAttribute("data-vm-view"), "preview", "HTML 初始默认应为仅查看 (preview) 模式");
    const htmlIframe = htmlSurface.locator('[data-testid="vm-html-iframe"]').first();
    await htmlIframe.waitFor({ state: "visible", timeout: 8_000 });
    assert.equal(await htmlIframe.getAttribute("sandbox"), "", "HTML 预览 iframe 必须严格设置 sandbox=\"\"");

    // 4e. `archive.bin` -> BinaryFileDocumentSurface (Hex dump guard, ZERO CodeMirror!)
    await page.locator('[data-testid="mount-entry-workspace-archive.bin"]').first().click();
    const binSurface = page.locator('[data-testid="binary-file-surface"]').first();
    await binSurface.waitFor({ state: "visible", timeout: 12_000 });
    await binSurface.locator('[data-testid="binary-hex-dump"]').first().waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(await binSurface.locator(".cm-editor").count(), 0, "二进制文件不得加载 CodeMirror 文本编辑器");
    assert.equal(
      (await page.locator('[data-testid="editor-doc-badge-editor:file:workspace:archive.bin"]').textContent())?.trim(),
      "BIN",
    );

    // 5. Open TS (`pipeline.ts`, `consumer.ts`), Python (`analyze.py` via Search), and Git Diff (`pipeline.ts`)
    const quickInput = page.locator('[data-testid="ide-quick-open-input"]').first();
    await page.keyboard.press("Control+p");
    await quickInput.waitFor({ state: "visible", timeout: 8_000 });
    await quickInput.fill("pipeline.ts");
    await page.locator('[data-testid="ide-quick-open-item"]', { hasText: "pipeline.ts" }).first().click();
    await page.locator('[data-testid="ide-code-document-surface"][data-file-path="src/pipeline.ts"]').first().waitFor({ state: "visible", timeout: 12_000 });

    // Edit & save `src/pipeline.ts` so Git has a real unstaged diff (Monaco editor kernel)
    const pipelineEditor = page.locator('[data-testid="ide-code-document-surface"][data-file-path="src/pipeline.ts"] .monaco-editor .view-lines, [data-testid="ide-code-document-surface"][data-file-path="src/pipeline.ts"] .cm-content').first();
    await pipelineEditor.waitFor({ state: "visible", timeout: 15_000 });
    await pipelineEditor.click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type("\n// edited-in-calcite-v070");
    const saveBtn = page.locator('[data-testid="ide-editor-save-btn"]').first();
    await page.waitForFunction(() => {
      const btn = (globalThis as Record<string, any>).document.querySelector('[data-testid="ide-editor-save-btn"]');
      return Boolean(btn && !btn.disabled);
    }, { timeout: 8_000 });
    await saveBtn.click();
    await page.waitForFunction(() => {
      const btn = (globalThis as Record<string, any>).document.querySelector('[data-testid="ide-editor-save-btn"]');
      return Boolean(btn && btn.disabled && /已保存|Saved/.test(btn.textContent || ""));
    }, { timeout: 10_000 });

    await page.keyboard.press("Control+p");
    await quickInput.waitFor({ state: "visible", timeout: 8_000 });
    await quickInput.fill("consumer.ts");
    await page.locator('[data-testid="ide-quick-open-item"]', { hasText: "consumer.ts" }).first().click();
    await page.locator('[data-testid="ide-code-document-surface"][data-file-path="src/consumer.ts"]').first().waitFor({ state: "visible", timeout: 12_000 });

    // Live Open-Standard TypeScript LSP Diagnostics + Hover + F12 Go-to-Definition
    const consumerSurface = page.locator('[data-testid="ide-code-document-surface"][data-file-path="src/consumer.ts"]').first();
    await page.waitForFunction(() => {
      const el = (globalThis as Record<string, any>).document.querySelector(
        '[data-testid="ide-code-document-surface"][data-file-path="src/consumer.ts"] [data-testid="ide-lsp-diagnostics-badge"]',
      );
      return Boolean(el && /[1-9]\d*E/.test(el.textContent || ""));
    }, { timeout: 15_000 });
    const line3 = consumerSurface.locator(".monaco-editor .view-line, .cm-line").filter({ hasText: "runCalcitePipeline" }).first();
    await line3.waitFor({ state: "visible", timeout: 10_000 });
    const callToken = line3.getByText("runCalcitePipeline").first();
    if (await callToken.isVisible().catch(() => false)) await callToken.click();
    else await line3.click();
    await consumerSurface.locator('[data-testid="ide-lsp-hover-btn"]').first().click();
    const hoverCard = consumerSurface.locator('[data-testid="ide-lsp-hover-card"]').first();
    await hoverCard.waitFor({ state: "visible", timeout: 10_000 });
    const hoverText = (await hoverCard.textContent()) ?? "";
    assert.ok(hoverText.includes("PipelineMetrics") || hoverText.includes("runCalcitePipeline"), `LSP 悬停应含类型签名: ${hoverText}`);

    // Verify single-pane standalone Monaco code editor fills .ide-editor-stage cleanly (VS Code full-bleed proportions) & capture Screenshot #2!
    const codeHostLayoutCheck = await consumerSurface.evaluate((el) => {
      const stage = el.querySelector(".ide-editor-stage");
      const host = el.querySelector(".ide-monaco-host, .ide-codemirror-host");
      if (!stage || !host) return null;
      const sr = stage.getBoundingClientRect();
      const hr = host.getBoundingClientRect();
      return {
        stageW: Math.round(sr.width),
        hostW: Math.round(hr.width),
        leftGap: Math.round(hr.left - sr.left),
        rightGap: Math.round(sr.right - hr.right),
      };
    });
    assert.ok(
      codeHostLayoutCheck &&
        codeHostLayoutCheck.hostW >= 600 &&
        codeHostLayoutCheck.hostW <= codeHostLayoutCheck.stageW + 2 &&
        Math.abs(codeHostLayoutCheck.leftGap - codeHostLayoutCheck.rightGap) <= 4,
      `单栏 Monaco 代码视图应在 1440px 下满宽贴合且无横向溢出: ${JSON.stringify(codeHostLayoutCheck)}`,
    );
    await page.locator(".toast").waitFor({ state: "hidden", timeout: 4_000 }).catch(() => {});
    await page.mouse.move(16, 16);
    await page.waitForTimeout(200);
    await auditDarkModeZeroGlareWhite(page, "v073-02-Centered-Code-Editor-Dark");
    await captureV070Screenshot(page, config.runOutputDir, "v073-02-centered-code-editor-dark.png");

    await consumerSurface.locator('[data-testid="ide-lsp-definition-btn"]').first().click();
    await page.locator('[data-testid="ide-code-document-surface"][data-file-path="src/pipeline.ts"]').first().waitFor({ state: "visible", timeout: 10_000 });

    // Open `scripts/analyze.py` via Left Push Search
    await page.locator('[data-testid="left-rail-search"]').first().click();
    const searchInput = page.locator('[data-testid="ide-search-query"]').first();
    await searchInput.waitFor({ state: "visible", timeout: 8_000 });
    await searchInput.fill("CALCITE_DOCK_SEARCH_TOKEN");
    await page.locator('[data-testid="ide-search-match-item"]').first().waitFor({ state: "visible", timeout: 10_000 });
    await page.locator('[data-testid="ide-search-match-item"]').first().click();
    await page.locator('[data-testid="ide-code-document-surface"][data-file-path="scripts/analyze.py"]').first().waitFor({ state: "visible", timeout: 10_000 });

    // Open Git Diff `pipeline.ts` via Left Push Git
    await page.locator('[data-testid="left-rail-scm"]').first().click();
    await page.locator('[data-testid="ide-git-pane"]').first().waitFor({ state: "visible", timeout: 10_000 });
    await page.locator('[data-testid="ide-git-section-unstaged"] button', { hasText: "pipeline.ts" }).first().click();
    await page.locator('[data-testid="ide-diff-view"]').first().waitFor({ state: "visible", timeout: 10_000 });

    // Assert SINGLE topbar `[编辑器]` tab even with 10+ files open inside Document Strip!
    assert.equal(
      await page.locator('[data-testid="wb-tabbar"] [data-testid^="wb-tab-editor"]').count(),
      1,
      "顶栏应仅保留 1 个干净的 [编辑器] 页签",
    );

    // 6. Subtle Icon-Only `+` Button (<= 36px) + Universal Horizontal Wheel Scrolling on Document Strip & Topbar!
    const newBtnBox = await page.locator('[data-testid="editor-doc-new-file-btn"]').first().boundingBox();
    assert.ok(newBtnBox && newBtnBox.width <= 36, `新建文件按钮必须为精简图标幽灵按钮 (width <= 36px)，实得=${JSON.stringify(newBtnBox)}`);

    // Switch back to Left Push Resources so Document Strip has realistic sidebar-open width (~1100px) & 10 open docs overflow!
    await page.locator('[data-testid="left-rail-resources"]').first().click();
    await page.locator('[data-testid="left-pane-resources"]').first().waitFor({ state: "visible", timeout: 8_000 });

    const docStripMetrics = await page.evaluate(() => {
      const g = globalThis as Record<string, any>;
      const el = g.document.querySelector(".editor-doc-strip-tabs");
      if (!el) return null;
      el.scrollLeft = 0;
      return { scrollWidth: el.scrollWidth, clientWidth: el.clientWidth };
    });
    assert.ok(
      docStripMetrics && docStripMetrics.scrollWidth > docStripMetrics.clientWidth,
      `10 个文档打开时 .editor-doc-strip-tabs 应触发横向溢出: ${JSON.stringify(docStripMetrics)}`,
    );

    const docStripBox = await page.locator(".editor-doc-strip-tabs").first().boundingBox();
    assert.ok(docStripBox, "无法获取 .editor-doc-strip-tabs 边界");
    await page.mouse.move(docStripBox.x + docStripBox.width / 2, docStripBox.y + docStripBox.height / 2);
    await page.mouse.wheel(0, 260);
    await page.waitForFunction(
      () => ((globalThis as Record<string, any>).document.querySelector(".editor-doc-strip-tabs")?.scrollLeft ?? 0) > 0,
      { timeout: 6_000 },
    );
    const docScrollAfterWheel = await page.evaluate(
      () => (globalThis as Record<string, any>).document.querySelector(".editor-doc-strip-tabs")?.scrollLeft ?? 0,
    );
    assert.ok(docScrollAfterWheel > 0, `文档栏垂直滚轮应转化为横向滚动，实得 scrollLeft=${docScrollAfterWheel}`);

    // Verify scroll chevrons are visible and left chevron scrolls back
    const docLeftChevron = page.locator('[data-testid="editor-doc-scroll-left"]').first();
    const docRightChevron = page.locator('[data-testid="editor-doc-scroll-right"]').first();
    await docLeftChevron.waitFor({ state: "visible", timeout: 6_000 });
    await docRightChevron.waitFor({ state: "visible", timeout: 6_000 });
    await docLeftChevron.click();
    await page.waitForFunction(
      (prev: number) => ((globalThis as Record<string, any>).document.querySelector(".editor-doc-strip-tabs")?.scrollLeft ?? prev) < prev,
      docScrollAfterWheel,
      { timeout: 6_000 },
    );

    // Screenshot #1 (`1440x900` Dark): Compact 2-Row Resource Explorer + Wheel-Scrollable Document Strip (subtle `+` icon) + Live Markdown Split Preview & TOC!
    await page.locator(`[data-testid="editor-doc-tab-${notesDocId}"]`).first().click();
    await mdSurface.waitFor({ state: "visible", timeout: 10_000 });
    if (!(await mdSurface.locator('[data-testid="md-toc-list"]').isVisible().catch(() => false))) {
      await mdSurface.locator('[data-testid="md-toc-toggle"]').first().click();
      await mdSurface.locator('[data-testid="md-toc-list"]').first().waitFor({ state: "visible", timeout: 6_000 });
    }
    await page.locator(".toast").waitFor({ state: "hidden", timeout: 4_000 }).catch(() => {});
    await page.mouse.move(16, 16);
    await page.waitForTimeout(250);
    await auditDarkModeZeroGlareWhite(page, "v070-01-Compact-Resource-Markdown-Split-Dark");
    await captureV070Screenshot(page, config.runOutputDir, "v070-01-compact-resource-and-markdown-split-dark.png");

    // Screenshot #2 (`1440x900` Dark): Split View (`package.json` Structured JSON Tree + Smart Profile | `metrics.csv` CSV Interactive Table) + Unclipped Right-Click Resource Context Menu!
    const pkgDocId = "editor:file:workspace:package.json";
    await page.locator(`[data-testid="editor-doc-tab-${pkgDocId}"]`).first().click();
    await sdSurface.waitFor({ state: "visible", timeout: 8_000 });
    await sdSurface.locator('[data-testid="sd-mode-tree"]').first().click();
    await sdSurface.locator('[data-testid="sd-tree-view"]').first().waitFor({ state: "visible", timeout: 6_000 });
    await page.locator('[data-testid="editor-doc-split-toggle"]').first().click();
    await page.locator('[data-testid="editor-doc-split-body"]').first().waitFor({ state: "visible", timeout: 8_000 });
    await page.locator('[data-testid="editor-doc-pane-secondary"] [data-testid="csv-table-document-surface"]').first().waitFor({ state: "visible", timeout: 8_000 });
    // Open right-click context menu on `notes.md` inside Resource Explorer and verify portal renders completely unclipped!
    await page.locator('[data-testid="mount-entry-workspace-notes.md"]').first().click({ button: "right" });
    const ctxMenu = page.locator('[data-testid="resource-context-menu"]').first();
    await ctxMenu.waitFor({ state: "visible", timeout: 6_000 });
    const ctxBox = await ctxMenu.boundingBox();
    assert.ok(ctxBox && ctxBox.width >= 180 && ctxBox.x + ctxBox.width <= 1440, `右键菜单不得被侧栏裁切: ${JSON.stringify(ctxBox)}`);
    await page.locator(".toast").waitFor({ state: "hidden", timeout: 4_000 }).catch(() => {});
    await page.waitForTimeout(250);
    await auditDarkModeZeroGlareWhite(page, "v070-02-Resource-Ctx-And-Structured-Csv-Dark");
    await captureV070Screenshot(page, config.runOutputDir, "v070-02-resource-ctx-and-structured-csv-dark.png");

    // Dismiss context menu & exit internal split
    await page.keyboard.press("Escape");
    await page.locator('[data-testid="resource-context-menu"]').waitFor({ state: "hidden", timeout: 5_000 });
    await page.locator('[data-testid="editor-doc-split-toggle"]').first().click();
    await page.locator('[data-testid="editor-doc-split-body"]').waitFor({ state: "hidden", timeout: 6_000 });

    // 6B. Sprint v0.7.1 + v0.7.2: Unified Project-Scoped Tab & Per-Document View-State Persistence (switch AWAY from view-first defaults -> Doc Switch + Topbar Switch + F5 Reload!)
    const csvDocId = "editor:file:workspace:metrics.csv";
    await page.locator(`[data-testid="editor-doc-tab-${notesDocId}"]`).first().click();
    await mdSurface.waitFor({ state: "visible", timeout: 8_000 });
    await mdSurface.locator('[data-testid="md-mode-split"]').first().click();
    await page.waitForFunction(
      () => (globalThis as Record<string, any>).document.querySelector('[data-testid="markdown-document-surface"]')?.getAttribute("data-md-view") === "split",
      { timeout: 6_000 },
    );
    if (!(await mdSurface.locator('[data-testid="md-toc-list"]').isVisible().catch(() => false))) {
      await mdSurface.locator('[data-testid="md-toc-toggle"]').first().click();
      await mdSurface.locator('[data-testid="md-toc-list"]').first().waitFor({ state: "visible", timeout: 6_000 });
    }

    await page.locator(`[data-testid="editor-doc-tab-${pkgDocId}"]`).first().click();
    await sdSurface.waitFor({ state: "visible", timeout: 8_000 });
    await sdSurface.locator('[data-testid="sd-mode-source"]').first().click();
    await page.waitForFunction(
      () => (globalThis as Record<string, any>).document.querySelector('[data-testid="structured-data-surface"]')?.getAttribute("data-sd-view") === "source",
      { timeout: 6_000 },
    );

    await page.locator(`[data-testid="editor-doc-tab-${csvDocId}"]`).first().click();
    await csvSurface.waitFor({ state: "visible", timeout: 8_000 });
    await csvSurface.locator('[data-testid="csv-mode-source"]').first().click();
    await page.waitForFunction(
      () => (globalThis as Record<string, any>).document.querySelector('[data-testid="csv-table-document-surface"]')?.getAttribute("data-csv-view") === "source",
      { timeout: 6_000 },
    );

    // Switch back to `notes.md` in internal doc strip -> MUST stay in non-default `split` + TOC open!
    await page.locator(`[data-testid="editor-doc-tab-${notesDocId}"]`).first().click();
    await mdSurface.waitFor({ state: "visible", timeout: 8_000 });
    assert.equal(await mdSurface.getAttribute("data-md-view"), "split", "切换文档页签后 Markdown 应保持用户切换的 split 模式");
    await mdSurface.locator('[data-testid="md-toc-list"]').first().waitFor({ state: "visible", timeout: 6_000 });

    // Switch topbar `[编辑器]` -> `[产线画布]` -> back to `[编辑器]` -> `notes.md` MUST still be active & `split` + TOC open!
    await page.locator(`[data-testid="wb-tab-${canvasTabId}"]`).first().click();
    await page.locator('[data-testid="flow-canvas"]').first().waitFor({ state: "visible", timeout: 10_000 });
    await page.locator('[data-testid="wb-tab-editor"]').first().click();
    await mdSurface.waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(
      await page.locator(`[data-testid="editor-doc-tab-${notesDocId}"]`).getAttribute("data-active"),
      "true",
      "切换顶栏页签返回编辑器后 notes.md 仍应处于激活态",
    );
    assert.equal(await mdSurface.getAttribute("data-md-view"), "split", "切换顶栏页签返回编辑器后 Markdown 应保持 split 模式");
    await mdSurface.locator('[data-testid="md-toc-list"]').first().waitFor({ state: "visible", timeout: 6_000 });

    // Real F5 reload -> `[编辑器]` tab, open document strip, active `notes.md` split+TOC, `package.json` source, and `metrics.csv` source MUST all persist!
    await watchdog.reloadAndVerify("v072-unified-session-after-reload", async () => {
      await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
      await page.locator('[data-testid="wb-tab-editor"]').first().waitFor({ state: "visible", timeout: 12_000 });
      await page.locator('[data-testid="editor-doc-strip"]').first().waitFor({ state: "visible", timeout: 15_000 });
      await page.locator(`[data-testid="editor-doc-tab-${notesDocId}"]`).first().waitFor({ state: "visible", timeout: 10_000 });
      await page.locator(`[data-testid="editor-doc-tab-${pkgDocId}"]`).first().waitFor({ state: "visible", timeout: 10_000 });
      await page.locator(`[data-testid="editor-doc-tab-${csvDocId}"]`).first().waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(
        await page.locator('[data-testid="wb-tab-editor"]').first().getAttribute("aria-selected"),
        "true",
        "F5 刷新后 [编辑器] 页签应自动恢复为激活页签",
      );
      await mdSurface.waitFor({ state: "visible", timeout: 12_000 });
      assert.equal(await mdSurface.getAttribute("data-md-view"), "split", "F5 刷新后 notes.md 应保持 split 模式");
      await mdSurface.locator('[data-testid="md-toc-list"]').first().waitFor({ state: "visible", timeout: 8_000 });

      // v0.7.3: Verify trailing `分栏模式` toggle is to the RIGHT of `源码`, and Left Pane is Formatted Preview while Right Pane is Source Editor!
      const splitBtnBox = await mdSurface.locator('[data-testid="md-mode-split"]').first().boundingBox();
      const sourceBtnBox = await mdSurface.locator('[data-testid="md-mode-source"]').first().boundingBox();
      assert.ok(
        splitBtnBox && sourceBtnBox && splitBtnBox.x > sourceBtnBox.x,
        `分栏模式开关应位于工具栏右侧次要区 (split.x > source.x): split=${JSON.stringify(splitBtnBox)}, source=${JSON.stringify(sourceBtnBox)}`,
      );
      const previewPaneBox = await mdSurface.locator('[data-testid="md-preview-pane"]').first().boundingBox();
      const splitCodeBox = await mdSurface.locator(".ide-codemirror-host").first().boundingBox();
      assert.ok(
        previewPaneBox && splitCodeBox && previewPaneBox.x < splitCodeBox.x,
        `分栏模式下左栏应保持带格式预览、右栏展开源码编辑 (preview.x < code.x): preview=${JSON.stringify(previewPaneBox)}, code=${JSON.stringify(splitCodeBox)}`,
      );

      // Track M2: Verify live Mermaid SVG rendering + source/diagram toggle + 2:1 CJK box-drawing monospace alignment AFTER F5 reload!
      const mermaidBlock = mdSurface.locator('[data-testid="md-mermaid-block"][data-mermaid-state="ready"]').first();
      await mermaidBlock.waitFor({ state: "visible", timeout: 15_000 });
      const mermaidSvg = mermaidBlock.locator(".calcite-md-mermaid-svg-host svg").first();
      await mermaidSvg.waitFor({ state: "visible", timeout: 10_000 });
      const svgBox = await mermaidSvg.boundingBox();
      assert.ok(svgBox && svgBox.width > 120 && svgBox.height > 24, `Mermaid 分栏矢量 SVG 尺寸异常: ${JSON.stringify(svgBox)}`);
      const svgText = (await mermaidSvg.textContent()) ?? "";
      assert.ok(!/Syntax error in text/i.test(svgText), `Mermaid SVG 不得出现语法错误炸弹图: ${svgText}`);

      // Toggle Mermaid Source -> Diagram and assert clean SVG restoration
      const mermaidToggle = mdSurface.locator('[data-testid="md-mermaid-toggle-source"]').first();
      await mermaidToggle.click();
      await mdSurface.locator('[data-testid="md-mermaid-block"][data-mermaid-state="source"]').first().waitFor({ state: "visible", timeout: 6_000 });
      await mermaidToggle.click();
      await mermaidBlock.waitFor({ state: "visible", timeout: 8_000 });
      await mermaidBlock.locator(".calcite-md-mermaid-svg-host svg").first().waitFor({ state: "visible", timeout: 8_000 });

      // Verify 2:1 CJK Box-Drawing Art block, 2:1 monospace font stack, AND actual rendered pixel right-edge alignment across all 6 lines!
      const boxArtBlock = mdSurface.locator('[data-testid="md-boxart-block"][data-box-art="true"]').first();
      await boxArtBlock.waitFor({ state: "visible", timeout: 8_000 });
      const boxArtMetrics = await boxArtBlock.evaluate((el) => {
        const g = globalThis as Record<string, any>;
        const fontFamily = g.window.getComputedStyle(el).fontFamily || "";
        const codeEl = el.querySelector("code") ?? el;
        const textNode = codeEl.firstChild;
        const lineWidths: number[] = [];
        if (textNode && textNode.nodeType === 3) {
          const text = String(textNode.textContent ?? "");
          let offset = 0;
          for (const line of text.split("\n")) {
            if (line.length > 0) {
              const range = g.document.createRange();
              range.setStart(textNode, offset);
              range.setEnd(textNode, offset + line.length);
              lineWidths.push(Math.round(range.getBoundingClientRect().width * 10) / 10);
            }
            offset += line.length + 1;
          }
        }
        return { fontFamily, lineWidths };
      });
      assert.ok(
        /Sarasa Mono SC|CalciteBoxDrawingHalf|NSimSun|SimSun/i.test(boxArtMetrics.fontFamily),
        `等宽字符画必须使用 2:1 中英等宽字体栈，实得 fontFamily=${boxArtMetrics.fontFamily}`,
      );
      assert.ok(boxArtMetrics.lineWidths.length === 6, `应测得 6 行框线字符画宽度: ${JSON.stringify(boxArtMetrics)}`);
      const spreadPx = Math.max(...boxArtMetrics.lineWidths) - Math.min(...boxArtMetrics.lineWidths);
      assert.ok(
        spreadPx <= 2.5,
        `2:1 中英等宽框线右边框必须像素对齐 (spread <= 2.5px)，实得 spread=${spreadPx.toFixed(1)}px widths=${JSON.stringify(boxArtMetrics.lineWidths)}`,
      );

      // Capture crisp 1440x900 dark screenshot of v0.7.3 Markdown Split Mode (Left Mermaid+Box-Art Preview | Right Source + Trailing Split Toggle)!
      await page.locator(".toast").waitFor({ state: "hidden", timeout: 4_000 }).catch(() => {});
      await page.mouse.move(16, 16);
      await page.waitForTimeout(250);
      await auditDarkModeZeroGlareWhite(page, "v073-01-Md-Split-Left-Preview-Trailing-Toggle-Dark");
      await captureV070Screenshot(page, config.runOutputDir, "v073-01-md-split-left-preview-trailing-toggle-dark.png");

      // Verify clicking trailing `分栏模式` toggle cleanly exits split back to primary `preview` mode
      await mdSurface.locator('[data-testid="md-mode-split"]').first().click();
      await page.waitForFunction(
        () => (globalThis as Record<string, any>).document.querySelector('[data-testid="markdown-document-surface"]')?.getAttribute("data-md-view") === "preview",
        { timeout: 6_000 },
      );

      await page.locator(`[data-testid="editor-doc-tab-${pkgDocId}"]`).first().click();
      await sdSurface.waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await sdSurface.getAttribute("data-sd-view"), "source", "F5 刷新后 package.json 应保持 source 模式");

      await page.locator(`[data-testid="editor-doc-tab-${csvDocId}"]`).first().click();
      await csvSurface.waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await csvSurface.getAttribute("data-csv-view"), "source", "F5 刷新后 metrics.csv 应保持 source 模式");
    });
    notes.push("unified-session-persistence+mermaid+boxart=verified");

    // Verify Topbar `.wb-tabbar-strip` horizontal wheel scrolling when overflowing (open extra built-in tabs)
    const extraTabKinds = ["factory", "browser", "terminal", "data-knowledge", "missions", "triggers", "app-specialists", "settings"];
    for (const kind of extraTabKinds) {
      await page.locator('[data-testid="wb-tab-add-btn"]').first().click();
      const item = page.locator(`[data-testid="wb-tab-add-${kind}"]`).first();
      if (await item.isVisible().catch(() => false)) {
        await item.click();
      } else {
        await page.keyboard.press("Escape");
      }
    }
    await page.locator('[data-testid="wb-tab-editor"]').first().click();
    // Temporarily use 1080px width if 1440px still fits all tabs, ensuring genuine overflow before wheel test
    let topOverflow = await page.evaluate(() => {
      const g = globalThis as Record<string, any>;
      const el = g.document.querySelector(".wb-tabbar-strip");
      return el ? { sw: el.scrollWidth, cw: el.clientWidth } : null;
    });
    if (topOverflow && topOverflow.sw <= topOverflow.cw + 4) {
      await page.setViewportSize({ width: 1020, height: 900 });
      await page.waitForTimeout(150);
      topOverflow = await page.evaluate(() => {
        const g = globalThis as Record<string, any>;
        const el = g.document.querySelector(".wb-tabbar-strip");
        return el ? { sw: el.scrollWidth, cw: el.clientWidth } : null;
      });
    }
    assert.ok(topOverflow && topOverflow.sw > topOverflow.cw, `顶栏多页签应触发横向溢出: ${JSON.stringify(topOverflow)}`);
    await page.evaluate(() => {
      const el = (globalThis as Record<string, any>).document.querySelector(".wb-tabbar-strip");
      if (el) el.scrollLeft = 0;
    });
    const topStripBox = await page.locator(".wb-tabbar-strip").first().boundingBox();
    assert.ok(topStripBox, "无法获取 .wb-tabbar-strip 边界");
    await page.mouse.move(topStripBox.x + topStripBox.width / 2, topStripBox.y + topStripBox.height / 2);
    await page.mouse.wheel(0, 220);
    await page.waitForFunction(
      () => ((globalThis as Record<string, any>).document.querySelector(".wb-tabbar-strip")?.scrollLeft ?? 0) > 0,
      { timeout: 6_000 },
    );
    await page.setViewportSize({ width: 1440, height: 900 });
    // Close extra tool tabs cleanly keeping canvas + editor
    for (const kind of extraTabKinds) {
      const closeBtn = page.locator(`[data-testid="wb-tab-close-${kind}"]`).first();
      if (await closeBtn.isVisible().catch(() => false)) {
        await closeBtn.click();
      }
    }

    // 7. Topbar Split `[Canvas] | [编辑器]` + Blocking TB-05 Geometry Audit at 1440x900 & 1200x800 + Git Commit
    const diffDocId = "editor:diff:u:src/pipeline.ts";
    await page.locator('[data-testid="left-rail-scm"]').first().click();
    await page.locator('[data-testid="ide-git-pane"]').first().waitFor({ state: "visible", timeout: 8_000 });
    await page.locator(`[data-testid="editor-doc-tab-${diffDocId}"]`).first().click();
    await page.locator('[data-testid="ide-diff-view"]').first().waitFor({ state: "visible", timeout: 10_000 });

    await page.locator('[data-testid="wb-tab-editor"]').first().click({ button: "right" });
    await page.locator('[data-testid="tab-ctx-split-right"]').first().click();
    await page.locator('[data-testid="top-level-dock-host"][data-pane-count="2"]').first().waitFor({ state: "visible", timeout: 12_000 });
    await page.locator(`[data-testid="top-level-dock-pane-${canvasTabId}"]`).first().waitFor({ state: "visible", timeout: 10_000 });
    await page.locator('[data-testid="top-level-dock-pane-editor"]').first().waitFor({ state: "visible", timeout: 10_000 });

    geometry = await auditViewportGeometry(
      page,
      [
        { width: 1440, height: 900, label: "desktop-1440-v070-split-dark" },
        { width: 1200, height: 800, label: "laptop-1200-v070-split-dark" },
      ],
      { throwOnIssues: true },
    );
    await page.setViewportSize({ width: 1440, height: 900 });

    // Stage from Diff view & Commit locally in Push Git sidebar
    await page.locator('[data-testid="ide-diff-stage"]').first().click();
    await page.locator('[data-testid="ide-git-section-staged"] button', { hasText: "pipeline.ts" }).first().waitFor({ state: "visible", timeout: 10_000 });
    await page.locator('[data-testid="ide-git-commit-input"]').first().fill("feat: commit pipeline edit from v0.7.0 Studio");
    await page.locator('[data-testid="ide-git-commit-btn"]').first().click();
    await page.waitForFunction(
      () => !(globalThis as Record<string, any>).document.querySelector('[data-testid="ide-git-section-staged"]')?.textContent?.includes("pipeline.ts"),
      { timeout: 10_000 },
    );
    assert.equal(runGit(ws, ["log", "-1", "--pretty=%s"]), "feat: commit pipeline edit from v0.7.0 Studio");

    // Collapse topbar split cleanly
    await page.locator('[data-testid="tabbar-unsplit-btn"]').first().click();
    await page.waitForFunction(
      () => (globalThis as Record<string, any>).document.querySelectorAll('[data-testid="top-level-dock-host"]').length === 0,
      { timeout: 8_000 },
    );

    // 8. Stage K2 Continuity: App Center LSP Cards -> Scaffold `demo-notes-panel` -> Pack `.calcite-pkg` -> Open as Topbar Tab
    await page.locator('[data-testid="left-rail-settings-btn"]').first().click();
    await page.locator('[data-testid="settings-tab-plugins"]').first().waitFor({ state: "visible", timeout: 10_000 });
    await page.locator('[data-testid="settings-tab-plugins"]').first().click();
    await page.locator('[data-testid="plugin-manager-panel"]').first().waitFor({ state: "visible", timeout: 10_000 });
    await page.locator('[data-testid="lsp-builtin-typescript"]').first().waitFor({ state: "visible", timeout: 10_000 });

    await page.locator('[data-testid="app-center-scaffold-btn"]').first().click();
    await page.locator('[data-testid="app-scaffold-modal"]').first().waitFor({ state: "visible", timeout: 8_000 });
    await page.locator('[data-testid="app-scaffold-template-surface-panel"]').first().click();
    await page.locator('[data-testid="app-scaffold-name"]').first().fill("Demo Notes Panel");
    await page.locator('[data-testid="app-scaffold-id"]').first().fill("demo-notes-panel");
    await page.locator('[data-testid="app-scaffold-submit-btn"]').first().click();
    await page.locator('[data-testid="app-scaffold-success"]').first().waitFor({ state: "visible", timeout: 10_000 });
    await page.locator('[data-testid="app-scaffold-close-btn"]').first().click();

    await page.locator('[data-testid="app-pack-btn-demo-notes-panel"]').first().click();
    await page.locator('[data-testid="app-pack-result"]').first().waitFor({ state: "visible", timeout: 10_000 });
    const exportsDir = join(ws, ".calcite", "exports");
    assert.ok(existsSync(exportsDir) && readdirSync(exportsDir).some((f) => f.endsWith(".calcite-pkg")), "磁盘应生成真实 .calcite-pkg 文件");

    await page.locator('[data-testid="app-open-surface-btn-demo-notes-panel"]').first().click();
    await page.locator('[data-testid="wb-tab-app:demo-notes-panel"]').first().waitFor({ state: "visible", timeout: 10_000 });
    await page.locator('[data-testid="ide-custom-app-surface"]').first().waitFor({ state: "visible", timeout: 15_000 });
    await page.locator('[data-testid="ide-custom-app-frame"]').first().waitFor({ state: "visible", timeout: 15_000 });

    // 9. Sprint v0.8.0 Track O3: Full Word (.docx), Excel (.xlsx), PowerPoint (.pptx) & PDF (.pdf) Preview + Direct Editing Round-Trip!
    await page.locator('[data-testid="wb-tab-editor"]').first().click();
    await page.locator('[data-testid="editor-doc-strip"]').first().waitFor({ state: "visible", timeout: 10_000 });

    // 9a. Create `report.docx` via Resource Explorer Right-Click `新建文件` (verifies `/api/workspace/file/create` auto-starter OOXML binary!)
    await page.locator('[data-testid="left-rail-resources"]').first().click();
    await page.locator('[data-testid="left-pane-resources"]').first().waitFor({ state: "visible", timeout: 8_000 });
    await page.locator('[data-testid="mount-chip-workspace"] .resource-root-header').first().click({ button: "right" });
    await page.locator('[data-testid="resource-context-menu"]').first().waitFor({ state: "visible", timeout: 6_000 });
    await page.locator('[data-testid="res-ctx-new-file"]').first().click();
    await page.locator('[data-testid="resource-newfile-input"]').first().fill("report.docx");
    await page.locator('[data-testid="resource-newfile-submit"]').first().click();

    const docxId = "editor:file:workspace:report.docx";
    await page.locator(`[data-testid="editor-doc-tab-${docxId}"]`).first().waitFor({ state: "visible", timeout: 12_000 });
    await page.locator('[data-testid="office-word-pane"]').first().waitFor({ state: "visible", timeout: 12_000 });
    const docxInitBuf = readFileSync(join(ws, "report.docx"));
    assert.ok(docxInitBuf.length > 200 && docxInitBuf[0] === 0x50 && docxInitBuf[1] === 0x4b, "右键新建 report.docx 应自动生成有效 OOXML ZIP 文件");

    // Create `budget.xlsx`, `deck.pptx`, and `brief.pdf` via Editor `+` Ghost Button (verifies `client.createOfficeStarter`)
    const createViaEditorPlus = async (relName: string): Promise<string> => {
      await page.locator('[data-testid="editor-doc-new-file-btn"]').first().click();
      await page.locator('[data-testid="editor-new-file-bar"]').first().waitFor({ state: "visible", timeout: 6_000 });
      await page.locator('[data-testid="editor-new-file-name"]').first().fill(relName);
      await page.locator('[data-testid="editor-new-file-confirm"]').first().click();
      const docId = `editor:file:workspace:${relName}`;
      await page.locator(`[data-testid="editor-doc-tab-${docId}"]`).first().waitFor({ state: "visible", timeout: 12_000 });
      return docId;
    };
    const xlsxId = await createViaEditorPlus("budget.xlsx");
    await page.locator('[data-testid="office-excel-pane"]').first().waitFor({ state: "visible", timeout: 12_000 });
    const pptxId = await createViaEditorPlus("deck.pptx");
    await page.locator('[data-testid="office-ppt-pane"]').first().waitFor({ state: "visible", timeout: 12_000 });
    const pdfId = await createViaEditorPlus("brief.pdf");
    await page.locator('[data-testid="office-pdf-pane"]').first().waitFor({ state: "visible", timeout: 12_000 });
    await page.locator('[data-testid="office-pdf-iframe"]').first().waitFor({ state: "visible", timeout: 12_000 });
    await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});

    assert.ok(readFileSync(join(ws, "budget.xlsx")).subarray(0, 2).toString("ascii") === "PK", "budget.xlsx 应为有效 OOXML");
    assert.ok(readFileSync(join(ws, "deck.pptx")).subarray(0, 2).toString("ascii") === "PK", "deck.pptx 应为有效 OOXML");
    assert.ok(readFileSync(join(ws, "brief.pdf")).subarray(0, 5).toString("ascii") === "%PDF-", "brief.pdf 应为有效 PDF");

    // Collapse Push sidebar for spacious Office Studio editing & side-by-side screenshots
    const sidebarOpenNow = await page.locator('[data-testid="left-workspace-sidebar"]').first().getAttribute("data-open");
    if (sidebarOpenNow === "true") {
      await page.locator('[data-testid="left-sidebar-collapse-btn"]').first().click();
      await page.waitForFunction(
        () => (globalThis as Record<string, any>).document.querySelector('[data-testid="left-workspace-sidebar"]')?.getAttribute("data-open") === "false",
        undefined,
        { timeout: 6_000 },
      );
    }

    // 9b. Word (.docx): View-first preview -> Split mode (Left preview | Right editor) -> Append heading -> Save -> Verify disk OOXML round-trip
    await page.locator(`[data-testid="editor-doc-tab-${docxId}"]`).first().click();
    const wordPane = page.locator('[data-testid="office-word-pane"]').first();
    await wordPane.waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(await wordPane.getAttribute("data-office-view"), "preview", "Word 文档初始默认应为仅查看 preview 模式");
    assert.equal(await wordPane.locator('[data-testid="office-word-mode-preview"]').first().getAttribute("aria-pressed"), "true");
    await wordPane.locator('[data-testid="office-word-preview-pane"]').first().waitFor({ state: "visible", timeout: 8_000 });

    await wordPane.locator('[data-testid="office-word-mode-split"]').first().click();
    await page.waitForFunction(
      () => (globalThis as Record<string, any>).document.querySelector('[data-testid="office-word-pane"]')?.getAttribute("data-office-view") === "split",
      { timeout: 6_000 },
    );
    const wordPrevBox = await wordPane.locator('[data-testid="office-word-preview-pane"]').first().boundingBox();
    const wordEditBox = await wordPane.locator('[data-testid="office-word-edit-pane"]').first().boundingBox();
    assert.ok(wordPrevBox && wordEditBox && wordPrevBox.x < wordEditBox.x, "Word 分栏应左预览右编辑");

    // Tiptap WYSIWYG is default rich editor; verify it mounts, then toggle to Markdown Source for deterministic round-trip edit
    await wordPane.locator('[data-testid="office-word-rich-editor"]').first().waitFor({ state: "visible", timeout: 10_000 });
    await wordPane.locator('[data-testid="office-word-raw-toggle"]').first().click();
    const wordArea = wordPane.locator('[data-testid="office-word-textarea"]').first();
    await wordArea.waitFor({ state: "visible", timeout: 6_000 });
    const origWordMd = await wordArea.inputValue();
    await wordArea.fill(`${origWordMd.trimEnd()}\n\n## 第二阶段交付计划\n\n方解石 Office Studio 已支持 Word 原样双向编辑与实时落盘。\n`);
    const saveDocxBtn = wordPane.locator('[data-testid="office-save-docx-btn"]').first();
    await page.waitForFunction(
      () => {
        const b = (globalThis as Record<string, any>).document.querySelector('[data-testid="office-save-docx-btn"]');
        return Boolean(b && !b.disabled);
      },
      { timeout: 6_000 },
    );
    await saveDocxBtn.click();
    await page.waitForFunction(
      () => {
        const b = (globalThis as Record<string, any>).document.querySelector('[data-testid="office-save-docx-btn"]');
        return Boolean(b && b.disabled && /已保存|Saved/.test(b.textContent || ""));
      },
      { timeout: 10_000 },
    );
    const parsedDocx = parseOfficeBuffer(readFileSync(join(ws, "report.docx")), "report.docx");
    assert.ok(parsedDocx.markdown.includes("第二阶段交付计划"), `磁盘 report.docx 应持久化新标题: ${parsedDocx.markdown}`);

    // 9c. Excel (.xlsx): FortuneSheet Pro Grid default -> toggle to Lightweight Multi-sheet grid -> Edit mode -> Add Row + Edit Cell + Add Sheet -> Save -> Verify 2 sheets on disk
    await page.locator(`[data-testid="editor-doc-tab-${xlsxId}"]`).first().click();
    const excelPane = page.locator('[data-testid="office-excel-pane"]').first();
    await excelPane.waitFor({ state: "visible", timeout: 10_000 });
    const proGridToggle = excelPane.locator('[data-testid="office-xlsx-progrid-toggle"]').first();
    if ((await proGridToggle.getAttribute("aria-pressed")) === "true") {
      await excelPane.locator('[data-testid="office-xlsx-progrid-summary"]').first().waitFor({ state: "visible", timeout: 8_000 });
      await proGridToggle.click();
    }
    await excelPane.locator('[data-testid="office-sheet-tab-0"]').first().waitFor({ state: "visible", timeout: 8_000 });
    await excelPane.locator('[data-testid="office-xlsx-edit-toggle"]').first().click();
    await excelPane.locator('[data-testid="office-xlsx-add-row"]').first().click();
    await excelPane.locator('[data-testid="office-xlsx-cell-1-0"]').first().fill("算力节点集群");
    await excelPane.locator('[data-testid="office-xlsx-cell-1-1"]').first().fill("4800");
    await excelPane.locator('[data-testid="office-xlsx-cell-1-2"]').first().fill("已核验");
    await excelPane.locator('[data-testid="office-xlsx-add-sheet"]').first().click();
    await excelPane.locator('[data-testid="office-sheet-tab-1"]').first().waitFor({ state: "visible", timeout: 6_000 });
    await excelPane.locator('[data-testid="office-xlsx-cell-0-0"]').first().fill("Q3 目标");
    await excelPane.locator('[data-testid="office-xlsx-cell-0-1"]').first().fill("99.9%");
    const saveXlsxBtn = excelPane.locator('[data-testid="office-save-xlsx-btn"]').first();
    await saveXlsxBtn.click();
    await page.waitForFunction(
      () => {
        const b = (globalThis as Record<string, any>).document.querySelector('[data-testid="office-save-xlsx-btn"]');
        return Boolean(b && b.disabled && /已保存|Saved/.test(b.textContent || ""));
      },
      { timeout: 10_000 },
    );
    const parsedXlsx = parseOfficeBuffer(readFileSync(join(ws, "budget.xlsx")), "budget.xlsx");
    assert.equal(parsedXlsx.sheets?.length, 2, `磁盘 budget.xlsx 应包含 2 个工作表，实得=${parsedXlsx.sheets?.length}`);
    assert.ok(
      parsedXlsx.sheets?.[0]?.rows.some((r) => r.includes("算力节点集群") && r.includes("4800")),
      `Sheet1 应包含新编辑行: ${JSON.stringify(parsedXlsx.sheets?.[0]?.rows)}`,
    );
    assert.ok(
      parsedXlsx.sheets?.[1]?.rows.some((r) => r.includes("Q3 目标")),
      `Sheet2 应包含新编辑单元格: ${JSON.stringify(parsedXlsx.sheets?.[1]?.rows)}`,
    );

    // Capture Screenshot #1 (`1440x900` Dark): Word (.docx) Split Preview/Editor alongside Excel (.xlsx) Editable Multi-Sheet Grid!
    await page.locator(`[data-testid="editor-doc-tab-${docxId}"]`).first().click();
    await wordPane.waitFor({ state: "visible", timeout: 8_000 });
    assert.equal(await wordPane.getAttribute("data-office-view"), "split", "切回 report.docx 应自动保持 split 视图状态");
    await page.locator('[data-testid="editor-doc-split-toggle"]').first().click();
    await page.locator('[data-testid="editor-doc-split-body"]').first().waitFor({ state: "visible", timeout: 8_000 });
    const secExcel = page.locator('[data-testid="editor-doc-pane-secondary"] [data-testid="office-excel-pane"]').first();
    await secExcel.waitFor({ state: "visible", timeout: 10_000 });
    const secProGridToggle = secExcel.locator('[data-testid="office-xlsx-progrid-toggle"]').first();
    if ((await secProGridToggle.getAttribute("aria-pressed")) === "true") {
      await secProGridToggle.click();
    }
    await secExcel.locator('[data-testid="office-sheet-tab-0"]').first().click();
    await secExcel.locator('[data-testid="office-xlsx-edit-toggle"]').first().click();
    await secExcel.locator('[data-testid="office-xlsx-cell-1-0"]').first().waitFor({ state: "visible", timeout: 6_000 });
    await page.locator(".toast").waitFor({ state: "hidden", timeout: 4_000 }).catch(() => {});
    await page.mouse.move(16, 16);
    await page.waitForTimeout(250);
    await auditDarkModeZeroGlareWhite(page, "v080-01-Word-Excel-Studio-Dark");
    await captureV070Screenshot(page, config.runOutputDir, "v080-01-word-excel-studio-dark.png");
    await page.locator('[data-testid="editor-doc-split-toggle"]').first().click();
    await page.locator('[data-testid="editor-doc-split-body"]').waitFor({ state: "hidden", timeout: 6_000 });

    // 9d. PowerPoint (.pptx): 16:9 stage + filmstrip -> Edit title & notes + Add Slide -> Save -> Verify 2 slides on disk
    await page.locator(`[data-testid="editor-doc-tab-${pptxId}"]`).first().click();
    const pptPane = page.locator('[data-testid="office-ppt-pane"]').first();
    await pptPane.waitFor({ state: "visible", timeout: 10_000 });
    await pptPane.locator('[data-testid="office-ppt-stage"]').first().waitFor({ state: "visible", timeout: 8_000 });
    await pptPane.locator('[data-testid="office-ppt-thumb-1"]').first().waitFor({ state: "visible", timeout: 8_000 });
    await pptPane.locator('[data-testid="office-ppt-edit-toggle"]').first().click();
    await pptPane.locator('[data-testid="office-ppt-editor-panel"]').first().waitFor({ state: "visible", timeout: 6_000 });
    await pptPane.locator('[data-testid="office-ppt-edit-title"]').first().fill("方解石 v0.8 架构演进");
    await pptPane.locator('[data-testid="office-ppt-edit-body"]').first().fill("多模态原生文档工作台\n零依赖 OOXML 读写内核\n端到端中文 PDF 批注与重排");
    await pptPane.locator('[data-testid="office-ppt-edit-notes"]').first().fill("重点演示实时落盘与 16:9 放映舞台");
    await pptPane.locator('[data-testid="office-ppt-add-slide"]').first().click();
    await pptPane.locator('[data-testid="office-ppt-thumb-2"]').first().waitFor({ state: "visible", timeout: 6_000 });
    await pptPane.locator('[data-testid="office-ppt-edit-title"]').first().fill("实时协同与质量门禁");
    await pptPane.locator('[data-testid="office-ppt-edit-body"]').first().fill("100% 纯语义暗色主题\n零刺眼白底与严格几何审计");
    await pptPane.locator('[data-testid="office-save-pptx-btn"]').first().click();
    await page.waitForFunction(
      () => {
        const b = (globalThis as Record<string, any>).document.querySelector('[data-testid="office-save-pptx-btn"]');
        return Boolean(b && b.disabled && /已保存|Saved/.test(b.textContent || ""));
      },
      { timeout: 10_000 },
    );
    const parsedPptx = parseOfficeBuffer(readFileSync(join(ws, "deck.pptx")), "deck.pptx");
    assert.equal(parsedPptx.pages?.length, 2, `磁盘 deck.pptx 应持久化 2 页幻灯片，实得=${parsedPptx.pages?.length}`);
    assert.ok(parsedPptx.pages?.[0]?.title?.includes("方解石 v0.8 架构演进"), `第 1 页标题异常: ${JSON.stringify(parsedPptx.pages?.[0])}`);
    assert.ok(parsedPptx.pages?.[0]?.notes?.includes("重点演示实时落盘"), `第 1 页演讲者备注未持久化: ${JSON.stringify(parsedPptx.pages?.[0])}`);
    assert.ok(parsedPptx.pages?.[1]?.title?.includes("实时协同与质量门禁"), `第 2 页标题异常: ${JSON.stringify(parsedPptx.pages?.[1])}`);
    await pptPane.locator('[data-testid="office-ppt-thumb-1"]').first().click();
    await pptPane.locator('[data-testid="office-ppt-edit-toggle"]').first().click();

    // 9e. PDF (.pdf): Native iframe -> Text toggle & back -> Edit panel (Rotate 90°, Add Page, Chinese Annotation, Metadata) -> Save -> Verify 2 pages, 90°, cache-busted iframe!
    await page.locator(`[data-testid="editor-doc-tab-${pdfId}"]`).first().click();
    const pdfPane = page.locator('[data-testid="office-pdf-pane"]').first();
    await pdfPane.waitFor({ state: "visible", timeout: 10_000 });
    const pdfIframe = pdfPane.locator('[data-testid="office-pdf-iframe"]').first();
    await pdfIframe.waitFor({ state: "visible", timeout: 10_000 });
    await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});
    const pdfSrcBefore = (await pdfIframe.getAttribute("src")) ?? "";
    assert.ok(pdfSrcBefore.includes("/api/mounts/workspace/raw/brief.pdf"), `PDF iframe src 异常: ${pdfSrcBefore}`);

    await pdfPane.locator('[data-testid="office-pdf-mode-text"]').first().click();
    await page.waitForFunction(
      () => (globalThis as Record<string, any>).document.querySelector('[data-testid="office-pdf-pane"]')?.getAttribute("data-office-view") === "text",
      { timeout: 6_000 },
    );
    await pdfPane.locator('[data-testid="office-pdf-mode-native"]').first().click();
    await pdfPane.locator('[data-testid="office-pdf-iframe"]').first().waitFor({ state: "visible", timeout: 8_000 });
    await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});

    await pdfPane.locator('[data-testid="office-pdf-edit-toggle"]').first().click();
    const pdfEditorPanel = pdfPane.locator('[data-testid="office-pdf-editor-panel"]').first();
    await pdfEditorPanel.waitFor({ state: "visible", timeout: 8_000 });
    await pdfEditorPanel.locator('[data-testid="office-pdf-rotate-0"]').first().waitFor({ state: "visible", timeout: 10_000 });
    await pdfEditorPanel.locator('[data-testid="office-pdf-rotate-0"]').first().click();
    await pdfEditorPanel.locator('[data-testid="office-pdf-add-page"]').first().click();
    await pdfEditorPanel.locator('[data-testid="office-pdf-annot-text"]').first().fill("方解石审阅通过");
    await pdfEditorPanel.locator('[data-testid="office-pdf-meta-title"]').first().fill("方解石 v0.8 架构简报");
    await pdfEditorPanel.locator('[data-testid="office-save-pdf-btn"]').first().click();

    await pdfEditorPanel.locator('[data-testid="office-pdf-rotate-1"]').first().waitFor({ state: "visible", timeout: 15_000 });
    await page.waitForFunction(
      () => {
        const panel = (globalThis as Record<string, any>).document.querySelector('[data-testid="office-pdf-editor-panel"]');
        const iframe = (globalThis as Record<string, any>).document.querySelector('[data-testid="office-pdf-iframe"]');
        const src = String(iframe?.getAttribute("src") ?? "");
        return Boolean(panel && /90deg/.test(panel.textContent || "") && /[?&]v=\d+\b/.test(src));
      },
      { timeout: 12_000 },
    );
    const pdfSrcAfter = (await pdfPane.locator('[data-testid="office-pdf-iframe"]').first().getAttribute("src")) ?? "";
    assert.notEqual(pdfSrcAfter, pdfSrcBefore, "保存 PDF 后 iframe src 必须带 cache-buster 刷新");
    assert.match(pdfSrcAfter, /[?&]v=1\b/, `PDF iframe src 应包含 v=1 cache-buster: ${pdfSrcAfter}`);

    // Verify persisted PDF structure directly against real daemon `/api/workspace/office/pdf-info`
    const pdfInfoResp = await fetch(`${daemon.baseUrl}/api/workspace/office/pdf-info`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${daemon.token}` },
      body: JSON.stringify({ path: "brief.pdf" }),
    });
    assert.equal(pdfInfoResp.status, 200, "pdf-info 校验接口应返回 200");
    const pdfInfoJson = (await pdfInfoResp.json()) as {
      pageCount: number;
      metadata: { title: string };
      pages: Array<{ index: number; rotation: number }>;
    };
    assert.equal(pdfInfoJson.pageCount, 2, `磁盘 brief.pdf 应为 2 页: ${JSON.stringify(pdfInfoJson)}`);
    assert.equal(pdfInfoJson.pages[0]?.rotation, 90, `第 1 页旋转应为 90°: ${JSON.stringify(pdfInfoJson)}`);
    assert.equal(pdfInfoJson.metadata.title, "方解石 v0.8 架构简报", `PDF 标题元信息未持久化: ${JSON.stringify(pdfInfoJson)}`);

    // Capture Screenshot #2 (`1440x900` Dark): PowerPoint (.pptx) 16:9 Slide Deck alongside PDF (.pdf) Native Reader + Real PDF Editor!
    await page.locator(`[data-testid="editor-doc-tab-${pptxId}"]`).first().click();
    await pptPane.locator('[data-testid="office-ppt-stage"]').first().waitFor({ state: "visible", timeout: 8_000 });
    await page.locator('[data-testid="editor-doc-split-toggle"]').first().click();
    await page.locator('[data-testid="editor-doc-split-body"]').first().waitFor({ state: "visible", timeout: 8_000 });
    const secPdf = page.locator('[data-testid="editor-doc-pane-secondary"] [data-testid="office-pdf-pane"]').first();
    await secPdf.locator('[data-testid="office-pdf-iframe"]').first().waitFor({ state: "visible", timeout: 10_000 });
    await secPdf.locator('[data-testid="office-pdf-edit-toggle"]').first().click();
    await secPdf.locator('[data-testid="office-pdf-rotate-1"]').first().waitFor({ state: "visible", timeout: 10_000 });
    await page.locator(".toast").waitFor({ state: "hidden", timeout: 4_000 }).catch(() => {});
    await page.mouse.move(16, 16);
    await page.waitForTimeout(300);
    await auditDarkModeZeroGlareWhite(page, "v080-02-Ppt-Pdf-Studio-Dark");
    await captureV070Screenshot(page, config.runOutputDir, "v080-02-ppt-pdf-studio-dark.png");

    // Blocking TB-05 Geometry Audit on Office Studio Split View at 1440x900 & 1200x800
    geometry = await auditViewportGeometry(
      page,
      [
        { width: 1440, height: 900, label: "desktop-1440-v080-office-studio-dark" },
        { width: 1200, height: 800, label: "laptop-1200-v080-office-studio-dark" },
      ],
      { throwOnIssues: true },
    );
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator('[data-testid="editor-doc-split-toggle"]').first().click();
    await page.locator('[data-testid="editor-doc-split-body"]').waitFor({ state: "hidden", timeout: 6_000 });
    notes.push("v080-office-studio-roundtrip=docx+xlsx+pptx+pdf=verified");

    // 10. Sprint v0.8.1 Track L2: 3.1 MB Single-Line Minified JS OOM Stress + Legacy `.doc` -> `.docx` + `.rtf` Round-Trip + `.epub` E-Book Reader!
    const hugeUnit = "var _calciteChunk=function(a,b){return (a+b)*2;};";
    const hugeTargetBytes = Math.round(3.1 * 1024 * 1024);
    const hugeBundle = hugeUnit.repeat(Math.ceil(hugeTargetBytes / hugeUnit.length)).slice(0, hugeTargetBytes);
    writeFileSync(join(ws, "huge-bundle.js"), hugeBundle, "utf8");
    writeFileSync(
      join(ws, "legacy-plan.doc"),
      buildMinimalOle2Doc(
        "方解石旧版二进制 Word 方案书。\r第一条：纯 Node OLE2 CFBF 零依赖解析，完整保留中文段落。\r第二条：支持一键转为可编辑 .docx 并在 Studio 中继续撰写。\r",
        "Calcite Legacy Binary DOC Verified\r",
      ),
    );
    writeFileSync(join(ws, "handbook.epub"), buildMinimalChineseEpub());

    const openViaQuickOpen = async (fileName: string): Promise<string> => {
      await page.keyboard.press("Control+p");
      const qIn = page.locator('[data-testid="ide-quick-open-input"]').first();
      await qIn.waitFor({ state: "visible", timeout: 8_000 });
      await qIn.fill(fileName);
      await page.locator('[data-testid="ide-quick-open-item"]', { hasText: fileName }).first().click();
      const docId = `editor:file:workspace:${fileName}`;
      await page.locator(`[data-testid="editor-doc-tab-${docId}"]`).first().waitFor({ state: "visible", timeout: 12_000 });
      return docId;
    };

    // 10a. Open 3.1 MB single-line minified JS -> ZERO crash, ZERO HTTP 413, truncated banner, LSP paused, save locked, expand to 2 MB!
    const hugeId = await openViaQuickOpen("huge-bundle.js");
    const hugeSurface = page.locator('[data-testid="ide-code-document-surface"][data-file-path="huge-bundle.js"]').first();
    await hugeSurface.waitFor({ state: "visible", timeout: 15_000 });
    const hugeBanner = hugeSurface.locator('[data-testid="ide-large-file-banner"][data-guard-tier="truncated"]').first();
    await hugeBanner.waitFor({ state: "visible", timeout: 12_000 });
    await hugeSurface.locator('[data-testid="ide-lsp-paused-pill"]').first().waitFor({ state: "visible", timeout: 8_000 });
    assert.equal(await hugeSurface.locator('[data-testid="ide-editor-save-btn"]').first().isDisabled(), true, "截断大文件必须锁定保存按钮防止覆盖磁盘");
    await hugeSurface.locator('[data-testid="ide-large-file-expand-btn"]').first().waitFor({ state: "visible", timeout: 8_000 });

    // Capture Screenshot #2 (`1440x900` Dark): 3.1 MB single-line minified JS opened smoothly with read-only truncation banner & LSP paused!
    await page.locator(".toast").waitFor({ state: "hidden", timeout: 4_000 }).catch(() => {});
    await page.mouse.move(16, 16);
    await page.waitForTimeout(250);
    await auditDarkModeZeroGlareWhite(page, "v081-02-Large-File-3MB-Guard-Dark");
    await captureV070Screenshot(page, config.runOutputDir, "v081-02-large-file-3mb-guard-dark.png");

    // Click `加载至 2 MB (只读)` -> assert still smooth, still truncated & read-only, expand button disappears
    await hugeSurface.locator('[data-testid="ide-large-file-expand-btn"]').first().click();
    await hugeSurface.locator('[data-testid="ide-large-file-expand-btn"]').waitFor({ state: "hidden", timeout: 15_000 });
    await hugeSurface.locator('[data-testid="ide-large-file-banner"][data-guard-tier="truncated"]').first().waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(await hugeSurface.locator('[data-testid="ide-editor-save-btn"]').first().isDisabled(), true, "加载至 2 MB 后 3.1 MB 文件仍须保持只读锁定");

    // 10b. Open `handbook.epub` BEFORE `legacy-plan.doc` so Split View pairs E-Book Studio (LEFT) | Legacy `.doc` (RIGHT)!
    const epubId = await openViaQuickOpen("handbook.epub");
    assert.equal((await page.locator(`[data-testid="editor-doc-badge-${epubId}"]`).textContent())?.trim(), "EPUB");
    const ebookPane = page.locator('[data-testid="office-ebook-pane"]').first();
    await ebookPane.waitFor({ state: "visible", timeout: 12_000 });
    const metaPillText = (await ebookPane.locator('[data-testid="ebook-meta-pill"]').first().textContent()) ?? "";
    assert.ok(metaPillText.includes("林深"), `EPUB 元信息应含作者林深: ${metaPillText}`);
    const epubFidelityToggle = ebookPane.locator('[data-testid="ebook-fidelity-toggle"]').first();
    if (await epubFidelityToggle.isVisible().catch(() => false)) {
      if (!(await ebookPane.locator('[data-testid="ebook-toc-list"]').isVisible().catch(() => false))) {
        await epubFidelityToggle.click();
      }
    }
    await ebookPane.locator('[data-testid="ebook-toc-list"]').first().waitFor({ state: "visible", timeout: 8_000 });
    assert.equal(await ebookPane.locator('[data-testid="ebook-toc-list"] [data-testid^="ebook-toc-item-"]').count(), 2, "EPUB 目录应有 2 章");
    assert.ok(((await ebookPane.textContent()) ?? "").includes("多模态工作台"), "EPUB 应渲染第 1 章内容");

    const docId = await openViaQuickOpen("legacy-plan.doc");
    assert.equal((await page.locator(`[data-testid="editor-doc-badge-${docId}"]`).textContent())?.trim(), "DOC");
    await page.locator('[data-testid="office-doc-legacy-banner"]').first().waitFor({ state: "visible", timeout: 12_000 });
    assert.ok(
      ((await page.locator('[data-testid="office-word-preview-pane"]').first().textContent()) ?? "").includes("方解石旧版二进制 Word 方案书"),
      "旧版 OLE2 .doc 应解析并展示中文段落",
    );

    // Capture Screenshot #1 (`1440x900` Dark): E-Book Reader Studio (`.epub` TOC + Chapter stage) alongside legacy `.doc` preview & Convert-to-`.docx` banner!
    await page.locator(`[data-testid="editor-doc-tab-${epubId}"]`).first().click();
    await ebookPane.waitFor({ state: "visible", timeout: 8_000 });
    await page.locator('[data-testid="editor-doc-split-toggle"]').first().click();
    await page.locator('[data-testid="editor-doc-split-body"]').first().waitFor({ state: "visible", timeout: 8_000 });
    await page.locator('[data-testid="editor-doc-pane-secondary"] [data-testid="office-doc-legacy-banner"]').first().waitFor({ state: "visible", timeout: 10_000 });
    await page.locator(".toast").waitFor({ state: "hidden", timeout: 4_000 }).catch(() => {});
    await page.mouse.move(16, 16);
    await page.waitForTimeout(250);
    await auditDarkModeZeroGlareWhite(page, "v081-01-Epub-Reader-And-Legacy-Doc-Dark");
    await captureV070Screenshot(page, config.runOutputDir, "v081-01-epub-reader-and-legacy-doc-dark.png");

    // Blocking TB-05 Geometry Audit on E-Book + Legacy `.doc` Split View at 1440x900 & 1200x800
    geometry = await auditViewportGeometry(
      page,
      [
        { width: 1440, height: 900, label: "desktop-1440-v081-epub-doc-dark" },
        { width: 1200, height: 800, label: "laptop-1200-v081-epub-doc-dark" },
      ],
      { throwOnIssues: true },
    );
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator('[data-testid="editor-doc-split-toggle"]').first().click();
    await page.locator('[data-testid="editor-doc-split-body"]').waitFor({ state: "hidden", timeout: 6_000 });

    // 10c. E-Book chapter navigation (`ebook-next-chapter`) & font-size (`ebook-font-inc`) persistence across tab switch!
    if (!(await ebookPane.locator('[data-testid="ebook-next-chapter"]').isVisible().catch(() => false))) {
      const toggle = ebookPane.locator('[data-testid="ebook-fidelity-toggle"]').first();
      if (await toggle.isVisible().catch(() => false)) await toggle.click();
    }
    await ebookPane.locator('[data-testid="ebook-next-chapter"]').first().click();
    await page.waitForFunction(
      () => (globalThis as Record<string, any>).document.querySelector('[data-testid="office-ebook-pane"]')?.getAttribute("data-ebook-chapter") === "1",
      undefined,
      { timeout: 6_000 },
    );
    assert.ok(((await ebookPane.textContent()) ?? "").includes("弹性分块与安全护栏"), "点击下一章后应渲染第 2 章正文");
    await ebookPane.locator('[data-testid="ebook-font-inc"]').first().click();
    await ebookPane.locator('[data-testid="ebook-font-inc"]').first().click();
    await page.waitForFunction(
      () => ((globalThis as Record<string, any>).document.querySelector('[data-testid="office-ebook-pane"]')?.textContent ?? "").includes("17px"),
      undefined,
      { timeout: 6_000 },
    );
    await page.locator(`[data-testid="editor-doc-tab-${hugeId}"]`).first().click();
    await page.locator('[data-testid="ide-code-document-surface"][data-file-path="huge-bundle.js"]').first().waitFor({ state: "visible", timeout: 8_000 });
    await page.locator(`[data-testid="editor-doc-tab-${epubId}"]`).first().click();
    await ebookPane.waitFor({ state: "visible", timeout: 8_000 });
    assert.equal(await ebookPane.getAttribute("data-ebook-chapter"), "1", "切换页签返回 EPUB 应保持第 2 章进度");
    assert.ok(((await ebookPane.textContent()) ?? "").includes("17px"), "切换页签返回 EPUB 应保持 17px 字号");

    // 10d. One-click Legacy `.doc` -> Convert to `.docx` & Edit!
    await page.locator(`[data-testid="editor-doc-tab-${docId}"]`).first().click();
    await page.locator('[data-testid="office-convert-to-docx-btn"]').first().waitFor({ state: "visible", timeout: 8_000 });
    await page.locator('[data-testid="office-convert-to-docx-btn"]').first().click();
    const convertedDocxId = "editor:file:workspace:legacy-plan.docx";
    await page.locator(`[data-testid="editor-doc-tab-${convertedDocxId}"]`).first().waitFor({ state: "visible", timeout: 12_000 });
    await page.locator('[data-testid="office-word-mode-edit"]').first().waitFor({ state: "visible", timeout: 10_000 });
    assert.ok(existsSync(join(ws, "legacy-plan.docx")), "一键转换应在磁盘生成 legacy-plan.docx");
    assert.ok(
      parseOfficeBuffer(readFileSync(join(ws, "legacy-plan.docx")), "legacy-plan.docx").markdown.includes("方解石旧版二进制 Word 方案书"),
      "转换后的 legacy-plan.docx 应完整保留原文内容",
    );

    // 10e. Create & Edit `.rtf` via Editor `+` starter -> `office-save-rtf-btn` -> verify disk persistence!
    const rtfId = await createViaEditorPlus("memo.rtf");
    assert.equal((await page.locator(`[data-testid="editor-doc-badge-${rtfId}"]`).textContent())?.trim(), "RTF");
    await wordPane.waitFor({ state: "visible", timeout: 10_000 });
    await wordPane.locator('[data-testid="office-word-mode-edit"]').first().click();
    if (!(await wordPane.locator('[data-testid="office-word-textarea"]').isVisible().catch(() => false))) {
      await wordPane.locator('[data-testid="office-word-raw-toggle"]').first().click();
    }
    const rtfArea = wordPane.locator('[data-testid="office-word-textarea"]').first();
    await rtfArea.waitFor({ state: "visible", timeout: 6_000 });
    const origRtfMd = await rtfArea.inputValue();
    await rtfArea.fill(`${origRtfMd.trimEnd()}\n\n## 会议纪要更新\n\n已通过 RTF 写回验证。\n`);
    await wordPane.locator('[data-testid="office-save-rtf-btn"]').first().click();
    await page.waitForFunction(
      () => {
        const b = (globalThis as Record<string, any>).document.querySelector('[data-testid="office-save-rtf-btn"]');
        return Boolean(b && b.disabled && /已保存|Saved/.test(b.textContent || ""));
      },
      undefined,
      { timeout: 10_000 },
    );
    const parsedRtf = parseOfficeBuffer(readFileSync(join(ws, "memo.rtf")), "memo.rtf");
    assert.ok(parsedRtf.markdown.includes("会议纪要更新"), `磁盘 memo.rtf 应持久化更新内容: ${parsedRtf.markdown}`);
    notes.push("v081-3mb-oom-guard+legacy-doc+rtf+epub=verified");

    // 11. Wave 3 + Wave 4B (`v0.9.2`): Editor Welcome Studio + Smart Template + Reading Time + HTML Export + Zen Focus + Canvas GraphHealthDrawer + Light Mode Visual Audit!
    // 11a. Close all docs -> Flagship Welcome Studio (Recent Docs + 6 Smart Templates) -> Screenshot #1!
    await page.locator('[data-testid="editor-doc-close-all"]').first().click();
    await page.locator('[data-testid="editor-welcome-surface"]').first().waitFor({ state: "visible", timeout: 10_000 });
    await page.locator('[data-testid="editor-welcome-recent"]').first().waitFor({ state: "visible", timeout: 8_000 });
    for (const tplId of ["md-mermaid", "word", "excel", "ppt", "pdf", "script-py"]) {
      await page.locator(`[data-testid="editor-tpl-${tplId}"]`).first().waitFor({ state: "visible", timeout: 8_000 });
    }
    await page.locator(".toast").waitFor({ state: "hidden", timeout: 4_000 }).catch(() => {});
    await page.mouse.move(16, 16);
    await page.waitForTimeout(300);
    await auditDarkModeZeroGlareWhite(page, "v092-01-Editor-Welcome-Studio-Dark");
    await captureV070Screenshot(page, config.runOutputDir, "v092-01-editor-welcome-studio-dark.png");

    // 11b. Click `md-mermaid` template -> creates `tech-design.md` -> Mermaid SVG + Reading Time + Standalone HTML Export + Zen Focus!
    await page.locator('[data-testid="editor-tpl-md-mermaid"]').first().click();
    const techMdSurface = page.locator('[data-testid="markdown-document-surface"]').first();
    await techMdSurface.waitFor({ state: "visible", timeout: 12_000 });
    await techMdSurface.locator('[data-testid="md-mermaid-block"][data-mermaid-state="ready"] .calcite-md-mermaid-svg-host svg').first().waitFor({ state: "visible", timeout: 15_000 });
    await techMdSurface.locator('[data-testid="md-reading-time"]').first().waitFor({ state: "visible", timeout: 6_000 });
    await techMdSurface.locator('[data-testid="md-export-html-btn"]').first().click();
    await page.waitForTimeout(200);

    // Toggle Zen Focus Mode -> capture Screenshot #2 -> Escape exits cleanly
    await page.locator('[data-testid="editor-zen-toggle-btn"]').first().click();
    await page.waitForFunction(
      () => (globalThis as Record<string, any>).document.querySelector('[data-testid="builtin-tab-editor"]')?.getAttribute("data-zen-focus") === "true",
      undefined,
      { timeout: 6_000 },
    );
    await page.locator('[data-testid="editor-zen-exit-btn"]').first().waitFor({ state: "visible", timeout: 6_000 });
    await page.locator(".toast").waitFor({ state: "hidden", timeout: 4_000 }).catch(() => {});
    await page.mouse.move(16, 16);
    await page.waitForTimeout(250);
    await auditDarkModeZeroGlareWhite(page, "v092-02-Zen-Focus-Markdown-Mermaid-Dark");
    await captureV070Screenshot(page, config.runOutputDir, "v092-02-zen-focus-markdown-mermaid-dark.png");

    await page.keyboard.press("Escape");
    await page.waitForFunction(
      () => (globalThis as Record<string, any>).document.querySelector('[data-testid="builtin-tab-editor"]')?.getAttribute("data-zen-focus") === "false",
      undefined,
      { timeout: 6_000 },
    );

    // 11c. Switch to Canvas -> Live `图谱体检` Health Inspector -> Inject real undeclared blackboard slot + unresolved edge port -> Deep Validate -> Screenshot #3 -> One-Click Safe Auto-Fix!
    await page.locator(`[data-testid="wb-tab-${canvasTabId}"]`).first().click();
    await page.locator('[data-testid="flow-canvas"]').first().waitFor({ state: "visible", timeout: 10_000 });
    const healthBtn = page.locator('[data-testid="canvas-health-btn"]').first();
    await healthBtn.waitFor({ state: "visible", timeout: 10_000 });
    await healthBtn.click();
    const healthDrawer = page.locator('[data-testid="canvas-health-drawer"]').first();
    await healthDrawer.waitFor({ state: "visible", timeout: 10_000 });

    // Inject real saveable defects via daemon RPC: undeclared stateBinding blackboard slot (E13) + unresolved edge port (W_port_unresolved)
    const loadedTopoRes = (await daemon.rpc<{
      topology?: { version?: number; nodes?: Record<string, { uid: string; lifecycle?: string }>; edges?: Record<string, { id: string; enabled?: boolean }> };
      graph?: { version?: number; nodes?: Record<string, { uid: string; lifecycle?: string }>; edges?: Record<string, { id: string; enabled?: boolean }> };
      version?: number;
      nodes?: Record<string, { uid: string; lifecycle?: string }>;
      edges?: Record<string, { id: string; enabled?: boolean }>;
    }>("graph.load", { graphId: seeded.graphId })) ?? {};
    const liveTopo = loadedTopoRes.topology ?? loadedTopoRes.graph ?? loadedTopoRes;
    const liveNodes = liveTopo.nodes ?? {};
    const liveEdges = liveTopo.edges ?? {};
    const liveVersion = liveTopo.version ?? loadedTopoRes.version ?? seeded.version;
    const firstActiveUid =
      Object.values(liveNodes).find((n) => (n.lifecycle ?? "active") === "active")?.uid ??
      Object.keys(liveNodes)[0]!;
    const firstEnabledEdgeId =
      Object.values(liveEdges).find((e) => e.enabled !== false)?.id ??
      Object.keys(liveEdges)[0];
    const defectOps: Array<Record<string, unknown>> = [
      { op: "patch_node_overrides", uid: firstActiveUid, patch: { stateBinding: { readKeys: ["j12_health_slot"] } } },
    ];
    if (firstEnabledEdgeId) {
      defectOps.push({ op: "update_edge", id: firstEnabledEdgeId, patch: { fromPort: "ghost_port" } });
    }
    await daemon.rpc("graph.apply", {
      graphId: seeded.graphId,
      baseVersion: liveVersion,
      idempotencyKey: `j12-health-defects-${Date.now()}`,
      commitMode: "draft",
      message: "j12 inject undeclared blackboard slot & unresolved port for GraphHealthDrawer test",
      ops: defectOps,
    });

    // Click Deep Validate -> syncs live topology + runs daemon `graph.validate` -> surfaces E13 + W_port_unresolved!
    await healthDrawer.locator('[data-testid="canvas-health-deep-validate-btn"]').first().click();
    await healthDrawer.locator('[data-health-code="E13_undeclared_blackboard"]').first().waitFor({ state: "visible", timeout: 12_000 });
    if (firstEnabledEdgeId) {
      await healthDrawer.locator('[data-health-code="W_port_unresolved"]').first().waitFor({ state: "visible", timeout: 12_000 });
    }
    assert.equal(await healthBtn.getAttribute("data-health-status"), "errors", "注入未声明黑板槽位后图谱体检状态应变为 errors");
    assert.equal(await healthDrawer.locator('[data-testid="canvas-health-autofix-btn"]').first().isDisabled(), false, "存在可修复异常时一键安全修复按钮应可用");

    // Capture Screenshot #3 (`1440x900` Dark): Canvas Live Graph Health Inspector showing E13 + W_port_unresolved + One-Click Safe Auto-Fix!
    await page.locator(".toast").waitFor({ state: "hidden", timeout: 4_000 }).catch(() => {});
    await page.mouse.move(16, 16);
    await page.waitForTimeout(250);
    await auditDarkModeZeroGlareWhite(page, "v092-03-Canvas-Graph-Health-Drawer-Dark");
    await captureV070Screenshot(page, config.runOutputDir, "v092-03-canvas-graph-health-drawer-dark.png");

    // Blocking TB-05 Geometry Audit on Canvas + GraphHealthDrawer (open dialog) at 1440x900 & 1200x800
    geometry = await auditViewportGeometry(
      page,
      [
        { width: 1440, height: 900, label: "desktop-1440-v092-canvas-health-dark" },
        { width: 1200, height: 800, label: "laptop-1200-v092-canvas-health-dark" },
      ],
      { throwOnIssues: true, allowOpenOverlayOcclusion: true },
    );
    await page.setViewportSize({ width: 1440, height: 900 });

    // Click One-Click Safe Auto-Fix -> declares blackboard slot + clears unresolved port -> score returns to 100 (`healthy`)!
    await healthDrawer.locator('[data-testid="canvas-health-autofix-btn"]').first().click();
    await page.waitForFunction(
      () => {
        const b = (globalThis as Record<string, any>).document.querySelector('[data-testid="canvas-health-btn"]');
        return Boolean(b && b.getAttribute("data-health-status") === "healthy" && b.getAttribute("data-health-score") === "100");
      },
      undefined,
      { timeout: 12_000 },
    );
    await healthDrawer.locator('[data-testid="canvas-health-empty"]').first().waitFor({ state: "visible", timeout: 8_000 });
    // Re-run daemon Deep Validate to prove backend W_port_unresolved is genuinely cleared too!
    await healthDrawer.locator('[data-testid="canvas-health-deep-validate-btn"]').first().click();
    await page.waitForTimeout(350);
    assert.equal(await healthBtn.getAttribute("data-health-status"), "healthy", "一键修复后二次深度校验应保持 healthy");
    assert.equal(await healthBtn.getAttribute("data-health-score"), "100", "一键修复后二次深度校验健康分应保持 100");
    await healthDrawer.locator('[data-testid="canvas-health-close-btn"]').first().click();
    await auditViewportGeometry(page, [{ width: 1440, height: 900, label: "desktop-1440-v092-canvas-pill-strict" }], { throwOnIssues: true });

    // 11d. Light Mode Visual Audit (`v092-04-light-mode-studio-polish.png`): switch to Light Mode -> [编辑器] Markdown+Mermaid + Push Resource Explorer -> switch back to Dark Mode!
    const canvasBoxLight = await page.locator('[data-testid="flow-canvas"]').first().boundingBox();
    assert.ok(canvasBoxLight, "无法获取 flow-canvas 边界切换浅色模式");
    await page.mouse.click(canvasBoxLight.x + canvasBoxLight.width - 48, canvasBoxLight.y + 48);
    await page.keyboard.press("Control+k");
    await page.locator('[data-testid="canvas-command-palette"]').first().waitFor({ state: "visible", timeout: 6_000 });
    await page.locator('[data-testid="canvas-command-palette-input"]').first().fill("theme");
    await page.locator('[data-testid="cmd-palette-item-command"][data-command-id="toggle_theme"]').first().click();
    await page.waitForFunction(
      () => String((globalThis as Record<string, any>).document.documentElement.dataset.colorScheme ?? "") === "light",
      undefined,
      { timeout: 6_000 },
    );

    await page.locator('[data-testid="wb-tab-editor"]').first().click();
    await techMdSurface.waitFor({ state: "visible", timeout: 10_000 });
    await techMdSurface.locator('[data-testid="md-mermaid-block"][data-mermaid-state="ready"] .calcite-md-mermaid-svg-host svg').first().waitFor({ state: "visible", timeout: 12_000 });
    await page.locator('[data-testid="left-rail-resources"]').first().click();
    await page.locator('[data-testid="left-pane-resources"]').first().waitFor({ state: "visible", timeout: 8_000 });
    await page.locator(".toast").waitFor({ state: "hidden", timeout: 4_000 }).catch(() => {});
    await page.mouse.move(16, 16);
    await page.waitForTimeout(300);
    await captureV070Screenshot(page, config.runOutputDir, "v092-04-light-mode-studio-polish.png");
    await auditViewportGeometry(page, [{ width: 1440, height: 900, label: "desktop-1440-v092-light-polish" }], { throwOnIssues: true });

    // Switch cleanly back to Dark Mode
    await page.locator(`[data-testid="wb-tab-${canvasTabId}"]`).first().click();
    await page.locator('[data-testid="flow-canvas"]').first().waitFor({ state: "visible", timeout: 10_000 });
    await page.mouse.click(canvasBoxLight.x + canvasBoxLight.width - 48, canvasBoxLight.y + 48);
    await page.keyboard.press("Control+k");
    await page.locator('[data-testid="canvas-command-palette"]').first().waitFor({ state: "visible", timeout: 6_000 });
    await page.locator('[data-testid="canvas-command-palette-input"]').first().fill("theme");
    await page.locator('[data-testid="cmd-palette-item-command"][data-command-id="toggle_theme"]').first().click();
    await page.waitForFunction(
      () => String((globalThis as Record<string, any>).document.documentElement.dataset.colorScheme ?? "") === "dark",
      undefined,
      { timeout: 6_000 },
    );
    notes.push("v092-welcome+zen+graph-health-autofix+light-audit=verified");

    await watchdog.assertClean({ label: "j12-v092-final" });
    passed = true;
  },
);
