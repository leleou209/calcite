import type { Governance as G } from "@calcite/contract";

export type PlanReason = "invalid" | "cycle" | "locked" | "unresolved";

export type PlanViolation = { ok: false; reason: PlanReason; path: string[] };

export type GoalDraft = G.PlanInput["goals"][number];
export type StepDraft = G.PlanInput["steps"][number];
export type ParsedPlan = G.PlanInput;
export type ParseResult = { ok: true; plan: ParsedPlan } | PlanViolation;

export const MAX_ITEMS = 100_000;

export function fail(reason: PlanReason, path: readonly string[]): PlanViolation {
  return { ok: false, reason, path: [...path] };
}

export function invalid(path: readonly string[]): PlanViolation {
  return fail("invalid", path);
}

export function locked(path: readonly string[]): PlanViolation {
  return fail("locked", path);
}

export function unresolved(path: readonly string[]): PlanViolation {
  return fail("unresolved", path);
}

export function cyclic(path: readonly string[]): PlanViolation {
  return fail("cycle", path);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  if (Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export type Slot =
  | { state: "missing" }
  | { state: "accessor" }
  | { state: "value"; value: unknown };

export function slot(container: object, key: string): Slot {
  const descriptor = Object.getOwnPropertyDescriptor(container, key);
  if (descriptor === undefined) return { state: "missing" };
  if (!("value" in descriptor)) return { state: "accessor" };
  return { state: "value", value: descriptor.value };
}

export function unexpectedKey(
  record: Record<string, unknown>,
  allowed: readonly string[],
): string | undefined {
  for (const key of Object.getOwnPropertyNames(record)) {
    if (!allowed.includes(key)) return key;
  }
  return undefined;
}

export function readText(
  value: unknown,
  path: readonly string[],
): { ok: true; value: string } | PlanViolation {
  if (typeof value !== "string") return invalid(path);
  if (value.trim().length === 0) return invalid(path);
  return { ok: true, value };
}

const PLAN_KEYS = ["goals", "steps"] as const;
const GOAL_KEYS = ["id", "title"] as const;
const STEP_KEYS = ["id", "goalId", "needs", "expected", "assigneeRef"] as const;

function parseGoals(value: unknown): { ok: true; goals: GoalDraft[] } | PlanViolation {
  if (!Array.isArray(value)) return invalid(["goals"]);
  if (value.length > MAX_ITEMS) return invalid(["goals"]);
  const goals: GoalDraft[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const at = ["goals", String(index)];
    const entry = slot(value, String(index));
    if (entry.state !== "value") return invalid(at);
    if (!isRecord(entry.value)) return invalid(at);
    const record = entry.value;
    const extra = unexpectedKey(record, GOAL_KEYS);
    if (extra !== undefined) return invalid([...at, extra]);
    const idSlot = slot(record, "id");
    if (idSlot.state !== "value") return invalid([...at, "id"]);
    const id = readText(idSlot.value, [...at, "id"]);
    if (!id.ok) return id;
    const titleSlot = slot(record, "title");
    if (titleSlot.state !== "value") return invalid([...at, "title"]);
    const title = readText(titleSlot.value, [...at, "title"]);
    if (!title.ok) return title;
    if (seen.has(id.value)) return invalid([...at, "id"]);
    seen.add(id.value);
    goals.push({ id: id.value, title: title.value });
  }
  return { ok: true, goals };
}

function parseNeeds(
  value: unknown,
  selfId: string,
  at: readonly string[],
): { ok: true; needs: string[] } | PlanViolation {
  const path = [...at, "needs"];
  if (!Array.isArray(value)) return invalid(path);
  if (value.length > MAX_ITEMS) return invalid(path);
  const needs: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const entry = slot(value, String(index));
    if (entry.state !== "value") return invalid(path);
    const need = readText(entry.value, path);
    if (!need.ok) return need;
    if (need.value === selfId) return invalid(path);
    if (seen.has(need.value)) return invalid(path);
    seen.add(need.value);
    needs.push(need.value);
  }
  return { ok: true, needs };
}

function parseSteps(value: unknown): { ok: true; steps: StepDraft[] } | PlanViolation {
  if (!Array.isArray(value)) return invalid(["steps"]);
  if (value.length > MAX_ITEMS) return invalid(["steps"]);
  const steps: StepDraft[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const at = ["steps", String(index)];
    const entry = slot(value, String(index));
    if (entry.state !== "value") return invalid(at);
    if (!isRecord(entry.value)) return invalid(at);
    const record = entry.value;
    const extra = unexpectedKey(record, STEP_KEYS);
    if (extra !== undefined) return invalid([...at, extra]);
    const idSlot = slot(record, "id");
    if (idSlot.state !== "value") return invalid([...at, "id"]);
    const id = readText(idSlot.value, [...at, "id"]);
    if (!id.ok) return id;
    if (seen.has(id.value)) return invalid([...at, "id"]);
    seen.add(id.value);
    const goalSlot = slot(record, "goalId");
    if (goalSlot.state !== "value") return invalid([...at, "goalId"]);
    const goalId = readText(goalSlot.value, [...at, "goalId"]);
    if (!goalId.ok) return goalId;
    const needsSlot = slot(record, "needs");
    if (needsSlot.state !== "value") return invalid([...at, "needs"]);
    const needs = parseNeeds(needsSlot.value, id.value, at);
    if (!needs.ok) return needs;
    const expectedSlot = slot(record, "expected");
    if (expectedSlot.state !== "value") return invalid([...at, "expected"]);
    const expected = readText(expectedSlot.value, [...at, "expected"]);
    if (!expected.ok) return expected;
    const refSlot = slot(record, "assigneeRef");
    if (refSlot.state !== "value") return invalid([...at, "assigneeRef"]);
    const assigneeRef = readText(refSlot.value, [...at, "assigneeRef"]);
    if (!assigneeRef.ok) return assigneeRef;
    steps.push({
      id: id.value,
      goalId: goalId.value,
      needs: needs.needs,
      expected: expected.value,
      assigneeRef: assigneeRef.value,
    });
  }
  return { ok: true, steps };
}

const INTENT_KEYS = {
  create: ["kind", "ref", "prefabId", "purpose"],
  wire: ["kind", "from", "outPort", "to", "inPort"],
  configure: ["kind", "ref", "inputBindings"],
} as const;

function intentText(value: unknown, at: readonly string[]): string {
  const parsed = readText(value, at);
  if (!parsed.ok) {
    throw new Error(`第 ${Number(at[0]) + 1} 项组织意图字段无效：${at.join(".")}；请填写非空字符串`);
  }
  return parsed.value;
}

/**
 * 受限组织意图白名单：只接受 create / wire / configure 及其声明字段。
 * 身份、归属、角色、工具、路径一律不在可提交范围内，多余字段整批拒绝。
 */
export function parseIntents(raw: unknown): G.Intent[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("组织批次不能为空；请至少提交一个 create / wire / configure 意图");
  }
  if (raw.length > MAX_ITEMS) throw new Error("组织批次超出数量上限；请拆成更小的批次");
  const intents: G.Intent[] = [];
  const refs = new Set<string>();
  for (let index = 0; index < raw.length; index += 1) {
    const at = [String(index)];
    const entry = slot(raw, String(index));
    if (entry.state !== "value") {
      throw new Error(`第 ${index + 1} 项组织意图不能留空；请提交完整对象`);
    }
    if (!isRecord(entry.value)) {
      throw new Error(`第 ${index + 1} 项组织意图无效；请按 create / wire / configure 的字段集提交`);
    }
    const record = entry.value;
    if (typeof record.kind !== "string" || !Object.hasOwn(INTENT_KEYS, record.kind)) {
      throw new Error(
        `第 ${index + 1} 项意图类型不受支持：${String(record.kind)}；只允许 create / wire / configure`,
      );
    }
    const extra = unexpectedKey(record, INTENT_KEYS[record.kind as keyof typeof INTENT_KEYS]);
    if (extra !== undefined) {
      throw new Error(`第 ${index + 1} 项组织意图包含未支持字段：${extra}；请删除后重新提交`);
    }
    if (record.kind === "create") {
      const ref = intentText(record.ref, at);
      if (refs.has(ref)) {
        throw new Error(`第 ${index + 1} 项临时引用 ${ref} 重复；请为每个新节点使用唯一临时名`);
      }
      refs.add(ref);
      intents.push({
        kind: "create",
        ref,
        prefabId: intentText(record.prefabId, [...at, "prefabId"]),
        purpose: intentText(record.purpose, [...at, "purpose"]),
      });
      continue;
    }
    if (record.kind === "wire") {
      intents.push({
        kind: "wire",
        from: intentText(record.from, [...at, "from"]),
        outPort: intentText(record.outPort, [...at, "outPort"]),
        to: intentText(record.to, [...at, "to"]),
        inPort: intentText(record.inPort, [...at, "inPort"]),
      });
      continue;
    }
    const bindingsSlot = slot(record, "inputBindings");
    if (bindingsSlot.state !== "value" || !isRecord(bindingsSlot.value)) {
      throw new Error(`第 ${index + 1} 项配置意图缺少输入绑定表；请提交 { key: 字符串值 }`);
    }
    const inputBindings: Record<string, string> = {};
    for (const key of Object.getOwnPropertyNames(bindingsSlot.value)) {
      const value = slot(bindingsSlot.value, key);
      if (value.state !== "value" || typeof value.value !== "string") {
        throw new Error(
          `第 ${index + 1} 项输入绑定 ${key} 的值必须是字符串；请将数字或布尔值改为文本`,
        );
      }
      inputBindings[key] = value.value;
    }
    intents.push({
      kind: "configure",
      ref: intentText(record.ref, [...at, "ref"]),
      inputBindings,
    });
  }
  return intents;
}

export function parsePlanInput(raw: unknown): ParseResult {
  if (!isRecord(raw)) return invalid(["$"]);
  const extra = unexpectedKey(raw, PLAN_KEYS);
  if (extra !== undefined) return invalid([extra]);
  const goalsSlot = slot(raw, "goals");
  if (goalsSlot.state !== "value") return invalid(["goals"]);
  const goals = parseGoals(goalsSlot.value);
  if (!goals.ok) return goals;
  const stepsSlot = slot(raw, "steps");
  if (stepsSlot.state !== "value") return invalid(["steps"]);
  const steps = parseSteps(stepsSlot.value);
  if (!steps.ok) return steps;
  return { ok: true, plan: { goals: goals.goals, steps: steps.steps } };
}
