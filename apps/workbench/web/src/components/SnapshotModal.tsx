import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { Topology } from "../types.ts";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import { formatSnapshotMessage, suggestSnapshotTitle } from "../lib/snapshot-title.ts";
import { IconClose, UiIcon } from "./icons.tsx";

export { formatSnapshotMessage, suggestSnapshotTitle, type SuggestSnapshotTitleInput } from "../lib/snapshot-title.ts";

export interface SnapshotModalProps {
  open: boolean;
  topology: Topology | null;
  graphName?: string | null;
  hasDraftChanges: boolean;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: (message?: string) => void | Promise<void>;
}

export function SnapshotModal(props: SnapshotModalProps): ReactNode {
  const { open, topology, graphName, hasDraftChanges, busy = false, onCancel, onConfirm } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const titleId = useId();
  const currentVersion = topology?.version ?? 0;
  const nextVersion = currentVersion + 1;
  const suggestedTitle = suggestSnapshotTitle({ topology, graphName, nextVersion, locale });

  const [titleDraft, setTitleDraft] = useState("");
  const [noteDraft, setNoteDraft] = useState("");
  const composingRef = useRef(false);
  const titleInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setTitleDraft(suggestedTitle);
    setNoteDraft("");
    const timer = window.setTimeout(() => {
      const el = titleInputRef.current;
      if (el) {
        el.focus();
        el.select();
      }
    }, 20);
    return () => window.clearTimeout(timer);
  }, [open, suggestedTitle]);

  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !busy) {
        event.preventDefault();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, busy, onCancel]);

  if (!open || typeof document === "undefined") return null;

  const submit = (): void => {
    if (busy) return;
    const message = formatSnapshotMessage(titleDraft, noteDraft);
    void onConfirm(message);
  };

  return createPortal(
    <div
      className="calcite-confirm-backdrop"
      data-testid="snapshot-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) {
          onCancel();
        }
      }}
    >
      <form
        className="calcite-confirm-card snapshot-modal-card"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div className="snapshot-modal-head">
          <div className="snapshot-modal-head-left">
            <span className="calcite-confirm-badge tone-primary" aria-hidden="true">
              <UiIcon name="sparkles" size={14} />
            </span>
            <h3 id={titleId} className="calcite-confirm-title">
              {L("保存产线版本", "Save Pipeline Version")}
            </h3>
            <span className="snapshot-version-badge mono">v{nextVersion}</span>
          </div>
          <button
            type="button"
            className="icon-btn lite"
            aria-label={L("关闭保存版本弹框", "Close save version dialog")}
            disabled={busy}
            onClick={onCancel}
          >
            <IconClose size={14} />
          </button>
        </div>

        <p className="snapshot-modal-hint">
          {hasDraftChanges
            ? L(
                `产线「${graphName ?? topology?.name ?? "当前产线"}」有未保存改动；版本称号与备注均为可选，留空也可直接保存。`,
                `Pipeline "${graphName ?? topology?.name ?? "Active Pipeline"}" has unsaved draft changes. Version title and notes are optional.`,
              )
            : L(
                `当前草稿与 v${currentVersion || 1} 暂无结构改动；可填写版本称号与备注，或直接留空保存。`,
                `No structural changes since v${currentVersion || 1}. You may edit the title/notes or save directly.`,
              )}
        </p>

        <div className="snapshot-field">
          <div className="snapshot-field-head">
            <label htmlFor="snapshot-title-field" className="snapshot-field-label">
              {L("版本称号（建议，可修改或留空）", "Version Title (Suggested, optional)")}
            </label>
            <div className="snapshot-field-tools">
              {titleDraft !== suggestedTitle && (
                <button
                  type="button"
                  className="snapshot-link-btn"
                  data-testid="snapshot-reset-suggestion-btn"
                  onClick={() => setTitleDraft(suggestedTitle)}
                >
                  {L("恢复建议", "Reset")}
                </button>
              )}
              {titleDraft.length > 0 && (
                <button
                  type="button"
                  className="snapshot-link-btn"
                  data-testid="snapshot-clear-title-btn"
                  onClick={() => setTitleDraft("")}
                >
                  {L("清空", "Clear")}
                </button>
              )}
            </div>
          </div>
          <input
            ref={titleInputRef}
            id="snapshot-title-field"
            type="text"
            className="snapshot-input"
            data-testid="snapshot-title-input"
            value={titleDraft}
            disabled={busy}
            placeholder={L("留空将按默认版本记录保存…", "Leave blank to save with default version record…")}
            onChange={(event) => setTitleDraft(event.target.value)}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.nativeEvent.isComposing || composingRef.current || event.keyCode === 229)) {
                event.preventDefault();
              }
            }}
          />
        </div>

        <div className="snapshot-field">
          <label htmlFor="snapshot-note-field" className="snapshot-field-label">
            {L("版本备注（可选）", "Version Notes (Optional)")}
          </label>
          <textarea
            id="snapshot-note-field"
            className="snapshot-textarea"
            data-testid="snapshot-note-input"
            rows={3}
            value={noteDraft}
            disabled={busy}
            placeholder={L("补充本次改动要点、调优说明或回滚提示（可不填）…", "Notes on key changes, tuning rationale, or rollback context (optional)…")}
            onChange={(event) => setNoteDraft(event.target.value)}
          />
        </div>

        <div className="calcite-confirm-actions">
          <button
            type="button"
            className="btn small ghost calcite-confirm-cancel"
            data-testid="snapshot-modal-cancel"
            disabled={busy}
            onClick={onCancel}
          >
            {L("取消", "Cancel")}
          </button>
          <button
            type="submit"
            className="btn small calcite-confirm-btn tone-primary"
            data-testid="snapshot-modal-confirm"
            disabled={busy}
          >
            {busy ? L("保存中…", "Saving…") : L("保存版本", "Save Version")}
          </button>
        </div>
      </form>
    </div>,
    document.body,
  ) as unknown as ReactNode;
}
