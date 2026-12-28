export { RpcRegistry } from "./registry.ts";
export type { RpcRequest, RpcResponse, RpcHandler, RpcContext } from "./registry.ts";
export { createRpcRegistry } from "./methods.ts";
export type { RpcDeps, RunController, SupervisionBridge } from "./methods.ts";
export { WorkspaceRunCatalog } from "./run-catalog.ts";
export type { RunCatalog, RunSummary, RunStatus } from "./run-catalog.ts";

// ── v2：5 层管道 + 全 10 域注册表 ──
export { RpcRouterV2, RpcNotConfiguredError, RpcInvalidArgumentError, AlreadyExistsError, validateParams, collectSafetyIssues, mapDomainError } from "./protocol-v2.ts";
export type {
  RpcV2Request,
  RpcV2Response,
  RpcV2Error,
  RpcV2Handler,
  RpcV2Context,
  RpcV2ParamSchema,
  RpcV2FieldSchema,
  RpcV2ParamType,
  RpcV2Issue,
} from "./protocol-v2.ts";
export { createRpcRouterV2, createWorkspacePort, RPC_V2_METHODS } from "./methods-v2.ts";
export type {
  RpcV2Deps,
  WorkspacePort,
  ExportGraphOptions,
  ImportGraphInput,
  PrefabPort,
  GraphPort,
  BlackboardPort,
  ArchivePort,
  BranchPort,
  VcsPort,
  RunPort,
  SupervisePort,
  CopilotPort,
  AssistantPort,
  AssistantContextRef,
  AssistantPermissionTier,
  AssistantAttachmentRef,
  ModelPort,
  ProjectPort,
  ContextPort,
  MountPort,
  MountEntry,
  MountTreeEntry,
  MountListResult,
  MountTreeResult,
  MountKind,
  MountAccess,
  MountVcsStrategy,
  MediaAttachment,
  MediaAttachmentKind,
  ToolsMcpPort,
  BrowserPort,
  DesktopPort,
  EnvironmentPort,
  TerminalPort,
  CollabTablePort,
  WebPort,
  ScriptPort,
  GovernancePort,
  TriggerPort,
} from "./methods-v2.ts";
