/**
 * 集合节点纯函数：合并、过滤、自动集合类型与预览体系。
 * 只处理 MediaAttachment 引用，不复制文件。
 */
import type { AuthorityRole, CollectionKind, EdgeDef, MediaAttachment } from "../types.ts";
import { parseMountUri } from "./media-url.ts";

export type CollectionPreviewFamily = "media" | "document" | "mixed";

const DOCUMENT_EXTENSIONS = new Set([
  "doc",
  "docx",
  "ppt",
  "pptx",
  "xls",
  "xlsx",
  "pdf",
  "md",
  "markdown",
  "txt",
  "csv",
  "tsv",
  "json",
  "rtf",
  "odt",
  "ods",
  "odp",
]);

const DOCUMENT_MIME_PREFIXES = [
  "text/",
  "application/pdf",
  "application/json",
  "application/rtf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument",
  "application/vnd.ms-excel",
  "application/vnd.ms-powerpoint",
  "application/vnd.oasis.opendocument",
];

function extensionOf(attachment: MediaAttachment): string {
  const candidate = String(attachment.name ?? attachment.uri ?? "").split(/[?#]/)[0] ?? "";
  const dot = candidate.lastIndexOf(".");
  return dot >= 0 ? candidate.slice(dot + 1).toLowerCase() : "";
}

/** 文档预览体系：Office / PDF / Markdown / 文本 / 表格 / JSON。 */
export function isDocumentLike(attachment: MediaAttachment): boolean {
  const mime = String(attachment.mimeType ?? "").toLowerCase();
  if (DOCUMENT_MIME_PREFIXES.some((prefix) => mime.startsWith(prefix))) return true;
  return DOCUMENT_EXTENSIONS.has(extensionOf(attachment));
}

/**
 * 特种篮接受规则：
 * - shelf/folder：混合篮，全收；
 * - album：媒体预览体系，收 image/video/audio 与非文档 file；
 * - document：文档预览体系，只收 document-like；
 * - basket：产物篮，全收。
 */
export function acceptsCollectionItem(kind: CollectionKind, attachment: MediaAttachment): boolean {
  switch (kind) {
    case "shelf":
    case "folder":
    case "basket":
      return true;
    case "album":
      return !isDocumentLike(attachment);
    case "document":
      return isDocumentLike(attachment);
    default:
      return false;
  }
}

export interface MergeCollectionResult {
  items: MediaAttachment[];
  accepted: MediaAttachment[];
  rejected: MediaAttachment[];
}

/** 去重、保序、按篮类型过滤；已存在的 URI 不重复加入。 */
export function mergeCollectionItems(
  existing: readonly MediaAttachment[],
  incoming: readonly MediaAttachment[],
  kind: CollectionKind,
): MergeCollectionResult {
  const seen = new Set<string>();
  const items: MediaAttachment[] = [];
  for (const item of existing) {
    const uri = String(item.uri ?? "").trim();
    if (!uri || seen.has(uri)) continue;
    seen.add(uri);
    items.push(item);
  }
  const accepted: MediaAttachment[] = [];
  const rejected: MediaAttachment[] = [];
  for (const item of incoming) {
    const uri = String(item.uri ?? "").trim();
    if (!uri || seen.has(uri)) continue;
    if (!acceptsCollectionItem(kind, item)) {
      rejected.push(item);
      continue;
    }
    seen.add(uri);
    items.push(item);
    accepted.push(item);
  }
  return { items, accepted, rejected };
}

/** 标注保存：保留原图，只替换/追加标注 PNG，不整体覆盖 source.attachments。 */
export function appendAnnotationAttachment(
  existing: readonly MediaAttachment[],
  annotation: MediaAttachment | null,
): MediaAttachment[] {
  if (!annotation) return [...existing];
  const seen = new Set<string>();
  const out: MediaAttachment[] = [];
  for (const item of existing) {
    const uri = String(item.uri ?? "").trim();
    if (!uri || uri === annotation.uri || seen.has(uri)) continue;
    seen.add(uri);
    out.push(item);
  }
  const annotationUri = String(annotation.uri ?? "").trim();
  if (annotationUri && !seen.has(annotationUri)) out.push(annotation);
  return out;
}

/** 自动集合类型：按产物预览体系统一归类。 */
export function collectionKindForAttachments(
  items: readonly MediaAttachment[],
  producerRole: AuthorityRole | undefined,
): CollectionKind {
  if (items.length === 0) return producerRole === "worker" ? "folder" : "shelf";
  if (items.every((item) => isDocumentLike(item))) return "document";
  if (items.every((item) => !isDocumentLike(item))) {
    if (producerRole === "worker") return "album";
    return "album";
  }
  if (producerRole === "assistant" || producerRole === "commander") return "folder";
  return producerRole === "worker" ? "folder" : "shelf";
}

export function collectionPreviewFamily(kind: CollectionKind): CollectionPreviewFamily {
  if (kind === "album") return "media";
  if (kind === "document") return "document";
  return "mixed";
}

export function collectionAcceptHint(kind: CollectionKind): string {
  if (kind === "album") return "接受图片/视频/音频；文档请拖到文档篮";
  if (kind === "document") return "接受 Word/PPT/Excel/PDF/文本；媒体请拖到相册";
  if (kind === "basket") return "接收产物附件并汇总";
  if (kind === "folder") return "混合篮；可绑定目录并同步";
  return "混合篮；什么都可以放";
}

/** 自动集合：按 producer 的产物预览体系决定篮类型。 */
export function collectionKindForProducerAttachments(
  items: readonly MediaAttachment[],
  producerNodeClass: string | undefined,
): CollectionKind {
  if (producerNodeClass === "delivery") return "basket";
  if (items.length > 0 && items.every((item) => isDocumentLike(item))) return "document";
  if (items.length > 0 && items.every((item) => !isDocumentLike(item))) return "album";
  return producerNodeClass === "resource" ? "shelf" : "folder";
}

/** 目录同步指纹：uri/size/name 排序后的稳定短哈希（用于 staleness 提示）。 */
export function computeCollectionManifestHash(items: readonly MediaAttachment[]): string {
  const material = items
    .map((item) => `${item.uri}\u0000${item.sizeBytes ?? 0}\u0000${item.name ?? ""}`)
    .sort()
    .join("\u0001");
  let hash = 2166136261;
  for (let index = 0; index < material.length; index += 1) {
    hash ^= material.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `fnv1a-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

/** 自动集合运行门：历史 completed run 只做基线，运行中的 run 完成后仍可触发。 */
export type AutoCollectionGateAction = "baseline" | "wait" | "skip" | "process";

export interface AutoCollectionGateState {
  graphId: string | null;
  initialized: boolean;
  lastRunId: string | null;
}

export function planAutoCollectionGate(
  state: AutoCollectionGateState,
  graphId: string,
  runId: string,
  status: string,
): { state: AutoCollectionGateState; action: AutoCollectionGateAction } {
  const graphChanged = state.graphId !== graphId;
  if (!state.initialized || graphChanged) {
    if (status === "completed") {
      return {
        state: { graphId, initialized: true, lastRunId: runId },
        action: "baseline",
      };
    }
    return {
      state: { graphId, initialized: true, lastRunId: null },
      action: "wait",
    };
  }
  if (state.lastRunId === runId) {
    return { state, action: "skip" };
  }
  if (status !== "completed") {
    return { state, action: "wait" };
  }
  return {
    state: { graphId, initialized: true, lastRunId: runId },
    action: "process",
  };
}

/** 集合项拖出到画布时的 MIME 载荷（复用 ResourceDrawer 的拖拽协议）。 */
export function collectionItemDragPayload(item: {
  uri: string;
  kind: string;
  name?: string;
  mimeType?: string;
}): string | null {
  const parsed = parseMountUri(item.uri);
  if (!parsed) return null;
  const kind = ["image", "video", "audio", "text", "file"].includes(item.kind) ? item.kind : "file";
  return JSON.stringify({
    alias: parsed.alias,
    uri: item.uri,
    name: item.name || parsed.relativePath.split("/").pop() || parsed.relativePath,
    kind,
    entryKind: "file",
    ...(kind === "image" || kind === "video" || kind === "audio"
      ? { mediaKind: kind }
      : {}),
    ...(item.mimeType ? { mimeType: item.mimeType } : {}),
  });
}

export interface CollectionMergeEdgePlan {
  deleteEdgeIds: string[];
  addEdges: EdgeDef[];
}

/**
 * 拖拽合并后的连线改接：
 * - 源节点出边改接目标输出口，入边改接目标输入口；
 * - 若目标已存在同源/同目标/同端口的等价边，只删除源边，绝不重复添加（GraphEditor duplicate_edge）。
 */
export function planCollectionMergeEdges(
  edges: readonly EdgeDef[],
  sourceUid: string,
  targetUid: string,
  outPort: string,
  inPort: string,
): CollectionMergeEdgePlan {
  // 目标侧的缺省端口会在 GraphEditor 中被归一化为首端口；这里同步归一化，
  // 避免“目标已有缺省端口边 + 合并时显式端口”被判成两条边（duplicate_edge）。
  const normalizePort = (uid: string, port: string | undefined, fallback: string): string =>
    uid === targetUid ? (port ?? fallback) : (port ?? "");
  const key = (
    from: string,
    to: string,
    fromPort: string | undefined,
    toPort: string | undefined,
    kind: string,
    conditionRoute: string | undefined,
    enabled: boolean,
  ): string =>
    `${from}|${to}|${normalizePort(from, fromPort, outPort)}|${normalizePort(to, toPort, inPort)}|${kind}|${conditionRoute ?? ""}|${enabled ? "1" : "0"}`;
  // 只有启用的边才算等价边；disabled 边不能吞掉源节点改接后的新连接。
  const existing = new Set(
    edges
      .filter((edge) => edge.enabled && edge.from !== sourceUid && edge.to !== sourceUid)
      .map((edge) =>
        key(edge.from, edge.to, edge.fromPort, edge.toPort, edge.kind, edge.conditionRoute, true),
      ),
  );
  const deleteEdgeIds: string[] = [];
  const addEdges: EdgeDef[] = [];
  for (const edge of edges) {
    if (edge.from === sourceUid) {
      deleteEdgeIds.push(edge.id);
      // A 已经连到 B：合并后不能重接成 B→B 自环。
      if (edge.to === targetUid) continue;
      const nextKey = key(targetUid, edge.to, outPort, edge.toPort, edge.kind, edge.conditionRoute, edge.enabled);
      if (edge.enabled && existing.has(nextKey)) continue;
      if (edge.enabled) existing.add(nextKey);
      addEdges.push({
        ...edge,
        id: `merge_${sourceUid}_${edge.id}`,
        from: targetUid,
        fromPort: outPort,
      });
    } else if (edge.to === sourceUid) {
      deleteEdgeIds.push(edge.id);
      // B→A 反向边：合并后不能重接成 B→B 自环。
      if (edge.from === targetUid) continue;
      const nextKey = key(edge.from, targetUid, edge.fromPort, inPort, edge.kind, edge.conditionRoute, edge.enabled);
      if (edge.enabled && existing.has(nextKey)) continue;
      if (edge.enabled) existing.add(nextKey);
      addEdges.push({
        ...edge,
        id: `merge_${sourceUid}_${edge.id}`,
        to: targetUid,
        toPort: inPort,
      });
    }
  }
  return { deleteEdgeIds, addEdges };
}