/**
 * UX-P2-1 · Graph Blackboard State Schema Drawer.
 * Lets authors declare, edit, and remove typed state slots (including LangGraph `messages` with `append_by_id`)
 * directly from the canvas via `graph.apply` (`commitMode: "draft"`).
 */
import { useState } from "react";
import { CalciteSelect } from "../../../components/CalciteUi.tsx";
import { UiIcon } from "../../../components/icons.tsx";
import { pickLocale, type LocaleId } from "../../../lib/i18n.ts";
import type { Topology } from "../../../types.ts";

export type BlackboardReducerKind = "replace" | "append" | "append_by_id" | "merge_shallow";

export interface BlackboardSchemaDrawerProps {
  open: boolean;
  topology: Topology;
  locale: LocaleId;
  onClose: () => void;
  onApplyOps: (ops: Array<Record<string, unknown>>, message: string) => Promise<boolean>;
}

const VALUE_TYPE_OPTIONS = [
  { value: "messages", zh: "messages · 对话消息列表", en: "messages · Chat Message List" },
  { value: "json", zh: "json · 结构化对象/数组", en: "json · Structured Object/Array" },
  { value: "text", zh: "text · 文本字符串", en: "text · Text String" },
  { value: "number", zh: "number · 数值/计数器", en: "number · Number / Counter" },
] as const;

const REDUCER_OPTIONS: ReadonlyArray<{ value: BlackboardReducerKind; zh: string; en: string }> = [
  { value: "append_by_id", zh: "append_by_id · 按 ID 去重追加 (LangGraph)", en: "append_by_id · Deduplicated Append (LangGraph)" },
  { value: "replace", zh: "replace · 覆盖最新值", en: "replace · Overwrite Latest" },
  { value: "append", zh: "append · 数组末尾追加", en: "append · Append to List" },
  { value: "merge_shallow", zh: "merge_shallow · 浅合并对象键", en: "merge_shallow · Shallow Object Merge" },
];

const KEY_REGEX = /^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/;

export function BlackboardSchemaDrawer({
  open,
  topology,
  locale,
  onClose,
  onApplyOps,
}: BlackboardSchemaDrawerProps) {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [slotKey, setSlotKey] = useState("");
  const [slotTitle, setSlotTitle] = useState("");
  const [valueType, setValueType] = useState<string>("json");
  const [reducer, setReducer] = useState<BlackboardReducerKind>("replace");
  const [persistAcrossRuns, setPersistAcrossRuns] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!open) return null;

  const slots = Object.values(topology.blackboard ?? {});
  const hasMessagesSlot = Boolean(topology.blackboard?.messages);

  const upsertSlot = async (slot: {
    key: string;
    title: string;
    valueType: string;
    reducer: BlackboardReducerKind;
    initialValue?: unknown;
    persistAcrossRuns?: boolean;
  }): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const ok = await onApplyOps(
        [{ op: "upsert_blackboard_slot", slot }],
        L(`更新状态槽「${slot.key}」`, `Upsert state slot "${slot.key}"`),
      );
      if (ok) {
        setSlotKey("");
        setSlotTitle("");
      }
    } finally {
      setBusy(false);
    }
  };

  const removeSlot = async (key: string): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onApplyOps(
        [{ op: "remove_blackboard_slot", key }],
        L(`删除状态槽「${key}」`, `Remove state slot "${key}"`),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleSubmit = async (): Promise<void> => {
    const trimmedKey = slotKey.trim();
    if (!trimmedKey) {
      setError(L("状态槽键名不能为空", "State slot key cannot be empty"));
      return;
    }
    if (!KEY_REGEX.test(trimmedKey)) {
      setError(L("键名须以字母或下划线开头，仅含字母/数字/下划线/点/短横线", "Key must start with a letter or _ and use only alphanumeric, _, ., -"));
      return;
    }
    const defaultInit = valueType === "messages" ? [] : valueType === "number" ? 0 : valueType === "text" ? "" : {};
    await upsertSlot({
      key: trimmedKey,
      title: slotTitle.trim() || trimmedKey,
      valueType,
      reducer,
      initialValue: defaultInit,
      persistAcrossRuns,
    });
  };

  return (
    <aside
      className="ux2-bb-drawer nodrag nopan"
      data-testid="blackboard-schema-drawer"
      role="dialog"
      aria-label={L("图状态黑板管理", "Graph Blackboard State Schema")}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <header className="ux2-bb-head">
        <span className="ux2-bb-head-title">
          <UiIcon name="database" size={14} />
          <span>{L("状态黑板 Schema（State Slots）", "Graph State Schema (Blackboard)")}</span>
        </span>
        <button
          type="button"
          className="icon-btn lite"
          data-testid="blackboard-drawer-close-btn"
          aria-label={L("关闭状态黑板管理", "Close state schema drawer")}
          onClick={onClose}
        >
          <UiIcon name="close" size={12} />
        </button>
      </header>

      <div className="ux2-bb-body">
        <div className="ux2-bb-presets">
          <button
            type="button"
            className="btn tiny primary"
            data-testid="bb-preset-messages-btn"
            disabled={busy || hasMessagesSlot}
            onClick={() =>
              void upsertSlot({
                key: "messages",
                title: L("对话消息历史 (LangGraph)", "Conversation Messages (LangGraph)"),
                valueType: "messages",
                reducer: "append_by_id",
                initialValue: [],
                persistAcrossRuns: false,
              })
            }
          >
            <UiIcon name="plus" size={11} />
            <span>
              {hasMessagesSlot
                ? L("messages 已声明", "messages declared")
                : L("一键添加 messages (append_by_id)", "Add messages (append_by_id)")}
            </span>
          </button>
          <button
            type="button"
            className="btn tiny"
            data-testid="bb-preset-storyboard-btn"
            disabled={busy || Boolean(topology.blackboard?.storyboard)}
            onClick={() =>
              void upsertSlot({
                key: "storyboard",
                title: L("分镜与媒体清单", "Storyboard & Media Manifest"),
                valueType: "json",
                reducer: "merge_shallow",
                initialValue: { scenes: [] },
                persistAcrossRuns: false,
              })
            }
          >
            <UiIcon name="film" size={11} />
            <span>{L("+ storyboard (分镜)", "+ storyboard (json)")}</span>
          </button>
        </div>

        <div className="ux2-bb-slot-list" data-testid="blackboard-slot-list">
          {slots.length === 0 ? (
            <p className="hint" style={{ margin: 0 }}>
              {L("当前画布尚未声明状态槽。点击上方预设或下方表单添加，供单步大脑、工具节点与回环共享状态。", "No state slots declared yet. Use a preset above or the form below to share state across LLM Steps, ToolNodes, and loops.")}
            </p>
          ) : (
            slots.map((slot) => (
              <div key={slot.key} className="ux2-bb-slot-card" data-testid={`bb-slot-item-${slot.key}`}>
                <div className="ux2-bb-slot-top">
                  <strong className="mono" style={{ fontSize: 11.5 }}>{slot.key}</strong>
                  <button
                    type="button"
                    className="icon-btn lite"
                    data-testid={`bb-slot-remove-${slot.key}`}
                    disabled={busy}
                    aria-label={L(`删除状态槽 ${slot.key}`, `Remove slot ${slot.key}`)}
                    onClick={() => void removeSlot(slot.key)}
                  >
                    <UiIcon name="trash" size={11} />
                  </button>
                </div>
                <div className="ux2-bb-slot-meta">
                  <span>{slot.title}</span>
                  <span className="tag mono">{slot.valueType}</span>
                  <span className="tag mono">{slot.reducer ?? "replace"}</span>
                  {slot.persistAcrossRuns && <span className="tag">{L("跨运行持久", "Persistent")}</span>}
                </div>
              </div>
            ))
          )}
        </div>

        <form
          className="ux2-bb-form"
          data-testid="blackboard-slot-form"
          onSubmit={(e) => {
            e.preventDefault();
            void handleSubmit();
          }}
        >
          <strong style={{ fontSize: 11.5 }}>{L("新增自定义状态槽", "Add Custom State Slot")}</strong>
          <div className="ux2-edge-grid-2">
            <label className="ux2-edge-field">
              <span>{L("键名 (key)", "Key")}</span>
              <input
                type="text"
                className="input mono"
                data-testid="bb-slot-key-input"
                value={slotKey}
                placeholder="e.g. context_notes"
                onChange={(e) => {
                  setSlotKey(e.target.value);
                  if (error) setError(null);
                }}
              />
            </label>
            <label className="ux2-edge-field">
              <span>{L("显示名", "Title")}</span>
              <input
                type="text"
                className="input"
                data-testid="bb-slot-title-input"
                value={slotTitle}
                placeholder={L("可选说明名称", "Optional label")}
                onChange={(e) => setSlotTitle(e.target.value)}
              />
            </label>
          </div>
          <div className="ux2-edge-grid-2">
            <div className="ux2-edge-field">
              <span>{L("数据类型", "Value Type")}</span>
              <CalciteSelect
                compact
                testId="bb-slot-type-select"
                ariaLabel={L("数据类型", "Value Type")}
                value={valueType}
                onValueChange={(next) => {
                  setValueType(next);
                  if (next === "messages") setReducer("append_by_id");
                }}
                options={VALUE_TYPE_OPTIONS.map((o) => ({ value: o.value, label: L(o.zh, o.en) }))}
              />
            </div>
            <div className="ux2-edge-field">
              <span>{L("归并策略 (Reducer)", "Reducer")}</span>
              <CalciteSelect
                compact
                testId="bb-slot-reducer-select"
                ariaLabel={L("归并策略", "Reducer")}
                value={reducer}
                onValueChange={(next) => setReducer(next as BlackboardReducerKind)}
                options={REDUCER_OPTIONS.map((o) => ({ value: o.value, label: L(o.zh, o.en) }))}
              />
            </div>
          </div>
          <label className="check-row" style={{ fontSize: 11 }}>
            <input
              type="checkbox"
              checked={persistAcrossRuns}
              onChange={(e) => setPersistAcrossRuns(e.target.checked)}
            />
            <span>{L("跨运行持久保留 (persistAcrossRuns)", "Persist across runs")}</span>
          </label>
          {error && <div className="form-error" role="alert">{error}</div>}
          <button
            type="submit"
            className="btn small primary"
            data-testid="bb-slot-submit-btn"
            disabled={busy}
          >
            <UiIcon name="plus" size={12} />
            <span>{busy ? L("保存中…", "Saving…") : L("添加状态槽", "Add State Slot")}</span>
          </button>
        </form>
      </div>
    </aside>
  );
}
