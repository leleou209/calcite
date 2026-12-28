/**
 * W2-5 · 运行态 Event Timeline Scrubber。
 *
 * - 播放/暂停（1x 700ms / 2x 350ms）、←/→ 步进、彩色事件刻度点；
 * - 80ms 防抖 + 64 槽 LRU（`${runId}@${seq}`）+ reqTicket 防乱序覆写；
 * - 时间旅行期间绝不覆写 ServerTruth.activeRunView，也绝不强行移动滑块；
 * - 切回 LIVE 立即 onTimeTravelView(null)。
 */
import { useCallback, useEffect, useMemo, useRef } from "react";
import type { RunView, RuntimeEvent } from "../types.ts";
import type { DaemonTransport } from "../api/transport.ts";
import type { InteractionStore, ScrubberState } from "../store/interaction-store.ts";
import { useInteraction } from "../store/hooks.ts";
import { pickLocale, useLocale, type LocaleId } from "../lib/i18n.ts";
import { IconPause, IconPlay, IconStepBack, IconStepForward } from "./icons.tsx";

export interface TimelineScrubberProps {
  runId: string;
  events: RuntimeEvent[];
  activeRunView: RunView | null;
  transport: DaemonTransport;
  interactionStore: InteractionStore;
  onTimeTravelView: (view: RunView | null, seq?: number | null) => void;
  /** Immediate sync of scrubbed seq/nodeUid for Inspector & BottomConsole before debounced run.view returns. */
  onTimeTravelSeqChange?: (seq: number | null, nodeUid?: string | null) => void;
  /** 1-click replay/fork from the currently scrubbed historical step. */
  onReplayFromStep?: (nodeUid: string | null, seq: number) => void;
  /** 小P优化：将事件中的内部 nodeId 解析为用户可读的步骤名称。 */
  resolveNodeName?: (nodeUid: string) => string;
}

const LRU_LIMIT = 64;
const DEBOUNCE_MS = 80;

/** 当前滑块应指向的事件下标（LIVE 始终贴住最新事件）。 */
export function scrubberIndexOf(events: RuntimeEvent[], state: ScrubberState): number {
  if (events.length === 0) return 0;
  const last = events.length - 1;
  if (state.liveFollow) return last;
  return Math.max(0, Math.min(state.cursorIndex, last));
}

/** 步进（供按钮与 GraphCanvas 的 P10 快捷键共用）。 */
export function scrubberStep(store: InteractionStore, events: RuntimeEvent[], delta: number): void {
  if (events.length === 0) return;
  const state = store.getSnapshot().scrubber;
  const last = events.length - 1;
  const current = scrubberIndexOf(events, state);
  const next = Math.max(0, Math.min(last, current + delta));
  if (next === last) {
    // 滑到最右端即回到 LIVE（与拖拽滑块右端语义一致）。
    store.scrubberToLive();
    return;
  }
  const event = events[next];
  store.setScrubberCursor(next, event?.seq ?? null);
}

/** 播放/暂停切换（LIVE 态点击播放从 seq 0 开始回放）。 */
export function scrubberTogglePlay(store: InteractionStore, events: RuntimeEvent[]): void {
  const state = store.getSnapshot().scrubber;
  if (state.playing) {
    store.setScrubberPlaying(false);
    return;
  }
  if (events.length === 0) return;
  if (state.liveFollow) {
    const first = events[0];
    store.setScrubberCursor(0, first?.seq ?? null);
    store.setScrubber({ liveFollow: false });
  }
  store.setScrubberPlaying(true);
}

type Tone = "blue" | "green" | "red" | "yellow" | "purple" | "white" | "muted";

const EVENT_TONE: Record<string, Tone> = {
  node_started: "blue",
  node_completed: "green",
  node_bypassed: "green",
  node_cache_hit: "green",
  node_pinned_hit: "green",
  node_rejected: "red",
  node_failed: "red",
  worktree_merge_conflict: "red",
  gate_waiting: "yellow",
  budget_exceeded: "yellow",
  artifact_written: "purple",
  run_ended: "white",
  run_cancelled: "white",
};

const TONE_COLOR: Record<Tone, string> = {
  blue: "#5aa9ff",
  green: "#3ddc97",
  red: "#ff5d73",
  yellow: "#f5c451",
  purple: "#b48cff",
  white: "#e9eef8",
  muted: "#5d6b82",
};

export function eventTone(type: string): Tone {
  return EVENT_TONE[type] ?? "muted";
}

const EVENT_LABELS: Readonly<Record<string, { zh: string; en: string }>> = {
  run_started: { zh: "运行启动", en: "Run Started" },
  node_started: { zh: "开始执行", en: "Started" },
  node_completed: { zh: "执行完成", en: "Completed" },
  node_bypassed: { zh: "已旁路跳过", en: "Bypassed" },
  node_cache_hit: { zh: "复用缓存", en: "Cached" },
  node_pinned_hit: { zh: "使用锁定结果", en: "Pinned" },
  node_rejected: { zh: "打回重做", en: "Rejected" },
  node_failed: { zh: "执行失败", en: "Failed" },
  worktree_merge_conflict: { zh: "合并冲突", en: "Merge Conflict" },
  gate_waiting: { zh: "等待人工确认", en: "Awaiting Approval" },
  gate_answered: { zh: "已人工确认", en: "Approved" },
  budget_exceeded: { zh: "达到预算上限", en: "Budget Reached" },
  artifact_written: { zh: "写入交付文件", en: "Artifact Saved" },
  run_ended: { zh: "运行结束", en: "Run Ended" },
  run_cancelled: { zh: "已手动停止", en: "Cancelled" },
};

function describeEvent(
  event: RuntimeEvent | undefined,
  resolveNodeName?: (nodeUid: string) => string,
  locale: LocaleId = "zh-CN",
): string {
  if (!event) return pickLocale(locale, "暂无事件", "No events");
  const data = event.data ?? {};
  const nodeName = event.nodeId ? (resolveNodeName ? resolveNodeName(event.nodeId) : event.nodeId) : "";
  const extras: string[] = [];
  if (typeof data.entry === "number") extras.push(pickLocale(locale, `第 ${data.entry} 轮`, `Round ${data.entry}`));
  if (typeof data.reason === "string" && data.reason) extras.push(data.reason);
  if (typeof data.prompt === "string" && data.prompt) {
    const cleanPrompt =
      event.nodeId && nodeName && data.prompt.includes(event.nodeId)
        ? data.prompt.split(event.nodeId).join(`「${nodeName}」`)
        : data.prompt;
    extras.push(cleanPrompt);
  }
  if (typeof data.path === "string" && data.path) extras.push(data.path);
  if (typeof data.key === "string" && data.key) extras.push(pickLocale(locale, `变量 ${data.key}`, `Var ${data.key}`));
  if (typeof data.status === "string" && data.status) extras.push(data.status);
  const typeMeta = EVENT_LABELS[event.type];
  const typeLabel = typeMeta ? pickLocale(locale, typeMeta.zh, typeMeta.en) : event.type;
  const who = nodeName ? `${nodeName} · ` : "";
  return `#${event.seq} ${who}${typeLabel}${extras.length ? ` · ${extras.join(" · ")}` : ""}`;
}

export function TimelineScrubber(props: TimelineScrubberProps) {
  const {
    runId,
    events,
    activeRunView,
    transport,
    interactionStore,
    onTimeTravelView,
    onTimeTravelSeqChange,
    onReplayFromStep,
    resolveNodeName,
  } = props;
  const [locale] = useLocale();
  const inter = useInteraction(interactionStore);
  const state = inter.scrubber;

  const eventsRef = useRef(events);
  eventsRef.current = events;

  // 64 槽 LRU：键 `${runId}@${seq}`。
  const cache = useRef(new Map<string, RunView>());
  const reqTicket = useRef(0);
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 切 Run：清空缓存、回到 LIVE。
  useEffect(() => {
    cache.current.clear();
    reqTicket.current += 1;
    if (interactionStore.getSnapshot().scrubber.runId !== runId) {
      interactionStore.resetScrubber(runId);
    }
    onTimeTravelView(null, null);
    onTimeTravelSeqChange?.(null, null);
  }, [runId, interactionStore, onTimeTravelView, onTimeTravelSeqChange]);

  const lastIndex = Math.max(0, events.length - 1);
  const index = scrubberIndexOf(events, state);
  const currentEvent = events[index];
  const currentSeq = state.liveFollow ? currentEvent?.seq ?? null : state.cursorSeq ?? currentEvent?.seq ?? null;

  // LIVE 态：立即清空时间旅行视图；历史回放态：立即同步 seq/nodeId 给 Inspector 与 BottomConsole。
  useEffect(() => {
    if (state.liveFollow) {
      onTimeTravelView(null, null);
      onTimeTravelSeqChange?.(null, null);
    } else {
      onTimeTravelSeqChange?.(currentSeq, currentEvent?.nodeId ?? null);
    }
  }, [state.liveFollow, currentSeq, currentEvent?.nodeId, onTimeTravelView, onTimeTravelSeqChange]);

  // 时间旅行态：80ms 防抖请求 run.view(asOfSeq)，命中 LRU 时 0 网络。
  useEffect(() => {
    if (state.liveFollow) return;
    const event = events[Math.max(0, Math.min(index, lastIndex))];
    if (!event) return;
    const key = `${runId}@${event.seq}`;
    const cached = cache.current.get(key);
    if (cached) {
      cache.current.delete(key);
      cache.current.set(key, cached);
      onTimeTravelView(cached, event.seq);
      return;
    }
    const ticket = ++reqTicket.current;
    if (debounceTimer.current) clearTimeout(debounceTimer.current);
    debounceTimer.current = setTimeout(() => {
      debounceTimer.current = null;
      transport
        .rpc<RunView>("run.view", { runId, asOfSeq: event.seq })
        .then((view) => {
          if (ticket !== reqTicket.current) return;
          if (interactionStore.getSnapshot().scrubber.liveFollow) return;
          cache.current.set(key, view);
          while (cache.current.size > LRU_LIMIT) {
            const oldest = cache.current.keys().next().value;
            if (oldest === undefined) break;
            cache.current.delete(oldest);
          }
          onTimeTravelView(view, event.seq);
        })
        .catch((err) => interactionStore.notify((err as Error).message, "error"));
    }, DEBOUNCE_MS);
    return () => {
      if (debounceTimer.current) clearTimeout(debounceTimer.current);
      debounceTimer.current = null;
    };
  }, [state.liveFollow, state.cursorIndex, state.cursorSeq, index, lastIndex, events, runId, transport, interactionStore, onTimeTravelView]);

  // 播放：1x 700ms / 2x 350ms，推进 cursor；到末尾自动回到 LIVE。
  useEffect(() => {
    if (!state.playing) return;
    const interval = state.playbackRate === 2 ? 350 : 700;
    const timer = setInterval(() => {
      const list = eventsRef.current;
      if (list.length === 0) return;
      const latest = interactionStore.getSnapshot().scrubber;
      if (latest.liveFollow) {
        interactionStore.setScrubberPlaying(false);
        return;
      }
      const last = list.length - 1;
      const next = Math.min(last, latest.cursorIndex + 1);
      if (next >= last) {
        interactionStore.scrubberToLive();
        interactionStore.setScrubberPlaying(false);
        onTimeTravelView(null, null);
        onTimeTravelSeqChange?.(null, null);
        return;
      }
      interactionStore.setScrubberCursor(next, list[next]?.seq ?? null);
    }, interval);
    return () => clearInterval(timer);
  }, [state.playing, state.playbackRate, interactionStore, onTimeTravelView, onTimeTravelSeqChange]);

  const seek = useCallback(
    (nextIndex: number) => {
      if (events.length === 0) return;
      const last = events.length - 1;
      const clamped = Math.max(0, Math.min(last, nextIndex));
      if (clamped >= last) {
        interactionStore.scrubberToLive();
        return;
      }
      interactionStore.setScrubberCursor(clamped, events[clamped]?.seq ?? null);
    },
    [events, interactionStore],
  );

  const goLive = useCallback(() => {
    interactionStore.scrubberToLive();
    interactionStore.setScrubberPlaying(false);
    onTimeTravelView(null, null);
    onTimeTravelSeqChange?.(null, null);
  }, [interactionStore, onTimeTravelView, onTimeTravelSeqChange]);

  const cumulativeCost = useMemo(() => {
    if (state.liveFollow && activeRunView) return activeRunView.costSummary.totalUsd;
    const cutoff = currentSeq ?? 0;
    let total = 0;
    for (const event of events) {
      if (event.seq > cutoff) break;
      const cost = event.data?.costUsd;
      if (typeof cost === "number") total += cost;
    }
    return total;
  }, [state.liveFollow, activeRunView, currentSeq, events]);

  const semanticTickClass = (tone: Tone): string => {
    if (tone === "red") return "rejected";
    if (tone === "yellow") return "waiting";
    if (tone === "purple") return "artifact";
    return tone;
  };

  return (
    <div
      className={`scrubber-bar ${state.liveFollow ? "live" : "timetravel"}`}
      data-testid="timeline-scrubber"
      role="group"
      aria-label={pickLocale(locale, "运行时间轴", "Run Timeline")}
    >
      <div className="scrubber-controls">
        <button
          type="button"
          className="scrubber-btn"
          data-testid="scrubber-step-back"
          title={pickLocale(locale, "上一事件（←）", "Previous event")}
          aria-label={pickLocale(locale, "上一事件", "Previous event")}
          disabled={events.length === 0}
          onClick={() => scrubberStep(interactionStore, events, -1)}
        >
          <IconStepBack size={14} />
        </button>
        <button
          type="button"
          className="scrubber-btn play"
          data-testid="scrubber-play-btn"
          title={state.playing ? pickLocale(locale, "暂停（Space）", "Pause") : pickLocale(locale, "播放（Space）", "Play")}
          aria-label={state.playing ? pickLocale(locale, "暂停", "Pause") : pickLocale(locale, "播放", "Play")}
          aria-pressed={state.playing}
          onClick={() => scrubberTogglePlay(interactionStore, events)}
        >
          {state.playing ? <IconPause size={14} /> : <IconPlay size={14} />}
        </button>
        <button
          type="button"
          className="scrubber-btn"
          data-testid="scrubber-step-forward"
          title={pickLocale(locale, "下一事件（→）", "Next event")}
          aria-label={pickLocale(locale, "下一事件", "Next event")}
          disabled={events.length === 0}
          onClick={() => scrubberStep(interactionStore, events, 1)}
        >
          <IconStepForward size={14} />
        </button>
        <button
          type="button"
          className={`scrubber-btn rate ${state.playbackRate === 2 ? "on" : ""}`}
          title={pickLocale(locale, "回放倍速", "Playback speed")}
          aria-label={pickLocale(locale, "回放倍速", "Playback speed")}
          aria-pressed={state.playbackRate === 2}
          onClick={() => interactionStore.setScrubber({ playbackRate: state.playbackRate === 2 ? 1 : 2 })}
        >
          {state.playbackRate}x
        </button>
        <span className="scrubber-summary" title={describeEvent(currentEvent, resolveNodeName, locale)}>
          {describeEvent(currentEvent, resolveNodeName, locale)}
        </span>
        <span className="scrubber-cost" title={pickLocale(locale, "截至当前事件的累计费用", "Cumulative cost at this step")}>
          ${cumulativeCost.toFixed(3)}
        </span>
        <span className="scrubber-seq" data-testid="scrubber-seq-label">
          {currentSeq != null ? pickLocale(locale, `第 ${currentSeq} 步`, `Step #${currentSeq}`) : "—"}
        </span>
        {!state.liveFollow && currentSeq != null && onReplayFromStep ? (
          <button
            type="button"
            className="scrubber-replay-btn"
            data-testid="scrubber-replay-from-step-btn"
            title={pickLocale(locale, `从第 ${currentSeq} 步重新执行或分叉`, `Replay / fork from Step #${currentSeq}`)}
            onClick={() => onReplayFromStep(currentEvent?.nodeId ?? null, currentSeq)}
          >
            <IconPlay size={10} /> {pickLocale(locale, `从第 ${currentSeq} 步复跑`, `Replay #${currentSeq}`)}
          </button>
        ) : null}
        {state.liveFollow ? (
          <button type="button" className="scrubber-live-btn live" data-testid="scrubber-live-btn" title={pickLocale(locale, "实时跟随", "Following live")} onClick={goLive}>
            {pickLocale(locale, "实时", "Live")}
          </button>
        ) : (
          <button type="button" className="scrubber-live-btn timetravel" data-testid="scrubber-live-btn" title={pickLocale(locale, "回到实时视图", "Return to live view")} onClick={goLive}>
            {state.newEventsWhilePaused > 0
              ? pickLocale(locale, `+${state.newEventsWhilePaused} · 回到实时`, `+${state.newEventsWhilePaused} · Live`)
              : pickLocale(locale, "回到实时", "Back to Live")}
          </button>
        )}
      </div>

      <div className="scrubber-track">
        <input
          type="range"
          data-testid="scrubber-range"
          min={0}
          max={Math.max(0, lastIndex)}
          step={1}
          value={index}
          disabled={events.length === 0}
          aria-label={pickLocale(locale, "事件时间轴", "Event timeline")}
          onChange={(e) => seek(Number(e.target.value))}
        />
        <div className="scrubber-ticks" aria-hidden="true">
          {events.map((event, tickIndex) => {
            const tone = eventTone(event.type);
            const left = lastIndex > 0 ? (tickIndex / lastIndex) * 100 : 0;
            const isCurrent = tickIndex === index;
            return (
              <span
                key={event.seq}
                className={`scrubber-tick ${semanticTickClass(tone)} ${isCurrent ? "current" : ""}`}
                title={describeEvent(event, resolveNodeName, locale)}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => seek(tickIndex)}
                style={{
                  left: `${left}%`,
                  pointerEvents: "auto",
                  cursor: "pointer",
                  ...(isCurrent ? {} : { background: TONE_COLOR[tone] }),
                }}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}
