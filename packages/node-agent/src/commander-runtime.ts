/**
 * 指挥官运行时：order → goal → plan → execute → report 的持久状态机。
 *
 * 状态落在节点会话目录的 `commander-state.json`，跨回合恢复；UI 中的
 * `config.commander` 仍可覆盖状态（例如用户下达新 order）。模型每轮在
 * `<commander_state>...</commander_state>` 中回写目标、计划、报告与经验。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  CommanderGoalState,
  CommanderNodeConfig,
} from "@calcite/contract";

const STATUSES = new Set(["idle", "parsing_order", "planning", "executing", "reporting", "done", "rework"]);
const GOAL_STATUSES = new Set(["pending", "active", "done", "blocked"]);

export const COMMANDER_STATE_FILE = "commander-state.json";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function normalizeStatus(value: unknown): CommanderNodeConfig["status"] | undefined {
  return typeof value === "string" && STATUSES.has(value)
    ? (value as CommanderNodeConfig["status"])
    : undefined;
}

function normalizeGoals(value: unknown): CommanderGoalState[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const goals: CommanderGoalState[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      const title = item.trim();
      if (title) goals.push({ id: `G${goals.length + 1}`, title, status: "pending" });
      continue;
    }
    const rec = asRecord(item);
    if (!rec) continue;
    const id = String(rec.id ?? "").trim() || `G${goals.length + 1}`;
    const title = String(rec.title ?? "").trim();
    if (!title) continue;
    const status =
      typeof rec.status === "string" && GOAL_STATUSES.has(rec.status)
        ? (rec.status as CommanderGoalState["status"])
        : "pending";
    const note = typeof rec.note === "string" && rec.note.trim() ? rec.note.trim() : undefined;
    goals.push({ id, title, status, ...(note ? { note } : {}) });
  }
  return goals;
}

/** 只保留模型中明确提供的字段，避免把旧值清空。 */
function pickState(value: Record<string, unknown>): CommanderNodeConfig {
  const next: CommanderNodeConfig = {};
  const currentOrder = asString(value.currentOrder);
  if (currentOrder !== undefined) next.currentOrder = currentOrder;
  const goals = normalizeGoals(value.goals);
  if (goals !== undefined) next.goals = goals;
  const plan = asString(value.plan);
  if (plan !== undefined) next.plan = plan;
  const report = asString(value.report);
  if (report !== undefined) next.report = report;
  const memory = asString(value.memory);
  if (memory !== undefined) next.memory = memory;
  const mistakeBook = asString(value.mistakeBook);
  if (mistakeBook !== undefined) next.mistakeBook = mistakeBook;
  const status = normalizeStatus(value.status);
  if (status !== undefined) next.status = status;
  return next;
}

/** 从模型输出中读取 `<commander_state>` 或包含治理字段的 ```json 代码块。 */
export function parseCommanderState(content: string): CommanderNodeConfig | undefined {
  if (!content) return undefined;
  const tag = /<commander_state>\s*([\s\S]*?)<\/commander_state>/i.exec(content);
  if (tag?.[1]) {
    try {
      const rec = asRecord(JSON.parse(tag[1]));
      if (rec) return pickState(rec);
    } catch {
      /* 继续尝试 ```json 代码块 */
    }
  }
  const blocks = [...content.matchAll(/```json\s*([\s\S]*?)```/gi)];
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const raw = blocks[index]?.[1];
    if (!raw) continue;
    try {
      const parsed = asRecord(JSON.parse(raw));
      const rec = parsed ? (asRecord(parsed.commander_state) ?? parsed) : undefined;
      if (!rec) continue;
      if (!("currentOrder" in rec || "goals" in rec || "plan" in rec || "report" in rec || "status" in rec)) {
        continue;
      }
      return pickState(rec);
    } catch {
      /* 尝试更早的代码块 */
    }
  }
  return undefined;
}

/**
 * 从上游内容提取上级 order。只认显式 `<order>` 标签或含 order/currentOrder 的 JSON，
 * 避免把普通数据边内容误当成新命令。
 */
export function extractParentOrder(content: string): string | undefined {
  if (!content) return undefined;
  const tagged = /<order>\s*([\s\S]*?)<\/order>/i.exec(content);
  if (tagged?.[1]?.trim()) return tagged[1].trim();
  for (const block of [...content.matchAll(/```json\s*([\s\S]*?)```/gi)].reverse()) {
    const raw = block[1];
    if (!raw) continue;
    try {
      const parsed = asRecord(JSON.parse(raw));
      const rec = parsed ? (asRecord(parsed.commander_state) ?? parsed) : undefined;
      const order = String(rec?.order ?? rec?.currentOrder ?? "").trim();
      if (order) return order;
    } catch {
      /* 忽略损坏 JSON，继续找更早的代码块 */
    }
  }
  return undefined;
}

export function mergeCommanderState(
  base: CommanderNodeConfig | undefined,
  patch: CommanderNodeConfig | undefined,
): CommanderNodeConfig {
  return { ...(base ?? {}), ...(patch ?? {}) };
}

function configOverrides(config: CommanderNodeConfig | undefined): CommanderNodeConfig {
  if (!config) return {};
  const next: CommanderNodeConfig = {};
  if (config.currentOrder?.trim()) next.currentOrder = config.currentOrder.trim();
  if (Array.isArray(config.goals) && config.goals.length > 0) next.goals = config.goals;
  if (config.plan?.trim()) next.plan = config.plan;
  if (config.report?.trim()) next.report = config.report;
  if (config.memory?.trim()) next.memory = config.memory;
  if (config.mistakeBook?.trim()) next.mistakeBook = config.mistakeBook;
  if (config.status && config.status !== "idle") next.status = config.status;
  return next;
}

/**
 * 计算本轮开始状态：
 * - UI 传入的新 order ≠ 已持久化 order 时，视为新任务：清空上一轮 goals/plan/report；
 * - 同 order 则恢复持久状态，UI 非空字段可覆盖；
 * - 没有持久状态时从 config 起步，默认进入 parsing_order。
 */
export function resolveCommanderStartState(
  persisted: CommanderNodeConfig | undefined,
  config: CommanderNodeConfig | undefined,
): CommanderNodeConfig {
  const fromConfig = configOverrides(config);
  if (!persisted) {
    return {
      currentOrder: "",
      goals: [],
      plan: "",
      report: "",
      memory: "",
      mistakeBook: "",
      ...fromConfig,
      status: fromConfig.status ?? (fromConfig.currentOrder ? "parsing_order" : "idle"),
    };
  }
  const nextOrder = fromConfig.currentOrder?.trim();
  if (nextOrder && nextOrder !== persisted.currentOrder?.trim()) {
    return {
      ...persisted,
      ...fromConfig,
      goals: fromConfig.goals ?? [],
      plan: fromConfig.plan ?? "",
      report: "",
      status: fromConfig.status ?? "parsing_order",
      memory: fromConfig.memory ?? persisted.memory ?? "",
      mistakeBook: fromConfig.mistakeBook ?? persisted.mistakeBook ?? "",
    };
  }
  return {
    ...persisted,
    ...fromConfig,
    status: fromConfig.status ?? persisted.status ?? "idle",
  };
}

function statePath(sessionDir: string): string {
  return join(sessionDir, COMMANDER_STATE_FILE);
}

export function readCommanderState(sessionDir: string): CommanderNodeConfig | undefined {
  const file = statePath(sessionDir);
  if (!existsSync(file)) return undefined;
  try {
    const rec = asRecord(JSON.parse(readFileSync(file, "utf8")));
    return rec ? pickState(rec) : undefined;
  } catch {
    return undefined;
  }
}

export function writeCommanderState(sessionDir: string, state: CommanderNodeConfig): void {
  const file = statePath(sessionDir);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

/**
 * 收尾状态：有 report 且模型未显式给出状态时自动置 done；仍为执行中则保持。
 * 返工（rework）不会被自动覆盖。
 */
export function settleCommanderState(
  next: CommanderNodeConfig,
  previous: CommanderNodeConfig | undefined,
): CommanderNodeConfig {
  const status = next.status ?? previous?.status;
  if (status === "rework") return { ...next, status: "rework" };
  if (status === "done" && !next.report?.trim() && !previous?.report?.trim()) {
    return { ...next, status: "reporting" };
  }
  if (next.report?.trim() && (!status || status === "executing" || status === "reporting" || status === "planning")) {
    // report 只是“向上报告”，不是完成凭证：只要还有未完成 goal，就不能自动 done。
    const goals = next.goals ?? previous?.goals ?? [];
    if (goals.length > 0 && goals.some((goal) => goal.status !== "done")) {
      return { ...next, status: status ?? "executing" };
    }
    return { ...next, status: "done" };
  }
  return status ? { ...next, status } : next;
}

/**
 * 上级 order 注入：同 order 恢复；新 order 重新拆解 goal/plan。
 * 只清空执行态，保留 memory/mistakeBook 作为跨任务经验。
 */
export function applyParentOrder(
  state: CommanderNodeConfig,
  parentOrder: string | undefined,
): CommanderNodeConfig {
  const order = String(parentOrder ?? "").trim();
  if (!order || order === String(state.currentOrder ?? "").trim()) return state;
  return {
    ...state,
    currentOrder: order,
    goals: [],
    plan: "",
    report: "",
    status: "parsing_order",
    memory: state.memory ?? "",
    mistakeBook: state.mistakeBook ?? "",
  };
}

/** 子指挥官给上级的汇报载荷：供父级读取/验收，不直接改父状态文件。 */
export function commanderReportPayload(
  state: CommanderNodeConfig,
  parentCommanderId: string | undefined,
): { parentCommanderId: string; currentOrder: string; report: string; status: string; goals: CommanderGoalState[] } | undefined {
  const parent = String(parentCommanderId ?? "").trim();
  const report = String(state.report ?? "").trim();
  if (!parent || !report) return undefined;
  return {
    parentCommanderId: parent,
    currentOrder: state.currentOrder ?? "",
    report,
    status: state.status ?? "idle",
    goals: state.goals ?? [],
  };
}

/** 给指挥官系统提示词追加运行时强制契约。 */
export function commanderRuntimeContract(state: CommanderNodeConfig): string {
  const goals = Array.isArray(state.goals) ? state.goals : [];
  return [
    "## 指挥官运行时状态机（强制）",
    "每轮必须按 order → goal → plan → execute → report 推进；order 未完成时恢复既有会话，不要重新开始。",
    "每轮回复末尾必须原样输出一个状态块（JSON 必须可解析）：",
    "<commander_state>",
    JSON.stringify(
      {
        currentOrder: state.currentOrder ?? "",
        goals: goals.map((goal) => ({ id: goal.id, title: goal.title, status: goal.status ?? "pending", ...(goal.note ? { note: goal.note } : {}) })),
        plan: state.plan ?? "",
        report: state.report ?? "",
        status: state.status ?? "idle",
        memory: state.memory ?? "",
        mistakeBook: state.mistakeBook ?? "",
      },
      null,
      2,
    ),
    "</commander_state>",
    "规则：",
    "- goals 必须是 {id,title,status} 对象数组，禁止用字符串数组。",
    "- 新 order 先拆 goals，再写 plan；执行中保持 status=executing。",
    "- 向下级下达新命令时，用 <order>命令正文</order> 包裹；子指挥官会把它注入 currentOrder。",
    "- 完成必须填写 report；没有 report 不得标记 done。",
    "- 被上级打回时 status=rework，并把教训写入 mistakeBook。",
    "- 经验写入 memory；不要删除既有经验与错题，只追加。",
    "- 不要编造未执行的节点、文件或测试结果。",
  ].join("\n");
}