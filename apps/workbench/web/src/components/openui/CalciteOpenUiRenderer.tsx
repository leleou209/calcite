/**
 * Wave 27 · 统一 Calcite OpenUI 渲染器（`<CalciteOpenUiRenderer />`）。
 *
 * 单一渲染内核覆盖 4 大挂载面：
 * 1. 右侧 AI 助手（流式渲染 + 动作回流）
 * 2. 运行中人工闸门 & 治理审批（选优对比、调参放行、局部裁决）
 * 3. 裁判与验收复核（`$data` 防伪直注 + 逐条通过/豁免/定向打回）
 * 4. 槽位留档与历史审计回放（`mode="replay"` 只读 1:1 还原）
 *
 * 视觉红线：全语义 CSS 变量（暗色零白块）、`CalciteSelect`（禁用原生 select 控件）、`UiIcon`（零裸符号）。
 */
import { Component, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  evaluateUiArtifact,
  type CalciteUiArtifact,
  type UiActionPayload,
  type UiResolvedNode,
} from "@calcite/openui";
import { CalciteSelect } from "../CalciteUi.tsx";
import { UiIcon } from "../icons.tsx";
import { MarkdownView } from "../MarkdownField.tsx";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import {
  BarChartWidget,
  DataTableWidget,
  DiffBlockWidget,
  EvidenceRefWidget,
  MediaPreviewWidget,
  OptionCompareWidget,
  ProgressBarWidget,
  VerdictListWidget,
  asString,
  asTone,
} from "./OpenUiPrimitiveRenderers.tsx";
import {
  AccordionWidget,
  ChecklistWidget,
  ChoiceGroupWidget,
  CodeBlockWidget,
  DividerWidget,
  KeyValueWidget,
  LineChartWidget,
  SliderWidget,
  StepsWidget,
  TagListWidget,
  isResolvedNode,
} from "./OpenUiExtraWidgets.tsx";
import "../../styles/openui.css";

interface OpenUiErrorBoundaryProps {
  resetKey: string;
  fallback: ReactNode;
  children: ReactNode;
}

interface OpenUiErrorBoundaryState {
  hasError: boolean;
}

class OpenUiErrorBoundary extends Component<OpenUiErrorBoundaryProps, OpenUiErrorBoundaryState> {
  override state: OpenUiErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): OpenUiErrorBoundaryState {
    return { hasError: true };
  }

  override componentDidCatch(error: Error): void {
    console.debug("[CalciteOpenUiRenderer] Render error caught by boundary:", error);
  }

  override componentDidUpdate(prevProps: OpenUiErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false });
    }
  }

  override render(): ReactNode {
    if (this.state.hasError) return this.props.fallback;
    return this.props.children;
  }
}

export interface CalciteOpenUiRendererProps {
  artifact: CalciteUiArtifact;
  /** `interactive` 启用控件与回调；`replay` 只读 1:1 回放历史快照。 */
  mode?: "interactive" | "replay";
  /** 流式到达中：未定义子引用渲染温和骨架。 */
  streaming?: boolean;
  /** 外部受控状态（可选）；不传则内部按 `artifact.interactionState` 初始化管理。 */
  state?: Record<string, unknown>;
  onStateChange?: (next: Record<string, unknown>) => void;
  onAction?: (payload: UiActionPayload) => void;
  /** 可选禁用提交态（如 RPC 提交中）。 */
  busy?: boolean;
  /** 当解析为空或致命错误时的回退节点。 */
  fallback?: ReactNode;
  testId?: string;
}

export function CalciteOpenUiRenderer(props: CalciteOpenUiRendererProps) {
  const resetKey = typeof props.artifact?.dsl === "string" ? props.artifact.dsl : "";
  return (
    <OpenUiErrorBoundary resetKey={resetKey} fallback={props.fallback ?? null}>
      <CalciteOpenUiRendererInner {...props} />
    </OpenUiErrorBoundary>
  );
}

function CalciteOpenUiRendererInner(props: CalciteOpenUiRendererProps) {
  const {
    artifact,
    mode = "interactive",
    streaming = false,
    state: controlledState,
    onStateChange,
    onAction,
    busy = false,
    fallback = null,
    testId = "calcite-openui-renderer",
  } = props;
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string) => pickLocale(locale, zh, en), [locale]);
  const readOnly = mode === "replay";

  const [internalState, setInternalState] = useState<Record<string, unknown>>(() => ({
    ...(artifact.interactionState ?? {}),
  }));

  useEffect(() => {
    if (controlledState !== undefined) return;
    setInternalState({ ...(artifact.interactionState ?? {}) });
  }, [artifact.dsl, artifact.interactionState, controlledState]);

  const activeState = controlledState ?? internalState;

  const updateState = useCallback(
    (updater: (prev: Record<string, unknown>) => Record<string, unknown>) => {
      if (readOnly) return;
      if (controlledState !== undefined) {
        onStateChange?.(updater(controlledState));
      } else {
        setInternalState((prev) => {
          const next = updater(prev);
          onStateChange?.(next);
          return next;
        });
      }
    },
    [controlledState, onStateChange, readOnly],
  );

  const evalResult = useMemo(
    () => evaluateUiArtifact(artifact, activeState, { streaming }),
    [artifact, activeState, streaming],
  );

  const hasFatal = evalResult.diagnostics.some((d) => d.severity === "error");
  if (!evalResult.root || (hasFatal && !streaming)) {
    return <>{fallback}</>;
  }

  const renderNode = (node: UiResolvedNode): ReactNode => {
    if (!isResolvedNode(node)) return null;
    switch (node.component) {
      case "Pending":
        return <div key={node.id} className="openui-pending" aria-busy="true" />;

      case "Unknown":
        return (
          <div key={node.id} className="openui-callout tone-warn">
            <UiIcon name="alert" size={14} />
            <span>
              {L(
                `未注册组件「${node.rawComponent ?? "Unknown"}」已安全跳过`,
                `Unregistered component "${node.rawComponent ?? "Unknown"}" skipped safely`,
              )}
            </span>
          </div>
        );

      case "Stack": {
        const dir = node.props.direction === "horizontal" ? "dir-horizontal" : "";
        const gap = node.props.gap === "sm" ? "gap-sm" : node.props.gap === "lg" ? "gap-lg" : "gap-md";
        return (
          <div key={node.id} className={`openui-stack ${dir} ${gap}`}>
            {node.children.map(renderNode)}
          </div>
        );
      }

      case "Grid": {
        const cols = Number(node.props.cols);
        const colClass = cols === 2 ? "cols-2" : cols === 3 ? "cols-3" : cols === 4 ? "cols-4" : "";
        return (
          <div key={node.id} className={`openui-grid ${colClass}`}>
            {node.children.map(renderNode)}
          </div>
        );
      }

      case "Card": {
        const title = asString(node.props.title);
        const subtitle = asString(node.props.subtitle);
        const tone = asTone(node.props.tone);
        return (
          <section key={node.id} className={`openui-card tone-${tone}`}>
            {(title || subtitle) && (
              <div className="openui-card-head">
                <div>
                  {title && <h4 className="openui-card-title">{title}</h4>}
                  {subtitle && <p className="openui-card-sub">{subtitle}</p>}
                </div>
              </div>
            )}
            {node.children.map(renderNode)}
          </section>
        );
      }

      case "Section": {
        const title = asString(node.props.title);
        const subtitle = asString(node.props.subtitle);
        const badge = asString(node.props.badge);
        const tone = asTone(node.props.tone);
        return (
          <div key={node.id} className="openui-section">
            <div>
              {title && <h4 className="openui-section-title">{title}</h4>}
              {subtitle && <p className="openui-section-sub">{subtitle}</p>}
            </div>
            {badge && <span className={`openui-badge tone-${tone}`}>{badge}</span>}
          </div>
        );
      }

      case "Tabs": {
        const rawTabs = Array.isArray(node.props.tabs) ? node.props.tabs : [];
        const tabs = rawTabs
          .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === "object"))
          .map((t, i) => ({
            id: asString(t.id, `tab_${i}`),
            label: asString(t.label, `Tab ${i + 1}`),
            content: t.content,
          }));
        if (tabs.length === 0) return null;
        const stateKey = asString(node.props.stateKey, `_tabs_${node.id}`);
        const currentTab = asString(activeState[stateKey], asString(node.props.defaultTab, tabs[0]!.id));
        const active = tabs.find((t) => t.id === currentTab) ?? tabs[0]!;
        return (
          <div key={node.id} className="openui-stack gap-sm">
            <div className="openui-tabs-bar" role="tablist">
              {tabs.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={tab.id === active.id}
                  className={`openui-tab-btn ${tab.id === active.id ? "is-active" : ""}`}
                  onClick={() => updateState((prev) => ({ ...prev, [stateKey]: tab.id }))}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            <div>
              {isResolvedNode(active.content)
                ? renderNode(active.content)
                : <MarkdownView compact content={asString(active.content)} />}
            </div>
          </div>
        );
      }

      case "MetricRow":
        return (
          <div key={node.id} className="openui-metric-row">
            {node.children.map(renderNode)}
          </div>
        );

      case "Metric": {
        const label = asString(node.props.label);
        const value = asString(node.props.value, "—");
        const delta = asString(node.props.delta);
        const hint = asString(node.props.hint);
        const subText = delta || hint;
        const tone = asTone(node.props.tone);
        return (
          <div key={node.id} className={`openui-metric tone-${tone}`}>
            <span className="openui-metric-label" title={label}>{label}</span>
            <strong className="openui-metric-value">{value}</strong>
            {subText && <span className="openui-metric-delta" title={subText}>{subText}</span>}
          </div>
        );
      }

      case "BarChart":
        return (
          <BarChartWidget
            key={node.id}
            rawItems={node.props.items}
            title={asString(node.props.title)}
            unit={asString(node.props.unit)}
            max={node.props.max}
            L={L}
          />
        );

      case "ProgressBar":
        return (
          <ProgressBarWidget
            key={node.id}
            label={asString(node.props.label)}
            value={Number(node.props.value) || 0}
            max={Number(node.props.max) > 0 ? Number(node.props.max) : 100}
            unit={asString(node.props.unit)}
            tone={asTone(node.props.tone)}
          />
        );

      case "DataTable":
        return (
          <DataTableWidget
            key={node.id}
            rows={Array.isArray(node.props.rows) ? (node.props.rows as Array<Record<string, unknown>>) : []}
            columns={Array.isArray(node.props.columns) ? (node.props.columns as Array<{ key: string; label: string }>) : undefined}
            sortable={Boolean(node.props.sortable)}
            filterable={Boolean(node.props.filterable)}
            emptyText={asString(node.props.emptyText)}
            readOnly={readOnly}
            L={L}
          />
        );

      case "DiffBlock":
        return (
          <DiffBlockWidget
            key={node.id}
            title={asString(node.props.title)}
            before={asString(node.props.before)}
            after={asString(node.props.after)}
            beforeLabel={asString(node.props.beforeLabel, L("变更前", "Before"))}
            afterLabel={asString(node.props.afterLabel, L("变更后", "After"))}
          />
        );

      case "OptionCompare":
        return (
          <OptionCompareWidget
            key={node.id}
            title={asString(node.props.title)}
            rawList={node.props.optionsList}
            stateKey={asString(node.props.stateKey, "selectedOption")}
            multiple={Boolean(node.props.multiple)}
            activeState={activeState}
            updateState={updateState}
            readOnly={readOnly}
          />
        );

      case "VerdictList":
        return (
          <VerdictListWidget
            key={node.id}
            title={asString(node.props.title)}
            rawItems={node.props.items}
            stateKey={asString(node.props.stateKey, "itemDecisions")}
            allowPartial={node.props.allowPartial !== false}
            activeState={activeState}
            updateState={updateState}
            readOnly={readOnly}
            L={L}
          />
        );

      case "EvidenceRef":
        return (
          <EvidenceRefWidget
            key={node.id}
            label={asString(node.props.label)}
            refId={asString(node.props.ref)}
            excerpt={asString(node.props.excerpt)}
            status={asString(node.props.status, "info")}
          />
        );

      case "TextInput": {
        const label = asString(node.props.label);
        const stateKey = asString(node.props.stateKey, node.id);
        const placeholder = asString(node.props.placeholder);
        const multiline = Boolean(node.props.multiline);
        const value = asString(activeState[stateKey], asString(node.props.defaultValue));
        return (
          <label key={node.id} className="openui-field">
            {label && <span className="openui-field-label">{label}</span>}
            {multiline ? (
              <textarea
                className="openui-textarea"
                rows={2}
                disabled={readOnly}
                value={value}
                placeholder={placeholder}
                onChange={(e) => updateState((prev) => ({ ...prev, [stateKey]: e.target.value }))}
              />
            ) : (
              <input
                className="openui-input"
                type="text"
                disabled={readOnly}
                value={value}
                placeholder={placeholder}
                onChange={(e) => updateState((prev) => ({ ...prev, [stateKey]: e.target.value }))}
              />
            )}
          </label>
        );
      }

      case "NumberInput": {
        const label = asString(node.props.label);
        const stateKey = asString(node.props.stateKey, node.id);
        const rawVal = activeState[stateKey] ?? node.props.defaultValue ?? "";
        const unit = asString(node.props.unit);
        return (
          <label key={node.id} className="openui-field">
            {label && (
              <span className="openui-field-label">
                {label}{unit ? ` (${unit})` : ""}
              </span>
            )}
            <input
              className="openui-input"
              type="number"
              disabled={readOnly}
              min={typeof node.props.min === "number" ? node.props.min : undefined}
              max={typeof node.props.max === "number" ? node.props.max : undefined}
              step={typeof node.props.step === "number" ? node.props.step : undefined}
              value={String(rawVal)}
              onChange={(e) => {
                const parsed = e.target.value === "" ? "" : Number(e.target.value);
                updateState((prev) => ({ ...prev, [stateKey]: parsed }));
              }}
            />
          </label>
        );
      }

      case "Toggle": {
        const label = asString(node.props.label);
        const stateKey = asString(node.props.stateKey, node.id);
        const desc = asString(node.props.description);
        const checked = Boolean(activeState[stateKey] ?? node.props.defaultValue);
        return (
          <div key={node.id} className="openui-toggle-row">
            <div style={{ display: "grid", gap: 2 }}>
              <strong style={{ fontSize: 12 }}>{label}</strong>
              {desc && <span style={{ fontSize: 11, color: "var(--text-2)" }}>{desc}</span>}
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={checked}
              disabled={readOnly}
              className={`btn small ${checked ? "primary" : "ghost"}`}
              onClick={() => updateState((prev) => ({ ...prev, [stateKey]: !checked }))}
            >
              {checked ? L("已开启", "On") : L("已关闭", "Off")}
            </button>
          </div>
        );
      }

      case "Select": {
        const label = asString(node.props.label);
        const stateKey = asString(node.props.stateKey, node.id);
        const rawChoices = Array.isArray(node.props.choices) ? node.props.choices : [];
        const options = rawChoices
          .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === "object"))
          .map((c) => ({ value: asString(c.value), label: asString(c.label, asString(c.value)) }))
          .filter((c) => c.value.length > 0);
        const value = asString(activeState[stateKey], asString(node.props.defaultValue, options[0]?.value ?? ""));
        return (
          <div key={node.id} className="openui-field">
            {label && <span className="openui-field-label">{label}</span>}
            <CalciteSelect
              value={value}
              options={options}
              disabled={readOnly}
              ariaLabel={label || stateKey}
              placeholder={asString(node.props.placeholder)}
              onValueChange={(next) => updateState((prev) => ({ ...prev, [stateKey]: next }))}
            />
          </div>
        );
      }

      case "ActionBar": {
        const hint = asString(node.props.hint);
        return (
          <div key={node.id} className="openui-action-bar">
            {hint && <span style={{ marginRight: "auto", fontSize: 11, color: "var(--text-2)" }}>{hint}</span>}
            {node.children.map(renderNode)}
          </div>
        );
      }

      case "Button": {
        const label = asString(node.props.label, L("执行", "Action"));
        const action = asString(node.props.action, "submit_form");
        const variant = asString(node.props.variant, "ghost");
        const className =
          variant === "primary"
            ? "btn small primary"
            : variant === "danger"
              ? "btn small danger"
              : "btn small ghost";
        return (
          <button
            key={node.id}
            type="button"
            disabled={readOnly || busy}
            data-testid={`openui-btn-${action}`}
            className={className}
            onClick={() =>
              onAction?.({
                action,
                value: node.props.value,
                label,
                state: { ...activeState },
              })
            }
          >
            {label}
          </button>
        );
      }

      case "Markdown":
        return <MarkdownView key={node.id} compact={node.props.compact !== false} content={asString(node.props.content)} />;

      case "Callout": {
        const title = asString(node.props.title);
        const body = asString(node.props.body);
        const tone = asTone(node.props.tone);
        const iconName =
          tone === "danger" || tone === "warn" ? "alert" : tone === "success" ? "check" : "sparkles";
        return (
          <div key={node.id} className={`openui-callout tone-${tone}`}>
            <UiIcon name={iconName} size={14} />
            <div style={{ display: "grid", gap: 2 }}>
              {title && <strong style={{ fontSize: 12 }}>{title}</strong>}
              {body && <span style={{ fontSize: 11.5, color: "var(--text-2)" }}>{body}</span>}
            </div>
          </div>
        );
      }

      case "Badge":
        return (
          <span key={node.id} className={`openui-badge tone-${asTone(node.props.tone)}`}>
            {asString(node.props.text)}
          </span>
        );

      case "Divider":
        return <DividerWidget key={node.id} label={asString(node.props.label) || undefined} />;

      case "Accordion":
        return (
          <AccordionWidget
            key={node.id}
            items={node.props.items}
            multiple={Boolean(node.props.multiple)}
            renderChild={renderNode}
          />
        );

      case "KeyValue":
        return (
          <KeyValueWidget
            key={node.id}
            items={node.props.items}
            cols={Number(node.props.cols) === 2 ? 2 : 1}
            title={asString(node.props.title) || undefined}
            L={L}
          />
        );

      case "Steps":
        return (
          <StepsWidget
            key={node.id}
            items={node.props.items}
            title={asString(node.props.title) || undefined}
          />
        );

      case "CodeBlock":
        return (
          <CodeBlockWidget
            key={node.id}
            code={asString(node.props.code)}
            lang={asString(node.props.lang) || undefined}
            title={asString(node.props.title) || undefined}
            copyable={node.props.copyable !== false}
            maxLines={typeof node.props.maxLines === "number" ? node.props.maxLines : undefined}
            L={L}
          />
        );

      case "TagList":
        return (
          <TagListWidget
            key={node.id}
            tags={node.props.tags}
            label={asString(node.props.label) || undefined}
          />
        );

      case "LineChart":
        return (
          <LineChartWidget
            key={node.id}
            items={node.props.items}
            title={asString(node.props.title) || undefined}
            unit={asString(node.props.unit) || undefined}
            series={node.props.series}
          />
        );

      case "ChoiceGroup":
        return (
          <ChoiceGroupWidget
            key={node.id}
            label={asString(node.props.label) || undefined}
            stateKey={asString(node.props.stateKey, node.id)}
            choices={node.props.choices}
            multiple={Boolean(node.props.multiple)}
            defaultValue={node.props.defaultValue}
            activeState={activeState}
            updateState={updateState}
            readOnly={readOnly}
          />
        );

      case "Checklist":
        return (
          <ChecklistWidget
            key={node.id}
            items={node.props.items}
            stateKey={asString(node.props.stateKey, "checkedItems")}
            title={asString(node.props.title) || undefined}
            activeState={activeState}
            updateState={updateState}
            readOnly={readOnly}
          />
        );

      case "Slider":
        return (
          <SliderWidget
            key={node.id}
            label={asString(node.props.label) || undefined}
            stateKey={asString(node.props.stateKey, node.id)}
            min={typeof node.props.min === "number" ? node.props.min : undefined}
            max={typeof node.props.max === "number" ? node.props.max : undefined}
            step={typeof node.props.step === "number" ? node.props.step : undefined}
            unit={asString(node.props.unit) || undefined}
            defaultValue={typeof node.props.defaultValue === "number" ? node.props.defaultValue : undefined}
            activeState={activeState}
            updateState={updateState}
            readOnly={readOnly}
          />
        );

      case "MediaPreview":
        return (
          <MediaPreviewWidget
            key={node.id}
            title={asString(node.props.title)}
            rawItems={node.props.items}
          />
        );
    }
  };

  return (
    <div
      className={`openui-root ${readOnly ? "is-replay" : ""}`}
      data-testid={testId}
      data-openui-mode={mode}
    >
      {readOnly && (
        <div className="openui-replay-banner" data-testid="openui-replay-banner">
          <UiIcon name="history" size={12} />
          <span>{L("审计回放 · 已冻结的历史交互视图（只读）", "Audit Replay · Frozen Interactive Snapshot (Read-only)")}</span>
        </div>
      )}
      {renderNode(evalResult.root)}
    </div>
  );
}
