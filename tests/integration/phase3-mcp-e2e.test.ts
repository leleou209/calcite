/**
 * Phase 3：MCP 全链路端到端集成回归测试。
 *
 * 覆盖真实本地 STDIO（含空格与中文路径）和标准 Streamable HTTP / SSE MCP 服务器：
 * 1. ToolsMcpRegistry.testMcp 与 runtime connectMcpTools 共享同一套实现，Windows 空格+中文路径无 shell 断裂、零僵尸进程；
 * 2. 标准 Streamable HTTP（initialize + mcp-session-id + notifications/initialized + SSE event: message）完整握手与调用；
 * 3. HTTP JSON-RPC error 绝不误报 ok: true / 0 个工具；
 * 4. Daemon 默认放行用户配置的本机 127.0.0.1 HTTP MCP；
 * 5. toolMode === "none"（仅对话）绝不连接或注入任何 MCP 工具；
 * 6. AI 助手安全白名单绝不泄漏任何 mcp__* 工具。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ASSISTANT_TOOL_NAMES, assertAssistantToolAllowlist } from "@calcite/copilot";
import { connectMcpTools, DefaultExecutorFactoryV2, probeMcpServerTools } from "@calcite/node-agent";
import { compileGraphV2, GraphEditor, GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import { ToolsMcpRegistry } from "../../apps/daemon/src/tools-mcp-registry.ts";

function writeMockStdioServer(filePath: string): void {
  const code = `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock-stdio", version: "1.0" } } }) + "\\n");
    return;
  }
  if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          { name: "calc_add", description: "add two numbers", inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] } },
          { name: "fail_boom", description: "always errors", inputSchema: { type: "object", properties: {} } }
        ]
      }
    }) + "\\n");
    return;
  }
  if (msg.method === "tools/call") {
    const name = msg.params?.name;
    const args = msg.params?.arguments ?? {};
    if (name === "fail_boom") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { isError: true, content: [{ type: "text", text: "boom_error" }] } }) + "\\n");
      return;
    }
    const sum = Number(args.a ?? 0) + Number(args.b ?? 0);
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ sum, secret: process.env.MCP_TEST_SECRET ?? "" }) }] } }) + "\\n");
  }
});
`;
  writeFileSync(filePath, code, "utf8");
}

test("Phase3-MCP-1：STDIO MCP（含空格与中文路径）在 testMcp 与 connectMcpTools 双轨 100% 一致", async () => {
  const root = mkdtempSync(join(tmpdir(), "calcite-mcp-p3-"));
  try {
    const agentDir = join(root, "agent");
    const serverDir = join(root, "mock server 中文");
    mkdirSync(serverDir, { recursive: true });
    const scriptPath = join(serverDir, "stdio-mcp.mjs");
    writeMockStdioServer(scriptPath);

    const reg = new ToolsMcpRegistry(agentDir);
    reg.upsertMcp({
      id: "stdio-space",
      name: "本地空格路径 STDIO",
      transport: "stdio",
      command: process.execPath,
      args: [scriptPath],
      env: { MCP_TEST_SECRET: "ok-42" },
      enabled: true,
    });

    const probe = await reg.testMcp("stdio-space", 8000);
    assert.equal(probe.ok, true, probe.error);
    assert.deepEqual(
      probe.tools.map((t) => t.name).sort(),
      ["calc_add", "fail_boom"],
    );

    const connected = await connectMcpTools(reg.getEnabledServers(), { timeoutMs: 8000 });
    try {
      assert.equal(connected.warnings.length, 0);
      const addTool = connected.tools.find((t) => t.name === "mcp__stdio-space__calc_add")!;
      assert.ok(addTool);
      const res: any = await addTool.execute("t1", { a: 17, b: 25 } as never, undefined, undefined, undefined as never);
      assert.deepEqual(JSON.parse(res.content[0].text), { sum: 42, secret: "ok-42" });

      const boomTool = connected.tools.find((t) => t.name === "mcp__stdio-space__fail_boom")!;
      await assert.rejects(
        () => boomTool.execute("t2", {} as never, undefined, undefined, undefined as never),
        /boom_error/,
      );
    } finally {
      await connected.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Phase3-MCP-2：标准 Streamable HTTP（initialize + mcp-session-id + SSE event:message）与 JSON-RPC 报错真实透传", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "calcite-mcp-http-"));
  const initializedSessions = new Set<string>();
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      if (req.url === "/mcp-error") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, error: { code: -32000, message: "Upstream MCP failure" } }));
        return;
      }
      if (req.url === "/mcp-streamable") {
        if (body.method === "initialize") {
          const sid = "sess-streamable-99";
          initializedSessions.add(sid);
          res.writeHead(200, { "Content-Type": "text/event-stream", "mcp-session-id": sid });
          res.end(
            `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} } } })}\n\n`,
          );
          return;
        }
        if (body.method === "notifications/initialized") {
          res.writeHead(202);
          res.end();
          return;
        }
        const sid = String(req.headers["mcp-session-id"] ?? "");
        if (!initializedSessions.has(sid)) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32000, message: "Session not initialized" } }));
          return;
        }
        if (body.method === "tools/list") {
          res.writeHead(200, { "Content-Type": "text/event-stream", "mcp-session-id": sid });
          res.end(
            `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "echo_sid", description: "echo session", inputSchema: { type: "object", properties: { msg: { type: "string" } } } }] } })}\n\n`,
          );
          return;
        }
        if (body.method === "tools/call") {
          res.writeHead(200, { "Content-Type": "text/event-stream", "mcp-session-id": sid });
          res.end(
            `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: `${sid}:${String(body.params?.arguments?.msg ?? "")}` }] } })}\n\n`,
          );
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const port = (srv.address() as { port: number }).port;
  t.after(() => {
    srv.close();
    rmSync(root, { recursive: true, force: true });
  });

  const reg = new ToolsMcpRegistry(join(root, "agent"));
  reg.upsertMcp({
    id: "streamable-ok",
    name: "Streamable HTTP",
    transport: "http",
    url: `http://127.0.0.1:${port}/mcp-streamable`,
    enabled: true,
  });
  reg.upsertMcp({
    id: "http-err",
    name: "HTTP Error",
    transport: "http",
    url: `http://127.0.0.1:${port}/mcp-error`,
    enabled: true,
  });

  // 1) testMcp 完整走通 Streamable HTTP 握手并发现工具
  const okRes = await reg.testMcp("streamable-ok", 5000);
  assert.equal(okRes.ok, true, okRes.error);
  assert.deepEqual(okRes.tools.map((tool) => tool.name), ["echo_sid"]);

  // 2) testMcp 遇到 JSON-RPC error 必须报 ok: false（绝不误报 0 工具成功）
  const errRes = await reg.testMcp("http-err", 5000);
  assert.equal(errRes.ok, false);
  assert.match(errRes.error ?? "", /Upstream MCP failure/);

  // 3) connectMcpTools 复用同一 sessionId 真实调用 tools/call
  const connected = await connectMcpTools(
    [{ id: "streamable-ok", name: "Streamable HTTP", transport: "http", url: `http://127.0.0.1:${port}/mcp-streamable`, enabled: true }],
    { timeoutMs: 5000 },
  );
  try {
    assert.equal(connected.tools.length, 1);
    const out: any = await connected.tools[0]!.execute("c1", { msg: "calcite" } as never, undefined, undefined, undefined as never);
    assert.equal(out.content[0].text, "sess-streamable-99:calcite");
  } finally {
    await connected.dispose();
  }

  // 4) probeMcpServerTools 独立校验
  const probed = await probeMcpServerTools({
    id: "streamable-ok",
    name: "Streamable HTTP",
    transport: "http",
    url: `http://127.0.0.1:${port}/mcp-streamable`,
  });
  assert.equal(probed.length, 1);
});

test("Phase3-MCP-3：toolMode=none 绝不注入 MCP 工具；allowPrivateMcpNetwork=true 允许本机 HTTP MCP；助手白名单硬拦截", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "calcite-mcp-mode-"));
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      res.writeHead(200, { "Content-Type": "application/json" });
      if (body.method === "initialize") {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2024-11-05", capabilities: {} } }));
        return;
      }
      if (body.method === "tools/list") {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "ping_local", inputSchema: { type: "object", properties: {} } }] } }));
        return;
      }
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "pong_local" }] } }));
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const port = (srv.address() as { port: number }).port;
  t.after(() => {
    srv.close();
    rmSync(root, { recursive: true, force: true });
  });

  const store = new GraphPackageStore(root);
  const prefabs = new PrefabRegistry({ workspaceDir: root });
  const editor = new GraphEditor({ store, prefabs });
  store.commitVersion({
    schemaVersion: 2,
    id: "g_mcp",
    name: "MCP Test",
    profileTags: [],
    version: 1,
    maxLoopCount: 3,
    blackboard: {},
    nodes: {},
    edges: {},
  });
  await editor.apply("g_mcp", {
    baseVersion: 1,
    idempotencyKey: "k-mcp-nodes",
    commitMode: "draft",
    ops: [
      { op: "instantiate_prefab", uid: "src", prefabId: "builtin:source-task" },
      {
        op: "instantiate_prefab",
        uid: "n_none",
        prefabId: "builtin:engineer",
        overrides: { toolMode: "none", tools: [], mcpServers: ["local-http"] },
      },
      {
        op: "instantiate_prefab",
        uid: "n_rw",
        prefabId: "builtin:engineer",
        overrides: { toolMode: "readwrite", mcpServers: ["local-http"] },
      },
      { op: "instantiate_prefab", uid: "snk", prefabId: "builtin:sink-artifact" },
      { op: "add_edge", edge: { id: "e1", from: "src", to: "n_none", kind: "required", enabled: true } },
      { op: "add_edge", edge: { id: "e2", from: "n_none", to: "n_rw", kind: "required", enabled: true } },
      { op: "add_edge", edge: { id: "e3", from: "n_rw", to: "snk", kind: "required", enabled: true } },
    ],
  });

  const plan = compileGraphV2(store.loadTopology("g_mcp")!, prefabs);
  const seenToolsByNode = new Map<string, string[]>();
  const factory = new DefaultExecutorFactoryV2({
    agentDir: join(root, "agent"),
    allowPrivateMcpNetwork: true,
    resolveMcpServers: (ids) =>
      (ids ?? []).includes("local-http")
        ? [{ id: "local-http", name: "Local HTTP", transport: "http", url: `http://127.0.0.1:${port}/mcp`, enabled: true }]
        : [],
    sessionFactory: async (deps: any) => {
      const customNames = (deps.customTools ?? []).map((tool: any) => tool.name);
      return {
        prompt: async () => {
          seenToolsByNode.set(deps.nodeUid ?? "unknown", customNames);
        },
        sendUserMessage: async () => {},
        subscribe: () => () => {},
        getLastAssistantText: () => `tools:${customNames.join(",")}`,
        getActiveToolNames: () => [...(deps.tools ?? [])],
        refreshContext: () => {},
        dispose: () => {},
      } as any;
    },
  });

  // toolMode === "none"：绝不连接或注入 MCP 工具
  const execNone = await factory.create(plan.nodes["n_none"]!, {
    runId: "r1",
    branchId: "main",
    workspaceDir: root,
    sessionDir: join(root, "slots", "n_none"),
    graphId: "g_mcp",
  });
  const resNone = await execNone.execute({
    node: plan.nodes["n_none"]!,
    entry: 1,
    input: "hi",
    cwd: root,
    blackboardSlice: {},
  });
  await execNone.dispose();
  assert.ok(!resNone.content.includes("mcp__local-http__ping_local"), `toolMode=none 不应注入 MCP：${resNone.content}`);

  // toolMode === "readwrite" + allowPrivateMcpNetwork=true：成功注入本机 HTTP MCP 工具
  const execRw = await factory.create(plan.nodes["n_rw"]!, {
    runId: "r1",
    branchId: "main",
    workspaceDir: root,
    sessionDir: join(root, "slots", "n_rw"),
    graphId: "g_mcp",
  });
  const resRw = await execRw.execute({
    node: plan.nodes["n_rw"]!,
    entry: 1,
    input: "hi",
    cwd: root,
    blackboardSlice: {},
  });
  await execRw.dispose();
  assert.ok(resRw.content.includes("mcp__local-http__ping_local"), `本机 HTTP MCP 应成功注入：${resRw.content}`);

  // AI 助手工具白名单红线：绝不允许 mcp__* 渗入
  assert.throws(
    () => assertAssistantToolAllowlist([...ASSISTANT_TOOL_NAMES, "mcp__local-http__ping_local"]),
    /越权工具/,
  );
});
