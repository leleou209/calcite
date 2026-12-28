/**
 * 运行室 →「执行环境监视中心」（Execution Environment Monitor Center）。
 *
 * 对应设计文档：docs/desktop-perception-and-environments/02-multi-environment-isolation.md
 *
 * 功能：
 * - 多宫格实时展示所有已注册执行环境（宿主机桌面 / 隔离浏览器上下文 / 应用实例 / 容器 / 虚拟机）；
 * - 显示每个环境的隔离类型、输入锁键（串行共享锁 vs 独立并行输入）、当前状态、活跃租约与历史帧计数；
 * - 支持一键「观察最新画面」（拉取实时视觉帧与操作历史轨迹）、一键「接管 / 交还」、「暂停 / 恢复」、「销毁」与全局急停。
 */
import { useCallback, useEffect, useState } from "react";
import type { DaemonTransport } from "../api/transport.ts";
import type { InteractionStore } from "../store/interaction-store.ts";
import { UiIcon, type UiIconName } from "./icons.tsx";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import {
  NumberTicker,
  ShimmerSkeleton,
  StatusBadge,
  type StatusBadgeTone,
} from "../ui-kit/index.ts";

export interface EnvironmentMonitorPanelProps {
  transport: DaemonTransport;
  interactionStore: InteractionStore;
  embedded?: boolean;
}

interface EnvDescriptorView {
  id: string;
  name: string;
  kind: string;
  status: string;
  inputLockKey: string;
  capabilities: {
    screenshot: boolean;
    backgroundCapture: boolean;
    backgroundInput: boolean;
    independentInput: boolean;
    accessibilityTree: boolean;
    terminal: boolean;
    filesystem: boolean;
    gpu: boolean;
    snapshot: boolean;
  };
  ownerAgentId?: string;
  windowScope?: string;
  authorizedObservers: string[];
  currentActivity?: string;
  latestFrameId?: string;
  updatedAt: number;
  lastError?: string;
}

interface EnvSummaryView {
  descriptor: EnvDescriptorView;
  activeLease?: {
    leaseId: string;
    holderAgentId: string;
    mode: string;
  };
  waitingLeasesCount: number;
  frameCount: number;
  historyCount: number;
}

interface EnvListResponse {
  environments: EnvSummaryView[];
  registeredKinds: string[];
  emergencyStopped: boolean;
  maxConcurrentInstances: number;
}

interface EnvObserveResponse {
  ok: boolean;
  envId: string;
  imageDataUrl?: string;
  frame?: {
    frameId: string;
    capturedAt: number;
    bounds: { x: number; y: number; width: number; height: number };
    displayScale: number;
    stability: string;
    changeRatio: number;
    window?: { title: string; processName: string };
  };
  history?: Array<{
    seq: number;
    tool: string;
    summary: string;
    visualChanged: boolean;
    ok: boolean;
    timestamp: number;
  }>;
}

const KIND_ICON: Record<string, UiIconName> = {
  host: "monitor",
  browser: "browser",
  application: "box",
  "hidden-desktop": "layers",
  container: "terminal",
  "virtual-machine": "cpu",
  remote: "globe",
};

export function EnvironmentMonitorPanel(props: EnvironmentMonitorPanelProps) {
  const { transport, interactionStore } = props;
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);

  const [data, setData] = useState<EnvListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [previews, setPreviews] = useState<Record<string, EnvObserveResponse>>({});
  const [inspectedEnvId, setInspectedEnvId] = useState<string | null>(null);

  const loadList = useCallback(
    async (silent = false): Promise<void> => {
      if (!silent) setLoading(true);
      try {
        const res = await transport.rpc<EnvListResponse>("env.list", {});
        if (res && Array.isArray(res.environments)) {
          setData(res);
        }
      } catch {
        /* Demo 模式或旧版后端暂未启用 env.* 时优雅降级 */
        setData(null);
      } finally {
        setLoading(false);
      }
    },
    [transport],
  );

  useEffect(() => {
    void loadList(false);
    const timer = setInterval(() => {
      void loadList(true);
    }, 6000);
    return () => clearInterval(timer);
  }, [loadList]);

  const handleObserve = async (envId: string): Promise<void> => {
    setBusyId(`obs:${envId}`);
    try {
      const res = await transport.rpc<EnvObserveResponse>("env.observe", { envId, includeElements: false });
      if (res?.ok) {
        setPreviews((prev) => ({ ...prev, [envId]: res }));
        setInspectedEnvId(envId);
        interactionStore.notify(L(`已采集环境 ${envId} 最新画面`, `Observed latest frame for ${envId}`), "success");
      }
    } catch (err) {
      interactionStore.notify(
        L(`采集画面失败：${(err as Error).message}`, `Observe failed: ${(err as Error).message}`),
        "error",
      );
    } finally {
      setBusyId(null);
    }
  };

  const handleLifecycle = async (
    envId: string,
    method: "env.pause" | "env.resume" | "env.takeover" | "env.release_takeover" | "env.dispose",
    successMsg: string,
  ): Promise<void> => {
    setBusyId(`${method}:${envId}`);
    try {
      await transport.rpc(method, { envId });
      await loadList(true);
      interactionStore.notify(successMsg, "success");
    } catch (err) {
      interactionStore.notify(
        L(`操作失败：${(err as Error).message}`, `Action failed: ${(err as Error).message}`),
        "error",
      );
    } finally {
      setBusyId(null);
    }
  };

  const handleCreateBrowserEnv = async (): Promise<void> => {
    setBusyId("create-browser");
    try {
      await transport.rpc("env.create", {
        kind: "browser",
        name: L("隔离浏览器实例", "Isolated Browser Instance"),
      });
      await loadList(true);
      interactionStore.notify(L("已创建隔离浏览器执行环境", "Created isolated browser environment"), "success");
    } catch (err) {
      interactionStore.notify(
        L(`创建失败：${(err as Error).message}`, `Create failed: ${(err as Error).message}`),
        "error",
      );
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleEmergencyStop = async (): Promise<void> => {
    const stopping = !data?.emergencyStopped;
    setBusyId("estop");
    try {
      if (stopping) {
        await Promise.allSettled([
          transport.rpc("desktop.emergency_stop", { reason: "environment-monitor" }),
          window.calciteDesktop?.desktopEmergencyStop?.("environment-monitor") ?? Promise.resolve(true),
        ]);
        window.dispatchEvent(new CustomEvent("calcite:desktop-status-changed", { detail: { emergencyStopped: true } }));
        interactionStore.notify(L("已触发全局操控紧急停止（所有环境输入已熔断）", "Global emergency stop triggered"), "warn");
      } else {
        await transport.rpc("desktop.reset_stop", {});
        window.dispatchEvent(new CustomEvent("calcite:desktop-status-changed", { detail: { emergencyStopped: false } }));
        interactionStore.notify(L("已解除急停熔断，环境操控恢复可用", "Emergency stop reset"), "success");
      }
      await loadList(true);
    } catch (err) {
      interactionStore.notify(
        L(`急停切换失败：${(err as Error).message}`, `Emergency stop toggle failed: ${(err as Error).message}`),
        "error",
      );
    } finally {
      setBusyId(null);
    }
  };

  const envs = data?.environments ?? [];
  const runningCount = envs.filter((e) => e.descriptor.status === "running" || e.descriptor.status === "ready").length;
  const waitingCount = envs.reduce((acc, e) => acc + (e.waitingLeasesCount ?? 0), 0);
  const inspectedPreview = inspectedEnvId ? previews[inspectedEnvId] : undefined;

  const envStatusTone = (status: string): StatusBadgeTone => {
    if (status === "running" || status === "ready") return "success";
    if (status === "queued" || status === "initializing" || status === "starting") return "info";
    if (status === "takeover" || status === "paused" || status === "degraded") return "warning";
    if (status === "error" || status === "failed") return "danger";
    return "neutral";
  };

  const isEnvLive = (status: string): boolean => status === "running" || status === "ready";

  const statusLabel = (status: string): string => {
    switch (status) {
      case "ready":
        return L("就绪", "Ready");
      case "running":
        return L("执行中", "Running");
      case "paused":
        return L("已暂停", "Paused");
      case "takeover":
        return L("人工接管", "Takeover");
      case "error":
        return L("异常", "Error");
      default:
        return status;
    }
  };

  return (
    <div className={props.embedded ? "hub-body" : "page"} data-testid="environment-monitor-panel" style={{ display: "grid", gap: 14 }}>
      {/* 顶部总览条 */}
      <section
        className="paper-panel"
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          flexWrap: "wrap",
          padding: "12px 14px",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 700, fontSize: 13.5 }}>
            <UiIcon name="monitor" size={15} />
            {L("执行环境监视中心", "Execution Environment Monitor")}
          </span>
          <StatusBadge
            tone="success"
            dot
            live={runningCount > 0}
            size="sm"
            data-testid="env-monitor-running-count"
          >
            {L("运行/就绪", "Active")}{" "}
            <NumberTicker value={runningCount} format={{ maximumFractionDigits: 0 }} duration={550} />
          </StatusBadge>
          <StatusBadge
            tone={waitingCount > 0 ? "warning" : "neutral"}
            dot={waitingCount > 0}
            size="sm"
          >
            {L("排队租约", "Waiting")}{" "}
            <NumberTicker value={waitingCount} format={{ maximumFractionDigits: 0 }} duration={550} />
          </StatusBadge>
          {data && (
            <span className="hint mono" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              {L("并发预算上限", "Concurrency Cap")}
              <NumberTicker value={data.maxConcurrentInstances} format={{ maximumFractionDigits: 0 }} duration={550} />
            </span>
          )}
          {data?.emergencyStopped && (
            <StatusBadge tone="danger" dot live size="sm">
              {L("全局急停熔断中", "Emergency Stopped")}
            </StatusBadge>
          )}
        </div>

        <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <button
            type="button"
            className={`btn small ${data?.emergencyStopped ? "primary" : "danger"}`}
            data-testid="env-monitor-estop-btn"
            disabled={busyId !== null}
            onClick={() => void handleToggleEmergencyStop()}
          >
            <UiIcon name={data?.emergencyStopped ? "play" : "stop"} size={12} />{" "}
            {data?.emergencyStopped ? L("解除急停", "Reset Stop") : L("紧急停止", "Emergency Stop")}
          </button>
          {data?.registeredKinds.includes("browser") && (
            <button
              type="button"
              className="btn small"
              data-testid="env-create-browser-btn"
              disabled={busyId !== null}
              onClick={() => void handleCreateBrowserEnv()}
            >
              <UiIcon name="plus" size={12} /> {L("新建浏览器环境", "New Browser Env")}
            </button>
          )}
          <button
            type="button"
            className="btn small"
            data-testid="env-monitor-refresh-btn"
            disabled={loading}
            onClick={() => void loadList(false)}
          >
            <UiIcon name="refresh" size={12} /> {L("刷新", "Refresh")}
          </button>
        </div>
      </section>

      {/* 环境卡片多宫格 */}
      {loading && !data ? (
        <div
          aria-busy="true"
          aria-label={L("正在连接执行环境管理器…", "Connecting to Execution Environment Manager…")}
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fill, minmax(330px, 1fr))",
            gap: 12,
            alignItems: "start",
          }}
        >
          {[0, 1].map((idx) => (
            <section key={idx} className="paper-panel" style={{ display: "grid", gap: 10, padding: 14 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
                  <ShimmerSkeleton width={28} height={28} radius={8} />
                  <div style={{ display: "grid", gap: 5, flex: 1, minWidth: 0 }}>
                    <ShimmerSkeleton width="55%" height={13} radius={5} />
                    <ShimmerSkeleton width="40%" height={10} radius={4} />
                  </div>
                </div>
                <ShimmerSkeleton width={52} height={20} radius={999} />
              </div>
              <ShimmerSkeleton height={156} radius={9} />
              <div style={{ display: "flex", gap: 6 }}>
                <ShimmerSkeleton width={88} height={20} radius={999} />
                <ShimmerSkeleton width={72} height={20} radius={999} />
              </div>
            </section>
          ))}
        </div>
      ) : envs.length === 0 ? (
        <div className="empty-box" data-testid="env-monitor-empty">
          {L(
            "当前宿主暂无可展示的执行环境实例（Demo 预览模式或后端尚未初始化）。请在桌面工作台开启内置电脑操控或浏览器后刷新。",
            "No execution environments registered yet. Connect to the local daemon or enable Desktop/Browser components in Settings.",
          )}
        </div>
      ) : (
        <div
          data-testid="env-monitor-grid"
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fill, minmax(330px, 1fr))",
            gap: 12,
            alignItems: "start",
          }}
        >
          {envs.map((item) => {
            const d = item.descriptor;
            const preview = previews[d.id];
            const isPaused = d.status === "paused";
            const isTakeover = d.status === "takeover";
            const isDefaultHost = d.id === "host-default";

            return (
              <section
                key={d.id}
                className="paper-panel"
                data-testid={`env-card-${d.id}`}
                style={{ display: "grid", gap: 10, padding: 14 }}
              >
                <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 8 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                    <span
                      style={{
                        width: 28,
                        height: 28,
                        borderRadius: 8,
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        background: "var(--surface-2)",
                        border: "1px solid var(--border)",
                        color: "var(--text-2)",
                        flex: "none",
                      }}
                    >
                      <UiIcon name={KIND_ICON[d.kind] ?? "box"} size={14} />
                    </span>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 700, fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {locale === "en-US" && (d.name === "宿主机桌面环境" || (d.id === "host-default" && /[\u4e00-\u9fff]/.test(d.name)))
                          ? "Host Desktop Environment"
                          : d.name}
                      </div>
                      <div className="hint mono" style={{ fontSize: 10.5 }}>
                        {d.kind} · {d.id}
                      </div>
                    </div>
                  </div>
                  <StatusBadge tone={envStatusTone(d.status)} dot live={isEnvLive(d.status)} size="sm">
                    {statusLabel(d.status)}
                  </StatusBadge>
                </div>

                {/* 实时画面缩略区 */}
                <div
                  style={{
                    height: 156,
                    borderRadius: 9,
                    border: "1px solid var(--border)",
                    background: "var(--surface-2)",
                    display: "grid",
                    placeItems: "center",
                    overflow: "hidden",
                    position: "relative",
                  }}
                >
                  {preview?.imageDataUrl ? (
                    <img
                      src={preview.imageDataUrl}
                      alt={d.name}
                      style={{ width: "100%", height: "100%", objectFit: "contain" }}
                    />
                  ) : (
                    <div style={{ display: "grid", gap: 4, textAlign: "center", color: "var(--text-3)", padding: 12 }}>
                      <UiIcon name="eye" size={18} />
                      <span style={{ fontSize: 11.5 }}>
                        {L("点击下方「观察画面」采集当前实时帧", "Click Observe to capture a live visual frame")}
                      </span>
                    </div>
                  )}
                </div>

                {/* 能力与输入锁元数据 */}
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", fontSize: 11 }}>
                  <span className="tag">
                    {d.capabilities.independentInput
                      ? L("独立并行输入", "Independent Input")
                      : L("宿主机串行锁", "Host Serial Lock")}
                  </span>
                  {d.capabilities.backgroundCapture && (
                    <span className="tag">{L("后台捕获", "Background Capture")}</span>
                  )}
                  <span className="hint mono" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                    {L("帧", "Frames")}{" "}
                    <NumberTicker value={item.frameCount} format={{ maximumFractionDigits: 0 }} animateOnMount={false} duration={400} />
                    {" · "}
                    {L("历史", "History")}{" "}
                    <NumberTicker value={item.historyCount} format={{ maximumFractionDigits: 0 }} animateOnMount={false} duration={400} />
                  </span>
                </div>

                <div className="hint" style={{ fontSize: 11.5 }}>
                  {d.currentActivity || L("空闲待命", "Idle")}
                  {d.windowScope ? ` · scope: ${d.windowScope}` : ""}
                </div>

                {/* 快捷操控条 */}
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="btn tiny primary"
                    data-testid={`env-observe-${d.id}`}
                    disabled={busyId !== null}
                    onClick={() => void handleObserve(d.id)}
                  >
                    <UiIcon name="eye" size={11} /> {L("观察画面", "Observe")}
                  </button>

                  {isTakeover ? (
                    <button
                      type="button"
                      className="btn tiny"
                      data-testid={`env-release-takeover-${d.id}`}
                      disabled={busyId !== null}
                      onClick={() =>
                        void handleLifecycle(d.id, "env.release_takeover", L("已交还控制权给 Agent", "Released takeover back to agent"))
                      }
                    >
                      {L("交还 Agent", "Release")}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn tiny"
                      data-testid={`env-takeover-${d.id}`}
                      disabled={busyId !== null}
                      onClick={() =>
                        void handleLifecycle(d.id, "env.takeover", L("已切换为人工接管态", "Entered human takeover mode"))
                      }
                    >
                      {L("人工接管", "Takeover")}
                    </button>
                  )}

                  {isPaused ? (
                    <button
                      type="button"
                      className="btn tiny"
                      data-testid={`env-resume-${d.id}`}
                      disabled={busyId !== null}
                      onClick={() =>
                        void handleLifecycle(d.id, "env.resume", L("已恢复环境执行", "Resumed environment"))
                      }
                    >
                      {L("恢复", "Resume")}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn tiny"
                      data-testid={`env-pause-${d.id}`}
                      disabled={busyId !== null}
                      onClick={() =>
                        void handleLifecycle(d.id, "env.pause", L("已暂停环境执行", "Paused environment"))
                      }
                    >
                      {L("暂停", "Pause")}
                    </button>
                  )}

                  {!isDefaultHost && (
                    <button
                      type="button"
                      className="btn tiny ghost"
                      data-testid={`env-dispose-${d.id}`}
                      disabled={busyId !== null}
                      onClick={() =>
                        void handleLifecycle(d.id, "env.dispose", L("已销毁临时执行环境", "Disposed environment"))
                      }
                    >
                      <UiIcon name="trash" size={11} /> {L("销毁", "Dispose")}
                    </button>
                  )}
                </div>
              </section>
            );
          })}
        </div>
      )}

      {/* 选中环境的操作历史抽屉 */}
      {inspectedPreview && inspectedPreview.history && inspectedPreview.history.length > 0 && (
        <section className="paper-panel" data-testid="env-monitor-history" style={{ display: "grid", gap: 8 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <span className="eyebrow" style={{ margin: 0 }}>
              {L(`视觉操作轨迹 · ${inspectedPreview.envId}`, `Visual Action History · ${inspectedPreview.envId}`)}
            </span>
            <button type="button" className="btn tiny ghost" onClick={() => setInspectedEnvId(null)}>
              <UiIcon name="close" size={11} />
            </button>
          </div>
          <div style={{ display: "grid", gap: 4, fontSize: 12 }}>
            {inspectedPreview.history.slice(-10).reverse().map((h) => (
              <div
                key={h.seq}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  padding: "5px 8px",
                  borderRadius: 7,
                  background: "var(--surface-2)",
                }}
              >
                <span className="mono">
                  #{h.seq} · {h.summary}
                </span>
                <span className="hint">
                  {h.visualChanged ? L("画面已变化", "Visual changed") : L("无显著变化", "No change")}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
