/**
 * Settings workspace hub page (models / tools / components / network / environment / appearance).
 * Extracted from legacy `components/Pages.tsx` (Stage 4C).
 */
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import { ModelSettingsWorkspace } from "../../components/ModelSettingsWorkspace.tsx";
import type { HabitsShortcutsSubpage } from "../../components/settings/HabitsShortcutsWorkspace.tsx";
import { filterLoadedModels } from "../../components/wave3-ui-logic.ts";
import { isDesktopApp } from "../../lib/desktop-bridge.ts";
import { pickLocale, readLocale, t, useLocale, type LocaleId } from "../../lib/i18n.ts";
import { buildModelClassMap, compareModelsByClassification } from "../../lib/model-class-view.ts";
import { formatThinkingLevel } from "../../lib/ui-labels.ts";
import { loadSession } from "../../shell/useWorkbenchModalsAndHotkeys.ts";
import { getIdeHostConfig } from "../../api/ide-host-bridge.ts";
import { CommanderDefaultPicker, type CommanderDefaultValue } from "../models/ModelSelector.tsx";
import { serverTruth } from "../../store/index.ts";
import type { ModelCatalogItem, ModelDefaultsConfig, ProviderSummary, SystemInfo } from "../../types.ts";
import type { PageProps } from "../runs/run-labels.ts";

const ToolsMcpMenu = lazy(() =>
  import("../../components/ToolsMcpMenu.tsx").then((m) => ({ default: m.ToolsMcpMenu })),
);
const BuiltinComponentsWorkspace = lazy(() =>
  import("../../components/BuiltinComponentsWorkspace.tsx").then((m) => ({ default: m.BuiltinComponentsWorkspace })),
);
const NetworkProxyPanel = lazy(() =>
  import("../../components/NetworkProxyPanel.tsx").then((m) => ({ default: m.NetworkProxyPanel })),
);
const EnvironmentCapabilitiesWorkspace = lazy(() =>
  import("../../components/EnvironmentCapabilitiesWorkspace.tsx").then((m) => ({ default: m.EnvironmentCapabilitiesWorkspace })),
);
const AppearanceSettingsWorkspace = lazy(() =>
  import("../../components/settings/AppearanceSettingsWorkspace.tsx").then((m) => ({ default: m.AppearanceSettingsWorkspace })),
);
const HabitsShortcutsWorkspace = lazy(() =>
  import("../../components/settings/HabitsShortcutsWorkspace.tsx").then((m) => ({ default: m.HabitsShortcutsWorkspace })),
);
const PluginManagerPanel = lazy(() =>
  import("../plugins/PluginManagerPanel.tsx").then((m) => ({ default: m.PluginManagerPanel })),
);
const UpdatesSettingsWorkspace = lazy(() =>
  import("../../components/settings/UpdatesSettingsWorkspace.tsx").then((m) => ({
    default: m.UpdatesSettingsWorkspace,
  })),
);

type ExtendedModelDefaultsConfig = ModelDefaultsConfig & { commanderDefault?: CommanderDefaultValue | null };

const THINKING_LEVEL_EN: Readonly<Record<string, string>> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
};

function localizeThinkingLevel(level: string | undefined | null, locale: LocaleId): string {
  if (locale !== "en-US") return formatThinkingLevel(level);
  if (!level) return "Medium";
  return THINKING_LEVEL_EN[level.trim().toLowerCase()] ?? level;
}

export function SettingsPage(
  props: PageProps & {
    onConnect: (baseUrl: string, token: string) => Promise<boolean>;
    onModelsSynced?: (providers: ProviderSummary[], models: ModelCatalogItem[]) => void;
    onOpenAssistant?: (prefill?: string) => void;
    onOpenCustomApp?: (app: { id: string; name: string; entryUiPath?: string }) => void;
  },
) {
  const [providers, setProviders] = useState<ProviderSummary[]>(props.server.providers);
  const [models, setModels] = useState<ModelCatalogItem[]>(props.server.models);
  const [defaults, setDefaults] = useState<ExtendedModelDefaultsConfig>(props.server.modelDefaults);
  const [agentDir, setAgentDir] = useState<string | undefined>(undefined);
  const [modelError, setModelError] = useState<string | null>(null);
  const [settingsTab, setSettingsTab] = useState<"models" | "tools" | "plugins" | "components" | "network" | "environment" | "appearance" | "habits" | "updates">(() => {
    const sub = props.interactionStore.getSnapshot().subpage;
    return sub === "tools" || sub === "plugins" || sub === "components" || sub === "network" || sub === "environment" || sub === "appearance" || sub === "habits" || sub === "updates" ? sub : "models";
  });
  const [habitsInitialSubpage, setHabitsInitialSubpage] = useState<HabitsShortcutsSubpage>("habits");
  useEffect(() => {
    const onTabEvent = (ev: Event): void => {
      const detail = (ev as CustomEvent<{ tab?: string; subpage?: string }>).detail;
      const tab = detail?.tab;
      if (tab === "models" || tab === "tools" || tab === "plugins" || tab === "components" || tab === "network" || tab === "environment" || tab === "appearance" || tab === "habits" || tab === "updates") {
        setSettingsTab(tab);
        if (tab === "habits" && (detail?.subpage === "habits" || detail?.subpage === "shortcuts")) {
          setHabitsInitialSubpage(detail.subpage);
        }
      }
    };
    window.addEventListener("calcite:settings-tab", onTabEvent);
    return () => window.removeEventListener("calcite:settings-tab", onTabEvent);
  }, []);
  const onModelsSyncedRef = useRef(props.onModelsSynced);
  onModelsSyncedRef.current = props.onModelsSynced;

  /** W3-1：Provider / Model 全部来自本地服务 RPC；缺失 model.* 时给出清晰提示而非白屏。 */
  const loadModelConfig = useCallback(async (): Promise<void> => {
    try {
      const [providerList, modelList, info] = await Promise.all([
        props.transport.rpc<ProviderSummary[]>("model.list_providers", {}),
        props.transport.rpc<ModelCatalogItem[]>("model.list_models", {}),
        props.transport.rpc<SystemInfo>("system.info", {}).catch(() => null),
      ]);
      const nextProviders = Array.isArray(providerList) ? providerList : [];
      const nextModels = Array.isArray(modelList) ? modelList : [];
      setProviders(nextProviders);
      setModels(nextModels);
      onModelsSyncedRef.current?.(nextProviders, nextModels);
      if (info?.agentDir) {
        setAgentDir(info.agentDir);
      } else {
        const modelsMeta = await props.transport.rpc<{ agentDir?: string }>("models.list", {}).catch(() => null);
        if (modelsMeta?.agentDir) setAgentDir(modelsMeta.agentDir);
      }
      const nextLoaded = filterLoadedModels(nextModels);
      const nextLoadedKeys = new Set(nextLoaded.map((m) => `${m.providerId}::${m.id}`));
      const nextLoadedProviders = new Set(nextLoaded.map((m) => m.providerId));
      const infoExt = info as (SystemInfo & {
        copilotModel?: { providerId: string; modelId: string };
        thinkingLevel?: ModelDefaultsConfig["thinkingLevel"];
        commanderDefault?: CommanderDefaultValue | null;
      }) | null;
      setDefaults((prev) => {
        const nextDefaultProviderId = info
          ? (info.defaultModel?.providerId ?? "")
          : prev.defaultProviderId && nextLoadedProviders.has(prev.defaultProviderId)
            ? prev.defaultProviderId
            : "";
        const nextDefaultModelId = info
          ? (info.defaultModel?.modelId ?? "")
          : prev.defaultProviderId && prev.defaultModelId && nextLoadedKeys.has(`${prev.defaultProviderId}::${prev.defaultModelId}`)
            ? prev.defaultModelId
            : "";
        const nextCopilotProviderId = info
          ? (infoExt?.copilotModel?.providerId ?? "")
          : prev.copilotProviderId && nextLoadedProviders.has(prev.copilotProviderId)
            ? prev.copilotProviderId
            : "";
        const nextCopilotModelId = info
          ? (infoExt?.copilotModel?.modelId ?? "")
          : prev.copilotProviderId && prev.copilotModelId && nextLoadedKeys.has(`${prev.copilotProviderId}::${prev.copilotModelId}`)
            ? prev.copilotModelId
            : "";
        const nextThinkingLevel =
          infoExt?.thinkingLevel !== undefined ? infoExt.thinkingLevel : prev.thinkingLevel;
        const nextCommanderDefault =
          infoExt?.commanderDefault !== undefined
            ? infoExt.commanderDefault
            : (prev.commanderDefault ?? null);
        const resolved: ExtendedModelDefaultsConfig = {
          ...prev,
          defaultProviderId: nextDefaultProviderId,
          defaultModelId: nextDefaultModelId,
          copilotProviderId: nextCopilotProviderId,
          copilotModelId: nextCopilotModelId,
          ...(nextThinkingLevel !== undefined ? { thinkingLevel: nextThinkingLevel } : {}),
          commanderDefault: nextCommanderDefault,
        };
        serverTruth.setModelDefaults({
          ...resolved,
          defaultProviderId: resolved.defaultProviderId || undefined,
          defaultModelId: resolved.defaultModelId || undefined,
          copilotProviderId: resolved.copilotProviderId || undefined,
          copilotModelId: resolved.copilotModelId || undefined,
        });
        return resolved;
      });
      setModelError(null);
    } catch (err) {
      if (readLocale() === "en-US") {
        setModelError(
          `Failed to load model catalog: ${(err as Error).message} (${isDesktopApp() ? "Calcite Engine" : "Local daemon"} may not support the model catalog RPC yet)`,
        );
      } else {
        setModelError(`模型目录加载失败：${(err as Error).message}（${isDesktopApp() ? "方解石引擎" : "本地服务"}可能暂不支持模型目录接口）`);
      }
    }
  }, [props.transport]);

  useEffect(() => {
    void loadModelConfig();
  }, [loadModelConfig]);

  // 按分类排序：选中某厂商时自动取的“第一个模型”必须是该厂商最新最强的推荐款，而不是注册表里排第一的老模型。
  const loadedModels = useMemo(() => {
    const classMap = buildModelClassMap(models);
    return [...filterLoadedModels(models)].sort((a, b) => compareModelsByClassification(a, b, classMap));
  }, [models]);
  const loadedProviderIds = useMemo(() => new Set(loadedModels.map((model) => model.providerId)), [loadedModels]);
  const readyProviderList = useMemo(
    () => providers.filter((provider) => loadedProviderIds.has(provider.id)),
    [providers, loadedProviderIds],
  );
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const desktop = isDesktopApp();
  const readyProviders = readyProviderList.length;

  const modelsForProvider = (providerId?: string): ModelCatalogItem[] => {
    if (!providerId) return [];
    return loadedModels.filter((model) => model.providerId === providerId);
  };
  const defaultModels = modelsForProvider(defaults.defaultProviderId);
  const copilotModels = modelsForProvider(defaults.copilotProviderId);

  const normalizeDefaultsState = (raw: ExtendedModelDefaultsConfig): ExtendedModelDefaultsConfig => ({
    ...raw,
    defaultProviderId: raw.defaultProviderId ?? "",
    defaultModelId: raw.defaultModelId ?? "",
    copilotProviderId: raw.copilotProviderId ?? "",
    copilotModelId: raw.copilotModelId ?? "",
    commanderDefault: raw.commanderDefault ?? null,
  });

  const saveRouting = async (patch: Partial<ExtendedModelDefaultsConfig>): Promise<void> => {
    const merged: ExtendedModelDefaultsConfig = { ...defaults, ...patch };
    const payload: ExtendedModelDefaultsConfig = {
      ...merged,
      defaultProviderId: merged.defaultProviderId || undefined,
      defaultModelId: merged.defaultModelId || undefined,
      copilotProviderId: merged.copilotProviderId || undefined,
      copilotModelId: merged.copilotModelId || undefined,
      commanderDefault: "commanderDefault" in patch ? (patch.commanderDefault ?? null) : (defaults.commanderDefault ?? null),
    };
    setDefaults(normalizeDefaultsState(payload));
    try {
      const saved = await props.transport.rpc<ExtendedModelDefaultsConfig>("model.set_defaults", payload);
      setDefaults(normalizeDefaultsState(saved));
      serverTruth.setModelDefaults(saved);
      props.interactionStore.notify(L("模型路由已保存", "Model routing saved"), "success");
    } catch (err) {
      props.interactionStore.notify(L(`保存模型路由失败：${(err as Error).message}`, `Failed to save model routing: ${(err as Error).message}`), "error");
    }
  };

  return (
    <div className="page">
      <header className="page-head hub-page-head">
        <div className="hub-head-top">
          <div>
            <h1>
              {desktop
                ? locale === "zh-CN"
                  ? "模型、工具与工作台设置"
                  : t("settings.titleDesktop", locale)
                : locale === "zh-CN"
                  ? "模型、工具与本地服务设置"
                  : t("settings.titleWeb", locale)}
            </h1>
            <p>{desktop ? t("settings.descDesktop", locale) : t("settings.descWeb", locale)}</p>
          </div>
        </div>
        <div className="hub-head-bar">
          <div className="seg seg-control hub-tabs" role="tablist" aria-label={locale === "zh-CN" ? "设置分区" : "Settings Sections"}>
            <button
              type="button"
              role="tab"
              aria-selected={settingsTab === "models"}
              data-testid="settings-tab-models"
              className={`seg-btn ${settingsTab === "models" ? "active" : ""}`}
              onClick={() => setSettingsTab("models")}
            >
              {t("settings.tabModels", locale)}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={settingsTab === "tools"}
              data-testid="settings-tab-tools"
              className={`seg-btn ${settingsTab === "tools" ? "active" : ""}`}
              onClick={() => setSettingsTab("tools")}
            >
              {L("扩展与 MCP", "Extensions & MCP")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={settingsTab === "plugins"}
              data-testid="settings-tab-plugins"
              className={`seg-btn ${settingsTab === "plugins" ? "active" : ""}`}
              onClick={() => setSettingsTab("plugins")}
            >
              {L("应用与扩展", "Apps & Extensions")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={settingsTab === "components"}
              data-testid="settings-tab-components"
              className={`seg-btn ${settingsTab === "components" ? "active" : ""}`}
              onClick={() => setSettingsTab("components")}
            >
              {L("工作台工具", "Workbench Tools")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={settingsTab === "network"}
              data-testid="settings-tab-network"
              className={`seg-btn ${settingsTab === "network" ? "active" : ""}`}
              onClick={() => setSettingsTab("network")}
            >
              {t("settings.tabNetwork", locale)}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={settingsTab === "environment"}
              data-testid="settings-tab-environment"
              className={`seg-btn ${settingsTab === "environment" ? "active" : ""}`}
              onClick={() => setSettingsTab("environment")}
            >
              {t("settings.tabEnvironment", locale)}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={settingsTab === "appearance"}
              data-testid="settings-tab-appearance"
              className={`seg-btn ${settingsTab === "appearance" ? "active" : ""}`}
              onClick={() => setSettingsTab("appearance")}
            >
              {L("外观", "Appearance")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={settingsTab === "habits"}
              data-testid="settings-tab-habits"
              className={`seg-btn ${settingsTab === "habits" ? "active" : ""}`}
              onClick={() => setSettingsTab("habits")}
            >
              {L("习惯与快捷键", "Habits & Shortcuts")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={settingsTab === "updates"}
              data-testid="settings-tab-updates"
              className={`seg-btn ${settingsTab === "updates" ? "active" : ""}`}
              onClick={() => setSettingsTab("updates")}
            >
              {L("版本与更新", "Updates")}
            </button>
          </div>
          <div className="hub-head-actions">
            {!desktop && (
              <button className="btn primary" onClick={() => props.interactionStore.openModal("connect")}>
                {t("settings.connectConfig", locale)}
              </button>
            )}
          </div>
        </div>
      </header>

      <Suspense fallback={<div className="empty-box">{L("正在加载设置面板…", "Loading settings panel…")}</div>}>
      {settingsTab === "tools" ? (
        <ToolsMcpMenu
          transport={props.transport}
          baseUrl={props.server.connection.baseUrl}
          authToken={getIdeHostConfig()?.token ?? loadSession().connection?.token ?? ""}
          onNotify={(msg, tone) => props.interactionStore.notify(msg, tone)}
          onOpenAssistant={props.onOpenAssistant}
        />
      ) : settingsTab === "plugins" ? (
        <PluginManagerPanel
          baseUrl={props.server.connection.baseUrl}
          authToken={getIdeHostConfig()?.token ?? loadSession().connection?.token ?? ""}
          onNotify={(msg, tone) => props.interactionStore.notify(msg, tone)}
          onOpenMcpCenter={() => setSettingsTab("tools")}
          onOpenCustomApp={props.onOpenCustomApp}
        />
      ) : settingsTab === "components" ? (
        <BuiltinComponentsWorkspace
          transport={props.transport}
          interactionStore={props.interactionStore}
          onNavigateSettingsTab={setSettingsTab}
        />
      ) : settingsTab === "network" ? (
        <NetworkProxyPanel
          transport={props.transport}
          models={models}
          interactionStore={props.interactionStore}
          flushTop
        />
      ) : settingsTab === "environment" ? (
        <EnvironmentCapabilitiesWorkspace
          transport={props.transport}
          interactionStore={props.interactionStore}
          onNavigateSettingsTab={setSettingsTab}
        />
      ) : settingsTab === "appearance" ? (
        <AppearanceSettingsWorkspace
          onNotify={(msg, tone) => props.interactionStore.notify(msg, tone)}
        />
      ) : settingsTab === "habits" ? (
        <HabitsShortcutsWorkspace
          initialSubpage={habitsInitialSubpage}
          onNotify={(msg, tone) => props.interactionStore.notify(msg, tone)}
        />
      ) : settingsTab === "updates" ? (
        <UpdatesSettingsWorkspace
          baseUrl={props.server.connection.baseUrl}
          authToken={getIdeHostConfig()?.token ?? loadSession().connection?.token ?? ""}
          onNotify={(msg, tone) => props.interactionStore.notify(msg, tone)}
        />
      ) : (
        <ModelSettingsWorkspace
          transport={props.transport}
          providers={providers}
          models={models}
          defaults={defaults}
          agentDir={agentDir}
          desktop={desktop}
          connection={props.server.connection}
          modelError={modelError}
          interactionStore={props.interactionStore}
          onRefreshModels={loadModelConfig}
          onSaveRouting={saveRouting}
          onDefaultsChanged={(nextDefaults) => {
            setDefaults(normalizeDefaultsState(nextDefaults));
            serverTruth.setModelDefaults(nextDefaults);
          }}
          routingControls={
            <div style={{ display: "grid", gap: 8, gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))" }}>
              <label className="field" style={{ margin: 0 }}>
                <span>{L("默认执行模型 · 服务商", "Default Execution · Provider")}</span>
                <CalciteSelect
                  data-testid="routing-default-provider"
                  testId="routing-default-provider"
                  value={defaults.defaultProviderId ?? ""}
                  ariaLabel={L("默认执行模型服务商", "Default execution provider")}
                  onValueChange={(providerId) => {
                    const firstLoaded = modelsForProvider(providerId)[0]?.id;
                    void saveRouting({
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
                  data-testid="routing-default-model"
                  testId="routing-default-model"
                  value={defaults.defaultModelId ?? ""}
                  disabled={defaultModels.length === 0}
                  ariaLabel={L("默认执行模型", "Default execution model")}
                  onValueChange={(value) => void saveRouting({ defaultModelId: value || undefined })}
                  options={[
                    { value: "", label: L("未指定", "Not specified") },
                    ...defaultModels.map((model) => ({ value: model.id, label: model.name })),
                  ]}
                />
              </label>
              <label className="field" style={{ margin: 0 }}>
                <span>{L("AI 助手模型", "AI Assistant · Provider")}</span>
                <CalciteSelect
                  data-testid="routing-copilot-provider"
                  testId="routing-copilot-provider"
                  value={defaults.copilotProviderId ?? ""}
                  ariaLabel={L("AI 助手模型服务商", "AI Assistant provider")}
                  onValueChange={(providerId) => {
                    if (!providerId) {
                      void saveRouting({ copilotProviderId: undefined, copilotModelId: undefined });
                      return;
                    }
                    const firstLoaded = modelsForProvider(providerId)[0]?.id;
                    void saveRouting({ copilotProviderId: providerId, copilotModelId: firstLoaded });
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
                    onValueChange={(value) => void saveRouting({ copilotModelId: value || undefined })}
                    options={[
                      { value: "", label: L("未指定", "Not specified") },
                      ...copilotModels.map((model) => ({ value: model.id, label: model.name })),
                    ]}
                  />
                </label>
              )}
              <label className="field" style={{ margin: 0 }}>
                <span>{L("默认思考深度", "Default Thinking Level")}</span>
                <CalciteSelect
                  value={defaults.thinkingLevel ?? "off"}
                  ariaLabel={L("默认思考深度", "Default thinking level")}
                  onValueChange={(value) => void saveRouting({ thinkingLevel: value as ModelDefaultsConfig["thinkingLevel"] })}
                  options={["off", "low", "medium", "high"].map((level) => ({ value: level, label: localizeThinkingLevel(level, locale) }))}
                />
              </label>
              <CommanderDefaultPicker
                models={loadedModels}
                value={defaults.commanderDefault ?? null}
                onChange={(next) => void saveRouting({ commanderDefault: next })}
              />
            </div>
          }
          sidebarFooter={
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <span className="mono subtle" style={{ fontSize: 9 }}>
                {readyProviders > 0
                  ? L(`已就绪 ${readyProviders} 家模型服务商`, `${readyProviders} Ready Provider${readyProviders === 1 ? "" : "s"}`)
                  : L("尚未配置任何模型", "No models configured yet")}
              </span>
              <span
                className="tag mono"
                data-testid="settings-agent-dir"
                title={L("本地独立配置目录", "Local configuration directory")}
                style={{ fontSize: 8.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
              >
                {L("数据目录", "Data Dir")} · {agentDir?.trim() || "~/.calcite/agent"}
              </span>
              {!desktop ? (
                <>
                  {/* CONNECTION · LOCAL PERSISTENT */}
                  <span className="mono subtle" style={{ fontSize: 8.5 }}>
                    {props.server.connection.connected
                      ? L("已连接本地服务", "Connected to Local Daemon")
                      : L("未连接本地服务", "Disconnected from Local Daemon")}
                  </span>
                  <button
                    type="button"
                    className="btn tiny primary"
                    onClick={() => props.interactionStore.openModal("connect")}
                  >
                    {L("连接配置 / 密钥", "Connection / Token")}
                  </button>
                </>
              ) : (
                <span className="hint" style={{ margin: 0, fontSize: 8.5 }}>
                  {L("随桌面应用自动持久化加载", "Auto-persisted locally with Desktop App")}
                </span>
              )}
            </div>
          }
        />
      )}
      </Suspense>
    </div>
  );
}
