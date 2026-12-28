/**
 * DemoDaemon RPC handlers — prefab, graph, blackboard, archive, branch, vcs, run, model, assistant, copilot.
 */
import type { Branch, CopilotProposal, Layout, ModelCatalogItem, NodeConfig, NodeInstance, Prefab, SlotMeta, TestConnectionResult, UpsertCustomProviderInput } from "../../types.ts";
import type { AssistantContextRef, AssistantMessage, DiscoverRemoteModelsResult, LoadedModelsResult } from "../transport.ts";
import { normalizeRemoteBaseUrl } from "../transport.ts";
import { deepMergeConfigField } from "../../lib/prefab-diff.ts";
import { deriveContentFromSelections, type SelectionBundle } from "../../lib/conversation-annotations.ts";
import { DEMO_REMOTE_MODELS, DemoRpcError, badRequest, clone, invalid, isSafePrefabSuffix, notFound, now } from "./demo-constants.ts";
import { edge, layout, node } from "./demo-seed-graphs.ts";
import { draftFieldText, maskApiKey } from "./demo-seed-data.ts";
import type { DemoDaemonState } from "./demo-state.ts";
import { emitGraphEvent, pauseRun, resumeRun, cancelRun, computeRunMetrics, makeEphemeral, projectAsOf } from "./demo-events-run.ts";
import { toolTracesFor, makeRunView, makeEvents, makeChamberTestRun, makeChamberTestEvents } from "./demo-run-builders.ts";
import { markProposalApplied, assistantSummaryOf, createAssistantThread, requireAssistantThread, emitAssistant, startAssistantTurn } from "./demo-assistant-handlers.ts";
import { apply, snapshotGraph, hasDraftChanges, graphRevision, restoreVersion, rememberVersion, requireGraph, slotMetaFor, firstGraphIdOf } from "./demo-workspace-handlers.ts";
import { catalogModels, sortedProviders, upsertCustomProvider, setModelDefaults, isModelLoaded } from "./demo-tools-models-handlers.ts";
import { DEMO_RPC_UNHANDLED } from "./demo-rpc-system.ts";

export async function dispatchDemoRuntimeRpc<T = unknown>(
  d: DemoDaemonState,
  method: string,
  p: Record<string, unknown>,
  graphId: string,
): Promise<unknown> {
  switch (method) {
      case "prefab.list":
        return clone(d.prefabList) as T;
      case "prefab.get": {
        const prefab = d.prefabList.find((x) => x.id === p.prefabId);
        if (!prefab) throw notFound("预制件不存在");
        return clone(prefab) as T;
      }
      case "prefab.preview_apply": {
        const graph = requireGraph(d, graphId);
        return Object.values(graph.nodes)
          .filter((n) => n.prefabId === p.prefabId)
          .map((n) => ({ graphId, nodeUid: n.uid, nodeLabel: n.overrides.label ?? n.uid, overriddenByInstance: Object.keys(n.overrides).length > 0 })) as T;
      }
      case "prefab.apply_from_instance": {
        const index = d.prefabList.findIndex((x) => x.id === p.prefabId);
        if (index < 0) throw notFound("预制件不存在");
        const prefab = d.prefabList[index]!;
        if (prefab.builtin) {
          throw new DemoRpcError(-32022, "内置预制件只读，请先派生 Variant", 422, "PREFAB_ERROR");
        }
        const fields = Array.isArray(p.fields) ? (p.fields as string[]) : undefined;
        const overrides = (p.overrides as Partial<NodeConfig> | undefined) ?? {};
        let defaults = clone(prefab.defaults ?? {}) as Record<string, unknown>;
        if (fields && fields.length > 0) {
          for (const field of fields) {
            const value = (overrides as Record<string, unknown>)[field];
            if (value === undefined) delete defaults[field];
            else defaults[field] = clone(value);
          }
        } else {
          defaults = deepMergeConfigField(defaults, overrides) as Record<string, unknown>;
        }
        const updatedPrefab: Prefab = { ...clone(prefab), version: prefab.version + 1, defaults: defaults as Partial<NodeConfig> };
        d.prefabList[index] = updatedPrefab;

        const appliedFields = fields && fields.length > 0 ? fields : Object.keys(overrides);
        let updatedInstance: Partial<NodeInstance> = { prefabId: updatedPrefab.id };
        let syncedGraphVersion: number | undefined;
        const graphIdParam = typeof p.graphId === "string" ? p.graphId : undefined;
        const nodeUid = typeof p.nodeUid === "string" ? p.nodeUid : undefined;
        if (graphIdParam && nodeUid) {
          const graph = requireGraph(d, graphIdParam);
          if (p.baseVersion !== undefined && Number(p.baseVersion) !== graph.version) {
            throw new DemoRpcError(-32009, "图版本冲突", 409, "GRAPH_VERSION_CONFLICT", {
              baseVersion: Number(p.baseVersion),
              currentVersion: graph.version,
            });
          }
          const node = graph.nodes[nodeUid];
          if (!node) throw notFound("节点不存在");
          for (const field of appliedFields) delete (node.overrides as Record<string, unknown>)[field];
          node.prefabId = updatedPrefab.id;
          node.syncedPrefabVersion = updatedPrefab.version;
          graph.version += 1;
          rememberVersion(d, graphIdParam, graph);
          d.versions.get(graphIdParam)?.unshift({ version: graph.version, timestamp: Date.now(), message: `apply ${updatedPrefab.id} v${updatedPrefab.version}` });
          syncedGraphVersion = graph.version;
          updatedInstance = clone(node);
        }
        return { updatedPrefab: clone(updatedPrefab), updatedInstance, ...(syncedGraphVersion !== undefined ? { syncedGraphVersion } : {}) } as T;
      }
      case "prefab.save_from_instance": {
        const source = d.prefabList.find((x) => x.id === p.prefabId);
        if (!source) throw notFound("预制件不存在");
        const requestedId = typeof p.newPrefabId === "string" ? p.newPrefabId : undefined;
        let id: string;
        if (requestedId) {
          const suffix = requestedId.startsWith("ws:") ? requestedId.slice(3) : "";
          if (!suffix || !isSafePrefabSuffix(suffix)) {
            throw new DemoRpcError(-32602, `newPrefabId 必须以 ws: 开头且后缀合法：${requestedId}`, 400, "INVALID_PARAMS");
          }
          if (d.prefabList.some((x) => x.id === requestedId)) {
            throw new DemoRpcError(-32009, `预制件已存在：${requestedId}`, 409, "ALREADY_EXISTS");
          }
          id = requestedId;
        } else {
          id = `ws:${String(p.name ?? "variant").replace(/[^a-zA-Z0-9_-]+/g, "-").toLowerCase()}-${Date.now().toString(36)}`;
        }
        const asVariant = p.asVariant === true;
        const overrides = (p.overrides as Partial<NodeConfig> | undefined) ?? {};
        const variant: Prefab = {
          ...clone(source),
          id,
          name: String(p.name ?? `${source.name} Variant`),
          description: String(p.description ?? source.description ?? ""),
          builtin: false,
          version: 1,
          defaults: (asVariant
            ? clone(overrides)
            : deepMergeConfigField(source.defaults ?? {}, overrides)) as Partial<NodeConfig>,
        };
        if (asVariant) variant.extendsPrefabId = source.id;
        else delete variant.extendsPrefabId;
        d.prefabList.push(variant);
        return clone(variant) as T;
      }
      case "prefab.revert_instance":
        return { ok: true } as T;
      case "graph.load": {
        const graph = requireGraph(d, graphId);
        return {
          graph: clone(graph),
          layout: clone(d.layouts.get(graphId) ?? { schemaVersion: 1, graphId, nodes: {} }),
          diagnostics: clone(d.diagnostics),
          versions: clone(d.versions.get(graphId) ?? []),
          hasDraftChanges: hasDraftChanges(d, graphId),
          revision: graphRevision(d, graphId, graph),
        } as T;
      }
      case "graph.versions":
        return clone(d.versions.get(graphId) ?? []) as T;
      case "graph.load_layout":
        return clone(d.layouts.get(graphId) ?? { schemaVersion: 1, graphId, nodes: {} }) as T;
      case "graph.save_layout": {
        const incoming = p.layout as Layout | undefined;
        if (!incoming) throw invalid("layout 缺失");
        d.layouts.set(graphId, clone({ ...incoming, graphId }));
        return { ok: true, savedAt: Date.now() } as T;
      }
      case "graph.validate":
        return { ok: d.diagnostics.every((d) => d.severity !== "error"), diagnostics: clone(d.diagnostics) } as T;
      case "graph.restore_version":
        return restoreVersion(d, graphId, p) as T;
      case "graph.apply":
        return apply(d, graphId, p) as T;
      case "graph.snapshot":
        return snapshotGraph(d, graphId, p) as T;
      case "blackboard.read":
        return clone(d.blackboards.get(graphId) ?? {}) as T;
      case "blackboard.write": {
        const board = d.blackboards.get(graphId) ?? {};
        const key = String(p.key);
        const current = board[key];
        board[key] = { value: p.value, version: (current?.version ?? 0) + 1, updatedBy: "user", updatedAt: Date.now() };
        d.blackboards.set(graphId, board);
        return { version: board[key]!.version } as T;
      }
      case "archive.staleness":
        return clone(d.staleness.get(graphId) ?? {}) as T;
      case "archive.list_entries": {
        const uid = String(p.nodeUid);
        const list = d.slotEntries.get(graphId)?.[uid] ?? [];
        return clone(list) as T;
      }
      case "archive.get_slot": {
        const uid = String(p.nodeUid);
        return clone(slotMetaFor(d, graphId)[uid] ?? { nodeUid: uid, entryCount: 0 }) as T;
      }
      case "archive.get_slots_batch": {
        const graph = d.graphs.get(graphId);
        const meta = slotMetaFor(d, graphId);
        const requested = Array.isArray(p.nodeUids)
          ? (p.nodeUids as unknown[]).map(String)
          : graph
            ? Object.keys(graph.nodes)
            : Object.keys(meta);
        const slots: Record<string, SlotMeta> = {};
        for (const uid of requested) slots[uid] = clone(meta[uid] ?? { nodeUid: uid, entryCount: 0 });
        return {
          graphId,
          branchId: typeof p.branchId === "string" ? p.branchId : (d.activeBranches.get(graphId) ?? "main"),
          slots,
        } as T;
      }
      case "archive.pin": {
        const uid = String(p.nodeUid);
        const board = slotMetaFor(d, graphId);
        const meta = board[uid] ?? { nodeUid: uid, entryCount: 0 };
        const pin = { pinned: true, pinnedAt: Date.now(), sourceEntry: Number(p.sourceEntry ?? meta.latestEntry ?? 1), note: String(p.note ?? "手动 Pin") };
        d.pins.set(uid, pin);
        return clone(pin) as T;
      }
      case "archive.unpin": {
        d.pins.delete(String(p.nodeUid));
        return { ok: true } as T;
      }
      case "archive.plan_partial": {
        const target = p.target as Record<string, unknown> | undefined;
        const mode = String(target?.mode ?? "dirty_only");
        const graph = requireGraph(d, graphId);
        const nodes = Object.keys(graph.nodes);
        return {
          target: target ?? { mode },
          nodesToExecute: mode === "full" ? nodes : nodes.slice(2),
          nodesReusedFromSlot: mode === "full" ? [] : nodes.slice(0, 2),
          nodesPruned: [],
          rollbackSnapRef: mode === "replay_from_node" ? "refs/calcite/snaps/pre-restore-demo" : undefined,
          savedUsdEstimate: mode === "full" ? 0 : 0.14,
        } as T;
      }
      case "archive.clear_nodes": {
        const uids = Array.isArray(p.nodeUids) ? (p.nodeUids as string[]) : [];
        const all = d.slotEntries.get(graphId) ?? {};
        let cleared = 0;
        for (const uid of uids) {
          cleared += all[uid]?.length ?? 0;
          all[uid] = [];
        }
        d.slotEntries.set(graphId, all);
        return { clearedNodeUids: uids, skippedPinnedUids: [], clearedEntryCount: cleared } as T;
      }
      case "branch.list":
        return { activeBranchId: d.activeBranches.get(graphId) ?? "main", branches: clone(d.branches.get(graphId) ?? []) } as T;
      case "branch.fork": {
        const list = d.branches.get(graphId) ?? [];
        const id = `br-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
        const branch: Branch = {
          id,
          name: String(p.name ?? "新分支"),
          parentBranchId: String(p.fromBranchId ?? "main"),
          forkedAtNodeUid: String(p.atNodeUid ?? "n_engineer"),
          forkedAtEntry: 2,
          createdAt: Date.now(),
          description: "从槽位分叉试跑",
        };
        list.push(branch);
        d.branches.set(graphId, list);
        d.activeBranches.set(graphId, id);
        return clone(branch) as T;
      }
      case "branch.switch": {
        const id = String(p.branchId);
        if (!(d.branches.get(graphId) ?? []).some((b) => b.id === id)) throw notFound("分支不存在");
        d.activeBranches.set(graphId, id);
        emitGraphEvent(d, graphId, "branch_switched", { graphId, branchId: id });
        return { activeBranchId: id } as T;
      }
      case "branch.diff": {
        const a = String(p.branchA ?? "main");
        const b = String(p.branchB ?? "br-try-opus");
        return {
          branchA: a,
          branchB: b,
          nodeDiffs: Object.keys(requireGraph(d, graphId).nodes).slice(1, 4).map((uid, i) => ({
            nodeUid: uid,
            entryA: 3,
            entryB: 2,
            outputChanged: i !== 1,
            verdictA: "PASS",
            verdictB: i === 0 ? "REJECT" : "PASS",
            costDeltaUsd: [0.08, -0.03, 0.02][i] ?? 0,
            workspaceFileDiffs: i === 1 ? [] : [{ path: "src/portcheck.ts", status: "modified", additions: 12 + i, deletions: 4 }],
          })),
        } as T;
      }
      case "branch.promote": {
        const id = String(p.branchId ?? "main");
        d.activeBranches.set(graphId, id);
        return { ok: true, activeBranchId: id, appliedWorkspaceSnap: Boolean(p.applyWorkspaceSnap) } as T;
      }
      case "vcs.diff_snapshots":
        return [{ path: "src/portcheck.ts", status: "modified", additions: 18, deletions: 4, patch: "--- a/src/portcheck.ts\n+++ b/src/portcheck.ts\n@@ -1,4 +1,18 @@\n+export function validatePort() {}\n" }] as T;
      case "vcs.restore_snapshot":
        return { ok: true, backupSnapRef: "refs/calcite/snaps/safety/pre-restore-demo" } as T;
      case "run.start": {
        const target = String(p.graphId ?? firstGraphIdOf(d, d.activeProjectId) ?? "");
        const chamberPath = Array.isArray(p.chamberPath)
          ? (p.chamberPath as unknown[]).map(String).filter(Boolean)
          : [];
        const chamberInputs =
          p.chamberInputs && typeof p.chamberInputs === "object"
            ? (p.chamberInputs as Record<string, unknown>)
            : undefined;
        if (chamberPath.length > 0) {
          const run = makeChamberTestRun(d, 
            `run-chamber-${Date.now().toString(36)}`,
            target,
            chamberPath,
            chamberInputs,
            typeof p.goal === "string" ? p.goal : undefined,
          );
          d.runs.set(run.runId, run);
          d.runUpdatedAt.set(run.runId, Date.now());
          d.runEvents.set(run.runId, makeChamberTestEvents(d, run));
          d.runEphemeral.set(run.runId, []);
          return {
            runId: run.runId,
            chamberGraphId: run.chamberGraphId,
            chamberPath: run.chamberPath,
            chamberTest: true,
          } as T;
        }
        const run = makeRunView(d, `run-${Date.now().toString(36)}`, target, "running");
        d.runs.set(run.runId, run);
        d.runUpdatedAt.set(run.runId, Date.now());
        d.runEvents.set(run.runId, makeEvents(d, run, "running"));
        d.runEphemeral.set(run.runId, makeEphemeral(d, run));
        return { runId: run.runId } as T;
      }
      case "run.list":
        return [...d.runs.values()]
          .filter((r) => (d.graphOwners.get(r.graphId) ?? d.activeProjectId) === d.activeProjectId)
          .reverse()
          .map((r) => ({
            runId: r.runId,
            graphId: r.graphId,
            goal: r.goal.text,
            status: r.status,
            costUsd: r.costSummary.totalUsd,
            updatedAt: d.runUpdatedAt.get(r.runId) ?? now,
            ...(r.lastError ? { lastError: r.lastError } : {}),
            ...(r.chamberPath ? { chamberPath: clone(r.chamberPath) } : {}),
            ...(r.chamberGraphId ? { chamberGraphId: r.chamberGraphId } : {}),
            ...(r.chamberTest ? { chamberTest: true } : {}),
          })) as T;
      case "run.view": {
        const run = d.runs.get(String(p.runId));
        if (!run) throw notFound("运行不存在");
        if (p.asOfSeq === undefined) return clone(run) as T;
        const asOfSeq = Number(p.asOfSeq);
        if (!Number.isInteger(asOfSeq) || asOfSeq < 0) {
          throw new DemoRpcError(-32602, "asOfSeq 必须是非负整数", 400, "INVALID_PARAMS");
        }
        return clone(projectAsOf(d, run, asOfSeq)) as T;
      }
      case "run.events": {
        const run = d.runs.get(String(p.runId));
        if (!run) throw notFound("运行不存在");
        const afterSeq = Number(p.afterSeq ?? 0);
        const events = d.runEvents.get(run.runId) ?? [];
        return clone(events.filter((event) => event.seq > afterSeq)) as T;
      }
      case "run.tools": {
        const run = d.runs.get(String(p.runId));
        if (!run) throw notFound(`运行不存在：${String(p.runId)}`);
        return clone(toolTracesFor(d, run)) as T;
      }
      case "run.pause":
        return pauseRun(d, p) as T;
      case "run.cancel":
        return cancelRun(d, p) as T;
      case "run.resume":
        return resumeRun(d, p) as T;
      case "run.debug_in_editor": {
        const branch: Branch = {
          id: `debug-${Date.now().toString(36)}`,
          name: "调试分支",
          parentBranchId: "main",
          forkedAtNodeUid: String(p.focusNodeUid ?? "n_inspector"),
          createdAt: Date.now(),
          description: "从失败运行拉入画布",
        };
        d.branches.get(graphId)?.push(branch);
        return { branch, pinnedNodeUids: ["n_planner", "n_engineer"] } as T;
      }
      case "model.list_providers":
        return clone(sortedProviders(d)) as T;
      case "model.list_models": {
        const providerId = typeof p.providerId === "string" ? p.providerId : undefined;
        if (providerId && !d.providers.has(providerId)) throw notFound(`Provider 不存在：${providerId}`);
        const onlyConfigured = p.onlyConfigured === true;
        const onlyLoaded = p.onlyLoaded === true;
        const result: Array<ModelCatalogItem & { loaded: boolean }> = [];
        for (const [id, provider] of d.providers) {
          if (providerId && id !== providerId) continue;
          if (onlyConfigured && !provider.configured) continue;
          for (const model of catalogModels(d, id)) {
            const loaded = isModelLoaded(d, id, model.id);
            if (onlyLoaded && !loaded) continue;
            result.push({ ...model, loaded });
          }
        }
        return clone(result) as T;
      }
      case "model.discover_remote": {
        const normalized = normalizeRemoteBaseUrl(typeof p.baseUrl === "string" ? p.baseUrl : "");
        const apiKey = typeof p.apiKey === "string" ? p.apiKey : undefined;
        if (apiKey !== undefined && /[\r\n\u0000-\u001f]/.test(apiKey)) {
          const rejected: DiscoverRemoteModelsResult = {
            ok: false,
            normalizedBaseUrl: normalized.baseUrl,
            models: [],
            error: "API Key 格式非法（含换行或控制字符），已脱敏拒绝",
          };
          return rejected as T;
        }
        const api = typeof p.api === "string" && p.api.length > 0 ? p.api : "openai-completions";
        const allowedApis = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai", "openai-compatible"];
        if (!allowedApis.includes(api)) {
          return { ok: false, normalizedBaseUrl: normalized.baseUrl, models: [], error: `不支持的 api 协议：${api}` } as T;
        }
        if (typeof p.timeoutMs === "number" && Number.isFinite(p.timeoutMs) && p.timeoutMs <= 0) {
          return { ok: false, normalizedBaseUrl: normalized.baseUrl, models: [], error: "timeoutMs 必须为正数" } as T;
        }
        if (normalized.error) {
          return { ok: false, normalizedBaseUrl: normalized.baseUrl, models: [], error: normalized.error } as T;
        }
        const discovered: DiscoverRemoteModelsResult = {
          ok: true,
          normalizedBaseUrl: normalized.baseUrl,
          models: DEMO_REMOTE_MODELS.map((model) => ({ ...model })),
        };
        return discovered as T;
      }
      case "model.set_loaded_models": {
        const providerId = String(p.providerId ?? "");
        if (!d.providers.has(providerId)) throw notFound(`Provider 不存在：${providerId}`);
        if (!Array.isArray(p.modelIds)) throw badRequest("modelIds 必须是数组");
        const catalog = catalogModels(d, providerId);
        const ids: string[] = [];
        for (const raw of p.modelIds as unknown[]) {
          const id = String(raw ?? "").trim();
          if (!id) throw badRequest("modelIds 不能包含空字符串");
          if (!catalog.some((model) => model.id === id)) {
            throw badRequest(`模型不在该 Provider 的目录中：${providerId}/${id}`);
          }
          if (!ids.includes(id)) ids.push(id);
        }
        d.loadedModelIds.set(providerId, new Set(ids));
        const saved: LoadedModelsResult = { ok: true, providerId, loadedModelIds: ids };
        return saved as T;
      }
      case "model.set_provider_key": {
        const providerId = String(p.providerId ?? "");
        const apiKey = String(p.apiKey ?? "").trim();
        const provider = d.providers.get(providerId);
        if (!provider) throw notFound(`Provider 不存在：${providerId}`);
        if (!apiKey || /[\r\n\u0000-\u001f]/.test(apiKey)) throw badRequest("API Key 不能为空且不得包含换行/控制字符");
        d.providerKeys.set(providerId, apiKey);
        provider.configured = true;
        provider.authSource = "stored";
        provider.keyMask = maskApiKey(apiKey);
        return { ok: true, providerId, configured: true, keyMask: provider.keyMask } as T;
      }
      case "model.remove_provider_key": {
        const providerId = String(p.providerId ?? "");
        const provider = d.providers.get(providerId);
        if (!provider) throw notFound(`Provider 不存在：${providerId}`);
        d.providerKeys.delete(providerId);
        provider.configured = false;
        delete provider.authSource;
        delete provider.keyMask;
        return { ok: true, providerId, configured: false } as T;
      }
      case "model.upsert_custom_provider":
        return clone(upsertCustomProvider(d, p as unknown as UpsertCustomProviderInput)) as T;
      case "model.delete_custom_provider": {
        const providerId = String(p.providerId ?? "");
        const provider = d.providers.get(providerId);
        if (!provider) throw notFound(`Provider 不存在：${providerId}`);
        if (provider.kind === "builtin") throw badRequest(`禁止删除内置 Provider：${providerId}`);
        d.providers.delete(providerId);
        d.providerModels.delete(providerId);
        d.providerKeys.delete(providerId);
        if (d.modelDefaults.defaultProviderId === providerId) {
          delete d.modelDefaults.defaultProviderId;
          delete d.modelDefaults.defaultModelId;
        }
        if (d.modelDefaults.copilotProviderId === providerId) {
          delete d.modelDefaults.copilotProviderId;
          delete d.modelDefaults.copilotModelId;
        }
        return { ok: true, providerId } as T;
      }
      case "model.test_connection": {
        const providerId = String(p.providerId ?? "");
        const provider = d.providers.get(providerId);
        if (!provider) throw notFound(`Provider 不存在：${providerId}`);
        const models = catalogModels(d, providerId);
        const modelId = typeof p.modelId === "string" && p.modelId.length > 0 ? p.modelId : models[0]?.id;
        if (!modelId) throw badRequest(`Provider '${providerId}' 尚未登记任何模型`);
        if (!models.some((model) => model.id === modelId)) throw notFound(`模型不存在：${providerId}/${modelId}`);
        const result: TestConnectionResult = provider.configured
          ? { ok: true, providerId, modelId, latencyMs: 48, replyPreview: "OK" }
          : { ok: false, providerId, modelId, latencyMs: 0, error: `Provider '${providerId}' 尚未配置 API Key` };
        return result as T;
      }
      case "model.set_defaults":
        return clone(setModelDefaults(d, p)) as T;
      case "model.list_account_channels":
      case "model.oauth_start":
      case "model.oauth_status":
      case "model.oauth_submit":
      case "model.oauth_cancel":
      case "model.oauth_logout":
      case "model.import_cli_auth":
      case "model.network_get":
      case "model.network_set":
      case "model.network_refresh_system_proxy":
      case "model.network_probe":
      case "model.network_core_detect":
      case "model.network_core_import":
      case "model.network_core_install":
      case "model.network_sub_upsert":
      case "model.network_sub_refresh":
      case "model.network_sub_remove":
      case "model.network_node_select":
      case "model.network_node_probe": {
        const res = d.networkAccounts.handleRpc(method, p, sortedProviders(d));
        if (res.handled) return clone(res.result) as T;
        throw notFound(`未知 RPC 方法：${method}`);
      }
      case "run.metrics": {
        const runId = String(p.runId ?? "");
        const run = d.runs.get(runId);
        if (!run) throw notFound(`运行不存在：${runId}`);
        return computeRunMetrics(d, run) as T;
      }
      case "supervise.pending":
        return clone(d.gates.filter(
          (g) => g.status === "pending" && (d.graphOwners.get(g.graphId) ?? d.activeProjectId) === d.activeProjectId,
        )) as T;
      case "supervise.answer_gate": {
        const id = String(p.gateId ?? p.requestId ?? p.id);
        const gate = d.gates.find((g) => g.id === id);
        if (!gate) throw notFound("闸门不存在");
        gate.status = "answered";
        const run = d.runs.get(gate.runId);
        if (run) run.status = "running";
        return { ok: true, gate: clone(gate) } as T;
      }
      case "assistant.list_threads": {
        const wanted = typeof p.graphId === "string" ? p.graphId : graphId;
        return [...d.assistantThreads.values()]
          .filter((thread) => !wanted || thread.graphId === wanted)
          .map((thread) => assistantSummaryOf(d, thread))
          .sort((a, b) => b.updatedAt - a.updatedAt) as T;
      }
      case "assistant.create_thread": {
        const thread = createAssistantThread(d, 
          typeof p.graphId === "string" ? p.graphId : graphId,
          typeof p.title === "string" && p.title.trim() ? p.title.trim() : undefined,
        );
        return clone(thread) as T;
      }
      case "assistant.get_thread": {
        const thread = requireAssistantThread(d, String(p.threadId ?? ""));
        return clone(thread) as T;
      }
      case "assistant.rename_thread": {
        const threadId = String(p.threadId ?? "");
        const title = String(p.title ?? "").replace(/\s+/g, " ").trim();
        const thread = d.assistantThreads.get(threadId);
        if (!threadId || !thread) throw notFound(`会话不存在：${threadId}`);
        if (!title) throw new Error("会话名称不能为空");
        thread.title = title;
        thread.updatedAt = Date.now();
        const last = thread.messages[thread.messages.length - 1];
        return clone({
          threadId: thread.threadId,
          graphId: thread.graphId,
          title: thread.title,
          createdAt: thread.createdAt,
          updatedAt: thread.updatedAt,
          messageCount: thread.messages.length,
          lastPreview: last ? last.content.slice(0, 120) : "",
        }) as T;
      }
      case "assistant.delete_thread": {
        const threadId = String(p.threadId ?? "");
        if (!threadId || !d.assistantThreads.has(threadId)) {
          throw notFound(`会话不存在：${threadId}`);
        }
        const active = d.assistantTurns.get(threadId);
        if (active) {
          active.cancelled = true;
          for (const timer of active.timers) clearTimeout(timer);
          active.timers.clear();
          d.assistantTurns.delete(threadId);
        }
        d.assistantThreads.delete(threadId);
        d.assistantListeners.delete(threadId);
        return { ok: true, deleted: true, threadId } as T;
      }
      case "assistant.send_message": {
        const threadId = String(p.threadId ?? "");
        const bundle = p.selectionBundle as SelectionBundle | undefined;
        let content = String(p.content ?? "").trim();
        if (!content && bundle?.items?.length) {
          content = deriveContentFromSelections(bundle.items);
        }
        if (!content) throw badRequest("消息内容不能为空");
        const thread = d.assistantThreads.get(threadId)
          ?? createAssistantThread(d, typeof p.graphId === "string" ? p.graphId : graphId, content.slice(0, 24));
        const refs = Array.isArray(p.contextRefs) ? (p.contextRefs as AssistantContextRef[]) : [];
        return startAssistantTurn(d, thread, content, refs, bundle) as T;
      }
      case "assistant.get_selection_image": {
        const threadId = String(p.threadId ?? "");
        const messageId = String(p.messageId ?? "");
        const digest = String(p.digest ?? "");
        const thread = d.assistantThreads.get(threadId);
        const msg = thread?.messages.find((m) => m.id === messageId);
        const allowed = msg?.selection?.items.some((it) => it.snapshot.images.some((ev) => ev.digest === digest));
        if (!allowed) throw notFound(`选区快照不存在或无权访问：${digest.slice(0, 12)}`);
        const payload = d.assistantSelectionImages.get(`${threadId}:${digest}`);
        if (!payload) throw notFound(`选区快照已丢失：${digest.slice(0, 12)}`);
        return clone(payload) as T;
      }
      case "assistant.mark_proposal_applied":
        return markProposalApplied(d, p) as T;
      case "assistant.abort_turn": {
        const threadId = String(p.threadId ?? "");
        const active = d.assistantTurns.get(threadId);
        if (!active) return { aborted: false } as T;
        const wantedTurn = typeof p.turnId === "string" ? p.turnId : undefined;
        if (wantedTurn && active.turnId !== wantedTurn) return { aborted: false } as T;
        active.cancelled = true;
        for (const timer of active.timers) clearTimeout(timer);
        active.timers.clear();
        d.assistantTurns.delete(threadId);
        const abortedMessage: AssistantMessage = {
          id: `msg-aborted-${Date.now().toString(36)}`,
          role: "assistant",
          content: "已停止生成。你可以继续追问，或修改 @ 上下文后重新发送。",
          createdAt: Date.now(),
        };
        const abortedThread = d.assistantThreads.get(threadId);
        if (abortedThread) {
          abortedThread.messages.push(abortedMessage);
          abortedThread.updatedAt = abortedMessage.createdAt;
        }
        emitAssistant(d, threadId, {
          type: "assistant_turn_done",
          threadId,
          turnId: active.turnId,
          message: abortedMessage,
        });
        return { aborted: true } as T;
      }
      case "assistant.draft_field": {
        const nodeUid = String(p.nodeUid ?? "");
        const field = String(p.field ?? "persona");
        if (field !== "persona" && field !== "acceptance" && field !== "script") {
          throw badRequest(`不支持的字段：${field}`);
        }
        const graph = requireGraph(d, graphId);
        const node = graph.nodes[nodeUid];
        if (!node) throw notFound(`节点不存在：${nodeUid}`);
        const label = String(node.overrides.label ?? nodeUid);
        return draftFieldText(field, label, typeof p.instruction === "string" ? p.instruction : undefined) as T;
      }
      case "copilot.propose": {
        const graph = requireGraph(d, graphId);
        const ops: Array<Record<string, unknown>> = [
          { op: "instantiate_prefab", prefabId: "builtin:script-test", uid: `n_test_${graph.version + 1}` },
          { op: "add_edge", edge: { id: `e_test_${graph.version + 1}`, from: "n_engineer", to: `n_test_${graph.version + 1}`, kind: "required", enabled: true } },
          { op: "add_edge", edge: { id: `e_test2_${graph.version + 1}`, from: `n_test_${graph.version + 1}`, to: "n_inspector", kind: "required", enabled: true } },
        ];
        const proposal: CopilotProposal = {
          id: `proposal-${Date.now().toString(36)}`,
          summary: "在工程师与质检之间插入确定性测试脚本，先跑测试再验收。",
          ops,
          diagnostics: [{ code: "W11", severity: "warning", message: "新增脚本节点会增加约 0.6s 固定耗时" }],
        };
        return clone(proposal) as T;
      }
      case "copilot.repair":
        return {
          id: `repair-${Date.now().toString(36)}`,
          summary: "把 n_planner 的预制件版本同步到最新，并补齐 n_inspector 的空验收项。",
          ops: [
            { op: "patch_node_overrides", uid: "n_planner", patch: { model: "claude-opus-5" } },
            { op: "patch_node_overrides", uid: "n_inspector", patch: { outputContract: { mode: "verdict", toolName: "judge_decision", acceptance: ["测试全部通过", "无未处理 TODO", "文件 Diff 已复核"] } } },
          ],
          diagnostics: [],
        } as T;
      case "copilot.explain":
        return "主线是规划 → 编码 → 质检 → 交付；质检可打回工程师，预算热点在工程师的 bash 测试轮次。" as T;
      case "node.reset_session": {
        const nodeUid = typeof p.nodeUid === "string" ? p.nodeUid.trim() : "";
        if (!nodeUid) throw new DemoRpcError(-32602, "nodeUid 不能为空", 400, "INVALID_PARAMS");
        const branchId =
          typeof p.branchId === "string" && p.branchId.trim()
            ? p.branchId.trim()
            : (d.activeBranches.get(graphId) ?? "main");
        return { ok: true, nodeUid, branchId, clearedFiles: 1 } as T;
      }
      default:
        return DEMO_RPC_UNHANDLED;
  }
}
