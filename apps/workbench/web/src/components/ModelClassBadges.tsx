import "../styles/model-class.css";
import { useLocale, pickLocale } from "../lib/i18n.ts";
import {
  MODEL_CLASS_FILTERS,
  countModelClassFilters,
  effectiveTier,
  isLegacyStatus,
  modelClassLabels,
  type ModelClassFilter,
  type ModelClassMap,
} from "../lib/model-class-view.ts";
import type { ModelClassificationView } from "../lib/model-classification.ts";

export interface ModelClassBadgesProps {
  view: ModelClassificationView | undefined;
  /** 用户在设置页手动标注的档位（优先于自动识别）。 */
  manualTier?: string;
  /** 不显示世代 / 模态等次要信息（用于狭窄的选择器）。 */
  compact?: boolean;
}

/**
 * 模型分类徽章：状态（推荐 / 预览 / 较旧 / 已弃用）+ 档位（旗舰 / 推理 / 均衡 / 高速）+ 世代 + 非对话模态。
 * “当前”状态不显示徽章以减少噪音；悬停提示给出自动识别依据与取代它的新模型。
 */
export function ModelClassBadges({ view, manualTier, compact }: ModelClassBadgesProps) {
  const [locale] = useLocale();
  if (!view) return null;
  const { tier, source } = effectiveTier(view.tier, manualTier);
  const labels = modelClassLabels(view, locale, tier);
  const showStatus = view.status !== "current";
  const reason = view.reason ?? "";
  const superseded = view.supersededBy ? pickLocale(locale, `；更新的同类模型：${view.supersededBy}`, `; newer: ${view.supersededBy}`) : "";
  return (
    <>
      {showStatus && (
        <span
          className={`mc-badge mc-status-${view.status}`}
          data-testid="model-status-badge"
          data-status={view.status}
          title={reason ? `${reason}${superseded}` : labels.status}
        >
          {labels.status}
        </span>
      )}
      {tier !== "unclassified" && (
        <span
          className={`mc-badge mc-tier-${tier}`}
          data-testid="model-tier-badge"
          data-tier={tier}
          title={source === "manual"
            ? pickLocale(locale, "手动标注的档位", "Manually assigned tier")
            : pickLocale(locale, "自动识别的档位（可在设置页覆写）", "Auto-detected tier (override in settings)")}
        >
          {labels.tier}
        </span>
      )}
      {view.ranking && view.ranking.intelligence !== null && (
        <span
          className="mc-badge mc-aa"
          data-testid="model-aa-badge"
          title={pickLocale(
            locale,
            `Artificial Analysis 智能指数 ${view.ranking.intelligence}（第 ${view.ranking.rank}/${view.ranking.total} 名）${view.ranking.releaseDate ? ` · 发布 ${view.ranking.releaseDate}` : ""} · 对应 ${view.ranking.matchedName}${view.ranking.match === "variant" ? "（取推理变体最高分）" : ""}`,
            `Artificial Analysis Intelligence Index ${view.ranking.intelligence} (#${view.ranking.rank} of ${view.ranking.total})${view.ranking.releaseDate ? ` · released ${view.ranking.releaseDate}` : ""} · matched ${view.ranking.matchedName}${view.ranking.match === "variant" ? " (best reasoning variant)" : ""}`,
          )}
        >
          AA {Math.round(view.ranking.intelligence)}
        </span>
      )}
      {!compact && view.generation && (
        <span className="mc-badge mc-gen mono" title={pickLocale(locale, `${labels.family} · 世代 ${view.generation}`, `${labels.family} · gen ${view.generation}`)}>
          v{view.generation}
        </span>
      )}
      {!compact && view.modality !== "chat" && (
        <span className="mc-badge mc-modality">{labels.modality}</span>
      )}
    </>
  );
}

export interface ModelClassFilterBarProps {
  value: ModelClassFilter;
  counts: Record<ModelClassFilter, number>;
  onChange: (next: ModelClassFilter) => void;
}

/** 模型分类过滤芯片：全部 / 推荐 / 旗舰 / 推理 / 均衡 / 高速 / 较旧，每项带计数，空项变淡。 */
export function ModelClassFilterBar({ value, counts, onChange }: ModelClassFilterBarProps) {
  const [locale] = useLocale();
  return (
    <div className="mc-filter-bar" role="group" aria-label={pickLocale(locale, "按模型分类筛选", "Filter models by class")} data-testid="model-class-filter">
      {MODEL_CLASS_FILTERS.map((item) => {
        const count = counts[item.id];
        const active = value === item.id;
        return (
          <button
            key={item.id}
            type="button"
            className={`mc-chip ${active ? "is-active" : ""} ${count === 0 && !active ? "is-empty" : ""}`}
            aria-pressed={active}
            data-testid={`model-class-chip-${item.id}`}
            onClick={() => onChange(active && item.id !== "all" ? "all" : item.id)}
          >
            {pickLocale(locale, item.zh, item.en)}
            <span className="mc-chip-count">{count}</span>
          </button>
        );
      })}
    </div>
  );
}

/** 厂商分组头的分类小结：旗舰 2 · 均衡 3 · 较旧 4（只列非零项）。 */
export function GroupClassSummary({
  models,
  classMap,
  manualTierOf,
}: {
  models: ReadonlyArray<{ providerId: string; id: string }>;
  classMap: ModelClassMap;
  manualTierOf?: (item: { providerId: string; id: string }) => string | undefined;
}) {
  const [locale] = useLocale();
  const counts = countModelClassFilters(models, classMap, manualTierOf);
  const parts = MODEL_CLASS_FILTERS.filter((f) => f.id !== "all" && counts[f.id] > 0);
  if (parts.length === 0) return null;
  return (
    <span className="mc-group-summary" data-testid="model-group-class-summary">
      {parts.map((f) => (
        <span key={f.id}>{pickLocale(locale, f.zh, f.en)} {counts[f.id]}</span>
      ))}
    </span>
  );
}

/** 供行样式使用：较旧 / 已失效（不建议使用）的模型整行变淡。 */
export function modelRowLegacyClass(view: ModelClassificationView | undefined): string | undefined {
  if (view?.status === "deprecated") return "model-row-legacy model-row-deprecated";
  return isLegacyStatus(view?.status) ? "model-row-legacy" : undefined;
}
