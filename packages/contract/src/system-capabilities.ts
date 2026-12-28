/**
 * @calcite/contract —— 运行时环境与能力自检契约（System Capabilities Probe）。
 *
 * 用于应用初始化时后台自动探测并在「设置 → 环境检测」中实时展示：
 * - 电脑与无头操控（cua-driver、Windows 桌面驱动、受控应用网关）
 * - 隔离容器与虚拟机（Docker/Podman、WSL2、Hyper-V / Windows Sandbox / VMware / VirtualBox）
 * - 基础运行时与工具链（Node.js、Git、Python、pnpm）
 * - AI 视觉模型与 MCP 就绪度
 */

export type CapabilityCategory =
  | "desktop_control"
  | "containers_vm"
  | "core_runtimes";

export type CapabilityStatus = "ready" | "stopped" | "missing" | "unsupported";

export type CapabilityActionKind =
  | "register_cua_mcp"
  | "open_tools_tab"
  | "open_components_tab";

export type FeatureReadinessLevel = "ready" | "degraded" | "unavailable";

export interface CapabilityCheckItem {
  id: string;
  category: CapabilityCategory;
  name: string;
  nameEn: string;
  status: CapabilityStatus;
  /** 依赖该能力的方解石功能列表（中/英）。 */
  requiredFor: string[];
  requiredForEn?: string[];
  version?: string;
  path?: string;
  detail: string;
  detailEn: string;
  remedy?: string;
  remedyEn?: string;
  actionKind?: CapabilityActionKind;
  checkedAt: number;
  durationMs: number;
}

export interface FeatureReadinessItem {
  id: string;
  title: string;
  titleEn: string;
  level: FeatureReadinessLevel;
  summary: string;
  summaryEn: string;
  dependencies: string[];
}

export interface HostSystemProfile {
  platform: string;
  arch: string;
  osRelease: string;
  osCaption: string;
  hostname: string;
  cpuCount: number;
  totalMemoryGb: number;
  nodeVersion: string;
}

export interface SystemCapabilitiesSummary {
  total: number;
  ready: number;
  stopped: number;
  missing: number;
  unsupported: number;
}

export interface SystemCapabilitiesReport {
  schemaVersion: 1;
  probedAt: number;
  startupAutoProbed: boolean;
  totalDurationMs: number;
  host: HostSystemProfile;
  summary: SystemCapabilitiesSummary;
  features: FeatureReadinessItem[];
  items: CapabilityCheckItem[];
  appGateway?: {
    activeLeasesCount: number;
    queuedCount: number;
    totalCoalescedReads: number;
    knownApps: string[];
  };
}
