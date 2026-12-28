/**
 * Round 4 Backend Unit Tests:
 * 1. Bug #1 (P0): App Studio canonical `entryUiPath` + `/ui/ui/` strip + strict traversal protection
 * 2. Bug #2 (P1): LSP HTTP allows `.calcite/tables/*` and `.calcite/apps/*` while keeping secrets strictly 403
 * 3. Bug #3 (P1): Spec v2 `theme-pack` scaffold emits real Calcite CSS tokens (no dead `--bg-app`/`--bg-panel`)
 * 4. Bug #4 (P1): `DELETE /api/apps/:id` uninstalls custom workspace/user apps & blocks built-in/traversal
 * 5. Backend HTTP dedup: shared `http-body-utils.ts` (`readJsonBody` & `isPlainRecord`)
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createRpcRouterV2 } from "@calcite/rpc";
import { CalciteDaemonServer } from "@calcite/daemon";
import { isPlainRecord, readJsonBody } from "../../apps/daemon/src/modules/http-body-utils.ts";
import { disposeAllLspManagers, isForbiddenLspPath } from "../../apps/daemon/src/modules/lsp/lsp-http-service.ts";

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
  const workspaceDir = mkdtempSync(join(tmpdir(), "calcite-r4-backend-"));
  const router = createRpcRouterV2({ workspaceDir, version: "0.4.0-r4" });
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
    disposeAllLspManagers();
    await server.close("r4_done");
    rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

function makeMockReq(chunks: Array<string | Buffer>, emitError = false): IncomingMessage {
  const em = new EventEmitter();
  queueMicrotask(() => {
    for (const c of chunks) em.emit("data", Buffer.isBuffer(c) ? c : Buffer.from(c, "utf8"));
    if (emitError) em.emit("error", new Error("boom"));
    else em.emit("end");
  });
  return em as unknown as IncomingMessage;
}

describe("Round 4 Backend · Bug #1 (App UI double-prefix), Bug #3 (Theme-Pack tokens), Bug #4 (DELETE /api/apps/:id)", () => {
  it("returns canonical entryUiPath, serves both /ui/index.html and legacy /ui/ui/index.html, and blocks traversal", async () => {
    await withServer(async ({ baseUrl, reqJson }) => {
      const sc = await reqJson("POST", "/api/apps/scaffold", {
        body: { id: "release-radar", name: "Release Radar", template: "surface-panel" },
      });
      assert.equal(sc.status, 200);
      assert.equal(sc.json.entryUiPath, "index.html", "scaffold must return canonical entryUiPath without ui/ prefix");

      const tktRes = await reqJson("POST", "/api/apps/ui-ticket", { body: { appId: "release-radar" } });
      assert.equal(tktRes.status, 200);
      const ticket = String(tktRes.json.ticket);

      // Canonical URL -> 200
      const canonical = await fetch(`${baseUrl}/api/apps/release-radar/ui/index.html?ticket=${encodeURIComponent(ticket)}`);
      assert.equal(canonical.status, 200);
      assert.ok((await canonical.text()).includes("Release Radar"));

      // Legacy persisted double-prefixed URL -> 200 (stripped safely)
      const doublePrefixed = await fetch(`${baseUrl}/api/apps/release-radar/ui/ui/index.html?ticket=${encodeURIComponent(ticket)}`);
      assert.equal(doublePrefixed.status, 200);
      assert.ok((await doublePrefixed.text()).includes("Release Radar"));

      // Path traversal variants -> strict 403
      for (const bad of ["..%2Fcalcite-app.json", "ui%2F..%2Fcalcite-app.json", "ui%2F..%2F..%2Fsecret.txt"]) {
        const blocked = await fetch(`${baseUrl}/api/apps/release-radar/ui/${bad}?ticket=${encodeURIComponent(ticket)}`);
        assert.equal(blocked.status, 403, `expected 403 for traversal asset ${bad}`);
      }
    });
  });

  it("scaffolds theme-pack with real Calcite CSS tokens (no dead --bg-app/--bg-panel)", async () => {
    await withServer(async ({ reqJson }) => {
      const sc = await reqJson("POST", "/api/apps/scaffold", {
        body: { id: "solaris-slate", name: "Solaris Slate", template: "theme-pack" },
      });
      assert.equal(sc.status, 200);
      const manifest = sc.json.manifest as {
        category: string;
        contributes?: { themes?: Array<{ id: string; name: string; scheme: string; tokens: Record<string, string> }> };
      };
      assert.equal(manifest.category, "theme");
      const theme = manifest.contributes?.themes?.[0];
      assert.ok(theme, "theme-pack manifest must declare contributes.themes[0]");
      for (const token of ["--bg", "--surface", "--surface-2", "--ink", "--ink-muted", "--accent", "--accent-soft", "--border", "--canvas-bg"]) {
        assert.ok(typeof theme.tokens[token] === "string" && theme.tokens[token].startsWith("#"), `missing real Calcite token ${token}`);
      }
      assert.equal(theme.tokens["--bg-app"], undefined, "dead --bg-app token must not be emitted");
      assert.equal(theme.tokens["--bg-panel"], undefined, "dead --bg-panel token must not be emitted");
    });
  });

  it("supports DELETE /api/apps/:id for custom apps while rejecting built-ins, traversal, wrong method & unauth", async () => {
    const tempUserApps = mkdtempSync(join(tmpdir(), "calcite-r4-userapps-"));
    const prevEnv = process.env.CALCITE_USER_APPS_DIR;
    process.env.CALCITE_USER_APPS_DIR = tempUserApps;
    try {
      await withServer(async ({ workspaceDir, reqJson }) => {
        // Scaffold workspace app and user app
        assert.equal(
          (await reqJson("POST", "/api/apps/scaffold", {
            body: { id: "ws-demo-app", name: "WS Demo", template: "surface-panel", scope: "workspace" },
          })).status,
          200,
        );
        assert.equal(
          (await reqJson("POST", "/api/apps/scaffold", {
            body: { id: "user-demo-app", name: "User Demo", template: "theme-pack", scope: "user" },
          })).status,
          200,
        );

        const wsAppDir = join(workspaceDir, ".calcite", "apps", "ws-demo-app");
        const userAppDir = join(tempUserApps, "user-demo-app");
        assert.equal(existsSync(wsAppDir), true);
        assert.equal(existsSync(userAppDir), true);

        // Auth/origin/method/builtin/traversal guards
        assert.equal((await reqJson("DELETE", "/api/apps/ws-demo-app", { token: null })).status, 401);
        assert.equal((await reqJson("DELETE", "/api/apps/ws-demo-app", { origin: "https://evil.example" })).status, 403);
        assert.equal((await reqJson("POST", "/api/apps/ws-demo-app", { body: {} })).status, 405);
        const builtinRej = await reqJson("DELETE", "/api/apps/builtin%3Acodex-agent");
        assert.equal(builtinRej.status, 403);
        assert.equal(builtinRej.json.error, "cannot_uninstall_builtin");
        const travRej = await reqJson("DELETE", "/api/apps/..%2Fevil");
        assert.equal(travRej.status, 403);
        assert.equal(travRej.json.error, "forbidden_path");

        // Uninstall workspace app
        const delWs = await reqJson("DELETE", "/api/apps/ws-demo-app");
        assert.equal(delWs.status, 200);
        assert.equal(delWs.json.ok, true);
        assert.equal(delWs.json.appId, "ws-demo-app");
        assert.equal(existsSync(wsAppDir), false);

        // Uninstall user app
        const delUser = await reqJson("DELETE", "/api/apps/user-demo-app");
        assert.equal(delUser.status, 200);
        assert.equal(existsSync(userAppDir), false);

        // Second uninstall -> 404
        const missing = await reqJson("DELETE", "/api/apps/ws-demo-app");
        assert.equal(missing.status, 404);
        assert.equal(missing.json.error, "app_not_found");

        // GET /api/apps reflects removals immediately
        const listAfter = await reqJson("GET", "/api/apps?probe=0");
        assert.equal(listAfter.status, 200);
        const ids = (listAfter.json.apps as Array<{ manifest: { id: string } }>).map((a) => a.manifest.id);
        assert.equal(ids.includes("ws-demo-app"), false);
        assert.equal(ids.includes("user-demo-app"), false);
      });
    } finally {
      if (prevEnv === undefined) delete process.env.CALCITE_USER_APPS_DIR;
      else process.env.CALCITE_USER_APPS_DIR = prevEnv;
      rmSync(tempUserApps, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});

describe("Round 4 Backend · Bug #2 (LSP HTTP .calcite/tables/* & .calcite/apps/* allowlist + strict secret blocking)", () => {
  it("allows .calcite/tables/*.json and .calcite/apps/*/ui/index.html while strictly 403-blocking secrets", async () => {
    // Pure guard assertions
    assert.equal(isForbiddenLspPath(".calcite/tables/a.json"), false);
    assert.equal(isForbiddenLspPath(".calcite/apps/demo/ui/index.html"), false);
    assert.equal(isForbiddenLspPath(".calcite/apps/demo/calcite-app.json"), false);
    assert.equal(isForbiddenLspPath(".calcite/agent/auth.json"), true);
    assert.equal(isForbiddenLspPath(".calcite/daemon.lock"), true);
    assert.equal(isForbiddenLspPath(".calcite/plugins/trust.json"), true);
    assert.equal(isForbiddenLspPath(".calcite/tables"), true);
    assert.equal(isForbiddenLspPath(".calcite/apps/demo/.env"), true);
    assert.equal(isForbiddenLspPath(".calcite/apps/demo/private.key"), true);
    assert.equal(isForbiddenLspPath(".calcite/apps/demo/cert.pem"), true);
    assert.equal(isForbiddenLspPath(".calcite/apps/demo/auth.json"), true);
    assert.equal(isForbiddenLspPath("nested/.calcite/tables/a.json"), true);
    assert.equal(isForbiddenLspPath(".env"), true);
    assert.equal(isForbiddenLspPath(".env.local"), true);
    assert.equal(isForbiddenLspPath(".git/config"), true);
    assert.equal(isForbiddenLspPath("keys/id_rsa"), true);

    await withServer(async ({ workspaceDir, reqJson }) => {
      mkdirSync(join(workspaceDir, ".calcite", "tables"), { recursive: true });
      mkdirSync(join(workspaceDir, ".calcite", "apps", "demo", "ui"), { recursive: true });
      writeFileSync(join(workspaceDir, ".calcite", "tables", "a.json"), '{"id":"a","rows":[]}\n', "utf8");
      writeFileSync(join(workspaceDir, ".calcite", "apps", "demo", "ui", "index.html"), "<!doctype html><html></html>\n", "utf8");
      writeFileSync(join(workspaceDir, ".calcite", "apps", "demo", "calcite-app.json"), '{"id":"demo","apiVersion":"2"}\n', "utf8");

      // Allowed non-secret workspace data paths -> 200
      const tableOk = await reqJson("POST", "/api/lsp/diagnostics", {
        body: { path: ".calcite/tables/a.json" },
      });
      assert.equal(tableOk.status, 200);
      assert.equal(tableOk.json.ok, true);
      assert.equal(tableOk.json.provider, "json");

      // Even non-existent new table overlay inside .calcite/tables/* -> 200 (ancestor check must not falsely 403)
      const tableOverlay = await reqJson("POST", "/api/lsp/diagnostics", {
        body: { path: ".calcite/tables/new-unsaved.json", content: '{"broken": }' },
      });
      assert.equal(tableOverlay.status, 200);
      assert.ok((tableOverlay.json.diagnostics as unknown[]).length >= 1);

      const appHtml = await reqJson("POST", "/api/lsp/diagnostics", {
        body: { path: ".calcite/apps/demo/ui/index.html" },
      });
      assert.equal(appHtml.status, 200);
      assert.equal(appHtml.json.ok, true);

      const appManifest = await reqJson("POST", "/api/lsp/diagnostics", {
        body: { path: ".calcite/apps/demo/calcite-app.json" },
      });
      assert.equal(appManifest.status, 200);
      assert.equal(appManifest.json.provider, "json");

      // Secret & protected paths -> STRICT 403
      for (const secretPath of [
        ".calcite/agent/auth.json",
        ".calcite/agent/models-store.json",
        ".calcite/daemon.lock",
        ".calcite/plugins/trust.json",
        ".env",
        ".env.production",
        ".git/config",
        "secrets/id_ed25519",
        "tls/server.key",
        ".calcite/apps/demo/.env",
      ]) {
        const res = await reqJson("POST", "/api/lsp/diagnostics", { body: { path: secretPath } });
        assert.equal(res.status, 403, `expected strict 403 for ${secretPath}, got ${res.status}`);
        assert.equal(res.json.error, "forbidden_path");
      }
    });
  });
});

describe("Round 4 Backend · Shared http-body-utils dedup", () => {
  it("parses valid JSON objects, handles empty bodies, and rejects malformed/non-object/oversized payloads", async () => {
    assert.equal(isPlainRecord({ a: 1 }), true);
    assert.equal(isPlainRecord([]), false);
    assert.equal(isPlainRecord(null), false);
    assert.equal(isPlainRecord("str"), false);

    assert.deepEqual(await readJsonBody(makeMockReq(['{"hello":"world"}'])), { ok: true, value: { hello: "world" } });
    assert.deepEqual(await readJsonBody(makeMockReq(["   "])), { ok: true, value: {} });
    assert.deepEqual(await readJsonBody(makeMockReq(["[1,2,3]"])), { ok: false, status: 400, error: "bad_json" });
    assert.deepEqual(await readJsonBody(makeMockReq(["{bad"])), { ok: false, status: 400, error: "bad_json" });
    assert.deepEqual(await readJsonBody(makeMockReq(['{"big":"' + "x".repeat(200) + '"}']), 64), {
      ok: false,
      status: 413,
      error: "payload_too_large",
    });
    assert.deepEqual(await readJsonBody(makeMockReq([], true)), { ok: false, status: 400, error: "body_error" });
  });
});
