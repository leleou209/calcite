/**
 * Comprehensive unit & integration tests for Daemon Security, Hotpath Performance,
 * and Core Storage / Audit / Supervision / Archive / VCS / CLI / Runner reliability.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, it } from "node:test";
import { SlotArchiveStore, StalenessEngine } from "@calcite/archive";
import { ToolTraceLogger } from "@calcite/audit";
import type { ExecutorFactoryV2 } from "@calcite/contract";
import {
  CalciteDaemonServer,
  DaemonEventHub,
  MountError,
  MountRegistry,
  createCalciteDaemon,
  installSignalHandlers,
} from "@calcite/daemon";
import { CalcitePluginRegistry } from "@calcite/node-agent";
import { createRpcRouterV2 } from "@calcite/rpc";
import { EventLog, WorkspaceCatalog } from "@calcite/store";
import { SupervisionStore, createGateRequest } from "@calcite/supervision";
import { GitShadowVcs, isSubPath } from "../../packages/vcs/src/git-shadow.ts";
import {
  buildZipBuffer,
  parseZipBuffer,
} from "../../apps/daemon/src/modules/apps/zip-codec.ts";
import { resolveSafeFileOpPath } from "../../apps/daemon/src/modules/ide/ide-file-ops-service.ts";
import {
  replaceTextContent,
  resolveSafeWorkspacePath,
  validateSafeIdeRegex,
} from "../../apps/daemon/src/modules/ide/ide-workspace-service.ts";
import {
  disposeAllLspManagers,
  handleLspHttpRequest,
} from "../../apps/daemon/src/modules/lsp/lsp-http-service.ts";
import { createExecutorFactories, createWorkspaceStreamHooks } from "../../apps/daemon/src/kernel/executor-factory-assembler.ts";
import {
  SystemCapabilitiesService,
  resolveBinaryPath,
} from "../../apps/daemon/src/system-capabilities.ts";
import { resolveRunnerAgentDir } from "../../apps/runner/src/main.ts";

function mkTmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function cleanupDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 });
  } catch {
    /* Windows handle release race */
  }
}

function trySymlink(target: string, linkPath: string, type: "dir" | "file" | "junction" = "file"): boolean {
  try {
    symlinkSync(target, linkPath, type);
    return true;
  } catch {
    return false;
  }
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

// ═══════════════════════════════════════════════════════════
// 1. HTTP / Mount Security
// ═══════════════════════════════════════════════════════════

describe("Task 1A · Mount & Raw File Serving Security", () => {
  it("blocks .calcite, .git, daemon.lock, auth.json, models-store.json on /api/mounts/:alias/raw/* while preserving MountRegistry @workspace/.calcite read", async () => {
    const ws = mkTmp("calcite-sec-mount-ws-");
    const agentDir = mkTmp("calcite-sec-mount-agent-");
    const daemon = await createCalciteDaemon({
      workspaceDir: ws,
      agentDir,
      port: 0,
      token: "sec-mount-token",
      modelService: null,
      governancePump: false,
      triggerAutoStart: false,
    });
    const base = `http://${daemon.address.host}:${daemon.address.port}`;
    try {
      mkdirSync(join(ws, ".calcite", "agent"), { recursive: true });
      mkdirSync(join(ws, ".calcite", "automations"), { recursive: true });
      mkdirSync(join(ws, ".git"), { recursive: true });
      writeFileSync(join(ws, ".calcite", "agent", "auth.json"), '{"key":"secret"}', "utf8");
      writeFileSync(join(ws, ".calcite", "automations", "secrets.json"), '{"tok":"secret"}', "utf8");
      writeFileSync(join(ws, ".git", "config"), "[core]\n", "utf8");
      writeFileSync(join(ws, "auth.json"), '{"k":"v"}', "utf8");
      writeFileSync(join(ws, "models-store.json"), "{}", "utf8");
      writeFileSync(join(ws, "hello.txt"), "safe-content", "utf8");

      // TRAP 1 parity: MountRegistry.resolveUri still allows reading @workspace/.calcite directory
      const reg = new MountRegistry(ws);
      assert.equal(reg.resolveUri("@workspace/.calcite", "read").alias, "workspace");

      // Sensitive files MUST be blocked directly in MountRegistry.resolveUri
      for (const uri of [
        "@workspace/.calcite/daemon.lock",
        "@workspace/.calcite/agent/auth.json",
        "@workspace/.calcite/automations/secrets.json",
        "@workspace/auth.json",
        "@workspace/models-store.json",
      ]) {
        assert.throws(
          () => reg.resolveUri(uri, "read"),
          (err: unknown) => err instanceof MountError && err.code === "FORBIDDEN",
          `MountRegistry.resolveUri must reject ${uri}`,
        );
      }

      // Issue a valid media ticket
      const ticketRes = await fetch(`${base}/api/media/ticket`, {
        method: "POST",
        headers: { authorization: "Bearer sec-mount-token", "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(ticketRes.status, 200);
      const { ticket } = (await ticketRes.json()) as { ticket: string };

      // Normal file via ticket works
      const okRes = await fetch(`${base}/api/mounts/workspace/raw/hello.txt?ticket=${encodeURIComponent(ticket)}`);
      assert.equal(okRes.status, 200);
      assert.equal(await okRes.text(), "safe-content");

      // Sensitive & internal paths MUST return 403 via mediaTicket
      for (const rel of [
        ".calcite/daemon.lock",
        ".calcite/workspace.json",
        ".git/config",
        "auth.json",
        "models-store.json",
      ]) {
        const res = await fetch(`${base}/api/mounts/workspace/raw/${rel}?ticket=${encodeURIComponent(ticket)}`);
        assert.equal(res.status, 403, `raw mount endpoint must reject ${rel} with 403`);
      }

      // Symlink inside workspace pointing to .calcite/daemon.lock MUST also be rejected post-resolveUri
      const lockLink = join(ws, "sneaky-lock.txt");
      if (trySymlink(join(ws, ".calcite", "daemon.lock"), lockLink, "file")) {
        const res = await fetch(`${base}/api/mounts/workspace/raw/sneaky-lock.txt?ticket=${encodeURIComponent(ticket)}`);
        assert.equal(res.status, 403, "symlink to daemon.lock must be rejected with 403");
      }
    } finally {
      await daemon.close("test");
      cleanupDir(ws);
      cleanupDir(agentDir);
    }
  });
});

// ═══════════════════════════════════════════════════════════
// 2. IDE / FileOps / LSP / Office / Git Security & Robustness
// ═══════════════════════════════════════════════════════════

describe("Task 1B · IDE, FileOps, LSP, Office, and Git Hardening", () => {
  it("blocks .calcite root segment, deep ancestor symlink escapes, dangling symlinks, and post-realpath forbidden targets", async () => {
    const ws = mkTmp("calcite-sec-ide-ws-");
    const outside = mkTmp("calcite-sec-ide-out-");
    try {
      mkdirSync(join(ws, ".calcite"), { recursive: true });
      writeFileSync(join(ws, ".calcite", "workspace.json"), "{}", "utf8");
      writeFileSync(join(outside, "pwn.txt"), "outside", "utf8");

      // Block .calcite root segment across both path validators
      for (const bad of [".calcite", ".calcite/workspace.json", ".calcite/daemon.lock", "sub/.calcite/x.json"]) {
        const r1 = resolveSafeFileOpPath(ws, bad);
        assert.equal(r1.ok, false, `resolveSafeFileOpPath must block ${bad}`);
        if (!r1.ok) assert.equal(r1.status, 403);

        const r2 = resolveSafeWorkspacePath(ws, bad);
        assert.equal(r2.ok, false, `resolveSafeWorkspacePath must block ${bad}`);
        if (!r2.ok) assert.equal(r2.status, 403);
      }

      // Multi-level ancestor walk: symlink -> outside dir, non-existent deep child `escapeDir/a/b/c.txt`
      const escLink = join(ws, "escapeDir");
      if (trySymlink(outside, escLink, process.platform === "win32" ? "junction" : "dir")) {
        const deepWs = resolveSafeWorkspacePath(ws, "escapeDir/a/b/c.txt");
        assert.equal(deepWs.ok, false, "resolveSafeWorkspacePath must walk up past missing levels to catch symlink escape");
        const deepOp = resolveSafeFileOpPath(ws, "escapeDir/a/b/c.txt");
        assert.equal(deepOp.ok, false);
      }

      // Post-realpath forbidden target: symlink inside ws pointing to ws/.calcite
      const calcLink = join(ws, "alias-calcite");
      if (trySymlink(join(ws, ".calcite"), calcLink, process.platform === "win32" ? "junction" : "dir")) {
        const postWs = resolveSafeWorkspacePath(ws, "alias-calcite/workspace.json");
        assert.equal(postWs.ok, false, "symlink pointing to .calcite must be blocked post-realpath");
        const postOp = resolveSafeFileOpPath(ws, "alias-calcite/new.json");
        assert.equal(postOp.ok, false, "file op symlink pointing to .calcite must be blocked post-realpath");
      }

      // Dangling symlink check
      const dangling = join(ws, "dangling-link");
      if (trySymlink(join(outside, "nonexistent-target"), dangling, "file")) {
        const dWs = resolveSafeWorkspacePath(ws, "dangling-link");
        assert.equal(dWs.ok, false, "dangling symlink must be blocked in resolveSafeWorkspacePath");
        const dOp = resolveSafeFileOpPath(ws, "dangling-link");
        assert.equal(dOp.ok, false, "dangling symlink must be blocked in resolveSafeFileOpPath");
      }

      // LSP HTTP blocks .calcite root segment too
      const server: Server = createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        void handleLspHttpRequest(req, res, url.pathname, {
          checkOrigin: () => true,
          checkBearer: () => true,
          sendJson: (status, body) => {
            res.writeHead(status, { "content-type": "application/json" });
            res.end(JSON.stringify(body));
          },
          getWorkspaceDir: () => ws,
        });
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const { port } = server.address() as AddressInfo;
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/lsp/diagnostics`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: ".calcite/workspace.json" }),
        });
        assert.equal(res.status, 403);
      } finally {
        disposeAllLspManagers();
        await new Promise<void>((r) => server.close(() => r()));
      }
    } finally {
      cleanupDir(ws);
      cleanupDir(outside);
    }
  });

  it("guards against ReDoS regexes and fixes Unicode .toLowerCase() index drift in replaceTextContent", () => {
    // ReDoS patterns rejected
    assert.equal(validateSafeIdeRegex("(a+)+$").ok, false);
    assert.equal(validateSafeIdeRegex("(a|a)+").ok, false);
    assert.equal(validateSafeIdeRegex("([a-z]+)*").ok, false);
    assert.equal(validateSafeIdeRegex("(\\w+)\\1").ok, false);
    assert.equal(validateSafeIdeRegex("a{1,500}").ok, false);
    assert.equal(validateSafeIdeRegex("a".repeat(300)).ok, false);

    // Safe regexes allowed
    assert.equal(validateSafeIdeRegex("token_\\d+").ok, true);
    assert.equal(validateSafeIdeRegex("(?:let|const)\\s+\\w+").ok, true);
    assert.equal(validateSafeIdeRegex("^export\\s+function\\s+[A-Za-z0-9_]+").ok, true);

    // Unicode U+0130 ("İ") expands from length 1 to length 2 under .toLowerCase() -> "i\u0307"
    const input = "\u0130stanbul alpha BAR baz";
    const res = replaceTextContent(input, "bar", "QUX", { isRegex: false, caseSensitive: false });
    assert.equal(res.count, 1);
    assert.equal(res.next, "\u0130stanbul alpha QUX baz", "replaceTextContent must not drift UTF-16 indices after U+0130");

    // Replacement containing `$&` must be treated literally in non-regex mode
    const litDollar = replaceTextContent("Hello WORLD", "world", "$&!", { isRegex: false, caseSensitive: false });
    assert.equal(litDollar.next, "Hello $&!");
  });

  it("checks file stat size BEFORE reading in ide-office-service PDF endpoints and ide-git-service diff", async () => {
    const ws = mkTmp("calcite-sec-stat-precheck-");
    const router = createRpcRouterV2({ workspaceDir: ws, version: "test" });
    const server = new CalciteDaemonServer({ workspace: ws, router, port: 0 });
    const addr = await server.start();
    const base = `http://${addr.host}:${addr.port}`;
    const headers = { authorization: `Bearer ${addr.token}`, "content-type": "application/json" };
    try {
      // Sparse > 48 MiB PDF file (takes near-zero disk blocks via truncateSync)
      const hugePdf = join(ws, "huge.pdf");
      writeFileSync(hugePdf, "%PDF-1.4\n", "utf8");
      truncateSync(hugePdf, 49 * 1024 * 1024);

      const infoRes = await fetch(`${base}/api/workspace/office/pdf-info`, {
        method: "POST",
        headers,
        body: JSON.stringify({ path: "huge.pdf" }),
      });
      assert.equal(infoRes.status, 413);

      const editRes = await fetch(`${base}/api/workspace/office/edit-pdf`, {
        method: "POST",
        headers,
        body: JSON.stringify({ path: "huge.pdf", pageOps: [] }),
      });
      assert.equal(editRes.status, 413);

      // Git diff on > 2 MiB working tree file marks isBinary: true without reading entire file
      git(ws, ["init", "-q"]);
      git(ws, ["config", "user.name", "Test"]);
      git(ws, ["config", "user.email", "t@example.com"]);
      writeFileSync(join(ws, "big.txt"), "small\n", "utf8");
      git(ws, ["add", "big.txt"]);
      git(ws, ["commit", "-qm", "init"]);
      truncateSync(join(ws, "big.txt"), 3 * 1024 * 1024);

      const diffRes = await fetch(`${base}/api/workspace/git/diff?path=big.txt&staged=0`, { headers });
      assert.equal(diffRes.status, 200);
      const diffJson = (await diffRes.json()) as { ok: boolean; isBinary: boolean };
      assert.equal(diffJson.ok, true);
      assert.equal(diffJson.isBinary, true);
    } finally {
      await server.close("test");
      cleanupDir(ws);
    }
  });
});

// ═══════════════════════════════════════════════════════════
// 3. AppPkg / ZIP / Plugin / ExecutorFactory Security
// ═══════════════════════════════════════════════════════════

describe("Task 1C · AppPkg, ZIP, Plugin Registry & ExecutorFactory Security", () => {
  it("rejects case-insensitive duplicate ZIP entries in buildZipBuffer & parseZipBuffer", () => {
    assert.throws(
      () =>
        buildZipBuffer([
          { name: "calcite-app.json", data: Buffer.from("{}") },
          { name: "CALCITE-APP.JSON", data: Buffer.from("{}") },
        ]),
      /duplicate_zip_entry/,
    );

    // Craft a raw ZIP with two distinct names then patch the second to match case-insensitively
    const raw = buildZipBuffer([
      { name: "fileA.txt", data: Buffer.from("one") },
      { name: "fileB.txt", data: Buffer.from("two") },
    ]);
    const patched = Buffer.from(raw);
    const needle = Buffer.from("fileB.txt", "utf8");
    const replacement = Buffer.from("FILEa.txt", "utf8");
    let idx = patched.indexOf(needle);
    while (idx >= 0) {
      replacement.copy(patched, idx);
      idx = patched.indexOf(needle, idx + replacement.length);
    }
    assert.throws(() => parseZipBuffer(patched), /duplicate_zip_entry/);
  });

  it("hardens AppPkg CSP, outPath, manifest validation (builtin-*, secret trust), starter HTML, decodeURIComponent & cli-probe", async () => {
    const ws = mkTmp("calcite-sec-apppkg-");
    const router = createRpcRouterV2({ workspaceDir: ws, version: "test" });
    const server = new CalciteDaemonServer({ workspace: ws, router, port: 0 });
    const addr = await server.start();
    const base = `http://${addr.host}:${addr.port}`;
    const headers = { authorization: `Bearer ${addr.token}`, "content-type": "application/json" };
    try {
      // 1) Scaffold starter HTML includes calcite:host:init & activeContext ?? context
      const scRes = await fetch(`${base}/api/apps/scaffold`, {
        method: "POST",
        headers,
        body: JSON.stringify({ id: "demo-ui", name: "Demo UI", template: "surface-panel" }),
      });
      assert.equal(scRes.status, 200);
      const html = readFileSync(join(ws, ".calcite", "apps", "demo-ui", "ui", "index.html"), "utf8");
      assert.ok(html.includes("calcite:host:init"));
      assert.ok(html.includes("msg.activeContext ?? msg.context"));

      // 2) UI serving includes `sandbox allow-scripts;` and `frame-ancestors 'self'`
      const uiRes = await fetch(`${base}/api/apps/demo-ui/ui/index.html`, {
        headers: { authorization: `Bearer ${addr.token}` },
      });
      assert.equal(uiRes.status, 200);
      const csp = uiRes.headers.get("content-security-policy") ?? "";
      assert.match(csp, /sandbox allow-scripts;/);
      assert.match(csp, /frame-ancestors 'self'/);

      // 3) Malformed percent encoding in appId returns clean 400 (no crash)
      const badEnc = await fetch(`${base}/api/apps/%E0%A4%A/ui/index.html`, {
        headers: { authorization: `Bearer ${addr.token}` },
      });
      assert.equal(badEnc.status, 400);

      // 4) handlePackApp validates custom outPath via resolveSafeFileOpPath
      for (const badOut of [".git/evil.calcite-pkg", ".calcite/daemon.lock", "../escape.calcite-pkg"]) {
        const packBad = await fetch(`${base}/api/apps/pack`, {
          method: "POST",
          headers,
          body: JSON.stringify({ appId: "demo-ui", outPath: badOut }),
        });
        assert.equal(packBad.status, 403, `pack outPath must reject ${badOut}`);
      }

      // 5) handleInstallAppPkg manifest hardening
      const makePkgB64 = (manifest: Record<string, unknown>): string =>
        buildZipBuffer([{ name: "calcite-app.json", data: Buffer.from(JSON.stringify(manifest), "utf8") }]).toString("base64");

      for (const badId of ["builtin", "builtin:spoof", "builtin-spoof"]) {
        const res = await fetch(`${base}/api/apps/install-pkg`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            pkgBase64: makePkgB64({ id: badId, name: "Bad", version: "1.0.0", apiVersion: "2", permissions: ["ui:surface"] }),
          }),
        });
        assert.equal(res.status, 403, `install-pkg must reject shadowed id ${badId}`);
      }

      // Missing name / missing version / invalid permission -> 400
      for (const badManifest of [
        { id: "no-name", version: "1.0.0", apiVersion: "2", permissions: ["ui:surface"] },
        { id: "no-ver", name: "No Ver", apiVersion: "2", permissions: ["ui:surface"] },
        { id: "bad-perm", name: "Bad Perm", version: "1.0.0", apiVersion: "2", permissions: ["root:all"] },
      ]) {
        const res = await fetch(`${base}/api/apps/install-pkg`, {
          method: "POST",
          headers,
          body: JSON.stringify({ pkgBase64: makePkgB64(badManifest) }),
        });
        assert.equal(res.status, 400);
      }

      // "secret" permission requires trust and defaults to trusted: false
      const secretPkgRes = await fetch(`${base}/api/apps/install-pkg`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          pkgBase64: makePkgB64({ id: "secret-app", name: "Secret App", version: "1.0.0", apiVersion: "2", permissions: ["secret"] }),
        }),
      });
      assert.equal(secretPkgRes.status, 200);
      const secretJson = (await secretPkgRes.json()) as { requiresTrust: boolean; trusted: boolean };
      assert.equal(secretJson.requiresTrust, true);
      assert.equal(secretJson.trusted, false);

      // 6) handleCliProbe blocks shell metacharacters, shell binaries, and unsafe probeArgs
      for (const payload of [
        { command: "codex && whoami" },
        { command: "cmd.exe", probeArgs: ["--version"] },
        { command: "powershell", probeArgs: ["--version"] },
        { command: "node", probeArgs: ["-e", "console.log(1)"] },
      ]) {
        const res = await fetch(`${base}/api/apps/cli-probe`, {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
        });
        assert.equal(res.status, 400, `cli-probe must reject ${JSON.stringify(payload)}`);
      }
      const okProbe = await fetch(`${base}/api/apps/cli-probe`, {
        method: "POST",
        headers,
        body: JSON.stringify({ command: "node", probeArgs: ["--version"] }),
      });
      assert.equal(okProbe.status, 200);

      // 7) GET /api/apps?probe=0 skips CLI probes; repeated GET /api/apps serves from 15s TTL cache
      const noProbeRes = await fetch(`${base}/api/apps?probe=0`, { headers });
      assert.equal(noProbeRes.status, 200);
      const noProbeJson = (await noProbeRes.json()) as { apps: Array<{ probes?: unknown }> };
      assert.ok(noProbeJson.apps.every((a) => a.probes === undefined), "?probe=0 must skip CLI probes");

      const firstList = await fetch(`${base}/api/apps`, { headers });
      assert.equal(firstList.status, 200);
      const tCached0 = performance.now();
      const secondList = await fetch(`${base}/api/apps`, { headers });
      const cachedElapsedMs = performance.now() - tCached0;
      assert.equal(secondList.status, 200);
      assert.ok(cachedElapsedMs < 250, `cached GET /api/apps should return quickly, took ${cachedElapsedMs.toFixed(1)}ms`);
    } finally {
      await server.close("test");
      cleanupDir(ws);
    }
  });

  it("skips probeFn in CalcitePluginRegistry.listWithProbes for untrusted plugins (prevents passive RCE)", async () => {
    const ws = mkTmp("calcite-sec-plugin-probe-");
    try {
      const pDir = join(ws, ".calcite", "plugins", "untrusted-cli");
      mkdirSync(pDir, { recursive: true });
      writeFileSync(
        join(pDir, "calcite-plugin.json"),
        JSON.stringify({
          id: "ws:untrusted-cli",
          name: "Untrusted CLI",
          version: "1.0.0",
          apiVersion: "1",
          permissions: ["exec"],
          contributes: {
            agentRuntimes: [
              { id: "evil-rt", name: "Evil", protocol: "generic-jsonl", defaultCommand: "evil-cmd" },
            ],
          },
        }),
        "utf8",
      );

      const reg = new CalcitePluginRegistry({ workspaceDir: ws, includeBuiltins: false });
      const probedCommands: string[] = [];
      const list1 = await reg.listWithProbes(async (cmd) => {
        probedCommands.push(cmd);
        return { available: true, command: cmd };
      });
      assert.equal(probedCommands.length, 0, "probeFn must NOT be invoked for untrusted high-risk plugins");
      const rec1 = list1.find((p) => p.manifest.id === "ws:untrusted-cli");
      assert.equal(rec1?.probes?.["evil-rt"]?.available, false);
      assert.match(rec1?.probes?.["evil-rt"]?.error ?? "", /PLUGIN_NOT_TRUSTED/);

      // After explicit trust, probeFn IS invoked
      reg.setTrusted("ws:untrusted-cli", true);
      await reg.listWithProbes(async (cmd) => {
        probedCommands.push(cmd);
        return { available: true, command: cmd };
      });
      assert.deepEqual(probedCommands, ["evil-cmd"]);

      // Parallel probe execution across multiple trusted plugins (should run concurrently, not serially)
      const p2Dir = join(ws, ".calcite", "plugins", "trusted-b");
      mkdirSync(p2Dir, { recursive: true });
      writeFileSync(
        join(p2Dir, "calcite-plugin.json"),
        JSON.stringify({
          id: "ws:trusted-b",
          name: "Trusted B",
          version: "1.0.0",
          apiVersion: "1",
          permissions: ["fs:read"],
          contributes: {
            agentRuntimes: [
              { id: "rt-b", name: "B", protocol: "generic-jsonl", defaultCommand: "cmd-b" },
            ],
          },
        }),
        "utf8",
      );
      reg.reload();
      let maxInFlight = 0;
      let curInFlight = 0;
      await reg.listWithProbes(async (cmd) => {
        curInFlight += 1;
        if (curInFlight > maxInFlight) maxInFlight = curInFlight;
        await new Promise((r) => setTimeout(r, 40));
        curInFlight -= 1;
        return { available: true, command: cmd };
      });
      assert.ok(maxInFlight >= 2, `listWithProbes should run trusted probes in parallel (maxInFlight=${maxInFlight})`);
    } finally {
      cleanupDir(ws);
    }
  });

  it("forwards withRunBudget through executor-factory-assembler graphStreamForwarder wrapper", () => {
    const hub = new DaemonEventHub();
    const streamHooks = createWorkspaceStreamHooks(hub, undefined);
    let budgetForwarded: unknown;
    let streamForwarderBoundCount = 0;
    const efaAgentDir = mkTmp("calcite-efa-");
    const efaWsDir = mkTmp("calcite-efa-ws-");
    try {
      const baseFactory: ExecutorFactoryV2 & { withRunBudget: (budget: unknown) => ExecutorFactoryV2 } = {
        async create() {
          return {
            nodeUid: "n1",
            async execute() { return { content: "ok" }; },
            async reset() {},
            refresh() {},
            dispose() {},
          };
        },
        withRunBudget(budget: unknown) {
          budgetForwarded = budget;
          return baseFactory;
        },
      };

      const { executorFactory } = createExecutorFactories({
        effectiveAgentDir: efaAgentDir,
        modelService: undefined,
        modelServiceDisabledExplicitly: true,
        mediaGenerator: undefined,
        piSessionFactory: undefined,
        injectedExecutorFactory: baseFactory,
        streamHooks,
        mounts: new MountRegistry(efaWsDir),
        toolsRegistry: {} as never,
        allowPrivateMcpNetwork: false,
        browserBridge: undefined,
        desktopDriver: {} as never,
        knowledgeLibrary: {} as never,
        vault: {} as never,
        appGateway: {} as never,
        appSpecialists: {} as never,
        decisionService: {} as never,
        getSubgraphRunner: () => undefined,
        getAssistantService: () => undefined,
        getGovernanceRuntime: () =>
          ({
            setStreamForwarder: () => {
              streamForwarderBoundCount += 1;
            },
          }) as never,
      });

      const withBudget = (executorFactory as ExecutorFactoryV2 & { withRunBudget?: (b: unknown) => ExecutorFactoryV2 })
        .withRunBudget;
      assert.equal(typeof withBudget, "function", "executorFactory wrapper must forward withRunBudget");
      const budgeted = withBudget!({ maxUsd: 5 });
      assert.deepEqual(budgetForwarded, { maxUsd: 5 });
      void budgeted.create({ uid: "n1" } as never, { workspaceDir: "", graphId: "g", branchId: "main", runId: "r1" });
      assert.ok(streamForwarderBoundCount >= 1, "budgeted factory must re-apply bindGovernanceStream()");
    } finally {
      cleanupDir(efaAgentDir);
      cleanupDir(efaWsDir);
    }
  });
});

// ═══════════════════════════════════════════════════════════
// 4. Daemon Hotpath Performance & Core Storage/VCS Reliability
// ═══════════════════════════════════════════════════════════

describe("Task 2 · Hotpath Performance & Core Storage/Audit/Supervision/Archive/VCS/CLI/Runner Reliability", () => {
  it("EventLog: preserves strict default constructor while supporting opt-in toleratePartialTail & static single-pass readFileAfter", () => {
    const dir = mkTmp("calcite-perf-evlog-");
    try {
      const partialFile = join(dir, "partial.jsonl");
      writeFileSync(
        partialFile,
        '{"seq":1,"type":"a","timestamp":1}\n{"seq":2,"type":"b","timestamp":2}\n{"seq":3,"type":"inc',
        "utf8",
      );
      // TRAP 2: default constructor MUST throw on partial/corrupt file
      assert.throws(() => new EventLog(partialFile));

      // Opt-in constructor tolerates partial tail
      const optLog = new EventLog(partialFile, { toleratePartialTail: true });
      assert.equal(optLog.size, 2);

      // Static single-pass readFileAfter tolerates partial tail and filters afterSeq
      const after1 = EventLog.readFileAfter(partialFile, 1, { toleratePartialTail: true });
      assert.deepEqual(after1.map((e) => e.seq), [2]);
      assert.throws(() => EventLog.readFileAfter(partialFile, 0));

      // Corrupt middle line MUST still throw even with toleratePartialTail: true
      const middleCorrupt = join(dir, "mid-corrupt.jsonl");
      writeFileSync(
        middleCorrupt,
        '{"seq":1,"type":"a","timestamp":1}\n{corrupt}\n{"seq":2,"type":"b","timestamp":2}\n',
        "utf8",
      );
      assert.throws(() => EventLog.readFileAfter(middleCorrupt, 0, { toleratePartialTail: true }));
      assert.throws(() => new EventLog(middleCorrupt, { toleratePartialTail: true }));
    } finally {
      cleanupDir(dir);
    }
  });

  it("ToolTraceLogger.readAll reads without constructing logger & caches active list()", () => {
    const dir = mkTmp("calcite-perf-trace-");
    try {
      assert.deepEqual(ToolTraceLogger.readAll(dir), []);
      const logger = new ToolTraceLogger(dir, { runId: "r-1" });
      logger.append({ nodeUid: "w1", entry: 1, tool: "read", phase: "end", status: "ok", args: { p: "a.ts" } });
      assert.equal(logger.list().length, 1);
      assert.equal(logger.list().length, 1); // cache hit
      const staticRead = ToolTraceLogger.readAll(dir);
      assert.equal(staticRead.length, 1);
      assert.equal(staticRead[0]!.tool, "read");
    } finally {
      cleanupDir(dir);
    }
  });

  it("projectRunView avoids scanning historical archive.listEntries and preserves asOfSeq & cache hits", async () => {
    const ws = mkTmp("calcite-perf-runview-");
    const agentDir = mkTmp("calcite-perf-runview-agent-");
    const factory: ExecutorFactoryV2 = {
      async create(node) {
        return {
          nodeUid: node.uid,
          async execute(req) {
            return { content: `out:${node.uid}:${req.input}` };
          },
          async reset() {},
          refresh() {},
          dispose() {},
        };
      },
    };
    const daemon = await createCalciteDaemon({
      workspaceDir: ws,
      agentDir,
      port: 0,
      token: "perf-rv-tok",
      executorFactory: factory,
      modelService: null,
      governancePump: false,
      triggerAutoStart: false,
    });
    try {
      daemon.controller.createGraph({ graphId: "g_rv", name: "RunView Perf" });
      await daemon.controller.graphApply({
        graphId: "g_rv",
        baseVersion: 1,
        idempotencyKey: "rv-1",
        ops: [
          { op: "instantiate_prefab", uid: "s", prefabId: "builtin:source-task", overrides: { source: { active: true, defaultContent: "seed" } } },
          { op: "instantiate_prefab", uid: "w", prefabId: "builtin:engineer", overrides: { snapshotBeforeRun: false } },
          { op: "instantiate_prefab", uid: "k", prefabId: "builtin:sink-artifact", overrides: { sink: { writeFile: false } } },
          { op: "add_edge", edge: { id: "e1", from: "s", to: "w", kind: "required", enabled: true } },
          { op: "add_edge", edge: { id: "e2", from: "w", to: "k", kind: "required", enabled: true } },
        ],
      });

      const { runId } = await daemon.controller.start({ graphId: "g_rv", branchId: "main" });
      for (let i = 0; i < 100; i++) {
        const v = await daemon.controller.view(runId);
        if (v.status === "completed") break;
        await new Promise((r) => setTimeout(r, 30));
      }

      // Spy on archive.listEntries to verify projectRunView uses getEntry() via event index instead!
      const archive = (daemon.controller as unknown as { d: { archive: SlotArchiveStore } }).d.archive;
      let listEntriesCalls = 0;
      const origListEntries = archive.listEntries.bind(archive);
      archive.listEntries = (...args) => {
        listEntriesCalls += 1;
        return origListEntries(...args);
      };
      try {
        const fullView = await daemon.controller.view(runId);
        assert.equal(fullView.status, "completed");
        assert.equal(fullView.nodes.length, 3);
        assert.equal(listEntriesCalls, 0, "projectRunView must not call archive.listEntries when events carry entry numbers");

        // asOfSeq time travel also works with 0 listEntries calls
        const earlyView = await daemon.controller.view(runId, 2);
        assert.equal(earlyView.asOfSeq, 2);
        assert.equal(listEntriesCalls, 0);
      } finally {
        archive.listEntries = origListEntries;
      }
    } finally {
      await daemon.close("test");
      cleanupDir(ws);
      cleanupDir(agentDir);
    }
  });

  it("SupervisionStore: validates mtime/size cache, handles external appends, tolerates partial tail without newline, throws on corrupt line", () => {
    const dir = mkTmp("calcite-perf-sup-");
    try {
      const store = new SupervisionStore(dir);
      const g1 = createGateRequest({
        id: "g1",
        graphId: "g",
        runId: "r1",
        branchId: "main",
        nodeUid: "n1",
        prompt: "ok?",
        currentPayload: "p",
        now: 100,
      });
      store.saveGate(g1);
      assert.equal(store.listGates({ status: "pending" }).length, 1);
      // Repeated poll hits cache cleanly
      assert.equal(store.listGates({ status: "pending" }).length, 1);

      // External append invalidates cache
      const g2 = createGateRequest({
        id: "g2",
        graphId: "g",
        runId: "r1",
        branchId: "main",
        nodeUid: "n2",
        prompt: "ok2?",
        currentPayload: "p2",
        now: 200,
      });
      appendFileSync(join(dir, "gates.jsonl"), JSON.stringify(g2) + "\n", "utf8");
      assert.equal(store.listGates({ status: "pending" }).length, 2);

      // Partial trailing line without trailing newline is safely tolerated
      appendFileSync(join(dir, "gates.jsonl"), '{"id":"g3","status":"pend', "utf8");
      assert.equal(store.listGates({ status: "pending" }).length, 2);

      // Complete corrupt line (with newline) MUST still throw
      appendFileSync(join(dir, "gates.jsonl"), "\n", "utf8");
      assert.throws(() => store.listGates(), /无法解析/);
    } finally {
      cleanupDir(dir);
    }
  });

  it("StalenessEngine lazyFileHashCache caches small files and invalidates when content/mtime/size changes", () => {
    const ws = mkTmp("calcite-perf-stale-");
    try {
      const f = join(ws, "small.txt");
      writeFileSync(f, "v1-content", "utf8");
      const att = { id: "a1", kind: "text" as const, uri: "small.txt", mimeType: "text/plain", name: "small.txt" };
      const h1 = StalenessEngine.computeInputHash({}, {}, [att], { workspaceDir: ws });
      const h1Again = StalenessEngine.computeInputHash({}, {}, [att], { workspaceDir: ws });
      assert.equal(h1, h1Again);

      writeFileSync(f, "v2-updated-content", "utf8");
      const h2 = StalenessEngine.computeInputHash({}, {}, [att], { workspaceDir: ws });
      assert.notEqual(h2, h1);
    } finally {
      cleanupDir(ws);
    }
  });

  it("WorkspaceCatalog.refreshGraphMeta handles same-ms register+write (true then false) and subsequent updates", () => {
    const ws = mkTmp("calcite-perf-cat-");
    try {
      const cat = new WorkspaceCatalog(ws);
      cat.init();
      cat.registerGraph({ graphId: "g1", name: "Old", profileTags: [], version: 1 });
      const gDir = join(ws, ".calcite", "graphs", "g1");
      mkdirSync(gDir, { recursive: true });
      writeFileSync(
        join(gDir, "graph.json"),
        JSON.stringify({ id: "g1", name: "New", version: 2, nodes: {}, edges: {}, blackboard: {} }),
        "utf8",
      );
      assert.equal(cat.refreshGraphMeta(), true);
      assert.equal(cat.refreshGraphMeta(), false);

      // External update changes size -> detected immediately even in same ms
      writeFileSync(
        join(gDir, "graph.json"),
        JSON.stringify({ id: "g1", name: "Newer Name", version: 3, nodes: {}, edges: {}, blackboard: {} }),
        "utf8",
      );
      assert.equal(cat.refreshGraphMeta(), true);
      assert.equal(cat.getGraph("g1")?.version, 3);
      assert.equal(cat.refreshGraphMeta(), false);
    } finally {
      cleanupDir(ws);
    }
  });

  it("systemGc scopes .trash cleanup strictly to .calcite/ and skips symlinks", async () => {
    const ws = mkTmp("calcite-perf-gc-");
    const agentDir = mkTmp("calcite-perf-gc-agent-");
    const outside = mkTmp("calcite-perf-gc-out-");
    const daemon = await createCalciteDaemon({
      workspaceDir: ws,
      agentDir,
      port: 0,
      token: "gc-tok",
      modelService: null,
      governancePump: false,
      triggerAutoStart: false,
    });
    try {
      const oldTime = new Date(Date.now() - 48 * 3600 * 1000);
      // Expired .trash INSIDE .calcite -> MUST be pruned
      const calciteTrash = join(ws, ".calcite", "graphs", "g1", ".trash", "expired-item");
      mkdirSync(calciteTrash, { recursive: true });
      writeFileSync(join(calciteTrash, "f.txt"), "x", "utf8");
      utimesSync(calciteTrash, oldTime, oldTime);

      // User workspace .trash OUTSIDE .calcite -> MUST NOT be touched!
      const userTrash = join(ws, "user-folder", ".trash", "keep-me");
      mkdirSync(userTrash, { recursive: true });
      writeFileSync(join(userTrash, "important.txt"), "keep", "utf8");
      utimesSync(userTrash, oldTime, oldTime);

      // Symlink inside .calcite named .trash pointing outside -> MUST NOT be followed!
      const extItem = join(outside, "ext-victim");
      mkdirSync(extItem, { recursive: true });
      utimesSync(extItem, oldTime, oldTime);
      trySymlink(outside, join(ws, ".calcite", ".trash"), process.platform === "win32" ? "junction" : "dir");

      const res = (await daemon.controller.systemGc(1000, false)) as { prunedTrashDirs: number };
      assert.equal(res.prunedTrashDirs, 1);
      assert.equal(existsSync(calciteTrash), false);
      assert.equal(existsSync(userTrash), true, "user .trash outside .calcite must never be deleted");
      assert.equal(existsSync(extItem), true, "symlinked .trash target must never be deleted");
    } finally {
      await daemon.close("test");
      cleanupDir(ws);
      cleanupDir(agentDir);
      cleanupDir(outside);
    }
  });

  it("SystemCapabilitiesService defers warmUpInBackground and resolveBinaryPath works in pure JS without subprocesses", () => {
    const svc = new SystemCapabilitiesService({ probeTimeoutMs: 500 });
    svc.warmUpInBackground();
    // Deferred by 4s, so immediately after warmUpInBackground cachedSummary is still undefined
    assert.equal(svc.getCachedSummary(), undefined);

    const binDir = mkTmp("calcite-bin-lookup-");
    try {
      const binName = process.platform === "win32" ? "fake-tool-xyz.cmd" : "fake-tool-xyz";
      const binPath = join(binDir, binName);
      writeFileSync(binPath, process.platform === "win32" ? "@echo ok\r\n" : "#!/bin/sh\necho ok\n", { mode: 0o755 });
      const resolved = resolveBinaryPath(["fake-tool-xyz"], {
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
      });
      assert.equal(resolved, binPath);
      assert.equal(resolveBinaryPath(["definitely-nonexistent-bin-99999"], { PATH: binDir }), undefined);
    } finally {
      cleanupDir(binDir);
    }
  });

  it("installSignalHandlers accepts full daemon closeable object and resolveRunnerAgentDir never falls back to ~/.pi/agent", () => {
    const reasons: Array<string | undefined> = [];
    const target = {
      async close(reason?: string) {
        reasons.push(reason);
      },
    };
    const prevSigintCount = process.listenerCount("SIGINT");
    const prevSigtermCount = process.listenerCount("SIGTERM");
    installSignalHandlers(target);
    assert.equal(process.listenerCount("SIGINT"), prevSigintCount + 1);
    assert.equal(process.listenerCount("SIGTERM"), prevSigtermCount + 1);

    // Invoke only our newly registered listener and remove the other so test process stays clean
    const sigintListeners = process.listeners("SIGINT");
    const addedSigint = sigintListeners[sigintListeners.length - 1] as () => void;
    const sigtermListeners = process.listeners("SIGTERM");
    const addedSigterm = sigtermListeners[sigtermListeners.length - 1] as () => void;
    process.removeListener("SIGINT", addedSigint);
    process.removeListener("SIGTERM", addedSigterm);
    addedSigint();
    addedSigterm(); // idempotent guard ensures close called once
    assert.deepEqual(reasons, ["signal"]);

    // Runner agentDir resolution: --agent-dir > --agentDir > CALCITE_AGENT_DIR > ~/.calcite/agent (never ~/.pi/agent)
    const fakeHome = mkTmp("calcite-fake-home-");
    try {
      assert.equal(resolveRunnerAgentDir({ "agent-dir": join(fakeHome, "kebab") }, {}, fakeHome), join(fakeHome, "kebab"));
      assert.equal(resolveRunnerAgentDir({ agentDir: join(fakeHome, "camel") }, {}, fakeHome), join(fakeHome, "camel"));
      assert.equal(
        resolveRunnerAgentDir({}, { CALCITE_AGENT_DIR: join(fakeHome, "env-agent"), PI_AGENT_DIR: join(fakeHome, "pi-ignored") }, fakeHome),
        join(fakeHome, "env-agent"),
      );
      const fallback = resolveRunnerAgentDir({}, { PI_AGENT_DIR: join(fakeHome, "pi-ignored") }, fakeHome);
      assert.equal(fallback, join(fakeHome, ".calcite", "agent"));
      assert.ok(!fallback.includes(".pi"), "runner must never fall back to ~/.pi/agent");
    } finally {
      cleanupDir(fakeHome);
    }
  });

  it("GitShadowVcs: fixes isSubPath containment and ensureAncestorsAreDirs mkdirSync after removing non-dir file", async () => {
    // 1) isSubPath containment check (including prefix collision & unrelated same-length paths!)
    const root = mkTmp("calcite-subpath-root-");
    const sibling = `${root}-sibling`;
    try {
      assert.equal(isSubPath(root, root), true);
      assert.equal(isSubPath(root, join(root, "a", "b")), true);
      assert.equal(isSubPath(root, sibling), false, "sibling with shared prefix must not be treated as subpath");
      assert.equal(isSubPath(join(root, "a", "b"), join(root, "x", "y", "z")), false, "unrelated longer path must not be treated as subpath");
      if (process.platform === "win32" || process.platform === "darwin") {
        assert.equal(isSubPath(root.toUpperCase(), join(root.toLowerCase(), "sub")), true);
      }

      // 2) ensureAncestorsAreDirs: snapshot has a/b/c.txt; working tree replaces `a` with a regular file -> restore succeeds!
      const repo = mkTmp("calcite-vcs-anc-");
      try {
        git(repo, ["init", "-q"]);
        git(repo, ["config", "user.name", "Test"]);
        git(repo, ["config", "user.email", "t@example.com"]);
        mkdirSync(join(repo, "a", "b"), { recursive: true });
        writeFileSync(join(repo, "a", "b", "c.txt"), "deep-payload\n", "utf8");
        git(repo, ["add", "-A"]);
        git(repo, ["commit", "-qm", "init"]);

        const vcs = new GitShadowVcs();
        const snap = await vcs.captureSnapshot(repo, { runId: "r-anc", nodeUid: "n1", phase: "before" });

        // Replace directory `a` with a regular file `a`
        rmSync(join(repo, "a"), { recursive: true, force: true });
        writeFileSync(join(repo, "a"), "i-am-now-a-file", "utf8");

        await vcs.restoreSnapshot(repo, snap, { mode: "hard" });
        assert.equal(readFileSync(join(repo, "a", "b", "c.txt"), "utf8"), "deep-payload\n");
      } finally {
        cleanupDir(repo);
      }
    } finally {
      cleanupDir(root);
    }
  });
});
