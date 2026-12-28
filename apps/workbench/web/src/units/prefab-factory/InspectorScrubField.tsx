import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
} from "react";
import { UiIcon } from "../../components/icons.tsx";
import { isReducedMotion } from "./ola-camera.ts";

export interface InspectorScrubFieldProps {
  readonly label?: string;
  readonly value: number;
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly unit?: string;
  readonly disabled?: boolean;
  readonly testId?: string;
  readonly ariaLabel?: string;
  readonly title?: string;
  readonly onChange: (next: number) => void;
}

export interface InspectorSwitchProps {
  readonly checked: boolean;
  readonly label?: string;
  readonly disabled?: boolean;
  readonly testId?: string;
  readonly title?: string;
  readonly onCheckedChange: (next: boolean) => void;
}

function decimalsForStep(step: number): number {
  if (!Number.isFinite(step) || step <= 0) return 0;
  const text = String(step);
  if (text.includes("e-")) {
    const exp = Number(text.split("e-")[1]);
    return Number.isFinite(exp) ? Math.min(6, Math.max(0, exp)) : 0;
  }
  const dot = text.indexOf(".");
  return dot >= 0 ? Math.min(6, text.length - dot - 1) : 0;
}

function clampNumeric(value: number, min?: number, max?: number): number {
  let out = value;
  if (typeof min === "number" && Number.isFinite(min)) out = Math.max(min, out);
  if (typeof max === "number" && Number.isFinite(max)) out = Math.min(max, out);
  return out;
}

function quantizeNumeric(value: number, step: number, min?: number, max?: number): number {
  const clamped = clampNumeric(value, min, max);
  if (!Number.isFinite(step) || step <= 0) return clamped === 0 ? 0 : clamped;
  const anchor = typeof min === "number" && Number.isFinite(min) ? min : 0;
  const snapped = anchor + Math.round((clamped - anchor) / step) * step;
  const bounded = clampNumeric(snapped, min, max);
  const precision = decimalsForStep(step);
  const rounded = Number(bounded.toFixed(precision));
  return Object.is(rounded, -0) ? 0 : rounded;
}

function formatReadout(value: number, step: number): string {
  if (!Number.isFinite(value)) return "0";
  const precision = decimalsForStep(step);
  if (precision === 0) {
    const rounded = Math.round(value * 1000) / 1000;
    return String(Object.is(rounded, -0) ? 0 : rounded);
  }
  const rounded = Number(value.toFixed(Math.min(6, precision + 1)));
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

/**
 * Blender + AffectUI compact numeric scrub field:
 * - Horizontal pointer drag with pointer capture (Shift = 0.1x fine scrub)
 * - Click (<3px movement) enters inline numeric edit with IME guard
 * - Compact left/right steppers with 400ms -> 120ms -> 40ms long-press acceleration
 * - 180ms WAAPI directional micro-roll on stepper ticks (reduced-motion guarded)
 */
export function InspectorScrubField({
  label,
  value,
  min,
  max,
  step = 1,
  unit,
  disabled = false,
  testId,
  ariaLabel,
  title,
  onChange,
}: InspectorScrubFieldProps): ReactElement {
  const safeStep = Number.isFinite(step) && step > 0 ? step : 1;
  const safeValue = Number.isFinite(value) ? value : (typeof min === "number" && Number.isFinite(min) ? min : 0);
  const isBounded =
    typeof min === "number" && typeof max === "number" && Number.isFinite(min) && Number.isFinite(max) && max > min;
  const pct = isBounded ? Math.max(0, Math.min(100, ((safeValue - min) / (max - min)) * 100)) : null;

  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState("");
  const [scrubbing, setScrubbing] = useState(false);

  const bodyRef = useRef<HTMLDivElement | null>(null);
  const valueRef = useRef<HTMLSpanElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const latestValueRef = useRef(safeValue);
  latestValueRef.current = safeValue;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const composingRef = useRef(false);
  const editCancelledRef = useRef(false);
  const holdTimerRef = useRef<number | null>(null);
  const scrubRef = useRef<{
    pointerId: number;
    startX: number;
    lastX: number;
    rawValue: number;
    moved: boolean;
    baseUnitsPerPx: number;
  } | null>(null);

  const stopHoldTimer = useCallback(() => {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => stopHoldTimer(), [stopHoldTimer]);

  useEffect(() => {
    if (!editing) return;
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [editing]);

  const animateMicroRoll = useCallback((dir: -1 | 1) => {
    if (isReducedMotion()) return;
    const el = valueRef.current;
    if (!el || typeof el.animate !== "function") return;
    const offset = dir > 0 ? 4 : -4;
    el.animate(
      [
        { transform: `translateY(${offset}px)`, opacity: 0.45 },
        { transform: "translateY(0px)", opacity: 1 },
      ],
      { duration: 180, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
    );
  }, []);

  const emitStep = useCallback(
    (dir: -1 | 1, animate: boolean) => {
      const next = quantizeNumeric(latestValueRef.current + dir * safeStep, safeStep, min, max);
      if (next === latestValueRef.current) return false;
      latestValueRef.current = next;
      onChangeRef.current(next);
      if (animate) animateMicroRoll(dir);
      return true;
    },
    [safeStep, min, max, animateMicroRoll],
  );

  const startStepperHold = useCallback(
    (dir: -1 | 1, e: ReactPointerEvent<HTMLButtonElement>) => {
      if (disabled || e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      stopHoldTimer();
      emitStep(dir, true);

      let ticks = 0;
      const schedule = (delayMs: number) => {
        holdTimerRef.current = window.setTimeout(() => {
          holdTimerRef.current = null;
          const changed = emitStep(dir, ticks < 2);
          if (!changed) return;
          ticks += 1;
          schedule(ticks < 6 ? 120 : 40);
        }, delayMs);
      };
      schedule(400);

      const stopOnWindow = () => {
        stopHoldTimer();
        window.removeEventListener("pointerup", stopOnWindow);
        window.removeEventListener("pointercancel", stopOnWindow);
        window.removeEventListener("blur", stopOnWindow);
      };
      window.addEventListener("pointerup", stopOnWindow);
      window.addEventListener("pointercancel", stopOnWindow);
      window.addEventListener("blur", stopOnWindow);
    },
    [disabled, stopHoldTimer, emitStep],
  );

  const enterInlineEdit = useCallback(() => {
    if (disabled) return;
    editCancelledRef.current = false;
    composingRef.current = false;
    setEditText(formatReadout(latestValueRef.current, safeStep));
    setEditing(true);
  }, [disabled, safeStep]);

  const commitInlineEdit = useCallback(() => {
    if (editCancelledRef.current) {
      editCancelledRef.current = false;
      setEditing(false);
      return;
    }
    const trimmed = editText.trim();
    if (trimmed.length > 0) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed)) {
        const clamped = clampNumeric(parsed, min, max);
        const normalized = Object.is(clamped, -0) ? 0 : clamped;
        if (normalized !== latestValueRef.current) {
          latestValueRef.current = normalized;
          onChangeRef.current(normalized);
        }
      }
    }
    setEditing(false);
  }, [editText, min, max]);

  const cancelInlineEdit = useCallback(() => {
    editCancelledRef.current = true;
    setEditing(false);
  }, []);

  const handleBodyPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (disabled || editing || e.button !== 0) return;
    e.preventDefault();
    const width = bodyRef.current?.getBoundingClientRect().width ?? 140;
    const baseUnitsPerPx = isBounded
      ? Math.max(safeStep / 12, (max - min) / Math.max(140, width))
      : safeStep / 4;
    scrubRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      lastX: e.clientX,
      rawValue: latestValueRef.current,
      moved: false,
      baseUnitsPerPx,
    };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      if (scrubRef.current) scrubRef.current.pointerId = e.pointerId;
    }
  };

  const handleBodyPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const st = scrubRef.current;
    if (!st || st.pointerId !== e.pointerId) return;
    if (!st.moved && Math.abs(e.clientX - st.startX) < 3) return;
    if (!st.moved) {
      st.moved = true;
      st.lastX = e.clientX;
      setScrubbing(true);
      return;
    }
    const dx = e.clientX - st.lastX;
    st.lastX = e.clientX;
    if (dx === 0) return;
    const fine = e.shiftKey;
    const rate = st.baseUnitsPerPx * (fine ? 0.1 : 1);
    st.rawValue = clampNumeric(st.rawValue + dx * rate, min, max);
    const snapStep = fine && safeStep < 1 ? safeStep * 0.1 : safeStep;
    const next = quantizeNumeric(st.rawValue, snapStep, min, max);
    if (next !== latestValueRef.current) {
      latestValueRef.current = next;
      onChangeRef.current(next);
    }
  };

  const finishScrub = (e: ReactPointerEvent<HTMLDivElement>, allowEditOnClick: boolean) => {
    const st = scrubRef.current;
    if (!st || st.pointerId !== e.pointerId) return;
    const wasMoved = st.moved;
    scrubRef.current = null;
    setScrubbing(false);
    try {
      if (typeof e.currentTarget.hasPointerCapture === "function" && e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      scrubRef.current = null;
    }
    if (allowEditOnClick && !wasMoved) {
      enterInlineEdit();
    }
  };

  const handleBodyKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (disabled || editing) return;
    if (e.key === "ArrowRight" || e.key === "ArrowUp") {
      e.preventDefault();
      emitStep(1, true);
    } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
      e.preventDefault();
      emitStep(-1, true);
    } else if (e.key === "Enter" || e.key === "F2") {
      e.preventDefault();
      enterInlineEdit();
    }
  };

  const handleInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") {
      e.preventDefault();
      commitInlineEdit();
    } else if (e.key === "Escape") {
      e.preventDefault();
      cancelInlineEdit();
    }
  };

  const atMin = typeof min === "number" && Number.isFinite(min) && safeValue <= min;
  const atMax = typeof max === "number" && Number.isFinite(max) && safeValue >= max;
  const formatted = formatReadout(safeValue, safeStep);
  const accessibleLabel = ariaLabel ?? label;
  const rootStyle = pct !== null ? ({ "--pf-scrub-pct": `${pct.toFixed(2)}%` } as CSSProperties) : undefined;

  return (
    <div
      className={`pf-scrub-field${disabled ? " is-disabled" : ""}${scrubbing ? " is-dragging is-scrubbing" : ""}${editing ? " is-editing" : ""}`}
      style={rootStyle}
      data-testid={testId}
      data-scrubbing={scrubbing ? "true" : undefined}
      data-editing={editing ? "true" : undefined}
      title={title}
    >
      {pct !== null && (
        <span className="pf-scrub-fill" aria-hidden="true" style={{ width: `${pct.toFixed(2)}%` }} />
      )}

      <button
        type="button"
        className="pf-scrub-step is-dec"
        tabIndex={-1}
        disabled={disabled || atMin}
        aria-label={accessibleLabel ? `${accessibleLabel} -` : "Decrease"}
        onPointerDown={(e) => startStepperHold(-1, e)}
        onPointerUp={stopHoldTimer}
        onPointerCancel={stopHoldTimer}
        onPointerLeave={stopHoldTimer}
        onClick={(e) => {
          if (e.detail === 0 && !disabled && !atMin) emitStep(-1, true);
        }}
      >
        <UiIcon name="chevron-left" size={10} />
      </button>

      {editing ? (
        <div
          className="pf-scrub-body is-editing"
          style={{ flex: "1 1 auto", minWidth: 0, display: "flex", alignItems: "center", justifyContent: label ? "space-between" : "center", gap: 4, height: "100%" }}
        >
          {label ? <span className="pf-scrub-label">{label}</span> : null}
          <input
            ref={inputRef}
            type="text"
            inputMode="decimal"
            className="pf-scrub-input"
            aria-label={accessibleLabel}
            value={editText}
            onChange={(e) => setEditText(e.target.value)}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onKeyDown={handleInputKeyDown}
            onBlur={commitInlineEdit}
          />
          {unit ? <span className="pf-scrub-unit">{unit}</span> : null}
        </div>
      ) : (
        <div
          ref={bodyRef}
          className="pf-scrub-body"
          style={{ flex: "1 1 auto", minWidth: 0, display: "flex", alignItems: "center", justifyContent: label ? "space-between" : "center", gap: 4, height: "100%" }}
          role="spinbutton"
          tabIndex={disabled ? -1 : 0}
          aria-label={accessibleLabel}
          aria-valuemin={typeof min === "number" && Number.isFinite(min) ? min : undefined}
          aria-valuemax={typeof max === "number" && Number.isFinite(max) ? max : undefined}
          aria-valuenow={safeValue}
          aria-valuetext={unit ? `${formatted}${unit}` : formatted}
          aria-disabled={disabled || undefined}
          onPointerDown={handleBodyPointerDown}
          onPointerMove={handleBodyPointerMove}
          onPointerUp={(e) => finishScrub(e, true)}
          onPointerCancel={(e) => finishScrub(e, false)}
          onLostPointerCapture={(e) => finishScrub(e, false)}
          onKeyDown={handleBodyKeyDown}
        >
          {label ? <span className="pf-scrub-label">{label}</span> : null}
          <span className="pf-scrub-val" style={{ display: "inline-flex", alignItems: "baseline" }}>
            <span ref={valueRef}>{formatted}</span>
            {unit ? <span className="pf-scrub-unit">{unit}</span> : null}
          </span>
        </div>
      )}

      <button
        type="button"
        className="pf-scrub-step is-inc"
        tabIndex={-1}
        disabled={disabled || atMax}
        aria-label={accessibleLabel ? `${accessibleLabel} +` : "Increase"}
        onPointerDown={(e) => startStepperHold(1, e)}
        onPointerUp={stopHoldTimer}
        onPointerCancel={stopHoldTimer}
        onPointerLeave={stopHoldTimer}
        onClick={(e) => {
          if (e.detail === 0 && !disabled && !atMax) emitStep(1, true);
        }}
      >
        <UiIcon name="chevron-right" size={10} />
      </button>
    </div>
  );
}

/**
 * Accessible toggle switch with AffectUI stretchy thumb (`data-pressing="true"` on pointer press).
 */
export function InspectorSwitch({
  checked,
  label,
  disabled = false,
  testId,
  title,
  onCheckedChange,
}: InspectorSwitchProps): ReactElement {
  const [pressing, setPressing] = useState(false);

  const releasePress = () => setPressing(false);

  const switchButton = (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      title={label ? undefined : title}
      data-testid={testId}
      data-pressing={pressing ? "true" : undefined}
      className={`pf-switch${checked ? " is-on" : ""}${disabled ? " is-disabled" : ""}`}
      onPointerDown={(e) => {
        if (disabled || e.button !== 0) return;
        setPressing(true);
      }}
      onPointerUp={releasePress}
      onPointerCancel={releasePress}
      onPointerLeave={releasePress}
      onBlur={releasePress}
      onClick={() => {
        if (disabled) return;
        onCheckedChange(!checked);
      }}
    >
      <span className="pf-switch-thumb" aria-hidden="true" />
    </button>
  );

  if (!label) return switchButton;

  return (
    <label className={`pf-bool-row pf-switch-field${disabled ? " is-disabled" : ""}`} title={title}>
      <span className="pf-switch-label">{label}</span>
      {switchButton}
    </label>
  );
}
