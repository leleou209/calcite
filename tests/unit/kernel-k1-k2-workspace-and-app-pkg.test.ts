/**
 * Stages K1 + K2 Backend 综合单元测试：
 * 1. K1 `/api/workspace/*`（主路径）与 `/api/ide/*`（兼容别名）：鉴权/Origin 守卫、文件检索、全文/正则搜索、原子替换与防穿越、JSONC 配置、非 Git 兜底与真实 Git 生命周期；
 * 2. K2 `POST /api/apps/scaffold`：全部 4 类模板（`surface-panel` / `document-viewer` / `theme-pack` / `external-agent`）、非法 ID 拒绝、重名 409 与 `GET /api/apps` 立即发现；
 * 3. K2 `POST /api/apps/pack` → 标准 PKZIP `.calcite-pkg`（含 `PK\x03\x04` 魔数、CRC32 校验）与 `POST /api/apps/install-pkg` 跨工作区安装 + 高危权限默认未信任 + Zip-Slip (`../evil`) 硬拦截；
 * 4. K2 `POST /api/apps/ui-ticket` + `GET /api/apps/<id>/ui/<asset>`：短时票据/Bearer 鉴权、CSP 沙箱响应头、与 `../` 越界拒绝。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createRpcRouterV2 } from "@calcite/rpc";
import { CalciteDaemonServer } from "@calcite/daemon";
import { buildZipBuffer, parseZipBuffer } from "../../apps/daemon/src/modules/apps/app-package-service.ts";

async function withServer(
  fn: (ctx: {
    workspaceDir: string;
    baseUrl: string;
    token: string;
    reqJson: (
      method: string,
      path: string,
      opts?: { body?: unknown; token?: string | null; origin?: string },
    ) => Promise<{ status: number; json: Record<string, unknown> }>;
  }) => Promise<void>,
): Promise<void> {
  const workspaceDir = mkdtempSync(join(tmpdir(), "calcite-k1k2-"));
  const router = createRpcRouterV2({ workspaceDir, version: "0.4.0-k1k2" });
  const server = new CalciteDaemonServer({ workspace: workspaceDir, router, port: 0 });
  const addr = await server.start();
  const baseUrl = `http://${addr.host}:${addr.port}`;

  const reqJson = async (
    method: string,
    path: string,
    opts: { body?: unknown; token?: string | null; origin?: string } = {},
  ): Promise<{ status: number; json: Record<string, unknown> }> => {
    const headers: Record<string, string> = {};
    const tok = opts.token === undefined ? addr.token : opts.token;
    if (tok !== null) headers.authorization = `Bearer ${tok}`;
    if (opts.origin !== undefined) headers.origin = opts.origin;
    let bodyStr: string | undefined;
    if (opts.body !== undefined) {
      headers["content-type"] = "application/json";
      bodyStr = JSON.stringify(opts.body);
    }
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      ...(bodyStr !== undefined ? { body: bodyStr } : {}),
    });
    const json = (await res.json()) as Record<string, unknown>;
    return { status: res.status, json };
  };

  try {
    await fn({ workspaceDir, baseUrl, token: addr.token, reqJson });
  } finally {
    await server.close("k1k2_done");
    rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

function runGit(cwd: string, args: string[]): void {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
}

/** Crafts a malicious ZIP containing a raw unvalidated traversal filename for zip-slip defense testing. */
function craftRawZipWithUnsafeName(rawFileName: string, content: Buffer): Buffer {
  const valid = buildZipBuffer([{ name: "PLACEHOLDER_PATH_NAME.txt", data: content }]);
  const placeholder = Buffer.from("PLACEHOLDER_PATH_NAME.txt", "utf8");
  const evil = Buffer.from(rawFileName.padEnd(placeholder.length, "x").slice(0, placeholder.length), "utf8");
  const patched = Buffer.from(valid);
  let idx = patched.indexOf(placeholder);
  while (idx >= 0) {
    evil.copy(patched, idx);
    idx = patched.indexOf(placeholder, idx + evil.length);
  }
  return patched;
}

describe("Stage K1 · Daemon /api/workspace/* (+ /api/ide/* alias) Search, Replace & Git APIs", () => {
  it("enforces auth/origin guards and serves files, search, replace, config, and real Git lifecycle", async () => {
    await withServer(async ({ workspaceDir, reqJson }) => {
      // 1) Auth & Origin guards
      assert.equal((await reqJson("GET", "/api/workspace/files", { token: null })).status, 401);
      assert.equal((await reqJson("GET", "/api/workspace/files", { origin: "https://evil.example.com" })).status, 403);
      assert.equal((await reqJson("GET", "/api/ide/files", { token: null })).status, 401);

      // 2) Seed files + .vscode JSONC config + binary file
      mkdirSync(join(workspaceDir, "src"), { recursive: true });
      mkdirSync(join(workspaceDir, ".vscode"), { recursive: true });
      writeFileSync(join(workspaceDir, "src", "main.ts"), "export const token_1 = 'alpha';\nexport const token_2 = 'ALPHA';\n", "utf8");
      writeFileSync(join(workspaceDir, "src", "bin.dat"), Buffer.from([0x00, 0x01, 0x02, 0x03]));
      writeFileSync(
        join(workspaceDir, ".vscode", "settings.json"),
        `{ /* comment */ "editor.tabSize": 4, "editor.wordWrap": "on", }`,
        "utf8",
      );

      const filesRes = await reqJson("GET", "/api/workspace/files?q=main");
      assert.equal(filesRes.status, 200);
      assert.equal((filesRes.json.files as Array<{ path: string }>)[0]?.path, "src/main.ts");

      const cfgRes = await reqJson("GET", "/api/workspace/config");
      assert.equal(cfgRes.status, 200);
      assert.deepEqual(cfgRes.json.editor, { tabSize: 4, insertSpaces: true, wordWrap: "on" });

      // Search & invalid regex 400
      const searchRes = await reqJson("POST", "/api/workspace/search", { body: { query: "token_\\d+", isRegex: true } });
      assert.equal(searchRes.status, 200);
      assert.equal(searchRes.json.totalMatches, 2);
      assert.equal((await reqJson("POST", "/api/workspace/search", { body: { query: "[bad", isRegex: true } })).status, 400);

      // Replace traversal rejected 403; dryRun + live atomic replace
      assert.equal(
        (await reqJson("POST", "/api/workspace/replace", { body: { query: "a", replacement: "b", paths: ["../escape.ts"] } })).status,
        403,
      );
      const dry = await reqJson("POST", "/api/workspace/replace", {
        body: { query: "token_", replacement: "item_", paths: ["src/main.ts"], dryRun: true },
      });
      assert.equal(dry.status, 200);
      assert.equal(dry.json.totalReplacements, 2);
      assert.ok(readFileSync(join(workspaceDir, "src", "main.ts"), "utf8").includes("token_1"));

      const live = await reqJson("POST", "/api/workspace/replace", {
        body: { query: "token_", replacement: "item_", paths: ["src/main.ts"], dryRun: false },
      });
      assert.equal(live.status, 200);
      assert.ok(readFileSync(join(workspaceDir, "src", "main.ts"), "utf8").includes("item_1"));

      // 3) Non-git fallback -> real Git repo lifecycle
      const nonGit = await reqJson("GET", "/api/workspace/git/status");
      assert.equal(nonGit.status, 200);
      assert.equal(nonGit.json.isGitRepo, false);

      runGit(workspaceDir, ["init", "-q"]);
      runGit(workspaceDir, ["config", "user.name", "Calcite K1"]);
      runGit(workspaceDir, ["config", "user.email", "k1@calcite.local"]);
      runGit(workspaceDir, ["config", "commit.gpgsign", "false"]);
      runGit(workspaceDir, ["config", "core.autocrlf", "false"]);
      runGit(workspaceDir, ["add", "src/main.ts"]);
      runGit(workspaceDir, ["commit", "-q", "-m", "init"]);

      writeFileSync(join(workspaceDir, "src", "main.ts"), "export const item_1 = 'beta';\nexport const item_2 = 'ALPHA';\nexport const item_3 = 'gamma';\n", "utf8");
      const diffRes = await reqJson("GET", "/api/workspace/git/diff?path=src/main.ts&staged=0");
      assert.equal(diffRes.status, 200);
      assert.equal(diffRes.json.isBinary, false);
      assert.equal(diffRes.json.additions, 2);
      assert.equal(diffRes.json.deletions, 1);

      assert.equal((await reqJson("POST", "/api/workspace/git/stage", { body: { paths: ["src/main.ts"] } })).status, 200);
      const commitRes = await reqJson("POST", "/api/workspace/git/commit", { body: { message: "feat: k1 test commit" } });
      assert.equal(commitRes.status, 200);
      assert.ok(typeof commitRes.json.commit === "string" && (commitRes.json.commit as string).length >= 6);

      // Backward-compatible /api/ide/* alias returns clean status
      const aliasStatus = await reqJson("GET", "/api/ide/git/status");
      assert.equal(aliasStatus.status, 200);
      assert.equal(aliasStatus.json.isGitRepo, true);
      assert.deepEqual(aliasStatus.json.staged, []);

      // Stage K3 live /api/lsp/* wiring through CalciteDaemonServer
      assert.equal((await reqJson("GET", "/api/lsp/status", { token: null })).status, 401);
      const lspStatus = await reqJson("GET", "/api/lsp/status");
      assert.equal(lspStatus.status, 200);
      assert.deepEqual(lspStatus.json.builtinProviders, ["typescript", "json", "markdown"]);
      const lspDiag = await reqJson("POST", "/api/lsp/diagnostics", {
        body: { path: "src/main.ts", content: "const n: number = 'oops';\n" },
      });
      assert.equal(lspDiag.status, 200);
      assert.equal(lspDiag.json.provider, "typescript");
      assert.ok((lspDiag.json.diagnostics as unknown[]).length >= 1);
    });
  });
});

describe("Stage K2 · Self-Authored .calcite-pkg Lifecycle (scaffold, pack, install-pkg, ui-ticket & UI serving)", () => {
  it("scaffolds all 4 Spec v2 templates, rejects invalid/duplicate IDs, and exposes apps via GET /api/apps", async () => {
    await withServer(async ({ reqJson }) => {
      // Auth enforcement
      assert.equal((await reqJson("POST", "/api/apps/scaffold", { token: null, body: {} })).status, 401);

      // Invalid IDs
      assert.equal((await reqJson("POST", "/api/apps/scaffold", { body: { id: "Bad_ID!", name: "X", template: "surface-panel" } })).status, 400);
      assert.equal((await reqJson("POST", "/api/apps/scaffold", { body: { id: "builtin-evil", name: "X", template: "surface-panel" } })).status, 400);

      // All 4 templates
      const templates = [
        { id: "my-panel", name: "My Panel", template: "surface-panel", requiresMcp: ["github"] },
        { id: "log-viewer", name: "Log Viewer", template: "document-viewer", extensions: [".log", ".ndjson"] },
        { id: "ocean-theme", name: "Ocean Theme", template: "theme-pack" },
        { id: "my-agent", name: "My CLI Agent", template: "external-agent" },
      ] as const;

      for (const t of templates) {
        const res = await reqJson("POST", "/api/apps/scaffold", { body: t });
        assert.equal(res.status, 200, `scaffold failed for ${t.template}: ${JSON.stringify(res.json)}`);
        assert.equal(res.json.ok, true);
        assert.equal(res.json.appId, t.id);
        const mf = res.json.manifest as { apiVersion: string; id: string };
        assert.equal(mf.apiVersion, "2");
        assert.equal(mf.id, t.id);
      }

      // Duplicate without overwrite -> 409
      assert.equal(
        (await reqJson("POST", "/api/apps/scaffold", { body: { id: "my-panel", name: "Dup", template: "surface-panel" } })).status,
        409,
      );

      // GET /api/apps immediately discovers all 4 scaffolded workspace apps
      const listRes = await reqJson("GET", "/api/apps");
      assert.equal(listRes.status, 200);
      const ids = (listRes.json.apps as Array<{ manifest: { id: string } }>).map((a) => a.manifest.id);
      for (const t of templates) {
        assert.ok(ids.includes(t.id), `GET /api/apps should discover scaffolded app ${t.id}`);
      }
    });
  });

  it("packs to standard .calcite-pkg ZIP, installs into a clean workspace, blocks zip-slip, and serves sandboxed UI via ui-ticket", async () => {
    let packedSurfaceBase64 = "";
    let packedAgentBase64 = "";

    // 1) Workspace A: scaffold + pack both a UI surface-panel app and a high-risk external-agent app
    await withServer(async ({ reqJson }) => {
      assert.equal(
        (await reqJson("POST", "/api/apps/scaffold", { body: { id: "notes-board", name: "Notes Board", template: "surface-panel" } })).status,
        200,
      );
      assert.equal(
        (await reqJson("POST", "/api/apps/scaffold", { body: { id: "custom-cli", name: "Custom CLI", template: "external-agent" } })).status,
        200,
      );

      const packPanel = await reqJson("POST", "/api/apps/pack", { body: { appId: "notes-board", includeBase64: true } });
      assert.equal(packPanel.status, 200);
      assert.equal(packPanel.json.ok, true);
      assert.equal(existsSync(String(packPanel.json.pkgPath)), true);
      assert.ok((packPanel.json.entryCount as number) >= 2);
      packedSurfaceBase64 = String(packPanel.json.base64);
      const rawBuf = Buffer.from(packedSurfaceBase64, "base64");
      assert.equal(rawBuf.readUInt32LE(0), 0x04034b50, ".calcite-pkg must start with standard PKZIP signature");
      const parsedEntries = parseZipBuffer(rawBuf);
      assert.ok(parsedEntries.some((e) => e.name === "calcite-app.json"));
      assert.ok(parsedEntries.some((e) => e.name === "ui/index.html"));

      const packAgent = await reqJson("POST", "/api/apps/pack", { body: { appId: "custom-cli", includeBase64: true } });
      assert.equal(packAgent.status, 200);
      packedAgentBase64 = String(packAgent.json.base64);

      // Refuses packing builtin app
      assert.equal((await reqJson("POST", "/api/apps/pack", { body: { appId: "builtin:codex-agent" } })).status, 400);
    });

    // 2) Workspace B: install from base64, verify zip-slip rejection, high-risk untrusted default, and ui-ticket static serving
    await withServer(async ({ baseUrl, reqJson }) => {
      // Malicious zip-slip archive rejected with 400 zip_slip_rejected
      const evilZip = craftRawZipWithUnsafeName("../evil_escape.txt", Buffer.from("pwned", "utf8"));
      const evilRes = await reqJson("POST", "/api/apps/install-pkg", {
        body: { pkgBase64: evilZip.toString("base64") },
      });
      assert.equal(evilRes.status, 400);
      assert.equal(evilRes.json.error, "zip_slip_rejected");

      // Install surface-panel package cleanly
      const instPanel = await reqJson("POST", "/api/apps/install-pkg", {
        body: { pkgBase64: packedSurfaceBase64 },
      });
      assert.equal(instPanel.status, 200);
      assert.equal(instPanel.json.appId, "notes-board");
      assert.equal(instPanel.json.trusted, true);

      // Install high-risk external-agent package -> MUST default to trusted: false!
      const instAgent = await reqJson("POST", "/api/apps/install-pkg", {
        body: { pkgBase64: packedAgentBase64 },
      });
      assert.equal(instAgent.status, 200);
      assert.equal(instAgent.json.appId, "custom-cli");
      assert.equal(instAgent.json.requiresTrust, true);
      assert.equal(instAgent.json.trusted, false);

      // UI serving requires Bearer OR valid ui-ticket
      const unauthUi = await fetch(`${baseUrl}/api/apps/notes-board/ui/index.html`);
      assert.equal(unauthUi.status, 401);

      const ticketRes = await reqJson("POST", "/api/apps/ui-ticket", { body: { appId: "notes-board" } });
      assert.equal(ticketRes.status, 200);
      const ticket = String(ticketRes.json.ticket);
      assert.ok(ticket.length >= 32);

      // Ticket works for bound appId and returns strict CSP + nosniff + starter HTML
      const uiRes = await fetch(`${baseUrl}/api/apps/notes-board/ui/index.html?ticket=${encodeURIComponent(ticket)}`);
      assert.equal(uiRes.status, 200);
      assert.match(uiRes.headers.get("content-type") ?? "", /text\/html/i);
      assert.match(uiRes.headers.get("content-security-policy") ?? "", /frame-ancestors 'self'/);
      assert.equal(uiRes.headers.get("x-content-type-options"), "nosniff");
      const html = await uiRes.text();
      assert.ok(html.includes("calcite:app:ready"));

      // Ticket bound to notes-board is rejected for a different appId
      const wrongAppUi = await fetch(`${baseUrl}/api/apps/other-app/ui/index.html?ticket=${encodeURIComponent(ticket)}`);
      assert.equal(wrongAppUi.status, 401);

      // Path traversal on UI asset is rejected (403)
      const traversalUi = await fetch(`${baseUrl}/api/apps/notes-board/ui/..%2Fcalcite-app.json?ticket=${encodeURIComponent(ticket)}`);
      assert.equal(traversalUi.status, 403);
    });
  });
});
