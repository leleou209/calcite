/**
 * @calcite/daemon —— 助手侧子智能体（Assistant Subagent）、蜂群与上下文管理 HTTP 服务。
 *
 * 挂载在 `tryHandleDaemonHttpExtension` 之下，保持 `RPC_V2_METHODS === 253` 稳定不变：
 * - `GET    /api/assistant/agents`         → 子智能体目录 + 外置 CLI 缓存探针（45s TTL） + 近期运行记录
 * - `POST   /api/assistant/agents`         → 新建/更新自定义子智能体或覆写内置子智能体模型/启停
 * - `DELETE /api/assistant/agents/:id`     → 删除自定义子智能体
 * - `POST   /api/assistant/external-clis/probe` → 立即失效探针缓存并重新探测外置 CLI
 * - `GET    /api/assistant/subagents/runs` → 查询子智能体/蜂群运行记录
 * - `POST   /api/assistant/subagents/abort`→ 中止单个子智能体或整组蜂群
 * - `GET    /api/assistant/context`        → 获取当前线程上下文构成、Token 估算、摘要与前台 Agent
 * - `POST   /api/assistant/context/compact`→ 手动压缩、编辑或清空滚动摘要
 * - `POST   /api/assistant/context/config` → 更新前台主 Agent、钉选上下文与保留窗口设置
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import type { CompiledNodePlan, ExecutorCreateContextV2, NodeConfig } from "@calcite/contract";
import {
  AssistantAgentStore,
  AssistantGoalStore,
  AssistantSubagentRuntime,
  FileCheckpointStore,
  deleteCustomSlashCommand,
  listSlashCommands,
  resolveUserCommandsDir,
  resolveWorkspaceCommandsDir,
  saveCustomSlashCommand,
  wakeWaitHooksForThread,
  type AssistantContextSettings,
  type AssistantPinnedContextItem,
  type AssistantService,
  type AssistantSubagentUpsertInput,
  type AssistantToolGroupId,
  type ExternalCliCatalogEntry,
  type ExternalCliInvokeRequest,
  type ExternalCliInvokeResult,
  type SessionRunner,
} from "@calcite/copilot";
import {
  CalcitePluginRegistry,
  ExternalAgentExecutor,
  probeExternalAgent,
} from "@calcite/node-agent";
import { isPlainRecord, readJsonBody } from "../http-body-utils.ts";

const MAX_BODY_BYTES = 256 * 1024;
const PROBE_TIMEOUT_MS = 2_000;
export const EXTERNAL_CLI_PROBE_CACHE_TTL_MS = 45_000;
const MAX_EXTERNAL_CLI_PROBE_CACHE_ENTRIES = 64;

interface ExternalCliProbeCacheEntry {
  entries: ExternalCliCatalogEntry[];
  expiresAt: number;
}

const externalCliProbeCache = new Map<string, ExternalCliProbeCacheEntry>();
const externalCliProbeInflight = new Map<string, Promise<ExternalCliCatalogEntry[]>>();
let externalCliProbeCacheEpoch = 0;

function normalizeProbeScopePrefix(workspaceDir: string, agentDir?: string): string {
  const ws = resolve(workspaceDir);
  const ag = agentDir?.trim() ? resolve(agentDir) : "";
  return `${ws}\0${ag}\0`;
}

function buildExternalCliProbeCacheKey(
  workspaceDir: string,
  agentDir: string | undefined,
  userAppsDir: string | undefined,
  reg: CalcitePluginRegistry,
): string {
  const overrides = Object.entries(reg.getAllCommandOverrides()).sort(([a], [b]) => a.localeCompare(b));
  const runtimesSig = reg
    .list()
    .map((rec) => {
      const rts = (rec.manifest.contributes?.agentRuntimes ?? [])
        .map((rt) => `${rt.id}:${rt.defaultCommand}:${(rt.probeArgs ?? []).join(",")}`)
        .sort()
        .join("|");
      return `${rec.manifest.id}@${rec.trusted ? "1" : "0"}[${rts}]`;
    })
    .sort()
    .join(";");
  return `${normalizeProbeScopePrefix(workspaceDir, agentDir)}${userAppsDir ?? ""}\0${JSON.stringify(overrides)}\0${runtimesSig}`;
}

/** 立即失效指定工作区（或全部工作区）的外置 CLI 探针内存缓存。 */
export function invalidateExternalCliProbeCache(workspaceDir?: string, agentDir?: string): void {
  externalCliProbeCacheEpoch += 1;
  if (!workspaceDir) {
    externalCliProbeCache.clear();
    externalCliProbeInflight.clear();
    return;
  }
  const prefix = agentDir?.trim()
    ? normalizeProbeScopePrefix(workspaceDir, agentDir)
    : `${resolve(workspaceDir)}\0`;
  for (const key of externalCliProbeCache.keys()) {
    if (key.startsWith(prefix)) externalCliProbeCache.delete(key);
  }
  for (const key of externalCliProbeInflight.keys()) {
    if (key.startsWith(prefix)) externalCliProbeInflight.delete(key);
  }
}

export interface AssistantAgentsHttpDeps {
  checkOrigin: () => boolean;
  checkBearer: () => boolean;
  sendJson: (status: number, body: unknown) => void;
  getWorkspaceDir: () => string;
  getAssistantService?: () => AssistantService | undefined;
  getSubagentStore?: () => AssistantAgentStore | undefined;
  getSubagentRuntime?: () => AssistantSubagentRuntime | undefined;
}

/** 构造挂接在工作区上的 AssistantAgentStore + AssistantSubagentRuntime（含 Claude/Pi/Codex 外置 CLI 桥接）。 */
export function createDaemonSubagentRuntime(opts: {
  workspaceDir: string;
  agentDir?: string;
  runner: SessionRunner;
  resolveSecretString?: (raw: string) => string;
  now?: () => number;
  probeTtlMs?: number;
  probeExternalAgent?: typeof probeExternalAgent;
}): {
  store: AssistantAgentStore;
  runtime: AssistantSubagentRuntime;
  warmUpExternalClis: () => void;
} {
  const store = new AssistantAgentStore(opts.workspaceDir, opts.now);
  const nowFn = opts.now ?? Date.now;
  const probeTtlMs = opts.probeTtlMs ?? EXTERNAL_CLI_PROBE_CACHE_TTL_MS;
  const probeFn = opts.probeExternalAgent ?? probeExternalAgent;
  const loadRegistry = (): CalcitePluginRegistry => {
    const userAppsDir = process.env.CALCITE_USER_APPS_DIR?.trim() || undefined;
    return new CalcitePluginRegistry({
      workspaceDir: opts.workspaceDir,
      ...(userAppsDir ? { userAppsDir } : {}),
    });
  };

  const listExternalClis = async (): Promise<ExternalCliCatalogEntry[]> => {
    const userAppsDir = process.env.CALCITE_USER_APPS_DIR?.trim() || undefined;
    const reg = loadRegistry();
    const cacheKey = buildExternalCliProbeCacheKey(opts.workspaceDir, opts.agentDir, userAppsDir, reg);
    const now = nowFn();
    const cached = externalCliProbeCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.entries.map((entry) => ({ ...entry }));
    }
    const inflight = externalCliProbeInflight.get(cacheKey);
    if (inflight) {
      return (await inflight).map((entry) => ({ ...entry }));
    }
    const epochAtStart = externalCliProbeCacheEpoch;
    const work = (async (): Promise<ExternalCliCatalogEntry[]> => {
      const records = await reg.listWithProbes((command, probeArgs) =>
        probeFn(command, probeArgs, {
          timeoutMs: PROBE_TIMEOUT_MS,
          cwd: opts.workspaceDir,
        }),
      );
      const out: ExternalCliCatalogEntry[] = [];
      for (const rec of records) {
        const runtimes = rec.manifest.contributes?.agentRuntimes ?? [];
        for (const rt of runtimes) {
          const probe = rec.probes?.[rt.id];
          const effectiveCmd = reg.getCommandOverride(rt.id) || rt.defaultCommand;
          out.push({
            id: `ext:${rt.id}`,
            runtimeId: rt.id,
            pluginId: rec.manifest.id,
            name: rec.manifest.name || rt.name,
            protocol: rt.protocol,
            command: effectiveCmd,
            available: probe?.available === true,
            ...(probe?.version ? { version: probe.version } : {}),
            ...(probe?.resolvedPath ? { resolvedPath: probe.resolvedPath } : {}),
            ...(rt.installCommand ? { installCommand: rt.installCommand } : {}),
            trusted: rec.trusted,
          });
        }
      }
      if (epochAtStart === externalCliProbeCacheEpoch && probeTtlMs > 0) {
        const finishedAt = nowFn();
        if (externalCliProbeCache.size >= MAX_EXTERNAL_CLI_PROBE_CACHE_ENTRIES) {
          for (const [k, v] of externalCliProbeCache) {
            if (v.expiresAt <= finishedAt) externalCliProbeCache.delete(k);
          }
          if (externalCliProbeCache.size >= MAX_EXTERNAL_CLI_PROBE_CACHE_ENTRIES) {
            const oldestKey = externalCliProbeCache.keys().next().value;
            if (oldestKey !== undefined) externalCliProbeCache.delete(oldestKey);
          }
        }
        externalCliProbeCache.set(cacheKey, {
          entries: out.map((entry) => ({ ...entry })),
          expiresAt: finishedAt + probeTtlMs,
        });
      }
      return out;
    })();
    externalCliProbeInflight.set(cacheKey, work);
    try {
      return (await work).map((entry) => ({ ...entry }));
    } finally {
      if (externalCliProbeInflight.get(cacheKey) === work) {
        externalCliProbeInflight.delete(cacheKey);
      }
    }
  };

  const invokeExternalCli = async (req: ExternalCliInvokeRequest): Promise<ExternalCliInvokeResult> => {
    const reg = loadRegistry();
    let matchedPluginId: string | undefined;
    let matchedRt:
      | {
          id: string;
          protocol: ExternalCliCatalogEntry["protocol"];
          defaultCommand: string;
          defaultArgsTemplate?: string[];
        }
      | undefined;
    for (const rec of reg.list()) {
      const rt = rec.manifest.contributes?.agentRuntimes?.find((r) => r.id === req.runtimeId);
      if (rt) {
        matchedPluginId = rec.manifest.id;
        matchedRt = rt;
        break;
      }
    }
    if (!matchedPluginId || !matchedRt) {
      return { text: "", error: `未找到外置 CLI 运行时：${req.runtimeId}` };
    }
    const command = reg.getCommandOverride(matchedRt.id) || matchedRt.defaultCommand;
    const syntheticNode = {
      uid: `assistant-ext-${matchedRt.id}`,
      primitive: "worker",
      execMode: "active",
      configHash: `assistant-ext-${matchedRt.id}`,
      incoming: [],
      outgoing: [],
      joinIncoming: [],
      config: {
        label: matchedRt.id,
        persona: "",
        toolMode: "readwrite",
        tools: [],
        references: [],
        externalAgent: {
          enabled: true,
          pluginId: matchedPluginId,
          runtimeId: matchedRt.id,
          protocol: matchedRt.protocol,
          command,
          ...(req.sessionId ? { sessionId: req.sessionId } : {}),
          ...(req.model ? { model: req.model } : {}),
          sandboxMode: "workspace-write",
          timeoutMs: 300_000,
        },
      } as unknown as NodeConfig,
    } as unknown as CompiledNodePlan;
    const ctx: ExecutorCreateContextV2 = {
      runId: `assistant-subagent-${Date.now()}`,
      graphId: "assistant",
      branchId: "main",
      workspaceDir: req.cwd || opts.workspaceDir,
    };
    const executor = new ExternalAgentExecutor(syntheticNode, ctx, {
      pluginRegistry: reg,
      ...(opts.resolveSecretString ? { resolveSecretString: opts.resolveSecretString } : {}),
      ...(req.onDelta
        ? {
            hooks: {
              onStreamDelta: (p) => {
                if (p.delta) req.onDelta?.(p.delta);
              },
            },
          }
        : {}),
    });
    const res = await executor.execute({
      node: syntheticNode,
      entry: 0,
      input: req.prompt,
      blackboardSlice: {},
      cwd: req.cwd || opts.workspaceDir,
      ...(req.signal ? { signal: req.signal } : {}),
    });
    const diffRaw = res.portOutputs?.diff?.content ?? "";
    const changedFiles = diffRaw
      .split(/\r?\n/)
      .map((line) => line.replace(/^(?:changed|update|add|delete|write|edit):\s*/i, "").trim())
      .filter(Boolean);
    const sessionId = res.portOutputs?.sessionId?.content?.trim() || undefined;
    return {
      text: res.content ?? "",
      ...(changedFiles.length > 0 ? { changedFiles } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(res.error ? { error: res.error } : {}),
    };
  };

  const runtime = new AssistantSubagentRuntime({
    workspaceDir: opts.workspaceDir,
    store,
    runner: opts.runner,
    listExternalClis,
    invokeExternalCli,
    ...(opts.now ? { now: opts.now } : {}),
  });

  const warmUpExternalClis = (): void => {
    if (probeTtlMs <= 0) return;
    const timer = setTimeout(() => {
      void listExternalClis().catch(() => undefined);
    }, 800);
    timer.unref?.();
  };

  return { store, runtime, warmUpExternalClis };
}

const AGENT_ID_ROUTE_RE = /^\/api\/assistant\/agents\/(.+)$/;
const COMMAND_NAME_ROUTE_RE = /^\/api\/assistant\/commands\/(.+)$/;

export async function handleAssistantAgentsHttpRequest(
  req: IncomingMessage,
  _res: ServerResponse,
  url: URL,
  deps: AssistantAgentsHttpDeps,
): Promise<void> {
  if (!deps.checkOrigin()) {
    deps.sendJson(403, { error: "forbidden_origin" });
    return;
  }
  if (!deps.checkBearer()) {
    deps.sendJson(401, { error: "unauthorized" });
    return;
  }

  const path = url.pathname;
  const store = deps.getSubagentStore?.() ?? new AssistantAgentStore(deps.getWorkspaceDir());
  const runtime = deps.getSubagentRuntime?.();
  const assistant = deps.getAssistantService?.();

  // ── 1. 助手子智能体目录 CRUD + 主助手/外置 CLI 提示词 ──
  if (path === "/api/assistant/agents") {
    if (req.method === "GET") {
      const refreshProbes =
        url.searchParams.get("refreshProbes") === "1" || url.searchParams.get("refreshProbes") === "true";
      if (refreshProbes) invalidateExternalCliProbeCache(deps.getWorkspaceDir());
      const cat = runtime
        ? await runtime.getCatalog()
        : { assistantAgents: store.list(), externalClis: [] };
      const reg = new CalcitePluginRegistry({
        workspaceDir: deps.getWorkspaceDir(),
        ...(process.env.CALCITE_USER_APPS_DIR ? { userAppsDir: process.env.CALCITE_USER_APPS_DIR } : {}),
      });
      deps.sendJson(200, {
        ok: true,
        assistantAgents: cat.assistantAgents,
        externalClis: cat.externalClis,
        cliOverrides: reg.getAllCommandOverrides(),
        mainAssistantPrompt: store.getMainAssistantPrompt(),
        externalCliPrompts: store.getExternalCliPrompts(),
        runs: runtime ? runtime.listRuns(20) : [],
      });
      return;
    }
    if (req.method === "POST") {
      const body = await readJsonBody(req, MAX_BODY_BYTES);
      if (!body.ok) return deps.sendJson(body.status, { error: body.error });
      try {
        const saved = store.upsert(body.value as unknown as AssistantSubagentUpsertInput);
        deps.sendJson(200, { ok: true, agent: saved, assistantAgents: store.list() });
      } catch (err) {
        deps.sendJson(400, { error: "invalid_agent", message: err instanceof Error ? err.message : String(err) });
      }
      return;
    }
    deps.sendJson(405, { error: "method_not_allowed" });
    return;
  }

  if (path === "/api/assistant/prompts") {
    if (req.method === "GET") {
      deps.sendJson(200, {
        ok: true,
        mainAssistantPrompt: store.getMainAssistantPrompt(),
        externalCliPrompts: store.getExternalCliPrompts(),
      });
      return;
    }
    if (req.method === "POST") {
      const body = await readJsonBody(req, MAX_BODY_BYTES);
      if (!body.ok) return deps.sendJson(body.status, { error: body.error });
      const scope = typeof body.value.scope === "string" ? body.value.scope.trim() : "main";
      const promptVal = body.value.prompt === null ? null : typeof body.value.prompt === "string" ? body.value.prompt : "";
      try {
        if (scope === "external-cli") {
          const runtimeId = typeof body.value.runtimeId === "string" ? body.value.runtimeId.trim() : "";
          if (!runtimeId) return deps.sendJson(400, { error: "invalid_params", message: "runtimeId is required" });
          const externalCliPrompts = store.setExternalCliPrompt(runtimeId, promptVal);
          deps.sendJson(200, { ok: true, scope, runtimeId, externalCliPrompts });
          return;
        }
        const mainAssistantPrompt = store.setMainAssistantPrompt(promptVal);
        deps.sendJson(200, { ok: true, scope: "main", mainAssistantPrompt });
      } catch (err) {
        deps.sendJson(400, { error: "invalid_prompt", message: err instanceof Error ? err.message : String(err) });
      }
      return;
    }
    deps.sendJson(405, { error: "method_not_allowed" });
    return;
  }

  const idMatch = AGENT_ID_ROUTE_RE.exec(path);
  if (idMatch) {
    if (req.method === "DELETE") {
      const agentId = decodeURIComponent(idMatch[1]!);
      try {
        const removed = store.delete(agentId);
        if (!removed) return deps.sendJson(404, { error: "agent_not_found", id: agentId });
        deps.sendJson(200, { ok: true, deletedId: agentId, assistantAgents: store.list() });
      } catch (err) {
        deps.sendJson(400, { error: "delete_forbidden", message: err instanceof Error ? err.message : String(err) });
      }
      return;
    }
    deps.sendJson(405, { error: "method_not_allowed" });
    return;
  }

  if (path === "/api/assistant/external-clis/probe") {
    if (req.method !== "POST") return deps.sendJson(405, { error: "method_not_allowed" });
    const body = await readJsonBody(req, MAX_BODY_BYTES);
    if (!body.ok) return deps.sendJson(body.status, { error: body.error });
    invalidateExternalCliProbeCache(deps.getWorkspaceDir());
    const cat = runtime
      ? await runtime.getCatalog()
      : { assistantAgents: store.list(), externalClis: [] };
    const runtimeId = typeof body.value.runtimeId === "string" ? body.value.runtimeId.trim() : "";
    const matched = runtimeId ? cat.externalClis.find((c) => c.runtimeId === runtimeId) : undefined;
    deps.sendJson(200, {
      ok: true,
      ...(runtimeId ? { runtimeId } : {}),
      ...(matched ? { cli: matched } : {}),
      externalClis: cat.externalClis,
    });
    return;
  }

  // ── 2. 子智能体 / 蜂群运行记录与中止 ──
  if (path === "/api/assistant/subagents/runs") {
    if (req.method !== "GET") return deps.sendJson(405, { error: "method_not_allowed" });
    const limitRaw = Number(url.searchParams.get("limit") ?? "20");
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(50, Math.round(limitRaw)) : 20;
    deps.sendJson(200, { ok: true, runs: runtime ? runtime.listRuns(limit) : [] });
    return;
  }

  if (path === "/api/assistant/subagents/abort") {
    if (req.method !== "POST") return deps.sendJson(405, { error: "method_not_allowed" });
    const body = await readJsonBody(req, MAX_BODY_BYTES);
    if (!body.ok) return deps.sendJson(body.status, { error: body.error });
    const targetId = typeof body.value.runId === "string"
      ? body.value.runId.trim()
      : typeof body.value.teamId === "string"
        ? body.value.teamId.trim()
        : "";
    if (!targetId) return deps.sendJson(400, { error: "invalid_params", message: "runId or teamId is required" });
    const res = runtime ? runtime.abortRun(targetId) : { abortedCount: 0 };
    deps.sendJson(200, { ok: true, ...res });
    return;
  }

  // ── 3. 上下文管理（查看 / 手动压缩与编辑摘要 / 切换前台主 Agent & 钉选上下文）──
  if (path === "/api/assistant/context") {
    if (req.method !== "GET") return deps.sendJson(405, { error: "method_not_allowed" });
    if (!assistant) return deps.sendJson(503, { error: "assistant_unavailable" });
    const graphId = url.searchParams.get("graphId")?.trim() || "__workspace__";
    const threadId = url.searchParams.get("threadId")?.trim() ?? "";
    if (!threadId) {
      return deps.sendJson(400, { error: "invalid_params", message: "threadId is required" });
    }
    try {
      const overview = assistant.getContextOverview(graphId, threadId);
      deps.sendJson(200, { ok: true, context: overview });
    } catch (err) {
      deps.sendJson(404, { error: "thread_not_found", message: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  if (path === "/api/assistant/context/compact") {
    if (req.method !== "POST") return deps.sendJson(405, { error: "method_not_allowed" });
    if (!assistant) return deps.sendJson(503, { error: "assistant_unavailable" });
    const body = await readJsonBody(req, MAX_BODY_BYTES);
    if (!body.ok) return deps.sendJson(body.status, { error: body.error });
    const graphId = (typeof body.value.graphId === "string" && body.value.graphId.trim()) || "__workspace__";
    const threadId = typeof body.value.threadId === "string" ? body.value.threadId.trim() : "";
    if (!threadId) {
      return deps.sendJson(400, { error: "invalid_params", message: "threadId is required" });
    }
    try {
      const overview = await assistant.compactContext(graphId, threadId, {
        ...(typeof body.value.customSummary === "string" ? { customSummary: body.value.customSummary } : {}),
        ...(body.value.reset === true ? { reset: true } : {}),
        ...(typeof body.value.keepRecentMessages === "number"
          ? { keepRecentMessages: body.value.keepRecentMessages }
          : {}),
      });
      deps.sendJson(200, { ok: true, context: overview });
    } catch (err) {
      deps.sendJson(400, { error: "compact_failed", message: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  if (path === "/api/assistant/context/config") {
    if (req.method !== "POST") return deps.sendJson(405, { error: "method_not_allowed" });
    if (!assistant) return deps.sendJson(503, { error: "assistant_unavailable" });
    const body = await readJsonBody(req, MAX_BODY_BYTES);
    if (!body.ok) return deps.sendJson(body.status, { error: body.error });
    const graphId = (typeof body.value.graphId === "string" && body.value.graphId.trim()) || "__workspace__";
    const threadId = typeof body.value.threadId === "string" ? body.value.threadId.trim() : "";
    if (!threadId) {
      return deps.sendJson(400, { error: "invalid_params", message: "threadId is required" });
    }
    try {
      const overview = await assistant.updateContextConfig(graphId, threadId, {
        ...(body.value.foregroundAgentId !== undefined
          ? { foregroundAgentId: body.value.foregroundAgentId as string | null }
          : {}),
        ...(body.value.customSystemPrompt !== undefined
          ? { customSystemPrompt: body.value.customSystemPrompt as string | null }
          : {}),
        ...(Array.isArray(body.value.pinnedContext)
          ? { pinnedContext: body.value.pinnedContext as AssistantPinnedContextItem[] }
          : {}),
        ...(isPlainRecord(body.value.contextSettings)
          ? { contextSettings: body.value.contextSettings as AssistantContextSettings }
          : {}),
        ...(typeof body.value.clearExternalCliSession === "string"
          ? { clearExternalCliSession: body.value.clearExternalCliSession }
          : {}),
      });
      deps.sendJson(200, { ok: true, context: overview });
    } catch (err) {
      deps.sendJson(400, { error: "config_failed", message: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  // ── 4. Wave E：斜杠命令与自定义技能目录 / `/goal` 状态 / 子智能体文件回滚点 ──
  if (path === "/api/assistant/commands") {
    const wsDir = deps.getWorkspaceDir();
    if (req.method === "GET") {
      deps.sendJson(200, {
        ok: true,
        commands: listSlashCommands(wsDir),
        workspaceCommandsDir: resolveWorkspaceCommandsDir(wsDir),
        userCommandsDir: resolveUserCommandsDir(),
      });
      return;
    }
    if (req.method === "POST") {
      const body = await readJsonBody(req, MAX_BODY_BYTES);
      if (!body.ok) return deps.sendJson(body.status, { error: body.error });
      try {
        const saved = saveCustomSlashCommand(wsDir, {
          name: String(body.value.name ?? ""),
          scope: body.value.scope === "user" ? "user" : "workspace",
          ...(typeof body.value.description === "string" ? { description: body.value.description } : {}),
          ...(typeof body.value.descriptionZh === "string" ? { descriptionZh: body.value.descriptionZh } : {}),
          ...(typeof body.value.argumentHint === "string" ? { argumentHint: body.value.argumentHint } : {}),
          ...(body.value.mode === "goal" || body.value.mode === "plan" ? { mode: body.value.mode } : {}),
          ...(typeof body.value.maxRounds === "number" ? { maxRounds: body.value.maxRounds } : {}),
          ...(Array.isArray(body.value.toolGroups) ? { toolGroups: body.value.toolGroups as AssistantToolGroupId[] } : {}),
          body: String(body.value.body ?? ""),
        });
        deps.sendJson(200, { ok: true, command: saved, commands: listSlashCommands(wsDir) });
      } catch (err) {
        deps.sendJson(400, { error: "invalid_command", message: err instanceof Error ? err.message : String(err) });
      }
      return;
    }
    deps.sendJson(405, { error: "method_not_allowed" });
    return;
  }

  const cmdMatch = COMMAND_NAME_ROUTE_RE.exec(path);
  if (cmdMatch) {
    if (req.method === "DELETE") {
      const wsDir = deps.getWorkspaceDir();
      const cmdName = decodeURIComponent(cmdMatch[1]!);
      const scope = url.searchParams.get("scope") === "user" ? "user" : "workspace";
      const deleted = deleteCustomSlashCommand(wsDir, cmdName, scope);
      deps.sendJson(200, { ok: true, deleted, commands: listSlashCommands(wsDir) });
      return;
    }
    deps.sendJson(405, { error: "method_not_allowed" });
    return;
  }

  if (path === "/api/assistant/goal") {
    if (req.method !== "GET") return deps.sendJson(405, { error: "method_not_allowed" });
    const graphId = url.searchParams.get("graphId")?.trim() || "__workspace__";
    const threadId = url.searchParams.get("threadId")?.trim() ?? "";
    if (!threadId) return deps.sendJson(400, { error: "invalid_params", message: "threadId is required" });
    const goalStore = new AssistantGoalStore(deps.getWorkspaceDir());
    deps.sendJson(200, { ok: true, goal: goalStore.read(graphId, threadId) });
    return;
  }

  if (path === "/api/assistant/goal/control") {
    if (req.method !== "POST") return deps.sendJson(405, { error: "method_not_allowed" });
    const body = await readJsonBody(req, MAX_BODY_BYTES);
    if (!body.ok) return deps.sendJson(body.status, { error: body.error });
    const graphId = (typeof body.value.graphId === "string" && body.value.graphId.trim()) || "__workspace__";
    const threadId = typeof body.value.threadId === "string" ? body.value.threadId.trim() : "";
    const action = body.value.action;
    if (
      !threadId ||
      (action !== "pause" &&
        action !== "resume" &&
        action !== "stop" &&
        action !== "clear" &&
        action !== "approve" &&
        action !== "wake")
    ) {
      return deps.sendJson(400, { error: "invalid_params", message: "threadId and valid action are required" });
    }
    const goalStore = new AssistantGoalStore(deps.getWorkspaceDir());
    if (action === "wake") {
      const woke = wakeWaitHooksForThread(graphId, threadId);
      deps.sendJson(200, { ok: true, woke, goal: goalStore.read(graphId, threadId) });
      return;
    }
    const goal = goalStore.control(graphId, threadId, action);
    deps.sendJson(200, { ok: true, goal });
    return;
  }

  if (path === "/api/assistant/checkpoints") {
    if (req.method !== "GET") return deps.sendJson(405, { error: "method_not_allowed" });
    const limitRaw = Number(url.searchParams.get("limit") ?? "20");
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(50, Math.round(limitRaw)) : 20;
    const ckptStore = runtime?.checkpoints ?? new FileCheckpointStore(deps.getWorkspaceDir());
    deps.sendJson(200, { ok: true, checkpoints: ckptStore.list(limit) });
    return;
  }

  if (path === "/api/assistant/checkpoints/revert") {
    if (req.method !== "POST") return deps.sendJson(405, { error: "method_not_allowed" });
    const body = await readJsonBody(req, MAX_BODY_BYTES);
    if (!body.ok) return deps.sendJson(body.status, { error: body.error });
    const checkpointId = typeof body.value.checkpointId === "string" ? body.value.checkpointId.trim() : "";
    if (!checkpointId) return deps.sendJson(400, { error: "invalid_params", message: "checkpointId is required" });
    try {
      const ckptStore = runtime?.checkpoints ?? new FileCheckpointStore(deps.getWorkspaceDir());
      const result = ckptStore.revert(checkpointId);
      deps.sendJson(200, { ...result, checkpoints: ckptStore.list(20) });
    } catch (err) {
      deps.sendJson(400, { error: "revert_failed", message: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  deps.sendJson(404, { error: "not_found", path });
}
