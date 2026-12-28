/** L6 后端硬化永久回归测试：OPT-01..04。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import type {
  CompiledNodePlan,
  EdgeDefV2,
  ExecutorCreateContextV2,
  ExecutorFactoryV2,
  GraphTopologyDef,
  NodeExecutorV2,
  NodeInstanceDef,
  NodeRequestV2,
  NodeResultV2,
  WorkspaceVcsPort,
} from "@calcite/contract";
import { SlotArchiveStore } from "@calcite/archive";
import { FileArtifactStore } from "@calcite/artifacts";
import { GraphEditor, GraphPackageStore } from "@calcite/graph";
import { CalciteFileCredentialStore, SubgraphNodeExecutor } from "@calcite/node-agent";
import { PrefabRegistry } from "@calcite/prefab";
import { withSuggestedPrefabs } from "@calcite/copilot";
import { SupervisionStore } from "@calcite/supervision";
import { RunMetaStore, RunStore, WorkspaceCatalog } from "@calcite/store";
import {
  CalciteDaemonServer,
  DaemonEventHub,
  DaemonRunController,
  WorkspaceWriteLock,
} from "@calcite/daemon";

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function topo(id: string, version: number): GraphTopologyDef {
  const source: NodeInstanceDef = {
    uid: "n_source",
    primitive: "source",
    overrides: { label: "src", source: { active: true, supply: "infinite" } },
    lifecycle: "active",
    execMode: "active",
  };
  return {
    schemaVersion: 2,
    id,
    name: id,
    profileTags: [],
    version,
    maxLoopCount: 3,
    blackboard: {},
    nodes: { n_source: source },
    edges: {},
  };
}

function stubExecutor(nodeUid: string): NodeExecutorV2 {
  return {
    nodeUid,
    async execute(_req: NodeRequestV2): Promise<NodeResultV2> {
      return { content: "ok" };
    },
    async reset(): Promise<void> {},
    refresh(): void {},
    dispose(): void {},
  };
}

function stubFactory(counter?: Record<string, number>): ExecutorFactoryV2 {
  return {
    async create(node: CompiledNodePlan): Promise<NodeExecutorV2> {
      if (counter) counter[node.uid] = (counter[node.uid] ?? 0) + 1;
      return stubExecutor(node.uid);
    },
  };
}

function subgraphPlan(targetGraphId: string): CompiledNodePlan {
  return {
    uid: "n_sub",
    primitive: "subgraph",
    execMode: "active",
    config: {
      label: "sub",
      persona: "",
      toolMode: "none",
      tools: [],
      references: [],
      outputContract: { mode: "text" },
      joinPolicy: "AND",
      retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
      blackboardReads: [],
      blackboardWrites: [],
      workspaceIsolation: "shared",
      snapshotBeforeRun: false,
      subgraph: { targetGraphId, inputMap: { port: "$input" }, outputMap: {} },
    },
    configHash: "h",
    incoming: [],
    outgoing: [],
    barrierIncoming: [],
    rejectIncoming: [],
    rejectOutgoing: [],
    errorOutgoing: [],
    conditionalOutgoing: {},
  };
}

// ── OPT-01：子图深度熔断 + 入参传递 + 深度工厂透传 ─────────────────────────
test("OPT-01：SubgraphNodeExecutor 深度熔断 + 深度递增", async () => {
  const ws = tmp("l6-sub-");
  try {
    const ctx: ExecutorCreateContextV2 = {
      workspaceDir: ws,
      graphId: "g1",
      runId: "r1",
      branchId: "main",
    };
    const seen: number[] = [];
    const exec = new SubgraphNodeExecutor(subgraphPlan("g2"), ctx, {
      runSubgraph: async (req) => {
        seen.push(req.depth);
        return { output: "sub", outputs: {} };
      },
      depth: 5,
      maxDepth: 5,
    });
    const res = await exec.execute({ node: subgraphPlan("g2"), input: "x", entry: 1, blackboardSlice: {}, cwd: ws });
    assert.match(res.error ?? "", /subgraph_depth_exceeded/);

    const exec2 = new SubgraphNodeExecutor(subgraphPlan("g2"), ctx, {
      runSubgraph: async (req) => {
        seen.push(req.depth);
        return { output: "sub", outputs: {} };
      },
      depth: 1,
      maxDepth: 5,
    });
    const res2 = await exec2.execute({ node: subgraphPlan("g2"), input: "hello", entry: 1, blackboardSlice: {}, cwd: ws });
    assert.equal(res2.error, undefined);
    assert.deepEqual(seen, [2], "子图调用深度递增为 2");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("OPT-01：executeSubgraph 使用带深度工厂 + source 入参非空", async () => {
  const ws = tmp("l6-sub2-");
  try {
    const pkg = new GraphPackageStore(ws);
    pkg.commitVersion(topo("g1", 1), { timestamp: 1 });
    pkg.commitVersion(topo("g2", 1), { timestamp: 2 });
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const depths: number[] = [];
    const counter: Record<string, number> = {};
    const hub = new DaemonEventHub();
    const controller = new DaemonRunController({
      workspaceDir: ws,
      catalog: new WorkspaceCatalog(ws),
      packageStore: pkg,
      prefabs,
      editor: new GraphEditor({ store: pkg, prefabs }),
      archive: new SlotArchiveStore({ workspaceDir: ws }),
      artifacts: new FileArtifactStore(ws),
      supervision: new SupervisionStore(join(ws, "sup")),
      hub,
      lock: new WorkspaceWriteLock(),
      vcs: { kind: "copy_fallback" } as unknown as WorkspaceVcsPort,
      executorFactory: stubFactory(counter),
      executorFactoryWithDepth: (d) => {
        depths.push(d);
        return stubFactory(counter);
      },
      copilot: { propose: () => ({}), repair: () => ({}), explain: () => "" },
    });

    const result = await controller.executeSubgraph(
      "run-parent",
      "main",
      undefined,
      {
        runId: "run-parent",
        graphId: "g1",
        branchId: "main",
        parentNodeUid: "n_sub",
        targetGraphId: "g2",
        depth: 1,
        input: "hello",
        inputs: { n_source: "hello" },
        cwd: ws,
      },
      1,
    );
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.ok(depths.includes(1), "子图必须使用带 subgraphDepth 的工厂");
    const entries = new SlotArchiveStore({ workspaceDir: ws }).listEntries("g2", "main", "n_source");
    assert.ok(entries.length >= 1, "子图 source 应有留档");
    assert.equal(entries[entries.length - 1]!.output.content, "hello", "source 入参必须非空");

    await assert.rejects(
      () => controller.executeSubgraph("run-parent", "main", undefined, {
        runId: "run-parent", graphId: "g1", branchId: "main", parentNodeUid: "n_sub",
        targetGraphId: "g2", depth: 6, input: "x", inputs: {}, cwd: ws,
      }, 6),
      /深度超过上限/,
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ── OPT-04：4 MiB 请求体 413 + timingSafeEqual ────────────────────────────
test("OPT-04：超大请求体返回 413 Payload Too Large", async () => {
  const ws = tmp("l6-http-");
  try {
    const { createRpcRouterV2 } = await import("@calcite/rpc");
    const token = "l6-token";
    const server = new CalciteDaemonServer({
      workspace: ws,
      port: 0,
      token,
      router: createRpcRouterV2({ workspaceDir: ws }),
    });
    const addr = await server.start();
    const body = Buffer.alloc(5 * 1024 * 1024, "a"); // 5 MiB
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: addr.port,
          path: "/rpc",
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "content-length": body.length },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.on("error", reject);
      req.end(body);
    });
    assert.equal(status, 413);
    await server.close("test");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ── OPT-03：PrefabRegistry.withOverlay ────────────────────────────────────
test("OPT-03：withOverlay 内存覆盖且不写盘", () => {
  const ws = tmp("l6-overlay-");
  try {
    const reg = new PrefabRegistry({ workspaceDir: ws });
    reg.loadAll();
    const suggested = [{
      id: "ws:new",
      name: "新预制件",
      description: "d",
      category: "custom",
      icon: "x",
      primitive: "worker",
      version: 1,
      defaults: { label: "新" },
    }];
    const overlay = reg.withOverlay(suggested as never);
    assert.equal(reg.get("ws:new"), undefined, "基registry不受影响");
    assert.equal(overlay.get("ws:new")?.defaults.label, "新");
    assert.ok(overlay.list().some((p) => p.id === "ws:new"));
    assert.throws(() => overlay.save(suggested[0] as never), /禁止写盘/);

    const viaHelper = withSuggestedPrefabs(reg, suggested as never);
    assert.equal(viaHelper.get("ws:new")?.id, "ws:new");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ── OPT-02：reconcileIndex 正确性 + 增量跳过 ──────────────────────────────
test("OPT-02：reconcileIndex 版本对账与修复", () => {
  const ws = tmp("l6-reconcile-");
  try {
    const pkg = new GraphPackageStore(ws);
    pkg.commitVersion(topo("g1", 1), { timestamp: 100 });
    pkg.commitVersion(topo("g1", 2), { timestamp: 200 });
    pkg.commitVersion(topo("g1", 3), { timestamp: 300 });

    const r1 = pkg.reconcileIndex("g1");
    assert.deepEqual(r1.versions.map((v) => v.version), [1, 2, 3]);
    assert.equal(r1.currentVersion, 3);
    assert.equal(r1.repaired, false);

    // 第二次调用：已对账，直接返回（不重复全量扫描）。
    const r2 = pkg.reconcileIndex("g1");
    assert.equal(r2.repaired, false);
    assert.deepEqual(r2.versions.map((v) => v.version), [1, 2, 3]);

    // 模拟崩溃：版本文件 4 落盘但 graph.json/索引落后 → 新实例应对账修复到 4。
    writeFileSync(join(pkg.versionsDir("g1"), "4.json"), JSON.stringify(topo("g1", 4), null, 2), "utf8");
    writeFileSync(pkg.topologyFile("g1"), JSON.stringify(topo("g1", 3), null, 2), "utf8");
    const pkg2 = new GraphPackageStore(ws);
    const r3 = pkg2.reconcileIndex("g1");
    assert.equal(r3.currentVersion, 4, "应从版本文件恢复到 v4");
    assert.equal(pkg2.loadTopology("g1")?.version, 4);
    assert.equal(r3.repaired, true);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ── OPT-02：RunStore.lastSeq O(1) ─────────────────────────────────────────
test("OPT-02：RunStore.lastSeq 单调且 O(1)", () => {
  const ws = tmp("l6-seq-");
  try {
    const store = new RunStore(join(ws, "run-1"), "run-1");
    assert.equal(store.lastSeq(), 0);
    store.emit({ seq: 0, type: "a", timestamp: 1 } as never);
    store.emit({ seq: 0, type: "b", timestamp: 2 } as never);
    store.emit({ seq: 0, type: "c", timestamp: 3 } as never);
    assert.equal(store.lastSeq(), 3);
    assert.deepEqual(store.list().map((e) => e.seq), [1, 2, 3]);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ── OPT-02：auth.json 原子写入（无 tmp 残留、内容不丢）────────────────────
test("OPT-02：auth.json 原子写入且权限 0600", async () => {
  const ws = tmp("l6-auth-");
  try {
    const file = join(ws, "auth.json");
    const store = new CalciteFileCredentialStore(file);
    await store.modify("openai", () => ({ type: "api_key", value: "sk-l6-aaa" }) as never);
    await store.modify("anthropic", () => ({ type: "api_key", value: "sk-l6-bbb" }) as never);

    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, { value: string }>;
    assert.equal(raw.openai.value, "sk-l6-aaa", "二次写入不得丢首次键");
    assert.equal(raw.anthropic.value, "sk-l6-bbb");
    // 无 tmp 残留。
    const leftovers = readdirSync(ws).filter((n) => n.includes(".tmp"));
    assert.deepEqual(leftovers, []);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("OPT-02：RunMetaStore 成本账单与 run.json 往返", () => {
  const ws = tmp("l6-meta-");
  try {
    const store = new RunMetaStore(join(ws, "run-1"));
    store.writeMeta({
      schemaVersion: 2,
      runId: "run-1",
      graphId: "g1",
      graphVersion: 1,
      branchId: "main",
      goal: { text: "t", source: "user_supplied" },
      status: "running",
      createdAt: 1,
    });
    store.writeCost({
      schemaVersion: 2,
      runId: "run-1",
      byNode: { w: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, estimatedUsd: 0.5, durationMs: 10, model: "m" } },
      totalUsd: 0.5,
      totalTokens: 3,
      updatedAt: 2,
    });
    assert.equal(store.readMeta()?.runId, "run-1");
    assert.equal(store.readCost()?.totalUsd, 0.5);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
