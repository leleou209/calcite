/** 动态图拓扑 fan-out 集成测试。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GraphDef, NodePlan } from "@calcite/contract";
import { MessageFlowRuntime } from "@calcite/runtime";
import { FileArtifactStore } from "@calcite/artifacts";
import { scriptFactory, type Script } from "../support/helpers.ts";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "calcite-fo-"));
}

function fanoutGraph(join: "newline" | "json" = "newline"): GraphDef {
  return {
    id: "fanout",
    nodes: {
      s: { id: "s", kind: "white", persona: "", white: { defaultContent: "目标" } },
      p: {
        id: "p",
        kind: "planner",
        persona: "规划器",
        tools: ["submit_plan"],
        fanout: { worker: { kind: "engineer", persona: "工人", tools: ["read"] }, join },
      },
      sink: { id: "sink", kind: "black", persona: "", black: { outputPath: "o.txt" } },
    },
    edges: {
      e1: { id: "e1", from: "s", to: "p", required: true },
      e2: { id: "e2", from: "p", to: "sink", required: true },
    },
  };
}

test("fan-out：清单展开成 N 个工人，按序汇聚下游", async () => {
  const ws = tmp();
  const plans: NodePlan[] = [];
  const script: Script = async (id, req) => {
    if (id === "p") return { content: "", plan: ["甲", "乙", "丙"] };
    if (id.startsWith("p#")) return { content: `w:${req.input}` };
    return { content: req.input };
  };
  const rt = new MessageFlowRuntime({
    graph: fanoutGraph(),
    createExecutor: async (node, hooks) => {
      plans.push(node);
      return scriptFactory(script)(node, hooks);
    },
    artifacts: new FileArtifactStore(join(ws, "artifacts")),
  });
  const report = await rt.run();

  assert.equal(report.status, "completed");
  assert.ok(report.events.some((e) => e.type === "fanout_expanded" && (e.data?.workers as number) === 3));
  assert.equal(report.events.filter((e) => e.type === "fanout_worker_completed").length, 3);
  assert.equal(report.outputs["sink"], "w:甲\nw:乙\nw:丙", "按清单顺序汇聚");
  const workerIds = plans.filter((p) => p.id.startsWith("p#")).map((p) => p.id).sort();
  assert.deepEqual(workerIds, ["p#0", "p#1", "p#2"]);
  rmSync(ws, { recursive: true, force: true });
});

test("fan-out：join=json 时输出 JSON 数组", async () => {
  const ws = tmp();
  const script: Script = async (id, req) => {
    if (id === "p") return { content: "", plan: ["a", "b"] };
    if (id.startsWith("p#")) return { content: req.input.toUpperCase() };
    return { content: req.input };
  };
  const rt = new MessageFlowRuntime({ graph: fanoutGraph("json"), createExecutor: scriptFactory(script), artifacts: new FileArtifactStore(join(ws, "artifacts")) });
  const report = await rt.run();
  assert.deepEqual(JSON.parse(report.outputs["sink"]), ["A", "B"]);
  rmSync(ws, { recursive: true, force: true });
});

test("fan-out：单个工人失败不拖垮整跑", async () => {
  const ws = tmp();
  const script: Script = async (id, req) => {
    if (id === "p") return { content: "", plan: ["好", "坏", "好"] };
    if (id === "p#1") return { content: "", error: "工人挂了" };
    if (id.startsWith("p#")) return { content: `w:${req.input}` };
    return { content: req.input };
  };
  const rt = new MessageFlowRuntime({ graph: fanoutGraph(), artifacts: new FileArtifactStore(join(ws, "artifacts")), createExecutor: scriptFactory(script) });
  const report = await rt.run();
  assert.equal(report.status, "completed");
  assert.ok(report.events.some((e) => e.type === "fanout_worker_failed"));
  assert.equal(report.outputs["sink"], "w:好\n\nw:好");
  rmSync(ws, { recursive: true, force: true });
});

test("fan-out：parallel=false 时串行（并发不超过 1）", async () => {
  const ws = tmp();
  let active = 0;
  let maxActive = 0;
  const script: Script = async (id, req) => {
    if (id === "p") return { content: "", plan: ["1", "2", "3"] };
    if (id.startsWith("p#")) {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 15));
      active--;
      return { content: req.input };
    }
    return { content: req.input };
  };
  const g = fanoutGraph();
  (g.nodes["p"] as any).fanout.parallel = false;
  const rt = new MessageFlowRuntime({ graph: g, artifacts: new FileArtifactStore(join(ws, "artifacts")), createExecutor: scriptFactory(script) });
  const report = await rt.run();
  assert.equal(report.status, "completed");
  assert.equal(maxActive, 1);
  rmSync(ws, { recursive: true, force: true });
});
