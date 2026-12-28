/**
 * 内置终端输入、IME 组合态、滚轮与严格保序写入纯逻辑工具（零 DOM 依赖，可被 Node 原生单测直接运行）。
 *
 * 解决四大底层痛点：
 * 1. Windows 中文 IME 组合态防提前刷出预输入字词与尾随 Enter 误提交；
 * 2. `@xterm/xterm@6.0.0` 部分滚轮位移丢失与备用屏/SGR 鼠标滚轮（Pi / vim / less）精准编码；
 * 3. `terminal.write` 并发 HTTP RPC 乱序与全鼠标移动（1003h）洪泛：提供严格 FIFO 串行微批合并队列；
 * 4. 组合态全局快捷键防误触发（Esc / Ctrl+1..9 / Alt+Arrow）。
 */

export interface KeyEventLike {
  type?: string;
  key?: string;
  keyCode?: number;
  isComposing?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

export interface WheelEventLike {
  deltaY: number;
  deltaMode?: number;
  shiftKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
}

/**
 * 判断键盘事件是否处于活跃 IME 预输入组合态（应禁止 xterm CompositionHelper.keydown 提前刷出预输入）。
 * 注意：非组合态下的单键 `keyCode === 229`（如中文标点 `，` `。`）不在此返回 true，
 * 以便交给 xterm 自身的 `_handleAnyTextareaChanges()` 正常上屏。
 */
export function isActiveImeCompositionKey(ev: KeyEventLike, composing: boolean): boolean {
  return Boolean(composing || ev.isComposing);
}

/**
 * 判断键盘事件是否属于 IME 输入范畴（含 `keyCode === 229` 与 `key === "Process"`），
 * 用于全局快捷键（Esc / Ctrl+1..9 / Alt+Arrow / Ctrl+C/V）前置避让。
 */
export function isImeRelatedKeyEvent(ev: KeyEventLike, composing: boolean): boolean {
  return Boolean(composing || ev.isComposing || ev.keyCode === 229 || ev.key === "Process");
}

/**
 * 判断 `compositionend` 刚结束瞬间紧随其后的尾随确认键（如 Windows IME 选词回车），
 * 避免确认中文选词时的 Enter 误触发命令提交。
 */
export function isTrailingCompositionCommitKey(
  ev: KeyEventLike,
  lastCompositionEndAt: number,
  now = Date.now(),
  graceWindowMs = 30,
): boolean {
  if (lastCompositionEndAt <= 0 || now - lastCompositionEndAt > graceWindowMs) return false;
  if (ev.type && ev.type !== "keydown") return false;
  return ev.key === "Enter" || ev.key === "Process" || ev.keyCode === 229;
}

/**
 * 编码 SGR 1006 鼠标滚轮转义序列（`\x1b[<code;col;rowM`）。
 * - button 64 = Wheel Up，65 = Wheel Down；
 * - 修饰键位：Shift(+4)、Alt(+8)、Ctrl(+16)。
 */
export function encodeSgrWheelSequence(
  direction: "up" | "down",
  col: number,
  row: number,
  mods?: { shift?: boolean; alt?: boolean; ctrl?: boolean },
): string {
  const safeCol = Math.max(1, Math.floor(Number.isFinite(col) ? col : 1));
  const safeRow = Math.max(1, Math.floor(Number.isFinite(row) ? row : 1));
  let code = direction === "up" ? 64 : 65;
  if (mods?.shift) code += 4;
  if (mods?.alt) code += 8;
  if (mods?.ctrl) code += 16;
  return `\x1b[<${code};${safeCol};${safeRow}M`;
}

/**
 * 编码备用屏（未启用鼠标追踪时）滚轮回退方向键序列（`\x1b[A`/`\x1b[B` 或 Application Cursor `\x1bOA`/`\x1bOB`）。
 */
export function encodeAlternateScrollSequence(
  direction: "up" | "down",
  applicationCursorKeys: boolean,
  steps = 1,
): string {
  const count = Math.max(1, Math.min(12, Math.floor(steps)));
  const prefix = applicationCursorKeys ? "\x1bO" : "\x1b[";
  const code = direction === "up" ? "A" : "B";
  return `${prefix}${code}`.repeat(count);
}

export interface WheelStepAccumulator {
  consume(ev: WheelEventLike, cellHeightPx?: number, now?: number): { direction: "up" | "down"; steps: number } | null;
  reset(): void;
}

/**
 * 精细滚轮步长累计器：
 * - 统一归一化 `DOM_DELTA_PIXEL`(0) / `DOM_DELTA_LINE`(1) / `DOM_DELTA_PAGE`(2)；
 * - 累计小步长触控板或高精滚轮残余位移（补齐 xterm 6.0.0 丢小步长问题）；
 * - 方向反转或停顿超过 260ms 时清空残余，避免反向回弹。
 */
export function createWheelStepAccumulator(opts?: {
  linesPerStep?: number;
  maxStepsPerEvent?: number;
  idleResetMs?: number;
}): WheelStepAccumulator {
  const linesPerStep = Math.max(0.5, opts?.linesPerStep ?? 1.5);
  const maxStepsPerEvent = Math.max(1, opts?.maxStepsPerEvent ?? 6);
  const idleResetMs = opts?.idleResetMs ?? 260;

  let residualPx = 0;
  let lastDir = 0;
  let lastAt = 0;

  return {
    consume(ev: WheelEventLike, cellHeightPx = 18, now = Date.now()) {
      const raw = ev.deltaY;
      if (!Number.isFinite(raw) || raw === 0) return null;
      const lineH = Math.max(12, Math.min(48, Number.isFinite(cellHeightPx) && cellHeightPx > 0 ? cellHeightPx : 18));
      const mode = ev.deltaMode ?? 0;
      const deltaPx = mode === 1 ? raw * lineH : mode === 2 ? raw * lineH * 12 : raw;
      const dir = deltaPx < 0 ? -1 : 1;

      if ((lastDir !== 0 && lastDir !== dir) || (lastAt > 0 && now - lastAt > idleResetMs)) {
        residualPx = 0;
      }
      lastDir = dir;
      lastAt = now;

      const stepPx = Math.max(24, lineH * linesPerStep);
      residualPx += deltaPx;
      const absSteps = Math.floor(Math.abs(residualPx) / stepPx);
      if (absSteps <= 0) return null;

      residualPx -= dir * absSteps * stepPx;
      const steps = Math.min(maxStepsPerEvent, absSteps);
      return {
        direction: dir < 0 ? "up" : "down",
        steps,
      };
    },
    reset() {
      residualPx = 0;
      lastDir = 0;
      lastAt = 0;
    },
  };
}

export interface OrderedTerminalWriter {
  enqueue(chunk: string): void;
  flushNow(): void;
  dispose(): void;
  pendingLength(): number;
}

/**
 * 严格 FIFO 串行微批写入器：
 * - 同一时刻最多 1 个 `terminal.write` RPC 在途，彻底消除并发 HTTP POST 乱序导致的字符颠倒与 ANSI 序列撕裂；
 * - 在途期间继续到达的按键/SGR 鼠标事件自动合并为下一批，避免 1003h 鼠标移动打爆浏览器 6 连接池。
 */
export function createOrderedTerminalWriter(
  send: (data: string) => Promise<unknown>,
  opts?: { batchDelayMs?: number; maxChunkChars?: number },
): OrderedTerminalWriter {
  const batchDelayMs = Math.max(0, opts?.batchDelayMs ?? 4);
  const maxChunkChars = Math.max(1024, opts?.maxChunkChars ?? 32_768);
  let buffer = "";
  let inFlight = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const pump = (): void => {
    if (disposed || inFlight || buffer.length === 0) return;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    const batch = buffer.length > maxChunkChars ? buffer.slice(0, maxChunkChars) : buffer;
    buffer = buffer.slice(batch.length);
    inFlight = true;
    void Promise.resolve(send(batch))
      .catch(() => undefined)
      .finally(() => {
        inFlight = false;
        if (!disposed && buffer.length > 0) {
          pump();
        }
      });
  };

  return {
    enqueue(chunk: string) {
      if (disposed || !chunk) return;
      buffer += chunk;
      if (inFlight) return;
      if (batchDelayMs === 0) {
        pump();
      } else if (timer === null) {
        timer = setTimeout(() => {
          timer = null;
          pump();
        }, batchDelayMs);
      }
    },
    flushNow() {
      pump();
    },
    dispose() {
      disposed = true;
      buffer = "";
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
    pendingLength() {
      return buffer.length;
    },
  };
}
