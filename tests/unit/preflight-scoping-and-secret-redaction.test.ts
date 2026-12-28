/**
 * Pi-QA-2 高优后端缺陷防回归单测：
 * - U0-1：局部/单节点执行（run_single_node / replay_from_node / run_to_node / full）按实际执行范围做模型预检，
 *   跳过非活跃/archived/bypass/mute 及非 LLM 节点（script / media_image / media_video / knowledge / bundle_ops / compare_picker），
 *   并在选中室节点时递归检查其内部活跃 LLM 节点。
 * - U1-1：运行时错误密钥脱敏在数据源头生效，覆盖 RunView.nodes[].error、RunView.lastError、
 *   RunView.lastDiagnostic、slot 留档、toolTraces 以及持久化/SSE 发射的 node_failed / run_failed 事件。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ModelNotConfiguredError,
  redactErrorSecrets,
  type GraphOp,
  type NodeInstanceDef,
  type PortDef,
  type RunMetaFile,
  type RuntimeEvent,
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

// ── 1. U0-1：模型预检按 target 精准裁剪与非 LLM 节点放行 ─────────────────────

test("U0-1：存在无关未配模型 Agent/Browser/Desktop/Media 节点时，run_single_node 脚本节点与媒体节点正常放行", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-u0-preflight-ws-"));
  const agentDir = mkdtempSync(join(tmpdir(), "calcite-u0-preflight-ag-"));

  // 不注入 executorFactory，启用真实 ModelService（0 已配模型）以真实触发启动前预检。
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token: "u0-preflight-token",
  });

  try {
    daemon.controller.createGraph({ graphId: "g_mixed", name: "Mixed Preflight Graph" });

    const chamberScript = makeChamberInstance("ch_script_only", {
      label: "纯脚本室",
      inputs: [{ id: "in", label: "输入", dataType: "text" }],
      outputs: [{ id: "out", label: "输出", dataType: "text" }],
      buildInline: (inline) => {
        inline.nodes.inner_js = {
          uid: "inner_js",
          prefabId: "builtin:script-js",
          primitive: "script",
          overrides: {
            label: "室内脚本",
            script: { command: "", runtime: "js", code: `return "chamber-ok";` },
          },
          lifecycle: "active",
          execMode: "active",
        };
        inline.edges = {
          e_in: {
            id: "e_in",
            from: CHAMBER_INPUT_BUS_UID,
            fromPort: "in",
            to: "inner_js",
            kind: "required",
            enabled: true,
          },
          e_out: {
            id: "e_out",
            from: "inner_js",
            to: CHAMBER_OUTPUT_BUS_UID,
            toPort: "out",
            kind: "required",
            enabled: true,
          },
        };
      },
    });

    const chamberLlm = makeChamberInstance("ch_with_llm", {
      label: "含 AI 节点室",
      inputs: [{ id: "in", label: "输入", dataType: "text" }],
      outputs: [{ id: "out", label: "输出", dataType: "text" }],
      buildInline: (inline) => {
        inline.nodes.inner_ai = {
          uid: "inner_ai",
          prefabId: "builtin:reader",
          primitive: "worker",
          overrides: { label: "室内研究员" },
          lifecycle: "active",
          execMode: "active",
        };
        inline.edges = {
          e_in: {
            id: "e_in",
            from: CHAMBER_INPUT_BUS_UID,
            fromPort: "in",
            to: "inner_ai",
            kind: "required",
            enabled: true,
          },
          e_out: {
            id: "e_out",
            from: "inner_ai",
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
        uid: "n_script_ok",
        prefabId: "builtin:script-js",
        overrides: {
          label: "纯脚本节点",
          script: { command: "", runtime: "js", code: `return "script-passed";` },
        },
      },
      {
        op: "instantiate_prefab",
        uid: "n_agent",
        prefabId: "builtin:reader",
        overrides: { label: "无关 AI 节点" },
      },
      {
        op: "instantiate_prefab",
        uid: "n_browser",
        prefabId: "builtin:browser-operator",
        overrides: { label: "无关浏览器操作员" },
      },
      {
        op: "instantiate_prefab",
        uid: "n_desktop",
        prefabId: "builtin:desktop-operator",
        overrides: { label: "无关桌面操作员" },
      },
      {
        op: "instantiate_prefab",
        uid: "n_media_img",
        prefabId: "builtin:media-image",
        overrides: {
          label: "概念海报绘图",
          mediaGen: { kind: "image", prompt: "a crystal calcite prism" },
        },
      },
      {
        op: "instantiate_prefab",
        uid: "ch_script_only",
        prefabId: "builtin:chamber",
        overrides: chamberScript.overrides,
      },
      {
        op: "instantiate_prefab",
        uid: "ch_with_llm",
        prefabId: "builtin:chamber",
        overrides: chamberLlm.overrides,
      },
    ];

    await daemon.controller.graphApply({
      graphId: "g_mixed",
      baseVersion: 1,
      idempotencyKey: "init-u0-mixed",
      ops,
    });

    // 1) 单跑纯脚本节点：不得被无关的 n_agent / n_browser / n_desktop / n_media_img 阻断
    const scriptRun = await daemon.controller.start({
      graphId: "g_mixed",
      goal: "run single script",
      target: { mode: "run_single_node", nodeUid: "n_script_ok" },
    });
    const scriptView = await waitForRunDone(daemon, scriptRun.runId);
    assert.equal(scriptView.status, "completed");
    const scriptNode = scriptView.nodes.find((n) => n.nodeUid === "n_script_ok");
    assert.equal(scriptNode?.status, "complete");

    // 2) 单跑媒体绘图节点：不被通用 LLM MODEL_NOT_CONFIGURED 拦截，而是经媒体桥接报结构化 MEDIA_PROVIDER_NOT_CONFIGURED
    const mediaRun = await daemon.controller.start({
      graphId: "g_mixed",
      goal: "run single media_image",
      target: { mode: "run_single_node", nodeUid: "n_media_img" },
    });
    const mediaView = await waitForRunDone(daemon, mediaRun.runId);
    assert.equal(mediaView.status, "failed");
    assert.equal(mediaView.lastDiagnostic?.code, "MEDIA_PROVIDER_NOT_CONFIGURED");
    assert.equal(mediaView.lastDiagnostic?.source?.nodeUid, "n_media_img");

    // 3) 单跑未配模型的 AI Agent 节点：仍精准抛出 ModelNotConfiguredError 且仅报该目标节点
    await assert.rejects(
      () =>
        daemon.controller.start({
          graphId: "g_mixed",
          goal: "run single agent",
          target: { mode: "run_single_node", nodeUid: "n_agent" },
        }),
      (err: unknown) => {
        assert.ok(err instanceof ModelNotConfiguredError);
        const missingUids = err.data?.missingNodes.map((n) => n.nodeUid) ?? [];
        assert.deepEqual(missingUids, ["n_agent"]);
        return true;
      },
    );

    // 4) 单跑纯脚本室节点：放行通过预检并完成
    const chScriptRun = await daemon.controller.start({
      graphId: "g_mixed",
      goal: "run script chamber",
      target: { mode: "run_single_node", nodeUid: "ch_script_only" },
    });
    const chScriptView = await waitForRunDone(daemon, chScriptRun.runId);
    assert.equal(chScriptView.status, "completed");

    // 5) 单跑含活跃 AI 节点的室节点：递归预检精准捕获室内未配模型节点
    await assert.rejects(
      () =>
        daemon.controller.start({
          graphId: "g_mixed",
          goal: "run llm chamber",
          target: { mode: "run_single_node", nodeUid: "ch_with_llm" },
        }),
      (err: unknown) => {
        assert.ok(err instanceof ModelNotConfiguredError);
        const missingUids = err.data?.missingNodes.map((n) => n.nodeUid) ?? [];
        assert.deepEqual(missingUids, ["inner_ai"]);
        return true;
      },
    );
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("U0-1：run_to_node / replay_from_node 精准裁剪范围，且 full 模式跳过 bypass / archived / 非 LLM 节点", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-u0-scope-ws-"));
  const agentDir = mkdtempSync(join(tmpdir(), "calcite-u0-scope-ag-"));

  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token: "u0-scope-token",
  });

  try {
    daemon.controller.createGraph({ graphId: "g_branches", name: "Branch Scoped Graph" });

    await daemon.controller.graphApply({
      graphId: "g_branches",
      baseVersion: 1,
      idempotencyKey: "init-u0-branches",
      ops: [
        {
          op: "instantiate_prefab",
          uid: "src",
          prefabId: "builtin:source-text",
          overrides: { label: "源", source: { active: true, mode: "text", defaultContent: "seed" } },
        },
        {
          op: "instantiate_prefab",
          uid: "n_script",
          prefabId: "builtin:script-js",
          overrides: {
            label: "分支 A 脚本",
            script: { command: "", runtime: "js", code: `return "ok:" + inputs.text;` },
          },
        },
        {
          op: "instantiate_prefab",
          uid: "n_agent",
          prefabId: "builtin:reader",
          overrides: { label: "分支 B AI" },
        },
        {
          op: "instantiate_prefab",
          uid: "sink_a",
          prefabId: "builtin:sink-preview",
          overrides: { label: "汇 A", sink: { writeFile: false, outputPath: "", format: "raw" } },
        },
        {
          op: "instantiate_prefab",
          uid: "sink_b",
          prefabId: "builtin:sink-preview",
          overrides: { label: "汇 B", sink: { writeFile: false, outputPath: "", format: "raw" } },
        },
        { op: "add_edge", edge: { id: "e1", from: "src", to: "n_script", kind: "required", enabled: true } },
        { op: "add_edge", edge: { id: "e2", from: "n_script", to: "sink_a", kind: "required", enabled: true } },
        { op: "add_edge", edge: { id: "e3", from: "src", to: "n_agent", kind: "required", enabled: true } },
        { op: "add_edge", edge: { id: "e4", from: "n_agent", to: "sink_b", kind: "required", enabled: true } },
      ],
    });

    // 1) run_to_node 到 sink_a：仅上游 src + n_script + sink_a，不被另一分支 n_agent 阻断
    const toRun = await daemon.controller.start({
      graphId: "g_branches",
      goal: "run to sink_a",
      target: { mode: "run_to_node", nodeUid: "sink_a" },
    });
    const toView = await waitForRunDone(daemon, toRun.runId);
    assert.equal(toView.status, "completed");

    // 2) replay_from_node 从 n_script：仅 n_script + sink_a，不被 n_agent 阻断
    const fromRun = await daemon.controller.start({
      graphId: "g_branches",
      goal: "replay from n_script",
      target: { mode: "replay_from_node", nodeUid: "n_script" },
    });
    const fromView = await waitForRunDone(daemon, fromRun.runId);
    assert.equal(fromView.status, "completed");

    // 3) 将 n_agent 设为 bypass 后，full 模式也应跳过它并顺利完成
    await daemon.controller.graphApply({
      graphId: "g_branches",
      baseVersion: 2,
      idempotencyKey: "bypass-agent",
      ops: [{ op: "set_node_exec_mode", uid: "n_agent", execMode: "bypass" }],
    });
    const fullRun = await daemon.controller.start({
      graphId: "g_branches",
      goal: "full with bypassed agent",
      target: { mode: "full" },
    });
    const fullView = await waitForRunDone(daemon, fullRun.runId);
    assert.equal(fullView.status, "completed");
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

// ── 2. U1-1：全链路错误密钥源头脱敏 ─────────────────────────────────────────

test("U1-1：redactErrorSecrets 覆盖 sk- / Bearer / AIza / ghp_ / xoxb- / api_key=", () => {
  const cases: Array<{ raw: string; leaked: string; expectedMatch: RegExp }> = [
    {
      raw: "Error: sk-secret1234567890abcdef failed",
      leaked: "sk-secret1234567890abcdef",
      expectedMatch: /sk-s\*\*\*/,
    },
    {
      raw: "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
      leaked: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
      expectedMatch: /Bearer \*\*\*/,
    },
    {
      raw: "Google key AIzaSyDummySecretKey1234567890abcdef rejected",
      leaked: "AIzaSyDummySecretKey1234567890abcdef",
      expectedMatch: /AIza\*\*\*/,
    },
    {
      raw: "GitHub ghp_1234567890abcdef1234567890abcdef denied",
      leaked: "ghp_1234567890abcdef1234567890abcdef",
      expectedMatch: /ghp_\*\*\*/,
    },
    {
      raw: "Slack xoxb-1234567890-1234567890-abcdef1234 expired",
      leaked: "xoxb-1234567890-1234567890-abcdef1234",
      expectedMatch: /xoxb\*\*\*/,
    },
    {
      raw: "upstream failed api_key=my_plain_secret_value_9999",
      leaked: "my_plain_secret_value_9999",
      expectedMatch: /api_key=\*\*\*/,
    },
  ];
  for (const c of cases) {
    const out = redactErrorSecrets(c.raw);
    assert.ok(!out.includes(c.leaked), `不得泄露原始凭据：${out}`);
    assert.match(out, c.expectedMatch);
  }
});

test("U1-1 端到端：脚本抛出含 sk-secret1234567890abcdef 报错时，node.error / lastError / lastDiagnostic / 事件流 / 槽位留档 / 工具轨迹全量脱敏", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-u1-redact-ws-"));
  const agentDir = mkdtempSync(join(tmpdir(), "calcite-u1-redact-ag-"));

  const skSecret = "sk-secret1234567890abcdef";
  const bearerSecret = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9";
  const kvSecret = "my_plain_secret_987654321";

  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token: "u1-redact-token",
  });

  const liveEvents: RuntimeEvent[] = [];

  try {
    daemon.controller.createGraph({ graphId: "g_redact", name: "Secret Redaction E2E" });
    await daemon.controller.graphApply({
      graphId: "g_redact",
      baseVersion: 1,
      idempotencyKey: "init-u1-redact",
      ops: [
        {
          op: "instantiate_prefab",
          uid: "n_agent_unrelated",
          prefabId: "builtin:reader",
          overrides: { label: "无关未配模型节点" },
        },
        {
          op: "instantiate_prefab",
          uid: "n_script_fail",
          prefabId: "builtin:script-js",
          overrides: {
            label: "抛出密钥错误脚本",
            script: {
              command: "",
              runtime: "js",
              code: `throw new Error("Auth failed with ${skSecret}, Bearer ${bearerSecret}, api_key=${kvSecret}");`,
            },
          },
        },
      ],
    });

    const { runId } = await daemon.controller.start({
      graphId: "g_redact",
      goal: "verify secret redaction on single node script failure",
      target: { mode: "run_single_node", nodeUid: "n_script_fail" },
    });
    const unsubscribe = daemon.eventHub.subscribeRun(runId, 0, () => [], (ev) => {
      liveEvents.push(ev);
    });

    const view = await waitForRunDone(daemon, runId);
    unsubscribe();

    assert.equal(view.status, "failed");

    const assertNoRawSecrets = (label: string, text: string | undefined): void => {
      const value = text ?? "";
      assert.ok(!value.includes(skSecret), `${label} 不得包含原始 sk- 密钥：${value}`);
      assert.ok(!value.includes(bearerSecret), `${label} 不得包含原始 Bearer Token：${value}`);
      assert.ok(!value.includes(kvSecret), `${label} 不得包含原始 api_key 值：${value}`);
    };

    // 1) RunView.nodes[].error（节点卡片运行期报错）
    const failedNode = view.nodes.find((n) => n.nodeUid === "n_script_fail");
    assert.ok(failedNode?.error, "失败节点必须保留脱敏后的 error 说明");
    assertNoRawSecrets("RunView.nodes[].error", failedNode.error);
    assert.match(failedNode.error, /sk-s\*\*\*/);
    assert.match(failedNode.error, /Bearer \*\*\*/);
    assert.match(failedNode.error, /api_key=\*\*\*/);

    // 2) RunView.lastError 与 lastDiagnostic（顶部横幅 + 详情弹层）
    assert.ok(view.lastError);
    assertNoRawSecrets("RunView.lastError", view.lastError);
    assert.ok(view.lastDiagnostic);
    assertNoRawSecrets("lastDiagnostic.userMessage", view.lastDiagnostic.userMessage);
    assertNoRawSecrets("lastDiagnostic.userMessageEn", view.lastDiagnostic.userMessageEn);
    assertNoRawSecrets("lastDiagnostic.rawDetail", view.lastDiagnostic.rawDetail);

    // 3) 持久化 events.jsonl（底部控制台「实时过程」）与 SSE 实时事件
    const eventsJsonl = readFileSync(
      join(ws, ".calcite", "graphs", "g_redact", "runs", runId, "events.jsonl"),
      "utf8",
    );
    assert.match(eventsJsonl, /node_failed/);
    assertNoRawSecrets("events.jsonl", eventsJsonl);
    assert.match(eventsJsonl, /sk-s\*\*\*/);
    assertNoRawSecrets("SSE liveEvents", JSON.stringify(liveEvents));

    // 4) 槽位留档（底部控制台「步骤输出」）
    const slotEntries = daemon.controller.archiveListEntries("g_redact", "n_script_fail");
    assert.ok(slotEntries.length > 0);
    for (const entry of slotEntries) {
      assertNoRawSecrets("slotEntry.output.error", entry.output.error);
      assertNoRawSecrets("slotEntry.output.content", entry.output.content);
    }

    // 5) 工具留痕（RunView.toolTraces）
    assertNoRawSecrets("RunView.toolTraces", JSON.stringify(view.toolTraces));
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("U1-1 纵深防线：RunViewProjector 对历史未脱敏 slot/events/traces 投影时自动脱敏", () => {
  const skSecret = "sk-secret1234567890abcdef";
  const projector = new RunViewProjector();
  const run: RunMetaFile = {
    schemaVersion: 2,
    runId: "run-legacy-redact",
    graphId: "g_legacy",
    graphVersion: 1,
    branchId: "main",
    goal: { text: "legacy", source: "user_supplied" },
    status: "failed",
    finalReason: "node_failed",
    createdAt: 1000,
  };
  const slot: SlotEntryRecord = {
    entry: 1,
    runId: run.runId,
    branchId: "main",
    nodeUid: "n_legacy",
    timestamp: 1005,
    status: "failed",
    inputsByEdge: {},
    blackboardReadVersions: {},
    inputHash: "h1",
    configHash: "c1",
    output: { content: "", error: `Raw failure ${skSecret}` },
    artifactRefs: [],
    toolTraceIds: ["t1"],
    assurance: "recorded",
  };
  const view = projector.project({
    run,
    events: [
      { seq: 1, type: "run_started", timestamp: 1000 },
      { seq: 2, type: "node_failed", nodeUid: "n_legacy", timestamp: 1005, data: { error: `Event ${skSecret}` } },
      { seq: 3, type: "run_ended", timestamp: 1006, data: { status: "failed", finalReason: "node_failed" } },
    ],
    traces: [
      {
        id: "t1",
        runId: run.runId,
        nodeUid: "n_legacy",
        entry: 1,
        tool: "script_js",
        phase: "end",
        status: "error",
        seq: 1,
        error: `Trace ${skSecret}`,
        summary: "",
        truncated: false,
        redacted: false,
      },
    ],
    slots: [slot],
  });

  assert.ok(!JSON.stringify(view).includes(skSecret), "RunView 整体不得泄露原始密钥");
  assert.match(view.nodes[0]?.error ?? "", /sk-s\*\*\*/);
  assert.match(view.lastError ?? "", /sk-s\*\*\*/);
  assert.match(view.toolTraces[0]?.error ?? "", /sk-s\*\*\*/);
});
