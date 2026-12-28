/**
 * U03 Node card ComfyUI-style inline exposed parameter controls section.
 */
import type { ReactNode } from "react";
import type { ExposedControlDef } from "../../types.ts";
import type { ExposedControlValue } from "./node-card-types.ts";
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import { UiIcon } from "../../components/icons.tsx";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import { localizeExposedControlMeta } from "./node-card-i18n.tsx";
import {
  fallbackValueForControl,
  normalizeExposedControlOptions,
} from "./node-card-helpers.ts";
import {
  InlineDraftInput,
  InlineExposedNumber,
  InlineExposedSeed,
  InlineExposedSlider,
  InlineExposedTextarea,
} from "./node-card-controls.tsx";
import { CHIP_BG, LINE, MUTED } from "./node-card-tokens.ts";

export function InlineExposedControlsSection({
  nodeUid,
  controls,
  paramValues,
  socketizedParams,
  isV2Geometry,
  disabled,
  locale,
  onUpdate,
  onToggleParamSocket,
}: {
  nodeUid: string;
  controls: ExposedControlDef[];
  paramValues?: Record<string, ExposedControlValue>;
  socketizedParams?: readonly string[];
  isV2Geometry?: boolean;
  disabled?: boolean;
  locale: LocaleId;
  onUpdate?: (nodeUid: string, control: ExposedControlDef, value: ExposedControlValue) => void;
  onToggleParamSocket?: (nodeUid: string, paramKey: string) => void;
}) {
  if (controls.length === 0) return null;
  const socketizedSet = new Set(socketizedParams ?? []);
  const emit = (control: ExposedControlDef, value: ExposedControlValue) => {
    if (disabled || !onUpdate) return;
    onUpdate(nodeUid, control, value);
  };

  const renderRow = (control: ExposedControlDef, raw: ExposedControlValue, body: ReactNode) => {
    const meta = localizeExposedControlMeta(control, locale);
    const defaultVal = fallbackValueForControl(control);
    const isModified = control.defaultValue !== undefined && raw !== defaultVal;
    const isSocketized = socketizedSet.has(control.key);
    const canSocketize = !disabled && typeof onToggleParamSocket === "function" && control.socketable !== false;

    if (isSocketized) {
      return (
        <div
          key={control.key}
          className="calcite-ctrl-row is-modified"
          data-testid={`exposed-control-row-${control.key}`}
          data-socketized="true"
        >
          <div className="calcite-socketized-pill" data-testid={`exposed-control-socketized-pill-${control.key}`}>
            <span>
              ← {meta.label} · {pickLocale(locale, "上游槽位", "Socket In")}
            </span>
            {canSocketize ? (
              <button
                type="button"
                className="nodrag nopan calcite-ctrl-icon-btn is-active"
                data-testid={`exposed-control-socketize-${control.key}`}
                title={pickLocale(locale, "还原为卡片内联控件", "Restore inline control")}
                aria-label={pickLocale(locale, `还原 ${meta.label} 为内联控件`, `Restore ${meta.label} inline`)}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleParamSocket?.(nodeUid, control.key);
                }}
              >
                <UiIcon name="plug" size={10} />
              </button>
            ) : null}
          </div>
        </div>
      );
    }

    return (
      <div
        key={control.key}
        className={`calcite-ctrl-row${isModified ? " is-modified" : ""}`}
        data-testid={`exposed-control-row-${control.key}`}
      >
        <div style={{ flex: "1 1 auto", minWidth: 0 }}>{body}</div>
        {isModified && !disabled && onUpdate ? (
          <button
            type="button"
            className="nodrag nopan calcite-ctrl-icon-btn"
            data-testid={`exposed-control-reset-${control.key}`}
            title={pickLocale(locale, `恢复默认 (${String(defaultVal)})`, `Reset to default (${String(defaultVal)})`)}
            aria-label={pickLocale(locale, `重置 ${meta.label}`, `Reset ${meta.label}`)}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              emit(control, defaultVal);
            }}
          >
            <UiIcon name="rotate-ccw" size={10} />
          </button>
        ) : null}
        {canSocketize ? (
          <button
            type="button"
            className="nodrag nopan calcite-ctrl-icon-btn"
            data-testid={`exposed-control-socketize-${control.key}`}
            title={pickLocale(locale, "转为输入槽位（接入上游连线）", "Convert to input socket")}
            aria-label={pickLocale(locale, `将 ${meta.label} 转为输入槽位`, `Convert ${meta.label} to input socket`)}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onToggleParamSocket?.(nodeUid, control.key);
            }}
          >
            <UiIcon name="plug" size={10} />
          </button>
        ) : null}
      </div>
    );
  };

  return (
    <div
      data-testid={`node-exposed-controls-${nodeUid}`}
      className="nodrag nopan nowheel calcite-inline-controls"
      data-v2-scroll={isV2Geometry ? "true" : undefined}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onWheel={(e) => {
        const el = e.currentTarget;
        if (el.scrollHeight > el.clientHeight + 1) {
          e.stopPropagation();
        }
      }}
    >
      {controls.map((control) => {
        const meta = localizeExposedControlMeta(control, locale);
        const raw =
          paramValues && Object.prototype.hasOwnProperty.call(paramValues, control.key)
            ? paramValues[control.key]!
            : fallbackValueForControl(control);

        if (control.type === "slider") {
          const numVal = typeof raw === "number" ? raw : Number(raw ?? control.min ?? 0);
          return renderRow(
            control,
            raw,
            <InlineExposedSlider
              control={control}
              value={Number.isFinite(numVal) ? numVal : 0}
              disabled={disabled}
              locale={locale}
              onCommit={(next) => emit(control, next)}
            />,
          );
        }

        if (control.type === "number") {
          const numVal = typeof raw === "number" ? raw : Number(raw ?? control.min ?? 0);
          return renderRow(
            control,
            raw,
            <InlineExposedNumber
              control={control}
              value={Number.isFinite(numVal) ? numVal : 0}
              disabled={disabled}
              locale={locale}
              onCommit={(next) => emit(control, next)}
            />,
          );
        }

        if (control.type === "seed") {
          const numVal = typeof raw === "number" ? raw : Number(raw ?? 42);
          return renderRow(
            control,
            raw,
            <InlineExposedSeed
              control={control}
              value={Number.isFinite(numVal) ? numVal : 42}
              disabled={disabled}
              locale={locale}
              onCommit={(next) => emit(control, next)}
            />,
          );
        }

        if (control.type === "select") {
          const opts = normalizeExposedControlOptions(control.options);
          const strVal = String(raw ?? opts[0]?.value ?? "");
          return renderRow(
            control,
            raw,
            <div
              style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, minWidth: 0 }}
            >
              <span
                title={meta.title}
                style={{
                  fontSize: 9.5,
                  fontWeight: 600,
                  color: MUTED,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  flex: "0 1 auto",
                  minWidth: 0,
                }}
              >
                {meta.label}
              </span>
              <div
                className="nodrag nopan"
                onPointerDown={(e) => e.stopPropagation()}
                onMouseDown={(e) => e.stopPropagation()}
                style={{ minWidth: 84, maxWidth: "64%", flex: "0 1 124px" }}
              >
                <CalciteSelect
                  compact
                  value={strVal}
                  options={opts}
                  placeholder={pickLocale(locale, control.description || "选择", "Select")}
                  ariaLabel={meta.label}
                  disabled={disabled}
                  testId={`exposed-control-select-${control.key}`}
                  onValueChange={(next) => emit(control, next)}
                  style={{ width: "100%", height: 22, fontSize: 9.5 }}
                />
              </div>
            </div>,
          );
        }

        if (control.type === "boolean") {
          const checked = Boolean(raw);
          return renderRow(
            control,
            raw,
            <label
              className="nodrag nopan"
              data-testid={`exposed-control-boolean-${control.key}`}
              title={meta.title}
              onPointerDown={(e) => e.stopPropagation()}
              onMouseDown={(e) => e.stopPropagation()}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 6,
                cursor: disabled ? "default" : "pointer",
                minWidth: 0,
              }}
            >
              <span
                style={{
                  fontSize: 9.5,
                  fontWeight: 600,
                  color: MUTED,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {meta.label}
              </span>
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                  padding: "1px 6px",
                  borderRadius: 999,
                  background: checked ? "var(--accent-soft)" : CHIP_BG,
                  border: `1px solid ${checked ? "var(--accent-border)" : LINE}`,
                  color: checked ? "var(--accent-ink)" : MUTED,
                  fontSize: 8.5,
                  fontWeight: 700,
                  flex: "none",
                }}
              >
                <input
                  type="checkbox"
                  className="nodrag nopan"
                  checked={checked}
                  disabled={disabled}
                  onPointerDown={(e) => e.stopPropagation()}
                  onChange={(e) => emit(control, e.target.checked)}
                  style={{ width: 12, height: 12, margin: 0, accentColor: "var(--accent-solid)", cursor: disabled ? "default" : "pointer" }}
                />
                {checked ? pickLocale(locale, "开", "ON") : pickLocale(locale, "关", "OFF")}
              </span>
            </label>,
          );
        }

        if (control.type === "textarea") {
          return renderRow(
            control,
            raw,
            <InlineExposedTextarea
              control={control}
              value={String(raw ?? "")}
              disabled={disabled}
              locale={locale}
              onCommit={(next) => emit(control, next)}
            />,
          );
        }

        return renderRow(
          control,
          raw,
          <div
            style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, minWidth: 0 }}
          >
            <span
              title={meta.title}
              style={{
                fontSize: 9.5,
                fontWeight: 600,
                color: MUTED,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                flex: "0 0 auto",
                maxWidth: "44%",
              }}
            >
              {meta.label}
            </span>
            <div
              className="nodrag nopan"
              onPointerDown={(e) => e.stopPropagation()}
              onMouseDown={(e) => e.stopPropagation()}
              style={{ flex: 1, minWidth: 0, display: "flex" }}
            >
              <InlineDraftInput
                testId={`exposed-control-text-${control.key}`}
                ariaLabel={meta.label}
                value={String(raw ?? "")}
                placeholder={meta.placeholder}
                disabled={disabled}
                onCommit={(next) => emit(control, next)}
              />
            </div>
          </div>,
        );
      })}
    </div>
  );
}

