import { useCallback, useEffect, useState } from "react";
import type { DaemonTransport } from "../api/transport.ts";
import { isMethodNotFoundError } from "../api/daemon-client.ts";
import type { InteractionStore } from "../store/interaction-store.ts";
import { pickLocale, useLocale, type LocaleId } from "../lib/i18n.ts";
import { UiIcon } from "./icons.tsx";
import "../styles/model-class.css";

interface RankingsStatus {
  configured: boolean;
  keySource: "file" | "env" | null;
  keyMask?: string;
  fetchedAt?: number;
  indexVersion?: number | null;
  modelCount?: number;
  refreshing: boolean;
  lastError?: string;
  source: { name: string; url: string; apiKeyUrl: string };
}

const FALLBACK_SOURCE = { name: "Artificial Analysis", url: "https://artificialanalysis.ai/", apiKeyUrl: "https://artificialanalysis.ai/api-key-management-redirect" };

export interface ModelRankingsPanelProps {
  transport: DaemonTransport;
  interactionStore: InteractionStore;
  /** 排名数据变化后重新拉取模型目录（分类结论随排名数据更新）。 */
  onRankingsChanged: () => Promise<void> | void;
}

function formatAge(fetchedAt: number | undefined, locale: LocaleId | undefined): string {
  if (!fetchedAt) return "";
  const minutes = Math.max(0, Math.round((Date.now() - fetchedAt) / 60_000));
  if (minutes < 60) return pickLocale(locale, `${minutes} 分钟前`, `${minutes} min ago`);
  const hours = Math.round(minutes / 60);
  if (hours < 48) return pickLocale(locale, `${hours} 小时前`, `${hours} h ago`);
  const days = Math.round(hours / 24);
  return pickLocale(locale, `${days} 天前`, `${days} d ago`);
}

/**
 * 模型排名数据面板（Artificial Analysis）：
 * 用户填入自己的免费 API Key 后，daemon 每天自动拉取一次独立评测的智能指数与发布日期，
 * 用来客观判定“哪些是老模型”，并让 AI 助手优先选用更强的新模型。Key 只存本机，界面只显示脱敏预览。
 * 使用其数据必须署名，所以来源链接常驻显示。
 */
export function ModelRankingsPanel({ transport, interactionStore, onRankingsChanged }: ModelRankingsPanelProps) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [status, setStatus] = useState<RankingsStatus | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [keyDraft, setKeyDraft] = useState("");
  const [busy, setBusy] = useState(false);

  const call = useCallback(
    async (params: { action: string; apiKey?: string; force?: boolean }): Promise<RankingsStatus | null> => {
      try {
        const next = await transport.rpc<RankingsStatus>("model.rankings", params);
        setStatus(next);
        setUnsupported(false);
        return next;
      } catch (err) {
        if (isMethodNotFoundError(err)) {
          setUnsupported(true);
          return null;
        }
        throw err;
      }
    },
    [transport],
  );

  useEffect(() => {
    void call({ action: "status" }).catch(() => undefined);
  }, [call]);

  const run = async (params: { action: string; apiKey?: string; force?: boolean }, okToast: string): Promise<void> => {
    setBusy(true);
    try {
      const next = await call(params);
      if (!next) return;
      if (next.lastError) {
        interactionStore.notify(next.lastError, "error");
      } else {
        interactionStore.notify(okToast, "success");
        await onRankingsChanged();
      }
    } catch (err) {
      interactionStore.notify(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
    }
  };

  const source = status?.source ?? FALLBACK_SOURCE;
  const hasData = Boolean(status?.fetchedAt);

  return (
    <section className="paper-panel mc-rankings-panel" data-testid="model-rankings-panel" style={{ minWidth: 0 }}>
      <div className="mc-rankings-head">
        <span className="eyebrow" style={{ margin: 0 }}>{L("模型排名数据", "Model Rankings")}</span>
        <span className={`mc-badge ${hasData ? "mc-status-recommended" : ""}`} data-testid="model-rankings-state">
          {hasData ? L("已启用", "Active") : status?.configured ? L("待刷新", "Pending") : L("未配置", "Not set up")}
        </span>
        <a className="mc-attribution" href={source.url} target="_blank" rel="noreferrer noopener" data-testid="model-rankings-attribution">
          {L("数据来源", "Data by")} {source.name}
        </a>
      </div>

      <p className="hint mc-rankings-note">
        {L(
          "没有排名数据时，只能靠模型名称里的版本号判断新旧。接入 Artificial Analysis 的独立评测（智能指数 + 发布日期）后：发布满一年、或被同厂商更新更强且价格相近的模型取代的，会被标为「较旧」，AI 助手选模型时按智能指数从高到低优先。",
          "Without ranking data, model age is inferred from version numbers in names only. With Artificial Analysis' independent benchmarks, models older than a year or superseded by a newer, stronger, similarly priced model from the same creator are marked Legacy, and the assistant prefers higher intelligence scores.",
        )}
      </p>

      {unsupported ? (
        <p className="hint" data-testid="model-rankings-unsupported">{L("当前后端版本不支持排名数据，请升级本地服务。", "This backend does not support ranking data; please update the local service.")}</p>
      ) : (
        <>
          {hasData && (
            <p className="mc-rankings-meta" data-testid="model-rankings-meta">
              {L(`已收录 ${status?.modelCount ?? 0} 个模型`, `${status?.modelCount ?? 0} models`)}
              {status?.indexVersion ? L(` · 智能指数 v${status.indexVersion}`, ` · Index v${status.indexVersion}`) : ""}
              {` · ${L("更新于", "updated")} ${formatAge(status?.fetchedAt, locale)}`}
            </p>
          )}
          {status?.lastError && (
            <p className="mc-rankings-error" role="alert" data-testid="model-rankings-error">{status.lastError}</p>
          )}
          <div className="mc-rankings-key">
            <input
              type="password"
              className="input"
              data-testid="model-rankings-key-input"
              autoComplete="off"
              value={keyDraft}
              onChange={(e) => setKeyDraft(e.target.value)}
              placeholder={
                status?.configured
                  ? L(`已配置（${status.keyMask ?? "***"}）· 重新输入可更换`, `Configured (${status.keyMask ?? "***"}) · type to replace`)
                  : L("粘贴 Artificial Analysis API Key", "Paste your Artificial Analysis API key")
              }
              style={{ flex: 1, minWidth: 0 }}
            />
            <button
              type="button"
              className="btn tiny primary"
              data-testid="model-rankings-save-btn"
              disabled={busy || keyDraft.trim() === ""}
              onClick={() => {
                const key = keyDraft.trim();
                setKeyDraft("");
                void run({ action: "set_key", apiKey: key }, L("已保存 Key 并获取最新排名", "Key saved; rankings fetched"));
              }}
            >
              {L("保存并获取", "Save & Fetch")}
            </button>
            {status?.configured && (
              <>
                <button
                  type="button"
                  className="btn tiny"
                  data-testid="model-rankings-refresh-btn"
                  disabled={busy}
                  onClick={() => void run({ action: "refresh", force: true }, L("排名数据已刷新", "Rankings refreshed"))}
                >
                  <UiIcon name="refresh" size={10} /> {L("立即刷新", "Refresh")}
                </button>
                {status.keySource === "file" && (
                  <button
                    type="button"
                    className="btn tiny ghost"
                    data-testid="model-rankings-clear-btn"
                    disabled={busy}
                    onClick={() => void run({ action: "clear_key" }, L("已清除 Key 与排名缓存", "Key and cache cleared"))}
                  >
                    {L("清除", "Clear")}
                  </button>
                )}
              </>
            )}
          </div>
          <p className="hint mc-rankings-note">
            {L("没有 Key？", "No key yet? ")}
            <a href={source.apiKeyUrl} target="_blank" rel="noreferrer noopener">{L("免费注册并生成 API Key", "Sign up free and create an API key")}</a>
            {L("（免费额度每 24 小时 100 次请求，本功能每天最多请求约 2 次）。Key 仅保存在本机，不会上传。", " (free tier: 100 requests per 24 h; this feature uses ~2 per day). The key stays on this machine.")}
            {status?.keySource === "env" && L(" 当前使用环境变量 ARTIFICIAL_ANALYSIS_API_KEY。", " Using the ARTIFICIAL_ANALYSIS_API_KEY environment variable.")}
          </p>
        </>
      )}
    </section>
  );
}
