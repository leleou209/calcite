/**
 * Wave 14 · 全局「工具与 MCP 仓库」注册表（`~/.calcite/agent/tools-mcp.json`，0600 原子持久化）。
 *
 * 与模型提供商配置中心平级：
 * - 管理 stdio / http / sse MCP 服务器配置与启停开关；
 * - 提供 8 个常用精选预设与一键导入 `mcp.json`（兼容 Claude Desktop / Cursor / Windsurf / Pi 格式）；
 * - 支持真实连接探测（JSON-RPC `initialize` + `tools/list`），缓存并展示发现的工具列表；
 * - 支持工具双通道元数据覆写（humanNote 给人类看，aiPrompt 给 AI 模型看，严格分离）；
 * - 持久化全局桌面操控（CUA）安全护栏配置（desktopControl）。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BUILTIN_TOOL_CATALOG,
  DEFAULT_DESKTOP_CONTROL_SETTINGS,
  estimatePromptTokens,
  getBuiltinToolCatalogItem,
  resolveEffectiveToolAiPrompt,
  type BuiltinMcpKind,
  type BuiltinToolCatalogItem,
  type CliToolCommandSpec,
  type CliToolKitConfig,
  type DesktopControlSettings,
  type McpServerConfig,
  type McpToolInfo,
  type ToolMetadataOverride,
  type WebSearchMcpConfig,
} from "@calcite/contract";
import {
  BUILTIN_WEB_SEARCH_TOOL_SPECS,
  maskApiKey,
  normalizeWebSearchConfig,
  probeCliToolKit,
  probeMcpServerTools,
} from "@calcite/node-agent";
import { RpcInvalidArgumentError } from "@calcite/rpc";
import { writeFileAtomic } from "@calcite/store";

export { BUILTIN_TOOL_CATALOG, type BuiltinToolCatalogItem };

export interface McpPresetItem {
  id: string;
  name: string;
  transport: "stdio" | "http" | "sse" | "builtin";
  builtinKind?: BuiltinMcpKind;
  webSearch?: WebSearchMcpConfig;
  command?: string;
  args?: string[];
  url?: string;
  description: string;
  category: string;
}

function resolveDefaultCuaDriverCommand(): string {
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA?.trim();
    if (localAppData) {
      const candidate = join(localAppData, "Programs", "Cua", "cua-driver", "bin", "cua-driver.exe");
      if (existsSync(candidate)) return candidate;
    }
  }
  return "cua-driver";
}

export const MCP_CURATED_PRESETS: readonly McpPresetItem[] = [
  {
    id: "web-search",
    name: "Web Search 联网搜索 API",
    transport: "builtin",
    builtinKind: "web_search",
    webSearch: {
      provider: "tavily",
      endpoint: "https://api.tavily.com/search",
      authMode: "auto",
      defaultMaxResults: 5,
      searchDepth: "basic",
      includeAnswer: true,
    },
    description: "内置零进程 Web Search API（默认 Tavily，可自由切换 Brave / Serper / Exa 或任意自定义搜索接口）",
    category: "联网搜索",
  },
  {
    id: "cua-driver",
    name: "CUA Driver 桌面无头操控",
    transport: "stdio",
    command: resolveDefaultCuaDriverCommand(),
    args: ["mcp"],
    description: "跨应用无头操控 MCP（原生 WGC 后台穿透抓屏 + 快速 UIA 控件树 + 原子批处理与焦点归还）",
    category: "应用操控",
  },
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

interface ToolsMcpFileShape {
  schemaVersion: 1;
  mcpServers: McpServerConfig[];
  cliToolKits?: CliToolKitConfig[];
  toolMetadataOverrides?: Record<string, ToolMetadataOverride>;
  desktopControl?: DesktopControlSettings;
}

export interface EnrichedCliToolCommandSpec extends CliToolCommandSpec {
  effectiveAiPrompt: string;
  estimatedTokens: number;
}

export interface EnrichedCliToolKitConfig extends Omit<CliToolKitConfig, "commands"> {
  commands?: EnrichedCliToolCommandSpec[];
}

export interface CliKitTestResult {
  ok: boolean;
  id: string;
  version?: string;
  helpExcerpt?: string;
  discoveredCommands: CliToolCommandSpec[];
  durationMs: number;
  error?: string;
}

export interface EnrichedBuiltinToolItem extends BuiltinToolCatalogItem {
  humanNote?: string;
  aiPromptOverride?: string;
  effectiveAiPrompt: string;
  estimatedTokens: number;
}

export interface EnrichedMcpToolInfo extends McpToolInfo {
  effectiveAiPrompt: string;
  estimatedTokens: number;
}

export interface EnrichedMcpServerConfig extends Omit<McpServerConfig, "cachedTools"> {
  cachedTools?: EnrichedMcpToolInfo[];
}

export interface ToolsMcpListResult {
  builtinTools: readonly EnrichedBuiltinToolItem[];
  presets: readonly McpPresetItem[];
  mcpServers: EnrichedMcpServerConfig[];
  cliToolKits: EnrichedCliToolKitConfig[];
  toolMetadataOverrides: Record<string, ToolMetadataOverride>;
  desktopControl: DesktopControlSettings;
}

export interface UpdateToolMetadataInput {
  toolKey?: string;
  serverId?: string;
  toolName?: string;
  humanNote?: string;
  aiPrompt?: string;
}

export interface UpdateToolMetadataResult {
  toolKey: string;
  override: ToolMetadataOverride | null;
  effectiveAiPrompt: string;
  estimatedTokens: number;
}

export interface McpTestResult {
  ok: boolean;
  id: string;
  tools: McpToolInfo[];
  durationMs: number;
  error?: string;
}

function redactWebSearchForUi(cfg: WebSearchMcpConfig | undefined): WebSearchMcpConfig | undefined {
  if (!cfg) return undefined;
  const { apiKey, clearApiKey: _clear, ...rest } = cfg;
  const hasKey = typeof apiKey === "string" && apiKey.trim().length > 0;
  return {
    ...rest,
    hasApiKey: hasKey,
    ...(hasKey ? { apiKeyMask: maskApiKey(apiKey.trim()) } : {}),
  };
}

function sanitizeId(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || `mcp-${Date.now().toString(36)}`;
}

function normalizeOverride(raw: unknown): ToolMetadataOverride | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const humanNote = typeof rec.humanNote === "string" ? rec.humanNote.trim() : "";
  const aiPrompt = typeof rec.aiPrompt === "string" ? rec.aiPrompt.trim() : "";
  if (!humanNote && !aiPrompt) return undefined;
  return {
    ...(humanNote ? { humanNote } : {}),
    ...(aiPrompt ? { aiPrompt } : {}),
  };
}

type DesktopIsolationMode = NonNullable<DesktopControlSettings["multiInstance"]>["isolationMode"];

function isolationModeOf(value: unknown): DesktopIsolationMode {
  return value === "shared_desktop" || value === "isolated_windows" || value === "virtual_desktop"
    ? value
    : "isolated_windows";
}

function normalizeDesktopSettings(raw: unknown): DesktopControlSettings {
  const rec = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const maxStepsRaw = typeof rec.defaultMaxSteps === "number" ? rec.defaultMaxSteps : DEFAULT_DESKTOP_CONTROL_SETTINGS.defaultMaxSteps;
  const defaultMaxSteps = Number.isFinite(maxStepsRaw)
    ? Math.max(1, Math.min(500, Math.round(maxStepsRaw)))
    : DEFAULT_DESKTOP_CONTROL_SETTINGS.defaultMaxSteps;
  const defaultWindowScope =
    typeof rec.defaultWindowScope === "string"
      ? rec.defaultWindowScope.trim()
      : (DEFAULT_DESKTOP_CONTROL_SETTINGS.defaultWindowScope ?? "");
  const killSwitchHint =
    typeof rec.killSwitchHint === "string" && rec.killSwitchHint.trim().length > 0
      ? rec.killSwitchHint.trim()
      : DEFAULT_DESKTOP_CONTROL_SETTINGS.killSwitchHint;
  const visibilityRaw = rec.executionVisibility;
  const executionVisibility =
    visibilityRaw === "background_preferred" ||
    visibilityRaw === "foreground_hud" ||
    visibilityRaw === "foreground_confirm"
      ? visibilityRaw
      : undefined;
  const pauseOnUserMouseMove =
    typeof rec.pauseOnUserMouseMove === "boolean" ? rec.pauseOnUserMouseMove : undefined;
  const miRaw =
    rec.multiInstance && typeof rec.multiInstance === "object" && !Array.isArray(rec.multiInstance)
      ? (rec.multiInstance as Record<string, unknown>)
      : undefined;
  const isolationRaw = miRaw?.isolationMode;
  const multiInstance = miRaw
    ? {
        enabled: typeof miRaw.enabled === "boolean" ? miRaw.enabled : true,
        maxConcurrentInstances:
          typeof miRaw.maxConcurrentInstances === "number" && Number.isFinite(miRaw.maxConcurrentInstances)
            ? Math.max(1, Math.min(6, Math.round(miRaw.maxConcurrentInstances)))
            : 2,
        isolationMode: isolationModeOf(isolationRaw),
        autoCleanupTestWindows:
          typeof miRaw.autoCleanupTestWindows === "boolean" ? miRaw.autoCleanupTestWindows : true,
      }
    : undefined;
  return {
    enabled: typeof rec.enabled === "boolean" ? rec.enabled : DEFAULT_DESKTOP_CONTROL_SETTINGS.enabled,
    defaultWindowScope,
    defaultMaxSteps,
    captureEveryStep:
      typeof rec.captureEveryStep === "boolean"
        ? rec.captureEveryStep
        : DEFAULT_DESKTOP_CONTROL_SETTINGS.captureEveryStep,
    ...(killSwitchHint !== undefined ? { killSwitchHint } : {}),
    ...(executionVisibility !== undefined ? { executionVisibility } : {}),
    ...(pauseOnUserMouseMove !== undefined ? { pauseOnUserMouseMove } : {}),
    ...(multiInstance !== undefined ? { multiInstance } : {}),
  };
}

export class ToolsMcpRegistry {
  private readonly file: string;
  private servers: McpServerConfig[] = [];
  private cliKits: CliToolKitConfig[] = [];
  private toolMetadataOverrides: Record<string, ToolMetadataOverride> = {};
  private desktopControl: DesktopControlSettings = { ...DEFAULT_DESKTOP_CONTROL_SETTINGS };

  constructor(agentDir: string) {
    mkdirSync(agentDir, { recursive: true });
    this.file = join(agentDir, "tools-mcp.json");
    this.load();
  }

  private load(): void {
    if (!existsSync(this.file)) {
      this.servers = [];
      this.cliKits = [];
      this.toolMetadataOverrides = {};
      this.desktopControl = { ...DEFAULT_DESKTOP_CONTROL_SETTINGS };
      return;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as Partial<ToolsMcpFileShape>;
      this.servers = Array.isArray(parsed.mcpServers)
        ? parsed.mcpServers.filter((s): s is McpServerConfig => Boolean(s && typeof s.id === "string"))
        : [];
      this.cliKits = Array.isArray(parsed.cliToolKits)
        ? parsed.cliToolKits.filter(
            (k): k is CliToolKitConfig =>
              Boolean(k && typeof k.id === "string" && typeof k.command === "string" && k.command.trim().length > 0),
          )
        : [];
      const nextOverrides: Record<string, ToolMetadataOverride> = {};
      if (parsed.toolMetadataOverrides && typeof parsed.toolMetadataOverrides === "object" && !Array.isArray(parsed.toolMetadataOverrides)) {
        for (const [key, val] of Object.entries(parsed.toolMetadataOverrides)) {
          const cleanKey = key.trim();
          const norm = normalizeOverride(val);
          if (cleanKey && norm) nextOverrides[cleanKey] = norm;
        }
      }
      // 同步回填 server.toolOverrides（若旧档/手改只写了 server 侧覆写）
      for (const server of this.servers) {
        if (!server.toolOverrides || typeof server.toolOverrides !== "object") continue;
        for (const [toolName, ov] of Object.entries(server.toolOverrides)) {
          const norm = normalizeOverride(ov);
          if (!norm) continue;
          const mcpKey = `mcp__${server.id}__${toolName}`;
          if (!nextOverrides[mcpKey]) nextOverrides[mcpKey] = { ...norm };
        }
      }
      for (const kit of this.cliKits) {
        if (!kit.toolOverrides || typeof kit.toolOverrides !== "object") continue;
        for (const [cmdName, ov] of Object.entries(kit.toolOverrides)) {
          const norm = normalizeOverride(ov);
          if (!norm) continue;
          const cliKey = `cli__${kit.id}__${cmdName}`;
          if (!nextOverrides[cliKey]) nextOverrides[cliKey] = { ...norm };
        }
      }
      this.toolMetadataOverrides = nextOverrides;
      this.desktopControl = normalizeDesktopSettings(parsed.desktopControl);
    } catch {
      this.servers = [];
      this.cliKits = [];
      this.toolMetadataOverrides = {};
      this.desktopControl = { ...DEFAULT_DESKTOP_CONTROL_SETTINGS };
    }
  }

  private persist(): void {
    const payload: ToolsMcpFileShape = {
      schemaVersion: 1,
      mcpServers: this.servers,
      ...(this.cliKits.length > 0 ? { cliToolKits: this.cliKits } : {}),
      ...(Object.keys(this.toolMetadataOverrides).length > 0
        ? { toolMetadataOverrides: this.toolMetadataOverrides }
        : {}),
      desktopControl: this.desktopControl,
    };
    writeFileAtomic(this.file, JSON.stringify(payload, null, 2));
    try {
      chmodSync(this.file, 0o600);
    } catch {
      /* Windows 下忽略 chmod */
    }
  }

  list(): ToolsMcpListResult {
    const overridesSnapshot = this.getToolMetadataOverrides();
    const builtinTools: EnrichedBuiltinToolItem[] = BUILTIN_TOOL_CATALOG.map((item) => {
      const override = overridesSnapshot[item.id];
      const effectiveAiPrompt = resolveEffectiveToolAiPrompt({
        toolKey: item.id,
        defaultPrompt: item.aiPrompt,
        globalOverrides: overridesSnapshot,
      });
      return {
        ...item,
        ...(override?.humanNote ? { humanNote: override.humanNote } : {}),
        ...(override?.aiPrompt ? { aiPromptOverride: override.aiPrompt } : {}),
        effectiveAiPrompt,
        estimatedTokens: estimatePromptTokens(effectiveAiPrompt),
      };
    });

    const mcpServers: EnrichedMcpServerConfig[] = this.servers.map((server) => {
      const { cachedTools: rawCachedTools, ...serverRest } = server;
      const cachedTools: EnrichedMcpToolInfo[] | undefined = Array.isArray(rawCachedTools)
        ? rawCachedTools.map((tool) => {
            const mcpKey = `mcp__${server.id}__${tool.name}`;
            const serverOv = server.toolOverrides?.[tool.name];
            const globalOv = overridesSnapshot[mcpKey];
            const humanNote = serverOv?.humanNote ?? globalOv?.humanNote ?? tool.humanNote;
            const aiPromptOverride = serverOv?.aiPrompt ?? globalOv?.aiPrompt ?? tool.aiPromptOverride;
            const mergedGlobal: Record<string, ToolMetadataOverride> = aiPromptOverride
              ? { ...overridesSnapshot, [mcpKey]: { ...(globalOv ?? {}), aiPrompt: aiPromptOverride } }
              : overridesSnapshot;
            const effectiveAiPrompt = resolveEffectiveToolAiPrompt({
              toolKey: mcpKey,
              defaultPrompt: tool.description ?? tool.name,
              globalOverrides: mergedGlobal,
            });
            return {
              ...tool,
              ...(humanNote ? { humanNote } : {}),
              ...(aiPromptOverride ? { aiPromptOverride } : {}),
              effectiveAiPrompt,
              estimatedTokens: estimatePromptTokens(effectiveAiPrompt),
            };
          })
        : undefined;
      return {
        ...serverRest,
        ...(server.webSearch ? { webSearch: redactWebSearchForUi(server.webSearch) } : {}),
        ...(server.toolOverrides ? { toolOverrides: { ...server.toolOverrides } } : {}),
        ...(cachedTools !== undefined ? { cachedTools } : {}),
      };
    });

    const cliToolKits: EnrichedCliToolKitConfig[] = this.cliKits.map((kit) => {
      const { commands: rawCommands, ...kitRest } = kit;
      const commands: EnrichedCliToolCommandSpec[] | undefined = Array.isArray(rawCommands)
        ? rawCommands.map((cmd) => {
            const cliKey = `cli__${kit.id}__${cmd.name}`;
            const kitOv = kit.toolOverrides?.[cmd.name];
            const globalOv = overridesSnapshot[cliKey];
            const humanNote = kitOv?.humanNote ?? globalOv?.humanNote ?? cmd.humanNote;
            const aiPromptOverride = kitOv?.aiPrompt ?? globalOv?.aiPrompt ?? cmd.aiPromptOverride;
            const mergedGlobal: Record<string, ToolMetadataOverride> = aiPromptOverride
              ? { ...overridesSnapshot, [cliKey]: { ...(globalOv ?? {}), aiPrompt: aiPromptOverride } }
              : overridesSnapshot;
            const defaultPrompt = cmd.description ?? cmd.usage ?? `${kit.command} ${cmd.name}`;
            const effectiveAiPrompt = resolveEffectiveToolAiPrompt({
              toolKey: cliKey,
              defaultPrompt,
              globalOverrides: mergedGlobal,
            });
            return {
              ...cmd,
              ...(humanNote ? { humanNote } : {}),
              ...(aiPromptOverride ? { aiPromptOverride } : {}),
              effectiveAiPrompt,
              estimatedTokens: estimatePromptTokens(effectiveAiPrompt),
            };
          })
        : undefined;
      return {
        ...kitRest,
        ...(kit.toolOverrides ? { toolOverrides: { ...kit.toolOverrides } } : {}),
        ...(commands !== undefined ? { commands } : {}),
      };
    });

    return {
      builtinTools,
      presets: MCP_CURATED_PRESETS,
      mcpServers,
      cliToolKits,
      toolMetadataOverrides: overridesSnapshot,
      desktopControl: this.getDesktopSettings(),
    };
  }

  getToolMetadataOverrides(): Record<string, ToolMetadataOverride> {
    const out: Record<string, ToolMetadataOverride> = {};
    for (const [key, val] of Object.entries(this.toolMetadataOverrides)) {
      out[key] = { ...val };
    }
    for (const server of this.servers) {
      if (!server.toolOverrides) continue;
      for (const [toolName, ov] of Object.entries(server.toolOverrides)) {
        const key = `mcp__${server.id}__${toolName}`;
        if (!out[key] && (ov.humanNote || ov.aiPrompt)) {
          out[key] = { ...ov };
        }
      }
    }
    for (const kit of this.cliKits) {
      if (!kit.toolOverrides) continue;
      for (const [cmdName, ov] of Object.entries(kit.toolOverrides)) {
        const key = `cli__${kit.id}__${cmdName}`;
        if (!out[key] && (ov.humanNote || ov.aiPrompt)) {
          out[key] = { ...ov };
        }
      }
    }
    return out;
  }

  updateToolMetadata(input: UpdateToolMetadataInput): UpdateToolMetadataResult {
    const serverId = typeof input.serverId === "string" && input.serverId.trim().length > 0
      ? input.serverId.trim()
      : undefined;
    const toolName = typeof input.toolName === "string" && input.toolName.trim().length > 0
      ? input.toolName.trim()
      : undefined;
    let toolKey = typeof input.toolKey === "string" ? input.toolKey.trim() : "";
    if (!toolKey && serverId && toolName) {
      toolKey = `mcp__${serverId}__${toolName}`;
    }
    if (!toolKey) {
      throw new RpcInvalidArgumentError("toolKey 不能为空（或同时提供 serverId 与 toolName）");
    }

    const prev = this.toolMetadataOverrides[toolKey] ?? {};
    const nextHumanNote =
      input.humanNote !== undefined
        ? input.humanNote.trim()
        : (prev.humanNote ?? "");
    const nextAiPrompt =
      input.aiPrompt !== undefined
        ? input.aiPrompt.trim()
        : (prev.aiPrompt ?? "");

    const nextOverride: ToolMetadataOverride | undefined =
      nextHumanNote || nextAiPrompt
        ? {
            ...(nextHumanNote ? { humanNote: nextHumanNote } : {}),
            ...(nextAiPrompt ? { aiPrompt: nextAiPrompt } : {}),
          }
        : undefined;

    if (nextOverride) {
      this.toolMetadataOverrides[toolKey] = nextOverride;
    } else {
      delete this.toolMetadataOverrides[toolKey];
    }

    // 同步 MCP server.toolOverrides（支持显式 serverId/toolName 或 mcp__<serverId>__<toolName>）
    let matchedServer: McpServerConfig | undefined;
    let resolvedMcpToolName: string | undefined;
    if (serverId && toolName) {
      matchedServer = this.servers.find((s) => s.id === serverId);
      resolvedMcpToolName = toolName;
    } else if (toolKey.startsWith("mcp__")) {
      for (const s of this.servers) {
        const prefix = `mcp__${s.id}__`;
        if (toolKey.startsWith(prefix) && toolKey.length > prefix.length) {
          matchedServer = s;
          resolvedMcpToolName = toolKey.slice(prefix.length);
          break;
        }
      }
    }

    if (matchedServer && resolvedMcpToolName) {
      const nextMap: Record<string, ToolMetadataOverride> = { ...(matchedServer.toolOverrides ?? {}) };
      if (nextOverride) {
        nextMap[resolvedMcpToolName] = { ...nextOverride };
      } else {
        delete nextMap[resolvedMcpToolName];
      }
      if (Object.keys(nextMap).length > 0) {
        matchedServer.toolOverrides = nextMap;
      } else {
        delete matchedServer.toolOverrides;
      }
    }

    // 同步 CLI kit.toolOverrides（cli__<kitId>__<cmdName>）
    if (toolKey.startsWith("cli__")) {
      for (const kit of this.cliKits) {
        const prefix = `cli__${kit.id}__`;
        if (toolKey.startsWith(prefix) && toolKey.length > prefix.length) {
          const cmdName = toolKey.slice(prefix.length);
          const nextMap: Record<string, ToolMetadataOverride> = { ...(kit.toolOverrides ?? {}) };
          if (nextOverride) {
            nextMap[cmdName] = { ...nextOverride };
          } else {
            delete nextMap[cmdName];
          }
          if (Object.keys(nextMap).length > 0) {
            kit.toolOverrides = nextMap;
          } else {
            delete kit.toolOverrides;
          }
          break;
        }
      }
    }

    this.persist();

    const builtinItem = getBuiltinToolCatalogItem(toolKey);
    const cachedMcpTool =
      matchedServer && resolvedMcpToolName
        ? matchedServer.cachedTools?.find((t) => t.name === resolvedMcpToolName)
        : undefined;
    const defaultPrompt = builtinItem?.aiPrompt ?? cachedMcpTool?.description ?? resolvedMcpToolName ?? toolKey;
    const effectiveAiPrompt = resolveEffectiveToolAiPrompt({
      toolKey,
      defaultPrompt,
      globalOverrides: this.toolMetadataOverrides,
    });

    return {
      toolKey,
      override: nextOverride ? { ...nextOverride } : null,
      effectiveAiPrompt,
      estimatedTokens: estimatePromptTokens(effectiveAiPrompt),
    };
  }

  getDesktopSettings(): DesktopControlSettings {
    return { ...this.desktopControl };
  }

  updateDesktopSettings(patch: Partial<DesktopControlSettings>): DesktopControlSettings {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new RpcInvalidArgumentError("desktopControl 设置必须为对象");
    }
    this.desktopControl = normalizeDesktopSettings({
      ...this.desktopControl,
      ...patch,
    });
    this.persist();
    return this.getDesktopSettings();
  }

  getEnabledServers(): McpServerConfig[] {
    return this.servers.filter((s) => s.enabled).map((s) => ({ ...s }));
  }

  upsertMcp(input: Partial<McpServerConfig> & { name?: string; transport?: "stdio" | "http" | "sse" | "builtin" }): McpServerConfig {
    const rawId = typeof input.id === "string" ? input.id.trim() : "";
    const existingById = rawId ? this.servers.find((s) => s.id === sanitizeId(rawId)) : undefined;
    if (input.name !== undefined && (typeof input.name !== "string" || input.name.trim().length === 0)) {
      throw new RpcInvalidArgumentError("MCP 服务器名称（name）不能为空");
    }
    const resolvedName = (typeof input.name === "string" ? input.name : existingById?.name ?? "").trim();
    if (!resolvedName) {
      throw new RpcInvalidArgumentError("MCP 服务器名称（name）不能为空");
    }
    if (
      input.transport !== undefined &&
      input.transport !== "stdio" &&
      input.transport !== "http" &&
      input.transport !== "sse" &&
      input.transport !== "builtin"
    ) {
      throw new RpcInvalidArgumentError(`不支持的 MCP 传输类型：${String(input.transport)}`);
    }
    const id = sanitizeId(rawId || resolvedName);
    const existing = this.servers.find((s) => s.id === id);
    const transport = input.transport ?? existing?.transport ?? (input.webSearch || input.builtinKind ? "builtin" : input.url ? "http" : "stdio");
    if (transport === "stdio" && (!input.command || !input.command.trim())) {
      throw new RpcInvalidArgumentError("stdio 类型 MCP 服务器必须填写启动命令（command）");
    }
    if ((transport === "http" || transport === "sse") && (!input.url || !/^https?:\/\//i.test(input.url.trim()))) {
      throw new RpcInvalidArgumentError("HTTP/SSE 类型 MCP 服务器必须填写以 http:// 或 https:// 开头的有效 URL");
    }

    let builtinKind: BuiltinMcpKind | undefined;
    let normalizedWebSearch: WebSearchMcpConfig | undefined;
    let initialBuiltinTools: McpToolInfo[] | undefined;
    if (transport === "builtin") {
      builtinKind = input.builtinKind ?? existing?.builtinKind ?? "web_search";
      if (builtinKind !== "web_search") {
        throw new RpcInvalidArgumentError(`不支持的内置 MCP 类型：${String(builtinKind)}`);
      }
      const prevWs = existing?.webSearch;
      const incomingWs: Partial<WebSearchMcpConfig> = input.webSearch ?? {};
      const nextApiKey =
        incomingWs.clearApiKey === true
          ? undefined
          : typeof incomingWs.apiKey === "string" && incomingWs.apiKey.trim().length > 0
            ? incomingWs.apiKey.trim()
            : prevWs?.apiKey;
      normalizedWebSearch = normalizeWebSearchConfig({
        ...prevWs,
        ...incomingWs,
        ...(nextApiKey !== undefined ? { apiKey: nextApiKey } : { apiKey: undefined }),
      });
      if (!normalizedWebSearch.endpoint || !/^https?:\/\//i.test(normalizedWebSearch.endpoint)) {
        throw new RpcInvalidArgumentError("Web Search API 地址必须以 http:// 或 https:// 开头");
      }
      initialBuiltinTools = BUILTIN_WEB_SEARCH_TOOL_SPECS.map((t) => ({
        name: t.name,
        description: t.description,
      }));
    }

    const next: McpServerConfig = {
      id,
      name: resolvedName || existing?.name || id,
      transport,
      ...(transport === "builtin"
        ? {
            builtinKind,
            webSearch: normalizedWebSearch,
            url: normalizedWebSearch?.endpoint,
          }
        : transport === "stdio"
          ? {
              command: input.command!.trim(),
              args: Array.isArray(input.args) ? input.args.map(String) : existing?.args ?? [],
              ...(input.env ? { env: input.env } : existing?.env ? { env: existing.env } : {}),
            }
          : {
              url: input.url!.trim(),
              ...(input.headers ? { headers: input.headers } : existing?.headers ? { headers: existing.headers } : {}),
            }),
      ...(input.description !== undefined
        ? { description: input.description }
        : existing?.description
          ? { description: existing.description }
          : {}),
      ...(input.humanNote !== undefined
        ? (input.humanNote.trim() ? { humanNote: input.humanNote.trim() } : {})
        : existing?.humanNote
          ? { humanNote: existing.humanNote }
          : {}),
      ...(existing?.toolOverrides ? { toolOverrides: existing.toolOverrides } : {}),
      enabled: input.enabled ?? existing?.enabled ?? true,
      ...(existing?.cachedTools
        ? { cachedTools: existing.cachedTools }
        : initialBuiltinTools
          ? { cachedTools: initialBuiltinTools }
          : {}),
      ...(existing?.lastCheckedAt ? { lastCheckedAt: existing.lastCheckedAt } : {}),
      ...(existing?.lastStatus ? { lastStatus: existing.lastStatus } : {}),
      ...(existing?.lastError ? { lastError: existing.lastError } : {}),
    };
    this.servers = [...this.servers.filter((s) => s.id !== id), next];
    this.persist();
    return {
      ...next,
      ...(next.webSearch ? { webSearch: redactWebSearchForUi(next.webSearch) } : {}),
    };
  }

  toggleMcp(id: string, enabled: boolean): McpServerConfig {
    const target = this.servers.find((s) => s.id === id);
    if (!target) throw new Error(`未找到 MCP 服务器：${id}`);
    target.enabled = Boolean(enabled);
    this.persist();
    return {
      ...target,
      ...(target.webSearch ? { webSearch: redactWebSearchForUi(target.webSearch) } : {}),
    };
  }

  removeMcp(id: string): { removed: boolean; id: string } {
    const before = this.servers.length;
    this.servers = this.servers.filter((s) => s.id !== id);
    const prefix = `mcp__${id}__`;
    let removedOverride = false;
    for (const key of Object.keys(this.toolMetadataOverrides)) {
      if (key.startsWith(prefix)) {
        delete this.toolMetadataOverrides[key];
        removedOverride = true;
      }
    }
    if (this.servers.length !== before || removedOverride) this.persist();
    return { removed: this.servers.length !== before, id };
  }

  /** 一键导入 Claude Desktop / Cursor / Pi 风格的 `{ "mcpServers": { ... } }` JSON。 */
  importMcpJson(rawJson: string): { imported: McpServerConfig[]; skipped: string[] } {
    if (typeof rawJson !== "string" || rawJson.trim().length === 0) {
      throw new RpcInvalidArgumentError("mcp.json 格式无效：内容不能为空");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch (err) {
      throw new RpcInvalidArgumentError(`mcp.json 格式无效：${(err as Error).message}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new RpcInvalidArgumentError("mcp.json 格式无效：缺少有效的 mcpServers 对象字段");
    }
    const rawServers = (parsed as Record<string, unknown>).mcpServers;
    if (!rawServers || typeof rawServers !== "object" || Array.isArray(rawServers)) {
      throw new RpcInvalidArgumentError("mcp.json 格式无效：缺少有效的 mcpServers 对象字段");
    }
    const container = rawServers as Record<string, unknown>;
    const imported: McpServerConfig[] = [];
    const skipped: string[] = [];
    for (const [key, val] of Object.entries(container)) {
      if (!val || typeof val !== "object" || Array.isArray(val)) {
        skipped.push(key);
        continue;
      }
      const rec = val as Record<string, unknown>;
      const url = typeof rec.url === "string" ? rec.url : typeof rec.serverUrl === "string" ? rec.serverUrl : undefined;
      const command = typeof rec.command === "string" ? rec.command : undefined;
      if (!url && !command) {
        skipped.push(key);
        continue;
      }
      const transport: "stdio" | "http" | "sse" =
        rec.transport === "sse" || rec.type === "sse"
          ? "sse"
          : url
            ? "http"
            : "stdio";
      const saved = this.upsertMcp({
        id: key,
        name: typeof rec.name === "string" && rec.name.trim().length > 0 ? rec.name.trim() : key,
        transport,
        ...(command ? { command, args: Array.isArray(rec.args) ? rec.args.map(String) : [] } : {}),
        ...(rec.env && typeof rec.env === "object" && !Array.isArray(rec.env)
          ? { env: Object.fromEntries(Object.entries(rec.env as Record<string, unknown>).map(([k, v]) => [k, String(v)])) }
          : {}),
        ...(url ? { url } : {}),
        ...(rec.headers && typeof rec.headers === "object" && !Array.isArray(rec.headers)
          ? { headers: Object.fromEntries(Object.entries(rec.headers as Record<string, unknown>).map(([k, v]) => [k, String(v)])) }
          : {}),
        enabled: rec.disabled === true ? false : true,
        ...(typeof rec.description === "string" ? { description: rec.description } : {}),
      });
      imported.push(saved);
    }
    return { imported, skipped };
  }

  /** 真实探测 MCP 服务器：复用 @calcite/node-agent 统一 STDIO / Streamable HTTP/SSE 握手并缓存发现的工具。 */
  async testMcp(id: string, timeoutMs = 8_000): Promise<McpTestResult> {
    const server = this.servers.find((s) => s.id === id);
    if (!server) throw new Error(`未找到 MCP 服务器：${id}`);
    const started = Date.now();
    try {
      const tools = await probeMcpServerTools(server, { timeoutMs });
      server.cachedTools = tools;
      server.lastCheckedAt = Date.now();
      server.lastStatus = "ok";
      delete server.lastError;
      this.persist();
      return { ok: true, id, tools, durationMs: Date.now() - started };
    } catch (err) {
      const msg = (err as Error).message;
      server.lastCheckedAt = Date.now();
      server.lastStatus = "error";
      server.lastError = msg;
      this.persist();
      return { ok: false, id, tools: [], durationMs: Date.now() - started, error: msg };
    }
  }

  getEnabledCliKits(): CliToolKitConfig[] {
    return this.cliKits.filter((k) => k.enabled).map((k) => ({ ...k }));
  }

  upsertCliKit(input: Partial<CliToolKitConfig> & { id?: string }): CliToolKitConfig {
    const id = sanitizeId(input.id || input.name || input.command || "cli-kit");
    const existing = this.cliKits.find((k) => k.id === id);
    const command = (input.command ?? existing?.command ?? "").trim();
    if (!command) {
      throw new RpcInvalidArgumentError("CLI 应用套件必须提供非空的 command 可执行命令或路径");
    }
    const baseArgs = Array.isArray(input.baseArgs)
      ? input.baseArgs.map((a) => String(a))
      : existing?.baseArgs;
    const forbiddenArgs = Array.isArray(input.forbiddenArgs)
      ? input.forbiddenArgs.map((a) => String(a).trim()).filter(Boolean)
      : existing?.forbiddenArgs;
    const normalizeCommands = (raw: unknown): CliToolCommandSpec[] | undefined => {
      if (!Array.isArray(raw)) return undefined;
      const seen = new Set<string>();
      const out: CliToolCommandSpec[] = [];
      for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Partial<CliToolCommandSpec>;
        const name = String(rec.name ?? "").trim();
        if (!name || seen.has(name.toLowerCase())) continue;
        seen.add(name.toLowerCase());
        out.push({
          name,
          ...(typeof rec.description === "string" && rec.description.trim()
            ? { description: rec.description.trim() }
            : {}),
          ...(Array.isArray(rec.subcommandArgs)
            ? { subcommandArgs: rec.subcommandArgs.map((a) => String(a)) }
            : {}),
          ...(typeof rec.usage === "string" && rec.usage.trim() ? { usage: rec.usage.trim() } : {}),
          ...(typeof rec.readOnly === "boolean" ? { readOnly: rec.readOnly } : {}),
        });
      }
      return out;
    };
    const commands = input.commands !== undefined ? normalizeCommands(input.commands) : existing?.commands;
    const rawTimeout = input.timeoutMs !== undefined ? Number(input.timeoutMs) : existing?.timeoutMs;
    const timeoutMs =
      rawTimeout !== undefined && Number.isFinite(rawTimeout)
        ? Math.max(2_000, Math.min(300_000, Math.round(rawTimeout)))
        : undefined;
    const source: CliToolKitConfig["source"] =
      input.source === "manual" || input.source === "assistant" || input.source === "cli-anything"
        ? input.source
        : existing?.source ?? "manual";

    const next: CliToolKitConfig = {
      id,
      name: (input.name ?? existing?.name ?? id).trim() || id,
      command,
      ...(input.category !== undefined
        ? (input.category.trim() ? { category: input.category.trim() } : {})
        : existing?.category
          ? { category: existing.category }
          : {}),
      ...(baseArgs && baseArgs.length > 0 ? { baseArgs } : {}),
      ...(input.cwd !== undefined
        ? (input.cwd.trim() ? { cwd: input.cwd.trim() } : {})
        : existing?.cwd
          ? { cwd: existing.cwd }
          : {}),
      ...(input.env ? { env: input.env } : existing?.env ? { env: existing.env } : {}),
      ...(input.appPath !== undefined
        ? (input.appPath.trim() ? { appPath: input.appPath.trim() } : {})
        : existing?.appPath
          ? { appPath: existing.appPath }
          : {}),
      ...(input.description !== undefined
        ? (input.description.trim() ? { description: input.description.trim() } : {})
        : existing?.description
          ? { description: existing.description }
          : {}),
      ...(input.humanNote !== undefined
        ? (input.humanNote.trim() ? { humanNote: input.humanNote.trim() } : {})
        : existing?.humanNote
          ? { humanNote: existing.humanNote }
          : {}),
      ...(input.skillPrompt !== undefined
        ? (input.skillPrompt.trim() ? { skillPrompt: input.skillPrompt.trim() } : {})
        : existing?.skillPrompt
          ? { skillPrompt: existing.skillPrompt }
          : {}),
      ...(input.jsonFlag !== undefined
        ? (input.jsonFlag.trim() ? { jsonFlag: input.jsonFlag.trim() } : {})
        : existing?.jsonFlag
          ? { jsonFlag: existing.jsonFlag }
          : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(forbiddenArgs && forbiddenArgs.length > 0 ? { forbiddenArgs } : {}),
      allowFreeArgs: input.allowFreeArgs ?? existing?.allowFreeArgs ?? true,
      ...(commands && commands.length > 0 ? { commands } : {}),
      ...(existing?.toolOverrides ? { toolOverrides: existing.toolOverrides } : {}),
      source,
      enabled: input.enabled ?? existing?.enabled ?? true,
      ...(existing?.lastCheckedAt ? { lastCheckedAt: existing.lastCheckedAt } : {}),
      ...(existing?.lastStatus ? { lastStatus: existing.lastStatus } : {}),
      ...(existing?.lastVersion ? { lastVersion: existing.lastVersion } : {}),
      ...(existing?.lastHelpExcerpt ? { lastHelpExcerpt: existing.lastHelpExcerpt } : {}),
      ...(existing?.lastError ? { lastError: existing.lastError } : {}),
    };
    this.cliKits = [...this.cliKits.filter((k) => k.id !== id), next];
    this.persist();
    return next;
  }

  toggleCliKit(id: string, enabled: boolean): CliToolKitConfig {
    const target = this.cliKits.find((k) => k.id === id);
    if (!target) throw new Error(`未找到 CLI 应用套件：${id}`);
    target.enabled = Boolean(enabled);
    this.persist();
    return { ...target };
  }

  removeCliKit(id: string): { removed: boolean; id: string } {
    const before = this.cliKits.length;
    this.cliKits = this.cliKits.filter((k) => k.id !== id);
    const prefix = `cli__${id}__`;
    let removedOverride = false;
    for (const key of Object.keys(this.toolMetadataOverrides)) {
      if (key.startsWith(prefix)) {
        delete this.toolMetadataOverrides[key];
        removedOverride = true;
      }
    }
    if (this.cliKits.length !== before || removedOverride) this.persist();
    return { removed: this.cliKits.length !== before, id };
  }

  async testCliKit(id: string, timeoutMs = 10_000): Promise<CliKitTestResult> {
    const kit = this.cliKits.find((k) => k.id === id);
    if (!kit) throw new Error(`未找到 CLI 应用套件：${id}`);
    const started = Date.now();
    const probe = await probeCliToolKit(kit, timeoutMs);
    kit.lastCheckedAt = Date.now();
    if (probe.ok) {
      kit.lastStatus = "ok";
      if (probe.version) kit.lastVersion = probe.version;
      if (probe.helpExcerpt) kit.lastHelpExcerpt = probe.helpExcerpt;
      delete kit.lastError;
      if (probe.discoveredCommands.length > 0) {
        const existingList = kit.commands ?? [];
        const existingNames = new Set(existingList.map((c) => c.name.toLowerCase()));
        const merged = [
          ...existingList,
          ...probe.discoveredCommands.filter((c) => !existingNames.has(c.name.toLowerCase())),
        ];
        kit.commands = merged;
      }
      this.persist();
      return {
        ok: true,
        id,
        ...(probe.version ? { version: probe.version } : {}),
        ...(probe.helpExcerpt ? { helpExcerpt: probe.helpExcerpt } : {}),
        discoveredCommands: probe.discoveredCommands,
        durationMs: Date.now() - started,
      };
    }
    kit.lastStatus = "error";
    kit.lastError = probe.error || "CLI 探测失败";
    this.persist();
    return {
      ok: false,
      id,
      discoveredCommands: [],
      durationMs: Date.now() - started,
      error: kit.lastError,
    };
  }
}
