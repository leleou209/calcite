/**
 * @calcite/workbench —— 通用应用控制专员四步建档向导（薄壳组件）。
 * 样式外置至 `styles/05-features/app-specialists.css`；步骤视图拆分至 `features/app-specialists/onboarding/`。
 */
import "../styles/05-features/app-specialists.css";
import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  AppSpecialistBootstrapManualResult,
  AppSpecialistChannelPref,
  AppSpecialistProbeResult,
  AppSpecialistProfile,
  HostDiscoverableApp,
} from "@calcite/contract";
import type { DaemonTransport } from "../api/transport.ts";
import { type CalciteSelectOption } from "./CalciteUi.tsx";
import { UiIcon } from "./icons/index.tsx";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import { deriveAppId, parseOnboardingList, type WizardStep } from "../features/app-specialists/onboarding/helpers.ts";
import { OnboardingStep1, OnboardingStep2 } from "../features/app-specialists/onboarding/OnboardingSteps12.tsx";
import { OnboardingStep3, OnboardingStep4 } from "../features/app-specialists/onboarding/OnboardingSteps34.tsx";

export interface AppSpecialistOnboardingModalProps {
  transport: DaemonTransport;
  existingProfile?: AppSpecialistProfile | null;
  onNotify?: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
  onOpenVaultManual?: (vaultPath: string) => void;
  onCompleted: (profile: AppSpecialistProfile, previewImageDataUrl?: string) => void;
  onClose: () => void;
}

export function AppSpecialistOnboardingModal(props: AppSpecialistOnboardingModalProps) {
  const { transport, existingProfile, onNotify, onOpenVaultManual, onCompleted, onClose } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string) => pickLocale(locale, zh, en);

  const [step, setStep] = useState<WizardStep>(existingProfile ? 2 : 1);

  const [discovering, setDiscovering] = useState(false);
  const [hostApps, setHostApps] = useState<HostDiscoverableApp[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedHostId, setSelectedHostId] = useState<string>("");

  const [appId, setAppId] = useState(existingProfile?.appId ?? "");
  const [displayName, setDisplayName] = useState(existingProfile?.displayName ?? "");
  const [launchTarget, setLaunchTarget] = useState(existingProfile?.launchTarget ?? "");
  const [processHint, setProcessHint] = useState(existingProfile?.processHint ?? "");
  const [preferredChannel, setPreferredChannel] = useState<AppSpecialistChannelPref>(
    existingProfile?.preferredChannel ?? "auto",
  );
  const [stageToVirtual, setStageToVirtual] = useState(existingProfile?.stage?.preferVirtualDisplay !== false);
  const [targetWidth, setTargetWidth] = useState(existingProfile?.stage?.targetWidth ?? 1280);
  const [targetHeight, setTargetHeight] = useState(existingProfile?.stage?.targetHeight ?? 800);

  const [probing, setProbing] = useState(false);
  const [probeRes, setProbeRes] = useState<AppSpecialistProbeResult | null>(null);

  const [allowSafeExplore, setAllowSafeExplore] = useState(false);
  const [bootstrapping, setBootstrapping] = useState(false);
  const [manualRes, setManualRes] = useState<AppSpecialistBootstrapManualResult | null>(null);
  const [manualVaultPath, setManualVaultPath] = useState(existingProfile?.manualVaultPath ?? "");

  const [l0UrlSchemesText, setL0UrlSchemesText] = useState(
    (existingProfile?.directBridge?.urlSchemes ?? []).join("、"),
  );
  const [l0McpServerIdsText, setL0McpServerIdsText] = useState(
    (existingProfile?.directBridge?.mcpServerIds ?? []).join("、"),
  );
  const [l0HttpBaseUrl, setL0HttpBaseUrl] = useState(existingProfile?.directBridge?.httpBaseUrl ?? "");
  const [allowedTargetsText, setAllowedTargetsText] = useState(
    existingProfile?.safetyPolicy.allowedTargets.join("、") ?? "",
  );
  const [forbiddenActionsText, setForbiddenActionsText] = useState(
    existingProfile?.safetyPolicy.forbiddenActions.join("、") || "支付、转账、删除重要数据、退出登录",
  );
  const [customGuidance, setCustomGuidance] = useState(
    existingProfile?.safetyPolicy.customGuidance ||
      "行动前先核对当前窗口标题与内容，存在外部副作用且未获确认时主动返回 needs_confirmation。",
  );
  const [finalizing, setFinalizing] = useState(false);

  const channelOptions: CalciteSelectOption[] = [
    { value: "auto", label: L("自动择优（L0 协议 → L1 UIA → L2 视觉）", "Auto (L0 -> L1 -> L2)") },
    { value: "l0_protocol", label: L("L0 合规协议 / MCP 直连优先（零鼠标真并行）", "L0 Protocol / MCP First") },
    { value: "l1_uia", label: L("L1 纯后台 UIA（零抢焦点）", "L1 Background UIA") },
    { value: "l2_vision", label: L("L2 WGC / 原生视觉（自绘黑盒）", "L2 Vision") },
  ];

  const loadHostApps = useCallback(async () => {
    setDiscovering(true);
    try {
      const res = await transport.rpc<{ apps: HostDiscoverableApp[] }>("app_specialist.discover_apps", {});
      setHostApps(Array.isArray(res?.apps) ? res.apps : []);
    } catch (err) {
      onNotify?.(
        L(
          `扫描本机应用失败：${err instanceof Error ? err.message : String(err)}`,
          `Failed to scan host apps: ${err instanceof Error ? err.message : String(err)}`,
        ),
        "warn",
      );
    } finally {
      setDiscovering(false);
    }
  }, [transport, onNotify, locale]);

  useEffect(() => {
    void loadHostApps();
  }, [loadHostApps]);

  const filteredApps = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return hostApps.slice(0, 60);
    return hostApps
      .filter((a) => `${a.name} ${a.processName ?? ""} ${a.windowTitle ?? ""} ${a.launchTarget}`.toLowerCase().includes(q))
      .slice(0, 60);
  }, [hostApps, searchQuery]);

  const handleSelectHostApp = (item: HostDiscoverableApp) => {
    setSelectedHostId(item.id);
    const baseName = item.name.replace(/\s*-\s*.+$/, "").trim() || item.name;
    if (!existingProfile) {
      setAppId(deriveAppId(baseName, item.processName));
      setDisplayName(baseName.endsWith("专员") ? baseName : `${baseName}专员`);
    }
    setLaunchTarget(item.launchTarget);
    setProcessHint(item.processName || baseName);
  };

  const handleRunProbe = async () => {
    if (!launchTarget.trim() && !processHint.trim()) {
      onNotify?.(L("请先选择本机应用或填写启动路径 / 进程提示", "Please select an app or fill launchTarget/processHint"), "warn");
      return;
    }
    setProbing(true);
    setStep(2);
    try {
      const res = await transport.rpc<AppSpecialistProbeResult>("app_specialist.probe_launch", {
        appId: appId.trim() || deriveAppId(displayName, processHint),
        displayName: displayName.trim() || processHint.trim(),
        launchTarget: launchTarget.trim(),
        processHint: processHint.trim(),
        stageToVirtual,
        targetWidth,
        targetHeight,
      });
      setProbeRes(res);
      if (res.ok) {
        if (res.processName) setProcessHint(res.processName);
        if (!appId.trim()) setAppId(deriveAppId(displayName || res.windowTitle || "", res.processName));
        if (!displayName.trim() && (res.windowTitle || res.processName)) {
          setDisplayName(`${res.windowTitle || res.processName}专员`);
        }
        setPreferredChannel(res.recommendedChannel);
        if (res.discoveredUrlSchemes && res.discoveredUrlSchemes.length > 0) {
          setL0UrlSchemesText(res.discoveredUrlSchemes.join("、"));
        }
        if (res.matchedMcpServerIds && res.matchedMcpServerIds.length > 0) {
          setL0McpServerIdsText(res.matchedMcpServerIds.join("、"));
        }
        onNotify?.(res.detail, "success");
      } else {
        onNotify?.(res.detail, "warn");
      }
    } catch (err) {
      onNotify?.(
        L(
          `试运行探测失败：${err instanceof Error ? err.message : String(err)}`,
          `Probe failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
        "error",
      );
    } finally {
      setProbing(false);
    }
  };

  const handleRunBootstrapManual = async () => {
    const cleanId = appId.trim() || deriveAppId(displayName, processHint);
    const cleanName = displayName.trim() || `${cleanId}专员`;
    const cleanProc = processHint.trim() || cleanId;
    setAppId(cleanId);
    setDisplayName(cleanName);
    setProcessHint(cleanProc);
    setBootstrapping(true);
    setStep(3);
    try {
      const res = await transport.rpc<AppSpecialistBootstrapManualResult>("app_specialist.bootstrap_manual", {
        appId: cleanId,
        displayName: cleanName,
        processHint: cleanProc,
        ...(launchTarget.trim() ? { launchTarget: launchTarget.trim() } : {}),
        preferredChannel,
        ...(probeRes?.windowTitle ? { windowTitle: probeRes.windowTitle } : {}),
        ...(probeRes?.uiaSummary ? { uiaSummary: probeRes.uiaSummary } : {}),
        ...(parseOnboardingList(l0UrlSchemesText).length > 0 ? { discoveredUrlSchemes: parseOnboardingList(l0UrlSchemesText) } : {}),
        ...(parseOnboardingList(l0McpServerIdsText).length > 0 ? { matchedMcpServerIds: parseOnboardingList(l0McpServerIdsText) } : {}),
        ...(probeRes?.imageDataUrl ? { imageDataUrl: probeRes.imageDataUrl } : {}),
        allowSafeExplore,
      });
      setManualRes(res);
      if (res.ok) {
        setManualVaultPath(res.manualVaultPath);
        if (res.recommendedChannel) setPreferredChannel(res.recommendedChannel);
        if (res.suggestedAllowedTargets && res.suggestedAllowedTargets.length > 0 && !existingProfile) {
          setAllowedTargetsText(res.suggestedAllowedTargets.join("、"));
        }
        if (res.suggestedForbiddenActions && res.suggestedForbiddenActions.length > 0 && !existingProfile) {
          setForbiddenActionsText(res.suggestedForbiddenActions.join("、"));
        }
        if (res.suggestedGuidance && !existingProfile) {
          setCustomGuidance(res.suggestedGuidance);
        }
        onNotify?.(res.detail, "success");
      } else {
        onNotify?.(res.detail, "warn");
      }
    } catch (err) {
      onNotify?.(
        L(
          `初始化功能遍历与手册生成失败：${err instanceof Error ? err.message : String(err)}`,
          `Bootstrap manual failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
        "error",
      );
    } finally {
      setBootstrapping(false);
    }
  };

  const handleFinalize = async () => {
    const cleanId = appId.trim() || deriveAppId(displayName, processHint);
    if (!cleanId) {
      onNotify?.(L("请填写专员唯一 ID", "Please enter a unique appId"), "warn");
      return;
    }
    setFinalizing(true);
    try {
      const res = await transport.rpc<{ profile: AppSpecialistProfile }>("app_specialist.upsert", {
        appId: cleanId,
        displayName: displayName.trim() || `${cleanId}专员`,
        displayNameEn: displayName.trim() || `${cleanId} Specialist`,
        processHint: processHint.trim() || cleanId,
        launchTarget: launchTarget.trim(),
        preferredChannel,
        backend: existingProfile?.backend ?? "host_cua",
        enabled: true,
        manualVaultPath: manualVaultPath.trim(),
        safetyPolicy: {
          mode: existingProfile?.safetyPolicy.mode ?? "autonomous_guarded",
          allowedTargets: parseOnboardingList(allowedTargetsText),
          forbiddenActions: parseOnboardingList(forbiddenActionsText),
          customGuidance: customGuidance.trim(),
        },
        stage: {
          enabled: true,
          preferVirtualDisplay: stageToVirtual,
          targetWidth,
          targetHeight,
          autoLaunch: true,
          idleYieldMs: existingProfile?.stage?.idleYieldMs ?? 1500,
          restoreCursorAndFocus: existingProfile?.stage?.restoreCursorAndFocus !== false,
        },
        directBridge: {
          enabled:
            parseOnboardingList(l0McpServerIdsText).length > 0 ||
            parseOnboardingList(l0UrlSchemesText).length > 0 ||
            Boolean(l0HttpBaseUrl.trim()),
          mcpServerIds: parseOnboardingList(l0McpServerIdsText),
          urlSchemes: parseOnboardingList(l0UrlSchemesText),
          httpBaseUrl: l0HttpBaseUrl.trim(),
        },
      });
      onNotify?.(
        L(
          `应用控制专员「${res.profile.displayName}」建档完成，已具备自主拉起与控制手册能力！`,
          `Specialist "${res.profile.displayName}" onboarded and ready!`,
        ),
        "success",
      );
      onCompleted(res.profile, probeRes?.imageDataUrl);
    } catch (err) {
      onNotify?.(
        L(
          `保存专员档案失败：${err instanceof Error ? err.message : String(err)}`,
          `Failed to save specialist: ${err instanceof Error ? err.message : String(err)}`,
        ),
        "error",
      );
    } finally {
      setFinalizing(false);
    }
  };

  const stepItems: Array<{ num: WizardStep; label: string; done: boolean }> = [
    { num: 1, label: L("选定启动方式", "Launch Target"), done: Boolean(launchTarget.trim() || processHint.trim()) && step > 1 },
    { num: 2, label: L("试运行探测", "Dry-Run Probe"), done: Boolean(probeRes?.ok) },
    { num: 3, label: L("AI 遍历建手册", "AI Muscle Memory"), done: Boolean(manualRes?.ok) },
    { num: 4, label: L("完成建档上线", "Finalize"), done: false },
  ];

  return (
    <div className="as-modal-backdrop" onClick={onClose}>
      <div className="as-modal wide" data-testid="as-onboarding-modal" onClick={(e) => e.stopPropagation()}>
        <div className="as-modal-head">
          <span className="as-modal-title">
            <UiIcon name="sparkles" size={15} />
            <span>
              {existingProfile
                ? L(`重新试运行与初始化手册 · ${existingProfile.displayName}`, `Re-Onboard · ${existingProfile.displayNameEn}`)
                : L("通用应用控制专员 · 四步建档向导", "App Specialist Onboarding Wizard")}
            </span>
          </span>
          <button type="button" className="btn small ghost" onClick={onClose}>
            <UiIcon name="close" size={14} />
          </button>
        </div>

        <div className="as-ob-stepper">
          {stepItems.map((it) => (
            <button
              key={it.num}
              type="button"
              className={`as-ob-step ${step === it.num ? "is-current" : it.done ? "is-done" : ""}`}
              onClick={() => setStep(it.num)}
            >
              <span className="as-ob-step-num">{it.done && step !== it.num ? <UiIcon name="check" size={11} /> : it.num}</span>
              <span>{it.label}</span>
            </button>
          ))}
        </div>

        {step === 1 && (
          <OnboardingStep1
            L={L}
            existingProfile={existingProfile}
            discovering={discovering}
            hostApps={hostApps}
            filteredApps={filteredApps}
            searchQuery={searchQuery}
            setSearchQuery={setSearchQuery}
            selectedHostId={selectedHostId}
            loadHostApps={loadHostApps}
            handleSelectHostApp={handleSelectHostApp}
            displayName={displayName}
            setDisplayName={setDisplayName}
            appId={appId}
            setAppId={setAppId}
            launchTarget={launchTarget}
            setLaunchTarget={setLaunchTarget}
            processHint={processHint}
            setProcessHint={setProcessHint}
            probing={probing}
            setStep={setStep}
            handleRunProbe={handleRunProbe}
          />
        )}

        {step === 2 && (
          <OnboardingStep2
            L={L}
            probing={probing}
            bootstrapping={bootstrapping}
            handleRunProbe={handleRunProbe}
            stageToVirtual={stageToVirtual}
            setStageToVirtual={setStageToVirtual}
            targetWidth={targetWidth}
            setTargetWidth={setTargetWidth}
            targetHeight={targetHeight}
            setTargetHeight={setTargetHeight}
            probeRes={probeRes}
            displayName={displayName}
            processHint={processHint}
            setProcessHint={setProcessHint}
            preferredChannel={preferredChannel}
            setPreferredChannel={setPreferredChannel}
            channelOptions={channelOptions}
            setStep={setStep}
            handleRunBootstrapManual={handleRunBootstrapManual}
          />
        )}

        {step === 3 && (
          <OnboardingStep3
            L={L}
            bootstrapping={bootstrapping}
            allowSafeExplore={allowSafeExplore}
            setAllowSafeExplore={setAllowSafeExplore}
            manualRes={manualRes}
            onOpenVaultManual={onOpenVaultManual}
            handleRunBootstrapManual={handleRunBootstrapManual}
            setStep={setStep}
          />
        )}

        {step === 4 && (
          <OnboardingStep4
            L={L}
            existingProfile={existingProfile}
            displayName={displayName}
            setDisplayName={setDisplayName}
            appId={appId}
            setAppId={setAppId}
            processHint={processHint}
            setProcessHint={setProcessHint}
            preferredChannel={preferredChannel}
            setPreferredChannel={setPreferredChannel}
            channelOptions={channelOptions}
            launchTarget={launchTarget}
            setLaunchTarget={setLaunchTarget}
            manualVaultPath={manualVaultPath}
            setManualVaultPath={setManualVaultPath}
            l0McpServerIdsText={l0McpServerIdsText}
            setL0McpServerIdsText={setL0McpServerIdsText}
            l0UrlSchemesText={l0UrlSchemesText}
            setL0UrlSchemesText={setL0UrlSchemesText}
            l0HttpBaseUrl={l0HttpBaseUrl}
            setL0HttpBaseUrl={setL0HttpBaseUrl}
            allowedTargetsText={allowedTargetsText}
            setAllowedTargetsText={setAllowedTargetsText}
            forbiddenActionsText={forbiddenActionsText}
            setForbiddenActionsText={setForbiddenActionsText}
            customGuidance={customGuidance}
            setCustomGuidance={setCustomGuidance}
            finalizing={finalizing}
            setStep={setStep}
            handleFinalize={handleFinalize}
          />
        )}
      </div>
    </div>
  );
}
