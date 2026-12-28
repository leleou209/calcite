/**
 * Universal Horizontal Wheel Scrolling & Overflow Indicator Utilities (`horizontal-wheel-scroll`).
 * Pure delta/overflow/reveal calculators (Node-testable) plus wheel binders and `useHorizontalWheelStrip`.
 */
import { useCallback, useEffect, useRef, useState } from "react";

export interface WheelDeltaInput { deltaX: number; deltaY: number; deltaMode: number; clientWidth: number }
export interface ScrollOverflowInput { scrollLeft: number; scrollWidth: number; clientWidth: number; epsilon?: number }
export interface ScrollOverflowState { canScrollLeft: boolean; canScrollRight: boolean; overflowing: boolean }
export interface ActiveTabRevealInput {
  scrollLeft: number; clientWidth: number; scrollWidth: number; tabLeft: number; tabWidth: number; insetPx?: number;
}

const DEFAULT_EPSILON = 2;
const WHEEL_LINE_PX = 28;
export const DEFAULT_STRIP_INSET_PX = 28;
const ACTIVE_TAB_SELECTOR = '[data-active="true"], [aria-selected="true"], .active, .is-active';

export function computeHorizontalWheelDelta(input: WheelDeltaInput): number {
  const { deltaX, deltaY, deltaMode, clientWidth } = input;
  const raw = Math.abs(deltaX) > Math.abs(deltaY) ? deltaX : deltaY;
  if (!Number.isFinite(raw) || raw === 0) return 0;
  if (deltaMode === 1) return raw * WHEEL_LINE_PX;
  if (deltaMode === 2) return raw * Math.max(120, clientWidth * 0.85);
  return raw;
}

export function computeScrollOverflowState(input: ScrollOverflowInput): ScrollOverflowState {
  const eps = input.epsilon ?? DEFAULT_EPSILON;
  const maxScroll = Math.max(0, input.scrollWidth - input.clientWidth);
  if (maxScroll <= eps) return { canScrollLeft: false, canScrollRight: false, overflowing: false };
  return { canScrollLeft: input.scrollLeft > eps, canScrollRight: input.scrollLeft < maxScroll - eps, overflowing: true };
}

/** Deterministic padded scrollLeft so active tabs always land strictly clear of left/right arrow overlays. */
export function computeActiveTabRevealScrollLeft(input: ActiveTabRevealInput): number {
  const maxScroll = Math.max(0, input.scrollWidth - input.clientWidth);
  if (maxScroll <= 0 || input.clientWidth <= 0) return 0;
  const inset = Math.max(0, Math.min(input.insetPx ?? DEFAULT_STRIP_INSET_PX, Math.floor(input.clientWidth / 4)));
  const tabLeft = input.tabLeft;
  const tabRight = tabLeft + Math.max(0, input.tabWidth);
  const viewLeft = input.scrollLeft + inset;
  const viewRight = input.scrollLeft + input.clientWidth - inset;
  let target = input.scrollLeft;
  if (tabLeft < viewLeft) target = tabLeft - inset;
  else if (tabRight > viewRight) target = tabRight - input.clientWidth + inset;
  return Math.max(0, Math.min(maxScroll, Math.round(target)));
}

function applyWheelToHorizontalElement(el: HTMLElement, ev: WheelEvent): void {
  if (ev.ctrlKey || el.scrollWidth <= el.clientWidth + 1) return;
  const delta = computeHorizontalWheelDelta({ deltaX: ev.deltaX, deltaY: ev.deltaY, deltaMode: ev.deltaMode, clientWidth: el.clientWidth });
  if (delta === 0) return;
  ev.preventDefault();
  el.scrollLeft += delta;
}

/** Imperative non-passive horizontal wheel binder for direct scrollable tab containers. */
export function attachHorizontalWheelElement(el: HTMLElement): () => void {
  const onWheel = (ev: WheelEvent): void => applyWheelToHorizontalElement(el, ev);
  el.addEventListener("wheel", onWheel, { passive: false });
  return () => el.removeEventListener("wheel", onWheel);
}

/** Delegated non-passive horizontal wheel binder for dynamic child strips (e.g. `.dv-tabs-container`). */
export function attachDelegatedHorizontalWheel(container: HTMLElement, stripSelector: string): () => void {
  const onWheel = (ev: WheelEvent): void => {
    const target = ev.target instanceof HTMLElement ? ev.target : null;
    const strip = target?.closest<HTMLElement>(stripSelector);
    if (!strip || !container.contains(strip)) return;
    applyWheelToHorizontalElement(strip, ev);
  };
  container.addEventListener("wheel", onWheel, { passive: false });
  return () => container.removeEventListener("wheel", onWheel);
}

export function useHorizontalWheelStrip<T extends HTMLElement = HTMLDivElement>(
  activeKey: string | null | undefined,
  depsKey?: number | string,
) {
  const ref = useRef<T | null>(null);
  const [overflow, setOverflow] = useState<ScrollOverflowState>({ canScrollLeft: false, canScrollRight: false, overflowing: false });

  const syncOverflow = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const next = computeScrollOverflowState({ scrollLeft: el.scrollLeft, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth });
    setOverflow((prev) =>
      prev.canScrollLeft === next.canScrollLeft && prev.canScrollRight === next.canScrollRight && prev.overflowing === next.overflowing
        ? prev
        : next,
    );
  }, []);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const detachWheel = attachHorizontalWheelElement(el);
    el.addEventListener("scroll", syncOverflow, { passive: true });
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncOverflow) : null;
    ro?.observe(el);
    const mo = typeof MutationObserver !== "undefined" ? new MutationObserver(syncOverflow) : null;
    mo?.observe(el, { childList: true });
    syncOverflow();
    return () => { detachWheel(); el.removeEventListener("scroll", syncOverflow); ro?.disconnect(); mo?.disconnect(); };
  }, [syncOverflow, depsKey]);

  useEffect(() => {
    const el = ref.current;
    if (!el || !activeKey) return;
    const activeEl = el.querySelector<HTMLElement>(ACTIVE_TAB_SELECTOR);
    if (activeEl && el.clientWidth > 0 && el.scrollWidth > el.clientWidth) {
      const elRect = el.getBoundingClientRect();
      const tabRect = activeEl.getBoundingClientRect();
      const nextLeft = computeActiveTabRevealScrollLeft({
        scrollLeft: el.scrollLeft,
        clientWidth: el.clientWidth,
        scrollWidth: el.scrollWidth,
        tabLeft: tabRect.left - elRect.left + el.scrollLeft,
        tabWidth: tabRect.width,
        insetPx: DEFAULT_STRIP_INSET_PX,
      });
      if (nextLeft !== el.scrollLeft) el.scrollLeft = nextLeft;
    }
    syncOverflow();
  }, [activeKey, depsKey, syncOverflow]);

  const scrollByStep = useCallback((dir: -1 | 1) => {
    const el = ref.current;
    if (!el) return;
    const step = Math.max(140, Math.round(el.clientWidth * 0.55));
    if (typeof el.scrollBy === "function") el.scrollBy({ left: dir * step, behavior: "smooth" });
    else el.scrollLeft += dir * step;
  }, []);

  return { ref, ...overflow, scrollByStep };
}
