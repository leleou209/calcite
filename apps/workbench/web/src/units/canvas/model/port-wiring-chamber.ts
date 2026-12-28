/**
 * Canvas Model Layer · Chamber bus helpers, port sync, and nested path traversal.
 * Pure TypeScript — zero DOM / React / Node dependencies.
 */
import type {
  EdgeDef,
  EdgeKind,
  InputDeliveryMode,
  InputPortRole,
  Layout,
  LayoutEntry,
  MediaAttachmentKind,
  NodeConfig,
  NodeInstance,
  NodePortsConfig,
  OutputPortRole,
  PortBundleMode,
  PortDataType,
  PortDef,
  PortRole,
  Prefab,
  Topology,
} from "../../../types.ts";
import {
  CHAMBER_INPUT_BUS_UID,
  CHAMBER_OUTPUT_BUS_UID,
  INPUT_ROLES,
  OUTPUT_ROLES,
  type ChamberBusPinUsage,
  type ChamberPathTarget,
  type ChamberPortSyncDirection,
  type CreateEmptyChamberOptions,
  type EmptyChamberBundle,
} from "./port-wiring-schema.ts";

export function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sanitizePinToken(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned.length > 0 ? cleaned : "pin";
}

export function uniqueId(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  let seq = 2;
  while (taken.has(`${base}_${seq}`)) seq += 1;
  return `${base}_${seq}`;
}

function dedupePorts(ports: readonly PortDef[]): PortDef[] {
  const seen = new Set<string>();
  const out: PortDef[] = [];
  for (const port of ports) {
    const id = port.id?.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(structuredClone({ ...port, id }));
  }
  return out;
}

function normalizeOuterInputPort(port: PortDef, existingRole?: PortRole): PortDef {
  const cloned = structuredClone(port);
  if (cloned.role !== undefined && INPUT_ROLES.has(cloned.role)) {
    return cloned;
  }
  if (existingRole !== undefined && INPUT_ROLES.has(existingRole)) {
    cloned.role = existingRole;
  } else {
    cloned.role = cloned.optional ? "optional" : "required";
  }
  return cloned;
}

function normalizeOuterOutputPort(port: PortDef, existingRole?: PortRole): PortDef {
  const cloned = structuredClone(port);
  if (cloned.role !== undefined && OUTPUT_ROLES.has(cloned.role)) {
    return cloned;
  }
  if (existingRole !== undefined && OUTPUT_ROLES.has(existingRole)) {
    cloned.role = existingRole;
  } else {
    cloned.role = "normal";
  }
  return cloned;
}

function toInputBusOutputPort(outerInput: PortDef): PortDef {
  const cloned = structuredClone(outerInput);
  if (!cloned.role || !OUTPUT_ROLES.has(cloned.role)) {
    cloned.role = "normal";
  }
  return cloned;
}

function toOutputBusInputPort(outerOutput: PortDef): PortDef {
  const cloned = structuredClone(outerOutput);
  if (!cloned.role || !INPUT_ROLES.has(cloned.role)) {
    cloned.role = cloned.optional ? "optional" : "required";
  }
  if (cloned.multiple === undefined) {
    cloned.multiple = true;
  }
  return cloned;
}

export function createInputBusNode(outputs: PortDef[]): NodeInstance {
  return {
    uid: CHAMBER_INPUT_BUS_UID,
    primitive: "source",
    overrides: {
      label: "输入总排",
      persona: "",
      toolMode: "none",
      tools: [],
      source: {
        active: true,
        supply: "infinite",
        mode: "text",
        defaultContent: "",
      },
      ports: {
        inputs: [],
        outputs: outputs.map(toInputBusOutputPort),
      },
    },
    lifecycle: "active",
    execMode: "active",
  };
}

export function createOutputBusNode(inputs: PortDef[]): NodeInstance {
  return {
    uid: CHAMBER_OUTPUT_BUS_UID,
    primitive: "sink",
    overrides: {
      label: "输出总排",
      persona: "",
      toolMode: "none",
      tools: [],
      sink: {
        writeFile: false,
        outputPath: "",
        format: "raw",
      },
      ports: {
        inputs: inputs.map(toOutputBusInputPort),
        outputs: [],
      },
    },
    lifecycle: "active",
    execMode: "active",
  };
}

/** 判断 UID 是否为室节点内置总排节点。 */
export function isChamberBusUid(uid: string): boolean {
  return uid === CHAMBER_INPUT_BUS_UID || uid === CHAMBER_OUTPUT_BUS_UID;
}

/** 判断节点是否为室节点（芯片内联子图容器）。支持可选传入合并后的 config。 */
export function isChamberNode(
  node:
    | NodeInstance
    | {
        primitive: string;
        prefabId?: string;
        config?: Partial<NodeConfig>;
        overrides?: Partial<NodeConfig>;
      }
    | null
    | undefined,
  config?: Partial<NodeConfig>,
): boolean {
  if (!node || node.primitive !== "subgraph") return false;
  const subgraph =
    config?.subgraph ??
    ("config" in node ? node.config?.subgraph : undefined) ??
    ("overrides" in node ? node.overrides?.subgraph : undefined);
  if (subgraph?.mode === "chamber") return true;
  if (subgraph?.mode === "external") return false;
  if (subgraph?.inlineGraph !== undefined) return true;
  if ("prefabId" in node && node.prefabId === "builtin:chamber") return true;
  return false;
}

/**
 * 创建空白室节点内联拓扑、坐标布局与外壳端口声明。
 */
export function createEmptyChamber(opts?: CreateEmptyChamberOptions): EmptyChamberBundle {
  const id = opts?.id?.trim() || "chamber_inline";
  const name = opts?.name?.trim() || "子流程内部";

  const rawInputs: PortDef[] =
    opts?.inputs !== undefined
      ? dedupePorts(opts.inputs)
      : [{ id: "in", label: "主输入", dataType: "any", role: "required", multiple: true, delivery: "bus_only" }];
  const rawOutputs: PortDef[] =
    opts?.outputs !== undefined
      ? dedupePorts(opts.outputs)
      : [{ id: "out", label: "主输出", dataType: "text", role: "normal" }];

  const outerInputs = rawInputs.map((port) => normalizeOuterInputPort(port));
  const outerOutputs = rawOutputs.map((port) => normalizeOuterOutputPort(port));

  const inlineGraph: Topology = {
    schemaVersion: 2,
    id,
    name,
    profileTags: [],
    version: 1,
    maxLoopCount: opts?.maxLoopCount ?? 5,
    blackboard: {},
    nodes: {
      [CHAMBER_INPUT_BUS_UID]: createInputBusNode(outerInputs),
      [CHAMBER_OUTPUT_BUS_UID]: createOutputBusNode(outerOutputs),
    },
    edges: {},
  };

  const inlineLayout: Layout = {
    schemaVersion: 1,
    graphId: id,
    nodes: {
      [CHAMBER_INPUT_BUS_UID]: {
        x: 80,
        y: 180,
        w: 236,
        h: Math.max(104, 50 + outerInputs.length * 36),
      },
      [CHAMBER_OUTPUT_BUS_UID]: {
        x: 760,
        y: 180,
        w: 236,
        h: Math.max(104, 50 + outerOutputs.length * 36),
      },
    },
  };

  return {
    inlineGraph,
    inlineLayout,
    ports: {
      inputs: outerInputs,
      outputs: outerOutputs,
    },
  };
}

/** 沿 `extendsPrefabId` 继承链解析预制件默认配置（用于为关联的 Chamber Prefab Instance 回退读取 `defaults.subgraph` 与 `defaults.ports`）。 */
function resolveInheritedChamberDefaults(
  prefabId: string | undefined,
  prefabsById?: Record<string, Prefab>,
): Partial<NodeConfig> | undefined {
  if (!prefabId || !prefabsById) return undefined;
  const chain: Prefab[] = [];
  const visited = new Set<string>();
  let cur: string | undefined = prefabId;
  while (cur && !visited.has(cur) && chain.length < 16) {
    visited.add(cur);
    const prefab: Prefab | undefined = prefabsById[cur];
    if (!prefab) break;
    chain.unshift(prefab);
    cur = prefab.extendsPrefabId;
  }
  if (chain.length === 0) return undefined;
  let merged: Partial<NodeConfig> = {};
  for (const prefab of chain) {
    const defaults = prefab.defaults;
    if (!defaults) continue;
    const prevSubgraph = merged.subgraph;
    const prevPorts = merged.ports;
    merged = { ...merged, ...defaults };
    if (prevSubgraph && defaults.subgraph) {
      merged.subgraph = { ...prevSubgraph, ...defaults.subgraph };
    }
    if (prevPorts && defaults.ports) {
      merged.ports = { ...prevPorts, ...defaults.ports };
    }
  }
  return merged;
}

/**
 * 同步室节点外壳引脚与内部左右总排引脚（支持直接传 direction 字符串或 `{ direction }` 对象；
 * 可选传入 `prefabsById` 以为关联的 Chamber Prefab Instance 继承 `prefab.defaults.subgraph`）。
 */
export function syncChamberPorts(
  chamberNode: NodeInstance,
  directionOrOpts?: ChamberPortSyncDirection | { direction?: ChamberPortSyncDirection },
  prefabsById?: Record<string, Prefab>,
): NodeInstance {
  const next = structuredClone(chamberNode);
  const inherited = resolveInheritedChamberDefaults(next.prefabId, prefabsById);
  const effectiveSubCfg = next.overrides.subgraph ?? inherited?.subgraph;
  const effectiveConfig: Partial<NodeConfig> | undefined = inherited
    ? { ...inherited, ...next.overrides, ...(effectiveSubCfg ? { subgraph: effectiveSubCfg } : {}) }
    : undefined;
  if (!isChamberNode(next, effectiveConfig)) return next;

  const direction: ChamberPortSyncDirection =
    typeof directionOrOpts === "string"
      ? directionOrOpts
      : (directionOrOpts?.direction ?? "merge");

  const subCfg = effectiveSubCfg;
  const effectiveOuterInputs = next.overrides.ports?.inputs ?? inherited?.ports?.inputs ?? [];
  const effectiveOuterOutputs = next.overrides.ports?.outputs ?? inherited?.ports?.outputs ?? [];
  const fallbackBundle = createEmptyChamber({
    id: subCfg?.inlineGraph?.id ?? `${next.uid}_inline`,
    name: next.overrides.label || inherited?.label || next.uid,
    inputs: effectiveOuterInputs,
    outputs: effectiveOuterOutputs,
  });

  const inlineGraph: Topology = subCfg?.inlineGraph
    ? structuredClone(subCfg.inlineGraph)
    : fallbackBundle.inlineGraph;

  const existingInBus = inlineGraph.nodes[CHAMBER_INPUT_BUS_UID];
  const existingOutBus = inlineGraph.nodes[CHAMBER_OUTPUT_BUS_UID];

  const outerInputs = dedupePorts(effectiveOuterInputs);
  const outerOutputs = dedupePorts(effectiveOuterOutputs);
  const innerInputs = dedupePorts(existingInBus?.overrides.ports?.outputs ?? []);
  const innerOutputs = dedupePorts(existingOutBus?.overrides.ports?.inputs ?? []);

  const outerInRoleMap = new Map(outerInputs.map((p) => [p.id, p.role]));
  const outerOutRoleMap = new Map(outerOutputs.map((p) => [p.id, p.role]));

  let resolvedInputs: PortDef[];
  let resolvedOutputs: PortDef[];

  if (direction === "outer_to_inner") {
    resolvedInputs = outerInputs.map((p) => normalizeOuterInputPort(p, p.role));
    resolvedOutputs = outerOutputs.map((p) => normalizeOuterOutputPort(p, p.role));
  } else if (direction === "inner_to_outer") {
    resolvedInputs = innerInputs.map((p) =>
      normalizeOuterInputPort(p, outerInRoleMap.get(p.id)),
    );
    resolvedOutputs = innerOutputs.map((p) =>
      normalizeOuterOutputPort(p, outerOutRoleMap.get(p.id)),
    );
  } else {
    const mergedIn: PortDef[] = outerInputs.map((p) => normalizeOuterInputPort(p, p.role));
    const seenIn = new Set(mergedIn.map((p) => p.id));
    for (const p of innerInputs) {
      if (!seenIn.has(p.id)) {
        seenIn.add(p.id);
        mergedIn.push(normalizeOuterInputPort(p));
      }
    }
    const mergedOut: PortDef[] = outerOutputs.map((p) => normalizeOuterOutputPort(p, p.role));
    const seenOut = new Set(mergedOut.map((p) => p.id));
    for (const p of innerOutputs) {
      if (!seenOut.has(p.id)) {
        seenOut.add(p.id);
        mergedOut.push(normalizeOuterOutputPort(p));
      }
    }
    resolvedInputs = mergedIn;
    resolvedOutputs = mergedOut;
  }

  const nextInBus: NodeInstance = existingInBus
    ? {
        ...structuredClone(existingInBus),
        uid: CHAMBER_INPUT_BUS_UID,
        primitive: "source",
        lifecycle: "active",
        overrides: {
          ...structuredClone(existingInBus.overrides),
          toolMode: "none",
          tools: [],
          source: {
            active: true,
            supply: "infinite",
            ...(existingInBus.overrides.source ?? {}),
          },
          ports: {
            inputs: [],
            outputs: resolvedInputs.map(toInputBusOutputPort),
          },
        },
      }
    : createInputBusNode(resolvedInputs);

  const nextOutBus: NodeInstance = existingOutBus
    ? {
        ...structuredClone(existingOutBus),
        uid: CHAMBER_OUTPUT_BUS_UID,
        primitive: "sink",
        lifecycle: "active",
        overrides: {
          ...structuredClone(existingOutBus.overrides),
          toolMode: "none",
          tools: [],
          sink: {
            writeFile: false,
            outputPath: "",
            format: "raw",
            ...(existingOutBus.overrides.sink ?? {}),
          },
          ports: {
            inputs: resolvedOutputs.map(toOutputBusInputPort),
            outputs: [],
          },
        },
      }
    : createOutputBusNode(resolvedOutputs);

  inlineGraph.nodes[CHAMBER_INPUT_BUS_UID] = nextInBus;
  inlineGraph.nodes[CHAMBER_OUTPUT_BUS_UID] = nextOutBus;

  const nextLayout = subCfg?.inlineLayout ? structuredClone(subCfg.inlineLayout) : undefined;
  if (nextLayout) {
    const reqInH = Math.max(104, 50 + resolvedInputs.length * 36);
    const reqOutH = Math.max(104, 50 + resolvedOutputs.length * 36);
    const prevIn = nextLayout.nodes[CHAMBER_INPUT_BUS_UID];
    nextLayout.nodes[CHAMBER_INPUT_BUS_UID] = prevIn
      ? { ...prevIn, w: Math.max(prevIn.w, 236), h: reqInH }
      : { x: 80, y: 180, w: 236, h: reqInH };
    const prevOut = nextLayout.nodes[CHAMBER_OUTPUT_BUS_UID];
    nextLayout.nodes[CHAMBER_OUTPUT_BUS_UID] = prevOut
      ? { ...prevOut, w: Math.max(prevOut.w, 236), h: reqOutH }
      : { x: 760, y: 180, w: 236, h: reqOutH };
  }

  next.overrides = {
    ...next.overrides,
    ports: {
      inputs: resolvedInputs,
      outputs: resolvedOutputs,
    },
    subgraph: {
      targetGraphId: subCfg?.targetGraphId ?? "",
      inputMap: structuredClone(subCfg?.inputMap ?? {}),
      outputMap: structuredClone(subCfg?.outputMap ?? {}),
      ...(subCfg?.targetVersion !== undefined ? { targetVersion: subCfg.targetVersion } : {}),
      ...(subCfg?.inputVersion !== undefined ? { inputVersion: subCfg.inputVersion } : {}),
      mode: "chamber",
      inlineGraph,
      ...(nextLayout !== undefined ? { inlineLayout: nextLayout } : {}),
    },
  };

  return next;
}

/**
 * 统计 `inlineGraph` 中每个输入总排引脚的启用出边数与每个输出总排引脚的启用入边数。
 * 未被引线的已声明引脚计数为 0。
 */
export function getChamberBusPinUsage(inlineGraph: Topology): ChamberBusPinUsage {
  const inputPinUsage: Record<string, number> = {};
  const outputPinUsage: Record<string, number> = {};

  const inBus = inlineGraph.nodes[CHAMBER_INPUT_BUS_UID];
  const outBus = inlineGraph.nodes[CHAMBER_OUTPUT_BUS_UID];

  const declaredInPins = inBus?.overrides.ports?.outputs ?? [];
  const declaredOutPins = outBus?.overrides.ports?.inputs ?? [];

  for (const pin of declaredInPins) {
    if (pin.id) inputPinUsage[pin.id] = 0;
  }
  for (const pin of declaredOutPins) {
    if (pin.id) outputPinUsage[pin.id] = 0;
  }

  const defaultInPinId = declaredInPins[0]?.id ?? "in";
  const defaultOutPinId = declaredOutPins[0]?.id ?? "out";

  const activeSet = new Set<string>();
  for (const [uid, node] of Object.entries(inlineGraph.nodes)) {
    if (node.lifecycle === "active") activeSet.add(uid);
  }

  for (const edge of Object.values(inlineGraph.edges)) {
    if (edge.enabled !== true) continue;
    if (!activeSet.has(edge.from) || !activeSet.has(edge.to)) continue;

    if (edge.from === CHAMBER_INPUT_BUS_UID) {
      const pinId = edge.fromPort?.trim() || defaultInPinId;
      inputPinUsage[pinId] = (inputPinUsage[pinId] ?? 0) + 1;
    }
    if (edge.to === CHAMBER_OUTPUT_BUS_UID) {
      const pinId = edge.toPort?.trim() || defaultOutPinId;
      outputPinUsage[pinId] = (outputPinUsage[pinId] ?? 0) + 1;
    }
  }

  return { inputPinUsage, outputPinUsage };
}

/**
 * 沿 `path` 逐层定位任意深度的嵌套室节点（零机械深度上限）。
 * 可选传入 `prefabsById`：当节点是关联的 Chamber Prefab Instance 且 `overrides.subgraph.inlineGraph` 为空时，
 * 自动回退继承 `prefab.defaults.subgraph.inlineGraph` 与 `inlineLayout`。
 */
export function getChamberAtPath(
  rootTopology: Topology,
  path: readonly string[],
  prefabsById?: Record<string, Prefab>,
): ChamberPathTarget | undefined {
  if (path.length === 0) return undefined;

  let currentGraph: Topology = rootTopology;
  for (let i = 0; i < path.length; i += 1) {
    const uid = path[i]!;
    const node = currentGraph.nodes[uid];
    if (!node) return undefined;
    const inherited = resolveInheritedChamberDefaults(node.prefabId, prefabsById);
    const effectiveSubCfg = node.overrides.subgraph ?? inherited?.subgraph;
    const effectiveConfig: Partial<NodeConfig> | undefined = inherited
      ? { ...inherited, ...node.overrides, ...(effectiveSubCfg ? { subgraph: effectiveSubCfg } : {}) }
      : undefined;
    if (!isChamberNode(node, effectiveConfig)) return undefined;
    const inlineGraph = node.overrides.subgraph?.inlineGraph ?? inherited?.subgraph?.inlineGraph;
    if (!inlineGraph) return undefined;
    const inlineLayout = node.overrides.subgraph?.inlineLayout ?? inherited?.subgraph?.inlineLayout;

    if (i === path.length - 1) {
      return {
        node,
        graph: inlineGraph,
        ...(inlineLayout !== undefined ? { layout: inlineLayout } : {}),
      };
    }
    currentGraph = inlineGraph;
  }

  return undefined;
}

/**
 * 不可变地更新任意嵌套深度的室节点，并在回溯路径上自动同步每一级祖先室节点的总排引脚。
 * 可选传入 `prefabsById`：允许直接钻入并编辑未覆写 `overrides.subgraph` 的 Chamber Prefab Instance，
 * 编辑后会将修改过的内联子图与布局写入 `overrides.subgraph` 形成 Unity 实例覆盖。
 */
export function updateChamberAtPath(
  rootTopology: Topology,
  path: readonly string[],
  updater: (ctx: ChamberPathTarget) => { graph: Topology; layout?: Layout },
  prefabsById?: Record<string, Prefab>,
): Topology {
  if (path.length === 0) {
    throw new Error("chamberPath 不能为空");
  }

  const updateLevel = (currentGraph: Topology, depth: number): Topology => {
    const uid = path[depth]!;
    const node = currentGraph.nodes[uid];
    if (!node) {
      throw new Error(`路径 ${path.slice(0, depth + 1).join(" / ")} 未找到子流程：${uid}`);
    }
    const inherited = resolveInheritedChamberDefaults(node.prefabId, prefabsById);
    const baseSubCfg = node.overrides.subgraph ?? inherited?.subgraph;
    const effectiveConfig: Partial<NodeConfig> | undefined = inherited
      ? { ...inherited, ...node.overrides, ...(baseSubCfg ? { subgraph: baseSubCfg } : {}) }
      : undefined;
    if (!isChamberNode(node, effectiveConfig)) {
      throw new Error(`路径 ${path.slice(0, depth + 1).join(" / ")} 未找到子流程：${uid}`);
    }
    const baseInlineGraph = node.overrides.subgraph?.inlineGraph ?? inherited?.subgraph?.inlineGraph;
    if (!baseInlineGraph) {
      throw new Error(`子流程 ${uid} 缺少 inlineGraph`);
    }
    const baseInlineLayout = node.overrides.subgraph?.inlineLayout ?? inherited?.subgraph?.inlineLayout;

    let nextInlineGraph: Topology;
    let nextInlineLayout: Layout | undefined = baseInlineLayout
      ? structuredClone(baseInlineLayout)
      : undefined;

    if (depth === path.length - 1) {
      const result = updater({
        node: structuredClone(node),
        graph: structuredClone(baseInlineGraph),
        ...(nextInlineLayout !== undefined ? { layout: structuredClone(nextInlineLayout) } : {}),
      });
      nextInlineGraph = structuredClone(result.graph);
      if (result.layout !== undefined) {
        nextInlineLayout = structuredClone(result.layout);
      }
    } else {
      nextInlineGraph = updateLevel(baseInlineGraph, depth + 1);
    }

    const updatedRaw: NodeInstance = {
      ...structuredClone(node),
      overrides: {
        ...structuredClone(node.overrides),
        ...(node.overrides.ports === undefined && inherited?.ports !== undefined
          ? { ports: structuredClone(inherited.ports) }
          : {}),
        subgraph: {
          targetGraphId: baseSubCfg?.targetGraphId ?? "",
          inputMap: structuredClone(baseSubCfg?.inputMap ?? {}),
          outputMap: structuredClone(baseSubCfg?.outputMap ?? {}),
          ...(baseSubCfg?.targetVersion !== undefined ? { targetVersion: baseSubCfg.targetVersion } : {}),
          ...(baseSubCfg?.inputVersion !== undefined ? { inputVersion: baseSubCfg.inputVersion } : {}),
          mode: "chamber",
          inlineGraph: nextInlineGraph,
          ...(nextInlineLayout !== undefined ? { inlineLayout: nextInlineLayout } : {}),
        },
      },
    };

    const syncedNode = syncChamberPorts(updatedRaw, "inner_to_outer", prefabsById);

    return {
      ...structuredClone(currentGraph),
      nodes: {
        ...structuredClone(currentGraph.nodes),
        [uid]: syncedNode,
      },
    };
  };

  return updateLevel(rootTopology, 0);
}

export function findDeclaredPort(
  node: NodeInstance | undefined,
  side: "inputs" | "outputs",
  portId?: string,
): PortDef | undefined {
  if (!node) return undefined;
  const list = node.overrides.ports?.[side];
  if (!list || list.length === 0) return undefined;
  if (portId) {
    const exact = list.find((p) => p.id === portId);
    if (exact) return exact;
  }
  return list[0];
}

export function outputRoleForEdgeKind(kind: EdgeKind): OutputPortRole {
  switch (kind) {
    case "reject":
      return "reject";
    case "error":
      return "error";
    case "conditional":
      return "route";
    case "required":
    case "optional":
    default:
      return "normal";
  }
}

export function defaultNodeLayout(index: number): LayoutEntry {
  const col = index % 3;
  const row = Math.floor(index / 3);
  return { x: col * 280, y: row * 180, w: 240, h: 120 };
}

/**
 * 将当前画布中选中的若干活跃非总排节点封装为一个内联室节点（纯函数）。
 */
