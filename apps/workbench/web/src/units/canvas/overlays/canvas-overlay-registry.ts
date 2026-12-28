/**
 * U04 Layer 3 · Pure TS overlay registry types & deterministic resolution helper.
 * Zero JSX / zero DOM dependencies so Node tests can verify ordering & filtering natively.
 */
import type { ReactNode } from "react";

export interface CanvasOverlayNodeRect {
  readonly uid: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface CanvasOverlayContext {
  readonly viewport: { readonly x: number; readonly y: number; readonly zoom: number };
  readonly nodes: readonly CanvasOverlayNodeRect[];
  readonly focusedNodeUid?: string | null;
  readonly inChamber: boolean;
}

export interface CanvasOverlayContribution {
  /** Stable unique contribution id (e.g., "u13.governance", "u04.hitl"). */
  readonly id: string;
  /** Rendering stack order (ascending). Lower renders behind higher. Defaults to 0. */
  readonly order?: number;
  /** Optional static flag or predicate controlling visibility for the current context. */
  readonly visible?: boolean | ((ctx: CanvasOverlayContext) => boolean);
  /** Pointer-event policy for the overlay wrapper. Defaults to "none" (non-blocking). */
  readonly pointerEvents?: "none" | "auto";
  /** Declarative renderer receiving read-only canvas context. */
  readonly render: (ctx: CanvasOverlayContext) => ReactNode;
}

/**
 * Pure helper: deduplicate (last registration wins by id), filter visible contributions,
 * and sort deterministically by ascending `(order ?? 0)`, then lexical `id`.
 */
export function resolveActiveOverlayContributions(
  contributions: readonly CanvasOverlayContribution[] | undefined,
  ctx: CanvasOverlayContext,
): CanvasOverlayContribution[] {
  if (!contributions || contributions.length === 0) return [];
  const byId = new Map<string, CanvasOverlayContribution>();
  for (const item of contributions) {
    if (!item || !item.id) continue;
    byId.set(item.id, item);
  }
  const active: CanvasOverlayContribution[] = [];
  for (const item of byId.values()) {
    const isVisible =
      typeof item.visible === "function" ? item.visible(ctx) : item.visible !== false;
    if (isVisible) active.push(item);
  }
  active.sort((a, b) => {
    const orderDiff = (a.order ?? 0) - (b.order ?? 0);
    if (orderDiff !== 0) return orderDiff;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return active;
}
