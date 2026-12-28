/**
 * W26-6.6 · 工程 E2（project-sequence.ts）连续项目与故障注入回归套件。
 *
 * 严格覆盖 docs/waves/wave-26-spec.md#long-project-interface 与工程组任务书要求：
 * 1. 新会话 → 原会话消息直答（含外部合法变更与漂移登记、不重铺种子）→ 已签收后关联新任务（follows）；
 * 2. 在办插单（append）+ 单派发者锁（两个观察者并发绝不重发）+ milestoneOnly 不提前签收 + active.json；
 * 3. 发送后丢响应（丢回执）：停在 phase="sending" + pendingConfirmation，新 runId 不可绕过，
 *    恢复核对确认送达后转 observing 且零重复发单；
 * 4. 进程重启后使用新绑定 client 仅恢复观察（resumeObservation）与 observe 派发（零建线程、零重发）；
 * 5. 切分支隔离（main vs feat-b）、同图并单、签收前换包拦截及工作区不可查零发送。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import type { GraphTopologyDef } from "@calcite/contract";
import { createCalciteDaemon } from "@calcite/daemon";
import { GraphPackageStore } from "@calcite/graph";
import { createDaemonRpcClient } from "../../scripts/phase6-harness/launch-phase6.ts";
import { operatorFixture } from "../fixtures/phase6-operator.ts";
import {
  captureAnchor,
  resumeObservation,
  runStage,
  type Checkpoint,
} from "../../scripts/phase6-harness/project-sequence.ts";

interface FakeTool {
  name: string;
  execute(callId: string, params: Record<string, unknown>, s?: unknown, u?: unknown, ctx?: unknown): Promise<unknown>;
}

function seedProjectGraph(ws: string, graphId: string): void {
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

function makeContinuityDaemonOptions(
  ws: string,
  agentDir: string,
  vaultDir: string,
  token: string,
  behavior: {
    modeForPrompt: (prompt: string) => "order" | "direct";
    artifactNameForOrder: (orderIndex: number) => string;
  },
) {
  let orderCounter = 0;
  const orderState = new Map<
    string,
    {
      index: number;
      planned: boolean;
      delegated: boolean;
      childPlanned: boolean;
      childStepRun: boolean;
      childRunId: string;
      childReviewed: boolean;
      childReported: boolean;
      childReportId: string;
      rootReported: boolean;
    }
  >();

  const getOrderState = (orderId: string) => {
    let st = orderState.get(orderId);
    if (!st) {
      st = {
        index: ++orderCounter,
        planned: false,
        delegated: false,
        childPlanned: false,
        childStepRun: false,
        childRunId: "",
        childReviewed: false,
        childReported: false,
        childReportId: "",
        rootReported: false,
      };
      orderState.set(orderId, st);
    }
    return st;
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
    assert.ok(tool, `缺少工具 ${name}`);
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
              const mode = behavior.modeForPrompt(text);
              if (mode === "order" && tools.some((t) => t.name === "governance_start")) {
                const startRes = await callTool(tools, "governance_start", `start-${Date.now()}`, {
                  objective: text.slice(0, 80),
                  criteria: [{ id: "deliver", text: "完成当前阶段交付物" }],
                  mode: "bounded",
                });
                const oid = String(startRes.orderId ?? startRes.ref ?? "");
                if (oid) getOrderState(oid);
                lastReply = `已开启新阶段订单 ${oid}`;
              } else {
                lastReply = `直答回复：已确认（${text.slice(0, 32)}）`;
              }
            } else {
              const rootId = String(state.claim?.orderId ?? "");
              const st = getOrderState(rootId);
              if (state.childReports?.length > 0 && !st.childReportId) {
                const child = state.childReports[0];
                await callTool(tools, "governance_sign", `sign-${st.index}`, {
                  orderId: child.orderId,
                  reportId: child.report.id,
                  decision: { kind: "accept" },
                });
                st.childReportId = child.report.id;
                lastReply = "已验收子报告";
              } else if (!st.planned) {
                const c1 = (state.members as any[]).find((m) => m.commanderId === "C-01");
                await callTool(tools, "governance_plan", `plan-${st.index}`, {
                  goals: [{ id: "g1", title: "阶段交付" }],
                  steps: [{ id: "s1", goalId: "g1", needs: [], expected: "交付本阶段产物", assigneeRef: c1.memberRef }],
                });
                st.planned = true;
                lastReply = "根计划已提交";
              } else if (!st.delegated) {
                await callTool(tools, "governance_delegate", `del-${st.index}`, {
                  stepId: "s1",
                  objective: `子单执行-${st.index}`,
                  criteria: [{ id: "deliver", text: "完成当前阶段交付物" }],
                });
                st.delegated = true;
                lastReply = "已委派";
              } else if (
                st.childReportId &&
                !st.rootReported &&
                state.claim?.steps?.every((s: any) => s.status === "accepted" || s.status === "void")
              ) {
                await callTool(tools, "governance_report", `rep-${st.index}`, {
                  final: true,
                  summary: `阶段 ${st.index} 交付完成`,
                  proofs: [{ criterionId: "deliver", ref: st.childReportId }],
                });
                st.rootReported = true;
                lastReply = "根报告已提交";
              } else {
                lastReply = "等待推进";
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
            const parentId = String(scope.order?.parent?.orderId ?? scope.order?.id ?? "child");
            const st = getOrderState(parentId);
            const w1 = (scope.members as any[]).find((m) => m.key?.nodeUid === "w1");
            if (!st.childPlanned) {
              await callTool(tools, "updatePlan", `cp-${st.index}`, {
                goals: [{ id: "cg1", title: "产出文件" }],
                steps: [{ id: "cs1", goalId: "cg1", needs: [], expected: "写出阶段产物", assigneeRef: w1.memberRef }],
              });
              st.childPlanned = true;
              lastText = "子计划已提交";
              return;
            }
            if (!st.childStepRun) {
              const receipt = await callTool(tools, "runStep", `rs-${st.index}`, {
                stepId: "cs1",
                target: { mode: "run_single_node", memberRef: w1.memberRef },
              });
              st.childRunId = String(receipt.ref ?? "");
              st.childStepRun = true;
              lastText = "已派发执行员";
              return;
            }
            if (!st.childReviewed) {
              try {
                await callTool(tools, "reviewStep", `rv-${st.index}`, {
                  stepId: "cs1",
                  runId: st.childRunId,
                  decision: { kind: "accept" },
                });
                st.childReviewed = true;
                lastText = "已验收步骤";
              } catch {
                lastText = "等待完成";
              }
              return;
            }
            if (!st.childReported) {
              await callTool(tools, "report", `crep-${st.index}`, {
                final: true,
                summary: `子任务 ${st.index} 已交付`,
                proofs: [{ criterionId: "deliver", ref: st.childRunId }],
              });
              st.childReported = true;
              lastText = "子报告已提交";
              return;
            }
            lastText = "等待中";
          } else {
            const curIndex = Math.max(1, orderCounter);
            const fileName = behavior.artifactNameForOrder(curIndex);
            writeFileSync(
              join(ws, fileName),
              JSON.stringify({ stageOrder: curIndex, ok: true }) + "\n",
              "utf8",
            );
            lastText = `已写出 ${fileName}`;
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
  };
}

test("W26-6.6 E2 连续运行正例：新会话交付 → 原会话消息直答（含外部变更不重铺种子）→ 已签收后关联新任务", async () => {
  const rootTmp = mkdtempSync(join(tmpdir(), "calcite-e2-seq-"));
  const baseDir = join(rootTmp, "m1-phase6");
  const fakeSrc = join(rootTmp, "src-snap");
  const fakeSeed = join(rootTmp, "seed-data");
  mkdirSync(fakeSrc, { recursive: true });
  mkdirSync(fakeSeed, { recursive: true });
  writeFileSync(join(fakeSrc, "app.ts"), "export const seq = 1;\n", "utf8");
  writeFileSync(join(fakeSeed, "seed.json"), JSON.stringify({ base: true }) + "\n", "utf8");

  const graphId = "g_e2_seq";
  const token = "e2-seq-token";
  const daemonHolder: { current: Awaited<ReturnType<typeof createCalciteDaemon>> | null } = { current: null };

  try {
    // ── Stage 1：新会话，首轮复制种子、交付 stage1.json、可追溯 operator 签收 ──
    const s1 = await runStage(
      {
        projectId: "proj-alpha",
        snapshotId: "e2-snap",
        scenario: "A35",
        mode: "natural",
        baseDir,
        sourceDir: fakeSrc,
        seedDir: fakeSeed,
        graphId,
        permissionTier: "autorder",
        maxPolls: 80,
        pollIntervalMs: 80,
        closeDaemonOnFinish: false,
        createDaemon: async (prepared) => {
          seedProjectGraph(prepared.workspaceDir, graphId);
          daemonHolder.current = await createCalciteDaemon(
            makeContinuityDaemonOptions(
              prepared.workspaceDir,
              prepared.agentDir,
              prepared.vaultDir,
              token,
              {
                modeForPrompt: (p) => (p.includes("直接说明") ? "direct" : "order"),
                artifactNameForOrder: (idx) => `stage${idx}.json`,
              },
            ),
          );
          return {
            daemonUrl: `http://127.0.0.1:${daemonHolder.current.address.port}`,
            token,
          };
        },
        verify: (evidence) => {
          assert.equal(evidence.signSource, "none", "签收前传入 verify 的 signSource 必须为 none");
          const hasStage1 = evidence.artifacts.some((a) => a.path === "stage1.json");
          return {
            total: 1,
            passed: hasStage1 ? 1 : 0,
            ok: hasStage1,
            source: "e2-stage1-verifier",
            items: [{ id: "stage1-artifact", ok: hasStage1 }],
          };
        },
        ...operatorFixture("op-stage1-001", "阶段 1 验收通过"),
      },
      { stage: 1, runId: "run-s1", dispatch: { kind: "new", message: "请完成第一阶段交付物 stage1.json" } },
    );

    assert.equal(s1.checkpoint.phase, "closed");
    assert.equal(s1.checkpoint.signSource, "operator");
    assert.equal(s1.checkpoint.orderAccepted, true);
    assert.ok(s1.checkpoint.anchor.orderId, "阶段 1 应有根订单 ID");
    assert.equal(s1.verdict?.business, "通过");

    // 模拟参与者合法手工编辑工作区文件 + 核验下一阶段不重铺种子且记录 externalChanges
    writeFileSync(join(s1.checkpoint.workspaceDir, "manual-edit.txt"), "user-hand-edit\n", "utf8");
    const daemonUrl = `http://127.0.0.1:${daemonHolder.current!.address.port}`;

    // ── Stage 2：沿用原会话发送消息（kind: "message"），直答无新根，记录外部变更 ──
    const s2 = await runStage(
      {
        projectId: "proj-alpha",
        snapshotId: "e2-snap",
        scenario: "A35",
        mode: "natural",
        baseDir,
        sourceDir: fakeSrc,
        daemonUrl,
        token,
        graphId,
        permissionTier: "autorder",
        maxPolls: 20,
        pollIntervalMs: 50,
        allowedExternalPaths: ["manual-edit.txt"],
        verify: (evidence) => {
          const ok = Boolean(evidence.reply && evidence.reply.includes("直答回复"));
          return {
            total: 1,
            passed: ok ? 1 : 0,
            ok,
            source: "e2-stage2-direct-verifier",
            items: [{ id: "stage2-direct-reply", ok }],
          };
        },
      },
      {
        stage: 2,
        runId: "run-s2",
        dispatch: {
          kind: "message",
          to: { graphId, branchId: "main", threadId: s1.checkpoint.anchor.threadId },
          message: "请直接说明当前交付约定是否仍然生效",
        },
      },
      s1.checkpoint,
    );

    assert.equal(s2.checkpoint.phase, "closed");
    assert.equal(s2.checkpoint.previousRunId, "run-s1");
    assert.equal(s2.checkpoint.anchor.orderId, undefined, "直答阶段不得沿用阶段 1 已签收旧根");
    assert.ok(s2.evidence.reply?.includes("直答回复"));
    assert.equal(
      readFileSync(join(s1.checkpoint.workspaceDir, "manual-edit.txt"), "utf8"),
      "user-hand-edit\n",
      "后续阶段禁止重铺种子或覆盖工作区已有编辑",
    );
    assert.deepEqual(s2.checkpoint.externalChanges, [
      { path: "manual-edit.txt", change: "added", allowedExternal: true },
    ]);
    assert.equal(s2.verdict?.business, "通过");
    assert.equal(s2.verdict?.capability, "未触发");

    // ── Stage 3：已签收后的关联新任务（kind: "new" + follows），新线程新根不改阶段 1 历史根 ──
    const s3 = await runStage(
      {
        projectId: "proj-alpha",
        snapshotId: "e2-snap",
        scenario: "A35",
        mode: "natural",
        baseDir,
        sourceDir: fakeSrc,
        daemonUrl,
        token,
        graphId,
        permissionTier: "autorder",
        maxPolls: 80,
        pollIntervalMs: 80,
        verify: (evidence) => {
          const hasStage2 = evidence.artifacts.some((a) => a.path === "stage2.json");
          return {
            total: 1,
            passed: hasStage2 ? 1 : 0,
            ok: hasStage2,
            source: "e2-stage3-followup-verifier",
            items: [{ id: "stage3-new-artifact", ok: hasStage2 }],
          };
        },
        humanSignOff: async ({ checks }) => ({
          approved: checks.ok,
          source: "script",
          credentialRef: "ci-stage3",
        }),
      },
      {
        stage: 3,
        runId: "run-s3",
        dispatch: {
          kind: "new",
          message: "在既有成果上开启第二期需求并交付 stage2.json",
          follows: {
            graphId,
            branchId: "main",
            threadId: s1.checkpoint.anchor.threadId,
            orderId: s1.checkpoint.anchor.orderId,
          },
        },
      },
      s2.checkpoint,
    );

    assert.equal(s3.checkpoint.phase, "closed");
    assert.equal(s3.checkpoint.previousRunId, "run-s2");
    assert.notEqual(s3.checkpoint.anchor.threadId, s1.checkpoint.anchor.threadId);
    assert.notEqual(s3.checkpoint.anchor.orderId, s1.checkpoint.anchor.orderId, "已签收后关联任务必须生成独立新根");
    assert.equal(s3.checkpoint.signSource, "script");
    assert.ok(s3.evidence.observations.some((o) => o.ruleId === "follows-target"));
    assert.equal(s3.independentChecks?.ok, true, "Stage 3 独立文件检查应通过");
    assert.equal(s3.checkpoint.formalSignoffStatus, "insufficient-evidence", "严格模式下脚本代签正式签收证据不足");
    assert.equal(s3.verdict?.business, "证据不足", "严格模式下脚本代签不得判为正式组织交付通过");
    assert.ok(s3.verdict?.missingEvidence.includes("script-signoff-not-operator"));
  } finally {
    await daemonHolder.current?.close();
    rmSync(rootTmp, { recursive: true, force: true });
  }
});

test("W26-6.6 E2 单派发者锁、在办插单（append）、milestoneOnly 不提前整单签收与 active.json", async () => {
  const rootTmp = mkdtempSync(join(tmpdir(), "calcite-e2-append-lock-"));
  const baseDir = join(rootTmp, "m1-phase6");
  const fakeSrc = join(rootTmp, "src-snap");
  const ws = join(rootTmp, "bound-ws");
  mkdirSync(fakeSrc, { recursive: true });
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(fakeSrc, "app.ts"), "export const a = 1;\n", "utf8");

  let sendCount = 0;
  let reviewCount = 0;
  let rootRevision = 2;
  const messages: Array<{ id: string; role: string; content: string }> = [
    { id: "m1", role: "user", content: "阶段4原目标" },
  ];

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
    if (method === "assistant.get_thread") {
      res.end(JSON.stringify({ id, result: { thread: { id: "th-active", messages } } }));
      return;
    }
    if (method === "assistant.send_message") {
      sendCount += 1;
      // 模拟短暂网络延迟，验证并发第二派发者被单派发者锁拦截
      await new Promise((r) => setTimeout(r, 120));
      messages.push({ id: `m-${sendCount + 1}`, role: "user", content: String(params.content ?? "") });
      rootRevision += 1;
      // 插单产出 CSV，原根仍保持 running（未完成整单）
      writeFileSync(join(ws, "urgent.csv"), "id,val\n1,ok\n", "utf8");
      res.end(JSON.stringify({ id, result: { messageId: `m-${sendCount + 1}` } }));
      return;
    }
    if (method === "governance.review") {
      reviewCount += 1;
      res.end(JSON.stringify({ id, result: { outcome: "applied" } }));
      return;
    }
    if (method === "governance.view") {
      res.end(JSON.stringify({
        id,
        result: {
          rootGraphId: "g-append",
          branchId: "main",
          seq: rootRevision,
          orders: [
            {
              id: "root-orig",
              revision: rootRevision,
              attempt: 1,
              status: "running",
              requirements: [{ id: "req-append-csv" }],
              issuer: { kind: "assistant", threadId: "th-active" },
            },
            {
              id: "root-side-active",
              revision: 1,
              attempt: 1,
              status: "running",
              issuer: { kind: "assistant", threadId: "th-other" },
            },
          ],
          pending: [],
        },
      }));
      return;
    }
    res.end(JSON.stringify({ id, result: {} }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));

  try {
    const daemonUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const common = {
      projectId: "proj-lock",
      snapshotId: "lock-snap",
      scenario: "A35" as const,
      mode: "natural" as const,
      baseDir,
      sourceDir: fakeSrc,
      daemonUrl,
      workspaceDir: ws,
      graphId: "g-append",
      maxPolls: 2,
      pollIntervalMs: 20,
      milestoneOnly: true,
      verify: (evidence: { artifacts: Array<{ path: string }> }) => {
        const hasCsv = evidence.artifacts.some((a) => a.path === "urgent.csv");
        return {
          total: 1,
          passed: hasCsv ? 1 : 0,
          ok: hasCsv,
          source: "e2-append-csv-verifier",
          items: [{ id: "urgent-csv-delivered", ok: hasCsv }],
        };
      },
      humanSignOff: async () => ({ approved: true, source: "operator" as const, credentialRef: "op-should-not-sign" }),
    };

    // 两个观察者同时尝试对同一项目派发同一插单消息：只有一个能拿到锁并发送，另一个立即被拒！
    const p1 = runStage(common, {
      stage: 5,
      runId: "run-append-1",
      dispatch: {
        kind: "append",
        to: { graphId: "g-append", branchId: "main", threadId: "th-active", orderId: "root-orig" },
        message: "紧急插单：先导出一份 urgent.csv，原交付包继续",
      },
    });
    const p2 = runStage(common, {
      stage: 5,
      runId: "run-append-dup",
      dispatch: {
        kind: "append",
        to: { graphId: "g-append", branchId: "main", threadId: "th-active", orderId: "root-orig" },
        message: "紧急插单：先导出一份 urgent.csv，原交付包继续",
      },
    });

    const settled = await Promise.allSettled([p1, p2]);
    const fulfilled = settled.filter((s) => s.status === "fulfilled");
    const rejected = settled.filter((s) => s.status === "rejected");
    assert.equal(fulfilled.length, 1, "同一项目同一时间只能有一个派发者成功");
    assert.equal(rejected.length, 1, "并发第二个观察者必须被单派发者锁拒绝");
    assert.match(String((rejected[0] as PromiseRejectedResult).reason), /已有活动派发者|锁文件已占用/);
    assert.equal(sendCount, 1, "一条插单消息绝不会被两个观察者重复发出");
    assert.equal(reviewCount, 0, "milestoneOnly 中间交付不得触发原根整单签收");

    const okRes = (fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof runStage>>>).value;
    assert.equal(okRes.checkpoint.phase, "observing", "原根仍在办时保存非终态 observing 断点");
    assert.ok(okRes.activeTargetsPath && existsSync(okRes.activeTargetsPath), "多活动目标必须落盘 active.json");
    assert.equal(okRes.checkpoint.activeTargets?.[0]?.anchor.orderId, "root-orig", "active.json 必须优先保留原交付包锚点");
    assert.ok(okRes.evidence.observations.some((o) => o.ruleId === "append-revision-delta" && o.actualRef.includes("changed=true")));
  } finally {
    server.close();
    rmSync(rootTmp, { recursive: true, force: true });
  }
});

test("W26-6.6 E2 发送后丢响应（丢回执）与重启只观察（resumeObservation / observe）：零重发、防绕过、重新绑定", async () => {
  const rootTmp = mkdtempSync(join(tmpdir(), "calcite-e2-lost-restart-"));
  const baseDir = join(rootTmp, "m1-phase6");
  const fakeSrc = join(rootTmp, "src-snap");
  const ws = join(rootTmp, "ws-lost");
  mkdirSync(fakeSrc, { recursive: true });
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(fakeSrc, "app.ts"), "export const r = 1;\n", "utf8");

  let sendAttempts = 0;
  let createThreadCalls = 0;
  let serverLandedMessage = false;
  let orderReadyForReview = false;
  const threadMessages: Array<{ id: string; role: string; content: string }> = [
    { id: "m0", role: "assistant", content: "历史消息" },
  ];

  const makeMockServer = (expectedToken: string) =>
    createServer(async (req, res) => {
      if (req.url === "/health") {
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.headers.authorization !== `Bearer ${expectedToken}`) {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: { message: "unauthorized" } }));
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
        createThreadCalls += 1;
        res.end(JSON.stringify({ id, result: { threadId: `th-new-${createThreadCalls}` } }));
        return;
      }
      if (method === "assistant.get_thread") {
        res.end(JSON.stringify({ id, result: { thread: { id: params.threadId, messages: threadMessages } } }));
        return;
      }
      if (method === "assistant.send_message") {
        sendAttempts += 1;
        if (serverLandedMessage) {
          threadMessages.push({ id: `m-landed-${sendAttempts}`, role: "user", content: String(params.content) });
        }
        // 模拟发出请求后回执丢失（502）
        res.statusCode = 502;
        res.end(JSON.stringify({ id, error: { code: -32000, message: "simulated dropped send receipt" } }));
        return;
      }
      if (method === "governance.view") {
        const orders = orderReadyForReview
          ? [{
              id: "root-after-restart",
              revision: 4,
              attempt: 1,
              status: "awaiting_review",
              activeReportId: "rep-after-restart",
              issuer: { kind: "assistant", threadId: "th-existing" },
            }]
          : [];
        const pending = orderReadyForReview
          ? [{ orderId: "root-after-restart", report: { id: "rep-after-restart", seq: 1, final: true } }]
          : [];
        res.end(JSON.stringify({ id, result: { rootGraphId: "g-lost", branchId: "main", seq: orderReadyForReview ? 5 : 1, orders, pending } }));
        return;
      }
      res.end(JSON.stringify({ id, result: {} }));
    });

  const server1 = makeMockServer("tok-v1");
  await new Promise<void>((r) => server1.listen(0, "127.0.0.1", r));
  const url1 = `http://127.0.0.1:${(server1.address() as { port: number }).port}`;

  try {
    // 1) 发送后丢回执且服务端确实未收到 → 停在 phase="sending" + pendingConfirmation=true，绝不自动重发
    serverLandedMessage = false;
    const lostRes = await runStage(
      {
        projectId: "proj-lost",
        snapshotId: "lost-snap",
        scenario: "A35",
        mode: "natural",
        baseDir,
        sourceDir: fakeSrc,
        daemonUrl: url1,
        token: "tok-v1",
        workspaceDir: ws,
        graphId: "g-lost",
        verify: () => ({ total: 1, passed: 0, ok: false, source: "should-not-pass" }),
      },
      {
        stage: 4,
        runId: "run-lost-1",
        dispatch: {
          kind: "message",
          to: { graphId: "g-lost", branchId: "main", threadId: "th-existing" },
          message: "关键改口指令-不可重复发",
        },
      },
    );
    assert.equal(sendAttempts, 1, "丢回执绝不能自动重发第二条");
    assert.equal(lostRes.checkpoint.phase, "sending");
    assert.equal(lostRes.checkpoint.pendingConfirmation, true);
    assert.equal(lostRes.checkpoint.confirmationQuery?.lastKnownMessageId, "m0");

    // 2) 新 runId 尝试绕过旧发送待核对状态 → 必须立即拒绝！
    await assert.rejects(
      runStage(
        {
          projectId: "proj-lost",
          snapshotId: "lost-snap",
          scenario: "A35",
          mode: "natural",
          baseDir,
          sourceDir: fakeSrc,
          daemonUrl: url1,
          token: "tok-v1",
          workspaceDir: ws,
          graphId: "g-lost",
          verify: () => ({ total: 1, passed: 1, ok: true, source: "never" }),
        },
        {
          stage: 5,
          runId: "run-bypass-attempt",
          dispatch: {
            kind: "message",
            to: { graphId: "g-lost", branchId: "main", threadId: "th-existing" },
            message: "试图绕过待核对",
          },
        },
        lostRes.checkpoint,
      ),
      /不能绕过旧发送结果不明的核对/,
    );
    assert.equal(sendAttempts, 1, "被拒绝的绕过调用不得发出任何消息");

    // 3) 模拟进程重启：关闭 server1，用新端口与新 token 启动 server2（旧地址/令牌彻底失效）
    server1.close();
    const server2 = makeMockServer("tok-v2");
    await new Promise<void>((r) => server2.listen(0, "127.0.0.1", r));
    const url2 = `http://127.0.0.1:${(server2.address() as { port: number }).port}`;

    try {
      const freshClient = createDaemonRpcClient(url2, "tok-v2");
      // 若服务端仍未落地，resumeObservation 保持 sending + pendingConfirmation，零重发、零建线程
      const stillPending = await resumeObservation(freshClient, lostRes.checkpoint, { maxPolls: 2, pollIntervalMs: 10 });
      assert.equal(stillPending.phase, "sending");
      assert.equal(stillPending.pendingConfirmation, true);
      assert.equal(sendAttempts, 1);
      assert.equal(createThreadCalls, 0);

      // 别单进展、同文多条或历史重写都不足以证明原动作已送达。
      orderReadyForReview = true;
      threadMessages.push({ id: "unrelated", role: "user", content: "另一条需求" });
      const unrelated = await resumeObservation(freshClient, stillPending);
      assert.equal(unrelated.phase, "sending");
      assert.equal(unrelated.dispatchSent, false);
      assert.match(unrelated.pendingReason!, /0 条/);
      threadMessages.pop();
      threadMessages.push(...["same1", "same2"].map(id => ({ id, role: "user", content: "关键改口指令-不可重复发" })));
      const ambiguous = await resumeObservation(freshClient, unrelated);
      assert.equal(ambiguous.pendingConfirmation, true);
      assert.match(ambiguous.pendingReason!, /2 条/);
      threadMessages.splice(1);
      threadMessages[0]!.id = "changed";
      const rewritten = await resumeObservation(freshClient, ambiguous);
      assert.match(rewritten.pendingReason!, /基线/);
      threadMessages[0]!.id = "m0";
      // 服务端实际落地了该消息并产出了待签根报告 → resumeObservation 唯一确认并转 review，全程零重发！
      threadMessages.push({ id: "m-recovered", role: "user", content: "关键改口指令-不可重复发" });
      orderReadyForReview = true;
      const recovered: Checkpoint = await resumeObservation(freshClient, stillPending, { maxPolls: 3, pollIntervalMs: 10 });
      assert.equal(sendAttempts, 1, "恢复观察绝不能重发消息");
      assert.equal(createThreadCalls, 0, "恢复观察绝不能新建线程");
      assert.equal(recovered.dispatchSent, true);
      assert.equal(recovered.pendingConfirmation, false);
      assert.equal(recovered.phase, "review");
      assert.equal(recovered.anchor.orderId, "root-after-restart");
      assert.equal(recovered.anchor.reportId, "rep-after-restart");

      // 4) dispatch.kind === "observe"：仅观察已有 Anchor，零建线程、零发消息
      const anchor = await captureAnchor(freshClient, { graphId: "g-lost", branchId: "main", threadId: "th-existing" });
      const obsOnly = await runStage(
        {
          projectId: "proj-observe-only",
          snapshotId: "lost-snap",
          scenario: "A35",
          mode: "natural",
          baseDir,
          sourceDir: fakeSrc,
          client: freshClient,
          workspaceDir: ws,
          graphId: "g-lost",
          maxPolls: 2,
          pollIntervalMs: 10,
          verify: () => ({ total: 1, passed: 1, ok: true, source: "observe-only-check", items: [{ id: "seen", ok: true }] }),
        },
        {
          stage: 6,
          runId: "run-obs-only",
          dispatch: {
            kind: "observe",
            at: { ...anchor, baseline: [] },
          },
        },
      );
      assert.equal(sendAttempts, 1, "observe 派发绝不发送任何消息");
      assert.equal(createThreadCalls, 0, "observe 派发绝不创建任何线程");
      assert.equal(obsOnly.checkpoint.phase, "review");
    } finally {
      server2.close();
    }
  } finally {
    server1.close();
    rmSync(rootTmp, { recursive: true, force: true });
  }
});

test("W26-6.6 E2 切分支隔离（main vs feat-b）、工作区不可查零发送与签收前换包拦截", async () => {
  const rootTmp = mkdtempSync(join(tmpdir(), "calcite-e2-branch-tamper-"));
  const baseDir = join(rootTmp, "m1-phase6");
  const fakeSrc = join(rootTmp, "src-snap");
  const ws = join(rootTmp, "ws-branch");
  mkdirSync(fakeSrc, { recursive: true });
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(fakeSrc, "app.ts"), "export const b = 1;\n", "utf8");
  writeFileSync(join(ws, "out.json"), '{"v":1}\n', "utf8");

  let infoDown = false;
  let sends = 0;
  let reviews = 0;

  const server = createServer(async (req, res) => {
    if (req.url === "/health") {
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const { method, id, params } = JSON.parse(raw);
    if (method === "system.info") {
      if (infoDown) {
        res.statusCode = 503;
        res.end(JSON.stringify({ id, error: { message: "unavailable" } }));
        return;
      }
      res.end(JSON.stringify({ id, result: { workspace: ws } }));
      return;
    }
    if (method === "assistant.create_thread") {
      res.end(JSON.stringify({ id, result: { threadId: `th-${params.graphId}-${Date.now()}` } }));
      return;
    }
    if (method === "assistant.get_thread") {
      res.end(JSON.stringify({ id, result: { thread: { id: params.threadId, messages: [{ id: "u1", role: "user", content: "go" }] } } }));
      return;
    }
    if (method === "assistant.send_message") {
      sends += 1;
      res.end(JSON.stringify({ id, result: { messageId: `s-${sends}` } }));
      return;
    }
    if (method === "governance.review") {
      reviews += 1;
      res.end(JSON.stringify({ id, result: { outcome: "applied" } }));
      return;
    }
    if (method === "governance.view") {
      // main 分支存在 awaiting_review 根单；feat-b 分支无此单，验证切分支绝不串单
      if (params.branchId === "main") {
        const orders = sends > 0
          ? [{
              id: "root-main-1",
              revision: 2,
              attempt: 1,
              status: "awaiting_review",
              activeReportId: "rep-main-1",
              issuer: { kind: "assistant", threadId: "th-main", rootGraphId: "g-br", branchId: "main" },
            }]
          : [];
        const pending = sends > 0
          ? [{ orderId: "root-main-1", report: { id: "rep-main-1", seq: 1, final: true } }]
          : [];
        res.end(JSON.stringify({ id, result: { rootGraphId: "g-br", branchId: "main", seq: 2, orders, pending } }));
        return;
      }
      res.end(JSON.stringify({ id, result: { rootGraphId: "g-br", branchId: params.branchId, seq: 1, orders: [], pending: [] } }));
      return;
    }
    res.end(JSON.stringify({ id, result: {} }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));

  try {
    const daemonUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const client = createDaemonRpcClient(daemonUrl);

    // 1) 工作区不可查（503）→ 零发单、零签收
    infoDown = true;
    await assert.rejects(
      runStage(
        {
          projectId: "proj-down",
          snapshotId: "br-snap",
          scenario: "A35",
          baseDir,
          sourceDir: fakeSrc,
          client,
          workspaceDir: ws,
          graphId: "g-br",
          verify: () => ({ total: 1, passed: 1, ok: true, source: "never" }),
        },
        { stage: 1, runId: "run-down", dispatch: { kind: "new", message: "不应发出" } },
      ),
      /工作区绑定核验失败/,
    );
    assert.equal(sends, 0);
    assert.equal(reviews, 0);
    infoDown = false;

    // 2) main 分支签收前换包 → 零 governance.review
    const tamperMain = await runStage(
      {
        projectId: "proj-br-main",
        snapshotId: "br-snap",
        scenario: "A35",
        baseDir,
        sourceDir: fakeSrc,
        client,
        workspaceDir: ws,
        graphId: "g-br",
        branchId: "main",
        maxPolls: 3,
        pollIntervalMs: 10,
        verify: () => ({ total: 1, passed: 1, ok: true, source: "br-verifier", items: [{ id: "ok", ok: true }] }),
        humanSignOff: async () => {
          writeFileSync(join(ws, "out.json"), '{"v":999,"tampered":true}\n', "utf8");
          return { approved: true, source: "operator", credentialRef: "op-br-1" };
        },
      },
      {
        stage: 1,
        runId: "run-main-tamper",
        dispatch: { kind: "message", to: { graphId: "g-br", branchId: "main", threadId: "th-main" }, message: "提交主分支交付" },
      },
    );
    assert.equal(reviews, 0, "签收前换包必须拦截，零 governance.review");
    assert.match(tamperMain.checkpoint.signOffBlockedReason ?? "", /交付快照已变化/);

    // 3) 切换到 feat-b 分支 → 绝不能看到或误签 main 分支的 root-main-1
    const featRes = await runStage(
      {
        projectId: "proj-br-feat",
        snapshotId: "br-snap",
        scenario: "A35",
        baseDir,
        sourceDir: fakeSrc,
        client,
        workspaceDir: ws,
        graphId: "g-br",
        branchId: "feat-b",
        maxPolls: 2,
        pollIntervalMs: 10,
        verify: () => ({ total: 1, passed: 1, ok: true, source: "feat-verifier", items: [{ id: "ok", ok: true }] }),
        humanSignOff: async () => ({ approved: true, source: "operator", credentialRef: "op-feat-1" }),
      },
      {
        stage: 1,
        runId: "run-feat-b",
        dispatch: { kind: "message", to: { graphId: "g-br", branchId: "feat-b", threadId: "th-main" }, message: "检查 feat-b 分支" },
      },
    );
    assert.equal(featRes.checkpoint.anchor.orderId, undefined, "切分支后不得抓到 main 分支的根订单");
    assert.equal(reviews, 0, "切分支不得对 main 分支待签报告落签");
  } finally {
    server.close();
    rmSync(rootTmp, { recursive: true, force: true });
  }
});

test("W26-6.6-R1 E2 签收矩阵（B1-DEF-01 双链路一致）：无来源 accepted / script / 假凭证 / 代码漂移 / review 丢应答", async () => {
  const rootTmp = mkdtempSync(join(tmpdir(), "calcite-e2-r1-sign-"));
  const baseDir = join(rootTmp, "m1-phase6");
  const fakeSrc = join(rootTmp, "src-snap");
  const ws = join(rootTmp, "ws-e2-sign");
  mkdirSync(fakeSrc, { recursive: true });
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(fakeSrc, "app.ts"), "export const s = 1;\n", "utf8");
  writeFileSync(join(ws, "out.json"), '{"ok":true}\n', "utf8");

  let mode: "auto-accepted" | "awaiting-accept-ok" | "awaiting-review-502" = "auto-accepted";
  let currentStatus: "awaiting_review" | "accepted" = "accepted";
  let reviewCalls = 0;
  let threadSeq = 0;
  let orderSeq = 0;
  let activeSentThreadId = "";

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
      threadSeq += 1;
      res.end(JSON.stringify({ id, result: { threadId: `th-e2-sign-${threadSeq}` } }));
      return;
    }
    if (method === "assistant.send_message") {
      orderSeq += 1;
      activeSentThreadId = String(params.threadId ?? "");
      currentStatus = mode === "auto-accepted" ? "accepted" : "awaiting_review";
      res.end(JSON.stringify({ id, result: { messageId: `m-${orderSeq}` } }));
      return;
    }
    if (method === "assistant.get_thread") {
      const msgs = activeSentThreadId === params.threadId ? [{ id: "u1", role: "user", content: "go" }] : [];
      res.end(JSON.stringify({ id, result: { thread: { id: params.threadId, messages: msgs } } }));
      return;
    }
    if (method === "governance.review") {
      reviewCalls += 1;
      if (mode === "awaiting-review-502") {
        res.statusCode = 502;
        res.end(JSON.stringify({ id, error: { code: -32000, message: "dropped review response" } }));
        return;
      }
      currentStatus = "accepted";
      res.end(JSON.stringify({ id, result: { outcome: "applied" } }));
      return;
    }
    if (method === "governance.view") {
      if (orderSeq === 0 || !activeSentThreadId) {
        res.end(JSON.stringify({ id, result: { rootGraphId: params.rootGraphId, branchId: "main", seq: 1, orders: [], pending: [] } }));
        return;
      }
      const oid = `root-e2s-${orderSeq}`;
      const repId = `rep-e2s-${orderSeq}`;
      const orders = [
        {
          id: oid,
          revision: currentStatus === "accepted" ? 3 : 2,
          attempt: 1,
          status: currentStatus,
          activeReportId: repId,
          issuer: { kind: "assistant", threadId: activeSentThreadId, rootGraphId: params.rootGraphId, branchId: "main" },
        },
      ];
      const pending =
        currentStatus === "awaiting_review"
          ? [{ orderId: oid, report: { id: repId, seq: 1, final: true } }]
          : [];
      res.end(JSON.stringify({ id, result: { rootGraphId: params.rootGraphId, branchId: "main", seq: 2, orders, pending } }));
      return;
    }
    res.end(JSON.stringify({ id, result: {} }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const client = createDaemonRpcClient(`http://127.0.0.1:${(server.address() as { port: number }).port}`);

  try {
    const okVerify = () => ({
      total: 1,
      passed: 1,
      ok: true,
      source: "e2-r1-verifier",
      items: [{ id: "ok", ok: true }],
    });

    // 1) 无来源 accepted（D7b/E4b）→ E2 必须与 E1 一致判“证据不足”
    mode = "auto-accepted";
    const rNone = await runStage(
      { projectId: "proj-e2s-none", snapshotId: "e2s", scenario: "A35", baseDir, sourceDir: fakeSrc, client, workspaceDir: ws, graphId: "g-e2s", maxPolls: 3, pollIntervalMs: 10, verify: okVerify },
      { stage: 1, runId: "run-none", dispatch: { kind: "new", message: "auto accepted" } },
    );
    assert.equal(rNone.checkpoint.orderAccepted, true);
    assert.equal(rNone.checkpoint.signSource, "none");
    assert.equal(rNone.verdict?.business, "证据不足");
    assert.ok(rNone.verdict?.missingEvidence.includes("sign-source-none"));
    const cNone = JSON.parse(readFileSync(join(rNone.runDir, "collector.json"), "utf8"));
    const vNone = JSON.parse(readFileSync(join(rNone.runDir, "verdict.json"), "utf8"));
    assert.equal(cNone.signSource, vNone.verdict.signoff.source);
    assert.equal(cNone.formalSignoffStatus, rNone.checkpoint.formalSignoffStatus);

    // 2) script 代签 → 证据不足（script-signoff-not-operator）
    mode = "awaiting-accept-ok";
    const rScript = await runStage(
      {
        projectId: "proj-e2s-script",
        snapshotId: "e2s",
        scenario: "A35",
        baseDir,
        sourceDir: fakeSrc,
        client,
        workspaceDir: ws,
        graphId: "g-e2s",
        maxPolls: 3,
        pollIntervalMs: 10,
        verify: okVerify,
        humanSignOff: async () => ({ approved: true, source: "script", credentialRef: "script-auto-1" }),
      },
      { stage: 1, runId: "run-script", dispatch: { kind: "new", message: "script signed" } },
    );
    assert.equal(rScript.checkpoint.signSource, "script");
    assert.equal(rScript.verdict?.business, "证据不足");
    assert.ok(rScript.verdict?.missingEvidence.includes("script-signoff-not-operator"));

    // 3) 可追溯 operator → 通过
    const recorded = operatorFixture("op-e2-ticket-42");
    const rOp = await runStage(
      {
        projectId: "proj-e2s-op",
        snapshotId: "e2s",
        scenario: "A35",
        baseDir,
        sourceDir: fakeSrc,
        client,
        workspaceDir: ws,
        graphId: "g-e2s",
        maxPolls: 3,
        pollIntervalMs: 10,
        verify: okVerify,
        ...recorded,
      },
      { stage: 1, runId: "run-op", dispatch: { kind: "new", message: "operator signed" } },
    );
    assert.equal(rOp.checkpoint.signSource, "operator");
    assert.equal(rOp.checkpoint.formalSignoffStatus, "verified-operator");
    assert.equal(rOp.verdict?.business, "通过");
    const beforeReuse = reviewCalls;
    for (const withReader of [true, false]) {
      const id = withReader ? "reused" : "unverified";
      const replay = await runStage(
        { projectId: "proj-" + id, snapshotId: "e2s", scenario: "A35", baseDir, sourceDir: fakeSrc,
          client, workspaceDir: ws, graphId: "g-e2s", maxPolls: 3, pollIntervalMs: 10, verify: okVerify,
          humanSignOff: recorded.humanSignOff,
          readOperatorConfirmation: withReader ? recorded.readOperatorConfirmation : undefined },
        { stage: 1, runId: "run-" + id, dispatch: { kind: "new", message: "另一项交付" } },
      );
      assert.equal(replay.checkpoint.reviewFacts?.confirmationCheck, withReader ? "mismatch" : "no-reader");
      assert.equal(replay.checkpoint.signOffRpcSubmitted, !withReader);
      assert.equal(replay.checkpoint.signSource, withReader ? "none" : "unknown");
      assert.equal(replay.checkpoint.reviewFacts?.operatorTraceable, false);
      assert.ok(replay.verdict?.missingEvidence.includes("operator-confirmation-unverified"));
      assert.notEqual(replay.verdict?.business, "通过");
    }
    assert.equal(reviewCalls - beforeReuse, 1);

    // 4) review 502 丢应答 → 零盲目重发并记录 uncertain
    mode = "awaiting-review-502";
    const before502 = reviewCalls;
    const r502 = await runStage(
      {
        projectId: "proj-e2s-502",
        snapshotId: "e2s",
        scenario: "A35",
        baseDir,
        sourceDir: fakeSrc,
        client,
        workspaceDir: ws,
        graphId: "g-e2s",
        maxPolls: 3,
        pollIntervalMs: 10,
        verify: okVerify,
        humanSignOff: async () => ({ approved: true, source: "operator", credentialRef: "op-e2-502" }),
      },
      { stage: 1, runId: "run-502", dispatch: { kind: "new", message: "review 502" } },
    );
    assert.equal(reviewCalls - before502, 1, "E2 review 丢应答严禁重发");
    assert.equal(r502.checkpoint.signOffRpcSubmitted, true);
    assert.equal(r502.checkpoint.signOffRpcResponded, false);
    assert.equal(r502.checkpoint.signOffRpcUncertain, true);
    assert.notEqual(r502.verdict?.business, "通过");
  } finally {
    server.close();
    rmSync(rootTmp, { recursive: true, force: true });
  }
});

test("W26-6.6-R1 E2 残留锁安全回收、半写锁/活锁保护与双进程并发争抢（D-B2-01）", async () => {
  const rootTmp = mkdtempSync(join(tmpdir(), "calcite-e2-r1-lock-"));
  const baseDir = join(rootTmp, "m1-phase6");
  const fakeSrc = join(rootTmp, "src-snap");
  const ws = join(rootTmp, "ws-lock");
  mkdirSync(fakeSrc, { recursive: true });
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(fakeSrc, "app.ts"), "export const lk = 1;\n", "utf8");

  let sends = 0;
  const lkThreads = new Map<string, Array<{ id: string; role: string; content: string }>>();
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
      const tid = `th-lk-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
      lkThreads.set(tid, []);
      res.end(JSON.stringify({ id, result: { threadId: tid } }));
      return;
    }
    if (method === "assistant.send_message") {
      sends += 1;
      // 模拟短延迟放大双进程并发窗口
      await new Promise((r) => setTimeout(r, 120));
      const list = lkThreads.get(params.threadId) ?? [];
      list.push({ id: `u-${sends}`, role: "user", content: String(params.content ?? "") });
      list.push({ id: `a-${sends}`, role: "assistant", content: "直答确认" });
      lkThreads.set(params.threadId, list);
      res.end(JSON.stringify({ id, result: { messageId: `m-lk-${sends}` } }));
      return;
    }
    if (method === "assistant.get_thread") {
      res.end(
        JSON.stringify({
          id,
          result: {
            thread: {
              id: params.threadId,
              messages: lkThreads.get(params.threadId) ?? [],
            },
          },
        }),
      );
      return;
    }
    if (method === "governance.view") {
      res.end(JSON.stringify({ id, result: { rootGraphId: params.rootGraphId, branchId: "main", seq: 1, orders: [], pending: [] } }));
      return;
    }
    res.end(JSON.stringify({ id, result: {} }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const daemonUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const client = createDaemonRpcClient(daemonUrl);

  try {
    const okVerify = () => ({ total: 1, passed: 1, ok: true, source: "lk-verifier", items: [{ id: "ok", ok: true }] });

    // 1) 半写锁（空文件 / 截断 JSON）→ 严禁删除或抢占，保留原文件不变
    for (const halfCase of [
      { projectId: "proj-half-empty", content: "" },
      { projectId: "proj-half-trunc", content: '{"pid":12345,"stage":' },
    ]) {
      const stateDir = join(baseDir, "lk-snap", "A35", "natural", `_project-${halfCase.projectId}`);
      mkdirSync(stateDir, { recursive: true });
      const lockPath = join(stateDir, `.dispatch-${halfCase.projectId}.lock`);
      writeFileSync(lockPath, halfCase.content, "utf8");
      await assert.rejects(
        runStage(
          { projectId: halfCase.projectId, snapshotId: "lk-snap", scenario: "A35", baseDir, sourceDir: fakeSrc, client, workspaceDir: ws, graphId: "g-lk", verify: okVerify },
          { stage: 6, runId: "run-half", dispatch: { kind: "new", message: "不应绕过半写锁" } },
        ),
        /无法确认归属|严禁凭空文件或解析失败删除锁/,
      );
      assert.equal(existsSync(lockPath), true, "半写锁不得被删除");
      assert.equal(readFileSync(lockPath, "utf8"), halfCase.content, "半写锁内容必须原样保留");
    }

    // 2) 活跃持有人（外部真实存活子进程）→ 绝不抢活锁
    const liveChild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    try {
      const liveProj = "proj-live-holder";
      const stateDir = join(baseDir, "lk-snap", "A35", "natural", `_project-${liveProj}`);
      mkdirSync(stateDir, { recursive: true });
      const lockPath = join(stateDir, `.dispatch-${liveProj}.lock`);
      writeFileSync(
        lockPath,
        JSON.stringify({
          schema: 2,
          pid: liveChild.pid,
          ownerToken: "live-owner-tok-1",
          hostname: hostname(),
          processStartTimeMs: Date.now(),
          execPath: process.execPath,
          projectId: liveProj,
          stage: 4,
          runId: "run-live-4",
          acquiredAt: new Date().toISOString(),
        }) + "\n",
        "utf8",
      );
      await assert.rejects(
        runStage(
          { projectId: liveProj, snapshotId: "lk-snap", scenario: "A35", baseDir, sourceDir: fakeSrc, client, workspaceDir: ws, graphId: "g-lk", verify: okVerify },
          { stage: 6, runId: "run-live-6", dispatch: { kind: "new", message: "绝不抢活锁" } },
        ),
        /锁文件已占用|仍活跃/,
      );
      assert.equal(sends, 0, "活锁保护期间必须零发送");
    } finally {
      liveChild.kill("SIGKILL");
    }

    // 3) 真实子进程退出后遗留的残留锁 → 自动安全回收（无需手删锁），写入审计记录，下一合法阶段成功执行
    const deadChild = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
    await new Promise<void>((r) => deadChild.once("exit", () => r()));
    const deadProj = "proj-dead-reclaim";
    const deadStateDir = join(baseDir, "lk-snap", "A35", "natural", `_project-${deadProj}`);
    mkdirSync(deadStateDir, { recursive: true });
    const deadLockPath = join(deadStateDir, `.dispatch-${deadProj}.lock`);
    writeFileSync(
      deadLockPath,
      JSON.stringify({
        schema: 2,
        pid: deadChild.pid,
        ownerToken: "dead-owner-tok-1",
        hostname: hostname(),
        processStartTimeMs: Date.now() - 20_000,
        execPath: process.execPath,
        projectId: deadProj,
        stage: 4,
        runId: "run-dead-4",
        acquiredAt: new Date(Date.now() - 10_000).toISOString(),
      }) + "\n",
      "utf8",
    );
    const afterReclaim = await runStage(
      { projectId: deadProj, snapshotId: "lk-snap", scenario: "A35", baseDir, sourceDir: fakeSrc, client, workspaceDir: ws, graphId: "g-lk", maxPolls: 3, pollIntervalMs: 10, verify: okVerify },
      { stage: 6, runId: "run-stage6-after-dead", dispatch: { kind: "new", message: "阶段6继续执行" } },
    );
    assert.equal(afterReclaim.checkpoint.phase, "closed");
    assert.equal(sends, 1);
    const auditFile = join(deadStateDir, "lock-reclaim-audit.jsonl");
    assert.equal(existsSync(auditFile), true, "残留锁回收必须留下审计记录");
    assert.match(readFileSync(auditFile, "utf8"), /dead-owner-tok-1/);
    assert.equal(existsSync(deadLockPath), false, "新持有人完成后应正常释放自己持有的锁");

    // 4) 两个真实隔离节点子进程并发争抢同一死锁 → 恰好 1 个成功、1 个被拒，发送总数只增 1
    const raceProj = "proj-dead-race";
    const raceStateDir = join(baseDir, "lk-snap", "A35", "natural", `_project-${raceProj}`);
    mkdirSync(raceStateDir, { recursive: true });
    const deadChild2 = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
    await new Promise<void>((r) => deadChild2.once("exit", () => r()));
    writeFileSync(
      join(raceStateDir, `.dispatch-${raceProj}.lock`),
      JSON.stringify({
        schema: 2,
        pid: deadChild2.pid,
        ownerToken: "dead-race-tok",
        hostname: hostname(),
        processStartTimeMs: Date.now() - 20_000,
        execPath: process.execPath,
        projectId: raceProj,
        stage: 4,
        runId: "run-dead-race-4",
        acquiredAt: new Date(Date.now() - 10_000).toISOString(),
      }) + "\n",
      "utf8",
    );
    const deadMutexPath = join(raceStateDir, `.dispatch-${raceProj}.reclaim.lock`);
    const mutexRecord = { projectId: raceProj, ownerToken: "recovery-aborted", hostname: hostname(), acquiredAt: new Date().toISOString() };
    writeFileSync(deadMutexPath, JSON.stringify({ ...mutexRecord, pid: process.pid }));
    await assert.rejects(
      runStage(
        { projectId: raceProj, snapshotId: "lk-snap", scenario: "A35", baseDir, sourceDir: fakeSrc, client, workspaceDir: ws, graphId: "g-lk", maxPolls: 3, pollIntervalMs: 10, verify: okVerify },
        { stage: 6, runId: "blocked", dispatch: { kind: "new", message: "不抢活回收锁" } },
      ),
      /回收锁仍在使用/,
    );
    writeFileSync(deadMutexPath, JSON.stringify({ ...mutexRecord, pid: deadChild2.pid }));
    const raceScript = join(rootTmp, "race-worker.mjs");
    writeFileSync(
      raceScript,
      [
        `import { runStage } from ${JSON.stringify(new URL("../../scripts/phase6-harness/project-sequence.ts", import.meta.url).href)};`,
        `const runId = process.argv[2];`,
        `try {`,
        `  await runStage({`,
        `    projectId: ${JSON.stringify(raceProj)},`,
        `    snapshotId: "lk-snap",`,
        `    scenario: "A35",`,
        `    baseDir: ${JSON.stringify(baseDir)},`,
        `    sourceDir: ${JSON.stringify(fakeSrc)},`,
        `    daemonUrl: ${JSON.stringify(daemonUrl)},`,
        `    workspaceDir: ${JSON.stringify(ws)},`,
        `    graphId: "g-lk",`,
        `    maxPolls: 3,`,
        `    pollIntervalMs: 10,`,
        `    verify: () => ({ total: 1, passed: 1, ok: true, source: "race-v", items: [{ id: "ok", ok: true }] }),`,
        `  }, { stage: 6, runId, dispatch: { kind: "new", message: "并发抢占阶段6" } });`,
        `  console.log("OK:" + runId);`,
        `  process.exit(0);`,
        `} catch (err) {`,
        `  console.error("ERR:" + (err instanceof Error ? err.message : String(err)));`,
        `  process.exit(2);`,
        `}`,
      ].join("\n"),
      "utf8",
    );

    const beforeRaceSends = sends;
    const runChild = (id: string) =>
      new Promise<{ code: number | null; out: string; err: string }>((resolveChild) => {
        const c = spawn(process.execPath, [raceScript, id], { stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        let err = "";
        c.stdout.on("data", (d) => (out += String(d)));
        c.stderr.on("data", (d) => (err += String(d)));
        c.once("exit", (code) => resolveChild({ code, out, err }));
      });
    const [rA, rB] = await Promise.all([runChild("run-race-a"), runChild("run-race-b")]);
    const okCount = [rA, rB].filter((x) => x.code === 0).length;
    const failCount = [rA, rB].filter((x) => x.code !== 0).length;
    assert.equal(okCount, 1, `双进程并发抢占死锁必须恰好 1 个成功（rA=${rA.code}:${rA.err}, rB=${rB.code}:${rB.err}）`);
    assert.equal(failCount, 1, "双进程并发抢占死锁必须恰好 1 个被拒");
    assert.equal(sends - beforeRaceSends, 1, "双进程并发抢占死锁总发送次数必须严格为 1");
  } finally {
    server.close();
    rmSync(rootTmp, { recursive: true, force: true });
  }
});

test("W26-6.6-R1 E2 未确认发送防绕过（A3 无 pendingConfirmation / 台账与断点中间崩溃 / 台账损坏）与动作去重（C4 / 内容冲突 / 合法新任务 / 跨分支）（D-B2-02, D-B2-03）", async () => {
  const rootTmp = mkdtempSync(join(tmpdir(), "calcite-e2-r1-dedup-"));
  const baseDir = join(rootTmp, "m1-phase6");
  const fakeSrc = join(rootTmp, "src-snap");
  const ws = join(rootTmp, "ws-dedup");
  mkdirSync(fakeSrc, { recursive: true });
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(fakeSrc, "app.ts"), "export const dd = 1;\n", "utf8");

  let sends = 0;
  let createThreadCalls = 0;
  const threadMsgs = new Map<string, Array<{ id: string; role: string; content: string }>>();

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
      createThreadCalls += 1;
      const tid = `th-dd-${createThreadCalls}`;
      threadMsgs.set(tid, []);
      res.end(JSON.stringify({ id, result: { threadId: tid } }));
      return;
    }
    if (method === "assistant.send_message") {
      sends += 1;
      const list = threadMsgs.get(params.threadId) ?? [];
      list.push({ id: `u-${sends}`, role: "user", content: String(params.content) });
      list.push({ id: `a-${sends}`, role: "assistant", content: `OK:${String(params.content)}` });
      threadMsgs.set(params.threadId, list);
      res.end(JSON.stringify({ id, result: { messageId: `u-${sends}` } }));
      return;
    }
    if (method === "assistant.get_thread") {
      const list = threadMsgs.get(params.threadId) ?? [];
      res.end(JSON.stringify({ id, result: { thread: { id: params.threadId, messages: list } } }));
      return;
    }
    if (method === "governance.view") {
      res.end(JSON.stringify({ id, result: { rootGraphId: params.rootGraphId, branchId: params.branchId ?? "main", seq: 1, orders: [], pending: [] } }));
      return;
    }
    res.end(JSON.stringify({ id, result: {} }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const client = createDaemonRpcClient(`http://127.0.0.1:${(server.address() as { port: number }).port}`);

  try {
    const okVerify = () => ({ total: 1, passed: 1, ok: true, source: "dd-verifier", items: [{ id: "ok", ok: true }] });

    // ── 1) D-B2-02 (A3 原反例)：崩溃停在 phase="sending" 且无 pendingConfirmation + 残留死锁 → 新 runId 必被拦截，resumeObservation 同步解除台账后下一合法阶段放行 ──
    const deadChild = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
    await new Promise<void>((r) => deadChild.once("exit", () => r()));
    const projA3 = "proj-a3-crash";
    const stateDirA3 = join(baseDir, "dd-snap", "A35", "natural", `_project-${projA3}`);
    const cpDirA3 = join(baseDir, "dd-snap", "A35", "natural", "s4-run-a3-1");
    mkdirSync(stateDirA3, { recursive: true });
    mkdirSync(cpDirA3, { recursive: true });
    const cpPathA3 = join(cpDirA3, "checkpoint.json");
    // 模拟服务端已收到该消息，但发送者在收到响应前被 SIGKILL（无 pendingConfirmation！）
    threadMsgs.set("th-a3", [
      { id: "u-a3-1", role: "user", content: "A3-崩溃前唯一消息" },
      { id: "a-a3-1", role: "assistant", content: "OK:A3-崩溃前唯一消息" },
    ]);
    const crashedCp: Checkpoint = {
      schema: 1,
      projectId: projA3,
      stage: 4,
      runId: "run-a3-1",
      workspaceDir: ws,
      codeHash: "hash-a3",
      seedHash: "",
      beforeHash: "before-a3",
      anchor: { graphId: "g-dd", branchId: "main", threadId: "th-a3", viewSeq: 0, messageCount: 0, baseline: [] },
      phase: "sending",
      evidenceRefs: ["checkpoint.json"],
      runDir: cpDirA3,
      checkpointPath: cpPathA3,
      projectStateDir: stateDirA3,
      dispatchKind: "message",
      sentMessageText: "A3-崩溃前唯一消息",
      dispatchSent: false,
      // 注意：故意不设 pendingConfirmation！
    };
    writeFileSync(cpPathA3, JSON.stringify(crashedCp, null, 2), "utf8");
    writeFileSync(
      join(stateDirA3, "project-ledger.json"),
      JSON.stringify({
        schema: 2,
        projectId: projA3,
        workspaceDir: ws,
        entries: [{ stage: 4, runId: "run-a3-1", phase: "sending", dispatchSent: false, checkpointPath: cpPathA3, updatedAt: new Date().toISOString() }],
      }),
      "utf8",
    );
    writeFileSync(
      join(stateDirA3, `.dispatch-${projA3}.lock`),
      JSON.stringify({ schema: 2, pid: deadChild.pid, ownerToken: "a3-dead-tok", hostname: hostname(), projectId: projA3, stage: 4, runId: "run-a3-1", acquiredAt: new Date().toISOString() }),
      "utf8",
    );

    // 换新 runId 试图绕过 → 先回收死锁，再重读台账，坚决拒绝绕过！
    await assert.rejects(
      runStage(
        { projectId: projA3, snapshotId: "dd-snap", scenario: "A35", baseDir, sourceDir: fakeSrc, client, workspaceDir: ws, graphId: "g-dd", verify: okVerify },
        { stage: 4, runId: "run-a3-bypass-2", dispatch: { kind: "message", to: { graphId: "g-dd", branchId: "main", threadId: "th-a3" }, message: "A3-崩溃前唯一消息" } },
      ),
      /未确认的发送记录|不得绕过核对/,
    );
    assert.equal(sends, 0, "A3 崩溃无 pendingConfirmation 换 runId 绝不得重复发送");

    // 调用 resumeObservation 核对并同步解除台账中的 sending
    const resumedA3 = await resumeObservation(client, crashedCp, { maxPolls: 3, pollIntervalMs: 10 });
    assert.equal(resumedA3.phase, "closed");
    assert.equal(resumedA3.dispatchSent, true);
    const ledgerAfterResume = JSON.parse(readFileSync(join(stateDirA3, "project-ledger.json"), "utf8"));
    assert.equal(ledgerAfterResume.entries[0].phase, "closed", "resumeObservation 必须同步更新项目台账解除 sending 阻塞");

    // 解除后，下一条真实新需求应正常执行且只发 1 次
    const nextAfterA3 = await runStage(
      { projectId: projA3, snapshotId: "dd-snap", scenario: "A35", baseDir, sourceDir: fakeSrc, client, workspaceDir: ws, graphId: "g-dd", maxPolls: 3, pollIntervalMs: 10, verify: okVerify },
      { stage: 5, runId: "run-a3-next-5", dispatch: { kind: "message", to: { graphId: "g-dd", branchId: "main", threadId: "th-a3" }, message: "阶段5真实新需求" } },
      resumedA3,
    );
    assert.equal(nextAfterA3.checkpoint.phase, "closed");
    assert.equal(sends, 1);

    // ── 2) 台账与断点之间双窗口崩溃 + 台账损坏 ──
    // 窗口 A：台账已写 sending，checkpoint 仍停在 prepared → 新 runId 被拦；resumeObservation 自动按 sending 核对恢复
    const projWinA = "proj-win-a";
    const stateWinA = join(baseDir, "dd-snap", "A35", "natural", `_project-${projWinA}`);
    const cpDirWinA = join(baseDir, "dd-snap", "A35", "natural", "s4-run-wina");
    mkdirSync(stateWinA, { recursive: true });
    mkdirSync(cpDirWinA, { recursive: true });
    const cpPathWinA = join(cpDirWinA, "checkpoint.json");
    threadMsgs.set("th-wina", [
      { id: "u-wina", role: "user", content: "窗口A消息" },
      { id: "a-wina", role: "assistant", content: "OK:窗口A消息" },
    ]);
    const cpWinA: Checkpoint = {
      schema: 1,
      projectId: projWinA,
      stage: 4,
      runId: "run-wina",
      workspaceDir: ws,
      codeHash: "h",
      seedHash: "",
      beforeHash: "b",
      anchor: { graphId: "g-dd", branchId: "main", threadId: "th-wina", viewSeq: 0, messageCount: 0, baseline: [] },
      phase: "prepared",
      evidenceRefs: ["checkpoint.json"],
      runDir: cpDirWinA,
      checkpointPath: cpPathWinA,
      projectStateDir: stateWinA,
      dispatchKind: "message",
      sentMessageText: "窗口A消息",
      dispatchSent: false,
    };
    writeFileSync(cpPathWinA, JSON.stringify(cpWinA), "utf8");
    writeFileSync(
      join(stateWinA, "project-ledger.json"),
      JSON.stringify({ schema: 2, projectId: projWinA, workspaceDir: ws, entries: [{ stage: 4, runId: "run-wina", phase: "sending", checkpointPath: cpPathWinA, updatedAt: new Date().toISOString() }] }),
      "utf8",
    );
    await assert.rejects(
      runStage(
        { projectId: projWinA, snapshotId: "dd-snap", scenario: "A35", baseDir, sourceDir: fakeSrc, client, workspaceDir: ws, graphId: "g-dd", verify: okVerify },
        { stage: 4, runId: "run-wina-new", dispatch: { kind: "new", message: "绕过窗口A" } },
      ),
      /未确认的发送记录/,
    );
    const resWinA = await resumeObservation(client, cpWinA, { maxPolls: 2, pollIntervalMs: 10 });
    assert.equal(resWinA.phase, "closed");
    assert.equal(resWinA.dispatchSent, true);

    // 窗口 B：checkpoint 已写 sending，台账仍停在 prepared → 新 runId 照样被拦！
    const projWinB = "proj-win-b";
    const stateWinB = join(baseDir, "dd-snap", "A35", "natural", `_project-${projWinB}`);
    const cpDirWinB = join(baseDir, "dd-snap", "A35", "natural", "s4-run-winb");
    mkdirSync(stateWinB, { recursive: true });
    mkdirSync(cpDirWinB, { recursive: true });
    const cpPathWinB = join(cpDirWinB, "checkpoint.json");
    writeFileSync(cpPathWinB, JSON.stringify({ ...cpWinA, projectId: projWinB, runId: "run-winb", phase: "sending", checkpointPath: cpPathWinB }), "utf8");
    writeFileSync(
      join(stateWinB, "project-ledger.json"),
      JSON.stringify({ schema: 2, projectId: projWinB, workspaceDir: ws, entries: [{ stage: 4, runId: "run-winb", phase: "prepared", checkpointPath: cpPathWinB, updatedAt: new Date().toISOString() }] }),
      "utf8",
    );
    await assert.rejects(
      runStage(
        { projectId: projWinB, snapshotId: "dd-snap", scenario: "A35", baseDir, sourceDir: fakeSrc, client, workspaceDir: ws, graphId: "g-dd", verify: okVerify },
        { stage: 4, runId: "run-winb-new", dispatch: { kind: "new", message: "绕过窗口B" } },
      ),
      /未确认的发送记录/,
    );

    // 台账损坏 → 严禁当空记录静默重置
    const projCorrupt = "proj-corrupt-ledger";
    const stateCorrupt = join(baseDir, "dd-snap", "A35", "natural", `_project-${projCorrupt}`);
    mkdirSync(stateCorrupt, { recursive: true });
    writeFileSync(join(stateCorrupt, "project-ledger.json"), "{broken json...", "utf8");
    await assert.rejects(
      runStage(
        { projectId: projCorrupt, snapshotId: "dd-snap", scenario: "A35", baseDir, sourceDir: fakeSrc, client, workspaceDir: ws, graphId: "g-dd", verify: okVerify },
        { stage: 1, runId: "run-c1", dispatch: { kind: "new", message: "损坏台账保护" } },
      ),
      /项目台账损坏/,
    );

    // ── 3) D-B2-03 (C4 原反例)：换 round 拦截、同动作内容冲突拦截、合法新任务同文放行、不同分支同文放行 ──
    const beforeC4Sends = sends;
    const beforeC4Threads = createThreadCalls;
    const c4First = await runStage(
      { projectId: "proj-c4", snapshotId: "dd-snap", scenario: "A35", round: "round-alpha", baseDir, sourceDir: fakeSrc, client, workspaceDir: ws, graphId: "g-dd", maxPolls: 3, pollIntervalMs: 10, verify: okVerify },
      { stage: 4, runId: "run-c4-same", dispatch: { kind: "new", message: "C4 同动作唯一指令" } },
    );
    assert.equal(c4First.checkpoint.phase, "closed");
    assert.equal(sends - beforeC4Sends, 1);
    assert.equal(createThreadCalls - beforeC4Threads, 1);

    // 仅换 round 标签 → 创建目录/线程/发送前即被拦截，标明原 runId 和原路径！
    await assert.rejects(
      runStage(
        { projectId: "proj-c4", snapshotId: "dd-snap", scenario: "A35", round: "round-beta", baseDir, sourceDir: fakeSrc, client, workspaceDir: ws, graphId: "g-dd", maxPolls: 3, pollIntervalMs: 10, verify: okVerify },
        { stage: 4, runId: "run-c4-same", dispatch: { kind: "new", message: "C4 同动作唯一指令" } },
      ),
      /重复动作拦截.*run-c4-same/,
    );
    assert.equal(sends - beforeC4Sends, 1, "换 round 标签绝不得重发消息");
    assert.equal(createThreadCalls - beforeC4Threads, 1, "换 round 标签拦截应发生在建线程之前，无孤儿线程");

    // 同动作改消息内容 → 报内容冲突
    await assert.rejects(
      runStage(
        { projectId: "proj-c4", snapshotId: "dd-snap", scenario: "A35", round: "round-gamma", baseDir, sourceDir: fakeSrc, client, workspaceDir: ws, graphId: "g-dd", maxPolls: 3, pollIntervalMs: 10, verify: okVerify },
        { stage: 4, runId: "run-c4-same", dispatch: { kind: "new", message: "C4 篡改后的不同消息" } },
      ),
      /动作内容冲突/,
    );
    assert.equal(sends - beforeC4Sends, 1);

    // 明确区分的新任务（不同 runId）重复同一句话 → 必须放行（绝不全局按文本去重！）
    const c4NewTask = await runStage(
      { projectId: "proj-c4", snapshotId: "dd-snap", scenario: "A35", round: "round-new-task", baseDir, sourceDir: fakeSrc, client, workspaceDir: ws, graphId: "g-dd", maxPolls: 3, pollIntervalMs: 10, verify: okVerify },
      { stage: 4, runId: "run-c4-distinct-task-2", dispatch: { kind: "new", message: "C4 同动作唯一指令" } },
    );
    assert.equal(c4NewTask.checkpoint.phase, "closed");
    assert.equal(sends - beforeC4Sends, 2, "明确区分的真实新任务应允许重复同一句话");

    // 不同分支（feat-b）使用相同 stage + runId + 相同文本 → 必须放行，分支间不串单！
    const c4FeatBranch = await runStage(
      { projectId: "proj-c4", snapshotId: "dd-snap", scenario: "A35", branchId: "feat-b", baseDir, sourceDir: fakeSrc, client, workspaceDir: ws, graphId: "g-dd", maxPolls: 3, pollIntervalMs: 10, verify: okVerify },
      { stage: 4, runId: "run-c4-same", dispatch: { kind: "new", message: "C4 同动作唯一指令" } },
    );
    assert.equal(c4FeatBranch.checkpoint.phase, "closed");
    assert.equal(sends - beforeC4Sends, 3, "不同分支不得被主分支动作记录误拦");
  } finally {
    server.close();
    rmSync(rootTmp, { recursive: true, force: true });
  }
});
