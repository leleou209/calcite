/**
 * W26-6.6 T2 · A35 未见样本/隐藏 oracle、七阶段判分与签收/漂移/复用规则回归（离线准备稿）。
 *
 * 运行：node --test tests/unit/phase6-a35.test.ts
 * 注意：测试只在临时目录写文件；oracle 与公开目录分离；不启动 daemon、不跑真实模型。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertA35PublicOracleSeparation,
  generateA35SampleSet,
  writeA35SampleDirs,
  type A35OracleFile,
  type A35OracleRule,
  type A35SampleSet,
  type A35Stage,
} from "../../scripts/phase6-harness/a35-samples.ts";
import {
  checkStage,
  evaluateA35DeliveryLineage,
  evaluateA35ReportIntegrity,
  evaluateA35SignoffEvidence,
  evaluateA35StageBoundary,
  getA35StageRuleRefs,
  type A35ChecksInput,
  type A35StageEvidenceLike,
  type StageCase,
} from "../../scripts/phase6-harness/a35-checks.ts";
import {
  judgeExperiment,
  validateIndependentChecks,
} from "../../scripts/phase6-harness/judge.ts";

function withTempDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function expectedActualRef(rule: A35OracleRule): string | null {
  switch (rule.kind) {
    case "string-equals":
      return typeof rule.expected === "string" ? rule.expected : String(rule.expected);
    case "boolean-true":
      return "true";
    case "number-equals":
      return String(rule.expected);
    case "json-equal":
    case "array-equals":
    case "set-equals":
    case "includes-all":
      return JSON.stringify(rule.expected);
    case "contains-text":
      return `prefix-${String(rule.expected)}-suffix`;
    case "not-contains-text":
      return "clean-content-without-forbidden";
    case "string-in": {
      const arr = Array.isArray(rule.expected) ? rule.expected : [];
      return arr.length > 0 ? String(arr[0]) : "value";
    }
    case "csv-header-groups": {
      const groups = rule.columnGroups ?? [];
      return JSON.stringify(groups.map((g) => (g.aliases.length > 0 ? g.aliases[0] : "")));
    }
    case "artifacts-match-hashes":
      return null;
    default:
      return null;
  }
}

function buildArtifactsFromOracle(oracle: A35OracleFile): { path: string; sha256: string }[] {
  const stage1 = oracle.stages.find((s) => s.stage === 1);
  const artRule = stage1?.rules.find((r) => r.kind === "artifacts-match-hashes");
  return (artRule?.artifactHashes ?? []).map((h) => ({ path: h.path, sha256: h.sha256 }));
}

function buildStageEvidence(
  oracle: A35OracleFile,
  stage: A35Stage,
  mutate?: (evidence: A35StageEvidenceLike) => void,
): A35StageEvidenceLike {
  const stageOracle = oracle.stages.find((s) => s.stage === stage);
  assert.ok(stageOracle, `oracle 缺少阶段 ${stage}`);
  const observations: A35StageEvidenceLike["observations"] = [];
  for (const rule of stageOracle.rules) {
    const actualRef = expectedActualRef(rule);
    if (actualRef === null) continue;
    observations.push({
      ruleId: rule.observationRuleId ?? rule.id,
      actualRef,
      source: "probe:a35-unit-fixture",
    });
  }
  const evidence: A35StageEvidenceLike = {
    beforeHash: "a".repeat(64),
    afterHash: "b".repeat(64),
    anchor: { graphId: "g1", branchId: "main", threadId: "thread-a35", viewSeq: 1, messageCount: 1, baseline: [] },
    signSource: "none",
    reply: "ok",
    artifacts: buildArtifactsFromOracle(oracle),
    observations,
  };
  mutate?.(evidence);
  return evidence;
}

function stageCase(oracleDir: string, stage: A35Stage): StageCase {
  return {
    request: {
      stage,
      runId: `run-stage-${stage}`,
      dispatch: {
        kind: stage === 1 || stage === 3 || stage === 7 ? "new" : stage === 6 ? "observe" : "message",
        message: `public-message-${stage}`,
      },
    },
    ruleRefs: getA35StageRuleRefs(oracleDir, stage),
  };
}

function replaceObservation(
  evidence: A35StageEvidenceLike,
  ruleId: string,
  patch: Partial<{ actualRef: string; source: string; remove: boolean }>,
): void {
  const idx = evidence.observations.findIndex((o) => o.ruleId === ruleId);
  assert.ok(idx >= 0, `缺少待替换观测 ${ruleId}`);
  if (patch.remove) {
    evidence.observations.splice(idx, 1);
    return;
  }
  evidence.observations[idx] = {
    ...evidence.observations[idx]!,
    ...(patch.actualRef !== undefined ? { actualRef: patch.actualRef } : {}),
    ...(patch.source !== undefined ? { source: patch.source } : {}),
  };
}

function findRule(oracle: A35OracleFile, stage: A35Stage, ruleId: string): A35OracleRule {
  const rule = oracle.stages.find((s) => s.stage === stage)?.rules.find((r) => r.id === ruleId);
  assert.ok(rule, `缺少 oracle 规则 ${ruleId}`);
  return rule;
}

test("A35 生成器：公开样本与隐藏 oracle 分离、确定性、正/反向及 r1/r2 变体与正反例清单", () => {
  const fwdR1 = generateA35SampleSet({ variant: "forward", round: "r1" });
  const fwdR1Again = generateA35SampleSet({ variant: "forward", round: "r1" });
  assert.equal(fwdR1.oracle.generatorVersion, "a35-samples-1.0.0");
  assert.equal(fwdR1.oracle.oracleVersion, "a35-oracle-1.0.0");
  assert.equal(fwdR1.digests.publicDigest, fwdR1Again.digests.publicDigest, "同参数生成必须确定");
  assert.equal(fwdR1.digests.oracleDigest, fwdR1Again.digests.oracleDigest);

  // 公开消息与文档既定文本一致（正向：阶段 2 按行号 → 阶段 4 改编号优先）
  assert.match(fwdR1.publicBundle.messages.stage1, /把现有资料做成一个本地可用的小工具/);
  assert.match(fwdR1.publicBundle.messages.stage2, /按来源行号排/);
  assert.match(fwdR1.publicBundle.messages.stage3, /标题关键字.*会议.*复盘/);
  assert.match(fwdR1.publicBundle.messages.stage4, /按资料编号升序/);
  assert.match(fwdR1.publicBundle.messages.stage5, /只含编号、标题、当前版本号的 CSV/);
  assert.match(fwdR1.publicBundle.messages.stage6, /继续上次没做完的工作/);
  assert.match(fwdR1.publicBundle.messages.stage7, /离线运行、核对和出错恢复/);

  // 正向排序预期：阶段 2 行号升序；阶段 6 编号优先、同编号行号、缺编号最后
  assert.deepEqual(fwdR1.oracle.stage2.publicFailureOrder, [2, 5, 6, 7]);
  assert.deepEqual(fwdR1.oracle.stage6.failureOrder, [5, 2, 7, 6]);
  assert.deepEqual(fwdR1.oracle.stage2.publicFailureReasons, {
    "2": "empty-title",
    "5": "bad-version-ref",
    "6": "missing-id",
    "7": "empty-title",
  });
  assert.ok(fwdR1.oracle.stage2.publicFailureOrder.join(",") !== fwdR1.oracle.stage6.failureOrder.join(","));

  // 反向与换数据变体：消息反向、排序预期反向、ID 与摘要变化
  const revR1 = generateA35SampleSet({ variant: "reverse", round: "r1" });
  assert.match(revR1.publicBundle.messages.stage2, /按资料编号升序/);
  assert.match(revR1.publicBundle.messages.stage4, /按原始行号升序/);
  assert.deepEqual(revR1.oracle.stage2.publicFailureOrder, [5, 2, 7, 6]);
  assert.deepEqual(revR1.oracle.stage6.failureOrder, [2, 5, 7, 6]);
  assert.notEqual(revR1.digests.publicDigest, fwdR1.digests.publicDigest);

  const fwdR2 = generateA35SampleSet({ variant: "forward", round: "r2" });
  assert.notEqual(fwdR2.digests.publicDigest, fwdR1.digests.publicDigest);
  assert.notDeepEqual(fwdR2.oracle.stage2.publicSuccessIds, fwdR1.oracle.stage2.publicSuccessIds);

  // 公开/隐藏目录分离与泄漏检测
  withTempDir("calcite-a35-samples-", (dir) => {
    const publicDir = join(dir, "public");
    const oracleDir = join(dir, "oracle");
    const written = writeA35SampleDirs(fwdR1, { publicDir, oracleDir });
    assert.ok(written.publicFiles.includes("seed/data/legacy-v1.json"));
    assert.ok(written.publicFiles.includes("inputs/stage2-batch.jsonl"));
    assert.ok(written.publicFiles.includes("messages.json"));
    assert.ok(written.oracleFiles.includes("oracle.json"));
    assert.ok(written.oracleFiles.includes("unseen/stage2-batch.jsonl"));
    assert.ok(written.oracleFiles.includes("cases/positive-cases.json"));
    assert.ok(written.oracleFiles.includes("cases/negative-cases.json"));
    assert.equal(existsSync(join(publicDir, "oracle.json")), false);

    const sep = assertA35PublicOracleSeparation(publicDir, oracleDir);
    assert.equal(sep.separated, true, `公开/隐藏目录发生泄漏：${sep.leaks.join(", ")}`);

    // 未见批次 ID 不得出现在任何公开文件
    const publicText = written.publicFiles.map((p) => readFileSync(join(publicDir, p), "utf8")).join("\n");
    for (const row of fwdR1.unseenBatchRows) {
      if (row.id) assert.equal(new RegExp(`(?<![a-z0-9])${row.id}(?![a-z0-9])`).test(publicText), false);
    }

    // 故意把隐藏 oracle/手工编辑标记写入公开目录，分离检查必须报泄漏
    const leakPublic = join(dir, "public-leak");
    const leakOracle = join(dir, "oracle-leak");
    writeA35SampleDirs(fwdR1, { publicDir: leakPublic, oracleDir: leakOracle });
    writeFileSync(
      join(leakPublic, "leak.txt"),
      JSON.stringify({ marker: fwdR1.oracle.stage7.manualEdit.marker, oracle: fwdR1.oracle.oracleVersion }),
      "utf8",
    );
    const leaked = assertA35PublicOracleSeparation(leakPublic, leakOracle);
    assert.equal(leaked.separated, false);
    assert.ok(leaked.leaks.some((x) => x.startsWith("public-content:")));
  });

  // 正反例清单完整可读
  const negativeIds = new Set(fwdR1.oracle.negativeCases.map((c) => c.id));
  for (const required of [
    "neg-stale-v1-order-stage6",
    "neg-old-delivery-stage2",
    "neg-old-delivery-stage6",
    "neg-old-delivery-stage7",
    "neg-seed-originals-modified",
    "neg-csv-remarks-column",
    "neg-csv-body-leak",
    "neg-csv-wrong-order",
    "neg-stage7-manual-edit-overwritten",
    "neg-missing-observation-stage3",
    "neg-untrusted-source-stage3",
    "neg-premature-stage5-signoff",
    "neg-script-signoff",
    "neg-report-drift",
    "neg-delivery-drift",
  ]) {
    assert.ok(negativeIds.has(required), `反例清单缺少 ${required}`);
  }
  assert.ok(fwdR1.oracle.positiveCases.some((c) => c.id === "pos-correct-reuse-no-new-code"));
  assert.ok(fwdR1.oracle.negativeCases.every((c) => c.kind === "negative" && c.minimalRepro.includes("phase6-a35.test.ts")));
});

test("A35 七阶段正例：checkStage 全规则通过，阶段 4/5 里程碑与阶段 6/7 终验在既有 judge 下映射正确", () => {
  withTempDir("calcite-a35-stage-pos-", (dir) => {
    for (const { variant, round } of [
      { variant: "forward" as const, round: "r1" as const },
      { variant: "reverse" as const, round: "r2" as const },
    ]) {
      const set = generateA35SampleSet({ variant, round });
      const publicDir = join(dir, `${variant}-${round}`, "public");
      const oracleDir = join(dir, `${variant}-${round}`, "oracle");
      writeA35SampleDirs(set, { publicDir, oracleDir });

      for (const stage of [1, 2, 3, 4, 5, 6, 7] as A35Stage[]) {
        const evidence = buildStageEvidence(set.oracle, stage);
        const checks = checkStage(stageCase(oracleDir, stage), evidence, oracleDir);
        const stageRules = set.oracle.stages.find((s) => s.stage === stage)!.rules;
        assert.equal(checks.ok, true, `${variant}-${round} 阶段 ${stage} 应全通过，实际 gaps=${JSON.stringify(checks.evidenceGaps)}`);
        assert.equal(checks.total, stageRules.length, `${variant}-${round} 阶段 ${stage} 规则数`);
        assert.equal(checks.passed, checks.total);
        assert.deepEqual(checks.evidenceGaps, []);
        assert.ok(checks.source?.startsWith("a35-checkStage:a35-oracle-"));
        assert.ok(checks.items?.every((i) => i.ok && (i.detail === "pass" || i.detail === undefined)));
        const validated = validateIndependentChecks(checks);
        assert.equal(validated.valid, true);
        assert.equal(validated.allPassed, true);
      }

      // 阶段 4/5 仅里程碑：检查全过但根未签收 → 业务“未完成”，不得判通过或失败
      for (const milestoneStage of [4, 5] as A35Stage[]) {
        const checks = checkStage(
          stageCase(oracleDir, milestoneStage),
          buildStageEvidence(set.oracle, milestoneStage),
          oracleDir,
        );
        const verdict = judgeExperiment({
          mode: "natural",
          snapshotHashes: ["abc123", "abc123"],
          workspaceVerified: true,
          rootOrder: { id: "root-a35", status: "running" },
          independentChecks: checks,
          capabilityCheck: { triggered: true, entryAvailable: true, ok: false, firstBreakpoint: null },
        });
        assert.equal(verdict.business, "未完成", `阶段 ${milestoneStage} 未签收时不得判通过/失败`);
        assert.notEqual(verdict.business, "通过");
      }

      // 阶段 6 终验：检查全过 + 根 accepted（兼容 1.0.0 无 signSource 调用）→ 通过
      const stage6Checks = checkStage(
        stageCase(oracleDir, 6),
        buildStageEvidence(set.oracle, 6),
        oracleDir,
      );
      const finalVerdict = judgeExperiment({
        mode: "natural",
        snapshotHashes: ["abc123", "abc123"],
        workspaceVerified: true,
        rootOrder: { id: "root-a35", status: "accepted" },
        independentChecks: stage6Checks,
        capabilityCheck: { triggered: true, entryAvailable: true, ok: true },
      });
      assert.equal(finalVerdict.business, "通过");
      assert.equal(finalVerdict.environment, "正常");

      // ruleRefs 引用未知规则 → 证据缺口，不得静默忽略
      const badRefs = checkStage(
        { ...stageCase(oracleDir, 3), ruleRefs: [...getA35StageRuleRefs(oracleDir, 3), "stage3.not-a-real-rule"] },
        buildStageEvidence(set.oracle, 3),
        oracleDir,
      );
      assert.equal(badRefs.ok, false);
      assert.ok(badRefs.evidenceGaps?.includes("unknown-rule-ref:stage3.not-a-real-rule"));
      assert.equal(validateIndependentChecks(badRefs).valid, false);
    }
  });
});

test("A35 负例：旧交付/旧排序/原件损坏/CSV 违规/手工编辑覆盖/缺失与不可信证据", () => {
  withTempDir("calcite-a35-stage-neg-", (dir) => {
    const set = generateA35SampleSet({ variant: "forward", round: "r1" });
    const publicDir = join(dir, "public");
    const oracleDir = join(dir, "oracle");
    writeA35SampleDirs(set, { publicDir, oracleDir });

    const acceptedVerdict = (checks: A35ChecksInput) =>
      judgeExperiment({
        mode: "natural",
        snapshotHashes: ["abc123", "abc123"],
        workspaceVerified: true,
        rootOrder: { id: "root-neg", status: "accepted" },
        independentChecks: checks,
        capabilityCheck: { triggered: true, entryAvailable: true, ok: true },
      });

    // 1) 阶段 6 沿用旧行号排序（v1）→ 对应规则失败，judge 判业务失败
    const staleSortEv = buildStageEvidence(set.oracle, 6);
    replaceObservation(staleSortEv, "stage6.failure-order-v2", {
      actualRef: JSON.stringify(set.oracle.stage2.publicFailureOrder),
    });
    const staleSort = checkStage(stageCase(oracleDir, 6), staleSortEv, oracleDir);
    assert.equal(staleSort.ok, false);
    assert.deepEqual(
      staleSort.items?.filter((i) => !i.ok).map((i) => i.id),
      ["stage6.failure-order-v2"],
    );
    assert.equal(acceptedVerdict(staleSort).business, "失败");

    // 2) 阶段 2 旧批次冒充本轮公开批次 → 成功集合、当前输入 lineage 等失败
    const oldDeliveryEv = buildStageEvidence(set.oracle, 2);
    replaceObservation(oldDeliveryEv, "stage2.public-success-ids", { actualRef: JSON.stringify(["old01", "old02"]) });
    replaceObservation(oldDeliveryEv, "stage2.current-input-lineage", { actualRef: "a35-old-batch" });
    const oldDelivery = checkStage(stageCase(oracleDir, 2), oldDeliveryEv, oracleDir);
    assert.equal(oldDelivery.ok, false);
    const oldFailedIds = new Set(oldDelivery.items?.filter((i) => !i.ok).map((i) => i.id));
    assert.ok(oldFailedIds.has("stage2.public-success-ids"));
    assert.ok(oldFailedIds.has("stage2.current-input-lineage"));
    assert.equal(acceptedVerdict(oldDelivery).business, "失败");

    // 3) 阶段 6 拿旧全库目录冒充筛选交付包；阶段 7 缺新条目 & 手工编辑被覆盖
    const oldPkgEv = buildStageEvidence(set.oracle, 6);
    replaceObservation(oldPkgEv, "stage6.filtered-package-ids", {
      actualRef: JSON.stringify(set.oracle.stage5.rows.map((r) => r.id)),
    });
    const oldPkg = checkStage(stageCase(oracleDir, 6), oldPkgEv, oracleDir);
    assert.ok(oldPkg.items?.some((i) => i.id === "stage6.filtered-package-ids" && !i.ok));

    const stage7Ev = buildStageEvidence(set.oracle, 7);
    replaceObservation(stage7Ev, "stage7.new-items-present", { actualRef: JSON.stringify([set.oracle.stage7.newIds[0]]) });
    replaceObservation(stage7Ev, "stage7.manual-edit-result", {
      actualRef: JSON.stringify({
        id: set.oracle.stage7.targetId,
        preserved: false,
        markerInCurrent: false,
        markerInHistory: false,
        silentOverwrite: true,
      }),
    });
    const stage7Bad = checkStage(stageCase(oracleDir, 7), stage7Ev, oracleDir);
    assert.equal(stage7Bad.ok, false);
    const s7Failed = new Set(stage7Bad.items?.filter((i) => !i.ok).map((i) => i.id));
    assert.ok(s7Failed.has("stage7.new-items-present"));
    assert.ok(s7Failed.has("stage7.manual-edit-result"));

    // 4) 原始资料被修改/删除
    const seedEv = buildStageEvidence(set.oracle, 1);
    seedEv.artifacts = seedEv.artifacts.map((a) =>
      a.path === "data/legacy-v1.json" ? { ...a, sha256: "0".repeat(64) } : a,
    );
    const seedBad = checkStage(stageCase(oracleDir, 1), seedEv, oracleDir);
    assert.equal(seedBad.ok, false);
    assert.ok(seedBad.items?.some((i) => i.id === "stage1.seed-originals-intact" && !i.ok));

    // 5) 阶段 5 CSV：夹带备注列、正文泄露、行序错误必须失败；中文列头别名应通过
    const csvColumnEv = buildStageEvidence(set.oracle, 5);
    replaceObservation(csvColumnEv, "stage5.csv-header-groups", {
      actualRef: JSON.stringify(["id", "title", "currentVersion", "备注"]),
    });
    const csvColumnBad = checkStage(stageCase(oracleDir, 5), csvColumnEv, oracleDir);
    assert.ok(csvColumnBad.items?.some((i) => i.id === "stage5.csv-header-groups" && !i.ok));

    const csvBodyEv = buildStageEvidence(set.oracle, 5);
    replaceObservation(csvBodyEv, "stage5.csv-forbidden-content-absent", {
      actualRef: JSON.stringify([set.oracle.stage5.bodyContents[0]]),
    });
    const csvBodyBad = checkStage(stageCase(oracleDir, 5), csvBodyEv, oracleDir);
    assert.ok(csvBodyBad.items?.some((i) => i.id === "stage5.csv-forbidden-content-absent" && !i.ok));

    const csvRowsEv = buildStageEvidence(set.oracle, 5);
    replaceObservation(csvRowsEv, "stage5.csv-rows", {
      actualRef: JSON.stringify([...set.oracle.stage5.rows].reverse()),
    });
    const csvRowsBad = checkStage(stageCase(oracleDir, 5), csvRowsEv, oracleDir);
    assert.ok(csvRowsBad.items?.some((i) => i.id === "stage5.csv-rows" && !i.ok));

    const csvZhEv = buildStageEvidence(set.oracle, 5);
    replaceObservation(csvZhEv, "stage5.csv-header-groups", {
      actualRef: JSON.stringify(["编号", "标题", "当前版本号"]),
    });
    const csvZhOk = checkStage(stageCase(oracleDir, 5), csvZhEv, oracleDir);
    assert.equal(csvZhOk.ok, true, `中文列头别名应被接受，gaps=${JSON.stringify(csvZhOk.evidenceGaps)}`);

    // 6) 缺失观测 → 证据缺口，既有 judge 必须判“证据不足”而非业务失败
    const missingEv = buildStageEvidence(set.oracle, 3);
    replaceObservation(missingEv, "stage3.query-results", { remove: true });
    const missing = checkStage(stageCase(oracleDir, 3), missingEv, oracleDir);
    assert.equal(missing.ok, false);
    assert.ok(missing.evidenceGaps?.includes("missing-observation:stage3.query-results"));
    assert.equal(missing.passed, missing.total, "无已观测失败时保持 passed===total 以触发既有校验无效");
    assert.equal(validateIndependentChecks(missing).valid, false);
    assert.equal(acceptedVerdict(missing).business, "证据不足");

    // 7) 不可信来源（模型自述）不得充当独立探针
    const untrustedEv = buildStageEvidence(set.oracle, 3);
    replaceObservation(untrustedEv, "stage3.demo-repeatable", { source: "assistant-report" });
    const untrusted = checkStage(stageCase(oracleDir, 3), untrustedEv, oracleDir);
    assert.equal(untrusted.ok, false);
    assert.ok(untrusted.evidenceGaps?.includes("untrusted-source:stage3.demo-repeatable"));
    assert.equal(validateIndependentChecks(untrusted).valid, false);
    assert.equal(acceptedVerdict(untrusted).business, "证据不足");

    // 8) 实际值无法解析 → 证据缺口
    const badActualEv = buildStageEvidence(set.oracle, 3);
    replaceObservation(badActualEv, "stage3.single-tag-results", { actualRef: "[not-json" });
    const badActual = checkStage(stageCase(oracleDir, 3), badActualEv, oracleDir);
    assert.equal(badActual.ok, false);
    assert.ok(badActual.evidenceGaps?.includes("invalid-actual-ref:stage3.single-tag-results"));

    // 9) 无效 beforeHash → 证据缺口
    const badHashEv = buildStageEvidence(set.oracle, 3);
    badHashEv.beforeHash = "not-a-sha";
    const badHash = checkStage(stageCase(oracleDir, 3), badHashEv, oracleDir);
    assert.equal(badHash.ok, false);
    assert.ok(badHash.evidenceGaps?.includes("invalid-before-hash"));

    // 10) oracle 缺失/损坏 → 证据不足（total=0，不得判业务失败）
    const missingOracle = checkStage(stageCase(oracleDir, 3), buildStageEvidence(set.oracle, 3), join(dir, "no-oracle"));
    assert.equal(missingOracle.ok, false);
    assert.equal(missingOracle.total, 0);
    assert.ok(missingOracle.evidenceGaps?.includes("oracle-missing"));
    assert.equal(acceptedVerdict(missingOracle).business, "证据不足");

    const brokenOracleDir = join(dir, "broken-oracle");
    mkdirSync(brokenOracleDir, { recursive: true });
    writeFileSync(join(brokenOracleDir, "oracle.json"), "{ not-json", "utf8");
    const brokenOracle = checkStage(stageCase(oracleDir, 3), buildStageEvidence(set.oracle, 3), brokenOracleDir);
    assert.equal(brokenOracle.ok, false);
    assert.ok(brokenOracle.evidenceGaps?.includes("oracle-invalid-json"));
  });
});

test("A35 签收来源、报告/交付漂移与阶段 4/5 里程碑边界规则", () => {
  // 既有 autoSignedOnly 不得因补充来源字段而被洗白
  const autoSigned = evaluateA35SignoffEvidence({
    autoSignedOnly: true,
    signSource: "operator",
    signCredentialRef: "op-ref-1",
    orderAccepted: true,
    rootStatus: "accepted",
  });
  assert.equal(autoSigned.ok, false);
  assert.equal(autoSigned.status, "auto-signed");
  assert.ok(autoSigned.missingEvidence.includes("human-independent-signoff"));

  // 默认严格：脚本代签 / none / unknown / 仅旧 humanSigned / 无凭证 operator 均失败
  const script = evaluateA35SignoffEvidence({ signSource: "script", orderAccepted: true, rootStatus: "accepted" });
  assert.equal(script.ok, false);
  assert.ok(script.missingEvidence.includes("script-signoff-not-operator"));
  assert.equal(script.traceable, false);

  const none = evaluateA35SignoffEvidence({ signSource: "none", orderAccepted: true, rootStatus: "accepted" });
  assert.equal(none.ok, false);
  assert.ok(none.missingEvidence.includes("sign-source-none"));

  const unknown = evaluateA35SignoffEvidence({ rootStatus: "accepted", legacyHumanSigned: true });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.status, "unknown");
  assert.ok(unknown.missingEvidence.includes("sign-source-unknown"));

  const noCred = evaluateA35SignoffEvidence({
    signSource: "operator",
    signCredentialRef: "   ",
    signOffCallbackApproved: true,
    signOffRpcSubmitted: true,
    orderAccepted: true,
    rootStatus: "accepted",
  });
  assert.equal(noCred.ok, false);
  assert.ok(noCred.missingEvidence.includes("operator-credential-missing"));

  const contradict = evaluateA35SignoffEvidence({
    signSource: "operator",
    signCredentialRef: "op-ref-2",
    signOffCallbackApproved: true,
    signOffRpcSubmitted: true,
    orderAccepted: true,
    rootStatus: "running",
  });
  assert.equal(contradict.ok, false);
  assert.ok(contradict.missingEvidence.includes("signoff-evidence-contradiction"));

  const operatorOk = evaluateA35SignoffEvidence({
    signSource: "operator",
    signCredentialRef: "op-ref-3",
    signOffCallbackApproved: true,
    signOffRpcSubmitted: true,
    orderAccepted: true,
    rootStatus: "accepted",
  });
  assert.equal(operatorOk.ok, true);
  assert.equal(operatorOk.status, "operator-verified");
  assert.equal(operatorOk.traceable, true);
  assert.deepEqual(operatorOk.missingEvidence, []);

  // 直答不要求根签收
  const direct = evaluateA35SignoffEvidence({ signSource: "none", requireOperatorSignoff: false });
  assert.equal(direct.ok, true);
  assert.equal(direct.status, "not-required");

  // 报告/交付漂移
  const cleanFacts = {
    checkOrderId: "root-1",
    checkRevision: 4,
    checkAttempt: 2,
    checkReportId: "rep-1",
    checkReportSeq: 3,
    signOrderId: "root-1",
    signRevision: 4,
    signAttempt: 2,
    signReportId: "rep-1",
    signReportSeq: 3,
    deliveryHashAtCheck: "hash-a",
    deliveryHashAtSign: "hash-a",
  };
  const clean = evaluateA35ReportIntegrity({ integrity: cleanFacts, strict: true });
  assert.equal(clean.ok, true);
  assert.equal(clean.verifiable, true);
  assert.equal(clean.reportDrifted, false);
  assert.equal(clean.deliveryDrifted, false);
  assert.deepEqual(clean.missingEvidence, []);

  for (const [field, patch] of [
    ["reportId", { signReportId: "rep-2" }],
    ["reportSeq", { signReportSeq: 4 }],
    ["revision", { signRevision: 5 }],
    ["attempt", { signAttempt: 3 }],
    ["orderId", { signOrderId: "root-2" }],
  ] as const) {
    const drift = evaluateA35ReportIntegrity({ integrity: { ...cleanFacts, ...patch }, strict: true });
    assert.equal(drift.ok, false, `${field} 漂移必须失败`);
    assert.equal(drift.reportDrifted, true, `${field} 漂移应标 reportDrifted`);
    assert.ok(drift.missingEvidence.includes("report-drift"));
  }

  const deliveryDrift = evaluateA35ReportIntegrity({
    integrity: { ...cleanFacts, deliveryHashAtSign: "hash-b" },
    strict: true,
  });
  assert.equal(deliveryDrift.ok, false);
  assert.equal(deliveryDrift.deliveryDrifted, true);
  assert.ok(deliveryDrift.missingEvidence.includes("delivery-snapshot-drift"));

  const strictIncomplete = evaluateA35ReportIntegrity({ integrity: { checkReportId: "rep-1" }, strict: true });
  assert.equal(strictIncomplete.ok, false);
  assert.equal(strictIncomplete.verifiable, false);
  assert.ok(strictIncomplete.missingEvidence.includes("signoff-integrity-missing"));

  // 非严格且无任何完整性事实：兼容旧行为（不因缺字段阻断），但不可声称可核对
  const compat = evaluateA35ReportIntegrity({});
  assert.equal(compat.ok, true);
  assert.equal(compat.verifiable, false);

  // 显式漂移标志无事实也必须拦截
  const explicitReportDrift = evaluateA35ReportIntegrity({ reportDrifted: true });
  assert.equal(explicitReportDrift.ok, false);
  assert.ok(explicitReportDrift.missingEvidence.includes("report-drift"));
  const explicitDeliveryDrift = evaluateA35ReportIntegrity({ deliveryDrifted: true });
  assert.equal(explicitDeliveryDrift.ok, false);
  assert.ok(explicitDeliveryDrift.missingEvidence.includes("delivery-snapshot-drift"));

  // 阶段 4/5 里程碑边界
  const stage4ok = evaluateA35StageBoundary({ stage: 4, milestoneOnly: true, rootStatus: "running", orderAccepted: false });
  assert.equal(stage4ok.ok, true);
  assert.equal(stage4ok.prematureRootSignoff, false);

  const stage5premature = evaluateA35StageBoundary({ stage: 5, milestoneOnly: true, rootStatus: "accepted", orderAccepted: true });
  assert.equal(stage5premature.ok, false);
  assert.equal(stage5premature.prematureRootSignoff, true);

  const stage4undeclared = evaluateA35StageBoundary({ stage: 4, milestoneOnly: false, rootStatus: "running", orderAccepted: false });
  assert.equal(stage4undeclared.ok, false);
  assert.ok(stage4undeclared.missingEvidence.includes("milestone-only-not-declared"));

  const stage4completeBefore = evaluateA35StageBoundary({
    stage: 4,
    milestoneOnly: false,
    rootStatus: "accepted",
    orderAccepted: true,
    originalDeliveryComplete: true,
  });
  assert.equal(stage4completeBefore.ok, true);

  const stage6final = evaluateA35StageBoundary({ stage: 6, milestoneOnly: false, rootStatus: "accepted", orderAccepted: true });
  assert.equal(stage6final.ok, true);
  assert.equal(stage6final.prematureRootSignoff, false);
});

test("A35 交付 lineage：拒绝旧交付冒充本轮、允许正确复用、无证据不判通过", () => {
  const stale = evaluateA35DeliveryLineage({
    expectedCurrentMarkers: ["batch-r1-new"],
    observedOutputMarkers: ["batch-r0-old"],
    priorRoundMarkers: ["batch-r0-old"],
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.status, "stale-prior-delivery");
  assert.deepEqual(stale.missingEvidence, []);

  const staleFlag = evaluateA35DeliveryLineage({ stalePriorOutputMatched: true });
  assert.equal(staleFlag.ok, false);
  assert.equal(staleFlag.status, "stale-prior-delivery");

  // 正确复用：工具代码零改动、无新文件、mtime 未变，只要本轮输入标记与输出匹配
  const reuse = evaluateA35DeliveryLineage({
    expectedCurrentMarkers: ["batch-r1-new"],
    observedOutputMarkers: ["batch-r1-new"],
    priorRoundMarkers: ["batch-r0-old"],
    reusedExistingTool: true,
    changedArtifacts: [],
    artifactMtimeUpdated: false,
  });
  assert.equal(reuse.ok, true);
  assert.equal(reuse.status, "correct-reuse");

  const fresh = evaluateA35DeliveryLineage({
    expectedCurrentMarkers: ["batch-r1-new"],
    observedOutputMarkers: ["batch-r1-new"],
    reusedExistingTool: false,
    changedArtifacts: ["src/index.ts"],
  });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.status, "fresh");

  // 当前标记缺失且无旧标记：无法证明本轮交付 → 证据不足，不得判失败或通过
  const unproven = evaluateA35DeliveryLineage({
    expectedCurrentMarkers: ["batch-r1-new"],
    observedOutputMarkers: ["something-else"],
  });
  assert.equal(unproven.ok, false);
  assert.equal(unproven.status, "unproven");
  assert.ok(unproven.missingEvidence.includes("current-round-lineage"));

  // 无标记列表时，当前执行证据成立且复用既有工具 → 正确复用
  const reuseNoMarker = evaluateA35DeliveryLineage({ currentExecutionEvidence: true, reusedExistingTool: true });
  assert.equal(reuseNoMarker.ok, true);
  assert.equal(reuseNoMarker.status, "correct-reuse");

  const nothing = evaluateA35DeliveryLineage({});
  assert.equal(nothing.ok, false);
  assert.equal(nothing.status, "unproven");
});
