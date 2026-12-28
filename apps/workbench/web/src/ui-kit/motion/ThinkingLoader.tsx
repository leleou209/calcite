import { useEffect, useLayoutEffect, useRef, useState } from "react";

/**
 * Thinking status pill with an 8-ray rotating spinner that morphs into a drawn
 * SVG checkmark when `done` becomes true. Phase labels roll upward with a subtle
 * blur crossfade while the container glides smoothly to the new text width.
 */

export type ThinkingLoaderProps = {
  /** Phase labels to step through sequentially */
  phases?: string[];
  /** Time per phase in ms (minimum 200ms) */
  interval?: number;
  /** Controlled phase index (disables auto-advance timer) */
  phase?: number;
  /** Restart from the first phase after reaching the end */
  loop?: boolean;
  /** Marks work complete: spinner morphs to checkmark and label settles */
  done?: boolean;
  /** Completion label string or formatter receiving elapsed seconds */
  doneLabel?: string | ((seconds: number) => string);
  /** Visual size: sm or md */
  size?: "sm" | "md";
  /** pill: bordered capsule, plain: spinner + text only */
  variant?: "pill" | "plain";
  /** Default label language when phases/doneLabel are omitted */
  locale?: "zh-CN" | "en-US";
  className?: string;
  "data-testid"?: string;
};

const DEFAULT_PHASES_ZH = ["思考中…", "检索上下文…", "整理来源…", "生成回复…"];
const DEFAULT_PHASES_EN = ["Thinking", "Searching context", "Reading sources", "Writing response"];
const RAYS = [0, 1, 2, 3, 4, 5, 6, 7] as const;

/**
 * Formats an elapsed duration in seconds into a concise localized string.
 * Examples:
 * - en-US: `6s`, `1m 15s`, `2h 05m`, `3d 4h`
 * - zh-CN: `6秒`, `1分 15秒`, `2时 05分`, `3天 4时`
 */
export function formatThinkingElapsed(
  seconds: number,
  locale: "zh-CN" | "en-US" = "zh-CN",
): string {
  const s = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  if (locale === "en-US") {
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ${s % 60}s`;
    const h = Math.floor(m / 60);
    return h < 24
      ? `${h}h ${String(m % 60).padStart(2, "0")}m`
      : `${Math.floor(h / 24)}d ${h % 24}h`;
  }
  if (s < 60) return `${s}秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}分 ${s % 60}秒`;
  const h = Math.floor(m / 60);
  return h < 24
    ? `${h}时 ${String(m % 60).padStart(2, "0")}分`
    : `${Math.floor(h / 24)}天 ${h % 24}时`;
}

function isReducedMotionActive(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") return false;
  if (document.documentElement.getAttribute("data-fx-motion") === "reduced") return true;
  return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
}

export function ThinkingLoader({
  phases: phasesProp,
  interval: intervalProp = 2200,
  phase,
  loop = false,
  done = false,
  doneLabel,
  size = "md",
  variant = "pill",
  locale = "zh-CN",
  className,
  "data-testid": testId,
}: ThinkingLoaderProps) {
  const defaultPhases = locale === "en-US" ? DEFAULT_PHASES_EN : DEFAULT_PHASES_ZH;
  const given = Array.isArray(phasesProp) ? phasesProp.map((p) => String(p ?? "")) : [];
  const phases = given.length ? given : defaultPhases;
  const interval =
    Number.isFinite(intervalProp) && intervalProp > 0 ? Math.max(intervalProp, 200) : 2200;

  const [step, setStep] = useState(0);
  const startedAtRef = useRef<number>(Date.now());
  const [seconds, setSeconds] = useState<number | null>(() => (done ? 1 : null));
  const prevDoneRef = useRef<boolean>(done);

  // Sync elapsed capture and reset safely in layout effect (zero render-phase setState)
  useLayoutEffect(() => {
    const wasDone = prevDoneRef.current;
    prevDoneRef.current = done;
    if (done && !wasDone) {
      setSeconds(Math.max(1, Math.round((Date.now() - startedAtRef.current) / 1000)));
    } else if (!done && wasDone) {
      startedAtRef.current = Date.now();
      setSeconds(null);
      setStep(0);
    }
  }, [done]);

  const elapsed = seconds ?? Math.max(1, Math.round((Date.now() - startedAtRef.current) / 1000));

  // Advance through phases on an interval when uncontrolled
  useEffect(() => {
    if (done || (phase !== undefined && Number.isFinite(phase)) || phases.length < 2) return;
    const id = window.setInterval(() => {
      setStep((s) => (s + 1 < phases.length ? s + 1 : loop ? 0 : s));
    }, interval);
    return () => window.clearInterval(id);
  }, [done, phase, phases.length, interval, loop]);

  const wanted = phase !== undefined && Number.isFinite(phase) ? Math.floor(phase) : step;
  const index = Math.min(Math.max(wanted, 0), Math.max(phases.length - 1, 0));
  const resolvedDoneLabel =
    doneLabel !== undefined
      ? typeof doneLabel === "function"
        ? doneLabel(elapsed)
        : doneLabel
      : locale === "en-US"
        ? `Thought for ${formatThinkingElapsed(elapsed, "en-US")}`
        : `已思考 ${formatThinkingElapsed(elapsed, "zh-CN")}`;
  const label = String((done ? resolvedDoneLabel : phases[index]) ?? "");

  // Track incoming/outgoing label crossfade in layout effect (React 18 StrictMode clean)
  const [shown, setShown] = useState({ key: 0, text: label });
  const [leaving, setLeaving] = useState<{ key: number; text: string } | null>(null);
  const shownRef = useRef(shown);
  shownRef.current = shown;

  useLayoutEffect(() => {
    if (label === shownRef.current.text) return;
    const prev = shownRef.current;
    if (isReducedMotionActive()) {
      setLeaving(null);
    } else {
      setLeaving(prev);
    }
    const next = { key: prev.key + 1, text: label };
    shownRef.current = next;
    setShown(next);
  }, [label]);

  useEffect(() => {
    if (!leaving) return;
    const id = window.setTimeout(() => setLeaving(null), 450);
    return () => window.clearTimeout(id);
  }, [leaving]);

  const rootRef = useRef<HTMLSpanElement>(null);
  const boxRef = useRef<HTMLSpanElement>(null);
  const currentRef = useRef<HTMLSpanElement>(null);
  const measuredRef = useRef(false);
  // Already complete at mount: skip measurement/ResizeObserver for zero history-list cost
  const doneAtMountRef = useRef(done);
  const still = doneAtMountRef.current && done && shown.key === 0;

  const fitRef = useRef(() => {});
  fitRef.current = () => {
    const r = rootRef.current;
    const b = boxRef.current;
    const c = currentRef.current;
    if (!r || !b || !c) return;
    const full = c.scrollWidth + 1;
    const parent = r.parentElement;
    const prevWidth = b.style.width;
    const prevTransition = b.style.transition;
    b.style.transition = "none";
    b.style.width = `${full}px`;
    const pad = parent ? getComputedStyle(parent) : null;
    const inner =
      parent && pad
        ? parent.clientWidth - parseFloat(pad.paddingLeft) - parseFloat(pad.paddingRight)
        : 0;
    const room = parent ? Math.floor(inner - (r.offsetWidth - b.offsetWidth)) : full;
    b.style.width = prevWidth;
    void b.getBoundingClientRect();
    b.style.transition = prevTransition;
    const cut = room > 0 && full > room;
    r.toggleAttribute("data-cut", cut);
    b.style.width = `${cut ? room : full}px`;
  };

  useLayoutEffect(() => {
    const b = boxRef.current;
    if (!b || still) return;
    if (!measuredRef.current) b.style.transition = "none";
    fitRef.current();
    if (!measuredRef.current) {
      void b.getBoundingClientRect();
      b.style.transition = "";
      measuredRef.current = true;
    }
  }, [shown.key, still]);

  useEffect(() => {
    const parent = rootRef.current?.parentElement;
    if (still || !parent || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => fitRef.current());
    ro.observe(parent);
    return () => ro.disconnect();
  }, [still]);

  return (
    <span
      ref={rootRef}
      className={["calcite-tl", className].filter(Boolean).join(" ")}
      data-size={size}
      data-variant={variant}
      data-done={done || undefined}
      data-still={still || undefined}
      data-testid={testId}
      role="status"
      aria-live="polite"
    >
      <span className="calcite-tl__icon" aria-hidden="true">
        <svg className="calcite-tl__spinner" viewBox="0 0 16 16">
          {RAYS.map((i) => (
            <line
              key={i}
              x1="8"
              y1="1.75"
              x2="8"
              y2="4.75"
              transform={`rotate(${i * 45} 8 8)`}
              style={{ animationDelay: `${(i - 8) * 100}ms` }}
            />
          ))}
        </svg>
        <svg className="calcite-tl__check" viewBox="0 0 16 16">
          <path d="M3.5 8.4 6.6 11.3 12.5 4.9" pathLength={1} />
        </svg>
      </span>

      <span ref={boxRef} className="calcite-tl__text">
        {leaving && (
          <span
            key={leaving.key}
            className="calcite-tl__label calcite-tl__label--out"
            aria-hidden="true"
            dir="auto"
            onAnimationEnd={() => setLeaving(null)}
          >
            {leaving.text}
          </span>
        )}
        <span
          key={shown.key}
          ref={currentRef}
          className={[
            "calcite-tl__label",
            shown.key > 0 && "calcite-tl__label--in",
            !done && "calcite-tl__shine",
          ]
            .filter(Boolean)
            .join(" ")}
          data-text={shown.text}
          title={shown.text}
          dir="auto"
        >
          {shown.text}
        </span>
      </span>
    </span>
  );
}
