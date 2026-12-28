/**
 * Wave 28 · 画布触发器节点专属 Inspector 配置面板（独立拆文件，不膨胀 Inspector.tsx）。
 *
 * 支持：
 * - 定时触发（Cron 可视化预设 + 5 段表达式 + 固定间隔 + 一次性 + 时区 + Misfire + 服务端未来 5 次实时预览）；
 * - 文件监听（工作区 / 外部挂载 CalciteSelect + 子路径 + Include/Exclude Glob + 事件勾选 + 防抖/冷却）；
 * - 本地 Webhook（实时地址复制 + Bearer/Header/HMAC 鉴权模式 + 密钥查看/轮换/复制 cURL + 限流上限）；
 * - 并发控制、失败自动升级 AI 助手、立即测试触发、一键跳调度中心查看历史。
 */
import { useCallback, useEffect, useState } from "react";
import type { DaemonTransport } from "../api/transport.ts";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import { CRON_VISUAL_PRESETS } from "../lib/triggers-tree.ts";
import type {
  CronPreviewResult,
  FileWatchEventType,
  MountEntry,
  NodeTriggerConfig,
  TriggerConcurrencyPolicy,
  TriggerFailurePolicy,
  WorkspaceTriggerItem,
} from "../types.ts";
import { getTimezoneOptions } from "../features/triggers/triggers-draft.ts";
import { CalciteSelect } from "./CalciteUi.tsx";
import { UiIcon } from "./icons.tsx";

export interface TriggerNodeInspectorProps {
  graphId: string;
  nodeUid: string;
  trigger: NodeTriggerConfig;
  transport: DaemonTransport;
  onPatchTrigger: (next: NodeTriggerConfig) => void;
  onOpenTriggersHub?: (triggerId: string) => void;
}

export function TriggerNodeInspector(props: TriggerNodeInspectorProps) {
  const { graphId, nodeUid, trigger, transport, onPatchTrigger, onOpenTriggersHub } = props;
  const [locale] = useLocale();
  const isZh = locale === "zh-CN";
  const L = (zh: string, en: string) => pickLocale(locale, zh, en);

  const triggerId = `node:${graphId}:${nodeUid}`;
  const [cronPreview, setCronPreview] = useState<CronPreviewResult | null>(null);
  const [mounts, setMounts] = useState<MountEntry[]>([]);
  const [liveItem, setLiveItem] = useState<WorkspaceTriggerItem | null>(null);
  const [revealedSecret, setRevealedSecret] = useState<{ secret: string; curl: string } | null>(null);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  // 本地草稿文本避免中文 IME 抖动
  const [cronDraft, setCronDraft] = useState(trigger.schedule?.cron ?? "0 9 * * *");
  const [subpathDraft, setSubpathDraft] = useState(trigger.fileWatch?.subpath ?? "");
  const [includeDraft, setIncludeDraft] = useState((trigger.fileWatch?.includeGlobs ?? ["**/*"]).join(", "));
  const [excludeDraft, setExcludeDraft] = useState((trigger.fileWatch?.excludeGlobs ?? []).join(", "));
  const [payloadDraft, setPayloadDraft] = useState(trigger.payloadTemplate ?? "");
  const [goalDraft, setGoalDraft] = useState(trigger.goalTemplate ?? "");

  useEffect(() => {
    setCronDraft(trigger.schedule?.cron ?? "0 9 * * *");
    setSubpathDraft(trigger.fileWatch?.subpath ?? "");
    setIncludeDraft((trigger.fileWatch?.includeGlobs ?? ["**/*"]).join(", "));
    setExcludeDraft((trigger.fileWatch?.excludeGlobs ?? []).join(", "));
    setPayloadDraft(trigger.payloadTemplate ?? "");
    setGoalDraft(trigger.goalTemplate ?? "");
    setRevealedSecret(null);
  }, [graphId, nodeUid]);

  const refreshLive = useCallback(async () => {
    try {
      const res = await transport.rpc<{ item: WorkspaceTriggerItem }>("trigger.get", { triggerId });
      setLiveItem(res.item);
    } catch {
      /* 节点尚未落盘时置空，避免残留旧快照 */
      setLiveItem(null);
    }
  }, [transport, triggerId]);

  useEffect(() => {
    void refreshLive();
  }, [refreshLive, trigger.enabled, trigger.kind]);

  useEffect(() => {
    if (trigger.kind !== "file_watch") return;
    void transport
      .rpc<{ mounts: MountEntry[] }>("mounts.list", {})
      .then((res) => setMounts(res.mounts ?? []))
      .catch(() => setMounts([]));
  }, [transport, trigger.kind]);

  useEffect(() => {
    if (trigger.kind !== "schedule" || !trigger.schedule) return;
    const s = trigger.schedule;
    let alive = true;
    void transport
      .rpc<CronPreviewResult>("trigger.preview_cron", {
        mode: s.mode,
        cron: s.cron,
        intervalSec: s.intervalSec,
        onceAtIso: s.onceAtIso,
        timezone: s.timezone ?? "local",
        count: 5,
      })
      .then((res) => {
        if (alive) setCronPreview(res);
      })
      .catch(() => {
        if (alive) setCronPreview(null);
      });
    return () => {
      alive = false;
    };
  }, [transport, trigger.kind, trigger.schedule?.mode, trigger.schedule?.cron, trigger.schedule?.intervalSec, trigger.schedule?.onceAtIso, trigger.schedule?.timezone]);

  const patchSchedule = (patch: Partial<NonNullable<NodeTriggerConfig["schedule"]>>): void => {
    onPatchTrigger({
      ...trigger,
      schedule: {
        mode: trigger.schedule?.mode ?? "cron",
        timezone: trigger.schedule?.timezone ?? "local",
        misfirePolicy: trigger.schedule?.misfirePolicy ?? "skip",
        ...trigger.schedule,
        ...patch,
      },
    });
  };

  const patchFileWatch = (patch: Partial<NonNullable<NodeTriggerConfig["fileWatch"]>>): void => {
    onPatchTrigger({
      ...trigger,
      fileWatch: {
        watchRoot: trigger.fileWatch?.watchRoot ?? "workspace",
        subpath: trigger.fileWatch?.subpath ?? "",
        includeGlobs: trigger.fileWatch?.includeGlobs ?? ["**/*"],
        excludeGlobs: trigger.fileWatch?.excludeGlobs ?? [],
        events: trigger.fileWatch?.events ?? ["create", "modify"],
        debounceMs: trigger.fileWatch?.debounceMs ?? 1200,
        cooldownMs: trigger.fileWatch?.cooldownMs ?? 3000,
        ...trigger.fileWatch,
        ...patch,
      },
    });
  };

  const patchWebhook = (patch: Partial<NonNullable<NodeTriggerConfig["webhook"]>>): void => {
    onPatchTrigger({
      ...trigger,
      webhook: {
        authMode: trigger.webhook?.authMode ?? "bearer",
        allowedMethods: trigger.webhook?.allowedMethods ?? ["POST"],
        maxBodyBytes: trigger.webhook?.maxBodyBytes ?? 262_144,
        rateLimitPerMin: trigger.webhook?.rateLimitPerMin ?? 30,
        ...trigger.webhook,
        ...patch,
      },
    });
  };

  const handleFireNow = async (): Promise<void> => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await transport.rpc<{ fireId: string; status: string; runId?: string }>("trigger.fire_now", {
        triggerId,
      });
      setFeedback({
        tone: "ok",
        text: res.runId
          ? L(`已触发测试运行：${res.runId}`, `Test run started: ${res.runId}`)
          : L(`已提交触发（${res.status}）`, `Triggered (${res.status})`),
      });
      window.dispatchEvent(new CustomEvent("calcite:triggers-changed", { detail: { triggerId } }));
      await refreshLive();
    } catch (err) {
      setFeedback({ tone: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleSecret = async (revealOnly: boolean): Promise<void> => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await transport.rpc<{ secret: string; curlExample: string }>("trigger.rotate_secret", {
        triggerId,
        revealOnly,
      });
      setRevealedSecret({ secret: res.secret, curl: res.curlExample });
      await refreshLive();
      setFeedback({
        tone: "ok",
        text: revealOnly ? L("已显示当前密钥", "Secret revealed") : L("已轮换生成全新密钥", "New secret generated"),
      });
    } catch (err) {
      setFeedback({ tone: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const copyText = async (text: string, label: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      setFeedback({ tone: "ok", text: L(`已复制${label}`, `Copied ${label}`) });
    } catch {
      setFeedback({ tone: "error", text: L("浏览器剪贴板受限，请手动复制", "Clipboard blocked, copy manually") });
    }
  };

  const toggleEvent = (ev: FileWatchEventType): void => {
    const cur = new Set<FileWatchEventType>(trigger.fileWatch?.events ?? ["create", "modify"]);
    if (cur.has(ev)) {
      if (cur.size > 1) cur.delete(ev);
    } else {
      cur.add(ev);
    }
    patchFileWatch({ events: Array.from(cur) });
  };

  return (
    <div className="triggers-inspector-block" data-testid="trigger-node-inspector">
      {/* 启用状态 + 快捷试跑 */}
      <div className="triggers-section-card">
        <div className="triggers-section-title">
          <span>{L("触发器开关与调试", "Trigger Status & Controls")}</span>
          <button
            type="button"
            role="switch"
            aria-checked={trigger.enabled}
            className={`trigger-mini-switch ${trigger.enabled ? "is-on" : ""}`}
            data-testid="inspector-trigger-enabled-toggle"
            onClick={() => onPatchTrigger({ ...trigger, enabled: !trigger.enabled })}
          />
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          <button
            type="button"
            className="btn small"
            data-testid="inspector-trigger-fire-now"
            disabled={busy}
            onClick={() => void handleFireNow()}
          >
            <UiIcon name="play" size={12} /> {L("立即测试触发", "Test Fire Now")}
          </button>
          {onOpenTriggersHub && (
            <button
              type="button"
              className="btn small ghost"
              data-testid="inspector-trigger-open-hub"
              onClick={() => onOpenTriggersHub(triggerId)}
            >
              <UiIcon name="history" size={12} /> {L("在调度中心查看历史", "View in Hub")}
            </button>
          )}
        </div>
        {liveItem?.runtime.watcherError && (
          <div className="triggers-banner-msg is-error">{liveItem.runtime.watcherError}</div>
        )}
        {feedback && (
          <div className={`triggers-banner-msg ${feedback.tone === "error" ? "is-error" : "is-ok"}`}>
            {feedback.text}
          </div>
        )}
      </div>

      {/* 1. 定时调度配置 */}
      {trigger.kind === "schedule" && (
        <div className="triggers-section-card" data-testid="inspector-schedule-config">
          <div className="triggers-section-title">{L("定时调度规则", "Schedule Rule")}</div>
          <div className="triggers-form-field">
            <label>{L("调度模式", "Mode")}</label>
            <CalciteSelect
              value={trigger.schedule?.mode ?? "cron"}
              onValueChange={(v) => patchSchedule({ mode: v as "cron" | "interval" | "once" })}
              ariaLabel={L("调度模式", "Schedule Mode")}
              testId="inspector-schedule-mode"
              compact
              options={[
                { value: "cron", label: L("Cron 表达式（推荐）", "Cron Expression") },
                { value: "interval", label: L("固定间隔（秒）", "Fixed Interval (sec)") },
                { value: "once", label: L("一次性定时", "One-shot Timestamp") },
              ]}
            />
          </div>

          {(trigger.schedule?.mode ?? "cron") === "cron" && (
            <>
              <div className="triggers-preset-row">
                {CRON_VISUAL_PRESETS.slice(0, 6).map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className={`triggers-preset-chip ${cronDraft.trim() === preset.cron ? "active" : ""}`}
                    onClick={() => {
                      setCronDraft(preset.cron);
                      patchSchedule({ mode: "cron", cron: preset.cron });
                    }}
                  >
                    {isZh ? preset.labelZh : preset.labelEn}
                  </button>
                ))}
              </div>
              <div className="triggers-form-field">
                <label>{L("5 段 Cron（分 时 日 月 周）", "5-Field Cron")}</label>
                <input
                  className="triggers-input mono"
                  data-testid="inspector-schedule-cron-input"
                  value={cronDraft}
                  onChange={(e) => setCronDraft(e.target.value)}
                  onBlur={() => patchSchedule({ cron: cronDraft.trim() })}
                  placeholder="0 9 * * *"
                />
              </div>
            </>
          )}

          {trigger.schedule?.mode === "interval" && (
            <div className="triggers-form-field">
              <label>{L("间隔秒数（最小 10 秒）", "Interval (seconds, min 10)")}</label>
              <input
                type="number"
                min={10}
                max={31536000}
                className="triggers-input mono"
                value={trigger.schedule?.intervalSec ?? 300}
                onChange={(e) => patchSchedule({ intervalSec: Math.max(10, Number(e.target.value) || 60) })}
              />
            </div>
          )}

          {trigger.schedule?.mode === "once" && (
            <div className="triggers-form-field">
              <label>{L("触发时刻（ISO-8601）", "Fire At (ISO-8601)")}</label>
              <input
                className="triggers-input mono"
                value={trigger.schedule?.onceAtIso ?? ""}
                onChange={(e) => patchSchedule({ onceAtIso: e.target.value })}
                placeholder="2026-12-18T09:00:00+08:00"
              />
            </div>
          )}

          <div className="triggers-form-grid">
            <div className="triggers-form-field">
              <label>{L("时区", "Timezone")}</label>
              <CalciteSelect
                value={trigger.schedule?.timezone ?? "local"}
                onValueChange={(v) => patchSchedule({ timezone: v })}
                ariaLabel={L("时区", "Timezone")}
                compact
                options={getTimezoneOptions(locale)}
              />
            </div>
            <div className="triggers-form-field">
              <label>{L("休眠错过策略", "Misfire Policy")}</label>
              <CalciteSelect
                value={trigger.schedule?.misfirePolicy ?? "skip"}
                onValueChange={(v) => patchSchedule({ misfirePolicy: v as "skip" | "run_once" | "catch_up_latest" })}
                ariaLabel={L("休眠错过策略", "Misfire Policy")}
                compact
                options={[
                  { value: "skip", label: L("跳过（默认安全）", "Skip (safe default)") },
                  { value: "run_once", label: L("醒来补跑一次", "Run once on wake") },
                  { value: "catch_up_latest", label: L("仅追最新一次", "Catch up latest") },
                ]}
              />
            </div>
          </div>

          {cronPreview && (
            <div
              className={`triggers-cron-preview ${cronPreview.valid ? "" : "is-invalid"}`}
              data-testid="inspector-cron-preview"
            >
              <div>
                {cronPreview.valid
                  ? `${isZh ? cronPreview.descriptionZh : cronPreview.descriptionEn} · ${cronPreview.timezone}`
                  : cronPreview.error}
              </div>
              {cronPreview.valid && cronPreview.nextRuns.length > 0 && (
                <div className="triggers-preview-times">
                  {cronPreview.nextRuns.slice(0, 3).map((ts) => (
                    <span key={ts} className="triggers-preview-badge">
                      {new Date(ts).toLocaleString(isZh ? "zh-CN" : "en-US", {
                        month: "2-digit",
                        day: "2-digit",
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* 2. 文件监听配置 */}
      {trigger.kind === "file_watch" && (
        <div className="triggers-section-card" data-testid="inspector-filewatch-config">
          <div className="triggers-section-title">{L("文件监听范围", "File Watch Scope")}</div>
          <div className="triggers-form-grid">
            <div className="triggers-form-field">
              <label>{L("监听根目录", "Watch Root")}</label>
              <CalciteSelect
                value={trigger.fileWatch?.watchRoot ?? "workspace"}
                onValueChange={(v) => patchFileWatch({ watchRoot: v as "workspace" | "mount" })}
                ariaLabel={L("监听根目录", "Watch Root")}
                compact
                options={[
                  { value: "workspace", label: L("当前工作区", "Workspace Root") },
                  { value: "mount", label: L("外部挂载目录 (@mount)", "Mounted Directory") },
                ]}
              />
            </div>
            {trigger.fileWatch?.watchRoot === "mount" && (
              <div className="triggers-form-field">
                <label>{L("挂载别名", "Mount Alias")}</label>
                <CalciteSelect
                  value={trigger.fileWatch?.mountAlias ?? ""}
                  onValueChange={(v) => patchFileWatch({ mountAlias: v })}
                  ariaLabel={L("挂载别名", "Mount Alias")}
                  compact
                  options={
                    mounts.length > 0
                      ? mounts.map((m) => ({ value: m.alias, label: `${m.label} (@${m.alias})` }))
                      : [{ value: "", label: L("暂无外部挂载目录", "No mounts configured") }]
                  }
                />
              </div>
            )}
            <div className="triggers-form-field full">
              <label>{L("相对子路径（可留空）", "Relative Subpath (optional)")}</label>
              <input
                className="triggers-input mono"
                value={subpathDraft}
                onChange={(e) => setSubpathDraft(e.target.value)}
                onBlur={() => patchFileWatch({ subpath: subpathDraft.trim() })}
                placeholder="inbox/"
              />
            </div>
            <div className="triggers-form-field full">
              <label>{L("包含 Glob（逗号分隔）", "Include Globs (comma-separated)")}</label>
              <input
                className="triggers-input mono"
                value={includeDraft}
                onChange={(e) => setIncludeDraft(e.target.value)}
                onBlur={() =>
                  patchFileWatch({
                    includeGlobs: includeDraft
                      .split(",")
                      .map((s) => s.trim())
                      .filter(Boolean),
                  })
                }
                placeholder="**/*.md, **/*.json"
              />
            </div>
            <div className="triggers-form-field full">
              <label>{L("额外排除 Glob（已内置排除 .calcite/.git/node_modules）", "Exclude Globs")}</label>
              <input
                className="triggers-input mono"
                value={excludeDraft}
                onChange={(e) => setExcludeDraft(e.target.value)}
                onBlur={() =>
                  patchFileWatch({
                    excludeGlobs: excludeDraft
                      .split(",")
                      .map((s) => s.trim())
                      .filter(Boolean),
                  })
                }
                placeholder="archive/**, **/*.bak"
              />
            </div>
            <div className="triggers-form-field full">
              <label>{L("监听事件", "Events")}</label>
              <div className="triggers-event-checks">
                {(["create", "modify", "delete"] as const).map((ev) => (
                  <label key={ev} className="triggers-check-label">
                    <input
                      type="checkbox"
                      checked={(trigger.fileWatch?.events ?? ["create", "modify"]).includes(ev)}
                      onChange={() => toggleEvent(ev)}
                    />
                    <span>
                      {ev === "create"
                        ? L("新建", "Create")
                        : ev === "modify"
                          ? L("修改", "Modify")
                          : L("删除", "Delete")}
                    </span>
                  </label>
                ))}
              </div>
            </div>
            <div className="triggers-form-field">
              <label>{L("防抖 (ms)", "Debounce (ms)")}</label>
              <input
                type="number"
                min={200}
                max={60000}
                className="triggers-input mono"
                value={trigger.fileWatch?.debounceMs ?? 1200}
                onChange={(e) => patchFileWatch({ debounceMs: Math.max(200, Number(e.target.value) || 1200) })}
              />
            </div>
            <div className="triggers-form-field">
              <label>{L("冷却防环 (ms)", "Cooldown (ms)")}</label>
              <input
                type="number"
                min={0}
                max={300000}
                className="triggers-input mono"
                value={trigger.fileWatch?.cooldownMs ?? 3000}
                onChange={(e) => patchFileWatch({ cooldownMs: Math.max(0, Number(e.target.value) || 0) })}
              />
            </div>
          </div>
        </div>
      )}

      {/* 3. 本地 Webhook 配置 */}
      {trigger.kind === "webhook" && (
        <div className="triggers-section-card" data-testid="inspector-webhook-config">
          <div className="triggers-section-title">{L("本地 Webhook 接入", "Local Webhook Endpoint")}</div>
          <div className="triggers-webhook-box">
            <div className="triggers-webhook-line">
              <span className="triggers-webhook-url" title={liveItem?.runtime.webhookUrl ?? ""}>
                {liveItem?.runtime.webhookUrl ?? L("保存节点后自动生成地址", "URL generated after saving")}
              </span>
              {liveItem?.runtime.webhookUrl && (
                <button
                  type="button"
                  className="btn small ghost"
                  onClick={() => void copyText(liveItem.runtime.webhookUrl!, L("地址", "URL"))}
                >
                  <UiIcon name="copy" size={12} />
                </button>
              )}
            </div>
            <div className="triggers-webhook-line" style={{ fontSize: 11, color: "var(--text-2)" }}>
              <UiIcon name="key" size={12} />
              <span className="mono" style={{ flex: 1 }}>
                {revealedSecret ? revealedSecret.secret : (liveItem?.runtime.webhookSecretMasked ?? "cal_wh_••••")}
              </span>
              <button type="button" className="btn small ghost" disabled={busy} onClick={() => void handleSecret(true)}>
                {L("查看", "Reveal")}
              </button>
              <button type="button" className="btn small ghost" disabled={busy} onClick={() => void handleSecret(false)}>
                {L("轮换", "Rotate")}
              </button>
            </div>
            {revealedSecret && (
              <div style={{ display: "flex", gap: 6 }}>
                <button
                  type="button"
                  className="btn small ghost"
                  onClick={() => void copyText(revealedSecret.secret, L("密钥", "Secret"))}
                >
                  <UiIcon name="copy" size={11} /> {L("复制密钥", "Copy Secret")}
                </button>
                <button
                  type="button"
                  className="btn small ghost"
                  onClick={() => void copyText(revealedSecret.curl, "cURL")}
                >
                  <UiIcon name="copy" size={11} /> {L("复制 cURL", "Copy cURL")}
                </button>
              </div>
            )}
          </div>
          <div className="triggers-form-grid">
            <div className="triggers-form-field">
              <label>{L("鉴权方式", "Auth Mode")}</label>
              <CalciteSelect
                value={trigger.webhook?.authMode ?? "bearer"}
                onValueChange={(v) => patchWebhook({ authMode: v as "bearer" | "hmac_sha256" | "header_token" })}
                ariaLabel={L("鉴权方式", "Auth Mode")}
                compact
                options={[
                  { value: "bearer", label: "Bearer Token" },
                  { value: "header_token", label: "Header Token" },
                  { value: "hmac_sha256", label: "HMAC-SHA256" },
                ]}
              />
            </div>
            <div className="triggers-form-field">
              <label>{L("限流（次/分钟）", "Rate Limit (/min)")}</label>
              <input
                type="number"
                min={1}
                max={300}
                className="triggers-input mono"
                value={trigger.webhook?.rateLimitPerMin ?? 30}
                onChange={(e) => patchWebhook({ rateLimitPerMin: Math.max(1, Math.min(300, Number(e.target.value) || 30)) })}
              />
            </div>
            <div className="triggers-form-field">
              <label>{L("HTTP 响应模式", "HTTP Response Mode")}</label>
              <CalciteSelect
                value={trigger.webhook?.responseMode ?? "async_202"}
                onValueChange={(v) =>
                  patchWebhook({ responseMode: v as "async_202" | "sync_json" | "sse_stream" })
                }
                ariaLabel={L("HTTP 响应模式", "HTTP Response Mode")}
                compact
                options={[
                  { value: "async_202", label: L("异步确认 (202)", "Async Accepted (202)") },
                  { value: "sync_json", label: L("同步回包 (200 JSON)", "Sync JSON Response (200)") },
                  { value: "sse_stream", label: L("SSE 实时流", "SSE Live Stream") },
                ]}
              />
            </div>
            <div className="triggers-form-field">
              <label>{L("会话 threadId 提取路径（多用户隔离）", "Session threadId Path (Multi-user Isolation)")}</label>
              <input
                type="text"
                className="triggers-input mono"
                data-testid="inspector-webhook-session-key"
                placeholder={L("如 body.threadId 或 headers.x-session-id", "e.g. body.threadId or headers.x-session-id")}
                value={trigger.webhook?.sessionKeyPath ?? ""}
                onChange={(e) => patchWebhook({ sessionKeyPath: e.target.value.trim() || undefined })}
              />
            </div>
            {(trigger.webhook?.responseMode ?? "async_202") !== "async_202" && (
              <>
                <div className="triggers-form-field">
                  <label>{L("回包节点 UID（可选）", "Response Node UID (optional)")}</label>
                  <input
                    type="text"
                    className="triggers-input mono"
                    placeholder={L("留空则取末节点输出", "Leave blank for last node")}
                    value={trigger.webhook?.responseNodeUid ?? ""}
                    onChange={(e) => patchWebhook({ responseNodeUid: e.target.value.trim() || undefined })}
                  />
                </div>
                <div className="triggers-form-field">
                  <label>{L("回包黑板键（可选）", "Response Blackboard Key (optional)")}</label>
                  <input
                    type="text"
                    className="triggers-input mono"
                    placeholder={L("如 chat_reply", "e.g. chat_reply")}
                    value={trigger.webhook?.responseBlackboardKey ?? ""}
                    onChange={(e) => patchWebhook({ responseBlackboardKey: e.target.value.trim() || undefined })}
                  />
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* 4. 并发、失败升级与默认载荷 */}
      <div className="triggers-section-card">
        <div className="triggers-section-title">{L("并发与无人值守策略", "Concurrency & Unattended Policy")}</div>
        <div className="triggers-form-grid">
          <div className="triggers-form-field">
            <label>{L("并发重入策略", "Concurrency")}</label>
            <CalciteSelect
              value={trigger.concurrencyPolicy ?? "skip"}
              onValueChange={(v) => onPatchTrigger({ ...trigger, concurrencyPolicy: v as TriggerConcurrencyPolicy })}
              ariaLabel={L("并发重入策略", "Concurrency Policy")}
              compact
              options={[
                { value: "skip", label: L("跳过（不重复跑）", "Skip while running") },
                { value: "queue", label: L("排队顺次执行", "Queue sequentially") },
                { value: "parallel", label: L("允许并行", "Allow parallel") },
              ]}
            />
          </div>
          <div className="triggers-form-field">
            <label>{L("失败处置", "On Failure")}</label>
            <CalciteSelect
              value={trigger.onFailure ?? "notify"}
              onValueChange={(v) => onPatchTrigger({ ...trigger, onFailure: v as TriggerFailurePolicy })}
              ariaLabel={L("失败处置", "Failure Policy")}
              compact
              options={[
                { value: "notify", label: L("仅通知记录", "Notify & log") },
                { value: "escalate_assistant", label: L("自动升级 AI 助手诊断", "Escalate to AI Assistant") },
                { value: "none", label: L("静默记录", "Silent log") },
              ]}
            />
          </div>
          <div className="triggers-form-field full">
            <label>{L("运行目标模板（可选）", "Goal Template (optional)")}</label>
            <input
              className="triggers-input"
              value={goalDraft}
              onChange={(e) => setGoalDraft(e.target.value)}
              onBlur={() => onPatchTrigger({ ...trigger, goalTemplate: goalDraft.trim() || undefined })}
              placeholder={L("如：自动处理 {{trigger.name}} · {{trigger.firedAt}}", "e.g. Process {{trigger.name}}")}
            />
          </div>
          <div className="triggers-form-field full">
            <label>{L("默认载荷模板（定时或手动试跑时输出）", "Default Payload Template")}</label>
            <textarea
              className="triggers-textarea"
              value={payloadDraft}
              onChange={(e) => setPayloadDraft(e.target.value)}
              onBlur={() => onPatchTrigger({ ...trigger, payloadTemplate: payloadDraft })}
              placeholder={L("留空将自动注入触发时间与摘要 JSON", "Leave blank for automatic timestamp summary")}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
