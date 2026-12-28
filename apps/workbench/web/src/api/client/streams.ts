/**
 * DaemonClient SSE subscription runners (run / graph / assistant / terminal) with backoff & ticket refresh.
 */
import type {
  AssistantStreamEvent,
  ConnectionStatus,
  RunSubscription,
  SubscribeAssistantOptions,
  SubscribeOptions,
  TerminalStreamEvent,
  TransportEvent,
} from "../transport.ts";
import type { ConnectionHealth } from "../../types.ts";
import {
  DaemonError,
  isAuthFailure,
  isRecord,
  type EventSourceFactory,
  type EventSourceLike,
  type FetchLike,
} from "./types.ts";
import {
  buildAssistantSseUrl,
  buildGraphSseUrl,
  buildSseUrl,
  parseAssistantEvent,
  parseSseEvent,
} from "./helpers.ts";

export interface DaemonStreamContext {
  readonly baseUrl: string;
  readonly token: string;
  readonly fetchImpl: FetchLike;
  readonly eventSourceFactory: EventSourceFactory;
  readonly backoffMs: readonly number[];
  readonly restarts: Set<() => void>;
  sseTicket(kind: "run" | "graph", id: string): Promise<string>;
}

export function subscribeAssistantStream(
  ctx: DaemonStreamContext,
    threadId: string,
    onEvent: (event: AssistantStreamEvent) => void,
    opts: SubscribeAssistantOptions = {},
  ): RunSubscription {
    let closed = false;
    let authFailed = false;
    let source: EventSourceLike | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;

    const clearTimer = (): void => {
      if (timer) clearTimeout(timer);
      timer = null;
    };
    const closeSource = (): void => {
      try {
        source?.close();
      } catch (err) {
        console.debug("[streams] EventSource close failed:", err);
      }
      source = null;
    };
    const scheduleReconnect = (): void => {
      if (closed || authFailed) return;
      clearTimer();
      opts.onStatus?.("reconnecting");
      opts.onConnectionHealth?.("reconnecting");
      const delay = ctx.backoffMs[Math.min(attempt, ctx.backoffMs.length - 1)]!;
      attempt += 1;
      timer = setTimeout(() => {
        timer = null;
        void connect();
      }, delay);
    };
    const connect = async (): Promise<void> => {
      if (closed || authFailed) return;
      opts.onStatus?.("connecting");
      let ticket: string;
      try {
        ticket = await assistantTicket(ctx, threadId);
      } catch (err) {
        if (isAuthFailure(err)) {
          authFailed = true;
          clearTimer();
          closeSource();
          opts.onStatus?.("auth_failed");
          opts.onConnectionHealth?.("auth_failed");
          return;
        }
        scheduleReconnect();
        return;
      }
      if (closed || authFailed) return;
      const es = ctx.eventSourceFactory(buildAssistantSseUrl(ctx.baseUrl, threadId, ticket));
      source = es;
      es.onopen = () => {
        attempt = 0;
        opts.onStatus?.("open");
        opts.onConnectionHealth?.("connected");
      };
      es.onmessage = (message) => {
        const event = parseAssistantEvent(message.data);
        if (event) onEvent(event);
      };
      es.onerror = () => {
        closeSource();
        scheduleReconnect();
      };
    };

    const restart = (): void => {
      if (closed) return;
      authFailed = false;
      attempt = 0;
      clearTimer();
      closeSource();
      void connect();
    };
    ctx.restarts.add(restart);
    void connect();
    return {
      close: () => {
        closed = true;
        ctx.restarts.delete(restart);
        clearTimer();
        closeSource();
        opts.onStatus?.("closed");
      },
    };
  }

export function subscribeTerminalStream(
  ctx: DaemonStreamContext,
    sessionId: string,
    onEvent: (event: TerminalStreamEvent) => void,
    opts: SubscribeAssistantOptions = {},
  ): RunSubscription {
    let closed = false;
    let authFailed = false;
    let source: EventSourceLike | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;

    const clearTimer = (): void => {
      if (timer) clearTimeout(timer);
      timer = null;
    };
    const closeSource = (): void => {
      try {
        source?.close();
      } catch (err) {
        console.debug("[streams] EventSource close failed:", err);
      }
      source = null;
    };
    const scheduleReconnect = (): void => {
      if (closed || authFailed) return;
      clearTimer();
      opts.onStatus?.("reconnecting");
      const delay = ctx.backoffMs[Math.min(attempt, ctx.backoffMs.length - 1)]!;
      attempt += 1;
      timer = setTimeout(() => {
        timer = null;
        void connect();
      }, delay);
    };
    const connect = async (): Promise<void> => {
      if (closed || authFailed) return;
      opts.onStatus?.("connecting");
      let ticket: string;
      try {
        const res = await ctx.fetchImpl(`${ctx.baseUrl}/events/ticket`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${ctx.token}` },
          body: JSON.stringify({ kind: "terminal", id: sessionId }),
        });
        let body: unknown = null;
        try {
          body = await res.json();
        } catch {
          body = null;
        }
        if (res.status === 401) {
          authFailed = true;
          clearTimer();
          closeSource();
          opts.onStatus?.("auth_failed");
          return;
        }
        if (!res.ok || !isRecord(body) || typeof body.ticket !== "string") {
          scheduleReconnect();
          return;
        }
        ticket = body.ticket;
      } catch {
        scheduleReconnect();
        return;
      }
      if (closed || authFailed) return;
      const base = ctx.baseUrl.replace(/\/+$/, "");
      const url = `${base}/events/stream?terminalSessionId=${encodeURIComponent(sessionId)}&ticket=${encodeURIComponent(ticket)}`;
      const es = ctx.eventSourceFactory(url);
      source = es;
      es.onopen = () => {
        attempt = 0;
        opts.onStatus?.("open");
      };
      es.onmessage = (message) => {
        try {
          const parsed = JSON.parse(message.data) as TerminalStreamEvent;
          if (parsed && typeof parsed.type === "string") onEvent(parsed);
        } catch (err) {
          console.debug("[streams] malformed terminal stream frame:", err);
        }
      };
      es.onerror = () => {
        closeSource();
        scheduleReconnect();
      };
    };

    const restart = (): void => {
      if (closed) return;
      authFailed = false;
      attempt = 0;
      clearTimer();
      closeSource();
      void connect();
    };
    ctx.restarts.add(restart);
    void connect();
    return {
      close: () => {
        closed = true;
        ctx.restarts.delete(restart);
        clearTimer();
        closeSource();
        opts.onStatus?.("closed");
      },
    };
  }

async function assistantTicket(ctx: DaemonStreamContext, threadId: string): Promise<string> {
    const res = await ctx.fetchImpl(`${ctx.baseUrl}/events/ticket`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ctx.token}` },
      body: JSON.stringify({ kind: "assistant", id: threadId, threadId }),
    });
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (res.status === 401) {
      throw new DaemonError(
        "assistant.ticket",
        {
          code: -32001,
          message: "助手频道鉴权失败（HTTP 401）：Daemon 可能已重启，请更新 Token 后重连",
          httpStatus: 401,
          data: { domainCode: "UNAUTHORIZED" },
        },
        401,
      );
    }
    if (!res.ok || !isRecord(body) || typeof body.ticket !== "string") {
      throw new DaemonError(
        "assistant.ticket",
        { code: -32000, message: `获取助手频道 ticket 失败（HTTP ${res.status}）`, httpStatus: res.status },
        res.status,
      );
    }
    return body.ticket;
  }

export function subscribeSseStream(
  ctx: DaemonStreamContext,
    kind: "run" | "graph",
    id: string,
    onEvent: (event: TransportEvent) => void,
    opts: SubscribeOptions,
  ): RunSubscription {
    let closed = false;
    let authFailed = false;
    let lastSeq = opts.afterSeq ?? 0;
    let source: EventSourceLike | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;

    const emitHealth = (health: ConnectionHealth): void => opts.onConnectionHealth?.(health);
    const emitStatus = (status: ConnectionStatus): void => opts.onStatus?.(status);

    const clearTimer = (): void => {
      if (timer) clearTimeout(timer);
      timer = null;
    };

    const closeSource = (): void => {
      try {
        source?.close();
      } catch (err) {
        console.debug("[streams] EventSource close failed:", err);
      }
      source = null;
    };

    const scheduleReconnect = (): void => {
      if (closed || authFailed) return;
      clearTimer();
      emitStatus("reconnecting");
      emitHealth("reconnecting");
      const delay = ctx.backoffMs[Math.min(attempt, ctx.backoffMs.length - 1)]!;
      attempt += 1;
      timer = setTimeout(() => {
        timer = null;
        void connect();
      }, delay);
    };

    const connect = async (): Promise<void> => {
      if (closed || authFailed) return;
      emitStatus("connecting");
      let ticket: string;
      try {
        ticket = await ctx.sseTicket(kind, id);
      } catch (err) {
        if (isAuthFailure(err)) {
          authFailed = true;
          clearTimer();
          closeSource();
          emitStatus("auth_failed");
          emitHealth("auth_failed");
          return;
        }
        scheduleReconnect();
        return;
      }
      if (closed || authFailed) return;
      const url =
        kind === "run"
          ? buildSseUrl(ctx.baseUrl, id, lastSeq, ticket)
          : buildGraphSseUrl(ctx.baseUrl, id, lastSeq, ticket);
      const es = ctx.eventSourceFactory(url);
      source = es;
      es.onopen = () => {
        attempt = 0;
        emitStatus("open");
        emitHealth("connected");
      };
      es.onmessage = (message) => {
        const event = parseSseEvent(message.data);
        if (!event) return;
        // R3：ephemeral 瞬时事件绝不触碰 lastSeq，也绝不回调持久化 onEvent。
        if (event.ephemeral === true) {
          opts.onEphemeralEvent?.(event);
          return;
        }
        if (kind === "graph") {
          // 图级控制通道允许 seq=0 广播事件（如 governance_changed），仅对正序号做单调去重。
          if (event.seq > 0 && event.seq <= lastSeq) return;
          if (event.seq > lastSeq) lastSeq = event.seq;
        } else {
          if (event.seq <= lastSeq) return;
          lastSeq = event.seq;
        }
        onEvent(event);
      };
      es.onerror = () => {
        closeSource();
        scheduleReconnect();
      };
    };

    const restart = (): void => {
      if (closed) return;
      authFailed = false;
      attempt = 0;
      clearTimer();
      closeSource();
      void connect();
    };
    ctx.restarts.add(restart);

    void connect();
    return {
      close: () => {
        closed = true;
        ctx.restarts.delete(restart);
        clearTimer();
        closeSource();
        opts.onStatus?.("closed");
      },
    };
  }
