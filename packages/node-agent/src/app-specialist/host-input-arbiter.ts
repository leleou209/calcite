/**
 * @calcite/node-agent/app-specialist —— 宿主机物理键鼠/焦点全局时间片仲裁锁（HostInputArbiter）。
 *
 * 解决单 Windows 会话多黑盒专员并发防撞车：
 * - 后台读屏（PrintWindow / WGC / UIA）与大模型推理保持 100% 无锁并发（占总耗时 95%+）；
 * - 真正需要触碰物理鼠标、键盘焦点或剪贴板的短时原子动作（~20–50ms）统一向本仲裁锁申请时间片，
 *   串行执行并立刻释放，彻底杜绝多个专员或接管模式同时抢光标/焦点导致点串窗口。
 */

export interface HostInputArbiterStats {
  activeOwner: string | null;
  pendingCount: number;
  totalAcquisitions: number;
  totalWaitMs: number;
  maxHoldMs: number;
}

interface Waiter {
  owner: string;
  enqueuedAt: number;
  resolve: () => void;
  reject: (err: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

export class HostInputArbiter {
  private locked = false;
  private activeOwner: string | null = null;
  private activeSince = 0;
  private readonly queue: Waiter[] = [];
  private totalAcquisitions = 0;
  private totalWaitMs = 0;
  private maxHoldMs = 0;

  getStats(): HostInputArbiterStats {
    return {
      activeOwner: this.activeOwner,
      pendingCount: this.queue.length,
      totalAcquisitions: this.totalAcquisitions,
      totalWaitMs: this.totalWaitMs,
      maxHoldMs: this.maxHoldMs,
    };
  }

  async withLock<T>(
    owner: string,
    fn: () => Promise<T>,
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<T> {
    if (opts?.signal?.aborted) {
      throw new Error(`host_input_arbiter_aborted:${owner}`);
    }

    const waitStarted = Date.now();
    if (this.locked) {
      await new Promise<void>((resolve, reject) => {
        const waiter: Waiter = {
          owner,
          enqueuedAt: waitStarted,
          resolve,
          reject,
          ...(opts?.signal ? { signal: opts.signal } : {}),
        };
        let timer: ReturnType<typeof setTimeout> | null = null;
        const cleanup = () => {
          if (timer) clearTimeout(timer);
          if (waiter.signal && waiter.onAbort) {
            waiter.signal.removeEventListener("abort", waiter.onAbort);
          }
        };
        const origResolve = waiter.resolve;
        waiter.resolve = () => {
          cleanup();
          origResolve();
        };
        const origReject = waiter.reject;
        waiter.reject = (err: Error) => {
          cleanup();
          origReject(err);
        };
        if (opts?.signal) {
          waiter.onAbort = () => {
            const idx = this.queue.indexOf(waiter);
            if (idx >= 0) this.queue.splice(idx, 1);
            waiter.reject(new Error(`host_input_arbiter_aborted:${owner}`));
          };
          opts.signal.addEventListener("abort", waiter.onAbort, { once: true });
        }
        if (opts?.timeoutMs && opts.timeoutMs > 0) {
          timer = setTimeout(() => {
            const idx = this.queue.indexOf(waiter);
            if (idx >= 0) this.queue.splice(idx, 1);
            waiter.reject(new Error(`host_input_arbiter_timeout:${owner}`));
          }, opts.timeoutMs);
        }
        this.queue.push(waiter);
      });
    } else {
      this.locked = true;
    }

    this.activeOwner = owner;
    this.activeSince = Date.now();
    this.totalAcquisitions += 1;
    this.totalWaitMs += Math.max(0, this.activeSince - waitStarted);

    try {
      return await fn();
    } finally {
      const holdMs = Math.max(0, Date.now() - this.activeSince);
      if (holdMs > this.maxHoldMs) this.maxHoldMs = holdMs;
      this.activeOwner = null;
      this.activeSince = 0;
      const next = this.queue.shift();
      if (next) {
        next.resolve();
      } else {
        this.locked = false;
      }
    }
  }
}

/** 物理键鼠/前台焦点写入类 cua-driver 工具名判定（纯读屏工具不加锁，保持 100% 并发）。 */
const PHYSICAL_INPUT_TOOL_RE =
  /(?:^|__)(?:click|double_click|right_click|drag|type_text|press_key|hotkey|scroll|run_steps|run_script|clipboard_write|bring_to_front|set_window_frame|invoke_menu|move_cursor)$/i;

export function isPhysicalHostInputTool(toolName: string): boolean {
  return PHYSICAL_INPUT_TOOL_RE.test(toolName.trim());
}
