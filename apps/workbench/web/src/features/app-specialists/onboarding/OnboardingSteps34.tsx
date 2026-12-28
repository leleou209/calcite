/**
 * @calcite/workbench —— 应用控制专员建档向导 Step 3（AI 遍历建手册）与 Step 4（确认建档上线）。
 */
import type {
  AppSpecialistBootstrapManualResult,
  AppSpecialistChannelPref,
  AppSpecialistProfile,
} from "@calcite/contract";
import { CalciteSelect, type CalciteSelectOption } from "../../../components/CalciteUi.tsx";
import { UiIcon } from "../../../components/icons/index.tsx";
import type { WizardStep } from "./helpers.ts";

export interface OnboardingStep3Props {
  L: (zh: string, en: string) => string;
  bootstrapping: boolean;
  allowSafeExplore: boolean;
  setAllowSafeExplore: (v: boolean) => void;
  manualRes: AppSpecialistBootstrapManualResult | null;
  onOpenVaultManual?: (vaultPath: string) => void;
  handleRunBootstrapManual: () => Promise<void>;
  setStep: (s: WizardStep) => void;
}

export function OnboardingStep3(p: OnboardingStep3Props) {
  const { L, manualRes } = p;
  return (
    <>
      <div className="as-modal-body">
        <div className="as-card">
          <div className="as-card-head">
            <span className="as-card-title">
              <UiIcon name="book-open" size={13} />
              <span>{L("AI 初始化遍历功能 · 沉淀肌肉记忆与控制手册", "AI Exploration & Control Manual Synthesis")}</span>
            </span>
            <button
              type="button"
              className="btn small primary"
              data-testid="as-ob-run-bootstrap-btn"
              disabled={p.bootstrapping}
              onClick={() => void p.handleRunBootstrapManual()}
            >
              <UiIcon name="sparkles" size={12} />
              <span>{p.bootstrapping ? L("AI 遍历测绘中…", "AI Exploring…") : L("重新遍历并生成手册", "Re-Run AI Exploration")}</span>
            </button>
          </div>

          <label className="as-row" style={{ cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={p.allowSafeExplore}
              onChange={(e) => p.setAllowSafeExplore(e.target.checked)}
            />
            <span className="as-label">
              {L(
                "允许 AI 安全点击左侧/顶部一级导航标签页遍历功能（最多 4 次，严格禁止发送/删除/支付等写副作用）",
                "Allow AI safe read-only top-level navigation clicks (max 4, strictly no side effects)",
              )}
            </span>
          </label>

          {p.bootstrapping && (
            <div className="hint" style={{ fontSize: 12 }}>
              {L(
                "AI 正在观察 1:1 高清界面、测绘核心控件归一化相对坐标 (rx, ry)、梳理应用功能表与安全红线，并写入全局知识库…",
                "AI is inspecting the 1:1 HD screen, mapping normalized relative coords (rx, ry), and writing the control manual to Vault...",
              )}
            </div>
          )}

          {manualRes && (
            <>
              <div className="as-row" style={{ justifyContent: "space-between" }}>
                <div className="as-row">
                  <span className={`as-pill ${manualRes.usedAi ? "tone-ok" : "tone-warn"}`}>
                    {manualRes.usedAi ? L("AI 测绘完成", "AI Synthesized") : L("基线模板已落盘", "Baseline Generated")}
                  </span>
                  <span className="as-pill tone-busy">{manualRes.manualVaultPath}</span>
                  {manualRes.muscleMemoryCount !== undefined && (
                    <span className="as-pill">
                      {L(`肌肉记忆 ${manualRes.muscleMemoryCount} 项`, `${manualRes.muscleMemoryCount} Anchors`)}
                    </span>
                  )}
                </div>
                {manualRes.manualVaultPath && p.onOpenVaultManual && (
                  <button
                    type="button"
                    className="btn small ghost"
                    onClick={() => p.onOpenVaultManual?.(manualRes.manualVaultPath)}
                  >
                    <UiIcon name="book-open" size={12} />
                    <span>{L("在知识库打开", "Open in Vault")}</span>
                  </button>
                )}
              </div>
              <div className="hint" style={{ fontSize: 11.5 }}>{manualRes.detail}</div>
              <pre className="as-pre" style={{ maxHeight: 280 }}>
                {manualRes.manualMarkdown}
              </pre>
            </>
          )}
        </div>
      </div>

      <div className="as-modal-foot">
        <button type="button" className="btn small ghost" onClick={() => p.setStep(2)}>
          {L("← 上一步", "← Back")}
        </button>
        <button
          type="button"
          className="btn small primary"
          data-testid="as-ob-next-finalize-btn"
          disabled={p.bootstrapping}
          onClick={() => p.setStep(4)}
        >
          <UiIcon name="check" size={12} />
          <span>{L("下一步：确认档案并上线", "Next: Confirm & Activate")}</span>
        </button>
      </div>
    </>
  );
}

export interface OnboardingStep4Props {
  L: (zh: string, en: string) => string;
  existingProfile?: AppSpecialistProfile | null;
  displayName: string;
  setDisplayName: (v: string) => void;
  appId: string;
  setAppId: (v: string) => void;
  processHint: string;
  setProcessHint: (v: string) => void;
  preferredChannel: AppSpecialistChannelPref;
  setPreferredChannel: (v: AppSpecialistChannelPref) => void;
  channelOptions: CalciteSelectOption[];
  launchTarget: string;
  setLaunchTarget: (v: string) => void;
  manualVaultPath: string;
  setManualVaultPath: (v: string) => void;
  l0McpServerIdsText: string;
  setL0McpServerIdsText: (v: string) => void;
  l0UrlSchemesText: string;
  setL0UrlSchemesText: (v: string) => void;
  l0HttpBaseUrl: string;
  setL0HttpBaseUrl: (v: string) => void;
  allowedTargetsText: string;
  setAllowedTargetsText: (v: string) => void;
  forbiddenActionsText: string;
  setForbiddenActionsText: (v: string) => void;
  customGuidance: string;
  setCustomGuidance: (v: string) => void;
  finalizing: boolean;
  setStep: (s: WizardStep) => void;
  handleFinalize: () => Promise<void>;
}

export function OnboardingStep4(p: OnboardingStep4Props) {
  const { L } = p;
  return (
    <>
      <div className="as-modal-body">
        <div className="as-card">
          <div className="as-card-title">
            <UiIcon name="shield" size={13} />
            <span>{L("最终确认应用控制专员档案", "Final Specialist Profile Review")}</span>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            <div className="as-field">
              <label className="as-label">{L("专员名称", "Display Name")}</label>
              <input className="as-input" value={p.displayName} onChange={(e) => p.setDisplayName(e.target.value)} />
            </div>
            <div className="as-field">
              <label className="as-label">{L("唯一 ID (appId)", "Unique appId")}</label>
              <input
                className="as-input"
                disabled={Boolean(p.existingProfile)}
                value={p.appId}
                onChange={(e) => p.setAppId(e.target.value)}
              />
            </div>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            <div className="as-field">
              <label className="as-label">{L("实测进程提示", "Process Hint")}</label>
              <input className="as-input" value={p.processHint} onChange={(e) => p.setProcessHint(e.target.value)} />
            </div>
            <div className="as-field">
              <label className="as-label">{L("感知通道", "Channel")}</label>
              <CalciteSelect
                compact
                value={p.preferredChannel}
                onValueChange={(v) => p.setPreferredChannel(v as AppSpecialistChannelPref)}
                options={p.channelOptions}
              />
            </div>
          </div>
          <div className="as-field">
            <label className="as-label">{L("自动拉起目标（支持只读/写工单自主启动）", "Auto-Launch Target")}</label>
            <input className="as-input" value={p.launchTarget} onChange={(e) => p.setLaunchTarget(e.target.value)} />
          </div>
          <div className="as-field">
            <label className="as-label">{L("绑定的知识库控制手册（肌肉记忆与功能表）", "Linked Vault Control Manual")}</label>
            <input className="as-input" value={p.manualVaultPath} onChange={(e) => p.setManualVaultPath(e.target.value)} />
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8 }}>
            <div className="as-field">
              <label className="as-label">{L("L0 绑定 MCP Server", "L0 Bound MCPs")}</label>
              <input
                className="as-input"
                placeholder="figma / notion"
                value={p.l0McpServerIdsText}
                onChange={(e) => p.setL0McpServerIdsText(e.target.value)}
              />
            </div>
            <div className="as-field">
              <label className="as-label">{L("L0 URL Scheme 白名单", "L0 URL Schemes")}</label>
              <input
                className="as-input"
                placeholder="vscode、obsidian"
                value={p.l0UrlSchemesText}
                onChange={(e) => p.setL0UrlSchemesText(e.target.value)}
              />
            </div>
            <div className="as-field">
              <label className="as-label">{L("L0 同源 HTTP 基址", "L0 HTTP Base URL")}</label>
              <input
                className="as-input"
                placeholder="http://127.0.0.1:27123"
                value={p.l0HttpBaseUrl}
                onChange={(e) => p.setL0HttpBaseUrl(e.target.value)}
              />
            </div>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            <div className="as-field">
              <label className="as-label">{L("推荐白名单目标", "Allowed Targets")}</label>
              <input
                className="as-input"
                value={p.allowedTargetsText}
                onChange={(e) => p.setAllowedTargetsText(e.target.value)}
              />
            </div>
            <div className="as-field">
              <label className="as-label">{L("高危禁止红线", "Forbidden Actions")}</label>
              <input
                className="as-input"
                value={p.forbiddenActionsText}
                onChange={(e) => p.setForbiddenActionsText(e.target.value)}
              />
            </div>
          </div>
          <div className="as-field">
            <label className="as-label">{L("专员自然语言行为准则", "Specialist Custom Guidance")}</label>
            <textarea
              className="as-textarea"
              style={{ minHeight: 80 }}
              value={p.customGuidance}
              onChange={(e) => p.setCustomGuidance(e.target.value)}
            />
          </div>
        </div>
      </div>

      <div className="as-modal-foot">
        <button type="button" className="btn small ghost" onClick={() => p.setStep(3)}>
          {L("← 上一步", "← Back")}
        </button>
        <button
          type="button"
          className="btn small primary"
          data-testid="as-create-submit-btn"
          disabled={p.finalizing}
          onClick={() => void p.handleFinalize()}
        >
          <UiIcon name="check" size={12} />
          <span>{p.finalizing ? L("建档保存中…", "Saving…") : L("完成建档并进入控屏舞台", "Complete Onboarding")}</span>
        </button>
      </div>
    </>
  );
}
