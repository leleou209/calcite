/**
 * 特殊模型管理三区块内容（绘画模型 / 音乐模型 / 3D 生成 / 语音与识别）：
 * - 主区域：四大分类模型列表、搜索筛选、点击选中、启停与移除；
 * - 副区域 1：提供商与归属模型清单 + 导入本地模型（ComfyUI / Whisper / Ollama / 本地权重文件或服务地址）；
 * - 副区域 2：调整选中特殊模型的默认参数与载入配置（按模态切换专属参数）。
 */
import { useMemo, useState } from "react";
import type { ModelCatalogItem, ProviderSummary } from "../types.ts";
import type { InteractionStore } from "../store/interaction-store.ts";
import {
  SPECIAL_CATEGORY_BADGE,
  SPECIAL_CATEGORY_META,
  defaultParamsForCategory,
  mergeSpecialModelsCatalog,
  type ModelSettingsPrefsSnapshot,
  type SpecialModelCategory,
  type SpecialModelEntry,
  type SpecialModelParams,
} from "../lib/model-settings-prefs.ts";
import { getDesktopBridge } from "../lib/desktop-bridge.ts";
import { CalciteSelect } from "./CalciteUi.tsx";
import { SearchInput } from "./SearchInput.tsx";
import { UiIcon, type UiIconName } from "./icons.tsx";
import { pickLocale, useLocale } from "../lib/i18n.ts";

export interface SpecialModelsPartsProps {
  providers: ProviderSummary[];
  models: ModelCatalogItem[];
  prefs: ModelSettingsPrefsSnapshot;
  onUpdatePrefs: (updater: (prev: ModelSettingsPrefsSnapshot) => ModelSettingsPrefsSnapshot) => void;
  interactionStore?: InteractionStore;
}

const CATEGORY_ICONS: Record<SpecialModelCategory, UiIconName> = {
  image: "image",
  music: "music",
  "3d": "box",
  audio: "mic",
};

export function useSpecialModelsParts(props: SpecialModelsPartsProps) {
  const { providers, models, prefs, onUpdatePrefs, interactionStore } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const [category, setCategory] = useState<SpecialModelCategory>("image");
  const [search, setSearch] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  // 导入本地模型表单
  const [localName, setLocalName] = useState("");
  const [localModelId, setLocalModelId] = useState("");
  const [localEndpoint, setLocalEndpoint] = useState("");
  const [localPath, setLocalPath] = useState("");
  const [localProviderId, setLocalProviderId] = useState("local-runtime");

  const providerNameMap = useMemo(
    () => Object.fromEntries(providers.map((p) => [p.id, p.name] as const)),
    [providers],
  );

  const allSpecialModels = useMemo(
    () => mergeSpecialModelsCatalog(models, providerNameMap, prefs),
    [models, providerNameMap, prefs],
  );

  const categoryCounts = useMemo(() => {
    const counts: Record<SpecialModelCategory, number> = { image: 0, music: 0, "3d": 0, audio: 0 };
    for (const item of allSpecialModels) counts[item.category] += 1;
    return counts;
  }, [allSpecialModels]);

  const filteredModels = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allSpecialModels.filter((item) => {
      if (item.category !== category) return false;
      if (!q) return true;
      return `${item.name} ${item.id} ${item.providerName} ${item.providerId}`.toLowerCase().includes(q);
    });
  }, [allSpecialModels, category, search]);

  const selectedModel: SpecialModelEntry | undefined = useMemo(() => {
    if (selectedKey) {
      const exact = filteredModels.find((m) => m.key === selectedKey) ?? allSpecialModels.find((m) => m.key === selectedKey);
      if (exact) return exact;
    }
    return filteredModels[0];
  }, [selectedKey, filteredModels, allSpecialModels]);

  const groupedByProvider = useMemo(() => {
    const map = new Map<string, { providerId: string; providerName: string; items: SpecialModelEntry[] }>();
    for (const item of filteredModels) {
      let group = map.get(item.providerId);
      if (!group) {
        group = { providerId: item.providerId, providerName: item.providerName, items: [] };
        map.set(item.providerId, group);
      }
      group.items.push(item);
    }
    return [...map.values()];
  }, [filteredModels]);

  const toggleEnabled = (entry: SpecialModelEntry, nextEnabled: boolean): void => {
    onUpdatePrefs((prev) => ({
      ...prev,
      specialOverrides: {
        ...prev.specialOverrides,
        [entry.key]: {
          ...prev.specialOverrides[entry.key],
          enabled: nextEnabled,
        },
      },
    }));
    interactionStore?.notify(
      nextEnabled
        ? L(`已启用特殊模型「${entry.name}」`, `Enabled "${entry.name}"`)
        : L(`已停用特殊模型「${entry.name}」`, `Disabled "${entry.name}"`),
      "info",
    );
  };

  const patchParams = (entry: SpecialModelEntry, patch: Partial<SpecialModelParams>): void => {
    onUpdatePrefs((prev) => ({
      ...prev,
      specialOverrides: {
        ...prev.specialOverrides,
        [entry.key]: {
          ...prev.specialOverrides[entry.key],
          params: {
            ...defaultParamsForCategory(entry.category),
            ...entry.params,
            ...patch,
          },
        },
      },
    }));
  };

  const updateProviderBinding = (entry: SpecialModelEntry, providerId: string): void => {
    onUpdatePrefs((prev) => ({
      ...prev,
      specialOverrides: {
        ...prev.specialOverrides,
        [entry.key]: {
          ...prev.specialOverrides[entry.key],
          providerId,
        },
      },
    }));
    interactionStore?.notify(L("已更新特殊模型归属提供商", "Updated provider binding"), "success");
  };

  const moveBackToGeneral = (entry: SpecialModelEntry): void => {
    onUpdatePrefs((prev) => ({
      ...prev,
      categoryOverrides: {
        ...prev.categoryOverrides,
        [entry.key]: "general",
      },
    }));
    if (selectedKey === entry.key) setSelectedKey(null);
    interactionStore?.notify(
      L(`已将「${entry.name}」移回「一般模型管理」`, `Moved "${entry.name}" back to General Models`),
      "info",
    );
  };

  const removeCustomModel = (entry: SpecialModelEntry): void => {
    onUpdatePrefs((prev) => {
      const nextOverrides = { ...prev.specialOverrides };
      delete nextOverrides[entry.key];
      return {
        ...prev,
        customSpecialModels: prev.customSpecialModels.filter((m) => m.key !== entry.key),
        specialOverrides: nextOverrides,
      };
    });
    if (selectedKey === entry.key) setSelectedKey(null);
    interactionStore?.notify(L(`已移除本地模型「${entry.name}」`, `Removed "${entry.name}"`), "info");
  };

  const pickLocalModelFile = async (): Promise<void> => {
    const bridge = getDesktopBridge();
    if (!bridge) {
      interactionStore?.notify(L("浏览器模式请直接填写本地模型文件路径或服务地址", "In web mode, enter local model path or endpoint URL directly"), "info");
      return;
    }
    const picked = await bridge.pickFiles({
      title: L("选择本地模型权重或配置文件", "Select local model file"),
    });
    if (picked && picked[0]) {
      setLocalPath(picked[0]);
      if (!localName.trim()) {
        const base = picked[0].split(/[\\/]/).pop() ?? "local-model";
        setLocalName(base.replace(/\.[^.]+$/, ""));
      }
    }
  };

  const importLocalModel = (): void => {
    const id = (localModelId.trim() || localName.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-")).replace(/^-+|-+$/g, "");
    const name = localName.trim() || id;
    if (!id) {
      interactionStore?.notify(L("请填写模型名称或模型 ID", "Enter a model name or ID"), "warn");
      return;
    }
    const pid = localProviderId.trim() || "local-runtime";
    const key = `local::${category}::${id}`;
    const entry: SpecialModelEntry = {
      key,
      id,
      name,
      category,
      providerId: pid,
      providerName: providerNameMap[pid] ?? (pid === "local-runtime" ? L("本机本地模型", "Local Runtime") : pid),
      source: "local",
      enabled: true,
      ...(localEndpoint.trim() ? { endpointUrl: localEndpoint.trim() } : {}),
      ...(localPath.trim() ? { localPath: localPath.trim() } : {}),
      params: defaultParamsForCategory(category),
    };
    onUpdatePrefs((prev) => ({
      ...prev,
      customSpecialModels: [entry, ...prev.customSpecialModels.filter((m) => m.key !== key)],
    }));
    setSelectedKey(key);
    setLocalName("");
    setLocalModelId("");
    setLocalEndpoint("");
    setLocalPath("");
    interactionStore?.notify(L(`已导入本地模型「${name}」`, `Imported local model "${name}"`), "success");
  };

  const activeCategoryMeta = SPECIAL_CATEGORY_META.find((c) => c.id === category) ?? SPECIAL_CATEGORY_META[0]!;

  // ── 主区域：绘画 / 音乐 / 3D 生成 / 语音与识别 分类模型列表 ─────────
  const main = (
    <section
      className="paper-panel"
      data-testid="special-models-main"
      style={{ display: "flex", flexDirection: "column", gap: 10, minWidth: 0 }}
    >
      <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
        <span className="eyebrow" style={{ margin: 0 }}>{L("特殊模型管理", "Special Model Catalog")}</span>
        <strong style={{ fontSize: 12 }}>{L("绘画 · 音乐 · 3D · 语音分类管理", "Image · Music · 3D · Speech")}</strong>
        <span className="mono subtle" style={{ fontSize: 9, marginLeft: "auto" }}>
          {L(`${allSpecialModels.filter((m) => m.enabled).length} 个已启用`, `${allSpecialModels.filter((m) => m.enabled).length} enabled`)}
        </span>
      </div>

      {/* 四大模态分类切换条 */}
      <div style={{ display: "grid", gap: 6, gridTemplateColumns: "repeat(auto-fit, minmax(110px, 1fr))" }} role="tablist">
        {SPECIAL_CATEGORY_META.map((cat) => {
          const active = cat.id === category;
          return (
            <button
              key={cat.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`special-category-${cat.id}`}
              onClick={() => {
                setCategory(cat.id);
                setSelectedKey(null);
              }}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                padding: "7px 9px",
                borderRadius: 8,
                cursor: "pointer",
                border: active ? "1px solid var(--accent, var(--primary-bg))" : "1px solid var(--border)",
                background: active
                  ? "color-mix(in srgb, var(--accent, var(--primary-bg)) 14%, var(--surface-2))"
                  : "var(--surface-2)",
                color: "var(--text-1)",
                fontSize: 11,
                fontWeight: active ? 700 : 500,
              }}
            >
              <UiIcon name={CATEGORY_ICONS[cat.id]} size={12} />
              <span style={{ flex: 1, textAlign: "left" }}>{locale === "en-US" ? cat.labelEn : cat.labelZh}</span>
              <span className="mono subtle" style={{ fontSize: 9 }}>{categoryCounts[cat.id]}</span>
            </button>
          );
        })}
      </div>

      <p className="hint" style={{ margin: 0, fontSize: 9.5 }}>
        {locale === "en-US" ? activeCategoryMeta.descEn : activeCategoryMeta.descZh}
      </p>

      <SearchInput
        value={search}
        onChange={setSearch}
        placeholder={L("搜索当前分类模型名称 / ID / 提供商…", "Search models by name / ID / provider…")}
        ariaLabel={L("搜索特殊模型", "Search special models")}
      />

      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {filteredModels.map((entry) => {
          const isSelected = selectedModel?.key === entry.key;
          return (
            <div
              key={entry.key}
              data-testid={`special-model-row-${entry.id}`}
              onClick={() => setSelectedKey(entry.key)}
              style={{
                border: isSelected ? "1px solid var(--accent, var(--primary-bg))" : "1px solid var(--border)",
                background: isSelected
                  ? "color-mix(in srgb, var(--accent, var(--primary-bg)) 10%, var(--surface-2))"
                  : "var(--surface-2)",
                borderRadius: 8,
                padding: "8px 10px",
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                gap: 8,
                flexWrap: "wrap",
              }}
            >
              <div style={{ flex: "1 1 180px", minWidth: 0 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <b style={{ fontSize: 11.5 }}>{entry.name}</b>
                  <span
                    className="tag yellow"
                    data-testid="special-modality-badge"
                    style={{ fontSize: 8, display: "inline-flex", alignItems: "center", gap: 3 }}
                  >
                    <UiIcon name={CATEGORY_ICONS[entry.category]} size={9} />
                    {locale === "en-US"
                      ? SPECIAL_CATEGORY_BADGE[entry.category].fullEn
                      : SPECIAL_CATEGORY_BADGE[entry.category].fullZh}
                  </span>
                  <span className={`tag ${entry.source === "local" ? "yellow" : entry.source === "cloud" ? "green" : ""}`} style={{ fontSize: 8 }}>
                    {entry.source === "local"
                      ? L("本地导入", "Local")
                      : entry.source === "cloud"
                        ? L("云端已接入", "Cloud")
                        : L("推荐模板", "Template")}
                  </span>
                </div>
                <div className="mono subtle" style={{ fontSize: 9, marginTop: 2 }}>
                  {entry.providerName} · {entry.id}
                </div>
                {(entry.descriptionZh || entry.descriptionEn || entry.localPath || entry.endpointUrl) && (
                  <div className="hint" style={{ margin: "2px 0 0", fontSize: 9 }}>
                    {entry.localPath || entry.endpointUrl || (locale === "en-US" ? entry.descriptionEn : entry.descriptionZh)}
                  </div>
                )}
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: 6 }} onClick={(e) => e.stopPropagation()}>
                <button
                  type="button"
                  className={`btn tiny ${entry.enabled ? "primary" : ""}`}
                  onClick={() => toggleEnabled(entry, !entry.enabled)}
                >
                  {entry.enabled ? L("已启用", "Enabled") : L("启用", "Enable")}
                </button>
                {entry.source === "cloud" && (
                  <button
                    type="button"
                    className="btn tiny ghost"
                    title={L("若此模型属于普通对话模型，可移回「一般模型管理」", "Move back to General Models if this is a standard chat model")}
                    onClick={() => moveBackToGeneral(entry)}
                  >
                    {L("移回一般", "To General")}
                  </button>
                )}
                {entry.source === "local" && (
                  <button
                    type="button"
                    className="btn tiny ghost"
                    aria-label={L(`删除 ${entry.name}`, `Delete ${entry.name}`)}
                    onClick={() => removeCustomModel(entry)}
                  >
                    <UiIcon name="trash" size={11} />
                  </button>
                )}
              </div>
            </div>
          );
        })}
        {filteredModels.length === 0 && (
          <p className="hint" style={{ margin: "8px 0" }}>
            {L("该分类下暂无匹配模型，可在右侧「导入本地模型」添加。", "No matching models in this category. Import a local model on the right.")}
          </p>
        )}
      </div>
    </section>
  );

  // ── 副区域 1：提供商与归属模型列表 + 导入本地模型 ─────────────────
  const subTop = (
    <section
      className="paper-panel"
      data-testid="special-models-subtop"
      style={{ display: "flex", flexDirection: "column", gap: 10, minWidth: 0 }}
    >
      <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
        <span className="eyebrow" style={{ margin: 0 }}>{L("提供商归属与本地导入", "Providers & Local Import")}</span>
        <span className="mono subtle" style={{ fontSize: 9, marginLeft: "auto" }}>
          {L(`${groupedByProvider.length} 家归属厂商`, `${groupedByProvider.length} providers`)}
        </span>
      </div>

      {/* 按提供商归属分组概览 */}
      <div style={{ display: "flex", flexDirection: "column", gap: 5, maxHeight: 150, overflowY: "auto" }}>
        {groupedByProvider.map((g) => (
          <div
            key={g.providerId}
            style={{
              border: "1px solid var(--border)",
              background: "var(--surface-2)",
              borderRadius: 7,
              padding: "6px 8px",
              display: "flex",
              flexDirection: "column",
              gap: 4,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <b style={{ fontSize: 10.5 }}>{g.providerName}</b>
              <span className="mono subtle" style={{ fontSize: 8.5 }}>{g.providerId}</span>
              <span className="mono subtle" style={{ fontSize: 8.5, marginLeft: "auto" }}>
                {L(`${g.items.length} 个`, `${g.items.length}`)}
              </span>
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
              {g.items.map((m) => (
                <button
                  key={m.key}
                  type="button"
                  className={`btn tiny ${selectedModel?.key === m.key ? "primary" : "ghost"}`}
                  style={{ fontSize: 9, padding: "2px 6px" }}
                  onClick={() => setSelectedKey(m.key)}
                >
                  {m.name}
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>

      {/* 导入本地模型表单 */}
      <div
        data-testid="special-local-import-form"
        style={{
          borderTop: "1px dashed var(--line)",
          paddingTop: 9,
          display: "flex",
          flexDirection: "column",
          gap: 7,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <UiIcon name="upload" size={12} />
          <b style={{ fontSize: 11 }}>
            {L(`导入本地${activeCategoryMeta.labelZh}`, `Import Local ${activeCategoryMeta.labelEn} Model`)}
          </b>
        </div>
        <div style={{ display: "grid", gap: 6, gridTemplateColumns: "1fr 1fr" }}>
          <input
            type="text"
            className="input"
            data-testid="special-local-name-input"
            value={localName}
            onChange={(e) => setLocalName(e.target.value)}
            placeholder={L("模型名称，如 ComfyUI Flux", "Model name, e.g. ComfyUI Flux")}
          />
          <input
            type="text"
            className="input"
            data-testid="special-local-id-input"
            value={localModelId}
            onChange={(e) => setLocalModelId(e.target.value)}
            placeholder={L("模型 ID（留空自动生成）", "Model ID (auto if blank)")}
          />
        </div>
        <div style={{ display: "grid", gap: 6, gridTemplateColumns: "1fr 1fr" }}>
          <input
            type="text"
            className="input"
            value={localEndpoint}
            onChange={(e) => setLocalEndpoint(e.target.value)}
            placeholder={L("本地服务地址，如 http://127.0.0.1:8188", "Local URL, e.g. http://127.0.0.1:8188")}
          />
          <CalciteSelect
            value={localProviderId}
            ariaLabel={L("归属提供商", "Provider")}
            options={[
              { value: "local-runtime", label: L("本机本地运行时 (Local)", "Local Runtime") },
              ...providers.slice(0, 30).map((p) => ({ value: p.id, label: p.name })),
            ]}
            onValueChange={setLocalProviderId}
          />
        </div>
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <input
            type="text"
            className="input"
            value={localPath}
            onChange={(e) => setLocalPath(e.target.value)}
            placeholder={L("本地权重/工作流文件路径（可选）", "Local weights/workflow file path (optional)")}
            style={{ flex: 1, minWidth: 0 }}
          />
          <button type="button" className="btn tiny" onClick={() => void pickLocalModelFile()}>
            <UiIcon name="folder-open" size={10} /> {L("选择文件", "Browse")}
          </button>
          <button
            type="button"
            className="btn tiny primary"
            data-testid="special-local-import-btn"
            onClick={importLocalModel}
          >
            <UiIcon name="plus" size={10} /> {L("导入模型", "Import")}
          </button>
        </div>
      </div>
    </section>
  );

  // ── 副区域 2：调整选中特殊模型的默认参数与载入配置 ─────────────────
  const subBottom = (
    <section
      className="paper-panel"
      data-testid="special-models-subbottom"
      style={{ display: "flex", flexDirection: "column", gap: 9, minWidth: 0 }}
    >
      <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
        <span className="eyebrow" style={{ margin: 0 }}>{L("默认参数与载入配置", "Default Params & Load Config")}</span>
        {selectedModel && (
          <span className="tag mono" style={{ fontSize: 8.5, marginLeft: "auto" }}>{selectedModel.name}</span>
        )}
      </div>

      {!selectedModel ? (
        <p className="hint" style={{ margin: 0 }}>{L("请先在左侧选中一个特殊模型。", "Select a model on the left to adjust parameters.")}</p>
      ) : (
        <>
          <div style={{ display: "grid", gap: 8, gridTemplateColumns: "1fr 1fr" }}>
            <label className="field" style={{ margin: 0 }}>
              <span>{L("归属提供商", "Assigned Provider")}</span>
              <CalciteSelect
                value={selectedModel.providerId}
                ariaLabel={L("归属提供商", "Assigned provider")}
                options={[
                  { value: selectedModel.providerId, label: selectedModel.providerName },
                  ...providers
                    .filter((p) => p.id !== selectedModel.providerId)
                    .slice(0, 30)
                    .map((p) => ({ value: p.id, label: p.name })),
                ]}
                onValueChange={(val) => updateProviderBinding(selectedModel, val)}
              />
            </label>
            <label className="field" style={{ margin: 0 }}>
              <span>{L("请求超时（秒）", "Timeout (sec)")}</span>
              <input
                type="number"
                className="input"
                min={10}
                max={600}
                value={selectedModel.params.timeoutSec ?? 120}
                onChange={(e) => patchParams(selectedModel, { timeoutSec: Math.max(10, Number(e.target.value) || 120) })}
              />
            </label>
          </div>

          {selectedModel.category === "image" && (
            <div style={{ display: "grid", gap: 8, gridTemplateColumns: "1fr 1fr" }}>
              <label className="field" style={{ margin: 0 }}>
                <span>{L("默认画幅比例", "Default Aspect Ratio")}</span>
                <CalciteSelect
                  value={selectedModel.params.aspectRatio ?? "1:1"}
                  ariaLabel={L("默认画幅比例", "Default aspect ratio")}
                  options={[
                    { value: "1:1", label: "1:1 (Square)" },
                    { value: "16:9", label: "16:9 (Landscape)" },
                    { value: "9:16", label: "9:16 (Portrait)" },
                    { value: "4:3", label: "4:3" },
                    { value: "3:4", label: "3:4" },
                  ]}
                  onValueChange={(val) => patchParams(selectedModel, { aspectRatio: val })}
                />
              </label>
              <label className="field" style={{ margin: 0 }}>
                <span>{L("默认画质档位", "Quality Preset")}</span>
                <CalciteSelect
                  value={selectedModel.params.quality ?? "hd"}
                  ariaLabel={L("默认画质档位", "Quality preset")}
                  options={[
                    { value: "standard", label: L("标准", "Standard") },
                    { value: "hd", label: L("高清 HD", "HD") },
                    { value: "ultra", label: L("超清 Ultra", "Ultra") },
                  ]}
                  onValueChange={(val) => patchParams(selectedModel, { quality: val as SpecialModelParams["quality"] })}
                />
              </label>
              <label className="field" style={{ margin: 0 }}>
                <span>{L("采样步数 (Steps)", "Sampling Steps")}</span>
                <input
                  type="number"
                  className="input"
                  min={1}
                  max={100}
                  value={selectedModel.params.steps ?? 28}
                  onChange={(e) => patchParams(selectedModel, { steps: Math.max(1, Number(e.target.value) || 28) })}
                />
              </label>
              <label className="field" style={{ margin: 0 }}>
                <span>{L("单次默认张数", "Default Image Count")}</span>
                <input
                  type="number"
                  className="input"
                  min={1}
                  max={8}
                  value={selectedModel.params.maxImages ?? 1}
                  onChange={(e) => patchParams(selectedModel, { maxImages: Math.min(8, Math.max(1, Number(e.target.value) || 1)) })}
                />
              </label>
            </div>
          )}

          {selectedModel.category === "music" && (
            <div style={{ display: "grid", gap: 8, gridTemplateColumns: "1fr 1fr" }}>
              <label className="field" style={{ margin: 0 }}>
                <span>{L("默认时长（秒）", "Duration (sec)")}</span>
                <input
                  type="number"
                  className="input"
                  min={10}
                  max={300}
                  value={selectedModel.params.durationSec ?? 60}
                  onChange={(e) => patchParams(selectedModel, { durationSec: Math.max(10, Number(e.target.value) || 60) })}
                />
              </label>
              <label className="field" style={{ margin: 0 }}>
                <span>{L("音频导出格式", "Audio Format")}</span>
                <CalciteSelect
                  value={selectedModel.params.audioFormat ?? "mp3"}
                  ariaLabel={L("音频导出格式", "Audio format")}
                  options={[
                    { value: "mp3", label: "MP3" },
                    { value: "wav", label: "WAV" },
                    { value: "flac", label: "FLAC" },
                  ]}
                  onValueChange={(val) => patchParams(selectedModel, { audioFormat: val as SpecialModelParams["audioFormat"] })}
                />
              </label>
              <label className="check-row" style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 10, gridColumn: "1 / -1" }}>
                <input
                  type="checkbox"
                  checked={selectedModel.params.instrumental === true}
                  onChange={(e) => patchParams(selectedModel, { instrumental: e.target.checked })}
                />
                <span>{L("默认纯器乐（无人声）", "Instrumental only by default")}</span>
              </label>
            </div>
          )}

          {selectedModel.category === "3d" && (
            <div style={{ display: "grid", gap: 8, gridTemplateColumns: "1fr 1fr" }}>
              <label className="field" style={{ margin: 0 }}>
                <span>{L("网格输出格式", "Mesh Format")}</span>
                <CalciteSelect
                  value={selectedModel.params.meshFormat ?? "glb"}
                  ariaLabel={L("网格输出格式", "Mesh format")}
                  options={[
                    { value: "glb", label: "GLB (glTF Binary)" },
                    { value: "obj", label: "OBJ" },
                    { value: "fbx", label: "FBX" },
                  ]}
                  onValueChange={(val) => patchParams(selectedModel, { meshFormat: val as SpecialModelParams["meshFormat"] })}
                />
              </label>
              <label className="field" style={{ margin: 0 }}>
                <span>{L("默认面数精度", "Polygon Density")}</span>
                <CalciteSelect
                  value={selectedModel.params.polyCount ?? "medium"}
                  ariaLabel={L("默认面数精度", "Polygon density")}
                  options={[
                    { value: "low", label: L("低模 (游戏/预览)", "Low Poly") },
                    { value: "medium", label: L("中模 (通用)", "Medium") },
                    { value: "high", label: L("高模 (影视/打印)", "High Poly") },
                  ]}
                  onValueChange={(val) => patchParams(selectedModel, { polyCount: val as SpecialModelParams["polyCount"] })}
                />
              </label>
              <label className="check-row" style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 10, gridColumn: "1 / -1" }}>
                <input
                  type="checkbox"
                  checked={selectedModel.params.pbrTextures !== false}
                  onChange={(e) => patchParams(selectedModel, { pbrTextures: e.target.checked })}
                />
                <span>{L("默认生成 PBR 贴图材质", "Generate PBR textures by default")}</span>
              </label>
            </div>
          )}

          {selectedModel.category === "audio" && (
            <div style={{ display: "grid", gap: 8, gridTemplateColumns: "1fr 1fr" }}>
              <label className="field" style={{ margin: 0 }}>
                <span>{L("默认音色 (Voice)", "Default Voice")}</span>
                <input
                  type="text"
                  className="input"
                  value={selectedModel.params.voice ?? "alloy"}
                  onChange={(e) => patchParams(selectedModel, { voice: e.target.value })}
                />
              </label>
              <label className="field" style={{ margin: 0 }}>
                <span>{L("默认识别/合成语种", "Default Language")}</span>
                <CalciteSelect
                  value={selectedModel.params.language ?? "zh-CN"}
                  ariaLabel={L("默认语种", "Default language")}
                  options={[
                    { value: "zh-CN", label: "中文 (zh-CN)" },
                    { value: "en-US", label: "English (en-US)" },
                    { value: "ja-JP", label: "日本語 (ja-JP)" },
                    { value: "auto", label: L("自动检测", "Auto Detect") },
                  ]}
                  onValueChange={(val) => patchParams(selectedModel, { language: val })}
                />
              </label>
              <label className="field" style={{ margin: 0 }}>
                <span>{L("默认语速", "Speech Speed")}</span>
                <input
                  type="number"
                  className="input"
                  step={0.1}
                  min={0.5}
                  max={2.0}
                  value={selectedModel.params.speed ?? 1.0}
                  onChange={(e) => patchParams(selectedModel, { speed: Math.min(2, Math.max(0.5, Number(e.target.value) || 1)) })}
                />
              </label>
              <label className="check-row" style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 10, alignSelf: "end", paddingBottom: 6 }}>
                <input
                  type="checkbox"
                  checked={selectedModel.params.timestamps !== false}
                  onChange={(e) => patchParams(selectedModel, { timestamps: e.target.checked })}
                />
                <span>{L("识别输出词/句级时间戳", "Include timestamps in ASR")}</span>
              </label>
            </div>
          )}

          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", paddingTop: 4 }}>
            <button
              type="button"
              className={`btn tiny ${selectedModel.enabled ? "primary" : ""}`}
              onClick={() => toggleEnabled(selectedModel, !selectedModel.enabled)}
            >
              {selectedModel.enabled ? L("已载入启用", "Enabled in Pool") : L("立即启用该模型", "Enable Model")}
            </button>
            <button
              type="button"
              className="btn tiny ghost"
              onClick={() => {
                patchParams(selectedModel, defaultParamsForCategory(selectedModel.category));
                interactionStore?.notify(L("已恢复默认参数", "Reset to default parameters"), "info");
              }}
            >
              {L("恢复默认参数", "Reset Defaults")}
            </button>
          </div>
        </>
      )}
    </section>
  );

  return {
    main,
    subTop,
    subBottom,
    enabledCount: allSpecialModels.filter((m) => m.enabled).length,
    totalCount: allSpecialModels.length,
    setCategory,
  };
}
