/**
 * 回归测试：来自两轮交叉审查的 P0/P1 缺陷，逐条钉死。
 * 每条都标注来源编号，便于回溯。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArtifactResult, ArtifactStore, GraphDef, NodeDef } from "@calcite/contract";
import { MessageFlowRuntime, resolveExplicitLimits } from "@calcite/runtime";
import { diagnoseGraph } from "@calcite/graph";
import { WorkspaceRunCatalog } from "@calcite/rpc";
import { resolveWithin } from "@calcite/contract";
import { RunStore } from "@calcite/store";
import { FileArtifactStore } from "@calcite/artifacts";
import { scriptFactory, type Script } from "../support/helpers.ts";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "calcite-reg-"));
}
function node(id: string, kind: NodeDef["kind"], extra: Partial<NodeDef> = {}): NodeDef {
  return { id, kind, persona: "", ...extra };
}
const arts = (ws: string) => new FileArtifactStore(join(ws, "artifacts"));
const pass = { content: "ok", verdict: "PASS" as const };

/** S1：inspector 漏交判定 → 不允许静默 PASS，必须 REJECT 并耗尽循环后 failed。 */
test("S1 inspector 未提交判定 → 不静默放行", async () => {
  const ws = tmp();
  const g: GraphDef = {
    id: "s1",
    maxLoopCount: 2,
    nodes: {
      s: node("s", "white", { white: { defaultContent: "x" } }),
      i: node("i", "inspector"),
    },
    edges: {
      e1: { id: "e1", from: "s", to: "i", required: true },
      e2: { id: "e2", from: "i", to: "s", required: true, annotation: "reject" },
    },
  };
  const script: Script = async () => ({ content: "我看看" }); // 从不调用判定工具
  const rt = new MessageFlowRuntime({ graph: g, createExecutor: scriptFactory(script) });
  const report = await rt.run();
  assert.equal(report.status, "failed", "漏交判定必须最终失败");
  assert.ok(report.events.some((e) => e.type === "node_rejected"));
  rmSync(ws, { recursive: true, force: true });
});

/** P0#1：inspector 有多个 required 入边时，REJECT 后其余入边必须保留，不能整跑 blocked。 */
test("P0-1 多 required 入边的 inspector：REJECT 后重跑不 blocked", async () => {
  const ws = tmp();
  const g: GraphDef = {
    id: "p0-1",
    maxLoopCount: 3,
    nodes: {
      s: node("s", "white", { white: { defaultContent: "x" } }),
      a: node("a", "engineer"),
      b: node("b", "engineer"),
      i: node("i", "inspector"),
      z: node("z", "black", { black: { outputPath: "o.txt" } }),
    },
    edges: {
      e1: { id: "e1", from: "s", to: "a", required: true },
      e2: { id: "e2", from: "s", to: "b", required: true },
      e3: { id: "e3", from: "a", to: "i", required: true },
      e4: { id: "e4", from: "b", to: "i", required: true },
      e5: { id: "e5", from: "i", to: "a", required: true, annotation: "reject" },
      e6: { id: "e6", from: "i", to: "z", required: true },
    },
  };
  const script: Script = async (id, req) => {
    if (id === "a") return { content: req.entry === 1 ? "稿A1" : "稿A2" };
    if (id === "b") return { content: "稿B" };
    if (id === "i") {
      return req.entry === 1 ? { content: "退", verdict: "REJECT", reason: "A 不合格" } : pass;
    }
    return { content: req.input };
  };
  const rt = new MessageFlowRuntime({ graph: g, artifacts: arts(ws), createExecutor: scriptFactory(script) });
  const report = await rt.run();
  assert.equal(report.status, "completed", `不应 blocked：${JSON.stringify(report.events.slice(-4))}`);
  assert.ok(report.outputs["z"].includes("稿A2"));
  rmSync(ws, { recursive: true, force: true });
});

/** S2/#2：fanout 在 maxConcurrent=1/2 下也不能丢工人。 */
test("S2 fanout + maxConcurrent 限制：工人一个都不能丢", async () => {
  const ws = tmp();
  const g: GraphDef = {
    id: "s2",
    nodes: {
      s: node("s", "white", { white: { defaultContent: "x" } }),
      p: node("p", "planner", {
        planner: { tool: "submit_plan" },
        fanout: { worker: { kind: "engineer", persona: "w" } },
      }),
      z: node("z", "black", { black: { outputPath: "o.txt" } }),
    },
    edges: {
      e1: { id: "e1", from: "s", to: "p", required: true },
      e2: { id: "e2", from: "p", to: "z", required: true },
    },
  };
  for (const limit of [1, 2, 3]) {
    const script: Script = async (id, req) => {
      if (id === "p") return { content: "", plan: ["a", "b", "c"] };
      if (id.startsWith("p#")) return { content: req.input };
      return { content: req.input };
    };
    const rt = new MessageFlowRuntime({
      graph: g,
      limits: { maxConcurrent: limit },
      artifacts: arts(ws),
      createExecutor: scriptFactory(script),
    });
    const report = await rt.run();
    assert.equal(report.status, "completed", `limit=${limit} 应完成`);
    assert.equal(report.events.filter((e) => e.type === "fanout_worker_completed").length, 3, `limit=${limit} 三个工人都要完成`);
    assert.equal(report.outputs["z"], "a\nb\nc");
  }
  rmSync(ws, { recursive: true, force: true });
});

/** S3/#4：恢复必须保留 forceReady，否则回流目标永不开工。 */
test("S3 恢复保留 forceReady：回流现场可续跑", async () => {
  const ws = tmp();
  const runId = "run-fr";
  const g: GraphDef = {
    id: "s3",
    maxLoopCount: 3,
    nodes: {
      s: node("s", "white", { white: { defaultContent: "x" } }),
      w: node("w", "engineer"),
      i: node("i", "inspector"),
    },
    edges: {
      e1: { id: "e1", from: "s", to: "w", required: true },
      e2: { id: "e2", from: "w", to: "i", required: true },
      e3: { id: "e3", from: "i", to: "w", required: true, annotation: "reject" },
    },
  };
  // 种子：w 已被回流（forceReady），i 空闲等待 w 的重交付
  const seed = new RunStore(join(ws, "runs", runId));
  seed.checkpoint(
    {
      status: "running",
      nodeState: {
        s: { state: "complete", entry: 1, rejectCount: 0, pending: {}, forceReady: false },
        w: { state: "idle", entry: 1, rejectCount: 0, pending: { e3: "[验收意见] 不合格" }, forceReady: true },
        i: { state: "idle", entry: 1, rejectCount: 1, pending: {}, forceReady: false },
      },
      loops: { s: 0, w: 0, i: 1 },
      outputs: {},
    },
    9,
  );
  const script: Script = async (id, req) => {
    if (id === "w") return { content: `稿${req.entry}` };
    if (id === "i") return pass;
    return { content: req.input };
  };
  const rt = new MessageFlowRuntime({
    graph: g,
    runId,
    resume: true,
    store: seed,
    createExecutor: scriptFactory(script),
  });
  const report = await rt.run();
  assert.equal(report.status, "completed", `forceReady 丢失会 blocked：${JSON.stringify(report.events)}`);
  rmSync(ws, { recursive: true, force: true });
});

/** #3：恢复必须保留 failed，不能被翻成 completed。 */
test("P0-3 恢复保留 failed 状态", async () => {
  const ws = tmp();
  const runId = "run-failed";
  const g: GraphDef = {
    id: "p0-3",
    nodes: {
      s: node("s", "white", { white: { defaultContent: "x" } }),
      w: node("w", "engineer"),
    },
    edges: { e1: { id: "e1", from: "s", to: "w", required: true } },
  };
  const seed = new RunStore(join(ws, "runs", runId));
  seed.checkpoint(
    {
      status: "failed",
      nodeState: {
        s: { state: "complete", entry: 1, rejectCount: 0, pending: {}, forceReady: false },
        w: { state: "failed", entry: 1, rejectCount: 0, pending: {}, forceReady: false },
      },
      loops: {},
      outputs: {},
    },
    4,
  );
  const rt = new MessageFlowRuntime({
    graph: g,
    runId,
    resume: true,
    store: seed,
    createExecutor: scriptFactory(async () => ({ content: "" })),
  });
  const report = await rt.run();
  assert.equal(report.status, "failed", "failed 不得被改写为 completed");
  rmSync(ws, { recursive: true, force: true });
});

/** S4/#5：图级 maxLoopCount 必须高于默认、低于显式覆盖。 */
test("S4 图级 maxLoopCount 不被默认值静默覆盖", async () => {
  const ws = tmp();
  const g: GraphDef = {
    id: "s4",
    maxLoopCount: 1,
    nodes: {
      s: node("s", "white", { white: { defaultContent: "x" } }),
      w: node("w", "engineer"),
      i: node("i", "inspector"),
    },
    edges: {
      e1: { id: "e1", from: "s", to: "w", required: true },
      e2: { id: "e2", from: "w", to: "i", required: true },
      e3: { id: "e3", from: "i", to: "w", required: true, annotation: "reject" },
    },
  };
  const alwaysReject: Script = async (id) => {
    if (id === "i") return { content: "退", verdict: "REJECT", reason: "永远不合格" };
    return { content: "稿" };
  };
  const noOverride = new MessageFlowRuntime({ graph: g, createExecutor: scriptFactory(alwaysReject) });
  assert.equal((await noOverride.run()).loops["i"], 1, "图写 1 就应只 REJECT 1 次");

  const overridden = new MessageFlowRuntime({
    graph: g,
    limits: { maxLoopCount: 2 },
    createExecutor: scriptFactory(alwaysReject),
  });
  assert.equal((await overridden.run()).loops["i"], 2, "显式覆盖应为 2");
  rmSync(ws, { recursive: true, force: true });
});

/** S7：已完成节点不得被迟到的 deliver 重触发（黑汇只写一次）。 */
test("S7 deliver 不重触发已完成节点", async () => {
  const ws = tmp();
  const g: GraphDef = {
    id: "s7",
    nodes: {
      s: node("s", "white", { white: { defaultContent: "x" } }),
      a: node("a", "engineer"),
      x: node("x", "engineer"),
      y: node("y", "engineer"),
      z: node("z", "black", { black: { outputPath: "o.txt" } }),
    },
    edges: {
      e1: { id: "e1", from: "s", to: "a", required: true },
      e2: { id: "e2", from: "a", to: "z", required: true },
      e3: { id: "e3", from: "a", to: "x", required: true },
      e4: { id: "e4", from: "x", to: "y", required: true },
      e5: { id: "e5", from: "y", to: "z", required: false },
    },
  };
  let writes = 0;
  const counting: ArtifactStore = {
    async write(w): Promise<ArtifactResult> { writes++; return { ok: true, path: w.path, version: writes }; },
    async read() { return undefined; },
  };
  const script: Script = async (id, req) => ({ content: `${id}:${req.entry}` });
  const rt = new MessageFlowRuntime({ graph: g, artifacts: counting, createExecutor: scriptFactory(script) });
  const report = await rt.run();
  assert.equal(report.status, "completed");
  const zStarts = report.events.filter((e) => e.type === "node_started" && e.nodeId === "z").length;
  assert.equal(zStarts, 1, "黑汇只应执行一次");
  assert.equal(writes, 1, "产物只应写一次");
  rmSync(ws, { recursive: true, force: true });
});

/** M1：回流输入必须带被验收的产出。 */
test("M1 回流输入携带被验收产出", async () => {
  const ws = tmp();
  const g: GraphDef = {
    id: "m1",
    maxLoopCount: 3,
    nodes: {
      s: node("s", "white", { white: { defaultContent: "x" } }),
      w: node("w", "engineer"),
      i: node("i", "inspector"),
    },
    edges: {
      e1: { id: "e1", from: "s", to: "w", required: true },
      e2: { id: "e2", from: "w", to: "i", required: true },
      e3: { id: "e3", from: "i", to: "w", required: true, annotation: "reject" },
    },
  };
  const seen: string[] = [];
  const script: Script = async (id, req) => {
    if (id === "w") {
      if (req.entry === 2) seen.push(req.input);
      return { content: req.entry === 1 ? "初稿" : "二稿" };
    }
    if (id === "i") return req.entry === 1 ? { content: "退", verdict: "REJECT", reason: "不行" } : pass;
    return { content: req.input };
  };
  const rt = new MessageFlowRuntime({ graph: g, createExecutor: scriptFactory(script) });
  await rt.run();
  assert.ok(seen[0]?.includes("初稿"), "回流输入应含被验收的产出");
  assert.ok(seen[0]?.includes("不行"), "回流输入应含验收意见");
  rmSync(ws, { recursive: true, force: true });
});

/** M7：执行器抛异常 → 节点 failed，而不是整个 run() reject。 */
test("M7 执行器抛异常被 containment", async () => {
  const ws = tmp();
  const g: GraphDef = {
    id: "m7",
    nodes: {
      s: node("s", "white", { white: { defaultContent: "x" } }),
      w: node("w", "engineer"),
    },
    edges: { e1: { id: "e1", from: "s", to: "w", required: true } },
  };
  const rt = new MessageFlowRuntime({
    graph: g,
    createExecutor: async (node) => ({
      nodeId: node.id,
      async execute() { throw new Error("执行器炸了"); },
      async reset() {},
      refresh() {},
      dispose() {},
    }),
  });
  const report = await rt.run();
  assert.equal(report.status, "failed");
  assert.ok(report.events.some((e) => e.type === "node_failed"));
  rmSync(ws, { recursive: true, force: true });
});

/** S6：产物写失败必须 failed，不能静默 completed。 */
test("S6 产物写失败 → failed", async () => {
  const ws = tmp();
  const g: GraphDef = {
    id: "s6",
    nodes: {
      s: node("s", "white", { white: { defaultContent: "x" } }),
      z: node("z", "black", { black: { outputPath: "o.txt" } }),
    },
    edges: { e1: { id: "e1", from: "s", to: "z", required: true } },
  };
  const badStore: ArtifactStore = {
    async write(): Promise<ArtifactResult> { return { ok: false, path: "o.txt", version: 0, error: "disk full" }; },
    async read() { return undefined; },
  };
  const rt = new MessageFlowRuntime({ graph: g, artifacts: badStore, createExecutor: scriptFactory(async () => ({ content: "" })) });
  const report = await rt.run();
  assert.equal(report.status, "failed");
  rmSync(ws, { recursive: true, force: true });
});

/** M4：white.active/supply/quota 语义。 */
test("M4 white 主动/被动/配额", async () => {
  const ws = tmp();
  // 被动：无上游输入则不供应，但整跑不失败
  const g: GraphDef = {
    id: "m4",
    nodes: {
      w: node("w", "white", { white: { active: false, defaultContent: "不该出现" } }),
      z: node("z", "black", { black: { outputPath: "o.txt" } }),
    },
    edges: { e1: { id: "e1", from: "w", to: "z", required: true } },
  };
  const rt = new MessageFlowRuntime({ graph: g, artifacts: arts(ws), createExecutor: scriptFactory(async () => ({ content: "" })) });
  const report = await rt.run();
  assert.equal(report.status, "blocked", "被动无输入 → 下游不开工（blocked，不是伪造产物）");
  rmSync(ws, { recursive: true, force: true });
});

/** M8：禁用的 reject 边不得作为回流目标。 */
test("M8 禁用的 reject 边不被用作回流目标", async () => {
  const ws = tmp();
  const g: GraphDef = {
    id: "m8",
    maxLoopCount: 2,
    nodes: {
      s: node("s", "white", { white: { defaultContent: "x" } }),
      w: node("w", "engineer"),
      i: node("i", "inspector"),
    },
    edges: {
      e1: { id: "e1", from: "s", to: "w", required: true },
      e2: { id: "e2", from: "w", to: "i", required: true },
      e3: { id: "e3", from: "i", to: "w", required: true, annotation: "reject", enabled: false },
    },
  };
  const script: Script = async (id) => (id === "i" ? { content: "退", verdict: "REJECT", reason: "x" } : { content: "稿" });
  const rt = new MessageFlowRuntime({ graph: g, createExecutor: scriptFactory(script) });
  const report = await rt.run();
  assert.equal(report.status, "failed");
  assert.ok(report.events.some((e) => e.type === "node_failed" && /reject 边/.test(String(e.data?.reason))));
  rmSync(ws, { recursive: true, force: true });
});

/** M9：多条可用 reject 边都要回流。 */
test("M9 多条 reject 边都回流", async () => {
  const ws = tmp();
  const g: GraphDef = {
    id: "m9",
    maxLoopCount: 3,
    nodes: {
      s: node("s", "white", { white: { defaultContent: "x" } }),
      a: node("a", "engineer"),
      b: node("b", "engineer"),
      i: node("i", "inspector"),
    },
    edges: {
      e1: { id: "e1", from: "s", to: "a", required: true },
      e2: { id: "e2", from: "s", to: "b", required: true },
      e3: { id: "e3", from: "a", to: "i", required: true },
      e4: { id: "e4", from: "b", to: "i", required: true },
      r1: { id: "r1", from: "i", to: "a", required: true, annotation: "reject" },
      r2: { id: "r2", from: "i", to: "b", required: true, annotation: "reject" },
    },
  };
  const entries: Record<string, number> = {};
  const script: Script = async (id, req) => {
    if (id === "i") return req.entry === 1 ? { content: "退", verdict: "REJECT", reason: "都要改" } : pass;
    entries[id] = req.entry;
    return { content: `${id}稿` };
  };
  const rt = new MessageFlowRuntime({ graph: g, createExecutor: scriptFactory(script) });
  const report = await rt.run();
  assert.equal(report.status, "completed");
  assert.equal(entries["a"], 2, "a 应被回流一次");
  assert.equal(entries["b"], 2, "b 应被回流一次");
  rmSync(ws, { recursive: true, force: true });
});

/** S5：路径穿越一律拒绝。 */
test("S5 路径穿越被拒", () => {
  const ws = tmp();
  const artifacts = new FileArtifactStore(join(ws, "artifacts"));
  return (async () => {
    await assert.rejects(() => artifacts.write({ path: "../evil.txt", content: "x" }));
    await assert.rejects(() => artifacts.write({ path: "/etc/evil.txt", content: "x" }));
    await assert.rejects(() => artifacts.read("../evil.txt"));
    rmSync(ws, { recursive: true, force: true });
  })();
});

/** N1+N3：回流输入：原始任务 + 单层验收意见前缀。 */
test("N1/N3 回流输入含原始任务且只有一个 [验收意见] 前缀", async () => {
  const ws = tmp();
  const g: GraphDef = {
    id: "n1",
    maxLoopCount: 3,
    nodes: {
      s: node("s", "white", { white: { defaultContent: "原始任务文本" } }),
      w: node("w", "engineer"),
      i: node("i", "inspector"),
    },
    edges: {
      e1: { id: "e1", from: "s", to: "w", required: true },
      e2: { id: "e2", from: "w", to: "i", required: true },
      e3: { id: "e3", from: "i", to: "w", required: true, annotation: "reject" },
    },
  };
  const seen: string[] = [];
  const script: Script = async (id, req) => {
    if (id === "w") {
      if (req.entry === 2) seen.push(req.input);
      return { content: "稿" };
    }
    if (id === "i") return req.entry === 1 ? { content: "退", verdict: "REJECT", reason: "不合格" } : pass;
    return { content: req.input };
  };
  const rt = new MessageFlowRuntime({ graph: g, artifacts: arts(ws), createExecutor: scriptFactory(script) });
  await rt.run();
  const input = seen[0] ?? "";
  assert.ok(input.includes("[原始任务]"), "应含原始任务");
  assert.ok(input.includes("原始任务文本"));
  assert.equal((input.match(/\[验收意见\]/g) ?? []).length, 1, "前缀只能有一层");
  rmSync(ws, { recursive: true, force: true });
});

/** N2：无 fanout 的 planner 缺 plan 也不得静默放行。 */
test("N2 planner 未提交清单 → failed（不论是否 fanout）", async () => {
  const ws = tmp();
  const g: GraphDef = {
    id: "n2",
    nodes: {
      s: node("s", "white", { white: { defaultContent: "x" } }),
      p: node("p", "planner", { planner: { tool: "submit_plan" } }),
    },
    edges: { e1: { id: "e1", from: "s", to: "p", required: true } },
  };
  const script: Script = async () => ({ content: "我没调工具" });
  const rt = new MessageFlowRuntime({ graph: g, createExecutor: scriptFactory(script) });
  const report = await rt.run();
  assert.equal(report.status, "failed");
  assert.ok(report.events.some((e) => e.type === "node_failed" && /submit_plan/.test(String(e.data?.error))));
  rmSync(ws, { recursive: true, force: true });
});

/** N4/R5：非法 env 不得覆盖图级 maxLoopCount。 */
test("N4 非法 env 被忽略（图级值获胜）", () => {
  assert.deepEqual(resolveExplicitLimits({ CALCITE_MAX_LOOP: "abc" }), {});
  assert.deepEqual(resolveExplicitLimits({ CALCITE_MAX_LOOP: "0.5" }), {});
  assert.deepEqual(resolveExplicitLimits({ CALCITE_MAX_LOOP: "3" }), { maxLoopCount: 3 });
});

/** N5：禁用的 reject 边不参与「起点必须 inspector」诊断。 */
test("N5 禁用 reject 边不误报", () => {
  const g: GraphDef = {
    id: "n5",
    nodes: {
      a: { id: "a", kind: "white", persona: "", white: { defaultContent: "x" } },
      b: { id: "b", kind: "engineer", persona: "" },
    },
    edges: { e1: { id: "e1", from: "a", to: "b", required: true, annotation: "reject", enabled: false } },
  };
  assert.ok(!diagnoseGraph(g).some((d) => d.code === "reject_from_non_inspector"));
});

/** N8：RunCatalog.list 遇单个损坏 run 不整体抛错。 */
test("N8 列表跳过损坏 run", async () => {
  const ws = tmp();
  const { mkdirSync, writeFileSync } = await import("node:fs");
  mkdirSync(join(ws, "runs", "good"), { recursive: true });
  mkdirSync(join(ws, "runs", "bad"), { recursive: true });
  writeFileSync(join(ws, "runs", "bad", "state.json"), "{not json", "utf8");
  const cat = new WorkspaceRunCatalog(ws);
  const list = cat.list();
  assert.ok(list.some((r) => r.runId === "bad" && r.status === "corrupt"));
  assert.throws(() => cat.status("bad"), "单点查询仍应如实报错");
  rmSync(ws, { recursive: true, force: true });
});

/** N9：black 声明了产物路径却没配 ArtifactStore → failed（不静默）。 */
test("N9 black 无 ArtifactStore → failed", async () => {
  const ws = tmp();
  const g: GraphDef = {
    id: "n9",
    nodes: {
      s: node("s", "white", { white: { defaultContent: "x" } }),
      z: node("z", "black", { black: { outputPath: "o.txt" } }),
    },
    edges: { e1: { id: "e1", from: "s", to: "z", required: true } },
  };
  const rt = new MessageFlowRuntime({ graph: g, createExecutor: scriptFactory(async () => ({ content: "" })) });
  const report = await rt.run();
  assert.equal(report.status, "failed");
  rmSync(ws, { recursive: true, force: true });
});

/** R3/R4：runId 与 session.path 的路径安全。 */
test("R3/R4 路径安全", async () => {
  const ws = tmp();
  assert.throws(() => new RunStore(join(ws, "runs", "../../evil"), "../../evil"));
  assert.throws(() => resolveWithin(ws, "../../escape"));
  assert.throws(() => resolveWithin(ws, "/etc/escape"));
  assert.equal(resolveWithin(ws, "sub/dir"), join(ws, "sub/dir"));
  rmSync(ws, { recursive: true, force: true });
});

/** R6：旧检查点缺 forceReady → 明确报错，不静默 blocked。 */
test("R6 旧检查点缺 forceReady 报错", async () => {
  const ws = tmp();
  const runId = "run-old";
  const g: GraphDef = {
    id: "r6",
    nodes: { s: node("s", "white", { white: { defaultContent: "x" } }), w: node("w", "engineer") },
    edges: { e1: { id: "e1", from: "s", to: "w", required: true } },
  };
  const store = new RunStore(join(ws, "runs", runId), runId);
  mkdirSync(join(ws, "runs", runId), { recursive: true });
  writeFileSync(
    join(ws, "runs", runId, "state.json"),
    JSON.stringify({ seq: 1, timestamp: 1, state: { status: "running", nodeState: { s: { state: "complete", entry: 1, rejectCount: 0, pending: {} } }, loops: {}, outputs: {} } }),
    "utf8",
  );
  const rt = new MessageFlowRuntime({ graph: g, runId, resume: true, store, createExecutor: scriptFactory(async () => ({ content: "" })) });
  await assert.rejects(() => rt.run(), /forceReady/);
  rmSync(ws, { recursive: true, force: true });
});

/** M12：损坏的检查点/索引必须报错，不静默。 */
test("M12 损坏检查点报错", () => {
  const ws = tmp();
  const store = new RunStore(join(ws, "runs", "r"));
  writeFileSync(join(ws, "runs", "r", "state.json"), "{not json", "utf8");
  assert.throws(() => store.latestCheckpoint());
  rmSync(ws, { recursive: true, force: true });
});
