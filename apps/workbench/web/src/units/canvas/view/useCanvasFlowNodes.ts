/**
 * U04 Layer 6 · Incremental flowNodes builder (normal cards, chamber buses, and wiring nodes with stable callbacks).
 */
import type { FlowCanvasCtx } from "./canvas-ctx-type.ts";
import { newUid } from "../interaction/canvas-selection.ts";
import { type LayoutEntry } from "../../../types.ts";
import { buildWiringPorts, planBindRelayOutToGroup, planUpdateWiringNode, type GraphOpPayload } from "../../../lib/wiring-ui.ts";
import { deepMergeConfigField } from "../../../lib/prefab-diff.ts";
import { nextOrientation } from "../../../lib/canvas-prefs.ts";
import { FLOW_NODE_WIDTH, FLOW_NODE_HEIGHT } from "../../../lib/flow-graph.ts";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { getCanvasBreakpointsSnapshot, subscribeCanvasBreakpoints } from "./canvas-debug-logic.ts";
import { handlesForNode } from "../../../lib/flow-graph.ts";
import { isChamberBusUid, isChamberNode } from "../../../lib/port-wiring.ts";
import { resolveNodeWiring, normalizeRelayGroupKey } from "../../../lib/wiring-ui.ts";
import { resolveExposedControlValue, type CalciteFlowNodeData, type ExposedControlDef, type ExposedControlValue } from "../../../components/CalciteFlowNode.tsx";
import type { WiringFlowNodeType } from "../../../components/WiringFlowNodes.tsx";
import { localizePrefab, pickLocale } from "../../../lib/i18n.ts";
import { resolvePrefabDefaults } from "../../../lib/prefab-diff.ts";
import { computeMediaAspectSize, defaultSizeForNode, MEDIA_NODE_MIN_H, MEDIA_NODE_MIN_W } from "../../../lib/canvas-constants.ts";
import { resolveNodeClass } from "../../../lib/node-kind-registry.ts";
import { compileNodeGeometry } from "../../node/geometry/grid-geometry-compiler.ts";
import type { NodeConfig } from "../../../types.ts";
import { nodeDataValuesEqual, type NodeConfigWithExposed } from "../interaction/canvas-selection.ts";
import type { FlowNode } from "./canvas-types.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function useCanvasFlowNodes(ctx: FlowCanvasCtx) {
  const {
    built,
    activeTopology,
    activeLayoutNodes,
    prefabsById,
    prefabsMap,
    relayGroups,
    relayGroupByKey,
    wiringRuntimeFlow,
    activePeekRelayGroupKey,
    focusNodeCenterByUid,
    chamberBusPinOutputs,
    dropHoverNodeUid,
    editingDesignNodeUid,
    mode,
    quickRunNode,
    pinNode,
    resetNodeSession,
    toggleCollapseNode,
    patchNodeConfigInline,
    handleUpdateExposedControl,
    handleToggleParamSocket,
    fetchWebSourceNode,
    fetchingWebNodeUids,
    interactionStore,
    layoutStore,
    resolveMediaUrl,
    prevCanvasNodeCacheRef,
    latestNodeCallbacksRef,
    stableNodeWrappersRef,
    inChamber,
    localeRef,
    setChamberPath,
    setEditingDesignNodeUid,
    setHoveredRelayGroupKey,
    setCollectionEditorUid,
    setContextMenu,
    applyWiringOpsRef,
    addChamberBusPinRef,
    removeChamberBusPinRef,
    spawnChildCommanderRef,
    spawnChildWorkerRef,
    extractCollectionItemRef,
    getOuterUpstreamHintForPin,
    chamberTestInputsRef,
    setChamberTestInputs,
    chamberRunning,
    chamberTestBusy,
    startChamberTestRun,
    activeTopologyRef,
    chamberPathRef,
    props,
    propsRef,
    prefabs,
    server,
  mediaTicket,
  topology,
  fitCanvasViewRef,
  mutateActiveChamberRef,
} = ctx;

  const hasMissionRoom = typeof props.onOpenMissionRoom === "function";
  const multiSelectActive = ctx.inter.selectedNodeUids.length >= 2;
  const breakpointSnap = useSyncExternalStore(
    useCallback((cb) => subscribeCanvasBreakpoints(topology.id, cb), [topology.id]),
    useCallback(() => getCanvasBreakpointsSnapshot(topology.id), [topology.id]),
  );

  const flowNodes = useMemo<Array<FlowNode | WiringFlowNodeType>>(
    () =>
      built.nodes.map((node) => {
        const rawNode = activeTopology.nodes[node.id];
        const wiringCfg = resolveNodeWiring(rawNode, prefabsMap);
        if (rawNode && wiringCfg) {
          const groupKey = normalizeRelayGroupKey(wiringCfg);
          const groupInfo = groupKey ? relayGroupByKey.get(groupKey) : undefined;
          const pairedUids =
            wiringCfg.kind === "relay_in"
              ? (groupInfo?.relayOutUids ?? [])
              : wiringCfg.kind === "relay_out"
                ? (groupInfo?.relayInUids ?? [])
                : [];
          const isReroute = wiringCfg.kind === "reroute";
          return {
            id: node.id,
            type: "wiring" as const,
            position: node.position,
            style: isReroute ? { width: 28, height: 28 } : { minWidth: 184 },
            data: {
              uid: node.id,
              label: node.data.label,
              wiring: wiringCfg,
              visualState: wiringRuntimeFlow.wiringNodeStates[node.id] ?? "idle",
              relayGroups,
              groupColor: groupInfo?.color ?? wiringCfg.color,
              portalIndex: groupInfo?.portalIndex,
              pairedUids,
              fedChannelCounts: groupInfo?.fedChannelCounts ?? {},
              highlightedRelayGroupKey: activePeekRelayGroupKey,
              onHoverRelayGroup: (k: string | null) => setHoveredRelayGroupKey(k),
              onFocusNodeUid: (uid: string) => focusNodeCenterByUid(uid),
              onCreatePairedRelayOut: (relayInUid: string) => {
                const srcBox = activeLayoutNodes[relayInUid];
                const srcNode = activeTopology.nodes[relayInUid];
                const srcWiring = resolveNodeWiring(srcNode, prefabsMap);
                if (!srcWiring || srcWiring.kind !== "relay_in") return;
                const outUid = newUid("relay_out");
                const outWiring = {
                  kind: "relay_out" as const,
                  groupId: srcWiring.groupId,
                  groupName: srcWiring.groupName,
                  color: srcWiring.color,
                  channels: (srcWiring.channels ?? []).map((c) => ({ ...c })),
                };
                const outPos: LayoutEntry = {
                  x: Math.round((srcBox?.x ?? 260) + 320),
                  y: Math.round(srcBox?.y ?? 200),
                  w: 192,
                  h: 104,
                };
                void applyWiringOpsRef.current(
                  [
                    {
                      op: "instantiate_prefab",
                      prefabId: "builtin:wiring-relay-out",
                      uid: outUid,
                      overrides: {
                        label: srcWiring.groupName || "出线盒",
                        nodeClass: "wiring",
                        wiring: outWiring,
                        ports: buildWiringPorts(outWiring),
                      },
                    },
                  ],
                  `创建配对出线盒「${srcWiring.groupName || "传线组"}」`,
                  { [outUid]: outPos },
                ).then((ok) => {
                  if (ok) {
                    interactionStore.selectNode(outUid);
                    interactionStore.notify(
                      pickLocale(
                        localeRef.current,
                        `已创建配对出线盒，与「${srcWiring.groupName || "传线组"}」实时同步`,
                        `Created paired Relay Sender synced with "${srcWiring.groupName || "Relay Group"}"`,
                      ),
                      "success",
                    );
                  }
                });
              },
              onBindRelayOutGroup: (relayOutUid: string, targetGroupId: string) => {
                const ops = planBindRelayOutToGroup(activeTopology, relayOutUid, targetGroupId, prefabsMap);
                if (ops.length > 0) {
                  void applyWiringOpsRef.current(ops, "切换出线盒绑定传线组");
                }
              },
              onRenameWiringChannel: (targetUid: string, channelId: string, nextLabel: string) => {
                const curNode = activeTopology.nodes[targetUid];
                const curW = resolveNodeWiring(curNode, prefabsMap);
                if (!curW) return;
                const nextChannels = (curW.channels ?? []).map((c) =>
                  c.id === channelId ? { ...c, label: nextLabel } : c,
                );
                const ops = planUpdateWiringNode(activeTopology, targetUid, { ...curW, channels: nextChannels }, prefabsMap);
                void applyWiringOpsRef.current(ops, `重命名线头为「${nextLabel}」`);
              },
              onRemoveWiringChannel: (targetUid: string, channelId: string) => {
                const curNode = activeTopology.nodes[targetUid];
                const curW = resolveNodeWiring(curNode, prefabsMap);
                if (!curW) return;
                const nextChannels = (curW.channels ?? []).filter((c) => c.id !== channelId);
                const ops: GraphOpPayload[] = [];
                for (const edge of Object.values(activeTopology.edges)) {
                  if (!edge.enabled) continue;
                  if (edge.to === targetUid && edge.toPort === channelId) {
                    ops.push({ op: "delete_edge", id: edge.id });
                  }
                  if (curW.kind === "hub" && edge.from === targetUid && edge.fromPort === channelId) {
                    ops.push({ op: "delete_edge", id: edge.id });
                  }
                }
                if (curW.kind === "relay_in") {
                  const gKey = normalizeRelayGroupKey(curW);
                  for (const n of Object.values(activeTopology.nodes)) {
                    if (n.lifecycle !== "active") continue;
                    const nw = resolveNodeWiring(n, prefabsMap);
                    if (nw?.kind === "relay_out" && normalizeRelayGroupKey(nw) === gKey) {
                      for (const edge of Object.values(activeTopology.edges)) {
                        if (edge.enabled && edge.from === n.uid && edge.fromPort === channelId) {
                          ops.push({ op: "delete_edge", id: edge.id });
                        }
                      }
                    }
                  }
                }
                ops.push(...planUpdateWiringNode(activeTopology, targetUid, { ...curW, channels: nextChannels }, prefabsMap));
                void applyWiringOpsRef.current(ops, "移除布线线头");
              },
              onRenameRelayGroup: (relayInUid: string, nextGroupName: string) => {
                const curNode = activeTopology.nodes[relayInUid];
                const curW = resolveNodeWiring(curNode, prefabsMap);
                if (!curW || curW.kind !== "relay_in") return;
                const ops = planUpdateWiringNode(
                  activeTopology,
                  relayInUid,
                  { ...curW, groupName: nextGroupName },
                  prefabsMap,
                  nextGroupName,
                );
                void applyWiringOpsRef.current(ops, `修改传线组名为「${nextGroupName}」`);
              },
              onSelectNode: (uid: string) => interactionStore.selectNode(uid),
            },
          } as WiringFlowNodeType;
        }
        const actionable = node.data.diffState !== "added";
        const firstMedia = node.data.attachments.find((a) => a.kind === "image" || a.kind === "video" || a.kind === "audio");
        const mediaPreviewUrl = firstMedia ? resolveMediaUrl(firstMedia.uri) : undefined;
        const boardPreviewUrl = node.data.boardSourceUri ? resolveMediaUrl(node.data.boardSourceUri) : undefined;
        const resolvedAttachments = node.data.attachments.map((att) => ({
          id: att.id,
          kind: att.kind,
          uri: att.uri,
          name: att.name,
          mimeType: att.mimeType,
          resolvedUrl: resolveMediaUrl(att.uri),
        }));
        const mediaPreviewKind =
          firstMedia && (firstMedia.kind === "image" || firstMedia.kind === "video" || firstMedia.kind === "audio")
            ? firstMedia.kind
            : undefined;
        const isOutBusWithOutputs =
          node.data.isChamberBus === "out" && Object.keys(chamberBusPinOutputs).length > 0;
        const outBusExtraH = isOutBusWithOutputs
          ? (node.data.ports?.inputs ?? []).filter((p) => Boolean(chamberBusPinOutputs[p.id])).length * 20
          : 0;
        const rawNodeCard = activeTopology.nodes[node.id];
        const resolvedPrefab = rawNodeCard
          ? resolvePrefabDefaults(rawNodeCard.prefabId, prefabsById)
          : { defaults: {} as Partial<NodeConfig> };
        const defaultsWithExposed = resolvedPrefab.defaults as NodeConfigWithExposed;
        const overridesWithExposed = (rawNodeCard?.overrides ?? {}) as NodeConfigWithExposed;
        const effectiveExposedControls: ExposedControlDef[] = Array.isArray(overridesWithExposed.exposedControls)
          ? overridesWithExposed.exposedControls
          : Array.isArray(defaultsWithExposed.exposedControls)
            ? defaultsWithExposed.exposedControls
            : [];
        const effectiveConfig = rawNodeCard
          ? (deepMergeConfigField(resolvedPrefab.defaults, rawNodeCard.overrides) as Record<string, unknown>)
          : undefined;
        const effectiveSource = effectiveConfig?.source as NodeConfig["source"] | undefined;
        const effectiveWebSource =
          effectiveSource?.mode === "web" || rawNodeCard?.prefabId === "builtin:source-web"
            ? (effectiveSource?.web ?? { url: "" })
            : undefined;
        const webScreenshotUrl = effectiveWebSource?.cachedSnapshot?.screenshotUri
          ? resolveMediaUrl(effectiveWebSource.cachedSnapshot.screenshotUri)
          : undefined;
        const effectiveToolIds = Array.isArray(effectiveConfig?.tools)
          ? (effectiveConfig.tools as string[])
          : undefined;
        const effectiveBrowserConfig = effectiveConfig?.browser as NodeConfig["browser"] | undefined;
        const effectiveDesktopConfig = effectiveConfig?.desktop as NodeConfig["desktop"] | undefined;
        const effectiveAppSpecialistConfig = effectiveConfig?.appSpecialist as NodeConfig["appSpecialist"] | undefined;
        const effectiveTriggerConfig = effectiveConfig?.trigger as NodeConfig["trigger"] | undefined;
        const effectiveScript = effectiveConfig?.script as
          | (NodeConfig["script"] & { systemTool?: string })
          | undefined;
        const scriptCodePreview =
          node.data.nodeClass === "script" && effectiveScript
            ? (
                effectiveScript.runtime === "command"
                  ? effectiveScript.command ||
                    effectiveScript.code ||
                    effectiveScript.systemTool ||
                    effectiveScript.systemOp
                  : effectiveScript.code ||
                    effectiveScript.command ||
                    effectiveScript.systemTool ||
                    effectiveScript.systemOp
              )?.trim() || undefined
            : undefined;
        const effectiveParamValues: Record<string, ExposedControlValue> = {
          ...(defaultsWithExposed.paramValues ?? {}),
          ...(overridesWithExposed.paramValues ?? {}),
        };
        for (const ctrl of effectiveExposedControls) {
          effectiveParamValues[ctrl.key] = resolveExposedControlValue(
            ctrl,
            overridesWithExposed.paramValues,
            defaultsWithExposed.paramValues,
            effectiveConfig,
          );
        }
        const hasVisibleExposedControls =
          !node.data.collapsed &&
          !node.data.isChamberBus &&
          effectiveExposedControls.some((c) => c.showOnCard !== false);
        const fixedHeightCard =
          Boolean(node.data.collapsed) ||
          (node.data.shape === "media" && !hasVisibleExposedControls) ||
          node.data.shape === "compact" ||
          Boolean(node.data.isChamberBus) ||
          (mode === "studio" && editingDesignNodeUid === node.id);
        const supportsSessionReset =
          actionable &&
          !node.data.isChamberBus &&
          (node.data.nodeClass === "agent" ||
            (node.data.nodeClass === "verifier" && node.data.classCard?.verifierMode !== "compare_picker"));
        return {
          ...node,
          height: node.height + outBusExtraH,
          style: fixedHeightCard
            ? { width: node.width, height: node.height + outBusExtraH }
            : { width: node.width, minHeight: node.height + outBusExtraH },
          data: {
            ...node.data,
            ...(breakpointSnap.breakpoints.has(node.id) ? { hasBreakpoint: true } : {}),
            ...(breakpointSnap.pausedNodeUid === node.id ? { isPausedAtBreakpoint: true } : {}),
            ...(effectiveExposedControls.length > 0 ? { exposedControls: effectiveExposedControls } : {}),
            ...(Object.keys(effectiveParamValues).length > 0 ? { paramValues: effectiveParamValues } : {}),
            onUpdateExposedControl:
              actionable && mode === "studio" && !node.data.isChamberBus
                ? (uid: string, control: ExposedControlDef, value: ExposedControlValue) =>
                    void handleUpdateExposedControl(uid, control, value)
                : undefined,
            onToggleParamSocket:
              actionable && mode === "studio" && !node.data.isChamberBus
                ? (uid: string, paramKey: string) => void handleToggleParamSocket?.(uid, paramKey)
                : undefined,
            ...(mediaPreviewUrl ? { mediaPreviewUrl } : {}),
            ...(mediaPreviewKind ? { mediaPreviewKind } : {}),
            ...(boardPreviewUrl ? { boardSourceUrl: boardPreviewUrl, boardPreviewUrl } : {}),
            ...(effectiveWebSource ? { webSource: effectiveWebSource } : {}),
            ...(webScreenshotUrl ? { webScreenshotUrl } : {}),
            ...(fetchingWebNodeUids[node.id] ? { webFetching: true } : {}),
            onFetchWebSource:
              actionable &&
              mode === "studio" &&
              !node.data.isChamberBus &&
              Boolean(effectiveWebSource)
                ? (uid: string) => void fetchWebSourceNode(uid)
                : undefined,
            ...(effectiveToolIds ? { toolIds: effectiveToolIds } : {}),
            ...(effectiveBrowserConfig ? { browserConfig: effectiveBrowserConfig } : {}),
            ...(effectiveDesktopConfig ? { desktopConfig: effectiveDesktopConfig } : {}),
            ...(effectiveAppSpecialistConfig ? { appSpecialistConfig: effectiveAppSpecialistConfig } : {}),
            ...(effectiveTriggerConfig ? { triggerConfig: effectiveTriggerConfig } : {}),
            ...(scriptCodePreview ? { scriptCodePreview } : {}),
            ...(isOutBusWithOutputs ? { busPinOutputs: chamberBusPinOutputs } : {}),
            resolvedAttachments,
            mediaBaseUrl: server.connection.baseUrl,
            ...(mediaTicket ? { mediaTicket } : {}),
            mediaGraphId: topology.id,
            interactionStore,
            dropConnectHighlight: dropHoverNodeUid === node.id,
            editingAppearance: mode === "studio" && editingDesignNodeUid === node.id,
            multiSelectActive,
            onExitAppearanceEdit: () => setEditingDesignNodeUid(null),
            onToggleCollapse: actionable && !node.data.isChamberBus ? () => toggleCollapseNode(node.id) : undefined,
            onResetSession: supportsSessionReset ? () => void resetNodeSession(node.id) : undefined,
            onPatchNodeConfig:
              actionable && mode === "studio" && !node.data.isChamberBus
                ? (patch: Partial<NodeConfig>, label?: string) => void patchNodeConfigInline(node.id, patch, label)
                : undefined,
            onQuickRun: actionable && node.data.isExecutable ? () => void quickRunNode(node.id) : undefined,
            onSpawnChildCommander:
              actionable &&
              mode === "studio" &&
              (node.data.authorityRole === "commander" || node.data.authorityRole === "assistant")
                ? () => void spawnChildCommanderRef.current?.(node.id)
                : undefined,
            onSpawnChildWorker:
              actionable && mode === "studio" && node.data.authorityRole === "commander"
                ? () => void spawnChildWorkerRef.current?.(node.id)
                : undefined,
            onOpenMissionRoom:
              actionable && node.data.authorityRole === "commander" && hasMissionRoom
                ? () => propsRef.current.onOpenMissionRoom?.()
                : undefined,
            onOpenAssistant: actionable
              ? () => {
                  const open = propsRef.current.onOpenAssistant;
                  if (open) {
                    open(
                      pickLocale(
                        localeRef.current,
                        `请优化节点「${node.data.label}」的指令与验收标准。`,
                        `Optimize the prompt and acceptance criteria for node "${node.data.label}".`,
                      ),
                    );
                  } else {
                    interactionStore.notify(
                      pickLocale(localeRef.current, "当前页面暂不可用 AI 助手", "AI Assistant is unavailable on this page"),
                      "info",
                    );
                  }
                }
              : undefined,
            onOpenEditor: actionable
              ? () => {
                  interactionStore.selectNode(node.id);
                  propsRef.current.onOpenEditor?.(node.id);
                }
              : undefined,
            onAnnotateImage:
              actionable && mediaPreviewUrl && mediaPreviewKind === "image"
                ? () => {
                    interactionStore.selectNode(node.id);
                    propsRef.current.onAnnotateNodeImage?.({
                      nodeUid: node.id,
                      imageUrl: mediaPreviewUrl,
                      title: node.data.label,
                    });
                  }
                : undefined,
            onOpenInspector: actionable
              ? () => {
                  interactionStore.selectNode(node.id);
                  propsRef.current.onOpenInspector?.(node.id, node.data.isChamberBus ? "io" : undefined);
                }
              : undefined,
            onOpenOutput: actionable
              ? () => {
                  interactionStore.selectNode(node.id);
                  propsRef.current.onOpenInspector?.(node.id, "slots");
                }
              : undefined,
            onAddChamberPin:
              actionable && node.data.isChamberBus && mode === "studio"
                ? () => void addChamberBusPinRef.current?.(node.data.isChamberBus!)
                : undefined,
            onRemoveChamberPin:
              actionable && node.data.isChamberBus && mode === "studio"
                ? (pinId: string) => void removeChamberBusPinRef.current?.(node.data.isChamberBus!, pinId)
                : undefined,
            onEnterChamber:
              actionable && node.data.isChamber
                ? () => {
                    setContextMenu(null);
                    setEditingDesignNodeUid(null);
                    interactionStore.selectNode(null);
                    setChamberPath((prev) => [...prev, node.id]);
                    setTimeout(() => fitCanvasViewRef.current({ duration: 180 }), 60);
                  }
                : undefined,
            onAutoFitMediaSize: actionable
              ? (naturalW: number, naturalH: number) => {
                  const fitted = computeMediaAspectSize(naturalW, naturalH);
                  const cur = layoutStore.getSnapshot().nodes[node.id];
                  if (cur && cur.w === fitted.width && cur.h === fitted.height) return;
                  layoutStore.setNodesPositions(
                    {
                      [node.id]: {
                        x: cur?.x ?? node.position.x,
                        y: cur?.y ?? node.position.y,
                        w: fitted.width,
                        h: fitted.height,
                      },
                    },
                    { persist: true },
                  );
                }
              : undefined,
            onFitMediaAspect: actionable
              ? (naturalW: number, naturalH: number) => {
                  const fitted = computeMediaAspectSize(naturalW, naturalH);
                  const cur = layoutStore.getSnapshot().nodes[node.id];
                  layoutStore.setNodesPositions(
                    {
                      [node.id]: {
                        x: cur?.x ?? node.position.x,
                        y: cur?.y ?? node.position.y,
                        w: fitted.width,
                        h: fitted.height,
                      },
                    },
                    { persist: true },
                  );
                  interactionStore.notify(
                    pickLocale(
                      localeRef.current,
                      `已按媒体原始比例适配为 ${fitted.width}×${fitted.height}`,
                      `Fitted to original media aspect ratio (${fitted.width}×${fitted.height})`,
                    ),
                    "info",
                  );
                }
              : undefined,
            onRotateOrientation: actionable
              ? () => {
                  if (chamberPathRef.current.length > 0) {
                    const current = activeLayoutNodes[node.id]?.orientation ?? 0;
                    const next = nextOrientation(current);
                    void mutateActiveChamberRef.current?.((ctx) => {
                      const prevEntry = ctx.layout?.nodes[node.id] ?? {
                        x: node.position.x,
                        y: node.position.y,
                        w: node.width ?? FLOW_NODE_WIDTH,
                        h: node.height ?? FLOW_NODE_HEIGHT,
                      };
                      const nextLayout = ctx.layout
                        ? { ...ctx.layout, nodes: { ...ctx.layout.nodes, [node.id]: { ...prevEntry, orientation: next } } }
                        : { schemaVersion: 1 as const, graphId: ctx.graph.id, nodes: { [node.id]: { ...prevEntry, orientation: next } } };
                      return { graph: ctx.graph, layout: nextLayout };
                    }, `旋转子流程内端口朝向至 ${next}°`);
                    interactionStore.notify(
                      pickLocale(localeRef.current, `端口朝向已旋转至 ${next}°`, `Port orientation rotated to ${next}°`),
                      "info",
                    );
                    return;
                  }
                  const current = layoutStore.getSnapshot().nodes[node.id]?.orientation ?? 0;
                  const next = nextOrientation(current);
                  layoutStore.setNodePresentation(node.id, { orientation: next }, { persist: true });
                  interactionStore.notify(
                    pickLocale(localeRef.current, `端口朝向已旋转至 ${next}°`, `Port orientation rotated to ${next}°`),
                    "info",
                  );
                }
              : undefined,
            onFocus: actionable ? () => interactionStore.openFocusNode(node.id) : undefined,
            onPin: actionable && node.data.isExecutable ? () => void pinNode(node.id) : undefined,
            onResizeNode: (uid: string, params: { width: number; height: number; x?: number; y?: number }) => {
              const minW = node.data.shape === "compact" ? 168 : node.data.shape === "media" ? MEDIA_NODE_MIN_W : 240;
              const minH = node.data.shape === "compact" ? 60 : node.data.shape === "media" ? MEDIA_NODE_MIN_H : 124;
              const gridResizeDelta = (() => {
                if (!node.data.geometry) return undefined;
                const cellSize = node.data.geometry.cellSize ?? 28;
                const baseCompiled = compileNodeGeometry(node.data.geometry, {
                  orientation: node.data.orientation ?? 0,
                  collapsed: Boolean(node.data.collapsed),
                });
                const cols = Math.max(-4, Math.min(12, Math.round((params.width - baseCompiled.width) / cellSize)));
                const rows = Math.max(-4, Math.min(12, Math.round((params.height - baseCompiled.height) / cellSize)));
                return { cols, rows };
              })();
              const box = {
                x: typeof params.x === "number" ? params.x : node.position.x,
                y: typeof params.y === "number" ? params.y : node.position.y,
                w: Math.max(minW, Math.round(params.width)),
                h: Math.max(minH, Math.round(params.height)),
                sizeCustomized: true,
                ...(gridResizeDelta ? { gridResizeDelta } : {}),
              };
              if (chamberPathRef.current.length > 0) {
                void mutateActiveChamberRef.current?.((ctx) => {
                  const prevEntry = ctx.layout?.nodes[uid] ?? box;
                  const nextLayout = ctx.layout
                    ? { ...ctx.layout, nodes: { ...ctx.layout.nodes, [uid]: { ...prevEntry, ...box } } }
                    : { schemaVersion: 1 as const, graphId: ctx.graph.id, nodes: { [uid]: { ...prevEntry, ...box } } };
                  return { graph: ctx.graph, layout: nextLayout };
                }, `调整子流程内 ${uid} 尺寸`);
                return;
              }
              // Wave 7/8/12/N3：拉伸结束立即写入 layout（含 x/y/w/h 与弹性网格增量 gridResizeDelta），500ms 防抖回写 graph.save_layout。
              layoutStore.setNodesPositions(
                {
                  [uid]: box,
                },
                { persist: true },
              );
            },
          },
        };
      }) as Array<FlowNode | WiringFlowNodeType>,
    [built.nodes, activeTopology, activeLayoutNodes, prefabsById, prefabsMap, relayGroups, relayGroupByKey, wiringRuntimeFlow, activePeekRelayGroupKey, focusNodeCenterByUid, chamberBusPinOutputs, dropHoverNodeUid, editingDesignNodeUid, multiSelectActive, breakpointSnap, mode, hasMissionRoom, quickRunNode, pinNode, resetNodeSession, toggleCollapseNode, patchNodeConfigInline, handleUpdateExposedControl, handleToggleParamSocket, fetchWebSourceNode, fetchingWebNodeUids, interactionStore, layoutStore, resolveMediaUrl],
  );


  return { flowNodes };
}
