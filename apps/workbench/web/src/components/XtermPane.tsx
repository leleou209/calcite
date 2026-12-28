/**
 * 单个真终端 PTY 渲染器（基于 @xterm/xterm + FitAddon + WebLinksAddon + Unicode11Addon）。
 *
 * - 接入由父层 TerminalDock 托管的单一多路复用 SSE 通道（0 额外连接），支持 9/16+ 格并发稳定运行；
 * - 严格 FIFO 串行微批写入（`createOrderedTerminalWriter`），同时接管 `onData` 与 `onBinary`，消除高速输入/鼠标追踪乱序；
 * - Windows 中文 IME 组合态守卫：阻止 `CompositionHelper.keydown` 提前刷出预输入拼音与尾随 Enter 误提交，并清理残留 textarea 文本；
 * - 精细滚轮处理（`attachCustomWheelEventHandler`）：支持 Pi 等全屏 TUI 的 SGR 1006 鼠标滚轮与备用屏方向键回退，补齐 xterm 6.0.0 小步长丢失与外层防穿透；
 * - 智能剪贴板：`Ctrl+C` 有选区时复制、无选区时发真 SIGINT (`\x03`)，`Ctrl+V` 走 `term.paste()` 遵循 Bracketed Paste（`?2004h`）。
 */
import { memo, useEffect, useRef, type CSSProperties } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import "@xterm/xterm/css/xterm.css";
import type { DaemonTransport, TerminalStreamEvent } from "../api/transport.ts";
import { dispatchOpenWorkspaceFile, parseWorkspaceFileRef } from "../features/editor-kernels/editor-ai-events.ts";
import type { TerminalXtermTheme } from "../lib/terminal-grid-model.ts";
import {
  createOrderedTerminalWriter,
  createWheelStepAccumulator,
  encodeAlternateScrollSequence,
  encodeSgrWheelSequence,
  isActiveImeCompositionKey,
  isImeRelatedKeyEvent,
  isTrailingCompositionCommitKey,
} from "../lib/xterm-input-helpers.ts";

export interface XtermPaneProps {
  sessionId: string;
  transport: DaemonTransport;
  /** 订阅父层共享多路复用终端流（避免每格单独占 1 条 HTTP/1.1 SSE 连接）。 */
  subscribeStream: (sessionId: string, listener: (ev: TerminalStreamEvent) => void) => () => void;
  xtermTheme: TerminalXtermTheme;
  fontSize: number;
  fontFamily: string;
  scrollback?: number;
  active: boolean;
  onFocus: () => void;
  onResizeReport?: (cols: number, rows: number) => void;
  onExit?: (exitCode: number) => void;
}

function isWindowsHost(): boolean {
  if (typeof window !== "undefined" && window.calciteDesktop?.platform) {
    return window.calciteDesktop.platform === "win32";
  }
  if (typeof navigator !== "undefined") {
    return /Windows/i.test(navigator.userAgent || navigator.platform || "");
  }
  return false;
}

export const XtermPane = memo(function XtermPane({
  sessionId,
  transport,
  subscribeStream,
  xtermTheme,
  fontSize,
  fontFamily,
  scrollback = 5000,
  active,
  onFocus,
  onResizeReport,
  onExit,
}: XtermPaneProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const syncFitRef = useRef<(() => void) | null>(null);
  const transportRef = useRef(transport);
  transportRef.current = transport;
  const subscribeRef = useRef(subscribeStream);
  subscribeRef.current = subscribeStream;
  const onFocusRef = useRef(onFocus);
  onFocusRef.current = onFocus;
  const onResizeRef = useRef(onResizeReport);
  onResizeRef.current = onResizeReport;
  const onExitRef = useRef(onExit);
  onExitRef.current = onExit;

  const effectiveScrollback = Math.max(1000, Math.min(20_000, Math.round(scrollback)));

  // 初始化 xterm 实例 + 多路复用流订阅 + 初始缓冲回放 + ResizeObserver
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const winHost = isWindowsHost();
    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: "bar",
      scrollback: effectiveScrollback,
      fontSize,
      fontFamily,
      lineHeight: 1.25,
      allowProposedApi: true,
      theme: xtermTheme,
      ...(winHost
        ? {
            windowsPty: {
              backend: "conpty" as const,
              buildNumber: 22621,
            },
          }
        : {}),
    });
    const fitAddon = new FitAddon();
    const linksAddon = new WebLinksAddon();
    const unicode11Addon = new Unicode11Addon();
    term.loadAddon(fitAddon);
    term.loadAddon(linksAddon);
    term.loadAddon(unicode11Addon);
    const fileLinkDisposable = term.registerLinkProvider({
      provideLinks(bufferLineNumber, callback) {
        const lineText = term.buffer.active.getLine(bufferLineNumber - 1)?.translateToString(true) ?? "";
        if (!lineText) {
          callback(undefined);
          return;
        }
        const matches: Array<{
          range: { start: { x: number; y: number }; end: { x: number; y: number } };
          text: string;
          activate: () => void;
        }> = [];
        const re = /(?:^|[\s([{'"])((?:\.?\.?\/)?[a-zA-Z0-9_.\-/\\]+\.[a-zA-Z0-9]{1,10}(?::\d+(?::\d+)?|#L\d+))/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(lineText)) !== null) {
          const token = m[1];
          if (!token) continue;
          const parsed = parseWorkspaceFileRef(token);
          if (!parsed) continue;
          const startCol = m.index + m[0].length - token.length + 1;
          matches.push({
            text: token,
            range: {
              start: { x: startCol, y: bufferLineNumber },
              end: { x: startCol + token.length - 1, y: bufferLineNumber },
            },
            activate: () => {
              dispatchOpenWorkspaceFile({ path: parsed.path, line: parsed.line });
            },
          });
        }
        callback(matches.length > 0 ? matches : undefined);
      },
    });
    try {
      term.unicode.activeVersion = "11";
    } catch (err) {
      console.debug("[xterm-pane] unicode11 activation failed:", err);
    }
    term.open(host);

    termRef.current = term;
    fitRef.current = fitAddon;

    // 严格 FIFO 串行微批写入器：防止高速打字/IME/1003h 鼠标移动引发 HTTP POST 乱序与连接池拥塞
    const writer = createOrderedTerminalWriter(
      (data) => transportRef.current.rpc("terminal.write", { sessionId, data }),
      { batchDelayMs: 4 },
    );

    // 跟踪目标 TUI（如 Pi / vim）是否开启了 SGR 1006 鼠标编码（不消费 CSI，返回 false 交由 xterm 原样处理）
    let sgrMouseEnabled = false;
    const csiSetDisposable = term.parser.registerCsiHandler({ prefix: "?", final: "h" }, (params) => {
      for (const p of params) {
        if (p === 1006) sgrMouseEnabled = true;
      }
      return false;
    });
    const csiResetDisposable = term.parser.registerCsiHandler({ prefix: "?", final: "l" }, (params) => {
      for (const p of params) {
        if (p === 1006) sgrMouseEnabled = false;
      }
      return false;
    });

    // 中文 IME 组合态追踪：在 capture 阶段记录真实组合周期，并在提交后清理 textarea 残留文本
    let isComposing = false;
    let lastCompositionEndAt = 0;
    let textareaCleanTimer: ReturnType<typeof setTimeout> | null = null;
    const textarea = term.textarea;

    const onCompStart = (): void => {
      isComposing = true;
      if (textareaCleanTimer !== null) {
        clearTimeout(textareaCleanTimer);
        textareaCleanTimer = null;
      }
    };
    const onCompUpdate = (): void => {
      isComposing = true;
    };
    const onCompEnd = (): void => {
      isComposing = false;
      lastCompositionEndAt = Date.now();
      if (textareaCleanTimer !== null) clearTimeout(textareaCleanTimer);
      textareaCleanTimer = setTimeout(() => {
        textareaCleanTimer = null;
        if (!isComposing && textarea && textarea.value.length > 0) {
          textarea.value = "";
        }
      }, 36);
    };

    if (textarea) {
      textarea.addEventListener("compositionstart", onCompStart, true);
      textarea.addEventListener("compositionupdate", onCompUpdate, true);
      textarea.addEventListener("compositionend", onCompEnd, true);
    }

    let lastCols = 0;
    let lastRows = 0;
    const syncFit = (): void => {
      try {
        if (host.clientWidth < 30 || host.clientHeight < 24) return;
        fitAddon.fit();
        const { cols, rows } = term;
        if (cols > 0 && rows > 0 && (cols !== lastCols || rows !== lastRows)) {
          lastCols = cols;
          lastRows = rows;
          onResizeRef.current?.(cols, rows);
          void transportRef.current.rpc("terminal.resize", { sessionId, cols, rows }).catch(() => undefined);
        }
      } catch (err) {
        console.debug("[xterm-pane] fit skipped while container hidden:", err);
      }
    };
    syncFitRef.current = syncFit;

    const initRaf = requestAnimationFrame(syncFit);

    let resizeRaf: number | null = null;
    const ro = new ResizeObserver(() => {
      if (resizeRaf !== null) return;
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = null;
        syncFit();
      });
    });
    ro.observe(host);

    // 精准鼠标滚轮控制：解决 xterm 6.0.0 小步长丢失与 Pi/备用屏滚轮响应问题
    const wheelAcc = createWheelStepAccumulator({ linesPerStep: 1.5, maxStepsPerEvent: 6 });
    term.attachCustomWheelEventHandler((ev: WheelEvent) => {
      const screenEl = host.querySelector(".xterm-screen") as HTMLElement | null;
      const rect = screenEl?.getBoundingClientRect();
      const cellH = rect && term.rows > 0 ? rect.height / term.rows : Math.max(14, Math.round(term.options.fontSize ?? fontSize) * 1.25);
      const cellW = rect && term.cols > 0 ? rect.width / term.cols : 8;
      const mouseMode = term.modes.mouseTrackingMode;

      // 1) TUI 启用了 SGR 1006 鼠标模式（如 Pi 全屏模式）：用精细累计器直接发标准 SGR 滚轮序列
      if (mouseMode !== "none" && sgrMouseEnabled) {
        ev.preventDefault();
        ev.stopPropagation();
        const consumed = wheelAcc.consume(ev, cellH);
        if (!consumed) return false;
        const col = rect ? Math.max(1, Math.min(term.cols, Math.ceil((ev.clientX - rect.left) / Math.max(1, cellW)))) : 1;
        const row = rect ? Math.max(1, Math.min(term.rows, Math.ceil((ev.clientY - rect.top) / Math.max(1, cellH)))) : 1;
        const seq = encodeSgrWheelSequence(consumed.direction, col, row, {
          shift: ev.shiftKey,
          alt: ev.altKey,
          ctrl: ev.ctrlKey,
        });
        writer.enqueue(seq.repeat(consumed.steps));
        return false;
      }

      // 2) TUI 启用了传统非 SGR 鼠标模式（X10/VT200）：交由 xterm 内部编码并经 onBinary 发出，同时阻止外层滚动
      if (mouseMode !== "none") {
        ev.stopPropagation();
        return true;
      }

      // 3) 备用屏但未开鼠标追踪（如 less / man / vim 键盘态）：将滚轮翻译为方向键并阻断外层滚动穿透
      if (term.buffer.active.type === "alternate") {
        ev.preventDefault();
        ev.stopPropagation();
        const consumed = wheelAcc.consume(ev, cellH);
        if (consumed) {
          writer.enqueue(
            encodeAlternateScrollSequence(
              consumed.direction,
              term.modes.applicationCursorKeysMode,
              consumed.steps,
            ),
          );
        }
        return false;
      }

      // 4) 普通 Shell 主屏：交由 xterm 自身滚动 scrollback，阻断向父容器冒泡
      ev.stopPropagation();
      return true;
    });

    // 智能剪贴板 + 中文 IME 组合态保护 + 全局网格快捷键放行
    term.attachCustomKeyEventHandler((ev: KeyboardEvent) => {
      // 活跃中文 IME 预输入期间，返回 false 阻止 xterm CompositionHelper.keydown 提前刷出未确认拼音
      if (isActiveImeCompositionKey(ev, isComposing)) {
        return false;
      }
      // 拦截刚结束选词瞬间 Windows IME 偶发尾随 Enter 导致误提交
      if (isTrailingCompositionCommitKey(ev, lastCompositionEndAt)) {
        return false;
      }
      // 非组合态单键 IME 标点（keyCode 229）：直接交由 xterm 原生处理，跳过下方自定义快捷键
      if (isImeRelatedKeyEvent(ev, isComposing)) {
        return true;
      }

      const mod = ev.ctrlKey || ev.metaKey;
      if (mod && ev.shiftKey && ev.key.toLowerCase() === "m") return false;
      if (ev.altKey && ev.key.startsWith("Arrow")) return false;
      if (ev.type === "keydown" && mod && ev.key.toLowerCase() === "c") {
        if (ev.shiftKey || term.hasSelection()) {
          const sel = term.getSelection();
          if (sel) {
            void navigator.clipboard?.writeText(sel).catch(() => undefined);
            term.clearSelection();
            return false;
          }
          if (ev.shiftKey) return false;
        }
      }
      if (ev.type === "keydown" && mod && ev.key.toLowerCase() === "v") {
        void navigator.clipboard
          ?.readText()
          .then((text) => {
            if (text) {
              // 走 term.paste() 自动遵循 Bracketed Paste (?2004h)，避免多行粘贴被当成逐行回车执行
              term.paste(text);
            }
          })
          .catch(() => undefined);
        return false;
      }
      return true;
    });

    // 回放期间抑制 xterm 自动发出的终端能力查询应答（如 DA1/DSR），避免把 [?1;2c 打进运行中的命令行
    let isReplaying = false;

    const dataDisposable = term.onData((data) => {
      if (isReplaying) return;
      writer.enqueue(data);
    });
    const binaryDisposable = term.onBinary((data) => {
      if (isReplaying) return;
      writer.enqueue(data);
    });

    // Step 1：先挂多路复用实时监听（hydration 期间缓冲入队，按 seq 严格去重，绝不丢首帧提示符）
    let disposed = false;
    let hydrated = false;
    let lastAppliedSeq = 0;
    const pendingFrames: TerminalStreamEvent[] = [];

    const writeReplaySafely = (buf: string, onDone?: () => void): void => {
      if (!buf) {
        onDone?.();
        return;
      }
      isReplaying = true;
      term.write(buf, () => {
        isReplaying = false;
        onDone?.();
      });
    };

    const applyFrame = (frame: TerminalStreamEvent): void => {
      if (frame.type === "replay") {
        sgrMouseEnabled = false;
        term.reset();
        if (frame.data) writeReplaySafely(frame.data);
        if (frame.seq > lastAppliedSeq) lastAppliedSeq = frame.seq;
      } else if (frame.type === "data") {
        if (frame.seq > 0 && frame.seq <= lastAppliedSeq) return;
        if (frame.data) term.write(frame.data);
        if (frame.seq > lastAppliedSeq) lastAppliedSeq = frame.seq;
      } else if (frame.type === "clear") {
        term.clear();
        if (frame.seq > lastAppliedSeq) lastAppliedSeq = frame.seq;
      } else if (frame.type === "exit") {
        sgrMouseEnabled = false;
        onExitRef.current?.(frame.exitCode ?? 0);
      }
    };

    const unsub = subscribeRef.current(sessionId, (frame) => {
      if (disposed) return;
      if (!hydrated) {
        pendingFrames.push(frame);
        return;
      }
      applyFrame(frame);
    });

    const finishHydration = (): void => {
      if (disposed) return;
      hydrated = true;
      const queued = pendingFrames.splice(0, pendingFrames.length);
      for (const frame of queued) applyFrame(frame);
    };

    // Step 2：一次性拉取已有输出缓冲，再按 seq > rawSeq 原子排空队列
    void transportRef.current
      .rpc<{ rawBuffer?: string; rawSeq?: number; chunks?: Array<{ text: string }> }>("terminal.read", {
        sessionId,
      })
      .then((res) => {
        if (disposed) return;
        if (res?.rawBuffer) {
          if (typeof res.rawSeq === "number" && res.rawSeq > lastAppliedSeq) {
            lastAppliedSeq = res.rawSeq;
          }
          writeReplaySafely(res.rawBuffer, finishHydration);
          return;
        }
        if (Array.isArray(res?.chunks) && res.chunks.length > 0) {
          const joined = res.chunks.map((c) => c.text.replace(/\n/g, "\r\n")).join("");
          writeReplaySafely(joined, finishHydration);
          return;
        }
        finishHydration();
      })
      .catch(() => {
        finishHydration();
      });

    return () => {
      disposed = true;
      syncFitRef.current = null;
      cancelAnimationFrame(initRaf);
      if (resizeRaf !== null) cancelAnimationFrame(resizeRaf);
      if (textareaCleanTimer !== null) clearTimeout(textareaCleanTimer);
      if (textarea) {
        textarea.removeEventListener("compositionstart", onCompStart, true);
        textarea.removeEventListener("compositionupdate", onCompUpdate, true);
        textarea.removeEventListener("compositionend", onCompEnd, true);
      }
      ro.disconnect();
      unsub();
      csiSetDisposable.dispose();
      csiResetDisposable.dispose();
      fileLinkDisposable.dispose();
      dataDisposable.dispose();
      binaryDisposable.dispose();
      writer.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  // 动态响应主题、字号、字体、回滚行数变更（零重连、零清屏，并同步最新 cols/rows 给 ConPTY）
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.theme = xtermTheme;
    term.options.fontSize = fontSize;
    term.options.fontFamily = fontFamily;
    term.options.scrollback = effectiveScrollback;
    const raf = requestAnimationFrame(() => {
      syncFitRef.current?.();
    });
    return () => cancelAnimationFrame(raf);
  }, [xtermTheme, fontSize, fontFamily, effectiveScrollback]);

  // 聚焦当前活跃格（不打断已聚焦的同一 textarea）
  useEffect(() => {
    if (active) {
      const t = setTimeout(() => {
        try {
          const term = termRef.current;
          if (term && term.textarea && document.activeElement !== term.textarea) {
            term.focus();
          }
        } catch (err) {
          console.debug("[xterm-pane] deferred focus failed:", err);
        }
      }, 20);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [active]);

  const hostStyle: CSSProperties = {
    ["--tg-xterm-bg" as string]: xtermTheme.background ?? "var(--surface-1)",
    ["--tg-xterm-fg" as string]: xtermTheme.foreground ?? "var(--text-1)",
  };

  return (
    <div
      ref={hostRef}
      className="tg-xterm-host"
      style={hostStyle}
      data-testid={`xterm-pane-${sessionId}`}
      onMouseDown={() => {
        onFocusRef.current();
        try {
          const term = termRef.current;
          if (term && (!term.textarea || document.activeElement !== term.textarea)) {
            term.focus();
          }
        } catch (err) {
          console.debug("[xterm-pane] pointer focus failed:", err);
        }
      }}
    />
  );
});
