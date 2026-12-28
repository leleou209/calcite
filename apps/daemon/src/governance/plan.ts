import { canonicalDeepEqual, type Governance as G } from "@calcite/contract";

import {
  cyclic,
  invalid,
  isRecord,
  locked,
  parsePlanInput,
  unresolved,
  type GoalDraft,
  type StepDraft,
} from "./validate-input.ts";

const FROZEN_STEP_STATUS: ReadonlySet<string> = new Set(["accepted", "void", "running", "review"]);
const FROZEN_GOAL_STATUS: ReadonlySet<string> = new Set(["done", "void"]);
const READY_STATUS: ReadonlySet<string> = new Set(["pending", "ready"]);

function isFrozenStep(step: G.Step): boolean {
  return FROZEN_STEP_STATUS.has(step.status) || step.execution !== undefined;
}

function sameMembers(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const known = new Set(b);
  for (const value of a) if (!known.has(value)) return false;
  return true;
}

function rotateToEarliest(cycle: readonly string[], order: ReadonlyMap<string, number>): string[] {
  const body = cycle.slice(0, cycle.length - 1);
  let best = 0;
  for (let index = 1; index < body.length; index += 1) {
    const here = order.get(body[index] ?? "") ?? Number.MAX_SAFE_INTEGER;
    const soFar = order.get(body[best] ?? "") ?? Number.MAX_SAFE_INTEGER;
    if (here < soFar) best = index;
  }
  const rotated = [...body.slice(best), ...body.slice(0, best)];
  if (rotated.length > 0) rotated.push(rotated[0] as string);
  return rotated;
}

function findCycle(steps: readonly StepDraft[], order: ReadonlyMap<string, number>): string[] | null {
  const total = steps.length;
  const indegree = new Int32Array(total);
  const dependents: number[][] = [];
  for (let index = 0; index < total; index += 1) dependents.push([]);
  for (let index = 0; index < total; index += 1) {
    const needs = steps[index]?.needs ?? [];
    indegree[index] = needs.length;
    for (const need of needs) {
      const target = order.get(need);
      if (target === undefined) continue;
      dependents[target]?.push(index);
    }
  }
  const settled = new Uint8Array(total);
  const queue: number[] = [];
  for (let index = 0; index < total; index += 1) if (indegree[index] === 0) queue.push(index);
  let head = 0;
  let drained = 0;
  while (head < queue.length) {
    const node = queue[head] as number;
    head += 1;
    settled[node] = 1;
    drained += 1;
    for (const dependent of dependents[node] ?? []) {
      indegree[dependent] = indegree[dependent] - 1;
      if (indegree[dependent] === 0) queue.push(dependent);
    }
  }
  if (drained === total) return null;

  const onPath = new Uint8Array(total);
  const finished = new Uint8Array(total);
  for (let root = 0; root < total; root += 1) {
    if (settled[root] === 1 || finished[root] === 1 || onPath[root] === 1) continue;
    const frames: { node: number; next: number }[] = [{ node: root, next: 0 }];
    onPath[root] = 1;
    while (frames.length > 0) {
      const frame = frames[frames.length - 1] as { node: number; next: number };
      const needs = steps[frame.node]?.needs ?? [];
      if (frame.next >= needs.length) {
        onPath[frame.node] = 0;
        finished[frame.node] = 1;
        frames.pop();
        continue;
      }
      const need = needs[frame.next] as string;
      frame.next += 1;
      const child = order.get(need);
      if (child === undefined) continue;
      if (settled[child] === 1) continue;
      if (onPath[child] === 1) {
        const opened = frames.findIndex(entry => entry.node === child);
        if (opened < 0) continue;
        const cycle = frames.slice(opened).map(entry => steps[entry.node]?.id ?? "");
        cycle.push(steps[child]?.id ?? "");
        return rotateToEarliest(cycle, order);
      }
      if (finished[child] === 1) continue;
      frames.push({ node: child, next: 0 });
      onPath[child] = 1;
    }
  }
  return null;
}

export const check: G.PlanKernel["check"] = (raw, previous, members) => {
  const parsed = parsePlanInput(raw);
  if (!parsed.ok) return parsed;
  const plan = parsed.plan;

  if (!isRecord(previous) || !Array.isArray(previous.goals) || !Array.isArray(previous.steps)) {
    return invalid(["$previous"]);
  }

  const prevGoals = new Map<string, G.Goal>(previous.goals.map(g => [g.id, g]));
  const prevSteps = new Map<string, G.Step>(previous.steps.map(s => [s.id, s]));
  if (prevGoals.size !== previous.goals.length || prevSteps.size !== previous.steps.length) {
    return invalid(["$previous"]);
  }

  const goalIds = new Set<string>();
  for (const draft of plan.goals) goalIds.add(draft.id);
  const stepOrder = new Map<string, number>();
  for (let index = 0; index < plan.steps.length; index += 1) {
    stepOrder.set(plan.steps[index]?.id ?? "", index);
  }

  for (let index = 0; index < plan.steps.length; index += 1) {
    const draft = plan.steps[index] as StepDraft;
    if (!goalIds.has(draft.goalId)) return unresolved(["steps", String(index), "goalId"]);
  }
  for (let index = 0; index < plan.steps.length; index += 1) {
    const draft = plan.steps[index] as StepDraft;
    for (const need of draft.needs) {
      if (!stepOrder.has(need)) return unresolved(["steps", String(index), "needs", need]);
      if (prevSteps.get(need)?.status === "void") {
        return invalid(["steps", String(index), "needs", need]);
      }
    }
  }
  const assignees = new Map<string, G.Step["assignee"]>();
  for (let index = 0; index < plan.steps.length; index += 1) {
    const draft = plan.steps[index] as StepDraft;
    const assignee = members.get(draft.assigneeRef);
    if (assignee === undefined) return unresolved(["steps", String(index), "assigneeRef"]);
    if (!isRecord(assignee)) return unresolved(["steps", String(index), "assigneeRef"]);
    assignees.set(draft.id, assignee);
  }

  const goalDrafts = new Map<string, GoalDraft>();
  for (const draft of plan.goals) goalDrafts.set(draft.id, draft);
  for (const goal of prevGoals.values()) {
    if (!FROZEN_GOAL_STATUS.has(goal.status)) continue;
    const draft = goalDrafts.get(goal.id);
    if (draft === undefined) return locked(["goals", goal.id]);
    if (draft.title !== goal.title) return locked(["goals", goal.id, "title"]);
  }
  for (const step of prevSteps.values()) {
    if (!isFrozenStep(step)) continue;
    const index = stepOrder.get(step.id);
    if (index === undefined) return locked(["steps", step.id]);
    const draft = plan.steps[index] as StepDraft;
    const path = ["steps", step.id];
    if (draft.goalId !== step.goalId) return locked([...path, "goalId"]);
    if (!sameMembers(draft.needs, step.needs ?? [])) return locked([...path, "needs"]);
    if (draft.expected !== step.expected) return locked([...path, "expected"]);
    const assignee = assignees.get(step.id);
    if (assignee === undefined) return locked([...path, "assigneeRef"]);
    if (!canonicalDeepEqual(assignee, step.assignee)) {
      return locked([...path, "assigneeRef"]);
    }
  }
  for (let index = 0; index < plan.steps.length; index += 1) {
    const draft = plan.steps[index] as StepDraft;
    if (prevSteps.get(draft.id)?.goalId === draft.goalId) continue;
    const previousGoal = prevGoals.get(draft.goalId);
    if (previousGoal !== undefined && FROZEN_GOAL_STATUS.has(previousGoal.status)) {
      return locked(["steps", String(index), "goalId"]);
    }
  }

  const ring = findCycle(plan.steps, stepOrder);
  if (ring !== null) return cyclic(ring);

  const goals: G.Goal[] = plan.goals.map(draft => {
    const previousGoal = prevGoals.get(draft.id);
    if (previousGoal === undefined) {
      return { id: draft.id, title: draft.title, status: "pending" };
    }
    return { ...previousGoal, id: draft.id, title: draft.title };
  });
  const steps: G.Step[] = plan.steps.map(draft => {
    const previousStep = prevSteps.get(draft.id);
    const assignee = assignees.get(draft.id) as G.Step["assignee"];
    const next: G.Step = {
      id: draft.id,
      goalId: draft.goalId,
      needs: [...draft.needs],
      expected: draft.expected,
      assignee,
      status: previousStep === undefined ? "pending" : previousStep.status,
    };
    if (previousStep?.graphRevision !== undefined) next.graphRevision = previousStep.graphRevision;
    if (previousStep?.execution !== undefined) next.execution = previousStep.execution;
    return next;
  });
  const statuses = new Map<string, G.Step["status"]>();
  for (const step of steps) statuses.set(step.id, step.status);
  const readyIds: string[] = [];
  for (const step of steps) {
    if (!READY_STATUS.has(step.status)) continue;
    step.status = step.needs.every(need => statuses.get(need) === "accepted") ? "ready" : "pending";
    if (step.status === "ready") readyIds.push(step.id);
  }
  return { ok: true, state: structuredClone({ goals, steps }), readyIds };
};
