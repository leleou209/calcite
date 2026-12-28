/**
 * L3 全栈真实浏览器测试床配置与本地浏览器解析器（Stage 0B / D-29 · Cycle 1 T03 强化版）。
 *
 * 设计约束：
 * - 复用 root devDep `playwright-core`，默认自动探测本机 Chrome / Edge，零 300MB 下载阻塞；
 * - 默认 headless；调试时设置 `CALCITE_TESTBED_HEADED=1`；
 * - 自动启用 Playwright Tracing（`screenshots: true, snapshots: true`），失败时通过 `saveTraceOnFailure(label)`
 *   落盘 `.calcite-work/testbed-runs/<runId>/*.trace.zip`，通过时不留冗余磁盘占用；
 * - 失败截图、trace 与汇总报告统一落盘 `.calcite-work/testbed-runs/<runId>/`。
 */
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type LaunchOptions,
  type Page,
} from "playwright-core";

export interface TestbedBrowserCandidate {
  kind: "executable" | "channel";
  label: string;
  executablePath?: string;
  channel?: "chrome" | "msedge";
}

export interface TestbedConfig {
  repoRoot: string;
  uiDistDir: string;
  runsRootDir: string;
  runId: string;
  runOutputDir: string;
  headed: boolean;
  tracingEnabled: boolean;
  defaultTimeoutMs: number;
  navigationTimeoutMs: number;
  slowMoMs: number;
}

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(THIS_DIR, "../..");
export const DEFAULT_UI_DIST_DIR = join(REPO_ROOT, "apps/workbench/dist");
export const DEFAULT_RUNS_ROOT_DIR = join(REPO_ROOT, ".calcite-work/testbed-runs");

export function createRunId(prefix = "run"): string {
  const iso = new Date().toISOString().replace(/[:.]/g, "-");
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${iso}-${rand}`;
}

export function ensureRunOutputDir(runId = createRunId(), runsRootDir = DEFAULT_RUNS_ROOT_DIR): string {
  const dir = join(runsRootDir, runId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function loadTestbedConfig(overrides: Partial<TestbedConfig> = {}): TestbedConfig {
  const runId = overrides.runId ?? process.env.CALCITE_TESTBED_RUN_ID ?? createRunId();
  const runsRootDir = overrides.runsRootDir ?? DEFAULT_RUNS_ROOT_DIR;
  const runOutputDir = overrides.runOutputDir ?? ensureRunOutputDir(runId, runsRootDir);
  return {
    repoRoot: overrides.repoRoot ?? REPO_ROOT,
    uiDistDir: overrides.uiDistDir ?? DEFAULT_UI_DIST_DIR,
    runsRootDir,
    runId,
    runOutputDir,
    headed: overrides.headed ?? process.env.CALCITE_TESTBED_HEADED === "1",
    tracingEnabled: overrides.tracingEnabled ?? process.env.CALCITE_TESTBED_TRACE !== "0",
    defaultTimeoutMs: overrides.defaultTimeoutMs ?? 15_000,
    navigationTimeoutMs: overrides.navigationTimeoutMs ?? 30_000,
    slowMoMs: overrides.slowMoMs ?? Number(process.env.CALCITE_TESTBED_SLOWMO ?? "0"),
  };
}

function findMsPlaywrightChromium(): string | undefined {
  const localAppData = process.env.LOCALAPPDATA;
  const home = process.env.HOME ?? process.env.USERPROFILE;
  const roots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    localAppData ? join(localAppData, "ms-playwright") : undefined,
    home ? join(home, ".cache", "ms-playwright") : undefined,
  ].filter((v): v is string => Boolean(v && v.length > 0));

  for (const root of roots) {
    if (!existsSync(root)) continue;
    let entries: string[];
    try {
      entries = readdirSync(root);
    } catch {
      continue;
    }
    const chromiumDirs = entries
      .filter((name) => /^chromium-\d+$/.test(name))
      .sort()
      .reverse();
    for (const dir of chromiumDirs) {
      const candidates = [
        join(root, dir, "chrome-win", "chrome.exe"),
        join(root, dir, "chrome-win64", "chrome.exe"),
        join(root, dir, "chrome-linux", "chrome"),
        join(root, dir, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
      ];
      for (const exe of candidates) {
        if (existsSync(exe)) return exe;
      }
    }
  }
  return undefined;
}

/** 按优先级探测可用本地浏览器（Chrome > Edge > ms-playwright Chromium > channel 回退）。 */
export function resolveBrowserCandidates(): TestbedBrowserCandidate[] {
  const candidates: TestbedBrowserCandidate[] = [];
  const envExe = process.env.CALCITE_TESTBED_BROWSER;
  if (envExe && existsSync(envExe)) {
    candidates.push({ kind: "executable", label: `env:${envExe}`, executablePath: envExe });
  }

  const fixedExecutables: Array<{ label: string; path: string }> = [
    { label: "chrome-exe", path: "C:/Program Files/Google/Chrome/Application/chrome.exe" },
    { label: "chrome-x86-exe", path: "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe" },
    { label: "edge-x86-exe", path: "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe" },
    { label: "edge-exe", path: "C:/Program Files/Microsoft/Edge/Application/msedge.exe" },
    { label: "chrome-mac", path: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
    { label: "chrome-linux", path: "/usr/bin/google-chrome" },
    { label: "chromium-linux", path: "/usr/bin/chromium" },
  ];
  for (const item of fixedExecutables) {
    if (existsSync(item.path)) {
      candidates.push({ kind: "executable", label: item.label, executablePath: item.path });
    }
  }

  const pwExe = findMsPlaywrightChromium();
  if (pwExe) {
    candidates.push({ kind: "executable", label: "ms-playwright-chromium", executablePath: pwExe });
  }

  candidates.push({ kind: "channel", label: "channel:chrome", channel: "chrome" });
  candidates.push({ kind: "channel", label: "channel:msedge", channel: "msedge" });
  return candidates;
}

export interface TestbedPageSession {
  context: BrowserContext;
  page: Page;
  /** 仅在失败时将当前上下文的 Playwright trace (.zip) 写入 `.calcite-work/testbed-runs/<runId>/`。 */
  saveTraceOnFailure(label: string): Promise<string | undefined>;
}

export interface LaunchedTestbedBrowser {
  browser: Browser;
  browserLabel: string;
  config: TestbedConfig;
  newIsolatedContext(options?: BrowserContextOptions): Promise<BrowserContext>;
  newPage(options?: BrowserContextOptions): Promise<TestbedPageSession>;
  /** 将所有仍在录制的上下文 trace 落盘为 `.zip`（供 t.after 在 `!passed` 时统一保存）。 */
  saveTraceOnFailure(label: string): Promise<string[]>;
  close(): Promise<void>;
}

function sanitizeTraceLabel(label: string): string {
  return label.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "failure";
}

/** 启动真实 Chromium/Chrome/Edge 浏览器，自动启用 Tracing，失败时给出明确候选诊断。 */
export async function launchTestbedBrowser(
  configOverrides: Partial<TestbedConfig> = {},
  launchOverrides: LaunchOptions = {},
): Promise<LaunchedTestbedBrowser> {
  const config = loadTestbedConfig(configOverrides);
  const candidates = resolveBrowserCandidates();
  const errors: string[] = [];

  for (const candidate of candidates) {
    try {
      const baseOpts: LaunchOptions = {
        headless: !config.headed,
        ...(config.slowMoMs > 0 ? { slowMo: config.slowMoMs } : {}),
        args: [
          "--disable-gpu-sandbox",
          "--no-first-run",
          "--no-default-browser-check",
          "--disable-background-networking",
          "--disable-dev-shm-usage",
          ...(launchOverrides.args ?? []),
        ],
        ...launchOverrides,
      };
      if (candidate.kind === "executable" && candidate.executablePath) {
        baseOpts.executablePath = candidate.executablePath;
      } else if (candidate.kind === "channel" && candidate.channel) {
        baseOpts.channel = candidate.channel;
      }
      const browser = await chromium.launch(baseOpts);
      const tracedContexts = new Set<BrowserContext>();

      const saveContextTrace = async (ctx: BrowserContext, label: string): Promise<string | undefined> => {
        if (!tracedContexts.has(ctx)) return undefined;
        tracedContexts.delete(ctx);
        try {
          mkdirSync(config.runOutputDir, { recursive: true });
          const tracePath = join(config.runOutputDir, `${Date.now()}-${sanitizeTraceLabel(label)}.trace.zip`);
          await ctx.tracing.stop({ path: tracePath });
          return tracePath;
        } catch {
          return undefined;
        }
      };

      const newIsolatedContext = async (options: BrowserContextOptions = {}): Promise<BrowserContext> => {
        const ctx = await browser.newContext({
          viewport: { width: 1440, height: 900 },
          locale: "zh-CN",
          ignoreHTTPSErrors: true,
          ...options,
        });
        ctx.setDefaultTimeout(config.defaultTimeoutMs);
        ctx.setDefaultNavigationTimeout(config.navigationTimeoutMs);
        if (config.tracingEnabled) {
          await ctx.tracing.start({ screenshots: true, snapshots: true });
          tracedContexts.add(ctx);
          ctx.once("close", () => {
            tracedContexts.delete(ctx);
          });
        }
        return ctx;
      };

      return {
        browser,
        browserLabel: candidate.label,
        config,
        newIsolatedContext,
        async newPage(options?: BrowserContextOptions): Promise<TestbedPageSession> {
          const context = await newIsolatedContext(options);
          const page = await context.newPage();
          return {
            context,
            page,
            saveTraceOnFailure: (label: string) => saveContextTrace(context, label),
          };
        },
        async saveTraceOnFailure(label: string): Promise<string[]> {
          const saved: string[] = [];
          let idx = 0;
          for (const ctx of [...tracedContexts]) {
            const suffix = tracedContexts.size > 1 ? `${label}-${idx++}` : label;
            const path = await saveContextTrace(ctx, suffix);
            if (path) saved.push(path);
          }
          return saved;
        },
        async close(): Promise<void> {
          for (const ctx of [...tracedContexts]) {
            tracedContexts.delete(ctx);
            await ctx.tracing.stop().catch(() => {});
          }
          await browser.close();
        },
      };
    } catch (err) {
      errors.push(`${candidate.label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  throw new Error(
    `无法启动任何本地浏览器（请安装 Chrome/Edge 或设置 CALCITE_TESTBED_BROWSER）。尝试记录：\n${errors.join("\n")}`,
  );
}
