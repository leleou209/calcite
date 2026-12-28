/**
 * U07 · 顶部已载入模型摘要条与默认执行/Copilot/指挥官默认模型配置栏（自 ProviderMenu.tsx 拆出）。
 */
import { useMemo } from "react";
import type { ModelDefaultsConfig, ProviderSummary } from "../../types.ts";
import type { LoadedModelCatalogItem } from "../../components/wave3-ui-logic.ts";
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import { UiIcon } from "../../components/icons.tsx";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import type { SpecialModelCategory } from "../../lib/model-settings-prefs.ts";
import { CommanderDefaultPicker, type CommanderDefaultValue } from "./ModelSelector.tsx";
import { THINKING_LEVELS, localizeThinkingLevelOption } from "./ProviderFormHelpers.ts";

export type ExtendedDefaults = ModelDefaultsConfig & { commanderDefault?: CommanderDefaultValue | null };

export interface ProviderSummaryBarProps {
  loadedModels: LoadedModelCatalogItem[];
  visibleLoadedModels: LoadedModelCatalogItem[];
  hiddenSpecialModels: LoadedModelCatalogItem[];
  readyProviderCount: number;
  hideSpecialModels?: boolean;
  resolveSpecialCategory: (providerId: string, modelId: string, modelName?: string) => SpecialModelCategory | null;
  onJumpToSpecialModels?: (category?: SpecialModelCategory) => void;
  locale: LocaleId;
}

export function ProviderSummaryBar(props: ProviderSummaryBarProps) {
  const L = (zh: string, en: string): string => pickLocale(props.locale, zh, en);
  return (
    <div
      data-testid="loaded-models-summary"
      style={{
        border: "1px solid var(--line)",
        background: "var(--paper-2)",
        borderRadius: 10,
        padding: "10px 12px",
        display: "flex",
        gap: 8,
        alignItems: "baseline",
        flexWrap: "wrap",
      }}
    >
      <span
        aria-hidden="true"
        style={{
          width: 9,
          height: 9,
          borderRadius: 99,
          background: props.loadedModels.length > 0 ? "var(--green)" : "var(--amber)",
          display: "inline-block",
        }}
      />
      <strong style={{ fontSize: 12 }}>
        {props.hideSpecialModels
          ? L(
              `已载入 ${props.visibleLoadedModels.length} 个一般模型 · 来自 ${props.readyProviderCount} 家已就绪提供商`,
              `${props.visibleLoadedModels.length} General Model(s) · ${props.readyProviderCount} Ready Provider(s)`,
            )
          : L(
              `已载入 ${props.loadedModels.length} 个可用模型 · 来自 ${props.readyProviderCount} 家已就绪提供商`,
              `${props.loadedModels.length} Loaded Model(s) · ${props.readyProviderCount} Ready Provider(s)`,
            )}
      </strong>
      {props.hiddenSpecialModels.length > 0 && (
        <button
          type="button"
          className="btn tiny"
          data-testid="jump-to-special-models-banner"
          style={{ marginLeft: "auto" }}
          onClick={() => {
            const first = props.hiddenSpecialModels[0]!;
            const firstCat = props.resolveSpecialCategory(first.providerId, first.id, first.name);
            props.onJumpToSpecialModels?.(firstCat ?? undefined);
          }}
        >
          <UiIcon name="sparkles" size={10} />{" "}
          {L(
            `另有 ${props.hiddenSpecialModels.length} 个特殊模型已归类至「特殊模型管理」`,
            `${props.hiddenSpecialModels.length} special model(s) moved to Special Models`,
          )}
        </button>
      )}
      <span className="mono subtle" style={{ fontSize: 9 }}>
        {props.loadedModels.length > 0
          ? L("节点与 AI 助手只会使用这里列出的模型；未配 Key 的内置模型不参与选择", "Nodes and AI Assistant only use models listed here")
          : L("填入 API Key 或添加兼容端点后，模型才会进入这里与节点下拉", "Add an API key or compatible endpoint to make models available")}
      </span>
    </div>
  );
}

export interface ProviderDefaultsBarProps {
  providers: ProviderSummary[];
  loadedModels: LoadedModelCatalogItem[];
  readyProviderIds: ReadonlySet<string>;
  draftDefaults: ExtendedDefaults;
  onApplyDefaults: (patch: Partial<ExtendedDefaults>) => void;
  onChangeDefaultProvider: (providerId: string) => void;
  locale: LocaleId;
}

export function ProviderDefaultsBar(props: ProviderDefaultsBarProps) {
  const { providers, loadedModels, readyProviderIds, draftDefaults, locale } = props;
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const defaultProviderModels = useMemo(
    () => loadedModels.filter((m) => m.providerId === draftDefaults.defaultProviderId),
    [loadedModels, draftDefaults.defaultProviderId],
  );
  const copilotProviderModels = useMemo(
    () => loadedModels.filter((m) => m.providerId === draftDefaults.copilotProviderId),
    [loadedModels, draftDefaults.copilotProviderId],
  );

  return (
    <div
      className="model-defaults-bar"
      style={{ border: "1px solid var(--line)", padding: "12px 14px", background: "var(--paper-2)", marginTop: 10 }}
    >
      <div className="row-actions" style={{ alignItems: "center", marginTop: 0 }}>
        <strong style={{ fontSize: 12 }}>
          {loadedModels.length > 0
            ? L(`默认执行 / Copilot · 仅列已载入的 ${loadedModels.length} 个模型`, `Default Execution / Copilot · ${loadedModels.length} loaded model(s)`)
            : L("尚未载入任何可用模型", "No loaded models yet")}
        </strong>
        <span className="mono subtle" style={{ fontSize: 9 }}>
          {L("密钥只保存在本机 Daemon，前端只显示脱敏状态", "API keys stay locally in the daemon; only masked status is displayed")}
        </span>
      </div>
      <div
        className="settings-grid"
        style={{ marginTop: 10, gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", display: "grid", gap: 10 }}
      >
        <label className="field" style={{ margin: 0 }}>
          <span>{L("默认执行模型 · 服务商", "Default Execution · Provider")}</span>
          <CalciteSelect
            value={draftDefaults.defaultProviderId ?? ""}
            ariaLabel={L("默认执行模型服务商", "Default execution provider")}
            disabled={providers.length === 0}
            options={[
              { value: "", label: L("未指定", "Not specified") },
              ...providers.filter((p) => readyProviderIds.has(p.id)).map((p) => ({ value: p.id, label: `${p.name} · ${L("已载入", "Loaded")}` })),
            ]}
            onValueChange={props.onChangeDefaultProvider}
          />
        </label>
        <label className="field" style={{ margin: 0 }}>
          <span>{L("默认执行模型 · 模型", "Default Execution · Model")}</span>
          <CalciteSelect
            value={draftDefaults.defaultModelId ?? ""}
            ariaLabel={L("默认执行模型", "Default execution model")}
            disabled={defaultProviderModels.length === 0}
            options={[
              { value: "", label: L("未指定", "Not specified") },
              ...defaultProviderModels.map((m) => ({ value: m.id, label: `${m.name}${m.reasoning ? " · reasoning" : ""}` })),
            ]}
            onValueChange={(value) => props.onApplyDefaults({ defaultModelId: value || undefined })}
          />
        </label>
        <label className="field" style={{ margin: 0 }}>
          <span>{L("Copilot 模型", "AI Assistant · Provider")}</span>
          <CalciteSelect
            value={draftDefaults.copilotProviderId ?? ""}
            ariaLabel={L("Copilot 模型服务商", "AI Assistant provider")}
            options={[
              { value: "", label: L("跟随默认", "Follow Default") },
              ...providers.filter((p) => readyProviderIds.has(p.id)).map((p) => ({ value: p.id, label: `${p.name} · ${L("已载入", "Loaded")}` })),
            ]}
            onValueChange={(providerId) => {
              if (!providerId) props.onApplyDefaults({ copilotProviderId: undefined, copilotModelId: undefined });
              else {
                const modelId = loadedModels.find((m) => m.providerId === providerId)?.id;
                props.onApplyDefaults({ copilotProviderId: providerId, ...(modelId ? { copilotModelId: modelId } : {}) });
              }
            }}
          />
        </label>
        {draftDefaults.copilotProviderId && (
          <label className="field" style={{ margin: 0 }}>
            <span>{L("AI 助手 · 模型", "AI Assistant · Model")}</span>
            <CalciteSelect
              value={draftDefaults.copilotModelId ?? ""}
              ariaLabel={L("Copilot 模型", "AI Assistant model")}
              options={[
                { value: "", label: L("未指定", "Not specified") },
                ...copilotProviderModels.map((m) => ({ value: m.id, label: m.name })),
              ]}
              onValueChange={(value) => props.onApplyDefaults({ copilotModelId: value || undefined })}
            />
          </label>
        )}
        <label className="field" style={{ margin: 0 }}>
          <span>{L("默认思考深度", "Default Thinking Level")}</span>
          <CalciteSelect
            value={draftDefaults.thinkingLevel ?? "off"}
            ariaLabel={L("默认思考深度", "Default thinking level")}
            options={THINKING_LEVELS.map((level) => ({ value: level, label: localizeThinkingLevelOption(level, locale) }))}
            onValueChange={(value) => props.onApplyDefaults({ thinkingLevel: value as ModelDefaultsConfig["thinkingLevel"] })}
          />
        </label>
        <CommanderDefaultPicker
          models={loadedModels}
          value={draftDefaults.commanderDefault ?? null}
          onChange={(next) => props.onApplyDefaults({ commanderDefault: next })}
        />
      </div>
    </div>
  );
}
