/**
 * @calcite/node-agent —— 节点执行器：把一个图节点映射为一个 pi AgentSession。
 *
 * 映射关系：
 *   persona + references → ResourceLoader.getSystemPrompt
 *   tools / reader.tools  → createAgentSession.tools + customTools（reader 强制只读）
 *   model                 → 覆盖运行时默认模型
 *   session.persistent/path → 会话持久化策略
 *   首次交接              → session.prompt(input)
 *   REJECT 回流           → session.sendUserMessage(input)（followUp 在空闲态不触发）
 *   重置                 → 新开会话；手动刷新 → refreshContext()
 */
import { join, resolve } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createExtensionRuntime,
  ModelRuntime,
  SessionManager,
  type AgentSession,
  type ResourceLoader,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  assertSafeId,
  resolveWithin,
  type HandoffContent,
  type NodeExecutor,
  type NodeHooks,
  type NodePlan,
  type NodeRequest,
  type NodeResult,
} from "@calcite/contract";
import {
  askHumanTool,
  assistantSpecTool,
  spawnAgentTool,
  envStatusTool,
  inspectorVerdictTool,
  plannerPlanTool,
  todoReadTool,
  todoUpdateTool,
  type PlanSink,
  type SpecSink,
  type VerdictSink,
} from "@calcite/tools";

/** 未显式声明 tools 时的默认白名单。 */
export const DEFAULT_TOOLS = ["read", "write", "bash"] as const;

/** 检索器（reader）强制只读：声明只在此集合内生效。 */
export const READER_TOOLS = ["read", "grep", "find", "ls"] as const;

export interface PiNodeAgentOptions {
  node: NodePlan;
  /** 节点工作目录（pi 会话分组 + 工具根）。 */
  cwd: string;
  /** pi 配置目录（读取 models.json / auth.json）。 */
  agentDir: string;
  modelRuntime: ModelRuntime;
  model: Model<any>;
  /** 会话持久化根；缺省 = cwd。 */
  workspace?: string;
  thinkingLevel?: "off" | "low" | "medium" | "high";
  /** 运行时钩子（监督提问、孕育）。 */
  hooks?: NodeHooks;
}

function loaderFor(persona: string, references: string[] = []): ResourceLoader {
  const systemPrompt = [persona, ...references.map((r) => `\n\n## 参考资料\n${r}`)].join("");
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

export class PiNodeExecutor implements NodeExecutor {
  readonly nodeId: string;
  private node: NodePlan;
  private opts: PiNodeAgentOptions;
  private hooks?: NodeHooks;
  private sessionDir: string;
  private session: AgentSession | null = null;
  private mgr: SessionManager | null = null;
  private model: Model<any>;
  private started = false;
  private entry = 0;
  private verdict: VerdictSink = {};
  private planSink: PlanSink = {};
  private specSink: SpecSink = {};
  private todo = { items: [] as string[] };
  private calciteTools: ToolDefinition[];

  private constructor(node: NodePlan, opts: PiNodeAgentOptions, sessionDir: string, model: Model<any>) {
    this.node = node;
    this.opts = opts;
    this.hooks = opts.hooks;
    this.nodeId = node.id;
    this.sessionDir = sessionDir;
    this.model = model;
    this.calciteTools = this.buildTools();
  }

  static async create(opts: PiNodeAgentOptions): Promise<PiNodeExecutor> {
    assertSafeId(opts.node.id, "nodeId");
    const ws = resolve(opts.workspace ?? opts.cwd);
    const node = opts.node;
    const sessionDir = node.session?.path
      ? resolveWithin(ws, node.session.path)
      : join(ws, "sessions", node.id);
    // 节点级模型覆盖（同 provider 内按 id 取）。
    let model = opts.model;
    if (node.model && node.model !== opts.model.id) {
      model = opts.modelRuntime.getModel(opts.model.provider, node.model) ?? opts.model;
    }
    if (node.maxTokens && node.maxTokens > 0) model = { ...model, maxTokens: node.maxTokens };
    const ex = new PiNodeExecutor(node, opts, sessionDir, model);
    await ex.open(true);
    return ex;
  }

  /** 按节点种类装配 calcite 工具（工具名可经 planner.tool / assistant.tool 自定义）。 */
  private buildTools(): ToolDefinition[] {
    const tools: ToolDefinition[] = [];
    if (this.node.kind === "inspector") tools.push(inspectorVerdictTool(this.verdict));
    if (this.node.kind === "inspector" && this.hooks?.askHuman) {
      tools.push(askHumanTool(this.hooks.askHuman, this.nodeId));
    }
    if (this.node.kind === "planner") {
      tools.push(plannerPlanTool(this.planSink, this.node.planner?.tool ?? "submit_plan"));
    }
    if (this.node.kind === "agent" && this.node.assistant && this.node.assistant.tool !== "") {
      tools.push(assistantSpecTool(this.specSink, this.node.assistant.tool || "submit_spec"));
    }
    if (this.node.kind === "engineer" || this.node.kind === "agent" || this.node.kind === "reader") {
      tools.push(envStatusTool(() => ({
        nodeId: this.nodeId,
        tools: this.activeToolNames(),
        entry: this.entry,
      })));
    }
    if (this.node.kind === "engineer" || this.node.kind === "agent") {
      tools.push(todoReadTool(this.todo), todoUpdateTool(this.todo));
    }
    if ((this.node.kind === "engineer" || this.node.kind === "agent") && this.hooks?.spawn) {
      tools.push(spawnAgentTool(this.hooks.spawn, this.nodeId));
    }
    return tools;
  }

  private activeToolNames(): string[] {
    const custom = this.calciteTools.map((t) => t.name);
    // reader 强制只读：声明收敛到只读集合（reader.tools 优先，其次 tools，其次默认）。
    if (this.node.kind === "reader") {
      const declared = this.node.reader?.tools ?? (this.node.tools.length > 0 ? this.node.tools : [...READER_TOOLS]);
      return declared.filter((t) => (READER_TOOLS as readonly string[]).includes(t) && !custom.includes(t)).concat(custom);
    }
    const declared = this.node.tools.length > 0 ? this.node.tools : null;
    if (declared) return declared.filter((n) => !custom.includes(n)).concat(custom);
    // 验收员只该有判定（+可选提问），不默认给读写执行工具。
    if (this.node.kind === "inspector") return custom;
    const defaults = this.node.kind === "planner" ? ["read"] : [...DEFAULT_TOOLS];
    return defaults.concat(custom);
  }

  /** 打开会话：resume=true 续最近一次；false 新开会话（清空记忆）。 */
  private async open(resume: boolean): Promise<void> {
    this.mgr =
      this.node.session?.persistent === false
        ? SessionManager.inMemory(this.opts.cwd)
        : resume
          ? SessionManager.continueRecent(this.opts.cwd, this.sessionDir)
          : SessionManager.create(this.opts.cwd, this.sessionDir);
    const whitelist = this.activeToolNames();
    const { session } = await createAgentSession({
      cwd: this.opts.cwd,
      agentDir: this.opts.agentDir,
      modelRuntime: this.opts.modelRuntime,
      model: this.model,
      thinkingLevel: this.opts.thinkingLevel ?? "off",
      resourceLoader: loaderFor(this.node.persona, this.node.references ?? []),
      sessionManager: this.mgr,
      tools: whitelist,
      customTools: this.calciteTools,
    });
    this.session = session;
  }

  async execute(req: NodeRequest): Promise<NodeResult> {
    if (!this.session) throw new Error(`节点 ${this.nodeId} 未开启会话`);
    this.entry = req.entry;
    // 每轮清空上一轮的结构化信号，避免串轮。
    this.verdict.verdict = undefined;
    this.verdict.reason = undefined;
    this.planSink.tasks = undefined;
    this.specSink.spec = undefined;
    try {
      const input: HandoffContent = req.input;
      if (!this.started) {
        this.started = true;
        await this.session.prompt(input);
      } else {
        // followUp 在空闲态只入队不触发；回流必须用 sendUserMessage。
        await this.session.sendUserMessage(input);
      }
      const content = this.session.getLastAssistantText() ?? "";
      return {
        content,
        verdict: this.verdict.verdict,
        reason: this.verdict.reason,
        plan: this.planSink.tasks,
        spec: this.specSink.spec,
      };
    } catch (err) {
      return { content: "", error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** 当前会话对模型可见的工具名（诊断用）。 */
  getActiveToolNames(): string[] {
    return this.session?.getActiveToolNames() ?? [];
  }

  /** 新开：清空节点记忆。 */
  async reset(): Promise<void> {
    this.disposeSession();
    this.started = false;
    this.verdict = {};
    this.planSink = {};
    this.specSink = {};
    this.todo = { items: [] };
    await this.open(false);
  }

  /** 手动刷新：保留记忆，重建上下文投影。 */
  refresh(): void {
    this.session?.refreshContext();
  }

  dispose(): void {
    this.disposeSession();
  }

  private disposeSession(): void {
    try {
      this.session?.dispose();
    } catch {
      /* 幂等关闭 */
    }
    this.session = null;
  }
}

export { ModelRuntime };

// ── v2 执行器（M4-A；v1 导出保持不变） ─────────────────────
export * from "./process-supervisor.ts";
export * from "./path-sandbox.ts";
export * from "./mcp-bridge.ts";
export * from "./builtin-web-search-mcp.ts";
export * from "./cli-tool-bridge.ts";
export * from "./script-executor.ts";
export * from "./office-parser.ts";
export * from "./office-doc-and-ebook-parser.ts";
export * from "./office-writer.ts";
export { parseCsvText } from "./office-parser.ts";
export * from "./gate-executor.ts";
export * from "./subgraph-executor.ts";
export * from "./tool-node-executor.ts";
export * from "./plugin-registry.ts";
export * from "./external-agent-executor.ts";
export * from "./mcp-tool-node-executor.ts";
export * from "./lsp-manager.ts";
export * from "./bundle-ops-executor.ts";
export * from "./flow-loop-executor.ts";
export * from "./work-terminal-executor.ts";
export * from "./local-app-host.ts";
export * from "./work-browser-executor.ts";
export * from "./knowledge-executor.ts";
export * from "./knowledge-library.ts";
export * from "./knowledge-tools.ts";
export * from "./vault-store.ts";
export { cabinetManifest, withCabinetMounts } from "./task-materials.ts";
export { parseCsvText as parseVaultCsvText } from "./vault-store.ts";
export * from "./vault-tools.ts";
export * from "./jurisdiction-archive.ts";
export * from "./compare-judge-executor.ts";
export * from "./decision-model.ts";
export * from "./decision-gate-executor.ts";
export * from "./media-gen-executor.ts";
export * from "./media-model-capabilities.ts";
export * from "./authority-skills.ts";
export * from "./governance-tools.ts";
export * from "./commander-runtime.ts";
export * from "./commander-report-store.ts";
export * from "./collection-executor.ts";
export * from "./web-source-executor.ts";
export * from "./ffmpeg-helper.ts";
export * from "./video-compose-executor.ts";
export * from "./video-source-executor.ts";
export * from "./browser-tools.ts";
export * from "./desktop-driver.ts";
export * from "./desktop-tools.ts";
export * from "./desktop/index.ts";
export * from "./environment/index.ts";
export * from "./app-specialist/index.ts";
export * from "./pi-executor-v2.ts";
export * from "./factory-v2.ts";
export * from "./model-service.ts";
export * from "./availability/index.ts";
export * from "./model-rankings-service.ts";
export * from "./network-proxy.ts";
export * from "./host-network-detector.ts";
export * from "./local-proxy-gateway.ts";
export * from "./subscription-tunnel.ts";
export * from "./gemini-account-provider.ts";
export * from "./account-channels.ts";

// W6-1：显式再导出模型中心新增契约（纯函数 + 类型），便于 Track B / 前端类型引用。
export {
  normalizeProviderEndpoint,
  type NormalizeEndpointResult,
  type DiscoverRemoteModelsInput,
  type DiscoverRemoteModelsResult,
  type UpsertCustomProviderInputV2,
} from "./model-service.ts";
