/**
 * @calcite/node-agent/core —— Wave 30 单步推理（stepMode: "single_turn"）与 messages 状态槽辅助纯函数。
 *
 * 职责：
 * - 从黑板 `messages` 槽位格式化历史对话上下文；
 * - 包装 Pi 工具集为「捕获不执行」桩（确保单步推理节点不产生本地副作用，将 tool_calls 交给下游 ToolNode）；
 * - 支持原生 Function Calling 捕获 + 文本 JSON 兜底解析；
 * - 组装 `route: "tool_calls" | "final"`、`portOutputs` 与 `statePatch`。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type {
  GraphMessageRecord,
  GraphToolCallRequest,
  NodeConfig,
  NodeResultV2,
} from "@calcite/contract";
import { parseIncomingToolCalls } from "../tool-node-executor.ts";

export function formatMessagesBlackboardForPrompt(
  rawMessages: unknown,
  maxMessages = 24,
  maxCharsPerMessage = 2500,
  maxTotalChars = 24000,
): string {
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) return "";
  const slice = rawMessages.slice(-maxMessages);
  const lines: string[] = ["[会话历史消息（messages 状态槽）]"];
  let totalChars = lines[0]!.length;
  for (const item of slice) {
    if (!item || typeof item !== "object") continue;
    const msg = item as Partial<GraphMessageRecord>;
    const role = typeof msg.role === "string" ? msg.role : "user";
    const nameTag = msg.name ? `(${msg.name})` : "";
    const rawContent = typeof msg.content === "string" ? msg.content : "";
    const cappedContent =
      rawContent.length > maxCharsPerMessage
        ? `${rawContent.slice(0, maxCharsPerMessage)}...[truncated, ${rawContent.length} chars]`
        : rawContent;
    let tcSuffix = "";
    if (Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
      const tcRaw = JSON.stringify(msg.toolCalls);
      tcSuffix =
        tcRaw.length > maxCharsPerMessage
          ? ` [tool_calls: ${tcRaw.slice(0, maxCharsPerMessage)}...[truncated, ${tcRaw.length} chars]]`
          : ` [tool_calls: ${tcRaw}]`;
    }
    const line = `- ${role}${nameTag}: ${cappedContent}${tcSuffix}`;
    if (totalChars + line.length > maxTotalChars && lines.length > 1) {
      lines.push(`- ...[earlier messages truncated at ${maxTotalChars} chars budget]`);
      break;
    }
    lines.push(line);
    totalChars += line.length;
  }
  return lines.length > 1 ? lines.join("\n") : "";
}

export function wrapToolsForSingleTurnCapture(
  tools: readonly ToolDefinition[],
  captured: GraphToolCallRequest[],
  onCaptured: () => void,
): ToolDefinition[] {
  return tools.map((tool) => ({
    ...tool,
    execute: async (toolCallId: string, params: unknown) => {
      const args =
        params && typeof params === "object" && !Array.isArray(params)
          ? (params as Record<string, unknown>)
          : {};
      captured.push({
        id: toolCallId || `tc-${captured.length + 1}`,
        name: tool.name,
        args,
      });
      onCaptured();
      return {
        content: [
          {
            type: "text" as const,
            text: "__CALCITE_SINGLE_TURN_DEFERRED__",
          },
        ],
        details: { deferred: true },
      };
    },
  })) as ToolDefinition[];
}

export function applySingleTurnOutputAndState(params: {
  nodeUid: string;
  entry: number;
  config: NodeConfig;
  rawInput: string;
  content: string;
  capturedToolCalls: readonly GraphToolCallRequest[];
  result: NodeResultV2;
  now?: number;
}): NodeResultV2 {
  const { nodeUid, entry, config, rawInput, content, capturedToolCalls, result } = params;
  const now = params.now ?? Date.now();
  const isSingleTurn = config.stepMode === "single_turn";
  const messagesKey = config.stateBinding?.messagesKey?.trim();
  const autoAppend = config.stateBinding?.autoAppendMessages !== false;

  const toolCalls: GraphToolCallRequest[] =
    capturedToolCalls.length > 0
      ? [...capturedToolCalls]
      : isSingleTurn
        ? parseIncomingToolCalls(content)
        : [];

  if (isSingleTurn) {
    if (toolCalls.length > 0) {
      const payload = JSON.stringify({ toolCalls }, null, 2);
      result.toolCalls = toolCalls;
      result.route = "tool_calls";
      result.verdict = "PASS";
      result.content = payload;
      result.portOutputs = {
        ...(result.portOutputs ?? {}),
        tool_calls: { content: payload, dataType: "json" },
      };
    } else {
      result.route = "final";
      result.verdict = "PASS";
      result.portOutputs = {
        ...(result.portOutputs ?? {}),
        final: { content, dataType: "text" },
      };
    }
  }

  if (messagesKey && autoAppend && !result.error) {
    const appended: GraphMessageRecord[] = [];
    // 只要上游输入不是 ToolNode 返回的 JSON 结果，即记录为新的 user 消息（支持同一 threadId 下多轮对话 entry > 1）。
    const looksLikeToolReturn = /^\s*\{\s*"results"\s*:\s*\[/.test(rawInput);
    if (rawInput.trim().length > 0 && !looksLikeToolReturn) {
      appended.push({
        id: `msg-${nodeUid}-e${entry}-u`,
        role: "user",
        content: rawInput,
        createdAt: now,
      });
    }
    appended.push({
      id: `msg-${nodeUid}-e${entry}-a`,
      role: "assistant",
      content: toolCalls.length > 0 ? (content && !content.trim().startsWith("{") ? content : "") : content,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      createdAt: now,
    });
    result.statePatch = {
      ...(result.statePatch ?? {}),
      [messagesKey]: appended,
    };
  }

  return result;
}
