/**
 * Node v2 · ComfyUI / Blender 风格整行拖拽数值条（ScrubBar）。
 *
 * 交互标准：
 * - 整行水平拖动即实时调值（60fps 本地状态，松手一次落盘），按住 Shift 进入 0.1× 精细步进；
 * - 轻点直接进入内联数字精确键入（IME 防拆词 + Enter 确认 / Esc 取消）；
 * - 左右 ‹ › 步进按钮精确按 step 增减；
 * - 键盘方向键 + 无障碍 slider 语义齐全；零硬编码色值（严格遵守 AG-02）。
 */
import { useEffect, useRef, useState } from "react";
import type { ExposedControlDef } from "../../types.ts";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import { clampExposedControlNumber } from "./node-card-helpers.ts";
import { localizeExposedControlMeta } from "./node-card-i18n.tsx";

export interface ScrubBarControlProps {
  readonly control: ExposedControlDef;
  readonly value: number;
  readonly mode: "slider" | "number";
  readonly disabled?: boolean;
  readonly locale: LocaleId;
  readonly onCommit: (next: number) => void;
}

export function ScrubBarControl({
  control,
  value,
  mode,
  disabled,
  locale,
  onCommit,
}: ScrubBarControlProps) {
  const meta = localizeExposedControlMeta(control, locale);
  const hasMin = typeof control.min === "number" && Number.isFinite(control.min);
  const hasMax = typeof control.max === "number" && Number.isFinite(control.max);
  const min = hasMin ? control.min! : mode === "slider" ? 0 : undefined;
  const max = hasMax ? control.max! : mode === "slider" ? 100 : undefined;
  const step = typeof control.step === "number" && control.step > 0 ? control.step : 1;

  const [local, setLocal] = useState<number>(value);
  const [dragging, setDragging] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draftText, setDraftText] = useState<string>(String(value));

  const barRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const draggingRef = useRef(false);
  const movedRef = useRef(false);
  const startXRef = useRef(0);
  const startValRef = useRef(value);
  const latestValRef = useRef(value);
  const lastCommittedRef = useRef(value);
  const composingRef = useRef(false);

  useEffect(() => {
    if (!draggingRef.current && !editing) {
      setLocal(value);
      setDraftText(String(value));
      latestValRef.current = value;
      lastCommittedRef.current = value;
    }
  }, [value, editing]);

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  const commit = (candidate: number) => {
    const clamped = clampExposedControlNumber(candidate, min, max, step);
    setLocal(clamped);
    setDraftText(String(clamped));
    latestValRef.current = clamped;
    if (clamped !== lastCommittedRef.current) {
      lastCommittedRef.current = clamped;
      onCommit(clamped);
    }
  };

  const pct =
    typeof min === "number" && typeof max === "number" && max > min
      ? Math.max(0, Math.min(100, ((local - min) / (max - min)) * 100))
      : 0;

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (disabled || editing || e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button, input")) return;
    draggingRef.current = true;
    movedRef.current = false;
    startXRef.current = e.clientX;
    startValRef.current = local;
    latestValRef.current = local;
    if (typeof e.currentTarget.setPointerCapture === "function") {
      e.currentTarget.setPointerCapture(e.pointerId);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current || disabled) return;
    e.stopPropagation();
    const dx = e.clientX - startXRef.current;
    if (!movedRef.current && Math.abs(dx) <= 3) return;
    if (!movedRef.current) {
      movedRef.current = true;
      setDragging(true);
    }
    const barW = Math.max(80, barRef.current?.getBoundingClientRect().width ?? 160);
    const fineFactor = e.shiftKey ? 0.1 : 1;
    let rawNext: number;
    if (typeof min === "number" && typeof max === "number" && max > min) {
      const span = max - min;
      rawNext = startValRef.current + (dx / barW) * span * fineFactor;
    } else {
      rawNext = startValRef.current + (dx / 6) * step * fineFactor;
    }
    const fineStep = e.shiftKey ? Math.max(step * 0.1, 0.001) : step;
    const clamped = clampExposedControlNumber(rawNext, min, max, fineStep);
    latestValRef.current = clamped;
    setLocal(clamped);
  };

  const finishPointer = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    e.stopPropagation();
    draggingRef.current = false;
    setDragging(false);
    if (
      typeof e.currentTarget.hasPointerCapture === "function" &&
      e.currentTarget.hasPointerCapture(e.pointerId) &&
      typeof e.currentTarget.releasePointerCapture === "function"
    ) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (movedRef.current) {
      commit(latestValRef.current);
    } else if (!disabled) {
      setDraftText(String(local));
      setEditing(true);
    }
  };

  const commitDraftText = () => {
    setEditing(false);
    const parsed = Number(draftText.trim());
    if (draftText.trim() !== "" && Number.isFinite(parsed)) {
      commit(parsed);
    } else {
      setDraftText(String(local));
    }
  };

  const atMin = typeof min === "number" && local <= min;
  const atMax = typeof max === "number" && local >= max;

  return (
    <div
      ref={barRef}
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={meta.label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={local}
      title={`${meta.title || meta.label} · ${pickLocale(locale, "左右拖拽调值 / Shift 精调 / 单击键入", "Drag to scrub / Shift fine / Click to type")}`}
      className={`nodrag nopan nowheel calcite-scrub-bar${dragging ? " is-dragging" : ""}${disabled ? " is-disabled" : ""}`}
      data-testid={`exposed-control-scrub-${control.key}`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishPointer}
      onPointerCancel={finishPointer}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (disabled || editing) return;
        const mult = e.shiftKey ? 10 : 1;
        if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
          e.preventDefault();
          e.stopPropagation();
          commit(local - step * mult);
        } else if (e.key === "ArrowRight" || e.key === "ArrowUp") {
          e.preventDefault();
          e.stopPropagation();
          commit(local + step * mult);
        } else if (e.key === "Home" && typeof min === "number") {
          e.preventDefault();
          e.stopPropagation();
          commit(min);
        } else if (e.key === "End" && typeof max === "number") {
          e.preventDefault();
          e.stopPropagation();
          commit(max);
        } else if (e.key === "Enter") {
          e.preventDefault();
          e.stopPropagation();
          setDraftText(String(local));
          setEditing(true);
        }
      }}
    >
      {typeof min === "number" && typeof max === "number" && max > min ? (
        <span aria-hidden="true" className="calcite-scrub-fill" style={{ width: `${pct}%` }} />
      ) : null}

      <button
        type="button"
        className="nodrag nopan calcite-scrub-step"
        data-testid={`exposed-control-dec-${control.key}`}
        aria-label={pickLocale(locale, `减少 ${meta.label}`, `Decrease ${meta.label}`)}
        disabled={disabled || atMin}
        onPointerDown={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          commit(local - step);
        }}
      >
        ‹
      </button>

      <span className="calcite-scrub-label">{meta.label}</span>

      {editing ? (
        <input
          ref={inputRef}
          type="number"
          className="nodrag nopan nowheel calcite-scrub-input"
          data-testid={`exposed-control-input-${control.key}`}
          aria-label={meta.label}
          value={draftText}
          min={min}
          max={max}
          step={step}
          disabled={disabled}
          onPointerDown={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(e) => {
            composingRef.current = false;
            setDraftText(e.currentTarget.value);
          }}
          onChange={(e) => setDraftText(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Escape") {
              setEditing(false);
              setDraftText(String(local));
            } else if (
              e.key === "Enter" &&
              !composingRef.current &&
              !e.nativeEvent.isComposing &&
              e.keyCode !== 229
            ) {
              commitDraftText();
            }
          }}
          onBlur={() => {
            if (!composingRef.current) commitDraftText();
          }}
        />
      ) : (
        <span
          className="calcite-scrub-val"
          data-testid={`exposed-control-value-${control.key}`}
        >
          {local}
          {control.unit ?? ""}
        </span>
      )}

      <button
        type="button"
        className="nodrag nopan calcite-scrub-step"
        data-testid={`exposed-control-inc-${control.key}`}
        aria-label={pickLocale(locale, `增加 ${meta.label}`, `Increase ${meta.label}`)}
        disabled={disabled || atMax}
        onPointerDown={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          commit(local + step);
        }}
      >
        ›
      </button>

      {mode === "slider" ? (
        <input
          type="range"
          tabIndex={-1}
          aria-hidden="true"
          className="nodrag nopan nowheel calcite-sr-range"
          data-testid={`exposed-control-slider-${control.key}`}
          min={min ?? 0}
          max={max ?? 100}
          step={step}
          value={local}
          disabled={disabled}
          onChange={(e) => {
            const next = Number(e.target.value);
            setLocal(next);
            commit(next);
          }}
          onPointerUp={(e) => {
            e.stopPropagation();
            commit(Number(e.currentTarget.value));
          }}
        />
      ) : null}
    </div>
  );
}
