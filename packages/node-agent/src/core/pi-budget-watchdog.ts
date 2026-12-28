/**
 * @calcite/node-agent v2 —— Pi 硬执行预算与单次请求看门狗（拆自 pi-executor-v2.ts）。
 */
import type { NodeHooksV2 } from "@calcite/contract";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { PiExecutionBudgetPort, PiSessionLike } from "./pi-types.ts";

export interface PiBudgetWatchdogContext {
  readonly nodeUid: string;
  getBudget(): PiExecutionBudgetPort | undefined;
  getSession(): PiSessionLike | null;
  getHooks(): NodeHooksV2 | undefined;
  getEntry(): number;
  getExecStartedAt(): number;
  getDeliverableContract(): string;
}

export class PiBudgetAndWatchdog {
  private readonly ctx: PiBudgetWatchdogContext;
  private budgetWallTimer: ReturnType<typeof setTimeout> | null = null;
  private requestWatchdog: ReturnType<typeof setTimeout> | null = null;
  private rearmWatchdogFn: (() => void) | undefined;

  budgetStopReason: "tool_calls" | "wall_clock" | undefined;
  budgetDeniedCalls = 0;
  requestTimeoutMs: number | undefined;
  watchdogAborted = false;

  constructor(ctx: PiBudgetWatchdogContext) {
    this.ctx = ctx;
  }

  resetForTurn(): void {
    this.watchdogAborted = false;
    this.budgetStopReason = undefined;
    this.budgetDeniedCalls = 0;
    this.clearBudgetWallClock();
  }

  resetFull(): void {
    this.clearBudgetWallClock();
    this.budgetStopReason = undefined;
    this.budgetDeniedCalls = 0;
  }

  clearGovernanceWatchdog(): void {
    this.clearRequestWatchdog();
    this.rearmWatchdogFn = undefined;
    this.requestTimeoutMs = undefined;
  }

  rearmRequestWatchdog(): void {
    this.rearmWatchdogFn?.();
  }

  armBudgetWallClock(): void {
    this.clearBudgetWallClock();
    const budget = this.ctx.getBudget();
    if (!budget) return;
    const remaining = budget.remainingWallMs();
    if (remaining === undefined) return;
    const timer = setTimeout(() => {
      const exhaustion = budget.markWallClockExhausted();
      if (exhaustion) {
        this.enterBudgetStop("wall_clock", exhaustion.limit, exhaustion.used);
      }
    }, Math.max(1, remaining));
    timer.unref?.();
    this.budgetWallTimer = timer;
  }

  clearBudgetWallClock(): void {
    if (this.budgetWallTimer !== null) {
      clearTimeout(this.budgetWallTimer);
      this.budgetWallTimer = null;
    }
  }

  budgetWrapUpRequirement(): string {
    const contract = this.ctx.getDeliverableContract();
    return [
      ...(contract ? [`[交付契约] 本步骤预期产出：${contract}`] : []),
      "[收束要求] 只基于已有证据输出最终交付物，禁止继续检索或调用工具；每条结论必须引用 file:line（相对路径:行号）及对应代码/产物证据。",
    ].join("\n");
  }

  enterBudgetStop(reason: "tool_calls" | "wall_clock", limit: number, used: number): void {
    if (this.budgetStopReason === undefined) {
      this.budgetStopReason = reason;
      this.ctx.getHooks()?.onStreamDelta?.({
        nodeUid: this.ctx.nodeUid,
        entry: this.ctx.getEntry(),
        channel: "thinking",
        delta:
          (reason === "tool_calls"
            ? `\n[执行预算：工具调用已达 ${used}/${limit} 次上限，停止继续检索，开始收束]\n`
            : `\n[执行预算：运行时长已达 ${Math.round(used / 1000)}s/${Math.round(limit / 1000)}s 上限，停止继续检索，开始收束]\n`) +
          this.budgetWrapUpRequirement() +
          "\n",
        elapsedMs: Date.now() - this.ctx.getExecStartedAt(),
      });
    }
    try {
      this.ctx.getSession()?.setActiveToolsByName?.([]);
    } catch {
      /* 工具禁用失败仍由工具预算包装层拒绝执行兜底 */
    }
  }

  budgetStopDetail(): string {
    const exhaustion = this.ctx.getBudget()?.exhausted();
    if (exhaustion) {
      return exhaustion.reason === "tool_calls"
        ? `工具调用 ${exhaustion.used} 次超过上限 ${exhaustion.limit} 次`
        : `运行 ${Math.round(exhaustion.used / 1000)}s 超过墙钟上限 ${Math.round(exhaustion.limit / 1000)}s`;
    }
    return this.budgetStopReason === "wall_clock" ? "运行墙钟超限" : "工具调用超限";
  }

  budgetExhaustedError(): string {
    return `budget_exhausted: ${this.budgetStopDetail()}；已停止继续检索，且模型未能基于已有信息产出结论`;
  }

  guardBudgetTools(defs: ToolDefinition[]): ToolDefinition[] {
    const budget = this.ctx.getBudget();
    if (!budget) return defs;
    return defs.map((def) => {
      const original = def.execute;
      if (typeof original !== "function") return def;
      const wrapped = async (...args: Parameters<NonNullable<ToolDefinition["execute"]>>) => {
        const permit = budget.consumeToolCall();
        if (permit.ok) return original.apply(def, args);
        this.budgetDeniedCalls += 1;
        this.enterBudgetStop(permit.reason, permit.limit, permit.used);
        if (this.budgetDeniedCalls > 10) {
          void this.ctx.getSession()?.abort().catch(() => undefined);
        }
        return {
          content: [
            {
              type: "text" as const,
              text:
                `budget_exhausted: ${permit.reason === "tool_calls" ? `工具调用已达 ${permit.limit} 次上限` : `运行时长已达 ${Math.round(permit.limit / 1000)}s 上限`}。` +
                "所有工具已禁用，禁止继续检索或调用工具；请立即基于已有证据输出最终交付物。\n" +
                this.budgetWrapUpRequirement(),
            },
          ],
          details: {},
        };
      };
      return { ...def, execute: wrapped as NonNullable<ToolDefinition["execute"]> };
    });
  }

  armRequestWatchdog(): void {
    this.clearRequestWatchdog();
    const timeoutMs = this.requestTimeoutMs;
    if (timeoutMs === undefined || timeoutMs <= 0) return;
    const ms = Math.max(1_000, timeoutMs);
    const arm = (): void => {
      if (this.ctx.getSession() === null) return;
      this.clearRequestWatchdog();
      const timer = setTimeout(() => {
        const session = this.ctx.getSession();
        if (!session) return;
        this.watchdogAborted = true;
        void session.abort().catch(() => undefined);
        this.ctx.getHooks()?.onStreamDelta?.({
          nodeUid: this.ctx.nodeUid,
          entry: this.ctx.getEntry(),
          channel: "thinking",
          delta: `\n[单次模型请求超过 ${Math.round(ms / 1000)}s 无响应，已取消]\n`,
          elapsedMs: Date.now() - this.ctx.getExecStartedAt(),
        });
      }, ms);
      timer.unref?.();
      this.requestWatchdog = timer;
    };
    this.rearmWatchdogFn = arm;
    arm();
  }

  clearRequestWatchdog(): void {
    if (this.requestWatchdog !== null) {
      clearTimeout(this.requestWatchdog);
      this.requestWatchdog = null;
    }
  }
}
