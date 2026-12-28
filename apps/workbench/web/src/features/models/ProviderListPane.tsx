/**
 * U07 · 已载入模型池视图（ProviderListPane）：分组渲染已载入模型卡片与默认模型操作。
 */
import type {
  ModelDefaultsConfig,
  TestConnectionResult,
} from "../../types.ts";
import type { LoadedModelCatalogItem } from "../../components/wave3-ui-logic.ts";
import { CalciteMenu } from "../../components/CalciteUi.tsx";
import { GroupClassSummary, ModelClassBadges, ModelClassFilterBar, modelRowLegacyClass } from "../../components/ModelClassBadges.tsx";
import { modelClassKey, type ModelClassFilter, type buildModelClassMap } from "../../lib/model-class-view.ts";
import { UiIcon } from "../../components/icons.tsx";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import {
  SPECIAL_CATEGORY_BADGE,
  modelMetaKey,
  type GeneralModelMeta,
  type SpecialModelCategory,
} from "../../lib/model-settings-prefs.ts";
import {
  SPECIAL_CATEGORY_ICONS,
  localizeProtocolDisplay,
  testKeyOf,
} from "./ProviderFormHelpers.ts";

export interface LoadedModelGroup {
  providerId: string;
  providerName: string;
  api?: string;
  models: LoadedModelCatalogItem[];
}

export interface ProviderListPaneProps {
  loadedGroups: LoadedModelGroup[];
  visibleLoadedModels: LoadedModelCatalogItem[];
  hiddenSpecialModels: LoadedModelCatalogItem[];
  classMap: ReturnType<typeof buildModelClassMap>;
  classFilter: ModelClassFilter;
  classCounts: ReturnType<typeof import("../../lib/model-class-view.ts").countModelClassFilters>;
  onClassFilterChange: (next: ModelClassFilter) => void;
  rankingAttributionVisible: boolean;
  draftDefaults: ModelDefaultsConfig;
  selectedModelKey?: string;
  onSelectModel?: (providerId: string, modelId: string) => void;
  modelMetaMap?: Readonly<Record<string, GeneralModelMeta>>;
  manualTierOf: (m: { providerId: string; id: string }) => string | undefined;
  resolveSpecialCategory: (providerId: string, modelId: string, modelName?: string) => SpecialModelCategory | null;
  loadedBusyKey: string | null;
  testingKey: string | null;
  testResults: Record<string, TestConnectionResult>;
  onApplyDefaults: (patch: Partial<ModelDefaultsConfig>) => void;
  onRunTest: (providerId: string, modelId: string) => void;
  onRemoveLoadedModel: (providerId: string, modelId: string) => void;
  locale: LocaleId;
}

export function ProviderListPane(props: ProviderListPaneProps) {
  const { locale, classMap, draftDefaults } = props;
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  return (
    <section
      data-testid="loaded-models-section"
      style={{
        marginTop: 12,
        border: "1px solid var(--border)",
        background: "var(--surface-1)",
        color: "var(--text-1)",
        borderRadius: 10,
        padding: "10px 12px",
      }}
    >
      <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
        <span className="eyebrow">{L("已载入模型池", "Loaded Model Pool")}</span>
        <strong style={{ fontSize: 12 }}>{L("节点与 AI 助手可直接选用", "Ready for nodes & AI Assistant")}</strong>
        <span className="mono subtle" style={{ fontSize: 9, marginLeft: "auto" }}>
          {L(`${props.visibleLoadedModels.length} 个`, `${props.visibleLoadedModels.length}`)}
        </span>
      </div>

      {props.visibleLoadedModels.length > 0 && (
        <ModelClassFilterBar value={props.classFilter} counts={props.classCounts} onChange={props.onClassFilterChange} />
      )}
      {props.rankingAttributionVisible && (
        <a
          className="mc-attribution"
          style={{ display: "inline-block", marginLeft: 0, marginTop: 6 }}
          href="https://artificialanalysis.ai/"
          target="_blank"
          rel="noreferrer noopener"
          data-testid="model-ranking-attribution"
        >
          {L("AA 徽章 = 智能指数，数据来源 Artificial Analysis", "AA badge = Intelligence Index · Data by Artificial Analysis")}
        </a>
      )}

      {props.visibleLoadedModels.length === 0 ? (
        <p className="hint" style={{ margin: "10px 0 2px", lineHeight: 1.7 }}>
          {props.hiddenSpecialModels.length > 0
            ? L(
                `当前已载入的 ${props.hiddenSpecialModels.length} 个模型均属于绘画 / 音乐 / 3D / 语音特殊模态，已自动归类至「特殊模型管理」。如需对话模型，请前往「添加厂商」勾选或接入。`,
                `All ${props.hiddenSpecialModels.length} loaded model(s) are special-modality models and have been routed to "Special Models".`,
              )
            : L(
                "还没有载入任何可用模型。请点击上方或下方「+ 添加提供商 / 兼容端点」按钮，搜索内置厂商填入 API Key，或添加 OpenAI 兼容中转端点。",
                "No loaded models yet. Click \"+ Add Provider / Compatible Endpoint\" to enter a built-in provider API key or add an OpenAI-compatible endpoint.",
              )}
        </p>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 10 }}>
          {props.loadedGroups.length === 0 && (
            <p className="hint" data-testid="model-class-filter-empty" style={{ margin: "4px 0" }}>
              {L("没有符合当前分类筛选的模型，点击「全部」查看所有已载入模型。", "No models match this class filter. Choose \"All\" to see every loaded model.")}
            </p>
          )}
          {props.loadedGroups.map((group) => (
            <div key={group.providerId} data-loaded-provider={group.providerId}>
              <div style={{ display: "flex", gap: 8, alignItems: "baseline", flexWrap: "wrap" }}>
                <b style={{ fontSize: 12 }}>{group.providerName}</b>
                <span className="mono subtle" style={{ fontSize: 9 }}>
                  {L(`${group.models.length} 个已载入`, `${group.models.length} loaded`)}
                </span>
                <GroupClassSummary models={group.models} classMap={classMap} manualTierOf={props.manualTierOf} />
              </div>
              <div style={{ display: "grid", gap: 6, marginTop: 6 }}>
                {group.models.map((model) => {
                  const key = testKeyOf(model.providerId, model.id);
                  const result = props.testResults[key];
                  const busy = props.loadedBusyKey === model.providerId || props.testingKey === key;
                  const isDefaultExec =
                    draftDefaults.defaultProviderId === model.providerId
                    && draftDefaults.defaultModelId === model.id;
                  const metaKey = modelMetaKey(model.providerId, model.id);
                  const meta = props.modelMetaMap?.[metaKey];
                  const specialCat = props.resolveSpecialCategory(model.providerId, model.id, model.name);
                  const specialBadge = specialCat ? SPECIAL_CATEGORY_BADGE[specialCat] : null;
                  const isSelected = Boolean(props.selectedModelKey && props.selectedModelKey === metaKey);
                  const selectable = Boolean(props.onSelectModel);
                  return (
                    <div
                      key={model.id}
                      className={modelRowLegacyClass(classMap.get(modelClassKey(model.providerId, model.id)))}
                      data-testid="loaded-model-card"
                      data-model-id={model.id}
                      data-selected={isSelected ? "true" : undefined}
                      onClick={selectable ? () => props.onSelectModel?.(model.providerId, model.id) : undefined}
                      style={{
                        display: "flex",
                        gap: 8,
                        alignItems: "center",
                        flexWrap: "wrap",
                        border: isSelected
                          ? "1px solid var(--accent, var(--primary-bg))"
                          : "1px solid var(--border)",
                        background: isSelected
                          ? "color-mix(in srgb, var(--accent, var(--primary-bg)) 10%, var(--surface-2))"
                          : "var(--surface-2)",
                        color: "var(--text-1)",
                        borderRadius: 8,
                        padding: "7px 9px",
                        cursor: selectable ? "pointer" : "default",
                      }}
                    >
                      <div style={{ flex: "1 1 220px", minWidth: 0 }}>
                        <div style={{ display: "flex", gap: 6, alignItems: "baseline", flexWrap: "wrap" }}>
                          <b style={{ fontSize: 11 }}>{model.name}</b>
                          <span className="mono subtle" style={{ fontSize: 9, overflow: "hidden", textOverflow: "ellipsis" }}>
                            {model.id}
                          </span>
                          {model.reasoning && <span className="tag yellow" style={{ fontSize: 8 }}>reasoning</span>}
                          {specialCat && specialBadge && (
                            <span
                              className="tag yellow"
                              data-testid="special-modality-badge"
                              style={{ fontSize: 8, display: "inline-flex", alignItems: "center", gap: 3 }}
                            >
                              <UiIcon name={SPECIAL_CATEGORY_ICONS[specialCat]} size={9} />
                              {locale === "en-US" ? specialBadge.fullEn : specialBadge.fullZh}
                            </span>
                          )}
                          <ModelClassBadges view={classMap.get(modelClassKey(model.providerId, model.id))} manualTier={meta?.tier} />
                          {meta?.thinkingOverride && meta.thinkingOverride !== "inherit" && (
                            <span className="tag" style={{ fontSize: 8 }}>
                              {L(`思考:${meta.thinkingOverride}`, `think:${meta.thinkingOverride}`)}
                            </span>
                          )}
                          {meta && meta.headers.length > 0 && (
                            <span className="tag mono" style={{ fontSize: 8 }}>
                              {L(`请求头×${meta.headers.length}`, `hdr×${meta.headers.length}`)}
                            </span>
                          )}
                          {meta?.tags.map((tag) => (
                            <span key={tag} className="tag" style={{ fontSize: 8 }}>{tag}</span>
                          ))}
                        </div>
                        <div className="mono subtle" style={{ fontSize: 9, marginTop: 2 }}>
                          {group.providerName}
                          {model.contextWindow > 0 ? L(` · 上下文 ${Math.round(model.contextWindow / 1000)}k`, ` · ${Math.round(model.contextWindow / 1000)}k ctx`) : ""}
                          {model.cost ? ` · $${model.cost.input}/$${model.cost.output}` : ""}
                        </div>
                        <div className="mono subtle" style={{ fontSize: 9, marginTop: 1 }}>
                          {L("协议", "Protocol")} · {localizeProtocolDisplay(group.api, locale)}
                        </div>
                      </div>
                      <div
                        style={{ display: "flex", gap: 5, flexWrap: "wrap", alignItems: "center" }}
                        onClick={(event) => event.stopPropagation()}
                      >
                        <button
                          type="button"
                          className={`btn tiny ${isDefaultExec ? "is-default-model-badge" : "primary"}`}
                          disabled={busy || isDefaultExec}
                          onClick={() => props.onApplyDefaults({ defaultProviderId: model.providerId, defaultModelId: model.id })}
                        >
                          {isDefaultExec ? <><UiIcon name="check" size={9} /> {L("当前默认", "Default")}</> : L("设为默认执行", "Set as Default")}
                        </button>
                        <CalciteMenu
                          testId="loaded-model-more-menu"
                          items={[
                            {
                              key: "copilot-default",
                              label: L("设为 AI 助手默认", "Set as Assistant Default"),
                              disabled: busy,
                              onSelect: () => props.onApplyDefaults({ copilotProviderId: model.providerId, copilotModelId: model.id }),
                            },
                            {
                              key: "test",
                              label: props.testingKey === key ? L("测速中…", "Testing…") : L("测速", "Test Speed"),
                              disabled: busy,
                              onSelect: () => props.onRunTest(model.providerId, model.id),
                            },
                            { kind: "separator", key: "sep" },
                            {
                              key: "remove",
                              label: L("从已载入池移除", "Remove from Pool"),
                              danger: true,
                              disabled: busy,
                              onSelect: () => props.onRemoveLoadedModel(model.providerId, model.id),
                            },
                          ]}
                          trigger={(
                            <button type="button" className="btn tiny" aria-label={L("更多操作", "More actions")} disabled={busy} style={{ minWidth: 28, fontWeight: 700 }}>
                              <UiIcon name="more-horizontal" size={13} />
                            </button>
                          )}
                        />
                        <span data-testid="remove-loaded-model-btn" hidden aria-hidden="true" />
                      </div>
                      {result && (
                        <span
                          className={`conn-test-badge ${result.ok ? "ok" : "err"}`}
                          role="status"
                          style={{
                            fontFamily: "var(--mono)",
                            fontSize: 9,
                            padding: "3px 6px",
                            border: "1px solid",
                            borderColor: result.ok ? "var(--green)" : "var(--red)",
                            color: result.ok ? "var(--green)" : "var(--red)",
                          }}
                        >
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                            <UiIcon name={result.ok ? "check-circle" : "x-circle"} size={10} />
                            {result.ok
                              ? `${L("连通", "Connected")} · ${result.latencyMs}ms${result.routeUsed ? ` · ${result.routeUsed === "proxy" ? L("代理", "Proxy") : L("直连", "Direct")}` : ""}${result.replyPreview ? ` · "${result.replyPreview}"` : ""}`
                              : result.error ?? L("失败", "Failed")}
                          </span>
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
