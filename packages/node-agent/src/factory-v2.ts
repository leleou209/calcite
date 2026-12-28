/**
 * @calcite/node-agent v2 —— DefaultExecutorFactoryV2。
 *
 * 按 `CompiledNodePlan.primitive` 分派：
 *   worker / judge → PiNodeExecutorV2
 *   script         → ScriptNodeExecutor
 *   gate           → GateNodeExecutor
 *   subgraph       → SubgraphNodeExecutor（依赖注入 runSubgraph）
 *   source / sink  → 纯直通（运行时通常不会为它们创建执行器）
 */
import type { Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type {
  AppSpecialistPort,
  BrowserBridge,
  CliToolKitConfig,
  CompiledNodePlan,
  DesktopBridge,
  DesktopControlSettings,
  ExecutorCreateContextV2,
  ExecutorFactoryV2,
  KnowledgeLibraryPort,
  NodeExecutorV2,
  NodeHooksV2,
  NodeMountGrant,
  NodeRequestV2,
  NodeResultV2,
  ToolMetadataOverride,
  VaultPort,
} from "@calcite/contract";
import { ModelNotConfiguredError, resolveNodeClass } from "@calcite/contract";
import { BundleOpsNodeExecutor } from "./bundle-ops-executor.ts";
import { CollectionNodeExecutor } from "./collection-executor.ts";
import { CompareJudgeExecutor } from "./compare-judge-executor.ts";
import { DecisionGateExecutor } from "./decision-gate-executor.ts";
import { ExternalAgentExecutor } from "./external-agent-executor.ts";
import { FlowLoopExecutor } from "./flow-loop-executor.ts";
import { McpToolNodeExecutor } from "./mcp-tool-node-executor.ts";
import type { CalcitePluginRegistry } from "./plugin-registry.ts";
import {
  WorkBrowserExecutor,
  type WorkBrowserAppBridgeRuntime,
  type WorkBrowserHostPort,
} from "./work-browser-executor.ts";
import { WorkTerminalExecutor } from "./work-terminal-executor.ts";
import type { CalciteDecisionService } from "./decision-model.ts";
import type { CalciteModelService } from "./model-service.ts";
import { GateNodeExecutor } from "./gate-executor.ts";
import { KnowledgeNodeExecutor } from "./knowledge-executor.ts";
import type { ControlledAppGateway } from "./environment/controlled-app-gateway.ts";
import { AppSpecialistNodeExecutor } from "./app-specialist/node-executor.ts";
import type { McpServerDescriptor } from "./mcp-bridge.ts";
import { MediaGenNodeExecutor, type MediaGeneratorFn } from "./media-gen-executor.ts";
import type { SandboxMount } from "./path-sandbox.ts";
import type { GovernanceTurn } from "./governance-tools.ts";
import { PiNodeExecutorV2, type PiExecutionBudgetPort, type PiSessionFactory } from "./pi-executor-v2.ts";
import { ScriptNodeExecutor } from "./script-executor.ts";
import {
  SubgraphNodeExecutor,
  type SubgraphInvokeRequest,
  type SubgraphInvokeResult,
} from "./subgraph-executor.ts";
import { ToolNodeExecutor } from "./tool-node-executor.ts";
import { VideoComposeExecutor } from "./video-compose-executor.ts";
import { WebSourceNodeExecutor } from "./web-source-executor.ts";
import { VideoSourceNodeExecutor } from "./video-source-executor.ts";

export interface DefaultExecutorFactoryV2Options {
  agentDir?: string;
  modelRuntime?: ModelRuntime;
  model?: Model<any>;
  hooks?: NodeHooksV2;
  runSubgraph?: (req: SubgraphInvokeRequest) => Promise<SubgraphInvokeResult>;
  /** 当前图根深度（默认 0）；子图运行时传入递增后的 depth。 */
  subgraphDepth?: number;
  subgraphMaxDepth?: number;
  /** 测试注入：绕过真实 LLM。 */
  sessionFactory?: PiSessionFactory;
  /** W3-2：内置 Pi ModelService（三级动态路由）。 */
  modelService?: CalciteModelService;
  /** W3-3：按节点创建流式回调（hub.publishEphemeral）。 */
  streamHooks?: (ctx: ExecutorCreateContextV2) => NodeHooksV2;
  /** W23-4：解析 mount:// URI 为宿主机真实路径。 */
  resolveMountUri?: (uri: string, mode?: "read" | "write") => string | undefined;
  /** W23-1/W23-2：将节点 mountGrants 解析为沙箱授权挂载列表。 */
  resolveMountGrants?(grants: readonly (NodeMountGrant | string)[] | undefined): SandboxMount[];
  /** W23-4：将节点声明的 MCP 服务器 ID 解析为已启用的 MCP 描述符列表。 */
  resolveMcpServers?(serverIds: readonly string[] | undefined): McpServerDescriptor[];
  /** 将节点声明的 CLI 应用工具套件 ID 解析为已启用的 CLI 套件配置列表。 */
  resolveCliToolKits?(kitIds: readonly string[] | undefined): CliToolKitConfig[];
  /** 是否允许访问用户配置的本机/内网 HTTP MCP（如 http://127.0.0.1:8080/mcp）。 */
  allowPrivateMcpNetwork?: boolean;
  /** 可选创作类媒体生成回调（用于绘图 / 视频生成 Provider 接入与单元测试）。 */
  mediaGenerator?: MediaGeneratorFn;
  /** 内嵌 WebView 浏览器桥接协议（用于网页资源节点与 browser_* 工具）。 */
  browserBridge?: BrowserBridge;
  /** W29：工作浏览器节点宿主端口（用于在 Electron 中挂载独立应用窗 / BrowserDock 专属标签页）。 */
  workBrowserHost?: WorkBrowserHostPort;
  /** W29 App Bridge v2：工作浏览器实时事件流与节点输出读取端口。 */
  workBrowserAppBridge?: WorkBrowserAppBridgeRuntime;
  /** Windows/桌面 CUA 控制桥接协议（用于 desktop_* 工具）。 */
  desktopBridge?: DesktopBridge;
  /** 全局工具双通道元数据覆写读取器（仅注入 aiPrompt，永不注入 humanNote）。 */
  getToolMetadataOverrides?: () => Record<string, ToolMetadataOverride>;
  /** 全局桌面控制安全护栏设置读取器。 */
  getDesktopSettings?: () => DesktopControlSettings;
  /** 全局通用知识图书馆端口（供所有 Agent 渐进披露检索、高速操机与动态回写）。 */
  knowledgeLibrary?: KnowledgeLibraryPort;
  /** 全局 Obsidian 式多格式记忆知识仓库端口（md / csv / txt / kv）。 */
  vault?: VaultPort;
  /** 受控单实例应用事务租约与读写队列网关（多 Agent 共享微信/网易云/ZCode 时自动串行防踩踏）。 */
  appGateway?: ControlledAppGateway;
  /** 按应用分设的独一应用专员派单端口（模式 4：业务节点无线派单 & 画布专员服务节点同源路由）。 */
  appSpecialists?: AppSpecialistPort;
  /** System One 校准决策模型服务（Google gemini-decision-1 / OpenRouter Jev / Ollama Clef）。 */
  decisionService?: CalciteDecisionService;
  /** G16：指挥官回合的治理端口提供者（daemon 在 G22 接线）。 */
  governanceTurn?: (input: {
    node: CompiledNodePlan;
    ctx: ExecutorCreateContextV2;
    request: NodeRequestV2;
  }) => GovernanceTurn | undefined | Promise<GovernanceTurn | undefined>;
  /**
   * 节点级执行器覆盖（例如 AI 助手节点投影到侧边栏会话）。
   * 返回 undefined 时走默认 primitive/节点大类分派。
   */
  createOverride?: (node: CompiledNodePlan, ctx: ExecutorCreateContextV2) => NodeExecutorV2 | undefined;
  /** 运行级硬执行预算（工具次数 / 墙钟 + 收束）；runtime 通过 withRunBudget 注入。 */
  runBudget?: PiExecutionBudgetPort;
  /** Route B Stage 1：插件注册表（供 ExternalAgentExecutor 校验第三方插件信任白名单）。 */
  pluginRegistry?: CalcitePluginRegistry;
  /** Route B Stage 1：宿主运行期 `secret://<id>` 解析器（供 ExternalAgentExecutor / McpToolNodeExecutor 消费）。 */
  resolveSecretString?: (raw: string) => string;
}

/** source / sink 的纯直通执行器。 */
export class PassthroughExecutor implements NodeExecutorV2 {
  readonly nodeUid: string;
  constructor(nodeUid: string) {
    this.nodeUid = nodeUid;
  }
  async execute(req: NodeRequestV2): Promise<NodeResultV2> {
    return { content: req.input, verdict: "PASS", route: "pass" };
  }
  async reset(): Promise<void> {}
  refresh(): void {}
  dispose(): void {}
}

export class DefaultExecutorFactoryV2 implements ExecutorFactoryV2 {
  private readonly opts: DefaultExecutorFactoryV2Options;

  constructor(opts: DefaultExecutorFactoryV2Options = {}) {
    this.opts = opts;
  }

  /** runtime 注入运行级硬预算：返回携带同一预算计数器的工厂（不修改原实例）。 */
  withRunBudget(budget: PiExecutionBudgetPort): DefaultExecutorFactoryV2 {
    return new DefaultExecutorFactoryV2({ ...this.opts, runBudget: budget });
  }

  async create(node: CompiledNodePlan, ctx: ExecutorCreateContextV2): Promise<NodeExecutorV2> {
    const overridden = this.opts.createOverride?.(node, ctx);
    if (overridden) return overridden;
    const mergedHooks: NodeHooksV2 | undefined =
      this.opts.hooks ?? this.opts.streamHooks
        ? { ...(this.opts.hooks ?? {}), ...(this.opts.streamHooks?.(ctx) ?? {}) }
        : ctx.hooks;

    const effectiveAgentDir = this.opts.agentDir ?? this.opts.modelService?.agentDir;
    const nodeClass = resolveNodeClass(node.primitive, node.config);

    if (node.config.toolNode?.enabled === true) {
      return new ToolNodeExecutor(node, ctx, {
        ...(mergedHooks ? { hooks: mergedHooks } : {}),
        ...(effectiveAgentDir ? { agentDir: effectiveAgentDir } : {}),
        ...(this.opts.resolveMountUri ? { resolveMountUri: this.opts.resolveMountUri } : {}),
        ...(this.opts.resolveMountGrants ? { resolveMountGrants: this.opts.resolveMountGrants } : {}),
        ...(this.opts.resolveMcpServers ? { resolveMcpServers: this.opts.resolveMcpServers } : {}),
        ...(this.opts.resolveCliToolKits ? { resolveCliToolKits: this.opts.resolveCliToolKits } : {}),
        ...(this.opts.allowPrivateMcpNetwork !== undefined
          ? { allowPrivateMcpNetwork: this.opts.allowPrivateMcpNetwork }
          : {}),
        ...(this.opts.browserBridge ? { browserBridge: this.opts.browserBridge } : {}),
        ...(this.opts.desktopBridge ? { desktopBridge: this.opts.desktopBridge } : {}),
        ...(this.opts.getToolMetadataOverrides
          ? { getToolMetadataOverrides: this.opts.getToolMetadataOverrides }
          : {}),
        ...(this.opts.getDesktopSettings ? { getDesktopSettings: this.opts.getDesktopSettings } : {}),
        ...(this.opts.knowledgeLibrary ? { knowledgeLibrary: this.opts.knowledgeLibrary } : {}),
        ...(this.opts.vault ? { vault: this.opts.vault } : {}),
        ...(this.opts.appGateway ? { appGateway: this.opts.appGateway } : {}),
        ...(this.opts.appSpecialists ? { appSpecialists: this.opts.appSpecialists } : {}),
      });
    }

    if (node.config.externalAgent?.enabled === true) {
      return new ExternalAgentExecutor(node, ctx, {
        ...(mergedHooks ? { hooks: mergedHooks } : {}),
        ...(this.opts.pluginRegistry ? { pluginRegistry: this.opts.pluginRegistry } : {}),
        ...(this.opts.resolveSecretString ? { resolveSecretString: this.opts.resolveSecretString } : {}),
      });
    }

    if (node.config.mcpToolNode?.enabled === true) {
      return new McpToolNodeExecutor(node, ctx, {
        ...(mergedHooks ? { hooks: mergedHooks } : {}),
        ...(this.opts.resolveMcpServers ? { resolveMcpServers: this.opts.resolveMcpServers } : {}),
        ...(this.opts.allowPrivateMcpNetwork !== undefined
          ? { allowPrivateMcpNetwork: this.opts.allowPrivateMcpNetwork }
          : {}),
        ...(this.opts.appGateway ? { appGateway: this.opts.appGateway } : {}),
        ...(this.opts.resolveSecretString ? { resolveSecretString: this.opts.resolveSecretString } : {}),
      });
    }

    if (node.config.collection) {
      return new CollectionNodeExecutor(node, {
        ...(effectiveAgentDir ? { agentDir: effectiveAgentDir } : {}),
        ...(this.opts.resolveMountUri ? { resolveMountUri: this.opts.resolveMountUri } : {}),
        ...(this.opts.resolveMountGrants ? { resolveMountGrants: this.opts.resolveMountGrants } : {}),
      });
    }

    if (node.config.appSpecialist) {
      return new AppSpecialistNodeExecutor(node, this.opts.appSpecialists);
    }

    // 按一等节点大类优先分派专用执行器（完全解耦于代码 Agent 与命令行脚本）
    if (nodeClass === "flow_loop") {
      return new FlowLoopExecutor(node);
    }
    if (nodeClass === "work_terminal") {
      return new WorkTerminalExecutor(node);
    }
    if (nodeClass === "work_browser") {
      return new WorkBrowserExecutor(node, {
        ...(effectiveAgentDir ? { agentDir: effectiveAgentDir } : {}),
        runId: ctx.runId,
        ...(this.opts.browserBridge ? { browserBridge: this.opts.browserBridge } : {}),
        ...(this.opts.workBrowserHost ? { hostPort: this.opts.workBrowserHost } : {}),
        ...(this.opts.workBrowserAppBridge ? { appBridgeRuntime: this.opts.workBrowserAppBridge } : {}),
        ...(this.opts.resolveMountGrants ? { resolveMountGrants: this.opts.resolveMountGrants } : {}),
      });
    }
    if (nodeClass === "bundle_ops") {
      return new BundleOpsNodeExecutor(node);
    }
    if (nodeClass === "knowledge") {
      return new KnowledgeNodeExecutor(node, {
        ...(effectiveAgentDir ? { agentDir: effectiveAgentDir } : {}),
        branchId: ctx.branchId,
        ...(this.opts.resolveMountUri ? { resolveMountUri: this.opts.resolveMountUri } : {}),
        ...(this.opts.resolveMountGrants ? { resolveMountGrants: this.opts.resolveMountGrants } : {}),
        ...(this.opts.knowledgeLibrary ? { knowledgeLibrary: this.opts.knowledgeLibrary } : {}),
        ...(this.opts.vault ? { vault: this.opts.vault } : {}),
      });
    }
    if (node.config.videoCompose) {
      return new VideoComposeExecutor(node, {
        workspaceDir: ctx.workspaceDir,
        ...(effectiveAgentDir ? { agentDir: effectiveAgentDir } : {}),
        ...(this.opts.resolveMountUri ? { resolveMountUri: this.opts.resolveMountUri } : {}),
        ...(this.opts.resolveMountGrants ? { resolveMountGrants: this.opts.resolveMountGrants } : {}),
      });
    }
    if (nodeClass === "media_image" || nodeClass === "media_video") {
      return new MediaGenNodeExecutor(node, {
        ...(effectiveAgentDir ? { agentDir: effectiveAgentDir } : {}),
        ...(this.opts.resolveMountUri ? { resolveMountUri: this.opts.resolveMountUri } : {}),
        ...(this.opts.resolveMountGrants ? { resolveMountGrants: this.opts.resolveMountGrants } : {}),
        ...(this.opts.mediaGenerator ? { mediaGenerator: this.opts.mediaGenerator } : {}),
      });
    }
    if (node.primitive === "judge" && node.config.verifier?.mode === "compare_picker") {
      return new CompareJudgeExecutor(node, ctx);
    }

    switch (node.primitive) {
      case "source":
        if (node.config.source?.mode === "web") {
          return new WebSourceNodeExecutor(node, {
            workspaceDir: ctx.workspaceDir,
            ...(this.opts.browserBridge ? { browserBridge: this.opts.browserBridge } : {}),
          });
        }
        if (node.config.source?.mode === "media" && node.config.source.video?.enabled === true) {
          return new VideoSourceNodeExecutor(node, {
            workspaceDir: ctx.workspaceDir,
            ...(effectiveAgentDir ? { agentDir: effectiveAgentDir } : {}),
            ...(this.opts.resolveMountUri ? { resolveMountUri: this.opts.resolveMountUri } : {}),
            ...(this.opts.resolveMountGrants
              ? { resolveMountGrants: this.opts.resolveMountGrants }
              : {}),
          });
        }
        return new PassthroughExecutor(node.uid);
      case "sink":
        return new PassthroughExecutor(node.uid);
      case "worker":
      case "judge": {
        const runtimeBridges = {
          ...(this.opts.resolveMountUri ? { resolveMountUri: this.opts.resolveMountUri } : {}),
          ...(this.opts.resolveMountGrants ? { resolveMountGrants: this.opts.resolveMountGrants } : {}),
          ...(this.opts.resolveMcpServers ? { resolveMcpServers: this.opts.resolveMcpServers } : {}),
          ...(this.opts.resolveCliToolKits ? { resolveCliToolKits: this.opts.resolveCliToolKits } : {}),
          ...(this.opts.allowPrivateMcpNetwork !== undefined
            ? { allowPrivateMcpNetwork: this.opts.allowPrivateMcpNetwork }
            : {}),
          ...(this.opts.browserBridge ? { browserBridge: this.opts.browserBridge } : {}),
          ...(this.opts.desktopBridge ? { desktopBridge: this.opts.desktopBridge } : {}),
          ...(this.opts.getToolMetadataOverrides
            ? { getToolMetadataOverrides: this.opts.getToolMetadataOverrides }
            : {}),
          ...(this.opts.getDesktopSettings ? { getDesktopSettings: this.opts.getDesktopSettings } : {}),
          ...(this.opts.knowledgeLibrary ? { knowledgeLibrary: this.opts.knowledgeLibrary } : {}),
          ...(this.opts.vault ? { vault: this.opts.vault } : {}),
          ...(this.opts.appGateway ? { appGateway: this.opts.appGateway } : {}),
          ...(this.opts.appSpecialists ? { appSpecialists: this.opts.appSpecialists } : {}),
          ...(this.opts.governanceTurn ? { governanceTurn: this.opts.governanceTurn } : {}),
        };
        const buildPiExecutor = (): NodeExecutorV2 => {
          if (this.opts.sessionFactory) {
            const availability = this.opts.modelService?.getAvailabilityService();
            return new PiNodeExecutorV2({
              node,
              ctx,
              ...(this.opts.agentDir ? { agentDir: this.opts.agentDir } : {}),
              ...(availability ? { availability } : {}),
              ...(mergedHooks ? { hooks: mergedHooks } : {}),
              sessionFactory: this.opts.sessionFactory,
              ...(this.opts.runBudget ? { runBudget: this.opts.runBudget } : {}),
              ...runtimeBridges,
            });
          }
          if (this.opts.modelService) {
            const resolved = this.opts.modelService.resolveModelForNode(node.config, "node");
            if (!resolved.ok) {
              throw new ModelNotConfiguredError([
                { nodeUid: node.uid, label: node.config.label ?? node.uid, reason: resolved.reason },
              ]);
            }
            const credentialFingerprint = this.opts.modelService.getCredentialFingerprint(resolved.providerId);
            return new PiNodeExecutorV2({
              node,
              ctx,
              agentDir: this.opts.modelService.agentDir,
              modelRuntime: this.opts.modelService.getRuntime(),
              model: resolved.model,
              availability: this.opts.modelService.getAvailabilityService(),
              ...(credentialFingerprint ? { credentialFingerprint } : {}),
              ...(mergedHooks ? { hooks: mergedHooks } : {}),
              ...(this.opts.runBudget ? { runBudget: this.opts.runBudget } : {}),
              ...runtimeBridges,
            });
          }
          if (!this.opts.agentDir || !this.opts.model) {
            throw new Error(`PiNodeExecutorV2 需要 modelService 或 agentDir + model（节点 ${node.uid}）`);
          }
          return new PiNodeExecutorV2({
            node,
            ctx,
            ...(this.opts.agentDir ? { agentDir: this.opts.agentDir } : {}),
            ...(this.opts.modelRuntime ? { modelRuntime: this.opts.modelRuntime } : {}),
            ...(this.opts.model ? { model: this.opts.model } : {}),
            ...(mergedHooks ? { hooks: mergedHooks } : {}),
            ...(this.opts.sessionFactory ? { sessionFactory: this.opts.sessionFactory } : {}),
            ...(this.opts.runBudget ? { runBudget: this.opts.runBudget } : {}),
            ...runtimeBridges,
          });
        };
        if (node.primitive === "judge" && node.config.decisionGate?.enabled && this.opts.decisionService) {
          return new DecisionGateExecutor(node, {
            decisionService: this.opts.decisionService,
            createFallbackExecutor: buildPiExecutor,
          });
        }
        return buildPiExecutor();
      }
      case "script": {
        const scriptCfg = node.config.script;
        if (!scriptCfg) {
          throw new Error(`script 节点 ${node.uid} 缺少 config.script`);
        }
        // W23-2 (P1-S4)：仅 command 运行时（或未指定运行时且无内联代码/系统算子）才强制要求非空 command。
        const runtime = scriptCfg.runtime;
        const needsCommand =
          runtime === "command" ||
          (runtime === undefined && !scriptCfg.code && !scriptCfg.systemOp);
        if (needsCommand && (typeof scriptCfg.command !== "string" || scriptCfg.command.trim() === "")) {
          throw new Error(`script 节点 ${node.uid} 缺少 config.script.command`);
        }
        return new ScriptNodeExecutor(node, {
          runId: ctx.runId,
          branchId: ctx.branchId,
          ...(effectiveAgentDir ? { agentDir: effectiveAgentDir } : {}),
          ...(this.opts.resolveMountUri ? { resolveMountUri: this.opts.resolveMountUri } : {}),
          ...(this.opts.resolveMountGrants ? { resolveMountGrants: this.opts.resolveMountGrants } : {}),
        });
      }
      case "gate":
        return new GateNodeExecutor(node, ctx);
      case "subgraph": {
        const sub = node.config.subgraph;
        const isInlineChamber = sub?.mode === "chamber" && Boolean(sub.inlineGraph);
        if (!sub || (!isInlineChamber && !sub.targetGraphId)) {
          throw new Error(`subgraph 节点 ${node.uid} 缺少 config.subgraph.targetGraphId`);
        }
        if (!this.opts.runSubgraph) {
          throw new Error(`subgraph 节点 ${node.uid} 未注入 runSubgraph 回调`);
        }
        return new SubgraphNodeExecutor(node, ctx, {
          runSubgraph: this.opts.runSubgraph,
          ...(this.opts.subgraphDepth !== undefined ? { depth: this.opts.subgraphDepth } : {}),
          ...(this.opts.subgraphMaxDepth !== undefined ? { maxDepth: this.opts.subgraphMaxDepth } : {}),
        });
      }
      default: {
        const exhaustive: never = node.primitive;
        throw new Error(`未知 primitive：${String(exhaustive)}`);
      }
    }
  }
}
