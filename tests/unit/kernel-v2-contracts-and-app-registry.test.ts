/**
 * Stage K0 · Track K0-B 单元测试：
 * 1. `ResourceUri` 12 种协议解析/构造与 `..` / NUL / Windows 盘符穿越拦截；
 * 2. `matchDocumentHandlers` & `resolveDocumentHandler`（协议、复合后缀、MIME、优先级、preferredHandlerId）；
 * 3. `BUILTIN_CALCITE_APPS` 冻结目录不变量（零重复 app/surface/handler ID、核心 7 项不可卸载 vs 可插拔 14 项、`codex-agent` 同步）；
 * 4. `CalcitePluginRegistry` 双格式发现（App Spec v2 `.calcite/apps/<id>/calcite-app.json` + v1 `.calcite/plugins/<id>/calcite-plugin.json`、`requiresMcp`、`ui:surface` 权限校验）；
 * 5. Daemon `/api/apps`、`/api/apps/trust`、`/api/mcp/import-config` 端到端鉴权、Origin 拦截与功能闭环。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  BUILTIN_CALCITE_APPS,
  BUILTIN_CALCITE_SURFACES,
  BUILTIN_CODEX_AGENT_PLUGIN_MANIFEST,
  BUILTIN_DOCUMENT_HANDLERS,
  CALCITE_RESOURCE_SCHEMES,
  buildResourceUri,
  getBuiltinCalciteApp,
  isCalciteResourceUri,
  matchDocumentHandlers,
  parseResourceUri,
  resolveDocumentHandler,
  type ActiveContextSnapshot,
  type CalciteAppManifest,
} from "@calcite/contract";
import { CalcitePluginRegistry, PluginNotTrustedError } from "@calcite/node-agent";
import { createRpcRouterV2 } from "@calcite/rpc";
import { CalciteDaemonServer } from "@calcite/daemon";

function withTempDir<T>(prefix: string, fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return Promise.resolve(fn(dir)).finally(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
}

describe("Kernel v2 · ResourceUri Primitives", () => {
  it("parses and builds all 12 schemes cleanly while rejecting traversal and NUL bytes", () => {
    assert.equal(CALCITE_RESOURCE_SCHEMES.length, 12);
    for (const scheme of CALCITE_RESOURCE_SCHEMES) {
      const built = buildResourceUri({
        scheme,
        authority: "main",
        path: "dir/sub/file.ts",
        query: { line: 42, staged: true },
        fragment: "L42",
      });
      assert.equal(isCalciteResourceUri(built), true, `scheme ${scheme} must round-trip`);
      const parsed = parseResourceUri(built);
      assert.ok(parsed);
      assert.equal(parsed.scheme, scheme);
      assert.equal(parsed.authority, "main");
      assert.equal(parsed.path, "/dir/sub/file.ts");
      assert.deepEqual(parsed.query, { line: "42", staged: "true" });
      assert.equal(parsed.fragment, "L42");
    }

    // Traversal, encoded traversal, NUL byte, unknown scheme, Windows drive escape
    for (const bad of [
      "workspace://ws/../secret.txt",
      "workspace://ws/%2e%2e/secret.txt",
      "workspace://ws/a/b/../../etc/passwd",
      "workspace://ws/file\0.txt",
      "workspace://ws/file%00.txt",
      "workspace://ws/C:/Windows/win.ini",
      "http://example.com/file.txt",
      "file:///etc/passwd",
      "not-a-uri",
    ]) {
      assert.equal(parseResourceUri(bad), null, `must reject unsafe URI: ${bad}`);
      assert.equal(isCalciteResourceUri(bad), false);
    }

    assert.throws(() => buildResourceUri({ scheme: "workspace", authority: "ws", path: "../escape" }));
    assert.throws(() => buildResourceUri({ scheme: "workspace", authority: "ws", path: "a\0b" }));
  });
});

describe("Kernel v2 · DocumentHandler Pure Router & BUILTIN_CALCITE_APPS Invariants", () => {
  it("routes workspace/graph/git-diff/blob/excalidraw URIs deterministically by scheme, compound ext, MIME, priority, and preferredHandlerId", () => {
    // Compound extension .excalidraw.md beats generic .md code-editor
    const excal = resolveDocumentHandler("workspace://default/docs/arch.excalidraw.md", BUILTIN_DOCUMENT_HANDLERS);
    assert.equal(excal?.id, "handler:excalidraw-board");

    // Preferred override allows opening .excalidraw.md in code-editor when explicitly requested
    const excalAsCode = resolveDocumentHandler("workspace://default/docs/arch.excalidraw.md", BUILTIN_DOCUMENT_HANDLERS, {
      preferredHandlerId: "handler:code-editor",
    });
    assert.equal(excalAsCode?.id, "handler:code-editor");

    // Plain .ts -> code-editor
    assert.equal(resolveDocumentHandler("workspace://default/src/app.ts", BUILTIN_DOCUMENT_HANDLERS)?.id, "handler:code-editor");

    // .calcite.json -> flow-canvas-file (priority 100 > code-editor 50); graph:// -> flow-canvas
    assert.equal(resolveDocumentHandler("workspace://default/demo.calcite.json", BUILTIN_DOCUMENT_HANDLERS)?.id, "handler:flow-canvas-file");
    assert.equal(resolveDocumentHandler("graph://g-main", BUILTIN_DOCUMENT_HANDLERS)?.id, "handler:flow-canvas");
    assert.equal(resolveDocumentHandler("knowledge://kb/main", BUILTIN_DOCUMENT_HANDLERS)?.id, "handler:data-knowledge");
    assert.equal(resolveDocumentHandler("workspace://default/metrics.csv", BUILTIN_DOCUMENT_HANDLERS)?.id, "handler:data-table-file");

    // git-diff:// -> diff-viewer
    assert.equal(resolveDocumentHandler("git-diff://head/src/app.ts?staged=1", BUILTIN_DOCUMENT_HANDLERS)?.id, "handler:diff-viewer");

    // blob:// without extension routed via MIME type
    assert.equal(
      resolveDocumentHandler("blob://sha256/abcdef", BUILTIN_DOCUMENT_HANDLERS, { mimeType: "image/webp" })?.id,
      "handler:image-studio",
    );
    assert.equal(
      resolveDocumentHandler("blob://sha256/123456", BUILTIN_DOCUMENT_HANDLERS, { mimeType: "video/mp4" })?.id,
      "handler:media-player",
    );

    // Invalid traversal URI returns empty matches
    assert.deepEqual(matchDocumentHandlers("workspace://default/../secret.ts", BUILTIN_DOCUMENT_HANDLERS), []);
  });

  it("enforces BUILTIN_CALCITE_APPS uniqueness, deep-freeze, core vs detachable split, and codex-agent parity", () => {
    assert.ok(Object.isFrozen(BUILTIN_CALCITE_APPS));
    assert.equal(BUILTIN_CALCITE_APPS.length, 23);

    const appIds = new Set(BUILTIN_CALCITE_APPS.map((a) => a.id));
    assert.equal(appIds.size, BUILTIN_CALCITE_APPS.length, "app IDs must be unique");

    const surfaceIds = new Set(BUILTIN_CALCITE_SURFACES.map((s) => s.id));
    assert.equal(surfaceIds.size, BUILTIN_CALCITE_SURFACES.length, "surface IDs must be unique");

    const handlerIds = new Set(BUILTIN_DOCUMENT_HANDLERS.map((h) => h.id));
    assert.equal(handlerIds.size, BUILTIN_DOCUMENT_HANDLERS.length, "handler IDs must be unique");

    const coreApps = BUILTIN_CALCITE_APPS.filter((a) => !a.detachable);
    const detachableApps = BUILTIN_CALCITE_APPS.filter((a) => a.detachable);
    assert.equal(coreApps.length, 7);
    assert.equal(detachableApps.length, 16);

    // Verify codex-agent stays synced with BUILTIN_CODEX_AGENT_PLUGIN_MANIFEST
    const codexApp = getBuiltinCalciteApp("builtin:codex-agent");
    assert.ok(codexApp);
    assert.equal(codexApp.detachable, true);
    assert.equal(
      codexApp.contributes?.agentRuntimes?.[0]?.defaultCommand,
      BUILTIN_CODEX_AGENT_PLUGIN_MANIFEST.contributes?.agentRuntimes?.[0]?.defaultCommand,
    );

    // Compile-time + runtime check on ActiveContextSnapshot shape
    const ctx: ActiveContextSnapshot = {
      uri: "workspace://default/src/index.ts",
      surfaceId: "surface:code-editor",
      filePath: "src/index.ts",
      selectionRange: { startLine: 1, endLine: 10 },
      diagnostics: [{ severity: "error", message: "Example", line: 3 }],
      updatedAt: Date.now(),
    };
    assert.equal(ctx.surfaceId, "surface:code-editor");
  });
});

describe("Kernel v2 · Unified CalcitePluginRegistry (App Spec v2 + Plugin Spec v1)", () => {
  it("discovers .calcite/apps/*/calcite-app.json (v2) alongside .calcite/plugins/*/calcite-plugin.json (v1) and validates requiresMcp & trust", async () => {
    await withTempDir("calcite-k0-registry-", async (root) => {
      const wsDir = join(root, "ws");
      const userAppsDir = join(root, "user-apps");

      // 1) Workspace App Spec v2 manifest with ui:surface + requiresMcp + custom surface & handler
      const v2Dir = join(wsDir, ".calcite", "apps", "pdf-annotator");
      mkdirSync(v2Dir, { recursive: true });
      const v2Manifest: CalciteAppManifest = {
        id: "ws:pdf-annotator",
        name: "PDF Annotator",
        version: "0.2.0",
        apiVersion: "2",
        kind: "workspace",
        category: "editor",
        detachable: true,
        description: "Local PDF reader & margin annotator.",
        descriptionZh: "本地 PDF 阅读与批注应用。",
        permissions: ["ui:surface", "fs:read"],
        requiresMcp: ["mcp-pdf-ocr"],
        contributes: {
          surfaces: [{
            id: "surface:pdf-annotator",
            appId: "ws:pdf-annotator",
            role: "editor",
            labels: { zh: "PDF 批注器", en: "PDF Annotator" },
            allowedSlots: ["main", "floating"],
            defaultSlot: "main",
            instanceMode: "per-resource",
            keepAlive: "unmount-on-blur",
            onWorkspaceSwitch: "close",
            detachable: true,
            icon: "file-text",
            order: 310,
          }],
          documentHandlers: [{
            id: "handler:pdf-annotator",
            appId: "ws:pdf-annotator",
            surfaceId: "surface:pdf-annotator",
            labels: { zh: "PDF 批注器", en: "PDF Annotator" },
            schemes: ["workspace", "artifact"],
            extensions: [".pdf"],
            priority: 95,
            capabilities: ["read", "annotate"],
          }],
        },
      };
      writeFileSync(join(v2Dir, "calcite-app.json"), JSON.stringify(v2Manifest, null, 2), "utf8");

      // 2) Legacy v1 plugin requesting high-risk exec permission
      const v1Dir = join(wsDir, ".calcite", "plugins", "legacy-runner");
      mkdirSync(v1Dir, { recursive: true });
      writeFileSync(
        join(v1Dir, "calcite-plugin.json"),
        JSON.stringify({
          id: "ws:legacy-runner",
          name: "Legacy Runner",
          version: "1.0.0",
          apiVersion: "1",
          permissions: ["exec"],
        }),
        "utf8",
      );

      // 3) User-scoped v2 app in userAppsDir
      const uAppDir = join(userAppsDir, "theme-nord");
      mkdirSync(uAppDir, { recursive: true });
      writeFileSync(
        join(uAppDir, "calcite-app.json"),
        JSON.stringify({
          id: "user:theme-nord",
          name: "Nord Theme",
          version: "1.0.0",
          apiVersion: "2",
          kind: "user",
          category: "theme",
          detachable: true,
          permissions: ["ui:surface"],
        }),
        "utf8",
      );

      const registry = new CalcitePluginRegistry({ workspaceDir: wsDir, userAppsDir });
      const pdfRec = registry.get("ws:pdf-annotator");
      assert.ok(pdfRec);
      assert.equal(pdfRec.manifest.apiVersion, "2");
      assert.deepEqual(pdfRec.manifest.requiresMcp, ["mcp-pdf-ocr"]);
      assert.equal(pdfRec.requiresTrust, false, "ui:surface + fs:read should not require high-risk trust");
      assert.equal(pdfRec.trusted, true);

      const userThemeRec = registry.get("user:theme-nord");
      assert.ok(userThemeRec);
      assert.equal(userThemeRec.source, "user");

      const legacyRec = registry.get("ws:legacy-runner");
      assert.ok(legacyRec);
      assert.equal(legacyRec.requiresTrust, true);
      assert.equal(legacyRec.trusted, false);
      assert.throws(() => registry.assertTrusted("ws:legacy-runner"), PluginNotTrustedError);

      registry.setTrusted("ws:legacy-runner", true);
      assert.equal(registry.assertTrusted("ws:legacy-runner").trusted, true);
    });
  });
});

describe("Kernel v2 · Daemon /api/apps & /api/mcp/import-config HTTP Separation", () => {
  it("enforces Bearer/Origin guards and serves /api/apps, /api/apps/trust, and /api/mcp/import-config cleanly", async () => {
    await withTempDir("calcite-k0-http-", async (workspaceDir) => {
      // Seed a workspace v2 app requesting exec + a .vscode/mcp.json config
      const appDir = join(workspaceDir, ".calcite", "apps", "custom-exec-app");
      mkdirSync(appDir, { recursive: true });
      writeFileSync(
        join(appDir, "calcite-app.json"),
        JSON.stringify({
          id: "ws:custom-exec-app",
          name: "Custom Exec App",
          version: "0.1.0",
          apiVersion: "2",
          kind: "workspace",
          category: "tool",
          detachable: true,
          permissions: ["ui:surface", "exec"],
          requiresMcp: ["filesystem"],
        }),
        "utf8",
      );
      mkdirSync(join(workspaceDir, ".vscode"), { recursive: true });
      writeFileSync(
        join(workspaceDir, ".vscode", "mcp.json"),
        JSON.stringify({
          servers: {
            filesystem: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "."] },
          },
        }),
        "utf8",
      );

      const router = createRpcRouterV2({ workspaceDir, version: "0.4.0-k0" });
      const server = new CalciteDaemonServer({ workspace: workspaceDir, router, port: 0 });
      const addr = await server.start();
      const baseUrl = `http://${addr.host}:${addr.port}`;

      try {
        // 1) Unauthenticated -> 401; bad origin -> 403
        const noAuth = await fetch(`${baseUrl}/api/apps`);
        assert.equal(noAuth.status, 401);
        const badOrigin = await fetch(`${baseUrl}/api/apps`, {
          headers: { authorization: `Bearer ${addr.token}`, origin: "https://evil.example.com" },
        });
        assert.equal(badOrigin.status, 403);
        const noAuthMcp = await fetch(`${baseUrl}/api/mcp/import-config`, { method: "POST", body: "{}" });
        assert.equal(noAuthMcp.status, 401);

        // 2) GET /api/apps returns builtinApps (21) + discovered apps
        const appsRes = await fetch(`${baseUrl}/api/apps`, {
          headers: { authorization: `Bearer ${addr.token}` },
        });
        assert.equal(appsRes.status, 200);
        const appsJson = (await appsRes.json()) as {
          ok: boolean;
          builtinApps: CalciteAppManifest[];
          apps: Array<{ manifest: { id: string; requiresMcp?: string[] }; trusted: boolean }>;
        };
        assert.equal(appsJson.ok, true);
        assert.equal(appsJson.builtinApps.length, 23);
        const customApp = appsJson.apps.find((a) => a.manifest.id === "ws:custom-exec-app");
        assert.ok(customApp);
        assert.equal(customApp.trusted, false);
        assert.deepEqual(customApp.manifest.requiresMcp, ["filesystem"]);

        // 3) POST /api/apps/trust persists trust cleanly (supports appId)
        const trustRes = await fetch(`${baseUrl}/api/apps/trust`, {
          method: "POST",
          headers: { authorization: `Bearer ${addr.token}`, "content-type": "application/json" },
          body: JSON.stringify({ appId: "ws:custom-exec-app", trusted: true }),
        });
        assert.equal(trustRes.status, 200);
        const trustJson = (await trustRes.json()) as { ok: boolean; trusted: boolean; appId: string };
        assert.equal(trustJson.ok, true);
        assert.equal(trustJson.appId, "ws:custom-exec-app");
        assert.equal(trustJson.trusted, true);

        // 4) POST /api/mcp/import-config imports .vscode/mcp.json cleanly & blocks traversal
        const mcpRes = await fetch(`${baseUrl}/api/mcp/import-config`, {
          method: "POST",
          headers: { authorization: `Bearer ${addr.token}`, "content-type": "application/json" },
          body: JSON.stringify({ path: ".vscode/mcp.json", apply: false }),
        });
        assert.equal(mcpRes.status, 200);
        const mcpJson = (await mcpRes.json()) as { ok: boolean; servers: Array<{ id: string }> };
        assert.equal(mcpJson.ok, true);
        assert.deepEqual(mcpJson.servers.map((s) => s.id), ["filesystem"]);

        const mcpTraversal = await fetch(`${baseUrl}/api/mcp/import-config`, {
          method: "POST",
          headers: { authorization: `Bearer ${addr.token}`, "content-type": "application/json" },
          body: JSON.stringify({ path: "../outside.json" }),
        });
        assert.equal(mcpTraversal.status, 400);
      } finally {
        await server.close("k0_test_done");
      }
    });
  });
});
