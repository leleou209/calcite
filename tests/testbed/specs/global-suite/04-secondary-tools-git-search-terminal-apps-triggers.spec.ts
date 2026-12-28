/**
 * Global Testbed · Suite 04 — Secondary Tools End-to-End Audit:
 * Git Source Control (4 Tabs), Global Workspace Search & Replace, Integrated Terminal,
 * Calcite App Center & App Studio (.calcite-pkg), Triggers Hub (Webhook + Graphless Assistant),
 * Collab Table, and Settings (Appearance & Shortcuts).
 *
 * ZERO external LLM API calls (FaultStubServer configured for assistant triggers), ZERO `git push`.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { Page } from "playwright-core";
import { seedScriptOnlyGraph } from "../../fixtures/seed-projects.ts";
import { startIsolatedDaemon } from "../../harness/daemon-sandbox.ts";
import { startFaultStubServer } from "../../harness/fault-stub-server.ts";
import { attachPageWatchdog, type PageWatchdog } from "../../harness/page-watchdog.ts";
import { DEFAULT_UI_DIST_DIR, launchTestbedBrowser, loadTestbedConfig } from "../../playwright.config.ts";
import { writeReleaseGateSummary } from "../../reporters/release-gate-summary.ts";

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

async function dismissQuickStartIfVisible(page: Page): Promise<void> {
  const guide = page.locator('[data-testid="quick-start-guide"]');
  if (await guide.waitFor({ state: "visible", timeout: 2_000 }).then(() => true).catch(() => false)) {
    await page.locator('[data-testid="quick-start-close"]').first().click();
    await guide.waitFor({ state: "hidden", timeout: 5_000 });
  }
}

async function selectCalciteOption(page: Page, triggerTestId: string, optionValue: string): Promise<void> {
  const trigger = page.locator(`[data-testid="${triggerTestId}"]`).first();
  await trigger.waitFor({ state: "visible", timeout: 8_000 });
  await trigger.click();
  const option = page.locator(`.calcite-select-item[data-option-value="${optionValue}"]`).first();
  await option.waitFor({ state: "visible", timeout: 8_000 });
  await option.click();
}

async function openFileViaQuickOpen(page: Page, query: string, expectedMatch?: string): Promise<void> {
  await page.keyboard.press("Control+p");
  const input = page.locator('[data-testid="ide-quick-open-input"]').first();
  await input.waitFor({ state: "visible", timeout: 8_000 });
  await input.fill(query);
  const item = page.locator('[data-testid="ide-quick-open-item"]', { hasText: expectedMatch ?? query }).first();
  await item.waitFor({ state: "visible", timeout: 8_000 });
  await item.click();
}

async function waitForCondition(
  fn: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail(`[${label}] 条件未在 ${timeoutMs}ms 内满足`);
}

async function waitForDiskContent(
  filePath: string,
  matcher: (content: string) => boolean,
  label: string,
  timeoutMs = 10_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      last = readFileSync(filePath, "utf8");
      if (matcher(last)) return last;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  assert.fail(`[${label}] 磁盘文件未在 ${timeoutMs}ms 内满足预期 (${filePath})。\n实际内容:\n${last.slice(0, 600)}`);
}

test(
  "Global Testbed 04: Git SCM (4 Tabs), Global Search/Replace, Terminal, App Studio (.calcite-pkg), Triggers Hub, Collab Table, Settings & Round 4 Regressions",
  { timeout: 360_000 },
  async (t) => {
    assert.ok(
      existsSync(join(DEFAULT_UI_DIST_DIR, "index.html")),
      `缺少已构建工作台产物：${join(DEFAULT_UI_DIST_DIR, "index.html")}`,
    );

    const startedAtIso = new Date().toISOString();
    const config = loadTestbedConfig({ runId: undefined });
    const stub = await startFaultStubServer();
    stub.setDefaultScenario({
      kind: "openai_chat_stream",
      chunks: ["[tb-s04-stub] OK"],
      model: "stub-gpt-4o",
    });

    const daemon = await startIsolatedDaemon({ uiDistDir: DEFAULT_UI_DIST_DIR });
    let browserHandle: Awaited<ReturnType<typeof launchTestbedBrowser>> | undefined;
    let watchdog: PageWatchdog | undefined;
    let passed = false;
    const notes: string[] = [];

    t.after(async () => {
      let traces: string[] = [];
      try {
        if (!passed && browserHandle) traces = await browserHandle.saveTraceOnFailure("global-04-secondary-tools");
        if (watchdog) {
          writeReleaseGateSummary({
            runId: config.runId,
            runOutputDir: config.runOutputDir,
            suite: "global-suite/04-secondary-tools-git-search-terminal-apps-triggers",
            browserLabel: browserHandle?.browserLabel ?? "not-launched",
            startedAtIso,
            finishedAtIso: new Date().toISOString(),
            passed,
            watchdog: watchdog.getSummary(),
            traces,
            notes,
          });
        }
      } finally {
        watchdog?.dispose();
        await browserHandle?.close().catch(() => {});
        try {
          await daemon.stop();
        } finally {
          await stub.close().catch(() => {});
        }
      }
    });

    const ws = daemon.workspaceDir;
    const apiHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${daemon.token}`,
    };

    // 0. Seed a real Git workspace with multiple files + deterministic stub model + script graph
    mkdirSync(join(ws, "src"), { recursive: true });
    writeFileSync(join(ws, ".gitignore"), ".calcite/\n", "utf8");
    writeFileSync(join(ws, "README.md"), "# Suite 04 Workspace\n\nInitial committed line.\n", "utf8");
    writeFileSync(
      join(ws, "src", "alpha.ts"),
      'export const ALPHA_KEY = "TB_UNIQUE_TOKEN_OLD";\nexport const alphaId = 1;\n',
      "utf8",
    );
    writeFileSync(
      join(ws, "src", "beta.ts"),
      'export const BETA_KEY = "TB_UNIQUE_TOKEN_OLD";\nexport const betaId = 2;\n',
      "utf8",
    );
    // Seed 8 files for Bug #7 high-density Editor strip overflow & reveal verification at 1280x720
    for (let i = 1; i <= 8; i++) {
      const idx = String(i).padStart(2, "0");
      writeFileSync(
        join(ws, "src", `strip-${idx}.ts`),
        `export const STRIP_FILE_${idx} = ${i};\n`,
        "utf8",
      );
    }

    runGit(ws, ["init", "-b", "main"]);
    runGit(ws, ["config", "user.name", "Calcite Testbed"]);
    runGit(ws, ["config", "user.email", "testbed@calcite.local"]);
    runGit(ws, ["add", "-A"]);
    runGit(ws, ["commit", "-m", "chore: initial suite04 seed"]);

    await daemon.rpc("model.upsert_custom_provider", {
      providerId: "tb-s04-stub",
      name: "Suite 04 Stub",
      api: "openai-completions",
      baseUrl: `${stub.baseUrl}/v1`,
      apiKey: "tb-s04-key",
      models: [{ id: "stub-gpt-4o", name: "Stub GPT-4o", contextWindow: 128_000, maxTokens: 4096 }],
    });
    await daemon.rpc("model.set_defaults", {
      defaultProviderId: "tb-s04-stub",
      defaultModelId: "stub-gpt-4o",
      copilotProviderId: "tb-s04-stub",
      copilotModelId: "stub-gpt-4o",
    });

    const seededGraph = await seedScriptOnlyGraph(daemon, {
      graphId: "tb-g04-webhook-graph",
      name: "Suite 04 Webhook Target",
      scriptCommand: `node -e "console.log('webhook-run-ok'); process.exit(0)"`,
      outputPath: "s04-webhook-out.md",
    });

    browserHandle = await launchTestbedBrowser(config);
    notes.push(`browser=${browserHandle.browserLabel}`);
    const { page } = await browserHandle.newPage({ viewport: { width: 1440, height: 900 } });
    watchdog = attachPageWatchdog(page, {
      screenshotDir: config.runOutputDir,
      ignoreConsolePatterns: [
        // Playwright's own addInitScript is intentionally blocked inside VisualMarkupDocumentSurface's strict <iframe sandbox="" srcDoc>.
        /Blocked script execution in 'about:srcdoc' because the document's frame is sandboxed/i,
      ],
    });

    const appUiResponses: Array<{ url: string; status: number }> = [];
    const lspResponses: Array<{ url: string; status: number }> = [];
    page.on("response", (res) => {
      const u = res.url();
      if (u.includes("/api/apps/") && u.includes("/ui/")) {
        appUiResponses.push({ url: u, status: res.status() });
      }
      if (u.includes("/api/lsp/")) {
        lspResponses.push({ url: u, status: res.status() });
      }
    });

    await page.goto(daemon.uiUrl, { waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
    await dismissQuickStartIfVisible(page);
    await page.waitForLoadState("networkidle").catch(() => {});

    // ═══════════════════════════════════════════════════════════════════════
    // 1. GIT SOURCE CONTROL (ALL 4 TABS: CHANGES / BRANCHES / LOG / STASH)
    // ═══════════════════════════════════════════════════════════════════════
    const readmePath = join(ws, "README.md");
    writeFileSync(readmePath, "# Suite 04 Workspace\n\nInitial committed line.\nAdded line for SCM commit.\n", "utf8");

    await page.locator('[data-testid="left-rail-scm"]').first().click();
    const gitPane = page.locator('[data-testid="ide-git-pane"]').first();
    await gitPane.waitFor({ state: "visible", timeout: 10_000 });
    await page.locator('[data-testid="ide-git-refresh"]').first().click();

    // 1a. Changes Tab: Open Diff -> Stage -> Unstage -> Stage -> Commit (verified by real `git log`)
    await page.locator('[data-testid="ide-git-tab-changes"]').first().waitFor({ state: "visible", timeout: 8_000 });
    const unstagedRow = gitPane.locator('[data-testid="ide-git-file-unstaged"]', { hasText: "README.md" }).first();
    await unstagedRow.waitFor({ state: "visible", timeout: 10_000 });

    // Open Diff view for README.md
    await unstagedRow.locator(".ide-git-file-btn").first().click();
    await page.locator('[data-testid="ide-diff-view"]').first().waitFor({ state: "visible", timeout: 10_000 });

    // Stage -> Unstage -> Stage
    await unstagedRow.locator('[data-testid="ide-git-stage-btn"]').first().click();
    const stagedRow = gitPane.locator('[data-testid="ide-git-file-staged"]', { hasText: "README.md" }).first();
    await stagedRow.waitFor({ state: "visible", timeout: 8_000 });

    await stagedRow.locator('[data-testid="ide-git-unstage-btn"]').first().click();
    await unstagedRow.waitFor({ state: "visible", timeout: 8_000 });

    await unstagedRow.locator('[data-testid="ide-git-stage-btn"]').first().click();
    await stagedRow.waitFor({ state: "visible", timeout: 8_000 });

    // Commit locally
    await gitPane.locator('[data-testid="ide-git-commit-input"]').first().fill("feat: suite04 scm commit");
    await gitPane.locator('[data-testid="ide-git-commit-btn"]').first().click();
    await gitPane.locator('[data-testid="ide-git-clean"]').first().waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(runGit(ws, ["log", "-1", "--pretty=%s"]), "feat: suite04 scm commit");

    // 1b. Branches Tab: Create & Checkout `feat/tb-branch` (verified by `git rev-parse --abbrev-ref HEAD`)
    await gitPane.locator('[data-testid="ide-git-tab-branches"]').first().click();
    const branchesPanel = gitPane.locator('[data-testid="ide-git-branches-panel"]').first();
    await branchesPanel.waitFor({ state: "visible", timeout: 8_000 });
    await branchesPanel.locator('[data-testid="ide-git-new-branch-input"]').first().fill("feat/tb-branch");
    await branchesPanel.locator('[data-testid="ide-git-create-branch-btn"]').first().click();
    await branchesPanel
      .locator('[data-testid="ide-git-branch-item-feat/tb-branch"]')
      .first()
      .waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(runGit(ws, ["rev-parse", "--abbrev-ref", "HEAD"]), "feat/tb-branch");

    // 1c. History/Log Tab (`ide-git-tab-log`): Verify `ide-git-log-item` renders real commits
    await gitPane.locator('[data-testid="ide-git-tab-log"]').first().click();
    const logPanel = gitPane.locator('[data-testid="ide-git-log-panel"]').first();
    await logPanel.waitFor({ state: "visible", timeout: 8_000 });
    await logPanel.locator('[data-testid="ide-git-log-item"]').first().waitFor({ state: "visible", timeout: 8_000 });
    const logText = (await logPanel.textContent()) ?? "";
    assert.ok(logText.includes("feat: suite04 scm commit"), `Git 日志面板应展示最新提交，实际: ${logText.slice(0, 200)}`);
    assert.ok(logText.includes("chore: initial suite04 seed"), "Git 日志面板应展示初始提交");

    // 1d. Stash Tab (`ide-git-tab-stash`): modify file -> push stash -> verify clean -> pop -> verify restored
    const stashMarker = "STASH_ROUNDTRIP_MARKER_04";
    writeFileSync(readmePath, `${readFileSync(readmePath, "utf8")}${stashMarker}\n`, "utf8");
    await gitPane.locator('[data-testid="ide-git-tab-stash"]').first().click();
    const stashPanel = gitPane.locator('[data-testid="ide-git-stash-panel"]').first();
    await stashPanel.waitFor({ state: "visible", timeout: 8_000 });
    await stashPanel.locator('[data-testid="ide-git-stash-input"]').first().fill("suite04-stash");
    await stashPanel.locator('[data-testid="ide-git-stash-push-btn"]').first().click();

    const stashItem = stashPanel.locator('[data-testid="ide-git-stash-item"]').first();
    await stashItem.waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(runGit(ws, ["status", "--porcelain"]), "", "Push Stash 后工作区必须干净");
    assert.equal(readFileSync(readmePath, "utf8").includes(stashMarker), false, "Push Stash 后修改内容应暂时移出工作区");

    await stashItem.locator("button", { hasText: "Pop" }).first().click();
    await waitForDiskContent(readmePath, (s) => s.includes(stashMarker), "git-stash-pop-restore");
    notes.push("git-4-tabs=OK");

    // ═══════════════════════════════════════════════════════════════════════
    // 2. GLOBAL WORKSPACE SEARCH & REPLACE (DRY-RUN PREVIEW + CONFIRM)
    // ═══════════════════════════════════════════════════════════════════════
    await page.locator('[data-testid="left-rail-search"]').first().click();
    const searchPane = page.locator('[data-testid="ide-search-pane"]').first();
    await searchPane.waitFor({ state: "visible", timeout: 10_000 });

    await searchPane.locator('[data-testid="ide-search-query"]').first().fill("TB_UNIQUE_TOKEN_OLD");
    await searchPane.locator('[data-testid="ide-search-summary"]').first().waitFor({ state: "visible", timeout: 10_000 });
    const matchCount = await searchPane.locator('[data-testid="ide-search-match-item"]').count();
    assert.ok(matchCount >= 2, `全工作区搜索应匹配 >= 2 处，实得 ${matchCount}`);

    await searchPane.locator('[data-testid="ide-search-toggle-replace"]').first().click();
    await searchPane.locator('[data-testid="ide-replace-input"]').first().fill("TB_UNIQUE_TOKEN_NEW");
    await searchPane.locator('[data-testid="ide-replace-all-btn"]').first().click();

    // Verify Dry-Run Preview confirmation bar appears BEFORE disk changes
    const confirmBar = searchPane.locator('[data-testid="ide-replace-confirm-bar"]').first();
    await confirmBar.waitFor({ state: "visible", timeout: 8_000 });
    assert.ok(
      readFileSync(join(ws, "src", "alpha.ts"), "utf8").includes("TB_UNIQUE_TOKEN_OLD"),
      "Dry-Run 预览阶段不得提前改动磁盘文件",
    );

    await confirmBar.locator('[data-testid="ide-replace-confirm-yes"]').first().click();
    await waitForDiskContent(
      join(ws, "src", "alpha.ts"),
      (s) => s.includes("TB_UNIQUE_TOKEN_NEW") && !s.includes("TB_UNIQUE_TOKEN_OLD"),
      "search-replace-alpha",
    );
    await waitForDiskContent(
      join(ws, "src", "beta.ts"),
      (s) => s.includes("TB_UNIQUE_TOKEN_NEW") && !s.includes("TB_UNIQUE_TOKEN_OLD"),
      "search-replace-beta",
    );
    notes.push("global-search-replace=OK");

    // ═══════════════════════════════════════════════════════════════════════
    // 3. INTEGRATED TERMINAL (MOUNT BOTTOM DOCK PTY + EXEC ECHO + LIFECYCLE)
    // ═══════════════════════════════════════════════════════════════════════
    const bottomToggle = page.locator('[data-testid="bottom-dock-toggle-btn"]').first();
    await bottomToggle.waitFor({ state: "visible", timeout: 8_000 });
    if ((await bottomToggle.getAttribute("aria-expanded")) !== "true") {
      await bottomToggle.click();
    }
    const termTab = page.locator('[data-testid="console-tab-terminal"]').first();
    await termTab.waitFor({ state: "visible", timeout: 8_000 });
    await termTab.click();

    await page.locator('[data-testid="ide-bottom-terminal-pane"]').first().waitFor({ state: "visible", timeout: 12_000 });
    await page.locator('[data-testid="terminal-dock"]').first().waitFor({ state: "visible", timeout: 12_000 });
    await page.locator('[data-testid="terminal-grid-stage"]').first().waitFor({ state: "visible", timeout: 15_000 });
    await page.locator('[data-testid="terminal-cell-1"]').first().waitFor({ state: "visible", timeout: 15_000 });

    // Verify PTY session mounted on Daemon + execute a deterministic echo cleanly via `terminal.exec` / `terminal.write`
    const termList = await daemon.rpc<{ sessions?: Array<{ id: string; mode: string; status: string }> }>(
      "terminal.list",
      {},
    );
    const liveSessions = termList.sessions ?? [];
    assert.ok(liveSessions.length >= 1, `底栏终端展开后 Daemon 应至少存在 1 个活跃会话，实得 ${liveSessions.length}`);

    // Write echo to the mounted live PTY session & verify via terminal.read
    const activePtyId = liveSessions[0]!.id;
    await daemon.rpc("terminal.write", {
      sessionId: activePtyId,
      data: "echo CALCITE_TB04_PTY_OK\r",
    });

    // Also verify deterministic exec session lifecycle (create -> exec -> read -> close)
    const execSess = await daemon.rpc<{ id: string }>("terminal.create", {
      title: "TB04 Exec Check",
      interactive: false,
    });
    assert.ok(execSess.id, "terminal.create (exec) 应返回有效 sessionId");
    const execOut = await daemon.rpc<{ exitCode?: number; stdout?: string; output?: string }>("terminal.exec", {
      sessionId: execSess.id,
      command: "echo CALCITE_TB04_ECHO_OK",
    });
    const combinedOut = `${execOut.stdout ?? ""}${execOut.output ?? ""}`;
    assert.ok(
      combinedOut.includes("CALCITE_TB04_ECHO_OK"),
      `terminal.exec 应输出 CALCITE_TB04_ECHO_OK，实际: ${JSON.stringify(execOut)}`,
    );
    await daemon.rpc("terminal.close", { sessionId: execSess.id });

    // Collapse bottom dock cleanly so subsequent views have full height
    const collapseBtn = page.locator('[data-testid="bottom-dock-toggle-btn"][aria-expanded="true"]').first();
    if (await collapseBtn.isVisible().catch(() => false)) {
      await collapseBtn.click();
    }
    notes.push(`terminal-pty-and-exec=OK liveSessions=${liveSessions.length}`);

    // ═══════════════════════════════════════════════════════════════════════
    // 4. CALCITE APP CENTER & APP STUDIO (SCAFFOLD -> PACK -> INSTALL -> TRUST)
    // ═══════════════════════════════════════════════════════════════════════
    await page.locator('[data-testid="left-rail-settings-btn"]').first().click();
    const pluginsTab = page.locator('[data-testid="settings-tab-plugins"]').first();
    await pluginsTab.waitFor({ state: "visible", timeout: 10_000 });
    await pluginsTab.click();
    await page.locator('[data-testid="plugin-manager-panel"]').first().waitFor({ state: "visible", timeout: 10_000 });

    // 4a. Scaffold a Spec v2 app via UI modal
    await page.locator('[data-testid="app-center-scaffold-btn"]').first().click();
    const scaffoldModal = page.locator('[data-testid="app-scaffold-modal"]').first();
    await scaffoldModal.waitFor({ state: "visible", timeout: 8_000 });
    await scaffoldModal.locator('[data-testid="app-scaffold-template-surface-panel"]').first().click();
    await scaffoldModal.locator('[data-testid="app-scaffold-name"]').first().fill("TB Studio Widget");
    await scaffoldModal.locator('[data-testid="app-scaffold-id"]').first().fill("tb-studio-widget");
    await scaffoldModal.locator('[data-testid="app-scaffold-submit-btn"]').first().click();
    await scaffoldModal.locator('[data-testid="app-scaffold-success"]').first().waitFor({ state: "visible", timeout: 10_000 });
    await scaffoldModal.locator('[data-testid="app-scaffold-close-btn"]').first().click();

    const appManifestPath = join(ws, ".calcite", "apps", "tb-studio-widget", "calcite-app.json");
    assert.ok(existsSync(appManifestPath), "脚手架应生成 .calcite/apps/tb-studio-widget/calcite-app.json");
    const appManifest = JSON.parse(readFileSync(appManifestPath, "utf8")) as { apiVersion: string; id: string };
    assert.equal(appManifest.apiVersion, "2");
    assert.equal(appManifest.id, "tb-studio-widget");

    // 4b. Pack `.calcite-pkg` via UI button
    await page.locator('[data-testid="app-pack-btn-tb-studio-widget"]').first().click();
    await page.locator('[data-testid="app-pack-result"]').first().waitFor({ state: "visible", timeout: 10_000 });
    const exportsDir = join(ws, ".calcite", "exports");
    const pkgFile = existsSync(exportsDir)
      ? readdirSync(exportsDir).find((f) => f.startsWith("tb-studio-widget") && f.endsWith(".calcite-pkg"))
      : undefined;
    assert.ok(pkgFile, "打包后 .calcite/exports 下应存在 tb-studio-widget*.calcite-pkg");

    // 4c. Remove original folder and install `.calcite-pkg` cleanly via `POST /api/apps/install-pkg`!
    rmSync(join(ws, ".calcite", "apps", "tb-studio-widget"), { recursive: true, force: true });
    assert.equal(existsSync(appManifestPath), false);
    const installRes = await fetch(`${daemon.baseUrl}/api/apps/install-pkg`, {
      method: "POST",
      headers: apiHeaders,
      body: JSON.stringify({
        pkgPath: `.calcite/exports/${pkgFile}`,
        scope: "workspace",
        overwrite: true,
      }),
    });
    assert.equal(installRes.status, 200, `POST /api/apps/install-pkg 失败: HTTP ${installRes.status}`);
    const installJson = (await installRes.json()) as { ok: boolean; appId: string };
    assert.equal(installJson.ok, true);
    assert.equal(installJson.appId, "tb-studio-widget");
    assert.ok(existsSync(appManifestPath), "安装 .calcite-pkg 后应重新恢复 calcite-app.json");

    // 4d. Toggle trust on `builtin:codex-agent` via UI (`POST /api/apps/trust`)
    const trustBtn = page.locator('[data-testid="plugin-trust-toggle-builtin:codex-agent"]').first();
    await trustBtn.waitFor({ state: "visible", timeout: 10_000 });
    const trustBefore = await trustBtn.getAttribute("aria-pressed");
    await watchdog.clickAndVerifyReaction(trustBtn, {
      label: "s04-toggle-app-trust",
      verify: async () => (await trustBtn.getAttribute("aria-pressed")) !== trustBefore,
    });
    notes.push(`app-center-pkg-trust=OK pkg=${pkgFile}`);

    // 4e. Round 4 Bug #1 (P0) & Bug #4 & Bug #10 & Bug #11 & Feature 1 (App Studio Spec v2 Full-Circle)
    // Verify Bug #11 non-contradictory core badges
    const assistantCoreBadge = page.locator('[data-testid="builtin-app-core-badge-builtin:assistant-brain"]').first();
    await assistantCoreBadge.waitFor({ state: "visible", timeout: 8_000 });
    const assistantBadgeText = ((await assistantCoreBadge.textContent()) ?? "").trim();
    assert.match(
      assistantBadgeText,
      /核心能力 · 入口可调|Core Capability · Entry Toggle/,
      `Bug #11: assistant-brain 徽章应明确「核心能力 · 入口可调」，实得 "${assistantBadgeText}"`,
    );
    const readonlyCoreBadge = page.locator('.app-center-core-badge[data-readonly="true"]').first();
    await readonlyCoreBadge.waitFor({ state: "visible", timeout: 8_000 });
    const readonlyBadgeText = ((await readonlyCoreBadge.textContent()) ?? "").trim();
    assert.match(
      readonlyBadgeText,
      /核心内核 · 常驻|Core Kernel · Always On/,
      `Bug #11: 只读核心内核徽章应为「核心内核 · 常驻」，实得 "${readonlyBadgeText}"`,
    );

    // Scaffold `r4-radar` (surface-panel) -> click "立即打开面板" -> HTTP 200 (ZERO /ui/ui/index.html 404s)
    await page.locator('[data-testid="app-center-scaffold-btn"]').first().click();
    await scaffoldModal.waitFor({ state: "visible", timeout: 8_000 });
    await scaffoldModal.locator('[data-testid="app-scaffold-template-surface-panel"]').first().click();
    await scaffoldModal.locator('[data-testid="app-scaffold-name"]').first().fill("R4 Radar");
    await scaffoldModal.locator('[data-testid="app-scaffold-id"]').first().fill("r4-radar");
    await scaffoldModal.locator('[data-testid="app-scaffold-submit-btn"]').first().click();
    await scaffoldModal.locator('[data-testid="app-scaffold-success"]').first().waitFor({ state: "visible", timeout: 10_000 });

    const beforeRadarUiIdx = appUiResponses.length;
    await scaffoldModal.locator('[data-testid="app-scaffold-open-now-btn"]').first().click();
    await page.locator('[data-testid="wb-tab-app:r4-radar"]').first().waitFor({ state: "visible", timeout: 12_000 });
    const radarSurface = page.locator('[data-testid="ide-custom-app-surface"][data-app-id="r4-radar"]').first();
    await radarSurface.waitFor({ state: "visible", timeout: 12_000 });
    const radarFrame = radarSurface.locator('[data-testid="ide-custom-app-frame"]').first();
    await radarFrame.waitFor({ state: "visible", timeout: 12_000 });
    const radarSrc = (await radarFrame.getAttribute("src")) ?? "";
    assert.ok(
      radarSrc.includes("/api/apps/r4-radar/ui/index.html"),
      `Bug #1: iframe src 应指向 /api/apps/r4-radar/ui/index.html，实得 "${radarSrc}"`,
    );
    assert.equal(radarSrc.includes("/ui/ui/"), false, `Bug #1: iframe src 严禁出现 /ui/ui/ 双前缀，实得 "${radarSrc}"`);

    await waitForCondition(
      () =>
        appUiResponses
          .slice(beforeRadarUiIdx)
          .some((r) => r.url.includes("/api/apps/r4-radar/ui/index.html") && r.status === 200),
      "r4-radar-initial-http-200",
      12_000,
    );
    assert.equal(
      appUiResponses.slice(beforeRadarUiIdx).some((r) => r.url.includes("/ui/ui/") || r.status >= 400),
      false,
      `Bug #1: 打开 r4-radar 面板期间不得出现任何 /ui/ui/ 或 >=400 响应: ${JSON.stringify(appUiResponses.slice(beforeRadarUiIdx))}`,
    );
    await waitForCondition(
      async () => {
        const pill = ((await radarSurface.locator(".ide-count-pill").first().textContent().catch(() => "")) ?? "").trim();
        return /沙箱已就绪|Sandboxed Ready/i.test(pill);
      },
      "r4-radar-sandbox-ready",
      10_000,
    );

    // F5 reload -> confirm persisted `wb-tab-app:r4-radar` STILL loads HTTP 200 with 0 TB-01..TB-03 errors
    const beforeReloadRadarIdx = appUiResponses.length;
    await watchdog.reloadAndVerify("s04-r4-radar-f5", async () => {
      await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
      await dismissQuickStartIfVisible(page);
      await page.locator('[data-testid="wb-tab-app:r4-radar"]').first().waitFor({ state: "visible", timeout: 15_000 });
      const reloadedSurface = page.locator('[data-testid="ide-custom-app-surface"][data-app-id="r4-radar"]').first();
      await reloadedSurface.waitFor({ state: "visible", timeout: 15_000 });
      const reloadedFrame = reloadedSurface.locator('[data-testid="ide-custom-app-frame"]').first();
      await reloadedFrame.waitFor({ state: "visible", timeout: 15_000 });
      const reloadedSrc = (await reloadedFrame.getAttribute("src")) ?? "";
      assert.ok(reloadedSrc.includes("/api/apps/r4-radar/ui/index.html"), `F5 后 src 应保持正常: ${reloadedSrc}`);
      assert.equal(reloadedSrc.includes("/ui/ui/"), false, `F5 后严禁出现 /ui/ui/: ${reloadedSrc}`);
      await waitForCondition(
        () =>
          appUiResponses
            .slice(beforeReloadRadarIdx)
            .some((r) => r.url.includes("/api/apps/r4-radar/ui/index.html") && r.status === 200),
        "r4-radar-f5-http-200",
        12_000,
      );
      assert.equal(
        appUiResponses.slice(beforeReloadRadarIdx).some((r) => r.url.includes("/ui/ui/") || r.status >= 400),
        false,
        `F5 刷新后 r4-radar 不得产生任何 404 或 /ui/ui/: ${JSON.stringify(appUiResponses.slice(beforeReloadRadarIdx))}`,
      );
    });

    // Edit Source (`plugin-edit-source-r4-radar`) -> opens `.calcite/apps/r4-radar/ui/index.html` in [编辑器] with ZERO HTTP 403 LSP errors
    await page.locator('[data-testid="left-rail-settings-btn"]').first().click();
    await page.locator('[data-testid="settings-tab-plugins"]').first().click();
    await page.locator('[data-testid="plugin-card-r4-radar"]').first().waitFor({ state: "visible", timeout: 10_000 });
    const beforeEditSourceLspIdx = lspResponses.length;
    await page.locator('[data-testid="plugin-edit-source-r4-radar"]').first().click();
    await page.locator('[data-testid="builtin-tab-editor"]').first().waitFor({ state: "visible", timeout: 12_000 });
    await page
      .locator('[data-testid^="editor-doc-tab-"][data-active="true"]', { hasText: "index.html" })
      .first()
      .waitFor({ state: "visible", timeout: 12_000 });
    await page.waitForTimeout(500);
    assert.equal(
      lspResponses.slice(beforeEditSourceLspIdx).some((r) => r.status === 403),
      false,
      `Bug #2: 编辑 .calcite/apps/r4-radar/ui/index.html 时不得触发 HTTP 403 LSP 错误: ${JSON.stringify(lspResponses.slice(beforeEditSourceLspIdx))}`,
    );

    // Duplicate `.calcite-pkg` install conflict displays localized Chinese/English error (NOT raw `app_already_exists` — Bug #10)
    await page.locator('[data-testid="left-rail-settings-btn"]').first().click();
    await page.locator('[data-testid="settings-tab-plugins"]').first().click();
    await page.locator('[data-testid="app-pack-btn-r4-radar"]').first().click();
    await page.locator('[data-testid="app-pack-result"]').first().waitFor({ state: "visible", timeout: 10_000 });
    const r4RadarPkg = existsSync(exportsDir)
      ? readdirSync(exportsDir).find((f) => f.startsWith("r4-radar") && f.endsWith(".calcite-pkg"))
      : undefined;
    assert.ok(r4RadarPkg, "打包 r4-radar 后 .calcite/exports 下应存在 r4-radar*.calcite-pkg");

    await page.locator('[data-testid="app-center-install-pkg-btn"]').first().click();
    const installPkgPanel = page.locator('[data-testid="app-install-pkg-panel"]').first();
    await installPkgPanel.waitFor({ state: "visible", timeout: 8_000 });
    await installPkgPanel.locator('[data-testid="app-install-pkg-path"]').first().fill(`.calcite/exports/${r4RadarPkg}`);
    const overwriteBox = installPkgPanel.locator('[data-testid="app-install-pkg-overwrite"]').first();
    if (await overwriteBox.isChecked()) await overwriteBox.uncheck();

    await watchdog.allowExpectedError(
      async () => {
        await installPkgPanel.locator('[data-testid="app-install-pkg-submit-btn"]').first().click();
        await installPkgPanel.locator('[data-testid="app-install-pkg-result"]').first().waitFor({ state: "visible", timeout: 10_000 });
      },
      { match: /HTTP 409 POST .*\/api\/apps\/install-pkg|status of 409/i, requireMatch: true },
    );
    const conflictCopy = ((await installPkgPanel.locator('[data-testid="app-install-pkg-result"]').first().textContent()) ?? "").trim();
    assert.equal(
      conflictCopy.includes("app_already_exists"),
      false,
      `Bug #10: 冲突提示不得暴露裸错误码 app_already_exists，实得 "${conflictCopy}"`,
    );
    assert.match(
      conflictCopy,
      /同名应用已存在|already exists/i,
      `Bug #10: 冲突提示应展示清晰中英文文案，实得 "${conflictCopy}"`,
    );

    // Close custom app tab before uninstall so no dangling uninstalled app tab remains in topbar
    const closeRadarTabBtn = page.locator('[data-testid="wb-tab-close-app:r4-radar"]').first();
    if (await closeRadarTabBtn.isVisible().catch(() => false)) {
      await closeRadarTabBtn.click();
    }

    // Uninstall (`plugin-uninstall-r4-radar`) + ConfirmDialog cleanly removes custom app (Bug #4)
    await page.locator('[data-testid="plugin-uninstall-r4-radar"]').first().click();
    const confirmDialog = page.locator('[data-testid="confirm-dialog"]').first();
    await confirmDialog.waitFor({ state: "visible", timeout: 8_000 });
    await confirmDialog.locator('[data-testid="confirm-dialog-confirm"]').first().click();
    await page.locator('[data-testid="plugin-card-r4-radar"]').waitFor({ state: "detached", timeout: 10_000 });
    assert.equal(
      existsSync(join(ws, ".calcite", "apps", "r4-radar")),
      false,
      "Bug #4: 卸载 r4-radar 后工作区目录 .calcite/apps/r4-radar 应已彻底移除",
    );
    notes.push("r4-app-studio-full-circle=OK");

    // 4f. Round 4 Bug #3 (P1) — Spec v2 Theme-Pack Hydration, Live Injection, F5 Persistence, Clear & Uninstall
    await page.locator('[data-testid="app-center-scaffold-btn"]').first().click();
    await scaffoldModal.waitFor({ state: "visible", timeout: 8_000 });
    await scaffoldModal.locator('[data-testid="app-scaffold-template-theme-pack"]').first().click();
    await scaffoldModal.locator('[data-testid="app-scaffold-name"]').first().fill("R4 Solaris");
    await scaffoldModal.locator('[data-testid="app-scaffold-id"]').first().fill("r4-solaris");
    await scaffoldModal.locator('[data-testid="app-scaffold-submit-btn"]').first().click();
    await scaffoldModal.locator('[data-testid="app-scaffold-success"]').first().waitFor({ state: "visible", timeout: 10_000 });
    await scaffoldModal.locator('[data-testid="app-scaffold-close-btn"]').first().click();
    await page.locator('[data-testid="plugin-card-r4-solaris"]').first().waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(
      await page.locator('[data-testid="app-open-surface-btn-r4-solaris"]').count(),
      0,
      "theme-pack 不应渲染「打开面板」按钮",
    );

    // Open Settings -> Appearance -> verify `theme-pack-card-r4-solaris` renders & apply
    await page.locator('[data-testid="settings-tab-appearance"]').first().click();
    await page.locator('[data-testid="theme-pack-card-r4-solaris"]').first().waitFor({ state: "visible", timeout: 12_000 });
    await page.locator('[data-testid="theme-pack-apply-r4-solaris"]').first().click();

    const readThemePackRootState = async () =>
      page.evaluate(() => {
        const root = (globalThis as Record<string, any>).document.documentElement;
        return {
          themePack: String(root.dataset.themePack ?? ""),
          colorScheme: String(root.dataset.colorScheme ?? ""),
          accent: String(root.style.getPropertyValue("--accent") ?? "").trim().toLowerCase(),
          canvasBg: String(root.style.getPropertyValue("--canvas-bg") ?? "").trim().toLowerCase(),
          bg: String(root.style.getPropertyValue("--bg") ?? "").trim().toLowerCase(),
        };
      });

    const appliedThemeState = await readThemePackRootState();
    assert.equal(appliedThemeState.themePack, "r4-solaris", "应用主题包后 data-theme-pack 应为 r4-solaris");
    assert.equal(appliedThemeState.colorScheme, "dark", "r4-solaris 主题包应切换至 dark 方案");
    assert.equal(appliedThemeState.accent, "#38bdf8", "应用主题包后 :root --accent 应实时注入为 #38bdf8");
    assert.equal(appliedThemeState.canvasBg, "#0d121a", "应用主题包后 :root --canvas-bg 应实时注入为 #0d121a");

    // F5 reload -> verify theme pack persists across cold boot
    await watchdog.reloadAndVerify("s04-theme-pack-f5", async () => {
      await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
      await dismissQuickStartIfVisible(page);
      const afterReload = await readThemePackRootState();
      assert.equal(afterReload.themePack, "r4-solaris", "F5 刷新后 data-theme-pack 应持久化为 r4-solaris");
      assert.equal(afterReload.accent, "#38bdf8", "F5 刷新后 :root --accent 应保持 #38bdf8");
      assert.equal(afterReload.canvasBg, "#0d121a", "F5 刷新后 :root --canvas-bg 应保持 #0d121a");
    });

    // Clear theme pack -> verify :root restores base theme, then uninstall `r4-solaris` cleanly
    await page.locator('[data-testid="left-rail-settings-btn"]').first().click();
    await page.locator('[data-testid="settings-tab-appearance"]').first().click();
    await page.locator('[data-testid="theme-pack-clear-btn"]').first().waitFor({ state: "visible", timeout: 10_000 });
    await page.locator('[data-testid="theme-pack-clear-btn"]').first().click();
    const clearedThemeState = await readThemePackRootState();
    assert.equal(clearedThemeState.themePack, "", "恢复默认主题后 data-theme-pack 应清空");
    assert.equal(clearedThemeState.bg, "", "恢复默认主题后 --bg 自定义覆盖应清除");

    await page.locator('[data-testid="settings-tab-plugins"]').first().click();
    await page.locator('[data-testid="plugin-uninstall-r4-solaris"]').first().click();
    await confirmDialog.waitFor({ state: "visible", timeout: 8_000 });
    await confirmDialog.locator('[data-testid="confirm-dialog-confirm"]').first().click();
    await page.locator('[data-testid="plugin-card-r4-solaris"]').waitFor({ state: "detached", timeout: 10_000 });
    assert.equal(existsSync(join(ws, ".calcite", "apps", "r4-solaris")), false, "卸载后 .calcite/apps/r4-solaris 应删除");
    notes.push("r4-theme-pack-hydration=OK");

    // ═══════════════════════════════════════════════════════════════════════
    // 5. TRIGGERS HUB (WEBHOOK TRIGGER + REAL HTTP FIRE + GRAPHLESS ASSISTANT TRIGGER)
    // ═══════════════════════════════════════════════════════════════════════
    const tabAddBtn = page.locator('[data-testid="wb-tab-add-btn"]').first();
    await watchdog.clickAndVerifyReaction(tabAddBtn, {
      label: "s04-open-add-menu-triggers",
      verify: async () => page.locator('[data-testid="wb-tab-add-triggers"]').first().isVisible().catch(() => false),
    });
    await page.locator('[data-testid="wb-tab-add-triggers"]').first().click();
    await page.locator('[data-testid="triggers-hub-page"]').first().waitFor({ state: "visible", timeout: 12_000 });

    // 5a. Create Webhook trigger targeting fast script graph
    await page.locator('[data-testid="triggers-hub-create-btn"]').first().click();
    await page.locator('[data-testid="hub-trigger-name-input"]').first().fill("TB04 Webhook Trigger");
    await selectCalciteOption(page, "hub-trigger-kind-select", "webhook");
    await selectCalciteOption(page, "hub-target-kind-select", "graph_run");
    await selectCalciteOption(page, "hub-target-graph-select", seededGraph.graphId);
    await page.locator('[data-testid="hub-save-trigger-btn"]').first().click();

    const webhookUrlEl = page.locator('[data-testid="hub-webhook-url"]').first();
    await webhookUrlEl.waitFor({ state: "visible", timeout: 10_000 });
    const webhookUrl = ((await webhookUrlEl.textContent()) ?? "").trim();
    assert.ok(webhookUrl.includes("/api/webhooks/"), `应生成真实 Webhook URL，实得="${webhookUrl}"`);

    // Extract newly revealed secret from the second `.triggers-webhook-url` span
    const revealedSecret = ((await page.locator(".triggers-webhook-box .triggers-webhook-url").nth(1).textContent()) ?? "").trim();
    assert.ok(
      revealedSecret.length > 8 && !revealedSecret.includes("•"),
      `创建 Webhook 后应明文展示初始密钥，实得="${revealedSecret}"`,
    );

    // Fire the webhook with a REAL HTTP `POST /api/webhooks/:id` request!
    const hookRes = await fetch(webhookUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${revealedSecret}`,
      },
      body: JSON.stringify({ event: "suite04_ping", ok: true }),
    });
    assert.ok(
      hookRes.status === 200 || hookRes.status === 202,
      `真实 POST Webhook 应返回 200/202，实得 HTTP ${hookRes.status}: ${await hookRes.text()}`,
    );

    // Refresh Triggers Hub & verify history row renders
    const historyPane = page.locator('[data-testid="triggers-hub-history"]').first();
    const histDeadline = Date.now() + 15_000;
    let historyFound = false;
    while (Date.now() < histDeadline) {
      await page.locator('[data-testid="triggers-hub-refresh-btn"]').first().click();
      await page.waitForTimeout(350);
      if ((await historyPane.locator('[data-testid^="hub-history-row-"]').count()) >= 1) {
        historyFound = true;
        break;
      }
    }
    assert.equal(historyFound, true, "Webhook 真实触发后历史面板应渲染至少 1 条记录");

    // 5b. Create a graphless `assistant_message` trigger (`__workspace__`) via UI!
    await page.locator('[data-testid="triggers-hub-create-btn"]').first().click();
    await page.locator('[data-testid="hub-trigger-name-input"]').first().fill("TB04 Graphless Assistant");
    await selectCalciteOption(page, "hub-target-kind-select", "assistant_message");
    await selectCalciteOption(page, "hub-target-graph-select", "__workspace__");
    await page
      .locator('[data-testid="hub-assistant-prompt-textarea"]')
      .first()
      .fill("/review Inspect workspace changes {{trigger.name}}");
    await page.locator('[data-testid="hub-save-trigger-btn"]').first().click();
    await page
      .locator('[data-testid="triggers-hub-banner"].is-ok')
      .first()
      .waitFor({ state: "visible", timeout: 10_000 });

    const trigList = await daemon.rpc<{
      items: Array<{ name: string; target?: { kind?: string; graphId?: string } }>;
    }>("trigger.list", { includeEmptyGraphs: true, includeEmptyAssistant: true });
    const graphlessTrig = trigList.items.find((i) => i.name === "TB04 Graphless Assistant");
    assert.ok(graphlessTrig, "trigger.list 应包含新建的 TB04 Graphless Assistant");
    assert.equal(graphlessTrig.target?.kind, "assistant_message");
    assert.equal(graphlessTrig.target?.graphId, "__workspace__");
    notes.push("triggers-webhook-and-graphless-assistant=OK");

    // ═══════════════════════════════════════════════════════════════════════
    // 6. COLLAB TABLE + SETTINGS (APPEARANCE & SHORTCUTS)
    // ═══════════════════════════════════════════════════════════════════════
    // 6a. Open Data & Knowledge -> Collab Table -> Create table -> Add & Edit row -> Verify persistence
    await watchdog.clickAndVerifyReaction(tabAddBtn, {
      label: "s04-open-add-menu-data-knowledge",
      verify: async () =>
        page.locator('[data-testid="wb-tab-add-data-knowledge"]').first().isVisible().catch(() => false),
    });
    await page.locator('[data-testid="wb-tab-add-data-knowledge"]').first().click();
    await page.locator('[data-testid="data-knowledge-hub"]').first().waitFor({ state: "visible", timeout: 12_000 });
    await page.locator('[data-testid="dkh-tab-tables"]').first().click();

    const collabModal = page.locator('[data-testid="collab-table-modal"]').first();
    await collabModal.waitFor({ state: "visible", timeout: 12_000 });
    await collabModal.locator('[data-testid="collab-table-new-name"]').first().fill("TB04 Sprint Board");
    await collabModal.locator('[data-testid="collab-table-create-btn"]').first().click();

    await collabModal
      .locator('[data-testid^="collab-table-item-"]', { hasText: "TB04 Sprint Board" })
      .first()
      .waitFor({ state: "visible", timeout: 10_000 });

    // Round 4 Feature 2 & Bug #6: Add typed columns (`number` + `status` with custom choices)
    await collabModal.locator('[data-testid="collab-add-col-name"]').first().fill("PriorityScore");
    await selectCalciteOption(page, "collab-add-col-type", "number");
    await collabModal.locator('[data-testid="collab-add-col-btn"]').first().click();
    await collabModal.locator('[data-testid="collab-sort-col-priorityscore"]').first().waitFor({ state: "visible", timeout: 10_000 });

    await collabModal.locator('[data-testid="collab-add-col-name"]').first().fill("ReleaseStage");
    await selectCalciteOption(page, "collab-add-col-type", "status");
    const choicesInput = collabModal.locator('[data-testid="collab-add-col-choices"]').first();
    await choicesInput.waitFor({ state: "visible", timeout: 8_000 });
    await choicesInput.fill("Alpha, Beta, GA");
    await collabModal.locator('[data-testid="collab-add-col-btn"]').first().click();
    await collabModal.locator('[data-testid="collab-sort-col-releasestage"]').first().waitFor({ state: "visible", timeout: 10_000 });

    // Add 3 rows with distinct titles, statuses & numeric scores
    const seedCollabRows: ReadonlyArray<{ title: string; status: string; score: string }> = [
      { title: "TB04_COLLAB_CELL_OK", status: "进行中", score: "30" },
      { title: "TB04_ROW_LOW", status: "待办", score: "5" },
      { title: "TB04_ROW_HIGH", status: "已完成", score: "100" },
    ];
    for (let idx = 0; idx < seedCollabRows.length; idx++) {
      const spec = seedCollabRows[idx]!;
      await collabModal.locator('[data-testid="collab-table-add-row-btn"]').first().click();
      await waitForCondition(
        async () => (await collabModal.locator("table.data-table tbody tr").count()) === idx + 1,
        `collab-row-added-${idx + 1}`,
        10_000,
      );
      const rowEl = collabModal.locator("table.data-table tbody tr").nth(idx);
      const titleInput = rowEl.locator('input.collab-cell-input:not(.is-number)').first();
      await titleInput.fill(spec.title);
      await titleInput.blur();
      const numInput = rowEl.locator("input.collab-cell-input.is-number").first();
      await numInput.fill(spec.score);
      await numInput.blur();
      // Select status on the first status CalciteSelect in this row
      const statusTrigger = rowEl.locator(".calcite-select-trigger").first();
      await statusTrigger.click();
      const statusOpt = page.locator(`.calcite-select-item[data-option-value="${spec.status}"]`).first();
      await statusOpt.waitFor({ state: "visible", timeout: 8_000 });
      await statusOpt.click();
    }
    await page.waitForTimeout(450);

    // Verify numeric column sort toggles: asc (5, 30, 100) -> desc (100, 30, 5) -> none
    const sortScoreBtn = collabModal.locator('[data-testid="collab-sort-col-priorityscore"]').first();
    const readVisibleScores = async (): Promise<string[]> =>
      collabModal.locator("table.data-table tbody tr input.collab-cell-input.is-number").evaluateAll((els) =>
        els.map((el) => String((el as { value?: unknown }).value ?? "").trim()),
      );

    await sortScoreBtn.click();
    assert.deepEqual(await readVisibleScores(), ["5", "30", "100"], "点击数值列排序第 1 次应升序排列 [5, 30, 100]");
    await sortScoreBtn.click();
    assert.deepEqual(await readVisibleScores(), ["100", "30", "5"], "点击数值列排序第 2 次应降序排列 [100, 30, 5]");
    await sortScoreBtn.click();

    // Verify status facet chip filtering (`collab-status-chip-进行中` -> 1 row -> `collab-status-chip-all` -> 3 rows)
    const inProgressChip = collabModal.locator('[data-testid="collab-status-chip-进行中"]').first();
    await inProgressChip.waitFor({ state: "visible", timeout: 8_000 });
    await inProgressChip.click();
    await waitForCondition(
      async () => (await collabModal.locator("table.data-table tbody tr").count()) === 1,
      "collab-status-facet-filter-1",
      8_000,
    );
    const filteredTitleVal = await collabModal
      .locator('table.data-table tbody tr input.collab-cell-input:not(.is-number)')
      .first()
      .inputValue();
    assert.equal(filteredTitleVal, "TB04_COLLAB_CELL_OK");
    await collabModal.locator('[data-testid="collab-status-chip-all"]').first().click();
    await waitForCondition(
      async () => (await collabModal.locator("table.data-table tbody tr").count()) === 3,
      "collab-status-facet-reset-3",
      8_000,
    );

    // Verify `collab-copy-uri-btn` (`table://`)
    const copyUriBtn = collabModal.locator('[data-testid="collab-copy-uri-btn"]').first();
    await copyUriBtn.waitFor({ state: "visible", timeout: 8_000 });
    const uriTitle = (await copyUriBtn.getAttribute("title")) ?? "";
    assert.ok(uriTitle.startsWith("table://"), `复制 URI 按钮 title 应以 table:// 开头，实得 "${uriTitle}"`);
    await copyUriBtn.click();

    // Verify row edit persisted in Daemon `collab_table.list` + `collab_table.get`
    const tablesRes = await daemon.rpc<{ tables?: Array<{ id: string; name: string }> } | Array<{ id: string; name: string }>>(
      "collab_table.list",
      {},
    );
    const tableList = Array.isArray(tablesRes) ? tablesRes : (tablesRes.tables ?? []);
    const createdTable = tableList.find((tb) => tb.name === "TB04 Sprint Board");
    assert.ok(createdTable, "collab_table.list 应包含新建的 TB04 Sprint Board");
    const tableDoc = await daemon.rpc<{ rows?: Array<{ cells?: Record<string, unknown> }> }>("collab_table.get", {
      tableId: createdTable.id,
    });
    assert.ok(
      JSON.stringify(tableDoc.rows ?? []).includes("TB04_COLLAB_CELL_OK"),
      `协同表单元格修改应持久化至 Daemon，实得: ${JSON.stringify(tableDoc.rows ?? [])}`,
    );

    // Bug #2 (P1): Click "在编辑器打开" (`collab-table-open-editor-btn`) & assert ZERO HTTP 403 `/api/lsp/diagnostics`!
    const beforeTableLspIdx = lspResponses.length;
    await collabModal.locator('[data-testid="collab-table-open-editor-btn"]').first().click();
    await page.locator('[data-testid="builtin-tab-editor"]').first().waitFor({ state: "visible", timeout: 12_000 });
    await page
      .locator('[data-testid^="editor-doc-tab-"][data-active="true"]', { hasText: `${createdTable.id}.json` })
      .first()
      .waitFor({ state: "visible", timeout: 12_000 });
    await page.waitForTimeout(600);
    assert.equal(
      lspResponses.slice(beforeTableLspIdx).some((r) => r.status === 403),
      false,
      `Bug #2: 打开 .calcite/tables/${createdTable.id}.json 不得产生 HTTP 403 /api/lsp/diagnostics: ${JSON.stringify(lspResponses.slice(beforeTableLspIdx))}`,
    );

    // Bug #9 (P2): Verify DataKnowledgeHub active subtab (`tables` / `vault`) persists across F5 reload!
    await page.locator('[data-testid="wb-tab-data-knowledge"]').first().click();
    await page.locator('[data-testid="dkh-tab-tables"]').first().click();
    await collabModal.waitFor({ state: "visible", timeout: 10_000 });
    await watchdog.reloadAndVerify("s04-dkh-tables-f5", async () => {
      await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
      await dismissQuickStartIfVisible(page);
      await page.locator('[data-testid="data-knowledge-hub"]').first().waitFor({ state: "visible", timeout: 15_000 });
      await page.locator('[data-testid="collab-table-modal"]').first().waitFor({ state: "visible", timeout: 15_000 });
      assert.equal(
        await page.locator('[data-testid="dkh-tab-tables"]').first().getAttribute("aria-selected"),
        "true",
        "Bug #9: F5 刷新后 DataKnowledgeHub 应保持 tables 子页签激活",
      );
    });

    await page.locator('[data-testid="dkh-tab-vault"]').first().click();
    await page.locator('[data-testid="dkh-vault-subpane"]').first().waitFor({ state: "visible", timeout: 10_000 });
    await watchdog.reloadAndVerify("s04-dkh-vault-f5", async () => {
      await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
      await dismissQuickStartIfVisible(page);
      await page.locator('[data-testid="data-knowledge-hub"]').first().waitFor({ state: "visible", timeout: 15_000 });
      await page.locator('[data-testid="dkh-vault-subpane"]').first().waitFor({ state: "visible", timeout: 15_000 });
      assert.equal(
        await page.locator('[data-testid="dkh-tab-vault"]').first().getAttribute("aria-selected"),
        "true",
        "Bug #9: F5 刷新后 DataKnowledgeHub 应保持 vault 子页签激活",
      );
    });

    // Feature 2: Delete scratch table (`collab-delete-table-btn`) + ConfirmDialog
    await page.locator('[data-testid="dkh-tab-tables"]').first().click();
    await collabModal.waitFor({ state: "visible", timeout: 12_000 });
    await collabModal.locator('[data-testid="collab-table-new-name"]').first().fill("R4 Scratch Table");
    await collabModal.locator('[data-testid="collab-table-create-btn"]').first().click();
    const scratchItem = collabModal.locator('[data-testid^="collab-table-item-"]', { hasText: "R4 Scratch Table" }).first();
    await scratchItem.waitFor({ state: "visible", timeout: 10_000 });
    await collabModal.locator('[data-testid="collab-delete-table-btn"]').first().click();
    await confirmDialog.waitFor({ state: "visible", timeout: 8_000 });
    await confirmDialog.locator('[data-testid="confirm-dialog-confirm"]').first().click();
    await scratchItem.waitFor({ state: "detached", timeout: 10_000 });
    const afterDelTablesRes = await daemon.rpc<{ tables?: Array<{ id: string; name: string }> } | Array<{ id: string; name: string }>>(
      "collab_table.list",
      {},
    );
    const afterDelTables = Array.isArray(afterDelTablesRes) ? afterDelTablesRes : (afterDelTablesRes.tables ?? []);
    assert.equal(
      afterDelTables.some((tb) => tb.name === "R4 Scratch Table"),
      false,
      "确认删表后 Daemon collab_table.list 中不应再包含 R4 Scratch Table",
    );
    notes.push("collab-table-power-suite-and-dkh-persist=OK");

    // 6b. Settings -> Appearance (Theme Dark/Light) & Habits -> Shortcuts
    await page.locator('[data-testid="left-rail-settings-btn"]').first().click();
    const appearanceTab = page.locator('[data-testid="settings-tab-appearance"]').first();
    await appearanceTab.waitFor({ state: "visible", timeout: 10_000 });
    await watchdog.clickAndVerifyReaction(appearanceTab, {
      label: "s04-open-settings-appearance",
      verify: async () => (await appearanceTab.getAttribute("aria-selected")) === "true",
    });

    const darkBtn = page.locator('[data-testid="theme-scheme-dark"]').first();
    const lightBtn = page.locator('[data-testid="theme-scheme-light"]').first();
    await watchdog.clickAndVerifyReaction(darkBtn, {
      label: "s04-theme-dark",
      verify: async () =>
        (await page.evaluate(() => String((globalThis as Record<string, any>).document.documentElement.dataset.colorScheme ?? ""))) ===
        "dark",
    });
    await watchdog.clickAndVerifyReaction(lightBtn, {
      label: "s04-theme-light",
      verify: async () =>
        (await page.evaluate(() => String((globalThis as Record<string, any>).document.documentElement.dataset.colorScheme ?? ""))) ===
        "light",
    });

    const habitsTab = page.locator('[data-testid="settings-tab-habits"]').first();
    await watchdog.clickAndVerifyReaction(habitsTab, {
      label: "s04-open-settings-habits",
      verify: async () => (await habitsTab.getAttribute("aria-selected")) === "true",
    });
    const shortcutsSubnav = page.locator('[data-testid="settings-subnav-item-shortcuts"]').first();
    await shortcutsSubnav.waitFor({ state: "visible", timeout: 8_000 });
    await watchdog.clickAndVerifyReaction(shortcutsSubnav, {
      label: "s04-open-shortcuts-subpage",
      verify: async () => (await shortcutsSubnav.getAttribute("aria-selected")) === "true",
    });

    // ═══════════════════════════════════════════════════════════════════════
    // 7. ROUND 4 BUG #8 (SHORTCUTS GLOBAL CTRL+C GUARD) + BUG #5/#12 (1280x720 SETTINGS SIDEBAR)
    // ═══════════════════════════════════════════════════════════════════════
    // Bug #8: Shortcuts recorder rejects Ctrl+C on a global command (`global.commandPalette`)
    await page.locator('[data-testid="shortcuts-table"]').first().waitFor({ state: "visible", timeout: 8_000 });
    await page.locator('[data-testid="shortcut-rebind-global.commandPalette"]').first().click();
    await page.keyboard.press("Control+c");
    const recorderAlert = page.locator('[data-testid="shortcuts-recorder-panel"] [role="alert"]').first();
    await recorderAlert.waitFor({ state: "visible", timeout: 6_000 });
    const alertText = ((await recorderAlert.textContent()) ?? "").trim();
    assert.match(
      alertText,
      /不可绑定|cannot be bound/i,
      `Bug #8: 全局快捷键录制 Ctrl+C 应拦截并提示保留组合键，实得 "${alertText}"`,
    );
    const cmdPaletteRowText = ((await page.locator('[data-testid="shortcut-row-global.commandPalette"]').first().textContent()) ?? "");
    assert.equal(cmdPaletteRowText.includes("Ctrl+C"), false, "Bug #8: global.commandPalette 不得被覆盖为 Ctrl+C");
    await page.keyboard.press("Escape");
    notes.push("settings-appearance-shortcuts-ctrl-c-guard=OK");

    // Resize to 1280x720 for Bug #5/#12 (Settings Subnav Sidebar) + Feature 3 + Bug #7
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.locator('[data-testid="settings-tab-components"]').first().click();
    const subnavSidebar = page.locator('[data-testid="settings-subnav-sidebar"]').first();
    await subnavSidebar.waitFor({ state: "visible", timeout: 10_000 });
    await page.locator('[data-testid="global-bottom-dock"]').first().waitFor({ state: "visible", timeout: 8_000 });

    const sidebarBounds = await page.evaluate(() => {
      const doc = (globalThis as Record<string, any>).document;
      const win = (globalThis as Record<string, any>).window;
      const sidebar = doc.querySelector(".settings-subnav-sidebar") as any;
      const dock = doc.querySelector('[data-testid="global-bottom-dock"]') as any;
      const style = win.getComputedStyle(sidebar);
      const sRect = sidebar.getBoundingClientRect();
      const dRect = dock.getBoundingClientRect();
      sidebar.scrollTop = sidebar.scrollHeight;
      const items = Array.from(sidebar.querySelectorAll(".settings-subnav-item")) as any[];
      const lastRect = items.length > 0 ? items[items.length - 1].getBoundingClientRect() : null;
      return {
        overflowY: String(style.overflowY),
        sidebarBottom: sRect.bottom,
        dockTop: dRect.top,
        itemCount: items.length,
        lastItemBottom: lastRect ? lastRect.bottom : -1,
      };
    });
    assert.ok(
      sidebarBounds.overflowY === "auto" || sidebarBounds.overflowY === "scroll",
      `Bug #5: .settings-subnav-sidebar 应具备 overflow-y: auto，实得 "${sidebarBounds.overflowY}"`,
    );
    assert.ok(
      sidebarBounds.sidebarBottom <= sidebarBounds.dockTop + 1,
      `Bug #5: 1280x720 下 .settings-subnav-sidebar 底边 (${sidebarBounds.sidebarBottom}) 应位于 global-bottom-dock 顶边 (${sidebarBounds.dockTop}) 之上`,
    );
    assert.ok(
      sidebarBounds.itemCount >= 4 && sidebarBounds.lastItemBottom <= sidebarBounds.dockTop + 1,
      `Bug #5: 滚动后末项底部 (${sidebarBounds.lastItemBottom}) 应完全可达且不被底栏 (${sidebarBounds.dockTop}) 裁切`,
    );
    await subnavSidebar.locator(".settings-subnav-item").last().click();
    notes.push("r4-settings-subnav-1280x720=OK");

    // ═══════════════════════════════════════════════════════════════════════
    // 8. ROUND 4 FEATURE 3 (SPLIT-PANE DOCK PRESET/SWAP/FLIP) & BUG #7 (1280x720 STRIP REVEAL + OVERFLOW + CTX MENU)
    // ═══════════════════════════════════════════════════════════════════════
    // 8a. Feature 3: 1-Click Split Preset (`dock-preset-canvas-editor`) + Swap + Flip H<->V
    await watchdog.clickAndVerifyReaction(tabAddBtn, {
      label: "s04-open-add-menu-split-preset",
      verify: async () =>
        page.locator('[data-testid="dock-preset-canvas-editor"]').first().isVisible().catch(() => false),
    });
    await page.locator('[data-testid="dock-preset-canvas-editor"]').first().click();

    const dockHost = page.locator('[data-testid="top-level-dock-host"]').first();
    await dockHost.waitFor({ state: "visible", timeout: 12_000 });
    assert.equal(await dockHost.getAttribute("data-pane-count"), "2", "一键分屏预设应挂载 2 个分屏窗格");
    assert.equal(await dockHost.getAttribute("data-split-orientation"), "horizontal", "初始分屏预设应为左右水平分屏");

    const readDockPaneOrder = async () =>
      page.locator('[data-testid^="top-level-dock-pane-"]').evaluateAll((els) =>
        els
          .map((el) => {
            const r = el.getBoundingClientRect();
            return { id: el.getAttribute("data-testid") ?? "", left: r.left, top: r.top, width: r.width, height: r.height };
          })
          .sort((a, b) => a.left - b.left || a.top - b.top),
      );

    await waitForCondition(async () => (await readDockPaneOrder()).length === 2, "dock-2-panes-rendered", 10_000);
    const panesBeforeSwap = await readDockPaneOrder();
    assert.ok(
      Math.abs(panesBeforeSwap[1]!.left - panesBeforeSwap[0]!.left) > 100,
      `水平分屏两窗格应左右并排: ${JSON.stringify(panesBeforeSwap)}`,
    );

    // Click Swap (`dock-split-swap-btn`) -> verify pane order swaps cleanly
    await page.locator('[data-testid="dock-split-swap-btn"]').first().click();
    await waitForCondition(
      async () => {
        const cur = await readDockPaneOrder();
        return cur.length === 2 && cur[0]!.id === panesBeforeSwap[1]!.id && cur[1]!.id === panesBeforeSwap[0]!.id;
      },
      "dock-panes-swapped",
      8_000,
    );

    // Click Flip H<->V (`dock-split-flip-btn`) -> verify orientation flips to vertical and panes stack vertically
    await page.locator('[data-testid="dock-split-flip-btn"]').first().click();
    await waitForCondition(
      async () => (await dockHost.getAttribute("data-split-orientation")) === "vertical",
      "dock-flipped-vertical",
      8_000,
    );
    await waitForCondition(
      async () => {
        const cur = await readDockPaneOrder();
        return cur.length === 2 && Math.abs(cur[1]!.top - cur[0]!.top) > 80;
      },
      "dock-panes-vertical-geometry",
      8_000,
    );

    // Flip back to horizontal & unsplit cleanly
    await page.locator('[data-testid="dock-split-flip-btn"]').first().click();
    await waitForCondition(
      async () => (await dockHost.getAttribute("data-split-orientation")) === "horizontal",
      "dock-flipped-horizontal-back",
      8_000,
    );
    await page.locator('[data-testid="tabbar-unsplit-btn"]').first().click();
    await dockHost.waitFor({ state: "detached", timeout: 10_000 });
    notes.push("r4-split-pane-preset-swap-flip=OK");

    // 8b. Bug #7: Open >= 6 files in Editor at 1280x720 -> Overflow Switcher -> First/Last Reveal -> Context Menu Survival
    await page.locator('[data-testid="wb-tab-editor"]').first().click();
    await page.locator('[data-testid="builtin-tab-editor"]').first().waitFor({ state: "visible", timeout: 10_000 });
    for (let i = 1; i <= 8; i++) {
      const fname = `strip-${String(i).padStart(2, "0")}.ts`;
      await openFileViaQuickOpen(page, fname, fname);
      await page
        .locator('[data-testid^="editor-doc-tab-"][data-active="true"]', { hasText: fname })
        .first()
        .waitFor({ state: "visible", timeout: 10_000 });
    }

    const overflowBtn = page.locator('[data-testid="editor-strip-overflow-btn"]').first();
    await overflowBtn.waitFor({ state: "visible", timeout: 8_000 });

    const assertActiveTabVisibleInStrip = async (expectedFile: string): Promise<void> => {
      const tab = page.locator('[data-testid^="editor-doc-tab-"][data-active="true"]', { hasText: expectedFile }).first();
      await tab.waitFor({ state: "visible", timeout: 8_000 });
      await waitForCondition(
        async () =>
          page.evaluate((fileLabel) => {
            const doc = (globalThis as Record<string, any>).document;
            const strip = doc.querySelector(".editor-doc-strip-tabs") as any;
            const tabs = Array.from(doc.querySelectorAll('[data-testid^="editor-doc-tab-"][data-active="true"]')) as any[];
            const target = tabs.find((el) => String(el.textContent ?? "").includes(fileLabel));
            if (!strip || !target) return false;
            const sRect = strip.getBoundingClientRect();
            const tRect = target.getBoundingClientRect();
            return tRect.width > 0 && tRect.left >= sRect.left - 1 && tRect.right <= sRect.right + 1;
          }, expectedFile),
        `editor-tab-visible-in-strip-${expectedFile}`,
        6_000,
      );
    };

    // Jump to first tab (`strip-01.ts`) via searchable overflow switcher
    await overflowBtn.click();
    const overflowMenu = page.locator('[data-testid="editor-strip-overflow-menu"]').first();
    await overflowMenu.waitFor({ state: "visible", timeout: 6_000 });
    await overflowMenu.locator('[data-testid="editor-strip-overflow-search"]').first().fill("strip-01.ts");
    await overflowMenu.locator('[data-testid^="editor-strip-overflow-item-"]', { hasText: "strip-01.ts" }).first().click();
    await overflowMenu.waitFor({ state: "detached", timeout: 6_000 });
    await assertActiveTabVisibleInStrip("strip-01.ts");

    // Jump to last tab (`strip-08.ts`) via searchable overflow switcher
    await overflowBtn.click();
    await overflowMenu.waitFor({ state: "visible", timeout: 6_000 });
    await overflowMenu.locator('[data-testid="editor-strip-overflow-search"]').first().fill("strip-08.ts");
    await overflowMenu.locator('[data-testid^="editor-strip-overflow-item-"]', { hasText: "strip-08.ts" }).first().click();
    await overflowMenu.waitFor({ state: "detached", timeout: 6_000 });
    await assertActiveTabVisibleInStrip("strip-08.ts");

    // Right-click a doc tab and verify context menu stays open (not auto-dismissed by strip scroll!)
    const activeTabForCtx = page.locator('[data-testid^="editor-doc-tab-"][data-active="true"]', { hasText: "strip-08.ts" }).first();
    await activeTabForCtx.click({ button: "right" });
    const tabCtxMenu = page.locator('[data-testid="editor-doc-tab-context-menu"]').first();
    await tabCtxMenu.waitFor({ state: "visible", timeout: 6_000 });
    await page.waitForTimeout(350);
    assert.equal(
      await tabCtxMenu.isVisible(),
      true,
      "Bug #7: 右键文档标签页后上下文菜单不得被横条自动滚动关闭",
    );
    await page.keyboard.press("Escape");
    await tabCtxMenu.waitFor({ state: "detached", timeout: 6_000 });
    notes.push("r4-editor-strip-overflow-reveal-and-ctx-menu=OK");

    // Final TB-01..TB-04 watchdog gate
    await watchdog.assertClean({ label: "global-04-secondary-tools-final" });
    passed = true;
  },
);
