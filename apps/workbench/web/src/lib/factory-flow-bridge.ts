/**
 * 预制件工厂 ↔ 主画布单一事实源桥接（纯逻辑层，零 React / DOM 依赖）。
 *
 * 确保预制件工厂的三大画布（单节点舞台 / 预制室芯片画布 / 节点包组合画布）与主画布
 * 100% 共用 `buildFlowGraph`、`handlesForNode`、`resolveEffectivePrefabPresentation`
 * 与 `resolveNodeWiring`，杜绝工厂预览与画布事实节点不一致。
 */
import type {
  EdgeDef,
  ExecMode,
  ExposedControlDef,
  LayoutEntry,
  NodeConfig,
  NodeInstance,
  NodeWiringConfig,
  PortDef,
  PortOverflowMode,
  Prefab,
  Topology,
} from "../types.ts";

export type ExposedControlValue = string | number | boolean;
import {
  buildFlowGraph,
  categoryForNode,
  handlesForNode,
  runStateLabel,
  type FlowGraphEdge,
  type FlowGraphNode,
  type FlowNodeData,
  type FlowRunState,
} from "./flow-graph.ts";
import type {
  RailInsertIndicator,
  StageHoveredPart,
} from "../units/canvas/model/flow-graph-types.ts";
import { resolveEffectivePrefabPresentation } from "./node-presentation.ts";
import { resolvePrefabDefaults } from "./prefab-diff.ts";
import { getPrefabExposedControls } from "./prefab-runtime-meta.ts";
import { listRelayGroups, normalizeRelayGroupKey, resolveNodeWiring, type RelayGroupSummary } from "./wiring-ui.ts";
import {
  blueprintFromLegacyPresentation,
  compileNodeGeometry,
  createWeldedCartridgeBlueprint,
  type CompiledNodeGeometry,
} from "../units/node/geometry/index.ts";

export interface FactoryWiringNodeData extends Record<string, unknown> {
  uid: string;
  label: string;
  wiring: NodeWiringConfig;
  visualState?: "idle" | "flowing" | "active";
  relayGroups?: RelayGroupSummary[];
  groupColor?: string;
  portalIndex?: number;
  pairedUids?: string[];
  fedChannelCounts?: Record<string, number>;
}

export interface FactoryRenderedNode {
  id: string;
  type: "calcite" | "wiring";
  position: { x: number; y: number };
  width?: number;
  height?: number;
  style?: Record<string, string | number>;
  selected?: boolean;
  draggable?: boolean;
  selectable?: boolean;
  className?: string;
  zIndex?: number;
  data: FlowNodeData | FactoryWiringNodeData;
}

export interface SinglePrefabPreviewResult {
  node: FactoryRenderedNode;
  flowData: FlowNodeData;
  wiringData?: FactoryWiringNodeData;
  compiledGeometry?: CompiledNodeGeometry;
  width: number;
  height: number;
  shape: FlowNodeData["shape"];
  orientation: FlowNodeData["orientation"];
}

function buildCombinedPrefabs(
  draft: Prefab,
  prefabsById: Readonly<Record<string, Prefab>>,
): { list: Prefab[]; map: Map<string, Prefab>; record: Record<string, Prefab> } {
  const record: Record<string, Prefab> = { ...prefabsById, [draft.id]: draft };
  const list = Object.values(record);
  const map = new Map<string, Prefab>(list.map((p) => [p.id, p]));
  return { list, map, record };
}

/**
 * 与主画布 `handlesForNode` 完全一致的预制件有效端口解析（补齐 authorityRole / sourceMode / isBoard / 继承链）。
 */
export function getCanonicalPortsForPrefab(
  prefab: Prefab,
  prefabsById: Readonly<Record<string, Prefab>> = {},
): { inputs: PortDef[]; outputs: PortDef[] } {
  const { record } = buildCombinedPrefabs(prefab, prefabsById);
  const mergedDefaults: Partial<NodeConfig> = {
    ...(prefab.extendsPrefabId ? resolvePrefabDefaults(prefab.extendsPrefabId, record).defaults : {}),
    ...(prefab.defaults ?? {}),
  };
  const syntheticNode: NodeInstance = {
    uid: prefab.id,
    prefabId: prefab.id,
    primitive: prefab.primitive,
    overrides: mergedDefaults,
    lifecycle: "active",
    execMode: "active",
  };
  const category = categoryForNode(syntheticNode, prefab);
  const authorityRole =
    mergedDefaults.authority?.role ??
    (prefab.id === "builtin:commander"
      ? "commander"
      : prefab.id === "builtin:ai-assistant"
        ? "assistant"
        : undefined);
  const isBoard = prefab.id === "builtin:source-board";
  const handles = handlesForNode(syntheticNode, category, mergedDefaults.ports, {
    isBoard,
    sourceMode: mergedDefaults.source?.mode,
    authorityRole,
  });

  const declaredIn = new Map((mergedDefaults.ports?.inputs ?? []).map((p) => [p.id, p]));
  const declaredOut = new Map((mergedDefaults.ports?.outputs ?? []).map((p) => [p.id, p]));

  const inputs: PortDef[] = handles.targets.map((h) => {
    const existing = declaredIn.get(h.id);
    if (existing) return existing;
    return {
      id: h.id,
      label: h.rawLabel ?? h.label,
      dataType: h.dataType ?? "any",
      role: (h.role as PortDef["role"]) ?? "required",
      ...(h.multiple ? { multiple: true } : {}),
      ...(h.origin ? { origin: h.origin } : {}),
      ...(h.delivery ? { delivery: h.delivery } : {}),
      ...(h.bundleMode ? { bundleMode: h.bundleMode } : {}),
    };
  });
  const outputs: PortDef[] = handles.sources.map((h) => {
    const existing = declaredOut.get(h.id);
    if (existing) return existing;
    return {
      id: h.id,
      label: h.rawLabel ?? h.label,
      dataType: h.dataType ?? "any",
      role: (h.role as PortDef["role"]) ?? "normal",
      ...(h.routeKey ? { routeKey: h.routeKey } : {}),
      ...(h.multiple ? { multiple: true } : {}),
      ...(h.origin ? { origin: h.origin } : {}),
      ...(h.delivery ? { delivery: h.delivery } : {}),
      ...(h.bundleMode ? { bundleMode: h.bundleMode } : {}),
    };
  });
  return { inputs, outputs };
}

export interface SinglePrefabPreviewOptions {
  previewControlValues?: Record<string, ExposedControlValue>;
  selectedPort?: { side: "in" | "out"; id: string } | null;
  onSelectPort?: (side: "in" | "out", portId: string) => void;
  onPortPointerDown?: FlowNodeData["onPortPointerDown"];
  onUpdateExposedControl?: (nodeUid: string, control: ExposedControlDef, value: ExposedControlValue) => void;
  onToggleParamSocket?: (nodeUid: string, paramKey: string) => void;
  displayLabelOverride?: string;
  renderPass?: "shaded" | "clay";
  alwaysCompileGeometry?: boolean;
  showGeometryCoordinates?: boolean;
  runStateOverride?: FlowRunState;
  execModeOverride?: ExecMode;
  collapsedOverride?: boolean;
  selectedOverride?: boolean;
  extraSimInputCount?: number;
  extraSimOutputCount?: number;
  socketizedParams?: string[];
  railScroll?: { in: number; out: number };
  onChangeRailScroll?: (direction: "in" | "out", nextOffset: number) => void;
  expandedPortGroups?: ReadonlySet<string>;
  onTogglePortGroup?: (groupKey: string) => void;
  overflowModeOverride?: PortOverflowMode;
  onRailEmptySlotClick?: FlowNodeData["onRailEmptySlotClick"];
  onRailDockClick?: FlowNodeData["onRailDockClick"];
  hoveredStagePart?: StageHoveredPart;
  onHoverStagePart?: FlowNodeData["onHoverStagePart"];
  railInsertIndicator?: RailInsertIndicator | null;
}

/**
 * 为预制件工厂「单节点预览舞台」构建与主画布 1:1 完全一致的真实节点数据。
 */
export function buildSinglePrefabPreviewNode(
  draft: Prefab,
  prefabsById: Readonly<Record<string, Prefab>>,
  opts?: SinglePrefabPreviewOptions,
): SinglePrefabPreviewResult {
  const extraIn = Math.max(0, Math.min(12, Math.round(opts?.extraSimInputCount ?? 0)));
  const extraOut = Math.max(0, Math.min(12, Math.round(opts?.extraSimOutputCount ?? 0)));
  const effectiveDraft: Prefab = (() => {
    if (extraIn === 0 && extraOut === 0 && !opts?.socketizedParams?.length) return draft;
    const basePorts = getCanonicalPortsForPrefab(draft, prefabsById);
    const simInTypes = ["text", "image", "json", "file"] as const;
    const simOutTypes = ["text", "image", "json", "video"] as const;
    const inputs: PortDef[] = [
      ...basePorts.inputs,
      ...Array.from({ length: extraIn }, (_, i) => ({
        id: `sim_in_${i + 1}`,
        label: `模拟入槽 ${i + 1}`,
        dataType: simInTypes[i % simInTypes.length]!,
        role: "optional" as const,
      })),
    ];
    const outputs: PortDef[] = [
      ...basePorts.outputs,
      ...Array.from({ length: extraOut }, (_, i) => ({
        id: `sim_out_${i + 1}`,
        label: `模拟出槽 ${i + 1}`,
        dataType: simOutTypes[i % simOutTypes.length]!,
        role: "normal" as const,
      })),
    ];
    return {
      ...draft,
      defaults: {
        ...draft.defaults,
        ...(extraIn > 0 || extraOut > 0 ? { ports: { inputs, outputs } } : {}),
        ...(opts?.socketizedParams?.length ? { socketizedParams: opts.socketizedParams } : {}),
      },
    };
  })();

  const { list, map, record } = buildCombinedPrefabs(effectiveDraft, prefabsById);
  const previewUid = "__pf_preview__";
  const syntheticNode: NodeInstance = {
    uid: previewUid,
    prefabId: effectiveDraft.id,
    primitive: effectiveDraft.primitive,
    overrides: opts?.displayLabelOverride ? { label: opts.displayLabelOverride } : {},
    lifecycle: "active",
    execMode: opts?.execModeOverride ?? "active",
  };
  const topology: Topology = {
    schemaVersion: 2,
    id: "__pf_preview_graph__",
    name: effectiveDraft.name,
    profileTags: [],
    version: 1,
    maxLoopCount: 3,
    blackboard: {},
    nodes: { [previewUid]: syntheticNode },
    edges: {},
  };
  const effectivePres = resolveEffectivePrefabPresentation(effectiveDraft, record);
  const previewLayout: Record<string, LayoutEntry> = opts?.collapsedOverride
    ? {
        [previewUid]: {
          x: 0,
          y: 0,
          w: effectivePres.w,
          h: effectivePres.h,
          collapsed: true,
        },
      }
    : {};
  const built = buildFlowGraph({
    topology,
    prefabs: list,
    layout: previewLayout,
    selectedNodeUids: opts?.selectedOverride ? [previewUid] : [],
    mode: "studio",
  });
  const flowNode = built.nodes[0]!;
  const exposedControls = getPrefabExposedControls(effectiveDraft);
  const defaultParamValues = (
    (effectiveDraft.defaults as Partial<NodeConfig> & { paramValues?: Record<string, ExposedControlValue> })
      ?.paramValues ?? {}
  );
  const mergedParamValues: Record<string, ExposedControlValue> = {
    ...defaultParamValues,
    ...(opts?.previewControlValues ?? {}),
  };
  for (const ctrl of exposedControls) {
    if (mergedParamValues[ctrl.key] === undefined && ctrl.defaultValue !== undefined) {
      mergedParamValues[ctrl.key] = ctrl.defaultValue;
    }
  }
  const runState: FlowRunState = opts?.runStateOverride ?? flowNode.data.runState;
  const statusLabel = opts?.runStateOverride
    ? runStateLabel(opts.runStateOverride, "none")
    : flowNode.data.statusLabel;

  const wiringCfg = resolveNodeWiring(syntheticNode, map);
  const isManagementPreview =
    flowNode.data.authorityRole === "assistant" || flowNode.data.authorityRole === "commander";
  const canonicalGeometry =
    !wiringCfg && !isManagementPreview
      ? (flowNode.data.geometry ??
        (opts?.alwaysCompileGeometry || opts?.renderPass === "clay"
          ? flowNode.data.shape === "card"
            ? createWeldedCartridgeBlueprint({
                bodyWidth: Math.max(220, effectivePres.w),
                bodyHeight: Math.max(168, effectivePres.h),
                cornerRadius: effectivePres.borderRadius ?? 10,
              })
            : blueprintFromLegacyPresentation({
                w: flowNode.width ?? effectivePres.w,
                h: flowNode.height ?? effectivePres.h,
                shape: flowNode.data.shape,
                borderRadius: effectivePres.borderRadius,
              })
          : undefined))
      : undefined;

  const previewHandles = canonicalGeometry
    ? handlesForNode(syntheticNode, flowNode.data.category, flowNode.data.ports, {
        isBoard: flowNode.data.isBoardNode,
        sourceMode: flowNode.data.sourceMode,
        authorityRole: flowNode.data.authorityRole,
        socketizedParams: flowNode.data.socketizedParams,
        exposedControls,
      })
    : undefined;

  const compiledGeometry =
    canonicalGeometry && previewHandles
      ? compileNodeGeometry(canonicalGeometry, {
          orientation: flowNode.data.orientation,
          collapsed: Boolean(opts?.collapsedOverride),
          railScroll: opts?.railScroll,
          expandedPortGroups: opts?.expandedPortGroups,
          overflowModeOverride: opts?.overflowModeOverride,
          sockets: [
            ...previewHandles.targets.map((h) => ({
              portId: h.id,
              direction: "in" as const,
              label: h.rawLabel ?? h.label,
              dataType: h.dataType,
              role: h.role,
              isParamSocket: h.isParamSocket,
            })),
            ...previewHandles.sources.map((h) => ({
              portId: h.id,
              direction: "out" as const,
              label: h.rawLabel ?? h.label,
              dataType: h.dataType,
              role: h.role,
            })),
          ],
        })
      : undefined;

  const enrichedData: FlowNodeData = {
    ...flowNode.data,
    isFactoryPreview: true,
    resizable: false,
    runState,
    statusLabel,
    ...(canonicalGeometry ? { geometry: canonicalGeometry } : {}),
    ...(runState === "failed" ? { errorMessage: "模拟执行失败：上游校验未通过（状态实验室预览）" } : {}),
    ...(opts?.selectedOverride !== undefined ? { selected: opts.selectedOverride } : {}),
    ...(opts?.renderPass ? { renderPass: opts.renderPass } : {}),
    ...(opts?.showGeometryCoordinates ? { showGeometryCoordinates: true } : {}),
    ...(opts?.displayLabelOverride ? { label: opts.displayLabelOverride } : {}),
    ...(exposedControls.length > 0 ? { exposedControls } : {}),
    ...(Object.keys(mergedParamValues).length > 0 ? { paramValues: mergedParamValues } : {}),
    ...(opts?.onUpdateExposedControl ? { onUpdateExposedControl: opts.onUpdateExposedControl } : {}),
    ...(opts?.onToggleParamSocket ? { onToggleParamSocket: opts.onToggleParamSocket } : {}),
    ...(opts?.onSelectPort ? { onSelectPort: opts.onSelectPort } : {}),
    ...(opts?.onPortPointerDown ? { onPortPointerDown: opts.onPortPointerDown } : {}),
    ...(opts?.selectedPort ? { selectedPort: opts.selectedPort } : {}),
    ...(opts?.railScroll ? { railScroll: opts.railScroll } : {}),
    ...(opts?.onChangeRailScroll ? { onChangeRailScroll: opts.onChangeRailScroll } : {}),
    ...(opts?.expandedPortGroups ? { expandedPortGroups: opts.expandedPortGroups } : {}),
    ...(opts?.onTogglePortGroup ? { onTogglePortGroup: opts.onTogglePortGroup } : {}),
    ...(opts?.overflowModeOverride ? { overflowModeOverride: opts.overflowModeOverride } : {}),
    ...(opts?.onRailEmptySlotClick ? { onRailEmptySlotClick: opts.onRailEmptySlotClick } : {}),
    ...(opts?.onRailDockClick ? { onRailDockClick: opts.onRailDockClick } : {}),
    ...(opts?.hoveredStagePart !== undefined ? { hoveredStagePart: opts.hoveredStagePart } : {}),
    ...(opts?.onHoverStagePart ? { onHoverStagePart: opts.onHoverStagePart } : {}),
    ...(opts?.railInsertIndicator !== undefined ? { railInsertIndicator: opts.railInsertIndicator } : {}),
  };

  const width = compiledGeometry?.width ?? flowNode.width ?? effectivePres.w;
  const height = compiledGeometry?.height ?? flowNode.height ?? effectivePres.h;

  if (wiringCfg) {
    const wiringData: FactoryWiringNodeData = {
      uid: previewUid,
      label: enrichedData.label,
      wiring: wiringCfg,
      visualState: "idle",
      groupColor: wiringCfg.color,
    };
    const isReroute = wiringCfg.kind === "reroute";
    return {
      node: {
        id: previewUid,
        type: "wiring",
        position: { x: 0, y: 0 },
        width: isReroute ? 32 : width,
        height: isReroute ? 32 : height,
        style: isReroute ? { width: 28, height: 28 } : { minWidth: 184 },
        data: wiringData,
      },
      flowData: enrichedData,
      wiringData,
      width: isReroute ? 32 : width,
      height: isReroute ? 32 : height,
      shape: enrichedData.shape,
      orientation: enrichedData.orientation,
    };
  }

  const previewClassName = [
    flowNode.className ?? "",
    runState !== "ready" ? `run-${runState}` : "",
    compiledGeometry ? "has-v2-geometry" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return {
    node: {
      id: previewUid,
      type: "calcite",
      position: { x: 0, y: 0 },
      width,
      height,
      style: { width, height },
      selected: Boolean(opts?.selectedOverride),
      className: previewClassName,
      data: enrichedData,
    },
    flowData: enrichedData,
    ...(compiledGeometry ? { compiledGeometry } : {}),
    width,
    height,
    shape: enrichedData.shape,
    orientation: enrichedData.orientation,
  };
}

function adaptBuiltNodesForFactoryCanvas(
  builtNodes: readonly FlowGraphNode[],
  topology: Topology,
  prefabsMap: Map<string, Prefab>,
  prefabsRecord: Readonly<Record<string, Prefab>>,
  selectedNodeId: string | null,
): FactoryRenderedNode[] {
  const relayGroups = listRelayGroups(topology, prefabsMap);
  const relayGroupByKey = new Map(relayGroups.map((g) => [g.groupId, g]));

  return builtNodes.map((node): FactoryRenderedNode => {
    const rawNode = topology.nodes[node.id];
    const wiringCfg = rawNode ? resolveNodeWiring(rawNode, prefabsMap) : undefined;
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
      const wiringStyle: Record<string, string | number> = isReroute
        ? { width: 28, height: 28 }
        : { minWidth: 184 };
      const wiringData: FactoryWiringNodeData = {
        uid: node.id,
        label: node.data.label,
        wiring: wiringCfg,
        visualState: "idle",
        relayGroups,
        groupColor: groupInfo?.color ?? wiringCfg.color,
        portalIndex: groupInfo?.portalIndex,
        pairedUids,
        fedChannelCounts: groupInfo?.fedChannelCounts ?? {},
      };
      return {
        id: node.id,
        type: "wiring",
        position: node.position,
        width: isReroute ? 28 : node.width,
        height: isReroute ? 28 : node.height,
        style: wiringStyle,
        selected: selectedNodeId === node.id,
        data: wiringData,
      };
    }

    const basePrefab = rawNode?.prefabId ? prefabsRecord[rawNode.prefabId] : undefined;
    const mergedCfg = rawNode?.prefabId
      ? { ...resolvePrefabDefaults(rawNode.prefabId, prefabsRecord).defaults, ...(rawNode.overrides ?? {}) }
      : (rawNode?.overrides ?? {});
    const cfgWithExposed = mergedCfg as Partial<NodeConfig> & {
      exposedControls?: ExposedControlDef[];
      paramValues?: Record<string, ExposedControlValue>;
    };
    const exposedControls = Array.isArray(cfgWithExposed.exposedControls)
      ? cfgWithExposed.exposedControls
      : basePrefab
        ? getPrefabExposedControls(basePrefab)
        : [];
    const paramValues = cfgWithExposed.paramValues ?? {};

    return {
      id: node.id,
      type: "calcite",
      position: node.position,
      width: node.width,
      height: node.height,
      style: { width: node.width, height: node.height },
      selected: selectedNodeId === node.id,
      className: node.className,
      zIndex: node.zIndex,
      data: {
        ...node.data,
        selected: selectedNodeId === node.id,
        isFactoryPreview: true,
        resizable: false,
        ...(exposedControls.length > 0 ? { exposedControls } : {}),
        ...(Object.keys(paramValues).length > 0 ? { paramValues } : {}),
      },
    };
  });
}

/**
 * 为「预制室（芯片）」画布构建真实 `<CalciteFlowNode>` / `<WiringFlowNode>` 节点与边。
 */
export function buildChamberPreviewFlow(
  draft: Prefab,
  prefabsById: Readonly<Record<string, Prefab>>,
  selectedNodeId: string | null,
  selectedEdgeId: string | null,
): { nodes: FactoryRenderedNode[]; edges: FlowGraphEdge[] } {
  const inlineGraph = draft.defaults.subgraph?.inlineGraph;
  const inlineLayout = draft.defaults.subgraph?.inlineLayout;
  if (!inlineGraph) return { nodes: [], edges: [] };

  const { list, map, record } = buildCombinedPrefabs(draft, prefabsById);
  const built = buildFlowGraph({
    topology: inlineGraph,
    prefabs: list,
    layout: inlineLayout?.nodes ?? {},
    selectedNodeUids: selectedNodeId ? [selectedNodeId] : [],
    mode: "studio",
  });
  const nodes = adaptBuiltNodesForFactoryCanvas(built.nodes, inlineGraph, map, record, selectedNodeId);
  const edges = built.edges.map((e) => ({
    ...e,
    selected: selectedEdgeId === e.id,
  }));
  return { nodes, edges };
}

/**
 * 为「节点包（快捷组合）」画布构建真实 `<CalciteFlowNode>` / `<WiringFlowNode>` 节点与边。
 */
export function buildPackPreviewFlow(
  draft: Prefab,
  prefabsById: Readonly<Record<string, Prefab>>,
  selectedNodeId: string | null,
  selectedEdgeId: string | null,
): { nodes: FactoryRenderedNode[]; edges: FlowGraphEdge[] } {
  const pack = draft.pack;
  if (!pack) return { nodes: [], edges: [] };

  const { list, map, record } = buildCombinedPrefabs(draft, prefabsById);
  const nodesMap: Record<string, NodeInstance> = {};
  const layoutNodes: Record<string, LayoutEntry> = {};
  for (const pn of pack.nodes) {
    nodesMap[pn.localId] = {
      uid: pn.localId,
      primitive: pn.primitive,
      ...(pn.prefabId ? { prefabId: pn.prefabId } : {}),
      overrides: pn.overrides ?? {},
      lifecycle: "active",
      execMode: "active",
    };
    layoutNodes[pn.localId] = {
      x: pn.layout.x,
      y: pn.layout.y,
      w: pn.layout.w ?? 268,
      h: pn.layout.h ?? 152,
      ...(pn.layout.w === undefined && pn.layout.h === undefined ? { sizeCustomized: false } : {}),
      ...(pn.layout.shape !== undefined ? { shape: pn.layout.shape } : {}),
      ...(pn.layout.orientation !== undefined ? { orientation: pn.layout.orientation } : {}),
      ...(pn.layout.aspectRatio !== undefined ? { aspectRatio: pn.layout.aspectRatio } : {}),
      ...(pn.layout.accentColor !== undefined ? { accentColor: pn.layout.accentColor } : {}),
      ...(pn.layout.surfaceColor !== undefined ? { surfaceColor: pn.layout.surfaceColor } : {}),
      ...(pn.layout.borderRadius !== undefined ? { borderRadius: pn.layout.borderRadius } : {}),
      ...(pn.layout.showPortLabels !== undefined ? { showPortLabels: pn.layout.showPortLabels } : {}),
      ...(pn.layout.cardSections !== undefined ? { cardSections: pn.layout.cardSections } : {}),
    };
  }
  const edgesMap: Record<string, EdgeDef> = {};
  pack.edges.forEach((pe, idx) => {
    const id = `pe_${idx}_${pe.fromLocalId}_${pe.toLocalId}`;
    edgesMap[id] = {
      id,
      from: pe.fromLocalId,
      to: pe.toLocalId,
      ...(pe.fromPort ? { fromPort: pe.fromPort } : {}),
      ...(pe.toPort ? { toPort: pe.toPort } : {}),
      kind: pe.kind,
      ...(pe.conditionRoute ? { conditionRoute: pe.conditionRoute } : {}),
      ...(pe.label ? { label: pe.label } : {}),
      enabled: true,
    };
  });
  const topology: Topology = {
    schemaVersion: 2,
    id: "__pf_pack_graph__",
    name: draft.name,
    profileTags: [],
    version: 1,
    maxLoopCount: 3,
    blackboard: {},
    nodes: nodesMap,
    edges: edgesMap,
  };
  const built = buildFlowGraph({
    topology,
    prefabs: list,
    layout: layoutNodes,
    selectedNodeUids: selectedNodeId ? [selectedNodeId] : [],
    mode: "studio",
  });
  const nodes = adaptBuiltNodesForFactoryCanvas(built.nodes, topology, map, record, selectedNodeId);
  const edges = built.edges.map((e) => ({
    ...e,
    selected: selectedEdgeId === e.id,
  }));
  return { nodes, edges };
}
