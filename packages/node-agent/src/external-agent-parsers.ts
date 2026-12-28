/**
 * @calcite/node-agent —— 外部 Agent JSONL 事件流多协议纯函数解析与参数模板构造器。
 * 支持 `codex-jsonl`、`claude-stream-json`、`pi-json`、`acp-stdio`、`generic-jsonl` 五种协议。
 */
import { randomUUID } from "node:crypto";
import type { ExternalAgentProtocol, ExternalAgentRuntimeConfig } from "@calcite/contract";

export interface ParsedExternalAgentEvent {
  textDelta?: string;
  assistantMessage?: string;
  /** 标记来自终态摘要事件（如 Claude `type: "result"`），避免与已收集的 `assistant` 正文重复拼接。 */
  isResultSummary?: boolean;
  toolStart?: { id: string; toolName: string; args: Record<string, unknown> };
  toolFinish?: { id: string; toolName: string; ok: boolean; output: string; exitCode?: number };
  changedFiles?: string[];
  diffText?: string;
  usage?: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; estimatedUsd?: number };
  sessionId?: string;
  errorMessage?: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((item) =>
      typeof item === "string" ? item : isRecord(item) && typeof item.text === "string" ? item.text : "",
    )
    .join("");
}

function parseCodexLine(obj: Record<string, unknown>, evType: string): ParsedExternalAgentEvent | null {
  if (evType === "thread.started" && typeof obj.thread_id === "string" && obj.thread_id) {
    return { sessionId: obj.thread_id };
  }
  if (evType === "item.delta" || evType === "response.output_text.delta") {
    const delta = typeof obj.delta === "string" ? obj.delta : typeof obj.text === "string" ? obj.text : "";
    return delta ? { textDelta: delta } : null;
  }
  if ((evType === "item.started" || evType === "item.completed") && isRecord(obj.item)) {
    const item = obj.item;
    const itemType = typeof item.type === "string" ? item.type : "";
    const itemId = typeof item.id === "string" && item.id ? item.id : `codex-${randomUUID().slice(0, 8)}`;

    if (itemType === "agent_message" || itemType === "message") {
      const text = typeof item.text === "string" ? item.text : extractTextFromContent(item.content);
      return text ? { textDelta: text, assistantMessage: text } : null;
    }
    if (itemType === "command_execution" || itemType === "mcp_tool_call") {
      const toolName =
        itemType === "command_execution"
          ? "bash"
          : typeof item.tool === "string"
            ? item.tool
            : typeof item.name === "string"
              ? item.name
              : "mcp_tool";
      if (evType === "item.started") {
        const args =
          itemType === "command_execution"
            ? { command: typeof item.command === "string" ? item.command : "" }
            : isRecord(item.arguments)
              ? item.arguments
              : {};
        return { toolStart: { id: itemId, toolName, args } };
      }
      const exitCode = typeof item.exit_code === "number" ? item.exit_code : 0;
      const output =
        typeof item.aggregated_output === "string"
          ? item.aggregated_output
          : typeof item.output === "string"
            ? item.output
            : typeof item.result === "string"
              ? item.result
              : JSON.stringify(item.result ?? "");
      return { toolFinish: { id: itemId, toolName, ok: item.status !== "failed" && exitCode === 0, output, exitCode } };
    }
    if (itemType === "file_change") {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const paths = changes
        .map((c) => (isRecord(c) && typeof c.path === "string" ? c.path : ""))
        .filter(Boolean);
      const diffSummary = changes
        .map((c) =>
          isRecord(c) && typeof c.path === "string"
            ? `${typeof c.kind === "string" ? c.kind : "update"}: ${c.path}`
            : "",
        )
        .filter(Boolean)
        .join("\n");
      if (evType === "item.started") return { toolStart: { id: itemId, toolName: "file_change", args: { paths } } };
      return {
        toolFinish: {
          id: itemId,
          toolName: "file_change",
          ok: item.status !== "failed",
          output: diffSummary || "file_change completed",
        },
        ...(paths.length > 0 ? { changedFiles: paths } : {}),
        ...(diffSummary ? { diffText: diffSummary } : {}),
      };
    }
  }
  if (evType === "turn.completed" && isRecord(obj.usage)) {
    const u = obj.usage;
    return {
      usage: {
        inputTokens: typeof u.input_tokens === "number" ? u.input_tokens : 0,
        outputTokens: typeof u.output_tokens === "number" ? u.output_tokens : 0,
        cacheReadTokens: typeof u.cached_input_tokens === "number" ? u.cached_input_tokens : 0,
      },
    };
  }
  if (evType === "error" || evType === "turn.failed") {
    const msg =
      typeof obj.message === "string"
        ? obj.message
        : isRecord(obj.error) && typeof obj.error.message === "string"
          ? obj.error.message
          : "external agent error";
    return { errorMessage: msg };
  }
  return null;
}

function parseClaudeLine(obj: Record<string, unknown>, evType: string): ParsedExternalAgentEvent | null {
  if (evType === "content_block_delta" && isRecord(obj.delta) && typeof obj.delta.text === "string") {
    return { textDelta: obj.delta.text };
  }
  if (evType === "assistant" && isRecord(obj.message) && Array.isArray(obj.message.content)) {
    const texts: string[] = [];
    let toolStart: ParsedExternalAgentEvent["toolStart"];
    for (const blk of obj.message.content) {
      if (!isRecord(blk)) continue;
      if (blk.type === "text" && typeof blk.text === "string") texts.push(blk.text);
      else if (blk.type === "tool_use" && typeof blk.name === "string") {
        toolStart = {
          id: typeof blk.id === "string" ? blk.id : `claude-${randomUUID().slice(0, 8)}`,
          toolName: blk.name,
          args: isRecord(blk.input) ? blk.input : {},
        };
      }
    }
    const joined = texts.join("");
    if (joined || toolStart) {
      return { ...(joined ? { textDelta: joined, assistantMessage: joined } : {}), ...(toolStart ? { toolStart } : {}) };
    }
  }
  if (evType === "user" && isRecord(obj.message) && Array.isArray(obj.message.content)) {
    for (const blk of obj.message.content) {
      if (isRecord(blk) && blk.type === "tool_result") {
        return {
          toolFinish: {
            id: typeof blk.tool_use_id === "string" ? blk.tool_use_id : "tool",
            toolName: "tool",
            ok: blk.is_error !== true,
            output: extractTextFromContent(blk.content),
          },
        };
      }
    }
  }
  if (evType === "result") {
    const text = typeof obj.result === "string" ? obj.result : undefined;
    const u = isRecord(obj.usage) ? obj.usage : undefined;
    const sessionId = typeof obj.session_id === "string" && obj.session_id ? obj.session_id : undefined;
    return {
      ...(text ? { assistantMessage: text, isResultSummary: true } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(obj.is_error === true ? { errorMessage: text || "claude agent failed" } : {}),
      usage: {
        inputTokens: typeof u?.input_tokens === "number" ? u.input_tokens : 0,
        outputTokens: typeof u?.output_tokens === "number" ? u.output_tokens : 0,
        cacheReadTokens: typeof u?.cache_read_input_tokens === "number" ? u.cache_read_input_tokens : 0,
        estimatedUsd: typeof obj.total_cost_usd === "number" ? obj.total_cost_usd : 0,
      },
    };
  }
  if (evType === "system" && typeof obj.session_id === "string" && obj.session_id) {
    return { sessionId: obj.session_id };
  }
  return null;
}

function parsePiJsonLine(obj: Record<string, unknown>, evType: string): ParsedExternalAgentEvent | null {
  if (evType === "session" && typeof obj.id === "string" && obj.id) {
    return { sessionId: obj.id };
  }
  if (evType === "message_update" && isRecord(obj.assistantMessageEvent)) {
    const sub = obj.assistantMessageEvent;
    if (sub.type === "text_delta" && typeof sub.delta === "string" && sub.delta) {
      return { textDelta: sub.delta };
    }
    if (sub.type === "error") {
      const errMsg =
        typeof sub.errorMessage === "string"
          ? sub.errorMessage
          : isRecord(sub.error) && typeof sub.error.errorMessage === "string"
            ? sub.error.errorMessage
            : "pi agent error";
      return { errorMessage: errMsg };
    }
  }
  if (evType === "message_end" && isRecord(obj.message) && obj.message.role === "assistant") {
    const msg = obj.message;
    const text = extractTextFromContent(msg.content);
    const u = isRecord(msg.usage) ? msg.usage : undefined;
    const costObj = u && isRecord(u.cost) ? u.cost : undefined;
    const usage = u
      ? {
          inputTokens: typeof u.input === "number" ? u.input : 0,
          outputTokens: typeof u.output === "number" ? u.output : 0,
          cacheReadTokens: typeof u.cacheRead === "number" ? u.cacheRead : 0,
          estimatedUsd: typeof costObj?.total === "number" ? costObj.total : 0,
        }
      : undefined;
    const stopError =
      msg.stopReason === "error" && typeof msg.errorMessage === "string" ? msg.errorMessage : undefined;
    if (text || usage || stopError) {
      return {
        ...(text ? { assistantMessage: text } : {}),
        ...(usage ? { usage } : {}),
        ...(stopError ? { errorMessage: stopError } : {}),
      };
    }
  }
  if (evType === "tool_execution_start") {
    const toolName = typeof obj.toolName === "string" ? obj.toolName : "tool";
    const id = typeof obj.toolCallId === "string" && obj.toolCallId ? obj.toolCallId : `pi-${randomUUID().slice(0, 8)}`;
    return {
      toolStart: { id, toolName, args: isRecord(obj.args) ? obj.args : {} },
    };
  }
  if (evType === "tool_execution_end") {
    const toolName = typeof obj.toolName === "string" ? obj.toolName : "tool";
    const id = typeof obj.toolCallId === "string" && obj.toolCallId ? obj.toolCallId : toolName;
    const res = obj.result;
    const output =
      typeof res === "string"
        ? res
        : isRecord(res) && Array.isArray(res.content)
          ? extractTextFromContent(res.content)
          : JSON.stringify(res ?? "");
    const changedPath =
      (toolName === "edit" || toolName === "write") && isRecord(obj.args) && typeof obj.args.path === "string"
        ? obj.args.path
        : undefined;
    return {
      toolFinish: { id, toolName, ok: obj.isError !== true, output },
      ...(changedPath ? { changedFiles: [changedPath], diffText: `${toolName}: ${changedPath}` } : {}),
    };
  }
  return null;
}

function parseAcpLine(obj: Record<string, unknown>): ParsedExternalAgentEvent | null {
  if (obj.method === "session/update" && isRecord(obj.params) && isRecord(obj.params.update)) {
    const upd = obj.params.update;
    const kind = typeof upd.sessionUpdate === "string" ? upd.sessionUpdate : "";
    if (kind === "agent_message_chunk") {
      const text =
        isRecord(upd.content) && typeof upd.content.text === "string"
          ? upd.content.text
          : typeof upd.text === "string"
            ? upd.text
            : "";
      return text ? { textDelta: text } : null;
    }
    if (kind === "tool_call") {
      return {
        toolStart: {
          id: typeof upd.toolCallId === "string" ? upd.toolCallId : `acp-${randomUUID().slice(0, 8)}`,
          toolName: typeof upd.title === "string" ? upd.title : "acp_tool",
          args: isRecord(upd.rawInput) ? upd.rawInput : {},
        },
      };
    }
    if (kind === "tool_call_update" && (upd.status === "completed" || upd.status === "failed")) {
      return {
        toolFinish: {
          id: typeof upd.toolCallId === "string" ? upd.toolCallId : "acp_tool",
          toolName: typeof upd.title === "string" ? upd.title : "acp_tool",
          ok: upd.status === "completed",
          output: extractTextFromContent(upd.content) || String(upd.rawOutput ?? ""),
        },
      };
    }
  }
  if (isRecord(obj.result)) {
    const text =
      typeof obj.result.output === "string"
        ? obj.result.output
        : typeof obj.result.text === "string"
          ? obj.result.text
          : undefined;
    if (text) return { assistantMessage: text };
  }
  return null;
}

/** 纯函数解析单行外部 Agent JSONL 事件流（支持 Codex / Claude / ACP / Generic 4 种协议）。 */
export function parseExternalAgentEventLine(
  line: string,
  protocol: ExternalAgentProtocol,
): ParsedExternalAgentEvent | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith("{")) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isRecord(obj)) return null;
  const evType = typeof obj.type === "string" ? obj.type : "";

  if (protocol === "codex-jsonl") {
    const parsed = parseCodexLine(obj, evType);
    if (parsed) return parsed;
  } else if (protocol === "claude-stream-json") {
    const parsed = parseClaudeLine(obj, evType);
    if (parsed) return parsed;
  } else if (protocol === "pi-json") {
    const parsed = parsePiJsonLine(obj, evType);
    if (parsed) return parsed;
  } else if (protocol === "acp-stdio") {
    const parsed = parseAcpLine(obj);
    if (parsed) return parsed;
  }

  if (evType === "delta" || evType === "text") {
    const delta =
      typeof obj.delta === "string"
        ? obj.delta
        : typeof obj.text === "string"
          ? obj.text
          : typeof obj.content === "string"
            ? obj.content
            : "";
    return delta ? { textDelta: delta } : null;
  }
  if (evType === "message" || evType === "result" || evType === "final") {
    const text =
      typeof obj.text === "string"
        ? obj.text
        : typeof obj.content === "string"
          ? obj.content
          : typeof obj.result === "string"
            ? obj.result
            : "";
    return text ? { textDelta: text, assistantMessage: text } : null;
  }
  if (evType === "tool_start" || evType === "tool_call") {
    const toolName = typeof obj.tool === "string" ? obj.tool : typeof obj.name === "string" ? obj.name : "tool";
    return {
      toolStart: {
        id: typeof obj.id === "string" ? obj.id : `gen-${randomUUID().slice(0, 8)}`,
        toolName,
        args: isRecord(obj.args) ? obj.args : {},
      },
    };
  }
  if (evType === "tool_finish" || evType === "tool_result") {
    const toolName = typeof obj.tool === "string" ? obj.tool : typeof obj.name === "string" ? obj.name : "tool";
    return {
      toolFinish: {
        id: typeof obj.id === "string" ? obj.id : toolName,
        toolName,
        ok: obj.ok !== false && !obj.error,
        output:
          typeof obj.output === "string"
            ? obj.output
            : typeof obj.result === "string"
              ? obj.result
              : typeof obj.error === "string"
                ? obj.error
                : "",
      },
    };
  }
  if (evType === "diff" || evType === "file_change") {
    const files = Array.isArray(obj.files)
      ? obj.files.filter((f): f is string => typeof f === "string")
      : typeof obj.path === "string"
        ? [obj.path]
        : [];
    const diffText = typeof obj.diff === "string" ? obj.diff : files.join("\n");
    return { ...(files.length > 0 ? { changedFiles: files } : {}), ...(diffText ? { diffText } : {}) };
  }
  if (evType === "error") {
    const msg =
      typeof obj.message === "string"
        ? obj.message
        : typeof obj.error === "string"
          ? obj.error
          : "external agent error";
    return { errorMessage: msg };
  }
  return null;
}

/** 根据协议与 `argsTemplate` 展开命令行参数（支持 `{{prompt}}` / `{{cwd}}` / `{{model}}` / `{{sandboxMode}}`）。 */
export function buildExternalAgentArgs(
  cfg: ExternalAgentRuntimeConfig,
  prompt: string,
  cwd: string,
): { args: string[]; passPromptViaStdin: boolean } {
  const defaultTemplate =
    cfg.protocol === "codex-jsonl"
      ? cfg.sessionId?.trim()
        ? ["exec", "resume", cfg.sessionId.trim(), "--json", "--skip-git-repo-check", "{{prompt}}"]
        : ["exec", "--json", "--skip-git-repo-check", "{{prompt}}"]
      : cfg.protocol === "claude-stream-json"
        ? ["-p", "{{prompt}}", "--output-format", "stream-json", "--verbose"]
        : cfg.protocol === "pi-json"
          ? ["--mode", "json", "-p", "{{prompt}}"]
          : cfg.protocol === "acp-stdio"
            ? []
            : ["{{prompt}}"];

  const hasCustomTemplate = Array.isArray(cfg.argsTemplate) && cfg.argsTemplate.length > 0;
  const rawTemplate = hasCustomTemplate ? cfg.argsTemplate! : defaultTemplate;
  const model = cfg.model?.trim() ?? "";
  const sessionId = cfg.sessionId?.trim() ?? "";
  const sandboxMode = cfg.sandboxMode ?? "workspace-write";
  let usedPrompt = false;
  let usedModel = false;
  let usedSandbox = false;

  const args = rawTemplate.map((token) => {
    if (token.includes("{{prompt}}")) usedPrompt = true;
    if (token.includes("{{model}}")) usedModel = true;
    if (token.includes("{{sandboxMode}}")) usedSandbox = true;
    return token
      .replaceAll("{{prompt}}", prompt)
      .replaceAll("{{cwd}}", cwd)
      .replaceAll("{{model}}", model)
      .replaceAll("{{sandboxMode}}", sandboxMode);
  });

  const execIdx = args.indexOf("exec");
  const isClaudeCliShape = !hasCustomTemplate || args.includes("--output-format");
  const isPiCliShape = !hasCustomTemplate || args.includes("--mode");
  if (model && !usedModel && !args.includes("--model") && !args.includes("-m")) {
    if (cfg.protocol === "codex-jsonl" && (!hasCustomTemplate || execIdx >= 0)) {
      if (execIdx >= 0) args.splice(execIdx + 1, 0, "--model", model);
      else args.unshift("--model", model);
    } else if (cfg.protocol === "claude-stream-json" && isClaudeCliShape) {
      args.unshift("--model", model);
    } else if (cfg.protocol === "pi-json" && isPiCliShape) {
      args.unshift("--model", model);
    }
  }
  if (sessionId) {
    if (cfg.protocol === "codex-jsonl" && execIdx >= 0 && !args.includes("resume")) {
      args.splice(execIdx + 1, 0, "resume", sessionId);
    } else if (cfg.protocol === "claude-stream-json" && isClaudeCliShape && !args.includes("--resume") && !args.includes("-r")) {
      args.unshift("--resume", sessionId);
    } else if (cfg.protocol === "pi-json" && isPiCliShape && !args.includes("--session-id") && !args.includes("--session")) {
      args.unshift("--session-id", sessionId);
    }
  }
  if (
    cfg.protocol === "codex-jsonl" &&
    cfg.sandboxMode &&
    !usedSandbox &&
    !args.includes("--sandbox") &&
    !args.includes("-s") &&
    (!hasCustomTemplate || execIdx >= 0)
  ) {
    const idx = args.indexOf("exec");
    if (idx >= 0) args.splice(idx + 1, 0, "--sandbox", sandboxMode);
    else args.unshift("--sandbox", sandboxMode);
  }

  return { args, passPromptViaStdin: !usedPrompt };
}
