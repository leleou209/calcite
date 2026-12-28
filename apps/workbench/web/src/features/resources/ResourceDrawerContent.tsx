/**
 * 资源引入器主体渲染壳（U09 内部拆分，Sprint v0.7.0 Track E1C 压缩为 2 行紧凑工具栏 + 右键上下文菜单）。
 */
import { lazy, Suspense, useState, type DragEvent, type MutableRefObject } from "react";
import type { DaemonTransport } from "../../api/transport.ts";
import type { MountEntry, MountKind, MountTreeEntry } from "../../types.ts";
import { CalciteMenu, type CalciteMenuItem } from "../../components/CalciteUi.tsx";
import { ElementIcon, UiIcon } from "../../components/icons.tsx";
import {
  FILTER_OPTIONS,
  type ResourceDrawerTreeState,
  type ResourceSortMode,
  type ResourceTypeFilter,
  type ResourceView,
} from "./resource-tree-state.ts";
import { ResourceAddMountForm, ResourceMkdirForm, type MountFormState } from "./ResourceMountForms.tsx";
import { ResourceContextMenu, ResourceNewFileForm } from "./ResourceContextMenu.tsx";
import type { ResourceFileOpsApi } from "./use-resource-file-ops.ts";
import { ResourceLightbox, ResourceMediaPane, type ResourceLightboxState } from "./ResourceMediaPane.tsx";
import { ResourceMultiTreePane, ResourceSearchResultsPane } from "./ResourceTreePane.tsx";
import { ResourceToVaultModal, type ResourceToVaultTarget } from "./ResourceToVaultModal.tsx";
import {
  ResourceDiscreteImportModal,
  ResourcePackageFolderModal,
  ResourceVaultFlatImportModal,
} from "./ResourceImportModals.tsx";
import { DISCRETE_IMPORT_DIR, VAULT_FLAT_IMPORT_DIR } from "./resource-vault-bridge.ts";

const RunMediaGalleryPane = lazy(() =>
  import("./RunMediaGalleryPane.tsx").then((m) => ({ default: m.RunMediaGalleryPane })),
);

export interface ResourceDrawerContentProps {
  transport?: DaemonTransport;
  baseUrl?: string;
  authToken?: string;
  mediaTicket?: string | null;
  onNotify?: (text: string, tone?: "info" | "success" | "warn" | "error") => void;
  L: (zh: string, en: string) => string;
  locale: string;
  embedded?: boolean;
  width?: number;
  onResizeWidth?: (nextWidth: number) => void;
  onResetWidth?: () => void;
  onCollapse?: () => void;
  setCollapsed: (v: boolean) => void;
  allRoots: MountEntry[];
  mkdirOpen: boolean;
  setMkdirOpen: (updater: (v: boolean) => boolean) => void;
  mkdirName: string;
  setMkdirName: (v: string) => void;
  mkdirError: string | null;
  setMkdirError: (err: string | null) => void;
  mkdirBusy: boolean;
  submitMkdir: () => void;
  addOpen: boolean;
  setAddOpen: (updater: (v: boolean) => boolean) => void;
  form: MountFormState;
  setForm: (updater: (cur: MountFormState) => MountFormState) => void;
  formError: string | null;
  setFormError: (err: string | null) => void;
  formErrorRef: MutableRefObject<HTMLDivElement | null>;
  bridge: unknown;
  kindOptions: Array<{ value: MountKind; label: string; hint?: string }>;
  submitting: boolean;
  browseDirectory: () => Promise<void>;
  submitAdd: () => Promise<void>;
  error: string | null;
  view: ResourceView;
  setView: (v: ResourceView) => void;
  search: string;
  setSearch: (s: string) => void;
  typeFilter: ResourceTypeFilter;
  setTypeFilter: (f: ResourceTypeFilter) => void;
  sortMode: ResourceSortMode;
  setSortMode: (updater: (m: ResourceSortMode) => ResourceSortMode) => void;
  loading: boolean;
  queryLower: string;
  searchLoading: boolean;
  searchResults: Array<{ alias: string; rootLabel: string; entry: MountTreeEntry }>;
  resetFilters: () => void;
  onDragStart: (event: DragEvent<HTMLElement>, alias: string, entry: MountTreeEntry) => void;
  openSearchDir: (alias: string, relativePath: string) => Promise<void>;
  openEntry: (entry: MountTreeEntry, alias: string) => Promise<void>;
  treeState: ResourceDrawerTreeState;
  selectedAlias: string;
  setSelectedAlias: (alias: string) => void;
  treeCache: Record<string, MountTreeEntry[]>;
  hasActiveFilter: boolean;
  filterAndSort: (entries: MountTreeEntry[]) => MountTreeEntry[];
  childEntries: (alias: string, relativePath: string) => MountTreeEntry[];
  toggleRoot: (alias: string) => void;
  mountMenu: (mount: MountEntry) => CalciteMenuItem[];
  mediaSubPath: string;
  setMediaSubPath: (path: string) => void;
  breadcrumbSegments: string[];
  includeSubdirs: boolean;
  setIncludeSubdirs: (updater: (v: boolean) => boolean) => void;
  mediaDirs: MountTreeEntry[];
  mediaFiles: MountTreeEntry[];
  mediaLoading: boolean;
  rawUrl: (alias: string, relativePath: string) => string | null;
  lightbox: ResourceLightboxState | null;
  setLightbox: (val: ResourceLightboxState | null) => void;
  fileOps: ResourceFileOpsApi;
  onRefreshDir: (alias: string, subPath?: string) => void;
  onToggleMountAccess: (mount: MountEntry) => void;
  onRemoveMount: (mount: MountEntry) => void;
}

export function ResourceDrawerContent(p: ResourceDrawerContentProps) {
  const { L, locale, fileOps } = p;
  const activeTypeOpt = FILTER_OPTIONS.find((opt) => opt.id === p.typeFilter) ?? FILTER_OPTIONS[0];
  const [sendToVaultTarget, setSendToVaultTarget] = useState<ResourceToVaultTarget | null>(null);
  const [discreteImportOpen, setDiscreteImportOpen] = useState(false);
  const [vaultImportOpen, setVaultImportOpen] = useState(false);
  const [packageModal, setPackageModal] = useState<{
    parentDir: string;
    initialPaths: string[];
    candidates: MountTreeEntry[];
  } | null>(null);

  const openPackageModal = async (parentDir: string, initialPaths: string[]): Promise<void> => {
    const cleanDir = parentDir.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    let candidates = p.childEntries("workspace", cleanDir);
    if (candidates.length === 0 && p.transport) {
      try {
        const res = await p.transport.rpc<{ entries?: MountTreeEntry[] }>("mounts.tree", {
          alias: "workspace",
          ...(cleanDir ? { subPath: cleanDir } : {}),
          depth: 1,
        });
        candidates = res?.entries ?? [];
      } catch (err) {
        console.debug("[ResourceDrawerContent] load package candidates failed:", err);
      }
    }
    const onlyFiles = candidates.filter((e) => e.kind === "file");
    if (onlyFiles.length === 0 && initialPaths.length === 0) {
      p.onNotify?.(L("当前目录内暂无可封包的离散文件", "No discrete files to package in this folder"), "info");
      return;
    }
    setPackageModal({ parentDir: cleanDir || DISCRETE_IMPORT_DIR, initialPaths, candidates: onlyFiles });
  };

  const actionMenuItems: CalciteMenuItem[] = [
    { key: "new-file", testId: "resource-new-file-btn", label: L("新建文件…", "New File…"), icon: <UiIcon name="file-text" size={12} />, onSelect: () => fileOps.startNewFile("") },
    { key: "new-folder", testId: "resource-mkdir-btn", label: L("新建文件夹…", "New Folder…"), icon: <UiIcon name="folder" size={12} />, onSelect: () => fileOps.startNewFolder("") },
    { kind: "separator", key: "sep-actions-import" },
    {
      key: "import-discrete",
      testId: "resource-import-discrete-btn",
      label: L("导入离散文件（单文件 / 封包）…", "Import Discrete Files…"),
      icon: <UiIcon name="upload" size={12} />,
      onSelect: () => setDiscreteImportOpen(true),
    },
    {
      key: "import-vault",
      testId: "resource-import-vault-btn",
      label: L("从知识库导入（平铺文件夹）…", "Import from Vault (Flat)…"),
      icon: <UiIcon name="archive" size={12} />,
      onSelect: () => setVaultImportOpen(true),
    },
    { kind: "separator", key: "sep-actions" },
    {
      key: "mount-folder",
      testId: "resource-mount-menu-btn",
      label: L("引入外部资源 / 挂载目录…", "Mount External Folder…"),
      icon: <UiIcon name="link" size={12} />,
      onSelect: () => { p.setAddOpen((open) => !open); fileOps.setNewFileOpen(false); p.setMkdirOpen(() => false); p.setFormError(null); },
    },
  ];
  const viewMenuItems: CalciteMenuItem[] = [
    { key: "tree", testId: "resource-view-tree", label: L("文件树", "Tree"), icon: <ElementIcon name="folder" size={12} />, hint: p.view === "tree" ? L("当前", "Active") : undefined, onSelect: () => p.setView("tree") },
    { key: "media", testId: "resource-view-media", label: L("媒体网格", "Media Grid"), icon: <ElementIcon name="gallery" size={12} />, hint: p.view === "media" ? L("当前", "Active") : undefined, onSelect: () => p.setView("media") },
    { key: "runs", testId: "resource-view-runs-menu", label: L("运行媒体", "Run Media"), icon: <UiIcon name="layers" size={12} />, hint: p.view === "runs" ? L("当前", "Active") : undefined, onSelect: () => p.setView("runs") },
  ];
  const typeMenuItems: CalciteMenuItem[] = FILTER_OPTIONS.map((opt) => ({
    key: opt.id,
    testId: `resource-type-opt-${opt.id}`,
    label: L(opt.label, opt.labelEn),
    icon: <ElementIcon name={opt.icon} size={12} />,
    hint: p.typeFilter === opt.id ? L("当前", "Active") : undefined,
    onSelect: () => { if (p.view === "runs") p.setView("tree"); p.setTypeFilter(opt.id); },
  }));
  const sortMenuItems: CalciteMenuItem[] = [
    { key: "mtime", testId: "resource-sort-opt-mtime", label: L("最新修改", "Modified"), icon: <UiIcon name="history" size={12} />, hint: p.sortMode === "mtime" ? L("当前", "Active") : undefined, onSelect: () => p.setSortMode(() => "mtime") },
    { key: "name", testId: "resource-sort-opt-name", label: L("名称 (A-Z)", "Name (A-Z)"), icon: <UiIcon name="file-text" size={12} />, hint: p.sortMode === "name" ? L("当前", "Active") : undefined, onSelect: () => p.setSortMode(() => "name") },
    { key: "size", testId: "resource-sort-opt-size", label: L("文件大小", "File Size"), icon: <UiIcon name="sliders" size={12} />, hint: p.sortMode === "size" ? L("当前", "Active") : undefined, onSelect: () => p.setSortMode(() => "size") },
  ];

  const viewShortLabel = p.view === "tree" ? L("树", "Tree") : p.view === "media" ? L("网格", "Grid") : L("运行", "Runs");
  const sortShortLabel = p.sortMode === "mtime" ? L("最新", "New") : p.sortMode === "name" ? "A-Z" : L("大小", "Size");

  return (
    <aside
      className={`resource-drawer ${p.embedded ? "embedded" : ""}`}
      data-testid="resource-drawer"
      data-collapsed="false"
      style={
        p.embedded
          ? { width: "100%", flex: 1, minHeight: 0, borderRight: "none", position: "relative" }
          : p.width
            ? { width: p.width, flexBasis: p.width, position: "relative" }
            : { position: "relative" }
      }
    >
      {!p.embedded && (
        <header className="resource-head">
          <div>
            <span className="eyebrow">{L("RESOURCES · 多目录", "RESOURCES · MULTI-ROOT")}</span>
            <b>{L("资源引入器", "Resources")}</b>
          </div>
          <button
            type="button"
            className="icon-btn lite"
            data-testid="resource-drawer-toggle"
            aria-label={L("收起侧边栏", "Collapse Sidebar")}
            aria-expanded={true}
            title={L("收起左侧边栏（Ctrl+B）", "Collapse Sidebar (Ctrl+B)")}
            onClick={() => (p.onCollapse ? p.onCollapse() : p.setCollapsed(true))}
          >
            <UiIcon name="chevron-left" size={12} />
          </button>
        </header>
      )}

      {/* Row 1 (~32px): compact root summary + Run Media quick toggle + Mount + [+ 新建 ▾] */}
      <div className="resource-sources resource-sources-compact" data-testid="mount-source-bar">
        <div className="resource-sources-left">
          <span className="resource-source-summary" title={L(`已挂载 ${p.allRoots.length} 个根目录`, `${p.allRoots.length} mounted roots`)}>
            {locale === "en-US" ? (
              <><strong>{p.allRoots.length}</strong> {p.allRoots.length === 1 ? "root" : "roots"}</>
            ) : (
              <><strong>{p.allRoots.length}</strong> 个根目录</>
            )}
          </span>
          <button
            type="button"
            className={`resource-icon-mini-btn${p.view === "runs" ? " is-active" : ""}`}
            data-testid="resource-view-runs"
            aria-pressed={p.view === "runs"}
            title={L("切换到运行媒体库", "Switch to Run Media Shelf")}
            aria-label={L("运行媒体", "Run Media")}
            onClick={() => p.setView(p.view === "runs" ? "tree" : "runs")}
          >
            <UiIcon name="layers" size={12} />
          </button>
        </div>
        <div className="resource-sources-actions">
          <button
            type="button"
            className="resource-icon-mini-btn"
            data-testid="resource-discrete-import-quick-btn"
            title={L("导入离散文件（单文件 / 多选封包）", "Import Discrete Files")}
            aria-label={L("导入离散文件", "Import Discrete Files")}
            onClick={() => setDiscreteImportOpen(true)}
          >
            <UiIcon name="upload" size={12} />
          </button>
          <button
            type="button"
            className="resource-icon-mini-btn"
            data-testid="resource-vault-import-quick-btn"
            title={L(`从知识库平铺导入到 ${VAULT_FLAT_IMPORT_DIR}/`, `Import from Vault into ${VAULT_FLAT_IMPORT_DIR}/`)}
            aria-label={L("从知识库导入", "Import from Vault")}
            onClick={() => setVaultImportOpen(true)}
          >
            <UiIcon name="archive" size={12} />
          </button>
          <button
            type="button"
            className={`resource-icon-mini-btn${p.addOpen ? " is-active" : ""}`}
            data-testid="mount-add-btn"
            title={L("引入外部资源 / 挂载目录", "Mount External Folder")}
            aria-label={L("引入外部资源", "Mount Folder")}
            onClick={() => {
              p.setAddOpen((open) => !open);
              fileOps.setNewFileOpen(false);
              p.setMkdirOpen(() => false);
              p.setFormError(null);
            }}
          >
            <UiIcon name="link" size={12} />
          </button>
          <CalciteMenu
            align="end"
            testId="resource-actions-menu"
            items={actionMenuItems}
            trigger={
              <button
                type="button"
                className="resource-compact-dropdown-btn is-primary"
                data-testid="resource-actions-btn"
                title={L("新建文件、文件夹或挂载目录", "New file, folder, or mount external folder")}
              >
                <UiIcon name="plus" size={10} />
                <span>{L("新建", "New")}</span>
                <UiIcon name="chevron-down" size={9} />
              </button>
            }
          />
        </div>
      </div>

      {/* Row 2 (~34px): slim search input + [视图 ▾] + [类型 ▾] + [排序 ▾] */}
      <div className="resource-toolbar resource-toolbar-compact" data-testid="resource-filter-bar">
        <div className={`calcite-search-wrap resource-search-compact${p.search.length > 0 ? " has-value" : ""}`}>
          <input
            type="text"
            className="calcite-search-input resource-search"
            data-testid="resource-search"
            value={p.search}
            placeholder={L("搜索文件…", "Search…")}
            aria-label={L("搜索挂载文件名", "Search mounted files")}
            onChange={(event) => p.setSearch(event.target.value)}
          />
          {p.search.length > 0 && (
            <button
              type="button"
              className="calcite-search-clear"
              data-testid="resource-search-clear"
              aria-label={L("清空搜索", "Clear search")}
              title={L("清空搜索", "Clear search")}
              onClick={() => p.setSearch("")}
            >
              <UiIcon name="close" size={10} />
            </button>
          )}
        </div>
        <CalciteMenu
          align="end"
          testId="resource-view-dropdown"
          items={viewMenuItems}
          trigger={
            <button
              type="button"
              className={`resource-compact-dropdown-btn${p.view !== "tree" ? " is-active" : ""}`}
              data-testid="resource-view-dropdown-btn"
              title={L("切换视图（文件树 / 媒体网格 / 运行媒体）", "Switch view (Tree / Media / Run Media)")}
            >
              <span>{viewShortLabel}</span>
              <UiIcon name="chevron-down" size={9} />
            </button>
          }
        />
        <CalciteMenu
          align="end"
          testId="resource-type-dropdown"
          items={typeMenuItems}
          trigger={
            <button
              type="button"
              className={`resource-compact-dropdown-btn${p.typeFilter !== "all" ? " is-active" : ""}`}
              data-testid="resource-type-dropdown-btn"
              title={L("按文件类型筛选", "Filter by file type")}
            >
              <span>{p.typeFilter === "all" ? L("类型", "Type") : L(activeTypeOpt.label, activeTypeOpt.labelEn)}</span>
              <UiIcon name="chevron-down" size={9} />
            </button>
          }
        />
        <CalciteMenu
          align="end"
          testId="resource-sort-dropdown"
          items={sortMenuItems}
          trigger={
            <button
              type="button"
              className="resource-compact-dropdown-btn"
              data-testid="resource-sort-btn"
              title={L("切换排序方式（最新修改 / 名称 / 大小）", "Sort by (Modified / Name / Size)")}
            >
              <span>{sortShortLabel}</span>
              <UiIcon name="chevron-down" size={9} />
            </button>
          }
        />
      </div>

      {fileOps.newFileOpen && (
        <ResourceNewFileForm
          L={L}
          parentDir={fileOps.newFileParentDir}
          fileName={fileOps.newFileName}
          setFileName={fileOps.setNewFileName}
          error={fileOps.newFileError}
          setError={fileOps.setNewFileError}
          busy={fileOps.newFileBusy}
          onSubmit={() => void fileOps.submitNewFile()}
          onCancel={() => fileOps.setNewFileOpen(false)}
        />
      )}

      {p.mkdirOpen && (
        <ResourceMkdirForm
          L={L}
          mkdirName={p.mkdirName}
          setMkdirName={p.setMkdirName}
          mkdirError={p.mkdirError}
          setMkdirError={p.setMkdirError}
          mkdirBusy={p.mkdirBusy}
          submitMkdir={p.submitMkdir}
          onCancel={() => p.setMkdirOpen(() => false)}
        />
      )}

      {p.onResizeWidth && (
        <div
          className="pane-splitter-v right-edge"
          data-testid="splitter-left-drawer"
          title={L("拖拽调整资源栏宽度（双击复位）", "Drag to resize resources drawer (double-click to reset)")}
          onDoubleClick={() => p.onResetWidth?.()}
          onMouseDown={(event) => {
            event.preventDefault();
            const startX = event.clientX;
            const startW = p.width ?? 280;
            const onMove = (e: MouseEvent): void => p.onResizeWidth?.(startW + (e.clientX - startX));
            const onUp = (): void => {
              window.removeEventListener("mousemove", onMove);
              window.removeEventListener("mouseup", onUp);
            };
            window.addEventListener("mousemove", onMove);
            window.addEventListener("mouseup", onUp);
          }}
        />
      )}

      {p.addOpen && (
        <ResourceAddMountForm
          L={L}
          locale={locale}
          form={p.form}
          setForm={p.setForm}
          formError={p.formError}
          formErrorRef={p.formErrorRef}
          bridge={p.bridge}
          kindOptions={p.kindOptions}
          submitting={p.submitting}
          browseDirectory={p.browseDirectory}
          submitAdd={p.submitAdd}
          onCancel={() => p.setAddOpen(() => false)}
        />
      )}

      {p.error && (
        <div className="resource-error" role="alert" data-testid="resource-error">
          {p.error}
        </div>
      )}

      <div className="resource-browser" role="tree" aria-label={L("多目录资源浏览器", "Multi-root Resource Explorer")} data-testid="resource-browser">
        {p.loading && <p className="resource-empty">{L("正在读取挂载列表…", "Loading mounts…")}</p>}
        {p.view === "tree" && !p.loading && p.queryLower.length > 0 && (
          <ResourceSearchResultsPane
            L={L}
            allRoots={p.allRoots}
            searchLoading={p.searchLoading}
            searchResults={p.searchResults}
            resetFilters={p.resetFilters}
            onDragStart={p.onDragStart}
            openSearchDir={p.openSearchDir}
            openEntry={p.openEntry}
            onContextMenu={fileOps.openContextMenu}
          />
        )}
        {p.view === "tree" && !p.loading && p.queryLower.length === 0 && (
          <ResourceMultiTreePane
            L={L}
            allRoots={p.allRoots}
            expandedRoots={p.treeState.expandedRoots}
            expandedDirs={p.treeState.expandedDirs}
            selectedAlias={p.selectedAlias}
            treeCache={p.treeCache}
            hasActiveFilter={p.hasActiveFilter}
            filterAndSort={p.filterAndSort}
            childEntries={p.childEntries}
            toggleRoot={p.toggleRoot}
            mountMenu={p.mountMenu}
            resetFilters={p.resetFilters}
            onDragStart={p.onDragStart}
            openEntry={p.openEntry}
            onContextMenu={fileOps.openContextMenu}
            renamingTarget={fileOps.renamingTarget}
            renameBusy={fileOps.renameBusy}
            onCommitRename={(nextName) => void fileOps.commitRename(nextName)}
            onCancelRename={fileOps.cancelRename}
          />
        )}
        {p.view === "media" && (
          <ResourceMediaPane
            L={L}
            allRoots={p.allRoots}
            selectedAlias={p.selectedAlias}
            setSelectedAlias={p.setSelectedAlias}
            mediaSubPath={p.mediaSubPath}
            setMediaSubPath={p.setMediaSubPath}
            breadcrumbSegments={p.breadcrumbSegments}
            includeSubdirs={p.includeSubdirs}
            setIncludeSubdirs={p.setIncludeSubdirs}
            mediaDirs={p.mediaDirs}
            mediaFiles={p.mediaFiles}
            mediaLoading={p.mediaLoading}
            loading={p.loading}
            hasActiveFilter={p.hasActiveFilter}
            resetFilters={p.resetFilters}
            rawUrl={p.rawUrl}
            onDragStart={p.onDragStart}
            openEntry={p.openEntry}
          />
        )}
        {p.view === "runs" && p.transport && (
          <Suspense fallback={<p className="resource-empty">{L("正在加载运行媒体库…", "Loading Run Media Shelf…")}</p>}>
            <RunMediaGalleryPane
              transport={p.transport}
              baseUrl={p.baseUrl}
              mediaTicket={p.mediaTicket}
              searchQuery={p.search}
              onNotify={p.onNotify}
            />
          </Suspense>
        )}
      </div>

      {fileOps.contextMenu && (
        <ResourceContextMenu
          menu={fileOps.contextMenu}
          L={L}
          bridge={p.bridge}
          onClose={fileOps.closeContextMenu}
          onNewFile={fileOps.startNewFile}
          onNewFolder={fileOps.startNewFolder}
          onOpenEntry={(entry, alias) => void p.openEntry(entry, alias)}
          onStartRename={fileOps.startRename}
          onDuplicateFile={(entry) => void fileOps.duplicateFile(entry)}
          onCopyToWorkspace={(alias, entry) => void fileOps.copyExternalToWorkspaceAndOpen(alias, entry)}
          onCopyPath={fileOps.copyPath}
          onReveal={fileOps.revealEntry}
          onRefresh={p.onRefreshDir}
          onDeleteEntry={fileOps.deleteEntry}
          onToggleMountAccess={p.onToggleMountAccess}
          onRemoveMount={p.onRemoveMount}
          onSendToVault={p.transport ? (alias, entry) => setSendToVaultTarget({ alias, entry }) : undefined}
          onImportDiscrete={() => setDiscreteImportOpen(true)}
          onImportFromVault={p.transport ? () => setVaultImportOpen(true) : undefined}
          onPackageFolder={(parentDir, initialPaths) => void openPackageModal(parentDir, initialPaths)}
        />
      )}

      {sendToVaultTarget && p.transport && (
        <ResourceToVaultModal
          target={sendToVaultTarget}
          transport={p.transport}
          L={L}
          onClose={() => setSendToVaultTarget(null)}
          onSuccess={(vaultPath, parsedOffice) => {
            p.onNotify?.(
              parsedOffice
                ? L(`已解析并收入知识库：${vaultPath}`, `Parsed & saved to Vault: ${vaultPath}`)
                : L(`已收入知识库：${vaultPath}`, `Saved to Vault: ${vaultPath}`),
              "success",
            );
          }}
          onError={(msg) => p.onNotify?.(L(`收入知识库失败：${msg}`, `Save to Vault failed: ${msg}`), "error")}
        />
      )}

      {discreteImportOpen && p.transport && (
        <ResourceDiscreteImportModal
          transport={p.transport}
          baseUrl={p.baseUrl}
          authToken={p.authToken}
          bridge={p.bridge}
          L={L}
          onClose={() => setDiscreteImportOpen(false)}
          onImported={(res) => {
            p.onRefreshDir("workspace", "");
            p.onRefreshDir("workspace", res.targetDir);
            p.onNotify?.(
              L(
                `已导入 ${res.imported.length} 个离散文件至 @workspace/${res.targetDir}/`,
                `Imported ${res.imported.length} discrete file(s) to @workspace/${res.targetDir}/`,
              ),
              "success",
            );
          }}
        />
      )}

      {vaultImportOpen && p.transport && (
        <ResourceVaultFlatImportModal
          transport={p.transport}
          baseUrl={p.baseUrl}
          authToken={p.authToken}
          L={L}
          onClose={() => setVaultImportOpen(false)}
          onImported={(res) => {
            p.onRefreshDir("workspace", "");
            p.onRefreshDir("workspace", res.targetDir);
            p.onNotify?.(
              L(
                `已从知识库平铺导入 ${res.imported.length} 篇至 @workspace/${res.targetDir}/`,
                `Imported ${res.imported.length} Vault doc(s) flat to @workspace/${res.targetDir}/`,
              ),
              "success",
            );
          }}
        />
      )}

      {packageModal && p.transport && (
        <ResourcePackageFolderModal
          transport={p.transport}
          baseUrl={p.baseUrl}
          authToken={p.authToken}
          initialSelectedPaths={packageModal.initialPaths}
          candidateEntries={packageModal.candidates}
          parentDir={packageModal.parentDir}
          L={L}
          onClose={() => setPackageModal(null)}
          onPackaged={(res) => {
            p.onRefreshDir("workspace", "");
            p.onRefreshDir("workspace", packageModal.parentDir);
            p.onRefreshDir("workspace", res.packageDir);
            p.onNotify?.(
              L(
                `已将 ${res.packaged.length} 个离散文件封包至 @workspace/${res.packageDir}/`,
                `Packaged ${res.packaged.length} file(s) into @workspace/${res.packageDir}/`,
              ),
              "success",
            );
          }}
        />
      )}

      {p.lightbox && <ResourceLightbox lightbox={p.lightbox} onClose={() => p.setLightbox(null)} L={L} />}
    </aside>
  );
}
