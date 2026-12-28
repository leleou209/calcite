/**
 * Electron 桌面端直连 IPC 传输层（ElectronIpcTransport）。
 *
 * 与 DaemonClient 共用同一 `DaemonTransport` 契约：
 * - RPC 经 `window.calciteDesktop.rpc(method, params)` 直达主进程内存中的 `router.dispatch`，
 *   零 HTTP 往返、零序列化瓶颈、不占 Chromium HTTP/1.1 连接池；
 * - 实时事件流（run / graph / assistant / terminal）经 `subOpen` / `subClose` / `onSubEvent`
 *   直挂主进程 `DaemonEventHub`，零 SSE 套接字占用，支持任意数量终端格并发；
 * - 错误完整还原为 `DaemonError`（保留 `httpStatus` / `code` / `domainCode` / `data`），
 *   对上层 `withModelGuard`、409 冲突弹窗、422 模型引导卡与所有页面组件 100% 透明。
 */
import type {
  AssistantMessage,
  AssistantStreamEvent,
  DaemonTransport,
  RunSubscription,
  SubscribeAssistantOptions,
  SubscribeOptions,
  TerminalStreamEvent,
  TransportEvent,
} from "./transport.ts";
import { DaemonError, parseAssistantEvent, type FetchLike, type MediaTicket } from "./daemon-client.ts";
import type { DesktopIpcSubKind, DirectDesktopIpcBridge } from "../lib/desktop-bridge.ts";

export type ElectronIpcBridgeSlice = Pick<
  DirectDesktopIpcBridge,
  "rpc" | "subOpen" | "subClose" | "onSubEvent"
>;

export interface ElectronIpcTransportOptions {
  bridge: ElectronIpcBridgeSlice;
  /** 同源本地 HTTP 地址（仅用于兼容层 `issueMediaTicket`；媒体资源本身由内核自动注头）。 */
  baseUrl?: string;
  token?: string;
  fetchImpl?: FetchLike;
  /** 订阅打开失败时的重连延迟（毫秒），默认 1000ms。 */
  retryDelayMs?: number;
}

let ipcSubSeq = 0;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeTransportEvent(raw: unknown): TransportEvent | null {
  if (!isRecord(raw) || typeof raw.type !== "string") return null;
  const ephemeral = raw.ephemeral === true;
  if (!ephemeral && typeof raw.seq !== "number") return null;
  const seq = typeof raw.seq === "number" ? raw.seq : 0;
  return {
    seq,
    type: raw.type,
    ...(typeof raw.nodeId === "string" ? { nodeId: raw.nodeId } : {}),
    ...(typeof raw.edgeId === "string" ? { edgeId: raw.edgeId } : {}),
    ...(typeof raw.timestamp === "number" ? { timestamp: raw.timestamp } : {}),
    ...(isRecord(raw.data) ? { data: raw.data } : {}),
    ...(ephemeral ? { ephemeral: true } : {}),
  };
}

const ASSISTANT_EVENT_TYPES = new Set<AssistantStreamEvent["type"]>([
  "assistant_text_delta",
  "assistant_thinking_delta",
  "assistant_tool_start",
  "assistant_tool_end",
  "assistant_clarification",
  "assistant_proposal_ready",
  "assistant_turn_done",
  "assistant_turn_error",
]);

function normalizeAssistantEvent(raw: unknown): AssistantStreamEvent | null {
  if (typeof raw === "string") return parseAssistantEvent(raw);
  if (!isRecord(raw) || typeof raw.type !== "string") return null;
  if (!ASSISTANT_EVENT_TYPES.has(raw.type as AssistantStreamEvent["type"])) return null;
  const threadId = typeof raw.threadId === "string" ? raw.threadId : "";
  const turnId = typeof raw.turnId === "string" ? raw.turnId : "";
  if (!threadId || !turnId) return null;
  const payload = isRecord(raw.data) ? raw.data : raw;
  return {
    type: raw.type as AssistantStreamEvent["type"],
    threadId,
    turnId,
    ...(typeof payload.delta === "string" ? { delta: payload.delta } : {}),
    ...(typeof payload.callId === "string" ? { callId: payload.callId } : {}),
    ...(typeof payload.tool === "string" ? { tool: payload.tool } : {}),
    ...(typeof payload.args === "string" ? { args: payload.args } : {}),
    ...(typeof payload.summary === "string" ? { summary: payload.summary } : {}),
    ...(typeof payload.isError === "boolean" ? { isError: payload.isError } : {}),
    ...(typeof payload.question === "string" ? { question: payload.question } : {}),
    ...(Array.isArray(payload.options)
      ? { options: payload.options.filter((item): item is string => typeof item === "string") }
      : {}),
    ...(typeof payload.allowFreeText === "boolean" ? { allowFreeText: payload.allowFreeText } : {}),
    ...(isRecord(payload.proposal)
      ? { proposal: payload.proposal as unknown as AssistantStreamEvent["proposal"] }
      : {}),
    ...(isRecord(payload.message) ? { message: payload.message as unknown as AssistantMessage } : {}),
    ...(typeof payload.domainCode === "string" ? { domainCode: payload.domainCode } : {}),
    ...(typeof payload.error === "string" ? { error: payload.error } : {}),
  };
}

function normalizeTerminalEvent(raw: unknown): TerminalStreamEvent | null {
  if (typeof raw === "string") {
    try {
      return normalizeTerminalEvent(JSON.parse(raw));
    } catch {
      return null;
    }
  }
  if (!isRecord(raw) || typeof raw.type !== "string" || typeof raw.sessionId !== "string") {
    return null;
  }
  const type = raw.type;
  if (type !== "replay" && type !== "data" && type !== "exit" && type !== "status" && type !== "clear") {
    return null;
  }
  return {
    type,
    sessionId: raw.sessionId,
    seq: typeof raw.seq === "number" ? raw.seq : 0,
    ...(typeof raw.data === "string" ? { data: raw.data } : {}),
    ...(typeof raw.exitCode === "number" ? { exitCode: raw.exitCode } : {}),
    ...(raw.status === "idle" ||
    raw.status === "running" ||
    raw.status === "exited" ||
    raw.status === "closed"
      ? { status: raw.status }
      : {}),
    ...(typeof raw.cwd === "string" ? { cwd: raw.cwd } : {}),
    ...(typeof raw.timestamp === "number" ? { timestamp: raw.timestamp } : {}),
  };
}

export class ElectronIpcTransport implements DaemonTransport {
  readonly mode = "live" as const;
  private readonly bridge: ElectronIpcBridgeSlice;
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: FetchLike;
  private readonly retryDelayMs: number;
  private readonly handlers = new Map<string, (payload: unknown) => void>();
  private readonly activeClosers = new Set<() => void>();
  private detachIpcListener: (() => void) | null = null;

  constructor(opts: ElectronIpcTransportOptions) {
    this.bridge = opts.bridge;
    this.baseUrl = (opts.baseUrl ?? "").replace(/\/+$/, "");
    this.token = opts.token ?? "";
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
    this.retryDelayMs = opts.retryDelayMs ?? 1000;
  }

  private ensureListenerAttached(): void {
    if (this.detachIpcListener) return;
    this.detachIpcListener = this.bridge.onSubEvent((msg) => {
      if (!msg || typeof msg.subId !== "string") return;
      const handler = this.handlers.get(msg.subId);
      if (handler) handler(msg.payload);
    });
  }

  private detachListenerIfIdle(): void {
    if (this.handlers.size > 0 || !this.detachIpcListener) return;
    try {
      this.detachIpcListener();
    } catch (err) {
      console.debug("[electron-ipc] detach IPC listener failed:", err);
    }
    this.detachIpcListener = null;
  }

  async rpc<T = unknown>(method: string, params: unknown = {}): Promise<T> {
    let res: Awaited<ReturnType<ElectronIpcBridgeSlice["rpc"]>>;
    try {
      res = await this.bridge.rpc(method, params);
    } catch (err) {
      throw new DaemonError(
        method,
        {
          code: -32000,
          message: `无法通过桌面 IPC 调用本地引擎：${(err as Error).message}`,
          httpStatus: 0,
        },
        0,
      );
    }
    if (!res || typeof res !== "object") {
      throw new DaemonError(
        method,
        { code: -32000, message: `IPC RPC ${method} 返回格式异常`, httpStatus: 500 },
        500,
      );
    }
    if (!res.ok) {
      const error: Record<string, unknown> = isRecord(res.error) ? res.error : {};
      const httpStatus = typeof error.httpStatus === "number" ? error.httpStatus : 500;
      throw new DaemonError(
        method,
        {
          code: typeof error.code === "number" ? error.code : -32000,
          message: typeof error.message === "string" ? error.message : `RPC ${method} 失败`,
          httpStatus,
          ...(isRecord(error.data) ? { data: error.data } : {}),
        },
        httpStatus,
      );
    }
    return res.result as T;
  }

  subscribeRun(
    runId: string,
    onEvent: (event: TransportEvent) => void,
    opts: SubscribeOptions = {},
  ): RunSubscription {
    let lastSeq = opts.afterSeq ?? 0;
    return this.openSubscription(
      "run",
      runId,
      () => lastSeq,
      (payload) => {
        const event = normalizeTransportEvent(payload);
        if (!event) return;
        if (event.ephemeral === true) {
          opts.onEphemeralEvent?.(event);
          return;
        }
        if (event.seq <= lastSeq) return;
        lastSeq = event.seq;
        onEvent(event);
      },
      opts,
    );
  }

  subscribeGraph(
    graphId: string,
    onEvent: (event: TransportEvent) => void,
    opts: SubscribeOptions = {},
  ): RunSubscription {
    let lastSeq = opts.afterSeq ?? 0;
    return this.openSubscription(
      "graph",
      graphId,
      undefined,
      (payload) => {
        const event = normalizeTransportEvent(payload);
        if (!event) return;
        if (event.ephemeral === true) {
          opts.onEphemeralEvent?.(event);
          return;
        }
        // 图级控制通道允许 seq=0 事件（如 governance_changed），仅对正序号做单调去重。
        if (event.seq > 0 && event.seq <= lastSeq) return;
        if (event.seq > lastSeq) lastSeq = event.seq;
        onEvent(event);
      },
      opts,
    );
  }

  subscribeAssistant(
    threadId: string,
    onEvent: (event: AssistantStreamEvent) => void,
    opts: SubscribeAssistantOptions = {},
  ): RunSubscription {
    return this.openSubscription(
      "assistant",
      threadId,
      undefined,
      (payload) => {
        const event = normalizeAssistantEvent(payload);
        if (event) onEvent(event);
      },
      opts,
    );
  }

  subscribeTerminal(
    sessionId: string,
    onEvent: (event: TerminalStreamEvent) => void,
    opts: SubscribeAssistantOptions = {},
  ): RunSubscription {
    return this.openSubscription(
      "terminal",
      sessionId,
      undefined,
      (payload) => {
        const event = normalizeTerminalEvent(payload);
        if (event) onEvent(event);
      },
      opts,
    );
  }

  async issueMediaTicket(): Promise<MediaTicket> {
    if (!this.baseUrl) {
      throw new DaemonError(
        "media.ticket",
        { code: -32000, message: "缺少本机 HTTP 媒体地址", httpStatus: 500 },
        500,
      );
    }
    const headers: Record<string, string> = {};
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    const res = await this.fetchImpl(`${this.baseUrl}/api/media/ticket`, {
      method: "POST",
      headers,
    });
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (!res.ok || !isRecord(body) || typeof body.ticket !== "string") {
      throw new DaemonError(
        "media.ticket",
        { code: -32000, message: `获取媒体票据失败（HTTP ${res.status}）`, httpStatus: res.status },
        res.status,
      );
    }
    const expiresAt = typeof body.expiresAt === "number" ? body.expiresAt : Date.now() + 5 * 60 * 1000;
    return { ticket: body.ticket, expiresAt };
  }

  /** 关闭当前传输实例上全部活跃 IPC 订阅（切传输或测试清理用）。 */
  dispose(): void {
    for (const close of [...this.activeClosers]) {
      close();
    }
  }

  private openSubscription(
    kind: DesktopIpcSubKind,
    id: string,
    getAfterSeq: (() => number) | undefined,
    onPayload: (payload: unknown) => void,
    opts: {
      onStatus?: (status: "connecting" | "open" | "reconnecting" | "auth_failed" | "closed") => void;
      onConnectionHealth?: (health: "connected" | "reconnecting" | "auth_failed" | "demo") => void;
    },
  ): RunSubscription {
    const subId = `ipc-sub-${++ipcSubSeq}`;
    let closed = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const clearRetry = (): void => {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    // 先挂接本地分发处理器，再发 subOpen，确保同步磁盘回放 / 终端快照帧零丢失。
    this.ensureListenerAttached();
    this.handlers.set(subId, (payload) => {
      if (!closed) onPayload(payload);
    });

    const connect = async (): Promise<void> => {
      if (closed) return;
      opts.onStatus?.("connecting");
      try {
        const res = await this.bridge.subOpen({
          subId,
          kind,
          id,
          ...(getAfterSeq ? { afterSeq: getAfterSeq() } : {}),
        });
        if (closed) {
          void this.bridge.subClose(subId).catch(() => undefined);
          return;
        }
        if (res && res.ok) {
          opts.onStatus?.("open");
          opts.onConnectionHealth?.("connected");
          return;
        }
      } catch (err) {
        console.debug("[electron-ipc] subscribe probe failed, scheduling retry:", err);
      }
      if (closed) return;
      opts.onStatus?.("reconnecting");
      opts.onConnectionHealth?.("reconnecting");
      clearRetry();
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void connect();
      }, this.retryDelayMs);
    };

    const close = (): void => {
      if (closed) return;
      closed = true;
      clearRetry();
      this.activeClosers.delete(close);
      this.handlers.delete(subId);
      this.detachListenerIfIdle();
      void this.bridge.subClose(subId).catch(() => undefined);
      opts.onStatus?.("closed");
    };

    this.activeClosers.add(close);
    void connect();
    return { close };
  }
}
