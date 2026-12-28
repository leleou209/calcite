/**
 * 工作台编辑器顶部多标签栏与操作按钮区（迁自 WorkbenchEditorModal.tsx，U10）。
 */
import type { RefObject } from "react";
import type { EditorView } from "@codemirror/view";
import type { InteractionStore } from "../../store/interaction-store.ts";
import { ElementIcon, UiIcon } from "../../components/icons.tsx";
import { useHorizontalWheelStrip } from "../../lib/horizontal-wheel-scroll.ts";
import {
  buildSafeTextSpan,
  sha256HexSync,
  type SelectionCaptureInput,
} from "../../lib/conversation-annotations.ts";
import type { EditorLanguage, EditorTab, EditorTabKind } from "./editor-modal-types.ts";

function EditorTabIcon({ kind, lang }: { kind: EditorTabKind; lang?: EditorLanguage }) {
  if (kind === "excalidraw") return <ElementIcon name="board" size={12} />;
  if (kind === "image") return <ElementIcon name="image" size={12} />;
  if (kind === "video") return <ElementIcon name="video" size={12} />;
  if (kind === "audio") return <ElementIcon name="audio" size={12} />;
  if (kind === "node") return <ElementIcon name="subgraph" size={12} />;
  if (lang === "javascript" || lang === "python") return <ElementIcon name="code" size={12} />;
  return <ElementIcon name="text" size={12} />;
}

export function EditorModalHeader({
  L,
  tabs,
  activeTab,
  activeTabId,
  newFileOpen,
  setNewFileOpen,
  setActiveTabId,
  isTabDirty,
  closeTab,
  isCodeTab,
  dirty,
  saving,
  inline,
  maximized,
  setMaximized,
  viewRef,
  interactionStore,
  onAddSelection,
  handleSaveCopyToWorkspace,
  handleSave,
  requestClose,
}: {
  L: (zh: string, en: string) => string;
  tabs: EditorTab[];
  activeTab: EditorTab | null;
  activeTabId: string | null;
  newFileOpen: boolean;
  setNewFileOpen: (v: boolean) => void;
  setActiveTabId: (id: string) => void;
  isTabDirty: (tab: EditorTab) => boolean;
  closeTab: (id: string) => void;
  isCodeTab: boolean;
  dirty: boolean;
  saving: boolean;
  inline?: boolean;
  maximized: boolean;
  setMaximized: (updater: (m: boolean) => boolean) => void;
  viewRef: RefObject<EditorView | null>;
  interactionStore: InteractionStore;
  onAddSelection?: (capture: SelectionCaptureInput) => void;
  handleSaveCopyToWorkspace: () => Promise<void>;
  handleSave: () => Promise<void>;
  requestClose: () => void;
}) {
  const { ref: tabsStripRef } = useHorizontalWheelStrip<HTMLDivElement>(activeTabId, tabs.length);
  return (
    <header className="editor-modal-head">
      <div className="editor-modal-tabs" role="tablist" ref={tabsStripRef}>
        {tabs.map((tab) => {
          const tabDirty = isTabDirty(tab);
          const isActive = !newFileOpen && activeTabId === tab.id;
          return (
            <div
              key={tab.id}
              className={`editor-tab-chip${isActive ? " active" : ""}`}
              style={{ maxWidth: 220, minWidth: 0 }}
            >
              <button
                type="button"
                role="tab"
                aria-selected={isActive}
                className="editor-tab-main"
                style={{ minWidth: 0, flex: "1 1 auto", overflow: "hidden" }}
                onClick={() => {
                  setNewFileOpen(false);
                  setActiveTabId(tab.id);
                }}
                title={tab.uri ?? tab.title}
              >
                <span className="editor-tab-glyph" aria-hidden="true" style={{ flex: "none", display: "inline-flex" }}>
                  <EditorTabIcon kind={tab.kind} lang={tab.language} />
                </span>
                <span title={tab.title} style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {tab.title}
                </span>
                {tabDirty && <i className="editor-dirty-dot" style={{ flex: "none" }} title={L("有未保存修改", "Unsaved changes")} />}
              </button>
              <button
                type="button"
                className="editor-tab-close"
                style={{ flex: "none" }}
                aria-label={L(`关闭 ${tab.title}`, `Close ${tab.title}`)}
                onClick={() => closeTab(tab.id)}
              >
                <UiIcon name="close" size={10} />
              </button>
            </div>
          );
        })}
        <button
          type="button"
          className={`editor-new-tab-btn${newFileOpen ? " active" : ""}`}
          data-testid="editor-new-file-btn"
          onClick={() => setNewFileOpen(true)}
          title={L("新建磁盘文件", "Create new file")}
        >
          {L("+ 新建文件", "+ New File")}
        </button>
      </div>

      <div className="editor-modal-actions">
        {!newFileOpen && activeTab && (
          <span className="editor-lang-pill mono">
            {activeTab.kind === "excalidraw"
              ? "EXCALIDRAW"
              : activeTab.kind === "office"
                ? (activeTab.title.split(".").pop()?.toUpperCase() || "OFFICE")
                : activeTab.kind === "image"
                  ? "IMAGE"
                  : activeTab.kind === "video"
                    ? "VIDEO"
                    : activeTab.kind === "audio"
                      ? "AUDIO"
                      : activeTab.language.toUpperCase()}
          </span>
        )}
        {!newFileOpen && activeTab && isCodeTab && onAddSelection && (
          <button
            type="button"
            className="btn small"
            data-testid="editor-add-selection-btn"
            title={L("将当前选中的代码或文本片段加入会话草稿（保留未保存内容）", "Add selected code/text ranges to conversation draft")}
            onClick={() => {
              const view = viewRef.current;
              if (!view || !onAddSelection) return;
              const docText = view.state.doc.toString();
              const ranges = view.state.selection.ranges.filter((r) => !r.empty);
              if (ranges.length === 0) {
                interactionStore.notify(L("请先在编辑器中选中一段代码或文本", "Select text in the editor first"), "warn");
                return;
              }
              const rev = sha256HexSync(docText);
              const isDirtyTab = activeTab.content !== activeTab.savedContent || !activeTab.uri;
              const origin = isDirtyTab
                ? ({ kind: "buffer", tabId: activeTab.id, label: activeTab.title } as const)
                : ({ kind: "asset", uri: activeTab.uri!, ...(activeTab.nodeUid ? { nodeUid: activeTab.nodeUid } : {}) } as const);
              let added = 0;
              for (const range of ranges) {
                const span = buildSafeTextSpan(docText, range.from, range.to);
                if (!span) continue;
                const startLine = view.state.doc.lineAt(span.from).number;
                const endLine = view.state.doc.lineAt(span.to).number;
                const lineTag = startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`;
                onAddSelection({
                  origin,
                  revision: rev,
                  target: { kind: "text", representation: "source", span },
                  snapshot: {
                    label: `${activeTab.title} · ${lineTag}${isDirtyTab ? " (未保存)" : ""}`,
                    excerpt: span.exact,
                    images: [],
                  },
                });
                added++;
              }
              if (added > 0) {
                interactionStore.notify(
                  L(`已将 ${added} 处选段加入会话草稿`, `Added ${added} text selection(s) to conversation draft`),
                  "success",
                );
              }
            }}
          >
            {L("选段加入会话", "Add Selection")}
          </button>
        )}
        {!newFileOpen && activeTab && isCodeTab && activeTab.readonly && (
          <button type="button" className="btn small" onClick={() => void handleSaveCopyToWorkspace()}>
            {L("只读 · 另存到 @workspace", "Read-only · Save Copy to @workspace")}
          </button>
        )}
        {!newFileOpen && activeTab && isCodeTab && !activeTab.readonly && (
          <button
            type="button"
            className="btn small primary"
            data-testid="editor-save-btn"
            disabled={saving || !dirty}
            onClick={() => void handleSave()}
          >
            {saving ? L("保存中…", "Saving…") : dirty ? L("保存 (Ctrl+S)", "Save (Ctrl+S)") : L("已保存", "Saved")}
          </button>
        )}
        {!inline && (
          <>
            <button
              type="button"
              className="btn small"
              onClick={() => setMaximized((m) => !m)}
              title={maximized ? L("还原浮窗尺寸", "Restore window size") : L("最大化编辑器", "Maximize editor")}
            >
              {maximized ? L("还原", "Restore") : L("全屏", "Fullscreen")}
            </button>
            <button
              type="button"
              className="icon-btn"
              data-testid="editor-close-btn"
              aria-label={L("关闭编辑器", "Close editor")}
              onClick={requestClose}
            >
              <UiIcon name="close" size={12} />
            </button>
          </>
        )}
      </div>
    </header>
  );
}

export function EditorModalFooter({
  L,
  newFileOpen,
  activeTab,
  isCodeTab,
}: {
  L: (zh: string, en: string) => string;
  newFileOpen: boolean;
  activeTab: EditorTab | null;
  isCodeTab: boolean;
}) {
  return (
    <footer className="editor-modal-foot">
      <span>
        {newFileOpen || !activeTab
          ? L("提示：所有新建或编辑后的文件都会实时同步到左侧「资源引入器」，可直接拖入画布使用", "Tip: Created or edited files sync immediately to Resources on the left and can be dragged onto the canvas.")
          : activeTab.kind === "excalidraw"
            ? L("提示：原生兼容 Obsidian .excalidraw / .excalidraw.md；支持 Ctrl+V 粘贴截图拼板，保存可导出高清 PNG + 语义文本", "Tip: Compatible with Obsidian .excalidraw / .excalidraw.md; paste images with Ctrl+V and export HD PNG + semantic text on save.")
            : activeTab.kind === "image"
              ? L("提示：支持缩放、旋转、翻转、框选裁剪或一键进 Excalidraw 画红圈标注；只读目录图片可一键另存到 @workspace", "Tip: Zoom, rotate, flip, crop, or annotate in Excalidraw; read-only images can be saved as a copy to @workspace.")
              : activeTab.kind === "office"
                ? L("提示：支持原位结构化预览 PDF / Word / PPT / Excel / CSV，可一键提取为 Markdown 供 AI 节点消费，或用本机软件打开", "Tip: Preview PDF, Word, PPT, Excel, or CSV inline, extract to Markdown for AI nodes, or open with native apps.")
                : activeTab.kind === "video" || activeTab.kind === "audio"
                  ? L("提示：原生流式播放支持拖动进度与倍速，后续扩展视频裁切与抽帧工具", "Tip: Supports scrubbing and playback speed control.")
                  : activeTab.kind === "node" && activeTab.nodeMode === "script_code"
                    ? L("提示：顶部写 // @in port:type 标签 或 // @out port:type 标签，保存时自动同步节点端口", "Tip: Declare // @in port:type Label or // @out port:type Label at the top to auto-sync node ports on save.")
                    : L(`${activeTab.uri ?? activeTab.title} · 输入 {{ 可补全上游节点输出 · Ctrl+S 保存`, `${activeTab.uri ?? activeTab.title} · Type {{ for upstream variables · Ctrl+S to save`)}
      </span>
      {!newFileOpen && activeTab && isCodeTab && (
        <span className="mono">
          {L(
            `${activeTab.content.split(/\r?\n/).length} 行 · ${activeTab.content.length} 字`,
            `${activeTab.content.split(/\r?\n/).length} lines · ${activeTab.content.length} chars`,
          )}
        </span>
      )}
    </footer>
  );
}
