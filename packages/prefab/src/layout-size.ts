/**
 * 共享节点排版尺寸映射（daemon arrange_layout / 画布工具的可复用单一真相）。
 *
 * 背景：`arrange_layout` 曾用固定 240×120 + 200 行距，完全忽略节点真实/默认尺寸，
 * 高节点（如带 1024 图与报告预览的 delivery/sink，实测可达 560 flow）会越出 pane 底部。
 *
 * 本模块把 web 画布 `defaultSizeForNode` 的语义尺寸矩阵下沉到 @calcite/prefab，
 * 供 daemon 在纯后端排版时使用；优先级：
 *   1. layout.json 中用户/画布实测的自定义 w/h（旧版占位尺寸 240×120 / 历史默认视为未自定义）；
 *   2. prefab.presentation 的 w/h（人机共享外观默认）；
 *   3. 按 nodeClass / primitive / 形态的语义默认尺寸。
 *
 * 纯函数、零 DOM、零 I/O，保持确定性。
 */
import {
  resolveNodeClass,
  type NodeClassId,
  type NodeConfig,
  type NodeInstanceDef,
  type NodePrefabDef,
  type NodePrimitive,
  type NodeShapeMode,
} from "../../contract/src/v2-types.ts";

/** 缺省基准尺寸（与 web 画布 CANVAS_NODE_W/H 保持一致）。 */
export const LAYOUT_NODE_BASE_W = 268;
export const LAYOUT_NODE_BASE_H = 152;
export const LAYOUT_NODE_MIN_W = 240;
export const LAYOUT_NODE_MIN_H = 124;
export const LAYOUT_MEDIA_MIN_W = 160;
export const LAYOUT_MEDIA_MIN_H = 120;
export const LAYOUT_GRID_STEP = 8;
export const LAYOUT_COL_GAP = 96;
export const LAYOUT_ROW_GAP = 48;
/**
 * 可读性下限：大图塞不进视口时只允许收缩到该值，剩余部分交给画布平移/缩放。
 * 旧实现把列距压到 24、行距压到 16，G1 实机 7 列卡片几乎贴边（用户 2026-12-12 反馈）。
 */
export const LAYOUT_COL_GAP_MIN = 64;
export const LAYOUT_ROW_GAP_MIN = 40;

/**
 * 把“视口剩余空间 ÷ 间隔数”夹到 [min, max]。
 * 图大于视口时不再继续压缩到卡片贴边；溢出由画布平移/缩放承接。
 */
export function clampLayoutGap(
  available: number,
  gapCount: number,
  opts: { min: number; max: number },
): number {
  if (gapCount <= 0) return opts.max;
  return Math.max(opts.min, Math.min(opts.max, Math.floor(available / gapCount)));
}

/**
 * 画布 pane 的默认安全排版预算（flow 坐标）：
 * - G2 实机 pane 高约 642 flow，底部控制台/步骤栏遮挡约 36–40 flow；
 * - 预留 24 flow 安全边距 + 16 flow 顶部安全区，保证 560 flow 高节点可完整可见。
 * 调用方可传 viewport 覆盖（后续 web 侧接入真实 pane 尺寸）。
 */
export const LAYOUT_VIEWPORT_DEFAULTS = {
  width: 1280,
  height: 648,
  margin: 24,
  bottomInset: 40,
  topMargin: 16,
} as const;

/**
 * 交付/产物类节点的内容预留高度：
 * 带图片/媒体上游的 sink 会渲染 1024 图预览 + 报告文本，实测可达 560 flow；
 * 排版阶段只把它计入行高/底部安全区，不写入 layout.h（避免空节点被拉成高卡片）。
 */
export const LAYOUT_DELIVERY_MEDIA_RESERVE_H = 560;

export interface LayoutViewport {
  /** pane 在画布坐标系中的宽度。 */
  width?: number;
  /** pane 在画布坐标系中的高度。 */
  height?: number;
  /** 节点与 pane 边缘的最小安全边距。 */
  margin?: number;
  /** 底部控制台/步骤栏占用的 flow 高度（额外从可用区扣除）。 */
  bottomInset?: number;
  /** 顶部 HUD 安全区。 */
  topMargin?: number;
}

export interface NodeDefaultSize {
  width: number;
  height: number;
  minWidth: number;
  minHeight: number;
}

/** 历史版本的旧默认静态尺寸（视作未手动拉伸，自动升级为语义默认尺寸）。 */
const LEGACY_LAYOUT_SIZES = new Set<string>([
  "184x92",
  "268x152",
  "272x160",
  "264x164",
  "260x168",
  "268x212",
  "280x204",
  "224x112",
  "240x128",
  "216x112",
  "260x148",
  "264x144",
  // P1 早期 arrange_layout 固定占位尺寸（非用户手动拉伸，必须升级为有效尺寸）。
  "240x120",
]);

export function isLegacyLayoutSize(width: number, height: number): boolean {
  return LEGACY_LAYOUT_SIZES.has(`${width}x${height}`);
}

/** 按节点原语、大类、画幅比例与形态返回语义默认尺寸（与 web 画布同口径）。 */
export function defaultNodeSize(opts: {
  primitive?: string;
  nodeClass?: string;
  prefabId?: string;
  shape?: string;
  aspectRatio?: string;
  bundleMode?: "pack" | "unpack" | "switch";
  ruleCount?: number;
  verifierMode?: "ai_verify" | "compare_picker";
  quotaEnabled?: boolean;
  sourceMode?: string;
}): NodeDefaultSize {
  if (opts.prefabId === "builtin:wiring-reroute") {
    return { width: 32, height: 32, minWidth: 28, minHeight: 28 };
  }
  if (opts.nodeClass === "wiring" || opts.prefabId?.startsWith("builtin:wiring-")) {
    return { width: 192, height: 104, minWidth: 176, minHeight: 72 };
  }
  if (opts.shape === "compact") {
    return { width: 212, height: 72, minWidth: 168, minHeight: 60 };
  }
  if (opts.shape === "circle") {
    return { width: 140, height: 140, minWidth: 120, minHeight: 120 };
  }
  if (opts.shape === "ellipse") {
    return { width: 190, height: 92, minWidth: 160, minHeight: 80 };
  }
  if (opts.shape === "diamond") {
    return { width: 228, height: 144, minWidth: 184, minHeight: 112 };
  }
  if (opts.prefabId === "builtin:source-board") {
    return { width: 312, height: 224, minWidth: LAYOUT_MEDIA_MIN_W, minHeight: LAYOUT_MEDIA_MIN_H };
  }
  if (opts.shape === "media") {
    return { width: 264, height: 212, minWidth: LAYOUT_MEDIA_MIN_W, minHeight: LAYOUT_MEDIA_MIN_H };
  }
  switch (opts.nodeClass) {
    case "collection":
      return { width: 320, height: 240, minWidth: 260, minHeight: 180 };
    case "bundle_ops": {
      if (opts.bundleMode === "switch") {
        const rows = Math.max(2, Math.min(6, opts.ruleCount ?? 2));
        return { width: 232, height: Math.max(128, 76 + rows * 24), minWidth: 196, minHeight: 108 };
      }
      if (opts.bundleMode === "unpack") {
        return { width: 216, height: 126, minWidth: 188, minHeight: 104 };
      }
      return { width: 204, height: 100, minWidth: 176, minHeight: 88 };
    }
    case "media_image": {
      const ar = (opts.aspectRatio ?? "1:1").trim();
      if (ar === "16:9" || ar === "21:9") {
        return { width: 368, height: 264, minWidth: 280, minHeight: 204 };
      }
      if (ar === "4:3" || ar === "3:2") {
        return { width: 328, height: 280, minWidth: 256, minHeight: 216 };
      }
      if (ar === "9:16") {
        return { width: 244, height: 384, minWidth: 204, minHeight: 288 };
      }
      if (ar === "3:4" || ar === "2:3") {
        return { width: 268, height: 344, minWidth: 220, minHeight: 268 };
      }
      return { width: 296, height: 316, minWidth: 236, minHeight: 244 };
    }
    case "media_video": {
      const ar = (opts.aspectRatio ?? "16:9").trim();
      if (ar === "9:16") {
        return { width: 252, height: 372, minWidth: 212, minHeight: 280 };
      }
      return { width: 380, height: 260, minWidth: 300, minHeight: 208 };
    }
    case "delivery":
      return { width: 360, height: 288, minWidth: 268, minHeight: 204 };
    case "knowledge":
      return { width: 292, height: 184, minWidth: 236, minHeight: 156 };
    case "verifier": {
      if (opts.verifierMode === "compare_picker") {
        return { width: 376, height: 256, minWidth: 300, minHeight: 200 };
      }
      if (opts.quotaEnabled) {
        return { width: 296, height: 224, minWidth: 244, minHeight: 176 };
      }
      return { width: 288, height: 196, minWidth: 240, minHeight: 156 };
    }
    case "gate":
      return { width: 216, height: 132, minWidth: 184, minHeight: 104 };
    case "work_browser":
      return { width: 304, height: 268, minWidth: 256, minHeight: 236 };
    case "work_terminal":
      return { width: 288, height: 208, minWidth: 240, minHeight: 176 };
    case "flow_loop":
      return { width: 280, height: 224, minWidth: 236, minHeight: 192 };
    case "script":
      return { width: 304, height: 176, minWidth: 240, minHeight: 140 };
    case "resource":
      return { width: 256, height: 164, minWidth: 208, minHeight: 136 };
    case "chamber":
      return { width: 296, height: 168, minWidth: 240, minHeight: 136 };
    case "subgraph":
      return { width: 276, height: 164, minWidth: 228, minHeight: 132 };
    case "agent":
      return { width: 280, height: 192, minWidth: LAYOUT_NODE_MIN_W, minHeight: LAYOUT_NODE_MIN_H };
    default:
      break;
  }
  switch (opts.primitive) {
    case "gate":
      return { width: 216, height: 132, minWidth: 184, minHeight: 104 };
    case "source":
      return { width: 256, height: 164, minWidth: 208, minHeight: 136 };
    case "sink":
      return { width: 360, height: 288, minWidth: 268, minHeight: 204 };
    case "script":
      return { width: 304, height: 176, minWidth: 240, minHeight: 140 };
    case "subgraph":
      return { width: 280, height: 164, minWidth: 228, minHeight: 132 };
    case "worker":
    case "judge":
    default:
      return { width: 280, height: 192, minWidth: LAYOUT_NODE_MIN_W, minHeight: LAYOUT_NODE_MIN_H };
  }
}

export interface EffectiveNodeSize extends NodeDefaultSize {
  /** 尺寸来源：layout 自定义 / prefab presentation / 语义默认。 */
  source: "layout" | "prefab" | "semantic";
  /** true = 用户/画布实测尺寸（排版保留）。 */
  customSized: boolean;
}

export interface EffectiveNodeSizeInput {
  node: Pick<NodeInstanceDef, "primitive" | "prefabId" | "overrides">;
  prefab?: NodePrefabDef;
  /** 当前 layout.json 条目（可能来自用户拖拽/拉伸或旧版排版占位）。 */
  layout?: { w?: number; h?: number; shape?: string } | null;
}

function shapeFromNode(
  node: Pick<NodeInstanceDef, "primitive" | "prefabId" | "overrides">,
  config: Partial<NodeConfig>,
): NodeShapeMode | undefined {
  const attachments = Array.isArray(config.source?.attachments) ? config.source!.attachments! : [];
  const isBoard =
    node.prefabId === "builtin:source-board" ||
    attachments.some((a) => /\.excalidraw(\.md)?$/i.test(String(a.uri || a.name || "")));
  if (isBoard) return "media";
  if (
    node.primitive === "source" &&
    (config.source?.mode === "media" ||
      attachments.some((a) => a.kind === "image" || a.kind === "video" || a.kind === "audio"))
  ) {
    return "media";
  }
  return undefined;
}

/**
 * 解析节点在画布上的有效尺寸（排版避让 / 行高计算使用）。
 * 注意：不读取运行产物；content 动态拉伸由画布渲染时再包裹，排版预算负责底部安全区。
 */
export function resolveEffectiveNodeSize(input: EffectiveNodeSizeInput): EffectiveNodeSize {
  const config = {
    ...(input.prefab?.defaults ?? {}),
    ...(input.node.overrides ?? {}),
  } as Partial<NodeConfig>;
  const nodeClass: NodeClassId = resolveNodeClass(input.node.primitive as NodePrimitive, config);
  const shape =
    (input.layout?.shape as NodeShapeMode | undefined) ??
    input.prefab?.presentation?.shape ??
    shapeFromNode(input.node, config);
  const semantic = defaultNodeSize({
    primitive: input.node.primitive,
    nodeClass,
    prefabId: input.node.prefabId,
    shape,
    aspectRatio: config.mediaGen?.aspectRatio ?? input.prefab?.presentation?.aspectRatio,
    bundleMode: config.bundleOps?.mode,
    ruleCount: config.bundleOps?.rules?.length,
    verifierMode: config.verifier?.mode,
    quotaEnabled: config.verifier?.quotaLoop?.enabled === true,
    sourceMode: config.source?.mode,
  });

  const layoutW = typeof input.layout?.w === "number" && Number.isFinite(input.layout.w) ? input.layout.w : undefined;
  const layoutH = typeof input.layout?.h === "number" && Number.isFinite(input.layout.h) ? input.layout.h : undefined;
  const prefabW =
    typeof input.prefab?.presentation?.w === "number" && Number.isFinite(input.prefab.presentation.w)
      ? input.prefab.presentation.w
      : undefined;
  const prefabH =
    typeof input.prefab?.presentation?.h === "number" && Number.isFinite(input.prefab.presentation.h)
      ? input.prefab.presentation.h
      : undefined;
  // 与语义/外观默认尺寸完全相等 → 视为「未自定义」，否则 arrange_layout 二次运行时
  // 会把自己上一轮写入的默认 h 误判为用户手动拉伸，破坏行高预留与确定性。
  const matchesSemantic =
    layoutW !== undefined &&
    layoutH !== undefined &&
    Math.round(layoutW) === semantic.width &&
    Math.round(layoutH) === semantic.height;
  const matchesPresentation =
    layoutW !== undefined &&
    layoutH !== undefined &&
    prefabW !== undefined &&
    prefabH !== undefined &&
    Math.round(layoutW) === Math.round(prefabW) &&
    Math.round(layoutH) === Math.round(prefabH);
  if (
    layoutW !== undefined &&
    layoutH !== undefined &&
    !isLegacyLayoutSize(layoutW, layoutH) &&
    !matchesSemantic &&
    !matchesPresentation
  ) {
    return {
      width: Math.max(semantic.minWidth, Math.round(layoutW)),
      height: Math.max(semantic.minHeight, Math.round(layoutH)),
      minWidth: semantic.minWidth,
      minHeight: semantic.minHeight,
      source: "layout",
      customSized: true,
    };
  }

  if (prefabW !== undefined && prefabH !== undefined) {
    return {
      width: Math.max(semantic.minWidth, Math.round(prefabW)),
      height: Math.max(semantic.minHeight, Math.round(prefabH)),
      minWidth: semantic.minWidth,
      minHeight: semantic.minHeight,
      source: "prefab",
      customSized: false,
    };
  }

  return {
    width: semantic.width,
    height: semantic.height,
    minWidth: semantic.minWidth,
    minHeight: semantic.minHeight,
    source: "semantic",
    customSized: false,
  };
}