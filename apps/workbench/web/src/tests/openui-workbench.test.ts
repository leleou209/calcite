import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildComparisonGateUi, buildVerdictChecklistUi } from "@calcite/openui";
import {
  canRenderUiArtifact,
  formatOpenUiFormSubmission,
  hasOpenUiFence,
  mapOpenUiActionToGateAnswer,
  toggleChecklistSelection,
  toggleChoiceGroupValue,
  toggleOptionCompareSelection,
  updateVerdictItemDecision,
} from "../components/openui/openui-renderer-logic.ts";
import { groupPartsIntoWaves } from "../lib/assistant-hud-logic.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_SRC = join(HERE, "..");

test("openui-renderer-logic: validates artifacts, updates verdict/option state, and maps gate actions", () => {
  const verdictUi = buildVerdictChecklistUi({
    title: "验收检查",
    items: [
      { id: "k1", criterion: "构建通过", status: "pass" },
      { id: "k2", criterion: "单测通过", status: "fail" },
    ],
  });
  assert.equal(canRenderUiArtifact(verdictUi).ok, true);
  assert.equal(canRenderUiArtifact({ format: "openui-v1", dsl: "root = Broken(((" }).ok, false);

  let state = updateVerdictItemDecision({}, "itemDecisions", "k2", { decision: "reject", note: "补齐用例" });
  state = updateVerdictItemDecision(state, "itemDecisions", "k1", { decision: "waive", note: "允许跳过" });

  const rejectMapped = mapOpenUiActionToGateAnswer({
    action: "reject",
    state,
  });
  assert.equal(rejectMapped.action, "reject");
  assert.ok(rejectMapped.reason?.includes("[k2] 补齐用例"));
  assert.equal(rejectMapped.itemDecisions?.k1?.decision, "waive");

  const cmpUi = buildComparisonGateUi({
    title: "方案对比",
    candidates: [
      { id: "a", label: "方案 A", summary: "快速" },
      { id: "b", label: "方案 B", summary: "稳健" },
    ],
  });
  assert.equal(canRenderUiArtifact(cmpUi).ok, true);

  let optState = toggleOptionCompareSelection({}, "selectedOption", "方案 B", false);
  assert.equal(optState.selectedOption, "方案 B");
  optState = toggleOptionCompareSelection({}, "selectedOption", "方案 A", true);
  optState = toggleOptionCompareSelection(optState, "selectedOption", "方案 B", true);
  assert.deepEqual(optState.selectedOption, ["方案 A", "方案 B"]);

  const routeMapped = mapOpenUiActionToGateAnswer({
    action: "route",
    value: "方案 B",
    state: { selectedOption: "方案 B", comment: "选稳健版" },
  });
  assert.equal(routeMapped.action, "route");
  assert.equal(routeMapped.route, "方案 B");
  assert.equal(routeMapped.comment, "选稳健版");
});

test("assistant-hud-logic: groupPartsIntoWaves preserves ui parts in timeline order", () => {
  const ui = buildComparisonGateUi({
    title: "候选方案",
    candidates: [{ id: "1", label: "A", summary: "x" }],
  });
  const segments = groupPartsIntoWaves([
    { type: "text", text: "分析结果如下：" },
    { type: "ui", artifact: ui },
    { type: "tool", callId: "t1", tool: "inspect_run_metrics", summary: "metrics" },
  ]);
  assert.equal(segments.length, 3);
  assert.equal(segments[0]?.type, "text");
  assert.equal(segments[1]?.type, "ui");
  assert.equal(segments[2]?.type, "tool_wave");
  assert.equal(hasOpenUiFence("text\n```openui\nroot = Badge(\"ok\")\n```"), true);
});

test("Wave 27.2 form logic: ChoiceGroup, Checklist, and natural-language submit_form formatting", () => {
  let st = toggleChoiceGroupValue({}, "scope", "quick", false);
  assert.equal(st.scope, "quick");
  st = toggleChoiceGroupValue(st, "tags", "a", true);
  st = toggleChoiceGroupValue(st, "tags", "b", true);
  assert.deepEqual(st.tags, ["a", "b"]);

  st = toggleChecklistSelection(st, "opts", "cache", ["cache", "parallel"]);
  assert.deepEqual(st.opts, ["parallel"]);
  st = toggleChecklistSelection(st, "opts", "retry", ["cache", "parallel"]);
  assert.deepEqual(st.opts, ["parallel", "retry"]);

  const formatted = formatOpenUiFormSubmission(
    { action: "submit_form", label: "按所选发起试跑", state: { scope: "quick", opts: ["parallel", "retry"], budget: 3 } },
    "zh-CN",
  );
  assert.ok(formatted.includes("已确认「按所选发起试跑」"));
  assert.ok(formatted.includes("- scope: quick"));
  assert.ok(formatted.includes("- opts: parallel、retry"));
  assert.equal(formatted.includes("{"), false, "Should not dump raw JSON into assistant composer");
});

test("static UI compliance: CalciteOpenUiRenderer, OpenUiExtraWidgets & openui.css obey Calcite visual & accessibility standards", () => {
  const rendererSrc = readFileSync(join(WEB_SRC, "components/openui/CalciteOpenUiRenderer.tsx"), "utf8");
  const extraSrc = readFileSync(join(WEB_SRC, "components/openui/OpenUiExtraWidgets.tsx"), "utf8");
  const cssSrc = readFileSync(join(WEB_SRC, "styles/openui.css"), "utf8");
  const combinedTsx = `${rendererSrc}\n${extraSrc}`;

  // 1. Zero native <select>
  assert.equal(/<select[\s>]/i.test(combinedTsx), false, "Must use CalciteSelect instead of native <select>");
  assert.ok(rendererSrc.includes("CalciteSelect"), "Select component must delegate to CalciteSelect");

  // 2. Zero hardcoded pure white/black in openui.css or renderer widgets
  assert.equal(/#(?:fff|ffffff|000|000000|f8fafc)\b/i.test(cssSrc), false, "openui.css must use semantic theme vars");
  assert.equal(/#(?:fff|ffffff|000|000000|f8fafc)\b/i.test(combinedTsx), false, "OpenUI widgets must use semantic theme vars");

  // 3. Zero banned raw symbol characters in JSX UI
  assert.equal(/[✓✕✎⚙✦⬡▸▾×＋▶]/.test(combinedTsx), false, "Must use UiIcon instead of raw unicode symbols");

  // 4. Replay banner present for read-only audit replay
  assert.ok(rendererSrc.includes('data-testid="openui-replay-banner"'));

  // 5. Visual polish regression guards: container query collapse, no grid vertical void, modern input styling
  assert.ok(cssSrc.includes("@container openui"), "openui.css must collapse multi-column grids in narrow drawers");
  assert.ok(cssSrc.includes("align-items: start;"), "openui-grid must align items to start to prevent vertical voids");
  assert.ok(cssSrc.includes(".openui-root .openui-input"), "openui.css must style .openui-input cleanly without raw browser borders");
  assert.ok(rendererSrc.includes("openui-input"), "CalciteOpenUiRenderer must apply .openui-input class to text/number fields");
});
