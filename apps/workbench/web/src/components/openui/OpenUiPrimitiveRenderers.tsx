/**
 * Extracted OpenUI primitive & complex-block widgets (split from CalciteOpenUiRenderer.tsx
 * for AG-06 maintainability: both modules <= 650 lines).
 *
 * Uses semantic CSS tokens and UiIcon only — zero native selects, zero hardcoded colors.
 */
import { useMemo, useState } from "react";
import type { VerdictItemAction, VerdictItemDecision } from "@calcite/openui";
import { UiIcon } from "../icons.tsx";
import { toggleOptionCompareSelection, updateVerdictItemDecision } from "./openui-renderer-logic.ts";

export function asString(v: unknown, fallback = ""): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return fallback;
}

export function asTone(v: unknown): "neutral" | "info" | "success" | "warn" | "danger" {
  if (v === "info" || v === "success" || v === "warn" || v === "danger") return v;
  return "neutral";
}

export type OpenUiLocaleFn = (zh: string, en: string) => string;

export function DataTableWidget(props: {
  rows: Array<Record<string, unknown>>;
  columns?: Array<{ key: string; label: string }>;
  sortable?: boolean;
  filterable?: boolean;
  emptyText?: string;
  readOnly?: boolean;
  L: OpenUiLocaleFn;
}) {
  const { rows, sortable, filterable, emptyText, L } = props;
  const [query, setQuery] = useState("");
  const [sortKey, setSortKey] = useState<string | null>(null);
  const [sortAsc, setSortAsc] = useState(true);

  const columns = useMemo(() => {
    if (Array.isArray(props.columns) && props.columns.length > 0) return props.columns;
    const keys = new Set<string>();
    for (const row of rows) {
      if (row && typeof row === "object") {
        for (const k of Object.keys(row)) keys.add(k);
      }
    }
    return [...keys].map((key) => ({ key, label: key }));
  }, [props.columns, rows]);

  const visibleRows = useMemo(() => {
    const q = query.trim().toLowerCase();
    let list = rows.filter((r) => r && typeof r === "object");
    if (q) {
      list = list.filter((row) =>
        columns.some((col) => asString(row[col.key]).toLowerCase().includes(q)),
      );
    }
    if (sortKey) {
      list = [...list].sort((a, b) => {
        const av = a[sortKey];
        const bv = b[sortKey];
        const an = Number(av);
        const bn = Number(bv);
        const cmp =
          Number.isFinite(an) && Number.isFinite(bn)
            ? an - bn
            : asString(av).localeCompare(asString(bv));
        return sortAsc ? cmp : -cmp;
      });
    }
    return list;
  }, [rows, columns, query, sortKey, sortAsc]);

  const toggleSort = (key: string): void => {
    if (!sortable) return;
    if (sortKey === key) setSortAsc((v) => !v);
    else {
      setSortKey(key);
      setSortAsc(true);
    }
  };

  return (
    <div className="openui-table-wrap">
      {filterable && (
        <input
          className="openui-input"
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={L("筛选表格条目…", "Filter table rows…")}
          aria-label={L("筛选表格", "Filter table")}
        />
      )}
      <div className="openui-table-scroll">
        <table className="openui-table">
          <thead>
            <tr>
              {columns.map((col) => (
                <th
                  key={col.key}
                  className={sortable ? "sortable" : undefined}
                  onClick={() => toggleSort(col.key)}
                >
                  {col.label}
                  {sortKey === col.key ? (
                    <span style={{ marginLeft: 4 }}>
                      <UiIcon name={sortAsc ? "chevron-up" : "chevron-down"} size={10} />
                    </span>
                  ) : null}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visibleRows.length === 0 ? (
              <tr>
                <td colSpan={Math.max(1, columns.length)} style={{ color: "var(--text-3)", textAlign: "center" }}>
                  {emptyText || L("暂无匹配数据", "No matching rows")}
                </td>
              </tr>
            ) : (
              visibleRows.map((row, idx) => (
                <tr key={idx}>
                  {columns.map((col) => (
                    <td key={col.key}>{asString(row[col.key], "—")}</td>
                  ))}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function BarChartWidget(props: {
  rawItems: unknown;
  title?: string;
  unit?: string;
  max?: unknown;
  L: OpenUiLocaleFn;
}) {
  const { rawItems, title = "", unit = "", max, L } = props;
  const items = (Array.isArray(rawItems) ? rawItems : [])
    .filter((it): it is Record<string, unknown> => Boolean(it && typeof it === "object"))
    .map((it) => ({
      label: asString(it.label),
      value: Number(it.value) || 0,
      tone: asTone(it.tone),
    }));
  const total = items.reduce((sum, it) => sum + Math.max(0, it.value), 0);
  const maxVal = Number(max) > 0
    ? Number(max)
    : Math.max(1, ...items.map((it) => it.value));

  return (
    <div className="openui-chart">
      {(title || total > 0) && (
        <div className="openui-chart-head">
          {title && <span className="openui-chart-title">{title}</span>}
          {total > 0 && (
            <span className="openui-chart-meta">
              {L(`合计 ${total}`, `Total ${total}`)}{unit ? ` ${unit}` : ""}
            </span>
          )}
        </div>
      )}
      <div className="openui-bar-list">
        {items.map((it, idx) => {
          const pct = Math.max(0, Math.min(100, (it.value / maxVal) * 100));
          const share = total > 0 ? Math.round((Math.max(0, it.value) / total) * 100) : 0;
          return (
            <div key={`${it.label}_${idx}`} className="openui-bar-item">
              <div className="openui-bar-meta">
                <span className="openui-bar-label" title={it.label}>{it.label}</span>
                <span className="openui-bar-val">
                  {it.value}{unit ? ` ${unit}` : ""}
                  {items.length > 1 && total > 0 ? <span className="openui-bar-pct">{share}%</span> : null}
                </span>
              </div>
              <div className="openui-bar-track">
                <div className={`openui-bar-fill tone-${it.tone}`} style={{ width: `${pct}%` }} />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function DiffBlockWidget(props: {
  title: string;
  before: string;
  after: string;
  beforeLabel: string;
  afterLabel: string;
}) {
  const { title, before, after, beforeLabel, afterLabel } = props;
  return (
    <div className="openui-stack gap-sm">
      {title && <strong style={{ fontSize: 12 }}>{title}</strong>}
      <div className="openui-diff">
        <div className="openui-diff-col">
          <span className="openui-badge tone-danger">{beforeLabel}</span>
          <pre>{before}</pre>
        </div>
        <div className="openui-diff-col">
          <span className="openui-badge tone-success">{afterLabel}</span>
          <pre>{after}</pre>
        </div>
      </div>
    </div>
  );
}

export function OptionCompareWidget(props: {
  title: string;
  rawList: unknown;
  stateKey: string;
  multiple: boolean;
  activeState: Record<string, unknown>;
  updateState: (updater: (prev: Record<string, unknown>) => Record<string, unknown>) => void;
  readOnly: boolean;
}) {
  const { title, rawList, stateKey, multiple, activeState, updateState, readOnly } = props;
  const list = (Array.isArray(rawList) ? rawList : [])
    .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object"))
    .map((o, i) => ({
      id: asString(o.id, `opt_${i}`),
      label: asString(o.label, `Option ${i + 1}`),
      summary: asString(o.summary),
      content: asString(o.content),
      badge: asString(o.badge),
      metrics: Array.isArray(o.metrics) ? (o.metrics as Array<{ label: string; value: string }>) : [],
    }));
  const current = activeState[stateKey];
  const isSelected = (label: string, id: string): boolean => {
    if (multiple && Array.isArray(current)) {
      return current.includes(label) || current.includes(id);
    }
    return current === label || current === id;
  };
  return (
    <div className="openui-stack gap-sm">
      {title && <strong style={{ fontSize: 12 }}>{title}</strong>}
      <div className="openui-options-grid">
        {list.map((opt) => {
          const selected = isSelected(opt.label, opt.id);
          return (
            <button
              key={opt.id}
              type="button"
              disabled={readOnly}
              data-testid={`openui-option-${opt.id}`}
              aria-pressed={selected}
              className={`openui-option-card ${selected ? "is-selected" : ""}`}
              onClick={() =>
                updateState((prev) =>
                  toggleOptionCompareSelection(prev, stateKey, opt.label, multiple),
                )
              }
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                <strong style={{ fontSize: 12.5, display: "inline-flex", alignItems: "center", gap: 5 }}>
                  <UiIcon name={selected ? "check" : "layers"} size={12} />
                  {opt.label}
                </strong>
                {opt.badge && <span className="openui-badge tone-info">{opt.badge}</span>}
              </div>
              {opt.summary && <span style={{ fontSize: 11.5, color: "var(--text-2)" }}>{opt.summary}</span>}
              {opt.metrics.length > 0 && (
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {opt.metrics.map((m, idx) => (
                    <span key={idx} className="openui-badge">
                      {m.label}: {m.value}
                    </span>
                  ))}
                </div>
              )}
              {opt.content && <pre className="openui-option-content">{opt.content}</pre>}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function VerdictListWidget(props: {
  title: string;
  rawItems: unknown;
  stateKey: string;
  allowPartial: boolean;
  activeState: Record<string, unknown>;
  updateState: (updater: (prev: Record<string, unknown>) => Record<string, unknown>) => void;
  readOnly: boolean;
  L: OpenUiLocaleFn;
}) {
  const { title, rawItems, stateKey, allowPartial, activeState, updateState, readOnly, L } = props;
  const items = (Array.isArray(rawItems) ? rawItems : [])
    .filter((it): it is Record<string, unknown> => Boolean(it && typeof it === "object"))
    .map((it, i) => ({
      id: asString(it.id, `v_${i}`),
      criterion: asString(it.criterion),
      status: asString(it.status, "unknown"),
      evidence: asString(it.evidence),
      detail: asString(it.detail),
    }));
  const decisionMap =
    activeState[stateKey] && typeof activeState[stateKey] === "object"
      ? (activeState[stateKey] as Record<string, VerdictItemDecision>)
      : {};

  const choices: Array<{ action: VerdictItemAction; label: string }> = [
    { action: "approve", label: L("通过", "Pass") },
    { action: "waive", label: L("豁免", "Waive") },
    { action: "reject", label: L("打回", "Reject") },
  ];

  return (
    <div className="openui-verdict-list">
      {title && <div className="openui-verdict-head">{title}</div>}
      {items.map((item) => {
        const cur = decisionMap[item.id] ?? {
          decision: item.status === "fail" ? ("reject" as const) : ("approve" as const),
        };
        return (
          <div
            key={item.id}
            data-testid={`openui-verdict-${item.id}`}
            className={`openui-verdict-item is-${cur.decision}`}
          >
            <div className="openui-verdict-top">
              <div className="openui-verdict-title-row">
                <span className={`openui-status-dot kind-${cur.decision}`} aria-hidden="true" />
                <strong style={{ fontSize: 12.5 }}>{item.criterion}</strong>
              </div>
              {allowPartial && (
                <div className="openui-verdict-seg" role="group">
                  {choices.map((c) => (
                    <button
                      key={c.action}
                      type="button"
                      disabled={readOnly}
                      className={`openui-verdict-btn kind-${c.action} ${cur.decision === c.action ? "is-active" : ""}`}
                      onClick={() =>
                        updateState((prev) =>
                          updateVerdictItemDecision(prev, stateKey, item.id, { decision: c.action }),
                        )
                      }
                    >
                      {c.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
            {(item.evidence || item.detail) && (
              <div className="openui-verdict-meta">
                {item.evidence && (
                  <span className="openui-evidence-inline">
                    <UiIcon name="shield" size={11} />
                    <span>{item.evidence}</span>
                  </span>
                )}
                {item.detail && <span style={{ fontSize: 11.5, color: "var(--text-2)" }}>{item.detail}</span>}
              </div>
            )}
            {(cur.decision === "reject" || cur.decision === "waive" || Boolean(cur.note)) && (
              <input
                className="openui-input"
                type="text"
                disabled={readOnly}
                value={cur.note ?? ""}
                onChange={(e) =>
                  updateState((prev) =>
                    updateVerdictItemDecision(prev, stateKey, item.id, { note: e.target.value }),
                  )
                }
                placeholder={
                  cur.decision === "reject"
                    ? L("填写该条目的定向返工说明…", "Targeted rework note for this criterion…")
                    : L("填写豁免依据…", "Reason for waiving…")
                }
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

export function ProgressBarWidget(props: {
  label: string;
  value: number;
  max: number;
  unit: string;
  tone: "neutral" | "info" | "success" | "warn" | "danger";
}) {
  const { label, value, max, unit, tone } = props;
  const pct = Math.max(0, Math.min(100, (value / max) * 100));
  return (
    <div className="openui-progress">
      <div className="openui-progress-head">
        <span>{label}</span>
        <span style={{ fontVariantNumeric: "tabular-nums" }}>
          {value} / {max}{unit ? ` ${unit}` : ""} ({Math.round(pct)}%)
        </span>
      </div>
      <div className="openui-bar-track">
        <div className={`openui-bar-fill tone-${tone}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

export function EvidenceRefWidget(props: {
  label: string;
  refId: string;
  excerpt: string;
  status: string;
}) {
  const { label, refId, excerpt, status } = props;
  return (
    <div className="openui-evidence-ref" title={excerpt || refId}>
      <UiIcon name={status === "fail" ? "alert" : status === "pass" ? "check" : "file-text"} size={12} />
      <strong>{label}</strong>
      {refId && <span style={{ opacity: 0.78 }}>{refId}</span>}
    </div>
  );
}

export function MediaPreviewWidget(props: {
  title: string;
  rawItems: unknown;
}) {
  const { title, rawItems } = props;
  const items = (Array.isArray(rawItems) ? rawItems : [])
    .filter((it): it is Record<string, unknown> => Boolean(it && typeof it === "object"))
    .map((it, i) => ({
      uri: asString(it.uri),
      kind: asString(it.kind, "file"),
      label: asString(it.label, `Media ${i + 1}`),
      caption: asString(it.caption),
    }));
  return (
    <div className="openui-stack gap-sm">
      {title && <strong style={{ fontSize: 12 }}>{title}</strong>}
      <div className="openui-media-grid">
        {items.map((item, idx) => (
          <div key={`${item.uri}_${idx}`} className="openui-media-card">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12, fontWeight: 600 }}>
              <UiIcon name={item.kind === "video" ? "video" : item.kind === "audio" ? "audio-wave" : "image"} size={13} />
              {item.label}
            </span>
            {item.caption && <span style={{ fontSize: 11, color: "var(--text-2)" }}>{item.caption}</span>}
            {item.uri && <span style={{ fontSize: 10.5, color: "var(--text-3)", wordBreak: "break-all" }}>{item.uri}</span>}
          </div>
        ))}
      </div>
    </div>
  );
}

