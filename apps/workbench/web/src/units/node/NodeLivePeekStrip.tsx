/**
 * Wave B (UX-2) · Isolated Canvas Live Token Peek strip.
 *
 * Subscribes ONLY to `useNodeLiveStream(store, nodeUid)` (the isolated ephemeral
 * liveStreams channel) so streaming tokens and active tool pills update inside
 * the running node card without causing canvas-wide re-renders.
 */
import type { InteractionStore } from "../../store/interaction-store.ts";
import { useNodeLiveStream } from "../../store/hooks.ts";
import { UiIcon } from "../../components/icons.tsx";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import type { FlowRunState } from "../../lib/flow-graph.ts";
import { localizeToolActionText } from "./node-card-i18n.tsx";

export interface NodeLivePeekStripProps {
  store: InteractionStore;
  nodeUid: string;
  runState: FlowRunState;
  locale: LocaleId;
}

const MAX_TAIL_CHARS = 140;

export function NodeLivePeekStrip({
  store,
  nodeUid,
  runState,
  locale,
}: NodeLivePeekStripProps) {
  const stream = useNodeLiveStream(store, nodeUid);
  if (runState !== "running") return null;

  const rawText = stream.textDelta.replace(/\s+/g, " ").trim();
  const rawThinking = stream.thinkingDelta.replace(/\s+/g, " ").trim();
  const activeRaw = rawText || rawThinking;
  const isThinkingOnly = !rawText && rawThinking.length > 0;
  const snippet =
    activeRaw.length > MAX_TAIL_CHARS
      ? `...${activeRaw.slice(-(MAX_TAIL_CHARS - 3))}`
      : activeRaw;
  const toolLabel = stream.activeTool
    ? localizeToolActionText(stream.activeTool.toolName, locale)
    : null;
  const statusTag = toolLabel
    ? toolLabel
    : isThinkingOnly
      ? pickLocale(locale, "思考中", "Thinking")
      : activeRaw
        ? pickLocale(locale, "实时生成", "Streaming")
        : pickLocale(locale, "正在执行...", "Running...");

  return (
    <div
      className="ux-live-peek-strip"
      data-testid={`live-node-ticker-${nodeUid}`}
      data-live-peek="true"
      title={toolLabel ? `${toolLabel}${activeRaw ? ` - ${activeRaw}` : ""}` : activeRaw || statusTag}
    >
      <div className="ux-live-peek-head">
        <span className="ux-live-peek-dot" aria-hidden="true" />
        {toolLabel ? (
          <span
            className="ux-live-peek-tool-pill"
            data-testid={`node-live-peek-tool-${nodeUid}`}
          >
            <UiIcon name="settings" size={9} />
            <span className="ux-live-peek-tool-label">{toolLabel}</span>
          </span>
        ) : (
          <span className="ux-live-peek-state-label">{statusTag}</span>
        )}
      </div>
      {snippet ? (
        <div
          className={`ux-live-peek-lines${isThinkingOnly ? " is-thinking" : ""}`}
          data-testid={`node-live-peek-text-${nodeUid}`}
        >
          {snippet}
        </div>
      ) : null}
    </div>
  );
}
