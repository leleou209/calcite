/** Wave 6 Track B：多项目工作区热切换 + Markdown 真源 + 8 新 RPC（#86–#93）集成。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCalciteDaemon, type CalciteDaemon } from "@calcite/daemon";

const TOKEN = "wave6-track-b";

function tmp(prefix = "calcite-w6b-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function rpc(base: string, method: string, params?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}/rpc`, {
    method: "POST",
    // 并发全量下偶发慢 RPC 会跨过服务端默认 5s keep-alive 空闲窗口，复用旧连接会 ECONNRESET；
    // 每个请求独立连接以隔离传输层复用竞态（不影响任何响应/断言）。
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}`, Connection: "close" },
    body: JSON.stringify({ id: 1, method, params }),
  });
  return { status: res.status, body: await res.json() };
}

async function waitRunView(base: string, runId: string, timeoutMs = 15000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await rpc(base, "run.view", { runId });
    const view = res.body.result;
    if (["completed", "failed", "blocked", "cancelled"].includes(view.status)) return view;
    if (Date.now() > deadline) throw new Error(`run.view 超时：${runId}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function projectIdOf(list: any, path: string): string {
  const hit = list.projects.find((p: any) => p.path === path);
  assert.ok(hit, `project.list 应含 ${path}`);
  return hit.id;
}

test("① project.list 含初始项目；project.open 自动建目录 + git init 并切换", async () => {
  const wsA = tmp();
  const agentDir = tmp();
  const roots = [wsA, agentDir];
  const daemon: CalciteDaemon = await createCalciteDaemon({ workspaceDir: wsA, agentDir, port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const list0 = await rpc(base, "project.list");
    assert.equal(list0.status, 200);
    assert.equal(list0.body.result.activeWorkspaceDir, wsA);
    assert.equal(list0.body.result.projects.length, 1);
    assert.equal(list0.body.result.projects[0].path, wsA);
    assert.equal(list0.body.result.projects[0].exists, true);
    assert.equal(list0.body.result.activeProjectId, list0.body.result.projects[0].id);

    const parent = tmp();
    roots.push(parent);
    const wsB = join(parent, "project-b");
    const opened = await rpc(base, "project.open", { path: wsB, name: "项目 B", createIfMissing: true, initGit: true });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    assert.equal(opened.body.result.activeWorkspaceDir, wsB);
    assert.equal(opened.body.result.project.name, "项目 B");
    assert.equal(opened.body.result.project.isGit, true);
    assert.equal(existsSync(wsB), true, "createIfMissing 应自动建目录");
    assert.equal(existsSync(join(wsB, ".git")), true, "initGit 应执行 git init");

    const list1 = await rpc(base, "project.list");
    assert.equal(list1.body.result.projects.length, 2);
    assert.equal(list1.body.result.activeProjectId, opened.body.result.project.id);
    assert.equal(list1.body.result.activeWorkspaceDir, wsB);
    assert.equal(list1.body.result.projects[0].path, wsB, "按 lastOpenedAt 倒序");
  } finally {
    await daemon.close("test");
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  }
});

test("② 图严格工作区隔离：B 建图后切回 A 不串台", async () => {
  const wsA = tmp();
  const wsB = tmp();
  const agentDir = tmp();
  const roots = [wsA, wsB, agentDir];
  const daemon = await createCalciteDaemon({ workspaceDir: wsA, agentDir, port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const list0 = await rpc(base, "project.list");
    const idA = projectIdOf(list0.body.result, wsA);
    const opened = await rpc(base, "project.open", { path: wsB, name: "B" });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    const idB = opened.body.result.project.id;

    const createB = await rpc(base, "workspace.create_graph", { graphId: "gB", name: "Graph B" });
    assert.equal(createB.status, 200, JSON.stringify(createB.body));

    const backA = await rpc(base, "project.switch", { projectId: idA });
    assert.equal(backA.status, 200, JSON.stringify(backA.body));
    assert.equal(backA.body.result.activeWorkspaceDir, wsA);
    const createA = await rpc(base, "workspace.create_graph", { graphId: "gA", name: "Graph A" });
    assert.equal(createA.status, 200, JSON.stringify(createA.body));

    const graphsA = await rpc(base, "workspace.list_graphs", {});
    const idsA = graphsA.body.result.map((g: any) => g.graphId);
    assert.equal(idsA.includes("gA"), true);
    assert.equal(idsA.includes("gB"), false, "A 不得看到 B 的图");

    const toB = await rpc(base, "project.switch", { projectId: idB });
    assert.equal(toB.status, 200, JSON.stringify(toB.body));
    const graphsB = await rpc(base, "workspace.list_graphs", {});
    const idsB = graphsB.body.result.map((g: any) => g.graphId);
    assert.equal(idsB.includes("gB"), true);
    assert.equal(idsB.includes("gA"), false, "B 不得看到 A 的图");
  } finally {
    await daemon.close("test");
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  }
});

test("③ project.remove 不删磁盘目录；移除活跃项目返回 400", async () => {
  const wsA = tmp();
  const wsB = tmp();
  const agentDir = tmp();
  const roots = [wsA, wsB, agentDir];
  const daemon = await createCalciteDaemon({ workspaceDir: wsA, agentDir, port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const list0 = await rpc(base, "project.list");
    const idA = projectIdOf(list0.body.result, wsA);
    const opened = await rpc(base, "project.open", { path: wsB });
    const idB = opened.body.result.project.id;
    const backA = await rpc(base, "project.switch", { projectId: idA });
    assert.equal(backA.status, 200);

    const removeActive = await rpc(base, "project.remove", { projectId: idA });
    assert.equal(removeActive.status, 400, "移除活跃项目应 400");

    const removed = await rpc(base, "project.remove", { projectId: idB });
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.deepEqual(removed.body.result, { ok: true, projectId: idB });
    assert.equal(existsSync(wsB), true, "project.remove 绝不删除磁盘目录");

    const list = await rpc(base, "project.list");
    assert.equal(list.body.result.projects.some((p: any) => p.path === wsB), false);
    assert.equal(list.body.result.projects.some((p: any) => p.path === wsA), true);
  } finally {
    await daemon.close("test");
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  }
});

test("④ context.read/write 覆盖项目/图/节点 Markdown 真源并拦截非法路径", async () => {
  const ws = tmp();
  const agentDir = tmp();
  const roots = [ws, agentDir];
  const daemon = await createCalciteDaemon({ workspaceDir: ws, agentDir, port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    // 根目录兜底：.calcite/environment.md 不存在时可读 <workspaceDir>/environment.md
    writeFileSync(join(ws, "environment.md"), "root-env\n", "utf8");
    const rootRead = await rpc(base, "context.read", { scope: "project", file: "environment.md" });
    assert.equal(rootRead.status, 200);
    assert.equal(rootRead.body.result.exists, true);
    assert.equal(rootRead.body.result.content, "root-env\n");
    assert.equal(rootRead.body.result.path, "environment.md");

    // 写入统一落 .calcite/environment.md，零污染根目录
    const writeEnv = await rpc(base, "context.write", { scope: "project", file: "environment.md", content: "# 项目环境\nNode 22\n" });
    assert.equal(writeEnv.status, 200, JSON.stringify(writeEnv.body));
    assert.equal(writeEnv.body.result.path, ".calcite/environment.md");
    assert.equal(existsSync(join(ws, ".calcite", "environment.md")), true);
    assert.equal(readFileSync(join(ws, "environment.md"), "utf8"), "root-env\n", "根目录兜底文件不应被覆写");
    const readEnv = await rpc(base, "context.read", { scope: "project", file: "environment.md" });
    assert.equal(readEnv.body.result.content, "# 项目环境\nNode 22\n");
    assert.equal(typeof readEnv.body.result.updatedAt, "number");

    const created = await rpc(base, "workspace.create_graph", { graphId: "g1", name: "G1" });
    assert.equal(created.status, 200, JSON.stringify(created.body));

    const writeGoal = await rpc(base, "context.write", { scope: "graph", graphId: "g1", file: "goal.md", content: "图目标" });
    assert.equal(writeGoal.status, 200);
    assert.equal(writeGoal.body.result.path, ".calcite/graphs/g1/context/goal.md");
    const readGoal = await rpc(base, "context.read", { scope: "graph", graphId: "g1", file: "goal.md" });
    assert.equal(readGoal.body.result.content, "图目标");
    for (const file of ["acceptance.md", "constraints.md"]) {
      const w = await rpc(base, "context.write", { scope: "graph", graphId: "g1", file, content: `${file} 内容` });
      assert.equal(w.status, 200);
    }

    for (const file of ["identity.md", "instructions.md", "memory.md"]) {
      const w = await rpc(base, "context.write", { scope: "node", graphId: "g1", nodeUid: "n1", file, content: `${file} 内容` });
      assert.equal(w.status, 200, JSON.stringify(w.body));
      assert.equal(w.body.result.path, `.calcite/graphs/g1/nodes/n1/${file}`);
      const r = await rpc(base, "context.read", { scope: "node", graphId: "g1", nodeUid: "n1", file });
      assert.equal(r.body.result.content, `${file} 内容`);
      assert.equal(r.body.result.exists, true);
    }

    // 非法路径 / scope / 文件名一律 400
    const bad1 = await rpc(base, "context.write", { scope: "project", file: "../secret.txt", content: "x" });
    assert.equal(bad1.status, 400, "…/secret.txt 应被拦截");
    const bad2 = await rpc(base, "context.write", { scope: "graph", graphId: "g1", file: "goal.txt", content: "x" });
    assert.equal(bad2.status, 400, "图域仅允许 goal/acceptance/constraints");
    const bad3 = await rpc(base, "context.read", { scope: "bogus", file: "environment.md" });
    assert.equal(bad3.status, 400, "非法 scope 应 400");
    const bad4 = await rpc(base, "context.write", { scope: "node", graphId: "g1", file: "identity.md", content: "x" });
    assert.equal(bad4.status, 400, "node 域缺 nodeUid 应 400");
    const bad5 = await rpc(base, "context.write", { scope: "graph", graphId: "..", file: "goal.md", content: "x" });
    assert.equal(bad5.status, 400, "graphId 穿越应被入口安全守门拦截");
  } finally {
    await daemon.close("test");
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  }
});

test("⑤ model.discover_remote 对本地 /models 端点真实调用并脱敏错误", async () => {
  const server = createServer((req, res) => {
    if (req.url !== undefined && req.url.includes("deny")) {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end("unauthorized: sk-secret-123456");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "m2", name: "M2" }, { id: "m1", name: "M1" }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;

  const agentDir = tmp();
  const ws = tmp();
  const roots = [ws, agentDir];
  const daemon = await createCalciteDaemon({ workspaceDir: ws, agentDir, port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const ok = await rpc(base, "model.discover_remote", {
      baseUrl: `http://127.0.0.1:${port}`,
      api: "openai-compatible",
      apiKey: "sk-secret-123456",
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.result.ok, true);
    assert.equal(ok.body.result.normalizedBaseUrl, `http://127.0.0.1:${port}/v1`);
    assert.deepEqual(ok.body.result.models, [
      { id: "m1", name: "M1" },
      { id: "m2", name: "M2" },
    ]);

    const deny = await rpc(base, "model.discover_remote", {
      baseUrl: `http://127.0.0.1:${port}/deny`,
      api: "anthropic-messages",
      apiKey: "sk-secret-123456",
    });
    assert.equal(deny.status, 200, "网络/HTTP 失败不得抛未捕获异常");
    assert.equal(deny.body.result.ok, false);
    assert.equal(deny.body.result.models.length, 0);
    assert.ok(deny.body.result.error, "应返回结构化错误");
    assert.equal(deny.body.result.error.includes("sk-secret-123456"), false, "错误文本必须脱敏");
  } finally {
    await daemon.close("test");
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  }
});

test("⑥ model.set_loaded_models + list_models({onlyLoaded}) 真实生效", async () => {
  const ws = tmp();
  const agentDir = tmp();
  const roots = [ws, agentDir];
  const daemon = await createCalciteDaemon({ workspaceDir: ws, agentDir, port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const upsert = await rpc(base, "model.upsert_custom_provider", {
      providerId: "acme",
      name: "Acme",
      api: "openai-compatible",
      baseUrl: "http://127.0.0.1:11434",
      apiKey: "sk-test-key",
      models: [{ id: "m1", name: "M1" }, { id: "m2", name: "M2" }],
    });
    assert.equal(upsert.status, 200, JSON.stringify(upsert.body));

    const set = await rpc(base, "model.set_loaded_models", { providerId: "acme", modelIds: ["m1"] });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.equal(set.body.result.ok, true);
    assert.deepEqual(set.body.result.loadedModelIds, ["m1"]);

    const loaded = await rpc(base, "model.list_models", { providerId: "acme", onlyLoaded: true });
    assert.equal(loaded.status, 200, JSON.stringify(loaded.body));
    assert.deepEqual(loaded.body.result.map((m: any) => m.id), ["m1"]);
    assert.equal(loaded.body.result[0].loaded, true);

    const all = await rpc(base, "model.list_models", { providerId: "acme", onlyConfigured: true });
    const m2 = all.body.result.find((m: any) => m.id === "m2");
    assert.equal(m2.configured, true);
    assert.equal(m2.loaded, false, "未载入模型不得出现在 onlyLoaded");
  } finally {
    await daemon.close("test");
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  }
});

test("⑦ system.info：93 方法；切换项目后 workspace 更新为新路径", async () => {
  const wsA = tmp();
  const wsB = tmp();
  const agentDir = tmp();
  const roots = [wsA, wsB, agentDir];
  const daemon = await createCalciteDaemon({ workspaceDir: wsA, agentDir, port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const info0 = await rpc(base, "system.info");
    assert.equal(info0.status, 200);
    assert.equal(info0.body.result.methods.length, 253);
    assert.equal(info0.body.result.workspace, wsA);

    const opened = await rpc(base, "project.open", { path: wsB, createIfMissing: true });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));

    const info1 = await rpc(base, "system.info");
    assert.equal(info1.body.result.methods.length, 253);
    assert.equal(info1.body.result.workspace, wsB, "切换后 system.info.workspace 必须更新");
    assert.equal(daemon.workspaceDir, wsB);
  } finally {
    await daemon.close("test");
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  }
});

test("⑧ run.start 自动感知项目 environment.md（只读拼入初始上下文）", async () => {
  const ws = tmp();
  const agentDir = tmp();
  const roots = [ws, agentDir];
  const daemon = await createCalciteDaemon({ workspaceDir: ws, agentDir, port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const writeEnv = await rpc(base, "context.write", { scope: "project", file: "environment.md", content: "PROJECT_ENV_MARKER" });
    assert.equal(writeEnv.status, 200);
    const created = await rpc(base, "workspace.create_graph", { graphId: "g1", name: "G1" });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const added = await rpc(base, "graph.apply", {
      graphId: "g1",
      baseVersion: 1,
      idempotencyKey: "w6-env-seed-node",
      ops: [{ op: "instantiate_prefab", prefabId: "builtin:source-task", uid: "n_src" }],
    });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    const start = await rpc(base, "run.start", { graphId: "g1", branchId: "main", goal: { text: "做任务", source: "user_supplied" } });
    assert.equal(start.status, 200, JSON.stringify(start.body));
    const view = await waitRunView(base, start.body.result.runId);
    assert.equal(view.status, "completed");
    assert.ok(view.goal.text.includes("做任务"), "原 goal 语义保留");
    assert.ok(view.goal.text.includes("PROJECT_ENV_MARKER"), "environment.md 应拼入运行时初始上下文");
  } finally {
    await daemon.close("test");
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  }
});
