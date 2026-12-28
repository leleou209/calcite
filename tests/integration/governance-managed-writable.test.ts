/**
 * Phase 5 P0 回归：授权可写受管运行（builtin:engineer）
 * - 策略允许 engineer 时，指挥官可通过 organizeScope 创建并 runStep 成功写工作区、产出交付物；
 * - 运行前快照（snapshotBeforeRun）真实执行；
 * - 策略未允许 engineer 时，runStep 仍被拒并落失败回执、步骤回到 ready；
 * - 可写受管运行独占写锁，与只读/普通运行及多个可写运行并发时串行排队，不并发写工作区。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createCalciteDaemon } from "@calcite/daemon";
import { authorityDigest, GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import type { Governance as G, GraphTopologyDef, NodeRequestV2 } from "@calcite/contract";

const criteria: G.Order["criteria"] = [{ id: "proof", text: "deliverable" }];

function commanderNode(uid: string): GraphTopologyDef["nodes"][string] {
  return {
    uid, primitive: "worker", prefabId: "builtin:commander", lifecycle: "active", execMode: "active",
    overrides: { authority: { role: "commander", commanderId: "C-01", level: 1 } },
  };
}

function engineerNode(uid: string): GraphTopologyDef["nodes"][string] {
  return {
    uid, primitive: "worker", prefabId: "builtin:engineer", lifecycle: "active", execMode: "active",
    overrides: { authority: { role: "worker", ownerCommanderId: "C-01" } },
  };
}

test("授权 engineer：指挥官创建并 runStep 成功写文件、产出交付物且运行前快照真实执行", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-writable-gov-"));
  const domain = { rootGraphId: "writable", branchId: "main" };
  const graph: GraphTopologyDef = {
    schemaVersion: 2, id: domain.rootGraphId, name: "writable", version: 1, profileTags: [],
    maxLoopCount: 3, blackboard: {}, edges: {}, nodes: { "C-01": commanderNode("C-01") },
  };
  new GraphPackageStore(ws).commitVersion(graph, { timestamp: 1 });
  const calls: Array<{ nodeUid: string; persona: string }> = [];
  const daemon = await createCalciteDaemon({
    workspaceDir: ws, agentDir: join(ws, "agent"), port: 0, modelService: null, governancePump: false,
    executorFactory: {
      async create(node) {
        return {
          nodeUid: node.uid,
          async execute(req: NodeRequestV2) {
            calls.push({ nodeUid: node.uid, persona: node.config.persona });
            if (node.config.toolMode === "readwrite") {
              mkdirSync(join(req.cwd, "deliverables"), { recursive: true });
              writeFileSync(join(req.cwd, "deliverables", "demo.txt"), "deliverable-content\n");
              return { content: "deliverable written at deliverables/demo.txt" };
            }
            return { content: "done" };
          },
          refresh() {}, async reset() {}, dispose() {},
        };
      },
    },
  });
  try {
    const team = await daemon.teams.forDomain(domain);
    const limits: G.Limits = {
      costMicros: 0, maxNodes: 8, maxDepth: 3, parallelism: 2, maxAttempts: 3, maxIdleTurns: 8,
    };
    const deadline = Date.now() + 120_000;
    team.issue("wroot", "fixture", "C-01", "交付本地资料管理工具", criteria, limits, deadline, {
      allowedPrefabIds: ["builtin:commander", "builtin:engineer"], allowCreation: true,
      allowDelegation: true, humanFinalReview: false,
    });
    let organized = false;
    let requested = false;
    let runId = "";
    let reviewed = false;
    let reported = false;
    for (let turn = 0; turn < 120; turn++) {
      const count = await team.dispatch(async ({ ctx, port, state, members }) => {
        const call = { ...ctx, actionId: `w-turn-${turn}` };
        if (!organized) {
          if (members.some(m => m.key.nodeUid === "n_eng")) { organized = true; return; }
          await port.organizeScope(call, [{ kind: "create", ref: "eng", prefabId: "builtin:engineer", purpose: "实现本地工具" }]);
          organized = true;
          return;
        }
        const eng = members.find(m => m.key.nodeUid === "n_eng");
        if (!eng) return;
        const s1 = state.steps.find(s => s.id === "s1");
        if (!state.steps.length) {
          await port.updatePlan(call, {
            goals: [{ id: "g", title: "交付" }],
            steps: [{ id: "s1", goalId: "g", needs: [], expected: "可运行交付物", assigneeRef: eng.memberRef }],
          });
          return;
        }
        if (s1?.status === "ready" && !s1.execution && !requested) {
          const receipt = await port.runStep(call, "s1", {
            mode: "run_single_node", memberRef: eng.memberRef,
            temporary: { persona: "本次实现专项", thinkingLevel: "high" },
          });
          runId = String(receipt.ref);
          requested = true;
          return;
        }
        if (s1?.status === "review" && s1.execution?.kind === "run" && !reviewed) {
          runId = s1.execution.runId;
          await port.reviewStep(call, "s1", s1.execution.runId, { kind: "accept" });
          reviewed = true;
          return;
        }
        if (s1?.status === "accepted" && !reported) {
          await port.report(call, { final: true, summary: "交付物已生成", proofs: [{ criterionId: "proof", ref: runId }] });
          reported = true;
        }
      });
      if (team.snapshot().orders.get("wroot")?.order.status === "awaiting_review") break;
      if (!count) await delay(10);
    }
    const final = team.snapshot();
    assert.equal(final.orders.get("wroot")?.order.status, "awaiting_review");
    const graphNow = new GraphPackageStore(ws).loadTopology(domain.rootGraphId)!;
    assert.equal(graphNow.nodes.n_eng?.prefabId, "builtin:engineer");
    const deliverables = join(ws, "deliverables", "demo.txt");
    assert.equal(existsSync(deliverables), true, "可写 engineer 必须能写工作区文件");
    assert.equal(readFileSync(deliverables, "utf8"), "deliverable-content\n");
    assert.deepEqual(calls, [{ nodeUid: "n_eng", persona: "本次实现专项" }], "临时调参也必须生效");

    const runDir = join(ws, ".calcite", "graphs", domain.rootGraphId, "runs", runId);
    const managed = JSON.parse(readFileSync(join(runDir, "managed.json"), "utf8"));
    assert.equal(managed.access, "write", "可写受管运行必须登记独占写访问");
    const snapsDir = join(ws, ".calcite", "cache", "copy-snaps");
    assert.equal(existsSync(snapsDir), true, "运行前快照目录必须存在");
    const snaps = readdirSync(snapsDir).filter(name => name.endsWith(".json"));
    const before = snaps.find(name => name.includes(`-${"n_eng"}-before-`));
    const after = snaps.find(name => name.includes(`-${"n_eng"}-after-`));
    assert.ok(before, "必须真实捕获运行前快照");
    assert.ok(after, "运行后快照也必须捕获");
    const beforeFiles = JSON.parse(readFileSync(join(snapsDir, before!), "utf8")).files as Record<string, unknown>;
    const afterFiles = JSON.parse(readFileSync(join(snapsDir, after!), "utf8")).files as Record<string, unknown>;
    assert.equal(beforeFiles["deliverables/demo.txt"], undefined, "运行前快照应早于文件写入");
    assert.ok(afterFiles["deliverables/demo.txt"], "运行后快照应包含本次写入的交付物");
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("策略未允许 engineer：runStep 启动失败落回执、步骤回 ready 且不调用执行器", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-writable-denied-"));
  const domain = { rootGraphId: "denied", branchId: "main" };
  const graph: GraphTopologyDef = {
    schemaVersion: 2, id: domain.rootGraphId, name: "denied", version: 1, profileTags: [],
    maxLoopCount: 3, blackboard: {}, edges: {}, nodes: {
      "C-01": commanderNode("C-01"),
      n_eng: engineerNode("n_eng"),
    },
  };
  new GraphPackageStore(ws).commitVersion(graph, { timestamp: 1 });
  const calls: string[] = [];
  const daemon = await createCalciteDaemon({
    workspaceDir: ws, agentDir: join(ws, "agent"), port: 0, modelService: null, governancePump: false,
    executorFactory: {
      async create(node) {
        return {
          nodeUid: node.uid,
          async execute() { calls.push(node.uid); return { content: "should-not-run" }; },
          refresh() {}, async reset() {}, dispose() {},
        };
      },
    },
  });
  try {
    const team = await daemon.teams.forDomain(domain);
    const limits: G.Limits = {
      costMicros: 0, maxNodes: 8, maxDepth: 3, parallelism: 2, maxAttempts: 3, maxIdleTurns: 6,
    };
    const deadline = Date.now() + 120_000;
    team.issue("droot", "fixture", "C-01", "不应运行的写节点", criteria, limits, deadline, {
      allowedPrefabIds: ["builtin:commander", "builtin:reader"], allowCreation: true,
      allowDelegation: true, humanFinalReview: false,
    });
    const actionId = "deny-run";
    let receiptOk = false;
    for (let turn = 0; turn < 40; turn++) {
      await team.dispatch(async ({ ctx, port, state, members, messages }) => {
        const call = { ...ctx, actionId: `d-turn-${turn}` };
        const ref = (uid: string) => members.find(m => m.key.nodeUid === uid)!.memberRef;
        const s1 = state.steps.find(step => step.id === "s1");
        const plan = () => ({
          goals: [{ id: "g", title: "verify" }],
          steps: [{ id: "s1", goalId: "g", needs: [], expected: "deliverable", assigneeRef: ref("n_eng") }],
        });
        if (!state.steps.length) {
          await port.updatePlan(call, plan());
          return;
        }
        if (s1?.status === "ready" && !s1.execution && !receiptOk) {
          await port.runStep({ ...call, actionId }, "s1", { mode: "run_to_node", memberRef: ref("n_eng") });
          receiptOk = true;
          return;
        }
        if (receiptOk && messages.length > 0) {
          await port.updatePlan({ ...call, actionId: `d-ack-${turn}` }, plan());
        }
      });
      if (team.snapshot().results.has(actionId)) break;
      await delay(5);
    }
    const final = team.snapshot();
    const result = final.results.get(actionId);
    assert.equal(result?.state, "failed", "未授权可写节点必须落失败回执");
    if (result?.state === "failed") {
      assert.match(result.reason, /受管运行启动连续 3 次失败/);
      assert.match(result.reason, /包含未授权能力/);
    }
    const step = final.orders.get("droot")!.steps.find(item => item.id === "s1")!;
    assert.equal(step.status, "ready", "启动失败后步骤必须回 ready");
    assert.equal(step.execution, undefined);
    assert.deepEqual(calls, [], "被拒绝的启动不得调用执行器");
    const notices = [...final.messages.values()].filter(message =>
      message.orderId === "droot" && (message.payload as { kind?: string }).kind === "run");
    assert.ok(notices.length >= 1, "失败原因必须进入收件箱");
    assert.match((notices.at(-1)!.payload as { error?: string }).error ?? "", /未授权能力/);
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("可写受管运行独占写锁：多个可写运行与只读/普通运行并发时排队串行", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-writable-lock-"));
  const graphId = "wlock";
  const store = new GraphPackageStore(ws);
  const graph: GraphTopologyDef = {
    schemaVersion: 2, id: graphId, name: graphId, version: 1, profileTags: [], maxLoopCount: 3,
    blackboard: {}, edges: {}, nodes: {
      e1: { uid: "e1", primitive: "worker", prefabId: "builtin:engineer", lifecycle: "active", execMode: "active", overrides: {} },
      e2: { uid: "e2", primitive: "worker", prefabId: "builtin:engineer", lifecycle: "active", execMode: "active", overrides: {} },
      r: { uid: "r", primitive: "worker", prefabId: "builtin:reader", lifecycle: "active", execMode: "active",
        overrides: { label: "r", tools: [], toolMode: "none", snapshotBeforeRun: false } },
    },
  };
  store.commitVersion(graph, { timestamp: 1 });
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();
  const expected = { ...store.getRevisionInfo(graphId)!, authorityHash: authorityDigest(graph, prefabs) };
  const calls: Array<{ runId: string; nodeUid: string }> = [];
  const releases = new Map<string, () => void>();
  const daemon = await createCalciteDaemon({
    workspaceDir: ws, agentDir: join(ws, "agent"), port: 0, modelService: null, governancePump: false,
    executorFactory: {
      async create(node, ctx) {
        return {
          nodeUid: node.uid,
          async execute(req: NodeRequestV2) {
            calls.push({ runId: ctx.runId, nodeUid: node.uid });
            await new Promise<void>(resolve => releases.set(`${ctx.runId}:${node.uid}`, resolve));
            if (node.config.toolMode === "readwrite") writeFileSync(join(req.cwd, `${node.uid}.txt`), node.uid);
            return { content: `done-${node.uid}` };
          },
          refresh() {}, async reset() {}, dispose() {},
        };
      },
    },
  });
  const waitFor = async (predicate: () => boolean, label: string) => {
    for (let i = 0; i < 400 && !predicate(); i++) await delay(10);
    assert.ok(predicate(), label);
  };
  try {
    const runs = daemon.controller.managedRuns(() => ({
      allowedUids: new Set(["e1", "e2", "r"]),
      allowedPrefabIds: new Set(["builtin:engineer", "builtin:reader"]),
      goal: "check", maxParallel: 2,
    }));
    const req = (actionId: string, nodeUid: string): G.ManagedRun => ({
      rootGraphId: graphId, branchId: "main", orderId: "o", attempt: 1, stepId: "s",
      actionId, expected, policyRevision: 1, target: { mode: "run_single_node", nodeUid }, chamberPath: [],
    });

    const receipt1 = await runs.startManaged(req("write-1", "e1"));
    await waitFor(() => calls.some(c => c.nodeUid === "e1"), "第一个可写运行应启动");
    const cap = daemon.controller.managedReadCapacity(graphId, "main", 2);
    assert.equal(cap.writableActive, 1);
    assert.equal(cap.writeBlocked, true, "写锁持有期间容量快照必须标记写阻塞");

    // 第二个可写受管运行必须排队等待，而不是立即抛 P1-30 或并发写。
    // 必须等 write-2 真实进入写锁队列（writableQueued === 1）后再启动 read-1，
    // 避免高负载下 refreshVcs 耗时波动导致 read-1 抢先入队并造成测试互等。
    const pending2 = runs.startManaged(req("write-2", "e2"));
    await waitFor(
      () => daemon.controller.managedReadCapacity(graphId, "main", 2).writableQueued === 1,
      "第二个可写运行应进入写锁排队",
    );
    assert.equal(calls.filter(c => c.nodeUid === "e2").length, 0, "第二个可写运行不得并发启动");
    // 只读受管运行也必须等待写者释放（已占读槽并排在 write-2 之后）。
    const pendingR = runs.startManaged(req("read-1", "r"));
    await waitFor(
      () => daemon.controller.managedReadCapacity(graphId, "main", 2).active === 1,
      "只读运行应进入读槽并等待写锁释放",
    );
    assert.equal(calls.filter(c => c.nodeUid === "r").length, 0, "只读运行不得越过写锁");
    // 普通运行（写者）同分支重入仍应立即拒绝，不得并发写。
    await assert.rejects(
      daemon.controller.start({ graphId, branchId: "main", goal: "normal", runKind: "trial" }),
      /同分支并发写被拒绝/,
    );

    releases.get(`${receipt1.runId}:e1`)?.();
    const receipt2 = await pending2;
    await waitFor(() => calls.some(c => c.nodeUid === "e2"), "第一个写者释放后可写运行应接续");
    assert.equal(calls.filter(c => c.nodeUid === "r").length, 0, "只读运行仍应等待第二个写者");
    const managed1 = JSON.parse(readFileSync(join(ws, ".calcite", "graphs", graphId, "runs", receipt1.runId, "managed.json"), "utf8"));
    const managed2 = JSON.parse(readFileSync(join(ws, ".calcite", "graphs", graphId, "runs", receipt2.runId, "managed.json"), "utf8"));
    assert.equal(managed1.access, "write");
    assert.equal(managed2.access, "write");

    releases.get(`${receipt2.runId}:e2`)?.();
    const receiptR = await pendingR;
    await waitFor(() => calls.some(c => c.nodeUid === "r"), "写者全部释放后只读运行应启动");
    const managedR = JSON.parse(readFileSync(join(ws, ".calcite", "graphs", graphId, "runs", receiptR.runId, "managed.json"), "utf8"));
    assert.equal(managedR.access, "read");
    releases.get(`${receiptR.runId}:r`)?.();
    await waitFor(() => daemon.controller.listActiveRunIds().length === 0, "所有受管运行应正常结束");

    assert.equal(readFileSync(join(ws, "e1.txt"), "utf8"), "e1");
    assert.equal(readFileSync(join(ws, "e2.txt"), "utf8"), "e2");
    assert.deepEqual(calls.map(c => c.nodeUid), ["e1", "e2", "r"], "写者与读者必须严格串行");
  } finally {
    for (const release of releases.values()) release();
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("P0-2：同一 engineer 连续两个 runStep，第二个不自动回滚抹掉第一个步骤产物", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-writable-no-rollback-"));
  const domain = { rootGraphId: "norollback", branchId: "main" };
  const graph: GraphTopologyDef = {
    schemaVersion: 2, id: domain.rootGraphId, name: "norollback", version: 1, profileTags: [],
    maxLoopCount: 3, blackboard: {}, edges: {}, nodes: {
      "C-01": commanderNode("C-01"),
      n_eng: engineerNode("n_eng"),
    },
  };
  new GraphPackageStore(ws).commitVersion(graph, { timestamp: 1 });
  const seenInputs: string[] = [];
  const daemon = await createCalciteDaemon({
    workspaceDir: ws, agentDir: join(ws, "agent"), port: 0, modelService: null, governancePump: false,
    executorFactory: {
      async create(node) {
        return {
          nodeUid: node.uid,
          async execute(req: NodeRequestV2) {
            seenInputs.push(req.input);
            mkdirSync(join(req.cwd, "deliverables"), { recursive: true });
            const file = req.input.includes("本步骤预期产出：step-two") ? "step-two.txt" : "step-one.txt";
            writeFileSync(join(req.cwd, "deliverables", file), `content-${file}\n`);
            return { content: `wrote ${file}` };
          },
          refresh() {}, async reset() {}, dispose() {},
        };
      },
    },
  });
  try {
    const team = await daemon.teams.forDomain(domain);
    const limits: G.Limits = {
      costMicros: 0, maxNodes: 8, maxDepth: 3, parallelism: 2, maxAttempts: 3, maxIdleTurns: 8,
    };
    const deadline = Date.now() + 120_000;
    team.issue("nr-root", "fixture", "C-01", "两步交付", criteria, limits, deadline, {
      allowedPrefabIds: ["builtin:commander", "builtin:engineer"], allowCreation: true,
      allowDelegation: true, humanFinalReview: false,
    });
    let run1 = false;
    let run2 = false;
    let runId1 = "";
    let runId2 = "";
    let deniedFirst = false;
    let deniedSecond = false;
    let reported = false;
    for (let turn = 0; turn < 120; turn++) {
      const count = await team.dispatch(async ({ ctx, port, state, members }) => {
        const call = { ...ctx, actionId: `nr-turn-${turn}` };
        const ref = (uid: string) => members.find(m => m.key.nodeUid === uid)!.memberRef;
        const s1 = state.steps.find(step => step.id === "s1");
        const s2 = state.steps.find(step => step.id === "s2");
        if (!state.steps.length) {
          await port.updatePlan(call, {
            goals: [{ id: "g1", title: "第一步" }, { id: "g2", title: "第二步" }],
            steps: [
              { id: "s1", goalId: "g1", needs: [], expected: "step-one", assigneeRef: ref("n_eng") },
              { id: "s2", goalId: "g2", needs: ["s1"], expected: "step-two", assigneeRef: ref("n_eng") },
            ],
          });
          return;
        }
        if (s1?.status === "ready" && !s1.execution && !run1) {
          await port.runStep(call, "s1", { mode: "run_single_node", memberRef: ref("n_eng") });
          run1 = true;
          return;
        }
        if (s1?.status === "review" && s1.execution?.kind === "run" && !deniedFirst) {
          runId1 = s1.execution.runId;
          await port.reviewStep(call, "s1", s1.execution.runId, { kind: "accept" });
          deniedFirst = true;
          return;
        }
        if (s1?.status === "accepted" && s2?.status === "ready" && !s2.execution && !run2) {
          await port.runStep(call, "s2", { mode: "run_single_node", memberRef: ref("n_eng") });
          run2 = true;
          return;
        }
        if (s2?.status === "review" && s2.execution?.kind === "run" && !deniedSecond) {
          runId2 = s2.execution.runId;
          await port.reviewStep(call, "s2", s2.execution.runId, { kind: "accept" });
          deniedSecond = true;
          return;
        }
        if (s2?.status === "accepted" && !reported) {
          await port.report(call, { final: true, summary: "两步交付完成", proofs: [
            { criterionId: "proof", ref: runId1 }, { criterionId: "proof", ref: runId2 },
          ] });
          reported = true;
        }
      });
      if (team.snapshot().orders.get("nr-root")?.order.status === "awaiting_review") break;
      if (!count) await delay(10);
    }
    assert.equal(team.snapshot().orders.get("nr-root")?.order.status, "awaiting_review");
    assert.equal(existsSync(join(ws, "deliverables", "step-one.txt")), true,
      "第二个 runStep 不得回滚抹掉第一步产物");
    assert.equal(existsSync(join(ws, "deliverables", "step-two.txt")), true);
    assert.equal(readFileSync(join(ws, "deliverables", "step-one.txt"), "utf8"), "content-step-one.txt\n");
    assert.ok(seenInputs.some(text => text.includes("step-one")) &&
      seenInputs.some(text => text.includes("step-two")));
    const run2Dir = join(ws, ".calcite", "graphs", domain.rootGraphId, "runs", runId2);
    const run2Events = readFileSync(join(run2Dir, "events.jsonl"), "utf8");
    assert.doesNotMatch(run2Events, /workspace_rolled_back/, "治理受管运行不得触发自动回滚");
    const run2Meta = JSON.parse(readFileSync(join(run2Dir, "run.json"), "utf8"));
    assert.equal(run2Meta.target?.rollbackWorkspace, false, "受管单节点目标必须持久化不自动回滚语义");
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});
