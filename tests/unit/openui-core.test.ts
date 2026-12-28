import test from "node:test";
import assert from "node:assert/strict";
import {
  buildComparisonGateUi,
  buildGovernanceApprovalUi,
  buildMetricsDashboardUi,
  buildOpenUiPromptGuide,
  buildVerdictChecklistUi,
  evaluateOpenUi,
  evaluateUiArtifact,
  extractOpenUiSegments,
  OPENUI_MAX_DEPTH,
  OPENUI_MAX_NODES,
  OPENUI_MAX_SOURCE_BYTES,
  parseOpenUi,
  summarizeUiArtifact,
} from "@calcite/openui";

test("parseOpenUi & evaluateOpenUi: resolves top-down line references and $data/$state bindings", () => {
  const dsl = `
root = Stack([header, kpis, actions], { gap: "md" })
header = Section("运行体检", $data.subtitle, { badge: "OK", tone: "success" })
kpis = MetricRow([
  Metric("耗时", $data.metrics[0].value, { delta: "-12%" }),
  Metric("筛选", $state.filter)
])
actions = ActionBar([
  Button("确认", { action: "approve", variant: "primary" })
])
`;
  const res = evaluateOpenUi(dsl, {
    dataBindings: {
      subtitle: "最近一次运行",
      metrics: [{ value: "1.2s" }],
    },
    state: { filter: "all" },
  });

  assert.equal(res.diagnostics.length, 0);
  assert.ok(res.root);
  assert.equal(res.root.component, "Stack");
  assert.equal(res.root.props.gap, "md");
  assert.equal(res.root.children.length, 3);
  assert.equal(res.root.children[0]?.component, "Section");
  assert.equal(res.root.children[0]?.props.title, "运行体检");
  assert.equal(res.root.children[0]?.props.subtitle, "最近一次运行");

  const kpis = res.root.children[1]!;
  assert.equal(kpis.component, "MetricRow");
  assert.equal(kpis.children[0]?.props.value, "1.2s");
  assert.equal(kpis.children[1]?.props.value, "all");
});

test("parseOpenUi streaming mode: tolerates incomplete trailing lines and forward refs", () => {
  const partialDsl = `
root = Stack([header, kpis])
header = Section("流式加载中")
kpis = MetricRow([Metric("耗时", "1.
`;
  const res = evaluateOpenUi(partialDsl, { streaming: true });
  assert.equal(res.streaming, true);
  assert.equal(res.diagnostics.length, 0);
  assert.ok(res.root);
  assert.equal(res.root.children[0]?.component, "Section");
  assert.equal(res.root.children[1]?.component, "Pending");
  assert.equal(res.root.children[1]?.props.refName, "kpis");
});

test("evaluateOpenUi security guardrails: blocks prototype traversal, cycles, unknown components, and size limits", () => {
  // 1. Prototype traversal
  const protoRes = evaluateOpenUi(`root = Metric("x", $data.__proto__.polluted)`, {
    dataBindings: { ok: 1 },
  });
  assert.ok(protoRes.diagnostics.some((d) => d.code === "FORBIDDEN_PATH"));
  assert.equal(protoRes.root?.props.value, undefined);

  // 2. Cycle detection
  const cycleRes = evaluateOpenUi(`
root = Stack([a])
a = Stack([b])
b = Stack([a])
`);
  assert.ok(cycleRes.diagnostics.some((d) => d.code === "CYCLE_DETECTED"));

  // 3. Unknown component whitelist enforcement
  const unknownRes = evaluateOpenUi(`root = Stack([EvilScript("alert(1)")])`);
  assert.ok(unknownRes.diagnostics.some((d) => d.code === "UNKNOWN_COMPONENT"));
  assert.equal(unknownRes.root?.children[0]?.component, "Unknown");
  assert.equal(unknownRes.root?.children[0]?.rawComponent, "EvilScript");

  // 4. Size limit
  const huge = "a".repeat(OPENUI_MAX_SOURCE_BYTES + 10);
  const sizeRes = parseOpenUi(huge);
  assert.ok(sizeRes.diagnostics.some((d) => d.code === "SIZE_LIMIT"));

  // 5. Depth limit
  let nested = `Badge("leaf")`;
  for (let i = 0; i < OPENUI_MAX_DEPTH + 4; i += 1) {
    nested = `Stack([${nested}])`;
  }
  const depthRes = evaluateOpenUi(`root = ${nested}`);
  assert.ok(depthRes.diagnostics.some((d) => d.code === "DEPTH_LIMIT"));

  // 6. Node count limit
  const many = Array.from({ length: OPENUI_MAX_NODES + 10 }, (_, i) => `Badge("${i}")`).join(", ");
  const limitRes = evaluateOpenUi(`root = Stack([${many}])`);
  assert.ok(limitRes.diagnostics.some((d) => d.code === "NODE_LIMIT"));
});

test("extractOpenUiSegments: splits markdown and openui blocks including unclosed streaming tail", () => {
  const md = [
    "先看本次分析结论：",
    "",
    "```openui",
    'root = Section("汇总")',
    "```",
    "",
    "再看流式渲染中的面板：",
    "```openui",
    'root = Stack([a])',
    'a = Metric("状态", "running")',
  ].join("\n");

  const segs = extractOpenUiSegments(md);
  assert.equal(segs.length, 4);
  assert.equal(segs[0]?.kind, "markdown");
  assert.equal(segs[1]?.kind, "openui");
  if (segs[1]?.kind === "openui") assert.equal(segs[1].closed, true);
  assert.equal(segs[2]?.kind, "markdown");
  assert.equal(segs[3]?.kind, "openui");
  if (segs[3]?.kind === "openui") assert.equal(segs[3].closed, false);
});

test("deterministic builders produce valid zero-diagnostic artifacts with $data bindings", () => {
  const cmp = buildComparisonGateUi({
    title: "选优对比",
    candidates: [
      { id: "a", label: "方案 A", summary: "更轻量", content: "A content" },
      { id: "b", label: "方案 B", summary: "更完备", content: "B content" },
    ],
  });
  const cmpEval = evaluateUiArtifact(cmp);
  assert.equal(cmpEval.diagnostics.length, 0);
  assert.equal(cmpEval.root?.component, "Stack");
  assert.ok(summarizeUiArtifact(cmp).includes("选优对比"));

  const verdict = buildVerdictChecklistUi({
    title: "验收核查",
    items: [
      { id: "c1", criterion: "类型检查 0 错", status: "pass", evidence: "tsc --noEmit" },
      { id: "c2", criterion: "性能 < 50ms", status: "fail", evidence: "p95=82ms" },
    ],
  });
  const verdictEval = evaluateUiArtifact(verdict);
  assert.equal(verdictEval.diagnostics.length, 0);
  assert.equal((verdict.interactionState?.itemDecisions as Record<string, { decision: string }>).c2?.decision, "reject");

  const metrics = buildMetricsDashboardUi({
    title: "效率体检",
    metrics: [{ label: "总耗时", value: "2.4s" }],
    bars: [{ label: "worker_1", value: 1400 }],
    rows: [{ node: "worker_1", ms: 1400 }],
  });
  assert.equal(evaluateUiArtifact(metrics).diagnostics.length, 0);

  const gov = buildGovernanceApprovalUi({
    title: "扩编申请",
    requestId: "req-1",
    requester: "cmd-alpha",
    summary: "新增 2 个只读分析工位",
    budgetUsedUsd: 1.2,
    budgetCapUsd: 5,
    impacts: [{ scope: "chamber_1", action: "新增节点", risk: "low" }],
  });
  assert.equal(evaluateUiArtifact(gov).diagnostics.length, 0);

  const prompt = buildOpenUiPromptGuide({ components: ["Stack", "Metric", "DataTable"], dataKeys: ["metrics"] });
  assert.ok(prompt.includes("Stack("));
  assert.ok(prompt.includes("Available $data keys: metrics"));
});

test("Wave 27.2 extended 10 components evaluate cleanly and assistant prompt groups by intent with scoped actions", () => {
  const dsl = `
root = Stack([kv, div, steps, code, tags, acc, line, choice, chk, slider])
kv = KeyValue([{ label: "模型", value: "gpt-5", copyable: true }], { cols: 2, title: "运行配置" })
div = Divider("执行与趋势")
steps = Steps([{ title: "检图", status: "done" }, { title: "试跑", status: "active", detail: "待确认" }])
code = CodeBlock("pnpm test", { lang: "bash", title: "验证命令", maxLines: 5 })
tags = TagList(["runtime", { text: "v2", tone: "success" }], { label: "标签" })
acc = Accordion([{ id: "a1", title: "详细日志", badge: "2 行", content: "ok", defaultOpen: true }])
line = LineChart([{ label: "R1", value: 1200 }, { label: "R2", value: 850 }], { title: "耗时走势", unit: "ms" })
choice = ChoiceGroup("试跑范围", "scope", [{ value: "quick", label: "快速" }, { value: "full", label: "全量" }], { defaultValue: "quick" })
chk = Checklist([{ id: "opt1", label: "开启缓存", checked: true }], { stateKey: "opts", title: "优化项" })
slider = Slider("预算上限", "budget", { min: 1, max: 10, step: 1, unit: "USD", defaultValue: 3 })
`;
  const res = evaluateOpenUi(dsl);
  assert.equal(res.diagnostics.length, 0);
  assert.equal(res.root?.children.length, 10);
  assert.equal(res.root?.children[0]?.component, "KeyValue");
  assert.equal(res.root?.children[1]?.component, "Divider");
  assert.equal(res.root?.children[2]?.component, "Steps");
  assert.equal(res.root?.children[3]?.component, "CodeBlock");
  assert.equal(res.root?.children[4]?.component, "TagList");
  assert.equal(res.root?.children[5]?.component, "Accordion");
  assert.equal(res.root?.children[6]?.component, "LineChart");
  assert.equal(res.root?.children[7]?.component, "ChoiceGroup");
  assert.equal(res.root?.children[8]?.component, "Checklist");
  assert.equal(res.root?.children[9]?.component, "Slider");

  const assistantPrompt = buildOpenUiPromptGuide({ surface: "assistant", includeMediaHint: false });
  assert.ok(assistantPrompt.includes("[Layout & Folding"));
  assert.ok(assistantPrompt.includes("[Structured Display"));
  assert.ok(assistantPrompt.includes("[Metrics, Charts & Diff"));
  assert.ok(assistantPrompt.includes("[Human Decisions & Forms"));
  assert.ok(assistantPrompt.includes('action: "submit_form"|"prompt"|"open_node"'));
  assert.equal(assistantPrompt.includes("MediaPreview("), false);
  assert.ok(assistantPrompt.includes("Accordion("));
  assert.ok(assistantPrompt.includes("LineChart("));
});
