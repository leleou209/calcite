/** RPC 契约层单元测试。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GraphDef } from "@calcite/contract";
import { GraphStore } from "@calcite/store";
import { RpcRegistry, createRpcRegistry, WorkspaceRunCatalog } from "@calcite/rpc";
import { LocalSupervisor } from "@calcite/runtime";

test("分发：已知方法 / 未知方法 / 处理器异常", async () => {
  const reg = new RpcRegistry({ workspace: "/tmp" });
  reg.register("a.b", () => 42).register("a.throw", () => { throw new Error("boom"); });

  const ok = await reg.dispatch({ id: 1, method: "a.b" });
  assert.equal(ok.ok, true);
  assert.equal((ok as any).value, 42);

  const missing = await reg.dispatch({ method: "nope" });
  assert.equal(missing.ok, false);
  assert.equal((missing as any).error.code, "method_not_found");

  const thrown = await reg.dispatch({ method: "a.throw" });
  assert.equal(thrown.ok, false);
  assert.match((thrown as any).error.message, /boom/);
});

test("重复注册 → 抛错（不静默覆盖）", () => {
  const reg = new RpcRegistry({ workspace: "/tmp" });
  reg.register("x", () => 1);
  assert.throws(() => reg.register("x", () => 2));
});

test("createRpcRegistry：system/graph/supervise 方法面", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-rpc-"));
  const graphStore = new GraphStore(join(ws, "graphs"));
  const reg = createRpcRegistry({
    workspace: ws,
    graphStore,
    runs: new WorkspaceRunCatalog(ws),
    supervision: new LocalSupervisor(() => "自动应答"),
    version: "9.9.9",
  });

  const methods = (await reg.dispatch({ method: "system.list_methods" })) as any;
  assert.ok(methods.value.includes("system.ping"));
  assert.ok(methods.value.includes("graph.save"));
  assert.ok(methods.value.includes("run.list"));
  assert.ok(methods.value.includes("supervise.answer"));

  const ver = await reg.dispatch({ method: "system.get_version" });
  assert.equal((ver as any).value, "9.9.9");

  const graph: GraphDef = { id: "g", nodes: {}, edges: {} };
  const saved = await reg.dispatch({ method: "graph.save", params: { graph, message: "m" } });
  assert.equal((saved as any).value.version, 1);
  const loaded = await reg.dispatch({ method: "graph.load", params: { graphId: "g" } });
  assert.equal((loaded as any).value.id, "g");

  const pending = await reg.dispatch({ method: "supervise.pending" });
  assert.deepEqual((pending as any).value, []);

  rmSync(ws, { recursive: true, force: true });
});

test("WorkspaceRunCatalog：无运行目录时返回空", () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-rpc-"));
  const cat = new WorkspaceRunCatalog(ws);
  assert.deepEqual(cat.list(), []);
  assert.equal(cat.status("nope"), undefined);
  assert.deepEqual(cat.events("nope"), []);
  rmSync(ws, { recursive: true, force: true });
});
