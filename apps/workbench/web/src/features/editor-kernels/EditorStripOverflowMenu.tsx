/**
 * Searchable overflow quick-switcher popover for high-density Editor document strips.
 * Shown when the document strip overflows or has `>= 6` open documents.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { createPortal } from "react-dom";
import { UiIcon } from "../../components/icons.tsx";
import { resolveEditorDocBadge, type EditorDocumentEntry } from "../workbench-dock/editor-doc-strip-state.ts";

export interface EditorStripOverflowMenuProps {
  docs: readonly EditorDocumentEntry[];
  activeDocId: string | null;
  overflowing: boolean;
  L: (zh: string, en: string) => string;
  onFocusDoc: (docId: string) => void;
  onCloseDoc?: (docId: string) => void;
  onSaveAllDirty?: () => void | Promise<void>;
  savingAll?: boolean;
}

export function EditorStripOverflowMenu(props: EditorStripOverflowMenuProps): ReactElement | null {
  const { docs, activeDocId, overflowing, L, onFocusDoc, onCloseDoc, onSaveAllDirty, savingAll = false } = props;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 12, top: 80 });
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const dirtyCount = useMemo(() => docs.filter((d) => Boolean(d.dirty)).length, [docs]);
  const visible = overflowing || docs.length >= 6 || (dirtyCount > 0 && Boolean(onSaveAllDirty));

  useEffect(() => {
    if (!visible && open) setOpen(false);
  }, [visible, open]);

  useLayoutEffect(() => {
    if (!open || !btnRef.current) return;
    const rect = btnRef.current.getBoundingClientRect();
    const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
    const menuW = 320;
    const left = Math.max(8, Math.min(rect.right - menuW, vw - menuW - 8));
    setPos({ left, top: rect.bottom + 4 });
  }, [open, docs.length]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (ev: MouseEvent) => {
      const t = ev.target as Node | null;
      if ((menuRef.current && t && menuRef.current.contains(t)) || (btnRef.current && t && btnRef.current.contains(t))) {
        return;
      }
      setOpen(false);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  const filteredDocs = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return docs;
    return docs.filter((doc) =>
      doc.title.toLowerCase().includes(q) ||
      (doc.subtitle ?? "").toLowerCase().includes(q) ||
      (doc.relPath ?? "").toLowerCase().includes(q),
    );
  }, [docs, query]);

  if (!visible) return null;

  return (
    <div className="editor-strip-overflow-wrap">
      <button
        ref={btnRef}
        type="button"
        className={`editor-strip-overflow-btn${open ? " is-open" : ""}`}
        data-testid="editor-strip-overflow-btn"
        aria-expanded={open}
        aria-haspopup="menu"
        title={L("快速切换已打开的文档", "Quick switch open documents")}
        onClick={() => {
          setOpen((v) => !v);
          setQuery("");
        }}
      >
        <span>{dirtyCount > 0 ? L(`${docs.length} 个文件 · ${dirtyCount} 未保存`, `${docs.length} files · ${dirtyCount} dirty`) : L(`${docs.length} 个文件`, `${docs.length} files`)}</span>
        <UiIcon name="chevron-down" size={11} />
      </button>

      {open && typeof document !== "undefined" && (createPortal(
        <div
          ref={menuRef}
          className="editor-strip-overflow-menu"
          data-testid="editor-strip-overflow-menu"
          role="dialog"
          aria-label={L("已打开文档列表", "Open documents")}
          style={{ left: pos.left, top: pos.top }}
        >
          <div className="editor-strip-overflow-search-wrap">
            <UiIcon name="search" size={12} />
            <input
              type="text"
              autoFocus
              className="editor-strip-overflow-search"
              data-testid="editor-strip-overflow-search"
              value={query}
              placeholder={L("筛选已打开的文档…", "Filter open files…")}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <div className="editor-strip-overflow-list">
            {filteredDocs.length === 0 ? (
              <div className="editor-strip-overflow-empty">{L("无匹配文档", "No matching documents")}</div>
            ) : (
              filteredDocs.map((doc) => {
                const badge = resolveEditorDocBadge(doc);
                const isActive = doc.id === activeDocId;
                return (
                  <div
                    key={doc.id}
                    className={`editor-strip-overflow-row${isActive ? " is-active" : ""}`}
                    data-active={isActive ? "true" : undefined}
                  >
                    <button
                      type="button"
                      className="editor-strip-overflow-jump"
                      data-testid={`editor-strip-overflow-item-${doc.id}`}
                      onClick={() => {
                        onFocusDoc(doc.id);
                        setOpen(false);
                      }}
                    >
                      {doc.pinned && <UiIcon name="pin" size={10} />}
                      <span className={`editor-doc-badge tone-${badge.tone}`}>{badge.label}</span>
                      <span className="editor-strip-overflow-meta">
                        <span className="editor-strip-overflow-title">{doc.title}</span>
                        {doc.subtitle && doc.subtitle !== doc.title && (
                          <span className="editor-strip-overflow-sub">{doc.subtitle}</span>
                        )}
                      </span>
                      {doc.dirty && <span className="editor-doc-dirty-dot" />}
                    </button>
                    {onCloseDoc && !doc.pinned && (
                      <button
                        type="button"
                        className="editor-doc-tab-close"
                        aria-label={L(`关闭 ${doc.title}`, `Close ${doc.title}`)}
                        onClick={() => onCloseDoc(doc.id)}
                      >
                        <UiIcon name="close" size={11} />
                      </button>
                    )}
                  </div>
                );
              })
            )}
          </div>
          {onSaveAllDirty && (
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "6px 8px", borderTop: "1px solid var(--border)", background: "var(--surface-2)" }}>
              <span style={{ fontSize: 11, color: "var(--text-3)" }}>
                {dirtyCount > 0 ? L(`${dirtyCount} 份待保存`, `${dirtyCount} unsaved`) : L("全部已保存", "All saved")}
              </span>
              <button
                type="button"
                className={`ide-btn-chip${dirtyCount > 0 ? " solid" : ""}`}
                data-testid="editor-save-all-dirty-btn"
                disabled={dirtyCount === 0 || savingAll}
                onClick={() => {
                  void onSaveAllDirty();
                  setOpen(false);
                }}
              >
                <UiIcon name="save" size={11} />
                <span>{savingAll ? L("保存中…", "Saving…") : L("保存全部", "Save All")}</span>
              </button>
            </div>
          )}
        </div>,
        document.body,
      ) as unknown as ReactElement)}
    </div>
  );
}
