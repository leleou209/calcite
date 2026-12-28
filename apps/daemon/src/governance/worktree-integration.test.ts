/**
 * @calcite/daemon · Stacked Worktree Integration & One-Click `landOrder` Real-Git Tests
 *
 * 使用真实临时 Git 仓库与 `node --test` 验证：
 * (a) 双兄弟并行修改不同模块 + 下游测试步骤在合入前自动集成双方改动并通过真实测试；
 * (b) 双兄弟同行冲突编辑在堆叠分配 / 聚合预检 / `landOrder` 中安全失败且主仓 100% 完好；
 * (c) `collectOrderDiffSummary` / `getCachedOrderDiffSummary` / `landOrder` 一键原子合入与 worktree 修剪；
 * (d) 堆叠下游覆盖上游后的乱序单租约 `land(runId)` 无假冲突 + `orderIds` 自动汇聚；
 * (e) `resolveUpstreamWorktreeRuns` / `collectSubtreeOrderIds` 与 `DaemonRunController.managedRuns` 端到端接线（含只读下游临时集成检出）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Governance as G, GraphTopologyDef, NodeRequestV2 } from "@calcite/contract";
import { createCalciteDaemon, WorkspaceWriteLock } from "@calcite/daemon";
import { authorityDigest, GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import {
  GovernanceWorktreePool,
  WorktreeIntegrationConflictError,
} from "./worktree-pool.ts";
import {
  collectSubtreeOrderIds,
  resolveUpstreamWorktreeRuns,
} from "./managed-run.ts";
import type { ManagedGrantWorktreeExt } from "../modules/runs/managed-run-bridge.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function runNodeTest(cwd: string): string {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  delete cleanEnv.NODE_TEST_CONTEXT;
  return execFileSync("node", ["--test"], {
    cwd,
    env: cleanEnv,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function makeFixtureRepo(t: { after(fn: () => void): void }, prefix = "calcite-wt-stack-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
    } catch {
      /* ignore */
    }
  });
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "test"), { recursive: true });
  writeFileSync(join(dir, ".gitignore"), ".calcite/\nnode_modules/\n", "utf8");
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "wt-stack-fixture", version: "1.0.0", type: "module", scripts: { test: "node --test" } }, null, 2) + "\n",
    "utf8",
  );
  writeFileSync(join(dir, "src/math.js"), "export function add(a, b) {\n  return a + b;\n}\n", "utf8");
  writeFileSync(
    join(dir, "src/strings.js"),
    "export function trimLines(input) {\n  return String(input ?? '').trim();\n}\n",
    "utf8",
  );
  writeFileSync(
    join(dir, "test/all.test.js"),
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { add } from "../src/math.js";',
      'import { trimLines } from "../src/strings.js";',
      "",
      'test("baseline", () => {',
      "  assert.equal(add(1, 2), 3);",
      '  assert.equal(trimLines(" hi "), "hi");',
      "});",
      "",
    ].join("\n"),
    "utf8",
  );
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.name", "Calcite Stack Test"]);
  git(dir, ["config", "user.email", "stack@example.com"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "initial fixture"]);
  return dir;
}

test("(a)+(c) 双并行兄弟修改 + 下游堆叠集成测试在合入前通过 + 订单聚合 Diff 与一键 landOrder 落盘修剪", async (t) => {
  const repo = makeFixtureRepo(t, "calcite-wt-stack-e2e-");
  const pool = new GovernanceWorktreePool(repo);
  const lock = new WorkspaceWriteLock();
  t.after(async () => {
    await pool.disposeAll();
  });

  // 1) 并行分配两个兄弟 worktree（均从原始 baseHead 分叉）
  const [mathLease, strLease] = await Promise.all([
    pool.allocate({ runId: "run-math", orderId: "ord-1", stepId: "s_math", attempt: 1 }),
    pool.allocate({ runId: "run-strings", orderId: "ord-1", stepId: "s_strings", attempt: 1 }),
  ]);
  assert.ok(mathLease && strLease);
  assert.equal(mathLease.upstreamRunIds, undefined);
  assert.equal(strLease.upstreamRunIds, undefined);

  writeFileSync(
    join(mathLease.worktreePath, "src/math.js"),
    [
      "export function add(a, b) {",
      "  return a + b;",
      "}",
      "export function clamp(v, min, max) {",
      "  return Math.min(max, Math.max(min, v));",
      "}",
      "export function average(arr) {",
      "  if (!Array.isArray(arr) || arr.length === 0) return 0;",
      "  return arr.reduce((s, n) => s + n, 0) / arr.length;",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(strLease.worktreePath, "src/strings.js"),
    [
      "export function trimLines(input) {",
      "  return String(input ?? '').trim();",
      "}",
      "export function slugify(text) {",
      "  return String(text ?? '').trim().toLowerCase().replace(/\\s+/g, '-');",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );

  // 合入前主仓必须 100% 干净
  assert.equal(git(repo, ["status", "--short"]), "");

  // 2) 下游 n_tests 传入 upstreamRunIds 分配堆叠集成 worktree
  const testLease = await pool.allocate({
    runId: "run-tests",
    orderId: "ord-1",
    stepId: "n_tests",
    attempt: 1,
    upstreamRunIds: ["run-math", "run-strings"],
  });
  assert.ok(testLease);
  assert.deepEqual(testLease.upstreamRunIds, ["run-math", "run-strings"]);
  assert.ok(testLease.rootBaseSnapRef);

  // 验证下游 worktree 无需合入即可同时看到两个兄弟的修改
  assert.match(readFileSync(join(testLease.worktreePath, "src/math.js"), "utf8"), /export function clamp/);
  assert.match(readFileSync(join(testLease.worktreePath, "src/strings.js"), "utf8"), /export function slugify/);
  assert.equal(git(repo, ["status", "--short"]), "", "堆叠分配绝不得污染主工作区");

  // 下游编辑 test/all.test.js 导入两个新模块并在隔离 worktree 内真实跑 node --test
  writeFileSync(
    join(testLease.worktreePath, "test/all.test.js"),
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { add, clamp, average } from "../src/math.js";',
      'import { trimLines, slugify } from "../src/strings.js";',
      "",
      'test("integrated math & strings before land", () => {',
      "  assert.equal(add(1, 2), 3);",
      "  assert.equal(clamp(15, 0, 10), 10);",
      "  assert.equal(average([]), 0);",
      "  assert.equal(average([2, 4, 6]), 4);",
      '  assert.equal(trimLines(" hi "), "hi");',
      '  assert.equal(slugify("  Hello   World  "), "hello-world");',
      "});",
      "",
    ].join("\n"),
    "utf8",
  );
  const isolatedTestOut = runNodeTest(testLease.worktreePath);
  assert.match(isolatedTestOut, /pass 1/i);

  // 堆叠 worktree 的单租约 diff 仅报告自身增量改动（不重复计算上游改动）
  const testDiff = await pool.collectDiffSummary("run-tests");
  assert.ok(testDiff);
  assert.deepEqual(testDiff.filesChanged, ["test/all.test.js"]);

  // 3) 订单级聚合 Diff（异步真实预演 + 同步缓存投影）
  const orderSummary = await pool.collectOrderDiffSummary(["ord-1"]);
  assert.equal(orderSummary.leaseCount, 3);
  assert.equal(orderSummary.canLandCleanly, true);
  assert.deepEqual(orderSummary.conflicts, []);
  assert.deepEqual(orderSummary.filesChanged, ["src/math.js", "src/strings.js", "test/all.test.js"]);
  assert.ok(orderSummary.insertions > 0);
  assert.deepEqual(
    orderSummary.leases.map((l) => l.runId),
    ["run-math", "run-strings", "run-tests"],
    "逐租约拆解必须按拓扑顺序输出",
  );

  const cachedSummary = pool.getCachedOrderDiffSummary(["ord-1"]);
  assert.equal(cachedSummary.leaseCount, 3);
  assert.equal(cachedSummary.canLandCleanly, true);
  assert.deepEqual(cachedSummary.filesChanged, ["src/math.js", "src/strings.js", "test/all.test.js"]);

  // 落盘前主仓依然 100% 干净
  assert.equal(git(repo, ["status", "--short"]), "");

  // 4) 一键整单合入 landOrder
  let mainLockHits = 0;
  const landRes = await pool.landOrder(["ord-1"], async () => {
    mainLockHits++;
    return lock.acquire("ord-1:main", { mode: "write", queue: true });
  });
  assert.equal(landRes.ok, true);
  if (landRes.ok) {
    assert.deepEqual(landRes.landedRunIds, ["run-math", "run-strings", "run-tests"]);
    assert.deepEqual(landRes.filesChanged, ["src/math.js", "src/strings.js", "test/all.test.js"]);
    assert.equal(landRes.leases.length, 3);
    assert.ok(landRes.mergedSnapRef);
  }
  assert.equal(mainLockHits, 1, "landOrder 应仅获取一次主仓写锁完成原子合入");

  // 合入后全部 worktree 已物理删除并 prune，主仓 node --test 100% 通过
  assert.equal(pool.listLeases().length, 0);
  assert.equal(existsSync(mathLease.worktreePath), false);
  assert.equal(existsSync(strLease.worktreePath), false);
  assert.equal(existsSync(testLease.worktreePath), false);
  assert.equal(existsSync(join(repo, ".calcite", "governance", "worktrees.json")), false);
  const wtDir = join(repo, ".calcite", "worktrees");
  assert.equal(existsSync(wtDir) ? readdirSync(wtDir).length : 0, 0);
  assert.equal(git(repo, ["worktree", "list", "--porcelain"]).includes(".calcite/worktrees"), false);

  const mainTestOut = runNodeTest(repo);
  assert.match(mainTestOut, /pass 1/i);
});

test("(b) 双兄弟同行冲突：堆叠 allocate 抛结构化错误、collectOrderDiffSummary 预检冲突、landOrder 安全中止零污染", async (t) => {
  const repo = makeFixtureRepo(t, "calcite-wt-stack-conflict-");
  const pool = new GovernanceWorktreePool(repo);
  t.after(async () => {
    await pool.disposeAll();
  });

  const l1 = await pool.allocate({ runId: "run-c1", orderId: "ord-c", stepId: "s1", attempt: 1 });
  const l2 = await pool.allocate({ runId: "run-c2", orderId: "ord-c", stepId: "s2", attempt: 1 });
  assert.ok(l1 && l2);

  // 两个兄弟改写 src/math.js 的同一行制造真实 3-way 冲突
  writeFileSync(join(l1.worktreePath, "src/math.js"), "export function add(a, b) {\n  return a + b + 100;\n}\n", "utf8");
  writeFileSync(join(l2.worktreePath, "src/math.js"), "export function add(a, b) {\n  return a + b + 999;\n}\n", "utf8");

  // 1) 下游尝试堆叠分配必须抛出结构化 WorktreeIntegrationConflictError 且不污染主仓、不泄露新 worktree
  await assert.rejects(
    () =>
      pool.allocate({
        runId: "run-downstream",
        orderId: "ord-c",
        stepId: "s_down",
        attempt: 1,
        upstreamRunIds: ["run-c1", "run-c2"],
      }),
    (err: unknown) => {
      assert.ok(err instanceof WorktreeIntegrationConflictError);
      assert.equal(err.code, "WORKTREE_INTEGRATION_CONFLICT");
      assert.deepEqual(err.conflicts, ["src/math.js"]);
      assert.equal(err.conflictingRunId, "run-c2");
      assert.deepEqual(err.upstreamRunIds, ["run-c1", "run-c2"]);
      return true;
    },
  );
  assert.equal(pool.getLease("run-downstream"), undefined);
  assert.equal(git(repo, ["status", "--short"]), "");

  // 2) collectOrderDiffSummary 冲突预检报告 canLandCleanly=false 并列出冲突文件
  const preview = await pool.collectOrderDiffSummary(["ord-c"]);
  assert.equal(preview.canLandCleanly, false);
  assert.equal(preview.conflicts.length, 1);
  assert.equal(preview.conflicts[0]!.runId, "run-c2");
  assert.deepEqual(preview.conflicts[0]!.conflicts, ["src/math.js"]);
  assert.equal(git(repo, ["status", "--short"]), "");

  // 3) landOrder 遇冲突立即中止：主仓 100% 保持原始基线，两条租约完整保留
  const landRes = await pool.landOrder(["ord-c"]);
  assert.equal(landRes.ok, false);
  if (!landRes.ok) {
    assert.equal(landRes.failedRunId, "run-c2");
    assert.equal(landRes.failedStepId, "s2");
    assert.deepEqual(landRes.conflicts, ["src/math.js"]);
    assert.deepEqual(landRes.landedRunIds, []);
    assert.equal(landRes.worktreePath, l2.worktreePath);
  }
  assert.equal(git(repo, ["status", "--short"]), "", "landOrder 冲突时连第一条租约也不能泄漏到主仓");
  assert.equal(readFileSync(join(repo, "src/math.js"), "utf8"), "export function add(a, b) {\n  return a + b;\n}\n");
  assert.equal(pool.listLeases("ord-c").length, 2);
});

test("(d) 堆叠下游覆盖上游同文件 + 乱序单租约 land(runId) 零假冲突 + orderIds 自动发现上游", async (t) => {
  const repo = makeFixtureRepo(t, "calcite-wt-stack-supersede-");
  const pool = new GovernanceWorktreePool(repo);
  const lock = new WorkspaceWriteLock();
  t.after(async () => {
    await pool.disposeAll();
  });

  const leaseA = await pool.allocate({ runId: "run-a", orderId: "ord-s", stepId: "s_a", attempt: 1 });
  assert.ok(leaseA);
  writeFileSync(
    join(leaseA.worktreePath, "src/math.js"),
    "export function add(a, b) {\n  return a + b;\n}\nexport function mul(a, b) {\n  return a * b + 1;\n}\n",
    "utf8",
  );

  // 通过 orderIds（不传 upstreamRunIds）自动堆叠同单活跃租约
  const leaseB = await pool.allocate({
    runId: "run-b",
    orderId: "ord-s",
    stepId: "s_b",
    attempt: 1,
    orderIds: ["ord-s"],
  });
  assert.ok(leaseB);
  assert.deepEqual(leaseB.upstreamRunIds, ["run-a"]);
  assert.match(readFileSync(join(leaseB.worktreePath, "src/math.js"), "utf8"), /export function mul/);

  // 下游在 src/math.js 上修正 mul（覆盖上游修改）并新增测试文件
  writeFileSync(
    join(leaseB.worktreePath, "src/math.js"),
    "export function add(a, b) {\n  return a + b;\n}\nexport function mul(a, b) {\n  return a * b;\n}\n",
    "utf8",
  );
  writeFileSync(join(leaseB.worktreePath, "src/extra.js"), "export const ok = true;\n", "utf8");

  const acquireMain = () => lock.acquire("ord-s:main", { mode: "write", queue: true });

  // 先合入下游 run-b，再合入被覆盖的上游 run-a：不得产生假冲突，且保留下游修正后的 mul
  const resB = await pool.land("run-b", acquireMain);
  assert.equal(resB.ok, true);
  assert.match(readFileSync(join(repo, "src/math.js"), "utf8"), /return a \* b;\n/);
  assert.equal(readFileSync(join(repo, "src/extra.js"), "utf8"), "export const ok = true;\n");

  const resA = await pool.land("run-a", acquireMain);
  assert.equal(resA.ok, true, "已被下游覆盖的上游租约单独合入时不应触发假冲突");
  assert.match(readFileSync(join(repo, "src/math.js"), "utf8"), /return a \* b;\n/, "不应回退下游的修正");
  assert.equal(pool.listLeases().length, 0);
});

test("(e) managed-run 上游解析（含多层级子单 needs 链）与 DaemonRunController.managedRuns 端到端堆叠执行", async (t) => {
  const domain = { rootGraphId: "g-e2e", branchId: "main" } as const;
  const assistant: G.Endpoint = { ...domain, kind: "assistant", threadId: "t1" };
  const mkOrder = (id: string, parent?: { orderId: string; stepId: string }): G.Order => ({
    id,
    ...(parent ? { parent } : {}),
    issuer: assistant,
    assignee: assistant,
    attempt: 1,
    revision: 1,
    mode: "bounded",
    policyRevision: 1,
    objective: id,
    criteria: [{ id: "c1", text: "done" }],
    limits: { costMicros: 0, maxNodes: 6, maxDepth: 2, parallelism: 2, maxAttempts: 2, maxIdleTurns: 4 },
    status: "running",
  });
  const mkWorker = (uid: string): G.Step["assignee"] => ({
    ...domain,
    chamberPath: [],
    nodeUid: uid,
    incarnation: `inc-${uid}`,
    kind: "worker",
  });

  // 构造跨父子订单的 snapshot：ord_root 有两个已验收子单（ord_math, ord_strings）+ 下游子单 ord_tests
  const orders = new Map<string, G.OrderWrite>([
    [
      "ord_root",
      {
        expectedRevision: 1,
        order: mkOrder("ord_root"),
        goals: [{ id: "g1", title: "root", status: "active" }],
        steps: [
          { id: "st_math", goalId: "g1", needs: [], expected: "math", assignee: assistant, status: "accepted", execution: { kind: "child", orderId: "ord_math" } },
          { id: "st_str", goalId: "g1", needs: [], expected: "str", assignee: assistant, status: "accepted", execution: { kind: "child", orderId: "ord_strings" } },
          { id: "st_running", goalId: "g1", needs: [], expected: "inflight", assignee: mkWorker("w_run"), status: "running", execution: { kind: "run", runId: "run-inflight", actionId: "a-run" } },
          { id: "st_tests", goalId: "g1", needs: ["st_math", "st_str"], expected: "tests", assignee: assistant, status: "running", execution: { kind: "child", orderId: "ord_tests" } },
        ],
      },
    ],
    [
      "ord_math",
      {
        expectedRevision: 1,
        order: { ...mkOrder("ord_math", { orderId: "ord_root", stepId: "st_math" }), status: "accepted" },
        goals: [{ id: "gm", title: "m", status: "done" }],
        steps: [
          { id: "s1", goalId: "gm", needs: [], expected: "math impl", assignee: mkWorker("w_m"), status: "accepted", execution: { kind: "run", runId: "run-m1", actionId: "am1" } },
        ],
      },
    ],
    [
      "ord_strings",
      {
        expectedRevision: 1,
        order: { ...mkOrder("ord_strings", { orderId: "ord_root", stepId: "st_str" }), status: "accepted" },
        goals: [{ id: "gs", title: "s", status: "done" }],
        steps: [
          { id: "s1", goalId: "gs", needs: [], expected: "str impl", assignee: mkWorker("w_s"), status: "accepted", execution: { kind: "run", runId: "run-s1", actionId: "as1" } },
        ],
      },
    ],
    [
      "ord_tests",
      {
        expectedRevision: 1,
        order: mkOrder("ord_tests", { orderId: "ord_root", stepId: "st_tests" }),
        goals: [{ id: "gt", title: "t", status: "active" }],
        steps: [
          { id: "s_prep", goalId: "gt", needs: [], expected: "prep", assignee: mkWorker("w_p"), status: "accepted", execution: { kind: "run", runId: "run-p1", actionId: "ap1" } },
          { id: "s_run_tests", goalId: "gt", needs: ["s_prep"], expected: "run tests", assignee: mkWorker("w_t"), status: "ready" },
        ],
      },
    ],
  ]);

  assert.deepEqual(collectSubtreeOrderIds({ orders }, "ord_root"), ["ord_root", "ord_math", "ord_strings", "ord_tests"]);
  const resolved = resolveUpstreamWorktreeRuns(
    { orders },
    "ord_tests",
    "s_run_tests",
    new Set(["run-m1", "run-s1", "run-p1", "run-inflight"]),
  );
  assert.deepEqual(resolved.upstreamRunIds, ["run-m1", "run-s1", "run-p1"], "必须按父 needs 链 + 本单 needs 链排序，且排除在途 running 兄弟");
  assert.ok(resolved.orderIds.includes("ord_tests"));
  assert.ok(resolved.orderIds.includes("ord_math"));
  assert.ok(resolved.orderIds.includes("ord_strings"));

  // 端到端验证 run-lifecycle.ts：双并行 writable engineer -> 下游 writable test engineer -> 下游只读 verifier
  const repo = makeFixtureRepo(t, "calcite-wt-stack-daemon-");
  const graphId = "g-stack-e2e";
  const store = new GraphPackageStore(repo);
  const graph: GraphTopologyDef = {
    schemaVersion: 2,
    id: graphId,
    name: graphId,
    version: 1,
    profileTags: [],
    maxLoopCount: 3,
    blackboard: {},
    edges: {},
    nodes: {
      n_math: { uid: "n_math", primitive: "worker", prefabId: "builtin:engineer", lifecycle: "active", execMode: "active", overrides: {} },
      n_strings: { uid: "n_strings", primitive: "worker", prefabId: "builtin:engineer", lifecycle: "active", execMode: "active", overrides: {} },
      n_tests: { uid: "n_tests", primitive: "worker", prefabId: "builtin:engineer", lifecycle: "active", execMode: "active", overrides: {} },
      n_verify: { uid: "n_verify", primitive: "worker", prefabId: "builtin:reader", lifecycle: "active", execMode: "active", overrides: { toolMode: "readonly", snapshotBeforeRun: false } },
    },
  };
  store.commitVersion(graph, { timestamp: 1 });
  const prefabs = new PrefabRegistry({ workspaceDir: repo });
  prefabs.loadAll();
  const expected = { ...store.getRevisionInfo(graphId)!, authorityHash: authorityDigest(graph, prefabs) };

  const pool = new GovernanceWorktreePool(repo);
  let verifySawBothEdits = false;
  let verifyCwd = "";

  const daemon = await createCalciteDaemon({
    workspaceDir: repo,
    agentDir: join(repo, ".calcite", "agent"),
    port: 0,
    modelService: null,
    governancePump: false,
    testIsolated: true,
    executorFactory: {
      async create(node) {
        return {
          nodeUid: node.uid,
          async execute(req: NodeRequestV2) {
            if (node.uid === "n_math") {
              writeFileSync(
                join(req.cwd, "src/math.js"),
                "export function add(a, b) { return a + b; }\nexport function double(x) { return x * 2; }\n",
                "utf8",
              );
              return { content: "math updated" };
            }
            if (node.uid === "n_strings") {
              writeFileSync(
                join(req.cwd, "src/strings.js"),
                "export function trimLines(s) { return String(s ?? '').trim(); }\nexport function upper(s) { return String(s).toUpperCase(); }\n",
                "utf8",
              );
              return { content: "strings updated" };
            }
            if (node.uid === "n_tests") {
              writeFileSync(
                join(req.cwd, "test/all.test.js"),
                [
                  'import test from "node:test";',
                  'import assert from "node:assert/strict";',
                  'import { double } from "../src/math.js";',
                  'import { upper } from "../src/strings.js";',
                  'test("both stacked", () => { assert.equal(double(4), 8); assert.equal(upper("ok"), "OK"); });',
                  "",
                ].join("\n"),
                "utf8",
              );
              const out = runNodeTest(req.cwd);
              return { content: out };
            }
            // n_verify（只读步骤）同样在临时堆叠 worktree 中看到全部未合入改动
            verifyCwd = req.cwd;
            const out = runNodeTest(req.cwd);
            verifySawBothEdits = /pass 1/i.test(out);
            return { content: `verified: ${out}` };
          },
          refresh() {},
          async reset() {},
          dispose() {},
        };
      },
    },
  });
  t.after(async () => {
    await pool.disposeAll();
    await daemon.close();
  });

  const upstreamsByStep = new Map<string, string[]>();
  const runs = daemon.controller.managedRuns((req): ManagedGrantWorktreeExt & { upstreamRunIds?: string[] } => ({
    allowedUids: new Set(["n_math", "n_strings", "n_tests", "n_verify"]),
    allowedPrefabIds: new Set(["builtin:engineer", "builtin:reader"]),
    goal: `run ${req.stepId}`,
    maxParallel: 2,
    worktreePool: pool,
    ...(upstreamsByStep.has(req.stepId) ? { upstreamRunIds: upstreamsByStep.get(req.stepId) } : {}),
  }));

  const mkReq = (actionId: string, stepId: string, nodeUid: string): G.ManagedRun => ({
    rootGraphId: graphId,
    branchId: "main",
    orderId: "ord-daemon",
    attempt: 1,
    stepId,
    actionId,
    expected,
    policyRevision: 1,
    target: { mode: "run_single_node", nodeUid },
    chamberPath: [],
  });

  // 1) 并行运行 n_math 与 n_strings
  const [rMath, rStr] = await Promise.all([
    runs.startManaged(mkReq("act-m", "s_math", "n_math")),
    runs.startManaged(mkReq("act-s", "s_strings", "n_strings")),
  ]);
  await Promise.all([
    daemon.controller.waitForManagedRun(rMath.runId),
    daemon.controller.waitForManagedRun(rStr.runId),
  ]);

  // 2) 下游 n_tests 未显式传 upstreamRunIds 时，run-lifecycle.ts 自动回退集成同订单已完成活跃租约
  const rTests = await runs.startManaged(mkReq("act-t", "s_tests", "n_tests"));
  await daemon.controller.waitForManagedRun(rTests.runId);
  const testsLease = pool.getLease(rTests.runId);
  assert.ok(testsLease);
  assert.deepEqual(
    [...(testsLease.upstreamRunIds ?? [])].sort(),
    [rMath.runId, rStr.runId].sort(),
    "未显式传 upstreamRunIds 时应自动堆叠同订单已完成活跃租约",
  );

  // 3) 丢弃一个额外的堆叠下游租约不应破坏上游租约或主仓
  const extraStacked = await pool.allocate({
    runId: "run-extra-discard",
    orderId: "ord-daemon",
    stepId: "s_extra",
    attempt: 1,
    upstreamRunIds: [rMath.runId, rStr.runId, rTests.runId],
  });
  assert.ok(extraStacked);
  writeFileSync(join(extraStacked.worktreePath, "src/discard-me.js"), "export const x = 1;\n", "utf8");
  assert.equal(await pool.discard("run-extra-discard"), true);
  assert.equal(existsSync(extraStacked.worktreePath), false);
  assert.equal(existsSync(join(repo, "src/discard-me.js")), false);

  // 4) 只读 n_verify 也能在临时集成 worktree 中执行验证，结束后自动清理该只读检出
  upstreamsByStep.set("s_verify", [rMath.runId, rStr.runId, rTests.runId]);
  const rVerify = await runs.startManaged(mkReq("act-v", "s_verify", "n_verify"));
  await daemon.controller.waitForManagedRun(rVerify.runId);
  assert.equal(verifySawBothEdits, true, "只读下游步骤应能在临时堆叠 worktree 中验证未合入代码");
  assert.notEqual(verifyCwd, repo);
  assert.equal(pool.getLease(rVerify.runId), undefined, "只读步骤结束后应自动释放临时检出");

  // 主仓仍 100% 干净，一键 landOrder 全部落盘
  assert.equal(git(repo, ["status", "--short"]), "");
  assert.equal(pool.listLeases("ord-daemon").length, 3);
  const landed = await pool.landOrder(["ord-daemon"]);
  assert.equal(landed.ok, true);
  assert.equal(pool.listLeases("ord-daemon").length, 0);
  const finalOut = runNodeTest(repo);
  assert.match(finalOut, /pass 1/i);
});

test("(f) Depth-2 并行兄弟子单（无 parent needs 边）跨子单堆叠集成 + 排除并发无关根任务与 cancelled 订单 + 子树一键 landOrder", async (t) => {
  const repo = makeFixtureRepo(t, "calcite-wt-stack-depth2-");
  const pool = new GovernanceWorktreePool(repo);
  t.after(async () => {
    await pool.disposeAll();
  });

  const domain = { rootGraphId: "g-d2", branchId: "main" } as const;
  const assistant: G.Endpoint = { ...domain, kind: "assistant", threadId: "t-d2" };
  const mkOrder = (id: string, status: G.Order["status"], parent?: { orderId: string; stepId: string }): G.Order => ({
    id,
    ...(parent ? { parent } : {}),
    issuer: assistant,
    assignee: assistant,
    attempt: 1,
    revision: 1,
    mode: "bounded",
    policyRevision: 1,
    objective: id,
    criteria: [{ id: "c1", text: "done" }],
    limits: { costMicros: 0, maxNodes: 6, maxDepth: 2, parallelism: 2, maxAttempts: 2, maxIdleTurns: 4 },
    status,
  });
  const mkWorker = (uid: string): G.Step["assignee"] => ({
    ...domain,
    chamberPath: [],
    nodeUid: uid,
    incarnation: `inc-${uid}`,
    kind: "worker",
  });

  // C-01（ord_c1）与 C-02（ord_c2）并行委派（st_c2.needs === []），另有无关并发根 ord_other 及 cancelled 历史单
  const lPricing = await pool.allocate({ runId: "run-pricing", orderId: "ord_c1", stepId: "s_pricing", attempt: 1 });
  const lInvoice = await pool.allocate({ runId: "run-invoice", orderId: "ord_c2", stepId: "s_invoice", attempt: 1 });
  const lOtherRoot = await pool.allocate({ runId: "run-other", orderId: "ord_other_root", stepId: "s_other", attempt: 1 });
  const lCancelled = await pool.allocate({ runId: "run-cancelled", orderId: "ord_cancelled", stepId: "s_old", attempt: 1 });
  assert.ok(lPricing && lInvoice && lOtherRoot && lCancelled);

  writeFileSync(
    join(lPricing.worktreePath, "src/math.js"),
    "export function add(a, b) { return a + b; }\nexport function calcLineTotal(p, q) { return p * q; }\n",
    "utf8",
  );
  writeFileSync(
    join(lInvoice.worktreePath, "src/strings.js"),
    'import { calcLineTotal } from "./math.js";\nexport function trimLines(s) { return String(s ?? "").trim(); }\nexport function formatInvoice(p, q) { return `TOTAL:${calcLineTotal(p, q)}`; }\n',
    "utf8",
  );
  writeFileSync(join(lOtherRoot.worktreePath, "other.txt"), "unrelated root\n", "utf8");
  writeFileSync(join(lCancelled.worktreePath, "cancelled.txt"), "stale cancelled\n", "utf8");

  const orders = new Map<string, G.OrderWrite>([
    [
      "ord_root",
      {
        expectedRevision: 1,
        order: mkOrder("ord_root", "running"),
        goals: [{ id: "g1", title: "root", status: "active" }],
        steps: [
          { id: "st_c1", goalId: "g1", needs: [], expected: "pricing", assignee: assistant, status: "running", execution: { kind: "child", orderId: "ord_c1" } },
          { id: "st_c2", goalId: "g1", needs: [], expected: "invoice+tests", assignee: assistant, status: "running", execution: { kind: "child", orderId: "ord_c2" } },
          { id: "st_old", goalId: "g1", needs: [], expected: "old", assignee: assistant, status: "void", execution: { kind: "child", orderId: "ord_cancelled" } },
        ],
      },
    ],
    [
      "ord_c1",
      {
        expectedRevision: 1,
        order: mkOrder("ord_c1", "running", { orderId: "ord_root", stepId: "st_c1" }),
        goals: [{ id: "gc1", title: "c1", status: "active" }],
        steps: [
          { id: "s_pricing", goalId: "gc1", needs: [], expected: "pricing impl", assignee: mkWorker("w_p"), status: "accepted", execution: { kind: "run", runId: "run-pricing", actionId: "ap" } },
          { id: "s_inflight", goalId: "gc1", needs: [], expected: "wip", assignee: mkWorker("w_wip"), status: "running", execution: { kind: "run", runId: "run-wip", actionId: "aw" } },
        ],
      },
    ],
    [
      "ord_c2",
      {
        expectedRevision: 1,
        order: mkOrder("ord_c2", "running", { orderId: "ord_root", stepId: "st_c2" }),
        goals: [{ id: "gc2", title: "c2", status: "active" }],
        steps: [
          { id: "s_invoice", goalId: "gc2", needs: [], expected: "invoice impl", assignee: mkWorker("w_i"), status: "accepted", execution: { kind: "run", runId: "run-invoice", actionId: "ai" } },
          { id: "s_tests", goalId: "gc2", needs: ["s_invoice"], expected: "run tests", assignee: mkWorker("w_t"), status: "ready" },
        ],
      },
    ],
    [
      "ord_cancelled",
      {
        expectedRevision: 1,
        order: mkOrder("ord_cancelled", "cancelled", { orderId: "ord_root", stepId: "st_old" }),
        goals: [],
        steps: [
          { id: "s_old", goalId: "g1", needs: [], expected: "old", assignee: mkWorker("w_o"), status: "accepted", execution: { kind: "run", runId: "run-cancelled", actionId: "ao" } },
        ],
      },
    ],
    [
      "ord_other_root",
      {
        expectedRevision: 1,
        order: mkOrder("ord_other_root", "running"),
        goals: [],
        steps: [
          { id: "s_other", goalId: "g1", needs: [], expected: "other", assignee: mkWorker("w_x"), status: "accepted", execution: { kind: "run", runId: "run-other", actionId: "ax" } },
        ],
      },
    ],
  ]);

  const resolved = resolveUpstreamWorktreeRuns({ orders }, "ord_c2", "s_tests", pool);
  assert.deepEqual(
    resolved.upstreamRunIds,
    ["run-pricing", "run-invoice"],
    "C-02 的 s_tests 必须自动看到并行兄弟子单 C-01 已完成的 run-pricing，同时排除 running/cancelled/无关根任务",
  );

  // 用解析结果分配 s_tests 堆叠 worktree，验证未合入前即能同时导入 C-01 和 C-02 的新函数并跑通 node --test
  const lTests = await pool.allocate({
    runId: "run-d2-tests",
    orderId: "ord_c2",
    stepId: "s_tests",
    attempt: 1,
    upstreamRunIds: resolved.upstreamRunIds,
  });
  assert.ok(lTests);
  assert.equal(existsSync(join(lTests.worktreePath, "other.txt")), false);
  assert.equal(existsSync(join(lTests.worktreePath, "cancelled.txt")), false);

  writeFileSync(
    join(lTests.worktreePath, "test/all.test.js"),
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { formatInvoice } from "../src/strings.js";',
      'test("depth-2 cross-sibling integration", () => { assert.equal(formatInvoice(25, 4), "TOTAL:100"); });',
      "",
    ].join("\n"),
    "utf8",
  );
  assert.match(runNodeTest(lTests.worktreePath), /pass 1/i);
  assert.equal(git(repo, ["status", "--short"]), "", "合入前主仓仍 100% 干净");

  // 丢弃无关/取消租约后，一键 landOrder 整棵根子树 [ord_root, ord_c1, ord_c2]
  await pool.discard("run-other");
  await pool.discard("run-cancelled");
  const subtree = collectSubtreeOrderIds({ orders }, "ord_root");
  const landed = await pool.landOrder(subtree);
  assert.equal(landed.ok, true);
  if (landed.ok) assert.equal(landed.landedRunIds.length, 3);
  assert.equal(pool.listLeases().length, 0);
  assert.match(runNodeTest(repo), /pass 1/i);
});
