/**
 * Shared geometry primitives for Calcite Workbench (U02 UI Kit · 01 §2.2).
 */

/** Minimum interactive drag/resize hotzone in CSS pixels (enforced across SplitPane & handles). */
export const MIN_HOTZONE_PX = 10;

/**
 * Compute concentric inner border radius for nested rounded surfaces:
 *   r_inner = max(0, r_outer - gap)
 */
export function computeInnerBorderRadius(outerRadiusPx: number, gapPx: number, minRadiusPx = 0): number {
  if (!Number.isFinite(outerRadiusPx) || !Number.isFinite(gapPx)) {
    return Math.max(0, minRadiusPx);
  }
  return Math.max(Math.max(0, minRadiusPx), outerRadiusPx - Math.max(0, gapPx));
}
