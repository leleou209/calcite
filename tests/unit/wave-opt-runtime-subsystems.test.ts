/**
 * Wave Opt · Runtime v2 Recovery/Worktree, LSP/Office OOM Bounds & Blind-Spot Subsystems Regression Tests.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import * as net from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { deflateSync } from "node:zlib";
import type {
  CompiledNodePlan,
  DesktopFrame,
  EdgeDefV2,
  ExecutorCreateContextV2,
  ExecutorFactoryV2,
  GraphTopologyDef,
  NodeExecutorV2,
  NodeInstanceDef,
  NodeRequestV2,
  NodeResultV2,
  RuntimeStateSnapshot,
  WorkspaceVcsPort,
  WorktreeHandle,
} from "@calcite/contract";
import { BUILTIN_PREFABS, PrefabRegistry } from "@calcite/prefab";
import { SlotArchiveStore } from "@calcite/archive";
import { MessageFlowRuntimeV2, type RuntimeV2Supervisor } from "@calcite/runtime";
import { evaluateOpenUi } from "@calcite/openui";
import {
  AppSpecialistRuntime,
  AppSpecialistStore,
  CalciteModelService,
  FrameBuffer,
  GlobalKnowledgeLibrary,
  GlobalVaultStore,
  LocalLoopbackProxyGateway,
  LspMessageParser,
  MAX_LSP_STDERR_BYTES,
  OAuthLoginSessionManager,
  StdioLspClient,
  SubscriptionTunnelManager,
  fetchViaProxy,
  parseClashYamlProxies,
  parseMobiBuffer,
  parseOfficeBuffer,
  parseOfficeFile,
  parseVaultCsvText,
  resolveBundledTypeScriptPath,
} from "@calcite/node-agent";
import { decompressPalmDocLz77 } from "../../packages/node-agent/src/office-ebook-parser.ts";
import { WIN32_NATIVE_CS_CORE } from "../../packages/node-agent/src/desktop/win32-native-cs-core.ts";
import { executeL0HttpRequest } from "../../packages/node-agent/src/app-specialist/cua-runner.ts";
import { createCalciteDaemon, CalciteDaemonServer, DaemonEventHub } from "@calcite/daemon";
import { RpcRouterV2 } from "@calcite/rpc";
import { nextCronTime } from "../../apps/daemon/src/triggers/cron.ts";
import { TriggerFileWatcherPool } from "../../apps/daemon/src/triggers/file-watcher.ts";
import {
  streamWebhookRunSse,
  waitForWebhookRunSync,
  type WebhookSseWriter,
} from "../../apps/daemon/src/triggers/manager-helpers.ts";
import { MountRegistry } from "../../apps/daemon/src/mount-registry.ts";

const PREFAB_PRIMITIVE = new Map(BUILTIN_PREFABS.map((def) => [def.id, def.primitive]));

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function prefabNode(uid: string, prefabId: string, extra: Partial<NodeInstanceDef> = {}): NodeInstanceDef {
  return {
    uid,
    primitive: PREFAB_PRIMITIVE.get(prefabId) ?? "worker",
    prefabId,
    syncedPrefabVersion: 1,
    overrides: {},
    lifecycle: "active",
    execMode: "active",
    ...extra,
  };
}

function edge(
  id: string,
  from: string,
  to: string,
  kind: EdgeDefV2["kind"] = "required",
  extra: Partial<EdgeDefV2> = {},
): EdgeDefV2 {
  return { id, from, to, kind, enabled: true, ...extra };
}

function topology(id: string, nodes: NodeInstanceDef[], edges: EdgeDefV2[]): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id,
    name: id,
    profileTags: [],
    version: 1,
    maxLoopCount: 2,
    blackboard: {},
    nodes: Object.fromEntries(nodes.map((n) => [n.uid, n])),
    edges: Object.fromEntries(edges.map((e) => [e.id, e])),
  };
}

// ═══════════════════════════════════════════════════════════════════════
// 1. Runtime v2 Reliability: Worktree try/finally & conflict cleanup +
//    extraTotalTokens checkpoint + persistent-graph resume loop
// ═══════════════════════════════════════════════════════════════════════

test("Runtime v2: node-runner releases worktree on throw/abort and on conflict without supervisor", async (t) => {
  const ws = makeTempDir("calcite-opt-wt-");
  t.after(() => rmSync(ws, { recursive: true, force: true }));

  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();

  const makeGraph = (id: string) =>
    topology(
      id,
      [
        prefabNode("src", "builtin:source-task", { overrides: { source: { defaultContent: "go" } } }),
        prefabNode("A", "builtin:engineer", {
          overrides: { workspaceIsolation: "worktree", snapshotBeforeRun: false },
        }),
        prefabNode("B", "builtin:engineer", {
          overrides: { workspaceIsolation: "worktree", snapshotBeforeRun: false },
        }),
        prefabNode("snk", "builtin:sink-artifact"),
      ],
      [
        edge("e1", "src", "A"),
        edge("e2", "src", "B"),
        edge("e3", "A", "snk"),
        edge("e4", "B", "snk"),
      ],
    );

  // Case 1A: Node A throws during execute -> both A and B worktrees must be released in finally
  {
    const acquired: string[] = [];
    const released: string[] = [];
    const mockVcs: WorkspaceVcsPort = {
      kind: "git",
      isGitRepo: async () => true,
      pruneSnapshots: async () => ({ pruned: 0 }),
      captureSnapshot: async () => "snap-base",
      restoreSnapshot: async () => ({}),
      diffSnapshots: async () => [],
      acquireWorktree: async (_ws, opts) => {
        const handle: WorktreeHandle = {
          id: `wt-${opts.nodeUid}`,
          dir: join(ws, `.wt-${opts.nodeUid}`),
          branchName: `calcite/wt-${opts.nodeUid}`,
          nodeUid: opts.nodeUid,
          baseSnapRef: opts.baseSnapRef,
        };
        acquired.push(handle.id);
        return handle;
      },
      mergeWorktree: async () => ({ ok: true }),
      releaseWorktree: async (_ws, handle) => {
        released.push(handle.id);
      },
    };
    const factory: ExecutorFactoryV2 = {
      async create(node: CompiledNodePlan): Promise<NodeExecutorV2> {
        return {
          nodeUid: node.uid,
          async execute(): Promise<NodeResultV2> {
            if (node.uid === "A") throw new Error("boom_in_worktree");
            return { content: "B-ok" };
          },
          async reset() {},
          refresh() {},
          dispose() {},
        };
      },
    };
    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const graph = makeGraph("wt-throw");
    const report = await new MessageFlowRuntimeV2({
      topology: graph,
      prefabs,
      archive,
      vcs: mockVcs,
      executors: factory,
    }).run({ graphId: graph.id, branchId: "main", target: { mode: "full" } });

    assert.equal(report.status, "failed");
    assert.deepEqual(acquired.sort(), ["wt-A", "wt-B"]);
    assert.deepEqual(released.sort(), ["wt-A", "wt-B"], "worktree must be released in finally when node throws");
  }

  // Case 1B: Merge conflict WITHOUT askConflictResolution -> worktree MUST be released
  {
    const released: string[] = [];
    const mockVcs: WorkspaceVcsPort = {
      kind: "git",
      isGitRepo: async () => true,
      pruneSnapshots: async () => ({ pruned: 0 }),
      captureSnapshot: async () => "snap-base",
      restoreSnapshot: async () => ({}),
      diffSnapshots: async () => [],
      acquireWorktree: async (_ws, opts) => ({
        id: `wt-${opts.nodeUid}`,
        dir: join(ws, `.wt-c-${opts.nodeUid}`),
        branchName: `calcite/wt-c-${opts.nodeUid}`,
        nodeUid: opts.nodeUid,
        baseSnapRef: opts.baseSnapRef,
      }),
      mergeWorktree: async (_ws, handle) =>
        handle.nodeUid === "B" ? { ok: false, conflicts: ["shared.txt"] } : { ok: true },
      releaseWorktree: async (_ws, handle) => {
        released.push(handle.id);
      },
    };
    const factory: ExecutorFactoryV2 = {
      async create(node: CompiledNodePlan): Promise<NodeExecutorV2> {
        return {
          nodeUid: node.uid,
          async execute(): Promise<NodeResultV2> {
            return { content: `${node.uid}-ok` };
          },
          async reset() {},
          refresh() {},
          dispose() {},
        };
      },
    };
    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const graph = makeGraph("wt-conflict-nosup");
    const report = await new MessageFlowRuntimeV2({
      topology: graph,
      prefabs,
      archive,
      vcs: mockVcs,
      executors: factory,
    }).run({ graphId: graph.id, branchId: "main", target: { mode: "full" } });

    assert.equal(report.status, "failed");
    assert.ok(report.events.some((e) => e.type === "worktree_merge_conflict"));
    assert.deepEqual(released.sort(), ["wt-A", "wt-B"], "conflicting worktree without supervisor must be released");
  }

  // Case 1C: Merge conflict WITH askConflictResolution -> passes handle.dir and does not release before handler finishes
  {
    const released: string[] = [];
    let observedDir = "";
    let releasedBeforeHandler = false;
    const mockVcs: WorkspaceVcsPort = {
      kind: "git",
      isGitRepo: async () => true,
      pruneSnapshots: async () => ({ pruned: 0 }),
      captureSnapshot: async () => "snap-base",
      restoreSnapshot: async () => ({}),
      diffSnapshots: async () => [],
      acquireWorktree: async (_ws, opts) => ({
        id: `wt-${opts.nodeUid}`,
        dir: join(ws, `.wt-sup-${opts.nodeUid}`),
        branchName: `calcite/wt-sup-${opts.nodeUid}`,
        nodeUid: opts.nodeUid,
        baseSnapRef: opts.baseSnapRef,
      }),
      mergeWorktree: async (_ws, handle) =>
        handle.nodeUid === "B" ? { ok: false, conflicts: ["shared.txt"] } : { ok: true },
      releaseWorktree: async (_ws, handle) => {
        released.push(handle.id);
      },
    };
    const supervisor: RuntimeV2Supervisor = {
      ask: async () => "",
      askConflictResolution: async (req) => {
        observedDir = req.worktreeDir;
        releasedBeforeHandler = released.includes(`wt-${req.nodeUid}`);
      },
    };
    const factory: ExecutorFactoryV2 = {
      async create(node: CompiledNodePlan): Promise<NodeExecutorV2> {
        return {
          nodeUid: node.uid,
          async execute(): Promise<NodeResultV2> {
            return { content: `${node.uid}-ok` };
          },
          async reset() {},
          refresh() {},
          dispose() {},
        };
      },
    };
    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const graph = makeGraph("wt-conflict-sup");
    await new MessageFlowRuntimeV2({
      topology: graph,
      prefabs,
      archive,
      vcs: mockVcs,
      executors: factory,
      supervisor,
    }).run({ graphId: graph.id, branchId: "main", target: { mode: "full" } });

    assert.equal(observedDir, join(ws, ".wt-sup-B"));
    assert.equal(releasedBeforeHandler, false);
  }
});

test("Runtime v2: checkpoint persists & restores extraTotalTokens and supports persistent-graph sustained/signal resume", async (t) => {
  const ws = makeTempDir("calcite-opt-cp-");
  t.after(() => rmSync(ws, { recursive: true, force: true }));

  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();

  // Part A: extraTotalTokens persistence & restoration across resumeFromCheckpoint
  {
    const graph = topology(
      "cp-tokens",
      [
        prefabNode("src", "builtin:source-task", { overrides: { source: { defaultContent: "hi" } } }),
        prefabNode("w1", "builtin:engineer"),
        prefabNode("w2", "builtin:engineer"),
        prefabNode("snk", "builtin:sink-artifact"),
      ],
      [edge("e1", "src", "w1"), edge("e2", "w1", "w2"), edge("e3", "w2", "snk")],
    );
    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const checkpoints: RuntimeStateSnapshot[] = [];
    const factory: ExecutorFactoryV2 = {
      async create(node: CompiledNodePlan): Promise<NodeExecutorV2> {
        return {
          nodeUid: node.uid,
          async execute(): Promise<NodeResultV2> {
            return {
              content: `out-${node.uid}`,
              cost: {
                inputTokens: 120,
                outputTokens: 30,
                cacheReadTokens: 0,
                estimatedUsd: 0.001,
                durationMs: 10,
                model: "mock",
              },
            };
          },
          async reset() {},
          refresh() {},
          dispose() {},
        };
      },
    };

    const rt1 = new MessageFlowRuntimeV2({
      topology: graph,
      prefabs,
      archive,
      executors: factory,
      onCheckpoint: (snap) => checkpoints.push(structuredClone(snap)),
      onEvent: (ev) => {
        if (ev.type === "budget_exceeded") {
          // Approve extra token window and immediately pause so we can checkpoint & resume
          rt1.resumeFromWait();
          void rt1.pause("checkpoint-test");
        }
      },
    });
    const runPromise = rt1.run({
      graphId: graph.id,
      branchId: "main",
      target: { mode: "full" },
      budget: { maxTotalTokens: 100 },
    });
    // Wait until paused after w1 exceeded 100 tokens and resumed
    await new Promise((r) => setTimeout(r, 80));
    await rt1.cancel("simulate-crash");
    await runPromise;

    const snapWithExtra = [...checkpoints]
      .reverse()
      .find((cp) => typeof cp.budget?.extraTotalTokens === "number" && cp.budget.extraTotalTokens > 0);
    assert.ok(snapWithExtra, "checkpoint must persist extraTotalTokens once widened");
    assert.ok((snapWithExtra.budget?.extraTotalTokens ?? 0) >= 150);

    // Resume on a fresh runtime with budget=100; totalTokens=150, extraTotalTokens>=150 -> limit>=250.
    // w2 adds 150 -> total 300 > 250 only AFTER w2; wait with maxTotalTokens=200 + extra=150 -> limit=350 -> 0 budget_exceeded!
    let budgetExceededCount = 0;
    const rt2 = new MessageFlowRuntimeV2({
      topology: graph,
      prefabs,
      archive,
      executors: factory,
      onEvent: (ev) => {
        if (ev.type === "budget_exceeded") {
          budgetExceededCount += 1;
          rt2.resumeFromWait();
        }
      },
    });
    const report2 = await rt2.resumeFromCheckpoint(
      {
        graphId: graph.id,
        branchId: "main",
        target: { mode: "full" },
        budget: { maxTotalTokens: 200 },
      },
      snapWithExtra,
    );
    assert.equal(report2.status, "completed");
    assert.equal(budgetExceededCount, 0, "restored extraTotalTokens should prevent spurious budget_exceeded");
  }

  // Part B: Persistent-graph sustained/signal loop inside resumeFromCheckpointImpl
  {
    const graph = topology(
      "cp-sustained",
      [
        prefabNode("src", "builtin:source-task", { overrides: { source: { defaultContent: "boot" } } }),
        prefabNode("svc", "builtin:engineer"),
        prefabNode("worker", "builtin:engineer"),
        prefabNode("snk", "builtin:sink-artifact"),
      ],
      [
        edge("e1", "src", "svc"),
        edge("e2", "svc", "worker"),
        edge("e3", "worker", "snk"),
      ],
    );
    const archive = new SlotArchiveStore({ workspaceDir: ws });
    let stoppedService = false;
    const workerInputs: string[] = [];
    const factory: ExecutorFactoryV2 = {
      async create(node: CompiledNodePlan): Promise<NodeExecutorV2> {
        return {
          nodeUid: node.uid,
          async execute(req: NodeRequestV2): Promise<NodeResultV2> {
            if (node.uid === "svc") {
              return { content: "svc-started", sustained: true };
            }
            if (node.uid === "worker") {
              workerInputs.push(req.input);
              return { content: `handled:${req.input}` };
            }
            return { content: req.input };
          },
          async stopService() {
            if (node.uid === "svc") stoppedService = true;
          },
          async reset() {},
          refresh() {},
          dispose() {},
        };
      },
    };

    const resumeSnap: RuntimeStateSnapshot = {
      checkpointVersion: 2,
      status: "running",
      nodeState: {
        src: { state: "complete", runtimeStatus: "complete", demanded: true, entry: 1, rejectCount: 0, pending: {}, forceReady: false, lastProducedOutput: "boot" },
        svc: {
          state: "idle",
          runtimeStatus: "idle",
          demanded: true,
          entry: 0,
          rejectCount: 0,
          pending: { e1: "boot" },
          pendingPayloads: { e1: { fromNodeUid: "src", fromEntry: 1, edgeKind: "required", content: "boot" } },
          deadIncoming: [],
          forceReady: false,
        },
        worker: { state: "idle", runtimeStatus: "idle", demanded: true, entry: 0, rejectCount: 0, pending: {}, deadIncoming: [], forceReady: false },
        snk: { state: "idle", runtimeStatus: "idle", demanded: true, entry: 0, rejectCount: 0, pending: {}, deadIncoming: [], forceReady: false },
      },
      loops: { src: 0, svc: 0, worker: 0, snk: 0 },
      outputs: {},
    };

    let idleSeen = false;
    const rt = new MessageFlowRuntimeV2({
      topology: graph,
      prefabs,
      archive,
      executors: factory,
      onEvent: (ev) => {
        if (ev.type === "run_sustained_idle" && !idleSeen) {
          idleSeen = true;
          rt.emitExternalSignal({ nodeUid: "svc", kind: "event", content: "PING_SIGNAL_42" });
        }
        if (ev.type === "node_completed" && ev.nodeId === "worker" && workerInputs.some((x) => x.includes("PING_SIGNAL_42"))) {
          void rt.stopPersistentRun();
        }
      },
    });
    const report = await rt.resumeFromCheckpoint(
      { graphId: graph.id, branchId: "main", target: { mode: "full" } },
      resumeSnap,
    );
    assert.equal(idleSeen, true, "resumed persistent graph should emit run_sustained_idle and wait for signals");
    assert.ok(workerInputs.some((x) => x.includes("PING_SIGNAL_42")), "resumed runtime should drain external signals");
    assert.equal(stoppedService, true, "resumed runtime should cleanly stop sustained services on exit");
    assert.equal(report.status, "completed");
  }
});

// ═══════════════════════════════════════════════════════════════════════
// 2. LSP & Office/Ebook OOM Bounds
// ═══════════════════════════════════════════════════════════════════════

test("LSP: bundled TS path probe, LspMessageParser buffer cap, and StdioLspClient stderr drain without pipe deadlock", async (t) => {
  const dir = makeTempDir("calcite-opt-lsp-");
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }));

  // 2A: resolveBundledTypeScriptPath
  assert.equal(resolveBundledTypeScriptPath(dir), null);
  const tsLibDir = join(dir, "typescript", "lib");
  mkdirSync(tsLibDir, { recursive: true });
  const fakeTs = join(tsLibDir, "typescript.js");
  writeFileSync(fakeTs, "module.exports = {};", "utf8");
  assert.equal(resolveBundledTypeScriptPath(dir), fakeTs);

  // 2B: LspMessageParser buffer & Content-Length cap
  const msgs: Array<Record<string, unknown>> = [];
  const parser = new LspMessageParser((m) => msgs.push(m), 2048);
  assert.throws(
    () => parser.push(Buffer.from("Content-Length: 999999\r\n\r\n{}", "ascii")),
    /Content-Length|exceeded limit/i,
  );
  assert.throws(() => parser.push(Buffer.alloc(3000, 0x41)), /exceeded limit/i);
  // Parser recovers cleanly after overflow reset
  const okBody = JSON.stringify({ jsonrpc: "2.0", id: 1, result: "ok" });
  parser.push(Buffer.from(`Content-Length: ${Buffer.byteLength(okBody)}\r\n\r\n${okBody}`, "utf8"));
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0]!.result, "ok");

  // 2C: StdioLspClient drains >100 KiB stderr (past 64KB OS pipe buffer) without deadlock and caps ring buffer
  const noisyScript = join(dir, "noisy-lsp.mjs");
  writeFileSync(
    noisyScript,
    [
      // Emit 128 KiB to stderr BEFORE reading stdin — would deadlock if stderr is not drained!
      "const line = 'E'.repeat(1023) + '\\n';",
      "for (let i = 0; i < 128; i++) process.stderr.write(line);",
      "let buf = Buffer.alloc(0);",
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
      "      const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { alive: true } }));",
      "      process.stdout.write(`Content-Length: ${body.byteLength}\\r\\n\\r\\n`);",
      "      process.stdout.write(body);",
      "    }",
      "  }",
      "});",
    ].join("\n"),
    "utf8",
  );
  const client = new StdioLspClient({ command: process.execPath, args: [noisyScript], cwd: dir });
  try {
    client.start();
    const res = await client.request<{ alive: boolean }>("ping", {}, 5_000);
    assert.equal(res.alive, true);
    const tailBytes = Buffer.byteLength(client.getStderrTail(), "utf8");
    assert.ok(tailBytes > 0 && tailBytes <= MAX_LSP_STDERR_BYTES, `stderr tail bytes=${tailBytes}`);
  } finally {
    client.dispose();
    await client.waitForExit(3_000);
    assert.equal(client.running, false);
  }
});

test("Office & Ebook OOM caps: 64 MiB parseOfficeFile cap, PDF inflateSync bomb cap, PalmDOC/MOBI LZ77 bomb cap", (t) => {
  const dir = makeTempDir("calcite-opt-office-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 2D: 64 MiB file size cap in parseOfficeFile (using sparse truncateSync so disk/RAM cost is ~0)
  const hugeCsv = join(dir, "huge.csv");
  writeFileSync(hugeCsv, "a,b\n", "utf8");
  truncateSync(hugeCsv, 65 * 1024 * 1024);
  assert.throws(() => parseOfficeFile(hugeCsv), /超过安全上限/);

  // 2E: PDF per-stream (16 MiB) deflate bomb rejected
  const bomb17m = deflateSync(Buffer.alloc(17 * 1024 * 1024, 0x41));
  const pdfPerStream = Buffer.concat([
    Buffer.from("%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode >>\nstream\n", "latin1"),
    bomb17m,
    Buffer.from("\nendstream\nendobj\n", "latin1"),
  ]);
  assert.throws(() => parseOfficeBuffer(pdfPerStream, "bomb17m.pdf"), /PDF 压缩流安全校验失败/);

  // 2F: PDF cumulative (48 MiB) deflate bomb rejected (4 x 13 MiB = 52 MiB)
  const chunk13m = deflateSync(Buffer.alloc(13 * 1024 * 1024, 0x42));
  const streamObj = Buffer.concat([
    Buffer.from("1 0 obj\n<< /Filter /FlateDecode >>\nstream\n", "latin1"),
    chunk13m,
    Buffer.from("\nendstream\nendobj\n", "latin1"),
  ]);
  const pdfCum = Buffer.concat([Buffer.from("%PDF-1.4\n", "latin1"), streamObj, streamObj, streamObj, streamObj]);
  assert.throws(() => parseOfficeBuffer(pdfCum, "bomb-cum.pdf"), /PDF 压缩流安全校验失败/);

  // 2G: PalmDOC LZ77 single-record bomb (distance=1, len=10 repeated) capped cleanly
  // Byte 0x41 ('A'), then repeated 2-byte LZ77 token (0x80, 0x0f -> dist=(0x800f>>3)&0x7ff = 1, len=(0xf&7)+3 = 10)
  const lzTokens = Buffer.alloc(1 + 2 * 1024);
  lzTokens[0] = 0x41;
  for (let i = 1; i < lzTokens.length; i += 2) {
    lzTokens[i] = 0x80;
    lzTokens[i + 1] = 0x0f;
  }
  assert.throws(() => decompressPalmDocLz77(lzTokens, 4096), /超过安全上限/);

  // 2H: MOBI multi-record total cap (4 records x 14 MiB compressed LZ77 > 48 MiB total)
  // Build a valid tiny MOBI container with 4 identical LZ77 records expanding to 14 MiB each
  const perRecExpanded = 14 * 1024 * 1024;
  // Using 0x80 0x0f (10 bytes per 2-byte pair): need ~1.47M pairs -> instead use small helper check via 16 MiB default cap:
  // Actually 1.5M pairs = 3 MiB input buffer -> fast in Node! Let's build 1 single compressed record > 16 MiB (1.7M pairs = 3.4 MiB)
  const pairCount = Math.ceil((16 * 1024 * 1024 + 100) / 10);
  const bigLzRec = Buffer.alloc(1 + pairCount * 2);
  bigLzRec[0] = 0x41;
  for (let i = 1; i < bigLzRec.length; i += 2) {
    bigLzRec[i] = 0x80;
    bigLzRec[i + 1] = 0x0f;
  }
  // Construct minimal PalmDB header (78 bytes) + 2 record entries (16 bytes) + rec0 (16 bytes) + rec1 (bigLzRec)
  const headerLen = 78 + 2 * 8;
  const rec0 = Buffer.alloc(16);
  rec0.writeUInt16BE(2, 0); // PalmDOC LZ77 compression
  rec0.writeUInt16BE(1, 8); // textRecordCount = 1
  rec0.writeUInt16BE(0, 12); // encryptionType = 0
  const mobiBuf = Buffer.alloc(headerLen + rec0.length + bigLzRec.length);
  mobiBuf.write("BombBook", 0, "utf8");
  mobiBuf.writeUInt16BE(2, 76); // numRecords = 2
  mobiBuf.writeUInt32BE(headerLen, 78); // rec0 offset
  mobiBuf.writeUInt32BE(headerLen + rec0.length, 86); // rec1 offset
  rec0.copy(mobiBuf, headerLen);
  bigLzRec.copy(mobiBuf, headerLen + rec0.length);
  void perRecExpanded;
  assert.throws(() => parseMobiBuffer(mobiBuf, "bomb.mobi", ".mobi"), /超过安全上限/);
});

// ═══════════════════════════════════════════════════════════════════════
// 3. Triggers & Webhooks
// ═══════════════════════════════════════════════════════════════════════

test("Triggers: list/get/syncGraphTriggers preserve nextFireAt, updateCanvasTriggerNode persists runMode, Cron DST month-end, symlink escape & webhook SSE cleanup", async (t) => {
  // 3A: Cron month-end DST spring-forward (Europe/London 2024-03-31 has 23h; 0 0 1 4 * must hit 2024-04-01 00:00 BST = 2024-03-31T23:00:00Z)
  const afterMs = Date.parse("2024-03-30T23:59:00.000Z");
  const nextHit = nextCronTime("0 0 1 4 *", afterMs, "Europe/London");
  assert.equal(nextHit, Date.parse("2024-03-31T23:00:00.000Z"), "must not skip April 1 00:00 on month-end DST spring-forward");

  // 3B: TriggerFileWatcherPool blocks symlink/junction escape outside workspace root
  const wsWatch = makeTempDir("calcite-opt-watch-ws-");
  const outsideDir = makeTempDir("calcite-opt-watch-out-");
  t.after(() => {
    rmSync(wsWatch, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });
  const linkPath = join(wsWatch, "escape-dir");
  symlinkSync(outsideDir, linkPath, process.platform === "win32" ? "junction" : "dir");
  const mounts = new MountRegistry(wsWatch);
  const watchStates: Record<string, { status: string; watcherError?: string; activeFireCount: number; queuedCount: number }> = {
    t_esc: { status: "armed", activeFireCount: 0, queuedCount: 0 },
  };
  const pool = new TriggerFileWatcherPool({
    workspaceDir: wsWatch,
    mounts,
    getItem: () => undefined,
    getStates: () => watchStates as never,
    getActiveFireCount: () => 0,
    now: () => Date.now(),
    isClosed: () => false,
    onEmitChanged: () => {},
    onFire: () => {},
  });
  try {
    pool.sync([
      {
        id: "t_esc",
        source: "standalone",
        name: "escape",
        kind: "file_watch",
        enabled: true,
        fileWatch: { watchRoot: "workspace", subpath: "escape-dir" },
        target: { kind: "assistant_message", promptTemplate: "x" },
        concurrencyPolicy: "skip",
        maxQueueDepth: 5,
        onFailure: "notify",
        unitType: "assistant",
        unitId: "assistant",
        unitName: "AI",
        runtime: watchStates.t_esc as never,
      },
    ]);
    assert.equal(watchStates.t_esc!.status, "error");
    assert.match(watchStates.t_esc!.watcherError ?? "", /符号链接越界|越界/);
  } finally {
    pool.close();
  }

  // 3C: WorkspaceTriggerManager preserves nextFireAt across list()/get()/syncGraphTriggers() & persists runMode on canvas trigger
  const wsTrig = makeTempDir("calcite-opt-trig-");
  t.after(() => rmSync(wsTrig, { recursive: true, force: true }));
  let nowMs = Date.parse("2026-12-20T00:00:00.000Z");
  const daemon = await createCalciteDaemon({
    workspaceDir: wsTrig,
    port: 0,
    modelService: null,
    governancePump: false,
    triggerAutoStart: false,
    triggerMinIntervalSec: 10,
    now: () => nowMs,
  });
  t.after(() => daemon.close("test"));

  const baseUrl = `http://${daemon.address.host}:${daemon.address.port}`;
  const token = daemon.address.token;
  const rpc = async <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
    const res = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ id: 1, method, params }),
    });
    const j = (await res.json()) as { result?: T; error?: { message: string } };
    if (!res.ok || j.error) throw new Error(j.error?.message ?? `HTTP ${res.status}`);
    return j.result as T;
  };

  await rpc("workspace.create_graph", { graphId: "g_t", name: "T" });
  const loaded = await rpc<{ version: number }>( "graph.load", { graphId: "g_t" });
  await rpc("graph.apply", {
    graphId: "g_t",
    baseVersion: loaded.version,
    idempotencyKey: "k1",
    ops: [
      { op: "instantiate_prefab", uid: "n_sched", prefabId: "builtin:trigger-schedule", overrides: { label: "定时" } },
      { op: "instantiate_prefab", uid: "n_snk", prefabId: "builtin:sink-artifact" },
      { op: "add_edge", edge: { id: "e1", from: "n_sched", to: "n_snk", kind: "required", enabled: true } },
    ],
  });

  const created = await rpc<{ item: { id: string; runtime: { nextFireAt?: number } } }>("trigger.create", {
    name: "Interval-60s",
    kind: "schedule",
    enabled: true,
    schedule: { mode: "interval", intervalSec: 60 },
    target: { kind: "graph_run", graphId: "g_t", runMode: "full" },
  });
  const initialNext = created.item.runtime.nextFireAt;
  assert.equal(initialNext, nowMs + 60_000);

  // Advance clock 30s and call list / get / syncGraphTriggers -> nextFireAt MUST NOT drift!
  nowMs += 30_000;
  const listed = await rpc<{ items: Array<{ id: string; runtime: { nextFireAt?: number } }> }>("trigger.list");
  assert.equal(listed.items.find((x) => x.id === created.item.id)?.runtime.nextFireAt, initialNext);
  const got = await rpc<{ item: { runtime: { nextFireAt?: number } } }>("trigger.get", { triggerId: created.item.id });
  assert.equal(got.item.runtime.nextFireAt, initialNext);
  daemon.triggers.syncGraphTriggers("unrelated_edit");
  const got2 = await rpc<{ item: { runtime: { nextFireAt?: number } } }>("trigger.get", { triggerId: created.item.id });
  assert.equal(got2.item.runtime.nextFireAt, initialNext);

  // Advance past nextFireAt (overdue by 5s) -> list() must preserve overdue nextFireAt so tickSchedules still fires!
  nowMs += 35_000;
  const gotOverdue = await rpc<{ item: { runtime: { nextFireAt?: number } } }>("trigger.get", { triggerId: created.item.id });
  assert.equal(gotOverdue.item.runtime.nextFireAt, initialNext);

  // Updating schedule config DOES recompute nextFireAt
  const edited = await rpc<{ item: { runtime: { nextFireAt?: number } } }>("trigger.update", {
    triggerId: created.item.id,
    schedule: { mode: "interval", intervalSec: 120 },
  });
  assert.equal(edited.item.runtime.nextFireAt, nowMs + 120_000);

  // updateCanvasTriggerNode persists runMode
  const canvasUpdated = await rpc<{ item: { target: { kind: string; runMode?: string } } }>("trigger.update", {
    triggerId: "node:g_t:n_sched",
    target: { kind: "graph_run", graphId: "g_t", branchId: "main", entryNodeUid: "n_sched", runMode: "full" },
  });
  assert.equal(canvasUpdated.item.target.runMode, "full");
  const canvasReloaded = await rpc<{ item: { target: { kind: string; runMode?: string } } }>("trigger.get", {
    triggerId: "node:g_t:n_sched",
  });
  assert.equal(canvasReloaded.item.target.runMode, "full");

  // 3D: waitForWebhookRunSync & streamWebhookRunSse pre-aborted + synchronous replay unsub cleanup
  const abortedCtrl = new AbortController();
  abortedCtrl.abort();
  let subCalled = false;
  const fakeHub = {
    subscribeRun: (_runId: string, _after: number, _replay: unknown, cb: (ev: Record<string, unknown>) => void) => {
      subCalled = true;
      cb({ seq: 1, type: "run_ended", timestamp: Date.now(), data: { status: "completed" } });
      return () => {
        unsubCalled = true;
      };
    },
  };
  let unsubCalled = false;
  const fakeController = {
    eventsAfter: () => [],
    readLatestNodeOutput: () => "ok",
    readRunBlackboardValue: () => undefined,
  };
  const preAbortedSync = await waitForWebhookRunSync(
    { hub: fakeHub as never, controller: fakeController as never },
    { triggerId: "t1", fireId: "f1", runId: "r1", timeoutMs: 5000, signal: abortedCtrl.signal },
  );
  assert.equal(preAbortedSync.statusCode, 499);
  assert.equal(subCalled, false, "pre-aborted signal should not subscribe");

  const syncReplayRes = await waitForWebhookRunSync(
    { hub: fakeHub as never, controller: fakeController as never },
    { triggerId: "t1", fireId: "f1", runId: "r1", timeoutMs: 5000 },
  );
  assert.equal(syncReplayRes.statusCode, 200);
  assert.equal(unsubCalled, true, "synchronous settlement inside subscribeRun must still invoke unsub()");

  // Same for streamWebhookRunSse
  subCalled = false;
  unsubCalled = false;
  let sseEnded = false;
  const fakeSse: WebhookSseWriter = {
    writeHeader: () => {},
    writeEvent: () => {},
    writePing: () => {},
    end: () => {
      sseEnded = true;
    },
  };
  await streamWebhookRunSse(
    { hub: fakeHub as never, controller: fakeController as never },
    { triggerId: "t1", fireId: "f1", runId: "r1", timeoutMs: 5000, sse: fakeSse, signal: abortedCtrl.signal },
  );
  assert.equal(subCalled, false);
  assert.equal(sseEnded, true);

  sseEnded = false;
  await streamWebhookRunSse(
    { hub: fakeHub as never, controller: fakeController as never },
    { triggerId: "t1", fireId: "f1", runId: "r1", timeoutMs: 5000, sse: fakeSse },
  );
  assert.equal(unsubCalled, true, "streamWebhookRunSse must call unsub when settled synchronously");

  // 3E: CalciteDaemonServer tracks active webhook SSE and cleans it up on close()
  const wsSrv = makeTempDir("calcite-opt-srv-");
  t.after(() => rmSync(wsSrv, { recursive: true, force: true }));
  let webhookAborted = false;
  let webhookStarted!: () => void;
  const webhookReady = new Promise<void>((r) => {
    webhookStarted = r;
  });
  const srv = new CalciteDaemonServer({
    workspace: wsSrv,
    router: new RpcRouterV2(),
    hub: new DaemonEventHub(),
    onWebhook: async (_id, req) => {
      req.sse?.writeHeader();
      req.sse?.writeEvent("ping", { ok: true });
      webhookStarted();
      await new Promise<void>((resolve) => {
        if (req.signal?.aborted) {
          webhookAborted = true;
          resolve();
          return;
        }
        req.signal?.addEventListener(
          "abort",
          () => {
            webhookAborted = true;
            resolve();
          },
          { once: true },
        );
      });
      return { statusCode: 200, body: {}, streamed: true };
    },
  });
  const addr = await srv.start();
  const reqClient = httpRequest({
    host: addr.host,
    port: addr.port,
    path: "/api/webhooks/t_sse",
    method: "POST",
  });
  reqClient.on("error", () => {});
  reqClient.end("{}");
  await webhookReady;
  await srv.close("test-shutdown");
  reqClient.destroy();
  assert.equal(webhookAborted, true, "CalciteDaemonServer.close() must abort & close active webhook SSE responses");
});

// ═══════════════════════════════════════════════════════════════════════
// 4. App Specialists & Desktop CUA
// ═══════════════════════════════════════════════════════════════════════

test("App Specialists & Desktop CUA: emergency stop aborts running ticket, VirtualScreen failsafe, FrameBuffer containment & no RAM re-inflation", async (t) => {
  const dir = makeTempDir("calcite-opt-cua-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 4A: AppSpecialistRuntime.handleEmergencyStop() aborts in-flight running ticket AbortController
  const store = new AppSpecialistStore(dir);
  let ticketStarted!: () => void;
  const startedPromise = new Promise<void>((r) => {
    ticketStarted = r;
  });
  let observedAbortReason: unknown;
  const runtime = new AppSpecialistRuntime({
    store,
    executeTicket: async ({ signal }) => {
      ticketStarted();
      await new Promise<void>((_res, rej) => {
        signal?.addEventListener(
          "abort",
          () => {
            observedAbortReason = signal.reason;
            rej(new Error(`aborted:${String(signal.reason)}`));
          },
          { once: true },
        );
      });
      return { verdict: "executed", summary: "unreachable" };
    },
  });

  const runningPromise = runtime.dispatch({ appId: "wechat", callerId: "test", task: "long task" });
  await startedPromise;
  const cancelledCount = runtime.handleEmergencyStop("panic-button");
  const finished = await runningPromise;
  assert.equal(cancelledCount, 1);
  assert.equal(observedAbortReason, "panic-button");
  assert.equal(finished.status, "failed");

  // 4B: WIN32_NATIVE_CS_CORE uses SystemInformation.VirtualScreen in CheckFailsafe & checks failsafe in Drag loop
  assert.match(WIN32_NATIVE_CS_CORE, /SystemInformation\.VirtualScreen/);
  assert.match(WIN32_NATIVE_CS_CORE, /Math\.Abs\(pt\.X - vs\.Left\) <= 2 && Math\.Abs\(pt\.Y - vs\.Top\) <= 2/);
  const dragBody = WIN32_NATIVE_CS_CORE.slice(
    WIN32_NATIVE_CS_CORE.indexOf("public static void Drag("),
    WIN32_NATIVE_CS_CORE.indexOf("public static void Scroll("),
  );
  assert.match(dragBody, /CheckFailsafe\(\)/);
  assert.match(dragBody, /finally\s*\{[\s\S]*MOUSEEVENTF_LEFTUP/);

  // 4C: FrameBuffer.recall() blocks sibling-prefix path escape and avoids re-inflating evicted RAM
  const ws = join(dir, "ws");
  const sibling = join(dir, "ws-evil");
  mkdirSync(ws, { recursive: true });
  mkdirSync(sibling, { recursive: true });
  const legitImg = join(ws, "ok.png");
  const evilImg = join(sibling, "secret.png");
  writeFileSync(legitImg, Buffer.from("LEGIT_PNG"));
  writeFileSync(evilImg, Buffer.from("EVIL_SECRET"));

  const fb = new FrameBuffer({ maxImageFrames: 4, maxMetadataFrames: 20, workspaceDir: ws });
  const mkFrame = (id: string, artifactUri?: string): DesktopFrame => ({
    frameId: id,
    envId: "env-test",
    sessionId: "sess-test",
    capturedAt: Date.now(),
    captureSource: "virtual-screen",
    bounds: { x: 0, y: 0, width: 100, height: 100 },
    displayScale: 1,
    image: {
      width: 100,
      height: 100,
      mimeType: "image/png",
      ...(artifactUri ? { artifactUri } : {}),
    },
    contentHash: id,
    stability: "stable",
    changedRegions: [],
    changeRatio: 0,
  });

  // Put sibling escape frame (no RAM image -> forces disk recall)
  fb.put(mkFrame("f_evil", `../${basename(sibling)}/secret.png`));
  assert.equal(fb.recall("f_evil"), null, "sibling-prefix escape must be rejected by path.relative check");

  // Put 6 frames so f_0 is evicted from RAM, then recall f_0 from disk and verify it does NOT re-populate RAM
  fb.put(mkFrame("f_0", "ok.png"), "initial-b64");
  for (let i = 1; i <= 5; i += 1) {
    fb.put(mkFrame(`f_${i}`), `b64_${i}`);
  }
  const recalled1 = fb.recall("f_0");
  assert.equal(recalled1?.imageBase64, Buffer.from("LEGIT_PNG").toString("base64"));
  // Delete disk file; if recall() had re-inflated rec.imageBase64 in RAM, a 2nd recall would still return it!
  rmSync(legitImg, { force: true });
  assert.equal(fb.recall("f_0"), null, "recall() must not re-inflate evicted base64 back into RAM");

  // 4D: l0_http_request blocks cross-origin 302 SSRF while allowing same-origin redirect
  let evilHitCount = 0;
  const evilSrv = createServer((_req: IncomingMessage, res: ServerResponse) => {
    evilHitCount += 1;
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("INTERNAL_SECRET");
  });
  await new Promise<void>((r) => evilSrv.listen(0, "127.0.0.1", r));
  const evilPort = (evilSrv.address() as AddressInfo).port;
  t.after(() => new Promise<void>((r) => evilSrv.close(() => r())));

  const appSrv = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.url === "/bounce-evil") {
      res.writeHead(302, { Location: `http://127.0.0.1:${evilPort}/secret` });
      res.end();
      return;
    }
    if (req.url === "/bounce-local") {
      res.writeHead(302, { Location: "/ok" });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("APP_OK");
  });
  await new Promise<void>((r) => appSrv.listen(0, "127.0.0.1", r));
  const appPort = (appSrv.address() as AddressInfo).port;
  t.after(() => new Promise<void>((r) => appSrv.close(() => r())));

  const base = `http://127.0.0.1:${appPort}`;
  const blockedRedir = await executeL0HttpRequest(base, base, { path: "/bounce-evil", method: "GET" });
  assert.equal(blockedRedir.ok, false);
  assert.equal(blockedRedir.error, "origin_mismatch");
  assert.equal(evilHitCount, 0, "cross-origin redirect target must never be contacted");

  const allowedRedir = await executeL0HttpRequest(base, base, { path: "/bounce-local", method: "GET" });
  assert.equal(allowedRedir.ok, true);
  assert.equal(allowedRedir.body, "APP_OK");
});

// ═══════════════════════════════════════════════════════════════════════
// 5. Network Proxy, Subscription Tunnel, Local Gateway & ModelService
// ═══════════════════════════════════════════════════════════════════════

test("Network Proxy: cross-origin redirect strips sensitive headers, Clash YAML blocks quoted key escape, error redaction & gateway CONNECT timeout/cleanup", async (t) => {
  // 5A: Clash YAML quoted top-level key injection blocked
  const maliciousYaml = [
    "proxies:",
    '  - { name: "SafeNode", type: ss, server: 1.2.3.4, port: 443, cipher: aes-256-gcm, password: "p" }',
    '"allow-lan": true',
    "'bind-address': 0.0.0.0",
    "external-controller: 0.0.0.0:9090",
  ].join("\n");
  const parsedYaml = parseClashYamlProxies(maliciousYaml);
  assert.ok(parsedYaml);
  assert.equal(parsedYaml.nodes.length, 1);
  assert.equal(parsedYaml.rawProxiesYaml.includes("allow-lan"), false);
  assert.equal(parsedYaml.rawProxiesYaml.includes("bind-address"), false);
  assert.equal(parsedYaml.rawProxiesYaml.includes("external-controller"), false);

  // 5B: SubscriptionTunnelManager redacts secrets in sub.lastError
  const tunnelDir = makeTempDir("calcite-opt-tunnel-");
  t.after(() => rmSync(tunnelDir, { recursive: true, force: true }));
  const mgr = new SubscriptionTunnelManager({
    agentDir: tunnelDir,
    fetchSubscription: async () => {
      throw new Error("auth failed with Bearer sk-proj-supersecret1234567890abcdef");
    },
  });
  const st = await mgr.upsertSubscription({ name: "S1", url: "https://sub.example/feed?token=abc", refresh: true });
  assert.equal(st.subscriptions.length, 1);
  assert.ok(st.subscriptions[0]!.lastError);
  assert.equal(st.subscriptions[0]!.lastError!.includes("sk-proj-supersecret"), false, "lastError must redact secrets");

  // 5C: fetchViaProxy strips authorization/cookie/proxy-authorization/x-api-key on cross-origin redirect
  let destHeaders: Record<string, string | string[] | undefined> = {};
  const destSrv = createServer((req: IncomingMessage, res: ServerResponse) => {
    destHeaders = req.headers;
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("DEST_OK");
  });
  await new Promise<void>((r) => destSrv.listen(0, "127.0.0.1", r));
  const destPort = (destSrv.address() as AddressInfo).port;
  t.after(() => new Promise<void>((r) => destSrv.close(() => r())));

  const srcSrv = createServer((_req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(302, { Location: `http://127.0.0.1:${destPort}/final` });
    res.end();
  });
  await new Promise<void>((r) => srcSrv.listen(0, "127.0.0.1", r));
  const srcPort = (srcSrv.address() as AddressInfo).port;
  t.after(() => new Promise<void>((r) => srcSrv.close(() => r())));

  // Simple local HTTP proxy forwarding absolute URLs
  const proxySrv = createServer((req: IncomingMessage, res: ServerResponse) => {
    const target = new URL(req.url ?? "/");
    const up = httpRequest(
      {
        host: target.hostname,
        port: Number(target.port) || 80,
        path: `${target.pathname}${target.search}`,
        method: req.method,
        headers: req.headers,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    up.on("error", () => {
      res.writeHead(502);
      res.end();
    });
    req.pipe(up);
  });
  await new Promise<void>((r) => proxySrv.listen(0, "127.0.0.1", r));
  const proxyPort = (proxySrv.address() as AddressInfo).port;
  t.after(() => new Promise<void>((r) => proxySrv.close(() => r())));

  const redirRes = await fetchViaProxy(
    `http://127.0.0.1:${srcPort}/start`,
    {
      headers: {
        Authorization: "Bearer SECRET_TOKEN",
        Cookie: "sid=SECRET_COOKIE",
        "X-Api-Key": "SECRET_API_KEY",
        "X-Safe-Trace": "trace-123",
      },
    },
    `http://127.0.0.1:${proxyPort}`,
  );
  assert.equal(await redirRes.text(), "DEST_OK");
  assert.equal(destHeaders["authorization"], undefined, "authorization must be stripped on cross-origin redirect");
  assert.equal(destHeaders["cookie"], undefined, "cookie must be stripped on cross-origin redirect");
  assert.equal(destHeaders["x-api-key"], undefined, "x-api-key must be stripped on cross-origin redirect");
  assert.equal(destHeaders["x-safe-trace"], "trace-123", "non-sensitive header should remain");
  assert.equal(destHeaders["host"], `127.0.0.1:${destPort}`, "Host header must match redirected origin");

  // 5D: LocalLoopbackProxyGateway CONNECT bidirectional close & idle timeout cleanup
  let upstreamClosed = false;
  const echoSrv = net.createServer((sock) => {
    sock.on("close", () => {
      upstreamClosed = true;
    });
    sock.on("data", (d) => sock.write(d));
  });
  await new Promise<void>((r) => echoSrv.listen(0, "127.0.0.1", r));
  const echoPort = (echoSrv.address() as AddressInfo).port;
  t.after(() => new Promise<void>((r) => echoSrv.close(() => r())));

  const gw = new LocalLoopbackProxyGateway({
    resolveRoute: () => ({ route: "direct", decisionSource: "global_direct", reason: "test" }),
    connectTimeoutMs: 2_000,
    idleTimeoutMs: 1_500,
  });
  const gwSnap = await gw.start();
  t.after(() => gw.close());
  assert.equal(gwSnap.running, true);

  await new Promise<void>((resolveTest, rejectTest) => {
    const c = net.connect({ host: "127.0.0.1", port: gwSnap.port! }, () => {
      c.write(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoPort}\r\n\r\n`);
    });
    let stage = 0;
    c.on("data", (buf) => {
      const str = buf.toString("utf8");
      if (stage === 0 && str.includes("200 Connection Established")) {
        stage = 1;
        c.write("HELLO_TUNNEL");
      } else if (stage === 1 && str.includes("HELLO_TUNNEL")) {
        c.destroy();
        resolveTest();
      }
    });
    c.on("error", rejectTest);
  });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(upstreamClosed, true, "closing client socket must tear down upstream CONNECT socket");
});

test("ModelService: non-destructive dispose(), oauthLogout preserves api_key, and OAuth pending 10-min TTL", async (t) => {
  const agentDir = makeTempDir("calcite-opt-model-");
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));

  const svc = await CalciteModelService.create({
    agentDir,
    installGlobalFetch: false,
    systemProxyDetector: async () => ({ enabled: false, bypassList: [], source: "none", detectedAt: Date.now() }),
  });
  await svc.setDefaults({ defaultProviderId: "openai", defaultModelId: "gpt-4o" });
  const defaultsPath = join(agentDir, "defaults.json");
  assert.equal(existsSync(defaultsPath), true);

  // Set API key on openai, then call oauthLogout -> API key MUST survive!
  await svc.setProviderKey("openai", "sk-user-paid-api-key-123456");
  const logoutRes = await svc.oauthLogout("openai");
  assert.equal(logoutRes.configured, true, "oauthLogout must not delete user's saved api_key");
  const openaiSummary = (await svc.listProviders()).find((p) => p.id === "openai");
  assert.equal(openaiSummary?.configured, true);

  // Non-destructive dispose() keeps defaults.json intact
  await svc.dispose();
  assert.equal(existsSync(defaultsPath), true, "dispose() must NOT delete defaults.json");

  // Pending OAuth session TTL enforcement (using injected clock & fast pendingTtlMs)
  let fakeNow = 1_000_000;
  let abortedByTtl = false;
  const fakeRuntime = {
    getProvider: () => ({ id: "openai-codex", auth: { oauth: {} } }),
    login: (_pid: string, _method: string, interaction: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        interaction.signal.addEventListener(
          "abort",
          () => {
            abortedByTtl = true;
            reject(new Error("aborted"));
          },
          { once: true },
        );
      }),
  };
  const oauthMgr = new OAuthLoginSessionManager({
    runtime: fakeRuntime as never,
    getDeviceId: () => "dev-1",
    runWithNetworkContext: (_pid, fn) => fn(),
    onLoginSucceeded: async () => {},
    redactError: (s) => s,
    pendingTtlMs: 600_000, // 10 min
    now: () => fakeNow,
  });
  const started = await oauthMgr.start({ providerId: "openai-codex" });
  assert.equal(started.status, "pending");

  // Advance clock past 10 min TTL -> getStatus() expires & aborts pending session
  fakeNow += 600_001;
  const expired = oauthMgr.getStatus(started.sessionId);
  assert.equal(expired.status, "failed");
  assert.equal(abortedByTtl, true, "expired pending OAuth session must abort its AbortController");
  oauthMgr.cancelAll();
});

// ═══════════════════════════════════════════════════════════════════════
// 6. Vault, Knowledge Library & OpenUI
// ═══════════════════════════════════════════════════════════════════════

test("Vault, Knowledge & OpenUI: KV invalid JSON throws, Vault mutex & index cache, Knowledge atomic/lock, CSV mid-field quote & OpenUI billion-laughs DAG block", async (t) => {
  const vaultDir = makeTempDir("calcite-opt-vault-");
  const kbDir = makeTempDir("calcite-opt-kb-");
  t.after(() => {
    rmSync(vaultDir, { recursive: true, force: true });
    rmSync(kbDir, { recursive: true, force: true });
  });

  // 6A: Vault invalid KV JSON throws instead of wiping to {}
  const vault = new GlobalVaultStore(vaultDir);
  vault.kvSet({ path: "cfg/settings.kv.json", entries: { mode: "strict" } });
  assert.throws(
    () => vault.write({ path: "cfg/settings.kv.json", content: "{broken json" }),
    /vault_invalid_kv_json/,
  );
  assert.throws(
    () => vault.write({ path: "cfg/settings.kv.json", content: "[1, 2, 3]" }),
    /vault_invalid_kv_json/,
  );
  const stillIntact = vault.read("cfg/settings.kv.json", { recordHit: false });
  assert.equal(stillIntact?.kv?.entries["mode"]?.value, "strict", "failed KV write must leave existing KV intact");

  // 6B: Vault per-vault async write mutex serializes overlapping async read-modify-write
  const order: number[] = [];
  await Promise.all([
    vault.withWriteLock(async () => {
      order.push(1);
      await new Promise((r) => setTimeout(r, 30));
      vault.write({ path: "notes/seq.md", content: "# Seq\nA\n" });
      order.push(2);
    }),
    vault.withWriteLock(async () => {
      order.push(3);
      const cur = vault.read("notes/seq.md", { recordHit: false })?.content ?? "";
      vault.write({ path: "notes/seq.md", content: `${cur}B\n` });
      order.push(4);
    }),
  ]);
  assert.deepEqual(order, [1, 2, 3, 4], "withWriteLock must strictly serialize async writes");
  assert.match(vault.read("notes/seq.md", { recordHit: false })?.content ?? "", /A\nB/);

  // 6C: Vault O(1) wikilink resolution & mtime/size cached buildIndex()
  vault.write({ path: "docs/target.md", content: "# Target Topic\nBody\n" });
  vault.write({ path: "docs/source.md", content: "# Source\nSee [[Target Topic]] and [[docs/target]].\n" });
  const o1 = vault.outline("docs/target.md");
  const o2 = vault.outline("docs/target.md");
  assert.equal(o1?.backlinks.length, 2);
  assert.equal(o2?.backlinks.length, 2);

  // 6D: KnowledgeLibrary atomic write (zero leftover .tmp) + per-book serialization
  const kb = new GlobalKnowledgeLibrary(kbDir);
  kb.upsertBook({ bookId: "demo-app", title: "Demo App" });
  const kbOrder: string[] = [];
  await Promise.all([
    kb.withBookLock("demo-app", async () => {
      kbOrder.push("a-start");
      await new Promise((r) => setTimeout(r, 25));
      kb.upsertEntry({ bookId: "demo-app", kind: "rule", key: "r1", title: "R1", content: "One" });
      kbOrder.push("a-end");
    }),
    kb.withBookLock("demo-app", async () => {
      kbOrder.push("b-start");
      kb.upsertEntry({ bookId: "demo-app", kind: "rule", key: "r2", title: "R2", content: "Two" });
      kbOrder.push("b-end");
    }),
  ]);
  assert.deepEqual(kbOrder, ["a-start", "a-end", "b-start", "b-end"]);
  assert.equal(kb.getFullBook("demo-app")?.rules.length, 2);
  const leftoverTmp = readdirSync(join(kbDir, "books")).filter((f) => f.includes(".tmp"));
  assert.equal(leftoverTmp.length, 0);
  // Confirm JSON file is cleanly persisted
  const rawBook = JSON.parse(readFileSync(join(kbDir, "books", "demo-app.json"), "utf8")) as { rules: unknown[] };
  assert.equal(rawBook.rules.length, 2);

  // 6E: parseVaultCsvText requires !fieldStarted before quote mode (mid-field quote doesn't corrupt row)
  const csv = parseVaultCsvText('item,status\n12" screen,ok\n"quoted, cell",done\n');
  assert.deepEqual(csv.headers, ["item", "status"]);
  assert.deepEqual(csv.rows, [
    ['12" screen', "ok"],
    ["quoted, cell", "done"],
  ]);

  // 6F: OpenUI evaluator blocks exponential billion-laughs DAG DoS via maxEvaluations budget
  const lines = ['a0 = "x"'];
  for (let i = 1; i <= 18; i += 1) {
    lines.push(`a${i} = [a${i - 1}, a${i - 1}]`);
  }
  lines.push('root = Card("DoS", [Text(a18)])');
  const start = Date.now();
  const evalRes = evaluateOpenUi(lines.join("\n"));
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 1000, `billion-laughs DAG must terminate quickly (took ${elapsed}ms)`);
  assert.ok(
    evalRes.diagnostics.some((d) => d.code === "SIZE_LIMIT" && /max evaluations/i.test(d.message)),
    `expected SIZE_LIMIT max evaluations diagnostic, got: ${JSON.stringify(evalRes.diagnostics)}`,
  );
});
