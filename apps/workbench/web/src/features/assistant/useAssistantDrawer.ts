/**
 * U06 assistant —— 抽屉主状态编排 Hook（模型选择、发送/停止、右键菜单与键盘守卫）。
 *
 * 从 components/AssistantDrawer.tsx 拆分而来（U06 · AG-06）。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type MouseEvent as ReactMouseEvent, type SetStateAction } from "react";
import type { UiActionPayload } from "@calcite/openui";
import { DaemonError, isMethodNotFoundError } from "../../api/daemon-client.ts";
import {
  buildAssistantContextRefs,
  contextRefsPayload,
  isAssistantProposalBlocked,
  readAssistantPermissionTier,
  writeAssistantPermissionTier,
  type AssistantContextRef,
  type AssistantMessage,
  type AssistantPermissionTier,
  type AssistantThreadDetail,
  type AssistantThreadSummary,
} from "../../api/transport.ts";
import { useConfirmDialog } from "../../components/ConfirmAction.tsx";
import { formatOpenUiFormSubmission } from "../../components/openui/openui-renderer-logic.ts";
import { isModelNotConfiguredError } from "../../components/wave3-ui-logic.ts";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import { readSystemClipboardImage, readSystemClipboardText, writeSystemClipboardText } from "../../lib/desktop-bridge.ts";
import { buildModelClassMap } from "../../lib/model-class-view.ts";
import { readModelSettingsPrefs } from "../../lib/model-settings-prefs.ts";
import { useInteractionSelector } from "../../store/hooks.ts";
import { serverTruth } from "../../store/index.ts";
import type { CopilotProposal, ModelDefaultsConfig, SystemInfo, Topology } from "../../types.ts";
import { deriveContentFromSelections, type SelectionScope, type StoredSelection } from "../annotations/index.ts";
import {
  EMPTY_LIVE,
  formatQuoteBlock,
  type AssistantContextTarget,
  type AssistantDrawerProps,
  type LiveTurn,
} from "./assistant-formatters.ts";
import {
  computeAssistantSessionMetrics,
  extractAssistantChangeHistory,
  extractAssistantGoalHistory,
  getAssistantTierMeta,
  groupSelectableAssistantModels,
  resolveEffectiveAssistantModel,
} from "./hud-helpers.ts";
import { useAssistantAnnotations } from "./useAssistantAnnotations.ts";
import { useAssistantProposalActions } from "./useAssistantProposalActions.ts";
import { useAssistantThreadActions } from "./useAssistantThreadActions.ts";
import { toAssistantIdeEditorContext, useLiveEditorContext } from "./AssistantIdeContextChip.tsx";
import { tryHandleDirectOpenUiAction } from "./openui-direct-actions.ts";
import {
  buildPastedImageFilename,
  createPastedTextDocument,
  fileBlobToBase64,
  formatPastedDocSize,
  insertTextAtSelection,
  MAX_PASTED_DOC_CHARS,
  MAX_PASTED_DOCUMENTS,
  MAX_PASTED_IMAGE_BYTES,
  normalizePastedImageMime,
  serializePastedDocuments,
  shouldConvertPastedTextToDocument,
  updatePastedDocumentContent,
  type PastedTextDocument,
} from "./pasted-document-logic.ts";

export function useAssistantDrawer(
  props: AssistantDrawerProps & { onTopologyApplied?: (graph: Topology, meta?: { hash?: string; draft?: boolean }) => void },
) {
  const { server, topology, transport, interactionStore } = props;
  const drawerOpen = props.open ?? true;
  const openModelSettings = useCallback((): void => {
    if (props.onOpenSettings) props.onOpenSettings();
    else interactionStore.setSection("settings", "connection");
  }, [interactionStore, props]);

  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);
  const selectedNodeUid = useInteractionSelector(interactionStore, (s) => s.selectedNodeUid);
  const confirmDialog = useConfirmDialog();
  const rawGraphId = server.activeGraphId ?? topology?.id ?? null;
  const hasActiveGraph = Boolean(rawGraphId);
  const graphId = rawGraphId ?? "__workspace__";

  const [threads, setThreads] = useState<AssistantThreadSummary[]>([]);
  const [threadBinding, setThreadBinding] = useState<{ graphId: string; threadId: string | null }>({
    graphId,
    threadId: null,
  });
  const threadId = threadBinding.graphId === graphId ? threadBinding.threadId : null;
  const setThreadId: Dispatch<SetStateAction<string | null>> = useCallback(
    (next) => {
      setThreadBinding((prev) => {
        const currentForGraph = prev.graphId === graphId ? prev.threadId : null;
        const resolved = typeof next === "function" ? next(currentForGraph) : next;
        return { graphId, threadId: resolved };
      });
    },
    [graphId],
  );
  const [messages, setMessages] = useState<AssistantMessage[]>([]);
  const [live, setLive] = useState<LiveTurn>(EMPTY_LIVE);
  const [input, setInput] = useState("");
  const [pastedDocs, setPastedDocs] = useState<PastedTextDocument[]>([]);
  const [previewPastedDocId, setPreviewPastedDocId] = useState<string | null>(null);
  const [attachmentPreviews, setAttachmentPreviews] = useState<Record<string, string>>({});
  const [previewImage, setPreviewImage] = useState<{ src: string; name: string } | null>(null);
  const [mediaTicket, setMediaTicket] = useState<string | undefined>(undefined);
  const [manualRefs, setManualRefs] = useState<AssistantContextRef[]>([]);
  const [refPickerOpen, setRefPickerOpen] = useState(false);
  const [permissionTier, setPermissionTier] = useState<AssistantPermissionTier>(() => readAssistantPermissionTier());
  const [mediaPickerOpen, setMediaPickerOpen] = useState(false);
  const [attachTab, setAttachTab] = useState<"files" | "images" | "context">("files");
  const [threadsPopoverOpen, setThreadsPopoverOpen] = useState(false);
  const [hudOpen, setHudOpen] = useState(false);
  const [hudExpanded, setHudExpanded] = useState({ metrics: false, goals: false, changes: false });
  const [tierPopoverOpen, setTierPopoverOpen] = useState(false);
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
  const [activeAssistantModel, setActiveAssistantModel] = useState<{ providerId: string; modelId: string } | null>(null);
  const [switchingModel, setSwitchingModel] = useState(false);
  const [legacyMode, setLegacyMode] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const ideEditorContext = useLiveEditorContext();
  const [ideContextAttached, setIdeContextAttached] = useState(true);
  const [ctxMenu, setCtxMenu] = useState<AssistantContextTarget | null>(null);
  const [ctxPos, setCtxPos] = useState<{ target: AssistantContextTarget; left: number; top: number } | null>(null);
  const ctxMenuRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const threadRef = useRef<string | null>(null);
  threadRef.current = threadId;
  const onThreadChangeRef = useRef(props.onThreadChange);
  onThreadChangeRef.current = props.onThreadChange;
  useEffect(() => { onThreadChangeRef.current?.(threadId); }, [threadId]);
  const onRefreshRef = useRef(props.onRefresh);
  onRefreshRef.current = props.onRefresh;
  const lastSentPromptRef = useRef<string>("");
  const composingRef = useRef(false);

  const selectedNodeLabel =
    selectedNodeUid && topology?.nodes[selectedNodeUid]
      ? String(topology.nodes[selectedNodeUid]!.overrides.label ?? selectedNodeUid)
      : selectedNodeUid;

  const evictAttachmentPreviews = useCallback((uris: readonly string[]): void => {
    if (uris.length === 0) return;
    setAttachmentPreviews((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const uri of uris) {
        if (uri in next) {
          delete next[uri];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  const handleAttachmentRemoved = useCallback((uri: string): void => {
    evictAttachmentPreviews([uri]);
  }, [evictAttachmentPreviews]);

  const actions = useAssistantProposalActions({
    graphId, threadId, topology, server, transport, interactionStore, selectedNodeUid, input, busy, setBusy, setMessages, onRefresh: props.onRefresh, onTopologyApplied: props.onTopologyApplied, onAttachmentRemoved: handleAttachmentRemoved, L,
  });
  const annotations = useAssistantAnnotations({
    transport, server, interactionStore, threadId, input, attachments: actions.attachments, draftController: props.draftController, annotationScope: props.annotationScope, onRevealSelection: props.onRevealSelection, scrollRef, L,
  });
  const threadApi = useAssistantThreadActions({
    graphId, threadId, setThreadId, threadRef, threads, setThreads, legacyMode, setLegacyMode, setMessages, setLive, setLoading, busy, setBusy, streaming: live.streaming, transport, interactionStore, confirmDialog, onRefreshRef, resetProposalState: actions.resetProposalState, requestedThreadId: props.requestedThreadId, onRequestedThreadConsumed: props.onRequestedThreadConsumed, locale, L,
  });

  useEffect(() => {
    setManualRefs([]);
    setPastedDocs([]);
    setPreviewPastedDocId(null);
    setAttachmentPreviews({});
    setPreviewImage(null);
    actions.resetProposalState();
    void threadApi.bootstrapThreads();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graphId]);

  const hasAnyImageAttachment =
    actions.attachments.length > 0 || messages.some((m) => (m.attachments?.length ?? 0) > 0);
  useEffect(() => {
    if (!hasAnyImageAttachment || !transport.issueMediaTicket) return;
    let alive = true;
    void transport
      .issueMediaTicket()
      .then((res) => { if (alive && res?.ticket) setMediaTicket(res.ticket); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [hasAnyImageAttachment, transport, graphId]);

  const selectPermissionTier = useCallback((tier: AssistantPermissionTier): void => {
    setPermissionTier(tier);
    writeAssistantPermissionTier(tier);
    setTierPopoverOpen(false);
  }, []);

  useEffect(() => {
    const md = server.modelDefaults;
    if (md.copilotProviderId && md.copilotModelId) {
      setActiveAssistantModel({ providerId: md.copilotProviderId, modelId: md.copilotModelId });
      return;
    }
    if (md.defaultProviderId && md.defaultModelId) {
      setActiveAssistantModel({ providerId: md.defaultProviderId, modelId: md.defaultModelId });
    }
  }, [
    server.modelDefaults.copilotProviderId,
    server.modelDefaults.copilotModelId,
    server.modelDefaults.defaultProviderId,
    server.modelDefaults.defaultModelId,
  ]);

  useEffect(() => {
    let cancelled = false;
    void transport
      .rpc<SystemInfo & { copilotModel?: { providerId: string; modelId: string } }>("system.info", {})
      .then((info) => {
        if (cancelled || !info) return;
        const picked = info.copilotModel?.providerId && info.copilotModel?.modelId ? info.copilotModel : info.defaultModel?.providerId && info.defaultModel?.modelId ? info.defaultModel : null;
        if (picked) setActiveAssistantModel({ providerId: picked.providerId, modelId: picked.modelId });
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [transport, drawerOpen, server.models, server.providers]);

  const selectableModelGroups = useMemo(() => groupSelectableAssistantModels(server.models, server.providers, readModelSettingsPrefs()), [server.models, server.providers, drawerOpen]);
  const modelClassMap = useMemo(() => buildModelClassMap(server.models), [server.models]);
  const activeModelDisplay = useMemo(() => resolveEffectiveAssistantModel(activeAssistantModel, selectableModelGroups, server.models, server.providers), [activeAssistantModel, selectableModelGroups, server.models, server.providers]);

  const selectAssistantModel = useCallback(async (providerId: string, modelId: string): Promise<void> => {
    setActiveAssistantModel({ providerId, modelId });
    setModelPopoverOpen(false);
    setSwitchingModel(true);
    try {
      const saved = await transport.rpc<ModelDefaultsConfig>("model.set_defaults", { copilotProviderId: providerId, copilotModelId: modelId });
      if (saved && typeof saved === "object") serverTruth.setModelDefaults(saved);
      interactionStore.notify(L(`已切换 AI 助手模型为 ${modelId}`, `Switched AI Assistant model to ${modelId}`), "success");
    } catch (err) {
      interactionStore.notify(L(`仅本会话生效（保存默认模型失败：${(err as Error).message}）`, `Applied for this session (${(err as Error).message})`), "warn");
    } finally { setSwitchingModel(false); }
  }, [L, interactionStore, transport]);

  // Reset inner transient popovers when keep-alive drawer is hidden so stale menus never linger
  useEffect(() => {
    if (drawerOpen) return;
    setModelPopoverOpen(false);
    setTierPopoverOpen(false);
    setThreadsPopoverOpen(false);
    setHudOpen(false);
    setMediaPickerOpen(false);
    setRefPickerOpen(false);
    setCtxMenu(null);
    threadApi.setRenamingThreadId(null);
  }, [drawerOpen, threadApi.setRenamingThreadId]);

  // Unified layered Escape: scoped to open drawer, yields to external modals/menus, and cancels rename before closing popovers
  useEffect(() => {
    if (!drawerOpen) return;
    const confirmOpen = confirmDialog.request !== null;
    const anyPopoverOpen =
      Boolean(ctxMenu) ||
      Boolean(threadApi.renamingThreadId) ||
      threadsPopoverOpen ||
      hudOpen ||
      tierPopoverOpen ||
      modelPopoverOpen ||
      mediaPickerOpen ||
      refPickerOpen;
    if (!anyPopoverOpen && !props.onClose) return;
    const EXTERNAL_OVERLAY_SELECTOR =
      '[role="dialog"], [role="alertdialog"], [role="menu"], [data-testid="confirm-dialog"], [data-testid="confirm-action-dialog"], [data-testid="node-focus-studio"], [data-testid="canvas-cmd-palette"], [data-testid="selection-snapshot-modal"]';
    const hasExternalOverlay = (): boolean => {
      if (typeof document === "undefined") return false;
      const overlays = document.querySelectorAll(EXTERNAL_OVERLAY_SELECTOR);
      for (const el of overlays) {
        if (
          el.matches(
            '[data-testid="assistant-model-popover"], [data-testid="assistant-tier-popover"], [data-testid="assistant-context-menu"]',
          )
        ) {
          continue;
        }
        if (
          el.closest('[data-testid="assistant-drawer"]') &&
          !el.matches('[role="dialog"], [role="alertdialog"]')
        ) {
          continue;
        }
        return true;
      }
      return false;
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (confirmOpen || hasExternalOverlay()) return;
      if (ctxMenu) {
        event.preventDefault();
        event.stopPropagation();
        setCtxMenu(null);
        return;
      }
      if (threadsPopoverOpen && threadApi.renamingThreadId) {
        event.preventDefault();
        event.stopPropagation();
        threadApi.setRenamingThreadId(null);
        return;
      }
      if (modelPopoverOpen || tierPopoverOpen || threadsPopoverOpen || hudOpen || mediaPickerOpen || refPickerOpen) {
        event.preventDefault();
        event.stopPropagation();
        setModelPopoverOpen(false);
        setTierPopoverOpen(false);
        setThreadsPopoverOpen(false);
        setHudOpen(false);
        setMediaPickerOpen(false);
        setRefPickerOpen(false);
        return;
      }
      props.onClose?.();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    drawerOpen,
    props.onClose,
    confirmDialog.request,
    ctxMenu,
    threadsPopoverOpen,
    threadApi.renamingThreadId,
    threadApi.setRenamingThreadId,
    hudOpen,
    tierPopoverOpen,
    modelPopoverOpen,
    mediaPickerOpen,
    refPickerOpen,
  ]);

  const toggleMediaPicker = useCallback((): void => {
    setTierPopoverOpen(false);
    setModelPopoverOpen(false);
    setMediaPickerOpen((open) => {
      const next = !open;
      if (next) { void actions.loadMediaCandidates(); void actions.loadWorkspaceEntries(); }
      return next;
    });
  }, [actions]);

  const autoRefs = useMemo(() => buildAssistantContextRefs({ graphId: rawGraphId, graphName: topology?.name ?? null, selectedNodeUid, selectedNodeLabel, latestRunId: server.activeRunView?.runId ?? server.runSummaries[0]?.runId ?? null }), [rawGraphId, topology?.name, selectedNodeUid, selectedNodeLabel, server.activeRunView?.runId, server.runSummaries]);
  const contextRefs = useMemo(() => contextRefsPayload([...autoRefs, ...manualRefs]), [autoRefs, manualRefs]);

  useEffect(() => {
    if (!props.prefill) return;
    setInput(props.prefill);
    props.onPrefillConsumed?.();
    requestAnimationFrame(() => { const ta = composerRef.current; if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); } });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.prefill]);

  useEffect(() => {
    if (!drawerOpen || !ctxMenu) return;
    const onDown = (event: MouseEvent): void => { if (!ctxMenuRef.current?.contains(event.target as Node)) setCtxMenu(null); };
    const onKey = (event: KeyboardEvent): void => { if (event.key === "Escape") { event.preventDefault(); setCtxMenu(null); } };
    const onScrollOrResize = (): void => setCtxMenu(null);
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onScrollOrResize, true);
    window.addEventListener("resize", onScrollOrResize);
    return () => { window.removeEventListener("mousedown", onDown, true); window.removeEventListener("keydown", onKey, true); window.removeEventListener("scroll", onScrollOrResize, true); window.removeEventListener("resize", onScrollOrResize); };
  }, [ctxMenu]);

  useLayoutEffect(() => {
    if (!ctxMenu || !ctxMenuRef.current || typeof window === "undefined") { setCtxPos(null); return; }
    const rect = ctxMenuRef.current.getBoundingClientRect();
    const nextLeft = Math.max(8, Math.min(ctxMenu.x, window.innerWidth - rect.width - 8));
    let nextTop = ctxMenu.y;
    if (nextTop + rect.height > window.innerHeight - 8) nextTop = Math.max(8, window.innerHeight - rect.height - 8);
    if (nextTop < 8) nextTop = 8;
    setCtxPos((prev) => (prev && prev.target === ctxMenu && prev.left === nextLeft && prev.top === nextTop ? prev : { target: ctxMenu, left: nextLeft, top: nextTop }));
  }, [ctxMenu]);



  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [messages, live.content, live.thinking, live.tools.length]);

  const handleScroll = (): void => {
    const el = scrollRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    stickRef.current = nearBottom;
    setAtBottom(nearBottom);
  };
  const scrollToBottom = (): void => {
    const el = scrollRef.current;
    if (!el) return;
    stickRef.current = true;
    setAtBottom(true);
    el.scrollTop = el.scrollHeight;
  };
  const appendAssistant = (message: AssistantMessage): void => setMessages((cur) => [...cur, message]);

  const runLegacyProposal = async (content: string): Promise<void> => {
    try {
      const proposal = await transport.rpc<CopilotProposal>("copilot.propose", { graphId, prompt: content });
      appendAssistant({ id: `legacy-${Date.now().toString(36)}`, role: "assistant", content: L("当前 Daemon 为旧版本，已自动切换到兼容模式：以下提案来自原有 `copilot.propose`。建议升级 Daemon 以使用多轮对话与流式输出。", "Older Daemon detected; switched to compatibility mode (`copilot.propose`). Upgrade Daemon for multi-turn streaming threads."), createdAt: Date.now(), proposal });
    } catch (err) {
      appendAssistant({ id: `legacy-err-${Date.now().toString(36)}`, role: "assistant", content: L(`兼容模式提案失败：${(err as Error).message}`, `Compatibility proposal failed: ${(err as Error).message}`), createdAt: Date.now() });
    }
  };

  const send = useCallback(async (raw?: string): Promise<void> => {
    const rawText = (raw ?? input).trim();
    const outgoingPastedDocs = raw === undefined ? pastedDocs : [];
    const outgoingAttachments = raw === undefined ? actions.attachments : [];
    const hasPastedDocs = outgoingPastedDocs.length > 0;
    const hasImageAttachments = outgoingAttachments.length > 0;
    const hasSelections = raw === undefined && annotations.annotationDraft.items.length > 0;
    const baseContent = hasPastedDocs
      ? serializePastedDocuments(rawText, outgoingPastedDocs)
      : rawText || (hasImageAttachments ? L("请查看并分析附加的图片", "Please inspect the attached image(s)") : "");
    const content = baseContent || (hasSelections ? deriveContentFromSelections(annotations.annotationDraft.items) : "");
    if (live.streaming || busy) return;
    if (!content) {
      if (hasSelections) { composerRef.current?.focus(); interactionStore.notify(L("想问这几处什么？请补充提问或给卡片写一句局部说明", "What would you like to ask about these selections?"), "info"); }
      return;
    }
    if (hasSelections) {
      if (!annotations.richAnnotationsSupported) { interactionStore.notify(L("当前服务端暂不支持富标注 v1，请升级后端或改用「引用到输入框」复制文字", "Backend does not support rich annotations v1; upgrade or quote as plain text"), "warn"); return; }
      if (annotations.annotationBudget?.overBudget) { interactionStore.notify(L(`选区体积超限：${annotations.annotationBudget.reasons.join("；")}`, `Selection bundle over budget: ${annotations.annotationBudget.reasons.join("; ")}`), "warn"); return; }
      if (annotations.cropOnlyConflicts.length > 0) { interactionStore.notify(L(`存在「仅局部」与普通整图附件冲突：${annotations.cropOnlyConflicts.join("、")}，请先移除对应整图附件`, `Crop-only isolation conflicts with attached full image(s): ${annotations.cropOnlyConflicts.join(", ")}`), "warn"); return; }
    }

    let activeThreadId = threadId;
    if (!legacyMode && !activeThreadId) {
      try {
        const created = await transport.rpc<AssistantThreadSummary>("assistant.create_thread", { graphId, title: L("新的对话", "New Assistant Thread") });
        setThreads((cur) => [created, ...cur]);
        threadRef.current = created.threadId;
        setThreadId(created.threadId);
        activeThreadId = created.threadId;
      } catch (err) {
        if (isMethodNotFoundError(err)) setLegacyMode(true);
        else { setLive({ ...EMPTY_LIVE, error: (err as Error).message }); return; }
      }
    }

    const sendScope: SelectionScope = { ...annotations.effectiveScope, graphId, threadId: activeThreadId ?? annotations.effectiveScope.threadId };
    if (hasSelections && activeThreadId && annotations.effectiveScope.threadId !== activeThreadId) annotations.draftCtrl.adoptUnboundDraft(sendScope);
    let frozenSelection: { content: string; selectionBundle: import("../../api/transport.ts").SelectionBundle } | undefined;
    if (hasSelections && activeThreadId) {
      try { frozenSelection = annotations.draftCtrl.freeze(annotations.draftCtrl.getDraft(sendScope).items.length > 0 ? sendScope : annotations.effectiveScope, baseContent); }
      catch (err) { interactionStore.notify((err as Error).message, "warn"); return; }
    }

    const outgoingContent = frozenSelection?.content ?? content;
    lastSentPromptRef.current = outgoingContent;
    const previousInput = input;
    const previousPastedDocs = outgoingPastedDocs;
    setInput("");
    if (hasPastedDocs) { setPastedDocs([]); setPreviewPastedDocId(null); }
    actions.setAttachments([]); setRefPickerOpen(false); setMediaPickerOpen(false); setBusy(true);
    const optimisticMsgId = `msg-user-${Date.now().toString(36)}`;
    const storedSelectionPreview: StoredSelection | undefined = frozenSelection ? (() => { const { blobs: _b, ...rest } = frozenSelection.selectionBundle; return rest; })() : undefined;
    appendAssistant({
      id: optimisticMsgId, role: "user", content: outgoingContent, createdAt: Date.now(),
      ...(outgoingAttachments.length > 0 ? { attachments: outgoingAttachments } : {}),
      ...(storedSelectionPreview ? { selection: storedSelectionPreview, requestId: storedSelectionPreview.requestId, visionDelivery: storedSelectionPreview.delivery === "textOnly" ? "textOnly" : storedSelectionPreview.items.some((i) => i.snapshot.images.length > 0) ? "requested" : "none" } : {}),
    });
    setLive({ ...EMPTY_LIVE, streaming: true });

    if (legacyMode || !activeThreadId) {
      await runLegacyProposal(outgoingContent);
      if (outgoingAttachments.length > 0) evictAttachmentPreviews(outgoingAttachments.map((a) => a.uri));
      setLive(EMPTY_LIVE);
      setBusy(false);
      return;
    }
    try {
      const effectiveSendModel = activeModelDisplay ?? activeAssistantModel;
      const ideContextPayload = toAssistantIdeEditorContext(ideEditorContext, ideContextAttached);
      const res = await transport.rpc<{ turnId: string; threadId: string }>("assistant.send_message", {
        graphId, threadId: activeThreadId, content: outgoingContent, contextRefs: contextRefsPayload(contextRefs), permissionTier,
        ...(server.activeBranchId ? { branchId: server.activeBranchId } : {}),
        ...(effectiveSendModel ? { modelOverride: { provider: effectiveSendModel.providerId, model: effectiveSendModel.modelId } } : {}),
        ...(outgoingAttachments.length > 0 ? { attachments: outgoingAttachments } : {}),
        ...(frozenSelection ? { selectionBundle: frozenSelection.selectionBundle } : {}),
        ...(ideContextPayload ? { ideEditorContext: ideContextPayload } : {}),
      });
      if (frozenSelection) {
        annotations.draftCtrl.settle(sendScope, frozenSelection.selectionBundle.requestId, "accepted");
        annotations.draftCtrl.settle(annotations.effectiveScope, frozenSelection.selectionBundle.requestId, "accepted");
      }
      if (outgoingAttachments.length > 0) {
        evictAttachmentPreviews(outgoingAttachments.map((a) => a.uri));
      }
      setLive((prev) => ({ ...prev, turnId: res.turnId }));
      const sentRequestId = frozenSelection?.selectionBundle.requestId;
      void transport.rpc<AssistantThreadDetail>("assistant.get_thread", { graphId, threadId: activeThreadId }).then((detail) => {
        if (threadRef.current !== activeThreadId || !detail?.messages) return;
        const serverUserMsg = sentRequestId ? detail.messages.find((m) => m.role === "user" && m.requestId === sentRequestId) : detail.messages.find((m) => m.role === "user" && m.turnId === res.turnId);
        if (!serverUserMsg) return;
        if (serverUserMsg.capturedSecrets && serverUserMsg.capturedSecrets.length > 0) {
          lastSentPromptRef.current = serverUserMsg.content;
          const names = serverUserMsg.capturedSecrets.map((s) => s.name).join("、");
          interactionStore.notify(
            L(`已自动识别并加密收存密钥（${names}），对话记录已脱敏`, `Auto-encrypted secret(s) (${names}); chat history redacted`),
            "info",
          );
        }
        setMessages((prev) =>
          prev.map((m) =>
            m.id === optimisticMsgId
              ? {
                  ...m,
                  id: serverUserMsg.id,
                  content: serverUserMsg.content,
                  ...(serverUserMsg.turnId ? { turnId: serverUserMsg.turnId } : {}),
                  ...(serverUserMsg.selection ? { selection: serverUserMsg.selection } : {}),
                  ...(serverUserMsg.visionDelivery ? { visionDelivery: serverUserMsg.visionDelivery } : {}),
                  ...(serverUserMsg.capturedSecrets ? { capturedSecrets: serverUserMsg.capturedSecrets } : {}),
                }
              : m,
          ),
        );
      }).catch(() => undefined);
      void transport.rpc<AssistantThreadSummary[]>("assistant.list_threads", { graphId }).then((list) => setThreads(list)).catch(() => undefined);
    } catch (err) {
      if (frozenSelection) {
        annotations.draftCtrl.settle(sendScope, frozenSelection.selectionBundle.requestId, "rejected");
        annotations.draftCtrl.settle(annotations.effectiveScope, frozenSelection.selectionBundle.requestId, "rejected");
      }
      const domainCode = err instanceof DaemonError ? err.domainCode : undefined;
      if (isMethodNotFoundError(err)) {
        setLegacyMode(true);
        await runLegacyProposal(outgoingContent);
        if (outgoingAttachments.length > 0) evictAttachmentPreviews(outgoingAttachments.map((a) => a.uri));
        setLive(EMPTY_LIVE);
      } else {
        setMessages((prev) => prev.filter((m) => m.id !== optimisticMsgId));
        if (previousInput) setInput((cur) => cur || previousInput);
        if (previousPastedDocs.length > 0) setPastedDocs((cur) => (cur.length > 0 ? cur : previousPastedDocs));
        if (outgoingAttachments.length > 0) actions.setAttachments((cur) => (cur.length > 0 ? cur : outgoingAttachments));
        if (isModelNotConfiguredError(err)) setLive({ ...EMPTY_LIVE, error: (err as Error).message, domainCode: "MODEL_NOT_CONFIGURED" });
        else if (domainCode === "MODEL_VISION_UNSUPPORTED") {
          setLive({ ...EMPTY_LIVE, error: (err as Error).message, domainCode });
          interactionStore.notify(L(`${(err as Error).message}（草稿已保留：可切换支持视觉的模型、改用「仅发文字」或移除图片）`, `${(err as Error).message} (Draft restored: switch to a vision model, use Text-Only, or remove images)`), "warn");
        } else setLive({ ...EMPTY_LIVE, error: (err as Error).message, ...(domainCode ? { domainCode } : {}) });
      }
    } finally { setBusy(false); }
  }, [L, actions, activeAssistantModel, activeModelDisplay, annotations, busy, contextRefs, evictAttachmentPreviews, graphId, ideContextAttached, ideEditorContext, input, interactionStore, legacyMode, live.streaming, pastedDocs, permissionTier, server.activeBranchId, threadId, transport]);

  const stop = async (): Promise<void> => {
    if (!threadId || !live.streaming) return;
    try { await transport.rpc("assistant.abort_turn", { threadId, ...(live.turnId ? { turnId: live.turnId } : {}) }); }
    catch (err) { interactionStore.notify(L(`停止生成失败：${(err as Error).message}`, `Failed to stop generation: ${(err as Error).message}`), "warn"); }
    finally { setLive((prev) => ({ ...prev, streaming: false })); }
  };

  const addRef = (ref: AssistantContextRef): void => { setManualRefs((cur) => (cur.some((item) => item.kind === ref.kind && item.id === ref.id) ? cur : [...cur, ref])); setRefPickerOpen(false); };
  const copyToClipboard = useCallback(async (text: string, toastMessage?: string): Promise<void> => {
    if (!text) return;
    const ok = await writeSystemClipboardText(text);
    if (ok) interactionStore.notify(toastMessage ?? L("已复制", "Copied"), "success");
    else interactionStore.notify(L("复制失败：无法访问剪贴板", "Copy failed: clipboard unavailable"), "error");
  }, [L, interactionStore]);
  const focusComposerAt = useCallback((caret: number): void => {
    requestAnimationFrame(() => {
      const ta = composerRef.current;
      if (!ta) return;
      ta.focus();
      const clamped = Math.max(0, Math.min(ta.value.length, caret));
      ta.setSelectionRange(clamped, clamped);
    });
  }, []);
  const focusComposerEnd = useCallback((): void => { requestAnimationFrame(() => { const ta = composerRef.current; if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); } }); }, []);
  const attachPastedTextDocument = useCallback((rawText: string): boolean => {
    if (!rawText || !rawText.trim()) return false;
    if (pastedDocs.length >= MAX_PASTED_DOCUMENTS) {
      interactionStore.notify(L(`最多可附加 ${MAX_PASTED_DOCUMENTS} 份粘贴文档，已改为直接粘贴到输入框`, `Up to ${MAX_PASTED_DOCUMENTS} pasted docs allowed; pasted as plain text`), "warn");
      return false;
    }
    const doc = createPastedTextDocument(rawText, pastedDocs.length, locale);
    setPastedDocs((cur) => (cur.length >= MAX_PASTED_DOCUMENTS ? cur : [...cur, doc]));
    const clippedNote = rawText.length > MAX_PASTED_DOC_CHARS ? L("（超出上限已自动截断）", " (truncated to limit)") : "";
    interactionStore.notify(
      L(
        `已转为文档卡片「${doc.title}」（${doc.lineCount} 行 · ${formatPastedDocSize(doc.byteSize)}）${clippedNote}`,
        `Converted to doc card "${doc.title}" (${doc.lineCount} lines · ${formatPastedDocSize(doc.byteSize)})${clippedNote}`,
      ),
      "info",
    );
    return true;
  }, [L, interactionStore, locale, pastedDocs.length]);
  const handleComposerTextPaste = useCallback((text: string, opts: { mode: "auto" | "plain" | "document"; selectionStart?: number; selectionEnd?: number }): boolean => {
    if (!text) return false;
    const shouldDoc = opts.mode === "document" || (opts.mode === "auto" && shouldConvertPastedTextToDocument(text));
    if (shouldDoc) {
      if (attachPastedTextDocument(text)) {
        focusComposerEnd();
        return true;
      }
    }
    const ta = composerRef.current;
    const start = opts.selectionStart ?? ta?.selectionStart ?? input.length;
    const end = opts.selectionEnd ?? ta?.selectionEnd ?? start;
    const next = insertTextAtSelection(input, text, start, end);
    setInput(next.value);
    focusComposerAt(next.caret);
    return false;
  }, [attachPastedTextDocument, focusComposerAt, focusComposerEnd, input]);
  const attachPastedImage = useCallback(async (img: { dataBase64: string; mimeType: string; name?: string; byteSize?: number }): Promise<boolean> => {
    const normMime = normalizePastedImageMime(img.mimeType);
    if (!normMime) {
      interactionStore.notify(L("仅支持 PNG / JPEG / WebP / GIF 格式图片", "Only PNG, JPEG, WebP, and GIF images are supported"), "warn");
      return false;
    }
    if (img.byteSize !== undefined && img.byteSize > MAX_PASTED_IMAGE_BYTES) {
      interactionStore.notify(L("图片体积超过 12 MiB 上限", "Image exceeds 12 MiB limit"), "warn");
      return false;
    }
    const filename = buildPastedImageFilename(normMime, Date.now(), img.name);
    try {
      const imported = await transport.rpc<{ uri: string; name: string; mimeType?: string }>("assets.import_local", {
        graphId,
        dataBase64: img.dataBase64,
        name: filename,
        mimeType: normMime,
      });
      const uri = imported?.uri;
      if (!uri) throw new Error("empty_uri");
      const finalMime = imported.mimeType || normMime;
      actions.addAttachment({ uri, name: imported.name || filename, mimeType: finalMime });
      setAttachmentPreviews((prev) => ({ ...prev, [uri]: `data:${finalMime};base64,${img.dataBase64}` }));
      interactionStore.notify(L(`已粘贴图片「${imported.name || filename}」`, `Pasted image "${imported.name || filename}"`), "success");
      focusComposerEnd();
      return true;
    } catch (err) {
      interactionStore.notify(L(`粘贴图片失败：${(err as Error).message}`, `Failed to paste image: ${(err as Error).message}`), "error");
      return false;
    }
  }, [L, actions, focusComposerEnd, graphId, interactionStore, transport]);
  const pasteImageFiles = useCallback(async (files: readonly File[]): Promise<void> => {
    for (const file of files) {
      const mime = normalizePastedImageMime(file.type);
      if (!mime) continue;
      if (file.size > MAX_PASTED_IMAGE_BYTES) {
        interactionStore.notify(L(`图片「${file.name || "剪贴板图片"}」超过 12 MiB 上限`, `Image "${file.name || "pasted"}" exceeds 12 MiB`), "warn");
        continue;
      }
      const dataBase64 = await fileBlobToBase64(file);
      await attachPastedImage({ dataBase64, mimeType: mime, name: file.name, byteSize: file.size });
    }
  }, [L, attachPastedImage, interactionStore]);
  const pasteFromClipboard = useCallback(async (selectionStart: number, selectionEnd: number): Promise<void> => {
    const clip = await readSystemClipboardText();
    if (!clip || !clip.trim()) {
      const clipImg = await readSystemClipboardImage();
      if (clipImg) {
        await attachPastedImage(clipImg);
        return;
      }
    }
    if (clip === null) {
      interactionStore.notify(L("无法读取剪贴板，请尝试使用 Ctrl+V 粘贴", "Cannot read clipboard; try Ctrl+V"), "warn");
      return;
    }
    if (!clip) {
      interactionStore.notify(L("剪贴板为空", "Clipboard is empty"), "info");
      return;
    }
    handleComposerTextPaste(clip, { mode: "auto", selectionStart, selectionEnd });
  }, [L, attachPastedImage, handleComposerTextPaste, interactionStore]);
  const cutComposerSelection = useCallback((selectionStart: number, selectionEnd: number): void => {
    if (selectionEnd <= selectionStart) return;
    const selected = input.slice(selectionStart, selectionEnd);
    if (!selected) return;
    void copyToClipboard(selected, L("已剪切", "Cut"));
    const next = insertTextAtSelection(input, "", selectionStart, selectionEnd);
    setInput(next.value);
    focusComposerAt(next.caret);
  }, [L, copyToClipboard, focusComposerAt, input]);
  const copyComposerSelection = useCallback((selectionStart: number, selectionEnd: number): void => {
    if (selectionEnd <= selectionStart) return;
    const selected = input.slice(selectionStart, selectionEnd);
    if (!selected) return;
    void copyToClipboard(selected, L("已复制", "Copied"));
    focusComposerAt(selectionEnd);
  }, [L, copyToClipboard, focusComposerAt, input]);
  const selectAllComposer = useCallback((): void => {
    requestAnimationFrame(() => {
      const ta = composerRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(0, ta.value.length);
    });
  }, []);
  const clearComposer = useCallback((): void => {
    setInput("");
    setPastedDocs([]);
    setPreviewPastedDocId(null);
    focusComposerAt(0);
  }, [focusComposerAt]);
  const removePastedDoc = useCallback((id: string): void => {
    setPastedDocs((cur) => cur.filter((item) => item.id !== id));
    setPreviewPastedDocId((cur) => (cur === id ? null : cur));
  }, []);
  const updatePastedDoc = useCallback((id: string, patch: { title: string; content: string }): void => {
    setPastedDocs((cur) => cur.map((item) => (item.id === id ? updatePastedDocumentContent(item, patch) : item)));
  }, []);
  const expandPastedDocToInput = useCallback((id: string): void => {
    const target = pastedDocs.find((item) => item.id === id);
    if (!target) return;
    setPastedDocs((cur) => cur.filter((item) => item.id !== id));
    setPreviewPastedDocId((cur) => (cur === id ? null : cur));
    setInput((prev) => {
      const base = prev.trimEnd();
      return base ? `${base}\n\n${target.content}` : target.content;
    });
    focusComposerEnd();
  }, [focusComposerEnd, pastedDocs]);
  const quoteIntoComposer = useCallback((text: string): void => { const block = formatQuoteBlock(text); if (!block) return; setInput((prev) => { const b = prev.trimEnd(); return b ? `${b}\n\n${block}\n\n` : `${block}\n\n`; }); focusComposerEnd(); }, [focusComposerEnd]);
  const followUpIntoComposer = useCallback((text: string): void => { const firstLine = text.trim().split(/\r?\n/).find((l) => l.trim().length > 0) ?? ""; const s = firstLine.length > 80 ? `${firstLine.slice(0, 80)}…` : firstLine; setInput(s ? L(`基于刚才关于「${s}」的回复，请进一步`, `Following up on "${s}", please `) : L("基于刚才的回复，请进一步", "Following up on your previous reply, please ")); focusComposerEnd(); }, [L, focusComposerEnd]);

  const handleOpenUiAction = useCallback((payload: UiActionPayload) => {
    if (tryHandleDirectOpenUiAction(payload, { transport, interactionStore, confirmDialog, graphId, topology, L, onRefresh: () => onRefreshRef.current() })) {
      return;
    }
    if (payload.action === "prompt" && typeof payload.value === "string" && payload.value.trim()) { const pt = payload.value.trim(); if (!busy && !live.streaming) void send(pt); else setInput(pt); return; }
    const formatted = formatOpenUiFormSubmission(payload, locale);
    if (payload.action === "submit_form" && !busy && !live.streaming) { void send(formatted); return; }
    setInput(formatted);
    interactionStore.notify(L("已将交互结果整理填入输入框，确认后发送即可执行。", "Formatted your selection into the composer; send to execute."), "info");
  }, [busy, confirmDialog, graphId, interactionStore, L, live.streaming, locale, send, topology, transport]);

  const openDrawerContextMenu = (event: ReactMouseEvent<HTMLElement>): void => { if ((event.target as HTMLElement | null)?.closest("textarea, input")) return; event.preventDefault(); setCtxMenu({ kind: "drawer", x: event.clientX, y: event.clientY }); };
  const liveProposal = live.proposal;
  const isActionablePending = (p: CopilotProposal | undefined, appliedInfo: unknown): boolean => Boolean(p && appliedInfo === undefined && !(p.id && actions.staleProposalIds.has(p.id)) && !isAssistantProposalBlocked(p));
  const pendingProposalCount = messages.filter((m) => isActionablePending(m.proposal, m.proposalApplied)).length + (isActionablePending(liveProposal, liveProposal && actions.applied && actions.applied.proposalId === liveProposal.id ? actions.applied : undefined) ? 1 : 0);
  const lastFailedPrompt = useMemo(() => { if (lastSentPromptRef.current.trim()) return lastSentPromptRef.current.trim(); for (let i = messages.length - 1; i >= 0; i--) { if (messages[i]?.role === "user" && messages[i]?.content.trim()) return messages[i]!.content.trim(); } return ""; }, [messages, live.error]);
  const activeThreadSummary = useMemo(() => threads.find((item) => item.threadId === threadId) ?? null, [threads, threadId]);
  const sessionMetrics = useMemo(() => computeAssistantSessionMetrics({ messages, liveContent: live.streaming ? live.content : undefined, liveThinking: live.streaming ? live.thinking : undefined, threadCreatedAt: activeThreadSummary?.createdAt ?? null, runNodes: server.activeRunView?.nodes ?? null }), [messages, live.streaming, live.content, live.thinking, activeThreadSummary?.createdAt, server.activeRunView?.nodes]);
  const goalHistory = useMemo(() => extractAssistantGoalHistory(messages, live.streaming ? live.parts : undefined), [messages, live.streaming, live.parts]);
  const changeHistory = useMemo(() => extractAssistantChangeHistory(messages, live.streaming ? live.parts : undefined, liveProposal ?? null, topology), [messages, live.streaming, live.parts, liveProposal, topology]);

  return {
    locale, L, graphId, hasActiveGraph, confirmDialog, threads, threadId, messages, live, setLive, input, setInput,
    pastedDocs, previewPastedDocId, setPreviewPastedDocId, removePastedDoc, updatePastedDoc, expandPastedDocToInput,
    attachmentPreviews, previewImage, setPreviewImage, mediaTicket, pasteImageFiles,
    attachPastedTextDocument, pasteFromClipboard, cutComposerSelection, copyComposerSelection, selectAllComposer, clearComposer,
    manualRefs, setManualRefs, refPickerOpen, setRefPickerOpen, permissionTier, currentTierMeta: getAssistantTierMeta(permissionTier), selectPermissionTier,
    mediaPickerOpen, setMediaPickerOpen, toggleMediaPicker, attachTab, setAttachTab, threadsPopoverOpen, setThreadsPopoverOpen,
    renamingThreadId: threadApi.renamingThreadId, setRenamingThreadId: threadApi.setRenamingThreadId, renameDraft: threadApi.renameDraft, setRenameDraft: threadApi.setRenameDraft,
    renameComposingRef: threadApi.renameComposingRef, pinnedThreadIds: threadApi.pinnedThreadIds, togglePinThread: threadApi.togglePinThread, commitRenameThread: threadApi.commitRenameThread, deleteThreadById: threadApi.deleteThreadById,
    hudOpen, setHudOpen, hudExpanded, setHudExpanded, tierPopoverOpen, setTierPopoverOpen, modelPopoverOpen, setModelPopoverOpen,
    selectableModelGroups, modelClassMap, activeModelDisplay, switchingModel, selectAssistantModel, openModelSettings,
    legacyMode, loading, busy, ctxMenu, setCtxMenu, ctxPos, ctxMenuRef, composerRef, scrollRef, atBottom, composingRef,
    selectedNodeUid, selectedNodeLabel, contextRefs, activeRunView: server.activeRunView, pendingProposalCount, lastFailedPrompt,
    sessionMetrics, goalHistory, changeHistory, handleScroll, scrollToBottom, send, stop,
    newThread: threadApi.newThread, switchThread: threadApi.switchThread, addRef, copyToClipboard, quoteIntoComposer, followUpIntoComposer,
    handleOpenUiAction, openDrawerContextMenu, actions, annotations,
    ideContextAttached, setIdeContextAttached,
  };
}
