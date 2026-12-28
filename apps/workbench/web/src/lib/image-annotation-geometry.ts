/**
 * 会话标注体系 · 图片原图 ↔ 视口 CSS 像素纯几何换算（§5.1）。
 *
 * 铁律：
 * - 以完成 EXIF 校正的自然图像为基准，左上角 (0, 0) 为原点；
 * - 统一构造 2D 仿射矩阵 M（原图像素 → 视口 CSS 像素），完整计入 object-fit: contain 留白、
 *   变换原点（元素中心）、缩放 zoom、平移 panX/panY、直角旋转（0/90/180/270°）与水平翻转 flipH；
 * - 独立于 devicePixelRatio，绝不把 DPR 重复乘算；
 * - 像素裁取下界 floor、上界 ceil，右下开区间；恰好 100% 落点映射到最后一个像素。
 */
import type { SelectionPoint, SelectionRect, SelectionSize } from "./conversation-annotations.ts";

export type OrthogonalRotation = 0 | 90 | 180 | 270;

export interface ImageViewportTransform {
  /** EXIF 校正后的自然图像宽高（px）。 */
  naturalWidth: number;
  naturalHeight: number;
  /** 图像展示容器在视口中的 CSS 矩形（通常取 getBoundingClientRect()）。 */
  containerLeft: number;
  containerTop: number;
  containerWidth: number;
  containerHeight: number;
  /** 用户缩放倍率（默认 1）。 */
  zoom: number;
  /** 视口 CSS 像素平移（默认 0）。 */
  panX: number;
  panY: number;
  /** 顺时针直角旋转角度（0 | 90 | 180 | 270）。 */
  rotation: OrthogonalRotation;
  /** 水平翻转。 */
  flipH: boolean;
}

/** 2D 仿射矩阵 [a, c, e; b, d, f; 0, 0, 1]：vx = a*ix + c*iy + e, vy = b*ix + d*iy + f。 */
export interface AffineMatrix2D {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

export function normalizeOrthogonalRotation(deg: number): OrthogonalRotation {
  const norm = (((Math.round(deg / 90) * 90) % 360) + 360) % 360;
  if (norm === 90 || norm === 180 || norm === 270) return norm;
  return 0;
}

/** 计算 object-fit: contain 下未做用户变换时的自然图基础缩放系数。 */
export function computeContainScale(t: Pick<ImageViewportTransform, "naturalWidth" | "naturalHeight" | "containerWidth" | "containerHeight">): number {
  if (t.naturalWidth <= 0 || t.naturalHeight <= 0 || t.containerWidth <= 0 || t.containerHeight <= 0) {
    return 0;
  }
  return Math.min(t.containerWidth / t.naturalWidth, t.containerHeight / t.naturalHeight);
}

/**
 * 构造原图像素 → 视口 CSS 像素的仿射矩阵 M。
 * 变换顺序（以图像中心为锚点）：
 * 1) 平移原图中心到原点 (-nw/2, -nh/2)
 * 2) 按 baseContainScale * zoom 缩放
 * 3) 水平翻转（如启用，x *= -1）
 * 4) 顺时针旋转 rotation（0/90/180/270°）
 * 5) 平移到容器中心 + 用户 pan (containerCenterX + panX, containerCenterY + panY)
 *
 * 与 CSS `transform: translate(panX, panY) rotate(deg) scaleX(flip) scale(zoom)`（transform-origin: center）完全同构。
 */
export function buildImageToViewportMatrix(t: ImageViewportTransform): AffineMatrix2D {
  const baseScale = computeContainScale(t);
  const s = baseScale * (Number.isFinite(t.zoom) && t.zoom > 0 ? t.zoom : 1);
  const flip = t.flipH ? -1 : 1;
  const rot = normalizeOrthogonalRotation(t.rotation);
  let cos = 1;
  let sin = 0;
  if (rot === 90) {
    cos = 0;
    sin = 1;
  } else if (rot === 180) {
    cos = -1;
    sin = 0;
  } else if (rot === 270) {
    cos = 0;
    sin = -1;
  }

  // 线性部分 L = R(rot) * diag(flip * s, s)
  const a = cos * flip * s;
  const b = sin * flip * s;
  const c = -sin * s;
  const d = cos * s;

  const cxImg = t.naturalWidth / 2;
  const cyImg = t.naturalHeight / 2;
  const cxView = t.containerLeft + t.containerWidth / 2 + t.panX;
  const cyView = t.containerTop + t.containerHeight / 2 + t.panY;

  const e = cxView - (a * cxImg + c * cyImg);
  const f = cyView - (b * cxImg + d * cyImg);
  return { a, b, c, d, e, f };
}

export function invertAffineMatrix(m: AffineMatrix2D): AffineMatrix2D | null {
  const det = m.a * m.d - m.b * m.c;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  const invDet = 1 / det;
  const a = m.d * invDet;
  const b = -m.b * invDet;
  const c = -m.c * invDet;
  const d = m.a * invDet;
  const e = -(a * m.e + c * m.f);
  const f = -(b * m.e + d * m.f);
  return { a, b, c, d, e, f };
}

export function applyAffine(m: AffineMatrix2D, x: number, y: number): [number, number] {
  return [m.a * x + m.c * y + m.e, m.b * x + m.d * y + m.f];
}

/** 原图归一化点 [0..1, 0..1] → 视口 CSS 坐标。 */
export function normalizedPointToViewport(pt: SelectionPoint, t: ImageViewportTransform): [number, number] {
  const m = buildImageToViewportMatrix(t);
  return applyAffine(m, pt[0] * t.naturalWidth, pt[1] * t.naturalHeight);
}

/** 视口 CSS 坐标 → 原图归一化点；若落在图面留白外且 clamp=false 则返回 null（§5.1.1）。 */
export function viewportPointToNormalized(
  vx: number,
  vy: number,
  t: ImageViewportTransform,
  clamp = false,
): SelectionPoint | null {
  const m = buildImageToViewportMatrix(t);
  const inv = invertAffineMatrix(m);
  if (!inv || t.naturalWidth <= 0 || t.naturalHeight <= 0) return null;
  const [ix, iy] = applyAffine(inv, vx, vy);
  if (!Number.isFinite(ix) || !Number.isFinite(iy)) return null;
  const nx = ix / t.naturalWidth;
  const ny = iy / t.naturalHeight;
  if (!clamp && (nx < 0 || nx > 1 || ny < 0 || ny > 1)) {
    return null;
  }
  return [Math.max(0, Math.min(1, nx)), Math.max(0, Math.min(1, ny))] as const;
}

/** 视口 CSS 矩形（起点→终点）→ 逆变换四角后取原图归一化包围盒，截断到 [0, 1]（§5.1.2）。 */
export function viewportRectToNormalized(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  t: ImageViewportTransform,
): SelectionRect | null {
  const m = buildImageToViewportMatrix(t);
  const inv = invertAffineMatrix(m);
  if (!inv || t.naturalWidth <= 0 || t.naturalHeight <= 0) return null;
  const corners: Array<[number, number]> = [
    [x1, y1],
    [x2, y1],
    [x2, y2],
    [x1, y2],
  ];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [cx, cy] of corners) {
    const [ix, iy] = applyAffine(inv, cx, cy);
    const nx = ix / t.naturalWidth;
    const ny = iy / t.naturalHeight;
    if (nx < minX) minX = nx;
    if (ny < minY) minY = ny;
    if (nx > maxX) maxX = nx;
    if (ny > maxY) maxY = ny;
  }
  const cx1 = Math.max(0, Math.min(1, minX));
  const cy1 = Math.max(0, Math.min(1, minY));
  const cx2 = Math.max(0, Math.min(1, maxX));
  const cy2 = Math.max(0, Math.min(1, maxY));
  const w = cx2 - cx1;
  const h = cy2 - cy1;
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 1e-6 || h <= 1e-6) return null;
  return [cx1, cy1, w, h] as const;
}

/** 归一化点 → 像素坐标（恰好 100% 落在最后一个像素，§5.1.3）。 */
export function normalizedPointToPixel(pt: SelectionPoint, size: SelectionSize): [number, number] {
  const [w, h] = size;
  const px = pt[0] >= 1 ? w - 1 : Math.max(0, Math.min(w - 1, Math.floor(pt[0] * w)));
  const py = pt[1] >= 1 ? h - 1 : Math.max(0, Math.min(h - 1, Math.floor(pt[1] * h)));
  return [px, py];
}

/** 归一化矩形 → 像素裁取窗口 [x, y, w, h]（下界 floor、上界 ceil、右下开区间，§5.1.3）。 */
export function normalizedRectToPixelCrop(
  rect: SelectionRect,
  size: SelectionSize,
): { x: number; y: number; width: number; height: number } {
  const [nw, nh] = size;
  const x0 = Math.max(0, Math.min(nw - 1, Math.floor(rect[0] * nw)));
  const y0 = Math.max(0, Math.min(nh - 1, Math.floor(rect[1] * nh)));
  const x1 = Math.max(x0 + 1, Math.min(nw, Math.ceil((rect[0] + rect[2]) * nw)));
  const y1 = Math.max(y0 + 1, Math.min(nh, Math.ceil((rect[1] + rect[3]) * nh)));
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/**
 * 点位初始上下文窗口（§5.1.4）：
 * 按原图短边的 25% 取正方形（以像素等边），碰边向内平移不越界。
 */
export function computePointContextWindow(
  at: SelectionPoint,
  size: SelectionSize,
  shortSideRatio = 0.25,
): SelectionRect {
  const [nw, nh] = size;
  const sidePx = Math.max(16, Math.min(nw, nh, Math.round(Math.min(nw, nh) * shortSideRatio)));
  const cx = at[0] * nw;
  const cy = at[1] * nh;
  let xPx = cx - sidePx / 2;
  let yPx = cy - sidePx / 2;
  if (xPx < 0) xPx = 0;
  if (yPx < 0) yPx = 0;
  if (xPx + sidePx > nw) xPx = Math.max(0, nw - sidePx);
  if (yPx + sidePx > nh) yPx = Math.max(0, nh - sidePx);
  return [xPx / nw, yPx / nh, Math.min(1, sidePx / nw), Math.min(1, sidePx / nh)] as const;
}

/** 点位在顺时针旋转后的相对显示百分比（供校验/展示，如 90° 顺时针：(x, y) → (1-y, x)）。 */
export function rotatedDisplayPercent(pt: SelectionPoint, rotation: OrthogonalRotation, flipH = false): [number, number] {
  const x = flipH ? 1 - pt[0] : pt[0];
  const y = pt[1];
  switch (rotation) {
    case 90:
      return [(1 - y) * 100, x * 100];
    case 180:
      return [(1 - x) * 100, (1 - y) * 100];
    case 270:
      return [y * 100, (1 - x) * 100];
    default:
      return [x * 100, y * 100];
  }
}
