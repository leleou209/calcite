/**
 * U04 Layer 4 · Hit-testing, smart typed connection pipeline, handleConnect & handleConnectEnd.
 */
import type { FlowCanvasCtx } from "../view/canvas-ctx-type.ts";
import { syncChamberPorts } from "../../../lib/port-wiring.ts";
import { type PortDataType } from "../../../types.ts";
import { useCallback, useEffect } from "react";
import type { Connection } from "@xyflow/react";
import {
  checkPortTypeCompatibility,
  edgeKindForOutputPort,
  edgeKindForSourceHandle,
  handlesForNode,
  planAutoInputPortOnConnect,
} from "../../../lib/flow-graph.ts";
import {
  CHAMBER_INPUT_BUS_UID,
  CHAMBER_OUTPUT_BUS_UID,
  inferOutputDataType,
  isChamberBusUid,
  isChamberNode,
  parseRailEmptyHandleId,
  planGrowOutputPort,
  planWireConnection,
} from "../../../lib/port-wiring.ts";
import { planConnectToWiringNode, resolveNodeWiring, type GraphOpPayload } from "../../../lib/wiring-ui.ts";
import { resolvePrefabDefaults } from "../../../lib/prefab-diff.ts";
import { pickLocale } from "../../../lib/i18n.ts";
import type { EdgeDef, NodeConfig, NodeInstance, PortDef } from "../../../types.ts";
import { localizePortDataTypeLabel, newUid } from "./canvas-selection.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function useCanvasConnectHandlers(ctx: FlowCanvasCtx) {
  const {
    activeTopologyRef,
    chamberPathRef,
    prefabsByIdRef,
    prefabsMap,
    interactionStore,
    localeRef,
    applyOps,
    mutateActiveChamber,
    applyWiringOps,
    connectingFromRef,
    setIsConnecting,
    setDropHoverNodeUid,
    setWireDropMenu,
    canvasRef,
    screenToFlowPosition,
    getNode,
    mode,
    topologyRef,
    activeLayoutNodes,
    builtNodesRef,
    isConnecting,
  activeTopology,
  built,
  prefabs,
  inChamber,
  setContextMenu,
  setCmdPaletteOpen,
} = ctx;

  const findNodeUidAtPoint = useCallback((clientX: number, clientY: number): string | null => {
    if (typeof document === "undefined" || typeof document.elementsFromPoint !== "function") return null;
    const els = document.elementsFromPoint(clientX, clientY);
    for (const el of els) {
      const card = (el as HTMLElement).closest?.("[data-node-uid]") as HTMLElement | null;
      const uid = card?.getAttribute("data-node-uid");
      if (uid) return uid;
    }
    return null;
  }, []);

  useEffect(() => {
    if (!isConnecting) {
      setDropHoverNodeUid(null);
      return;
    }
    const onPointerMove = (event: PointerEvent): void => {
      const from = connectingFromRef.current;
      if (!from || (from.handleType !== "source" && from.handleType !== "target")) {
        setDropHoverNodeUid(null);
        return;
      }
      const hitUid = findNodeUidAtPoint(event.clientX, event.clientY);
      setDropHoverNodeUid(hitUid && hitUid !== from.nodeId ? hitUid : null);
    };
    window.addEventListener("pointermove", onPointerMove);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      setDropHoverNodeUid(null);
    };
  }, [isConnecting, findNodeUidAtPoint]);

  /** 阶段 2/3 统一连线管线：上游类型推导 + 声明槽吸附 / 同类合并 / 异构封包 / 室节点总线引脚演化。 */
  const connectNodesSmart = useCallback(
    async (opts: {
      source: string;
      target: string;
      sourceHandle?: string | null;
      explicitTargetHandle?: string | null;
      packAsPacket?: boolean;
    }): Promise<void> => {
      const { source, target, sourceHandle, explicitTargetHandle, packAsPacket } = opts;
      if (!source || !target || source === target) return;
      const sourceNode = activeTopology.nodes[source];
      const targetNode = activeTopology.nodes[target];
      if (!sourceNode || !targetNode) return;
      if (target === CHAMBER_INPUT_BUS_UID) {
        interactionStore.notify(
          pickLocale(localeRef.current, "子流程入口只能连出到内部步骤，不能作为连线终点", "Chamber Input Bus can only connect outward to inner steps"),
          "warn",
        );
        return;
      }
      if (source === CHAMBER_OUTPUT_BUS_UID) {
        interactionStore.notify(
          pickLocale(localeRef.current, "子流程出口只能接收内部步骤结果，不能作为连线起点", "Chamber Output Bus can only receive outputs from inner steps"),
          "warn",
        );
        return;
      }

      const sourceBuilt = built.nodes.find((n) => n.id === source);
      const targetBuilt = built.nodes.find((n) => n.id === target);
      const sourcePrefab = sourceNode.prefabId ? prefabs.find((p) => p.id === sourceNode.prefabId) : undefined;
      const targetPrefab = targetNode.prefabId ? prefabs.find((p) => p.id === targetNode.prefabId) : undefined;
      const sourceConfig: Partial<NodeConfig> = { ...(sourcePrefab?.defaults ?? {}), ...sourceNode.overrides };
      const targetConfig: Partial<NodeConfig> = { ...(targetPrefab?.defaults ?? {}), ...targetNode.overrides };

      const srcHandles = sourceBuilt
        ? handlesForNode(sourceNode, sourceBuilt.data.category, sourceBuilt.data.ports, {
            isBoard: sourceBuilt.data.isBoardNode,
            sourceMode: sourceBuilt.data.sourceMode,
            authorityRole: sourceConfig.authority?.role,
          })
        : null;
      const tgtHandles = targetBuilt
        ? handlesForNode(targetNode, targetBuilt.data.category, targetBuilt.data.ports, {
            isBoard: targetBuilt.data.isBoardNode,
            sourceMode: targetBuilt.data.sourceMode,
            authorityRole: targetConfig.authority?.role,
          })
        : null;
      const isSourceEmptySlot = parseRailEmptyHandleId(sourceHandle) === "out";
      const isTargetEmptySlot = parseRailEmptyHandleId(explicitTargetHandle) === "in";
      const srcSpec = isSourceEmptySlot
        ? undefined
        : (srcHandles?.sources.find((h) => h.id === sourceHandle) ?? srcHandles?.sources[0]);

      let grownSourcePort: PortDef | null = null;
      let nextSourcePorts: NodeConfig["ports"] | undefined;
      let fromPort =
        !isSourceEmptySlot && sourceHandle && !["required", "pass", "reject", "error"].includes(sourceHandle)
          ? sourceHandle
          : undefined;
      let sourceType = inferOutputDataType(sourceNode, sourceConfig, fromPort ?? srcSpec?.id);
      const sourceIsChamber = isChamberNode(sourceNode, sourceConfig);

      if (isSourceEmptySlot) {
        const sourceExistingOutputs: PortDef[] =
          Array.isArray(sourceConfig.ports?.outputs) && sourceConfig.ports!.outputs!.length > 0
            ? sourceConfig.ports!.outputs!
            : (srcHandles?.sources ?? []).map((h) => ({
                id: h.id,
                label: h.rawLabel ?? h.label,
                dataType: h.dataType ?? "any",
                role: (h.role as PortDef["role"]) ?? "normal",
                ...(h.routeKey ? { routeKey: h.routeKey } : {}),
                ...(h.multiple ? { multiple: true } : {}),
                origin: h.origin ?? "declared",
              }));
        const explicitTargetDef =
          !isTargetEmptySlot && explicitTargetHandle
            ? (targetConfig.ports?.inputs?.find((p) => p.id === explicitTargetHandle) ??
              tgtHandles?.targets.find((h) => h.id === explicitTargetHandle))
            : undefined;
        const inferredOutType: PortDataType =
          explicitTargetDef?.dataType && explicitTargetDef.dataType !== "any"
            ? explicitTargetDef.dataType
            : "any";
        const grown = planGrowOutputPort(sourceExistingOutputs, { dataType: inferredOutType });
        grownSourcePort = grown.createdPort;
        fromPort = grown.createdPort.id;
        sourceType = grown.createdPort.dataType;
        nextSourcePorts = {
          ...(sourceConfig.ports ?? {}),
          outputs: grown.nextOutputs,
        };
      }

      const sourceLabel = sourceBuilt?.data.label ?? String(sourceConfig.label ?? source);
      const targetLabel = targetBuilt?.data.label ?? String(targetConfig.label ?? target);

      // 纯布线元件专属连线：接入集线器/收线盒自动生长新线头，并同步全部同组出线盒！
      const targetWiring = resolveNodeWiring(targetNode, prefabsMap);
      if (targetWiring) {
        const kind = grownSourcePort
          ? "required"
          : srcSpec
            ? edgeKindForOutputPort({ id: srcSpec.id, role: srcSpec.role })
            : edgeKindForSourceHandle(sourceHandle ?? null);
        const conditionRoute = kind === "conditional" ? (srcSpec?.routeKey || srcSpec?.id || "*") : undefined;
        const wirePlan = planConnectToWiringNode({
          topology: activeTopology,
          sourceUid: source,
          sourceNodeLabel: sourceLabel,
          ...(fromPort ? { sourcePortId: fromPort } : {}),
          ...(grownSourcePort?.label
            ? { sourcePortLabel: grownSourcePort.label }
            : srcSpec?.rawLabel
              ? { sourcePortLabel: srcSpec.rawLabel }
              : {}),
          sourceDataType: sourceType,
          targetUid: target,
          ...(!isTargetEmptySlot && explicitTargetHandle ? { explicitTargetPortId: explicitTargetHandle } : {}),
          edgeId: newUid("e"),
          edgeKind: kind,
          ...(conditionRoute ? { conditionRoute } : {}),
          prefabMap: prefabsMap,
        });
        if (wirePlan.ops.length === 0) {
          if (wirePlan.description) interactionStore.notify(wirePlan.description, "warn");
          return;
        }
        const combinedWiringOps: GraphOpPayload[] = [
          ...(nextSourcePorts
            ? [{ op: "patch_node_overrides", uid: source, patch: { ports: nextSourcePorts } }]
            : []),
          ...wirePlan.ops,
        ];
        const ok = await applyWiringOps(combinedWiringOps, wirePlan.description ?? `连线接入 ${targetLabel}`);
        if (ok && wirePlan.createdChannel) {
          interactionStore.notify(
            targetWiring.kind === "relay_in"
              ? pickLocale(
                  localeRef.current,
                  `已收到线头「${wirePlan.createdChannel.label}」，同组出线盒已同步长出同名线头点`,
                  `Added channel "${wirePlan.createdChannel.label}"; paired Relay Senders synced`,
                )
              : pickLocale(
                  localeRef.current,
                  `集线器已新增「${wirePlan.createdChannel.label}」排线通道`,
                  `Added hub channel "${wirePlan.createdChannel.label}"`,
                ),
            "success",
          );
        }
        return;
      }

      const targetIsChamber = isChamberNode(targetNode, targetConfig);
      const targetIsOutputBus = target === CHAMBER_OUTPUT_BUS_UID;

      const existingIncomingEdges = Object.values(activeTopology.edges).filter(
        (edge) => edge.enabled && edge.to === target,
      );
      const targetExistingInputs: PortDef[] =
        Array.isArray(targetConfig.ports?.inputs) && targetConfig.ports!.inputs!.length > 0
          ? targetConfig.ports!.inputs!
          : (tgtHandles?.targets ?? []).map((h) => ({
              id: h.id,
              label: h.label,
              dataType: h.dataType ?? "any",
              role: h.role,
              multiple: h.multiple,
              origin: h.origin ?? "declared",
              delivery: h.delivery,
              bundleMode: h.bundleMode,
            }));

      const plan = planWireConnection({
        sourceUid: source,
        sourceLabel,
        sourceType,
        targetNode,
        targetConfig,
        targetExistingInputs,
        targetExistingIncomingEdges: existingIncomingEdges,
        ...(explicitTargetHandle ? { explicitTargetPortId: explicitTargetHandle } : {}),
        isChamber: targetIsChamber || targetIsOutputBus,
        packAsPacket,
      });

      if (!plan.ok) {
        interactionStore.notify(
          plan.reason ??
            pickLocale(
              localeRef.current,
              "端口类型不兼容，拖到节点主体可自动新建对应输入口",
              "Incompatible port type; drop on node body to auto-create an input port",
            ),
          "warn",
        );
        return;
      }

      const resolvedTargetPortId = plan.targetPortId ?? explicitTargetHandle ?? "in";
      const toPort = resolvedTargetPortId && resolvedTargetPortId !== "in" ? resolvedTargetPortId : undefined;
      const duplicate = Object.values(activeTopology.edges).some(
        (edge) =>
          edge.from === source &&
          edge.to === target &&
          (edge.fromPort ?? "") === (fromPort ?? "") &&
          (edge.toPort ?? "") === (toPort ?? "") &&
          edge.enabled,
      );
      if (duplicate) {
        interactionStore.notify(
          pickLocale(localeRef.current, "这两个端口之间已经有连线了", "These two ports are already connected"),
          "warn",
        );
        return;
      }

      const kind = grownSourcePort
        ? "required"
        : srcSpec
          ? edgeKindForOutputPort({ id: srcSpec.id, role: srcSpec.role })
          : edgeKindForSourceHandle(sourceHandle ?? null);
      const conditionRoute = kind === "conditional" ? (srcSpec?.routeKey || srcSpec?.id || "*") : undefined;
      const edge = {
        id: newUid("e"),
        from: source,
        to: target,
        ...(fromPort ? { fromPort } : {}),
        ...(toPort ? { toPort } : {}),
        kind,
        ...(conditionRoute ? { conditionRoute } : {}),
        enabled: true,
      };

      const needsPassiveSource = targetNode.primitive === "source" && !targetIsOutputBus && targetConfig.source?.active !== false;
      const nextPorts = plan.nextInputs
        ? {
            ...(targetConfig.ports ?? {}),
            inputs: plan.nextInputs,
          }
        : undefined;

      const actionNotice = (): string | null => {
        const typeLabel = localizePortDataTypeLabel(sourceType, localeRef.current);
        if (grownSourcePort && (plan.action === "create_inferred" || plan.action === "create_chamber_pin")) {
          return pickLocale(
            localeRef.current,
            `已为「${sourceLabel}」新增输出接口「${grownSourcePort.label}」，并为「${targetLabel}」新增输入接口`,
            `Added output "${grownSourcePort.label}" on "${sourceLabel}" and input on "${targetLabel}"`,
          );
        }
        if (grownSourcePort) {
          return pickLocale(
            localeRef.current,
            `已为「${sourceLabel}」新增输出接口「${grownSourcePort.label}」并完成连线`,
            `Added output port "${grownSourcePort.label}" on "${sourceLabel}" and wired`,
          );
        }
        if (plan.action === "promote_collection") {
          return pickLocale(localeRef.current, `已合并接入「${targetLabel}」`, `Merged into "${targetLabel}"`);
        }
        if (plan.action === "create_chamber_pin") {
          return targetIsOutputBus
            ? pickLocale(
                localeRef.current,
                `已为子流程出口新增「${plan.targetPort?.label ?? typeLabel}」接口`,
                `Added "${plan.targetPort?.label ?? typeLabel}" pin to Chamber Output`,
              )
            : pickLocale(
                localeRef.current,
                `已为「${targetLabel}」新增输入接口「${plan.targetPort?.label ?? typeLabel}」`,
                `Added input port "${plan.targetPort?.label ?? typeLabel}" on "${targetLabel}"`,
              );
        }
        if (plan.action === "create_inferred" || plan.action === "specialize_default") {
          return pickLocale(
            localeRef.current,
            `已为「${targetLabel}」新增输入接口「${plan.targetPort?.label ?? typeLabel}」`,
            `Added input port "${plan.targetPort?.label ?? typeLabel}" on "${targetLabel}"`,
          );
        }
        if (plan.action === "create_packet" || plan.action === "append_packet") {
          return pickLocale(localeRef.current, `已打包接入「${targetLabel}」`, `Bundled into "${targetLabel}"`);
        }
        return null;
      };

      if (inChamber) {
        const ok = await mutateActiveChamber((ctx) => {
          const nextNodes = { ...ctx.graph.nodes };
          if (nextSourcePorts) {
            let patchedSrc: NodeInstance = {
              ...sourceNode,
              overrides: {
                ...sourceNode.overrides,
                ports: nextSourcePorts,
              },
            };
            if (sourceIsChamber) patchedSrc = syncChamberPorts(patchedSrc, "outer_to_inner", prefabsByIdRef.current);
            nextNodes[source] = patchedSrc;
          }
          if (nextPorts || needsPassiveSource) {
            let patched: NodeInstance = {
              ...targetNode,
              overrides: {
                ...targetNode.overrides,
                ...(nextPorts ? { ports: nextPorts } : {}),
                ...(needsPassiveSource ? { source: { ...(targetConfig.source ?? {}), active: false } } : {}),
              },
            };
            if (targetIsChamber) patched = syncChamberPorts(patched, "outer_to_inner", prefabsByIdRef.current);
            nextNodes[target] = patched;
          }
          return {
            graph: {
              ...ctx.graph,
              nodes: nextNodes,
              edges: { ...ctx.graph.edges, [edge.id]: edge },
            },
            layout: ctx.layout,
          };
        }, `子流程内连线 ${source} → ${target}`);
        if (ok) {
          const note = actionNotice();
          if (note) interactionStore.notify(note, "success");
        }
        return;
      }

      const ops: Array<Record<string, unknown>> = [];
      if (nextSourcePorts) {
        const srcPatch: Record<string, unknown> = { ports: nextSourcePorts };
        if (sourceIsChamber) {
          const syncedSrc = syncChamberPorts(
            { ...sourceNode, overrides: { ...sourceNode.overrides, ports: nextSourcePorts } },
            "outer_to_inner",
            prefabsByIdRef.current,
          );
          if (syncedSrc.overrides.subgraph) srcPatch.subgraph = syncedSrc.overrides.subgraph;
        }
        ops.push({ op: "patch_node_overrides", uid: source, patch: srcPatch });
      }
      if (nextPorts || needsPassiveSource) {
        const patch: Record<string, unknown> = {
          ...(nextPorts ? { ports: nextPorts } : {}),
          ...(needsPassiveSource ? { source: { ...(targetConfig.source ?? {}), active: false } } : {}),
        };
        if (targetIsChamber && nextPorts) {
          const synced = syncChamberPorts(
            { ...targetNode, overrides: { ...targetNode.overrides, ports: nextPorts } },
            "outer_to_inner",
            prefabsByIdRef.current,
          );
          if (synced.overrides.subgraph) patch.subgraph = synced.overrides.subgraph;
        }
        ops.push({ op: "patch_node_overrides", uid: target, patch });
      }
      ops.push({ op: "add_edge", edge });
      const ok = await applyOps(ops, `连线 ${source} → ${target}（${kind}）`);
      if (ok) {
        const note = actionNotice();
        if (note) interactionStore.notify(note, "success");
      }
    },
    [activeTopology, built.nodes, prefabs, inChamber, mutateActiveChamber, applyOps, interactionStore],
  );

  const handleConnect = useCallback(
    async (connection: Connection): Promise<void> => {
      if (!connection.source || !connection.target) return;
      await connectNodesSmart({
        source: connection.source,
        target: connection.target,
        sourceHandle: connection.sourceHandle,
        explicitTargetHandle: connection.targetHandle,
      });
    },
    [connectNodesSmart],
  );

  const handleConnectEnd = useCallback(
    async (
      event: MouseEvent | TouchEvent,
      connectionState?: { isValid?: boolean | null },
    ): Promise<void> => {
      const from = connectingFromRef.current;
      connectingFromRef.current = null;
      setIsConnecting(false);
      setDropHoverNodeUid(null);
      if (mode !== "studio") return;
      if (connectionState?.isValid) return;
      if (!from || !from.nodeId || (from.handleType !== "source" && from.handleType !== "target")) return;

      const touch = "changedTouches" in event && event.changedTouches.length > 0 ? event.changedTouches[0] : null;
      const clientX = touch ? touch.clientX : ("clientX" in event ? event.clientX : Number.NaN);
      const clientY = touch ? touch.clientY : ("clientY" in event ? event.clientY : Number.NaN);
      if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return;

      const targetUid = findNodeUidAtPoint(clientX, clientY);
      if (targetUid && targetUid !== from.nodeId) {
        const shiftPack = "shiftKey" in event ? Boolean(event.shiftKey) : false;
        if (from.handleType === "source") {
          await connectNodesSmart({
            source: from.nodeId,
            target: targetUid,
            sourceHandle: from.handleId,
            packAsPacket: shiftPack,
          });
          return;
        }
        if (from.handleType === "target") {
          await connectNodesSmart({
            source: targetUid,
            target: from.nodeId,
            explicitTargetHandle: from.handleId,
            packAsPacket: shiftPack,
          });
          return;
        }
      }

      if (targetUid) return;

      // P1-A：拖线放到空白画布（.react-flow__pane）→ 弹出按端口类型智能推荐的快速创建连线菜单
      const evTarget = event.target instanceof Element ? event.target : null;
      const hitEl =
        evTarget ??
        (typeof document !== "undefined" && typeof document.elementFromPoint === "function"
          ? document.elementFromPoint(clientX, clientY)
          : null);
      if (!hitEl || !hitEl.closest(".react-flow__pane") || hitEl.closest(".react-flow__node, .react-flow__handle")) {
        return;
      }

      const fromNode = activeTopologyRef.current.nodes[from.nodeId];
      if (!fromNode) return;
      const fromBuilt = built.nodes.find((n) => n.id === from.nodeId);
      const fromPrefab = fromNode.prefabId ? prefabsByIdRef.current[fromNode.prefabId] : undefined;
      const fromConfig: Partial<NodeConfig> = { ...(fromPrefab?.defaults ?? {}), ...fromNode.overrides };
      const fromHandles = fromBuilt
        ? handlesForNode(fromNode, fromBuilt.data.category, fromBuilt.data.ports, {
            isBoard: fromBuilt.data.isBoardNode,
            sourceMode: fromBuilt.data.sourceMode,
            authorityRole: fromConfig.authority?.role,
          })
        : null;

      let portDataType: PortDataType = "any";
      if (parseRailEmptyHandleId(from.handleId)) {
        portDataType = "any";
      } else if (from.handleType === "source") {
        const srcSpec = fromHandles?.sources.find((h) => h.id === from.handleId) ?? fromHandles?.sources[0];
        const fromPort =
          from.handleId && !["required", "pass", "reject", "error"].includes(from.handleId)
            ? from.handleId
            : undefined;
        portDataType = srcSpec?.dataType ?? inferOutputDataType(fromNode, fromConfig, fromPort ?? srcSpec?.id);
      } else {
        const tgtSpec = fromHandles?.targets.find((h) => h.id === from.handleId) ?? fromHandles?.targets[0];
        const cfgPort = fromConfig.ports?.inputs?.find((p) => p.id === from.handleId) ?? fromConfig.ports?.inputs?.[0];
        portDataType = tgtSpec?.dataType ?? cfgPort?.dataType ?? "any";
      }

      const sourceNodeLabel = fromBuilt?.data.label ?? String(fromConfig.label ?? fromPrefab?.name ?? from.nodeId);
      const flowPos = screenToFlowPosition({ x: clientX, y: clientY });
      setContextMenu(null);
      setCmdPaletteOpen(false);
      setWireDropMenu({
        clientX,
        clientY,
        flowPos,
        fromNodeId: from.nodeId,
        fromHandleId: from.handleId,
        fromHandleType: from.handleType,
        portDataType,
        sourceNodeLabel,
      });
    },
    [mode, findNodeUidAtPoint, connectNodesSmart, built.nodes, screenToFlowPosition],
  );

  /** 在指定世界坐标创建预制件节点（点击 / 拖放 / 节点包展开 / 拖线原子连线共用）。 */

  return {
    findNodeUidAtPoint,
    connectNodesSmart,
    handleConnect,
    handleConnectEnd,
  };
}
