/**
 * @calcite/graph —— Stage 3 室节点（Chamber / 芯片内联子图）纯逻辑引擎。
 *
 * 设计不变量：
 * 1. 室节点是 `primitive: "subgraph"` 且 `subgraph.mode === "chamber"` 的内联子图容器，
 *    携带 `inlineGraph` 与可选 `inlineLayout`；
 * 2. 内联嵌套**无任何机械深度上限**（支持任意长度 `chamberPath`，递归树遍历零 `maxDepth` 限制）；
 * 3. `inlineGraph` 内部固定包含左右两条总排节点：
 *    - `__chamber_in__`（`primitive: "source"`，其 `outputs` 镜像外壳 `inputs`）
 *    - `__chamber_out__`（`primitive: "sink"`，其 `inputs` 镜像外壳 `outputs`）
 * 4. 所有函数均为纯函数、零 I/O，不修改调用方入参。
 */
import type {
  BundleItem,
  EdgeDefV2,
  EdgeKind,
  GraphLayoutDef,
  GraphTopologyDef,
  InputPortRole,
  MediaAttachment,
  NodeConfig,
  NodeInstanceDef,
  NodeLayoutEntry,
  NodePortsConfig,
  OutputPortRole,
  PortDataType,
  PortDef,
  PortRole,
} from "@calcite/contract";

// ═══════════════════════════════════════════════════════════
// 常量与类型
// ═══════════════════════════════════════════════════════════

/** 室节点内部左总排（外部输入引脚镜像源）。 */
import { desugarWiringTopology } from "./wiring.ts";
import type { PrefabRegistryPort } from "./ports.ts";

export const CHAMBER_INPUT_BUS_UID = "__chamber_in__";

/** 室节点内部右总排（外部输出引脚镜像汇）。 */
export const CHAMBER_OUTPUT_BUS_UID = "__chamber_out__";

/** 运行期编译展开时，活跃输入引脚对应的虚拟 source 节点前缀。 */
export const CHAMBER_VIRTUAL_IN_PREFIX = "__chamber_pin_in_";

/** 运行期编译展开时，输出引脚对应的虚拟 sink 节点前缀。 */
export const CHAMBER_VIRTUAL_OUT_PREFIX = "__chamber_pin_out_";

/** 室节点沙箱试跑（allowNoSink）时无 sink 自动补挂的轻量虚拟测试汇。 */
export const CHAMBER_VIRTUAL_TEST_SINK_UID = "__chamber_test_sink__";

/**
 * 为室节点独立沙箱试跑计算安全、确定性的派生图 ID（仅含 `[A-Za-z0-9_.-]`，不以 `.` 结尾）。
 */
export function resolveChamberTestGraphId(
  rootGraphId: string,
  chamberPath: readonly string[],
): string {
  const sanitizeSegment = (raw: string): string => {
    const cleaned = raw
      .trim()
      .replace(/[^A-Za-z0-9_.-]+/g, "_")
      .replace(/^\.+|\.+$/g, "");
    return cleaned.length > 0 ? cleaned : "ch";
  };
  const rootSeg = sanitizeSegment(rootGraphId);
  const pathSeg = chamberPath.map(sanitizeSegment).join("__");
  const combined = pathSeg.length > 0 ? `${rootSeg}__ch_${pathSeg}` : `${rootSeg}__ch`;
  return combined.replace(/[. ]+$/, "") || "chamber_test";
}

export type ChamberPortSyncDirection = "outer_to_inner" | "inner_to_outer" | "merge";

export interface CreateEmptyChamberOptions {
  id?: string;
  name?: string;
  inputs?: PortDef[];
  outputs?: PortDef[];
  maxLoopCount?: number;
}

export interface EmptyChamberBundle {
  inlineGraph: GraphTopologyDef;
  inlineLayout: GraphLayoutDef;
  ports: NodePortsConfig;
}

export interface ChamberBusPinUsage {
  inputPinUsage: Record<string, number>;
  outputPinUsage: Record<string, number>;
}

export interface ChamberPathTarget {
  node: NodeInstanceDef;
  graph: GraphTopologyDef;
  layout?: GraphLayoutDef;
}

export interface WrapSelectionIntoChamberInput {
  topology: GraphTopologyDef;
  layout?: GraphLayoutDef;
  selectedUids: string[];
  chamberUid: string;
  chamberLabel?: string;
}

export interface WrapSelectionIntoChamberResult {
  topology: GraphTopologyDef;
  layout?: GraphLayoutDef;
  chamberUid: string;
  createdInputPins: PortDef[];
  createdOutputPins: PortDef[];
}

export interface ChamberOuterPortInput {
  content: string;
  attachments?: MediaAttachment[];
  dataType?: PortDataType;
  bundleItems?: BundleItem[];
}

export type ChamberPortInputPayload = ChamberOuterPortInput;

export interface CompileChamberForExecutionInput {
  chamberUid: string;
  inlineGraph: GraphTopologyDef;
  outerPortInputs: Record<string, ChamberOuterPortInput>;
  /** 可选：覆写编译产出拓扑的 id（室节点独立沙箱试跑时传入 resolveChamberTestGraphId）。 */
  compiledGraphId?: string;
  /** 可选：允许无输出总排连线且内部无活跃 sink 时自动补挂虚拟测试汇 __chamber_test_sink__。 */
  allowNoSink?: boolean;
  /** 可选：预制件注册表（供内部自定义/变体布线脱糖使用）。 */
  prefabs?: PrefabRegistryPort;
}

export interface CompileChamberForExecutionResult {
  topology: GraphTopologyDef;
  activeInputPinIds: string[];
  skippedUnusedPinIds: string[];
  outputPinSourceMap: Record<string, Array<{ fromNodeUid: string; fromPort?: string }>>;
  outputPinSinkUids: Record<string, string>;
  /** 当 allowNoSink 自动补挂虚拟测试汇时为 true。 */
  hasVirtualSink?: boolean;
}

// ═══════════════════════════════════════════════════════════
// 判定与辅助工具
// ═══════════════════════════════════════════════════════════

const INPUT_ROLES: ReadonlySet<string> = new Set<InputPortRole>([
  "required",
  "optional",
  "context",
  "feedback",
]);

const OUTPUT_ROLES: ReadonlySet<string> = new Set<OutputPortRole>([
  "normal",
  "reject",
  "error",
  "route",
  "artifact",
]);

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sanitizePinToken(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned.length > 0 ? cleaned : "pin";
}

function uniqueId(base: string, taken: ReadonlySet<string>): string {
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
  // 内部左总排是 source，其端口作为内部数据的出口（role 归一为 normal，不破坏原字段）
  if (!cloned.role || !OUTPUT_ROLES.has(cloned.role)) {
    cloned.role = "normal";
  }
  return cloned;
}

function toOutputBusInputPort(outerOutput: PortDef): PortDef {
  const cloned = structuredClone(outerOutput);
  // 内部右总排是 sink，其端口作为内部数据的汇入口
  if (!cloned.role || !INPUT_ROLES.has(cloned.role)) {
    cloned.role = cloned.optional ? "optional" : "required";
  }
  if (cloned.multiple === undefined) {
    cloned.multiple = true;
  }
  return cloned;
}

function createInputBusNode(outputs: PortDef[]): NodeInstanceDef {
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

function createOutputBusNode(inputs: PortDef[]): NodeInstanceDef {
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

/** 判断节点是否为室节点（芯片内联子图容器）。 */
export function isChamberNode(
  node:
    | NodeInstanceDef
    | {
        primitive: string;
        prefabId?: string;
        config?: Partial<NodeConfig>;
        overrides?: Partial<NodeConfig>;
      }
    | null
    | undefined,
): boolean {
  if (!node || node.primitive !== "subgraph") return false;
  const subgraph =
    ("config" in node ? node.config?.subgraph : undefined) ??
    ("overrides" in node ? node.overrides?.subgraph : undefined);
  if (subgraph?.mode === "chamber") return true;
  if (subgraph?.mode === "external") return false;
  if (subgraph?.inlineGraph !== undefined) return true;
  if ("prefabId" in node && node.prefabId === "builtin:chamber") return true;
  return false;
}

// ═══════════════════════════════════════════════════════════
// 1. 创建空室节点与总排端口同步
// ═══════════════════════════════════════════════════════════

/**
 * 创建空白室节点内联拓扑、坐标布局与外壳端口声明。
 * 内部默认包含左总排 `__chamber_in__` (80, 180) 与右总排 `__chamber_out__` (760, 180)。
 */
export function createEmptyChamber(opts?: CreateEmptyChamberOptions): EmptyChamberBundle {
  const id = opts?.id?.trim() || "chamber_inline";
  const name = opts?.name?.trim() || "室节点内部";

  const rawInputs: PortDef[] =
    opts?.inputs !== undefined
      ? dedupePorts(opts.inputs)
      : [{ id: "in", label: "主输入", dataType: "any", role: "required", multiple: true }];
  const rawOutputs: PortDef[] =
    opts?.outputs !== undefined
      ? dedupePorts(opts.outputs)
      : [{ id: "out", label: "主输出", dataType: "text", role: "normal" }];

  const outerInputs = rawInputs.map((port) => normalizeOuterInputPort(port));
  const outerOutputs = rawOutputs.map((port) => normalizeOuterOutputPort(port));

  const inlineGraph: GraphTopologyDef = {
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

  const inlineLayout: GraphLayoutDef = {
    schemaVersion: 1,
    graphId: id,
    nodes: {
      [CHAMBER_INPUT_BUS_UID]: {
        x: 80,
        y: 180,
        w: 180,
        h: Math.max(140, 60 + outerInputs.length * 36),
      },
      [CHAMBER_OUTPUT_BUS_UID]: {
        x: 760,
        y: 180,
        w: 180,
        h: Math.max(140, 60 + outerOutputs.length * 36),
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

/**
 * 同步室节点外壳引脚与内部左右总排引脚，保证内外 100% 一致（纯函数，不修改入参）。
 * - `outer_to_inner`: 外壳 `overrides.ports` 覆写内部 `__chamber_in__` / `__chamber_out__`
 * - `inner_to_outer`: 内部总排覆写外壳 `overrides.ports`
 * - `merge`（默认）: 以外壳顺序为基准，合并内部总排新增引脚
 */
export function syncChamberPorts(
  chamberNode: NodeInstanceDef,
  opts?: { direction?: ChamberPortSyncDirection },
): NodeInstanceDef {
  const next = structuredClone(chamberNode);
  if (!isChamberNode(next)) return next;

  const direction: ChamberPortSyncDirection = opts?.direction ?? "merge";
  const subCfg = next.overrides.subgraph;
  const fallbackBundle = createEmptyChamber({
    id: subCfg?.inlineGraph?.id ?? `${next.uid}_inline`,
    name: next.overrides.label || next.uid,
    inputs: next.overrides.ports?.inputs ?? [],
    outputs: next.overrides.ports?.outputs ?? [],
  });

  const inlineGraph: GraphTopologyDef = subCfg?.inlineGraph
    ? structuredClone(subCfg.inlineGraph)
    : fallbackBundle.inlineGraph;

  const existingInBus = inlineGraph.nodes[CHAMBER_INPUT_BUS_UID];
  const existingOutBus = inlineGraph.nodes[CHAMBER_OUTPUT_BUS_UID];

  const outerInputs = dedupePorts(next.overrides.ports?.inputs ?? []);
  const outerOutputs = dedupePorts(next.overrides.ports?.outputs ?? []);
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
    // merge：以外壳引脚为主序，补齐内部新增引脚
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

  const nextInBus: NodeInstanceDef = existingInBus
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

  const nextOutBus: NodeInstanceDef = existingOutBus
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

  let nextLayout = subCfg?.inlineLayout ? structuredClone(subCfg.inlineLayout) : undefined;
  if (nextLayout) {
    if (!nextLayout.nodes[CHAMBER_INPUT_BUS_UID]) {
      nextLayout.nodes[CHAMBER_INPUT_BUS_UID] = {
        x: 80,
        y: 180,
        w: 180,
        h: Math.max(140, 60 + resolvedInputs.length * 36),
      };
    }
    if (!nextLayout.nodes[CHAMBER_OUTPUT_BUS_UID]) {
      nextLayout.nodes[CHAMBER_OUTPUT_BUS_UID] = {
        x: 760,
        y: 180,
        w: 180,
        h: Math.max(140, 60 + resolvedOutputs.length * 36),
      };
    }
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
      mode: "chamber",
      inlineGraph,
      ...(nextLayout !== undefined ? { inlineLayout: nextLayout } : {}),
    },
  };

  return next;
}

// ═══════════════════════════════════════════════════════════
// 2. 总排引脚连线统计（驱动 UI "未引线" 标记 & 运行期零开销剪枝）
// ═══════════════════════════════════════════════════════════

/**
 * 统计 `inlineGraph` 中每个输入总排引脚的启用出边数，以及每个输出总排引脚的启用入边数。
 * 未被引线的已声明引脚计数为 0。
 */
export function getChamberBusPinUsage(inlineGraph: GraphTopologyDef): ChamberBusPinUsage {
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

// ═══════════════════════════════════════════════════════════
// 3. 任意深度嵌套路径读写（无任何机械深度上限）
// ═══════════════════════════════════════════════════════════

/**
 * 沿 `path` 逐层定位嵌套室节点及其 `inlineGraph` / `inlineLayout`。
 * 不设任何机械深度上限。
 */
export function getChamberAtPath(
  root: GraphTopologyDef,
  path: readonly string[],
): ChamberPathTarget | undefined {
  if (path.length === 0) return undefined;

  let currentGraph: GraphTopologyDef = root;
  for (let i = 0; i < path.length; i += 1) {
    const uid = path[i]!;
    const node = currentGraph.nodes[uid];
    if (!node || !isChamberNode(node)) return undefined;
    const subCfg = node.overrides.subgraph;
    const inlineGraph = subCfg?.inlineGraph;
    if (!inlineGraph) return undefined;

    if (i === path.length - 1) {
      return {
        node,
        graph: inlineGraph,
        ...(subCfg?.inlineLayout !== undefined ? { layout: subCfg.inlineLayout } : {}),
      };
    }
    currentGraph = inlineGraph;
  }

  return undefined;
}

/**
 * 不可变地更新任意嵌套深度的室节点，并在回溯路径上对每一级祖先室节点自动执行
 * `syncChamberPorts(..., { direction: "inner_to_outer" })`，确保内部总排引脚变更即时反映到外壳。
 * 不设任何机械深度上限。
 */
export function updateChamberAtPath(
  root: GraphTopologyDef,
  path: readonly string[],
  updater: (ctx: ChamberPathTarget) => { graph: GraphTopologyDef; layout?: GraphLayoutDef },
): GraphTopologyDef {
  if (path.length === 0) {
    throw new Error("chamberPath 不能为空");
  }

  const updateLevel = (currentGraph: GraphTopologyDef, depth: number): GraphTopologyDef => {
    const uid = path[depth]!;
    const node = currentGraph.nodes[uid];
    if (!node || !isChamberNode(node)) {
      throw new Error(`路径 ${path.slice(0, depth + 1).join(" / ")} 未找到室节点：${uid}`);
    }
    const subCfg = node.overrides.subgraph;
    if (!subCfg?.inlineGraph) {
      throw new Error(`室节点 ${uid} 缺少 inlineGraph`);
    }

    let nextInlineGraph: GraphTopologyDef;
    let nextInlineLayout: GraphLayoutDef | undefined = subCfg.inlineLayout
      ? structuredClone(subCfg.inlineLayout)
      : undefined;

    if (depth === path.length - 1) {
      const result = updater({
        node: structuredClone(node),
        graph: structuredClone(subCfg.inlineGraph),
        ...(nextInlineLayout !== undefined ? { layout: structuredClone(nextInlineLayout) } : {}),
      });
      nextInlineGraph = structuredClone(result.graph);
      if (result.layout !== undefined) {
        nextInlineLayout = structuredClone(result.layout);
      }
    } else {
      nextInlineGraph = updateLevel(subCfg.inlineGraph, depth + 1);
    }

    const updatedRaw: NodeInstanceDef = {
      ...structuredClone(node),
      overrides: {
        ...structuredClone(node.overrides),
        subgraph: {
          ...structuredClone(subCfg),
          mode: "chamber",
          inlineGraph: nextInlineGraph,
          ...(nextInlineLayout !== undefined ? { inlineLayout: nextInlineLayout } : {}),
        },
      },
    };

    const syncedNode = syncChamberPorts(updatedRaw, { direction: "inner_to_outer" });

    return {
      ...structuredClone(currentGraph),
      nodes: {
        ...structuredClone(currentGraph.nodes),
        [uid]: syncedNode,
      },
    };
  };

  return updateLevel(root, 0);
}

// ═══════════════════════════════════════════════════════════
// 4. 圈选封装为室节点（Wrap Selection into Chamber）
// ═══════════════════════════════════════════════════════════

function findDeclaredPort(
  node: NodeInstanceDef | undefined,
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

function outputRoleForEdgeKind(kind: EdgeKind): OutputPortRole {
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

function defaultNodeLayout(index: number): NodeLayoutEntry {
  const col = index % 3;
  const row = Math.floor(index / 3);
  return { x: col * 280, y: row * 180, w: 240, h: 120 };
}

/**
 * 将当前画布中选中的若干活跃非总排节点封装为一个内联室节点：
 * - 选中节点及其完全内部连线整体迁入 `inlineGraph`（坐标归一化到左右总排之间）；
 * - 每条跨越进入选中集的外部连线 → 新增一个输入引脚 + 外部连向室节点 + 内部从 `__chamber_in__` 连向原目标；
 * - 每条跨越离开选中集的外部连线 → 新增一个输出引脚 + 内部连向 `__chamber_out__` + 外部从室节点连向原下游；
 * - 完整保留 `kind` / `fromPort` / `toPort` / `conditionRoute` / `label` / `enabled`。
 */
export function wrapSelectionIntoChamber(
  input: WrapSelectionIntoChamberInput,
): WrapSelectionIntoChamberResult {
  const chamberUid = input.chamberUid.trim();
  if (!chamberUid || isChamberBusUid(chamberUid)) {
    throw new Error(`非法的室节点 UID：${input.chamberUid}`);
  }
  if (input.topology.nodes[chamberUid] !== undefined) {
    throw new Error(`室节点 UID 已存在：${chamberUid}`);
  }

  // 过滤：去重、必须存在于拓扑中、必须为 active、且排除总排节点
  const selectedUnique: string[] = [];
  const seenSel = new Set<string>();
  for (const uid of input.selectedUids) {
    if (seenSel.has(uid) || isChamberBusUid(uid)) continue;
    const node = input.topology.nodes[uid];
    if (!node || node.lifecycle !== "active") continue;
    seenSel.add(uid);
    selectedUnique.push(uid);
  }
  if (selectedUnique.length === 0) {
    throw new Error("至少需要选中一个活跃的非总排节点才能封装为室节点");
  }

  const selectedSorted = [...selectedUnique].sort(compareIds);
  const selectedSet = new Set(selectedSorted);

  const nextTopology = structuredClone(input.topology);
  const nextLayout = input.layout ? structuredClone(input.layout) : undefined;

  const inlineNodes: Record<string, NodeInstanceDef> = {};
  const inlineEdges: Record<string, EdgeDefV2> = {};

  for (const uid of selectedSorted) {
    inlineNodes[uid] = structuredClone(nextTopology.nodes[uid]!);
  }

  const allOuterEdges = Object.values(input.topology.edges).sort((a, b) =>
    compareIds(a.id, b.id),
  );
  const usedInlineEdgeIds = new Set<string>();
  const usedInputPinIds = new Set<string>();
  const usedOutputPinIds = new Set<string>();

  const createdInputPins: PortDef[] = [];
  const createdOutputPins: PortDef[] = [];
  const inputMap: Record<string, string> = {};
  const outputMap: Record<string, string> = {};

  // 先收集完全内部边
  const movedEdgeIds = new Set<string>();
  for (const edge of allOuterEdges) {
    if (selectedSet.has(edge.from) && selectedSet.has(edge.to)) {
      inlineEdges[edge.id] = structuredClone(edge);
      usedInlineEdgeIds.add(edge.id);
      movedEdgeIds.add(edge.id);
      delete nextTopology.edges[edge.id];
    }
  }

  let inSeq = 0;
  let outSeq = 0;

  // 处理跨边界入边（外部 → 内部）与跨边界出边（内部 → 外部）
  for (const edge of allOuterEdges) {
    const fromInside = selectedSet.has(edge.from);
    const toInside = selectedSet.has(edge.to);

    if (!fromInside && toInside) {
      inSeq += 1;
      const fromNode = input.topology.nodes[edge.from];
      const toNode = input.topology.nodes[edge.to];
      const targetPortDef = findDeclaredPort(toNode, "inputs", edge.toPort);
      const sourcePortDef = findDeclaredPort(fromNode, "outputs", edge.fromPort);

      const candidateBase =
        edge.toPort && edge.toPort !== "in"
          ? sanitizePinToken(edge.toPort)
          : edge.fromPort && edge.fromPort !== "required" && edge.fromPort !== "out"
            ? sanitizePinToken(edge.fromPort)
            : `in_${inSeq}`;
      const pinId = uniqueId(candidateBase, usedInputPinIds);
      usedInputPinIds.add(pinId);

      const dataType: PortDataType =
        targetPortDef?.dataType ?? sourcePortDef?.dataType ?? "any";
      const targetLabel = toNode?.overrides.label || edge.to;
      const pinLabel =
        edge.label?.trim() ||
        targetPortDef?.label ||
        `${targetLabel} · ${edge.toPort || `输入 ${inSeq}`}`;

      const inputPin: PortDef = {
        id: pinId,
        label: pinLabel,
        dataType,
        role: edge.kind === "optional" ? "optional" : "required",
        ...(edge.kind === "optional" ? { optional: true } : {}),
        multiple: true,
      };
      createdInputPins.push(inputPin);
      inputMap[pinId] = edge.id;

      // 外部边改指室节点（完整保留 kind / fromPort / conditionRoute / label / enabled）
      const updatedOuterEdge: EdgeDefV2 = {
        ...structuredClone(edge),
        to: chamberUid,
        toPort: pinId,
      };
      nextTopology.edges[edge.id] = updatedOuterEdge;

      // 内部边：__chamber_in__ -> 原目标节点（完整保留 toPort / label / enabled；source 起点保持合法 kind）
      const internalEdgeId = uniqueId(`${edge.id}__in`, usedInlineEdgeIds);
      usedInlineEdgeIds.add(internalEdgeId);
      const internalKind: EdgeKind = edge.kind === "optional" ? "optional" : "required";
      const internalEdge: EdgeDefV2 = {
        id: internalEdgeId,
        from: CHAMBER_INPUT_BUS_UID,
        to: edge.to,
        fromPort: pinId,
        ...(edge.toPort !== undefined ? { toPort: edge.toPort } : {}),
        kind: internalKind,
        ...(edge.label !== undefined ? { label: edge.label } : {}),
        enabled: edge.enabled,
      };
      inlineEdges[internalEdgeId] = internalEdge;
    } else if (fromInside && !toInside) {
      outSeq += 1;
      const fromNode = input.topology.nodes[edge.from];
      const toNode = input.topology.nodes[edge.to];
      const sourcePortDef = findDeclaredPort(fromNode, "outputs", edge.fromPort);
      const targetPortDef = findDeclaredPort(toNode, "inputs", edge.toPort);

      const candidateBase =
        edge.fromPort && edge.fromPort !== "required" && edge.fromPort !== "out"
          ? sanitizePinToken(edge.fromPort)
          : edge.toPort && edge.toPort !== "in"
            ? sanitizePinToken(edge.toPort)
            : `out_${outSeq}`;
      const pinId = uniqueId(candidateBase, usedOutputPinIds);
      usedOutputPinIds.add(pinId);

      const dataType: PortDataType =
        sourcePortDef?.dataType ?? targetPortDef?.dataType ?? "any";
      const sourceLabel = fromNode?.overrides.label || edge.from;
      const pinLabel =
        edge.label?.trim() ||
        sourcePortDef?.label ||
        `${sourceLabel} · ${edge.fromPort || `输出 ${outSeq}`}`;

      const outputPin: PortDef = {
        id: pinId,
        label: pinLabel,
        dataType,
        role: outputRoleForEdgeKind(edge.kind),
        ...(edge.conditionRoute !== undefined ? { routeKey: edge.conditionRoute } : {}),
      };
      createdOutputPins.push(outputPin);
      outputMap[pinId] = edge.id;

      // 内部边：原源节点 -> __chamber_out__（完整保留 fromPort / kind / conditionRoute / label / enabled）
      const internalEdgeId = uniqueId(`${edge.id}__out`, usedInlineEdgeIds);
      usedInlineEdgeIds.add(internalEdgeId);
      const internalEdge: EdgeDefV2 = {
        id: internalEdgeId,
        from: edge.from,
        to: CHAMBER_OUTPUT_BUS_UID,
        ...(edge.fromPort !== undefined ? { fromPort: edge.fromPort } : {}),
        toPort: pinId,
        kind: edge.kind,
        ...(edge.conditionRoute !== undefined ? { conditionRoute: edge.conditionRoute } : {}),
        ...(edge.label !== undefined ? { label: edge.label } : {}),
        enabled: edge.enabled,
      };
      inlineEdges[internalEdgeId] = internalEdge;

      // 外部边改自室节点出发（完整保留 kind / toPort / conditionRoute / label / enabled）
      const updatedOuterEdge: EdgeDefV2 = {
        ...structuredClone(edge),
        from: chamberUid,
        fromPort: pinId,
      };
      nextTopology.edges[edge.id] = updatedOuterEdge;
    }
  }

  // 构建内联拓扑与布局归一化
  const chamberName = input.chamberLabel?.trim() || `室节点 ${chamberUid}`;
  const inlineGraphId = `${chamberUid}_inline`;
  inlineNodes[CHAMBER_INPUT_BUS_UID] = createInputBusNode(createdInputPins);
  inlineNodes[CHAMBER_OUTPUT_BUS_UID] = createOutputBusNode(createdOutputPins);

  const inlineGraph: GraphTopologyDef = {
    schemaVersion: 2,
    id: inlineGraphId,
    name: chamberName,
    profileTags: [],
    version: 1,
    maxLoopCount: input.topology.maxLoopCount,
    blackboard: structuredClone(input.topology.blackboard),
    nodes: inlineNodes,
    edges: inlineEdges,
  };

  // 计算坐标归一化（左总排 x=80，中间节点从 x=340 起，右总排在所有节点右侧）
  const origEntries = new Map<string, NodeLayoutEntry>();
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  selectedSorted.forEach((uid, idx) => {
    const entry = input.layout?.nodes[uid]
      ? structuredClone(input.layout.nodes[uid]!)
      : defaultNodeLayout(idx);
    origEntries.set(uid, entry);
    if (entry.x < minX) minX = entry.x;
    if (entry.y < minY) minY = entry.y;
    if (entry.x + entry.w > maxX) maxX = entry.x + entry.w;
    if (entry.y + entry.h > maxY) maxY = entry.y + entry.h;
  });

  if (!Number.isFinite(minX)) minX = 0;
  if (!Number.isFinite(minY)) minY = 0;
  if (!Number.isFinite(maxX)) maxX = 240;
  if (!Number.isFinite(maxY)) maxY = 120;

  const shiftX = 340 - minX;
  const shiftY = 80 - minY;
  const inlineLayoutNodes: Record<string, NodeLayoutEntry> = {};

  let normMaxRight = 580;
  let normMinY = Number.POSITIVE_INFINITY;
  let normMaxBottom = Number.NEGATIVE_INFINITY;

  for (const uid of selectedSorted) {
    const orig = origEntries.get(uid)!;
    const moved: NodeLayoutEntry = {
      ...orig,
      x: Math.round(orig.x + shiftX),
      y: Math.round(orig.y + shiftY),
    };
    inlineLayoutNodes[uid] = moved;
    if (moved.x + moved.w > normMaxRight) normMaxRight = moved.x + moved.w;
    if (moved.y < normMinY) normMinY = moved.y;
    if (moved.y + moved.h > normMaxBottom) normMaxBottom = moved.y + moved.h;
  }

  const normCenterY =
    Number.isFinite(normMinY) && Number.isFinite(normMaxBottom)
      ? (normMinY + normMaxBottom) / 2
      : 220;
  const inBusH = Math.max(140, 60 + createdInputPins.length * 36);
  const outBusH = Math.max(140, 60 + createdOutputPins.length * 36);

  inlineLayoutNodes[CHAMBER_INPUT_BUS_UID] = {
    x: 80,
    y: Math.max(80, Math.round(normCenterY - inBusH / 2)),
    w: 180,
    h: inBusH,
  };
  inlineLayoutNodes[CHAMBER_OUTPUT_BUS_UID] = {
    x: Math.max(760, Math.round(normMaxRight + 100)),
    y: Math.max(80, Math.round(normCenterY - outBusH / 2)),
    w: 180,
    h: outBusH,
  };

  const inlineEdgePoints: Record<string, Array<{ x: number; y: number }>> = {};
  if (nextLayout?.edgePoints) {
    for (const edgeId of movedEdgeIds) {
      const pts = nextLayout.edgePoints[edgeId];
      if (pts) {
        inlineEdgePoints[edgeId] = pts.map((pt) => ({
          x: Math.round(pt.x + shiftX),
          y: Math.round(pt.y + shiftY),
        }));
        delete nextLayout.edgePoints[edgeId];
      }
    }
  }

  const inlineLayout: GraphLayoutDef = {
    schemaVersion: 1,
    graphId: inlineGraphId,
    nodes: inlineLayoutNodes,
    ...(Object.keys(inlineEdgePoints).length > 0 ? { edgePoints: inlineEdgePoints } : {}),
  };

  // 从外层拓扑删除已封装节点并插入室节点
  for (const uid of selectedSorted) {
    delete nextTopology.nodes[uid];
  }

  const rawChamberNode: NodeInstanceDef = {
    uid: chamberUid,
    prefabId: "builtin:chamber",
    primitive: "subgraph",
    overrides: {
      label: chamberName,
      persona: "",
      toolMode: "none",
      tools: [],
      outputContract: { mode: "text" },
      ports: {
        inputs: createdInputPins,
        outputs: createdOutputPins,
      },
      subgraph: {
        mode: "chamber",
        targetGraphId: "",
        inputMap,
        outputMap,
        inlineGraph,
        inlineLayout,
      },
    },
    lifecycle: "active",
    execMode: "active",
  };

  const chamberNode = syncChamberPorts(rawChamberNode, { direction: "outer_to_inner" });
  nextTopology.nodes[chamberUid] = chamberNode;

  // 更新外层布局（若提供）
  if (nextLayout) {
    for (const uid of selectedSorted) {
      delete nextLayout.nodes[uid];
    }
    const centerX = (minX + maxX) / 2;
    const centerY = (minY + maxY) / 2;
    const chipW = 260;
    const chipH = Math.max(140, 64 + Math.max(createdInputPins.length, createdOutputPins.length) * 32);
    nextLayout.nodes[chamberUid] = {
      x: Math.round(centerX - chipW / 2),
      y: Math.round(centerY - chipH / 2),
      w: chipW,
      h: chipH,
    };
  }

  return {
    topology: nextTopology,
    ...(nextLayout !== undefined ? { layout: nextLayout } : {}),
    chamberUid,
    createdInputPins: chamberNode.overrides.ports?.inputs ?? [],
    createdOutputPins: chamberNode.overrides.ports?.outputs ?? [],
  };
}

// ═══════════════════════════════════════════════════════════
// 5. 运行期编译展开（Compile Chamber for Execution）
// ═══════════════════════════════════════════════════════════

function formatBundleFallbackContent(bundleItems?: BundleItem[]): string {
  if (!bundleItems || bundleItems.length === 0) return "";
  return bundleItems
    .map((item) => {
      const header = item.label ? `### ${item.label}` : "";
      return [header, item.content].filter(Boolean).join("\n");
    })
    .filter(Boolean)
    .join("\n\n");
}

/**
 * 将室节点 `inlineGraph` 展开为 `MessageFlowRuntimeV2` 可直接执行的纯拓扑：
 * - 仅对在内部存在启用出边的输入引脚生成虚拟 source 节点 `__chamber_pin_in_<pinId>`；
 * - 未引线的外部输入引脚全部剪枝并记入 `skippedUnusedPinIds`（零 Token 消耗、零 Barrier 阻塞）；
 * - 将连向 `__chamber_out__` 的内部边按输出引脚映射到虚拟 sink 节点 `__chamber_pin_out_<pinId>`
 *   并产出 `outputPinSourceMap` 与 `outputPinSinkUids`，供调用方汇总 `portOutputs`；
 * - 内部嵌套的子室节点保持 `primitive: "subgraph"` + `mode: "chamber"` 原样保留，支持无限层递归执行。
 */
export function compileChamberForExecution(
  input: CompileChamberForExecutionInput,
): CompileChamberForExecutionResult {
  const srcGraph = desugarWiringTopology(structuredClone(input.inlineGraph), input.prefabs).topology;
  const usage = getChamberBusPinUsage(srcGraph);

  const inBus = srcGraph.nodes[CHAMBER_INPUT_BUS_UID];
  const outBus = srcGraph.nodes[CHAMBER_OUTPUT_BUS_UID];
  const declaredInPins = inBus?.overrides.ports?.outputs ?? [];
  const declaredOutPins = outBus?.overrides.ports?.inputs ?? [];

  const declaredInById = new Map(declaredInPins.map((p) => [p.id, p]));
  const declaredOutById = new Map(declaredOutPins.map((p) => [p.id, p]));
  const defaultInPinId = declaredInPins[0]?.id ?? "in";
  const defaultOutPinId = declaredOutPins[0]?.id ?? "out";

  // 收集全部候选输入引脚（保持声明序 → 内部引线序 → 外部传入序）
  const candidateInPinIds: string[] = [];
  const seenInCandidates = new Set<string>();
  const addInCandidate = (pinId: string): void => {
    const clean = pinId.trim();
    if (!clean || seenInCandidates.has(clean)) return;
    seenInCandidates.add(clean);
    candidateInPinIds.push(clean);
  };
  for (const pin of declaredInPins) addInCandidate(pin.id);
  for (const pinId of Object.keys(usage.inputPinUsage).sort(compareIds)) addInCandidate(pinId);
  for (const pinId of Object.keys(input.outerPortInputs).sort(compareIds)) addInCandidate(pinId);

  const activeInputPinIds: string[] = [];
  const skippedUnusedPinIds: string[] = [];
  for (const pinId of candidateInPinIds) {
    if ((usage.inputPinUsage[pinId] ?? 0) > 0) {
      activeInputPinIds.push(pinId);
    } else {
      skippedUnusedPinIds.push(pinId);
    }
  }

  // 构建展开后的节点表（剔除左右总排，保留全部内部节点含嵌套室节点）
  const compiledNodes: Record<string, NodeInstanceDef> = {};
  for (const [uid, node] of Object.entries(srcGraph.nodes)) {
    if (isChamberBusUid(uid)) continue;
    compiledNodes[uid] = structuredClone(node);
  }

  // 为每个活跃输入引脚生成虚拟 source 节点
  for (const pinId of activeInputPinIds) {
    const virtualUid = `${CHAMBER_VIRTUAL_IN_PREFIX}${pinId}`;
    const pinDef = declaredInById.get(pinId);
    const outerPayload = input.outerPortInputs[pinId];
    const defaultContent =
      outerPayload?.content !== undefined && outerPayload.content.length > 0
        ? outerPayload.content
        : formatBundleFallbackContent(outerPayload?.bundleItems);
    const attachments: MediaAttachment[] = outerPayload?.attachments
      ? structuredClone(outerPayload.attachments)
      : [];
    const dataType: PortDataType = outerPayload?.dataType ?? pinDef?.dataType ?? "any";

    compiledNodes[virtualUid] = {
      uid: virtualUid,
      primitive: "source",
      overrides: {
        label: pinDef?.label ?? `输入引脚 ${pinId}`,
        persona: "",
        toolMode: "none",
        tools: [],
        source: {
          active: true,
          supply: "infinite",
          mode: attachments.length > 0 ? "media" : "text",
          defaultContent,
          ...(attachments.length > 0 ? { attachments } : {}),
        },
        ports: {
          inputs: [],
          outputs: [
            {
              id: pinId,
              label: pinDef?.label ?? pinId,
              dataType,
              role: "normal",
            },
          ],
        },
      },
      lifecycle: "active",
      execMode: "active",
    };
  }

  // 准备输出引脚映射与虚拟 sink 汇聚
  const outputPinSourceMap: Record<string, Array<{ fromNodeUid: string; fromPort?: string }>> = {};
  const outputPinSinkUids: Record<string, string> = {};
  const outPinEdgeKinds = new Map<string, Set<EdgeKind>>();

  for (const pin of declaredOutPins) {
    if (pin.id) outputPinSourceMap[pin.id] = [];
  }

  const activeOriginalNodes = new Set<string>();
  for (const [uid, node] of Object.entries(srcGraph.nodes)) {
    if (node.lifecycle === "active") activeOriginalNodes.add(uid);
  }

  // 重写边表
  const compiledEdges: Record<string, EdgeDefV2> = {};
  const sortedEdges = Object.values(srcGraph.edges).sort((a, b) => compareIds(a.id, b.id));

  for (const edge of sortedEdges) {
    const touchesBus = isChamberBusUid(edge.from) || isChamberBusUid(edge.to);
    if (!edge.enabled) {
      if (!touchesBus) {
        compiledEdges[edge.id] = structuredClone(edge);
      }
      continue;
    }

    if (touchesBus && (!activeOriginalNodes.has(edge.from) || !activeOriginalNodes.has(edge.to))) {
      continue;
    }

    const nextEdge = structuredClone(edge);

    if (nextEdge.from === CHAMBER_INPUT_BUS_UID) {
      const inPinId = nextEdge.fromPort?.trim() || defaultInPinId;
      nextEdge.from = `${CHAMBER_VIRTUAL_IN_PREFIX}${inPinId}`;
      nextEdge.fromPort = inPinId;
    }

    if (nextEdge.to === CHAMBER_OUTPUT_BUS_UID) {
      const outPinId = nextEdge.toPort?.trim() || defaultOutPinId;
      const virtualSinkUid = `${CHAMBER_VIRTUAL_OUT_PREFIX}${outPinId}`;
      outputPinSinkUids[outPinId] = virtualSinkUid;

      if (!outputPinSourceMap[outPinId]) {
        outputPinSourceMap[outPinId] = [];
      }
      outputPinSourceMap[outPinId]!.push({
        fromNodeUid: nextEdge.from,
        ...(nextEdge.fromPort !== undefined ? { fromPort: nextEdge.fromPort } : {}),
      });

      const kinds = outPinEdgeKinds.get(outPinId) ?? new Set<EdgeKind>();
      kinds.add(nextEdge.kind);
      outPinEdgeKinds.set(outPinId, kinds);

      nextEdge.to = virtualSinkUid;
      nextEdge.toPort = outPinId;
      // 防止 reject 边直连虚拟 sink 触发 diagnoseGraphV2 E05
      if (nextEdge.kind === "reject") {
        nextEdge.kind = "optional";
      }
    }

    compiledEdges[nextEdge.id] = nextEdge;
  }

  // 为每个存在上游来源的输出引脚生成虚拟 sink 节点（纯内存收集，绝不落盘）
  for (const [outPinId, virtualSinkUid] of Object.entries(outputPinSinkUids)) {
    const pinDef = declaredOutById.get(outPinId);
    const kinds = outPinEdgeKinds.get(outPinId);
    const allConditional =
      kinds !== undefined && kinds.size > 0 && [...kinds].every((k) => k === "conditional");

    compiledNodes[virtualSinkUid] = {
      uid: virtualSinkUid,
      primitive: "sink",
      overrides: {
        label: pinDef?.label ?? `输出引脚 ${outPinId}`,
        persona: "",
        toolMode: "none",
        tools: [],
        joinPolicy: allConditional ? "XOR" : "AND",
        sink: {
          writeFile: false,
          outputPath: "",
          format: "raw",
        },
        ports: {
          inputs: [
            {
              id: outPinId,
              label: pinDef?.label ?? outPinId,
              dataType: pinDef?.dataType ?? "any",
              role: "required",
              multiple: true,
            },
          ],
          outputs: [],
        },
      },
      lifecycle: "active",
      execMode: "active",
    };
  }

  // 室节点沙箱试跑（allowNoSink）：若无输出总排引线且内部没有任何活跃 sink，
  // 自动将所有活跃叶子节点接入轻量虚拟测试汇 __chamber_test_sink__（writeFile: false），避免 blocked_no_sink_output。
  let hasVirtualSink = false;
  if (input.allowNoSink === true && Object.keys(outputPinSinkUids).length === 0) {
    const hasActiveSink = Object.values(compiledNodes).some(
      (n) => n.primitive === "sink" && n.lifecycle === "active" && n.execMode !== "mute",
    );
    if (!hasActiveSink) {
      const activeCompiledUids = new Set(
        Object.values(compiledNodes)
          .filter((n) => n.lifecycle === "active" && n.execMode !== "mute")
          .map((n) => n.uid),
      );
      const hasForwardOut = new Set<string>();
      for (const edge of Object.values(compiledEdges)) {
        if (!edge.enabled) continue;
        if (edge.kind === "reject" || edge.kind === "error") continue;
        if (activeCompiledUids.has(edge.from) && activeCompiledUids.has(edge.to)) {
          hasForwardOut.add(edge.from);
        }
      }
      const allLeaves = [...activeCompiledUids]
        .filter((uid) => !hasForwardOut.has(uid))
        .sort(compareIds);
      const nonSourceLeaves = allLeaves.filter(
        (uid) => compiledNodes[uid]?.primitive !== "source",
      );
      const targetLeaves = nonSourceLeaves.length > 0 ? nonSourceLeaves : allLeaves;

      if (targetLeaves.length > 0) {
        hasVirtualSink = true;
        compiledNodes[CHAMBER_VIRTUAL_TEST_SINK_UID] = {
          uid: CHAMBER_VIRTUAL_TEST_SINK_UID,
          primitive: "sink",
          overrides: {
            label: "室测试虚拟汇",
            persona: "",
            toolMode: "none",
            tools: [],
            joinPolicy: "AND",
            sink: {
              writeFile: false,
              outputPath: "",
              format: "raw",
            },
            ports: {
              inputs: [
                {
                  id: "in",
                  label: "测试汇入",
                  dataType: "any",
                  role: "required",
                  multiple: true,
                },
              ],
              outputs: [],
            },
          },
          lifecycle: "active",
          execMode: "active",
        };
        const usedEdgeIds = new Set(Object.keys(compiledEdges));
        for (const leafUid of targetLeaves) {
          const edgeId = uniqueId(`__chamber_test_edge_${leafUid}`, usedEdgeIds);
          usedEdgeIds.add(edgeId);
          compiledEdges[edgeId] = {
            id: edgeId,
            from: leafUid,
            to: CHAMBER_VIRTUAL_TEST_SINK_UID,
            toPort: "in",
            kind: "required",
            enabled: true,
          };
        }
      }
    }
  }

  const topology: GraphTopologyDef = {
    schemaVersion: 2,
    id: input.compiledGraphId?.trim() || `${input.chamberUid}__chamber_exec`,
    name: srcGraph.name || input.chamberUid,
    ...(srcGraph.description !== undefined ? { description: srcGraph.description } : {}),
    profileTags: [...srcGraph.profileTags],
    version: srcGraph.version,
    maxLoopCount: srcGraph.maxLoopCount,
    ...(srcGraph.defaultBudget !== undefined
      ? { defaultBudget: structuredClone(srcGraph.defaultBudget) }
      : {}),
    blackboard: structuredClone(srcGraph.blackboard),
    nodes: compiledNodes,
    edges: compiledEdges,
  };

  return {
    topology,
    activeInputPinIds,
    skippedUnusedPinIds,
    outputPinSourceMap,
    outputPinSinkUids,
    ...(hasVirtualSink ? { hasVirtualSink: true } : {}),
  };
}
