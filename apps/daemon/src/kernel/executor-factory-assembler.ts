/**
 * @calcite/daemon · U01 宿主内核 —— 节点执行器工厂与 Copilot Runner 装配器。
 */
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
  assertSafeRelativePath,
  resolveWithin,
  type BrowserBridge,
  type CompiledNodePlan,
  type DesktopBridge,
  type ExecutorCreateContextV2,
  type ExecutorFactoryV2,
  type NodeHooksV2,
  type NodeRequestV2,
  type RuntimeEvent,
} from "@calcite/contract";
import {
  PiSessionRunner,
  inspectModelVisionCapability,
  normalizeCopilotThinkingLevel,
  type AssistantService,
  type SessionRunner,
} from "@calcite/copilot";
import {
  CalcitePluginRegistry,
  DefaultExecutorFactoryV2,
  type AppSpecialistRuntime,
  type CalciteDecisionService,
  type CalciteModelService,
  type ControlledAppGateway,
  type GlobalKnowledgeLibrary,
  type GlobalVaultStore,
  type MediaGeneratorFn,
  type PiSessionFactory,
  type SubgraphInvokeRequest,
  type SubgraphInvokeResult,
  type WorkBrowserAppBridgeRuntime,
  type WorkBrowserHostPort,
} from "@calcite/node-agent";
import { AssistantNodeExecutor } from "../assistant-node-executor.ts";
import type { DaemonEventHub } from "../event-hub.ts";
import type { GovernanceRuntime, GovernanceStreamEvent } from "../governance-runtime.ts";
import { getManagedRunContext } from "../modules/runs/managed-run-bridge.ts";
import type { MountRegistry } from "../mount-registry.ts";
import type { ToolsMcpRegistry } from "../tools-mcp-registry.ts";

export interface McpDescriptor {
  id: string;
  name: string;
  transport: "stdio" | "http" | "sse" | "builtin";
  builtinKind?: "web_search";
  webSearch?: import("@calcite/contract").WebSearchMcpConfig;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
}

export function mapEnabledMcpServers(toolsRegistry: ToolsMcpRegistry): McpDescriptor[] {
  return toolsRegistry.getEnabledServers().map((s) => ({
    id: s.id,
    name: s.name,
    transport: s.transport,
    ...(s.builtinKind !== undefined ? { builtinKind: s.builtinKind } : {}),
    ...(s.webSearch !== undefined ? { webSearch: s.webSearch } : {}),
    ...(s.command !== undefined ? { command: s.command } : {}),
    ...(s.args !== undefined ? { args: s.args } : {}),
    ...(s.env !== undefined ? { env: s.env } : {}),
    ...(s.url !== undefined ? { url: s.url } : {}),
    ...(s.headers !== undefined ? { headers: s.headers } : {}),
    enabled: s.enabled,
  }));
}

export function resolveMountUriForRegistry(
  mounts: MountRegistry,
  uri: string,
  mode?: "read" | "write",
): string | undefined {
  try {
    return mode === "write"
      ? mounts.resolveUri(uri, "write", { allowNonExistent: true }).realPath
      : mounts.resolveUri(uri, "read").realPath;
  } catch {
    return undefined;
  }
}

export function resolveMountGrantsForRegistry(
  mounts: MountRegistry,
  grants:
    | readonly (string | { alias: string; access?: "readonly" | "readwrite"; subpaths?: string[] })[]
    | undefined,
): Array<{ alias: string; rootDir: string; access: "readonly" | "readwrite" }> {
  if (!grants || grants.length === 0) return [];
  const enabledByAlias = new Map(
    mounts
      .list()
      .mounts.filter((m) => m.enabled)
      .map((m) => [m.alias, m]),
  );
  const out: Array<{ alias: string; rootDir: string; access: "readonly" | "readwrite" }> = [];
  for (const g of grants) {
    const alias = typeof g === "string" ? g : g.alias;
    const requestedAccess = typeof g === "string" ? undefined : g.access;
    const subpaths = typeof g === "string" ? undefined : g.subpaths;
    const m = enabledByAlias.get(alias);
    if (!m) continue;
    const access: "readonly" | "readwrite" =
      m.access === "readonly" || requestedAccess === "readonly" ? "readonly" : "readwrite";
    if (Array.isArray(subpaths) && subpaths.length > 0) {
      let rootReal: string;
      try {
        rootReal = realpathSync(m.path);
      } catch {
        continue;
      }
      for (const rawSub of subpaths) {
        if (typeof rawSub !== "string") continue;
        const trimmed = rawSub.trim();
        if (
          !trimmed ||
          trimmed.startsWith("/") ||
          trimmed.startsWith("\\") ||
          trimmed.includes("\0") ||
          trimmed.includes(":")
        ) {
          continue;
        }
        const normSub = trimmed.replace(/\\/g, "/").replace(/\/+$/g, "");
        if (!normSub) continue;
        try {
          assertSafeRelativePath(normSub, "subpath");
          const candidate = resolve(rootReal, normSub);
          resolveWithin(rootReal, candidate);
          let ancestor = candidate;
          let danglingSymlink = false;
          while (!existsSync(ancestor)) {
            try {
              if (lstatSync(ancestor).isSymbolicLink()) {
                danglingSymlink = true;
                break;
              }
            } catch {
              /* ENOENT */
            }
            const parent = dirname(ancestor);
            if (parent === ancestor) break;
            ancestor = parent;
          }
          if (danglingSymlink) continue;
          const ancestorReal = realpathSync(ancestor);
          if (ancestorReal !== rootReal) {
            resolveWithin(rootReal, ancestorReal);
          }
          const tail = relative(ancestor, candidate);
          const scopedPath = tail ? join(ancestorReal, tail) : ancestorReal;
          if (scopedPath !== rootReal) {
            resolveWithin(rootReal, scopedPath);
          }
          out.push({ alias: `${m.alias}/${normSub}`, rootDir: scopedPath, access });
        } catch {
          /* 越界/非法子路径直接丢弃，绝不回退放开整个挂载根 */
        }
      }
      continue;
    }
    out.push({ alias: m.alias, rootDir: m.path, access });
  }
  return out;
}

const streamHookHubRegistry = new WeakMap<(ctx: ExecutorCreateContextV2) => NodeHooksV2, DaemonEventHub>();

/** SW-2：构造向图 SSE 通道发布的瞬时治理事件转发器（seq: 0 + ephemeral: true，绝不落盘）。 */
export function createGraphGovernanceStreamForwarder(
  hub: DaemonEventHub,
): (event: GovernanceStreamEvent) => void {
  return (event) => {
    hub.publishGraphEvent(event.data.rootGraphId, {
      seq: 0,
      type: event.type,
      timestamp: event.data.at,
      data: event.data as unknown as Record<string, unknown>,
      ephemeral: true,
    } as unknown as RuntimeEvent);
  };
}

export function createWorkspaceStreamHooks(
  hub: DaemonEventHub,
  _modelService: CalciteModelService | undefined,
): ((ctx: ExecutorCreateContextV2) => NodeHooksV2) | undefined {
  // 即使无 modelService（如 0-LLM ToolNode / MCP 图或 piSessionFactory 测试），
  // 仍统一挂载 hub 流式与工具起止钩子，让工作台运行室与 App Bridge SSE 实时收到 tool_call_started/finished。
  const hooksFactory = (ctx: ExecutorCreateContextV2): NodeHooksV2 => {
    // SW-2：治理指挥官私有 runId ("run-gov-*") 无独立运行订阅者，其流式增量与工具起止由
    // GovernanceRuntime 经图 SSE 通道转发（governance_turn_* / governance_tool_call），此处不再空投死通道。
    if (ctx.runId.startsWith("run-gov-")) {
      return { ...(ctx.hooks ?? {}) };
    }
    let lastManagedDeltaAt = 0;
    let pendingManagedDelta = "";
    const flushManagedDelta = (nodeUid: string, force = false): void => {
      const managed = getManagedRunContext(ctx.runId);
      if (!managed || !pendingManagedDelta) return;
      const nowMs = Date.now();
      if (!force && nowMs - lastManagedDeltaAt < 500 && pendingManagedDelta.length < 120) return;
      const chunk = pendingManagedDelta;
      pendingManagedDelta = "";
      lastManagedDeltaAt = nowMs;
      hub.publishGraphEvent(managed.graphId, {
        seq: 0,
        type: "governance_turn_delta",
        timestamp: nowMs,
        data: {
          rootGraphId: managed.graphId,
          orderId: managed.orderId,
          actor: nodeUid,
          delta: chunk,
          channel: "text",
          at: nowMs,
        },
        ephemeral: true,
      } as unknown as RuntimeEvent);
    };
    return {
      ...(ctx.hooks ?? {}),
      onStreamDelta: (p) => {
        hub.publishEphemeral(ctx.runId, {
          type: "node_stream_delta",
          nodeId: p.nodeUid,
          timestamp: Date.now(),
          data: {
            nodeUid: p.nodeUid,
            entry: p.entry,
            channel: p.channel,
            delta: p.delta,
            elapsedMs: p.elapsedMs,
          },
        });
        if (p.channel !== "thinking" && p.delta) {
          pendingManagedDelta += p.delta;
          flushManagedDelta(p.nodeUid);
        }
      },
      onToolStart: (p) => {
        hub.publishEphemeral(ctx.runId, {
          type: "tool_call_started",
          nodeId: p.nodeUid,
          timestamp: Date.now(),
          data: p,
        });
        const managed = getManagedRunContext(ctx.runId);
        if (managed) {
          flushManagedDelta(p.nodeUid, true);
          const nowMs = Date.now();
          hub.publishGraphEvent(managed.graphId, {
            seq: 0,
            type: "governance_tool_call",
            timestamp: nowMs,
            data: {
              rootGraphId: managed.graphId,
              orderId: managed.orderId,
              actor: p.nodeUid,
              phase: "start",
              toolName: p.toolName,
              argsSummary: p.argsSummary,
              at: nowMs,
            },
            ephemeral: true,
          } as unknown as RuntimeEvent);
        }
      },
      onToolFinish: (p) => {
        hub.publishEphemeral(ctx.runId, {
          type: "tool_call_finished",
          nodeId: p.nodeUid,
          timestamp: Date.now(),
          data: p,
        });
        const managed = getManagedRunContext(ctx.runId);
        if (managed) {
          const nowMs = Date.now();
          hub.publishGraphEvent(managed.graphId, {
            seq: 0,
            type: "governance_tool_call",
            timestamp: nowMs,
            data: {
              rootGraphId: managed.graphId,
              orderId: managed.orderId,
              actor: p.nodeUid,
              phase: "end",
              toolName: p.toolName,
              ok: !p.isError,
              durationMs: p.durationMs,
              at: nowMs,
            },
            ephemeral: true,
          } as unknown as RuntimeEvent);
        }
      },
    };
  };
  streamHookHubRegistry.set(hooksFactory, hub);
  return hooksFactory;
}

export interface CreateExecutorFactoriesInput {
  effectiveAgentDir: string;
  modelService: CalciteModelService | undefined;
  modelServiceDisabledExplicitly: boolean;
  mediaGenerator: MediaGeneratorFn | undefined;
  piSessionFactory: PiSessionFactory | undefined;
  injectedExecutorFactory: ExecutorFactoryV2 | undefined;
  streamHooks: ((ctx: ExecutorCreateContextV2) => NodeHooksV2) | undefined;
  mounts: MountRegistry;
  toolsRegistry: ToolsMcpRegistry;
  allowPrivateMcpNetwork: boolean;
  browserBridge: BrowserBridge | undefined;
  workBrowserHost?: WorkBrowserHostPort | undefined;
  workBrowserAppBridge?: WorkBrowserAppBridgeRuntime | undefined;
  desktopDriver: DesktopBridge;
  knowledgeLibrary: GlobalKnowledgeLibrary;
  vault: GlobalVaultStore;
  appGateway: ControlledAppGateway;
  appSpecialists: AppSpecialistRuntime;
  decisionService: CalciteDecisionService;
  /** Route B / 外置 CLI：插件注册表（校验信任白名单与自定义 CLI 路径覆写）。 */
  pluginRegistry?: CalcitePluginRegistry;
  /** Route B / 外置 CLI & 0-LLM MCP：宿主运行期 `secret://<id>` 安全解析器。 */
  resolveSecretString?: (raw: string) => string;
  getSubgraphRunner: () => ((req: SubgraphInvokeRequest) => Promise<SubgraphInvokeResult>) | undefined;
  getAssistantService: () => AssistantService | undefined;
  getGovernanceRuntime: () => GovernanceRuntime | undefined;
}

export function createExecutorFactories(input: CreateExecutorFactoriesInput): {
  executorFactory: ExecutorFactoryV2;
  executorFactoryWithDepth: (subgraphDepth: number) => ExecutorFactoryV2;
  resolveMountUri: (uri: string, mode?: "read" | "write") => string | undefined;
} {
  const resolveMountUri = (uri: string, mode?: "read" | "write") =>
    resolveMountUriForRegistry(input.mounts, uri, mode);
  const resolveMountGrants = (
    grants:
      | readonly (string | { alias: string; access?: "readonly" | "readwrite"; subpaths?: string[] })[]
      | undefined,
  ) => resolveMountGrantsForRegistry(input.mounts, grants);
  const resolveMcpServers = (serverIds: readonly string[] | undefined): McpDescriptor[] => {
    if (!serverIds || serverIds.length === 0) return [];
    const wanted = new Set(serverIds);
    return mapEnabledMcpServers(input.toolsRegistry).filter((s) => wanted.has(s.id));
  };
  const resolveCliToolKits = (kitIds: readonly string[] | undefined) => {
    if (!kitIds || kitIds.length === 0) return [];
    const wanted = new Set(kitIds);
    return input.toolsRegistry.getEnabledCliKits().filter((k) => wanted.has(k.id));
  };

  const registeredHub = input.streamHooks ? streamHookHubRegistry.get(input.streamHooks) : undefined;
  const graphStreamForwarder = registeredHub ? createGraphGovernanceStreamForwarder(registeredHub) : undefined;
  const bindGovernanceStream = (): GovernanceRuntime | undefined => {
    const runtime = input.getGovernanceRuntime();
    if (runtime && graphStreamForwarder) {
      runtime.setStreamForwarder(graphStreamForwarder);
    }
    return runtime;
  };

  const executorFactoryOpts = {
    agentDir: input.effectiveAgentDir,
    ...(input.modelService ? { modelService: input.modelService } : {}),
    ...(input.mediaGenerator ? { mediaGenerator: input.mediaGenerator } : {}),
    ...(input.piSessionFactory ? { sessionFactory: input.piSessionFactory } : {}),
    runSubgraph: (req: SubgraphInvokeRequest) => {
      const runner = input.getSubgraphRunner();
      if (!runner) throw new Error("subgraph runner 尚未就绪");
      return runner(req);
    },
    ...(input.streamHooks ? { streamHooks: input.streamHooks } : {}),
    governanceTurn: (turnInput: {
      node: CompiledNodePlan;
      ctx: ExecutorCreateContextV2;
      request: NodeRequestV2;
    }) => bindGovernanceStream()?.governanceTurn(turnInput),
    createOverride: (node: Parameters<ExecutorFactoryV2["create"]>[0], ctx: ExecutorCreateContextV2) => {
      const assistantService = input.getAssistantService();
      const usesAssistant =
        node.config.authority?.role === "assistant" || Boolean(node.config.assistantProxy);
      if (!usesAssistant || !assistantService) return undefined;
      return new AssistantNodeExecutor(node, ctx, assistantService);
    },
    resolveMountUri,
    resolveMountGrants,
    resolveMcpServers,
    resolveCliToolKits,
    allowPrivateMcpNetwork: input.allowPrivateMcpNetwork,
    ...(input.browserBridge ? { browserBridge: input.browserBridge } : {}),
    ...(input.workBrowserHost ? { workBrowserHost: input.workBrowserHost } : {}),
    ...(input.workBrowserAppBridge ? { workBrowserAppBridge: input.workBrowserAppBridge } : {}),
    desktopBridge: input.desktopDriver,
    getToolMetadataOverrides: () => input.toolsRegistry.getToolMetadataOverrides(),
    getDesktopSettings: () => input.toolsRegistry.getDesktopSettings(),
    knowledgeLibrary: input.knowledgeLibrary,
    vault: input.vault,
    appGateway: input.appGateway,
    appSpecialists: input.appSpecialists,
    ...(input.pluginRegistry ? { pluginRegistry: input.pluginRegistry } : {}),
    ...(input.resolveSecretString ? { resolveSecretString: input.resolveSecretString } : {}),
    ...(!input.piSessionFactory && !input.modelServiceDisabledExplicitly
      ? { decisionService: input.decisionService }
      : {}),
  };

  const baseExecutorFactory: ExecutorFactoryV2 =
    input.injectedExecutorFactory ?? new DefaultExecutorFactoryV2(executorFactoryOpts);
  const wrapWithGovernanceStream = (inner: ExecutorFactoryV2): ExecutorFactoryV2 => {
    const wrapped: ExecutorFactoryV2 & {
      withRunBudget?: (budget: unknown) => ExecutorFactoryV2;
    } = {
      create: (node, ctx) => {
        bindGovernanceStream();
        return inner.create(node, ctx);
      },
    };
    const attach = (inner as ExecutorFactoryV2 & {
      withRunBudget?: (budget: unknown) => ExecutorFactoryV2;
    }).withRunBudget;
    if (typeof attach === "function") {
      wrapped.withRunBudget = (budget) => wrapWithGovernanceStream(attach.call(inner, budget));
    }
    return wrapped;
  };
  const executorFactory: ExecutorFactoryV2 = graphStreamForwarder
    ? wrapWithGovernanceStream(baseExecutorFactory)
    : baseExecutorFactory;

  const executorFactoryWithDepth = (subgraphDepth: number): ExecutorFactoryV2 => {
    const childOpts = { ...executorFactoryOpts, subgraphDepth };
    const defaultChildFactory = new DefaultExecutorFactoryV2(childOpts);
    if (!input.injectedExecutorFactory) return defaultChildFactory;
    const injected = input.injectedExecutorFactory;
    return {
      create: (node, ctx) =>
        node.primitive === "subgraph"
          ? defaultChildFactory.create(node, ctx)
          : injected.create(node, ctx),
    };
  };

  return { executorFactory, executorFactoryWithDepth, resolveMountUri };
}

export function createCopilotRunnerWithModelOverride(params: {
  workspaceDir: string;
  modelService: CalciteModelService | undefined;
  injectedRunner: SessionRunner | undefined;
}): SessionRunner {
  const baseCopilotRunner: SessionRunner = params.injectedRunner ?? new PiSessionRunner({
    cwd: params.workspaceDir,
    ...(params.modelService ? { modelService: params.modelService } : {}),
  });
  if (params.injectedRunner || !params.modelService) {
    return baseCopilotRunner;
  }
  const modelService = params.modelService;
  return {
    resolveModelCapability: (override) => {
      const resolved = modelService.resolveModelForNode(override ?? {}, "copilot");
      if (!resolved.ok) {
        return { ok: false, supportsImage: false, reason: resolved.reason };
      }
      return inspectModelVisionCapability(resolved.model, {
        providerId: resolved.providerId,
        modelId: resolved.modelId,
      });
    },
    createSession: (deps) => {
      const override = deps.modelOverride;
      const defaultThinking = normalizeCopilotThinkingLevel(modelService.getDefaults().thinkingLevel);
      const effectiveThinking = deps.thinkingLevel ?? defaultThinking;
      const enrichedDeps =
        effectiveThinking !== undefined ? { ...deps, thinkingLevel: effectiveThinking } : deps;
      if (!override || (!override.provider && !override.model)) {
        return baseCopilotRunner.createSession(enrichedDeps);
      }
      const overrideRunner = new PiSessionRunner({
        cwd: params.workspaceDir,
        ...(effectiveThinking !== undefined ? { thinkingLevel: effectiveThinking } : {}),
        modelService: {
          agentDir: modelService.agentDir,
          getRuntime: () => modelService.getRuntime(),
          getDefaults: () => modelService.getDefaults(),
          resolveModelForNode: (cfg, role) =>
            modelService.resolveModelForNode({ ...cfg, ...override }, role),
        },
      });
      return overrideRunner.createSession(enrichedDeps);
    },
  };
}
