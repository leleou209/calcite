/**
 * Round 1 Real-GUI QA 回归测试（Track R1-A）：
 * 1. 隔离 Daemon（opts.agentDir / CALCITE_AGENT_DIR / --agent-dir CLI）必须将
 *    GlobalKnowledgeLibrary 与 GlobalVaultStore 严格隔离到 effectiveAgentDir 下，
 *    绝不泄漏宿主机 ~/.calcite/knowledge-library 或 ~/.calcite/vault；
 * 2. seedScriptOnlyGraph() 使用规范边类型 kind="required"，运行完成后
 *    n_script 的 stdout 必须真实投递到 n_sink，并在磁盘与 archive.get_slot / run.view 中
 *    产出非空的 testbed-smoke-output.md（包含 calcite-testbed-script-ok）。
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { createCalciteDaemon } from "../../../apps/daemon/src/bootstrap.ts";
import { seedScriptOnlyGraph } from "../../testbed/fixtures/seed-projects.ts";
import { startIsolatedDaemon } from "../../testbed/harness/daemon-sandbox.ts";

function isWithin(parent: string, child: string): boolean {
  const norm = (p: string) => resolve(p).toLowerCase().replace(/\\/g, "/").replace(/\/+$/, "");
  const p = norm(parent);
  const c = norm(child);
  return c === p || c.startsWith(`${p}/`);
}

const TERMINAL_STATUSES = new Set(["completed", "failed", "blocked", "cancelled"]);

async function waitForRunTerminal(
  daemon: Awaited<ReturnType<typeof startIsolatedDaemon>>,
  runId: string,
  timeoutMs = 30_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let last: Record<string, unknown> = {};
  while (Date.now() < deadline) {
    const view = (await daemon.rpc<Record<string, unknown>>("run.view", { runId })) ?? {};
    last = view;
    if (TERMINAL_STATUSES.has(String(view.status ?? "").toLowerCase())) return view;
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`等待运行 ${runId} 终态超时（${timeoutMs}ms）：${JSON.stringify(last)}`);
}

describe("Round 1 R1-A: isolated store paths & seedScriptOnlyGraph sink delivery", () => {
  it("isolates knowledgeLibrary and vault under opts.agentDir and never touches host ~/.calcite", async () => {
    const tmpWs = mkdtempSync(join(tmpdir(), "calcite-r1a-ws-"));
    const tmpAgent = mkdtempSync(join(tmpdir(), "calcite-r1a-agent-"));
    const hostCalciteDir = join(homedir(), ".calcite");

    const daemon = await createCalciteDaemon({
      workspaceDir: tmpWs,
      agentDir: tmpAgent,
      port: 0,
      modelService: null,
      governancePump: false,
    });

    try {
      const expectedKnowledgeDir = resolve(tmpAgent, "knowledge");
      const expectedVaultDir = resolve(tmpAgent, "vault");
      assert.equal(resolve(daemon.knowledgeLibrary.rootDir), expectedKnowledgeDir);
      assert.equal(resolve(daemon.vault.rootDir), expectedVaultDir);
      assert.equal(isWithin(hostCalciteDir, daemon.knowledgeLibrary.rootDir), false);
      assert.equal(isWithin(hostCalciteDir, daemon.vault.rootDir), false);

      const catalogRes = (await daemon.router.dispatch({
        id: 1,
        method: "knowledge.catalog",
        params: {},
      })) as { result?: { books: unknown[] } };
      assert.deepEqual(catalogRes.result?.books, []);

      const treeRes = (await daemon.router.dispatch({
        id: 2,
        method: "vault.tree",
        params: {},
      })) as { result?: { files?: unknown[]; total?: number } };
      assert.equal((treeRes.result?.files ?? []).length, 0);

      // 写入测试知识书与仓库文件，验证落盘严格位于 tmpAgent 内
      const upsertBookRes = (await daemon.router.dispatch({
        id: 3,
        method: "knowledge.upsert_book",
        params: {
          bookId: "r1a-iso-book",
          title: "隔离测试知识书",
          domain: "software",
          summary: "验证写入 tmpAgent",
        },
      })) as { result?: { book?: { bookId: string } } };
      assert.equal(upsertBookRes.result?.book?.bookId, "r1a-iso-book");
      assert.ok(
        existsSync(join(expectedKnowledgeDir, "books", "r1a-iso-book.json")),
        "知识书应落盘在 <agentDir>/knowledge/books/ 内",
      );

      const writeVaultRes = (await daemon.router.dispatch({
        id: 4,
        method: "vault.write",
        params: {
          path: "notes/r1a-iso.md",
          content: "# Isolated Vault Note\n",
          format: "markdown",
          tier: "working",
        },
      })) as { result?: { file?: { path: string } } };
      assert.ok(writeVaultRes.result, "vault.write 应成功");
      assert.ok(
        existsSync(join(expectedVaultDir, "notes", "r1a-iso.md")),
        "仓库文件应落盘在 <agentDir>/vault/ 内",
      );
    } finally {
      await daemon.close("test-done");
      rmSync(tmpWs, { recursive: true, force: true });
      rmSync(tmpAgent, { recursive: true, force: true });
    }
  });

  it("isolates knowledgeLibrary and vault when CALCITE_AGENT_DIR env override is set", async () => {
    const tmpWs = mkdtempSync(join(tmpdir(), "calcite-r1a-env-ws-"));
    const tmpAgent = mkdtempSync(join(tmpdir(), "calcite-r1a-env-agent-"));
    const prevEnv = process.env.CALCITE_AGENT_DIR;
    process.env.CALCITE_AGENT_DIR = tmpAgent;

    let daemon: Awaited<ReturnType<typeof createCalciteDaemon>> | undefined;
    try {
      daemon = await createCalciteDaemon({
        workspaceDir: tmpWs,
        port: 0,
        modelService: null,
        governancePump: false,
      });
      assert.equal(resolve(daemon.knowledgeLibrary.rootDir), resolve(tmpAgent, "knowledge"));
      assert.equal(resolve(daemon.vault.rootDir), resolve(tmpAgent, "vault"));
    } finally {
      if (prevEnv === undefined) delete process.env.CALCITE_AGENT_DIR;
      else process.env.CALCITE_AGENT_DIR = prevEnv;
      await daemon?.close("test-done");
      rmSync(tmpWs, { recursive: true, force: true });
      rmSync(tmpAgent, { recursive: true, force: true });
    }
  });

  it(
    "isolated CLI daemon leaks 0 host knowledge/vault items and delivers non-empty sink artifact for seedScriptOnlyGraph",
    { timeout: 75_000 },
    async (t) => {
      const daemon = await startIsolatedDaemon({
        noUi: true,
        tempPrefix: "calcite-r1a-",
        startupTimeoutMs: 35_000,
      });
      t.after(async () => {
        await daemon.stop();
      });

      // 1) 真实 CLI --agent-dir 进程零宿主机知识库/记忆仓库泄漏
      const catalog = await daemon.rpc<{ books?: unknown[] }>("knowledge.catalog", {});
      assert.equal((catalog?.books ?? []).length, 0, "隔离 CLI daemon 知识库应为空");
      const searchHits = await daemon.rpc<{ hits?: unknown[] }>("knowledge.search", { query: "" });
      assert.equal((searchHits?.hits ?? []).length, 0, "隔离 CLI daemon 知识检索命中应为 0");
      const vaultTree = await daemon.rpc<{ files?: unknown[] }>("vault.tree", {});
      assert.equal((vaultTree?.files ?? []).length, 0, "隔离 CLI daemon 记忆仓库应为空");

      // 2) seedScriptOnlyGraph 端到端运行并校验产物非空且含脚本输出
      const seeded = await seedScriptOnlyGraph(daemon);
      const started = await daemon.rpc<{ runId: string }>("run.start", {
        graphId: seeded.graphId,
        branchId: "main",
        target: { mode: "full" },
        goal: { text: "Verify non-empty sink artifact delivery", source: "user_supplied" },
        budget: { maxUsd: 1 },
      });
      assert.ok(started?.runId, "run.start 应返回有效 runId");

      const finalView = await waitForRunTerminal(daemon, started.runId);
      assert.equal(
        finalView.status,
        "completed",
        `纯脚本冒烟图应完成，实际状态=${String(finalView.status)} 详情=${JSON.stringify(finalView)}`,
      );

      const artifactPath = join(daemon.workspaceDir, ".calcite", "artifacts", "testbed-smoke-output.md");
      assert.ok(existsSync(artifactPath), `产物文件应落盘：${artifactPath}`);
      const size = statSync(artifactPath).size;
      assert.ok(size > 0, `产物文件不应为 0 B（实际 ${size} B）`);
      const content = readFileSync(artifactPath, "utf8");
      assert.ok(
        content.includes("calcite-testbed-script-ok"),
        `产物内容应包含脚本 stdout 'calcite-testbed-script-ok'，实际：${JSON.stringify(content)}`,
      );

      const scriptSlot = await daemon.rpc<{
        latestRecord?: { deliveredByEdge?: Record<string, { content?: string }> };
      }>("archive.get_slot", {
        graphId: seeded.graphId,
        branchId: "main",
        nodeUid: seeded.nodeUids.script,
      });
      assert.ok(
        scriptSlot?.latestRecord?.deliveredByEdge?.e_script_sink?.content?.includes("calcite-testbed-script-ok"),
        `n_script 应经 e_script_sink 边投递脚本输出，实际：${JSON.stringify(scriptSlot)}`,
      );

      const sinkSlot = await daemon.rpc<{
        latestRecord?: {
          output?: { content?: string };
          artifactRefs?: Array<{ path?: string }>;
        };
      }>("archive.get_slot", {
        graphId: seeded.graphId,
        branchId: "main",
        nodeUid: seeded.nodeUids.sink,
      });
      assert.ok(
        sinkSlot?.latestRecord?.output?.content?.includes("calcite-testbed-script-ok"),
        `archive.get_slot(n_sink) 应含脚本输出，实际：${JSON.stringify(sinkSlot)}`,
      );
      assert.ok(
        sinkSlot?.latestRecord?.artifactRefs?.some((r) => r.path === "testbed-smoke-output.md"),
        `archive.get_slot(n_sink) 应登记 testbed-smoke-output.md 产物引用`,
      );
    },
  );
});
