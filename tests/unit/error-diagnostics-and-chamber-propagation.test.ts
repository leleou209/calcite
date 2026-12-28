/**
 * 统一结构化诊断与室节点/子图根因穿透测试（docs/standards/01-error-and-diagnostics-standard.md）。
 *
 * 覆盖：
 * 1. classifyRuntimeError 分类、人话文案（永不裸露 node_failed）、恢复出口与密钥脱敏；
 * 2. RunViewProjector 填充 lastDiagnostic（含 nodeLabel/recovery）且优先提取 run_ended.data.reason 而非裸 finalReason；
 * 3. createCalciteDaemon 真实端到端：单层室节点、嵌套室中室、外部子图的内层真实报错穿透至父 RunView.lastError 与 lastDiagnostic。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyRuntimeError,
  redactErrorSecrets,
  type ExecutorFactoryV2,
  type GraphOp,
  type NodeInstanceDef,
  type PortDef,
  type RunMetaFile,
  type SlotEntryRecord,
} from "@calcite/contract";
import { RunViewProjector } from "@calcite/audit";
import {
  CHAMBER_INPUT_BUS_UID,
  CHAMBER_OUTPUT_BUS_UID,
  createEmptyChamber,
} from "@calcite/graph";
import { createCalciteDaemon, type CalciteDaemon } from "@calcite/daemon";

async function waitForRunDone(
  daemon: CalciteDaemon,
  runId: string,
  timeoutMs = 15_000,
): Promise<Awaited<ReturnType<CalciteDaemon["controller"]["view"]>>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const view = await daemon.controller.view(runId);
    if (
      view.status === "completed" ||
      view.status === "failed" ||
      view.status === "blocked" ||
      view.status === "cancelled"
    ) {
      return view;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`等待运行 ${runId} 完成超时`);
}

function makeChamberInstance(
  uid: string,
  opts: {
    label: string;
    inputs: PortDef[];
    outputs: PortDef[];
    buildInline: (inlineGraph: ReturnType<typeof createEmptyChamber>["inlineGraph"]) => void;
  },
): NodeInstanceDef {
  const bundle = createEmptyChamber({
    id: `${uid}_inline`,
    name: opts.label,
    inputs: opts.inputs,
    outputs: opts.outputs,
  });
  opts.buildInline(bundle.inlineGraph);
  return {
    uid,
    prefabId: "builtin:chamber",
    primitive: "subgraph",
    overrides: {
      label: opts.label,
      ports: bundle.ports,
      subgraph: {
        mode: "chamber",
        targetGraphId: "",
        inputMap: {},
        outputMap: {},
        inlineGraph: bundle.inlineGraph,
        inlineLayout: bundle.inlineLayout,
      },
    },
    lifecycle: "active",
    execMode: "active",
  };
}

// ── 1. classifyRuntimeError 分类与脱敏 ──────────────────────────────────────

test("classifyRuntimeError：绝不向 userMessage 裸露 node_failed / chamber_failed: node_failed", () => {
  for (const bare of [
    "node_failed",
    "chamber_failed: node_failed",
    "subgraph_failed: node_failed",
    "blocked_no_ready",
    "",
    undefined,
  ]) {
    const diag = classifyRuntimeError(bare, {
      graphId: "g1",
      nodeUid: "n1",
      nodeLabel: "代码工程师",
    });
    assert.equal(diag.code, "NODE_EXECUTION_FAILED");
    assert.ok(!/node_failed|blocked_no_ready|chamber_failed|subgraph_failed/i.test(diag.userMessage));
    assert.match(diag.userMessage, /代码工程师/);
    assert.equal(diag.recovery?.action, "focus_failed_node");
    assert.equal(diag.recovery?.targetNodeUid, "n1");
  }
});

test("classifyRuntimeError：覆盖模型/媒体/桌面护栏/浏览器/鉴权脱敏/网络错误码与恢复出口", () => {
  const modelDiag = classifyRuntimeError("MODEL_NOT_CONFIGURED: 节点未配置可用模型", {
    graphId: "g1",
    nodeUid: "n_code",
    nodeLabel: "代码工程师",
  });
  assert.equal(modelDiag.code, "MODEL_NOT_CONFIGURED");
  assert.match(modelDiag.userMessage, /代码工程师/);
  assert.equal(modelDiag.recovery?.action, "open_settings_model");

  const mediaDiag = classifyRuntimeError("MEDIA_PROVIDER_NOT_CONFIGURED: 未配置绘图模型", {
    graphId: "g1",
    nodeUid: "n_art",
    nodeLabel: "概念海报绘图",
  });
  assert.equal(mediaDiag.code, "MEDIA_PROVIDER_NOT_CONFIGURED");
  assert.match(mediaDiag.userMessage, /概念海报绘图/);
  assert.equal(mediaDiag.recovery?.action, "open_settings_model");

  const desktopDiag = classifyRuntimeError("DESKTOP_CONTROL_DISABLED: 桌面控制总开关未开启", {
    graphId: "g1",
    nodeUid: "n_desk",
    nodeLabel: "桌面助手",
  });
  assert.equal(desktopDiag.code, "DESKTOP_CONTROL_DISABLED");
  assert.match(desktopDiag.userMessage, /桌面助手/);
  assert.equal(desktopDiag.recovery?.action, "open_settings_tools");

  const browserDiag = classifyRuntimeError("BROWSER_BRIDGE_UNATTACHED: 内置浏览器未打开", {
    graphId: "g1",
    nodeUid: "n_web",
    nodeLabel: "浏览器调研员",
  });
  assert.equal(browserDiag.code, "BROWSER_BRIDGE_UNATTACHED");
  assert.match(browserDiag.userMessage, /浏览器调研员/);
  assert.equal(browserDiag.recovery?.action, "open_browser_dock");

  const secretKey = "sk-proj-supersecret9876543210";
  const bearerTok = "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9";
  const authDiag = classifyRuntimeError(
    `HTTP 401 Unauthorized: invalid_api_key ${secretKey} (${bearerTok})`,
    { graphId: "g1", nodeUid: "n_llm", nodeLabel: "方案撰写" },
  );
  assert.equal(authDiag.code, "PROVIDER_AUTH_FAILED");
  assert.equal(authDiag.recovery?.action, "open_settings_model");
  assert.ok(!authDiag.userMessage.includes(secretKey), "userMessage 不得泄露 sk- 密钥");
  assert.ok(!String(authDiag.rawDetail ?? "").includes(secretKey), "rawDetail 不得泄露 sk- 密钥");
  assert.ok(!String(authDiag.rawDetail ?? "").includes("eyJhbGciOiJIUzI1Ni"), "rawDetail 不得泄露 Bearer Token");
  assert.match(String(authDiag.rawDetail ?? ""), /sk-p\*\*\*/);
  assert.match(String(authDiag.rawDetail ?? ""), /Bearer \*\*\*/);
  assert.equal(redactErrorSecrets(`key=${secretKey}`), "key=sk-p***");

  const netDiag = classifyRuntimeError("fetch failed: connect ECONNREFUSED 127.0.0.1:11434", {
    graphId: "g1",
    nodeUid: "n_net",
    nodeLabel: "检索员",
  });
  assert.equal(netDiag.code, "NETWORK_UNREACHABLE");
  assert.match(netDiag.userMessage, /检索员/);
  assert.equal(netDiag.recovery?.action, "retry_from_node");
});

// ── 2. RunViewProjector 诊断投影与优先级 ─────────────────────────────────────

function makeFailedRunMeta(overrides: Partial<RunMetaFile> = {}): RunMetaFile {
  return {
    schemaVersion: 2,
    runId: "run-diag-1",
    graphId: "g_diag",
    graphVersion: 1,
    branchId: "main",
    goal: { text: "测试诊断投影", source: "user_supplied" },
    status: "failed",
    finalReason: "node_failed",
    createdAt: 1000,
    ...overrides,
  };
}

test("RunViewProjector：填充 lastDiagnostic（含 nodeLabel/userMessage/recovery）且不污染 completed 运行", () => {
  const projector = new RunViewProjector();
  const failedSlot: SlotEntryRecord = {
    entry: 1,
    runId: "run-diag-1",
    branchId: "main",
    nodeUid: "n_draw",
    timestamp: 1005,
    status: "failed",
    inputsByEdge: {},
    blackboardReadVersions: {},
    inputHash: "h1",
    configHash: "c1",
    output: { content: "", error: "MEDIA_PROVIDER_NOT_CONFIGURED: 未配置绘图生成服务" },
    artifactRefs: [],
    toolTraceIds: [],
    assurance: "recorded",
  };

  const view = projector.project({
    run: makeFailedRunMeta(),
    events: [
      { seq: 1, type: "run_started", timestamp: 1000 },
      { seq: 2, type: "node_failed", nodeUid: "n_draw", timestamp: 1005, data: { error: "MEDIA_PROVIDER_NOT_CONFIGURED: 未配置绘图生成服务" } },
      { seq: 3, type: "run_ended", timestamp: 1006, data: { status: "failed", finalReason: "node_failed" } },
    ],
    traces: [],
    slots: [failedSlot],
    nodeLabels: { n_draw: "概念海报绘图" },
  });

  assert.equal(view.lastError, "MEDIA_PROVIDER_NOT_CONFIGURED: 未配置绘图生成服务");
  assert.ok(view.lastDiagnostic, "失败运行必须输出 lastDiagnostic");
  assert.equal(view.lastDiagnostic.code, "MEDIA_PROVIDER_NOT_CONFIGURED");
  assert.equal(view.lastDiagnostic.source?.graphId, "g_diag");
  assert.equal(view.lastDiagnostic.source?.nodeUid, "n_draw");
  assert.equal(view.lastDiagnostic.source?.nodeLabel, "概念海报绘图");
  assert.match(view.lastDiagnostic.userMessage, /概念海报绘图/);
  assert.equal(view.lastDiagnostic.recovery?.action, "open_settings_model");

  const okView = projector.project({
    run: makeFailedRunMeta({ status: "completed", finalReason: "ok" }),
    events: [
      { seq: 1, type: "run_started", timestamp: 1000 },
      { seq: 2, type: "run_ended", timestamp: 1002, data: { status: "completed", finalReason: "ok" } },
    ],
    traces: [],
    slots: [],
  });
  assert.equal(okView.lastDiagnostic, undefined);
});

test("RunViewProjector：无失败节点槽位时优先取 run_ended.data.reason，绝不回落为裸 node_failed", () => {
  const projector = new RunViewProjector();

  const view = projector.project({
    run: makeFailedRunMeta(),
    events: [
      { seq: 1, type: "run_started", timestamp: 1000 },
      {
        seq: 2,
        type: "run_ended",
        timestamp: 1001,
        data: {
          status: "failed",
          finalReason: "node_failed",
          reason: "DESKTOP_CONTROL_DISABLED: 内置电脑控制总开关未开启",
        },
      },
    ],
    traces: [],
    slots: [],
  });

  assert.equal(view.lastError, "DESKTOP_CONTROL_DISABLED: 内置电脑控制总开关未开启");
  assert.equal(view.lastDiagnostic?.code, "DESKTOP_CONTROL_DISABLED");
  assert.equal(view.lastDiagnostic?.recovery?.action, "open_settings_tools");
  assert.ok(!/node_failed/i.test(view.lastDiagnostic?.userMessage ?? ""));

  // 即使 run_ended 只携带 finalReason: "node_failed"，也要继续回扫前面的 run_failed / node_failed 事件提取真实原因。
  const viewFromEarlierEvent = projector.project({
    run: makeFailedRunMeta(),
    events: [
      { seq: 1, type: "run_started", timestamp: 1000 },
      {
        seq: 2,
        type: "run_failed",
        timestamp: 1001,
        data: { reason: "BROWSER_BRIDGE_UNATTACHED: 内置浏览器面板未附着" },
      },
      {
        seq: 3,
        type: "run_ended",
        timestamp: 1002,
        data: { status: "failed", finalReason: "node_failed" },
      },
    ],
    traces: [],
    slots: [],
  });
  assert.equal(viewFromEarlierEvent.lastError, "BROWSER_BRIDGE_UNATTACHED: 内置浏览器面板未附着");
  assert.equal(viewFromEarlierEvent.lastDiagnostic?.code, "BROWSER_BRIDGE_UNATTACHED");
  assert.equal(viewFromEarlierEvent.lastDiagnostic?.recovery?.action, "open_browser_dock");
});

// ── 3. createCalciteDaemon 真实端到端：室节点 / 室中室 / 外部子图根因穿透 ─────

test("端到端：室节点内层节点失败时，父 RunView.lastError 与 lastDiagnostic.userMessage 穿透内层节点名与真实错误", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-diag-chamber-"));
  const innerFailureMsg = "上游指标表缺少必填列 revenue_usd";

  const mockExecutors: ExecutorFactoryV2 = {
    create: async (node) => ({
      nodeUid: node.uid,
      execute: async () => {
        if (node.uid === "inner_worker") {
          return { content: "", error: innerFailureMsg };
        }
        return { content: "ok" };
      },
      reset: async () => undefined,
      refresh: () => undefined,
      dispose: () => undefined,
    }),
  };

  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: "diag-chamber-token",
    executorFactory: mockExecutors,
    modelService: null,
  });

  try {
    daemon.controller.createGraph({ graphId: "g_chamber_err", name: "Chamber Error Penetration" });

    const chamberNode = makeChamberInstance("ch_analytics", {
      label: "数据分析室",
      inputs: [{ id: "in", label: "原始数据", dataType: "text" }],
      outputs: [{ id: "out", label: "分析结论", dataType: "text" }],
      buildInline: (inline) => {
        inline.nodes.inner_worker = {
          uid: "inner_worker",
          prefabId: "builtin:reader",
          primitive: "worker",
          overrides: { label: "财务指标核算" },
          lifecycle: "active",
          execMode: "active",
        };
        inline.edges = {
          e_in: {
            id: "e_in",
            from: CHAMBER_INPUT_BUS_UID,
            fromPort: "in",
            to: "inner_worker",
            toPort: "in",
            kind: "required",
            enabled: true,
          },
          e_out: {
            id: "e_out",
            from: "inner_worker",
            to: CHAMBER_OUTPUT_BUS_UID,
            toPort: "out",
            kind: "required",
            enabled: true,
          },
        };
      },
    });

    const ops: GraphOp[] = [
      {
        op: "instantiate_prefab",
        uid: "src",
        prefabId: "builtin:source-text",
        overrides: { label: "输入源", source: { active: true, mode: "text", defaultContent: "Q4 财报" } },
      },
      {
        op: "instantiate_prefab",
        uid: "ch_analytics",
        prefabId: "builtin:chamber",
        overrides: chamberNode.overrides,
      },
      {
        op: "instantiate_prefab",
        uid: "sink",
        prefabId: "builtin:sink-preview",
        overrides: { label: "输出汇", sink: { writeFile: false, outputPath: "", format: "raw" } },
      },
      {
        op: "add_edge",
        edge: { id: "e1", from: "src", to: "ch_analytics", toPort: "in", kind: "required", enabled: true },
      },
      {
        op: "add_edge",
        edge: { id: "e2", from: "ch_analytics", fromPort: "out", to: "sink", toPort: "in", kind: "required", enabled: true },
      },
    ];
    await daemon.controller.graphApply({
      graphId: "g_chamber_err",
      baseVersion: 1,
      idempotencyKey: "init-chamber-err",
      ops,
    });

    const { runId } = await daemon.controller.start({ graphId: "g_chamber_err", goal: "验证室根因穿透" });
    const view = await waitForRunDone(daemon, runId);

    assert.equal(view.status, "failed");
    assert.ok(view.lastError, "父 run.view 必须有 lastError");
    assert.ok(!/chamber_failed:\s*node_failed/i.test(view.lastError), `不得退化为裸 chamber_failed: node_failed，实际：${view.lastError}`);
    assert.match(view.lastError, /室「数据分析室」内节点「财务指标核算」失败/);
    assert.match(view.lastError, /上游指标表缺少必填列 revenue_usd/);

    assert.ok(view.lastDiagnostic, "父 run.view 必须生成 lastDiagnostic");
    assert.equal(view.lastDiagnostic.source?.nodeUid, "ch_analytics");
    assert.equal(view.lastDiagnostic.source?.nodeLabel, "数据分析室");
    assert.match(view.lastDiagnostic.userMessage, /财务指标核算/);
    assert.match(view.lastDiagnostic.userMessage, /上游指标表缺少必填列 revenue_usd/);
    assert.ok(!/chamber_failed:\s*node_failed/i.test(view.lastDiagnostic.userMessage));
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("端到端：嵌套室中室失败时链路干净不重复，且自动脱敏密钥并正确归类 PROVIDER_AUTH_FAILED", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-diag-nested-"));
  const leakedSecret = "sk-nested-topsecret11223344";

  const mockExecutors: ExecutorFactoryV2 = {
    create: async (node) => ({
      nodeUid: node.uid,
      execute: async () => {
        if (node.uid === "leaf_gen") {
          return { content: "", error: `HTTP 401 invalid_api_key ${leakedSecret}` };
        }
        return { content: "ok" };
      },
      reset: async () => undefined,
      refresh: () => undefined,
      dispose: () => undefined,
    }),
  };

  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: "diag-nested-token",
    executorFactory: mockExecutors,
    modelService: null,
  });

  try {
    daemon.controller.createGraph({ graphId: "g_nested_err", name: "Nested Chamber Error" });

    const innerChamber = makeChamberInstance("ch_inner", {
      label: "内层绘图室",
      inputs: [{ id: "in", label: "提示词", dataType: "text" }],
      outputs: [{ id: "out", label: "成品", dataType: "text" }],
      buildInline: (inline) => {
        inline.nodes.leaf_gen = {
          uid: "leaf_gen",
          prefabId: "builtin:reader",
          primitive: "worker",
          overrides: { label: "海报生图器" },
          lifecycle: "active",
          execMode: "active",
        };
        inline.edges = {
          e_in: {
            id: "e_in",
            from: CHAMBER_INPUT_BUS_UID,
            fromPort: "in",
            to: "leaf_gen",
            toPort: "in",
            kind: "required",
            enabled: true,
          },
          e_out: {
            id: "e_out",
            from: "leaf_gen",
            to: CHAMBER_OUTPUT_BUS_UID,
            toPort: "out",
            kind: "required",
            enabled: true,
          },
        };
      },
    });

    const outerChamber = makeChamberInstance("ch_outer", {
      label: "外层视觉工坊",
      inputs: [{ id: "in", label: "brief", dataType: "text" }],
      outputs: [{ id: "out", label: "result", dataType: "text" }],
      buildInline: (inline) => {
        inline.nodes.ch_inner = innerChamber;
        inline.edges = {
          e_in: {
            id: "e_in",
            from: CHAMBER_INPUT_BUS_UID,
            fromPort: "in",
            to: "ch_inner",
            toPort: "in",
            kind: "required",
            enabled: true,
          },
          e_out: {
            id: "e_out",
            from: "ch_inner",
            fromPort: "out",
            to: CHAMBER_OUTPUT_BUS_UID,
            toPort: "out",
            kind: "required",
            enabled: true,
          },
        };
      },
    });

    await daemon.controller.graphApply({
      graphId: "g_nested_err",
      baseVersion: 1,
      idempotencyKey: "init-nested-err",
      ops: [
        {
          op: "instantiate_prefab",
          uid: "src",
          prefabId: "builtin:source-text",
          overrides: { label: "需求输入", source: { active: true, mode: "text", defaultContent: "画一张科幻海报" } },
        },
        {
          op: "instantiate_prefab",
          uid: "ch_outer",
          prefabId: "builtin:chamber",
          overrides: outerChamber.overrides,
        },
        {
          op: "instantiate_prefab",
          uid: "sink",
          prefabId: "builtin:sink-preview",
          overrides: { label: "交付汇", sink: { writeFile: false, outputPath: "", format: "raw" } },
        },
        { op: "add_edge", edge: { id: "e1", from: "src", to: "ch_outer", toPort: "in", kind: "required", enabled: true } },
        { op: "add_edge", edge: { id: "e2", from: "ch_outer", fromPort: "out", to: "sink", toPort: "in", kind: "required", enabled: true } },
      ],
    });

    const { runId } = await daemon.controller.start({ graphId: "g_nested_err", goal: "测试室中室错误穿透" });
    const view = await waitForRunDone(daemon, runId);

    assert.equal(view.status, "failed");
    assert.ok(view.lastError);
    assert.match(view.lastError, /^室「外层视觉工坊」→ 室「内层绘图室」内节点「海报生图器」失败：/);
    assert.ok(!view.lastError.includes(leakedSecret), "外层 lastError 不得泄露 sk- 密钥");
    assert.match(view.lastError, /sk-n\*\*\*/);

    assert.equal(view.lastDiagnostic?.code, "PROVIDER_AUTH_FAILED");
    assert.equal(view.lastDiagnostic?.source?.nodeLabel, "外层视觉工坊");
    assert.equal(view.lastDiagnostic?.recovery?.action, "open_settings_model");
    assert.ok(!String(view.lastDiagnostic?.rawDetail ?? "").includes(leakedSecret));
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});
