/**
 * Wave 30 图单元 Agent 与挂载/知识库/验收器前端视图类型（从 types.ts 拆分以守住 AG-13 体积预算）。
 */

export type AgentStepMode = "autonomous" | "single_turn";

export interface NodeStateBindingConfig {
  messagesKey?: string;
  autoAppendMessages?: boolean;
  readKeys?: string[];
  writeKey?: string;
}

export interface NodeInterruptConfig {
  before?: boolean;
  after?: boolean;
  promptTemplate?: string;
  allowEditPayload?: boolean;
  editableStateKeys?: string[];
}

export interface ToolNodeConfig {
  enabled: boolean;
  tools?: string[];
  mcpServers?: string[];
  parallel?: boolean;
  maxConcurrency?: number;
  continueOnError?: boolean;
  messagesKey?: string;
  autoReturn?: boolean;
  timeoutMs?: number;
}

export interface SubgraphMapModeConfig {
  enabled: boolean;
  maxConcurrency?: number;
  onItemError?: "fail_fast" | "collect_partial";
  inputJsonPath?: string;
}

export type KnowledgeStoreKind = "rag" | "memory" | "workspace_dir" | "mistake_book" | "library" | "cabinet";

export interface KnowledgeEntry {
  id: string;
  title: string;
  content: string;
  tags?: string[];
  avoidRule?: string;
  updatedAt?: number;
}

export interface KnowledgeNodeConfig {
  storeKind: KnowledgeStoreKind;
  cabinetId?: string;
  cabinetTitle?: string;
  storagePath?: string;
  sourceDirs?: string[];
  topK?: number;
  retrievalMode?: "keyword" | "all" | "recent";
  allowWriteBack?: boolean;
  scopeMode?: "project" | "thread_state" | "namespace";
  namespaceKey?: string;
  entries?: KnowledgeEntry[];
}

export interface QuotaLoopConfig {
  enabled: boolean;
  targetCount: number;
  maxRounds: number;
  refillPrompt?: string;
}

export interface VerifierNodeConfig {
  mode?: "ai_verify" | "compare_picker";
  compareView?: "side_by_side" | "diff" | "gallery";
  selectionMode?: "single" | "multi";
  quotaLoop?: QuotaLoopConfig;
}

export type MountKind = "repo" | "media" | "docs" | "folder";
export type MountAccess = "readonly" | "readwrite";

export interface MountEntry {
  alias: string;
  label: string;
  path: string;
  kind: MountKind;
  access: MountAccess;
  include?: string[];
  exclude?: string[];
  vcsStrategy?: "worktree" | "copy-fallback" | "direct";
  enabled: boolean;
  addedAt: number;
  exists?: boolean;
  isGitRepo?: boolean;
}

export interface NodeMountGrant {
  alias: string;
  access: MountAccess;
  subpaths?: string[];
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
