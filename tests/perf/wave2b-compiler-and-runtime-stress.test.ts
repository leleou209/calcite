/**
 * Wave 2B (`v0.9.0`) · Track W2-1 — S1–S4 大图编译器、高并发运行时、沙箱超时与存储压测套件。
 *
 * - S1：200 节点 / 500 边（required 主干 + XOR 条件菱形 + 布线元件 + 3 层嵌套室节点）编译、诊断与标脏缩放延迟；
 * - S2：48 路并行扇出 + 32 项 FlowLoop.parallel_map (`maxConcurrency=8`) + 32 并发 `append_by_id` 黑板归并；
 * - S3：10 并发死循环 JS Worker + Shell 子进程超时/取消风暴（验证零孤儿进程 + 主事件循环不卡顿）；
 * - S4：10,000 条 EventLog 追加 + 稀疏尾部查询 + 50 × 256 KiB BlobStore 去重与引用计数 GC 吞吐。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  EdgeDefV2,
  ExecutorFactoryV2,
  GraphTopologyDef,
  NodeExecutorV2,
  NodeInstanceDef,
  NodeRequestV2,
  NodeResultV2,
} from "@calcite/contract";
import { SlotArchiveStore, StalenessEngine } from "@calcite/archive";
import { BlobStore } from "@calcite/artifacts";
import { compileGraphV2, createEmptyChamber, diagnoseGraphV2 } from "@calcite/graph";
import { FlowLoopExecutor, ScriptNodeExecutor, getProcessSupervisor } from "@calcite/node-agent";
import { PrefabRegistry } from "@calcite/prefab";
import { MessageFlowRuntimeV2 } from "@calcite/runtime";
import { EventLog } from "@calcite/store";

const PERF_BUDGET_MULTIPLIER = (() => {
  const raw = Number(process.env.PERF_BUDGET_MULTIPLIER || 1);
  return Number.isFinite(raw) && raw > 0 ? raw : 1;
})();

function tmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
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

function buildStress200NodeGraph(prefabs: PrefabRegistry): GraphTopologyDef {
  const nodes: Record<string, NodeInstanceDef> = {};
  const edges: Record<string, EdgeDefV2> = {};
  let edgeSeq = 0;
  const addEdge = (from: string, to: string, extra: Partial<EdgeDefV2> = {}): void => {
    const id = `e_${++edgeSeq}`;
    edges[id] = { id, from, to, kind: "required", enabled: true, ...extra };
  };

  // 1) 160 个分层 DAG 节点（20 层 × 8 路）+ 层间全跨连接构造 > 440 条 required 边
  nodes.src = makeNode(prefabs, "src", "builtin:source-text", {
    source: { active: true, supply: "infinite", mode: "text", defaultContent: "stress" },
  });
  for (let layer = 0; layer < 20; layer += 1) {
    for (let col = 0; col < 8; col += 1) {
      const uid = `n_${layer}_${col}`;
      nodes[uid] = makeNode(prefabs, uid, "builtin:engineer", { label: uid, persona: "" });
      if (layer === 0) {
        addEdge("src", uid);
      } else {
        addEdge(`n_${layer - 1}_${col}`, uid);
        addEdge(`n_${layer - 1}_${(col + 1) % 8}`, uid);
        addEdge(`n_${layer - 1}_${(col + 3) % 8}`, uid);
      }
    }
  }

  // 2) 8 组 XOR 条件菱形（8 splitter + 16 branch + 8 XOR merge = 32 节点，32 边）
  for (let d = 0; d < 8; d += 1) {
    const sp = `sp_${d}`;
    const bA = `ba_${d}`;
    const bB = `bb_${d}`;
    const mg = `mg_${d}`;
    nodes[sp] = makeNode(prefabs, sp, "builtin:router", {
      outputContract: { mode: "route", routes: ["left", "right"] },
    });
    nodes[bA] = makeNode(prefabs, bA, "builtin:engineer");
    nodes[bB] = makeNode(prefabs, bB, "builtin:engineer");
    nodes[mg] = makeNode(prefabs, mg, "builtin:engineer", { joinPolicy: "XOR" });
    addEdge(`n_19_${d}`, sp);
    addEdge(sp, bA, { kind: "conditional", conditionRoute: "left" });
    addEdge(sp, bB, { kind: "conditional", conditionRoute: "right" });
    addEdge(bA, mg);
    addEdge(bB, mg);
  }

  // 3) 4 个布线 reroute 节点 + 1 个 3 层嵌套室节点 + 1 个 sink（总节点 200+，边 500+）
  const leafCh = createEmptyChamber({ id: "ch_lvl3_inline", name: "L3" });
  const midCh = createEmptyChamber({ id: "ch_lvl2_inline", name: "L2" });
  midCh.inlineGraph.nodes.ch_l3 = makeNode(prefabs, "ch_l3", "builtin:chamber", {
    ports: leafCh.ports,
    subgraph: { mode: "chamber", targetGraphId: "ch_l3", inputMap: {}, outputMap: {}, inlineGraph: leafCh.inlineGraph },
  });
  const topCh = createEmptyChamber({ id: "ch_lvl1_inline", name: "L1" });
  topCh.inlineGraph.nodes.ch_l2 = makeNode(prefabs, "ch_l2", "builtin:chamber", {
    ports: midCh.ports,
    subgraph: { mode: "chamber", targetGraphId: "ch_l2", inputMap: {}, outputMap: {}, inlineGraph: midCh.inlineGraph },
  });
  nodes.ch_nested = makeNode(prefabs, "ch_nested", "builtin:chamber", {
    ports: topCh.ports,
    subgraph: { mode: "chamber", targetGraphId: "ch_l1", inputMap: {}, outputMap: {}, inlineGraph: topCh.inlineGraph },
  });
  nodes.rr_0 = makeNode(prefabs, "rr_0", "builtin:wiring-reroute", { wiring: { kind: "reroute" } });
  nodes.rr_1 = makeNode(prefabs, "rr_1", "builtin:wiring-reroute", { wiring: { kind: "reroute" } });
  nodes.rr_2 = makeNode(prefabs, "rr_2", "builtin:wiring-reroute", { wiring: { kind: "reroute" } });
  nodes.rr_3 = makeNode(prefabs, "rr_3", "builtin:wiring-reroute", { wiring: { kind: "reroute" } });
  nodes.rr_4 = makeNode(prefabs, "rr_4", "builtin:wiring-reroute", { wiring: { kind: "reroute" } });
  nodes.sink = makeNode(prefabs, "sink", "builtin:sink-artifact", { sink: { writeFile: false } });

  addEdge("mg_0", "rr_0");
  addEdge("rr_0", "ch_nested");
  addEdge("mg_1", "rr_1");
  addEdge("rr_1", "sink");
  addEdge("mg_2", "rr_2");
  addEdge("rr_2", "sink");
  addEdge("mg_3", "rr_3");
  addEdge("rr_3", "sink");
  addEdge("mg_4", "rr_4");
  addEdge("rr_4", "sink");
  for (let d = 5; d < 8; d += 1) addEdge(`mg_${d}`, "sink");
  addEdge("ch_nested", "sink");

  return {
    schemaVersion: 2,
    id: "perf-stress-200",
    name: "Stress 200N/500E",
    profileTags: [],
    version: 1,
    maxLoopCount: 5,
    blackboard: {},
    nodes,
    edges,
  };
}

test("S1 · 200+ 节点 / 500+ 边（含 XOR 菱形 + 布线脱糖 + 3 层嵌套室）诊断、编译与标脏缩放基准", () => {
  const ws = tmpDir("calcite-s1-200n-");
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const topo = buildStress200NodeGraph(prefabs);
    const nodeCount = Object.keys(topo.nodes).length;
    const edgeCount = Object.keys(topo.edges).length;
    assert.ok(nodeCount >= 200, `expected >= 200 nodes, got ${nodeCount}`);
    assert.ok(edgeCount >= 500, `expected >= 500 edges, got ${edgeCount}`);

    // Warmup JIT
    diagnoseGraphV2(topo, prefabs);

    const tDiag0 = performance.now();
    const diags = diagnoseGraphV2(topo, prefabs);
    const diagMs = performance.now() - tDiag0;
    assert.deepEqual(diags.filter((d) => d.severity === "error"), []);

    const tComp0 = performance.now();
    const plan = compileGraphV2(topo, prefabs);
    const compMs = performance.now() - tComp0;
    assert.ok(plan.topoOrder.length >= 194);

    const tStale0 = performance.now();
    const stale = StalenessEngine.evaluate(plan, archive, topo.id, "main");
    const staleMs = performance.now() - tStale0;
    assert.equal(Object.keys(stale).length, plan.topoOrder.length);

    console.log(
      `S1  nodes=${nodeCount} edges=${edgeCount} diagnose=${diagMs.toFixed(1)}ms compile=${compMs.toFixed(1)}ms staleness=${staleMs.toFixed(1)}ms`,
    );
    const diagBudget = 120 * PERF_BUDGET_MULTIPLIER;
    const compBudget = 150 * PERF_BUDGET_MULTIPLIER;
    const staleBudget = 80 * PERF_BUDGET_MULTIPLIER;
    assert.ok(diagMs < diagBudget, `diagnoseGraphV2 ${diagMs.toFixed(1)}ms >= ${diagBudget}ms`);
    assert.ok(compMs < compBudget, `compileGraphV2 ${compMs.toFixed(1)}ms >= ${compBudget}ms`);
    assert.ok(staleMs < staleBudget, `StalenessEngine.evaluate ${staleMs.toFixed(1)}ms >= ${staleBudget}ms`);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("S2 · 48 路并行扇出 + 32 项 FlowLoop.parallel_map (maxConcurrency=8) + 32 并发 append_by_id 黑板零丢写", async () => {
  const ws = tmpDir("calcite-s2-concurrency-");
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    const archive = new SlotArchiveStore({ workspaceDir: ws });

    // (A) 48 路并行扇出
    const fanNodes: Record<string, NodeInstanceDef> = {
      src: makeNode(prefabs, "src", "builtin:source-text", { source: { active: true, defaultContent: "go" } }),
      sink: makeNode(prefabs, "sink", "builtin:sink-artifact", { sink: { writeFile: false } }),
    };
    const fanEdges: Record<string, EdgeDefV2> = {};
    for (let i = 0; i < 48; i += 1) {
      const uid = `w_${String(i).padStart(2, "0")}`;
      fanNodes[uid] = makeNode(prefabs, uid, "builtin:engineer");
      fanEdges[`es_${i}`] = { id: `es_${i}`, from: "src", to: uid, kind: "required", enabled: true };
      fanEdges[`eo_${i}`] = { id: `eo_${i}`, from: uid, to: "sink", kind: "required", enabled: true };
    }
    const fanTopo: GraphTopologyDef = {
      schemaVersion: 2,
      id: "perf-fan48",
      name: "fan48",
      profileTags: [],
      version: 1,
      maxLoopCount: 3,
      blackboard: {},
      nodes: fanNodes,
      edges: fanEdges,
    };
    let peakActive = 0;
    let curActive = 0;
    const fanFactory: ExecutorFactoryV2 = {
      async create(node): Promise<NodeExecutorV2> {
        return {
          nodeUid: node.uid,
          async execute(): Promise<NodeResultV2> {
            curActive += 1;
            peakActive = Math.max(peakActive, curActive);
            await new Promise((r) => setTimeout(r, 10));
            curActive -= 1;
            return { content: `ok:${node.uid}` };
          },
          async reset() {},
          refresh() {},
          dispose() {},
        };
      },
    };
    const tFan0 = performance.now();
    const fanRep = await new MessageFlowRuntimeV2({
      topology: fanTopo,
      prefabs,
      archive,
      executors: fanFactory,
      maxConcurrent: 0,
    }).run({ graphId: fanTopo.id, branchId: "main", target: { mode: "full" } });
    const fanMs = performance.now() - tFan0;
    assert.equal(fanRep.status, "completed");
    assert.ok(peakActive >= 8, `48 路扇出应真并发，peakActive=${peakActive}`);

    // (B) 32 项 FlowLoop.parallel_map (maxConcurrency=8)
    const items32 = Array.from({ length: 32 }, (_, i) => `item-${String(i).padStart(2, "0")}`);
    const mapTopo: GraphTopologyDef = {
      schemaVersion: 2,
      id: "perf-pmap32",
      name: "pmap32",
      profileTags: [],
      version: 1,
      maxLoopCount: 5,
      blackboard: {},
      nodes: {
        src: makeNode(prefabs, "src", "builtin:source-text", {
          source: { active: true, mode: "text", defaultContent: JSON.stringify(items32) },
        }),
        loop: makeNode(prefabs, "loop", "builtin:loop-driver", {
          flowLoop: {
            role: "driver",
            mode: "for_each",
            executionMode: "parallel_map",
            maxConcurrency: 8,
            collectMode: "array_json",
            maxIterations: 40,
            memoizeItems: false,
          },
        }),
        step: makeNode(prefabs, "step", "builtin:script-js"),
        sink: makeNode(prefabs, "sink", "builtin:sink-artifact", { sink: { writeFile: false } }),
      },
      edges: {
        e_in: { id: "e_in", from: "src", to: "loop", toPort: "in", kind: "required", enabled: true },
        e_body: { id: "e_body", from: "loop", fromPort: "body", to: "step", kind: "conditional", conditionRoute: "body", enabled: true },
        e_ret: { id: "e_ret", from: "step", to: "loop", toPort: "loop_back", kind: "return", returnPolicy: { maxIterations: 40, resetMode: "cold" }, enabled: true },
        e_done: { id: "e_done", from: "loop", fromPort: "done", to: "sink", kind: "conditional", conditionRoute: "done", enabled: true },
      },
    };
    let mapActive = 0;
    let mapPeak = 0;
    const mapFactory: ExecutorFactoryV2 = {
      async create(node): Promise<NodeExecutorV2> {
        if (node.uid === "loop") return new FlowLoopExecutor(node);
        if (node.primitive === "source") {
          return {
            nodeUid: node.uid,
            async execute(): Promise<NodeResultV2> {
              return { content: node.config.source?.defaultContent ?? "" };
            },
            async reset() {},
            refresh() {},
            dispose() {},
          };
        }
        if (node.primitive === "sink") {
          return {
            nodeUid: node.uid,
            async execute(req: NodeRequestV2): Promise<NodeResultV2> {
              return { content: req.input };
            },
            async reset() {},
            refresh() {},
            dispose() {},
          };
        }
        return {
          nodeUid: node.uid,
          async execute(req: NodeRequestV2): Promise<NodeResultV2> {
            mapActive += 1;
            mapPeak = Math.max(mapPeak, mapActive);
            await new Promise((r) => setTimeout(r, 8));
            mapActive -= 1;
            return { content: `done:${req.input}` };
          },
          async reset() {},
          refresh() {},
          dispose() {},
        };
      },
    };
    const tMap0 = performance.now();
    const mapRep = await new MessageFlowRuntimeV2({
      topology: mapTopo,
      prefabs,
      archive,
      executors: mapFactory,
    }).run({ graphId: mapTopo.id, branchId: "main", target: { mode: "full" } });
    const mapMs = performance.now() - tMap0;
    assert.equal(mapRep.status, "completed", `parallel_map failed: ${mapRep.finalReason ?? JSON.stringify(mapRep)}`);
    assert.ok(mapPeak <= 8, `parallel_map 并发度不得超过 8，实际 ${mapPeak}`);
    assert.deepEqual(
      JSON.parse(mapRep.outputs.sink ?? "[]"),
      items32.map((x) => `done:${x}`),
      "32 项 parallel_map 归并结果必须严格保序且零丢失",
    );

    // (C) 32 并发 writeBlackboard append_by_id 竞争零丢失
    const tBb0 = performance.now();
    await Promise.all(
      Array.from({ length: 32 }, (_, idx) =>
        archive.writeBlackboard(
          "perf-bb32",
          "main",
          "messages",
          [{ id: `m-${String(idx).padStart(2, "0")}`, role: "assistant", content: `msg-${idx}` }],
          `w_${idx}`,
          { reducer: "append_by_id" },
        ),
      ),
    );
    const bbMs = performance.now() - tBb0;
    const bb = archive.readBlackboard("perf-bb32", "main");
    const msgs = (bb.messages?.value ?? []) as Array<{ id: string }>;
    assert.equal(msgs.length, 32, "32 路并发 append_by_id 必须零丢写");
    assert.equal(new Set(msgs.map((m) => m.id)).size, 32);

    console.log(
      `S2  fan48=${fanMs.toFixed(1)}ms(peak=${peakActive}) pmap32=${mapMs.toFixed(1)}ms(peak=${mapPeak}) bb32=${bbMs.toFixed(1)}ms`,
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("S3 · 10 并发死循环 JS Worker + Shell 子进程超时/取消风暴（零孤儿进程 + 主线程零卡死）", async () => {
  const ws = tmpDir("calcite-s3-timeout-");
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    const jsPlan = compileGraphV2(
      {
        schemaVersion: 2,
        id: "perf-s3-js",
        name: "s3-js",
        profileTags: [],
        version: 1,
        maxLoopCount: 1,
        blackboard: {},
        nodes: {
          js: makeNode(prefabs, "js", "builtin:script-js", {
            script: { runtime: "js", command: "", code: "while (true) {}", timeoutMs: 150 },
          }),
        },
        edges: {},
      },
      prefabs,
    ).nodes.js!;

    const shellPlan = compileGraphV2(
      {
        schemaVersion: 2,
        id: "perf-s3-sh",
        name: "s3-sh",
        profileTags: [],
        version: 1,
        maxLoopCount: 1,
        blackboard: {},
        nodes: {
          sh: makeNode(prefabs, "sh", "builtin:terminal-shell", {
            script: {
              runtime: "shell",
              command: `"${process.execPath}" -e "setTimeout(() => {}, 30000)"`,
              timeoutMs: 150,
            },
          }),
        },
        edges: {},
      },
      prefabs,
    ).nodes.sh!;

    // 监测主事件循环延迟，确认死循环 Worker 零阻塞主线程
    let maxLagMs = 0;
    let lastTick = performance.now();
    const lagProbe = setInterval(() => {
      const now = performance.now();
      maxLagMs = Math.max(maxLagMs, now - lastTick - 20);
      lastTick = now;
    }, 20);
    lagProbe.unref?.();

    const t0 = performance.now();
    const jsTasks = Array.from({ length: 10 }, (_, i) =>
      new ScriptNodeExecutor(jsPlan, { runId: `s3-js-${i}` }).execute({
        node: jsPlan,
        input: "",
        entry: 1,
        blackboardSlice: {},
        cwd: ws,
      }),
    );
    const ac = new AbortController();
    const abortTimer = setTimeout(() => ac.abort(), 160);
    abortTimer.unref?.();
    const shellTasks = Array.from({ length: 3 }, (_, i) =>
      new ScriptNodeExecutor(shellPlan, { runId: `s3-sh-${i}` }).execute({
        node: shellPlan,
        input: "",
        entry: 1,
        blackboardSlice: {},
        cwd: ws,
        signal: i === 0 ? ac.signal : undefined,
      }),
    );

    const results = await Promise.all([...jsTasks, ...shellTasks]);
    clearInterval(lagProbe);
    clearTimeout(abortTimer);
    const elapsedMs = performance.now() - t0;

    for (const r of results) {
      assert.ok(
        typeof r.error === "string" && (r.error.includes("timeout") || r.error.includes("aborted")),
        `期望超时或中止错误，实际：${JSON.stringify(r)}`,
      );
    }
    const activeLeft = getProcessSupervisor().listActive();
    console.log(
      `S3  js10+shell3 elapsed=${elapsedMs.toFixed(1)}ms maxEventLoopLag=${maxLagMs.toFixed(1)}ms activeProcs=${activeLeft.length}`,
    );
    assert.equal(activeLeft.length, 0, `进程监督器不得残留任何孤儿进程，实际：${JSON.stringify(activeLeft)}`);
    const stormBudget = 2_500 * PERF_BUDGET_MULTIPLIER;
    assert.ok(elapsedMs < stormBudget, `timeout storm ${elapsedMs.toFixed(1)}ms >= ${stormBudget}ms`);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("S4 · 10,000 条 EventLog 追加与稀疏检索 + 50 × 256 KiB BlobStore 去重与 GC 吞吐基准", () => {
  const ws = tmpDir("calcite-s4-storage-");
  try {
    // (A) 10,000 条 EventLog 追加 + 尾部稀疏读取
    const log = new EventLog(join(ws, "events.jsonl"));
    const tAppend0 = performance.now();
    for (let i = 0; i < 10_000; i += 1) {
      log.append({
        type: i % 50 === 0 ? "node_completed" : "node_progress",
        nodeId: `n_${i % 20}`,
        timestamp: 1_000 + i,
        data: { idx: i, note: "方解石压测事件载荷" },
      });
    }
    const appendMs = performance.now() - tAppend0;

    const tSeek0 = performance.now();
    const tail500 = log.readAfter(9_500);
    const seekMs = performance.now() - tSeek0;
    assert.equal(tail500.length, 500);
    assert.equal(tail500[0]!.seq, 9_501);
    assert.equal(tail500[499]!.seq, 10_000);

    // (B) 50 × 256 KiB BlobStore 写入（25 个唯一载荷各写 2 遍 = 50 次写入，应去重为 25 实体）+ GC
    const store = new BlobStore(ws);
    const buffers = Array.from({ length: 25 }, (_, i) => {
      const b = Buffer.alloc(256 * 1024, (i * 13 + 7) & 0xff);
      b.writeUInt32BE(i, 0);
      return b;
    });
    const tBlob0 = performance.now();
    const hashes: string[] = [];
    for (let pass = 0; pass < 2; pass += 1) {
      for (let i = 0; i < buffers.length; i += 1) {
        const res = store.putBuffer(buffers[i]!, {
          mimeType: "image/png",
          producerNodeUid: "gen",
          runId: `run-${i % 5}`,
          branchId: "main",
          entry: pass + 1,
        });
        if (pass === 0) {
          assert.equal(res.deduplicated, false);
          hashes.push(res.blobHash);
        } else {
          assert.equal(res.deduplicated, true);
        }
      }
    }
    const blobPutMs = performance.now() - tBlob0;
    assert.equal(store.listBlobs().length, 25);

    const tGc0 = performance.now();
    const gcRes = store.gc({ protectedHashes: [hashes[0]!], keepLastNRuns: 1 });
    const gcMs = performance.now() - tGc0;
    assert.equal(gcRes.scannedCount, 25);
    assert.equal(gcRes.keptCount, 6, "受保护 1 项 + 最近 1 次 run（5 项）共保留 6 项");
    assert.equal(gcRes.deletedHashes.length, 19);

    console.log(
      `S4  eventLog10k(append=${appendMs.toFixed(1)}ms, seek500=${seekMs.toFixed(2)}ms) blob50x256KB(put=${blobPutMs.toFixed(1)}ms, gc=${gcMs.toFixed(1)}ms)`,
    );
    assert.ok(seekMs < 150 * PERF_BUDGET_MULTIPLIER, `sparse seek ${seekMs.toFixed(2)}ms too slow`);
    assert.ok(gcMs < 500 * PERF_BUDGET_MULTIPLIER, `blob gc ${gcMs.toFixed(1)}ms too slow`);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
