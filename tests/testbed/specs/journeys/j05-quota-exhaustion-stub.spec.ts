/**
 * Cycle 1 · Track T03 — L3 Journey 05：真实 Daemon + 真实浏览器 UI 配额熔断验证（F-01）+ 并行 UI 触发本地脚本图不受影响。
 *
 * 验证链路（彻底告别纯自测同义反复，打通真实 Daemon → ModelService → FaultStubServer → ProviderAvailability → 真实浏览器 UI）：
 * 1. 启动本地确定性 FaultStubServer，排队 1 次 `opencode_quota_exhausted`（HTTP 429 `opencode.allowance` + `resetAtIso`）；
 * 2. 启动带 UI 的真实隔离 Daemon（`OPENCODE_BASE_URL` 指向 stub），通过真实 RPC `model.upsert_custom_provider`
 *    注册指向 `fault-stub-server.ts` 的 `opencode-go-stub` Provider（命中 `OpenCodeGoQuotaAdapter`）；
 * 3. 调用真实 Daemon RPC `model.test_connection`：
 *    - 首次探测发出恰好 1 次真实 HTTP 请求至故障桩，收到 429 `opencode.allowance` 并落盘 `<agentDir>/provider-availability.json`；
 *    - 再次调用 `model.test_connection`（原模型与同域兄弟模型 `glm-5-free`）均被真实 Daemon 内核熔断器拦截（`ok === false`），
 *      故障桩出站请求计数严格保持为 `1`（0 额外重试！）；
 *    - 在同 `agentDir` 重载 `ProviderAvailabilityService`，验证跨重启冻结态持久化；
 * 4. 启动真实无头 Chrome/Edge + `PageWatchdog`，在配额域冻结期间通过真实画布按钮 `studio-quick-run-btn` 启动本地纯脚本图：
 *    - 断言 UI DOM 达到 `data-run-state="complete"`，故障桩请求数仍严格为 `1`；
 *    - 打开「设置 → 模型」页签，验证自定义 Provider `opencode-go-stub` 在 UI 中干净渲染且零报错；
 * 5. `watchdog.assertClean()` 终审并彻底清理浏览器、Daemon、故障桩与临时目录。
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  PROVIDER_AVAILABILITY_FILE,
  ProviderAvailabilityService,
} from "../../../../packages/node-agent/src/availability/index.ts";
import { seedScriptOnlyGraph } from "../../fixtures/seed-projects.ts";
import { startIsolatedDaemon } from "../../harness/daemon-sandbox.ts";
import { startFaultStubServer } from "../../harness/fault-stub-server.ts";
import { attachPageWatchdog, type PageWatchdog } from "../../harness/page-watchdog.ts";
import { DEFAULT_UI_DIST_DIR, launchTestbedBrowser, loadTestbedConfig } from "../../playwright.config.ts";
import { writeReleaseGateSummary } from "../../reporters/release-gate-summary.ts";

interface ConnectionTestRes {
  ok: boolean;
  providerId: string;
  modelId: string;
  error?: string;
}

test(
  "L3 journeys/j05: real Daemon + FaultStub quota circuit-breaker + real browser UI script run while quota paused",
  { timeout: 120_000 },
  async (t) => {
    assert.ok(
      existsSync(`${DEFAULT_UI_DIST_DIR}/index.html`),
      `缺少已构建工作台产物：${DEFAULT_UI_DIST_DIR}/index.html`,
    );

    const startedAtIso = new Date().toISOString();
    const config = loadTestbedConfig({ runId: undefined });
    const stub = await startFaultStubServer();
    const daemon = await startIsolatedDaemon({
      uiDistDir: DEFAULT_UI_DIST_DIR,
      env: {
        OPENCODE_BASE_URL: stub.baseUrl,
      },
    });
    let browserHandle: Awaited<ReturnType<typeof launchTestbedBrowser>> | undefined;
    let watchdog: PageWatchdog | undefined;
    let passed = false;
    const notes: string[] = [];

    t.after(async () => {
      let traces: string[] = [];
      try {
        if (!passed && browserHandle) {
          traces = await browserHandle.saveTraceOnFailure("j05-quota-exhaustion");
        }
        if (watchdog) {
          writeReleaseGateSummary({
            runId: config.runId,
            runOutputDir: config.runOutputDir,
            suite: "journeys/j05-quota-exhaustion-stub",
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

    // 1. Register a real custom provider in Daemon pointing to local FaultStubServer (`opencode-go-*` matches OpenCodeGoQuotaAdapter)
    const providerId = "opencode-go-stub";
    const modelPrimary = "kimi-k2.5-free";
    const modelSibling = "glm-5-free";
    const resetAtIso = new Date(Date.now() + 72 * 3600_000).toISOString();
    const expectedResetAtMs = Date.parse(resetAtIso);

    await daemon.rpc("model.upsert_custom_provider", {
      providerId,
      name: "OpenCode Go Stub",
      api: "openai-completions",
      baseUrl: `${stub.baseUrl}/v1`,
      apiKey: "stub-key-j05",
      models: [
        { id: modelPrimary, name: "Kimi K2.5 Free", contextWindow: 128_000, maxTokens: 4096 },
        { id: modelSibling, name: "GLM-5 Free", contextWindow: 128_000, maxTokens: 4096 },
      ],
    });

    // Enqueue 1 deterministic OpenCode Go weekly quota exhaustion response
    stub.enqueue({
      kind: "opencode_quota_exhausted",
      status: 429,
      resetAtIso,
    });

    // 2. First real Daemon `model.test_connection` hits FaultStubServer once and trips quota circuit-breaker
    const firstTest = await daemon.rpc<ConnectionTestRes>("model.test_connection", {
      providerId,
      modelId: modelPrimary,
      timeoutMs: 10_000,
    });
    assert.equal(firstTest.ok, false, "首次额度耗尽探测应返回 ok: false");
    assert.equal(stub.requests.length, 1, `首次探测应向故障桩发出恰好 1 次真实请求，实际=${stub.requests.length}`);
    notes.push(`first test_connection failed cleanly: ${firstTest.error ?? ""}`);

    // Verify Daemon atomically persisted `<agentDir>/provider-availability.json`
    const persistedPath = join(daemon.agentDir, PROVIDER_AVAILABILITY_FILE);
    assert.ok(existsSync(persistedPath), `Daemon 应已落盘配额等待态文件：${persistedPath}`);
    const persistedJson = JSON.parse(readFileSync(persistedPath, "utf8")) as {
      schemaVersion: number;
      waits: Record<string, { category: string; resetAtMs?: number; providerId: string }>;
    };
    assert.equal(persistedJson.schemaVersion, 1);
    const waitEntries = Object.values(persistedJson.waits);
    assert.ok(waitEntries.length >= 1, "应至少持久化 1 条被冻结配额域");
    const matchingWait = waitEntries.find((w) => w.providerId === providerId);
    assert.ok(matchingWait, `持久化等待态应包含 ${providerId}`);
    assert.equal(matchingWait.category, "shared_quota_exhausted", "Daemon 适配器应识别为 shared_quota_exhausted");
    assert.equal(matchingWait.resetAtMs, expectedResetAtMs, "应精确保留故障桩返回的 resetAtMs");

    // 3. Subsequent real Daemon calls (same model + sibling model) MUST be blocked with ZERO extra stub requests!
    const retrySame = await daemon.rpc<ConnectionTestRes>("model.test_connection", {
      providerId,
      modelId: modelPrimary,
      timeoutMs: 10_000,
    });
    assert.equal(retrySame.ok, false, "熔断期间同模型重试应被直接拦截");

    const retrySibling = await daemon.rpc<ConnectionTestRes>("model.test_connection", {
      providerId,
      modelId: modelSibling,
      timeoutMs: 10_000,
    });
    assert.equal(retrySibling.ok, false, "熔断期间同配额域兄弟模型也应被拦截");
    assert.equal(
      stub.requests.length,
      1,
      `真实 Daemon 熔断后绝不应产生任何新增出站请求，实际请求数=${stub.requests.length}`,
    );

    // Reload persistence check (simulating Daemon restart reading same agentDir)
    const reloadedAvailability = new ProviderAvailabilityService({ agentDir: daemon.agentDir });
    const persistedScopes = reloadedAvailability.listStates();
    assert.ok(
      persistedScopes.some((w) => w.providerId === providerId && w.category === "shared_quota_exhausted"),
      "重启重载 ProviderAvailabilityService 后冻结态应完整保留",
    );
    notes.push("real Daemon circuit-breaker verified: 0 extra outbound requests across same + sibling models + reload");

    // 4. Seed local script-only graph and run it via REAL Browser UI while quota domain is frozen!
    const seeded = await seedScriptOnlyGraph(daemon, {
      graphId: "tb-j05-local-script",
      name: "J05 Script While Quota Paused",
      scriptCommand: `node -e "console.log('calcite-j05-local-ok'); process.exit(0)"`,
      outputPath: "j05-local-output.md",
    });

    browserHandle = await launchTestbedBrowser(config);
    notes.push(`browser=${browserHandle.browserLabel}`);
    const { page } = await browserHandle.newPage({ viewport: { width: 1440, height: 900 } });
    watchdog = attachPageWatchdog(page, { screenshotDir: config.runOutputDir });

    await page.goto(daemon.uiUrl, { waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
    await page.waitForLoadState("networkidle").catch(() => {});

    // Trigger local script run via REAL Canvas Quick Run button
    const quickRunBtn = page.locator('[data-testid="studio-quick-run-btn"]').first();
    await quickRunBtn.waitFor({ state: "visible", timeout: 15_000 });
    await watchdog.clickAndVerifyReaction(quickRunBtn, {
      label: "j05-ui-quick-run-local-script",
      expectRpcMethod: "run.start",
      timeoutMs: 12_000,
    });

    await page
      .locator(`[data-testid="flow-node-${seeded.nodeUids.script}"][data-run-state="complete"]`)
      .first()
      .waitFor({ state: "visible", timeout: 30_000 });
    await page
      .locator(`[data-testid="flow-node-${seeded.nodeUids.sink}"][data-run-state="complete"]`)
      .first()
      .waitFor({ state: "visible", timeout: 30_000 });
    notes.push("UI-triggered local script run completed cleanly while OpenCode Go quota was paused");

    // 5. Open Settings -> Models tab in UI and confirm custom stub provider renders cleanly without errors
    const tabAddBtn = page.locator('[data-testid="wb-tab-add-btn"]').first();
    await watchdog.clickAndVerifyReaction(tabAddBtn, {
      label: "j05-open-add-menu-for-settings",
      verify: async () => page.locator('[data-testid="wb-tab-add-settings"]').first().isVisible().catch(() => false),
    });
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="wb-tab-add-settings"]').first(), {
      label: "j05-open-settings-models",
      timeoutMs: 10_000,
      verify: async () => page.locator('[data-testid="settings-tab-models"]').first().isVisible().catch(() => false),
    });
    const providersNav = page.locator('[data-testid="settings-subnav-item-providers"]').first();
    await providersNav.waitFor({ state: "visible", timeout: 8_000 });
    await watchdog.clickAndVerifyReaction(providersNav, {
      label: "j05-open-providers-subpage",
      timeoutMs: 8_000,
      verify: async () => page.locator('[data-testid="providers-page-main"]').first().isVisible().catch(() => false),
    });
    const stubCard = page.locator(`[data-provider-id="${providerId}"]`).first();
    await stubCard.waitFor({ state: "visible", timeout: 10_000 });
    const cardText = await stubCard.innerText();
    assert.ok(
      cardText.toLowerCase().includes(providerId),
      `Providers 列表卡片应展示 ${providerId}，实际="${cardText.slice(0, 120)}"`,
    );
    await stubCard.locator("button.provider-head").first().click();
    await page.waitForFunction(
      (expectedModel) => {
        const g = globalThis as Record<string, any>;
        return String(g.document.body?.innerText ?? "").includes(expectedModel);
      },
      modelPrimary,
      { timeout: 8_000 },
    );

    // Click the real UI Test Connection button inside the expanded `opencode-go-stub` card
    // and assert UI surfaces failure/quota-paused feedback with ZERO extra outbound requests!
    const uiTestConnBtn = stubCard
      .locator("button")
      .filter({ hasText: /测试连通性|测试连接|Test Connection|Test/i })
      .first();
    await uiTestConnBtn.waitFor({ state: "visible", timeout: 8_000 });
    const uiTestErrBadge = stubCard.locator(".conn-test-badge.err").first();
    await watchdog.allowExpectedError(
      async () => {
        await watchdog.clickAndVerifyReaction(uiTestConnBtn, {
          label: "j05-ui-test-connection-while-quota-paused",
          expectRpcMethod: "model.test_connection",
          timeoutMs: 12_000,
          verify: async () => uiTestErrBadge.isVisible().catch(() => false),
        });
      },
      { match: /model\.test_connection|quota|allowance|429|paused|cooldown|失败|配额|额度|冻结|冷却|限流/i },
    );
    const uiFeedbackText = (await uiTestErrBadge.innerText()).trim();
    assert.ok(
      uiFeedbackText.length > 0,
      "在 UI 中点击 opencode-go-stub 测试连接按钮后，应清晰展示连接失败/配额冻结反馈",
    );
    assert.match(
      uiFeedbackText,
      /quota|allowance|pause|cooldown|reset|limit|429|fail|失败|配额|额度|冻结|冷却|限流|恢复/i,
      `UI 测试连接错误反馈应包含配额冻结或连接失败信息，实际="${uiFeedbackText}"`,
    );
    assert.equal(
      stub.requests.length,
      1,
      `通过真实 UI 点击测试连接也必须由内核熔断拦截（0 额外出站请求），实际请求数=${stub.requests.length}`,
    );
    notes.push(`UI Test Connection surfaced quota-paused feedback: "${uiFeedbackText.slice(0, 100)}" (stub.requests=1)`);

    // 6. Confirm outbound count remained strictly 1 and quota pause stayed intact
    assert.equal(stub.requests.length, 1, "UI 运行本地脚本与打开设置页后，故障桩请求数仍应严格为 1");
    const postScriptTest = await daemon.rpc<ConnectionTestRes>("model.test_connection", {
      providerId,
      modelId: modelPrimary,
      timeoutMs: 10_000,
    });
    assert.equal(postScriptTest.ok, false, "本地脚本运行成功不应错误清除配额冻结态");
    assert.equal(stub.requests.length, 1, "复核探测仍应保持 0 新增出站请求");

    await watchdog.assertClean({ label: "j05-final" });
    passed = true;
  },
);
