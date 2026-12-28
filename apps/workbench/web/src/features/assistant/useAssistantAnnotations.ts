/**
 * U06 assistant —— 会话标注草稿订阅、快照回溯、再次引用与消息选段捕获 Hook。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type RefObject } from "react";
import type { AssistantImageAttachment, AssistantMessage, DaemonTransport } from "../../api/transport.ts";
import type { InteractionStore } from "../../store/interaction-store.ts";
import type { ServerTruthState } from "../../store/server-truth.ts";
import {
  buildSafeTextSpan,
  detectBrokenRefMentions,
  findDraftCropOnlyConflicts,
  SelectionDraftController,
  sha256HexSync,
  type LocateResult,
  type SelectionImagePayload,
  type SelectionRef,
  type SelectionScope,
} from "../annotations/index.ts";
import { extractMessageMarkdown, markdownToPlainText } from "./assistant-formatters.ts";

export interface UseAssistantAnnotationsOptions {
  transport: DaemonTransport;
  server: ServerTruthState;
  interactionStore: InteractionStore;
  threadId: string | null;
  input: string;
  attachments: AssistantImageAttachment[];
  draftController?: SelectionDraftController;
  annotationScope?: SelectionScope;
  onRevealSelection?: (item: SelectionRef) => Promise<LocateResult> | LocateResult;
  scrollRef: RefObject<HTMLDivElement>;
  L: (zh: string, en: string) => string;
}

export function useAssistantAnnotations(opts: UseAssistantAnnotationsOptions) {
  const { transport, server, interactionStore, threadId, input, attachments, scrollRef, L } = opts;
  const fallbackControllerRef = useRef<SelectionDraftController | null>(null);
  if (!opts.draftController && !fallbackControllerRef.current) {
    fallbackControllerRef.current = new SelectionDraftController();
  }
  const draftCtrl = opts.draftController ?? fallbackControllerRef.current!;

  const effectiveScope: SelectionScope = useMemo(
    () =>
      opts.annotationScope ?? {
        workspaceId: server.connection.baseUrl || "default",
        graphId: server.topology?.id ?? "__unbound__",
        branchId: server.activeBranchId || "main",
        threadId: threadId ?? "__unbound__",
      },
    [opts.annotationScope, server.activeBranchId, server.connection.baseUrl, server.topology?.id, threadId],
  );

  const [draftTick, setDraftTick] = useState(0);
  useEffect(() => draftCtrl.subscribe(() => setDraftTick((t) => t + 1)), [draftCtrl]);

  const annotationDraft = useMemo(
    () => draftCtrl.getDraft(effectiveScope),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [draftCtrl, effectiveScope, draftTick],
  );

  const [richAnnotationsSupported, setRichAnnotationsSupported] = useState(true);
  useEffect(() => {
    let alive = true;
    void transport
      .rpc<string[]>("system.list_methods")
      .then((methods) => {
        if (!alive || !Array.isArray(methods)) return;
        setRichAnnotationsSupported(methods.includes("assistant.get_selection_image"));
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [transport]);

  useEffect(() => {
    if (effectiveScope.graphId !== "__unbound__" && effectiveScope.threadId !== "__unbound__") {
      draftCtrl.adoptUnboundDraft(effectiveScope);
    }
  }, [draftCtrl, effectiveScope]);

  const [msgSelectionCandidate, setMsgSelectionCandidate] = useState<{
    messageId: string;
    role: "user" | "assistant";
    fullText: string;
    exact: string;
    from: number;
    to: number;
    x: number;
    y: number;
  } | null>(null);
  const pendingHighlightRangeRef = useRef<Range | null>(null);

  // 保持划词/框选高亮在 SelectionPopover 聚焦输入框后依然清晰可见（CSS Custom Highlight API，零 DOM 篡改）。
  useEffect(() => {
    const cssObj = (globalThis as {
      CSS?: { highlights?: { set(name: string, h: unknown): void; delete(name: string): boolean } };
      Highlight?: new (...ranges: Range[]) => unknown;
    }).CSS;
    const HighlightCtor = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
    if (!cssObj?.highlights || !HighlightCtor) return;
    if (msgSelectionCandidate && pendingHighlightRangeRef.current) {
      try {
        cssObj.highlights.set("calcite-pending-selection", new HighlightCtor(pendingHighlightRangeRef.current));
      } catch {
        cssObj.highlights.delete("calcite-pending-selection");
      }
    } else {
      pendingHighlightRangeRef.current = null;
      cssObj.highlights.delete("calcite-pending-selection");
    }
    return () => {
      cssObj.highlights?.delete("calcite-pending-selection");
    };
  }, [msgSelectionCandidate]);

  const [snapshotModalState, setSnapshotModalState] = useState<{
    items: SelectionRef[];
    activeItemId?: string;
    compareMode?: boolean;
    historySource?: { graphId: string; threadId: string; messageId: string };
    draftBlobs?: Record<string, string>;
  } | null>(null);

  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);

  const annotationBudget = useMemo(
    () => (annotationDraft.items.length > 0 ? draftCtrl.estimateBudget(effectiveScope, input) : undefined),
    [annotationDraft.items.length, draftCtrl, effectiveScope, input],
  );

  const brokenOrdinals = useMemo(
    () => (annotationDraft.items.length > 0 ? detectBrokenRefMentions(input, annotationDraft.items) : []),
    [annotationDraft.items, input],
  );

  const cropOnlyConflicts = useMemo(
    () =>
      annotationDraft.items.length > 0
        ? findDraftCropOnlyConflicts(annotationDraft.items, attachments.map((a) => a.uri))
        : [],
    [annotationDraft.items, attachments],
  );

  const handleRequoteItem = useCallback(
    async (
      item: SelectionRef,
      historySource?: { graphId: string; threadId: string; messageId: string },
    ): Promise<void> => {
      try {
        const blobs: Record<string, string> = {};
        if (historySource) {
          for (const ev of item.snapshot.images) {
            const payload = await transport.rpc<SelectionImagePayload>("assistant.get_selection_image", {
              graphId: historySource.graphId,
              threadId: historySource.threadId,
              messageId: historySource.messageId,
              digest: ev.digest,
            });
            blobs[ev.digest] = payload.base64;
          }
        } else {
          for (const ev of item.snapshot.images) {
            const b64 = annotationDraft.blobs[ev.digest];
            if (b64) blobs[ev.digest] = b64;
          }
        }
        draftCtrl.add(effectiveScope, {
          origin: item.origin,
          revision: item.revision,
          target: item.target,
          snapshot: item.snapshot,
          ...(item.assetIsolation ? { assetIsolation: item.assetIsolation } : {}),
          ...(item.instruction ? { instruction: item.instruction } : {}),
          blobs,
        });
        interactionStore.notify(L(`已再次引用「${item.snapshot.label}」到当前草稿`, `Re-quoted "${item.snapshot.label}" into draft`), "success");
      } catch (err) {
        interactionStore.notify(L(`再次引用失败：${(err as Error).message}`, `Failed to re-quote: ${(err as Error).message}`), "error");
      }
    },
    [L, annotationDraft.blobs, draftCtrl, effectiveScope, interactionStore, transport],
  );

  const handleRevealItem = useCallback(
    async (item: SelectionRef): Promise<LocateResult> => {
      if (item.origin.kind === "message") {
        const targetId = item.origin.messageId;
        const el = scrollRef.current?.querySelector(`[data-message-id="${targetId}"]`) as HTMLElement | null;
        if (el) {
          el.scrollIntoView({ behavior: "smooth", block: "center" });
          setHighlightedMessageId(targetId);
          setTimeout(() => setHighlightedMessageId((cur) => (cur === targetId ? null : cur)), 2400);
          return "exact";
        }
        return "snapshotOnly";
      }
      if (opts.onRevealSelection) {
        return opts.onRevealSelection(item);
      }
      return "snapshotOnly";
    },
    [opts, scrollRef],
  );

  const handleMessageMouseUp = useCallback((event: ReactMouseEvent<HTMLElement>, message: AssistantMessage): void => {
    if (typeof window === "undefined") return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return;
    const exact = sel.toString();
    if (!exact.trim()) return;
    const anchorEl = sel.anchorNode instanceof HTMLElement ? sel.anchorNode : sel.anchorNode?.parentElement;
    const focusEl = sel.focusNode instanceof HTMLElement ? sel.focusNode : sel.focusNode?.parentElement;
    if (
      !anchorEl ||
      !focusEl ||
      !event.currentTarget.contains(anchorEl) ||
      !event.currentTarget.contains(focusEl) ||
      anchorEl.closest("button, details.assistant-thinking, details.assistant-tool-wave")
    ) {
      return;
    }
    const fullText = message.role === "assistant" ? markdownToPlainText(extractMessageMarkdown(message)) : message.content;
    const idx = fullText.indexOf(exact);
    try {
      pendingHighlightRangeRef.current = sel.rangeCount > 0 ? sel.getRangeAt(0).cloneRange() : null;
    } catch {
      pendingHighlightRangeRef.current = null;
    }
    setMsgSelectionCandidate({
      messageId: message.id,
      role: message.role,
      fullText: idx >= 0 ? fullText : exact,
      exact,
      from: idx >= 0 ? idx : 0,
      to: idx >= 0 ? idx + exact.length : exact.length,
      x: event.clientX + 8,
      y: event.clientY + 10,
    });
  }, []);

  const addMessageExcerptSelection = useCallback(
    (msg: { messageId: string; role: "user" | "assistant"; plainText: string; markdown: string; selectedText?: string }) => {
      const full = msg.plainText || msg.markdown;
      const exact = msg.selectedText || full;
      const idx = full.indexOf(exact);
      const span = buildSafeTextSpan(idx >= 0 ? full : exact, idx >= 0 ? idx : 0, idx >= 0 ? idx + exact.length : exact.length);
      if (!span) return;
      draftCtrl.add(effectiveScope, {
        origin: { kind: "message", messageId: msg.messageId },
        revision: sha256HexSync(full),
        target: { kind: "text", representation: "visible", span },
        snapshot: {
          label: msg.role === "assistant" ? L("助手回答", "Assistant Reply") : L("历史提问", "Previous Question"),
          excerpt: span.exact,
          images: [],
        },
      });
      interactionStore.notify(L("已将该段加入会话标注草稿", "Added excerpt to selection draft"), "success");
    },
    [L, draftCtrl, effectiveScope, interactionStore],
  );

  return {
    draftCtrl,
    effectiveScope,
    annotationDraft,
    richAnnotationsSupported,
    annotationBudget,
    brokenOrdinals,
    cropOnlyConflicts,
    msgSelectionCandidate,
    setMsgSelectionCandidate,
    snapshotModalState,
    setSnapshotModalState,
    highlightedMessageId,
    handleRequoteItem,
    handleRevealItem,
    handleMessageMouseUp,
    addMessageExcerptSelection,
  };
}
