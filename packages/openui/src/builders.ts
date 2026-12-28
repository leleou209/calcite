/**
 * @calcite/openui —— 确定性零幻觉视图构建器。
 *
 * 供 Daemon / GateExecutor / CompareJudgeExecutor / Governance / Assistant 工具调用：
 * 所有事实数据一律通过 `dataBindings`（`$data.*`）直注，DSL 本身只声明视图拓扑，
 * 保证数字、候选内容、证据留痕与预算数据 100% 来自系统真源。
 */
import type { CalciteUiArtifact } from "./types.ts";

export interface CompareOptionInput {
  id: string;
  label: string;
  summary: string;
  content?: string;
  badge?: string;
  metrics?: Array<{ label: string; value: string }>;
}

/** 构建多路候选对比择优闸门视图（CompareJudgeExecutor / 选优型 Gate）。 */
export function buildComparisonGateUi(input: {
  title: string;
  subtitle?: string;
  candidates: CompareOptionInput[];
  multiple?: boolean;
  rejectLabel?: string;
  approveLabel?: string;
}): CalciteUiArtifact {
  const rejectLabel = input.rejectLabel ?? "全部打回重做";
  const approveLabel = input.approveLabel ?? "采纳所选方案并继续";
  const dsl = [
    `root = Stack([header, picker, note, actions], { gap: "md" })`,
    `header = Section($data.title, $data.subtitle, { badge: $data.countBadge, tone: "info" })`,
    `picker = OptionCompare($data.candidates, { stateKey: "selectedOption", multiple: ${Boolean(input.multiple)} })`,
    `note = TextInput("补充意见 / 打回理由（可选）", "comment", { placeholder: "填写采纳说明或具体打回修改建议…", multiline: true })`,
    `actions = ActionBar([`,
    `  Button(${JSON.stringify(rejectLabel)}, { action: "reject", variant: "danger" }),`,
    `  Button(${JSON.stringify(approveLabel)}, { action: "route", value: $state.selectedOption, variant: "primary" })`,
    `])`,
  ].join("\n");

  const defaultSelected = input.candidates[0]?.label ?? input.candidates[0]?.id ?? "";

  return {
    format: "openui-v1",
    dsl,
    dataBindings: {
      title: input.title,
      subtitle: input.subtitle ?? "对比各路候选产出后选择胜出方案，或附理由打回重做。",
      countBadge: `${input.candidates.length} 个候选`,
      candidates: input.candidates,
    },
    interactionState: {
      selectedOption: input.multiple ? (defaultSelected ? [defaultSelected] : []) : defaultSelected,
      comment: "",
    },
    summaryText: `${input.title}（${input.candidates.length} 个候选方案待择优）`,
    meta: {
      title: input.title,
      kind: "gate",
      generatedAt: Date.now(),
    },
  };
}

export interface VerdictCriterionInput {
  id: string;
  criterion: string;
  status?: "pass" | "fail" | "unknown";
  evidence?: string;
  detail?: string;
}

/** 构建证据对齐的局部裁决清单视图（Judge / 验收复核）。 */
export function buildVerdictChecklistUi(input: {
  title: string;
  subtitle?: string;
  items: VerdictCriterionInput[];
  allowPartial?: boolean;
}): CalciteUiArtifact {
  const passCount = input.items.filter((i) => i.status === "pass").length;
  const failCount = input.items.filter((i) => i.status === "fail").length;

  const dsl = [
    `root = Stack([header, kpis, checklist, note, actions], { gap: "md" })`,
    `header = Section($data.title, $data.subtitle, { badge: $data.badge, tone: $data.tone })`,
    `kpis = MetricRow([`,
    `  Metric("验收总数", $data.totalCount),`,
    `  Metric("自动通过", $data.passCount, { tone: "success" }),`,
    `  Metric("待人工复核/未通过", $data.failCount, { tone: $data.failTone })`,
    `])`,
    `checklist = VerdictList($data.items, { stateKey: "itemDecisions", allowPartial: ${input.allowPartial !== false} })`,
    `note = TextInput("裁决总评 / 定向返工说明", "comment", { placeholder: "补充给上游节点的精准返工指令…", multiline: true })`,
    `actions = ActionBar([`,
    `  Button("按标记定向打回", { action: "reject", variant: "danger" }),`,
    `  Button("按当前裁决放行", { action: "approve", variant: "primary" })`,
    `])`,
  ].join("\n");

  const initialDecisions: Record<string, { decision: "approve" | "waive" | "reject"; note?: string }> = {};
  for (const item of input.items) {
    initialDecisions[item.id] = {
      decision: item.status === "fail" ? "reject" : "approve",
    };
  }

  return {
    format: "openui-v1",
    dsl,
    dataBindings: {
      title: input.title,
      subtitle: input.subtitle ?? "每条标准已关联真实工具/测试留痕，可逐条通过、豁免或定向打回。",
      badge: `${passCount}/${input.items.length} 通过`,
      tone: failCount > 0 ? "warn" : "success",
      totalCount: input.items.length,
      passCount,
      failCount,
      failTone: failCount > 0 ? "danger" : "neutral",
      items: input.items,
    },
    interactionState: {
      itemDecisions: initialDecisions,
      comment: "",
    },
    summaryText: `${input.title}（${passCount}/${input.items.length} 项通过）`,
    meta: {
      title: input.title,
      kind: "judge",
      generatedAt: Date.now(),
    },
  };
}

export interface MetricItemInput {
  label: string;
  value: string | number;
  delta?: string;
  hint?: string;
  tone?: "neutral" | "success" | "warn" | "danger";
}

export interface BarChartItemInput {
  label: string;
  value: number;
  tone?: "neutral" | "info" | "success" | "warn" | "danger";
}

/** 构建运行效率体检 / 对比仪表盘视图。 */
export function buildMetricsDashboardUi(input: {
  title: string;
  subtitle?: string;
  metrics: MetricItemInput[];
  bars?: BarChartItemInput[];
  barTitle?: string;
  barUnit?: string;
  rows?: Array<Record<string, unknown>>;
  columns?: Array<{ key: string; label: string }>;
}): CalciteUiArtifact {
  const parts = ["header", "kpis"];
  const lines = [
    `header = Section($data.title, $data.subtitle, { tone: "info" })`,
    `kpis = MetricRow([${input.metrics
      .map((_, i) => `Metric($data.metrics[${i}].label, $data.metrics[${i}].value, { delta: $data.metrics[${i}].delta, hint: $data.metrics[${i}].hint, tone: $data.metrics[${i}].tone })`)
      .join(", ")}])`,
  ];

  if (input.bars && input.bars.length > 0) {
    parts.push("chart");
    lines.push(`chart = BarChart($data.bars, { title: $data.barTitle, unit: $data.barUnit })`);
  }
  if (input.rows && input.rows.length > 0) {
    parts.push("table");
    lines.push(`table = DataTable($data.rows, { columns: $data.columns, sortable: true, filterable: true })`);
  }

  const dsl = [`root = Stack([${parts.join(", ")}], { gap: "md" })`, ...lines].join("\n");

  return {
    format: "openui-v1",
    dsl,
    dataBindings: {
      title: input.title,
      subtitle: input.subtitle ?? "",
      metrics: input.metrics,
      bars: input.bars ?? [],
      barTitle: input.barTitle ?? "耗时分布",
      barUnit: input.barUnit ?? "ms",
      rows: input.rows ?? [],
      columns: input.columns,
    },
    summaryText: `${input.title} · ${input.metrics.map((m) => `${m.label}=${m.value}`).join(" / ")}`,
    meta: {
      title: input.title,
      kind: "assistant",
      generatedAt: Date.now(),
    },
  };
}

/** 构建监督扩散治理审批单视图（预算进度 + 影响面摘要 + 决策按钮）。 */
export function buildGovernanceApprovalUi(input: {
  title: string;
  requestId: string;
  requester: string;
  summary: string;
  budgetUsedUsd?: number;
  budgetCapUsd?: number;
  impacts: Array<{ scope: string; action: string; risk: string }>;
}): CalciteUiArtifact {
  const hasBudget = typeof input.budgetUsedUsd === "number" && typeof input.budgetCapUsd === "number" && input.budgetCapUsd > 0;
  const parts = ["header", ...(hasBudget ? ["budget"] : []), "impacts", "note", "actions"];
  const lines = [
    `root = Stack([${parts.join(", ")}], { gap: "md" })`,
    `header = Section($data.title, $data.summary, { badge: $data.requester, tone: "warn" })`,
  ];
  if (hasBudget) {
    lines.push(`budget = ProgressBar("预算消耗", $data.budgetUsedUsd, $data.budgetCapUsd, { unit: "USD", tone: $data.budgetTone })`);
  }
  lines.push(
    `impacts = DataTable($data.impacts, { columns: [{ key: "scope", label: "影响范围" }, { key: "action", label: "拟执行变更" }, { key: "risk", label: "风险等级" }] })`,
    `note = TextInput("审批备注 / 限制条件", "comment", { placeholder: "可选：附加审批意见或拒绝原因…", multiline: true })`,
    `actions = ActionBar([`,
    `  Button("拒绝申请", { action: "reject", value: $data.requestId, variant: "danger" }),`,
    `  Button("批准放行", { action: "approve", value: $data.requestId, variant: "primary" })`,
    `])`,
  );

  const ratio = hasBudget ? (input.budgetUsedUsd! / input.budgetCapUsd!) : 0;

  return {
    format: "openui-v1",
    dsl: lines.join("\n"),
    dataBindings: {
      title: input.title,
      requestId: input.requestId,
      requester: input.requester,
      summary: input.summary,
      budgetUsedUsd: input.budgetUsedUsd ?? 0,
      budgetCapUsd: input.budgetCapUsd ?? 0,
      budgetTone: ratio >= 0.85 ? "danger" : ratio >= 0.6 ? "warn" : "success",
      impacts: input.impacts,
    },
    interactionState: { comment: "" },
    summaryText: `治理审批 · ${input.title}（${input.requester}）`,
    meta: {
      title: input.title,
      kind: "governance",
      generatedAt: Date.now(),
    },
  };
}

export interface RunDiagnosticsNodeRowInput {
  nodeUid: string;
  status?: string;
  verdict?: string;
  route?: string;
  error?: string;
  costUsd?: number;
  durationMs?: number;
  outputExcerpt?: string;
  attachments?: Array<{ uri?: string; name?: string; mimeType?: string; kind?: string }>;
}

export interface RunDiagnosticsUiInput {
  hasRun?: boolean;
  graphId?: string;
  runId?: string | null;
  threadId?: string;
  status?: string;
  totalCostUsd?: number;
  totalDurationMs?: number;
  parallelSpeedup?: number;
  cacheReadRatio?: number;
  rejectRounds?: number;
  nodeCount?: number;
  failedNodes?: string[];
  nodes?: RunDiagnosticsNodeRowInput[];
  topSlowestNodes?: Array<{
    nodeUid: string;
    durationMs?: number;
    costUsd?: number;
    status?: string;
  }>;
  metrics?: {
    totalDurationMs?: number;
    parallelSpeedup?: number;
    cacheReadRatio?: number;
    rejectRounds?: number;
    topSlowest?: Array<{ nodeUid: string; durationMs?: number; costUsd?: number; status?: string }>;
  };
  blackboard?: Record<string, unknown>;
  acceptance?: {
    declaredCount?: number;
    passedCount?: number;
    failed?: string[];
    unverifiable?: string[];
  };
  hints?: string[];
  /** 兼容 `run_and_diagnose` 包装结构（内部嵌套 diagnostics 包）。 */
  diagnostics?: RunDiagnosticsUiInput;
  /** 可选推荐节点参数修复（点击前须经确认门控）。 */
  suggestedNodePatch?: {
    nodeUid: string;
    patch: Record<string, unknown>;
    label?: string;
    summary?: string;
  };
}

function fmtUsd(value: number | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "$0.0000";
  return `$${value.toFixed(4)}`;
}

function fmtDuration(ms: number | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function fmtPct(ratio: number | undefined): string {
  if (typeof ratio !== "number" || !Number.isFinite(ratio)) return "—";
  return `${Math.round(Math.max(0, Math.min(1, ratio)) * 100)}%`;
}

function statusToneOf(status: string): "success" | "danger" | "warn" | "info" | "neutral" {
  const s = status.toLowerCase();
  if (s === "completed" || s === "succeeded" || s === "passed") return "success";
  if (s === "failed" || s === "error") return "danger";
  if (s === "waiting" || s === "paused" || s === "cancelled" || s === "timed_out") return "warn";
  if (s === "running") return "info";
  return "neutral";
}

/**
 * Wave C (AI-4)：构建零幻觉运行诊断 / 效率体检 `CalciteUiArtifact` 卡片。
 * 兼容 `inspect_run_bundle`、`run_and_diagnose` 与 `inspect_run_metrics` 返回结构。
 * 所有数字与节点明细均走 `$data.*` 绑定，组件严格限定在白名单目录内。
 */
export function buildRunDiagnosticsUiArtifact(rawInput: RunDiagnosticsUiInput): CalciteUiArtifact {
  const bundle: RunDiagnosticsUiInput =
    rawInput.diagnostics && typeof rawInput.diagnostics === "object"
      ? {
          ...rawInput.diagnostics,
          runId: rawInput.diagnostics.runId ?? rawInput.runId,
          status: rawInput.diagnostics.status ?? rawInput.status,
          graphId: rawInput.diagnostics.graphId ?? rawInput.graphId,
        }
      : rawInput;

  const runId = typeof bundle.runId === "string" && bundle.runId.trim() ? bundle.runId.trim() : "latest";
  const status = typeof bundle.status === "string" && bundle.status.trim() ? bundle.status.trim() : "unknown";
  const failedNodes = Array.isArray(bundle.failedNodes) ? bundle.failedNodes.filter((u) => typeof u === "string") : [];
  const rawNodes = Array.isArray(bundle.nodes) ? bundle.nodes : [];
  const slowestSource = Array.isArray(bundle.topSlowestNodes)
    ? bundle.topSlowestNodes
    : Array.isArray(bundle.metrics?.topSlowest)
      ? bundle.metrics!.topSlowest!
      : [];

  const durationMs =
    typeof bundle.metrics?.totalDurationMs === "number"
      ? bundle.metrics.totalDurationMs
      : typeof bundle.totalDurationMs === "number"
        ? bundle.totalDurationMs
        : undefined;
  const cacheRatio =
    typeof bundle.metrics?.cacheReadRatio === "number"
      ? bundle.metrics.cacheReadRatio
      : typeof bundle.cacheReadRatio === "number"
        ? bundle.cacheReadRatio
        : undefined;
  const totalCostUsd =
    typeof bundle.totalCostUsd === "number"
      ? bundle.totalCostUsd
      : rawNodes.reduce((sum, n) => sum + (typeof n.costUsd === "number" ? n.costUsd : 0), 0);
  const nodeCount =
    typeof bundle.nodeCount === "number" && bundle.nodeCount > 0
      ? bundle.nodeCount
      : rawNodes.length > 0
        ? rawNodes.length
        : slowestSource.length;

  const nodeRows =
    rawNodes.length > 0
      ? rawNodes.slice(0, 24).map((n) => ({
          nodeUid: n.nodeUid,
          status: n.status ?? "unknown",
          verdict: n.verdict ?? n.route ?? "—",
          cost: typeof n.costUsd === "number" ? fmtUsd(n.costUsd) : "—",
          detail: n.error
            ? n.error.slice(0, 120)
            : n.outputExcerpt
              ? n.outputExcerpt.replace(/\s+/g, " ").slice(0, 100)
              : "—",
        }))
      : slowestSource.slice(0, 12).map((s) => ({
          nodeUid: s.nodeUid,
          status: s.status ?? "ok",
          verdict: fmtDuration(s.durationMs),
          cost: typeof s.costUsd === "number" ? fmtUsd(s.costUsd) : "—",
          detail: "关键路径热点",
        }));

  const nodeColumns =
    rawNodes.length > 0
      ? [
          { key: "nodeUid", label: "节点" },
          { key: "status", label: "状态" },
          { key: "verdict", label: "判定/路由" },
          { key: "cost", label: "费用" },
          { key: "detail", label: "报错 / 产出摘录" },
        ]
      : [
          { key: "nodeUid", label: "节点" },
          { key: "status", label: "状态" },
          { key: "verdict", label: "耗时" },
          { key: "cost", label: "费用" },
          { key: "detail", label: "说明" },
        ];

  let firstArtifact: { uri: string; nodeUid?: string; mimeType?: string } | undefined;
  for (const n of rawNodes) {
    if (!Array.isArray(n.attachments)) continue;
    for (const att of n.attachments) {
      if (att && typeof att.uri === "string" && att.uri.trim()) {
        firstArtifact = {
          uri: att.uri.trim(),
          nodeUid: n.nodeUid,
          ...(typeof att.mimeType === "string" ? { mimeType: att.mimeType } : {}),
        };
        break;
      }
    }
    if (firstArtifact) break;
  }

  const firstFailedNodeUid = failedNodes[0] ?? rawNodes.find((n) => n.status === "failed")?.nodeUid ?? slowestSource[0]?.nodeUid;
  const hasBlackboard = Boolean(bundle.blackboard && Object.keys(bundle.blackboard).length > 0);
  const noteLines: string[] = [];
  if (failedNodes.length > 0) {
    noteLines.push(`- 失败/打回节点：${failedNodes.map((u) => `\`${u}\``).join(", ")}`);
  }
  if (bundle.acceptance && Array.isArray(bundle.acceptance.failed) && bundle.acceptance.failed.length > 0) {
    noteLines.push(`- 未通过验收：${bundle.acceptance.failed.slice(0, 4).join("；")}`);
  }
  if (Array.isArray(bundle.hints)) {
    for (const h of bundle.hints.slice(0, 5)) {
      if (typeof h === "string" && h.trim()) noteLines.push(`- ${h.trim()}`);
    }
  }
  const hasNotes = noteLines.length > 0;
  const hasTable = nodeRows.length > 0;
  const hasPatch = Boolean(bundle.suggestedNodePatch?.nodeUid);

  const badgeRefs = ["statusBadge", ...(failedNodes.length > 0 ? ["failBadge"] : [])];
  const cardChildren = ["badges", "kpis"];
  const rootChildren = ["headerCard", ...(hasTable ? ["table"] : []), ...(hasNotes ? ["notes"] : []), "actions"];
  const actionButtons: string[] = [];
  if (firstFailedNodeUid) {
    actionButtons.push(`Button("定位节点", { action: "open_node", value: $data.focusNodeUid, variant: "primary" })`);
  }
  if (firstArtifact) {
    actionButtons.push(`Button("打开产物", { action: "open_artifact", value: $data.artifactAction, variant: "ghost" })`);
  }
  if (hasBlackboard) {
    actionButtons.push(`Button("查看黑板", { action: "open_blackboard", value: $data.blackboardAction, variant: "ghost" })`);
  }
  if (hasPatch) {
    actionButtons.push(
      `Button($data.patchButtonLabel, { action: "apply_node_params", value: $data.patchAction, variant: "primary", requiresConfirmation: true })`,
    );
  }
  actionButtons.push(
    `Button("小额重跑验证", { action: "run_trial", value: $data.runTrialAction, variant: "ghost", requiresConfirmation: true })`,
  );

  const dslLines = [
    `root = Stack([${rootChildren.join(", ")}], { gap: "md" })`,
    `headerCard = Card($data.title, [${cardChildren.join(", ")}], { subtitle: $data.subtitle, tone: $data.cardTone })`,
    `badges = Stack([${badgeRefs.join(", ")}], { direction: "horizontal", gap: "sm" })`,
    `statusBadge = Badge($data.statusLabel, { tone: $data.statusTone })`,
    ...(failedNodes.length > 0 ? [`failBadge = Badge($data.failLabel, { tone: "danger" })`] : []),
    `kpis = MetricRow([`,
    `  Metric("节点概况", $data.nodeSummaryLabel, { tone: $data.nodeTone }),`,
    `  Metric("总耗时", $data.durationLabel),`,
    `  Metric("总费用", $data.costLabel),`,
    `  Metric("缓存命中", $data.cacheLabel)`,
    `])`,
    ...(hasTable ? [`table = DataTable($data.nodeRows, { columns: $data.nodeColumns, sortable: true, filterable: true })`] : []),
    ...(hasNotes ? [`notes = Markdown($data.notesMarkdown, { compact: true })`] : []),
    `actions = ActionBar([${actionButtons.join(", ")}])`,
  ];

  const statusTone = statusToneOf(status);
  const title = `运行诊断 · ${runId}`;
  const subtitle = [bundle.graphId ? `图 ${bundle.graphId}` : "", bundle.threadId ? `thread=${bundle.threadId}` : ""]
    .filter(Boolean)
    .join(" · ");

  return {
    format: "openui-v1",
    dsl: dslLines.join("\n"),
    dataBindings: {
      title,
      subtitle: subtitle || "系统直出诊断事实卡（零转抄）",
      cardTone: failedNodes.length > 0 ? "danger" : statusTone,
      statusLabel: `状态: ${status}`,
      statusTone,
      failLabel: `${failedNodes.length} 个失败/打回`,
      nodeSummaryLabel: failedNodes.length > 0 ? `${nodeCount} 节点 (${failedNodes.length} 异常)` : `${nodeCount} 节点正常`,
      nodeTone: failedNodes.length > 0 ? "danger" : "success",
      durationLabel: fmtDuration(durationMs),
      costLabel: fmtUsd(totalCostUsd),
      cacheLabel: fmtPct(cacheRatio),
      nodeRows,
      nodeColumns,
      notesMarkdown: noteLines.join("\n"),
      focusNodeUid: firstFailedNodeUid ?? "",
      artifactAction: firstArtifact
        ? { uri: firstArtifact.uri, runId, ...(firstArtifact.nodeUid ? { nodeUid: firstArtifact.nodeUid } : {}), ...(firstArtifact.mimeType ? { mimeType: firstArtifact.mimeType } : {}) }
        : null,
      blackboardAction: {
        ...(bundle.threadId ? { threadId: bundle.threadId } : {}),
        ...(bundle.blackboard ? { key: Object.keys(bundle.blackboard)[0] } : {}),
      },
      patchButtonLabel: bundle.suggestedNodePatch?.label ?? "应用推荐参数",
      patchAction: bundle.suggestedNodePatch
        ? {
            nodeUid: bundle.suggestedNodePatch.nodeUid,
            patch: bundle.suggestedNodePatch.patch,
            ...(bundle.suggestedNodePatch.summary ? { summary: bundle.suggestedNodePatch.summary } : {}),
          }
        : null,
      runTrialAction: {
        ...(bundle.graphId ? { graphId: bundle.graphId } : {}),
        ...(firstFailedNodeUid ? { focusNodeUid: firstFailedNodeUid } : {}),
        budgetUsd: 1,
      },
    },
    summaryText: `${title} · ${status} · ${nodeCount} 节点 / ${failedNodes.length} 失败 · ${fmtUsd(totalCostUsd)}`,
    meta: {
      title,
      kind: "assistant",
      generatedAt: Date.now(),
    },
  };
}

export interface RunCompareNodeRowInput {
  nodeUid: string;
  statusA?: string | null;
  statusB?: string | null;
  verdictA?: string | null;
  verdictB?: string | null;
  costUsdA?: number;
  costUsdB?: number;
  costDeltaUsd?: number;
  changed?: boolean;
}

export interface RunCompareUiInput {
  graphId?: string;
  runIdA: string;
  runIdB: string;
  statusA?: string;
  statusB?: string;
  totalCostUsdA?: number;
  totalCostUsdB?: number;
  costDeltaUsd?: number;
  durationMsA?: number;
  durationMsB?: number;
  durationDeltaMs?: number;
  artifactCountA?: number;
  artifactCountB?: number;
  artifactCountDelta?: number;
  changedNodeCount?: number;
  acceptanceChanged?: boolean;
  acceptanceA?: { declaredCount?: number; passedCount?: number; failedCount?: number; allPassed?: boolean };
  acceptanceB?: { declaredCount?: number; passedCount?: number; failedCount?: number; allPassed?: boolean };
  nodes?: RunCompareNodeRowInput[];
}

function fmtSignedUsd(delta: number | undefined): string {
  if (typeof delta !== "number" || !Number.isFinite(delta)) return "$0.0000";
  const sign = delta > 0 ? "+" : delta < 0 ? "-" : "";
  return `${sign}$${Math.abs(delta).toFixed(4)}`;
}

function fmtSignedDuration(deltaMs: number | undefined): string {
  if (typeof deltaMs !== "number" || !Number.isFinite(deltaMs)) return "0ms";
  const sign = deltaMs > 0 ? "+" : deltaMs < 0 ? "-" : "";
  return `${sign}${fmtDuration(Math.abs(deltaMs))}`;
}

/**
 * Wave C (AI-4)：构建零幻觉双运行对比 `CalciteUiArtifact` 卡片（`compare_runs`）。
 */
export function buildRunCompareUiArtifact(cmp: RunCompareUiInput): CalciteUiArtifact {
  const nodes = Array.isArray(cmp.nodes) ? cmp.nodes : [];
  const changedCount =
    typeof cmp.changedNodeCount === "number"
      ? cmp.changedNodeCount
      : nodes.filter((n) => n.changed).length;
  const firstChangedUid = nodes.find((n) => n.changed)?.nodeUid ?? nodes[0]?.nodeUid;
  const costDelta = typeof cmp.costDeltaUsd === "number" ? cmp.costDeltaUsd : 0;
  const durationDelta = typeof cmp.durationDeltaMs === "number" ? cmp.durationDeltaMs : 0;
  const artifactDelta = typeof cmp.artifactCountDelta === "number" ? cmp.artifactCountDelta : 0;

  const diffRows = nodes.slice(0, 30).map((n) => ({
    nodeUid: n.nodeUid,
    status: `${n.statusA ?? "—"} → ${n.statusB ?? "—"}`,
    verdict: `${n.verdictA ?? "—"} → ${n.verdictB ?? "—"}`,
    costDelta: fmtSignedUsd(n.costDeltaUsd),
    changed: n.changed ? "变化" : "一致",
  }));
  const diffColumns = [
    { key: "nodeUid", label: "节点" },
    { key: "status", label: "状态 (A → B)" },
    { key: "verdict", label: "判定 (A → B)" },
    { key: "costDelta", label: "费用差" },
    { key: "changed", label: "差异" },
  ];

  const noteLines: string[] = [];
  if (cmp.acceptanceA || cmp.acceptanceB) {
    const aPass = cmp.acceptanceA?.passedCount ?? 0;
    const aDecl = cmp.acceptanceA?.declaredCount ?? 0;
    const bPass = cmp.acceptanceB?.passedCount ?? 0;
    const bDecl = cmp.acceptanceB?.declaredCount ?? 0;
    noteLines.push(`- 验收通过项：A \`${aPass}/${aDecl}\` → B \`${bPass}/${bDecl}\``);
  }
  noteLines.push(
    `- 状态对比：\`${cmp.runIdA}\` (${cmp.statusA ?? "unknown"}) → \`${cmp.runIdB}\` (${cmp.statusB ?? "unknown"})`,
  );

  const hasTable = diffRows.length > 0;
  const actionButtons: string[] = [];
  if (firstChangedUid) {
    actionButtons.push(`Button("定位变化节点", { action: "open_node", value: $data.focusNodeUid, variant: "primary" })`);
  }
  actionButtons.push(
    `Button("复跑对比基线", { action: "run_trial", value: $data.runTrialAction, variant: "ghost", requiresConfirmation: true })`,
  );

  const rootChildren = ["headerCard", ...(hasTable ? ["table"] : []), "notes", "actions"];
  const dslLines = [
    `root = Stack([${rootChildren.join(", ")}], { gap: "md" })`,
    `headerCard = Card($data.title, [badges, kpis], { subtitle: $data.subtitle, tone: $data.cardTone })`,
    `badges = Stack([pairBadge, diffBadge], { direction: "horizontal", gap: "sm" })`,
    `pairBadge = Badge($data.pairLabel, { tone: "info" })`,
    `diffBadge = Badge($data.diffLabel, { tone: $data.diffTone })`,
    `kpis = MetricRow([`,
    `  Metric("费用变化", $data.costDeltaLabel, { hint: $data.costPairHint, tone: $data.costTone }),`,
    `  Metric("耗时变化", $data.durationDeltaLabel, { hint: $data.durationPairHint, tone: $data.durationTone }),`,
    `  Metric("差异节点", $data.changedCountLabel, { tone: $data.diffTone }),`,
    `  Metric("产物变化", $data.artifactDeltaLabel)`,
    `])`,
    ...(hasTable ? [`table = DataTable($data.diffRows, { columns: $data.diffColumns, sortable: true, filterable: true })`] : []),
    `notes = Markdown($data.notesMarkdown, { compact: true })`,
    `actions = ActionBar([${actionButtons.join(", ")}])`,
  ];

  const title = `运行对比 · ${cmp.runIdA} vs ${cmp.runIdB}`;
  return {
    format: "openui-v1",
    dsl: dslLines.join("\n"),
    dataBindings: {
      title,
      subtitle: cmp.graphId ? `图 ${cmp.graphId} · 节点状态、耗时与成本差异` : "双运行节点状态、耗时与成本差异",
      cardTone: changedCount > 0 ? "info" : "success",
      pairLabel: `${cmp.statusA ?? "?"} → ${cmp.statusB ?? "?"}`,
      diffLabel: `${changedCount} 个差异节点`,
      diffTone: changedCount > 0 ? "warn" : "success",
      costDeltaLabel: fmtSignedUsd(costDelta),
      costPairHint: `${fmtUsd(cmp.totalCostUsdA)} → ${fmtUsd(cmp.totalCostUsdB)}`,
      costTone: costDelta > 0.0001 ? "warn" : costDelta < -0.0001 ? "success" : "neutral",
      durationDeltaLabel: fmtSignedDuration(durationDelta),
      durationPairHint: `${fmtDuration(cmp.durationMsA)} → ${fmtDuration(cmp.durationMsB)}`,
      durationTone: durationDelta > 0 ? "warn" : durationDelta < 0 ? "success" : "neutral",
      changedCountLabel: `${changedCount}/${nodes.length}`,
      artifactDeltaLabel: artifactDelta >= 0 ? `+${artifactDelta}` : `${artifactDelta}`,
      diffRows,
      diffColumns,
      notesMarkdown: noteLines.join("\n"),
      focusNodeUid: firstChangedUid ?? "",
      runTrialAction: {
        ...(cmp.graphId ? { graphId: cmp.graphId } : {}),
        ...(firstChangedUid ? { focusNodeUid: firstChangedUid } : {}),
        budgetUsd: 1,
      },
    },
    summaryText: `${title} · ${changedCount} 个差异节点 · 费用 ${fmtSignedUsd(costDelta)} · 耗时 ${fmtSignedDuration(durationDelta)}`,
    meta: {
      title,
      kind: "assistant",
      generatedAt: Date.now(),
    },
  };
}
