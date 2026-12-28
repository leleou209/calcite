/**
 * @calcite/contract —— 全仓持久化存储布局单一事实源（D-18 / AG-10）。
 *
 * 严格约束：
 * - 零 `node:path` / `node:fs` 依赖，工作台浏览器与 Daemon / Runner 均可安全导入；
 * - 覆盖 docs/unitization-refactor/10-residual-coverage-gaps.md §四 全部 10 类持久化路径；
 * - 显式声明所属单元、Git 跟踪策略与敏感文件权限（`0600`）。
 */

export type StorageScope = "workspace" | "agent" | "external";

export type StorageGitPolicy =
  | "tracked"
  | "ignored"
  | "partial"
  | "project-dependent"
  | "unmanaged";

export interface StorageLayoutEntry {
  readonly id: string;
  readonly scope: StorageScope;
  /** 规范路径模式（与架构文档一一对应）。 */
  readonly pattern: string;
  readonly ownerUnits: readonly string[];
  readonly gitTracked: StorageGitPolicy;
  /** 若涉及凭证/密钥/令牌/排他锁，强制声明 `"0600"`。 */
  readonly mode?: "0600";
  /** 是否要求临时文件原子替换写入。 */
  readonly atomicWrite?: boolean;
  readonly notes: string;
}

/** 工作区相对持久化布局常量（相对 `<workspaceDir>`）。 */
export const WORKSPACE_STORAGE_LAYOUT = Object.freeze({
  root: ".calcite",
  graphsDir: ".calcite/graphs",
  graphFile: "graph.json",
  layoutFile: "layout.json",
  versionsDir: "versions",
  archiveBranchesDir: "archive/branches",
  assistantThreadsDir: "assistant/threads",
  governanceV1Dir: ".calcite/governance/v1",
  governanceCommitsFile: "commits.jsonl",
  automationsDir: ".calcite/automations",
  automationsFile: ".calcite/automations/automations.json",
  automationSecretsFile: ".calcite/automations/secrets.json",
  automationStateFile: ".calcite/automations/state.json",
  automationHistoryFile: ".calcite/automations/history.jsonl",
  mediaGenDir: ".calcite/media-gen",
  desktopShotsDir: ".calcite/desktop-shots",
  tablesDir: ".calcite/tables",
  prefabsDir: ".calcite/prefabs",
  workspaceFile: ".calcite/workspace.json",
  mountsFile: ".calcite/mounts.json",
  daemonLockFile: ".calcite/daemon.lock",
} as const);

/** Agent 主目录相对持久化布局常量（相对 `<agentDir>`，默认为 `~/.calcite/agent`；开发与测试强制临时隔离）。 */
export const AGENT_STORAGE_LAYOUT = Object.freeze({
  root: ".calcite/agent",
  authFile: "auth.json",
  modelsFile: "models.json",
  toolsMcpFile: "tools-mcp.json",
  daemonTokenFile: "daemon.token",
  windowStateFile: "window-state.json",
  networkProxyFile: "network-proxy.json",
  subscriptionsFile: "subscriptions.json",
} as const);

/** 敏感/锁文件权限声明（POSIX `0600`）。 */
export const STORAGE_FILE_MODES = Object.freeze({
  automationSecrets: "0600",
  daemonLock: "0600",
  auth: "0600",
  models: "0600",
  toolsMcp: "0600",
  daemonToken: "0600",
  windowState: "0600",
  networkProxy: "0600",
  subscriptions: "0600",
} as const satisfies Record<string, "0600">);

/**
 * 全部 10 类持久化布局权威登记表（严格对齐 10-residual-coverage-gaps.md §四）。
 */
export const STORAGE_LAYOUT_ENTRIES: readonly StorageLayoutEntry[] = Object.freeze([
  Object.freeze({
    id: "workspace-graphs",
    scope: "workspace",
    pattern: "<ws>/.calcite/graphs/<graphId>/{graph.json,layout.json,versions/}",
    ownerUnits: Object.freeze(["U03", "U04", "U05"]),
    gitTracked: "tracked",
    atomicWrite: true,
    notes: "草稿与快照分离。",
  }),
  Object.freeze({
    id: "workspace-graph-archive",
    scope: "workspace",
    pattern: "<ws>/.calcite/graphs/<graphId>/archive/branches/...",
    ownerUnits: Object.freeze(["U05"]),
    gitTracked: "ignored",
    notes: "entries/000N.json 不可变。",
  }),
  Object.freeze({
    id: "workspace-graph-assistant-threads",
    scope: "workspace",
    pattern: "<ws>/.calcite/graphs/<graphId>/assistant/threads/",
    ownerUnits: Object.freeze(["U06"]),
    gitTracked: "ignored",
    atomicWrite: true,
    notes: "选区快照只存摘要与引用。",
  }),
  Object.freeze({
    id: "workspace-governance-commits",
    scope: "workspace",
    pattern: "<ws>/.calcite/governance/v1/<domainHash>/commits.jsonl",
    ownerUnits: Object.freeze(["U13"]),
    gitTracked: "ignored",
    notes: "只追加。",
  }),
  Object.freeze({
    id: "workspace-automations",
    scope: "workspace",
    pattern: "<ws>/.calcite/automations/{automations.json,secrets.json,state.json,history.jsonl}",
    ownerUnits: Object.freeze(["U11"]),
    gitTracked: "partial",
    mode: "0600",
    atomicWrite: true,
    notes: "仅 automations.json 入 Git；secrets.json 为 0600，严禁进图包与日志。",
  }),
  Object.freeze({
    id: "workspace-media-and-desktop",
    scope: "workspace",
    pattern: "<ws>/.calcite/{media-gen,desktop-shots}/",
    ownerUnits: Object.freeze(["U07", "U12"]),
    gitTracked: "ignored",
    notes: "路径穿越拦截。",
  }),
  Object.freeze({
    id: "workspace-tables",
    scope: "workspace",
    pattern: "<ws>/.calcite/tables/",
    ownerUnits: Object.freeze(["U09"]),
    gitTracked: "project-dependent",
    notes: "协作表（随 data-knowledge 页签归属 U09）。",
  }),
  Object.freeze({
    id: "workspace-core-state",
    scope: "workspace",
    pattern: "<ws>/.calcite/{workspace.json,mounts.json,daemon.lock}",
    ownerUnits: Object.freeze(["U01", "U09"]),
    gitTracked: "partial",
    mode: "0600",
    atomicWrite: true,
    notes: "daemon.lock 为 0600，退出清理。",
  }),
  Object.freeze({
    id: "agent-home-config",
    scope: "agent",
    pattern: "~/.calcite/agent/{auth.json,models.json,tools-mcp.json,daemon.token,window-state.json,...}",
    ownerUnits: Object.freeze(["U07", "U08", "U01"]),
    gitTracked: "unmanaged",
    mode: "0600",
    atomicWrite: true,
    notes: "原子写 + 0600；开发与测试一律使用临时 --agent-dir。",
  }),
  Object.freeze({
    id: "external-vault-and-kb",
    scope: "external",
    pattern: "Vault / 知识图书馆根目录",
    ownerUnits: Object.freeze(["U09"]),
    gitTracked: "unmanaged",
    notes: "由 PathSandbox 守边界。",
  }),
]);

// ═══════════════════════════════════════════════════════════
// 纯字符串路径拼接与段校验（零 node:path 依赖，前后端同源）
// ═══════════════════════════════════════════════════════════

const WINDOWS_RESERVED_NAME_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

/** 校验单个路径段（graphId / domainHash 等），拦截空串、分隔符、穿越与 Windows 保留名。 */
export function assertSafeStorageSegment(segment: string, label = "storage segment"): string {
  if (typeof segment !== "string" || segment.length === 0) {
    throw new Error(`Invalid ${label}: must be a non-empty string`);
  }
  if (segment === "." || segment === "..") {
    throw new Error(`Invalid ${label}: path traversal segment is forbidden`);
  }
  if (/[<>:"|?*\\/]/.test(segment) || /[\u0000-\u001f\u007f]/.test(segment)) {
    throw new Error(`Invalid ${label}: forbidden path characters`);
  }
  if (/[. ]$/.test(segment)) {
    throw new Error(`Invalid ${label}: trailing dot or space is forbidden`);
  }
  const stem = segment.split(".")[0] ?? "";
  if (WINDOWS_RESERVED_NAME_RE.test(stem)) {
    throw new Error(`Invalid ${label}: Windows reserved device name`);
  }
  return segment;
}

/**
 * 纯跨平台路径拼接（统一输出正斜杠 `/`；保留前导 `/`、`//` UNC 前缀与 `C:` 盘符前缀）。
 * 严禁引入 `node:path`，保证浏览器工作台可直接复用。
 */
export function joinStoragePath(...segments: readonly string[]): string {
  const nonEmpty = segments
    .map((s) => s.replace(/\\/g, "/"))
    .filter((s) => s.length > 0);
  if (nonEmpty.length === 0) return "";

  const first = nonEmpty[0]!;
  let prefix = "";
  let firstBody = first;

  if (first.startsWith("//")) {
    prefix = "//";
    firstBody = first.slice(2);
  } else if (first.startsWith("/")) {
    prefix = "/";
    firstBody = first.slice(1);
  }

  const parts: string[] = [];
  for (let i = 0; i < nonEmpty.length; i++) {
    const raw = i === 0 ? firstBody : nonEmpty[i]!;
    const trimmed = raw.replace(/^\/+|\/+$/g, "");
    if (trimmed.length > 0) parts.push(trimmed);
  }
  return `${prefix}${parts.join("/")}`;
}

export function workspaceGraphPaths(workspaceDir: string, graphId: string) {
  const safeGraphId = assertSafeStorageSegment(graphId, "graphId");
  const root = joinStoragePath(workspaceDir, WORKSPACE_STORAGE_LAYOUT.graphsDir, safeGraphId);
  return {
    root,
    graphJson: joinStoragePath(root, WORKSPACE_STORAGE_LAYOUT.graphFile),
    layoutJson: joinStoragePath(root, WORKSPACE_STORAGE_LAYOUT.layoutFile),
    versionsDir: joinStoragePath(root, WORKSPACE_STORAGE_LAYOUT.versionsDir),
    archiveBranchesDir: joinStoragePath(root, WORKSPACE_STORAGE_LAYOUT.archiveBranchesDir),
    assistantThreadsDir: joinStoragePath(root, WORKSPACE_STORAGE_LAYOUT.assistantThreadsDir),
  };
}

export function workspaceGraphArchiveDir(workspaceDir: string, graphId: string): string {
  return workspaceGraphPaths(workspaceDir, graphId).archiveBranchesDir;
}

export function workspaceGraphAssistantThreadsDir(workspaceDir: string, graphId: string): string {
  return workspaceGraphPaths(workspaceDir, graphId).assistantThreadsDir;
}

export function workspaceGovernanceCommitsPath(workspaceDir: string, domainHash: string): string {
  const safeHash = assertSafeStorageSegment(domainHash, "domainHash");
  return joinStoragePath(
    workspaceDir,
    WORKSPACE_STORAGE_LAYOUT.governanceV1Dir,
    safeHash,
    WORKSPACE_STORAGE_LAYOUT.governanceCommitsFile,
  );
}

export function workspaceAutomationPaths(workspaceDir: string) {
  return {
    root: joinStoragePath(workspaceDir, WORKSPACE_STORAGE_LAYOUT.automationsDir),
    automationsJson: joinStoragePath(workspaceDir, WORKSPACE_STORAGE_LAYOUT.automationsFile),
    secretsJson: joinStoragePath(workspaceDir, WORKSPACE_STORAGE_LAYOUT.automationSecretsFile),
    stateJson: joinStoragePath(workspaceDir, WORKSPACE_STORAGE_LAYOUT.automationStateFile),
    historyJsonl: joinStoragePath(workspaceDir, WORKSPACE_STORAGE_LAYOUT.automationHistoryFile),
  };
}

export function workspaceMediaGenDir(workspaceDir: string): string {
  return joinStoragePath(workspaceDir, WORKSPACE_STORAGE_LAYOUT.mediaGenDir);
}

export function workspaceDesktopShotsDir(workspaceDir: string): string {
  return joinStoragePath(workspaceDir, WORKSPACE_STORAGE_LAYOUT.desktopShotsDir);
}

export function workspaceTablesDir(workspaceDir: string): string {
  return joinStoragePath(workspaceDir, WORKSPACE_STORAGE_LAYOUT.tablesDir);
}

export function workspacePrefabsDir(workspaceDir: string): string {
  return joinStoragePath(workspaceDir, WORKSPACE_STORAGE_LAYOUT.prefabsDir);
}

export function workspaceCorePaths(workspaceDir: string) {
  return {
    root: joinStoragePath(workspaceDir, WORKSPACE_STORAGE_LAYOUT.root),
    workspaceJson: joinStoragePath(workspaceDir, WORKSPACE_STORAGE_LAYOUT.workspaceFile),
    mountsJson: joinStoragePath(workspaceDir, WORKSPACE_STORAGE_LAYOUT.mountsFile),
    daemonLock: joinStoragePath(workspaceDir, WORKSPACE_STORAGE_LAYOUT.daemonLockFile),
  };
}

export function agentCorePaths(agentDir: string) {
  return {
    root: joinStoragePath(agentDir),
    authJson: joinStoragePath(agentDir, AGENT_STORAGE_LAYOUT.authFile),
    modelsJson: joinStoragePath(agentDir, AGENT_STORAGE_LAYOUT.modelsFile),
    toolsMcpJson: joinStoragePath(agentDir, AGENT_STORAGE_LAYOUT.toolsMcpFile),
    daemonToken: joinStoragePath(agentDir, AGENT_STORAGE_LAYOUT.daemonTokenFile),
    windowStateJson: joinStoragePath(agentDir, AGENT_STORAGE_LAYOUT.windowStateFile),
    networkProxyJson: joinStoragePath(agentDir, AGENT_STORAGE_LAYOUT.networkProxyFile),
    subscriptionsJson: joinStoragePath(agentDir, AGENT_STORAGE_LAYOUT.subscriptionsFile),
  };
}
