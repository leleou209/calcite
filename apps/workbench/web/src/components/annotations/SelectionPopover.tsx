/**
 * 会话标注捕获浮层（§1.2）：
 * - 可写一句局部要求，也可留空；
 * - Enter 确认，Shift+Enter 换行，Esc 取消，中文 IME 组词期间绝不误提交；
 * - 触控与鼠标均有明确确认按钮。
 */
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import "./annotations.css";

export interface SelectionPopoverProps {
  x: number;
  y: number;
  title: string;
  excerptPreview?: string;
  initialInstruction?: string;
  submitLabel?: string;
  onConfirm: (instruction: string) => void;
  onCancel: () => void;
}

export function SelectionPopover(props: SelectionPopoverProps) {
  const { x, y, title, excerptPreview, initialInstruction = "", submitLabel = "加入会话", onConfirm, onCancel } = props;
  const [instruction, setInstruction] = useState(initialInstruction);
  const [copied, setCopied] = useState(false);
  const composingRef = useRef(false);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const submittedRef = useRef(false);

  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onOutsidePointerDown = (ev: PointerEvent): void => {
      const target = ev.target as Node | null;
      if (target && popoverRef.current?.contains(target)) return;
      onCancel();
    };
    window.addEventListener("pointerdown", onOutsidePointerDown, true);
    return () => window.removeEventListener("pointerdown", onOutsidePointerDown, true);
  }, [onCancel]);

  const copyExcerpt = (): void => {
    if (!excerptPreview) return;
    void navigator.clipboard?.writeText(excerptPreview).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    }).catch(() => undefined);
  };

  const submit = (): void => {
    if (submittedRef.current) return;
    submittedRef.current = true;
    onConfirm(instruction.trim());
  };

  const clampedLeft = typeof window !== "undefined" ? Math.max(12, Math.min(window.innerWidth - 332, x)) : x;
  const clampedTop = typeof window !== "undefined" ? Math.max(12, Math.min(window.innerHeight - 190, y)) : y;

  const popoverNode = (
    <div
      ref={popoverRef}
      className="ann-popover"
      data-testid="selection-capture-popover"
      style={{ left: clampedLeft, top: clampedTop }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <strong style={{ fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {title}
        </strong>
        <button type="button" className="ann-icon-btn" aria-label="取消标注" onClick={onCancel}>
          ×
        </button>
      </div>
      {excerptPreview && (
        <div className="ann-popover-excerpt" title={excerptPreview}>
          “{excerptPreview.length > 120 ? `${excerptPreview.slice(0, 120)}…` : excerptPreview}”
        </div>
      )}
      <textarea
        ref={inputRef}
        className="ann-popover-input"
        data-testid="selection-popover-input"
        rows={2}
        value={instruction}
        placeholder="写一句局部要求（可留空，Enter 加入 / Shift+Enter 换行）"
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={() => {
          composingRef.current = false;
        }}
        onChange={(e) => setInstruction(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            onCancel();
            return;
          }
          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c" && excerptPreview) {
            const ta = inputRef.current;
            const hasLocalSelection = ta ? ta.selectionStart !== ta.selectionEnd : false;
            if (!hasLocalSelection) {
              e.preventDefault();
              copyExcerpt();
              return;
            }
          }
          if (e.key === "Enter" && !e.shiftKey) {
            const nativeComposing = (e.nativeEvent as KeyboardEvent).isComposing === true;
            if (composingRef.current || nativeComposing || e.keyCode === 229) return;
            e.preventDefault();
            submit();
          }
        }}
      />
      <div className="ann-popover-footer">
        <span style={{ fontSize: 11, color: "var(--text-2)" }}>Esc 放弃 · 不改源文件</span>
        <div style={{ display: "flex", gap: 6 }}>
          {excerptPreview && (
            <button type="button" className="btn tiny" onClick={copyExcerpt}>
              {copied ? "已复制" : "复制"}
            </button>
          )}
          <button type="button" className="btn tiny" onClick={onCancel}>
            取消
          </button>
          <button
            type="button"
            className="btn tiny primary"
            data-testid="selection-popover-confirm"
            onClick={submit}
          >
            {submitLabel}
          </button>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(popoverNode, document.body) : popoverNode;
}
