/**
 * @calcite/node-agent/desktop —— 通用画面稳定检测状态机（StabilityDetector）。
 *
 * 用于不支持原生 C# 内存轮询的环境后端（例如 BrowserContextProvider、Mock 桩、单元测试），
 * 与 C# `WaitForVisualStability` 保持完全一致的状态机语义。
 */
import type { DesktopScreenshotExResult, FrameStability, Rect, StabilityWaitOptions } from "@calcite/contract";
import { compareLumaGrids, computeContentHashFromBase64, LUMA_GRID_SIZE } from "./frame-comparator.ts";

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

export async function runStabilityDetectionLoop(params: {
  capture: () => Promise<DesktopScreenshotExResult>;
  baseline?: { contentHash?: string; lumaGrid?: number[] };
  options?: StabilityWaitOptions;
}): Promise<DesktopScreenshotExResult> {
  const opts = params.options ?? {};
  const initialDelayMs = Math.max(0, Math.min(opts.initialDelayMs ?? 100, 2000));
  const pollIntervalMs = Math.max(20, Math.min(opts.pollIntervalMs ?? 150, 2000));
  const stableFramesRequired = Math.max(1, Math.min(opts.stableFramesRequired ?? 3, 20));
  const minStableDurationMs = Math.max(0, Math.min(opts.minStableDurationMs ?? 300, 10000));
  const timeoutMs = Math.max(100, Math.min(opts.timeoutMs ?? 3000, 30000));
  const requireChangeFirst = opts.requireChangeFirst ?? false;
  const minChangeRatio = opts.minChangeRatio ?? 0.002;

  const startedAt = Date.now();
  if (initialDelayMs > 0) await sleep(initialDelayMs);

  let refHash = params.baseline?.contentHash;
  let refGrid = params.baseline?.lumaGrid;
  let prevHash: string | undefined;
  let prevGrid: number[] | undefined;

  let sawChange = !requireChangeFirst;
  let consecutiveStable = 0;
  let stableSince = -1;
  let timedOut = false;
  let lastShot: DesktopScreenshotExResult | null = null;

  while (true) {
    const shot = await params.capture();
    if (shot.ok === false) {
      return { ...shot, elapsedMs: Date.now() - startedAt };
    }
    const hash = shot.contentHash || computeContentHashFromBase64(shot.base64);
    const grid = shot.lumaGrid;
    if (!refHash) refHash = hash;
    if (!refGrid && grid) refGrid = grid;

    if (!sawChange) {
      let changedFromRef = false;
      if (refGrid && grid && refGrid.length === LUMA_GRID_SIZE && grid.length === LUMA_GRID_SIZE) {
        const diff = compareLumaGrids(refGrid, grid, shot, { minChangeRatio });
        changedFromRef = diff.changed;
      } else {
        changedFromRef = hash !== refHash;
      }
      if (changedFromRef) sawChange = true;
    }

    if (prevHash !== undefined) {
      let stepChanged = false;
      if (prevGrid && grid && prevGrid.length === LUMA_GRID_SIZE && grid.length === LUMA_GRID_SIZE) {
        const stepDiff = compareLumaGrids(prevGrid, grid, shot, { minChangeRatio });
        stepChanged = stepDiff.changed;
      } else {
        stepChanged = hash !== prevHash;
      }
      if (!stepChanged) {
        if (consecutiveStable === 0) stableSince = Date.now();
        consecutiveStable++;
      } else {
        consecutiveStable = 0;
        stableSince = -1;
      }
    } else {
      consecutiveStable = 1;
      stableSince = Date.now();
    }

    prevHash = hash;
    prevGrid = grid;
    lastShot = { ...shot, contentHash: hash };

    const elapsed = Date.now() - startedAt;
    const stableElapsed = stableSince >= 0 ? Date.now() - stableSince : 0;
    if (sawChange && consecutiveStable >= stableFramesRequired && stableElapsed >= minStableDurationMs) {
      break;
    }
    if (elapsed >= timeoutMs) {
      timedOut = true;
      break;
    }
    await sleep(pollIntervalMs);
  }

  const finalShot = lastShot!;
  let changedRegions: Rect[] = [];
  let changeRatio = 0;
  if (
    refGrid &&
    finalShot.lumaGrid &&
    refGrid.length === LUMA_GRID_SIZE &&
    finalShot.lumaGrid.length === LUMA_GRID_SIZE
  ) {
    const diff = compareLumaGrids(refGrid, finalShot.lumaGrid, finalShot, { minChangeRatio });
    changedRegions = diff.changedRegions;
    changeRatio = diff.changeRatio;
  } else if (refHash && finalShot.contentHash && refHash !== finalShot.contentHash) {
    changeRatio = 1;
    changedRegions = [{ x: 0, y: 0, width: finalShot.width, height: finalShot.height }];
  }

  const stability: FrameStability = timedOut ? "changing" : "stable";
  return {
    ...finalShot,
    changedRegions,
    changeRatio,
    stability,
    timedOut,
    elapsedMs: Date.now() - startedAt,
  };
}
