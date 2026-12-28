/**
 * @calcite/copilot —— GraphCopilotService。
 *
 * 单源：docs/specs/04-copilot-rpc-and-daemon.md §1.3。
 * 闭环：上下文 → 受限工具会话 → submit_proposal → **内核独立复验** → 最多 2 轮回喂自修复。
 * 铁律：
 * - 默认 pi 会话必须显式传 `tools: COPILOT_TOOL_NAMES` + `customTools`，并在创建后硬断言
 *   活动工具严格等于白名单（P0-06），违背立即抛 CopilotSecurityError；
 * - 绝不信任模型自称“已验证”，每轮结束由内核重新 validate；
 * - 即便 2 轮后仍有 error，也如实携带 diagnostics 返回，绝不静默落盘。
 *
 * —— 小P（M5 · @calcite/copilot）
 */
import {
  createAgentSession,
  createExtensionRuntime,
  SessionManager,
  type AgentSession,
  type ResourceLoader,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { CopilotProposal, GraphDiagnostic, ModelVisionCapability } from "@calcite/contract";
import { ModelNotConfiguredError } from "@calcite/contract";
import { GraphEditor, type GraphPackageStore, type GraphValidateResult } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import {
  buildCopilotContext,
  formatDiagnostics,
  renderCopilotPrompt,
  type CopilotContext,
} from "./context.ts";
import {
  assertAssistantToolAllowlist,
  assertCopilotToolAllowlist,
  assertSubagentWorkspaceToolAllowlist,
  buildCopilotTools,
  InMemoryProposalSink,
  withSuggestedPrefabs,
  type ProposalSink,
} from "./tools.ts";

/** 无可用模型/密钥（fail-fast，绝不挂死）。 */
export class CopilotModelUnavailableError extends Error {
  readonly code = "COPILOT_MODEL_UNAVAILABLE";
  constructor(message = "Copilot 未配置可用模型/密钥（model 或 modelRuntime 缺失）") {
    super(message);
    this.name = "CopilotModelUnavailableError";
  }
}

/** 单轮 LLM 调用超时。 */
export class CopilotTimeoutError extends Error {
  readonly code = "COPILOT_TIMEOUT";
  constructor(message: string) {
    super(message);
    this.name = "CopilotTimeoutError";
  }
}

/** W21-4：对 provider 错误字符串做凭据脱敏，避免密钥泄露到错误事件或日志。 */
export function redactProviderError(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED]")
    .replace(/\b(sk-[A-Za-z0-9_-]{4,})\b/g, "[REDACTED]")
    .replace(/\b(AIza[0-9A-Za-z_-]{35})\b/g, "[REDACTED]")
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{30,})\b/g, "[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, "$1[REDACTED]")
    .replace(/((?:api[_-]?key|token|secret|password)\s*[=:]\s*["']?)[^\s"',;}{]+/gi, "$1[REDACTED]");
}

/**
 * W21-4：识别 pi 会话事件流中 assistant `message_end` 的错误态。
 * `@earendil-works/pi-ai` 在 HTTP 429/401/5xx/超时时不会 throw，而是发
 * `message_end`（`stopReason === "error"` + `errorMessage`）。
 */
export function extractAssistantMessageError(raw: unknown): {
  isAssistantMessageEnd: boolean;
  error?: string;
} {
  if (typeof raw !== "object" || raw === null) return { isAssistantMessageEnd: false };
  const rec = raw as Record<string, unknown>;
  if (rec.type !== "message_end") return { isAssistantMessageEnd: false };
  const msg = rec.message;
  if (typeof msg !== "object" || msg === null) return { isAssistantMessageEnd: false };
  const message = msg as Record<string, unknown>;
  if (message.role !== "assistant") return { isAssistantMessageEnd: false };
  const stopReason = typeof message.stopReason === "string" ? message.stopReason : undefined;
  if (stopReason === "aborted") {
    return { isAssistantMessageEnd: true, error: undefined };
  }
  const errMsg = typeof message.errorMessage === "string" ? message.errorMessage.trim() : "";
  if (stopReason === "error" || errMsg.length > 0) {
    return { isAssistantMessageEnd: true, error: redactProviderError(errMsg || "provider_error") };
  }
  return { isAssistantMessageEnd: true, error: undefined };
}

/** 单轮调用超时护栏（默认 45s；超时回调由调用方 abort 会话）。 */
async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, onTimeout?: () => void): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      onTimeout?.();
      reject(new CopilotTimeoutError(`Copilot 调用超时（${timeoutMs}ms）`));
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface CopilotSessionImageInput {
  type: "image";
  data: string;
  mimeType: string;
}

export interface CopilotSessionRunOptions {
  images?: CopilotSessionImageInput[];
}

/** 会话抽象（可注入，便于零 LLM 确定性单测）。 */
export interface CopilotSession {
  /** 首轮 prompt（可选附图）；后续轮走 sendUserMessage 回喂。 */
  run(input: string, options?: CopilotSessionRunOptions): Promise<void>;
  getActiveToolNames(): string[];
  getLastAssistantText(): string | undefined;
  dispose(): Promise<void>;
  /** 订阅底层 pi 会话事件（流式增量）；可选。 */
  subscribe?(listener: (event: unknown) => void): () => void;
  /** 中止当前轮；可选。 */
  abort?(): Promise<void>;
  /** Wave B (AI-1)：回合内动态激活预先通过白名单注册的延迟专家工具名，返回更新后的活动工具名列表。 */
  activateTools?(toolNames: string[]): string[];
}

export type CopilotThinkingLevel = "off" | "minimal" | "low" | "medium" | "high";

export interface CopilotHistoryMessage {
  role: "user" | "assistant";
  content: string;
  timestamp: number;
}

const VALID_THINKING_LEVELS = new Set<string>(["off", "minimal", "low", "medium", "high"]);

export function normalizeCopilotThinkingLevel(raw: unknown): CopilotThinkingLevel | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || !VALID_THINKING_LEVELS.has(trimmed)) return undefined;
  return trimmed as CopilotThinkingLevel;
}

const ZERO_HISTORY_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/**
 * 将历史对话作为真实多轮消息写入内存 SessionManager，
 * 使 Pi `createAgentSession` 直接载入 structured messages 而不是拼进 systemPrompt（保护 DeepSeek KV 前缀缓存）。
 */
export function seedSessionManagerHistory(
  sessionManager: SessionManager,
  history: readonly CopilotHistoryMessage[] | undefined,
  model?: unknown,
): void {
  if (!history || history.length === 0) return;
  const rec = model && typeof model === "object" ? (model as Record<string, unknown>) : undefined;
  const api = typeof rec?.api === "string" && rec.api ? rec.api : "openai-completions";
  const provider = typeof rec?.provider === "string" && rec.provider ? rec.provider : "deepseek";
  const modelId = typeof rec?.id === "string" && rec.id ? rec.id : "unknown";
  for (const item of history) {
    const content = typeof item.content === "string" ? item.content : "";
    if (!content) continue;
    const timestamp = Number.isFinite(item.timestamp) ? item.timestamp : Date.now();
    if (item.role === "user") {
      sessionManager.appendMessage({
        role: "user",
        content,
        timestamp,
      });
    } else {
      sessionManager.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: content }],
        api: api as never,
        provider: provider as never,
        model: modelId,
        usage: ZERO_HISTORY_USAGE,
        stopReason: "stop",
        timestamp,
      });
    }
  }
}

/** 供测试/诊断验证：用真实内存 Pi SessionManager 载入历史并返回投影出的结构化消息数组。 */
export function previewSeededSessionMessages(
  cwd: string,
  history: readonly CopilotHistoryMessage[] | undefined,
  model?: unknown,
): Array<{ role: string }> {
  const sm = SessionManager.inMemory(cwd);
  seedSessionManagerHistory(sm, history, model);
  return sm.buildSessionContext().messages as Array<{ role: string }>;
}

export interface CreateCopilotSessionDeps {
  tools: ToolDefinition[];
  /** Wave B (AI-1)：渐进模式下预注册但初始未激活的专家工具（供 activate_tool_group 回合内实时解锁）。 */
  deferredTools?: ToolDefinition[];
  systemPrompt: string;
  modelOverride?: { provider?: string; model?: string };
  /** AI-3：结构化多轮历史消息（写入 SessionManager，避免污染静态 systemPrompt 破坏 KV 缓存）。 */
  historyMessages?: CopilotHistoryMessage[];
  /** AI-3：本回合推理深度（穿透至 Pi `createAgentSession`，由 Pi 按模型能力自动 clamp）。 */
  thinkingLevel?: CopilotThinkingLevel;
  /** 仅允许 AssistantSubagentRuntime 开启：切换为子智能体专用受控工作区工具白名单（前台 AI 助手永不启用）。 */
  allowSubagentWorkspaceTools?: boolean;
}

/** 会话工厂：默认 PiSessionRunner（P0-06 硬红线），测试可注入假 runner。 */
export interface SessionRunner {
  createSession(deps: CreateCopilotSessionDeps): Promise<CopilotSession>;
  /** 落盘前探针：按实际解析到的模型检查视觉输入能力（§7.2 / §7.3）。 */
  resolveModelCapability?(
    modelOverride?: { provider?: string; model?: string },
  ): ModelVisionCapability | Promise<ModelVisionCapability>;
}

export interface PiSessionRunnerOptions {
  cwd: string;
  agentDir?: string;
  model?: unknown;
  modelRuntime?: unknown;
  thinkingLevel?: CopilotThinkingLevel;
  /**
   * 整轮（含全部工具调用）超时，单位 ms。默认 0 = 不限：
   * agentic loop 由模型自行决定调多少工具、是否完成，不用固定时长腰斩长任务。
   * 如需限制可显式传毫秒数（<=0 视为不限）。
   */
  timeoutMs?: number;
  /** W3-2：内置 Pi ModelService（结构类型，避免包循环依赖）。 */
  modelService?: CopilotModelProvider;
}

/** Copilot 共享内置 ModelRuntime 的最小结构端口。 */
export interface CopilotModelProvider {
  readonly agentDir: string;
  getRuntime(): unknown;
  getDefaults?(): { thinkingLevel?: string };
  resolveModelForNode(
    config: { model?: string; provider?: string },
    role: "node" | "copilot",
  ): { ok: true; model: unknown } | { ok: false; reason: string };
}

/** 默认 pi 会话实现：显式 tools 白名单 + customTools + 活动工具硬断言。 */
/**
 * Copilot 专用 ResourceLoader：仅返回 deps.systemPrompt，
 * 彻底屏蔽 Pi 默认 coding-agent 系统提示与 Copilot 工具集冲突。
 */
function copilotResourceLoader(systemPrompt: string): ResourceLoader {
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => systemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
}

export function inspectModelVisionCapability(
  model: unknown,
  meta?: { providerId?: string; modelId?: string },
): ModelVisionCapability {
  if (!model || typeof model !== "object") {
    return {
      ok: false,
      ...(meta?.providerId ? { providerId: meta.providerId } : {}),
      ...(meta?.modelId ? { modelId: meta.modelId } : {}),
      supportsImage: "unknown",
      reason: "未解析到可用模型",
    };
  }
  const rec = model as { id?: unknown; provider?: unknown; input?: unknown };
  const providerId = meta?.providerId ?? (typeof rec.provider === "string" ? rec.provider : undefined);
  const modelId = meta?.modelId ?? (typeof rec.id === "string" ? rec.id : undefined);
  if (Array.isArray(rec.input)) {
    const supports = rec.input.includes("image");
    return {
      ok: true,
      ...(providerId ? { providerId } : {}),
      ...(modelId ? { modelId } : {}),
      supportsImage: supports,
      ...(supports ? {} : { reason: "当前模型声明仅支持文本输入，不支持图像输入" }),
    };
  }
  return {
    ok: true,
    ...(providerId ? { providerId } : {}),
    ...(modelId ? { modelId } : {}),
    supportsImage: "unknown",
    reason: "当前模型未声明图像输入能力（状态未知），无法确认可接收图像",
  };
}

export class PiSessionRunner implements SessionRunner {
  private readonly opts: PiSessionRunnerOptions;

  constructor(opts: PiSessionRunnerOptions) {
    if (!opts || typeof opts.cwd !== "string" || opts.cwd.length === 0) {
      throw new Error("PiSessionRunner 需要非空 cwd");
    }
    this.opts = opts;
  }

  resolveModelCapability(modelOverride?: { provider?: string; model?: string }): ModelVisionCapability {
    const modelService = this.opts.modelService;
    if (modelService !== undefined) {
      const resolved = modelService.resolveModelForNode(modelOverride ?? {}, "copilot");
      if (!resolved.ok) {
        return {
          ok: false,
          supportsImage: false,
          reason: resolved.reason,
        };
      }
      const meta = resolved as { providerId?: string; modelId?: string; model: unknown };
      return inspectModelVisionCapability(meta.model, {
        providerId: meta.providerId,
        modelId: meta.modelId,
      });
    }
    if (this.opts.model !== undefined) {
      return inspectModelVisionCapability(this.opts.model);
    }
    return {
      ok: false,
      supportsImage: "unknown",
      reason: "Copilot 未配置可用模型/密钥",
    };
  }

  async createSession(deps: CreateCopilotSessionDeps): Promise<CopilotSession> {
    const timeoutMs = this.opts.timeoutMs ?? 0;
    // 专用 resourceLoader：彻底屏蔽 Pi 默认 coding-agent 系统提示，避免与 Copilot 工具集冲突。
    const resourceLoader = copilotResourceLoader(deps.systemPrompt);
    // W13 修复：按调用方实际传入的只读工具集（Copilot 4 个 / 全工作区 AI 助手 17 个 / 草稿 0 个）激活工具，
    // 仍以 P0-06 硬断言严防 bash/write/edit/read 越权工具混入。
    const requestedToolNames = deps.tools.map((t) => t.name);
    const deferredTools = deps.deferredTools ?? [];
    const allRegisteredTools = deferredTools.length > 0 ? [...deps.tools, ...deferredTools] : deps.tools;
    const allAllowedToolNames = allRegisteredTools.map((t) => t.name);
    if (deps.allowSubagentWorkspaceTools === true) {
      assertSubagentWorkspaceToolAllowlist(allAllowedToolNames);
    } else {
      assertAssistantToolAllowlist(allAllowedToolNames, { allowGovernanceTools: true });
    }
    const modelService = this.opts.modelService;
    const resolveThinkingLevel = (): CopilotThinkingLevel =>
      normalizeCopilotThinkingLevel(deps.thinkingLevel) ??
      normalizeCopilotThinkingLevel(this.opts.thinkingLevel) ??
      normalizeCopilotThinkingLevel(modelService?.getDefaults?.()?.thinkingLevel) ??
      "off";
    if (modelService !== undefined) {
      const resolved = modelService.resolveModelForNode(deps.modelOverride ?? {}, "copilot");
      if (!resolved.ok) {
        throw new ModelNotConfiguredError([
          { nodeUid: "copilot", label: "Copilot", reason: resolved.reason },
        ]);
      }
      const sessionManager = SessionManager.inMemory(this.opts.cwd);
      seedSessionManagerHistory(sessionManager, deps.historyMessages, resolved.model);
      const { session } = await withTimeout(
        createAgentSession({
          cwd: this.opts.cwd,
          agentDir: modelService.agentDir,
          model: resolved.model as never,
          modelRuntime: modelService.getRuntime() as never,
          thinkingLevel: resolveThinkingLevel(),
          sessionManager,
          // Wave B 修复：Pi `createAgentSession` 会把 `options.tools` 用作 `_allowedTools` 过滤 `_customTools`；
          // 必须传全量白名单 `allAllowedToolNames` 让 deferredTools 进入 `_toolRegistry`，随后立即收窄初始活动集到 `requestedToolNames`，
          // 才能确保回合内 `activate_tool_group` 调用 `setActiveToolsByName` 时真实解锁并可被调用（不再报 Tool ... not found）。
          tools: allAllowedToolNames,
          customTools: allRegisteredTools,
          resourceLoader,
        }),
        timeoutMs,
      );
      if (deferredTools.length > 0) {
        session.setActiveToolsByName(requestedToolNames);
      }
      if (deps.allowSubagentWorkspaceTools === true) {
        assertSubagentWorkspaceToolAllowlist(session.getActiveToolNames());
      } else {
        assertAssistantToolAllowlist(session.getActiveToolNames(), { allowGovernanceTools: true });
      }
      return new PiSessionAdapter(session, timeoutMs, allAllowedToolNames);
    }
    // P0 护栏：未显式提供 model/modelRuntime 时立即 fail-loud，绝不进入可能挂死的会话创建。
    if (this.opts.model === undefined && this.opts.modelRuntime === undefined) {
      throw new CopilotModelUnavailableError();
    }
    const sessionManager = SessionManager.inMemory(this.opts.cwd);
    seedSessionManagerHistory(sessionManager, deps.historyMessages, this.opts.model);
    const created = withTimeout(
      createAgentSession({
        cwd: this.opts.cwd,
        agentDir: this.opts.agentDir,
        model: this.opts.model as never,
        modelRuntime: this.opts.modelRuntime as never,
        thinkingLevel: resolveThinkingLevel(),
        sessionManager,
        // P0-06 + Wave B 修复：显式全量白名单注册（绝不放行默认内置 bash/read/write/edit），
        // 同时让 deferredTools 进入 `_toolRegistry`，再立即收窄初始活动集到 `requestedToolNames`。
        tools: allAllowedToolNames,
        customTools: allRegisteredTools,
        resourceLoader,
      }),
      timeoutMs,
    );
    const { session } = await created;
    if (deferredTools.length > 0) {
      session.setActiveToolsByName(requestedToolNames);
    }
    // P0-06 硬断言：活动工具必须严格位于白名单内（治理会话按前缀放行，精确集合由 AssistantService 校验）。
    if (deps.allowSubagentWorkspaceTools === true) {
      assertSubagentWorkspaceToolAllowlist(session.getActiveToolNames());
    } else {
      assertAssistantToolAllowlist(session.getActiveToolNames(), { allowGovernanceTools: true });
    }
    return new PiSessionAdapter(session, timeoutMs, allAllowedToolNames);
  }
}

/** pi AgentSession 适配器。 */
class PiSessionAdapter implements CopilotSession {
  private readonly session: AgentSession;
  private readonly timeoutMs: number;
  private readonly allowedNames: ReadonlySet<string>;
  private started = false;

  constructor(session: AgentSession, timeoutMs: number, allowedNames: readonly string[]) {
    this.session = session;
    this.timeoutMs = timeoutMs;
    this.allowedNames = new Set(allowedNames);
  }

  activateTools(toolNames: string[]): string[] {
    const current = new Set(this.session.getActiveToolNames());
    for (const name of toolNames) {
      if (this.allowedNames.has(name)) current.add(name);
    }
    const next = [...current];
    assertAssistantToolAllowlist(next, { allowGovernanceTools: true });
    this.session.setActiveToolsByName(next);
    return this.session.getActiveToolNames();
  }

  async run(input: string, options?: CopilotSessionRunOptions): Promise<void> {
    const images = !this.started && options?.images && options.images.length > 0 ? options.images : undefined;
    const doRun = this.started
      ? () => this.session.sendUserMessage(input)
      : images
        ? () => this.session.prompt(input, { images })
        : () => this.session.prompt(input);
    this.started = true;
    await withTimeout(doRun(), this.timeoutMs, () => {
      // 超时立即中断底层会话，释放连接。
      void this.session.abort().catch(() => {});
    });
  }

  getActiveToolNames(): string[] {
    return this.session.getActiveToolNames();
  }

  getLastAssistantText(): string | undefined {
    return this.session.getLastAssistantText();
  }

  subscribe(listener: (event: unknown) => void): () => void {
    const ret = this.session.subscribe(listener as (ev: unknown) => void);
    return typeof ret === "function" ? ret : () => {};
  }

  async abort(): Promise<void> {
    await this.session.abort().catch(() => undefined);
  }

  async dispose(): Promise<void> {
    this.session.dispose();
  }
}

export interface GraphCopilotServiceOptions {
  store: GraphPackageStore;
  prefabs: PrefabRegistry;
  runner: SessionRunner;
  /** 最大自修复轮数（默认 2）。 */
  maxRounds?: number;
  /** 时钟注入（测试确定性）。 */
  now?: () => number;
}

export interface ProposeOptions {
  diagnostics?: GraphDiagnostic[];
}

export class GraphCopilotService {
  private readonly store: GraphPackageStore;
  private readonly prefabs: PrefabRegistry;
  private readonly runner: SessionRunner;
  private readonly maxRounds: number;
  private readonly now: () => number;
  private proposalCounter = 0;

  constructor(opts: GraphCopilotServiceOptions) {
    if (!opts.store) throw new Error("GraphCopilotService 需要 store");
    if (!opts.prefabs) throw new Error("GraphCopilotService 需要 prefabs");
    if (!opts.runner) throw new Error("GraphCopilotService 需要 runner");
    this.store = opts.store;
    this.prefabs = opts.prefabs;
    this.runner = opts.runner;
    this.maxRounds = Math.max(1, Math.min(4, opts.maxRounds ?? 2));
    this.now = opts.now ?? (() => Date.now());
  }

  private nextProposalId(): string {
    this.proposalCounter += 1;
    return `prop-${this.now().toString(36)}-${this.proposalCounter}`;
  }

  /** 内核独立复验（绝不轻信模型声称已通过；支持 suggestedPrefabs 内存覆盖）。 */
  private validateProposal(graphId: string, proposal: CopilotProposal): GraphValidateResult {
    const port =
      proposal.suggestedPrefabs && proposal.suggestedPrefabs.length > 0
        ? withSuggestedPrefabs(this.prefabs, proposal.suggestedPrefabs)
        : this.prefabs;
    const editor = new GraphEditor({ store: this.store, prefabs: port, now: this.now });
    return editor.validate(graphId, proposal.ops);
  }

  private async runSelfHealingLoop(
    graphId: string,
    instruction: string,
    diagnostics: GraphDiagnostic[] | undefined,
  ): Promise<CopilotProposal> {
    const context = buildCopilotContext(graphId, this.store, this.prefabs, diagnostics);
    const systemPrompt = renderCopilotPrompt(context, instruction);
    const sink: ProposalSink = new InMemoryProposalSink();
    const tools = buildCopilotTools({
      graphId,
      store: this.store,
      prefabs: this.prefabs,
      sink,
      now: this.now,
      nextProposalId: () => this.nextProposalId(),
    });
    const session = await this.runner.createSession({ tools, systemPrompt });
    let lastAssistantError: string | undefined;
    const unsubscribe = session.subscribe
      ? session.subscribe((raw: unknown) => {
          const errInfo = extractAssistantMessageError(raw);
          if (errInfo.isAssistantMessageEnd) {
            lastAssistantError = errInfo.error;
          }
        })
      : undefined;
    try {
      // 修复双发 Bug：systemPrompt 已包含上下文与指令（经 resourceLoader 注入），
      // 首轮只发用户指令，不再重复整段 systemPrompt。
      await session.run(instruction);
      // W21-4 / R4 P0-1：只要当前轮次最后一条 assistant 消息以 error 终结，无条件抛错（不因半截文本或旧提案吞掉 429/401/5xx）。
      if (lastAssistantError !== undefined) {
        throw new Error(lastAssistantError);
      }
      let lastDiagnostics: GraphDiagnostic[] = [];
      for (let round = 1; round <= this.maxRounds; round++) {
        const proposal = sink.latest();
        if (!proposal) {
          if (lastAssistantError !== undefined) {
            throw new Error(lastAssistantError);
          }
          lastDiagnostics = [
            {
              code: "copilot_no_proposal",
              severity: "error",
              message: "模型未调用 submit_proposal，无法形成可确认提案",
            },
          ];
          if (round < this.maxRounds) {
            lastAssistantError = undefined;
            await session.run("尚未收到 submit_proposal，请基于 validate_ops 结果提交提案。");
            if (lastAssistantError !== undefined) {
              throw new Error(lastAssistantError);
            }
            continue;
          }
          return {
            id: this.nextProposalId(),
            summary: "（模型未提交提案）",
            ops: [],
            diagnostics: lastDiagnostics,
          };
        }
        const validation = this.validateProposal(graphId, proposal);
        lastDiagnostics = validation.diagnostics;
        if (validation.ok) {
          return { ...proposal, diagnostics: validation.diagnostics };
        }
        if (round < this.maxRounds) {
          lastAssistantError = undefined;
          await session.run(
            `第 ${round} 轮内核复验未通过，请修正 ops 后重新 submit_proposal：\n${formatDiagnostics(validation.diagnostics)}`,
          );
          if (lastAssistantError !== undefined) {
            throw new Error(lastAssistantError);
          }
          continue;
        }
        // 2 轮后仍失败：如实携带 diagnostics 返回，绝不落盘。
        return { ...proposal, diagnostics: validation.diagnostics };
      }
      throw new Error("unreachable");
    } finally {
      unsubscribe?.();
      await session.dispose();
    }
  }

  /** 从自然语言需求生成建图/修图提案。 */
  async proposeFromPrompt(
    graphId: string,
    prompt: string,
    opts?: ProposeOptions,
  ): Promise<CopilotProposal> {
    if (typeof prompt !== "string" || prompt.trim().length === 0) {
      throw new Error("prompt 必须是非空字符串");
    }
    return this.runSelfHealingLoop(graphId, prompt.trim(), opts?.diagnostics);
  }

  /** 针对诊断 error 构造修复提示，走同一自修复闭环。 */
  async proposeRepair(graphId: string, diagnostics: GraphDiagnostic[]): Promise<CopilotProposal> {
    if (!Array.isArray(diagnostics)) throw new Error("diagnostics 必须是数组");
    const errors = diagnostics.filter((d) => d.severity === "error");
    const instruction = [
      "当前图存在以下诊断错误，请构造最小修复 GraphOp[]：",
      formatDiagnostics(errors.length > 0 ? errors : diagnostics),
      "要求：先调用 validate_ops 确认无 error，再 submit_proposal。",
    ].join("\n");
    return this.runSelfHealingLoop(graphId, instruction, diagnostics);
  }

  /** 确定性图解释（流转 / 热点 / 风险），不依赖 LLM。 */
  explainGraph(graphId: string, nodeUid?: string): string {
    const topology = this.store.loadTopology(graphId);
    if (!topology) return `图 ${graphId} 不存在或尚未建图。`;

    if (nodeUid !== undefined) {
      const node = topology.nodes[nodeUid];
      if (!node) return `节点 ${nodeUid} 不存在。`;
      let config: Record<string, unknown>;
      try {
        config = this.prefabs.resolveInstance(node) as unknown as Record<string, unknown>;
      } catch (err) {
        return `节点 ${nodeUid} 配置解析失败：${(err as Error).message}`;
      }
      const incoming = Object.values(topology.edges ?? {})
        .filter((edge) => edge.to === nodeUid)
        .map((edge) => `${edge.kind}:${edge.from}`);
      const outgoing = Object.values(topology.edges ?? {})
        .filter((edge) => edge.from === nodeUid)
        .map((edge) => `${edge.kind}:${edge.to}`);
      return [
        `节点 ${nodeUid}（primitive=${node.primitive}，prefab=${node.prefabId ?? "custom"}，lifecycle=${node.lifecycle}，execMode=${node.execMode}）`,
        `合成配置：${JSON.stringify(config)}`,
        `入边：${incoming.join(", ") || "（无）"}；出边：${outgoing.join(", ") || "（无）"}`,
        `Override 字段：${Object.keys(node.overrides ?? {}).join(", ") || "（无）"}`,
      ].join("\n");
    }

    const context: CopilotContext = buildCopilotContext(graphId, this.store, this.prefabs);
    const nodes = Object.values(topology.nodes ?? {});
    const sources = nodes
      .filter((n) => n.primitive === "source" && n.lifecycle === "active")
      .map((n) => n.uid);
    const sinks = nodes
      .filter((n) => n.primitive === "sink" && n.lifecycle === "active")
      .map((n) => n.uid);
    const nonActive = nodes
      .filter((n) => n.execMode !== "active")
      .map((n) => `${n.uid}:${n.execMode}`);
    const hasIncoming = new Set(Object.values(topology.edges ?? {}).map((e) => e.to));
    const orphans = nodes
      .filter((n) => n.primitive !== "source" && !hasIncoming.has(n.uid))
      .map((n) => n.uid);
    const missingPrefabs = nodes
      .filter((n) => n.prefabId !== undefined && !this.prefabs.get(n.prefabId))
      .map((n) => `${n.uid}->${n.prefabId}`);

    const lines = [
      `图 ${topology.id} v${topology.version}：${nodes.length} 节点 / ${Object.keys(topology.edges ?? {}).length} 条边。`,
      `黑板 key：${context.graph?.blackboardKeys.join(", ") || "（无）"}`,
      `流转：source=[${sources.join(", ")}] -> sink=[${sinks.join(", ")}]`,
      `热点（非 active 执行模式）：${nonActive.length > 0 ? nonActive.join(", ") : "（无）"}`,
      `风险（无入边非 source 节点）：${orphans.length > 0 ? orphans.join(", ") : "（无）"}`,
      `风险（预制件缺失）：${missingPrefabs.length > 0 ? missingPrefabs.join(", ") : "（无）"}`,
    ];
    if (context.diagnostics && context.diagnostics.length > 0) {
      lines.push(`诊断：\n${formatDiagnostics(context.diagnostics)}`);
    }
    return lines.join("\n");
  }
}
