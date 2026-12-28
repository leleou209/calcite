/**
 * @calcite/node-agent/desktop —— 本地画面差异分析与变化区域聚合（FrameComparator）。
 *
 * 采用 32×18 灰度块网格（576 块）快速比对：
 * - 自动屏蔽鼠标指针邻域与全屏模式右下角系统时钟；
 * - 使用 4-邻域 BFS 将变化块聚类为紧凑的 `Rect[]` 变化矩形；
 * - 当来源未提供 `lumaGrid` 时（如浏览器/测试桩），自动退化为 `contentHash` 对比。
 */
import { createHash } from "node:crypto";
import type { DesktopFrame, DesktopVisualDiffReport, Rect } from "@calcite/contract";

export const LUMA_GRID_COLS = 32;
export const LUMA_GRID_ROWS = 18;
export const LUMA_GRID_SIZE = LUMA_GRID_COLS * LUMA_GRID_ROWS;

export function computeContentHashFromBase64(base64: string): string {
  return createHash("sha256").update(base64).digest("hex").slice(0, 16);
}

export interface GridCompareOptions {
  /** 单块灰度差阈值（0..255，默认 12）。 */
  lumaThreshold?: number;
  /** 视为发生有效变化的最小块占比（默认 0.002）。 */
  minChangeRatio?: number;
  /** 可选：需要忽略的局部矩形（例如鼠标指针邻域，帧图像坐标系）。 */
  ignoreRects?: Rect[];
  /** 是否忽略右下角系统时钟区域（默认 false）。 */
  ignoreClockCorner?: boolean;
}

export function compareLumaGrids(
  gridA: readonly number[],
  gridB: readonly number[],
  imageSize: { width: number; height: number },
  opts?: GridCompareOptions,
): {
  changed: boolean;
  changeRatio: number;
  changedBlocks: number;
  totalBlocks: number;
  changedRegions: Rect[];
} {
  const lumaThreshold = opts?.lumaThreshold ?? 12;
  const minChangeRatio = opts?.minChangeRatio ?? 0.002;
  if (gridA.length !== LUMA_GRID_SIZE || gridB.length !== LUMA_GRID_SIZE) {
    return {
      changed: false,
      changeRatio: 0,
      changedBlocks: 0,
      totalBlocks: LUMA_GRID_SIZE,
      changedRegions: [],
    };
  }

  const w = Math.max(1, imageSize.width);
  const h = Math.max(1, imageSize.height);
  const ignoreMask = new Uint8Array(LUMA_GRID_SIZE);

  if (opts?.ignoreClockCorner) {
    for (let c = LUMA_GRID_COLS - 3; c < LUMA_GRID_COLS; c++) {
      ignoreMask[(LUMA_GRID_ROWS - 1) * LUMA_GRID_COLS + c] = 1;
    }
  }
  for (const rect of opts?.ignoreRects ?? []) {
    const c0 = Math.max(0, Math.floor((rect.x * LUMA_GRID_COLS) / w));
    const c1 = Math.min(LUMA_GRID_COLS - 1, Math.floor(((rect.x + rect.width) * LUMA_GRID_COLS) / w));
    const r0 = Math.max(0, Math.floor((rect.y * LUMA_GRID_ROWS) / h));
    const r1 = Math.min(LUMA_GRID_ROWS - 1, Math.floor(((rect.y + rect.height) * LUMA_GRID_ROWS) / h));
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        ignoreMask[r * LUMA_GRID_COLS + c] = 1;
      }
    }
  }

  const mask = new Uint8Array(LUMA_GRID_SIZE);
  let activeBlocks = 0;
  let changedBlocks = 0;
  for (let i = 0; i < LUMA_GRID_SIZE; i++) {
    if (ignoreMask[i]) continue;
    activeBlocks++;
    if (Math.abs(gridA[i]! - gridB[i]!) >= lumaThreshold) {
      mask[i] = 1;
      changedBlocks++;
    }
  }

  const changeRatio = activeBlocks > 0 ? Number((changedBlocks / activeBlocks).toFixed(4)) : 0;
  if (changedBlocks === 0) {
    return {
      changed: false,
      changeRatio: 0,
      changedBlocks: 0,
      totalBlocks: activeBlocks,
      changedRegions: [],
    };
  }

  // BFS 4-邻域聚类成变化矩形区域
  const visited = new Uint8Array(LUMA_GRID_SIZE);
  const regions: Rect[] = [];
  const dr = [-1, 1, 0, 0];
  const dc = [0, 0, -1, 1];

  for (let r = 0; r < LUMA_GRID_ROWS; r++) {
    for (let c = 0; c < LUMA_GRID_COLS; c++) {
      const startIdx = r * LUMA_GRID_COLS + c;
      if (!mask[startIdx] || visited[startIdx]) continue;
      let minR = r;
      let maxR = r;
      let minC = c;
      let maxC = c;
      const queue = [startIdx];
      visited[startIdx] = 1;
      while (queue.length > 0) {
        const cur = queue.shift()!;
        const cr = Math.floor(cur / LUMA_GRID_COLS);
        const cc = cur % LUMA_GRID_COLS;
        if (cr < minR) minR = cr;
        if (cr > maxR) maxR = cr;
        if (cc < minC) minC = cc;
        if (cc > maxC) maxC = cc;
        for (let k = 0; k < 4; k++) {
          const nr = cr + dr[k]!;
          const nc = cc + dc[k]!;
          if (nr >= 0 && nr < LUMA_GRID_ROWS && nc >= 0 && nc < LUMA_GRID_COLS) {
            const nIdx = nr * LUMA_GRID_COLS + nc;
            if (mask[nIdx] && !visited[nIdx]) {
              visited[nIdx] = 1;
              queue.push(nIdx);
            }
          }
        }
      }
      const rx = Math.floor((minC * w) / LUMA_GRID_COLS);
      const ry = Math.floor((minR * h) / LUMA_GRID_ROWS);
      const rw = Math.max(1, Math.floor(((maxC + 1) * w) / LUMA_GRID_COLS) - rx);
      const rh = Math.max(1, Math.floor(((maxR + 1) * h) / LUMA_GRID_ROWS) - ry);
      regions.push({ x: rx, y: ry, width: rw, height: rh });
    }
  }

  return {
    changed: changeRatio >= minChangeRatio,
    changeRatio,
    changedBlocks,
    totalBlocks: activeBlocks,
    changedRegions: regions,
  };
}

export function compareDesktopFrames(
  frameA: DesktopFrame,
  frameB: DesktopFrame,
  opts?: GridCompareOptions,
): DesktopVisualDiffReport {
  const windowChanged =
    Boolean(frameA.window?.handle && frameB.window?.handle && frameA.window.handle !== frameB.window.handle) ||
    Boolean(frameA.window?.title && frameB.window?.title && frameA.window.title !== frameB.window.title);

  if (frameA.lumaGrid && frameB.lumaGrid && frameA.lumaGrid.length === LUMA_GRID_SIZE && frameB.lumaGrid.length === LUMA_GRID_SIZE) {
    const diff = compareLumaGrids(frameA.lumaGrid, frameB.lumaGrid, frameB.image, {
      ...opts,
      ignoreClockCorner: opts?.ignoreClockCorner ?? frameB.captureSource === "virtual-screen",
    });
    return {
      frameIdA: frameA.frameId,
      frameIdB: frameB.frameId,
      changed: diff.changed || windowChanged,
      changeRatio: diff.changeRatio,
      changedBlocks: diff.changedBlocks,
      totalBlocks: diff.totalBlocks,
      changedRegions: diff.changedRegions,
      windowChanged,
    };
  }

  const hashChanged = frameA.contentHash !== frameB.contentHash;
  return {
    frameIdA: frameA.frameId,
    frameIdB: frameB.frameId,
    changed: hashChanged || windowChanged,
    changeRatio: hashChanged ? 1 : 0,
    changedBlocks: hashChanged ? LUMA_GRID_SIZE : 0,
    totalBlocks: LUMA_GRID_SIZE,
    changedRegions: hashChanged ? [{ x: 0, y: 0, width: frameB.image.width, height: frameB.image.height }] : [],
    windowChanged,
  };
}
