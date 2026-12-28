/**
 * @calcite/node-agent v2 —— Wave 30 `ToolNodeExecutor`（标准工具执行节点，对应 LangGraph ToolNode）。
 *
 * 特点：
 * - 零 LLM 调用、确定性并行/串行执行上游 `agent-llm-step` 产出的 `tool_calls[]`；
 * - 100% 复用 `buildNodeToolsViaPipeline` 安全沙箱（工作区读写 / Tavily 联网搜索 / MCP / 浏览器 / 知识库 / 终端）；
 * - 完整上报 `onToolStart / onToolFinish / onToolTrace` 可观测留痕；
 * - 将标准 `role: "tool"` 消息通过 `statePatch[messagesKey]` 按 Reducer 自动归并回黑板，并自动触发 `return` 回流边。
 */
import { randomUUID } from "node:crypto";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  type AppSpecialistPort,
  type BrowserBridge,
  type CliToolKitConfig,
  type CompiledNodePlan,
  type DesktopBridge,
  type DesktopControlSettings,
  type ExecutorCreateContextV2,
  type GraphMessageRecord,
  type GraphToolCallRequest,
  type KnowledgeLibraryPort,
  type NodeExecutorV2,
  type NodeHooksV2,
  type NodeMountGrant,
  type NodeRequestV2,
  type NodeResultV2,
  type ToolMetadataOverride,
  type VaultPort,
} from "@calcite/contract";
import type { ControlledAppGateway } from "./environment/controlled-app-gateway.ts";
import type { McpServerDescriptor } from "./mcp-bridge.ts";
import { PathSandbox, type SandboxMount } from "./path-sandbox.ts";
import { createConfinedPiTools } from "./core/pi-confined-tools.ts";
import { buildNodeToolsViaPipeline } from "./core/pi-tool-assembly.ts";

export interface ToolNodeExecutorOptions {
  hooks?: NodeHooksV2;
  agentDir?: string;
  resolveMountUri?: (uri: string, mode?: "read" | "write") => string | undefined;
  resolveMountGrants?: (grants: readonly (NodeMountGrant | string)[] | undefined) => SandboxMount[];
  resolveMcpServers?: (serverIds: readonly string[] | undefined) => McpServerDescriptor[];
  resolveCliToolKits?: (kitIds: readonly string[] | undefined) => CliToolKitConfig[];
  allowPrivateMcpNetwork?: boolean;
  browserBridge?: BrowserBridge;
  desktopBridge?: DesktopBridge;
  getToolMetadataOverrides?: () => Record<string, ToolMetadataOverride>;
  getDesktopSettings?: () => DesktopControlSettings;
  knowledgeLibrary?: KnowledgeLibraryPort;
  vault?: VaultPort;
  appGateway?: ControlledAppGateway;
  appSpecialists?: AppSpecialistPort;
  /** 可选自定义/测试工具覆盖映射（用于确定性单测）。 */
  extraTools?: readonly ToolDefinition[];
}

export function parseIncomingToolCalls(rawInput: string): GraphToolCallRequest[] {
  const trimmed = rawInput.trim();
  if (!trimmed) return [];
  const candidates: string[] = [trimmed];
  const fenceMatch = trimmed.match(/```(?:json)?\s*\n([\s\S]*?)```/i);
  if (fenceMatch?.[1]) candidates.unshift(fenceMatch[1].trim());

  for (const cand of candidates) {
    try {
      const parsed = JSON.parse(cand) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object"
          ? Array.isArray((parsed as { toolCalls?: unknown }).toolCalls)
            ? (parsed as { toolCalls: unknown[] }).toolCalls
            : Array.isArray((parsed as { tool_calls?: unknown }).tool_calls)
              ? (parsed as { tool_calls: unknown[] }).tool_calls
              : null
          : null;
      if (!list) continue;
      const normalized: GraphToolCallRequest[] = [];
      for (let i = 0; i < list.length; i += 1) {
        const entry = list[i];
        if (!entry || typeof entry !== "object") continue;
        const rec = entry as Record<string, unknown>;
        const name =
          typeof rec.name === "string" && rec.name.trim()
            ? rec.name.trim()
            : typeof (rec.function as { name?: unknown } | undefined)?.name === "string"
              ? String((rec.function as { name: string }).name).trim()
              : "";
        if (!name) continue;
        const id =
          typeof rec.id === "string" && rec.id.trim()
            ? rec.id.trim()
            : `tc-${i + 1}-${randomUUID().slice(0, 8)}`;
        let rawArgs =
          rec.args ??
          rec.arguments ??
          (rec.function as { arguments?: unknown } | undefined)?.arguments ??
          {};
        if (typeof rawArgs === "string") {
          try {
            rawArgs = JSON.parse(rawArgs);
          } catch {
            rawArgs = { raw: rawArgs };
          }
        }
        const args =
          rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
            ? (rawArgs as Record<string, unknown>)
            : {};
        normalized.push({ id, name, args });
      }
      if (normalized.length > 0) return normalized;
    } catch {
      /* try next candidate */
    }
  }
  return [];
}

function extractToolTextResult(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (raw && typeof raw === "object") {
    const rec = raw as { content?: unknown };
    if (Array.isArray(rec.content)) {
      const parts = rec.content
        .map((c) => {
          if (typeof c === "string") return c;
          if (c && typeof c === "object" && typeof (c as { text?: unknown }).text === "string") {
            return (c as { text: string }).text;
          }
          return "";
        })
        .filter(Boolean);
      if (parts.length > 0) return parts.join("\n");
    }
  }
  try {
    return JSON.stringify(raw, null, 2);
  } catch {
    return String(raw);
  }
}

export class ToolNodeExecutor implements NodeExecutorV2 {
  readonly nodeUid: string;
  private readonly node: CompiledNodePlan;
  private readonly ctx: ExecutorCreateContextV2;
  private readonly opts: ToolNodeExecutorOptions;

  constructor(node: CompiledNodePlan, ctx: ExecutorCreateContextV2, opts: ToolNodeExecutorOptions = {}) {
    this.node = node;
    this.nodeUid = node.uid;
    this.ctx = ctx;
    this.opts = opts;
  }

  async execute(req: NodeRequestV2): Promise<NodeResultV2> {
    if (req.signal?.aborted) return { content: "", error: "aborted" };
    const cfg = this.node.config.toolNode;
    if (!cfg?.enabled) {
      return { content: "", error: "tool_node_not_enabled" };
    }

    const rawInput = req.portInputs?.in?.[0]?.content ?? req.input;
    const calls = parseIncomingToolCalls(rawInput);
    if (calls.length === 0) {
      return {
        content: JSON.stringify({ results: [], messages: [] }, null, 2),
        verdict: "PASS",
        route: "pass",
        returnTriggered: false,
      };
    }

    // 合并节点级工具清单与 toolNode.tools / mcpServers / cliToolKits / knowledgeAccess
    const effectiveTools = cfg.tools && cfg.tools.length > 0 ? cfg.tools : this.node.config.tools;
    const effectiveMcp = cfg.mcpServers && cfg.mcpServers.length > 0 ? cfg.mcpServers : this.node.config.mcpServers;
    const effectiveCliKits =
      cfg.cliToolKits && cfg.cliToolKits.length > 0 ? cfg.cliToolKits : this.node.config.cliToolKits;
    const effectiveKnowledgeAccess = cfg.knowledgeAccess ?? this.node.config.knowledgeAccess;
    const effectiveNode: CompiledNodePlan = {
      ...this.node,
      config: {
        ...this.node.config,
        toolMode: this.node.config.toolMode === "none" ? "readwrite" : this.node.config.toolMode,
        tools: effectiveTools,
        ...(effectiveMcp ? { mcpServers: effectiveMcp } : {}),
        ...(effectiveCliKits ? { cliToolKits: effectiveCliKits } : {}),
        ...(effectiveKnowledgeAccess ? { knowledgeAccess: effectiveKnowledgeAccess } : {}),
      },
    };

    const sandbox = new PathSandbox({
      cwd: req.cwd,
      mounts: this.opts.resolveMountGrants?.(req.mountGrants ?? effectiveNode.config.mountGrants) ?? [],
    });
    let mcpDispose: (() => Promise<void>) | null = null;
    const built = await buildNodeToolsViaPipeline({
      node: effectiveNode,
      ctx: this.ctx,
      opts: {
        node: effectiveNode,
        ctx: this.ctx,
        ...(this.opts.agentDir ? { agentDir: this.opts.agentDir } : {}),
        ...(this.opts.resolveMountUri ? { resolveMountUri: this.opts.resolveMountUri } : {}),
        ...(this.opts.resolveMountGrants ? { resolveMountGrants: this.opts.resolveMountGrants } : {}),
        ...(this.opts.resolveMcpServers ? { resolveMcpServers: this.opts.resolveMcpServers } : {}),
        ...(this.opts.resolveCliToolKits ? { resolveCliToolKits: this.opts.resolveCliToolKits } : {}),
        ...(this.opts.allowPrivateMcpNetwork !== undefined
          ? { allowPrivateMcpNetwork: this.opts.allowPrivateMcpNetwork }
          : {}),
        ...(this.opts.browserBridge ? { browserBridge: this.opts.browserBridge } : {}),
        ...(this.opts.desktopBridge ? { desktopBridge: this.opts.desktopBridge } : {}),
        ...(this.opts.getToolMetadataOverrides ? { getToolMetadataOverrides: this.opts.getToolMetadataOverrides } : {}),
        ...(this.opts.getDesktopSettings ? { getDesktopSettings: this.opts.getDesktopSettings } : {}),
        ...(this.opts.knowledgeLibrary ? { knowledgeLibrary: this.opts.knowledgeLibrary } : {}),
        ...(this.opts.vault ? { vault: this.opts.vault } : {}),
        ...(this.opts.appGateway ? { appGateway: this.opts.appGateway } : {}),
        ...(this.opts.appSpecialists ? { appSpecialists: this.opts.appSpecialists } : {}),
      },
      req,
      sandbox,
      getActiveSandbox: () => sandbox,
      currentCwd: req.cwd,
      ...(req.hooks ? { currentHooks: req.hooks } : {}),
      currentBlackboard: req.blackboardSlice,
      governance: null,
      onProducedAttachment: () => undefined,
      onMcpDispose: (fn) => {
        mcpDispose = fn;
      },
    });

    const sandboxedBuiltins = createConfinedPiTools(req.cwd, built.tools, sandbox, {
      ...(this.opts.resolveMountUri ? { resolveMountUri: this.opts.resolveMountUri } : {}),
      ...(this.opts.getToolMetadataOverrides ? { globalToolOverrides: this.opts.getToolMetadataOverrides() } : {}),
    });

    const toolMap = new Map<string, ToolDefinition>();
    for (const t of sandboxedBuiltins) toolMap.set(t.name, t);
    for (const t of built.customTools) toolMap.set(t.name, t);
    for (const t of this.opts.extraTools ?? []) toolMap.set(t.name, t);

    const parallel = cfg.parallel !== false;
    const maxConcurrency = parallel ? Math.max(1, Math.min(16, Math.floor(cfg.maxConcurrency ?? 4))) : 1;
    const timeoutMs = Math.max(1000, Math.min(300_000, Math.floor(cfg.timeoutMs ?? 30_000)));
    const continueOnError = cfg.continueOnError !== false;

    interface ToolExecOutcome {
      id: string;
      name: string;
      ok: boolean;
      output: string;
      error?: string;
      durationMs: number;
    }

    const outcomes: ToolExecOutcome[] = new Array(calls.length);
    let cursor = 0;
    let completedCalls = 0;
    let firstFatalError: string | undefined;

    const hookTargets: NodeHooksV2[] = [];
    if (req.hooks) hookTargets.push(req.hooks);
    if (this.opts.hooks && this.opts.hooks !== req.hooks) hookTargets.push(this.opts.hooks);
    const emitProgress = (ev: Parameters<NonNullable<NodeHooksV2["onProgress"]>>[0]): void => {
      const seen = new Set<unknown>();
      for (const h of hookTargets) {
        if (h.onProgress && !seen.has(h.onProgress)) {
          seen.add(h.onProgress);
          h.onProgress(ev);
        }
      }
    };
    const emitToolStart = (ev: Parameters<NonNullable<NodeHooksV2["onToolStart"]>>[0]): void => {
      const seen = new Set<unknown>();
      for (const h of hookTargets) {
        if (h.onToolStart && !seen.has(h.onToolStart)) {
          seen.add(h.onToolStart);
          h.onToolStart(ev);
        }
      }
    };
    const emitToolFinish = (ev: Parameters<NonNullable<NodeHooksV2["onToolFinish"]>>[0]): void => {
      const seen = new Set<unknown>();
      for (const h of hookTargets) {
        if (h.onToolFinish && !seen.has(h.onToolFinish)) {
          seen.add(h.onToolFinish);
          h.onToolFinish(ev);
        }
      }
    };
    const emitToolTrace = async (ev: Parameters<NonNullable<NodeHooksV2["onToolTrace"]>>[0]): Promise<void> => {
      const seen = new Set<unknown>();
      for (const h of hookTargets) {
        if (h.onToolTrace && !seen.has(h.onToolTrace)) {
          seen.add(h.onToolTrace);
          await h.onToolTrace(ev);
        }
      }
    };

    emitProgress({
      phase: "tool_batch_start",
      completed: 0,
      total: calls.length,
      message: `准备执行 ${calls.length} 个工具调用`,
    });

    const runOne = async (call: GraphToolCallRequest): Promise<ToolExecOutcome> => {
      const startedAt = Date.now();
      const traceId = `tn-${call.id}-${startedAt.toString(36)}`;
      const argsSummary = JSON.stringify(call.args).slice(0, 180);
      emitToolStart({
        nodeUid: this.nodeUid,
        entry: req.entry,
        traceId,
        toolName: call.name,
        argsSummary,
        startedAt,
      });
      await emitToolTrace({
        traceId,
        runId: this.ctx.runId,
        branchId: this.ctx.branchId,
        nodeUid: this.nodeUid,
        entry: req.entry,
        toolName: call.name,
        callId: call.id,
        startedAt,
        args: call.args,
        status: "running",
      });

      const tool = toolMap.get(call.name);
      if (!tool) {
        const endedAt = Date.now();
        const errMsg = `tool_not_allowed_or_unknown: ${call.name}（允许工具：${[...toolMap.keys()].join(", ") || "无"}）`;
        await emitToolTrace({
          traceId,
          runId: this.ctx.runId,
          branchId: this.ctx.branchId,
          nodeUid: this.nodeUid,
          entry: req.entry,
          toolName: call.name,
          callId: call.id,
          startedAt,
          endedAt,
          durationMs: endedAt - startedAt,
          args: call.args,
          error: errMsg,
          status: "error",
        });
        emitToolFinish({
          nodeUid: this.nodeUid,
          entry: req.entry,
          traceId,
          toolName: call.name,
          isError: true,
          durationMs: endedAt - startedAt,
          resultPreview: errMsg.slice(0, 200),
        });
        return { id: call.id, name: call.name, ok: false, output: `ERROR: ${errMsg}`, error: errMsg, durationMs: endedAt - startedAt };
      }

      const ac = new AbortController();
      const onOuterAbort = (): void => ac.abort();
      req.signal?.addEventListener("abort", onOuterAbort, { once: true });
      const timer = setTimeout(() => ac.abort(), timeoutMs);
      timer.unref?.();

      try {
        const raw = await (tool.execute as (...a: unknown[]) => Promise<unknown>)(
          call.id,
          call.args,
          ac.signal,
          undefined,
          {},
        );
        const text = extractToolTextResult(raw);
        const endedAt = Date.now();
        await emitToolTrace({
          traceId,
          runId: this.ctx.runId,
          branchId: this.ctx.branchId,
          nodeUid: this.nodeUid,
          entry: req.entry,
          toolName: call.name,
          callId: call.id,
          startedAt,
          endedAt,
          durationMs: endedAt - startedAt,
          args: call.args,
          result: text.slice(0, 4000),
          status: "ok",
        });
        emitToolFinish({
          nodeUid: this.nodeUid,
          entry: req.entry,
          traceId,
          toolName: call.name,
          isError: false,
          durationMs: endedAt - startedAt,
          resultPreview: text.slice(0, 200),
        });
        return { id: call.id, name: call.name, ok: true, output: text, durationMs: endedAt - startedAt };
      } catch (err) {
        const endedAt = Date.now();
        const errMsg = ac.signal.aborted && !req.signal?.aborted
          ? `tool_timeout (${timeoutMs}ms): ${call.name}`
          : err instanceof Error
            ? err.message
            : String(err);
        await emitToolTrace({
          traceId,
          runId: this.ctx.runId,
          branchId: this.ctx.branchId,
          nodeUid: this.nodeUid,
          entry: req.entry,
          toolName: call.name,
          callId: call.id,
          startedAt,
          endedAt,
          durationMs: endedAt - startedAt,
          args: call.args,
          error: errMsg,
          status: "error",
        });
        emitToolFinish({
          nodeUid: this.nodeUid,
          entry: req.entry,
          traceId,
          toolName: call.name,
          isError: true,
          durationMs: endedAt - startedAt,
          resultPreview: errMsg.slice(0, 200),
        });
        return { id: call.id, name: call.name, ok: false, output: `ERROR: ${errMsg}`, error: errMsg, durationMs: endedAt - startedAt };
      } finally {
        clearTimeout(timer);
        req.signal?.removeEventListener("abort", onOuterAbort);
      }
    };

    try {
      const worker = async (): Promise<void> => {
        while (true) {
          if (req.signal?.aborted) return;
          if (!continueOnError && firstFatalError) return;
          const idx = cursor++;
          if (idx >= calls.length) return;
          const outcome = await runOne(calls[idx]!);
          outcomes[idx] = outcome;
          completedCalls += 1;
          emitProgress({
            phase: outcome.ok ? "tool_call_done" : "tool_call_error",
            completed: completedCalls,
            total: calls.length,
            currentItem: outcome.name,
            message: outcome.ok
              ? `工具 ${outcome.name} 执行完成 (${outcome.durationMs}ms)`
              : `工具 ${outcome.name} 执行失败：${(outcome.error ?? "").slice(0, 120)}`,
          });
          if (!outcome.ok && !continueOnError && !firstFatalError) {
            firstFatalError = outcome.error ?? `tool_failed: ${outcome.name}`;
          }
        }
      };

      const runners = Array.from({ length: Math.min(maxConcurrency, calls.length) }, () => worker());
      await Promise.all(runners);
    } finally {
      if (mcpDispose) {
        await (mcpDispose as () => Promise<void>)().catch(() => undefined);
      }
    }

    const finished = outcomes.filter(Boolean);
    const messages: GraphMessageRecord[] = finished.map((item) => ({
      id: `tool-msg-${item.id}`,
      role: "tool",
      name: item.name,
      toolCallId: item.id,
      content: item.output,
      createdAt: Date.now(),
      ...(item.error ? { meta: { isError: true, error: item.error } } : {}),
    }));

    const payloadJson = JSON.stringify({ results: finished, messages }, null, 2);
    const messagesKey = cfg.messagesKey?.trim() || this.node.config.stateBinding?.messagesKey?.trim();
    const statePatch = messagesKey ? { [messagesKey]: messages } : undefined;

    if (req.signal?.aborted) {
      return {
        content: payloadJson,
        error: "aborted",
        ...(statePatch ? { statePatch } : {}),
      };
    }

    if (firstFatalError) {
      return {
        content: payloadJson,
        error: firstFatalError,
        ...(statePatch ? { statePatch } : {}),
      };
    }

    return {
      content: payloadJson,
      verdict: "PASS",
      route: "pass",
      portOutputs: {
        out: { content: payloadJson, dataType: "json" },
      },
      returnTriggered: cfg.autoReturn !== false,
      ...(statePatch ? { statePatch } : {}),
    };
  }

  async reset(): Promise<void> {
    /* 无状态 */
  }

  refresh(): void {
    /* 无状态 */
  }

  dispose(): void {
    /* 无状态 */
  }
}
