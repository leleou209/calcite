/**
 * U08 · DesktopGuardrailsPane —— 电脑控制（CUA）安全护栏卡片。
 */
import type { Dispatch, SetStateAction } from "react";
import type { DesktopControlSettings, DesktopControlStatus } from "../../types.ts";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import { UiIcon } from "../../components/icons.tsx";

export interface DesktopGuardrailsPaneProps {
  locale: LocaleId;
  desktopDraft: DesktopControlSettings;
  desktopStatus: DesktopControlStatus | null;
  desktopBusy: boolean;
  setDesktopDraft: Dispatch<SetStateAction<DesktopControlSettings>>;
  saveDesktopSettings: (patch: Partial<DesktopControlSettings>, toastText?: string) => void | Promise<void>;
  triggerEmergencyStop: () => void | Promise<void>;
  resetEmergencyStop: () => void | Promise<void>;
}

export function DesktopGuardrailsPane({
  locale,
  desktopDraft,
  desktopStatus,
  desktopBusy,
  setDesktopDraft,
  saveDesktopSettings,
  triggerEmergencyStop,
  resetEmergencyStop,
}: DesktopGuardrailsPaneProps) {
  return (
      <section
        className="paper-panel"
        data-testid="desktop-guardrails-card"
        style={{
          display: "grid",
          gap: 10,
          borderTop: `2px solid ${desktopDraft.enabled ? "var(--danger, var(--red))" : "var(--border-strong, var(--line))"}`,
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 10, flexWrap: "wrap" }}>
          <div style={{ display: "grid", gap: 3 }}>
            <span className="eyebrow">
              {pickLocale(locale, "DESKTOP CONTROL GUARDRAILS · 内置电脑控制安全护栏", "DESKTOP CONTROL GUARDRAILS")}
            </span>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <strong style={{ fontSize: 13.5, color: "var(--text-1)" }}>
                {pickLocale(locale, "本机桌面操控总开关（默认关闭）", "Local Desktop Control Master Switch (Off by Default)")}
              </strong>
              <span
                className="badge"
                style={{
                  fontSize: 10,
                  background: desktopDraft.enabled
                    ? "color-mix(in srgb, var(--red) 15%, var(--surface-2))"
                    : "var(--surface-2)",
                  color: desktopDraft.enabled
                    ? "color-mix(in srgb, var(--red) 45%, var(--text-1))"
                    : "var(--text-2)",
                  borderColor: desktopDraft.enabled
                    ? "color-mix(in srgb, var(--red) 45%, var(--border))"
                    : "var(--border)",
                }}
              >
                {desktopDraft.enabled
                  ? pickLocale(locale, "已开启 · 高权限", "Enabled · Elevated")
                  : pickLocale(locale, "已关闭 · 安全锁定", "Disabled · Locked")}
              </span>
              {desktopStatus?.emergencyStopped && (
                <span
                  className="badge danger"
                  data-testid="desktop-emergency-stopped-badge"
                  role="status"
                  style={{
                    fontSize: 10,
                    fontWeight: 700,
                    padding: "2px 8px",
                    borderRadius: 999,
                    background: "color-mix(in srgb, var(--danger, var(--red)) 18%, var(--surface-2))",
                    color: "color-mix(in srgb, var(--danger, var(--red)) 72%, var(--text-1))",
                    border: "1px solid color-mix(in srgb, var(--danger, var(--red)) 52%, var(--border))",
                    whiteSpace: "nowrap",
                  }}
                >
                  {pickLocale(locale, "已急停 · 已拦截全部键鼠", "Emergency Stopped")}
                </span>
              )}
            </div>
            <p style={{ margin: 0, fontSize: 11.5, color: "var(--text-2)", lineHeight: 1.45 }}>
              <UiIcon name="alert" size={11} />{" "}
              {pickLocale(
                locale,
                "高风险能力：开启后，仅当具体 AI 节点显式授权 ",
                "High-risk capability: when enabled, only AI nodes explicitly granted ",
              )}
              <span className="mono">desktop_*</span>
              {pickLocale(
                locale,
                " 工具时才可执行本机鼠标/键盘自动化操控。强烈建议配置窗口作用域锁并开启每步截屏留痕。",
                " tools may automate mouse/keyboard actions. Configuring a window scope lock and per-step screenshots is strongly recommended.",
              )}
            </p>
          </div>
          <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
            <button
              type="button"
              role="switch"
              aria-checked={desktopDraft.enabled}
              data-testid="desktop-enable-toggle"
              className={`btn small ${desktopDraft.enabled ? "primary" : ""}`}
              disabled={desktopBusy}
              onClick={() =>
                void saveDesktopSettings(
                  { enabled: !desktopDraft.enabled },
                  !desktopDraft.enabled
                    ? pickLocale(locale, "已开启内置电脑控制总开关（请留意窗口作用域护栏）", "Desktop control master switch enabled (verify window scope guardrails)")
                    : pickLocale(locale, "已关闭内置电脑控制总开关", "Desktop control master switch disabled"),
                )
              }
            >
              {desktopDraft.enabled
                ? pickLocale(locale, "已启用 · 点击关闭", "Enabled · Click to Disable")
                : pickLocale(locale, "点击启用总开关", "Enable Master Switch")}
            </button>
            {desktopStatus?.emergencyStopped ? (
              <button
                type="button"
                className="btn small"
                data-testid="desktop-reset-stop-btn"
                disabled={desktopBusy}
                onClick={() => void resetEmergencyStop()}
                style={{
                  background: "color-mix(in srgb, var(--ok, var(--green)) 16%, var(--surface-2))",
                  borderColor: "color-mix(in srgb, var(--ok, var(--green)) 48%, var(--border))",
                  color: "color-mix(in srgb, var(--ok, var(--green)) 48%, var(--text-1))",
                  fontWeight: 700,
                }}
              >
                {pickLocale(locale, "恢复桌面操控", "Resume Desktop Control")}
              </button>
            ) : (
              <button
                type="button"
                className="btn small"
                data-testid="desktop-emergency-stop-btn"
                disabled={desktopBusy}
                onClick={() => void triggerEmergencyStop()}
                style={{
                  background: "color-mix(in srgb, var(--red) 16%, var(--surface-2))",
                  borderColor: "color-mix(in srgb, var(--red) 48%, var(--border))",
                  color: "color-mix(in srgb, var(--red) 45%, var(--text-1))",
                  fontWeight: 700,
                }}
              >
                <UiIcon name="x-circle" size={11} /> {pickLocale(locale, "立即急停", "Emergency Stop")}
              </button>
            )}
          </div>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "minmax(200px, 1fr) 150px", gap: 8, alignItems: "end" }}>
          <label style={{ display: "grid", gap: 4, fontSize: 11.5, color: "var(--text-1)" }}>
            {pickLocale(locale, "默认窗口作用域锁（进程名或标题关键词，用 | 分隔）", "Default Window Scope Lock (process/title keywords, | separated)")}
            <input
              className="input"
              data-testid="desktop-window-scope"
              value={desktopDraft.defaultWindowScope ?? ""}
              placeholder={pickLocale(locale, "例如：微信|Excel|记事本", "e.g. WeChat|Excel|Notepad")}
              onChange={(e) => setDesktopDraft((prev) => ({ ...prev, defaultWindowScope: e.target.value }))}
              onBlur={() =>
                void saveDesktopSettings({
                  defaultWindowScope: (desktopDraft.defaultWindowScope ?? "").trim(),
                })
              }
            />
          </label>
          <label style={{ display: "grid", gap: 4, fontSize: 11.5, color: "var(--text-1)" }}>
            {pickLocale(locale, "单次运行最大步数", "Max Steps per Run")}
            <input
              className="input"
              type="number"
              min={1}
              max={500}
              data-testid="desktop-max-steps"
              value={desktopDraft.defaultMaxSteps}
              onChange={(e) => {
                const parsed = Number(e.target.value);
                setDesktopDraft((prev) => ({
                  ...prev,
                  defaultMaxSteps: Number.isFinite(parsed) ? Math.max(1, Math.min(500, Math.round(parsed))) : 30,
                }));
              }}
              onBlur={() =>
                void saveDesktopSettings({
                  defaultMaxSteps: desktopDraft.defaultMaxSteps,
                })
              }
            />
          </label>
        </div>

        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11.5, color: "var(--text-1)", cursor: "pointer" }}>
            <input
              type="checkbox"
              data-testid="desktop-capture-every-step"
              checked={desktopDraft.captureEveryStep}
              disabled={desktopBusy}
              onChange={(e) =>
                void saveDesktopSettings(
                  { captureEveryStep: e.target.checked },
                  e.target.checked
                    ? pickLocale(locale, "已开启每步自动截屏留痕", "Enabled per-step screenshot capture")
                    : pickLocale(locale, "已关闭每步自动截屏留痕", "Disabled per-step screenshot capture"),
                )
              }
            />
            {pickLocale(locale, "每步自动截屏留痕（便于运行审计与问题回溯）", "Capture screenshot on every step (audit trail)")}
          </label>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span
              className="mono"
              style={{
                fontSize: 10.5,
                color: "var(--text-2)",
                padding: "3px 8px",
                borderRadius: 6,
                background: "var(--surface-2)",
                border: "1px solid var(--border)",
              }}
            >
              {pickLocale(locale, "急停热键：", "Kill Switch: ")}
              {pickLocale(
                locale,
                desktopDraft.killSwitchHint || "Ctrl+Shift+Alt+X 或屏幕左上角 (0,0)",
                "Ctrl+Shift+Alt+X or move cursor to top-left corner (0,0)",
              )}
            </span>
            <button
              type="button"
              className="btn tiny primary"
              data-testid="desktop-save-guardrails-btn"
              disabled={desktopBusy}
              onClick={() =>
                void saveDesktopSettings(
                  {
                    enabled: desktopDraft.enabled,
                    defaultWindowScope: (desktopDraft.defaultWindowScope ?? "").trim(),
                    defaultMaxSteps: desktopDraft.defaultMaxSteps,
                    captureEveryStep: desktopDraft.captureEveryStep,
                  },
                  pickLocale(locale, "已保存电脑控制安全护栏设置", "Desktop control guardrails saved"),
                )
              }
            >
              {desktopBusy
                ? pickLocale(locale, "保存中…", "Saving…")
                : pickLocale(locale, "保存护栏", "Save Guardrails")}
            </button>
          </div>
        </div>
      </section>
  )
}
