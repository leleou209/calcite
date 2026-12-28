/** 动态孕育（spawn）集成测试。 */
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
  return mkdtempSync(join(tmpdir(), "calcite-spawn-"));
}

function graph(): GraphDef {
  return {
    id: "spawn",
    nodes: {
      s: { id: "s", kind: "white", persona: "", white: { defaultContent: "任务" } },
      parent: { id: "parent", kind: "engineer", persona: "父" },
      sink: { id: "sink", kind: "black", persona: "", black: { outputPath: "o.txt" } },
    },
    edges: {
      e1: { id: "e1", from: "s", to: "parent", required: true },
      e2: { id: "e2", from: "parent", to: "sink", required: true },
    },
  };
}

test("父节点孕育子代理：子任务执行、结果回传、事件留痕", async () => {
  const ws = tmp();
  const plans: NodePlan[] = [];
  const script: Script = async (id, req) => {
    if (id === "parent") {
      const r = await req.hooks?.spawn?.("parent", {
        kind: "engineer",
        persona: "子代理",
        input: "做 X",
        tools: ["read"],
      });
      return { content: `parent got: ${r?.content ?? "(无)"}` };
    }
    if (id.startsWith("spawn-")) return { content: `子代理完成：${req.input}` };
    return { content: req.input };
  };
  const rt = new MessageFlowRuntime({
    graph: graph(),
    artifacts: new FileArtifactStore(join(ws, "artifacts")),
    createExecutor: async (node, hooks) => {
      plans.push(node);
      const ex = await scriptFactory(script)(node, hooks);
      return ex;
    },
  });
  const report = await rt.run();

  assert.equal(report.status, "completed");
  const types = report.events.map((e) => e.type);
  assert.ok(types.includes("spawn_started"));
  assert.ok(types.includes("spawn_completed"));
  assert.ok(report.outputs["sink"].includes("子代理完成：做 X"));

  const child = plans.find((p) => p.id.startsWith("spawn-"));
  assert.ok(child, "应创建子代理节点");
  assert.equal(child!.kind, "engineer");
  assert.equal(child!.persona, "子代理");
  rmSync(ws, { recursive: true, force: true });
});

test("子代理失败：spawn_failed 事件 + 错误回传（不拖垮整跑）", async () => {
  const ws = tmp();
  const script: Script = async (id, req) => {
    if (id === "parent") {
      const r = await req.hooks?.spawn?.("parent", { kind: "engineer", persona: "坏子代理", input: "boom" });
      return { content: `got error: ${r?.error ?? "(无)"}` };
    }
    if (id.startsWith("spawn-")) return { content: "", error: "子代理炸了" };
    return { content: req.input };
  };
  const rt = new MessageFlowRuntime({
    graph: graph(),
    createExecutor: scriptFactory(script),
    artifacts: new FileArtifactStore(join(ws, "artifacts")),
  });
  const report = await rt.run();

  assert.equal(report.status, "completed", "子代理失败不应拖垮整跑");
  assert.ok(report.events.some((e) => e.type === "spawn_failed"));
  assert.ok(report.outputs["sink"].includes("子代理炸了"));
  rmSync(ws, { recursive: true, force: true });
});
