/**
 * Prefab Factory 2.0 · 零依赖 C1 速度连续相机插值器（Ola.js 三次 Hermite 数学）。
 *
 * 特性：
 * - 对 `{ zoom, x, y }` 执行 180ms 三次 Hermite 速度连续插值，中途改目标绝无折线顿挫；
 * - 遵守 `prefers-reduced-motion: reduce` 与 `[data-fx-motion="reduced"]`，低动效下同帧瞬切；
 * - 提供 `jumpTo` 供手动拖拽/滚轮 0ms 直通并立刻中断活跃补间。
 */
export interface OlaCameraState {
  readonly zoom: number;
  readonly x: number;
  readonly y: number;
}

export interface OlaCameraAnimator {
  readonly animateTo: (target: Partial<OlaCameraState>, durationMs?: number) => void;
  readonly jumpTo: (state: Partial<OlaCameraState>) => void;
  readonly cancel: () => void;
  readonly getCurrent: () => OlaCameraState;
  readonly isAnimating: () => boolean;
}

interface ScalarChannel {
  value: number;
  from: number;
  to: number;
  v0: number;
  velocity: number;
  startTime: number;
  duration: number;
}

const DEFAULT_DURATION_MS = 180;

export function isReducedMotion(): boolean {
  if (typeof document !== "undefined" && document.documentElement?.dataset?.fxMotion === "reduced") {
    return true;
  }
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }
  return false;
}

function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function makeChannel(initial: number): ScalarChannel {
  return {
    value: initial,
    from: initial,
    to: initial,
    v0: 0,
    velocity: 0,
    startTime: 0,
    duration: 0,
  };
}

/** 三次 Hermite 采样（末端目标速度 v1 = 0），返回该通道是否仍在运动。 */
function sampleChannel(ch: ScalarChannel, now: number): boolean {
  if (ch.duration <= 0) {
    ch.value = ch.to;
    ch.velocity = 0;
    return false;
  }
  const elapsed = now - ch.startTime;
  if (elapsed >= ch.duration) {
    ch.value = ch.to;
    ch.from = ch.to;
    ch.v0 = 0;
    ch.velocity = 0;
    ch.duration = 0;
    return false;
  }
  const u = Math.max(0, elapsed / ch.duration);
  const u2 = u * u;
  const u3 = u2 * u;
  const m0 = ch.v0 * ch.duration;
  const h00 = 2 * u3 - 3 * u2 + 1;
  const h10 = u3 - 2 * u2 + u;
  const h01 = -2 * u3 + 3 * u2;
  ch.value = h00 * ch.from + h10 * m0 + h01 * ch.to;
  const dpDu = 6 * u * (1 - u) * (ch.to - ch.from) + (3 * u2 - 4 * u + 1) * m0;
  ch.velocity = dpDu / ch.duration;
  return true;
}

function retargetChannel(ch: ScalarChannel, nextTo: number, now: number, durationMs: number): void {
  sampleChannel(ch, now);
  ch.from = ch.value;
  ch.to = nextTo;
  ch.v0 = ch.velocity;
  ch.startTime = now;
  ch.duration = Math.abs(ch.to - ch.from) < 1e-4 && Math.abs(ch.v0) < 1e-4 ? 0 : durationMs;
  if (ch.duration === 0) {
    ch.value = nextTo;
    ch.velocity = 0;
  }
}

export function createOlaCameraAnimator(
  onFrame: (state: OlaCameraState) => void,
  initial?: Partial<OlaCameraState>,
): OlaCameraAnimator {
  const chZoom = makeChannel(initial?.zoom ?? 1);
  const chX = makeChannel(initial?.x ?? 0);
  const chY = makeChannel(initial?.y ?? 0);
  let rafId: number | null = null;

  const currentSnapshot = (): OlaCameraState => ({
    zoom: chZoom.value,
    x: chX.value,
    y: chY.value,
  });

  const stopRaf = () => {
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
    }
    rafId = null;
  };

  const tick = () => {
    rafId = null;
    const now = nowMs();
    const a = sampleChannel(chZoom, now);
    const b = sampleChannel(chX, now);
    const c = sampleChannel(chY, now);
    onFrame(currentSnapshot());
    if (a || b || c) {
      rafId = requestAnimationFrame(tick);
    }
  };

  const jumpTo = (state: Partial<OlaCameraState>) => {
    stopRaf();
    if (typeof state.zoom === "number" && Number.isFinite(state.zoom)) {
      chZoom.value = state.zoom;
      chZoom.from = state.zoom;
      chZoom.to = state.zoom;
      chZoom.v0 = 0;
      chZoom.velocity = 0;
      chZoom.duration = 0;
    }
    if (typeof state.x === "number" && Number.isFinite(state.x)) {
      chX.value = state.x;
      chX.from = state.x;
      chX.to = state.x;
      chX.v0 = 0;
      chX.velocity = 0;
      chX.duration = 0;
    }
    if (typeof state.y === "number" && Number.isFinite(state.y)) {
      chY.value = state.y;
      chY.from = state.y;
      chY.to = state.y;
      chY.v0 = 0;
      chY.velocity = 0;
      chY.duration = 0;
    }
    onFrame(currentSnapshot());
  };

  const animateTo = (target: Partial<OlaCameraState>, durationMs = DEFAULT_DURATION_MS) => {
    if (durationMs <= 0 || isReducedMotion() || typeof requestAnimationFrame !== "function") {
      jumpTo(target);
      return;
    }
    const now = nowMs();
    if (typeof target.zoom === "number" && Number.isFinite(target.zoom)) {
      retargetChannel(chZoom, target.zoom, now, durationMs);
    }
    if (typeof target.x === "number" && Number.isFinite(target.x)) {
      retargetChannel(chX, target.x, now, durationMs);
    }
    if (typeof target.y === "number" && Number.isFinite(target.y)) {
      retargetChannel(chY, target.y, now, durationMs);
    }
    if (chZoom.duration === 0 && chX.duration === 0 && chY.duration === 0) {
      stopRaf();
      onFrame(currentSnapshot());
      return;
    }
    if (rafId === null) {
      rafId = requestAnimationFrame(tick);
    }
  };

  const cancel = () => {
    stopRaf();
    chZoom.v0 = 0;
    chZoom.velocity = 0;
    chZoom.duration = 0;
    chX.v0 = 0;
    chX.velocity = 0;
    chX.duration = 0;
    chY.v0 = 0;
    chY.velocity = 0;
    chY.duration = 0;
  };

  return {
    animateTo,
    jumpTo,
    cancel,
    getCurrent: currentSnapshot,
    isAnimating: () => rafId !== null,
  };
}
