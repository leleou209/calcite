/**
 * @calcite/contract —— Calcite Workbench Kernel v2 契约层（纯 TypeScript，零 Node/DOM 运行时依赖）。
 *
 * 1. ResourceUri 统一资源寻址（12 种协议，严防 `..` 穿越与 NUL 字节）；
 * 2. SurfaceDescriptor 面板槽位语义 + DocumentHandlerDescriptor 纯函数路由器；
 * 3. ActiveContext 上下文总线快照；
 * 4. CalciteAppManifest (App Spec v2) 与 MCP 严格正交分离 + `BUILTIN_CALCITE_APPS` 冻结目录。
 */
import type {
  CalcitePluginAgentRuntimeContribution,
  CalcitePluginPrefabContribution,
  CalcitePluginTemplateContribution,
  CalcitePluginThemeContribution,
} from "./plugins.ts";

// ── 1. ResourceUri 统一资源寻址原语 ──

export const CALCITE_RESOURCE_SCHEMES = Object.freeze([
  "workspace", "graph", "node", "run", "artifact", "blob",
  "worktree", "knowledge", "terminal", "browser", "git-diff", "app",
] as const);

export type CalciteResourceScheme = (typeof CALCITE_RESOURCE_SCHEMES)[number];
const SCHEME_SET: ReadonlySet<string> = new Set<string>(CALCITE_RESOURCE_SCHEMES);

export interface ParsedResourceUri {
  raw: string;
  scheme: CalciteResourceScheme;
  authority: string;
  path: string;
  query: Record<string, string>;
  fragment?: string;
}

export interface BuildResourceUriInput {
  scheme: CalciteResourceScheme;
  authority?: string;
  path?: string;
  query?: Record<string, string | number | boolean | undefined>;
  fragment?: string;
}

function safeDecode(raw: string): string | null {
  try { return decodeURIComponent(raw); } catch { return null; }
}

function hasUnsafeSegment(raw: string): boolean {
  if (raw.includes("\0") || /%00/i.test(raw)) return true;
  const decoded = safeDecode(raw);
  if (decoded === null || decoded.includes("\0")) return true;
  const check = (s: string): boolean => {
    const norm = s.replace(/\\/g, "/");
    return norm.split("/").includes("..") || /^[A-Za-z]:/.test(norm.replace(/^\/+/, ""));
  };
  return check(raw) || check(decoded);
}

/** 解析 `scheme://authority/path?k=v#frag`，校验协议白名单并拒绝 NUL 字节与 `..` 穿越。 */
export function parseResourceUri(raw: string): ParsedResourceUri | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0") || /%00/i.test(trimmed)) return null;
  const sepIdx = trimmed.indexOf("://");
  if (sepIdx <= 0) return null;
  const schemeRaw = trimmed.slice(0, sepIdx).toLowerCase();
  if (!SCHEME_SET.has(schemeRaw)) return null;

  let rest = trimmed.slice(sepIdx + 3);
  let fragment: string | undefined;
  const hashIdx = rest.indexOf("#");
  if (hashIdx >= 0) {
    const decFrag = safeDecode(rest.slice(hashIdx + 1));
    if (decFrag === null || decFrag.includes("\0")) return null;
    fragment = decFrag;
    rest = rest.slice(0, hashIdx);
  }

  const query: Record<string, string> = {};
  const qIdx = rest.indexOf("?");
  if (qIdx >= 0) {
    const qStr = rest.slice(qIdx + 1);
    rest = rest.slice(0, qIdx);
    for (const pair of qStr.split("&")) {
      if (!pair) continue;
      const eqIdx = pair.indexOf("=");
      const k = safeDecode(eqIdx >= 0 ? pair.slice(0, eqIdx) : pair);
      const v = safeDecode(eqIdx >= 0 ? pair.slice(eqIdx + 1) : "");
      if (k === null || v === null || k.includes("\0") || v.includes("\0")) return null;
      if (k.length > 0) query[k] = v;
    }
  }

  if (hasUnsafeSegment(rest)) return null;
  const slashIdx = rest.indexOf("/");
  const authority = safeDecode(slashIdx >= 0 ? rest.slice(0, slashIdx) : rest);
  const decodedPath = safeDecode(slashIdx >= 0 ? rest.slice(slashIdx) : "");
  if (authority === null || decodedPath === null || hasUnsafeSegment(authority) || hasUnsafeSegment(decodedPath)) {
    return null;
  }
  return {
    raw: trimmed,
    scheme: schemeRaw as CalciteResourceScheme,
    authority,
    path: decodedPath.replace(/\\/g, "/"),
    query,
    ...(fragment !== undefined ? { fragment } : {}),
  };
}

/** 构造规范化 Calcite ResourceUri；非法协议、`..` 穿越或 NUL 字节立即抛错。 */
export function buildResourceUri(input: BuildResourceUriInput): string {
  if (!SCHEME_SET.has(input.scheme)) throw new Error(`Invalid Calcite resource scheme: ${String(input.scheme)}`);
  const authority = (input.authority ?? "").trim();
  const rawPath = (input.path ?? "").replace(/\\/g, "/");
  if (hasUnsafeSegment(authority) || hasUnsafeSegment(rawPath)) {
    throw new Error(`Unsafe Calcite resource URI path or authority: "${authority}${rawPath}"`);
  }
  const encodedAuth = authority ? encodeURIComponent(authority) : "";
  const cleanPath = rawPath.replace(/^\/+/, "");
  const encodedPath = cleanPath ? `/${cleanPath.split("/").map((s) => encodeURIComponent(s)).join("/")}` : "";

  let queryPart = "";
  if (input.query) {
    const pairs: string[] = [];
    for (const key of Object.keys(input.query).sort((a, b) => a.localeCompare(b))) {
      const val = input.query[key];
      if (val === undefined) continue;
      const valStr = String(val);
      if (key.includes("\0") || valStr.includes("\0")) throw new Error(`Unsafe NUL byte in URI query "${key}"`);
      pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(valStr)}`);
    }
    if (pairs.length > 0) queryPart = `?${pairs.join("&")}`;
  }
  let fragPart = "";
  if (input.fragment !== undefined && input.fragment.length > 0) {
    if (input.fragment.includes("\0")) throw new Error("Unsafe NUL byte in URI fragment");
    fragPart = `#${encodeURIComponent(input.fragment)}`;
  }
  return `${input.scheme}://${encodedAuth}${encodedPath}${queryPart}${fragPart}`;
}

export function isCalciteResourceUri(raw: string): boolean {
  return parseResourceUri(raw) !== null;
}

// ── 2. SurfaceDescriptor & DocumentHandlerDescriptor ──

export interface BilingualLabels { readonly zh: string; readonly en: string; }
export type SurfaceRole = "canvas" | "editor" | "manager" | "tool" | "console" | "assistant" | "inspector";
export type SurfaceSlot = "main" | "left" | "right" | "bottom" | "floating";
export type SurfaceInstanceMode = "singleton" | "per-resource" | "multi";
export type SurfaceKeepAlivePolicy = "unmount-on-blur" | "keep-alive-while-open";
export type SurfaceWorkspaceSwitchPolicy = "close" | "reset" | "keep";

export interface SurfaceDescriptor {
  readonly id: string;
  readonly appId: string;
  readonly role: SurfaceRole;
  readonly labels: BilingualLabels;
  readonly allowedSlots: readonly SurfaceSlot[];
  readonly defaultSlot: SurfaceSlot;
  readonly instanceMode: SurfaceInstanceMode;
  readonly keepAlive: SurfaceKeepAlivePolicy;
  readonly onWorkspaceSwitch: SurfaceWorkspaceSwitchPolicy;
  readonly detachable: boolean;
  readonly icon: string;
  readonly shortcut?: string;
  readonly order: number;
}

export type DocumentHandlerCapability = "read" | "write" | "diff" | "preview" | "annotate";

export interface DocumentHandlerDescriptor {
  readonly id: string;
  readonly appId: string;
  readonly surfaceId: string;
  readonly labels: BilingualLabels;
  readonly schemes: readonly CalciteResourceScheme[];
  readonly extensions?: readonly string[];
  readonly mimePatterns?: readonly string[];
  readonly priority: number;
  readonly capabilities: readonly DocumentHandlerCapability[];
}

function normalizeExt(raw: string): string {
  const lower = raw.trim().toLowerCase();
  return !lower || lower === "*" ? lower : lower.startsWith(".") ? lower : `.${lower}`;
}

function matchMimePattern(mimeType: string, pattern: string): number {
  const m = mimeType.trim().toLowerCase().split(";")[0]!.trim();
  const p = pattern.trim().toLowerCase();
  if (!m || !p) return 0;
  if (p === m) return 3;
  if (p === "*/*") return 1;
  return p.endsWith("/*") && m.startsWith(p.slice(0, -1)) ? 2 : 0;
}

function scoreHandlerMatch(parsed: ParsedResourceUri, h: DocumentHandlerDescriptor, mimeType?: string): number {
  if (!h.schemes.includes(parsed.scheme)) return 0;
  const hasExts = Array.isArray(h.extensions) && h.extensions.length > 0;
  const hasMimes = Array.isArray(h.mimePatterns) && h.mimePatterns.length > 0;
  if (!hasExts && !hasMimes) return 1;

  const pathLower = parsed.path.toLowerCase();
  let best = 0;
  if (hasExts) {
    for (const rawExt of h.extensions!) {
      const ext = normalizeExt(rawExt);
      if (ext === "*") best = Math.max(best, 1);
      else if (ext && pathLower.endsWith(ext)) best = Math.max(best, ext.includes(".", 1) ? 4 : 3);
    }
  }
  if (hasMimes && mimeType) {
    for (const pat of h.mimePatterns!) best = Math.max(best, matchMimePattern(mimeType, pat));
  }
  return best;
}

/** 按协议/后缀/MIME 匹配文档处理器，按 `priority` 降序 → 特异度降序 → `id` 字典序确定性排列。 */
export function matchDocumentHandlers(
  uri: string,
  handlers: readonly DocumentHandlerDescriptor[],
  mimeType?: string,
): DocumentHandlerDescriptor[] {
  const parsed = parseResourceUri(uri);
  if (!parsed) return [];
  const matched: Array<{ handler: DocumentHandlerDescriptor; specificity: number }> = [];
  for (const handler of handlers) {
    const specificity = scoreHandlerMatch(parsed, handler, mimeType);
    if (specificity > 0) matched.push({ handler, specificity });
  }
  matched.sort((a, b) =>
    b.handler.priority - a.handler.priority || b.specificity - a.specificity || a.handler.id.localeCompare(b.handler.id),
  );
  return matched.map((m) => m.handler);
}

/** 选出最佳文档处理器（`preferredHandlerId` 合法命中时优先）。 */
export function resolveDocumentHandler(
  uri: string,
  handlers: readonly DocumentHandlerDescriptor[],
  opts: { preferredHandlerId?: string; mimeType?: string } = {},
): DocumentHandlerDescriptor | null {
  const matched = matchDocumentHandlers(uri, handlers, opts.mimeType);
  if (matched.length === 0) return null;
  if (opts.preferredHandlerId) {
    const pref = matched.find((h) => h.id === opts.preferredHandlerId);
    if (pref) return pref;
  }
  return matched[0] ?? null;
}

// ── 3. ActiveContext（上下文总线快照契约） ──

export interface ActiveContextDiagnostic {
  readonly code?: string;
  readonly severity: "error" | "warn" | "info";
  readonly message: string;
  readonly filePath?: string;
  readonly line?: number;
  readonly nodeUid?: string;
}

export interface ActiveContextSnapshot {
  readonly uri?: string;
  readonly surfaceId?: string;
  readonly graphId?: string;
  readonly nodeUid?: string;
  readonly filePath?: string;
  readonly languageId?: string;
  readonly selectionText?: string;
  readonly selectionRange?: { readonly startLine: number; readonly endLine: number };
  readonly diagnostics?: readonly ActiveContextDiagnostic[];
  readonly updatedAt: number;
}

// ── 4. CalciteAppManifest (App Spec v2) 与内置应用目录 ──

export type CalciteAppPermission = "fs:read" | "fs:write" | "exec" | "network" | "secret" | "ui:surface";
export type CalciteAppKind = "builtin" | "user" | "workspace";
export type CalciteAppCategory = "core" | "editor" | "manager" | "agent" | "tool" | "theme";

export interface CalciteAppCommandContribution {
  readonly id: string;
  readonly labels: BilingualLabels;
  readonly shortcut?: string;
  readonly surfaceId?: string;
  readonly when?: string;
}

export interface CalciteAppKeymapContribution {
  readonly command: string;
  readonly key: string;
  readonly when?: string;
}

export interface CalciteAppContributes {
  readonly surfaces?: readonly SurfaceDescriptor[];
  readonly documentHandlers?: readonly DocumentHandlerDescriptor[];
  readonly commands?: readonly CalciteAppCommandContribution[];
  readonly keymaps?: readonly CalciteAppKeymapContribution[];
  readonly prefabs?: readonly CalcitePluginPrefabContribution[];
  readonly templates?: readonly CalcitePluginTemplateContribution[];
  readonly agentRuntimes?: readonly CalcitePluginAgentRuntimeContribution[];
  readonly themes?: readonly CalcitePluginThemeContribution[];
}

export interface CalciteAppManifest {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly apiVersion: "1" | "2";
  readonly kind: CalciteAppKind;
  readonly category: CalciteAppCategory;
  readonly detachable: boolean;
  readonly description?: string;
  readonly descriptionZh?: string;
  readonly permissions: readonly CalciteAppPermission[];
  /** 正交 MCP 依赖声明（引用独立 MCP 层服务器 ID，应用本身不混装 MCP 服务器）。 */
  readonly requiresMcp?: readonly string[];
  readonly contributes?: CalciteAppContributes;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const k of Object.keys(value as object)) deepFreeze((value as Record<string, unknown>)[k]);
  }
  return value;
}

interface BuiltinAppSeed {
  id: string;
  name: string;
  category: CalciteAppCategory;
  detachable: boolean;
  desc: string;
  descZh: string;
  perms: readonly CalciteAppPermission[];
  surface?: [
    SurfaceRole, BilingualLabels, readonly SurfaceSlot[], SurfaceSlot,
    SurfaceInstanceMode, SurfaceKeepAlivePolicy, SurfaceWorkspaceSwitchPolicy,
    string, number, string?,
  ];
  handlers?: readonly Omit<DocumentHandlerDescriptor, "appId" | "surfaceId">[];
  agentRuntimes?: readonly CalcitePluginAgentRuntimeContribution[];
  prefabs?: readonly CalcitePluginPrefabContribution[];
}

function makeBuiltinApp(s: BuiltinAppSeed): CalciteAppManifest {
  const short = s.id.replace(/^builtin:/, "");
  const surfaceId = `surface:${short}`;
  const surfaces: SurfaceDescriptor[] | undefined = s.surface
    ? [{
        id: surfaceId, appId: s.id, role: s.surface[0], labels: s.surface[1],
        allowedSlots: s.surface[2], defaultSlot: s.surface[3], instanceMode: s.surface[4],
        keepAlive: s.surface[5], onWorkspaceSwitch: s.surface[6], detachable: s.detachable,
        icon: s.surface[7], order: s.surface[8], ...(s.surface[9] ? { shortcut: s.surface[9] } : {}),
      }]
    : undefined;
  const documentHandlers = s.handlers?.map((h) => ({ ...h, appId: s.id, surfaceId }));
  const contributes: CalciteAppContributes = {
    ...(surfaces ? { surfaces } : {}),
    ...(documentHandlers ? { documentHandlers } : {}),
    ...(s.agentRuntimes ? { agentRuntimes: s.agentRuntimes } : {}),
    ...(s.prefabs ? { prefabs: s.prefabs } : {}),
  };
  return deepFreeze<CalciteAppManifest>({
    id: s.id, name: s.name, version: "2.0.0", apiVersion: "2", kind: "builtin",
    category: s.category, detachable: s.detachable, description: s.desc, descriptionZh: s.descZh,
    permissions: s.perms, ...(Object.keys(contributes).length > 0 ? { contributes } : {}),
  });
}

const CODE_EXTS = [
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".jsonc", ".md", ".txt",
  ".py", ".css", ".scss", ".html", ".xml", ".svg", ".yml", ".yaml", ".toml", ".sh", ".ps1", ".sql",
] as const;

/** 官方冻结内置应用目录：7 个核心不可卸载基座 + 5 个编辑器族 + 8 个交互工具/管理中心 + 1 个外部 Agent 运行时。 */
export const BUILTIN_CALCITE_APPS: readonly CalciteAppManifest[] = deepFreeze([
  // ── 核心不可卸载基座（7）──
  makeBuiltinApp({
    id: "builtin:flow-canvas", name: "Flow Canvas", category: "core", detachable: false,
    desc: "Visual node-graph workflow editor and execution canvas.", descZh: "多智能体可视化节点画布与执行工作区。",
    perms: ["ui:surface", "fs:read", "fs:write"],
    surface: ["canvas", { zh: "流程画布", en: "Flow Canvas" }, ["main"], "main", "per-resource", "keep-alive-while-open", "reset", "workflow", 10],
    handlers: [
      { id: "handler:flow-canvas", labels: { zh: "流程画布", en: "Flow Canvas" }, schemes: ["graph"], priority: 100, capabilities: ["read", "write"] },
      { id: "handler:flow-canvas-file", labels: { zh: "流程画布包", en: "Calcite Workflow Bundle" }, schemes: ["workspace", "artifact"], extensions: [".calcite.json"], priority: 100, capabilities: ["read", "write"] },
    ],
  }),
  makeBuiltinApp({
    id: "builtin:assistant-brain", name: "AI Assistant", category: "core", detachable: false,
    desc: "Workspace-aware AI orchestrator with graph patching and memory.", descZh: "具备画布改图、记忆与上下文融合能力的 AI 助手大脑。",
    perms: ["ui:surface", "network"],
    surface: ["assistant", { zh: "AI 助手", en: "AI Assistant" }, ["right", "floating"], "right", "singleton", "keep-alive-while-open", "reset", "sparkles", 20, "Mod+J"],
  }),
  makeBuiltinApp({
    id: "builtin:resource-assets", name: "Workspace Explorer & Assets", category: "core", detachable: false,
    desc: "Workspace file tree, mounts, and run artifact shelf.", descZh: "工作区文件资源管理器、挂载目录与运行产物资产架。",
    perms: ["ui:surface", "fs:read"],
    surface: ["manager", { zh: "资源与文件", en: "Explorer & Assets" }, ["left"], "left", "singleton", "keep-alive-while-open", "reset", "folder", 30],
  }),
  makeBuiltinApp({
    id: "builtin:prefab-factory", name: "Prefab Factory", category: "core", detachable: false,
    desc: "Author, customize, and manage node prefabs, chambers, and packs.", descZh: "预制件工厂：快速制作与定制节点预制件、室芯片与组合包。",
    perms: ["ui:surface", "fs:read", "fs:write"],
    surface: ["manager", { zh: "预制件工厂", en: "Prefab Factory" }, ["main", "floating"], "floating", "singleton", "unmount-on-blur", "close", "blocks", 40],
  }),
  makeBuiltinApp({
    id: "builtin:mission-room", name: "Mission Room", category: "core", detachable: false,
    desc: "Multi-agent governance supervision, plans, and worktree sign-off.", descZh: "多智能体任务作战室：指挥链统筹、计划督办与 Worktree 签收。",
    perms: ["ui:surface", "fs:read"],
    surface: ["manager", { zh: "作战室", en: "Mission Room" }, ["main", "floating"], "main", "singleton", "unmount-on-blur", "reset", "shield", 50],
  }),
  makeBuiltinApp({
    id: "builtin:graph-versions", name: "Graph Versions & Branches", category: "core", detachable: false,
    desc: "Graph history timeline, snapshots, and time-travel branches.", descZh: "图谱版本历史、运行快照与时间旅行分支管理。",
    perms: ["ui:surface", "fs:read"],
    surface: ["manager", { zh: "版本与分支", en: "Versions & Branches" }, ["left", "floating"], "floating", "singleton", "unmount-on-blur", "close", "git-branch", 60],
  }),
  makeBuiltinApp({
    id: "builtin:bottom-console", name: "Bottom Console", category: "core", detachable: false,
    desc: "Unified run logs, traces, problems, and docked console host.", descZh: "底部统一控制台：运行日志、工具轨迹、问题诊断与停靠面板。",
    perms: ["ui:surface"],
    surface: ["console", { zh: "控制台", en: "Console" }, ["bottom"], "bottom", "singleton", "keep-alive-while-open", "reset", "terminal", 70],
  }),
  // ── 可插拔文档编辑器族（5）──
  makeBuiltinApp({
    id: "builtin:code-editor", name: "Code & Markdown Editor", category: "editor", detachable: true,
    desc: "Multi-tab CodeMirror 6 source code and Markdown editor.", descZh: "基于 CodeMirror 6 的多标签代码与 Markdown 编辑器。",
    perms: ["ui:surface", "fs:read", "fs:write"],
    surface: ["editor", { zh: "代码编辑器", en: "Code Editor" }, ["main", "floating"], "main", "per-resource", "keep-alive-while-open", "close", "code", 110],
    handlers: [{ id: "handler:code-editor", labels: { zh: "代码编辑器", en: "Code Editor" }, schemes: ["workspace", "artifact", "knowledge", "worktree"], extensions: CODE_EXTS, mimePatterns: ["text/*", "application/json"], priority: 50, capabilities: ["read", "write"] }],
  }),
  makeBuiltinApp({
    id: "builtin:diff-viewer", name: "Side-by-Side Diff Viewer", category: "editor", detachable: true,
    desc: "Native side-by-side and unified Git / Worktree diff reviewer.", descZh: "原生双栏与行内 Git / Worktree 差异审阅器。",
    perms: ["ui:surface", "fs:read"],
    surface: ["editor", { zh: "差异对比", en: "Diff Viewer" }, ["main", "floating"], "main", "per-resource", "unmount-on-blur", "close", "diff", 120],
    handlers: [{ id: "handler:diff-viewer", labels: { zh: "差异对比", en: "Diff Viewer" }, schemes: ["git-diff", "worktree"], priority: 90, capabilities: ["read", "diff"] }],
  }),
  makeBuiltinApp({
    id: "builtin:image-studio", name: "Image Studio", category: "editor", detachable: true,
    desc: "Image inspection, cropping, and visual annotation studio.", descZh: "图像预览、裁剪与区域圈选标注工坊。",
    perms: ["ui:surface", "fs:read", "fs:write"],
    surface: ["editor", { zh: "图像工坊", en: "Image Studio" }, ["main", "floating"], "main", "per-resource", "unmount-on-blur", "close", "image", 130],
    handlers: [{ id: "handler:image-studio", labels: { zh: "图像工坊", en: "Image Studio" }, schemes: ["workspace", "artifact", "blob"], extensions: [".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"], mimePatterns: ["image/*"], priority: 80, capabilities: ["read", "preview", "annotate"] }],
  }),
  makeBuiltinApp({
    id: "builtin:media-player", name: "Media Player", category: "editor", detachable: true,
    desc: "Audio and video preview player for run outputs and assets.", descZh: "音视频素材与合成产物播放器。",
    perms: ["ui:surface", "fs:read"],
    surface: ["editor", { zh: "媒体播放器", en: "Media Player" }, ["main", "floating"], "main", "per-resource", "unmount-on-blur", "close", "film", 140],
    handlers: [{ id: "handler:media-player", labels: { zh: "媒体播放器", en: "Media Player" }, schemes: ["workspace", "artifact", "blob"], extensions: [".mp4", ".webm", ".mov", ".mp3", ".wav", ".ogg", ".m4a"], mimePatterns: ["video/*", "audio/*"], priority: 80, capabilities: ["read", "preview"] }],
  }),
  makeBuiltinApp({
    id: "builtin:excalidraw-board", name: "Excalidraw Whiteboard", category: "editor", detachable: true,
    desc: "Freehand architecture and storyboard whiteboard (.excalidraw).", descZh: "手绘架构图与分镜白板（支持 .excalidraw 与 .excalidraw.md）。",
    perms: ["ui:surface", "fs:read", "fs:write"],
    surface: ["editor", { zh: "白板画布", en: "Excalidraw Board" }, ["main", "floating"], "main", "per-resource", "keep-alive-while-open", "close", "pen-tool", 150],
    handlers: [{ id: "handler:excalidraw-board", labels: { zh: "白板画布", en: "Excalidraw Board" }, schemes: ["workspace", "artifact"], extensions: [".excalidraw", ".excalidraw.md"], priority: 100, capabilities: ["read", "write", "annotate"] }],
  }),
  // ── 可插拔交互工具与管理中心（8）──
  makeBuiltinApp({
    id: "builtin:terminal", name: "Integrated Terminal", category: "tool", detachable: true,
    desc: "Multi-pane interactive PTY terminal and shell grid.", descZh: "内置交互式 PTY 终端与多窗格终端网格。",
    perms: ["ui:surface", "exec"],
    surface: ["tool", { zh: "集成终端", en: "Terminal" }, ["bottom", "main", "floating"], "bottom", "multi", "keep-alive-while-open", "reset", "terminal", 210],
    handlers: [{ id: "handler:terminal", labels: { zh: "集成终端", en: "Terminal" }, schemes: ["terminal"], priority: 100, capabilities: ["read", "write"] }],
  }),
  makeBuiltinApp({
    id: "builtin:browser", name: "Built-in Browser", category: "tool", detachable: true,
    desc: "Sandboxed built-in web browser dock with automation hooks.", descZh: "沙箱隔离的内置浏览器与网页调试停靠面板。",
    perms: ["ui:surface", "network"],
    surface: ["tool", { zh: "内置浏览器", en: "Browser" }, ["main", "right", "floating"], "floating", "multi", "keep-alive-while-open", "keep", "globe", 220],
    handlers: [{ id: "handler:browser", labels: { zh: "内置浏览器", en: "Browser" }, schemes: ["browser"], priority: 100, capabilities: ["read", "preview"] }],
  }),
  makeBuiltinApp({
    id: "builtin:data-knowledge", name: "Data Tables & Knowledge Library", category: "manager", detachable: true,
    desc: "Collaborative CSV/JSONL tables, vault cabinets, and knowledge bases.", descZh: "协同数据表、文件柜仓库与项目知识图书馆。",
    perms: ["ui:surface", "fs:read", "fs:write"],
    surface: ["manager", { zh: "数据与知识库", en: "Data & Knowledge" }, ["main", "left", "floating"], "floating", "per-resource", "unmount-on-blur", "reset", "database", 230],
    handlers: [
      { id: "handler:data-knowledge", labels: { zh: "知识库", en: "Knowledge Library" }, schemes: ["knowledge"], priority: 70, capabilities: ["read", "write"] },
      { id: "handler:data-table-file", labels: { zh: "数据表", en: "Data Table" }, schemes: ["workspace", "artifact"], extensions: [".csv", ".jsonl"], priority: 70, capabilities: ["read", "write"] },
    ],
  }),
  makeBuiltinApp({
    id: "builtin:triggers", name: "Automation Triggers", category: "manager", detachable: true,
    desc: "Cron schedules, file watchers, and local HTTP webhook triggers.", descZh: "自动化触发器中心：定时调度、文件监听与本地 Webhook。",
    perms: ["ui:surface", "network"],
    surface: ["manager", { zh: "触发器中心", en: "Triggers" }, ["main", "floating"], "floating", "singleton", "unmount-on-blur", "reset", "zap", 240],
  }),
  makeBuiltinApp({
    id: "builtin:desktop-control", name: "Desktop Control", category: "tool", detachable: true,
    desc: "OS desktop observation, UI automation, and virtual-stage safety controls.", descZh: "内置电脑操控、屏幕观测与人工接管安全护栏。",
    perms: ["ui:surface", "exec"],
    surface: ["tool", { zh: "电脑操控", en: "Desktop Control" }, ["floating", "right"], "floating", "singleton", "unmount-on-blur", "keep", "monitor", 250],
  }),
  makeBuiltinApp({
    id: "builtin:app-specialists", name: "App Specialists", category: "manager", detachable: true,
    desc: "Single-instance desktop app specialist queues and concurrency gateway.", descZh: "独一应用专员调度队列与并发闸门管理。",
    perms: ["ui:surface", "exec"],
    surface: ["manager", { zh: "应用专员", en: "App Specialists" }, ["floating", "main"], "floating", "singleton", "unmount-on-blur", "keep", "cpu", 260],
  }),
  makeBuiltinApp({
    id: "builtin:workspace-search", name: "Workspace Search & Replace", category: "tool", detachable: true,
    desc: "Fast regex and literal global search & atomic replace across workspace.", descZh: "全工作区高速正则检索与原子批量替换。",
    perms: ["ui:surface", "fs:read", "fs:write"],
    surface: ["tool", { zh: "全局搜索", en: "Search" }, ["left"], "left", "singleton", "keep-alive-while-open", "reset", "search", 270, "Mod+Shift+F"],
  }),
  makeBuiltinApp({
    id: "builtin:git-scm", name: "Source Control (Git)", category: "tool", detachable: true,
    desc: "Local Git staging, commit, discard, and worktree review panel.", descZh: "本地 Git 源码控制：暂存、差异对比、提交与 Worktree 审阅。",
    perms: ["ui:surface", "fs:read", "fs:write", "exec"],
    surface: ["tool", { zh: "源码控制", en: "Source Control" }, ["left"], "left", "singleton", "keep-alive-while-open", "reset", "git-branch", 280, "Mod+Shift+G"],
  }),
  // ── 内置外部 Agent 运行时（3：Codex / Claude Code / Pi CLI，哪里用填哪里）──
  makeBuiltinApp({
    id: "builtin:codex-agent", name: "Codex Agent", category: "agent", detachable: true,
    desc: "Official Codex CLI external agent runtime (codex-jsonl streaming, workspace-write sandbox, Git worktree diffusion via pool:codex).",
    descZh: "官方内置 Codex CLI 外部编程 Agent 运行时（支持流式 JSONL 与 pool:codex 隔离扩散）。",
    perms: ["fs:read", "fs:write", "exec"],
    agentRuntimes: [{
      id: "codex", name: "Codex CLI",
      description: "OpenAI Codex CLI executing JSONL tasks inside workspace or isolated Git worktree.",
      protocol: "codex-jsonl", defaultCommand: "codex",
      defaultArgsTemplate: ["exec", "--json", "--skip-git-repo-check", "{{prompt}}"],
      probeArgs: ["--version"], prefabId: "builtin:agent-codex",
      installCommand: "npm install -g @openai/codex",
    }],
    prefabs: [{ id: "builtin:agent-codex", name: "Codex Agent", description: "External CLI coding agent node backed by ExternalAgentExecutor." }],
  }),
  makeBuiltinApp({
    id: "builtin:claude-agent", name: "Claude Code", category: "agent", detachable: true,
    desc: "Official Claude Code CLI external agent runtime (claude-stream-json streaming, pool:claude diffusion, dual graph & assistant support).",
    descZh: "官方内置 Claude Code 外部 CLI 运行时（流式事件、支持 pool:claude 与助手侧借调）。",
    perms: ["fs:read", "fs:write", "exec"],
    agentRuntimes: [{
      id: "claude", name: "Claude Code CLI",
      description: "Anthropic Claude Code CLI executing stream-json tasks inside workspace or isolated Git worktree.",
      protocol: "claude-stream-json", defaultCommand: "claude",
      defaultArgsTemplate: ["-p", "{{prompt}}", "--output-format", "stream-json", "--verbose"],
      probeArgs: ["--version"], prefabId: "builtin:agent-claude",
      installCommand: "npm install -g @anthropic-ai/claude-code",
    }],
    prefabs: [{ id: "builtin:agent-claude", name: "Claude Code", description: "External Claude Code CLI coding agent node backed by ExternalAgentExecutor." }],
  }),
  makeBuiltinApp({
    id: "builtin:pi-agent", name: "Pi CLI", category: "agent", detachable: true,
    desc: "Official Pi Coding Agent CLI external runtime (pi-json streaming, --session-id continuity, pool:pi diffusion, dual graph & assistant support).",
    descZh: "官方内置 Pi 外部 CLI 运行时（pi --mode json 流式输出、原生会话续接与助手侧借调）。",
    perms: ["fs:read", "fs:write", "exec"],
    agentRuntimes: [{
      id: "pi", name: "Pi CLI",
      description: "Pi Coding Agent CLI executing JSONL tasks inside workspace or isolated Git worktree.",
      protocol: "pi-json", defaultCommand: "pi",
      defaultArgsTemplate: ["--mode", "json", "-p", "{{prompt}}"],
      probeArgs: ["--version"], prefabId: "builtin:agent-pi",
      installCommand: "npm install -g @earendil-works/pi-coding-agent",
    }],
    prefabs: [{ id: "builtin:agent-pi", name: "Pi CLI", description: "External Pi CLI coding agent node backed by ExternalAgentExecutor." }],
  }),
]);

export const BUILTIN_CALCITE_SURFACES: readonly SurfaceDescriptor[] = deepFreeze(
  BUILTIN_CALCITE_APPS.flatMap((app) => app.contributes?.surfaces ?? []),
);

export const BUILTIN_DOCUMENT_HANDLERS: readonly DocumentHandlerDescriptor[] = deepFreeze(
  BUILTIN_CALCITE_APPS.flatMap((app) => app.contributes?.documentHandlers ?? []),
);

export function getBuiltinCalciteApp(appId: string): CalciteAppManifest | undefined {
  return BUILTIN_CALCITE_APPS.find((app) => app.id === appId);
}
