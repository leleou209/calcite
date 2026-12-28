/**
 * U06 assistant —— AI 助手抽屉主壳组件（薄组装层）。
 *
 * 从 components/AssistantDrawer.tsx 拆分而来（U06 · AG-06）。
 * 零内联样式标签、零硬编码 hex 颜色。
 */
import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { SelectionPopover } from "../../components/annotations/SelectionPopover.tsx";
import { SelectionSnapshotModal } from "../../components/annotations/SelectionSnapshotModal.tsx";
import { IconClose, UiIcon } from "../../components/icons.tsx";
import { useConfirmDialog } from "../../components/ConfirmAction.tsx";
import { resolveMediaUrl } from "../../lib/media-url.ts";
import { buildSafeTextSpan, normalizeRefMarkersForCopy, sha256HexSync } from "../annotations/index.ts";
import {
  abortSubagentRun,
  fetchAssistantAgents,
  fetchAssistantContext,
  fetchSubagentRuns,
  updateAssistantContextConfig,
  type AssistantSubagentView,
  type ExternalCliEntryView,
  type SubagentRunView,
} from "./assistant-agents-api.ts";
import {
  EMPTY_LIVE,
  GATE_REVIEW_PROMPT,
  GATE_REVIEW_PROMPT_EN,
  markdownToPlainText,
  type AssistantDrawerProps,
} from "./assistant-formatters.ts";
import { AssistantComposer } from "./AssistantComposer.tsx";
import { AssistantCheckpointBar, AssistantCustomSlashModal } from "./AssistantCheckpointBar.tsx";
import { AssistantContextMenu } from "./AssistantContextMenu.tsx";
import { AssistantGoalStrip } from "./AssistantGoalStrip.tsx";
import { AssistantHeader } from "./AssistantHeader.tsx";
import { AssistantHudStrip } from "./AssistantHudStrip.tsx";
import { AssistantIdeContextChip } from "./AssistantIdeContextChip.tsx";
import { AssistantMessageList } from "./AssistantMessageList.tsx";
import { AssistantThreadList } from "./AssistantThreadList.tsx";
import { AssistantVaultPanel, type AssistantVaultTab } from "./AssistantVaultPanel.tsx";
import { PastedDocumentModal } from "./PastedDocumentModal.tsx";
import { extractAssistantGoalHistory } from "./hud-helpers.ts";
import { useAssistantDrawer } from "./useAssistantDrawer.ts";
import { useAssistantPowerSuite } from "./useAssistantPowerSuite.ts";
import "../../styles/assistant-hud.css";
import "../../styles/assistant-vault.css";
import "../../styles/assistant-power-suite.css";

export function AssistantDrawer(props: AssistantDrawerProps) {
  const vm = useAssistantDrawer(props);
  const [vaultPanelOpen, setVaultPanelOpen] = useState(false);
  const [vaultPanelTab, setVaultPanelTab] = useState<AssistantVaultTab>("secrets");
  const [fgPopoverOpen, setFgPopoverOpen] = useState(false);
  const [foregroundAgentId, setForegroundAgentId] = useState("builtin:assistant");
  const [switchingFgAgent, setSwitchingFgAgent] = useState(false);
  const [assistantAgents, setAssistantAgents] = useState<AssistantSubagentView[]>([]);
  const [externalClis, setExternalClis] = useState<ExternalCliEntryView[]>([]);
  const [subagentRuns, setSubagentRuns] = useState<SubagentRunView[]>([]);
  const { locale, L, server, topology, transport, interactionStore, actions, annotations } = {
    ...props,
    ...vm,
  };
  const revertConfirm = useConfirmDialog();
  const skillDeleteConfirm = useConfirmDialog();
  const effectiveAssistantAgents = props.syncedAssistantAgents ?? assistantAgents;
  const effectiveExternalClis = props.syncedExternalClis ?? externalClis;
  const power = useAssistantPowerSuite({
    baseUrl: server.connection.baseUrl,
    connected: server.connection.connected,
    authToken: props.authToken,
    graphId: vm.graphId,
    hasActiveGraph: vm.hasActiveGraph,
    activeBranchId: server.activeBranchId ?? undefined,
    threadId: vm.threadId,
    streaming: vm.live.streaming,
    input: vm.input,
    setInput: vm.setInput,
    sendToAssistant: vm.send,
    transport,
    L,
    notify: (msg, tone) => interactionStore.notify(msg, tone),
    onOpenMissionRoom: props.onOpenMissionRoom,
    onRefreshAfterMutation: () => {
      if (server.connection.baseUrl) {
        void fetchSubagentRuns(server.connection.baseUrl, props.authToken, 20)
          .then((res) => setSubagentRuns(res.runs ?? []))
          .catch((err) => console.debug("[AssistantDrawer] refresh runs failed:", err));
      }
    },
  });

  useEffect(() => {
    if (!server.connection.connected || !server.connection.baseUrl) return;
    let cancelled = false;
    void fetchAssistantAgents(server.connection.baseUrl, props.authToken)
      .then((res) => {
        if (cancelled) return;
        setAssistantAgents(res.assistantAgents ?? []);
        setExternalClis(res.externalClis ?? []);
        setSubagentRuns(res.runs ?? []);
      })
      .catch((err) => console.debug("[AssistantDrawer] fetchAssistantAgents failed:", err));
    return () => { cancelled = true; };
  }, [server.connection.baseUrl, server.connection.connected, props.authToken, props.agentCatalogTick]);

  useEffect(() => {
    if (!vm.live.streaming || !server.connection.connected || !server.connection.baseUrl) return;
    let cancelled = false;
    const pollRuns = () => {
      void fetchSubagentRuns(server.connection.baseUrl, props.authToken, 20)
        .then((res) => { if (!cancelled) setSubagentRuns(res.runs ?? []); })
        .catch((err) => console.debug("[AssistantDrawer] fetchSubagentRuns failed:", err));
    };
    pollRuns();
    const timer = window.setInterval(pollRuns, 2000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [server.connection.baseUrl, server.connection.connected, props.authToken, vm.live.streaming]);

  useEffect(() => {
    if (!server.connection.connected || !server.connection.baseUrl || !vm.graphId || !vm.threadId) {
      setForegroundAgentId("builtin:assistant");
      return;
    }
    let cancelled = false;
    void fetchAssistantContext(server.connection.baseUrl, props.authToken, vm.graphId, vm.threadId)
      .then((res) => {
        if (!cancelled) setForegroundAgentId(res.context.foregroundAgentId || "builtin:assistant");
      })
      .catch(() => {
        if (!cancelled) setForegroundAgentId("builtin:assistant");
      });
    return () => {
      cancelled = true;
    };
  }, [server.connection.baseUrl, server.connection.connected, props.authToken, vm.graphId, vm.threadId]);

  const handleSelectForegroundAgent = async (nextId: string) => {
    setForegroundAgentId(nextId);
    if (!server.connection.baseUrl || !vm.graphId || !vm.threadId) return;
    setSwitchingFgAgent(true);
    try {
      const res = await updateAssistantContextConfig(server.connection.baseUrl, props.authToken, {
        graphId: vm.graphId,
        threadId: vm.threadId,
        foregroundAgentId: nextId === "builtin:assistant" ? null : nextId,
      });
      setForegroundAgentId(res.context.foregroundAgentId || "builtin:assistant");
    } catch (err) {
      interactionStore.notify(L(`切换前台 Agent 失败：${(err as Error).message}`, `Failed to switch foreground agent: ${(err as Error).message}`), "warn");
    } finally {
      setSwitchingFgAgent(false);
    }
  };

  const recentActiveRuns = subagentRuns.filter((r) => r.status === "running" || Date.now() - r.startedAt < 120_000).slice(0, 4);

  const resolveAttachmentThumb = (uri: string): string | null =>
    vm.attachmentPreviews[uri] ??
    resolveMediaUrl(uri, {
      baseUrl: server.connection.baseUrl,
      graphId: vm.graphId ?? undefined,
      ticket: vm.mediaTicket,
    });

  const errorDiagnostics = server.diagnostics
    .filter((d) => d.severity === "error")
    .map((d) => ({ code: d.code, message: d.message }));

  const resolvedGraphName =
    props.activeGraphName ??
    server.workspaceGraphs.find((g) => g.graphId === vm.graphId)?.name ??
    topology?.name ??
    null;
  const resolvedBranchName =
    props.activeBranchName ??
    server.branches.find((b) => b.id === server.activeBranchId)?.name ??
    server.activeBranchId ??
    "main";
  const activeThreadSummary = vm.threads.find((t) => t.threadId === vm.threadId) ?? null;
  const rawActiveThreadTitle = (activeThreadSummary?.title ?? "").trim();
  const activeThreadTitle = activeThreadSummary
    ? locale === "en-US" && (!rawActiveThreadTitle || rawActiveThreadTitle === "新助手会话" || rawActiveThreadTitle === "新的对话")
      ? "New Assistant Thread"
      : rawActiveThreadTitle || L("新对话", "New Chat")
    : null;

  return (
    <div className="assistant-drawer" data-testid="assistant-drawer" onContextMenu={vm.openDrawerContextMenu}>
      <AssistantHeader
        locale={locale}
        L={L}
        dockMode={props.dockMode}
        onSwitchDockMode={props.onSwitchDockMode}
        legacyMode={vm.legacyMode}
        pendingProposalCount={vm.pendingProposalCount}
        threadsPopoverOpen={vm.threadsPopoverOpen}
        vaultPanelOpen={vaultPanelOpen}
        hasActiveGraph={vm.hasActiveGraph}
        projectName={props.projectName}
        activeGraphName={resolvedGraphName}
        activeBranchName={resolvedBranchName}
        activeThreadTitle={activeThreadTitle}
        onToggleThreads={() => { vm.setHudOpen(false); setVaultPanelOpen(false); vm.setThreadsPopoverOpen((open) => !open); }}
        onToggleVault={() => { vm.setHudOpen(false); vm.setThreadsPopoverOpen(false); setVaultPanelOpen((open) => !open); }}
        onNewThread={() => { vm.setThreadsPopoverOpen(false); setVaultPanelOpen(false); void vm.newThread(); }}
        onClose={props.onClose}
      />

      {!vm.legacyMode && vaultPanelOpen && (
        <AssistantVaultPanel
          L={L}
          transport={transport}
          initialTab={vaultPanelTab}
          onNotify={(msg, tone) => interactionStore.notify(msg, tone)}
          onClose={() => setVaultPanelOpen(false)}
        />
      )}

      {!vm.legacyMode && vm.threadsPopoverOpen && (
        <AssistantThreadList
          locale={locale}
          L={L}
          activeGraphName={resolvedGraphName}
          threads={vm.threads}
          threadId={vm.threadId}
          loading={vm.loading}
          busy={vm.busy}
          streaming={vm.live.streaming}
          pinnedThreadIds={vm.pinnedThreadIds}
          renamingThreadId={vm.renamingThreadId}
          renameDraft={vm.renameDraft}
          renameComposingRef={vm.renameComposingRef}
          onClose={() => {
            vm.setRenamingThreadId(null);
            vm.setThreadsPopoverOpen(false);
          }}
          onSwitchThread={(id) => {
            vm.setThreadsPopoverOpen(false);
            void vm.switchThread(id);
          }}
          onTogglePin={vm.togglePinThread}
          onStartRename={(id, initial) => {
            vm.setRenamingThreadId(id);
            vm.setRenameDraft(initial);
          }}
          onChangeRenameDraft={vm.setRenameDraft}
          onCancelRename={() => vm.setRenamingThreadId(null)}
          onCommitRename={(id) => void vm.commitRenameThread(id)}
          onDeleteThread={vm.deleteThreadById}
        />
      )}

      <AssistantIdeContextChip
        locale={locale}
        attached={vm.ideContextAttached}
        onToggleAttached={vm.setIdeContextAttached}
        onOpenWorkspaceFile={props.onOpenWorkspaceFile}
      />

      {vm.refPickerOpen && (
        <div className="assistant-context" style={{ borderBottom: "1px dashed var(--line)" }}>
          <div className="ctx-picker" style={{ position: "static", width: "100%" }}>
            {topology && (
              <button type="button" onClick={() => vm.addRef({ kind: "graph", id: topology.id, label: topology.name })}>
                {L(`当前产线 · ${topology.name}`, `Pipeline · ${topology.name}`)}
              </button>
            )}
            {vm.selectedNodeUid && (
              <button type="button" onClick={() => vm.addRef({ kind: "node", id: vm.selectedNodeUid!, label: vm.selectedNodeLabel ?? vm.selectedNodeUid! })}>
                {L(`选中节点 · ${vm.selectedNodeLabel ?? vm.selectedNodeUid}`, `Selected · ${vm.selectedNodeLabel ?? vm.selectedNodeUid}`)}
              </button>
            )}
            {vm.activeRunView && (
              <button type="button" onClick={() => vm.addRef({ kind: "run", id: vm.activeRunView!.runId, label: vm.activeRunView!.runId })}>
                {L(`最近运行 · ${vm.activeRunView.runId}`, `Latest Run · ${vm.activeRunView.runId}`)}
              </button>
            )}
            {errorDiagnostics.slice(0, 3).map((d) => (
              <button key={d.code} type="button" onClick={() => vm.addRef({ kind: "error", id: d.code, label: d.message })}>
                {L(`错误 · ${d.code}`, `Error · ${d.code}`)}
              </button>
            ))}
          </div>
        </div>
      )}

      {vm.legacyMode && (
        <div className="assistant-legacy">
          {locale === "en-US" ? (
            <>This Daemon lacks multi-turn assistant APIs (-32601); falling back to <b>copilot.propose</b>. Upgrade Daemon for persistent threads and streaming.</>
          ) : (
            <>当前 Daemon 未提供多轮助手接口（-32601），已自动回退到原有 <b>copilot.propose</b>。升级 Daemon 后可获得线程持久化与流式回复。</>
          )}
        </div>
      )}

      {server.pendingGates.length > 0 && (
        <div className="assistant-gate-banner" data-testid="assistant-pending-gate-banner" role="status">
          <span className="assistant-gate-text">
            {locale === "en-US" ? (
              <><b>{server.pendingGates.length}</b> workflow {server.pendingGates.length === 1 ? "gate awaits" : "gates await"} human approval</>
            ) : (
              <>当前有 <b>{server.pendingGates.length}</b> 项流程等待人工确认</>
            )}
          </span>
          <button
            type="button"
            className="btn tiny warn"
            data-testid="assistant-gate-review-btn"
            disabled={vm.live.streaming || vm.busy}
            onClick={() => void vm.send(L(GATE_REVIEW_PROMPT, GATE_REVIEW_PROMPT_EN))}
          >
            {L("让 AI 研判审批", "Ask AI to Review")}
          </button>
        </div>
      )}

      {!vm.hasActiveGraph && (
        <div className="assistant-legacy assistant-no-graph" data-testid="assistant-no-graph-callout" data-mode="workspace-code" role="status">
          <b>{L("工作区代码模式（未打开产线）", "Workspace Code Mode (No Pipeline Open)")}</b>
          <p style={{ margin: "4px 0 8px" }}>
            {L(
              "可直接对话、分析当前编辑器文件并委派子智能体/外置 CLI；如需编辑图谱画布，请新建或打开一条产线。",
              "Chat, inspect editor files, and delegate subagents/external CLIs right away; open a pipeline when you want to edit graphs.",
            )}
          </p>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            <button type="button" className="btn tiny primary" data-testid="assistant-no-graph-create" onClick={() => interactionStore.openModal("new-graph")}>
              {L("新建产线", "New Pipeline")}
            </button>
            <button type="button" className="btn tiny" data-testid="assistant-no-graph-open" onClick={() => interactionStore.setSection("studio", "gallery")}>
              {L("打开产线", "Open Pipeline")}
            </button>
          </div>
        </div>
      )}

      {!vm.legacyMode && power.goal && (
        <AssistantGoalStrip
          goal={power.goal}
          hasActiveGraph={vm.hasActiveGraph}
          streaming={vm.live.streaming}
          L={L}
          onControl={(act) => void power.handleGoalControl(act)}
          onContinueGoal={power.handleContinueGoal}
          onApprovePlan={(g) => void power.handleApprovePlan(g)}
          onRevisePlan={power.handleRevisePlan}
          onEscalateToMission={(g) => void power.handleEscalateMission(g.objective)}
        />
      )}
      {!vm.legacyMode && power.checkpointPanelOpen && (
        <AssistantCheckpointBar
          checkpoints={power.checkpoints}
          busyId={power.revertingCheckpointId}
          L={L}
          onClose={() => power.setCheckpointPanelOpen(false)}
          onRefresh={power.refreshCheckpoints}
          onOpenDiff={(f) => (props.onOpenWorkspaceDiff ? props.onOpenWorkspaceDiff(f, false) : props.onOpenWorkspaceFile?.(f))}
          onRevert={power.handleRevertCheckpoint}
        />
      )}
      {!vm.legacyMode && recentActiveRuns.length > 0 && (
        <div className="assistant-swarm-strip" data-testid="assistant-swarm-strip">
          <UiIcon name="robot" size={11} />
          <span>{L("子智能体", "Subagents")}</span>
          {recentActiveRuns.map((run) => (
            <span key={run.runId} className="assistant-swarm-chip" title={run.task}>
              <span className={`subagent-run-dot status-${run.status}`} />
              <span>{run.agentName}</span>
              {run.changedFiles.slice(0, 4).map((f) => (
                <button
                  key={f}
                  type="button"
                  className="subagent-file-chip mono"
                  title={L(`审查 Diff：${f}`, `Review diff: ${f}`)}
                  onClick={() => (props.onOpenWorkspaceDiff ? props.onOpenWorkspaceDiff(f, false) : props.onOpenWorkspaceFile?.(f))}
                >
                  {f.split("/").pop() || f}
                </button>
              ))}
              {run.changedFiles.length > 4 && (
                <span className="mono subtle">+{run.changedFiles.length - 4}</span>
              )}
              {run.checkpointId && run.changedFiles.length > 0 && run.status !== "running" && (
                <button
                  type="button"
                  className="subagent-revert-chip"
                  data-testid={`subagent-revert-btn-${run.runId}`}
                  title={L("一键撤回本次改动的全部文件", "Revert all files modified in this run")}
                  disabled={power.revertingCheckpointId === run.checkpointId}
                  onClick={() => {
                    const ckptId = run.checkpointId!;
                    revertConfirm.ask({
                      title: L("撤回本轮文件改动", "Revert File Edits"),
                      message: L(`确定将「${run.agentName}」本次修改的 ${run.changedFiles.length} 个文件恢复到修改前快照吗？`, `Restore ${run.changedFiles.length} file(s) edited by "${run.agentName}"?`),
                      detail: run.changedFiles.slice(0, 6).join("\n"),
                      confirmLabel: L("撤回改动", "Revert"),
                      cancelLabel: L("取消", "Cancel"),
                      tone: "danger",
                      onConfirm: () => power.handleRevertCheckpoint(ckptId),
                    });
                  }}
                >
                  <UiIcon name="refresh" size={9} />
                  <span>{L("撤回", "Revert")}</span>
                </button>
              )}
              {run.status === "running" && (
                <button
                  type="button"
                  className="icon-btn lite"
                  aria-label={L("中止", "Stop")}
                  onClick={() => void abortSubagentRun(server.connection.baseUrl, props.authToken, run.runId)}
                >
                  <UiIcon name="close" size={9} />
                </button>
              )}
            </span>
          ))}
        </div>
      )}

      <div className="assistant-messages-wrap">
        {!vm.legacyMode && (
          <AssistantHudStrip
            locale={locale}
            L={L}
            hudOpen={vm.hudOpen}
            hudExpanded={vm.hudExpanded}
            sessionMetrics={vm.sessionMetrics}
            goalHistory={extractAssistantGoalHistory(vm.messages, vm.live.streaming ? vm.live.parts : undefined, power.goal)}
            changeHistory={vm.changeHistory}
            onQuickSlash={(prefix) => vm.setInput(prefix)}
            onToggleOpen={() => {
              vm.setThreadsPopoverOpen(false);
              vm.setHudOpen((open) => !open);
            }}
            onToggleSection={(section) =>
              vm.setHudExpanded((prev) => ({ ...prev, [section]: !prev[section] }))
            }
          />
        )}

        <AssistantMessageList
          locale={locale}
          L={L}
          scrollRef={vm.scrollRef}
          atBottom={vm.atBottom}
          onScroll={vm.handleScroll}
          onScrollToBottom={vm.scrollToBottom}
          graphId={vm.graphId}
          threadId={vm.threadId}
          topology={topology}
          currentVersion={server.topology?.version}
          hasActiveGraph={vm.hasActiveGraph}
          messages={vm.messages}
          live={vm.live}
          busy={vm.busy}
          highlightedMessageId={annotations.highlightedMessageId}
          staleProposalIds={actions.staleProposalIds}
          previewingProposalId={actions.previewingProposalId}
          applied={actions.applied}
          lastFailedPrompt={vm.lastFailedPrompt}
          draftDiff={actions.draftDiff}
          draftPreview={actions.draftPreview}
          onSend={(raw) => void vm.send(raw)}
          onRetryFailed={() => {
            if (!vm.lastFailedPrompt) return;
            vm.setLive(EMPTY_LIVE);
            void vm.send(vm.lastFailedPrompt);
          }}
          onOpenSettings={vm.openModelSettings}
          onOpenUiAction={vm.handleOpenUiAction}
          onApplyProposal={(proposal) => void actions.applyProposal(proposal)}
          onTogglePreview={actions.togglePreview}
          onUndoProposal={(id, info) => void actions.undoApplied(id, info)}
          onMessageMouseUp={annotations.handleMessageMouseUp}
          onMessageContextMenu={(event, role, markdown, messageId, roundItems = []) => {
            event.preventDefault();
            event.stopPropagation();
            const frozenSel = typeof window !== "undefined" ? window.getSelection()?.toString().trim() || undefined : undefined;
            const normalizedMd = roundItems.length > 0 ? normalizeRefMarkersForCopy(markdown, roundItems) : markdown;
            vm.setCtxMenu({
              kind: "message",
              x: event.clientX,
              y: event.clientY,
              role,
              messageId,
              markdown: normalizedMd,
              plainText: markdownToPlainText(normalizedMd),
              ...(frozenSel ? { selectedText: frozenSel } : {}),
            });
          }}
          onProposalContextMenu={(event, proposal, messageId, isPreviewing, canApply) => {
            event.preventDefault();
            event.stopPropagation();
            vm.setCtxMenu({ kind: "proposal", x: event.clientX, y: event.clientY, proposal, messageId, isPreviewing, canApply });
          }}
          onInspectSnapshot={(state) => annotations.setSnapshotModalState(state)}
          onRequoteItem={(item, historySource) => void annotations.handleRequoteItem(item, historySource)}
          onApplyDraft={actions.applyDraft}
          onCloseDraft={() => actions.setDraftDiff(null)}
          onCopy={(text, toast) => void vm.copyToClipboard(text, toast)}
          resolveAttachmentThumb={resolveAttachmentThumb}
          onPreviewImage={(src, name) => vm.setPreviewImage({ src, name })}
          onOpenSecretVault={() => {
            vm.setThreadsPopoverOpen(false);
            vm.setHudOpen(false);
            setVaultPanelTab("secrets");
            setVaultPanelOpen(true);
          }}
        />
      </div>

      <AssistantComposer
        L={L}
        composerRef={vm.composerRef}
        composingRef={vm.composingRef}
        input={vm.input}
        setInput={vm.setInput}
        hasActiveGraph={vm.hasActiveGraph}
        legacyMode={vm.legacyMode}
        streaming={vm.live.streaming}
        busy={vm.busy}
        draftDiffBusy={actions.draftDiffBusy}
        contextRefs={vm.contextRefs}
        manualRefs={vm.manualRefs}
        onRemoveManualRef={(ref) => vm.setManualRefs((cur) => cur.filter((item) => !(item.kind === ref.kind && item.id === ref.id)))}
        attachments={actions.attachments}
        attachmentPreviews={vm.attachmentPreviews}
        resolveAttachmentThumb={resolveAttachmentThumb}
        onPreviewImage={(src, name) => vm.setPreviewImage({ src, name })}
        onRemoveAttachment={actions.removeAttachment}
        onPasteImageFiles={(files) => void vm.pasteImageFiles(files)}
        pastedDocs={vm.pastedDocs}
        onInspectPastedDoc={(id) => vm.setPreviewPastedDocId(id)}
        onRemovePastedDoc={vm.removePastedDoc}
        onAttachPastedText={vm.attachPastedTextDocument}
        onComposerContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          const ta = event.currentTarget;
          const selectionStart = typeof ta.selectionStart === "number" ? ta.selectionStart : ta.value.length;
          const selectionEnd = typeof ta.selectionEnd === "number" ? ta.selectionEnd : selectionStart;
          vm.setCtxMenu({
            kind: "composer",
            x: event.clientX,
            y: event.clientY,
            hasSelection: selectionEnd > selectionStart,
            selectionStart,
            selectionEnd,
            hasInput: ta.value.length > 0,
            hasPastedDocs: vm.pastedDocs.length > 0,
          });
        }}
        annotationDraft={annotations.annotationDraft}
        annotationBudget={annotations.annotationBudget}
        brokenOrdinals={annotations.brokenOrdinals}
        cropOnlyConflicts={annotations.cropOnlyConflicts}
        unboundScope={annotations.effectiveScope.graphId === "__unbound__"}
        targetThreadTitle={vm.threads.find((t) => t.threadId === vm.threadId)?.title}
        mediaPickerOpen={vm.mediaPickerOpen}
        attachTab={vm.attachTab}
        setAttachTab={vm.setAttachTab}
        workspaceEntriesLoading={actions.workspaceEntriesLoading}
        workspaceEntries={actions.workspaceEntries}
        onRefreshWorkspaceEntries={() => void actions.loadWorkspaceEntries()}
        mediaLoading={actions.mediaLoading}
        mediaCandidates={actions.mediaCandidates}
        mediaUriDraft={actions.mediaUriDraft}
        setMediaUriDraft={actions.setMediaUriDraft}
        topology={topology}
        selectedNodeUid={vm.selectedNodeUid}
        selectedNodeLabel={vm.selectedNodeLabel}
        activeRunId={vm.activeRunView?.runId ?? null}
        errorDiagnostics={errorDiagnostics}
        onAddRef={vm.addRef}
        onAddAttachment={actions.addAttachment}
        onAddManualImageUri={actions.addManualImageUri}
        onToggleMediaPicker={vm.toggleMediaPicker}
        onCloseMediaPicker={() => vm.setMediaPickerOpen(false)}
        tierPopoverOpen={vm.tierPopoverOpen}
        currentTierMeta={vm.currentTierMeta}
        permissionTier={vm.permissionTier}
        onSelectPermissionTier={vm.selectPermissionTier}
        onToggleTierPopover={() => { vm.setMediaPickerOpen(false); vm.setModelPopoverOpen(false); setFgPopoverOpen(false); vm.setTierPopoverOpen((o) => !o); }}
        onCloseTierPopover={() => vm.setTierPopoverOpen(false)}
        foregroundAgentId={foregroundAgentId}
        foregroundPopoverOpen={fgPopoverOpen}
        assistantAgents={effectiveAssistantAgents}
        externalClis={effectiveExternalClis}
        switchingForegroundAgent={switchingFgAgent}
        onToggleForegroundPopover={() => { vm.setMediaPickerOpen(false); vm.setModelPopoverOpen(false); vm.setTierPopoverOpen(false); setFgPopoverOpen((o) => !o); }}
        onCloseForegroundPopover={() => setFgPopoverOpen(false)}
        onSelectForegroundAgent={(id) => void handleSelectForegroundAgent(id)}
        onOpenAgentStudio={() => props.onSwitchDockMode?.("context")}
        modelPopoverOpen={vm.modelPopoverOpen}
        selectableModelGroups={vm.selectableModelGroups}
        activeModelDisplay={vm.activeModelDisplay}
        modelClassMap={vm.modelClassMap}
        switchingModel={vm.switchingModel}
        onSelectModel={(providerId, modelId) => void vm.selectAssistantModel(providerId, modelId)}
        onToggleModelPopover={() => { vm.setMediaPickerOpen(false); vm.setTierPopoverOpen(false); setFgPopoverOpen(false); vm.setModelPopoverOpen((o) => !o); }}
        onCloseModelPopover={() => vm.setModelPopoverOpen(false)}
        onOpenSettings={vm.openModelSettings}
        onMakeDraft={(field) => void actions.makeDraft(field)}
        slashCommands={power.slashCommands}
        onOpenNewSlashModal={() => power.openCustomSlashModal(null, "edit")}
        onEditCustomSkill={(cmd) => power.openCustomSlashModal(cmd, "edit")}
        onOpenSkillSource={(cmd) => power.openCustomSlashModal(cmd, "source")}
        onDeleteCustomSkill={(cmd) =>
          skillDeleteConfirm.ask({
            title: L("删除自定义斜杠技能", "Delete Custom Slash Skill"),
            message: L(`确定永久删除自定义技能 /${cmd.name} 吗？对应 .md 文件将被移除。`, `Permanently delete /${cmd.name}? Its .md file will be removed.`),
            detail: cmd.filePath,
            confirmLabel: L("确认删除", "Delete"),
            cancelLabel: L("取消", "Cancel"),
            tone: "danger",
            onConfirm: () => power.handleDeleteCustomSlash(cmd),
          })
        }
        onSend={() => void power.handleSmartSend()}
        onStop={() => void vm.stop()}
        onInspectDraftItem={(item) =>
          annotations.setSnapshotModalState({ items: annotations.annotationDraft.items, activeItemId: item.id, draftBlobs: annotations.annotationDraft.blobs })
        }
        onInspectDraftCompare={() =>
          annotations.setSnapshotModalState({ items: annotations.annotationDraft.items, compareMode: true, draftBlobs: annotations.annotationDraft.blobs })
        }
        onUpdateDraftInstruction={(id, instr) => annotations.draftCtrl.updateInstruction(annotations.effectiveScope, id, instr)}
        onSetDraftAssetIsolation={(id, policy) => annotations.draftCtrl.setAssetIsolation(annotations.effectiveScope, id, policy)}
        onRemoveDraftItem={(id) => {
          const { removedRelations } = annotations.draftCtrl.remove(annotations.effectiveScope, id);
          if (removedRelations.length > 0) {
            interactionStore.notify(L(`已移除卡片，同时清理了 ${removedRelations.length} 条关联关系（可点击「撤销移除」恢复）`, `Removed card and ${removedRelations.length} linked relation(s)`), "info");
          }
        }}
        onUndoRemoveDraftItem={() => annotations.draftCtrl.undo(annotations.effectiveScope)}
        onAddDraftRelation={(rel) => {
          try { annotations.draftCtrl.addRelation(annotations.effectiveScope, rel); } catch (err) { interactionStore.notify((err as Error).message, "warn"); }
        }}
        onRemoveDraftRelation={(idx) => annotations.draftCtrl.removeRelation(annotations.effectiveScope, idx)}
        onSetDraftDelivery={(delivery) => annotations.draftCtrl.setDelivery(annotations.effectiveScope, delivery)}
        onSetDraftMode={(mode) => annotations.draftCtrl.setMode(annotations.effectiveScope, mode)}
        onSetDraftAllowActions={(allow) => annotations.draftCtrl.setAllowActions(annotations.effectiveScope, allow)}
      />

      {annotations.msgSelectionCandidate && (
        <SelectionPopover
          x={annotations.msgSelectionCandidate.x}
          y={annotations.msgSelectionCandidate.y}
          title={annotations.msgSelectionCandidate.role === "assistant" ? L("引用助手回答片段", "Annotate Assistant Excerpt") : L("引用历史消息片段", "Annotate Message Excerpt")}
          excerptPreview={annotations.msgSelectionCandidate.exact}
          onConfirm={(instr) => {
            const cand = annotations.msgSelectionCandidate;
            if (!cand) return;
            annotations.setMsgSelectionCandidate(null);
            const span = buildSafeTextSpan(cand.fullText, cand.from, cand.to);
            if (!span) return;
            annotations.draftCtrl.add(annotations.effectiveScope, {
              origin: { kind: "message", messageId: cand.messageId },
              revision: sha256HexSync(cand.fullText),
              target: { kind: "text", representation: "visible", span },
              snapshot: { label: cand.role === "assistant" ? L("助手回答", "Assistant Reply") : L("历史提问", "Previous Question"), excerpt: span.exact, images: [] },
              ...(instr ? { instruction: instr } : {}),
            });
            window.getSelection()?.removeAllRanges();
          }}
          onCancel={() => annotations.setMsgSelectionCandidate(null)}
        />
      )}

      {annotations.snapshotModalState && (
        <SelectionSnapshotModal
          items={annotations.snapshotModalState.items}
          activeItemId={annotations.snapshotModalState.activeItemId}
          compareMode={annotations.snapshotModalState.compareMode}
          historySource={annotations.snapshotModalState.historySource}
          draftBlobs={annotations.snapshotModalState.draftBlobs}
          transport={transport}
          onReveal={annotations.handleRevealItem}
          onRequote={(item) => void annotations.handleRequoteItem(item, annotations.snapshotModalState?.historySource)}
          onClose={() => annotations.setSnapshotModalState(null)}
        />
      )}

      {(() => {
        const activeDoc = vm.previewPastedDocId
          ? vm.pastedDocs.find((item) => item.id === vm.previewPastedDocId) ?? null
          : null;
        if (!activeDoc) return null;
        return (
          <PastedDocumentModal
            L={L}
            doc={activeDoc}
            onSave={vm.updatePastedDoc}
            onExpandToInput={vm.expandPastedDocToInput}
            onCopy={(text, toast) => void vm.copyToClipboard(text, toast)}
            onRemove={vm.removePastedDoc}
            onClose={() => vm.setPreviewPastedDocId(null)}
          />
        );
      })()}

      <AssistantContextMenu
        locale={locale}
        L={L}
        ctxMenu={vm.ctxMenu}
        ctxPos={vm.ctxPos}
        ctxMenuRef={vm.ctxMenuRef}
        messages={vm.messages}
        streaming={vm.live.streaming}
        busy={vm.busy}
        onDismiss={() => vm.setCtxMenu(null)}
        onCopy={(text, toast) => void vm.copyToClipboard(text, toast)}
        onQuote={vm.quoteIntoComposer}
        onAddSelectionFromMessage={annotations.addMessageExcerptSelection}
        onResend={(content) => void vm.send(content)}
        onFollowUp={vm.followUpIntoComposer}
        onTogglePreview={actions.togglePreview}
        onApplyProposal={(proposal) => void actions.applyProposal(proposal)}
        onNewThread={() => void vm.newThread()}
        onCloseDrawer={props.onClose}
        onComposerPaste={(start, end) => void vm.pasteFromClipboard(start, end)}
        onComposerCut={vm.cutComposerSelection}
        onComposerCopy={vm.copyComposerSelection}
        onComposerSelectAll={vm.selectAllComposer}
        onComposerClear={vm.clearComposer}
      />

      {vm.previewImage && typeof document !== "undefined" &&
        createPortal(
          <div
            className="pasted-doc-modal-backdrop"
            data-testid="assistant-image-lightbox"
            role="dialog"
            aria-modal="true"
            aria-label={vm.previewImage.name}
            onClick={() => vm.setPreviewImage(null)}
          >
            <div className="assistant-image-lightbox-card" onClick={(e) => e.stopPropagation()}>
              <div className="assistant-image-lightbox-head">
                <span className="assistant-image-lightbox-name">{vm.previewImage.name}</span>
                <button
                  type="button"
                  className="icon-btn lite"
                  aria-label={L("关闭预览", "Close preview")}
                  onClick={() => vm.setPreviewImage(null)}
                >
                  <IconClose size={14} />
                </button>
              </div>
              <img src={vm.previewImage.src} alt={vm.previewImage.name} className="assistant-image-lightbox-img" />
            </div>
          </div>,
          document.body,
        ) as unknown as ReactNode}

      <AssistantCustomSlashModal
        open={power.customSlashModalOpen}
        saving={power.savingSlash}
        deleting={power.deletingSlash}
        initialCommand={power.editingSlashCommand}
        initialTab={power.customSlashModalTab}
        L={L}
        onClose={power.closeCustomSlashModal}
        onSave={power.handleSaveCustomSlash}
        onDelete={power.handleDeleteCustomSlash}
        onCopy={(text, toast) => void vm.copyToClipboard(text, toast)}
      />

      {revertConfirm.dialog}
      {skillDeleteConfirm.dialog}
      {vm.confirmDialog.dialog}
    </div>
  );
}
