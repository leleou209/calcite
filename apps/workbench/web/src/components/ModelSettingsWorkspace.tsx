/**
 * 模型设置三页侧边栏工作区（对应设置界面推荐线框）：
 *
 * 右置设置内侧边栏菜单：
 * 1. 「一般模型管理」
 *    - 主区域：已有模型详情、启用/停用、测速、设默认与移除
 *    - 副区域 1：默认执行/助手/思考等级配置 + 当前选中模型自定义请求头与思考等级覆写
 *    - 副区域 2：模型水平分级（旗舰/推理/均衡/高速）、分类标签标注与排序调整
 * 2. 「添加厂商」
 *    - 主区域：已有厂商列表管理（启用/停用、API Key、模型勾选、连通测试、删除）
 *    - 副区域：账号订阅渠道（ChatGPT / Gemini / Claude）与新增提供商接入
 * 3. 「特殊模型管理」
 *    - 主区域：绘画 / 音乐 / 3D 生成 / 语音与识别 分类模型列表
 *    - 副区域 1：提供商与归属模型列表 + 导入本地模型
 *    - 副区域 2：选中特殊模型的默认参数与载入配置
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { DaemonTransport } from "../api/transport.ts";
import type { InteractionStore } from "../store/interaction-store.ts";
import type {
  ModelCatalogItem,
  ModelDefaultsConfig,
  ProviderSummary,
} from "../types.ts";
import {
  MODEL_TIER_OPTIONS,
  PRESET_MODEL_TAGS,
  SPECIAL_CATEGORY_BADGE,
  SPECIAL_CATEGORY_META,
  defaultGeneralModelMeta,
  modelMetaKey,
  readModelSettingsPrefs,
  resolveModelSpecialCategory,
  sortModelsByPrefs,
  writeModelSettingsPrefs,
  type GeneralModelMeta,
  type ModelSettingsPrefsSnapshot,
  type ModelSettingsSubpage,
  type ModelTierLevel,
  type SpecialModelCategory,
} from "../lib/model-settings-prefs.ts";
import { filterLoadedModels } from "./wave3-ui-logic.ts";
import { CalciteSelect } from "./CalciteUi.tsx";
import { ProviderMenu } from "./ProviderMenu.tsx";
import { ModelClassBadges } from "./ModelClassBadges.tsx";
import { ModelRankingsPanel } from "./ModelRankingsPanel.tsx";
import { buildModelClassMap, effectiveTier, modelClassKey, modelClassLabels } from "../lib/model-class-view.ts";
import { MODEL_AUTO_TAG_LABEL_EN, MODEL_AUTO_TAG_LABEL_ZH } from "../lib/model-classification.ts";
import { AccountChannelsSection } from "./AccountChannelsSection.tsx";
import { SettingsSubnavLayout, type SettingsSubnavItem } from "./SettingsSubnavLayout.tsx";
import { useSpecialModelsParts } from "./SpecialModelsWorkspace.tsx";
import { UiIcon } from "./icons.tsx";
import { pickLocale, useLocale, type LocaleId } from "../lib/i18n.ts";

export interface ModelSettingsWorkspaceProps {
  transport: DaemonTransport;
  providers: ProviderSummary[];
  models: ModelCatalogItem[];
  defaults: ModelDefaultsConfig;
  agentDir?: string;
  desktop: boolean;
  connection: { connected: boolean; baseUrl?: string };
  modelError: string | null;
  interactionStore: InteractionStore;
  onRefreshModels: () => Promise<void>;
  onSaveRouting: (patch: Partial<ModelDefaultsConfig>) => Promise<void>;
  onDefaultsChanged: (defaults: ModelDefaultsConfig) => void;
  /** 可选插槽：由 SettingsPage 注入默认路由下拉组，避免重复定义。 */
  routingControls?: ReactNode;
  /** 可选插槽：由 SettingsPage 注入右侧菜单底部的本地目录与连接信息。 */
  sidebarFooter?: ReactNode;
}

function localizeThinkingLevel(level: string, locale?: LocaleId): string {
  const map: Record<string, { zh: string; en: string }> = {
    inherit: { zh: "跟随全局默认", en: "Follow Global Default" },
    off: { zh: "关闭", en: "Off" },
    low: { zh: "轻度思考", en: "Low" },
    medium: { zh: "标准思考", en: "Medium" },
    high: { zh: "深度思考", en: "High" },
  };
  const pair = map[level];
  return pair ? pickLocale(locale, pair.zh, pair.en) : level;
}

export function ModelSettingsWorkspace(props: ModelSettingsWorkspaceProps) {
  const {
    transport,
    providers,
    models,
    defaults,
    agentDir,
    desktop,
    connection,
    modelError,
    interactionStore,
    onRefreshModels,
    onSaveRouting,
    onDefaultsChanged,
  } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const [prefs, setPrefs] = useState<ModelSettingsPrefsSnapshot>(() => readModelSettingsPrefs());
  const [selectedModelKey, setSelectedModelKey] = useState<string | null>(null);
  const [headerKeyDraft, setHeaderKeyDraft] = useState("");
  const [headerValDraft, setHeaderValDraft] = useState("");
  const [customTagDraft, setCustomTagDraft] = useState("");
  const [jumpToProviderId, setJumpToProviderId] = useState<string | null>(null);

  const updatePrefs = (updater: (prev: ModelSettingsPrefsSnapshot) => ModelSettingsPrefsSnapshot): void => {
    setPrefs((prev) => {
      const next = updater(prev);
      writeModelSettingsPrefs(next);
      return next;
    });
  };

  const activeSubpage = prefs.activeSubpage;
  const setActiveSubpage = (sub: ModelSettingsSubpage): void => {
    updatePrefs((prev) => ({ ...prev, activeSubpage: sub }));
  };

  const resolveSpecialCategory = (providerId: string, modelId: string, modelName = ""): SpecialModelCategory | null =>
    resolveModelSpecialCategory(providerId, modelId, modelName, prefs);

  /** 自动分类（daemon 下发，缺失时前端同算法补算）：排序、徽章、自动档位 / 标签的唯一来源。 */
  const classMap = useMemo(() => buildModelClassMap(models), [models]);

  const loadedModels = useMemo(() => {
    const raw = filterLoadedModels(models);
    return sortModelsByPrefs(raw, prefs.generalMeta, classMap);
  }, [models, prefs.generalMeta, classMap]);

  /** 一般模型管理页严格排除绘画/音乐/3D/语音等特殊模态模型。 */
  const generalLoadedModels = useMemo(
    () => loadedModels.filter((m) => resolveModelSpecialCategory(m.providerId, m.id, m.name, prefs) === null),
    [loadedModels, prefs.categoryOverrides],
  );

  const loadedProviderIds = useMemo(() => new Set(loadedModels.map((m) => m.providerId)), [loadedModels]);
  const readyProviderList = useMemo(
    () => providers.filter((p) => loadedProviderIds.has(p.id)),
    [providers, loadedProviderIds],
  );
  const readyProvidersCount = readyProviderList.length;

  useEffect(() => {
    if (generalLoadedModels.length === 0) return;
    if (selectedModelKey && generalLoadedModels.some((m) => modelMetaKey(m.providerId, m.id) === selectedModelKey)) {
      return;
    }
    const defKey = defaults.defaultProviderId && defaults.defaultModelId
      ? modelMetaKey(defaults.defaultProviderId, defaults.defaultModelId)
      : null;
    const initial = (defKey && generalLoadedModels.find((m) => modelMetaKey(m.providerId, m.id) === defKey))
      ?? generalLoadedModels[0];
    if (initial) setSelectedModelKey(modelMetaKey(initial.providerId, initial.id));
  }, [generalLoadedModels, selectedModelKey, defaults.defaultProviderId, defaults.defaultModelId]);

  const selectedModel = useMemo(
    () => generalLoadedModels.find((m) => modelMetaKey(m.providerId, m.id) === selectedModelKey) ?? generalLoadedModels[0],
    [generalLoadedModels, selectedModelKey],
  );

  const selectedMeta: GeneralModelMeta = useMemo(() => {
    if (!selectedModel) return defaultGeneralModelMeta();
    return prefs.generalMeta[modelMetaKey(selectedModel.providerId, selectedModel.id)] ?? defaultGeneralModelMeta();
  }, [selectedModel, prefs.generalMeta]);

  const selectedView = selectedModel ? classMap.get(modelClassKey(selectedModel.providerId, selectedModel.id)) : undefined;
  const autoTagLabels: string[] = selectedView
    ? selectedView.tags.map((tag) => (locale === "en-US" ? MODEL_AUTO_TAG_LABEL_EN : MODEL_AUTO_TAG_LABEL_ZH)[tag])
    : [];

  const updateSelectedMeta = (patch: Partial<GeneralModelMeta>, toast?: string): void => {
    if (!selectedModel) return;
    const key = modelMetaKey(selectedModel.providerId, selectedModel.id);
    updatePrefs((prev) => ({
      ...prev,
      generalMeta: {
        ...prev.generalMeta,
        [key]: {
          ...(prev.generalMeta[key] ?? defaultGeneralModelMeta()),
          ...patch,
          updatedAt: Date.now(),
        },
      },
    }));
    if (toast) interactionStore.notify(toast, "success");
  };

  const addCustomHeader = (): void => {
    const k = headerKeyDraft.trim();
    const v = headerValDraft.trim();
    if (!k || !v) {
      interactionStore.notify(L("请填写完整的请求头键与值", "Enter both header name and value"), "warn");
      return;
    }
    const filtered = selectedMeta.headers.filter((h) => h.key.toLowerCase() !== k.toLowerCase());
    updateSelectedMeta({ headers: [...filtered, { key: k, value: v }] }, L(`已保存请求头 ${k}`, `Saved header ${k}`));
    setHeaderKeyDraft("");
    setHeaderValDraft("");
  };

  const removeCustomHeader = (keyName: string): void => {
    updateSelectedMeta(
      { headers: selectedMeta.headers.filter((h) => h.key !== keyName) },
      L(`已移除请求头 ${keyName}`, `Removed header ${keyName}`),
    );
  };

  const toggleTag = (tag: string): void => {
    const exists = selectedMeta.tags.includes(tag);
    const next = exists ? selectedMeta.tags.filter((t) => t !== tag) : [...selectedMeta.tags, tag];
    updateSelectedMeta({ tags: next });
  };

  const addCustomTag = (): void => {
    const t = customTagDraft.trim();
    if (!t) return;
    if (!selectedMeta.tags.includes(t)) {
      updateSelectedMeta({ tags: [...selectedMeta.tags, t] }, L(`已添加标签「${t}」`, `Added tag "${t}"`));
    }
    setCustomTagDraft("");
  };

  const moveSelectedOrder = (direction: "top" | "up" | "down"): void => {
    if (!selectedModel) return;
    const idx = loadedModels.findIndex((m) => modelMetaKey(m.providerId, m.id) === modelMetaKey(selectedModel.providerId, selectedModel.id));
    if (idx < 0) return;
    const nextOrder = direction === "top"
      ? 10
      : direction === "up"
        ? Math.max(1, (selectedMeta.sortOrder ?? 1000) - 50)
        : (selectedMeta.sortOrder ?? 1000) + 50;
    updateSelectedMeta(
      { sortOrder: nextOrder },
      direction === "top"
        ? L(`已置顶「${selectedModel.name}」`, `Pinned "${selectedModel.name}" to top`)
        : L("排序权重已更新", "Sort priority updated"),
    );
  };

  const modelsForProvider = (providerId?: string): ModelCatalogItem[] => {
    if (!providerId) return [];
    return generalLoadedModels.filter((m) => m.providerId === providerId);
  };
  const defaultModels = modelsForProvider(defaults.defaultProviderId);
  const copilotModels = modelsForProvider(defaults.copilotProviderId);

  const specialParts = useSpecialModelsParts({
    providers,
    models,
    prefs,
    onUpdatePrefs: updatePrefs,
    interactionStore,
  });

  const reclassifySelectedModel = (nextCategory: "general" | SpecialModelCategory): void => {
    if (!selectedModel) return;
    const key = modelMetaKey(selectedModel.providerId, selectedModel.id);
    updatePrefs((prev) => ({
      ...prev,
      categoryOverrides: {
        ...prev.categoryOverrides,
        [key]: nextCategory,
      },
    }));
    if (nextCategory !== "general") {
      const badge = SPECIAL_CATEGORY_BADGE[nextCategory];
      specialParts.setCategory(nextCategory);
      interactionStore.notify(
        L(
          `已将「${selectedModel.name}」归类为「${badge.fullZh}」并移至「特殊模型管理」`,
          `Reclassified "${selectedModel.name}" as ${badge.fullEn} and moved to Special Models`,
        ),
        "success",
      );
    }
  };

  // ── 页面 1：一般模型管理（主区域 + 副区域 1 + 副区域 2） ────────────
  const generalMain = (
    <section className="paper-panel" style={{ minWidth: 0 }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap", marginBottom: 6 }}>
        <span className="eyebrow" style={{ margin: 0 }}>{L("一般模型管理 · 已有模型", "General Models · Loaded Pool")}</span>
        <button
          type="button"
          className="btn tiny"
          style={{ marginLeft: "auto" }}
          onClick={() => setActiveSubpage("providers")}
        >
          <UiIcon name="plus" size={10} /> {L("去添加厂商 / 账号", "Add Provider / Account")}
        </button>
      </div>
      {modelError && <p className="hint" style={{ color: "var(--red, #b3403a)" }}>{modelError}</p>}
      <ProviderMenu
        transport={transport}
        providers={providers}
        models={models}
        defaults={defaults}
        interactionStore={interactionStore}
        onRefreshModels={onRefreshModels}
        onProvidersChanged={onRefreshModels}
        onDefaultsChanged={onDefaultsChanged}
        showDefaultsBar={false}
        sectionMode="loaded-only"
        selectedModelKey={selectedModel ? modelMetaKey(selectedModel.providerId, selectedModel.id) : undefined}
        onSelectModel={(providerId, modelId) => setSelectedModelKey(modelMetaKey(providerId, modelId))}
        modelMetaMap={prefs.generalMeta}
        hideSpecialModels
        specialCategoryResolver={resolveSpecialCategory}
        onJumpToSpecialModels={(cat) => {
          if (cat) specialParts.setCategory(cat);
          setActiveSubpage("special-models");
        }}
      />
    </section>
  );

  const generalSubTop = (
    <section className="paper-panel" data-testid="general-models-subtop" style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: 10 }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
        <span className="eyebrow" style={{ margin: 0 }}>{L("默认配置与请求头", "Defaults & Request Headers")}</span>
        <span className="mono subtle" style={{ fontSize: 9, marginLeft: "auto" }}>
          {readyProvidersCount > 0
            ? L(`已就绪 ${readyProvidersCount} 家`, `${readyProvidersCount} ready`)
            : L("尚未配置模型", "None ready")}
        </span>
      </div>

      {props.routingControls ?? (
      <div style={{ display: "grid", gap: 8, gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))" }}>
        <label className="field" style={{ margin: 0 }}>
          <span>{L("默认执行模型 · 服务商", "Default Execution · Provider")}</span>
          <CalciteSelect
            testId="routing-default-provider"
            value={defaults.defaultProviderId ?? ""}
            ariaLabel={L("默认执行模型服务商", "Default execution provider")}
            onValueChange={(providerId) => {
              const firstLoaded = modelsForProvider(providerId)[0]?.id;
              void onSaveRouting({
                defaultProviderId: providerId || undefined,
                defaultModelId: firstLoaded,
              });
            }}
            options={[
              { value: "", label: L("未指定", "Not specified") },
              ...readyProviderList.map((provider) => ({ value: provider.id, label: `${provider.name} · ${L("已载入", "Loaded")}` })),
              ...(defaults.defaultProviderId && !loadedProviderIds.has(defaults.defaultProviderId)
                ? [{ value: defaults.defaultProviderId, label: `${defaults.defaultProviderId}${L("（未载入）", " (Not Loaded)")}` }]
                : []),
            ]}
          />
        </label>
        <label className="field" style={{ margin: 0 }}>
          <span>{L("默认执行模型 · 模型", "Default Execution · Model")}</span>
          <CalciteSelect
            testId="routing-default-model"
            value={defaults.defaultModelId ?? ""}
            disabled={defaultModels.length === 0}
            ariaLabel={L("默认执行模型", "Default execution model")}
            onValueChange={(value) => void onSaveRouting({ defaultModelId: value || undefined })}
            options={[
              { value: "", label: L("未指定", "Not specified") },
              ...defaultModels.map((model) => ({ value: model.id, label: model.name })),
            ]}
          />
        </label>
        <label className="field" style={{ margin: 0 }}>
          <span>{L("AI 助手模型", "AI Assistant · Provider")}</span>
          <CalciteSelect
            testId="routing-copilot-provider"
            value={defaults.copilotProviderId ?? ""}
            ariaLabel={L("AI 助手模型服务商", "AI Assistant provider")}
            onValueChange={(providerId) => {
              if (!providerId) {
                void onSaveRouting({ copilotProviderId: undefined, copilotModelId: undefined });
                return;
              }
              const firstLoaded = modelsForProvider(providerId)[0]?.id;
              void onSaveRouting({ copilotProviderId: providerId, copilotModelId: firstLoaded });
            }}
            options={[
              { value: "", label: L("跟随默认", "Follow Default") },
              ...readyProviderList.map((provider) => ({ value: provider.id, label: `${provider.name} · ${L("已载入", "Loaded")}` })),
              ...(defaults.copilotProviderId && !loadedProviderIds.has(defaults.copilotProviderId)
                ? [{ value: defaults.copilotProviderId, label: `${defaults.copilotProviderId}${L("（未载入）", " (Not Loaded)")}` }]
                : []),
            ]}
          />
        </label>
        {defaults.copilotProviderId && (
          <label className="field" style={{ margin: 0 }}>
            <span>{L("AI 助手 · 模型", "AI Assistant · Model")}</span>
            <CalciteSelect
              value={defaults.copilotModelId ?? ""}
              ariaLabel={L("AI 助手模型", "AI Assistant model")}
              onValueChange={(value) => void onSaveRouting({ copilotModelId: value || undefined })}
              options={[
                { value: "", label: L("未指定", "Not specified") },
                ...copilotModels.map((model) => ({ value: model.id, label: model.name })),
              ]}
            />
          </label>
        )}
        <label className="field" style={{ margin: 0 }}>
          <span>{L("全局默认思考等级", "Global Thinking Level")}</span>
          <CalciteSelect
            value={defaults.thinkingLevel ?? "off"}
            ariaLabel={L("默认思考深度", "Default thinking level")}
            onValueChange={(value) => void onSaveRouting({ thinkingLevel: value as ModelDefaultsConfig["thinkingLevel"] })}
            options={["off", "low", "medium", "high"].map((level) => ({ value: level, label: localizeThinkingLevel(level, locale) }))}
          />
        </label>
      </div>
      )}

      {/* 选中模型的单模型思考覆写 + 自定义请求头 */}
      <div style={{ borderTop: "1px dashed var(--line)", paddingTop: 9, display: "flex", flexDirection: "column", gap: 7 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <b style={{ fontSize: 11 }}>{L("选中模型请求头与思考覆写", "Selected Model Headers & Thinking")}</b>
          {selectedModel ? (
            <span className="tag mono" style={{ fontSize: 8.5, marginLeft: "auto" }}>{selectedModel.name}</span>
          ) : (
            <span className="hint" style={{ fontSize: 9, marginLeft: "auto" }}>{L("点击左侧模型选中", "Select a model on the left")}</span>
          )}
        </div>
        {selectedModel && (
          <>
            <label className="field" style={{ margin: 0 }}>
              <span>{L("该模型默认思考等级", "Per-Model Thinking Override")}</span>
              <CalciteSelect
                testId="model-thinking-override-select"
                value={selectedMeta.thinkingOverride}
                ariaLabel={L("单模型思考等级", "Per-model thinking level")}
                options={["inherit", "off", "low", "medium", "high"].map((level) => ({
                  value: level,
                  label: localizeThinkingLevel(level, locale),
                }))}
                onValueChange={(val) =>
                  updateSelectedMeta(
                    { thinkingOverride: val as GeneralModelMeta["thinkingOverride"] },
                    L("已保存该模型思考等级偏好", "Saved per-model thinking preference"),
                  )
                }
              />
            </label>

            <div style={{ display: "flex", gap: 5, flexWrap: "wrap", alignItems: "center" }}>
              <input
                type="text"
                className="input"
                data-testid="model-header-key-input"
                value={headerKeyDraft}
                onChange={(e) => setHeaderKeyDraft(e.target.value)}
                placeholder={L("请求头名称，如 X-Title", "Header name, e.g. X-Title")}
                style={{ flex: "1 1 110px", minWidth: 100 }}
              />
              <input
                type="text"
                className="input"
                data-testid="model-header-value-input"
                value={headerValDraft}
                onChange={(e) => setHeaderValDraft(e.target.value)}
                placeholder={L("请求头值，如 Calcite", "Header value, e.g. Calcite")}
                style={{ flex: "1 1 120px", minWidth: 110 }}
              />
              <button
                type="button"
                className="btn tiny primary"
                data-testid="model-header-add-btn"
                onClick={addCustomHeader}
              >
                <UiIcon name="plus" size={10} /> {L("添加", "Add")}
              </button>
            </div>
            {selectedMeta.headers.length > 0 && (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
                {selectedMeta.headers.map((h) => (
                  <span
                    key={h.key}
                    data-testid="model-header-chip"
                    className="tag mono"
                    style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 9 }}
                  >
                    <span>{h.key}: {h.value}</span>
                    <button
                      type="button"
                      className="btn tiny ghost"
                      style={{ padding: "0 2px", minWidth: 0, border: "none" }}
                      onClick={() => removeCustomHeader(h.key)}
                    >
                      <UiIcon name="close" size={9} />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );

  const generalSubBottom = (
    <section className="paper-panel" data-testid="general-models-subbottom" style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: 9 }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
        <span className="eyebrow" style={{ margin: 0 }}>{L("模型分类标注、水平与排序", "Model Tier, Tags & Sorting")}</span>
        {selectedModel && (
          <span className="mono subtle" style={{ fontSize: 9, marginLeft: "auto" }}>
            {L(`排序权重 ${selectedMeta.sortOrder}`, `Order ${selectedMeta.sortOrder}`)}
          </span>
        )}
      </div>

      {!selectedModel ? (
        <p className="hint" style={{ margin: 0 }}>
          {L("请先载入并选中一个模型，即可为其标注能力水平、能力标签与展示排序。", "Load and select a model to set its capability tier, tags, and sort order.")}
        </p>
      ) : (
        <>
          {selectedView && (
            <div className="mc-auto-panel" data-testid="model-auto-class-panel">
              <div className="mc-auto-head">
                <span className="mc-auto-title">{L("自动识别", "Auto-detected")}</span>
                <ModelClassBadges view={selectedView} manualTier={selectedMeta.tier} />
              </div>
              <p className="hint mc-auto-note">
                {modelClassLabels(selectedView, locale).family}
                {selectedView.generation ? L(` · 世代 ${selectedView.generation}`, ` · gen ${selectedView.generation}`) : ""}
                {selectedView.reason
                  ? ` · ${selectedView.reason}`
                  : selectedView.status === "recommended"
                    ? L(" · 该家族同档位里最新的稳定版，AI 助手会优先选用", " · Newest stable model in its family and tier; the AI assistant prefers it")
                    : ""}
              </p>
            </div>
          )}
          <div style={{ display: "grid", gap: 8, gridTemplateColumns: "1fr auto" }}>
            <label className="field" style={{ margin: 0 }}>
              <span>{L("模型能力水平标注", "Model Capability Tier")}</span>
              <CalciteSelect
                testId="model-tier-select"
                value={selectedMeta.tier}
                ariaLabel={L("模型能力水平", "Model capability tier")}
                options={MODEL_TIER_OPTIONS.map((opt) => {
                  // “未分级”不再是死胡同：显示为“沿用自动识别（旗舰）”，手动选其它档位即覆写。
                  if (opt.value === "unclassified") {
                    const auto = selectedView ? modelClassLabels(selectedView, locale, effectiveTier(selectedView.tier, undefined).tier).tier : null;
                    return {
                      value: opt.value,
                      label: auto && selectedView?.tier !== "unclassified"
                        ? L(`沿用自动识别（${auto}）`, `Use auto-detected (${auto})`)
                        : (locale === "en-US" ? opt.labelEn : opt.labelZh),
                    };
                  }
                  return { value: opt.value, label: locale === "en-US" ? opt.labelEn : opt.labelZh };
                })}
                onValueChange={(val) =>
                  updateSelectedMeta(
                    { tier: val as ModelTierLevel },
                    L("已更新模型水平分级", "Updated model tier"),
                  )
                }
              />
            </label>
            <div style={{ display: "flex", gap: 4, alignItems: "end" }}>
              <button type="button" className="btn tiny" title={L("置顶", "Pin to top")} onClick={() => moveSelectedOrder("top")}>
                <UiIcon name="pin" size={10} /> {L("置顶", "Top")}
              </button>
              <button type="button" className="btn tiny" title={L("上移", "Move up")} onClick={() => moveSelectedOrder("up")}>
                <UiIcon name="chevron-up" size={10} />
              </button>
              <button type="button" className="btn tiny" title={L("下移", "Move down")} onClick={() => moveSelectedOrder("down")}>
                <UiIcon name="chevron-down" size={10} />
              </button>
            </div>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
            <span style={{ fontSize: 10, fontWeight: 600 }}>{L("快速能力标签", "Quick Capability Tags")}</span>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
              {PRESET_MODEL_TAGS.map((pair) => {
                const label = locale === "en-US" ? pair.en : pair.zh;
                const isAuto = autoTagLabels.includes(label);
                const active = selectedMeta.tags.includes(label) || isAuto;
                return (
                  <button
                    key={pair.en}
                    type="button"
                    className={`btn tiny ${active ? "primary" : ""}`}
                    title={isAuto ? L("自动识别到的能力", "Auto-detected capability") : undefined}
                    onClick={() => toggleTag(label)}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
            <div style={{ display: "flex", gap: 5, marginTop: 2 }}>
              <input
                type="text"
                className="input"
                data-testid="model-custom-tag-input"
                value={customTagDraft}
                onChange={(e) => setCustomTagDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    addCustomTag();
                  }
                }}
                placeholder={L("自定义分类标签，回车添加…", "Custom tag, press Enter to add…")}
                style={{ flex: 1, minWidth: 0 }}
              />
              <button type="button" className="btn tiny" onClick={addCustomTag}>
                <UiIcon name="plus" size={10} /> {L("添加", "Add")}
              </button>
            </div>
          </div>

          <label className="field" style={{ margin: 0 }}>
            <span>{L("模型模态归属（如为绘画/音乐/3D/语音可一键归类）", "Model Modality Category")}</span>
            <CalciteSelect
              testId="model-modality-override-select"
              value="general"
              ariaLabel={L("模型模态归属", "Model modality category")}
              options={[
                { value: "general", label: L("一般对话 / 推理模型（留在当前列表）", "General Chat / Reasoning (Keep here)") },
                ...SPECIAL_CATEGORY_META.map((cat) => ({
                  value: cat.id,
                  label: L(`归类为「${cat.labelZh}」→ 移至特殊模型管理`, `Move to Special Models: ${cat.labelEn}`),
                })),
              ]}
              onValueChange={(val) => {
                if (val === "image" || val === "music" || val === "3d" || val === "audio") {
                  reclassifySelectedModel(val);
                }
              }}
            />
          </label>

          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", borderTop: "1px dashed var(--line)", paddingTop: 8 }}>
            <button
              type="button"
              className="btn tiny primary"
              onClick={() => void onSaveRouting({ defaultProviderId: selectedModel.providerId, defaultModelId: selectedModel.id })}
            >
              {L("设为默认执行模型", "Set Default Execution")}
            </button>
            <button
              type="button"
              className="btn tiny"
              onClick={() => void onSaveRouting({ copilotProviderId: selectedModel.providerId, copilotModelId: selectedModel.id })}
            >
              {L("设为 AI 助手默认", "Set Assistant Default")}
            </button>
          </div>
        </>
      )}
    </section>
  );

  // ── 页面 2：添加厂商（主区域：厂商列表 + 副区域 1：账号与新增 + 副区域 2：代理访问） ──
  const providersMain = (
    <section className="paper-panel" data-testid="providers-page-main" style={{ minWidth: 0 }}>
      <span className="eyebrow">{L("已有厂商管理", "Provider Registry")}</span>
      {modelError && <p className="hint" style={{ color: "var(--red, #b3403a)" }}>{modelError}</p>}
      <ProviderMenu
        transport={transport}
        providers={providers}
        models={models}
        defaults={defaults}
        interactionStore={interactionStore}
        onRefreshModels={onRefreshModels}
        onProvidersChanged={onRefreshModels}
        onDefaultsChanged={onDefaultsChanged}
        showDefaultsBar={false}
        sectionMode="providers-only"
        focusProviderId={jumpToProviderId}
        onFocusProviderConsumed={() => setJumpToProviderId(null)}
        specialCategoryResolver={resolveSpecialCategory}
      />
    </section>
  );

  const providersSubTop = (
    <div data-testid="providers-page-subtop">
      <AccountChannelsSection
        transport={transport}
        interactionStore={interactionStore}
        onAuthChanged={onRefreshModels}
        onJumpToApiKeyProvider={(providerId) => setJumpToProviderId(providerId)}
        flushTop
      />
    </div>
  );

  const navItems: SettingsSubnavItem<ModelSettingsSubpage>[] = [
    {
      id: "general-models",
      label: L("一般模型管理", "General Models"),
      description: L("已载入对话/推理模型、思考等级、请求头与分级排序", "Chat/reasoning pool, thinking, headers & tiers"),
      icon: "sliders",
      badge: generalLoadedModels.length,
    },
    {
      id: "providers",
      label: L("添加厂商", "Providers & Accounts"),
      description: L("厂商 API 密钥、自定义端点与 ChatGPT/Gemini/Claude 账号订阅", "API keys, custom endpoints & account subscriptions"),
      icon: "plug",
      badge: readyProvidersCount,
    },
    {
      id: "special-models",
      label: L("特殊模型管理", "Special Models"),
      description: L("绘画、音乐、3D、语音与本地模型参数", "Image, music, 3D, speech & local"),
      icon: "sparkles",
      badge: specialParts.enabledCount,
    },
  ];

  const sidebarFooter = props.sidebarFooter ?? (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <span
        className="tag mono"
        data-testid="settings-agent-dir"
        title={agentDir?.trim() || "~/.calcite/agent"}
        style={{ fontSize: 8.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
      >
        {agentDir?.trim() || "~/.calcite/agent"}
      </span>
      {!desktop && (
        <button
          type="button"
          className="btn tiny"
          onClick={() => interactionStore.openModal("connect")}
        >
          {connection.connected ? L("连接已就绪 · 配置", "Daemon Connected") : L("配置本地服务连接", "Connect Daemon")}
        </button>
      )}
    </div>
  );

  const activeParts = activeSubpage === "providers"
    ? { main: providersMain, subTop: providersSubTop, subBottom: null }
    : activeSubpage === "special-models"
      ? { main: specialParts.main, subTop: specialParts.subTop, subBottom: specialParts.subBottom }
      : {
        main: generalMain,
        subTop: generalSubTop,
        subBottom: (
          <div style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }}>
            {generalSubBottom}
            <ModelRankingsPanel transport={transport} interactionStore={interactionStore} onRankingsChanged={onRefreshModels} />
          </div>
        ),
      };

  return (
    <SettingsSubnavLayout
      testId="model-settings-workspace"
      navTitle={L("模型设置菜单", "Model Settings")}
      navAriaLabel={L("模型设置侧边栏菜单", "Model settings navigation")}
      items={navItems}
      activeId={activeSubpage}
      onSelect={setActiveSubpage}
      main={activeParts.main}
      subTop={activeParts.subTop}
      subBottom={activeParts.subBottom}
      subTopPlacement="subcolumn"
      sidebarFooter={sidebarFooter}
    />
  );
}
