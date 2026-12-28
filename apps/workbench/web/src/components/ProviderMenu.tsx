/**
 * U07 · ProviderMenu 编排壳（已拆解至 features/models/）。
 *
 * 完整保留既有导出（PROVIDER_PRESETS / validateProviderId / validateBaseUrl /
 * parseModelIdsInput / ProviderMenu 等），并接入统一 `CommanderDefaultPicker`。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { DaemonTransport } from "../api/transport.ts";
import { isMethodNotFoundError } from "../api/daemon-client.ts";
import type { InteractionStore } from "../store/interaction-store.ts";
import type {
  CustomModelInput,
  ModelCatalogItem,
  ModelDefaultsConfig,
  ProviderSummary,
  TestConnectionResult,
} from "../types.ts";
import {
  filterLoadedModels,
  previewNormalizedBaseUrl,
  type LoadedModelCatalogItem,
} from "./wave3-ui-logic.ts";
import { useConfirmDialog } from "./ConfirmAction.tsx";
import { IconPlus, UiIcon } from "./icons.tsx";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import { AccountChannelsSection } from "./AccountChannelsSection.tsx";
import { GroupClassSummary } from "./ModelClassBadges.tsx";
import {
  buildModelClassMap,
  compareModelsByClassification,
  countModelClassFilters,
  matchesModelClassFilter,
  modelClassKey,
  type ModelClassFilter,
} from "../lib/model-class-view.ts";
import {
  inferSpecialModelCategory,
  modelMetaKey,
  sortModelsByPrefs,
  type GeneralModelMeta,
  type SpecialModelCategory,
} from "../lib/model-settings-prefs.ts";
import {
  AddProviderModal,
  PROVIDER_PRESETS,
  ProviderDefaultsBar,
  ProviderDetailEditor,
  ProviderListPane,
  ProviderSummaryBar,
  emptyForm,
  isLocalBaseUrl,
  maskModelsLabel,
  mergeModelRowsWithInput,
  parseModelIdsInput,
  providerModelsFor,
  testKeyOf,
  validateBaseUrl,
  validateProviderId,
  validateProviderName,
  type CustomFormState,
  type DiscoverRemoteModelsResult,
  type ExtendedDefaults,
  type LoadedModelGroup,
  type ProviderPreset,
} from "../features/models/index.ts";

export {
  PROVIDER_PRESETS, isLocalBaseUrl, parseModelIdsInput, validateBaseUrl,
  validateProviderId, validateProviderName, type ProviderPreset,
};

export type ProviderMenuSectionMode = "all" | "loaded-only" | "providers-only";

export interface ProviderMenuProps {
  transport: DaemonTransport;
  providers: ProviderSummary[];
  models: ModelCatalogItem[];
  defaults: ModelDefaultsConfig;
  interactionStore?: InteractionStore;
  onRefreshModels?: () => Promise<void>;
  onProvidersChanged?: () => void | Promise<void>;
  onDefaultsChanged?: (defaults: ModelDefaultsConfig) => void;
  showDefaultsBar?: boolean;
  sectionMode?: ProviderMenuSectionMode;
  selectedModelKey?: string;
  onSelectModel?: (providerId: string, modelId: string) => void;
  modelMetaMap?: Readonly<Record<string, GeneralModelMeta>>;
  focusProviderId?: string | null;
  onFocusProviderConsumed?: () => void;
  hideSpecialModels?: boolean;
  specialCategoryResolver?: (providerId: string, modelId: string, modelName?: string) => SpecialModelCategory | null;
  onJumpToSpecialModels?: (category?: SpecialModelCategory) => void;
}

export function ProviderMenu(props: ProviderMenuProps) {
  const { transport, providers, models, interactionStore } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const confirm = useConfirmDialog();
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [showCustomForm, setShowCustomForm] = useState(false);
  const [showSecrets, setShowSecrets] = useState<Record<string, boolean>>({});
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [testModel, setTestModel] = useState<Record<string, string>>({});
  const [testingKey, setTestingKey] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, TestConnectionResult>>({});
  const [search, setSearch] = useState<Record<string, string>>({});
  const [modelChecks, setModelChecks] = useState<Record<string, Record<string, boolean>>>({});
  const [loadedBusyKey, setLoadedBusyKey] = useState<string | null>(null);
  const [form, setForm] = useState<CustomFormState>(emptyForm);
  const [manualModelInput, setManualModelInput] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [discovered, setDiscovered] = useState<Array<{ id: string; name: string }>>([]);
  const [discoveredQuery, setDiscoveredQuery] = useState("");
  const [discoveredChecks, setDiscoveredChecks] = useState<Record<string, boolean>>({});
  const [discoverError, setDiscoverError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [draftDefaults, setDraftDefaults] = useState<ExtendedDefaults>(props.defaults as ExtendedDefaults);
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [addSearch, setAddSearch] = useState("");
  const [modalProviderId, setModalProviderId] = useState<string | null>(null);
  const [classFilter, setClassFilter] = useState<ModelClassFilter>("all");

  useEffect(() => {
    setDraftDefaults(props.defaults as ExtendedDefaults);
  }, [props.defaults]);

  const onFocusConsumedRef = useRef(props.onFocusProviderConsumed);
  onFocusConsumedRef.current = props.onFocusProviderConsumed;

  useEffect(() => {
    if (!props.focusProviderId) return;
    setAddModalOpen(true);
    setAddSearch(props.focusProviderId);
    setModalProviderId(props.focusProviderId);
    setShowCustomForm(false);
    onFocusConsumedRef.current?.();
  }, [props.focusProviderId]);

  useEffect(() => {
    if (!addModalOpen) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !confirm.request) setAddModalOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [addModalOpen, confirm.request]);

  const notify = (text: string, tone: "info" | "warn" | "error" | "success" = "info"): void => {
    interactionStore?.notify(text, tone);
  };

  const resolveSpecialCategory = (providerId: string, modelId: string, modelName = ""): SpecialModelCategory | null =>
    props.specialCategoryResolver
      ? props.specialCategoryResolver(providerId, modelId, modelName)
      : inferSpecialModelCategory(modelId, modelName);

  const classMap = useMemo(() => buildModelClassMap(models), [models]);
  const rankingAttributionVisible = useMemo(
    () => [...classMap.values()].some((view) => view.ranking !== undefined),
    [classMap],
  );
  const loadedModels = useMemo(
    () => sortModelsByPrefs(filterLoadedModels(models), props.modelMetaMap ?? {}, classMap),
    [models, props.modelMetaMap, classMap],
  );
  const { visibleLoadedModels, hiddenSpecialModels } = useMemo(() => {
    if (!props.hideSpecialModels) {
      return { visibleLoadedModels: loadedModels, hiddenSpecialModels: [] as LoadedModelCatalogItem[] };
    }
    const general: LoadedModelCatalogItem[] = [];
    const special: LoadedModelCatalogItem[] = [];
    for (const model of loadedModels) {
      if (resolveSpecialCategory(model.providerId, model.id, model.name)) special.push(model);
      else general.push(model);
    }
    return { visibleLoadedModels: general, hiddenSpecialModels: special };
  }, [loadedModels, props.hideSpecialModels, props.specialCategoryResolver]);

  const readyProviderIds = useMemo(() => new Set(loadedModels.map((m) => m.providerId)), [loadedModels]);
  const providerById = useMemo(() => Object.fromEntries(providers.map((p) => [p.id, p] as const)), [providers]);
  const manualTierOf = (m: { providerId: string; id: string }): string | undefined =>
    props.modelMetaMap?.[modelMetaKey(m.providerId, m.id)]?.tier;
  const classCounts = useMemo(
    () => countModelClassFilters(visibleLoadedModels, classMap, manualTierOf),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [visibleLoadedModels, classMap, props.modelMetaMap],
  );
  const filteredLoadedModels = useMemo(
    () => visibleLoadedModels.filter((m) => matchesModelClassFilter(classFilter, classMap.get(modelClassKey(m.providerId, m.id)), manualTierOf(m))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [visibleLoadedModels, classFilter, classMap, props.modelMetaMap],
  );
  const loadedGroups: LoadedModelGroup[] = useMemo(() => {
    const groups = new Map<string, LoadedModelGroup>();
    for (const model of filteredLoadedModels) {
      let group = groups.get(model.providerId);
      if (!group) {
        const provider = providerById[model.providerId];
        group = { providerId: model.providerId, providerName: provider?.name ?? model.providerId, api: provider?.api, models: [] };
        groups.set(model.providerId, group);
      }
      group.models.push(model);
    }
    const metaMap = props.modelMetaMap;
    return [...groups.values()].sort((a, b) => {
      if (metaMap) {
        const minA = Math.min(...a.models.map((m) => metaMap[modelMetaKey(m.providerId, m.id)]?.sortOrder ?? Number.MAX_SAFE_INTEGER));
        const minB = Math.min(...b.models.map((m) => metaMap[modelMetaKey(m.providerId, m.id)]?.sortOrder ?? Number.MAX_SAFE_INTEGER));
        if (minA !== minB) return minA - minB;
      }
      const bestCompare = compareModelsByClassification(a.models[0]!, b.models[0]!, classMap);
      return bestCompare !== 0 ? bestCompare : a.providerName.localeCompare(b.providerName);
    });
  }, [filteredLoadedModels, providerById, props.modelMetaMap, classMap]);

  const loadedModelIds = (providerId: string): string[] =>
    loadedModels.filter((model) => model.providerId === providerId).map((model) => model.id);
  const readyProviders = useMemo(() => providers.filter((p) => p.configured || p.kind === "custom"), [providers]);
  const builtinProviders = useMemo(() => providers.filter((p) => p.kind !== "custom"), [providers]);
  const customProviderCount = providers.length - builtinProviders.length;
  const unconfiguredBuiltinCount = useMemo(() => builtinProviders.filter((p) => !p.configured).length, [builtinProviders]);
  const modalProviders = useMemo(() => {
    const query = addSearch.trim().toLowerCase();
    const list = [...providers].sort(
      (a, b) => Number(a.configured) - Number(b.configured) || a.name.localeCompare(b.name, locale === "en-US" ? "en-US" : "zh-Hans-CN"),
    );
    return query ? list.filter((p) => `${p.name} ${p.id}`.toLowerCase().includes(query)) : list;
  }, [providers, addSearch, locale]);

  const refreshAll = async (): Promise<void> => {
    try {
      await props.onRefreshModels?.();
    } catch (err) {
      notify((err as Error).message, "error");
    }
    if (props.onProvidersChanged && props.onProvidersChanged !== props.onRefreshModels) {
      try {
        await props.onProvidersChanged();
      } catch (err) {
        notify((err as Error).message, "error");
      }
    }
  };

  const applyDefaults = async (patch: Partial<ExtendedDefaults>): Promise<void> => {
    const merged: ExtendedDefaults = { ...draftDefaults, ...patch };
    const cleanStr = (v: string | undefined): string | undefined => {
      const trimmed = typeof v === "string" ? v.trim() : "";
      return trimmed.length > 0 ? trimmed : undefined;
    };
    const next: ExtendedDefaults = {
      ...merged,
      defaultProviderId: cleanStr(merged.defaultProviderId),
      defaultModelId: cleanStr(merged.defaultModelId),
      copilotProviderId: cleanStr(merged.copilotProviderId),
      copilotModelId: cleanStr(merged.copilotModelId),
    };
    setDraftDefaults(next);
    try {
      const saved = await transport.rpc<ExtendedDefaults>("model.set_defaults", next);
      setDraftDefaults(saved);
      props.onDefaultsChanged?.(saved);
      notify(L("默认模型已保存", "Default model saved"), "success");
    } catch (err) {
      notify(L(`保存默认模型失败：${(err as Error).message}`, `Failed to save default model: ${(err as Error).message}`), "error");
    }
  };

  const changeDefaultProvider = (providerId: string): void => {
    const provider = providers.find((item) => item.id === providerId);
    const modelId = loadedModels.find((m) => m.providerId === providerId)?.id
      ?? provider?.defaultModelId
      ?? provider?.enabledModelIds[0]
      ?? provider?.sampleModelIds?.[0];
    void applyDefaults({ defaultProviderId: providerId, ...(modelId ? { defaultModelId: modelId } : { defaultModelId: undefined }) });
  };

  const clearProviderTests = (providerId: string): void => {
    setTestResults((prev) => {
      const next = { ...prev };
      for (const key of Object.keys(next)) if (key.startsWith(`${providerId}::`)) delete next[key];
      return next;
    });
  };

  const saveKey = async (providerId: string): Promise<boolean> => {
    const apiKey = (keyDrafts[providerId] ?? "").trim();
    if (!apiKey) {
      notify(L("请先输入 API Key", "Please enter an API key first"), "warn");
      return false;
    }
    setBusyKey(providerId);
    try {
      await transport.rpc("model.set_provider_key", { providerId, apiKey });
      setKeyDrafts((prev) => ({ ...prev, [providerId]: "" }));
      clearProviderTests(providerId);
      notify(L("API Key 已安全保存到本机 Daemon（前端只显示脱敏状态）", "API key saved securely to local daemon (only masked status is shown)"), "success");
      await refreshAll();
      return true;
    } catch (err) {
      notify(L(`保存密钥失败：${(err as Error).message}`, `Failed to save API key: ${(err as Error).message}`), "error");
      return false;
    } finally {
      setBusyKey(null);
    }
  };

  const removeKey = async (providerId: string): Promise<void> => {
    setBusyKey(providerId);
    try {
      await transport.rpc("model.remove_provider_key", { providerId });
      clearProviderTests(providerId);
      notify(L("已清除该 Provider 的密钥", "Provider API key cleared"), "success");
      await refreshAll();
    } catch (err) {
      notify(L(`清除密钥失败：${(err as Error).message}`, `Failed to clear API key: ${(err as Error).message}`), "error");
    } finally {
      setBusyKey(null);
    }
  };

  const runTest = async (providerId: string, modelId: string): Promise<void> => {
    const key = testKeyOf(providerId, modelId);
    setTestingKey(key);
    try {
      const result = await transport.rpc<TestConnectionResult>("model.test_connection", { providerId, modelId });
      setTestResults((prev) => ({ ...prev, [key]: result }));
    } catch (err) {
      setTestResults((prev) => ({ ...prev, [key]: { ok: false, providerId, modelId, latencyMs: 0, error: (err as Error).message } }));
    } finally {
      setTestingKey(null);
    }
  };

  const deleteCustom = async (provider: ProviderSummary): Promise<void> => {
    setBusyKey(provider.id);
    try {
      await transport.rpc("model.delete_custom_provider", { providerId: provider.id });
      setConfirmDeleteId(null);
      if (expandedId === provider.id) setExpandedId(null);
      notify(L("自定义 Provider 已删除", "Custom provider deleted"), "success");
      await refreshAll();
    } catch (err) {
      notify(L(`删除失败：${(err as Error).message}`, `Delete failed: ${(err as Error).message}`), "error");
    } finally {
      setBusyKey(null);
    }
  };

  const applyLoadedModels = async (providerId: string, modelIds: string[], message: string): Promise<boolean> => {
    setLoadedBusyKey(providerId);
    try {
      await transport.rpc("model.set_loaded_models", { providerId, modelIds });
      notify(message, "success");
      await refreshAll();
      return true;
    } catch (err) {
      if (isMethodNotFoundError(err)) {
        notify(L("当前 Daemon 版本不支持「已载入模型池」管理，请升级 Daemon 后重试", "Current daemon version does not support loaded model pool management"), "warn");
      } else {
        notify(L(`更新已载入模型失败：${(err as Error).message}`, `Failed to update loaded models: ${(err as Error).message}`), "error");
      }
      return false;
    } finally {
      setLoadedBusyKey(null);
    }
  };

  const checkedModelIds = (providerId: string): Set<string> => {
    const override = modelChecks[providerId];
    if (override) return new Set(Object.entries(override).filter(([, on]) => on).map(([id]) => id));
    return new Set(loadedModelIds(providerId));
  };

  const toggleLoadedModel = (providerId: string, modelId: string, checked: boolean): void => {
    const next = checkedModelIds(providerId);
    if (checked) next.add(modelId);
    else next.delete(modelId);
    const snapshot: Record<string, boolean> = {};
    for (const id of next) snapshot[id] = true;
    setModelChecks((prev) => ({ ...prev, [providerId]: snapshot }));
    void (async () => {
      await applyLoadedModels(providerId, [...next], checked ? L(`已载入「${modelId}」`, `Loaded "${modelId}"`) : L(`已将「${modelId}」移出已载入池`, `Removed "${modelId}" from loaded pool`));
      setModelChecks((prev) => {
        const copy = { ...prev };
        delete copy[providerId];
        return copy;
      });
    })();
  };

  const removeLoadedModel = (providerId: string, modelId: string): void => {
    void applyLoadedModels(providerId, loadedModelIds(providerId).filter((id) => id !== modelId), L(`已将「${modelId}」移出已载入池`, `Removed "${modelId}" from loaded pool`));
  };

  const applyPreset = (preset: ProviderPreset): void => {
    setForm({
      providerId: preset.providerId,
      name: locale === "en-US" ? preset.nameEn : preset.name,
      api: preset.api,
      baseUrl: preset.baseUrl,
      apiKey: "",
      rows: [{ id: preset.modelId, name: preset.modelName, contextWindow: String(preset.contextWindow), reasoning: preset.reasoning }],
    });
    setFormError(null);
    setManualModelInput("");
    setDiscovered([]);
    setDiscoveredChecks({});
    setDiscoveredQuery("");
    setDiscoverError(null);
    setShowCustomForm(true);
  };

  const baseUrlPreview = useMemo(() => previewNormalizedBaseUrl(form.baseUrl, form.api), [form.baseUrl, form.api]);

  const discoverRemote = async (): Promise<void> => {
    const urlError = validateBaseUrl(baseUrlPreview.baseUrl, locale);
    if (urlError) {
      setDiscoverError(urlError);
      return;
    }
    setDiscovering(true);
    setDiscoverError(null);
    try {
      const res = await transport.rpc<DiscoverRemoteModelsResult>("model.discover_remote", {
        baseUrl: baseUrlPreview.baseUrl,
        ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
        api: form.api,
      });
      if (!res?.ok) {
        setDiscoverError(res?.error ?? L("拉取失败", "Fetch failed"));
        notify(L(`拉取远端模型失败：${res?.error ?? "未知错误"}`, `Failed to fetch remote models: ${res?.error ?? "Unknown error"}`), "error");
        return;
      }
      if (res.normalizedBaseUrl && res.normalizedBaseUrl !== form.baseUrl) {
        setForm((prev) => ({ ...prev, baseUrl: res.normalizedBaseUrl }));
      }
      setDiscovered(Array.isArray(res.models) ? res.models : []);
      setDiscoveredChecks({});
      setDiscoveredQuery("");
      notify(L(`已拉取 ${res.models?.length ?? 0} 个远端模型，勾选后填入下方列表`, `Fetched ${res.models?.length ?? 0} remote models`), "success");
    } catch (err) {
      if (isMethodNotFoundError(err)) {
        notify(L("当前 Daemon 版本不支持远端模型拉取，可先手动填写模型 ID", "Current daemon does not support remote model discovery"), "warn");
      } else {
        setDiscoverError((err as Error).message);
      }
    } finally {
      setDiscovering(false);
    }
  };

  const importDiscovered = (): void => {
    const picked = discovered.filter((item) => discoveredChecks[item.id]);
    if (picked.length === 0) {
      notify(L("请先勾选要导入的模型", "Select at least one model to import"), "warn");
      return;
    }
    setForm((prev) => {
      const existing = new Set(prev.rows.map((r) => r.id.trim()).filter(Boolean));
      const additions = picked.filter((i) => !existing.has(i.id)).map((i) => ({ id: i.id, name: i.name && i.name !== i.id ? i.name : "", contextWindow: "128000", reasoning: false }));
      return { ...prev, rows: [...prev.rows.filter((r) => r.id.trim() || r.name.trim()), ...additions] };
    });
    notify(L(`已填入 ${picked.length} 个模型到下方列表`, `Added ${picked.length} model(s)`), "success");
  };

  const addManualModelIds = (): void => {
    const extraIds = parseModelIdsInput(manualModelInput);
    const merged = mergeModelRowsWithInput(form.rows, manualModelInput);
    if (extraIds.length > 0 || merged.length !== form.rows.filter((r) => r.id.trim().length > 0).length) {
      setForm((prev) => ({ ...prev, rows: merged.length > 0 ? merged : [{ id: "", name: "", contextWindow: "128000", reasoning: false }] }));
      setManualModelInput("");
      if (formError) setFormError(null);
      return;
    }
    setForm((prev) => ({ ...prev, rows: [...prev.rows, { id: "", name: "", contextWindow: "128000", reasoning: false }] }));
  };

  const submitCustom = async (): Promise<boolean> => {
    const err = validateProviderName(form.name, locale) ?? validateProviderId(form.providerId, locale) ?? validateBaseUrl(baseUrlPreview.baseUrl, locale);
    if (err) {
      setFormError(err);
      return false;
    }
    const rows = mergeModelRowsWithInput(form.rows, manualModelInput);
    if (rows.length === 0) {
      setFormError(L("至少填写 1 个模型 ID", "Enter at least 1 model ID"));
      return false;
    }
    const listedModels: CustomModelInput[] = rows.map((row) => ({
      id: row.id.trim(),
      ...(row.name.trim() ? { name: row.name.trim() } : {}),
      reasoning: row.reasoning,
      contextWindow: Number(row.contextWindow) > 0 ? Number(row.contextWindow) : 128000,
    }));
    setSubmitting(true);
    setFormError(null);
    try {
      await transport.rpc("model.upsert_custom_provider", {
        providerId: form.providerId.trim(),
        name: form.name.trim() || form.providerId.trim(),
        api: form.api,
        baseUrl: baseUrlPreview.baseUrl,
        ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
        models: listedModels,
      });
      const createdId = form.providerId.trim();
      setForm(emptyForm());
      setManualModelInput("");
      setShowCustomForm(false);
      setDiscovered([]);
      setDiscoveredChecks({});
      setExpandedId(createdId);
      notify(L("自定义服务商已保存，可立刻点「测试连通性」或拉取远端模型", "Custom provider saved"), "success");
      await refreshAll();
      return true;
    } catch (err2) {
      setFormError((err2 as Error).message);
      return false;
    } finally {
      setSubmitting(false);
    }
  };

  const filteredDiscovered = useMemo(() => {
    const query = discoveredQuery.trim().toLowerCase();
    return query ? discovered.filter((item) => `${item.id} ${item.name}`.toLowerCase().includes(query)) : discovered;
  }, [discovered, discoveredQuery]);
  const discoveredCheckedCount = discovered.filter((item) => discoveredChecks[item.id]).length;

  const sectionMode: ProviderMenuSectionMode = props.sectionMode ?? "all";
  const showLoadedSection = sectionMode !== "providers-only";
  const showProvidersSection = sectionMode !== "loaded-only";
  const showInlineChannelsAndProxy = sectionMode === "all";

  return (
    <div className="provider-menu" data-testid="provider-menu">
      {showLoadedSection && (
        <ProviderSummaryBar
          loadedModels={loadedModels} visibleLoadedModels={visibleLoadedModels} hiddenSpecialModels={hiddenSpecialModels}
          readyProviderCount={readyProviderIds.size} hideSpecialModels={props.hideSpecialModels}
          resolveSpecialCategory={resolveSpecialCategory} onJumpToSpecialModels={props.onJumpToSpecialModels} locale={locale}
        />
      )}
      {showLoadedSection && props.showDefaultsBar !== false && (
        <ProviderDefaultsBar
          providers={providers} loadedModels={loadedModels} readyProviderIds={readyProviderIds}
          draftDefaults={draftDefaults} onApplyDefaults={(patch) => void applyDefaults(patch)}
          onChangeDefaultProvider={changeDefaultProvider} locale={locale}
        />
      )}
      {showLoadedSection && (
        <ProviderListPane
          loadedGroups={loadedGroups} visibleLoadedModels={visibleLoadedModels} hiddenSpecialModels={hiddenSpecialModels}
          classMap={classMap} classFilter={classFilter} classCounts={classCounts} onClassFilterChange={setClassFilter}
          rankingAttributionVisible={rankingAttributionVisible} draftDefaults={draftDefaults}
          selectedModelKey={props.selectedModelKey} onSelectModel={props.onSelectModel} modelMetaMap={props.modelMetaMap}
          manualTierOf={manualTierOf} resolveSpecialCategory={resolveSpecialCategory} loadedBusyKey={loadedBusyKey}
          testingKey={testingKey} testResults={testResults} onApplyDefaults={(patch) => void applyDefaults(patch)}
          onRunTest={(providerId, modelId) => void runTest(providerId, modelId)} onRemoveLoadedModel={removeLoadedModel} locale={locale}
        />
      )}

      {showInlineChannelsAndProxy && (
        <AccountChannelsSection
          transport={transport}
          interactionStore={interactionStore}
          onAuthChanged={refreshAll}
          onJumpToApiKeyProvider={(providerId) => {
            setAddModalOpen(true);
            setAddSearch(providerId);
            setModalProviderId(providerId);
            setShowCustomForm(false);
          }}
        />
      )}

      {showProvidersSection && (
        <section
          data-testid="provider-catalog-section"
          style={{ marginTop: sectionMode === "providers-only" ? 6 : 12, border: "1px solid var(--border)", background: "var(--surface-1)", color: "var(--text-1)", borderRadius: 10, padding: "10px 12px" }}
        >
          <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
            <button
              type="button"
              className="btn small primary provider-add-btn"
              data-testid="open-add-provider-modal"
              onClick={() => {
                setAddModalOpen(true);
                setAddSearch("");
                setModalProviderId(null);
                setShowCustomForm(false);
                setFormError(null);
                setManualModelInput("");
              }}
            >
              <IconPlus size={12} /> {L("添加提供商 / 兼容端点", "Add Provider / Compatible Endpoint")}
            </button>
            <span className="eyebrow">{L("已就绪提供商", "Ready Providers")}</span>
            <span className="mono subtle" style={{ fontSize: 9, marginLeft: "auto" }}>
              {L(`${readyProviders.length} 家已就绪 · ${builtinProviders.length} 家内置可选${customProviderCount > 0 ? ` · ${customProviderCount} 家自定义` : ""}`, `${readyProviders.length} ready · ${builtinProviders.length} built-in${customProviderCount > 0 ? ` · ${customProviderCount} custom` : ""}`)}
            </span>
          </div>
          <p className="hint" style={{ margin: "6px 0 0", fontSize: 9.5 }}>
            {L(`主屏只保留已就绪厂商的密钥与模型管理；未配置的 ${unconfiguredBuiltinCount} 家内置厂商统一收进「添加提供商」搜索弹窗。`, `Only ready providers appear here. ${unconfiguredBuiltinCount} unconfigured built-in providers are inside the modal.`)}
          </p>
          {readyProviders.length === 0 && (
            <p className="hint" style={{ margin: "10px 0 2px", lineHeight: 1.7 }}>
              {L("还没有已就绪的提供商。点上方「+ 添加提供商 / 兼容端点」，搜索内置厂商一键填 Key，或粘贴任意 OpenAI 兼容地址。", "No ready providers yet. Click \"+ Add Provider / Compatible Endpoint\" above.")}
            </p>
          )}
          <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 6 }}>
            {readyProviders.map((provider) => {
              const expanded = expandedId === provider.id;
              const providerModels = sortModelsByPrefs(providerModelsFor(provider, models), props.modelMetaMap ?? {}, classMap);
              const selectedTestModel = testModel[provider.id] ?? providerModels[0]?.id ?? "";
              const loadedCount = loadedModelIds(provider.id).length;
              return (
                <section
                  key={provider.id}
                  className={`provider-card${expanded ? " expanded" : ""}`}
                  style={{ border: "1px solid var(--border)", background: "var(--surface-1)", color: "var(--text-1)" }}
                  data-provider-id={provider.id}
                >
                  <button
                    type="button"
                    className="provider-head"
                    aria-expanded={expanded}
                    onClick={() => setExpandedId(expanded ? null : provider.id)}
                    style={{ width: "100%", display: "flex", alignItems: "center", gap: 8, padding: "10px 12px", background: "transparent", border: 0, textAlign: "left", cursor: "pointer" }}
                  >
                    <span
                      aria-hidden="true"
                      title={provider.configured ? L("已配置", "Configured") : L("未配置", "Unconfigured")}
                      style={{ width: 8, height: 8, borderRadius: 99, background: provider.configured ? "var(--green)" : "var(--gray-2)", flex: "0 0 auto" }}
                    />
                    <strong style={{ fontSize: 12 }}>{provider.name}</strong>
                    <span className={`tag ${provider.kind === "custom" ? "yellow" : ""}`}>
                      {locale === "zh-CN" ? (provider.kind === "custom" ? "自定义" : "内置") : (provider.kind === "custom" ? "Custom" : "Built-in")}
                    </span>
                    <span className={`status ${provider.configured ? "running" : ""}`} style={{ fontSize: 9 }}>
                      {provider.configured
                        ? provider.authType === "oauth"
                          ? `${L("已登录订阅", "Account Connected")}${provider.accountHint ? ` · ${provider.accountHint}` : ""}`
                          : `${L("已就绪", "Ready")}${provider.keyMask ? ` · ${provider.keyMask}` : ""}`
                        : L("未配置", "Unconfigured")}
                    </span>
                    <GroupClassSummary models={providerModels} classMap={classMap} manualTierOf={manualTierOf} />
                    <span className="mono subtle" style={{ marginLeft: "auto", fontSize: 9 }}>
                      {maskModelsLabel(providerModels.length, locale)}{provider.configured ? L(` · 已载入 ${loadedCount}`, ` · ${loadedCount} loaded`) : ""} · <UiIcon name={expanded ? "chevron-down" : "chevron-right"} size={9} />
                    </span>
                  </button>
                  {expanded && (
                    <ProviderDetailEditor
                      provider={provider}
                      providerModels={providerModels}
                      classMap={classMap}
                      manualTierOf={manualTierOf}
                      resolveSpecialCategory={resolveSpecialCategory}
                      checkedIds={checkedModelIds(provider.id)}
                      loadedCount={loadedCount}
                      searchQuery={search[provider.id] ?? ""}
                      onSearchChange={(next) => setSearch((prev) => ({ ...prev, [provider.id]: next }))}
                      showSecret={Boolean(showSecrets[provider.id])}
                      onToggleSecret={() => setShowSecrets((prev) => ({ ...prev, [provider.id]: !prev[provider.id] }))}
                      keyDraft={keyDrafts[provider.id] ?? ""}
                      onKeyDraftChange={(next) => setKeyDrafts((prev) => ({ ...prev, [provider.id]: next }))}
                      busy={busyKey === provider.id}
                      loadedBusy={loadedBusyKey === provider.id}
                      testingKey={testingKey}
                      selectedTestModel={selectedTestModel}
                      onSelectTestModel={(next) => setTestModel((prev) => ({ ...prev, [provider.id]: next }))}
                      testResult={testResults[testKeyOf(provider.id, selectedTestModel)]}
                      confirmDelete={confirmDeleteId === provider.id}
                      onRequestDelete={() => setConfirmDeleteId(provider.id)}
                      onConfirmDelete={() => void deleteCustom(provider)}
                      onCancelDelete={() => setConfirmDeleteId(null)}
                      onSaveKey={() => void saveKey(provider.id)}
                      onRequestClearKey={() =>
                        confirm.ask({
                          title: provider.supportsApiKey === false ? L("退出当前账号订阅登录？", "Sign out of subscription account?") : L("清除已保存的凭证？", "Clear Saved Credential?"),
                          message: provider.supportsApiKey === false ? L("退出后将清除本机保存的 OAuth 令牌，需要重新授权登录。", "This removes the locally stored OAuth token.") : L("清除后该服务商将恢复未配置状态，需要重新填入密钥或重新登录。", "This resets the provider to unconfigured."),
                          detail: `${provider.name} (${provider.id})`,
                          confirmLabel: provider.supportsApiKey === false ? L("退出登录", "Sign Out") : L("清除凭证", "Clear Credential"),
                          tone: "danger",
                          onConfirm: () => removeKey(provider.id),
                        })
                      }
                      onRunTest={(modelId) => void runTest(provider.id, modelId)}
                      onToggleLoadedModel={(modelId, checked) => toggleLoadedModel(provider.id, modelId, checked)}
                      locale={locale}
                    />
                  )}
                </section>
              );
            })}
          </div>
        </section>
      )}

      {showProvidersSection && (
        <AddProviderModal
          open={addModalOpen}
          builtinCount={builtinProviders.length}
          modalProviders={modalProviders}
          addSearch={addSearch}
          onAddSearchChange={setAddSearch}
          modalProviderId={modalProviderId}
          onSelectModalProvider={(id) => {
            setModalProviderId(id);
            if (id) setExpandedId(id);
          }}
          showCustomForm={showCustomForm}
          onShowCustomForm={setShowCustomForm}
          keyDrafts={keyDrafts}
          onKeyDraftChange={(pid, next) => setKeyDrafts((prev) => ({ ...prev, [pid]: next }))}
          showSecrets={showSecrets}
          onToggleSecret={(pid) => setShowSecrets((prev) => ({ ...prev, [pid]: !prev[pid] }))}
          busyKey={busyKey}
          onSaveKeyAndCloseRow={async (pid) => {
            const ok = await saveKey(pid);
            if (ok) {
              setModalProviderId(null);
              setAddModalOpen(false);
              setAddSearch("");
              setExpandedId(pid);
            }
          }}
          onApplyPreset={applyPreset}
          form={form}
          onFormChange={setForm}
          baseUrlPreview={baseUrlPreview}
          manualModelInput={manualModelInput}
          onManualModelInputChange={setManualModelInput}
          onAddManualModelIds={addManualModelIds}
          discovering={discovering}
          discovered={discovered}
          filteredDiscovered={filteredDiscovered}
          discoveredQuery={discoveredQuery}
          onDiscoveredQueryChange={setDiscoveredQuery}
          discoveredChecks={discoveredChecks}
          onToggleDiscoveredCheck={(id, checked) => setDiscoveredChecks((prev) => ({ ...prev, [id]: checked }))}
          discoveredCheckedCount={discoveredCheckedCount}
          discoverError={discoverError}
          onDiscoverRemote={discoverRemote}
          onImportDiscovered={importDiscovered}
          formError={formError}
          onClearFormError={() => setFormError(null)}
          submitting={submitting}
          onSubmitCustom={submitCustom}
          onClose={() => setAddModalOpen(false)}
          locale={locale}
        />
      )}
      {confirm.dialog}
    </div>
  );
}
