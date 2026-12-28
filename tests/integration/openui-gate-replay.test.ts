import test from "node:test";
import assert from "node:assert/strict";
import type { CompiledNodePlan, GateDecision, GateRequest } from "@calcite/contract";
import { CompareJudgeExecutor, GateNodeExecutor } from "@calcite/node-agent";
import { materializeOpenUiParts } from "@calcite/copilot";
import { createGateRequest, resolveGateRequest } from "@calcite/supervision";
import { buildVerdictChecklistUi, evaluateUiArtifact } from "@calcite/openui";

function makeNodePlan(
  overrides: Partial<Omit<CompiledNodePlan, "config">> & { config?: Partial<CompiledNodePlan["config"]> },
): CompiledNodePlan {
  return {
    uid: "gate_1",
    primitive: "gate",
    configHash: "cfg-hash",
    config: {
      snapshotBeforeRun: false,
      retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
      ...overrides.config,
    },
    incoming: [],
    outgoing: [],
    ...overrides,
  } as CompiledNodePlan;
}

test("GateNodeExecutor: builds OpenUI console from uiTemplate, formats partial verdict rejection, and freezes uiArtifact", async () => {
  const verdictUi = buildVerdictChecklistUi({
    title: "验收审查",
    items: [
      { id: "c1", criterion: "单测全绿", status: "pass", evidence: "pnpm test" },
      { id: "c2", criterion: "暗色对比度", status: "fail", evidence: "glareWhite=2" },
    ],
  });

  const node = makeNodePlan({
    uid: "gate_review",
    config: {
      snapshotBeforeRun: false,
      retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
      gate: {
        promptTemplate: "请复核 {nodeUid}",
        allowEditPayload: true,
        uiMode: "dsl",
        uiTemplate: verdictUi.dsl,
      },
    },
  });

  let capturedReq: GateRequest | undefined;
  const executor = new GateNodeExecutor(node, {
    graphId: "g1",
    runId: "r1",
    branchId: "main",
    workspaceDir: process.cwd(),
  });

  const result = await executor.execute({
    node,
    input: "验收上下文",
    entry: 1,
    blackboardSlice: {},
    cwd: process.cwd(),
    hooks: {
      askGate: async (req): Promise<GateDecision> => {
        capturedReq = req;
        return {
          requestId: req.id,
          action: "reject",
          itemDecisions: {
            c1: { decision: "approve" },
            c2: { decision: "reject", note: "修复弹窗白底" },
          },
          uiState: { comment: "仅修第 2 项" },
          decidedAt: 1000,
        };
      },
    },
  });

  assert.ok(capturedReq?.uiArtifact);
  assert.equal(capturedReq?.uiArtifact?.format, "openui-v1");
  assert.equal(result.verdict, "REJECT");
  assert.ok(result.reason?.includes("[c2] 修复弹窗白底"));
  assert.ok(!result.reason?.includes("[c1]"));
  assert.ok(result.uiArtifact?.interactionState);
  assert.equal(result.uiArtifact?.interactionState?._decisionAction, "reject");
  assert.equal(
    (result.uiArtifact?.interactionState?.itemDecisions as Record<string, { decision: string }>)?.c2?.decision,
    "reject",
  );
});

test("CompareJudgeExecutor: attaches $data-bound OptionCompare uiArtifact and freezes chosen option for replay", async () => {
  const node = makeNodePlan({
    uid: "judge_cmp",
    primitive: "judge",
    config: {
      snapshotBeforeRun: false,
      retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
      verifier: { mode: "compare_picker", selectionMode: "single" },
    },
  });

  let capturedReq: GateRequest | undefined;
  const executor = new CompareJudgeExecutor(node, {
    graphId: "g1",
    runId: "r2",
    branchId: "main",
    workspaceDir: process.cwd(),
  });

  const result = await executor.execute({
    node,
    input: "",
    entry: 1,
    blackboardSlice: {},
    cwd: process.cwd(),
    portInputs: {
      in: [
        { fromNodeUid: "w1", content: "方案一详细实现", attachments: [] },
        { fromNodeUid: "w2", content: "方案二精简实现", attachments: [] },
      ],
    },
    hooks: {
      askGate: async (req): Promise<GateDecision> => {
        capturedReq = req;
        return {
          requestId: req.id,
          action: "route",
          route: req.options?.[1],
          reason: "方案二更简洁",
          decidedAt: 2000,
        };
      },
    },
  });

  assert.ok(capturedReq?.uiArtifact);
  const evalRes = evaluateUiArtifact(capturedReq!.uiArtifact!);
  assert.equal(evalRes.diagnostics.length, 0);
  assert.equal(result.verdict, "PASS");
  assert.equal(result.content, "方案二精简实现");
  assert.ok(result.uiArtifact);
  assert.equal(result.uiArtifact?.interactionState?.comment, "方案二更简洁");
});

test("supervision domain: createGateRequest & resolveGateRequest preserve and freeze uiArtifact interactionState", () => {
  const ui = buildVerdictChecklistUi({
    title: "审批单",
    items: [{ id: "a", criterion: "检查项 A", status: "pass" }],
  });
  const pending = createGateRequest({
    graphId: "g1",
    runId: "r1",
    branchId: "main",
    nodeUid: "gate_1",
    prompt: "请审批",
    currentPayload: "hello",
    allowEditPayload: true,
    uiArtifact: ui,
    now: 100,
  });
  assert.ok(pending.uiArtifact);

  const answered = resolveGateRequest(pending, {
    action: "approve",
    formValues: { threshold: 0.9 },
    uiState: { comment: "已核验" },
    decidedAt: 200,
  });
  assert.equal(answered.status, "answered");
  assert.equal(answered.uiArtifact?.interactionState?.threshold, 0.9);
  assert.equal(answered.uiArtifact?.interactionState?.comment, "已核验");
});

test("materializeOpenUiParts: converts valid closed openui fences to ui parts and degrades invalid blocks safely", () => {
  const parts = materializeOpenUiParts(
    [
      {
        type: "text",
        text: [
          "前导说明",
          "```openui",
          'root = Stack([Section("效率体检"), Metric("总耗时", "1.1s")])',
          "```",
          "后置说明",
          "```openui",
          "root = BrokenSyntax((( ",
          "```",
        ].join("\n"),
      },
    ],
    12345,
  );

  assert.equal(parts.length, 4);
  assert.equal(parts[0]?.type, "text");
  assert.equal(parts[1]?.type, "ui");
  if (parts[1]?.type === "ui") {
    assert.equal(parts[1].artifact.format, "openui-v1");
    assert.ok(parts[1].artifact.summaryText?.includes("效率体检"));
  }
  assert.equal(parts[2]?.type, "text");
  // Invalid block falls back safely to plain text
  assert.equal(parts[3]?.type, "text");
});
