/**
 * Wave A (AR-2 & AR-3 hygiene) 单元测试：
 * 1. `apps/desktop/src/*.ts` 全部拆分文件 <= 800 行且零 `new Function` / `eval`；
 * 2. `wrapEvalScript` 基于只解析不执行的 `vm.Script` 准确区分表达式与语句块；
 * 3. `calcite://` 深度链接白名单消毒与冷/热启动队列分发；
 * 4. `apps/desktop` 打包配置（semver 0.2.0、锁定 electron-builder 与 esbuild@0.21.5、`asarUnpack` ffmpeg）与实机编译产物校验；
 * 5. `apps/runner/src/v2-cli.ts` 默认 agentDir 指向 `~/.calcite/agent`（零 `~/.pi/agent` 回落）。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { wrapEvalScript } from "../../apps/desktop/src/browser-bridge-scripts.ts";
import { createDesktopLogger } from "../../apps/desktop/src/main-logger.ts";
import {
  createDeepLinkQueue,
  extractDeepLinkFromArgv,
  parseCalciteDeepLink,
  registerCalciteProtocolClient,
} from "../../apps/desktop/src/main-tray-and-links.ts";
import {
  buildDaemonBootErrorUrl,
  raceWithTimeout,
  readWindowState,
  writeWindowState,
} from "../../apps/desktop/src/main-window-helpers.ts";
import {
  resolveNodePtyCandidates,
  TerminalSessionManager,
} from "../../apps/daemon/src/terminal-session-manager.ts";
import { parseV2Args } from "../../apps/runner/src/v2-cli.ts";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const DESKTOP_DIR = join(REPO_ROOT, "apps", "desktop");
const DESKTOP_SRC_DIR = join(DESKTOP_DIR, "src");

test("AR-2: every apps/desktop/src/*.ts file is <= 800 lines and contains zero new Function / eval calls", () => {
  const files = readdirSync(DESKTOP_SRC_DIR)
    .filter((f) => f.endsWith(".ts"))
    .sort();
  assert.ok(files.length >= 10, `expected split desktop modules under apps/desktop/src, got ${files.length}`);

  const oversized: string[] = [];
  const evalHits: string[] = [];
  for (const name of files) {
    const full = join(DESKTOP_SRC_DIR, name);
    const src = readFileSync(full, "utf8");
    const lines = src.replace(/\r\n/g, "\n").split("\n").length;
    if (lines > 800) {
      oversized.push(`${name}: ${lines} > 800`);
    }
    const stripped = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    if (/\bnew\s+Function\s*\(/.test(stripped) || /\beval\s*\(/.test(stripped)) {
      evalHits.push(name);
    }
  }
  assert.deepEqual(oversized, [], `Desktop monolith cap exceeded:\n${oversized.join("\n")}`);
  assert.deepEqual(evalHits, [], `Forbidden new Function / eval in desktop main process: ${evalHits.join(", ")}`);
});

test("AR-2: wrapEvalScript classifies expressions vs statement blocks via vm.Script without executing code", () => {
  const exprWrapped = wrapEvalScript("1 + 2");
  assert.match(exprWrapped, /return \(1 \+ 2\);/);

  const objWrapped = wrapEvalScript('{ title: document.title, count: 3 }');
  assert.match(objWrapped, /return \(\{ title: document\.title, count: 3 \}\);/);

  const stmtWrapped = wrapEvalScript("const a = 2; return a * 21;");
  assert.doesNotMatch(stmtWrapped, /return \(const a = 2/);
  assert.match(stmtWrapped, /const a = 2; return a \* 21;/);

  // Must NEVER execute side effects in main process during syntax classification
  const sideEffectKey = "__calcite_eval_probe_must_not_run__";
  const g = globalThis as Record<string, unknown>;
  delete g[sideEffectKey];
  wrapEvalScript(`(globalThis.${sideEffectKey} = 1)`);
  assert.equal(g[sideEffectKey], undefined, "wrapEvalScript must never execute code in main process");
});

test("AR-2: parseCalciteDeepLink & extractDeepLinkFromArgv enforce strict allowlist and reject injection", () => {
  assert.deepEqual(parseCalciteDeepLink("calcite://graph/demo-graph_1"), {
    kind: "graph",
    id: "demo-graph_1",
  });
  assert.deepEqual(parseCalciteDeepLink("CALCITE://graph/g1?branch=feat-1&ignored=bad"), {
    kind: "graph",
    id: "g1",
    branchId: "feat-1",
  });
  assert.deepEqual(parseCalciteDeepLink("calcite://run/run-2026_abc"), {
    kind: "run",
    id: "run-2026_abc",
  });
  assert.deepEqual(parseCalciteDeepLink("calcite://mission/ord-42?branchId=main"), {
    kind: "mission",
    id: "ord-42",
    branchId: "main",
  });
  assert.deepEqual(parseCalciteDeepLink("calcite:///graph/slash-form"), {
    kind: "graph",
    id: "slash-form",
  });

  for (const malicious of [
    "",
    "https://example.com/graph/g1",
    "javascript:alert(1)",
    "file:///C:/Windows/System32/cmd.exe",
    "calcite://exec/calc",
    "calcite://settings/models",
    "calcite://graph/",
    "calcite://graph/..",
    "calcite://graph/../secret",
    "calcite://graph/a/b",
    "calcite://graph/g1?branch=../../evil",
    "calcite://user:pass@graph/g1",
    "calcite://graph:8080/g1",
    "calcite://graph/has space",
    "calcite://graph/ctrl\nchar",
    "calcite://run/bad<script>",
  ]) {
    assert.equal(parseCalciteDeepLink(malicious), null, `Expected rejection for: ${JSON.stringify(malicious)}`);
  }

  assert.deepEqual(
    extractDeepLinkFromArgv(["electron.exe", ".", "--flag", "calcite://exec/no", "calcite://run/r-77"]),
    { kind: "run", id: "r-77" },
  );
  assert.equal(extractDeepLinkFromArgv(["electron.exe", "--workspace", "C:\\tmp"]), null);
});

test("AR-2: createDeepLinkQueue buffers cold-start links and delivers cleanly once renderer is ready", () => {
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const fakeWindow = {
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      send: (channel: string, payload: unknown) => {
        sent.push({ channel, payload });
      },
    },
  };

  const queue = createDeepLinkQueue(() => fakeWindow as never);
  assert.deepEqual(queue.enqueueRawUrl("calcite://graph/boot-g1?branch=main"), {
    kind: "graph",
    id: "boot-g1",
    branchId: "main",
  });
  assert.equal(sent.length, 0, "Cold-start deep-link must buffer until renderer finishes load");

  queue.markRendererReady(fakeWindow as never);
  assert.deepEqual(sent, [
    { channel: "calcite:deepLink", payload: { kind: "graph", id: "boot-g1", branchId: "main" } },
  ]);
  assert.equal(queue.consumePending(), null);

  // Hot delivery after renderer is ready
  queue.enqueueRawUrl("calcite://mission/ord-9");
  assert.deepEqual(sent[1], {
    channel: "calcite:deepLink",
    payload: { kind: "mission", id: "ord-9" },
  });
});

test("AR-2: desktop package.json, electron-builder.yml & dist/ffmpeg binary packaging contract", () => {
  const pkg = JSON.parse(readFileSync(join(DESKTOP_DIR, "package.json"), "utf8")) as {
    version: string;
    scripts: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  assert.notEqual(pkg.version, "0.0.0", "apps/desktop/package.json must carry real semver");
  assert.equal(pkg.devDependencies.esbuild, "0.21.5");
  assert.ok(pkg.devDependencies["electron-builder"], "electron-builder must be pinned in devDependencies");
  assert.doesNotMatch(pkg.scripts.pack ?? "", /\bnpx\s+electron-builder\b/);
  assert.doesNotMatch(pkg.scripts["dist:win"] ?? "", /\bnpx\s+electron-builder\b/);

  const yml = readFileSync(join(DESKTOP_DIR, "electron-builder.yml"), "utf8");
  assert.match(yml, /dist\/ffmpeg\.exe/);
  assert.match(yml, /\*\*\/ffmpeg\.exe/);
  assert.match(yml, /\*\*\/ffmpeg/);
  assert.match(yml, /!dist\/pty-runtime/);
  assert.match(yml, /from:\s*dist\/pty-runtime[\s\S]*to:\s*node_modules/);
  assert.match(yml, /from:\s*dist\/typescript-runtime/);
  assert.match(yml, /to:\s*typescript/);
  assert.match(yml, /!dist\/typescript-runtime/);
  assert.match(yml, /electronLanguages:[\s\S]*en-US[\s\S]*zh-CN/);

  const readme = readFileSync(join(DESKTOP_DIR, "README.md"), "utf8");
  assert.doesNotMatch(readme, /pnpm --filter @calcite\/desktop/);
  assert.match(readme, /pnpm --dir apps\/desktop build/);

  const buildRes = spawnSync(process.execPath, [join(DESKTOP_DIR, "scripts", "build.mjs")], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.equal(buildRes.status, 0, `desktop build failed:\n${buildRes.stderr || buildRes.stdout}`);

  // 冷启动双包拆分：薄壳 main.mjs (<512KB) + 惰性 daemon-bundle.mjs（含 app.asar.unpacked 改写）
  const mainBundlePath = join(DESKTOP_DIR, "dist", "main.mjs");
  const daemonBundlePath = join(DESKTOP_DIR, "dist", "daemon-bundle.mjs");
  assert.equal(existsSync(mainBundlePath), true);
  assert.equal(existsSync(daemonBundlePath), true);
  assert.ok(statSync(mainBundlePath).size < 512 * 1024, `expected thin main.mjs < 512KB, got ${statSync(mainBundlePath).size}`);
  assert.match(readFileSync(daemonBundlePath, "utf8"), /app\.asar\.unpacked/);

  // 随包 @lydell/node-pty + 平台包（暂存 dist/pty-runtime/@lydell，零 *.pdb；模拟 extraResources 映射到孤立 resources/node_modules 后可零外部依赖加载）
  const bundledPtyRoot = join(DESKTOP_DIR, "dist", "pty-runtime", "@lydell");
  const bundledPtyDir = join(bundledPtyRoot, "node-pty");
  const bundledPlatDir = join(bundledPtyRoot, `node-pty-${process.platform}-${process.arch}`);
  assert.equal(existsSync(join(bundledPtyDir, "index.js")), true);
  assert.equal(existsSync(join(bundledPlatDir, "package.json")), true);
  const ptyFiles = readdirSync(bundledPtyRoot, { recursive: true }) as string[];
  assert.deepEqual(
    ptyFiles.filter((f) => /\.pdb$/i.test(f)),
    [],
    "Bundled @lydell/node-pty must exclude *.pdb debug symbols",
  );
  const isolatedResDir = mkdtempSync(join(tmpdir(), "calcite-pty-extrares-"));
  const ptyReq = createRequire(import.meta.url);
  try {
    cpSync(join(DESKTOP_DIR, "dist", "pty-runtime"), join(isolatedResDir, "node_modules"), { recursive: true });
    const isolatedReq = createRequire(join(isolatedResDir, "probe.mjs"));
    const ptyMod = isolatedReq(join(isolatedResDir, "node_modules", "@lydell", "node-pty")) as { spawn?: unknown };
    assert.equal(typeof ptyMod.spawn, "function");
  } finally {
    rmSync(isolatedResDir, { recursive: true, force: true });
  }

  // 随包精简 TypeScript（仅保留 package.json + lib/typescript.js + lib/lib*.d.ts）
  const tsRuntimeDir = join(DESKTOP_DIR, "dist", "typescript-runtime");
  const tsLibDir = join(tsRuntimeDir, "lib");
  assert.equal(existsSync(join(tsRuntimeDir, "package.json")), true);
  assert.equal(existsSync(join(tsLibDir, "typescript.js")), true);
  assert.equal(existsSync(join(tsLibDir, "lib.es5.d.ts")), true);
  const tsLibEntries = readdirSync(tsLibDir, { withFileTypes: true });
  assert.equal(tsLibEntries.some((e) => e.isDirectory()), false, "Minimal TS runtime must exclude locale dirs");
  for (const forbidden of ["tsc.js", "_tsc.js", "tsserver.js", "_tsserver.js", "typingsInstaller.js", "typescript.d.ts"]) {
    assert.equal(existsSync(join(tsLibDir, forbidden)), false, `Minimal TS runtime must exclude ${forbidden}`);
  }
  const tsMod = ptyReq(join(tsLibDir, "typescript.js")) as { createLanguageService?: unknown };
  assert.equal(typeof tsMod.createLanguageService, "function");

  const exeName = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  const bundledFfmpeg = join(DESKTOP_DIR, "dist", exeName);
  assert.equal(existsSync(bundledFfmpeg), true, `Missing bundled ffmpeg binary at ${bundledFfmpeg}`);

  const probe = spawnSync(bundledFfmpeg, ["-version"], {
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
  });
  assert.equal(probe.status, 0, `Bundled ffmpeg -version failed: ${probe.stderr}`);
  assert.match(probe.stdout ?? "", /ffmpeg version/i);
});

test("Desktop polish: rotating main-logger writes <agentDir>/logs/desktop.log, rotates to .1, and captures process errors", () => {
  const dir = mkdtempSync(join(tmpdir(), "calcite-logger-test-"));
  try {
    const logger = createDesktopLogger({ agentDir: dir, maxBytes: 1024 });
    assert.equal(logger.logFile, join(dir, "logs", "desktop.log"));

    for (let i = 0; i < 30; i += 1) {
      logger.info(`boot-line-${i}`, "x".repeat(80));
    }
    assert.equal(existsSync(logger.logFile), true);
    assert.equal(existsSync(logger.backupFile), true);
    assert.ok(statSync(logger.logFile).size <= 1024 + 256);

    const fakeProc = new EventEmitter();
    const dispose = logger.installGlobalHooks({
      interceptConsole: false,
      processObj: fakeProc as unknown as Pick<NodeJS.Process, "on" | "off">,
    });
    try {
      fakeProc.emit("uncaughtException", new Error("boom-uncaught"));
      fakeProc.emit("unhandledRejection", "boom-rejection");
    } finally {
      dispose();
    }
    const content = readFileSync(logger.logFile, "utf8");
    assert.match(content, /\[uncaughtException\][\s\S]*boom-uncaught/);
    assert.match(content, /\[unhandledRejection\][\s\S]*boom-rejection/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Desktop polish: window-state validates display workArea, skips minimized, uses getNormalBounds, writes atomically", () => {
  const dir = mkdtempSync(join(tmpdir(), "calcite-winstate-test-"));
  try {
    const stateFile = join(dir, "window-state.json");
    const fakeScreen = {
      getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }],
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
    };

    // 1. 离屏坐标（断开外接屏 / Windows -32000 最小化哨兵）自动居中到主屏 workArea
    writeFileSync(stateFile, JSON.stringify({ x: 3200, y: 120, width: 1200, height: 800, maximized: false }), "utf8");
    const recentered = readWindowState(stateFile, fakeScreen);
    assert.equal(recentered.x, 360);
    assert.equal(recentered.y, 120);
    assert.equal(recentered.width, 1200);
    assert.equal(recentered.height, 800);

    // 2. 有效屏幕内坐标原样保留
    writeFileSync(stateFile, JSON.stringify({ x: 100, y: 80, width: 1280, height: 760, maximized: false }), "utf8");
    const preserved = readWindowState(stateFile, fakeScreen);
    assert.deepEqual(preserved, { x: 100, y: 80, width: 1280, height: 760, maximized: false });

    // 3. writeWindowState 最大化态使用 getNormalBounds() 并原子写入
    const maxWin = {
      isDestroyed: () => false,
      isMinimized: () => false,
      isMaximized: () => true,
      getBounds: () => ({ x: 0, y: 0, width: 1920, height: 1040 }),
      getNormalBounds: () => ({ x: 140, y: 90, width: 1300, height: 820 }),
    };
    writeWindowState(stateFile, maxWin as never);
    const savedMax = JSON.parse(readFileSync(stateFile, "utf8")) as Record<string, unknown>;
    assert.deepEqual(savedMax, { x: 140, y: 90, width: 1300, height: 820, maximized: true });
    assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".tmp")), []);

    // 4. writeWindowState 最小化态跳过写入（保留之前的正常状态）
    const minWin = {
      isDestroyed: () => false,
      isMinimized: () => true,
      isMaximized: () => false,
      getBounds: () => ({ x: -32000, y: -32000, width: 160, height: 28 }),
    };
    writeWindowState(stateFile, minWin as never);
    const afterMin = JSON.parse(readFileSync(stateFile, "utf8")) as Record<string, unknown>;
    assert.deepEqual(afterMin, savedMax);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Desktop polish: boot error recovery page escapes HTML, raceWithTimeout enforces timeout, portable skips protocol registration", async () => {
  const errUrl = buildDaemonBootErrorUrl({
    errorMessage: "EADDRINUSE <script>alert(1)</script>",
    logPath: "C:\\temp\\agent\\logs\\desktop.log",
  });
  assert.ok(errUrl.startsWith("data:text/html;charset=utf-8,"));
  const decoded = decodeURIComponent(errUrl.slice("data:text/html;charset=utf-8,".length));
  assert.doesNotMatch(decoded, /<script>/);
  assert.match(decoded, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(decoded, /desktop\.log/);
  assert.match(decoded, /window\.close\(\)/);

  await assert.rejects(
    () => raceWithTimeout(new Promise(() => undefined), 30, "boot timed out"),
    /boot timed out/,
  );
  assert.equal(await raceWithTimeout(Promise.resolve(42), 500, "should not timeout"), 42);

  let registeredCalls = 0;
  const fakeApp = {
    setAsDefaultProtocolClient: () => {
      registeredCalls += 1;
      return true;
    },
  };
  assert.equal(registerCalciteProtocolClient(fakeApp, false, { PORTABLE_EXECUTABLE_DIR: "D:\\Portable" }), false);
  assert.equal(registerCalciteProtocolClient(fakeApp, true, {}), false);
  assert.equal(registeredCalls, 0);
  assert.equal(registerCalciteProtocolClient(fakeApp, false, {}), true);
  assert.equal(registeredCalls, 1);
});

test("TerminalSessionManager: resolveNodePtyCandidates prioritizes app.asar.unpacked & exec() caps stdout/stderr", async () => {
  const packagedModuleUrl = pathToFileURL(resolve(REPO_ROOT, "resources", "app.asar", "dist", "daemon-bundle.mjs")).href;
  const candidates = resolveNodePtyCandidates({
    resourcesPath: resolve(REPO_ROOT, "resources"),
    moduleUrl: packagedModuleUrl,
    cwd: REPO_ROOT,
  });
  assert.ok(candidates.length >= 5);
  assert.match(candidates[0]!, /resources[\\/]node_modules[\\/]@lydell[\\/]node-pty$/i);
  assert.match(candidates[1]!, /app\.asar\.unpacked[\\/]dist[\\/]node_modules[\\/]@lydell[\\/]node-pty$/i);
  assert.ok(
    candidates.indexOf(candidates[0]!) < candidates.indexOf("@lydell/node-pty"),
    "Packaged resources/node_modules/@lydell/node-pty must be probed before generic @lydell/node-pty",
  );

  const siblingUrl = pathToFileURL(join(DESKTOP_DIR, "dist", "daemon-bundle.mjs")).href;
  const devCandidates = resolveNodePtyCandidates({ resourcesPath: "", moduleUrl: siblingUrl, cwd: REPO_ROOT });
  assert.equal(devCandidates[0], resolve(DESKTOP_DIR, "dist", "node_modules", "@lydell", "node-pty"));

  const ws = mkdtempSync(join(tmpdir(), "calcite-term-cap-"));
  const mgr = new TerminalSessionManager({
    getDefaultWorkspaceDir: () => ws,
    maxExecOutputBytes: 4096,
  });
  try {
    const sess = mgr.create({ shell: process.platform === "win32" ? "powershell" : "bash", interactive: false });
    const cmd =
      process.platform === "win32"
        ? "Write-Output ('A' * 12000)"
        : "node -e \"process.stdout.write('A'.repeat(12000))\"";
    const res = await mgr.exec({ sessionId: sess.id, command: cmd, timeoutMs: 20_000 });
    assert.equal(res.ok, true);
    assert.match(res.stdout, /\[output truncated: exceeded 4096 bytes\]/);
    assert.ok(Buffer.byteLength(res.stdout, "utf8") < 5000, `stdout should stay bounded near 4 KiB, got ${res.stdout.length}`);
  } finally {
    mgr.disposeAll();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("AR-3 hygiene: apps/runner/src/v2-cli.ts defaults agentDir to ~/.calcite/agent (zero ~/.pi/agent)", () => {
  const src = readFileSync(join(REPO_ROOT, "apps", "runner", "src", "v2-cli.ts"), "utf8");
  assert.doesNotMatch(src, /["']\.pi["']|PI_AGENT_DIR/, "v2-cli.ts must not reference ~/.pi or PI_AGENT_DIR");

  const prevCalcite = process.env.CALCITE_AGENT_DIR;
  try {
    delete process.env.CALCITE_AGENT_DIR;
    const parsedDefault = parseV2Args(["--v2", "--graph", "demo"]);
    assert.equal(parsedDefault.agentDir, resolve(join(homedir(), ".calcite", "agent")));

    process.env.CALCITE_AGENT_DIR = join(homedir(), "custom-calcite-agent-test");
    const parsedEnv = parseV2Args(["--v2", "--graph", "demo"]);
    assert.equal(parsedEnv.agentDir, resolve(process.env.CALCITE_AGENT_DIR));
  } finally {
    if (prevCalcite === undefined) delete process.env.CALCITE_AGENT_DIR;
    else process.env.CALCITE_AGENT_DIR = prevCalcite;
  }
});
