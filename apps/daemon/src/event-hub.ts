/**
 * DaemonEventHub —— SSE 零丢包、零重复的精确事件总线（解决 P1-28）。
 *
 * 严格 4 步算法（specs/04 §3.2）：
 *   Step 1 先挂内存缓冲订阅（replaying=true，不立即写 socket）；
 *   Step 2 调 diskReplayFn(afterSeq) 回放磁盘历史（内部走 toleratePartialTail）；
 *   Step 3 按 ev.seq > lastSentSeq 原子排空缓冲并切换直推；
 *   Step 4 断开自动退订，零内存泄漏。
 */
import { getGlobalSecretRedactor, type RuntimeEvent } from "@calcite/contract";

export type WriteFrameFn = (ev: RuntimeEvent) => void;
export type DiskReplayFn = (afterSeq: number) => RuntimeEvent[];

interface RunSubscription {
  runId: string;
  replaying: boolean;
  buffer: Array<RuntimeEvent & { ephemeral?: boolean }>;
  writeFrame: WriteFrameFn;
  lastSentSeq: number;
  close: () => void;
}

function safeWrite<T>(fn: (payload: T) => void, payload: T): void {
  try {
    fn(payload);
  } catch {
    /* 单个异常/已断开订阅者绝不阻断其余订阅者扇出 */
  }
}

/** 对通过 SSE 扇出的事件载荷执行统一零分配快路径脱敏（无命中时原对象直通）。 */
function redactFrame<T>(frame: T): T {
  return getGlobalSecretRedactor().redactObject(frame, { style: "prefix_mask" }).value;
}

export class DaemonEventHub {
  private readonly runSubs = new Map<string, Set<RunSubscription>>();
  private readonly graphSubs = new Map<string, Set<WriteFrameFn>>();
  private readonly assistantSubs = new Map<string, Set<(frame: Record<string, unknown>) => void>>();
  private readonly terminalSubs = new Map<string, Set<(frame: Record<string, unknown>) => void>>();
  private readonly allTerminalSubs = new Set<(frame: Record<string, unknown>) => void>();
  private readonly triggerSubs = new Set<(frame: Record<string, unknown>) => void>();

  /** 发布运行事件：订阅回放中则进缓冲，否则直推。 */
  publishRunEvent(runId: string, ev: RuntimeEvent): void {
    const subs = this.runSubs.get(runId);
    if (subs === undefined) return;
    const safeEv = redactFrame(ev);
    for (const sub of [...subs]) {
      if (sub.replaying) {
        sub.buffer.push(safeEv);
      } else {
        safeWrite(sub.writeFrame, safeEv);
        if (safeEv.seq > sub.lastSentSeq) sub.lastSentSeq = safeEv.seq;
      }
    }
  }

  /** 发布图级控制事件（graph_version_bumped / staleness_updated / ...）。 */
  publishGraphEvent(graphId: string, ev: RuntimeEvent): void {
    const subs = this.graphSubs.get(graphId);
    if (subs === undefined) return;
    const safeEv = redactFrame(ev);
    for (const write of [...subs]) safeWrite(write, safeEv);
  }

  /**
   * W3-3：瞬时流式事件（node_stream_delta / tool_call_started / tool_call_finished）。
   * `seq: 0` + `ephemeral: true`，仅推当前 SSE 订阅者，绝不写盘、不推进持久化 seq。
   * 当订阅者处于磁盘回放（replaying=true）阶段时先入缓冲，待回放结束后按序排出，避免插队到历史事件之前。
   */
  publishEphemeral(runId: string, event: { type: string; nodeId?: string; timestamp: number; data: Record<string, unknown> }): void {
    const subs = this.runSubs.get(runId);
    if (subs === undefined) return;
    const frame = redactFrame({
      seq: 0,
      type: event.type,
      timestamp: event.timestamp,
      ...(event.nodeId !== undefined ? { nodeId: event.nodeId } : {}),
      data: event.data,
      ephemeral: true,
    } as RuntimeEvent & { ephemeral?: boolean });
    for (const sub of [...subs]) {
      if (sub.replaying) {
        sub.buffer.push(frame);
      } else {
        safeWrite(sub.writeFrame, frame as RuntimeEvent);
      }
    }
  }

  /**
   * 订阅运行事件流。返回退订函数。
   * 回放期间发布的事件（含瞬时流式事件）会被缓冲并按序排出、按 seq 去重，绝不丢包、绝不重复、绝不倒序插队。
   */
  subscribeRun(
    runId: string,
    afterSeq: number,
    diskReplayFn: DiskReplayFn,
    writeFrame: WriteFrameFn,
  ): () => void {
    let set = this.runSubs.get(runId);
    if (set === undefined) {
      set = new Set<RunSubscription>();
      this.runSubs.set(runId, set);
    }
    const sub: RunSubscription = {
      runId,
      replaying: true,
      buffer: [],
      writeFrame,
      lastSentSeq: afterSeq,
      close: () => {
        set.delete(sub);
        if (set.size === 0) this.runSubs.delete(runId);
      },
    };
    set.add(sub);

    try {
      // Step 2：磁盘回放（同步；期间 publishRunEvent / publishEphemeral 会进入 buffer）。
      const diskEvents = diskReplayFn(afterSeq);
      for (const ev of diskEvents) {
        if (ev.seq > sub.lastSentSeq) {
          safeWrite(sub.writeFrame, redactFrame(ev));
          sub.lastSentSeq = ev.seq;
        }
      }

      // Step 3：原子排空缓冲并切换直推（持久事件按 seq 去重，瞬时事件按到达序在回放后排出）。
      while (sub.buffer.length > 0) {
        const buffered = sub.buffer;
        sub.buffer = [];
        for (const ev of buffered) {
          if (ev.ephemeral === true) {
            safeWrite(sub.writeFrame, ev);
          } else if (ev.seq > sub.lastSentSeq) {
            safeWrite(sub.writeFrame, ev);
            sub.lastSentSeq = ev.seq;
          }
        }
      }
      sub.replaying = false;
      return sub.close;
    } catch (err) {
      sub.close();
      throw err;
    }
  }

  /** 订阅图级控制通道（仅直推）。 */
  subscribeGraph(graphId: string, writeFrame: WriteFrameFn): () => void {
    let set = this.graphSubs.get(graphId);
    if (set === undefined) {
      set = new Set<WriteFrameFn>();
      this.graphSubs.set(graphId, set);
    }
    set.add(writeFrame);
    return () => {
      set.delete(writeFrame);
      if (set.size === 0) this.graphSubs.delete(graphId);
    };
  }

  /** W5-2：发布助手流式事件（帧体即事件载荷，不包 Run 壳）。 */
  publishAssistantEvent(threadId: string, event: Record<string, unknown>): void {
    const subs = this.assistantSubs.get(threadId);
    if (subs === undefined) return;
    const safeEvent = redactFrame(event);
    for (const write of [...subs]) safeWrite(write, safeEvent);
  }

  /** 订阅助手流式频道。 */
  subscribeAssistant(threadId: string, writeFrame: (frame: Record<string, unknown>) => void): () => void {
    let set = this.assistantSubs.get(threadId);
    if (set === undefined) {
      set = new Set<(frame: Record<string, unknown>) => void>();
      this.assistantSubs.set(threadId, set);
    }
    set.add(writeFrame);
    return () => {
      set.delete(writeFrame);
      if (set.size === 0) this.assistantSubs.delete(threadId);
    };
  }

  /** 发布真终端 PTY 实时输出/状态帧（同时扇出单会话通道与多路复用全局终端通道）。 */
  publishTerminalEvent(sessionId: string, event: Record<string, unknown>): void {
    const subs = this.terminalSubs.get(sessionId);
    const hasAll = this.allTerminalSubs.size > 0;
    if (subs === undefined && !hasAll) return;
    const safeEvent = redactFrame(event);
    if (subs !== undefined) {
      for (const write of [...subs]) safeWrite(write, safeEvent);
    }
    if (hasAll) {
      for (const write of [...this.allTerminalSubs]) safeWrite(write, safeEvent);
    }
  }

  /** 订阅真终端 PTY 单会话流式频道。 */
  subscribeTerminal(sessionId: string, writeFrame: (frame: Record<string, unknown>) => void): () => void {
    let set = this.terminalSubs.get(sessionId);
    if (set === undefined) {
      set = new Set<(frame: Record<string, unknown>) => void>();
      this.terminalSubs.set(sessionId, set);
    }
    set.add(writeFrame);
    return () => {
      set.delete(writeFrame);
      if (set.size === 0) this.terminalSubs.delete(sessionId);
    };
  }

  /** 订阅全部终端会话的多路复用流（单条 SSE 承载任意数量网格格，避免触及浏览器 HTTP/1.1 6 连接上限）。 */
  subscribeAllTerminals(writeFrame: (frame: Record<string, unknown>) => void): () => void {
    this.allTerminalSubs.add(writeFrame);
    return () => {
      this.allTerminalSubs.delete(writeFrame);
    };
  }

  /** W28：广播全工作区触发器与定时任务变更（同步推给专属订阅者及当前活跃图 SSE 通道，零额外连接开销）。 */
  publishTriggersEvent(event: Record<string, unknown>): void {
    const safeEvent = redactFrame(event);
    for (const write of [...this.triggerSubs]) safeWrite(write, safeEvent);
    const ts = typeof safeEvent.timestamp === "number" ? safeEvent.timestamp : Date.now();
    const graphFrame = {
      seq: 0,
      type: "triggers_changed",
      timestamp: ts,
      data: safeEvent,
      ephemeral: true,
    } as unknown as RuntimeEvent;
    for (const subs of this.graphSubs.values()) {
      for (const write of [...subs]) safeWrite(write, graphFrame);
    }
  }

  /** 订阅工作区触发器与定时任务变更事件。 */
  subscribeTriggers(writeFrame: (frame: Record<string, unknown>) => void): () => void {
    this.triggerSubs.add(writeFrame);
    return () => {
      this.triggerSubs.delete(writeFrame);
    };
  }

  /** 活跃订阅计数（测试 / 泄漏排查）。 */
  runSubscriptionCount(): number {
    let n = 0;
    for (const set of this.runSubs.values()) n += set.size;
    return n;
  }

  graphSubscriptionCount(): number {
    let n = 0;
    for (const set of this.graphSubs.values()) n += set.size;
    return n;
  }
}
