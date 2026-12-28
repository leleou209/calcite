/**
 * 设置 →「环境检测」三栏能力诊断中心（复用 SettingsSubnavLayout）。
 *
 * 特点：
 * - 对接 Daemon 启动时后台预热自检 RPC `system.capabilities`（打开秒显，支持一键实时重检）；
 * - 清晰展示电脑操控（cua-driver / 宿主机网关）、容器与虚拟机（Docker / WSL2 / VM 引擎）、
 *   基础运行时（Node.js / Git / Python / pnpm）与 AI 视觉/MCP 就绪态；
 * - 提供「功能解锁矩阵」、宿主机硬件画像、以及一键接入 CUA MCP / 跳转对应设置的快捷入口；
 * - 遵循设计规范：零原生 select 控件、零硬编码纯白/纯黑、完整中英双语。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import type { DaemonTransport } from "../api/transport.ts";
import type { InteractionStore } from "../store/interaction-store.ts";
import { UiIcon, type UiIconName } from "./icons.tsx";
import { SettingsSubnavLayout, type SettingsSubnavItem } from "./SettingsSubnavLayout.tsx";
import { CALCITE_MCP_CHANGED_EVENT } from "./ToolsMcpMenu.tsx";
import { pickLocale, useLocale } from "../lib/i18n.ts";

export type SettingsTabId = "models" | "tools" | "components" | "network" | "environment" | "appearance" | "habits";

type CapabilityCategory = "desktop_control" | "containers_vm" | "core_runtimes";
type CapabilityFilterId = "all" | CapabilityCategory;
type CapabilityStatus = "ready" | "stopped" | "missing" | "unsupported";
type FeatureReadinessLevel = "ready" | "degraded" | "unavailable";

interface CapabilityCheckItemView {
  id: string;
  category: CapabilityCategory;
  name: string;
  nameEn: string;
  status: CapabilityStatus;
  requiredFor: string[];
  requiredForEn?: string[];
  version?: string;
  path?: string;
  detail: string;
  detailEn: string;
  remedy?: string;
  remedyEn?: string;
  actionKind?: "register_cua_mcp" | "open_tools_tab" | "open_components_tab";
  checkedAt: number;
  durationMs: number;
}

interface FeatureReadinessItemView {
  id: string;
  title: string;
  titleEn: string;
  level: FeatureReadinessLevel;
  summary: string;
  summaryEn: string;
  dependencies: string[];
}

export interface SystemCapabilitiesReportView {
  schemaVersion: 1;
  probedAt: number;
  startupAutoProbed: boolean;
  totalDurationMs: number;
  host: {
    platform: string;
    arch: string;
    osRelease: string;
    osCaption: string;
    hostname: string;
    cpuCount: number;
    totalMemoryGb: number;
    nodeVersion: string;
  };
  summary: {
    total: number;
    ready: number;
    stopped: number;
    missing: number;
    unsupported: number;
  };
  features: FeatureReadinessItemView[];
  items: CapabilityCheckItemView[];
  appGateway?: {
    activeLeasesCount: number;
    queuedCount: number;
    totalCoalescedReads: number;
    knownApps: string[];
  };
}

export interface EnvironmentCapabilitiesWorkspaceProps {
  transport: DaemonTransport;
  interactionStore: InteractionStore;
  onNavigateSettingsTab?: (tab: SettingsTabId) => void;
  onReportLoaded?: (report: SystemCapabilitiesReportView) => void;
}

const CATEGORY_META: Record<CapabilityCategory, { zh: string; en: string; descZh: string; descEn: string; icon: UiIconName }> = {
  desktop_control: {
    zh: "电脑与无头操控",
    en: "Desktop & Headless Control",
    descZh: "CUA Driver、桌面驱动与多 Agent 事务锁网关",
    descEn: "CUA Driver, desktop bridge & app gateway",
    icon: "monitor",
  },
  containers_vm: {
    zh: "隔离容器与虚拟机",
    en: "Containers & VMs",
    descZh: "Docker / Podman、WSL2 沙盒与 VM 虚拟化引擎",
    descEn: "Docker/Podman, WSL2 sandbox & VM hypervisors",
    icon: "box",
  },
  core_runtimes: {
    zh: "基础运行时与工具链",
    en: "Core Runtimes",
    descZh: "Node.js、Git Worktree、Python 与包管理",
    descEn: "Node.js, Git worktree, Python & pnpm/npx",
    icon: "terminal",
  },
};

function statusBadgeClass(status: CapabilityStatus): string {
  switch (status) {
    case "ready":
      return "tag green";
    case "stopped":
      return "tag yellow";
    case "unsupported":
      return "tag red";
    default:
      return "tag";
  }
}

function featureBadgeClass(level: FeatureReadinessLevel): string {
  if (level === "ready") return "tag green";
  if (level === "degraded") return "tag yellow";
  return "tag red";
}

export function EnvironmentCapabilitiesWorkspace(props: EnvironmentCapabilitiesWorkspaceProps) {
  const { transport, interactionStore, onNavigateSettingsTab, onReportLoaded } = props;
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);

  const [report, setReport] = useState<SystemCapabilitiesReportView | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeFilter, setActiveFilter] = useState<CapabilityFilterId>("all");
  const [busyActionId, setBusyActionId] = useState<string | null>(null);

  const loadCapabilities = useCallback(
    async (refresh: boolean): Promise<void> => {
      if (refresh) setRefreshing(true);
      else setLoading(true);
      setError(null);
      try {
        const res = await transport.rpc<SystemCapabilitiesReportView>("system.capabilities", { refresh });
        if (res && Array.isArray(res.items)) {
          setReport(res);
          onReportLoaded?.(res);
          if (refresh) {
            interactionStore.notify(
              L(
                `环境自检完成（${res.summary.ready}/${res.summary.total} 项就绪，耗时 ${res.totalDurationMs}ms）`,
                `Environment probe finished (${res.summary.ready}/${res.summary.total} ready in ${res.totalDurationMs}ms)`,
              ),
              "success",
            );
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setError(msg);
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [transport, interactionStore, onReportLoaded, L],
  );

  useEffect(() => {
    void loadCapabilities(false);
  }, [loadCapabilities]);

  const statusLabel = useCallback(
    (status: CapabilityStatus): string => {
      switch (status) {
        case "ready":
          return L("已就绪", "Ready");
        case "stopped":
          return L("未启动 / 待启用", "Stopped / Inactive");
        case "missing":
          return L("未安装", "Not Installed");
        case "unsupported":
          return L("系统不支持", "Unsupported");
      }
    },
    [L],
  );

  const featureLabel = useCallback(
    (level: FeatureReadinessLevel): string => {
      if (level === "ready") return L("完全可用", "Ready");
      if (level === "degraded") return L("降级可用", "Partial");
      return L("暂不可用", "Unavailable");
    },
    [L],
  );

  const handleCardAction = async (item: CapabilityCheckItemView): Promise<void> => {
    if (!item.actionKind) return;
    if (item.actionKind === "open_tools_tab") {
      onNavigateSettingsTab?.("tools");
      return;
    }
    if (item.actionKind === "open_components_tab") {
      onNavigateSettingsTab?.("components");
      return;
    }
    if (item.actionKind === "register_cua_mcp") {
      setBusyActionId(item.id);
      try {
        await transport.rpc("tools.upsert_mcp", {
          id: "cua-driver",
          name: L("CUA Driver 桌面无头操控", "CUA Driver Headless Control"),
          transport: "stdio",
          command: item.path || "cua-driver",
          args: ["mcp"],
          enabled: true,
        });
        await transport.rpc("tools.test_mcp", { id: "cua-driver" }).catch(() => null);
        window.dispatchEvent(new CustomEvent(CALCITE_MCP_CHANGED_EVENT));
        interactionStore.notify(
          L("已一键接入并启用 CUA Driver MCP", "Registered and enabled CUA Driver MCP"),
          "success",
        );
        await loadCapabilities(true);
      } catch (err) {
        interactionStore.notify(
          L(
            `接入 CUA MCP 失败：${err instanceof Error ? err.message : String(err)}`,
            `Failed to enable CUA MCP: ${err instanceof Error ? err.message : String(err)}`,
          ),
          "error",
        );
      } finally {
        setBusyActionId(null);
      }
    }
  };

  const localizeCapVersion = (raw: string): string => {
    if (locale !== "en-US") return raw;
    return raw
      .replace(/(\d+)\s*(?:块|个)?\s*屏(?:幕)?/g, (_m, n) => `${n} ${Number(n) === 1 ? "display" : "displays"}`)
      .replace(/(\d+)\s*(?:个)?\s*发行版/g, (_m, n) => `${n} ${Number(n) === 1 ? "distro" : "distros"}`);
  };

  const localizeCapFeature = (feat: string): string => {
    if (locale !== "en-US") return feat;
    const map: Record<string, string> = {
      "无头应用操控": "Headless App Control",
      "桌面操控": "Desktop Control",
      "内置浏览器": "Built-in Browser",
      "脚本执行": "Script Execution",
      "文档解析": "Document Parsing",
      "隔离沙箱": "Isolated Sandbox",
    };
    return map[feat] ?? feat;
  };

  const actionButtonLabel = (kind: string): string => {
    switch (kind) {
      case "register_cua_mcp":
        return L("一键接入 CUA MCP", "Enable CUA MCP");
      case "open_tools_tab":
        return L("前往工具与 MCP", "Open Tools & MCP");
      case "open_components_tab":
        return L("前往内置组件", "Open Built-in Components");
      default:
        return L("查看配置", "Configure");
    }
  };

  const supportedItems = useMemo(() => {
    if (!report) return [];
    return report.items.filter(
      (i) => i && typeof i.category === "string" && Object.prototype.hasOwnProperty.call(CATEGORY_META, i.category),
    );
  }, [report]);

  const effectiveSummary = useMemo(() => {
    if (!report) return null;
    return {
      total: supportedItems.length,
      ready: supportedItems.filter((i) => i.status === "ready").length,
      stopped: supportedItems.filter((i) => i.status === "stopped").length,
      missing: supportedItems.filter((i) => i.status === "missing").length,
      unsupported: supportedItems.filter((i) => i.status === "unsupported").length,
    };
  }, [report, supportedItems]);

  const navItems = useMemo<SettingsSubnavItem<CapabilityFilterId>[]>(() => {
    const counts = (cat?: CapabilityCategory): string | undefined => {
      if (!report) return undefined;
      const list = cat ? supportedItems.filter((i) => i.category === cat) : supportedItems;
      const ready = list.filter((i) => i.status === "ready").length;
      return `${ready}/${list.length}`;
    };
    return [
      {
        id: "all",
        label: L("全部检测项", "All Checks"),
        description: L("查看宿主机全量运行时与组件状态", "Overview of all host capabilities"),
        icon: "check",
        badge: counts(),
      },
      ...(Object.keys(CATEGORY_META) as CapabilityCategory[]).map((cat) => ({
        id: cat,
        label: L(CATEGORY_META[cat].zh, CATEGORY_META[cat].en),
        description: L(CATEGORY_META[cat].descZh, CATEGORY_META[cat].descEn),
        icon: CATEGORY_META[cat].icon,
        badge: counts(cat),
      })),
    ];
  }, [report, supportedItems, L]);

  const visibleItems = useMemo(() => {
    if (!report) return [];
    if (activeFilter === "all") return supportedItems;
    return supportedItems.filter((i) => i.category === activeFilter);
  }, [report, supportedItems, activeFilter]);

  const mainPane = (
    <section
      className="paper-panel"
      data-testid="env-capabilities-main"
      style={{ display: "grid", gap: 14, minWidth: 0 }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
        <div>
          <span className="eyebrow" style={{ margin: 0 }}>
            {activeFilter === "all" || !CATEGORY_META[activeFilter]
              ? L("运行时与依赖自检明细", "Runtime & Capability Diagnostics")
              : L(CATEGORY_META[activeFilter].zh, CATEGORY_META[activeFilter].en)}
          </span>
          <p className="hint" style={{ margin: "4px 0 0" }}>
            {L(
              "方解石会在初始化时后台自动检测本机组件，按实际能力自动解锁无头操控、隔离容器与并行副本。",
              "Calcite automatically probes host components on startup to unlock headless control, containers, and parallel worktrees.",
            )}
          </p>
        </div>
        {effectiveSummary && (
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }} data-testid="env-cap-summary-pills">
            <span className="tag green mono">
              {L("就绪", "Ready")} {effectiveSummary.ready}
            </span>
            {effectiveSummary.stopped > 0 && (
              <span className="tag yellow mono">
                {L("待启动", "Stopped")} {effectiveSummary.stopped}
              </span>
            )}
            {effectiveSummary.missing > 0 && (
              <span className="tag mono">
                {L("未安装", "Missing")} {effectiveSummary.missing}
              </span>
            )}
            {effectiveSummary.unsupported > 0 && (
              <span className="tag red mono">
                {L("系统受限", "Unsupported")} {effectiveSummary.unsupported}
              </span>
            )}
          </div>
        )}
      </div>

      {loading && !report && (
        <div className="empty-state" style={{ padding: "28px 16px" }}>
          {L("正在读取本机环境自检报告…", "Probing host runtime capabilities…")}
        </div>
      )}

      {error && (
        <div className="banner danger" role="alert" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
          <span>{L(`环境探测失败：${error}`, `Capability probe failed: ${error}`)}</span>
          <button type="button" className="btn sm" onClick={() => void loadCapabilities(true)}>
            {L("重试", "Retry")}
          </button>
        </div>
      )}

      {report && (
        <div style={{ display: "grid", gap: 10 }}>
          {visibleItems.map((item) => {
            const reqList = locale === "zh-CN" ? item.requiredFor : (item.requiredForEn ?? item.requiredFor);
            const busy = busyActionId === item.id;
            return (
              <article
                key={item.id}
                data-testid={`cap-card-${item.id}`}
                data-status={item.status}
                style={{
                  border: "1px solid var(--border)",
                  borderRadius: 11,
                  background: "var(--surface-2)",
                  padding: "12px 14px",
                  display: "grid",
                  gap: 8,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flexWrap: "wrap" }}>
                    <UiIcon name={CATEGORY_META[item.category]?.icon ?? "box"} size={14} />
                    <strong style={{ fontSize: 13 }}>{L(item.name, item.nameEn)}</strong>
                    <span className={statusBadgeClass(item.status)} data-testid={`cap-status-${item.id}`}>
                      {statusLabel(item.status)}
                    </span>
                    {item.version && (
                      <span className="tag mono" style={{ fontSize: 10.5 }}>
                        {localizeCapVersion(item.version)}
                      </span>
                    )}
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span className="hint mono" style={{ margin: 0, fontSize: 10.5 }}>
                      {item.durationMs}ms
                    </span>
                    {item.actionKind && (
                      <button
                        type="button"
                        className="btn sm primary"
                        data-testid={`cap-action-${item.id}`}
                        disabled={busy}
                        onClick={() => void handleCardAction(item)}
                      >
                        {busy ? L("处理中…", "Working…") : actionButtonLabel(item.actionKind)}
                      </button>
                    )}
                  </div>
                </div>

                <p style={{ margin: 0, fontSize: 12.5, lineHeight: 1.55, color: "var(--text-1)" }}>
                  {L(item.detail, item.detailEn)}
                </p>

                {item.path && (
                  <div className="hint mono" style={{ margin: 0, fontSize: 11, wordBreak: "break-all" }}>
                    {L("路径：", "Path: ")}
                    {item.path}
                  </div>
                )}

                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <span className="hint" style={{ margin: 0, fontSize: 11 }}>
                    {L("支撑功能：", "Enables:")}
                  </span>
                  {reqList.map((feat) => (
                    <span key={feat} className="tag" style={{ fontSize: 10.5 }}>
                      {localizeCapFeature(feat)}
                    </span>
                  ))}
                </div>

                {item.remedy && (
                  <div
                    style={{
                      borderRadius: 8,
                      border: "1px dashed var(--line)",
                      background: "var(--surface-1)",
                      padding: "7px 10px",
                      fontSize: 11.5,
                      color: "var(--text-2)",
                      lineHeight: 1.5,
                    }}
                  >
                    <strong>{L("建议处理：", "Recommended: ")}</strong>
                    {L(item.remedy, item.remedyEn ?? item.remedy)}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );

  const subTop = (
    <section
      className="paper-panel"
      data-testid="env-capabilities-features"
      style={{ display: "grid", gap: 10, minWidth: 0 }}
    >
      <span className="eyebrow" style={{ margin: 0 }}>
        {L("高级功能适配状态", "Feature Readiness Matrix")}
      </span>
      {report ? (
        <div style={{ display: "grid", gap: 8 }}>
          {report.features.map((feat) => (
            <div
              key={feat.id}
              data-testid={`feature-readiness-${feat.id}`}
              style={{
                border: "1px solid var(--border)",
                borderRadius: 9,
                padding: "9px 11px",
                background: "var(--surface-2)",
                display: "grid",
                gap: 4,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <span style={{ fontSize: 12, fontWeight: 600 }}>{L(feat.title, feat.titleEn)}</span>
                <span className={featureBadgeClass(feat.level)} style={{ fontSize: 10.5, flex: "none" }}>
                  {featureLabel(feat.level)}
                </span>
              </div>
              <p className="hint" style={{ margin: 0, fontSize: 11.5, lineHeight: 1.45 }}>
                {L(feat.summary, feat.summaryEn)}
              </p>
            </div>
          ))}
        </div>
      ) : (
        <p className="hint" style={{ margin: 0 }}>{L("等待探测结果…", "Waiting for probe…")}</p>
      )}
    </section>
  );

  const subBottom = (
    <section
      className="paper-panel"
      data-testid="env-capabilities-host"
      style={{ display: "grid", gap: 10, minWidth: 0 }}
    >
      <span className="eyebrow" style={{ margin: 0 }}>
        {L("宿主机画像与受控应用队列", "Host Profile & App Gateway")}
      </span>
      {report ? (
        <div style={{ display: "grid", gap: 6, fontSize: 12 }}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
            <span className="hint" style={{ margin: 0 }}>{L("操作系统", "OS")}</span>
            <span className="mono" style={{ textAlign: "right" }}>{report.host.osCaption}</span>
          </div>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
            <span className="hint" style={{ margin: 0 }}>{L("处理器 / 内存", "CPU / RAM")}</span>
            <span className="mono">
              {report.host.cpuCount} {L("核", "cores")} · {report.host.totalMemoryGb} GB ({report.host.arch})
            </span>
          </div>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
            <span className="hint" style={{ margin: 0 }}>{L("启动自检 / 耗时", "Probe Mode")}</span>
            <span className="mono">
              {report.startupAutoProbed ? L("初始化已自检", "Startup probed") : L("按需检测", "On-demand")} · {report.totalDurationMs}ms
            </span>
          </div>
          {report.appGateway && (
            <div
              style={{
                marginTop: 4,
                paddingTop: 8,
                borderTop: "1px dashed var(--line)",
                display: "grid",
                gap: 4,
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                <span className="hint" style={{ margin: 0 }}>{L("受控应用写锁 / 排队", "Active Locks / Queue")}</span>
                <span className="mono">
                  {report.appGateway.activeLeasesCount} / {report.appGateway.queuedCount}
                </span>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                <span className="hint" style={{ margin: 0 }}>{L("并发只读合并命中", "Coalesced Reads")}</span>
                <span className="mono">{report.appGateway.totalCoalescedReads}</span>
              </div>
            </div>
          )}
        </div>
      ) : (
        <p className="hint" style={{ margin: 0 }}>{L("加载中…", "Loading…")}</p>
      )}
    </section>
  );

  const sidebarFooter = (
    <div style={{ display: "grid", gap: 6 }}>
      <button
        type="button"
        className="btn primary"
        data-testid="env-cap-refresh-btn"
        disabled={refreshing}
        onClick={() => void loadCapabilities(true)}
        style={{ width: "100%", justifyContent: "center" }}
      >
        <UiIcon name="refresh" size={13} />
        <span>{refreshing ? L("正在重新检测…", "Re-probing…") : L("一键重新检测", "Re-check Now")}</span>
      </button>
      {report && (
        <span className="hint mono" style={{ margin: 0, fontSize: 10, textAlign: "center" }}>
          {L("最近检测：", "Last check: ")}
          {new Date(report.probedAt).toLocaleTimeString()}
        </span>
      )}
    </div>
  );

  return (
    <SettingsSubnavLayout
      testId="settings-environment-workspace"
      navTitle={L("检测分类", "Probe Categories")}
      navAriaLabel={L("环境与能力检测分类", "Environment & Capability Categories")}
      items={navItems}
      activeId={activeFilter}
      onSelect={setActiveFilter}
      main={mainPane}
      subTop={subTop}
      subBottom={subBottom}
      sidebarFooter={sidebarFooter}
    />
  );
}
