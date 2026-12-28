import { useCallback, useMemo, useRef, useState } from "react";
import type { Governance } from "@calcite/contract";
import type { TransportEvent } from "../../../api/transport.ts";
import { UiIcon } from "../../../components/icons.tsx";
import { reportKindLabel, requestKindLabel } from "../../../lib/governance-view.ts";
import { pickLocale, useLocale, type LocaleId } from "../../../lib/i18n.ts";

export interface MissionBoardMessage {
  id: string;
  orderId?: string;
  sender: string;
  mentions: string[];
  body: string;
  kind?: string;
  at: number;
  stepId?: string;
}

export interface MissionTimelineEntry {
  id: string;
  orderId: string;
  type: string;
  actor: string;
  summary: string;
  at: number;
  tokens?: number;
  usd?: number;
  durationMs?: number;
  toolName?: string;
  ok?: boolean;
}

export interface MissionLiveStreamItem {
  id: string;
  orderId: string;
  actor: string;
  kind: "started" | "delta" | "tool" | "finished" | "stall";
  text: string;
  toolName?: string;
  ok?: boolean;
  at: number;
  tokens?: number;
  usd?: number;
}

export interface MissionMentionOption {
  id: string;
  label: string;
  role: "all" | "commander" | "worker" | "ephemeral" | "assistant";
  orderId?: string;
  busy?: boolean;
}

export function normalizeBoardMessages(raw: unknown): MissionBoardMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: MissionBoardMessage[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const body = typeof rec.body === "string" ? rec.body : typeof rec.message === "string" ? rec.message : typeof rec.content === "string" ? rec.content : "";
    if (!body.trim()) continue;
    const fromObj = rec.from && typeof rec.from === "object" && !Array.isArray(rec.from)
      ? (rec.from as Record<string, unknown>)
      : null;
    const sender = typeof rec.sender === "string"
      ? rec.sender
      : typeof rec.author === "string"
        ? rec.author
        : typeof rec.from === "string"
          ? rec.from
          : typeof fromObj?.label === "string" && fromObj.label.trim()
            ? fromObj.label
            : typeof fromObj?.id === "string" && fromObj.id.trim()
              ? fromObj.id
              : "user";
    const mentions = Array.isArray(rec.mentions) ? rec.mentions.filter((m): m is string => typeof m === "string") : [];
    const at = typeof rec.at === "number" ? rec.at : typeof rec.createdAt === "number" ? rec.createdAt : typeof rec.timestamp === "number" ? rec.timestamp : i + 1;
    out.push({
      id: typeof rec.id === "string" ? rec.id : `bm-${i}`,
      ...(typeof rec.orderId === "string" ? { orderId: rec.orderId } : {}),
      sender,
      mentions,
      body,
      ...(typeof rec.kind === "string" ? { kind: rec.kind } : {}),
      at,
      ...(typeof rec.stepId === "string" ? { stepId: rec.stepId } : {}),
    });
  }
  return out;
}

export function normalizeTimelineEntries(raw: unknown): MissionTimelineEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: MissionTimelineEntry[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const orderId = typeof rec.orderId === "string" ? rec.orderId : "";
    const type = typeof rec.type === "string" ? rec.type : "event";
    const actorRaw = rec.actor;
    const actor = typeof actorRaw === "string"
      ? actorRaw
      : actorRaw && typeof actorRaw === "object" && "nodeUid" in actorRaw && typeof (actorRaw as { nodeUid?: unknown }).nodeUid === "string"
        ? (actorRaw as { nodeUid: string }).nodeUid
        : "commander";
    const at = typeof rec.at === "number" ? rec.at : i + 1;
    const toolName = typeof rec.tool === "string" ? rec.tool : undefined;
    const summary = typeof rec.reason === "string" ? rec.reason : toolName ? `${toolName}${rec.ok === false ? " (failed)" : ""}` : typeof rec.model === "string" ? rec.model : type;
    const tokens = (typeof rec.inputTokens === "number" ? rec.inputTokens : 0) + (typeof rec.outputTokens === "number" ? rec.outputTokens : 0);
    const usd = typeof rec.estimatedUsd === "number" ? rec.estimatedUsd : typeof rec.actualMicros === "number" ? rec.actualMicros / 1_000_000 : undefined;
    out.push({
      id: `${orderId}-${type}-${at}-${i}`,
      orderId,
      type,
      actor,
      summary,
      at,
      ...(tokens > 0 ? { tokens } : {}),
      ...(usd !== undefined ? { usd } : {}),
      ...(typeof rec.durationMs === "number" ? { durationMs: rec.durationMs } : {}),
      ...(toolName ? { toolName } : {}),
      ...(typeof rec.ok === "boolean" ? { ok: rec.ok } : {}),
    });
  }
  return out;
}

export function parseMissionStreamEvent(
  event: TransportEvent,
  locale: LocaleId,
): {
  streamItem?: MissionLiveStreamItem;
  mergeDelta?: boolean;
  toolUpdate?: { actor: string; toolName: string | null };
  usageDelta?: { orderId: string; inputTokens: number; outputTokens: number; estimatedUsd: number };
  shouldRefresh?: boolean;
} | null {
  const data = event.data ?? {};
  const orderId = typeof data.orderId === "string" ? data.orderId : "";
  const actorRaw = data.actor;
  const actor = typeof actorRaw === "string" && actorRaw.trim()
    ? actorRaw
    : actorRaw && typeof actorRaw === "object"
      ? (typeof (actorRaw as Record<string, unknown>).nodeUid === "string"
          ? String((actorRaw as Record<string, unknown>).nodeUid)
          : typeof (actorRaw as Record<string, unknown>).threadId === "string"
            ? `assistant:${String((actorRaw as Record<string, unknown>).threadId)}`
            : "commander")
      : "commander";
  const at = typeof data.at === "number" ? data.at : Date.now();
  const L = (zh: string, en: string) => pickLocale(locale, zh, en);

  if (event.type === "governance_turn_started") {
    const model = typeof data.model === "string" ? data.model : "";
    return {
      streamItem: {
        id: `start:${orderId}:${actor}:${at}`,
        orderId,
        actor,
        kind: "started",
        text: model ? L(`开始执行回合（${model}）`, `Turn started (${model})`) : L("开始执行回合", "Turn started"),
        at,
      },
    };
  }
  if (event.type === "governance_turn_delta" && typeof data.delta === "string" && data.delta) {
    return {
      mergeDelta: true,
      streamItem: { id: `delta:${orderId}:${actor}:${at}`, orderId, actor, kind: "delta", text: data.delta, at },
    };
  }
  if (event.type === "governance_tool_call" && typeof data.toolName === "string") {
    const toolName = data.toolName;
    const phase = data.phase === "end" ? "end" : "start";
    const argsSummary = typeof data.argsSummary === "string" && data.argsSummary.trim()
      ? data.argsSummary.trim().slice(0, 96)
      : "";
    return {
      toolUpdate: { actor, toolName: phase === "start" ? toolName : null },
      streamItem: {
        id: `tool:${orderId}:${actor}:${toolName}:${phase}:${at}`,
        orderId,
        actor,
        kind: "tool",
        toolName,
        ...(typeof data.ok === "boolean" ? { ok: data.ok } : {}),
        text: phase === "start"
          ? argsSummary
            ? L(`调用工具 ${toolName}：${argsSummary}`, `Calling ${toolName}: ${argsSummary}`)
            : L(`调用工具 ${toolName}`, `Calling tool ${toolName}`)
          : L(`工具 ${toolName} 已返回`, `Tool ${toolName} finished`),
        at,
      },
    };
  }
  if (event.type === "governance_turn_finished") {
    const inputTokens = typeof data.inputTokens === "number" ? data.inputTokens : 0;
    const outputTokens = typeof data.outputTokens === "number" ? data.outputTokens : 0;
    const estimatedUsd = typeof data.estimatedUsd === "number" ? data.estimatedUsd : 0;
    const outcome = typeof data.outcome === "string" ? data.outcome : "done";
    return {
      toolUpdate: { actor, toolName: null },
      ...(orderId && (inputTokens > 0 || outputTokens > 0 || estimatedUsd > 0)
        ? { usageDelta: { orderId, inputTokens, outputTokens, estimatedUsd } }
        : {}),
      streamItem: {
        id: `fin:${orderId}:${actor}:${at}`,
        orderId,
        actor,
        kind: "finished",
        text: L(`回合结束（${outcome}）`, `Turn finished (${outcome})`),
        tokens: inputTokens + outputTokens,
        usd: estimatedUsd,
        at,
      },
      shouldRefresh: true,
    };
  }
  if (event.type === "governance_stall_warning") {
    return {
      streamItem: {
        id: `stall:${orderId}:${at}`,
        orderId,
        actor,
        kind: "stall",
        text: L("检测到任务推进停滞，可在下方 @成员 发送纠偏指令。", "Stall detected. Mention a member below to steer."),
        at,
      },
    };
  }
  return null;
}

type FeedFilter = "all" | "board" | "stream" | "reports";

interface UnifiedFeedItem {
  id: string;
  category: "board" | "report" | "escalation" | "stream" | "timeline";
  orderId?: string;
  sender: string;
  badge?: string;
  mentions?: string[];
  body: string;
  at: number;
  meta?: string;
}

export interface MissionBoardFeedProps {
  view: Governance.View | null;
  selectedOrderId: string | null;
  boardMessages: readonly MissionBoardMessage[];
  timelineEntries: readonly MissionTimelineEntry[];
  liveStreamItems: readonly MissionLiveStreamItem[];
  mentionOptions: readonly MissionMentionOption[];
  draftText: string;
  sending: boolean;
  onDraftChange: (next: string) => void;
  onSelectOrder: (orderId: string) => void;
  onSubmitPost: (payload: { text: string; mentions: string[]; targetOrderId?: string }) => void;
}

function formatClock(ts: number): string {
  // 过滤 seq/revision 等合成序号（< 2001 年 Unix 毫秒），避免误显示为 08:00:01。
  if (!Number.isFinite(ts) || ts < 1_000_000_000_000) return "";
  try {
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
  } catch (err) {
    void err;
    return "";
  }
}

function shortOrderLabel(orderId: string): string {
  return orderId.length > 18 ? `${orderId.slice(0, 14)}…` : orderId;
}

export function extractMentionsFromText(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of text.matchAll(/@([A-Za-z0-9_.:-]+)/g)) {
    const token = match[1];
    if (token && !seen.has(token)) {
      seen.add(token);
      out.push(token);
    }
  }
  return out;
}

export function MissionBoardFeed({
  view,
  selectedOrderId,
  boardMessages,
  timelineEntries,
  liveStreamItems,
  mentionOptions,
  draftText,
  sending,
  onDraftChange,
  onSelectOrder,
  onSubmitPost,
}: MissionBoardFeedProps) {
  const [locale] = useLocale();
  const isZh = locale !== "en-US";
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);
  const [filter, setFilter] = useState<FeedFilter>("all");
  const [selectedOrderOnly, setSelectedOrderOnly] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  const items = useMemo<UnifiedFeedItem[]>(() => {
    const merged: UnifiedFeedItem[] = [];
    for (const msg of boardMessages) {
      merged.push({
        id: `board:${msg.id}`,
        category: "board",
        ...(msg.orderId ? { orderId: msg.orderId } : {}),
        sender: msg.sender,
        badge: msg.kind ?? L("留言", "Board"),
        mentions: msg.mentions,
        body: msg.body,
        at: msg.at,
      });
    }
    const orderSenderMap = new Map<string, string>();
    const orderLatestAt = new Map<string, number>();
    let maxKnownAt = 0;
    for (const msg of boardMessages) {
      if (msg.at >= 1_000_000_000_000) maxKnownAt = Math.max(maxKnownAt, msg.at);
    }
    for (const stream of liveStreamItems) {
      if (stream.at >= 1_000_000_000_000) maxKnownAt = Math.max(maxKnownAt, stream.at);
    }
    for (const entry of timelineEntries) {
      if (entry.at >= 1_000_000_000_000) {
        maxKnownAt = Math.max(maxKnownAt, entry.at);
        if (entry.orderId) {
          orderLatestAt.set(entry.orderId, Math.max(orderLatestAt.get(entry.orderId) ?? 0, entry.at));
        }
      }
    }
    if (view) {
      for (const ord of view.orders) {
        const label = ord.assignee.kind === "commander"
          ? ord.assignee.nodeUid
          : L("助手协调者", "Assistant Coordinator");
        orderSenderMap.set(ord.id, label);
      }
      for (const item of view.pending) {
        const r = item.report;
        const baseAt = orderLatestAt.get(item.orderId) ?? maxKnownAt;
        const reportAt = baseAt > 0 ? baseAt + r.seq : r.seq;
        merged.push({
          id: `report:${r.id}:${r.seq}`,
          category: "report",
          orderId: item.orderId,
          sender: orderSenderMap.get(item.orderId) ?? shortOrderLabel(item.orderId),
          badge: reportKindLabel(r.kind ?? (r.final ? "final" : "progress"), locale),
          body: r.summary,
          at: reportAt,
          meta: L(`第 ${r.attempt} 轮 · 证据 ${r.proofs.length}`, `Attempt ${r.attempt} · ${r.proofs.length} proof(s)`),
        });
      }
      for (const req of view.requests) {
        if (req.state !== "pending") continue;
        const sender = req.requester === "user"
          ? L("用户", "User")
          : req.requester.kind === "assistant"
            ? L("助手协调者", "Assistant Coordinator")
            : req.requester.nodeUid;
        const baseAt = orderLatestAt.get(req.orderId) ?? maxKnownAt;
        const reqAt = baseAt > 0 ? baseAt + req.revision : req.revision;
        merged.push({
          id: `req:${req.id}:${req.revision}`,
          category: "escalation",
          orderId: req.orderId,
          sender,
          badge: requestKindLabel(req.input.kind, locale),
          body: req.input.kind === "support" ? req.input.question : req.input.reason,
          at: reqAt,
          meta: req.id,
        });
      }
    }
    for (const entry of timelineEntries) {
      if (entry.type === "claim" || entry.type === "release") continue;
      const metaParts = [
        entry.toolName,
        entry.tokens && entry.tokens > 0 ? `${entry.tokens} tok` : "",
        entry.usd && entry.usd > 0 ? `$${entry.usd.toFixed(4)}` : "",
        entry.durationMs && entry.durationMs > 0 ? `${entry.durationMs}ms` : "",
      ].filter(Boolean);
      merged.push({
        id: `tl:${entry.id}`,
        category: "timeline",
        orderId: entry.orderId,
        sender: entry.actor,
        badge: entry.type,
        body: entry.summary,
        at: entry.at,
        ...(metaParts.length > 0 ? { meta: metaParts.join(" · ") } : {}),
      });
    }
    for (const stream of liveStreamItems) {
      const metaParts = [
        stream.toolName,
        stream.tokens && stream.tokens > 0 ? `${stream.tokens} tok` : "",
        stream.usd && stream.usd > 0 ? `$${stream.usd.toFixed(4)}` : "",
      ].filter(Boolean);
      merged.push({
        id: `stream:${stream.id}`,
        category: stream.kind === "stall" ? "escalation" : "stream",
        orderId: stream.orderId,
        sender: stream.actor,
        badge: stream.kind === "tool" ? L("工具调用", "Tool") : stream.kind === "finished" ? L("回合完成", "Turn Done") : stream.kind === "stall" ? L("停滞告警", "Stall") : L("实时流", "Live"),
        body: stream.text,
        at: stream.at,
        ...(metaParts.length > 0 ? { meta: metaParts.join(" · ") } : {}),
      });
    }
    merged.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
    return merged;
  }, [boardMessages, view, timelineEntries, liveStreamItems, locale, isZh, L]);

  const visibleItems = useMemo(
    () =>
      items.filter((item) => {
        if (selectedOrderOnly && selectedOrderId && item.orderId && item.orderId !== selectedOrderId) return false;
        if (filter === "board") return item.category === "board";
        if (filter === "stream") return item.category === "stream" || item.category === "timeline";
        if (filter === "reports") return item.category === "report" || item.category === "escalation";
        return true;
      }),
    [items, filter, selectedOrderOnly, selectedOrderId],
  );

  const insertMention = (option: MissionMentionOption): void => {
    const token = `@${option.id}`;
    const trimmed = draftText.trimEnd();
    const next = trimmed.includes(token) ? draftText : trimmed.length > 0 ? `${trimmed} ${token} ` : `${token} `;
    onDraftChange(next);
    inputRef.current?.focus();
  };

  const handleSend = (): void => {
    const text = draftText.trim();
    if (!text || sending) return;
    const mentions = extractMentionsFromText(text);
    const matchedMention = mentionOptions.find((opt) => mentions.includes(opt.id) && opt.orderId);
    const targetOrderId = matchedMention?.orderId ?? selectedOrderId ?? undefined;
    onSubmitPost({ text, mentions, ...(targetOrderId ? { targetOrderId } : {}) });
  };

  return (
    <section className="mr-pane" data-testid="mission-board-feed" aria-label={L("统一协作与实时动态板", "Unified Live Board")}>
      <header className="mr-pane-head">
        <span className="mr-pane-title">
          <UiIcon name="messages" size={12} />
          <span>{L("协作动态", "Live Board")}</span>
          <span className="mr-chip mono">{visibleItems.length}</span>
        </span>
        <div className="mr-board-filters">
          {(
            [
              ["all", L("全部", "All")],
              ["board", L("留言", "Board")],
              ["stream", L("实时", "Stream")],
              ["reports", L("汇报", "Reports")],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`mr-filter-chip${filter === key ? " active" : ""}`}
              data-testid={`mission-feed-filter-${key}`}
              onClick={() => setFilter(key)}
            >
              {label}
            </button>
          ))}
          {selectedOrderId ? (
            <button
              type="button"
              className={`mr-filter-chip${selectedOrderOnly ? " active" : ""}`}
              data-testid="mission-feed-scope-toggle"
              onClick={() => setSelectedOrderOnly((prev) => !prev)}
            >
              {L("仅当前任务", "Selected Only")}
            </button>
          ) : null}
        </div>
      </header>

      <div className="mr-pane-scroll">
        {visibleItems.length === 0 ? (
          <div className="mr-empty" data-testid="mission-board-empty">
            {L("暂无动态。在顶部发起任务，或在下方 @成员 发送实时引导指令。", "No activity yet. Launch a mission above or mention a member below to steer.")}
          </div>
        ) : (
          <div className="mr-feed-list">
            {visibleItems.map((item) => (
              <article key={item.id} className={`mr-feed-item kind-${item.category}`} data-testid={`mission-feed-item-${item.category}`}>
                <div className="mr-feed-head">
                  <span className="mr-feed-sender">
                    <span>{item.sender}</span>
                    {item.badge ? <span className="mr-chip">{item.badge}</span> : null}
                    {item.orderId ? (
                      <button
                        type="button"
                        className="mr-link-btn"
                        title={item.orderId}
                        onClick={() => onSelectOrder(item.orderId!)}
                      >
                        {shortOrderLabel(item.orderId)}
                      </button>
                    ) : null}
                  </span>
                  <span className="mr-feed-time">
                    {[item.meta, formatClock(item.at)].filter(Boolean).join(" · ")}
                  </span>
                </div>
                {item.mentions && item.mentions.length > 0 ? (
                  <div className="mr-meta-row">
                    {item.mentions.map((m) => (
                      <span key={m} className="mr-mention-tag">@{m}</span>
                    ))}
                  </div>
                ) : null}
                <div className="mr-feed-body">{item.body}</div>
              </article>
            ))}
          </div>
        )}
      </div>

      <footer className="mr-composer" data-testid="mission-board-composer">
        <div className="mr-mention-bar" aria-label={L("快速提及成员", "Quick Mentions")}>
          {mentionOptions.map((opt) => (
            <button
              key={opt.id}
              type="button"
              className="mr-mention-chip"
              data-testid={`mission-mention-chip-${opt.id}`}
              title={opt.label}
              onClick={() => insertMention(opt)}
            >
              <span>@{opt.id}</span>
            </button>
          ))}
        </div>
        <div className="mr-composer-row">
          <textarea
            ref={inputRef}
            className="mr-composer-input"
            data-testid="mission-board-input"
            rows={2}
            value={draftText}
            placeholder={L("输入指令或 @成员 实时纠偏（Enter 发送，Shift+Enter 换行）…", "Send steering message or @member (Enter to send, Shift+Enter for newline)...")}
            onChange={(event) => onDraftChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                handleSend();
              }
            }}
          />
          <button
            type="button"
            className="mr-btn primary"
            data-testid="mission-board-send-btn"
            disabled={sending || !draftText.trim()}
            onClick={handleSend}
          >
            <UiIcon name="send" size={12} />
            <span>{sending ? L("发送中…", "Sending…") : L("发送", "Send")}</span>
          </button>
        </div>
      </footer>
    </section>
  );
}
