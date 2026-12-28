/**
 * U07 · 全站统一 ModelSelector（基于 CalciteSelect + ModelClassBadges + 可用性/额度徽章）
 * 与 U07#commander-default 指挥官默认模型选择器。
 */
import { useMemo } from "react";
import type { ModelCatalogItem } from "../../types.ts";
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import { ModelClassBadges } from "../../components/ModelClassBadges.tsx";
import { buildModelClassMap, modelClassKey } from "../../lib/model-class-view.ts";
import { pickLocale, useLocale } from "../../lib/i18n.ts";

export interface ModelAvailabilityBadgeInfo {
  status: "available" | "quota_wait" | "unknown";
  reason?: string;
  resetAtMs?: number;
}

export interface CommanderDefaultValue {
  providerId: string;
  modelId: string;
}

export interface AmbiguousNodeNotice {
  nodeId: string;
  label?: string;
  provider?: string;
  model?: string;
}

export interface ModelSelectorProps {
  models: readonly ModelCatalogItem[];
  value: string;
  ariaLabel: string;
  testId?: string;
  disabled?: boolean;
  /** 允许空值选项（如「沿用原有设置」/「跟随默认」）。 */
  emptyLabel?: string;
  /** 可选可用性/配额等待映射（键为 providerId::modelId）。 */
  availabilityByKey?: Readonly<Record<string, ModelAvailabilityBadgeInfo>>;
  /** 可选：展示强推理候选推荐标签（仅作参考，不自动覆写用户选择）。 */
  showReasoningHint?: boolean;
  /** 可选：在下方渲染选中项的 ModelClassBadges 与可用性状态。 */
  showSelectedBadges?: boolean;
  /** 选中项变化回调（值格式为 providerId::modelId，空串表示清空）。 */
  onChange: (value: string, selection: CommanderDefaultValue | null) => void;
}

export function encodeModelSelection(selection?: CommanderDefaultValue | null): string {
  if (!selection || !selection.providerId || !selection.modelId) return "";
  return `${selection.providerId}::${selection.modelId}`;
}

export function decodeModelSelection(encoded: string): CommanderDefaultValue | null {
  const trimmed = encoded.trim();
  if (!trimmed) return null;
  const idx = trimmed.indexOf("::");
  if (idx <= 0) return null;
  const providerId = trimmed.slice(0, idx).trim();
  const modelId = trimmed.slice(idx + 2).trim();
  if (!providerId || !modelId) return null;
  return { providerId, modelId };
}

export function ModelSelector(props: ModelSelectorProps) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const classMap = useMemo(() => buildModelClassMap(props.models), [props.models]);

  const options = useMemo(() => {
    const list: Array<{ value: string; label: string }> = [];
    if (props.emptyLabel !== undefined) {
      list.push({ value: "", label: props.emptyLabel });
    }
    for (const model of props.models) {
      const key = encodeModelSelection({ providerId: model.providerId, modelId: model.id });
      const avail = props.availabilityByKey?.[key];
      const availSuffix = avail?.status === "quota_wait"
        ? L(" · [额度等待]", " · [Quota Wait]")
        : avail?.status === "unknown"
          ? L(" · [未探测]", " · [Unprobed]")
          : "";
      const reasoningSuffix = props.showReasoningHint && model.reasoning
        ? L(" · [强推理候选]", " · [Reasoning]")
        : "";
      list.push({
        value: key,
        label: `${model.providerId} / ${model.name}${reasoningSuffix}${availSuffix}`,
      });
    }
    return list;
  }, [props.models, props.emptyLabel, props.availabilityByKey, props.showReasoningHint, locale]);

  const selected = useMemo(() => {
    const parsed = decodeModelSelection(props.value);
    if (!parsed) return undefined;
    return props.models.find((m) => m.providerId === parsed.providerId && m.id === parsed.modelId);
  }, [props.models, props.value]);

  const selectedAvailability = props.value ? props.availabilityByKey?.[props.value] : undefined;

  return (
    <div data-testid={props.testId ?? "unified-model-selector"} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <CalciteSelect
        value={props.value}
        ariaLabel={props.ariaLabel}
        disabled={props.disabled}
        options={options}
        onValueChange={(next) => props.onChange(next, decodeModelSelection(next))}
      />
      {props.showSelectedBadges !== false && selected && (
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <ModelClassBadges view={classMap.get(modelClassKey(selected.providerId, selected.id))} compact />
          {selectedAvailability?.status === "quota_wait" && (
            <span
              className="tag yellow"
              data-testid="model-selector-availability-badge"
              title={selectedAvailability.reason}
              style={{ fontSize: 8.5 }}
            >
              {L("共享额度已用尽 · 等待恢复", "Shared Quota Exhausted · Waiting")}
            </span>
          )}
          {selectedAvailability?.status === "available" && (
            <span
              className="tag green"
              data-testid="model-selector-availability-badge"
              style={{ fontSize: 8.5 }}
            >
              {L("可用", "Available")}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

export interface CommanderDefaultPickerProps {
  models: readonly ModelCatalogItem[];
  value: CommanderDefaultValue | null | undefined;
  disabled?: boolean;
  availabilityByKey?: Readonly<Record<string, ModelAvailabilityBadgeInfo>>;
  ambiguousNodes?: readonly AmbiguousNodeNotice[];
  onChange: (next: CommanderDefaultValue | null) => void;
}

/**
 * U07#commander-default：指挥官默认模型选择栏。
 * 默认值为 null（「沿用原有设置」），保留既有根助手覆盖继承链；
 * 仅用户显式选择后才会写入并生效。
 */
export function CommanderDefaultPicker(props: CommanderDefaultPickerProps) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const encoded = encodeModelSelection(props.value);

  return (
    <label
      className="field"
      data-testid="commander-default-model-picker"
      style={{ margin: 0, display: "flex", flexDirection: "column", gap: 4 }}
    >
      <span>{L("指挥官默认模型", "Commander Default Model")}</span>
      <ModelSelector
        testId="commander-default-model-select"
        models={props.models}
        value={encoded}
        ariaLabel={L("指挥官默认模型", "Commander default model")}
        disabled={props.disabled}
        emptyLabel={L("沿用原有设置", "Inherit existing settings")}
        availabilityByKey={props.availabilityByKey}
        showReasoningHint
        onChange={(_encoded, parsed) => props.onChange(parsed)}
      />
      <span className="hint" style={{ fontSize: 9, margin: 0 }}>
        {encoded
          ? L(
              "已启用独立默认：仅指挥官节点上明确手动指定的模型优先；预制件自带与自动填充值不会覆盖此设置。根助手换模型只影响助手自身。",
              "Standalone default active: only user-explicit commander overrides take precedence. Prefab/auto-filled values will not override this.",
            )
          : L(
              "默认沿用原有设置（包括根助手模型覆盖优先）。建议优先选择强推理候选；推荐排序变化不会改写已保存的选择。",
              "Inherits existing resolution chain (including root assistant override). Reasoning candidates are suggested as reference only.",
            )}
      </span>
      {props.ambiguousNodes && props.ambiguousNodes.length > 0 && (
        <div
          data-testid="commander-ambiguous-nodes-warning"
          role="status"
          style={{
            border: "1px solid var(--border)",
            background: "var(--surface-2)",
            borderRadius: 6,
            padding: "5px 8px",
            fontSize: 9,
          }}
        >
          <strong>
            {L(
              `检测到 ${props.ambiguousNodes.length} 个来源未知的指挥官节点，请确认是否保留其原配置：`,
              `${props.ambiguousNodes.length} commander node(s) have unknown provenance — confirm which to keep:`,
            )}
          </strong>
          <div className="mono subtle" style={{ marginTop: 2 }}>
            {props.ambiguousNodes.map((n) => n.label || n.nodeId).join(", ")}
          </div>
        </div>
      )}
    </label>
  );
}
