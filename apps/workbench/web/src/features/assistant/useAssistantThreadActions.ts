/**
 * U06 assistant —— 线程管理与 SSE 流式事件订阅 Hook。
 */
import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { isMethodNotFoundError } from "../../api/daemon-client.ts";
import {
  isAssistantMutationTool,
  type AssistantMessage,
  type AssistantPart,
  type AssistantStreamEvent,
  type AssistantThreadSummary,
  type AssistantToolTrace,
  type DaemonTransport,
  type RunSubscription,
} from "../../api/transport.ts";
import type { useConfirmDialog } from "../../components/ConfirmAction.tsx";
import { pickLocale, readLocale, type LocaleId } from "../../lib/i18n.ts";
import type { InteractionStore } from "../../store/interaction-store.ts";
import { editorBufferStore } from "../workbench-dock/editor-buffer-store.ts";
import { EMPTY_LIVE, type LiveTurn } from "./assistant-formatters.ts";

export interface UseAssistantThreadActionsOptions {
  graphId: string | null;
  threadId: string | null;
  setThreadId: Dispatch<SetStateAction<string | null>>;
  threadRef: MutableRefObject<string | null>;
  threads: AssistantThreadSummary[];
  setThreads: Dispatch<SetStateAction<AssistantThreadSummary[]>>;
  legacyMode: boolean;
  setLegacyMode: Dispatch<SetStateAction<boolean>>;
  setMessages: Dispatch<SetStateAction<AssistantMessage[]>>;
  setLive: Dispatch<SetStateAction<LiveTurn>>;
  setLoading: Dispatch<SetStateAction<boolean>>;
  busy: boolean;
  setBusy: Dispatch<SetStateAction<boolean>>;
  streaming: boolean;
  transport: DaemonTransport;
  interactionStore: InteractionStore;
  confirmDialog: ReturnType<typeof useConfirmDialog>;
  onRefreshRef: MutableRefObject<() => Promise<void>>;
  resetProposalState: () => void;
  requestedThreadId?: string | null;
  onRequestedThreadConsumed?: () => void;
  locale: LocaleId;
  L: (zh: string, en: string) => string;
}

export function useAssistantThreadActions(opts: UseAssistantThreadActionsOptions) {
  const {
    graphId,
    threadId,
    setThreadId,
    threadRef,
    threads,
    setThreads,
    legacyMode,
    setLegacyMode,
    setMessages,
    setLive,
    setLoading,
    busy,
    setBusy,
    streaming,
    transport,
    interactionStore,
    confirmDialog,
    onRefreshRef,
    resetProposalState,
    locale,
    L,
  } = opts;

  const [renamingThreadId, setRenamingThreadId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const renameComposingRef = useRef(false);
  const [pinnedThreadIds, setPinnedThreadIds] = useState<string[]>(() => {
    try {
      const raw = typeof window !== "undefined" ? window.localStorage.getItem("calcite.assistantPinnedThreads.v1") : null;
      const parsed = raw ? (JSON.parse(raw) as unknown) : [];
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
  });
  const subRef = useRef<RunSubscription | null>(null);
  const toolCallNamesRef = useRef<Map<string, string>>(new Map());
  const latestGraphIdRef = useRef<string | null>(graphId);
  latestGraphIdRef.current = graphId;

  const loadThread = useCallback(
    async (id: string): Promise<void> => {
      const targetGraphId = graphId;
      try {
        const detail = await transport.rpc<{ messages: AssistantMessage[] }>("assistant.get_thread", { graphId: targetGraphId, threadId: id });
        if (latestGraphIdRef.current !== targetGraphId || threadRef.current !== id) return;
        setMessages(detail.messages ?? []);
        setLive(EMPTY_LIVE);
        setLegacyMode(false);
      } catch (err) {
        if (latestGraphIdRef.current !== targetGraphId) return;
        if (isMethodNotFoundError(err)) {
          setLegacyMode(true);
          setMessages([]);
          return;
        }
        interactionStore.notify(L(`加载助手会话失败：${(err as Error).message}`, `Failed to load thread: ${(err as Error).message}`), "error");
      }
    },
    [L, graphId, interactionStore, setLegacyMode, setLive, setMessages, threadRef, transport],
  );

  const bootstrapThreads = useCallback(async (): Promise<void> => {
    const targetGraphId = graphId;
    if (!targetGraphId) return;
    setLoading(true);
    try {
      let list = await transport.rpc<AssistantThreadSummary[]>("assistant.list_threads", { graphId: targetGraphId });
      if (latestGraphIdRef.current !== targetGraphId) return;
      if (!Array.isArray(list)) list = [];
      if (list.length === 0) {
        const created = await transport.rpc<AssistantThreadSummary>("assistant.create_thread", { graphId: targetGraphId });
        if (latestGraphIdRef.current !== targetGraphId) return;
        list = [created];
      }
      setThreads(list);
      setLegacyMode(false);
      const active = threadRef.current && list.some((t) => t.threadId === threadRef.current) ? threadRef.current : list[0]!.threadId;
      threadRef.current = active;
      setThreadId(active);
      await loadThread(active);
    } catch (err) {
      if (latestGraphIdRef.current !== targetGraphId) return;
      if (isMethodNotFoundError(err)) {
        setLegacyMode(true);
        setThreads([]);
        setThreadId(null);
        setMessages([]);
        return;
      }
      interactionStore.notify(L(`助手初始化失败：${(err as Error).message}`, `Assistant init failed: ${(err as Error).message}`), "error");
    } finally {
      if (latestGraphIdRef.current === targetGraphId) setLoading(false);
    }
  }, [L, graphId, interactionStore, loadThread, setLegacyMode, setLoading, setMessages, setThreadId, setThreads, threadRef, transport]);

  useEffect(() => {
    subRef.current?.close();
    subRef.current = null;
    toolCallNamesRef.current.clear();
    if (!threadId || legacyMode) return;
    const subscription = transport.subscribeAssistant(
      threadId,
      (event: AssistantStreamEvent) => {
        if (event.threadId !== threadRef.current) return;
        if (event.type === "assistant_turn_done") {
          toolCallNamesRef.current.clear();
          if (event.message) {
            const message = event.message;
            setMessages((cur) => (cur.some((item) => item.id === message.id) ? cur : [...cur, message]));
          }
          setLive(EMPTY_LIVE);
          return;
        }
        if (event.type === "assistant_turn_error") {
          toolCallNamesRef.current.clear();
          setLive((prev) => ({
            ...prev,
            streaming: false,
            turnId: null,
            error: event.error ?? (typeof event.message === "string" ? event.message : undefined) ?? L("助手生成失败", "Assistant generation failed"),
            domainCode: event.domainCode,
          }));
          return;
        }
        if (event.type === "assistant_tool_start" && event.callId && event.tool) toolCallNamesRef.current.set(event.callId, event.tool);
        if (event.type === "assistant_tool_end") {
          const endedTool = event.tool ?? (event.callId ? toolCallNamesRef.current.get(event.callId) : undefined);
          if (!event.isError && (isAssistantMutationTool(endedTool) || endedTool === "governance_organize" || endedTool === "governance_start")) {
            void onRefreshRef.current();
          } else if (!event.isError && (endedTool === "spawn_subagent" || endedTool === "launch_agent_team")) {
            editorBufferStore.notifyFilesChanged();
          } else if (!event.isError && endedTool === "manage_cli_tool_kit" && typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("calcite:mcp-changed"));
          }
        }
        setLive((prev) => {
          switch (event.type) {
            case "assistant_text_delta": {
              const d = event.delta ?? "";
              const parts = [...prev.parts];
              const last = parts[parts.length - 1];
              if (last && last.type === "text") parts[parts.length - 1] = { ...last, text: last.text + d };
              else parts.push({ type: "text", text: d });
              return { ...prev, streaming: true, turnId: event.turnId, content: prev.content + d, parts };
            }
            case "assistant_thinking_delta": {
              const d = event.delta ?? "";
              const parts = [...prev.parts];
              const last = parts[parts.length - 1];
              if (last && last.type === "thinking") parts[parts.length - 1] = { ...last, text: last.text + d };
              else parts.push({ type: "thinking", text: d });
              return { ...prev, streaming: true, turnId: event.turnId, thinking: prev.thinking + d, parts };
            }
            case "assistant_tool_start": {
              const tool: AssistantToolTrace = {
                callId: event.callId ?? `call-${event.turnId}-${prev.tools.length + 1}`,
                tool: event.tool ?? "tool",
                args: event.args,
                startedAt: Date.now(),
              };
              const parts = [...prev.parts, { type: "tool", callId: tool.callId, tool: tool.tool, summary: pickLocale(readLocale(), "运行中…", "Running…"), startedAt: tool.startedAt } as AssistantPart];
              return { ...prev, streaming: true, turnId: event.turnId, tools: [...prev.tools, tool], parts };
            }
            case "assistant_tool_end":
              return {
                ...prev,
                tools: prev.tools.map((t) => (t.callId === event.callId ? { ...t, summary: event.summary, isError: event.isError, finishedAt: Date.now() } : t)),
                parts: prev.parts.map((p) => (p.type === "tool" && p.callId === event.callId ? { ...p, summary: event.summary ?? p.summary, isError: event.isError, endedAt: Date.now() } : p)),
              };
            case "assistant_clarification":
              return { ...prev, turnId: event.turnId, clarification: { question: event.question ?? "", options: event.options ?? [], ...(event.allowFreeText !== undefined ? { allowFreeText: event.allowFreeText } : {}) } };
            case "assistant_proposal_ready":
              return { ...prev, turnId: event.turnId, proposal: event.proposal };
            default:
              return prev;
          }
        });
      },
      {
        onConnectionHealth: (health) => {
          if (health === "auth_failed") interactionStore.notify(L("助手频道鉴权失败：请更新 Daemon Token", "Assistant channel auth failed: update Daemon token"), "warn");
        },
      },
    );
    subRef.current = subscription;
    return () => {
      subscription.close();
      subRef.current = null;
    };
  }, [L, threadId, legacyMode, transport, interactionStore, onRefreshRef, setLive, setMessages, threadRef]);

  const newThread = useCallback(async (): Promise<void> => {
    if (!graphId) return;
    try {
      const created = await transport.rpc<AssistantThreadSummary>("assistant.create_thread", { graphId, title: L("新的对话", "New Assistant Thread") });
      setThreads((cur) => [created, ...cur]);
      threadRef.current = created.threadId;
      setThreadId(created.threadId);
      setMessages([]);
      setLive(EMPTY_LIVE);
    } catch (err) {
      if (isMethodNotFoundError(err)) setLegacyMode(true);
      else interactionStore.notify(L(`新建会话失败：${(err as Error).message}`, `Failed to create thread: ${(err as Error).message}`), "error");
    }
  }, [L, graphId, interactionStore, setLegacyMode, setLive, setMessages, setThreadId, setThreads, threadRef, transport]);

  const switchThread = useCallback(
    async (id: string): Promise<void> => {
      threadRef.current = id;
      setThreadId(id);
      setMessages([]);
      setLive(EMPTY_LIVE);
      await loadThread(id);
    },
    [loadThread, setLive, setMessages, setThreadId, threadRef],
  );

  useEffect(() => {
    const requested = String(opts.requestedThreadId ?? "").trim();
    if (!requested) return;
    threadRef.current = requested;
    setThreadId(requested);
    setMessages([]);
    setLive(EMPTY_LIVE);
    void loadThread(requested);
    opts.onRequestedThreadConsumed?.();
  }, [opts.requestedThreadId, loadThread, setLive, setMessages, setThreadId, threadRef]);

  const togglePinThread = useCallback((targetThreadId: string): void => {
    setPinnedThreadIds((prev) => {
      const next = prev.includes(targetThreadId) ? prev.filter((id) => id !== targetThreadId) : [targetThreadId, ...prev];
      try {
        window.localStorage.setItem("calcite.assistantPinnedThreads.v1", JSON.stringify(next));
      } catch (err) {
        console.debug("[assistant] persist pinned threads failed:", err);
      }
      return next;
    });
  }, []);

  const commitRenameThread = useCallback(
    async (targetThreadId: string): Promise<void> => {
      const nextTitle = renameDraft.replace(/\s+/g, " ").trim();
      setRenamingThreadId(null);
      if (!nextTitle) return;
      const existing = threads.find((t) => t.threadId === targetThreadId);
      if (existing && existing.title.trim() === nextTitle) return;
      setThreads((prev) => prev.map((t) => (t.threadId === targetThreadId ? { ...t, title: nextTitle } : t)));
      try {
        const updated = await transport.rpc<AssistantThreadSummary>("assistant.rename_thread", { ...(graphId ? { graphId } : {}), threadId: targetThreadId, title: nextTitle });
        if (updated?.threadId) setThreads((prev) => prev.map((t) => (t.threadId === updated.threadId ? { ...t, title: updated.title, updatedAt: updated.updatedAt } : t)));
      } catch (err) {
        if (isMethodNotFoundError(err)) interactionStore.notify(L("已仅在当前页面重命名（重启 Daemon 后可持久化）", "Renamed locally (restart Daemon to persist)"), "info");
        else {
          if (existing) setThreads((prev) => prev.map((t) => (t.threadId === targetThreadId ? existing : t)));
          interactionStore.notify(L(`重命名会话失败：${(err as Error).message}`, `Failed to rename thread: ${(err as Error).message}`), "error");
        }
      }
    },
    [L, graphId, interactionStore, renameDraft, setThreads, threads, transport],
  );

  const deleteThreadById = useCallback(
    (targetThreadId: string): void => {
      if (!targetThreadId || busy || streaming) return;
      const targetThread = threads.find((item) => item.threadId === targetThreadId);
      const rawTitle = (targetThread?.title ?? "").trim();
      const displayTitle = locale === "en-US" && (!rawTitle || rawTitle === "新助手会话" || rawTitle === "新的对话") ? "New Assistant Thread" : rawTitle;
      confirmDialog.ask({
        title: L("删除该对话？", "Delete Thread?"),
        message: L("将永久删除该 AI 助手对话记录。", "This AI Assistant conversation will be permanently deleted."),
        detail: displayTitle ? L(`对话：${displayTitle}`, `Thread: ${displayTitle}`) : undefined,
        confirmLabel: L("确认删除", "Delete"),
        tone: "danger",
        onConfirm: async () => {
          setBusy(true);
          try {
            await transport.rpc("assistant.delete_thread", { ...(graphId ? { graphId } : {}), threadId: targetThreadId });
            const remaining = threads.filter((item) => item.threadId !== targetThreadId);
            setThreads(remaining);
            setPinnedThreadIds((prev) => prev.filter((id) => id !== targetThreadId));
            if (threadId === targetThreadId) {
              setMessages([]);
              setLive(EMPTY_LIVE);
              resetProposalState();
              if (remaining.length > 0) {
                const nextId = remaining[0]!.threadId;
                threadRef.current = nextId;
                setThreadId(nextId);
                await loadThread(nextId);
              } else {
                threadRef.current = null;
                setThreadId(null);
              }
            }
            interactionStore.notify(L("已删除对话", "Thread deleted"), "success");
          } catch (err) {
            if (isMethodNotFoundError(err)) interactionStore.notify(L("当前 Daemon 版本不支持删除会话，请升级后重试", "This Daemon version does not support deleting threads"), "warn");
            else interactionStore.notify(L(`删除对话失败：${(err as Error).message}`, `Failed to delete thread: ${(err as Error).message}`), "error");
          } finally {
            setBusy(false);
          }
        },
      });
    },
    [L, busy, confirmDialog, graphId, interactionStore, loadThread, locale, resetProposalState, setBusy, setLive, setMessages, setThreadId, setThreads, streaming, threadId, threadRef, threads, transport],
  );

  return {
    renamingThreadId,
    setRenamingThreadId,
    renameDraft,
    setRenameDraft,
    renameComposingRef,
    pinnedThreadIds,
    loadThread,
    bootstrapThreads,
    newThread,
    switchThread,
    togglePinThread,
    commitRenameThread,
    deleteThreadById,
  };
}
