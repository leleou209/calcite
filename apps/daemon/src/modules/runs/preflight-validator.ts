/**
 * @calcite/daemon · U05 runs —— 单节点/局部/室节点统一作用域模型预检、显式运行上限与目标推导。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { StalenessEngine, type ExecutionPlanV2, type PartialExecTarget } from "@calcite/archive";
import {
  ModelNotConfiguredError,
  type GraphTopologyDef,
  type NodeConfig,
  type NodeInstanceDef,
  type NodePrimitive,
  type RunGoal,
} from "@calcite/contract";
import {
  compileChamberForExecution,
  isChamberBusUid,
  isChamberNode,
  isWiringNodeInstance,
} from "@calcite/graph";
import { resolveExplicitLimits } from "@calcite/runtime";
import { readProjectEnvironment } from "../../context-files.ts";
import type { ManagedRunBudgetConfig } from "./managed-run-bridge.ts";
import {
  UnprocessableGoalError,
  isVirtualChamberWiringUid,
  nodeRequiresLlmModel,
  type RunControllerHost,
} from "./run-types.ts";

function resolvePreflightNodeUids(
host: RunControllerHost,
  plan: ExecutionPlanV2,
  target: PartialExecTarget,
  graphId: string,
  branchId: string,
): string[] {
  const prefabVersions: Record<string, number> = {};
  for (const node of Object.values(plan.nodes)) {
    if (node.prefabId === undefined) continue;
    const prefab = host.d.prefabs.get(node.prefabId);
    if (prefab !== undefined) prefabVersions[node.prefabId] = prefab.version;
  }
  try {
    const staleness = StalenessEngine.evaluate(plan, host.d.archive, graphId, branchId, {
      prefabVersions,
    });
    const partial = StalenessEngine.planPartialExecution(
      plan,
      staleness,
      target,
      host.d.archive,
      graphId,
      branchId,
    );
    return partial.nodesToExecute;
  } catch {
    return fallbackPreflightNodeUids(plan, target);
  }
}

/** 当 planPartialExecution 因上游缺留档等原因抛错时，仅按拓扑范围兜底确定预检节点集，绝不误扫全图。 */
function fallbackPreflightNodeUids(plan: ExecutionPlanV2, target: PartialExecTarget): string[] {
  switch (target.mode) {
    case "run_single_node":
      return plan.nodes[target.nodeUid] ? [target.nodeUid] : [];
    case "replay_from_node": {
      if (!plan.nodes[target.nodeUid]) return [];
      const visited = new Set<string>([target.nodeUid]);
      const queue = [target.nodeUid];
      const out: string[] = [];
      while (queue.length > 0) {
        const uid = queue.shift()!;
        const node = plan.nodes[uid];
        if (!node || node.execMode === "mute") continue;
        out.push(uid);
        for (const next of plan.forwardAdj[uid] ?? []) {
          if (!visited.has(next)) {
            visited.add(next);
            queue.push(next);
          }
        }
      }
      return out;
    }
    case "run_to_node": {
      if (!plan.nodes[target.nodeUid]) return [];
      const visited = new Set<string>([target.nodeUid]);
      const queue = [target.nodeUid];
      const out: string[] = [];
      while (queue.length > 0) {
        const uid = queue.shift()!;
        const node = plan.nodes[uid];
        if (!node || node.execMode === "mute") continue;
        out.push(uid);
        for (const prev of plan.reverseAdj[uid] ?? []) {
          if (!visited.has(prev)) {
            visited.add(prev);
            queue.push(prev);
          }
        }
      }
      return out;
    }
    case "dirty_only":
    case "full":
    default:
      return plan.topoOrder.length > 0 ? [...plan.topoOrder] : Object.keys(plan.nodes);
  }
}

/** 递归检查室节点内联子图中的活跃待执行 LLM 节点。 */
function collectMissingModelsInChamber(
host: RunControllerHost,
  inlineGraph: GraphTopologyDef,
  missing: Array<{ nodeUid: string; label: string; reason: string }>,
  depth = 0,
): void {
  if (!host.d.modelService || depth > 32) return;
  for (const inst of Object.values(inlineGraph.nodes)) {
    if (inst.lifecycle !== "active") continue;
    if (inst.execMode !== "active") continue;
    if (isChamberBusUid(inst.uid) || isVirtualChamberWiringUid(inst.uid)) continue;
    if (isWiringNodeInstance(inst, host.d.prefabs)) continue;
    let resolvedConfig: NodeConfig;
    try {
      resolvedConfig = host.d.prefabs.resolveInstance(inst);
    } catch {
      continue;
    }
    if (
      inst.primitive === "subgraph" &&
      resolvedConfig.subgraph?.mode === "chamber" &&
      resolvedConfig.subgraph.inlineGraph
    ) {
      collectMissingModelsInChamber(host, resolvedConfig.subgraph.inlineGraph, missing, depth + 1);
      continue;
    }
    if (!nodeRequiresLlmModel(inst.primitive as NodePrimitive, resolvedConfig)) continue;
    const resolved = host.d.modelService.resolveModelForNode(resolvedConfig, "node");
    if (!resolved.ok) {
      missing.push({
        nodeUid: inst.uid,
        label: resolvedConfig.label ?? inst.uid,
        reason: resolved.reason,
      });
    }
  }
}

/** W3-2 / U0-1：按 target 实际执行范围执行启动前模型预检（跳过非活跃/bypass/mute/非 LLM 节点）。 */
export function preflightModelsForPlan(
host: RunControllerHost,
  plan: ExecutionPlanV2,
  target: PartialExecTarget,
  graphId: string,
  branchId: string,
): void {
  if (!host.d.modelService || host.d.skipModelPrecheck) return;
  const scopedUids = resolvePreflightNodeUids(host, plan, target, graphId, branchId);
  const missing: Array<{ nodeUid: string; label: string; reason: string }> = [];
  for (const uid of scopedUids) {
    const node = plan.nodes[uid];
    if (!node || node.execMode !== "active") continue;
    if (
      node.primitive === "subgraph" &&
      node.config.subgraph?.mode === "chamber" &&
      node.config.subgraph.inlineGraph
    ) {
      collectMissingModelsInChamber(host, node.config.subgraph.inlineGraph, missing, 0);
      continue;
    }
    if (!nodeRequiresLlmModel(node.primitive, node.config)) continue;
    const resolved = host.d.modelService.resolveModelForNode(node.config, "node");
    if (!resolved.ok) {
      missing.push({
        nodeUid: node.uid,
        label: node.config.label ?? node.uid,
        reason: resolved.reason,
      });
    }
  }
  if (missing.length > 0) throw new ModelNotConfiguredError(missing);
}

/** 写 runStore（持久化）并同步 hub.publishRunEvent（SSE），严格复用 EventLog 权威 seq（W21-7）。 */

export function runtimeLimitOptions(managedBudget?: ManagedRunBudgetConfig): {
  maxConcurrent?: number;
  limits?: { maxLoopCount?: number; maxToolCalls?: number; maxWallClockMs?: number; wrapUpMs?: number };
} {
  const explicit = resolveExplicitLimits(process.env);
  const limits: { maxLoopCount?: number; maxToolCalls?: number; maxWallClockMs?: number; wrapUpMs?: number } = {
    ...(explicit.maxLoopCount !== undefined ? { maxLoopCount: explicit.maxLoopCount } : {}),
  };
  if (managedBudget) {
    // 0 = 关闭该项硬限制（仍保留提示词约束）。
    if (managedBudget.maxToolCalls > 0) limits.maxToolCalls = managedBudget.maxToolCalls;
    if (managedBudget.maxWallClockMs > 0) limits.maxWallClockMs = managedBudget.maxWallClockMs;
    if (managedBudget.wrapUpMs > 0) limits.wrapUpMs = managedBudget.wrapUpMs;
  }
  return {
    ...(explicit.maxConcurrent !== undefined ? { maxConcurrent: explicit.maxConcurrent } : {}),
    ...(Object.keys(limits).length > 0 ? { limits } : {}),
  };
}

/** W20-5：goal 四优先级推导（入参 → source.defaultContent → context/goal.md → unknown）。 */
export function deriveGoal(host: RunControllerHost, raw: unknown, plan: ExecutionPlanV2, graphId: string): RunGoal {
  const MAX_GOAL_CHARS = 8 * 1024;
  const clamp = (text: string): string =>
    text.length > MAX_GOAL_CHARS ? `${text.slice(0, MAX_GOAL_CHARS)}\n…（goal 已截断至 8KiB）` : text;

  let goal: RunGoal;
  if (typeof raw === "string") {
    goal = { text: clamp(raw.trim()), source: "user_supplied" };
  } else if (raw !== undefined && raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as { text?: unknown; source?: unknown };
    const source = ["user_supplied", "graph_source", "context_file", "environment", "unknown"].includes(
      String(obj.source),
    )
      ? (obj.source as RunGoal["source"])
      : "user_supplied";
    goal = { text: clamp(typeof obj.text === "string" ? obj.text.trim() : ""), source };
  } else if (raw !== undefined && raw !== null) {
    throw new UnprocessableGoalError("goal 必须是字符串或 { text, source } 对象");
  } else {
    goal = { text: "", source: "unknown" };
  }

  if (goal.text.length === 0) {
    for (const uid of plan.topoOrder) {
      const node = plan.nodes[uid];
      if (!node || node.primitive !== "source") continue;
      const text = node.config.source?.defaultContent?.trim() ?? "";
      if (text.length > 0) {
        goal = { text: clamp(text), source: "graph_source", derivedFrom: uid };
        break;
      }
    }
  }
  if (goal.text.length === 0) {
    const goalFile = join(host.d.workspaceDir, ".calcite", "graphs", graphId, "context", "goal.md");
    if (existsSync(goalFile)) {
      try {
        const text = readFileSync(goalFile, "utf8").trim();
        if (text.length > 0) goal = { text: clamp(text), source: "context_file" };
      } catch {
        /* 读失败则保留更具体的 unknown，不静默假装有 goal */
      }
    }
  }

  // W6-3：environment.md 作为只读环境说明拼入；空 goal 时整体作为 environment 来源。
  const projectEnv = readProjectEnvironment(host.d.workspaceDir);
  if (projectEnv !== null) {
    const section = `［项目环境说明 · environment.md］\n${projectEnv}`;
    goal =
      goal.text.length > 0
        ? { ...goal, text: `${goal.text}\n\n${section}` }
        : { text: section, source: "environment" };
  }
  return goal;
}

/** W20-2：统一终态落盘（run.json + cost.json + 内存索引），取消态不被 report 覆盖。 */
