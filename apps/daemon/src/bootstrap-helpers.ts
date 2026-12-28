/**
 * createCalciteDaemon 装配辅助模块（AG-06 拆分）。
 *
 * 收敛工作浏览器桥接、治理/助手模型费率与配额解析、RPC 扩展路由分发中间件与构建戳解析，
 * 保持 `bootstrap.ts` 为薄装配核，100% 保留原有行为。
 */
import { createAssistantVaultRpcHandlers } from "./assistant-ports.ts";
import type { DaemonEventHub } from "./event-hub.ts";
import { createGovernanceOpsHandlers } from "./governance/host/rpc-ops-handlers.ts";
import { quoteOfResolved, resolveNodeConfigForTurn } from "./governance/model-rate.ts";
import type { GovernanceRuntimeDeps } from "./governance-runtime.ts";
import type { DaemonRunController } from "./run-controller.ts";
import type { SystemCapabilitiesService } from "./system-capabilities.ts";
import type {
  AssistantMemoryStore,
  AssistantSecretVaultStore,
  AssistantService,
} from "@calcite/copilot";
import type { GraphPackageStore } from "@calcite/graph";
import type {
  CalciteModelService,
  WorkBrowserAppBridgeRuntime,
} from "@calcite/node-agent";
import type { PrefabRegistry } from "@calcite/prefab";
import {
  collectSafetyIssues,
  mapDomainError,
  validateParams,
  type RpcRouterV2,
  type RpcV2ParamSchema,
} from "@calcite/rpc";

export function createWorkBrowserAppBridgeRuntime(
  hub: DaemonEventHub,
  getController: () => DaemonRunController | undefined,
): WorkBrowserAppBridgeRuntime {
  return {
    subscribeRunStream: (runId, listener) =>
      hub.subscribeRun(runId, 0, () => [], (ev) => {
        const rawData = (ev.data ?? {}) as Record<string, unknown>;
        if (ev.type === "node_stream_delta") {
          listener({
            event: "node_delta",
            data: {
              ...rawData,
              ...(ev.nodeId ? { nodeUid: ev.nodeId } : {}),
              timestamp: ev.timestamp,
            },
          });
          return;
        }
        if (
          ev.type === "node_started" ||
          ev.type === "node_completed" ||
          ev.type === "node_failed" ||
          ev.type === "node_skipped" ||
          ev.type === "node_signal" ||
          ev.type === "node_sustained" ||
          ev.type === "run_sustained_idle" ||
          ev.type === "tool_call_started" ||
          ev.type === "tool_call_finished" ||
          ev.type === "blackboard_written" ||
          ev.type === "run_ended"
        ) {
          listener({
            event: ev.type,
            id: ev.seq,
            data: {
              ...rawData,
              ...(ev.nodeId ? { nodeUid: ev.nodeId } : {}),
              timestamp: ev.timestamp,
            },
          });
        }
      }),
    readNodeOutput: (runId, nodeUid) => getController()?.readLatestNodeOutput(runId, nodeUid),
  };
}

export function resolveCopilotQuote(
  modelService: CalciteModelService | undefined,
  sessionBudgetEnabled: boolean,
): { rates: { input: number; output: number }; maxOutputTokens: number } | undefined {
  if (!sessionBudgetEnabled || !modelService) return undefined;
  const resolved = modelService.resolveModelForNode({}, "copilot");
  if (!resolved.ok) return undefined;
  const model = resolved.model as { cost?: { input?: number; output?: number }; maxTokens?: number };
  return {
    rates: {
      input: Math.max(0, Number.isFinite(model.cost?.input) ? model.cost!.input! : 0),
      output: Math.max(0, Number.isFinite(model.cost?.output) ? model.cost!.output! : 0),
    },
    maxOutputTokens: Math.max(
      1,
      Math.min(16_384, Number.isSafeInteger(model.maxTokens) ? model.maxTokens! : 4_096),
    ),
  };
}

export function resolveQuotaContextForModel(
  modelService: CalciteModelService | undefined,
  cfg: { provider?: string; model?: string },
  role: "node" | "copilot",
): { providerId: string; modelId: string; credentialFingerprint?: string } | undefined {
  if (!modelService) return undefined;
  try {
    const resolved = modelService.resolveModelForNode(cfg, role);
    if (!resolved.ok) return undefined;
    const credentialFingerprint = modelService.getCredentialFingerprint(resolved.providerId);
    return {
      providerId: resolved.providerId,
      modelId: resolved.modelId,
      ...(credentialFingerprint ? { credentialFingerprint } : {}),
    };
  } catch {
    return undefined;
  }
}

export function createGovernanceQuotaContextResolver(params: {
  modelService?: CalciteModelService;
  assistantService: AssistantService;
  packageStore: GraphPackageStore;
  prefabs: PrefabRegistry;
}): NonNullable<GovernanceRuntimeDeps["resolveQuotaContext"]> {
  const { modelService, assistantService, packageStore, prefabs } = params;
  return ({ actor }) => {
    if (!modelService) return undefined;
    if (actor.kind === "assistant") {
      const override = assistantService.threadModelOverride(actor.threadId);
      return resolveQuotaContextForModel(modelService, override ?? {}, "copilot");
    }
    const topology = packageStore.loadTopology(actor.rootGraphId);
    if (!topology) return undefined;
    const resolution = resolveNodeConfigForTurn(topology, actor.nodeUid, prefabs);
    if (!resolution.ok) return undefined;
    const rawSel = (resolution.instance.overrides as Record<string, unknown> | undefined)?.selectionSource
      ?? (resolution.instance.overrides as Record<string, unknown> | undefined)?.modelSelectionSource;
    const resolved = modelService.resolveModelForGovernanceRole({
      role: "commander",
      explicit: resolution.config,
      selectionSource: (rawSel === "user_explicit" || rawSel === "prefab_default" || rawSel === "auto_filled" || rawSel === "unknown")
        ? rawSel
        : "unknown",
    });
    if (!resolved.ok) return resolveQuotaContextForModel(modelService, resolution.config, "node");
    const credentialFingerprint = modelService.getCredentialFingerprint(resolved.providerId);
    return {
      providerId: resolved.providerId,
      modelId: resolved.modelId,
      ...(credentialFingerprint ? { credentialFingerprint } : {}),
    };
  };
}

export function createGovernanceModelRatesResolver(params: {
  modelService?: CalciteModelService;
  packageStore: GraphPackageStore;
  prefabs: PrefabRegistry;
}): NonNullable<GovernanceRuntimeDeps["modelRates"]> {
  const { modelService, packageStore, prefabs } = params;
  return ({ actor }) => {
    if (!modelService) return undefined;
    try {
      if (actor.kind === "assistant") {
        const resolved = modelService.resolveModelForNode({}, "copilot");
        return resolved.ok ? quoteOfResolved(resolved) : { reason: `助手模型不可用：${resolved.reason}` };
      }
      const topology = packageStore.loadTopology(actor.rootGraphId);
      if (!topology) return { reason: "工作图不存在，无法核定模型费率" };
      const resolution = resolveNodeConfigForTurn(topology, actor.nodeUid, prefabs);
      if (!resolution.ok) return { reason: resolution.reason };
      const rawSel = (resolution.instance.overrides as Record<string, unknown> | undefined)?.selectionSource
        ?? (resolution.instance.overrides as Record<string, unknown> | undefined)?.modelSelectionSource;
      const resolved = modelService.resolveModelForGovernanceRole({
        role: "commander",
        explicit: resolution.config,
        selectionSource: (rawSel === "user_explicit" || rawSel === "prefab_default" || rawSel === "auto_filled" || rawSel === "unknown")
          ? rawSel
          : "unknown",
      });
      return resolved.ok ? quoteOfResolved(resolved) : { reason: `节点模型不可用：${resolved.reason}` };
    } catch (err) {
      return { reason: "无法核定模型费率：" + (err instanceof Error ? err.message : String(err)) };
    }
  };
}

export function attachDaemonRouterDispatchMiddleware(params: {
  router: RpcRouterV2;
  governancePort: Parameters<typeof createGovernanceOpsHandlers>[0];
  assistantSecretVault: AssistantSecretVaultStore;
  assistantMemoryVault: AssistantMemoryStore;
  capabilitiesService: SystemCapabilitiesService;
  resolvedBuildStamp: Record<string, unknown>;
}): void {
  const {
    router,
    governancePort,
    assistantSecretVault,
    assistantMemoryVault,
    capabilitiesService,
    resolvedBuildStamp,
  } = params;
  const governanceOpsHandlers: Record<string, { schema: RpcV2ParamSchema; run: (p: unknown) => Promise<unknown> }> = {
    ...createGovernanceOpsHandlers(governancePort),
    ...createAssistantVaultRpcHandlers(assistantSecretVault, assistantMemoryVault),
  };
  const rawDispatch = router.dispatch.bind(router);
  router.dispatch = async (req) => {
    const govOp = Object.hasOwn(governanceOpsHandlers, req.method) ? governanceOpsHandlers[req.method] : undefined;
    if (govOp) {
      const issues = validateParams(govOp.schema, req.params);
      if (issues.length > 0) {
        return {
          jsonrpc: "2.0",
          id: req.id,
          error: {
            code: -32602,
            message: "参数校验失败",
            httpStatus: 400,
            data: { domainCode: "INVALID_PARAMS", issues },
          },
        };
      }
      const safety = collectSafetyIssues(req.params, req.method);
      if (safety.length > 0) {
        return {
          jsonrpc: "2.0",
          id: req.id,
          error: {
            code: -32602,
            message: "参数安全校验失败",
            httpStatus: 400,
            data: { domainCode: "INVALID_PARAMS", issues: safety },
          },
        };
      }
      try {
        return { jsonrpc: "2.0", id: req.id, result: await govOp.run(req.params) };
      } catch (err) {
        return { jsonrpc: "2.0", id: req.id, error: mapDomainError(err) };
      }
    }
    const res = await rawDispatch(req);
    if (req.method === "system.info" && "result" in res && res.result && typeof res.result === "object") {
      const capSummary = capabilitiesService.getCachedSummary();
      return {
        ...res,
        result: {
          ...(res.result as Record<string, unknown>),
          buildStamp: resolvedBuildStamp,
          ...(capSummary ? { capabilitiesSummary: capSummary } : {}),
        },
      };
    }
    return res;
  };
}

export function resolveDaemonBuildStamp(explicit?: Record<string, unknown>): Record<string, unknown> {
  if (explicit !== undefined) return explicit;
  const raw = process.env.CALCITE_BUILD_STAMP;
  if (typeof raw === "string" && raw.trim().length > 0) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return { mode: "raw", raw };
    }
  }
  return { mode: "source" };
}
