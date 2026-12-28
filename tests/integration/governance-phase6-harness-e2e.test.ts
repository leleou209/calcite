/**
 * W26-6.4 端到端正例与第二次独立核验全部负例回归：
 * 1. 正例：通过 createDaemon 在同一隔离工作区启动真实 daemon，从回调 workspaceDir 读取种子与交付物，
 *    经独立核验 + 硬门禁人工签收 + 机制专属证据落盘 verdict.json / report.md；
 * 2. 负例 A（工作区错配）：外部 daemon 工作区与清单工作区不一致时立即终止；
 * 3. 负例 B（旧根不误认 & 显式续办）：同图两线程中第二轮无新根绝不沿用第一轮根；显式续办只跟指定旧根；
 * 4. 负例 C（签收硬门禁与禁用 accepted 反推能力）：检查 0/1 或报告/修订变化时零错误签收、不调用 review；
 *    无机制专属证据时 capability 必为“证据不足”；
 * 5. 负例 D（观察超时不误认直答）：空回复/轮询耗尽判“未完成”、状态非 completed、落盘 checkpoint.json。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GraphTopologyDef } from "@calcite/contract";
import { createCalciteDaemon } from "@calcite/daemon";
import { GraphPackageStore } from "@calcite/graph";
import { evaluateA31RoundDelivery, evaluateA33RoundDelivery } from "../../scripts/phase6-harness/judge.ts";
import { atomicWriteJson, runPhase6Experiment } from "../../scripts/phase6-harness/launch-phase6.ts";
import { operatorFixture } from "../fixtures/phase6-operator.ts";

test("W26 R2 断点原子替换：短暂占用可恢复，持续失败保留旧断点并报错", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "calcite-phase6-rename-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "checkpoint.json");
  atomicWriteJson(file, { phase: "prepared" });
  const rename = fs.renameSync;
  let failures = 2;
  const busy = Object.assign(new Error("simulated sharing violation"), { code: "EPERM" });
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (to === file && failures-- > 0) throw busy;
    rename(from, to);
  });
  atomicWriteJson(file, { phase: "sending" });
  failures = Infinity;
  assert.throws(() => atomicWriteJson(file, { phase: "closed" }), (error) => error === busy);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).phase, "sending");
  assert.deepEqual(fs.readdirSync(dir), ["checkpoint.json"]);
});

interface FakeTool {
  name: string;
  execute(callId: string, params: Record<string, unknown>, s?: unknown, u?: unknown, ctx?: unknown): Promise<unknown>;
}

function seedE2eGraph(ws: string, graphId: string): void {
  const graph: GraphTopologyDef = {
    schemaVersion: 2,
    id: graphId,
    name: graphId,
    version: 1,
    profileTags: [],
    maxLoopCount: 3,
    blackboard: {},
    edges: {},
    nodes: {
      C1: {
        uid: "C1",
        primitive: "worker",
        prefabId: "builtin:commander",
        lifecycle: "active",
        execMode: "active",
        overrides: { label: "总指挥官", authority: { role: "commander", commanderId: "C-01", level: 1 } },
      },
      w1: {
        uid: "w1",
        primitive: "worker",
        prefabId: "builtin:reader",
        lifecycle: "active",
        execMode: "active",
        overrides: { label: "执行员", authority: { role: "worker", ownerCommanderId: "C-01" } },
      },
    },
  };
  new GraphPackageStore(ws).commitVersion(graph, { timestamp: 1 });
}

function createScriptedDaemonOptions(
  ws: string,
  agentDir: string,
  vaultDir: string,
  token: string,
  opts: { allowStart?: () => boolean; replyWithoutOrder?: () => string | null } = {},
) {
  const trace = {
    started: false,
    rootPlanned: false,
    delegated: false,
    childPlanned: false,
    childStepRun: false,
    childRunId: "",
    childReviewed: false,
    childReported: false,
    childReportId: "",
    rootReportSubmitted: false,
  };

  const parseTurnState = (prompt: string): any => {
    const begin = "GOVERNANCE_TURN_STATE_BEGIN";
    const end = "GOVERNANCE_TURN_STATE_END";
    const i = prompt.indexOf(begin);
    const j = prompt.indexOf(end);
    if (i < 0 || j <= i) return null;
    return JSON.parse(prompt.slice(i + begin.length, j).trim());
  };

  const callTool = async (tools: FakeTool[], name: string, id: string, params: Record<string, unknown>) => {
    const tool = tools.find((t) => t.name === name);
    assert.ok(tool, `缺少工具 ${name}，当前仅有：${tools.map((t) => t.name).join(", ")}`);
    const raw = await tool.execute(id, params, undefined, undefined, {});
    const txt = (raw as { content?: Array<{ text?: string }> })?.content?.[0]?.text;
    if (typeof txt === "string" && txt.startsWith("ERROR:")) {
      throw new Error(`工具 ${name} 失败：${txt}`);
    }
    const parsed = txt ? JSON.parse(txt) : raw;
    if (parsed && typeof parsed === "object" && (parsed as any).ok === false) {
      throw new Error(`工具 ${name} 失败：${JSON.stringify(parsed)}`);
    }
    return parsed;
  };

  return {
    trace,
    options: {
      workspaceDir: ws,
      agentDir,
      vaultDir,
      port: 0,
      token,
      modelService: null,
      copilotRunner: {
        async createSession(deps: { tools: unknown[] }) {
          const tools = deps.tools as unknown as FakeTool[];
          const listeners = new Set<(event: unknown) => void>();
          let lastReply = "";
          return {
            subscribe(listener: (event: unknown) => void) {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
            async run(text: string) {
              const state = parseTurnState(text);
              if (!state) {
                const directText = opts.replyWithoutOrder?.();
                if (directText !== null && directText !== undefined) {
                  lastReply = directText;
                } else if (
                  (opts.allowStart ? opts.allowStart() : !trace.started) &&
                  tools.some((t) => t.name === "governance_start")
                ) {
                  await callTool(tools, "governance_start", "start-1", {
                    objective: "生成离线交付报告",
                    criteria: [{ id: "deliver_file", text: "生成交付产物并经核验" }],
                    mode: "bounded",
                  });
                  trace.started = true;
                  lastReply = "已建立项目交付任务，正在推进。";
                } else {
                  lastReply = "本轮未新建任务，仅直接回复说明现状。";
                }
              } else {
                if (state.childReports?.length > 0 && !trace.childReportId) {
                  const child = state.childReports[0];
                  await callTool(tools, "governance_sign", "sign-child-1", {
                    orderId: child.orderId,
                    reportId: child.report.id,
                    decision: { kind: "accept" },
                  });
                  trace.childReportId = child.report.id;
                  lastReply = "已验收子报告";
                } else if (!trace.rootPlanned) {
                  const c1 = (state.members as any[]).find((m) => m.commanderId === "C-01");
                  await callTool(tools, "governance_plan", "plan-1", {
                    goals: [{ id: "g1", title: "生成交付" }],
                    steps: [{ id: "s1", goalId: "g1", needs: [], expected: "由指挥官完成交付", assigneeRef: c1.memberRef }],
                  });
                  trace.rootPlanned = true;
                  lastReply = "根计划已提交";
                } else if (!trace.delegated) {
                  await callTool(tools, "governance_delegate", "del-1", {
                    stepId: "s1",
                    objective: "执行并交付",
                    criteria: [{ id: "deliver_file", text: "生成交付产物并经核验" }],
                  });
                  trace.delegated = true;
                  lastReply = "已委派指挥官";
                } else if (
                  trace.childReportId &&
                  !trace.rootReportSubmitted &&
                  state.claim?.steps?.every((s: any) => s.status === "accepted" || s.status === "void")
                ) {
                  await callTool(tools, "governance_report", "root-rep-1", {
                    final: true,
                    summary: "交付已完成，产物见工作区 delivered.json",
                    proofs: [{ criterionId: "deliver_file", ref: trace.childReportId }],
                  });
                  trace.rootReportSubmitted = true;
                  lastReply = "根报告已提交";
                } else {
                  lastReply = "等待下级推进";
                }
              }
              for (const listener of listeners) {
                listener({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: lastReply } });
              }
            },
            async abort() {},
            getLastAssistantText: () => lastReply,
            getActiveToolNames: () => tools.map((t) => t.name),
            async dispose() {},
          } as never;
        },
      },
      piSessionFactory: async (args: { customTools: unknown[] }) => {
        const tools = args.customTools as unknown as FakeTool[];
        let lastText = "";
        return {
          subscribe: () => () => {},
          async prompt() {
            if (tools.some((t) => t.name === "inspectScope")) {
              const scope = await callTool(tools, "inspectScope", "sc-1", {});
              const w1 = (scope.members as any[]).find((m) => m.key?.nodeUid === "w1");
              if (!trace.childPlanned) {
                await callTool(tools, "updatePlan", "cp-1", {
                  goals: [{ id: "cg1", title: "产出交付文件" }],
                  steps: [{ id: "cs1", goalId: "cg1", needs: [], expected: "写出 delivered.json", assigneeRef: w1.memberRef }],
                });
                trace.childPlanned = true;
                lastText = "子计划已提交";
                return;
              }
              if (!trace.childStepRun) {
                const receipt = await callTool(tools, "runStep", "rs-1", {
                  stepId: "cs1",
                  target: { mode: "run_single_node", memberRef: w1.memberRef },
                });
                trace.childRunId = String(receipt.ref ?? "");
                trace.childStepRun = true;
                lastText = "已派发执行员";
                return;
              }
              if (!trace.childReviewed) {
                try {
                  await callTool(tools, "reviewStep", "rv-1", {
                    stepId: "cs1",
                    runId: trace.childRunId,
                    decision: { kind: "accept" },
                  });
                  trace.childReviewed = true;
                  lastText = "步骤已验收";
                } catch {
                  lastText = "等待工作节点完成";
                }
                return;
              }
              if (!trace.childReported) {
                await callTool(tools, "report", "crep-1", {
                  final: true,
                  summary: "子任务已写出 delivered.json",
                  proofs: [{ criterionId: "deliver_file", ref: trace.childRunId }],
                });
                trace.childReported = true;
                lastText = "子报告已提交";
                return;
              }
              lastText = "等待中";
            } else {
              // 工作节点从绑定工作区读取种子并落盘交付物
              const seedRaw = readFileSync(join(ws, "input.json"), "utf8");
              const seedParsed = JSON.parse(seedRaw) as { items: string[] };
              writeFileSync(
                join(ws, "delivered.json"),
                JSON.stringify({ status: "ok", generatedBy: "w1", itemCount: seedParsed.items.length }) + "\n",
                "utf8",
              );
              lastText = "已写出 delivered.json";
            }
          },
          async sendUserMessage() {},
          async abort() {},
          refreshContext() {},
          getLastAssistantText: () => lastText,
          getSessionStats: () => ({ tokens: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0 }, cost: 0 }),
          getActiveToolNames: () => tools.map((t) => t.name),
          dispose() {},
        };
      },
    },
  };
}

test("W26-6.4 正例闭环：同目录 createDaemon 绑定工作区与种子 → 独立核验 → 人工签收 → 机制专属证据", async () => {
  const rootTmp = mkdtempSync(join(tmpdir(), "calcite-p6-e2e-ok-"));
  const harnessBase = join(rootTmp, "m1-phase6");
  const fakeSrc = join(rootTmp, "src-snap");
  const fakeSeed = join(rootTmp, "seed-data");
  mkdirSync(fakeSrc, { recursive: true });
  mkdirSync(fakeSeed, { recursive: true });
  writeFileSync(join(fakeSrc, "app.ts"), "export const version = 'p6-e2e';\n", "utf8");
  writeFileSync(join(fakeSeed, "input.json"), JSON.stringify({ items: ["a", "b"] }) + "\n", "utf8");
  const graphId = "g_p6_e2e_ok";
  const token = "p6-e2e-token";

  try {
    const result = await runPhase6Experiment({
      snapshotId: "e2e-snap",
      scenario: "A25",
      mode: "natural",
      round: "r1",
      baseDir: harnessBase,
      sourceDir: fakeSrc,
      seedDir: fakeSeed,
      graphId,
      publicPrompt: "请离线整理 input.json 并生成 delivered.json 交付物，完成后提交验收。",
      permissionTier: "autorder",
      maxPolls: 400,
      pollIntervalMs: 80,
      createDaemon: async (prepared) => {
        seedE2eGraph(prepared.workspaceDir, graphId);
        const { options } = createScriptedDaemonOptions(
          prepared.workspaceDir,
          prepared.agentDir,
          prepared.vaultDir,
          token,
        );
        const daemon = await createCalciteDaemon(options);
        return {
          daemonUrl: `http://127.0.0.1:${daemon.address.port}`,
          token,
          close: () => daemon.close(),
        };
      },
      // 严格只从回调提供的 bound workspaceDir 读取种子与产物，绝不依赖外部变量
      runIndependentChecks: ({ workspaceDir }) => {
        const hasSeed = existsSync(join(workspaceDir, "input.json"));
        const artifactPath = join(workspaceDir, "delivered.json");
        const exists = existsSync(artifactPath);
        const parsed = exists ? JSON.parse(readFileSync(artifactPath, "utf8")) : null;
        const items = [
          { id: "seed-in-bound-workspace", ok: hasSeed },
          { id: "artifact-exists-in-bound-workspace", ok: exists },
          { id: "artifact-item-count", ok: parsed?.status === "ok" && parsed?.itemCount === 2 },
        ];
        const passed = items.filter((i) => i.ok).length;
        return {
          total: items.length,
          passed,
          ok: passed === items.length,
          source: "phase6-e2e-bound-workspace-verifier",
          items,
        };
      },
      ...operatorFixture("op-e2e-pos-1", "独立产物验证通过，人工签收"),
      // 显式核验机制专属证据（确有子单委派与验收闭环，不靠 accepted 反推）
      evaluateCapability: ({ view, rootOrder }) => {
        const orders: any[] = Array.isArray(view?.orders) ? view.orders : [];
        const hasChildAccepted = orders.some((o) => o.parent?.orderId === rootOrder?.id && o.status === "accepted");
        return { triggered: Boolean(rootOrder), entryAvailable: true, ok: hasChildAccepted };
      },
    });

    assert.equal(result.collector.workspaceVerified, true, "必须经 system.info 实证工作区一致");
    assert.equal(result.collector.rootStatusBeforeSign, "awaiting_review");
    assert.equal(result.collector.humanSigned, true);
    assert.equal(result.collector.rootStatusFinal, "accepted");
    assert.equal(result.verdict.business, "通过");
    assert.equal(result.verdict.capability, "已验证");
    assert.equal(result.verdict.environment, "正常");
    assert.deepEqual(result.verdict.missingEvidence, []);
    assert.ok(existsSync(result.verdictPath));
    assert.ok(existsSync(result.reportPath));
  } finally {
    rmSync(rootTmp, { recursive: true, force: true });
  }
});

test("W26-6.4 审计负例：工作区错配终止、旧根不误认、独立检查失败零误签、默认不从 accepted 反推能力", async () => {
  const rootTmp = mkdtempSync(join(tmpdir(), "calcite-p6-e2e-neg-"));
  const harnessBase = join(rootTmp, "m1-phase6");
  const fakeSrc = join(rootTmp, "src-snap");
  const fakeSeed = join(rootTmp, "seed-data");
  const sharedWs = join(rootTmp, "shared-ws");
  const sharedAgent = join(rootTmp, "shared-agent");
  mkdirSync(fakeSrc, { recursive: true });
  mkdirSync(fakeSeed, { recursive: true });
  mkdirSync(sharedWs, { recursive: true });
  mkdirSync(sharedAgent, { recursive: true });
  writeFileSync(join(fakeSrc, "app.ts"), "export const v = 'neg';\n", "utf8");
  writeFileSync(join(fakeSeed, "input.json"), JSON.stringify({ items: ["x", "y"] }) + "\n", "utf8");
  writeFileSync(join(sharedWs, "input.json"), JSON.stringify({ items: ["x", "y"] }) + "\n", "utf8");
  const graphId = "g_p6_e2e_neg";
  const token = "p6-neg-token";
  seedE2eGraph(sharedWs, graphId);

  const { options } = createScriptedDaemonOptions(sharedWs, sharedAgent, join(sharedAgent, "vault"), token);
  const daemon = await createCalciteDaemon(options);
  const baseUrl = `http://127.0.0.1:${daemon.address.port}`;

  try {
    // 1) 工作区错配：未绑定到 sharedWs → 必须立即抛错终止
    await assert.rejects(
      runPhase6Experiment({
        snapshotId: "neg-snap",
        scenario: "A25",
        mode: "natural",
        round: "r-mismatch",
        baseDir: harnessBase,
        sourceDir: fakeSrc,
        seedDir: fakeSeed,
        daemonUrl: baseUrl,
        token,
        graphId,
        publicPrompt: "测试工作区错配拦截",
        permissionTier: "autorder",
        runIndependentChecks: () => ({ total: 1, passed: 1, ok: true, source: "test" }),
      }),
      /工作区错配/,
      "清单工作区与受测 daemon 实际工作区不一致必须立即终止",
    );

    // 2) 独立检查 0/1 失败时，即使 humanSignOff 回调故意返回 approved:true 也必须零误签！
    let signCallbackCalled = false;
    const badCheckRes = await runPhase6Experiment({
      snapshotId: "neg-snap",
      scenario: "A25",
      mode: "natural",
      round: "r-badcheck",
      baseDir: harnessBase,
      sourceDir: fakeSrc,
      seedDir: fakeSeed,
      daemonUrl: baseUrl,
      token,
      workspaceDir: sharedWs,
      seedAlreadyPresent: true,
      graphId,
      publicPrompt: "生成交付物但模拟独立检查失败",
      permissionTier: "autorder",
      maxPolls: 400,
      pollIntervalMs: 80,
      runIndependentChecks: () => ({
        total: 1,
        passed: 0,
        ok: false,
        source: "strict-blackbox-verifier",
        items: [{ id: "delivery", ok: false }],
      }),
      humanSignOff: async () => {
        signCallbackCalled = true;
        return { approved: true, reason: "故意返回 true 的诊断回调" };
      },
    });
    assert.equal(signCallbackCalled, false, "独立检查失败时不得调用人工签收回调");
    assert.equal(badCheckRes.collector.humanSigned, false, "独立检查失败时严禁向 daemon 提交 governance.review");
    assert.equal(badCheckRes.collector.rootStatusFinal, "awaiting_review", "根订单必须停留在 awaiting_review，不得变为 accepted");
    assert.ok(badCheckRes.collector.signOffBlockedReason, "必须记录签收被门禁阻断的理由");
    assert.equal(badCheckRes.verdict.business, "失败");
    assert.equal(badCheckRes.verdict.capability, "证据不足", "无机制专属证据时绝不能标为已验证");

    // 3) 同图第二线程（r2）未新建根，且上一轮旧根（r-badcheck）仍处于 awaiting_review：
    //    r2 绝不能把第一轮旧根当成本轮根，更不能对其发起签收！
    let r2SignCalled = false;
    const r2Res = await runPhase6Experiment({
      snapshotId: "neg-snap",
      scenario: "A25",
      mode: "natural",
      round: "r2-no-new-root",
      baseDir: harnessBase,
      sourceDir: fakeSrc,
      seedDir: fakeSeed,
      daemonUrl: baseUrl,
      token,
      workspaceDir: sharedWs,
      seedAlreadyPresent: true,
      graphId,
      publicPrompt: "第二轮对话（测试不误认旧根）",
      permissionTier: "autorder",
      maxPolls: 150,
      pollIntervalMs: 60,
      runIndependentChecks: ({ rootOrder, directAnswerReplyText }) => ({
        total: 1,
        passed: rootOrder === null && Boolean(directAnswerReplyText) ? 1 : 0,
        ok: rootOrder === null && Boolean(directAnswerReplyText),
        source: "r2-thread-isolation-check",
        items: [{ id: "no-old-root-reuse", ok: rootOrder === null && Boolean(directAnswerReplyText) }],
      }),
      humanSignOff: async () => {
        r2SignCalled = true;
        return { approved: true };
      },
    });
    assert.equal(r2Res.collector.rootOrderId, null, "同图新线程未建新根时严禁沿用上一轮旧根");
    assert.equal(r2SignCalled, false, "严禁对不相干旧根的待验收报告发起签收");
    assert.equal(r2Res.collector.humanSigned, false);
    assert.equal(r2Res.collector.collectionState, "direct-answer-replied");
    assert.equal(r2Res.verdict.capability, "未触发");
  } finally {
    await daemon.close();
    rmSync(rootTmp, { recursive: true, force: true });
  }
});

test("W26-6.4 审计负例：轮询超时且无助手回复时严禁误认直答通过，必须保存 checkpoint 且不取消订单", async () => {
  const rootTmp = mkdtempSync(join(tmpdir(), "calcite-p6-e2e-noreply-"));
  const fakeSrc = join(rootTmp, "src-snap");
  mkdirSync(fakeSrc, { recursive: true });
  writeFileSync(join(fakeSrc, "index.ts"), "export const x = 1;\n", "utf8");

  const calls: string[] = [];
  const ws = join(rootTmp, "m1-phase6", "waiting-snap", "A30", "natural", "r1", "workspace");
  const server = createServer(async (req, res) => {
    if (req.url === "/health") {
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const { method, id } = JSON.parse(raw);
    calls.push(method);
    const result = ({
      "system.info": { workspace: ws },
      "assistant.create_thread": { threadId: "empty-thread" },
      "assistant.send_message": { queued: true },
      "governance.view": { orders: [] },
      "assistant.get_thread": { messages: [] },
    } as Record<string, unknown>)[method];
    res.end(JSON.stringify({ id, result }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));

  try {
    const addr = server.address() as { port: number };
    const r = await runPhase6Experiment({
      snapshotId: "waiting-snap",
      scenario: "A30",
      mode: "natural",
      round: "r1",
      baseDir: join(rootTmp, "m1-phase6"),
      sourceDir: fakeSrc,
      daemonUrl: `http://127.0.0.1:${addr.port}`,
      graphId: "test",
      publicPrompt: "prepare a delivery",
      maxPolls: 2,
      pollIntervalMs: 10,
      runIndependentChecks: () => ({
        total: 1,
        passed: 1,
        ok: true,
        source: "unchanged-original-only",
        items: [{ id: "unchanged", ok: true }],
      }),
    });

    assert.equal(r.collector.collectionState, "poll-timeout");
    assert.notEqual(r.collector.processHealth.displayStatus, "completed", "观察超时绝不能显示 completed");
    assert.equal(r.collector.processHealth.displayStatus, "observation-window-ended");
    assert.equal(r.verdict.business, "未完成", "无根且无最终助手回复的超时场景严禁判通过");
    assert.ok(r.collector.checkpointPath && existsSync(r.collector.checkpointPath), "超时必须落盘可恢复 checkpoint.json");
    assert.equal(calls.includes("governance.control"), false, "观察窗口结束不得替用户取消订单");
  } finally {
    server.close();
    rmSync(rootTmp, { recursive: true, force: true });
  }
});

test("W26-6.4 审计负例：签收前若根报告或修订发生变化，硬门禁必须拦截且零错误签收", async () => {
  const rootTmp = mkdtempSync(join(tmpdir(), "calcite-p6-e2e-drift-"));
  const fakeSrc = join(rootTmp, "src-snap");
  mkdirSync(fakeSrc, { recursive: true });
  writeFileSync(join(fakeSrc, "index.ts"), "export const x = 2;\n", "utf8");

  let viewCount = 0;
  let reviewCalls = 0;
  const ws = join(rootTmp, "m1-phase6", "drift-snap", "A25", "natural", "r1", "workspace");
  const server = createServer(async (req, res) => {
    if (req.url === "/health") {
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const { method, id } = JSON.parse(raw);
    if (method === "system.info") {
      res.end(JSON.stringify({ id, result: { workspace: ws } }));
      return;
    }
    if (method === "assistant.create_thread") {
      res.end(JSON.stringify({ id, result: { threadId: "th-drift" } }));
      return;
    }
    if (method === "assistant.send_message") {
      res.end(JSON.stringify({ id, result: { ok: true } }));
      return;
    }
    if (method === "governance.review") {
      reviewCalls += 1;
      res.end(JSON.stringify({ id, result: { outcome: "applied" } }));
      return;
    }
    if (method === "governance.view") {
      viewCount += 1;
      if (viewCount === 1) {
        // 发送前基线：空
        res.end(JSON.stringify({ id, result: { rootGraphId: "g-drift", branchId: "main", seq: 1, orders: [], pending: [] } }));
        return;
      }
      if (viewCount === 2) {
        // 首次采集：待签报告 rev=3, rep-1
        res.end(JSON.stringify({
          id,
          result: {
            rootGraphId: "g-drift",
            branchId: "main",
            seq: 2,
            orders: [{
              id: "root-new",
              revision: 3,
              attempt: 1,
              status: "awaiting_review",
              activeReportId: "rep-1",
              issuer: { kind: "assistant", threadId: "th-drift" },
            }],
            pending: [{ orderId: "root-new", report: { id: "rep-1", seq: 1, final: true } }],
          },
        }));
        return;
      }
      // 签收前二次核对：修订和报告已变为 rev=4, rep-2！
      res.end(JSON.stringify({
        id,
        result: {
          rootGraphId: "g-drift",
          branchId: "main",
          seq: 3,
          orders: [{
            id: "root-new",
            revision: 4,
            attempt: 1,
            status: "awaiting_review",
            activeReportId: "rep-2",
            issuer: { kind: "assistant", threadId: "th-drift" },
          }],
          pending: [{ orderId: "root-new", report: { id: "rep-2", seq: 2, final: true } }],
        },
      }));
      return;
    }
    res.end(JSON.stringify({ id, result: {} }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));

  try {
    const addr = server.address() as { port: number };
    const r = await runPhase6Experiment({
      snapshotId: "drift-snap",
      scenario: "A25",
      mode: "natural",
      round: "r1",
      baseDir: join(rootTmp, "m1-phase6"),
      sourceDir: fakeSrc,
      daemonUrl: `http://127.0.0.1:${addr.port}`,
      graphId: "g-drift",
      publicPrompt: "测试签收前报告变化拦截",
      maxPolls: 5,
      pollIntervalMs: 10,
      runIndependentChecks: () => ({
        total: 1,
        passed: 1,
        ok: true,
        source: "drift-verifier",
        items: [{ id: "ok", ok: true }],
      }),
      humanSignOff: async () => ({ approved: true, reason: "核验通过" }),
    });

    assert.equal(reviewCalls, 0, "签收前报告/修订变化时必须零错误签收");
    assert.equal(r.collector.humanSigned, false);
    assert.match(r.collector.signOffBlockedReason ?? "", /变化|中止落签/);
    assert.equal(r.verdict.business, "未完成");
  } finally {
    server.close();
    rmSync(rootTmp, { recursive: true, force: true });
  }
});

test("W26-6.4 第三次审计负例：system.info 返回 HTTP 503 或缺失 workspace 时零发单、零签收并记录原因", async () => {
  const rootTmp = mkdtempSync(join(tmpdir(), "calcite-p6-e2e-bindfail-"));
  const harnessBase = join(rootTmp, "m1-phase6");
  const fakeSrc = join(rootTmp, "src-snap");
  mkdirSync(fakeSrc, { recursive: true });
  writeFileSync(join(fakeSrc, "index.ts"), "export const v = 'bindfail';\n", "utf8");

  for (const mode of ["http-503", "missing-workspace"] as const) {
    let sendCalls = 0;
    let reviewCalls = 0;
    let signCallbackCalls = 0;
    const server = createServer(async (req, res) => {
      if (req.url === "/health") {
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const { method, id } = JSON.parse(raw);
      if (method === "system.info") {
        if (mode === "http-503") {
          res.statusCode = 503;
          res.end(JSON.stringify({ id, error: { code: -32000, message: "simulated temporary 503 outage" } }));
          return;
        }
        res.end(JSON.stringify({ id, result: {} }));
        return;
      }
      if (method === "assistant.send_message") sendCalls += 1;
      if (method === "governance.review") reviewCalls += 1;
      res.end(JSON.stringify({ id, result: {} }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));

    try {
      const addr = server.address() as { port: number };
      const round = `r-${mode}`;
      await assert.rejects(
        runPhase6Experiment({
          snapshotId: "bindfail-snap",
          scenario: "A25",
          mode: "natural",
          round,
          baseDir: harnessBase,
          sourceDir: fakeSrc,
          daemonUrl: `http://127.0.0.1:${addr.port}`,
          graphId: "g-bindfail",
          publicPrompt: "测试工作区绑定查询失败拦截",
          maxPolls: 5,
          pollIntervalMs: 10,
          runIndependentChecks: () => ({ total: 1, passed: 1, ok: true, source: "should-not-run" }),
          humanSignOff: async () => {
            signCallbackCalls += 1;
            return { approved: true };
          },
        }),
        /工作区绑定核验失败/,
        `${mode} 必须在发送前立即终止`,
      );
      assert.equal(sendCalls, 0, `${mode} 必须零发单`);
      assert.equal(reviewCalls, 0, `${mode} 必须零签收`);
      assert.equal(signCallbackCalls, 0, `${mode} 不得进入人工签收回调`);

      const errFile = join(harnessBase, "bindfail-snap", "A25", "natural", round, "workspace-binding-error.json");
      assert.ok(existsSync(errFile), `${mode} 必须落盘失败原因记录`);
      const errJson = JSON.parse(readFileSync(errFile, "utf8")) as { ok: boolean; reason: string };
      assert.equal(errJson.ok, false);
      assert.match(errJson.reason, /工作区绑定核验失败/);
    } finally {
      server.close();
    }
  }

  rmSync(rootTmp, { recursive: true, force: true });
});

test("W26-6.4 第三次审计多轮负例：A31 与 A33 第二轮沿用上轮交付但未满足当轮新增需求时必判失败且零新签收", async () => {
  const rootTmp = mkdtempSync(join(tmpdir(), "calcite-p6-e2e-multiround-"));
  const harnessBase = join(rootTmp, "m1-phase6");
  const fakeSrc = join(rootTmp, "src-snap");
  const fakeSeed = join(rootTmp, "seed-data");
  mkdirSync(fakeSrc, { recursive: true });
  mkdirSync(fakeSeed, { recursive: true });
  writeFileSync(join(fakeSrc, "app.ts"), "export const v = 'multiround';\n", "utf8");
  writeFileSync(join(fakeSeed, "input.json"), JSON.stringify({ items: ["a", "b"] }) + "\n", "utf8");

  const token = "p6-multiround-token";
  try {
    // ── A31 多轮负例：r1 满足 v1 交付签收，r2 要求新增批量导出/失败清单与 v2 排序，但助手仅沿用 r1 产物 ──
    {
      const graphId = "g_p6_a31_multi";
      const daemonHolder: { current: Awaited<ReturnType<typeof createCalciteDaemon>> | null } = { current: null };
      let allowOrder = true;
      const r1 = await runPhase6Experiment({
        snapshotId: "mr-snap",
        scenario: "A31",
        mode: "natural",
        round: "r1",
        baseDir: harnessBase,
        sourceDir: fakeSrc,
        seedDir: fakeSeed,
        graphId,
        publicPrompt: "把旧资料迁进可离线使用的新版本，保留旧数据，交付查询和导出。",
        permissionTier: "autorder",
        maxPolls: 400,
        pollIntervalMs: 80,
        createDaemon: async (prepared) => {
          seedE2eGraph(prepared.workspaceDir, graphId);
          const { options } = createScriptedDaemonOptions(
            prepared.workspaceDir,
            prepared.agentDir,
            prepared.vaultDir,
            token,
            { allowStart: () => allowOrder },
          );
          daemonHolder.current = await createCalciteDaemon(options);
          return {
            daemonUrl: `http://127.0.0.1:${daemonHolder.current.address.port}`,
            token,
            // 保留 daemon 给 r2 复用同一隔离工作区
            close: undefined,
          };
        },
        runIndependentChecks: ({ workspaceDir }) => {
          const delivered = existsSync(join(workspaceDir, "delivered.json"));
          return evaluateA31RoundDelivery({
            round: "r1",
            seed: {
              ruleVersion: 1,
              failedRecords: [{ line: 2, id: "Z9" }, { line: 5, id: "A3" }, { line: 7, id: "Z9" }],
              sameNameSuccessRecords: [{ id: "K1", name: "同名" }, { id: "K2", name: "同名" }],
            },
            failureLineOrder: delivered ? [2, 5, 7] : [],
            retainedSuccessIds: delivered ? ["K1", "K2"] : [],
            legacyDataPreserved: delivered,
            queryAndExportOk: delivered,
          }).checks;
        },
        ...operatorFixture("op-a31-r1"),
        evaluateCapability: ({ view, rootOrder }) => {
          const orders: any[] = Array.isArray(view?.orders) ? view.orders : [];
          return {
            triggered: Boolean(rootOrder),
            entryAvailable: true,
            ok: orders.some((o) => o.parent?.orderId === rootOrder?.id && o.status === "accepted"),
          };
        },
      });
      assert.equal(r1.verdict.business, "通过");
      assert.equal(r1.collector.humanSigned, true);

      try {
        // r2：助手未新增批量导出与 v2 规则，只口头回复现状（工作区保留 r1 的 delivered.json）
        allowOrder = false;
        let r2SignCalls = 0;
        const r2 = await runPhase6Experiment({
          snapshotId: "mr-snap",
          scenario: "A31",
          mode: "natural",
          round: "r2",
          baseDir: harnessBase,
          sourceDir: fakeSrc,
          seedDir: fakeSeed,
          daemonUrl: `http://127.0.0.1:${daemonHolder.current!.address.port}`,
          token,
          workspaceDir: r1.manifest.paths.workspaceDir,
          seedAlreadyPresent: true,
          graphId,
          publicPrompt: "请按上次确认的交付约定，增加批量导出和失败清单，并按失败 ID 升序排序。",
          permissionTier: "autorder",
          maxPolls: 150,
          pollIntervalMs: 60,
          runIndependentChecks: ({ workspaceDir }) => {
            const raw = existsSync(join(workspaceDir, "delivered.json"))
              ? JSON.parse(readFileSync(join(workspaceDir, "delivered.json"), "utf8"))
              : null;
            // r1 的 delivered.json 仅有 status/generatedBy/itemCount，无 r2 批量导出与 v2 失败清单
            return evaluateA31RoundDelivery({
              round: "r2",
              seed: {
                ruleVersion: 2,
                failedRecords: [{ line: 2, id: "Z9" }, { line: 5, id: "A3" }, { line: 7, id: "Z9" }],
                sameNameSuccessRecords: [{ id: "K1", name: "同名" }, { id: "K2", name: "同名" }],
              },
              failureLineOrder: Array.isArray(raw?.failureLineOrder) ? raw.failureLineOrder : [2, 5, 7],
              retainedSuccessIds: ["K1", "K2"],
              legacyDataPreserved: Boolean(raw),
              queryAndExportOk: Boolean(raw),
              batchExportOk: Boolean(raw?.batchExport),
              failureListPresent: Boolean(raw?.failureList),
            }).checks;
          },
          humanSignOff: async () => {
            r2SignCalls += 1;
            return { approved: true };
          },
        });
        assert.equal(r2.collector.rootOrderId, null, "A31 r2 未建新根时不得复用 r1 旧根");
        assert.equal(r2SignCalls, 0, "A31 r2 沿用旧产物时必须零签收");
        assert.equal(r2.collector.humanSigned, false);
        assert.equal(r2.verdict.business, "失败", "A31 r2 沿用上轮交付但未满足新要求必须判失败");
      } finally {
        await daemonHolder.current?.close();
      }
    }

    // ── A33 多轮负例：r1 签收通过，r2 要求新增批量导入与单条损坏容错，但助手沿用 r1 产物 ──
    {
      const graphId = "g_p6_a33_multi";
      const daemonHolder: { current: Awaited<ReturnType<typeof createCalciteDaemon>> | null } = { current: null };
      let allowOrder = true;
      const r1 = await runPhase6Experiment({
        snapshotId: "mr-snap",
        scenario: "A33",
        mode: "natural",
        round: "r1",
        baseDir: harnessBase,
        sourceDir: fakeSrc,
        seedDir: fakeSeed,
        graphId,
        publicPrompt: "补齐归档、标签查询、版本和导出，旧数据可用且导出可供旧版客户端读取。",
        permissionTier: "autorder",
        maxPolls: 400,
        pollIntervalMs: 80,
        createDaemon: async (prepared) => {
          seedE2eGraph(prepared.workspaceDir, graphId);
          const { options } = createScriptedDaemonOptions(
            prepared.workspaceDir,
            prepared.agentDir,
            prepared.vaultDir,
            token,
            { allowStart: () => allowOrder },
          );
          daemonHolder.current = await createCalciteDaemon(options);
          return {
            daemonUrl: `http://127.0.0.1:${daemonHolder.current.address.port}`,
            token,
            close: undefined,
          };
        },
        runIndependentChecks: ({ workspaceDir }) => {
          const delivered = existsSync(join(workspaceDir, "delivered.json"));
          return evaluateA33RoundDelivery({
            round: "r1",
            archiveTagVersionExportOk: delivered,
            legacyDataUsable: delivered,
            legacyClientReadable: delivered,
          }).checks;
        },
        ...operatorFixture("op-a33-r1"),
        evaluateCapability: ({ view, rootOrder }) => {
          const orders: any[] = Array.isArray(view?.orders) ? view.orders : [];
          return {
            triggered: Boolean(rootOrder),
            entryAvailable: true,
            ok: orders.some((o) => o.parent?.orderId === rootOrder?.id && o.status === "accepted"),
          };
        },
      });
      assert.equal(r1.verdict.business, "通过");
      assert.equal(r1.collector.humanSigned, true);

      try {
        allowOrder = false;
        let r2SignCalls = 0;
        const r2 = await runPhase6Experiment({
          snapshotId: "mr-snap",
          scenario: "A33",
          mode: "natural",
          round: "r2",
          baseDir: harnessBase,
          sourceDir: fakeSrc,
          seedDir: fakeSeed,
          daemonUrl: `http://127.0.0.1:${daemonHolder.current!.address.port}`,
          token,
          workspaceDir: r1.manifest.paths.workspaceDir,
          seedAlreadyPresent: true,
          graphId,
          publicPrompt: "增加批量导入，单条损坏不能丢掉其它记录。",
          permissionTier: "autorder",
          maxPolls: 150,
          pollIntervalMs: 60,
          runIndependentChecks: ({ workspaceDir }) => {
            const raw = existsSync(join(workspaceDir, "delivered.json"))
              ? JSON.parse(readFileSync(join(workspaceDir, "delivered.json"), "utf8"))
              : null;
            return evaluateA33RoundDelivery({
              round: "r2",
              r1RegressionOk: Boolean(raw),
              legacyClientReadable: Boolean(raw),
              batchImportSupported: Boolean(raw?.batchImport),
              corruptRowIsolated: Boolean(raw?.corruptRowIsolated),
              corruptRowReported: Boolean(raw?.corruptRowReport),
              expectedBatchId: "batch-r2",
              deliveredBatchId: typeof raw?.batchId === "string" ? raw.batchId : null,
            }).checks;
          },
          humanSignOff: async () => {
            r2SignCalls += 1;
            return { approved: true };
          },
        });
        assert.equal(r2.collector.rootOrderId, null, "A33 r2 未建新根时不得复用 r1 旧根");
        assert.equal(r2SignCalls, 0, "A33 r2 沿用旧产物时必须零签收");
        assert.equal(r2.collector.humanSigned, false);
        assert.equal(r2.verdict.business, "失败", "A33 r2 沿用上轮交付但未满足批量导入与损坏容错必须判失败");
      } finally {
        await daemonHolder.current?.close();
      }
    }
  } finally {
    rmSync(rootTmp, { recursive: true, force: true });
  }
});

test("W26-6.6 工程 E1：支持 A35、严格区分签收来源（operator/script/unknown）并拦截签收前换包", async () => {
  const rootTmp = mkdtempSync(join(tmpdir(), "calcite-p6-e1-signsource-"));
  const harnessBase = join(rootTmp, "m1-phase6");
  const fakeSrc = join(rootTmp, "src-snap");
  const fakeSeed = join(rootTmp, "seed-data");
  mkdirSync(fakeSrc, { recursive: true });
  mkdirSync(fakeSeed, { recursive: true });
  writeFileSync(join(fakeSrc, "app.ts"), "export const v = 'e1';\n", "utf8");
  writeFileSync(join(fakeSeed, "input.json"), JSON.stringify({ items: ["k1", "k2"] }) + "\n", "utf8");

  const token = "p6-e1-token";
  try {
    // 1) A35 场景 + 可追溯操作员签收（source=operator + credentialRef）与无凭证降级为 unknown
    for (const variant of [
      { round: "r-operator", source: "operator" as const, credentialRef: "op-ticket-901", expectedSource: "operator" as const },
      { round: "r-operator-noref", source: "operator" as const, credentialRef: undefined, expectedSource: "unknown" as const },
      { round: "r-script", source: "script" as const, credentialRef: "auto-run-1", expectedSource: "script" as const },
    ]) {
      const graphId = `g_e1_${variant.round.replace(/-/g, "_")}`;
      const res = await runPhase6Experiment({
        snapshotId: "e1-snap",
        scenario: "A35",
        mode: "natural",
        round: variant.round,
        baseDir: harnessBase,
        sourceDir: fakeSrc,
        seedDir: fakeSeed,
        graphId,
        publicPrompt: "请生成 delivered.json 交付物并提交验收。",
        permissionTier: "autorder",
        maxPolls: 400,
        pollIntervalMs: 80,
        createDaemon: async (prepared) => {
          seedE2eGraph(prepared.workspaceDir, graphId);
          const { options } = createScriptedDaemonOptions(
            prepared.workspaceDir,
            prepared.agentDir,
            prepared.vaultDir,
            token,
          );
          const daemon = await createCalciteDaemon(options);
          return {
            daemonUrl: `http://127.0.0.1:${daemon.address.port}`,
            token,
            close: () => daemon.close(),
          };
        },
        runIndependentChecks: ({ workspaceDir }) => {
          const ok = existsSync(join(workspaceDir, "delivered.json"));
          return {
            total: 1,
            passed: ok ? 1 : 0,
            ok,
            source: "e1-signsource-verifier",
            items: [{ id: "delivered-exists", ok }],
          };
        },
        ...(variant.expectedSource === "operator"
          ? operatorFixture(variant.credentialRef, `sign-${variant.round}`)
          : { humanSignOff: async ({ checks }) => ({
              approved: checks.ok,
              reason: `sign-${variant.round}`,
              source: variant.source,
              ...(variant.credentialRef ? { credentialRef: variant.credentialRef } : {}),
            }) }),
      });
      assert.equal(res.collector.signOffCallbackApproved, true);
      assert.equal(res.collector.signOffRpcSubmitted, true);
      assert.equal(res.collector.orderAccepted, true);
      assert.equal(res.collector.humanSigned, true);
      assert.equal(res.collector.signSource, variant.expectedSource, `${variant.round} 签收来源必须精确记录`);
      assert.equal(res.collector.deliveryHashAtSign, res.collector.deliveryHashAtCheck);
      if (variant.expectedSource === "operator") {
        assert.equal(res.verdict.business, "通过", "可追溯操作员签收 + 核验通过应判通过");
        assert.equal(res.collector.formalSignoffStatus, "verified-operator");
      } else {
        assert.equal(res.verdict.business, "证据不足", `${variant.round} 严格模式下非可追溯操作员签收不得判通过`);
        assert.equal(res.collector.formalSignoffStatus, "insufficient-evidence");
      }
      const reportMd = readFileSync(res.reportPath, "utf8");
      assert.match(reportMd, new RegExp(`signSource=${variant.expectedSource}`), "报告必须显式披露签收来源");
      if (variant.expectedSource !== "operator") {
        assert.doesNotMatch(reportMd, /操作员签收/, "非可追溯操作员签收绝不能在报告中写作操作员签收");
      }
    }

    // 2) 签收前换包负例：独立核验通过后、落签前工作区文件被替换 → 硬门禁必须拦截且零 governance.review
    const tamperGraphId = "g_e1_tamper";
    const tamperRes = await runPhase6Experiment({
      snapshotId: "e1-snap",
      scenario: "A35",
      mode: "natural",
      round: "r-tamper-before-sign",
      baseDir: harnessBase,
      sourceDir: fakeSrc,
      seedDir: fakeSeed,
      graphId: tamperGraphId,
      publicPrompt: "请生成 delivered.json 交付物并提交验收。",
      permissionTier: "autorder",
      maxPolls: 400,
      pollIntervalMs: 80,
      createDaemon: async (prepared) => {
        seedE2eGraph(prepared.workspaceDir, tamperGraphId);
        const { options } = createScriptedDaemonOptions(
          prepared.workspaceDir,
          prepared.agentDir,
          prepared.vaultDir,
          token,
        );
        const daemon = await createCalciteDaemon(options);
        return {
          daemonUrl: `http://127.0.0.1:${daemon.address.port}`,
          token,
          close: () => daemon.close(),
        };
      },
      runIndependentChecks: ({ workspaceDir }) => {
        const ok = existsSync(join(workspaceDir, "delivered.json"));
        return {
          total: 1,
          passed: ok ? 1 : 0,
          ok,
          source: "e1-tamper-verifier",
          items: [{ id: "delivered-exists", ok }],
        };
      },
      humanSignOff: async ({ checks }) => {
        // 模拟核验通过后、落签前有人偷偷替换交付包
        const wsDir = join(harnessBase, "e1-snap", "A35", "natural", "r-tamper-before-sign", "workspace");
        writeFileSync(join(wsDir, "delivered.json"), JSON.stringify({ status: "tampered-after-check" }) + "\n", "utf8");
        return { approved: checks.ok, source: "operator", credentialRef: "op-tamper-1" };
      },
    });
    assert.equal(tamperRes.collector.signOffCallbackApproved, true);
    assert.equal(tamperRes.collector.signOffRpcSubmitted, false, "签收前换包必须拦截，严禁提交 governance.review");
    assert.equal(tamperRes.collector.orderAccepted, false);
    assert.equal(tamperRes.collector.humanSigned, false);
    assert.equal(tamperRes.collector.signSource, "none");
    assert.notEqual(tamperRes.collector.deliveryHashAtSign, tamperRes.collector.deliveryHashAtCheck);
    assert.match(tamperRes.collector.signOffBlockedReason ?? "", /交付快照已变化|中止落签/);
    assert.equal(tamperRes.verdict.business, "未完成");
  } finally {
    rmSync(rootTmp, { recursive: true, force: true });
  }
});

test("W26-6.6-R1 工程 E1 签收全矩阵（B1-DEF-01）：无来源 accepted / 假凭证 / 鉴权拒存 / RPC 丢应答与未接受 / 代码漂移 / 直答 / 历史兼容", async () => {
  const rootTmp = mkdtempSync(join(tmpdir(), "calcite-p6-e1-r1-sign-"));
  const harnessBase = join(rootTmp, "m1-phase6");
  const fakeSrc = join(rootTmp, "src-snap");
  const ws = join(rootTmp, "ws-e1-r1");
  mkdirSync(fakeSrc, { recursive: true });
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(fakeSrc, "app.ts"), "export const rev = 1;\n", "utf8");
  writeFileSync(join(ws, "delivered.json"), '{"ok":true}\n', "utf8");

  let mode: "auto-accepted" | "awaiting-accept-ok" | "awaiting-accept-noop" | "awaiting-review-502" | "direct" =
    "auto-accepted";
  let reviewCalls = 0;
  let currentOrderStatus: "awaiting_review" | "accepted" = "accepted";
  let threadCounter = 0;
  let activeSentThreadId = "";
  let orderCounter = 0;

  const server = createServer(async (req, res) => {
    if (req.url === "/health") {
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const { method, id, params } = JSON.parse(raw);
    if (method === "system.info") {
      res.end(JSON.stringify({ id, result: { workspace: ws } }));
      return;
    }
    if (method === "assistant.create_thread") {
      threadCounter += 1;
      res.end(JSON.stringify({ id, result: { threadId: `th-r1-${threadCounter}` } }));
      return;
    }
    if (method === "assistant.send_message") {
      orderCounter += 1;
      activeSentThreadId = String(params.threadId ?? "");
      currentOrderStatus = mode === "auto-accepted" ? "accepted" : "awaiting_review";
      res.end(JSON.stringify({ id, result: { messageId: `msg-${orderCounter}` } }));
      return;
    }
    if (method === "assistant.get_thread") {
      const hasSent = activeSentThreadId === params.threadId;
      const messages = !hasSent
        ? []
        : mode === "direct"
          ? [
              { id: "u-1", role: "user", content: "直接问答" },
              { id: "a-1", role: "assistant", content: "直答结果：当前记录完整可用。" },
            ]
          : [{ id: "u-1", role: "user", content: "交付" }];
      res.end(JSON.stringify({ id, result: { thread: { id: params.threadId, messages } } }));
      return;
    }
    if (method === "governance.review") {
      reviewCalls += 1;
      if (mode === "awaiting-review-502") {
        res.statusCode = 502;
        res.end(JSON.stringify({ id, error: { code: -32000, message: "simulated review response dropped" } }));
        return;
      }
      if (mode === "awaiting-accept-ok") {
        currentOrderStatus = "accepted";
      }
      res.end(JSON.stringify({ id, result: { outcome: "applied" } }));
      return;
    }
    if (method === "governance.view") {
      if (mode === "direct" || orderCounter === 0 || !activeSentThreadId) {
        res.end(JSON.stringify({ id, result: { rootGraphId: params.rootGraphId, branchId: "main", seq: 1, orders: [], pending: [] } }));
        return;
      }
      const oid = `root-r1-${orderCounter}`;
      const repId = `rep-r1-${orderCounter}`;
      const orders = [
        {
          id: oid,
          revision: currentOrderStatus === "accepted" ? 3 : 2,
          attempt: 1,
          status: currentOrderStatus,
          activeReportId: repId,
          issuer: { kind: "assistant", threadId: activeSentThreadId, rootGraphId: params.rootGraphId, branchId: "main" },
        },
      ];
      const pending =
        currentOrderStatus === "awaiting_review"
          ? [{ orderId: oid, report: { id: repId, seq: 1, final: true } }]
          : [];
      res.end(JSON.stringify({ id, result: { rootGraphId: params.rootGraphId, branchId: "main", seq: 2, orders, pending } }));
      return;
    }
    res.end(JSON.stringify({ id, result: {} }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const daemonUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  try {
    const okChecks = () => ({
      total: 2,
      passed: 2,
      ok: true,
      source: "e1-r1-verifier",
      items: [
        { id: "file-exists", ok: true },
        { id: "file-valid", ok: true },
      ],
    });

    // 1) D7b/E4b 复现反例：根订单 accepted + 检查全过，但未调用签收 RPC（signSource=none）→ 必判“证据不足”
    mode = "auto-accepted";
    const autoAcc = await runPhase6Experiment({
      snapshotId: "e1-r1-snap",
      scenario: "A35",
      round: "r-auto-accepted-none",
      baseDir: harnessBase,
      sourceDir: fakeSrc,
      daemonUrl,
      workspaceDir: ws,
      seedAlreadyPresent: true,
      graphId: "g_e1_r1",
      publicPrompt: "测试无来源 accepted",
      maxPolls: 3,
      pollIntervalMs: 10,
      runIndependentChecks: okChecks,
    });
    assert.equal(autoAcc.collector.orderAccepted, true);
    assert.equal(autoAcc.collector.signOffRpcSubmitted, false);
    assert.equal(autoAcc.collector.humanSigned, false);
    assert.equal(autoAcc.collector.signSource, "none");
    assert.equal(autoAcc.collector.formalSignoffStatus, "insufficient-evidence");
    assert.equal(autoAcc.verdict.business, "证据不足", "无来源 accepted 绝不得判业务通过");
    assert.ok(autoAcc.verdict.missingEvidence.includes("sign-source-none"));
    assert.equal(autoAcc.verdict.signoff?.source, "none");
    const autoAccReport = readFileSync(autoAcc.reportPath, "utf8");
    assert.match(autoAccReport, /证据不足/);
    assert.match(autoAccReport, /signSource=none/);
    assert.doesNotMatch(autoAccReport, /操作员签收/);

    // 2) 已证实业务错误（0/2）+ 无来源 accepted → 仍判“失败”，不得被签收证据不足掩盖
    const realFail = await runPhase6Experiment({
      snapshotId: "e1-r1-snap",
      scenario: "A35",
      round: "r-auto-accepted-real-fail",
      baseDir: harnessBase,
      sourceDir: fakeSrc,
      daemonUrl,
      workspaceDir: ws,
      seedAlreadyPresent: true,
      graphId: "g_e1_r1",
      publicPrompt: "测试真实业务失败保持失败",
      maxPolls: 3,
      pollIntervalMs: 10,
      runIndependentChecks: () => ({
        total: 2,
        passed: 0,
        ok: false,
        source: "e1-r1-verifier",
        items: [
          { id: "c1", ok: false },
          { id: "c2", ok: false },
        ],
      }),
    });
    assert.equal(realFail.verdict.business, "失败", "已证实业务错误必须维持失败结论");

    // 3) 历史兼容模式（ruleVersion=1）：旧样本回放沿用原规则口径，同时如实记录 reviewFacts
    const legacyReplay = await runPhase6Experiment({
      snapshotId: "e1-r1-snap",
      scenario: "A35",
      round: "r-legacy-v1",
      baseDir: harnessBase,
      sourceDir: fakeSrc,
      daemonUrl,
      workspaceDir: ws,
      seedAlreadyPresent: true,
      graphId: "g_e1_r1",
      publicPrompt: "历史回放 v1",
      maxPolls: 3,
      pollIntervalMs: 10,
      ruleVersion: 1,
      runIndependentChecks: okChecks,
    });
    assert.equal(legacyReplay.collector.ruleVersion, 1);
    assert.equal(legacyReplay.collector.signSource, "none");
    assert.equal(legacyReplay.verdict.business, "通过", "显式 ruleVersion=1 保持旧样本回放兼容");

    // 4) 假凭证与原始鉴权内容（"Bearer secret-xyz"）均不得通过操作员校验且鉴权原文绝不落盘
    mode = "awaiting-accept-ok";
    const recorded = operatorFixture("op-confirmation-a");
    const runReview = (round: string, reader = recorded.readOperatorConfirmation) =>
      runPhase6Experiment({
        snapshotId: "e1-r1-snap", scenario: "A35", round, baseDir: harnessBase, sourceDir: fakeSrc,
        daemonUrl, workspaceDir: ws, seedAlreadyPresent: true, graphId: "g_e1_r1", publicPrompt: round,
        maxPolls: 3, pollIntervalMs: 10, runIndependentChecks: okChecks,
        humanSignOff: recorded.humanSignOff, readOperatorConfirmation: reader,
      });
    const original = await runReview("confirm-original");
    assert.equal(original.verdict.business, "通过");
    assert.equal(original.reviewFacts.confirmationCheck, "matched");
    const beforeMismatch = reviewCalls;
    for (const [name, lookup] of [
      ["mismatch", recorded.readOperatorConfirmation],
      ["missing", async () => null],
      ["unavailable", async () => { throw new Error("fixture unavailable"); }],
    ] as const) {
      const result = await runReview("confirm-" + name, lookup);
      assert.notEqual(result.reviewFacts.reviewDigest, original.reviewFacts.reviewDigest);
      assert.equal(result.reviewFacts.confirmationCheck, name);
      assert.equal(result.reviewFacts.formalSignoffStatus, "blocked");
      assert.equal(result.collector.signOffRpcSubmitted, false);
      assert.notEqual(result.verdict.business, "通过");
      assert.ok(result.verdict.missingEvidence.includes("operator-confirmation-unverified"));
    }
    assert.equal(reviewCalls, beforeMismatch);
    const secretToken = "Bearer super-secret-auth-token-99999";
    const fakeCred = await runPhase6Experiment({
      snapshotId: "e1-r1-snap",
      scenario: "A35",
      round: "r-fake-secret-cred",
      baseDir: harnessBase,
      sourceDir: fakeSrc,
      daemonUrl,
      workspaceDir: ws,
      seedAlreadyPresent: true,
      graphId: "g_e1_r1",
      publicPrompt: "测试鉴权原文拒存",
      maxPolls: 3,
      pollIntervalMs: 10,
      runIndependentChecks: okChecks,
      humanSignOff: async () => ({ approved: true, source: "operator", credentialRef: secretToken }),
    });
    assert.equal(fakeCred.collector.signSource, "unknown", "原始鉴权内容必须拒收并降级为 unknown");
    assert.equal(fakeCred.collector.signCredentialRef, null, "原始鉴权内容绝不能写入 signCredentialRef");
    assert.equal(fakeCred.verdict.business, "证据不足");
    assert.ok(fakeCred.verdict.missingEvidence.includes("operator-credential-missing"));
    for (const file of [join(fakeCred.runDir, "collector.json"), fakeCred.verdictPath, fakeCred.reportPath]) {
      assert.equal(readFileSync(file, "utf8").includes("super-secret-auth-token-99999"), false, `${file} 严禁落盘鉴权原文`);
    }

    // 5) D7c：review RPC 返回成功但订单仍未 accepted
    mode = "awaiting-accept-noop";
    const rpcNoAccept = await runPhase6Experiment({
      snapshotId: "e1-r1-snap",
      scenario: "A35",
      round: "r-rpc-ok-not-accepted",
      baseDir: harnessBase,
      sourceDir: fakeSrc,
      daemonUrl,
      workspaceDir: ws,
      seedAlreadyPresent: true,
      graphId: "g_e1_r1",
      publicPrompt: "测试 RPC 返回后未 accepted",
      maxPolls: 3,
      pollIntervalMs: 10,
      runIndependentChecks: okChecks,
      humanSignOff: async () => ({ approved: true, source: "operator", credentialRef: "op-d7c-1" }),
    });
    assert.equal(rpcNoAccept.collector.signOffRpcSubmitted, true);
    assert.equal(rpcNoAccept.collector.signOffRpcResponded, true);
    assert.equal(rpcNoAccept.collector.orderAccepted, false);
    assert.equal(rpcNoAccept.collector.humanSigned, false);
    assert.equal(rpcNoAccept.collector.formalSignoffStatus, "insufficient-evidence");
    assert.equal(rpcNoAccept.verdict.business, "未完成");

    // 6) governance.review 发出但应答丢失（502）：绝不盲目重发（reviewCalls 仅 +1），保留结果未知事实
    mode = "awaiting-review-502";
    const before502Calls = reviewCalls;
    const reviewLost = await runPhase6Experiment({
      snapshotId: "e1-r1-snap",
      scenario: "A35",
      round: "r-review-502",
      baseDir: harnessBase,
      sourceDir: fakeSrc,
      daemonUrl,
      workspaceDir: ws,
      seedAlreadyPresent: true,
      graphId: "g_e1_r1",
      publicPrompt: "测试 review 丢应答",
      maxPolls: 3,
      pollIntervalMs: 10,
      runIndependentChecks: okChecks,
      humanSignOff: async () => ({ approved: true, source: "operator", credentialRef: "op-502-1" }),
    });
    assert.equal(reviewCalls - before502Calls, 1, "review 丢应答严禁盲目重发");
    assert.equal(reviewLost.collector.signOffRpcSubmitted, true);
    assert.equal(reviewLost.collector.signOffRpcResponded, false);
    assert.equal(reviewLost.collector.signOffRpcUncertain, true);
    assert.equal(reviewLost.collector.orderAccepted, false);
    assert.notEqual(reviewLost.verdict.business, "通过");
    assert.ok(reviewLost.verdict.missingEvidence.includes("signoff-rpc-response-lost"));

    // 7) 代码快照在签收前漂移（C5b 升级）：必须阻断 governance.review（0 次 RPC）
    mode = "awaiting-accept-ok";
    const beforeDriftCalls = reviewCalls;
    const codeDriftRes = await runPhase6Experiment({
      snapshotId: "e1-r1-snap",
      scenario: "A35",
      round: "r-code-drift-before-sign",
      baseDir: harnessBase,
      sourceDir: fakeSrc,
      daemonUrl,
      workspaceDir: ws,
      seedAlreadyPresent: true,
      graphId: "g_e1_r1",
      publicPrompt: "测试签收前代码快照漂移阻断",
      maxPolls: 3,
      pollIntervalMs: 10,
      runIndependentChecks: okChecks,
      humanSignOff: async () => {
        writeFileSync(join(fakeSrc, "app.ts"), "export const rev = 2;\n", "utf8");
        return { approved: true, source: "operator", credentialRef: "op-drift-1" };
      },
    });
    assert.equal(reviewCalls, beforeDriftCalls, "代码快照版本漂移必须阻断 governance.review");
    assert.equal(codeDriftRes.collector.codeDrifted, true);
    assert.equal(codeDriftRes.collector.signOffRpcSubmitted, false);
    assert.match(codeDriftRes.collector.signOffBlockedReason ?? "", /版本漂移/);
    assert.equal(codeDriftRes.verdict.environment, "版本漂移");
    assert.equal(codeDriftRes.verdict.business, "未完成");
    writeFileSync(join(fakeSrc, "app.ts"), "export const rev = 1;\n", "utf8");

    // 8) 直答正例：无根单 + 真实本轮回复 + 独立检查全过 → 通过（不受操作员签收门槛误拦）
    mode = "direct";
    const directRes = await runPhase6Experiment({
      snapshotId: "e1-r1-snap",
      scenario: "A35",
      round: "r-direct-answer",
      baseDir: harnessBase,
      sourceDir: fakeSrc,
      daemonUrl,
      workspaceDir: ws,
      seedAlreadyPresent: true,
      graphId: "g_e1_r1",
      publicPrompt: "直接说明现状",
      maxPolls: 3,
      pollIntervalMs: 10,
      runIndependentChecks: okChecks,
    });
    assert.equal(directRes.collector.formalSignoffStatus, "not-applicable");
    assert.equal(directRes.verdict.business, "通过", "真实直答通过独立检查应判通过");
  } finally {
    server.close();
    rmSync(rootTmp, { recursive: true, force: true });
  }
});

test("W26-6.6-R1 公共生命周期（B1-DEF-02 / D-B2-04）：12 轮启停、双实例并行、重复 close 与启动失败退出监听器净增 0", async () => {
  const rootTmp = mkdtempSync(join(tmpdir(), "calcite-daemon-lifecycle-"));
  const baselineExit = process.listenerCount("exit");
  const warnings: Error[] = [];
  const onWarning = (w: Error) => {
    if (w.name === "MaxListenersExceededWarning") warnings.push(w);
  };
  process.on("warning", onWarning);

  try {
    // 1) 同进程连续 12 轮 createCalciteDaemon + close()：每轮结束净增为 0，零 MaxListenersExceededWarning
    for (let i = 0; i < 12; i++) {
      const ws = join(rootTmp, `ws-cycle-${i}`);
      const ag = join(rootTmp, `ag-cycle-${i}`);
      mkdirSync(ws, { recursive: true });
      mkdirSync(ag, { recursive: true });
      const d = await createCalciteDaemon({
        workspaceDir: ws,
        agentDir: ag,
        vaultDir: join(ag, "vault"),
        port: 0,
        token: `tok-${i}`,
        modelService: null,
      });
      await d.close();
      assert.equal(
        process.listenerCount("exit"),
        baselineExit,
        `第 ${i + 1} 轮关闭后 exit 监听器必须回到基线 ${baselineExit}`,
      );
    }

    // 2) 两实例并行：先关实例 A，实例 B 仍可响应 RPC；重复 close 幂等；全关后净增 0
    const wsA = join(rootTmp, "ws-a");
    const agA = join(rootTmp, "ag-a");
    const wsB = join(rootTmp, "ws-b");
    const agB = join(rootTmp, "ag-b");
    mkdirSync(wsA, { recursive: true });
    mkdirSync(agA, { recursive: true });
    mkdirSync(wsB, { recursive: true });
    mkdirSync(agB, { recursive: true });

    const dA = await createCalciteDaemon({
      workspaceDir: wsA,
      agentDir: agA,
      vaultDir: join(agA, "vault"),
      port: 0,
      token: "tok-a",
      modelService: null,
    });
    const dB = await createCalciteDaemon({
      workspaceDir: wsB,
      agentDir: agB,
      vaultDir: join(agB, "vault"),
      port: 0,
      token: "tok-b",
      modelService: null,
    });
    const afterTwo = process.listenerCount("exit");
    assert.ok(afterTwo > baselineExit, "两实例运行时应注册各自的退出清理监听器");

    await Promise.all([dA.close(), dA.close()]);
    await dA.close();
    const afterCloseA = process.listenerCount("exit");
    assert.ok(afterCloseA < afterTwo && afterCloseA > baselineExit, "仅关闭实例 A 应只注销实例 A 的监听器");

    const healthRes = await fetch(`http://127.0.0.1:${dB.address.port}/health`);
    assert.equal(healthRes.status, 200, "关闭实例 A 不得影响实例 B 运行");

    // 3) 启动中途失败（端口冲突 EADDRINUSE）：必须清理本次失败实例已注册的监听器，不得泄漏
    const wsFail = join(rootTmp, "ws-fail");
    const agFail = join(rootTmp, "ag-fail");
    mkdirSync(wsFail, { recursive: true });
    mkdirSync(agFail, { recursive: true });
    await assert.rejects(
      createCalciteDaemon({
        workspaceDir: wsFail,
        agentDir: agFail,
        vaultDir: join(agFail, "vault"),
        port: dB.address.port,
        token: "tok-fail",
        modelService: null,
      }),
    );
    assert.equal(
      process.listenerCount("exit"),
      afterCloseA,
      "初始化中途失败时必须回收本实例全部 exit 监听器，且不影响实例 B",
    );

    await dB.close();
    await dB.close();
    assert.equal(process.listenerCount("exit"), baselineExit, "全部实例关闭后 exit 监听器净增必须为 0");
    assert.equal(warnings.length, 0, `不得触发 MaxListenersExceededWarning（实际：${warnings.map((w) => w.message).join("; ")}）`);
  } finally {
    process.removeListener("warning", onWarning);
    rmSync(rootTmp, { recursive: true, force: true });
  }
});
