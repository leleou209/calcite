/**
 * Wave 3 · W3-3 实时流式观测面板。
 *
 * 纯展示组件：消费 InteractionStore.liveStreams[nodeUid]（由 App 的
 * onEphemeralEvent → appendStreamDelta / recordToolStart / recordToolFinish 写入）。
 * 绝不自行订阅 SSE，保证瞬时流与持久化 seq 轴彻底隔离。
 */
import { useCallback, useDeferredValue, useEffect, useRef, useState } from "react";
import { UiIcon } from "./icons.tsx";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { NodeLiveStreamBuffer, ToolCallTraceItem } from "../types.ts";

const REMARK_PLUGINS = [remarkGfm];
const AUTO_SCROLL_BOTTOM_THRESHOLD_PX = 24;
const STREAM_MARKDOWN_THROTTLE_MS = 100;
import type { InteractionStore } from "../store/interaction-store.ts";
import { interaction } from "../store/index.ts";
import { useNodeLiveStream } from "../store/hooks.ts";
import { mapPersistedToolTraces, type PersistedToolTrace } from "./wave3-ui-logic.ts";
import { formatToolName } from "../lib/ui-labels.ts";
import { localizeDuration } from "../features/runs/run-labels.ts";
import { pickLocale, useLocale, type LocaleId } from "../lib/i18n.ts";
import { ShimmerText, StatusBadge, ThinkingLoader } from "../ui-kit/index.ts";

export interface LiveStreamPanelProps {
  nodeUid: string;
  stream?: NodeLiveStreamBuffer | null;
  /** 可选直接绑定 InteractionStore，通过独立流通道订阅实时增量。 */
  interactionStore?: InteractionStore;
  /** 该节点当前是否处于运行中（驱动脉冲点与计时器）。 */
  running?: boolean;
  /** 选中节点在当前运行中的状态（用于在无实时 token 流时展示脚本/工具节点的终态与输出摘要）。 */
  nodeStatus?: string | null;
  /** 无实时 token 流时的终态输出文本摘要（stdout / 节点产物）。 */
  terminalOutput?: string | null;
  /** 无实时 token 流时的终态错误摘要（stderr / 失败详情）。 */
  terminalError?: string | null;
  /** 外部已知的 elapsedMs（优先级高于面板自计时）。 */
  elapsedMs?: number;
  title?: string;
  emptyHint?: string;
  /**
   * W4-6：历史 Run 的持久化工具留痕（`run.tools` 原始行）。
   * 仅当内存实时流没有 toolCalls 时回填展示，刷新页面后历史命令/读写记录不消失。
   */
  persistedTraces?: PersistedToolTrace[] | null;
}

const TOOL_LABELS_EN: Readonly<Record<string, string>> = {
  read: "Read File",
  read_file: "Read File",
  write: "Write File",
  write_file: "Write File",
  edit: "Edit File",
  edit_file: "Edit File",
  bash: "Run Command",
  run_command: "Run Command",
  grep: "Search Files",
  search_files: "Search Files",
  find: "Find Files",
  ls: "List Directory",
  list_dir: "List Directory",
  ask_human: "Ask Human",
  judge_decision: "Submit Verdict",
  submit_plan: "Submit Plan",
  submit_spec: "Submit Spec",
  office_parse: "Parse Document",
  web_search: "Web Search",
  fetch_url: "Fetch Web Page",
};

function localizeToolName(toolName: string | undefined | null, locale: LocaleId): string {
  if (locale !== "en-US") return formatToolName(toolName);
  if (!toolName) return "Tool Call";
  const key = toolName.trim();
  return TOOL_LABELS_EN[key] ?? TOOL_LABELS_EN[key.toLowerCase()] ?? key;
}

export function LiveStreamPanel(props: LiveStreamPanelProps) {
  const { nodeUid, running = false } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const nodeStream = useNodeLiveStream(props.interactionStore ?? interaction, nodeUid);
  const storeStream = nodeStream.buffer;
  const stream =
    props.stream && storeStream
      ? storeStream.updatedAt >= props.stream.updatedAt
        ? storeStream
        : props.stream
      : (props.stream ?? storeStream ?? null);
  const followRef = useRef(true);
  const [follow, setFollow] = useState(true);
  const [showThinking, setShowThinking] = useState(true);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const textRef = useRef<HTMLDivElement | null>(null);
  const firstSeen = useRef<number | null>(null);
  const [now, setNow] = useState(() => Date.now());

  followRef.current = follow;

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleOutputScroll = useCallback(() => {
    const el = textRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom <= AUTO_SCROLL_BOTTOM_THRESHOLD_PX;
    if (!nearBottom && followRef.current) {
      followRef.current = false;
      setFollow(false);
    } else if (nearBottom && !followRef.current) {
      followRef.current = true;
      setFollow(true);
    }
  }, []);

  // 运行中每秒刷新已用秒数（外部未提供 elapsedMs 时的兜底）。
  useEffect(() => {
    if (!running) return;
    if (firstSeen.current === null) firstSeen.current = Date.now();
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);

  useEffect(() => {
    if (!running) firstSeen.current = null;
  }, [running]);

  // 自动滚动到底部；手动暂停跟随后保持用户滚动位置。
  useEffect(() => {
    if (!followRef.current) return;
    const el = textRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [stream?.text, running]);

  const elapsedMs = typeof props.elapsedMs === "number"
    ? props.elapsedMs
    : running && firstSeen.current !== null
      ? Math.max(0, now - firstSeen.current)
      : 0;

  const text = stream?.text ?? "";
  const latestTextRef = useRef(text);
  latestTextRef.current = text;
  const [throttledText, setThrottledText] = useState(text);
  const markdownThrottleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastMarkdownCommitAtRef = useRef<number>(0);

  useEffect(() => {
    if (!running) {
      if (markdownThrottleTimerRef.current) {
        clearTimeout(markdownThrottleTimerRef.current);
        markdownThrottleTimerRef.current = null;
      }
      lastMarkdownCommitAtRef.current = Date.now();
      setThrottledText(text);
      return;
    }
    const elapsed = Date.now() - lastMarkdownCommitAtRef.current;
    if (elapsed >= STREAM_MARKDOWN_THROTTLE_MS) {
      if (markdownThrottleTimerRef.current) {
        clearTimeout(markdownThrottleTimerRef.current);
        markdownThrottleTimerRef.current = null;
      }
      lastMarkdownCommitAtRef.current = Date.now();
      setThrottledText(text);
      return;
    }
    if (!markdownThrottleTimerRef.current) {
      markdownThrottleTimerRef.current = setTimeout(() => {
        markdownThrottleTimerRef.current = null;
        lastMarkdownCommitAtRef.current = Date.now();
        setThrottledText(latestTextRef.current);
      }, STREAM_MARKDOWN_THROTTLE_MS - elapsed);
    }
  }, [text, running]);

  useEffect(() => {
    return () => {
      if (markdownThrottleTimerRef.current) clearTimeout(markdownThrottleTimerRef.current);
    };
  }, []);

  const deferredMarkdownText = useDeferredValue(throttledText);
  const thinking = stream?.thinking ?? "";
  const liveToolCalls = stream?.toolCalls ?? [];
  // W4-6：内存无实时工具时回填持久化留痕；两者都有时内存优先（history 只在刷新后补位）。
  const persistedCalls = liveToolCalls.length === 0 ? mapPersistedToolTraces(props.persistedTraces, nodeUid) : [];
  const toolCalls = liveToolCalls.length > 0 ? liveToolCalls : persistedCalls;
  const usingPersisted = liveToolCalls.length === 0 && persistedCalls.length > 0;
  const activeToolItem = toolCalls.find((item) => item.status === "running") ?? null;
  const hasToolError = toolCalls.some((item) => item.status === "error");
  const activeTools = toolCalls.filter((item) => item.status === "running").length;
  const normalizedStatus = (props.nodeStatus ?? "").trim().toLowerCase();
  const isTerminalFailed =
    !running && (normalizedStatus === "failed" || normalizedStatus === "error" || Boolean(props.terminalError?.trim()));
  const isTerminalDone =
    !running &&
    !isTerminalFailed &&
    (normalizedStatus === "completed" ||
      normalizedStatus === "complete" ||
      normalizedStatus === "done" ||
      normalizedStatus === "succeeded" ||
      normalizedStatus === "cached");
  const isTerminalSkipped =
    !running && (normalizedStatus === "skipped" || normalizedStatus === "cancelled" || normalizedStatus === "canceled");
  const terminalSnippet = (props.terminalOutput ?? "").trim() || (props.terminalError ?? "").trim();
  const copyableText = text || terminalSnippet;
  const handleCopyOutput = useCallback(async () => {
    if (!copyableText) return;
    try {
      await navigator.clipboard?.writeText(copyableText);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1500);
    } catch (err) {
      console.debug("[LiveStreamPanel] clipboard copy failed:", err);
    }
  }, [copyableText]);
  const displayChars = stream?.textChars ?? (terminalSnippet ? terminalSnippet.length : 0);
  const idleBadgeTone = isTerminalFailed || hasToolError
    ? "danger"
    : isTerminalDone || stream
      ? "success"
      : "neutral";
  const idleBadgeLabel = isTerminalFailed
    ? L("执行失败", "Failed")
    : isTerminalDone
      ? L("已完成", "Completed")
      : isTerminalSkipped
        ? L("已跳过", "Skipped")
        : stream
          ? L("上次记录", "Last Run")
          : L("空闲", "Idle");
  const thinkingLocale: "zh-CN" | "en-US" = locale === "en-US" ? "en-US" : "zh-CN";
  const streamPhases = activeToolItem
    ? [
        L(
          `正在${localizeToolName(activeToolItem.toolName, locale)}…`,
          `Running ${localizeToolName(activeToolItem.toolName, locale)}…`,
        ),
      ]
    : thinking.length > 0 && text.length === 0
      ? [L("思考推理中…", "Thinking…"), L("分析上下文…", "Analyzing context…")]
      : [L("生成中…", "Streaming…"), L("接收实时输出…", "Receiving tokens…")];
  const [expandedToolIds, setExpandedToolIds] = useState<Set<string>>(() => new Set());
  const toggleTool = (key: string): void => {
    setExpandedToolIds((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  return (
    <section className="live-stream-panel" data-node-uid={nodeUid} aria-label={L(`${nodeUid} 实时流`, `${nodeUid} live stream`)}>
      <header className="stream-head">
        <span className={`stream-pulse ${running ? "on" : ""}`} aria-hidden="true" />
        <span className="stream-title">{props.title ?? L("实时过程", "Live Stream")}</span>
        <span className="stream-state">
          {running ? (
            <ThinkingLoader
              size="sm"
              variant="plain"
              locale={thinkingLocale}
              phases={streamPhases}
              phase={activeToolItem ? 0 : undefined}
              loop={!activeToolItem}
            />
          ) : (
            <StatusBadge
              dot
              live={false}
              tone={idleBadgeTone}
              size="sm"
            >
              {idleBadgeLabel}
            </StatusBadge>
          )}
        </span>
        <span className="stream-metrics">
          <span title={L("已用时长", "Elapsed Time")}>{formatElapsed(elapsedMs, locale)}</span>
          <span title={L("文本累计字符", "Output Characters")}>{L(`${displayChars} 字符`, `${displayChars} chars`)}</span>
          {thinking.length > 0 && (
            <span title={L("思考累计字符", "Thinking Characters")}>
              {L(`${stream?.thinkingChars ?? 0} 思考`, `${stream?.thinkingChars ?? 0} thinking`)}
            </span>
          )}
          {toolCalls.length > 0 && (
            <span className={activeTools > 0 ? "live" : ""} title={L("工具操作次数", "Tool Calls")}>
              {L(
                `${toolCalls.length} 次操作${activeTools > 0 ? ` · ${activeTools} 运行中` : ""}`,
                `${toolCalls.length} ${toolCalls.length === 1 ? "call" : "calls"}${activeTools > 0 ? ` · ${activeTools} running` : ""}`,
              )}
            </span>
          )}
        </span>
      </header>

      {thinking.length > 0 && (
        <details
          className="stream-thinking"
          open={showThinking}
          onToggle={(event) => setShowThinking((event.currentTarget as HTMLDetailsElement).open)}
        >
          <summary>{L(`思考过程 · ${thinking.length} 字符`, `Thinking · ${thinking.length} chars`)}</summary>
          <pre>{thinking}</pre>
        </details>
      )}

      <div className="stream-text-wrap">
        <div className="stream-text-toolbar">
          <span className="eyebrow">{L("生成内容", "Output")}</span>
          {stream?.textTruncatedChars ? (
            <span className="stream-truncated" title={L("内容较长，仅保留最新部分", "Output truncated; showing latest portion")}>
              {L(`已截断 ${stream.textTruncatedChars} 字符`, `Truncated ${stream.textTruncatedChars} chars`)}
            </span>
          ) : null}
          <button
            type="button"
            className="stream-follow-toggle"
            data-testid="stream-copy-btn"
            disabled={!copyableText}
            title={L("复制生成内容", "Copy output")}
            onClick={() => void handleCopyOutput()}
          >
            <UiIcon name={copied ? "check" : "copy"} size={11} />
            <span>{copied ? L("已复制", "Copied") : L("复制", "Copy")}</span>
          </button>
          <button
            type="button"
            className={`stream-follow-toggle ${follow ? "on" : ""}`}
            data-testid="stream-follow-toggle"
            aria-pressed={follow}
            onClick={() => {
              const next = !follow;
              setFollow(next);
              followRef.current = next;
              if (next) {
                const el = textRef.current;
                if (el) el.scrollTop = el.scrollHeight;
              }
            }}
          >
            {follow ? L("跟随底部", "Auto-scroll") : L("已暂停跟随", "Paused")}
          </button>
        </div>
        {text ? (
          <div
            className="stream-text stream-markdown calcite-md"
            ref={textRef}
            onScroll={handleOutputScroll}
            data-testid="stream-markdown"
          >
            <ReactMarkdown remarkPlugins={REMARK_PLUGINS}>{deferredMarkdownText}</ReactMarkdown>
          </div>
        ) : terminalSnippet ? (
          <div
            className="stream-text"
            ref={textRef}
            onScroll={handleOutputScroll}
            data-testid="stream-terminal-output"
            style={{ whiteSpace: "pre-wrap" }}
          >
            {terminalSnippet}
          </div>
        ) : (
          <div className="stream-text stream-empty" ref={textRef} style={{ whiteSpace: "pre-wrap" }}>
            {props.emptyHint ?? (running ? L("等待输出开始…", "Waiting for output…") : L("尚无实时记录。运行一次后这里会逐字显示生成内容。", "No live stream yet. Run once to see output streamed here."))}
          </div>
        )}
      </div>

      {toolCalls.length > 0 && (
        <div className="stream-tools">
          <span className="eyebrow">
            {L(`执行记录 · ${toolCalls.length}`, `Tool Traces · ${toolCalls.length}`)}
            {usingPersisted ? L(" · 历史记录", " · Persisted") : ""}
          </span>
          <ul className="stream-tools-list">
            {toolCalls
              .slice()
              .reverse()
              .map((item) => {
                const key = `${item.traceId}-${item.startedAt}`;
                const expanded = expandedToolIds.has(key);
                const hasDetail = Boolean(item.argsSummary || item.resultPreview);
                return (
                  <li key={key} className={`stream-tool-card ${item.status} ${expanded ? "expanded" : ""}`}>
                    <button
                      type="button"
                      className="stream-tool-toggle"
                      aria-expanded={expanded}
                      disabled={!hasDetail}
                      onClick={() => toggleTool(key)}
                      title={hasDetail ? (expanded ? L("收起详情", "Collapse details") : L("展开查看详情", "Expand details")) : L("无更多详情", "No additional details")}
                    >
                      <span className="stream-tool-head">
                        <b>
                          {item.status === "running" ? (
                            <ShimmerText duration={1.8}>{localizeToolName(item.toolName, locale)}</ShimmerText>
                          ) : (
                            localizeToolName(item.toolName, locale)
                          )}
                        </b>
                        <StatusBadge
                          className={`tool-status ${item.status}`}
                          dot
                          live={item.status === "running"}
                          tone={item.status === "running" ? "info" : item.status === "error" ? "danger" : "success"}
                          size="sm"
                        >
                          {item.status === "running" ? L("运行中", "Running") : item.status === "error" ? L("失败", "Failed") : L("完成", "Done")}
                        </StatusBadge>
                        <span className="tool-duration">{formatToolDuration(item, locale)}</span>
                        {hasDetail && <span className="tool-expander" aria-hidden="true" style={{ display: "inline-flex" }}><UiIcon name={expanded ? "chevron-down" : "chevron-right"} size={10} /></span>}
                      </span>
                    </button>
                    {expanded ? (
                      <div className="tool-detail">
                        {item.argsSummary && (
                          <>
                            <span className="eyebrow">{L("传入内容", "Input")}</span>
                            <pre className="mono">{item.argsSummary}</pre>
                          </>
                        )}
                        {item.resultPreview && (
                          <>
                            <span className="eyebrow">{L("返回结果", "Result")}</span>
                            <pre className="mono">{item.resultPreview}</pre>
                          </>
                        )}
                      </div>
                    ) : (
                      <>
                        {item.argsSummary && <p className="tool-args mono">{item.argsSummary}</p>}
                        {item.resultPreview && <p className="tool-result mono">{item.resultPreview}</p>}
                      </>
                    )}
                  </li>
                );
              })}
          </ul>
        </div>
      )}
    </section>
  );
}

function formatElapsed(ms: number, locale: LocaleId): string {
  if (!Number.isFinite(ms) || ms <= 0) return pickLocale(locale, "0 秒", "0s");
  return localizeDuration(ms, locale);
}

function formatToolDuration(item: ToolCallTraceItem, locale: LocaleId): string {
  if (typeof item.durationMs === "number") return localizeDuration(item.durationMs, locale);
  if (item.status === "running") return "…";
  return "—";
}
