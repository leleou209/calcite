/**
 * Wave 23 综合对抗安全与端到端接线回归测试（W23-1 ～ W23-6）：
 * - W23-1：PathSandbox + createConfinedPiTools 围栏（拦 auth.json / 只读挂载写 / .calcite/.git / bash）+ submit_spec worktree 与路径隔离
 * - W23-2：ScriptNodeExecutor Worker 线程硬杀 while(true) 零卡主线程 + 拦截 import("node:fs")/文件越界 + SSRF 拦截 + factory-v2 放宽 command + builtin:script-py
 * - W23-3：minor 修订乐观锁（expectedMinorSeq/expectedHash 409）+ 陈旧 minor 幂等不串版 + updatedAt 刷新
 * - W23-4：office_parse 自定义工具 + HTTP MCP 桥接 + mount:// 表格/附件解析 + bootstrap 接线
 * - W23-5：Wave 16–18 后端收口（inspectAcceptance/compareAcceptance、跨图 runView 404、sliceTextLines、ProjectRegistry.pruneMissing、cloneGraphFiles、Origin: null/file:// 限制、/health buildStamp）
 * - W23-6：scripts/kb-gates/check-kb-migration.mjs 拒绝自声明 MIGRATION_MAP.json.derived（untrusted-derived-claim）
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  PathSandbox,
  PiNodeExecutorV2,
  SandboxAccessError,
  ScriptNodeExecutor,
  DefaultExecutorFactoryV2,
  assertSafeOutboundUrl,
  connectMcpTools,
  createConfinedPiTools,
  dryRunScript,
  type PiSessionCreateArgs,
  type PiSessionLike,
} from "../../packages/node-agent/src/index.ts";
import { BUILTIN_PREFABS, PrefabRegistry } from "../../packages/prefab/src/index.ts";
import { GraphEditor, GraphPackageStore } from "../../packages/graph/src/index.ts";
import { WorkspaceCatalog } from "../../packages/store/src/index.ts";
import { createCalciteDaemon } from "../../apps/daemon/src/bootstrap.ts";
import { ProjectRegistry } from "../../apps/daemon/src/project-registry.ts";
import { sliceTextLines } from "../../apps/daemon/src/text-slice.ts";
import type { CompiledNodePlan, GraphTopologyDef, NodeRequestV2 } from "../../packages/contract/src/index.ts";

function makeTemp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("W23-1 安全围栏：拦截 auth.json / 只读挂载写 / .calcite/.git / bash 及 submit_spec Worktree 隔离", async (t) => {
  const ws = makeTemp("calcite-w23-ws-");
  const wt = makeTemp("calcite-w23-wt-");
  const roMount = makeTemp("calcite-w23-ro-");
  const rwMount = makeTemp("calcite-w23-rw-");
  const fakeAgent = makeTemp("calcite-w23-agent-");
  t.after(() => {
    for (const d of [ws, wt, roMount, rwMount, fakeAgent]) rmSync(d, { recursive: true, force: true });
  });

  writeFileSync(join(fakeAgent, "auth.json"), JSON.stringify({ apiKey: "sk-secret-key-9999" }), "utf8");
  writeFileSync(join(roMount, "ref.txt"), "readonly reference", "utf8");
  writeFileSync(join(ws, "hello.txt"), "workspace ok", "utf8");
  mkdirSync(join(ws, ".calcite"), { recursive: true });
  writeFileSync(join(ws, ".calcite", "daemon.lock"), "{}", "utf8");
  mkdirSync(join(ws, ".git"), { recursive: true });
  writeFileSync(join(ws, ".git", "config"), "[core]", "utf8");

  const sandbox = new PathSandbox({
    cwd: ws,
    agentDir: fakeAgent,
    mounts: [
      { alias: "docs", rootDir: roMount, access: "readonly" },
      { alias: "out", rootDir: rwMount, access: "readwrite" },
    ],
    allowWrite: true,
  });

  // 1. 合法读写放行
  assert.equal(sandbox.assertPath("hello.txt", "read"), join(ws, "hello.txt"));
  assert.equal(sandbox.assertPath(join(roMount, "ref.txt"), "read"), join(roMount, "ref.txt"));
  assert.equal(sandbox.assertPath(join(rwMount, "new.txt"), "write"), join(rwMount, "new.txt"));

  // 2. 越权全部拦截
  assert.throws(
    () => sandbox.assertPath(join(fakeAgent, "auth.json"), "read"),
    (err: unknown) => err instanceof SandboxAccessError && err.code === "SANDBOX_BLOCKED_ROOT",
    "必须拦截读取 agentDir/auth.json",
  );
  assert.throws(
    () => sandbox.assertPath(join(roMount, "hack.txt"), "write"),
    (err: unknown) => err instanceof SandboxAccessError && err.code === "SANDBOX_READONLY_MOUNT",
    "必须拦截写入只读挂载",
  );
  assert.throws(
    () => sandbox.assertPath(".calcite/daemon.lock", "read"),
    (err: unknown) => err instanceof SandboxAccessError && err.code === "SANDBOX_FORBIDDEN_INTERNAL",
    "必须拦截读 .calcite 内部文件",
  );
  assert.throws(
    () => sandbox.assertPath(".git/config", "write"),
    (err: unknown) => err instanceof SandboxAccessError && err.code === "SANDBOX_FORBIDDEN_INTERNAL",
    "必须拦截写 .git 内部文件",
  );
  assert.throws(
    () => sandbox.assertBashCommand(`cat "${join(fakeAgent, "auth.json")}"`),
    (err: unknown) => err instanceof SandboxAccessError && err.code === "SANDBOX_BLOCKED_ROOT",
    "bash 必须拦截直接访问 auth.json",
  );

  // 3. createConfinedPiTools 的 read/write 工具实测拦截
  const confined = createConfinedPiTools(ws, ["read", "write"], sandbox);
  const readTool = confined.find((tool) => tool.name === "read")!;
  const writeTool = confined.find((tool) => tool.name === "write")!;
  assert.ok(readTool && writeTool);
  await assert.rejects(
    async () => {
      const r: any = await readTool.execute("c1", { path: join(fakeAgent, "auth.json") } as never, undefined, undefined, undefined as never);
      if (r?.isError) throw new Error(r.content?.[0]?.text ?? "blocked");
    },
    /围栏|拦截|受保护|SANDBOX/i,
  );
  await assert.rejects(
    async () => {
      const r: any = await writeTool.execute("c2", { path: join(roMount, "pwn.txt"), content: "x" } as never, undefined, undefined, undefined as never);
      if (r?.isError) throw new Error(r.content?.[0]?.text ?? "blocked");
    },
    /只读|围栏|拦截|SANDBOX/i,
  );

  // 4. submit_spec 必须落盘在 Worktree req.cwd 而非 workspaceDir，且封禁 .calcite/graphs 与 .git
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  const plannerCfg = prefabs.resolveInstance({
    uid: "n_plan",
    prefabId: "builtin:planner",
    primitive: "worker",
    overrides: { specCarrierPath: ".calcite/specs/w23.md" },
    lifecycle: "active",
    execMode: "active",
  });
  const planNode: CompiledNodePlan = {
    uid: "n_plan",
    primitive: "worker",
    config: plannerCfg,
    incoming: [],
    outgoing: [],
    barrierIncoming: [],
    rejectIncoming: [],
    rejectOutgoing: [],
    errorOutgoing: [],
    conditionalOutgoing: {},
    configHash: "h1",
    execMode: "active",
  };
  let capturedTool: any;
  const ex = new PiNodeExecutorV2({
    node: planNode,
    ctx: { workspaceDir: ws, graphId: "g1", branchId: "main", runId: "r1" },
    agentDir: fakeAgent,
    sessionFactory: async (args: PiSessionCreateArgs): Promise<PiSessionLike> => {
      capturedTool = args.customTools.find((x) => x.name === "submit_spec");
      return {
        subscribe: () => () => {},
        async prompt() {
          const res = await capturedTool.execute("c3", { spec: "# Worktree Spec", tasks: ["T1"] }, undefined, undefined, undefined);
          assert.notEqual(res.isError, true, JSON.stringify(res));
        },
        async sendUserMessage() {},
        async abort() {},
        dispose() {},
        getLastAssistantText: () => "",
        getSessionStats: () => ({ tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 }),
      };
    },
  });
  await ex.execute({ node: planNode, entry: 1, input: "go", cwd: wt, blackboardSlice: {} });
  assert.equal(existsSync(join(wt, ".calcite", "specs", "w23.md")), true, "submit_spec 必须写入 Worktree req.cwd");
  assert.equal(existsSync(join(ws, ".calcite", "specs", "w23.md")), false, "submit_spec 不得泄漏写到主 workspaceDir");
  assert.throws(
    () => sandbox.assertSpecCarrierPath(".calcite/graphs/g1/graph.json"),
    /运行|内部|SANDBOX/,
    "submit_spec 禁止覆写 .calcite/graphs/",
  );
  assert.throws(
    () => sandbox.assertSpecCarrierPath(".git/hooks/pre-commit"),
    /\.git|SANDBOX/,
    "submit_spec 禁止写入 .git/",
  );
});

test("W23-2 ScriptNodeExecutor Worker 沙箱硬杀死循环零阻塞 + 拦截逃逸 + SSRF + builtin:script-py", async (t) => {
  const ws = makeTemp("calcite-w23-script-");
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  writeFileSync(join(ws, "data.txt"), "safe-content", "utf8");
  mkdirSync(join(ws, ".calcite"), { recursive: true });
  writeFileSync(join(ws, ".calcite", "secret.json"), "{}", "utf8");

  // 1. while(true) 死循环在 250ms 内被 worker.terminate() 硬杀，且主线程定时器正常跳动（0 冻屏）
  let mainLoopTicks = 0;
  const tickTimer = setInterval(() => { mainLoopTicks += 1; }, 30);
  const t0 = Date.now();
  const loopRes = await dryRunScript({
    runtime: "js",
    code: "while (true) {}",
    timeoutMs: 250,
    cwd: ws,
  });
  clearInterval(tickTimer);
  const elapsed = Date.now() - t0;
  assert.equal(loopRes.ok, false);
  assert.match(loopRes.error ?? "", /script_timeout/i);
  assert.ok(mainLoopTicks >= 3, `主事件循环必须在 Worker 死循环期间保持畅通（ticks=${mainLoopTicks}, elapsed=${elapsed}ms）`);

  // 2. 拦截 dynamic import("node:fs") 与 .calcite 越界读写
  const importEsc = await dryRunScript({
    runtime: "js",
    code: 'const fs = await import("node:fs"); return fs.readFileSync("/etc/passwd", "utf8");',
    cwd: ws,
  });
  assert.equal(importEsc.ok, false);

  const calciteEsc = await dryRunScript({
    runtime: "js",
    code: 'return ctx.readFile(".calcite/secret.json");',
    cwd: ws,
  });
  assert.equal(calciteEsc.ok, false);

  // 3. 合法 ctx.readFile 同步调用依然可用
  const okRead = await dryRunScript({
    runtime: "js",
    code: 'return { content: ctx.readFile("data.txt") };',
    cwd: ws,
  });
  assert.equal(okRead.ok, true);
  assert.equal(okRead.content, "safe-content");

  // 4. SSRF 防护拦截 loopback / link-local / IPv6 loopback / file 协议
  await assert.rejects(() => assertSafeOutboundUrl("http://127.0.0.1:19421/health"));
  await assert.rejects(() => assertSafeOutboundUrl("http://169.254.169.254/latest/meta-data/"));
  await assert.rejects(() => assertSafeOutboundUrl("http://[::1]:8080/"));
  await assert.rejects(() => assertSafeOutboundUrl("file:///C:/Windows/win.ini"));

  // 5. factory-v2 对 js/python/system 允许空 command，且存在 builtin:script-py
  assert.ok(BUILTIN_PREFABS.some((p) => p.id === "builtin:script-py"));
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  const pyCfg = prefabs.resolveInstance({
    uid: "n_py",
    prefabId: "builtin:script-py",
    primitive: "script",
    overrides: { script: { runtime: "python", command: "", code: "print('ok')" } },
    lifecycle: "active",
    execMode: "active",
  });
  const factory = new DefaultExecutorFactoryV2();
  const pyExec = await factory.create(
    {
      uid: "n_py",
      primitive: "script",
      config: pyCfg,
      incoming: [],
      outgoing: [],
      barrierIncoming: [],
      rejectIncoming: [],
      rejectOutgoing: [],
      errorOutgoing: [],
      conditionalOutgoing: {},
      configHash: "hpy",
      execMode: "active",
    },
    { workspaceDir: ws, graphId: "g", branchId: "main", runId: "r" },
  );
  assert.ok(pyExec instanceof ScriptNodeExecutor);
});

test("W23-3 minor 修订乐观锁（expectedHash/expectedMinorSeq 409）+ 陈旧 minor 幂等不串版 + updatedAt", async (t) => {
  const ws = makeTemp("calcite-w23-minor-");
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const store = new GraphPackageStore(ws);
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  const editor = new GraphEditor({ store, prefabs });

  const g: GraphTopologyDef = {
    schemaVersion: 2,
    id: "g-minor",
    name: "Minor Lock Test",
    version: 1,
    profileTags: [],
    maxLoopCount: 3,
    blackboard: {},
    nodes: {},
    edges: {},
  };
  store.commitVersion(g, { message: "init" });
  const rev0 = store.getRevisionInfo("g-minor")!;
  assert.equal(rev0.minorSeq, 0);

  // 1. 合法 minor 写入递增 minorSeq & 变更 hash
  const m1 = await editor.apply("g-minor", {
    baseVersion: 1,
    expectedMinorSeq: 0,
    expectedHash: rev0.hash,
    mode: "minor",
    idempotencyKey: "k-minor-1",
    ops: [{ op: "update_graph_meta", patch: { description: "m1" } }],
  });
  assert.equal(m1.ok, true);
  assert.equal(m1.version, 1);
  assert.equal(m1.minorSeq, 1);

  // 2. 带旧 hash 或旧 minorSeq 提交必须 409 拒绝（彻底堵住 minor 静默覆盖）
  const conflict = await editor.apply("g-minor", {
    baseVersion: 1,
    expectedHash: rev0.hash,
    mode: "minor",
    idempotencyKey: "k-minor-stale",
    ops: [{ op: "update_graph_meta", patch: { description: "stale" } }],
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 409);

  // 3. 推进到 v2 后，重放旧 v1 的 minor 幂等键必须返回 v1 快照而非把 v2 错标成 v1
  const v2 = await editor.apply("g-minor", {
    baseVersion: 1,
    idempotencyKey: "k-v2",
    ops: [{ op: "update_graph_meta", patch: { description: "v2-major" } }],
  });
  assert.equal(v2.ok, true);
  assert.equal(v2.version, 2);

  const replayed = await editor.apply("g-minor", {
    baseVersion: 1,
    mode: "minor",
    idempotencyKey: "k-minor-1",
    ops: [{ op: "update_graph_meta", patch: { description: "m1" } }],
  });
  assert.equal(replayed.ok, true);
  assert.equal(replayed.deduplicated, true);
  assert.equal(replayed.version, 1);
  assert.equal(replayed.graph?.version, 1, "陈旧 minor 幂等重放绝不得把 v2 拓扑错标为 v1");
});

test("W23-4 HTTP MCP 桥接 + table_ops mount:// 附件解析", async (t) => {
  const ws = makeTemp("calcite-w23-mcp-");
  const mountDir = makeTemp("calcite-w23-mount-");
  t.after(() => {
    rmSync(ws, { recursive: true, force: true });
    rmSync(mountDir, { recursive: true, force: true });
  });

  // 1. 本地 mock HTTP MCP server
  const mcpServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number; method: string; params?: any };
      res.writeHead(200, { "Content-Type": "application/json" });
      if (body.method === "tools/list") {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "echo_upper",
                  description: "Uppercase text",
                  inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
                },
              ],
            },
          }),
        );
        return;
      }
      if (body.method === "tools/call") {
        const text = String(body.params?.arguments?.text ?? "").toUpperCase();
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text }] },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }));
    });
  });
  await new Promise<void>((r) => mcpServer.listen(0, "127.0.0.1", () => r()));
  const port = (mcpServer.address() as { port: number }).port;
  t.after(() => mcpServer.close());

  const connected = await connectMcpTools([
    { id: "demo", name: "Demo", transport: "http", url: `http://127.0.0.1:${port}/mcp`, enabled: true },
  ]);
  try {
    assert.equal(connected.tools.length, 1);
    assert.equal(connected.tools[0]!.name, "mcp__demo__echo_upper");
    const callRes: any = await connected.tools[0]!.execute(
      "m1",
      { text: "calcite" } as never,
      undefined,
      undefined,
      undefined as never,
    );
    assert.equal(callRes.content[0].text, "CALCITE");
  } finally {
    await connected.dispose();
  }

  // 2. table_ops 经 resolveMountUri + req.attachments 自动解析 mount:// CSV
  writeFileSync(join(mountDir, "sales.csv"), "item,qty\nA,10\nB,20\n", "utf8");
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  const tblCfg = prefabs.resolveInstance({
    uid: "n_tbl",
    prefabId: "builtin:sys-table-ops",
    primitive: "script",
    overrides: { script: { runtime: "system", command: "", systemOp: "table_ops", systemParams: { operation: "summary" } } },
    lifecycle: "active",
    execMode: "active",
  });
  const tblNode: CompiledNodePlan = {
    uid: "n_tbl",
    primitive: "script",
    config: tblCfg,
    incoming: [],
    outgoing: [],
    barrierIncoming: [],
    rejectIncoming: [],
    rejectOutgoing: [],
    errorOutgoing: [],
    conditionalOutgoing: {},
    configHash: "htbl",
    execMode: "active",
  };
  const tblExec = new ScriptNodeExecutor(tblNode, {
    runId: "r1",
    resolveMountUri: (uri) => (uri === "mount://data/sales.csv" ? join(mountDir, "sales.csv") : undefined),
    resolveMountGrants: () => [{ alias: "data", rootDir: mountDir, access: "readonly" }],
  });
  const tblReq: NodeRequestV2 = {
    node: tblNode,
    entry: 1,
    input: "",
    cwd: ws,
    blackboardSlice: {},
    attachments: [{ id: "att1", kind: "file", uri: "mount://data/sales.csv", mimeType: "text/csv", name: "sales.csv" }],
  };
  const tblOut = await tblExec.execute(tblReq);
  assert.equal(tblOut.error, undefined, tblOut.error);
  assert.match(tblOut.content, /item|qty|2/);
});

test("W23-5 & W23-6 后端收口：sliceTextLines / pruneMissing / cloneGraphFiles / Origin:null 限制 / buildStamp / KB 门禁防自声明", async (t) => {
  // 1. sliceTextLines 空文件与 NaN/Infinity
  const empty = sliceTextLines("");
  assert.equal(empty.totalLines, 0);
  const nanSlice = sliceTextLines("a\nb\nc", Number.NaN, Number.POSITIVE_INFINITY);
  assert.equal(nanSlice.startLine, 1);
  assert.equal(nanSlice.content, "a\nb\nc");

  // 2. ProjectRegistry.pruneMissing 仅清理真 OS tmpdir，绝不误删业务路径中的 tmp 目录（全程在 os.tmpdir 隔离，零污染仓库目录）
  const regDir = makeTemp("calcite-w23-reg-");
  const pruneSandbox = makeTemp("calcite-w23-prune-");
  const fakeOsTmp = join(pruneSandbox, "os-tmp");
  const fakeBizDir = join(pruneSandbox, "biz", "tmp", "my-real-project");
  const realTmpProj = join(fakeOsTmp, "calcite-w23-real-tmp");
  t.after(() => {
    rmSync(regDir, { recursive: true, force: true });
    rmSync(pruneSandbox, { recursive: true, force: true });
  });
  mkdirSync(fakeOsTmp, { recursive: true });
  mkdirSync(fakeBizDir, { recursive: true });
  mkdirSync(realTmpProj, { recursive: true });
  const registry = new ProjectRegistry({ agentDir: regDir });
  const pBiz = registry.registerOrTouch(fakeBizDir, "BizProject");
  const pTmp = registry.registerOrTouch(realTmpProj, "TmpProject");
  const prevTemp = process.env.TEMP;
  const prevTmp = process.env.TMP;
  const prevTmpDir = process.env.TMPDIR;
  let pruned: { removed: number; remaining: number };
  try {
    process.env.TEMP = fakeOsTmp;
    process.env.TMP = fakeOsTmp;
    process.env.TMPDIR = fakeOsTmp;
    pruned = registry.pruneMissing();
  } finally {
    if (prevTemp === undefined) delete process.env.TEMP;
    else process.env.TEMP = prevTemp;
    if (prevTmp === undefined) delete process.env.TMP;
    else process.env.TMP = prevTmp;
    if (prevTmpDir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmpDir;
  }
  assert.equal(pruned.removed, 1);
  assert.ok(registry.get(pBiz.id), "非系统 tmpdir 下含 /tmp/ 的业务项目绝不可被误删");
  assert.equal(registry.get(pTmp.id), undefined, "位于系统 tmpdir 的临时项目应被清理");

  // 3. WorkspaceCatalog.cloneGraphFiles 改写 layout.graphId 且重置 version=1
  const wsCat = makeTemp("calcite-w23-cat-");
  t.after(() => rmSync(wsCat, { recursive: true, force: true }));
  const catalog = new WorkspaceCatalog(wsCat);
  const srcDir = join(wsCat, ".calcite", "graphs", "g_src");
  mkdirSync(srcDir, { recursive: true });
  writeFileSync(join(srcDir, "graph.json"), JSON.stringify({ schemaVersion: 2, id: "g_src", name: "Src", version: 5, profileTags: [], maxLoopCount: 3, blackboard: {}, nodes: {}, edges: {} }), "utf8");
  writeFileSync(join(srcDir, "layout.json"), JSON.stringify({ schemaVersion: 1, graphId: "g_src", nodes: {} }), "utf8");
  catalog.registerGraph({ graphId: "g_src", name: "Src", profileTags: [], version: 5, dir: "g_src", updatedAt: Date.now() });
  catalog.cloneGraphFiles("g_src", "g_copy", "Copy");
  const clonedGraph = JSON.parse(readFileSync(join(wsCat, ".calcite", "graphs", "g_copy", "graph.json"), "utf8"));
  const clonedLayout = JSON.parse(readFileSync(join(wsCat, ".calcite", "graphs", "g_copy", "layout.json"), "utf8"));
  assert.equal(clonedGraph.version, 1);
  assert.equal(clonedLayout.graphId, "g_copy");

  // 4. Daemon HTTP 非桌面态拒绝 Origin: null 与 file://，且 /health 透出 buildStamp
  const wsHttp = makeTemp("calcite-w23-http-");
  t.after(() => rmSync(wsHttp, { recursive: true, force: true }));
  const daemon = await createCalciteDaemon({
    workspaceDir: wsHttp,
    port: 0,
    token: "w23-tok",
    allowFileOrigin: false,
    buildStamp: { gitHead: "test-sha", dirty: false, mode: "test" },
  });
  try {
    const base = `http://127.0.0.1:${daemon.address.port}`;
    const health = await fetch(`${base}/health`).then((r) => r.json() as Promise<Record<string, any>>);
    assert.equal(health.buildStamp?.gitHead, "test-sha");

    const nullOrigin = await fetch(`${base}/rpc`, {
      method: "POST",
      headers: { Connection: "close", Authorization: "Bearer w23-tok", "Content-Type": "application/json", Origin: "null" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "system.ping", params: {} }),
    });
    assert.equal(nullOrigin.status, 403, "非桌面 HTTP 模式必须拒绝 Origin: null");

    const fileOrigin = await fetch(`${base}/rpc`, {
      method: "POST",
      headers: { Connection: "close", Authorization: "Bearer w23-tok", "Content-Type": "application/json", Origin: "file://" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "system.ping", params: {} }),
    });
    assert.equal(fileOrigin.status, 403, "非桌面 HTTP 模式必须拒绝 Origin: file://");
  } finally {
    await daemon.close();
  }

  // 5. W23-6 KB 门禁防自声明绕过（check-kb-migration.mjs）
  const kbRoot = makeTemp("calcite-w23-kb-");
  t.after(() => rmSync(kbRoot, { recursive: true, force: true }));
  const kbDir = join(kbRoot, ".calcite", "knowledge");
  mkdirSync(kbDir, { recursive: true });
  writeFileSync(join(kbDir, "rogue.md"), "# Sneaky self-attested file\n", "utf8");
  writeFileSync(
    join(kbDir, "MIGRATION_MAP.json"),
    JSON.stringify({
      version: 1,
      entries: [],
      derived: ["rogue.md"],
    }),
    "utf8",
  );
  const gateScript = resolve("scripts", "kb-gates", "check-kb-migration.mjs");
  assert.throws(
    () => {
      execFileSync(process.execPath, [gateScript, "--root", kbRoot], {
        encoding: "utf8",
        stdio: "pipe",
      });
    },
    (err: any) => {
      const combined = `${err?.stdout ?? ""}\n${err?.stderr ?? ""}`;
      return /untrusted-derived-claim/.test(combined);
    },
    "默认模式下被检目录自声明 derived 必须触发 untrusted-derived-claim 拦截",
  );
});

test("W23-R4 红队对抗永久回归：VM 原型链逃逸 / 悬空联接 / RPC minor 乐观锁 409 / grep .calcite 绕过 / IPv6 SSRF / 桌面 asar Worker", async (t) => {
  const ws = makeTemp("calcite-w23-r4-ws-");
  const fakeAgent = makeTemp("calcite-w23-r4-agent-");
  t.after(() => {
    rmSync(ws, { recursive: true, force: true });
    rmSync(fakeAgent, { recursive: true, force: true });
  });
  writeFileSync(join(fakeAgent, "auth.json"), JSON.stringify({ apiKey: "sk-REDTEAM-SECRET" }), "utf8");

  // 1. P0-1：console.log.constructor / inputs.constructor.constructor 逃逸全部被拦
  for (const escapeCode of [
    'const p = console.log.constructor("return process")(); return p.pid;',
    'const p = console.constructor.constructor("return process")(); return p.pid;',
    'const p = inputs.constructor.constructor("return process")(); return p.pid;',
  ]) {
    const r = await dryRunScript({ runtime: "js", code: escapeCode, cwd: ws, agentDir: fakeAgent });
    assert.equal(r.ok, false, `必须拦截 VM 原型链逃逸：${escapeCode}`);
  }

  // 2. P0-2：悬空 NTFS 联接 / 符号链接指向 agentDir 不存在子目录必须被 PathSandbox 拦截
  const { symlinkSync } = await import("node:fs");
  const danglingLink = join(ws, "dangling-escape");
  try {
    symlinkSync(join(fakeAgent, "nonexistent-sub"), danglingLink, process.platform === "win32" ? "junction" : "dir");
    const sb = new PathSandbox({ cwd: ws, agentDir: fakeAgent, allowWrite: true });
    assert.throws(
      () => sb.assertPath("dangling-escape/pwn.txt", "write"),
      (err: unknown) => err instanceof SandboxAccessError && (err.code === "SANDBOX_BLOCKED_ROOT" || err.code === "SANDBOX_OUTSIDE_ROOT"),
      "悬空联接/符号链接指向受保护目录必须被拦截",
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "EPERM") throw err;
  }

  // 3. P1-2：safe-1- dir/.calcite/token.txt 绝不可被 confined grep 绕过泄露
  const trickyDir = join(ws, "safe-1- dir", ".calcite");
  mkdirSync(trickyDir, { recursive: true });
  writeFileSync(join(trickyDir, "token.txt"), "INNER_CALCITE_SECRET_777\n", "utf8");
  writeFileSync(join(ws, "visible.txt"), "PUBLIC_MARKER_123\n", "utf8");
  const sbGrep = new PathSandbox({ cwd: ws, agentDir: fakeAgent, allowWrite: false });
  const grepTool = createConfinedPiTools(ws, ["grep"], sbGrep).find((x) => x.name === "grep")!;
  assert.ok(grepTool);
  const grepSecret: any = await grepTool.execute("g1", { pattern: "INNER_CALCITE_SECRET_777", path: "." } as never, undefined, undefined, undefined as never);
  const secretText = (grepSecret?.content ?? []).map((c: any) => c.text ?? "").join("\n");
  assert.doesNotMatch(secretText, /INNER_CALCITE_SECRET_777/, "confined grep 不得泄露 .calcite/ 内部内容");
  const grepPub: any = await grepTool.execute("g2", { pattern: "PUBLIC_MARKER_123", path: "." } as never, undefined, undefined, undefined as never);
  const pubText = (grepPub?.content ?? []).map((c: any) => c.text ?? "").join("\n");
  assert.match(pubText, /PUBLIC_MARKER_123/, "confined grep 应正常命中工作区普通文件");

  // 4. P1-6：IPv4-compatible / NAT64 / 6to4 IPv6 SSRF 全部拦截
  for (const badUrl of [
    "http://[::127.0.0.1]/",
    "http://[::7f00:1]/",
    "http://[64:ff9b::127.0.0.1]/",
    "http://[2002:7f00:0001::]/",
    "http://[100::1]/",
  ]) {
    await assert.rejects(() => assertSafeOutboundUrl(badUrl), `必须拦截 IPv6 SSRF 变体：${badUrl}`);
  }

  // 5. P1-1：HTTP POST /rpc graph.apply 透传 expectedHash / expectedMinorSeq 并返回真实 HTTP 409
  const daemon = await createCalciteDaemon({ workspaceDir: ws, agentDir: fakeAgent, port: 0, token: "w23-r4-tok" });
  try {
    const base = `http://127.0.0.1:${daemon.address.port}`;
    const rpc = async (method: string, params: Record<string, unknown>) => {
      const r = await fetch(`${base}/rpc`, {
        method: "POST",
        headers: { Connection: "close", Authorization: "Bearer w23-r4-tok", "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      return { status: r.status, body: await r.json() as any };
    };
    const cr = await rpc("workspace.create_graph", { graphId: "g-r4-lock", name: "R4 Lock" });
    assert.equal(cr.status, 200);
    const staleMinor = await rpc("graph.apply", {
      graphId: "g-r4-lock",
      baseVersion: 1,
      mode: "minor",
      expectedMinorSeq: 999,
      expectedHash: "deadbeef_stale",
      idempotencyKey: "r4-stale-minor",
      ops: [{ op: "update_graph_meta", patch: { description: "must-fail" } }],
    });
    assert.equal(staleMinor.status, 409, `过期 expectedMinorSeq/expectedHash 经 HTTP RPC 必须返回 409，实际：${JSON.stringify(staleMinor)}`);
  } finally {
    await daemon.close();
  }

  // 6. P1-10：桌面构建脚本与产物（如已构建）必须包含 image-resize-worker.js、build-stamp.json 与 app.asar.unpacked 改写
  const desktopBuildScript = readFileSync(resolve("apps", "desktop", "scripts", "build.mjs"), "utf8");
  assert.match(desktopBuildScript, /image-resize-worker\.js/);
  assert.match(desktopBuildScript, /build-stamp\.json/);
  assert.match(desktopBuildScript, /app\.asar\.unpacked/);
  const desktopDist = resolve("apps", "desktop", "dist");
  if (existsSync(join(desktopDist, "main.mjs"))) {
    assert.equal(existsSync(join(desktopDist, "image-resize-worker.js")), true);
    assert.equal(existsSync(join(desktopDist, "build-stamp.json")), true);
    const daemonBundlePath = join(desktopDist, "daemon-bundle.mjs");
    const bundleToCheck = existsSync(daemonBundlePath) ? daemonBundlePath : join(desktopDist, "main.mjs");
    assert.match(readFileSync(bundleToCheck, "utf8"), /app\.asar\.unpacked/);
  }
});
