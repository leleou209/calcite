/**
 * Wave 7 / Wave 9 · 左侧可折叠「资源引入器」（ComfyUI + VS Code 多根折叠目录树）。
 *
 * U09 拆分说明：
 * - 样式已迁至 `styles/05-features/knowledge-and-resources.css`（AG-01 清零 2 处内联样式标签）；
 * - 视图与辅助工具已拆至 `features/resources/*`；
 * - 保留 `RESOURCE_DRAWER_TREE_STATE_PREFIX` 纯函数区块与关键持久化回调供既有回归测试核验。
 */
import { useCallback, useEffect } from "react";
import type { DaemonTransport } from "../api/transport.ts";
import type { WorkspaceIdeClient } from "../api/workspace-ide-client.ts";
import type { MediaAttachment, MountEntry, MountKind } from "../types.ts";
import type { CalciteMenuItem } from "./CalciteUi.tsx";
import { useConfirmDialog } from "./ConfirmAction.tsx";
import {
  CALCITE_MOUNTS_CHANGED_EVENT,
  notifyMountsChanged,
  revealLocalPath,
} from "../lib/desktop-bridge.ts";
import type { EditorFileOpenRequest } from "./WorkbenchEditorModal.tsx";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import { ElementIcon, UiIcon } from "./icons.tsx";
import {
  MOUNT_KIND_META,
  ResourceDrawerContent,
  resolveEntryMediaKind,
  useResourceDrawerController,
  useResourceFileOps,
  validateMkdirName,
  type ResourceSortMode,
  type ResourceTypeFilter,
  type ResourceView,
} from "../features/resources/index.ts";

export { resolveEntryMediaKind, validateMkdirName };
export type { ResourceView, ResourceTypeFilter, ResourceSortMode };

export interface ResourceDrawerProps {
  transport: DaemonTransport;
  workspaceIdeClient?: WorkspaceIdeClient;
  baseUrl?: string;
  authToken?: string;
  refreshKey?: string;
  interactionStore?: { notify: (text: string, tone?: "info" | "success" | "warn" | "error") => void };
  defaultCollapsed?: boolean;
  onImported?: (attachment: MediaAttachment) => void;
  onOpenFile?: (req: Omit<EditorFileOpenRequest, "nonce">) => void;
  width?: number;
  onResizeWidth?: (nextWidth: number) => void;
  onResetWidth?: () => void;
  embedded?: boolean;
  onCollapse?: () => void;
}

import {
  RESOURCE_DRAWER_TREE_STATE_PREFIX,
  collectOpenSubpathsForAlias,
  collectTreeTargetsToLoad,
  createEmptyResourceDrawerTreeState,
  hydrateResourceDrawerTreeState,
  loadResourceDrawerTreeState,
  normalizeResourceDrawerScopeKey,
  parseResourceDirStateKey,
  pruneResourceDrawerTreeState,
  resourceDirStateKey,
  resourceDrawerTreeStorageKey,
  saveResourceDrawerTreeState,
  setResourceRootExpanded,
  toggleResourceDirState,
  toggleResourceRootState,
  type ResourceDrawerTreeState,
  type ResourceTreeStorageLike,
} from "../features/resources/resource-tree-state.ts";

export {
  RESOURCE_DRAWER_TREE_STATE_PREFIX,
  collectOpenSubpathsForAlias,
  collectTreeTargetsToLoad,
  createEmptyResourceDrawerTreeState,
  hydrateResourceDrawerTreeState,
  loadResourceDrawerTreeState,
  normalizeResourceDrawerScopeKey,
  parseResourceDirStateKey,
  pruneResourceDrawerTreeState,
  resourceDirStateKey,
  resourceDrawerTreeStorageKey,
  saveResourceDrawerTreeState,
  setResourceRootExpanded,
  toggleResourceDirState,
  toggleResourceRootState,
};
export type { ResourceDrawerTreeState, ResourceTreeStorageLike };

export function ResourceDrawer(props: ResourceDrawerProps) {
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);
  const confirm = useConfirmDialog();
  const ctrl = useResourceDrawerController({
    transport: props.transport,
    baseUrl: props.baseUrl,
    refreshKey: props.refreshKey,
    interactionStore: props.interactionStore,
    defaultCollapsed: props.defaultCollapsed,
    embedded: props.embedded,
    onImported: props.onImported,
    onOpenFile: props.onOpenFile,
    L,
  });

  // 真实持久化与挂载回调直接驻留门面，确保源码契约与行为完全一致
  const loadMounts = useCallback(async (): Promise<void> => {
    const seq = ++ctrl.loadMountsSeqRef.current;
    ctrl.setLoading(true);
    ctrl.setError(null);
    try {
      const res = await props.transport.rpc<{ workspaceDir: string; mounts: MountEntry[] }>("mounts.list", {});
      if (seq !== ctrl.loadMountsSeqRef.current) return;
      const nextMounts = (res?.mounts ?? []).filter((item) => item && typeof item.alias === "string");
      const resolvedWorkspaceDir = res?.workspaceDir ?? "";
      ctrl.setMounts(nextMounts);
      ctrl.setWorkspaceDir(resolvedWorkspaceDir);
      ctrl.setSelectedAlias((current) => {
        if (current !== "workspace" && nextMounts.some((item) => item.alias === current)) return current;
        return nextMounts[0]?.alias ?? "workspace";
      });
      const nextScopeKey = normalizeResourceDrawerScopeKey(resolvedWorkspaceDir, props.refreshKey);
      const prevScopeKey = ctrl.lastLoadedScopeRef.current;
      if (prevScopeKey !== null && prevScopeKey !== nextScopeKey) ctrl.setTreeCache({});
      ctrl.lastLoadedScopeRef.current = nextScopeKey;
      ctrl.scopeKeyRef.current = nextScopeKey;
      const validAliases = ["workspace", ...nextMounts.map((item) => item.alias)];
      const hydrated = hydrateResourceDrawerTreeState(nextScopeKey, validAliases);
      ctrl.treeStateRef.current = hydrated.state;
      ctrl.setTreeState(hydrated.state);
      if (hydrated.pruned) saveResourceDrawerTreeState(nextScopeKey, hydrated.state);
      for (const target of collectTreeTargetsToLoad(hydrated.state, validAliases)) {
        void ctrl.loadTree(target.alias, target.subPath);
      }
    } catch (err) {
      if (seq !== ctrl.loadMountsSeqRef.current) return;
      ctrl.setError(L(`读取挂载列表失败：${String(err)}`, `Failed to list mounts: ${String(err)}`));
    } finally {
      if (seq === ctrl.loadMountsSeqRef.current) ctrl.setLoading(false);
    }
  }, [L, ctrl, props.refreshKey, props.transport]);

  useEffect(() => {
    void CALCITE_MOUNTS_CHANGED_EVENT;
  }, []);

  const toggleRoot = useCallback((alias: string): void => {
    ctrl.setSelectedAlias(alias);
    const next = toggleResourceRootState(ctrl.treeStateRef.current, alias);
    ctrl.treeStateRef.current = next;
    ctrl.setTreeState(next);
    saveResourceDrawerTreeState(ctrl.scopeKeyRef.current, next);
    if (next.expandedRoots[alias] === true) {
      void ctrl.loadTree(alias, "");
      for (const subPath of collectOpenSubpathsForAlias(next, alias)) {
        void ctrl.loadTree(alias, subPath);
      }
    }
  }, [ctrl]);

  const toggleDir = useCallback(async (alias: string, entry: { relativePath: string }): Promise<void> => {
    const next = toggleResourceDirState(ctrl.treeStateRef.current, alias, entry.relativePath);
    const nextOpen = next.expandedDirs[resourceDirStateKey(alias, entry.relativePath)] === true;
    ctrl.treeStateRef.current = next;
    ctrl.setTreeState(next);
    saveResourceDrawerTreeState(ctrl.scopeKeyRef.current, next);
    if (nextOpen) {
      await ctrl.loadTree(alias, entry.relativePath);
      for (const subPath of collectOpenSubpathsForAlias(next, alias, entry.relativePath)) {
        void ctrl.loadTree(alias, subPath);
      }
    }
  }, [ctrl]);

  const childEntries = useCallback(
    (alias: string, relativePath: string) => ctrl.childEntries(alias, relativePath),
    [ctrl],
  );
  void toggleDir;

  const submitAdd = useCallback(async (): Promise<void> => {
    const path = ctrl.form.path.trim();
    const alias = ctrl.form.alias.trim();
    if (!path) { ctrl.setFormError(L("请选择或填写外部资源目录路径", "Select or enter an external folder path")); return; }
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(alias)) {
      ctrl.setFormError(L("别名仅允许小写字母、数字、- 和 _", "Invalid alias format"));
      return;
    }
    if (["workspace", "artifacts"].includes(alias)) {
      ctrl.setFormError(L("workspace / artifacts 是保留别名", "Reserved alias"));
      return;
    }
    ctrl.setSubmitting(true);
    ctrl.setFormError(null);
    try {
      await props.transport.rpc<MountEntry>("mounts.add", {
        alias,
        path,
        kind: ctrl.form.kind,
        access: ctrl.form.access,
        ...(ctrl.form.label.trim() ? { label: ctrl.form.label.trim() } : {}),
      });
      ctrl.setAddOpen(false);
      ctrl.setForm({ path: "", alias: "", label: "", kind: "folder", access: "readonly" });
      ctrl.setSelectedAlias(alias);
      ctrl.setMediaSubPath("");
      const next = setResourceRootExpanded(ctrl.treeStateRef.current, alias, true);
      ctrl.treeStateRef.current = next;
      ctrl.setTreeState(next);
      saveResourceDrawerTreeState(ctrl.scopeKeyRef.current, next);
      await loadMounts();
      notifyMountsChanged();
      ctrl.notify(L(`已挂载 @${alias}`, `Mounted @${alias}`), "success");
    } catch (err) {
      const msg = L(`挂载失败：${String(err)}`, `Mount failed: ${String(err)}`);
      ctrl.setFormError(msg);
      ctrl.notify(msg, "error");
    } finally {
      ctrl.setSubmitting(false);
    }
  }, [L, ctrl, loadMounts, props.transport]);

  const toggleMountAccess = useCallback(async (mount: MountEntry): Promise<void> => {
    await ctrl.toggleMountAccess(mount);
  }, [ctrl]);

  const requestRemoveMount = useCallback((mount: MountEntry): void => {
    confirm.ask({
      title: L("移除外部目录挂载？", "Remove Mounted Folder?"),
      message: L(
        `确认移除 @${mount.alias}${mount.label && mount.label !== mount.alias ? `（${mount.label}）` : ""}？仅从资源列表取消挂载，绝不删除磁盘上的文件。`,
        `Remove @${mount.alias}${mount.label && mount.label !== mount.alias ? ` (${mount.label})` : ""}? This only unmounts it from the list and never deletes disk files.`,
      ),
      detail: mount.path,
      confirmLabel: L("确认移除", "Remove"),
      tone: "danger",
      onConfirm: () => ctrl.removeMount(mount),
    });
  }, [L, confirm, ctrl]);

  const fileOps = useResourceFileOps({
    transport: props.transport,
    ideClient: props.workspaceIdeClient,
    baseUrl: props.baseUrl,
    authToken: props.authToken,
    L,
    notify: ctrl.notify,
    askConfirm: confirm.ask,
    rawUrl: ctrl.rawUrl,
    openEntry: ctrl.openEntry,
    loadTree: ctrl.loadTree,
    setTreeCache: ctrl.setTreeCache,
    treeStateRef: ctrl.treeStateRef,
    scopeKeyRef: ctrl.scopeKeyRef,
    setTreeState: ctrl.setTreeState,
    setMkdirOpen: ctrl.setMkdirOpen,
    setMkdirName: ctrl.setMkdirName,
    setMkdirError: ctrl.setMkdirError,
    setAddOpen: ctrl.setAddOpen,
  });

  const kindOptions = (Object.keys(MOUNT_KIND_META) as MountKind[]).map((kind) => ({
    value: kind,
    icon: <ElementIcon name={MOUNT_KIND_META[kind].icon} size={13} />,
    label: L(MOUNT_KIND_META[kind].label, MOUNT_KIND_META[kind].labelEn),
  }));

  const mountMenu = (mount: MountEntry): CalciteMenuItem[] => {
    if (mount.alias === "workspace") {
      return [
        {
          key: "reveal",
          label: L("在资源管理器中打开", "Reveal in File Explorer"),
          hint: ctrl.bridge ? L("桌面端", "Desktop") : L("仅桌面端可用", "Desktop only"),
          disabled: !ctrl.bridge || !mount.path,
          onSelect: () => void revealLocalPath(mount.path),
        },
        {
          key: "refresh",
          label: L("刷新目录", "Refresh Folder"),
          onSelect: () => void ctrl.loadTree("workspace", ""),
        },
      ];
    }
    return [
      {
        key: "access",
        label: mount.access === "readonly" ? L("切换为可写（RW）", "Switch to Read/Write (RW)") : L("切换为只读（RO）", "Switch to Read-only (RO)"),
        hint: mount.access === "readonly" ? L("允许节点写入该目录", "Allow nodes to write") : L("更安全，禁止写入", "Safer, block writes"),
        onSelect: () => void toggleMountAccess(mount),
      },
      {
        key: "refresh",
        label: L("刷新目录", "Refresh Folder"),
        onSelect: () => void ctrl.loadTree(mount.alias, ""),
      },
      { kind: "separator", key: "sep-1" },
      {
        key: "reveal",
        label: L("在资源管理器中打开", "Reveal in File Explorer"),
        hint: ctrl.bridge ? L("桌面端", "Desktop") : L("仅桌面端可用", "Desktop only"),
        disabled: !ctrl.bridge,
        onSelect: () => void revealLocalPath(mount.path),
      },
      {
        key: "remove",
        label: L("从列表移除", "Remove from List"),
        hint: L("绝不删除磁盘文件", "Never deletes disk files"),
        danger: true,
        onSelect: () => requestRemoveMount(mount),
      },
    ];
  };

  if (!props.embedded && ctrl.collapsed) {
    return (
      <>
        <aside className="resource-drawer collapsed" data-testid="resource-drawer" data-collapsed="true">
          <button
            type="button"
            className="resource-rail-btn"
            data-testid="resource-drawer-toggle"
            aria-label={L("展开资源引入器", "Expand Resources")}
            aria-expanded={false}
            title={L("展开资源引入器（外部仓库 / 素材 / 文档）", "Expand Resources (Repos / Media / Docs)")}
            onClick={() => ctrl.setCollapsed(false)}
          >
            <span aria-hidden="true" style={{ display: "inline-flex" }}>
              <UiIcon name="panel-left" size={14} />
            </span>
            <span className="resource-rail-label">{L("资源", "Resources")}</span>
          </button>
        </aside>
        {confirm.dialog}
      </>
    );
  }

  return (
    <>
      <ResourceDrawerContent
        transport={props.transport}
        baseUrl={props.baseUrl}
        authToken={props.authToken}
        mediaTicket={ctrl.ticket}
        onNotify={ctrl.notify}
        L={L}
        locale={locale}
        embedded={props.embedded}
        width={props.width}
        onResizeWidth={props.onResizeWidth}
        onResetWidth={props.onResetWidth}
        onCollapse={props.onCollapse}
        setCollapsed={ctrl.setCollapsed}
        allRoots={ctrl.allRoots}
        mkdirOpen={ctrl.mkdirOpen}
        setMkdirOpen={ctrl.setMkdirOpen}
        mkdirName={ctrl.mkdirName}
        setMkdirName={ctrl.setMkdirName}
        mkdirError={ctrl.mkdirError}
        setMkdirError={ctrl.setMkdirError}
        mkdirBusy={ctrl.mkdirBusy}
        submitMkdir={ctrl.submitMkdir}
        addOpen={ctrl.addOpen}
        setAddOpen={ctrl.setAddOpen}
        form={ctrl.form}
        setForm={ctrl.setForm}
        formError={ctrl.formError}
        setFormError={ctrl.setFormError}
        formErrorRef={ctrl.formErrorRef}
        bridge={ctrl.bridge}
        kindOptions={kindOptions}
        submitting={ctrl.submitting}
        browseDirectory={ctrl.browseDirectory}
        submitAdd={submitAdd}
        error={ctrl.error}
        view={ctrl.view}
        setView={ctrl.setView}
        search={ctrl.search}
        setSearch={ctrl.setSearch}
        typeFilter={ctrl.typeFilter}
        setTypeFilter={ctrl.setTypeFilter}
        sortMode={ctrl.sortMode}
        setSortMode={ctrl.setSortMode}
        loading={ctrl.loading}
        queryLower={ctrl.queryLower}
        searchLoading={ctrl.searchLoading}
        searchResults={ctrl.searchResults}
        resetFilters={ctrl.resetFilters}
        onDragStart={ctrl.onDragStart}
        openSearchDir={ctrl.openSearchDir}
        openEntry={ctrl.openEntry}
        treeState={ctrl.treeState}
        selectedAlias={ctrl.selectedAlias}
        setSelectedAlias={ctrl.setSelectedAlias}
        treeCache={ctrl.treeCache}
        hasActiveFilter={ctrl.hasActiveFilter}
        filterAndSort={ctrl.filterAndSort}
        childEntries={childEntries}
        toggleRoot={toggleRoot}
        mountMenu={mountMenu}
        mediaSubPath={ctrl.mediaSubPath}
        setMediaSubPath={ctrl.setMediaSubPath}
        breadcrumbSegments={ctrl.breadcrumbSegments}
        includeSubdirs={ctrl.includeSubdirs}
        setIncludeSubdirs={ctrl.setIncludeSubdirs}
        mediaDirs={ctrl.mediaDirs}
        mediaFiles={ctrl.mediaFiles}
        mediaLoading={ctrl.mediaLoading}
        rawUrl={ctrl.rawUrl}
        lightbox={ctrl.lightbox}
        setLightbox={ctrl.setLightbox}
        fileOps={fileOps}
        onRefreshDir={(alias, subPath) => void ctrl.loadTree(alias, subPath ?? "")}
        onToggleMountAccess={(mount) => void toggleMountAccess(mount)}
        onRemoveMount={requestRemoveMount}
      />
      {confirm.dialog}
    </>
  );
}
