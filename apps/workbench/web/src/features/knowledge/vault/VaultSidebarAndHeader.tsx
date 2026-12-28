/**
 * Vault 侧边栏新建表单与编辑区顶部工具条（迁自 VaultWorkspacePage.tsx，U09 内部拆分）。
 */
import { CopyReference } from "../../../components/VaultCatalog.tsx";
import { vaultReference } from "../../../components/vault-catalog.ts";
import { IconPlus, UiIcon } from "../../../components/icons.tsx";
import { dispatchAssistantPrompt, dispatchOpenWorkspaceFile } from "../../editor-kernels/editor-ai-events.ts";
import { localizeKnowledgeTitle } from "../DataKnowledgePanels.tsx";
import {
  formatBadgeText,
  tierLabel,
  type VaultFormat,
  type VaultReadView,
  type VaultSelectionTarget,
  type VaultTier,
  type VaultTreeView,
} from "./vault-types.ts";

export function VaultSidebarTop({
  L,
  cabinetCount,
  current,
  showNewFile,
  setShowNewFile,
  setNewFilePath,
  showNewFolder,
  setShowNewFolder,
  setNewFolderName,
  searchQuery,
  setSearchQuery,
  formatFilter,
  setFormatFilter,
  playbookCount,
  tree,
  navigate,
}: {
  L: (zh: string, en: string) => string;
  cabinetCount: number;
  current: string;
  showNewFile: boolean;
  setShowNewFile: (v: boolean | ((p: boolean) => boolean)) => void;
  setNewFilePath: (p: string) => void;
  showNewFolder: boolean;
  setShowNewFolder: (v: boolean | ((p: boolean) => boolean)) => void;
  setNewFolderName: (p: string) => void;
  searchQuery: string;
  setSearchQuery: (q: string) => void;
  formatFilter: "all" | VaultFormat | "playbook";
  setFormatFilter: (f: "all" | VaultFormat | "playbook") => void;
  playbookCount: number;
  tree: VaultTreeView | null;
  navigate: (t: VaultSelectionTarget | null, p?: string) => void;
}) {
  return (
    <>
      <button className="vc-home" type="button" onClick={() => navigate(null, current)}>
        <UiIcon name="archive" size={14} /> {L("浏览文件柜", "Browse cabinets")}
        <span>{cabinetCount}</span>
      </button>
      <div className="vault-sidebar-top">
        <div className="vault-sidebar-actions">
          <button
            type="button"
            className="btn small primary"
            data-testid="vault-new-file-btn"
            onClick={() => {
              setShowNewFile((v) => !v);
              if (!showNewFile) setNewFilePath(current ? current + "/" : "");
              setShowNewFolder(false);
            }}
          >
            <IconPlus size={12} /> {L("新建文件", "New File")}
          </button>
          <button
            type="button"
            className="btn small"
            data-testid="vault-new-folder-btn"
            onClick={() => {
              setShowNewFolder((v) => !v);
              setShowNewFile(false);
              if (!showNewFolder) setNewFolderName(current ? current + "/" : "");
            }}
          >
            <UiIcon name="folder" size={12} /> {L("目录", "Folder")}
          </button>
        </div>
        <input
          type="text"
          className="kb-search-input"
          data-testid="vault-search-input"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder={L("筛选记忆、标签、控制说明…", "Filter notes, tags, playbooks…")}
        />
        <div className="vault-format-pills" data-testid="vault-format-pills">
          {(["all", "md", "csv", "txt", "kv", "playbook"] as const).map((fmt) => (
            <button
              key={fmt}
              type="button"
              className={`vault-fmt-pill ${formatFilter === fmt ? "active" : ""}`}
              data-testid={`vault-filter-${fmt}`}
              onClick={() => setFormatFilter(fmt)}
            >
              {fmt === "all" ? L("全部", "All") : fmt === "playbook" ? L("控制", "Ctrl") : fmt.toUpperCase()}
              {fmt === "playbook" ? (
                <span>{playbookCount}</span>
              ) : fmt !== "all" && tree ? (
                <span>{tree.formatCounts[fmt]}</span>
              ) : null}
            </button>
          ))}
        </div>
      </div>
    </>
  );
}

export function VaultInlineCreateForms({
  L,
  isZh,
  showNewFile,
  setShowNewFile,
  newFileFormat,
  setNewFileFormat,
  newFileTier,
  setNewFileTier,
  newFilePath,
  setNewFilePath,
  dirty,
  handleCreateFile,
  showNewFolder,
  setShowNewFolder,
  newFolderName,
  setNewFolderName,
  handleCreateFolder,
}: {
  L: (zh: string, en: string) => string;
  isZh: boolean;
  showNewFile: boolean;
  setShowNewFile: (v: boolean) => void;
  newFileFormat: VaultFormat;
  setNewFileFormat: (fmt: VaultFormat) => void;
  newFileTier: VaultTier;
  setNewFileTier: (t: VaultTier) => void;
  newFilePath: string;
  setNewFilePath: (p: string) => void;
  dirty: boolean;
  handleCreateFile: () => Promise<void>;
  showNewFolder: boolean;
  setShowNewFolder: (v: boolean) => void;
  newFolderName: string;
  setNewFolderName: (p: string) => void;
  handleCreateFolder: () => Promise<void>;
}) {
  return (
    <>
      {showNewFile && (
        <div className="vault-inline-form" data-testid="vault-new-file-form">
          <div className="vault-inline-fmt-row">
            {(["md", "csv", "txt", "kv"] as const).map((fmt) => (
              <button
                key={fmt}
                type="button"
                className={`vault-fmt-choice ${newFileFormat === fmt ? "active" : ""}`}
                data-testid={`vault-create-fmt-${fmt}`}
                onClick={() => setNewFileFormat(fmt)}
              >
                .{fmt === "kv" ? "kv.json" : fmt}
              </button>
            ))}
          </div>
          <div className="vault-inline-tier-row">
            {(["core", "active", "draft"] as const).map((t) => (
              <button
                key={t}
                type="button"
                className={`vault-tier-choice is-${t} ${newFileTier === t ? "active" : ""}`}
                onClick={() => setNewFileTier(t)}
              >
                {tierLabel(t, isZh)}
              </button>
            ))}
          </div>
          <input
            type="text"
            className="kb-search-input"
            data-testid="vault-create-path-input"
            value={newFilePath}
            onChange={(e) => setNewFilePath(e.target.value)}
            onKeyDown={(e) => {
              if (!e.nativeEvent.isComposing && e.key === "Enter") void handleCreateFile();
            }}
            placeholder={L("路径，如 全局记忆/开发习惯 或 配置/映射", "Path e.g. memory/habits")}
          />
          <div className="vault-inline-btns">
            <button type="button" className="btn small" onClick={() => setShowNewFile(false)}>
              {L("取消", "Cancel")}
            </button>
            <button
              type="button"
              disabled={dirty || !newFilePath.trim() || /[\\/]$/.test(newFilePath.trim())}
              className="btn small primary"
              data-testid="vault-create-submit-btn"
              onClick={() => void handleCreateFile()}
            >
              {L("创建", "Create")}
            </button>
          </div>
        </div>
      )}

      {showNewFolder && (
        <div className="vault-inline-form" data-testid="vault-new-folder-form">
          <input
            type="text"
            className="kb-search-input"
            value={newFolderName}
            onChange={(e) => setNewFolderName(e.target.value)}
            onKeyDown={(e) => {
              if (!e.nativeEvent.isComposing && e.key === "Enter") void handleCreateFolder();
            }}
            placeholder={L("目录路径，如 全局方法/手册", "Folder path e.g. guides/ops")}
          />
          <div className="vault-inline-btns">
            <button type="button" className="btn small" onClick={() => setShowNewFolder(false)}>
              {L("取消", "Cancel")}
            </button>
            <button type="button" className="btn small primary" onClick={() => void handleCreateFolder()}>
              {L("新建", "Create")}
            </button>
          </div>
        </div>
      )}
    </>
  );
}

export function VaultEditorHeader({
  L,
  isZh,
  selection,
  currentFolder,
  activeFormat,
  projectReadTitle,
  readData,
  dirty,
  saving,
  mdMode,
  setMdMode,
  csvMode,
  setCsvMode,
  kvMode,
  setKvMode,
  isStarred,
  inspectorOpen,
  setInspectorOpen,
  onToggleFavorite,
  navigate,
  handleSetTier,
  handlePromoteProjectFile,
  handleExportToResources,
  handleSave,
  onRequestDelete,
}: {
  L: (zh: string, en: string) => string;
  isZh: boolean;
  selection: Extract<VaultSelectionTarget, { kind: "global" | "project" }>;
  currentFolder: string;
  activeFormat: VaultFormat;
  projectReadTitle: string;
  readData: VaultReadView | null;
  dirty: boolean;
  saving: boolean;
  mdMode: "split" | "preview" | "source";
  setMdMode: (m: "split" | "preview" | "source") => void;
  csvMode: "grid" | "source";
  setCsvMode: (m: "grid" | "source") => void;
  kvMode: "table" | "source";
  setKvMode: (m: "table" | "source") => void;
  isStarred: boolean;
  inspectorOpen: boolean;
  setInspectorOpen: (updater: (v: boolean) => boolean) => void;
  onToggleFavorite?: (item: {
    id: string;
    kind: "vault";
    title: string;
    subtitle?: string;
    vaultPath: string;
    vaultFormat: VaultFormat;
  }) => void;
  navigate: (next: VaultSelectionTarget | null, folder?: string) => void;
  handleSetTier: (tier: VaultTier) => Promise<void>;
  handlePromoteProjectFile: (relPath: string) => Promise<void>;
  handleExportToResources?: (vaultPath: string) => Promise<void>;
  handleSave: () => Promise<void>;
  onRequestDelete: () => void;
}) {
  return (
    <header className="vault-editor-header">
      <div className="vault-editor-crumb">
        <button type="button" className="btn small" onClick={() => navigate(null, currentFolder)}>
          {L("返回馆藏", "Library")}
        </button>
        <span className={`vault-fmt-badge is-${selection.kind === "project" ? "project" : activeFormat}`}>
          {selection.kind === "project" ? L("项目", "PROJ") : formatBadgeText(activeFormat)}
        </span>
        <strong data-testid="vault-active-file-title">
          {localizeKnowledgeTitle(
            selection.kind === "project" ? projectReadTitle || selection.relPath : readData?.meta.title || selection.path,
            isZh,
          )}
        </strong>
        <span className="vault-crumb-path mono">
          {selection.kind === "project" ? selection.relPath : selection.path}
        </span>
        {dirty && <span className="vault-dirty-dot">{L("未保存", "Unsaved")}</span>}
      </div>

      <div className="vault-editor-tools">
        {selection.kind === "global" && readData?.meta.path === selection.path && (
          <CopyReference label={L("复制引用", "Copy reference")} value={vaultReference(readData.meta, false)} />
        )}
        {selection.kind === "global" && readData && (
          <div className="vault-mode-group" data-testid="vault-tier-switcher" title={L("文件重要度等级（AI 优先检索核心级）", "File priority tier")}>
            {(["core", "active", "draft"] as const).map((t) => (
              <button
                key={t}
                type="button"
                className={`vault-mode-btn vault-tier-btn is-${t} ${readData.meta.tier === t ? "active" : ""}`}
                data-testid={`vault-tier-${t}`}
                onClick={() => void handleSetTier(t)}
              >
                {tierLabel(t, isZh)}
              </button>
            ))}
          </div>
        )}

        {activeFormat === "md" && (
          <div className="vault-mode-group">
            {([
              { id: "preview", label: L("阅读", "Read") },
              { id: "split", label: L("分屏", "Split") },
              { id: "source", label: L("源码", "Edit") },
            ] as const).map((m) => (
              <button key={m.id} type="button" className={`vault-mode-btn ${mdMode === m.id ? "active" : ""}`} onClick={() => setMdMode(m.id)}>
                {m.label}
              </button>
            ))}
          </div>
        )}

        {activeFormat === "csv" && (
          <div className="vault-mode-group">
            <button type="button" className={`vault-mode-btn ${csvMode === "grid" ? "active" : ""}`} onClick={() => setCsvMode("grid")}>
              {L("表格", "Grid")}
            </button>
            <button type="button" className={`vault-mode-btn ${csvMode === "source" ? "active" : ""}`} onClick={() => setCsvMode("source")}>
              CSV
            </button>
          </div>
        )}

        {activeFormat === "kv" && (
          <div className="vault-mode-group">
            <button type="button" className={`vault-mode-btn ${kvMode === "table" ? "active" : ""}`} onClick={() => setKvMode("table")}>
              {L("键值表", "KV Table")}
            </button>
            <button type="button" className={`vault-mode-btn ${kvMode === "source" ? "active" : ""}`} onClick={() => setKvMode("source")}>
              JSON
            </button>
          </div>
        )}

        {selection.kind === "project" && !selection.relPath.replace(/\\/g, "/").startsWith(".calcite/") && (
          <button
            type="button"
            className="btn small"
            data-testid="vault-open-editor-btn"
            onClick={() => dispatchOpenWorkspaceFile({ path: selection.relPath })}
          >
            <UiIcon name="code" size={12} /> {L("在编辑器打开", "Open in Editor")}
          </button>
        )}

        {selection.kind === "global" && handleExportToResources && readData?.meta.path === selection.path && (
          <button
            type="button"
            className="btn small"
            data-testid="vault-export-to-resources-btn"
            title={L("平铺导入到资源栏独立目录 knowledge-imports/", "Import flat into workspace knowledge-imports/")}
            onClick={() => void handleExportToResources(selection.path)}
          >
            <UiIcon name="download" size={12} /> {L("导入到资源栏", "Import to Resources")}
          </button>
        )}

        {(selection.kind === "project" || (selection.kind === "global" && readData?.meta.path === selection.path)) && (
          <button
            type="button"
            className="btn small"
            data-testid="vault-send-ai-btn"
            onClick={() => {
              const refText =
                selection.kind === "project"
                  ? selection.relPath
                  : readData
                    ? vaultReference(readData.meta, false)
                    : selection.path;
              dispatchAssistantPrompt(
                L(`请参考知识库文档「${refText}」协助分析当前任务。`, `Please reference knowledge document "${refText}" for this task.`),
              );
            }}
          >
            <UiIcon name="sparkles" size={12} /> {L("发给 AI", "Send to AI")}
          </button>
        )}

        {selection.kind === "project" && (
          <button type="button" className="btn small" data-testid="vault-promote-btn" onClick={() => void handlePromoteProjectFile(selection.relPath)}>
            <UiIcon name="upload" size={12} /> {L("提升至全局仓库", "Promote to Global")}
          </button>
        )}

        {selection.kind === "global" && onToggleFavorite && readData && (
          <button
            type="button"
            className={`dkh-star-btn ${isStarred ? "is-starred" : ""}`}
            data-testid="vault-star-active-btn"
            title={isStarred ? L("取消收藏", "Unstar") : L("收藏到总览", "Star to overview")}
            onClick={() =>
              onToggleFavorite({
                id: `vault:${readData.meta.path}`,
                kind: "vault",
                title: readData.meta.title,
                subtitle: `${readData.meta.format.toUpperCase()} · ${readData.meta.path}`,
                vaultPath: readData.meta.path,
                vaultFormat: readData.meta.format,
              })
            }
          >
            <UiIcon name="star" size={14} />
          </button>
        )}

        {(selection.kind === "global" || selection.relPath === ".calcite/environment.md") && (
          <button type="button" className="btn small primary" data-testid="vault-save-btn" disabled={saving || !dirty} onClick={() => void handleSave()}>
            <UiIcon name="save" size={12} /> {saving ? L("保存中…", "Saving…") : L("保存", "Save")}
          </button>
        )}

        {selection.kind === "global" && (
          <button type="button" className="btn small" title={L("删除文件", "Delete file")} onClick={onRequestDelete}>
            <UiIcon name="trash" size={12} />
          </button>
        )}

        {selection.kind === "global" && (
          <button
            type="button"
            className={`btn small ${inspectorOpen ? "primary" : ""}`}
            title={L("切换大纲与反链面板", "Toggle Outline & Backlinks")}
            onClick={() => setInspectorOpen((v) => !v)}
          >
            <UiIcon name="layers" size={12} />
          </button>
        )}
      </div>
    </header>
  );
}
