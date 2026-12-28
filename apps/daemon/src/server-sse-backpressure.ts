/**
 * QA-4：SSE 出站背压守卫 + 大日志回放 `drain` 节流队列（防慢消费者 OOM，同时确保健康客户端无损重连 >8 MiB 运行日志）。
 *
 * 策略：
 * - **大历史回放阶段（`beginReplay()` .. `endReplay()` 及未排空的 `replayQueue`）**：
 *   以 `512 KiB` 为单批写水位，遇 `res.write() === false` 或缓冲达水位时入队并按 `drain` 分批写出，
 *   避免同步把 >8 MiB 历史事件一次性灌进 socket 误杀健康重连客户端；若持续 `replayDrainTimeoutMs`
 *   无任何排空进展或回放后新增实时积压超过 `8 MiB`，仍立即判定停滞并断开释放内存。
 * - **实时推送阶段（队列为空）**：
 *   - 软水位 `> 2 MiB`（`SSE_DROP_EPHEMERAL_HIGH_WATER_BYTES`）：丢弃/合并 `ephemeral: true`
 *     瞬时流式帧与心跳 `: ping`，完整保留全部持久生命周期/状态事件；
 *   - 硬水位 `> 8 MiB`（`SSE_ABORT_STALLED_HIGH_WATER_BYTES`）：立即清理订阅并断开停滞连接，
 *     让客户端按 `afterSeq` 游标无损重连。
 */
import type { ServerResponse } from "node:http";

export const SSE_DROP_EPHEMERAL_HIGH_WATER_BYTES = 2 * 1024 * 1024;
export const SSE_ABORT_STALLED_HIGH_WATER_BYTES = 8 * 1024 * 1024;
export const SSE_REPLAY_CHUNK_HIGH_WATER_BYTES = 512 * 1024;
export const SSE_REPLAY_DRAIN_TIMEOUT_MS = 15_000;

interface DrainableLike {
  readonly writableLength?: number;
  once?(event: "drain", listener: () => void): unknown;
  off?(event: "drain", listener: () => void): unknown;
  removeListener?(event: "drain", listener: () => void): unknown;
}

export interface SseBackpressureTarget extends DrainableLike {
  readonly destroyed?: boolean;
  readonly writableEnded?: boolean;
  readonly socket?: DrainableLike | null;
  write(chunk: string): boolean;
  destroy?(): unknown;
  end?(): unknown;
}

export interface SseBackpressureOptions {
  dropEphemeralBytes?: number;
  abortStalledBytes?: number;
  replayHighWaterBytes?: number;
  replayDrainTimeoutMs?: number;
}

export interface SseBackpressureStats {
  writtenFrames: number;
  droppedEphemeralFrames: number;
  coalescedNoticesSent: number;
  replayQueuedFrames: number;
  abortedStalled: boolean;
}

export interface SseWriteFrameOptions {
  ephemeral?: boolean;
  event?: string;
  id?: string | number;
}

export interface SseBackpressureWriter {
  beginReplay(): void;
  endReplay(): void;
  writeFrame(payload: unknown, opts?: SseWriteFrameOptions): boolean;
  writePing(): boolean;
  dispose(): void;
  readonly stats: SseBackpressureStats;
}

interface QueuedFrame {
  chunk: string;
  bytes: number;
  isLive: boolean;
}

/**
 * 读取 SSE 响应当前真实积压字节数。
 * Node.js HTTP 写帧会立即转发至底层 `res.socket`，因此同时取 `res.writableLength`
 * 与 `res.socket.writableLength` 的较大值，覆盖真实 TCP 慢消费与单测 mock 两种场景。
 */
export function getSseBufferedBytes(res: Pick<SseBackpressureTarget, "writableLength" | "socket">): number {
  const resLen =
    typeof res.writableLength === "number" && Number.isFinite(res.writableLength)
      ? res.writableLength
      : 0;
  const sockLen =
    res.socket &&
    typeof res.socket.writableLength === "number" &&
    Number.isFinite(res.socket.writableLength)
      ? res.socket.writableLength
      : 0;
  return Math.max(resLen, sockLen);
}

function isEphemeralPayload(payload: unknown, opts?: SseWriteFrameOptions): boolean {
  if (opts?.ephemeral === true) return true;
  if (opts?.ephemeral === false) return false;
  return (
    payload !== null &&
    typeof payload === "object" &&
    (payload as { ephemeral?: unknown }).ephemeral === true
  );
}

function detachDrain(target: DrainableLike | null | undefined, listener: () => void): void {
  if (!target) return;
  if (typeof target.off === "function") target.off("drain", listener);
  else if (typeof target.removeListener === "function") target.removeListener("drain", listener);
}

export function createSseBackpressureWriter(
  res: SseBackpressureTarget | ServerResponse,
  onStalledClose: () => void,
  opts: SseBackpressureOptions = {},
): SseBackpressureWriter {
  const dropEphemeralBytes = opts.dropEphemeralBytes ?? SSE_DROP_EPHEMERAL_HIGH_WATER_BYTES;
  const abortStalledBytes = opts.abortStalledBytes ?? SSE_ABORT_STALLED_HIGH_WATER_BYTES;
  const replayHighWaterBytes = opts.replayHighWaterBytes ?? SSE_REPLAY_CHUNK_HIGH_WATER_BYTES;
  const replayDrainTimeoutMs = opts.replayDrainTimeoutMs ?? SSE_REPLAY_DRAIN_TIMEOUT_MS;

  const stats: SseBackpressureStats = {
    writtenFrames: 0,
    droppedEphemeralFrames: 0,
    coalescedNoticesSent: 0,
    replayQueuedFrames: 0,
    abortedStalled: false,
  };

  let aborted = false;
  let disposed = false;
  let inReplay = false;
  let pendingDroppedEphemeral = 0;

  const replayQueue: QueuedFrame[] = [];
  let replayQueueHead = 0;
  let replayQueueBytes = 0;
  let liveQueuedBytes = 0;
  let drainScheduled = false;
  let drainPollTimer: NodeJS.Timeout | undefined;
  let lastProgressAt = Date.now();
  let lastObservedBuffered = 0;

  const pendingQueueCount = (): number => replayQueue.length - replayQueueHead;

  const clearQueueState = (): void => {
    replayQueue.length = 0;
    replayQueueHead = 0;
    replayQueueBytes = 0;
    liveQueuedBytes = 0;
    if (drainPollTimer) {
      clearTimeout(drainPollTimer);
      drainPollTimer = undefined;
    }
    if (drainScheduled) {
      drainScheduled = false;
      detachDrain(res, onDrain);
      detachDrain(res.socket, onDrain);
    }
  };

  const triggerStalledClose = (): void => {
    if (aborted) return;
    aborted = true;
    stats.abortedStalled = true;
    clearQueueState();
    try {
      onStalledClose();
    } catch {
      /* ignore cleanup error */
    }
    try {
      if (!res.destroyed) {
        if (typeof res.destroy === "function") {
          res.destroy();
        } else if (!res.writableEnded && typeof res.end === "function") {
          res.end();
        }
      }
    } catch {
      /* ignore close error */
    }
  };

  const onDrain = (): void => {
    if (drainPollTimer) {
      clearTimeout(drainPollTimer);
      drainPollTimer = undefined;
    }
    if (drainScheduled) {
      drainScheduled = false;
      detachDrain(res, onDrain);
      detachDrain(res.socket, onDrain);
    }
    lastProgressAt = Date.now();
    flushReplayQueue();
  };

  const scheduleDrainWait = (): void => {
    if (aborted || disposed || res.destroyed || res.writableEnded || pendingQueueCount() === 0) return;
    if (!drainScheduled) {
      drainScheduled = true;
      lastObservedBuffered = getSseBufferedBytes(res);
      if (typeof res.once === "function") res.once("drain", onDrain);
      if (res.socket && typeof res.socket.once === "function") res.socket.once("drain", onDrain);
    }
    if (!drainPollTimer) {
      drainPollTimer = setTimeout(() => {
        drainPollTimer = undefined;
        if (aborted || disposed || res.destroyed || res.writableEnded || pendingQueueCount() === 0) {
          clearQueueState();
          return;
        }
        const curBuffered = getSseBufferedBytes(res);
        if (curBuffered < lastObservedBuffered || curBuffered < replayHighWaterBytes) {
          onDrain();
          return;
        }
        if (Date.now() - lastProgressAt > replayDrainTimeoutMs) {
          triggerStalledClose();
          return;
        }
        scheduleDrainWait();
      }, 20);
      drainPollTimer.unref?.();
    }
  };

  const flushReplayQueue = (): void => {
    if (aborted || disposed || res.destroyed || res.writableEnded) {
      clearQueueState();
      return;
    }
    while (replayQueueHead < replayQueue.length) {
      const buffered = getSseBufferedBytes(res);
      if (buffered >= replayHighWaterBytes) {
        scheduleDrainWait();
        return;
      }
      const next = replayQueue[replayQueueHead]!;
      replayQueueHead += 1;
      replayQueueBytes = Math.max(0, replayQueueBytes - next.bytes);
      if (next.isLive) liveQueuedBytes = Math.max(0, liveQueuedBytes - next.bytes);
      if (replayQueueHead >= 256 && replayQueueHead * 2 >= replayQueue.length) {
        replayQueue.splice(0, replayQueueHead);
        replayQueueHead = 0;
      }
      try {
        const ok = res.write(next.chunk);
        stats.writtenFrames += 1;
        lastProgressAt = Date.now();
        if (!ok) {
          if (pendingQueueCount() === 0) {
            clearQueueState();
          } else {
            scheduleDrainWait();
          }
          return;
        }
      } catch {
        triggerStalledClose();
        return;
      }
    }
    clearQueueState();
  };

  const formatFrameBody = (payload: unknown, frameOpts?: SseWriteFrameOptions): string =>
    frameOpts?.event !== undefined
      ? `${frameOpts.id !== undefined ? `id: ${String(frameOpts.id)}\n` : ""}event: ${frameOpts.event}\ndata: ${JSON.stringify(payload)}\n\n`
      : `data: ${JSON.stringify(payload)}\n\n`;

  return {
    stats,

    beginReplay(): void {
      inReplay = true;
      lastProgressAt = Date.now();
    },

    endReplay(): void {
      inReplay = false;
      if (pendingQueueCount() > 0) {
        scheduleDrainWait();
      }
    },

    writeFrame(payload: unknown, frameOpts?: SseWriteFrameOptions): boolean {
      if (aborted || disposed || res.destroyed || res.writableEnded) return false;

      const buffered = getSseBufferedBytes(res);
      const isEphemeral = isEphemeralPayload(payload, frameOpts);

      // 1) 回放阶段或回放队列仍在排空中：按 drain 节流并严格保持 FIFO 顺序
      if (inReplay || pendingQueueCount() > 0) {
        if (!inReplay) {
          const liveBacklog = buffered + liveQueuedBytes;
          if (liveBacklog > abortStalledBytes) {
            triggerStalledClose();
            return false;
          }
          if (buffered + replayQueueBytes > dropEphemeralBytes && isEphemeral) {
            stats.droppedEphemeralFrames += 1;
            pendingDroppedEphemeral += 1;
            return false;
          }
        }

        const chunk = formatFrameBody(payload, frameOpts);
        const bytes = Buffer.byteLength(chunk, "utf8");

        if (pendingQueueCount() === 0 && buffered < replayHighWaterBytes) {
          try {
            const ok = res.write(chunk);
            stats.writtenFrames += 1;
            lastProgressAt = Date.now();
            if (!ok) scheduleDrainWait();
            return true;
          } catch {
            triggerStalledClose();
            return false;
          }
        }

        replayQueue.push({ chunk, bytes, isLive: !inReplay });
        replayQueueBytes += bytes;
        if (!inReplay) liveQueuedBytes += bytes;
        stats.replayQueuedFrames += 1;
        scheduleDrainWait();
        return true;
      }

      // 2) 常规实时直推：严格执行 2 MiB 丢瞬时帧保持久事件 / 8 MiB 硬断开停滞连接
      if (buffered > abortStalledBytes) {
        triggerStalledClose();
        return false;
      }

      if (buffered > dropEphemeralBytes && isEphemeral) {
        stats.droppedEphemeralFrames += 1;
        pendingDroppedEphemeral += 1;
        return false;
      }

      let prefix = "";
      if (buffered <= dropEphemeralBytes && pendingDroppedEphemeral > 0) {
        prefix = `: backpressure-dropped-ephemeral=${pendingDroppedEphemeral}\n\n`;
        pendingDroppedEphemeral = 0;
        stats.coalescedNoticesSent += 1;
      }

      const body = formatFrameBody(payload, frameOpts);
      try {
        res.write(prefix + body);
        stats.writtenFrames += 1;
        return true;
      } catch {
        triggerStalledClose();
        return false;
      }
    },

    writePing(): boolean {
      if (aborted || disposed || res.destroyed || res.writableEnded) return false;
      if (inReplay || pendingQueueCount() > 0) return false;
      const buffered = getSseBufferedBytes(res);
      if (buffered > abortStalledBytes) {
        triggerStalledClose();
        return false;
      }
      if (buffered > dropEphemeralBytes) {
        return false;
      }
      try {
        res.write(": ping\n\n");
        return true;
      } catch {
        triggerStalledClose();
        return false;
      }
    },

    dispose(): void {
      disposed = true;
      clearQueueState();
    },
  };
}
