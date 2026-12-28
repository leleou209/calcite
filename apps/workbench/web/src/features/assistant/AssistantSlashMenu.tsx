/**
 * Wave E · AI 助手输入框 `/` 斜杠命令与自定义技能目录弹窗。
 */
import { useMemo } from "react";
import { UiIcon, type UiIconName } from "../../components/icons.tsx";
import type { SlashCommandView } from "./assistant-agents-api.ts";
import {
  DEFAULT_CLIENT_SLASH_COMMANDS,
  extractActiveSlashQuery,
  filterSlashCommands,
  formatSlashInsertText,
} from "./assistant-slash-logic.ts";

export { DEFAULT_CLIENT_SLASH_COMMANDS, extractActiveSlashQuery, filterSlashCommands, formatSlashInsertText };

export interface AssistantSlashMenuProps {
  query: string;
  selectedIndex: number;
  commands: readonly SlashCommandView[];
  L: (zh: string, en: string) => string;
  onSelect: (cmd: SlashCommandView) => void;
  onHoverIndex: (idx: number) => void;
  onCreateCustomSkill?: () => void;
  onEditCustomSkill?: (cmd: SlashCommandView) => void;
  onDeleteCustomSkill?: (cmd: SlashCommandView) => void;
  onOpenSkillSource?: (cmd: SlashCommandView) => void;
}

function iconForCommand(cmd: SlashCommandView): UiIconName {
  if (cmd.source !== "builtin") return "sparkles";
  switch (cmd.name) {
    case "goal":
      return "target";
    case "plan":
      return "clipboard-list";
    case "team":
      return "robot";
    case "mission":
      return "workflow";
    case "compact":
      return "layers";
    case "schedule":
      return "clock";
    case "learn":
      return "archive";
    case "review":
      return "git-branch";
    case "fix":
      return "wand";
    case "checkpoint":
      return "refresh";
    default:
      return "terminal";
  }
}

export function AssistantSlashMenu(props: AssistantSlashMenuProps) {
  const { L } = props;
  const list = useMemo(() => filterSlashCommands(props.commands, props.query), [props.commands, props.query]);
  const activeIdx = Math.max(0, Math.min(props.selectedIndex, Math.max(0, list.length - 1)));

  return (
    <div className="assistant-mention-popover assistant-slash-popover" data-testid="assistant-slash-popover" role="listbox">
      <div className="assistant-mention-head assistant-slash-head">
        <span>{L("斜杠命令与技能目录（↑↓ 选择，Enter/Tab 确认）", "Slash Commands & Skills (↑↓ navigate, Enter/Tab)")}</span>
        {props.onCreateCustomSkill && (
          <button
            type="button"
            className="assistant-slash-new-btn"
            data-testid="assistant-slash-new-btn"
            onMouseDown={(ev) => {
              ev.preventDefault();
              props.onCreateCustomSkill?.();
            }}
          >
            <UiIcon name="plus" size={10} />
            <span>{L("新建技能", "New Skill")}</span>
          </button>
        )}
      </div>
      {list.length === 0 ? (
        <div className="assistant-slash-empty">
          {L("未匹配到命令；点击右上角「新建技能」可创建自定义 .calcite/commands/*.md", "No matching command; click New Skill to add one.")}
        </div>
      ) : (
        list.map((cmd, idx) => {
          const hint = L(cmd.argumentHintZh || cmd.argumentHint || "", cmd.argumentHint || "");
          const desc = L(cmd.descriptionZh, cmd.description);
          const badgeText =
            cmd.source === "workspace"
              ? L("项目技能", "Workspace")
              : cmd.source === "user"
                ? L("全局技能", "User")
                : cmd.mode === "goal"
                  ? L("自治", "Goal")
                  : null;
          const isCustom = cmd.source !== "builtin";
          const hasCustomActions =
            isCustom && Boolean(props.onEditCustomSkill || props.onOpenSkillSource || props.onDeleteCustomSkill);
          const rowInner = (
            <>
              <UiIcon name={iconForCommand(cmd)} size={12} />
              <strong className="mono">/{cmd.name}</strong>
              {hint && <span className="assistant-slash-hint mono">{hint}</span>}
              {badgeText && <span className={`assistant-slash-tag is-${cmd.source}`}>{badgeText}</span>}
              <span className="assistant-mention-detail">{desc}</span>
            </>
          );
          if (hasCustomActions) {
            return (
              <div
                key={cmd.id}
                role="option"
                aria-selected={idx === activeIdx}
                data-testid={`assistant-slash-item-${cmd.name}`}
                className={`assistant-mention-row assistant-slash-row ${idx === activeIdx ? "is-active" : ""}`}
                onMouseEnter={() => props.onHoverIndex(idx)}
                onMouseDown={(ev) => {
                  ev.preventDefault();
                  props.onSelect(cmd);
                }}
              >
                {rowInner}
                <span
                  className="assistant-slash-item-actions"
                  style={{ display: "inline-flex", alignItems: "center", gap: 2, flexShrink: 0 }}
                >
                  {props.onEditCustomSkill && (
                    <button
                      type="button"
                      className="icon-btn lite"
                      data-testid={`assistant-slash-edit-${cmd.name}`}
                      aria-label={L(`编辑技能 /${cmd.name}`, `Edit /${cmd.name}`)}
                      title={L("编辑技能", "Edit skill")}
                      onMouseDown={(ev) => {
                        ev.preventDefault();
                        ev.stopPropagation();
                        props.onEditCustomSkill?.(cmd);
                      }}
                      onClick={(ev) => {
                        ev.preventDefault();
                        ev.stopPropagation();
                        if (ev.detail === 0) props.onEditCustomSkill?.(cmd);
                      }}
                    >
                      <UiIcon name="edit" size={11} />
                    </button>
                  )}
                  {props.onOpenSkillSource && (
                    <button
                      type="button"
                      className="icon-btn lite"
                      data-testid={`assistant-slash-source-${cmd.name}`}
                      aria-label={L(`查看 /${cmd.name} 源码`, `Inspect /${cmd.name} .md source`)}
                      title={L("查看 .md 源文件", "Inspect .md source")}
                      onMouseDown={(ev) => {
                        ev.preventDefault();
                        ev.stopPropagation();
                        props.onOpenSkillSource?.(cmd);
                      }}
                      onClick={(ev) => {
                        ev.preventDefault();
                        ev.stopPropagation();
                        if (ev.detail === 0) props.onOpenSkillSource?.(cmd);
                      }}
                    >
                      <UiIcon name="file-text" size={11} />
                    </button>
                  )}
                  {props.onDeleteCustomSkill && (
                    <button
                      type="button"
                      className="icon-btn lite danger"
                      data-testid={`assistant-slash-delete-${cmd.name}`}
                      aria-label={L(`删除技能 /${cmd.name}`, `Delete /${cmd.name}`)}
                      title={L("删除技能", "Delete skill")}
                      onMouseDown={(ev) => {
                        ev.preventDefault();
                        ev.stopPropagation();
                        props.onDeleteCustomSkill?.(cmd);
                      }}
                      onClick={(ev) => {
                        ev.preventDefault();
                        ev.stopPropagation();
                        if (ev.detail === 0) props.onDeleteCustomSkill?.(cmd);
                      }}
                    >
                      <UiIcon name="trash" size={11} />
                    </button>
                  )}
                </span>
              </div>
            );
          }
          return (
            <button
              key={cmd.id}
              type="button"
              role="option"
              aria-selected={idx === activeIdx}
              data-testid={`assistant-slash-item-${cmd.name}`}
              className={`assistant-mention-row assistant-slash-row ${idx === activeIdx ? "is-active" : ""}`}
              onMouseEnter={() => props.onHoverIndex(idx)}
              onMouseDown={(ev) => {
                ev.preventDefault();
                props.onSelect(cmd);
              }}
            >
              {rowInner}
            </button>
          );
        })
      )}
    </div>
  );
}
