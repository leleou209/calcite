/**
 * 端到端拼合测试：全图（7 种节点 + Barrier + 可选 + 回流）真 LLM 跑通。
 * Provider 来自 pi 配置（默认 longcat-2.5）。运行：
 *   pnpm test:e2e
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { GraphDef } from "@calcite/contract";
import { FileArtifactStore } from "@calcite/artifacts";
import { ModelRuntime, PiNodeExecutor } from "@calcite/node-agent";
import { MessageFlowRuntime } from "@calcite/runtime";
import { GraphStore, RunStore } from "@calcite/store";

const AGENT_DIR = process.env.PI_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const PROVIDER = process.env.PI_PROVIDER ?? "cc-switch-longcat";
const MODEL = process.env.PI_MODEL ?? "LongCat-2.5";

test("全图真 LLM 跑通（longcat-2.5）", { timeout: 20 * 60 * 1000 }, async () => {
  const repoRoot = resolve(process.cwd());
  const graphPath = join(repoRoot, "apps/runner/examples/full-graph.json");
  const graph = JSON.parse(readFileSync(graphPath, "utf8")) as GraphDef;

  const workspace = join(repoRoot, ".calcite-work", "e2e-full-graph");
  mkdirSync(workspace, { recursive: true });

  const modelRuntime = await ModelRuntime.create({
    authPath: join(AGENT_DIR, "auth.json"),
    modelsPath: join(AGENT_DIR, "models.json"),
  });
  const model = modelRuntime.getModel(PROVIDER, MODEL);
  assert.ok(model, `模型未解析：${PROVIDER}/${MODEL}`);

  const runId = "run-e2e-full";
  const graphStore = new GraphStore(join(workspace, "graphs"));
  graphStore.save(graph, "e2e");
  graphStore.snapshotRun(graph.id, runId, graph);
  const store = new RunStore(join(workspace, "runs", runId));

  const rt = new MessageFlowRuntime({
    graph,
    store,
    runId,
    artifacts: new FileArtifactStore(join(workspace, "artifacts")),
    createExecutor: (node, hooks) =>
      PiNodeExecutor.create({ node, cwd: workspace, agentDir: AGENT_DIR, modelRuntime, model, workspace, hooks }),
  });

  const report = await rt.run();

  // 断言：跑通且落盘
  assert.equal(report.status, "completed", `全图应完成，事件：${JSON.stringify(report.events.slice(-6))}`);
  const ranKinds = new Set(report.events.filter((e) => e.type === "node_started").map((e) => e.data?.kind));
  for (const kind of ["white", "planner", "reader", "engineer", "inspector", "agent", "black"]) {
    assert.ok(ranKinds.has(kind), `节点种类应跑到：${kind}`);
  }
  assert.ok(report.events.some((e) => e.type === "run_ended"));
  assert.ok(existsSync(join(workspace, "runs", runId, "events.jsonl")));
  assert.ok(existsSync(join(workspace, "runs", runId, "state.json")));
});
