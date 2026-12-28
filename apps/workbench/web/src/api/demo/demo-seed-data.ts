/**
 * DemoDaemon provider catalog, assistant reply planner, draft text, and snapshot type.
 */
import type {
  ArtifactSummary,
  BlackboardEntry,
  Branch,
  CopilotProposal,
  Diagnostic,
  GateRequest,
  GraphSummary,
  Layout,
  ModelCatalogItem,
  Prefab,
  RunView,
  SlotEntry,
  SlotMeta,
  StaleState,
  Topology,
} from "../../types.ts";

import type { AssistantClarification } from "../transport.ts";

// ── Wave 3 · Demo 内置 Provider / Model 目录（仅内存，绝不持久化明文 Key） ──

export const FEATURED_PROVIDER_IDS = ["anthropic", "openai", "google", "deepseek", "openrouter"] as const;

/** 与后端 `maskApiKey` 同规则：≤ 8 → "****"，否则首 4 + *** + 末 4。 */
export function maskApiKey(raw: string): string {
  if (raw.length <= 8) return "****";
  return `${raw.slice(0, 4)}***${raw.slice(-4)}`;
}

export function builtinProviderCatalog(): Record<string, { name: string; models: ModelCatalogItem[] }> {
  const model = (
    providerId: string,
    id: string,
    name: string,
    reasoning: boolean,
    contextWindow: number,
    maxTokens: number,
    input: number,
    output: number,
  ): ModelCatalogItem => ({
    providerId,
    id,
    name,
    reasoning,
    contextWindow,
    maxTokens,
    cost: { input, output, cacheRead: Number((input * 0.1).toFixed(2)), cacheWrite: 0 },
    configured: false,
  });
  return {
    anthropic: {
      name: "Anthropic",
      models: [
        model("anthropic", "claude-opus-5", "Claude Opus 5", true, 200000, 32000, 15, 75),
        model("anthropic", "claude-sonnet-5-5", "Claude Sonnet 5.5", true, 200000, 32000, 3, 15),
        model("anthropic", "claude-haiku-5-5", "Claude Haiku 5.5", false, 200000, 16000, 0.8, 4),
      ],
    },
    openai: {
      name: "OpenAI",
      models: [
        model("openai", "gpt-5.2", "GPT-5.2", true, 400000, 32000, 2.5, 10),
        model("openai", "gpt-5-mini", "GPT-5 Mini", false, 200000, 16000, 0.4, 1.6),
      ],
    },
    google: {
      name: "Google",
      models: [
        model("google", "gemini-3-pro", "Gemini 3 Pro", true, 1000000, 32000, 1.25, 10),
        model("google", "gemini-3-flash", "Gemini 3 Flash", false, 1000000, 16000, 0.3, 1.2),
      ],
    },
    deepseek: {
      name: "DeepSeek",
      models: [
        model("deepseek", "deepseek-v4-pro", "DeepSeek V4 Pro", true, 128000, 8192, 0.55, 2.19),
        model("deepseek", "deepseek-flash", "DeepSeek Flash", false, 128000, 8192, 0.27, 1.1),
      ],
    },
    openrouter: {
      name: "OpenRouter",
      models: [
        model("openrouter", "anthropic/claude-sonnet-5-5", "Claude Sonnet 5.5 (via OpenRouter)", true, 200000, 32000, 3, 15),
        model("openrouter", "openai/gpt-5-mini", "GPT-5 Mini (via OpenRouter)", false, 200000, 16000, 0.4, 1.6),
      ],
    },
  };
}

export interface AssistantReplyPlan {
  thinking: string;
  answer: string;
  toolCalls: Array<{ tool: string; args: string; summary: string; isError?: boolean }>;
  clarification?: AssistantClarification;
  proposal?: CopilotProposal;
}

/**
 * W5-4：Demo 助手的智能回复规划（纯函数，`node --test` 可直接验证）。
 * 关键词驱动：排障分析 / 访谈澄清 / 合法提案 / 普通问答，不再死板固定响应。
 */
export function assistantReplyPlan(content: string): AssistantReplyPlan {
  const text = content.toLowerCase();
  const isTroubleshoot = /失败|诊断|排障|报错|错误|error|异常/.test(text);
  const isInterview = /访谈|新建|需求|澄清|规格/.test(text);
  const isProposal = /测试|加节点|插入|脚本|优化流程|自动化/.test(text);

  if (isTroubleshoot) {
    const wantsErrorProposal = /报错|冲突|error|异常/.test(text);
    const proposal: CopilotProposal | undefined = wantsErrorProposal
      ? {
          id: `proposal-err-${Date.now().toString(36)}`,
          summary: "尝试修复质检节点，但目标节点已被归档，需要先恢复。",
          ops: [
            { op: "restore_node", uid: "n_inspector" },
            { op: "patch_node_overrides", uid: "n_inspector", patch: { outputContract: { mode: "verdict", toolName: "judge_decision", acceptance: ["测试全部通过"] } } },
          ],
          diagnostics: [
            { code: "E-PROPOSAL", severity: "error", message: "n_inspector 当前已归档，直接应用会生成悬空连线。", nodeId: "n_inspector" },
          ],
        }
      : undefined;
    return {
      thinking: "先读取最近一次运行的投影与工具留痕，定位失败节点，再给出可执行的修复建议…",
      answer: [
        "### 排障分析",
        "",
        `我检查了当前图的最近一次运行（${wantsErrorProposal ? "含失败节点" : "含 REJECT 轮次"}），结论如下：`,
        "",
        "| 节点 | 现象 | 判断 |",
        "| --- | --- | --- |",
        "| `n_engineer` | 第 2 轮测试通过，但超时余量不足 | 需要补充边界用例 |",
        "| `n_inspector` | 第 1 轮给出 **REJECT**：「缺少非法端口用例」 | 实质性问题，非误判 |",
        "",
        "**建议顺序**",
        "1. 先让工程师补齐非法端口用例并重跑测试；",
        "2. 再让质检员基于新的测试证据复核；",
        `3. ${wantsErrorProposal ? "我先给出了一版修复提案，但其中存在阻断级诊断，**不能直接应用**，请先让 AI 根据报错再修一轮。" : "如需我直接改图，可以回复「帮我加节点」。仍然失败时，我会逐条对照验收标准排障。"}`,
      ].join("\n"),
      toolCalls: [
        { tool: "run.view", args: "{\"runId\":\"run-demo-1203\"}", summary: "读取运行投影：17 条持久化事件，2 个 REJECT 轮次" },
        { tool: "run.tools", args: "{\"nodeUid\":\"n_engineer\"}", summary: "工具留痕：npm test → 15/15 通过" },
      ],
      ...(proposal ? { proposal } : {}),
    };
  }

  if (isInterview) {
    return {
      thinking: "用户想从零规划一条流程，先做需求访谈，避免过度设计…",
      answer: [
        "### 先对齐一下目标",
        "",
        "为了把这条流程设计得恰到好处，我想先确认两件事：",
        "",
        "- 最终需要交付什么？（可运行代码 / 方案文档 / 两者都要）",
        "- 谁来做最后验收？自动质检，还是由你本人确认？",
        "",
        "你可以直接点下面的选项，也可以补充你自己的描述。",
      ].join("\n"),
      toolCalls: [],
      clarification: {
        question: "这条流程最终希望交付什么？",
        options: ["可运行代码 + 测试", "只是方案文档", "两者都要"],
        allowFreeText: true,
      },
    };
  }

  if (isProposal) {
    const graph = "engineering-line";
    return {
      thinking: "在工程师与质检之间插入确定性测试脚本，让测试先跑再验收，避免模型自证…",
      answer: [
        "### 提议：先测试，再验收",
        "",
        "我建议在 **代码工程师** 与 **质检员** 之间插入一个确定性测试脚本节点：",
        "",
        "- `脚本` 执行 `npm test`，不经过模型，结果稳定可复现；",
        "- 测试通过才进入质检，失败则直接回到工程师；",
        "- 只新增一个节点与两条连线，改动面很小。",
        "",
        "你可以在右侧预览画布 Diff，再决定是否应用。",
      ].join("\n"),
      toolCalls: [
        { tool: "graph.snapshot", args: `{"graphId":"${graph}"}`, summary: "读取当前图：5 节点 / 6 条边" },
      ],
      proposal: {
        id: `proposal-${Date.now().toString(36)}`,
        summary: "在工程师与质检之间插入确定性测试脚本，先跑测试再验收。",
        ops: [
          { op: "instantiate_prefab", prefabId: "builtin:script-test", uid: "n_test_script" },
          { op: "add_edge", edge: { id: "e_test_in", from: "n_engineer", to: "n_test_script", kind: "required", enabled: true } },
          { op: "add_edge", edge: { id: "e_test_out", from: "n_test_script", to: "n_inspector", kind: "required", enabled: true } },
        ],
        diagnostics: [{ code: "W11", severity: "warning", message: "新增脚本节点会增加约 0.6s 固定耗时" }],
      },
    };
  }

  return {
    thinking: "先快速梳理当前工作区的结构与最近一次运行，再回答用户的问题…",
    answer: [
      "### 当前情况",
      "",
      "这是一条 **规划 → 编码 → 质检 → 交付** 的多循环流程：",
      "",
      "- 工程师负责写代码与跑测试；",
      "- 质检员可以 `PASS` 放行，也可以 `REJECT` 打回重做；",
      "- 最近一次运行在质检环节被打回了一轮，原因是没有覆盖非法端口。",
      "",
      "你可以让我：**排障分析**、**访谈新建流程**，或直接说「帮我加一个测试节点」。",
    ].join("\n"),
    toolCalls: [
      { tool: "graph.inspect", args: "{\"graphId\":\"engineering-line\"}", summary: "图结构正常：5 节点、1 条 REJECT 回流" },
    ],
  };
}

/** W5-4：`assistant.draft_field` 的 Demo 确定性草稿。 */
export function draftFieldText(field: "persona" | "acceptance" | "script", label: string, instruction?: string): { draft: string; rationale: string } {
  const suffix = instruction ? `\n\n额外要求：${instruction}` : "";
  if (field === "persona") {
    return {
      draft: `你是「${label}」。先用一句话复述目标与验收标准，再按步骤执行；信息不足时用中文提出具体问题，不要臆测；完成后给出可核验的证据。${suffix}`,
      rationale: "补充角色边界、澄清方式与可核验产出，减少跑偏。",
    };
  }
  if (field === "acceptance") {
    return {
      draft: [
        "目标文件已真实落盘工作区",
        "自动化测试全部通过无报错",
        "边界条件与需求逐条一致",
        ...(instruction ? [`补充要求：${instruction}`] : []),
      ].join("\n"),
      rationale: "按「可落盘、可测试、可对照」三层拆出验收标准。",
    };
  }
  return {
    draft: `npm test${instruction ? ` # ${instruction}` : ""}`,
    rationale: "使用项目统一的测试命令，结果稳定可复现。",
  };
}

export interface DemoSnapshot {
  graphs: GraphSummary[];
  topology: Topology;
  layout: Layout;
  prefabs: Prefab[];
  staleness: Record<string, StaleState>;
  slotMeta: Record<string, SlotMeta>;
  entries: Record<string, SlotEntry[]>;
  branches: Branch[];
  activeBranchId: string;
  blackboard: Record<string, BlackboardEntry>;
  run: RunView;
  gates: GateRequest[];
  diagnostics: Diagnostic[];
  artifacts: ArtifactSummary[];
}

