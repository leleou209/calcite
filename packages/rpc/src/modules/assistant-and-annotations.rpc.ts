/**
 * @calcite/rpc v2 —— Copilot 与多轮流式助手（含会话标注）域模块。
 */
import type { SelectionBundle } from "@calcite/contract";
import { RpcInvalidArgumentError, RpcNotConfiguredError } from "../protocol-v2.ts";
import type { AssistantContextRef, AssistantPermissionTier, IdeEditorContext } from "./ports.ts";
import { S, need } from "./schemas.ts";
import type { RpcDomainModule } from "./types.ts";

export const assistantAndAnnotationsRpcModule: RpcDomainModule = {
  domain: "assistant_and_annotations",
  methods: {
    // ── copilot ──
    "copilot.propose": {
      schema: { graphId: S.graphId, prompt: S.prompt },
      handler: (p, deps) => need("copilot", deps.copilot).propose(p.graphId as string, p.prompt as string),
    },
    "copilot.repair": {
      schema: { graphId: S.graphId, diagnostics: { type: "array", optional: true } },
      handler: (p, deps) =>
        need("copilot", deps.copilot).repair(p.graphId as string, p.diagnostics as unknown[] | undefined),
    },
    "copilot.explain": {
      schema: { graphId: S.graphId, nodeUid: { ...S.nodeUid, optional: true } },
      handler: (p, deps) =>
        need("copilot", deps.copilot).explain(p.graphId as string, p.nodeUid as string | undefined),
    },

    // ── assistant（W5-2 + 会话标注）──
    "assistant.list_threads": {
      schema: { graphId: S.graphId },
      handler: (p, deps) => need("assistant", deps.assistant).listThreads(p.graphId as string),
    },
    "assistant.create_thread": {
      schema: { graphId: S.graphId, title: { ...S.name, optional: true } },
      handler: (p, deps) =>
        need("assistant", deps.assistant).createThread(p.graphId as string, p.title as string | undefined),
    },
    "assistant.get_thread": {
      schema: { graphId: S.graphId, threadId: { ...S.runId } },
      handler: (p, deps) =>
        need("assistant", deps.assistant).getThread(p.graphId as string, p.threadId as string),
    },
    "assistant.rename_thread": {
      schema: { graphId: { ...S.graphId, optional: true }, threadId: { ...S.runId }, title: S.name },
      handler: (p, deps) => {
        const assistant = need("assistant", deps.assistant);
        if (typeof assistant.renameThread !== "function") {
          throw new RpcNotConfiguredError("assistant.rename_thread");
        }
        return assistant.renameThread(
          (typeof p.graphId === "string" ? p.graphId : "") as string,
          p.threadId as string,
          p.title as string,
        );
      },
    },
    "assistant.delete_thread": {
      schema: { graphId: { ...S.graphId, optional: true }, threadId: { ...S.runId } },
      handler: (p, deps) =>
        need("assistant", deps.assistant).deleteThread(
          (typeof p.graphId === "string" ? p.graphId : "") as string,
          p.threadId as string,
        ),
    },
    "assistant.send_message": {
      schema: {
        graphId: S.graphId,
        threadId: { ...S.runId },
        content: { type: "string" },
        permissionTier: { type: "string", optional: true },
        attachments: { type: "array", optional: true },
        selectionBundle: { type: "object", optional: true },
        branchId: { type: "string", optional: true },
      },
      handler: (p, deps) => {
        let permissionTier: AssistantPermissionTier | undefined;
        if (p.permissionTier !== undefined) {
          const rawTier = String(p.permissionTier);
          const normalizedTier: AssistantPermissionTier | null =
            rawTier === "readonly" || rawTier === "read"
              ? "readonly"
              : rawTier === "copilot" || rawTier === "byhelp"
                ? "copilot"
                : rawTier === "autonomous" || rawTier === "auto"
                  ? "autonomous"
                  : rawTier === "bypass"
                    ? "bypass"
                    : rawTier === "autorder"
                      ? "autorder"
                      : null;
          if (!normalizedTier) {
            throw new RpcInvalidArgumentError(
              `非法 permissionTier（仅允许 readonly / copilot / autonomous / bypass / autorder）：${rawTier}`,
            );
          }
          permissionTier = normalizedTier;
        }
        const attachments = Array.isArray(p.attachments)
          ? (p.attachments as unknown[])
              .filter(
                (item): item is Record<string, unknown> =>
                  Boolean(item && typeof item === "object" && !Array.isArray(item)),
              )
              .filter((item) => typeof item.uri === "string" && item.uri.trim().length > 0)
              .map((item) => ({
                uri: String(item.uri),
                ...(typeof item.mimeType === "string" ? { mimeType: item.mimeType } : {}),
                ...(typeof item.name === "string" ? { name: item.name } : {}),
              }))
          : undefined;
        const rawIdeCtx = p.ideEditorContext;
        let ideEditorContext: IdeEditorContext | undefined;
        if (rawIdeCtx && typeof rawIdeCtx === "object" && !Array.isArray(rawIdeCtx)) {
          const rec = rawIdeCtx as Record<string, unknown>;
          const diags = Array.isArray(rec.diagnostics)
            ? (rec.diagnostics as unknown[])
                .filter(
                  (d): d is Record<string, unknown> =>
                    Boolean(d && typeof d === "object" && !Array.isArray(d) && typeof (d as Record<string, unknown>).message === "string"),
                )
                .slice(0, 10)
                .map((d) => ({
                  message: String(d.message),
                  ...(typeof d.severity === "string" ? { severity: d.severity } : {}),
                  ...(typeof d.line === "number" && Number.isFinite(d.line) ? { line: Math.floor(d.line) } : {}),
                }))
            : undefined;
          const next: IdeEditorContext = {
            ...(typeof rec.filePath === "string" && rec.filePath.trim() ? { filePath: rec.filePath.trim() } : {}),
            ...(typeof rec.languageId === "string" && rec.languageId.trim() ? { languageId: rec.languageId.trim() } : {}),
            ...(typeof rec.selectionText === "string" ? { selectionText: rec.selectionText } : {}),
            ...(typeof rec.startLine === "number" && Number.isFinite(rec.startLine)
              ? { startLine: Math.floor(rec.startLine) }
              : {}),
            ...(typeof rec.endLine === "number" && Number.isFinite(rec.endLine)
              ? { endLine: Math.floor(rec.endLine) }
              : {}),
            ...(diags && diags.length > 0 ? { diagnostics: diags } : {}),
          };
          if (Object.keys(next).length > 0) ideEditorContext = next;
        }
        return need("assistant", deps.assistant).sendMessage(
          p.graphId as string,
          p.threadId as string,
          p.content as string,
          {
            contextRefs: p.contextRefs as AssistantContextRef[] | undefined,
            modelOverride: p.modelOverride as { provider?: string; model?: string } | undefined,
            ...(permissionTier !== undefined ? { permissionTier } : {}),
            ...(attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
            ...(p.selectionBundle !== undefined
              ? { selectionBundle: p.selectionBundle as SelectionBundle }
              : {}),
            ...(ideEditorContext !== undefined ? { ideEditorContext } : {}),
            ...(typeof p.branchId === "string" && p.branchId.trim()
              ? { branchId: p.branchId.trim() }
              : {}),
          },
        );
      },
    },
    "assistant.get_selection_image": {
      schema: {
        graphId: S.graphId,
        threadId: { ...S.runId },
        messageId: { type: "string" },
        digest: { type: "string" },
      },
      handler: (p, deps) => {
        const port = need("assistant", deps.assistant);
        if (!port.getSelectionImage) throw new RpcNotConfiguredError("assistant.get_selection_image");
        return port.getSelectionImage(
          p.graphId as string,
          p.threadId as string,
          p.messageId as string,
          p.digest as string,
        );
      },
    },
    "assistant.abort_turn": {
      schema: { threadId: { ...S.runId } },
      handler: (p, deps) => need("assistant", deps.assistant).abortTurn(p.threadId as string),
    },
    "assistant.mark_proposal_applied": {
      schema: {
        graphId: S.graphId,
        threadId: { ...S.runId },
        proposalId: { type: "string" },
        version: { type: "number", optional: true },
        fromVersion: { type: "number", optional: true },
        minor: { type: "boolean", optional: true },
      },
      handler: (p, deps) => {
        const port = need("assistant", deps.assistant);
        if (!port.markProposalApplied) throw new RpcNotConfiguredError("assistant.mark_proposal_applied");
        return port.markProposalApplied(p.graphId as string, p.threadId as string, {
          proposalId: p.proposalId as string,
          ...(typeof p.version === "number" ? { version: p.version } : {}),
          ...(typeof p.fromVersion === "number" ? { fromVersion: p.fromVersion } : {}),
          ...(typeof p.minor === "boolean" ? { minor: p.minor } : {}),
        });
      },
    },
    "assistant.draft_field": {
      schema: {
        graphId: S.graphId,
        nodeUid: S.nodeUid,
        field: { type: "string" },
        instruction: { ...S.name, optional: true },
      },
      handler: (p, deps) =>
        need("assistant", deps.assistant).draftField(
          p.graphId as string,
          p.nodeUid as string,
          p.field as "persona" | "acceptance" | "script",
          p.instruction as string | undefined,
        ),
    },
  },
};
