/**
 * UX-P2-6 · Interactive Prefab Chip Picker for Mission Launcher Authorization.
 * Replaces raw comma-separated prefab ID strings with toggleable chips + optional custom prefab entry.
 */
import { useMemo, useState } from "react";
import { UiIcon } from "../../../components/icons.tsx";
import { pickLocale, type LocaleId } from "../../../lib/i18n.ts";

export interface PrefabTagPickerProps {
  value: string;
  locale: LocaleId;
  onChange: (nextCsv: string) => void;
}

const RECOMMENDED_MISSION_PREFABS: ReadonlyArray<{ id: string; zh: string; en: string }> = [
  { id: "builtin:commander", zh: "指挥官", en: "Commander" },
  { id: "builtin:engineer", zh: "代码工程师", en: "Engineer" },
  { id: "builtin:inspector", zh: "质检员", en: "Verifier" },
  { id: "builtin:reader", zh: "只读检索员", en: "Reader" },
  { id: "builtin:agent", zh: "通用 Agent", en: "General Agent" },
  { id: "builtin:agent-llm-step", zh: "单步大脑", en: "LLM Step" },
  { id: "builtin:tool-node", zh: "工具执行节点", en: "ToolNode" },
  { id: "builtin:media-image", zh: "绘图节点", en: "Image Gen" },
  { id: "builtin:media-video-compose", zh: "视频合成", en: "Video Compose" },
];

function parseCsvIds(raw: string): string[] {
  return raw
    .split(/[,\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function PrefabTagPicker({ value, locale, onChange }: PrefabTagPickerProps) {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [customDraft, setCustomDraft] = useState("");
  const selectedList = useMemo(() => parseCsvIds(value), [value]);
  const selectedSet = useMemo(() => new Set(selectedList), [selectedList]);
  const knownIds = useMemo(() => new Set(RECOMMENDED_MISSION_PREFABS.map((p) => p.id)), []);
  const extraIds = useMemo(() => selectedList.filter((id) => !knownIds.has(id)), [selectedList, knownIds]);

  const toggleId = (id: string): void => {
    const next = selectedSet.has(id)
      ? selectedList.filter((item) => item !== id)
      : [...selectedList, id];
    onChange(next.join(", "));
  };

  const addCustom = (): void => {
    const trimmed = customDraft.trim();
    if (!trimmed) return;
    if (!selectedSet.has(trimmed)) {
      onChange([...selectedList, trimmed].join(", "));
    }
    setCustomDraft("");
  };

  return (
    <div className="ux2-prefab-picker" data-testid="mission-prefab-tag-picker">
      <div className="ux2-prefab-picker-chips">
        {RECOMMENDED_MISSION_PREFABS.map((item) => {
          const active = selectedSet.has(item.id);
          return (
            <button
              key={item.id}
              type="button"
              className={`ux2-prefab-chip${active ? " is-selected" : ""}`}
              data-testid={`mission-prefab-chip-${item.id}`}
              aria-pressed={active}
              title={item.id}
              onClick={() => toggleId(item.id)}
            >
              <UiIcon name={active ? "check" : "plus"} size={10} />
              <span>{L(item.zh, item.en)}</span>
            </button>
          );
        })}
        {extraIds.map((id) => (
          <button
            key={id}
            type="button"
            className="ux2-prefab-chip is-selected mono"
            data-testid={`mission-prefab-chip-${id}`}
            aria-pressed={true}
            onClick={() => toggleId(id)}
          >
            <UiIcon name="close" size={10} />
            <span>{id}</span>
          </button>
        ))}
      </div>
      <div className="ux2-prefab-picker-row">
        <input
          className="mr-input mono"
          data-testid="mission-launcher-prefabs"
          value={value}
          placeholder={L("逗号分隔预制件 ID，如 builtin:commander, builtin:engineer", "Comma-separated prefab IDs, e.g. builtin:commander, builtin:engineer")}
          onChange={(e) => onChange(e.target.value)}
        />
        <input
          className="mr-input mono"
          style={{ maxWidth: 160 }}
          data-testid="mission-prefab-custom-input"
          value={customDraft}
          placeholder={L("+ 自定义 ID", "+ Custom ID")}
          onChange={(e) => setCustomDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
              e.preventDefault();
              addCustom();
            }
          }}
        />
        <button
          type="button"
          className="btn tiny"
          data-testid="mission-prefab-custom-add-btn"
          disabled={!customDraft.trim()}
          onClick={addCustom}
        >
          {L("添加", "Add")}
        </button>
      </div>
    </div>
  );
}
