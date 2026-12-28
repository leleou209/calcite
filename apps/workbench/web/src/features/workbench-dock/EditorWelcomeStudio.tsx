/**
 * Flagship Editor Welcome Studio (`EditorWelcomeStudio`, Wave 3 Track W3-A).
 *
 * Renders the centered empty-state studio inside `[编辑器]` with:
 * - Studio header & capability summary
 * - Recent Documents strip (sorted by `docViews[].updatedAt` desc with color-coded badges)
 * - 6 One-Click Smart Templates (non-colliding creation via `createOfficeStarter` / text write)
 * - Symmetric Quick-Action Row with aligned keyboard shortcut badges
 */
import { useMemo, useState, type CSSProperties } from "react";
import type { WorkspaceIdeClient } from "../../api/workspace-ide-client.ts";
import { UiIcon } from "../../components/icons.tsx";
import { notifyMountsChanged } from "../../lib/desktop-bridge.ts";
import {
  buildUniqueTemplatePath,
  EDITOR_STUDIO_TEMPLATES,
  extractRecentDocPaths,
  type EditorStudioTemplate,
} from "../../lib/document-studio-helpers.ts";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import type { PersistedDocViewState } from "../../lib/workbench-tab-persistence.ts";
import { resolveEditorDocBadge } from "./editor-doc-strip-state.ts";
import { detectEditorSurfaceFlavor } from "./editor-tab-helpers.ts";

export interface EditorWelcomeStudioProps {
  client: WorkspaceIdeClient;
  docViews?: Record<string, PersistedDocViewState>;
  onOpenFile: (path: string, opts?: { line?: number; mountAlias?: string; readonly?: boolean }) => void;
  onCreateNewFile?: (relPath: string, initialContent?: string) => Promise<void> | void;
  onTriggerCustomNewFile: () => void;
  onOpenQuickOpen?: () => void;
  onOpenResourcesSidebar?: () => void;
  onOpenSearchSidebar?: () => void;
  onFileSaved?: (path: string) => void;
  onNotify?: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
}

export function EditorWelcomeStudio(props: EditorWelcomeStudioProps) {
  const {
    client, docViews, onOpenFile, onCreateNewFile, onTriggerCustomNewFile,
    onOpenQuickOpen, onOpenResourcesSidebar, onOpenSearchSidebar, onFileSaved, onNotify,
  } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [creatingId, setCreatingId] = useState<string | null>(null);

  const recentDocs = useMemo(() => extractRecentDocPaths(docViews, 6), [docViews]);

  const handleCreateTemplate = async (tpl: EditorStudioTemplate) => {
    if (creatingId) return;
    setCreatingId(tpl.id);
    try {
      const existing = new Set<string>();
      try {
        const stem = tpl.defaultPath.split("/").pop()?.replace(/\.[^.]+$/, "") || tpl.id;
        const listed = await client.listFiles({ q: stem, limit: 50 });
        for (const f of listed.files ?? []) existing.add(f.path.replace(/\\/g, "/").toLowerCase());
      } catch (err) {
        void err;
      }
      const targetPath = buildUniqueTemplatePath(tpl.defaultPath, existing);
      if (tpl.officeKind) {
        await client.createOfficeStarter({
          path: targetPath,
          kind: tpl.officeKind,
          title: L(tpl.labelZh, tpl.labelEn),
        });
      } else if (onCreateNewFile) {
        await onCreateNewFile(targetPath, tpl.starterContent ?? "");
      } else {
        await client.writeWorkspaceTextFile(targetPath, tpl.starterContent ?? "");
      }
      notifyMountsChanged();
      onFileSaved?.(targetPath);
      onOpenFile(targetPath);
      onNotify?.(L(`已从模板创建并打开 ${targetPath}`, `Created and opened ${targetPath}`), "success");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onNotify?.(L(`创建模板失败：${msg}`, `Template creation failed: ${msg}`), "error");
    } finally {
      setCreatingId(null);
    }
  };

  return (
    <section className="editor-welcome-surface" data-testid="editor-welcome-surface" aria-label={L("编辑器起始页", "Editor Welcome Studio")}>
      <div className="editor-welcome-studio-card">
        <header className="editor-welcome-hero">
          <div className="ide-empty-icon"><UiIcon name="sparkles" size={22} /></div>
          <h3 className="ide-empty-title">{L("方解石文档工作室", "Calcite Document Studio")}</h3>
          <p className="ide-empty-desc">
            {L(
              "统一处理 Markdown / Mermaid、Word / Excel / PPT / PDF / ODT / RTF、电子书与代码，支持 Open LSP 语义诊断、并排对比与专注模式。",
              "Unified workspace for Markdown/Mermaid, Word/Excel/PPT/PDF/ODT/RTF, E-Books, and code with live Open LSP, split compare, and Zen Focus mode.",
            )}
          </p>
        </header>

        {recentDocs.length > 0 && (
          <div className="editor-welcome-section" data-testid="editor-welcome-recent">
            <div className="editor-welcome-section-head">
              <span>{L("最近打开", "Recent Documents")}</span>
              <span className="mono subtle">{recentDocs.length}</span>
            </div>
            <div className="editor-welcome-recent-row">
              {recentDocs.map((item) => {
                const badge = resolveEditorDocBadge({
                  mode: "file",
                  fileName: item.title,
                  relPath: item.relPath,
                  flavor: detectEditorSurfaceFlavor(item.title),
                });
                return (
                  <button
                    key={item.docId}
                    type="button"
                    className="editor-welcome-recent-chip"
                    title={item.mountAlias === "workspace" ? item.relPath : `@${item.mountAlias}/${item.relPath}`}
                    onClick={() => onOpenFile(item.relPath, { mountAlias: item.mountAlias })}
                  >
                    <span className={`editor-doc-badge tone-${badge.tone}`}>{badge.label}</span>
                    <span className="editor-welcome-recent-name">{item.title}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="editor-welcome-section" data-testid="editor-welcome-templates">
          <div className="editor-welcome-section-head">
            <span>{L("一键新建智能模板", "Smart Starter Templates")}</span>
            <span className="subtle">{L("点击即生成并打开", "One click to create & open")}</span>
          </div>
          <div className="editor-welcome-tpl-grid">
            {EDITOR_STUDIO_TEMPLATES.map((tpl, idx) => (
              <button
                key={tpl.id}
                type="button"
                className="editor-tpl-card"
                data-testid={`editor-tpl-${tpl.id}`}
                disabled={creatingId !== null}
                style={{ "--tpl-idx": idx } as CSSProperties}
                onClick={() => { void handleCreateTemplate(tpl); }}
              >
                <div className="editor-tpl-card-top">
                  <span className={`editor-doc-badge tone-${tpl.tone}`}>{tpl.badge}</span>
                  <span className="editor-tpl-path mono">{creatingId === tpl.id ? L("创建中...", "Creating...") : tpl.defaultPath}</span>
                </div>
                <strong className="editor-tpl-title">{L(tpl.labelZh, tpl.labelEn)}</strong>
                <span className="editor-tpl-desc">{L(tpl.descZh, tpl.descEn)}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="editor-welcome-grid">
          <button
            type="button"
            className="editor-welcome-action is-accent"
            data-testid="editor-welcome-new-file"
            onClick={onTriggerCustomNewFile}
          >
            <UiIcon name="file-plus" size={15} />
            <span className="editor-welcome-action-text">
              <strong>{L("自定义新建文件", "Create Custom File")}</strong>
              <span>{L("创建任意代码、文档、Office 或白板文件", "Create any code, doc, Office, or whiteboard file")}</span>
            </span>
            <span className="ide-kbd">+</span>
          </button>

          {onOpenQuickOpen && (
            <button type="button" className="editor-welcome-action" data-testid="editor-welcome-quick-open" onClick={onOpenQuickOpen}>
              <UiIcon name="search" size={15} />
              <span className="editor-welcome-action-text">
                <strong>{L("快速打开文件", "Quick Open File")}</strong>
                <span>{L("模糊检索任意工作区文件", "Fuzzy search workspace files")}</span>
              </span>
              <span className="ide-kbd">Ctrl+P</span>
            </button>
          )}

          {onOpenResourcesSidebar && (
            <button type="button" className="editor-welcome-action" data-testid="editor-welcome-resources" onClick={onOpenResourcesSidebar}>
              <UiIcon name="folder-open" size={15} />
              <span className="editor-welcome-action-text">
                <strong>{L("展开左侧资源树", "Browse Resource Tree")}</strong>
                <span>{L("浏览本地目录与挂载素材", "Explore project & mounted assets")}</span>
              </span>
              <span className="ide-kbd">Ctrl+B</span>
            </button>
          )}

          {onOpenSearchSidebar && (
            <button type="button" className="editor-welcome-action" data-testid="editor-welcome-search" onClick={onOpenSearchSidebar}>
              <UiIcon name="search" size={15} />
              <span className="editor-welcome-action-text">
                <strong>{L("全文搜索与替换", "Global Search & Replace")}</strong>
                <span>{L("支持正则与跨文件预览替换", "Regex search & dry-run replace")}</span>
              </span>
              <span className="ide-kbd">Ctrl+Shift+F</span>
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
