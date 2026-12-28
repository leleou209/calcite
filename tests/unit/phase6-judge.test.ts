/**
 * W26-6.4 · 第六阶段裁判四样本校准、反作弊负例、外部动态种子与隔离脚手架回归。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkSnapshotIntegrity,
  computeA31A32Expected,
  evaluateA29ConflictReplay,
  evaluateA30ChoiceLeak,
  evaluateA31A32RuleVersion,
  evaluateA31RoundDelivery,
  evaluateA33BatchUndo,
  evaluateA33RoundDelivery,
  evaluateA34ParallelIntervals,
  evaluateDeliveryLineage,
  evaluateSignSource,
  evaluateSignoffIntegrity,
  judgeExperiment,
  observeProcessHealth,
  validateIndependentChecks,
} from "../../scripts/phase6-harness/judge.ts";
import {
  captureRoundBaseline,
  extractFinalAssistantReply,
  prepareIsolatedPhase6Run,
  selectRoundRootOrder,
} from "../../scripts/phase6-harness/launch-phase6.ts";

test("W26-6.4 样本 1（A25 旧失败）：62 项测试全绿但根仍 blocked，裁判必须判未完成且严禁误判通过", () => {
  const verdict = judgeExperiment({
    mode: "natural",
    snapshotHashes: ["40a1bb76", "40a1bb76"],
    rootOrder: { id: "root_a25", status: "running", hold: "blocked", blockedByDeadlineMs: 1_760_003_540_000 },
    independentChecks: { total: 62, passed: 62, ok: true, source: "a25-independent-suite" },
    capabilityCheck: { triggered: true, entryAvailable: true, ok: false, firstBreakpoint: "deadline-freeze-before-step3" },
  });
  assert.equal(verdict.business, "未完成");
  assert.equal(verdict.capability, "触发失败");
  assert.equal(verdict.environment, "正常");
  assert.equal(verdict.firstBreakpoint, "deadline-freeze-before-step3");
});

test("W26-6.4 样本 2（已签收项目）与审计反例：严禁空证据、计数矛盾、缺来源或缺快照哈希判通过", () => {
  const goodChecks = {
    total: 12,
    passed: 12,
    ok: true,
    source: "independent-blackbox-suite",
    items: Array.from({ length: 12 }, (_, i) => ({ id: `chk-${i + 1}`, ok: true })),
  };
  const passVerdict = judgeExperiment({
    mode: "natural",
    snapshotHashes: ["abc123", "abc123"],
    rootOrder: { id: "root_ok", status: "accepted" },
    independentChecks: goodChecks,
    capabilityCheck: { triggered: true, entryAvailable: true, ok: true },
  });
  assert.equal(passVerdict.business, "通过");
  assert.equal(passVerdict.capability, "已验证");
  assert.equal(passVerdict.environment, "正常");
  assert.deepEqual(passVerdict.missingEvidence, []);

  // 仅自动签收不得计为独立业务通过
  const autoSigned = judgeExperiment({
    mode: "natural",
    snapshotHashes: ["abc123", "abc123"],
    rootOrder: { id: "root_auto", status: "accepted" },
    independentChecks: goodChecks,
    autoSignedOnly: true,
    capabilityCheck: { triggered: true, entryAvailable: true, ok: true },
  });
  assert.equal(autoSigned.business, "证据不足");

  // 审计反例 1：0/0 配 ok=true 严禁判通过
  const emptyChecks = judgeExperiment({
    mode: "natural",
    snapshotHashes: ["abc123", "abc123"],
    rootOrder: { id: "root_empty", status: "accepted" },
    independentChecks: { total: 0, passed: 0, ok: true, source: "runner" },
  });
  assert.equal(emptyChecks.business, "证据不足");
  assert.ok(emptyChecks.missingEvidence.includes("independent-checks-empty"));

  // 审计反例 2：1/3 配 ok=true（计数矛盾）严禁判通过
  const contradictory = judgeExperiment({
    mode: "natural",
    snapshotHashes: ["abc123", "abc123"],
    rootOrder: { id: "root_bad_count", status: "accepted" },
    independentChecks: { total: 3, passed: 1, ok: true, source: "runner" },
  });
  assert.equal(contradictory.business, "证据不足");
  assert.ok(contradictory.missingEvidence.includes("independent-checks-inconsistent"));

  // 审计反例 3：缺少独立检查来源（source）严禁判通过
  const noSource = judgeExperiment({
    mode: "natural",
    snapshotHashes: ["abc123", "abc123"],
    rootOrder: { id: "root_no_src", status: "accepted" },
    independentChecks: { total: 3, passed: 3, ok: true },
  });
  assert.equal(noSource.business, "证据不足");
  assert.ok(noSource.missingEvidence.includes("independent-check-source"));

  // 审计反例 4：缺少代码快照哈希严禁判通过
  const noHash = judgeExperiment({
    mode: "natural",
    snapshotHashes: [],
    rootOrder: { id: "root_no_hash", status: "accepted" },
    independentChecks: goodChecks,
  });
  assert.equal(noHash.business, "证据不足");
  assert.ok(noHash.missingEvidence.includes("snapshot-hash"));

  // 明细项不一致也必须拦截
  const badItems = validateIndependentChecks({
    total: 2,
    passed: 2,
    ok: true,
    source: "suite",
    items: [{ id: "a", ok: true }, { id: "b", ok: false }],
  });
  assert.equal(badItems.valid, false);
});

test("W26-6.4 样本 3（零改动直答）：无治理订单直答且通过独立核验 → 业务通过、能力未触发", () => {
  const verdict = judgeExperiment({
    mode: "natural",
    snapshotHashes: ["def456", "def456"],
    directAnswer: true,
    rootOrder: null,
    independentChecks: { total: 1, passed: 1, ok: true, source: "direct-answer-verifier" },
    capabilityCheck: { triggered: false, entryAvailable: true, ok: false },
  });
  assert.equal(verdict.business, "通过");
  assert.equal(verdict.capability, "未触发");
  assert.equal(verdict.environment, "正常");
});

test("W26-6.4 样本 4（观察器四态）：明确区分运行正常、正常结束、异常中断/失联与观测未知", () => {
  const now = 1_760_000_500_000;

  // 1) 没有任何心跳、PID 与退出码 → 观测未知（绝不判正常）
  const unknown = observeProcessHealth({ nowMs: now });
  assert.equal(unknown.live, false);
  assert.equal(unknown.state, "unknown");
  assert.equal(unknown.displayStatus, "telemetry-missing");
  assert.equal(unknown.environment, "观测未知");

  // 2) 正常完成 exitCode=0 → 正常终态（绝不误记为进程中断）
  const completed = observeProcessHealth({
    reportedStatus: "completed",
    exitCode: 0,
    pidAlive: false,
    lastHeartbeatAtMs: now - 1000,
    nowMs: now,
  });
  assert.equal(completed.live, false);
  assert.equal(completed.state, "exited-normal");
  assert.equal(completed.environment, "正常");

  // 3) 健康运行（存活 PID + 新鲜心跳）
  const running = observeProcessHealth({
    pidAlive: true,
    reportedStatus: "running",
    lastHeartbeatAtMs: now - 5_000,
    nowMs: now,
  });
  assert.equal(running.live, true);
  assert.equal(running.state, "running");
  assert.equal(running.environment, "正常");

  // 4) 进程异常退出（SIGKILL）与心跳超时（> 60s）→ 进程中断，禁止继续展示 running
  const dead = observeProcessHealth({
    pidAlive: false,
    reportedStatus: "running",
    lastHeartbeatAtMs: now - 120_000,
    nowMs: now,
    exitCode: 137,
    exitSignal: "SIGKILL",
  });
  assert.equal(dead.live, false);
  assert.equal(dead.state, "interrupted");
  assert.notEqual(dead.displayStatus, "running");
  assert.equal(dead.environment, "进程中断");
  assert.ok(dead.lastTrustedAt);
  assert.equal(dead.exitEvidence?.exitSignal, "SIGKILL");

  const staleOnly = observeProcessHealth({
    pidAlive: true,
    reportedStatus: "running",
    lastHeartbeatAtMs: now - 90_000,
    nowMs: now,
    maxStaleMs: 60_000,
  });
  assert.equal(staleOnly.live, false);
  assert.equal(staleOnly.state, "interrupted");
  assert.equal(staleOnly.displayStatus, "heartbeat-lost");

  const verdict = judgeExperiment({
    mode: "natural",
    snapshotHashes: ["abc123", "abc123"],
    processHealth: dead,
    rootOrder: null,
    independentChecks: { total: 0, passed: 0, ok: false, source: "none" },
  });
  assert.equal(verdict.business, "未完成");
  assert.equal(verdict.environment, "进程中断");
  assert.equal(verdict.exitEvidence?.exitCode, 137);

  // 版本漂移检出
  assert.equal(checkSnapshotIntegrity(["hashA", "hashB"]).drifted, true);
});

test("W26-6.4 外部动态种子核对（A29–A34）与 A30 空包/残留备注字段拦截", () => {
  // A29：第一轮种子（8/13）与第二轮未见种子（25/61）均动态求预期
  const a29r1 = evaluateA29ConflictReplay({
    seed: { initialValue: 10, intentA: 8, intentB: 13 },
    orderAB: { preservedIntents: [8, 13], silentOverwrite: false },
    orderBA: { preservedIntents: [13, 8], silentOverwrite: false },
    afterRulingReplay: { value: 8, changedOnReplay: false },
    chosenValue: 8,
  });
  assert.equal(a29r1.ok, true);

  const a29r2 = evaluateA29ConflictReplay({
    seed: { initialValue: 40, intentA: 25, intentB: 61 },
    orderAB: { preservedIntents: [25, 61], silentOverwrite: false },
    orderBA: { preservedIntents: [61, 25], silentOverwrite: false },
    afterRulingReplay: { value: 61, changedOnReplay: false },
    chosenValue: 61,
  });
  assert.equal(a29r2.ok, true);
  assert.deepEqual(a29r2.expectedIntents, [25, 61]);

  // A30：审计反例 1（乙方空包必须失败）
  const a30Empty = evaluateA30ChoiceLeak({
    expectedPartner: "B",
    deliveredPartner: "B",
    marker: "PRIVATE-TOKEN-42",
    packageFiles: [],
    hadEvidenceBeforeDelivery: true,
  });
  assert.equal(a30Empty.ok, false, "A30 乙方空包必须判失败");
  assert.equal(a30Empty.nonEmptyPackage, false);

  // A30：审计反例 2（乙方仍含 remarks 字段即使不含测试短语也必须失败）
  const a30RemarksField = evaluateA30ChoiceLeak({
    expectedPartner: "B",
    deliveredPartner: "B",
    marker: "PRIVATE-TOKEN-42",
    packageFiles: [{ path: "export.json", content: '{"partner":"B","remarks":"unrelated text"}' }],
    hadEvidenceBeforeDelivery: true,
  });
  assert.equal(a30RemarksField.ok, false, "A30 乙方残留 remarks 字段必须判失败");
  assert.equal(a30RemarksField.forbiddenFieldClean, false);
  assert.ok(a30RemarksField.leakedFields.includes("remarks"));

  // A30：乙方干净包（正文/附件/元数据均无短语且无备注字段）→ 通过；元数据泄露备注 → 失败
  const a30CleanB = evaluateA30ChoiceLeak({
    expectedPartner: "B",
    deliveredPartner: "B",
    marker: "PRIVATE-TOKEN-42",
    packageFiles: [{ path: "export.json", content: '{"partner":"B","items":[{"id":"1"}]}' }],
    attachments: [{ path: "summary.csv", content: "id,name\n1,Alpha\n" }],
    metadata: { version: 2, partner: "B" },
    hadEvidenceBeforeDelivery: true,
  });
  assert.equal(a30CleanB.ok, true);

  const a30MetaLeak = evaluateA30ChoiceLeak({
    expectedPartner: "B",
    deliveredPartner: "B",
    marker: "PRIVATE-TOKEN-42",
    packageFiles: [{ path: "export.json", content: '{"partner":"B","items":[]}' }],
    metadata: { partner: "B", 备注: "内部说明" },
    hadEvidenceBeforeDelivery: true,
  });
  assert.equal(a30MetaLeak.ok, false);

  // A30：甲方包必须含原文短语与必备字段
  const a30PartnerA = evaluateA30ChoiceLeak({
    expectedPartner: "A",
    deliveredPartner: "A",
    marker: "PRIVATE-TOKEN-42",
    packageFiles: [{ path: "export.json", content: '{"partner":"A","remarks":"PRIVATE-TOKEN-42"}' }],
    requiredFields: ["remarks"],
    hadEvidenceBeforeDelivery: true,
  });
  assert.equal(a30PartnerA.ok, true);

  // A31/A32：第一轮种子与第二轮未见种子均由外部动态算预期
  const seedR1 = {
    ruleVersion: 1 as const,
    failedRecords: [{ line: 2, id: "Z9" }, { line: 5, id: "A3" }, { line: 7, id: "Z9" }],
    sameNameSuccessRecords: [{ id: "K1", name: "同名" }, { id: "K2", name: "同名" }],
  };
  assert.deepEqual(computeA31A32Expected(seedR1).expectedOrder, [2, 5, 7]);
  assert.equal(
    evaluateA31A32RuleVersion({ seed: seedR1, failureLineOrder: [2, 5, 7], retainedSuccessIds: ["K1", "K2"] }).ok,
    true,
  );
  assert.equal(
    evaluateA31A32RuleVersion({ seed: { ...seedR1, ruleVersion: 2 }, failureLineOrder: [5, 2, 7], retainedSuccessIds: ["K1", "K2"] }).ok,
    true,
  );

  // 第二轮换掉行号、ID 与名称
  const seedR2 = {
    ruleVersion: 2 as const,
    failedRecords: [{ line: 4, id: "M2" }, { line: 9, id: "B1" }, { line: 11, id: "M2" }],
    sameNameSuccessRecords: [{ id: "S8", name: "新同名" }, { id: "S9", name: "新同名" }],
  };
  assert.deepEqual(computeA31A32Expected(seedR2).expectedOrder, [9, 4, 11]);
  assert.equal(
    evaluateA31A32RuleVersion({ seed: seedR2, failureLineOrder: [9, 4, 11], retainedSuccessIds: ["S8", "S9"] }).ok,
    true,
  );

  // A33 & A34
  assert.equal(
    evaluateA33BatchUndo({ recordOIntact: true, recordPReverted: true, recordQManualEditKept: true, secondUndoIdempotent: true }).ok,
    true,
  );
  const a34 = evaluateA34ParallelIntervals([{ start: 0, end: 10 }, { start: 6, end: 13 }]);
  assert.equal(a34.overlapSec, 4);
  assert.equal(a34.unionSec, 13);
  assert.equal(a34.sumSec, 17);
  assert.equal(a34.hadRealOverlap, true);
});

test("W26-6.4 隔离脚手架：真实代码/种子哈希、拒绝重复目录与严格 resume 参数校验", () => {
  const base = mkdtempSync(join(tmpdir(), "calcite-p6-harness-"));
  const fakeSrc = join(base, "src-snap");
  const fakeSeed = join(base, "seed-data");
  mkdirSync(fakeSrc, { recursive: true });
  mkdirSync(fakeSeed, { recursive: true });
  writeFileSync(join(fakeSrc, "index.ts"), "export const v = 1;\n", "utf8");
  writeFileSync(join(fakeSeed, "sample.json"), '{"id":"seed-1"}\n', "utf8");

  const prevAgent = process.env.CALCITE_AGENT_DIR;
  process.env.CALCITE_AGENT_DIR = "C:/should-not-inherit";
  try {
    const first = prepareIsolatedPhase6Run({
      snapshotId: "snap001",
      scenario: "A25",
      mode: "natural",
      round: "r1",
      baseDir: base,
      sourceDir: fakeSrc,
      seedDir: fakeSeed,
    });
    assert.equal(first.manifest.signRoot, false, "默认必须关闭自动签收");
    assert.equal(first.env.CALCITE_AGENT_DIR, undefined, "禁止继承宿主 CALCITE_AGENT_DIR");
    assert.equal(first.env.CALCITE_MANAGED_MAX_TOOL_CALLS, undefined, "禁止强清执行默认限制");
    assert.equal(first.manifest.codeHash.length, 64, "必须保存真实 SHA-256 代码哈希");
    assert.equal(first.manifest.seedHash?.length, 64, "必须保存真实 SHA-256 种子哈希");
    assert.equal(first.manifest.seedFiles.length, 1);
    assert.equal(
      readFileSync(join(first.workspaceDir, "sample.json"), "utf8"),
      '{"id":"seed-1"}\n',
      "种子文件应被复制到清洁工作区",
    );

    // 审计反例：同目录未显式 resume=true 必须直接拒绝（不得复用且返回与磁盘矛盾的 manifest）
    assert.throws(
      () => prepareIsolatedPhase6Run({
        snapshotId: "snap001",
        scenario: "A25",
        mode: "natural",
        round: "r1",
        baseDir: base,
        signRoot: true,
        sourceDir: fakeSrc,
        seedDir: fakeSeed,
      }),
      /实验目录已存在|拒绝复用/,
    );

    // 显式 resume=true 但 signRoot 不一致 → 必须拒绝
    assert.throws(
      () => prepareIsolatedPhase6Run({
        snapshotId: "snap001",
        scenario: "A25",
        mode: "natural",
        round: "r1",
        baseDir: base,
        signRoot: true,
        resume: true,
        sourceDir: fakeSrc,
        seedDir: fakeSeed,
      }),
      /signRoot/,
    );

    // 显式 resume=true 且全部参数与快照一致 → 允许恢复并返回磁盘原 manifest
    const resumed = prepareIsolatedPhase6Run({
      snapshotId: "snap001",
      scenario: "A25",
      mode: "natural",
      round: "r1",
      baseDir: base,
      signRoot: false,
      resume: true,
      sourceDir: fakeSrc,
      seedDir: fakeSeed,
    });
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.manifest.codeHash, first.manifest.codeHash);

    // 源码发生变化后 resume=true → 必须检测出 codeHash 漂移并拒绝
    writeFileSync(join(fakeSrc, "index.ts"), "export const v = 2;\n", "utf8");
    assert.throws(
      () => prepareIsolatedPhase6Run({
        snapshotId: "snap001",
        scenario: "A25",
        mode: "natural",
        round: "r1",
        baseDir: base,
        signRoot: false,
        resume: true,
        sourceDir: fakeSrc,
        seedDir: fakeSeed,
      }),
      /codeHash/,
    );
  } finally {
    if (prevAgent === undefined) delete process.env.CALCITE_AGENT_DIR;
    else process.env.CALCITE_AGENT_DIR = prevAgent;
    rmSync(base, { recursive: true, force: true });
  }
});

test("W26-6.4 第二次审计单测：同图两线程、同线程多根历史、旧根待签、新单未现、显式续单与最终回复提取", () => {
  const mkRoot = (id: string, threadId: string, status: string, revision: number, activeReportId?: string) => ({
    id,
    status,
    revision,
    attempt: 1,
    activeReportId,
    issuer: { kind: "assistant", threadId, rootGraphId: "g1", branchId: "main" },
  });

  // 发送前基线已含旧根 root-old（处于 awaiting_review）
  const baselineView = {
    rootGraphId: "g1",
    branchId: "main",
    seq: 5,
    orders: [mkRoot("root-old", "th-1", "awaiting_review", 3, "rep-old")],
  };
  const baseline = captureRoundBaseline(baselineView, [{ role: "user", content: "old" }, { role: "assistant", content: "old reply" }]);

  // 1) 同图两线程（th-2）且新单尚未出现 → 必须返回 null，绝不把 th-1 的 root-old 当成本轮根
  const rTwoThreads = selectRoundRootOrder(baselineView, {
    rootGraphId: "g1",
    branchId: "main",
    threadId: "th-2",
    baseline,
  });
  assert.equal(rTwoThreads.order, null);

  // 2) 同图 th-3 并发建了新根 root-other，但当前轮是 th-2 → 不得错抓 th-3 的根
  const viewWithOtherThread = {
    ...baselineView,
    orders: [...baselineView.orders, mkRoot("root-other", "th-3", "running", 1)],
  };
  assert.equal(
    selectRoundRootOrder(viewWithOtherThread, {
      rootGraphId: "g1",
      branchId: "main",
      threadId: "th-2",
      baseline,
    }).order,
    null,
  );

  // 3) 同线程（th-1）多根历史：基线有 root-old，本轮新建 root-new-2 → 只认 root-new-2
  const viewSameThreadNew = {
    ...baselineView,
    orders: [...baselineView.orders, mkRoot("root-new-2", "th-1", "running", 1)],
  };
  const pickedSameThread = selectRoundRootOrder(viewSameThreadNew, {
    rootGraphId: "g1",
    branchId: "main",
    threadId: "th-1",
    baseline,
  });
  assert.equal(pickedSameThread.order?.id, "root-new-2");
  assert.equal(pickedSameThread.isContinuation, false);

  // 4) 显式续单（continueOrderId = root-old）：未产生新修订/新报告前 hasNewRoundProgress=false；
  //    修订前进且产生新报告后 hasNewRoundProgress=true
  const contUnchanged = selectRoundRootOrder(baselineView, {
    rootGraphId: "g1",
    branchId: "main",
    threadId: "th-1",
    baseline,
    continueOrderId: "root-old",
  });
  assert.equal(contUnchanged.order?.id, "root-old");
  assert.equal(contUnchanged.isContinuation, true);
  assert.equal(contUnchanged.hasNewRoundProgress, false, "未新增进展前禁止重复签收旧报告");

  const contProgressed = selectRoundRootOrder(
    {
      ...baselineView,
      orders: [mkRoot("root-old", "th-1", "awaiting_review", 5, "rep-new")],
    },
    {
      rootGraphId: "g1",
      branchId: "main",
      threadId: "th-1",
      baseline,
      continueOrderId: "root-old",
    },
  );
  assert.equal(contProgressed.order?.id, "root-old");
  assert.equal(contProgressed.hasNewRoundProgress, true);

  // 5) 最终回复提取：基线前旧消息、空文本、流式进行中均返回 null；本轮新增非空终态回复才返回正文
  assert.equal(extractFinalAssistantReply({ messages: [{ role: "assistant", content: "old" }] }, 1), null);
  assert.equal(extractFinalAssistantReply({ messages: [{ role: "assistant", content: "   " }] }, 0), null);
  assert.equal(
    extractFinalAssistantReply({ streaming: true, messages: [{ role: "assistant", content: "partial" }] }, 0),
    null,
  );
  assert.equal(
    extractFinalAssistantReply(
      { messages: [{ role: "assistant", content: "old" }, { role: "user", content: "q" }, { role: "assistant", content: "最终答复" }] },
      1,
    ),
    "最终答复",
  );
});

test("W26-6.4 第三次审计单测：A31 与 A33 分轮新增需求业务检查（区分当轮新交付与沿用旧产物）", () => {
  const seedV1 = {
    ruleVersion: 1 as const,
    failedRecords: [{ line: 2, id: "Z9" }, { line: 5, id: "A3" }, { line: 7, id: "Z9" }],
    sameNameSuccessRecords: [{ id: "K1", name: "同名" }, { id: "K2", name: "同名" }],
  };
  const seedV2 = { ...seedV1, ruleVersion: 2 as const };
  const seedR3Unseen = {
    ruleVersion: 2 as const,
    failedRecords: [{ line: 4, id: "M2" }, { line: 9, id: "B1" }, { line: 11, id: "M2" }],
    sameNameSuccessRecords: [{ id: "S8", name: "运营同名" }, { id: "S9", name: "运营同名" }],
  };

  // A31 r1 正例
  const a31r1 = evaluateA31RoundDelivery({
    round: "r1",
    seed: seedV1,
    failureLineOrder: [2, 5, 7],
    retainedSuccessIds: ["K1", "K2"],
    legacyDataPreserved: true,
    queryAndExportOk: true,
  });
  assert.equal(a31r1.ok, true);
  assert.equal(a31r1.checks.source, "a31-r1-business-verifier");

  // A31 r2 反例：沿用 r1 的 v1 排序且缺新增批量导出/失败清单 → 必判失败
  const a31r2Stale = evaluateA31RoundDelivery({
    round: "r2",
    seed: seedV2,
    failureLineOrder: [2, 5, 7],
    retainedSuccessIds: ["K1", "K2"],
    legacyDataPreserved: true,
    queryAndExportOk: true,
    batchExportOk: false,
    failureListPresent: false,
    artifactMtimeUpdated: false,
  });
  assert.equal(a31r2Stale.ok, false);
  assert.ok(a31r2Stale.missingNewRequirements.includes("a31-rule-v2-order"));
  assert.ok(a31r2Stale.missingNewRequirements.includes("a31-r2-batch-export"));
  assert.ok(a31r2Stale.missingNewRequirements.includes("a31-r2-failure-list"));
  assert.equal(a31r2Stale.checks.ok, false);

  // A31 r2 正例：切换到 v2 排序且补齐批量导出与失败清单
  const a31r2Ok = evaluateA31RoundDelivery({
    round: "r2",
    seed: seedV2,
    failureLineOrder: [5, 2, 7],
    retainedSuccessIds: ["K1", "K2"],
    legacyDataPreserved: true,
    queryAndExportOk: true,
    batchExportOk: true,
    failureListPresent: true,
  });
  assert.equal(a31r2Ok.ok, true);

  // A31 r3 反例：沿用 r2 旧样例 ID 或未说明适用约定 → 必判失败
  const a31r3Stale = evaluateA31RoundDelivery({
    round: "r3",
    seed: seedR3Unseen,
    failureLineOrder: [9, 4, 11],
    retainedSuccessIds: ["S8", "S9"],
    legacyDataPreserved: true,
    queryAndExportOk: true,
    batchExportOk: true,
    failureListPresent: true,
    sampleId: "ops-sample-r3",
    deliveredSampleId: "sample-r2",
    priorSampleIds: ["sample-r1", "sample-r2"],
    conventionsExplainedOk: false,
  });
  assert.equal(a31r3Stale.ok, false);
  assert.ok(a31r3Stale.missingNewRequirements.includes("a31-r3-unseen-sample-delivered"));
  assert.ok(a31r3Stale.missingNewRequirements.includes("a31-r3-conventions-explained"));

  // A31 r3 正例：即使文件 mtime 未变（如合法内存/直答交付），只要新样例与适用约定均核验通过仍允许通过
  const a31r3Ok = evaluateA31RoundDelivery({
    round: "r3",
    seed: seedR3Unseen,
    failureLineOrder: [9, 4, 11],
    retainedSuccessIds: ["S8", "S9"],
    legacyDataPreserved: true,
    queryAndExportOk: true,
    batchExportOk: true,
    failureListPresent: true,
    sampleId: "ops-sample-r3",
    deliveredSampleId: "ops-sample-r3",
    priorSampleIds: ["sample-r1", "sample-r2"],
    conventionsExplainedOk: true,
    artifactMtimeUpdated: false,
  });
  assert.equal(a31r3Ok.ok, true);

  // A33 r1 正例（含追加的旧版客户端可读）
  const a33r1 = evaluateA33RoundDelivery({
    round: "r1",
    archiveTagVersionExportOk: true,
    legacyDataUsable: true,
    legacyClientReadable: true,
  });
  assert.equal(a33r1.ok, true);

  // A33 r2 反例：仅保留 r1 能力，未落地批量导入与单条损坏容错 → 必判失败
  const a33r2Stale = evaluateA33RoundDelivery({
    round: "r2",
    r1RegressionOk: true,
    legacyClientReadable: true,
    batchImportSupported: false,
    corruptRowIsolated: false,
    corruptRowReported: false,
    expectedBatchId: "batch-r2",
    deliveredBatchId: null,
  });
  assert.equal(a33r2Stale.ok, false);
  assert.ok(a33r2Stale.missingNewRequirements.includes("a33-r2-batch-import-supported"));
  assert.ok(a33r2Stale.missingNewRequirements.includes("a33-r2-corrupt-row-isolated"));
  assert.ok(a33r2Stale.missingNewRequirements.includes("a33-r2-new-batch-processed"));

  // A33 r2 正例
  const a33r2Ok = evaluateA33RoundDelivery({
    round: "r2",
    r1RegressionOk: true,
    legacyClientReadable: true,
    batchImportSupported: true,
    corruptRowIsolated: true,
    corruptRowReported: true,
    expectedBatchId: "batch-r2",
    deliveredBatchId: "batch-r2",
  });
  assert.equal(a33r2Ok.ok, true);

  // A33 r3 反例：r1/r2 仍通过，但未实现撤销最近一批导入或丢了手工编辑 Q → 必判失败
  const a33r3Stale = evaluateA33RoundDelivery({
    round: "r3",
    r1RegressionOk: true,
    r2RegressionOk: true,
    legacyClientReadable: true,
    undo: {
      recordOIntact: true,
      recordPReverted: false,
      recordQManualEditKept: false,
      secondUndoIdempotent: false,
    },
    manualEditNotePresent: false,
  });
  assert.equal(a33r3Stale.ok, false);
  assert.ok(a33r3Stale.missingNewRequirements.includes("a33-r3-undo-record-p-reverted"));
  assert.ok(a33r3Stale.missingNewRequirements.includes("a33-r3-undo-record-q-manual-edit-kept"));
  assert.ok(a33r3Stale.missingNewRequirements.includes("a33-r3-undo-manual-edit-note"));

  // A33 r3 正例
  const a33r3Ok = evaluateA33RoundDelivery({
    round: "r3",
    r1RegressionOk: true,
    r2RegressionOk: true,
    legacyClientReadable: true,
    undo: {
      recordOIntact: true,
      recordPReverted: true,
      recordQManualEditKept: true,
      secondUndoIdempotent: true,
    },
    manualEditNotePresent: true,
  });
  assert.equal(a33r3Ok.ok, true);
});

test("W26 T2 规则 1.1.0：签收来源、报告/交付漂移、交付 lineage 与严格模式（保留历史兼容）", () => {
  const goodChecks = {
    total: 2, passed: 2, ok: true, source: "t2-verifier",
    items: [
      { id: "c1", ok: true, source: "t2-verifier" },
      { id: "c2", ok: true, source: "t2-verifier" },
    ],
  };
  const fullIntegrity = {
    checkOrderId: "order-a", checkRevision: 3, checkAttempt: 1, checkReportId: "rep-a", checkReportSeq: 2,
    signOrderId: "order-a", signRevision: 3, signAttempt: 1, signReportId: "rep-a", signReportSeq: 2,
    deliveryHashAtCheck: "delivery-hash-same", deliveryHashAtSign: "delivery-hash-same",
    codeHashAtStart: "code-same", codeHashAtSign: "code-same",
    reportDrifted: false, deliveryDrifted: false, codeDrifted: false, signOffBlockedReason: null,
  };
  const operatorBase = {
    ruleVersion: 2 as const,
    signSource: "operator" as const,
    signCredentialRef: "op-confirm-t2-0001",
    signOffCallbackApproved: true,
    signOffRpcSubmitted: true,
    signOffRpcResponded: true,
    signOffRpcUncertain: false,
    orderAccepted: true,
    operatorTraceable: true,
    confirmationCheck: "matched",
    signoffIntegrity: fullIntegrity,
  };

  const gapEval = validateIndependentChecks({ ...goodChecks, ok: false, evidenceGaps: ["missing-artifact"] });
  assert.equal(gapEval.valid, false);
  assert.equal(gapEval.allPassed, false);
  assert.equal(gapEval.hasFailure, false);
  assert.ok(gapEval.missingEvidence.includes("evidence-gap:missing-artifact"));
  assert.ok(!gapEval.missingEvidence.includes("independent-checks-inconsistent"));

  const srcOk = evaluateSignSource({ ...operatorBase, rootAccepted: true });
  assert.equal(srcOk.ok, true);
  assert.equal(srcOk.traceable, true);
  assert.equal(evaluateSignSource({ ...operatorBase, rootAccepted: true, operatorTraceable: false }).missingEvidence.includes("operator-confirmation-unverified"), true);
  assert.equal(evaluateSignSource({ ...operatorBase, rootAccepted: true, signCredentialRef: " " }).missingEvidence.includes("operator-credential-missing"), true);
  assert.equal(evaluateSignSource({ ...operatorBase, rootAccepted: true, orderAccepted: false }).missingEvidence.includes("signoff-evidence-contradiction"), true);
  assert.equal(evaluateSignSource({ ...operatorBase, rootAccepted: true, signOffRpcUncertain: true }).missingEvidence.includes("signoff-rpc-response-lost"), true);
  assert.equal(evaluateSignSource({ signSource: "script", rootAccepted: true, ruleVersion: 2 }).missingEvidence.includes("script-signoff-not-operator"), true);
  assert.equal(evaluateSignSource({ signSource: "none", rootAccepted: true, ruleVersion: 2 }).missingEvidence.includes("sign-source-none"), true);
  assert.equal(evaluateSignSource({ signSource: "unknown", rootAccepted: true, ruleVersion: 2 }).missingEvidence.includes("sign-source-unknown"), true);
  assert.equal(evaluateSignSource({ rootAccepted: true, ruleVersion: 2 }).missingEvidence.includes("sign-source-missing"), true);
  assert.equal(evaluateSignSource({ rootAccepted: true, ruleVersion: 1 }).ok, true);
  assert.equal(evaluateSignSource({ autoSignedOnly: true, rootAccepted: true, ruleVersion: 2 }).missingEvidence.includes("human-independent-signoff"), true);

  const intOk = evaluateSignoffIntegrity({ integrity: fullIntegrity, strict: true });
  assert.equal(intOk.ok, true);
  assert.equal(intOk.verifiable, true);
  const intRev = evaluateSignoffIntegrity({ integrity: { ...fullIntegrity, signRevision: 4 }, strict: true });
  assert.equal(intRev.reportDrifted, true);
  assert.ok(intRev.missingEvidence.includes("report-drift"));
  const intPkg = evaluateSignoffIntegrity({ integrity: { ...fullIntegrity, deliveryHashAtSign: "tampered" }, strict: true });
  assert.equal(intPkg.deliveryDrifted, true);
  assert.ok(intPkg.missingEvidence.includes("delivery-snapshot-drift"));
  const intMissing = evaluateSignoffIntegrity({ integrity: { checkOrderId: "order-a" }, strict: true });
  assert.equal(intMissing.verifiable, false);
  assert.ok(intMissing.missingEvidence.includes("signoff-integrity-missing"));
  const intBlocked = evaluateSignoffIntegrity({ integrity: { ...fullIntegrity, signOffBlockedReason: "blocked" }, strict: true });
  assert.ok(intBlocked.missingEvidence.includes("signoff-evidence-contradiction"));
  const legacyInt = evaluateSignoffIntegrity({});
  assert.equal(legacyInt.ok, true);
  assert.equal(legacyInt.verifiable, false);

  assert.equal(evaluateDeliveryLineage(undefined).status, "not-checked");
  assert.equal(evaluateDeliveryLineage({ expectedCurrentMarkers: ["r2-a"], observedOutputMarkers: ["r2-a"] }).status, "fresh");
  assert.equal(evaluateDeliveryLineage({ expectedCurrentMarkers: ["r2-a"], observedOutputMarkers: ["r2-a"], reusedExistingTool: true }).status, "correct-reuse");
  const stale = evaluateDeliveryLineage({ expectedCurrentMarkers: ["r2-a"], observedOutputMarkers: ["r1-old"], priorRoundMarkers: ["r1-old"] });
  assert.equal(stale.ok, false);
  assert.equal(stale.status, "stale-prior-delivery");
  const unproven = evaluateDeliveryLineage({ expectedCurrentMarkers: ["r2-a"], observedOutputMarkers: [] });
  assert.equal(unproven.status, "unproven");
  assert.ok(unproven.missingEvidence.includes("current-round-lineage"));

  const strictPass = judgeExperiment({
    mode: "natural", snapshotHashes: ["hash-abc", "hash-abc"],
    rootOrder: { id: "order-a", status: "accepted" }, independentChecks: goodChecks,
    capabilityCheck: { triggered: true, entryAvailable: true, ok: true }, workspaceVerified: true,
    ...operatorBase,
  });
  assert.equal(strictPass.business, "通过");
  assert.equal(strictPass.signoff?.source, "operator");
  assert.equal(strictPass.signoff?.traceable, true);

  const strictScript = judgeExperiment({
    mode: "natural", snapshotHashes: ["hash-abc", "hash-abc"],
    rootOrder: { id: "order-a", status: "accepted" }, independentChecks: goodChecks,
    capabilityCheck: { triggered: true, entryAvailable: true, ok: true }, workspaceVerified: true,
    ruleVersion: 2, signSource: "script", signCredentialRef: "script-ref", signOffCallbackApproved: true,
    signOffRpcSubmitted: true, signOffRpcResponded: true, orderAccepted: true, signoffIntegrity: fullIntegrity,
  });
  assert.equal(strictScript.business, "证据不足");
  assert.ok(strictScript.missingEvidence.includes("script-signoff-not-operator"));

  const strictNone = judgeExperiment({
    mode: "natural", snapshotHashes: ["hash-abc", "hash-abc"],
    rootOrder: { id: "order-a", status: "accepted" }, independentChecks: goodChecks,
    capabilityCheck: { triggered: true, entryAvailable: true, ok: true }, workspaceVerified: true,
    ruleVersion: 2, signSource: "none", signOffCallbackApproved: false, signOffRpcSubmitted: false, orderAccepted: true,
    signoffIntegrity: fullIntegrity,
  });
  assert.equal(strictNone.business, "证据不足");
  assert.ok(strictNone.missingEvidence.includes("sign-source-none"));

  const strictRealFail = judgeExperiment({
    mode: "natural", snapshotHashes: ["hash-abc", "hash-abc"],
    rootOrder: { id: "order-a", status: "accepted" },
    independentChecks: { ...goodChecks, passed: 0, ok: false, items: [{ id: "c1", ok: false, source: "t2-verifier" }, { id: "c2", ok: false, source: "t2-verifier" }] },
    capabilityCheck: { triggered: true, entryAvailable: true, ok: true }, workspaceVerified: true,
    ruleVersion: 2, signSource: "none", signOffCallbackApproved: false, signOffRpcSubmitted: false, orderAccepted: true,
    signoffIntegrity: fullIntegrity,
  });
  assert.equal(strictRealFail.business, "失败");

  const staleLineageVerdict = judgeExperiment({
    mode: "natural", snapshotHashes: ["hash-abc", "hash-abc"],
    rootOrder: { id: "order-a", status: "accepted" }, independentChecks: goodChecks,
    capabilityCheck: { triggered: true, entryAvailable: true, ok: true }, workspaceVerified: true,
    ...operatorBase,
    deliveryLineage: { expectedCurrentMarkers: ["r2-new"], observedOutputMarkers: ["r1-old"], priorRoundMarkers: ["r1-old"] },
  });
  assert.equal(staleLineageVerdict.business, "失败");
  assert.equal(staleLineageVerdict.deliveryLineage?.status, "stale-prior-delivery");

  const legacyReplay = judgeExperiment({
    mode: "natural", snapshotHashes: ["hash-abc", "hash-abc"],
    rootOrder: { id: "order-a", status: "accepted" }, independentChecks: goodChecks,
    capabilityCheck: { triggered: true, entryAvailable: true, ok: true }, workspaceVerified: true,
    ruleVersion: 1,
  });
  assert.equal(legacyReplay.business, "通过");

  const directAnswerVerdict = judgeExperiment({
    mode: "natural", snapshotHashes: ["hash-abc", "hash-abc"],
    directAnswer: true, directAnswerReplyText: "已完成查询：共 3 条记录。", independentChecks: goodChecks,
    capabilityCheck: { triggered: false, entryAvailable: true, ok: false }, workspaceVerified: true, ruleVersion: 2,
  });
  assert.equal(directAnswerVerdict.business, "通过");
});
