/**
 * U06 assistant —— 提案应用/预览/撤销、AI 帮写草稿与媒体/工作区附件加载 Hook。
 */
import { useCallback, useState, type Dispatch, type SetStateAction } from "react";
import { DaemonError, isMethodNotFoundError } from "../../api/daemon-client.ts";
import {
  basenameOfPath,
  diffLines,
  isAssistantProposalBlocked,
  type AssistantImageAttachment,
  type AssistantMessage,
  type DaemonTransport,
} from "../../api/transport.ts";
import type { InteractionStore } from "../../store/interaction-store.ts";
import type { ServerTruthState } from "../../store/server-truth.ts";
import { diffTopologiesToOps } from "../../lib/port-wiring.ts";
import type { CopilotProposal, MountEntry, MountTreeEntry, Topology } from "../../types.ts";
import {
  inferImageMime,
  isImageTreeEntry,
  MAX_ASSISTANT_ATTACHMENTS,
  PROPOSAL_CONFLICT_RE,
  proposalPreviewKey,
} from "./assistant-formatters.ts";

const MAX_DRAFT_UNDO_SNAPSHOTS = 24;
const draftProposalSnapshots = new Map<string, Topology>();

function draftSnapshotKey(graphId: string, proposalId: string | undefined): string {
  return `${graphId}::${proposalId?.trim() || "__live__"}`;
}

export function recordDraftProposalSnapshot(graphId: string, proposalId: string | undefined, before: Topology): void {
  const key = draftSnapshotKey(graphId, proposalId);
  if (draftProposalSnapshots.has(key)) draftProposalSnapshots.delete(key);
  draftProposalSnapshots.set(key, structuredClone(before));
  while (draftProposalSnapshots.size > MAX_DRAFT_UNDO_SNAPSHOTS) {
    const oldest = draftProposalSnapshots.keys().next().value;
    if (oldest !== undefined) draftProposalSnapshots.delete(oldest);
    else break;
  }
}

export function getDraftProposalSnapshot(graphId: string | null, proposalId: string | undefined): Topology | undefined {
  if (!graphId) return undefined;
  return draftProposalSnapshots.get(draftSnapshotKey(graphId, proposalId));
}

export function hasDraftProposalSnapshot(graphId: string | null, proposalId: string | undefined): boolean {
  return Boolean(getDraftProposalSnapshot(graphId, proposalId));
}

export function deleteDraftProposalSnapshot(graphId: string | null, proposalId: string | undefined): void {
  if (!graphId) return;
  draftProposalSnapshots.delete(draftSnapshotKey(graphId, proposalId));
}

export function clearDraftProposalSnapshots(graphId?: string | null): void {
  if (!graphId) {
    draftProposalSnapshots.clear();
    return;
  }
  const prefix = `${graphId}::`;
  for (const key of [...draftProposalSnapshots.keys()]) {
    if (key.startsWith(prefix)) draftProposalSnapshots.delete(key);
  }
}

export interface UseAssistantProposalActionsOptions {
  graphId: string | null;
  threadId: string | null;
  topology: Topology | null;
  server: ServerTruthState;
  transport: DaemonTransport;
  interactionStore: InteractionStore;
  selectedNodeUid: string | null;
  input: string;
  busy: boolean;
  setBusy: Dispatch<SetStateAction<boolean>>;
  setMessages: Dispatch<SetStateAction<AssistantMessage[]>>;
  onRefresh: () => Promise<void>;
  onTopologyApplied?: (next: Topology, meta?: { hash?: string; draft?: boolean }) => void;
  onAttachmentRemoved?: (uri: string) => void;
  L: (zh: string, en: string) => string;
}

export function useAssistantProposalActions(opts: UseAssistantProposalActionsOptions) {
  const { graphId, threadId, topology, server, transport, interactionStore, selectedNodeUid, input, busy, setBusy, setMessages, onRefresh, onTopologyApplied, onAttachmentRemoved, L } = opts;

  const [previewingProposalId, setPreviewingProposalId] = useState<string | null>(null);
  const [applied, setApplied] = useState<{ graphId: string; proposalId: string; fromVersion: number; version: number; minor?: boolean } | null>(null);
  const [staleProposalIds, setStaleProposalIds] = useState<Set<string>>(new Set());
  const [draftDiff, setDraftDiff] = useState<{ field: string; before: string; after: string; rationale?: string } | null>(null);
  const [draftDiffBusy, setDraftDiffBusy] = useState(false);

  const [attachments, setAttachments] = useState<AssistantImageAttachment[]>([]);
  const [mediaLoading, setMediaLoading] = useState(false);
  const [mediaCandidates, setMediaCandidates] = useState<Array<{ alias: string; entry: MountTreeEntry }>>([]);
  const [mediaUriDraft, setMediaUriDraft] = useState("");
  const [workspaceEntries, setWorkspaceEntries] = useState<Array<{ alias: string; entry: MountTreeEntry }>>([]);
  const [workspaceEntriesLoading, setWorkspaceEntriesLoading] = useState(false);

  const resetProposalState = useCallback(() => {
    setApplied(null);
    setStaleProposalIds(new Set());
    setPreviewingProposalId(null);
    clearDraftProposalSnapshots(graphId);
    interactionStore.setCopilotPreview(null);
  }, [graphId, interactionStore]);

  const togglePreview = useCallback(
    (proposal: CopilotProposal, fallbackId?: string): void => {
      const key = proposalPreviewKey(proposal, fallbackId);
      if (previewingProposalId === key) {
        interactionStore.setCopilotPreview(null);
        setPreviewingProposalId(null);
        return;
      }
      interactionStore.setCopilotPreview(proposal);
      setPreviewingProposalId(key);
      interactionStore.notify(L("已在画布上预览变更：绿=新增、琥珀=修改、红=删除", "Previewing diff on canvas: green=add, amber=edit, red=delete"), "info");
    },
    [L, interactionStore, previewingProposalId],
  );

  const applyProposal = useCallback(
    async (proposal: CopilotProposal): Promise<void> => {
      if (!graphId || !topology) return;
      if (proposal.ops.length === 0) {
        interactionStore.notify(L("请至少勾选 1 项变更后再应用", "Select at least 1 operation before applying"), "warn");
        return;
      }
      if (isAssistantProposalBlocked(proposal)) {
        interactionStore.notify(L("提案包含阻断级错误，已禁止一键应用", "Proposal contains blocking errors and cannot be applied"), "error");
        return;
      }
      const fromVersion = topology.version;
      const beforeTopology = structuredClone(topology);
      setBusy(true);
      try {
        const res = await transport.rpc<{ ok: boolean; version?: number; draft?: boolean; minor?: boolean; graph?: Topology; hash?: string; message?: string }>("graph.apply", {
          graphId,
          baseVersion: fromVersion,
          idempotencyKey: `assistant-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          commitMode: "draft",
          ops: proposal.ops,
          message: proposal.summary,
        });
        if (!res.ok) {
          const msg = res.message ?? L("提案应用被拒绝", "Proposal application rejected");
          if (PROPOSAL_CONFLICT_RE.test(msg)) {
            if (proposal.id) setStaleProposalIds((cur) => new Set(cur).add(proposal.id));
            await onRefresh().catch(() => undefined);
            interactionStore.notify(
              L(`提案基线已过期：${msg} —— 已刷新到最新版本，请让助手重新出提案`, `Proposal outdated: ${msg} — refreshed to latest version; please ask for a fresh proposal`),
              "error",
            );
            return;
          }
          interactionStore.notify(msg, "error");
          return;
        }
        const nextVersion = res.version ?? fromVersion;
        const isMinorOrDraft = res.draft === true || res.minor === true || nextVersion === fromVersion;
        if (isMinorOrDraft) {
          recordDraftProposalSnapshot(graphId, proposal.id, beforeTopology);
        } else {
          interactionStore.pushUndoVersion(fromVersion);
        }
        if (res.graph && onTopologyApplied) {
          onTopologyApplied(res.graph, { ...(res.hash ? { hash: res.hash } : {}), draft: isMinorOrDraft });
        }
        setApplied({ graphId, proposalId: proposal.id ?? "", fromVersion, version: nextVersion, ...(isMinorOrDraft ? { minor: true } : {}) });
        if (proposal.id && threadId) {
          try {
            await transport.rpc("assistant.mark_proposal_applied", {
              graphId,
              threadId,
              proposalId: proposal.id,
              version: nextVersion,
              ...(isMinorOrDraft ? { minor: true } : { fromVersion }),
            });
          } catch (err) {
            void err;
          }
          setMessages((cur) =>
            cur.map((m) =>
              m.proposal?.id === proposal.id
                ? { ...m, proposalApplied: { version: nextVersion, fromVersion, ...(isMinorOrDraft ? { minor: true } : {}), at: Date.now() } }
                : m,
            ),
          );
        }
        interactionStore.setCopilotPreview(null);
        setPreviewingProposalId(null);
        await onRefresh();
        interactionStore.notify(
          isMinorOrDraft
            ? L("已应用提案到当前草稿，可一键撤销", "Proposal applied to current draft (undo available)")
            : L(`已应用提案 · v${nextVersion}，可一键撤销`, `Proposal applied · v${nextVersion} (undo available)`),
          "success",
        );
      } catch (err) {
        const detail = (err as Error).message;
        if ((err instanceof DaemonError && err.isConflict) || PROPOSAL_CONFLICT_RE.test(detail)) {
          if (proposal.id) setStaleProposalIds((cur) => new Set(cur).add(proposal.id));
          await onRefresh().catch(() => undefined);
          interactionStore.notify(
            L(`提案基线已过期：${detail} —— 已刷新到最新版本，请让助手重新出提案`, `Proposal outdated: ${detail} — refreshed to latest version; please ask for a fresh proposal`),
            "error",
          );
          return;
        }
        interactionStore.notify(L(`应用失败：${detail}`, `Apply failed: ${detail}`), "error");
      } finally {
        setBusy(false);
      }
    },
    [L, graphId, interactionStore, onRefresh, onTopologyApplied, setBusy, setMessages, threadId, topology, transport],
  );

  const undoApplied = useCallback(
    async (proposalId: string | undefined, appliedInfo: { version: number; fromVersion?: number; minor?: boolean }): Promise<void> => {
      if (busy || !graphId) return;
      const draftSnapshot = getDraftProposalSnapshot(graphId, proposalId);
      const isDraftUndo = Boolean(appliedInfo.minor || draftSnapshot);
      if (isDraftUndo) {
        const currentTopology = server.topology ?? topology;
        if (!currentTopology || !draftSnapshot) {
          interactionStore.notify(L("草稿撤销快照已失效，请前往版本历史手动恢复", "Draft undo snapshot is unavailable; restore from Snapshots"), "warn");
          return;
        }
        const ops = diffTopologiesToOps(currentTopology, draftSnapshot);
        setBusy(true);
        try {
          if (ops.length > 0) {
            const res = await transport.rpc<{ ok: boolean; version?: number; graph?: Topology; hash?: string; message?: string }>("graph.apply", {
              graphId,
              baseVersion: currentTopology.version,
              idempotencyKey: `assistant-draft-undo-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              commitMode: "draft",
              ops,
              message: "撤销 AI 提案",
            });
            if (!res.ok) {
              interactionStore.notify(res.message ?? L("撤销失败", "Undo failed"), "error");
              return;
            }
            if (res.graph && onTopologyApplied) {
              onTopologyApplied(res.graph, { ...(res.hash ? { hash: res.hash } : {}), draft: true });
            }
          }
          deleteDraftProposalSnapshot(graphId, proposalId);
          setApplied(null);
          if (proposalId && threadId) {
            try {
              await transport.rpc("assistant.mark_proposal_applied", { graphId, threadId, proposalId });
            } catch (err) {
              void err;
            }
            setMessages((cur) => cur.map((m) => (m.proposal?.id === proposalId ? { ...m, proposalApplied: undefined } : m)));
          }
          await onRefresh();
          interactionStore.notify(L("已撤销 AI 草稿提案修改", "Undid AI draft proposal changes"), "success");
        } catch (err) {
          interactionStore.notify(L(`撤销失败：${(err as Error).message}`, `Undo failed: ${(err as Error).message}`), "error");
        } finally {
          setBusy(false);
        }
        return;
      }

      const target = appliedInfo.fromVersion ?? appliedInfo.version - 1;
      if (target < 1) return;
      const current = server.topology?.version;
      if (current !== appliedInfo.version) {
        interactionStore.notify(L("已有后续版本，请前往版本历史手动恢复", "Newer versions exist; restore manually in Snapshots"), "warn");
        return;
      }
      setBusy(true);
      try {
        const res = await transport.rpc<{ ok: boolean; version?: number; graph?: Topology; hash?: string; message?: string }>("graph.restore_version", {
          graphId,
          baseVersion: current,
          targetVersion: target,
          idempotencyKey: `assistant-undo-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          message: "撤销 AI 提案",
        });
        if (!res.ok) {
          interactionStore.notify(res.message ?? L("撤销失败", "Undo failed"), "error");
          return;
        }
        if (res.graph && onTopologyApplied) {
          onTopologyApplied(res.graph, { ...(res.hash ? { hash: res.hash } : {}), draft: false });
        }
        setApplied(null);
        if (proposalId && threadId) {
          try {
            await transport.rpc("assistant.mark_proposal_applied", { graphId, threadId, proposalId });
          } catch (err) {
            void err;
          }
          setMessages((cur) => cur.map((m) => (m.proposal?.id === proposalId ? { ...m, proposalApplied: undefined } : m)));
        }
        await onRefresh();
        interactionStore.notify(L(`已撤销 AI 修改，回到 v${target}`, `Undone AI changes, restored v${target}`), "success");
      } catch (err) {
        interactionStore.notify(L(`撤销失败：${(err as Error).message}`, `Undo failed: ${(err as Error).message}`), "error");
      } finally {
        setBusy(false);
      }
    },
    [L, busy, graphId, interactionStore, onRefresh, onTopologyApplied, server.topology, setBusy, setMessages, threadId, topology, transport],
  );

  const makeDraft = useCallback(
    async (field: "persona" | "acceptance"): Promise<void> => {
      if (!graphId || !selectedNodeUid) {
        interactionStore.notify(L("请先在画布上选择一个节点", "Select a node on the canvas first"), "warn");
        return;
      }
      const node = topology?.nodes[selectedNodeUid];
      const effective =
        field === "persona"
          ? String(node?.overrides.persona ?? "")
          : (node?.overrides.outputContract?.acceptance ?? []).join("\n");
      setDraftDiffBusy(true);
      try {
        const res = await transport.rpc<{ draft: string; rationale?: string }>("assistant.draft_field", {
          graphId,
          nodeUid: selectedNodeUid,
          field,
          ...(input.trim() ? { instruction: input.trim() } : {}),
        });
        setDraftDiff({ field, before: effective, after: res.draft, rationale: res.rationale });
      } catch (err) {
        if (isMethodNotFoundError(err)) interactionStore.notify(L("当前 Daemon 不支持 AI 帮写，请升级后使用", "Current Daemon does not support AI draft"), "warn");
        else interactionStore.notify(L(`AI 帮写失败：${(err as Error).message}`, `AI draft failed: ${(err as Error).message}`), "error");
      } finally {
        setDraftDiffBusy(false);
      }
    },
    [L, graphId, input, interactionStore, selectedNodeUid, topology?.nodes, transport],
  );

  const applyDraft = useCallback((): void => {
    if (!draftDiff || !selectedNodeUid) return;
    const target = topology?.nodes[selectedNodeUid];
    if (!target) return;
    const patch =
      draftDiff.field === "persona"
        ? { persona: draftDiff.after }
        : { outputContract: { ...target.overrides.outputContract, mode: target.overrides.outputContract?.mode ?? "verdict", acceptance: draftDiff.after.split(/\n/).map((line) => line.trim()).filter(Boolean) } };
    void transport
      .rpc("graph.apply", {
        graphId,
        baseVersion: topology?.version,
        idempotencyKey: `draft-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        commitMode: "draft",
        ops: [{ op: "patch_node_overrides", uid: selectedNodeUid, patch }],
      })
      .then(() => onRefresh())
      .then(() => interactionStore.notify(L("AI 草稿已采纳", "AI draft applied"), "success"))
      .catch((err) => interactionStore.notify(L(`采纳失败：${(err as Error).message}`, `Failed to apply draft: ${(err as Error).message}`), "error"));
    setDraftDiff(null);
  }, [L, draftDiff, graphId, interactionStore, onRefresh, selectedNodeUid, topology?.nodes, topology?.version, transport]);

  const loadWorkspaceEntries = useCallback(async (): Promise<void> => {
    setWorkspaceEntriesLoading(true);
    try {
      const collected: Array<{ alias: string; entry: MountTreeEntry }> = [];
      const flatten = (alias: string, entries: readonly MountTreeEntry[] | undefined): void => {
        for (const item of entries ?? []) {
          if (!item) continue;
          collected.push({ alias, entry: item });
          if (Array.isArray((item as { children?: MountTreeEntry[] }).children)) {
            flatten(alias, (item as { children?: MountTreeEntry[] }).children);
          }
        }
      };
      const wsRes = await transport.rpc<{ entries?: MountTreeEntry[] }>("mounts.tree", { alias: "workspace", depth: 2 }).catch(() => null);
      flatten("workspace", wsRes?.entries);
      const listRes = await transport.rpc<{ mounts?: MountEntry[] }>("mounts.list", {}).catch(() => null);
      const extraMounts = (listRes?.mounts ?? []).filter((m) => m && m.enabled && m.alias && m.alias !== "workspace").slice(0, 3);
      for (const m of extraMounts) {
        const res = await transport.rpc<{ entries?: MountTreeEntry[] }>("mounts.tree", { alias: m.alias, depth: 1 }).catch(() => null);
        flatten(m.alias, res?.entries);
      }
      setWorkspaceEntries(collected.slice(0, 40));
    } finally {
      setWorkspaceEntriesLoading(false);
    }
  }, [transport]);

  const loadMediaCandidates = useCallback(async (): Promise<void> => {
    setMediaLoading(true);
    try {
      const collected: Array<{ alias: string; entry: MountTreeEntry }> = [];
      const seenUris = new Set<string>();
      const pushEntries = (alias: string, entries: readonly MountTreeEntry[] | undefined): void => {
        for (const entry of entries ?? []) {
          if (!isImageTreeEntry(entry)) continue;
          const uri = entry.uri || `mount://${alias}/${entry.relativePath}`;
          if (seenUris.has(uri)) continue;
          seenUris.add(uri);
          collected.push({ alias, entry: { ...entry, uri } });
        }
      };
      const wsRes = await transport.rpc<{ entries?: MountTreeEntry[] }>("mounts.tree", { alias: "workspace", mediaOnly: true, depth: 2 }).catch(() => null);
      pushEntries("workspace", wsRes?.entries);
      const listRes = await transport.rpc<{ mounts?: MountEntry[] }>("mounts.list", {}).catch(() => null);
      const enabledMounts = (listRes?.mounts ?? []).filter((m) => m && m.enabled && m.alias && m.alias !== "workspace").slice(0, 3);
      if (enabledMounts.length > 0) {
        const trees = await Promise.all(
          enabledMounts.map((m) =>
            transport
              .rpc<{ entries?: MountTreeEntry[] }>("mounts.tree", { alias: m.alias, mediaOnly: true, depth: 2 })
              .then((res) => ({ alias: m.alias, entries: res?.entries }))
              .catch(() => ({ alias: m.alias, entries: [] as MountTreeEntry[] })),
          ),
        );
        for (const t of trees) pushEntries(t.alias, t.entries);
      }
      setMediaCandidates(collected.slice(0, 24));
    } finally {
      setMediaLoading(false);
    }
  }, [transport]);

  const addAttachment = useCallback((att: AssistantImageAttachment): void => {
    setAttachments((cur) => {
      if (cur.some((item) => item.uri === att.uri)) return cur;
      if (cur.length >= MAX_ASSISTANT_ATTACHMENTS) {
        interactionStore.notify(L(`单条消息最多附加 ${MAX_ASSISTANT_ATTACHMENTS} 张图片`, `Up to ${MAX_ASSISTANT_ATTACHMENTS} images per message`), "warn");
        return cur;
      }
      return [...cur, att];
    });
  }, [L, interactionStore]);

  const removeAttachment = useCallback((uri: string): void => {
    setAttachments((cur) => cur.filter((item) => item.uri !== uri));
    onAttachmentRemoved?.(uri);
  }, [onAttachmentRemoved]);

  const addManualImageUri = useCallback((): void => {
    const trimmed = mediaUriDraft.trim();
    if (!trimmed) return;
    const name = basenameOfPath(trimmed) || trimmed;
    addAttachment({ uri: trimmed, name, mimeType: inferImageMime(name) });
    setMediaUriDraft("");
  }, [addAttachment, mediaUriDraft]);

  return {
    previewingProposalId,
    setPreviewingProposalId,
    applied,
    setApplied,
    staleProposalIds,
    draftDiff,
    setDraftDiff,
    draftDiffBusy,
    draftPreview: draftDiff ? diffLines(draftDiff.before, draftDiff.after) : null,
    attachments,
    setAttachments,
    mediaLoading,
    mediaCandidates,
    mediaUriDraft,
    setMediaUriDraft,
    workspaceEntries,
    workspaceEntriesLoading,
    resetProposalState,
    togglePreview,
    applyProposal,
    undoApplied,
    makeDraft,
    applyDraft,
    loadWorkspaceEntries,
    loadMediaCandidates,
    addAttachment,
    removeAttachment,
    addManualImageUri,
  };
}
