/**
 * @calcite/workbench —— 独一应用专员中控台（全画幅薄壳编排器）。
 * 样式已外置至 `styles/05-features/app-specialists.css`；子模块拆分至 `features/app-specialists/`。
 */
import "../styles/05-features/app-specialists.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AppSpecialistInteractResult,
  AppSpecialistObserveResult,
  AppSpecialistProfile,
  AppSpecialistRuntimeSnapshot,
  AppSpecialistTicket,
  AppTicketMode,
  AppTicketPriority,
  HostDisplayInfo,
  SystemCapabilitiesReport,
} from "@calcite/contract";
import { type CalciteSelectOption } from "./CalciteUi.tsx";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import { buildAnnotatedDispatchTask, type CanvasAnnotation } from "./app-specialist-annotations.ts";
import { AppSpecialistOnboardingModal } from "./AppSpecialistOnboardingModal.tsx";
import {
  APP_SPECIALIST_SYNC_EVENT,
  broadcastSpecialistStateChanged,
  getStateBadge,
  parseListText,
  type AppSpecialistsHubProps,
  type DisplayInfoState,
  type DragDraftBox,
  type ModalKind,
  type ProfileDraftState,
  type StageMode,
  type TakeoverDragState,
  type VddStatusState,
} from "../features/app-specialists/types.ts";
import { useStageSurfaceHandlers } from "../features/app-specialists/useStageSurfaceHandlers.ts";
import { HubHudAndCanvas } from "../features/app-specialists/HubHudAndCanvas.tsx";
import { HubBottomComposer } from "../features/app-specialists/HubBottomComposer.tsx";
import { HubDirectoryAndStageModals } from "../features/app-specialists/HubDirectoryAndStageModals.tsx";
import { HubPolicyModal } from "../features/app-specialists/HubPolicyModal.tsx";

export type { AppSpecialistsHubProps } from "../features/app-specialists/types.ts";

export function AppSpecialistsHub(props: AppSpecialistsHubProps) {
  const { transport, initialAppId, onNotify, onOpenEnvSettings, onOpenVaultManual, onPlaceCanvasCard } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string) => pickLocale(locale, zh, en);

  const [snapshots, setSnapshots] = useState<AppSpecialistRuntimeSnapshot[]>([]);
  const [selectedAppId, setSelectedAppId] = useState<string>(initialAppId || "wechat");
  const [loading, setLoading] = useState(true);
  const [capabilities, setCapabilities] = useState<SystemCapabilitiesReport | null>(null);

  const [activeModal, setActiveModal] = useState<ModalKind>(null);
  const [onboardingExisting, setOnboardingExisting] = useState<AppSpecialistProfile | null>(null);
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const [modeMenuOpen, setModeMenuOpen] = useState(false);

  const [stageMode, setStageMode] = useState<StageMode>("watch");
  const [directInputMode, setDirectInputMode] = useState(false);

  const [observations, setObservations] = useState<Record<string, AppSpecialistObserveResult>>({});
  const [observing, setObserving] = useState(false);
  const [liveStream, setLiveStream] = useState(false);
  const [lastClickDot, setLastClickDot] = useState<{ rx: number; ry: number; ts: number } | null>(null);
  const [imgNatural, setImgNatural] = useState<{ w: number; h: number } | null>(null);
  const [quickTypeText, setQuickTypeText] = useState("");
  const [interacting, setInteracting] = useState(false);

  const [annotations, setAnnotations] = useState<CanvasAnnotation[]>([]);
  const [dragDraft, setDragDraft] = useState<DragDraftBox | null>(null);
  const [takeoverDrag, setTakeoverDrag] = useState<TakeoverDragState | null>(null);
  const [hoveredAnnId, setHoveredAnnId] = useState<string | null>(null);
  const [editingAnnId, setEditingAnnId] = useState<string | null>(null);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const observeInFlightRef = useRef(false);

  const [displayInfo, setDisplayInfo] = useState<DisplayInfoState>({
    displays: [],
    virtualDisplayCount: 0,
    staleVirtualRegCount: 0,
  });
  const [vddStatusLoaded, setVddStatusLoaded] = useState(false);
  const [vddStatus, setVddStatus] = useState<VddStatusState>({
    driverInstalled: false,
    driverRunning: false,
    installerAvailable: false,
    activeMounted: false,
    staleRegistryCount: 0,
  });
  const [stagingBusy, setStagingBusy] = useState(false);

  const [ticketTask, setTicketTask] = useState("");
  const [ticketMode, setTicketMode] = useState<AppTicketMode>("write");
  const [ticketPriority, setTicketPriority] = useState<AppTicketPriority>("normal");
  const [ticketTargetHint, setTicketTargetHint] = useState("");
  const [dispatching, setDispatching] = useState(false);

  const [draft, setDraft] = useState<ProfileDraftState | null>(null);
  const [saving, setSaving] = useState(false);

  const canvasTakeover = stageMode === "takeover";
  const isAnnotating = stageMode === "annotate";

  const loadAll = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const res = await transport.rpc<{ specialists: AppSpecialistRuntimeSnapshot[] }>("app_specialist.list", {});
        const list = Array.isArray(res?.specialists) ? res.specialists : [];
        setSnapshots(list);
        setSelectedAppId((prev) => (prev && list.some((s) => s.profile.appId === prev) ? prev : list[0]?.profile.appId ?? ""));
      } catch (err) {
        if (!silent) {
          onNotify?.(
            L(`加载应用专员列表失败：${err instanceof Error ? err.message : String(err)}`, `Failed to load app specialists: ${err instanceof Error ? err.message : String(err)}`),
            "error",
          );
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [transport, onNotify, locale],
  );

  const refreshDisplays = useCallback(async () => {
    try {
      const [res, vdd] = await Promise.all([
        transport.rpc<{ displays: HostDisplayInfo[]; virtualDisplayCount: number; staleVirtualRegCount: number }>(
          "app_specialist.displays",
          {},
        ),
        transport.rpc<VddStatusState>("app_specialist.vdd_status", {}).catch(() => null),
      ]);
      if (res && Array.isArray(res.displays)) setDisplayInfo(res);
      if (vdd) {
        setVddStatus(vdd);
        setVddStatusLoaded(true);
      }
    } catch (err) {
      console.debug("[AppSpecialistsHub] refresh displays failed:", err);
    }
  }, [transport]);

  useEffect(() => {
    void loadAll(false);
    void refreshDisplays();
    void transport.rpc<SystemCapabilitiesReport>("system.capabilities", {}).then((rep) => setCapabilities(rep)).catch(() => {});
  }, [loadAll, refreshDisplays, transport]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      void loadAll(true);
      if (activeModal === "stage") void refreshDisplays();
    }, 3500);
    return () => window.clearInterval(timer);
  }, [loadAll, refreshDisplays, activeModal]);

  useEffect(() => {
    if (activeModal === "stage" || activeModal === "specialists" || activeModal === "tickets") {
      void loadAll(true);
      if (activeModal === "stage") void refreshDisplays();
    }
  }, [activeModal, loadAll, refreshDisplays]);

  useEffect(() => {
    const onSync = () => {
      void loadAll(true);
      void refreshDisplays();
    };
    window.addEventListener(APP_SPECIALIST_SYNC_EVENT, onSync);
    window.addEventListener("focus", onSync);
    return () => {
      window.removeEventListener(APP_SPECIALIST_SYNC_EVENT, onSync);
      window.removeEventListener("focus", onSync);
    };
  }, [loadAll, refreshDisplays]);

  useEffect(() => {
    if (initialAppId) setSelectedAppId(initialAppId);
  }, [initialAppId]);

  const activeSnap = useMemo(
    () => snapshots.find((s) => s.profile.appId === selectedAppId) ?? snapshots[0] ?? null,
    [snapshots, selectedAppId],
  );

  useEffect(() => {
    if (!activeSnap) {
      setDraft(null);
      return;
    }
    const p = activeSnap.profile;
    setDraft({
      displayName: p.displayName,
      processHint: p.processHint,
      launchTarget: p.launchTarget ?? "",
      preferredChannel: p.preferredChannel,
      backend: p.backend,
      enabled: p.enabled,
      manualVaultPath: p.manualVaultPath ?? "",
      safetyMode: p.safetyPolicy.mode,
      allowedTargetsText: p.safetyPolicy.allowedTargets.join("、"),
      forbiddenActionsText: p.safetyPolicy.forbiddenActions.join("、"),
      customGuidance: p.safetyPolicy.customGuidance,
      stage: p.stage ?? {
        enabled: true,
        preferVirtualDisplay: true,
        targetWidth: 1280,
        targetHeight: 800,
        autoLaunch: true,
        idleYieldMs: 1500,
        restoreCursorAndFocus: true,
      },
      l0Enabled: Boolean(p.directBridge?.enabled),
      l0McpServerIdsText: (p.directBridge?.mcpServerIds ?? []).join("、"),
      l0UrlSchemesText: (p.directBridge?.urlSchemes ?? []).join("、"),
      l0HttpBaseUrl: p.directBridge?.httpBaseUrl ?? "",
      l0CliCommand: p.directBridge?.cliCommand ?? "",
      l0Notes: p.directBridge?.notes ?? "",
    });
    setLiveStream(false);
    setAnnotations([]);
    setEditingAnnId(null);
    setDragDraft(null);
    setImgNatural(null);
  }, [activeSnap?.profile.appId, activeSnap?.profile.updatedAt]);

  useEffect(() => {
    if (stageMode !== "takeover") {
      setDirectInputMode(false);
      setTakeoverDrag(null);
    } else if (activeSnap) {
      setLiveStream(true);
    }
  }, [stageMode, activeSnap?.profile.appId]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (editingAnnId) { setEditingAnnId(null); return; }
      if (plusMenuOpen || modeMenuOpen) { setPlusMenuOpen(false); setModeMenuOpen(false); return; }
      if (activeModal) { setActiveModal(null); return; }
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      if (stageMode !== "watch") setStageMode("watch");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeModal, editingAnnId, modeMenuOpen, plusMenuOpen, stageMode]);

  const backendReadiness = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of capabilities?.items ?? []) map.set(item.id, item.status);
    return {
      hostCuaReady: map.get("cua-driver") === "ready" || map.get("desktop-control") === "ready",
      wslReady: map.get("wsl2") === "ready",
      dockerReady: map.get("docker") === "ready",
    };
  }, [capabilities]);

  const backendOptions: CalciteSelectOption[] = useMemo(
    () => [
      { value: "host_cua", label: L(`宿主机 CUA（${backendReadiness.hostCuaReady ? "已就绪" : "待检测"}）`, `Host CUA (${backendReadiness.hostCuaReady ? "Ready" : "Check Env"})`) },
      { value: "wsl2_sandbox", label: L(`WSL2 隔离槽（${backendReadiness.wslReady ? "WSL2 可用 · 预留" : "未就绪 · 预留"}）`, `WSL2 Sandbox (${backendReadiness.wslReady ? "WSL2 Ready · Reserved" : "Reserved"})`) },
      { value: "docker_container", label: L(`Docker 应用容器（${backendReadiness.dockerReady ? "Docker 可用 · 预留" : "需启动 Docker · 预留"}）`, `Docker Container (${backendReadiness.dockerReady ? "Docker Ready · Reserved" : "Reserved"})`) },
      { value: "remote_worker", label: L("远端受控节点（预留）", "Remote Worker (Reserved)") },
    ],
    [backendReadiness, locale],
  );

  const channelOptions: CalciteSelectOption[] = [
    { value: "auto", label: L("自动择优（L0 协议 → L1 UIA → L2 视觉）", "Auto (L0 -> L1 -> L2)") },
    { value: "l0_protocol", label: L("L0 合规协议 / MCP 直连优先（零鼠标真并行）", "L0 Protocol / MCP First") },
    { value: "l1_uia", label: L("L1 纯后台 UIA（零抢焦点）", "L1 Background UIA") },
    { value: "l2_vision", label: L("L2 WGC 后台视觉（自绘黑盒）", "L2 WGC Background Vision") },
  ];
  const safetyModeOptions: CalciteSelectOption[] = [
    { value: "autonomous_guarded", label: L("自主守门（专员结合策略与现场判断放行/请示/拒绝）", "Autonomous Guarded") },
    { value: "readonly", label: L("只读保护（仅允许读屏与查询，拒绝写操作）", "Read-Only Protection") },
  ];
  const modeOptions: CalciteSelectOption[] = [
    { value: "read", label: L("只读感知 (read)", "Read-Only (read)") },
    { value: "write", label: L("写与交互 (write · 自主守门)", "Write / Action (write)") },
  ];
  const priorityOptions: CalciteSelectOption[] = [
    { value: "high", label: L("高优先级 (high)", "High") },
    { value: "normal", label: L("普通 (normal)", "Normal") },
    { value: "low", label: L("低优先级 (low)", "Low") },
  ];

  const handleObserve = useCallback(
    async (silent = false, fast = false) => {
      if (!activeSnap) return;
      if (silent && observeInFlightRef.current) return;
      observeInFlightRef.current = true;
      if (!silent) setObserving(true);
      try {
        const res = await transport.rpc<AppSpecialistObserveResult>("app_specialist.observe", {
          appId: activeSnap.profile.appId,
          fast,
          nativeResolution: true,
        });
        setObservations((prev) => ({ ...prev, [activeSnap.profile.appId]: res }));
        if (!res.ok && !silent) onNotify?.(res.summaryText, "warn");
        if (!silent) void loadAll(true);
      } catch (err) {
        if (!silent) {
          onNotify?.(L(`观测失败：${err instanceof Error ? err.message : String(err)}`, `Observe failed: ${err instanceof Error ? err.message : String(err)}`), "error");
        }
      } finally {
        observeInFlightRef.current = false;
        if (!silent) setObserving(false);
      }
    },
    [activeSnap, transport, onNotify, loadAll, locale],
  );

  useEffect(() => {
    if (!liveStream || !activeSnap) return;
    let cancelled = false;
    let timerId: number | null = null;
    const tick = async () => {
      if (cancelled) return;
      await handleObserve(true, true);
      if (!cancelled) timerId = window.setTimeout(() => void tick(), 320);
    };
    void tick();
    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [liveStream, activeSnap?.profile.appId, handleObserve]);

  const handleStageWindow = async () => {
    if (!activeSnap) return;
    setStagingBusy(true);
    try {
      const res = await transport.rpc<{ ok: boolean; detail: string }>("app_specialist.stage", { appId: activeSnap.profile.appId });
      onNotify?.(res.detail, res.ok ? "success" : "warn");
      await Promise.all([loadAll(true), refreshDisplays()]);
      broadcastSpecialistStateChanged();
      if (res.ok) void handleObserve(true, true);
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setStagingBusy(false);
    }
  };

  const handleUnstageWindow = async (targetAppId?: string) => {
    const appId = targetAppId ?? activeSnap?.profile.appId;
    if (!appId) return;
    setStagingBusy(true);
    try {
      const res = await transport.rpc<{ ok: boolean; restored: boolean; detail: string }>("app_specialist.unstage", { appId });
      onNotify?.(res.detail, "info");
      await Promise.all([loadAll(true), refreshDisplays()]);
      broadcastSpecialistStateChanged();
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setStagingBusy(false);
    }
  };

  const handleUnstageAll = async () => {
    setStagingBusy(true);
    try {
      const res = await transport.rpc<{ restoredCount: number }>("app_specialist.unstage_all", {});
      onNotify?.(L(`已将 ${res.restoredCount} 个停泊窗口全部归还主屏并清空舞台记录`, `Restored ${res.restoredCount} staged window(s) to primary display`), "success");
      await Promise.all([loadAll(true), refreshDisplays()]);
      broadcastSpecialistStateChanged();
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setStagingBusy(false);
    }
  };

  const handleVddAction = async (action: "install" | "mount" | "unmount" | "clean") => {
    setStagingBusy(true);
    try {
      const method =
        action === "install"
          ? "app_specialist.vdd_install"
          : action === "mount"
            ? "app_specialist.vdd_mount"
            : action === "unmount"
              ? "app_specialist.vdd_unmount"
              : "app_specialist.vdd_clean_records";
      const res = await transport.rpc<{ ok: boolean; detail: string }>(method, {});
      onNotify?.(res.detail, res.ok ? "success" : "warn");
      await Promise.all([loadAll(true), refreshDisplays()]);
      broadcastSpecialistStateChanged();
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setStagingBusy(false);
    }
  };

  const handleCanvasInteract = useCallback(
    async (payload: {
      kind: "click" | "double_click" | "right_click" | "scroll" | "drag" | "type" | "hotkey";
      rx?: number; ry?: number; toRx?: number; toRy?: number; deltaX?: number; deltaY?: number; text?: string; keys?: string;
    }) => {
      if (!activeSnap) return;
      setInteracting(true);
      try {
        const res = await transport.rpc<AppSpecialistInteractResult>("app_specialist.interact", { appId: activeSnap.profile.appId, ...payload });
        if (!res.ok) onNotify?.(res.detail, "warn");
        else {
          if (payload.kind === "type") setQuickTypeText("");
          window.setTimeout(() => void handleObserve(true, true), 85);
        }
      } catch (err) {
        onNotify?.(err instanceof Error ? err.message : String(err), "error");
      } finally {
        setInteracting(false);
      }
    },
    [activeSnap, transport, onNotify, handleObserve],
  );

  const activeObs = activeSnap ? observations[activeSnap.profile.appId] : undefined;

  const handleDispatch = async (override?: {
    task: string; mode: AppTicketMode; priority: AppTicketPriority; targetHint?: string; confirmed?: boolean;
  }) => {
    if (!activeSnap) return;
    const rawTask = override ? override.task : ticketTask;
    const finalTask = override ? rawTask.trim() : buildAnnotatedDispatchTask(rawTask, annotations, activeObs?.windowTitle);
    if (!finalTask) {
      onNotify?.(L("请先输入指令或在画面上添加功能批注", "Please enter an instruction or add a canvas annotation"), "warn");
      return;
    }
    setDispatching(true);
    try {
      const ticket = await transport.rpc<AppSpecialistTicket>("app_specialist.dispatch", {
        appId: activeSnap.profile.appId,
        callerId: "workbench_hub",
        task: finalTask,
        mode: override ? override.mode : ticketMode,
        priority: override ? override.priority : ticketPriority,
        ...(override?.targetHint || ticketTargetHint.trim() ? { targetHint: (override?.targetHint ?? ticketTargetHint).trim() } : {}),
        confirmed: Boolean(override?.confirmed),
      });
      if (!override) {
        setTicketTask("");
        setAnnotations([]);
        setEditingAnnId(null);
      }
      if (ticket.verdict === "executed") onNotify?.(L(`工单已完成：${ticket.summary ?? ticket.ticketId}`, `Ticket executed: ${ticket.ticketId}`), "success");
      else if (ticket.verdict === "needs_confirmation") onNotify?.(L("专员已暂停执行并请示确认，可在底部提示条或工单弹窗一键放行", "Specialist requested confirmation"), "warn");
      else if (ticket.verdict === "refused") onNotify?.(L(`专员安全守门已拒绝：${ticket.summary ?? ""}`, "Specialist refused ticket"), "warn");
      await Promise.all([loadAll(true), refreshDisplays()]);
      broadcastSpecialistStateChanged();
      if (ticket.verdict === "executed") window.setTimeout(() => void handleObserve(true, true), 300);
    } catch (err) {
      onNotify?.(L(`工单派发失败：${err instanceof Error ? err.message : String(err)}`, `Dispatch failed: ${err instanceof Error ? err.message : String(err)}`), "error");
    } finally {
      setDispatching(false);
    }
  };

  const handleTogglePause = async () => {
    if (!activeSnap) return;
    try {
      await transport.rpc(activeSnap.state === "paused" ? "app_specialist.resume" : "app_specialist.pause", { appId: activeSnap.profile.appId });
      await loadAll(true);
      broadcastSpecialistStateChanged();
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleCancelTicket = async (ticketId: string) => {
    try {
      await transport.rpc("app_specialist.cancel_ticket", { ticketId });
      await loadAll(true);
      broadcastSpecialistStateChanged();
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleSaveProfile = async () => {
    if (!activeSnap || !draft) return;
    setSaving(true);
    try {
      await transport.rpc("app_specialist.upsert", {
        appId: activeSnap.profile.appId,
        displayName: draft.displayName.trim() || activeSnap.profile.displayName,
        processHint: draft.processHint.trim() || activeSnap.profile.processHint,
        launchTarget: draft.launchTarget.trim(),
        preferredChannel: draft.preferredChannel,
        backend: draft.backend,
        enabled: draft.enabled,
        manualVaultPath: draft.manualVaultPath.trim(),
        safetyPolicy: {
          mode: draft.safetyMode,
          allowedTargets: parseListText(draft.allowedTargetsText),
          forbiddenActions: parseListText(draft.forbiddenActionsText),
          customGuidance: draft.customGuidance.trim(),
        },
        stage: draft.stage,
        directBridge: {
          enabled: draft.l0Enabled,
          mcpServerIds: parseListText(draft.l0McpServerIdsText),
          urlSchemes: parseListText(draft.l0UrlSchemesText),
          httpBaseUrl: draft.l0HttpBaseUrl.trim(),
          cliCommand: draft.l0CliCommand.trim(),
          notes: draft.l0Notes.trim(),
        },
      });
      onNotify?.(L("专员档案与安全准则已保存", "Specialist profile & safety policy saved"), "success");
      await loadAll(true);
      broadcastSpecialistStateChanged();
      setActiveModal(null);
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSaving(false);
    }
  };

  const openOnboardingWizard = (existing: AppSpecialistProfile | null = null) => {
    setOnboardingExisting(existing);
    setActiveModal("onboard");
  };

  const handleDeleteSpecialist = async () => {
    if (!activeSnap || activeSnap.profile.builtin) return;
    try {
      await transport.rpc("app_specialist.delete", { appId: activeSnap.profile.appId });
      onNotify?.(L(`已删除专员「${activeSnap.profile.displayName}」`, "Specialist deleted"), "info");
      setActiveModal(null);
      await loadAll(true);
      broadcastSpecialistStateChanged();
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const surfaceHandlers = useStageSurfaceHandlers({
    surfaceRef,
    isAnnotating,
    canvasTakeover,
    dragDraft,
    setDragDraft,
    takeoverDrag,
    setTakeoverDrag,
    setAnnotations,
    setEditingAnnId,
    setLastClickDot,
    handleCanvasInteract,
  });

  const updateAnnotationNote = (id: string, note: string) =>
    setAnnotations((prev) => prev.map((a) => (a.id === id ? { ...a, note } : a)));

  const removeAnnotation = (id: string) => {
    setAnnotations((prev) => prev.filter((a) => a.id !== id));
    if (editingAnnId === id) setEditingAnnId(null);
    if (hoveredAnnId === id) setHoveredAnnId(null);
  };

  const pendingConfirmTicket = useMemo(() => activeSnap?.recentTickets.find((t) => t.verdict === "needs_confirmation") ?? null, [activeSnap]);
  const activeQueueCount = (activeSnap?.activeTicket ? 1 : 0) + (activeSnap?.queuedTickets.length ?? 0);
  const needsConfirmCount = useMemo(() => activeSnap?.recentTickets.filter((t) => t.verdict === "needs_confirmation").length ?? 0, [activeSnap]);
  const latestTicket = activeSnap?.recentTickets[0] ?? null;

  const surfaceStyle = useMemo(() => {
    if (!imgNatural || imgNatural.w <= 0 || imgNatural.h <= 0) return undefined;
    const ratio = imgNatural.w / imgNatural.h;
    const maxCapPx = imgNatural.w >= 860 ? imgNatural.w : Math.round(imgNatural.w * 1.15);
    return {
      width: `min(100cqw, calc(100cqh * ${ratio.toFixed(5)}), ${maxCapPx}px)`,
      aspectRatio: `${imgNatural.w} / ${imgNatural.h}`,
    };
  }, [imgNatural]);

  const stagedSnapshots = useMemo(() => snapshots.filter((s) => Boolean(s.stagedWindow)), [snapshots]);
  const isActiveStaged = Boolean(activeSnap?.stagedWindow);
  const vddReady = displayInfo.virtualDisplayCount > 0 || displayInfo.displays.length > 1;
  const activeDisplayName = activeSnap
    ? locale === "en-US" ? activeSnap.profile.displayNameEn : activeSnap.profile.displayName
    : L("选择应用专员", "Select Specialist");
  const activeBadge = activeSnap ? getStateBadge(activeSnap.state, L) : { text: "", cls: "" };

  return (
    <div className="as-hub" data-testid="app-specialists-hub">
      <HubHudAndCanvas
        L={L}
        activeSnap={activeSnap}
        activeObs={activeObs}
        activeDisplayName={activeDisplayName}
        activeBadge={activeBadge}
        loading={loading}
        stageMode={stageMode}
        setStageMode={setStageMode}
        canvasTakeover={canvasTakeover}
        isAnnotating={isAnnotating}
        annotations={annotations}
        liveStream={liveStream}
        setLiveStream={setLiveStream}
        observing={observing}
        handleObserve={handleObserve}
        isActiveStaged={isActiveStaged}
        stagedCount={stagedSnapshots.length}
        vddReady={vddReady}
        needsConfirmCount={needsConfirmCount}
        activeQueueCount={activeQueueCount}
        setActiveModal={setActiveModal}
        surfaceRef={surfaceRef}
        surfaceStyle={surfaceStyle}
        setImgNatural={setImgNatural}
        lastClickDot={lastClickDot}
        takeoverDrag={takeoverDrag}
        dragDraft={dragDraft}
        hoveredAnnId={hoveredAnnId}
        setHoveredAnnId={setHoveredAnnId}
        editingAnnId={editingAnnId}
        setEditingAnnId={setEditingAnnId}
        updateAnnotationNote={updateAnnotationNote}
        removeAnnotation={removeAnnotation}
        stagingBusy={stagingBusy}
        handleStageWindow={handleStageWindow}
        openOnboardingWizard={openOnboardingWizard}
        {...surfaceHandlers}
      />

      {activeSnap && (
        <HubBottomComposer
          L={L}
          activeSnap={activeSnap}
          activeDisplayName={activeDisplayName}
          pendingConfirmTicket={pendingConfirmTicket}
          latestTicket={latestTicket}
          activeQueueCount={activeQueueCount}
          dispatching={dispatching}
          canvasTakeover={canvasTakeover}
          isAnnotating={isAnnotating}
          directInputMode={directInputMode}
          setDirectInputMode={setDirectInputMode}
          setStageMode={setStageMode}
          setActiveModal={setActiveModal}
          annotations={annotations}
          setAnnotations={setAnnotations}
          hoveredAnnId={hoveredAnnId}
          setHoveredAnnId={setHoveredAnnId}
          editingAnnId={editingAnnId}
          setEditingAnnId={setEditingAnnId}
          removeAnnotation={removeAnnotation}
          ticketTargetHint={ticketTargetHint}
          setTicketTargetHint={setTicketTargetHint}
          ticketTask={ticketTask}
          setTicketTask={setTicketTask}
          ticketMode={ticketMode}
          setTicketMode={setTicketMode}
          ticketPriority={ticketPriority}
          setTicketPriority={setTicketPriority}
          modeOptions={modeOptions}
          priorityOptions={priorityOptions}
          quickTypeText={quickTypeText}
          setQuickTypeText={setQuickTypeText}
          interacting={interacting}
          plusMenuOpen={plusMenuOpen}
          setPlusMenuOpen={setPlusMenuOpen}
          modeMenuOpen={modeMenuOpen}
          setModeMenuOpen={setModeMenuOpen}
          composerRef={composerRef}
          handleDispatch={handleDispatch}
          handleCanvasInteract={handleCanvasInteract}
        />
      )}

      <HubDirectoryAndStageModals
        L={L}
        locale={locale}
        activeModal={activeModal}
        setActiveModal={setActiveModal}
        snapshots={snapshots}
        activeSnap={activeSnap}
        activeObs={activeObs}
        activeDisplayName={activeDisplayName}
        setSelectedAppId={setSelectedAppId}
        loadAll={loadAll}
        openOnboardingWizard={openOnboardingWizard}
        onOpenEnvSettings={onOpenEnvSettings}
        displayInfo={displayInfo}
        vddStatusLoaded={vddStatusLoaded}
        vddStatus={vddStatus}
        vddReady={vddReady}
        isActiveStaged={isActiveStaged}
        stagedSnapshots={stagedSnapshots}
        stagingBusy={stagingBusy}
        refreshDisplays={refreshDisplays}
        handleStageWindow={handleStageWindow}
        handleUnstageWindow={handleUnstageWindow}
        handleUnstageAll={handleUnstageAll}
        handleVddAction={handleVddAction}
        activeQueueCount={activeQueueCount}
        dispatching={dispatching}
        handleCancelTicket={handleCancelTicket}
        handleDispatch={handleDispatch}
      />

      {activeModal === "policy" && activeSnap && draft && (
        <HubPolicyModal
          L={L}
          activeSnap={activeSnap}
          activeDisplayName={activeDisplayName}
          draft={draft}
          setDraft={setDraft}
          saving={saving}
          channelOptions={channelOptions}
          backendOptions={backendOptions}
          safetyModeOptions={safetyModeOptions}
          setActiveModal={setActiveModal}
          openOnboardingWizard={openOnboardingWizard}
          onPlaceCanvasCard={onPlaceCanvasCard}
          onOpenVaultManual={onOpenVaultManual}
          handleTogglePause={handleTogglePause}
          handleDeleteSpecialist={handleDeleteSpecialist}
          handleSaveProfile={handleSaveProfile}
        />
      )}

      {activeModal === "onboard" && (
        <AppSpecialistOnboardingModal
          transport={transport}
          existingProfile={onboardingExisting}
          onNotify={onNotify}
          onOpenVaultManual={onOpenVaultManual}
          onClose={() => setActiveModal(null)}
          onCompleted={(profile, initialImageDataUrl) => {
            setActiveModal(null);
            setSelectedAppId(profile.appId);
            if (initialImageDataUrl) {
              setObservations((prev) => ({
                ...prev,
                [profile.appId]: {
                  ok: true,
                  appId: profile.appId,
                  channel: profile.preferredChannel === "l1_uia" ? "l1_uia" : "l2_vision",
                  windowTitle: profile.displayName,
                  summaryText: `已完成「${profile.displayName}」建档并载入舞台。`,
                  imageDataUrl: initialImageDataUrl,
                  observedAt: Date.now(),
                },
              }));
            }
            void loadAll(true);
            void refreshDisplays();
            broadcastSpecialistStateChanged();
          }}
        />
      )}
    </div>
  );
}
