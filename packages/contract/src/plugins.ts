/**
 * @calcite/contract —— Plugin Spec v1 & App Spec v2 兼容契约（清单、外部 Agent 运行时协议与 0-LLM MCP 工具节点契约）。
 * 纯类型定义，零 Node/DOM 运行时依赖，供执行器、守护进程与工作台共享。
 */
import type {
  CalciteAppCategory,
  CalciteAppCommandContribution,
  CalciteAppKeymapContribution,
  CalciteAppKind,
  DocumentHandlerDescriptor,
  SurfaceDescriptor,
} from "./workbench-kernel.ts";

export type CalcitePluginPermission = "fs:read" | "fs:write" | "exec" | "network" | "secret" | "ui:surface";

export type ExternalAgentProtocol =
  | "codex-jsonl"
  | "claude-stream-json"
  | "pi-json"
  | "acp-stdio"
  | "generic-jsonl";

export type ExternalAgentSandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export interface ExternalAgentRuntimeConfig {
  enabled: boolean;
  /** 贡献该外部 Agent 运行时的插件 ID（如 "builtin:codex-agent"）。 */
  pluginId?: string;
  /** 插件内运行时 ID（如 "codex" / "claude" / "pi"）。 */
  runtimeId?: string;
  protocol: ExternalAgentProtocol;
  /** 可执行命令名或路径（如 "codex" / "claude" / "pi"）。 */
  command: string;
  /** 参数模板数组（支持 {{prompt}} / {{cwd}} / {{model}} / {{sandboxMode}} 占位符）。 */
  argsTemplate?: string[];
  sandboxMode?: ExternalAgentSandboxMode;
  model?: string;
  /** 可选外部 CLI 会话 ID，用于多轮续接（Codex thread_id / Claude --resume / Pi --session-id）。 */
  sessionId?: string;
  timeoutMs?: number;
  /** 可选附加环境变量（支持 secret://<id> 由宿主安全解析并自动注册进 SecretRedactor）。 */
  env?: Record<string, string>;
}

export interface McpToolNodeConfig {
  enabled: boolean;
  /** 目标 MCP 服务器 ID（来自全局 ToolsMcpRegistry / .vscode/mcp.json）。 */
  serverId: string;
  /** 目标 MCP 工具名。 */
  toolName: string;
  /** 静态固定参数（与动态映射参数合并，动态映射优先）。 */
  staticArgs?: Record<string, unknown>;
  /** 动态参数映射：MCP 参数名 → 来源表达式（"$input" / "$json" / "$json.<path>" / "$port.<portId>" 或字面量）。 */
  argMapping?: Record<string, string>;
  timeoutMs?: number;
}

export interface CalcitePluginAgentRuntimeContribution {
  id: string;
  name: string;
  description?: string;
  protocol: ExternalAgentProtocol;
  defaultCommand: string;
  defaultArgsTemplate?: string[];
  probeArgs?: string[];
  prefabId?: string;
  /** 缺失本机 CLI 时的推荐安装命令（仅供引导提示或受控拉取）。 */
  installCommand?: string;
}

export interface CalcitePluginMcpServerContribution {
  id: string;
  name: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
}

export interface CalcitePluginPrefabContribution {
  id: string;
  name: string;
  description?: string;
}

export interface CalcitePluginTemplateContribution {
  id: string;
  name: string;
  description?: string;
}

export interface CalcitePluginThemeContribution {
  id: string;
  name: string;
  scheme?: "light" | "dark";
  tokens: Record<string, string>;
}

export interface CalcitePluginContributes {
  agentRuntimes?: CalcitePluginAgentRuntimeContribution[];
  /** Legacy v1 兼容字段；App Spec v2 应用请改用 `requiresMcp` 声明独立 MCP 依赖。 */
  mcpServers?: CalcitePluginMcpServerContribution[];
  prefabs?: CalcitePluginPrefabContribution[];
  templates?: CalcitePluginTemplateContribution[];
  themes?: CalcitePluginThemeContribution[];
  /** App Spec v2 扩展贡献点（面板、文档处理器、命令、快捷键）。 */
  surfaces?: SurfaceDescriptor[];
  documentHandlers?: DocumentHandlerDescriptor[];
  commands?: CalciteAppCommandContribution[];
  keymaps?: CalciteAppKeymapContribution[];
}

export interface CalcitePluginManifest {
  id: string;
  name: string;
  version: string;
  apiVersion: "1" | "2";
  kind?: CalciteAppKind;
  category?: CalciteAppCategory;
  detachable?: boolean;
  description?: string;
  descriptionZh?: string;
  permissions: CalcitePluginPermission[];
  /** App Spec v2：应用声明所依赖的独立 MCP 服务器 ID 列表（应用与 MCP 严格正交分离）。 */
  requiresMcp?: string[];
  contributes?: CalcitePluginContributes;
}

export interface ExternalAgentProbeResult {
  available: boolean;
  command: string;
  resolvedPath?: string;
  version?: string;
  error?: string;
}

export interface CalcitePluginRecord {
  manifest: CalcitePluginManifest;
  source: "builtin" | "workspace" | "user";
  sourcePath?: string;
  trusted: boolean;
  requiresTrust: boolean;
  probes?: Record<string, ExternalAgentProbeResult>;
}

export interface VsCodeMcpServerDescriptor {
  id: string;
  name: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  unresolvedPlaceholders?: string[];
}

export interface VsCodeMcpImportResult {
  servers: VsCodeMcpServerDescriptor[];
  warnings: string[];
  sourceFormat: "vscode_servers" | "mcp_servers" | "empty";
}

function deepFreezeManifest<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as object)) {
      deepFreezeManifest((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

/** 官方首个内置插件清单：`codex-agent`（Plugin Spec v1，单源供 @calcite/prefab 与 @calcite/node-agent 共用）。 */
export const BUILTIN_CODEX_AGENT_PLUGIN_MANIFEST: CalcitePluginManifest = deepFreezeManifest({
  id: "builtin:codex-agent",
  name: "Codex Agent",
  version: "1.0.0",
  apiVersion: "1",
  kind: "builtin",
  category: "agent",
  description:
    "Official Codex CLI external agent runtime plugin (codex-jsonl streaming, workspace-write sandbox, Git worktree diffusion via pool:codex).",
  descriptionZh:
    "官方 Codex CLI 外置引擎（codex-jsonl 流式输出、工作区沙箱隔离；可同时作为图节点与助手侧外置借用 Agent）。",
  permissions: ["fs:read", "fs:write", "exec"],
  contributes: {
    agentRuntimes: [
      {
        id: "codex",
        name: "Codex CLI",
        description: "OpenAI Codex CLI executing JSONL tasks inside workspace or isolated Git worktree.",
        protocol: "codex-jsonl",
        defaultCommand: "codex",
        defaultArgsTemplate: ["exec", "--json", "--skip-git-repo-check", "{{prompt}}"],
        probeArgs: ["--version"],
        prefabId: "builtin:agent-codex",
        installCommand: "npm install -g @openai/codex",
      },
    ],
    prefabs: [
      {
        id: "builtin:agent-codex",
        name: "Codex Agent",
        description: "External CLI coding agent node backed by ExternalAgentExecutor.",
      },
    ],
  },
});

/** 官方内置外置 CLI 引擎清单：`claude-agent`（Claude Code CLI）。 */
export const BUILTIN_CLAUDE_AGENT_PLUGIN_MANIFEST: CalcitePluginManifest = deepFreezeManifest({
  id: "builtin:claude-agent",
  name: "Claude Code",
  version: "1.0.0",
  apiVersion: "2",
  kind: "builtin",
  category: "agent",
  description:
    "Official Claude Code CLI external agent runtime (claude-stream-json streaming, session resume, usable as both graph node & assistant external agent).",
  descriptionZh:
    "官方 Claude Code 外置 CLI 引擎（claude-stream-json 流式事件、支持会话续接；画布节点与助手侧通用）。",
  permissions: ["fs:read", "fs:write", "exec"],
  contributes: {
    agentRuntimes: [
      {
        id: "claude",
        name: "Claude Code CLI",
        description: "Anthropic Claude Code CLI running headless stream-json coding tasks in workspace or worktree.",
        protocol: "claude-stream-json",
        defaultCommand: "claude",
        defaultArgsTemplate: ["-p", "{{prompt}}", "--output-format", "stream-json", "--verbose"],
        probeArgs: ["--version"],
        prefabId: "builtin:agent-claude",
        installCommand: "npm install -g @anthropic-ai/claude-code",
      },
    ],
    prefabs: [
      {
        id: "builtin:agent-claude",
        name: "Claude Code",
        description: "External Claude Code CLI coding agent node backed by ExternalAgentExecutor.",
      },
    ],
  },
});

/** 官方内置外置 CLI 引擎清单：`pi-agent`（Pi Coding Agent CLI）。 */
export const BUILTIN_PI_AGENT_PLUGIN_MANIFEST: CalcitePluginManifest = deepFreezeManifest({
  id: "builtin:pi-agent",
  name: "Pi CLI",
  version: "1.0.0",
  apiVersion: "2",
  kind: "builtin",
  category: "agent",
  description:
    "Official Pi Coding Agent CLI external runtime (pi-json streaming, --session-id continuity, usable as both graph node & assistant external agent).",
  descriptionZh:
    "官方 Pi 外置 CLI 引擎（pi --mode json 流式输出、原生 --session-id 会话续接；画布节点与助手侧通用）。",
  permissions: ["fs:read", "fs:write", "exec"],
  contributes: {
    agentRuntimes: [
      {
        id: "pi",
        name: "Pi CLI",
        description: "Pi Coding Agent CLI running JSONL streaming coding & research tasks in workspace or worktree.",
        protocol: "pi-json",
        defaultCommand: "pi",
        defaultArgsTemplate: ["--mode", "json", "-p", "{{prompt}}"],
        probeArgs: ["--version"],
        prefabId: "builtin:agent-pi",
        installCommand: "npm install -g @earendil-works/pi-coding-agent",
      },
    ],
    prefabs: [
      {
        id: "builtin:agent-pi",
        name: "Pi CLI",
        description: "External Pi CLI coding agent node backed by ExternalAgentExecutor.",
      },
    ],
  },
});

export const BUILTIN_EXTERNAL_AGENT_PLUGIN_MANIFESTS: readonly CalcitePluginManifest[] = Object.freeze([
  BUILTIN_CODEX_AGENT_PLUGIN_MANIFEST,
  BUILTIN_CLAUDE_AGENT_PLUGIN_MANIFEST,
  BUILTIN_PI_AGENT_PLUGIN_MANIFEST,
]);
