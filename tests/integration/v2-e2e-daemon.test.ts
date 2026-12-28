/**
 * 真实端到端全链路联调：真实 Git 仓库 + 真实 HTTP JSON-RPC + 真实 SSE + 零 LLM。
 * 覆盖 workspace/graph/run/archive/branch/copilot/close 完整产品闭环。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExecutorFactoryV2,
  ExecutorCreateContextV2,
  GraphOp,
  NodeExecutorV2,
  NodeRequestV2,
  NodeResultV2,
  RuntimeEvent,
} from "@calcite/contract";
import { createCalciteDaemon, type CalciteDaemon } from "@calcite/daemon";

const TOKEN = "e2e-token";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "calcite-e2e-"));
}

/** Windows 上测试结束瞬间 git/杀软可能短暂持有临时目录句柄，清理按瞬态锁重试。 */
async function removeTempWorkspace(dir: string): Promise<void> {
  const transient = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"]);
  for (let attempt = 0; ; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (!code || !transient.has(code) || attempt >= 19) throw err;
      await new Promise((resolve) => setTimeout(resolve, 150 + attempt * 100));
    }
  }
}

function git(ws: string, ...args: string[]): void {
  execFileSync("git", args, { cwd: ws, stdio: "ignore" });
}

async function rpc(base: string, method: string, params?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}/rpc`, {
    method: "POST",
    headers: { Connection: "close", "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ id: 1, method, params }),
  });
  return { status: res.status, body: await res.json() };
}

async function readSseUntil(base: string, path: string, predicate: (ev: RuntimeEvent) => boolean, timeoutMs = 60000): Promise<RuntimeEvent[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${base}${path}`, {
      headers: { Connection: "close", Authorization: `Bearer ${TOKEN}` },
      signal: controller.signal,
    });
    assert.equal(res.status, 200, `SSE 应 200，实际 ${res.status}`);
    const reader = (res.body as any).getReader() as ReadableStreamDefaultReader<Uint8Array>;
    const decoder = new TextDecoder();
    let buf = "";
    const events: RuntimeEvent[] = [];
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data: ")) continue;
        const ev = JSON.parse(line.slice(6)) as RuntimeEvent;
        events.push(ev);
        if (predicate(ev)) return events;
      }
    }
    return events;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function waitRunView(base: string, runId: string, timeoutMs = 60000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { body } = await rpc(base, "run.view", { runId });
    if (body.result && ["completed", "failed", "blocked", "cancelled"].includes(body.result.status)) {
      return body.result;
    }
    if (Date.now() > deadline) throw new Error(`run.view 超时：${JSON.stringify(body).slice(0, 200)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function makeExecutorFactory(log: { engineerExisted: boolean[] }): ExecutorFactoryV2 {
  let engineerRuns = 0;
  return {
    async create(node, ctx: ExecutorCreateContextV2): Promise<NodeExecutorV2> {
      return {
        nodeUid: node.uid,
        async execute(req: NodeRequestV2): Promise<NodeResultV2> {
          if (req.node.uid === "e") {
            const file = join(ctx.workspaceDir, "engineer-output.md");
            log.engineerExisted.push(existsSync(file));
            engineerRuns += 1;
            writeFileSync(file, `engineer:v${engineerRuns}`);
            return { content: `已写入 engineer-output.md（第 ${engineerRuns} 次）` };
          }
          if (req.node.uid === "i") {
            return {
              content: "验收通过",
              verdict: "PASS",
              route: "pass",
              conditions: [{ criterion: "工程完成", met: true }],
            };
          }
          return { content: req.input === "" ? req.node.uid : req.input };
        },
        async reset(): Promise<void> {},
        refresh(): void {},
        dispose(): void {},
      };
    },
  };
}

function makeCopilotRunner() {
  return {
    async createSession(deps: { tools: Array<{ name: string; execute: (...args: any[]) => Promise<any> }> }) {
      return {
        async run(): Promise<void> {
          const tool = deps.tools.find((t) => t.name === "submit_proposal");
          assert.ok(tool, "copilot 工具集必须含 submit_proposal");
          await tool.execute(
            "call-1",
            {
              summary: "copilot 更新图名",
              ops: [{ op: "update_graph_meta", patch: { name: "由 copilot 改名" } }] as GraphOp[],
            },
            undefined,
            undefined,
            {},
          );
        },
        getActiveToolNames: () => ["list_prefabs", "inspect_node", "validate_ops", "submit_proposal"],
        getLastAssistantText: () => "",
        async dispose(): Promise<void> {},
      };
    },
  };
}

test("v2 端到端：真实 Git + HTTP + SSE 全链路闭环（零 LLM）", async () => {
  const ws = tmp();
  git(ws, "init", "-q");
  git(ws, "config", "user.email", "e2e@localhost");
  git(ws, "config", "user.name", "e2e");
  writeFileSync(join(ws, "README.md"), "# e2e\n");
  git(ws, "add", "-A");
  git(ws, "commit", "-q", "-m", "init");

  const log = { engineerExisted: [] as boolean[] };
  const daemon: CalciteDaemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: TOKEN,
    executorFactory: makeExecutorFactory(log),
    copilotRunner: makeCopilotRunner(),
    version: "e2e-1.0.0",
  });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    // ── 1. workspace.create_graph + graph.apply（409 / 422）──
    const created = await rpc(base, "workspace.create_graph", { graphId: "g1", name: "端到端" });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(created.body.result.graphId, "g1");

    const ops: GraphOp[] = [
      { op: "instantiate_prefab", uid: "s", prefabId: "builtin:source-task" },
      { op: "instantiate_prefab", uid: "e", prefabId: "builtin:engineer" },
      { op: "instantiate_prefab", uid: "i", prefabId: "builtin:inspector" },
      { op: "instantiate_prefab", uid: "k", prefabId: "builtin:sink-artifact" },
      { op: "add_edge", edge: { id: "e1", from: "s", to: "e", kind: "required", enabled: true } },
      { op: "add_edge", edge: { id: "e2", from: "e", to: "i", kind: "required", enabled: true } },
      { op: "add_edge", edge: { id: "e3", from: "i", to: "k", kind: "required", enabled: true } },
    ];
    const applied = await rpc(base, "graph.apply", { graphId: "g1", baseVersion: 1, idempotencyKey: "k-init", ops });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    assert.equal(applied.body.result.ok, true);
    assert.equal(applied.body.result.version, 2);

    const conflict = await rpc(base, "graph.apply", { graphId: "g1", baseVersion: 1, idempotencyKey: "k-2", ops });
    assert.equal(conflict.status, 409, "过期 baseVersion 应 409");
    assert.equal(conflict.body.error.data.domainCode, "GRAPH_VERSION_CONFLICT");

    const invalid = await rpc(base, "graph.apply", {
      graphId: "g1",
      baseVersion: 2,
      idempotencyKey: "k-3",
      ops: [{ op: "add_edge", edge: { id: "bad", from: "nope", to: "e", kind: "required", enabled: true } } as GraphOp],
    });
    assert.equal(invalid.status, 422, "非法 op 应 422");
    assert.equal(invalid.body.error.data.domainCode, "GRAPH_VALIDATION_FAILED");

    // ── 2. SSE + run.start + run.view ──
    const started = await rpc(base, "run.start", {
      graphId: "g1",
      branchId: "main",
      goal: { text: "端到端目标", source: "user_supplied" },
    });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const runId = started.body.result.runId as string;
    assert.ok(runId, "run.start 必须返回 runId");

    const sseEvents = await readSseUntil(base, `/events/stream?runId=${runId}&afterSeq=0`, (ev) => ev.type === "run_ended");
    const seqs = sseEvents.map((e) => e.seq);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), "SSE seq 应升序");
    for (let i = 1; i < seqs.length; i++) assert.ok(seqs[i]! > seqs[i - 1]!, "SSE 事件严格递增不重复");
    assert.ok(sseEvents.some((e) => e.type === "run_started"), "应含 run_started");
    assert.ok(sseEvents.some((e) => e.type === "run_ended"), "应含 run_ended");

    const view = await waitRunView(base, runId);
    assert.equal(view.derived, true, "run.view 必须派生");
    assert.equal(view.status, "completed", `运行应完成，实际 ${view.status}`);
    assert.equal(view.runId, runId);
    assert.equal(view.goal.source, "user_supplied");
    assert.equal(view.goal.text, "端到端目标");
    assert.ok(existsSync(join(ws, "engineer-output.md")), "engineer 应写真实磁盘文件");
    assert.equal(readFileSync(join(ws, "engineer-output.md"), "utf8"), "engineer:v1");
    assert.equal(log.engineerExisted[0], false, "首轮写盘前文件不存在");

    // ── 3. archive.get_slot / staleness / pin ──
    const slot = await rpc(base, "archive.get_slot", { graphId: "g1", nodeUid: "e" });
    assert.equal(slot.status, 200, JSON.stringify(slot.body));
    assert.ok(slot.body.result, "engineer 应有槽位留档");

    const staleness1 = (await rpc(base, "archive.staleness", { graphId: "g1" })).body.result as Record<string, { status: string }>;
    for (const uid of ["s", "e", "i", "k"]) {
      assert.equal(staleness1[uid]?.status, "fresh", `首轮后 ${uid} 应 fresh`);
    }

    const pinned = await rpc(base, "archive.pin", {
      graphId: "g1",
      nodeUid: "e",
      payload: { content: "PINNED" },
      note: "手改中间产物",
    });
    assert.equal(pinned.status, 200, JSON.stringify(pinned.body));

    const staleness2 = (await rpc(base, "archive.staleness", { graphId: "g1" })).body.result as Record<string, { status: string }>;
    assert.equal(staleness2["e"]?.status, "pinned", "被 Pin 节点应为 pinned");
    assert.equal(staleness2["i"]?.status, "stale", "Pin 改产出后下游应自动 stale");

    // 解除 Pin，让分叉后的局部重做能真实重执行 engineer。
    const unpinned = await rpc(base, "archive.unpin", { graphId: "g1", nodeUid: "e" });
    assert.equal(unpinned.status, 200, JSON.stringify(unpinned.body));

    // ── 4. branch.fork + replay_from_node(rollbackWorkspace) + branch.diff ──
    const forked = await rpc(base, "branch.fork", { graphId: "g1", fromBranchId: "main", atNodeUid: "e", name: "br-a" });
    assert.equal(forked.status, 200, JSON.stringify(forked.body));
    const branchId = forked.body.result.id as string;
    assert.equal(forked.body.result.name, "br-a");
    assert.ok(branchId, "fork 必须返回新分支 id");

    const replay = await rpc(base, "run.start", {
      graphId: "g1",
      branchId,
      target: { mode: "replay_from_node", nodeUid: "e", rollbackWorkspace: true },
    });
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    const run2 = replay.body.result.runId as string;
    const view2 = await waitRunView(base, run2);
    assert.equal(view2.status, "completed", `局部重做应完成，实际 ${view2.status}`);
    assert.equal(readFileSync(join(ws, "engineer-output.md"), "utf8"), "engineer:v2", "重做应写入新产出");
    assert.equal(log.engineerExisted[1], false, "回滚后写盘前文件应不存在（证明 rollbackWorkspace 生效）");

    const diff = await rpc(base, "branch.diff", { graphId: "g1", branchA: "main", branchB: branchId });
    assert.equal(diff.status, 200, JSON.stringify(diff.body));
    const nodeDiffs = diff.body.result.nodeDiffs as Array<{ nodeUid: string; outputChanged: boolean }>;
    const engineerDiff = nodeDiffs.find((d) => d.nodeUid === "e");
    assert.equal(engineerDiff?.outputChanged, true, "A/B 对比应显示 engineer 产出变化");

    // ── 5. copilot.propose → graph.apply 落盘 ──
    const proposal = await rpc(base, "copilot.propose", { graphId: "g1", prompt: "把图名改为由 copilot 改名" });
    assert.equal(proposal.status, 200, JSON.stringify(proposal.body));
    const ops2 = proposal.body.result.ops as GraphOp[];
    assert.ok(Array.isArray(ops2) && ops2.length > 0, "copilot 应产出可落盘 ops");

    const current = (await rpc(base, "graph.load", { graphId: "g1" })).body.result as { version: number };
    const applied2 = await rpc(base, "graph.apply", {
      graphId: "g1",
      baseVersion: current.version,
      idempotencyKey: "k-copilot",
      ops: ops2,
    });
    assert.equal(applied2.status, 200, JSON.stringify(applied2.body));
    assert.equal(applied2.body.result.ok, true, "copilot 提案应可落盘");

    // ── 6. close 清理 ──
    assert.equal(daemon.server.lockFileExists, true);
    await daemon.close("test");
    assert.equal(daemon.server.lockFileExists, false, "close 后 daemon.lock 应清理");
  } finally {
    await daemon.close("test").catch(() => undefined);
    await removeTempWorkspace(ws);
  }
});
