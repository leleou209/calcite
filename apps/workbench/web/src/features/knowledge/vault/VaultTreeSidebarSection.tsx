/**
 * Vault 左侧文件树导航分区（迁自 VaultWorkspacePage.tsx，U09 内部拆分）。
 */
import { CatalogTree } from "../../../components/VaultCatalog.tsx";
import type { KnowledgeBookMetaView } from "../../../components/KnowledgeLibraryPage.tsx";
import { UiIcon } from "../../../components/icons.tsx";
import { localizeKnowledgeTitle } from "../DataKnowledgePanels.tsx";
import {
  formatBadgeText,
  type CollabTableListItem,
  type ProjectVaultFileItem,
  type VaultFileMetaView,
  type VaultFormat,
  type VaultSelectionTarget,
  type VaultTreeView,
} from "./vault-types.ts";

export function VaultTreeScrollSection({
  L,
  showGlobalFiles,
  coreFiles,
  selection,
  navigate,
  tree,
  playbooks,
  loadingTree,
  navigator,
  formatFilter,
  collapsedFolders,
  setCollapsedFolders,
  setInternalNewPlaybookNonce,
  projectFiles,
  collabTables,
  activeTag,
  setActiveTag,
}: {
  L: (zh: string, en: string) => string;
  showGlobalFiles: boolean;
  coreFiles: VaultFileMetaView[];
  selection: VaultSelectionTarget | null;
  navigate: (next: VaultSelectionTarget | null) => void;
  tree: VaultTreeView | null;
  playbooks: KnowledgeBookMetaView[];
  loadingTree: boolean;
  navigator: Parameters<typeof CatalogTree>[0];
  formatFilter: "all" | VaultFormat | "playbook";
  collapsedFolders: Record<string, boolean>;
  setCollapsedFolders: (updater: (prev: Record<string, boolean>) => Record<string, boolean>) => void;
  setInternalNewPlaybookNonce: (updater: (n: number) => number) => void;
  projectFiles: ProjectVaultFileItem[];
  collabTables: CollabTableListItem[];
  activeTag: string;
  setActiveTag: (val: string | ((prev: string) => string)) => void;
}) {
  const isZh = L("zh", "en") === "zh";
  return (
    <div className="vault-tree-scroll">
      {showGlobalFiles && coreFiles.length > 0 && (
        <div className="vault-tier-block" data-testid="vault-tier-core-section">
          <div className="vault-section-label is-core">
            <span>{L("核心置顶", "Pinned")}</span>
            <span className="vault-section-count">{coreFiles.length}</span>
          </div>
          <div className="vault-tree-list">
            {coreFiles.map((file) => (
              <button
                key={`core-${file.path}`}
                type="button"
                className={`vault-file-row ${selection?.kind === "global" && selection.path === file.path ? "active" : ""}`}
                data-testid={`vault-core-file-${file.path}`}
                onClick={() => navigate({ kind: "global", path: file.path })}
              >
                <span className={`vault-fmt-badge is-${file.format}`}>{formatBadgeText(file.format)}</span>
                <span className="vault-file-title">{localizeKnowledgeTitle(file.title, isZh)}</span>
                <span className="vault-tier-dot is-core" title={L("核心置顶", "Core")} />
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="vault-section-label is-global">
        <span>{L("全局文档与专著", "Documents & guides")}</span>
        <span className="vault-section-count">{(tree?.totalFiles ?? 0) + playbooks.length}</span>
      </div>

      {loadingTree && !tree ? (
        <div className="vault-tree-empty">{L("正在扫描仓库…", "Scanning vault…")}</div>
      ) : (
        <div className="vault-tree-list" data-testid="vault-tree-list">
          {showGlobalFiles && <CatalogTree {...navigator} selected={selection?.kind === "global" ? selection.path : undefined} />}

          {(formatFilter === "all" || formatFilter === "playbook") && (
            <div className="vault-folder-group" data-testid="vault-playbooks-folder">
              <button
                type="button"
                className="vault-folder-row"
                onClick={() => setCollapsedFolders((prev) => ({ ...prev, __playbooks__: !prev.__playbooks__ }))}
              >
                <UiIcon name={collapsedFolders.__playbooks__ ? "chevron-right" : "chevron-down"} size={12} />
                <UiIcon name="monitor" size={13} />
                <span className="vault-folder-name">{L("应用控制说明", "App Control Guides")}</span>
                <span className="vault-folder-count">{playbooks.length}</span>
              </button>
              {!collapsedFolders.__playbooks__ && (
                <div className="vault-folder-children">
                  {playbooks.length === 0 ? (
                    <button
                      type="button"
                      className="vault-file-row"
                      onClick={() => {
                        navigate({ kind: "playbook", bookId: "" });
                        setInternalNewPlaybookNonce((n) => n + 1);
                      }}
                    >
                      <span className="vault-fmt-badge is-playbook">CTRL</span>
                      <span className="vault-file-title">{L("+ 新建应用控制说明", "+ New Control Guide")}</span>
                    </button>
                  ) : (
                    playbooks.map((pb) => (
                      <button
                        key={pb.bookId}
                        type="button"
                        className={`vault-file-row ${selection?.kind === "playbook" && selection.bookId === pb.bookId ? "active" : ""}`}
                        data-testid={`vault-playbook-${pb.bookId}`}
                        onClick={() => navigate({ kind: "playbook", bookId: pb.bookId })}
                      >
                        <span className="vault-fmt-badge is-playbook">CTRL</span>
                        <span className="vault-file-title">{pb.title}</span>
                        {pb.totalHits > 0 && <span className="vault-file-hits">{pb.totalHits}</span>}
                      </button>
                    ))
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <div className="vault-section-label is-project">
        <span>{L("当前项目", "Current project")}</span>
        <span className="vault-section-count">{projectFiles.length + collabTables.length}</span>
      </div>
      <div className="vault-tree-list" data-testid="vault-project-files-list">
        {projectFiles.map((pf) => (
          <button
            key={pf.id}
            type="button"
            className={`vault-file-row ${selection?.kind === "project" && selection.relPath === pf.relPath ? "active" : ""}`}
            data-testid={`vault-project-file-${pf.id}`}
            onClick={() => navigate({ kind: "project", relPath: pf.relPath })}
          >
            <span className="vault-fmt-badge is-project">{L("项目", "PROJ")}</span>
            <span className="vault-file-title">{localizeKnowledgeTitle(pf.title, isZh)}</span>
          </button>
        ))}

        {collabTables.map((tb) => (
          <button
            key={tb.id}
            type="button"
            className={`vault-file-row ${selection?.kind === "table" && selection.tableId === tb.id ? "active" : ""}`}
            data-testid={`vault-project-table-${tb.id}`}
            onClick={() => navigate({ kind: "table", tableId: tb.id })}
          >
            <span className="vault-fmt-badge is-csv">{L("热表", "TBL")}</span>
            <span className="vault-file-title">{localizeKnowledgeTitle(tb.name, isZh)}</span>
            <span className="vault-file-hits">{tb.rowCount}</span>
          </button>
        ))}

        {collabTables.length === 0 && (
          <button
            type="button"
            className={`vault-file-row ${selection?.kind === "table" ? "active" : ""}`}
            data-testid="vault-project-open-tables-btn"
            onClick={() => navigate({ kind: "table" })}
          >
            <span className="vault-fmt-badge is-csv">{L("热表", "TBL")}</span>
            <span className="vault-file-title">{L("+ 打开/新建项目协同表", "+ New Project Table")}</span>
          </button>
        )}
      </div>

      {tree && tree.allTags.length > 0 && (
        <>
          <div className="vault-section-label">
            <span>{L("标签", "Tags")}</span>
            {activeTag && (
              <button type="button" className="vault-clear-tag" onClick={() => setActiveTag("")}>
                {L("清除", "Clear")}
              </button>
            )}
          </div>
          <div className="vault-tag-cloud">
            {tree.allTags.slice(0, 18).map((t) => (
              <button
                key={t.tag}
                type="button"
                className={`vault-tag-chip ${activeTag === t.tag ? "active" : ""}`}
                onClick={() => setActiveTag((prev) => (prev === t.tag ? "" : t.tag))}
              >
                #{t.tag} <span>{t.count}</span>
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
