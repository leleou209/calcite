/**
 * Wave B1 · AI 助手输入框行内 `@` 实时上下文联想菜单。
 */
import { useMemo } from "react";
import { UiIcon } from "../../components/icons.tsx";
import type { MountTreeEntry } from "../../types.ts";
import {
  buildMentionCandidates,
  extractActiveAtQuery,
  type MentionCandidate,
} from "./assistant-mention-logic.ts";

export { buildMentionCandidates, extractActiveAtQuery, type MentionCandidate };

export interface AssistantMentionMenuProps {
  query: string;
  selectedIndex: number;
  hasActiveGraph: boolean;
  workspaceEntries: readonly MountTreeEntry[];
  L: (zh: string, en: string) => string;
  onSelect: (candidate: MentionCandidate) => void;
  onHoverIndex: (idx: number) => void;
}

export function AssistantMentionMenu(props: AssistantMentionMenuProps) {
  const candidates = useMemo(
    () =>
      buildMentionCandidates({
        query: props.query,
        hasActiveGraph: props.hasActiveGraph,
        workspaceEntries: props.workspaceEntries,
        L: props.L,
      }),
    [props.L, props.hasActiveGraph, props.query, props.workspaceEntries],
  );

  if (candidates.length === 0) return null;
  const activeIdx = Math.max(0, Math.min(props.selectedIndex, candidates.length - 1));

  return (
    <div className="assistant-mention-popover" data-testid="assistant-mention-popover" role="listbox">
      <div className="assistant-mention-head">
        <span>{props.L("引用工作区上下文（↑↓ 选择，Enter/Tab 确认）", "Mention context (↑↓ navigate, Enter/Tab insert)")}</span>
      </div>
      {candidates.map((item, idx) => (
        <button
          key={item.id}
          type="button"
          role="option"
          aria-selected={idx === activeIdx}
          data-testid={`assistant-mention-item-${item.id}`}
          className={`assistant-mention-row ${idx === activeIdx ? "is-active" : ""}`}
          onMouseEnter={() => props.onHoverIndex(idx)}
          onMouseDown={(ev) => {
            ev.preventDefault();
            props.onSelect(item);
          }}
        >
          <UiIcon name={item.icon} size={12} />
          <strong className="mono">{item.label}</strong>
          <span className="assistant-mention-detail">{item.detail}</span>
        </button>
      ))}
    </div>
  );
}
