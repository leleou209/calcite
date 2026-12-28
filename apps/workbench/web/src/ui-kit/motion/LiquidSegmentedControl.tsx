import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

/**
 * Liquid segmented control with leading-edge-stretches-ahead pill indicator.
 * Supports "tray" (raised pill on subtle track) and "underline" (sliding line under text)
 * variants, weight crossfade without layout jump, drag-across-options, ResizeObserver
 * live measurement, keyboard navigation, and optional per-option `testId`.
 */

export type LiquidSegmentOption<T extends string = string> = {
  value: T;
  label?: ReactNode;
  icon?: ReactNode;
  /** Compact trailing count pill */
  count?: number | string;
  /** Small tinted badge after the label */
  badge?: ReactNode;
  disabled?: boolean;
  /** Accessible label for icon-only segments */
  ariaLabel?: string;
  /** With kind="tabs": id of the controlled tabpanel */
  controls?: string;
  /** Passthrough `data-testid` on the option button */
  testId?: string;
};

export type LiquidSegmentedControlProps<T extends string = string> = {
  options: LiquidSegmentOption<T>[];
  /** Controlled active value */
  value?: T;
  /** Initial active value when uncontrolled */
  defaultValue?: T;
  onChange?: (value: T) => void;
  size?: "sm" | "md" | "lg";
  /** "tray": track with raised pill; "underline": text tabs with sliding indicator */
  variant?: "tray" | "underline";
  /** Fill container width with equal columns */
  fullWidth?: boolean;
  /** "radio" (radiogroup) or "tabs" (tablist) */
  kind?: "radio" | "tabs";
  disabled?: boolean;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  className?: string;
  "data-testid"?: string;
};

const formatCount = (c: number | string | undefined) =>
  typeof c === "number" ? (Number.isFinite(c) ? c.toLocaleString("en-US") : null) : c;

export function LiquidSegmentedControl<T extends string = string>({
  options: rawOptions,
  value,
  defaultValue,
  onChange,
  size: sizeProp = "md",
  variant: variantProp = "tray",
  fullWidth = false,
  kind = "radio",
  disabled = false,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledby,
  className,
  "data-testid": testId,
}: LiquidSegmentedControlProps<T>) {
  // Deduplicate by value so every segment keeps stable identity
  const options = useMemo(() => {
    const seen = new Set<string>();
    return (Array.isArray(rawOptions) ? rawOptions : []).filter(
      (o): o is LiquidSegmentOption<T> => {
        if (!o || o.value == null || seen.has(String(o.value))) return false;
        seen.add(String(o.value));
        return true;
      },
    );
  }, [rawOptions]);

  const size = sizeProp === "sm" || sizeProp === "lg" ? sizeProp : "md";
  const variant = variantProp === "underline" ? variantProp : "tray";
  const [inner, setInner] = useState<T | undefined>(
    () => defaultValue ?? options.find((o) => !o.disabled)?.value,
  );
  const current = value !== undefined ? value : inner;

  const rootRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLSpanElement>(null);
  const latestRef = useRef(current);
  latestRef.current = current;
  const glidingRef = useRef(false);
  const glideTimerRef = useRef(0);
  const placedRef = useRef<T | undefined>(undefined);
  const pressRef = useRef<{
    id: number;
    touch: boolean;
    drag: boolean;
    x: number;
    moved: boolean;
  } | null>(null);

  const buttons = () =>
    Array.from(trackRef.current?.querySelectorAll<HTMLElement>(":scope > .calcite-seg__opt") ?? []);
  const activeIndex = options.findIndex((o) => o.value === current);
  const tabbable = activeIndex >= 0 ? activeIndex : options.findIndex((o) => !o.disabled);

  const select = (v: T) => {
    const opt = options.find((o) => o.value === v);
    if (!opt || opt.disabled || disabled || v === latestRef.current) return;
    latestRef.current = v;
    if (value === undefined) setInner(v);
    onChange?.(v);
  };

  const measure = () => {
    const els = buttons();
    if (!els.length || !trackRef.current) return;
    const cs = getComputedStyle(els[0]!);
    const pad = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    const widths = els.map((b) => {
      const innerEl = b.firstElementChild as HTMLElement | null;
      return (innerEl ? innerEl.offsetWidth : b.offsetWidth) + pad;
    });
    if (fullWidth) {
      trackRef.current.style.setProperty("--calcite-seg-min", `${Math.max(...widths)}px`);
      els.forEach((b) => {
        b.style.width = "";
      });
    } else {
      els.forEach((b, i) => {
        b.style.width = `${widths[i]}px`;
      });
    }
  };

  const place = (animate: boolean) => {
    const t = trackRef.current;
    const p = pillRef.current;
    if (!t || !p) return;
    const btn = t.querySelector<HTMLElement>(":scope > .calcite-seg__opt[data-active]");
    if (!btn || !btn.offsetWidth) {
      p.style.opacity = "0";
      return;
    }
    let x = btn.offsetLeft;
    let w = btn.offsetWidth;
    if (variant === "underline") {
      const content = btn.firstElementChild as HTMLElement | null;
      if (content) {
        x += content.offsetLeft;
        w = content.offsetWidth;
      }
    }
    const instant = !p.dataset.ready || (!animate && !glidingRef.current);
    const prev = parseFloat(p.style.left) || 0;
    // The edge facing the target leads ahead while the trailing edge catches up (liquid stretch)
    if (!instant && x !== prev) {
      p.dataset.dir = x > prev ? "right" : "left";
    }
    if (instant) p.style.transition = "none";
    p.style.opacity = "1";
    p.style.left = `${x}px`;
    p.style.right = `${Math.max(0, t.clientWidth - x - w)}px`;
    if (instant) {
      p.dataset.ready = "1";
      void p.offsetWidth;
      p.style.transition = "";
    }
  };

  const updateFades = () => {
    const s = scrollerRef.current;
    if (!s) return;
    const max = s.scrollWidth - s.clientWidth;
    rootRef.current?.toggleAttribute("data-overflow", max > 1);
    s.style.setProperty("--calcite-seg-fade-l", s.scrollLeft > 1 ? "24px" : "0px");
    s.style.setProperty("--calcite-seg-fade-r", s.scrollLeft < max - 1 ? "24px" : "0px");
  };

  const reveal = (smooth: boolean) => {
    const s = scrollerRef.current;
    const t = trackRef.current;
    const btn = t?.querySelector<HTMLElement>(":scope > .calcite-seg__opt[data-active]");
    if (!s || !t || !btn || s.scrollWidth <= s.clientWidth + 1) return;
    const left = t.offsetLeft + btn.offsetLeft - (s.clientWidth - btn.offsetWidth) / 2;
    s.scrollTo({ left: Math.max(0, left), behavior: smooth ? "smooth" : "auto" });
  };

  useLayoutEffect(() => {
    const t = trackRef.current;
    const s = scrollerRef.current;
    if (!t || !s) return;
    const sync = () => {
      measure();
      place(false);
      updateFades();
    };
    sync();
    const ready = requestAnimationFrame(() => rootRef.current?.setAttribute("data-ready", ""));
    let frame = 0;
    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            cancelAnimationFrame(frame);
            frame = requestAnimationFrame(sync);
          })
        : null;
    if (ro) {
      ro.observe(s);
      ro.observe(t);
      t.querySelectorAll(".calcite-seg__opt, .calcite-seg__content").forEach((el) =>
        ro.observe(el),
      );
    }
    return () => {
      ro?.disconnect();
      cancelAnimationFrame(frame);
      cancelAnimationFrame(ready);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options.length, fullWidth, variant, size]);

  useLayoutEffect(() => {
    if (placedRef.current === current) return;
    const first = placedRef.current === undefined;
    placedRef.current = current;
    if (!first) {
      glidingRef.current = true;
      window.clearTimeout(glideTimerRef.current);
      glideTimerRef.current = window.setTimeout(() => {
        glidingRef.current = false;
      }, 440);
    }
    place(!first);
    reveal(!first);
    const t = trackRef.current;
    if (!first && t && t.contains(document.activeElement)) {
      buttons()[activeIndex]?.focus({ preventScroll: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current]);

  useEffect(() => () => window.clearTimeout(glideTimerRef.current), []);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const enabled = options.filter((o) => !o.disabled);
    if (!enabled.length || disabled) return;
    const prevKeys = kind === "radio" ? ["ArrowLeft", "ArrowUp"] : ["ArrowLeft"];
    const nextKeys = kind === "radio" ? ["ArrowRight", "ArrowDown"] : ["ArrowRight"];
    const at = enabled.findIndex((o) => o.value === latestRef.current);
    let target: LiquidSegmentOption<T> | undefined;
    if (prevKeys.includes(e.key)) {
      target = enabled[(at - 1 + enabled.length) % enabled.length];
    } else if (nextKeys.includes(e.key)) {
      target = enabled[(at + 1) % enabled.length];
    } else if (e.key === "Home") {
      target = enabled[0];
    } else if (e.key === "End") {
      target = enabled[enabled.length - 1];
    }
    if (!target) return;
    e.preventDefault();
    select(target.value);
    buttons()[options.indexOf(target)]?.focus();
  };

  const optionAt = (clientX: number) => {
    let best = -1;
    let dist = Infinity;
    buttons().forEach((b, i) => {
      const r = b.getBoundingClientRect();
      const d = clientX < r.left ? r.left - clientX : clientX > r.right ? clientX - r.right : 0;
      if (d < dist) {
        dist = d;
        best = i;
      }
    });
    return options[best];
  };

  const endPress = () => {
    pressRef.current = null;
    rootRef.current?.removeAttribute("data-pressed");
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (disabled || e.button !== 0) return;
    const opt = optionAt(e.clientX);
    if (!opt || opt.disabled) return;
    const touch = e.pointerType === "touch";
    const drag = !touch || opt.value === latestRef.current;
    pressRef.current = { id: e.pointerId, touch, drag, x: e.clientX, moved: false };
    if (drag) rootRef.current?.setAttribute("data-pressed", "");
    if (!touch) {
      select(opt.value);
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch (err) {
        console.debug("[liquid-segmented] setPointerCapture skipped:", err);
      }
    }
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const p = pressRef.current;
    if (!p || p.id !== e.pointerId) return;
    if (!p.moved && Math.abs(e.clientX - p.x) < (p.touch ? 8 : 3)) return;
    p.moved = true;
    if (!p.drag) return;
    const opt = optionAt(e.clientX);
    if (opt && !opt.disabled) select(opt.value);
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const p = pressRef.current;
    if (!p || p.id !== e.pointerId) return;
    if (p.touch && !p.moved) {
      const opt = optionAt(e.clientX);
      if (opt) select(opt.value);
    }
    endPress();
  };

  const isTabs = kind === "tabs";

  return (
    <div
      ref={rootRef}
      className={["calcite-seg", className].filter(Boolean).join(" ")}
      data-size={size}
      data-variant={variant}
      data-full={fullWidth || undefined}
      data-disabled={disabled || undefined}
      data-testid={testId}
    >
      <div ref={scrollerRef} className="calcite-seg__scroller" onScroll={updateFades}>
        <div
          ref={trackRef}
          className="calcite-seg__track"
          role={isTabs ? "tablist" : "radiogroup"}
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledby}
          aria-disabled={disabled || undefined}
          aria-orientation={isTabs ? "horizontal" : undefined}
          onKeyDown={onKeyDown}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={endPress}
          onLostPointerCapture={endPress}
        >
          <span ref={pillRef} className="calcite-seg__pill" aria-hidden="true" />
          {options.map((o, i) => {
            const active = i === activeIndex;
            const label = o.label ?? (o.icon ? null : String(o.value));
            const count = formatCount(o.count);
            return (
              <button
                key={String(o.value)}
                type="button"
                className="calcite-seg__opt"
                role={isTabs ? "tab" : "radio"}
                aria-checked={isTabs ? undefined : active}
                aria-selected={isTabs ? active : undefined}
                aria-controls={isTabs ? o.controls : undefined}
                aria-label={o.ariaLabel}
                data-active={active || undefined}
                data-testid={o.testId}
                disabled={o.disabled || disabled}
                tabIndex={i === tabbable ? 0 : -1}
                onClick={() => select(o.value)}
              >
                <span className="calcite-seg__content">
                  {o.icon && (
                    <span
                      className="calcite-seg__icon"
                      onErrorCapture={(e) => {
                        (e.target as HTMLElement).style.visibility = "hidden";
                      }}
                    >
                      {o.icon}
                    </span>
                  )}
                  {label != null && (
                    <span className="calcite-seg__label" dir="auto">
                      <span className="calcite-seg__text">{label}</span>
                      <span className="calcite-seg__text calcite-seg__text-bold" aria-hidden="true">
                        {label}
                      </span>
                    </span>
                  )}
                  {count != null && count !== "" && (
                    <span key={String(count)} className="calcite-seg__count">
                      {count}
                    </span>
                  )}
                  {o.badge != null && <span className="calcite-seg__badge">{o.badge}</span>}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
