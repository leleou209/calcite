/**
 * DemoDaemon constants, error class, mount/MCP/office pure helpers.
 */
import type {
  McpServerConfig,
  McpToolInfo,
  MountKind,
  MountTreeEntry,
  NodeConfig,
  ParsedOfficeDocResult,
} from "../../types.ts";

// ── Wave 6 · W6-6 Markdown 真源白名单 / Demo 项目环境说明 ─────────────

/** 与后端 Track B 同口径：每个 scope 只允许读写这些 Markdown 真源文件。 */
export const CONTEXT_FILE_WHITELIST = {
  project: ["environment.md"],
  graph: ["goal.md", "acceptance.md", "constraints.md"],
  node: ["identity.md", "instructions.md", "memory.md"],
} as const;

export const DEMO_ENVIRONMENT_MD = [
  "# 项目环境说明",
  "",
  "> 整个项目下所有产线与 AI 助手都会共享这份环境说明。",
  "",
  "## 技术栈",
  "- TypeScript 5.9 / Node 22（原生测试，零构建依赖）",
  "",
  "## 运行命令",
  "- `pnpm typecheck`",
  "- `pnpm test`",
  "",
  "## 编码规范",
  "- 严格类型，禁止 `any`；公开函数必须有测试；提交前必须全绿。",
].join("\n");

export const DEMO_WEB_ENVIRONMENT_MD = [
  "# 项目环境说明 · my-web-app",
  "",
  "> 营销站前端工作区，方解石会直接读写这个文件夹里的真实文件。",
  "",
  "## 技术栈",
  "- Vite + React 18 + TypeScript",
  "",
  "## 运行命令",
  "- `pnpm dev`",
  "- `pnpm build`",
].join("\n");

export const DEMO_REMOTE_MODELS = [
  { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" },
  { id: "deepseek-flash", name: "DeepSeek Flash" },
  { id: "qwen-2.5-coder-32b", name: "Qwen 2.5 Coder 32B" },
];

/** Demo 内存里的“磁盘路径”规整：统一正斜杠、去尾部斜杠、保留盘符/根。 */
export function normalizeDemoPath(raw: string): string {
  return String(raw ?? "")
    .trim()
    .replace(/\\+/g, "/")
    .replace(/\/{2,}/g, "/")
    .replace(/\/+$/, "") || "/";
}

export function joinDemoPath(base: string, relative: string): string {
  return `${normalizeDemoPath(base)}/${relative.replace(/^\/+/, "")}`;
}

export class DemoRpcError extends Error {
  readonly code: number;
  readonly httpStatus: number;
  readonly domainCode?: string;
  readonly data?: Record<string, unknown>;
  constructor(code: number, message: string, httpStatus: number, domainCode?: string, data?: Record<string, unknown>) {
    super(message);
    this.name = "DemoRpcError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.domainCode = domainCode;
    this.data = data;
  }
}

export const now = Date.now();

// ═══════════════════════════════════════════════════════════════════════
// Wave 7 · W7-6 Demo 内建外部挂载（磁盘零触碰，纯内存虚拟文件树）
// ═══════════════════════════════════════════════════════════════════════

/** Demo 内置的两个外部挂载别名（与真实 `.calcite/mounts.json` 结构同构）。 */
export const DEMO_MOUNT_ALIASES = ["sample-media", "external-repo"] as const;

export interface DemoMountNode {
  kind: "dir" | "file";
  mimeType?: string;
  sizeBytes?: number;
  content?: string;
}

/** alias → 相对路径 → 虚拟节点；目录也显式登记，保证 422 目录不存在语义真实。 */
export const DEMO_MOUNT_FILES: Record<string, Record<string, DemoMountNode>> = {
  "sample-media": {
    images: { kind: "dir" },
    videos: { kind: "dir" },
    audio: { kind: "dir" },
    "images/hero.jpg": { kind: "file", mimeType: "image/jpeg", sizeBytes: 284_913 },
    "images/diagram.webp": { kind: "file", mimeType: "image/webp", sizeBytes: 96_420 },
    "images/logo.svg": { kind: "file", mimeType: "image/svg+xml", sizeBytes: 1_204, content: "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"64\" height=\"64\"><rect width=\"64\" height=\"64\" rx=\"14\" fill=\"#EAB308\"/></svg>" },
    "videos/demo.mp4": { kind: "file", mimeType: "video/mp4", sizeBytes: 4_812_004 },
    "videos/intro.webm": { kind: "file", mimeType: "video/webm", sizeBytes: 2_204_881 },
    "audio/bgm.mp3": { kind: "file", mimeType: "audio/mpeg", sizeBytes: 1_204_333 },
    "README.md": { kind: "file", mimeType: "text/markdown", sizeBytes: 860, content: "# 示例素材库\n\n> Demo 内置只读素材挂载，绝不触碰真实磁盘。\n\n- images/hero.jpg\n- videos/demo.mp4\n" },
    "notes.txt": { kind: "file", mimeType: "text/plain", sizeBytes: 340, content: "这里是 @sample-media 的演示文本，可拖到画布生成素材节点。\n" },
  },
  "external-repo": {
    src: { kind: "dir" },
    tests: { kind: "dir" },
    docs: { kind: "dir" },
    "src/index.ts": { kind: "file", mimeType: "text/typescript", sizeBytes: 612, content: "export { validatePort } from \"./portcheck.ts\";\n" },
    "src/portcheck.ts": { kind: "file", mimeType: "text/typescript", sizeBytes: 1_822, content: "export function validatePort(raw: string): number {\n  const port = Number(raw);\n  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`非法端口：${raw}`);\n  return port;\n}\n" },
    "tests/portcheck.test.ts": { kind: "file", mimeType: "text/typescript", sizeBytes: 2_401, content: "import test from \"node:test\";\nimport assert from \"node:assert/strict\";\nimport { validatePort } from \"../src/portcheck.ts\";\n\ntest(\"拒绝 0 / 65536 / 负数\", () => {\n  assert.throws(() => validatePort(\"0\"));\n  assert.throws(() => validatePort(\"65536\"));\n});\n" },
    "README.md": { kind: "file", mimeType: "text/markdown", sizeBytes: 1_050, content: "# external-repo\n\nDemo 内置外部代码仓库（可写挂载，但 Worktree 隔离，绝不污染真实仓库）。\n" },
    "package.json": { kind: "file", mimeType: "application/json", sizeBytes: 421, content: "{\n  \"name\": \"external-repo\",\n  \"type\": \"module\",\n  \"scripts\": { \"test\": \"node --test\" }\n}\n" },
    "docs/guide.md": { kind: "file", mimeType: "text/markdown", sizeBytes: 742, content: "# 挂载指南\n\n1. 在资源引入器点击「+ 引入外部资源」；\n2. 选择目录并设置只读 / 可写；\n3. 拖拽文件到画布即可生成素材或上下文节点。\n" },
  },
};

const MOUNT_MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  avif: "image/avif",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  flac: "audio/flac",
  m4a: "audio/mp4",
  md: "text/markdown",
  txt: "text/plain",
  json: "application/json",
  yaml: "text/yaml",
  yml: "text/yaml",
  toml: "text/plain",
  ts: "text/typescript",
  tsx: "text/typescript",
  js: "text/javascript",
  jsx: "text/javascript",
  css: "text/css",
  html: "text/html",
  py: "text/x-python",
  rs: "text/rust",
  go: "text/go",
  sh: "text/x-shellscript",
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
};

export const DEMO_WORKSPACE_FILES: Record<string, DemoMountNode> = {
  src: { kind: "dir" },
  docs: { kind: "dir" },
  "README.md": {
    kind: "file",
    mimeType: "text/markdown",
    sizeBytes: 420,
    content: "# calcite-demo\n\nDemo 主工作区虚拟根目录，支持 `mounts.mkdir`、`mounts.tree` 与 `mounts.parse_office`。\n",
  },
  "src/portcheck.ts": {
    kind: "file",
    mimeType: "text/typescript",
    sizeBytes: 256,
    content: "export function validatePort(raw: string): number {\n  const n = Number(raw);\n  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`非法端口：${raw}`);\n  return n;\n}\n",
  },
  "docs/metrics.csv": {
    kind: "file",
    mimeType: "text/csv",
    sizeBytes: 184,
    content: "node,runs,avg_ms,pass_rate\nn_planner,12,2100,100%\nn_engineer,15,5400,87%\nn_inspector,15,1900,93%\n",
  },
  "docs/spec.docx": {
    kind: "file",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    sizeBytes: 18_432,
  },
  "docs/architecture.pdf": {
    kind: "file",
    mimeType: "application/pdf",
    sizeBytes: 42_600,
  },
};

export interface DemoBuiltinToolItem {
  id: string;
  name: string;
  category: "file" | "exec" | "office" | "graph" | "human";
  description: string;
}

export interface DemoMcpPresetItem {
  id: string;
  name: string;
  transport: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  url?: string;
  description: string;
  category: string;
}

export const DEMO_BUILTIN_TOOLS: readonly DemoBuiltinToolItem[] = [
  { id: "read", name: "read · 读取文件", category: "file", description: "读取工作区或授权目录中的代码与文本文件" },
  { id: "write", name: "write · 写入文件", category: "file", description: "创建或覆盖工作区内的目标文件" },
  { id: "edit", name: "edit · 精准替换", category: "file", description: "按上下文片段精准局部修改代码" },
  { id: "grep", name: "grep · 全文检索", category: "file", description: "正则/关键词高速搜索工作区源码" },
  { id: "find", name: "find · 文件查找", category: "file", description: "按通配符列出目录与文件树" },
  { id: "ls", name: "ls · 列目录", category: "file", description: "查看指定目录的条目清单" },
  { id: "bash", name: "bash · 终端命令", category: "exec", description: "在受控工作区内执行构建、单测与脚本命令" },
  { id: "office_parse", name: "office_parse · 办公文档解析", category: "office", description: "自动提取 PDF / Word / PPT / Excel / CSV 的结构化文本与表格" },
  { id: "ask_human", name: "ask_human · 人工澄清", category: "human", description: "在关键分歧点暂停并向人类发起就地交互提问" },
  { id: "submit_plan", name: "submit_plan · 提交规划", category: "graph", description: "规划师提交结构化任务清单与验收条款" },
  { id: "judge_decision", name: "judge_decision · 质检裁决", category: "graph", description: "质检员输出 PASS / REJECT 与可执行修复意见" },
];

export const DEMO_MCP_PRESETS: readonly DemoMcpPresetItem[] = [
  {
    id: "filesystem",
    name: "Filesystem 文件系统",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
    description: "安全读写指定目录的文件系统 MCP",
    category: "本地文件",
  },
  {
    id: "playwright",
    name: "Playwright 浏览器自动化",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@playwright/mcp@latest"],
    description: "驱动真实浏览器截图、点击与端到端页面采集",
    category: "浏览器",
  },
  {
    id: "fetch",
    name: "Fetch 网页抓取",
    transport: "stdio",
    command: "uvx",
    args: ["mcp-server-fetch"],
    description: "抓取网页并转为干净 Markdown 喂给下游模型",
    category: "网络采集",
  },
  {
    id: "github",
    name: "GitHub 仓库与 PR",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
    description: "查询 Issue、PR、代码搜索与仓库状态（需配置 GITHUB_PERSONAL_ACCESS_TOKEN）",
    category: "研发协作",
  },
  {
    id: "context7",
    name: "Context7 实时文档检索",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@upstash/context7-mcp@latest"],
    description: "拉取开源库最新版本的官方文档与代码示例",
    category: "知识文档",
  },
  {
    id: "sqlite",
    name: "SQLite 本地数据库",
    transport: "stdio",
    command: "uvx",
    args: ["mcp-server-sqlite", "--db-path", "./data.db"],
    description: "结构化 SQL 查询与轻量数据分析",
    category: "数据存储",
  },
  {
    id: "memory",
    name: "Knowledge Graph 长期记忆",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-memory"],
    description: "跨会话实体-关系知识图谱记忆",
    category: "记忆",
  },
  {
    id: "sequential-thinking",
    name: "Sequential Thinking 深度推理",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-sequential-thinking"],
    description: "多步假设验证与分步推演工具",
    category: "推理增强",
  },
];

export function sanitizeDemoMcpId(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || `mcp-${Date.now().toString(36)}`;
}

export function simulatedToolsForMcp(server: McpServerConfig): McpToolInfo[] {
  switch (server.id) {
    case "filesystem":
      return [
        { name: "read_file", description: "读取授权目录中的文件内容" },
        { name: "write_file", description: "写入或创建目标文件" },
        { name: "list_directory", description: "列出目录下的子文件与子目录" },
      ];
    case "playwright":
      return [
        { name: "browser_navigate", description: "导航到指定页面 URL" },
        { name: "browser_snapshot", description: "采集页面无障碍快照与结构" },
        { name: "browser_take_screenshot", description: "截取当前视口 PNG" },
      ];
    case "fetch":
      return [{ name: "fetch", description: "抓取网页并输出干净 Markdown" }];
    case "github":
      return [
        { name: "search_code", description: "检索 GitHub 仓库代码" },
        { name: "list_pull_requests", description: "查询仓库 PR 列表与状态" },
      ];
    default:
      return [
        { name: `${server.id}_ping`, description: `探测 ${server.name} 连通性（Demo 模拟）` },
        { name: `${server.id}_query`, description: `调用 ${server.name} 示例查询（Demo 模拟）` },
      ];
  }
}

export function detectDemoOfficeKind(fileName: string): ParsedOfficeDocResult["kind"] | null {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".pdf")) return "pdf";
  if (lower.endsWith(".docx")) return "docx";
  if (lower.endsWith(".pptx")) return "pptx";
  if (lower.endsWith(".xlsx")) return "xlsx";
  if (lower.endsWith(".csv") || lower.endsWith(".tsv")) return "csv";
  return null;
}

export function parseDemoCsvText(text: string, delimiter = ","): { headers: string[]; rows: string[][] } {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return { headers: ["列1"], rows: [] };
  const splitLine = (line: string): string[] => {
    const out: string[] = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]!;
      if (ch === "\"") {
        if (inQuotes && line[i + 1] === "\"") {
          cur += "\"";
          i += 1;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === delimiter && !inQuotes) {
        out.push(cur);
        cur = "";
      } else {
        cur += ch;
      }
    }
    out.push(cur);
    return out;
  };
  const headers = splitLine(lines[0]!);
  const rows = lines.slice(1).map(splitLine);
  return { headers, rows };
}

export function mountMimeOf(name: string): string {
  const ext = name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "";
  return MOUNT_MIME_BY_EXT[ext] ?? "application/octet-stream";
}

export function mountMediaKind(mime: string): NonNullable<MountTreeEntry["mediaKind"]> {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("text/") || mime === "application/json" || mime === "application/xml") return "text";
  return "other";
}

export function mountBasename(relativePath: string): string {
  return relativePath.split("/").filter(Boolean).pop() ?? relativePath;
}

export function assertSafeDemoMountPath(relativePath: string): string {
  const raw = String(relativePath ?? "");
  if (raw.includes("\0")) throw new DemoRpcError(-32602, "挂载路径不得包含 NUL", 400, "MOUNT_PATH_ESCAPE");
  const normalized = raw.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    throw new DemoRpcError(-32602, `挂载路径不得为绝对路径：${raw}`, 400, "MOUNT_PATH_ESCAPE");
  }
  for (const segment of normalized.split("/")) {
    if (segment === "..") throw new DemoRpcError(-32602, `挂载路径不得包含 ..：${raw}`, 400, "MOUNT_PATH_ESCAPE");
    if (segment.includes(":")) throw new DemoRpcError(-32602, `挂载路径不得包含 Windows ADS：${raw}`, 400, "MOUNT_PATH_ESCAPE");
  }
  return normalized;
}

export function assertDemoMountAlias(alias: string): string {
  const normalized = String(alias ?? "").trim();
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(normalized)) {
    throw new DemoRpcError(-32602, `非法挂载别名：${alias}（仅允许小写字母数字 - _，2–32 字符）`, 400, "MOUNT_INVALID_ALIAS");
  }
  if (normalized === "workspace" || normalized === "artifacts" || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(normalized)) {
    throw new DemoRpcError(-32602, `保留挂载别名不可用：${normalized}`, 400, "MOUNT_INVALID_ALIAS");
  }
  return normalized;
}

/** 浏览/读取/建目录/解析文档允许保留主工作区别名 `workspace`。 */
export function assertDemoBrowseAlias(alias: string): string {
  const normalized = String(alias ?? "").trim();
  if (normalized === "workspace") return "workspace";
  return assertDemoMountAlias(normalized);
}

export function inferMountKind(path: string): MountKind {
  const lower = path.toLowerCase();
  if (/\.git(\/|$)/.test(lower) || /(^|\/)(repo|repos|src|code)(\/|$)/.test(lower)) return "repo";
  if (/(^|\/)(media|images|image|photos|videos|video|assets|素材)(\/|$)/.test(lower)) return "media";
  if (/(^|\/)(docs|doc|documents|文档)(\/|$)/.test(lower)) return "docs";
  return "folder";
}

const BASE_CONFIG: NodeConfig = {
  label: "节点",
  persona: "",
  toolMode: "readwrite",
  tools: [],
  references: [],
  outputContract: { mode: "text" },
  joinPolicy: "AND",
  retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
  blackboardReads: [],
  blackboardWrites: [],
  workspaceIsolation: "shared",
  snapshotBeforeRun: false,
};

export const WINDOWS_RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
export function isSafePrefabSuffix(suffix: string): boolean {
  if (!suffix || /[<>:"|?*\/]/.test(suffix)) return false;
  if (/[ -]/.test(suffix)) return false;
  if (/[. ]$/.test(suffix)) return false;
  return !WINDOWS_RESERVED.test(suffix.split(".")[0] ?? "");
}

export function clone<T>(value: T): T {
  return structuredClone(value);
}

/** 流式分块：尽量在换行处切断，保证 Markdown 渲染稳定。 */
export function splitChunks(text: string, size: number): string[] {
  if (!text) return [];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > size) {
    const window = rest.slice(0, size + 8);
    const newline = window.lastIndexOf("\n");
    const cut = newline > size / 2 ? newline + 1 : size;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export function notFound(message: string): DemoRpcError {
  return new DemoRpcError(-32602, message, 404, "RESOURCE_NOT_FOUND");
}
export function invalid(message: string): DemoRpcError {
  return new DemoRpcError(-32022, message, 422, "GRAPH_VALIDATION_FAILED");
}
export function badRequest(message: string): DemoRpcError {
  return new DemoRpcError(-32602, message, 400, "INVALID_PARAMS");
}

