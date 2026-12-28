/**
 * 助手只读/预演端口的宿主无关适配层门面（透明重导出 ./modules/assistant/index.ts）。
 *
 * U06 单元化拆分：实际实现位于 ./modules/assistant/{media-selection-port,layout-port,run-port,graph-port,index}.ts。
 */
export {
  assertSafeAssetRelativeSegments,
  createAssistantInspectPorts,
  createAssistantVaultRpcHandlers,
  createWorkspaceFileReaders,
  type AssistantInspectPortDeps,
  type WorkspaceFileReaderDeps,
  type WorkspaceFileReaders,
} from "./modules/assistant/index.ts";
