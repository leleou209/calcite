import test from "node:test";
import assert from "node:assert/strict";

import type { Governance as G } from "@calcite/contract";

import { check } from "../../apps/daemon/src/governance/plan.ts";

function member(nodeUid: string): G.Step["assignee"] {
  return {
    rootGraphId: "root",
    branchId: "main",
    chamberPath: ["/"],
    nodeUid,
    kind: "worker",
    incarnation: "inc-1",
  };
}

function members(...refs: string[]): Map<string, G.Step["assignee"]> {
  return new Map(refs.map(ref => [ref, member(ref)]));
}

function goal(id: string, title = "交付", status: G.Goal["status"] = "pending"): G.Goal {
  return { id, title, status };
}

function step(seed: Partial<G.Step> & { id: string }): G.Step {
  const next: G.Step = {
    id: seed.id,
    goalId: seed.goalId ?? "g-main",
    needs: seed.needs ?? [],
    expected: seed.expected ?? "artifact",
    assignee: seed.assignee ?? member(seed.id),
    status: seed.status ?? "pending",
  };
  if (seed.graphRevision !== undefined) next.graphRevision = seed.graphRevision;
  if (seed.execution !== undefined) next.execution = seed.execution;
  return next;
}

function emptyPlan(): G.PlanState {
  return { goals: [], steps: [] };
}

type RawStep = {
  id: string;
  goalId?: string;
  needs?: string[];
  expected?: string;
  assigneeRef?: string;
};

function rawPlan(
  goals: readonly { id: string; title: string }[],
  steps: readonly RawStep[],
): unknown {
  return {
    goals: goals.map(entry => ({ id: entry.id, title: entry.title })),
    steps: steps.map(entry => ({
      id: entry.id,
      goalId: entry.goalId ?? "g-main",
      needs: entry.needs ?? [],
      expected: entry.expected ?? "artifact",
      assigneeRef: entry.assigneeRef ?? entry.id,
    })),
  };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const key of Object.getOwnPropertyNames(value)) {
      deepFreeze((value as unknown as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

test("首次修订：无依赖步骤就绪，依赖未接受的步骤不就绪", () => {
  const result = check(
    rawPlan([{ id: "g-main", title: "交付清单" }], [
      { id: "s1" },
      { id: "s2", needs: ["s1"] },
      { id: "s3", needs: ["s1"] },
    ]),
    emptyPlan(),
    members("s1", "s2", "s3"),
  );
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.readyIds, ["s1"]);
  assert.deepEqual(result.state.goals, [{ id: "g-main", title: "交付清单", status: "pending" }]);
  assert.deepEqual(
    result.state.steps.map(entry => entry.status),
    ["ready", "pending", "pending"],
  );
  assert.deepEqual(result.state.steps[0]?.assignee, member("s1"));
  assert.deepEqual(result.state.steps[0]?.needs, []);
});

test("已接受前置使等待中的分支按输入顺序就绪，重复求值稳定且不动 previous", () => {
  const previous: G.PlanState = {
    goals: [goal("g-main", "交付清单", "active")],
    steps: [
      step({ id: "p1", status: "accepted", execution: { kind: "run", runId: "r1", actionId: "a1" } }),
      step({ id: "p2", needs: ["p1"], status: "ready" }),
      step({ id: "p3", needs: ["p1"], status: "ready" }),
      step({ id: "p4", needs: ["p2", "p3"], status: "pending" }),
    ],
  };
  const before = structuredClone(previous);
  const input = rawPlan([{ id: "g-main", title: "交付清单" }], [
    { id: "p1" },
    { id: "p2", needs: ["p1"] },
    { id: "p3", needs: ["p1"] },
    { id: "p4", needs: ["p2", "p3"] },
  ]);
  const first = check(input, previous, members("p1", "p2", "p3", "p4"));
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.deepEqual(first.readyIds, ["p2", "p3"]);
  assert.deepEqual(
    first.state.steps.map(entry => entry.status),
    ["accepted", "ready", "ready", "pending"],
  );
  assert.deepEqual(first.state.steps[0]?.execution, { kind: "run", runId: "r1", actionId: "a1" });
  const second = check(input, previous, members("p1", "p2", "p3", "p4"));
  assert.deepEqual(second, first);
  assert.deepEqual(previous, before);
});

test("依赖成环返回闭合序列，从输入中最先出现的环成员开始", () => {
  const result = check(
    rawPlan([{ id: "g-main", title: "交付" }], [
      { id: "a", needs: ["b"] },
      { id: "b", needs: ["c"] },
      { id: "c", needs: ["a"] },
    ]),
    emptyPlan(),
    members("a", "b", "c"),
  );
  assert.deepEqual(result, { ok: false, reason: "cycle", path: ["a", "b", "c", "a"] });
});

test("环入口在环外时路径只含环成员并旋转到最早成员", () => {
  const result = check(
    rawPlan([{ id: "g-main", title: "交付" }], [
      { id: "a", needs: ["y"] },
      { id: "x", needs: ["y"] },
      { id: "y", needs: ["x"] },
    ]),
    emptyPlan(),
    members("a", "x", "y"),
  );
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.reason, "cycle");
  assert.deepEqual(result.path, ["x", "y", "x"]);
});

test("已验收步骤冻结：不能移除，也不能改写验收内容", () => {
  const previous: G.PlanState = {
    goals: [goal("g-main", "交付", "active")],
    steps: [step({ id: "s1", status: "accepted", expected: "report.md" })],
  };
  const removed = check(
    rawPlan([{ id: "g-main", title: "交付" }], []),
    previous,
    members("s1"),
  );
  assert.deepEqual(removed, { ok: false, reason: "locked", path: ["steps", "s1"] });
  const rewritten = check(
    rawPlan([{ id: "g-main", title: "交付" }], [{ id: "s1", expected: "report-v2.md" }]),
    previous,
    members("s1"),
  );
  assert.deepEqual(rewritten, {
    ok: false,
    reason: "locked",
    path: ["steps", "s1", "expected"],
  });
});

test("已派发步骤的执行记录不可替换", () => {
  const previous: G.PlanState = {
    goals: [goal("g-main", "交付", "active")],
    steps: [
      step({
        id: "s1",
        status: "running",
        expected: "a.json",
        execution: { kind: "run", runId: "r1", actionId: "act-1" },
      }),
    ],
  };
  const result = check(
    rawPlan([{ id: "g-main", title: "交付" }], [{ id: "s1", needs: ["s2"] }, { id: "s2" }]),
    previous,
    members("s1", "s2"),
  );
  assert.deepEqual(result, {
    ok: false,
    reason: "locked",
    path: ["steps", "s1", "needs"],
  });
});

test("未派发步骤可重绑成员，状态与执行记录保留", () => {
  const previous: G.PlanState = {
    goals: [goal("g-main", "交付", "active")],
    steps: [step({ id: "s1", status: "ready", assignee: member("m-old") })],
  };
  const before = structuredClone(previous);
  const result = check(
    rawPlan([{ id: "g-main", title: "交付" }], [{ id: "s1", assigneeRef: "m-new" }]),
    previous,
    new Map([["m-new", member("m-new")]]),
  );
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.state.steps.length, 1);
  assert.equal(result.state.steps[0]?.status, "ready");
  assert.deepEqual(result.state.steps[0]?.assignee, member("m-new"));
  assert.deepEqual(result.readyIds, ["s1"]);
  assert.deepEqual(previous, before);
  assert.notEqual(result.state, previous);
  assert.notEqual(result.state.steps, previous.steps);
});

test("未知成员只回报本单输入路径", () => {
  const result = check(
    rawPlan([{ id: "g-main", title: "交付" }], [{ id: "s1", assigneeRef: "foreign-member" }]),
    emptyPlan(),
    members("s1"),
  );
  assert.deepEqual(result, { ok: false, reason: "unresolved", path: ["steps", "0", "assigneeRef"] });
  if (!result.ok) assert.ok(!result.path.includes("foreign-member"));
});

test("未知目标与未知依赖分别回报", () => {
  const badGoal = check(
    rawPlan([{ id: "g-main", title: "交付" }], [{ id: "s1", goalId: "g-other" }]),
    emptyPlan(),
    members("s1"),
  );
  assert.deepEqual(badGoal, { ok: false, reason: "unresolved", path: ["steps", "0", "goalId"] });
  const badNeed = check(
    rawPlan([{ id: "g-main", title: "交付" }], [{ id: "s1", needs: ["s9"] }]),
    emptyPlan(),
    members("s1"),
  );
  assert.deepEqual(badNeed, {
    ok: false,
    reason: "unresolved",
    path: ["steps", "0", "needs", "s9"],
  });
});

test("依赖已作废步骤整批拒绝", () => {
  const previous: G.PlanState = {
    goals: [goal("g-main", "交付", "active")],
    steps: [step({ id: "v1", status: "void", expected: "drop.md" })],
  };
  const result = check(
    rawPlan([{ id: "g-main", title: "交付" }], [
      { id: "v1", expected: "drop.md" },
      { id: "s1", needs: ["v1"] },
    ]),
    previous,
    members("v1", "s1"),
  );
  assert.deepEqual(result, {
    ok: false,
    reason: "invalid",
    path: ["steps", "1", "needs", "v1"],
  });
});

test("已达成的目标冻结：不能删除、改名或追加新步骤", () => {
  const previous: G.PlanState = {
    goals: [goal("g-main", "交付清单", "done")],
    steps: [step({ id: "s1", status: "accepted" })],
  };
  const dropped = check(
    rawPlan([{ id: "g-extra", title: "别的" }], [{ id: "s1", goalId: "g-extra" }]),
    previous,
    members("s1"),
  );
  assert.deepEqual(dropped, { ok: false, reason: "locked", path: ["goals", "g-main"] });
  const renamed = check(
    rawPlan([{ id: "g-main", title: "放宽标准" }], [{ id: "s1" }]),
    previous,
    members("s1"),
  );
  assert.deepEqual(renamed, { ok: false, reason: "locked", path: ["goals", "g-main", "title"] });
  const extended = check(
    rawPlan([{ id: "g-main", title: "交付清单" }], [{ id: "s1" }, { id: "s2" }]),
    previous,
    members("s1", "s2"),
  );
  assert.deepEqual(extended, { ok: false, reason: "locked", path: ["steps", "1", "goalId"] });
});

test("重复 id 与重复依赖按输入位置拒绝", () => {
  const duplicateId = check(
    rawPlan([{ id: "g-main", title: "交付" }], [{ id: "s1" }, { id: "s1" }]),
    emptyPlan(),
    members("s1"),
  );
  assert.deepEqual(duplicateId, { ok: false, reason: "invalid", path: ["steps", "1", "id"] });
  const duplicateNeed = check(
    rawPlan([{ id: "g-main", title: "交付" }], [{ id: "s1" }, { id: "s2", needs: ["s1", "s1"] }]),
    emptyPlan(),
    members("s1", "s2"),
  );
  assert.deepEqual(duplicateNeed, { ok: false, reason: "invalid", path: ["steps", "1", "needs"] });
});

test("恶意与非规范输入一律 invalid，且不调用访问器", () => {
  class ForeignInstance {
    readonly goals: unknown[] = [];
    readonly steps: unknown[] = [];
  }
  const cases: unknown[] = [
    null,
    undefined,
    "plan",
    42,
    [],
    new Date(),
    new ForeignInstance(),
    { steps: [] },
    { goals: [], steps: [], extra: true },
    {
      goals: [],
      steps: [{ id: "s1", goalId: "g", needs: [], expected: "e", assigneeRef: "s1", status: "accepted" }],
    },
    {
      goals: [],
      steps: [{ id: "s1", goalId: "g", needs: [], expected: "e", assigneeRef: "s1", execution: { kind: "run" } }],
    },
    { goals: [{ id: "g", title: "交付", status: "done" }], steps: [] },
    JSON.parse('{"goals":[],"steps":[],"__proto__":{"polluted":true}}'),
    { goals: [], steps: [{ id: "s1", goalId: "g", needs: ["s1"], expected: "e", assigneeRef: "s1" }] },
    { goals: [], steps: [{ id: "s1", goalId: "g", needs: [], expected: "   ", assigneeRef: "s1" }] },
  ];
  const empty = emptyPlan();
  const refs = members("s1");
  for (const raw of cases) {
    const result = check(raw, empty, refs);
    assert.equal(result.ok, false);
    if (result.ok) continue;
    assert.equal(result.reason, "invalid");
    assert.ok(result.path.length > 0);
  }

  const withGetter: Record<string, unknown> = { goals: [], steps: [] };
  Object.defineProperty(withGetter, "goals", {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error("boom");
    },
  });
  const getterResult = check(withGetter, empty, refs);
  assert.equal(getterResult.ok, false);
  if (!getterResult.ok) assert.equal(getterResult.reason, "invalid");

  const sparse = { goals: [], steps: new Array(1) };
  const sparseResult = check(sparse, empty, refs);
  assert.equal(sparseResult.ok, false);
  if (!sparseResult.ok) assert.deepEqual(sparseResult.path, ["steps", "0"]);
});

test("成功求值不修改 previous，也不复用其对象", () => {
  const previous = deepFreeze<G.PlanState>({
    goals: [goal("g-main", "交付", "active")],
    steps: [
      step({ id: "s1", status: "accepted" }),
      step({ id: "s2", status: "ready", needs: ["s1"] }),
    ],
  });
  const snapshot = structuredClone(previous);
  const result = check(
    rawPlan(
      [
        { id: "g-main", title: "交付" },
        { id: "g-next", title: "下一步" },
      ],
      [{ id: "s1" }, { id: "s2", needs: ["s1"] }, { id: "s3", needs: ["s2"] }],
    ),
    previous,
    members("s1", "s2", "s3"),
  );
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(previous, snapshot);
  assert.deepEqual(result.readyIds, ["s2"]);
  assert.equal(result.state.goals.length, 2);
  assert.equal(result.state.goals[1]?.status, "pending");
  assert.notEqual(result.state, previous);
  assert.notEqual(result.state.goals, previous.goals);
  assert.notEqual(result.state.steps, previous.steps);
  assert.notEqual(result.state.steps[0], previous.steps[0]);
});

test("空计划合法且无就绪项", () => {
  const result = check(rawPlan([], []), emptyPlan(), new Map());
  assert.deepEqual(result, { ok: true, state: { goals: [], steps: [] }, readyIds: [] });
});

test("长依赖链线性求值，不递归溢出", () => {
  const total = 4000;
  const steps: RawStep[] = [];
  const refs: string[] = [];
  for (let index = 0; index < total; index += 1) {
    const id = `s${index}`;
    refs.push(id);
    steps.push(index === 0 ? { id } : { id, needs: [`s${index - 1}`] });
  }
  const result = check(
    rawPlan([{ id: "g-main", title: "长链" }], steps),
    emptyPlan(),
    members(...refs),
  );
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.state.steps.length, total);
  assert.deepEqual(result.readyIds, ["s0"]);
});

test("长环仍返回闭合序列且从最早成员起", () => {
  const total = 1200;
  const steps: RawStep[] = [];
  const refs: string[] = [];
  for (let index = 0; index < total; index += 1) {
    const id = `c${index}`;
    refs.push(id);
    steps.push({ id, needs: [`c${(index + 1) % total}`] });
  }
  const result = check(
    rawPlan([{ id: "g-main", title: "长环" }], steps),
    emptyPlan(),
    members(...refs),
  );
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.reason, "cycle");
  assert.equal(result.path.length, total + 1);
  assert.equal(result.path[0], "c0");
  assert.equal(result.path[result.path.length - 1], "c0");
});
