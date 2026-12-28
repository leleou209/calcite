/**
 * @calcite/copilot/core —— 单回合流式执行、选区预处理、事件映射与提案复验。
 *
 * 从 assistant-service.ts 拆分而来（U06 · AG-06），保留 100% F-01 配额熔断钩子。
 */
import { createHash } from "node:crypto";
import {
  canonicalJson,
  deriveContentFromSelections,
  findCropOnlyAttachmentConflicts,
  ModelVisionUnsupportedError,
  SelectionConflictError,
  SelectionValidationError,
  stripSelectionBlobs,
  validateSelectionBundle,
  type CopilotProposal,
  type SelectionBundle,
} from "@calcite/contract";
import { GraphEditor, type GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import type { AssistantMessage, AssistantStore } from "../assistant-store.ts";
import { withSuggestedPrefabs } from "../tools.ts";
import type { SessionRunner } from "../service.ts";
import type {
  AssistantAttachmentRef,
  AssistantContextRef,
  AssistantStreamEvent,
} from "./assistant-types.ts";
import { isRecord, summarizeArgs, unwrapToolResult } from "./prompt-composer.ts";

export interface PreparedSelectionTurn {
  validatedBundle?: SelectionBundle;
  effectiveContent: string;
  contentDerivedFromInstructions: boolean;
  requestKey?: string;
  requestDigest?: string;
  earlyReturn?: { turnId: string; threadId: string; deduped: true; inProgress?: boolean };
}

export async function prepareSelectionAndContent(input: {
  graphId: string;
  threadId: string;
  content: string;
  branchId?: string;
  permissionTier?: string;
  modelOverride?: { provider?: string; model?: string };
  attachments?: AssistantAttachmentRef[];
  contextRefs?: AssistantContextRef[];
  selectionBundle?: SelectionBundle;
  initialMessages: AssistantMessage[];
  store: AssistantStore;
  runner: SessionRunner;
  inFlightRequests: Map<string, { turnId: string; requestDigest: string }>;
}): Promise<PreparedSelectionTurn> {
  let effectiveContent = typeof input.content === "string" ? input.content : "";
  if (input.selectionBundle === undefined) {
    if (typeof effectiveContent !== "string" || effectiveContent.trim().length === 0) {
      throw new Error("content 必须是非空字符串");
    }
    return { effectiveContent, contentDerivedFromInstructions: false };
  }

  const allowedMessageIds = new Set(input.initialMessages.map((m) => m.id));
  const validatedBundle = validateSelectionBundle(input.selectionBundle, {
    sha256Hex: (bytes) => createHash("sha256").update(bytes).digest("hex"),
    allowedMessageIds,
  });

  const cropConflicts = findCropOnlyAttachmentConflicts(validatedBundle, input.attachments);
  if (cropConflicts.length > 0) {
    throw new SelectionValidationError(
      `以下文件同时被声明为「仅局部」标注并作为普通整图附件发送，存在整图泄漏冲突：${cropConflicts.join("、")}`,
      { reason: "crop_only_attachment_conflict", detail: { conflicts: cropConflicts } },
    );
  }

  let contentDerivedFromInstructions = false;
  if (effectiveContent.trim().length === 0) {
    const derived = deriveContentFromSelections(validatedBundle.items);
    if (derived.trim().length === 0) {
      throw new SelectionValidationError("正文为空且缺少局部说明，请填写想问的内容", {
        reason: "empty_content",
      });
    }
    effectiveContent = derived;
    contentDerivedFromInstructions = true;
  }

  const storedPreview = stripSelectionBlobs(validatedBundle);
  const requestDigest = createHash("sha256")
    .update(
      canonicalJson({
        graphId: input.graphId,
        threadId: input.threadId,
        content: effectiveContent,
        branchId: input.branchId ?? "main",
        permissionTier: input.permissionTier ?? "copilot",
        modelOverride: input.modelOverride ?? null,
        attachments: input.attachments ?? [],
        contextRefs: input.contextRefs ?? [],
        selection: storedPreview,
      }),
    )
    .digest("hex");
  const requestKey = `${input.threadId}:${validatedBundle.requestId}`;

  const inFlight = input.inFlightRequests.get(requestKey);
  if (inFlight) {
    if (inFlight.requestDigest !== requestDigest) {
      throw new SelectionConflictError(validatedBundle.requestId, input.threadId, inFlight.turnId);
    }
    return {
      validatedBundle,
      effectiveContent,
      contentDerivedFromInstructions,
      requestKey,
      requestDigest,
      earlyReturn: { turnId: inFlight.turnId, threadId: input.threadId, deduped: true, inProgress: true },
    };
  }
  const persisted = input.store.findMessageByRequestId(input.graphId, input.threadId, validatedBundle.requestId);
  if (persisted) {
    if (persisted.requestDigest && persisted.requestDigest !== requestDigest) {
      throw new SelectionConflictError(validatedBundle.requestId, input.threadId, persisted.turnId ?? persisted.id);
    }
    return {
      validatedBundle,
      effectiveContent,
      contentDerivedFromInstructions,
      requestKey,
      requestDigest,
      earlyReturn: { turnId: persisted.turnId ?? persisted.id, threadId: input.threadId, deduped: true },
    };
  }

  const itemsWithImages = validatedBundle.items.filter((it) => it.snapshot.images.length > 0);
  if (validatedBundle.delivery === "selectedEvidence" && itemsWithImages.length > 0) {
    if (input.runner.resolveModelCapability) {
      const cap = await input.runner.resolveModelCapability(input.modelOverride);
      if (!cap.ok || cap.supportsImage !== true) {
        throw new ModelVisionUnsupportedError({
          ...(cap.providerId ? { providerId: cap.providerId } : {}),
          ...(cap.modelId ? { modelId: cap.modelId } : {}),
          itemOrdinals: itemsWithImages.map((it) => it.ordinal),
          reason:
            cap.reason ??
            (cap.supportsImage === "unknown"
              ? "模型视觉能力未知，请切换已知支持视觉的模型或改为仅发文字"
              : "当前模型不支持图像输入"),
        });
      }
    }
  }

  return {
    validatedBundle,
    effectiveContent,
    contentDerivedFromInstructions,
    requestKey,
    requestDigest,
  };
}

export function validateProposalAgainstStore(input: {
  graphId: string;
  proposal: CopilotProposal;
  graphStore: GraphPackageStore;
  prefabs: PrefabRegistry;
  now: () => number;
}) {
  const port =
    input.proposal.suggestedPrefabs && input.proposal.suggestedPrefabs.length > 0
      ? withSuggestedPrefabs(input.prefabs, input.proposal.suggestedPrefabs)
      : input.prefabs;
  const editor = new GraphEditor({ store: input.graphStore, prefabs: port, now: input.now });
  return editor.validate(input.graphId, input.proposal.ops);
}

export function mapAssistantSessionEvent(
  threadId: string,
  turnId: string,
  raw: unknown,
  toolCalls: AssistantMessage["toolCalls"],
  onThinking: (delta: string) => void,
  onText: (delta: string) => void,
  onToolStart: (callId: string, name: string, args?: unknown) => void,
  onToolEnd: (callId: string, name: string, result: unknown, isError: boolean) => void,
): AssistantStreamEvent | null {
  if (typeof raw !== "object" || raw === null) return null;
  const rec = raw as Record<string, unknown>;
  const type = String(rec.type ?? "");
  const ame = isRecord(rec.assistantMessageEvent) ? rec.assistantMessageEvent : undefined;
  if (type === "message_update" && ame) {
    const kind = String(ame.type ?? "");
    const delta = typeof ame.delta === "string" ? ame.delta : "";
    if (kind === "text_delta" && delta) {
      onText(delta);
      return { type: "assistant_text_delta", threadId, turnId, delta };
    }
    if (kind === "thinking_delta" && delta) {
      onThinking(delta);
      return { type: "assistant_thinking_delta", threadId, turnId, delta };
    }
    return null;
  }
  if (type === "tool_execution_start") {
    const callId = String(rec.toolCallId ?? Math.random().toString(36).slice(2, 10));
    const toolName = String(rec.toolName ?? "tool");
    onToolStart(callId, toolName, rec.args);
    const argsSummary = summarizeArgs(rec.args);
    return {
      type: "assistant_tool_start",
      threadId,
      turnId,
      callId,
      tool: toolName,
      ...(argsSummary ? { argsSummary } : {}),
    };
  }
  if (type === "tool_execution_end") {
    const callId = String(rec.toolCallId ?? "");
    const toolName = String(rec.toolName ?? "tool");
    const rawIsError = rec.isError === true;
    onToolEnd(callId, toolName, rec.result, rawIsError);
    const call = toolCalls?.find((c) => c.id === callId);
    const effectiveIsError =
      call?.isError ?? (rawIsError || unwrapToolResult(rec.result).text.startsWith("ERROR:"));
    return {
      type: "assistant_tool_end",
      threadId,
      turnId,
      callId,
      tool: toolName,
      isError: effectiveIsError,
      summary: call?.summary ?? "",
    };
  }
  return null;
}

export function backfillCrossTurnProposalApplied(input: {
  store: AssistantStore;
  graphId: string;
  threadId: string;
  turnApplied: { proposalId?: string; version: number; minor: boolean };
  appliedAt: number;
}): void {
  const latestThread = input.store.getThread(input.graphId, input.threadId);
  let targetProposalId = input.turnApplied.proposalId;
  if (!targetProposalId && latestThread) {
    for (let i = latestThread.messages.length - 1; i >= 0; i--) {
      const candidate = latestThread.messages[i]!;
      if (candidate.proposal?.id && !candidate.proposalApplied) {
        targetProposalId = candidate.proposal.id;
        break;
      }
    }
    if (!targetProposalId) {
      for (let i = latestThread.messages.length - 1; i >= 0; i--) {
        const candidate = latestThread.messages[i]!;
        if (candidate.proposal?.id) {
          targetProposalId = candidate.proposal.id;
          break;
        }
      }
    }
  }
  if (targetProposalId) {
    input.store.markProposalApplied(input.graphId, input.threadId, {
      proposalId: targetProposalId,
      version: input.turnApplied.version,
      ...(input.turnApplied.minor
        ? { minor: true }
        : { fromVersion: Math.max(1, input.turnApplied.version - 1) }),
      at: input.appliedAt,
    });
  }
}
