/**
 * @calcite/rpc v2 —— 全域端口接口与 RpcV2Deps 契约（拆自 methods-v2.ts）。
 */
import type {
  AppSpecialistPort,
  Governance as G,
  KnowledgeLibraryPort,
  SelectionBundle,
  SelectionImagePayload,
  VaultFileFormat,
  VaultPort,
} from "@calcite/contract";
import type { SupervisionStore } from "@calcite/supervision";

export interface ExportGraphOptions {
  includePrefabs?: boolean;
  redactSecrets?: boolean;
  portable?: boolean;
}

export interface ImportGraphInput {
  bundle: unknown;
  graphId?: string;
  name?: string;
}

export interface WorkspacePort {
  listGraphs(filter?: { profileTag?: string }): unknown;
  createGraph(input: { graphId: string; name: string; description?: string; profileTags?: string[]; template?: string }): unknown;
  cloneGraph(fromGraphId: string, toGraphId: string, newName: string): unknown;
  exportGraph(graphId: string, opts?: ExportGraphOptions): unknown;
  importGraph?(input: ImportGraphInput): unknown;
  deleteGraph?(graphId: string): unknown;
}

export interface PrefabPort {
  list(filter?: Record<string, unknown>): unknown;
  get(prefabId: string): unknown;
  save(prefab: unknown): unknown;
  diffInstance(prefabId: string, overrides: Record<string, unknown>): unknown;
  previewApply(prefabId: string, overrides: Record<string, unknown>, fields?: string[]): unknown;
  applyFromInstance(prefabId: string, overrides: Record<string, unknown>, fields?: string[], opts?: {
    graphId?: string;
    nodeUid?: string;
    baseVersion?: number;
  }): unknown;
  revertInstance(prefabId: string, overrides: Record<string, unknown>): unknown;
  saveFromInstance(prefabId: string, overrides: Record<string, unknown>, opts?: {
    newPrefabId?: string;
    name?: string;
    description?: string;
    asVariant?: boolean;
  }): unknown;
}

export interface GraphPort {
  load(graphId: string, version?: number): unknown;
  versions(graphId: string): unknown;
  validate(graph: unknown): unknown;
  apply(input: {
    graphId: string;
    baseVersion: number;
    idempotencyKey: string;
    ops: unknown[];
    message?: string;
    mode?: "version" | "minor";
    commitMode?: "draft" | "snapshot";
    expectedMinorSeq?: number;
    expectedHash?: string;
  }): unknown;
  snapshot?(input: { graphId: string; message?: string; idempotencyKey?: string }): unknown;
  restoreVersion(input: { graphId: string; baseVersion: number; targetVersion: number; idempotencyKey: string; message?: string }): unknown;
  saveLayout(graphId: string, layout: unknown): unknown;
  loadLayout(graphId: string): unknown;
}

export interface BlackboardPort {
  read(graphId: string, branchId?: string): unknown;
  /** W20-6：RPC 写黑板，必须命中 topology.blackboard 声明；expectedVersion 提供 CAS。 */
  write(graphId: string, key: string, value: unknown, branchId?: string, expectedVersion?: number): unknown;
}

export interface ArchivePort {
  staleness(graphId: string, branchId?: string): unknown;
  planPartial(graphId: string, target: unknown, branchId?: string): unknown;
  getSlot(graphId: string, nodeUid: string, entry?: number, branchId?: string): unknown;
  getEntry(graphId: string, nodeUid: string, entry?: number, branchId?: string): unknown;
  getSlotsBatch(graphId: string, branchId?: string, nodeUids?: string[]): unknown;
  listEntries(graphId: string, nodeUid: string, branchId?: string): unknown;
  pin(graphId: string, nodeUid: string, payload: unknown, note?: string, sourceEntry?: number, branchId?: string): unknown;
  unpin(graphId: string, nodeUid: string, branchId?: string): unknown;
  clearNodes(graphId: string, nodeUids: string[], options?: unknown, branchId?: string): unknown;
  clearAll(graphId: string, branchId?: string): unknown;
  resetNodeSession?(
    graphId: string,
    nodeUid: string,
    branchId?: string,
  ): Promise<{ ok: true; nodeUid: string; branchId: string; clearedFiles: number }> | { ok: true; nodeUid: string; branchId: string; clearedFiles: number };
}

export interface BranchPort {
  list(graphId: string): unknown;
  fork(graphId: string, fromBranchId: string, atNodeUid: string, name?: string): unknown;
  switch(graphId: string, branchId: string): unknown;
  diff(graphId: string, branchA: string, branchB: string): unknown;
  promote(graphId: string, branchId: string, applyWorkspaceSnap?: boolean): unknown;
}

export interface VcsPort {
  diffSnapshots(snapRefA: string, snapRefB: string, path?: string): unknown;
  restoreSnapshot(snapRef: string, path?: string): unknown;
}

export interface RunPort {
  start(input: Record<string, unknown>): unknown;
  pause(runId: string): unknown;
  resume(runId: string, grantExtraBudgetUsd?: number): unknown;
  cancel(runId: string): unknown;
  /** W29：优雅停止运行中的常驻图/服务（终态落 completed / stopped_by_user，并异步清理进程树与宿主窗口）。 */
  stop?(runId: string): unknown;
  /** W29：向运行中的图注入异步外部信号（如独立窗口关闭、App Bridge 交互、手动重触发）。 */
  emitSignal?(runId: string, signal: Record<string, unknown>): unknown;
  list(): unknown;
  view(runId: string, asOfSeq?: number): unknown;
  events(runId: string, afterSeq?: number, limit?: number): unknown;
  tools(runId: string): unknown;
  cost(runId: string): unknown;
  metrics(runId: string): unknown;
  debugInEditor(runId: string, focusNodeUid?: string): unknown;
}

export interface SupervisePort {
  pending(): unknown;
  answerGate(input: Record<string, unknown>): unknown;
}

export interface CopilotPort {
  propose(graphId: string, prompt: string): unknown;
  repair(graphId: string, diagnostics?: unknown[]): unknown;
  explain(graphId: string, nodeUid?: string): unknown;
}

/** Route B Stage 1：IDE 活动编辑器上下文（结构与 @calcite/copilot IdeEditorContext 对齐）。 */
export interface IdeEditorDiagnostic {
  message: string;
  severity?: string;
  line?: number;
}

export interface IdeEditorContext {
  filePath?: string;
  languageId?: string;
  selectionText?: string;
  startLine?: number;
  endLine?: number;
  diagnostics?: IdeEditorDiagnostic[];
}

/** W5-2：多轮持久化流式助手端口。 */
export interface AssistantPort {
  listThreads(graphId: string): unknown;
  createThread(graphId: string, title?: string): unknown;
  getThread(graphId: string, threadId: string): unknown;
  renameThread?(graphId: string, threadId: string, title: string): unknown;
  deleteThread(graphId: string, threadId: string): unknown;
  sendMessage(
    graphId: string,
    threadId: string,
    content: string,
    opts?: {
      contextRefs?: AssistantContextRef[];
      modelOverride?: { provider?: string; model?: string };
      permissionTier?: AssistantPermissionTier;
      attachments?: AssistantAttachmentRef[];
      /** 会话标注结构化选区包（§4 / §7）。 */
      selectionBundle?: SelectionBundle;
      /** Route B Stage 1：IDE 活动编辑器上下文（仅下沉至 <turn_context>，零 KV 缓存回归）。 */
      ideEditorContext?: IdeEditorContext;
      /** 治理绑定分支；缺省由服务端回落 main。 */
      branchId?: string;
    },
  ): Promise<{ turnId: string; threadId: string; message?: unknown; deduped?: boolean; inProgress?: boolean }>;
  /** 只读按已授权消息中的图片摘要取选区快照（禁止传路径，§7.1）。 */
  getSelectionImage?(
    graphId: string,
    threadId: string,
    messageId: string,
    digest: string,
  ): SelectionImagePayload | Promise<SelectionImagePayload>;
  abortTurn(threadId: string): Promise<{ aborted: boolean }>;
  /** 标记/清除提案采纳状态（version 缺省 = 清除）。 */
  markProposalApplied?(
    graphId: string,
    threadId: string,
    input: { proposalId: string; version?: number; fromVersion?: number; minor?: boolean },
  ): { ok: boolean; changed: boolean } | Promise<{ ok: boolean; changed: boolean }>;
  draftField(
    graphId: string,
    nodeUid: string,
    field: "persona" | "acceptance" | "script",
    instruction?: string,
  ): Promise<{ draft: string; rationale?: string }>;
}

/** 上下文引用（与 @calcite/copilot 结构一致，避免 rpc 反向依赖 copilot）。 */
export interface AssistantContextRef {
  nodeUid?: string;
  runId?: string;
  error?: string;
}

/** 助手权限分层（与 @calcite/copilot 结构一致，避免 rpc 反向依赖 copilot）。 */
export type AssistantPermissionTier = "readonly" | "copilot" | "autonomous" | "bypass" | "autorder";

/** 助手消息附件引用（与 @calcite/copilot 结构一致）。 */
export interface AssistantAttachmentRef {
  uri: string;
  mimeType?: string;
  name?: string;
}

/** W3-1：内置 Pi Provider / 模型域端口。 */
export interface ModelPort {
  listProviders(): unknown;
  listModels(providerId?: string, onlyConfigured?: boolean, onlyLoaded?: boolean): unknown;
  setProviderKey(providerId: string, apiKey: string): unknown;
  removeProviderKey(providerId: string): unknown;
  upsertCustomProvider(input: unknown): unknown;
  deleteCustomProvider(providerId: string): unknown;
  testConnection(providerId: string, modelId?: string, timeoutMs?: number): unknown;
  setDefaults(patch: unknown): unknown;
  /** W6-1：远端 `/models` 发现。 */
  discoverRemoteModels(input: unknown): unknown;
  /** W6-1：已载入模型池持久化。 */
  setLoadedModels(providerId: string, modelIds: string[]): unknown;
  /** 模型排名数据（Artificial Analysis）：status / set_key / clear_key / refresh；Key 只存本机，绝不回传明文。 */
  rankings?(input: { action?: string; apiKey?: string; force?: boolean }): unknown;
  /** 账号订阅渠道清单（ChatGPT / Gemini / Claude）与获取指南。 */
  listAccountChannels?(): unknown;
  /** 交互式 OAuth 账号登录流。 */
  oauthStart?(input: { providerId: string; method?: string }): unknown;
  oauthStatus?(sessionId: string): unknown;
  oauthSubmit?(sessionId: string, value: string): unknown;
  oauthCancel?(sessionId: string): unknown;
  oauthLogout?(providerId: string): unknown;
  /** 导入本机 CLI 登录态或粘贴 OAuth 令牌。 */
  importLocalCliAuth?(input: {
    providerId: string;
    rawJson?: string;
    token?: string;
    refreshToken?: string;
    projectId?: string;
  }): unknown;
  /** 网络代理（跟随系统 / 手动规则 / 智能分流 / 双路测速 / 应用级回环网关 / 内置订阅隧道）。 */
  getNetworkProxyState?(refreshSystem?: boolean): unknown;
  setNetworkProxyConfig?(patch: unknown): unknown;
  refreshSystemProxy?(): unknown;
  probeNetworkChannels?(input?: { providerIds?: string[]; timeoutMs?: number }): unknown;
  detectBuiltinProxyCore?(): unknown;
  importBuiltinProxyCore?(input: { sourcePath: string; copyToManaged?: boolean }): unknown;
  installBuiltinProxyCore?(input?: { version?: string }): unknown;
  upsertProxySubscription?(input: { id?: string; name?: string; url: string; refresh?: boolean }): unknown;
  refreshProxySubscription?(input?: { id?: string }): unknown;
  removeProxySubscription?(input: { id: string }): unknown;
  selectProxyTunnelNode?(input: { nodeName?: string; selectionMode?: "manual" | "auto_fastest" }): unknown;
  probeProxyTunnelNodes?(input?: { nodeNames?: string[]; timeoutMs?: number }): unknown;
}

/** W6-2 / W14：多项目工作区端口。 */
export interface ProjectPort {
  list(): unknown;
  open(input: { path: string; name?: string; createIfMissing?: boolean; initGit?: boolean }): unknown;
  switch(input: { projectId: string }): unknown;
  remove(input: { projectId: string }): unknown;
  prune?(): unknown;
}

/** W6-3：Markdown 上下文真源端口。 */
export interface ContextPort {
  read(input: { scope: "project" | "graph" | "node"; graphId?: string; nodeUid?: string; file: string }): unknown;
  write(input: { scope: "project" | "graph" | "node"; graphId?: string; nodeUid?: string; file: string; content: string }): unknown;
}

// ── W7-2：多目录资源引入器（Resource Mounter）契约类型 ──
export type MountKind = "repo" | "media" | "docs" | "folder";
export type MountAccess = "readonly" | "readwrite";
export type MountVcsStrategy = "worktree" | "copy-fallback" | "direct";

export interface MountEntry {
  alias: string;
  label: string;
  /** 外部绝对根目录。 */
  path: string;
  kind: MountKind;
  access: MountAccess;
  include?: string[];
  exclude?: string[];
  vcsStrategy?: MountVcsStrategy;
  enabled: boolean;
  addedAt: number;
  /** list() 时真实磁盘探测。 */
  exists?: boolean;
  isGitRepo?: boolean;
}

export interface MountTreeEntry {
  name: string;
  relativePath: string;
  uri: string;
  kind: "dir" | "file";
  mediaKind?: "image" | "video" | "audio" | "text" | "other";
  mimeType?: string;
  sizeBytes?: number;
  mtimeMs?: number;
}

export interface MountListResult {
  workspaceDir: string;
  mounts: MountEntry[];
}

export interface MountTreeResult {
  alias: string;
  subPath: string;
  entries: MountTreeEntry[];
}

export type MediaAttachmentKind = "image" | "text" | "file" | "audio" | "video";

/** 多模态素材附件：只存相对 / mount:// URI 与 sha256，绝不存大 Base64。 */
export interface MediaAttachment {
  id: string;
  kind: MediaAttachmentKind;
  uri: string;
  mimeType: string;
  name?: string;
  sha256?: string;
  sizeBytes?: number;
  width?: number;
  height?: number;
}

/** W7-2 / W14：资源引入器端口。 */
export interface MountPort {
  list(): unknown;
  add(input: Record<string, unknown>): unknown;
  update(input: Record<string, unknown>): unknown;
  remove(alias: string): unknown;
  tree(input: Record<string, unknown>): unknown;
  readText(input: Record<string, unknown>): unknown;
  importLocalAsset(input: Record<string, unknown>): unknown;
  mkdir?(input: Record<string, unknown>): unknown;
  parseOffice?(input: Record<string, unknown>): unknown;
}

/** W14：全局工具与 MCP 仓库端口。 */
export interface ToolsMcpPort {
  list(): unknown;
  upsertMcp(input: Record<string, unknown>): unknown;
  toggleMcp(id: string, enabled: boolean): unknown;
  removeMcp(id: string): unknown;
  testMcp(id: string, timeoutMs?: number): Promise<unknown> | unknown;
  importMcpJson(rawJson: string): unknown;
  updateToolMetadata?(input: {
    toolKey?: string;
    serverId?: string;
    toolName?: string;
    humanNote?: string;
    aiPrompt?: string;
  }): unknown;
  updateDesktopSettings?(patch: Record<string, unknown>): unknown;
  upsertCliKit?(input: Record<string, unknown>): unknown;
  toggleCliKit?(id: string, enabled: boolean): unknown;
  removeCliKit?(id: string): unknown;
  testCliKit?(id: string, timeoutMs?: number): Promise<unknown> | unknown;
}

/** 内置 WebView 浏览器桥接 RPC 端口。 */
export interface BrowserPort {
  status(): Promise<unknown> | unknown;
  action(input: { action: string; params?: Record<string, unknown> }): Promise<unknown> | unknown;
}

/** 本地桌面操控（CUA）安全护栏与急停 RPC 端口。 */
export interface DesktopPort {
  status(): Promise<unknown> | unknown;
  emergencyStop(reason?: string): Promise<unknown> | unknown;
  resetStop(): Promise<unknown> | unknown;
}

/** 网页资源快照预览抓取 RPC 端口。 */
export interface WebPort {
  fetchPreview(input: {
    url: string;
    fetchMode?: "fast" | "browser";
    waitSelector?: string;
    maxChars?: number;
    includeScreenshot?: boolean;
  }): Promise<unknown> | unknown;
}

/** W14：脚本与系统功能格独立沙箱试跑端口。 */
export interface ScriptPort {
  dryRun(input: Record<string, unknown>): Promise<unknown> | unknown;
}

/** 执行环境管理器端口（多实例隔离 + 实时视觉观测 + 人工接管）。 */
export interface EnvironmentPort {
  list(): unknown | Promise<unknown>;
  create(input: Record<string, unknown>): unknown | Promise<unknown>;
  observe(input: { envId: string; windowTitle?: string; includeElements?: boolean }): unknown | Promise<unknown>;
  pause(input: { envId: string; reason?: string }): unknown | Promise<unknown>;
  resume(input: { envId: string }): unknown | Promise<unknown>;
  takeover(input: { envId: string; reason?: string }): unknown | Promise<unknown>;
  releaseTakeover(input: { envId: string }): unknown | Promise<unknown>;
  dispose(input: { envId: string }): unknown | Promise<unknown>;
}

/** 内置工作区多标签终端端口。 */
export interface TerminalPort {
  list(): unknown | Promise<unknown>;
  create(input: { title?: string; shell?: string; cwd?: string; interactive?: boolean; cols?: number; rows?: number }): unknown | Promise<unknown>;
  exec(input: { sessionId: string; command: string; timeoutMs?: number }): unknown | Promise<unknown>;
  read(input: { sessionId: string; afterSeq?: number }): unknown | Promise<unknown>;
  write?(input: { sessionId: string; data: string }): unknown | Promise<unknown>;
  resize?(input: { sessionId: string; cols: number; rows: number }): unknown | Promise<unknown>;
  restart?(input: { sessionId: string; shell?: string; cwd?: string }): unknown | Promise<unknown>;
  rename?(input: { sessionId: string; title: string }): unknown | Promise<unknown>;
  broadcast?(input: { sessionIds: string[]; data: string }): unknown | Promise<unknown>;
  clear(input: { sessionId: string }): unknown | Promise<unknown>;
  interrupt(input: { sessionId: string }): unknown | Promise<unknown>;
  close(input: { sessionId: string }): unknown | Promise<unknown>;
}

/** 共享结构化数据表 / 协同工作板端口。 */
export interface CollabTablePort {
  list(): unknown | Promise<unknown>;
  get(input: { tableId: string }): unknown | Promise<unknown>;
  create(input: Record<string, unknown>): unknown | Promise<unknown>;
  upsertRow(input: Record<string, unknown>): unknown | Promise<unknown>;
  deleteRow(input: { tableId: string; rowId: string }): unknown | Promise<unknown>;
  addColumn(input: Record<string, unknown>): unknown | Promise<unknown>;
  deleteTable(input: { tableId: string }): unknown | Promise<unknown>;
  importText(input: { name: string; format: "csv" | "jsonl"; content: string }): unknown | Promise<unknown>;
  exportText(input: { tableId: string; format: "csv" | "jsonl" }): unknown | Promise<unknown>;
}

/** 治理域端口（G18）：八个入口与契约 GovernanceRpc 一一对应。 */
type GovCall<K extends keyof G.GovernanceRpc> =
  (input: Parameters<G.GovernanceRpc[K]>[0]) => ReturnType<G.GovernanceRpc[K]>;

/** Wave 28：全工作区触发器与定时任务管理端口（画布触发器节点 + 独立定时/触发任务双轨合一）。 */
export interface TriggerPort {
  list(opts?: { includeEmptyGraphs?: boolean; includeEmptyAssistant?: boolean }): unknown;
  get(triggerId: string): unknown;
  create(input: Record<string, unknown>): unknown;
  update(triggerId: string, patch: Record<string, unknown>): unknown;
  delete(triggerId: string): unknown;
  toggle(triggerId: string, enabled: boolean): unknown;
  fireNow(triggerId: string, opts?: { payload?: string }): Promise<unknown> | unknown;
  history(filter?: {
    triggerId?: string;
    unitType?: string;
    unitId?: string;
    status?: string;
    limit?: number;
  }): unknown;
  previewCron(input: Record<string, unknown>): unknown;
  rotateSecret(triggerId: string, opts?: { revealOnly?: boolean }): unknown;
}

export interface GovernancePort {
  start: GovCall<"governance.start">;
  view: GovCall<"governance.view">;
  control: GovCall<"governance.control">;
  review: GovCall<"governance.review">;
  request: GovCall<"governance.request">;
  resolve: GovCall<"governance.resolve">;
  policy: GovCall<"governance.policy">;
  action: GovCall<"governance.action">;
}

export interface RpcV2Deps {
  workspaceDir: string;
  version?: string;
  vcsKind?: "git" | "copy_fallback";
  /** 热重探测当前 VCS 类型（缺省用 vcsKind）。 */
  getVcsKind?: () => "git" | "copy_fallback";
  workspace?: WorkspacePort;
  prefab?: PrefabPort;
  graph?: GraphPort;
  blackboard?: BlackboardPort;
  archive?: ArchivePort;
  branch?: BranchPort;
  vcs?: VcsPort;
  run?: RunPort;
  supervise?: SupervisePort;
  copilot?: CopilotPort;
  /** W5-2：多轮流式助手（可选）。 */
  assistant?: AssistantPort;
  /** W3-1：模型域（可选）。 */
  model?: ModelPort;
  /** W6-2：热切换工作区后动态返回当前 workspace（缺省用静态 workspaceDir）。 */
  getWorkspaceDir?: () => string;
  /** W6-2：热切换后动态返回当前工作区的监督存储。 */
  getSupervisionStore?: () => SupervisionStore | undefined;
  /** W6-2：多项目工作区（可选；缺省调用返回 NOT_CONFIGURED）。 */
  project?: ProjectPort;
  /** W6-3：Markdown 上下文真源（可选；缺省调用返回 NOT_CONFIGURED）。 */
  context?: ContextPort;
  /** W7-2：多目录资源引入器（可选；缺省调用返回 NOT_CONFIGURED）。 */
  mount?: MountPort;
  /** W14：全局工具与 MCP 仓库（可选）。 */
  tools?: ToolsMcpPort;
  /** 内置浏览器状态与操控端口（可选）。 */
  browser?: BrowserPort;
  /** 本地桌面操控（CUA）护栏与急停端口（可选）。 */
  desktop?: DesktopPort;
  /** 执行环境管理器端口（多实例隔离 + 实时画面监视与接管，可选）。 */
  env?: EnvironmentPort;
  /** 内置工作区终端端口（可选）。 */
  terminal?: TerminalPort;
  /** 共享结构化数据表 / 协同工作板端口（可选）。 */
  collabTable?: CollabTablePort;
  /** 网页资源预览抓取端口（可选）。 */
  web?: WebPort;
  /** W14：脚本与系统功能格独立沙箱试跑（可选）。 */
  script?: ScriptPort;
  /** G18：治理域八入口（可选；缺省调用返回 NOT_CONFIGURED）。 */
  governance?: GovernancePort;
  /** 全局通用知识图书馆端口（跨项目共享，四级渐进披露 + 免审批动态演进）。 */
  knowledge?: KnowledgeLibraryPort;
  /** 全局 Obsidian 式多格式记忆知识仓库端口（md / csv / txt / kv）。 */
  vault?: VaultPort;
  /** 按应用分设的独一应用专员调度与工单端口（模式 4）。 */
  appSpecialists?: AppSpecialistPort;
  /** Wave 28：触发器与定时任务管理端口（可选）。 */
  triggers?: TriggerPort;
  /** System One 校准决策模型端口（Google gemini-decision-1 / OpenRouter Jev / Ollama Clef）。 */
  decision?: {
    getStatus: () => unknown;
    evaluateRouterGate: (input: {
      input: string;
      routes: string[];
      config: Record<string, unknown>;
      nodePersona?: string;
    }) => Promise<unknown>;
  };
  /** 桥接当前项目 `.calcite/` 记忆文件至仓库视图（读取与一键提升至全局）。 */
  vaultProjectBridge?: {
    listProjectFiles: () => Array<{
      id: string;
      title: string;
      relPath: string;
      format: VaultFileFormat;
      exists: boolean;
      sizeBytes: number;
      updatedAt: number | null;
      summary: string;
    }>;
    readProjectFile: (relPath: string) => {
      relPath: string;
      title: string;
      format: VaultFileFormat;
      exists: boolean;
      content: string;
      updatedAt: number | null;
    };
    writeProjectFile: (relPath: string, content: string) => {
      ok: true;
      relPath: string;
      updatedAt: number;
    };
    promoteToGlobal: (input: { sourcePath: string; targetPath?: string; updatedBy?: string }) => {
      meta: unknown;
      created: boolean;
    };
    promoteTableToGlobal?: (input: { tableId: string; targetPath?: string; updatedBy?: string }) => {
      meta: unknown;
      created: boolean;
    };
  };
  /** system.info 扩展。 */
  agentDir?: string;
  modelDefaults?: {
    defaultModel?: { providerId: string; modelId: string };
    copilotModel?: { providerId: string; modelId: string };
  };
  configuredProviders?: number;
  getModelInfo?: () => Promise<{
    configuredProviders: number;
    defaultModel?: { providerId: string; modelId: string };
    copilotModel?: { providerId: string; modelId: string };
    thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
    commanderDefault?: { providerId: string; modelId: string } | null;
  }>;
  /** #79 system.gc 端口（可选）。 */
  systemGc?: (params: { maxTrashAgeMs?: number; dryRun?: boolean }) => Promise<unknown> | unknown;
  /** 运行时环境与能力自检端口（可选，Daemon 启动时后台预热）。 */
  systemCapabilities?: (params: { refresh?: boolean }) => Promise<unknown> | unknown;
  /** 兼容 v1：计划 / 预检 / 干预领域存储。 */
  supervisionStore?: SupervisionStore;
}
