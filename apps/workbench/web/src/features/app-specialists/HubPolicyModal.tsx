/**
 * @calcite/workbench —— 应用专员配置与自主安全守门策略弹窗。
 */
import type {
  AppSpecialistBackendKind,
  AppSpecialistChannelPref,
  AppSpecialistProfile,
  AppSpecialistRuntimeSnapshot,
  AppSpecialistSafetyMode,
} from "@calcite/contract";
import { CalciteSelect, type CalciteSelectOption } from "../../components/CalciteUi.tsx";
import { UiIcon } from "../../components/icons/index.tsx";
import type { ModalKind, ProfileDraftState } from "./types.ts";

export interface HubPolicyModalProps {
  L: (zh: string, en: string) => string;
  activeSnap: AppSpecialistRuntimeSnapshot;
  activeDisplayName: string;
  draft: ProfileDraftState;
  setDraft: React.Dispatch<React.SetStateAction<ProfileDraftState | null>>;
  saving: boolean;
  channelOptions: CalciteSelectOption[];
  backendOptions: CalciteSelectOption[];
  safetyModeOptions: CalciteSelectOption[];
  setActiveModal: React.Dispatch<React.SetStateAction<ModalKind>>;
  openOnboardingWizard: (existing?: AppSpecialistProfile | null) => void;
  onPlaceCanvasCard?: (profile: AppSpecialistProfile) => void;
  onOpenVaultManual?: (vaultPath: string) => void;
  handleTogglePause: () => Promise<void>;
  handleDeleteSpecialist: () => Promise<void>;
  handleSaveProfile: () => Promise<void>;
}

export function HubPolicyModal(p: HubPolicyModalProps) {
  const { L, activeSnap, draft, setDraft } = p;

  return (
    <div className="as-modal-backdrop" onClick={() => p.setActiveModal(null)}>
      <div className="as-modal wide" data-testid="as-policy-panel" onClick={(e) => e.stopPropagation()}>
        <div className="as-modal-head">
          <span className="as-modal-title">
            <UiIcon name="shield" size={15} />
            <span>{L(`专员配置与安全守门 · ${p.activeDisplayName}`, `Profile & Safety · ${p.activeDisplayName}`)}</span>
          </span>
          <div className="as-row">
            <button
              type="button"
              className="btn small"
              data-testid="as-re-onboard-btn"
              onClick={() => p.openOnboardingWizard(activeSnap.profile)}
            >
              <UiIcon name="sparkles" size={12} />
              <span>{L("试运行与初始化手册", "Probe & Build Manual")}</span>
            </button>
            {p.onPlaceCanvasCard && (
              <button
                type="button"
                className="btn small"
                data-testid="as-place-canvas-card-btn"
                onClick={() => {
                  p.onPlaceCanvasCard?.(activeSnap.profile);
                  p.setActiveModal(null);
                }}
              >
                <UiIcon name="plus" size={12} />
                <span>{L("放到当前画布", "Place on Canvas")}</span>
              </button>
            )}
            <button
              type="button"
              className="btn small"
              data-testid="as-pause-toggle-btn"
              onClick={() => void p.handleTogglePause()}
            >
              <UiIcon name={activeSnap.state === "paused" ? "play" : "pause"} size={12} />
              <span>{activeSnap.state === "paused" ? L("恢复接单", "Resume") : L("暂停接单", "Pause")}</span>
            </button>
            <button type="button" className="btn small ghost" onClick={() => p.setActiveModal(null)}>
              <UiIcon name="close" size={14} />
            </button>
          </div>
        </div>

        <div className="as-modal-body">
          <div className="as-card">
            <div className="as-row" style={{ justifyContent: "space-between" }}>
              <span className="as-label">{L("启用此专员接单", "Enable Specialist")}</span>
              <input
                type="checkbox"
                data-testid="as-enabled-checkbox"
                checked={draft.enabled}
                onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
              />
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              <div className="as-field">
                <label className="as-label">{L("专员名称", "Display Name")}</label>
                <input
                  className="as-input"
                  value={draft.displayName}
                  onChange={(e) => setDraft({ ...draft, displayName: e.target.value })}
                />
              </div>
              <div className="as-field">
                <label className="as-label">{L("进程 / 窗口匹配提示", "Process / Window Hint")}</label>
                <input
                  className="as-input"
                  value={draft.processHint}
                  onChange={(e) => setDraft({ ...draft, processHint: e.target.value })}
                />
              </div>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              <div className="as-field">
                <label className="as-label">{L("感知通道偏好", "Channel Preference")}</label>
                <CalciteSelect
                  compact
                  testId="as-channel-select"
                  value={draft.preferredChannel}
                  onValueChange={(v) => setDraft({ ...draft, preferredChannel: v as AppSpecialistChannelPref })}
                  options={p.channelOptions}
                />
              </div>
              <div className="as-field">
                <label className="as-label">{L("运行载体后端（联动环境检测）", "Execution Backend")}</label>
                <CalciteSelect
                  compact
                  testId="as-backend-select"
                  value={draft.backend}
                  onValueChange={(v) => setDraft({ ...draft, backend: v as AppSpecialistBackendKind })}
                  options={p.backendOptions}
                />
              </div>
            </div>
          </div>

          <div className="as-card">
            <div className="as-card-title">
              <UiIcon name="shield" size={13} />
              <span>{L("自主安全守门策略", "Autonomous Safety Policy")}</span>
            </div>
            <div className="as-field">
              <label className="as-label">{L("守门模式", "Safety Mode")}</label>
              <CalciteSelect
                compact
                testId="as-safety-mode-select"
                value={draft.safetyMode}
                onValueChange={(v) => setDraft({ ...draft, safetyMode: v as AppSpecialistSafetyMode })}
                options={p.safetyModeOptions}
              />
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              <div className="as-field">
                <label className="as-label">{L("推荐白名单目标（顿号/逗号分隔）", "Allowed Targets")}</label>
                <input
                  className="as-input"
                  data-testid="as-allowed-targets-input"
                  value={draft.allowedTargetsText}
                  onChange={(e) => setDraft({ ...draft, allowedTargetsText: e.target.value })}
                />
              </div>
              <div className="as-field">
                <label className="as-label">{L("高危禁止行为红线", "Forbidden Actions")}</label>
                <input
                  className="as-input"
                  data-testid="as-forbidden-actions-input"
                  value={draft.forbiddenActionsText}
                  onChange={(e) => setDraft({ ...draft, forbiddenActionsText: e.target.value })}
                />
              </div>
            </div>
            <div className="as-field">
              <label className="as-label">{L("专员自然语言行为准则（直接注入专员大脑）", "Specialist Custom Guidance")}</label>
              <textarea
                className="as-textarea"
                style={{ minHeight: 96 }}
                data-testid="as-custom-guidance-input"
                value={draft.customGuidance}
                onChange={(e) => setDraft({ ...draft, customGuidance: e.target.value })}
              />
            </div>
          </div>

          <div className="as-card" data-testid="as-l0-bridge-card">
            <div className="as-card-head">
              <span className="as-card-title">
                <UiIcon name="zap" size={13} />
                <span>{L("L0 合规高速直连通道（零鼠标真并行）", "L0 Compliant Direct Bridge (Zero-Mouse)")}</span>
              </span>
              <label className="as-row" style={{ gap: 6, cursor: "pointer" }}>
                <span className="as-label">{L("启用 L0", "Enable L0")}</span>
                <input
                  type="checkbox"
                  checked={draft.l0Enabled}
                  onChange={(e) => setDraft({ ...draft, l0Enabled: e.target.checked })}
                />
              </label>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              <div className="as-field">
                <label className="as-label">{L("绑定已启用 MCP Server ID（顿号/逗号分隔）", "Bound MCP Server IDs")}</label>
                <input
                  className="as-input"
                  placeholder="figma / gmail / notion / local-bot"
                  value={draft.l0McpServerIdsText}
                  onChange={(e) => setDraft({ ...draft, l0McpServerIdsText: e.target.value })}
                />
              </div>
              <div className="as-field">
                <label className="as-label">{L("白名单 URL Scheme 协议头", "Allowed URL Schemes")}</label>
                <input
                  className="as-input"
                  placeholder="obsidian、vscode、orpheus、weixin"
                  value={draft.l0UrlSchemesText}
                  onChange={(e) => setDraft({ ...draft, l0UrlSchemesText: e.target.value })}
                />
              </div>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              <div className="as-field">
                <label className="as-label">{L("受限同源 HTTP / Webhook 基址（可选）", "Origin-Locked HTTP Base URL")}</label>
                <input
                  className="as-input"
                  placeholder="http://127.0.0.1:27123"
                  value={draft.l0HttpBaseUrl}
                  onChange={(e) => setDraft({ ...draft, l0HttpBaseUrl: e.target.value })}
                />
              </div>
              <div className="as-field">
                <label className="as-label">{L("标准 CLI 命令（可选）", "Standard CLI Command")}</label>
                <input
                  className="as-input"
                  placeholder="code / obsidian / excel-cli"
                  value={draft.l0CliCommand}
                  onChange={(e) => setDraft({ ...draft, l0CliCommand: e.target.value })}
                />
              </div>
            </div>
            <div className="as-field">
              <label className="as-label">{L("L0 协议/COM/用法补充说明（注入专员大脑）", "L0 Usage Notes")}</label>
              <input
                className="as-input"
                placeholder={L("如：优先用 obsidian://open 跳转，或调用绑定 MCP 读写", "e.g. Prefer MCP/URL scheme before GUI")}
                value={draft.l0Notes}
                onChange={(e) => setDraft({ ...draft, l0Notes: e.target.value })}
              />
            </div>
          </div>

          <div className="as-card" data-testid="as-stage-settings-card">
            <div className="as-card-title">
              <UiIcon name="monitor" size={13} />
              <span>{L("虚拟副屏舞台与防打扰参数", "Virtual Display Stage & Anti-Steal")}</span>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              <label className="as-row" style={{ justifyContent: "space-between", cursor: "pointer" }}>
                <span className="as-label">{L("固定画幅与相对坐标肌肉记忆", "Fixed-Geometry Stage")}</span>
                <input
                  type="checkbox"
                  checked={draft.stage.enabled}
                  onChange={(e) => setDraft({ ...draft, stage: { ...draft.stage, enabled: e.target.checked } })}
                />
              </label>
              <label className="as-row" style={{ justifyContent: "space-between", cursor: "pointer" }}>
                <span className="as-label">{L("优先移入虚拟/扩展副屏", "Prefer Virtual Display")}</span>
                <input
                  type="checkbox"
                  checked={draft.stage.preferVirtualDisplay}
                  onChange={(e) => setDraft({ ...draft, stage: { ...draft.stage, preferVirtualDisplay: e.target.checked } })}
                />
              </label>
              <label className="as-row" style={{ justifyContent: "space-between", cursor: "pointer" }}>
                <span className="as-label">{L("未启动时自动拉起进程", "Auto-Launch When Closed")}</span>
                <input
                  type="checkbox"
                  checked={draft.stage.autoLaunch}
                  onChange={(e) => setDraft({ ...draft, stage: { ...draft.stage, autoLaunch: e.target.checked } })}
                />
              </label>
              <label className="as-row" style={{ justifyContent: "space-between", cursor: "pointer" }}>
                <span className="as-label">{L("写完自动还原焦点与鼠标原位", "Restore Focus & Cursor")}</span>
                <input
                  type="checkbox"
                  checked={draft.stage.restoreCursorAndFocus}
                  onChange={(e) => setDraft({ ...draft, stage: { ...draft.stage, restoreCursorAndFocus: e.target.checked } })}
                />
              </label>
            </div>
            <div className="as-field">
              <label className="as-label">{L("自动拉起路径 / UWP AUMID", "Launch Path / AUMID")}</label>
              <input
                className="as-input"
                placeholder="C:\Program Files\Tencent\Weixin\Weixin.exe"
                value={draft.launchTarget}
                onChange={(e) => setDraft({ ...draft, launchTarget: e.target.value })}
              />
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8 }}>
              <div className="as-field">
                <label className="as-label">{L("固定画幅宽 (px)", "Stage Width")}</label>
                <input
                  className="as-input"
                  type="number"
                  min={640}
                  max={3840}
                  value={draft.stage.targetWidth}
                  onChange={(e) =>
                    setDraft({ ...draft, stage: { ...draft.stage, targetWidth: Math.max(640, Number(e.target.value) || 1280) } })
                  }
                />
              </div>
              <div className="as-field">
                <label className="as-label">{L("固定画幅高 (px)", "Stage Height")}</label>
                <input
                  className="as-input"
                  type="number"
                  min={480}
                  max={2160}
                  value={draft.stage.targetHeight}
                  onChange={(e) =>
                    setDraft({ ...draft, stage: { ...draft.stage, targetHeight: Math.max(480, Number(e.target.value) || 800) } })
                  }
                />
              </div>
              <div className="as-field">
                <label className="as-label">{L("空闲礼让 (ms)", "Idle Yield (ms)")}</label>
                <input
                  className="as-input"
                  type="number"
                  min={0}
                  max={10000}
                  step={250}
                  value={draft.stage.idleYieldMs}
                  onChange={(e) =>
                    setDraft({ ...draft, stage: { ...draft.stage, idleYieldMs: Math.max(0, Number(e.target.value) || 0) } })
                  }
                />
              </div>
            </div>
          </div>

          <div className="as-card">
            <div className="as-card-head">
              <span className="as-card-title">
                <UiIcon name="book-open" size={13} />
                <span>{L("关联控制手册（全局知识库）", "Control Manual (Vault)")}</span>
              </span>
              {draft.manualVaultPath && p.onOpenVaultManual && (
                <button
                  type="button"
                  className="btn small"
                  onClick={() => {
                    p.setActiveModal(null);
                    p.onOpenVaultManual?.(draft.manualVaultPath);
                  }}
                >
                  <UiIcon name="book-open" size={12} />
                  <span>{L("打开手册", "Open Manual")}</span>
                </button>
              )}
            </div>
            <input
              className="as-input"
              placeholder="应用控制说明/微信-WeChat4.md"
              value={draft.manualVaultPath}
              onChange={(e) => setDraft({ ...draft, manualVaultPath: e.target.value })}
            />
          </div>
        </div>

        <div className="as-modal-foot">
          <div>
            {!activeSnap.profile.builtin && (
              <button
                type="button"
                className="btn small"
                data-testid="as-delete-specialist-btn"
                onClick={() => void p.handleDeleteSpecialist()}
              >
                <UiIcon name="trash" size={12} />
                <span>{L("删除自定义专员", "Delete Specialist")}</span>
              </button>
            )}
          </div>
          <div className="as-row">
            <button type="button" className="btn small ghost" onClick={() => p.setActiveModal(null)}>
              {L("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="btn small primary"
              data-testid="as-save-profile-btn"
              disabled={p.saving}
              onClick={() => void p.handleSaveProfile()}
            >
              <UiIcon name="save" size={12} />
              <span>{p.saving ? L("保存中…", "Saving…") : L("保存配置", "Save")}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
