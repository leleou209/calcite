/**
 * Wave A (UX-1) · 15-Second First-Run Quick Connect Drawer (DeepSeek + Media/TTS Readiness + Direct Scenario Launch).
 * Zero native select elements, zero bare hex literals, full zh-CN / en-US bilingual support, IME-safe Enter submit.
 */
import { useEffect, useMemo, useState } from "react";
import type { DaemonTransport } from "../../api/transport.ts";
import { countLoadedModels } from "../../api/transport.ts";
import { UiIcon } from "../../components/icons.tsx";
import { SCENARIO_STARTERS, type ScenarioStarterId } from "../graphs/scenario-templates.ts";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import type { ModelCatalogItem, ProviderSummary } from "../../types.ts";
import {
  DEEPSEEK_FAST_MODEL,
  DEEPSEEK_PRIMARY_MODEL,
  QUICK_CONNECT_PRESETS,
  evaluateMediaStackReadiness,
  runQuickConnectProvision,
  writeQuickConnectDismissed,
  type QuickConnectProviderMode,
  type QuickConnectProvisionResult,
} from "./quick-connect-helpers.ts";

export interface QuickConnectSetupDrawerProps {
  open: boolean;
  initialMode?: QuickConnectProviderMode;
  locale: LocaleId;
  transport: DaemonTransport;
  providers: readonly ProviderSummary[];
  models: readonly ModelCatalogItem[];
  onClose: () => void;
  onRefreshModels: () => Promise<void>;
  onOpenFullSettings: () => void;
  onLaunchScenario?: (scenarioId: ScenarioStarterId) => void;
  onNotify?: (message: string, tone?: "info" | "success" | "warn" | "error") => void;
}

export function QuickConnectSetupDrawer({
  open,
  initialMode = "deepseek",
  locale,
  transport,
  providers,
  models,
  onClose,
  onRefreshModels,
  onOpenFullSettings,
  onLaunchScenario,
  onNotify,
}: QuickConnectSetupDrawerProps) {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [mode, setMode] = useState<QuickConnectProviderMode>(initialMode);
  const [apiKey, setApiKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [baseUrlOverride, setBaseUrlOverride] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<QuickConnectProvisionResult | null>(null);
  const [imageSetupOpen, setImageSetupOpen] = useState(false);
  const [imageBaseUrl, setImageBaseUrl] = useState("https://api.siliconflow.cn/v1");
  const [imageModelId, setImageModelId] = useState("black-forest-labs/FLUX.1-schnell");
  const [imageApiKey, setImageApiKey] = useState("");
  const [imageBusy, setImageBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setMode(initialMode);
    setBaseUrlOverride(null);
    setResult(null);
  }, [open, initialMode]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  const preset = useMemo(
    () => QUICK_CONNECT_PRESETS.find((p) => p.mode === mode) ?? QUICK_CONNECT_PRESETS[0]!,
    [mode],
  );
  const existingProvider = useMemo(
    () => providers.find((p) => p.id === preset.providerId),
    [providers, preset.providerId],
  );
  const loadedCount = useMemo(() => countLoadedModels([...models]), [models]);
  const mediaStack = useMemo(
    () => evaluateMediaStackReadiness({ models, providers, locale }),
    [models, providers, locale],
  );

  if (!open) return null;

  const handleClose = (): void => {
    writeQuickConnectDismissed(true);
    onClose();
  };

  const handleProvision = async (useExistingKey = false): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setResult(null);
    try {
      const outcome = await runQuickConnectProvision({
        transport,
        preset,
        apiKey,
        baseUrlOverride: baseUrlOverride ?? preset.baseUrl ?? "",
        useExistingKey,
        providers,
        locale,
      });
      setResult(outcome);
      if (outcome.ok) {
        setApiKey("");
        writeQuickConnectDismissed(true);
        await onRefreshModels();
        onNotify?.(
          L(
            `已连接 ${outcome.providerId} 并自动载入 ${outcome.loadedCount} 个模型（默认：${outcome.primaryModelId}）`,
            `Connected ${outcome.providerId} and loaded ${outcome.loadedCount} model(s) (default: ${outcome.primaryModelId})`,
          ),
          "success",
        );
      }
    } finally {
      setBusy(false);
    }
  };

  const handleQuickImageSave = async (): Promise<void> => {
    const key = imageApiKey.trim();
    const url = imageBaseUrl.trim();
    const modelId = imageModelId.trim();
    if (!url || !modelId || !key || imageBusy) return;
    setImageBusy(true);
    try {
      const providerId = url.includes("siliconflow") ? "siliconflow" : "custom-image";
      await transport.rpc("model.upsert_custom_provider", {
        providerId,
        name: providerId === "siliconflow" ? "SiliconFlow" : "Custom Image Endpoint",
        api: "openai-completions",
        baseUrl: url,
        apiKey: key,
        models: [{ id: modelId, name: modelId, reasoning: false, contextWindow: 8192 }],
      });
      await transport.rpc("model.set_loaded_models", { providerId, modelIds: [modelId] });
      setImageApiKey("");
      setImageSetupOpen(false);
      await onRefreshModels();
      onNotify?.(L(`已接入生图模型 ${modelId}`, `Connected image model ${modelId}`), "success");
    } catch (err) {
      onNotify?.(
        L(`接入生图模型失败：${(err as Error).message}`, `Image model setup failed: ${(err as Error).message}`),
        "error",
      );
    } finally {
      setImageBusy(false);
    }
  };

  return (
    <div
      className="ux2-qc-backdrop"
      data-testid="quick-connect-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={L("15 秒快速配置（DeepSeek 就绪）", "15-Second Quick Connect (DeepSeek Ready)")}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <section
        className="ux2-qc-drawer"
        data-testid="quick-connect-drawer"
      >
        <header className="ux2-qc-head">
          <div className="ux2-qc-head-copy">
            <span className="ux2-qc-head-title">
              <UiIcon name="sparkles" size={15} />
              <span>{L("15 秒快速配置（DeepSeek 就绪）", "15-Second Quick Connect (DeepSeek Ready)")}</span>
            </span>
            <span
              className={`ux2-qc-status-pill${loadedCount > 0 ? " is-ready" : ""}`}
              data-testid="quick-connect-loaded-pill"
            >
              <UiIcon name={loadedCount > 0 ? "check-circle" : "alert"} size={11} />
              <span>
                {loadedCount > 0
                  ? L(`已载入 ${loadedCount} 个模型`, `${loadedCount} Loaded`)
                  : L("待接入模型", "Setup Needed")}
              </span>
            </span>
          </div>
          <button
            type="button"
            className="icon-btn lite"
            data-testid="quick-connect-close-btn"
            aria-label={L("关闭快速配置", "Close Quick Connect")}
            onClick={handleClose}
          >
            <UiIcon name="close" size={13} />
          </button>
        </header>

        <div className="ux2-qc-body">
          <div className="ux2-qc-section">
            <div className="ux2-qc-section-head">
              <strong>{L("1. 一键接入对话与推理模型", "1. Connect LLM & Reasoning Provider")}</strong>
              <button
                type="button"
                className="link"
                data-testid="quick-connect-open-full-settings-btn"
                onClick={() => {
                  onClose();
                  onOpenFullSettings();
                }}
              >
                {L("高级模型设置", "Full Model Settings")}
              </button>
            </div>

            <div className="ux2-qc-mode-tabs" role="tablist">
              {QUICK_CONNECT_PRESETS.map((item) => {
                const active = item.mode === mode;
                return (
                  <button
                    key={item.mode}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className={`ux2-qc-mode-tab${active ? " is-active" : ""}`}
                    data-testid={`quick-connect-mode-${item.mode}`}
                    onClick={() => {
                      setMode(item.mode);
                      setBaseUrlOverride(null);
                      setResult(null);
                    }}
                  >
                    <span>{L(item.labelZh, item.labelEn)}</span>
                    <span className="tag">{L(item.badgeZh, item.badgeEn)}</span>
                  </button>
                );
              })}
            </div>

            {preset.baseUrl && (
              <label className="ux2-edge-field">
                <span>{L("接口地址 (Base URL)", "Endpoint Base URL")}</span>
                <input
                  type="text"
                  className="input mono"
                  data-testid="quick-connect-baseurl-input"
                  value={baseUrlOverride ?? preset.baseUrl}
                  placeholder={preset.baseUrl}
                  onChange={(e) => setBaseUrlOverride(e.target.value)}
                />
              </label>
            )}

            <div className="ux2-qc-key-row">
              <input
                type={showKey ? "text" : "password"}
                className="input mono"
                autoComplete="off"
                data-testid="quick-connect-apikey-input"
                value={apiKey}
                placeholder={L(preset.placeholderZh, preset.placeholderEn)}
                onChange={(e) => {
                  setApiKey(e.target.value);
                  if (result && !result.ok) setResult(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                    e.preventDefault();
                    void handleProvision(false);
                  }
                }}
              />
              <button
                type="button"
                className="icon-btn lite"
                aria-label={showKey ? L("隐藏密钥", "Hide key") : L("显示密钥", "Show key")}
                onClick={() => setShowKey((v) => !v)}
              >
                <UiIcon name={showKey ? "eye-off" : "eye"} size={13} />
              </button>
              <button
                type="button"
                className="btn small primary"
                data-testid="quick-connect-submit-btn"
                disabled={busy}
                onClick={() => void handleProvision(false)}
              >
                <UiIcon name="zap" size={12} />
                <span>
                  {busy
                    ? L("测试并载入中…", "Connecting…")
                    : preset.mode === "deepseek"
                      ? L("一键测试并载入 DeepSeek", "Test & Auto-Load DeepSeek")
                      : L("一键测试并载入", "Test & Auto-Load")}
                </span>
              </button>
            </div>

            <div className="ux2-qc-binding-hint">
              <span>
                {preset.mode === "deepseek"
                  ? L(
                      `自动绑定：默认与指挥官 → ${DEEPSEEK_PRIMARY_MODEL} · 快速工兵 → ${DEEPSEEK_FAST_MODEL}`,
                      `Auto-binds: Default & Commander -> ${DEEPSEEK_PRIMARY_MODEL} · Fast Workers -> ${DEEPSEEK_FAST_MODEL}`,
                    )
                  : L(
                      `自动载入：${preset.defaultModels.map((m) => m.id).join(" / ")}`,
                      `Auto-loads: ${preset.defaultModels.map((m) => m.id).join(" / ")}`,
                    )}
              </span>
              {existingProvider?.configured && (
                <button
                  type="button"
                  className="btn tiny ghost"
                  data-testid="quick-connect-use-existing-btn"
                  disabled={busy}
                  onClick={() => void handleProvision(true)}
                >
                  {L("直接沿用已保存/环境变量密钥", "Use Saved / Env Key")}
                </button>
              )}
            </div>

            {result && (
              <div
                className={`ux2-qc-result ${result.ok ? "is-ok" : "is-err"}`}
                data-testid="quick-connect-result-banner"
                role={result.ok ? "status" : "alert"}
              >
                <UiIcon name={result.ok ? "check-circle" : "alert-circle"} size={13} />
                <span>
                  {result.ok
                    ? L(
                        `连接成功${result.latencyMs ? ` (${result.latencyMs}ms)` : ""} · 已载入 ${result.loadedCount} 个模型，默认路由已设为 ${result.primaryModelId}`,
                        `Connected${result.latencyMs ? ` (${result.latencyMs}ms)` : ""} · Loaded ${result.loadedCount} model(s), default set to ${result.primaryModelId}`,
                      )
                    : result.error}
                </span>
              </div>
            )}
          </div>

          <div className="ux2-qc-section" data-testid="quick-connect-media-section">
            <div className="ux2-qc-section-head">
              <strong>{L("2. 媒体 / 视频 / 语音模型就绪状态", "2. Media / Video / Voice Model Readiness")}</strong>
            </div>
            <div className="ux2-qc-media-grid">
              {mediaStack.map((item) => (
                <div
                  key={item.id}
                  className={`ux2-qc-media-card${item.ready ? " is-ready" : ""}`}
                  data-testid={`quick-connect-media-${item.id}`}
                >
                  <div className="ux2-qc-media-top">
                    <strong>{item.title}</strong>
                    <span className={`ux2-qc-media-badge${item.ready ? " is-ready" : ""}`}>{item.badge}</span>
                  </div>
                  <p>{item.detail}</p>
                  {item.id === "image" && !item.ready && (
                    <button
                      type="button"
                      className="btn tiny"
                      data-testid="quick-connect-toggle-image-form-btn"
                      onClick={() => setImageSetupOpen((v) => !v)}
                    >
                      <UiIcon name="image" size={11} />
                      <span>{imageSetupOpen ? L("收起生图配置", "Hide Image Form") : L("快速接入生图密钥", "Quick Image Key")}</span>
                    </button>
                  )}
                </div>
              ))}
            </div>

            {imageSetupOpen && (
              <div className="ux2-qc-image-form" data-testid="quick-connect-image-form">
                <div className="ux2-edge-grid-2">
                  <input
                    type="text"
                    className="input mono"
                    value={imageBaseUrl}
                    placeholder="https://api.siliconflow.cn/v1"
                    onChange={(e) => setImageBaseUrl(e.target.value)}
                  />
                  <input
                    type="text"
                    className="input mono"
                    value={imageModelId}
                    placeholder="black-forest-labs/FLUX.1-schnell"
                    onChange={(e) => setImageModelId(e.target.value)}
                  />
                </div>
                <div className="ux2-qc-key-row">
                  <input
                    type="password"
                    className="input mono"
                    data-testid="quick-connect-image-key-input"
                    value={imageApiKey}
                    placeholder={L("粘贴生图服务 API Key", "Paste Image Provider API Key")}
                    onChange={(e) => setImageApiKey(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn tiny primary"
                    data-testid="quick-connect-image-save-btn"
                    disabled={imageBusy || !imageApiKey.trim()}
                    onClick={() => void handleQuickImageSave()}
                  >
                    {imageBusy ? L("保存中…", "Saving…") : L("接入生图模型", "Save Image Model")}
                  </button>
                </div>
              </div>
            )}
          </div>

          {onLaunchScenario && (
            <div className="ux2-qc-section" data-testid="quick-connect-scenarios-section">
              <div className="ux2-qc-section-head">
                <strong>{L("3. 立即启动核心场景", "3. Launch a Core Scenario")}</strong>
              </div>
              <div className="ux2-qc-scenario-row">
                {SCENARIO_STARTERS.map((spec) => (
                  <button
                    key={spec.id}
                    type="button"
                    className="ux2-qc-scenario-btn"
                    data-testid={`quick-connect-launch-${spec.id}`}
                    onClick={() => {
                      writeQuickConnectDismissed(true);
                      onClose();
                      onLaunchScenario(spec.id);
                    }}
                  >
                    <UiIcon name={spec.icon} size={13} />
                    <span>{L(spec.titleZh, spec.titleEn)}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
