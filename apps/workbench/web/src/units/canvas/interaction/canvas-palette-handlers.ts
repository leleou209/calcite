/**
 * U04 Layer 4 · Wire-drop quick creation, command palette handlers, pending prefab placement & auto-collection gate.
 */
import type { FlowCanvasCtx } from "../view/canvas-ctx-type.ts";
import { type Prefab, type NodeConfig, type MediaAttachment, type PortDef } from "../../../types.ts";
import { buildWiringPorts } from "../../../lib/wiring-ui.ts";
import {
  isChamberBusUid,
  parseRailEmptyHandleId,
  planGrowOutputPort,
  planWireConnection,
} from "../../../lib/port-wiring.ts";
import { FLOW_NODE_WIDTH, FLOW_NODE_HEIGHT, handlesForNode } from "../../../lib/flow-graph.ts";
import { readThemePrefs, isDarkTheme, writeThemePrefs } from "../../../lib/theme-prefs.ts";
import { getNodeKindSpec } from "../../../lib/node-kind-registry.ts";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { computeLayeredLayout } from "../../../lib/auto-layout.ts";
import { edgeKindForOutputPort, edgeKindForSourceHandle } from "../../../lib/flow-graph.ts";
import { buildScenarioMacroOps, type ScenarioStarterId } from "../../../features/graphs/scenario-templates.ts";
import { nextRelayGroupIdentity } from "../../../lib/wiring-ui.ts";
import { hostnameLabelFromUrl } from "./canvas-dnd.ts";
import { defaultSizeForNode } from "../../../lib/canvas-constants.ts";
import { groupPrefabsByKind, resolveNodeClass } from "../../../lib/node-kind-registry.ts";
import { collectionKindForProducerAttachments, planAutoCollectionGate } from "../../../lib/collection-logic.ts";
import {
  activePlacementRects,
  computeSequentialPalettePoint,
  estimatePrefabPlacementSize,
} from "../../../lib/canvas-placement-ux.ts";
import { localizeNodeClass, localizePrefab, pickLocale } from "../../../lib/i18n.ts";
import type { CanvasCommandId } from "../../../components/CanvasCommandPalette.tsx";
import type { NodeInstance } from "../../../types.ts";
import { newUid } from "./canvas-selection.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function useCanvasPaletteHandlers(ctx: FlowCanvasCtx) {
  const {
    prefabs,
    prefabsById,
    prefabsByIdRef,
    prefabsMap,
    topology,
    topologyRef,
    activeTopologyRef,
    chamberPathRef,
    activeLayoutNodes,
    layoutStore,
    layoutState,
    interactionStore,
    locale,
    localeRef,
    mode,
    props,
    propsRef,
    server,
    applyOps,
    mutateActiveChamber,
    connectNodesSmart,
    createNodeAtPoint,
    ensureClickAddedNodeVisible,
    viewportCenterPoint,
    wireDropMenu,
    setWireDropMenu,
    cmdPaletteSpawnPos,
    setCmdPaletteSpawnPos,
    setCmdPaletteOpen,
    setLibraryOpen,
    libraryCategory,
    libraryQuery,
    autoLayout,
    fitCanvasView,
    deleteNodesByIds,
    toggleBypassSelectedNodes,
    wrapSelectedIntoChamber,
    addRelayPairAt,
    canvasRef,
    screenToFlowPosition,
    submitQuickRunRef,
    autoCollectionRunRef,
    autoCollectionInitializedRef,
    autoCollectionGraphIdRef,
    placingPendingPrefabRef,
    built,
    builtNodesRef,
  activeTopology,
  fitCanvasViewRef,
  theme,
  setLibraryQuery,
  setLibraryCategory,
  setCollectionEditorUid,
  extractCollectionItem,
  extractCollectionItemRef,
  displayedRunView,
} = ctx;

  const handleWireDropSelectPrefab = useCallback(
    async (prefab: Prefab): Promise<void> => {
      const pending = wireDropMenu;
      if (!pending) return;
      setWireDropMenu(null);

      let customOverrides: Partial<NodeConfig> | undefined;
      let forcedTargetPort: string | undefined;
      if (pending.fromHandleType === "source" && prefab.id === "builtin:wiring-relay-in") {
        const identity = nextRelayGroupIdentity(activeTopologyRef.current, prefabsMap);
        const chId = "ch_1";
        const w = {
          kind: "relay_in" as const,
          groupId: identity.groupId,
          groupName: identity.groupName,
          color: identity.color,
          channels: [{ id: chId, label: pending.sourceNodeLabel, dataType: pending.portDataType }],
        };
        customOverrides = {
          label: identity.groupName,
          nodeClass: "wiring",
          wiring: w,
          ports: buildWiringPorts(w),
        };
        forcedTargetPort = `in_${chId}`;
      }

      const dropPoint = {
        x: pending.flowPos.x + (pending.fromHandleType === "source" ? 96 : -96),
        y: pending.flowPos.y,
      };

      const emptyDir = parseRailEmptyHandleId(pending.fromHandleId);
      let resolvedEmptyHandleId: string | undefined;
      if (emptyDir) {
        const originNode = activeTopologyRef.current.nodes[pending.fromNodeId];
        const originBuilt = built.nodes.find((n) => n.id === pending.fromNodeId);
        if (originNode) {
          const originPrefab = originNode.prefabId ? prefabsByIdRef.current[originNode.prefabId] : undefined;
          const originConfig: Partial<NodeConfig> = { ...(originPrefab?.defaults ?? {}), ...originNode.overrides };
          const originHandles = originBuilt
            ? handlesForNode(originNode, originBuilt.data.category, originBuilt.data.ports, {
                isBoard: originBuilt.data.isBoardNode,
                sourceMode: originBuilt.data.sourceMode,
                authorityRole: originConfig.authority?.role,
              })
            : null;
          let patchedPorts: NodeConfig["ports"] | undefined;
          if (emptyDir === "out") {
            const existingOutputs: PortDef[] =
              Array.isArray(originConfig.ports?.outputs) && originConfig.ports!.outputs!.length > 0
                ? originConfig.ports!.outputs!
                : (originHandles?.sources ?? []).map((h) => ({
                    id: h.id,
                    label: h.rawLabel ?? h.label,
                    dataType: h.dataType ?? "any",
                    role: (h.role as PortDef["role"]) ?? "normal",
                    origin: h.origin ?? "declared",
                  }));
            const grown = planGrowOutputPort(existingOutputs, { dataType: "any" });
            resolvedEmptyHandleId = grown.createdPort.id;
            patchedPorts = { ...(originConfig.ports ?? {}), outputs: grown.nextOutputs };
          } else {
            const existingInputs: PortDef[] =
              Array.isArray(originConfig.ports?.inputs) && originConfig.ports!.inputs!.length > 0
                ? originConfig.ports!.inputs!
                : (originHandles?.targets ?? []).map((h) => ({
                    id: h.id,
                    label: h.rawLabel ?? h.label,
                    dataType: h.dataType ?? "any",
                    role: (h.role as PortDef["role"]) ?? "required",
                    origin: h.origin ?? "declared",
                  }));
            const plan = planWireConnection({
              sourceUid: "__new_node__",
              sourceLabel: prefab.name,
              sourceType: prefab.defaults?.ports?.outputs?.[0]?.dataType ?? "text",
              targetNode: originNode,
              targetConfig: originConfig,
              targetExistingInputs: existingInputs,
              targetExistingIncomingEdges: [],
              explicitTargetPortId: pending.fromHandleId ?? undefined,
            });
            if (plan.ok && plan.targetPortId && plan.nextInputs) {
              resolvedEmptyHandleId = plan.targetPortId;
              patchedPorts = { ...(originConfig.ports ?? {}), inputs: plan.nextInputs };
            }
          }
          if (patchedPorts) {
            if (chamberPathRef.current.length > 0) {
              await mutateActiveChamber((chamberCtx) => ({
                graph: {
                  ...chamberCtx.graph,
                  nodes: {
                    ...chamberCtx.graph.nodes,
                    [pending.fromNodeId]: {
                      ...originNode,
                      overrides: { ...originNode.overrides, ports: patchedPorts },
                    },
                  },
                },
                layout: chamberCtx.layout,
              }), `子流程内空槽位生长端口 ${pending.fromNodeId}`);
            } else {
              await applyOps(
                [{ op: "patch_node_overrides", uid: pending.fromNodeId, patch: { ports: patchedPorts } }],
                `空槽位生长端口 ${pending.fromNodeId}`,
              );
            }
          }
        }
      }

      await createNodeAtPoint(
        prefab,
        dropPoint,
        customOverrides,
        undefined,
        (createdUid: string, effectiveOverrides: Partial<NodeConfig> | undefined, inheritedDefaults: Partial<NodeConfig> | undefined) => {
          const mergedConfig = { ...inheritedDefaults, ...(effectiveOverrides ?? {}) };
          if (pending.fromHandleType === "source") {
            const effectiveFromHandle = resolvedEmptyHandleId ?? pending.fromHandleId;
            const originNode = activeTopologyRef.current.nodes[pending.fromNodeId];
            const originBuilt = built.nodes.find((n) => n.id === pending.fromNodeId);
            const originPrefab = originNode?.prefabId ? prefabsByIdRef.current[originNode.prefabId] : undefined;
            const originCfg: Partial<NodeConfig> = originNode ? { ...(originPrefab?.defaults ?? {}), ...originNode.overrides } : {};
            const originHandles =
              originNode && originBuilt
                ? handlesForNode(originNode, originBuilt.data.category, originBuilt.data.ports, {
                    isBoard: originBuilt.data.isBoardNode,
                    sourceMode: originBuilt.data.sourceMode,
                    authorityRole: originCfg.authority?.role,
                  })
                : null;
            const srcSpec = !resolvedEmptyHandleId
              ? (originHandles?.sources.find((h) => h.id === pending.fromHandleId) ?? originHandles?.sources[0])
              : undefined;
            const fromPort =
              effectiveFromHandle && !["required", "pass", "reject", "error"].includes(effectiveFromHandle)
                ? effectiveFromHandle
                : undefined;
            const kind = resolvedEmptyHandleId
              ? "required"
              : srcSpec
                ? edgeKindForOutputPort({ id: srcSpec.id, role: srcSpec.role })
                : edgeKindForSourceHandle(pending.fromHandleId);
            const conditionRoute = kind === "conditional" ? (srcSpec?.routeKey || srcSpec?.id || "*") : undefined;
            const firstInput = mergedConfig.ports?.inputs?.[0];
            const toPort = forcedTargetPort ?? (firstInput && firstInput.id !== "in" ? firstInput.id : undefined);
            return {
              id: newUid("e"),
              from: pending.fromNodeId,
              to: createdUid,
              ...(fromPort ? { fromPort } : {}),
              ...(toPort ? { toPort } : {}),
              kind,
              ...(conditionRoute ? { conditionRoute } : {}),
              enabled: true,
            };
          }
          const effectiveToHandle = resolvedEmptyHandleId ?? pending.fromHandleId;
          const toPort = effectiveToHandle && effectiveToHandle !== "in" ? effectiveToHandle : undefined;
          const firstOutput = mergedConfig.ports?.outputs?.[0];
          const fromPort = firstOutput && firstOutput.id !== "out" ? firstOutput.id : undefined;
          return {
            id: newUid("e"),
            from: createdUid,
            to: pending.fromNodeId,
            ...(fromPort ? { fromPort } : {}),
            ...(toPort ? { toPort } : {}),
            kind: "required",
            enabled: true,
          };
        },
      );
    },
    [wireDropMenu, prefabsMap, createNodeAtPoint, built.nodes, applyOps, mutateActiveChamber],
  );

  // P1-A：命令面板节点列表、快捷创建与命令执行
  const commandPaletteNodes = useMemo(
    () =>
      built.nodes
        .filter((n) => !isChamberBusUid(n.id))
        .map((n) => ({
          uid: n.id,
          label: n.data.label,
          nodeClass: n.data.nodeClass ?? "agent",
          execMode: activeTopology.nodes[n.id]?.execMode,
        })),
    [built.nodes, activeTopology.nodes],
  );

  const handleCommandPaletteSpawn = useCallback(
    (prefabId: string, pos?: { x: number; y: number } | null): void => {
      const prefab = prefabsByIdRef.current[prefabId];
      if (!prefab) return;
      const placementSize = estimatePrefabPlacementSize(prefab, prefabsByIdRef.current);
      const base = pos ? { x: pos.x, y: pos.y } : viewportCenterPoint(placementSize);
      // P2-4：Ctrl+K / 命令面板新建节点时检查既有节点包围盒与中心距离，冲突则按 (+48, +48) 错开
      const activeNodes = activeTopologyRef.current.nodes;
      const occupiedRects: Array<{ x: number; y: number; w: number; h: number }> = [];
      for (const bn of builtNodesRef.current) {
        if (activeNodes[bn.id]?.lifecycle === "archived") continue;
        occupiedRects.push({
          x: bn.position.x,
          y: bn.position.y,
          w: bn.width ?? FLOW_NODE_WIDTH,
          h: bn.height ?? FLOW_NODE_HEIGHT,
        });
      }
      for (const [uid, entry] of Object.entries(activeLayoutNodes)) {
        if (activeNodes[uid]?.lifecycle === "archived") continue;
        if (occupiedRects.some((r) => Math.abs(r.x - entry.x) < 1 && Math.abs(r.y - entry.y) < 1)) continue;
        occupiedRects.push({
          x: entry.x,
          y: entry.y,
          w: entry.w ?? FLOW_NODE_WIDTH,
          h: entry.h ?? FLOW_NODE_HEIGHT,
        });
      }
      const w = placementSize.width ?? FLOW_NODE_WIDTH;
      const h = placementSize.height ?? FLOW_NODE_HEIGHT;
      const collidesAtCenter = (cx: number, cy: number): boolean => {
        const left = cx - w / 2;
        const top = cy - h / 2;
        return occupiedRects.some((r) => {
          const nearOrigin = Math.abs(r.x - left) < 48 && Math.abs(r.y - top) < 48;
          const overlapBox = left < r.x + r.w - 24 && left + w > r.x + 24 && top < r.y + r.h - 24 && top + h > r.y + 24;
          return nearOrigin || overlapBox;
        });
      };
      let target = base;
      for (let attempt = 1; attempt <= 24 && collidesAtCenter(target.x, target.y); attempt++) {
        target = { x: base.x + attempt * 48, y: base.y + attempt * 48 };
      }
      void createNodeAtPoint(prefab, target, undefined, (uid: string) => {
        ensureClickAddedNodeVisible(uid, placementSize);
      });
    },
    [activeLayoutNodes, createNodeAtPoint, ensureClickAddedNodeVisible, viewportCenterPoint],
  );

  const insertScenarioMacro = useCallback(
    async (scenarioId: ScenarioStarterId): Promise<void> => {
      const anchor = viewportCenterPoint({ width: 280, height: 160 });
      const plan = buildScenarioMacroOps({
        scenarioId,
        anchor: { x: Math.max(40, anchor.x - 360), y: Math.max(40, anchor.y - 120) },
        topology: activeTopologyRef.current,
        prefabsById: prefabsByIdRef.current,
        locale: localeRef.current,
      });
      if (plan.ops.length === 0) return;
      layoutStore.setNodesPositions(plan.positions, { persist: true, recordUndo: true });
      await layoutStore.flush();
      const ok = await applyOps(plan.ops, plan.label);
      if (ok) {
        interactionStore.setSelectedNodes([]);
        interactionStore.notify(plan.label, "success");
        setTimeout(() => fitCanvasViewRef.current({ duration: 260 }), 60);
      }
    },
    [applyOps, interactionStore, layoutStore, viewportCenterPoint],
  );

  const handleExecuteCommand = useCallback(
    (cmdId: CanvasCommandId): void => {
      if (cmdId === "auto_layout") {
        const result = computeLayeredLayout(topologyRef.current, layoutStore.getSnapshot().nodes, {
          nodeWidth: FLOW_NODE_WIDTH,
          nodeHeight: FLOW_NODE_HEIGHT,
        });
        layoutStore.setNodesPositions(result.positions, { recordUndo: true, snap: true });
        setTimeout(() => fitCanvasViewRef.current({ duration: 320 }), 40);
        interactionStore.notify(pickLocale(localeRef.current, "已一键排版，布局已本地保存", "Auto layout applied and saved locally"), "success");
      } else if (cmdId === "fit_view") {
        fitCanvasViewRef.current({ duration: 260 });
      } else if (cmdId === "toggle_browser") {
        window.dispatchEvent(new CustomEvent("calcite:toggle-browser-dock"));
      } else if (cmdId === "save_snapshot") {
        window.dispatchEvent(new CustomEvent("calcite:save-snapshot"));
      } else if (cmdId === "open_blackboard") {
        window.dispatchEvent(new CustomEvent("calcite:open-blackboard"));
      } else if (cmdId === "open_assistant") {
        propsRef.current.onOpenAssistant?.();
      } else if (cmdId === "open_missions") {
        propsRef.current.onOpenMissionRoom?.();
      } else if (cmdId === "open_model_settings") {
        propsRef.current.onOpenModelSettings?.();
      } else if (cmdId === "macro_langgraph_react") {
        void insertScenarioMacro("langgraph_react_agent");
      } else if (cmdId === "macro_copy_image_video") {
        void insertScenarioMacro("copy_image_to_video");
      } else if (cmdId === "macro_supervised_diffusion") {
        void insertScenarioMacro("supervised_diffusion_swarm");
      } else if (cmdId === "toggle_theme") {
        const cur = readThemePrefs();
        const toLight = isDarkTheme(theme);
        const nextPresetId = toLight ? "sky-blue" : "midnight-ink";
        writeThemePrefs({
          ...cur,
          presetId: nextPresetId,
          schemePreference: toLight ? "light" : "dark",
          activePersonalityId: undefined,
          customCanvasBg: undefined,
          customDotColor: undefined,
          customAccentColor: undefined,
          palette: undefined,
        });
        interactionStore.notify(
          nextPresetId === "midnight-ink"
            ? pickLocale(localeRef.current, "已切换至夜间暗色主题", "Switched to Dark Theme")
            : pickLocale(localeRef.current, "已切换至浅色主题", "Switched to Light Theme"),
          "info",
        );
      } else if (cmdId === "run_graph") {
        void submitQuickRunRef.current?.({ instant: true });
      }
    },
    [insertScenarioMacro, interactionStore, layoutStore, theme],
  );

  const addPrefab = useCallback(
    async (prefab: Prefab): Promise<void> => {
      const placementSize = estimatePrefabPlacementSize(prefab, prefabsByIdRef.current);
      const ok = await createNodeAtPoint(prefab, viewportCenterPoint(placementSize), undefined, (uid: string) => {
        ensureClickAddedNodeVisible(uid, placementSize);
      });
      if (ok) {
        setLibraryOpen(false);
        setLibraryQuery("");
        setLibraryCategory("all");
      }
    },
    [createNodeAtPoint, ensureClickAddedNodeVisible, viewportCenterPoint],
  );

  // 工厂 → 画布双向工作流：收到 pendingPlacePrefabId 时自动在当前视口中心落位并消费标记。
  useEffect(() => {
    const pendingId = props.pendingPlacePrefabId?.trim();
    if (!pendingId) {
      placingPendingPrefabRef.current = null;
      return;
    }
    if (mode !== "studio") return;
    const prefab = prefabs.find((p) => p.id === pendingId);
    if (!prefab) return;
    if (placingPendingPrefabRef.current === pendingId) return;
    placingPendingPrefabRef.current = pendingId;
    propsRef.current.onConsumePendingPlacePrefab?.();
    const placementSize = estimatePrefabPlacementSize(prefab, prefabsByIdRef.current);
    void createNodeAtPoint(prefab, viewportCenterPoint(placementSize), undefined, (uid: string) => {
      ensureClickAddedNodeVisible(uid, placementSize);
    }).finally(() => {
      if (placingPendingPrefabRef.current === pendingId) {
        placingPendingPrefabRef.current = null;
      }
    });
  }, [props.pendingPlacePrefabId, mode, prefabs, createNodeAtPoint, ensureClickAddedNodeVisible, viewportCenterPoint]);

  // 内置浏览器停靠栏「固定为网页资源节点」事件：在视口中心创建 builtin:source-web（默认浏览器模式）。
  useEffect(() => {
    const onCreateWebSource = (event: Event): void => {
      const detail = (event as CustomEvent<{ url?: string }>).detail;
      const rawUrl = typeof detail?.url === "string" ? detail.url.trim() : "";
      if (!rawUrl || !/^https?:\/\/\S+$/i.test(rawUrl)) return;
      if (mode !== "studio") {
        interactionStore.notify(
          pickLocale(localeRef.current, "运行视图只读，切回编辑视图后再创建网页资源节点", "Run view is read-only; switch to Studio to create Web Source nodes"),
          "warn",
        );
        return;
      }
      const webPrefab = prefabs.find((p) => p.id === "builtin:source-web");
      if (!webPrefab) {
        interactionStore.notify(
          pickLocale(localeRef.current, "当前工作区缺少「网页资源」内置模板", 'Built-in "Web Source" prefab is missing in this workspace'),
          "warn",
        );
        return;
      }
      const placementSize = estimatePrefabPlacementSize(webPrefab, prefabsByIdRef.current);
      void createNodeAtPoint(
        webPrefab,
        viewportCenterPoint(placementSize),
        {
          label: hostnameLabelFromUrl(rawUrl, localeRef.current),
          source: {
            active: true,
            mode: "web",
            supply: "infinite",
            web: {
              url: rawUrl,
              fetchMode: "browser",
              refreshPolicy: "cached",
              includeScreenshot: true,
              maxChars: 30000,
            },
          },
        },
        (uid: string) => ensureClickAddedNodeVisible(uid, placementSize),
      );
    };
    window.addEventListener("calcite:create-web-source", onCreateWebSource);
    return () => window.removeEventListener("calcite:create-web-source", onCreateWebSource);
  }, [mode, prefabs, createNodeAtPoint, ensureClickAddedNodeVisible, viewportCenterPoint, interactionStore]);

  useEffect(() => {
    const onOpenCollection = (event: Event): void => {
      const uid = String((event as CustomEvent<{ nodeUid?: string }>).detail?.nodeUid ?? "").trim();
      if (!uid) return;
      setCollectionEditorUid(uid);
    };
    const onExtractCollectionItem = (event: Event): void => {
      const detail = (event as CustomEvent<{ nodeUid?: string; item?: MediaAttachment; remove?: boolean }>).detail;
      const uid = String(detail?.nodeUid ?? "").trim();
      if (!uid || !detail?.item) return;
      void extractCollectionItemRef.current?.(uid, detail.item, detail.remove === true);
    };
    window.addEventListener("calcite:open-collection-editor", onOpenCollection);
    window.addEventListener("calcite:extract-collection-item", onExtractCollectionItem);
    return () => {
      window.removeEventListener("calcite:open-collection-editor", onOpenCollection);
      window.removeEventListener("calcite:extract-collection-item", onExtractCollectionItem);
    };
  }, []);

  useEffect(() => {
    const runId = displayedRunView?.runId;
    if (!runId) return;
    const graphId = activeTopology.id;
    const gate = planAutoCollectionGate(
      {
        graphId: autoCollectionGraphIdRef.current,
        initialized: autoCollectionInitializedRef.current !== null,
        lastRunId: autoCollectionRunRef.current,
      },
      graphId,
      runId,
      displayedRunView.status ?? "",
    );
    autoCollectionGraphIdRef.current = gate.state.graphId;
    autoCollectionInitializedRef.current = gate.state.initialized
      ? gate.action === "baseline"
        ? runId
        : (autoCollectionInitializedRef.current ?? "")
      : null;
    autoCollectionRunRef.current = gate.state.lastRunId;
    if (gate.action !== "process") return;
    const candidates = built.nodes.filter((node) => {
      const attachments = Array.isArray(node.data.attachments) ? node.data.attachments : [];
      const hasAnnotationPair = attachments.some(
        (item) =>
          String(item.id ?? "").startsWith("board_") ||
          /annotated|标注/i.test(String(item.name ?? item.uri ?? "")),
      );
      return (
        node.data.runState === "complete" &&
        node.data.nodeClass !== "collection" &&
        (node.data.nodeClass !== "resource" || hasAnnotationPair) &&
        !node.data.isChamberBus &&
        attachments.length >= 2
      );
    });
    if (candidates.length === 0) return;
    const ops: Array<Record<string, unknown>> = [];
    const positions: Record<string, { x: number; y: number; w: number; h: number }> = {};
    for (const producer of candidates) {
      const items = producer.data.attachments ?? [];
      if (items.length < 2) continue;
      const producerNode = activeTopologyRef.current.nodes[producer.id];
      if (!producerNode) continue;
      const kind = collectionKindForProducerAttachments(items, producer.data.nodeClass);
      const existing = Object.values(activeTopologyRef.current.nodes).find(
        (node) =>
          node.lifecycle === "active" &&
          node.overrides.collection?.autoFromProducerUid === producer.id,
      );
      if (existing) {
        const collection = existing.overrides.collection;
        if (collection?.autoMode === "live") {
          const existingItems = JSON.stringify(collection.items ?? []);
          const nextItems = JSON.stringify(items);
          if (existingItems !== nextItems || collection.kind !== kind) {
            ops.push({
              op: "patch_node_overrides",
              uid: existing.uid,
              patch: { collection: { ...collection, kind, items } },
            });
          }
        }
        continue;
      }
      const baseUid = `collection_auto_${producer.id}`.replace(/[^a-zA-Z0-9_]+/g, "_");
      let autoUid = baseUid;
      const occupied = activeTopologyRef.current.nodes[autoUid];
      if (occupied && occupied.overrides.collection?.autoFromProducerUid !== producer.id) {
        let hash = 2166136261;
        for (let index = 0; index < producer.id.length; index += 1) {
          hash ^= producer.id.charCodeAt(index);
          hash = Math.imul(hash, 16777619);
        }
        autoUid = `${baseUid}_${(hash >>> 0).toString(36)}`;
      }
      if (activeTopologyRef.current.nodes[autoUid]) continue;
      const prefabId =
        kind === "album"
          ? "builtin:album"
          : kind === "document"
            ? "builtin:document-basket"
            : kind === "basket"
              ? "builtin:output-basket"
              : kind === "shelf"
                ? "builtin:resource-shelf"
                : "builtin:folder";
      const producerLayout = layoutStore.getSnapshot().nodes[producer.id];
      const x = (producerLayout?.x ?? producer.position.x) + (producerLayout?.w ?? producer.width) + 120;
      const y = producerLayout?.y ?? producer.position.y;
      positions[autoUid] = { x, y, w: 320, h: 240 };
      ops.push({
        op: "instantiate_prefab",
        prefabId,
        uid: autoUid,
        overrides: {
          label: `${String(producerNode.overrides.label ?? producer.data.label ?? producer.id)} · 自动集合`,
          collection: {
            kind,
            title: `${String(producerNode.overrides.label ?? producer.data.label ?? producer.id)} · 自动集合`,
            items,
            autoFromProducerUid: producer.id,
            autoMode: "live",
          },
        },
      });
      // delivery/sink 没有输出口；此时只建产物篮，不硬造不存在的 "required" 端口边。
      const sourcePort = producer.data.ports?.outputs?.[0]?.id;
      if (sourcePort) {
        ops.push({
          op: "add_edge",
          edge: {
            id: `auto_collection_${producer.id}`,
            from: producer.id,
            fromPort: sourcePort,
            to: autoUid,
            toPort: "in",
            kind: "required",
            enabled: true,
          },
        });
      }
    }
    if (ops.length === 0) return;
    void (async () => {
      const ok = await applyOps(ops, "自动组合多产物集合");
      if (!ok) return;
      if (Object.keys(positions).length > 0) {
        layoutStore.setNodesPositions(positions, { persist: true });
        await layoutStore.flush();
      }
    })();
    // 只在 run 状态切换时触发；内置快照由 ref 去重。
  }, [displayedRunView?.runId, displayedRunView?.status, built.nodes, activeTopology.id, applyOps, layoutStore]);

  const prefabBuckets = useMemo(() => groupPrefabsByKind(prefabs), [prefabs]);

  const visiblePrefabBuckets = useMemo(() => {
    const query = libraryQuery.trim().toLowerCase();
    return prefabBuckets
      .map((bucket) => ({
        ...bucket,
        prefabs: bucket.prefabs.filter((prefab) => {
          if (!query) return true;
          const kindTags = [
            prefab.assetKind === "pack" ? "节点包 pack" : "",
            prefab.assetKind === "chamber" || prefab.defaults?.subgraph?.mode === "chamber" ? "子流程 subflow chamber" : "",
            prefab.extendsPrefabId ? "变体 variant" : "",
            ...(prefab.annotation?.tags ?? []),
            prefab.canonical?.nameEn ?? "",
          ].join(" ");
          return `${prefab.name} ${prefab.id} ${prefab.description} ${getNodeKindSpec(prefab.primitive).label} ${kindTags}`
            .toLowerCase()
            .includes(query);
        }),
      }))
      .filter((bucket) => (libraryCategory === "all" || bucket.key === libraryCategory) && bucket.prefabs.length > 0);
  }, [prefabBuckets, libraryQuery, libraryCategory]);

  /** W8-3：资源拖入画布自动检测并生成对应固定类型资源/脚本方格（图/视频/音频/文档/脚本）；拖到绘图/视频节点上时自动接入参考图/首尾帧槽位。 */

  return {
    handleWireDropSelectPrefab,
    commandPaletteNodes,
    handleCommandPaletteSpawn,
    handleExecuteCommand,
    insertScenarioMacro,
    addPrefab,
    prefabBuckets,
    visiblePrefabBuckets,
  };
}
