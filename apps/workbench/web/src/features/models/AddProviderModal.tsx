/**
 * U07 · CC Switch 式「添加提供商 / 自定义兼容端点」弹窗（自 ProviderMenu.tsx 拆出）。
 */
import type { CustomProviderApi, ProviderSummary } from "../../types.ts";
import { OPENAI_COMPAT_PROTOCOL_LABEL } from "../../components/wave3-ui-logic.ts";
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import { SearchInput } from "../../components/SearchInput.tsx";
import { IconPlus, UiIcon } from "../../components/icons.tsx";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import {
  PROVIDER_PRESETS,
  isLocalBaseUrl,
  localizeProtocolDisplay,
  type CustomFormState,
  type ProviderPreset,
} from "./ProviderFormHelpers.ts";

export interface AddProviderModalProps {
  open: boolean;
  builtinCount: number;
  modalProviders: ProviderSummary[];
  addSearch: string;
  onAddSearchChange: (next: string) => void;
  modalProviderId: string | null;
  onSelectModalProvider: (id: string | null) => void;
  showCustomForm: boolean;
  onShowCustomForm: (show: boolean) => void;
  keyDrafts: Record<string, string>;
  onKeyDraftChange: (providerId: string, next: string) => void;
  showSecrets: Record<string, boolean>;
  onToggleSecret: (providerId: string) => void;
  busyKey: string | null;
  onSaveKeyAndCloseRow: (providerId: string) => Promise<void>;
  onApplyPreset: (preset: ProviderPreset) => void;
  form: CustomFormState;
  onFormChange: (next: CustomFormState) => void;
  baseUrlPreview: { baseUrl: string; changed: boolean; hint?: string };
  manualModelInput: string;
  onManualModelInputChange: (next: string) => void;
  onAddManualModelIds: () => void;
  discovering: boolean;
  discovered: Array<{ id: string; name: string }>;
  filteredDiscovered: Array<{ id: string; name: string }>;
  discoveredQuery: string;
  onDiscoveredQueryChange: (next: string) => void;
  discoveredChecks: Record<string, boolean>;
  onToggleDiscoveredCheck: (id: string, checked: boolean) => void;
  discoveredCheckedCount: number;
  discoverError: string | null;
  onDiscoverRemote: () => Promise<void>;
  onImportDiscovered: () => void;
  formError: string | null;
  onClearFormError: () => void;
  submitting: boolean;
  onSubmitCustom: () => Promise<boolean>;
  onClose: () => void;
  locale: LocaleId;
}

export function AddProviderModal(props: AddProviderModalProps) {
  if (!props.open) return null;
  const { locale, form, baseUrlPreview } = props;
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={L("添加提供商", "Add Provider")}
      data-testid="add-provider-modal"
      onClick={(event) => {
        if (event.target === event.currentTarget) props.onClose();
      }}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 150,
        background: "color-mix(in srgb, var(--ink) 38%, transparent)",
        display: "grid",
        placeItems: "center",
        padding: 16,
      }}
    >
      <div
        className="add-provider-modal-card"
        style={{
          width: "min(880px, 100%)",
          maxHeight: "88vh",
          overflow: "auto",
          background: "var(--surface-1)",
          color: "var(--text-1)",
          border: "1px solid var(--border)",
          borderRadius: 14,
          boxShadow: "0 26px 60px color-mix(in srgb, var(--ink) 36%, transparent)",
          padding: 14,
          display: "grid",
          gap: 10,
        }}
      >
        <header style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
          <strong style={{ fontSize: 14 }}>{L("添加提供商 / 兼容端点", "Add Provider / Compatible Endpoint")}</strong>
          <span className="hint" style={{ fontSize: 10 }}>
            {L(
              `搜索内置 ${props.builtinCount} 家厂商，点一下粘贴 Key 即可载入模型`,
              `Search ${props.builtinCount} built-in providers and paste an API key to load models`,
            )}
          </span>
          <button
            type="button"
            className="btn tiny ghost"
            style={{ marginLeft: "auto", border: "none" }}
            aria-label={L("关闭添加提供商弹窗", "Close Add Provider dialog")}
            onClick={props.onClose}
          >
            <UiIcon name="close" size={11} />
          </button>
        </header>

        {!props.showCustomForm ? (
          <>
            <div className={`calcite-search-wrap${props.addSearch.length > 0 ? " has-value" : ""}`} style={{ width: "100%" }}>
              <input
                type="text"
                autoFocus
                className="calcite-search-input"
                data-testid="add-provider-search"
                value={props.addSearch}
                onChange={(event) => props.onAddSearchChange(event.target.value)}
                placeholder={L("搜索厂商名称 / ID，如 deepseek、anthropic、硅基流动…", "Search provider name / ID…")}
                aria-label={L("搜索提供商", "Search providers")}
                style={{
                  width: "100%",
                  border: "1px solid var(--border)",
                  borderRadius: 9,
                  padding: "9px 28px 9px 11px",
                  fontSize: 12,
                  background: "var(--surface-2)",
                  color: "var(--text-1)",
                }}
              />
              {props.addSearch.length > 0 && (
                <button
                  type="button"
                  className="calcite-search-clear"
                  data-testid="add-provider-search-clear"
                  aria-label={L("清空搜索", "Clear search")}
                  title={L("清空搜索", "Clear search")}
                  onClick={() => props.onAddSearchChange("")}
                >
                  <UiIcon name="close" size={11} />
                </button>
              )}
            </div>

            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {PROVIDER_PRESETS.map((preset) => (
                <button
                  key={preset.key}
                  type="button"
                  className="btn tiny"
                  data-testid="provider-preset-chip"
                  title={locale === "en-US" ? preset.descriptionEn : preset.description}
                  onClick={() => {
                    props.onApplyPreset(preset);
                    props.onSelectModalProvider(null);
                  }}
                >
                  {locale === "en-US" ? preset.labelEn : preset.label}
                </button>
              ))}
            </div>

            <div style={{ display: "grid", gap: 4, maxHeight: 280, overflowY: "auto", border: "1px solid var(--line)", borderRadius: 10, padding: 6 }}>
              {props.modalProviders.map((provider) => {
                const active = props.modalProviderId === provider.id;
                return (
                  <div key={provider.id} data-provider-id={provider.id} className={`add-provider-row-wrap${active ? " is-active" : ""}`}>
                    <button
                      type="button"
                      data-testid="add-provider-row"
                      onClick={() => props.onSelectModalProvider(active ? null : provider.id)}
                      style={{
                        width: "100%",
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                        padding: "7px 9px",
                        background: "transparent",
                        border: 0,
                        textAlign: "left",
                        cursor: "pointer",
                      }}
                    >
                      <span
                        aria-hidden="true"
                        style={{
                          width: 8,
                          height: 8,
                          borderRadius: 99,
                          flex: "none",
                          background: provider.configured ? "var(--green)" : "var(--gray-2)",
                        }}
                      />
                      <b style={{ fontSize: 12 }}>{provider.name}</b>
                      <span className="mono subtle" style={{ fontSize: 9 }}>{provider.id}</span>
                      <span className={`tag ${provider.kind === "custom" ? "yellow" : ""}`} style={{ fontSize: 8 }}>
                        {locale === "zh-CN" ? (provider.kind === "custom" ? "自定义" : "内置") : (provider.kind === "custom" ? "Custom" : "Built-in")}
                      </span>
                      <span className="mono subtle" style={{ marginLeft: "auto", fontSize: 9 }}>
                        {provider.configured
                          ? `${L("已就绪", "Ready")}${provider.keyMask ? ` · ${provider.keyMask}` : ""}`
                          : L("点此填 Key", "Click to set key")}
                      </span>
                    </button>
                    {active && (
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", padding: "0 9px 9px" }}>
                        <input
                          type={props.showSecrets[provider.id] ? "text" : "password"}
                          autoFocus
                          value={props.keyDrafts[provider.id] ?? ""}
                          onChange={(event) => props.onKeyDraftChange(provider.id, event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                              event.preventDefault();
                              void props.onSaveKeyAndCloseRow(provider.id);
                            }
                          }}
                          placeholder={L("粘贴 API Key（只保存在本机 Daemon）", "Paste API Key (stored locally in daemon only)")}
                          autoComplete="new-password"
                          style={{
                            flex: "1 1 280px",
                            minWidth: 280,
                            maxWidth: "100%",
                            border: "1px solid var(--border)",
                            background: "var(--surface-2)",
                            color: "var(--text-1)",
                            borderRadius: 6,
                            padding: "7px 9px",
                            fontSize: 11,
                          }}
                        />
                        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", flexShrink: 0 }}>
                          <button type="button" className="btn tiny" onClick={() => props.onToggleSecret(provider.id)}>
                            {props.showSecrets[provider.id] ? L("隐藏", "Hide") : L("显示", "Show")}
                          </button>
                          <button
                            type="button"
                            className="btn tiny primary"
                            disabled={props.busyKey === provider.id}
                            onClick={() => void props.onSaveKeyAndCloseRow(provider.id)}
                          >
                            {props.busyKey === provider.id ? L("保存中…", "Saving…") : L("保存 Key 并载入模型", "Save Key & Load Models")}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
              {props.modalProviders.length === 0 && <p className="hint" style={{ margin: 6 }}>{L("没有匹配的内置厂商。", "No matching providers.")}</p>}
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", borderTop: "1px dashed var(--line)", paddingTop: 8 }}>
              <button
                type="button"
                className="btn small primary"
                data-testid="open-custom-provider-form-btn"
                onClick={() => {
                  props.onShowCustomForm(true);
                  props.onSelectModalProvider(null);
                }}
              >
                <IconPlus size={12} /> {L("手动添加 OpenAI 兼容端点", "Add Custom OpenAI-Compatible Endpoint")}
              </button>
              <span className="hint" style={{ fontSize: 9 }}>
                {L("任意兼容 /v1/chat/completions 的地址都可以；URL 会自动规整。", "Works with any /v1/chat/completions endpoint; URLs are auto-normalized.")}
              </span>
            </div>
          </>
        ) : (
          <>
            <div className="provider-back-nav">
              <button
                type="button"
                className="btn tiny"
                data-testid="provider-back-to-list-btn"
                onClick={() => {
                  props.onShowCustomForm(false);
                  props.onClearFormError();
                }}
              >
                <UiIcon name="chevron-left" size={10} /> {L("返回厂商列表", "Back to Providers")}
              </button>
              <div className="provider-back-nav-presets">
                {PROVIDER_PRESETS.map((preset) => (
                  <button
                    key={preset.key}
                    type="button"
                    className={`btn tiny${form.providerId === preset.providerId ? " primary" : " ghost"}`}
                    title={locale === "en-US" ? preset.descriptionEn : preset.description}
                    onClick={() => props.onApplyPreset(preset)}
                  >
                    {locale === "en-US" ? preset.labelEn : preset.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="custom-provider-form" style={{ border: "1px solid var(--border)", background: "var(--surface-2)", color: "var(--text-1)", borderRadius: 10, padding: 12 }}>
              <span className="eyebrow">{L("OpenAI 兼容端点", "OpenAI-Compatible Endpoint")}</span>
              <div className="settings-grid" style={{ display: "grid", gap: 8, gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))" }}>
                <label className="field" style={{ margin: 0 }}>
                  <span>{L("服务商标识", "Provider ID")}</span>
                  <input value={form.providerId} onChange={(e) => { props.onFormChange({ ...form, providerId: e.target.value }); if (props.formError) props.onClearFormError(); }} placeholder="custom-relay" />
                </label>
                <label className="field" style={{ margin: 0 }}>
                  <span>{L("服务商名称", "Provider Name")}</span>
                  <input value={form.name} onChange={(e) => { props.onFormChange({ ...form, name: e.target.value }); if (props.formError) props.onClearFormError(); }} placeholder={L("我的中转站", "My Custom Proxy")} />
                </label>
                <label className="field" style={{ margin: 0 }}>
                  <span>{L("协议格式", "Protocol")}</span>
                  <CalciteSelect
                    value={form.api}
                    ariaLabel={L("协议格式", "Protocol")}
                    options={[
                      {
                        value: "openai-completions",
                        label: locale === "zh-CN"
                          ? OPENAI_COMPAT_PROTOCOL_LABEL.replace(/Chat Completions/g, "标准对话接口")
                          : localizeProtocolDisplay("openai-completions", locale),
                      },
                      { value: "openai-responses", label: localizeProtocolDisplay("openai-responses", locale) },
                      { value: "anthropic-messages", label: localizeProtocolDisplay("anthropic-messages", locale) },
                      { value: "google-generative-ai", label: localizeProtocolDisplay("google-generative-ai", locale) },
                    ]}
                    onValueChange={(next) => props.onFormChange({ ...form, api: next as CustomProviderApi })}
                  />
                </label>
                <label className="field" style={{ margin: 0, gridColumn: "1 / -1" }}>
                  <span>{L("接口地址（可粘贴完整请求地址，会自动规整）", "Base URL (full endpoint URLs are auto-normalized)")}</span>
                  <input
                    value={form.baseUrl}
                    onChange={(e) => { props.onFormChange({ ...form, baseUrl: e.target.value }); if (props.formError) props.onClearFormError(); }}
                    placeholder={L("https://api.example.com/v1 或 https://api.example.com/v1/chat/completions", "https://api.example.com/v1 or https://api.example.com/v1/chat/completions")}
                  />
                </label>
                <label className="field" style={{ margin: 0, gridColumn: "1 / -1" }}>
                  <span>{L("API Key（可选）", "API Key (optional)")}</span>
                  <input
                    type="password"
                    data-testid="custom-provider-apikey-input"
                    value={form.apiKey}
                    onChange={(e) => props.onFormChange({ ...form, apiKey: e.target.value })}
                    placeholder={L("留空则稍后单独保存；本地 Ollama 可留空", "Leave blank to add later; optional for local Ollama")}
                    style={{ flex: 1, width: "100%", minWidth: 280 }}
                  />
                </label>
              </div>

              {!form.apiKey.trim() && form.baseUrl.trim() && !isLocalBaseUrl(baseUrlPreview.baseUrl || form.baseUrl) && (
                <p className="hint provider-notice-warn" data-testid="provider-empty-key-notice">
                  {L(
                    "提示：当前未填写 API Key，保存后仍需在服务商卡片中补充密钥才能调用远端模型（本地服务如 Ollama 可留空）。",
                    "Note: No API key entered. You can save now and add the key on the provider card later (local endpoints like Ollama do not require a key).",
                  )}
                </p>
              )}

              <p
                className="hint"
                data-testid="base-url-preview"
                style={{ margin: "8px 0 0", lineHeight: 1.6, color: baseUrlPreview.changed ? "var(--amber)" : "var(--muted)" }}
              >
                {locale === "en-US"
                  ? baseUrlPreview.changed
                    ? <><UiIcon name="alert" size={10} /> URL will be auto-normalized to "{baseUrlPreview.baseUrl}" when saving or fetching models.</>
                    : baseUrlPreview.baseUrl
                      ? `Normalized Base URL: ${baseUrlPreview.baseUrl}`
                      : "Paste any OpenAI-compatible URL: https://host/v1/chat/completions is auto-cleaned to https://host/v1."
                  : baseUrlPreview.hint
                    ? <><UiIcon name="alert" size={10} /> {baseUrlPreview.hint}</>
                    : baseUrlPreview.baseUrl
                      ? `将使用规整后的接口地址：${baseUrlPreview.baseUrl}`
                      : "粘贴任意 OpenAI 兼容地址：https://host/v1/chat/completions 会自动清洗为 https://host/v1。"}
              </p>

              <div style={{ marginTop: 8, display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                <button
                  type="button"
                  className="btn tiny primary"
                  data-testid="discover-remote-models-btn"
                  disabled={props.discovering || !form.baseUrl.trim()}
                  onClick={() => void props.onDiscoverRemote()}
                >
                  {props.discovering ? L("拉取中…", "Fetching…") : L("拉取远端 /models 列表", "Fetch Remote /models")}
                </button>
                <span className="hint" style={{ fontSize: 9 }}>
                  {L("用当前接口地址与密钥拉取模型清单；失败时仍可手动填写模型 ID。", "Fetches available models using the URL and key above; you can still add model IDs manually if unavailable.")}
                </span>
              </div>
              {props.discoverError && <p className="hint" style={{ color: "var(--red)" }}>{props.discoverError}</p>}
              {props.discovered.length > 0 && (
                <div data-testid="discovered-models-panel" style={{ marginTop: 8, border: "1px solid var(--border)", background: "var(--surface-1)", color: "var(--text-1)", borderRadius: 8, padding: 9 }}>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                    <b style={{ fontSize: 11 }}>{L(`远端模型 · ${props.filteredDiscovered.length} / ${props.discovered.length}`, `Remote Models · ${props.filteredDiscovered.length} / ${props.discovered.length}`)}</b>
                    <SearchInput
                      value={props.discoveredQuery}
                      onChange={props.onDiscoveredQueryChange}
                      placeholder={L("搜索远端模型…", "Search remote models…")}
                      ariaLabel={L("搜索远端模型", "Search remote models")}
                      style={{ flex: "1 1 160px", minWidth: 0 }}
                    />
                    <button type="button" className="btn tiny primary" data-testid="import-discovered-btn" onClick={props.onImportDiscovered}>
                      {L(`填入已勾选（${props.discoveredCheckedCount}）`, `Import Selected (${props.discoveredCheckedCount})`)}
                    </button>
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 2, maxHeight: 150, overflowY: "auto", marginTop: 6 }}>
                    {props.filteredDiscovered.slice(0, 200).map((item) => (
                      <label key={item.id} className="check-row" style={{ display: "flex", alignItems: "center", gap: 7, padding: "3px 4px", fontSize: 10, borderBottom: "1px dashed var(--line)" }}>
                        <input
                          type="checkbox"
                          checked={props.discoveredChecks[item.id] === true}
                          onChange={(e) => props.onToggleDiscoveredCheck(item.id, e.target.checked)}
                        />
                        <span className="mono" style={{ flex: "1 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{item.id}</span>
                        {item.name && item.name !== item.id && <span className="subtle" style={{ fontSize: 9 }}>{item.name}</span>}
                      </label>
                    ))}
                    {props.filteredDiscovered.length === 0 && <p className="hint">{L("没有匹配的远端模型。", "No matching remote models.")}</p>}
                  </div>
                </div>
              )}

              <div style={{ marginTop: 10 }}>
                <span className="eyebrow">{L("要载入的模型", "Models to Load")}</span>
                <div style={{ maxHeight: 165, overflowY: "auto", paddingRight: 2 }}>
                  {form.rows.map((row, index) => (
                    <div key={index} style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", marginTop: 6 }}>
                      <input
                        value={row.id}
                        onChange={(e) => props.onFormChange({ ...form, rows: form.rows.map((item, i) => i === index ? { ...item, id: e.target.value } : item) })}
                        placeholder={L("模型 ID（支持逗号分隔多个）", "Model ID (comma-separated supported)")}
                        style={{ flex: "1 1 180px", border: "1px solid var(--border)", background: "var(--surface-1)", color: "var(--text-1)", borderRadius: 6, padding: "6px 8px", fontSize: 11 }}
                      />
                      <input
                        value={row.name}
                        onChange={(e) => props.onFormChange({ ...form, rows: form.rows.map((item, i) => i === index ? { ...item, name: e.target.value } : item) })}
                        placeholder={L("显示名", "Display Name")}
                        style={{ flex: "0 1 130px", border: "1px solid var(--border)", background: "var(--surface-1)", color: "var(--text-1)", borderRadius: 6, padding: "6px 8px", fontSize: 11 }}
                      />
                      <input
                        value={row.contextWindow}
                        onChange={(e) => props.onFormChange({ ...form, rows: form.rows.map((item, i) => i === index ? { ...item, contextWindow: e.target.value } : item) })}
                        placeholder={L("上下文", "Context")}
                        style={{ width: 90, border: "1px solid var(--border)", background: "var(--surface-1)", color: "var(--text-1)", borderRadius: 6, padding: "6px 8px", fontSize: 11 }}
                      />
                      <label className="check-row" style={{ fontSize: 10 }}>
                        <input
                          type="checkbox"
                          checked={row.reasoning}
                          onChange={(e) => props.onFormChange({ ...form, rows: form.rows.map((item, i) => i === index ? { ...item, reasoning: e.target.checked } : item) })}
                        />
                        reasoning
                      </label>
                      {form.rows.length > 1 && (
                        <button type="button" className="btn tiny" onClick={() => props.onFormChange({ ...form, rows: form.rows.filter((_, i) => i !== index) })}>{L("移除", "Remove")}</button>
                      )}
                    </div>
                  ))}
                </div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", marginTop: 8 }}>
                  <input
                    data-testid="manual-model-id-input"
                    value={props.manualModelInput}
                    onChange={(e) => {
                      props.onManualModelInputChange(e.target.value);
                      if (props.formError) props.onClearFormError();
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        e.preventDefault();
                        props.onAddManualModelIds();
                      }
                    }}
                    placeholder={L("批量粘贴模型 ID（逗号 / 分号 / 空格分隔）", "Batch model IDs (comma / semicolon / space separated)")}
                    style={{ flex: "1 1 260px", minWidth: 220, border: "1px solid var(--border)", background: "var(--surface-1)", color: "var(--text-1)", borderRadius: 6, padding: "6px 8px", fontSize: 11 }}
                  />
                  <button type="button" className="btn tiny" data-testid="add-manual-model-btn" onClick={props.onAddManualModelIds}>
                    {L("+ 手动添加模型 ID", "+ Add Model ID")}
                  </button>
                </div>
              </div>

              {props.formError && <p className="hint" style={{ color: "var(--red)" }}>{props.formError}</p>}
              <div className="row-actions">
                <button
                  type="button"
                  className="btn small primary"
                  data-testid="save-custom-provider-btn"
                  disabled={props.submitting}
                  onClick={async () => {
                    const ok = await props.onSubmitCustom();
                    if (ok) props.onClose();
                  }}
                >
                  {props.submitting ? L("保存中…", "Saving…") : L("保存自定义端点", "Save Custom Endpoint")}
                </button>
                <button
                  type="button"
                  className="btn small ghost"
                  onClick={() => {
                    props.onShowCustomForm(false);
                    props.onClearFormError();
                    props.onManualModelInputChange("");
                  }}
                >
                  {L("取消", "Cancel")}
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
