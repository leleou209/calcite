/**
 * @calcite/node-agent v2 —— Pi 执行器共享类型契约（拆自 pi-executor-v2.ts）。
 */
import type { Model } from "@earendil-works/pi-ai";
import type {
  ModelRuntime,
  ResourceLoader,
  SessionManager,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type {
  AppSpecialistPort,
  BrowserBridge,
  CliToolKitConfig,
  CompiledNodePlan,
  ConditionCheck,
  DesktopBridge,
  DesktopControlSettings,
  ExecutorCreateContextV2,
  KnowledgeLibraryPort,
  NodeHooksV2,
  NodeMountGrant,
  NodeRequestV2,
  ToolMetadataOverride,
  VaultPort,
} from "@calcite/contract";
import type { JudgeDecisionSink, PlanSink, SpecSink } from "@calcite/tools";
import type { ProviderAvailabilityService } from "../availability/index.ts";
import type { ControlledAppGateway } from "../environment/controlled-app-gateway.ts";
import type { GovernanceTurn } from "../governance-tools.ts";
import type { McpServerDescriptor } from "../mcp-bridge.ts";
import type { SandboxMount } from "../path-sandbox.ts";

/** W7-1：单个图片附件注入上限 10MB；超出自动降级为文本引用。 */
export const MAX_IMAGE_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export interface ResolvedImageAttachment {
  type: "image";
  data: string;
  mimeType: string;
}

export interface ResolvedAttachments {
  /** 可注入 Pi 的图片内容（存在且 <= 10MB 的 image/*）。 */
  images: ResolvedImageAttachment[];
  /** 非图片 / 缺失 / 超限 / 无挂载解析器的文本摘要。 */
  references: string[];
  /** 已成功解析图片的文本摘要（仅用于 runner 不支持图片时的降级）。 */
  imageReferences: string[];
}

/** 供测试/嵌入方替换真实 AgentSession 的最小结构接口。 */
export interface PiSessionLike {
  subscribe(listener: (event: unknown) => void): () => void;
  prompt(text: string, options?: unknown): Promise<void>;
  sendUserMessage(text: string, options?: unknown): Promise<void>;
  abort(): Promise<void>;
  dispose(): void;
  getLastAssistantText(): string | undefined;
  getSessionStats(): {
    tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total?: number };
    cost: number;
  };
  getActiveToolNames?(): string[];
  /** 真实 AgentSession 支持；收束时禁用全部工具，禁止继续检索。 */
  setActiveToolsByName?(toolNames: string[]): void;
  refreshContext?(): void;
}

/**
 * 运行级硬执行预算端口（由运行时注入）。
 * 与 @calcite/runtime 的 RunExecutionBudget 结构化兼容；节点执行器不反向依赖 runtime 包。
 */
export interface PiExecutionBudgetPort {
  readonly maxToolCalls?: number;
  readonly maxWallClockMs?: number;
  readonly wrapUpMs: number;
  consumeToolCall():
    | { ok: true; used: number }
    | { ok: false; reason: "tool_calls" | "wall_clock"; limit: number; used: number; at: number };
  markWallClockExhausted():
    | { reason: "tool_calls" | "wall_clock"; limit: number; used: number; at: number }
    | undefined;
  exhausted():
    | { reason: "tool_calls" | "wall_clock"; limit: number; used: number; at: number }
    | undefined;
  remainingWallMs(): number | undefined;
}

export interface PiSessionCreateArgs {
  cwd: string;
  sessionDir: string;
  workspaceDir: string;
  graphId: string;
  branchId: string;
  nodeUid: string;
  resourceLoader: ResourceLoader;
  tools: string[];
  customTools: ToolDefinition[];
  model?: Model<any>;
  /** G22：治理回合按请求覆盖的模型标识；model 已解析时也一并保留，供测试/审计核对。 */
  modelOverride?: { provider?: string; model?: string };
  agentDir?: string;
  modelRuntime?: ModelRuntime;
  thinkingLevel?: "off" | "low" | "medium" | "high";
  persistent: boolean;
  fresh: boolean;
  sessionManager?: SessionManager;
}

export type PiSessionFactory = (args: PiSessionCreateArgs) => Promise<PiSessionLike>;

export interface PiNodeExecutorV2Options {
  node: CompiledNodePlan;
  ctx: ExecutorCreateContextV2;
  agentDir?: string;
  modelRuntime?: ModelRuntime;
  model?: Model<any>;
  hooks?: NodeHooksV2;
  /** 测试注入：完全绕过真实 LLM/SessionManager。 */
  sessionFactory?: PiSessionFactory;
  /** W3-3：流式回调（优先 hooks，其次此处直挂）。 */
  streamThrottleMs?: number;
  /** W23-4：将 mount:// URI 解析为宿主机真实路径。 */
  resolveMountUri?: (uri: string, mode?: "read" | "write") => string | undefined;
  /** W23-1：将节点 mountGrants 解析为沙箱授权挂载列表（带 readonly/readwrite 权限）。 */
  resolveMountGrants?(grants: readonly (NodeMountGrant | string)[] | undefined): SandboxMount[];
  /** W23-4：将节点声明的 MCP 服务器 ID 解析为已启用的 MCP 描述符列表。 */
  resolveMcpServers?(serverIds: readonly string[] | undefined): McpServerDescriptor[];
  /** 将节点声明的 CLI 应用工具套件 ID 解析为已启用的 CLI 套件配置列表。 */
  resolveCliToolKits?(kitIds: readonly string[] | undefined): CliToolKitConfig[];
  /** 是否允许 HTTP MCP 连接回环/内网地址（默认 false，经 assertSafeOutboundUrl 强制 SSRF 拦截）。 */
  allowPrivateMcpNetwork?: boolean;
  /** 内嵌 WebView 浏览器桥接协议（用于 browser_* 工具）。 */
  browserBridge?: BrowserBridge;
  /** Windows/桌面 CUA 控制桥接协议（用于 desktop_* 工具）。 */
  desktopBridge?: DesktopBridge;
  /** 全局工具双通道元数据覆写读取器（仅注入 aiPrompt，永不注入 humanNote）。 */
  getToolMetadataOverrides?: () => Record<string, ToolMetadataOverride>;
  /** 全局桌面控制安全护栏设置读取器。 */
  getDesktopSettings?: () => DesktopControlSettings;
  /** 全局通用知识图书馆端口（Level 0 馆址指引 + 渐进披露工具 + 高速操机执行器）。 */
  knowledgeLibrary?: KnowledgeLibraryPort;
  /** 全局 Obsidian 式多格式记忆知识仓库端口（md / csv / txt / kv）。 */
  vault?: VaultPort;
  /** 受控单实例应用事务租约与读写队列网关。 */
  appGateway?: ControlledAppGateway;
  /** 按应用分设的独一应用专员派单端口（为普通节点注入轻量 3 工具）。 */
  appSpecialists?: AppSpecialistPort;
  /** 运行级硬执行预算（工具次数 / 墙钟 + 有界收束）；缺省不启用。 */
  runBudget?: PiExecutionBudgetPort;
  /** F-01：共享供应商可用性与配额熔断服务（缺省不启用）。 */
  availability?: ProviderAvailabilityService;
  /** F-01：可选账号 ID / 凭据指纹，用于隔离同供应商下的独立账号配额域。 */
  accountId?: string;
  credentialFingerprint?: string;
  /**
   * G16：指挥官回合的治理端口提供者。返回 undefined 表示该回合没有治理任务，退回既有行为。
   * 宿主必须在每次调用时给出当回合的 TurnContext、CommanderPort 与收件箱。
   */
  governanceTurn?: (input: {
    node: CompiledNodePlan;
    ctx: ExecutorCreateContextV2;
    request: NodeRequestV2;
  }) => GovernanceTurn | undefined | Promise<GovernanceTurn | undefined>;
}

export interface UsageTotals {
  seen: boolean;
  input: number;
  output: number;
  cacheRead: number;
  estimatedUsd: number;
  model: string;
}

export interface ToolStart {
  traceId: string;
  toolName: string;
  args: unknown;
  startedAt: number;
}

export interface PiSinks {
  verdict: JudgeDecisionSink;
  plan: PlanSink;
  spec: SpecSink;
  structured: { data?: unknown };
}

export interface BuiltTools {
  tools: string[];
  customTools: ToolDefinition[];
  sinks: PiSinks;
}

export type { ConditionCheck };
