/**
 * Sprint v0.7.0 · Track E1C — `/api/workspace/file/{create,rename,duplicate,delete}` 后端路由单测。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createRpcRouterV2 } from "@calcite/rpc";
import { CalciteDaemonServer } from "@calcite/daemon";

async function withServer(
  fn: (ctx: {
    workspaceDir: string;
    reqJson: (
      method: string,
      path: string,
      opts?: { body?: unknown; token?: string | null; origin?: string },
    ) => Promise<{ status: number; json: Record<string, unknown> }>;
  }) => Promise<void>,
): Promise<void> {
  const workspaceDir = mkdtempSync(join(tmpdir(), "calcite-file-ops-"));
  const router = createRpcRouterV2({ workspaceDir, version: "0.7.0-test" });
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
    await fn({ workspaceDir, reqJson });
  } finally {
    await server.close("file_ops_done");
    rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

describe("Sprint v0.7.0 · /api/workspace/file/{create,rename,duplicate,delete}", () => {
  it("enforces Bearer (401), Origin (403), method (405), and traversal/protected-path blocks (403)", async () => {
    await withServer(async ({ reqJson }) => {
      for (const ep of ["/api/workspace/file/create", "/api/workspace/file/rename", "/api/workspace/file/duplicate", "/api/workspace/file/delete"]) {
        assert.equal((await reqJson("POST", ep, { token: null, body: {} })).status, 401);
        assert.equal((await reqJson("POST", ep, { origin: "https://evil.example.com", body: {} })).status, 403);
        assert.equal((await reqJson("GET", ep)).status, 405);
      }

      for (const bad of ["../escape.txt", ".git/config", "node_modules/a.js", ".calcite/agent/auth.json", "C:/Windows/win.ini"]) {
        assert.equal((await reqJson("POST", "/api/workspace/file/create", { body: { path: bad, content: "x" } })).status, 403, `create must block ${bad}`);
        assert.equal((await reqJson("POST", "/api/workspace/file/delete", { body: { path: bad } })).status, 403, `delete must block ${bad}`);
        assert.equal((await reqJson("POST", "/api/workspace/file/rename", { body: { fromPath: "ok.txt", toPath: bad } })).status, 403, `rename must block ${bad}`);
      }
    });
  });

  it("supports create (nested + 409 + overwrite), rename (name + extension + folder), duplicate (.copy/.copy2), and delete", async () => {
    await withServer(async ({ workspaceDir, reqJson }) => {
      // 1) Create top-level file + nested file
      const c0 = await reqJson("POST", "/api/workspace/file/create", {
        body: { path: "top-level.txt", content: "root-ok\n" },
      });
      assert.equal(c0.status, 200);
      assert.equal(readFileSync(join(workspaceDir, "top-level.txt"), "utf8"), "root-ok\n");

      const c1 = await reqJson("POST", "/api/workspace/file/create", {
        body: { path: "docs/draft.txt", content: "# Hello Calcite\n" },
      });
      assert.equal(c1.status, 200);
      assert.equal(c1.json.ok, true);
      assert.equal(c1.json.path, "docs/draft.txt");
      assert.equal(readFileSync(join(workspaceDir, "docs", "draft.txt"), "utf8"), "# Hello Calcite\n");

      // Duplicate create without overwrite -> 409; with overwrite -> 200
      assert.equal(
        (await reqJson("POST", "/api/workspace/file/create", { body: { path: "docs/draft.txt", content: "v2" } })).status,
        409,
      );
      const c2 = await reqJson("POST", "/api/workspace/file/create", {
        body: { path: "docs/draft.txt", content: "# Updated\n", overwrite: true },
      });
      assert.equal(c2.status, 200);
      assert.equal(readFileSync(join(workspaceDir, "docs", "draft.txt"), "utf8"), "# Updated\n");

      // 2) Rename filename AND change extension (draft.txt -> notes.md)
      const r1 = await reqJson("POST", "/api/workspace/file/rename", {
        body: { fromPath: "docs/draft.txt", toPath: "docs/notes.md" },
      });
      assert.equal(r1.status, 200);
      assert.equal(r1.json.fromPath, "docs/draft.txt");
      assert.equal(r1.json.toPath, "docs/notes.md");
      assert.equal(existsSync(join(workspaceDir, "docs", "draft.txt")), false);
      assert.equal(readFileSync(join(workspaceDir, "docs", "notes.md"), "utf8"), "# Updated\n");

      // Rename conflict -> 409
      writeFileSync(join(workspaceDir, "docs", "existing.md"), "keep", "utf8");
      assert.equal(
        (await reqJson("POST", "/api/workspace/file/rename", { body: { fromPath: "docs/notes.md", toPath: "docs/existing.md" } })).status,
        409,
      );

      // 3) Duplicate auto-names .copy then .copy2
      const d1 = await reqJson("POST", "/api/workspace/file/duplicate", { body: { path: "docs/notes.md" } });
      assert.equal(d1.status, 200);
      assert.equal(d1.json.toPath, "docs/notes.copy.md");
      assert.equal(readFileSync(join(workspaceDir, "docs", "notes.copy.md"), "utf8"), "# Updated\n");

      const d2 = await reqJson("POST", "/api/workspace/file/duplicate", { body: { path: "docs/notes.md" } });
      assert.equal(d2.status, 200);
      assert.equal(d2.json.toPath, "docs/notes.copy2.md");

      // 4) Rename folder
      const rf = await reqJson("POST", "/api/workspace/file/rename", { body: { fromPath: "docs", toPath: "archive" } });
      assert.equal(rf.status, 200);
      assert.equal(existsSync(join(workspaceDir, "archive", "notes.md")), true);

      // 5) Delete file, then delete folder, then 404 on already deleted
      const del1 = await reqJson("POST", "/api/workspace/file/delete", { body: { path: "archive/notes.copy2.md" } });
      assert.equal(del1.status, 200);
      assert.equal(existsSync(join(workspaceDir, "archive", "notes.copy2.md")), false);

      const delDir = await reqJson("POST", "/api/workspace/file/delete", { body: { path: "archive" } });
      assert.equal(delDir.status, 200);
      assert.equal(existsSync(join(workspaceDir, "archive")), false);

      assert.equal((await reqJson("POST", "/api/workspace/file/delete", { body: { path: "archive" } })).status, 404);
    });
  });
});
