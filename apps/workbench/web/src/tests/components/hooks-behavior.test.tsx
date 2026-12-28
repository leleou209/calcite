import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useWorkbenchModalsAndHotkeys } from "../../shell/useWorkbenchModalsAndHotkeys.ts";
import { useCanvasShortcuts } from "../../units/canvas/interaction/canvas-shortcuts.ts";
import type { FlowCanvasCtx } from "../../units/canvas/view/canvas-ctx-type.ts";
import { useAssistantDrawer } from "../../features/assistant/useAssistantDrawer.ts";
import { useDaemonSync, type DaemonSyncSharedRefs } from "../../shell/useDaemonSync.ts";
import type { AssistantStreamEvent, DaemonTransport, RunSubscription } from "../../api/transport.ts";
import { InteractionStore } from "../../store/interaction-store.ts";
import { ServerTruthStore } from "../../store/server-truth.ts";
import { interaction, layoutStore, serverTruth } from "../../store/index.ts";
import { SelectionDraftController } from "../../lib/conversation-annotations.ts";
import type { Topology } from "../../types.ts";

function makeTopology(id: string, name = "Test Graph"): Topology {
  return {
    schemaVersion: 2,
    id,
    name,
    profileTags: [],
    version: 1,
    maxLoopCount: 3,
    blackboard: {},
    nodes: {
      n_task: {
        uid: "n_task",
        primitive: "source",
        lifecycle: "active",
        execMode: "active",
        overrides: { label: "任务输入" },
      },
    },
    edges: {},
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  serverTruth.reset();
  interaction.reset();
});

describe("useWorkbenchModalsAndHotkeys & useCanvasShortcuts (Ctrl+J, Ctrl+K, Escape, IME guard)", () => {
  it("handles Ctrl+J, Ctrl+I, Escape (modelNotice) and blocks shortcuts when IME isComposing or input focused", () => {
    const toggleAssistant = vi.fn();
    const toggleLeftSidebar = vi.fn();
    const setConsoleToggleNonce = vi.fn();
    const setModelNotice = vi.fn();
    const saveSnapshot = vi.fn(async () => undefined);
    const transport: DaemonTransport = {
      mode: "demo",
      rpc: vi.fn(async () => [] as unknown as never),
      subscribeRun: vi.fn(() => ({ close: vi.fn() })),
      subscribeGraph: vi.fn(() => ({ close: vi.fn() })),
      subscribeAssistant: vi.fn(() => ({ close: vi.fn() })),
    };

    const { unmount } = renderHook(() =>
      useWorkbenchModalsAndHotkeys({
        localeRef: { current: "zh-CN" },
        transportRef: { current: transport },
        transportMode: "demo",
        booting: false,
        reloadingWorkspace: false,
        connectionConnected: true,
        workspaceGraphsLength: 1,
        section: "studio",
        subpage: "canvas",
        activeGraphId: "g1",
        activeProjectId: "p1",
        activeWorkspaceDir: "/tmp/ws",
        paletteCollapsed: false,
        inspectorCollapsed: false,
        activeBranchId: "main",
        modelNotice: { message: "MODEL_NOT_CONFIGURED" },
        setModelNotice,
        annotationController: new SelectionDraftController(),
        toggleAssistant,
        toggleLeftSidebar,
        setTabState: vi.fn(),
        setConsoleToggleNonce,
        setEditorExternal: vi.fn(),
        setEditorOpen: vi.fn(),
        setTerminalOpen: vi.fn(),
        openEditorFile: vi.fn(),
        openEditorForNode: vi.fn(),
        openInspector: vi.fn(),
        setAssistantRequestedThreadId: vi.fn(),
        setInspectorOpen: vi.fn(),
        setAssistantOpen: vi.fn(),
        openTriggersTab: vi.fn(),
        openAppSpecialistsTab: vi.fn(),
        saveSnapshot,
        refreshGraphs: vi.fn(async () => undefined),
        saveSession: vi.fn(),
      }),
    );

    // Clear initial mount effect call on setModelNotice
    setModelNotice.mockClear();

    // 1) Ctrl+J toggles global bottom console
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "j", ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(setConsoleToggleNonce).toHaveBeenCalledTimes(1);

    // 2) Ctrl+I toggles AI assistant
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "i", ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(toggleAssistant).toHaveBeenCalledTimes(1);

    // 3) IME composing guard: Ctrl+J and Ctrl+I MUST NOT fire when isComposing=true
    const composingJ = new KeyboardEvent("keydown", { key: "j", ctrlKey: true, bubbles: true, cancelable: true });
    Object.defineProperty(composingJ, "isComposing", { value: true });
    const composingI = new KeyboardEvent("keydown", { key: "i", ctrlKey: true, bubbles: true, cancelable: true });
    Object.defineProperty(composingI, "isComposing", { value: true });
    act(() => {
      document.body.dispatchEvent(composingJ);
      document.body.dispatchEvent(composingI);
    });
    expect(setConsoleToggleNonce).toHaveBeenCalledTimes(1);
    expect(toggleAssistant).toHaveBeenCalledTimes(1);

    // 4) Focused input element yields shortcuts cleanly
    const inputEl = document.createElement("input");
    document.body.appendChild(inputEl);
    inputEl.focus();
    act(() => {
      inputEl.dispatchEvent(new KeyboardEvent("keydown", { key: "j", ctrlKey: true, bubbles: true, cancelable: true }));
      inputEl.dispatchEvent(new KeyboardEvent("keydown", { key: "i", ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(setConsoleToggleNonce).toHaveBeenCalledTimes(1);
    expect(toggleAssistant).toHaveBeenCalledTimes(1);
    inputEl.remove();

    // 5) Escape clears active modelNotice
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(setModelNotice).toHaveBeenCalledWith(null);

    // 6) Ctrl+S fires saveSnapshot on canvas, but yields inside .doc-surface or when already defaultPrevented
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(saveSnapshot).toHaveBeenCalledTimes(1);

    const docSurface = document.createElement("div");
    docSurface.className = "doc-surface";
    document.body.appendChild(docSurface);
    act(() => {
      docSurface.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(saveSnapshot).toHaveBeenCalledTimes(1);
    docSurface.remove();

    const preventedS = new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true });
    preventedS.preventDefault();
    act(() => {
      document.body.dispatchEvent(preventedS);
    });
    expect(saveSnapshot).toHaveBeenCalledTimes(1);

    unmount();

    // 7) Ctrl+S when isCanvasRoute=false (e.g. Markdown/Code editor tab with focus on document.body) MUST NOT trigger saveSnapshot or preventDefault
    const editorSaveSnapshot = vi.fn(async () => undefined);
    const { unmount: unmountNonCanvas } = renderHook(() =>
      useWorkbenchModalsAndHotkeys({
        localeRef: { current: "zh-CN" },
        transportRef: { current: transport },
        transportMode: "demo",
        booting: false,
        reloadingWorkspace: false,
        connectionConnected: true,
        isCanvasRoute: false,
        workspaceGraphsLength: 1,
        section: "components",
        subpage: "editor",
        activeGraphId: "g1",
        activeProjectId: "p1",
        activeWorkspaceDir: "/tmp/ws",
        paletteCollapsed: false,
        inspectorCollapsed: false,
        activeBranchId: "main",
        modelNotice: null,
        setModelNotice: vi.fn(),
        annotationController: new SelectionDraftController(),
        toggleAssistant: vi.fn(),
        toggleLeftSidebar: vi.fn(),
        setTabState: vi.fn(),
        setConsoleToggleNonce: vi.fn(),
        setEditorExternal: vi.fn(),
        setEditorOpen: vi.fn(),
        setTerminalOpen: vi.fn(),
        openEditorFile: vi.fn(),
        openEditorForNode: vi.fn(),
        openInspector: vi.fn(),
        setAssistantRequestedThreadId: vi.fn(),
        setInspectorOpen: vi.fn(),
        setAssistantOpen: vi.fn(),
        openTriggersTab: vi.fn(),
        openAppSpecialistsTab: vi.fn(),
        saveSnapshot: editorSaveSnapshot,
        refreshGraphs: vi.fn(async () => undefined),
        saveSession: vi.fn(),
      }),
    );
    const bodySaveEv = new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true });
    act(() => {
      document.body.dispatchEvent(bodySaveEv);
    });
    expect(editorSaveSnapshot).not.toHaveBeenCalled();
    expect(bodySaveEv.defaultPrevented).toBe(false);
    unmountNonCanvas();
  });

  it("useCanvasShortcuts intercepts Ctrl+K in capture phase, respects IME isComposing, and closes overlays on Escape", () => {
    const setCmdPaletteOpen = vi.fn();
    const setCmdPaletteSpawnPos = vi.fn();
    const setContextMenu = vi.fn();
    const setWireDropMenu = vi.fn();
    const setShortcutsOpen = vi.fn();
    const setLibraryOpen = vi.fn();
    const setChamberTestPopoverOpen = vi.fn();
    const topology = makeTopology("g_kbd");
    const store = new InteractionStore();

    const ctx = {
      editingDesignNodeUid: null,
      interactionStore: store,
      layoutStore,
      mode: "studio",
      prefabs: [],
      topology,
      transport: {
        mode: "demo",
        rpc: vi.fn(async () => ({})),
        subscribeRun: vi.fn(() => ({ close: vi.fn() })),
        subscribeGraph: vi.fn(() => ({ close: vi.fn() })),
        subscribeAssistant: vi.fn(() => ({ close: vi.fn() })),
      },
      zoomIn: vi.fn(),
      zoomOut: vi.fn(),
      propsRef: { current: {} },
      localeRef: { current: "zh-CN" },
      activeTopologyRef: { current: topology },
      chamberPathRef: { current: [] },
      mutateActiveChamberRef: { current: vi.fn() },
      clipboardRef: { current: null },
      toggleBypassSelectedRef: { current: vi.fn() },
      deleteNodesRef: { current: vi.fn() },
      deleteEdgeRef: { current: vi.fn() },
      onRefresh: vi.fn(async () => undefined),
      setSpacePanning: vi.fn(),
      setCmdPaletteSpawnPos,
      setCmdPaletteOpen,
      setShortcutsOpen,
      setContextMenu,
      setWireDropMenu,
      libraryOpen: false,
      setLibraryOpen,
      setQuickRunOpen: vi.fn(),
      fitCanvasViewRef: { current: vi.fn() },
      setChamberTestPopoverOpen,
      setEditingDesignNodeUid: vi.fn(),
      applyOpsRef: { current: vi.fn() },
      setMiddlePanning: vi.fn(),
    } as unknown as FlowCanvasCtx;

    const { unmount } = renderHook(() => useCanvasShortcuts(ctx));

    // Ctrl+K toggles command palette
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(setCmdPaletteOpen).toHaveBeenCalledTimes(1);

    // IME composing blocks Ctrl+K
    const imeK = new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true });
    Object.defineProperty(imeK, "isComposing", { value: true });
    act(() => {
      document.body.dispatchEvent(imeK);
    });
    expect(setCmdPaletteOpen).toHaveBeenCalledTimes(1);

    // Escape closes command palette & context menu
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(setCmdPaletteOpen).toHaveBeenCalledWith(false);
    expect(setContextMenu).toHaveBeenCalledWith(null);

    unmount();
  });
});

describe("useAssistantDrawer (layered Escape, SSE tool_end refresh, permission tier forwarding)", () => {
  function setupAssistantHook(initialOpen = true) {
    let streamHandler: ((event: AssistantStreamEvent) => void) | null = null;
    const rpcCalls: Array<{ method: string; params: unknown }> = [];

    const rpcMock = vi.fn(async (method: string, params?: unknown): Promise<unknown> => {
      rpcCalls.push({ method, params });
      if (method === "assistant.list_threads") {
        return [{ threadId: "th_1", graphId: "g_assist", title: "测试会话", createdAt: 1, updatedAt: 1, messageCount: 0 }];
      }
      if (method === "assistant.get_thread") {
        return { threadId: "th_1", graphId: "g_assist", title: "测试会话", createdAt: 1, updatedAt: 1, messageCount: 0, messages: [] };
      }
      if (method === "assistant.send_message") {
        return { turnId: "turn_1", threadId: "th_1" };
      }
      if (method === "system.info") {
        return { methods: ["assistant.list_threads", "assistant.send_message"], defaultModel: { providerId: "openai", modelId: "gpt-4o" } };
      }
      return [];
    });
    const transport: DaemonTransport = {
      mode: "live",
      rpc: <T = unknown>(method: string, params?: unknown): Promise<T> => rpcMock(method, params) as Promise<T>,
      subscribeRun: vi.fn(() => ({ close: vi.fn() })),
      subscribeGraph: vi.fn(() => ({ close: vi.fn() })),
      subscribeAssistant: vi.fn((_threadId: string, onEvent: (e: AssistantStreamEvent) => void): RunSubscription => {
        streamHandler = onEvent;
        return { close: vi.fn() };
      }),
    };

    const serverStore = new ServerTruthStore();
    const topology = makeTopology("g_assist", "Assistant Test Graph");
    serverStore.loadGraph({ graph: topology });
    const interactionStore = new InteractionStore();
    const onRefresh = vi.fn(async () => undefined);
    const onClose = vi.fn();
    const serverSnap = serverStore.getSnapshot();

    const hook = renderHook(
      ({ open }: { open: boolean }) =>
        useAssistantDrawer({
          open,
          server: serverSnap,
          topology,
          transport,
          interactionStore,
          onRefresh,
          onClose,
        }),
      { initialProps: { open: initialOpen } },
    );

    return {
      hook,
      rpcCalls,
      onRefresh,
      onClose,
      emitEvent: (ev: AssistantStreamEvent) => {
        if (!streamHandler) throw new Error("SSE assistant handler not subscribed yet");
        streamHandler(ev);
      },
    };
  }

  it("consumes first Escape on open modelPopover without closing drawer, then closes drawer on second Escape", async () => {
    const { hook, onClose } = setupAssistantHook();

    await waitFor(() => {
      expect(hook.result.current.threadId).toBe("th_1");
    });

    // Open inner model popover
    act(() => {
      hook.result.current.setModelPopoverOpen(true);
    });
    expect(hook.result.current.modelPopoverOpen).toBe(true);

    // First Escape closes popover ONLY; onClose must NOT be called
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(hook.result.current.modelPopoverOpen).toBe(false);
    expect(onClose).not.toHaveBeenCalled();

    // Second Escape now closes the drawer
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("triggers canvas onRefresh on SSE assistant_tool_end ONLY for successful write/mutation tools", async () => {
    const { hook, onRefresh, emitEvent } = setupAssistantHook();

    await waitFor(() => {
      expect(hook.result.current.threadId).toBe("th_1");
    });

    // 1) Read-only tool -> NO refresh
    act(() => {
      emitEvent({ type: "assistant_tool_start", threadId: "th_1", turnId: "t1", callId: "c_read", tool: "inspect_run_view" });
      emitEvent({ type: "assistant_tool_end", threadId: "th_1", turnId: "t1", callId: "c_read", tool: "inspect_run_view", isError: false });
    });
    expect(onRefresh).not.toHaveBeenCalled();

    // 2) Failed write tool -> NO refresh
    act(() => {
      emitEvent({ type: "assistant_tool_start", threadId: "th_1", turnId: "t1", callId: "c_fail", tool: "arrange_layout" });
      emitEvent({ type: "assistant_tool_end", threadId: "th_1", turnId: "t1", callId: "c_fail", tool: "arrange_layout", isError: true });
    });
    expect(onRefresh).not.toHaveBeenCalled();

    // 3) Successful write tool (resolved via callId map when tool omitted on end event) -> REFRESH triggered!
    act(() => {
      emitEvent({ type: "assistant_tool_start", threadId: "th_1", turnId: "t1", callId: "c_write", tool: "arrange_layout" });
      emitEvent({ type: "assistant_tool_end", threadId: "th_1", turnId: "t1", callId: "c_write", isError: false });
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("forwards selected permissionTier in assistant.send_message RPC payload", async () => {
    const { hook, rpcCalls } = setupAssistantHook();

    await waitFor(() => {
      expect(hook.result.current.threadId).toBe("th_1");
    });

    act(() => {
      hook.result.current.selectPermissionTier("autonomous");
    });
    expect(hook.result.current.permissionTier).toBe("autonomous");

    await act(async () => {
      await hook.result.current.send("请帮我整理画布布局");
    });

    const sendCall = rpcCalls.find((c) => c.method === "assistant.send_message");
    expect(sendCall).toBeDefined();
    expect((sendCall?.params as { permissionTier?: string }).permissionTier).toBe("autonomous");
  });

  it("does NOT intercept Escape when open=false, yields to external [role='dialog'], and cancels renamingThreadId before closing threadsPopoverOpen", async () => {
    const { hook, onClose } = setupAssistantHook(false);

    await waitFor(() => {
      expect(hook.result.current.threadId).toBe("th_1");
    });

    // 1) Hidden keep-alive drawer (open=false): Escape must NOT be intercepted or call onClose
    const hiddenEv = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => {
      window.dispatchEvent(hiddenEv);
    });
    expect(hiddenEv.defaultPrevented).toBe(false);
    expect(onClose).not.toHaveBeenCalled();

    // 2) Open drawer with external [role="dialog"] mounted: yields without closing or preventing default
    hook.rerender({ open: true });
    const extDialog = document.createElement("div");
    extDialog.setAttribute("role", "dialog");
    document.body.appendChild(extDialog);
    try {
      const dialogEv = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      act(() => {
        window.dispatchEvent(dialogEv);
      });
      expect(dialogEv.defaultPrevented).toBe(false);
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      extDialog.remove();
    }

    // 3) Rename active inside threadsPopoverOpen: Escape cancels rename first, keeping threadsPopoverOpen open
    act(() => {
      hook.result.current.setThreadsPopoverOpen(true);
      hook.result.current.setRenamingThreadId("th_1");
    });
    expect(hook.result.current.threadsPopoverOpen).toBe(true);
    expect(hook.result.current.renamingThreadId).toBe("th_1");

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(hook.result.current.renamingThreadId).toBeNull();
    expect(hook.result.current.threadsPopoverOpen).toBe(true);
    expect(onClose).not.toHaveBeenCalled();

    // Next Escape closes threadsPopoverOpen without closing drawer
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(hook.result.current.threadsPopoverOpen).toBe(false);
    expect(onClose).not.toHaveBeenCalled();

    // Hiding drawer resets open inner popovers cleanly
    act(() => {
      hook.result.current.setModelPopoverOpen(true);
    });
    expect(hook.result.current.modelPopoverOpen).toBe(true);
    hook.rerender({ open: false });
    expect(hook.result.current.modelPopoverOpen).toBe(false);
  });
});

describe("useDaemonSync (stale race guard, unmount cleanup, and bootstrap error state)", () => {
  function makeSharedRefs(): DaemonSyncSharedRefs {
    const dummyTransport: DaemonTransport = {
      mode: "demo",
      rpc: vi.fn(async () => [] as unknown as never),
      subscribeRun: vi.fn(() => ({ close: vi.fn() })),
      subscribeGraph: vi.fn(() => ({ close: vi.fn() })),
      subscribeAssistant: vi.fn(() => ({ close: vi.fn() })),
    };
    return {
      transportRef: { current: dummyTransport },
      runSub: { current: null },
      graphSub: { current: null },
      runRefreshTimer: { current: null },
      graphTopologyTimer: { current: null },
      graphAuxTimer: { current: null },
      graphLoadSeqRef: { current: 0 },
      lastAppliedGraphHashRef: { current: null },
      refreshRef: { current: async () => undefined },
      refreshTopologyLightRef: { current: async () => undefined },
      refreshAuxRef: { current: async () => undefined },
      chamberRunSubRef: { current: null },
      chamberRefreshTimerRef: { current: null },
    };
  }

  it("discards stale out-of-order loadGraphData responses and cleans up subscriptions on unmount", async () => {
    const refs = makeSharedRefs();
    let resolveSlowGraph!: (value: unknown) => void;
    const slowGraphPromise = new Promise((resolve) => {
      resolveSlowGraph = resolve;
    });

    const closeGraphSub = vi.fn();
    const rpcMock = vi.fn(async (method: string, params?: unknown): Promise<unknown> => {
      if (method === "graph.load") {
        const gid = (params as { graphId?: string })?.graphId;
        if (gid === "g_slow") return await slowGraphPromise;
        return { graph: makeTopology("g_fast", "Fast Graph") };
      }
      if (method === "graph.load_layout") return null;
      if (method === "branch.list") return { activeBranchId: "main", branches: [] };
      return [];
    });
    const mockTransport: DaemonTransport = {
      mode: "live",
      rpc: <T = unknown>(method: string, params?: unknown): Promise<T> => rpcMock(method, params) as Promise<T>,
      subscribeRun: vi.fn(() => ({ close: vi.fn() })),
      subscribeGraph: vi.fn(() => ({ close: closeGraphSub })),
      subscribeAssistant: vi.fn(() => ({ close: vi.fn() })),
    };

    const { result, unmount } = renderHook(() =>
      useDaemonSync({
        localeRef: { current: "zh-CN" },
        activeGraphId: null,
        activeBranchId: "main",
        connectionConnected: false,
        setProject: vi.fn(),
        setHasDraftChanges: vi.fn(),
        onResetChamberOnTransportSwitch: vi.fn(),
        onClearActiveGraphState: vi.fn(),
        refs,
      }),
    );

    await waitFor(() => {
      expect(result.current.booting).toBe(false);
    });

    refs.transportRef.current = mockTransport;

    // Launch slow load first, then fast load second
    let slowTask!: Promise<void>;
    await act(async () => {
      slowTask = result.current.loadGraphData(mockTransport, "g_slow");
      await result.current.loadGraphData(mockTransport, "g_fast");
    });

    expect(serverTruth.getSnapshot().activeGraphId).toBe("g_fast");

    // Now slow response arrives late -> MUST be discarded by graphLoadSeqRef guard
    await act(async () => {
      resolveSlowGraph({ graph: makeTopology("g_slow", "Stale Graph") });
      await slowTask;
    });

    expect(serverTruth.getSnapshot().activeGraphId).toBe("g_fast");
    expect(serverTruth.getSnapshot().topology?.id).toBe("g_fast");

    // Unmount closes active graph SSE subscription
    unmount();
    expect(closeGraphSub).toHaveBeenCalledTimes(1);
  });

  it("surfaces error state and clears booting when bootstrap RPC fails", async () => {
    const refs = makeSharedRefs();
    const failingTransport: DaemonTransport = {
      mode: "live",
      rpc: vi.fn(async (method: string) => {
        if (method === "workspace.list_graphs") {
          throw new Error("daemon unreachable");
        }
        return [] as unknown as never;
      }),
      subscribeRun: vi.fn(() => ({ close: vi.fn() })),
      subscribeGraph: vi.fn(() => ({ close: vi.fn() })),
      subscribeAssistant: vi.fn(() => ({ close: vi.fn() })),
    };

    const { result } = renderHook(() =>
      useDaemonSync({
        localeRef: { current: "en-US" },
        activeGraphId: null,
        activeBranchId: "main",
        connectionConnected: false,
        setProject: vi.fn(),
        setHasDraftChanges: vi.fn(),
        onResetChamberOnTransportSwitch: vi.fn(),
        onClearActiveGraphState: vi.fn(),
        refs,
      }),
    );

    await waitFor(() => {
      expect(result.current.booting).toBe(false);
    });

    refs.transportRef.current = failingTransport;
    await act(async () => {
      await result.current.bootstrap(failingTransport);
    });

    expect(result.current.booting).toBe(false);
    expect(serverTruth.getSnapshot().connection.connected).toBe(false);
    expect(serverTruth.getSnapshot().connection.error).toBe("daemon unreachable");
    expect(interaction.getSnapshot().toast?.tone).toBe("error");
    expect(interaction.getSnapshot().toast?.text).toContain("daemon unreachable");
  });
});
