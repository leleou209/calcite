/**
 * Stage K3 · Open-Standard LSP Semantic Engine & `/api/lsp/*` HTTP Service Tests.
 *
 * Covers:
 * 1. Built-in TypeScript LanguageService: real syntax + type diagnostics, hover + JSDoc,
 *    cross-file Go-to-Definition, ranked semantic property completions & in-memory overlay edits;
 * 2. Built-in JSON analyzer (line/column parse error vs clean JSON);
 * 3. Built-in Markdown analyzer (broken local link diagnostics, heading completions & local link Go-to-Definition);
 * 4. Open-standard Stdio JSON-RPC 2.0 `Content-Length` framing (UTF-8 CJK, split chunks, multi-frame)
 *    + live `StdioLspClient` round-trip against an inline stdio mock LSP server with clean `dispose()` (0 orphans);
 * 5. Live HTTP `/api/lsp/{status,diagnostics,hover,definition,completions}` + 401/403/405 & path-traversal rejection.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUILTIN_LSP_PROVIDERS,
  LspMessageParser,
  StdioLspClient,
  WorkspaceLspManager,
  encodeLspMessage,
  probeAvailableLspServers,
} from "@calcite/node-agent";
import {
  disposeAllLspManagers,
  handleLspHttpRequest,
} from "../../apps/daemon/src/modules/lsp/lsp-http-service.ts";

function mkTempWorkspace(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createTsFixtureWorkspace(ws: string): void {
  mkdirSync(join(ws, "src"), { recursive: true });
  writeFileSync(
    join(ws, "src", "greeter.ts"),
    [
      "export interface UserProfile {",
      "  readonly id: string;",
      "  name: string;",
      "  email: string;",
      "}",
      "",
      "/** Formats a friendly greeting for a user. */",
      "export function greetUser(user: UserProfile): string {",
      "  return `Hello, ${user.name}!`;",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(ws, "src", "main.ts"),
    [
      'import { greetUser, type UserProfile } from "./greeter.ts";',
      "",
      "const alice: UserProfile = { id: 'u1', name: 'Alice', email: 'a@example.com' };",
      "export const message: string = greetUser(alice);",
      "export const broken: number = greetUser(alice);",
      "",
    ].join("\n"),
    "utf8",
  );
}

test("K3(1) Built-in TypeScript analyzer: diagnostics, hover + JSDoc, cross-file definition, completions & overlay", async () => {
  const ws = mkTempWorkspace("calcite-k3-ts-");
  const mgr = new WorkspaceLspManager(ws);
  try {
    createTsFixtureWorkspace(ws);

    // 1) Real semantic type error on line 5 (`string` not assignable to `number`)
    const diagRes = await mgr.getDiagnostics("src/main.ts");
    assert.equal(diagRes.provider, "typescript");
    assert.ok(diagRes.diagnostics.length >= 1, "expected TypeScript type mismatch diagnostic");
    const typeErr = diagRes.diagnostics.find((d) => d.line === 5 && d.severity === "error");
    assert.ok(typeErr, `expected line 5 error, got: ${JSON.stringify(diagRes.diagnostics)}`);
    assert.equal(typeErr.source, "typescript");
    assert.equal(typeErr.code, 2322);

    // 2) In-memory overlay clears error immediately without writing disk
    const fixedOverlay = [
      'import { greetUser, type UserProfile } from "./greeter.ts";',
      "",
      "const alice: UserProfile = { id: 'u1', name: 'Alice', email: 'a@example.com' };",
      "export const message: string = greetUser(alice);",
      "",
    ].join("\n");
    const cleanRes = await mgr.getDiagnostics("src/main.ts", fixedOverlay);
    assert.equal(cleanRes.diagnostics.filter((d) => d.severity === "error").length, 0);

    // 3) Real type hover + JSDoc on `greetUser` (line 4, column 34)
    const hover = await mgr.getHover("src/main.ts", 4, 34, fixedOverlay);
    assert.ok(hover, "expected non-null hover on greetUser");
    assert.match(hover.contents, /greetUser/);
    assert.match(hover.contents, /UserProfile/);
    assert.match(hover.contents, /Formats a friendly greeting/);

    // 4) Real cross-file Go-to-Definition (`src/main.ts` -> `src/greeter.ts` line 8)
    const defs = await mgr.getDefinition("src/main.ts", 4, 34, fixedOverlay);
    assert.ok(defs.length >= 1, "expected at least 1 definition location");
    assert.equal(defs[0]!.path, "src/greeter.ts");
    assert.equal(defs[0]!.line, 8);

    // 5) Real semantic property completions after `alice.`
    const compOverlay = `${fixedOverlay}const probe = alice.\n`;
    const items = await mgr.getCompletions("src/main.ts", 5, 21, compOverlay);
    const labels = items.map((i) => i.label);
    assert.ok(labels.includes("id") && labels.includes("name") && labels.includes("email"), `got labels: ${labels.join(",")}`);
  } finally {
    mgr.dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("K3(2) Built-in JSON & Markdown analyzers: syntax line/col errors, broken links, heading completions & definition", async () => {
  const ws = mkTempWorkspace("calcite-k3-json-md-");
  const mgr = new WorkspaceLspManager(ws);
  try {
    mkdirSync(join(ws, "docs"), { recursive: true });
    writeFileSync(join(ws, "docs", "target.md"), "# Target Doc\n", "utf8");

    // JSON invalid vs valid
    const badJson = '{\n  "name": "calcite",\n  "broken": \n}\n';
    const jsonErr = await mgr.getDiagnostics("config.json", badJson);
    assert.equal(jsonErr.provider, "json");
    assert.equal(jsonErr.diagnostics.length, 1);
    assert.equal(jsonErr.diagnostics[0]!.severity, "error");
    assert.equal(jsonErr.diagnostics[0]!.source, "json");
    assert.ok(jsonErr.diagnostics[0]!.line >= 3);

    const okJson = await mgr.getDiagnostics("config.json", '{"ok":true}');
    assert.equal(okJson.diagnostics.length, 0);

    // Markdown broken link + valid link + fenced code ignored + heading completion + link definition
    const md = [
      "# Calcite Kernel Guide",
      "## Architecture Overview",
      "See [Valid](./target.md) and [Missing](./nope.md) and [Web](https://example.com).",
      "```md",
      "[IgnoredInFence](./also-ignored.md)",
      "```",
      "",
    ].join("\n");
    const mdDiags = await mgr.getDiagnostics("docs/guide.md", md);
    assert.equal(mdDiags.provider, "markdown");
    assert.equal(mdDiags.diagnostics.length, 1);
    assert.equal(mdDiags.diagnostics[0]!.code, "MD_BROKEN_LINK");
    assert.equal(mdDiags.diagnostics[0]!.line, 3);
    assert.match(mdDiags.diagnostics[0]!.message, /\.\/nope\.md/);

    const mdComps = await mgr.getCompletions("docs/guide.md", 3, 1, md);
    assert.ok(mdComps.some((c) => c.label === "#architecture-overview"));

    const mdDefs = await mgr.getDefinition("docs/guide.md", 3, 10, md);
    assert.equal(mdDefs.length, 1);
    assert.equal(mdDefs[0]!.path, "docs/target.md");
    assert.equal(mdDefs[0]!.line, 1);
  } finally {
    mgr.dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("K3(3) Open-standard Stdio JSON-RPC 2.0 Content-Length framing & live StdioLspClient round-trip (zero orphans)", async () => {
  // 1) Framing parser: UTF-8 multi-byte CJK + partial split chunks + two messages concatenated
  const received: Array<Record<string, unknown>> = [];
  const parser = new LspMessageParser((m) => received.push(m));
  const f1 = encodeLspMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { label: "方解石内核" } });
  const f2 = encodeLspMessage({ jsonrpc: "2.0", id: 2, result: { ok: true } });
  const combined = Buffer.concat([f1, f2]);
  parser.push(combined.subarray(0, 11));
  parser.push(combined.subarray(11, f1.byteLength + 7));
  parser.push(combined.subarray(f1.byteLength + 7));
  assert.equal(received.length, 2);
  assert.equal((received[0]!.params as { label: string }).label, "方解石内核");
  assert.equal(received[1]!.id, 2);

  // 2) Live StdioLspClient round-trip with minimal inline Node stdio echo-LSP script
  const ws = mkTempWorkspace("calcite-k3-stdio-");
  const mockServerScript = join(ws, "mock-lsp.mjs");
  writeFileSync(
    mockServerScript,
    [
      "let buf = Buffer.alloc(0);",
      "const send = (obj) => {",
      "  const body = Buffer.from(JSON.stringify(obj), 'utf8');",
      "  process.stdout.write(`Content-Length: ${body.byteLength}\\r\\n\\r\\n`);",
      "  process.stdout.write(body);",
      "};",
      "process.stdin.on('data', (chunk) => {",
      "  buf = Buffer.concat([buf, chunk]);",
      "  while (true) {",
      "    const sep = buf.indexOf('\\r\\n\\r\\n');",
      "    if (sep < 0) return;",
      "    const m = /content-length:\\s*(\\d+)/i.exec(buf.subarray(0, sep).toString('ascii'));",
      "    if (!m) { buf = buf.subarray(sep + 4); continue; }",
      "    const len = Number(m[1]);",
      "    if (buf.byteLength < sep + 4 + len) return;",
      "    const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString('utf8'));",
      "    buf = buf.subarray(sep + 4 + len);",
      "    if (msg.method === 'exit') process.exit(0);",
      "    if (msg.id !== undefined) {",
      "      send({ jsonrpc: '2.0', id: msg.id, result: { echoMethod: msg.method, server: 'mock-stdio-lsp' } });",
      "    }",
      "  }",
      "});",
    ].join("\n"),
    "utf8",
  );

  const client = new StdioLspClient({
    command: process.execPath,
    args: [mockServerScript],
    cwd: ws,
  });
  try {
    client.start();
    assert.equal(client.running, true);
    const initRes = await client.request<{ echoMethod: string; server: string }>("initialize", {
      rootUri: `file:///${ws.replace(/\\/g, "/")}`,
    });
    assert.equal(initRes.echoMethod, "initialize");
    assert.equal(initRes.server, "mock-stdio-lsp");
    client.dispose();
    await client.waitForExit();
    assert.equal(client.running, false);
  } finally {
    client.dispose();
    await client.waitForExit();
    rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  }

  // 3) Fast non-blocking probe returns full external server catalog without crashing
  const probed = probeAvailableLspServers();
  assert.ok(probed.length >= 5);
  assert.ok(probed.some((s) => s.id === "pyright"));
});

test("K3(4) Daemon HTTP `/api/lsp/*`: status, diagnostics, hover, definition, completions + 401/403/405 & path-traversal security", async () => {
  const ws = mkTempWorkspace("calcite-k3-http-");
  createTsFixtureWorkspace(ws);
  const token = "k3-test-bearer-token";

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const sendJson = (status: number, body: unknown): void => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(body));
    };
    const checkOrigin = (): boolean => {
      const origin = req.headers.origin;
      return !origin || origin === "http://127.0.0.1:5173";
    };
    const checkBearer = (): boolean => req.headers.authorization === `Bearer ${token}`;
    void handleLspHttpRequest(req, res, url.pathname, {
      checkOrigin,
      checkBearer,
      sendJson,
      getWorkspaceDir: () => ws,
    });
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  const authHeaders = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };

  try {
    // Auth & Origin gates
    const unauth = await fetch(`${base}/api/lsp/status`);
    assert.equal(unauth.status, 401);

    const badOrigin = await fetch(`${base}/api/lsp/status`, {
      headers: { Authorization: `Bearer ${token}`, Origin: "https://evil.example" },
    });
    assert.equal(badOrigin.status, 403);

    const wrongMethod = await fetch(`${base}/api/lsp/status`, { method: "POST", headers: authHeaders });
    assert.equal(wrongMethod.status, 405);

    // GET /api/lsp/status
    const statusRes = await fetch(`${base}/api/lsp/status`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as {
      ok: boolean;
      builtinProviders: string[];
      externalServers: Array<{ id: string; available: boolean }>;
    };
    assert.equal(statusJson.ok, true);
    assert.deepEqual(statusJson.builtinProviders, [...BUILTIN_LSP_PROVIDERS]);
    assert.ok(statusJson.externalServers.length >= 5);

    // POST /api/lsp/diagnostics
    const diagRes = await fetch(`${base}/api/lsp/diagnostics`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ path: "src/main.ts" }),
    });
    assert.equal(diagRes.status, 200);
    const diagJson = (await diagRes.json()) as { ok: boolean; provider: string; diagnostics: Array<{ line: number }> };
    assert.equal(diagJson.ok, true);
    assert.equal(diagJson.provider, "typescript");
    assert.ok(diagJson.diagnostics.some((d) => d.line === 5));

    // POST /api/lsp/hover
    const hoverRes = await fetch(`${base}/api/lsp/hover`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ path: "src/main.ts", line: 4, column: 34 }),
    });
    assert.equal(hoverRes.status, 200);
    const hoverJson = (await hoverRes.json()) as { ok: boolean; hover: { contents: string } | null };
    assert.ok(hoverJson.hover?.contents.includes("greetUser"));

    // POST /api/lsp/definition
    const defRes = await fetch(`${base}/api/lsp/definition`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ path: "src/main.ts", line: 4, column: 34 }),
    });
    assert.equal(defRes.status, 200);
    const defJson = (await defRes.json()) as { ok: boolean; locations: Array<{ path: string; line: number }> };
    assert.equal(defJson.locations[0]?.path, "src/greeter.ts");
    assert.equal(defJson.locations[0]?.line, 8);

    // POST /api/lsp/completions
    const compRes = await fetch(`${base}/api/lsp/completions`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        path: "src/main.ts",
        line: 5,
        column: 21,
        content: [
          'import { type UserProfile } from "./greeter.ts";',
          "const alice: UserProfile = { id: 'u1', name: 'A', email: 'a@b.c' };",
          "",
          "",
          "const probe = alice.",
        ].join("\n"),
      }),
    });
    assert.equal(compRes.status, 200);
    const compJson = (await compRes.json()) as { ok: boolean; items: Array<{ label: string }> };
    assert.ok(compJson.items.some((i) => i.label === "email"));

    // Security: path traversal & protected paths rejected
    for (const badPath of ["../escape.ts", ".git/config", ".calcite/agent/auth.json", "C:/Windows/win.ini"]) {
      const rej = await fetch(`${base}/api/lsp/diagnostics`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ path: badPath }),
      });
      assert.ok(rej.status === 400 || rej.status === 403, `expected 400/403 for ${badPath}, got ${rej.status}`);
    }
  } finally {
    disposeAllLspManagers();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    rmSync(ws, { recursive: true, force: true });
  }
});
