/**
 * @calcite/daemon —— 本地守护进程（HTTP JSON-RPC + SSE + 鉴权 + 写锁）。
 *
 * 导出：CalciteDaemonServer / DaemonEventHub / WorkspaceWriteLock 与 CLI 启动辅助。
 */
import { createRpcRouterV2, type RpcV2Deps } from "@calcite/rpc";
import { CalciteDaemonServer, type DaemonServerOptions } from "./server.ts";
import { DaemonEventHub } from "./event-hub.ts";
import { WorkspaceWriteLock } from "./write-lock.ts";

export { CalciteDaemonServer, type DaemonServerOptions } from "./server.ts";
export { countTextLines, sliceTextLines, splitTextLines, type TextLineSlice } from "./text-slice.ts";
export { ProjectRegistry, type ProjectRegistryOptions, type ProjectSummary } from "./project-registry.ts";
export { DaemonEventHub } from "./event-hub.ts";
export type { WriteFrameFn, DiskReplayFn } from "./event-hub.ts";
export { WorkspaceWriteLock, type WriteLockAcquireOptions } from "./write-lock.ts";
export { DaemonRunController, type DaemonRunControllerDeps } from "./run-controller.ts";
export { createCalciteDaemon, type CalciteDaemon, type CalciteDaemonOptions } from "./bootstrap.ts";
export {
  AppUpdaterService,
  compareSemver,
  inferPackageInfoFromName,
  normalizeMirrorPrefix,
  parseSemver,
  parseSha256Sums,
  type AppUpdateConfig,
  type AppUpdateState,
  type AppUpdaterServiceOptions,
  type CachedInstallerPackage,
  type LaunchInstallerResult,
  type UpdateAssetInfo,
  type UpdateAssetKind,
  type UpdateChannel,
  type UpdateCleanupMode,
  type UpdateCleanupResult,
  type UpdateDownloadProgress,
  type UpdateInstallMode,
  type UpdatePackageInventory,
  type UpdateReleaseInfo,
} from "./modules/updates/app-updater-service.ts";
export { WorkspaceTriggerManager, type WorkspaceTriggerManagerDeps, type WebhookIngressRequest, type WebhookIngressResponse } from "./triggers/manager.ts";
export { parseCronExpression, validateCronExpression, nextCronTime, previewSchedule, describeSchedule } from "./triggers/cron.ts";
export { matchGlob, matchesWatchFilter, isHardExcludedPath, HARD_EXCLUDED_GLOBS } from "./triggers/glob.ts";
export { GovernanceRuntime, claimOfTurn, type GovernanceRuntimeDeps } from "./governance-runtime.ts";
export {
  ToolsMcpRegistry,
  type EnrichedBuiltinToolItem,
  type EnrichedMcpServerConfig,
  type EnrichedMcpToolInfo,
  type ToolsMcpListResult,
  type UpdateToolMetadataInput,
  type UpdateToolMetadataResult,
} from "./tools-mcp-registry.ts";
export { loadOrCreatePersistentToken } from "./daemon-token.ts";
export {
  createAssistantInspectPorts,
  createWorkspaceFileReaders,
  type AssistantInspectPortDeps,
  type WorkspaceFileReaders,
} from "./assistant-ports.ts";
export {
  MountRegistry,
  MountError,
  assertSafeMountAlias,
  resolveExternalWorktreeRoot,
  mediaKindOf,
  mimeTypeOf,
  type MountDomainCode,
  type MountNodeGrant,
  type ResolvedMountTarget,
} from "./mount-registry.ts";

/** 兼容旧骨架导出。 */
export const DAEMON_SKELETON = true;

export interface DaemonCliOptions {
  workspace: string;
  port?: number;
  host?: string;
  version?: string;
  /** 透传给 RpcRouterV2 的可选域端口。 */
  rpcDeps?: Omit<RpcV2Deps, "workspaceDir">;
  /** 停机前暂停回调 / 活跃运行列表。 */
  activeRunIds?: () => string[];
  onPauseRun?: (runId: string) => Promise<void> | void;
}

/** 启动守护进程（不含信号装配）。 */
export async function startDaemon(opts: DaemonCliOptions): Promise<CalciteDaemonServer> {
  const router = createRpcRouterV2({ workspaceDir: opts.workspace, version: opts.version, ...(opts.rpcDeps ?? {}) });
  const server = new CalciteDaemonServer({
    workspace: opts.workspace,
    port: opts.port,
    host: opts.host,
    router,
    version: opts.version,
    activeRunIds: opts.activeRunIds,
    onPauseRun: opts.onPauseRun,
  } as DaemonServerOptions);
  await server.start();
  return server;
}

export interface SignalCloseable {
  close(reason?: string): Promise<void> | void;
}

/** 装配 SIGINT / SIGTERM 优雅停机（支持传入完整 `CalciteDaemon` 或 `CalciteDaemonServer`）。 */
export function installSignalHandlers(target: SignalCloseable): void {
  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    void Promise.resolve(target.close("signal")).catch(() => undefined);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

function parseArgs(argv: string[]): { workspace?: string; port?: number; host?: string } {
  const out: { workspace?: string; port?: number; host?: string } = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--workspace" || arg === "-w") out.workspace = argv[++i];
    else if (arg === "--port" || arg === "-p") out.port = Number(argv[++i]);
    else if (arg === "--host") out.host = argv[++i];
  }
  return out;
}

/** CLI 入口：解析参数 → 启动 → 装配信号。 */
export async function runDaemonCli(argv: string[] = process.argv.slice(2)): Promise<CalciteDaemonServer> {
  const args = parseArgs(argv);
  if (args.workspace === undefined) {
    throw new Error("缺少 --workspace <dir>");
  }
  const server = await startDaemon({ workspace: args.workspace, port: args.port, host: args.host });
  installSignalHandlers(server);
  return server;
}
