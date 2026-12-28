/**
 * Wave SW-2 (Part A) 真实 Git 集成单测：
 * 1. 两步并行分配独立 Worktree 并同时持有 WorkspaceWriteLock({ mode: "write", usesWorktree: true })，
 *    零串行阻塞并行修改 `a.ts` 与 `b.ts`（同时验证 DaemonRunController.managedRuns 端到端并行执行与回执落盘）；
 * 2. `collectDiffSummary` 精确报告新增/修改文件列表与行增删统计；
 * 3. `land()` 对两份 worktree 执行真实 3-way merge 合入主仓并彻底清理 worktree；
 * 4. 同行冲突编辑返回 `{ ok: false, conflicts: [...] }`，主仓 100% 完好且冲突 worktree 保留供审阅/返工；
 * 5. `discard()` / `discardOrder()` / `disposeAll()` 清理 worktree 与持久化注册表，主仓一尘不染；
 * 6. `evaluateMechanicalChecks` 区分 exitCode=0 与 exitCode=1、检出空 diff 与声称改代码矛盾、缺失必查告警；
 * 7. 非 Git 临时目录与无提交空仓库 `isEligible() === false` 且平滑降级串行锁。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Governance as G, GraphTopologyDef, NodeRequestV2 } from "@calcite/contract";
import { createCalciteDaemon, WorkspaceWriteLock } from "@calcite/daemon";
import { authorityDigest, GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import { GovernanceWorktreePool } from "../../apps/daemon/src/governance/worktree-pool.ts";
import {
  buildChildReportEvidence,
  evaluateMechanicalChecks,
  summarizeChildReportEvidence,
  type EvidenceSource,
} from "../../apps/daemon/src/governance/review-evidence.ts";
import {
  getManagedWorktreeReceipt,
  readManagedWorktreeReceipt,
  type ManagedGrantWorktreeExt,
} from "../../apps/daemon/src/modules/runs/managed-run-bridge.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function makeGitRepo(t: { after(fn: () => void): void }, prefix = "calcite-sw2-git-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
    } catch {
      /* ignore */
    }
  });
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.name", "Calcite SW2 Test"]);
  git(dir, ["config", "user.email", "sw2@example.com"]);
  writeFileSync(join(dir, ".gitignore"), ".calcite/\nnode_modules/\n", "utf8");
  writeFileSync(join(dir, "shared.ts"), "export const version = 1;\nexport const label = 'init';\n", "utf8");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "initial commit"]);
  return dir;
}

test("SW2-1/2/3：双可写步骤并发获取 worktree + usesWorktree 写锁、并行写 a.ts/b.ts、准确 diffSummary、3-way merge 双合入并清理", async (t) => {
  const repo = makeGitRepo(t, "calcite-sw2-parallel-");
  const pool = new GovernanceWorktreePool(repo);
  t.after(async () => {
    await pool.disposeAll();
  });

  assert.equal(pool.isEligible(repo), true);

  const lock = new WorkspaceWriteLock();
  const lockKey = "g-sw2:main";

  // 并发分配两份独立 worktree，并用 usesWorktree: true 证明零串行阻塞并行持锁。
  const [leaseA, leaseB] = await Promise.all([
    pool.allocate({ runId: "run-a", orderId: "ord-1", stepId: "step-a", attempt: 1 }),
    pool.allocate({ runId: "run-b", orderId: "ord-1", stepId: "step-b", attempt: 1 }),
  ]);
  assert.ok(leaseA, "step-a 应分配到 worktree");
  assert.ok(leaseB, "step-b 应分配到 worktree");
  assert.notEqual(leaseA.worktreePath, leaseB.worktreePath);
  assert.match(leaseA.baseHead, /^[0-9a-f]{40,64}$/);
  assert.equal(leaseA.baseHead, leaseB.baseHead);
  assert.equal(existsSync(join(repo, ".calcite", "governance", "worktrees.json")), true);

  // 双向屏障：只有当两个步骤同时持锁并进入临界区时才会释放，严格证明无串行阻塞。
  let activeInParallel = 0;
  let maxConcurrent = 0;
  let releaseBarrier!: () => void;
  const bothInside = new Promise<void>((resolve) => {
    releaseBarrier = resolve;
  });

  const runWorker = async (
    leasePath: string,
    fileName: string,
    content: string,
    extraEdit?: () => void,
  ) => {
    const release = await lock.acquire(lockKey, { mode: "write", usesWorktree: true, queue: true });
    try {
      activeInParallel++;
      maxConcurrent = Math.max(maxConcurrent, activeInParallel);
      if (activeInParallel === 2) releaseBarrier();
      await Promise.race([
        bothInside,
        delay(2_000).then(() => {
          throw new Error("两个 usesWorktree 写步骤未能并发进入临界区");
        }),
      ]);
      writeFileSync(join(leasePath, fileName), content, "utf8");
      extraEdit?.();
    } finally {
      activeInParallel--;
      release();
    }
  };

  await Promise.all([
    runWorker(leaseA.worktreePath, "a.ts", "export const a = 1;\nexport const a2 = 2;\n"),
    runWorker(
      leaseB.worktreePath,
      "b.ts",
      "export const b = 10;\nexport const b2 = 20;\nexport const b3 = 30;\n",
      () => {
        writeFileSync(
          join(leaseB.worktreePath, "shared.ts"),
          "export const version = 1;\nexport const label = 'updated-by-b';\n",
          "utf8",
        );
      },
    ),
  ]);

  assert.equal(maxConcurrent, 2, "两份 worktree 写锁必须真正并发执行");
  assert.deepEqual(lock.activeKeys(), [], "并发写锁释放后应清空");

  // 合入前主仓必须保持 100% 隔离未改动。
  assert.equal(existsSync(join(repo, "a.ts")), false);
  assert.equal(existsSync(join(repo, "b.ts")), false);
  assert.equal(readFileSync(join(repo, "shared.ts"), "utf8"), "export const version = 1;\nexport const label = 'init';\n");

  // 2. collectDiffSummary 精确报告文件清单与增删行数（含新未跟踪文件与已跟踪修改）。
  const diffA = await pool.collectDiffSummary("run-a");
  assert.ok(diffA);
  assert.equal(diffA.hasChanges, true);
  assert.deepEqual(diffA.filesChanged, ["a.ts"]);
  assert.equal(diffA.insertions, 2);
  assert.equal(diffA.deletions, 0);
  assert.match(diffA.summary, /a\.ts/);

  const diffB = await pool.collectDiffSummary("run-b");
  assert.ok(diffB);
  assert.equal(diffB.hasChanges, true);
  assert.deepEqual(diffB.filesChanged, ["b.ts", "shared.ts"]);
  assert.equal(diffB.insertions, 4, "b.ts 新增 3 行 + shared.ts 替换新增 1 行");
  assert.equal(diffB.deletions, 1, "shared.ts 替换删除 1 行");
  assert.match(diffB.summary, /b\.ts/);
  assert.match(diffB.summary, /shared\.ts/);

  // 3. land() 通过短暂主工作区写锁将两份 worktree 3-way merge 干净合入主仓并清理。
  let mainLockAcquisitions = 0;
  const acquireMain = async () => {
    mainLockAcquisitions++;
    return lock.acquire(lockKey, { mode: "write", queue: true });
  };

  const landA = await pool.land("run-a", acquireMain);
  assert.equal(landA.ok, true);
  if (landA.ok) {
    assert.deepEqual(landA.filesChanged, ["a.ts"]);
  }
  assert.equal(existsSync(leaseA.worktreePath), false, "run-a 合入后 worktree 必须清理");

  const landB = await pool.land("run-b", acquireMain);
  assert.equal(landB.ok, true);
  if (landB.ok) {
    assert.deepEqual(landB.filesChanged, ["b.ts", "shared.ts"]);
  }
  assert.equal(existsSync(leaseB.worktreePath), false, "run-b 合入后 worktree 必须清理");
  assert.equal(mainLockAcquisitions, 2);

  // 主仓完整包含双步骤成果。
  assert.equal(readFileSync(join(repo, "a.ts"), "utf8"), "export const a = 1;\nexport const a2 = 2;\n");
  assert.equal(
    readFileSync(join(repo, "b.ts"), "utf8"),
    "export const b = 10;\nexport const b2 = 20;\nexport const b3 = 30;\n",
  );
  assert.equal(
    readFileSync(join(repo, "shared.ts"), "utf8"),
    "export const version = 1;\nexport const label = 'updated-by-b';\n",
  );
  assert.equal(pool.listLeases().length, 0);
  const worktreesDir = join(repo, ".calcite", "worktrees");
  assert.equal(existsSync(worktreesDir) ? readdirSync(worktreesDir).length : 0, 0);
  assert.equal(git(repo, ["worktree", "list", "--porcelain"]).includes(".calcite/worktrees"), false);
});

test("SW2-4/5：同行冲突编辑返回 conflicts 且不破坏主仓、保留冲突 worktree；discard/discardOrder 彻底清理", async (t) => {
  const repo = makeGitRepo(t, "calcite-sw2-conflict-");
  const pool = new GovernanceWorktreePool(repo);
  const lock = new WorkspaceWriteLock();
  t.after(async () => {
    await pool.disposeAll();
  });

  const lease1 = await pool.allocate({ runId: "run-c1", orderId: "ord-conflict", stepId: "s1", attempt: 1 });
  const lease2 = await pool.allocate({ runId: "run-c2", orderId: "ord-conflict", stepId: "s2", attempt: 1 });
  const lease3 = await pool.allocate({ runId: "run-d1", orderId: "ord-discard", stepId: "s3", attempt: 1 });
  assert.ok(lease1 && lease2 && lease3);

  // 两个步骤同时改写 shared.ts 第一行造成真实 3-way 冲突。
  writeFileSync(join(lease1.worktreePath, "shared.ts"), "export const version = 100;\nexport const label = 'init';\n");
  writeFileSync(join(lease2.worktreePath, "shared.ts"), "export const version = 999;\nexport const label = 'init';\n");
  writeFileSync(join(lease3.worktreePath, "discarded.ts"), "export const temp = true;\n");

  const acquireMain = () => lock.acquire("g-conflict:main", { mode: "write", queue: true });

  const res1 = await pool.land("run-c1", acquireMain);
  assert.equal(res1.ok, true);
  assert.equal(
    readFileSync(join(repo, "shared.ts"), "utf8"),
    "export const version = 100;\nexport const label = 'init';\n",
  );

  // 第二份合入触发冲突：必须返回 ok:false + conflicts，主仓必须保持 run-c1 的干净内容，且 worktree 存活供审阅。
  const res2 = await pool.land("run-c2", acquireMain);
  assert.equal(res2.ok, false);
  if (!res2.ok) {
    assert.deepEqual(res2.conflicts, ["shared.ts"]);
    assert.match(res2.reason, /conflict/i);
    assert.equal(res2.worktreePath, lease2.worktreePath);
  }
  assert.equal(
    readFileSync(join(repo, "shared.ts"), "utf8"),
    "export const version = 100;\nexport const label = 'init';\n",
    "冲突时主仓绝不能被覆盖或写入冲突标记",
  );
  assert.equal(existsSync(lease2.worktreePath), true, "冲突 worktree 必须保留供审阅/返工");
  assert.ok(pool.getLease("run-c2"));

  // 5. discard() 清理单条 worktree 且主仓一尘不染。
  assert.equal(await pool.discard("run-d1"), true);
  assert.equal(existsSync(lease3.worktreePath), false);
  assert.equal(existsSync(join(repo, "discarded.ts")), false);
  assert.equal(await pool.discard("run-missing"), false);

  // discardOrder() 批量清理冲突订单遗留 worktree。
  const removed = await pool.discardOrder("ord-conflict");
  assert.equal(removed, 1);
  assert.equal(existsSync(lease2.worktreePath), false);
  assert.equal(pool.listLeases().length, 0);
  assert.equal(existsSync(join(repo, ".calcite", "governance", "worktrees.json")), false);
});

test("SW2-端到端桥接：DaemonRunController.startManaged 启用 worktreePool 时双 engineer 并发执行并落盘 worktree 回执", async (t) => {
  const repo = makeGitRepo(t, "calcite-sw2-bridge-");
  const graphId = "sw2-bridge";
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
      e1: { uid: "e1", primitive: "worker", prefabId: "builtin:engineer", lifecycle: "active", execMode: "active", overrides: {} },
      e2: { uid: "e2", primitive: "worker", prefabId: "builtin:engineer", lifecycle: "active", execMode: "active", overrides: {} },
    },
  };
  store.commitVersion(graph, { timestamp: 1 });
  const prefabs = new PrefabRegistry({ workspaceDir: repo });
  prefabs.loadAll();
  const expected = { ...store.getRevisionInfo(graphId)!, authorityHash: authorityDigest(graph, prefabs) };

  const pool = new GovernanceWorktreePool(repo);
  const seenCwds = new Map<string, string>();
  let inFlight = 0;
  let maxInFlight = 0;
  let releaseBoth!: () => void;
  const bothRunning = new Promise<void>((resolve) => {
    releaseBoth = resolve;
  });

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
            seenCwds.set(node.uid, req.cwd);
            inFlight++;
            try {
              maxInFlight = Math.max(maxInFlight, inFlight);
              if (inFlight === 2) releaseBoth();
              const timerAc = new AbortController();
              try {
                await Promise.race([
                  bothRunning,
                  delay(25_000, undefined, { signal: timerAc.signal }).then(() => {
                    throw new Error("两个受管可写 engineer 未能并发进入执行器");
                  }),
                ]);
              } finally {
                timerAc.abort();
              }
              const file = node.uid === "e1" ? "a.ts" : "b.ts";
              writeFileSync(join(req.cwd, file), `export const from = "${node.uid}";\n`, "utf8");
              return { content: `Edited ${file} in isolated worktree.` };
            } finally {
              inFlight--;
            }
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

  const runs = daemon.controller.managedRuns((): ManagedGrantWorktreeExt => ({
    allowedUids: new Set(["e1", "e2"]),
    allowedPrefabIds: new Set(["builtin:engineer"]),
    goal: "parallel worktree implementation",
    maxParallel: 2,
    worktreePool: pool,
  }));

  const makeReq = (actionId: string, stepId: string, nodeUid: string): G.ManagedRun => ({
    rootGraphId: graphId,
    branchId: "main",
    orderId: "ord-bridge",
    attempt: 1,
    stepId,
    actionId,
    expected,
    policyRevision: 1,
    target: { mode: "run_single_node", nodeUid },
    chamberPath: [],
  });

  const [r1, r2] = await Promise.all([
    runs.startManaged(makeReq("act-e1", "s1", "e1")),
    runs.startManaged(makeReq("act-e2", "s2", "e2")),
  ]);
  await Promise.all([
    daemon.controller.waitForManagedRun(r1.runId),
    daemon.controller.waitForManagedRun(r2.runId),
  ]);

  assert.equal(maxInFlight, 2, "两个可写受管运行必须真正并发执行");
  assert.notEqual(seenCwds.get("e1"), repo);
  assert.notEqual(seenCwds.get("e2"), repo);
  assert.notEqual(seenCwds.get("e1"), seenCwds.get("e2"));
  assert.equal(existsSync(join(repo, "a.ts")), false, "合入前主仓不得被直接修改");
  assert.equal(existsSync(join(repo, "b.ts")), false, "合入前主仓不得被直接修改");

  // 校验落盘 managed.json 与内存回执均附带 worktreeRunId / worktreePath / diffSummary。
  const runDir1 = join(repo, ".calcite", "graphs", graphId, "runs", r1.runId);
  const runDir2 = join(repo, ".calcite", "graphs", graphId, "runs", r2.runId);
  const receipt1 = readManagedWorktreeReceipt(runDir1);
  const receipt2 = readManagedWorktreeReceipt(runDir2);
  assert.ok(receipt1 && receipt2);
  assert.equal(receipt1.worktreeRunId, r1.runId);
  assert.equal(receipt1.worktreePath, seenCwds.get("e1"));
  assert.deepEqual(receipt1.diffSummary?.filesChanged, ["a.ts"]);
  assert.equal(receipt1.diffSummary?.insertions, 1);
  assert.equal(receipt2.worktreeRunId, r2.runId);
  assert.equal(receipt2.worktreePath, seenCwds.get("e2"));
  assert.deepEqual(receipt2.diffSummary?.filesChanged, ["b.ts"]);
  assert.deepEqual(getManagedWorktreeReceipt(r1.runId), receipt1);

  // 合入双 worktree 到主仓。
  const mainLock = new WorkspaceWriteLock();
  const land1 = await pool.land(r1.runId, () => mainLock.acquire(`${graphId}:main`, { mode: "write", queue: true }));
  const land2 = await pool.land(r2.runId, () => mainLock.acquire(`${graphId}:main`, { mode: "write", queue: true }));
  assert.equal(land1.ok, true);
  assert.equal(land2.ok, true);
  assert.equal(readFileSync(join(repo, "a.ts"), "utf8"), 'export const from = "e1";\n');
  assert.equal(readFileSync(join(repo, "b.ts"), "utf8"), 'export const from = "e2";\n');
});

test("SW2-6：evaluateMechanicalChecks 区分 exitCode=0/1、检出空 filesChanged 与声称修改矛盾，并集成进 buildChildReportEvidence", () => {
  // 1) exitCode: 0 + 非空 filesChanged + verifierVerdict: PASS -> pass
  const passed = evaluateMechanicalChecks({
    content: "Implemented feature in src/a.ts and updated tests.",
    verificationEvidence: {
      command: "pnpm typecheck",
      exitCode: 0,
      diffSummary: { filesChanged: ["src/a.ts"], insertions: 12, deletions: 2, hasChanges: true },
      verifierVerdict: "PASS",
    },
  });
  assert.equal(passed.status, "pass");
  assert.equal(passed.passed, true);
  assert.equal(passed.exitCode, 0);
  assert.equal(passed.filesChangedCount, 1);
  assert.equal(passed.warnings.length, 0);
  assert.ok(passed.facts.some((f) => f.kind === "exit_code" && f.status === "pass"));
  assert.ok(passed.facts.some((f) => f.kind === "verifier_verdict" && f.status === "pass"));
  assert.ok(passed.facts.some((f) => f.kind === "diff_claim_mismatch" && f.status === "pass"));

  // 2) exitCode: 1 -> fail
  const failed = evaluateMechanicalChecks({
    content: "Ran test suite.",
    verificationEvidence: {
      command: "pnpm test",
      exitCode: 1,
    },
  });
  assert.equal(failed.status, "fail");
  assert.equal(failed.passed, false);
  assert.equal(failed.exitCode, 1);
  assert.ok(failed.facts.some((f) => f.kind === "exit_code" && f.status === "fail"));
  assert.ok(failed.warnings.some((w) => w.includes("退出码 1")));

  // 3) 声称改了代码，但真实 diffSummary.filesChanged 为空 -> diff_claim_mismatch fail
  const mismatch = evaluateMechanicalChecks({
    content: "已修改 src/worktree.ts 并新增单元测试文件。",
    verificationEvidence: {
      exitCode: 0,
      diffSummary: { filesChanged: [], insertions: 0, deletions: 0, hasChanges: false },
    },
  });
  assert.equal(mismatch.status, "fail");
  assert.equal(mismatch.passed, false);
  assert.equal(mismatch.filesChangedCount, 0);
  assert.ok(mismatch.facts.some((f) => f.kind === "diff_claim_mismatch" && f.status === "fail"));
  assert.ok(mismatch.warnings.some((w) => w.includes("filesChanged 为 0")));

  // 4) 未声称修改（显式说明未修改）+ filesChanged 为空 -> 不误报
  const noClaim = evaluateMechanicalChecks({
    content: "只读核查完成，未修改任何文件。",
    verificationEvidence: {
      exitCode: 0,
      diffSummary: { filesChanged: [], hasChanges: false },
    },
  });
  assert.equal(noClaim.status, "pass");
  assert.equal(noClaim.passed, true);

  // 5) 缺少必需机械验证 -> missing_required_check warn
  const missingCheck = evaluateMechanicalChecks({
    content: "完成任务",
    requireCheck: true,
    verificationEvidence: {},
  });
  assert.equal(missingCheck.status, "warn");
  assert.equal(missingCheck.passed, false);
  assert.ok(missingCheck.facts.some((f) => f.kind === "missing_required_check" && f.status === "missing"));

  // 6) buildChildReportEvidence 透传 verificationEvidence 生成 mechanicalChecks，且保持向后兼容
  const domain = { rootGraphId: "g", branchId: "main" } as const;
  const assignee: G.Endpoint = { ...domain, kind: "commander", nodeUid: "A", chamberPath: [], incarnation: "inc-A" };
  const order: G.Order = {
    id: "ord-mech",
    issuer: assignee,
    assignee,
    attempt: 1,
    revision: 1,
    mode: "bounded",
    policyRevision: 1,
    objective: "完成代码改造并通过类型检查",
    criteria: [{ id: "C1", text: "typecheck 通过并真实修改 src/a.ts" }],
    limits: { costMicros: 0, maxNodes: 4, maxDepth: 2, parallelism: 2, maxAttempts: 2, maxIdleTurns: 4 },
    status: "awaiting_review",
  };
  const report: G.Report = {
    id: "rep-1",
    orderId: "ord-mech",
    attempt: 1,
    seq: 1,
    basedOnRevision: 1,
    final: true,
    summary: "已通过 typecheck 并修改 src/a.ts",
    proofs: [{ criterionId: "C1", ref: "run-mech-1", digest: "1".repeat(64) }],
  };
  const src: EvidenceSource = {
    runId: "run-mech-1",
    status: "completed",
    digest: "1".repeat(64),
    bytes: 64,
    content: "Updated src/a.ts and ran typecheck.",
    verificationEvidence: {
      command: "pnpm typecheck",
      exitCode: 1,
      diffSummary: { filesChanged: [], hasChanges: false },
    },
  };
  const evidence = buildChildReportEvidence({
    order,
    report,
    artifactForRef: () => src,
  });
  assert.equal(evidence.proofs[0]!.mechanicalChecks?.status, "fail");
  assert.equal(evidence.proofs[0]!.mechanicalChecks?.facts.length, 2);
  const summary = summarizeChildReportEvidence(evidence);
  assert.equal(summary.mechanicalFailed, 1);
  assert.equal(summary.mechanicalWarned, 0);
});

test("SW2-7：非 Git 临时目录与无 HEAD 空仓库安全返回 isEligible() === false 且 allocate 返回 null", async (t) => {
  const plainDir = mkdtempSync(join(tmpdir(), "calcite-sw2-nongit-"));
  const emptyGitDir = mkdtempSync(join(tmpdir(), "calcite-sw2-emptygit-"));
  t.after(() => {
    rmSync(plainDir, { recursive: true, force: true });
    rmSync(emptyGitDir, { recursive: true, force: true });
  });

  git(emptyGitDir, ["init", "-q"]);
  writeFileSync(join(plainDir, "readme.txt"), "plain\n");
  writeFileSync(join(emptyGitDir, "uncommitted.txt"), "no commits yet\n");

  const plainPool = new GovernanceWorktreePool(plainDir);
  assert.equal(plainPool.isEligible(plainDir), false);
  assert.equal(
    await plainPool.allocate({ runId: "r-plain", orderId: "o", stepId: "s", attempt: 1 }),
    null,
  );

  const emptyPool = new GovernanceWorktreePool(emptyGitDir);
  assert.equal(emptyPool.isEligible(emptyGitDir), false);
  assert.equal(
    await emptyPool.allocate({ runId: "r-empty", orderId: "o", stepId: "s", attempt: 1 }),
    null,
  );
  assert.equal(emptyPool.isEligible(join(plainDir, "does-not-exist")), false);
});
