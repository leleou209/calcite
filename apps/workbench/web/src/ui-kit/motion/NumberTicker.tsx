import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

/**
 * Odometer-style rolling number ticker.
 * Each digit is a vertical column (0-9 plus trailing 0 for seamless wrap) that rolls
 * upward when the value increases and downward when it decreases. Non-digit characters
 * (currency signs, separators, decimals, prefix, suffix) stay steady in place.
 *
 * Respects both `prefers-reduced-motion: reduce` and `[data-fx-motion="reduced"]`,
 * and scales animation duration by `--fx-motion-scale`.
 */

export type NumberTickerPart =
  | { key: string; digit: number }
  | { key: string; char: string };

export type NumberTickerProps = {
  /** Numeric value to display */
  value: number;
  /** Intl.NumberFormat options, e.g. `{ maximumFractionDigits: 1 }` */
  format?: Intl.NumberFormatOptions;
  /** BCP 47 locale string, e.g. "zh-CN" or "en-US" */
  locale?: string;
  /** Static text rendered before the formatted number, e.g. "$" */
  prefix?: string;
  /** Static text rendered after the formatted number, e.g. "ms" or "%" */
  suffix?: string;
  /** Roll duration in ms (scaled by `--fx-motion-scale`) */
  duration?: number;
  /** Delay before initial count-in in ms */
  delay?: number;
  /** Whether to roll from zero on initial mount (default: false) */
  animateOnMount?: boolean;
  className?: string;
  "data-testid"?: string;
};

const DIGIT_STACK = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 0] as const;

const mod10 = (n: number) => ((n % 10) + 10) % 10;
const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);

/**
 * Formats a numeric value using `Intl.NumberFormat`.
 * Returns an en-dash when `value` is not finite (`NaN`, `Infinity`).
 */
export function formatTickerText(
  value: number,
  locale?: string,
  format?: Intl.NumberFormatOptions,
): string {
  if (!Number.isFinite(value)) return "–";
  return new Intl.NumberFormat(locale, format).format(value);
}

/**
 * Splits a formatted number string into parts keyed from the right so the ones
 * column keeps its identity when the integer length changes (e.g. "999" -> "1,000").
 */
export function splitTickerParts(text: string): NumberTickerPart[] {
  const chars = Array.from(text);
  const parts: NumberTickerPart[] = [];
  let d = 0;
  let s = 0;
  for (let i = chars.length - 1; i >= 0; i--) {
    const c = chars[i]!;
    if (c >= "0" && c <= "9") {
      parts.unshift({ key: `d${d++}`, digit: c.charCodeAt(0) - 48 });
    } else {
      parts.unshift({ key: `s${s++}`, char: c });
    }
  }
  return parts;
}

function isMotionReduced(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") return true;
  if (document.documentElement?.dataset?.fxMotion === "reduced") return true;
  return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
}

function readMotionScale(): number {
  if (typeof window === "undefined" || typeof document === "undefined") return 1;
  const raw = getComputedStyle(document.documentElement).getPropertyValue("--fx-motion-scale");
  const parsed = parseFloat(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return 1;
  return parsed;
}

function placeStack(el: HTMLElement, pos: number): void {
  el.style.transform = `translate3d(0, ${(-mod10(pos) / 11) * 100}%, 0)`;
}

type RollState = { pos: number; from: number; to: number };

export function NumberTicker({
  value,
  format,
  locale,
  prefix,
  suffix,
  duration = 420,
  delay = 0,
  animateOnMount = false,
  className,
  "data-testid": testId,
}: NumberTickerProps) {
  const fmtKey = JSON.stringify(format ?? {});
  const text = useMemo(
    () => formatTickerText(value, locale, format),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [value, locale, fmtKey],
  );
  const parts = useMemo(() => splitTickerParts(text), [text]);
  const fullLabel = `${prefix ?? ""}${text}${suffix ?? ""}`;

  const rootRef = useRef<HTMLSpanElement>(null);
  const rollsRef = useRef(new Map<string, RollState>());
  const stacksRef = useRef(new Map<string, HTMLElement>());
  const prevValueRef = useRef(animateOnMount ? 0 : value);
  const upRef = useRef(true);
  const mountedRef = useRef(false);
  const firstRunRef = useRef(true);
  const enteringRef = useRef(new Set<string>());
  const seenRef = useRef(new Set<string>());
  const [started, setStarted] = useState(!animateOnMount);
  const [rolling, setRolling] = useState(false);

  // Start rolling once visible (with immediate viewport / rAF fallback so IO never stalls)
  useEffect(() => {
    mountedRef.current = true;
    if (!animateOnMount) {
      setStarted(true);
      return;
    }
    const el = rootRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setStarted(true);
      return;
    }
    let timer = 0;
    let fallbackRaf = 0;
    let settled = false;
    const triggerStart = () => {
      if (settled) return;
      settled = true;
      io.disconnect();
      if (delay > 0) {
        timer = window.setTimeout(() => setStarted(true), delay);
      } else {
        setStarted(true);
      }
    };
    const io = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        triggerStart();
      },
      { threshold: 0.1 },
    );
    io.observe(el);
    fallbackRaf = requestAnimationFrame(() => {
      const rect = el.getBoundingClientRect();
      const vw = window.innerWidth || document.documentElement.clientWidth || 0;
      const vh = window.innerHeight || document.documentElement.clientHeight || 0;
      if (rect.width > 0 && rect.height > 0 && rect.bottom >= 0 && rect.top <= vh && rect.right >= 0 && rect.left <= vw) {
        triggerStart();
      }
    });
    return () => {
      settled = true;
      io.disconnect();
      if (timer) window.clearTimeout(timer);
      if (fallbackRaf) cancelAnimationFrame(fallbackRaf);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Roll every digit column to its target position, then unmount the 11-cell reel immediately
  useLayoutEffect(() => {
    const keysNow = new Set(
      parts.filter((p): p is { key: string; digit: number } => "digit" in p).map((p) => p.key),
    );
    if (mountedRef.current) {
      for (const k of keysNow) {
        if (!seenRef.current.has(k)) enteringRef.current.add(k);
      }
      for (const k of enteringRef.current) {
        if (!keysNow.has(k)) enteringRef.current.delete(k);
      }
    }
    seenRef.current = keysNow;

    if (!started) return;
    const prevValue = prevValueRef.current;
    if (value !== prevValue) {
      upRef.current = value > prevValue;
    }
    prevValueRef.current = value;

    const isFirst = firstRunRef.current;
    const snapInitial = isFirst && !animateOnMount;
    firstRunRef.current = false;

    const reduce = isMotionReduced();
    const scale = readMotionScale();
    const baseDuration = isFirst && animateOnMount ? Math.min(duration, 380) : duration;
    const effectiveDuration = Math.max(0, baseDuration * scale);
    const instant = reduce || snapInitial || effectiveDuration <= 0 || (!isFirst && value === prevValue);

    const keys = new Set<string>();
    let hasDelta = false;
    for (const p of parts) {
      if (!("digit" in p)) continue;
      keys.add(p.key);
      const existing = rollsRef.current.get(p.key);
      if (instant && (!existing || snapInitial)) {
        rollsRef.current.set(p.key, { pos: p.digit, from: p.digit, to: p.digit });
        continue;
      }
      const r = existing ?? { pos: 0, from: 0, to: 0 };
      const delta = upRef.current ? mod10(p.digit - r.pos) : -mod10(r.pos - p.digit);
      r.from = r.pos;
      r.to = r.pos + delta;
      if (Math.abs(delta) > 1e-4) hasDelta = true;
      if (instant) {
        r.pos = r.from = r.to;
      }
      rollsRef.current.set(p.key, r);
    }
    for (const k of rollsRef.current.keys()) {
      if (!keys.has(k)) rollsRef.current.delete(k);
    }

    const apply = () => {
      for (const [k, r] of rollsRef.current) {
        const el = stacksRef.current.get(k);
        if (el) placeStack(el, r.pos);
      }
    };

    if (instant || !hasDelta) {
      for (const r of rollsRef.current.values()) {
        r.pos = r.from = r.to;
      }
      apply();
      enteringRef.current.clear();
      setRolling(false);
      return;
    }

    setRolling(true);
    let raf = 0;
    let cancelled = false;
    const t0 = performance.now();
    const tick = (now: number) => {
      if (cancelled) return;
      const t = Math.min(1, (now - t0) / effectiveDuration);
      const e = easeOutCubic(t);
      for (const r of rollsRef.current.values()) {
        r.pos = r.from + (r.to - r.from) * e;
      }
      apply();
      if (t < 1) {
        raf = requestAnimationFrame(tick);
      } else {
        for (const r of rollsRef.current.values()) {
          r.pos = r.from = r.to;
        }
        enteringRef.current.clear();
        setRolling(false);
      }
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
    };
  }, [parts, started, value, duration, animateOnMount]);

  return (
    <span
      ref={rootRef}
      className={["calcite-nt", className].filter(Boolean).join(" ")}
      aria-live="polite"
      data-testid={testId}
    >
      {!rolling ? (
        <span className="calcite-nt__settled">
          {prefix != null && prefix !== "" && (
            <span className="calcite-nt__static calcite-nt__affix">{prefix}</span>
          )}
          <span className="calcite-nt__value">{text}</span>
          {suffix != null && suffix !== "" && (
            <span className="calcite-nt__static calcite-nt__affix">{suffix}</span>
          )}
        </span>
      ) : (
        <>
          <span className="calcite-nt__sr">{fullLabel}</span>
          <span className="calcite-nt__track" aria-hidden="true">
            {prefix != null && prefix !== "" && (
              <span className="calcite-nt__static calcite-nt__affix">{prefix}</span>
            )}
            {parts.map((p) =>
              "digit" in p ? (
                <span
                  key={p.key}
                  className="calcite-nt__col"
                  data-enter={enteringRef.current.has(p.key) || undefined}
                >
                  <span
                    className="calcite-nt__stack"
                    ref={(el) => {
                      if (!el) {
                        stacksRef.current.delete(p.key);
                        return;
                      }
                      stacksRef.current.set(p.key, el);
                      const currentPos =
                        rollsRef.current.get(p.key)?.pos ?? (animateOnMount ? 0 : p.digit);
                      placeStack(el, currentPos);
                    }}
                  >
                    {DIGIT_STACK.map((n, i) => (
                      <span key={i} className="calcite-nt__cell">
                        {n}
                      </span>
                    ))}
                  </span>
                </span>
              ) : (
                <span key={p.key} className="calcite-nt__static">
                  {p.char}
                </span>
              ),
            )}
            {suffix != null && suffix !== "" && (
              <span className="calcite-nt__static calcite-nt__affix">{suffix}</span>
            )}
          </span>
        </>
      )}
    </span>
  );
}
