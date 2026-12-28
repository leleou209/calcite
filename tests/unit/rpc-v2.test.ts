/** @calcite/rpc v2 契约测试：5 层管道 + 全 10 域注册表 + P1-29 整数错误码。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ArchiveCorruptError,
  BudgetExceededError,
  CompileError,
  GraphConflictError,
  GraphValidationError,
  PrefabError,
  ResourceNotFoundError,
  type GraphDiagnostic,
} from "@calcite/contract";
import {
  RPC_V2_METHODS,
  RpcNotConfiguredError,
  RpcRouterV2,
  createRpcRouterV2,
  type AssistantPort,
  type CopilotPort,
  type GraphPort,
  type RunPort,
  type WorkspacePort,
} from "@calcite/rpc";

function diag(): GraphDiagnostic[] {
  return [{ code: "E1", severity: "error", message: "x" }];
}

// ── Layer 1/2/3：白名单、参数契约、路径安全 ──────────────────────────────────
test("Layer 1：未知方法 → -32601 / 404 / METHOD_NOT_FOUND", async () => {
  const router = new RpcRouterV2({ workspace: "/tmp" });
  router.register("a.b", () => 1);
  const res = await router.dispatch({ id: 7, method: "nope" });
  assert.equal(res.jsonrpc, "2.0");
  assert.equal((res as any).id, 7);
  assert.equal((res as any).error.code, -32601);
  assert.equal((res as any).error.httpStatus, 404);
  assert.equal((res as any).error.data.domainCode, "METHOD_NOT_FOUND");
});

test("Layer 2：缺必填字段 → -32602 / 400 / INVALID_PARAMS + issues", async () => {
  const router = new RpcRouterV2({ workspace: "/tmp" });
  router.register("x.y", () => "ok", { graphId: { type: "string" }, ops: { type: "array", optional: true } });
  const res = await router.dispatch({ method: "x.y", params: {} });
  assert.equal((res as any).error.code, -32602);
  assert.equal((res as any).error.httpStatus, 400);
  assert.equal((res as any).error.data.domainCode, "INVALID_PARAMS");
  const issues = (res as any).error.data.issues as Array<{ path: string }>;
  assert.ok(issues.some((i) => i.path === "graphId"));
});

test("Layer 2：嵌套与数组元素校验", async () => {
  const router = new RpcRouterV2({ workspace: "/tmp" });
  router.register(
    "x.z",
    () => "ok",
    { filter: { type: "object", optional: true, fields: { graphId: { type: "string" } } }, ops: { type: "array", item: { type: "object", fields: { uid: { type: "string" } } }, optional: true } },
  );
  const res = await router.dispatch({ method: "x.z", params: { filter: { graphId: 1 }, ops: [{ uid: "a" }, { uid: 2 }] } });
  const issues = (res as any).error.data.issues as Array<{ path: string }>;
  assert.deepEqual(issues.map((i) => i.path), ["filter.graphId", "ops[1].uid"]);
});

test("Layer 3：路径穿越与非法 ID 在入口统一拦截", async () => {
  const router = new RpcRouterV2({ workspace: "/tmp" });
  router.register("vcs.restore_snapshot", () => "ok", { path: { type: "string", optional: true }, snapRef: { type: "string" } });
  const res = await router.dispatch({ method: "vcs.restore_snapshot", params: { snapRef: "s1", path: "../evil" } });
  assert.equal((res as any).error.code, -32602);
  assert.equal((res as any).error.data.domainCode, "INVALID_PARAMS");
  const issues = (res as any).error.data.issues as Array<{ path: string }>;
  assert.ok(issues.some((i) => i.path === "path"));

  const res2 = await router.dispatch({ method: "vcs.restore_snapshot", params: { snapRef: "s1", graphId: "../x" } });
  assert.equal((res2 as any).error.code, -32602);
});

// ── Layer 4：领域异常精准映射为整数 code + httpStatus + domainCode ──────────
test("Layer 4：5 类领域异常映射（409/422/402/404/500）", async () => {
  const router = new RpcRouterV2({ workspace: "/tmp" });
  router
    .register("t.conflict", () => { throw new GraphConflictError("g", 1, 2); })
    .register("t.validation", () => { throw new GraphValidationError("g", diag()); })
    .register("t.compile", () => { throw new CompileError("g", diag()); })
    .register("t.prefab", () => { throw new PrefabError("bad"); })
    .register("t.budget", () => { throw new BudgetExceededError(10, 5); })
    .register("t.notfound", () => { throw new ResourceNotFoundError("graph", "g"); })
    .register("t.corrupt", () => { throw new ArchiveCorruptError("/tmp/x"); })
    .register("t.notconfigured", () => { throw new RpcNotConfiguredError("run"); });

  const cases: Array<[string, number, number, string]> = [
    ["t.conflict", -32009, 409, "GRAPH_VERSION_CONFLICT"],
    ["t.validation", -32022, 422, "GRAPH_VALIDATION_FAILED"],
    ["t.compile", -32022, 422, "GRAPH_VALIDATION_FAILED"],
    ["t.prefab", -32022, 422, "PREFAB_ERROR"],
    ["t.budget", -32002, 402, "BUDGET_EXCEEDED"],
    ["t.notfound", -32004, 404, "RESOURCE_NOT_FOUND"],
    ["t.corrupt", -32000, 500, "STORAGE_CORRUPT"],
    ["t.notconfigured", -32003, 503, "NOT_CONFIGURED"],
  ];
  for (const [method, code, httpStatus, domainCode] of cases) {
    const res = (await router.dispatch({ method })) as any;
    assert.equal(res.error.code, code, `${method} code`);
    assert.equal(res.error.httpStatus, httpStatus, `${method} httpStatus`);
    assert.equal(res.error.data.domainCode, domainCode, `${method} domainCode`);
    assert.equal(typeof res.error.code, "number", "P1-29：error.code 必须是整数");
  }
});

test("Layer 4：未知异常 → -32603 INTERNAL_ERROR（不静默）", async () => {
  const router = new RpcRouterV2({ workspace: "/tmp" });
  router.register("t.boom", () => { throw new Error("boom"); });
  const res = (await router.dispatch({ method: "t.boom" })) as any;
  assert.equal(res.error.code, -32603);
  assert.equal(res.error.httpStatus, 500);
  assert.equal(res.error.data.domainCode, "INTERNAL_ERROR");
  assert.match(res.error.message, /boom/);
});

test("Layer 5：成功响应标准 envelope", async () => {
  const router = new RpcRouterV2({ workspace: "/tmp" });
  router.register("a.b", (p) => ({ got: p }));
  const res = (await router.dispatch({ id: "x", method: "a.b", params: { k: 1 } })) as any;
  assert.deepEqual(res, { jsonrpc: "2.0", id: "x", result: { got: { k: 1 } } });
});

// ── 全 11 域注册表 ────────────────────────────────────────────────────────────
const modelPortStub = {
  listProviders: () => [],
  listModels: () => [],
  setProviderKey: () => ({}),
  removeProviderKey: () => ({}),
  upsertCustomProvider: () => ({}),
  deleteCustomProvider: () => ({}),
  testConnection: () => ({}),
  setDefaults: () => ({}),
};

test("全 11+ 域 253 方法全量注册，system.list_methods 为单一真相", async () => {
  const router = createRpcRouterV2({ workspaceDir: "/tmp/ws", model: modelPortStub as never, systemGc: (() => ({})) as never });
  const methods = router.listMethods();
  assert.deepEqual(methods, RPC_V2_METHODS);
  assert.equal(methods.length, 253);
  assert.deepEqual(methods.filter(m => m.startsWith("vault.")).sort(), [
    "vault.append", "vault.delete", "vault.history", "vault.kv_set", "vault.mkdir",
    "vault.move", "vault.outline", "vault.project_files", "vault.project_read", "vault.project_write",
    "vault.promote_table_to_global", "vault.promote_to_global", "vault.read", "vault.rollback",
    "vault.search", "vault.set_tier", "vault.stats", "vault.tree", "vault.write",
  ]);

  const listRes = (await router.dispatch({ method: "system.list_methods" })) as any;
  assert.deepEqual(listRes.result, RPC_V2_METHODS);

  const domains = new Set(methods.map((m) => m.split(".")[0]));
  // system + 10 个端口域（workspace/prefab/graph/blackboard/archive/branch/vcs/run/supervise/copilot）
  for (const d of ["system", "workspace", "prefab", "graph", "blackboard", "archive", "branch", "vcs", "run", "supervise", "copilot", "model", "trigger"]) {
    assert.ok(domains.has(d), `缺少域：${d}`);
  }
});

test("system.ping / system.info", async () => {
  const router = createRpcRouterV2({ workspaceDir: "/tmp/ws", version: "1.2.3", vcsKind: "git", model: modelPortStub as never, systemGc: (() => ({})) as never });
  const ping = (await router.dispatch({ method: "system.ping" })) as any;
  assert.equal(ping.result, "pong");
  const info = (await router.dispatch({ method: "system.info" })) as any;
  assert.equal(info.result.version, "1.2.3");
  assert.equal(info.result.workspace, "/tmp/ws");
  assert.equal(info.result.vcsKind, "git");
  assert.equal(info.result.methods.length, 253);
});

test("可选域缺失 → NOT_CONFIGURED（不静默兜底）", async () => {
  const router = createRpcRouterV2({ workspaceDir: "/tmp/ws" });
  const res = (await router.dispatch({ method: "run.pause", params: { runId: "r1" } })) as any;
  assert.equal(res.error.code, -32003);
  assert.equal(res.error.httpStatus, 503);
  assert.equal(res.error.data.domainCode, "NOT_CONFIGURED");
});

test("端口命中：graph.load / workspace.list_graphs 走真实端口", async () => {
  const graphPort: GraphPort = { load: (graphId: string, version?: number) => ({ graphId, version }) } as unknown as GraphPort;
  const workspacePort: WorkspacePort = { listGraphs: (f?: { profileTag?: string }) => [{ profileTag: f?.profileTag }] } as unknown as WorkspacePort;
  const router = createRpcRouterV2({ workspaceDir: "/tmp/ws", graph: graphPort, workspace: workspacePort });

  const loaded = (await router.dispatch({ method: "graph.load", params: { graphId: "g1", version: 2 } })) as any;
  assert.deepEqual(loaded.result, { graphId: "g1", version: 2 });

  const graphs = (await router.dispatch({ method: "workspace.list_graphs", params: { profileTag: "research" } })) as any;
  assert.deepEqual(graphs.result, [{ profileTag: "research" }]);
});

test("run 域端口：events 增量游标透传", async () => {
  const seen: Array<{ runId: string; afterSeq?: number; limit?: number }> = [];
  const runPort = {
    events: (runId: string, afterSeq?: number, limit?: number) => {
      seen.push({ runId, afterSeq, limit });
      return [];
    },
  } as unknown as RunPort;
  const router = createRpcRouterV2({ workspaceDir: "/tmp/ws", run: runPort });
  await router.dispatch({ method: "run.events", params: { runId: "r1", afterSeq: 5, limit: 10 } });
  assert.deepEqual(seen, [{ runId: "r1", afterSeq: 5, limit: 10 }]);
});

test("assistant 域端口：send_message 透传可选 branchId，缺省保持既有行为", async () => {
  const seen: Array<{ graphId: string; threadId: string; content: string; branchId?: string }> = [];
  const assistant = {
    sendMessage: (
      graphId: string,
      threadId: string,
      content: string,
      opts?: { branchId?: string },
    ) => {
      seen.push({ graphId, threadId, content, ...(opts?.branchId ? { branchId: opts.branchId } : {}) });
      return Promise.resolve({ turnId: "t1", threadId });
    },
  } as unknown as AssistantPort;
  const router = createRpcRouterV2({ workspaceDir: "/tmp/ws", assistant });
  const withBranch = await router.dispatch({
    method: "assistant.send_message",
    params: { graphId: "g1", threadId: "th1", content: "hi", branchId: "feature-x" },
  });
  assert.ok("result" in withBranch);
  assert.equal(seen[0]?.branchId, "feature-x");
  const withoutBranch = await router.dispatch({
    method: "assistant.send_message",
    params: { graphId: "g1", threadId: "th1", content: "hi" },
  });
  assert.ok("result" in withoutBranch);
  assert.equal(seen[1]?.branchId, undefined);
});

test("copilot 域端口：propose / repair / explain", async () => {
  const calls: string[] = [];
  const copilot: CopilotPort = {
    propose: () => { calls.push("propose"); return { ok: 1 }; },
    repair: () => { calls.push("repair"); return { ok: 2 }; },
    explain: () => { calls.push("explain"); return { ok: 3 }; },
  };
  const router = createRpcRouterV2({ workspaceDir: "/tmp/ws", copilot });
  assert.equal(((await router.dispatch({ method: "copilot.propose", params: { graphId: "g", prompt: "p" } })) as any).result.ok, 1);
  assert.equal(((await router.dispatch({ method: "copilot.repair", params: { graphId: "g" } })) as any).result.ok, 2);
  assert.equal(((await router.dispatch({ method: "copilot.explain", params: { graphId: "g" } })) as any).result.ok, 3);
  assert.deepEqual(calls, ["propose", "repair", "explain"]);
});
