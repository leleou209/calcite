/**
 * @calcite/workbench —— 应用控制专员建档向导 Step 1（发现应用）与 Step 2（试运行探测）。
 */
import type {
  AppSpecialistChannelPref,
  AppSpecialistProbeResult,
  AppSpecialistProfile,
  HostDiscoverableApp,
} from "@calcite/contract";
import { CalciteSelect, type CalciteSelectOption } from "../../../components/CalciteUi.tsx";
import { UiIcon } from "../../../components/icons/index.tsx";
import type { WizardStep } from "./helpers.ts";

export interface OnboardingStep1Props {
  L: (zh: string, en: string) => string;
  existingProfile?: AppSpecialistProfile | null;
  discovering: boolean;
  hostApps: HostDiscoverableApp[];
  filteredApps: HostDiscoverableApp[];
  searchQuery: string;
  setSearchQuery: (v: string) => void;
  selectedHostId: string;
  loadHostApps: () => Promise<void>;
  handleSelectHostApp: (item: HostDiscoverableApp) => void;
  displayName: string;
  setDisplayName: (v: string) => void;
  appId: string;
  setAppId: (v: string) => void;
  launchTarget: string;
  setLaunchTarget: (v: string) => void;
  processHint: string;
  setProcessHint: (v: string) => void;
  probing: boolean;
  setStep: (s: WizardStep) => void;
  handleRunProbe: () => Promise<void>;
}

export function OnboardingStep1(p: OnboardingStep1Props) {
  const { L } = p;
  return (
    <>
      <div className="as-modal-body">
        <div className="as-card">
          <div className="as-card-head">
            <span className="as-card-title">
              <UiIcon name="search" size={13} />
              <span>{L("从本机发现应用启动方式（运行中 / 开始菜单 UWP / EXE）", "Discover Host Installed & Running Apps")}</span>
            </span>
            <button
              type="button"
              className="btn small ghost"
              disabled={p.discovering}
              onClick={() => void p.loadHostApps()}
            >
              <UiIcon name="refresh" size={12} />
              <span>{p.discovering ? L("扫描中…", "Scanning…") : L("重新扫描", "Rescan")}</span>
            </button>
          </div>
          <input
            className="as-input"
            data-testid="as-ob-search-input"
            placeholder={L("搜索应用名称、进程名或路径（如 飞书 / Chrome / Notion / 微信 / Photoshop）…", "Filter installed or running apps...")}
            value={p.searchQuery}
            onChange={(e) => p.setSearchQuery(e.target.value)}
          />
          <div className="as-ob-app-list">
            {p.discovering && p.hostApps.length === 0 ? (
              <div className="hint" style={{ padding: 8 }}>
                {L("正在扫描宿主机运行窗口与开始菜单应用…", "Scanning host apps...")}
              </div>
            ) : p.filteredApps.length === 0 ? (
              <div className="hint" style={{ padding: 8 }}>
                {L("未匹配到条目，可直接在下方手动填写 .exe 路径或 UWP AUMID。", "No match. Enter .exe path or UWP AUMID below.")}
              </div>
            ) : (
              p.filteredApps.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`as-ob-app-row ${p.selectedHostId === item.id ? "is-selected" : ""}`}
                  onClick={() => p.handleSelectHostApp(item)}
                >
                  <div className="as-item-top">
                    <span className="as-item-name" style={{ fontSize: 12.5 }}>
                      {item.name}
                    </span>
                    <div className="as-row" style={{ gap: 4 }}>
                      {item.isRunning && <span className="as-pill tone-ok">{L("运行中", "Running")}</span>}
                      <span className="as-pill">
                        {item.source === "running"
                          ? L("桌面窗口", "Window")
                          : item.source === "start_menu"
                            ? L("开始菜单/UWP", "Start/UWP")
                            : "EXE"}
                      </span>
                    </div>
                  </div>
                  <div className="as-ob-mono" title={item.launchTarget}>
                    {item.processName ? `[${item.processName}] ` : ""}
                    {item.launchTarget}
                  </div>
                </button>
              ))
            )}
          </div>
        </div>

        <div className="as-card">
          <div className="as-card-title">{L("启动方式与注册标识（支持任意应用手填）", "Launch Target & Registration")}</div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            <div className="as-field">
              <label className="as-label">{L("专员名称", "Display Name")}</label>
              <input
                className="as-input"
                data-testid="as-new-name-input"
                placeholder={L("如：飞书专员 / Notion 专员", "e.g. Feishu Specialist")}
                value={p.displayName}
                onChange={(e) => p.setDisplayName(e.target.value)}
              />
            </div>
            <div className="as-field">
              <label className="as-label">{L("唯一标识 (appId)", "Unique appId")}</label>
              <input
                className="as-input"
                data-testid="as-new-appid-input"
                disabled={Boolean(p.existingProfile)}
                placeholder="feishu / notion / chrome"
                value={p.appId}
                onChange={(e) => p.setAppId(e.target.value)}
              />
            </div>
          </div>
          <div className="as-field">
            <label className="as-label">{L("应用启动方式（.exe 绝对路径 或 Windows UWP AUMID）", "Launch Target (.exe path or UWP AUMID)")}</label>
            <input
              className="as-input"
              data-testid="as-ob-launch-input"
              placeholder="C:\Program Files\...\App.exe 或 PackageFamily!AppId"
              value={p.launchTarget}
              onChange={(e) => p.setLaunchTarget(e.target.value)}
            />
          </div>
          <div className="as-field">
            <label className="as-label">{L("初始进程提示（下一步试运行会自动校正为真实进程名）", "Initial Process Hint (auto-verified in Step 2)")}</label>
            <input
              className="as-input"
              data-testid="as-new-process-input"
              placeholder="Feishu / Notion / chrome"
              value={p.processHint}
              onChange={(e) => p.setProcessHint(e.target.value)}
            />
          </div>
        </div>
      </div>

      <div className="as-modal-foot">
        <button type="button" className="btn small ghost" onClick={() => p.setStep(4)}>
          {L("跳过探测直接快速建档", "Skip to Quick Save")}
        </button>
        <button
          type="button"
          className="btn small primary"
          data-testid="as-ob-next-probe-btn"
          disabled={p.probing || (!p.launchTarget.trim() && !p.processHint.trim())}
          onClick={() => void p.handleRunProbe()}
        >
          <UiIcon name="play" size={12} />
          <span>{L("下一步：试运行并探测进程", "Next: Dry-Run Probe")}</span>
        </button>
      </div>
    </>
  );
}

export interface OnboardingStep2Props {
  L: (zh: string, en: string) => string;
  probing: boolean;
  bootstrapping: boolean;
  handleRunProbe: () => Promise<void>;
  stageToVirtual: boolean;
  setStageToVirtual: (v: boolean) => void;
  targetWidth: number;
  setTargetWidth: (v: number) => void;
  targetHeight: number;
  setTargetHeight: (v: number) => void;
  probeRes: AppSpecialistProbeResult | null;
  displayName: string;
  processHint: string;
  setProcessHint: (v: string) => void;
  preferredChannel: AppSpecialistChannelPref;
  setPreferredChannel: (v: AppSpecialistChannelPref) => void;
  channelOptions: CalciteSelectOption[];
  setStep: (s: WizardStep) => void;
  handleRunBootstrapManual: () => Promise<void>;
}

export function OnboardingStep2(p: OnboardingStep2Props) {
  const { L, probeRes } = p;
  return (
    <>
      <div className="as-modal-body">
        <div className="as-card">
          <div className="as-card-head">
            <span className="as-card-title">
              <UiIcon name="activity" size={13} />
              <span>{L("实机试运行探测（拉起 → 抓真实进程名 → 停泊副屏 → 评估通道）", "Live Dry-Run Probe")}</span>
            </span>
            <button
              type="button"
              className="btn small primary"
              data-testid="as-ob-run-probe-btn"
              disabled={p.probing}
              onClick={() => void p.handleRunProbe()}
            >
              <UiIcon name="play" size={12} />
              <span>{p.probing ? L("探测中（最多等待 15s）…", "Probing (up to 15s)…") : L("开始 / 重新试运行探测", "Run Probe")}</span>
            </button>
          </div>

          <div className="as-row" style={{ justifyContent: "space-between" }}>
            <label className="as-row" style={{ cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={p.stageToVirtual}
                onChange={(e) => p.setStageToVirtual(e.target.checked)}
              />
              <span className="as-label">{L("试运行时自动停泊到虚拟副屏固定画幅", "Auto-park onto virtual display stage")}</span>
            </label>
            <div className="as-row" style={{ gap: 6 }}>
              <input
                className="as-input"
                style={{ width: 76 }}
                type="number"
                value={p.targetWidth}
                onChange={(e) => p.setTargetWidth(Math.max(640, Number(e.target.value) || 1280))}
              />
              <span className="hint">×</span>
              <input
                className="as-input"
                style={{ width: 76 }}
                type="number"
                value={p.targetHeight}
                onChange={(e) => p.setTargetHeight(Math.max(480, Number(e.target.value) || 800))}
              />
            </div>
          </div>

          {probeRes && (
            <>
              <div className="as-row">
                <span className={`as-pill ${probeRes.ok ? "tone-ok" : "tone-warn"}`}>
                  {probeRes.ok ? L("探测成功", "Probe OK") : L("探测未命中", "Probe Incomplete")}
                </span>
                {probeRes.processName && <span className="as-pill tone-busy">{L("实测进程：", "Process: ")}{probeRes.processName}</span>}
                {probeRes.windowTitle && <span className="as-pill">{L("窗口：", "Title: ")}{probeRes.windowTitle}</span>}
                {probeRes.uiaNodeCount !== undefined && (
                  <span className="as-pill">UIA {probeRes.uiaNodeCount} nodes</span>
                )}
                {probeRes.matchedMcpServerIds && probeRes.matchedMcpServerIds.length > 0 && (
                  <span className="as-pill tone-ok">L0 MCP: {probeRes.matchedMcpServerIds.join(", ")}</span>
                )}
                {probeRes.discoveredUrlSchemes && probeRes.discoveredUrlSchemes.length > 0 && (
                  <span className="as-pill tone-ok">
                    L0 URL: {probeRes.discoveredUrlSchemes.map((s) => `${s}://`).join(", ")}
                  </span>
                )}
                <span className="as-pill tone-ok">{L("推荐：", "Channel: ")}{probeRes.recommendedChannel}</span>
              </div>
              <div className="hint" style={{ fontSize: 12 }}>{probeRes.detail}</div>
              {probeRes.imageDataUrl && (
                <img className="as-ob-preview-img" src={probeRes.imageDataUrl} alt={probeRes.windowTitle || p.displayName} />
              )}
            </>
          )}

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            <div className="as-field">
              <label className="as-label">{L("确认后的进程匹配名 (processHint)", "Verified Process Name")}</label>
              <input
                className="as-input"
                value={p.processHint}
                onChange={(e) => p.setProcessHint(e.target.value)}
              />
            </div>
            <div className="as-field">
              <label className="as-label">{L("首选感知通道", "Preferred Channel")}</label>
              <CalciteSelect
                compact
                value={p.preferredChannel}
                onValueChange={(v) => p.setPreferredChannel(v as AppSpecialistChannelPref)}
                options={p.channelOptions}
              />
            </div>
          </div>
        </div>
      </div>

      <div className="as-modal-foot">
        <button type="button" className="btn small ghost" onClick={() => p.setStep(1)}>
          {L("← 上一步", "← Back")}
        </button>
        <div className="as-row">
          <button type="button" className="btn small ghost" onClick={() => p.setStep(4)}>
            {L("跳过手册直接建档", "Skip Manual")}
          </button>
          <button
            type="button"
            className="btn small primary"
            data-testid="as-ob-next-bootstrap-btn"
            disabled={p.bootstrapping || !p.processHint.trim()}
            onClick={() => void p.handleRunBootstrapManual()}
          >
            <UiIcon name="sparkles" size={12} />
            <span>{L("下一步：AI 遍历功能生成手册", "Next: AI Explore & Synthesize Manual")}</span>
          </button>
        </div>
      </div>
    </>
  );
}
