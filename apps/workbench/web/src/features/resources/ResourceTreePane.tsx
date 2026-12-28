/**
 * 资源引入器多根折叠目录树与全局搜索结果视图（U09 内部拆分，Sprint v0.7.0 Track E1C 增强右键菜单与内联重命名）。
 */
import type { DragEvent, MouseEvent, ReactNode } from "react";
import type { MountEntry, MountTreeEntry } from "../../types.ts";
import type { LocaleId } from "../../lib/i18n.ts";
import { CalciteMenu, type CalciteMenuItem } from "../../components/CalciteUi.tsx";
import { ElementIcon, UiIcon } from "../../components/icons.tsx";
import { isExcalidrawFileName } from "../../lib/excalidraw-codec.ts";
import {
  MOUNT_KIND_META,
  SCRIPT_EXT_RE,
  cacheKey,
  entryKey,
  formatBytes,
  resolveEntryMediaKind,
  resolveMountDisplayMeta,
  resourceDirStateKey,
} from "./resource-tree-state.ts";
import {
  ResourceRenameInline,
  type ResourceContextTarget,
  type ResourceRenameTarget,
} from "./ResourceContextMenu.tsx";
import { FolderSvg } from "./ResourceMediaPane.tsx";
import "../../styles/tools-folder-tree.css";

export function renderResourceFileIcon(entry: MountTreeEntry): ReactNode {
  const mediaKind = resolveEntryMediaKind(entry);
  const name = isExcalidrawFileName(entry.name)
    ? "board"
    : SCRIPT_EXT_RE.test(entry.name)
      ? "code"
      : mediaKind === "image"
        ? "image"
        : mediaKind === "video"
          ? "video"
          : mediaKind === "audio"
            ? "audio"
            : mediaKind === "text"
              ? "text"
              : "file";
  const tone = isExcalidrawFileName(entry.name)
    ? "excalidraw"
    : SCRIPT_EXT_RE.test(entry.name)
      ? "script"
      : mediaKind;
  return (
    <span className={`resource-file-glyph ${tone}`} aria-hidden="true">
      <ElementIcon name={name} size={12} />
    </span>
  );
}

export interface ResourceSearchResultsPaneProps {
  L: (zh: string, en: string) => string;
  allRoots: MountEntry[];
  searchLoading: boolean;
  searchResults: Array<{ alias: string; rootLabel: string; entry: MountTreeEntry }>;
  resetFilters: () => void;
  onDragStart: (event: DragEvent<HTMLElement>, alias: string, entry: MountTreeEntry) => void;
  openSearchDir: (alias: string, relativePath: string) => Promise<void>;
  openEntry: (entry: MountTreeEntry, alias: string) => Promise<void>;
  onContextMenu?: (event: MouseEvent, target: ResourceContextTarget) => void;
}

export function ResourceSearchResultsPane({
  L,
  allRoots,
  searchLoading,
  searchResults,
  resetFilters,
  onDragStart,
  openSearchDir,
  openEntry,
  onContextMenu,
}: ResourceSearchResultsPaneProps) {
  return (
    <div className="resource-multi-tree" data-testid="resource-search-results">
      {searchLoading && searchResults.length === 0 ? (
        <p className="resource-empty">{L("正在全目录检索…", "Searching across all mounts…")}</p>
      ) : searchResults.length === 0 ? (
        <div className="resource-empty" data-testid="resource-empty-filter">
          <p style={{ margin: "0 0 8px" }}>{L("没有匹配当前筛选条件的文件", "No files match the current filter")}</p>
          <button type="button" className="btn small" data-testid="resource-reset-filter-btn" onClick={resetFilters}>
            {L("一键重置筛选", "Reset Filters")}
          </button>
        </div>
      ) : (
        searchResults.map(({ alias, entry }) => {
          const displayPath = entry.relativePath || entry.name;
          const mount = allRoots.find((r) => r.alias === alias);
          return (
            <div key={entryKey(alias, entry.relativePath)} className="resource-node">
              <div
                className={`resource-entry ${entry.kind}`}
                data-testid={`mount-search-entry-${alias}-${entry.relativePath.replace(/[\\/]/g, "-")}`}
                style={{ paddingLeft: 10 }}
                role="treeitem"
                draggable
                onDragStart={(event) => onDragStart(event, alias, entry)}
                onContextMenu={(event) => {
                  if (onContextMenu && mount) {
                    onContextMenu(event, { kind: entry.kind === "dir" ? "dir" : "file", alias, mount, entry });
                  }
                }}
                onClick={() => {
                  if (entry.kind === "dir") {
                    void openSearchDir(alias, entry.relativePath);
                  } else {
                    void openEntry(entry, alias);
                  }
                }}
                title={`${alias === "workspace" ? "@workspace" : `@${alias}`}/${displayPath}`}
              >
                {entry.kind === "dir" ? <FolderSvg size={13} /> : renderResourceFileIcon(entry)}
                <span className="resource-entry-name" style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {entry.name}
                  </span>
                  <span
                    className="mono subtle"
                    style={{ fontSize: 10.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                  >
                    {allRoots.length > 1 ? `@${alias}/${displayPath}` : displayPath}
                  </span>
                </span>
                {entry.kind === "file" && entry.sizeBytes !== undefined && (
                  <span className="resource-entry-size mono">{formatBytes(entry.sizeBytes)}</span>
                )}
              </div>
            </div>
          );
        })
      )}
    </div>
  );
}

export interface ResourceMultiTreePaneProps {
  L: (zh: string, en: string) => string;
  allRoots: MountEntry[];
  expandedRoots: Record<string, boolean>;
  expandedDirs: Record<string, boolean>;
  selectedAlias: string;
  treeCache: Record<string, MountTreeEntry[]>;
  hasActiveFilter: boolean;
  filterAndSort: (entries: MountTreeEntry[]) => MountTreeEntry[];
  childEntries: (alias: string, relativePath: string) => MountTreeEntry[];
  toggleRoot: (alias: string) => void;
  mountMenu: (mount: MountEntry) => CalciteMenuItem[];
  resetFilters: () => void;
  onDragStart: (event: DragEvent<HTMLElement>, alias: string, entry: MountTreeEntry) => void;
  openEntry: (entry: MountTreeEntry, alias: string) => Promise<void>;
  onContextMenu?: (event: MouseEvent, target: ResourceContextTarget) => void;
  renamingTarget?: ResourceRenameTarget | null;
  renameBusy?: boolean;
  onCommitRename?: (nextName: string) => void;
  onCancelRename?: () => void;
}

export function ResourceMultiTreePane({
  L,
  allRoots,
  expandedRoots,
  expandedDirs,
  selectedAlias,
  treeCache,
  hasActiveFilter,
  filterAndSort,
  childEntries,
  toggleRoot,
  mountMenu,
  resetFilters,
  onDragStart,
  openEntry,
  onContextMenu,
  renamingTarget,
  renameBusy,
  onCommitRename,
  onCancelRename,
}: ResourceMultiTreePaneProps) {
  const renderEntry = (root: MountEntry, entry: MountTreeEntry, level: number): ReactNode => {
    const alias = root.alias;
    const open = expandedDirs[resourceDirStateKey(alias, entry.relativePath)] === true;
    const rawChildren = open ? childEntries(alias, entry.relativePath) : [];
    const children = open ? filterAndSort(rawChildren) : [];
    const isRenaming =
      renamingTarget !== null &&
      renamingTarget !== undefined &&
      renamingTarget.alias === alias &&
      renamingTarget.relativePath === entry.relativePath;

    return (
      <div key={entryKey(alias, entry.relativePath)} className="resource-node" data-depth={level}>
        <div
          className={`resource-entry ${entry.kind}${isRenaming ? " renaming" : ""}`}
          data-testid={`mount-entry-${alias}-${entry.relativePath.replace(/[\\/]/g, "-")}`}
          style={{ paddingLeft: 10 + level * 14 }}
          role="treeitem"
          aria-expanded={entry.kind === "dir" ? open : undefined}
          draggable={!isRenaming}
          onDragStart={(event) => {
            if (!isRenaming) onDragStart(event, alias, entry);
          }}
          onContextMenu={(event) => {
            if (onContextMenu) {
              onContextMenu(event, { kind: entry.kind === "dir" ? "dir" : "file", alias, mount: root, entry });
            }
          }}
          onClick={() => {
            if (!isRenaming) void openEntry(entry, alias);
          }}
          title={entry.uri}
        >
          {entry.kind === "dir" ? (
            <>
              <span className="resource-chevron" aria-hidden="true">
                <UiIcon name={open ? "chevron-down" : "chevron-right"} size={9} />
              </span>
              <FolderSvg open={open} size={13} />
            </>
          ) : (
            renderResourceFileIcon(entry)
          )}
          {isRenaming && renamingTarget && onCommitRename && onCancelRename ? (
            <ResourceRenameInline
              target={renamingTarget}
              busy={renameBusy === true}
              onCommit={onCommitRename}
              onCancel={onCancelRename}
            />
          ) : (
            <span className="resource-entry-name">{entry.name}</span>
          )}
          {!isRenaming && entry.kind === "dir" && alias === "workspace" && level === 0 && entry.relativePath === "imported" && (
            <span className="resource-badge discrete" data-testid="resource-badge-discrete">{L("离散导入", "Discrete")}</span>
          )}
          {!isRenaming && entry.kind === "dir" && alias === "workspace" && level === 0 && entry.relativePath === "knowledge-imports" && (
            <span className="resource-badge vault-flat" data-testid="resource-badge-vault-flat">{L("知识库平铺", "Vault Flat")}</span>
          )}
          {!isRenaming && entry.kind === "file" && entry.mediaKind === "video" && (
            <span className="resource-badge video">VIDEO</span>
          )}
          {!isRenaming && entry.kind === "file" && entry.sizeBytes !== undefined && (
            <span className="resource-entry-size mono">{formatBytes(entry.sizeBytes)}</span>
          )}
        </div>
        {open && (
          <div className="resource-children" style={{ marginLeft: 14 + level * 14 }}>
            {children.length === 0 ? (
              <div className="resource-empty-line">{L("空目录", "Empty folder")}</div>
            ) : (
              children.map((child) => renderEntry(root, child, level + 1))
            )}
          </div>
        )}
      </div>
    );
  };

  const locale: LocaleId = L("zh-CN", "en-US") === "en-US" ? "en-US" : "zh-CN";
  const workspaceRoots = allRoots.filter((r) => r.alias === "workspace");
  const externalRoots = allRoots.filter((r) => r.alias !== "workspace");

  const renderRootSection = (root: MountEntry) => {
    const isOpen = expandedRoots[root.alias] === true;
    const rawEntries = treeCache[cacheKey(root.alias, "", 1, false)] ?? [];
    const visibleEntries = filterAndSort(rawEntries);
    const meta = resolveMountDisplayMeta(root, locale);
    const isWs = meta.isWorkspace;
    return (
      <section
        key={root.alias}
        className={`resource-root-section ${isOpen ? "open" : ""} ${selectedAlias === root.alias ? "active" : ""}`}
        data-testid={`mount-chip-${root.alias}`}
      >
        <div
          className="resource-root-header"
          onContextMenu={(event) => {
            if (onContextMenu) onContextMenu(event, { kind: "root", mount: root });
          }}
        >
          <button
            type="button"
            className="resource-root-toggle"
            aria-expanded={isOpen}
            title={`${meta.displayName} · ${meta.natureLabel} (${meta.aliasTag})${meta.locationPath ? `\n${meta.locationPath}` : ""}`}
            onClick={() => toggleRoot(root.alias)}
          >
            <span className="resource-root-top-row">
              <span className="resource-chevron" aria-hidden="true">
                <UiIcon name={isOpen ? "chevron-down" : "chevron-right"} size={9} />
              </span>
              <span className="resource-root-icon" aria-hidden="true">
                <ElementIcon name={isWs ? "crystal" : MOUNT_KIND_META[root.kind]?.icon ?? "folder"} size={12} />
              </span>
              <b
                className="resource-root-alias"
                data-testid={isWs ? "resource-workspace-title" : `res-mount-name-${root.alias}`}
              >
                {meta.displayName}
              </b>
              <span
                className={`resource-mount-nature-badge ${isWs ? "is-workspace" : "is-external"}`}
                data-testid={`res-mount-nature-${root.alias}`}
              >
                {meta.natureLabel}
              </span>
              <span className={`resource-access-badge ${root.access === "readonly" ? "ro" : "rw"}`}>
                {root.access === "readonly" ? "RO" : "RW"}
              </span>
              {rawEntries.length > 0 && (
                <span className="resource-count-badge mono">{visibleEntries.length}</span>
              )}
            </span>
            <span className="resource-root-sub-row">
              <span
                className="resource-root-workspace-pill mono"
                data-testid={isWs ? "resource-workspace-alias-pill" : `res-mount-alias-${root.alias}`}
              >
                {meta.aliasTag}
              </span>
              {meta.locationPath && (
                <span
                  className="resource-root-location mono"
                  data-testid={`res-mount-location-${root.alias}`}
                  title={meta.locationPath}
                >
                  {meta.locationPath}
                </span>
              )}
            </span>
          </button>
          <CalciteMenu
            trigger={
              <button
                type="button"
                className="icon-btn lite resource-more"
                aria-label={L(`管理挂载 @${root.alias}`, `Manage mount @${root.alias}`)}
                title={L("挂载操作", "Mount actions")}
              >
                <UiIcon name="more-horizontal" size={13} />
              </button>
            }
            items={mountMenu(root)}
            testId={`mount-menu-${root.alias}`}
          />
        </div>
        {isOpen && (
          <div className="resource-root-body">
            {visibleEntries.length === 0 ? (
              hasActiveFilter ? (
                <div className="resource-empty-line" data-testid="resource-empty-filter">
                  <span>{L("没有匹配当前筛选条件的文件", "No files match the current filter")}</span>
                  <button
                    type="button"
                    className="btn tiny"
                    data-testid="resource-reset-filter-btn"
                    style={{ marginLeft: 6 }}
                    onClick={resetFilters}
                  >
                    {L("一键重置筛选", "Reset Filters")}
                  </button>
                </div>
              ) : (
                <div className="resource-empty-line">
                  {isWs
                    ? L("项目目录暂无可见文件", "No visible files in project directory")
                    : L("目录为空", "Empty directory")}
                </div>
              )
            ) : (
              visibleEntries.map((entry) => renderEntry(root, entry, 0))
            )}
          </div>
        )}
      </section>
    );
  };

  return (
    <div className="resource-multi-tree" data-testid="resource-multi-tree">
      {workspaceRoots.map(renderRootSection)}
      {workspaceRoots.length > 0 && externalRoots.length > 0 && (
        <div
          className="resource-mounts-divider"
          data-testid="resource-external-mounts-label"
          role="separator"
        >
          <span>{L("外部挂载", "External Mounts")}</span>
          <span className="mono">{externalRoots.length}</span>
        </div>
      )}
      {externalRoots.map(renderRootSection)}
    </div>
  );
}
