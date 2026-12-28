/**
 * AI 助手粘贴文档卡片预览与编辑弹窗（Portal）。
 *
 * 支持查看全文、修改标题/正文、一键展开回输入框、复制全文或移除该文档。
 */
import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { IconClose, UiIcon } from "../../components/icons.tsx";
import {
  formatPastedDocSize,
  type PastedTextDocument,
} from "./pasted-document-logic.ts";

export interface PastedDocumentModalProps {
  L: (zh: string, en: string) => string;
  doc: PastedTextDocument;
  onSave: (id: string, patch: { title: string; content: string }) => void;
  onExpandToInput: (id: string) => void;
  onCopy: (text: string, toastMessage?: string) => void;
  onRemove: (id: string) => void;
  onClose: () => void;
}

export function PastedDocumentModal(props: PastedDocumentModalProps) {
  const { L, doc } = props;
  const [titleDraft, setTitleDraft] = useState(doc.title);
  const [contentDraft, setContentDraft] = useState(doc.content);

  useEffect(() => {
    setTitleDraft(doc.title);
    setContentDraft(doc.content);
  }, [doc.id, doc.title, doc.content]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        props.onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [props.onClose]);

  if (typeof document === "undefined") return null;

  const dirty = titleDraft.trim() !== doc.title || contentDraft !== doc.content;

  const handleSaveAndClose = (): void => {
    if (dirty) {
      props.onSave(doc.id, {
        title: titleDraft.trim() || doc.title,
        content: contentDraft,
      });
    }
    props.onClose();
  };

  return createPortal(
    <div
      className="pasted-doc-modal-backdrop"
      data-testid="pasted-doc-modal"
      role="dialog"
      aria-modal="true"
      aria-label={L("粘贴文档预览", "Pasted Document Preview")}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) handleSaveAndClose();
      }}
    >
      <div className="pasted-doc-modal-card">
        <div className="pasted-doc-modal-head">
          <div className="pasted-doc-modal-title-wrap">
            <UiIcon name={doc.kind === "code" ? "code" : doc.kind === "json" ? "braces" : doc.kind === "log" ? "terminal" : "file-text"} size={14} />
            <input
              type="text"
              className="pasted-doc-modal-title-input"
              value={titleDraft}
              aria-label={L("文档标题", "Document title")}
              onChange={(event) => setTitleDraft(event.target.value)}
            />
            <span className="pasted-doc-modal-meta mono">
              {doc.filename} · {L(`${doc.lineCount} 行`, `${doc.lineCount} lines`)} · {formatPastedDocSize(doc.byteSize)}
            </span>
          </div>
          <button
            type="button"
            className="icon-btn lite"
            aria-label={L("关闭预览", "Close preview")}
            onClick={handleSaveAndClose}
          >
            <IconClose size={13} />
          </button>
        </div>

        <textarea
          className="pasted-doc-modal-editor mono"
          value={contentDraft}
          spellCheck={false}
          aria-label={L("粘贴文档正文", "Pasted document content")}
          onChange={(event) => setContentDraft(event.target.value)}
        />

        <div className="pasted-doc-modal-foot">
          <div className="pasted-doc-modal-foot-left">
            <button
              type="button"
              className="btn tiny"
              data-testid="pasted-doc-expand-btn"
              onClick={() => {
                if (dirty) {
                  props.onSave(doc.id, { title: titleDraft.trim() || doc.title, content: contentDraft });
                }
                props.onExpandToInput(doc.id);
                props.onClose();
              }}
            >
              <UiIcon name="edit" size={11} /> {L("展开为输入框正文", "Inline into Composer")}
            </button>
            <button
              type="button"
              className="btn tiny"
              data-testid="pasted-doc-copy-btn"
              onClick={() => props.onCopy(contentDraft, L("已复制文档全文", "Copied document text"))}
            >
              <UiIcon name="copy" size={11} /> {L("复制全文", "Copy All")}
            </button>
            <button
              type="button"
              className="btn tiny danger"
              data-testid="pasted-doc-remove-btn"
              onClick={() => {
                props.onRemove(doc.id);
                props.onClose();
              }}
            >
              <UiIcon name="trash" size={11} /> {L("移除文档", "Remove")}
            </button>
          </div>
          <button
            type="button"
            className="btn tiny primary"
            data-testid="pasted-doc-done-btn"
            onClick={handleSaveAndClose}
          >
            {dirty ? L("保存并关闭", "Save & Close") : L("完成", "Done")}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  ) as unknown as ReactNode;
}
