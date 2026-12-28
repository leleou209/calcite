/**
 * Wave 7 / Wave 12 · 画布几何单源常量（禁止在组件/LayoutStore 内散落尺寸硬编码）。
 *
 * - 缺省基准 268 × 152（保持向后兼容）；
 * - Wave 12：按节点语义分化默认初始尺寸（绝不统一死板、且严格封顶防过大）；
 * - 照片/视频媒体画框：依据原始像素宽高比做「异形比例适配」（竖屏变竖卡、横屏变横卡），
 *   严格钳制在 160..320 × 120..370 区间，画布内采用 object-fit: contain 绝不裁切内容。
 */
export const CANVAS_NODE_W = 268;
export const CANVAS_NODE_H = 152;
export const CANVAS_NODE_MIN_W = 240;
export const CANVAS_NODE_MIN_H = 124;
/** Wave 12 · 媒体画框自由拉伸与异形适配边界（竖图支持更窄更优雅的竖卡，且绝不爆出大巨无霸）。 */
export const MEDIA_NODE_MIN_W = 160;
export const MEDIA_NODE_MIN_H = 144;
export const MEDIA_NODE_MAX_W = 320;
export const MEDIA_NODE_MAX_H = 340;
/** 媒体画框统一顶栏（3px 色带 + 53px 统一节点头部）预留高度，保证展开与折叠头部高度完全一致且不挤压图片比例。 */
export const MEDIA_FOOTER_H = 56;
/** Wave 2 时代的旧节点尺寸：布局文件里出现时按「未自定义」处理。 */
export const CANVAS_LEGACY_NODE_W = 184;
export const CANVAS_LEGACY_NODE_H = 92;
export const CANVAS_GRID_STEP = 8;
export const CANVAS_COL_GAP = 96;
export const CANVAS_ROW_GAP = 48;

export interface NodeDefaultSizeSpec {
  width: number;
  height: number;
  minWidth: number;
  minHeight: number;
}

/** Wave 12 / 异形节点 · 按节点原语、大类、画幅比例与形态返回真正差异化且保证完整预览空间的初始尺寸。 */
export function defaultSizeForNode(opts: {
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
}): NodeDefaultSizeSpec {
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
    return { width: 312, height: 248, minWidth: MEDIA_NODE_MIN_W, minHeight: MEDIA_NODE_MIN_H };
  }
  if (opts.shape === "media") {
    return { width: 264, height: 236, minWidth: MEDIA_NODE_MIN_W, minHeight: MEDIA_NODE_MIN_H };
  }
  // Per-Class 异形比例与尺寸矩阵：既从轮廓尺寸一眼区分大类，又为缩略图/完整预览留出充足空间。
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
      return { width: 280, height: 192, minWidth: CANVAS_NODE_MIN_W, minHeight: CANVAS_NODE_MIN_H };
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
      return { width: 280, height: 192, minWidth: CANVAS_NODE_MIN_W, minHeight: CANVAS_NODE_MIN_H };
  }
}

/**
 * Wave 12 · 照片/视频/白板导图异形比例适配算法：
 * 根据真实像素宽高比计算出既能看全整张图、又绝不抢占画布的有界节点框，并对齐 8px 栅格。
 */
export function computeMediaAspectSize(
  naturalWidth: number,
  naturalHeight: number,
): { width: number; height: number } {
  if (!Number.isFinite(naturalWidth) || !Number.isFinite(naturalHeight) || naturalWidth <= 0 || naturalHeight <= 0) {
    return { width: 240, height: 176 };
  }
  const ratio = naturalWidth / naturalHeight;
  let mediaW: number;
  let mediaH: number;
  if (ratio >= 1.15) {
    // 横图：宽锚定 304~320，高按原比例缩放并钳制
    mediaW = ratio >= 1.6 ? MEDIA_NODE_MAX_W : 296;
    mediaH = mediaW / ratio;
    if (mediaH < MEDIA_NODE_MIN_H - MEDIA_FOOTER_H) {
      mediaH = MEDIA_NODE_MIN_H - MEDIA_FOOTER_H;
    }
  } else if (ratio <= 0.85) {
    // 竖图（手机/面板截图等）：高锚定 300~336，宽按原比例缩放成优雅竖卡
    mediaH = ratio <= 0.65 ? MEDIA_NODE_MAX_H : 304;
    mediaW = mediaH * ratio;
    if (mediaW < MEDIA_NODE_MIN_W) {
      mediaW = MEDIA_NODE_MIN_W;
    }
    if (mediaW > MEDIA_NODE_MAX_W) {
      mediaW = MEDIA_NODE_MAX_W;
      mediaH = Math.min(MEDIA_NODE_MAX_H, mediaW / ratio);
    }
  } else {
    // 近似方图：保持 256 基准边长
    mediaW = 256;
    mediaH = Math.min(MEDIA_NODE_MAX_H, Math.max(160, mediaW / ratio));
  }
  const snap = (v: number) => Math.round(v / CANVAS_GRID_STEP) * CANVAS_GRID_STEP;
  const width = Math.max(MEDIA_NODE_MIN_W, Math.min(MEDIA_NODE_MAX_W, snap(mediaW)));
  const height = Math.max(
    MEDIA_NODE_MIN_H,
    Math.min(MEDIA_NODE_MAX_H + MEDIA_FOOTER_H, snap(mediaH + MEDIA_FOOTER_H)),
  );
  return { width, height };
}

/** 历史版本的旧默认静态尺寸集合（未手动拉伸的旧节点自动升级到新版异形大类默认尺寸）。 */
const PREVIOUS_DEFAULT_SIZES = new Set<string>([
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
]);

/** 是否为旧版静态默认尺寸（视作未手动拉伸，自动升级为最新异形大类默认尺寸）。 */
export function isLegacyNodeSize(w: number, h: number): boolean {
  return PREVIOUS_DEFAULT_SIZES.has(`${w}x${h}`);
}

/** 是否为用户主动拉伸的自定义尺寸（与缺省尺寸不同且非历史默认）。 */
export function isCustomNodeSize(
  w: number,
  h: number,
  defaultSpec?: { width: number; height: number },
): boolean {
  if (isLegacyNodeSize(w, h)) return false;
  if (w === CANVAS_NODE_W && h === CANVAS_NODE_H) return false;
  if (defaultSpec && w === defaultSpec.width && h === defaultSpec.height) return false;
  return true;
}

/** 单个纯文本块的最大自动伸展高度（px）：超出上限后在该文本块内部滚动，避免单段长文无限拉爆；但外框始终包裹全部内容块总高。 */
export const SINGLE_TEXT_MAX_H_DEFAULT = 184;
export const SINGLE_TEXT_MAX_H_DELIVERY = 240;
export const SINGLE_TEXT_MAX_H_COMPACT_PROMPT = 72;
export const SINGLE_TEXT_MAX_H_COMPARE_COL = 172;

/**
 * 估算单个纯文本块在给定宽度下的渲染高度，并严格限制在 `[minHeight, maxHeight]` 之间。
 * 区分中日韩全角字符与 ASCII 字符宽度，显式尊重换行符。
 */
export function estimateTextBlockHeight(
  text: string,
  innerWidthPx: number,
  opts?: {
    fontSize?: number;
    lineHeight?: number;
    padY?: number;
    minHeight?: number;
    maxHeight?: number;
  },
): number {
  const fontSize = opts?.fontSize ?? 10;
  const lineHeight = opts?.lineHeight ?? 1.55;
  const padY = opts?.padY ?? 14;
  const minHeight = opts?.minHeight ?? 44;
  const maxHeight = opts?.maxHeight ?? SINGLE_TEXT_MAX_H_DEFAULT;
  const clean = (text ?? "").trim();
  if (!clean) return minHeight;
  const usableW = Math.max(110, innerWidthPx - 18);
  const linePx = fontSize * lineHeight;
  let totalLines = 0;
  for (const rawLine of clean.split(/\r?\n/)) {
    if (!rawLine) {
      totalLines += 1;
      continue;
    }
    let widthUnits = 0;
    for (let i = 0; i < rawLine.length; i += 1) {
      const code = rawLine.charCodeAt(i);
      widthUnits += code > 0x7f ? fontSize * 1.02 : fontSize * 0.58;
    }
    totalLines += Math.max(1, Math.ceil(widthUnits / usableW));
  }
  const rawH = Math.ceil(totalLines * linePx + padY);
  return Math.max(minHeight, Math.min(maxHeight, rawH));
}

export interface ContentWrappedHeightInput {
  width: number;
  baseHeight: number;
  nodeClass: string;
  shape: string;
  isChamber?: boolean;
  showModel?: boolean;
  hasRoundsOrOutputBar?: boolean;
  hasError?: boolean;
  textContent?: string;
  attachmentCount?: number;
  imageAttachmentCount?: number;
  isBoardWithPreview?: boolean;
  bundleMode?: "pack" | "unpack" | "switch";
  bundleChipCount?: number;
  knowledgeEntryCount?: number;
  knowledgeHasOutput?: boolean;
  verifierMode?: "ai_verify" | "compare_picker";
  comparePreviewTexts?: readonly string[];
  acceptanceCount?: number;
  quotaEnabled?: boolean;
  gateOptionCount?: number;
  hasCostFooter?: boolean;
  hasMultiPortSummary?: boolean;
  maxPortCount?: number;
  aspectRatio?: string;
}

/**
 * 计算节点外框包裹全部内部内容块所需的总高度（类似输入总排自动包裹）：
 * - 单个纯文本块受 `SINGLE_TEXT_MAX_H_*` 上限约束（超出在块内滚动）；
 * - 其余内容块（多条知识/错题、验收条款、附件画廊、分流规则、错误提示、配额条、多端口）全部累加，外框始终完整囊括，绝不裸露溢出。
 */
export function computeWrappedNodeHeight(input: ContentWrappedHeightInput): number {
  if (input.shape === "media" || input.shape === "compact") {
    return input.baseHeight;
  }
  const innerW = Math.max(140, input.width - 24);
  const gap = 6;
  let h = 0;
  let blocks = 0;
  const addBlock = (blockH: number): void => {
    if (blockH <= 0) return;
    if (blocks > 0) h += gap;
    h += blockH;
    blocks += 1;
  };

  // 顶部装饰条 + 头部 + 主体上下 padding
  const chromeTop =
    input.nodeClass === "media_video"
      ? 9
      : input.nodeClass === "gate"
        ? 7
        : input.nodeClass === "agent" || input.nodeClass === "verifier" || input.nodeClass === "media_image" || input.nodeClass === "delivery"
          ? 5
          : 0;
  const chromeBottom = input.nodeClass === "media_video" ? 9 : input.nodeClass === "gate" ? 7 : 0;
  const headerH = input.nodeClass === "bundle_ops" ? 44 : 52;
  const bodyPadY = input.nodeClass === "bundle_ops" ? 12 : 16;

  if (input.isChamber) addBlock(34);

  if (input.nodeClass === "media_image") {
    const ar = (input.aspectRatio ?? "1:1").trim();
    const imgCount = input.imageAttachmentCount ?? 0;
    const vfH =
      imgCount >= 2
        ? 224
        : ar === "9:16"
          ? 276
          : ar === "3:4" || ar === "2:3"
            ? 236
            : ar === "16:9" || ar === "21:9"
              ? 176
              : 212;
    addBlock(vfH);
    addBlock(30); // spec bar
  } else if (input.nodeClass === "media_video") {
    const ar = (input.aspectRatio ?? "16:9").trim();
    addBlock(ar === "9:16" ? 236 : 136);
    if (input.textContent && input.textContent.trim()) {
      addBlock(
        estimateTextBlockHeight(input.textContent, innerW, {
          fontSize: 9.5,
          lineHeight: 1.4,
          padY: 10,
          minHeight: 28,
          maxHeight: SINGLE_TEXT_MAX_H_COMPACT_PROMPT,
        }),
      );
    }
    addBlock(30); // timecode bar
  } else if (input.nodeClass === "bundle_ops") {
    addBlock(32); // circuit badge
    const chips = input.bundleChipCount ?? 0;
    if (chips > 0) {
      const chipsPerRow = Math.max(2, Math.floor(innerW / 76));
      const rows = Math.ceil(chips / chipsPerRow);
      addBlock(rows * 24);
    }
  } else if (input.nodeClass === "knowledge") {
    const count = input.knowledgeEntryCount ?? 0;
    if (count > 0) {
      addBlock(14 + count * 42);
    } else {
      addBlock(62);
    }
    if (input.knowledgeHasOutput && input.textContent) {
      addBlock(
        estimateTextBlockHeight(input.textContent, innerW, {
          fontSize: 9,
          lineHeight: 1.4,
          padY: 10,
          minHeight: 36,
          maxHeight: 136,
        }),
      );
    }
  } else {
    // 常规 / 交付 / 验收 / 脚本 / 闸门 / 文本资源
    if (input.nodeClass === "verifier" && input.verifierMode === "compare_picker") {
      const colW = Math.max(110, Math.floor((innerW - 28) / 2));
      const maxColH = Math.max(
        96,
        ...(input.comparePreviewTexts ?? []).map((txt) =>
          estimateTextBlockHeight(txt, colW, {
            fontSize: 9,
            lineHeight: 1.45,
            padY: 32,
            minHeight: 96,
            maxHeight: SINGLE_TEXT_MAX_H_COMPARE_COL,
          }),
        ),
      );
      addBlock(maxColH + 16);
    } else if (input.nodeClass === "verifier" && (input.acceptanceCount ?? 0) > 0) {
      addBlock(14 + (input.acceptanceCount ?? 0) * 22);
    }

    if (input.nodeClass === "verifier" && input.quotaEnabled) addBlock(28);
    if (input.nodeClass === "gate" && (input.gateOptionCount ?? 0) > 0) addBlock(26);
    if (input.showModel || input.hasRoundsOrOutputBar) addBlock(26);
    if (input.isBoardWithPreview) addBlock(116);

    const imgCount = input.imageAttachmentCount ?? 0;
    if (input.nodeClass === "delivery" && imgCount > 0) {
      const galleryH = imgCount === 1 ? 168 : imgCount === 2 ? 148 : imgCount <= 4 ? 236 : 316;
      addBlock(galleryH);
    }

    const otherAttCount =
      input.nodeClass === "delivery" && imgCount > 0 && imgCount === (input.attachmentCount ?? 0)
        ? 0
        : (input.attachmentCount ?? 0);
    if (otherAttCount > 0) {
      const perRow = Math.max(1, Math.floor(innerW / 138));
      const rows = Math.ceil(Math.min(16, otherAttCount) / perRow);
      addBlock(rows * (imgCount > 0 ? 44 : 28));
    }

    if (input.hasError) addBlock(52);

    const showMainText = !(input.nodeClass === "verifier" && input.verifierMode === "compare_picker");
    if (showMainText) {
      const isDelivery = input.nodeClass === "delivery";
      addBlock(
        estimateTextBlockHeight(input.textContent ?? "", innerW, {
          fontSize: input.nodeClass === "script" ? 9.5 : 10,
          lineHeight: 1.55,
          padY: 16,
          minHeight: isDelivery ? 88 : 54,
          maxHeight: isDelivery ? SINGLE_TEXT_MAX_H_DELIVERY : SINGLE_TEXT_MAX_H_DEFAULT,
        }),
      );
    }

    if (input.nodeClass === "delivery") addBlock(30);
    if (input.hasCostFooter) addBlock(20);
    if (input.hasMultiPortSummary) addBlock(20);
  }

  const totalContentH = chromeTop + headerH + bodyPadY + h + chromeBottom;
  const maxPorts = input.maxPortCount ?? 0;
  const minPortH = maxPorts >= 3 ? maxPorts * 28 + 44 : 0;
  const snapped = Math.ceil(Math.max(input.baseHeight, totalContentH, minPortH) / CANVAS_GRID_STEP) * CANVAS_GRID_STEP;
  return snapped;
}

/** 读取布局宽高：历史默认/未记录/跟随预制件默认 → 语义或预制件缺省自适应；自定义 → 按节点类别下限钳制。 */
export function resolveNodeSize(
  entry?: { w?: number; h?: number; sizeCustomized?: boolean } | null,
  fallback?: Partial<NodeDefaultSizeSpec>,
): {
  width: number;
  height: number;
  customSized: boolean;
} {
  const defW = fallback?.width ?? CANVAS_NODE_W;
  const defH = fallback?.height ?? CANVAS_NODE_H;
  const minW = fallback?.minWidth ?? CANVAS_NODE_MIN_W;
  const minH = fallback?.minHeight ?? CANVAS_NODE_MIN_H;
  if (entry?.sizeCustomized === false) {
    return { width: defW, height: defH, customSized: false };
  }
  const w = typeof entry?.w === "number" ? entry.w : undefined;
  const h = typeof entry?.h === "number" ? entry.h : undefined;
  if (w === undefined || h === undefined || isLegacyNodeSize(w, h)) {
    return { width: defW, height: defH, customSized: false };
  }
  // 若旧布局落盘的是统一 268×152 且当前节点有专属语义默认尺寸，自动升级为语义默认尺寸且视作未自定义
  if (w === CANVAS_NODE_W && h === CANVAS_NODE_H) {
    return { width: defW, height: defH, customSized: false };
  }
  if (w === defW && h === defH) {
    return { width: defW, height: defH, customSized: false };
  }
  return {
    width: Math.max(minW, w),
    height: Math.max(minH, h),
    customSized: true,
  };
}
