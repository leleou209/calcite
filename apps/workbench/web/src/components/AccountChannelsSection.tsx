/**
 * 账号订阅渠道面板（ChatGPT / Gemini / Claude）：
 * - 集中展示三大订阅账号对应的订阅模型清单、获取步骤与多种认证入口；
 * - 支持交互式浏览器 OAuth / 设备码 / 复制授权码 / 一键导入本机 CLI 登录态 / 粘贴令牌；
 * - 全语义 CSS Token、双语（zh-CN / en-US）、全站统一 CalciteSelect、零 emoji。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { DaemonTransport } from "../api/transport.ts";
import { isMethodNotFoundError } from "../api/daemon-client.ts";
import type { InteractionStore } from "../store/interaction-store.ts";
import type {
  AccountChannelAuthMethod,
  AccountChannelInfo,
  OAuthLoginSessionSnapshot,
} from "../types.ts";
import { useConfirmDialog } from "./ConfirmAction.tsx";
import { UiIcon } from "./icons.tsx";
import { pickLocale, useLocale } from "../lib/i18n.ts";

export function collectOAuthLogoutProviderIds(channel: AccountChannelInfo): string[] {
  const oauthIds = new Set<string>();
  for (const m of channel.methods) {
    if (m.kind !== "api_key" && m.providerId) oauthIds.add(m.providerId);
  }
  if (oauthIds.size === 0 && channel.primaryProviderId) oauthIds.add(channel.primaryProviderId);
  return [...oauthIds];
}

export interface AccountChannelsSectionProps {
  transport: DaemonTransport;
  interactionStore?: InteractionStore;
  onAuthChanged?: () => void | Promise<void>;
  onJumpToApiKeyProvider?: (providerId: string) => void;
  /** 在三栏子页顶格展示时消除外边距。 */
  flushTop?: boolean;
}

export function formatContextShort(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`;
  return `${Math.round(tokens / 1000)}k`;
}

export function AccountChannelsSection(props: AccountChannelsSectionProps) {
  const { transport, interactionStore, onAuthChanged, onJumpToApiKeyProvider } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const confirmDialog = useConfirmDialog();

  const [channels, setChannels] = useState<AccountChannelInfo[]>([]);
  const [unsupported, setUnsupported] = useState(false);
  const [expandedChannelId, setExpandedChannelId] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // 活跃的 OAuth 交互会话
  const [oauthSession, setOauthSession] = useState<OAuthLoginSessionSnapshot | null>(null);
  const [oauthInput, setOauthInput] = useState("");
  const [submittingOauth, setSubmittingOauth] = useState(false);
  const oauthPanelRef = useRef<HTMLDivElement | null>(null);
  const lastOpenedAuthKeyRef = useRef<string | null>(null);

  // 粘贴 Token / JSON 抽屉
  const [pasteTarget, setPasteTarget] = useState<{ channelId: string; providerId: string; label: string } | null>(null);
  const [pasteText, setPasteText] = useState("");
  const [pasteProjectId, setPasteProjectId] = useState("");

  const notify = useCallback(
    (msg: string, tone: "info" | "warn" | "error" | "success" = "info"): void => {
      interactionStore?.notify(msg, tone);
    },
    [interactionStore],
  );

  const loadChannels = useCallback(async (): Promise<void> => {
    try {
      const list = await transport.rpc<AccountChannelInfo[]>("model.list_account_channels", {});
      setChannels(Array.isArray(list) ? list : []);
      setUnsupported(false);
    } catch (err) {
      if (isMethodNotFoundError(err)) {
        setUnsupported(true);
      }
    }
  }, [transport]);

  useEffect(() => {
    void loadChannels();
  }, [loadChannels]);

  // 会话打开或产生 authUrl 时：自动滚动可见 + 自动拉起系统浏览器打开授权页（每个 session/url 只自动弹一次）
  useEffect(() => {
    if (!oauthSession) {
      lastOpenedAuthKeyRef.current = null;
      return;
    }
    oauthPanelRef.current?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
    if (oauthSession.authUrl && oauthSession.status === "waiting_auth") {
      const openKey = `${oauthSession.sessionId}::${oauthSession.authUrl}`;
      if (lastOpenedAuthKeyRef.current !== openKey) {
        lastOpenedAuthKeyRef.current = openKey;
        try {
          window.open(oauthSession.authUrl, "_blank", "noopener,noreferrer");
        } catch (err) {
          console.debug("[account-channels] window.open OAuth URL failed:", err);
        }
      }
    }
  }, [oauthSession?.sessionId, oauthSession?.authUrl, oauthSession?.status]);

  // 轮询 OAuth 登录会话状态直到终态（带 alive + in-flight 守卫）
  useEffect(() => {
    if (!oauthSession || oauthSession.status === "succeeded" || oauthSession.status === "failed" || oauthSession.status === "cancelled") return;
    let alive = true;
    let inFlight = false;
    const sessionId = oauthSession.sessionId;
    const timer = window.setInterval(async () => {
      if (!alive || inFlight) return;
      inFlight = true;
      try {
        const next = await transport.rpc<OAuthLoginSessionSnapshot>("model.oauth_status", { sessionId });
        if (!alive) return;
        setOauthSession(next);
        if (next.status === "succeeded") {
          notify(L("账号登录成功，订阅模型已载入", "Account connected — subscription models loaded"), "success");
          await loadChannels();
          if (!alive) return;
          await onAuthChanged?.();
        } else if (next.status === "failed") {
          notify(next.error ?? L("OAuth 登录失败", "OAuth login failed"), "error");
        }
      } catch (err) {
        console.debug("[AccountChannelsSection] OAuth poll transient error:", err);
      } finally {
        inFlight = false;
      }
    }, 1200);
    return () => { alive = false; window.clearInterval(timer); };
  }, [oauthSession?.sessionId, oauthSession?.status, transport, loadChannels, onAuthChanged, notify, locale]);

  if (unsupported) return null;

  const startOAuth = async (method: AccountChannelAuthMethod): Promise<void> => {
    setBusyAction(method.id);
    setPasteTarget(null);
    setOauthInput("");
    try {
      const snap = await transport.rpc<OAuthLoginSessionSnapshot>("model.oauth_start", {
        providerId: method.providerId,
        ...(method.oauthMethod ? { method: method.oauthMethod } : {}),
      });
      setOauthSession(snap);
      if (snap.status === "succeeded") {
        notify(L("账号登录成功，订阅模型已载入", "Account connected — subscription models loaded"), "success");
        await loadChannels();
        await onAuthChanged?.();
      } else if (snap.status === "failed") {
        notify(snap.error ?? L("账号登录失败", "Account login failed"), "error");
      }
    } catch (err) {
      notify(L(`启动 OAuth 登录失败：${(err as Error).message}`, `Failed to start OAuth login: ${(err as Error).message}`), "error");
    } finally {
      setBusyAction(null);
    }
  };

  const submitOAuthInput = async (explicitValue?: string): Promise<void> => {
    if (!oauthSession) return;
    const val = (explicitValue ?? oauthInput).trim();
    if (!val) {
      notify(L("请输入授权码、回调地址或所需内容", "Please enter the authorization code or callback URL"), "warn");
      return;
    }
    setSubmittingOauth(true);
    try {
      const next = await transport.rpc<OAuthLoginSessionSnapshot>("model.oauth_submit", {
        sessionId: oauthSession.sessionId,
        value: val,
      });
      setOauthSession(next);
      setOauthInput("");
      if (next.status === "succeeded") {
        notify(L("账号登录成功，订阅模型已载入", "Account connected — subscription models loaded"), "success");
        await loadChannels();
        await onAuthChanged?.();
      } else if (next.status === "failed") {
        notify(next.error ?? L("登录校验失败", "Authentication failed"), "error");
      }
    } catch (err) {
      notify(L(`提交失败：${(err as Error).message}`, `Submission failed: ${(err as Error).message}`), "error");
    } finally {
      setSubmittingOauth(false);
    }
  };

  const cancelOAuth = async (): Promise<void> => {
    if (!oauthSession) return;
    try {
      await transport.rpc("model.oauth_cancel", { sessionId: oauthSession.sessionId });
    } catch (err) {
      console.warn("[account-channels] model.oauth_cancel RPC failed:", err);
    }
    setOauthSession(null);
    setOauthInput("");
  };

  const importLocalCli = async (method: AccountChannelAuthMethod): Promise<void> => {
    setBusyAction(method.id);
    try {
      await transport.rpc("model.import_cli_auth", { providerId: method.providerId });
      notify(L("已导入本机 CLI 账号登录态，订阅模型已就绪", "Local CLI auth imported — subscription models ready"), "success");
      await loadChannels();
      await onAuthChanged?.();
    } catch (err) {
      notify(L(`导入失败：${(err as Error).message}`, `Import failed: ${(err as Error).message}`), "error");
    } finally {
      setBusyAction(null);
    }
  };

  const submitPasteImport = async (): Promise<void> => {
    if (!pasteTarget) return;
    const raw = pasteText.trim();
    if (!raw) {
      notify(L("请先粘贴 OAuth 令牌或凭证 JSON", "Please paste an OAuth token or credentials JSON"), "warn");
      return;
    }
    setBusyAction(`paste:${pasteTarget.providerId}`);
    try {
      const isJson = raw.startsWith("{");
      await transport.rpc("model.import_cli_auth", {
        providerId: pasteTarget.providerId,
        ...(isJson ? { rawJson: raw } : { token: raw }),
        ...(pasteProjectId.trim() ? { projectId: pasteProjectId.trim() } : {}),
      });
      notify(L("账号凭证已安全保存，订阅模型已就绪", "Account credential saved — subscription models ready"), "success");
      setPasteTarget(null);
      setPasteText("");
      setPasteProjectId("");
      await loadChannels();
      await onAuthChanged?.();
    } catch (err) {
      notify(L(`保存凭证失败：${(err as Error).message}`, `Failed to save credential: ${(err as Error).message}`), "error");
    } finally {
      setBusyAction(null);
    }
  };

  const logoutChannel = async (channel: AccountChannelInfo): Promise<void> => {
    setBusyAction(`logout:${channel.id}`);
    try {
      for (const pid of collectOAuthLogoutProviderIds(channel)) {
        await transport.rpc("model.oauth_logout", { providerId: pid }).catch((err) => { console.debug("[AccountChannelsSection] oauth_logout skipped:", pid, err); });
      }
      notify(L(`已退出 ${channel.titleZh} 登录态`, `Signed out of ${channel.titleEn}`), "info");
      await loadChannels();
      await onAuthChanged?.();
    } catch (err) {
      notify(L(`退出失败：${(err as Error).message}`, `Sign out failed: ${(err as Error).message}`), "error");
    } finally {
      setBusyAction(null);
    }
  };

  const requestLogoutChannel = (channel: AccountChannelInfo): void => {
    const title = locale === "en-US" ? channel.titleEn : channel.titleZh;
    confirmDialog.ask({
      title: L(`确认退出 ${title} 账号登录？`, `Sign out of ${title}?`),
      message: L("仅退出该渠道的 OAuth 订阅登录态，已保存的 API Key 不会被清除。", "Only signs out OAuth subscription auth for this channel; saved API keys are preserved."),
      confirmLabel: L("退出登录", "Sign Out"),
      cancelLabel: L("取消", "Cancel"),
      tone: "warn",
      onConfirm: () => logoutChannel(channel),
    });
  };

  const copyText = (text: string, label: string): void => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).then(
        () => notify(L(`已复制${label}`, `Copied ${label}`), "success"),
        () => notify(L("复制失败，请手动选中复制", "Copy failed — please copy manually"), "warn"),
      );
    }
  };

  const handleMethodClick = (channel: AccountChannelInfo, method: AccountChannelAuthMethod): void => {
    if (method.kind === "api_key") {
      onJumpToApiKeyProvider?.(method.providerId);
      return;
    }
    if (method.kind === "cli_import") {
      void importLocalCli(method);
      return;
    }
    if (method.kind === "token_paste") {
      setOauthSession(null);
      setPasteTarget({
        channelId: channel.id,
        providerId: method.providerId,
        label: locale === "en-US" ? method.labelEn : method.labelZh,
      });
      setPasteText("");
      setPasteProjectId("");
      return;
    }
    void startOAuth(method);
  };

  return (
    <section
      data-testid="account-channels-section"
      style={{ marginTop: props.flushTop ? 0 : 12, border: "1px solid var(--border)", background: "var(--surface-1)", color: "var(--text-1)", borderRadius: 10, padding: "10px 12px" }}
    >
      {confirmDialog.dialog}
      <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
        <span className="eyebrow">{L("账号订阅渠道", "Account Subscription Channels")}</span>
        <strong style={{ fontSize: 12 }}>
          {L("ChatGPT · Gemini · Claude 订阅账号直连", "ChatGPT · Gemini · Claude Account Sign-In")}
        </strong>
        <span className="mono subtle" style={{ fontSize: 9, marginLeft: "auto" }}>
          {L(
            `${channels.filter((c) => c.configured).length} / ${channels.length} 已登录`,
            `${channels.filter((c) => c.configured).length} / ${channels.length} connected`,
          )}
        </span>
      </div>
      <p className="hint" style={{ margin: "4px 0 0", fontSize: 9.5 }}>
        {L(
          "直接绑定 ChatGPT Plus/Pro、Google Gemini (AI Pro/Ultra / Gemini CLI)、Claude Pro/Max 订阅账号，查看订阅对应模型与获取方式，无需反复手工配置中转。",
          "Connect your ChatGPT Plus/Pro, Google Gemini (AI Pro/Ultra / Gemini CLI), or Claude Pro/Max subscription directly with guided setup and model catalogs.",
        )}
      </p>

      <div
        style={{
          marginTop: 10,
          display: "grid",
          gap: 8,
          gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
        }}
      >
        {channels.map((channel) => {
          const expanded = expandedChannelId === channel.id;
          const title = locale === "en-US" ? channel.titleEn : channel.titleZh;
          const tier = locale === "en-US" ? channel.tierLabelEn : channel.tierLabelZh;
          const summary = locale === "en-US" ? channel.summaryEn : channel.summaryZh;
          const steps = locale === "en-US" ? channel.acquisitionStepsEn : channel.acquisitionStepsZh;
          const primaryMethod = channel.methods[0];
          const secondaryMethods = channel.methods.slice(1);

          return (
            <article
              key={channel.id}
              data-testid={`account-channel-card-${channel.id}`}
              style={{
                minWidth: 0,
                border: "1px solid var(--border)",
                background: "var(--surface-2)",
                color: "var(--text-1)",
                borderRadius: 9,
                padding: "10px 11px",
                display: "flex",
                flexDirection: "column",
                gap: 8,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                <span
                  aria-hidden="true"
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: 99,
                    background: channel.configured ? "var(--green, #2e9e6b)" : "var(--gray-2, #9aa0a6)",
                    flex: "none",
                  }}
                />
                <strong style={{ fontSize: 12 }}>{title}</strong>
                <span
                  className={`tag ${channel.configured ? "green" : ""}`}
                  style={{ fontSize: 8.5, marginLeft: "auto", maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                >
                  {channel.configured
                    ? `${L("已登录", "Connected")}${channel.accountHint ? ` · ${channel.accountHint}` : ""}`
                    : L("未登录", "Not Connected")}
                </span>
              </div>

              <div className="mono subtle" style={{ fontSize: 9 }}>
                {tier} · {L(`${channel.models.length} 个订阅模型`, `${channel.models.length} models`)}
              </div>

              <p className="hint" style={{ margin: 0, fontSize: 9.5, lineHeight: 1.5 }}>{summary}</p>

              {/* 订阅对应代表性模型芯片 */}
              <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                {channel.models.slice(0, expanded ? 16 : 5).map((m) => (
                  <span
                    key={`${m.providerId}::${m.id}`}
                    className="tag mono"
                    title={`${m.providerId}/${m.id}${m.contextWindow ? ` (${formatContextShort(m.contextWindow)})` : ""}`}
                    style={{ fontSize: 8.5, padding: "2px 6px" }}
                  >
                    {m.id}
                  </span>
                ))}
                {!expanded && channel.models.length > 5 && (
                  <button
                    type="button"
                    className="btn tiny ghost"
                    style={{ fontSize: 8.5, padding: "1px 5px" }}
                    onClick={() => setExpandedChannelId(channel.id)}
                  >
                    +{channel.models.length - 5}
                  </button>
                )}
              </div>

              {/* 本机 CLI 登录态探测提示 */}
              {channel.cliDetection?.available && !channel.configured && (
                <div
                  style={{
                    fontSize: 9,
                    padding: "4px 7px",
                    borderRadius: 6,
                    border: "1px dashed var(--border)",
                    background: "var(--surface-1)",
                    display: "flex",
                    alignItems: "center",
                    gap: 5,
                  }}
                >
                  <UiIcon name="terminal" size={10} />
                  <span>
                    {L(
                      `已检测到本机 ${channel.cliDetection.sourceLabel} 登录态，可直接导入`,
                      `Local ${channel.cliDetection.sourceLabel} login detected — ready to import`,
                    )}
                  </span>
                </div>
              )}

              {/* 主操作行 */}
              <div style={{ display: "flex", gap: 5, flexWrap: "wrap", alignItems: "center", marginTop: "auto" }}>
                {primaryMethod && (
                  <button
                    type="button"
                    className="btn tiny primary"
                    data-testid={`account-channel-primary-${channel.id}`}
                    disabled={busyAction !== null}
                    onClick={() => handleMethodClick(channel, primaryMethod)}
                  >
                    <UiIcon name={primaryMethod.kind === "cli_import" ? "terminal" : "user-check"} size={10} />{" "}
                    {busyAction === primaryMethod.id
                      ? L("连接中…", "Connecting…")
                      : locale === "en-US" ? primaryMethod.labelEn : primaryMethod.labelZh}
                  </button>
                )}
                <button
                  type="button"
                  className="btn tiny"
                  data-testid={`account-channel-expand-${channel.id}`}
                  onClick={() => setExpandedChannelId(expanded ? null : channel.id)}
                >
                  <UiIcon name={expanded ? "chevron-down" : "chevron-right"} size={9} />{" "}
                  {expanded ? L("收起方式与指南", "Hide Methods & Guide") : L("获取方式与更多登录", "Methods & Guide")}
                </button>
                {channel.configured && channel.authType !== "api_key" && (
                  <button
                    type="button"
                    className="btn tiny ghost"
                    data-testid={`account-channel-logout-${channel.id}`}
                    disabled={busyAction !== null}
                    onClick={() => requestLogoutChannel(channel)}
                  >
                    {L("退出登录", "Sign Out")}
                  </button>
                )}
              </div>

              {/* 展开：全部登录方式 + 详细获取步骤 */}
              {expanded && (
                <div
                  data-testid={`account-channel-guide-${channel.id}`}
                  style={{
                    borderTop: "1px dashed var(--line)",
                    paddingTop: 8,
                    display: "flex",
                    flexDirection: "column",
                    gap: 7,
                  }}
                >
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
                    {secondaryMethods.map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        className="btn tiny"
                        disabled={busyAction !== null}
                        title={locale === "en-US" ? m.descriptionEn : m.descriptionZh}
                        onClick={() => handleMethodClick(channel, m)}
                      >
                        <UiIcon
                          name={
                            m.kind === "cli_import"
                              ? "terminal"
                              : m.kind === "api_key"
                                ? "key"
                                : m.kind === "token_paste"
                                  ? "clipboard"
                                  : "external-link"
                          }
                          size={10}
                        />{" "}
                        {busyAction === m.id
                          ? L("处理中…", "Working…")
                          : locale === "en-US" ? m.labelEn : m.labelZh}
                      </button>
                    ))}
                  </div>
                  <div style={{ fontSize: 9.5, lineHeight: 1.55 }}>
                    <b style={{ fontSize: 10 }}>{L("获取与接入步骤", "How to Obtain & Connect")}</b>
                    <ol style={{ margin: "4px 0 0 16px", padding: 0, display: "grid", gap: 3 }}>
                      {steps.map((step, i) => (
                        <li key={i} className="hint" style={{ margin: 0 }}>{step}</li>
                      ))}
                    </ol>
                  </div>
                </div>
              )}
            </article>
          );
        })}
      </div>

      {/* 交互式 OAuth 登录进度面板 */}
      {oauthSession && (
        <div ref={oauthPanelRef} data-testid="oauth-session-panel" style={{ marginTop: 10, border: "1px solid var(--border-strong, var(--border))", background: "var(--surface-2)", color: "var(--text-1)", borderRadius: 9, padding: "10px 12px", display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <UiIcon name={oauthSession.status === "succeeded" ? "check-circle" : oauthSession.status === "failed" ? "x-circle" : "shield-check"} size={13} />
            <strong style={{ fontSize: 11.5 }}>
              {L(`账号授权进度 · ${oauthSession.providerId}`, `Account Authorization · ${oauthSession.providerId}`)}
            </strong>
            <span className="tag mono" style={{ fontSize: 8.5 }}>{oauthSession.status}</span>
            <button
              type="button"
              className="btn tiny ghost"
              style={{ marginLeft: "auto" }}
              onClick={() => void cancelOAuth()}
            >
              <UiIcon name="close" size={10} /> {L("关闭/取消", "Close / Cancel")}
            </button>
          </div>

          {oauthSession.statusMessage && (
            <p className="hint" style={{ margin: 0, fontSize: 10 }}>{oauthSession.statusMessage}</p>
          )}
          {oauthSession.error && (
            <p className="hint" style={{ margin: 0, fontSize: 10, color: "var(--red, #b3403a)" }}>{oauthSession.error}</p>
          )}

          {oauthSession.deviceCode && (
            <div
              style={{
                border: "1px dashed var(--border)",
                background: "var(--surface-1)",
                borderRadius: 8,
                padding: "8px 10px",
                display: "flex",
                alignItems: "center",
                gap: 10,
                flexWrap: "wrap",
              }}
            >
              <span className="hint" style={{ margin: 0, fontSize: 10 }}>{L("一次性设备码：", "Device Code:")}</span>
              <code style={{ fontSize: 15, fontWeight: 700, letterSpacing: 2 }}>{oauthSession.deviceCode.userCode}</code>
              <button
                type="button"
                className="btn tiny"
                onClick={() => copyText(oauthSession.deviceCode!.userCode, L("设备码", "device code"))}
              >
                <UiIcon name="copy" size={10} /> {L("复制设备码", "Copy Code")}
              </button>
              <a
                href={oauthSession.deviceCode.verificationUri}
                target="_blank"
                rel="noopener noreferrer"
                className="btn tiny primary"
              >
                <UiIcon name="external-link" size={10} /> {L("打开验证页面", "Open Verification Page")}
              </a>
            </div>
          )}

          {oauthSession.authUrl && !oauthSession.deviceCode && (
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
              <a
                href={oauthSession.authUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="btn tiny primary"
                data-testid="oauth-open-browser-link"
              >
                <UiIcon name="external-link" size={10} /> {L("在浏览器打开授权页", "Open Authorization Page")}
              </a>
              <button
                type="button"
                className="btn tiny"
                onClick={() => copyText(oauthSession.authUrl!, L("授权链接", "auth URL"))}
              >
                <UiIcon name="copy" size={10} /> {L("复制授权链接", "Copy URL")}
              </button>
              {oauthSession.instructions && (
                <span className="hint" style={{ fontSize: 9.5 }}>{oauthSession.instructions}</span>
              )}
            </div>
          )}

          {oauthSession.pendingPrompt?.type === "select" && oauthSession.pendingPrompt.options && (
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {oauthSession.pendingPrompt.options.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className="btn tiny primary"
                  disabled={submittingOauth}
                  onClick={() => void submitOAuthInput(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          )}

          {oauthSession.pendingPrompt && oauthSession.pendingPrompt.type !== "select" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
              {oauthSession.providerId === "google-gemini-cli" && oauthSession.status === "waiting_input" && (
                <div
                  style={{
                    border: "1px dashed var(--border)",
                    background: "var(--surface-1)",
                    borderRadius: 7,
                    padding: "7px 9px",
                    fontSize: 9.5,
                    lineHeight: 1.55,
                    display: "flex",
                    flexDirection: "column",
                    gap: 5,
                  }}
                >
                  <div>
                    {L(
                      "说明：Google OAuth 2.0 授权页强制要求提供已注册的 Google OAuth Desktop Client ID（ChatGPT / Claude 已内置官方 Client ID，谷歌未向第三方开放免 Client ID 的公共浏览器登录）。若你暂无自建 Google OAuth Client ID，推荐直接用以下两种免配置方式：",
                      "Note: Google OAuth 2.0 requires a registered Desktop OAuth Client ID. If you don't have one yet, use one of these two zero-setup options:",
                    )}
                  </div>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                    <button
                      type="button"
                      className="btn tiny primary"
                      onClick={() => copyText("npx @google/gemini-cli", L("终端登录命令", "CLI login command"))}
                    >
                      <UiIcon name="terminal" size={10} /> {L("复制 `npx @google/gemini-cli`（终端谷歌登录后点导入）", "Copy `npx @google/gemini-cli` (sign in then import)")}
                    </button>
                    <a
                      href="https://aistudio.google.com/apikey"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="btn tiny"
                    >
                      <UiIcon name="external-link" size={10} /> {L("打开 Google AI Studio 领免费 Key", "Open Google AI Studio for API Key")}
                    </a>
                    <button
                      type="button"
                      className="btn tiny"
                      onClick={() => {
                        void cancelOAuth();
                        onJumpToApiKeyProvider?.("google");
                      }}
                    >
                      <UiIcon name="key" size={10} /> {L("去填 Google API Key", "Enter Google API Key")}
                    </button>
                  </div>
                </div>
              )}
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                <input
                  type={oauthSession.pendingPrompt.type === "secret" ? "password" : "text"}
                  className="input"
                  data-testid="oauth-manual-input"
                  value={oauthInput}
                  onChange={(e) => setOauthInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void submitOAuthInput();
                    }
                  }}
                  placeholder={oauthSession.pendingPrompt.placeholder || oauthSession.pendingPrompt.message}
                  style={{ flex: "1 1 260px", minWidth: 220 }}
                />
                <button
                  type="button"
                  className="btn tiny primary"
                  data-testid="oauth-manual-submit"
                  disabled={submittingOauth}
                  onClick={() => void submitOAuthInput()}
                >
                  {submittingOauth ? L("提交中…", "Submitting…") : L("提交授权信息", "Submit")}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* 粘贴 Token / CLI JSON 面板 */}
      {pasteTarget && (
        <div
          data-testid="cli-token-paste-panel"
          style={{
            marginTop: 10,
            border: "1px solid var(--border-strong, var(--border))",
            background: "var(--surface-2)",
            color: "var(--text-1)",
            borderRadius: 9,
            padding: "10px 12px",
            display: "flex",
            flexDirection: "column",
            gap: 7,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <strong style={{ fontSize: 11.5 }}>{pasteTarget.label}</strong>
            <button
              type="button"
              className="btn tiny ghost"
              style={{ marginLeft: "auto" }}
              onClick={() => setPasteTarget(null)}
            >
              <UiIcon name="close" size={10} /> {L("取消", "Cancel")}
            </button>
          </div>
          <textarea
            className="textarea"
            data-testid="cli-token-paste-input"
            rows={3}
            value={pasteText}
            onChange={(e) => setPasteText(e.target.value)}
            placeholder={L(
              "粘贴 OAuth Access Token / Setup Token（如 sk-ant-oat01-... / ya29...）或凭证 JSON 内容（仅保存在本机 Daemon）",
              "Paste OAuth access token / setup-token or credentials JSON (stored locally in daemon only)",
            )}
          />
          {pasteTarget.providerId === "google-gemini-cli" && (
            <input
              type="text"
              className="input"
              value={pasteProjectId}
              onChange={(e) => setPasteProjectId(e.target.value)}
              placeholder={L("可选：Google Cloud / Code Assist Project ID（留空自动探测）", "Optional: Google Cloud / Code Assist Project ID (auto-detected if blank)")}
            />
          )}
          <div style={{ display: "flex", gap: 6 }}>
            <button
              type="button"
              className="btn tiny primary"
              data-testid="cli-token-paste-save"
              disabled={busyAction !== null}
              onClick={() => void submitPasteImport()}
            >
              {busyAction ? L("保存中…", "Saving…") : L("保存并激活订阅渠道", "Save & Activate Channel")}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
