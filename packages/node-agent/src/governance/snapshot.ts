/**
 * G16 · 指挥官治理回合快照投影（精简增量视图，剥离重型内部元数据）。
 */
import { canonicalJson, type Governance as G } from "@calcite/contract";
import type { GovernanceTurn } from "./types.ts";

function compactText(value: string, max: number): string {
  const trimmed = value.replace(/\s+/g, " ").trim();
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

/** 步骤 assignee → 当前辖区 memberRef，供 runStep 直接使用（模型不必自己推算哈希）。 */
export function snapshotAssigneeRef(step: G.Step, members: readonly G.Member[]): string | null {
  if (!("nodeUid" in step.assignee)) return null;
  const assignee = step.assignee;
  if (assignee.incarnation.startsWith("ephemeral:")) {
    return `ephemeral:${assignee.nodeUid}`;
  }
  if (assignee.incarnation.startsWith("pool:")) {
    return assignee.incarnation;
  }
  const match = members.find((member) =>
    member.key.nodeUid === assignee.nodeUid &&
    canonicalJson(member.key.chamberPath) === canonicalJson(assignee.chamberPath) &&
    member.incarnation === assignee.incarnation);
  return match?.memberRef ?? null;
}

/** 精简任务知识架指针（只投影路径、摘要与约束摘录，不注入整卷正文）。 */
export function compactMissionCabinet(cabinet: G.MissionCabinetInfo | undefined) {
  if (!cabinet) return undefined;
  return {
    cabinetRef: cabinet.cabinetRef,
    folderPath: cabinet.folderPath,
    ...(cabinet.writable !== undefined ? { writable: cabinet.writable } : {}),
    ...(cabinet.files?.length
      ? { files: cabinet.files.map((f) => ({ name: f.name, path: f.path, ...(f.digest ? { digest: f.digest } : {}) })) }
      : {}),
    ...(cabinet.constraintsDigest ? { constraintsDigest: cabinet.constraintsDigest } : {}),
    ...(cabinet.constraintsExcerpt ? { constraintsExcerpt: compactText(cabinet.constraintsExcerpt, 280) } : {}),
  };
}

/** 精简活跃临时工人摘要。 */
export function compactEphemeralWorkers(workers: readonly G.EphemeralWorkerSummary[] | undefined) {
  if (!workers?.length) return undefined;
  const active = workers.filter((w) => w.status !== "retired");
  if (!active.length) return undefined;
  return active.map((w) => ({
    workerId: w.workerId,
    label: w.label,
    prefabId: w.prefabId,
    status: w.status,
    ...(w.stepId ? { stepId: w.stepId } : {}),
    ...(w.model ? { model: w.model } : {}),
    ...(w.ownedPaths?.length ? { ownedPaths: w.ownedPaths } : {}),
    ...(w.currentTool ? { currentTool: w.currentTool } : {}),
    ...(w.worktreePath ? { worktreePath: w.worktreePath } : {}),
  }));
}

export interface SnapshotPlanResult {
  handoff?: G.OrderWrite["handoff"];
  order?: {
    id: string;
    objective: string;
    references?: G.TaskReference[];
    requirements?: readonly G.Requirement[];
    criteria: G.Order["criteria"];
    status: G.Order["status"];
    attempt: number;
    mode: G.Order["mode"];
    limits: G.Limits;
    parent: G.Order["parent"] | null;
  };
  goals?: Array<{ id: string; title: string; status: G.Goal["status"]; reason?: string }>;
  steps?: Array<
    | { id: string; status: "accepted" | "void"; execution?: G.Step["execution"] }
    | {
        id: string;
        goalId: string;
        needs: string[];
        expected: string;
        status: G.Step["status"];
        assigneeRef: string | null;
        execution?: G.Step["execution"];
      }
  >;
  completedStepsCount?: number;
  missionCabinet?: ReturnType<typeof compactMissionCabinet>;
  ephemeralWorkers?: ReturnType<typeof compactEphemeralWorkers>;
}

/**
 * 新会话也必须看到的订单/计划快照；只暴露模型可操作字段，不带身份与内部执行重对象。
 * 已验收/作废步骤仅保留最小 `{ id, status, execution }`，将上下文预算留给活跃/待办步骤。
 */
export function snapshotPlan(turn: GovernanceTurn, members: readonly G.Member[]): SnapshotPlanResult {
  const snapshot = turn.snapshot;
  const missionCabinet = compactMissionCabinet(turn.missionCabinet);
  const ephemeralWorkers = compactEphemeralWorkers(turn.ephemeralWorkers);
  if (snapshot === undefined) {
    return {
      ...(missionCabinet ? { missionCabinet } : {}),
      ...(ephemeralWorkers ? { ephemeralWorkers } : {}),
    };
  }
  const { order, goals, steps } = snapshot;
  const doneSteps = steps.filter((s) => s.status === "accepted" || s.status === "void").length;
  return {
    ...(snapshot.handoff ? { handoff: snapshot.handoff } : {}),
    order: {
      id: order.id,
      objective: order.objective,
      ...(order.references?.length ? { references: order.references } : {}),
      ...(order.requirements?.length ? { requirements: order.requirements } : {}),
      criteria: order.criteria,
      status: order.status,
      attempt: order.attempt,
      mode: order.mode,
      limits: order.limits,
      parent: order.parent ?? null,
    },
    goals: goals.map((goal) => ({
      id: goal.id,
      title: goal.title,
      status: goal.status,
      ...(goal.reason === undefined ? {} : { reason: goal.reason }),
    })),
    steps: steps.map((step) => {
      if (step.status === "accepted" || step.status === "void") {
        return {
          id: step.id,
          status: step.status,
          ...(step.execution === undefined ? {} : { execution: step.execution }),
        };
      }
      return {
        id: step.id,
        goalId: step.goalId,
        needs: step.needs,
        expected: compactText(step.expected, 200),
        status: step.status,
        assigneeRef: snapshotAssigneeRef(step, members),
        ...(step.execution === undefined ? {} : { execution: step.execution }),
      };
    }),
    ...(doneSteps > 0 ? { completedStepsCount: doneSteps } : {}),
    ...(missionCabinet ? { missionCabinet } : {}),
    ...(ephemeralWorkers ? { ephemeralWorkers } : {}),
  };
}
