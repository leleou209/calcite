import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SlotArchiveStore } from "@calcite/archive";
import { RunViewProjector } from "@calcite/audit";
import type { CompiledNodePlan, ExecutorFactoryV2, GraphTopologyDef, NodeExecutorV2 } from "@calcite/contract";
import {
  CalciteDecisionService,
  DecisionGateExecutor,
  PassthroughExecutor,
} from "@calcite/node-agent";
import { PrefabRegistry } from "@calcite/prefab";
import { MessageFlowRuntimeV2 } from "@calcite/runtime";
import { createCalciteDaemon } from "../../../apps/daemon/src/bootstrap.ts";

describe("System One Decision Model & Neural Sparse Gate Routing", () => {
  it("parses Google gemini-decision-1 sparse_noul and enforces threshold + topK + low-confidence fallback", async () => {
    const dir = mkdtempSync(join(tmpdir(), "calcite-dec-svc-"));
    try {
      const calls: Array<{ url: string; body: any }> = [];
      const mockFetch = (async (url: string | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        calls.push({ url: String(url), body });
        const inputStr = String(body.input ?? "");
        if (inputStr.includes("模糊")) {
          return new Response(
            JSON.stringify({
              answers: {
                branch_0: { type: "noul", noul: 0.22, confidence: 0.78 },
                branch_1: { type: "noul", noul: 0.31, confidence: 0.69 },
              },
              usage: { total_input_tokens: 120, total_output_tokens: 0 },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            answers: {
              branch_0: { type: "noul", noul: 0.94, confidence: 0.94 },
              branch_1: { type: "noul", noul: 0.91, confidence: 0.91 },
              branch_2: { type: "noul", noul: 0.33, confidence: 0.67 },
              branch_3: { type: "noul", noul: 0.01, confidence: 0.99 },
            },
            usage: { total_input_tokens: 210, total_output_tokens: 0 },
          }),
          { status: 200 },
        );
      }) as typeof fetch;

      const svc = new CalciteDecisionService({
        agentDir: dir,
        fetchFn: mockFetch,
        apiKeys: { google: "test-key" },
      });
      assert.equal(svc.getStatus().available, true);
      assert.equal(svc.getStatus().activeProvider, "google");
      assert.equal(svc.getStatus().activeModel, "gemini-decision-1");

      // Multi-route parallel sparse activation (zcode + wechat)
      const res1 = await svc.evaluateRouterGate({
        input: "查 ZCode 进度并同步微信",
        routes: ["zcode", "wechat", "engineer", "draw"],
        config: { enabled: true, mode: "sparse_noul", threshold: 0.65, minConfidence: 0.45, fallbackRoute: "*" },
      });
      assert.equal(res1.ok, true);
      assert.deepEqual(res1.activatedRoutes, ["zcode", "wechat"]);
      assert.equal(res1.primaryRoute, "zcode");
      assert.equal(res1.lowConfidenceFallback, false);
      assert.equal(res1.routeScores.zcode, 0.94);
      assert.equal(res1.routeScores.draw, 0.01);
      assert.match(calls[0]!.url, /generativelanguage\.googleapis\.com\/v1beta\/decisions/);

      // topK = 1 caps parallel wakeups to highest scoring route only
      const resTop1 = await svc.evaluateRouterGate({
        input: "查 ZCode 进度并同步微信",
        routes: ["zcode", "wechat", "engineer", "draw"],
        config: { enabled: true, mode: "sparse_noul", threshold: 0.65, topK: 1, fallbackRoute: "*" },
      });
      assert.deepEqual(resTop1.activatedRoutes, ["zcode"]);

      // Low confidence falls back to "*"
      const resLow = await svc.evaluateRouterGate({
        input: "非常模糊的指令",
        routes: ["zcode", "wechat"],
        config: { enabled: true, mode: "sparse_noul", threshold: 0.65, minConfidence: 0.45, fallbackRoute: "*" },
      });
      assert.equal(resLow.ok, true);
      assert.equal(resLow.lowConfidenceFallback, true);
      assert.deepEqual(resLow.activatedRoutes, ["*"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("executes multi-route sparse activation in MessageFlowRuntimeV2, skipping dormant branches and projecting routeScores", async () => {
    const ws = mkdtempSync(join(tmpdir(), "calcite-dec-rt-"));
    try {
      const registry = new PrefabRegistry({ workspaceDir: ws });
      const archive = new SlotArchiveStore({ workspaceDir: ws });
      const topology: GraphTopologyDef = {
        schemaVersion: 2,
        id: "g-sparse",
        name: "Sparse Neural Gate",
        profileTags: [],
        version: 1,
        maxLoopCount: 3,
        nodes: {
          src: { uid: "src", prefabId: "builtin:source-task", primitive: "source", overrides: { label: "输入" }, lifecycle: "active", execMode: "active" },
          router: {
            uid: "router",
            prefabId: "builtin:router",
            primitive: "judge",
            overrides: {
              label: "神经门控路由官",
              outputContract: { mode: "route", toolName: "judge_decision", routes: ["zcode", "wechat", "engineer", "draw"] },
              decisionGate: { enabled: true, mode: "sparse_noul", threshold: 0.65, minConfidence: 0.45, fallbackRoute: "*" },
            },
            lifecycle: "active",
            execMode: "active",
          },
          n_zcode: { uid: "n_zcode", prefabId: "builtin:agent", primitive: "worker", overrides: { label: "ZCode" }, lifecycle: "active", execMode: "active" },
          n_wechat: { uid: "n_wechat", prefabId: "builtin:agent", primitive: "worker", overrides: { label: "微信" }, lifecycle: "active", execMode: "active" },
          n_eng: { uid: "n_eng", prefabId: "builtin:agent", primitive: "worker", overrides: { label: "工程师" }, lifecycle: "active", execMode: "active" },
          n_draw: { uid: "n_draw", prefabId: "builtin:agent", primitive: "worker", overrides: { label: "绘图" }, lifecycle: "active", execMode: "active" },
        },
        edges: {
          e0: { id: "e0", from: "src", to: "router", kind: "required", enabled: true },
          e1: { id: "e1", from: "router", to: "n_zcode", kind: "conditional", conditionRoute: "zcode", enabled: true },
          e2: { id: "e2", from: "router", to: "n_wechat", kind: "conditional", conditionRoute: "wechat", enabled: true },
          e3: { id: "e3", from: "router", to: "n_eng", kind: "conditional", conditionRoute: "engineer", enabled: true },
          e4: { id: "e4", from: "router", to: "n_draw", kind: "conditional", conditionRoute: "draw", enabled: true },
        },
        blackboard: {},
      };

      const executedWorkers: string[] = [];
      const svc = new CalciteDecisionService({
        agentDir: ws,
        apiKeys: { google: "mock-key" },
        fetchFn: (async () =>
          new Response(
            JSON.stringify({
              answers: {
                branch_0: { type: "noul", noul: 0.94, confidence: 0.94 },
                branch_1: { type: "noul", noul: 0.92, confidence: 0.92 },
                branch_2: { type: "noul", noul: 0.25, confidence: 0.75 },
                branch_3: { type: "noul", noul: 0.02, confidence: 0.98 },
              },
              usage: { total_input_tokens: 180, total_output_tokens: 0 },
            }),
            { status: 200 },
          )) as typeof fetch,
      });

      const factory: ExecutorFactoryV2 = {
        async create(node: CompiledNodePlan): Promise<NodeExecutorV2> {
          if (node.primitive === "source") return new PassthroughExecutor(node.uid);
          if (node.uid === "router") {
            return new DecisionGateExecutor(node, {
              decisionService: svc,
              createFallbackExecutor: () => new PassthroughExecutor(node.uid),
            });
          }
          return {
            nodeUid: node.uid,
            async execute(req) {
              executedWorkers.push(node.uid);
              return { content: `[${node.uid}] handled: ${req.input}`, verdict: "PASS" };
            },
            async reset() {},
            refresh() {},
            dispose() {},
          };
        },
      };

      const events: any[] = [];
      const rt = new MessageFlowRuntimeV2({
        runId: "run-sparse-1",
        topology,
        prefabs: registry,
        archive,
        executors: factory,
        onEvent: (ev) => events.push(ev),
      });

      const result = await rt.run({
        graphId: "g-sparse",
        branchId: "main",
        target: { mode: "full" },
        goal: { text: "查 ZCode 进度并同步微信，别改代码也别画图", source: "user_supplied" },
      });
      assert.equal(result.status, "completed");
      assert.deepEqual(executedWorkers.sort(), ["n_wechat", "n_zcode"]);
      const statuses = rt.getNodeStatuses();
      assert.equal(statuses.n_zcode, "complete");
      assert.equal(statuses.n_wechat, "complete");
      assert.equal(statuses.n_eng, "skipped");
      assert.equal(statuses.n_draw, "skipped");

      // Check SlotArchive + RunViewProjector carry calibrated routeScores!
      const routerSlot = archive.getEntry("g-sparse", "main", "router", 1);
      assert.deepEqual(routerSlot?.output.routes, ["zcode", "wechat"]);
      assert.equal(routerSlot?.output.routeScores?.zcode, 0.94);
      assert.equal(routerSlot?.output.routeScores?.draw, 0.02);

      const projector = new RunViewProjector();
      const view = projector.project({
        run: {
          schemaVersion: 2,
          runId: "run-sparse-1",
          graphId: "g-sparse",
          graphVersion: 1,
          branchId: "main",
          goal: { text: "test", source: "user_supplied" },
          status: "completed",
          createdAt: Date.now(),
          endedAt: Date.now(),
        },
        slots: [routerSlot!],
        events,
        traces: [],
      });
      const routerViewNode = view.nodes.find((n) => n.nodeUid === "router");
      assert.deepEqual(routerViewNode?.lastRoutes, ["zcode", "wechat"]);
      assert.equal(routerViewNode?.lastRouteScores?.wechat, 0.92);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("exposes decision.status via CalciteDaemon RPC", async () => {
    const ws = mkdtempSync(join(tmpdir(), "calcite-dec-rpc-"));
    const daemon = await createCalciteDaemon({
      workspaceDir: ws,
      agentDir: join(ws, ".agent"),
      port: 0,
      modelService: null,
      governancePump: false,
    });
    try {
      const res = await daemon.router.dispatch({ id: "d1", method: "decision.status", params: {} });
      assert.equal("result" in res, true);
      const st = (res as { result: any }).result;
      assert.equal(typeof st.available, "boolean");
      assert.equal(st.providers.google.defaultModel, "gemini-decision-1");
    } finally {
      await daemon.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("auto-derives outgoingRouteHints from downstream labels/personas and prunes multi-inputs via AttentionJoin in MessageFlowRuntimeV2", async () => {
    const ws = mkdtempSync(join(tmpdir(), "calcite-att-rt-"));
    try {
      const registry = new PrefabRegistry({ workspaceDir: ws });
      const archive = new SlotArchiveStore({ workspaceDir: ws });
      const topology: GraphTopologyDef = {
        schemaVersion: 2,
        id: "g-attention",
        name: "Attention Join Test",
        version: 1,
        profileTags: [],
        maxLoopCount: 3,
        nodes: {
          s_core: {
            uid: "s_core",
            prefabId: "builtin:source-task",
            primitive: "source",
            overrides: { label: "崩溃堆栈日志", source: { defaultContent: "FATAL: ParsecVddController timeout at line 386 during mountVirtualDisplay." } },
            lifecycle: "active",
            execMode: "active",
          },
          s_bg: {
            uid: "s_bg",
            prefabId: "builtin:source-task",
            primitive: "source",
            overrides: { label: "历史版本说明", source: { defaultContent: "上周我们升级了虚拟副屏驱动版本并调整了心跳间隔。".repeat(20) } },
            lifecycle: "active",
            execMode: "active",
          },
          s_noise: {
            uid: "s_noise",
            prefabId: "builtin:source-task",
            primitive: "source",
            overrides: { label: "食堂午餐菜单", source: { defaultContent: "今日食堂菜单：红烧肉、番茄炒蛋、米饭、紫菜蛋花汤。".repeat(30) } },
            lifecycle: "active",
            execMode: "active",
          },
          synth: {
            uid: "synth",
            prefabId: "builtin:agent",
            primitive: "worker",
            overrides: {
              label: "故障根因分析官",
              persona: "根据崩溃堆栈定位 Parsec 虚拟副屏超时根因并给出修复方案",
              attentionJoin: {
                enabled: true,
                highThreshold: 2.0,
                midThreshold: 1.0,
                summaryMaxChars: 120,
                keepTopOne: true,
              },
            },
            lifecycle: "active",
            execMode: "active",
          },
        },
        edges: {
          e_core: { id: "e_core", from: "s_core", to: "synth", kind: "required", enabled: true },
          e_bg: { id: "e_bg", from: "s_bg", to: "synth", kind: "required", enabled: true },
          e_noise: { id: "e_noise", from: "s_noise", to: "synth", kind: "required", enabled: true },
        },
        blackboard: {},
      };

      const svc = new CalciteDecisionService({
        agentDir: ws,
        apiKeys: { google: "mock-key" },
        fetchFn: (async (_url: string | URL, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? "{}"));
          const qKeys = Object.keys(body.questions ?? {});
          const answers: Record<string, unknown> = {};
          for (const k of qKeys) {
            const instr = String(body.questions[k]?.instructions ?? "");
            if (instr.includes("崩溃堆栈日志")) {
              answers[k] = { type: "score", score: 2.95, probabilities: { "3": 0.95 }, confidence: 0.95 };
            } else if (instr.includes("历史版本说明")) {
              answers[k] = { type: "score", score: 1.45, probabilities: { "1": 0.55, "2": 0.45 }, confidence: 0.55 };
            } else {
              answers[k] = { type: "score", score: 0.08, probabilities: { "0": 0.92 }, confidence: 0.92 };
            }
          }
          return new Response(
            JSON.stringify({ answers, usage: { total_input_tokens: 300, total_output_tokens: 0 } }),
            { status: 200 },
          );
        }) as typeof fetch,
      });

      let synthReceivedInput = "";
      const factory: ExecutorFactoryV2 = {
        async create(node: CompiledNodePlan): Promise<NodeExecutorV2> {
          if (node.primitive === "source") return new PassthroughExecutor(node.uid);
          return {
            nodeUid: node.uid,
            async execute(req) {
              synthReceivedInput = req.input;
              return { content: "root cause found", verdict: "PASS" };
            },
            async reset() {},
            refresh() {},
            dispose() {},
          };
        },
      };

      const events: any[] = [];
      const rt = new MessageFlowRuntimeV2({
        runId: "run-att-1",
        topology,
        prefabs: registry,
        archive,
        executors: factory,
        attentionEvaluator: (req) => svc.evaluateAttentionJoin(req),
        onEvent: (ev) => events.push(ev),
      });

      const res = await rt.run({ graphId: "g-attention", branchId: "main", target: { mode: "full" } });
      assert.equal(res.status, "completed");
      // High-attention crash log kept verbatim; noise menu completely masked out!
      assert.match(synthReceivedInput, /FATAL: ParsecVddController timeout/);
      assert.doesNotMatch(synthReceivedInput, /红烧肉/);
      assert.match(synthReceivedInput, /中注意力/);
      assert.match(synthReceivedInput, /已屏蔽 1 路低相关噪声/);

      const synthSlot = archive.getEntry("g-attention", "main", "synth", 1);
      assert.equal(synthSlot?.output.attentionScores?.e_core?.tier, "full");
      assert.equal(synthSlot?.output.attentionScores?.e_bg?.tier, "summary");
      assert.equal(synthSlot?.output.attentionScores?.e_noise?.tier, "masked");

      const projector = new RunViewProjector();
      const view = projector.project({
        run: {
          schemaVersion: 2,
          runId: "run-att-1",
          graphId: "g-attention",
          graphVersion: 1,
          branchId: "main",
          goal: { text: "attention test", source: "user_supplied" },
          status: "completed",
          createdAt: Date.now(),
          endedAt: Date.now(),
        },
        slots: [synthSlot!],
        events,
        traces: [],
      });
      const synthNode = view.nodes.find((n) => n.nodeUid === "synth");
      assert.equal(synthNode?.lastAttentionScores?.e_noise?.tier, "masked");
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("auto-derives outgoingRouteHints into DecisionGateExecutor when branchCriteria is omitted", async () => {
    const ws = mkdtempSync(join(tmpdir(), "calcite-hints-rt-"));
    try {
      const registry = new PrefabRegistry({ workspaceDir: ws });
      const archive = new SlotArchiveStore({ workspaceDir: ws });
      const topology: GraphTopologyDef = {
        schemaVersion: 2,
        id: "g-hints",
        name: "Zero-Config Route Hints",
        version: 1,
        profileTags: [],
        maxLoopCount: 3,
        nodes: {
          src: {
            uid: "src",
            prefabId: "builtin:source-task",
            primitive: "source",
            overrides: { label: "任务源" },
            lifecycle: "active",
            execMode: "active",
          },
          router: {
            uid: "router",
            prefabId: "builtin:router",
            primitive: "judge",
            overrides: {
              label: "零配置路由官",
              decisionGate: {
                enabled: true,
                mode: "sparse_noul",
                threshold: 0.5,
              },
            },
            lifecycle: "active",
            execMode: "active",
          },
          n_music: {
            uid: "n_music",
            prefabId: "builtin:agent",
            primitive: "worker",
            overrides: {
              label: "网易云音乐专员",
              persona: "负责播歌、切歌、查看歌单与暂停播放",
            },
            lifecycle: "active",
            execMode: "active",
          },
          n_code: {
            uid: "n_code",
            prefabId: "builtin:agent",
            primitive: "worker",
            overrides: {
              label: "代码重构工程师",
              persona: "负责修改 TypeScript 源码与运行单元测试",
            },
            lifecycle: "active",
            execMode: "active",
          },
        },
        edges: {
          e0: { id: "e0", from: "src", to: "router", kind: "required", enabled: true },
          e1: { id: "e1", from: "router", to: "n_music", kind: "conditional", conditionRoute: "music", enabled: true },
          e2: { id: "e2", from: "router", to: "n_code", kind: "conditional", conditionRoute: "code", enabled: true },
        },
        blackboard: {},
      };

      let capturedQuestions: Record<string, any> = {};
      const svc = new CalciteDecisionService({
        agentDir: ws,
        apiKeys: { google: "mock-key" },
        fetchFn: (async (_url: string | URL, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? "{}"));
          capturedQuestions = body.questions ?? {};
          return new Response(
            JSON.stringify({
              answers: {
                branch_0: { type: "noul", noul: 0.93, confidence: 0.93 },
                branch_1: { type: "noul", noul: 0.04, confidence: 0.96 },
              },
              usage: { total_input_tokens: 140, total_output_tokens: 0 },
            }),
            { status: 200 },
          );
        }) as typeof fetch,
      });

      const factory: ExecutorFactoryV2 = {
        async create(node: CompiledNodePlan): Promise<NodeExecutorV2> {
          if (node.primitive === "source") return new PassthroughExecutor(node.uid);
          if (node.uid === "router") {
            assert.match(node.outgoingRouteHints?.music ?? "", /网易云音乐专员/);
            assert.match(node.outgoingRouteHints?.code ?? "", /代码重构工程师/);
            return new DecisionGateExecutor(node, {
              decisionService: svc,
              createFallbackExecutor: () => new PassthroughExecutor(node.uid),
            });
          }
          return new PassthroughExecutor(node.uid);
        },
      };

      const rt = new MessageFlowRuntimeV2({
        runId: "run-hints-1",
        topology,
        prefabs: registry,
        archive,
        executors: factory,
      });
      const res = await rt.run({
        graphId: "g-hints",
        branchId: "main",
        target: { mode: "full" },
        goal: { text: "帮我放一首轻音乐", source: "user_supplied" },
      });
      assert.equal(res.status, "completed");
      const allInstr = Object.values(capturedQuestions)
        .map((q: any) => String(q?.instructions ?? ""))
        .join("\n");
      assert.match(allInstr, /网易云音乐专员/);
      assert.match(allInstr, /代码重构工程师/);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
