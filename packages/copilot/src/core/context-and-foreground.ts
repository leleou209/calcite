/**
 * @calcite/copilot/core —— 线程上下文管理（概览、手工压缩/编辑摘要、钉选与窗口配置）
 * 与前台主 Agent 切换（原生只读角色叠加 / 外置 CLI 借用引擎交接执行）辅助模块。
 */
import { randomUUID } from "node:crypto";
import { ModelNotConfiguredError, ResourceNotFoundError, type CalciteUiArtifact } from "@calcite/contract";
import type { GraphPackageStore } from "@calcite/graph";
import { evaluateUiArtifact } from "@calcite/openui";
import type { PrefabRegistry } from "@calcite/prefab";
import type {
  AssistantContextSettings,
  AssistantMessage,
  AssistantPinnedContextItem,
  AssistantRollingSummary,
  AssistantStore,
} from "../assistant-store.ts";
import { extractAssistantMessageError, type SessionRunner } from "../service.ts";
import {
  DEFAULT_MAIN_ASSISTANT_PROMPT,
  normalizeExternalAgentRef,
  type AssistantSubagentRuntime,
  type MainAssistantPromptState,
} from "../subagents/index.ts";
import type { AssistantPermissionTier } from "../tools.ts";
import type { AssistantStreamEvent } from "./assistant-types.ts";
import { buildDeterministicRollingSummary } from "./prompt-composer.ts";

export interface AssistantContextOverview {
  graphId: string;
  threadId: string;
  foregroundAgentId: string;
  messageCount: number;
  uncompactedCount: number;
  rollingSummary?: AssistantRollingSummary;
  pinnedContext: AssistantPinnedContextItem[];
  contextSettings: Required<AssistantContextSettings>;
  externalCliSessions: Record<string, string>;
  mainAssistantPrompt: MainAssistantPromptState;
  threadCustomPrompt: string;
  effectivePromptPreview: string;
  tokens: { prompt: number; messages: number; summary: number; pinned: number; total: number };
}

function estimateTokens(txt: string): number {
  return Math.ceil(Buffer.byteLength(txt, "utf8") / 3);
}

export function composeCustomPromptLayers(input: {
  mainPrompt?: MainAssistantPromptState;
  threadCustomPrompt?: string;
}): string {
  const parts: string[] = [];
  if (input.mainPrompt?.prompt.trim()) {
    parts.push(`[主助手系统提示词（可在右侧上下文面板自由编辑）]\n${input.mainPrompt.prompt.trim()}`);
  }
  if (input.threadCustomPrompt?.trim()) {
    parts.push(`[当前会话专属提示词]\n${input.threadCustomPrompt.trim()}`);
  }
  return parts.length > 0 ? `\n\n${parts.join("\n\n")}` : "";
}

export function buildContextOverview(input: {
  store: AssistantStore;
  graphId: string;
  threadId: string;
  defaultKeepRecent: number;
  defaultAutoCompact: number;
  subagents?: AssistantSubagentRuntime;
}): AssistantContextOverview {
  const detail = input.store.getThread(input.graphId, input.threadId);
  if (!detail) throw new ResourceNotFoundError("thread", input.threadId);
  const keepRecent = detail.meta.contextSettings?.keepRecentMessages ?? input.defaultKeepRecent;
  const autoCompactThreshold = detail.meta.contextSettings?.autoCompactThreshold ?? input.defaultAutoCompact;
  const summary = detail.meta.rollingSummary;
  const compactedCount = summary?.compactedCount ?? 0;
  const activeMsgs = detail.messages.slice(Math.min(compactedCount, detail.messages.length));
  const messagesTokens = activeMsgs.reduce((acc, m) => acc + estimateTokens(m.content), 0);
  const summaryTokens = summary?.text ? estimateTokens(summary.text) : 0;
  const pinnedContext = detail.meta.pinnedContext ?? [];
  const pinnedTokens = pinnedContext.reduce(
    (acc, it) => acc + estimateTokens(`${it.label} ${it.value ?? ""}`),
    0,
  );
  const mainAssistantPrompt: MainAssistantPromptState = input.subagents
    ? input.subagents.getMainAssistantPrompt()
    : {
        prompt: DEFAULT_MAIN_ASSISTANT_PROMPT,
        defaultPrompt: DEFAULT_MAIN_ASSISTANT_PROMPT,
        customized: false,
      };
  const threadCustomPrompt = detail.meta.customSystemPrompt?.trim() ?? "";
  const pinnedDigest = pinnedContext
    .map((it) => `- [${it.kind}] ${it.label}${it.value ? `: ${it.value}` : ""}`)
    .join("\n");
  const effectivePromptPreview = [
    `[工作区主助手系统提示词${mainAssistantPrompt.customized ? " · 已自定义" : " · 内置默认"}]\n${mainAssistantPrompt.prompt}`,
    threadCustomPrompt ? `[当前会话专属提示词]\n${threadCustomPrompt}` : "",
    pinnedDigest ? `[钉选常驻上下文]\n${pinnedDigest}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  const baseSystemOverheadTokens = 1100;
  const promptTokens = baseSystemOverheadTokens + estimateTokens(`${mainAssistantPrompt.prompt}\n${threadCustomPrompt}`);
  return {
    graphId: input.graphId,
    threadId: input.threadId,
    foregroundAgentId: detail.meta.foregroundAgentId ?? "builtin:assistant",
    messageCount: detail.messages.length,
    uncompactedCount: Math.max(0, detail.messages.length - compactedCount),
    ...(summary ? { rollingSummary: summary } : {}),
    pinnedContext,
    contextSettings: { keepRecentMessages: keepRecent, autoCompactThreshold },
    externalCliSessions: detail.meta.externalCliSessions ?? {},
    mainAssistantPrompt,
    threadCustomPrompt,
    effectivePromptPreview,
    tokens: {
      prompt: promptTokens,
      messages: messagesTokens,
      summary: summaryTokens,
      pinned: pinnedTokens,
      total: promptTokens + messagesTokens + summaryTokens + pinnedTokens,
    },
  };
}

export function applyCompactContext(input: {
  store: AssistantStore;
  graphId: string;
  threadId: string;
  now: () => number;
  defaultKeepRecent: number;
  opts: { customSummary?: string; reset?: boolean; keepRecentMessages?: number };
}): void {
  const detail = input.store.getThread(input.graphId, input.threadId);
  if (!detail) throw new ResourceNotFoundError("thread", input.threadId);
  if (input.opts.reset === true) {
    input.store.clearRollingSummary(input.graphId, input.threadId);
    return;
  }
  if (typeof input.opts.customSummary === "string") {
    const trimmed = input.opts.customSummary.trim();
    if (!trimmed) {
      input.store.clearRollingSummary(input.graphId, input.threadId);
    } else {
      input.store.updateRollingSummary(input.graphId, input.threadId, {
        compactedCount: detail.meta.rollingSummary?.compactedCount ?? Math.max(0, detail.messages.length - 4),
        text: trimmed,
        updatedAt: input.now(),
      });
    }
    return;
  }
  const keep =
    typeof input.opts.keepRecentMessages === "number"
      ? Math.max(0, Math.min(20, Math.round(input.opts.keepRecentMessages)))
      : Math.min(4, detail.meta.contextSettings?.keepRecentMessages ?? input.defaultKeepRecent);
  const next = buildDeterministicRollingSummary(
    detail.messages,
    detail.meta.rollingSummary,
    input.now,
    keep,
  );
  input.store.updateRollingSummary(input.graphId, input.threadId, next);
}

export async function runForegroundExternalCliTurn(input: {
  graphId: string;
  threadId: string;
  turnId: string;
  foregroundAgentId: string;
  effectiveContent: string;
  mainPromptText?: string;
  threadCustomPrompt?: string;
  rollingSummaryText?: string;
  pinnedContextDigest: string;
  graphDigest?: string;
  ideEditorContext?: { filePath?: string; languageId?: string; selectionText?: string; startLine?: number; endLine?: number; diagnostics?: Array<{ severity?: string; message: string; line?: number }> };
  recentHistory?: ReadonlyArray<{ role: string; content: string }>;
  existingExternalCliSessions?: Record<string, string>;
  governanceActive?: boolean;
  permissionTier: AssistantPermissionTier;
  signal: AbortSignal;
  subagents: AssistantSubagentRuntime;
  now: () => number;
  withLockedStore: <T>(threadId: string, fn: () => Promise<T> | T) => Promise<T>;
  store: AssistantStore;
  emit: (threadId: string, ev: AssistantStreamEvent) => void;
}): Promise<{ turnId: string; threadId: string; message: AssistantMessage } | null> {
  if (input.governanceActive) return null;
  const extRef = normalizeExternalAgentRef(input.foregroundAgentId);
  if (!extRef) return null;
  const rtId = extRef.replace(/^ext:/, "");
  const existingSessionId = input.existingExternalCliSessions?.[rtId];

  const ideCtxBlock = input.ideEditorContext?.filePath
    ? [
        `[当前活跃编辑器文件] ${input.ideEditorContext.filePath}${input.ideEditorContext.startLine ? ` (L${input.ideEditorContext.startLine}${input.ideEditorContext.endLine && input.ideEditorContext.endLine !== input.ideEditorContext.startLine ? `-L${input.ideEditorContext.endLine}` : ""})` : ""}`,
        input.ideEditorContext.selectionText ? `\`\`\`${input.ideEditorContext.languageId ?? ""}\n${input.ideEditorContext.selectionText.slice(0, 2400)}\n\`\`\`` : "",
        input.ideEditorContext.diagnostics?.length
          ? `诊断：\n${input.ideEditorContext.diagnostics.slice(0, 8).map((d) => `- [${d.severity}] L${d.line ?? 1}: ${d.message}`).join("\n")}`
          : "",
      ].filter(Boolean).join("\n")
    : "";
  const recentBlock =
    input.recentHistory && input.recentHistory.length > 0
      ? `[近期对话摘录]\n${input.recentHistory.map((m) => `${m.role}: ${m.content.slice(0, 400)}`).join("\n")}`
      : "";

  const handoffParts = [
    input.mainPromptText?.trim() ? `[主助手系统提示词]\n${input.mainPromptText.trim()}` : "",
    input.threadCustomPrompt?.trim() ? `[当前会话专属提示词]\n${input.threadCustomPrompt.trim()}` : "",
    ideCtxBlock,
    input.rollingSummaryText ? `[历史上下文摘要]\n${input.rollingSummaryText}` : "",
    recentBlock,
    input.pinnedContextDigest ? `[用户钉选上下文]\n${input.pinnedContextDigest}` : "",
    input.graphDigest ? `[当前产线概览]\n${input.graphDigest}` : "",
  ].filter(Boolean);

  let streamedAny = false;
  const cliRun = await input.subagents.spawnSubagent({
    agentId: extRef,
    task: input.effectiveContent,
    contextBrief: handoffParts.join("\n\n"),
    readonlyOnly: input.permissionTier === "readonly",
    ...(existingSessionId ? { sessionId: existingSessionId } : {}),
    onDelta: (chunk) => {
      if (!chunk) return;
      streamedAny = true;
      input.emit(input.threadId, {
        type: "assistant_text_delta",
        threadId: input.threadId,
        turnId: input.turnId,
        delta: chunk,
      });
    },
    signal: input.signal,
  });

  if (cliRun.sessionId) {
    await input.withLockedStore(input.threadId, () => {
      input.store.updateContextMeta(input.graphId, input.threadId, {
        externalCliSession: { runtimeId: rtId, sessionId: cliRun.sessionId! },
      });
    });
  }

  const replyBody = cliRun.error
    ? `外置 CLI（${cliRun.agentName}）执行异常：${cliRun.error}${cliRun.outputFull ? `\n\n${cliRun.outputFull}` : ""}`
    : [
        cliRun.outputFull ?? cliRun.outputPreview ?? "(执行完成)",
        cliRun.changedFiles.length > 0
          ? `\n\n---\n**已修改文件（${cliRun.changedFiles.length}）**：${cliRun.changedFiles.map((f) => `\`${f}\``).join("、")}`
          : "",
      ].join("");

  const taggedReply = `> **[外置 CLI · ${cliRun.agentName}]**${cliRun.durationMs ? ` · ${(cliRun.durationMs / 1000).toFixed(1)}s` : ""}\n\n${replyBody}`;
  if (!streamedAny) {
    input.emit(input.threadId, {
      type: "assistant_text_delta",
      threadId: input.threadId,
      turnId: input.turnId,
      delta: taggedReply,
    });
  }
  const extMsg: AssistantMessage = {
    id: `msg_${randomUUID().slice(0, 12)}`,
    role: "assistant",
    content: taggedReply,
    createdAt: input.now(),
    turnId: input.turnId,
    parts: [{ type: "text", text: taggedReply }],
  };
  await input.withLockedStore(input.threadId, () => {
    input.store.appendMessage(input.graphId, input.threadId, extMsg);
  });
  input.emit(input.threadId, {
    type: "assistant_turn_done",
    threadId: input.threadId,
    turnId: input.turnId,
    message: extMsg,
  });
  return { turnId: input.turnId, threadId: input.threadId, message: extMsg };
}

export async function resolveReadonlyForegroundPersonaOverlay(
  foregroundAgentId: string,
  subagents: AssistantSubagentRuntime | undefined,
): Promise<string> {
  if (!foregroundAgentId || foregroundAgentId === "builtin:assistant" || !subagents) return "";
  try {
    const cat = await subagents.getCatalog();
    const role = cat.assistantAgents.find(
      (a) => a.id === foregroundAgentId && a.enabled && a.toolProfile === "readonly",
    );
    if (!role) return "";
    return `\n\n[当前前台切换角色：${role.name}（严格保持前台仅读项目文件）]\n${role.systemPrompt}`;
  } catch {
    return "";
  }
}

export function extractServerUiArtifactFromToolResult(result: unknown): CalciteUiArtifact | undefined {
  if (!result || typeof result !== "object") return undefined;
  const rec = result as Record<string, unknown>;
  const details = rec.details && typeof rec.details === "object" ? (rec.details as Record<string, unknown>) : undefined;
  const candidate = details?.uiArtifact ?? rec.uiArtifact;
  if (!candidate || typeof candidate !== "object") return undefined;
  const art = candidate as Partial<CalciteUiArtifact>;
  if (art.format !== "openui-v1" || typeof art.dsl !== "string" || art.dsl.trim().length === 0) return undefined;
  const full = art as CalciteUiArtifact;
  const evaluated = evaluateUiArtifact(full);
  if (!evaluated.root || evaluated.diagnostics.some((d) => d.severity === "error")) return undefined;
  return full;
}

export async function runDraftField(input: {
  graphStore: GraphPackageStore;
  prefabs: PrefabRegistry;
  runner: SessionRunner;
  graphId: string;
  nodeUid: string;
  field: "persona" | "acceptance" | "script";
  instruction?: string;
}): Promise<{ draft: string; rationale?: string }> {
  const topology = input.graphStore.loadTopology(input.graphId);
  if (!topology) throw new ResourceNotFoundError("graph", input.graphId);
  const node = topology.nodes[input.nodeUid];
  if (!node) throw new ResourceNotFoundError("node", input.nodeUid);
  const config = input.prefabs.resolveInstance(node) as unknown as Record<string, unknown>;
  const upstream = Object.values(topology.edges ?? {}).filter((e) => e.to === input.nodeUid).map((e) => e.from).join(", ");
  const downstream = Object.values(topology.edges ?? {}).filter((e) => e.from === input.nodeUid).map((e) => e.to).join(", ");
  const prompt = [
    `请为图 ${input.graphId} 的节点 ${input.nodeUid} 生成字段 ${input.field} 的草稿（只读，不写图）。`,
    `当前值：${JSON.stringify(config[input.field] ?? "")}`,
    `上游：${upstream || "（无）"}；下游：${downstream || "（无）"}`,
    input.instruction ? `用户补充要求：${input.instruction}` : "",
    "直接输出草稿正文，不要附加解释。",
  ].filter(Boolean).join("\n");
  const session = await input.runner.createSession({ tools: [], systemPrompt: prompt });
  let lastAssistantError: string | undefined;
  const unsubscribe = session.subscribe
    ? session.subscribe((raw: unknown) => {
        const errInfo = extractAssistantMessageError(raw);
        if (errInfo.isAssistantMessageEnd) lastAssistantError = errInfo.error;
      })
    : undefined;
  let draft = "";
  try {
    await session.run(prompt);
    draft = session.getLastAssistantText() ?? "";
  } finally {
    unsubscribe?.();
    await Promise.resolve(session.dispose()).catch(() => undefined);
  }
  if (draft.trim().length === 0) {
    if (lastAssistantError !== undefined) throw new Error(lastAssistantError);
    throw new ModelNotConfiguredError([{ nodeUid: input.nodeUid, label: input.nodeUid, reason: "未配置可用模型，无法生成草稿" }]);
  }
  return { draft, rationale: "AssistantService 生成的只读草稿（未写图）" };
}
