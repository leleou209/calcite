/**
 * Global Testbed · Suite 03 — AI Assistant (Graphless Workspace Mode), Skills, Context/Subagents,
 * `/goal` Autonomous Loop, Pre-Write FileCheckpoints + 1-Click Revert, `@` Mentions & `/mission` Escalation.
 *
 * Uses local deterministic `FaultStubServer` (`startFaultStubServer()`) exclusively — ZERO external LLM API calls!
 *
 * Covers end-to-end against a real isolated Daemon + real Chromium + PageWatchdog:
 * 1. Graphless `__workspace__` AI Assistant opens & sends message with zero open graphs;
 * 2. Clickable `path:line` link in assistant Markdown jumps straight to the workspace file in Editor;
 * 3. `@` mention autocomplete (`@file`) in composer attaches workspace file context;
 * 4. Context & Prompts 3-tier summary (`assistant-control-panel`, `assistant-ctrl-tab-subagents`,
 *    `assistant-ctrl-tab-context`) + frosted modal forms to create a custom subagent, edit L1 workspace
 *    system prompt, and pin persistent context;
 * 5. `/` Slash Command Palette (`assistant-slash-popover`): verify built-in commands (`/goal`, `/plan`,
 *    `/team`, `/mission`, `/compact`, `/checkpoint`, etc.), create custom `.calcite/commands/tb-audit.md`
 *    skill via UI modal (`assistant-slash-new-btn` -> `custom-slash-name-input` -> `custom-slash-save-btn`),
 *    verify real file written on disk and discoverable in `/` palette;
 * 6. `/goal` autonomous loop + `AssistantGoalStrip` (`assistant-goal-strip`) live checklist rendering,
 *    Pause -> Resume -> Completed -> Clear lifecycle;
 * 7. Pre-write `FileCheckpointStore` checkpoint creation via real Builder subagent edit + `/checkpoint`
 *    `AssistantCheckpointBar` (`assistant-checkpoint-bar`) 1-click Revert (`/api/assistant/checkpoints/revert`)
 *    restoring exact original file bytes on disk;
 * 8. `/mission` escalation check (graphless guardrail warning + real `governance.start` escalation once a
 *    graph is open) + `watchdog.assertClean()`.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { Page } from "playwright-core";
import { seedScriptOnlyGraph } from "../../fixtures/seed-projects.ts";
import { startIsolatedDaemon } from "../../harness/daemon-sandbox.ts";
import { startFaultStubServer } from "../../harness/fault-stub-server.ts";
import { attachPageWatchdog, type PageWatchdog } from "../../harness/page-watchdog.ts";
import { DEFAULT_UI_DIST_DIR, launchTestbedBrowser, loadTestbedConfig } from "../../playwright.config.ts";
import { writeReleaseGateSummary } from "../../reporters/release-gate-summary.ts";

async function dismissQuickStartIfVisible(page: Page): Promise<void> {
  const guide = page.locator('[data-testid="quick-start-guide"]');
  if (await guide.waitFor({ state: "visible", timeout: 2_000 }).then(() => true).catch(() => false)) {
    await page.locator('[data-testid="quick-start-close"]').first().click();
    await guide.waitFor({ state: "hidden", timeout: 5_000 });
  }
}

async function waitForDiskContent(
  filePath: string,
  matcher: (content: string) => boolean,
  label: string,
  timeoutMs = 15_000,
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
  "Global Testbed 03: Graphless AI Assistant, Skills/Slash Palette, Context & Subagents Modals, /goal Loop, FileCheckpoint Revert & /mission",
  { timeout: 300_000 },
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
      chunks: ["[tb-stub-default] Acknowledged cleanly."],
      model: "stub-gpt-4o",
    });

    const daemon = await startIsolatedDaemon({ uiDistDir: DEFAULT_UI_DIST_DIR });
    let browserHandle: Awaited<ReturnType<typeof launchTestbedBrowser>> | undefined;
    let watchdog: PageWatchdog | undefined;
    let passed = false;
    const notes: string[] = [];
    const uiProductBugs: string[] = [];

    t.after(async () => {
      let traces: string[] = [];
      try {
        if (!passed && browserHandle) traces = await browserHandle.saveTraceOnFailure("global-03-ai-assistant");
        if (watchdog) {
          writeReleaseGateSummary({
            runId: config.runId,
            runOutputDir: config.runOutputDir,
            suite: "global-suite/03-ai-assistant-skills-goal-and-governance",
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

    // Seed workspace files ONLY (ZERO graphs initially so we test true graphless `__workspace__` mode!)
    mkdirSync(join(ws, "src"), { recursive: true });
    mkdirSync(join(ws, "docs"), { recursive: true });
    const sampleFilePath = join(ws, "src", "sample.ts");
    const origSampleBytes = [
      "export function greetUser(name: string): string {",
      '  const prefix = "Hello";',
      "  return `${prefix}, ${name}!`;",
      "}",
      "",
    ].join("\n");
    writeFileSync(sampleFilePath, origSampleBytes, "utf8");
    writeFileSync(join(ws, "docs", "notes.md"), "# Workspace Notes\n\nTarget doc for Suite 03.\n", "utf8");

    // Configure local deterministic OpenAI-compatible stub provider + defaults via real Daemon RPC
    const providerId = "tb-stub-openai";
    const modelId = "stub-gpt-4o";
    await daemon.rpc("model.upsert_custom_provider", {
      providerId,
      name: "Testbed Stub OpenAI",
      api: "openai-completions",
      baseUrl: `${stub.baseUrl}/v1`,
      apiKey: "tb-stub-key-suite03",
      models: [
        { id: modelId, name: "Stub GPT-4o", contextWindow: 128_000, maxTokens: 4096 },
      ],
    });
    await daemon.rpc("model.set_defaults", {
      defaultProviderId: providerId,
      defaultModelId: modelId,
      copilotProviderId: providerId,
      copilotModelId: modelId,
    });
    notes.push(`stubProvider=${providerId}/${modelId} baseUrl=${stub.baseUrl}/v1`);

    // Assert zero graphs exist initially
    const initialGraphs = await daemon.rpc<unknown[] | { graphs?: unknown[] }>("workspace.list_graphs", {});
    const initialGraphCount = Array.isArray(initialGraphs)
      ? initialGraphs.length
      : (initialGraphs.graphs?.length ?? 0);
    assert.equal(initialGraphCount, 0, `Suite 03 初始工作区应为 0 图谱，实得 ${initialGraphCount}`);

    browserHandle = await launchTestbedBrowser(config);
    notes.push(`browser=${browserHandle.browserLabel}`);
    const { page } = await browserHandle.newPage({ viewport: { width: 1440, height: 900 } });
    watchdog = attachPageWatchdog(page, { screenshotDir: config.runOutputDir });

    await page.goto(daemon.uiUrl, { waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
    await dismissQuickStartIfVisible(page);
    await page.waitForLoadState("networkidle").catch(() => {});

    // ═══════════════════════════════════════════════════════════════════════
    // 1. GRAPHLESS `__workspace__` AI ASSISTANT OPENS & SENDS MESSAGE
    // ═══════════════════════════════════════════════════════════════════════
    const aiBtn = page.locator('[data-testid="topbar-ai-btn"]').first();
    await aiBtn.waitFor({ state: "visible", timeout: 10_000 });
    const assistantDrawer = page.locator('[data-testid="assistant-drawer"]').first();
    if (!(await assistantDrawer.isVisible().catch(() => false))) {
      await watchdog.clickAndVerifyReaction(aiBtn, {
        label: "s03-open-assistant-drawer",
        timeoutMs: 10_000,
        verify: async () => assistantDrawer.isVisible().catch(() => false),
      });
    }

    await page
      .locator('[data-testid="assistant-no-graph-callout"][data-mode="workspace-code"]')
      .first()
      .waitFor({ state: "visible", timeout: 10_000 });

    // Enqueue a deterministic streamed reply containing a clickable `path:line` reference
    stub.enqueue({
      kind: "openai_chat_stream",
      model: modelId,
      chunks: [
        "Graphless workspace assistant online! ",
        "Please inspect ",
        "`src/sample.ts:2`",
        " — GRAPHLESS_REPLY_OK.",
      ],
      chunkDelayMs: 5,
    });

    const composer = assistantDrawer.locator(".assistant-composer textarea").first();
    await composer.waitFor({ state: "visible", timeout: 8_000 });
    await composer.fill("Summarize src/sample.ts in graphless workspace mode");
    await page.locator('[data-testid="assistant-send-btn"]').first().click();

    await page.waitForFunction(
      () =>
        Boolean(
          (globalThis as Record<string, any>).document
            .querySelector('[data-testid="assistant-drawer"]')
            ?.textContent?.includes("GRAPHLESS_REPLY_OK"),
        ),
      { timeout: 25_000 },
    );
    assert.ok(stub.requests.length >= 1, `期望本地 FaultStubServer 收到 >=1 次真实请求，实得 ${stub.requests.length}`);
    notes.push(`graphless-chat=OK stubRequests=${stub.requests.length}`);

    // ═══════════════════════════════════════════════════════════════════════
    // 2. CLICKABLE `path:line` LINK JUMPING TO EDITOR + `@` MENTION AUTOCOMPLETE
    // ═══════════════════════════════════════════════════════════════════════
    const fileRefLink = assistantDrawer
      .locator('[data-testid="chat-file-ref-link"]', { hasText: "src/sample.ts:2" })
      .first();
    await fileRefLink.waitFor({ state: "visible", timeout: 10_000 });
    await fileRefLink.click();

    const sampleTabId = "editor:file:workspace:src/sample.ts";
    await page.locator(`[data-testid="editor-doc-tab-${sampleTabId}"]`).first().waitFor({ state: "visible", timeout: 12_000 });
    await page
      .locator('[data-testid="ide-code-document-surface"][data-file-path="src/sample.ts"]')
      .first()
      .waitFor({ state: "visible", timeout: 12_000 });
    notes.push("path-line-jump-to-editor=OK");

    // `@` mention autocomplete (`@file`): focus composer, type `@sam`, select `sample.ts`
    await composer.click();
    await composer.fill("");
    await composer.type("@sam", { delay: 15 });
    const mentionPopover = page.locator('[data-testid="assistant-mention-popover"]').first();
    await mentionPopover.waitFor({ state: "visible", timeout: 10_000 });
    const sampleMentionItem = mentionPopover
      .locator('[data-testid^="assistant-mention-item-"]', { hasText: "sample.ts" })
      .first();
    await sampleMentionItem.waitFor({ state: "visible", timeout: 8_000 });
    await sampleMentionItem.dispatchEvent("mousedown");

    const afterMentionVal = await composer.inputValue();
    assert.ok(
      afterMentionVal.includes("sample.ts"),
      `选中 @mention 后输入框应包含 sample.ts，实得="${afterMentionVal}"`,
    );
    await page.locator(".composer-inline-attachments .ctx-pill", { hasText: "sample.ts" }).first().waitFor({
      state: "visible",
      timeout: 6_000,
    });
    // Clean up composer & manual ref before subsequent tests
    await composer.fill("");
    const removeRefBtn = page.locator(".composer-inline-attachments .ctx-pill button").first();
    if (await removeRefBtn.isVisible().catch(() => false)) {
      await removeRefBtn.click();
    }
    notes.push("at-mention-file=OK");

    // ═══════════════════════════════════════════════════════════════════════
    // 3. CONTEXT & PROMPTS 3-TIER SUMMARY + FROSTED MODAL FORMS + SUBAGENT CREATE
    // ═══════════════════════════════════════════════════════════════════════
    await page.locator('[data-testid="dock-tab-context"]').first().click();
    const controlPanel = page.locator('[data-testid="assistant-control-panel"]').first();
    await controlPanel.waitFor({ state: "visible", timeout: 10_000 });

    // 3a. Subagents tab: create a custom readonly foreground-enabled subagent via frosted modal
    const subagentsTab = page.locator('[data-testid="assistant-ctrl-tab-subagents"]').first();
    await subagentsTab.waitFor({ state: "visible", timeout: 6_000 });
    await subagentsTab.click();
    await page.locator('[data-testid="subagent-create-btn"]').first().click();
    const subagentModal = page.locator('[data-testid="subagent-editor-modal"]').first();
    await subagentModal.waitFor({ state: "visible", timeout: 8_000 });
    await subagentModal.locator('[data-testid="subagent-draft-name"]').first().fill("tb-verifier");
    // Switch tool profile to `readonly` and allow foreground selection so we verify 0ms Foreground Picker sync (Bug #3)
    await subagentModal.locator('[data-testid="subagent-draft-profile"]').first().click();
    await page.locator('[role="option"]', { hasText: /只读探索|Read-only Explore/i }).first().click();
    const allowFgCheckbox = subagentModal.locator('.subagent-inline-check input[type="checkbox"]').first();
    await allowFgCheckbox.waitFor({ state: "visible", timeout: 5_000 });
    if (!(await allowFgCheckbox.isChecked())) await allowFgCheckbox.check();
    await subagentModal.locator('[data-testid="subagent-draft-desc"]').first().fill("Testbed verification specialist");
    await subagentModal
      .locator('[data-testid="subagent-draft-prompt"]')
      .first()
      .fill("Verify workspace invariants and report concise diffs.");
    await subagentModal.locator('[data-testid="subagent-save-btn"]').first().click();
    await subagentModal.waitFor({ state: "hidden", timeout: 8_000 });

    await page
      .locator('[data-testid="subagent-custom-section"]', { hasText: "tb-verifier" })
      .first()
      .waitFor({ state: "visible", timeout: 8_000 });

    // Bug #3: Confirm cached GET /api/assistant/agents responds fast after warm probe & persists tb-verifier
    const warmRes = await fetch(`${daemon.baseUrl}/api/assistant/agents`, { headers: apiHeaders });
    assert.equal(warmRes.status, 200);
    const cachedT0 = performance.now();
    const agentsRes = await fetch(`${daemon.baseUrl}/api/assistant/agents`, { headers: apiHeaders });
    const cachedMs = performance.now() - cachedT0;
    assert.equal(agentsRes.status, 200);
    assert.ok(cachedMs < 250, `[Bug #3] 预热后的 GET /api/assistant/agents 应走 45s 探针缓存快速返回 (<250ms)，实得 ${Math.round(cachedMs)}ms`);
    const agentsJson = (await agentsRes.json()) as { assistantAgents: Array<{ id: string; name: string }> };
    const createdVerifier = agentsJson.assistantAgents.find((a) => a.name === "tb-verifier");
    assert.ok(
      createdVerifier,
      "新建自定义子智能体 tb-verifier 应持久化至 Daemon /api/assistant/agents",
    );
    notes.push(`agents-cache-ms=${Math.round(cachedMs)}`);

    // 3b. Context & Prompts tab: verify 3-tier summary + edit L1 system prompt + pin context
    const ctxTab = page.locator('[data-testid="assistant-ctrl-tab-context"]').first();
    await ctxTab.click();
    await page.locator('[data-testid="assistant-context-studio"]').first().waitFor({ state: "visible", timeout: 8_000 });
    await page.locator('[data-testid="ctx-overview-section"]').first().waitFor({ state: "visible", timeout: 6_000 });
    await page.locator('[data-testid="ctx-main-prompt-section"]').first().waitFor({ state: "visible", timeout: 6_000 });
    await page.locator('[data-testid="ctx-memory-section"]').first().waitFor({ state: "visible", timeout: 8_000 });

    // Open L1 workspace system prompt modal & save
    await page.locator('[data-testid="ctx-main-prompt-edit-btn"]').first().click();
    const mainPromptModal = page.locator('[data-testid="ctx-main-prompt-modal"]').first();
    await mainPromptModal.waitFor({ state: "visible", timeout: 8_000 });
    await mainPromptModal
      .locator('[data-testid="ctx-main-prompt-textarea"]')
      .first()
      .fill("TB_CUSTOM_L1_PROMPT: Always cite exact file paths.");
    await mainPromptModal.locator('[data-testid="ctx-main-prompt-save-btn"]').first().click();
    await mainPromptModal.waitFor({ state: "hidden", timeout: 8_000 });
    await page
      .locator('[data-testid="ctx-main-prompt-section"]', { hasText: "TB_CUSTOM_L1_PROMPT" })
      .first()
      .waitFor({ state: "visible", timeout: 8_000 });

    // Open Pin Context modal & add persistent pin
    await page.locator('[data-testid="ctx-pin-open-btn"]').first().click();
    const pinModal = page.locator('[data-testid="ctx-pin-modal"]').first();
    await pinModal.waitFor({ state: "visible", timeout: 8_000 });
    await pinModal.locator('[data-testid="ctx-pin-label-input"]').first().fill("TB_PIN_RULE");
    await pinModal
      .locator('[data-testid="ctx-pin-value-input"]')
      .first()
      .fill("Never call external LLM APIs during testbed runs.");
    await pinModal.locator('[data-testid="ctx-pin-add-btn"]').first().click();
    await pinModal.waitFor({ state: "hidden", timeout: 8_000 });
    await page
      .locator('[data-testid="ctx-pinned-section"]', { hasText: "TB_PIN_RULE" })
      .first()
      .waitFor({ state: "visible", timeout: 8_000 });
    notes.push("context-3tier-modals-and-subagent=OK");

    // Switch back to AI Assistant tab (scoped inside visible controlPanel, since AssistantDrawer keeps a hidden copy mounted)
    await controlPanel.locator('[data-testid="dock-tab-assistant"]').first().click();
    await assistantDrawer.waitFor({ state: "visible", timeout: 8_000 });

    // Bug #3: Verify newly created readonly foreground subagent `tb-verifier` immediately synced to Foreground Agent Picker!
    await page.locator('[data-testid="assistant-foreground-agent-btn"]').first().click();
    const fgPopover = page.locator('[data-testid="assistant-foreground-agent-popover"]').first();
    await fgPopover.waitFor({ state: "visible", timeout: 5_000 });
    await fgPopover
      .locator(`[data-testid="fg-agent-opt-${createdVerifier.id}"]`, { hasText: "tb-verifier" })
      .first()
      .waitFor({ state: "visible", timeout: 2_000 });
    await fgPopover.locator('button[aria-label="关闭"], button[aria-label="Close"]').first().click();
    await fgPopover.waitFor({ state: "hidden", timeout: 5_000 });
    notes.push("fg-agent-instant-sync=OK");

    // ═══════════════════════════════════════════════════════════════════════
    // 4. `/` SLASH COMMAND PALETTE + CUSTOM `.calcite/commands/tb-audit.md` + FULL `/custom-r3` CRUD
    // ═══════════════════════════════════════════════════════════════════════
    await composer.click();
    await composer.fill("");
    await composer.type("/", { delay: 15 });
    const slashPopover = page.locator('[data-testid="assistant-slash-popover"]').first();
    await slashPopover.waitFor({ state: "visible", timeout: 8_000 });

    // Verify core built-in commands in palette
    for (const cmdName of ["goal", "plan", "team", "mission", "compact", "checkpoint", "review", "fix"]) {
      await slashPopover
        .locator(`[data-testid="assistant-slash-item-${cmdName}"]`)
        .first()
        .waitFor({ state: "visible", timeout: 5_000 });
    }

    // Create custom skill `tb-audit` via frosted UI modal (`assistant-slash-new-btn`)
    await slashPopover.locator('[data-testid="assistant-slash-new-btn"]').first().dispatchEvent("mousedown");
    const customSlashModal = page.locator('[data-testid="assistant-custom-slash-modal"]').first();
    await customSlashModal.waitFor({ state: "visible", timeout: 8_000 });
    await customSlashModal.locator('[data-testid="custom-slash-name-input"]').first().fill("tb-audit");
    await customSlashModal.locator('[data-testid="custom-slash-desc-input"]').first().fill("Automated workspace audit");
    await customSlashModal
      .locator('[data-testid="custom-slash-body-input"]')
      .first()
      .fill("Audit {{args}} and verify all invariants.");
    await customSlashModal.locator('[data-testid="custom-slash-save-btn"]').first().click();
    await customSlashModal.waitFor({ state: "hidden", timeout: 8_000 });

    // Verify real `.calcite/commands/tb-audit.md` exists on disk
    const customSkillFile = join(ws, ".calcite", "commands", "tb-audit.md");
    await waitForDiskContent(
      customSkillFile,
      (s) => s.includes("Audit {{args}} and verify all invariants."),
      "custom-slash-skill-file",
    );

    // Re-open `/` menu with `/tb-` and confirm `tb-audit` appears & inserts cleanly
    await composer.click();
    await composer.fill("");
    await composer.type("/tb-", { delay: 15 });
    await slashPopover.waitFor({ state: "visible", timeout: 6_000 });
    const customSkillItem = slashPopover.locator('[data-testid="assistant-slash-item-tb-audit"]').first();
    await customSkillItem.waitFor({ state: "visible", timeout: 6_000 });
    await customSkillItem.dispatchEvent("mousedown");
    assert.equal(await composer.inputValue(), "/tb-audit ", "选择自定义技能应插入 /tb-audit ");

    // Feature A: Full Custom `/skill` CRUD flow (`/custom-r3`: Create -> Edit -> Source -> Delete)
    await composer.fill("");
    await composer.type("/", { delay: 15 });
    await slashPopover.waitFor({ state: "visible", timeout: 6_000 });
    await slashPopover.locator('[data-testid="assistant-slash-new-btn"]').first().dispatchEvent("mousedown");
    await customSlashModal.waitFor({ state: "visible", timeout: 8_000 });
    await customSlashModal.locator('[data-testid="custom-slash-name-input"]').first().fill("custom-r3");
    await customSlashModal.locator('[data-testid="custom-slash-desc-input"]').first().fill("R3 initial skill desc");
    await customSlashModal.locator('[data-testid="custom-slash-body-input"]').first().fill("Execute R3 verification on {{args}}.");
    await customSlashModal.locator('[data-testid="custom-slash-save-btn"]').first().click();
    await customSlashModal.waitFor({ state: "hidden", timeout: 8_000 });
    const customR3File = join(ws, ".calcite", "commands", "custom-r3.md");
    await waitForDiskContent(customR3File, (s) => s.includes("R3 initial skill desc"), "custom-r3-created");

    // Edit `/custom-r3` via `assistant-slash-edit-custom-r3` and save updated description
    await composer.click();
    await composer.fill("");
    await composer.type("/custom-r3", { delay: 15 });
    await slashPopover.waitFor({ state: "visible", timeout: 6_000 });
    await slashPopover.locator('[data-testid="assistant-slash-edit-custom-r3"]').first().dispatchEvent("mousedown");
    await customSlashModal.waitFor({ state: "visible", timeout: 8_000 });
    await customSlashModal.locator('[data-testid="custom-slash-desc-input"]').first().fill("R3 UPDATED skill desc");
    await customSlashModal.locator('[data-testid="custom-slash-save-btn"]').first().click();
    await customSlashModal.waitFor({ state: "hidden", timeout: 8_000 });
    await waitForDiskContent(customR3File, (s) => s.includes("R3 UPDATED skill desc"), "custom-r3-edited");

    // Inspect `.md` Source via `assistant-slash-source-custom-r3`
    await composer.click();
    await composer.fill("");
    await composer.type("/custom-r3", { delay: 15 });
    await slashPopover.waitFor({ state: "visible", timeout: 6_000 });
    await slashPopover.locator('[data-testid="assistant-slash-source-custom-r3"]').first().dispatchEvent("mousedown");
    await customSlashModal.waitFor({ state: "visible", timeout: 8_000 });
    const sourcePreview = customSlashModal.locator('[data-testid="custom-slash-source-preview"]').first();
    await sourcePreview.waitFor({ state: "visible", timeout: 6_000 });
    const sourceText = (await sourcePreview.textContent()) ?? "";
    assert.ok(sourceText.includes("R3 UPDATED skill desc"), `源码预览应包含更新后的描述，实得: ${sourceText}`);
    assert.ok(sourceText.includes("Execute R3 verification on {{args}}."), `源码预览应包含模板正文，实得: ${sourceText}`);
    await page.keyboard.press("Escape");
    await customSlashModal.waitFor({ state: "hidden", timeout: 6_000 });

    // Delete `/custom-r3` via `assistant-slash-delete-custom-r3` + ConfirmDialog and verify removal
    await composer.click();
    await composer.fill("");
    await composer.type("/custom-r3", { delay: 15 });
    await slashPopover.waitFor({ state: "visible", timeout: 6_000 });
    await slashPopover.locator('[data-testid="assistant-slash-delete-custom-r3"]').first().dispatchEvent("mousedown");
    const delSkillDialog = page.locator('[data-testid="confirm-dialog"]').first();
    await delSkillDialog.waitFor({ state: "visible", timeout: 8_000 });
    await delSkillDialog.locator('[data-testid="confirm-dialog-confirm"]').first().click();
    await delSkillDialog.waitFor({ state: "hidden", timeout: 8_000 });
    const delDeadline = Date.now() + 8_000;
    while (Date.now() < delDeadline && existsSync(customR3File)) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(existsSync(customR3File), false, "删除自定义技能后 .calcite/commands/custom-r3.md 必须从磁盘移除");
    await composer.click();
    await composer.fill("");
    await composer.type("/custom-r3", { delay: 15 });
    await slashPopover.waitFor({ state: "visible", timeout: 6_000 });
    assert.equal(
      await slashPopover.locator('[data-testid="assistant-slash-item-custom-r3"]').count(),
      0,
      "删除后 `/` 菜单不得再显示 /custom-r3",
    );
    await composer.fill("");
    notes.push("slash-palette-and-custom-skill-crud=OK");

    // ═══════════════════════════════════════════════════════════════════════
    // 5. `/goal` AUTONOMOUS LOOP + `AssistantGoalStrip` PAUSE / RESUME / CLEAR
    // ═══════════════════════════════════════════════════════════════════════
    // Round 1: call `update_goal_checklist` (1 done, 1 in_progress), then finish Round 1 text;
    // Round 2 (auto continuation): delay 5s so UI polls `running` state & shows `goal-pause-btn`.
    stub.enqueue({
      kind: "openai_chat_tool_calls_stream",
      model: modelId,
      toolCalls: [
        {
          id: "call_goal_r1",
          name: "update_goal_checklist",
          arguments: {
            steps: [
              { id: "step-1", title: "Inspect src/sample.ts", status: "done", note: "Read OK" },
              { id: "step-2", title: "Verify final output", status: "in_progress" },
            ],
            complete: false,
            summary: "Round 1 completed step 1.",
          },
        },
      ],
    });
    stub.enqueue({
      kind: "openai_chat_stream",
      model: modelId,
      chunks: ["Round 1 checklist registered; continuing to step 2."],
      chunkDelayMs: 5,
    });
    stub.enqueue({
      kind: "openai_chat_stream",
      model: modelId,
      initialDelayMs: 5_000,
      chunks: ["Still checking step 2..."],
      chunkDelayMs: 10,
    });

    await composer.fill("/goal Verify sample workspace invariants --max-rounds=2");
    await page.locator('[data-testid="assistant-send-btn"]').first().click();

    const goalStrip = page.locator('[data-testid="assistant-goal-strip"]').first();
    await goalStrip.waitFor({ state: "visible", timeout: 15_000 });
    await page.locator('[data-testid="assistant-goal-steps"]').first().waitFor({ state: "visible", timeout: 10_000 });
    const pauseBtn = page.locator('[data-testid="goal-pause-btn"]').first();
    await pauseBtn.waitFor({ state: "visible", timeout: 10_000 });

    // Click Pause while running -> transitions to paused & surfaces Resume button
    await pauseBtn.click();
    const resumeBtn = page.locator('[data-testid="goal-resume-btn"]').first();
    await resumeBtn.waitFor({ state: "visible", timeout: 10_000 });
    await page.waitForFunction(
      () => {
        const b = (globalThis as Record<string, any>).document.querySelector('[data-testid="goal-resume-btn"]');
        return Boolean(b && !b.disabled);
      },
      { timeout: 15_000 },
    );

    // Enqueue completion calls for Resume turn
    stub.enqueue({
      kind: "openai_chat_tool_calls_stream",
      model: modelId,
      toolCalls: [
        {
          id: "call_goal_resume_done",
          name: "update_goal_checklist",
          arguments: {
            steps: [
              { id: "step-1", title: "Inspect src/sample.ts", status: "done", note: "Read OK" },
              { id: "step-2", title: "Verify final output", status: "done", note: "All checks green" },
            ],
            complete: true,
            summary: "Goal completed cleanly.",
          },
        },
      ],
    });
    stub.enqueue({
      kind: "openai_chat_stream",
      model: modelId,
      chunks: ["Goal verified and complete! [GOAL_COMPLETE]"],
      chunkDelayMs: 5,
    });

    await resumeBtn.click();
    await page.waitForFunction(
      () =>
        Boolean(
          (globalThis as Record<string, any>).document
            .querySelector('[data-testid="assistant-goal-strip"]')
            ?.className?.includes("is-completed"),
        ),
      { timeout: 25_000 },
    );

    // Clear goal strip (strict real user click — must NOT be occluded by floating HUD pill!)
    const clearGoalBtn = page.locator('[data-testid="goal-clear-btn"]').first();
    try {
      await clearGoalBtn.click({ timeout: 4_000 });
      await goalStrip.waitFor({ state: "hidden", timeout: 8_000 });
      notes.push("goal-loop-pause-resume-clear=OK");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      uiProductBugs.push(`UI-OCCLUSION [goal-clear-btn]: ${msg.split("\n").slice(0, 6).join(" | ")}`);
      notes.push("goal-clear-btn-occluded=BUG");
      // Dismiss via DOM click only so Steps 6 & 7 still execute and verify remaining selectors/flows
      await clearGoalBtn.evaluate((el) => (el as unknown as { click(): void }).click());
      await goalStrip.waitFor({ state: "hidden", timeout: 8_000 });
    }

    // ═══════════════════════════════════════════════════════════════════════
    // 6. PRE-WRITE `FileCheckpointStore` VIA BUILDER SUBAGENT + 1-CLICK REVERT
    // ═══════════════════════════════════════════════════════════════════════
    // `/fix` automatically activates `subagent_team` tool group.
    // Main Assistant calls `spawn_subagent(builtin:builder)` -> Builder calls `subagent_edit_file`
    // (which triggers `FileCheckpointStore.captureBeforeWrite` BEFORE mutating `src/sample.ts` on disk!).
    stub.enqueue({
      kind: "openai_chat_tool_calls_stream",
      model: modelId,
      toolCalls: [
        {
          id: "call_spawn_builder",
          name: "spawn_subagent",
          arguments: {
            agentId: "builtin:builder",
            task: "Replace Hello with MUTATED_BY_BUILDER in src/sample.ts",
          },
        },
      ],
    });
    stub.enqueue({
      kind: "openai_chat_tool_calls_stream",
      model: modelId,
      toolCalls: [
        {
          id: "call_builder_edit",
          name: "subagent_edit_file",
          arguments: {
            path: "src/sample.ts",
            target: 'const prefix = "Hello";',
            replacement: 'const prefix = "MUTATED_BY_BUILDER";',
          },
        },
      ],
    });
    stub.enqueue({
      kind: "openai_chat_stream",
      model: modelId,
      chunks: ["Builder edited src/sample.ts cleanly."],
      chunkDelayMs: 5,
    });
    stub.enqueue({
      kind: "openai_chat_stream",
      model: modelId,
      chunks: ["BUILDER_CHECKPOINT_READY: updated src/sample.ts via Builder."],
      chunkDelayMs: 5,
    });

    await composer.fill("/fix update greeting prefix in src/sample.ts");
    await page.locator('[data-testid="assistant-send-btn"]').first().click();

    await page.waitForFunction(
      () =>
        Boolean(
          (globalThis as Record<string, any>).document
            .querySelector('[data-testid="assistant-drawer"]')
            ?.textContent?.includes("BUILDER_CHECKPOINT_READY"),
        ),
      { timeout: 30_000 },
    );

    // Verify file was ACTUALLY mutated on disk by the Builder subagent
    await waitForDiskContent(
      sampleFilePath,
      (s) => s.includes("MUTATED_BY_BUILDER"),
      "builder-mutated-sample",
    );

    // Verify real checkpoint persisted on Daemon `/api/assistant/checkpoints`
    const ckptRes = await fetch(`${daemon.baseUrl}/api/assistant/checkpoints`, { headers: apiHeaders });
    assert.equal(ckptRes.status, 200);
    const ckptJson = (await ckptRes.json()) as {
      checkpoints: Array<{ checkpointId: string; files: string[] }>;
    };
    const sampleCkpt = ckptJson.checkpoints.find((c) => c.files.includes("src/sample.ts"));
    assert.ok(sampleCkpt, `应生成包含 src/sample.ts 的真实回滚点，实得: ${JSON.stringify(ckptJson.checkpoints)}`);

    // Open `AssistantCheckpointBar` via `/checkpoint` slash command and trigger 1-click Revert!
    await composer.fill("/checkpoint");
    await page.locator('[data-testid="assistant-send-btn"]').first().click();

    const checkpointBar = page.locator('[data-testid="assistant-checkpoint-bar"]').first();
    await checkpointBar.waitFor({ state: "visible", timeout: 10_000 });
    const revertBtn = checkpointBar
      .locator(`[data-testid="checkpoint-revert-btn-${sampleCkpt.checkpointId}"]`)
      .first();
    await revertBtn.waitFor({ state: "visible", timeout: 8_000 });
    await revertBtn.click();

    // Confirm inside `ConfirmDialog` -> fires `POST /api/assistant/checkpoints/revert`
    const confirmDialog = page.locator('[data-testid="confirm-dialog"]').first();
    await confirmDialog.waitFor({ state: "visible", timeout: 8_000 });
    await confirmDialog.locator('[data-testid="confirm-dialog-confirm"]').first().click();
    await confirmDialog.waitFor({ state: "hidden", timeout: 10_000 });

    // Assert EXACT original file bytes restored on disk!
    const restoredBytes = await waitForDiskContent(
      sampleFilePath,
      (s) => s === origSampleBytes,
      "checkpoint-revert-exact-bytes",
    );
    assert.equal(restoredBytes, origSampleBytes, "一键撤回后磁盘字节必须与修改前逐字节完全一致");
    notes.push(`file-checkpoint-revert=OK ckptId=${sampleCkpt.checkpointId}`);

    // Verify CheckpointBar close button is clickable (not occluded by floating HUD pill!)
    const closeCkptBtn = checkpointBar.locator('button[aria-label="关闭回滚点"], button[aria-label="Close"]').first();
    try {
      await closeCkptBtn.click({ timeout: 3_000 });
      await checkpointBar.waitFor({ state: "hidden", timeout: 6_000 });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      uiProductBugs.push(`UI-OCCLUSION [assistant-checkpoint-bar close-btn]: ${msg.split("\n").slice(0, 6).join(" | ")}`);
      notes.push("checkpoint-bar-close-occluded=BUG");
      await closeCkptBtn.evaluate((el) => (el as unknown as { click(): void }).click());
      await checkpointBar.waitFor({ state: "hidden", timeout: 6_000 });
    }

    // ═══════════════════════════════════════════════════════════════════════
    // 7. `/mission` ESCALATION CHECK (GRAPHLESS GUARDRAIL + REAL GOVERNANCE ORDER)
    // ═══════════════════════════════════════════════════════════════════════
    // 7a. In graphless mode, `/mission` must fail safely with a warning (no crash, no HTTP 500)
    await composer.fill("/mission Escalate while graphless");
    await page.locator('[data-testid="assistant-send-btn"]').first().click();
    await page.waitForTimeout(400);

    // 7b. Seed a real graph & reload, open the graph tab so `hasActiveGraph === true`, then run `/mission` -> real `governance.start`!
    const seededGraph = await seedScriptOnlyGraph(daemon, {
      graphId: "tb-g03-mission-host",
      name: "Suite 03 Mission Host",
    });

    await watchdog.reloadAndVerify("global-03-reload-for-mission", async () => {
      await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
    });

    const canvasTab = page.locator(`[data-testid="wb-tab-canvas:${seededGraph.graphId}"]`).first();
    if (await canvasTab.isVisible().catch(() => false)) {
      await canvasTab.click();
    } else {
      const projRailBtn = page.locator('[data-testid="left-rail-workspace"]').first();
      await projRailBtn.waitFor({ state: "visible", timeout: 8_000 });
      if ((await projRailBtn.getAttribute("aria-pressed")) !== "true") {
        await projRailBtn.click();
      }
      const graphSidebarItem = page.locator(`[data-testid="sidebar-graph-item-${seededGraph.graphId}"]`).first();
      await graphSidebarItem.waitFor({ state: "visible", timeout: 12_000 });
      await graphSidebarItem.click();
    }
    await page.locator('[data-testid="flow-canvas"]').first().waitFor({ state: "visible", timeout: 20_000 });

    if (!(await assistantDrawer.isVisible().catch(() => false))) {
      await aiBtn.click();
      await assistantDrawer.waitFor({ state: "visible", timeout: 10_000 });
    }
    const composerAfterReload = assistantDrawer.locator(".assistant-composer textarea").first();
    await composerAfterReload.waitFor({ state: "visible", timeout: 8_000 });
    await composerAfterReload.fill("/mission Audit pipeline architecture and verify outputs");
    await page.locator('[data-testid="assistant-send-btn"]').first().click();

    // Verify a real governance order was created on Daemon!
    const govDeadline = Date.now() + 15_000;
    let govOrderCount = 0;
    while (Date.now() < govDeadline) {
      const govView = await daemon
        .rpc<{ orders?: Record<string, unknown> | unknown[]; rootOrders?: unknown[] }>("governance.view", {
          rootGraphId: seededGraph.graphId,
          branchId: "main",
        })
        .catch(() => null);
      if (govView) {
        const orders = govView.orders;
        govOrderCount = Array.isArray(orders)
          ? orders.length
          : orders && typeof orders === "object"
            ? Object.keys(orders).length
            : (govView.rootOrders?.length ?? 0);
        if (govOrderCount >= 1) break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    if (govOrderCount >= 1) {
      notes.push(`mission-escalation=OK orders=${govOrderCount}`);
    } else {
      uiProductBugs.push(
        `MISSION-ESCALATION [/mission -> governance.start]: expected >=1 real governance order for ${seededGraph.graphId}, got 0 (check governance.start policy/threadId payload)`,
      );
      notes.push("mission-escalation=BUG orders=0");
    }

    // ═══════════════════════════════════════════════════════════════════════
    // 8. PROJECT VAULT `.calcite/*` GUARD (Bug #2), 1-CLICK WIKILINK CREATE & OUTLINE JUMP (Feature B)
    // ═══════════════════════════════════════════════════════════════════════
    // Close assistant drawer so Vault workspace has full horizontal room for sidebar + editor + inspector
    if (await assistantDrawer.isVisible().catch(() => false)) {
      await aiBtn.click();
      await assistantDrawer.waitFor({ state: "hidden", timeout: 8_000 }).catch(() => {});
    }
    await page.locator('[data-testid="wb-tab-add-btn"]').first().click();
    await page.locator('[data-testid="wb-tab-add-data-knowledge"]').first().click();
    await page.locator('[data-testid="dkh-tab-vault"]').first().waitFor({ state: "visible", timeout: 10_000 });
    await page.locator('[data-testid="dkh-tab-vault"]').first().click();
    await page.locator('[data-testid="vault-workspace-shell"]').first().waitFor({ state: "visible", timeout: 10_000 });

    // Bug #2: Clicking `.calcite/environment.md` in Project Vault hides `vault-open-editor-btn`
    const envProjectItem = page.locator('[data-testid="vault-project-file-project-environment-md"]').first();
    await envProjectItem.waitFor({ state: "visible", timeout: 10_000 });
    await envProjectItem.click();
    await page.locator('[data-testid="vault-active-file-title"]').first().waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(
      await page.locator('[data-testid="vault-open-editor-btn"]').count(),
      0,
      "[Bug #2] .calcite/* 项目记忆文件不得渲染 vault-open-editor-btn",
    );

    // Feature B: Create a Vault note with multiple headings + unresolved [[wikilink]], verify Outline jump & 1-click note creation
    await page.locator('[data-testid="vault-new-file-btn"]').first().click();
    await page.locator('[data-testid="vault-create-path-input"]').first().fill("r3-hub.md");
    await page.locator('[data-testid="vault-create-submit-btn"]').first().click();
    await page.waitForFunction(
      () => {
        const crumb = (globalThis as Record<string, any>).document.querySelector(".vault-crumb-path");
        const title = (globalThis as Record<string, any>).document.querySelector('[data-testid="vault-active-file-title"]');
        const text = `${crumb?.textContent ?? ""} ${title?.textContent ?? ""}`;
        return text.includes("r3-hub.md");
      },
      { timeout: 10_000 },
    );
    const vaultMdEditor = page.locator('[data-testid="vault-md-editor"]').first();
    await vaultMdEditor.waitFor({ state: "visible", timeout: 10_000 });
    const hubMarkdown = [
      "# Round 3 Hub",
      "",
      "Unresolved link: [[r3-created-in-one-click]]",
      "",
      "## Alpha Overview",
      "",
      "Alpha content.",
      "",
      "## Beta Target Section",
      "",
      "Beta details.",
      "",
    ].join("\n");
    await vaultMdEditor.fill(hubMarkdown);
    await page.locator('[data-testid="vault-save-btn"]').first().click();
    await page.waitForFunction(
      () => {
        const b = (globalThis as Record<string, any>).document.querySelector('[data-testid="vault-save-btn"]');
        return Boolean(b && b.disabled);
      },
      { timeout: 10_000 },
    );

    // Click Vault Outline heading (`vault-outline-item-*`) for `Beta Target Section` and verify clean editor jump
    const outlinePanel = page.locator('[data-testid="vault-outline-panel"]').first();
    await outlinePanel.waitFor({ state: "visible", timeout: 10_000 });
    const betaOutlineBtn = outlinePanel.locator('[data-testid^="vault-outline-item-"]', { hasText: "Beta Target Section" }).first();
    await betaOutlineBtn.waitFor({ state: "visible", timeout: 8_000 });
    await betaOutlineBtn.click();
    const selectedLineText = await vaultMdEditor.evaluate((el) => {
      const ta = el as unknown as { value: string; selectionStart: number; selectionEnd: number };
      return ta.value.slice(ta.selectionStart, ta.selectionEnd);
    });
    assert.ok(
      selectedLineText.includes("Beta Target Section"),
      `[Feature B] 点击大纲标题应选中并跳转至对应标题行，实得选区="${selectedLineText}"`,
    );

    // Click unresolved [[r3-created-in-one-click]] pill -> creates & opens note in 1 click!
    const unresolvedLink = page.locator('[data-testid="vault-wikilink-r3-created-in-one-click"]').first();
    await unresolvedLink.waitFor({ state: "visible", timeout: 8_000 });
    await unresolvedLink.click();
    await page.waitForFunction(
      () => {
        const crumb = (globalThis as Record<string, any>).document.querySelector(".vault-crumb-path");
        return Boolean(crumb && String(crumb.textContent ?? "").includes("r3-created-in-one-click.md"));
      },
      { timeout: 12_000 },
    );
    assert.ok(
      (await vaultMdEditor.inputValue()).includes("# r3-created-in-one-click"),
      "[Feature B] 一键创建后的笔记应自动填入 # 标题模板",
    );
    const vaultTreeAfter = await daemon.rpc<{ files?: Array<{ path: string }> }>("vault.tree", {});
    assert.ok(
      (vaultTreeAfter.files ?? []).some((f) => f.path === "r3-created-in-one-click.md"),
      "[Feature B] daemon vault.tree 应持久化新创建的 r3-created-in-one-click.md",
    );
    notes.push("vault-calcite-guard-outline-and-wikilink-create=OK");

    // Final TB-01..TB-04 watchdog gate & UI/RPC product bug gate
    const summaryViolations = watchdog.getSummary().violations;
    if (uiProductBugs.length > 0 && summaryViolations.length > 0) {
      assert.fail(
        `Suite 03 发现真实产品缺陷 (${uiProductBugs.length} 项交互/功能缺陷 + ${summaryViolations.length} 项 TB-01..04 违规):\n` +
          `[Functional/UI Bugs]\n- ${uiProductBugs.join("\n- ")}\n` +
          `[Watchdog Violations]\n- ${summaryViolations.map((v) => `${v.detector} ${v.kind}: ${v.message}`).join("\n- ")}`,
      );
    }
    await watchdog.assertClean({ label: "global-03-ai-assistant-final" });
    assert.equal(
      uiProductBugs.length,
      0,
      `检测到 ${uiProductBugs.length} 个真实产品 UI 遮挡/交互缺陷:\n- ${uiProductBugs.join("\n- ")}`,
    );
    passed = true;
  },
);
