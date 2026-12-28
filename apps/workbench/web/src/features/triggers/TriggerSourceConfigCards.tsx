/**
 * U11 · TriggerSourceConfigCards —— 定时调度 / 文件监听 / Webhook 三类触发源配置卡。
 */
import type { Dispatch, SetStateAction } from "react";
import type {
  CronPreviewResult,
  FileWatchEventType,
  MountEntry,
  ScheduleMode,
  WebhookAuthMode,
  WebhookResponseMode,
  WorkspaceTriggerItem,
} from "../../types.ts";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import { CRON_VISUAL_PRESETS } from "../../lib/triggers-tree.ts";
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import { UiIcon } from "../../components/icons.tsx";
import { getTimezoneOptions, type EditorDraft } from "./triggers-draft.ts";

export interface TriggerSourceConfigCardsProps {
  locale: LocaleId;
  isZh: boolean;
  draft: EditorDraft;
  setDraft: Dispatch<SetStateAction<EditorDraft>>;
  selectedItem: WorkspaceTriggerItem | null;
  cronPreview: CronPreviewResult | null;
  mounts: MountEntry[];
  revealedSecret: { secret: string; curl: string } | null;
  busy: boolean;
  toggleWatchEvent: (ev: FileWatchEventType) => void;
  handleSecret: (revealOnly: boolean) => void | Promise<void>;
  copyText: (text: string, label: string) => void | Promise<void>;
}

export function TriggerSourceConfigCards({
  locale,
  isZh,
  draft,
  setDraft,
  selectedItem,
  cronPreview,
  mounts,
  revealedSecret,
  busy,
  toggleWatchEvent,
  handleSecret,
  copyText,
}: TriggerSourceConfigCardsProps) {
  const L = (zh: string, en: string) => pickLocale(locale, zh, en);
  return (
    <>
          {draft.kind === "schedule" && (
            <div className="triggers-section-card">
              <div className="triggers-section-title">{L("2. 定时调度规则", "2. Schedule Rule")}</div>
              <div className="triggers-form-grid">
                <div className="triggers-form-field">
                  <label>{L("定时方式", "Mode")}</label>
                  <CalciteSelect
                    value={draft.scheduleMode}
                    onValueChange={(v) => setDraft((prev) => ({ ...prev, scheduleMode: v as "cron" | "interval" | "once" }))}
                    ariaLabel={L("定时方式", "Schedule Mode")}
                    testId="hub-schedule-mode-select"
                    compact
                    options={[
                      { value: "cron", label: L("Cron 表达式", "Cron Expression") },
                      { value: "interval", label: L("固定间隔（秒）", "Fixed Interval") },
                      { value: "once", label: L("一次性定时", "One-shot") },
                    ]}
                  />
                </div>
                <div className="triggers-form-field">
                  <label>{L("时区", "Timezone")}</label>
                  <CalciteSelect
                    value={draft.timezone}
                    onValueChange={(v) => setDraft((prev) => ({ ...prev, timezone: v }))}
                    ariaLabel={L("时区", "Timezone")}
                    compact
                    options={getTimezoneOptions(locale)}
                  />
                </div>
              </div>

              {draft.scheduleMode === "cron" && (
                <>
                  <div className="triggers-preset-row">
                    {CRON_VISUAL_PRESETS.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        className={`triggers-preset-chip ${draft.cron.trim() === p.cron ? "active" : ""}`}
                        onClick={() => setDraft((prev) => ({ ...prev, cron: p.cron }))}
                      >
                        {isZh ? p.labelZh : p.labelEn}
                      </button>
                    ))}
                  </div>
                  <div className="triggers-form-field">
                    <label>{L("5 段 Cron（分 时 日 月 周）", "5-Field Cron")}</label>
                    <input
                      className="triggers-input mono"
                      data-testid="hub-cron-input"
                      value={draft.cron}
                      onChange={(e) => setDraft((prev) => ({ ...prev, cron: e.target.value }))}
                    />
                  </div>
                </>
              )}

              {draft.scheduleMode === "interval" && (
                <div className="triggers-form-field">
                  <label>{L("固定间隔秒数（≥ 10）", "Interval (seconds ≥ 10)")}</label>
                  <input
                    type="number"
                    min={10}
                    max={31536000}
                    className="triggers-input mono"
                    value={draft.intervalSec}
                    onChange={(e) => setDraft((prev) => ({ ...prev, intervalSec: Math.max(10, Number(e.target.value) || 60) }))}
                  />
                </div>
              )}

              {draft.scheduleMode === "once" && (
                <div className="triggers-form-field">
                  <label>{L("触发时间（ISO-8601）", "Fire Timestamp (ISO-8601)")}</label>
                  <input
                    className="triggers-input mono"
                    value={draft.onceAtIso}
                    onChange={(e) => setDraft((prev) => ({ ...prev, onceAtIso: e.target.value }))}
                  />
                </div>
              )}

              <div className="triggers-form-field">
                <label>{L("休眠 / 离线错过补偿策略（Misfire）", "Sleep / Offline Misfire Policy")}</label>
                <CalciteSelect
                  value={draft.misfirePolicy}
                  onValueChange={(v) => setDraft((prev) => ({ ...prev, misfirePolicy: v as "skip" | "run_once" | "catch_up_latest" }))}
                  ariaLabel={L("错过补偿策略", "Misfire Policy")}
                  compact
                  options={[
                    { value: "skip", label: L("跳过过期窗口（默认，避免唤醒风暴）", "Skip missed runs (safe default)") },
                    { value: "run_once", label: L("24 小时内补跑一次", "Run once within 24h grace window") },
                    { value: "catch_up_latest", label: L("仅追赶最新一次", "Catch up latest only") },
                  ]}
                />
              </div>

              {cronPreview && (
                <div
                  className={`triggers-cron-preview ${cronPreview.valid ? "" : "is-invalid"}`}
                  data-testid="hub-cron-preview"
                >
                  <div>
                    {cronPreview.valid
                      ? `${isZh ? cronPreview.descriptionZh : cronPreview.descriptionEn} · ${cronPreview.timezone}`
                      : cronPreview.error}
                  </div>
                  {cronPreview.valid && cronPreview.nextRuns.length > 0 && (
                    <div className="triggers-preview-times">
                      {cronPreview.nextRuns.map((ts) => (
                        <span key={ts} className="triggers-preview-badge">
                          {new Date(ts).toLocaleString(isZh ? "zh-CN" : "en-US")}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {draft.kind === "file_watch" && (
            <div className="triggers-section-card">
              <div className="triggers-section-title">{L("2. 文件系统监听规则", "2. File Watch Rule")}</div>
              <div className="triggers-form-grid">
                <div className="triggers-form-field">
                  <label>{L("监听根", "Watch Root")}</label>
                  <CalciteSelect
                    value={draft.watchRoot}
                    onValueChange={(v) => setDraft((prev) => ({ ...prev, watchRoot: v as "workspace" | "mount" }))}
                    ariaLabel={L("监听根", "Watch Root")}
                    compact
                    options={[
                      { value: "workspace", label: L("当前工作区", "Workspace") },
                      { value: "mount", label: L("外部挂载目录 (@mount)", "Mounted Directory") },
                    ]}
                  />
                </div>
                {draft.watchRoot === "mount" && (
                  <div className="triggers-form-field">
                    <label>{L("挂载目录", "Mount Alias")}</label>
                    <CalciteSelect
                      value={draft.mountAlias}
                      onValueChange={(v) => setDraft((prev) => ({ ...prev, mountAlias: v }))}
                      ariaLabel={L("挂载目录", "Mount Alias")}
                      compact
                      options={
                        mounts.length > 0
                          ? mounts.map((m) => ({ value: m.alias, label: `${m.label} (@${m.alias})` }))
                          : [{ value: "", label: L("尚无挂载目录", "No mounts") }]
                      }
                    />
                  </div>
                )}
                <div className="triggers-form-field full">
                  <label>{L("相对子目录（可选）", "Subpath (optional)")}</label>
                  <input
                    className="triggers-input mono"
                    value={draft.subpath}
                    onChange={(e) => setDraft((prev) => ({ ...prev, subpath: e.target.value }))}
                    placeholder="docs/inbox"
                  />
                </div>
                <div className="triggers-form-field">
                  <label>{L("包含 Glob", "Include Globs")}</label>
                  <input
                    className="triggers-input mono"
                    value={draft.includeGlobs}
                    onChange={(e) => setDraft((prev) => ({ ...prev, includeGlobs: e.target.value }))}
                  />
                </div>
                <div className="triggers-form-field">
                  <label>{L("额外排除 Glob", "Exclude Globs")}</label>
                  <input
                    className="triggers-input mono"
                    value={draft.excludeGlobs}
                    onChange={(e) => setDraft((prev) => ({ ...prev, excludeGlobs: e.target.value }))}
                  />
                </div>
                <div className="triggers-form-field full">
                  <label>{L("变更事件", "Events")}</label>
                  <div className="triggers-event-checks">
                    {(["create", "modify", "delete"] as const).map((ev) => (
                      <label key={ev} className="triggers-check-label">
                        <input
                          type="checkbox"
                          checked={draft.watchEvents.includes(ev)}
                          onChange={() => toggleWatchEvent(ev)}
                        />
                        <span>
                          {ev === "create" ? L("新建", "Create") : ev === "modify" ? L("修改", "Modify") : L("删除", "Delete")}
                        </span>
                      </label>
                    ))}
                  </div>
                </div>
                <div className="triggers-form-field">
                  <label>{L("防抖窗口 (ms)", "Debounce (ms)")}</label>
                  <input
                    type="number"
                    min={200}
                    max={60000}
                    className="triggers-input mono"
                    value={draft.debounceMs}
                    onChange={(e) => setDraft((prev) => ({ ...prev, debounceMs: Math.max(200, Number(e.target.value) || 1200) }))}
                  />
                </div>
                <div className="triggers-form-field">
                  <label>{L("冷却防环 (ms)", "Cooldown (ms)")}</label>
                  <input
                    type="number"
                    min={0}
                    max={300000}
                    className="triggers-input mono"
                    value={draft.cooldownMs}
                    onChange={(e) => setDraft((prev) => ({ ...prev, cooldownMs: Math.max(0, Number(e.target.value) || 0) }))}
                  />
                </div>
              </div>
            </div>
          )}

          {draft.kind === "webhook" && (
            <div className="triggers-section-card">
              <div className="triggers-section-title">{L("2. 本地 HTTP Webhook 鉴权与限流", "2. Local HTTP Webhook")}</div>
              {draft.mode === "edit" && selectedItem?.runtime.webhookUrl && (
                <div className="triggers-webhook-box">
                  <div className="triggers-webhook-line">
                    <span className="triggers-webhook-url" data-testid="hub-webhook-url">
                      {selectedItem.runtime.webhookUrl}
                    </span>
                    <button
                      type="button"
                      className="btn small ghost"
                      onClick={() => void copyText(selectedItem.runtime.webhookUrl!, "URL")}
                    >
                      <UiIcon name="copy" size={12} /> {L("复制 URL", "Copy URL")}
                    </button>
                  </div>
                  <div className="triggers-webhook-line">
                    <UiIcon name="key" size={12} />
                    <span
                      className="triggers-webhook-url"
                      title={revealedSecret ? revealedSecret.secret : (selectedItem.runtime.webhookSecretMasked ?? "cal_wh_••••")}
                    >
                      {revealedSecret ? revealedSecret.secret : (selectedItem.runtime.webhookSecretMasked ?? "cal_wh_••••")}
                    </span>
                    <button type="button" className="btn small ghost" disabled={busy} onClick={() => void handleSecret(true)}>
                      {L("查看密钥", "Reveal")}
                    </button>
                    <button
                      type="button"
                      className="btn small ghost"
                      data-testid="hub-rotate-secret-btn"
                      disabled={busy}
                      onClick={() => void handleSecret(false)}
                    >
                      {L("轮换密钥", "Rotate")}
                    </button>
                  </div>
                  {revealedSecret && (
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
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
                        <UiIcon name="copy" size={11} /> {L("复制 cURL 示例", "Copy cURL")}
                      </button>
                    </div>
                  )}
                </div>
              )}
              <div className="triggers-form-grid">
                <div className="triggers-form-field">
                  <label>{L("鉴权方式（强制）", "Auth Mode (Required)")}</label>
                  <CalciteSelect
                    value={draft.authMode}
                    onValueChange={(v) => setDraft((prev) => ({ ...prev, authMode: v as WebhookAuthMode }))}
                    ariaLabel={L("鉴权方式", "Auth Mode")}
                    compact
                    options={[
                      { value: "bearer", label: "Authorization: Bearer <secret>" },
                      { value: "header_token", label: "Header Token (x-calcite-token)" },
                      { value: "hmac_sha256", label: "HMAC-SHA256 (x-calcite-signature)" },
                    ]}
                  />
                </div>
                <div className="triggers-form-field">
                  <label>{L("每分钟限流次数", "Rate Limit (/min)")}</label>
                  <input
                    type="number"
                    min={1}
                    max={300}
                    className="triggers-input mono"
                    value={draft.rateLimitPerMin}
                    onChange={(e) =>
                      setDraft((prev) => ({ ...prev, rateLimitPerMin: Math.max(1, Math.min(300, Number(e.target.value) || 30)) }))
                    }
                  />
                </div>
                <div className="triggers-form-field">
                  <label>{L("HTTP 响应模式", "HTTP Response Mode")}</label>
                  <CalciteSelect
                    value={draft.responseMode}
                    onValueChange={(v) => setDraft((prev) => ({ ...prev, responseMode: v as WebhookResponseMode }))}
                    ariaLabel={L("HTTP 响应模式", "HTTP Response Mode")}
                    compact
                    options={[
                      { value: "async_202", label: L("异步确认 (202)", "Async Accepted (202)") },
                      { value: "sync_json", label: L("同步回包 (200 JSON)", "Sync JSON Response (200)") },
                      { value: "sse_stream", label: L("SSE 实时流 (打字机)", "SSE Live Stream") },
                    ]}
                  />
                </div>
                {draft.responseMode !== "async_202" && (
                  <>
                    <div className="triggers-form-field">
                      <label>{L("同步/流式超时 (ms)", "Sync / Stream Timeout (ms)")}</label>
                      <input
                        type="number"
                        min={1000}
                        max={300000}
                        className="triggers-input mono"
                        value={draft.syncTimeoutMs}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            syncTimeoutMs: Math.max(1000, Math.min(300000, Number(e.target.value) || 60000)),
                          }))
                        }
                      />
                    </div>
                    <div className="triggers-form-field">
                      <label>{L("回包节点 UID（可选）", "Response Node UID (optional)")}</label>
                      <input
                        type="text"
                        className="triggers-input mono"
                        placeholder={L("留空则取末节点输出", "Leave blank for last node output")}
                        value={draft.responseNodeUid}
                        onChange={(e) => setDraft((prev) => ({ ...prev, responseNodeUid: e.target.value }))}
                      />
                    </div>
                    <div className="triggers-form-field">
                      <label>{L("回包黑板键（可选）", "Response Blackboard Key (optional)")}</label>
                      <input
                        type="text"
                        className="triggers-input mono"
                        placeholder={L("如 chat_reply", "e.g. chat_reply")}
                        value={draft.responseBlackboardKey}
                        onChange={(e) => setDraft((prev) => ({ ...prev, responseBlackboardKey: e.target.value }))}
                      />
                    </div>
                  </>
                )}
              </div>
            </div>
          )}

    </>
  );
}
