/** Daemon 传输抽象：真实 RPC/SSE 与离线 Demo 共用同一接口。 */
import type { ConnectionHealth, CopilotProposal, ModelCatalogItem, SystemInfo } from "../types.ts";
import type {
  SelectionBundle,
  SelectionImagePayload,
  StoredSelection,
} from "../lib/conversation-annotations.ts";
export { normalizeRunSummary } from "../lib/graph-ops.ts";
export type {
  SelectionBundle,
  SelectionImagePayload,
  StoredSelection,
} from "../lib/conversation-annotations.ts";

export interface TransportEvent {
  seq: number;
  type: string;
  nodeId?: string;
  edgeId?: string;
  timestamp?: number;
  data?: Record<string, unknown>;
  /** W3-3：内存直推瞬时事件，不占用持久化 seq（seq 恒为 0）。 */
  ephemeral?: boolean;
}

/** W3-8：SSE 连接状态（新增 reconnecting / auth_failed，旧三态保持兼容）。 */
export type ConnectionStatus = "connecting" | "open" | "reconnecting" | "auth_failed" | "closed";

export interface SubscribeOptions {
  afterSeq?: number;
  onStatus?: (status: ConnectionStatus) => void;
  /** W3-3：瞬时事件独立回调——绝不混入 onEvent 的持久化 seq 轴。 */
  onEphemeralEvent?: (event: TransportEvent) => void;
  /** W3-8：细粒度连接健康（connected / reconnecting / auth_failed / demo）。 */
  onConnectionHealth?: (health: ConnectionHealth) => void;
}

export interface RunSubscription {
  close(): void;
}

export interface DaemonTransport {
  readonly mode: "live" | "demo";
  rpc<T = unknown>(method: string, params?: unknown): Promise<T>;
  subscribeRun(
    runId: string,
    onEvent: (event: TransportEvent) => void,
    opts?: SubscribeOptions,
  ): RunSubscription;
  subscribeGraph(
    graphId: string,
    onEvent: (event: TransportEvent) => void,
    opts?: SubscribeOptions,
  ): RunSubscription;
  /** W5-2：多轮助手流式频道（`GET /events/stream?assistantThreadId=<id>`）。 */
  subscribeAssistant(
    threadId: string,
    onEvent: (event: AssistantStreamEvent) => void,
    opts?: SubscribeAssistantOptions,
  ): RunSubscription;
  /** 真终端 PTY 实时输出/状态流频道（`GET /events/stream?terminalSessionId=<id>`）。 */
  subscribeTerminal?(
    sessionId: string,
    onEvent: (event: TerminalStreamEvent) => void,
    opts?: SubscribeAssistantOptions,
  ): RunSubscription;
  /** W7-6：签发 5 分钟本机只读媒体 ticket，供 `<img>` / `<video>` `?ticket=` 加载。 */
  issueMediaTicket?(): Promise<{ ticket: string; expiresAt: number }>;
  /** 返回当前鉴权 Bearer Token（供工作区文件 REST API 客户端复用，避免 401）。 */
  getToken?(): string;
}

// ═══════════════════════════════════════════════════════════════════════
// Wave 5 · W5-2 / W5-4 多轮助手类型与纯逻辑
// ═══════════════════════════════════════════════════════════════════════

export type AssistantPermissionTier = "readonly" | "copilot" | "autonomous" | "bypass" | "autorder";

export const ASSISTANT_PERMISSION_TIER_KEY = "calcite.assistant.permissionTier";

export interface AssistantImageAttachment {
  uri: string;
  name: string;
  mimeType: string;
}

export const ASSISTANT_MUTATION_TOOLS: ReadonlySet<string> = new Set([
  "arrange_layout",
  "edit_chamber",
  "wrap_into_chamber",
  "control_node_state",
  "apply_proposal",
  "manage_workbench_assets",
]);

export function isAssistantMutationTool(toolName: string | undefined | null): boolean {
  return typeof toolName === "string" && ASSISTANT_MUTATION_TOOLS.has(toolName);
}

export interface AssistantContextRef {
  kind: "graph" | "node" | "run" | "error" | "file" | "folder";
  id: string;
  label?: string;
}

export interface AssistantToolTrace {
  callId: string;
  tool: string;
  args?: string;
  summary?: string;
  isError?: boolean;
  startedAt?: number;
  finishedAt?: number;
}

export interface AssistantClarification {
  question: string;
  options: string[];
  allowFreeText?: boolean;
}

/** 消息部件：按时间顺序（思考/文本/工具交叉），工具结果按时穿插。 */
export type AssistantPart =
  | { type: "thinking"; text: string }
  | { type: "text"; text: string }
  | { type: "ui"; artifact: import("@calcite/openui").CalciteUiArtifact }
  | {
      type: "tool";
      callId: string;
      tool: string;
      summary: string;
      detail?: string;
      isError?: boolean;
      startedAt?: number;
      endedAt?: number;
    };

export interface AssistantMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: number;
  thinking?: string;
  /** 按时间顺序的部件（新格式）；toolCalls/thinking 保留作为旧数据回退。 */
  parts?: AssistantPart[];
  /** 断会话/超时截留时的错误信息。 */
  error?: string;
  toolCalls?: AssistantToolTrace[];
  proposal?: CopilotProposal;
  /** 提案采纳后的持久化标记（version 缺省 = 未采纳）。 */
  proposalApplied?: { version: number; fromVersion?: number; minor?: boolean; at: number };
  clarification?: AssistantClarification;
  /** L1 多模态图片附件（用户消息可携带 1-4 张素材图）。 */
  attachments?: AssistantImageAttachment[];
  /** 会话标注持久化快照索引（不含 blobs）。 */
  selection?: StoredSelection;
  /** 本条消息自动标注并加密入库到全局密钥库的脱敏清单（绝不含明文）。 */
  capturedSecrets?: Array<{
    id: string;
    name: string;
    provider: string;
    tags: string[];
    maskedValue: string;
    fingerprint: string;
    created: boolean;
  }>;
  /** 发送幂等键与回合 ID。 */
  requestId?: string;
  turnId?: string;
  /** 图像投递状态（§7.3）。 */
  visionDelivery?: "none" | "textOnly" | "requested" | "failed";
  /** 领域错误码，如 MODEL_NOT_CONFIGURED / METHOD_NOT_FOUND / MODEL_VISION_UNSUPPORTED。 */
  domainCode?: string;
}

export interface AssistantThreadSummary {
  threadId: string;
  graphId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
}

export interface AssistantThreadDetail extends AssistantThreadSummary {
  messages: AssistantMessage[];
}

export type AssistantStreamEventType =
  | "assistant_text_delta"
  | "assistant_thinking_delta"
  | "assistant_tool_start"
  | "assistant_tool_end"
  | "assistant_clarification"
  | "assistant_proposal_ready"
  | "assistant_turn_done"
  | "assistant_turn_error";

export interface AssistantStreamEvent {
  type: AssistantStreamEventType;
  threadId: string;
  turnId: string;
  delta?: string;
  callId?: string;
  tool?: string;
  args?: string;
  summary?: string;
  isError?: boolean;
  question?: string;
  options?: string[];
  allowFreeText?: boolean;
  proposal?: CopilotProposal;
  message?: AssistantMessage;
  domainCode?: string;
  error?: string;
}

export interface SubscribeAssistantOptions {
  onStatus?: (status: ConnectionStatus) => void;
  onConnectionHealth?: (health: ConnectionHealth) => void;
}

export interface TerminalStreamEvent {
  type: "replay" | "data" | "exit" | "status" | "clear";
  sessionId: string;
  seq: number;
  data?: string;
  exitCode?: number;
  status?: "idle" | "running" | "exited" | "closed";
  cwd?: string;
  timestamp?: number;
}

/** 提案中存在 `severity === "error"` 的诊断时，禁止一键应用（红队 P0-06）。 */
export function isAssistantProposalBlocked(proposal: { diagnostics?: Array<{ severity?: string }> } | null | undefined): boolean {
  return Boolean(proposal?.diagnostics?.some((diagnostic) => diagnostic.severity === "error"));
}

/** 自动挂载上下文胶囊：当前图 → 当前选中节点 → 最近运行 → 最近错误。 */
export function buildAssistantContextRefs(source: {
  graphId?: string | null;
  graphName?: string | null;
  selectedNodeUid?: string | null;
  selectedNodeLabel?: string | null;
  latestRunId?: string | null;
  pendingError?: string | null;
}): AssistantContextRef[] {
  const refs: AssistantContextRef[] = [];
  if (source.graphId) {
    refs.push({ kind: "graph", id: source.graphId, label: source.graphName ?? source.graphId });
  }
  if (source.selectedNodeUid) {
    refs.push({
      kind: "node",
      id: source.selectedNodeUid,
      label: source.selectedNodeLabel ?? source.selectedNodeUid,
    });
  }
  if (source.latestRunId) {
    refs.push({ kind: "run", id: source.latestRunId, label: source.latestRunId });
  }
  if (source.pendingError) {
    refs.push({ kind: "error", id: source.pendingError, label: source.pendingError });
  }
  return refs;
}

/** 上下文胶囊 → RPC `contextRefs` 入参（保持声明顺序，去重）。 */
export function contextRefsPayload(refs: readonly AssistantContextRef[]): AssistantContextRef[] {
  const seen = new Set<string>();
  const out: AssistantContextRef[] = [];
  for (const ref of refs) {
    const key = `${ref.kind}:${ref.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ref);
  }
  return out;
}

export interface TextDiffSummary {
  changed: boolean;
  added: string[];
  removed: string[];
}

/**
 * 轻量行级 Diff（用于「✦ AI 帮写」采纳前的预览与自动保存脏值判定）。
 * 不做 LCS：逐行多重集合差，足够支撑文本域的可视化采纳框。
 */
export function diffLines(before: string, after: string): TextDiffSummary {
  const beforeLines = before.split(/\r?\n/);
  const afterLines = after.split(/\r?\n/);
  if (beforeLines.join("\n") === afterLines.join("\n")) {
    return { changed: false, added: [], removed: [] };
  }
  const counts = new Map<string, number>();
  for (const line of beforeLines) counts.set(line, (counts.get(line) ?? 0) + 1);
  const added: string[] = [];
  for (const line of afterLines) {
    const count = counts.get(line) ?? 0;
    if (count > 0) counts.set(line, count - 1);
    else added.push(line);
  }
  const remaining = new Map<string, number>();
  for (const line of afterLines) remaining.set(line, (remaining.get(line) ?? 0) + 1);
  const removed: string[] = [];
  for (const line of beforeLines) {
    const count = remaining.get(line) ?? 0;
    if (count > 0) remaining.set(line, count - 1);
    else removed.push(line);
  }
  return { changed: true, added, removed };
}

// ═══════════════════════════════════════════════════════════════════════
// Wave 4 · W4-7 应用层纯逻辑
//
// 这些判定被 `Pages.tsx` 直接使用，同时必须能被 `node --test` 直接导入；
// `.tsx` 无法被原生 Node 测试加载，因此把可验证逻辑收敛在本文件。
// ═══════════════════════════════════════════════════════════════════════

export interface GalleryGraphLike {
  graphId: string;
  name: string;
  description?: string;
  profileTags?: string[];
}

/** W4-7 图库实时搜索：按图名 / graphId / profileTags 不区分大小写过滤。 */
export function filterGalleryGraphs<T extends GalleryGraphLike>(graphs: readonly T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...graphs];
  return graphs.filter((graph) => {
    const haystack = [graph.graphId, graph.name, graph.description ?? "", ...(graph.profileTags ?? [])]
      .join("\n")
      .toLowerCase();
    return haystack.includes(q);
  });
}

/** W4-7 首次冷启动引导：仅 Live 模式、零已配 Provider、用户未关闭时展示。 */
export function shouldShowOnboarding(input: {
  mode: "live" | "demo";
  configuredProviders: number;
  dismissed: boolean;
}): boolean {
  return input.mode === "live" && input.configuredProviders <= 0 && !input.dismissed;
}

/** 人类可读体积；非法/缺失返回 `—`。 */
export function formatBytes(bytes: number | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** UTF-8 字节数（产物正文回退体积）。 */
export function byteLength(text: string): number {
  if (!text) return 0;
  if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(text).length;
  return text.length;
}

export interface ArtifactSlotLike {
  entry: number;
  status?: string;
  output?: { content?: string };
  workspaceSnapBefore?: string;
  workspaceSnapAfter?: string;
  artifactRefs?: Array<{ path: string; version?: number; producerNodeUid?: string }>;
}

/**
 * W4-7 产物 → 留档快照匹配（纯逻辑）：
 * 优先取 `artifactRefs` 显式引用该路径的最新留档；没有显式引用时回退最新一条有正文的留档。
 */
export function pickArtifactEntry<T extends ArtifactSlotLike>(entries: readonly T[], path?: string): T | null {
  if (!path || entries.length === 0) return null;
  const referencing = entries.filter((entry) => entry.artifactRefs?.some((ref) => ref.path === path));
  const candidates = referencing.length > 0 ? referencing : entries;
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const entry = candidates[i]!;
    if (typeof entry.output?.content === "string") return entry;
  }
  return candidates[candidates.length - 1] ?? null;
}

/** 取留档的前后快照对；缺失任一侧返回 null（Diff Tab 走空态提示）。 */
export function snapshotPairOf(entry: ArtifactSlotLike | null | undefined): { snapRefA: string; snapRefB: string } | null {
  if (!entry?.workspaceSnapBefore || !entry.workspaceSnapAfter) return null;
  return { snapRefA: entry.workspaceSnapBefore, snapRefB: entry.workspaceSnapAfter };
}

/** 统一 Diff 补丁行着色分类。 */
export type PatchLineKind = "add" | "del" | "meta" | "context";

export function parsePatchLines(patch: string | undefined): Array<{ kind: PatchLineKind; text: string }> {
  if (!patch) return [];
  return patch.split(/\r?\n/).map((text) => {
    if (
      text.startsWith("+++") ||
      text.startsWith("---") ||
      text.startsWith("@@") ||
      text.startsWith("diff ") ||
      text.startsWith("index ")
    ) {
      return { kind: "meta" as const, text };
    }
    if (text.startsWith("+")) return { kind: "add" as const, text };
    if (text.startsWith("-")) return { kind: "del" as const, text };
    return { kind: "context" as const, text };
  });
}

/** 左栏验收清单 → 内核 evidenceRef 列表（去重、保持声明顺序）。 */
export function collectEvidenceRefs(checked: ReadonlyArray<{ evidenceRef?: string }> | undefined): string[] {
  const out: string[] = [];
  for (const item of checked ?? []) {
    if (item.evidenceRef && !out.includes(item.evidenceRef)) out.push(item.evidenceRef);
  }
  return out;
}

export interface EvidenceTraceLike {
  id: string;
  nodeUid?: string;
  tool?: string;
  status?: string;
  summary?: string;
  durationMs?: number;
  entry?: number;
}

/**
 * 证据 Tab 过滤：点击具体 evidenceRef 时只看该条；否则显示与本 Run 验收关联的全部留痕。
 * 老 Daemon 未实现 `run.tools`（traces 为空）时返回空数组，绝不伪造证据。
 */
export function selectEvidenceTraces<T extends EvidenceTraceLike>(
  traces: readonly T[],
  refs: readonly string[],
  focusRef?: string | null,
): T[] {
  const wanted = focusRef ? [focusRef] : refs;
  if (wanted.length === 0) return [...traces];
  return traces.filter((trace) => wanted.includes(trace.id));
}

// ═══════════════════════════════════════════════════════════════════════
// Wave 6 · W6-6 多项目工作区 / Markdown 真源 / 1 分钟导览 纯逻辑
//
// `types.ts` 归全波次共享、本轨不可改；新增 RPC 的前端镜像类型与
// 可被 `node --test` 直接导入的纯判定全部收敛在本文件。
// ═══════════════════════════════════════════════════════════════════════

/** `project.list / open / switch` 返回的单个项目摘要（与后端 projects.json 同构）。 */
export interface ProjectSummary {
  projectId: string;
  name: string;
  /** 完整本地磁盘路径——UI 永远展示它，避免用户不知道方解石在操作哪个文件夹。 */
  path: string;
  git: boolean;
  gitBranch?: string;
  gitDirty?: boolean;
  createdAt?: number;
  lastOpenedAt?: number;
}

/** `project.list` 出参；也是 App 持有的项目工作区视图状态。 */
export interface ProjectListResult {
  activeProjectId: string;
  activeWorkspaceDir: string;
  projects: ProjectSummary[];
}

export interface ProjectOpenInput {
  path: string;
  name?: string;
  createIfMissing?: boolean;
  initGit?: boolean;
}

export interface ProjectOpenResult {
  project: ProjectSummary;
  activeWorkspaceDir: string;
}

export interface ContextReadInput {
  scope: "project" | "graph" | "node";
  graphId?: string;
  nodeUid?: string;
  file: string;
}

export interface ContextWriteInput extends ContextReadInput {
  content: string;
}

export interface ContextFileResult {
  path: string;
  exists: boolean;
  content: string;
  updatedAt: number | null;
}

export interface ContextWriteResult {
  ok: true;
  path: string;
  updatedAt: number;
}

export interface DiscoverRemoteModelsResult {
  ok: boolean;
  normalizedBaseUrl: string;
  models: Array<{ id: string; name: string }>;
  error?: string;
}

export interface LoadedModelsResult {
  ok: true;
  providerId: string;
  loadedModelIds: string[];
}

/** 路径末段（兼容 Windows `\` 与 POSIX `/`）；无末段返回空串。 */
export function basenameOfPath(path: string): string {
  const parts = String(path ?? "").split(/[\\/]+/).filter((part) => part.length > 0);
  return parts[parts.length - 1] ?? "";
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * 容错读取单个项目摘要（老/新后端字段命名差异：`projectId|id`，`path|workspaceDir|root`，
 * `git: boolean|{branch,dirty}`）。路径或 id 缺失的一律丢弃，绝不伪造磁盘路径。
 */
export function normalizeProjectSummary(raw: unknown): ProjectSummary | null {
  if (!isPlainRecord(raw)) return null;
  const path = textOf(raw.path) ?? textOf(raw.workspaceDir) ?? textOf(raw.root) ?? textOf(raw.dir);
  if (!path) return null;
  const gitRaw = raw.git;
  const gitObj = isPlainRecord(gitRaw) ? gitRaw : null;
  const git = gitRaw === true || gitObj !== null || raw.isGit === true || typeof raw.gitBranch === "string";
  const projectId = textOf(raw.projectId) ?? textOf(raw.id) ?? basenameOfPath(path).toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
  if (!projectId) return null;
  const name = textOf(raw.name) ?? (basenameOfPath(path) || projectId);
  const gitBranch = textOf(gitObj?.branch) ?? textOf(raw.gitBranch) ?? textOf(raw.branch);
  const gitStatus = textOf(gitObj?.status) ?? textOf(raw.gitStatus);
  const gitDirty = gitObj?.dirty === true || raw.gitDirty === true || gitStatus === "dirty";
  return {
    projectId,
    name,
    path,
    git,
    ...(gitBranch ? { gitBranch } : {}),
    ...(git || gitDirty ? { gitDirty } : {}),
    ...(typeof raw.createdAt === "number" ? { createdAt: raw.createdAt } : {}),
    ...(typeof raw.lastOpenedAt === "number" ? { lastOpenedAt: raw.lastOpenedAt } : {}),
  };
}

/** 容错读取 `project.list` 整个出参；结构不可识别时返回 null（上层平滑回退 system.info）。 */
export function normalizeProjectListResult(raw: unknown): ProjectListResult | null {
  if (!isPlainRecord(raw)) return null;
  const listRaw = raw.projects;
  if (!Array.isArray(listRaw)) return null;
  const projects = listRaw
    .map((item) => normalizeProjectSummary(item))
    .filter((item): item is ProjectSummary => item !== null);
  const activeWorkspaceDir = textOf(raw.activeWorkspaceDir) ?? textOf(raw.workspaceDir) ?? "";
  if (projects.length === 0 && !activeWorkspaceDir) return null;
  const activeProjectId = textOf(raw.activeProjectId) ?? projects[0]?.projectId ?? "";
  const active = projects.find((project) => project.projectId === activeProjectId);
  return {
    activeProjectId,
    activeWorkspaceDir: activeWorkspaceDir || active?.path || "",
    projects,
  };
}

/** 老 Daemon 无 `project.*` 时：用 `system.info.workspace` 展示单一当前路径，零报错。 */
export function projectFallbackFromSystemInfo(info: SystemInfo | null | undefined): ProjectListResult {
  const path = textOf(info?.workspace) ?? "";
  if (!path) return { activeProjectId: "", activeWorkspaceDir: "", projects: [] };
  const name = basenameOfPath(path) || "当前工作区";
  return {
    activeProjectId: "workspace",
    activeWorkspaceDir: path,
    projects: [{ projectId: "workspace", name, path, git: info?.vcsKind === "git" }],
  };
}

/** 当前活跃项目的摘要（找不到登记项时按真实路径合成只读展示项）。 */
export function activeProjectOf(state: ProjectListResult | null | undefined): ProjectSummary | null {
  if (!state) return null;
  const found = state.projects.find((project) => project.projectId === state.activeProjectId);
  if (found) return found;
  if (!state.activeWorkspaceDir) return null;
  return {
    projectId: state.activeProjectId || "workspace",
    name: basenameOfPath(state.activeWorkspaceDir) || "当前工作区",
    path: state.activeWorkspaceDir,
    git: false,
  };
}

/**
 * 已载入可用模型数：
 * - 新 Daemon / Demo 返回 `loaded: boolean` → 只数 `loaded === true`；
 * - 老 Daemon 完全没有 `loaded` 字段 → N-1 回退为已配置（configured）模型数。
 */
export function countLoadedModels(models: readonly ModelCatalogItem[]): number {
  const hasLoadedFlag = models.some((model) => typeof (model as { loaded?: unknown }).loaded === "boolean");
  if (hasLoadedFlag) return models.filter((model) => (model as { loaded?: boolean }).loaded === true).length;
  return models.filter((model) => model.configured === true).length;
}

/** 首次进入自动弹出导览：仅 Live、工作区为空、用户未勾选「不再自动弹出」。 */
export function shouldAutoOpenGuide(input: {
  mode: "live" | "demo";
  graphCount: number;
  dismissed: boolean;
}): boolean {
  return input.mode === "live" && input.graphCount <= 0 && !input.dismissed;
}

export const QUICKSTART_DISMISSED_KEY = "calcite.quickstart.dismissed";

export interface KeyValueStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): KeyValueStorageLike | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

/** 读取「不再自动弹出」偏好（私密窗口禁用 localStorage 时安全返回 false）。 */
export function readQuickStartDismissed(storage?: KeyValueStorageLike | null): boolean {
  try {
    const target = storage === undefined ? defaultStorage() : storage;
    return target?.getItem(QUICKSTART_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

/** 写入「不再自动弹出」偏好；`false` 会显式写回 `0` 以便用户随时撤销。 */
export function writeQuickStartDismissed(dismissed: boolean, storage?: KeyValueStorageLike | null): void {
  try {
    const target = storage === undefined ? defaultStorage() : storage;
    target?.setItem(QUICKSTART_DISMISSED_KEY, dismissed ? "1" : "0");
  } catch (err) {
    console.debug("[transport] persist quickstart dismissed flag failed:", err);
  }
}

/** 读取助手权限档位（默认 `copilot`；支持 5 档 + 简写别名，非法值安全回退）。 */
export function readAssistantPermissionTier(storage?: KeyValueStorageLike | null): AssistantPermissionTier {
  try {
    const target = storage === undefined ? defaultStorage() : storage;
    const raw = target?.getItem(ASSISTANT_PERMISSION_TIER_KEY);
    if (
      raw === "readonly" ||
      raw === "copilot" ||
      raw === "autonomous" ||
      raw === "bypass" ||
      raw === "autorder"
    ) {
      return raw;
    }
    if (raw === "read") return "readonly";
    if (raw === "byhelp") return "copilot";
    if (raw === "auto") return "autonomous";
    return "copilot";
  } catch {
    return "copilot";
  }
}

/** 持久化 L4 助手权限档位至 `calcite.assistant.permissionTier`。 */
export function writeAssistantPermissionTier(tier: AssistantPermissionTier, storage?: KeyValueStorageLike | null): void {
  try {
    const target = storage === undefined ? defaultStorage() : storage;
    target?.setItem(ASSISTANT_PERMISSION_TIER_KEY, tier);
  } catch (err) {
    console.debug("[transport] persist assistant permission tier failed:", err);
  }
}

const ENDPOINT_PATH_SUFFIXES = ["/chat/completions", "/completions", "/responses", "/messages", "/models"] as const;

/**
 * OpenAI 兼容 Base URL 规整（与 Track A `NormalizeEndpointResult` 语义一致）：
 * 去掉末尾 `/`、`/chat/completions`、`/completions`、`/responses`、`/messages`、`/models`，
 * 非 http(s) 或非法网址明确返回 error（绝不静默吞掉）。
 */
export function normalizeRemoteBaseUrl(raw: string): { baseUrl: string; changed: boolean; error?: string } {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return { baseUrl: "", changed: false, error: "Base URL 不能为空" };
  if (/[\r\n\u0000-\u001f]/.test(trimmed)) {
    return { baseUrl: trimmed, changed: false, error: "Base URL 不得包含换行或控制字符" };
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { baseUrl: trimmed, changed: false, error: `Base URL 不是合法网址：${trimmed}` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { baseUrl: trimmed, changed: false, error: "Base URL 仅支持 http:// 或 https://" };
  }
  let path = url.pathname.replace(/\/+$/, "");
  let stripped = true;
  while (stripped) {
    stripped = false;
    for (const suffix of ENDPOINT_PATH_SUFFIXES) {
      if (path.toLowerCase().endsWith(suffix)) {
        path = path.slice(0, -suffix.length).replace(/\/+$/, "");
        stripped = true;
        break;
      }
    }
  }
  const baseUrl = `${url.origin}${path}`;
  const changed = baseUrl !== trimmed.replace(/\/+$/, "") || Boolean(url.search) || Boolean(url.hash);
  return { baseUrl, changed };
}
