/**
 * @calcite/workbench —— 设置 → 内置组件 → 电脑操控主卡片与浏览器诊断子卡片。
 */
import type { DesktopControlSettings, DesktopControlStatus } from "../../types.ts";
import { UiIcon } from "../../components/icons.tsx";
import type { BuiltinComponentsPrefsSnapshot } from "../../lib/builtin-components-prefs.ts";

export interface DesktopMainContentProps {
  L: (zh: string, en: string) => string;
  desktopDraft: DesktopControlSettings;
  setDesktopDraft: React.Dispatch<React.SetStateAction<DesktopControlSettings>>;
  desktopStatus: DesktopControlStatus | null;
  desktopBusy: boolean;
  saveDesktopGuardrails: (patch: Partial<DesktopControlSettings>, toastText?: string) => Promise<void>;
  triggerDesktopEstop: () => Promise<void>;
  resetDesktopEstop: () => Promise<void>;
}

export function DesktopMainContent(p: DesktopMainContentProps) {
  const { L, desktopDraft, desktopStatus, desktopBusy } = p;
  return (
    <>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <UiIcon name="monitor" size={16} />
          <span className="eyebrow" style={{ margin: 0 }}>{L("内置电脑操控 · 安全总开关与护栏", "Desktop Control · Master Switch & Guardrails")}</span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          {desktopStatus?.emergencyStopped && (
            <span className="tag" style={{ color: "var(--danger)", borderColor: "var(--danger)" }}>
              {L("已急停熔断", "Emergency Stopped")}
            </span>
          )}
          <span className={`tag ${desktopDraft.enabled ? "green" : ""}`}>
            {desktopDraft.enabled ? L("已启用", "Enabled") : L("默认关闭", "Disabled")}
          </span>
        </div>
      </div>

      <label className="check-row" style={{ alignItems: "flex-start" }}>
        <input
          type="checkbox"
          data-testid="comp-desktop-enabled-toggle"
          disabled={desktopBusy}
          checked={desktopDraft.enabled}
          onChange={(e) => {
            const next = e.target.checked;
            void p.saveDesktopGuardrails(
              { enabled: next },
              next ? L("已启用内置电脑操控（已同步 Daemon）", "Desktop control enabled") : L("已关闭内置电脑操控", "Desktop control disabled"),
            );
          }}
        />
        <span>
          <strong>{L("启用内置电脑操控（与「工具与 MCP」护栏实时联动）", "Enable Desktop Control (Synced with Tools & MCP)")}</strong>
          <div className="hint" style={{ marginTop: 2 }}>
            {L(
              "出于安全原则默认关闭；开启后工作流节点可调用窗口检查、键鼠操作与桌面截屏工具。",
              "Disabled by default for safety. Enables window inspection, UIA queries, and controlled desktop actions.",
            )}
          </div>
        </span>
      </label>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 140px", gap: 10 }}>
        <div className="field" style={{ margin: 0 }}>
          <label>{L("默认窗口作用域锁（留空不限，支持标题/进程关键字）", "Default Window Scope Lock (title/process keyword)")}</label>
          <input
            type="text"
            data-testid="comp-desktop-window-scope"
            value={desktopDraft.defaultWindowScope ?? ""}
            placeholder={L("例如：Chrome, Notepad, Excel", "e.g. Chrome, Notepad, Excel")}
            onChange={(e) => p.setDesktopDraft((prev) => ({ ...prev, defaultWindowScope: e.target.value }))}
          />
        </div>
        <div className="field" style={{ margin: 0 }}>
          <label>{L("单次步数上限", "Max Steps / Run")}</label>
          <input
            type="number"
            min={1}
            max={200}
            data-testid="comp-desktop-max-steps"
            value={desktopDraft.defaultMaxSteps}
            onChange={(e) =>
              p.setDesktopDraft((prev) => ({
                ...prev,
                defaultMaxSteps: Math.max(1, Math.min(200, Number(e.target.value) || 30)),
              }))
            }
          />
        </div>
      </div>

      <label className="check-row">
        <input
          type="checkbox"
          data-testid="comp-desktop-capture-every"
          checked={desktopDraft.captureEveryStep}
          onChange={(e) => p.setDesktopDraft((prev) => ({ ...prev, captureEveryStep: e.target.checked }))}
        />
        <span>{L("每步操作自动截屏留痕，便于回放与事后审计", "Capture screenshot on every desktop step for audit trail")}</span>
      </label>

      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
        <button
          type="button"
          className="btn small primary"
          data-testid="comp-desktop-save-guardrails"
          disabled={desktopBusy}
          onClick={() =>
            void p.saveDesktopGuardrails(
              {
                defaultWindowScope: desktopDraft.defaultWindowScope?.trim() ?? "",
                defaultMaxSteps: desktopDraft.defaultMaxSteps,
                captureEveryStep: desktopDraft.captureEveryStep,
              },
              L("已保存电脑操控护栏配置", "Desktop guardrails saved"),
            )
          }
        >
          {L("保存护栏配置", "Save Guardrails")}
        </button>

        <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          {desktopStatus?.emergencyStopped ? (
            <button
              type="button"
              className="btn small"
              data-testid="comp-desktop-reset-estop"
              disabled={desktopBusy}
              onClick={() => void p.resetDesktopEstop()}
            >
              <UiIcon name="refresh" size={12} /> {L("解除急停", "Resume Control")}
            </button>
          ) : (
            <button
              type="button"
              className="btn small"
              data-testid="comp-desktop-estop"
              disabled={desktopBusy}
              onClick={() => void p.triggerDesktopEstop()}
              style={{ color: "var(--danger)", borderColor: "color-mix(in srgb, var(--danger) 45%, var(--border))" }}
            >
              <UiIcon name="alert" size={12} /> {L("立即急停熔断", "Emergency Stop")}
            </button>
          )}
        </div>
      </div>

      <div className="hint">
        {L("全局物理急停热键：", "Global Emergency Stop Shortcut: ")}
        <span className="mono">{desktopStatus?.killSwitchHint || desktopDraft.killSwitchHint || "Ctrl+Shift+Alt+X"}</span>
      </div>
    </>
  );
}

export function BrowserMainContent(p: {
  L: (zh: string, en: string) => string;
  prefs: BuiltinComponentsPrefsSnapshot;
  updatePrefs: (updater: (prev: BuiltinComponentsPrefsSnapshot) => BuiltinComponentsPrefsSnapshot) => void;
  clearingCookies: boolean;
  handleClearBrowserCookies: () => void;
  onNotify: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
  cookiePolicySelect: React.ReactNode;
}) {
  const { L, prefs, updatePrefs } = p;
  return (
    <>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <UiIcon name="browser" size={16} />
          <span className="eyebrow" style={{ margin: 0 }}>{L("内置浏览器 · 总控与全局 Cookies 政策", "Built-in Browser · Master & Global Cookie Policy")}</span>
        </div>
        <span className={`tag ${prefs.browser.enabled ? "green" : ""}`}>
          {prefs.browser.enabled ? L("组件运行中", "Enabled") : L("已停用", "Disabled")}
        </span>
      </div>

      <label className="check-row" style={{ alignItems: "flex-start" }}>
        <input
          type="checkbox"
          data-testid="comp-browser-enabled-toggle"
          checked={prefs.browser.enabled}
          onChange={(e) => {
            const enabled = e.target.checked;
            updatePrefs((prev) => ({ ...prev, browser: { ...prev.browser, enabled } }));
            p.onNotify(
              enabled ? L("已启用内置浏览器", "Built-in browser enabled") : L("已停用内置浏览器（顶栏入口已隐藏）", "Built-in browser disabled"),
              "info",
            );
          }}
        />
        <span>
          <strong>{L("启用内置浏览器组件", "Enable Built-in Browser")}</strong>
          <div className="hint" style={{ marginTop: 2 }}>
            {L(
              "关闭后将隐藏顶栏「浏览器」入口，避免网页停靠栏占用资源；随时可在此处重新开启。",
              "Hides the topbar Browser button and suspends the embedded webview dock until re-enabled.",
            )}
          </div>
        </span>
      </label>

      {p.cookiePolicySelect}

      <label className="check-row" style={{ alignItems: "flex-start" }}>
        <input
          type="checkbox"
          data-testid="comp-browser-block-3p"
          disabled={!prefs.browser.enabled}
          checked={prefs.browser.blockThirdPartyCookies}
          onChange={(e) =>
            updatePrefs((prev) => ({
              ...prev,
              browser: { ...prev.browser, blockThirdPartyCookies: e.target.checked },
            }))
          }
        />
        <span>
          <strong>{L("尽量隔离第三方追踪 Cookies", "Isolate third-party tracking cookies")}</strong>
          <div className="hint" style={{ marginTop: 2 }}>
            {L("降低跨站追踪风险；若部分单点登录（SSO）页面受影响，可临时取消勾选。", "Reduces cross-site tracking; uncheck if SSO login flows require third-party cookies.")}
          </div>
        </span>
      </label>

      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          flexWrap: "wrap",
          padding: "10px 12px",
          borderRadius: 10,
          border: "1px solid var(--border)",
          background: "var(--surface-2)",
        }}
      >
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 12.5, fontWeight: 600, color: "var(--text-1)" }}>
            {L("清空内置浏览器 Cookies、缓存与本地存储", "Clear Cookies, Cache & Site Storage")}
          </div>
          <div className="hint">
            {L("立即清理全部桌面浏览器分区并重建全新会话实例。", "Immediately wipes all browser partitions and recreates a clean session.")}
          </div>
        </div>
        <button
          type="button"
          className="btn small"
          data-testid="comp-browser-clear-cookies-btn"
          disabled={p.clearingCookies}
          onClick={p.handleClearBrowserCookies}
          style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
        >
          <UiIcon name="trash" size={13} />
          {p.clearingCookies ? L("清除中…", "Clearing…") : L("一键清除 Cookies", "Clear Cookies")}
        </button>
      </div>
    </>
  );
}
