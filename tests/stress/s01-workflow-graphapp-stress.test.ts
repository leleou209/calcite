/**
 * S01 · Calcite Workflow, Node Performance & Graph-App High-Pressure Stress Suite
 *
 * Covers 5 real-execution stress pillars:
 * 1. Large-scale mixed DAG (52 nodes) & cyclic/chamber hybrid topology (44 nodes):
 *    diagnose/compile/staleness latency, execution throughput, RSS/heap delta, zero dropped/stuck nodes.
 * 2. Loop & Return Stress:
 *    - 25-iteration for_each + external AND-barrier + warm return (scaling & memory check)
 *    - 15-iteration cold return on sustained service (stopService lifecycle)
 *    - Multi-turn persistent WebApp loop (3 turns × 18 iterations) verifying FlowLoop + returnCounts reset
 *    - Multi-turn persistent ReAct loop (2 turns × 15 tool calls) verifying returnCounts reset & zero dup user msgs
 * 3. File-Backed Polyglot Code Nodes (script-js TS/ESM + script-py):
 *    - 20 concurrent polyglot file-backed nodes (sibling imports + node_modules + statePatch)
 *    - Same-second same-byte-length mid-run hot-edit immediate reload (TS & Python) + zero temp/process leaks
 * 4. Graph-App (builtin:work-browser + LocalAppHostService + App Bridge v2) High-Concurrency Stress:
 *    - 20 sequential + 20 concurrent invoke(sync) (zero cross-contamination, zero dropped, zero stuck)
 *    - 10 simultaneous SSE streams + abrupt client disconnects + mid-invoke raw socket destroy
 *    - 128 concurrent Blackboard reducer writes (replace, append, append_by_id, merge_shallow)
 *    - Fast failure & recovery on downstream node_failed + rapid run.stop zero-port/zero-SSE leak assertions
 * 5. Node-Type Throughput & Profiling Table (p50/p95 across all 10 core node classes + archive/compiler primitives).
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type {
  CompiledNodePlan,
  EdgeDefV2,
  ExecutorFactoryV2,
  GraphMessageRecord,
  GraphTopologyDef,
  MediaAttachment,
  NodeExecutorV2,
  NodeInstanceDef,
  NodeRequestV2,
  NodeResultV2,
} from "@calcite/contract";
import { SlotArchiveStore, StalenessEngine } from "@calcite/archive";
import { FileArtifactStore } from "@calcite/artifacts";
import { computeRunMetrics } from "@calcite/audit";
import {
  compileChamberForExecution,
  compileGraphV2,
  createEmptyChamber,
  diagnoseGraphV2,
} from "@calcite/graph";
import {
  CalciteDecisionService,
  DecisionGateExecutor,
  DefaultExecutorFactoryV2,
  FlowLoopExecutor,
  ScriptNodeExecutor,
  SubgraphNodeExecutor,
  ToolNodeExecutor,
  WorkBrowserExecutor,
  getProcessSupervisor,
  type PiSessionLike,
  type SubgraphInvokeRequest,
  type SubgraphInvokeResult,
} from "@calcite/node-agent";
import { PrefabRegistry } from "@calcite/prefab";
import { MessageFlowRuntimeV2 } from "@calcite/runtime";
import { createCalciteDaemon } from "../../apps/daemon/src/index.ts";

// ─────────────────────────────────────────────────────────────────────────────
// Shared Helpers & Stats Utilities
// ─────────────────────────────────────────────────────────────────────────────

function withTempDir<T>(prefix: string, fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 50 });
    });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 12_000,
  intervalMs = 40,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await sleep(intervalMs);
  }
  return false;
}

function isTcpPortListening(port: number, timeoutMs = 300): Promise<boolean> {
  return new Promise((done) => {
    const sock = createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      sock.destroy();
      done(ok);
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false));
  });
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

interface LatencyStats {
  samples: number;
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  meanMs: number;
  opsPerSec: number;
}

function summarizeLatencies(rawSamples: readonly number[]): LatencyStats {
  const sorted = [...rawSamples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const meanMs = sorted.length > 0 ? sum / sorted.length : 0;
  return {
    samples: sorted.length,
    minMs: sorted[0] ?? 0,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    maxMs: sorted[sorted.length - 1] ?? 0,
    meanMs,
    opsPerSec: meanMs > 0 ? 1000 / meanMs : 0,
  };
}

function makeNode(
  prefabs: PrefabRegistry,
  uid: string,
  prefabId: string,
  overrides: Record<string, unknown> = {},
): NodeInstanceDef {
  const pf = prefabs.get(prefabId);
  assert.ok(pf, `prefab ${prefabId} must exist`);
  return {
    uid,
    prefabId,
    primitive: pf.primitive,
    overrides: overrides as NodeInstanceDef["overrides"],
    lifecycle: "active",
    execMode: "active",
  };
}

function createDeterministicDecisionService(
  agentDir: string,
  chooseRoute: (inputText: string, candidates: string[]) => string = (_txt, cands) => cands[0] ?? "fast",
): CalciteDecisionService {
  const fakeFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      input?: string | Array<{ text?: string }>;
      questions?: Record<string, { type: string; criteria?: Record<string, string> }>;
    };
    const inputText =
      typeof body.input === "string"
        ? body.input
        : Array.isArray(body.input)
          ? body.input.map((b) => b.text ?? "").join("\n")
          : "";
    const answers: Record<string, unknown> = {};
    for (const [qid, q] of Object.entries(body.questions ?? {})) {
      if (q.type === "choice") {
        const keys = Object.keys(q.criteria ?? {});
        const picked = chooseRoute(inputText, keys);
        const probabilities: Record<string, number> = {};
        for (const k of keys) probabilities[k] = k === picked ? 0.94 : 0.06 / Math.max(1, keys.length - 1);
        answers[qid] = { type: "choice", choice: picked, probabilities, confidence: 0.94 };
      } else {
        answers[qid] = { type: "noul", noul: 0.91, confidence: 0.91 };
      }
    }
    return new Response(
      JSON.stringify({ answers, usage: { total_input_tokens: 32, total_output_tokens: 0 } }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
  return new CalciteDecisionService({
    agentDir,
    apiKeys: { google: "stress-fake-decision-key" },
    fetchFn: fakeFetch,
  });
}

function findLeakedRunnerTempDirs(workspaceDir: string): string[] {
  const leaks: string[] = [];
  const normWs = workspaceDir.toLowerCase();
  try {
    for (const name of readdirSync(tmpdir())) {
      if (!name.startsWith("calcite-jsmod-") && !name.startsWith("calcite-py-")) continue;
      const dir = join(tmpdir(), name);
      for (const probe of ["input.json", "runner.mjs", "_calcite_runner.py"]) {
        const f = join(dir, probe);
        try {
          if (existsSync(f) && readFileSync(f, "utf8").toLowerCase().includes(normWs)) {
            leaks.push(name);
            break;
          }
        } catch {
          /* dir deleted concurrently by another process */
        }
      }
    }
  } catch {
    /* ignore */
  }
  return leaks;
}

async function waitForDaemonWorkBrowser(
  rpc: <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>,
  runId: string,
  nodeUid: string,
): Promise<{ origin: string; port: number; url: string; token: string }> {
  let result: { origin: string; port: number; url: string; token: string } | undefined;
  const ok = await waitUntil(async () => {
    const view = await rpc<{
      nodes: Array<{ nodeUid: string; status: string; serviceMeta?: Record<string, unknown> }>;
    }>("run.view", { runId });
    const node = view.nodes.find((n) => n.nodeUid === nodeUid);
    if (node?.status === "sustained" && typeof node.serviceMeta?.url === "string") {
      const u = new URL(node.serviceMeta.url);
      result = {
        origin: u.origin,
        port: Number(u.port),
        url: u.href,
        token: String(node.serviceMeta.bridgeToken ?? ""),
      };
      return true;
    }
    return false;
  }, 10_000, 40);
  assert.equal(ok, true, `work-browser node '${nodeUid}' failed to reach sustained state`);
  return result!;
}

function createChamberRunner(
  prefabs: PrefabRegistry,
  archive: SlotArchiveStore,
  factory: ExecutorFactoryV2,
): (req: SubgraphInvokeRequest) => Promise<SubgraphInvokeResult> {
  return async (req) => {
    assert.equal(req.mode, "chamber", "only chamber mode expected in stress runner");
    assert.ok(req.inlineGraph, "inlineGraph required");
    const compiled = compileChamberForExecution({
      chamberUid: req.chamberUid ?? req.parentNodeUid,
      inlineGraph: req.inlineGraph,
      outerPortInputs: req.outerPortInputs ?? {},
      compiledGraphId: `${req.graphId}__ch_${req.parentNodeUid}`,
      allowNoSink: true,
    });
    const rt = new MessageFlowRuntimeV2({
      topology: compiled.topology,
      prefabs,
      archive,
      executors: factory,
      runId: req.subRunIdHint ?? `${req.runId}__ch_${req.parentNodeUid}`,
    });
    const rep = await rt.run({
      graphId: compiled.topology.id,
      branchId: req.childBranchId ?? req.branchId,
      target: { mode: "full" },
    });
    if (rep.status !== "completed") {
      return { output: "", outputs: rep.outputs, error: `chamber_${rep.status}:${rep.finalReason}` };
    }
    const firstSink = Object.values(compiled.outputPinSinkUids)[0];
    const out = firstSink ? (rep.outputs[firstSink] ?? "") : Object.values(rep.outputs).join("\n");
    return { output: out, content: out, outputs: rep.outputs };
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// SUITE 1 · Large-Scale Mixed DAG (52 nodes) & Cyclic/Chamber Hybrid (44 nodes)
// ─────────────────────────────────────────────────────────────────────────────

describe("S01.1 · Large-Scale Mixed DAG & Cyclic Topologies (40–60 nodes)", () => {
  it("1A · 52-node mixed DAG (source, script-js, script-py, decision-gate, bundle-ops, collection, fan-out/fan-in, sink)", async () => {
    await withTempDir("calcite-s01-dag52-", async (ws) => {
      mkdirSync(join(ws, "inputs"), { recursive: true });
      writeFileSync(join(ws, "inputs", "a.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
      writeFileSync(join(ws, "inputs", "b.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0b]));

      const prefabs = new PrefabRegistry({ workspaceDir: ws });
      prefabs.loadAll();
      const archive = new SlotArchiveStore({ workspaceDir: ws });
      const artifacts = new FileArtifactStore(ws);
      const decisionService = createDeterministicDecisionService(join(ws, "agent"), (txt, cands) => {
        if (txt.includes("ROUTE_FAST") && cands.includes("fast")) return "fast";
        return cands[0] ?? "fast";
      });
      const factory = new DefaultExecutorFactoryV2({
        agentDir: join(ws, "agent"),
        decisionService,
      });

      const imgA: MediaAttachment = { id: "att-a", kind: "image", uri: "inputs/a.png", mimeType: "image/png", name: "a.png" };
      const imgB: MediaAttachment = { id: "att-b", kind: "image", uri: "inputs/b.png", mimeType: "image/png", name: "b.png" };

      const nodes: Record<string, NodeInstanceDef> = {};
      const edges: Record<string, EdgeDefV2> = {};
      let eSeq = 0;
      const addEdge = (
        from: string,
        to: string,
        extra: Partial<EdgeDefV2> = {},
      ): void => {
        const id = `e_${++eSeq}`;
        edges[id] = { id, from, to, kind: "required", enabled: true, ...extra };
      };

      // Layer 0: 4 sources
      nodes.src_text = makeNode(prefabs, "src_text", "builtin:source-text", {
        source: { active: true, mode: "text", defaultContent: "ROUTE_FAST|seed=42" },
      });
      nodes.src_json = makeNode(prefabs, "src_json", "builtin:source-text", {
        source: { active: true, mode: "text", defaultContent: JSON.stringify({ title: "DAG52", meta: { score: 99 } }) },
      });
      nodes.src_media_a = makeNode(prefabs, "src_media_a", "builtin:source-media", {
        source: { active: true, mode: "media", defaultContent: "media-a", attachments: [imgA] },
      });
      nodes.src_media_b = makeNode(prefabs, "src_media_b", "builtin:source-media", {
        source: { active: true, mode: "media", defaultContent: "media-b", attachments: [imgB] },
      });

      // Layer 1: 8 script-js inline + 4 script-py inline (12 nodes)
      for (let i = 0; i < 8; i += 1) {
        const uid = `js_fan_${i}`;
        nodes[uid] = makeNode(prefabs, uid, "builtin:script-js", {
          script: {
            runtime: "js",
            command: "",
            code: `return "ROUTE_FAST|JS_${i}:" + String(input || "").length;`,
            timeoutMs: 15_000,
          },
        });
        addEdge("src_text", uid);
      }
      for (let i = 0; i < 4; i += 1) {
        const uid = `py_fan_${i}`;
        nodes[uid] = makeNode(prefabs, uid, "builtin:script-py", {
          script: {
            runtime: "python",
            command: "",
            code: [
              "import calcite_io",
              "data = calcite_io.read_inputs()",
              `calcite_io.write_outputs(content=f"PY_${i}:" + str(len(data.get('text', ''))))`,
            ].join("\n"),
            timeoutMs: 15_000,
          },
        });
        addEdge("src_text", uid);
      }

      // Layer 2: 4 decision-gate routers -> 8 conditional branch script-js (4 fast active, 4 deep skipped)
      for (let i = 0; i < 4; i += 1) {
        const routerUid = `dg_${i}`;
        const fastUid = `br_fast_${i}`;
        const deepUid = `br_deep_${i}`;
        nodes[routerUid] = makeNode(prefabs, routerUid, "builtin:router", {
          outputContract: { mode: "route", routes: ["fast", "deep"] },
          decisionGate: {
            enabled: true,
            mode: "choice",
            provider: "google",
            minConfidence: 0.4,
            fallbackRoute: "fast",
            branchCriteria: { fast: "fast path", deep: "deep path" },
          },
        });
        nodes[fastUid] = makeNode(prefabs, fastUid, "builtin:script-js", {
          script: { runtime: "js", command: "", code: `return "FAST_${i}:" + String(input || "");`, timeoutMs: 15_000 },
        });
        nodes[deepUid] = makeNode(prefabs, deepUid, "builtin:script-js", {
          script: { runtime: "js", command: "", code: `return "DEEP_${i}:" + String(input || "");`, timeoutMs: 15_000 },
        });
        addEdge(`js_fan_${i}`, routerUid);
        addEdge(routerUid, fastUid, { kind: "conditional", conditionRoute: "fast" });
        addEdge(routerUid, deepUid, { kind: "conditional", conditionRoute: "deep" });
      }

      // Layer 3: 4 bundle-pack + 4 bundle-unpack + 4 bundle-switch (12 nodes)
      for (let i = 0; i < 4; i += 1) {
        const packUid = `b_pack_${i}`;
        const unpackUid = `b_unpack_${i}`;
        const swUid = `b_switch_${i}`;
        nodes[packUid] = makeNode(prefabs, packUid, "builtin:bundle-pack", {
          joinPolicy: "AND",
          bundleOps: { mode: "pack", packStrategy: "packet" },
        });
        nodes[unpackUid] = makeNode(prefabs, unpackUid, "builtin:bundle-unpack", {
          bundleOps: { mode: "unpack", unpackStrategy: "by_field", unpackFields: ["title", "meta.score"] },
        });
        nodes[swUid] = makeNode(prefabs, swUid, "builtin:bundle-switch", {
          bundleOps: {
            mode: "switch",
            defaultPortId: "default",
            rules: [
              { id: "r_fast", label: "fast", portId: "branch_a", matchType: "contains", value: "FAST_" },
            ],
          },
        });
        addEdge(`js_fan_${i + 4}`, packUid, { toPort: "item_1" });
        addEdge(`py_fan_${i}`, packUid, { toPort: "item_2" });
        addEdge("src_json", unpackUid);
        addEdge(`br_fast_${i}`, swUid);
        addEdge(`br_deep_${i}`, swUid);
        // XOR on switch so it accepts whichever branch ran!
        nodes[swUid]!.overrides = { ...nodes[swUid]!.overrides, joinPolicy: "XOR" };
      }

      // Layer 4: 4 collection nodes (album, folder, basket, shelf)
      nodes.col_album = makeNode(prefabs, "col_album", "builtin:album", {
        collection: { kind: "album", title: "StressAlbum", items: [] },
      });
      nodes.col_folder = makeNode(prefabs, "col_folder", "builtin:folder", {
        collection: { kind: "folder", title: "StressFolder", items: [] },
      });
      nodes.col_basket = makeNode(prefabs, "col_basket", "builtin:output-basket", {
        collection: { kind: "basket", title: "StressBasket", items: [], outputPath: "out/basket-manifest.md", saveManifest: true },
      });
      nodes.col_shelf = makeNode(prefabs, "col_shelf", "builtin:resource-shelf", {
        collection: { kind: "shelf", title: "StressShelf", items: [] },
      });
      addEdge("src_media_a", "col_album", { toPort: "in" });
      addEdge("src_media_b", "col_album", { toPort: "in" });
      addEdge("src_media_a", "col_folder", { toPort: "in" });
      addEdge("src_media_b", "col_basket", { toPort: "in" });
      addEdge("src_media_a", "col_shelf", { toPort: "in" });

      // Layer 5: 4 fan-in aggregators (AND joins combining bundle-pack, bundle-unpack, bundle-switch, collections)
      for (let i = 0; i < 4; i += 1) {
        const aggUid = `agg_${i}`;
        nodes[aggUid] = makeNode(prefabs, aggUid, "builtin:script-js", {
          joinPolicy: "AND",
          script: {
            runtime: "js",
            command: "",
            code: `
              const parts = Object.keys(inputs.ports || {}).sort().map((k) => k + "=" + String(inputs.ports[k]?.[0] ?? "").slice(0, 40));
              return JSON.stringify({ agg: ${i}, count: parts.length, textLen: String(inputs.text || "").length });
            `,
            timeoutMs: 15_000,
          },
        });
        addEdge(`b_pack_${i}`, aggUid, { fromPort: "bundle", toPort: "p_pack" });
        addEdge(`b_unpack_${i}`, aggUid, { fromPort: "title", toPort: "p_title" });
        addEdge(`b_switch_${i}`, aggUid, { fromPort: "branch_a", toPort: "p_sw", kind: "conditional", conditionRoute: "branch_a" });
      }
      addEdge("col_album", "agg_0", { fromPort: "images", toPort: "p_col" });
      addEdge("col_folder", "agg_1", { fromPort: "items", toPort: "p_col" });
      addEdge("col_basket", "agg_2", { fromPort: "items", toPort: "p_col" });
      addEdge("col_shelf", "agg_3", { fromPort: "items", toPort: "p_col" });

      // Layer 6: 4 sinks (2 preview + 2 file artifacts)
      for (let i = 0; i < 4; i += 1) {
        const sinkUid = `sink_${i}`;
        nodes[sinkUid] = makeNode(prefabs, sinkUid, i < 2 ? "builtin:sink-preview" : "builtin:sink-artifact", {
          sink: i < 2 ? { writeFile: false } : { writeFile: true, outputPath: `deliverables/dag52_${i}.json`, format: "json" },
        });
        addEdge(`agg_${i}`, sinkUid);
      }

      const topo: GraphTopologyDef = {
        schemaVersion: 2,
        id: "stress-dag-52",
        name: "Stress 52-Node Mixed DAG",
        profileTags: [],
        version: 1,
        maxLoopCount: 5,
        blackboard: {},
        nodes,
        edges,
      };
      const nodeCount = Object.keys(topo.nodes).length;
      const edgeCount = Object.keys(topo.edges).length;
      assert.equal(nodeCount, 52, `expected exact 52 nodes, got ${nodeCount}`);

      const tDiag0 = performance.now();
      const diags = diagnoseGraphV2(topo, prefabs);
      const diagMs = performance.now() - tDiag0;
      const diagErrors = diags.filter((d) => d.severity === "error");
      assert.deepEqual(diagErrors, [], `DAG52 diagnose errors: ${JSON.stringify(diagErrors)}`);

      const tComp0 = performance.now();
      const plan = compileGraphV2(topo, prefabs);
      const compMs = performance.now() - tComp0;
      assert.equal(plan.topoOrder.length, 52);

      const tStaleCold0 = performance.now();
      const staleCold = StalenessEngine.evaluate(plan, archive, topo.id, "main");
      const staleColdMs = performance.now() - tStaleCold0;
      assert.equal(Object.keys(staleCold).length, 52);

      const memBefore = process.memoryUsage();
      let peakRss = memBefore.rss;
      let peakHeap = memBefore.heapUsed;
      const memSampler = setInterval(() => {
        const m = process.memoryUsage();
        if (m.rss > peakRss) peakRss = m.rss;
        if (m.heapUsed > peakHeap) peakHeap = m.heapUsed;
      }, 25);
      memSampler.unref?.();

      const events: Array<Record<string, unknown>> = [];
      const tRun0 = performance.now();
      const report = await new MessageFlowRuntimeV2({
        topology: topo,
        prefabs,
        archive,
        executors: factory,
        artifacts,
        runId: "run-s01-dag52",
        onEvent: (ev) => events.push(ev as unknown as Record<string, unknown>),
      }).run({ graphId: topo.id, branchId: "main", target: { mode: "full" } });
      const runMs = performance.now() - tRun0;
      clearInterval(memSampler);

      const memAfter = process.memoryUsage();
      const metrics = computeRunMetrics("run-s01-dag52", events);

      // Warm staleness evaluation after all executed slots are archived on disk
      const tStaleWarm0 = performance.now();
      const staleWarm = StalenessEngine.evaluate(plan, archive, topo.id, "main");
      const staleWarmMs = performance.now() - tStaleWarm0;

      console.log(
        `[S01.1A DAG52] nodes=${nodeCount} edges=${edgeCount} diag=${diagMs.toFixed(1)}ms compile=${compMs.toFixed(1)}ms ` +
          `staleCold=${staleColdMs.toFixed(1)}ms staleWarm=${staleWarmMs.toFixed(1)}ms run=${runMs.toFixed(1)}ms ` +
          `executed=${metrics.totalNodesExecuted} throughput=${((metrics.totalNodesExecuted * 1000) / Math.max(1, runMs)).toFixed(1)}nodes/s ` +
          `rssDelta=${((peakRss - memBefore.rss) / 1048576).toFixed(1)}MB heapDelta=${((peakHeap - memBefore.heapUsed) / 1048576).toFixed(1)}MB ` +
          `finalHeapDelta=${((memAfter.heapUsed - memBefore.heapUsed) / 1048576).toFixed(1)}MB`,
      );

      assert.equal(report.status, "completed", `DAG52 failed: ${report.finalReason} statuses=${JSON.stringify(report.nodeStatuses)}`);
      assert.equal(report.completedSinks.length, 4, "all 4 sinks must complete");

      // Verify zero stuck nodes (no idle/running) and deep branches cleanly skipped
      const stuck = Object.entries(report.nodeStatuses).filter(([, s]) => s === "idle" || s === "running" || s === "failed");
      assert.deepEqual(stuck, [], `found stuck/failed nodes: ${JSON.stringify(stuck)}`);
      for (let i = 0; i < 4; i += 1) {
        assert.equal(report.nodeStatuses[`br_fast_${i}`], "complete");
        assert.equal(report.nodeStatuses[`br_deep_${i}`], "skipped");
        const sinkParsed = JSON.parse(report.outputs[`sink_${i}`] ?? "{}") as { agg: number; count: number };
        assert.equal(sinkParsed.agg, i);
        assert.equal(sinkParsed.count, 4);
      }
      assert.equal(existsSync(join(ws, "deliverables", "dag52_2.json")), true);
      assert.equal(existsSync(join(ws, "deliverables", "dag52_3.json")), true);
      assert.equal(existsSync(join(ws, "out", "basket-manifest.md")), true);
      const nonFreshExecuted = Object.entries(staleWarm)
        .filter(([uid, st]) => report.nodeStatuses[uid] === "complete" && st.status !== "fresh")
        .map(([uid, st]) => ({ uid, status: st.status, reasons: st.reasons }));
      if (nonFreshExecuted.length > 0) {
        console.log("[S01.1A DAG52 STALE_DEBUG]", JSON.stringify(nonFreshExecuted.slice(0, 8)));
      }
      assert.equal(staleWarm.sink_0?.status, "fresh", `sink_0 should be fresh after full run; nonFresh=${JSON.stringify(nonFreshExecuted.slice(0, 6))}`);
      assert.equal(getProcessSupervisor().listActive().length, 0, "zero leaked child processes after DAG52");
    });
  });

  it("1B · 44-node cyclic + chamber hybrid topology (bounded return loop + 2 chambers + fan-out/fan-in)", async () => {
    await withTempDir("calcite-s01-cyc44-", async (ws) => {
      const prefabs = new PrefabRegistry({ workspaceDir: ws });
      prefabs.loadAll();
      const archive = new SlotArchiveStore({ workspaceDir: ws });
      const decisionService = createDeterministicDecisionService(join(ws, "agent"), (_t, cands) =>
        cands.includes("go") ? "go" : (cands[0] ?? "go"),
      );

      let factory!: ExecutorFactoryV2;
      factory = new DefaultExecutorFactoryV2({
        agentDir: join(ws, "agent"),
        decisionService,
        runSubgraph: (req) => createChamberRunner(prefabs, archive, factory)(req),
      });

      const makeInlineChamber = (name: string) => {
        const ch = createEmptyChamber({ id: name, name });
        ch.inlineGraph.nodes.c_step1 = makeNode(prefabs, "c_step1", "builtin:script-js", {
          script: { runtime: "js", command: "", code: `return "${name}:S1:" + String(input || "").length;`, timeoutMs: 15_000 },
        });
        ch.inlineGraph.nodes.c_step2 = makeNode(prefabs, "c_step2", "builtin:script-js", {
          script: { runtime: "js", command: "", code: `return "${name}:S2:" + String(input || "");`, timeoutMs: 15_000 },
        });
        ch.inlineGraph.edges.ce1 = { id: "ce1", from: "__chamber_in__", fromPort: "in", to: "c_step1", kind: "required", enabled: true };
        ch.inlineGraph.edges.ce2 = { id: "ce2", from: "c_step1", to: "c_step2", kind: "required", enabled: true };
        ch.inlineGraph.edges.ce3 = { id: "ce3", from: "c_step2", to: "__chamber_out__", toPort: "out", kind: "required", enabled: true };
        return ch;
      };

      const nodes: Record<string, NodeInstanceDef> = {};
      const edges: Record<string, EdgeDefV2> = {};
      let eSeq = 0;
      const addEdge = (from: string, to: string, extra: Partial<EdgeDefV2> = {}): void => {
        const id = `e_${++eSeq}`;
        edges[id] = { id, from, to, kind: "required", enabled: true, ...extra };
      };

      // 2 sources + 8 pre-fanout script-js + 1 bundle-pack = 11 nodes
      nodes.src_items = makeNode(prefabs, "src_items", "builtin:source-text", {
        source: { active: true, mode: "text", defaultContent: JSON.stringify(["c0", "c1", "c2", "c3", "c4"]) },
      });
      nodes.src_cfg = makeNode(prefabs, "src_cfg", "builtin:source-text", {
        source: { active: true, mode: "text", defaultContent: "CFG=OK" },
      });
      nodes.pre_pack = makeNode(prefabs, "pre_pack", "builtin:bundle-pack", {
        joinPolicy: "AND",
        bundleOps: { mode: "pack", packStrategy: "collection" },
      });
      for (let i = 0; i < 8; i += 1) {
        const uid = `pre_${i}`;
        nodes[uid] = makeNode(prefabs, uid, "builtin:script-js", {
          script: { runtime: "js", command: "", code: `return "PRE_${i}:" + String(input || "");`, timeoutMs: 15_000 },
        });
        addEdge("src_cfg", uid);
        addEdge(uid, "pre_pack", { toPort: "item_1" });
      }

      // 5-node bounded return loop (loop_drv -> loop_w1 -> loop_w2 -> loop_back -> return -> loop_drv) = +4 nodes (15)
      nodes.loop_drv = makeNode(prefabs, "loop_drv", "builtin:loop-driver", {
        flowLoop: { role: "driver", mode: "for_each", maxIterations: 8, collectMode: "array_json" },
      });
      nodes.loop_w1 = makeNode(prefabs, "loop_w1", "builtin:script-js", {
        joinPolicy: "AND",
        ports: {
          inputs: [
            { id: "item", label: "item", dataType: "text", role: "required" },
            { id: "ctx", label: "ctx", dataType: "text", role: "required" },
          ],
          outputs: [{ id: "out", label: "out", dataType: "text", role: "normal" }],
        },
        script: {
          runtime: "js",
          command: "",
          code: `return String(inputs.item || "") + "#" + String(inputs.ctx || "").slice(0, 6);`,
          timeoutMs: 15_000,
        },
      });
      nodes.loop_w2 = makeNode(prefabs, "loop_w2", "builtin:script-js", {
        script: { runtime: "js", command: "", code: `return String(input || "").toUpperCase();`, timeoutMs: 15_000 },
      });
      nodes.loop_back = makeNode(prefabs, "loop_back", "builtin:loop-goback", {
        flowLoop: { role: "go_back", condition: { kind: "always" }, maxIterations: 8 },
      });
      addEdge("src_items", "loop_drv", { toPort: "in" });
      addEdge("loop_drv", "loop_w1", { fromPort: "body", toPort: "item", kind: "conditional", conditionRoute: "body" });
      addEdge("pre_pack", "loop_w1", { fromPort: "bundle", toPort: "ctx" });
      addEdge("loop_w1", "loop_w2");
      addEdge("loop_w2", "loop_back");
      addEdge("loop_back", "loop_drv", {
        fromPort: "return",
        toPort: "loop_back",
        kind: "return",
        returnPolicy: { resetMode: "warm", maxIterations: 8 },
      });

      // 2 chambers (+2 = 17)
      const ch1 = makeInlineChamber("ch_alpha");
      const ch2 = makeInlineChamber("ch_beta");
      nodes.ch_1 = makeNode(prefabs, "ch_1", "builtin:chamber", {
        ports: ch1.ports,
        subgraph: { mode: "chamber", targetGraphId: "ch_1", inputMap: {}, outputMap: {}, inlineGraph: ch1.inlineGraph },
      });
      nodes.ch_2 = makeNode(prefabs, "ch_2", "builtin:chamber", {
        ports: ch2.ports,
        subgraph: { mode: "chamber", targetGraphId: "ch_2", inputMap: {}, outputMap: {}, inlineGraph: ch2.inlineGraph },
      });
      addEdge("loop_drv", "ch_1", { fromPort: "done", toPort: "in", kind: "conditional", conditionRoute: "done" });
      addEdge("loop_drv", "ch_2", { fromPort: "done", toPort: "in", kind: "conditional", conditionRoute: "done" });

      // Post-processing: 24 nodes (20 script-js in 2 layers of 10 + 2 decision-gates + 2 sinks) => 17 + 27 = 44 nodes
      nodes.post_dg_a = makeNode(prefabs, "post_dg_a", "builtin:router", {
        outputContract: { mode: "route", routes: ["go", "hold"] },
        decisionGate: { enabled: true, mode: "choice", provider: "google", fallbackRoute: "go" },
      });
      nodes.post_dg_b = makeNode(prefabs, "post_dg_b", "builtin:router", {
        outputContract: { mode: "route", routes: ["go", "hold"] },
        decisionGate: { enabled: true, mode: "choice", provider: "google", fallbackRoute: "go" },
      });
      addEdge("ch_1", "post_dg_a");
      addEdge("ch_2", "post_dg_b");

      nodes.post_hold_a = makeNode(prefabs, "post_hold_a", "builtin:script-js", {
        script: { runtime: "js", command: "", code: `return "HOLD_A";` },
      });
      nodes.post_hold_b = makeNode(prefabs, "post_hold_b", "builtin:script-js", {
        script: { runtime: "js", command: "", code: `return "HOLD_B";` },
      });
      addEdge("post_dg_a", "post_hold_a", { kind: "conditional", conditionRoute: "hold" });
      addEdge("post_dg_b", "post_hold_b", { kind: "conditional", conditionRoute: "hold" });

      nodes.sink_a = makeNode(prefabs, "sink_a", "builtin:sink-preview", { sink: { writeFile: false } });
      nodes.sink_b = makeNode(prefabs, "sink_b", "builtin:sink-preview", { sink: { writeFile: false } });
      nodes.merge_a = makeNode(prefabs, "merge_a", "builtin:script-js", {
        joinPolicy: "AND",
        script: { runtime: "js", command: "", code: `return "MERGED_A:" + String(input || "").split("\\n").length;`, timeoutMs: 15_000 },
      });
      nodes.merge_b = makeNode(prefabs, "merge_b", "builtin:script-js", {
        joinPolicy: "AND",
        script: { runtime: "js", command: "", code: `return "MERGED_B:" + String(input || "").split("\\n").length;`, timeoutMs: 15_000 },
      });
      addEdge("merge_a", "sink_a");
      addEdge("merge_b", "sink_b");

      for (let i = 0; i < 10; i += 1) {
        const uidA = `post_a_${i}`;
        const uidB = `post_b_${i}`;
        nodes[uidA] = makeNode(prefabs, uidA, "builtin:script-js", {
          script: { runtime: "js", command: "", code: `return "PA_${i}:" + String(input || "").slice(0, 20);`, timeoutMs: 15_000 },
        });
        nodes[uidB] = makeNode(prefabs, uidB, "builtin:script-js", {
          script: { runtime: "js", command: "", code: `return "PB_${i}:" + String(input || "").slice(0, 20);`, timeoutMs: 15_000 },
        });
        addEdge("post_dg_a", uidA, { kind: "conditional", conditionRoute: "go" });
        addEdge("post_dg_b", uidB, { kind: "conditional", conditionRoute: "go" });
        addEdge(uidA, "merge_a");
        addEdge(uidB, "merge_b");
      }

      // 11 + 4 + 2 + 2 + 2 + 2 + 2 + 20 = 45 nodes!
      const nodeCount = Object.keys(nodes).length;
      assert.ok(nodeCount >= 44 && nodeCount <= 60, `expected 44-60 nodes, got ${nodeCount}`);

      const topo: GraphTopologyDef = {
        schemaVersion: 2,
        id: "stress-cyclic-45",
        name: "Stress 45-Node Cyclic+Chamber Hybrid",
        profileTags: [],
        version: 1,
        maxLoopCount: 8,
        blackboard: {},
        nodes,
        edges,
      };

      const diags = diagnoseGraphV2(topo, prefabs);
      assert.deepEqual(diags.filter((d) => d.severity === "error"), []);

      const t0 = performance.now();
      const report = await new MessageFlowRuntimeV2({
        topology: topo,
        prefabs,
        archive,
        executors: factory,
      }).run({ graphId: topo.id, branchId: "main", target: { mode: "full" } });
      const elapsedMs = performance.now() - t0;

      console.log(
        `[S01.1B CYC45] nodes=${nodeCount} edges=${Object.keys(edges).length} run=${elapsedMs.toFixed(1)}ms ` +
          `status=${report.status} sinks=${report.completedSinks.join(",")}`,
      );
      if (report.status !== "completed") {
        const nonComplete = Object.entries(report.nodeStatuses).filter(([, s]) => s !== "complete");
        const tailEvs = report.events.slice(-15).map((e) => ({ t: e.type, n: e.nodeId, d: e.data }));
        console.log("[S01.1B CYC45 DEBUG] nonComplete=", JSON.stringify(nonComplete), "tailEvents=", JSON.stringify(tailEvs));
      }

      assert.equal(report.status, "completed", `CYC45 failed: ${report.finalReason}`);
      assert.deepEqual(report.completedSinks.sort(), ["sink_a", "sink_b"]);
      assert.match(report.outputs.sink_a ?? "", /^MERGED_A:/);
      assert.match(report.outputs.sink_b ?? "", /^MERGED_B:/);
      assert.equal(report.nodeStatuses.post_hold_a, "skipped");
      assert.equal(report.nodeStatuses.post_hold_b, "skipped");
      assert.equal(archive.listEntries(topo.id, "main", "loop_w1").length, 5, "loop_w1 must execute 5 iterations");
      assert.equal(archive.listEntries(topo.id, "main", "loop_w2").length, 5, "loop_w2 must execute 5 iterations");
      const stuck = Object.entries(report.nodeStatuses).filter(([, s]) => s === "idle" || s === "running" || s === "failed");
      assert.deepEqual(stuck, [], `found stuck nodes: ${JSON.stringify(stuck)}`);
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// SUITE 2 · Loop & Return Stress (15–25 iterations + multi-turn returnCounts)
// ─────────────────────────────────────────────────────────────────────────────

describe("S01.2 · Loop & Return Stress (15–25 iterations, AND-barrier, warm/cold, multi-turn)", () => {
  it("2A · 25-iteration for_each + external AND-barrier + warm return (zero deadlock, linear scaling, bounded heap)", async () => {
    await withTempDir("calcite-s01-loop25-", async (ws) => {
      const prefabs = new PrefabRegistry({ workspaceDir: ws });
      prefabs.loadAll();
      const archive = new SlotArchiveStore({ workspaceDir: ws });

      const N = 25;
      const items = Array.from({ length: N }, (_, i) => `item-${String(i).padStart(2, "0")}`);
      const iterTimesMs: number[] = [];
      let lastIterAt = performance.now();

      const topo: GraphTopologyDef = {
        schemaVersion: 2,
        id: "stress-loop-25",
        name: "25-Iter ForEach AND-Barrier",
        profileTags: [],
        version: 1,
        maxLoopCount: 5,
        blackboard: {},
        nodes: {
          list_src: makeNode(prefabs, "list_src", "builtin:source-text", {
            source: { active: true, mode: "text", defaultContent: JSON.stringify(items) },
          }),
          ext_src: makeNode(prefabs, "ext_src", "builtin:source-text", {
            source: { active: true, mode: "text", defaultContent: "BARRIER_TAG:" },
          }),
          drv: makeNode(prefabs, "drv", "builtin:loop-driver", {
            flowLoop: { role: "driver", mode: "for_each", maxIterations: 30, collectMode: "array_json" },
          }),
          body: makeNode(prefabs, "body", "builtin:script-js", {
            joinPolicy: "AND",
            ports: {
              inputs: [
                { id: "item", label: "item", dataType: "text", role: "required" },
                { id: "prefix", label: "prefix", dataType: "text", role: "required" },
              ],
              outputs: [{ id: "out", label: "out", dataType: "text", role: "normal" }],
            },
          }),
          back: makeNode(prefabs, "back", "builtin:loop-goback", {
            flowLoop: { role: "go_back", condition: { kind: "always" }, maxIterations: 30 },
          }),
          sink: makeNode(prefabs, "sink", "builtin:sink-preview", { sink: { writeFile: false } }),
        },
        edges: {
          e_in: { id: "e_in", from: "list_src", to: "drv", toPort: "in", kind: "required", enabled: true },
          e_body: { id: "e_body", from: "drv", fromPort: "body", to: "body", toPort: "item", kind: "conditional", conditionRoute: "body", enabled: true },
          e_ext: { id: "e_ext", from: "ext_src", to: "body", toPort: "prefix", kind: "required", enabled: true },
          e_b2g: { id: "e_b2g", from: "body", to: "back", kind: "required", enabled: true },
          e_ret: {
            id: "e_ret",
            from: "back",
            fromPort: "return",
            to: "drv",
            toPort: "loop_back",
            kind: "return",
            returnPolicy: { resetMode: "warm", maxIterations: 30 },
            enabled: true,
          },
          e_done: { id: "e_done", from: "drv", fromPort: "done", to: "sink", kind: "conditional", conditionRoute: "done", enabled: true },
        },
      };

      const defaultFactory = new DefaultExecutorFactoryV2({ agentDir: join(ws, "agent") });
      const factory: ExecutorFactoryV2 = {
        async create(node: CompiledNodePlan, ctx): Promise<NodeExecutorV2> {
          if (node.uid === "body") {
            return {
              nodeUid: node.uid,
              async execute(req: NodeRequestV2): Promise<NodeResultV2> {
                const now = performance.now();
                iterTimesMs.push(now - lastIterAt);
                lastIterAt = now;
                const item = req.portInputs?.item?.[0]?.content ?? "";
                const prefix = req.portInputs?.prefix?.[0]?.content ?? "";
                return { content: `${prefix}${item.toUpperCase()}` };
              },
              async reset() {},
              refresh() {},
              dispose() {},
            };
          }
          return defaultFactory.create(node, ctx);
        },
      };

      let checkpointsCount = 0;
      let lastCheckpointBytes = 0;
      const heapBefore = process.memoryUsage().heapUsed;
      const t0 = performance.now();
      const report = await new MessageFlowRuntimeV2({
        topology: topo,
        prefabs,
        archive,
        executors: factory,
        onCheckpoint: (snap) => {
          checkpointsCount += 1;
          lastCheckpointBytes = Buffer.byteLength(JSON.stringify(snap), "utf8");
        },
      }).run({ graphId: topo.id, branchId: "main", target: { mode: "full" } });
      const elapsedMs = performance.now() - t0;
      const heapDeltaMb = (process.memoryUsage().heapUsed - heapBefore) / 1048576;

      assert.equal(report.status, "completed", `loop25 failed: ${report.finalReason}`);
      assert.equal(iterTimesMs.length, N, "body must execute exactly 25 times");
      assert.deepEqual(
        JSON.parse(report.outputs.sink ?? "[]"),
        items.map((x) => `BARRIER_TAG:${x.toUpperCase()}`),
      );

      const first5Avg = iterTimesMs.slice(1, 6).reduce((a, b) => a + b, 0) / 5;
      const last5Avg = iterTimesMs.slice(-5).reduce((a, b) => a + b, 0) / 5;
      console.log(
        `[S01.2A LOOP25] wall=${elapsedMs.toFixed(1)}ms first5Avg=${first5Avg.toFixed(2)}ms last5Avg=${last5Avg.toFixed(2)}ms ` +
          `checkpoints=${checkpointsCount} lastCpBytes=${lastCheckpointBytes} heapDelta=${heapDeltaMb.toFixed(1)}MB`,
      );
      assert.ok(lastCheckpointBytes < 512 * 1024, `checkpoint bloated to ${lastCheckpointBytes} bytes`);
      assert.ok(heapDeltaMb < 80, `heap delta bloated to ${heapDeltaMb.toFixed(1)}MB`);
    });
  });

  it("2B · 15-iteration cold return on sustained service (stopService invoked cleanly on every restart + clean exit)", async () => {
    await withTempDir("calcite-s01-cold15-", async (ws) => {
      const prefabs = new PrefabRegistry({ workspaceDir: ws });
      prefabs.loadAll();
      const archive = new SlotArchiveStore({ workspaceDir: ws });

      const MAX_COLD = 15;
      const topo: GraphTopologyDef = {
        schemaVersion: 2,
        id: "stress-cold-15",
        name: "15-Iter Cold Return",
        profileTags: [],
        version: 1,
        maxLoopCount: 5,
        blackboard: {},
        nodes: {
          svc: makeNode(prefabs, "svc", "builtin:work-terminal", {
            workTerminal: {
              steps: [{ id: "s1", command: "mock svc", longRunning: true }],
              readiness: { kind: "tcp_port", port: 4199 },
            },
          }),
          back: makeNode(prefabs, "back", "builtin:loop-goback", {
            flowLoop: { role: "go_back", condition: { kind: "always" }, maxIterations: MAX_COLD },
          }),
          done_sink: makeNode(prefabs, "done_sink", "builtin:sink-preview", { sink: { writeFile: false } }),
        },
        edges: {
          e_sig: { id: "e_sig", from: "svc", fromPort: "stalled", to: "back", kind: "conditional", conditionRoute: "stalled", enabled: true },
          e_ret: {
            id: "e_ret",
            from: "back",
            fromPort: "return",
            to: "svc",
            kind: "return",
            returnPolicy: { resetMode: "cold", maxIterations: MAX_COLD },
            enabled: true,
          },
          e_exit: { id: "e_exit", from: "back", fromPort: "exit", to: "done_sink", kind: "conditional", conditionRoute: "exit", enabled: true },
        },
      };

      let starts = 0;
      let stops = 0;
      let activeInstances = 0;
      let maxConcurrentInstances = 0;

      const factory: ExecutorFactoryV2 = {
        async create(node: CompiledNodePlan): Promise<NodeExecutorV2> {
          if (node.config.flowLoop) return new FlowLoopExecutor(node);
          if (node.uid === "svc") {
            return {
              nodeUid: "svc",
              async execute(): Promise<NodeResultV2> {
                starts += 1;
                activeInstances += 1;
                maxConcurrentInstances = Math.max(maxConcurrentInstances, activeInstances);
                return {
                  content: `svc-boot-${starts}`,
                  sustained: true,
                  portOutputs: { sustained: { content: `boot-${starts}` } },
                };
              },
              async reset() {},
              refresh() {},
              async stopService() {
                if (activeInstances > 0) {
                  activeInstances -= 1;
                  stops += 1;
                }
              },
              dispose() {},
            };
          }
          throw new Error(`unexpected node ${node.uid}`);
        },
      };

      let signalsEmitted = 0;
      const rt = new MessageFlowRuntimeV2({
        topology: topo,
        prefabs,
        archive,
        executors: factory,
        onEvent: (ev) => {
          if (ev.type === "run_sustained_idle" && signalsEmitted <= MAX_COLD) {
            signalsEmitted += 1;
            rt.emitExternalSignal({
              nodeUid: "svc",
              kind: "stalled",
              route: "stalled",
              content: `stall-round-${signalsEmitted}`,
            });
          } else if (ev.type === "node_completed" && ev.nodeId === "done_sink") {
            void rt.stopPersistentRun();
          }
        },
      });

      const t0 = performance.now();
      const report = await rt.run({ graphId: topo.id, branchId: "main", target: { mode: "full" } });
      const elapsedMs = performance.now() - t0;

      console.log(
        `[S01.2B COLD15] wall=${elapsedMs.toFixed(1)}ms starts=${starts} stops=${stops} maxConcurrentSvc=${maxConcurrentInstances} exitOut=${report.outputs.done_sink}`,
      );

      assert.equal(report.status, "completed");
      assert.equal(starts, MAX_COLD + 1, `expected ${MAX_COLD + 1} starts (1 initial + ${MAX_COLD} cold restarts)`);
      assert.equal(stops, MAX_COLD + 1, `expected ${MAX_COLD + 1} stopService calls`);
      assert.equal(activeInstances, 0, "zero active service instances after stop");
      assert.equal(maxConcurrentInstances, 1, "cold return must stop prior instance before starting next");
      assert.equal(report.outputs.done_sink, `stall-round-${MAX_COLD + 1}`);
    });
  });

  it("2C · Multi-turn persistent WebApp for_each loop (3 turns × 18 iterations): resets FlowLoop state & returnCounts across turns", async () => {
    await withTempDir("calcite-s01-mtloop-", async (dir) => {
      const appDir = join(dir, "app");
      mkdirSync(appDir, { recursive: true });
      writeFileSync(join(appDir, "index.html"), "<!doctype html><html><body>LOOP_APP</body></html>", "utf8");

      const daemon = await createCalciteDaemon({
        workspaceDir: dir,
        agentDir: join(dir, "agent"),
        port: 0,
        modelService: null,
        governancePump: false,
        triggerAutoStart: false,
        startProxyGateway: false,
        warmUpCapabilities: false,
        testIsolated: true,
      });

      const rpc = async <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
        const res = await daemon.router.dispatch({ id: 1, method, params });
        if ("error" in res) throw new Error(`RPC ${method} failed: ${res.error.message}`);
        return res.result as T;
      };

      try {
        const graphId = "g-s01-multiturn-foreach";
        await rpc("workspace.create_graph", { graphId, name: "MultiTurn ForEach Stress" });
        await rpc("graph.apply", {
          graphId,
          baseVersion: 1,
          idempotencyKey: "mt-foreach-1",
          ops: [
            {
              op: "instantiate_prefab",
              uid: "ui_host",
              prefabId: "builtin:work-browser",
              overrides: {
                label: "Loop UI",
                workBrowser: {
                  displayMode: "dock_tab",
                  sourceMode: "file_bundle",
                  lifecycleMode: "live_host",
                  entryPath: "app/index.html",
                  enableAppBridge: true,
                },
              },
            },
            {
              op: "instantiate_prefab",
              uid: "ext_tag",
              prefabId: "builtin:source-text",
              overrides: {
                label: "Static Tag",
                source: { active: true, mode: "text", defaultContent: "T:" },
              },
            },
            {
              op: "instantiate_prefab",
              uid: "unpack_req",
              prefabId: "builtin:script-js",
              overrides: {
                label: "Unpack Request",
                script: {
                  runtime: "js",
                  command: "",
                  code: `
                    const p = JSON.parse(String(input || "{}"));
                    const arr = Array.isArray(p.data) ? p.data : Array.isArray(p) ? p : [];
                    return JSON.stringify(arr);
                  `,
                },
              },
            },
            {
              op: "instantiate_prefab",
              uid: "drv",
              prefabId: "builtin:loop-driver",
              overrides: {
                label: "ForEach Driver",
                flowLoop: { role: "driver", mode: "for_each", maxIterations: 20, collectMode: "array_json" },
              },
            },
            {
              op: "instantiate_prefab",
              uid: "body",
              prefabId: "builtin:script-js",
              overrides: {
                label: "Loop Body",
                joinPolicy: "AND",
                ports: {
                  inputs: [
                    { id: "item", label: "item", dataType: "text", role: "required" },
                    { id: "tag", label: "tag", dataType: "text", role: "required" },
                  ],
                  outputs: [{ id: "out", label: "out", dataType: "text", role: "normal" }],
                },
                script: {
                  runtime: "js",
                  command: "",
                  code: `return String(inputs.tag || "") + String(inputs.item || "").toUpperCase();`,
                },
              },
            },
            {
              op: "instantiate_prefab",
              uid: "back",
              prefabId: "builtin:loop-goback",
              overrides: {
                label: "GoBack",
                flowLoop: { role: "go_back", condition: { kind: "always" }, maxIterations: 20 },
              },
            },
            {
              op: "instantiate_prefab",
              uid: "reply",
              prefabId: "builtin:script-js",
              overrides: {
                label: "Reply",
                script: { runtime: "js", command: "", code: `return String(input || "");` },
              },
            },
            { op: "add_edge", edge: { id: "e_ui", from: "ui_host", fromPort: "events", to: "unpack_req", toPort: "in", kind: "required", enabled: true } },
            { op: "add_edge", edge: { id: "e_drv", from: "unpack_req", to: "drv", toPort: "in", kind: "required", enabled: true } },
            { op: "add_edge", edge: { id: "e_body", from: "drv", fromPort: "body", to: "body", toPort: "item", kind: "conditional", conditionRoute: "body", enabled: true } },
            { op: "add_edge", edge: { id: "e_ext", from: "ext_tag", to: "body", toPort: "tag", kind: "required", enabled: true } },
            { op: "add_edge", edge: { id: "e_b2g", from: "body", to: "back", kind: "required", enabled: true } },
            {
              op: "add_edge",
              edge: {
                id: "e_ret",
                from: "back",
                fromPort: "return",
                to: "drv",
                toPort: "loop_back",
                kind: "return",
                returnPolicy: { resetMode: "warm", maxIterations: 20 },
                enabled: true,
              },
            },
            { op: "add_edge", edge: { id: "e_done", from: "drv", fromPort: "done", to: "reply", kind: "conditional", conditionRoute: "done", enabled: true } },
          ],
        });

        const { runId } = await rpc<{ runId: string }>("run.start", {
          graphId,
          branchId: "main",
          target: { mode: "full" },
        });

        const wb = await waitForDaemonWorkBrowser(rpc, runId, "ui_host");

        for (let turn = 1; turn <= 3; turn += 1) {
          const batch = Array.from({ length: 18 }, (_, i) => `t${turn}_i${String(i).padStart(2, "0")}`);
          const tTurn0 = performance.now();
          const res = await fetch(`${wb.origin}/__calcite_bridge__/invoke`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Calcite-Bridge-Token": wb.token,
              Origin: wb.origin,
            },
            body: JSON.stringify({
              action: "run_batch",
              input: batch,
              mode: "sync",
              timeoutMs: 25_000,
              responseNodeUid: "reply",
            }),
          });
          const turnMs = performance.now() - tTurn0;
          assert.equal(res.status, 200, `turn ${turn} HTTP status=${res.status}`);
          const json = (await res.json()) as { ok: boolean; output?: string; error?: string };
          assert.equal(json.ok, true, `turn ${turn} failed: ${JSON.stringify(json)}`);
          const got = JSON.parse(json.output ?? "[]") as string[];
          const expected = batch.map((x) => `T:${x.toUpperCase()}`);
          console.log(`[S01.2C MT-LOOP] turn=${turn} items=${got.length} wall=${turnMs.toFixed(1)}ms`);
          assert.deepEqual(
            got,
            expected,
            `turn ${turn} must execute all 18 fresh items (no stale FlowLoop state / returnCounts leak)`,
          );
        }

        await rpc("run.stop", { runId });
        assert.equal(await isTcpPortListening(wb.port), false, "work-browser port must close on run.stop");
      } finally {
        await daemon.close("test_end");
      }
    });
  });

  it("2D · Multi-turn persistent ReAct loop (2 turns × 15 tool calls = 30 return iterations): returnCounts reset & zero dup user msgs", async () => {
    await withTempDir("calcite-s01-react30-", async (dir) => {
      const appDir = join(dir, "app");
      mkdirSync(appDir, { recursive: true });
      writeFileSync(join(appDir, "index.html"), "<!doctype html><html><body>REACT_30</body></html>", "utf8");

      const ITERS_PER_TURN = 15;
      let globalStep = 0;

      const daemon = await createCalciteDaemon({
        workspaceDir: dir,
        agentDir: join(dir, "agent"),
        port: 0,
        modelService: null,
        governancePump: false,
        triggerAutoStart: false,
        startProxyGateway: false,
        warmUpCapabilities: false,
        testIsolated: true,
        piSessionFactory: async (): Promise<PiSessionLike> => {
          let lastText = "";
          const stepFn = async (): Promise<void> => {
            globalStep += 1;
            const turnIdx = globalStep <= ITERS_PER_TURN + 1 ? 1 : 2;
            const stepInTurn = turnIdx === 1 ? globalStep : globalStep - (ITERS_PER_TURN + 1);
            if (stepInTurn <= ITERS_PER_TURN) {
              lastText = JSON.stringify({
                toolCalls: [
                  {
                    id: `t${turnIdx}-s${stepInTurn}`,
                    name: "write",
                    args: { path: `scratch/t${turnIdx}_${stepInTurn}.txt`, content: `OK_${turnIdx}_${stepInTurn}` },
                  },
                ],
              });
            } else {
              lastText = `TURN_${turnIdx}_DONE_15`;
            }
          };
          return {
            subscribe: () => () => undefined,
            prompt: stepFn,
            sendUserMessage: stepFn,
            getLastAssistantText: () => lastText,
            getSessionStats: () => ({ tokens: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 }, cost: 0 }),
            abort: async () => undefined,
            dispose: () => undefined,
          };
        },
      });

      const rpc = async <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
        const res = await daemon.router.dispatch({ id: 1, method, params });
        if ("error" in res) throw new Error(`RPC ${method} failed: ${res.error.message}`);
        return res.result as T;
      };

      try {
        const graphId = "g-s01-react30";
        await rpc("workspace.create_graph", { graphId, name: "ReAct 30-Iter Stress" });
        await rpc("graph.apply", {
          graphId,
          baseVersion: 1,
          idempotencyKey: "react30-1",
          ops: [
            {
              op: "upsert_blackboard_slot",
              slot: { key: "messages", title: "Messages", valueType: "messages", reducer: "append_by_id", initialValue: [] },
            },
            {
              op: "instantiate_prefab",
              uid: "ui_host",
              prefabId: "builtin:work-browser",
              overrides: {
                workBrowser: {
                  displayMode: "dock_tab",
                  sourceMode: "file_bundle",
                  lifecycleMode: "live_host",
                  entryPath: "app/index.html",
                  enableAppBridge: true,
                  bridgeBlackboardKeys: ["messages"],
                },
              },
            },
            { op: "instantiate_prefab", uid: "brain", prefabId: "builtin:agent-llm-step", overrides: { label: "Brain" } },
            {
              op: "instantiate_prefab",
              uid: "tools",
              prefabId: "builtin:tool-node",
              overrides: {
                toolNode: { enabled: true, tools: ["write", "read"], messagesKey: "messages", parallel: true, autoReturn: true },
              },
            },
            {
              op: "instantiate_prefab",
              uid: "reply",
              prefabId: "builtin:script-js",
              overrides: { script: { runtime: "js", command: "", code: `return String(input || "");` } },
            },
            { op: "add_edge", edge: { id: "e1", from: "ui_host", fromPort: "events", to: "brain", toPort: "in", kind: "required", enabled: true } },
            { op: "add_edge", edge: { id: "e2", from: "brain", fromPort: "tool_calls", to: "tools", toPort: "in", kind: "conditional", conditionRoute: "tool_calls", enabled: true } },
            {
              op: "add_edge",
              edge: {
                id: "e3",
                from: "tools",
                fromPort: "out",
                to: "brain",
                toPort: "in",
                kind: "return",
                returnPolicy: { resetMode: "warm", maxIterations: ITERS_PER_TURN },
                enabled: true,
              },
            },
            { op: "add_edge", edge: { id: "e4", from: "brain", fromPort: "final", to: "reply", toPort: "in", kind: "conditional", conditionRoute: "final", enabled: true } },
          ],
        });

        const { runId } = await rpc<{ runId: string }>("run.start", {
          graphId,
          branchId: "main",
          target: { mode: "full" },
        });
        const wb = await waitForDaemonWorkBrowser(rpc, runId, "ui_host");

        const turnDurations: number[] = [];
        for (let turn = 1; turn <= 2; turn += 1) {
          const t0 = performance.now();
          const res = await fetch(`${wb.origin}/__calcite_bridge__/invoke`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Calcite-Bridge-Token": wb.token, Origin: wb.origin },
            body: JSON.stringify({
              action: "chat",
              input: `execute turn ${turn}`,
              mode: "sync",
              timeoutMs: 25_000,
              responseNodeUid: "reply",
            }),
          });
          turnDurations.push(performance.now() - t0);
          assert.equal(res.status, 200);
          const json = (await res.json()) as { ok: boolean; output?: string };
          assert.equal(json.ok, true);
          assert.equal(json.output, `TURN_${turn}_DONE_15`);
        }

        const bbRes = await fetch(`${wb.origin}/__calcite_bridge__/blackboard/messages`, {
          headers: { "X-Calcite-Bridge-Token": wb.token },
        });
        const msgs = ((await bbRes.json()) as { value: GraphMessageRecord[] }).value;
        const userMsgs = msgs.filter((m) => m.role === "user");
        const toolMsgs = msgs.filter((m) => m.role === "tool");

        console.log(
          `[S01.2D REACT30] turn1=${turnDurations[0]!.toFixed(1)}ms turn2=${turnDurations[1]!.toFixed(1)}ms ` +
            `totalSteps=${globalStep} userMsgs=${userMsgs.length} toolMsgs=${toolMsgs.length}`,
        );
        assert.equal(userMsgs.length, 2, "must record exactly 2 user messages across 2 turns");
        assert.equal(toolMsgs.length, ITERS_PER_TURN * 2, `must record exactly ${ITERS_PER_TURN * 2} tool messages`);
        assert.equal(readFileSync(join(dir, "scratch", "t2_15.txt"), "utf8"), "OK_2_15");

        await rpc("run.stop", { runId });
      } finally {
        await daemon.close("test_end");
      }
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// SUITE 3 · File-Backed Polyglot Code Nodes (TS/ESM + Python) Load & Hot-Edit
// ─────────────────────────────────────────────────────────────────────────────

describe("S01.3 · File-Backed Polyglot Code Nodes (script-js TS/ESM + script-py) Under Load & Hot-Edit", () => {
  it("3A · 20 concurrent polyglot file-backed modules (12 TS + 8 Python) with sibling imports, node_modules, statePatch & zero leaks", async () => {
    await withTempDir("calcite-s01-poly20-", async (ws) => {
      writeFileSync(join(ws, "package.json"), JSON.stringify({ name: "poly-stress", type: "module" }), "utf8");
      const pkgDir = join(ws, "node_modules", "stress-math-lib");
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(
        join(pkgDir, "package.json"),
        JSON.stringify({ name: "stress-math-lib", version: "1.0.0", type: "module", exports: "./index.js" }),
        "utf8",
      );
      writeFileSync(join(pkgDir, "index.js"), `export function mulAdd(x, y, z) { return x * y + z; }\n`, "utf8");

      const nodesDir = join(ws, "nodes");
      mkdirSync(nodesDir, { recursive: true });
      writeFileSync(
        join(nodesDir, "ts_helper.ts"),
        `export function formatTag(id: number, val: number): string { return \`TS[\${id}]=\${val}\`; }\n`,
        "utf8",
      );
      writeFileSync(
        join(nodesDir, "ts_worker.ts"),
        [
          `import { mulAdd } from "stress-math-lib";`,
          `import { formatTag } from "./ts_helper.ts";`,
          `export async function compute(ctx: { input: unknown; nodeUid: string }) {`,
          `  const idx = Number(String(ctx.nodeUid).split("_").pop() || "0");`,
          `  const base = Number(String(ctx.input || "0").trim()) || 0;`,
          `  const val = mulAdd(base, idx + 1, 7);`,
          `  const tag = formatTag(idx, val);`,
          `  return { content: tag, statePatch: { poly_items: [{ id: ctx.nodeUid, lang: "ts", val }] } };`,
          `}`,
        ].join("\n"),
        "utf8",
      );

      writeFileSync(
        join(nodesDir, "py_helper.py"),
        "def py_scale(base: int, idx: int) -> int:\n    return base * (idx + 2) + 3\n",
        "utf8",
      );
      writeFileSync(
        join(nodesDir, "py_worker.py"),
        [
          "from py_helper import py_scale",
          "def run_py(inputs):",
          "    raw = str(inputs.get('in', inputs.get('text', '0'))).strip() or '0'",
          "    idx_str = str(inputs.get('idx', '0')).strip() or '0'",
          "    base = int(raw)",
          "    idx = int(idx_str)",
          "    val = py_scale(base, idx)",
          "    return {'content': f'PY[{idx}]={val}', 'statePatch': {'poly_items': [{'id': f'py_{idx}', 'lang': 'py', 'val': val}]}}",
        ].join("\n"),
        "utf8",
      );

      const prefabs = new PrefabRegistry({ workspaceDir: ws });
      prefabs.loadAll();
      const archive = new SlotArchiveStore({ workspaceDir: ws });
      const factory = new DefaultExecutorFactoryV2({ agentDir: join(ws, "agent") });

      const nodes: Record<string, NodeInstanceDef> = {
        src: makeNode(prefabs, "src", "builtin:source-text", {
          source: { active: true, mode: "text", defaultContent: "10" },
        }),
        sink: makeNode(prefabs, "sink", "builtin:sink-preview", {
          joinPolicy: "AND",
          sink: { writeFile: false },
        }),
      };
      const edges: Record<string, EdgeDefV2> = {};

      for (let i = 0; i < 12; i += 1) {
        const uid = `ts_${i}`;
        nodes[uid] = makeNode(prefabs, uid, "builtin:script-js", {
          blackboardWrites: ["poly_items"],
          script: { runtime: "js", command: "", entryFile: "nodes/ts_worker.ts", exportName: "compute", timeoutMs: 25_000 },
        });
        edges[`e_s_${uid}`] = { id: `e_s_${uid}`, from: "src", to: uid, kind: "required", enabled: true };
        edges[`e_o_${uid}`] = { id: `e_o_${uid}`, from: uid, to: "sink", kind: "required", enabled: true };
      }
      for (let i = 0; i < 8; i += 1) {
        const uid = `py_${i}`;
        const idxSrc = `py_idx_${i}`;
        nodes[idxSrc] = makeNode(prefabs, idxSrc, "builtin:source-text", {
          source: { active: true, mode: "text", defaultContent: String(i) },
        });
        nodes[uid] = makeNode(prefabs, uid, "builtin:script-py", {
          blackboardWrites: ["poly_items"],
          script: { runtime: "python", command: "", entryFile: "nodes/py_worker.py", exportName: "run_py", timeoutMs: 25_000 },
        });
        edges[`e_s_${uid}`] = { id: `e_s_${uid}`, from: "src", to: uid, toPort: "in", kind: "required", enabled: true };
        edges[`e_i_${uid}`] = { id: `e_i_${uid}`, from: idxSrc, to: uid, toPort: "idx", kind: "required", enabled: true };
        edges[`e_o_${uid}`] = { id: `e_o_${uid}`, from: uid, to: "sink", kind: "required", enabled: true };
      }

      const topo: GraphTopologyDef = {
        schemaVersion: 2,
        id: "stress-poly-20",
        name: "20 Concurrent Polyglot Modules",
        profileTags: [],
        version: 1,
        maxLoopCount: 3,
        blackboard: {
          poly_items: { key: "poly_items", title: "Polyglot Results", valueType: "json", reducer: "append_by_id", initialValue: [] },
        },
        nodes,
        edges,
      };

      const t0 = performance.now();
      const report = await new MessageFlowRuntimeV2({
        topology: topo,
        prefabs,
        archive,
        executors: factory,
        maxConcurrent: 0,
      }).run({ graphId: topo.id, branchId: "main", target: { mode: "full" } });
      const wallMs = performance.now() - t0;

      const bb = archive.readBlackboard(topo.id, "main");
      const items = (bb.poly_items?.value ?? []) as Array<{ id: string; lang: string; val: number }>;
      const leakedTmpDirs = findLeakedRunnerTempDirs(ws);
      const activeProcs = getProcessSupervisor().listActive();

      console.log(
        `[S01.3A POLY20] wall=${wallMs.toFixed(1)}ms bbItems=${items.length}/20 ` +
          `leakedTmpDirs=${leakedTmpDirs.length} activeProcs=${activeProcs.length}`,
      );

      assert.equal(report.status, "completed", `POLY20 failed: ${report.finalReason}`);
      assert.equal(items.length, 20, `expected 20 merged statePatch entries, got ${items.length}`);
      for (let i = 0; i < 12; i += 1) {
        const hit = items.find((x) => x.id === `ts_${i}`);
        assert.deepEqual(hit, { id: `ts_${i}`, lang: "ts", val: 10 * (i + 1) + 7 });
      }
      for (let i = 0; i < 8; i += 1) {
        const hit = items.find((x) => x.id === `py_${i}`);
        assert.deepEqual(hit, { id: `py_${i}`, lang: "py", val: 10 * (i + 2) + 3 });
      }
      assert.deepEqual(leakedTmpDirs, [], `must not leak calcite-jsmod/py temp dirs: ${JSON.stringify(leakedTmpDirs)}`);
      assert.equal(activeProcs.length, 0, `leaked child processes: ${JSON.stringify(activeProcs)}`);
    });
  });

  it("3B · Mid-run hot-edit immediate reload (same-second, same-byte-length edits to TS & Python sibling modules)", async () => {
    await withTempDir("calcite-s01-hotedit-", async (ws) => {
      writeFileSync(join(ws, "package.json"), JSON.stringify({ name: "hotedit", type: "module" }), "utf8");
      const nodesDir = join(ws, "nodes");
      mkdirSync(nodesDir, { recursive: true });

      const tsSibling = join(nodesDir, "ts_ver.ts");
      const tsEntry = join(nodesDir, "ts_entry.ts");
      writeFileSync(tsSibling, `export const TAG = "TS_V1";\n`, "utf8");
      writeFileSync(
        tsEntry,
        `import { TAG } from "./ts_ver.ts";\nexport default function run() { return { content: TAG }; }\n`,
        "utf8",
      );

      const pySibling = join(nodesDir, "py_ver.py");
      const pyEntry = join(nodesDir, "py_entry.py");
      writeFileSync(pySibling, `TAG = "PY_V1"\n`, "utf8");
      writeFileSync(
        pyEntry,
        `from py_ver import TAG\ndef run_entry(_inputs):\n    return {"content": TAG}\n`,
        "utf8",
      );

      const prefabs = new PrefabRegistry({ workspaceDir: ws });
      prefabs.loadAll();
      const planTs = compileGraphV2(
        {
          schemaVersion: 2,
          id: "g-hot-ts",
          name: "hot-ts",
          profileTags: [],
          version: 1,
          maxLoopCount: 1,
          blackboard: {},
          nodes: {
            n: makeNode(prefabs, "n", "builtin:script-js", {
              script: { runtime: "js", command: "", entryFile: "nodes/ts_entry.ts", timeoutMs: 15_000 },
            }),
          },
          edges: {},
        },
        prefabs,
      ).nodes.n!;
      const planPy = compileGraphV2(
        {
          schemaVersion: 2,
          id: "g-hot-py",
          name: "hot-py",
          profileTags: [],
          version: 1,
          maxLoopCount: 1,
          blackboard: {},
          nodes: {
            n: makeNode(prefabs, "n", "builtin:script-py", {
              script: { runtime: "python", command: "", entryFile: "nodes/py_entry.py", exportName: "run_entry", timeoutMs: 15_000 },
            }),
          },
          edges: {},
        },
        prefabs,
      ).nodes.n!;

      const execTs = new ScriptNodeExecutor(planTs, { runId: "hot-ts" });
      const execPy = new ScriptNodeExecutor(planPy, { runId: "hot-py" });

      // Rapid 4-round hot-edit with EXACT SAME byte length within sub-second intervals!
      for (let round = 1; round <= 4; round += 1) {
        const tsTag = `TS_V${round}`;
        const pyTag = `PY_V${round}`;
        writeFileSync(tsSibling, `export const TAG = "${tsTag}";\n`, "utf8");
        writeFileSync(pySibling, `TAG = "${pyTag}"\n`, "utf8");

        const [rTs, rPy] = await Promise.all([
          execTs.execute({ node: planTs, input: "", entry: round, blackboardSlice: {}, cwd: ws }),
          execPy.execute({ node: planPy, input: "", entry: round, blackboardSlice: {}, cwd: ws }),
        ]);
        assert.equal(rTs.error, undefined, `TS round ${round} error: ${rTs.error}`);
        assert.equal(rPy.error, undefined, `PY round ${round} error: ${rPy.error}`);
        assert.equal(rTs.content, tsTag, `TS hot-edit stale cache at round ${round}: expected ${tsTag}, got ${rTs.content}`);
        assert.equal(rPy.content, pyTag, `Python hot-edit stale .pyc cache at round ${round}: expected ${pyTag}, got ${rPy.content}`);
      }

      console.log(`[S01.3B HOT-EDIT] 4 rapid same-length hot-edit rounds passed for both TS and Python (activeProcs=${getProcessSupervisor().listActive().length})`);
      assert.equal(getProcessSupervisor().listActive().length, 0);
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// SUITE 4 · Graph-App (work-browser + LocalAppHostService + App Bridge v2) Stress
// ─────────────────────────────────────────────────────────────────────────────

describe("S01.4 · Graph-App (work-browser + LocalAppHostService + App Bridge v2) High-Concurrency Stress", () => {
  it("4A · 20 sequential + 20 concurrent invoke(sync) requests: zero dropped, zero cross-contamination, zero stuck promises", async () => {
    await withTempDir("calcite-s01-bridge-conc-", async (dir) => {
      const appDir = join(dir, "app");
      mkdirSync(appDir, { recursive: true });
      writeFileSync(join(appDir, "index.html"), "<!doctype html><html><body>CONC_APP</body></html>", "utf8");

      const daemon = await createCalciteDaemon({
        workspaceDir: dir,
        agentDir: join(dir, "agent"),
        port: 0,
        modelService: null,
        governancePump: false,
        triggerAutoStart: false,
        startProxyGateway: false,
        warmUpCapabilities: false,
        testIsolated: true,
      });

      const rpc = async <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
        const res = await daemon.router.dispatch({ id: 1, method, params });
        if ("error" in res) throw new Error(`RPC ${method} failed: ${res.error.message}`);
        return res.result as T;
      };

      try {
        const graphId = "g-s01-bridge-conc";
        await rpc("workspace.create_graph", { graphId, name: "Bridge Concurrency Stress" });
        await rpc("graph.apply", {
          graphId,
          baseVersion: 1,
          idempotencyKey: "bridge-conc-1",
          ops: [
            {
              op: "upsert_blackboard_slot",
              slot: { key: "handled_ids", title: "Handled", valueType: "json", reducer: "append_by_id", initialValue: [] },
            },
            {
              op: "instantiate_prefab",
              uid: "ui_host",
              prefabId: "builtin:work-browser",
              overrides: {
                workBrowser: {
                  displayMode: "dock_tab",
                  sourceMode: "file_bundle",
                  lifecycleMode: "live_host",
                  entryPath: "app/index.html",
                  enableAppBridge: true,
                  bridgeBlackboardKeys: ["handled_ids"],
                },
              },
            },
            {
              op: "instantiate_prefab",
              uid: "worker",
              prefabId: "builtin:script-js",
              overrides: {
                blackboardWrites: ["handled_ids"],
                script: {
                  runtime: "js",
                  command: "",
                  code: `
                    const parsed = JSON.parse(String(input || "{}"));
                    const req = parsed && typeof parsed === "object" && "data" in parsed ? parsed.data : parsed;
                    const id = String(req?.id ?? "unknown");
                    const delay = Number(req?.delayMs ?? 0);
                    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
                    return {
                      content: "ECHO:" + id,
                      statePatch: { handled_ids: [{ id, ok: true }] },
                    };
                  `,
                },
              },
            },
            { op: "add_edge", edge: { id: "e1", from: "ui_host", fromPort: "events", to: "worker", toPort: "in", kind: "required", enabled: true } },
          ],
        });

        const { runId } = await rpc<{ runId: string }>("run.start", {
          graphId,
          branchId: "main",
          target: { mode: "full" },
        });
        const wb = await waitForDaemonWorkBrowser(rpc, runId, "ui_host");

        // 1) 20 sequential invoke(sync)
        const seqLatencies: number[] = [];
        for (let i = 0; i < 20; i += 1) {
          const reqId = `seq-${String(i).padStart(2, "0")}`;
          const t0 = performance.now();
          const res = await fetch(`${wb.origin}/__calcite_bridge__/invoke`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Calcite-Bridge-Token": wb.token, Origin: wb.origin },
            body: JSON.stringify({
              action: "echo",
              input: { id: reqId },
              mode: "sync",
              timeoutMs: 15_000,
              responseNodeUid: "worker",
            }),
          });
          seqLatencies.push(performance.now() - t0);
          assert.equal(res.status, 200);
          const json = (await res.json()) as { ok: boolean; output?: string };
          assert.equal(json.ok, true);
          assert.equal(json.output, `ECHO:${reqId}`, `sequential mismatch for ${reqId}: got ${json.output}`);
        }
        const seqStats = summarizeLatencies(seqLatencies);

        // 2) 20 CONCURRENT invoke(sync) simultaneously!
        const tConc0 = performance.now();
        const concResults = await Promise.all(
          Array.from({ length: 20 }, async (_, i) => {
            const reqId = `conc-${String(i).padStart(2, "0")}`;
            const tReq = performance.now();
            const res = await fetch(`${wb.origin}/__calcite_bridge__/invoke`, {
              method: "POST",
              headers: { "Content-Type": "application/json", "X-Calcite-Bridge-Token": wb.token, Origin: wb.origin },
              body: JSON.stringify({
                action: "echo",
                input: { id: reqId, delayMs: (i % 3) * 10 },
                mode: "sync",
                timeoutMs: 20_000,
                responseNodeUid: "worker",
              }),
            });
            const ms = performance.now() - tReq;
            const json = (await res.json()) as { ok: boolean; output?: string; error?: string };
            return { reqId, status: res.status, ms, json };
          }),
        );
        const concWallMs = performance.now() - tConc0;
        const concStats = summarizeLatencies(concResults.map((r) => r.ms));

        const bbRes = await fetch(`${wb.origin}/__calcite_bridge__/blackboard/handled_ids`, {
          headers: { "X-Calcite-Bridge-Token": wb.token },
        });
        const handled = ((await bbRes.json()) as { value: Array<{ id: string }> }).value ?? [];
        const mismatched = concResults.filter((r) => r.status !== 200 || !r.json.ok || r.json.output !== `ECHO:${r.reqId}`);

        console.log(
          `[S01.4A BRIDGE-20x2] seq(p50=${seqStats.p50Ms.toFixed(1)}ms p95=${seqStats.p95Ms.toFixed(1)}ms) ` +
            `conc20(wall=${concWallMs.toFixed(1)}ms p50=${concStats.p50Ms.toFixed(1)}ms p95=${concStats.p95Ms.toFixed(1)}ms) ` +
            `mismatched=${mismatched.length}/20 handledBB=${handled.length}/40`,
        );

        assert.equal(
          mismatched.length,
          0,
          `concurrent invoke(sync) cross-contamination or drops (${mismatched.length}/20): ${JSON.stringify(mismatched.slice(0, 5))}`,
        );
        assert.equal(handled.length, 40, `expected all 40 requests processed (20 seq + 20 conc), got ${handled.length}`);

        await rpc("run.stop", { runId });
        assert.equal(await isTcpPortListening(wb.port), false, "port leaked after run.stop");
        assert.equal(daemon.eventHub.runSubscriptionCount(), 0, "zombie subscriptions after run.stop");
      } finally {
        await daemon.close("test_end");
      }
    });
  });

  it("4B · 10 simultaneous SSE streams + abrupt disconnects + mid-invoke raw socket destroy: zero zombie SSE/subs", async () => {
    await withTempDir("calcite-s01-sse-disc-", async (dir) => {
      const appDir = join(dir, "app");
      mkdirSync(appDir, { recursive: true });
      writeFileSync(join(appDir, "index.html"), "<!doctype html><html><body>SSE_APP</body></html>", "utf8");

      const daemon = await createCalciteDaemon({
        workspaceDir: dir,
        agentDir: join(dir, "agent"),
        port: 0,
        modelService: null,
        governancePump: false,
        triggerAutoStart: false,
        startProxyGateway: false,
        warmUpCapabilities: false,
        testIsolated: true,
      });

      const rpc = async <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
        const res = await daemon.router.dispatch({ id: 1, method, params });
        if ("error" in res) throw new Error(`RPC ${method} failed: ${res.error.message}`);
        return res.result as T;
      };

      try {
        const graphId = "g-s01-sse-stress";
        await rpc("workspace.create_graph", { graphId, name: "SSE Disconnect Stress" });
        await rpc("graph.apply", {
          graphId,
          baseVersion: 1,
          idempotencyKey: "sse-stress-1",
          ops: [
            {
              op: "instantiate_prefab",
              uid: "ui_host",
              prefabId: "builtin:work-browser",
              overrides: {
                workBrowser: {
                  displayMode: "dock_tab",
                  sourceMode: "file_bundle",
                  lifecycleMode: "live_host",
                  entryPath: "app/index.html",
                  enableAppBridge: true,
                },
              },
            },
            {
              op: "instantiate_prefab",
              uid: "worker",
              prefabId: "builtin:script-js",
              overrides: {
                script: {
                  runtime: "js",
                  command: "",
                  code: `
                    const p = JSON.parse(String(input || "{}"));
                    const d = p?.data ?? p;
                    if (d?.delayMs) await new Promise((r) => setTimeout(r, Number(d.delayMs)));
                    return "SSE_OK:" + String(d?.tag ?? "x");
                  `,
                },
              },
            },
            { op: "add_edge", edge: { id: "e1", from: "ui_host", fromPort: "events", to: "worker", toPort: "in", kind: "required", enabled: true } },
          ],
        });

        const { runId } = await rpc<{ runId: string }>("run.start", {
          graphId,
          branchId: "main",
          target: { mode: "full" },
        });
        const wb = await waitForDaemonWorkBrowser(rpc, runId, "ui_host");

        // Open 8 fetch SSE streams + 2 raw HTTP SSE streams = 10 simultaneous SSE clients
        interface FetchSseClient {
          abort: AbortController;
          reader: ReadableStreamDefaultReader<Uint8Array>;
          log: string;
          pump: Promise<void>;
        }
        const fetchClients: FetchSseClient[] = [];
        for (let i = 0; i < 8; i += 1) {
          const ac = new AbortController();
          const res = await fetch(`${wb.origin}/__calcite_bridge__/stream?token=${encodeURIComponent(wb.token)}`, {
            signal: ac.signal,
          });
          assert.equal(res.status, 200);
          const reader = res.body!.getReader();
          const dec = new TextDecoder();
          const client: FetchSseClient = { abort: ac, reader, log: "", pump: Promise.resolve() };
          client.pump = (async () => {
            try {
              while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                client.log += dec.decode(value, { stream: true });
              }
            } catch {
              /* aborted */
            }
          })();
          fetchClients.push(client);
        }

        // 2 raw socket SSE clients that we will abruptly TCP-destroy!
        const rawReqs = await Promise.all(
          [0, 1].map(
            () =>
              new Promise<ReturnType<typeof httpRequest>>((resolve, reject) => {
                const req = httpRequest(
                  {
                    host: "127.0.0.1",
                    port: wb.port,
                    path: `/__calcite_bridge__/stream?token=${encodeURIComponent(wb.token)}`,
                    method: "GET",
                  },
                  (resp) => {
                    resp.once("data", () => resolve(req));
                  },
                );
                req.once("error", reject);
                req.end();
              }),
          ),
        );

        const allReady = await waitUntil(
          () => fetchClients.every((c) => c.log.includes("event: ready")),
          4_000,
        );
        assert.equal(allReady, true, "all 8 fetch SSE streams must receive ready");
        const subsWith10 = daemon.eventHub.runSubscriptionCount();
        assert.equal(subsWith10, 10, `expected 10 active SSE subscriptions, got ${subsWith10}`);

        // Abruptly disconnect 5 clients (3 fetch abort + 2 raw socket destroy)
        for (let i = 0; i < 3; i += 1) {
          fetchClients[i]!.abort.abort();
          await fetchClients[i]!.reader.cancel().catch(() => {});
          await fetchClients[i]!.pump;
        }
        for (const req of rawReqs) {
          req.socket?.destroy();
          req.destroy();
        }

        const droppedTo5 = await waitUntil(() => daemon.eventHub.runSubscriptionCount() === 5, 3_000);
        assert.equal(
          droppedTo5,
          true,
          `expected subs to drop from 10 to 5 after abrupt disconnect, actual=${daemon.eventHub.runSubscriptionCount()}`,
        );

        // Push 3 live invokes -> remaining 5 SSE streams must all receive node_completed
        for (let k = 0; k < 3; k += 1) {
          const r = await fetch(`${wb.origin}/__calcite_bridge__/invoke`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Calcite-Bridge-Token": wb.token, Origin: wb.origin },
            body: JSON.stringify({ action: "ping", input: { tag: `live_${k}` }, mode: "sync", timeoutMs: 10_000, responseNodeUid: "worker" }),
          });
          assert.equal(r.status, 200);
        }
        const survivors = fetchClients.slice(3);
        const allSawCompleted = await waitUntil(
          () => survivors.every((c) => (c.log.match(/event: node_completed/g)?.length ?? 0) >= 3),
          4_000,
        );
        assert.equal(allSawCompleted, true, "all 5 surviving SSE streams must receive all 3 node_completed events");

        // Close remaining 5 SSE streams -> subscriptions must reach 0
        for (const c of survivors) {
          c.abort.abort();
          await c.reader.cancel().catch(() => {});
          await c.pump;
        }
        const zeroAfterSse = await waitUntil(() => daemon.eventHub.runSubscriptionCount() === 0, 3_000);
        assert.equal(zeroAfterSse, true, `zombie SSE subs remained: ${daemon.eventHub.runSubscriptionCount()}`);

        // Abruptly destroy 3 raw TCP sockets mid-sync-invoke (slow 400ms worker) -> verify zero dangling invoke subscriptions!
        for (let k = 0; k < 3; k += 1) {
          const payload = JSON.stringify({
            action: "slow_abort",
            input: { tag: `abort_${k}`, delayMs: 400 },
            mode: "sync",
            timeoutMs: 15_000,
            responseNodeUid: "worker",
          });
          await new Promise<void>((resolve) => {
            const req = httpRequest({
              host: "127.0.0.1",
              port: wb.port,
              path: "/__calcite_bridge__/invoke",
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload),
                "X-Calcite-Bridge-Token": wb.token,
                Origin: wb.origin,
              },
            });
            req.on("error", () => {});
            req.write(payload);
            req.end();
            setTimeout(() => {
              req.socket?.destroy();
              req.destroy();
              resolve();
            }, 35);
          });
        }
        // After worker completes or disconnects clean up, zero subscriptions should remain!
        const zeroAfterAbruptInvoke = await waitUntil(() => daemon.eventHub.runSubscriptionCount() === 0, 4_000);
        console.log(
          `[S01.4B SSE+DISC] peakSubs=${subsWith10} postDisconnect=5 postCloseSubs=${daemon.eventHub.runSubscriptionCount()}`,
        );
        assert.equal(
          zeroAfterAbruptInvoke,
          true,
          `zombie invoke subscriptions leaked after abrupt client socket destroy: ${daemon.eventHub.runSubscriptionCount()}`,
        );

        await rpc("run.stop", { runId });
        assert.equal(await isTcpPortListening(wb.port), false, "port leaked after run.stop");
      } finally {
        await daemon.close("test_end");
      }
    });
  });

  it("4C · Blackboard concurrent reducer contention (128 simultaneous writes across replace, append, append_by_id, merge_shallow)", async () => {
    await withTempDir("calcite-s01-bb-stress-", async (ws) => {
      const archive = new SlotArchiveStore({ workspaceDir: ws });
      const graphId = "g-bb-contention";
      const branchId = "main";

      const perWriteMs: number[] = [];
      const timedWrite = async (
        key: string,
        val: unknown,
        who: string,
        reducer: "replace" | "append" | "append_by_id" | "merge_shallow",
      ): Promise<void> => {
        const t0 = performance.now();
        await archive.writeBlackboard(graphId, branchId, key, val, who, { reducer });
        perWriteMs.push(performance.now() - t0);
      };

      const tAll0 = performance.now();
      const tasks: Promise<void>[] = [];
      // 32 replace writes
      for (let i = 0; i < 32; i += 1) {
        tasks.push(timedWrite("k_replace", `val-${i}`, `w_rep_${i}`, "replace"));
      }
      // 32 append writes
      for (let i = 0; i < 32; i += 1) {
        tasks.push(timedWrite("k_append", [`a-${i}`], `w_app_${i}`, "append"));
      }
      // 32 append_by_id writes (20 unique IDs + 12 deterministic upserts of id-00..id-11)
      for (let i = 0; i < 20; i += 1) {
        tasks.push(
          timedWrite("k_by_id", [{ id: `id-${String(i).padStart(2, "0")}`, rev: 1 }], `w_ins_${i}`, "append_by_id"),
        );
      }
      for (let i = 0; i < 12; i += 1) {
        tasks.push(
          timedWrite("k_by_id", [{ id: `id-${String(i).padStart(2, "0")}`, rev: 2, updated: true }], `w_upd_${i}`, "append_by_id"),
        );
      }
      // 32 merge_shallow writes
      for (let i = 0; i < 32; i += 1) {
        tasks.push(timedWrite("k_merge", { [`field_${i}`]: i }, `w_mrg_${i}`, "merge_shallow"));
      }

      await Promise.all(tasks);
      const totalMs = performance.now() - tAll0;
      const stats = summarizeLatencies(perWriteMs);
      const bb = archive.readBlackboard(graphId, branchId);

      const appArr = (bb.k_append?.value ?? []) as string[];
      const byIdArr = (bb.k_by_id?.value ?? []) as Array<{ id: string; rev: number }>;
      const mergeObj = (bb.k_merge?.value ?? {}) as Record<string, number>;

      console.log(
        `[S01.4C BB-128] total=${totalMs.toFixed(1)}ms perWrite(p50=${stats.p50Ms.toFixed(1)}ms p95=${stats.p95Ms.toFixed(1)}ms max=${stats.maxMs.toFixed(1)}ms) ` +
          `append=${appArr.length}/32 byId=${byIdArr.length}/20 mergeKeys=${Object.keys(mergeObj).length}/32 repVer=${bb.k_replace?.version}`,
      );

      assert.equal(appArr.length, 32, "append reducer must not drop any of 32 concurrent writes");
      assert.equal(new Set(appArr).size, 32);
      assert.equal(byIdArr.length, 20, "append_by_id must keep exact 20 unique IDs");
      assert.equal(new Set(byIdArr.map((x) => x.id)).size, 20);
      assert.equal(Object.keys(mergeObj).length, 32, "merge_shallow must preserve all 32 distinct keys");
      assert.equal(bb.k_replace?.version, 32, "replace version must increment monotonically for 32 distinct values");
    });
  });

  it("4D · Fast failure & recovery on downstream node_failed + rapid run.stop with active SSE & in-flight sync invoke (zero leaks)", async () => {
    await withTempDir("calcite-s01-fail-stop-", async (dir) => {
      const appDir = join(dir, "app");
      mkdirSync(appDir, { recursive: true });
      writeFileSync(join(appDir, "index.html"), "<!doctype html><html><body>STOP_APP</body></html>", "utf8");

      const daemon = await createCalciteDaemon({
        workspaceDir: dir,
        agentDir: join(dir, "agent"),
        port: 0,
        modelService: null,
        governancePump: false,
        triggerAutoStart: false,
        startProxyGateway: false,
        warmUpCapabilities: false,
        testIsolated: true,
      });

      const rpc = async <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
        const res = await daemon.router.dispatch({ id: 1, method, params });
        if ("error" in res) throw new Error(`RPC ${method} failed: ${res.error.message}`);
        return res.result as T;
      };

      try {
        const graphId = "g-s01-fail-stop";
        await rpc("workspace.create_graph", { graphId, name: "Fail & Rapid Stop Stress" });
        await rpc("graph.apply", {
          graphId,
          baseVersion: 1,
          idempotencyKey: "fail-stop-1",
          ops: [
            {
              op: "instantiate_prefab",
              uid: "ui_host",
              prefabId: "builtin:work-browser",
              overrides: {
                workBrowser: {
                  displayMode: "dock_tab",
                  sourceMode: "file_bundle",
                  lifecycleMode: "live_host",
                  entryPath: "app/index.html",
                  enableAppBridge: true,
                },
              },
            },
            {
              op: "instantiate_prefab",
              uid: "worker",
              prefabId: "builtin:script-js",
              overrides: {
                script: {
                  runtime: "js",
                  command: "",
                  code: `
                    const p = JSON.parse(String(input || "{}"));
                    const d = p?.data ?? p;
                    if (d === "trigger_boom") throw new Error("downstream_boom_stress");
                    if (d && typeof d === "object" && d.sleepMs) {
                      await new Promise((r) => setTimeout(r, Number(d.sleepMs)));
                    }
                    return "RECOVERED:" + JSON.stringify(d);
                  `,
                },
              },
            },
            { op: "add_edge", edge: { id: "e1", from: "ui_host", fromPort: "events", to: "worker", toPort: "in", kind: "required", enabled: true } },
          ],
        });

        const { runId } = await rpc<{ runId: string }>("run.start", {
          graphId,
          branchId: "main",
          target: { mode: "full" },
        });
        const wb = await waitForDaemonWorkBrowser(rpc, runId, "ui_host");

        // 1) Fast fail on node_failed (must fail << 15s timeout)
        const tFail0 = performance.now();
        const failRes = await fetch(`${wb.origin}/__calcite_bridge__/invoke`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Calcite-Bridge-Token": wb.token, Origin: wb.origin },
          body: JSON.stringify({
            action: "run",
            input: "trigger_boom",
            mode: "sync",
            timeoutMs: 15_000,
            responseNodeUid: "worker",
          }),
        });
        const failMs = performance.now() - tFail0;
        assert.equal(failRes.status, 500);
        const failJson = (await failRes.json()) as { ok: boolean; status?: string; error?: string };
        assert.equal(failJson.ok, false);
        assert.equal(failJson.status, "failed");
        assert.ok(failMs < 2_500, `node_failed took ${failMs.toFixed(1)}ms, must fail fast`);

        // 2) Immediate recovery on next request
        const tRec0 = performance.now();
        const recRes = await fetch(`${wb.origin}/__calcite_bridge__/invoke`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Calcite-Bridge-Token": wb.token, Origin: wb.origin },
          body: JSON.stringify({
            action: "run",
            input: "healthy_now",
            mode: "sync",
            timeoutMs: 15_000,
            responseNodeUid: "worker",
          }),
        });
        const recMs = performance.now() - tRec0;
        assert.equal(recRes.status, 200);
        const recJson = (await recRes.json()) as { ok: boolean; output?: string };
        assert.equal(recJson.ok, true);
        assert.equal(recJson.output, 'RECOVERED:"healthy_now"');

        // 3) Open 4 live SSE streams + fire 2 slow in-flight invokes, then rapid run.stop!
        const sseClients = await Promise.all(
          Array.from({ length: 4 }, async () => {
            const ac = new AbortController();
            const res = await fetch(`${wb.origin}/__calcite_bridge__/stream?token=${encodeURIComponent(wb.token)}`, {
              signal: ac.signal,
            });
            const reader = res.body!.getReader();
            const pump = (async () => {
              try {
                while (true) {
                  const { done } = await reader.read();
                  if (done) break;
                }
              } catch {
                /* closed by server or abort */
              }
            })();
            return { ac, reader, pump };
          }),
        );

        const inflightInvokes = [0, 1].map((idx) =>
          fetch(`${wb.origin}/__calcite_bridge__/invoke`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Calcite-Bridge-Token": wb.token, Origin: wb.origin },
            body: JSON.stringify({
              action: "slow",
              input: { sleepMs: 8_000, idx },
              mode: "sync",
              timeoutMs: 15_000,
              responseNodeUid: "worker",
            }),
          })
            .then(async (r) => ({ settled: true, status: r.status, body: await r.text().catch(() => "") }))
            .catch((err) => ({ settled: true, error: (err as Error).message })),
        );

        await sleep(80);
        const tStop0 = performance.now();
        await rpc("run.stop", { runId });

        // Both in-flight invokes and all SSE pumps MUST settle promptly (well below 15s timeout!)
        const settledInflight = await Promise.race([
          Promise.all(inflightInvokes),
          sleep(4_000).then(() => null),
        ]);
        const stopTotalMs = performance.now() - tStop0;
        assert.ok(settledInflight !== null, "in-flight sync invokes hung after rapid run.stop!");

        const sseClosed = await Promise.race([
          Promise.all(sseClients.map((c) => c.pump)).then(() => true),
          sleep(2_000).then(() => false),
        ]);
        for (const c of sseClients) {
          c.ac.abort();
          await c.reader.cancel().catch(() => {});
        }
        assert.equal(sseClosed, true, "SSE streams must close promptly on run.stop");

        const portClosed = await waitUntil(async () => !(await isTcpPortListening(wb.port)), 2_000);
        const subsZero = await waitUntil(() => daemon.eventHub.runSubscriptionCount() === 0, 2_000);
        console.log(
          `[S01.4D FAIL+STOP] failMs=${failMs.toFixed(1)}ms recMs=${recMs.toFixed(1)}ms stopSettleMs=${stopTotalMs.toFixed(1)}ms ` +
            `portClosed=${portClosed} subs=${daemon.eventHub.runSubscriptionCount()} activeProcs=${getProcessSupervisor().listActive().length}`,
        );
        assert.equal(portClosed, true, `TCP port ${wb.port} leaked after rapid run.stop`);
        assert.equal(subsZero, true, `zombie subscriptions remained after rapid run.stop: ${daemon.eventHub.runSubscriptionCount()}`);
        assert.equal(getProcessSupervisor().listActive().length, 0);
      } finally {
        await daemon.close("test_end");
      }
    });
  });

  it("4E · Mid-flight client disconnect & sync_timeout must NOT poison queued sync invokes with stale response", async () => {
    await withTempDir("calcite-s01-queue-race-", async (dir) => {
      const appDir = join(dir, "app");
      mkdirSync(appDir, { recursive: true });
      writeFileSync(join(appDir, "index.html"), "<!doctype html><html><body>RACE_APP</body></html>", "utf8");

      const daemon = await createCalciteDaemon({
        workspaceDir: dir,
        agentDir: join(dir, "agent"),
        port: 0,
        modelService: null,
        governancePump: false,
        triggerAutoStart: false,
        startProxyGateway: false,
        warmUpCapabilities: false,
        testIsolated: true,
      });

      const rpc = async <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
        const res = await daemon.router.dispatch({ id: 1, method, params });
        if ("error" in res) throw new Error(`RPC ${method} failed: ${res.error.message}`);
        return res.result as T;
      };

      try {
        const graphId = "g-s01-queue-race";
        await rpc("workspace.create_graph", { graphId, name: "Queue Race Stress" });
        await rpc("graph.apply", {
          graphId,
          baseVersion: 1,
          idempotencyKey: "queue-race-1",
          ops: [
            {
              op: "instantiate_prefab",
              uid: "ui_host",
              prefabId: "builtin:work-browser",
              overrides: {
                workBrowser: {
                  displayMode: "dock_tab",
                  sourceMode: "file_bundle",
                  lifecycleMode: "live_host",
                  entryPath: "app/index.html",
                  enableAppBridge: true,
                },
              },
            },
            {
              op: "instantiate_prefab",
              uid: "worker",
              prefabId: "builtin:script-js",
              overrides: {
                script: {
                  runtime: "js",
                  command: "",
                  code: `
                    const p = JSON.parse(String(input || "{}"));
                    const d = p?.data ?? p;
                    const delay = Number(d?.delayMs ?? 0);
                    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
                    return "RESP:" + String(d?.id ?? "none");
                  `,
                },
              },
            },
            { op: "add_edge", edge: { id: "e1", from: "ui_host", fromPort: "events", to: "worker", toPort: "in", kind: "required", enabled: true } },
          ],
        });

        const { runId } = await rpc<{ runId: string }>("run.start", {
          graphId,
          branchId: "main",
          target: { mode: "full" },
        });
        const wb = await waitForDaemonWorkBrowser(rpc, runId, "ui_host");

        // Case 1: Req 1 starts (delayMs=450), Req 2 queues behind it, Req 1 abruptly disconnects at 60ms.
        // Req 2 MUST NOT steal Req 1's late "RESP:aborted-1" completion!
        const req1Payload = JSON.stringify({
          action: "work",
          input: { id: "aborted-1", delayMs: 450 },
          mode: "sync",
          timeoutMs: 10_000,
          responseNodeUid: "worker",
        });
        const rawReq1 = httpRequest({
          host: "127.0.0.1",
          port: wb.port,
          path: "/__calcite_bridge__/invoke",
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(req1Payload),
            "X-Calcite-Bridge-Token": wb.token,
            Origin: wb.origin,
          },
        });
        rawReq1.on("error", () => {});
        rawReq1.write(req1Payload);
        rawReq1.end();

        await sleep(30);
        const req2Promise = fetch(`${wb.origin}/__calcite_bridge__/invoke`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Calcite-Bridge-Token": wb.token, Origin: wb.origin },
          body: JSON.stringify({
            action: "work",
            input: { id: "survivor-2", delayMs: 20 },
            mode: "sync",
            timeoutMs: 10_000,
            responseNodeUid: "worker",
          }),
        }).then(async (r) => ({ status: r.status, json: (await r.json()) as { ok: boolean; output?: string } }));

        await sleep(35);
        rawReq1.socket?.destroy();
        rawReq1.destroy();

        const req2Res = await req2Promise;
        console.log(`[S01.4E DISC-RACE] req2 status=${req2Res.status} output=${req2Res.json.output}`);
        assert.equal(req2Res.status, 200);
        assert.equal(
          req2Res.json.output,
          "RESP:survivor-2",
          `Req 2 stole Req 1's late completion after Req 1 disconnected! got=${req2Res.json.output}`,
        );

        // Case 2: Req A times out (timeoutMs=500, worker delayMs=900) while Req B queues behind it.
        // Req B MUST receive "RESP:after-timeout-B", NOT Req A's late "RESP:slow-timeout-A"!
        const reqAPromise = fetch(`${wb.origin}/__calcite_bridge__/invoke`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Calcite-Bridge-Token": wb.token, Origin: wb.origin },
          body: JSON.stringify({
            action: "work",
            input: { id: "slow-timeout-A", delayMs: 900 },
            mode: "sync",
            timeoutMs: 500,
            responseNodeUid: "worker",
          }),
        }).then(async (r) => ({ status: r.status, json: (await r.json()) as { ok: boolean; error?: string; output?: string } }));

        await sleep(50);
        const reqBPromise = fetch(`${wb.origin}/__calcite_bridge__/invoke`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Calcite-Bridge-Token": wb.token, Origin: wb.origin },
          body: JSON.stringify({
            action: "work",
            input: { id: "after-timeout-B", delayMs: 20 },
            mode: "sync",
            timeoutMs: 10_000,
            responseNodeUid: "worker",
          }),
        }).then(async (r) => ({ status: r.status, json: (await r.json()) as { ok: boolean; output?: string } }));

        const [reqARes, reqBRes] = await Promise.all([reqAPromise, reqBPromise]);
        console.log(
          `[S01.4E TIMEOUT-RACE] reqA status=${reqARes.status} err=${reqARes.json.error} | reqB status=${reqBRes.status} output=${reqBRes.json.output}`,
        );
        assert.equal(reqARes.status, 504);
        assert.equal(reqARes.json.error, "sync_timeout");
        assert.equal(reqBRes.status, 200);
        assert.equal(
          reqBRes.json.output,
          "RESP:after-timeout-B",
          `Req B stole Req A's late completion after Req A timed out! got=${reqBRes.json.output}`,
        );

        await rpc("run.stop", { runId });
        assert.equal(await isTcpPortListening(wb.port), false);
        assert.equal(daemon.eventHub.runSubscriptionCount(), 0);
      } finally {
        await daemon.close("test_end");
      }
    });
  });

  it("4F · Multi-hop upstream node_failed (ui_host -> auth -> orders, responseNodeUid='orders') must fast-fail & NOT deadlock FIFO queue", async () => {
    await withTempDir("calcite-s01-multihop-fail-", async (dir) => {
      const appDir = join(dir, "app");
      mkdirSync(appDir, { recursive: true });
      writeFileSync(join(appDir, "index.html"), "<!doctype html><html><body>MULTIHOP_APP</body></html>", "utf8");

      const daemon = await createCalciteDaemon({
        workspaceDir: dir,
        agentDir: join(dir, "agent"),
        port: 0,
        modelService: null,
        governancePump: false,
        triggerAutoStart: false,
        startProxyGateway: false,
        warmUpCapabilities: false,
        testIsolated: true,
      });

      const rpc = async <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
        const res = await daemon.router.dispatch({ id: 1, method, params });
        if ("error" in res) throw new Error(`RPC ${method} failed: ${res.error.message}`);
        return res.result as T;
      };

      try {
        const graphId = "g-s01-multihop-fail";
        await rpc("workspace.create_graph", { graphId, name: "MultiHop Upstream Fail" });
        await rpc("graph.apply", {
          graphId,
          baseVersion: 1,
          idempotencyKey: "multihop-fail-1",
          ops: [
            {
              op: "instantiate_prefab",
              uid: "ui_host",
              prefabId: "builtin:work-browser",
              overrides: {
                workBrowser: {
                  displayMode: "dock_tab",
                  sourceMode: "file_bundle",
                  lifecycleMode: "live_host",
                  entryPath: "app/index.html",
                  enableAppBridge: true,
                },
              },
            },
            {
              op: "instantiate_prefab",
              uid: "auth",
              prefabId: "builtin:script-js",
              overrides: {
                script: {
                  runtime: "js",
                  command: "",
                  code: `
                    const p = JSON.parse(String(input || "{}"));
                    const d = p?.data ?? p;
                    if (d?.token !== "vip") throw new Error("unauthorized_token");
                    return JSON.stringify({ user: d.user || "ok" });
                  `,
                },
              },
            },
            {
              op: "instantiate_prefab",
              uid: "orders",
              prefabId: "builtin:script-js",
              overrides: {
                script: {
                  runtime: "js",
                  command: "",
                  code: `
                    const d = JSON.parse(String(input || "{}"));
                    return "ORDER_OK:" + String(d.user || "none");
                  `,
                },
              },
            },
            { op: "add_edge", edge: { id: "e1", from: "ui_host", fromPort: "events", to: "auth", toPort: "in", kind: "required", enabled: true } },
            { op: "add_edge", edge: { id: "e2", from: "auth", fromPort: "out", to: "orders", toPort: "in", kind: "required", enabled: true } },
          ],
        });

        const { runId } = await rpc<{ runId: string }>("run.start", {
          graphId,
          branchId: "main",
          target: { mode: "full" },
        });
        const wb = await waitForDaemonWorkBrowser(rpc, runId, "ui_host");

        // 1) Upstream node 'auth' fails while caller waits on downstream responseNodeUid='orders'
        const tFail0 = performance.now();
        const badRes = await fetch(`${wb.origin}/__calcite_bridge__/invoke`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Calcite-Bridge-Token": wb.token, Origin: wb.origin },
          body: JSON.stringify({
            action: "order",
            input: { token: "bad", user: "mallory" },
            mode: "sync",
            timeoutMs: 3_000,
            responseNodeUid: "orders",
          }),
        });
        const failMs = performance.now() - tFail0;
        const badJson = (await badRes.json()) as { ok: boolean; status?: string; error?: string };

        // 2) Next valid request MUST succeed immediately (FIFO queue MUST NOT be deadlocked!)
        const tNext0 = performance.now();
        const goodRes = await Promise.race([
          fetch(`${wb.origin}/__calcite_bridge__/invoke`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Calcite-Bridge-Token": wb.token, Origin: wb.origin },
            body: JSON.stringify({
              action: "order",
              input: { token: "vip", user: "alice" },
              mode: "sync",
              timeoutMs: 3_000,
              responseNodeUid: "orders",
            }),
          }).then(async (r) => ({ status: r.status, json: (await r.json()) as { ok: boolean; output?: string; error?: string } })),
          sleep(3_500).then(() => null),
        ]);
        const nextMs = performance.now() - tNext0;
        console.log(
          `[S01.4F MULTIHOP-FAIL] badStatus=${badRes.status} failMs=${failMs.toFixed(1)}ms err=${badJson.error} | ` +
            `goodStatus=${goodRes?.status ?? "HUNG"} nextMs=${nextMs.toFixed(1)}ms goodOut=${goodRes?.json.output ?? goodRes?.json.error}`,
        );

        assert.equal(badRes.status, 500, `upstream failure must return 500 failed, not ${badRes.status} (${badJson.error})`);
        assert.equal(badJson.status, "failed");
        assert.ok(failMs < 1_500, `upstream failure must fast-fail, took ${failMs.toFixed(1)}ms`);
        assert.ok(goodRes !== null, "FIFO queue deadlocked after upstream node_failed!");
        assert.equal(goodRes.status, 200, `subsequent valid request failed after upstream node_failed: ${JSON.stringify(goodRes.json)}`);
        assert.equal(goodRes.json.output, "ORDER_OK:alice");

        await rpc("run.stop", { runId });
        assert.equal(await isTcpPortListening(wb.port), false);
        assert.equal(daemon.eventHub.runSubscriptionCount(), 0);
      } finally {
        await daemon.close("test_end");
      }
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// SUITE 5 · Node-Type Throughput & Profiling Table (p50 / p95)
// ─────────────────────────────────────────────────────────────────────────────

describe("S01.5 · Node-Type Throughput & Profiling Table (p50 / p95 per core node class)", () => {
  it("5A · Profiles all 10 core node classes + archive/compiler hotspots and prints structured table", async () => {
    await withTempDir("calcite-s01-profile-", async (ws) => {
      writeFileSync(join(ws, "package.json"), JSON.stringify({ name: "prof", type: "module" }), "utf8");
      mkdirSync(join(ws, "nodes"), { recursive: true });
      mkdirSync(join(ws, "app"), { recursive: true });
      writeFileSync(join(ws, "app", "index.html"), "<!doctype html><html><body>PROF</body></html>", "utf8");
      writeFileSync(join(ws, "nodes", "p_js.ts"), `export default function run(ctx: { text: string }) { return "JS:" + ctx.text; }\n`, "utf8");
      writeFileSync(
        join(ws, "nodes", "p_py.py"),
        `def run_py(inputs):\n    return {"content": "PY:" + str(inputs.get("text", ""))}\n`,
        "utf8",
      );

      const prefabs = new PrefabRegistry({ workspaceDir: ws });
      prefabs.loadAll();
      const archive = new SlotArchiveStore({ workspaceDir: ws });
      const artifacts = new FileArtifactStore(ws);
      const decisionService = createDeterministicDecisionService(join(ws, "agent"));

      const rows: Array<{ name: string; stats: LatencyStats; note: string }> = [];
      const bench = async (name: string, n: number, note: string, fn: (i: number) => Promise<void> | void): Promise<void> => {
        await fn(-1); // warmup
        const samples: number[] = [];
        for (let i = 0; i < n; i += 1) {
          const t0 = performance.now();
          await fn(i);
          samples.push(performance.now() - t0);
        }
        rows.push({ name, stats: summarizeLatencies(samples), note });
      };

      const compileSingle = (uid: string, prefabId: string, overrides: Record<string, unknown> = {}): CompiledNodePlan => {
        const pf = prefabs.get(prefabId)!;
        const nodes: Record<string, NodeInstanceDef> = {
          [uid]: makeNode(prefabs, uid, prefabId, overrides),
        };
        const edges: Record<string, EdgeDefV2> = {};
        if (pf.primitive === "judge") {
          nodes.__src = makeNode(prefabs, "__src", "builtin:source-text", { source: { active: true, defaultContent: "hi" } });
          edges.__e = { id: "__e", from: "__src", to: uid, kind: "required", enabled: true };
        }
        return compileGraphV2(
          { schemaVersion: 2, id: `p-${uid}`, name: uid, profileTags: [], version: 1, maxLoopCount: 2, blackboard: {}, nodes, edges },
          prefabs,
        ).nodes[uid]!;
      };

      // 1. source -> sink (preview, writeFile=false) in MessageFlowRuntimeV2
      const srcSinkTopo: GraphTopologyDef = {
        schemaVersion: 2,
        id: "prof-src-sink",
        name: "prof-src-sink",
        profileTags: [],
        version: 1,
        maxLoopCount: 2,
        blackboard: {},
        nodes: {
          src: makeNode(prefabs, "src", "builtin:source-text", { source: { active: true, defaultContent: "hello" } }),
          snk: makeNode(prefabs, "snk", "builtin:sink-preview", { sink: { writeFile: false } }),
        },
        edges: { e1: { id: "e1", from: "src", to: "snk", kind: "required", enabled: true } },
      };
      const defaultFactory = new DefaultExecutorFactoryV2({ agentDir: join(ws, "agent"), decisionService });
      await bench("source+sink(preview)", 12, "full RuntimeV2 run (archive + staleness)", async () => {
        const r = await new MessageFlowRuntimeV2({ topology: srcSinkTopo, prefabs, archive, executors: defaultFactory }).run({
          graphId: srcSinkTopo.id,
          branchId: "main",
          target: { mode: "full" },
        });
        assert.equal(r.status, "completed");
      });

      // 2. sink(artifact file write)
      const sinkFileTopo: GraphTopologyDef = {
        schemaVersion: 2,
        id: "prof-sink-file",
        name: "prof-sink-file",
        profileTags: [],
        version: 1,
        maxLoopCount: 2,
        blackboard: {},
        nodes: {
          src: makeNode(prefabs, "src", "builtin:source-text", { source: { active: true, defaultContent: "artifact payload" } }),
          snk: makeNode(prefabs, "snk", "builtin:sink-artifact", { sink: { writeFile: true, outputPath: "out/prof.md", format: "markdown" } }),
        },
        edges: { e1: { id: "e1", from: "src", to: "snk", kind: "required", enabled: true } },
      };
      await bench("sink(artifact-file)", 12, "FileArtifactStore atomic write", async () => {
        const r = await new MessageFlowRuntimeV2({ topology: sinkFileTopo, prefabs, archive, artifacts, executors: defaultFactory }).run({
          graphId: sinkFileTopo.id,
          branchId: "main",
          target: { mode: "full" },
        });
        assert.equal(r.status, "completed");
      });

      // 3. script-js (inline Worker VM)
      const jsInlinePlan = compileSingle("js_in", "builtin:script-js", {
        script: { runtime: "js", command: "", code: `return "OK:" + String(input || "");`, timeoutMs: 10_000 },
      });
      const jsInlineExec = new ScriptNodeExecutor(jsInlinePlan, { runId: "prof-js-in" });
      await bench("script-js(inline)", 12, "new Worker + 2MB SAB + vm per call", async (i) => {
        const r = await jsInlineExec.execute({ node: jsInlinePlan, input: `v${i}`, entry: i + 2, blackboardSlice: {}, cwd: ws });
        assert.equal(r.error, undefined);
      });

      // 4. script-js (file-backed TS module)
      const jsFilePlan = compileSingle("js_file", "builtin:script-js", {
        script: { runtime: "js", command: "", entryFile: "nodes/p_js.ts", timeoutMs: 15_000 },
      });
      const jsFileExec = new ScriptNodeExecutor(jsFilePlan, { runId: "prof-js-file" });
      await bench("script-js(file-ts)", 8, "spawn node + mkdtemp + import(.ts)", async (i) => {
        const r = await jsFileExec.execute({ node: jsFilePlan, input: `v${i}`, entry: i + 2, blackboardSlice: {}, cwd: ws });
        assert.equal(r.error, undefined);
      });

      // 5. script-py (inline Python)
      const pyInlinePlan = compileSingle("py_in", "builtin:script-py", {
        script: { runtime: "python", command: "", code: `import calcite_io\ncalcite_io.write_outputs(content="OK:" + calcite_io.read_inputs().get("text",""))\n`, timeoutMs: 15_000 },
      });
      const pyInlineExec = new ScriptNodeExecutor(pyInlinePlan, { runId: "prof-py-in" });
      await bench("script-py(inline)", 8, "direct spawn python -B (no cmd.exe)", async (i) => {
        const r = await pyInlineExec.execute({ node: pyInlinePlan, input: `v${i}`, entry: i + 2, blackboardSlice: {}, cwd: ws });
        assert.equal(r.error, undefined);
      });

      // 6. script-py (file-backed Python)
      const pyFilePlan = compileSingle("py_file", "builtin:script-py", {
        script: { runtime: "python", command: "", entryFile: "nodes/p_py.py", exportName: "run_py", timeoutMs: 15_000 },
      });
      const pyFileExec = new ScriptNodeExecutor(pyFilePlan, { runId: "prof-py-file" });
      await bench("script-py(file)", 8, "direct spawn python -B runpy module", async (i) => {
        const r = await pyFileExec.execute({ node: pyFilePlan, input: `v${i}`, entry: i + 2, blackboardSlice: {}, cwd: ws });
        assert.equal(r.error, undefined);
      });

      // 7. decision-gate (in-process deterministic CalciteDecisionService)
      const dgPlan = compileSingle("dg", "builtin:router", {
        outputContract: { mode: "route", routes: ["a", "b", "c"] },
        decisionGate: { enabled: true, mode: "choice", provider: "google", fallbackRoute: "a" },
      });
      const dgExec = new DecisionGateExecutor(dgPlan, {
        decisionService,
        createFallbackExecutor: () => { throw new Error("unexpected fallback"); },
      });
      await bench("decision-gate", 15, "System One choice eval (0-net stub)", async (i) => {
        const r = await dgExec.execute({ node: dgPlan, input: `req-${i}`, entry: i + 2, blackboardSlice: {}, cwd: ws });
        assert.equal(r.error, undefined);
      });

      // 8. tool-node (real PathSandbox write + read)
      const tnPlan = compileSingle("tn", "builtin:tool-node", {
        toolNode: { enabled: true, tools: ["write", "read"], parallel: true, autoReturn: false },
      });
      const tnExec = new ToolNodeExecutor(
        tnPlan,
        { workspaceDir: ws, graphId: "prof-tn", runId: "r-tn", branchId: "main" },
        { agentDir: join(ws, "agent") },
      );
      await bench("tool-node(w+r)", 12, "buildNodeToolsViaPipeline + write/read", async (i) => {
        const r = await tnExec.execute({
          node: tnPlan,
          input: JSON.stringify({
            toolCalls: [
              { id: `w-${i}`, name: "write", args: { path: `tn/f_${i}.txt`, content: `hello-${i}` } },
              { id: `r-${i}`, name: "read", args: { path: `tn/f_${i}.txt` } },
            ],
          }),
          entry: i + 2,
          blackboardSlice: {},
          cwd: ws,
        });
        assert.equal(r.error, undefined);
      });

      // 9. subgraph (mapMode: 8 items, maxConcurrency=4)
      const subPlan = compileSingle("sub", "builtin:chamber", {
        subgraph: {
          mode: "external",
          targetGraphId: "g-sub-prof",
          inputMap: { in: "$input" },
          outputMap: {},
          mapMode: { enabled: true, maxConcurrency: 4, memoizeItems: false },
        },
      });
      const subExec = new SubgraphNodeExecutor(
        subPlan,
        { workspaceDir: ws, graphId: "prof-sub", runId: "r-sub", branchId: "main" },
        {
          runSubgraph: async (req) => ({ output: `mapped:${req.input}`, outputs: {} }),
        },
      );
      const map8Payload = JSON.stringify(["m0", "m1", "m2", "m3", "m4", "m5", "m6", "m7"]);
      await bench("subgraph(map8x4)", 12, "8 items parallel map-reduce", async (i) => {
        const r = await subExec.execute({ node: subPlan, input: map8Payload, entry: i + 2, blackboardSlice: {}, cwd: ws });
        assert.equal(r.error, undefined);
      });

      // 10. work-browser (oneshot_inspect + live_host start/stop)
      const wbOneshotPlan = compileSingle("wb_one", "builtin:work-browser", {
        workBrowser: { displayMode: "headless", sourceMode: "file_bundle", lifecycleMode: "oneshot_inspect", entryPath: "app/index.html" },
      });
      const wbOneshotExec = new WorkBrowserExecutor(wbOneshotPlan, { agentDir: join(ws, "agent") });
      await bench("work-browser(1shot)", 10, "LocalAppHost boot + HTTP GET + close", async (i) => {
        const r = await wbOneshotExec.execute({ node: wbOneshotPlan, input: "", entry: i + 2, blackboardSlice: {}, cwd: ws });
        assert.equal(r.error, undefined);
      });

      const wbLivePlan = compileSingle("wb_live", "builtin:work-browser", {
        workBrowser: { displayMode: "dock_tab", sourceMode: "file_bundle", lifecycleMode: "live_host", entryPath: "app/index.html", enableAppBridge: true },
      });
      const wbLiveExec = new WorkBrowserExecutor(wbLivePlan, { agentDir: join(ws, "agent"), runId: "prof-wb" });
      await bench("work-browser(live)", 10, "LocalAppHost + Bridge boot & stopService", async (i) => {
        const r = await wbLiveExec.execute({ node: wbLivePlan, input: "", entry: i + 2, blackboardSlice: {}, cwd: ws });
        assert.equal(r.sustained, true);
        await wbLiveExec.stopService();
      });

      // 11. Archive & Blackboard micro-profiles (identify I/O hotspots)
      await bench("archive.recordEntry", 25, "ensureBranch + readdir + 2x atomic write", async (i) => {
        await archive.recordEntry("prof-arch", "main", {
          runId: "r-prof",
          branchId: "main",
          nodeUid: "n_hot",
          timestamp: Date.now(),
          status: "completed",
          inputsByEdge: {},
          blackboardReadVersions: {},
          inputHash: "h1",
          configHash: "c1",
          output: { content: `payload-${i}` },
          artifactRefs: [],
          toolTraceIds: [],
          assurance: "recorded",
        });
      });

      await bench("bb.write(append_id)", 40, "read/parse/stringify whole blackboard.json", async (i) => {
        await archive.writeBlackboard(
          "prof-bb",
          "main",
          "messages",
          [{ id: `m-${i}`, role: "assistant", content: "x".repeat(200) }],
          "n_hot",
          { reducer: "append_by_id" },
        );
      });

      // Print formatted profiling table
      console.log("\n── S01.5 Node-Type Throughput & Profiling Table ─────────────────────────────────────────────────");
      console.log(
        `${"Node / Primitive".padEnd(22)} | ${"N".padStart(3)} | ${"min".padStart(7)} | ${"p50".padStart(7)} | ${"p95".padStart(7)} | ${"max".padStart(7)} | ${"ops/s".padStart(7)} | Notes`,
      );
      console.log("-".repeat(106));
      for (const row of rows) {
        const s = row.stats;
        console.log(
          `${row.name.padEnd(22)} | ${String(s.samples).padStart(3)} | ${s.minMs.toFixed(1).padStart(6)}ms | ${s.p50Ms.toFixed(1).padStart(6)}ms | ${s.p95Ms.toFixed(1).padStart(6)}ms | ${s.maxMs.toFixed(1).padStart(6)}ms | ${s.opsPerSec.toFixed(1).padStart(7)} | ${row.note}`,
        );
      }
      console.log("────────────────────────────────────────────────────────────────────────────────────────────────\n");

      assert.equal(rows.length, 13);
      assert.equal(getProcessSupervisor().listActive().length, 0);
    });
  });
});
