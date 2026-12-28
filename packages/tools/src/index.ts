/**
 * @calcite/tools —— 方解石工具集（pi 自定义工具）
 *
 * 只放「pi 内置工具之外」的领域工具：验收判定、环境感知、任务清单、黑板批量读写。
 * 每个工具都是纯 pi ToolDefinition，不依赖运行时状态。
 */
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ConditionCheck, Spec, SpawnRequest, SpawnResult } from "@calcite/contract";

export interface VerdictSink {
  verdict?: "PASS" | "REJECT";
  reason?: string;
}

export interface PlanSink {
  tasks?: string[];
}

export interface SpecSink {
  spec?: Spec;
}

/** 方解石 AI 助手：把高层主题变成具体、可验收的结构化需求。 */
export function assistantSpecTool(sink: SpecSink, name = "submit_spec"): ToolDefinition {
  return defineTool({
    name,
    label: "提交结构化需求",
    description:
      "Submit a structured, verifiable project spec: name, language, one-line description, features[], and verifiable acceptance[].",
    parameters: Type.Object({
      name: Type.String(),
      language: Type.String(),
      description: Type.String(),
      features: Type.Array(Type.String()),
      acceptance: Type.Array(Type.String()),
    }),
    async execute(_id, params) {
      sink.spec = {
        name: params.name,
        language: params.language,
        description: params.description,
        features: params.features.slice(),
        acceptance: params.acceptance.slice(),
      };
      return { content: [{ type: "text", text: "需求已记录。" }], details: {} };
    },
  });
}

/** planner 结构化清单工具：强制产出子任务列表，不靠文本解析。 */
export function plannerPlanTool(sink: PlanSink, name = "submit_plan"): ToolDefinition {
  return defineTool({
    name,
    label: "提交子任务清单",
    description: "Submit the structured list of actionable subtasks as string array `tasks`.",
    parameters: Type.Object({
      tasks: Type.Array(Type.String(), { description: "Actionable subtask list." }),
    }),
    async execute(_id, params) {
      sink.tasks = params.tasks.slice();
      return { content: [{ type: "text", text: `清单已记录，共 ${params.tasks.length} 项。` }], details: {} };
    },
  });
}

/**
 * W20 planner 载体工具：一次调用同时「原子落盘完整详案」+「登记计划」，
 * 从根上消除 plan 与载体双源漂移（n_plan 不再需要 write + submit_plan 两步）。
 */
export function specCarrierTool(
  sink: PlanSink,
  writeSpec: (spec: string) => void,
  name = "submit_spec",
): ToolDefinition {
  return defineTool({
    name,
    label: "提交详案载体 + 计划",
    description:
      "Atomically write the full Markdown spec carrier (`spec`) and register matching subtask titles (`tasks`, each matching a section in `spec`).",
    parameters: Type.Object({
      spec: Type.String({ description: "Full Markdown specification body." }),
      tasks: Type.Array(Type.String(), { description: "Subtask titles matching sections in `spec`." }),
    }),
    async execute(_id, params) {
      try {
        writeSpec(params.spec);
      } catch (err) {
        return {
          content: [{ type: "text", text: `载体落盘失败：${(err as Error).message}` }],
          details: {},
          isError: true,
        };
      }
      sink.tasks = params.tasks.slice();
      return {
        content: [
          { type: "text", text: `载体已落盘，计划已登记，共 ${params.tasks.length} 项。` },
        ],
        details: {},
      };
    },
  });
}

/** inspector 结构化判定工具：模型必须调用它给出 PASS/REJECT，避免解析文本。 */
export function inspectorVerdictTool(sink: VerdictSink): ToolDefinition {
  return defineTool({
    name: "inspector_verdict",
    label: "提交验收判定",
    description: "Submit verification verdict (`PASS` or `REJECT`) with concise evidence-based `reason`.",
    parameters: Type.Object({
      verdict: Type.Union([Type.Literal("PASS"), Type.Literal("REJECT")]),
      reason: Type.String(),
    }),
    async execute(_id, params) {
      sink.verdict = params.verdict;
      sink.reason = params.reason;
      return { content: [{ type: "text", text: "判定已记录。" }], details: {} };
    },
  });
}

/** 环境感知：让节点知道自己的 nodeId / 已配置工具 / 当前循环。 */
export function envStatusTool(info: () => {
  nodeId: string;
  tools: string[];
  entry: number;
}): ToolDefinition {
  return defineTool({
    name: "env_status",
    label: "查看环境",
    description: "Inspect current node ID, enabled tools, and execution entry count.",
    parameters: Type.Object({}),
    async execute() {
      const cur = info();
      const text = `node=${cur.nodeId}\ntools=${cur.tools.join(",") || "(无)"}\nentry=${cur.entry}`;
      return { content: [{ type: "text", text }], details: {} };
    },
  });
}

/** 孕育临时子代理：受控、串行于父节点回合内，等其结果返回。 */
export function spawnAgentTool(
  spawn: (parentNodeId: string, req: SpawnRequest) => Promise<SpawnResult>,
  parentNodeId: string,
): ToolDefinition {
  return defineTool({
    name: "spawn_agent",
    label: "孕育子代理",
    description:
      "Spawn a temporary isolated sub-agent for a well-defined subtask and wait for its result.",
    parameters: Type.Object({
      kind: Type.Union([Type.Literal("engineer"), Type.Literal("agent")]),
      persona: Type.String(),
      task: Type.String(),
      tools: Type.Optional(Type.Array(Type.String())),
    }),
    async execute(_id, params) {
      const r = await spawn(parentNodeId, {
        kind: params.kind,
        persona: params.persona,
        input: params.task,
        tools: params.tools,
      });
      if (r.error) {
        return { content: [{ type: "text", text: `子代理失败：${r.error}` }], details: { childId: r.childId }, isError: true };
      }
      return { content: [{ type: "text", text: r.content }], details: { childId: r.childId } };
    },
  });
}

/** ask_human 的可选扩展元数据（第 3 参透传，旧 2 参回调自然忽略）。 */
export interface AskHumanMeta {
  /** 2-4 个推荐快捷选项。 */
  options?: string[];
  /** 简短背景说明。 */
  contextSummary?: string;
}

/**
 * 向人类提问（监督层）：挂起等待外部应答。
 *
 * 向后兼容：`ask` 仍是 `(nodeId, text) => Promise<string>`，可额外声明第 3 参
 * `(nodeId, text, meta?)` 接收 `{ options, contextSummary }`。旧 2 参函数在 JS 中
 * 自然忽略第 3 参，零破坏。
 */
export function askHumanTool(
  ask: (nodeId: string, text: string, meta?: AskHumanMeta) => Promise<string>,
  nodeId: string,
): ToolDefinition {
  return defineTool({
    name: "ask_human",
    label: "向人类提问",
    description:
      "Ask the human user only when a decision genuinely requires human input; include 2-4 options and brief contextSummary when helpful.",
    parameters: Type.Object({
      question: Type.String({ description: "Specific question for the user." }),
      options: Type.Optional(
        Type.Array(Type.String(), { description: "Optional 2-4 recommended choices." }),
      ),
      contextSummary: Type.Optional(Type.String({ description: "Brief context summary." })),
    }),
    async execute(_id, params) {
      const answer = await ask(nodeId, params.question, {
        options: params.options,
        contextSummary: params.contextSummary,
      });
      return { content: [{ type: "text", text: `人类回答：${answer}` }], details: {} };
    },
  });
}

/** 任务清单：读时返回当前清单，写时覆盖。骨架只做单节点内存态。 */
export function todoUpdateTool(initial: { items: string[] }): ToolDefinition {
  return defineTool({
    name: "todo_update",
    label: "更新任务清单",
    description: "Replace the current node task checklist with `items[]`.",
    parameters: Type.Object({
      items: Type.Array(Type.String(), { description: "Complete checklist items." }),
    }),
    async execute(_id, params) {
      initial.items = params.items.slice();
      return { content: [{ type: "text", text: `清单已更新，共 ${params.items.length} 项。` }], details: {} };
    },
  });
}

export function todoReadTool(state: { items: string[] }): ToolDefinition {
  return defineTool({
    name: "todo_read",
    label: "读取任务清单",
    description: "Read the current node task checklist.",
    parameters: Type.Object({}),
    async execute() {
      const text = state.items.length ? state.items.map((s, i) => `${i + 1}. ${s}`).join("\n") : "(空)";
      return { content: [{ type: "text", text }], details: {} };
    },
  });
}

// ═══════════════════════════════════════════════════════════
// v2 工具（新增，不破坏上方任何 v1 工具）
// ═══════════════════════════════════════════════════════════

/** judge 结构化判定提交（v2 outputContract.mode = "verdict" / "route"）。 */
export interface JudgeDecisionSink {
  verdict?: "PASS" | "REJECT";
  route?: string;
  reason?: string;
  conditions?: ConditionCheck[];
}

export interface JudgeDecisionToolOptions {
  /** 工具名，默认 judge_decision。 */
  name?: string;
  /** 合法路由白名单；传入不在其中的 route 直接拒绝、不写入。 */
  routes?: string[];
  /** true 时强制要求 conditions 非空。 */
  requireConditions?: boolean;
}

/**
 * judge 判定工具：模型必须提交结构化 PASS/REJECT（可选 route 与逐字验收 conditions）。
 * 非法 route → isError，绝不把非法值写进 sink。
 */
export function judgeDecisionTool(
  sink: JudgeDecisionSink,
  opts: JudgeDecisionToolOptions = {},
): ToolDefinition {
  const name = opts.name ?? "judge_decision";
  const routes = opts.routes;
  return defineTool({
    name,
    label: "提交验收判定",
    description:
      "Submit structured verdict (`PASS`|`REJECT`), `reason`, optional short `route` key (only when conditional outgoing edges exist; put explanations in `reason`), and verbatim `conditions[]` (`criterion`, `met`, optional `evidenceNote`/`evidenceRef`).",
    parameters: Type.Object({
      verdict: Type.Union([Type.Literal("PASS"), Type.Literal("REJECT")]),
      route: Type.Optional(
        Type.String({
          description:
            routes && routes.length > 0
              ? `Short route key, one of: ${routes.join(" | ")}`
              : "Optional short conditional route key (e.g. pass/fail); omit if no conditional edges.",
        }),
      ),
      reason: Type.String(),
      conditions: Type.Optional(
        Type.Array(
          Type.Object({
            criterion: Type.String(),
            met: Type.Union([Type.Literal(true), Type.Literal(false), Type.Literal("unverifiable")]),
            evidenceRef: Type.Optional(
              Type.String({ description: "Optional tool traceId (auto-linked if omitted)." }),
            ),
            evidenceNote: Type.Optional(
              Type.String({ description: "Short verification note (e.g. file:line or summary)." }),
            ),
          }),
        ),
      ),
    }),
    async execute(_id, params) {
      if (params.route !== undefined && routes !== undefined && !routes.includes(params.route)) {
        return {
          content: [
            {
              type: "text",
              text: `非法路由 '${params.route}'。合法路由：${routes.join(", ")}`,
            },
          ],
          details: {},
          isError: true,
        };
      }
      if (opts.requireConditions && (params.conditions === undefined || params.conditions.length === 0)) {
        return {
          content: [{ type: "text", text: "必须提交非空的 conditions 验收清单。" }],
          details: {},
          isError: true,
        };
      }
      sink.verdict = params.verdict;
      sink.route = params.route;
      sink.reason = params.reason;
      sink.conditions = params.conditions?.map((c) => ({
        criterion: c.criterion,
        met: c.met,
        ...(c.evidenceRef !== undefined ? { evidenceRef: c.evidenceRef } : {}),
        ...(c.evidenceNote !== undefined ? { evidenceNote: c.evidenceNote } : {}),
      }));
      return { content: [{ type: "text", text: "判定已记录。" }], details: {} };
    },
  });
}

export interface BlackboardWriteToolOptions {
  /** 允许写入的键白名单（声明即强制）。 */
  allowedKeys: string[];
  write: (key: string, value: unknown) => { version: number } | Promise<{ version: number }>;
}

/** 黑板写工具：支持单键 `key+value` 或批量 `entries` 原子白名单写入；越权 key 立即 isError，绝不调用 write。 */
export function blackboardWriteTool(opts: BlackboardWriteToolOptions): ToolDefinition {
  return defineTool({
    name: "blackboard_write",
    label: "写共享黑板",
    description:
      "Write whitelisted graph blackboard slot(s). Pass either single `key`+`value`, or batch `entries: { [key]: value }` (all keys validated against whitelist before writing).",
    parameters: Type.Object({
      key: Type.Optional(Type.String({ description: "Single whitelisted blackboard key." })),
      value: Type.Optional(Type.Unknown({ description: "JSON value for single-key write." })),
      entries: Type.Optional(
        Type.Record(Type.String(), Type.Unknown(), {
          description: "Batch map of { key: value } pairs to write.",
        }),
      ),
    }),
    async execute(_id, params) {
      const emptyDetails: { versions?: Record<string, number> } = {};
      const hasEntries = params.entries !== undefined && params.entries !== null;
      const hasKey = params.key !== undefined && params.key !== null;
      if (hasEntries) {
        if (hasKey) {
          return {
            content: [{ type: "text", text: "参数冲突：不能同时传入 key 与 entries，请二选一。" }],
            details: emptyDetails,
            isError: true,
          };
        }
        const entries = params.entries;
        if (typeof entries !== "object" || entries === null || Array.isArray(entries)) {
          return {
            content: [{ type: "text", text: "参数无效：entries 必须是键值对象。" }],
            details: emptyDetails,
            isError: true,
          };
        }
        const keys = Object.keys(entries);
        if (keys.length === 0) {
          return {
            content: [{ type: "text", text: "参数无效：entries 不能为空对象。" }],
            details: emptyDetails,
            isError: true,
          };
        }
        for (const k of keys) {
          if (!opts.allowedKeys.includes(k)) {
            return {
              content: [
                {
                  type: "text",
                  text: `越权写黑板被拒绝：key '${k}' 不在白名单（${opts.allowedKeys.join(", ") || "空"}）`,
                },
              ],
              details: emptyDetails,
              isError: true,
            };
          }
        }
        const versions: Record<string, number> = {};
        for (const k of keys) {
          const result = await opts.write(k, (entries as Record<string, unknown>)[k]);
          versions[k] = result.version;
        }
        const summary = keys.map((k) => `${k}(v${versions[k]})`).join(", ");
        return {
          content: [{ type: "text", text: `黑板已批量写入 ${keys.length} 项：${summary}` }],
          details: { versions },
        };
      }

      if (!hasKey || typeof params.key !== "string" || !params.key.trim()) {
        return {
          content: [{ type: "text", text: "参数无效：请提供 key 或 entries。" }],
          details: emptyDetails,
          isError: true,
        };
      }
      if (!opts.allowedKeys.includes(params.key)) {
        return {
          content: [
            {
              type: "text",
              text: `越权写黑板被拒绝：key '${params.key}' 不在白名单（${opts.allowedKeys.join(", ") || "空"}）`,
            },
          ],
          details: emptyDetails,
          isError: true,
        };
      }
      const result = await opts.write(params.key, params.value);
      return {
        content: [{ type: "text", text: `黑板已写入：${params.key}（version ${result.version}）` }],
        details: emptyDetails,
      };
    },
  });
}

export interface BlackboardReadToolOptions {
  allowedKeys: string[];
  read: () => Record<string, unknown>;
}

function truncateBlackboardValue(value: unknown, maxCharsPerKey: number | undefined): unknown {
  if (maxCharsPerKey === undefined || !Number.isSafeInteger(maxCharsPerKey) || maxCharsPerKey < 1) {
    return value;
  }
  if (typeof value === "string") {
    return value.length > maxCharsPerKey ? `${value.slice(0, maxCharsPerKey)}...[truncated]` : value;
  }
  const serialized = JSON.stringify(value);
  if (serialized === undefined || serialized.length <= maxCharsPerKey) return value;
  return `${serialized.slice(0, maxCharsPerKey)}...[truncated]`;
}

/** 黑板读工具：支持单键 `key`、批量 `keys[]`、全量白名单读，以及可选 `maxCharsPerKey` 截断；越权 key 拒绝。 */
export function blackboardReadTool(opts: BlackboardReadToolOptions): ToolDefinition {
  return defineTool({
    name: "blackboard_read",
    label: "读共享黑板",
    description:
      "Read whitelisted graph blackboard slot(s). Omit arguments to read all allowed keys, or pass `key` (single) / `keys[]` (batch) and optional `maxCharsPerKey`.",
    parameters: Type.Object({
      key: Type.Optional(Type.String({ description: "Single whitelisted key to read." })),
      keys: Type.Optional(Type.Array(Type.String(), { description: "Batch list of whitelisted keys to read." })),
      maxCharsPerKey: Type.Optional(
        Type.Integer({ minimum: 1, description: "Optional character cap per returned key value." }),
      ),
    }),
    async execute(_id, params) {
      const board = opts.read();
      const maxChars =
        typeof params.maxCharsPerKey === "number" && Number.isSafeInteger(params.maxCharsPerKey) && params.maxCharsPerKey >= 1
          ? params.maxCharsPerKey
          : undefined;
      const hasKeys = params.keys !== undefined && params.keys !== null;
      const hasKey = params.key !== undefined && params.key !== null;

      if (hasKeys) {
        if (hasKey) {
          return {
            content: [{ type: "text", text: "参数冲突：不能同时传入 key 与 keys，请二选一。" }],
            details: {},
            isError: true,
          };
        }
        if (!Array.isArray(params.keys)) {
          return {
            content: [{ type: "text", text: "参数无效：keys 必须是字符串数组。" }],
            details: {},
            isError: true,
          };
        }
        for (const k of params.keys) {
          if (!opts.allowedKeys.includes(k)) {
            return {
              content: [{ type: "text", text: `越权读黑板被拒绝：key '${k}' 不在白名单` }],
              details: {},
              isError: true,
            };
          }
        }
        const filtered: Record<string, unknown> = {};
        for (const k of params.keys) {
          if (k in board) filtered[k] = truncateBlackboardValue(board[k], maxChars);
        }
        return {
          content: [{ type: "text", text: JSON.stringify(filtered) }],
          details: {},
        };
      }

      if (hasKey) {
        if (!opts.allowedKeys.includes(params.key!)) {
          return {
            content: [
              { type: "text", text: `越权读黑板被拒绝：key '${params.key}' 不在白名单` },
            ],
            details: {},
            isError: true,
          };
        }
        const value = board[params.key!];
        if (value === undefined) {
          return { content: [{ type: "text", text: "(未设置)" }], details: {} };
        }
        const out = truncateBlackboardValue(value, maxChars);
        const text = typeof out === "string" && maxChars !== undefined && typeof value !== "string"
          ? out
          : JSON.stringify(out);
        return {
          content: [{ type: "text", text }],
          details: {},
        };
      }

      const filtered: Record<string, unknown> = {};
      for (const key of opts.allowedKeys) {
        if (key in board) filtered[key] = truncateBlackboardValue(board[key], maxChars);
      }
      return {
        content: [{ type: "text", text: JSON.stringify(filtered) }],
        details: {},
      };
    },
  });
}
