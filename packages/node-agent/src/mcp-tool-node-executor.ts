/**
 * @calcite/node-agent —— McpToolNodeExecutor（Route B Stage 1：0-LLM 确定性 MCP 单工具执行节点）。
 *
 * 特点：
 * - 零 LLM 调用，直接复用 `mcp-bridge.ts` (`connectMcpTools`) 经 stdio / HTTP / SSE / builtin 通道调用目标 MCP 工具；
 * - 支持 `staticArgs` + `portInputs.args` JSON 合并 + `argMapping`（`$input` / `$json` / `$json.<path>` / `$port.<portId>`）；
 * - 返回结构化主内容、`portOutputs.out`（文本）与 `portOutputs.json`（JSON），并自动提取图片块为附件；
 * - 完整透传 `onToolStart / onToolFinish / onToolTrace` 留痕与 `secret://<id>` 宿主安全解析。
 */
import { randomUUID } from "node:crypto";
import {
  evaluateEdgeJsonPath,
  redactSecrets,
  type CompiledNodePlan,
  type ExecutorCreateContextV2,
  type McpToolNodeConfig,
  type MediaAttachment,
  type NodeExecutorV2,
  type NodeHooksV2,
  type NodeRequestV2,
  type NodeResultV2,
  type ToolTraceRecord,
} from "@calcite/contract";
import type { ControlledAppGateway } from "./environment/controlled-app-gateway.ts";
import { connectMcpTools, type McpServerDescriptor } from "./mcp-bridge.ts";
import { assertSafeOutboundUrl } from "./script-executor.ts";

const DEFAULT_MCP_TOOL_NODE_TIMEOUT_MS = 30_000;

export interface McpToolNodeExecutorOptions {
  hooks?: NodeHooksV2;
  resolveMcpServers?: (serverIds: readonly string[] | undefined) => McpServerDescriptor[];
  allowPrivateMcpNetwork?: boolean;
  appGateway?: ControlledAppGateway;
  resolveSecretString?: (raw: string) => string;
}

function sanitizeMcpSegment(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned || "mcp";
}

function tryParseJson(raw: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
    if (fenced?.[1]) {
      try {
        return { ok: true, value: JSON.parse(fenced[1].trim()) };
      } catch {
        return { ok: false };
      }
    }
    return { ok: false };
  }
}

/**
 * 纯函数构建 MCP 工具调用参数：
 * 优先级：`staticArgs` < `portInputs.args` JSON 对象 < `argMapping` 显式映射。
 */
export function buildMcpToolArgs(
  cfg: McpToolNodeConfig,
  req: Pick<NodeRequestV2, "input" | "portInputs">,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(cfg.staticArgs ?? {}) };

  const argsPortRaw = req.portInputs?.args?.map((p) => p.content).filter(Boolean).join("\n");
  if (argsPortRaw) {
    const parsedPortArgs = tryParseJson(argsPortRaw);
    if (
      parsedPortArgs.ok &&
      parsedPortArgs.value !== null &&
      typeof parsedPortArgs.value === "object" &&
      !Array.isArray(parsedPortArgs.value)
    ) {
      Object.assign(out, parsedPortArgs.value as Record<string, unknown>);
    }
  }

  const primaryInput =
    req.portInputs?.in?.map((p) => p.content).filter(Boolean).join("\n\n") || req.input || "";
  const parsedInput = tryParseJson(primaryInput);

  for (const [argKey, rawExpr] of Object.entries(cfg.argMapping ?? {})) {
    if (!argKey || typeof rawExpr !== "string") continue;
    const expr = rawExpr.trim();
    if (expr === "$input") {
      out[argKey] = primaryInput;
      continue;
    }
    if (expr === "$json") {
      out[argKey] = parsedInput.ok ? parsedInput.value : primaryInput;
      continue;
    }
    if (expr.startsWith("$json.")) {
      const path = expr.slice("$json.".length);
      if (parsedInput.ok) {
        const hit = evaluateEdgeJsonPath(parsedInput.value, path);
        if (hit.found) out[argKey] = hit.value;
      }
      continue;
    }
    if (expr.startsWith("$port.")) {
      const rest = expr.slice("$port.".length);
      const dotIdx = rest.indexOf(".");
      const portId = dotIdx === -1 ? rest : rest.slice(0, dotIdx);
      const subPath = dotIdx === -1 ? "" : rest.slice(dotIdx + 1);
      const portText =
        req.portInputs?.[portId]?.map((p) => p.content).filter(Boolean).join("\n") ?? "";
      if (!subPath) {
        out[argKey] = portText;
      } else {
        const parsedPort = tryParseJson(portText);
        if (parsedPort.ok) {
          const hit = evaluateEdgeJsonPath(parsedPort.value, subPath);
          if (hit.found) out[argKey] = hit.value;
        }
      }
      continue;
    }
    out[argKey] = expr.includes("{{input}}") ? expr.replaceAll("{{input}}", primaryInput) : expr;
  }

  return out;
}

export class McpToolNodeExecutor implements NodeExecutorV2 {
  readonly nodeUid: string;
  private readonly node: CompiledNodePlan;
  private readonly ctx: ExecutorCreateContextV2;
  private readonly opts: McpToolNodeExecutorOptions;

  constructor(
    node: CompiledNodePlan,
    ctx: ExecutorCreateContextV2,
    opts: McpToolNodeExecutorOptions = {},
  ) {
    this.node = node;
    this.nodeUid = node.uid;
    this.ctx = ctx;
    this.opts = opts;
  }

  async execute(req: NodeRequestV2): Promise<NodeResultV2> {
    if (req.signal?.aborted) return { content: "", error: "aborted" };
    const cfg = req.node.config.mcpToolNode ?? this.node.config.mcpToolNode;
    if (!cfg?.enabled) {
      return { content: "", error: "mcp_tool_node_not_enabled" };
    }
    const serverId = cfg.serverId?.trim();
    const toolName = cfg.toolName?.trim();
    if (!serverId) {
      return { content: "", error: "mcp_tool_node_server_missing: mcpToolNode.serverId is required" };
    }
    if (!toolName) {
      return { content: "", error: "mcp_tool_node_tool_missing: mcpToolNode.toolName is required" };
    }

    const servers = this.opts.resolveMcpServers?.([serverId]) ?? [];
    const server = servers.find((s) => s.id === serverId && s.enabled !== false);
    if (!server) {
      return {
        content: "",
        error: `mcp_server_not_found: MCP server "${serverId}" is not configured or enabled`,
      };
    }

    const timeoutMs =
      typeof cfg.timeoutMs === "number" && cfg.timeoutMs > 0
        ? cfg.timeoutMs
        : DEFAULT_MCP_TOOL_NODE_TIMEOUT_MS;
    const args = buildMcpToolArgs(cfg, req);
    const hookTargets: NodeHooksV2[] = [];
    if (req.hooks) hookTargets.push(req.hooks);
    if (this.opts.hooks && this.opts.hooks !== req.hooks) hookTargets.push(this.opts.hooks);
    const startedAt = Date.now();
    const callId = `mcp-${randomUUID().slice(0, 8)}`;

    const connected = await connectMcpTools([server], {
      timeoutMs,
      ...(req.signal ? { signal: req.signal } : {}),
      cwd: req.cwd || this.ctx.workspaceDir,
      assertSafeUrl: (rawUrl) =>
        assertSafeOutboundUrl(rawUrl, {
          allowPrivateNetwork: this.opts.allowPrivateMcpNetwork === true,
        }),
      ...(this.opts.appGateway ? { appGateway: this.opts.appGateway, agentId: this.nodeUid } : {}),
      ...(this.opts.resolveSecretString ? { resolveSecretString: this.opts.resolveSecretString } : {}),
    });

    try {
      const expectedFullName = `mcp__${sanitizeMcpSegment(server.id)}__${sanitizeMcpSegment(toolName)}`;
      const tool = connected.tools.find(
        (t) => t.name === expectedFullName || t.label === `${server.name}: ${toolName}`,
      );
      if (!tool) {
        const warnText = connected.warnings.map((w) => w.message).join("; ");
        return {
          content: "",
          error: redactSecrets(
            warnText
              ? `mcp_tool_not_found: tool "${toolName}" unavailable on server "${serverId}" (${warnText})`
              : `mcp_tool_not_found: tool "${toolName}" not found on server "${serverId}"`,
          ),
        };
      }

      const startPayload = {
        nodeUid: this.nodeUid,
        entry: req.entry,
        traceId: callId,
        toolName: tool.name,
        argsSummary: redactSecrets(JSON.stringify(args)).slice(0, 200),
        startedAt,
      };
      for (const h of hookTargets) h.onToolStart?.(startPayload);
      let rawResult: unknown;
      try {
        rawResult = await (tool.execute as (...a: unknown[]) => Promise<unknown>)(
          callId,
          args,
          req.signal,
        );
      } catch (err) {
        const errMsg = redactSecrets(err instanceof Error ? err.message : String(err));
        const endedAt = Date.now();
        const durationMs = Math.max(0, endedAt - startedAt);
        const failPayload = {
          nodeUid: this.nodeUid,
          entry: req.entry,
          traceId: callId,
          toolName: tool.name,
          isError: true,
          durationMs,
          resultPreview: errMsg.slice(0, 300),
        };
        const failTrace: ToolTraceRecord = {
          traceId: callId,
          runId: this.ctx.runId,
          branchId: this.ctx.branchId,
          nodeUid: this.nodeUid,
          entry: req.entry,
          toolName: tool.name,
          callId,
          startedAt,
          endedAt,
          durationMs,
          args,
          status: "error",
          error: errMsg.slice(0, 600),
        };
        for (const h of hookTargets) {
          h.onToolFinish?.(failPayload);
          void h.onToolTrace?.(failTrace);
        }
        return { content: "", error: `mcp_tool_call_failed: ${errMsg}` };
      }

      const textParts: string[] = [];
      const attachments: MediaAttachment[] = [];
      if (rawResult && typeof rawResult === "object") {
        const contentList = (rawResult as { content?: unknown }).content;
        if (Array.isArray(contentList)) {
          let imgIdx = 0;
          for (const blk of contentList) {
            if (!blk || typeof blk !== "object") continue;
            const rec = blk as Record<string, unknown>;
            if (rec.type === "text" && typeof rec.text === "string") {
              textParts.push(rec.text);
            } else if (rec.type === "image" && typeof rec.data === "string" && rec.data.length > 0) {
              imgIdx += 1;
              const mimeType =
                typeof rec.mimeType === "string" && rec.mimeType.trim()
                  ? rec.mimeType.trim()
                  : "image/png";
              attachments.push({
                id: `${callId}-img-${imgIdx}`,
                kind: "image",
                uri: `data:${mimeType};base64,${rec.data}`,
                mimeType,
                name: `${toolName}-${imgIdx}.png`,
              });
            }
          }
        }
      }

      const textOut = redactSecrets(
        textParts.length > 0 ? textParts.join("\n") : JSON.stringify(rawResult ?? {}),
      );
      const parsedOut = tryParseJson(textOut);
      const jsonOut = parsedOut.ok
        ? JSON.stringify(parsedOut.value, null, 2)
        : JSON.stringify({ serverId, toolName, text: textOut }, null, 2);

      const endedAt = Date.now();
      const durationMs = Math.max(0, endedAt - startedAt);
      const okPayload = {
        nodeUid: this.nodeUid,
        entry: req.entry,
        traceId: callId,
        toolName: tool.name,
        isError: false,
        durationMs,
        resultPreview: textOut.slice(0, 300),
      };
      const okTrace: ToolTraceRecord = {
        traceId: callId,
        runId: this.ctx.runId,
        branchId: this.ctx.branchId,
        nodeUid: this.nodeUid,
        entry: req.entry,
        toolName: tool.name,
        callId,
        startedAt,
        endedAt,
        durationMs,
        args,
        result: textOut.slice(0, 600),
        status: "ok",
      };
      for (const h of hookTargets) {
        h.onToolFinish?.(okPayload);
        void h.onToolTrace?.(okTrace);
      }

      return {
        content: textOut,
        verdict: "PASS",
        route: "pass",
        portOutputs: {
          out: { content: textOut, dataType: "text" },
          json: { content: jsonOut, dataType: "json" },
        },
        ...(attachments.length > 0 ? { attachments } : {}),
        cost: {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          estimatedUsd: 0,
          durationMs: Math.max(1, Date.now() - startedAt),
          model: `mcp:${serverId}/${toolName}`,
        },
      };
    } finally {
      await connected.dispose().catch(() => undefined);
    }
  }

  async reset(): Promise<void> {}
  refresh(): void {}
  dispose(): void {}
}
