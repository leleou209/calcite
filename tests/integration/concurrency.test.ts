/** 并发调度 + 监督层集成测试。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GraphDef, NodeDef } from "@calcite/contract";
import { ConcurrencyScheduler, LocalSupervisor, MessageFlowRuntime } from "@calcite/runtime";
import { RunStore } from "@calcite/store";
import { scriptFactory, type Script } from "../support/helpers.ts";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "calcite-cc-"));
}

function node(id: string, kind: NodeDef["kind"], extra: Partial<NodeDef> = {}): NodeDef {
  return { id, kind, persona: "", ...extra };
}

/** 一个白块 + N 个独立工程师（各自 required 入边）。 */
function fanOut(n: number): GraphDef {
  const nodes: GraphDef["nodes"] = {
    s: node("s", "white", { white: { defaultContent: "x" } }),
  };
  const edges: GraphDef["edges"] = {};
  for (let i = 0; i < n; i++) {
    nodes[`w${i}`] = node(`w${i}`, "engineer");
    edges[`e${i}`] = { id: `e${i}`, from: "s", to: `w${i}`, required: true };
  }
  return { id: "fan", nodes, edges };
}

test("ConcurrencyScheduler：limit 准入/释放", () => {
  const s = new ConcurrencyScheduler(2);
  assert.ok(s.tryAcquire("a"));
  assert.ok(s.tryAcquire("b"));
  assert.equal(s.tryAcquire("c"), false);
  s.release("a");
  assert.ok(s.tryAcquire("c"));
  assert.deepEqual(s.running().sort(), ["b", "c"]);
});

test("ConcurrencyScheduler：limit=0 不限制", () => {
  const s = new ConcurrencyScheduler(0);
  for (let i = 0; i < 10; i++) assert.ok(s.tryAcquire(`n${i}`));
});

test("运行时：limit=0 时独立节点并行", async () => {
  const ws = tmp();
  let active = 0;
  let maxActive = 0;
  const script: Script = async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 40));
    active--;
    return { content: "ok" };
  };
  const rt = new MessageFlowRuntime({
    graph: fanOut(5),
    limits: { maxConcurrent: 0 },
    createExecutor: scriptFactory(script),
  });
  const report = await rt.run();
  assert.equal(report.status, "completed");
  assert.ok(maxActive > 1, `应并行，实测最大并发 ${maxActive}`);
  rmSync(ws, { recursive: true, force: true });
});

test("运行时：limit=1 时退化为串行", async () => {
  const ws = tmp();
  let active = 0;
  let maxActive = 0;
  const script: Script = async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 20));
    active--;
    return { content: "ok" };
  };
  const rt = new MessageFlowRuntime({
    graph: fanOut(3),
    limits: { maxConcurrent: 1 },
    createExecutor: scriptFactory(script),
  });
  const report = await rt.run();
  assert.equal(report.status, "completed");
  assert.equal(maxActive, 1, `limit=1 时不应并发，实测 ${maxActive}`);
  rmSync(ws, { recursive: true, force: true });
});

test("监督：节点 askHuman 触发 run_waiting，应答后 run_resumed", async () => {
  const ws = tmp();
  const supervisor = new LocalSupervisor(); // 挂起，等外部应答
  let asked = false;
  const script: Script = async (id, req) => {
    if (id === "i") {
      const answer = (await req.hooks?.askHuman?.("i", "用哪个语言？")) ?? "(无应答)";
      asked = true;
      return { content: answer, verdict: "PASS" };
    }
    return { content: req.input };
  };
  const g: GraphDef = {
    id: "sup",
    nodes: {
      s: node("s", "white", { white: { defaultContent: "x" } }),
      i: node("i", "inspector"),
    },
    edges: { e1: { id: "e1", from: "s", to: "i", required: true } },
  };
  const store = new RunStore(join(ws, "runs", "run-sup"));
  const rt = new MessageFlowRuntime({
    graph: g,
    store,
    supervisor,
    createExecutor: scriptFactory(script),
  });
  const pending = rt.run();
  // 等待问题出现，然后应答
  for (let i = 0; i < 100 && supervisor.list().length === 0; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const q = supervisor.list()[0];
  assert.ok(q, "应有待应答问题");
  assert.equal(q.nodeId, "i");
  supervisor.answer(q.id, "Python");
  const report = await pending;

  assert.ok(asked);
  assert.equal(report.status, "completed");
  assert.ok(report.events.some((e) => e.type === "run_waiting"));
  assert.ok(report.events.some((e) => e.type === "run_resumed"));
  rmSync(ws, { recursive: true, force: true });
});
