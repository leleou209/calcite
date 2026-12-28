/**
 * U04 Layer 4 · File/URL/Mount drag-and-drop import, armed prefab placement, auto-layout, quick run & HITL gate submit.
 */
import type { FlowCanvasCtx } from "../view/canvas-ctx-type.ts";
import { FLOW_NODE_WIDTH, FLOW_NODE_HEIGHT } from "../../../lib/flow-graph.ts";
import { isChamberBusUid } from "../../../lib/port-wiring.ts";
import { useCallback, useMemo, type DragEvent } from "react";
import { isMethodNotFoundError } from "../../../api/daemon-client.ts";
import { computeLayeredLayout } from "../../../lib/auto-layout.ts";
import { parseScriptPortAnnotations } from "../../../lib/canvas-prefs.ts";
import { extractExcalidrawSemantics, isExcalidrawFileName, parseExcalidrawFile } from "../../../lib/excalidraw-codec.ts";
import { pickPendingGate } from "../../../lib/flow-graph.ts";
import { pickLocale } from "../../../lib/i18n.ts";
import type { HitlAnswer } from "../../../components/HitlOverlayCard.tsx";
import { MODEL_NOT_CONFIGURED_EVENT, RUN_STARTED_EVENT, isModelNotConfiguredError, modelNotConfiguredDetail, type RunStartedDetail } from "../../../components/wave3-ui-logic.ts";
import type { MediaAttachment, NodeConfig } from "../../../types.ts";
import { MOUNT_ITEM_MIME, PREFAB_MIME, extractDroppedWebUrl, hostnameLabelFromUrl, mediaKindFromName, mimeFromName, type MountDropPayload } from "./canvas-dnd.ts";
import { beginPrefabDragCommit, endPrefabDrag, getPrefabDragSnapshot } from "./prefab-drag-store.ts";
import { newUid } from "./canvas-selection.ts";
import { FIT_VIEW_PADDING } from "../view/canvas-types.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function useCanvasDropHandlers(ctx: FlowCanvasCtx) {
  const {
    topology,
    topologyRef,
    activeTopologyRef,
    chamberPathRef,
    prefabs,
    prefabsById,
    prefabsByIdRef,
    prefabsMap,
    layoutStore,
    layoutState,
    interactionStore,
    server,
    transport,
    props,
    propsRef,
    locale,
    localeRef,
    mode,
    inChamber,
    displayedRunView,
    activeRunId,
    applyOps,
    mutateActiveChamber,
    createNodeAtPoint,
    connectNodesSmart,
    canvasRef,
    screenToFlowPosition,
    fitCanvasView,
    getNode,
    setCenter,
    getZoom,
    zoomTo,
    setQuickRunBusy,
    setQuickRunOpen,
    quickRunGoal,
    setQuickRunGoal,
    quickRunBudget,
    setQuickRunBudget,
    setRunBusy,
    setGateDismissed,
    gateDismissed,
    setCmdPaletteSpawnPos,
    setCmdPaletteOpen,
    lastPanePaletteOpenAtRef,
    onRefresh,
    setDropHoverNodeUid,
    findNodeUidAtPoint,
    built,
  activeTopology,
  setLibraryOpen,
  quickRunBusy,
  submitQuickRunRef,
  runBusy,
  lastPaneClickRef,
  setContextMenu,
  setWireDropMenu,
  setNodes,
} = ctx;

  const createSourceFromPayload = useCallback(
    async (
      payload: MountDropPayload,
      point: { x: number; y: number },
      dropTargetMediaNode?: { uid: string; portId: string; position: { x: number; y: number } } | null,
    ): Promise<void> => {
      const uri = payload.uri ?? payload.relativePath ?? payload.name ?? "";
      if (!uri) return;
      const name = payload.name ?? payload.relativePath ?? uri.split("/").pop() ?? uri;
      if (isExcalidrawFileName(name)) {
        const boardPrefab = prefabs.find((item) => item.id === "builtin:source-board") ?? prefabs.find((item) => item.id === "builtin:source-media");
        if (boardPrefab) {
          let semantics = "";
          if (payload.alias && payload.relativePath) {
            try {
              const readRes = await transport.rpc<{ content?: string }>("mounts.read_text", {
                alias: payload.alias,
                relativePath: payload.relativePath,
              });
              if (readRes?.content) {
                semantics = extractExcalidrawSemantics(parseExcalidrawFile(readRes.content), name);
              }
            } catch (err) {
              console.debug("[canvas-drop] read excalidraw mount failed:", err);
            }
          }
          await createNodeAtPoint(boardPrefab, point, {
            label: name.replace(/\.excalidraw(\.md)?$/i, ""),
            references: [uri],
            source: {
              active: true,
              mode: "media",
              defaultContent: semantics,
              attachments: [],
            },
          });
          return;
        }
      }
      const ext = name.toLowerCase().split(".").pop() ?? "";
      if (["js", "mjs", "ts", "py", "ps1", "sh"].includes(ext)) {
        const isJs = ["js", "mjs", "ts"].includes(ext);
        const isPy = ext === "py";
        const prefabId = isJs ? "builtin:script-js" : "builtin:script-test";
        const prefab = prefabs.find((item) => item.id === prefabId) ?? prefabs.find((item) => item.primitive === "script");
        if (prefab) {
          let codeText = payload.text ?? "";
          if (!codeText && payload.alias && payload.relativePath) {
            try {
              const readRes = await transport.rpc<{ content?: string }>("mounts.read_text", {
                alias: payload.alias,
                relativePath: payload.relativePath,
              });
              codeText = readRes?.content ?? "";
            } catch (err) {
              console.debug("[canvas-drop] read script mount failed:", err);
            }
          }
          const parsedPorts = codeText ? parseScriptPortAnnotations(codeText) : { inputs: [], outputs: [] };
          const overrides: Partial<NodeConfig> = {
            label: name,
            script: isJs
              ? { runtime: "js", command: "", code: codeText || `// 来源：${uri}\nreturn { content: inputs.text };` }
              : isPy
                ? { runtime: "python", command: "", code: codeText || `# 来源：${uri}\nprint("ok")` }
                : { runtime: "command", command: uri },
            ...(parsedPorts.inputs.length > 0 || parsedPorts.outputs.length > 0
              ? {
                  ports: {
                    ...(parsedPorts.inputs.length > 0 ? { inputs: parsedPorts.inputs } : {}),
                    ...(parsedPorts.outputs.length > 0 ? { outputs: parsedPorts.outputs } : {}),
                  },
                }
              : {}),
          };
          await createNodeAtPoint(prefab, point, overrides);
          return;
        }
      }

      const kind = payload.kind ?? mediaKindFromName(name, payload.mimeType);
      const attachment: MediaAttachment = {
        id: newUid("att"),
        kind,
        uri,
        mimeType: payload.mimeType ?? mimeFromName(name),
        name,
        ...(typeof payload.sizeBytes === "number" ? { sizeBytes: payload.sizeBytes } : {}),
        ...(payload.sha256 ? { sha256: payload.sha256 } : {}),
      };
      const isMedia = kind === "image" || kind === "video" || kind === "audio";
      const preferredPrefabId =
        kind === "video"
          ? "builtin:source-video"
          : kind === "audio"
            ? "builtin:source-audio"
            : kind === "image"
              ? "builtin:source-media"
              : "builtin:source-document";
      const fallbackPrefabId = isMedia ? "builtin:source-media" : "builtin:source-text";
      const prefab =
        prefabs.find((item) => item.id === preferredPrefabId) ??
        prefabs.find((item) => item.id === fallbackPrefabId);
      if (!prefab) {
        interactionStore.notify(
          pickLocale(localeRef.current, "当前工作区缺少对应的素材模板，无法创建", "Matching resource prefab is missing in this workspace"),
          "warn",
        );
        return;
      }
      const overrides: Partial<NodeConfig> = isMedia
        ? { label: name, source: { active: true, mode: "media", attachments: [attachment] } }
        : {
            label: name,
            source: {
              active: true,
              mode: "files",
              defaultContent: payload.text ?? "",
              attachments: [attachment],
            },
            references: [uri],
          };
      const wireToMediaTarget = kind === "image" && Boolean(dropTargetMediaNode);
      const placement = wireToMediaTarget && dropTargetMediaNode
        ? { x: dropTargetMediaNode.position.x - 290, y: dropTargetMediaNode.position.y }
        : point;
      let createdUid: string | null = null;
      await createNodeAtPoint(prefab, placement, overrides, (uid: string) => {
        createdUid = uid;
      });
      if (wireToMediaTarget && dropTargetMediaNode && createdUid) {
        await connectNodesSmart({
          source: createdUid,
          target: dropTargetMediaNode.uid,
          explicitTargetHandle: dropTargetMediaNode.portId,
        });
      }
    },
    [createNodeAtPoint, connectNodesSmart, interactionStore, prefabs, transport],
  );

  const importDesktopFile = useCallback(
    async (
      file: File,
      point: { x: number; y: number },
      dropTargetMediaNode?: { uid: string; portId: string; position: { x: number; y: number } } | null,
    ): Promise<void> => {
      const desktop = (window as unknown as {
        calciteDesktop?: { getPathForFile?: (file: File) => string };
      }).calciteDesktop;
      const sourcePath = desktop?.getPathForFile?.(file);
      if (!sourcePath) {
        // Web 版无法读取真实路径：先落一个只带文件名的素材占位，提示改用资源引入器。
        await createSourceFromPayload(
          { name: file.name, uri: file.name, mimeType: file.type || mimeFromName(file.name), kind: mediaKindFromName(file.name, file.type) },
          point,
          dropTargetMediaNode,
        );
        interactionStore.notify(
          pickLocale(
            localeRef.current,
            "浏览器无法读取本地文件真实路径，可在左侧资源库添加文件夹后拖入",
            "Browser cannot read local file paths directly; mount a folder in Resources and drag from there",
          ),
          "info",
        );
        return;
      }
      try {
        const attachment = await transport.rpc<MediaAttachment>("assets.import_local", {
          graphId: topology.id,
          sourcePath,
        });
        await createSourceFromPayload(
          {
            uri: attachment.uri,
            name: attachment.name ?? file.name,
            kind: attachment.kind,
            mimeType: attachment.mimeType,
            sizeBytes: attachment.sizeBytes,
            sha256: attachment.sha256,
          },
          point,
          dropTargetMediaNode,
        );
      } catch (err) {
        if (isMethodNotFoundError(err)) {
          interactionStore.notify(
            pickLocale(localeRef.current, "当前后台版本暂不支持导入本地文件，请更新后重试", "Current daemon version does not support importing local files"),
            "warn",
          );
        } else {
          interactionStore.notify(
            pickLocale(
              localeRef.current,
              `导入本地素材失败：${(err as Error).message}`,
              `Failed to import local asset: ${(err as Error).message}`,
            ),
            "error",
          );
        }
      }
    },
    [createSourceFromPayload, interactionStore, topology.id, transport],
  );

  const resolveMediaDropTarget = useCallback(
    (clientX: number, clientY: number): { uid: string; portId: string; position: { x: number; y: number } } | null => {
      const hitUid = findNodeUidAtPoint(clientX, clientY);
      if (!hitUid) return null;
      const hitBuilt = built.nodes.find((n) => n.id === hitUid);
      if (!hitBuilt) return null;
      const cls = hitBuilt.data.nodeClass;
      if (cls !== "media_image" && cls !== "media_video") return null;
      const inputPorts = hitBuilt.data.ports?.inputs ?? [];
      if (cls === "media_image") {
        const port = inputPorts.find((p) => p.id === "ref_image") ?? inputPorts.find((p) => p.dataType === "image");
        if (!port) return null;
        return { uid: hitUid, portId: port.id, position: hitBuilt.position };
      }
      const wiredToFirst = Object.values(activeTopology.edges).some(
        (e) => e.enabled && e.to === hitUid && e.toPort === "first_frame",
      );
      const firstPort = inputPorts.find((p) => p.id === "first_frame");
      const lastPort = inputPorts.find((p) => p.id === "last_frame");
      const chosen =
        (!wiredToFirst && firstPort) ||
        lastPort ||
        firstPort ||
        inputPorts.find((p) => p.dataType === "image");
      if (!chosen) return null;
      return { uid: hitUid, portId: chosen.id, position: hitBuilt.position };
    },
    [findNodeUidAtPoint, built.nodes, activeTopology.edges],
  );

  const handleCanvasDrop = useCallback(
    async (event: DragEvent<HTMLDivElement>): Promise<void> => {
      if (mode !== "studio") {
        endPrefabDrag();
        interactionStore.notify(
          pickLocale(localeRef.current, "运行视图只读，切回编辑视图再添加节点", "Run view is read-only; switch to Studio to add nodes"),
          "warn",
        );
        return;
      }
      event.preventDefault();
      const point = screenToFlowPosition({ x: event.clientX, y: event.clientY });
      const activeDragSnap = getPrefabDragSnapshot();
      const prefabId =
        event.dataTransfer.getData(PREFAB_MIME) ||
        (activeDragSnap.active ? activeDragSnap.prefab?.id ?? "" : "");
      if (prefabId) {
        const prefab = prefabs.find((item) => item.id === prefabId) ?? (activeDragSnap.prefab?.id === prefabId ? activeDragSnap.prefab : undefined);
        if (prefab) {
          setLibraryOpen(false);
          beginPrefabDragCommit(event.clientX, event.clientY);
          try {
            await createNodeAtPoint(prefab, point);
          } finally {
            endPrefabDrag();
          }
        } else {
          endPrefabDrag();
        }
        return;
      }
      endPrefabDrag();
      const mediaDropTarget = resolveMediaDropTarget(event.clientX, event.clientY);
      const mountRaw = event.dataTransfer.getData(MOUNT_ITEM_MIME);
      if (mountRaw) {
        try {
          const payload = JSON.parse(mountRaw) as MountDropPayload;
          await createSourceFromPayload(payload, point, mediaDropTarget);
        } catch {
          interactionStore.notify(
            pickLocale(localeRef.current, "拖入的素材数据无法解析", "Unable to parse dropped asset data"),
            "error",
          );
        }
        return;
      }
      const files = Array.from(event.dataTransfer.files ?? []);
      if (files.length > 0) {
        for (const [index, file] of files.entries()) {
          await importDesktopFile(
            file,
            { x: point.x + index * 28, y: point.y + index * 24 },
            index === 0 ? mediaDropTarget : null,
          );
        }
        return;
      }
      const droppedUrl = extractDroppedWebUrl(event.dataTransfer);
      if (droppedUrl) {
        const webPrefab = prefabs.find((item) => item.id === "builtin:source-web");
        if (!webPrefab) {
          interactionStore.notify(
            pickLocale(
              localeRef.current,
              "当前工作区缺少「网页资源」内置模板，无法创建网页节点",
              'Built-in "Web Source" prefab is missing; cannot create Web Source node',
            ),
            "warn",
          );
          return;
        }
        await createNodeAtPoint(webPrefab, point, {
          label: hostnameLabelFromUrl(droppedUrl, localeRef.current),
          source: {
            active: true,
            mode: "web",
            supply: "infinite",
            web: {
              url: droppedUrl,
              fetchMode: "fast",
              refreshPolicy: "cached",
              includeScreenshot: true,
              maxChars: 30000,
            },
          },
        });
      }
    },
    [mode, screenToFlowPosition, prefabs, createNodeAtPoint, resolveMediaDropTarget, createSourceFromPayload, importDesktopFile, interactionStore],
  );

  /** 从预制件库「放到画布」：点击空地即按当前点击位置落位（统一走 createNodeAtPoint 支持外观默认、预制室与节点包展开）。 */
  const placeArmedPrefab = useCallback(
    async (clientX: number, clientY: number): Promise<void> => {
      const prefabId = interactionStore.getSnapshot().armedPrefabId;
      if (!prefabId || mode !== "studio") {
        interactionStore.selectNode(null);
        interactionStore.selectEdge(null);
        return;
      }
      const prefab = prefabs.find((item) => item.id === prefabId);
      if (!prefab) {
        interactionStore.armPrefab(null);
        return;
      }
      const point = screenToFlowPosition({ x: clientX, y: clientY });
      await createNodeAtPoint(prefab, point);
      interactionStore.armPrefab(null);
    },
    [interactionStore, mode, prefabs, screenToFlowPosition, createNodeAtPoint],
  );

  const autoLayout = useCallback((): void => {    const result = computeLayeredLayout(topology, layoutState.nodes, {
      nodeWidth: FLOW_NODE_WIDTH,
      nodeHeight: FLOW_NODE_HEIGHT,
    });
    layoutStore.setNodesPositions(result.positions, { recordUndo: true, snap: true });
    setTimeout(() => fitCanvasView({ duration: 320 }), 40);
    interactionStore.notify(
      pickLocale(localeRef.current, "已一键排版，布局已本地保存", "Auto layout applied and saved locally"),
      "success",
    );
  }, [topology, layoutState.nodes, layoutStore, fitCanvasView, interactionStore]);

  const submitQuickRun = useCallback(async (opts?: { instant?: boolean }): Promise<void> => {
    if (quickRunBusy) return;
    const instant = opts?.instant === true;
    const goal = instant ? "" : quickRunGoal.trim();
    const budgetValue = instant ? Number.NaN : Number(quickRunBudget);
    const budget = Number.isFinite(budgetValue) && budgetValue > 0 ? { maxUsd: budgetValue } : undefined;
    setQuickRunBusy(true);
    try {
      const res = await transport.rpc<{ runId?: string }>("run.start", {
        graphId: topology.id,
        branchId: server.activeBranchId ?? "main",
        target: { mode: "full" },
        ...(goal ? { goal: { text: goal, source: "user_supplied" } } : {}),
        ...(budget ? { budget } : {}),
      });
      if (res?.runId) {
        window.dispatchEvent(new CustomEvent<RunStartedDetail>(RUN_STARTED_EVENT, { detail: { runId: res.runId } }));
      }
      setQuickRunOpen(false);
      if (!instant) {
        setQuickRunGoal("");
        setQuickRunBudget("");
      }
      interactionStore.notify(
        pickLocale(localeRef.current, "已启动运行，画布会就地显示实时状态", "Run started; live status shown on canvas"),
        "success",
      );
    } catch (err) {
      if (isModelNotConfiguredError(err)) {
        window.dispatchEvent(new CustomEvent(MODEL_NOT_CONFIGURED_EVENT, { detail: modelNotConfiguredDetail(err) }));
      } else {
        interactionStore.notify((err as Error).message, "error");
      }
    } finally {
      setQuickRunBusy(false);
    }
  }, [quickRunGoal, quickRunBudget, quickRunBusy, transport, topology.id, server.activeBranchId, interactionStore]);
  submitQuickRunRef.current = submitQuickRun;

  const answerGate = useCallback(
    async (gateId: string, answer: HitlAnswer): Promise<void> => {
      if (propsRef.current.onAnswerGate) {
        await propsRef.current.onAnswerGate(gateId, answer);
      } else {
        await transport.rpc("supervise.answer_gate", {
          gateId,
          action: answer.action,
          ...(answer.comment ? { reason: answer.comment, comment: answer.comment } : {}),
          ...(answer.chosenOption ? { route: answer.chosenOption, chosenOption: answer.chosenOption } : {}),
          ...(answer.editedPayload ? { editedPayload: answer.editedPayload } : {}),
          ...(answer.formValues ? { formValues: answer.formValues } : {}),
          ...(answer.itemDecisions ? { itemDecisions: answer.itemDecisions } : {}),
          ...(answer.uiState ? { uiState: answer.uiState } : {}),
        });
      }
      await propsRef.current.onRefresh();
      interactionStore.notify(
        pickLocale(localeRef.current, "已提交，节点将无缝续跑", "Submitted; node resuming seamlessly"),
        "success",
      );
    },
    [transport, interactionStore],
  );

  const runAction = useCallback(
    async (action: "pause" | "resume" | "cancel"): Promise<void> => {
      if (!activeRunId || runBusy) return;
      setRunBusy(true);
      try {
        if (action === "pause") await transport.rpc("run.pause", { runId: activeRunId });
        else if (action === "resume") await transport.rpc("run.resume", { runId: activeRunId, grantExtraBudgetUsd: 0 });
        else await transport.rpc("run.cancel", { runId: activeRunId });
        await propsRef.current.onRefresh();
        interactionStore.notify(
          action === "pause"
            ? pickLocale(localeRef.current, "已请求暂停", "Pause requested")
            : action === "resume"
              ? pickLocale(localeRef.current, "已恢复运行", "Run resumed")
              : pickLocale(localeRef.current, "已停止运行", "Run stopped"),
          "info",
        );
      } catch (err) {
        interactionStore.notify((err as Error).message, "error");
      } finally {
        setRunBusy(false);
      }
    },
    [activeRunId, runBusy, transport, interactionStore],
  );

  const pendingGate = useMemo(
    () =>
      pickPendingGate(server.pendingGates, {
        runId: server.activeRunView?.runId ?? null,
        graphId: topology.id,
      }),
    [server.pendingGates, server.activeRunView?.runId, topology.id],
  );
  const visibleGate = pendingGate && pendingGate.id !== gateDismissed ? pendingGate : null;
  const gateNodeLabel = visibleGate
    ? String(topology.nodes[visibleGate.nodeUid]?.overrides.label ?? server.prefabs[topology.nodes[visibleGate.nodeUid]?.prefabId ?? ""]?.name ?? visibleGate.nodeUid)
    : undefined;

  const livePipelineRunView = inChamber ? (props.chamberRunView ?? null) : displayedRunView;
  const pipelineProgress = useMemo(() => {
    if (!livePipelineRunView || (livePipelineRunView.status !== "running" && livePipelineRunView.status !== "waiting")) {
      return null;
    }
    const activeNodes = Object.values(activeTopology.nodes).filter(
      (n) => n.lifecycle === "active" && !isChamberBusUid(n.uid),
    );
    const totalCount = Math.max(activeNodes.length, livePipelineRunView.nodes.length);
    const doneCount = livePipelineRunView.nodes.filter((n) => n.status === "complete").length;
    const runningItem = livePipelineRunView.nodes.find((n) => n.status === "running");
    const waitingItem = livePipelineRunView.nodes.find((n) => n.status === "waiting");
    const focusItem = runningItem ?? waitingItem ?? null;
    const resolveLabel = (uid: string): string => {
      const n = activeTopology.nodes[uid];
      const p = n?.prefabId ? prefabs.find((item) => item.id === n.prefabId) : undefined;
      return String(n?.overrides.label || p?.name || uid);
    };
    return {
      status: livePipelineRunView.status,
      doneCount,
      totalCount,
      focusUid: focusItem?.nodeUid ?? null,
      focusKind: runningItem ? ("running" as const) : waitingItem ? ("waiting" as const) : null,
      focusLabel: focusItem ? resolveLabel(focusItem.nodeUid) : null,
    };
  }, [livePipelineRunView, activeTopology.nodes, prefabs]);

  const openPaletteAtClientPoint = useCallback(
    (clientX: number, clientY: number): void => {
      lastPanePaletteOpenAtRef.current = Date.now();
      lastPaneClickRef.current = null;
      setContextMenu(null);
      setWireDropMenu(null);
      setCmdPaletteSpawnPos(screenToFlowPosition({ x: clientX, y: clientY }));
      setCmdPaletteOpen(true);
    },
    [screenToFlowPosition],
  );

  const focusNodeInViewport = useCallback(
    (uid: string): void => {
      const liveNode = getNode(uid);
      const target = built.nodes.find((n) => n.id === uid);
      if (!liveNode && !target) return;
      interactionStore.selectNode(uid);
      setNodes((prev) =>
        prev.map((n) => {
          const nextSelected = (n.type === "calcite" || n.type === "wiring") && n.id === uid;
          if (Boolean(n.selected) === nextSelected) return n;
          return { ...n, selected: nextSelected };
        }),
      );
      const posX = liveNode?.position.x ?? target!.position.x;
      const posY = liveNode?.position.y ?? target!.position.y;
      const width = liveNode?.measured?.width ?? target?.width ?? FLOW_NODE_WIDTH;
      const height = liveNode?.measured?.height ?? target?.height ?? FLOW_NODE_HEIGHT;
      void setCenter(posX + width / 2, posY + height / 2, {
        zoom: Math.max(getZoom(), 0.85),
        duration: 280,
      });
    },
    [built.nodes, getNode, getZoom, interactionStore, setCenter, setNodes],
  );
  const handleResetZoom = useCallback(() => {
    void zoomTo(1, { duration: 180 });
  }, [zoomTo]);

  const runningNodes = displayedRunView?.nodes.filter((node) => node.status === "running").length ?? 0;
  const runStatus = server.activeRunView?.status;
  const runBarMeta =
    runStatus === "paused"
      ? { dot: "#2563EB", ring: "rgba(37,99,235,.20)", label: pickLocale(locale, "已暂停", "Paused") }
      : runStatus === "waiting"
        ? { dot: "#F97316", ring: "rgba(249,115,22,.20)", label: pickLocale(locale, "等待人工确认", "Waiting for Approval") }
        : runStatus === "pending"
          ? { dot: "#94A3B8", ring: "rgba(148,163,184,.24)", label: pickLocale(locale, "准备中", "Preparing") }
          : { dot: "#EAB308", ring: "rgba(234,179,8,.18)", label: pickLocale(locale, "运行中", "Running") };
  const canPause = Boolean(activeRunId && runStatus === "running" && server.pausingState === "idle");
  const chamberRunStatus = props.chamberRunView?.status;
  const chamberRunning = chamberRunStatus === "running" || chamberRunStatus === "waiting";
  const chamberHasSlots = Object.keys(props.chamberSlotMetaMap ?? {}).length > 0;

  return {
    createSourceFromPayload,
    importDesktopFile,
    resolveMediaDropTarget,
    handleCanvasDrop,
    placeArmedPrefab,
    autoLayout,
    submitQuickRun,
    answerGate,
    runAction,
    pendingGate,
    visibleGate,
    gateNodeLabel,
    pipelineProgress,
    openPaletteAtClientPoint,
    focusNodeInViewport,
    handleResetZoom,
    runningNodes,
    runStatus,
    runBarMeta,
    canPause,
    chamberRunStatus,
    chamberRunning,
    chamberHasSlots,
  };
}
