/** 运行时集成测试：Barrier / 可选边 / REJECT 循环 / 纯节点 / 失败 / 恢复。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GraphDef, NodeDef } from "@calcite/contract";
import { MessageFlowRuntime } from "@calcite/runtime";
import { RunStore } from "@calcite/store";
import { FileArtifactStore } from "@calcite/artifacts";
import { scriptFactory, type Script } from "../support/helpers.ts";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "calcite-rt-"));
}

function node(id: string, kind: NodeDef["kind"], extra: Partial<NodeDef> = {}): NodeDef {
  return { id, kind, persona: "", ...extra };
}

async function run(graph: GraphDef, script: Script, workspace: string, opts: { resume?: boolean; runId?: string } = {}) {
  const runId = opts.runId ?? "run-test";
  const store = new RunStore(join(workspace, "runs", runId));
  const rt = new MessageFlowRuntime({
    graph,
    store,
    runId,
    resume: opts.resume,
    artifacts: new FileArtifactStore(join(workspace, "artifacts")),
    createExecutor: scriptFactory(script),
  });
  const report = await rt.run();
  return { report, store, rt };
}

test("线性图：white→engineer→black，产物正确", async () => {
  const ws = tmp();
  const g: GraphDef = {
    id: "linear",
    maxLoopCount: 2,
    nodes: {
      s: node("s", "white", { white: { defaultContent: "任务" } }),
      w: node("w", "engineer"),
      b: node("b", "black", { black: { outputPath: "o.txt" } }),
    },
    edges: {
      e1: { id: "e1", from: "s", to: "w", required: true },
      e2: { id: "e2", from: "w", to: "b", required: true },
    },
  };
  const { report } = await run(g, async (id, req) => ({ content: id === "w" ? `做了：${req.input}` : req.input }), ws);
  assert.equal(report.status, "completed");
  assert.equal(report.outputs["b"], "做了：任务");
  assert.ok(report.events.some((e) => e.type === "artifact_written"));
  rmSync(ws, { recursive: true, force: true });
});

test("Barrier：两个 required 入边都到齐才开工", async () => {
  const ws = tmp();
  const g: GraphDef = {
    id: "barrier",
    nodes: {
      a: node("a", "white", { white: { defaultContent: "A" } }),
      b: node("b", "white", { white: { defaultContent: "B" } }),
      m: node("m", "engineer"),
    },
    edges: {
      e1: { id: "e1", from: "a", to: "m", required: true },
      e2: { id: "e2", from: "b", to: "m", required: true },
    },
  };
  const seen: string[] = [];
  const { report } = await run(g, async (id, req) => {
    if (id === "m") seen.push(req.input);
    return { content: req.input };
  }, ws);
  assert.equal(report.status, "completed");
  assert.equal(seen.length, 1, "Barrier 节点只应开工一次");
  assert.ok(seen[0].includes("A") && seen[0].includes("B"), "输入应同时含两个上游");
  rmSync(ws, { recursive: true, force: true });
});

test("可选边不阻塞：optional 缺失仍开工", async () => {
  const ws = tmp();
  const g: GraphDef = {
    id: "optional",
    nodes: {
      a: node("a", "white", { white: { defaultContent: "A" } }),
      m: node("m", "engineer"),
    },
    edges: {
      e1: { id: "e1", from: "a", to: "m", required: true },
      e2: { id: "e2", from: "a", to: "m", required: false, enabled: false }, // 永不到来
    },
  };
  let ran = false;
  const { report } = await run(g, async (id, req) => {
    if (id === "m") ran = true;
    return { content: req.input };
  }, ws);
  assert.equal(report.status, "completed");
  assert.ok(ran, "可选边缺失不应阻塞");
  rmSync(ws, { recursive: true, force: true });
});

test("REJECT 回流：同一会话返工，产物为返工后内容", async () => {
  const ws = tmp();
  const g: GraphDef = {
    id: "reject",
    maxLoopCount: 3,
    nodes: {
      s: node("s", "white", { white: { defaultContent: "写一句" } }),
      w: node("w", "engineer"),
      i: node("i", "inspector"),
      b: node("b", "black", { black: { outputPath: "r.txt" } }),
    },
    edges: {
      e1: { id: "e1", from: "s", to: "w", required: true },
      e2: { id: "e2", from: "w", to: "i", required: true },
      e3: { id: "e3", from: "i", to: "w", required: true, annotation: "reject" },
      e4: { id: "e4", from: "i", to: "b", required: true },
    },
  };
  const { report } = await run(g, async (id, req) => {
    if (id === "w") return { content: req.entry === 1 ? "初稿" : `二稿(${req.rejectReason ?? ""})` };
    if (id === "i") {
      return req.entry === 1
        ? { content: "退回", verdict: "REJECT", reason: "不合格" }
        : { content: "通过", verdict: "PASS" };
    }
    return { content: req.input };
  }, ws);
  assert.equal(report.status, "completed");
  assert.equal(report.loops["i"], 1);
  assert.ok(report.outputs["b"].startsWith("二稿"), "产物应为返工后的内容");
  rmSync(ws, { recursive: true, force: true });
});

test("循环上限：超限显式 FAILED", async () => {
  const ws = tmp();
  const g: GraphDef = {
    id: "loop",
    maxLoopCount: 2,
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
  const { report } = await run(g, async (id) => {
    if (id === "i") return { content: "退", verdict: "REJECT", reason: "永远不合格" };
    return { content: "稿" };
  }, ws);
  assert.equal(report.status, "failed");
  assert.equal(report.loops["i"], 2);
  rmSync(ws, { recursive: true, force: true });
});

test("纯节点：white/black 不创建执行器", async () => {
  const ws = tmp();
  const g: GraphDef = {
    id: "pure",
    nodes: {
      s: node("s", "white", { white: { defaultContent: "x" } }),
      b: node("b", "black", { black: { outputPath: "x.txt" } }),
    },
    edges: { e1: { id: "e1", from: "s", to: "b", required: true } },
  };
  const created: string[] = [];
  const rt = new MessageFlowRuntime({
    graph: g,
    artifacts: new FileArtifactStore(join(ws, "artifacts")),
    createExecutor: async (n, _hooks) => {
      created.push(n.id);
      return scriptFactory(async () => ({ content: "" }))(n, _hooks);
    },
  });
  const report = await rt.run();
  assert.equal(report.status, "completed");
  assert.deepEqual(created, [], "white/black 不应有执行器");
  rmSync(ws, { recursive: true, force: true });
});

test("执行器报错 → failed", async () => {
  const ws = tmp();
  const g: GraphDef = {
    id: "fail",
    nodes: {
      s: node("s", "white", { white: { defaultContent: "x" } }),
      w: node("w", "engineer"),
    },
    edges: { e1: { id: "e1", from: "s", to: "w", required: true } },
  };
  const { report } = await run(g, async () => ({ content: "", error: "boom" }), ws);
  assert.equal(report.status, "failed");
  assert.ok(report.events.some((e) => e.type === "node_failed"));
  rmSync(ws, { recursive: true, force: true });
});

test("恢复：从检查点续跑", async () => {
  const ws = tmp();
  const runId = "run-recover";
  const g: GraphDef = {
    id: "recover",
    maxLoopCount: 3,
    nodes: {
      s: node("s", "white", { white: { defaultContent: "x" } }),
      w: node("w", "engineer"),
      i: node("i", "inspector"),
    },
    edges: {
      e1: { id: "e1", from: "s", to: "w", required: true },
      e2: { id: "e2", from: "w", to: "i", required: true },
    },
  };
  // 手工写一份「崩溃前」检查点：s、w 完成，i 待跑
  const seed = new RunStore(join(ws, "runs", runId));
  seed.checkpoint(
    {
      status: "running",
      nodeState: {
        s: { state: "complete", entry: 1, rejectCount: 0, pending: {}, forceReady: false },
        w: { state: "complete", entry: 1, rejectCount: 0, pending: {}, forceReady: false },
        i: { state: "idle", entry: 0, rejectCount: 0, pending: { e2: "上游产出" }, forceReady: false },
      },
      loops: { s: 0, w: 0, i: 0 },
      outputs: {},
    },
    5,
  );

  const { report } = await run(g, async (id, req) => {
    if (id === "i") return { content: "通过", verdict: "PASS" };
    return { content: req.input };
  }, ws, { resume: true, runId });

  assert.equal(report.status, "completed");
  assert.ok(report.events.some((e) => e.type === "run_resumed"));
  rmSync(ws, { recursive: true, force: true });
});
