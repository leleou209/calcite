/**
 * @calcite/daemon/modules/assistant —— 助手域端口桥接统一出口。
 *
 * 从 assistant-ports.ts 拆分而来（U06 · AG-06）。
 */
import type {
  AssistantInspectPorts,
  AssistantMemoryStore,
  AssistantSecretVaultStore,
  AssistantSendOptions,
  IdeEditorContext,
  IdeEditorDiagnostic,
} from "@calcite/copilot";
import type { PrefabRegistry } from "@calcite/prefab";
import type { CollabTableStore } from "../../collab-table-store.ts";
import type { DaemonEnvironmentManagerHandle } from "../../execution-environment-manager.ts";
import type { DaemonRunController } from "../../run-controller.ts";
import type { SystemCapabilitiesService } from "../../system-capabilities.ts";
import type { TerminalSessionManager } from "../../terminal-session-manager.ts";
import type { ToolsMcpRegistry } from "../../tools-mcp-registry.ts";
import type { WorkspaceTriggerManager } from "../../triggers/manager.ts";
import { createGraphAndAssetPorts } from "./graph-port.ts";
import { createArrangeLayoutPort } from "./layout-port.ts";
import {
  assertSafeAssetRelativeSegments,
  createInspectMediaAssetPort,
  createLoadImageAttachmentPort,
  createWorkspaceFileReaders,
  type WorkspaceFileReaderDeps,
  type WorkspaceFileReaders,
} from "./media-selection-port.ts";
import { createRunAndAcceptancePorts } from "./run-port.ts";

export interface AssistantInspectPortDeps extends WorkspaceFileReaderDeps {
  workspaceDir: string;
  controller: DaemonRunController;
  prefabs: PrefabRegistry;
  /** 是否启用了内置 ModelService（禁用时 listConfiguredModels 返回空数组）。 */
  modelServiceEnabled: boolean;
  readers: WorkspaceFileReaders;
  /** L3：全局工具与 MCP 注册表（只读元数据，绝不暴露 env/headers）。 */
  toolsRegistry?: ToolsMcpRegistry;
  /** 可选项目协同数据表存储。 */
  collabTableStore?: CollabTableStore;
  /** 可选自动化触发器管理器获取器（因循环初始化采用延迟获取）。 */
  getTriggers?: () => WorkspaceTriggerManager | undefined;
  /** 可选系统能力自检服务。 */
  capabilitiesService?: SystemCapabilitiesService;
  /** 可选托管执行环境管理器获取器。 */
  getEnvironmentManager?: () => DaemonEnvironmentManagerHandle | undefined;
  /** 可选工作台终端网格会话管理器获取器（仅暴露只读 list/read）。 */
  getTerminalManager?: () => TerminalSessionManager | undefined;
  /** 可选助手内置全局密钥库。 */
  secretVault?: AssistantSecretVaultStore;
  /** 可选助手内置全局记忆库。 */
  assistantMemory?: AssistantMemoryStore;
}

/** 构造 daemon host 注入给 `AssistantService` 的只读/预演端口。 */
export function createAssistantInspectPorts(deps: AssistantInspectPortDeps): AssistantInspectPorts {
  const {
    workspaceDir,
    controller,
    mounts,
    prefabs,
    modelServiceEnabled,
    readers,
    toolsRegistry,
    collabTableStore,
    getTriggers,
    capabilitiesService,
    getEnvironmentManager,
    getTerminalManager,
    secretVault,
    assistantMemory,
  } = deps;

  const requireTriggers = (): WorkspaceTriggerManager => {
    const mgr = getTriggers?.();
    if (!mgr) throw new Error("自动化触发器管理器尚未就绪");
    return mgr;
  };

  return {
    ...createRunAndAcceptancePorts(controller, prefabs, modelServiceEnabled, workspaceDir),
    ...createGraphAndAssetPorts({ workspaceDir, controller, mounts, prefabs, toolsRegistry }),
    readWorkspaceFile: readers.readWorkspaceFile,
    searchWorkspaceFiles: readers.searchWorkspaceFiles,
    arrangeLayout: createArrangeLayoutPort(controller, prefabs),
    inspectMediaAsset: createInspectMediaAssetPort(workspaceDir, mounts),
    loadImageAttachment: createLoadImageAttachmentPort(workspaceDir, mounts),
    ...(collabTableStore
      ? {
          collabTable: {
            list: () => collabTableStore.list(),
            get: (tableId: string) => collabTableStore.get(tableId),
            create: (input) =>
              collabTableStore.createSerialized({
                ...(input.id !== undefined ? { id: input.id } : {}),
                name: input.name,
                ...(input.description !== undefined ? { description: input.description } : {}),
                ...(input.columns !== undefined
                  ? {
                      columns: input.columns.map((c) => ({
                        id: c.id ?? "",
                        name: c.name,
                        type: c.type ?? "text",
                        ...(c.options !== undefined ? { options: c.options } : {}),
                      })),
                    }
                  : {}),
              }),
            upsertRow: (input) => collabTableStore.upsertRowSerialized(input),
          },
        }
      : {}),
    ...(getTriggers
      ? {
          triggers: {
            list: (o) => requireTriggers().list(o),
            get: (id) => requireTriggers().get(id),
            create: (input) => requireTriggers().create(input as never),
            update: (id, patch) => requireTriggers().update(id, patch as never),
            delete: (id) => requireTriggers().delete(id),
            toggle: (id, enabled) => requireTriggers().toggle(id, enabled),
            fireNow: (id, o) => requireTriggers().fireNow(id, o),
            history: (filter) => requireTriggers().history(filter),
            previewCron: (input) => requireTriggers().previewCron(input),
          },
        }
      : {}),
    ...(capabilitiesService || getEnvironmentManager
      ? {
          environment: {
            capabilities: (o) =>
              capabilitiesService ? capabilitiesService.probe({ refresh: Boolean(o?.refresh) }) : { checks: [] },
            listEnvironments: () => {
              const mgr = getEnvironmentManager?.();
              return mgr ? mgr.port.list() : { environments: [], registeredKinds: [], emergencyStopped: false };
            },
          },
        }
      : {}),
    ...(getTerminalManager
      ? {
          terminals: {
            list: () => getTerminalManager()?.list() ?? [],
            read: (sessionId, afterSeq = 0) => {
              const mgr = getTerminalManager();
              if (!mgr) throw new Error("终端会话管理器尚未就绪");
              return mgr.read(sessionId, afterSeq);
            },
          },
        }
      : {}),
    ...(secretVault ? { secretVault } : {}),
    ...(assistantMemory ? { assistantMemory } : {}),
  };
}

export {
  assertSafeAssetRelativeSegments,
  createWorkspaceFileReaders,
  type WorkspaceFileReaderDeps,
  type WorkspaceFileReaders,
};
export { createAssistantVaultRpcHandlers } from "./memory-secrets-rpc.ts";
export {
  SECRET_URI_RE,
  containsSecretUri,
  createSecretUriResolver,
  type SecretUriResolver,
} from "./secret-uri-resolver.ts";
export type { AssistantSendOptions, IdeEditorContext, IdeEditorDiagnostic };
