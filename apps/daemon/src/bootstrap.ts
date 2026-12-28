/**
 * createCalciteDaemon —— 后端全域总装配（U01 宿主核薄装配层）。
 *
 * 通过 `DaemonModuleHost` 管理进程级与工作区级模块生命周期（顺序 init、失败逆序回滚、
 * 并发去重幂等逆序 close 与工作区切换通知），执行器工厂、RPC 端口与项目热切换逻辑均已下沉至
 * `apps/daemon/src/kernel/*`。
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { createAssistantInspectPorts, createWorkspaceFileReaders } from "./assistant-ports.ts";
import { createDaemonSubagentRuntime } from "./modules/assistant/assistant-agents-http.ts";
import { TeamRegistry } from "./governance/host.ts";
import { withGovernanceWorktreeRpc } from "./governance/host/rpc-ops-handlers.ts";
import { GovernanceWorktreePool } from "./governance/worktree-pool.ts";
import { attachManagedWorktreePool } from "./modules/runs/managed-run-bridge.ts";
import { ModelCallLedger } from "./governance/budget.ts";
import { resolveGovernanceTurnBudgetMs } from "./governance/run-budget.ts";
import { GovernanceRuntime } from "./governance-runtime.ts";
import {
  attachDaemonRouterDispatchMiddleware,
  createGovernanceModelRatesResolver,
  createGovernanceQuotaContextResolver,
  createWorkBrowserAppBridgeRuntime,
  resolveCopilotQuote,
  resolveDaemonBuildStamp,
  resolveQuotaContextForModel,
} from "./bootstrap-helpers.ts";
import {
  createDaemonEnvironmentManager,
  type DaemonEnvironmentManagerHandle,
} from "./execution-environment-manager.ts";
import { TerminalSessionManager } from "./terminal-session-manager.ts";
import { CollabTableStore } from "./collab-table-store.ts";
import { SystemCapabilitiesService } from "./system-capabilities.ts";
import { WorkspaceTriggerManager } from "./triggers/manager.ts";
import type {
  BrowserBridge,
  DesktopBridge,
  ExecutorFactoryV2,
  WorkspaceVcsPort,
} from "@calcite/contract";
import { SlotArchiveStore } from "@calcite/archive";
import { FileArtifactStore } from "@calcite/artifacts";
import {
  GraphCopilotService,
  AssistantService,
  AssistantAgentStore,
  AssistantSubagentRuntime,
  AssistantMemoryStore,
  AssistantSecretVaultStore,
  type SessionRunner,
  type AssistantInspectPorts,
} from "@calcite/copilot";
import { GraphEditor, GraphPackageStore } from "@calcite/graph";
import {
  AppSpecialistRuntime,
  AppSpecialistStore,
  CalciteDecisionService,
  CalciteModelService,
  CalcitePluginRegistry,
  ControlledAppGateway,
  GlobalKnowledgeLibrary,
  GlobalVaultStore,
  HostInputArbiter,
  VirtualStageManager,
  createCuaSpecialistObserver,
  createPiSpecialistTicketRunner,
  createSpecialistOnboardingService,
  createWindowsDesktopDriver,
  getGlobalMcpSecretResolver,
  resolveCalciteAgentDir,
  setGlobalMcpSecretResolver,
} from "@calcite/node-agent";
import type {
  AppSpecialistObserver,
  AppSpecialistTicketRunner,
  BrowserProxySyncTarget,
  MediaGeneratorFn,
  PiSessionFactory,
  SubgraphInvokeRequest,
  SubgraphInvokeResult,
  WorkBrowserHostPort,
} from "@calcite/node-agent";
import { PrefabRegistry } from "@calcite/prefab";
import {
  createRpcRouterV2,
  type GovernancePort,
  type ModelPort,
  type RpcRouterV2,
} from "@calcite/rpc";
import { SupervisionStore } from "@calcite/supervision";
import { WorkspaceCatalog } from "@calcite/store";
import { createWorkspaceVcs } from "@calcite/vcs";
import { CalciteDaemonServer } from "./server.ts";
import { DaemonEventHub } from "./event-hub.ts";
import { WorkspaceWriteLock } from "./write-lock.ts";
import { DaemonRunController } from "./run-controller.ts";
import { ProjectRegistry } from "./project-registry.ts";
import { MountRegistry } from "./mount-registry.ts";
import { ToolsMcpRegistry } from "./tools-mcp-registry.ts";
import {
  AppUpdaterService,
  type AppUpdaterServiceOptions,
  type UpdateInstallMode,
} from "./modules/updates/app-updater-service.ts";
import { createMediaGeneratorBridge } from "./media-provider-bridge.ts";
import { createSecretUriResolver } from "./modules/assistant/secret-uri-resolver.ts";
import { DaemonModuleHost } from "./kernel/module-host.ts";
import {
  createCopilotRunnerWithModelOverride,
  createExecutorFactories,
  createWorkspaceStreamHooks,
  mapEnabledMcpServers,
} from "./kernel/executor-factory-assembler.ts";
import {
  createBrowserPort,
  createCollabTablePort,
  createDaemonGovernancePort,
  createDecisionRouterPort,
  createDesktopPort,
  createTerminalPort,
  createToolsPort,
  createVaultProjectBridge,
  createWebAndScriptPorts,
  createWorkspaceCorePorts,
} from "./kernel/rpc-ports-assembler.ts";
import { createWorkspaceLifecycleController } from "./kernel/workspace-lifecycle.ts";

export interface CalciteDaemonOptions {
  workspaceDir: string;
  host?: string;
  port?: number;
  token?: string;
  /** 测试注入零 LLM 执行器工厂。 */
  executorFactory?: ExecutorFactoryV2;
  /** 测试注入零 LLM Copilot 会话工厂。 */
  copilotRunner?: SessionRunner;
  /** 测试注入零 LLM Pi 会话工厂（G22：真实执行器链路仍会注入治理回合）。 */
  piSessionFactory?: PiSessionFactory;
  /** G22：是否启用治理中央调度泵（默认 true）。 */
  governancePump?: boolean;
  /** W3-1：内置 Pi 内核目录（默认 ~/.calcite/agent，可 CALCITE_AGENT_DIR 覆写）。 */
  agentDir?: string;
  /** G22 测试：调度租约时长（默认 60s）。 */
  governanceLeaseMs?: number;
  /** G22：每个助手线程开单前的有界会话模型额度（微美元，默认 2,000,000 ≈ $2）。 */
  assistantSessionBudgetMicros?: number;
  /** G22：未显式注入 modelService 时是否启用模型调用预算。 */
  governanceModelBudget?: boolean;
  /** 注入/禁用内置 ModelService（null = 不启用）。 */
  modelService?: CalciteModelService | null;
  /** W4-1：同源静态托管目录（默认自动探测 apps/workbench/dist）。 */
  uiDistDir?: string;
  version?: string;
  heartbeatMs?: number;
  now?: () => number;
  /** W23-5：是否放行 Origin: null / file://（桌面壳开启，Web 托管默认关闭）。 */
  allowFileOrigin?: boolean;
  /** W23-6：构建戳透传至 /health 与 system.info。 */
  buildStamp?: Record<string, unknown>;
  /** 是否允许节点访问本机 MCP 仓库配置的 localhost/127.0.0.1 HTTP MCP（本机 Daemon 默认 true）。 */
  allowPrivateMcpNetwork?: boolean;
  /** 可选内嵌 WebView 浏览器桥接（Electron 桌面壳或测试注入）。 */
  browserBridge?: BrowserBridge;
  /** W29：可选工作浏览器实机宿主端口（Electron 专属标签页与独立窗口管理器）。 */
  workBrowserHost?: WorkBrowserHostPort;
  /** 可选本地桌面操控桥接（默认按宿主平台初始化 Windows 桌面驱动）。 */
  desktopBridge?: DesktopBridge;
  /** 可选媒体生成回调覆盖。 */
  mediaGenerator?: MediaGeneratorFn;
  /** 可选全局知识图书馆落盘目录覆写。 */
  knowledgeLibraryDir?: string;
  /** 可选全局 Obsidian 式多格式记忆知识仓库落盘目录覆写。 */
  vaultDir?: string;
  /** 测试注入：覆盖应用专员工单执行器。 */
  appSpecialistRunner?: AppSpecialistTicketRunner;
  /** 测试注入：覆盖应用专员实时观测器。 */
  appSpecialistObserver?: AppSpecialistObserver;
  /** 桌面壳钩子：应用级代理状态变更时同步内置浏览器分区代理配置。 */
  onBrowserProxyChange?: (target: BrowserProxySyncTarget) => void;
  /** W28：是否自动武装触发器定时泵与文件监听（默认 true）。 */
  triggerAutoStart?: boolean;
  /** W28：仅测试覆写：固定间隔触发最小秒数（默认 10）。 */
  triggerMinIntervalSec?: number;
  /** 是否启动内置本地回环代理网关（默认 true；测试隔离场景可显式传 false）。 */
  startProxyGateway?: boolean;
  /** 是否在后台异步预热宿主机能力探测（默认 true；测试隔离场景可显式传 false）。 */
  warmUpCapabilities?: boolean;
  /** 显式测试隔离开关：为 true 时将未指定 agentDir 隔离到 `<workspace>/.calcite/agent` 并默认关闭代理网关与能力预热。 */
  testIsolated?: boolean;
  /** 安装形态（installed / portable / dev），由 Electron 桌面壳或测试显式注入。 */
  installMode?: UpdateInstallMode;
  /** 更新源配置覆写（供测试或私有镜像站注入）。 */
  updateRepo?: string;
  updateApiBaseUrl?: string;
  /** 桌面壳注入的安全安装包拉起回调（负责拉起安装器并在必要时优雅退出应用）。 */
  onLaunchUpdateInstaller?: AppUpdaterServiceOptions["onLaunchInstaller"];
}

/** 与单个真实工作区绑定的全部实例（W6-2 热切换的最小单位）。 */
interface WorkspaceBundle {
  teams: TeamRegistry;
  workspaceDir: string;
  catalog: WorkspaceCatalog;
  prefabs: PrefabRegistry;
  packageStore: GraphPackageStore;
  editor: GraphEditor;
  vcs: WorkspaceVcsPort;
  archive: SlotArchiveStore;
  artifacts: FileArtifactStore;
  supervision: SupervisionStore;
  copilotRunner: SessionRunner;
  subagentStore: AssistantAgentStore;
  subagentRuntime: AssistantSubagentRuntime;
  copilotService: GraphCopilotService;
  assistantService: AssistantService;
  executorFactory: ExecutorFactoryV2;
  controller: DaemonRunController;
  governance: GovernanceRuntime;
  mounts: MountRegistry;
  triggers: WorkspaceTriggerManager;
}

export interface CalciteDaemon {
  readonly teams: TeamRegistry;
  server: CalciteDaemonServer;
  router: RpcRouterV2;
  eventHub: DaemonEventHub;
  controller: DaemonRunController;
  readonly governance: GovernanceRuntime;
  readonly triggers: WorkspaceTriggerManager;
  workspaceDir: string;
  activeProjectId: string;
  projects: ProjectRegistry;
  knowledgeLibrary: GlobalKnowledgeLibrary;
  vault: GlobalVaultStore;
  appGateway: ControlledAppGateway;
  appSpecialists: AppSpecialistRuntime;
  capabilities: SystemCapabilitiesService;
  /** 在线更新与版本管理服务。 */
  updater: AppUpdaterService;
  /** D-12：托管执行环境管理器句柄（供宿主核与后续执行器接线复用）。 */
  readonly environmentManager?: DaemonEnvironmentManagerHandle;
  address: { host: string; port: number; token: string };
  lockFile: string;
  emergencyStopDesktop: (reason?: string) => void;
  getTerminalReplay?: (sessionId: string) => { rawBuffer: string; rawSeq: number } | null;
  close: (reason?: string) => Promise<void>;
}

export async function createCalciteDaemon(opts: CalciteDaemonOptions): Promise<CalciteDaemon> {
  if (typeof opts.workspaceDir !== "string" || opts.workspaceDir.length === 0) {
    throw new Error("createCalciteDaemon 需要非空 workspaceDir");
  }
  const initialWorkspaceDir = resolve(opts.workspaceDir);
  const moduleHost = new DaemonModuleHost();
  const hub = new DaemonEventHub();
  const lock = new WorkspaceWriteLock();
  let resolvedBaseUrl = () => `http://${opts.host ?? "127.0.0.1"}:${opts.port ?? 0}`;
  let governanceStartProxy: ((raw: unknown) => Promise<{ orderId: string; revision: number }>) | undefined;

  const hasEnvAgentDir =
    typeof process.env.CALCITE_AGENT_DIR === "string" &&
    process.env.CALCITE_AGENT_DIR.trim().length > 0;
  const inNodeTest = typeof process.env.NODE_TEST_CONTEXT === "string";
  const implicitTestIsolation =
    opts.testIsolated === undefined &&
    opts.agentDir === undefined &&
    !hasEnvAgentDir &&
    inNodeTest;
  const isolated = opts.testIsolated ?? implicitTestIsolation;
  const isAgentDirIsolated =
    opts.agentDir !== undefined || hasEnvAgentDir || isolated;
  const agentDir = resolveCalciteAgentDir(
    opts.agentDir ?? (isolated ? join(initialWorkspaceDir, ".calcite", "agent") : undefined),
  );
  const shouldStartProxyGateway = opts.startProxyGateway ?? (!isolated && !inNodeTest);
  const shouldWarmUpCapabilities = opts.warmUpCapabilities ?? (!isolated && !inNodeTest);
  const initialVcsPromise = existsSync(initialWorkspaceDir)
    ? createWorkspaceVcs(initialWorkspaceDir)
    : undefined;
  initialVcsPromise?.catch(() => undefined);

  const ownsModelService = opts.modelService === undefined;
  const modelService = opts.modelService === null
    ? undefined
    : (opts.modelService ?? (await CalciteModelService.create({ agentDir })));
  const effectiveAgentDir = modelService?.agentDir ?? agentDir;
  let unsubscribeBrowserProxy: (() => void) | undefined;

  await moduleHost.registerAndInit({
    id: "model-proxy",
    init: async () => {
      if (!modelService) return;
      if (shouldStartProxyGateway) {
        await modelService.startLocalProxyGateway().catch(() => {});
      }
      if (opts.onBrowserProxyChange) {
        const notifyBrowserProxy = () => {
          try {
            opts.onBrowserProxyChange?.(modelService.getNetworkProxyRouter().getBrowserProxyConfig());
          } catch {
            /* ignore */
          }
        };
        unsubscribeBrowserProxy = modelService.getNetworkProxyRouter().onChange(notifyBrowserProxy);
        notifyBrowserProxy();
      }
    },
    close: () => {
      const unsub = unsubscribeBrowserProxy;
      unsubscribeBrowserProxy = undefined;
      unsub?.();
      if (ownsModelService) {
        return modelService?.getNetworkProxyRouter().close();
      }
      return undefined;
    },
  });

  const registry = new ProjectRegistry({ agentDir, ...(opts.now ? { now: opts.now } : {}) });
  const toolsRegistry = new ToolsMcpRegistry(agentDir);
  const browserBridge = opts.browserBridge;
  const knowledgeLibraryDir =
    opts.knowledgeLibraryDir ??
    (isAgentDirIsolated ? join(effectiveAgentDir, "knowledge") : undefined);
  const vaultDir =
    opts.vaultDir ??
    (isAgentDirIsolated ? join(effectiveAgentDir, "vault") : undefined);
  const knowledgeLibrary = new GlobalKnowledgeLibrary(knowledgeLibraryDir);
  const vault = new GlobalVaultStore(vaultDir);

  const ownsDesktopDriver = opts.desktopBridge === undefined;
  const desktopDriver = (opts.desktopBridge ??
    createWindowsDesktopDriver({
      getSettings: () => toolsRegistry.getDesktopSettings(),
    })) as DesktopBridge & { dispose?: () => void };

  await moduleHost.registerAndInit({
    id: "desktop-driver",
    close: () => {
      if (ownsDesktopDriver) desktopDriver.dispose?.();
    },
  });

  const appGateway = new ControlledAppGateway({
    isEmergencyStopped: () => desktopDriver.getStatus().emergencyStopped,
  });
  const decisionService = new CalciteDecisionService({ agentDir: effectiveAgentDir });
  const listEnabledMcpServers = () => mapEnabledMcpServers(toolsRegistry);
  const resolveCuaServer = () =>
    listEnabledMcpServers().find((s) => /^cua[-_]?driver$/i.test(s.id) || /^cua[-_]?driver$/i.test(s.name));
  const appSpecialistStore = new AppSpecialistStore(effectiveAgentDir);
  const assistantSecretVault = new AssistantSecretVaultStore(effectiveAgentDir, ...(opts.now ? [{ now: opts.now }] : []));
  const secretUriResolver = createSecretUriResolver(assistantSecretVault);
  const assistantMemoryVault = new AssistantMemoryStore(effectiveAgentDir, ...(opts.now ? [{ now: opts.now }] : []));
  const hostInputArbiter = new HostInputArbiter();
  const stageManager = new VirtualStageManager({ agentDir: effectiveAgentDir, inputArbiter: hostInputArbiter });

  let ownedCuaObserver: ReturnType<typeof createCuaSpecialistObserver> | undefined;
  let active!: WorkspaceBundle;
  let activeInitialized = false;
  let activeProjectId = "";

  try {
    await moduleHost.registerAndInit({
      id: "mcp-secret-resolver",
      init: () => {
        setGlobalMcpSecretResolver(secretUriResolver.resolveString);
      },
      close: () => {
        if (getGlobalMcpSecretResolver() === secretUriResolver.resolveString) {
          setGlobalMcpSecretResolver(undefined);
        }
      },
    });
    await moduleHost.registerAndInit({
      id: "virtual-stage",
      init: () => {
        void stageManager.reconcileStaleOnBoot().catch(() => {});
      },
      close: () => stageManager.dispose(),
    });

    const onboardingService = createSpecialistOnboardingService({
      stageManager,
      vault,
      agentDir: effectiveAgentDir,
      ...(modelService ? { modelService } : {}),
      resolveCuaServer,
      listMcpServers: listEnabledMcpServers,
      appGateway,
      getWorkspaceDir: () => (activeInitialized ? active.workspaceDir : initialWorkspaceDir),
    });
    const resolvedObserver =
      opts.appSpecialistObserver ??
      (ownedCuaObserver = createCuaSpecialistObserver({
        resolveCuaServer,
        appGateway,
        stageManager,
        getWorkspaceDir: () => (activeInitialized ? active.workspaceDir : initialWorkspaceDir),
      }));
    if (ownedCuaObserver) {
      await moduleHost.registerAndInit({
        id: "cua-observer",
        close: () => ownedCuaObserver?.dispose(),
      });
    }

    const appSpecialists = new AppSpecialistRuntime({
      store: appSpecialistStore,
      appGateway,
      stageManager,
      onboarding: onboardingService,
      isEmergencyStopped: () => desktopDriver.getStatus().emergencyStopped,
      executeTicket:
        opts.appSpecialistRunner ??
        createPiSpecialistTicketRunner({
          ...(modelService ? { modelService } : {}),
          resolveCuaServer,
          listMcpServers: listEnabledMcpServers,
          getToolMetadataOverrides: () => toolsRegistry.getToolMetadataOverrides(),
          appGateway,
          stageManager,
          inputArbiter: hostInputArbiter,
          knowledgeLibrary,
          vault,
          agentDir: effectiveAgentDir,
          getWorkspaceDir: () => (activeInitialized ? active.workspaceDir : initialWorkspaceDir),
        }),
      observeApp: resolvedObserver,
      ...(opts.now ? { now: opts.now } : {}),
    });

    const capabilitiesService = new SystemCapabilitiesService({
      toolsRegistry,
      desktopDriver,
      getDesktopSettings: () => toolsRegistry.getDesktopSettings(),
      appGateway,
      stageManager,
    });
    if (shouldWarmUpCapabilities) {
      capabilitiesService.warmUpInBackground();
    }

    const initialProject = registry.registerOrTouch(initialWorkspaceDir);
    registry.pruneMissing(initialProject.id);
    activeProjectId = initialProject.id;

    let daemonEnvManagerRef: DaemonEnvironmentManagerHandle | undefined;
    let terminalManagerRef: TerminalSessionManager | undefined;

    const buildWorkspaceBundle = async (
      dir: string,
      prefetchedVcs?: Promise<WorkspaceVcsPort>,
    ): Promise<WorkspaceBundle> => {
      const catalog = new WorkspaceCatalog(dir);
      catalog.init();
      catalog.refreshGraphMeta();
      const mounts = new MountRegistry(dir);
      const prefabs = new PrefabRegistry({ workspaceDir: dir });
      prefabs.loadAll();
      const packageStore = new GraphPackageStore(dir);
      const editor = new GraphEditor({ store: packageStore, prefabs });
      const vcs = await (prefetchedVcs ?? createWorkspaceVcs(dir));
      const archive = new SlotArchiveStore({ workspaceDir: dir, vcs });
      const artifactsDir = join(dir, ".calcite", "artifacts");
      const artifacts = new FileArtifactStore(artifactsDir);
      const supervision = new SupervisionStore(join(dir, ".calcite", "supervision"));

      let subgraphRunner: ((req: SubgraphInvokeRequest) => Promise<SubgraphInvokeResult>) | undefined;
      let controllerForBridge: DaemonRunController | undefined;
      let assistantServiceForExecutor: AssistantService | undefined;
      let governanceRuntime: GovernanceRuntime | undefined;
      let triggersForAssistant: WorkspaceTriggerManager | undefined;

      const workBrowserAppBridge = createWorkBrowserAppBridgeRuntime(hub, () => controllerForBridge);
      const userAppsDirForPlugins = process.env.CALCITE_USER_APPS_DIR?.trim() || undefined;
      const pluginRegistry = new CalcitePluginRegistry({
        workspaceDir: dir,
        ...(userAppsDirForPlugins ? { userAppsDir: userAppsDirForPlugins } : {}),
      });

      const mediaGenerator =
        opts.mediaGenerator ??
        (modelService
          ? createMediaGeneratorBridge({
              modelService,
              resolveSecretString: secretUriResolver.resolveString,
            })
          : undefined);
      const { executorFactory, executorFactoryWithDepth, resolveMountUri } = createExecutorFactories({
        effectiveAgentDir,
        modelService,
        modelServiceDisabledExplicitly: opts.modelService === null,
        mediaGenerator,
        piSessionFactory: opts.piSessionFactory,
        injectedExecutorFactory: opts.executorFactory,
        streamHooks: createWorkspaceStreamHooks(hub, modelService),
        mounts,
        toolsRegistry,
        allowPrivateMcpNetwork: opts.allowPrivateMcpNetwork ?? true,
        browserBridge,
        ...(opts.workBrowserHost ? { workBrowserHost: opts.workBrowserHost } : {}),
        workBrowserAppBridge,
        desktopDriver,
        knowledgeLibrary,
        vault,
        appGateway,
        appSpecialists,
        decisionService,
        pluginRegistry,
        resolveSecretString: secretUriResolver.resolveString,
        getSubgraphRunner: () => subgraphRunner,
        getAssistantService: () => assistantServiceForExecutor,
        getGovernanceRuntime: () => governanceRuntime,
      });

      const copilotRunner = createCopilotRunnerWithModelOverride({
        workspaceDir: dir,
        modelService,
        injectedRunner: opts.copilotRunner,
      });
      const copilotService = new GraphCopilotService({
        store: packageStore,
        prefabs,
        runner: copilotRunner,
        ...(opts.now ? { now: opts.now } : {}),
      });
      const controller = new DaemonRunController({
        vault,
        workspaceDir: dir,
        catalog,
        packageStore,
        prefabs,
        editor,
        archive,
        artifacts,
        supervision,
        hub,
        lock,
        vcs,
        executorFactory,
        executorFactoryWithDepth,
        ...(!opts.piSessionFactory && opts.modelService !== null
          ? { attentionEvaluator: (req) => decisionService.evaluateAttentionJoin(req) }
          : {}),
        resolveMountUri,
        artifactExportRootDir: artifactsDir,
        copilot: {
          propose: (graphId, prompt) => copilotService.proposeFromPrompt(graphId, prompt),
          repair: (graphId, diagnostics) => copilotService.proposeRepair(graphId, (diagnostics ?? []) as never),
          explain: (graphId) => copilotService.explainGraph(graphId),
        },
        onManagedRunEnd: (domain) => governanceRuntime?.wake(domain),
        ...(modelService ? { modelService } : {}),
        ...(opts.executorFactory ? { skipModelPrecheck: true } : {}),
        ...(opts.now ? { now: opts.now } : {}),
      });
      controllerForBridge = controller;
      subgraphRunner = (req) => controller.executeSubgraph(req.runId, req.branchId, undefined, req, req.depth);
      await controller.reconcileOnBoot();

      const readers = createWorkspaceFileReaders({ mounts });
      const bundleCollabStore = new CollabTableStore(() => dir);
      const { store: subagentStore, runtime: subagentRuntime, warmUpExternalClis } = createDaemonSubagentRuntime({
        workspaceDir: dir,
        agentDir: effectiveAgentDir,
        runner: copilotRunner,
        resolveSecretString: secretUriResolver.resolveString,
        ...(opts.now ? { now: opts.now } : {}),
      });
      if (shouldWarmUpCapabilities) {
        warmUpExternalClis();
      }
      const assistantInspect: AssistantInspectPorts = {
        ...createAssistantInspectPorts({
          workspaceDir: dir,
          controller,
          mounts,
          prefabs,
          modelServiceEnabled: modelService !== undefined,
          readers,
          toolsRegistry,
          collabTableStore: bundleCollabStore,
          getTriggers: () => triggersForAssistant,
          capabilitiesService,
          getEnvironmentManager: () => daemonEnvManagerRef,
          getTerminalManager: () => terminalManagerRef,
          secretVault: assistantSecretVault,
          assistantMemory: assistantMemoryVault,
        }),
        vault,
        knowledgeLibrary,
        appSpecialists,
        subagents: subagentRuntime,
      };

      const modelCalls = ModelCallLedger.open(dir);
      const sessionBudgetEnabled = opts.modelService === null
        ? false
        : opts.modelService !== undefined
          ? true
          : opts.governanceModelBudget === true;
      const governanceModelBudgetEnabled = opts.governanceModelBudget === true;
      const copilotQuote = resolveCopilotQuote(modelService, sessionBudgetEnabled);

      // F-01：共享 ProviderAvailabilityService，保证助手会话与治理调度同源熔断。
      const sharedAvailability = modelService?.getAvailabilityService();

      const assistantService = new AssistantService({
        workspaceDir: dir,
        store: packageStore,
        prefabs,
        sessionRunner: copilotRunner,
        inspect: assistantInspect,
        publish: (threadId, ev) => hub.publishAssistantEvent(threadId, ev as unknown as Record<string, unknown>),
        ...(sharedAvailability
          ? {
              availability: sharedAvailability,
              resolveQuotaContext: (override) =>
                resolveQuotaContextForModel(modelService, override ?? {}, "copilot"),
            }
          : {}),
        governance: {
          host: ({ threadId, domain }) => {
            if (governanceRuntime === undefined) throw new Error("治理运行时尚未就绪");
            return governanceRuntime.assistantHost(threadId, domain);
          },
          autoSchedule: true,
          maxTurnsPerWake: 6,
          onThreadIdle: ({ domain }) => {
            governanceRuntime?.wake(domain);
          },
          turnTimeoutMs: resolveGovernanceTurnBudgetMs(),
        },
        ...(copilotQuote !== undefined
          ? {
              modelCalls,
              sessionAllowanceMicros: opts.assistantSessionBudgetMicros ?? 2_000_000,
              modelRates: copilotQuote.rates,
              maxOutputTokens: copilotQuote.maxOutputTokens,
            }
          : {}),
        ...(opts.now ? { now: opts.now } : {}),
      });
      assistantServiceForExecutor = assistantService;

      const worktreePool = new GovernanceWorktreePool({
        workspaceDir: dir,
        ...(opts.now ? { now: opts.now } : {}),
      });
      attachManagedWorktreePool(lock, worktreePool);
      void worktreePool.recoverLeasesOnBoot().catch(() => undefined);

      const teams = new TeamRegistry({
        mounts,
        vault,
        agentDir: effectiveAgentDir,
        workspaceDir: dir,
        controller,
        packageStore,
        archive,
        prefabs,
        editor,
        ...(sharedAvailability ? { availability: sharedAvailability } : {}),
        ...(opts.now ? { now: opts.now } : {}),
        ...(opts.governanceLeaseMs !== undefined ? { schedulerTtlMs: opts.governanceLeaseMs } : {}),
      });
      teams.setWorktreePool(
        worktreePool,
        () => lock.acquire("__worktree_land__", { mode: "write", queue: true }),
      );
      const governance = new GovernanceRuntime({
        workspaceDir: () => dir,
        enabled: opts.governancePump !== false,
        teams: () => teams,
        packageStore: () => packageStore,
        prefabs: () => prefabs,
        archive: () => archive,
        catalog: () => catalog,
        executorFactory: () => executorFactory,
        assistant: () => assistantService,
        onCancelManagedRuns: ({ runIds }) => {
          const activeSet = new Set(controller.listActiveRunIds());
          for (const runId of runIds) {
            if (!activeSet.has(runId)) continue;
            void controller.cancel(runId).catch(() => undefined);
          }
        },
        ...(modelService
          ? {
              getCommanderDefault: () => modelService.getCommanderDefault(),
              resolveGovernanceModel: (params) => modelService.resolveModelForGovernanceRole(params),
            }
          : {}),
        ...(sharedAvailability
          ? {
              availability: sharedAvailability,
              resolveQuotaContext: createGovernanceQuotaContextResolver({
                modelService,
                assistantService,
                packageStore,
                prefabs,
              }),
            }
          : {}),
        modelCalls,
        modelRates: governanceModelBudgetEnabled
          ? createGovernanceModelRatesResolver({ modelService, packageStore, prefabs })
          : undefined,
        turnBudgetMs: resolveGovernanceTurnBudgetMs(),
        publish: (event) => {
          hub.publishGraphEvent(event.rootGraphId, {
            seq: 0,
            type: "governance_changed",
            timestamp: Date.now(),
            data: {
              rootGraphId: event.rootGraphId,
              branchId: event.branchId,
              seq: event.seq,
              orderId: event.orderId,
              revision: event.revision,
            },
          });
        },
      });
      governanceRuntime = governance;
      governance.attachAssistant(assistantService);
      await governance.start();

      const triggers = new WorkspaceTriggerManager({
        workspaceDir: dir,
        catalog,
        packageStore,
        prefabs,
        editor,
        controller,
        hub,
        assistantService,
        mounts,
        governanceStart: (raw) =>
          governanceStartProxy
            ? governanceStartProxy(raw)
            : Promise.reject(new Error("治理运行时尚未就绪")),
        getBaseUrl: () => resolvedBaseUrl(),
        onTriggersChanged: (ev) => hub.publishTriggersEvent(ev as unknown as Record<string, unknown>),
        ...(opts.now ? { now: opts.now } : {}),
        ...(opts.triggerAutoStart !== undefined ? { autoStart: opts.triggerAutoStart } : {}),
        ...(opts.triggerMinIntervalSec !== undefined ? { minIntervalSec: opts.triggerMinIntervalSec } : {}),
      });
      triggers.start();
      triggersForAssistant = triggers;

      return {
        teams,
        workspaceDir: dir,
        catalog,
        prefabs,
        packageStore,
        editor,
        vcs,
        archive,
        artifacts,
        supervision,
        copilotRunner,
        subagentStore,
        subagentRuntime,
        copilotService,
        assistantService,
        executorFactory,
        controller,
        governance,
        mounts,
        triggers,
      };
    };

    active = await buildWorkspaceBundle(initialWorkspaceDir, initialVcsPromise);
    activeInitialized = true;
    await moduleHost.registerAndInit({
      id: "workspace-bundle",
      close: async () => {
        if (!activeInitialized) return;
        await active.triggers.close();
        await active.governance.close();
        await active.teams.close();
      },
    });

    const corePorts = createWorkspaceCorePorts(() => active);
    const modelPort: ModelPort | undefined = modelService
      ? {
          listProviders: () => active.controller.modelListProviders(),
          listModels: (providerId?: string, onlyConfigured?: boolean, onlyLoaded?: boolean) =>
            active.controller.modelListModels(providerId, onlyConfigured, onlyLoaded),
          setProviderKey: (providerId: string, apiKey: string) => active.controller.modelSetProviderKey(providerId, apiKey),
          removeProviderKey: (providerId: string) => active.controller.modelRemoveProviderKey(providerId),
          upsertCustomProvider: (input: unknown) => active.controller.modelUpsertCustomProvider(input),
          deleteCustomProvider: (providerId: string) => active.controller.modelDeleteCustomProvider(providerId),
          testConnection: (providerId: string, modelId?: string, timeoutMs?: number) =>
            active.controller.modelTestConnection(providerId, modelId, timeoutMs),
          setDefaults: (patch: unknown) => active.controller.modelSetDefaults(patch),
          discoverRemoteModels: (input: unknown) => active.controller.modelDiscoverRemote(input),
          setLoadedModels: (providerId: string, modelIds: string[]) =>
            active.controller.modelSetLoadedModels(providerId, modelIds),
          rankings: (input) => modelService.rankingsAction(input),
          listAccountChannels: () => modelService.listAccountChannels(),
          oauthStart: (input) => modelService.oauthStart(input),
          oauthStatus: (sessionId) => modelService.oauthStatus(sessionId),
          oauthSubmit: (sessionId, value) => modelService.oauthSubmit(sessionId, value),
          oauthCancel: (sessionId) => modelService.oauthCancel(sessionId),
          oauthLogout: (providerId) => modelService.oauthLogout(providerId),
          importLocalCliAuth: (input) => modelService.importLocalCliAuth(input),
          getNetworkProxyState: (refreshSystem) => modelService.getNetworkProxyState(refreshSystem),
          setNetworkProxyConfig: (patch) => modelService.setNetworkProxyConfig(patch as never),
          refreshSystemProxy: () => modelService.refreshSystemProxy(),
          probeNetworkChannels: (input) => modelService.probeNetworkChannels(input),
          detectBuiltinProxyCore: () => modelService.detectBuiltinProxyCore(),
          importBuiltinProxyCore: (input) => modelService.importBuiltinProxyCore(input),
          installBuiltinProxyCore: (input) => modelService.installBuiltinProxyCore(input),
          upsertProxySubscription: (input) => modelService.upsertProxySubscription(input),
          refreshProxySubscription: (input) => modelService.refreshProxySubscription(input),
          removeProxySubscription: (input) => modelService.removeProxySubscription(input),
          selectProxyTunnelNode: (input) => modelService.selectProxyTunnelNode(input),
          probeProxyTunnelNodes: (input) => modelService.probeProxyTunnelNodes(input),
        }
      : undefined;

    const { projectPort } = createWorkspaceLifecycleController({
      registry,
      getActive: () => active,
      getActiveProjectId: () => activeProjectId,
      buildBundle: (dir) => buildWorkspaceBundle(dir),
      commitActive: async (nextBundle, projectId) => {
        active = nextBundle;
        activeProjectId = projectId;
        await moduleHost.notifyWorkspaceSwitch(nextBundle.workspaceDir, projectId);
      },
    });

    const daemonEnvManager = createDaemonEnvironmentManager({
      desktopDriver,
      ...(browserBridge ? { browserBridge } : {}),
      getDesktopSettings: () => toolsRegistry.getDesktopSettings(),
      getWorkspaceDir: () => active.workspaceDir,
    });
    daemonEnvManagerRef = daemonEnvManager;
    const terminalManager = new TerminalSessionManager({
      getDefaultWorkspaceDir: () => active.workspaceDir,
      getExtraEnv: () =>
        modelService ? modelService.getNetworkProxyRouter().getSubprocessProxyEnv("terminal") : {},
      onPtyFrame: (sessionId, frame) => {
        hub.publishTerminalEvent(sessionId, frame as unknown as Record<string, unknown>);
      },
    });
    terminalManagerRef = terminalManager;
    await moduleHost.registerAndInit({
      id: "terminal-sessions",
      close: () => terminalManager.disposeAll(),
    });

    const collabTableStore = new CollabTableStore(() => active.workspaceDir);
    const { web: webPort, script: scriptPort } = createWebAndScriptPorts({
      getActive: () => active,
      effectiveAgentDir,
      browserBridge,
    });
    const governancePort = withGovernanceWorktreeRpc(createDaemonGovernancePort(() => active, hub), {
      teamFor: (domain) => active.governance.teamFor(domain),
      hasGraph: (rootGraphId) => {
        try { return active.packageStore.loadTopology(rootGraphId) !== undefined; } catch { return false; }
      },
      publish: (event) => {
        hub.publishGraphEvent(event.rootGraphId, {
          seq: 0, type: "governance_changed", timestamp: Date.now(),
          data: {
            rootGraphId: event.rootGraphId, branchId: event.branchId,
            seq: event.seq, orderId: event.orderId, revision: event.revision,
          },
        });
        active.governance.wake({ rootGraphId: event.rootGraphId, branchId: event.branchId });
      },
    });

    const router = createRpcRouterV2({
      workspaceDir: initialWorkspaceDir,
      getWorkspaceDir: () => active.workspaceDir,
      ...(opts.version ? { version: opts.version } : {}),
      getVcsKind: () => active.controller.currentVcsKind(),
      ...corePorts,
      ...(modelPort ? { model: modelPort } : {}),
      project: projectPort,
      tools: createToolsPort(toolsRegistry),
      browser: createBrowserPort(browserBridge),
      desktop: createDesktopPort({
        desktopDriver,
        appGateway,
        appSpecialists,
        stageManager,
        daemonEnvManager,
      }),
      env: daemonEnvManager.port,
      terminal: createTerminalPort(terminalManager, () => active.workspaceDir),
      collabTable: createCollabTablePort(collabTableStore),
      web: webPort,
      script: scriptPort,
      governance: governancePort,
      knowledge: knowledgeLibrary,
      vault,
      vaultProjectBridge: createVaultProjectBridge(() => active.workspaceDir, vault, collabTableStore),
      ...(modelService
        ? {
            agentDir,
            getModelInfo: async () => {
              const list = await modelService.listProviders();
              const d = modelService.getDefaults();
              return {
                configuredProviders: list.filter((p) => p.configured).length,
                ...(d.defaultProviderId && d.defaultModelId
                  ? { defaultModel: { providerId: d.defaultProviderId, modelId: d.defaultModelId } }
                  : {}),
                ...(d.copilotProviderId && d.copilotModelId
                  ? { copilotModel: { providerId: d.copilotProviderId, modelId: d.copilotModelId } }
                  : {}),
                ...(d.thinkingLevel ? { thinkingLevel: d.thinkingLevel } : {}),
                commanderDefault: d.commanderDefault ?? null,
              };
            },
          }
        : {}),
      systemGc: (p: { maxTrashAgeMs?: number; dryRun?: boolean }) =>
        active.controller.systemGc(p.maxTrashAgeMs ?? 24 * 60 * 60 * 1000, p.dryRun ?? false),
      systemCapabilities: (p: { refresh?: boolean }) =>
        capabilitiesService.probe({ refresh: Boolean(p.refresh) }),
      appSpecialists,
      decision: createDecisionRouterPort(decisionService),
      supervisionStore: active.supervision,
      getSupervisionStore: () => active.supervision,
    });

    const resolvedBuildStamp = resolveDaemonBuildStamp(opts.buildStamp);
    const appUpdater = new AppUpdaterService({
      agentDir: effectiveAgentDir,
      ...(opts.version ? { currentVersion: opts.version } : {}),
      ...(opts.installMode ? { installMode: opts.installMode } : {}),
      ...(opts.updateRepo ? { repo: opts.updateRepo } : {}),
      ...(opts.updateApiBaseUrl ? { apiBaseUrl: opts.updateApiBaseUrl } : {}),
      buildStamp: resolvedBuildStamp,
      ...(opts.onLaunchUpdateInstaller ? { onLaunchInstaller: opts.onLaunchUpdateInstaller } : {}),
      ...(opts.now ? { now: opts.now } : {}),
      ...(modelService
        ? {
            runWithNetworkContext: <T>(fn: () => Promise<T>): Promise<T> =>
              modelService.getNetworkProxyRouter().runWithContext(
                { providerId: "github" },
                fn,
              ),
          }
        : {}),
    });
    await moduleHost.registerAndInit({
      id: "app-updater",
      close: () => appUpdater.dispose(),
    });
    attachDaemonRouterDispatchMiddleware({
      router,
      governancePort,
      assistantSecretVault,
      assistantMemoryVault,
      capabilitiesService,
      resolvedBuildStamp,
    });

    const server = new CalciteDaemonServer({
      workspace: initialWorkspaceDir,
      host: opts.host,
      port: opts.port,
      token: opts.token,
      router,
      hub,
      version: opts.version,
      heartbeatMs: opts.heartbeatMs,
      ...(opts.uiDistDir !== undefined ? { uiDistDir: opts.uiDistDir } : {}),
      ...(opts.allowFileOrigin !== undefined ? { allowFileOrigin: opts.allowFileOrigin } : {}),
      buildStamp: resolvedBuildStamp,
      eventsAfter: (runId, afterSeq) => active.controller.eventsAfter(runId, afterSeq),
      terminalReplay: (sessionId) => {
        const snap = terminalManager.getReplay(sessionId);
        return snap ? { rawBuffer: snap.rawBuffer, rawSeq: snap.rawSeq } : null;
      },
      activeRunIds: () => active.controller.listActiveRunIds(),
      onPauseRun: (runId) => active.controller.prepareShutdown(runId),
      getMountRegistry: () => active.mounts,
      getWorkspaceDir: () => active.workspaceDir,
      getAssistantService: () => active.assistantService,
      getSubagentStore: () => active.subagentStore,
      getSubagentRuntime: () => active.subagentRuntime,
      getAppUpdater: () => appUpdater,
      onWebhook: (triggerId, req) => active.triggers.handleWebhook(triggerId, req),
    });

    governanceStartProxy = (raw) => governancePort.start(raw as Parameters<GovernancePort["start"]>[0]);
    const address = await server.start();
    await moduleHost.registerAndInit({
      id: "http-server",
      close: (reason) => server.close(reason),
    });
    resolvedBaseUrl = () => `http://${address.host}:${address.port}`;

    return {
      server,
      router,
      eventHub: hub,
      get teams() {
        return active.teams;
      },
      get controller() {
        return active.controller;
      },
      get governance() {
        return active.governance;
      },
      get triggers() {
        return active.triggers;
      },
      get workspaceDir() {
        return active.workspaceDir;
      },
      get activeProjectId() {
        return activeProjectId;
      },
      projects: registry,
      knowledgeLibrary,
      vault,
      appGateway,
      appSpecialists,
      capabilities: capabilitiesService,
      updater: appUpdater,
      environmentManager: daemonEnvManager,
      address,
      lockFile: server.lockFilePath,
      emergencyStopDesktop: (reason?: string) => {
        desktopDriver.emergencyStop(reason);
        appGateway.rejectAllQueued(reason ?? "manual");
        appSpecialists.handleEmergencyStop(reason ?? "manual");
        void stageManager.unstageAll().catch(() => {});
        void daemonEnvManager.manager.emergencyStopAll(reason);
      },
      getTerminalReplay: (sessionId: string) => {
        const snap = terminalManager.getReplay(sessionId);
        return snap ? { rawBuffer: snap.rawBuffer, rawSeq: snap.rawSeq } : null;
      },
      close: (reason?: string) => moduleHost.close(reason),
    };
  } catch (initErr) {
    await moduleHost.close("init_failed");
    throw initErr;
  }
}
