/**
 * @calcite/workbench —— 应用专员中控台共享类型、同步事件与纯函数辅助。
 */
import type {
  AppSpecialistBackendKind,
  AppSpecialistChannelPref,
  AppSpecialistProfile,
  AppSpecialistRuntimeSnapshot,
  AppSpecialistSafetyMode,
  AppSpecialistStageConfig,
  AppSpecialistTicket,
  HostDisplayInfo,
} from "@calcite/contract";
import type { DaemonTransport } from "../../api/transport.ts";

export interface AppSpecialistsHubProps {
  transport: DaemonTransport;
  initialAppId?: string;
  onNotify?: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
  onOpenEnvSettings?: () => void;
  onOpenVaultManual?: (vaultPath: string) => void;
  onPlaceCanvasCard?: (profile: AppSpecialistProfile) => void;
}

export type StageMode = "watch" | "annotate" | "takeover";
export type ModalKind = null | "specialists" | "stage" | "tickets" | "policy" | "summary" | "onboard";

export interface DragDraftBox {
  startRx: number;
  startRy: number;
  curRx: number;
  curRy: number;
}

export interface TakeoverDragState extends DragDraftBox {
  startClientX: number;
  startClientY: number;
  moved: boolean;
}

export interface DisplayInfoState {
  displays: HostDisplayInfo[];
  virtualDisplayCount: number;
  staleVirtualRegCount: number;
}

export interface VddStatusState {
  driverInstalled: boolean;
  driverRunning: boolean;
  installerAvailable: boolean;
  activeMounted: boolean;
  mountedDisplayIndex?: number;
  staleRegistryCount: number;
}

export interface ProfileDraftState {
  displayName: string;
  processHint: string;
  launchTarget: string;
  preferredChannel: AppSpecialistChannelPref;
  backend: AppSpecialistBackendKind;
  enabled: boolean;
  manualVaultPath: string;
  safetyMode: AppSpecialistSafetyMode;
  allowedTargetsText: string;
  forbiddenActionsText: string;
  customGuidance: string;
  stage: AppSpecialistStageConfig;
  l0Enabled: boolean;
  l0McpServerIdsText: string;
  l0UrlSchemesText: string;
  l0HttpBaseUrl: string;
  l0CliCommand: string;
  l0Notes: string;
}

export const APP_SPECIALIST_SYNC_EVENT = "calcite:app-specialist-state-changed";

export function broadcastSpecialistStateChanged(): void {
  window.dispatchEvent(new CustomEvent(APP_SPECIALIST_SYNC_EVENT));
}

export function parseListText(raw: string): string[] {
  return raw
    .split(/[\n,，、]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function getStateBadge(
  state: AppSpecialistRuntimeSnapshot["state"],
  L: (zh: string, en: string) => string,
): { text: string; cls: string } {
  switch (state) {
    case "idle":
      return { text: L("空闲待命", "Idle"), cls: "tone-ok" };
    case "busy":
      return { text: L("执行中", "Busy"), cls: "tone-busy" };
    case "paused":
      return { text: L("已暂停", "Paused"), cls: "tone-warn" };
    case "disabled":
      return { text: L("已停用", "Disabled"), cls: "" };
    case "emergency_stopped":
      return { text: L("全局急停", "E-Stopped"), cls: "tone-err" };
  }
}

export function getVerdictBadge(
  verdict: AppSpecialistTicket["verdict"] | undefined,
  status: AppSpecialistTicket["status"] | undefined,
  L: (zh: string, en: string) => string,
): { text: string; cls: string } {
  if (verdict === "executed") return { text: L("已执行验真", "Executed"), cls: "tone-ok" };
  if (verdict === "needs_confirmation") return { text: L("请示用户确认", "Needs Confirm"), cls: "tone-warn" };
  if (verdict === "refused") return { text: L("安全守门已拒", "Refused"), cls: "tone-err" };
  if (verdict === "failed" || status === "failed") return { text: L("执行异常", "Failed"), cls: "tone-err" };
  if (status === "running") return { text: L("运行中", "Running"), cls: "tone-busy" };
  if (status === "queued") return { text: L("排队中", "Queued"), cls: "" };
  if (status === "cancelled") return { text: L("已取消", "Cancelled"), cls: "" };
  return { text: status ?? "unknown", cls: "" };
}
