/**
 * Cycle 1 · Track T03 — L3 Journey 03：数据与知识中心（Vault 文件柜 / 知识库 / 协作表）全链路真实 UI CRUD 与 F5 持久化验证。
 *
 * 验证链路：
 * 1. 启动隔离 Daemon（临时 --workspace 与 --agent-dir），注入宿主图；
 * 2. 打开真实浏览器 + `PageWatchdog`，通过顶栏 `+` 菜单打开「数据知识库」（`data-knowledge-hub`）；
 * 3. 创建 Vault 文件（`dkh-quick-new-vault` → `vault-create-path-input` → `vault-create-submit-btn` → 编辑内容 → `vault-save-btn`），
 *    验证文件柜计数徽章即时更新；
 * 4. 切至「知识库」（`dkh-tab-library`），创建知识专著（`kb-new-book-btn` → `kb-new-book-title` → `kb-new-book-submit`），
 *    断言书架列表即时展示且顶部 `dkh-tab-library` 计数徽章立即变为 `1`；
 * 5. 切至「协作表」（`dkh-tab-tables`），新建协同数据表（`collab-table-new-name` → `collab-table-create-btn`），
 *    断言新建表自动选中（无需手动点左侧项，`collab-table-add-row-btn` 立即可用！），点击新增一行并断言 `dkh-tab-tables` 计数徽章立即变为 `1`；
 * 6. TB-04 执行真实 `page.reload()` 硬刷新，断言全部 3 类资产（Vault 文件、知识专著、协同表与行数据）均在 UI DOM 中持久呈现。
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { seedScriptOnlyGraph } from "../../fixtures/seed-projects.ts";
import { startIsolatedDaemon } from "../../harness/daemon-sandbox.ts";
import { attachPageWatchdog, type PageWatchdog } from "../../harness/page-watchdog.ts";
import { DEFAULT_UI_DIST_DIR, launchTestbedBrowser, loadTestbedConfig } from "../../playwright.config.ts";
import { writeReleaseGateSummary } from "../../reporters/release-gate-summary.ts";

test(
  "L3 journeys/j03: Data & Knowledge Hub real CRUD (Vault file + Knowledge Book + Collab Table auto-select/row/badges) & F5 reload",
  { timeout: 120_000 },
  async (t) => {
    assert.ok(
      existsSync(`${DEFAULT_UI_DIST_DIR}/index.html`),
      `缺少已构建工作台产物：${DEFAULT_UI_DIST_DIR}/index.html`,
    );

    const startedAtIso = new Date().toISOString();
    const config = loadTestbedConfig({ runId: undefined });
    const daemon = await startIsolatedDaemon({ uiDistDir: DEFAULT_UI_DIST_DIR });
    let browserHandle: Awaited<ReturnType<typeof launchTestbedBrowser>> | undefined;
    let watchdog: PageWatchdog | undefined;
    let passed = false;
    const notes: string[] = [];

    t.after(async () => {
      let traces: string[] = [];
      try {
        if (!passed && browserHandle) {
          traces = await browserHandle.saveTraceOnFailure("j03-data-knowledge-crud");
        }
        if (watchdog) {
          writeReleaseGateSummary({
            runId: config.runId,
            runOutputDir: config.runOutputDir,
            suite: "journeys/j03-references-conflict-and-history",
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
        await daemon.stop();
      }
    });

    await seedScriptOnlyGraph(daemon, {
      graphId: "tb-j03-host",
      name: "J03 Data Knowledge Host",
    });

    browserHandle = await launchTestbedBrowser(config);
    notes.push(`browser=${browserHandle.browserLabel}`);
    const { page } = await browserHandle.newPage({ viewport: { width: 1440, height: 900 } });
    watchdog = attachPageWatchdog(page, { screenshotDir: config.runOutputDir });

    await page.goto(daemon.uiUrl, { waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
    await page.waitForLoadState("networkidle").catch(() => {});

    // 1. Open Data & Knowledge Hub via topbar '+' menu
    const tabAddBtn = page.locator('[data-testid="wb-tab-add-btn"]').first();
    await watchdog.clickAndVerifyReaction(tabAddBtn, {
      label: "j03-open-tab-add-menu",
      verify: async () => page.locator('[data-testid="wb-tab-add-data-knowledge"]').first().isVisible().catch(() => false),
    });
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="wb-tab-add-data-knowledge"]').first(), {
      label: "j03-open-data-knowledge-hub",
      timeoutMs: 12_000,
      verify: async () => page.locator('[data-testid="data-knowledge-hub"]').first().isVisible().catch(() => false),
    });

    const vaultFilePath = "tb-notes/release-checklist";
    const vaultBodyMarker = "# J03 Release Checklist\n- Deterministic persistence verified";
    const bookTitle = "J03 Operations Playbook";
    const tableName = "J03 Sprint Board";

    // 2. Create Vault file via UI & save content
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="dkh-quick-new-vault"]').first(), {
      label: "j03-open-vault-new-file",
      timeoutMs: 8_000,
      verify: async () => page.locator('[data-testid="vault-new-file-form"]').first().isVisible().catch(() => false),
    });
    await page.locator('[data-testid="vault-create-path-input"]').fill(vaultFilePath);
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="vault-create-submit-btn"]').first(), {
      label: "j03-create-vault-file",
      expectRpcMethod: "vault.write",
      timeoutMs: 10_000,
      verify: async () => page.locator('[data-testid="vault-md-editor"]').first().isVisible().catch(() => false),
    });
    await page.locator('[data-testid="vault-md-editor"]').fill(vaultBodyMarker);
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="vault-save-btn"]').first(), {
      label: "j03-save-vault-file",
      expectRpcMethod: "vault.write",
      timeoutMs: 10_000,
      verify: async () => {
        const disabled = await page.locator('[data-testid="vault-save-btn"]').first().isDisabled().catch(() => false);
        return disabled;
      },
    });
    // Wait for Vault tab count badge to reflect >= 1
    await page.waitForFunction(
      () => {
        const g = globalThis as Record<string, any>;
        const el = g.document.querySelector('[data-testid="dkh-tab-vault"]');
        return Boolean(el && /[1-9]\d*/.test(String(el.textContent ?? "")));
      },
      undefined,
      { timeout: 8_000 },
    );
    notes.push(`created vault file=${vaultFilePath} and verified dkh-tab-vault count badge`);

    // 3. Create Knowledge Book & assert immediate count badge update
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="dkh-tab-library"]').first(), {
      label: "j03-switch-to-knowledge-library",
      timeoutMs: 8_000,
      verify: async () => page.locator('[data-testid="knowledge-library-page"]').first().isVisible().catch(() => false),
    });
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="kb-new-book-btn"]').first(), {
      label: "j03-open-new-book-form",
      verify: async () => page.locator('[data-testid="kb-new-book-form"]').first().isVisible().catch(() => false),
    });
    await page.locator('[data-testid="kb-new-book-title"]').fill(bookTitle);
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="kb-new-book-submit"]').first(), {
      label: "j03-create-knowledge-book",
      expectRpcMethod: "knowledge.upsert_book",
      timeoutMs: 10_000,
      verify: async () => {
        const listText = await page.locator('[data-testid="kb-book-list"]').innerText().catch(() => "");
        return listText.includes(bookTitle);
      },
    });
    // Assert dkh-tab-library count badge updates immediately to 1
    await page.waitForFunction(
      () => {
        const g = globalThis as Record<string, any>;
        const el = g.document.querySelector('[data-testid="dkh-tab-library"]');
        return Boolean(el && /\b1\b/.test(String(el.textContent ?? "")));
      },
      undefined,
      { timeout: 8_000 },
    );
    notes.push(`created knowledge book="${bookTitle}" and verified immediate dkh-tab-library badge=1`);

    // 4. Create Collab Table -> verify auto-selection -> add row -> verify immediate count badge!
    const tablesTabLocator = page.locator('[data-testid="dkh-tab-tables"]').first();
    await watchdog.clickAndVerifyReaction(tablesTabLocator, {
      label: "j03-switch-to-collab-tables",
      timeoutMs: 8_000,
      verify: async () => page.locator('[data-testid="collab-table-modal"]').first().isVisible().catch(() => false),
    });
    const tablesCountBefore = Number((await tablesTabLocator.textContent().catch(() => ""))?.match(/\d+/)?.[0] ?? "0");
    await page.locator('[data-testid="collab-table-new-name"]').fill(tableName);
    const addRowBtn = page.locator('[data-testid="collab-table-add-row-btn"]').first();

    // TB-03 doubleClickReentryGuard: delay `collab_table.create` by 250ms & verify rapid double-click fires strictly 1 write RPC!
    let createTableRpcCount = 0;
    const createDelayRoute = async (route: Parameters<Parameters<typeof page.route>[1]>[0]): Promise<void> => {
      const req = route.request();
      if (req.method() === "POST") {
        try {
          const body = JSON.parse(req.postData() ?? "{}") as { method?: string };
          if (body.method === "collab_table.create") {
            createTableRpcCount++;
            await new Promise((r) => setTimeout(r, 250));
          }
        } catch {
          /* non-JSON */
        }
      }
      await route.continue();
    };
    await page.route("**/rpc", createDelayRoute);
    try {
      await watchdog.doubleClickReentryGuard(page.locator('[data-testid="collab-table-create-btn"]').first(), {
        label: "j03-create-collab-table-reentry-guard",
        countWrites: () => createTableRpcCount,
        maxWrites: 1,
        settleMs: 500,
        expectDisabledDuringFlight: true,
      });
    } finally {
      await page.unroute("**/rpc", createDelayRoute).catch(() => {});
    }
    assert.equal(
      createTableRpcCount,
      1,
      `双击新建协同表按钮必须触发恰好 1 次 collab_table.create 写 RPC，实际=${createTableRpcCount}`,
    );

    // Wait for created table & auto-selection to render so Add Row is immediately enabled
    await page.waitForFunction(
      (expectedName) => {
        const g = globalThis as Record<string, any>;
        const modal = g.document.querySelector('[data-testid="collab-table-modal"]');
        const addBtn = g.document.querySelector('[data-testid="collab-table-add-row-btn"]');
        return Boolean(
          modal &&
          String(modal.innerText ?? "").includes(expectedName) &&
          addBtn &&
          !addBtn.disabled,
        );
      },
      tableName,
      { timeout: 10_000 },
    );
    // Explicitly assert newly created table was auto-selected so Add Row is immediately enabled
    assert.equal(await addRowBtn.isEnabled(), true, "新建协同表后必须自动选中该表，使「新增一行」立即可用");

    const rowsLocator = page.locator('[data-testid="collab-table-modal"] table.data-table tbody tr');
    const rowsBefore = await rowsLocator.count();
    await watchdog.clickAndVerifyReaction(addRowBtn, {
      label: "j03-collab-table-add-row",
      timeoutMs: 8_000,
      verify: async () => (await rowsLocator.count()) > rowsBefore,
    });

    // Assert dkh-tab-tables count badge updates immediately to tablesCountBefore + 1
    const expectedTableCount = tablesCountBefore + 1;
    await page.waitForFunction(
      (expected) => {
        const g = globalThis as Record<string, any>;
        const el = g.document.querySelector('[data-testid="dkh-tab-tables"]');
        const m = String(el?.textContent ?? "").match(/\d+/);
        return Boolean(m && Number(m[0]) === expected);
      },
      expectedTableCount,
      { timeout: 8_000 },
    );
    notes.push(`created collab table="${tableName}", verified auto-select + add row + immediate dkh-tab-tables badge=${expectedTableCount}`);

    // 5. TB-04: Hard reload F5 and verify ALL 3 assets persisted in the UI DOM!
    await watchdog.reloadAndVerify("j03-data-knowledge-all-3-persisted-after-reload", async () => {
      await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
      await page.locator('[data-testid="data-knowledge-hub"]').first().waitFor({ state: "visible", timeout: 15_000 });

      // Check all 3 tab count badges reflect persisted items
      for (const tabTid of ["dkh-tab-vault", "dkh-tab-library", "dkh-tab-tables"]) {
        await page.waitForFunction(
          (tid) => {
            const g = globalThis as Record<string, any>;
            const el = g.document.querySelector(`[data-testid="${tid}"]`);
            return Boolean(el && /[1-9]\d*/.test(String(el.textContent ?? "")));
          },
          tabTid,
          { timeout: 10_000 },
        );
      }

      // Verify Vault file in UI DOM (wait for async vault.tree, expand tb-notes folder, open file & verify body!)
      await page.locator('[data-testid="dkh-tab-vault"]').first().click();
      await page.locator('[data-testid="vault-workspace-shell"]').first().waitFor({ state: "visible", timeout: 10_000 });
      const folderBtn = page.locator('button.vault-folder-row[title="tb-notes"]').first();
      await folderBtn.waitFor({ state: "visible", timeout: 10_000 });
      if ((await folderBtn.getAttribute("aria-expanded")) !== "true") {
        await folderBtn.click();
      }
      const persistedVaultFile = page.locator('[data-testid^="vault-file-tb-notes/release-checklist"]').first();
      await persistedVaultFile.waitFor({ state: "visible", timeout: 8_000 });
      await persistedVaultFile.click();
      await page.locator('[data-testid="vault-md-editor"]').first().waitFor({ state: "visible", timeout: 8_000 });
      const persistedBody = await page.locator('[data-testid="vault-md-editor"]').first().inputValue();
      assert.ok(
        persistedBody.includes("J03 Release Checklist"),
        `F5 硬刷新后 Vault 文件正文未持久化，实际="${persistedBody.slice(0, 80)}"`,
      );

      // Verify Knowledge Book in UI DOM
      await page.locator('[data-testid="dkh-tab-library"]').first().click();
      await page.locator('[data-testid="kb-book-list"]').first().waitFor({ state: "visible", timeout: 10_000 });
      const kbText = await page.locator('[data-testid="kb-book-list"]').innerText();
      assert.ok(kbText.includes(bookTitle), `F5 硬刷新后知识库未展示 "${bookTitle}"`);

      // Verify Collab Table & added row in UI DOM
      await page.locator('[data-testid="dkh-tab-tables"]').first().click();
      await page.locator('[data-testid="collab-table-modal"]').first().waitFor({ state: "visible", timeout: 10_000 });
      const tableText = await page.locator('[data-testid="collab-table-modal"]').innerText();
      assert.ok(tableText.includes(tableName), `F5 硬刷新后协同表未展示 "${tableName}"`);
      const tableItem = page.locator('[data-testid^="collab-table-item-"]').filter({ hasText: tableName }).first();
      await tableItem.click();
      await page.locator('[data-testid="collab-table-modal"] table.data-table tbody tr').first().waitFor({
        state: "visible",
        timeout: 8_000,
      });
      const persistedRows = await page.locator('[data-testid="collab-table-modal"] table.data-table tbody tr').count();
      assert.ok(persistedRows >= 1, `F5 硬刷新后协同表 "${tableName}" 新增行未持久化（实际 ${persistedRows} 行）`);
      notes.push(`post-reload verified: vault file + "${bookTitle}" + "${tableName}" (${persistedRows} row(s))`);
    });

    await watchdog.assertClean({ label: "j03-final" });
    passed = true;
  },
);
