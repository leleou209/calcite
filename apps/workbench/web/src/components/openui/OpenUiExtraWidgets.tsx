/**
 * Wave 27.2 · 常态扩展组件渲染集（10 个新增高频组件，独立分文件防主渲染器膨胀）：
 * - 第一梯队（7）：Accordion / KeyValue / Steps / CodeBlock / TagList / ChoiceGroup / Checklist
 * - 第二梯队（3）：Divider / Slider / LineChart
 *
 * 视觉红线：全语义 CSS 变量（亮暗双模零白块）、UiIcon（零裸符号）、完整支持 replay 只读模式。
 */
import { useMemo, useState, type ReactNode } from "react";
import type { UiResolvedNode } from "@calcite/openui";
import { UiIcon } from "../icons.tsx";
import { MarkdownView } from "../MarkdownField.tsx";
import { toggleChecklistSelection, toggleChoiceGroupValue } from "./openui-renderer-logic.ts";
import { asString, asTone } from "./OpenUiPrimitiveRenderers.tsx";

type LocalizeFn = (zh: string, en: string) => string;
type StateUpdater = (updater: (prev: Record<string, unknown>) => Record<string, unknown>) => void;

export function isResolvedNode(v: unknown): v is UiResolvedNode {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const rec = v as Record<string, unknown>;
  if (typeof rec.id !== "string" || rec.id.trim().length === 0) return false;
  if (typeof rec.component !== "string" || rec.component.trim().length === 0) return false;
  const p = rec.props;
  if (!p || typeof p !== "object" || Array.isArray(p)) return false;
  const proto = Object.getPrototypeOf(p);
  if (proto !== Object.prototype && proto !== null) return false;
  if (!Array.isArray(rec.children)) return false;
  return true;
}

async function copyTextSafe(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (err) {
    console.debug("[OpenUiExtraWidgets] clipboard copy failed:", err);
  }
  return false;
}

export function DividerWidget(props: { label?: string }) {
  return (
    <div className="openui-divider" role="separator">
      <span className="openui-divider-line" />
      {props.label ? <span className="openui-divider-label">{props.label}</span> : null}
      {props.label ? <span className="openui-divider-line" /> : null}
    </div>
  );
}

export function AccordionWidget(props: {
  items: unknown;
  multiple?: boolean;
  renderChild: (node: UiResolvedNode) => ReactNode;
}) {
  const normalized = useMemo(() => {
    const raw = Array.isArray(props.items) ? props.items : [];
    return raw
      .filter((it): it is Record<string, unknown> => Boolean(it && typeof it === "object"))
      .map((it, idx) => ({
        id: asString(it.id, `acc_${idx}`),
        title: asString(it.title, `Section ${idx + 1}`),
        badge: asString(it.badge),
        tone: asTone(it.tone),
        content: it.content,
        defaultOpen: Boolean(it.defaultOpen),
      }));
  }, [props.items]);

  const [openIds, setOpenIds] = useState<string[]>(() =>
    normalized.filter((it) => it.defaultOpen).map((it) => it.id),
  );

  if (normalized.length === 0) return null;

  const toggle = (id: string): void => {
    setOpenIds((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      return props.multiple ? [...prev, id] : [id];
    });
  };

  return (
    <div className="openui-accordion">
      {normalized.map((item) => {
        const isOpen = openIds.includes(item.id);
        return (
          <div key={item.id} className={`openui-accordion-item ${isOpen ? "is-open" : ""}`}>
            <button
              type="button"
              className="openui-accordion-trigger"
              aria-expanded={isOpen}
              onClick={() => toggle(item.id)}
            >
              <span className="openui-accordion-chevron">
                <UiIcon name={isOpen ? "chevron-down" : "chevron-right"} size={12} />
              </span>
              <span className="openui-accordion-title">{item.title}</span>
              {item.badge ? <span className={`openui-badge tone-${item.tone}`}>{item.badge}</span> : null}
            </button>
            {isOpen && (
              <div className="openui-accordion-body">
                {isResolvedNode(item.content) ? (
                  props.renderChild(item.content)
                ) : (
                  <MarkdownView compact content={asString(item.content)} />
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function KeyValueWidget(props: {
  items: unknown;
  cols?: number;
  title?: string;
  L: LocalizeFn;
}) {
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const raw = Array.isArray(props.items) ? props.items : [];
  const list = raw
    .filter((it): it is Record<string, unknown> => Boolean(it && typeof it === "object"))
    .map((it) => ({
      label: asString(it.label),
      value: asString(it.value, "—"),
      tone: asTone(it.tone),
      copyable: Boolean(it.copyable),
    }));
  if (list.length === 0) return null;

  const colsClass = props.cols === 2 ? "cols-2" : "cols-1";

  return (
    <div className="openui-kv-wrap">
      {props.title ? <div className="openui-subhead">{props.title}</div> : null}
      <dl className={`openui-kv ${colsClass}`}>
        {list.map((row, idx) => (
          <div key={`${row.label}_${idx}`} className="openui-kv-row">
            <dt className="openui-kv-label">{row.label}</dt>
            <dd className={`openui-kv-value tone-${row.tone}`}>
              <span className="openui-kv-text">{row.value}</span>
              {row.copyable && (
                <button
                  type="button"
                  className="openui-icon-btn"
                  title={copiedIdx === idx ? props.L("已复制", "Copied") : props.L("复制", "Copy")}
                  onClick={() => {
                    void copyTextSafe(row.value).then((ok) => {
                      if (!ok) return;
                      setCopiedIdx(idx);
                      setTimeout(() => setCopiedIdx((cur) => (cur === idx ? null : cur)), 1400);
                    });
                  }}
                >
                  <UiIcon name={copiedIdx === idx ? "check" : "copy"} size={11} />
                </button>
              )}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

export function StepsWidget(props: { items: unknown; title?: string }) {
  const raw = Array.isArray(props.items) ? props.items : [];
  const steps = raw
    .filter((it): it is Record<string, unknown> => Boolean(it && typeof it === "object"))
    .map((it, idx) => {
      const st = asString(it.status, "pending");
      const status: "done" | "active" | "pending" | "error" =
        st === "done" || st === "active" || st === "error" ? st : "pending";
      return {
        key: `${idx}_${asString(it.title)}`,
        title: asString(it.title, `Step ${idx + 1}`),
        status,
        detail: asString(it.detail),
      };
    });
  if (steps.length === 0) return null;

  return (
    <div className="openui-steps-wrap">
      {props.title ? <div className="openui-subhead">{props.title}</div> : null}
      <ol className="openui-steps">
        {steps.map((step, idx) => (
          <li key={step.key} className={`openui-step is-${step.status}`}>
            <span className="openui-step-marker" aria-hidden="true">
              {step.status === "done" ? (
                <UiIcon name="check" size={10} />
              ) : step.status === "error" ? (
                <UiIcon name="alert" size={10} />
              ) : (
                <span>{idx + 1}</span>
              )}
            </span>
            <div className="openui-step-body">
              <strong className="openui-step-title">{step.title}</strong>
              {step.detail ? <span className="openui-step-detail">{step.detail}</span> : null}
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}

export function CodeBlockWidget(props: {
  code: string;
  lang?: string;
  title?: string;
  copyable?: boolean;
  maxLines?: number;
  L: LocalizeFn;
}) {
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const lines = props.code.split("\n");
  const maxLines = typeof props.maxLines === "number" && props.maxLines > 0 ? Math.floor(props.maxLines) : 0;
  const shouldClamp = maxLines > 0 && lines.length > maxLines && !expanded;
  const visibleCode = shouldClamp ? lines.slice(0, maxLines).join("\n") : props.code;

  return (
    <div className="openui-codeblock">
      <div className="openui-codeblock-head">
        <span className="openui-codeblock-title">
          <UiIcon name="code" size={12} />
          <span>{props.title || props.lang || "Code"}</span>
          {props.title && props.lang ? <span className="openui-badge">{props.lang}</span> : null}
        </span>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          {maxLines > 0 && lines.length > maxLines && (
            <button
              type="button"
              className="openui-codeblock-btn"
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded
                ? props.L("收起", "Collapse")
                : props.L(`展开全部 (${lines.length} 行)`, `Expand (${lines.length} lines)`)}
            </button>
          )}
          {props.copyable !== false && (
            <button
              type="button"
              className="openui-codeblock-btn"
              onClick={() => {
                void copyTextSafe(props.code).then((ok) => {
                  if (!ok) return;
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1400);
                });
              }}
            >
              <UiIcon name={copied ? "check" : "copy"} size={11} />
              <span>{copied ? props.L("已复制", "Copied") : props.L("复制", "Copy")}</span>
            </button>
          )}
        </div>
      </div>
      <pre className="openui-codeblock-pre">
        <code>{visibleCode}</code>
      </pre>
    </div>
  );
}

export function TagListWidget(props: { tags: unknown; label?: string }) {
  const raw = Array.isArray(props.tags) ? props.tags : [];
  const list = raw
    .map((item) => {
      if (typeof item === "string" || typeof item === "number") {
        return { text: String(item), tone: "neutral" as const };
      }
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        return { text: asString(rec.text ?? rec.label), tone: asTone(rec.tone) };
      }
      return null;
    })
    .filter((it): it is { text: string; tone: "neutral" | "info" | "success" | "warn" | "danger" } =>
      Boolean(it && it.text.trim()),
    );
  if (list.length === 0) return null;

  return (
    <div className="openui-taglist-wrap">
      {props.label ? <span className="openui-field-label">{props.label}</span> : null}
      <div className="openui-taglist">
        {list.map((tag, idx) => (
          <span key={`${tag.text}_${idx}`} className={`openui-badge tone-${tag.tone}`}>
            {tag.text}
          </span>
        ))}
      </div>
    </div>
  );
}

export function ChoiceGroupWidget(props: {
  label?: string;
  stateKey: string;
  choices: unknown;
  multiple?: boolean;
  defaultValue?: unknown;
  activeState: Record<string, unknown>;
  updateState: StateUpdater;
  readOnly: boolean;
}) {
  const raw = Array.isArray(props.choices) ? props.choices : [];
  const choices = raw
    .filter((it): it is Record<string, unknown> => Boolean(it && typeof it === "object"))
    .map((it, idx) => ({
      value: asString(it.value ?? it.id, `choice_${idx}`),
      label: asString(it.label ?? it.value, `Option ${idx + 1}`),
      desc: asString(it.desc ?? it.description),
    }));
  if (choices.length === 0) return null;

  const multiple = Boolean(props.multiple);
  const current = props.activeState[props.stateKey] ?? props.defaultValue;
  const isSelected = (val: string): boolean => {
    if (multiple) {
      return Array.isArray(current) ? current.map(String).includes(val) : false;
    }
    return asString(current) === val;
  };

  return (
    <div className="openui-field">
      {props.label ? <span className="openui-field-label">{props.label}</span> : null}
      <div className="openui-choice-grid" role={multiple ? "group" : "radiogroup"}>
        {choices.map((c) => {
          const selected = isSelected(c.value);
          return (
            <button
              key={c.value}
              type="button"
              disabled={props.readOnly}
              aria-pressed={selected}
              data-testid={`openui-choice-${c.value}`}
              className={`openui-choice-card ${selected ? "is-selected" : ""}`}
              onClick={() =>
                props.updateState((prev) =>
                  toggleChoiceGroupValue(prev, props.stateKey, c.value, multiple, props.defaultValue),
                )
              }
            >
              <span className="openui-choice-head">
                <span className={`openui-choice-dot ${selected ? "is-selected" : ""}`} aria-hidden="true">
                  {selected ? <UiIcon name="check" size={9} /> : null}
                </span>
                <strong>{c.label}</strong>
              </span>
              {c.desc ? <span className="openui-choice-desc">{c.desc}</span> : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function ChecklistWidget(props: {
  items: unknown;
  stateKey: string;
  title?: string;
  activeState: Record<string, unknown>;
  updateState: StateUpdater;
  readOnly: boolean;
}) {
  const raw = Array.isArray(props.items) ? props.items : [];
  const items = raw
    .filter((it): it is Record<string, unknown> => Boolean(it && typeof it === "object"))
    .map((it, idx) => ({
      id: asString(it.id, `chk_${idx}`),
      label: asString(it.label ?? it.title, `Item ${idx + 1}`),
      detail: asString(it.detail),
      checked: Boolean(it.checked),
    }));
  if (items.length === 0) return null;

  const defaultCheckedIds = items.filter((it) => it.checked).map((it) => it.id);
  const current = Array.isArray(props.activeState[props.stateKey])
    ? (props.activeState[props.stateKey] as unknown[]).map(String)
    : defaultCheckedIds;

  return (
    <div className="openui-checklist-wrap">
      {props.title ? <div className="openui-subhead">{props.title}</div> : null}
      <div className="openui-checklist">
        {items.map((item) => {
          const checked = current.includes(item.id);
          return (
            <button
              key={item.id}
              type="button"
              role="checkbox"
              aria-checked={checked}
              disabled={props.readOnly}
              data-testid={`openui-check-${item.id}`}
              className={`openui-check-row ${checked ? "is-checked" : ""}`}
              onClick={() =>
                props.updateState((prev) =>
                  toggleChecklistSelection(prev, props.stateKey, item.id, defaultCheckedIds),
                )
              }
            >
              <span className={`openui-check-box ${checked ? "is-checked" : ""}`} aria-hidden="true">
                {checked ? <UiIcon name="check" size={10} /> : null}
              </span>
              <span className="openui-check-body">
                <strong className="openui-check-label">{item.label}</strong>
                {item.detail ? <span className="openui-check-detail">{item.detail}</span> : null}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function SliderWidget(props: {
  label?: string;
  stateKey: string;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  defaultValue?: number;
  activeState: Record<string, unknown>;
  updateState: StateUpdater;
  readOnly: boolean;
}) {
  const min = typeof props.min === "number" && Number.isFinite(props.min) ? props.min : 0;
  const max = typeof props.max === "number" && Number.isFinite(props.max) && props.max > min ? props.max : min + 100;
  const step = typeof props.step === "number" && props.step > 0 ? props.step : 1;
  const rawVal = props.activeState[props.stateKey] ?? props.defaultValue ?? min;
  const value = typeof rawVal === "number" && Number.isFinite(rawVal) ? rawVal : Number(rawVal) || min;

  return (
    <div className="openui-slider-wrap">
      <div className="openui-slider-head">
        <span className="openui-field-label">{props.label || props.stateKey}</span>
        <strong className="openui-slider-val">
          {value}
          {props.unit ? ` ${props.unit}` : ""}
        </strong>
      </div>
      <input
        type="range"
        className="openui-slider"
        disabled={props.readOnly}
        min={min}
        max={max}
        step={step}
        value={value}
        aria-label={props.label || props.stateKey}
        onChange={(e) => props.updateState((prev) => ({ ...prev, [props.stateKey]: Number(e.target.value) }))}
      />
      <div className="openui-slider-bounds">
        <span>{min}{props.unit ? ` ${props.unit}` : ""}</span>
        <span>{max}{props.unit ? ` ${props.unit}` : ""}</span>
      </div>
    </div>
  );
}

export function LineChartWidget(props: {
  items: unknown;
  title?: string;
  unit?: string;
  series?: unknown;
}) {
  const raw = Array.isArray(props.items) ? props.items : [];
  const points = raw
    .filter((it): it is Record<string, unknown> => Boolean(it && typeof it === "object"))
    .map((it, idx) => ({
      label: asString(it.label, String(idx + 1)),
      value: Number(it.value) || 0,
    }));

  const extraSeries = Array.isArray(props.series)
    ? props.series
        .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === "object" && Array.isArray((s as Record<string, unknown>).values)))
        .map((s, idx) => ({
          name: asString(s.name, `Series ${idx + 1}`),
          values: (s.values as unknown[]).map((v) => Number(v) || 0),
          tone: asTone(s.tone),
        }))
    : [];

  const allSeries =
    extraSeries.length > 0
      ? extraSeries
      : points.length > 0
        ? [{ name: props.title || "Value", values: points.map((p) => p.value), tone: "info" as const }]
        : [];

  const labels = points.length > 0
    ? points.map((p) => p.label)
    : allSeries[0]?.values.map((_, idx) => `#${idx + 1}`) ?? [];

  if (allSeries.length === 0 || labels.length === 0) return null;

  const flatVals = allSeries.flatMap((s) => s.values);
  const minVal = Math.min(...flatVals);
  const maxVal = Math.max(...flatVals);
  const span = maxVal - minVal || 1;
  const w = 360;
  const h = 116;
  const padX = 16;
  const padY = 14;
  const plotW = w - padX * 2;
  const plotH = h - padY * 2;

  const xAt = (idx: number, count: number): number =>
    count <= 1 ? padX + plotW / 2 : padX + (idx / (count - 1)) * plotW;
  const yAt = (val: number): number => padY + plotH - ((val - minVal) / span) * plotH;

  const strokeByTone = (tone: string, idx: number): string => {
    if (tone === "success") return "var(--green)";
    if (tone === "warn") return "var(--yellow)";
    if (tone === "danger") return "var(--coral)";
    const palette = ["var(--accent)", "var(--green)", "var(--yellow)", "var(--violet)"];
    return palette[idx % palette.length]!;
  };

  const latestVal = allSeries[0]!.values[allSeries[0]!.values.length - 1] ?? 0;

  return (
    <div className="openui-chart">
      <div className="openui-chart-head">
        {props.title ? <span className="openui-chart-title">{props.title}</span> : <span />}
        <span className="openui-chart-meta">
          {minVal}–{maxVal}{props.unit ? ` ${props.unit}` : ""} · {latestVal}{props.unit ? ` ${props.unit}` : ""}
        </span>
      </div>
      <svg
        className="openui-linechart-svg"
        viewBox={`0 0 ${w} ${h}`}
        role="img"
        aria-label={props.title || "Line Chart"}
      >
        <line x1={padX} y1={padY} x2={w - padX} y2={padY} className="openui-grid-line" />
        <line x1={padX} y1={padY + plotH / 2} x2={w - padX} y2={padY + plotH / 2} className="openui-grid-line" />
        <line x1={padX} y1={h - padY} x2={w - padX} y2={h - padY} className="openui-grid-line" />
        {allSeries.map((series, sIdx) => {
          const stroke = strokeByTone(series.tone, sIdx);
          const coords = series.values.map((v, i) => ({
            x: xAt(i, series.values.length),
            y: yAt(v),
            val: v,
            label: labels[i] ?? `#${i + 1}`,
          }));
          const polyPoints = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ");
          const areaPath =
            sIdx === 0 && coords.length > 1
              ? `M ${coords[0]!.x.toFixed(1)} ${(h - padY).toFixed(1)} L ${coords
                  .map((c) => `${c.x.toFixed(1)} ${c.y.toFixed(1)}`)
                  .join(" L ")} L ${coords[coords.length - 1]!.x.toFixed(1)} ${(h - padY).toFixed(1)} Z`
              : null;
          return (
            <g key={series.name}>
              {areaPath && <path d={areaPath} fill={stroke} fillOpacity={0.1} />}
              <polyline
                fill="none"
                stroke={stroke}
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
                points={polyPoints}
              />
              {coords.map((c, i) => (
                <circle key={i} cx={c.x} cy={c.y} r={3} fill={stroke}>
                  <title>{`${series.name} · ${c.label}: ${c.val}${props.unit ? ` ${props.unit}` : ""}`}</title>
                </circle>
              ))}
            </g>
          );
        })}
      </svg>
      <div className="openui-linechart-labels">
        {labels.map((lbl, idx) => (
          <span key={`${lbl}_${idx}`}>{lbl}</span>
        ))}
      </div>
    </div>
  );
}
