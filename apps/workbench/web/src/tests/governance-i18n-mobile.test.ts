/**
 * T8-09 / T8-11 回归门禁：
 * 1. 治理面板与叠加层的所有双语文案必须成对（中文第一参、英文第二参），en-US 不得输出 CJK；
 * 2. 治理标签/错误/验收文案的英文映射完整；
 * 3. 390px 视口右侧抽屉不得超出“视口 - 左侧书签栏”，避免右侧裁切。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  listWorkbenchFiles,
  readGovernanceUnitSources,
  readWorkbenchShellSources,
  readWorkbenchStylesBundle,
} from "./support/read-sources.ts";
import { resolve } from "node:path";
import type { Governance } from "@calcite/contract";
import {
  ORDER_HOLD_LABELS,
  ORDER_HOLD_LABELS_EN,
  ORDER_STATUS_LABELS,
  ORDER_STATUS_LABELS_EN,
  REQUEST_KIND_LABELS,
  REQUEST_KIND_LABELS_EN,
  REQUEST_STATE_LABELS,
  REQUEST_STATE_LABELS_EN,
  checkReviewTarget,
  classifyGovernanceError,
  computeGovernanceActions,
  governanceActionLabel,
  projectGovernanceWorkspace,
  summarizeGovernancePreview,
  type GovernanceActionId,
} from "../lib/governance-view.ts";
import {
  DEFAULT_PANEL_SIZES,
  WORKBENCH_LEFT_RAIL_WIDTH,
  clampRightDrawerWidth,
  rightDrawerSizeStyle,
} from "../lib/canvas-prefs.ts";

const CJK = /[\u3400-\u9fff\u3000-\u303f]/;
const WEB_SRC = resolve(import.meta.dirname, "..");
const read = (rel: string): string => readFileSync(resolve(WEB_SRC, rel), "utf8");

const ACTION_IDS: GovernanceActionId[] = [
  "pause",
  "resume",
  "stop",
  "takeover",
  "review.accept",
  "review.supplement",
  "review.rework",
  "request.budget",
  "request.support",
  "request.permission",
  "resolve.approve",
  "resolve.reject",
  "resolve.answer",
  "policy.save",
  "action.recheck",
];

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

interface LiteralPair {
  zh: string;
  en: string;
  zhIndex: number;
  enIndex: number;
}

/**
 * 提取组件里 `L("中文", "English")` / `pickLocale(locale, "中文", "English")`
 * 的成对字面量，并记录英文参数在源码中的位置。
 */
function extractLiteralPairs(source: string): LiteralPair[] {
  const pairs: LiteralPair[] = [];
  const pattern =
    /(?:L\(|pickLocale\(\s*[A-Za-z_$][\w$]*\s*,)\s*(["'`])((?:\\.|(?!\1)[\s\S])*?)\1\s*,\s*(["'`])((?:\\.|(?!\3)[\s\S])*?)\3/gd;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    const zhRange = match.indices?.[2];
    const enRange = match.indices?.[4];
    pairs.push({
      zh: match[2] ?? "",
      en: match[4] ?? "",
      zhIndex: zhRange?.[0] ?? match.index,
      enIndex: enRange?.[0] ?? match.index,
    });
  }
  return pairs;
}

function assertEnglishCopy(source: string, label: string, minPairs: number): void {
  const clean = stripComments(source);
  const pairs = extractLiteralPairs(clean);
  assert.ok(pairs.length >= minPairs, `${label} 应覆盖至少 ${minPairs} 组双语文案，实际 ${pairs.length}`);

  const firstArgSpans = pairs.map((pair) => [pair.zhIndex, pair.zhIndex + pair.zh.length] as const);

  for (const pair of pairs) {
    assert.ok(pair.en.trim().length > 0, `${label} 存在空英文文案：${pair.zh}`);
    assert.doesNotMatch(pair.en, CJK, `${label} 英文文案含中文：${pair.en}`);
    if (CJK.test(pair.zh)) {
      assert.notEqual(pair.en, pair.zh, `${label} 中英文案相同：${pair.zh}`);
    }
  }

  // 去掉注释与 `OVERLAY_RELATION_LABELS_EN` 一类中文对象键后，
  // 源码中任何残留 CJK 都必须位于 L()/pickLocale() 的第一个参数内。
  const withoutKeys = clean.replace(
    /[\u3400-\u9fff\u3000-\u303f]+(?=\s*:)/g,
    (key) => " ".repeat(key.length),
  );
  for (const match of withoutKeys.matchAll(/[\u3400-\u9fff\u3000-\u303f]/g)) {
    const index = match.index ?? 0;
    const insideFirstArg = firstArgSpans.some(([start, end]) => index >= start && index < end);
    assert.ok(
      insideFirstArg,
      `${label} 存在未接入双语的 CJK 文本（offset ${index}）：${withoutKeys.slice(Math.max(0, index - 40), index + 40)}`,
    );
  }
}

test("T8-11：GovernancePanel / GovernanceOverlay 全部文案成对且 en-US 无 CJK", () => {
  const panelFiles = [
    "components/GovernancePanel.tsx",
    ...listWorkbenchFiles("features/governance/panel", [".ts", ".tsx"]),
  ];
  const overlay = read("components/GovernanceOverlay.tsx");

  let totalPanelPairs = 0;
  for (const rel of panelFiles) {
    const src = read(rel);
    const clean = stripComments(src);
    const pairs = extractLiteralPairs(clean);
    totalPanelPairs += pairs.length;
    assertEnglishCopy(src, rel, 0);
  }
  const panelFacade = read("components/GovernancePanel.tsx");
  assert.match(panelFacade, /useLocale\(\)/, "GovernancePanel.tsx 必须接入 useLocale");
  assert.match(panelFacade, /pickLocale\(/, "GovernancePanel.tsx 必须使用 pickLocale");
  assert.ok(totalPanelPairs >= 100, `GovernancePanel 单元应覆盖至少 100 组双语文案，实际 ${totalPanelPairs}`);

  assert.match(overlay, /useLocale\(\)/, "GovernanceOverlay.tsx 必须接入 useLocale");
  assert.match(overlay, /pickLocale\(/, "GovernanceOverlay.tsx 必须使用 pickLocale");
  assertEnglishCopy(overlay, "GovernanceOverlay.tsx", 2);
});

test("T8-11：治理状态 / 持有 / 申请 / 动作标签英文映射完整且无 CJK", () => {
  const maps: Array<[string, Record<string, string>, Record<string, string>]> = [
    ["order.status", ORDER_STATUS_LABELS, ORDER_STATUS_LABELS_EN],
    ["order.hold", ORDER_HOLD_LABELS, ORDER_HOLD_LABELS_EN],
    ["request.state", REQUEST_STATE_LABELS, REQUEST_STATE_LABELS_EN],
    ["request.kind", REQUEST_KIND_LABELS, REQUEST_KIND_LABELS_EN],
  ];

  for (const [label, zhMap, enMap] of maps) {
    assert.deepEqual(Object.keys(enMap).sort(), Object.keys(zhMap).sort(), `${label} 英文键必须与中文键一致`);
    for (const key of Object.keys(zhMap)) {
      const en = enMap[key];
      assert.ok(en && en.trim().length > 0, `${label}.${key} 缺少英文`);
      assert.doesNotMatch(en, CJK, `${label}.${key} 英文含中文：${en}`);
    }
  }

  for (const id of ACTION_IDS) {
    const zh = governanceActionLabel(id, "zh-CN");
    const en = governanceActionLabel(id, "en-US");
    assert.ok(zh.trim().length > 0, `${id} 缺少中文标签`);
    assert.ok(en.trim().length > 0, `${id} 缺少英文标签`);
    assert.doesNotMatch(en, CJK, `${id} 英文标签含中文：${en}`);
    assert.notEqual(en, zh, `${id} 中英文标签相同`);
  }
});

function makeDomain(): Governance.Domain {
  return { rootGraphId: "graph-a", branchId: "main" };
}

function makeOrder(overrides: Partial<Governance.Order> = {}): Governance.Order {
  return {
    id: "order-1",
    issuer: { ...makeDomain(), kind: "assistant", threadId: "thread-1" },
    assignee: { ...makeDomain(), chamberPath: [], nodeUid: "n_c1", kind: "commander", incarnation: "inc-1" },
    attempt: 1,
    revision: 2,
    mode: "bounded",
    policyRevision: 1,
    objective: "Release readiness review",
    criteria: [{ id: "c1", text: "All tests pass" }],
    limits: {
      costMicros: 1_000_000,
      maxNodes: 4,
      maxDepth: 2,
      parallelism: 2,
      maxAttempts: 2,
      maxIdleTurns: 2,
    },
    deadlineMs: 1_000,
    status: "running",
    ...overrides,
  };
}

function makeView(overrides: Partial<Governance.View> = {}): Governance.View {
  return {
    rootGraphId: "graph-a",
    branchId: "main",
    seq: 1,
    orders: [],
    goalsByOrder: {},
    stepsByOrder: {},
    pending: [],
    members: [],
    requests: [],
    balances: [],
    policies: {},
    previews: {},
    ...overrides,
  };
}

test("T8-11：验收 / 失败诊断 / 预演 / 工作空间投影的 en-US 文案无 CJK", () => {
  const report: Governance.Report = {
    id: "report-1",
    orderId: "order-1",
    attempt: 1,
    seq: 1,
    basedOnRevision: 1,
    final: true,
    summary: "All checks passed.",
    proofs: [{ criterionId: "c1", ref: "run-1#1", digest: "sha256:p1" }],
  };
  const view = makeView({
    orders: [makeOrder({ status: "awaiting_review", hold: "paused", activeReportId: report.id })],
    pending: [{ orderId: "order-1", report }],
    policies: {
      "order-1": {
        revision: 1,
        allowedPrefabIds: ["builtin:engineer"],
        allowCreation: true,
        allowDelegation: true,
        humanFinalReview: true,
      },
    },
  });

  const valid = checkReviewTarget(view, {
    orderId: "order-1",
    attempt: 1,
    reportId: "report-1",
    reportSeq: 1,
    expectedRevision: 2,
  }, "en-US");
  assert.equal(valid.status, "valid");
  assert.doesNotMatch(valid.message, CJK);

  const stale = checkReviewTarget(
    makeView({
      ...view,
      orders: [makeOrder({ status: "awaiting_review", revision: 3, activeReportId: report.id })],
    }),
    { orderId: "order-1", attempt: 1, reportId: "report-1", reportSeq: 1, expectedRevision: 2 },
    "en-US",
  );
  assert.equal(stale.status, "stale");
  assert.doesNotMatch(stale.message, CJK);

  const actions = computeGovernanceActions({ view, orderId: "order-1", locale: "en-US" });
  for (const button of actions) {
    assert.doesNotMatch(button.label, CJK, `action ${button.id} label 含中文`);
    if (button.reason) assert.doesNotMatch(button.reason, CJK, `action ${button.id} reason 含中文`);
  }
  const noSelection = computeGovernanceActions({ view: makeView(), orderId: null, locale: "en-US" });
  for (const button of noSelection) {
    assert.doesNotMatch(button.label, CJK, `empty action ${button.id} label 含中文`);
    if (button.reason) assert.doesNotMatch(button.reason, CJK, `empty action ${button.id} reason 含中文`);
  }

  const failures: unknown[] = [
    { code: -32601, message: "method not found" },
    { httpStatus: 400, message: "invalid params", data: { field: "objective" } },
    { httpStatus: 403, message: "forbidden" },
    { httpStatus: 404, message: "not found" },
    { httpStatus: 402, message: "budget exceeded" },
    { httpStatus: 409, message: "stale revision" },
    { httpStatus: 422, message: "not executable" },
    { httpStatus: 0, message: "fetch failed" },
    new Error("unknown failure"),
  ];
  for (const error of failures) {
    const failure = classifyGovernanceError(error, "en-US");
    assert.doesNotMatch(failure.title, CJK, `failure ${failure.kind} title 含中文`);
    assert.doesNotMatch(failure.recovery, CJK, `failure ${failure.kind} recovery 含中文`);
  }

  const preview = summarizeGovernancePreview(view, "missing-preview", undefined, "en-US");
  assert.ok(preview);
  assert.doesNotMatch(preview.recovery, CJK);
  assert.doesNotMatch(preview.staleReason ?? "", CJK);

  const workspace = projectGovernanceWorkspace(view, undefined, "en-US");
  assert.equal(workspace.orders[0]?.statusLabel, "Awaiting review");
  assert.equal(workspace.orders[0]?.holdLabel, "Paused");
  assert.doesNotMatch(workspace.orders[0]?.statusLabel ?? "", CJK);
  assert.doesNotMatch(workspace.orders[0]?.holdLabel ?? "", CJK);
});

test("T8-09：390px 抽屉宽度夹紧到视口内，且 App 两处右侧抽屉共用响应式尺寸", () => {
  assert.equal(WORKBENCH_LEFT_RAIL_WIDTH, 44);

  // 390 视口：默认 360 宽抽屉必须让出 44px 书签栏，右边界正好落在 390。
  const narrow = clampRightDrawerWidth(DEFAULT_PANEL_SIZES.rightDrawerWidth, 390);
  assert.equal(narrow, 390 - WORKBENCH_LEFT_RAIL_WIDTH);
  assert.ok(narrow + WORKBENCH_LEFT_RAIL_WIDTH <= 390);

  // 1440 / 1000 视口保持用户拖拽宽度，不受移动端夹紧影响。
  assert.equal(clampRightDrawerWidth(DEFAULT_PANEL_SIZES.rightDrawerWidth, 1440), 360);
  assert.equal(clampRightDrawerWidth(960, 1000), 956);

  const style = rightDrawerSizeStyle(DEFAULT_PANEL_SIZES.rightDrawerWidth);
  assert.equal(style.width, "min(360px, calc(100vw - 44px))");
  assert.equal(style.flexBasis, style.width);

  const app = readWorkbenchShellSources();
  const usages = app.match(/rightDrawerSizeStyle\((?:props\.)?panelSizes\.rightDrawerWidth\)/g) ?? [];
  assert.equal(usages.length, 2, "Inspector 与 AI/治理抽屉都必须使用 rightDrawerSizeStyle");

  const styles = readWorkbenchStylesBundle();
  assert.match(
    styles,
    /@media \(max-width: 640px\) \{[\s\S]*?\.right-drawer \{[\s\S]*?width: calc\(100vw - 44px\) !important;[\s\S]*?max-width: calc\(100vw - 44px\) !important;/,
    "640px 以下抽屉宽度/最大宽度必须扣除左侧 44px 书签栏",
  );
  assert.match(
    styles,
    /@media \(max-width: 900px\) \{[\s\S]*?\.right-drawer \{[\s\S]*?width: min\(400px, calc\(100vw - 44px\)\);/,
    "900px 以下抽屉宽度上限必须扣除左侧 44px 书签栏",
  );
});

test("T8-09：治理面板自身宽度约束与窄容器布局不回退", () => {
  const css = read("components/governance.css");
  assert.match(css, /\.gov-panel \{[\s\S]*?min-width: 0;[\s\S]*?max-width: 100%;[\s\S]*?overflow-x: hidden;/);
  assert.match(css, /\.gov-workspace \{[\s\S]*?min-width: 0;[\s\S]*?max-width: 100%;/);
  assert.match(css, /\.gov-column \{[\s\S]*?min-width: 0;[\s\S]*?max-width: 100%;/);
  assert.match(css, /@container \(max-width: 520px\) \{[\s\S]*?grid-template-columns: minmax\(0, 1fr\);[\s\S]*?overflow: auto;/);
  assert.match(css, /@container \(max-width: 380px\) \{/);
  assert.doesNotMatch(css, /(?:^|\n)\.gov-(?:panel|workspace|column)[^{]*\{[^}]*width: 4\d\dpx;/m);

  // 1440/1000/390 三视口的内部裁切回归：卡片、状态 chip、tabs 都必须可换行/收缩，
  // 不能再用固定 min-content 把内容顶出抽屉。
  assert.match(css, /\.gov-order-card \{[^}]*min-width: 0;[^}]*\}/);
  assert.match(css, /\.gov-order-title \{[^}]*flex-wrap: wrap;[^}]*\}/);
  assert.match(css, /\.gov-order-objective \{[^}]*overflow-wrap: anywhere;[^}]*\}/);
  assert.match(css, /\.gov-order-sub \{[^}]*overflow-wrap: anywhere;[^}]*word-break: break-all;[^}]*\}/);
  assert.match(css, /\.gov-detail-meta \.gov-chip\.count \{[^}]*white-space: normal;[^}]*overflow-wrap: anywhere;[^}]*\}/);
  assert.match(css, /\.gov-tabs \{[^}]*flex-wrap: wrap;[^}]*\}/);
  assert.match(css, /\.gov-tab \{[^}]*min-width: 0;[^}]*\}/);
  assert.doesNotMatch(css, /minmax\(176px/, "固定 176px 列宽会在 1000 抽屉内产生横向裁切");
  assert.doesNotMatch(css, /minmax\(230px/, "固定 230px 列宽会在 1000 抽屉内产生横向裁切");
  assert.match(
    css,
    /@media \(max-width: 1240px\) \{\s*\.gov-workspace \{ grid-template-columns: minmax\(0, \.8fr\) minmax\(0, 1fr\); \}/,
    "1000 视口必须使用可收缩列，而不是固定最小宽度",
  );
});

test("T8-05：验收状态只取 active 报告，Review 页提示由真实按钮状态推导", () => {
  const gov = readGovernanceUnitSources();
  assert.match(gov, /derivePendingGovernanceReviews\(state\.view\)/);
  assert.match(gov, /const bannerMessage =/);
  assert.match(gov, /governance-sign-receipt/);
  assert.match(gov, /order\.status !== "awaiting_review"/);
  assert.match(gov, /order\.activeReportId !== item\.report\.id/);
  assert.match(gov, /任务已验收，不能重复验收。/);
});
