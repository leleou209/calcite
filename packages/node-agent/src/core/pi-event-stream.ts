/**
 * @calcite/node-agent v2 —— Pi 会话事件分发、节流流式输出与用量聚合（拆自 pi-executor-v2.ts）。
 *
 * 红队审计 P1-02：只监听 `message_end` 且 `message.role === "assistant"`；绝不监听 `turn_end`。
 */
import { randomUUID } from "node:crypto";
import type { CostMetrics, NodeHooksV2, ToolTraceRecord } from "@calcite/contract";
import { finite, previewValue, redactSecrets } from "./pi-output-parser.ts";
import type { ToolStart, UsageTotals } from "./pi-types.ts";

export interface PiEventStreamContext {
  readonly nodeUid: string;
  readonly runId: string;
  readonly branchId: string;
  readonly verdictToolName: string;
  readonly streamThrottleMs: number;
  getEntry(): number;
  getHooks(): NodeHooksV2 | undefined;
  getExecStartedAt(): number;
  onAnyEvent(): void;
}

export class PiEventStreamTracker {
  private readonly ctx: PiEventStreamContext;
  private streamTextBuf = "";
  private streamThinkBuf = "";
  private streamFlushTimer: ReturnType<typeof setTimeout> | null = null;

  usage: UsageTotals = { seen: false, input: 0, output: 0, cacheRead: 0, estimatedUsd: 0, model: "unknown" };
  lastAssistantError: string | undefined;
  toolStarts = new Map<string, ToolStart>();
  completedOkTraceIds: string[] = [];
  readonly knownTraceIds = new Set<string>();
  callIdToTraceId = new Map<string, string>();

  constructor(ctx: PiEventStreamContext) {
    this.ctx = ctx;
  }

  get pendingStreamText(): string {
    return this.streamTextBuf;
  }

  resetForTurn(modelLabel: string): void {
    this.usage = {
      seen: false,
      input: 0,
      output: 0,
      cacheRead: 0,
      estimatedUsd: 0,
      model: modelLabel,
    };
    this.lastAssistantError = undefined;
    this.streamTextBuf = "";
    this.streamThinkBuf = "";
    this.completedOkTraceIds = [];
    this.knownTraceIds.clear();
    this.callIdToTraceId.clear();
  }

  resetFull(): void {
    this.clearFlushTimer();
    this.resetForTurn("unknown");
    this.toolStarts.clear();
  }

  buildCost(durationMs: number): CostMetrics {
    return {
      inputTokens: this.usage.input,
      outputTokens: this.usage.output,
      cacheReadTokens: this.usage.cacheRead,
      estimatedUsd: this.usage.estimatedUsd,
      durationMs,
      model: this.usage.model,
    };
  }

  onSessionEvent(event: unknown): void {
    this.ctx.onAnyEvent();
    const ev = event as Record<string, any>;
    const hooks = this.ctx.getHooks();
    const entry = this.ctx.getEntry();
    switch (ev.type) {
      case "tool_execution_start": {
        this.flushStreamBuffers();
        const toolName0 = String(ev.toolName ?? "tool");
        hooks?.onStreamDelta?.({
          nodeUid: this.ctx.nodeUid,
          entry,
          channel: "thinking",
          delta: `\n\n── 工具 ${toolName0} ──\n\n`,
          elapsedMs: Date.now() - this.ctx.getExecStartedAt(),
        });
        const callId = String(ev.toolCallId ?? `${ev.toolName ?? "tool"}-${randomUUID()}`);
        const start: ToolStart = {
          traceId: randomUUID(),
          toolName: toolName0,
          args: ev.args,
          startedAt: Date.now(),
        };
        this.toolStarts.set(callId, start);
        if (start.toolName !== this.ctx.verdictToolName) {
          this.knownTraceIds.add(start.traceId);
        }
        hooks?.onToolStart?.({
          nodeUid: this.ctx.nodeUid,
          entry,
          traceId: start.traceId,
          toolName: start.toolName,
          argsSummary: previewValue(start.args),
          startedAt: start.startedAt,
        });
        void this.emitTrace({
          traceId: start.traceId,
          runId: this.ctx.runId,
          branchId: this.ctx.branchId,
          nodeUid: this.ctx.nodeUid,
          entry,
          toolName: start.toolName,
          callId,
          startedAt: start.startedAt,
          args: start.args,
          status: "running",
        });
        return;
      }
      case "tool_execution_end": {
        const callId = String(ev.toolCallId ?? `${ev.toolName ?? "tool"}-${randomUUID()}`);
        const start = this.toolStarts.get(callId);
        this.toolStarts.delete(callId);
        const endedAt = Date.now();
        const durationMs =
          typeof ev.durationMs === "number" ? ev.durationMs : start ? endedAt - start.startedAt : undefined;
        const isError = ev.isError === true;
        const finishedTraceId = start?.traceId ?? randomUUID();
        const finishedToolName = String(ev.toolName ?? start?.toolName ?? "tool");
        if (finishedToolName !== this.ctx.verdictToolName) {
          this.knownTraceIds.add(finishedTraceId);
          this.callIdToTraceId.set(callId, finishedTraceId);
          if (!isError) this.completedOkTraceIds.push(finishedTraceId);
        }
        hooks?.onToolFinish?.({
          nodeUid: this.ctx.nodeUid,
          entry,
          traceId: finishedTraceId,
          toolName: finishedToolName,
          isError,
          durationMs: durationMs ?? 0,
          resultPreview: previewValue(ev.result),
        });
        void this.emitTrace({
          traceId: finishedTraceId,
          runId: this.ctx.runId,
          branchId: this.ctx.branchId,
          nodeUid: this.ctx.nodeUid,
          entry,
          toolName: finishedToolName,
          callId,
          startedAt: start?.startedAt ?? endedAt,
          endedAt,
          ...(durationMs !== undefined ? { durationMs } : {}),
          args: start?.args,
          result: ev.result,
          status: isError ? "error" : "ok",
          ...(isError ? { error: typeof ev.result === "string" ? ev.result : "tool_execution_error" } : {}),
        });
        return;
      }
      case "message_update": {
        const ame = ev.assistantMessageEvent as Record<string, unknown> | undefined;
        if (ame?.type === "text_delta" && typeof ame.delta === "string" && ame.delta.length > 0) {
          this.bufferStreamDelta("text", ame.delta);
        } else if (ame?.type === "thinking_delta" && typeof ame.delta === "string" && ame.delta.length > 0) {
          this.bufferStreamDelta("thinking", ame.delta);
        }
        return;
      }
      case "text_delta":
        if (typeof ev.delta === "string" && ev.delta.length > 0) this.bufferStreamDelta("text", ev.delta);
        return;
      case "thinking_delta":
        if (typeof ev.delta === "string" && ev.delta.length > 0) this.bufferStreamDelta("thinking", ev.delta);
        return;
      case "message_end": {
        this.flushStreamBuffers();
        const message = ev.message;
        // P1-02：只认 assistant；绝不处理 turn_end（同一 message 会被双发）。
        if (message && message.role === "assistant") {
          const stopReason = typeof message.stopReason === "string" ? message.stopReason : undefined;
          const errMsg = typeof message.errorMessage === "string" ? message.errorMessage.trim() : "";
          if (stopReason === "error" || errMsg.length > 0) {
            this.lastAssistantError = redactSecrets(errMsg || "provider_error");
            return;
          }
          this.lastAssistantError = undefined;
          this.accumulateUsage(message);
        }
        return;
      }
      default:
        return;
    }
  }

  flushStreamBuffers(): void {
    this.clearFlushTimer();
    const hooks = this.ctx.getHooks();
    const entry = this.ctx.getEntry();
    const elapsedMs = Date.now() - this.ctx.getExecStartedAt();
    if (this.streamTextBuf.length > 0) {
      const delta = this.streamTextBuf;
      this.streamTextBuf = "";
      hooks?.onStreamDelta?.({
        nodeUid: this.ctx.nodeUid,
        entry,
        channel: "text",
        delta,
        elapsedMs,
      });
    }
    if (this.streamThinkBuf.length > 0) {
      const delta = this.streamThinkBuf;
      this.streamThinkBuf = "";
      hooks?.onStreamDelta?.({
        nodeUid: this.ctx.nodeUid,
        entry,
        channel: "thinking",
        delta,
        elapsedMs,
      });
    }
  }

  private bufferStreamDelta(channel: "text" | "thinking", delta: string): void {
    if (channel === "text") this.streamTextBuf += delta;
    else this.streamThinkBuf += delta;
    if (this.streamFlushTimer !== null) return;
    this.streamFlushTimer = setTimeout(() => {
      this.streamFlushTimer = null;
      this.flushStreamBuffers();
    }, this.ctx.streamThrottleMs);
    this.streamFlushTimer.unref?.();
  }

  private clearFlushTimer(): void {
    if (this.streamFlushTimer !== null) {
      clearTimeout(this.streamFlushTimer);
      this.streamFlushTimer = null;
    }
  }

  private accumulateUsage(message: Record<string, any>): void {
    const usage = message.usage;
    if (!usage) return;
    const input = finite(usage.input);
    const output = finite(usage.output);
    const cacheRead = finite(usage.cacheRead);
    const cacheWrite = finite(usage.cacheWrite);
    // W21-4：pi-ai 在发 HTTP 前会预置全零 usage，绝不能把全零 usage 当作真实计费样本。
    if (input + output + cacheRead + cacheWrite <= 0) return;
    this.usage.seen = true;
    this.usage.input += input;
    this.usage.output += output;
    this.usage.cacheRead += cacheRead;
    this.usage.estimatedUsd += finite(usage.cost?.total);
    this.usage.model = typeof message.model === "string" ? message.model : this.usage.model;
  }

  private async emitTrace(trace: ToolTraceRecord): Promise<void> {
    try {
      await this.ctx.getHooks()?.onToolTrace?.(trace);
    } catch {
      /* 留痕失败不能反向阻断节点执行 */
    }
  }
}
