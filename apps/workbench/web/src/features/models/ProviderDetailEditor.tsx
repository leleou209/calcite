/**
 * U07 · 单个供应商展开详情体（API Key / OAuth / 连通性测试 / 自定义删除确认 / 已载入模型勾选管理）。
 */
import type {
  ModelCatalogItem,
  ProviderSummary,
  TestConnectionResult,
} from "../../types.ts";
import type { LoadedModelCatalogItem } from "../../components/wave3-ui-logic.ts";
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import { SearchInput } from "../../components/SearchInput.tsx";
import { UiIcon } from "../../components/icons.tsx";
import { ModelClassBadges } from "../../components/ModelClassBadges.tsx";
import { modelClassKey, type buildModelClassMap } from "../../lib/model-class-view.ts";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import {
  SPECIAL_CATEGORY_BADGE,
  type SpecialModelCategory,
} from "../../lib/model-settings-prefs.ts";
import {
  SPECIAL_CATEGORY_ICONS,
  localizeProtocolDisplay,
  testKeyOf,
} from "./ProviderFormHelpers.ts";

export interface ProviderDetailEditorProps {
  provider: ProviderSummary;
  providerModels: LoadedModelCatalogItem[];
  classMap: ReturnType<typeof buildModelClassMap>;
  manualTierOf: (m: { providerId: string; id: string }) => string | undefined;
  resolveSpecialCategory: (providerId: string, modelId: string, modelName?: string) => SpecialModelCategory | null;
  checkedIds: ReadonlySet<string>;
  loadedCount: number;
  searchQuery: string;
  onSearchChange: (next: string) => void;
  showSecret: boolean;
  onToggleSecret: () => void;
  keyDraft: string;
  onKeyDraftChange: (next: string) => void;
  busy: boolean;
  loadedBusy: boolean;
  testingKey: string | null;
  selectedTestModel: string;
  onSelectTestModel: (modelId: string) => void;
  testResult?: TestConnectionResult;
  confirmDelete: boolean;
  onRequestDelete: () => void;
  onConfirmDelete: () => void;
  onCancelDelete: () => void;
  onSaveKey: () => void;
  onRequestClearKey: () => void;
  onRunTest: (modelId: string) => void;
  onToggleLoadedModel: (modelId: string, checked: boolean) => void;
  locale: LocaleId;
}

export function ProviderDetailEditor(props: ProviderDetailEditorProps) {
  const { provider, providerModels, classMap, locale } = props;
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const query = props.searchQuery.trim().toLowerCase();
  const filteredModels = query
    ? providerModels.filter((model) => `${model.id} ${model.name}`.toLowerCase().includes(query))
    : providerModels;
  const checkboxModels = query ? filteredModels : filteredModels.slice(0, 24);
  const testKey = testKeyOf(provider.id, props.selectedTestModel);

  return (
    <div
      className="provider-body"
      style={{
        borderTop: "1px dashed var(--line)",
        padding: "10px 12px",
        display: "flex",
        flexDirection: "column",
        gap: 10,
      }}
    >
      {provider.supportsApiKey === false ? (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <span className="hint" style={{ margin: 0, fontSize: 10 }}>
            {L(
              "该渠道采用账号订阅 OAuth 登录（可在上方「账号订阅渠道」区域登录或导入本机 CLI 凭证）。",
              "This provider uses Account Subscription OAuth (sign in or import CLI credentials in the Account Subscription Channels section above).",
            )}
          </span>
          {provider.configured && (
            <button
              type="button"
              className="btn tiny"
              disabled={props.busy}
              onClick={props.onRequestClearKey}
            >
              {L("退出登录", "Sign Out")}
            </button>
          )}
        </div>
      ) : (
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
          <input
            type={props.showSecret ? "text" : "password"}
            value={props.keyDraft}
            onChange={(event) => props.onKeyDraftChange(event.target.value)}
            placeholder={L("输入 API Key（只保存在本机 Daemon）", "Enter API Key (stored locally in daemon only)")}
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
            <button type="button" className="btn tiny" onClick={props.onToggleSecret}>
              {props.showSecret ? L("隐藏", "Hide") : L("显示", "Show")}
            </button>
            <button type="button" className="btn tiny primary" disabled={props.busy} onClick={props.onSaveKey}>
              {props.busy ? L("保存中…", "Saving…") : L("保存密钥", "Save Key")}
            </button>
            {provider.configured && (
              <button type="button" className="btn tiny" disabled={props.busy} onClick={props.onRequestClearKey}>
                {provider.authType === "oauth" ? L("退出登录", "Sign Out") : L("清除密钥", "Clear Key")}
              </button>
            )}
          </div>
        </div>
      )}

      {provider.api && (
        <div className="mono subtle" style={{ fontSize: 9 }}>
          {L("协议", "Protocol")} · {localizeProtocolDisplay(provider.api, locale)}
        </div>
      )}

      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
        <CalciteSelect
          value={props.selectedTestModel}
          ariaLabel={L("测试模型", "Test model")}
          options={providerModels.map((model) => ({ value: model.id, label: model.id }))}
          onValueChange={props.onSelectTestModel}
          style={{ flex: "1 1 200px", minWidth: 0 }}
        />
        <button
          type="button"
          className="btn tiny"
          disabled={props.testingKey === testKey || providerModels.length === 0}
          onClick={() => props.onRunTest(props.selectedTestModel)}
        >
          {props.testingKey === testKey ? L("测试中…", "Testing…") : L("测试连通性", "Test Connection")}
        </button>
        {props.testResult && (
          <span
            className={`conn-test-badge ${props.testResult.ok ? "ok" : "err"}`}
            role="status"
            style={{
              fontFamily: "var(--mono)",
              fontSize: 9,
              padding: "3px 6px",
              border: "1px solid",
              borderColor: props.testResult.ok ? "var(--green)" : "var(--red)",
              color: props.testResult.ok ? "var(--green)" : "var(--red)",
            }}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <UiIcon name={props.testResult.ok ? "check-circle" : "x-circle"} size={10} />
              {props.testResult.ok
                ? `${L("连通", "Connected")} · ${props.testResult.latencyMs}ms${props.testResult.routeUsed ? ` · ${props.testResult.routeUsed === "proxy" ? L("代理", "Proxy") : L("直连", "Direct")}` : ""}${props.testResult.replyPreview ? ` · "${props.testResult.replyPreview}"` : ""}`
                : props.testResult.error ?? L("失败", "Failed")}
            </span>
          </span>
        )}
      </div>

      {provider.kind === "custom" && (
        <div className="mono subtle" style={{ fontSize: 9, display: "flex", gap: 12, flexWrap: "wrap", alignItems: "center" }}>
          <span>{L("接口地址", "Base URL")} {provider.baseUrl ?? "—"}</span>
          <span>{L("协议", "Protocol")} {localizeProtocolDisplay(provider.api, locale)}</span>
          {props.confirmDelete ? (
            <span data-testid="provider-delete-confirm-row" className="provider-delete-confirm-row">
              <span>{L(`确认删除「${provider.name}」？已配 Key 也会清除。`, `Delete "${provider.name}"? Its saved API key will also be cleared.`)}</span>
              <button
                type="button"
                className="btn tiny provider-delete-confirm-btn"
                data-testid="provider-delete-confirm"
                disabled={props.busy}
                onClick={props.onConfirmDelete}
              >
                {props.busy ? L("删除中…", "Deleting…") : L("确认删除", "Confirm Delete")}
              </button>
              <button
                type="button"
                className="btn tiny"
                data-testid="provider-delete-cancel"
                onClick={props.onCancelDelete}
              >
                {L("取消", "Cancel")}
              </button>
            </span>
          ) : (
            <button type="button" className="btn tiny" data-testid="provider-delete" onClick={props.onRequestDelete}>
              {L("删除服务商", "Delete Provider")}
            </button>
          )}
        </div>
      )}

      {provider.configured && (
        <div
          data-testid="loaded-models-manager"
          style={{ border: "1px dashed var(--line)", background: "var(--paper-2)", borderRadius: 8, padding: "8px 9px" }}
        >
          <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
            <b style={{ fontSize: 11 }}>{L("管理要载入的模型", "Manage Loaded Models")}</b>
            <span className="mono subtle" style={{ fontSize: 9 }}>
              {L(`已载入 ${props.loadedCount} / ${providerModels.length}`, `${props.loadedCount} / ${providerModels.length} loaded`)}
            </span>
            <span className="hint" style={{ fontSize: 9, marginLeft: "auto" }}>
              {L("勾选即启停，自动保存", "Check to load/unload — auto-saves")}
            </span>
          </div>
          {providerModels.length > 6 && (
            <SearchInput
              value={props.searchQuery}
              onChange={props.onSearchChange}
              placeholder={L("搜索模型 ID 后勾选…", "Search model IDs…")}
              ariaLabel={L(`搜索 ${provider.name} 模型`, `Search ${provider.name} models`)}
              style={{ width: "100%", marginTop: 6 }}
            />
          )}
          <div style={{ display: "flex", flexDirection: "column", gap: 2, maxHeight: 220, overflowY: "auto", marginTop: 6 }}>
            {checkboxModels.map((model: ModelCatalogItem) => {
              const on = props.checkedIds.has(model.id);
              const specialCat = props.resolveSpecialCategory(provider.id, model.id, model.name);
              const specialBadge = specialCat ? SPECIAL_CATEGORY_BADGE[specialCat] : null;
              return (
                <label
                  key={model.id}
                  className="check-row"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 7,
                    padding: "3px 4px",
                    fontSize: 10,
                    borderBottom: "1px dashed var(--line)",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={on}
                    disabled={props.loadedBusy}
                    onChange={(event) => props.onToggleLoadedModel(model.id, event.target.checked)}
                  />
                  <span className="mono" style={{ flex: "1 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>
                    {model.id}
                  </span>
                  <ModelClassBadges view={classMap.get(modelClassKey(provider.id, model.id))} manualTier={props.manualTierOf(model)} compact />
                  {specialCat && specialBadge && (
                    <span
                      className="tag yellow"
                      data-testid="provider-model-special-badge"
                      style={{ fontSize: 8, display: "inline-flex", alignItems: "center", gap: 3, flexShrink: 0 }}
                    >
                      <UiIcon name={SPECIAL_CATEGORY_ICONS[specialCat]} size={8} />
                      {locale === "en-US" ? specialBadge.shortEn : specialBadge.shortZh}
                    </span>
                  )}
                  {model.contextWindow > 0 && (
                    <span className="mono subtle" style={{ fontSize: 9 }}>
                      {Math.round(model.contextWindow / 1000)}k
                    </span>
                  )}
                  {on && <span className="tag green" style={{ fontSize: 8 }}>{L("已载入", "Loaded")}</span>}
                </label>
              );
            })}
            {filteredModels.length === 0 && <p className="hint">{L("没有匹配的模型。", "No matching models.")}</p>}
            {!query && filteredModels.length > checkboxModels.length && (
              <p className="hint">
                {L(`仅显示前 ${checkboxModels.length} 个，输入关键词搜索更多。`, `Showing first ${checkboxModels.length} models — search to find more.`)}
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
