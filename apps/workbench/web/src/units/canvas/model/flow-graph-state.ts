/**
 * Canvas Model Layer · Run/edge states, diff maps, geometry helpers & class card metadata.
 * Pure TypeScript — zero DOM / React dependencies.
 */
import type {
  AuthorityRole,
  CopilotProposal,
  EdgeDef,
  EdgeKind,
  ExecMode,
  GateRequest,
  InputDeliveryMode,
  LayoutEntry,
  MediaAttachment,
  NodeClassId,
  NodeConfig,
  NodeInstance,
  NodeOrientation,
  NodePortsConfig,
  NodeShapeMode,
  PortBundleMode,
  PortDataType,
  PortDef,
  PortOrigin,
  PortRole,
  Prefab,
  Primitive,
  RunView,
  SlotMeta,
  Topology,
} from "../../../types.ts";
import {
  CANVAS_NODE_H,
  CANVAS_NODE_W,
  computeWrappedNodeHeight,
  defaultSizeForNode,
  resolveNodeSize,
} from "../../../lib/canvas-constants.ts";
import { computeLayeredLayout } from "../../../lib/auto-layout.ts";
import { resolveNodeClass } from "../../../lib/node-kind-registry.ts";
import { inferCanonicalNodeShape, resolvePrefabPresentationChain } from "../../../lib/node-presentation.ts";
import { resolvePrefabDefaults } from "../../../lib/prefab-diff.ts";
import { CHAMBER_INPUT_BUS_UID, CHAMBER_OUTPUT_BUS_UID } from "./port-wiring-schema.ts";
import { isChamberBusUid } from "./port-wiring-chamber.ts";
import { DIFF_STATE_LABELS, RUN_STATE_LABELS } from "./flow-graph-ports.ts";
import {
  FLOW_NODE_HEIGHT,
  FLOW_NODE_WIDTH,
  type FlowDiffState,
  type FlowEdgeRunState,
  type FlowNodeData,
  type FlowRunState,
} from "./flow-graph-types.ts";

export function runStateFor(status: string | undefined): FlowRunState {
  switch (status) {
    case "running":
      return "running";
    case "sustained":
      return "sustained";
    case "waiting":
      return "waiting";
    case "complete":
      return "complete";
    case "failed":
      return "failed";
    case "skipped":
    case "pruned":
      return "skipped";
    case "pending":
      return "pending";
    default:
      return "ready";
  }
}

export function runStateLabel(
  state: FlowRunState,
  diffState: FlowDiffState = "none",
  lastVerdict?: "PASS" | "REJECT",
): string {
  if (diffState !== "none") return DIFF_STATE_LABELS[diffState];
  if (state === "complete" && lastVerdict === "REJECT") return "已打回";
  return RUN_STATE_LABELS[state];
}

const CHAMBER_VIRTUAL_IN_PREFIX = "__chamber_pin_in_";
const CHAMBER_VIRTUAL_OUT_PREFIX = "__chamber_pin_out_";

function pickChamberPinStatus(statuses: string[]): string | undefined {
  if (statuses.length === 0) return undefined;
  for (const preferred of ["failed", "running", "sustained", "waiting", "complete", "pending", "skipped"]) {
    if (statuses.includes(preferred)) return preferred;
  }
  return statuses[0];
}

export function resolveRunNodeStatus(
  uid: string,
  portId: string | undefined,
  byUid: ReadonlyMap<string, string>,
): string | undefined {
  const direct = byUid.get(uid);
  if (direct !== undefined) return direct;
  if (uid === CHAMBER_INPUT_BUS_UID) {
    const pinId = portId?.trim() || "in";
    const exact = byUid.get(`${CHAMBER_VIRTUAL_IN_PREFIX}${pinId}`);
    if (exact !== undefined) return exact;
    const matched: string[] = [];
    for (const [key, status] of byUid) {
      if (key.startsWith(CHAMBER_VIRTUAL_IN_PREFIX)) matched.push(status);
    }
    return pickChamberPinStatus(matched);
  }
  if (uid === CHAMBER_OUTPUT_BUS_UID) {
    const pinId = portId?.trim() || "out";
    const exact = byUid.get(`${CHAMBER_VIRTUAL_OUT_PREFIX}${pinId}`);
    if (exact !== undefined) return exact;
    const matched: string[] = [];
    for (const [key, status] of byUid) {
      if (key.startsWith(CHAMBER_VIRTUAL_OUT_PREFIX)) matched.push(status);
    }
    return pickChamberPinStatus(matched);
  }
  return undefined;
}

/**
 * 5 态流水线边状态机（idle / pending / flowing / traversed / blocked / failed）：
 * - 只有正在向运行中目标节点供料的入边为 `flowing`（脉冲流动），杜绝运行中节点下游出边提前发光；
 * - 源节点失败或 reject 边命中 REJECT 裁决时标红为 `failed`；
 * - 上游已完成但目标正等待闸门确认时为 `blocked`；
 * - 已流经完成的路径保持 `traversed`，活跃运行中未触达路径降暗为 `pending`。
 */
export function edgeFlowStateFor(
  edge: Pick<EdgeDef, "from" | "to"> & { kind?: EdgeKind; fromPort?: string; toPort?: string },
  runView?: RunView | null,
  lastVerdictByUid?: ReadonlyMap<string, "PASS" | "REJECT" | undefined>,
): FlowEdgeRunState {
  if (!runView) return "idle";
  const byUid = new Map(runView.nodes.map((node) => [node.nodeUid, node.status]));
  const verdictMap = lastVerdictByUid ?? new Map(runView.nodes.map((node) => [node.nodeUid, node.lastVerdict]));
  const sourceStatus = resolveRunNodeStatus(edge.from, edge.fromPort, byUid);
  const targetStatus = resolveRunNodeStatus(edge.to, edge.toPort, byUid);
  if (sourceStatus === "failed" || (edge.kind === "reject" && verdictMap.get(edge.from) === "REJECT")) {
    return "failed";
  }
  if (
    targetStatus === "running" &&
    (sourceStatus === "complete" || sourceStatus === "sustained" || sourceStatus === undefined || sourceStatus === "running")
  ) {
    return "flowing";
  }
  if (targetStatus === "waiting" && (sourceStatus === "complete" || sourceStatus === "sustained" || sourceStatus === undefined)) {
    return "blocked";
  }
  if (
    (sourceStatus === "complete" || sourceStatus === "sustained") &&
    (targetStatus === "complete" || targetStatus === "sustained" || targetStatus === "failed" || targetStatus === "waiting" || targetStatus === "running")
  ) {
    return "traversed";
  }
  if (runView.status === "running" || runView.status === "waiting" || runView.status === "paused") {
    return "pending";
  }
  return "idle";
}

export function isEdgeActive(
  edge: Pick<EdgeDef, "from" | "to"> & { kind?: EdgeKind; fromPort?: string; toPort?: string },
  runView?: RunView | null,
  lastVerdictByUid?: ReadonlyMap<string, "PASS" | "REJECT" | undefined>,
): boolean {
  return edgeFlowStateFor(edge, runView, lastVerdictByUid) === "flowing";
}

/** 从提案中读取三种 Diff 视觉：绿增 / 琥珀改 / 红删。 */
export function previewDiffMaps(preview?: CopilotProposal | null): {
  added: Array<{ uid: string; prefabId: string; overrides: Partial<NodeConfig> }>;
  modified: Map<string, Partial<NodeConfig>>;
  deleted: Set<string>;
  edges: EdgeDef[];
} {
  const added: Array<{ uid: string; prefabId: string; overrides: Partial<NodeConfig> }> = [];
  const modified = new Map<string, Partial<NodeConfig>>();
  const deleted = new Set<string>();
  const edges: EdgeDef[] = [];
  for (const [index, op] of (preview?.ops ?? []).entries()) {
    const kind = String(op.op ?? "");
    if (kind === "instantiate_prefab") {
      added.push({
        uid: String(op.uid ?? `ghost-${index}`),
        prefabId: String(op.prefabId ?? ""),
        overrides: (op.overrides as Partial<NodeConfig> | undefined) ?? {},
      });
    } else if (kind === "add_custom_node") {
      added.push({
        uid: String(op.uid ?? `ghost-custom-${index}`),
        prefabId: "",
        overrides: { ...(op.config as Partial<NodeConfig> | undefined), label: String((op.config as Record<string, unknown> | undefined)?.label ?? "新节点") },
      });
    } else if (kind === "patch_node_overrides") {
      const uid = String(op.uid ?? "");
      if (uid) modified.set(uid, (op.patch as Partial<NodeConfig> | undefined) ?? {});
    } else if (kind === "archive_node") {
      deleted.add(String(op.uid ?? ""));
    } else if (kind === "add_edge" && op.edge) {
      edges.push(op.edge as EdgeDef);
    }
  }
  return { added, modified, deleted, edges };
}

/** Wave 7：按节点原语返回语义化的空摘要占位（source/sink/script/gate 不再说"尚未填写节点指令"）。 */
export function emptySummaryForPrimitive(primitive: Primitive): string {
  switch (primitive) {
    case "source":
      return "尚未填写素材内容或附件。";
    case "sink":
      return "等待上游产物交付。";
    case "script":
      return "尚未配置执行命令。";
    case "gate":
      return "等待人工审批配置。";
    case "subgraph":
      return "尚未绑定目标子图。";
    default:
      return "尚未填写节点指令。";
  }
}

export function effectiveConfig(
  node: NodeInstance,
  prefab?: Prefab,
  prefabsById?: Readonly<Record<string, Prefab>>,
): Partial<NodeConfig> {
  const inheritedDefaults =
    node.prefabId && prefabsById && prefabsById[node.prefabId]
      ? resolvePrefabDefaults(node.prefabId, prefabsById).defaults
      : (prefab?.defaults ?? {});
  const merged = { ...inheritedDefaults, ...node.overrides } as Partial<NodeConfig>;
  // 旧图/旧缓存里可能没有 authority 默认值，按预制体 ID 兜底，保证治理节点标识始终可见。
  if (!merged.authority) {
    if (node.prefabId === "builtin:ai-assistant") {
      merged.authority = { role: "assistant", supervision: "global", skills: [] };
    } else if (node.prefabId === "builtin:commander") {
      merged.authority = {
        role: "commander",
        commanderId: "C-01",
        level: 1,
        color: "#7C3AED",
        supervision: "scope",
        skills: [],
      };
    }
  }
  return merged;
}

export function firstLines(value: string, maxChars: number): string {
  const lines = value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, 2).join(" ");
  return lines.length > maxChars ? `${lines.slice(0, maxChars)}…` : lines;
}

export function displayLabel(node: NodeInstance, prefab?: Prefab, config?: Partial<NodeConfig>): string {
  return String(config?.label ?? node.overrides.label ?? prefab?.name ?? node.uid);
}

/** Andrew monotonic chain：把节点四角包成不规则凸包辖区。 */
export function convexHull(points: Array<{ x: number; y: number }>): Array<{ x: number; y: number }> {
  if (points.length <= 3) return points;
  const sorted = [...points].sort((a, b) => (a.x === b.x ? a.y - b.y : a.x - b.x));
  const cross = (o: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }): number =>
    (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower: Array<{ x: number; y: number }> = [];
  for (const point of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, point) <= 0) lower.pop();
    lower.push(point);
  }
  const upper: Array<{ x: number; y: number }> = [];
  for (let index = sorted.length - 1; index >= 0; index -= 1) {
    const point = sorted[index]!;
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, point) <= 0) upper.pop();
    upper.push(point);
  }
  lower.pop();
  upper.pop();
  return [...lower, ...upper];
}

export function emptyLayout(
  topology: Topology,
  layout: Record<string, LayoutEntry>,
  prefabs?: ReadonlyMap<string, Prefab>,
): Record<string, { x: number; y: number }> {
  let maxW = FLOW_NODE_WIDTH;
  let maxH = FLOW_NODE_HEIGHT;
  for (const node of Object.values(topology.nodes)) {
    if (node.lifecycle !== "active") continue;
    const prefab = node.prefabId ? prefabs?.get(node.prefabId) : undefined;
    const config = effectiveConfig(node, prefab);
    const nodeClass = resolveNodeClass(node.primitive, config);
    const layoutEntry = layout[node.uid];
    const attachments = Array.isArray(config.source?.attachments) ? config.source!.attachments! : [];
    const isBoardNode =
      !isChamberBusUid(node.uid) &&
      (node.prefabId === "builtin:source-board" ||
        attachments.some((a) => /\.excalidraw(\.md)?$/i.test(String(a.uri || a.name || ""))));
    const shape: NodeShapeMode = isChamberBusUid(node.uid)
      ? "card"
      : (layoutEntry?.shape ??
        (isBoardNode ||
        (node.primitive === "source" &&
          (config.source?.mode === "media" || attachments.some((a) => a.kind === "image" || a.kind === "video" || a.kind === "audio")))
          ? "media"
          : "card"));
    const defSize = defaultSizeForNode({
      primitive: node.primitive,
      nodeClass,
      prefabId: node.prefabId,
      shape,
      aspectRatio: config.mediaGen?.aspectRatio,
      bundleMode: config.bundleOps?.mode,
      ruleCount: config.bundleOps?.rules?.length,
      verifierMode: config.verifier?.mode,
      quotaEnabled: config.verifier?.quotaLoop?.enabled === true,
      sourceMode: config.source?.mode,
    });
    const resolved = resolveNodeSize(layoutEntry, defSize);
    if (resolved.width > maxW) maxW = resolved.width;
    if (resolved.height > maxH) maxH = resolved.height;
  }
  const computed = computeLayeredLayout(topology, layout, {
    nodeWidth: maxW,
    nodeHeight: maxH,
  });
  const out: Record<string, { x: number; y: number }> = {};
  for (const [uid, entry] of Object.entries(computed.positions)) out[uid] = { x: entry.x, y: entry.y };
  return out;
}

const KNOWLEDGE_KIND_LABELS: Record<string, string> = {
  library: "知识库",
  cabinet: "文件柜",
  rag: "资料检索",
  memory: "记忆仓库",
  workspace_dir: "环境目录",
  mistake_book: "错题本",
};

export function summarizeNodeClassMeta(
  nodeClass: NodeClassId,
  config?: Partial<NodeConfig> | null,
): string {
  if (nodeClass === "media_image" || nodeClass === "media_video") {
    const mg = config?.mediaGen;
    const parts: string[] = [];
    if (mg?.aspectRatio) parts.push(mg.aspectRatio);
    if (mg?.resolution) parts.push(mg.resolution);
    if (nodeClass === "media_video") {
      if (mg?.durationSec) parts.push(`${mg.durationSec}s`);
      if (mg?.fps) parts.push(`${mg.fps}fps`);
    }
    if (mg?.count && mg.count > 1) parts.push(`${mg.count} 份`);
    return parts.join(" · ");
  }
  if (nodeClass === "bundle_ops") {
    const bo = config?.bundleOps;
    const mode = bo?.mode ?? "pack";
    if (mode === "pack") {
      return bo?.packStrategy === "collection" ? "合并同类内容" : "打包多种内容";
    }
    if (mode === "unpack") {
      return bo?.unpackStrategy === "by_field"
        ? `拆分展开 · 按字段 (${(bo.unpackFields ?? []).length || 0})`
        : "拆分展开 · 按类型";
    }
    const ruleCount = Array.isArray(bo?.rules) ? bo!.rules!.length : 0;
    return `按条件分流 · ${ruleCount} 条规则`;
  }
  if (nodeClass === "knowledge") {
    const kn = config?.knowledge;
    const kindLabel = KNOWLEDGE_KIND_LABELS[kn?.storeKind ?? "rag"] ?? "知识库";
    if (kn?.storeKind === "library") return "知识库 · 全馆检索";
    if (kn?.storeKind === "cabinet") return `文件柜 · ${kn.cabinetId ? kn.cabinetTitle || kn.cabinetId : "尚未选择"}`;
    const dirs = Array.isArray(kn?.sourceDirs) ? kn!.sourceDirs!.length : 0;
    const entries = Array.isArray(kn?.entries) ? kn!.entries!.length : 0;
    const parts = [kindLabel];
    if (dirs > 0) parts.push(`${dirs} 目录`);
    if (entries > 0) parts.push(`${entries} 条目`);
    if (kn?.allowWriteBack) parts.push("可回写");
    return parts.join(" · ");
  }
  if (nodeClass === "collection") {
    const collection = config?.collection;
    const kind = collection?.kind ?? "shelf";
    const labels: Record<string, string> = {
      shelf: "资源栏",
      folder: "文件夹",
      album: "相册",
      document: "文档篮",
      basket: "产物篮",
    };
    const parts = [labels[kind] ?? "集合"];
    const count = Array.isArray(collection?.items) ? collection.items.length : 0;
    parts.push(`${count} 项`);
    if (collection?.autoMode === "live") parts.push("自动集合");
    if (kind === "folder" && collection?.folder?.uri) parts.push("已绑定目录");
    return parts.join(" · ");
  }
  if (nodeClass === "delivery") {
    const sink = config?.sink;
    if (sink?.writeFile) {
      return `保存文件 → ${sink.outputPath?.trim() || "输出/交付结果.md"}`;
    }
    return "仅画布预览";
  }
  if (nodeClass === "verifier") {
    const v = config?.verifier;
    const parts: string[] = [];
    if (v?.mode === "compare_picker") {
      parts.push(v.selectionMode === "multi" ? "对比择优 · 多选" : "对比择优 · 单选");
    }
    if (v?.quotaLoop?.enabled) {
      parts.push(`配额 ${v.quotaLoop.targetCount} 份 / 最多 ${v.quotaLoop.maxRounds} 轮`);
    }
    return parts.join(" · ");
  }
  return "";
}

export function buildClassCardMeta(
  nodeClass: NodeClassId,
  config?: Partial<NodeConfig> | null,
  costUsd?: number,
): FlowNodeData["classCard"] {
  if (nodeClass === "media_image" || nodeClass === "media_video") {
    const mg = config?.mediaGen;
    return {
      aspectRatio: mg?.aspectRatio || (nodeClass === "media_video" ? "16:9" : "1:1"),
      resolution: mg?.resolution || (nodeClass === "media_video" ? "1080p" : "1024x1024"),
      count: mg?.count ?? 1,
      ...(typeof mg?.prompt === "string" ? { mediaPrompt: mg.prompt } : {}),
      ...(nodeClass === "media_video" ? { durationSec: mg?.durationSec ?? 5, fps: mg?.fps ?? 24 } : {}),
    };
  }
  if (nodeClass === "bundle_ops") {
    const bo = config?.bundleOps;
    const mode = bo?.mode ?? "pack";
    const chips: string[] = [];
    if (mode === "switch") {
      for (const r of (bo?.rules ?? []).slice(0, 3)) {
        chips.push(r.label || r.portId);
      }
      if (bo?.defaultPortId) {
        const defaultPortLabel =
          config?.ports?.outputs?.find((p) => p.id === bo.defaultPortId)?.label?.trim() ||
          (bo.defaultPortId === "default" || bo.defaultPortId === "fallback" ? "其他情况" : bo.defaultPortId);
        chips.push(`默认：${defaultPortLabel}`);
      }
    } else if (mode === "unpack") {
      if (bo?.unpackStrategy === "by_field" && Array.isArray(bo.unpackFields) && bo.unpackFields.length > 0) {
        chips.push(...bo.unpackFields.slice(0, 3));
      } else {
        chips.push("文本", "图像", "文件");
      }
    } else {
      const inPorts = config?.ports?.inputs ?? [];
      for (const p of inPorts.slice(0, 3)) chips.push(p.label || p.id);
      if (chips.length === 0) chips.push(bo?.packStrategy === "collection" ? "合并同类内容" : "打包多种内容");
    }
    return {
      bundleMode: mode,
      bundleStrategy: mode === "pack" ? (bo?.packStrategy ?? "packet") : mode === "unpack" ? (bo?.unpackStrategy ?? "by_type") : "rules",
      bundleChips: chips,
    };
  }
  if (nodeClass === "knowledge") {
    const kn = config?.knowledge;
    const kind = kn?.storeKind ?? "rag";
    if (kind === "library" || kind === "cabinet") {
      const title = kind === "library" ? "馆藏文档与专著" :
        kn?.cabinetId ? kn.cabinetTitle || kn.cabinetId : "请在属性中选择文件柜";
      return { knowledgeKind: kind, knowledgeItems: [title], knowledgeEntries: [{ title }] };
    }
    const items: string[] = [];
    const entries: Array<{ title: string; detail?: string; avoidRule?: string }> = [];
    for (const entry of (kn?.entries ?? []).slice(0, 8)) {
      if (entry.title || entry.content) {
        items.push(entry.title || entry.content.slice(0, 32));
        entries.push({
          title: entry.title || "条目",
          ...(entry.content ? { detail: entry.content } : {}),
          ...(entry.avoidRule ? { avoidRule: entry.avoidRule } : {}),
        });
      }
    }
    for (const dir of (kn?.sourceDirs ?? []).slice(0, 6)) {
      if (dir) {
        if (items.length < 6) items.push(dir);
        entries.push({ title: dir, detail: kind === "workspace_dir" ? "环境索引目录" : "知识检索源目录" });
      }
    }
    return {
      knowledgeKind: kind,
      knowledgeItems: items,
      knowledgeEntries: entries,
      allowWriteBack: kn?.allowWriteBack === true,
    };
  }
  if (nodeClass === "collection") {
    const collection = config?.collection;
    const kind = collection?.kind ?? "shelf";
    return {
      collectionKind: kind,
      collectionItems: Array.isArray(collection?.items) ? collection.items : [],
      collectionCount: Array.isArray(collection?.items) ? collection.items.length : 0,
      collectionPreviewFamily: kind === "album" ? "media" : kind === "document" ? "document" : "mixed",
      collectionAuto: collection?.autoMode === "live",
      ...(collection?.folder?.uri ? { collectionFolderUri: collection.folder.uri } : {}),
      ...(typeof collection?.folder?.syncedAt === "number" ? { collectionFolderSyncedAt: collection.folder.syncedAt } : {}),
    };
  }
  if (nodeClass === "delivery") {
    return {
      writeFile: config?.sink?.writeFile !== false && Boolean(config?.sink?.writeFile || config?.sink?.outputPath?.trim()),
      outputPath: config?.sink?.outputPath?.trim() || "",
      previewMode: config?.sink?.previewMode || "markdown",
    };
  }
  if (nodeClass === "verifier") {
    const v = config?.verifier;
    const inputPorts = (config?.ports?.inputs ?? []).filter((p) => p.role !== "feedback");
    const comparePorts = (inputPorts.length >= 2
      ? inputPorts.slice(0, 4)
      : [
          { id: "cand_a", label: "方案 A" },
          { id: "cand_b", label: "方案 B" },
        ]
    ).map((p) => ({ id: p.id, label: p.label || p.id }));
    const acceptanceItems = Array.isArray(config?.outputContract?.acceptance)
      ? config!.outputContract!.acceptance!.filter((line) => Boolean(line?.trim())).slice(0, 6)
      : [];
    return {
      verifierMode: v?.mode ?? "ai_verify",
      compareView: v?.compareView ?? "side_by_side",
      comparePorts,
      acceptanceItems,
      quotaEnabled: v?.quotaLoop?.enabled === true,
      quotaTarget: v?.quotaLoop?.targetCount ?? 3,
      quotaMaxRounds: v?.quotaLoop?.maxRounds ?? 5,
      ...(typeof costUsd === "number" ? { costUsd } : {}),
    };
  }
  if (nodeClass === "script") {
    return {
      scriptRuntime: config?.script?.runtime ?? "command",
    };
  }
  if (nodeClass === "gate") {
    return {
      gateOptions: Array.isArray(config?.gate?.options) ? config!.gate!.options!.slice(0, 3) : [],
    };
  }
  if (nodeClass === "agent" && typeof costUsd === "number") {
    return { costUsd };
  }
  return undefined;
}

/**
 * 拓扑 → XYFlow 图模型（含运行态、AI 提案 Diff 与具名端口）。
 * 纯函数：相同输入永远输出相同节点顺序与坐标。
 */
