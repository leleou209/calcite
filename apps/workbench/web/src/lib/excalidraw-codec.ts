/**
 * Wave 11 · W11-1 Obsidian `.excalidraw.md` 与标准 `.excalidraw` 双向编解码器 + 语义提取器。
 *
 * - 零 React 依赖，可被 Node 单测直接运行；
 * - 兼容读取：
 *   1) 标准 Excalidraw JSON (`.excalidraw`)；
 *   2) Obsidian Excalidraw 未压缩模式 (` ```json ... ``` `) 与 LZ-String 压缩模式 (` ```compressed-json ... ``` `) 的 `.excalidraw.md`；
 * - 兼容写出：
 *   1) 标准 `.excalidraw` JSON；
 *   2) Obsidian `.excalidraw.md`（完整保留 `excalidraw-plugin: parsed` frontmatter、`## Text Elements` 索引块与 `## Drawing` 场景体，Obsidian 可原生打开并检索）；
 * - 语义提取 `extractExcalidrawSemantics(scene)`：把白板中的框体文字、自由批注、有向箭头连接（`A → B`）与贴图数量提炼成干净 Markdown，配合高清 PNG 双轨喂给下游 AI 节点！
 */
import LZString from "lz-string";

export interface ExcalidrawElementLike {
  id: string;
  type: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  text?: string;
  originalText?: string;
  isDeleted?: boolean;
  containerId?: string | null;
  boundElements?: Array<{ id: string; type: string }> | null;
  startBinding?: { elementId: string } | null;
  endBinding?: { elementId: string } | null;
  fileId?: string | null;
  [key: string]: unknown;
}

export interface ExcalidrawSceneData {
  type: "excalidraw";
  version: number;
  source: string;
  elements: ExcalidrawElementLike[];
  appState: Record<string, unknown>;
  files: Record<string, unknown>;
}

export function createEmptyExcalidrawScene(): ExcalidrawSceneData {
  return {
    type: "excalidraw",
    version: 2,
    source: "calcite-workbench",
    elements: [],
    appState: {
      viewBackgroundColor: "#FAF8F3",
      gridSize: 20,
    },
    files: {},
  };
}

export function isExcalidrawFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith(".excalidraw") || lower.endsWith(".excalidraw.md");
}

export function isObsidianExcalidrawFileName(name: string): boolean {
  return name.toLowerCase().endsWith(".excalidraw.md");
}

function normalizeScene(raw: unknown): ExcalidrawSceneData {
  const base = createEmptyExcalidrawScene();
  if (!raw || typeof raw !== "object") return base;
  const obj = raw as Record<string, unknown>;
  return {
    type: "excalidraw",
    version: typeof obj.version === "number" ? obj.version : 2,
    source: typeof obj.source === "string" ? obj.source : "calcite-workbench",
    elements: Array.isArray(obj.elements) ? (obj.elements as ExcalidrawElementLike[]) : [],
    appState: obj.appState && typeof obj.appState === "object"
      ? { ...base.appState, ...(obj.appState as Record<string, unknown>) }
      : base.appState,
    files: obj.files && typeof obj.files === "object" ? (obj.files as Record<string, unknown>) : {},
  };
}

/**
 * 解析 `.excalidraw` 或 Obsidian `.excalidraw.md` 文件文本为标准场景对象。
 */
export function parseExcalidrawFile(rawText: string): ExcalidrawSceneData {
  const trimmed = rawText.trim();
  if (!trimmed) return createEmptyExcalidrawScene();

  // 1. 直接 JSON（标准 .excalidraw）
  if (trimmed.startsWith("{")) {
    try {
      return normalizeScene(JSON.parse(trimmed));
    } catch {
      return createEmptyExcalidrawScene();
    }
  }

  // 2. Obsidian .excalidraw.md：优先匹配 ```compressed-json，再匹配 ```json
  const compressedMatch = trimmed.match(/```compressed-json\s*([\s\S]*?)```/);
  if (compressedMatch?.[1]) {
    const cleaned = compressedMatch[1].replace(/[\r\n\s]+/g, "");
    const decoded = LZString.decompressFromBase64(cleaned);
    if (decoded) {
      try {
        return normalizeScene(JSON.parse(decoded));
      } catch (err) {
        console.debug("[excalidraw-codec] compressed scene JSON parse failed:", err);
      }
    }
  }

  const jsonMatch = trimmed.match(/```json\s*([\s\S]*?)```/);
  if (jsonMatch?.[1]) {
    try {
      return normalizeScene(JSON.parse(jsonMatch[1].trim()));
    } catch (err) {
      console.debug("[excalidraw-codec] fenced JSON parse failed:", err);
    }
  }

  return createEmptyExcalidrawScene();
}

/**
 * 序列化场景为 `.excalidraw` JSON 或 Obsidian 兼容 `.excalidraw.md`。
 */
export function serializeExcalidrawFile(
  scene: ExcalidrawSceneData,
  format: "json" | "obsidian-md",
  opts: { compress?: boolean } = {},
): string {
  const payload: ExcalidrawSceneData = {
    type: "excalidraw",
    version: scene.version || 2,
    source: "calcite-workbench",
    elements: scene.elements ?? [],
    appState: {
      viewBackgroundColor: scene.appState?.viewBackgroundColor ?? "#FAF8F3",
      gridSize: scene.appState?.gridSize ?? 20,
    },
    files: scene.files ?? {},
  };
  const jsonStr = JSON.stringify(payload, null, 2);
  if (format === "json") return jsonStr;

  // Obsidian Excalidraw `.excalidraw.md` 格式：
  // 含 frontmatter + Text Elements 索引（支持 Obsidian 全文检索与双链）+ Drawing 场景块。
  const liveTexts = payload.elements
    .filter((el) => !el.isDeleted && el.type === "text" && typeof el.text === "string" && el.text.trim().length > 0)
    .map((el) => `${String(el.text).trim()} ^${el.id}`)
    .join("\n\n");

  const drawingBlock = opts.compress
    ? `\`\`\`compressed-json\n${LZString.compressToBase64(JSON.stringify(payload))}\n\`\`\``
    : `\`\`\`json\n${jsonStr}\n\`\`\``;

  return [
    "---",
    "",
    "excalidraw-plugin: parsed",
    "tags: [excalidraw, calcite]",
    "",
    "---",
    "==!!  Switch to EXCALIDRAW VIEW in the MORE OPTIONS menu of this document. !!==",
    "",
    "# Excalidraw Data",
    "",
    "## Text Elements",
    liveTexts || "<!-- 暂无文字元素 -->",
    "",
    "%%",
    "## Drawing",
    drawingBlock,
    "%%",
    "",
  ].join("\n");
}

/**
 * 从 Excalidraw 场景提炼结构化语义文本（给下游 AI 节点与助手理解草图、箭头关系与批注）。
 */
export function extractExcalidrawSemantics(scene: ExcalidrawSceneData, boardTitle?: string): string {
  const live = (scene.elements ?? []).filter((el) => !el.isDeleted);
  if (live.length === 0) return "";

  const byId = new Map(live.map((el) => [el.id, el]));
  const boundTextByContainer = new Map<string, string>();
  const freeTexts: string[] = [];

  for (const el of live) {
    if (el.type === "text" && typeof el.text === "string" && el.text.trim()) {
      const clean = el.text.trim().replace(/\s+/g, " ");
      if (el.containerId) {
        boundTextByContainer.set(el.containerId, clean);
      } else {
        freeTexts.push(clean);
      }
    }
  }

  const labelOf = (el: ExcalidrawElementLike | undefined): string => {
    if (!el) return "未命名图形";
    const bound = boundTextByContainer.get(el.id);
    if (bound) return bound;
    if (el.type === "text" && typeof el.text === "string") return el.text.trim();
    if (el.type === "image") return `[图片 ${el.id.slice(0, 6)}]`;
    return `[${el.type} ${el.id.slice(0, 6)}]`;
  };

  const labeledShapes: string[] = [];
  const arrows: string[] = [];
  let imageCount = 0;

  for (const el of live) {
    if (el.type === "image") {
      imageCount += 1;
    } else if (el.type === "arrow" || el.type === "line") {
      const fromEl = el.startBinding?.elementId ? byId.get(el.startBinding.elementId) : undefined;
      const toEl = el.endBinding?.elementId ? byId.get(el.endBinding.elementId) : undefined;
      const arrowText = boundTextByContainer.get(el.id);
      if (fromEl || toEl) {
        arrows.push(`${labelOf(fromEl)} →${arrowText ? `(${arrowText})` : ""} ${labelOf(toEl)}`);
      }
    } else if (el.type !== "text") {
      const text = boundTextByContainer.get(el.id);
      if (text) labeledShapes.push(`- [${el.type}] ${text}`);
    }
  }

  const sections: string[] = [
    `[Excalidraw 画板语义摘要${boardTitle ? ` · ${boardTitle}` : ""}]`,
    `元素总计：${live.length} 个${imageCount > 0 ? `（含 ${imageCount} 张贴图/截图）` : ""}`,
  ];
  if (labeledShapes.length > 0) {
    sections.push(`模块与节点：\n${labeledShapes.join("\n")}`);
  }
  if (arrows.length > 0) {
    sections.push(`箭头与流向关系：\n${arrows.map((a) => `- ${a}`).join("\n")}`);
  }
  if (freeTexts.length > 0) {
    sections.push(`自由批注与文字：\n${freeTexts.map((t) => `- ${t}`).join("\n")}`);
  }
  return sections.join("\n\n");
}

export interface MiniSvgRenderData {
  viewBox: string;
  background: string;
  elements: ExcalidrawElementLike[];
  shapeCount: number;
  textCount: number;
  previewTexts: string[];
}

/** Wave 15：纯 TS 零依赖计算 Excalidraw 画板矢量缩略图几何（供画布节点卡实时渲染，无需预导出 PNG）。 */
export function computeExcalidrawMiniSvg(rawText: string): MiniSvgRenderData | null {
  if (!rawText || !rawText.trim()) return null;
  const doc = parseExcalidrawFile(rawText);
  const live = (doc.elements ?? []).filter((el) => !el.isDeleted);
  if (live.length === 0) return null;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const previewTexts: string[] = [];
  let shapeCount = 0;
  let textCount = 0;

  for (const el of live) {
    const x = Number(el.x ?? 0);
    const y = Number(el.y ?? 0);
    let w = Number(el.width ?? 0);
    let h = Number(el.height ?? 0);
    if (el.type === "text") {
      textCount += 1;
      const t = typeof el.text === "string" ? el.text.trim() : "";
      if (t) previewTexts.push(t);
      if (w <= 0) w = Math.max(40, t.length * 10);
      if (h <= 0) h = 24;
    } else {
      shapeCount += 1;
    }

    const rawPts = (el as unknown as { points?: unknown }).points;
    const pts = Array.isArray(rawPts) ? (rawPts as Array<[number, number]>) : null;
    if (pts && pts.length > 0) {
      for (const p of pts) {
        const px = x + Number(p[0] ?? 0);
        const py = y + Number(p[1] ?? 0);
        if (px < minX) minX = px;
        if (py < minY) minY = py;
        if (px > maxX) maxX = px;
        if (py > maxY) maxY = py;
      }
    } else {
      const x1 = Math.min(x, x + w);
      const y1 = Math.min(y, y + h);
      const x2 = Math.max(x, x + w);
      const y2 = Math.max(y, y + h);
      if (x1 < minX) minX = x1;
      if (y1 < minY) minY = y1;
      if (x2 > maxX) maxX = x2;
      if (y2 > maxY) maxY = y2;
    }
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  const pad = 24;
  const vw = Math.max(80, maxX - minX + pad * 2);
  const vh = Math.max(60, maxY - minY + pad * 2);
  const bg =
    typeof doc.appState?.viewBackgroundColor === "string" && doc.appState.viewBackgroundColor
      ? doc.appState.viewBackgroundColor
      : "#FAF8F3";

  return {
    viewBox: `${Math.round(minX - pad)} ${Math.round(minY - pad)} ${Math.round(vw)} ${Math.round(vh)}`,
    background: bg,
    elements: live.slice(0, 240),
    shapeCount,
    textCount,
    previewTexts: previewTexts.slice(0, 6),
  };
}
