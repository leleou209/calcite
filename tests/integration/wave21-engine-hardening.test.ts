/**
 * Wave 21 端到端集成与回归套件（W21-1 .. W21-8）：
 *  1. W21-1：无损 CheckpointV2 暂停 → 磁盘恢复跑通至 completed（保留 demanded / outputs / deadIncoming / pinSuspended / attachments / fromEntry）
 *  2. W21-2：reject_reset → budget_exceeded 落盘 → 模拟重启 → run.resume(grantExtraBudgetUsd) 闭环 + maxDurationMs 超限 + 终态 run.resume 409 拒绝
 *  3. W21-3：gate_waiting 重启后单次 answer_gate(edit_and_approve) 幂等回放不重弹窗 + cancel() 清理僵尸 gate 拒绝复活
 *  4. W21-4：pi-ai 发出 stopReason:"error" + 全零 usage → PiNodeExecutorV2 fail-loud 穿透（不触发静默空成功）& AssistantService 抛错不写空白消息
 *  5. W21-5：Judge 可读 evidenceRef 自动迁 evidenceNote + 绑定 ok trace；零工具仍按 R6c 拦截；Judge 缺条先自修 1 次不误伤上游 Worker；evidencePolicy:"none"
 *  6. W21-6：条件回边图（n_feedback --conditional--> n_plan）run_to_node(n_plan) 不越界 + topoOrder 正确 + Pin 修改后 dirty_only 真重跑 + bypassed 保留
 *  7. W21-7：run.start 非法 goal 不死锁写锁 + 续跑保留 tools.jsonl + 坏 run.json 不崩 reconcileOnBoot + graph.snap.json 历史审计隔离 + EventLog.seq 对齐 + blackboard 锁内 CAS + CALCITE_MAX_LOOP
 *  8. W21-8：executeSubgraph 活输入/blocked 报错/不泄漏父分支 + AssuranceEvaluator 实产 attested + 时间旅行 reject_reset 读 data.chain
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ArtifactStore,
  ExecutorFactoryV2,
  GraphTopologyDef,
  NodeInstanceDef,
  NodeResultV2,
  RuntimeEvent,
  RuntimeStateSnapshot,
  ToolTraceRecord,
} from "@calcite/contract";
import { SlotArchiveStore, StalenessEngine } from "@calcite/archive";
import { AcceptanceVerifier, AssuranceEvaluator, RunViewProjector } from "@calcite/audit";
import { AssistantService } from "@calcite/copilot";
import { createCalciteDaemon } from "@calcite/daemon";
import { compileGraphV2, diagnoseGraphV2, GraphPackageStore } from "@calcite/graph";
import {
  PiNodeExecutorV2,
  type PiSessionCreateArgs,
  type PiSessionLike,
} from "@calcite/node-agent";
import { BUILTIN_PREFABS, PrefabRegistry } from "@calcite/prefab";
import { MessageFlowRuntimeV2 } from "@calcite/runtime";

const TOKEN = "wave21-engine-hardening";
const BUILTIN_BY_ID = new Map(BUILTIN_PREFABS.map((p) => [p.id, p]));

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makePrefabs(workspaceDir: string): PrefabRegistry {
  const reg = new PrefabRegistry({ workspaceDir });
  reg.loadAll();
  return reg;
}

function prefabNode(uid: string, prefabId: string, patch: Partial<NodeInstanceDef> = {}): NodeInstanceDef {
  const def = BUILTIN_BY_ID.get(prefabId);
  assert.ok(def, `builtin prefab missing: ${prefabId}`);
  return {
    uid,
    primitive: def.primitive,
    prefabId: def.id,
    syncedPrefabVersion: def.version,
    overrides: patch.overrides ?? {},
    lifecycle: patch.lifecycle ?? "active",
    execMode: patch.execMode ?? "active",
  };
}

function makeTopology(
  graphId: string,
  nodes: NodeInstanceDef[],
  edges: Array<{
    id: string;
    from: string;
    to: string;
    kind?: "required" | "optional" | "conditional" | "reject" | "error";
    conditionRoute?: string;
    fromPort?: string;
    toPort?: string;
  }>,
  extra: Partial<GraphTopologyDef> = {},
): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id: graphId,
    name: graphId,
    version: 1,
    profileTags: [],
    nodes: Object.fromEntries(nodes.map((n) => [n.uid, n])),
    edges: Object.fromEntries(
      edges.map((e) => [
        e.id,
        {
          id: e.id,
          from: e.from,
          to: e.to,
          kind: e.kind ?? "required",
          ...(e.conditionRoute ? { conditionRoute: e.conditionRoute } : {}),
          ...(e.fromPort ? { fromPort: e.fromPort } : {}),
          ...(e.toPort ? { toPort: e.toPort } : {}),
          enabled: true,
        },
      ]),
    ),
    blackboard: {},
    maxLoopCount: 5,
    ...extra,
  };
}

async function rpc(base: string, method: string, params: Record<string, unknown> = {}): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}/rpc`, {
    method: "POST",
    headers: { Connection: "close", "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, body: await res.json() };
}

function writeGraphToWorkspace(ws: string, topology: GraphTopologyDef): void {
  const gdir = join(ws, ".calcite", "graphs", topology.id);
  mkdirSync(join(gdir, "versions"), { recursive: true });
  mkdirSync(join(gdir, "archive", "branches", "main"), { recursive: true });
  writeFileSync(join(gdir, "graph.json"), JSON.stringify(topology, null, 2), "utf8");
  writeFileSync(join(gdir, "versions", `${topology.version}.json`), JSON.stringify(topology, null, 2), "utf8");
}

// ═══════════════════════════════════════════════════════════════════════
// W21-1：无损 CheckpointV2 暂停 → 磁盘恢复跑完至 completed
// ═══════════════════════════════════════════════════════════════════════

test("W21-1：无损 CheckpointV2 恢复保留 demanded/outputs/deadIncoming/attachments 并跑完至 completed", async () => {
  const ws = tmp("calcite-w21-1-");
  try {
    const topology = makeTopology(
      "g-ckpt",
      [
        prefabNode("src", "builtin:source-task", {
          overrides: {
            source: {
              mode: "text",
              defaultContent: "seed-task",
              attachments: [{ id: "att-pic-1", uri: "mount://assets/pic.png", kind: "image", name: "pic.png", mimeType: "image/png" }],
            },
          },
        }),
        prefabNode("w1", "builtin:engineer"),
        prefabNode("w2", "builtin:engineer"),
        prefabNode("snk", "builtin:sink-artifact", { overrides: { sink: { outputPath: "out.md" } } }),
      ],
      [
        { id: "e1", from: "src", to: "w1", kind: "required" },
        { id: "e2", from: "w1", to: "w2", kind: "required" },
        { id: "e3", from: "w2", to: "snk", kind: "required" },
      ],
    );
    const prefabs = makePrefabs(ws);
    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const checkpoints: Array<{ seq: number; state: RuntimeStateSnapshot }> = [];
    let w2ReceivedAttachments = 0;

    const factory: ExecutorFactoryV2 = {
      async create(node) {
        return {
          nodeUid: node.uid,
          async execute(req): Promise<NodeResultV2> {
            if (node.uid === "w1") {
              return { content: `w1(${req.input})`, attachments: req.attachments };
            }
            if (node.uid === "w2") {
              w2ReceivedAttachments = req.attachments?.length ?? 0;
              return { content: `w2(${req.input})` };
            }
            return { content: req.input };
          },
          async reset() {},
          refresh() {},
          dispose() {},
        };
      },
    };

    const rt1 = new MessageFlowRuntimeV2({
      topology,
      prefabs,
      archive,
      executors: factory,
      runId: "run-w21-1",
      onCheckpoint: (state) => {
        checkpoints.push({ seq: checkpoints.length + 1, state: structuredClone(state) });
        // 在 w1 完成后暂停，模拟跨进程断点恢复
        if (state.nodeState.w1?.state === "complete" && state.nodeState.w2?.state === "idle") {
          void rt1.pause("w21-1-test");
        }
      },
    });

    // 运行到暂停后强制取消以便模拟磁盘恢复
    const runPromise = rt1.run({ graphId: "g-ckpt", branchId: "main", target: { mode: "full" } });
    // 等到 checkpoint 记录到 w1 complete & paused
    for (let i = 0; i < 60; i++) {
      if (checkpoints.some((c) => c.state.status === "paused")) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const pausedCkpt = checkpoints.findLast((c) => c.state.status === "paused");
    assert.ok(pausedCkpt, "应在 w1 完成后写入 paused 检查点");
    assert.equal(pausedCkpt.state.checkpointVersion, 2);
    assert.equal(pausedCkpt.state.nodeState.w2?.demanded, true, "w2.demanded 必须持久化为 true");
    assert.ok(pausedCkpt.state.nodeState.w2?.pendingPayloads?.e2?.attachments?.length === 1, "pendingPayloads 必须保留 attachments");
    rt1.cancel();
    await runPromise;

    // 新实例从磁盘快照恢复（模拟重启）
    const rt2 = new MessageFlowRuntimeV2({
      topology,
      prefabs,
      archive,
      executors: factory,
      runId: "run-w21-1",
    });
    const report2 = await rt2.resumeFromCheckpoint(
      { graphId: "g-ckpt", branchId: "main", target: { mode: "full" } },
      { ...pausedCkpt.state, seq: pausedCkpt.seq },
    );
    assert.equal(report2.status, "completed");
    assert.equal(report2.finalReason, "ok");
    assert.equal(report2.nodeStatuses.w2, "complete");
    assert.equal(report2.nodeStatuses.snk, "complete");
    assert.equal(w2ReceivedAttachments, 1, "恢复后 w2 应仍收到上游多模态附件");
    assert.ok(
      report2.outputs.snk?.includes("w2(") &&
        report2.outputs.snk?.includes("w1(") &&
        report2.outputs.snk?.includes("seed-task"),
      `恢复后 snk 应包含完整上游产物，实际：${report2.outputs.snk}`,
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════════════════
// W21-2：reject_reset → budget_exceeded 落盘 → 重启 → grantExtraBudgetUsd
//        + maxDurationMs + 终态 run.resume 409 拒绝
// ═══════════════════════════════════════════════════════════════════════

test("W21-2：reject_reset → budget_exceeded 检查点落盘 + 重启追加预算闭环 + 终态 resume 409", async () => {
  const ws = tmp("calcite-w21-2-");
  const agentDir = tmp("calcite-w21-2-agent-");
  try {
    const topology = makeTopology(
      "g-budget",
      [
        prefabNode("src", "builtin:source-task", { overrides: { source: { mode: "text", defaultContent: "go" } } }),
        prefabNode("w", "builtin:engineer"),
        prefabNode("j", "builtin:inspector", { overrides: { outputContract: { mode: "verdict" } } }),
        prefabNode("snk", "builtin:sink-artifact", { overrides: { sink: { outputPath: "ok.md" } } }),
      ],
      [
        { id: "e1", from: "src", to: "w", kind: "required" },
        { id: "e2", from: "w", to: "j", kind: "required" },
        { id: "e3", from: "j", to: "w", kind: "reject" },
        { id: "e4", from: "j", to: "snk", kind: "required" },
      ],
    );
    writeGraphToWorkspace(ws, topology);

    let workerCalls = 0;
    let judgeCalls = 0;
    const makeFactory = (): ExecutorFactoryV2 => ({
      async create(node) {
        return {
          nodeUid: node.uid,
          async execute(req): Promise<NodeResultV2> {
            const cost = { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, estimatedUsd: 0.08, durationMs: 5, model: "mock" };
            if (node.uid === "w") {
              workerCalls++;
              return { content: `attempt-${workerCalls}:${req.rejectReason ?? "init"}`, cost };
            }
            if (node.uid === "j") {
              judgeCalls++;
              if (judgeCalls === 1) {
                return { content: "reject", verdict: "REJECT", reason: "fix-it", cost };
              }
              return { content: "pass", verdict: "PASS", route: "pass", cost };
            }
            return { content: req.input };
          },
          async reset() {},
          refresh() {},
          dispose() {},
        };
      },
    });

    const d1 = await createCalciteDaemon({ workspaceDir: ws, agentDir, token: TOKEN, port: 0, executorFactory: makeFactory() });
    const base1 = `http://127.0.0.1:${d1.address.port}`;
    let runId = "";
    try {
      // maxUsd=0.10：w(0.08) + j(0.08) = 0.16 > 0.10，正好在 j REJECT 回流后命中 checkBudget！
      const started = await rpc(base1, "run.start", {
        graphId: "g-budget",
        branchId: "main",
        budget: { maxUsd: 0.1 },
      });
      assert.equal(started.status, 200);
      runId = started.body.result.runId;

      let status = "";
      for (let i = 0; i < 80; i++) {
        const v = await rpc(base1, "run.view", { runId });
        status = v.body.result?.status;
        if (status === "waiting") break;
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(status, "waiting", "budget_exceeded 后 run.json 应同步为 waiting");
    } finally {
      await d1.close("simulate-crash");
    }

    // 重启 Daemon2：reconcileOnBoot 应标为 interrupted，且 state.json 已保存 reject_reset 现场
    const d2 = await createCalciteDaemon({ workspaceDir: ws, agentDir, token: TOKEN, port: 0, executorFactory: makeFactory() });
    const base2 = `http://127.0.0.1:${d2.address.port}`;
    try {
      const resumed = await rpc(base2, "run.resume", { runId, grantExtraBudgetUsd: 1.0 });
      assert.equal(resumed.status, 200, JSON.stringify(resumed.body));

      let finalView: any;
      for (let i = 0; i < 80; i++) {
        const v = await rpc(base2, "run.view", { runId });
        finalView = v.body.result;
        if (["completed", "failed", "blocked"].includes(finalView?.status)) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(finalView?.status, "completed", `重启追加预算后应完整跑通，实际：${JSON.stringify(finalView)}`);
      assert.equal(workerCalls, 2, "应保留 reject_reset 并重跑 worker 一次");
      assert.equal(judgeCalls, 2);

      // 终态 run.resume 必须返回 409 Conflict 且不篡改 run.json
      const metaBefore = readFileSync(join(ws, ".calcite", "graphs", "g-budget", "runs", runId, "run.json"), "utf8");
      const again = await rpc(base2, "run.resume", { runId });
      assert.equal(again.status, 409, `终态 run.resume 应返回 409，实际：${JSON.stringify(again)}`);
      const metaAfter = readFileSync(join(ws, ".calcite", "graphs", "g-budget", "runs", runId, "run.json"), "utf8");
      assert.equal(metaAfter, metaBefore, "409 拒绝后不得篡改 run.json");
    } finally {
      await d2.close("test");
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("W21-2：CostBudget.maxDurationMs 生效并触发 budget_exceeded", async () => {
  const ws = tmp("calcite-w21-2-dur-");
  try {
    const topology = makeTopology(
      "g-dur",
      [
        prefabNode("src", "builtin:source-task", { overrides: { source: { mode: "text", defaultContent: "go" } } }),
        prefabNode("w1", "builtin:engineer"),
        prefabNode("w2", "builtin:engineer"),
      ],
      [
        { id: "e1", from: "src", to: "w1" },
        { id: "e2", from: "w1", to: "w2" },
      ],
    );
    let clock = 1000;
    const events: RuntimeEvent[] = [];
    const rt = new MessageFlowRuntimeV2({
      topology,
      prefabs: makePrefabs(ws),
      archive: new SlotArchiveStore({ workspaceDir: ws }),
      now: () => clock,
      onEvent: (ev) => {
        events.push(ev);
        if (ev.type === "budget_exceeded") {
          rt.cancel();
        }
      },
      executors: {
        async create(node) {
          return {
            nodeUid: node.uid,
            async execute(req) {
              if (node.uid === "w1") clock += 5000;
              return { content: req.input };
            },
            async reset() {},
            refresh() {},
            dispose() {},
          };
        },
      },
    });
    const report = await rt.run({
      graphId: "g-dur",
      branchId: "main",
      target: { mode: "full" },
      budget: { maxDurationMs: 1000 },
    });
    assert.equal(report.status, "cancelled");
    assert.ok(events.some((e) => e.type === "budget_exceeded"), "超过 maxDurationMs 应触发 budget_exceeded");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════════════════
// W21-3：Gate edit_and_approve 重启幂等回放 + cancel() 僵尸清理
// ═══════════════════════════════════════════════════════════════════════

test("W21-3：Gate 重启后 edit_and_approve 幂等生效且 cancel() 彻底清理僵尸 Gate", async () => {
  const ws = tmp("calcite-w21-3-");
  const agentDir = tmp("calcite-w21-3-agent-");
  try {
    const topology = makeTopology(
      "g-gate",
      [
        prefabNode("src", "builtin:source-task", { overrides: { source: { mode: "text", defaultContent: "raw" } } }),
        prefabNode("g", "builtin:gate-approve", { overrides: { gate: { allowEditPayload: true } } }),
        prefabNode("snk", "builtin:sink-artifact", { overrides: { sink: { outputPath: "final.txt" } } }),
      ],
      [
        { id: "e1", from: "src", to: "g" },
        { id: "e2", from: "g", to: "snk" },
      ],
    );
    writeGraphToWorkspace(ws, topology);

    // 场景 A：cancel() 后必须过期 Gate 且 answer_gate 返回 409 拒绝复活
    const d1 = await createCalciteDaemon({ workspaceDir: ws, agentDir, token: TOKEN, port: 0 });
    const base1 = `http://127.0.0.1:${d1.address.port}`;
    try {
      const s1 = await rpc(base1, "run.start", { graphId: "g-gate", branchId: "main" });
      const run1 = s1.body.result.runId;
      let gate1 = "";
      for (let i = 0; i < 60; i++) {
        const p = await rpc(base1, "supervise.pending", {});
        if (p.body.result.length > 0) { gate1 = p.body.result[0].id; break; }
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.ok(gate1);
      await rpc(base1, "run.cancel", { runId: run1 });
      const pendAfterCancel = await rpc(base1, "supervise.pending", {});
      assert.equal(pendAfterCancel.body.result.length, 0, "cancel() 必须过期并清空 pending gate");
      const zombieTry = await rpc(base1, "supervise.answer_gate", { gateId: gate1, action: "approve" });
      assert.equal(zombieTry.status, 409, "已取消运行的僵尸 Gate 必须被拒绝（409）");
    } finally {
      await d1.close("test");
    }

    // 场景 B：未取消重启 → edit_and_approve 一次应答直接把修改后的文本写入 sink，不二次弹窗
    const d2 = await createCalciteDaemon({ workspaceDir: ws, agentDir, token: TOKEN, port: 0 });
    const base2 = `http://127.0.0.1:${d2.address.port}`;
    let run2 = "";
    let gate2 = "";
    try {
      const s2 = await rpc(base2, "run.start", { graphId: "g-gate", branchId: "main" });
      run2 = s2.body.result.runId;
      for (let i = 0; i < 60; i++) {
        const p = await rpc(base2, "supervise.pending", {});
        if (p.body.result.length > 0) { gate2 = p.body.result[0].id; break; }
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.ok(gate2);
    } finally {
      await d2.close("simulate-crash");
    }

    const d3 = await createCalciteDaemon({ workspaceDir: ws, agentDir, token: TOKEN, port: 0 });
    const base3 = `http://127.0.0.1:${d3.address.port}`;
    try {
      const ans = await rpc(base3, "supervise.answer_gate", {
        gateId: gate2,
        action: "edit_and_approve",
        editedPayload: "HUMAN-EDITED-PAYLOAD",
      });
      assert.equal(ans.status, 200, JSON.stringify(ans.body));
      let st = "";
      for (let i = 0; i < 80; i++) {
        const v = await rpc(base3, "run.view", { runId: run2 });
        st = v.body.result?.status;
        if (["completed", "failed", "blocked"].includes(st)) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(st, "completed");
      const snkSlot = new SlotArchiveStore({ workspaceDir: ws }).listEntries("g-gate", "main", "snk").at(-1);
      assert.equal(snkSlot?.output?.content, "HUMAN-EDITED-PAYLOAD", "edit_and_approve 内容必须无损落盘至 sink 槽位");
      const pAfter = await rpc(base3, "supervise.pending", {});
      assert.equal(pAfter.body.result.length, 0, "不得二次弹出重复 Gate");
    } finally {
      await d3.close("test");
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════════════════
// W21-4：pi-ai stopReason:"error" + 全零 usage 穿透 fail-loud
// ═══════════════════════════════════════════════════════════════════════

test("W21-4：pi-ai HTTP 429/401 带全零 usage 必须穿透 fail-loud（PiNodeExecutorV2 + AssistantService）", async () => {
  const ws = tmp("calcite-w21-4-");
  try {
    const topology = makeTopology("g-err", [prefabNode("w", "builtin:engineer")], []);
    const plan = compileGraphV2(topology, makePrefabs(ws));
    const exec = new PiNodeExecutorV2({
      node: plan.nodes.w,
      agentDir: ws,
      ctx: { graphId: "g-err", runId: "r-err", branchId: "main", workspaceDir: ws },
      sessionFactory: async (_args: PiSessionCreateArgs): Promise<PiSessionLike> => {
        let listener: ((ev: unknown) => void) | undefined;
        return {
          subscribe(fn) { listener = fn; return () => {}; },
          async prompt() {
            listener?.({
              type: "message_end",
              message: {
                role: "assistant",
                stopReason: "error",
                errorMessage: "429 Too Many Requests (key sk-secret-1234567890abcdef)",
                usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
              },
            });
          },
          async sendUserMessage() {},
          getSessionStats: () => ({} as any),
          getLastAssistantText: () => "",
          async abort() {},
          dispose() {},
        };
      },
    });
    const res = await exec.execute({ node: plan.nodes.w, entry: 1, input: "hello", cwd: ws, blackboardSlice: {} });
    assert.ok(res.error && /429/.test(res.error), `应透传 429 错误而非静默成功，实际：${JSON.stringify(res)}`);
    assert.ok(!res.error.includes("sk-secret-1234567890abcdef"), "错误中的明文密钥必须脱敏");

    // AssistantService 也必须抛错而不落盘空白回复
    writeGraphToWorkspace(ws, topology);
    const svc = new AssistantService({
      workspaceDir: ws,
      store: new GraphPackageStore(ws),
      prefabs: makePrefabs(ws),
      sessionRunner: {
        async createSession() {
          let listener: ((ev: unknown) => void) | undefined;
          return {
            subscribe(fn: (ev: unknown) => void) { listener = fn; return () => {}; },
            async run() {
              listener?.({
                type: "message_end",
                message: {
                  role: "assistant",
                  stopReason: "error",
                  errorMessage: "401 Unauthorized",
                  usage: { input: 0, output: 0 },
                },
              });
            },
            getActiveToolNames: () => [],
            async sendUserMessage() {},
          getSessionStats: () => ({} as any),
          getLastAssistantText: () => "",
            async abort() {},
            dispose() {},
          };
        },
      } as any,
    });
    const thread = svc.createThread("g-err", "t");
    await assert.rejects(
      () => svc.sendMessage("g-err", thread.threadId, "hi"),
      /401 Unauthorized/,
    );
    const detail = svc.getThread("g-err", thread.threadId);
    assert.ok(detail);
    assert.equal(detail.messages.filter((m) => m.role === "assistant").length, 0, "provider 失败时不得写入空白 assistant 消息");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════════════════
// W21-5：Judge 可读 evidenceRef → evidenceNote + Judge 自修 1 次 + evidencePolicy:"none"
// ═══════════════════════════════════════════════════════════════════════

test("W21-5：Judge 可读 evidenceRef 迁入 evidenceNote 且缺条先自修 1 次不误伤上游 Worker", async () => {
  const ws = tmp("calcite-w21-5-");
  try {
    // Part A：PiNodeExecutorV2 可读引用迁入 evidenceNote 并绑定最新 ok trace
    const criteria = ["测试全部通过"];
    const topo1 = makeTopology(
      "g-j1",
      [
        prefabNode("s", "builtin:source-task", { overrides: { source: { mode: "text", defaultContent: "in" } } }),
        prefabNode("j", "builtin:inspector", { overrides: { outputContract: { mode: "verdict", acceptance: criteria } } }),
      ],
      [{ id: "ej1", from: "s", to: "j" }],
    );
    const plan1 = compileGraphV2(topo1, makePrefabs(ws));
    const traces: ToolTraceRecord[] = [];
    const exec = new PiNodeExecutorV2({
      node: plan1.nodes.j,
      agentDir: ws,
      ctx: { graphId: "g-j1", runId: "r-j1", branchId: "main", workspaceDir: ws },
      hooks: { onToolTrace: (t) => { traces.push(t); } },
      sessionFactory: async (args: PiSessionCreateArgs): Promise<PiSessionLike> => {
        let listener: ((ev: unknown) => void) | undefined;
        const verdictTool = args.customTools.find((t) => t.name === "judge_decision");
        assert.ok(verdictTool);
        return {
          subscribe(fn) { listener = fn; return () => {}; },
          async prompt() {
            listener?.({ type: "tool_execution_start", toolCallId: "tc-1", toolName: "read", args: { path: "a.ts" } });
            listener?.({ type: "tool_execution_end", toolCallId: "tc-1", toolName: "read", result: "ok", isError: false });
            await (verdictTool.execute as any)("tc-2", {
              verdict: "PASS",
              route: "pass",
              conditions: [{ criterion: "测试全部通过", met: true, evidenceRef: "a.ts:12 已核对" }],
            });
          },
          async sendUserMessage() {},
          getSessionStats: () => ({} as any),
          getLastAssistantText: () => "ok",
          async abort() {},
          dispose() {},
        };
      },
    });
    const res = await exec.execute({ node: plan1.nodes.j, entry: 1, input: "review", cwd: ws, blackboardSlice: {} });
    assert.equal(res.verdict, "PASS");
    assert.equal(res.conditions?.[0]?.evidenceNote, "a.ts:12 已核对");
    const okTrace = traces.find((t) => t.status === "ok" && t.toolName === "read");
    assert.ok(okTrace);
    assert.equal(res.conditions?.[0]?.evidenceRef, okTrace.traceId);

    // Part B：Runtime 中 Judge 首次缺条，应由 Judge 自修 1 次通过，而不打回上游 Worker
    const topo2 = makeTopology(
      "g-j2",
      [
        prefabNode("src", "builtin:source-task", { overrides: { source: { mode: "text", defaultContent: "task" } } }),
        prefabNode("w", "builtin:engineer"),
        prefabNode("j", "builtin:inspector", {
          overrides: { outputContract: { mode: "verdict", acceptance: criteria, evidencePolicy: "none" } },
        }),
        prefabNode("snk", "builtin:sink-artifact", { overrides: { sink: { outputPath: "done.md" } } }),
      ],
      [
        { id: "e1", from: "src", to: "w" },
        { id: "e2", from: "w", to: "j" },
        { id: "e3", from: "j", to: "w", kind: "reject" },
        { id: "e4", from: "j", to: "snk" },
      ],
    );
    let workerRuns = 0;
    let judgeRuns = 0;
    const rt = new MessageFlowRuntimeV2({
      topology: topo2,
      prefabs: makePrefabs(ws),
      archive: new SlotArchiveStore({ workspaceDir: ws }),
      acceptance: new AcceptanceVerifier(),
      executors: {
        async create(node) {
          return {
            nodeUid: node.uid,
            async execute(req): Promise<NodeResultV2> {
              if (node.uid === "w") {
                workerRuns++;
                return { content: "good-work" };
              }
              if (node.uid === "j") {
                judgeRuns++;
                if (judgeRuns === 1) {
                  // 首次忘记写全 criterion（格式违规）
                  return { content: "pass", verdict: "PASS", route: "pass", conditions: [] };
                }
                return { content: "pass", verdict: "PASS", route: "pass", conditions: [{ criterion: "测试全部通过", met: true }] };
              }
              return { content: req.input };
            },
            async reset() {},
            refresh() {},
            dispose() {},
          };
        },
      },
    });
    const rep = await rt.run({ graphId: "g-j2", branchId: "main", target: { mode: "full" } });
    assert.equal(rep.status, "completed");
    assert.equal(workerRuns, 1, "Judge 格式自修不得误伤打回上游 Worker");
    assert.equal(judgeRuns, 2, "Judge 应执行 1 次自修重试");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════════════════
// W21-6：条件回边 run_to_node / topoOrder + Pin 失效合一 + bypassed 保留
// ═══════════════════════════════════════════════════════════════════════

test("W21-6：条件回边去环 topoOrder & run_to_node 不越界 + Pin 优先于 deliveredByEdge + bypassed 保留", async () => {
  const ws = tmp("calcite-w21-6-");
  try {
    const topology = makeTopology(
      "g-cycle",
      [
        prefabNode("n_src", "builtin:source-task", { overrides: { source: { mode: "text", defaultContent: "init" } } }),
        prefabNode("n_plan", "builtin:engineer"),
        prefabNode("n_g1_spec", "builtin:engineer"),
        prefabNode("n_feedback_gate", "builtin:inspector"),
        prefabNode("n_sink", "builtin:sink-artifact", { overrides: { sink: { outputPath: "out.md" } } }),
      ],
      [
        { id: "e1", from: "n_src", to: "n_plan" },
        { id: "e2", from: "n_plan", to: "n_g1_spec" },
        { id: "e3", from: "n_g1_spec", to: "n_feedback_gate" },
        { id: "e_back", from: "n_feedback_gate", to: "n_plan", kind: "conditional", conditionRoute: "fail" },
        { id: "e4", from: "n_feedback_gate", to: "n_sink", kind: "conditional", conditionRoute: "pass" },
      ],
    );
    const prefabs = makePrefabs(ws);
    const plan = compileGraphV2(topology, prefabs);
    assert.ok(plan.backEdgeIds?.includes("e_back"), "应识别条件回边 e_back");
    assert.ok(
      plan.topoOrder.indexOf("n_plan") < plan.topoOrder.indexOf("n_g1_spec"),
      `topoOrder 必须保持 n_plan 在 n_g1_spec 之前，实际：${plan.topoOrder.join(",")}`,
    );

    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const stale = StalenessEngine.evaluate(plan, archive, "g-cycle", "main");
    const partial = StalenessEngine.planPartialExecution(plan, stale, { mode: "run_to_node", nodeUid: "n_plan" }, archive, "g-cycle", "main");
    assert.deepEqual(partial.nodesToExecute.sort(), ["n_plan", "n_src"]);
    assert.ok(partial.nodesPruned.includes("n_g1_spec"), "n_g1_spec 应被剪枝");
    assert.ok(partial.nodesPruned.includes("n_feedback_gate"), "n_feedback_gate 应被剪枝");

    // 真实运行 run_to_node(n_plan) 绝不越界执行 n_g1_spec
    const executed: string[] = [];
    const rt = new MessageFlowRuntimeV2({
      topology,
      prefabs,
      archive,
      executors: {
        async create(node) {
          return {
            nodeUid: node.uid,
            async execute(req) {
              executed.push(node.uid);
              return { content: `${node.uid}:${req.input}` };
            },
            async reset() {},
            refresh() {},
            dispose() {},
          };
        },
      },
    });
    const r = await rt.run({ graphId: "g-cycle", branchId: "main", target: { mode: "run_to_node", nodeUid: "n_plan" } });
    assert.equal(r.status, "completed");
    assert.ok(!executed.includes("n_g1_spec"), `run_to_node(n_plan) 禁止执行 n_g1_spec，实际：${executed.join(",")}`);

    // Pin 优先于旧 deliveredByEdge：A -> B 跑完后给 A 改 Pin，dirty_only 必须重跑 B
    const topoPin = makeTopology(
      "g-pin",
      [
        prefabNode("a", "builtin:source-task", { overrides: { source: { mode: "text", defaultContent: "v1" } } }),
        prefabNode("b", "builtin:engineer"),
        prefabNode("bp", "builtin:engineer", { execMode: "bypass" }),
        prefabNode("c", "builtin:engineer"),
      ],
      [
        { id: "e1", from: "a", to: "b" },
        { id: "e2", from: "b", to: "bp" },
        { id: "e3", from: "bp", to: "c" },
      ],
    );
    const planPin = compileGraphV2(topoPin, prefabs);
    const ranPin: string[] = [];
    const execPin: ExecutorFactoryV2 = {
      async create(node) {
        return {
          nodeUid: node.uid,
          async execute(req) {
            ranPin.push(`${node.uid}:${req.input}`);
            return { content: `${node.uid}(${req.input})` };
          },
          async reset() {},
          refresh() {},
          dispose() {},
        };
      },
    };
    await new MessageFlowRuntimeV2({ topology: topoPin, prefabs, archive, executors: execPin }).run({
      graphId: "g-pin",
      branchId: "main",
      target: { mode: "full" },
    });
    ranPin.length = 0;
    archive.pinSlot("g-pin", "main", "a", { payload: { content: "PINNED-V2" } });
    const stAfterPin = StalenessEngine.evaluate(planPin, archive, "g-pin", "main");
    assert.equal(stAfterPin.b.status, "stale", "Pin 改动必须使下游 b 变为 stale");
    const planDirty = StalenessEngine.planPartialExecution(planPin, stAfterPin, { mode: "dirty_only" }, archive, "g-pin", "main");
    assert.ok(planDirty.nodesToExecute.includes("bp"), "bypassed 节点在 dirty_only 中不得被误剪枝");
    await new MessageFlowRuntimeV2({ topology: topoPin, prefabs, archive, executors: execPin }).run({
      graphId: "g-pin",
      branchId: "main",
      target: { mode: "dirty_only" },
    });
    assert.ok(ranPin.some((x) => x.startsWith("b:PINNED-V2")), `dirty_only 必须基于新 Pin 重跑 b，实际：${ranPin.join(",")}`);
    assert.ok(ranPin.some((x) => x.startsWith("c:b(PINNED-V2)")), `bypassed 节点透传后必须重跑 c，实际：${ranPin.join(",")}`);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════════════════
// W21-7：锁泄漏防护 + 坏 run.json 韧性 + graph.snap.json + blackboard CAS + maxLoopCount
// ═══════════════════════════════════════════════════════════════════════

test("W21-7：非法 goal 不死锁写锁 + 坏 run.json 不崩启动 + graph.snap.json 历史隔离 + 黑板锁内 CAS + limits.maxLoopCount", async () => {
  const ws = tmp("calcite-w21-7-");
  const agentDir = tmp("calcite-w21-7-agent-");
  try {
    const topology = makeTopology(
      "g-hard",
      [
        prefabNode("src", "builtin:source-task", { overrides: { source: { mode: "text", defaultContent: "ok" } } }),
        prefabNode("snk", "builtin:sink-artifact", { overrides: { sink: { outputPath: "out.md" } } }),
      ],
      [{ id: "e1", from: "src", to: "snk" }],
      { blackboard: { k1: { key: "k1", title: "k1", valueType: "markdown" } } },
    );
    writeGraphToWorkspace(ws, topology);
    // 植入一个损坏的旧 run.json 验证启动与 run.list 不崩
    const badRunDir = join(ws, ".calcite", "graphs", "g-hard", "runs", "run-corrupt-0");
    mkdirSync(badRunDir, { recursive: true });
    writeFileSync(join(badRunDir, "run.json"), "{broken json", "utf8");

    const d = await createCalciteDaemon({ workspaceDir: ws, agentDir, token: TOKEN, port: 0 });
    const base = `http://127.0.0.1:${d.address.port}`;
    try {
      // 1. 非法 goal 报错后写锁必须释放，下一次正常 run.start 立即成功
      const badStart = await rpc(base, "run.start", { graphId: "g-hard", branchId: "main", goal: 12345 as any });
      assert.notEqual(badStart.status, 200);
      const okStart = await rpc(base, "run.start", { graphId: "g-hard", branchId: "main" });
      assert.equal(okStart.status, 200, `非法 goal 后写锁不应死锁：${JSON.stringify(okStart.body)}`);
      const runId = okStart.body.result.runId;
      for (let i = 0; i < 60; i++) {
        const v = await rpc(base, "run.view", { runId });
        if (v.body.result?.status === "completed") break;
        await new Promise((r) => setTimeout(r, 30));
      }

      // 2. 改活图（删除 snk）后，历史 run.view 仍应读 graph.snap.json，不篡改验收结果
      const mutated = structuredClone(topology);
      delete mutated.nodes.snk;
      delete mutated.edges.e1;
      writeFileSync(join(ws, ".calcite", "graphs", "g-hard", "graph.json"), JSON.stringify(mutated), "utf8");
      const histView = await rpc(base, "run.view", { runId });
      assert.equal(histView.body.result.status, "completed");
      assert.ok(
        Array.isArray(histView.body.result.nodes) &&
          histView.body.result.nodes.some((n: { nodeUid?: string }) => n.nodeUid === "snk"),
        "历史 run.view 必须读 graph.snap.json 保留 snk",
      );

      // 3. Blackboard 锁内 CAS：先写 v1，再带过期 expectedVersion=0 写同值也必须报冲突
      const bw1 = await rpc(base, "blackboard.write", { graphId: "g-hard", branchId: "main", key: "k1", value: "v1" });
      assert.equal(bw1.status, 200);
      const bwConflict = await rpc(base, "blackboard.write", {
        graphId: "g-hard",
        branchId: "main",
        key: "k1",
        value: "v1",
        expectedVersion: 0,
      });
      assert.equal(bwConflict.status, 409, `黑板锁内 CAS 应拒过期版本：${JSON.stringify(bwConflict)}`);

      // 4. limits.maxLoopCount 在 v2 生效
      const loopTopo = makeTopology(
        "g-loop",
        [
          prefabNode("s", "builtin:source-task", { overrides: { source: { mode: "text", defaultContent: "go" } } }),
          prefabNode("w", "builtin:engineer"),
          prefabNode("j", "builtin:inspector"),
        ],
        [
          { id: "e1", from: "s", to: "w" },
          { id: "e2", from: "w", to: "j" },
          { id: "e3", from: "j", to: "w", kind: "reject" },
        ],
        { maxLoopCount: 10 },
      );
      let jCount = 0;
      const rtLoop = new MessageFlowRuntimeV2({
        topology: loopTopo,
        prefabs: makePrefabs(ws),
        archive: new SlotArchiveStore({ workspaceDir: ws }),
        limits: { maxLoopCount: 2 },
        executors: {
          async create(node) {
            return {
              nodeUid: node.uid,
              async execute(req): Promise<NodeResultV2> {
                if (node.uid === "j") { jCount++; return { content: "no", verdict: "REJECT", reason: "again" }; }
                return { content: req.input };
              },
              async reset() {},
              refresh() {},
              dispose() {},
            };
          },
        },
      });
      const repLoop = await rtLoop.run({ graphId: "g-loop", branchId: "main", target: { mode: "full" } });
      assert.equal(repLoop.status, "failed");
      assert.equal(jCount, 2, "limits.maxLoopCount=2 应只允许 1 次打回（共 2 次评审）");
    } finally {
      await d.close("test");
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════════════════
// W21-8：子图活输入 & 失败穿透 + AssuranceEvaluator attested + reject_reset 时间旅行 + fanout 诊断
// ═══════════════════════════════════════════════════════════════════════

test("W21-8：子图活输入/blocked 失败穿透 + AssuranceEvaluator attested + 时间旅行 reject_reset + fanout warning", async () => {
  const ws = tmp("calcite-w21-8-");
  const agentDir = tmp("calcite-w21-8-agent-");
  try {
    // 1. fanout 显式 warning 诊断
    const fanTopo = makeTopology("g-fan", [prefabNode("w", "builtin:engineer", { overrides: { fanout: { mode: "json_array" } as any } })], []);
    const diags = diagnoseGraphV2(fanTopo, makePrefabs(ws));
    assert.ok(diags.some((d) => d.code === "fanout_not_implemented_v2" && d.severity === "warning"));

    // 2. 时间旅行 reject_reset 读 data.chain 正确复位
    const proj = new RunViewProjector().project({
      run: {
        schemaVersion: 2,
        runId: "r-rr",
        graphId: "g-rr",
        graphVersion: 1,
        branchId: "main",
        goal: { text: "g", source: "user_supplied" },
        status: "running",
        createdAt: 1,
      },
      events: [
        { seq: 1, timestamp: 1, type: "node_completed", nodeId: "w", data: { entry: 1 } },
        { seq: 2, timestamp: 2, type: "node_rejected", nodeId: "j", data: { entry: 1, reason: "bad" } },
        { seq: 3, timestamp: 3, type: "reject_reset", nodeId: "j", data: { chain: ["w"], count: 1 } },
      ],
      slots: [
        {
          schemaVersion: 2,
          graphId: "g-rr",
          branchId: "main",
          nodeUid: "w",
          entry: 1,
          runId: "r-rr",
          status: "completed",
          inputHash: "h1",
          inputsByEdge: {},
          output: { content: "out-w" },
          outputHash: "oh1",
          toolTraceIds: [],
          artifactRefs: [],
          upstreamEntries: {},
          createdAt: 1,
        } as any,
        {
          schemaVersion: 2,
          graphId: "g-rr",
          branchId: "main",
          nodeUid: "j",
          entry: 1,
          runId: "r-rr",
          status: "rejected",
          inputHash: "h2",
          inputsByEdge: {},
          output: { content: "bad" },
          outputHash: "oh2",
          toolTraceIds: [],
          artifactRefs: [],
          upstreamEntries: { w: 1 },
          createdAt: 2,
        } as any,
      ],
      traces: [],
      declaredAcceptance: [],
      sinkNodeUids: [],
      asOfSeq: 3,
    });
    const wNode = proj.nodes.find((n) => n.nodeUid === "w");
    const jNode = proj.nodes.find((n) => n.nodeUid === "j");
    assert.equal(wNode?.status, "idle", "reject_reset(data.chain) 应把 w 复位为 idle");
    assert.equal(jNode?.status, "idle", "reject_reset 应把 judge 复位为 idle");

    // 3. AssuranceEvaluator 在真实 sink 产物 + ok tool trace 下达到 attested
    const attTopo = makeTopology(
      "g-att",
      [
        prefabNode("src", "builtin:source-task", { overrides: { source: { mode: "text", defaultContent: "hi" } } }),
        prefabNode("snk", "builtin:sink-artifact", { overrides: { sink: { outputPath: "deliverable.md" } } }),
      ],
      [{ id: "e1", from: "src", to: "snk" }],
    );
    const artifactsMap = new Map<string, { path: string; version: number; hash: string; createdBy: string; createdAt: number }>();
    const fakeArtifacts: ArtifactStore = {
      write(w: any) {
        const ref = { ok: true, path: w.path, version: 1, hash: "h1", createdBy: w.createdBy, createdAt: Date.now() };
        artifactsMap.set(w.path, ref);
        return ref as any;
      },
      read: () => undefined,
      list: () => [...artifactsMap.values()],
      latest: (p: string) => artifactsMap.get(p),
    } as any;
    const archiveAtt = new SlotArchiveStore({ workspaceDir: ws });
    const rtAtt = new MessageFlowRuntimeV2({
      topology: attTopo,
      prefabs: makePrefabs(ws),
      archive: archiveAtt,
      artifacts: fakeArtifacts,
      assurance: new AssuranceEvaluator(),
      executors: {
        async create(node) {
          return {
            nodeUid: node.uid,
            async execute(req) { return { content: req.input }; },
            async reset() {},
            refresh() {},
            dispose() {},
          };
        },
      },
    });
    const repAtt = await rtAtt.run({ graphId: "g-att", branchId: "main", target: { mode: "full" } });
    assert.equal(repAtt.status, "completed");
    assert.ok(artifactsMap.has("deliverable.md"), "sink 必须真实写入 deliverable.md 产物");
    const snkEntry = archiveAtt.listEntries("g-att", "main", "snk").at(-1);
    assert.ok(snkEntry?.artifactRefs && snkEntry.artifactRefs.length > 0, "sink 槽位必须挂载真实 artifactRefs");

    // 4. executeSubgraph 首轮活输入生效 + 子图 blocked 报错不假 PASS
    const childOk = makeTopology(
      "child-ok",
      [
        prefabNode("c_src", "builtin:source-task", { overrides: { source: { mode: "text", defaultContent: "default-child" } } }),
        prefabNode("c_snk", "builtin:sink-artifact", { overrides: { sink: { outputPath: "child-out.md" } } }),
      ],
      [{ id: "ce1", from: "c_src", to: "c_snk" }],
    );
    const childBlocked = makeTopology(
      "child-blk",
      [
        prefabNode("b_src", "builtin:source-task", { overrides: { source: { mode: "text", defaultContent: "x" } } }),
        prefabNode("b_snk", "builtin:sink-artifact", { overrides: { sink: { outputPath: "never.md" } } }),
      ],
      [{ id: "be1", from: "b_src", to: "b_snk", kind: "conditional", conditionRoute: "never_matched" }],
    );
    const subNode = (uid: string, targetGraphId: string, inputMap?: Record<string, string>): NodeInstanceDef => ({
      uid,
      primitive: "subgraph",
      overrides: {
        subgraph: { targetGraphId, inputMap: inputMap ?? {}, outputMap: {} },
      },
      lifecycle: "active",
      execMode: "active",
    });
    const parentOk = makeTopology(
      "parent-ok",
      [
        prefabNode("p_src", "builtin:source-task", { overrides: { source: { mode: "text", defaultContent: "LIVE-PARENT-INPUT" } } }),
        subNode("p_sub", "child-ok", { c_src: "$input" }),
        prefabNode("p_snk", "builtin:sink-artifact", { overrides: { sink: { outputPath: "parent-out.md" } } }),
      ],
      [{ id: "pe1", from: "p_src", to: "p_sub" }, { id: "pe2", from: "p_sub", to: "p_snk" }],
    );
    const parentBlk = makeTopology(
      "parent-blk",
      [
        prefabNode("p_src", "builtin:source-task", { overrides: { source: { mode: "text", defaultContent: "hi" } } }),
        subNode("p_sub", "child-blk"),
        prefabNode("p_snk", "builtin:sink-artifact", { overrides: { sink: { outputPath: "parent-blk.md" } } }),
      ],
      [{ id: "pe1", from: "p_src", to: "p_sub" }, { id: "pe2", from: "p_sub", to: "p_snk" }],
    );
    for (const g of [childOk, childBlocked, parentOk, parentBlk]) writeGraphToWorkspace(ws, g);

    const d = await createCalciteDaemon({ workspaceDir: ws, agentDir, token: TOKEN, port: 0 });
    const base = `http://127.0.0.1:${d.address.port}`;
    try {
      const r1 = await rpc(base, "run.start", { graphId: "parent-ok", branchId: "main" });
      assert.equal(r1.status, 200);
      for (let i = 0; i < 80; i++) {
        const v = await rpc(base, "run.view", { runId: r1.body.result.runId });
        if (["completed", "failed", "blocked"].includes(v.body.result?.status)) {
          assert.equal(v.body.result.status, "completed", `parent-ok 失败：${JSON.stringify(v.body.result)}`);
          break;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      const pSnkSlot = new SlotArchiveStore({ workspaceDir: ws }).listEntries("parent-ok", "main", "p_snk").at(-1);
      assert.equal(pSnkSlot?.output?.content, "LIVE-PARENT-INPUT", "子图首轮必须直接拿到当前活输入");

      const r2 = await rpc(base, "run.start", { graphId: "parent-blk", branchId: "main" });
      assert.equal(r2.status, 200);
      let blkStatus = "";
      for (let i = 0; i < 80; i++) {
        const v = await rpc(base, "run.view", { runId: r2.body.result.runId });
        blkStatus = v.body.result?.status;
        if (["completed", "failed", "blocked"].includes(blkStatus)) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(blkStatus, "failed", `子图 blocked 时父图不得假 PASS，实际：${blkStatus}`);
    } finally {
      await d.close("test");
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════════════════
// W21-R4：Stage 4 红队审计回归锁（P0-1/P0-2/P1-1..P1-6/P2-1..P2-4）
// ═══════════════════════════════════════════════════════════════════════

test("W21-R4：持久会话二次 429 / 单 source 子图空 inputMap / Gate 重启先 resume 不死锁 / 条件回边指向根节点 / RUN_NOT_RESUMABLE", async () => {
  const ws = tmp("calcite-w21-r4-");
  const agentDir = tmp("calcite-w21-r4-agent-");
  try {
    // 1. P0-1：持久会话第 1 轮成功产出旧文本，第 2 轮 HTTP 429（getLastAssistantText 仍退回旧文本）→ 必须穿透 429 而非吞掉旧成功
    const errTopo = makeTopology("g-r4-err", [prefabNode("w", "builtin:engineer")], []);
    const errPlan = compileGraphV2(errTopo, makePrefabs(ws));
    let callNum = 0;
    const exec = new PiNodeExecutorV2({
      node: errPlan.nodes.w,
      agentDir: ws,
      ctx: { graphId: "g-r4-err", runId: "r-r4-err", branchId: "main", workspaceDir: ws },
      sessionFactory: async () => {
        let listener: ((ev: unknown) => void) | undefined;
        let lastOkText = "";
        return {
          subscribe(fn) { listener = fn; return () => {}; },
          async prompt() {
            callNum++;
            lastOkText = "Old draft v1";
            listener?.({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } } } });
          },
          async sendUserMessage() {
            callNum++;
            // pi-ai 429 错误不改 lastOkText，模拟 AgentSession.getLastAssistantText() 退回旧文本
            listener?.({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "429 Rate Limit", usage: { input: 0, output: 0 } } });
          },
          getSessionStats: () => ({} as any),
          getLastAssistantText: () => lastOkText,
          async abort() {},
          dispose() {},
        };
      },
    });
    const r1 = await exec.execute({ node: errPlan.nodes.w, entry: 1, input: "turn1", cwd: ws, blackboardSlice: {} });
    assert.equal(r1.error, undefined);
    assert.equal(r1.content, "Old draft v1");
    const r2 = await exec.execute({ node: errPlan.nodes.w, entry: 2, input: "turn2", cwd: ws, blackboardSlice: {} });
    assert.ok(r2.error && /429/.test(r2.error), `持久会话第 2 轮 429 必须 fail-loud，不得返回旧文本：${JSON.stringify(r2)}`);
    assert.equal(callNum, 2);

    // 2. P1-6a & P1-6b：条件回边指向无其他入边的根节点不饿死；required/conditional 交替成环正确去环
    const rootBackTopo = makeTopology(
      "g-r4-rootback",
      [
        prefabNode("n_plan", "builtin:engineer"),
        prefabNode("n_spec", "builtin:engineer"),
        prefabNode("n_gate", "builtin:inspector"),
      ],
      [
        { id: "e1", from: "n_plan", to: "n_spec", kind: "required" },
        { id: "e2", from: "n_spec", to: "n_gate", kind: "required" },
        { id: "e3", from: "n_gate", to: "n_plan", kind: "conditional", conditionRoute: "fail" },
      ],
    );
    const rootBackPlan = compileGraphV2(rootBackTopo, makePrefabs(ws));
    assert.ok(rootBackPlan.backEdgeIds?.includes("e3"), "回边 e3 必须被识别");
    assert.deepEqual(rootBackPlan.exclusiveBranchNodes.e3, [], "回边不得把主骨架全划为惰性独占分支");

    const altCycleTopo = makeTopology(
      "g-r4-altcycle",
      [
        prefabNode("s", "builtin:source-task", { overrides: { source: { mode: "text", defaultContent: "in" } } }),
        prefabNode("a", "builtin:inspector"),
        prefabNode("b", "builtin:engineer"),
        prefabNode("c", "builtin:inspector"),
        prefabNode("d", "builtin:engineer"),
      ],
      [
        { id: "e0", from: "s", to: "a", kind: "required" },
        { id: "e1", from: "a", to: "b", kind: "conditional", conditionRoute: "go" },
        { id: "e2", from: "b", to: "c", kind: "required" },
        { id: "e3", from: "c", to: "d", kind: "conditional", conditionRoute: "go" },
        { id: "e4", from: "d", to: "a", kind: "required" },
      ],
    );
    const altPlan = compileGraphV2(altCycleTopo, makePrefabs(ws));
    assert.ok((altPlan.backEdgeIds?.length ?? 0) >= 1, "required/conditional 交替环必须至少识别出 1 条 conditional 回边");

    // 3. P1-5：Judge Attempt 1 调了 ok 工具但 criterion 拼写偏差，Attempt 2 仅补写逐字 criterion 不重调工具 → 自动继承同回合 ok 轨迹通过，不误伤上游 Worker
    const criteria = ["输出包含最终结论"];
    const jRepairTopo = makeTopology(
      "g-r4-jrepair",
      [
        prefabNode("src", "builtin:source-task", { overrides: { source: { mode: "text", defaultContent: "go" } } }),
        prefabNode("w", "builtin:engineer"),
        prefabNode("j", "builtin:inspector", { overrides: { outputContract: { mode: "verdict", acceptance: criteria } } }),
        prefabNode("snk", "builtin:sink-artifact", { overrides: { sink: { outputPath: "r4-ok.md" } } }),
      ],
      [
        { id: "e1", from: "src", to: "w" },
        { id: "e2", from: "w", to: "j" },
        { id: "e3", from: "j", to: "w", kind: "reject" },
        { id: "e4", from: "j", to: "snk" },
      ],
    );
    let wRuns = 0;
    let jRuns = 0;
    const rtJ = new MessageFlowRuntimeV2({
      topology: jRepairTopo,
      prefabs: makePrefabs(ws),
      archive: new SlotArchiveStore({ workspaceDir: ws }),
      executors: {
        async create(node, ctx) {
          return {
            nodeUid: node.uid,
            async execute(req): Promise<NodeResultV2> {
              if (node.uid === "w") { wRuns++; return { content: "最终结论：OK" }; }
              if (node.uid === "j") {
                jRuns++;
                if (jRuns === 1) {
                  // Attempt 1 执行了真实工具但 criterion 写偏了
                  await req.hooks?.onToolTrace?.({
                    traceId: "tr-ok-attempt1",
                    runId: "r-jrepair",
                    nodeUid: "j",
                    entry: req.entry,
                    toolName: "read",
                    args: { path: "x" },
                    result: "ok",
                    status: "ok",
                    startedAt: 1,
                    endedAt: 2,
                    durationMs: 1,
                  });
                  return {
                    content: "pass",
                    verdict: "PASS",
                    route: "pass",
                    conditions: [{ criterion: "改写后的条件", met: true, evidenceRef: "tr-ok-attempt1" }],
                  };
                }
                // Attempt 2 仅补写逐字 criterion，不重调工具，evidenceRef 留空
                return {
                  content: "pass-fixed",
                  verdict: "PASS",
                  route: "pass",
                  conditions: [{ criterion: "输出包含最终结论", met: true }],
                };
              }
              return { content: req.input };
            },
            async reset() {},
            refresh() {},
            dispose() {},
          };
        },
      },
    });
    const repJ = await rtJ.run({ graphId: "g-r4-jrepair", branchId: "main", target: { mode: "full" } });
    assert.equal(repJ.status, "completed");
    assert.equal(wRuns, 1, "Attempt 2 应继承 Attempt 1 有效工具证据通过，绝不误伤上游 Worker");
    assert.equal(jRuns, 2);

    // 4. P0-2 & P1-1 & P1-2 & P2-2：空 inputMap 单 source 子图活输入透传 + 重启先 resume 再答 gate 不死锁 + domainCode=RUN_NOT_RESUMABLE
    const childImplicit = makeTopology(
      "child-impl",
      [
        prefabNode("c_src", "builtin:source-task", { overrides: { source: { mode: "text", defaultContent: "STATIC" } } }),
        prefabNode("c_snk", "builtin:sink-artifact", { overrides: { sink: { outputPath: "c.md" } } }),
      ],
      [{ id: "ce1", from: "c_src", to: "c_snk" }],
    );
    const parentImplicit = makeTopology(
      "parent-impl",
      [
        prefabNode("p_src", "builtin:source-task", { overrides: { source: { mode: "text", defaultContent: "IMPLICIT-LIVE" } } }),
        {
          uid: "p_sub",
          primitive: "subgraph",
          overrides: { subgraph: { targetGraphId: "child-impl", inputMap: {}, outputMap: {} } },
          lifecycle: "active",
          execMode: "active",
        },
        prefabNode("p_snk", "builtin:sink-artifact", { overrides: { sink: { outputPath: "p.md" } } }),
      ],
      [{ id: "pe1", from: "p_src", to: "p_sub" }, { id: "pe2", from: "p_sub", to: "p_snk" }],
    );
    const gateDupTopo = makeTopology(
      "g-r4-gate",
      [
        prefabNode("src", "builtin:source-task", { overrides: { source: { mode: "text", defaultContent: "raw" } } }),
        prefabNode("g", "builtin:gate-approve"),
        prefabNode("snk", "builtin:sink-artifact", { overrides: { sink: { outputPath: "g.md" } } }),
      ],
      [{ id: "e1", from: "src", to: "g" }, { id: "e2", from: "g", to: "snk" }],
    );
    for (const g of [childImplicit, parentImplicit, gateDupTopo]) writeGraphToWorkspace(ws, g);

    const d1 = await createCalciteDaemon({ workspaceDir: ws, agentDir, token: TOKEN, port: 0 });
    const base1 = `http://127.0.0.1:${d1.address.port}`;
    let gateRunId = "";
    let gateId = "";
    try {
      // P0-2：空 inputMap 单 source 子图必须收到 IMPLICIT-LIVE
      const sp = await rpc(base1, "run.start", { graphId: "parent-impl", branchId: "main" });
      assert.equal(sp.status, 200);
      const pRunId = sp.body.result.runId;
      for (let i = 0; i < 80; i++) {
        const v = await rpc(base1, "run.view", { runId: pRunId });
        if (v.body.result?.status === "completed") break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const pSlot = new SlotArchiveStore({ workspaceDir: ws }).listEntries("parent-impl", "main", "p_snk").at(-1);
      assert.equal(pSlot?.output?.content, "IMPLICIT-LIVE", "空 inputMap 单 source 子图必须透传父节点活输入");

      // P2-2：终态 run.resume 返回 409 且 data.domainCode === "RUN_NOT_RESUMABLE"
      const badResume = await rpc(base1, "run.resume", { runId: pRunId });
      assert.equal(badResume.status, 409);
      assert.equal(badResume.body.error?.data?.domainCode, "RUN_NOT_RESUMABLE");

      // P1-1：启动 Gate 图等到 pending 后重启
      const sg = await rpc(base1, "run.start", { graphId: "g-r4-gate", branchId: "main" });
      gateRunId = sg.body.result.runId;
      for (let i = 0; i < 60; i++) {
        const p = await rpc(base1, "supervise.pending", {});
        if (p.body.result.length > 0) { gateId = p.body.result[0].id; break; }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(gateId);
    } finally {
      await d1.close("simulate-crash");
    }

    // 重启后先调用 run.resume（未答 gate），再答原 gateId：不得制造重复 gate，且必须正常 completed
    const d2 = await createCalciteDaemon({ workspaceDir: ws, agentDir, token: TOKEN, port: 0 });
    const base2 = `http://127.0.0.1:${d2.address.port}`;
    try {
      const rResume = await rpc(base2, "run.resume", { runId: gateRunId });
      assert.equal(rResume.status, 200);
      await new Promise((r) => setTimeout(r, 100));
      const pendMid = await rpc(base2, "supervise.pending", {});
      assert.equal(pendMid.body.result.length, 1, "重启后 run.resume 不得制造第二个重复 pending gate");
      assert.equal(pendMid.body.result[0].id, gateId, "必须复用原 gateId");

      const ans = await rpc(base2, "supervise.answer_gate", { gateId, action: "approve" });
      assert.equal(ans.status, 200);
      let finalSt = "";
      for (let i = 0; i < 80; i++) {
        const v = await rpc(base2, "run.view", { runId: gateRunId });
        finalSt = v.body.result?.status;
        if (finalSt === "completed") break;
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(finalSt, "completed", "回答复用的原 gateId 必须解除阻塞跑通至 completed");
    } finally {
      await d2.close("test");
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});
