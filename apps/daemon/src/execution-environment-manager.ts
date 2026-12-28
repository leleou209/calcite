/**
 * @calcite/daemon —— 托管执行环境管理器适配器（Daemon ExecutionEnvironmentManager）。
 *
 * 职责：
 * - 在 Daemon 启动时统一初始化 `ExecutionEnvironmentManager`；
 * - 注册 `HostDesktopProvider`（包装现有 `desktopDriver`）与 `BrowserContextProvider`（包装 `browserBridge`）；
 * - 预置常驻宿主机环境 `"host-default"`，同时支持按需创建多隔离浏览器上下文与后续容器/VM 环境；
 * - 暴露 `EnvironmentPort` 供 RPC 层（`env.*`）和运行室「执行环境监视中心」实时观测与接管。
 */
import type {
  BrowserBridge,
  CreateEnvironmentRequest,
  DesktopBridge,
  DesktopControlSettings,
  EnvironmentSnapshotSummary,
  ExecutionEnvironmentKind,
} from "@calcite/contract";
import {
  BrowserContextProvider,
  ExecutionEnvironmentManager,
  HostDesktopProvider,
} from "@calcite/node-agent";
import type { EnvironmentPort } from "@calcite/rpc";

export interface DaemonEnvironmentManagerOptions {
  desktopDriver: DesktopBridge;
  browserBridge?: BrowserBridge;
  getDesktopSettings: () => DesktopControlSettings;
  getWorkspaceDir: () => string;
  onEnvironmentChanged?: (summary: EnvironmentSnapshotSummary) => void;
}

export interface EmergencyStopEvent {
  reason: string;
  triggeredAt: number;
  active: boolean;
}

export type EmergencyStopListener = (event: EmergencyStopEvent) => void;

export interface DaemonEnvironmentManagerHandle {
  manager: ExecutionEnvironmentManager;
  port: EnvironmentPort;
  ensureDefaultHost(): Promise<void>;
  /** 幂等触发全局急停（重复触发不会重复广播，已急停态直接返回）。 */
  triggerGlobalEmergencyStop(reason?: string): Promise<void>;
  /** 解除全局急停并广播恢复事件（不自动补发旧输入）。 */
  resetGlobalEmergencyStop(): Promise<void>;
  /** 订阅全局急停事件，返回取消订阅函数。 */
  subscribeEmergencyStop(listener: EmergencyStopListener): () => void;
  /** 查询全局急停是否激活。 */
  isGlobalEmergencyStopped(): boolean;
}

export function createDaemonEnvironmentManager(
  opts: DaemonEnvironmentManagerOptions,
): DaemonEnvironmentManagerHandle {
  const manager = new ExecutionEnvironmentManager({
    getMaxConcurrentInstances: () => opts.getDesktopSettings().multiInstance?.maxConcurrentInstances ?? 4,
    onEnvironmentChanged: opts.onEnvironmentChanged,
  });

  manager.registerProvider(
    new HostDesktopProvider({
      bridge: opts.desktopDriver,
      getSettings: opts.getDesktopSettings,
      defaultWorkspaceDir: opts.getWorkspaceDir(),
    }),
  );

  if (opts.browserBridge) {
    manager.registerProvider(
      new BrowserContextProvider({
        fallbackBridge: opts.browserBridge,
        defaultWorkspaceDir: opts.getWorkspaceDir(),
      }),
    );
  }

  let defaultHostReady: Promise<void> | null = null;
  const ensureDefaultHost = async (): Promise<void> => {
    if (manager.get("host-default")) return;
    if (!defaultHostReady) {
      defaultHostReady = manager
        .create({
          id: "host-default",
          name: "宿主机桌面环境",
          kind: "host",
          workspaceDir: opts.getWorkspaceDir(),
          windowScope: opts.getDesktopSettings().defaultWindowScope || undefined,
        })
        .then(() => undefined)
        .catch(() => {
          defaultHostReady = null;
        });
    }
    await defaultHostReady;
  };

  const port: EnvironmentPort = {
    list: async () => {
      await ensureDefaultHost();
      return {
        environments: manager.list(),
        registeredKinds: manager.getRegisteredKinds(),
        emergencyStopped: manager.isEmergencyStopped(),
        maxConcurrentInstances: opts.getDesktopSettings().multiInstance?.maxConcurrentInstances ?? 4,
      };
    },
    create: async (input) => {
      await ensureDefaultHost();
      const kind = (input.kind as ExecutionEnvironmentKind) || "host";
      const req: CreateEnvironmentRequest = {
        kind,
        ...(typeof input.name === "string" && input.name.trim() ? { name: input.name.trim() } : {}),
        ...(typeof input.ownerAgentId === "string" ? { ownerAgentId: input.ownerAgentId } : {}),
        ...(typeof input.runId === "string" ? { runId: input.runId } : {}),
        ...(typeof input.windowScope === "string" ? { windowScope: input.windowScope } : {}),
        ...(typeof input.initialUrl === "string" ? { initialUrl: input.initialUrl } : {}),
        ...(input.cookiePolicy === "persistent" || input.cookiePolicy === "session" || input.cookiePolicy === "incognito"
          ? { cookiePolicy: input.cookiePolicy }
          : {}),
        workspaceDir: opts.getWorkspaceDir(),
      };
      const env = await manager.create(req);
      return manager.summarize(env);
    },
    observe: async ({ envId, windowTitle, includeElements }) => {
      await ensureDefaultHost();
      const obs = await manager.observeAs(envId, "human", {
        ...(windowTitle ? { windowTitle } : {}),
        includeElements: includeElements ?? false,
      });
      return {
        ok: true,
        envId,
        frame: obs.frame,
        imageDataUrl: obs.imageBase64 ? `data:${obs.frame.image.mimeType};base64,${obs.imageBase64}` : undefined,
        history: manager.getHistoryAs(envId, "human", 20),
      };
    },
    pause: async ({ envId, reason }) => {
      const ok = await manager.pause(envId, reason);
      const env = manager.get(envId);
      return { ok, ...(env ? { summary: manager.summarize(env) } : {}) };
    },
    resume: async ({ envId }) => {
      const ok = await manager.resume(envId);
      const env = manager.get(envId);
      return { ok, ...(env ? { summary: manager.summarize(env) } : {}) };
    },
    takeover: async ({ envId, reason }) => {
      const ok = await manager.enterTakeover(envId, reason);
      const env = manager.get(envId);
      return { ok, ...(env ? { summary: manager.summarize(env) } : {}) };
    },
    releaseTakeover: async ({ envId }) => {
      const ok = await manager.releaseTakeover(envId);
      const env = manager.get(envId);
      return { ok, ...(env ? { summary: manager.summarize(env) } : {}) };
    },
    dispose: async ({ envId }) => {
      if (envId === "host-default") {
        return { ok: false, error: "Cannot dispose default host desktop environment." };
      }
      const ok = await manager.dispose(envId);
      return { ok };
    },
  };

  const emergencyListeners = new Set<EmergencyStopListener>();
  let emergencyStopActive = false;

  const notifyEmergencyListeners = (event: EmergencyStopEvent): void => {
    for (const listener of [...emergencyListeners]) {
      try {
        listener(event);
      } catch {
        /* 单个订阅者异常不得阻断其他熔断接收方 */
      }
    }
  };

  const triggerGlobalEmergencyStop = async (reason = "manual"): Promise<void> => {
    if (emergencyStopActive && manager.isEmergencyStopped()) return;
    emergencyStopActive = true;
    await manager.emergencyStopAll(reason);
    notifyEmergencyListeners({
      reason,
      triggeredAt: Date.now(),
      active: true,
    });
  };

  const resetGlobalEmergencyStop = async (): Promise<void> => {
    if (!emergencyStopActive && !manager.isEmergencyStopped()) return;
    emergencyStopActive = false;
    await manager.resetEmergencyStop();
    notifyEmergencyListeners({
      reason: "reset",
      triggeredAt: Date.now(),
      active: false,
    });
  };

  const subscribeEmergencyStop = (listener: EmergencyStopListener): (() => void) => {
    emergencyListeners.add(listener);
    return () => {
      emergencyListeners.delete(listener);
    };
  };

  const isGlobalEmergencyStopped = (): boolean =>
    emergencyStopActive || manager.isEmergencyStopped();

  return {
    manager,
    port,
    ensureDefaultHost,
    triggerGlobalEmergencyStop,
    resetGlobalEmergencyStop,
    subscribeEmergencyStop,
    isGlobalEmergencyStopped,
  };
}
