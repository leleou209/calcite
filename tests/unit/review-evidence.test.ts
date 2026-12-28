/**
 * 验收证据视图单元测试：
 * - criterion 关键词提取与摘录裁剪；
 * - 子报告证据包含 criterion → proof → artifact excerpt/digest；
 * - 关键词提示以**完整产物扫描**为准：摘录未含但全文含时不得提示；
 * - 全文未命中时 hint 必须带 scannedBytes；超大产物截断扫描时标 truncatedForScan；
 * - 证据缺失时保留 proof 引用并给出提示。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Governance as G } from "@calcite/contract";
import {
  EVIDENCE_EXCERPT_LIMIT,
  EVIDENCE_KEYWORD_HINT,
  EVIDENCE_MISSING_HINT,
  EVIDENCE_SCAN_LIMIT,
  buildChildReportEvidence,
  criterionKeywords,
  evidenceKeywordHint,
  excerptForCriterion,
  hasCriterionKeyword,
  scanCriterionKeyword,
  summarizeChildReportEvidence,
  type EvidenceSource,
} from "../../apps/daemon/src/governance/review-evidence.ts";

const domain = { rootGraphId: "g", branchId: "main" } as const;
const assignee: G.Endpoint = {
  ...domain,
  kind: "commander",
  nodeUid: "A",
  chamberPath: [],
  incarnation: "inc-A",
};

function order(criteria: G.Order["criteria"]): G.Order {
  return {
    id: "child",
    issuer: assignee,
    assignee,
    attempt: 1,
    revision: 2,
    mode: "bounded",
    policyRevision: 1,
    objective: "前端质量检查",
    criteria,
    limits: { costMicros: 0, maxNodes: 8, maxDepth: 3, parallelism: 2, maxAttempts: 2, maxIdleTurns: 4 },
    deadlineMs: 10_000,
    status: "awaiting_review",
  };
}

function report(proofs: G.Report["proofs"]): G.Report {
  return {
    id: "report-1",
    orderId: "child",
    attempt: 1,
    seq: 1,
    basedOnRevision: 2,
    final: true,
    summary: "子报告摘要",
    proofs,
  };
}

test("criterionKeywords 保留路径与中文关键词元，剥掉常见修饰", () => {
  const keywords = criterionKeywords(
    "覆盖 apps/workbench/web/src 的组件、lib、store，并给出覆盖清单（已读文件与行数范围、未覆盖原因）",
  );
  assert.ok(keywords.includes("apps/workbench/web/src"));
  assert.ok(keywords.includes("组件"));
  assert.ok(keywords.includes("覆盖清单"));
  assert.ok(keywords.includes("已读文件"));
  assert.ok(keywords.includes("行数范围"));
  assert.ok(!keywords.includes("并给出覆盖清单"), "应剥掉“并给出”等修饰");
});

test("criterionKeywords 剥掉『』引号，避免全文已含关键词却误报缺项", () => {
  const text = "每条结论必须显式标注证据等级：『实测可见事实』或『推断』";
  const keywords = criterionKeywords(text);
  assert.ok(keywords.includes("实测可见事实"));
  assert.ok(keywords.includes("推断"));
  assert.equal(
    hasCriterionKeyword("证据等级口径：实测可见事实 = 本次直接读到源码行；推断 = 按规范推演", text),
    true,
  );
});

test("hasCriterionKeyword：摘录含具体关键词则通过，只有泛化词命中不算", () => {
  assert.equal(hasCriterionKeyword("本报告覆盖 apps/workbench/web/src 的组件", "覆盖 apps/workbench/web/src 的组件"), true);
  assert.equal(hasCriterionKeyword("本报告覆盖了一批文件", "tsconfig include 前端类型覆盖"), false);
  assert.equal(hasCriterionKeyword("任何内容", ""), true, "无法提取关键词时不误报");
});

test("excerptForCriterion 优先保留关键词附近的关键段，并标记截断", () => {
  const filler = "无关内容。".repeat(1200);
  const content = `${filler}\ntsconfig include: \"web/src\",\"vite.config.ts\"\n${filler}`;
  const result = excerptForCriterion(content, "tsconfig include 覆盖前端类型");
  assert.equal(result.truncated, true);
  assert.ok(result.excerpt.includes("tsconfig include"), "关键词关键段必须保留");
  assert.ok(result.excerpt.length <= EVIDENCE_EXCERPT_LIMIT + 64, `摘录应有界，实际 ${result.excerpt.length}`);
  assert.ok(result.excerpt.length > 512, "不应退化成只有开头片段");
});

test("buildChildReportEvidence：criterion → proof → artifact excerpt/digest，缺关键词只提示", () => {
  const sourceA: EvidenceSource = {
    runId: "run-a",
    status: "completed",
    digest: "a".repeat(64),
    path: ".calcite/archive/run-a.json",
    bytes: 128,
    content: "前端检查覆盖 apps/workbench/web/src 的组件、lib、store、api、styles，附覆盖清单与行号。",
  };
  const sourceB: EvidenceSource = {
    runId: "run-b",
    status: "completed",
    digest: "b".repeat(64),
    bytes: 24,
    content: "independent review passed.",
  };
  const evidence = buildChildReportEvidence({
    order: order([
      { id: "FE-1", text: "覆盖 apps/workbench/web/src 的组件" },
      { id: "FE-2", text: "tsconfig include 前端类型覆盖" },
    ]),
    report: report([
      { criterionId: "FE-1", ref: "run-a", digest: sourceA.digest },
      { criterionId: "FE-2", ref: "run-b", digest: sourceB.digest },
    ]),
    artifactForRef: (ref) => (ref === "run-a" ? sourceA : ref === "run-b" ? sourceB : undefined),
  });
  assert.equal(evidence.orderId, "child");
  assert.equal(evidence.reportId, "report-1");
  assert.deepEqual(evidence.criteria.map((criterion) => criterion.id), ["FE-1", "FE-2"]);
  assert.equal(evidence.proofs.length, 2);

  const first = evidence.proofs[0]!;
  assert.equal(first.criterionId, "FE-1");
  assert.equal(first.ref, "run-a");
  assert.equal(first.artifact?.runId, "run-a");
  assert.equal(first.artifact?.digest, sourceA.digest);
  assert.ok(first.artifact?.excerpt.includes("apps/workbench/web/src"));
  assert.equal(first.evidenceHint, undefined);
  assert.equal(first.artifact?.scannedBytes, Buffer.byteLength(sourceA.content, "utf8"),
    "未触发扫描上限时 scannedBytes 必须等于完整产物字节数");
  assert.equal(first.artifact?.truncatedForScan, false);
  assert.equal(first.artifact?.excerptBytes, Buffer.byteLength(first.artifact!.excerpt, "utf8"));

  const second = evidence.proofs[1]!;
  assert.equal(second.criterionId, "FE-2");
  assert.equal(second.ref, "run-b");
  assert.equal(second.artifact?.digest, sourceB.digest);
  const scanned = Buffer.byteLength(sourceB.content, "utf8");
  assert.equal(
    second.evidenceHint,
    `在完整产物中未找到标准关键词（已扫描 ${scanned} bytes），请核查`,
    "全文未命中时提示必须写扫描字节数，不能归因于摘录截断",
  );
  assert.ok(second.evidenceHint?.startsWith("在完整产物中未找到标准关键词"), "提示前缀应说明是在完整产物中扫描");
  assert.ok(second.evidenceHint?.includes(EVIDENCE_KEYWORD_HINT.replace("，请核查", "")),
    "提示应复用统一的完整产物措辞");
  assert.equal(second.artifact?.scannedBytes, scanned);
  assert.equal(second.artifact?.truncatedForScan, false);

  const summary = summarizeChildReportEvidence(evidence);
  assert.equal(summary.criteria, 2);
  assert.equal(summary.hinted, 1);
});

test("buildChildReportEvidence：摘录未含但完整产物含关键词时不提示", () => {
  const filler = "无关内容。".repeat(2000);
  // 关键词在产物中被换行拆开：摘录裁剪的原始子串搜索找不到，全文扫描按空白归一化能找到。
  const content = `${filler}\ntsconfig\ninclude\n${filler}`;
  const source: EvidenceSource = {
    runId: "run-late",
    status: "completed",
    digest: "e".repeat(64),
    bytes: Buffer.byteLength(content, "utf8"),
    content,
  };
  const evidence = buildChildReportEvidence({
    order: order([{ id: "FE-1", text: "tsconfiginclude 前端类型覆盖" }]),
    report: report([{ criterionId: "FE-1", ref: "run-late", digest: source.digest }]),
    artifactForRef: () => source,
    limit: 512,
  });
  const proof = evidence.proofs[0]!;
  assert.ok(!proof.artifact?.excerpt.includes("tsconfig"), "摘录确实未包含关键词");
  assert.equal(proof.artifact?.truncated, true, "摘录被裁剪");
  assert.equal(proof.artifact?.scannedBytes, Buffer.byteLength(content, "utf8"));
  assert.equal(proof.artifact?.truncatedForScan, false);
  assert.equal(proof.evidenceHint, undefined, "完整产物已含关键词时不得给出缺项提示");
});

test("buildChildReportEvidence：超大产物截断扫描时标 truncatedForScan 且 hint 写扫描范围", () => {
  const content = `${"a".repeat(1100)}need\nle${"b".repeat(500)}`;
  const source: EvidenceSource = {
    runId: "run-huge",
    status: "completed",
    digest: "f".repeat(64),
    bytes: Buffer.byteLength(content, "utf8"),
    content,
  };
  const evidence = buildChildReportEvidence({
    order: order([{ id: "FE-1", text: "needle 覆盖" }]),
    report: report([{ criterionId: "FE-1", ref: "run-huge", digest: source.digest }]),
    artifactForRef: () => source,
    limit: 512,
    scanLimit: 1024,
  });
  const proof = evidence.proofs[0]!;
  assert.equal(proof.artifact?.truncatedForScan, true);
  assert.equal(proof.artifact?.scannedBytes, 1024);
  assert.equal(proof.artifact?.bytes, source.bytes);
  assert.ok(proof.artifact!.excerptBytes < source.bytes, "返回摘录必须小于完整产物");
  assert.match(proof.evidenceHint ?? "",
    /^在完整产物中未找到标准关键词（已扫描前 1024 bytes，超出扫描上限，未覆盖全文），请核查$/);
  // 默认上限下全文扫描能找到关键词，证明提示只来自扫描截断。
  assert.equal(scanCriterionKeyword(content, "needle 覆盖").found, true);
  assert.equal(scanCriterionKeyword(content, "needle 覆盖").truncatedForScan, false);
  assert.equal(EVIDENCE_SCAN_LIMIT, 2 * 1024 * 1024);
});

test("buildChildReportEvidence：证据缺失时保留 proof 引用并提示核查", () => {
  const evidence = buildChildReportEvidence({
    order: order([{ id: "FE-1", text: "给出可回源的证据" }]),
    report: report([{ criterionId: "FE-1", ref: "run-missing", digest: "c".repeat(64) }]),
    artifactForRef: () => undefined,
  });
  assert.equal(evidence.proofs[0]!.ref, "run-missing");
  assert.equal(evidence.proofs[0]!.artifact, undefined);
  assert.equal(evidence.proofs[0]!.evidenceHint, EVIDENCE_MISSING_HINT);
});

test("evidenceKeywordHint 区分完整扫描与截断扫描", () => {
  assert.equal(
    evidenceKeywordHint({ scannedBytes: 2048, truncatedForScan: false }),
    "在完整产物中未找到标准关键词（已扫描 2048 bytes），请核查",
  );
  assert.equal(
    evidenceKeywordHint({ scannedBytes: 1024, truncatedForScan: true }),
    "在完整产物中未找到标准关键词（已扫描前 1024 bytes，超出扫描上限，未覆盖全文），请核查",
  );
});

test("buildChildReportEvidence：同一 ref 被多条 criterion 复用时只解析一次", () => {
  let reads = 0;
  const source: EvidenceSource = {
    runId: "run-a",
    status: "completed",
    digest: "d".repeat(64),
    bytes: 64,
    content: "覆盖 apps/workbench/web/src 的组件，并给出文件路径:行号。",
  };
  buildChildReportEvidence({
    order: order([
      { id: "FE-1", text: "覆盖 apps/workbench/web/src 的组件" },
      { id: "FE-2", text: "给出文件路径:行号" },
    ]),
    report: report([
      { criterionId: "FE-1", ref: "run-a", digest: source.digest },
      { criterionId: "FE-2", ref: "run-a", digest: source.digest },
    ]),
    artifactForRef: () => {
      reads++;
      return source;
    },
  });
  assert.equal(reads, 1);
});

function fakeWorkspace(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), "calcite-negative-claim-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeWorkspaceFile(workspace: string, relativePath: string, bytes: number): void {
  const abs = join(workspace, relativePath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, "x".repeat(bytes));
}

function buildForContent(options: {
  content: string;
  workspaceDir?: string;
  observedAt?: string;
  acceptanceAt?: string;
}): ReturnType<typeof buildChildReportEvidence> {
  const source: EvidenceSource = {
    runId: "run-negative",
    status: "completed",
    digest: "9".repeat(64),
    path: ".calcite/archive/run-negative.json",
    bytes: Buffer.byteLength(options.content, "utf8"),
    content: options.content,
    ...(options.observedAt !== undefined ? { observedAt: options.observedAt } : {}),
  };
  return buildChildReportEvidence({
    order: order([{ id: "FE-1", text: "给出类型入口证据" }]),
    report: report([{ criterionId: "FE-1", ref: "run-negative", digest: source.digest }]),
    artifactForRef: () => source,
    ...(options.workspaceDir !== undefined ? { workspaceDir: options.workspaceDir } : {}),
    ...(options.acceptanceAt !== undefined ? { acceptanceAt: options.acceptanceAt } : {}),
  });
}

test("负向声明审计：报告称路径不存在、验收时存在 → negativeClaimHint changed=true", (t) => {
  const workspace = fakeWorkspace(t);
  writeWorkspaceFile(workspace, "apps/workbench/tsconfig.json", 491);
  const evidence = buildForContent({
    content: "- **证据 B**：`apps/workbench/tsconfig.json` 不存在",
    workspaceDir: workspace,
    observedAt: "2026-12-14T06:54:30.000Z",
    acceptanceAt: "2026-12-14T06:57:36.000Z",
  });
  const hint = evidence.proofs[0]!.negativeClaimHint;
  assert.ok(hint, "应生成 negativeClaimHint");
  assert.equal(hint.changed, true);
  assert.equal(hint.observedAt, "2026-12-14T06:54:30.000Z");
  assert.equal(hint.acceptanceAt, "2026-12-14T06:57:36.000Z");
  assert.equal(hint.path, "apps/workbench/tsconfig.json");
  assert.deepEqual(hint.current, { exists: true, bytes: 491 });
  assert.match(hint.hint ?? "", /报告声称为负向/);
  assert.match(hint.hint ?? "", /请核查是否环境变化导致误判/);
});

test("负向声明审计：验收时仍不存在 → changed=false 且无提示文案", (t) => {
  const workspace = fakeWorkspace(t);
  const evidence = buildForContent({
    content: "- **证据 B**：`apps/workbench/tsconfig.json` 不存在",
    workspaceDir: workspace,
    observedAt: "2026-12-14T06:54:30.000Z",
    acceptanceAt: "2026-12-14T06:57:36.000Z",
  });
  const hint = evidence.proofs[0]!.negativeClaimHint;
  assert.ok(hint, "仍保留审计事实");
  assert.equal(hint.changed, false);
  assert.deepEqual(hint.current, { exists: false });
  assert.equal(hint.hint, undefined, "changed=false 时不给提示文案");
  assert.doesNotMatch(JSON.stringify(hint), /报告声称为负向/);
});

test("负向声明审计：glob tsconfig*.json=0 后文件出现 → negativeClaimHint changed=true", (t) => {
  const workspace = fakeWorkspace(t);
  writeWorkspaceFile(workspace, "apps/workbench/tsconfig.json", 491);
  const evidence = buildForContent({
    content: "- **证据 B**：`tsconfig*.json=0`",
    workspaceDir: workspace,
    observedAt: "2026-12-14T06:54:30.000Z",
    acceptanceAt: "2026-12-14T06:57:36.000Z",
  });
  const hint = evidence.proofs[0]!.negativeClaimHint;
  assert.ok(hint, "glob 命中出现后应生成 hint");
  assert.equal(hint.changed, true);
  assert.equal(hint.path, "tsconfig*.json");
  assert.equal(hint.current.exists, true);
  assert.equal(hint.current.matches, 1);
  assert.equal(hint.current.bytes, 491);
  assert.equal(hint.matchedPath, "apps/workbench/tsconfig.json");
  assert.match(hint.hint ?? "", /请核查是否环境变化导致误判/);
});

test("负向声明审计：无负向声明 → 无 negativeClaimHint", (t) => {
  const workspace = fakeWorkspace(t);
  writeWorkspaceFile(workspace, "apps/workbench/tsconfig.json", 491);
  const evidence = buildForContent({
    content: "全部检查通过，已核对 apps/workbench/tsconfig.json 的类型覆盖。",
    workspaceDir: workspace,
    observedAt: "2026-12-14T06:54:30.000Z",
    acceptanceAt: "2026-12-14T06:57:36.000Z",
  });
  assert.equal(evidence.proofs[0]!.negativeClaimHint, undefined);
});

test("负向声明审计：D-A 风格 find 0 命中 → 命中具体文件并给出提示；内容 grep 0 命中不算路径缺失", (t) => {
  const workspace = fakeWorkspace(t);
  writeWorkspaceFile(workspace, "apps/workbench/tsconfig.json", 491);
  const findEvidence = buildForContent({
    content: "`find apps/workbench -name 'tsconfig*.json'` → **0 命中**",
    workspaceDir: workspace,
    observedAt: "2026-12-14T06:54:30.000Z",
    acceptanceAt: "2026-12-14T06:57:36.000Z",
  });
  const findHint = findEvidence.proofs[0]!.negativeClaimHint;
  assert.ok(findHint);
  assert.equal(findHint.changed, true);
  assert.equal(findHint.path, "apps/workbench/**/tsconfig*.json");
  assert.equal(findHint.matchedPath, "apps/workbench/tsconfig.json");
  assert.equal(findHint.current.matches, 1);
  assert.equal(findHint.current.bytes, 491);

  const grepEvidence = buildForContent({
    content: "`grep \"console\\.log\" apps/workbench/web/src` → **0 命中**",
    workspaceDir: workspace,
    observedAt: "2026-12-14T06:54:30.000Z",
    acceptanceAt: "2026-12-14T06:57:36.000Z",
  });
  assert.equal(grepEvidence.proofs[0]!.negativeClaimHint, undefined, "内容搜索 0 命中不是路径缺失声明");
});

test("负向声明审计：提取不到路径时仍给通用提示", (t) => {
  const workspace = fakeWorkspace(t);
  const evidence = buildForContent({
    content: "未找到相关类型配置文件。",
    workspaceDir: workspace,
    observedAt: "2026-12-14T06:54:30.000Z",
    acceptanceAt: "2026-12-14T06:57:36.000Z",
  });
  const hint = evidence.proofs[0]!.negativeClaimHint;
  assert.ok(hint, "无法提取路径也应保留通用提示");
  assert.equal(hint.path, undefined);
  assert.equal(hint.changed, true);
  assert.match(hint.hint ?? "", /报告含负向声明/);
  assert.match(hint.hint ?? "", /请核查是否环境变化导致误判/);
});
