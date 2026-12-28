/**
 * 最小必要方法面（注册进 RpcRegistry）。
 * 分组：system / graph / run / supervise。方法集以 list_methods 为单一真相。
 *
 * 传输层（stdio JSON-RPC / HTTP / IPC）不在本包内——本包只定义与分发。
 */
import type { GraphDef, Question, Supervisor } from "@calcite/contract";
import { GraphStore } from "@calcite/store";
import {
  applyPlan,
  approvePlan,
  answerPreflight,
  createIntervention,
  createPlan,
  createPreflight,
  rejectPlan,
  setInterventionStatus,
  type SupervisionStore,
} from "@calcite/supervision";
import { RpcRegistry } from "./registry.ts";
import type { RunCatalog } from "./run-catalog.ts";

/** 运行控制（启动/恢复/停止）由应用侧实现，RPC 只做转发。 */
export interface RunController {
  start(graph: GraphDef, opts?: Record<string, unknown>): Promise<{ runId: string }>;
  resume(runId: string): Promise<{ runId: string }>;
  stop(runId: string): Promise<void>;
}

/** 监督桥：列出待答问题 + 应答（LocalSupervisor 满足）。 */
export interface SupervisionBridge {
  list(): Question[];
  answer(id: string, text: string): void;
}

export interface RpcDeps {
  workspace: string;
  graphStore: GraphStore;
  runs: RunCatalog;
  controller?: RunController;
  supervision?: SupervisionBridge;
  supervisor?: Supervisor;
  /** 计划 / 预检 / 干预的领域存储（可选）。 */
  supervisionStore?: SupervisionStore;
  version?: string;
}

function requireController(c: RunController | undefined): RunController {
  if (!c) throw new Error("未配置 RunController");
  return c;
}

function mustPlan(ss: SupervisionStore, planId: string) {
  const plan = ss.getPlan(planId);
  if (!plan) throw new Error(`计划不存在：${planId}`);
  return plan;
}

export function createRpcRegistry(deps: RpcDeps): RpcRegistry {
  const registry = new RpcRegistry({ workspace: deps.workspace });

  // ── system ──
  registry
    .register("system.ping", () => "pong")
    .register("system.get_version", () => deps.version ?? "0.0.0")
    .register("system.get_workspace", () => deps.workspace)
    .register("system.list_methods", () => registry.listMethods());

  // ── graph ──
  registry
    .register("graph.save", (p: { graph: GraphDef; message?: string }) =>
      ({ version: deps.graphStore.save(p.graph, p.message) }))
    .register("graph.load", (p: { graphId: string; version?: number }) =>
      deps.graphStore.load(p.graphId, p.version))
    .register("graph.versions", (p: { graphId: string }) =>
      deps.graphStore.listVersions(p.graphId))
    .register("graph.snapshot_run", (p: { graphId: string; runId: string; graph: GraphDef }) => {
      deps.graphStore.snapshotRun(p.graphId, p.runId, p.graph);
      return { ok: true };
    });

  // ── run ──
  registry
    .register("run.list", () => deps.runs.list())
    .register("run.status", (p: { runId: string }) => {
      const st = deps.runs.status(p.runId);
      if (!st) throw new Error(`运行不存在：${p.runId}`);
      return st;
    })
    .register("run.events", (p: { runId: string; limit?: number }) => deps.runs.events(p.runId, p.limit))
    .register("run.start", async (p: { graph: GraphDef; options?: Record<string, unknown> }) =>
      requireController(deps.controller).start(p.graph, p.options))
    .register("run.resume", async (p: { runId: string }) =>
      requireController(deps.controller).resume(p.runId))
    .register("run.stop", async (p: { runId: string }) => {
      await requireController(deps.controller).stop(p.runId);
      return { ok: true };
    });

  // ── 计划 / 预检 / 干预（监督域）──
  const ss = deps.supervisionStore;
  registry
    .register("plan.create", (p: { title: string; steps: any[]; graphId?: string; runId?: string }) => {
      if (!ss) throw new Error("未配置 SupervisionStore");
      const plan = createPlan({ title: p.title, steps: p.steps, graphId: p.graphId, runId: p.runId });
      ss.savePlan(plan);
      return plan;
    })
    .register("plan.get", (p: { planId: string }) => {
      if (!ss) throw new Error("未配置 SupervisionStore");
      return mustPlan(ss, p.planId);
    })
    .register("plan.list", () => (ss ? ss.listPlans() : []))
    .register("plan.approve", (p: { planId: string }) => {
      if (!ss) throw new Error("未配置 SupervisionStore");
      const next = approvePlan(mustPlan(ss, p.planId));
      ss.savePlan(next);
      return next;
    })
    .register("plan.reject", (p: { planId: string }) => {
      if (!ss) throw new Error("未配置 SupervisionStore");
      const next = rejectPlan(mustPlan(ss, p.planId));
      ss.savePlan(next);
      return next;
    })
    .register("plan.apply", (p: { planId: string }) => {
      if (!ss) throw new Error("未配置 SupervisionStore");
      const next = applyPlan(mustPlan(ss, p.planId));
      ss.savePlan(next);
      return next;
    })
    .register("preflight.create", (p: { graphId: string; questions: string[] }) => {
      if (!ss) throw new Error("未配置 SupervisionStore");
      const pf = createPreflight(p.graphId, p.questions);
      ss.savePreflight(pf);
      return pf;
    })
    .register("preflight.get", (p: { preflightId: string }) => {
      if (!ss) throw new Error("未配置 SupervisionStore");
      const pf = ss.getPreflight(p.preflightId);
      if (!pf) throw new Error(`预检不存在：${p.preflightId}`);
      return pf;
    })
    .register("preflight.answer", (p: { preflightId: string; questionId: string; answer: string }) => {
      if (!ss) throw new Error("未配置 SupervisionStore");
      const pf = ss.getPreflight(p.preflightId);
      if (!pf) throw new Error(`预检不存在：${p.preflightId}`);
      const next = answerPreflight(pf, p.questionId, p.answer);
      ss.savePreflight(next);
      return next;
    })
    .register("intervention.create", (p: { runId: string; target: any; targetId: string; patch: string; note?: string }) => {
      if (!ss) throw new Error("未配置 SupervisionStore");
      const iv = createIntervention(p);
      ss.saveIntervention(iv);
      return iv;
    })
    .register("intervention.list", (p: { runId?: string }) => (ss ? ss.listInterventions(p.runId) : []))
    .register("intervention.apply", (p: { interventionId: string }) => {
      if (!ss) throw new Error("未配置 SupervisionStore");
      const iv = ss.getIntervention(p.interventionId);
      if (!iv) throw new Error(`干预不存在：${p.interventionId}`);
      const next = setInterventionStatus(iv, "applied");
      ss.saveIntervention(next);
      return next;
    })
    .register("intervention.discard", (p: { interventionId: string }) => {
      if (!ss) throw new Error("未配置 SupervisionStore");
      const iv = ss.getIntervention(p.interventionId);
      if (!iv) throw new Error(`干预不存在：${p.interventionId}`);
      const next = setInterventionStatus(iv, "discarded");
      ss.saveIntervention(next);
      return next;
    });

  // ── supervise ──
  registry
    .register("supervise.pending", () => (deps.supervision ? deps.supervision.list() : []))
    .register("supervise.answer", (p: { questionId: string; answer: string }) => {
      if (!deps.supervision) throw new Error("未配置监督器");
      deps.supervision.answer(p.questionId, p.answer);
      return { ok: true };
    });

  return registry;
}
