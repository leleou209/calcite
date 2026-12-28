/**
 * Wave C (AI-4 / AI-5) 专项门禁测试：
 * 1. AI-4 零幻觉服务端 OpenUI 卡片（buildRunDiagnosticsUiArtifact / buildRunCompareUiArtifact）与安全确认门控直执行动作；
 * 2. AI-4 工具结果透传 uiArtifact -> AssistantService 自动物化为 AssistantPart { type: "ui" }，且不膨胀工具载荷预算；
 * 3. AI-5 inspect_media_asset 视觉模型返回原生 Pi ImageContent 图像块（零 base64 文本倾倒），文本模型与超大文件安全降级为紧凑元数据；
 * 4. AI-5 现代化流式 web-agent/index.html 零外链 CDN、无硬编码节点、SSE 流式渲染、多媒体画廊、中止控制与严格 XSS 防护。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import vm from "node:vm";
import {
  buildRunCompareUiArtifact,
  buildRunDiagnosticsUiArtifact,
  evaluateUiArtifact,
  isConfirmationGatedUiAction,
  isKnownOpenUiComponent,
  UI_CONFIRMATION_GATED_ACTIONS,
  type CalciteUiArtifact,
  type UiActionPayload,
  type UiResolvedNode,
} from "@calcite/openui";
import { GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import {
  ASSISTANT_TOOL_NAMES,
  AssistantService,
  buildAssistantTools,
  COPILOT_TOOL_NAMES,
  InMemoryProposalSink,
  type SessionRunner,
} from "@calcite/copilot";
import {
  buildMediaAndSelectionTools,
  MAX_VISION_TOOL_IMAGE_BYTES,
} from "../../packages/copilot/src/tools/media-and-selection.tools.ts";

function walkUiNodes(node: UiResolvedNode | null, out: UiResolvedNode[] = []): UiResolvedNode[] {
  if (!node) return out;
  out.push(node);
  for (const child of node.children) walkUiNodes(child, out);
  return out;
}

function assertStrictlyWhitelistedArtifact(artifact: CalciteUiArtifact, label: string): UiResolvedNode[] {
  assert.equal(artifact.format, "openui-v1", `${label}: format 必须为 openui-v1`);
  const evaluated = evaluateUiArtifact(artifact);
  assert.ok(evaluated.root, `${label}: root 不得为空`);
  assert.deepEqual(
    evaluated.diagnostics,
    [],
    `${label}: 不允许任何诊断告警/错误：${JSON.stringify(evaluated.diagnostics)}`,
  );
  const nodes = walkUiNodes(evaluated.root);
  assert.ok(nodes.length >= 4, `${label}: 卡片应包含完整结构节点`);
  for (const n of nodes) {
    assert.equal(
      isKnownOpenUiComponent(n.component),
      true,
      `${label}: 发现非白名单组件 ${n.component} (${n.rawComponent ?? ""})`,
    );
  }
  return nodes;
}

function makeTinyPngBase64(): string {
  // 1x1 valid PNG
  const bytes = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489" +
      "0000000d49444154789c6360000000020001e221bc330000000049454e44ae426082",
    "hex",
  );
  return bytes.toString("base64");
}

function withTempWorkspace<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "calcite-wave-c-ai-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    });
}

test("AI-4：buildRunDiagnosticsUiArtifact & buildRunCompareUiArtifact 100% 白名单组件、零硬编码数字与直执行动作门控", () => {
  // 1. 直接动作确认门控与向后兼容契约
  assert.deepEqual([...UI_CONFIRMATION_GATED_ACTIONS], ["apply_node_params", "run_trial"]);
  assert.equal(isConfirmationGatedUiAction("apply_node_params"), true);
  assert.equal(isConfirmationGatedUiAction("run_trial"), true);
  assert.equal(isConfirmationGatedUiAction("open_node"), false);
  assert.equal(isConfirmationGatedUiAction("open_blackboard"), false);
  assert.equal(isConfirmationGatedUiAction("open_artifact"), false);
  const compatPayloads: UiActionPayload[] = [
    { action: "open_node", value: "eng_1", state: {} },
    { action: "submit_form", value: { scope: "quick" }, state: { scope: "quick" } },
    { action: "emit_action", value: "custom", state: {} },
    { action: "apply_node_params", value: { nodeUid: "eng_1", patch: { temperature: 0.2 } }, requiresConfirmation: true, state: {} },
    { action: "run_trial", value: { graphId: "g_1", budgetUsd: 1 }, requiresConfirmation: true, state: {} },
    { action: "open_artifact", value: { uri: "outputs/video.mp4" }, state: {} },
    { action: "open_blackboard", value: { key: "messages" }, state: {} },
  ];
  assert.equal(compatPayloads.length, 7);

  // 2. buildRunDiagnosticsUiArtifact（inspect_run_bundle 完整包 + 失败节点 + 附件 + 黑板 + 推荐改参）
  const diagArtifact = buildRunDiagnosticsUiArtifact({
    hasRun: true,
    graphId: "g_video",
    runId: "run-901",
    threadId: "th-1",
    status: "failed",
    totalCostUsd: 0.0425,
    nodeCount: 3,
    failedNodes: ["compose_1"],
    nodes: [
      { nodeUid: "writer_1", status: "completed", costUsd: 0.0125, outputExcerpt: "脚本完成" },
      {
        nodeUid: "draw_1",
        status: "completed",
        costUsd: 0.03,
        attachments: [{ uri: "outputs/frame_01.png", mimeType: "image/png", kind: "image" }],
      },
      { nodeUid: "compose_1", status: "failed", verdict: "REJECT", error: "ffmpeg_exit_1", costUsd: 0 },
    ],
    metrics: { totalDurationMs: 4250, parallelSpeedup: 1.4, cacheReadRatio: 0.86, rejectRounds: 1 },
    blackboard: { storyboard: { version: 2, type: "json", excerpt: "{}" } },
    acceptance: { declaredCount: 2, passedCount: 1, failed: ["MP4 文件存在且非空"] },
    hints: ["建议检查 compose_1 字幕流编码"],
    suggestedNodePatch: {
      nodeUid: "compose_1",
      patch: { videoCompose: { allowTextSlideFallback: true } },
      label: "开启文字兜底并应用",
    },
  });

  const diagNodes = assertStrictlyWhitelistedArtifact(diagArtifact, "buildRunDiagnosticsUiArtifact");
  assert.equal(diagArtifact.dsl.includes("0.0425"), false, "DSL 不应硬编码真实费用，必须通过 $data 注入");
  assert.equal(diagArtifact.dsl.includes("run-901"), false, "DSL 不应硬编码 runId，必须通过 $data 注入");
  assert.equal(diagArtifact.dsl.includes("$data."), true);

  const diagButtons = diagNodes.filter((n) => n.component === "Button");
  const actionMap = new Map(diagButtons.map((b) => [String(b.props.action), b.props]));
  assert.equal(actionMap.get("open_node")?.value, "compose_1");
  assert.deepEqual(actionMap.get("open_artifact")?.value, {
    uri: "outputs/frame_01.png",
    runId: "run-901",
    nodeUid: "draw_1",
    mimeType: "image/png",
  });
  assert.deepEqual(actionMap.get("open_blackboard")?.value, { threadId: "th-1", key: "storyboard" });
  assert.equal(actionMap.get("apply_node_params")?.requiresConfirmation, true);
  assert.equal(actionMap.get("run_trial")?.requiresConfirmation, true);

  // 3. 兼容 run_and_diagnose 嵌套包装与 inspect_run_metrics 热点结构
  const wrappedArtifact = buildRunDiagnosticsUiArtifact({
    runId: "run-902",
    status: "completed",
    diagnostics: {
      graphId: "g_video",
      totalCostUsd: 0.01,
      nodeCount: 2,
      failedNodes: [],
      nodes: [{ nodeUid: "a", status: "completed", costUsd: 0.01 }],
    },
  });
  assertStrictlyWhitelistedArtifact(wrappedArtifact, "run_and_diagnose wrapper");

  const metricsArtifact = buildRunDiagnosticsUiArtifact({
    hasRun: true,
    graphId: "g_video",
    runId: "run-903",
    totalDurationMs: 1850,
    cacheReadRatio: 0.72,
    topSlowestNodes: [{ nodeUid: "slow_1", durationMs: 1400, costUsd: 0.02, status: "completed" }],
    hints: ["节点 slow_1 占总耗时 76%"],
  });
  assertStrictlyWhitelistedArtifact(metricsArtifact, "inspect_run_metrics");

  // 4. buildRunCompareUiArtifact（compare_runs）
  const cmpArtifact = buildRunCompareUiArtifact({
    graphId: "g_video",
    runIdA: "run-100",
    runIdB: "run-101",
    statusA: "failed",
    statusB: "completed",
    totalCostUsdA: 0.05,
    totalCostUsdB: 0.032,
    costDeltaUsd: -0.018,
    durationMsA: 6000,
    durationMsB: 3200,
    durationDeltaMs: -2800,
    artifactCountA: 1,
    artifactCountB: 3,
    artifactCountDelta: 2,
    changedNodeCount: 1,
    acceptanceA: { declaredCount: 2, passedCount: 1, failedCount: 1, allPassed: false },
    acceptanceB: { declaredCount: 2, passedCount: 2, failedCount: 0, allPassed: true },
    nodes: [
      {
        nodeUid: "compose_1",
        statusA: "failed",
        statusB: "completed",
        verdictA: "REJECT",
        verdictB: "PASS",
        costUsdA: 0.02,
        costUsdB: 0.01,
        costDeltaUsd: -0.01,
        changed: true,
      },
    ],
  });
  const cmpNodes = assertStrictlyWhitelistedArtifact(cmpArtifact, "buildRunCompareUiArtifact");
  assert.equal(cmpArtifact.dsl.includes("run-100"), false, "对比卡 DSL 不应硬编码 runId");
  const cmpActions = cmpNodes.filter((n) => n.component === "Button").map((b) => String(b.props.action));
  assert.ok(cmpActions.includes("open_node"));
  assert.ok(cmpActions.includes("run_trial"));
});

test("AI-4：inspect_run_bundle / run_and_diagnose / compare_runs / inspect_run_metrics 附带 uiArtifact 且 AssistantService 透出为 type='ui' 部件", async () => {
  await withTempWorkspace(async (dir) => {
    const store = new GraphPackageStore(dir);
    const prefabs = new PrefabRegistry({ workspaceDir: dir });
    prefabs.loadAll();
    store.commitVersion({
      schemaVersion: 2,
      id: "g_cards",
      name: "AI-4 卡片测试图",
      profileTags: [],
      version: 1,
      maxLoopCount: 5,
      blackboard: {},
      nodes: {},
      edges: {},
    });

    const noop = async () => ({});
    const inspect = {
      listRuns: noop,
      runView: noop,
      runTools: noop,
      listEntries: noop,
      readBlackboard: noop,
      listConfiguredModels: noop,
      inspectRunBundle: async () => ({
        hasRun: true,
        graphId: "g_cards",
        runId: "run-diag-1",
        status: "failed",
        totalCostUsd: 0.021,
        failedNodes: ["node_x"],
        nodeCount: 2,
        nodes: [
          { nodeUid: "src", status: "completed", costUsd: 0 },
          { nodeUid: "node_x", status: "failed", error: "boom", costUsd: 0.021 },
        ],
        metrics: { totalDurationMs: 1200, cacheReadRatio: 0.85 },
      }),
      runAndDiagnose: async () => ({
        runId: "run-diag-2",
        status: "completed",
        timedOut: false,
        diagnostics: {
          hasRun: true,
          graphId: "g_cards",
          runId: "run-diag-2",
          status: "completed",
          totalCostUsd: 0.011,
          failedNodes: [],
          nodeCount: 2,
          nodes: [{ nodeUid: "src", status: "completed" }],
        },
      }),
      compareRuns: async () => ({
        graphId: "g_cards",
        runIdA: "run-diag-1",
        runIdB: "run-diag-2",
        statusA: "failed",
        statusB: "completed",
        totalCostUsdA: 0.021,
        totalCostUsdB: 0.011,
        costDeltaUsd: -0.01,
        durationMsA: 1200,
        durationMsB: 900,
        durationDeltaMs: -300,
        artifactCountA: 0,
        artifactCountB: 1,
        artifactCountDelta: 1,
        changedNodeCount: 1,
        nodes: [{ nodeUid: "node_x", statusA: "failed", statusB: "completed", changed: true, costDeltaUsd: -0.01 }],
      }),
      inspectRunMetrics: async () => ({
        hasRun: true,
        graphId: "g_cards",
        runId: "run-diag-2",
        totalDurationMs: 900,
        cacheReadRatio: 0.9,
        topSlowestNodes: [{ nodeUid: "node_x", durationMs: 650, status: "completed" }],
        hints: ["性能表现良好"],
      }),
    };

    // 1. 白名单与工具载荷门禁（渐进核心 < 16 KB，全量 < 35 KB）
    assert.equal(COPILOT_TOOL_NAMES.length, 4);
    assert.equal(ASSISTANT_TOOL_NAMES.length, 34);
    const leanTools = buildAssistantTools({
      graphId: "g_cards",
      store,
      prefabs,
      sink: new InMemoryProposalSink(),
      inspect: inspect as never,
      includeBatchGraphTools: true,
      toolGroupMode: "progressive",
    });
    const leanBytes = leanTools.reduce(
      (s, t) => s + Buffer.byteLength(t.description ?? "", "utf8") + Buffer.byteLength(JSON.stringify(t.parameters ?? {}), "utf8"),
      0,
    );
    assert.ok(leanBytes < 16_000, `渐进核心工具载荷 ${leanBytes} B 必须 < 16,000 B`);

    const fullTools = buildAssistantTools({
      graphId: "g_cards",
      store,
      prefabs,
      sink: new InMemoryProposalSink(),
      inspect: inspect as never,
      includeBatchGraphTools: true,
      toolGroupMode: "full",
    });
    const fullBytes = fullTools.reduce(
      (s, t) => s + Buffer.byteLength(t.description ?? "", "utf8") + Buffer.byteLength(JSON.stringify(t.parameters ?? {}), "utf8"),
      0,
    );
    assert.ok(fullBytes < 35_000, `全量工具载荷 ${fullBytes} B 必须 < 35,000 B`);

    // 2. 4 个诊断/对比工具均在 details.uiArtifact 附带合法白名单卡片
    for (const [toolName, args] of [
      ["inspect_run_bundle", {}],
      ["run_and_diagnose", { budgetUsd: 1, timeoutMs: 5000 }],
      ["compare_runs", { runIdA: "run-diag-1", runIdB: "run-diag-2" }],
      ["inspect_run_metrics", {}],
    ] as const) {
      const tool = fullTools.find((t) => t.name === toolName)!;
      assert.ok(tool, `缺少工具 ${toolName}`);
      const res = await tool.execute(`call-${toolName}`, args as never, undefined, undefined, {} as never);
      const art = (res.details as { uiArtifact?: CalciteUiArtifact } | undefined)?.uiArtifact;
      assert.ok(art, `${toolName} 必须在 details.uiArtifact 返回服务端构建的 OpenUI 卡片`);
      assertStrictlyWhitelistedArtifact(art, toolName);
      const parsedText = JSON.parse((res.content[0] as { text: string }).text) as Record<string, unknown>;
      assert.equal(parsedText.uiArtifactAttached, true);
    }

    // 3. AssistantService 自动把工具 details.uiArtifact 透出为持久化的 AssistantPart { type: "ui" }（模型正文无 ```openui）
    const runner: SessionRunner = {
      async createSession(deps) {
        const listeners: Array<(ev: unknown) => void> = [];
        return {
          subscribe(fn) {
            listeners.push(fn);
            return () => {};
          },
          async run() {
            const bundleTool = deps.tools.find((t) => t.name === "inspect_run_bundle")!;
            const res = await bundleTool.execute("tc-1", {}, undefined, undefined, {} as never);
            for (const fn of listeners) {
              fn({ type: "tool_execution_start", toolCallId: "tc-1", toolName: "inspect_run_bundle", args: {} });
              fn({ type: "tool_execution_end", toolCallId: "tc-1", toolName: "inspect_run_bundle", result: res, isError: false });
            }
          },
          getActiveToolNames: () => deps.tools.map((t) => t.name),
          getLastAssistantText: () => "已定位到失败节点 node_x，详见上方诊断卡片。",
          async dispose() {},
        };
      },
    };
    const svc = new AssistantService({
      workspaceDir: dir,
      store,
      prefabs,
      inspect: inspect as never,
      sessionRunner: runner,
    });
    const th = svc.createThread("g_cards", "UI Card Thread");
    const turn = await svc.sendMessage("g_cards", th.threadId, "帮我看一下最近一次运行失败原因");
    const uiParts = (turn.message?.parts ?? []).filter((p) => p.type === "ui");
    assert.equal(uiParts.length, 1, "AssistantService 必须将工具附带的 uiArtifact 透出为 type='ui' 部件");
    assert.equal(uiParts[0]!.type === "ui" && uiParts[0]!.artifact.meta?.title, "运行诊断 · run-diag-1");
    assertStrictlyWhitelistedArtifact((uiParts[0] as { type: "ui"; artifact: CalciteUiArtifact }).artifact, "AssistantService ui part");
  });
});

test("AI-5：inspect_media_asset 视觉模型返回原生 ImageContent 图像块，文本模型与超限图片优雅降级零 base64 文本膨胀", async () => {
  await withTempWorkspace(async (dir) => {
    const store = new GraphPackageStore(dir);
    const prefabs = new PrefabRegistry({ workspaceDir: dir });
    prefabs.loadAll();
    store.commitVersion({
      schemaVersion: 2,
      id: "g_vision",
      name: "Vision Test",
      profileTags: [],
      version: 1,
      maxLoopCount: 5,
      blackboard: {},
      nodes: {},
      edges: {},
    });

    const pngB64 = makeTinyPngBase64();
    const pngBytes = Buffer.from(pngB64, "base64").length;
    const noop = async () => ({});
    const inspect = {
      listRuns: noop,
      runView: noop,
      runTools: noop,
      listEntries: noop,
      readBlackboard: noop,
      listConfiguredModels: noop,
      inspectMediaAsset: (input: { uri: string; includeBase64Preview?: boolean }) => {
        if (input.uri === "media/huge.png") {
          return {
            uri: input.uri,
            exists: true,
            kind: "image",
            mimeType: "image/png",
            sizeBytes: MAX_VISION_TOOL_IMAGE_BYTES + 1024,
            width: 4096,
            height: 4096,
          };
        }
        return {
          uri: input.uri,
          exists: true,
          kind: "image",
          mimeType: "image/png",
          sizeBytes: pngBytes,
          width: 1,
          height: 1,
          ...(input.includeBase64Preview ? { previewBase64: pngB64 } : {}),
        };
      },
      loadImageAttachment: (input: { uri: string }) => {
        if (input.uri === "media/huge.png") return null;
        return { data: pngB64, mimeType: "image/png" };
      },
    };

    const baseDeps = {
      graphId: "g_vision",
      store,
      prefabs,
      sink: new InMemoryProposalSink(),
      inspect: inspect as never,
    };

    // 1. 视觉模型（supportsVision: true）：返回原生 Pi ImageContent 块 + 紧凑元数据（零 previewBase64 文本倾倒）
    const visionGroup = buildMediaAndSelectionTools(baseDeps, { supportsVision: true });
    const visRes = await visionGroup.inspectMediaAsset.execute(
      "v1",
      { uri: "media/poster.png", includeBase64Preview: true },
      undefined,
      undefined,
      {} as never,
    );
    assert.equal(visRes.content.length, 2, "视觉模型应返回 [text metadata, native image block]");
    const visText = (visRes.content[0] as { type: string; text: string }).text;
    assert.equal(visText.includes(pngB64), false, "文本 JSON 绝不能倾倒原始 base64 字符串");
    const visMeta = JSON.parse(visText) as Record<string, unknown>;
    assert.equal(visMeta.visionImageAttached, true);
    assert.equal(visMeta.previewBase64, undefined);
    assert.match(String(visMeta.sha256 ?? ""), /^[0-9a-f]{64}$/);
    const imgBlock = visRes.content[1] as { type: string; data: string; mimeType: string };
    assert.equal(imgBlock.type, "image");
    assert.equal(imgBlock.mimeType, "image/png");
    assert.equal(imgBlock.data, pngB64);

    // 2. 纯文本模型（supportsVision: false）：零 ImageContent 块 + 零 raw base64 文本倾倒
    const textOnlyGroup = buildMediaAndSelectionTools(baseDeps, { supportsVision: false });
    const txtRes = await textOnlyGroup.inspectMediaAsset.execute(
      "v2",
      { uri: "media/poster.png", includeBase64Preview: true },
      undefined,
      undefined,
      {} as never,
    );
    assert.equal(txtRes.content.length, 1, "纯文本模型不得附带 image 块");
    const txtPayload = (txtRes.content[0] as { text: string }).text;
    assert.equal(txtPayload.includes(pngB64), false, "纯文本模型回退必须杜绝 base64 文本膨胀");
    const txtMeta = JSON.parse(txtPayload) as Record<string, unknown>;
    assert.equal(txtMeta.visionImageAttached, false);
    assert.equal(txtMeta.visionFallbackReason, "text_only_model");
    assert.equal(txtMeta.width, 1);
    assert.equal(txtMeta.height, 1);
    assert.match(String(txtMeta.sha256 ?? ""), /^[0-9a-f]{64}$/);

    // 3. 超限大图片在视觉模型上优雅降级为元数据（零 image 块、零 base64 文本）
    const hugeRes = await visionGroup.inspectMediaAsset.execute(
      "v3",
      { uri: "media/huge.png" },
      undefined,
      undefined,
      {} as never,
    );
    assert.equal(hugeRes.content.length, 1);
    const hugeMeta = JSON.parse((hugeRes.content[0] as { text: string }).text) as Record<string, unknown>;
    assert.equal(hugeMeta.visionImageAttached, false);
    assert.equal(hugeMeta.visionFallbackReason, "image_too_large");

    // 4. 端到端通过 AssistantService.runner.resolveModelCapability 自动透传视觉能力到 inspect_media_asset
    let capturedToolResult: { content: Array<{ type: string; data?: string; mimeType?: string; text?: string }> } | undefined;
    const svc = new AssistantService({
      workspaceDir: dir,
      store,
      prefabs,
      inspect: inspect as never,
      toolGroupMode: "full",
      sessionRunner: {
        resolveModelCapability: () => ({ ok: true, supportsImage: true }),
        async createSession(deps) {
          return {
            async run() {
              const t = deps.tools.find((item) => item.name === "inspect_media_asset")!;
              capturedToolResult = (await t.execute("m1", { uri: "media/poster.png" }, undefined, undefined, {} as never)) as typeof capturedToolResult;
            },
            getActiveToolNames: () => deps.tools.map((t) => t.name),
            getLastAssistantText: () => "已看到图片",
            async dispose() {},
          };
        },
      },
    });
    const th = svc.createThread("g_vision", "Vision E2E");
    await svc.sendMessage("g_vision", th.threadId, "看一下 poster.png");
    assert.equal(capturedToolResult?.content.length, 2);
    assert.equal(capturedToolResult?.content[1]?.type, "image");
    assert.equal(capturedToolResult?.content[1]?.data, pngB64);
  });
});

test("AI-5：现代化流式 web-agent/index.html 静态不变量（零外链 CDN、无硬编码节点、SSE 流式、多媒体画廊、中止与 XSS 防护）", () => {
  const htmlPath = resolve(process.cwd(), "web-agent", "index.html");
  const html = readFileSync(htmlPath, "utf8");

  // 1. 零外部 CDN 依赖
  assert.equal(/<script[^>]+src=["']https?:\/\//i.test(html), false, "禁止引入外部 CDN <script>");
  assert.equal(/<link[^>]+href=["']https?:\/\//i.test(html), false, "禁止引入外部 CDN <link>");
  assert.equal(/@import\s+url\(\s*["']?https?:\/\//i.test(html), false, "禁止引入外部 CDN CSS @import");

  // 2. 彻底移除旧版 hardcoded reply_publish，支持 App Bridge v2 动态配置 + SSE + 产物画廊 + 中止 + 暗亮双主题
  assert.equal(html.includes("reply_publish"), false, "不得硬编码旧 demo 的 reply_publish 节点名");
  assert.ok(html.includes("/__calcite_bridge__/client.js"), "必须加载内置 App Bridge 客户端");
  assert.ok(html.includes("subscribeStream"), "必须订阅实时 SSE 事件流");
  assert.ok(html.includes("node_stream_delta"), "必须处理 node_stream_delta 流式 token");
  assert.ok(html.includes("node_delta"), "必须兼容 node_delta 流式 token");
  assert.ok(html.includes("AbortController"), "必须支持中止/取消进行中的请求");
  assert.ok(html.includes("cancel_run"), "必须在中止时通知 App Bridge 取消运行");
  assert.ok(html.includes('data-theme="light"') || html.includes('[data-theme="light"]'), "必须支持明暗双主题切换");
  assert.ok(html.includes('document.createElement("video")') && html.includes('document.createElement("audio")'), "必须支持内联视频/音频产物画廊");

  // 3. 在沙箱中实测 Markdown 渲染器与 URL 消毒器对 XSS 载荷 100% 免疫
  const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(scriptMatches.length >= 1, "应包含内联客户端脚本");
  const inlineJs = scriptMatches[scriptMatches.length - 1]![1]!;
  const extractFn = (name: string): string => {
    const start = inlineJs.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `缺少函数 ${name}`);
    let depth = 0;
    let inBody = false;
    for (let i = start; i < inlineJs.length; i += 1) {
      const ch = inlineJs[i];
      if (ch === "{") {
        depth += 1;
        inBody = true;
      } else if (ch === "}") {
        depth -= 1;
        if (inBody && depth === 0) return inlineJs.slice(start, i + 1);
      }
    }
    throw new Error(`无法提取函数 ${name}`);
  };

  const sandbox = {
    result: {} as Record<string, unknown>,
  };
  const harness = [
    extractFn("escapeHtml"),
    extractFn("sanitizeLinkUrl"),
    extractFn("sanitizeMediaUrl"),
    extractFn("formatInlineMarkdown"),
    extractFn("renderMarkdownSafe"),
    `result.xssHtml = renderMarkdownSafe('<script>alert(1)</script> <img src=x onerror=alert(1)> [evil](javascript:alert(1)) [ok](https://example.com) **bold**');`,
    `result.badMedia = sanitizeMediaUrl('javascript:alert(1)');`,
    `result.badHtmlData = sanitizeMediaUrl('data:text/html,<script>alert(1)</script>');`,
    `result.okMedia = sanitizeMediaUrl('/assets/out.mp4');`,
  ].join("\n");
  vm.runInNewContext(harness, sandbox);

  const rendered = String(sandbox.result.xssHtml ?? "");
  assert.equal(rendered.includes("<script>"), false, "不得输出未转义的 <script> 标签");
  assert.equal(rendered.includes("<img "), false, "不得输出未转义的 <img> 标签");
  assert.equal(rendered.toLowerCase().includes("javascript:"), false, "必须拦截 javascript: 链接协议");
  assert.ok(rendered.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(rendered.includes('href="https://example.com"'));
  assert.ok(rendered.includes("<strong>bold</strong>"));
  assert.equal(sandbox.result.badMedia, "");
  assert.equal(sandbox.result.badHtmlData, "");
  assert.equal(sandbox.result.okMedia, "/assets/out.mp4");
});
