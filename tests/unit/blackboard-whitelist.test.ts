/** W20-6：黑板写白名单前置化（节点工具 + prompt + 图诊断 + RPC 同权）。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CompiledNodePlan,
  ExecutorCreateContextV2,
  GraphTopologyDef,
  NodeConfig,
  NodeHooksV2,
  NodeInstanceDef,
  NodeRequestV2,
} from "@calcite/contract";
import {
  buildSystemPrompt,
  PiNodeExecutorV2,
  type PiSessionCreateArgs,
  type PiSessionLike,
} from "@calcite/node-agent";
import { diagnoseGraphV2 } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";

const ws = mkdtempSync(join(tmpdir(), "calcite-w20-6-"));
const prefabs = new PrefabRegistry({ workspaceDir: ws });
prefabs.loadAll();

const BASE_CONFIG: NodeConfig = {
  label: "n",
  persona: "P",
  toolMode: "readwrite",
  tools: [],
  references: [],
  outputContract: { mode: "text" },
  joinPolicy: "AND",
  retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
  blackboardReads: [],
  blackboardWrites: [],
  workspaceIsolation: "shared",
  snapshotBeforeRun: false,
};

function plan(primitive: CompiledNodePlan["primitive"], patch: Partial<NodeConfig> = {}, uid = "n1"): CompiledNodePlan {
  return {
    uid,
    primitive,
    execMode: "active",
    config: { ...BASE_CONFIG, ...patch },
    configHash: "h",
    incoming: [],
  } as unknown as CompiledNodePlan;
}

function ctx(workspaceDir: string): ExecutorCreateContextV2 {
  return { workspaceDir, graphId: "g", runId: "r", branchId: "b" };
}

function req(node: CompiledNodePlan, patch: Partial<NodeRequestV2> = {}): NodeRequestV2 {
  return { node, input: "hi", entry: 1, blackboardSlice: {}, cwd: process.cwd(), ...patch };
}

class FakeSession implements PiSessionLike {
  listeners: Array<(event: unknown) => void> = [];
  prompts: string[] = [];
  activeTools: string[] = [];
  lastText = "done";
  subscribe(l: (event: unknown) => void): () => void {
    this.listeners.push(l);
    return () => { this.listeners = this.listeners.filter((x) => x !== l); };
  }
  async prompt(text: string): Promise<void> { this.prompts.push(text); }
  async sendUserMessage(text: string): Promise<void> { this.prompts.push(text); }
  async abort(): Promise<void> {}
  dispose(): void {}
  getLastAssistantText(): string | undefined { return this.lastText; }
  getSessionStats(): { tokens: { input: number; output: number; cacheRead: number; cacheWrite: number }; cost: number } {
    return { tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, cost: 0 };
  }
  getActiveToolNames(): string[] { return this.activeTools; }
  refreshContext(): void {}
}

test("W20-6 prompt：system prompt 列出本节点可写黑板键", () => {
  const prompt = buildSystemPrompt({ persona: "你是迁移节点", references: [], blackboardWrites: ["migration_manifest"] });
  assert.match(prompt, /可写共享黑板键/);
  assert.match(prompt, /migration_manifest/);
  const without = buildSystemPrompt({ persona: "你是节点", references: [] });
  assert.ok(!without.includes("可写共享黑板键"), "无可写键时不应出现该段");
});

test("W20-6 工具前置：越权键返回 {ok:false, allowed:[...]}，不 isError", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "calcite-w20-6-tool-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let created: PiSessionCreateArgs | undefined;
  const fake = new FakeSession();
  const node = plan("worker", { toolMode: "readwrite", blackboardWrites: ["migration_manifest"] });
  const ex = new PiNodeExecutorV2({
    node,
    ctx: ctx(dir),
    sessionFactory: async (args) => { created = args; return fake; },
  });
  const hooks: NodeHooksV2 = { blackboardWrite: () => ({ version: 1 }) };
  await ex.execute(req(node, { cwd: dir, hooks }));
  const write = created?.customTools.find((tool) => tool.name === "blackboard_write");
  assert.ok(write, "应挂载 blackboard_write");
  assert.ok(created?.tools.includes("blackboard_write"), "必须并入工具白名单");

  const okRes: any = await write.execute("c1", { key: "migration_manifest", value: { a: 1 } }, undefined, undefined, undefined as never);
  assert.equal(JSON.parse(okRes.content[0].text).ok, true);

  const badRes: any = await write.execute("c2", { key: "gate_ledger", value: 1 }, undefined, undefined, undefined as never);
  const parsed = JSON.parse(badRes.content[0].text);
  assert.equal(parsed.ok, false);
  assert.deepEqual(parsed.allowed, ["migration_manifest"]);
  assert.notEqual(badRes.isError, true, "越权是结构化拒绝，不应走异常路径");
});

function node(uid: string, writes: string[]): NodeInstanceDef {
  const def = prefabs.get("builtin:engineer")!;
  return {
    uid,
    primitive: def.primitive,
    prefabId: def.id,
    syncedPrefabVersion: def.version,
    overrides: { blackboardWrites: writes },
    lifecycle: "active",
    execMode: "active",
  };
}

function graph(nodes: NodeInstanceDef[]): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id: "g",
    name: "g",
    profileTags: [],
    version: 1,
    maxLoopCount: 5,
    blackboard: { shared_key: { key: "shared_key", title: "共享", valueType: "markdown" } },
    nodes: Object.fromEntries(nodes.map((n) => [n.uid, n])),
    edges: {},
  };
}

test("W20-6 诊断：同一黑板键被多个节点声明可写 → blackboard_key_conflict", () => {
  const diags = diagnoseGraphV2(graph([node("a", ["shared_key"]), node("b", ["shared_key"])]), prefabs);
  const hit = diags.find((d) => d.code === "blackboard_key_conflict");
  assert.ok(hit, "应检出归属冲突");
  assert.equal(hit!.severity, "warning", "共享追加语义允许，不得升级成 error 阻断运行");
  assert.match(hit!.message, /shared_key/);

  const ok = diagnoseGraphV2(graph([node("a", ["shared_key"]), node("b", ["other_key"])]), prefabs);
  assert.ok(!ok.some((d) => d.code === "blackboard_key_conflict"), "唯一写者不应报冲突");
});

test("W20 submit_spec：specCarrierPath 时挂载工具并一次落盘载体 + 登记 plan", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "calcite-w20-spec-carrier-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let created: PiSessionCreateArgs | undefined;
  const fake = new FakeSession();
  const node = plan("worker", {
    toolMode: "custom",
    tools: ["submit_spec"],
    outputContract: { mode: "plan_json", toolName: "submit_spec" },
    specCarrierPath: ".calcite/knowledge/waves/wave-20-spec.md",
  });
  const ex = new PiNodeExecutorV2({
    node,
    ctx: ctx(dir),
    sessionFactory: async (args) => {
      created = args;
      return fake;
    },
  });
  await ex.execute(req(node, { cwd: dir }));

  assert.ok(created?.tools.includes("submit_spec"), "白名单必须含 submit_spec");
  const tool = created?.customTools.find((x) => x.name === "submit_spec");
  assert.ok(tool, "必须挂载 submit_spec 自定义工具");

  const spec = "# Wave 20\n\n### W20-1 知识基线\n\n### W20-2 终态\n";
  const res = (await tool!.execute(
    "c1",
    { spec, tasks: ["W20-1", "W20-2"] } as never,
    undefined,
    undefined,
    undefined as never,
  )) as { isError?: boolean; content: Array<{ text: string }> };
  assert.equal(res.isError, undefined);
  assert.equal(
    readFileSync(join(dir, ".calcite/knowledge/waves/wave-20-spec.md"), "utf8"),
    spec,
    "载体必须由 submit_spec 原子写入",
  );
});

test("W20 model_empty_response：空回复 + 无 usage 必须 fail-loud", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "calcite-w20-empty-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = new FakeSession();
  fake.lastText = "";
  const node = plan("worker", { toolMode: "custom", tools: [], outputContract: { mode: "text" } });
  const ex = new PiNodeExecutorV2({
    node,
    ctx: ctx(dir),
    sessionFactory: async () => fake,
  });
  const res = (await ex.execute(req(node, { cwd: dir }))) as { error?: string; content: string };
  assert.equal(res.error, "model_empty_response", "空回复必须暴露为模型错误，不得静默成契约缺失");
});
