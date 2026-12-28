/**
 * 资源引入器状态与副作用控制器 Hook（U09 内部拆分）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import type { DaemonTransport } from "../../api/transport.ts";
import { buildMountRawUrl } from "../../api/daemon-client.ts";
import type { MediaAttachment, MountEntry, MountTreeEntry } from "../../types.ts";
import {
  CALCITE_MOUNTS_CHANGED_EVENT,
  getDesktopBridge,
  isDesktopApp,
  notifyMountsChanged,
  pickLocalDirectory,
  serializeMountDragItem,
} from "../../lib/desktop-bridge.ts";
import { isExcalidrawFileName } from "../../lib/excalidraw-codec.ts";
import type { EditorFileOpenRequest } from "../../components/WorkbenchEditorModal.tsx";
import type { MountFormState } from "./ResourceMountForms.tsx";
import type { ResourceLightboxState } from "./ResourceMediaPane.tsx";
import {
  WORKSPACE_MOUNT,
  aliasOfPath,
  cacheKey,
  collectOpenSubpathsForAlias,
  collectTreeTargetsToLoad,
  entryKey,
  errorText,
  hydrateResourceDrawerTreeState,
  isMethodMissing,
  loadResourceDrawerTreeState,
  matchesFilter,
  normalizeResourceDrawerScopeKey,
  readResourceDrawerCollapsed,
  resourceDirStateKey,
  saveResourceDrawerTreeState,
  setResourceRootExpanded,
  sortEntries,
  toggleResourceDirState,
  toggleResourceRootState,
  validateMkdirName,
  writeResourceDrawerCollapsed,
  type ResourceDrawerTreeState,
  type ResourceSortMode,
  type ResourceTypeFilter,
  type ResourceView,
} from "./resource-tree-state.ts";

export interface UseResourceDrawerControllerInput {
  transport: DaemonTransport;
  baseUrl?: string;
  refreshKey?: string;
  interactionStore?: { notify: (text: string, tone?: "info" | "success" | "warn" | "error") => void };
  defaultCollapsed?: boolean;
  embedded?: boolean;
  onImported?: (attachment: MediaAttachment) => void;
  onOpenFile?: (req: Omit<EditorFileOpenRequest, "nonce">) => void;
  L: (zh: string, en: string) => string;
}

export function useResourceDrawerController(input: UseResourceDrawerControllerInput) {
  const { transport, baseUrl, refreshKey, interactionStore, defaultCollapsed, embedded, onOpenFile, L } = input;
  const [collapsed, setCollapsedState] = useState<boolean>(() =>
    readResourceDrawerCollapsed(defaultCollapsed ?? true),
  );
  const effectiveCollapsed = !embedded && collapsed;
  const setCollapsed = useCallback((next: boolean | ((prev: boolean) => boolean)): void => {
    setCollapsedState((prev) => {
      const resolved = typeof next === "function" ? next(prev) : next;
      writeResourceDrawerCollapsed(resolved);
      return resolved;
    });
  }, []);
  const [mounts, setMounts] = useState<MountEntry[]>([]);
  const [workspaceDir, setWorkspaceDir] = useState("");
  const [selectedAlias, setSelectedAlias] = useState("workspace");
  const [view, setView] = useState<ResourceView>("tree");
  const [search, setSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState<ResourceTypeFilter>("all");
  const [sortMode, setSortMode] = useState<ResourceSortMode>("mtime");
  const [mediaSubPath, setMediaSubPath] = useState("");
  const [includeSubdirs, setIncludeSubdirs] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const initialScopeKey = normalizeResourceDrawerScopeKey("", refreshKey);
  const [treeState, setTreeState] = useState<ResourceDrawerTreeState>(() =>
    loadResourceDrawerTreeState(initialScopeKey),
  );
  const treeStateRef = useRef<ResourceDrawerTreeState>(treeState);
  treeStateRef.current = treeState;
  const scopeKeyRef = useRef<string>(initialScopeKey);
  const lastLoadedScopeRef = useRef<string | null>(null);
  const loadMountsSeqRef = useRef(0);
  const [treeCache, setTreeCache] = useState<Record<string, MountTreeEntry[]>>({});
  const treeCacheRef = useRef<Record<string, MountTreeEntry[]>>(treeCache);
  treeCacheRef.current = treeCache;
  const [searchResults, setSearchResults] = useState<
    Array<{ alias: string; rootLabel: string; entry: MountTreeEntry }>
  >([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [mediaEntries, setMediaEntries] = useState<MountTreeEntry[]>([]);
  const [mediaLoading, setMediaLoading] = useState(false);
  const [mediaRefreshTick, setMediaRefreshTick] = useState(0);
  const [ticket, setTicket] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [mkdirOpen, setMkdirOpen] = useState(false);
  const [mkdirName, setMkdirName] = useState("");
  const [mkdirError, setMkdirError] = useState<string | null>(null);
  const [mkdirBusy, setMkdirBusy] = useState(false);
  const [form, setForm] = useState<MountFormState>({
    path: "",
    alias: "",
    label: "",
    kind: "folder",
    access: "readonly",
  });
  const [formError, setFormError] = useState<string | null>(null);
  const formErrorRef = useRef<HTMLDivElement | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [lightbox, setLightbox] = useState<ResourceLightboxState | null>(null);
  const [textPreview, setTextPreview] = useState<Record<string, string>>({});

  useEffect(() => {
    if (embedded) return;
    const onToggle = (): void => setCollapsed((c) => !c);
    window.addEventListener("calcite:toggle-resource-drawer", onToggle);
    return () => window.removeEventListener("calcite:toggle-resource-drawer", onToggle);
  }, [embedded, setCollapsed]);

  useEffect(() => {
    if (formError) {
      formErrorRef.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
    }
  }, [formError]);

  const bridge = getDesktopBridge();
  const desktop = isDesktopApp();
  const notify = useCallback(
    (text: string, tone?: "info" | "success" | "warn" | "error"): void => {
      interactionStore?.notify(text, tone);
    },
    [interactionStore],
  );

  const allRoots = useMemo<MountEntry[]>(
    () => [{ ...WORKSPACE_MOUNT, label: L("主工作区", "Workspace"), path: workspaceDir, access: "readwrite" }, ...mounts],
    [L, mounts, workspaceDir],
  );

  const loadTree = useCallback(
    async (alias: string, subPath = "", opts: { depth?: number; mediaOnly?: boolean } = {}): Promise<MountTreeEntry[]> => {
      const depth = opts.depth ?? 1;
      const mediaOnly = opts.mediaOnly === true;
      const key = cacheKey(alias, subPath, depth, mediaOnly);
      try {
        const res = await transport.rpc<{ alias: string; subPath: string; entries: MountTreeEntry[] }>("mounts.tree", {
          alias,
          ...(subPath ? { subPath } : {}),
          depth,
          ...(mediaOnly ? { mediaOnly } : {}),
        });
        const entries = res?.entries ?? [];
        setTreeCache((current) => ({ ...current, [key]: entries }));
        return entries;
      } catch (err) {
        if (isMethodMissing(err) && alias === "workspace") {
          return [];
        }
        const message = L(
          `读取 @${alias}/${subPath || ""} 失败：${errorText(err)}`,
          `Failed to read @${alias}/${subPath || ""}: ${errorText(err)}`,
        );
        setError(message);
        notify?.(message, "error");
        return [];
      }
    },
    [L, notify, transport],
  );

  const loadMounts = useCallback(async (): Promise<void> => {
    const seq = ++loadMountsSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await transport.rpc<{ workspaceDir: string; mounts: MountEntry[] }>("mounts.list", {});
      if (seq !== loadMountsSeqRef.current) return;
      const nextMounts = (res?.mounts ?? []).filter((item) => item && typeof item.alias === "string");
      const resolvedWorkspaceDir = res?.workspaceDir ?? "";
      setMounts(nextMounts);
      setWorkspaceDir(resolvedWorkspaceDir);
      setSelectedAlias((current) => {
        if (current !== "workspace" && nextMounts.some((item) => item.alias === current)) return current;
        return nextMounts[0]?.alias ?? "workspace";
      });
      const nextScopeKey = normalizeResourceDrawerScopeKey(resolvedWorkspaceDir, refreshKey);
      const prevScopeKey = lastLoadedScopeRef.current;
      if (prevScopeKey !== null && prevScopeKey !== nextScopeKey) {
        setTreeCache({});
      }
      lastLoadedScopeRef.current = nextScopeKey;
      scopeKeyRef.current = nextScopeKey;
      const validAliases = ["workspace", ...nextMounts.map((item) => item.alias)];
      const hydrated = hydrateResourceDrawerTreeState(nextScopeKey, validAliases);
      treeStateRef.current = hydrated.state;
      setTreeState(hydrated.state);
      if (hydrated.pruned) {
        saveResourceDrawerTreeState(nextScopeKey, hydrated.state);
      }
      for (const target of collectTreeTargetsToLoad(hydrated.state, validAliases)) {
        void loadTree(target.alias, target.subPath);
      }
    } catch (err) {
      if (seq !== loadMountsSeqRef.current) return;
      if (isMethodMissing(err)) {
        setMounts([]);
        setError(
          desktop
            ? L("当前引擎版本尚未支持资源挂载。", "This engine version does not support resource mounts yet.")
            : L("当前引擎尚未支持资源挂载（mounts.list）。", "Engine does not support resource mounts (mounts.list)."),
        );
      } else {
        setError(L(`读取挂载列表失败：${errorText(err)}`, `Failed to list mounts: ${errorText(err)}`));
      }
    } finally {
      if (seq === loadMountsSeqRef.current) {
        setLoading(false);
      }
    }
  }, [L, desktop, loadTree, refreshKey, transport]);

  useEffect(() => {
    if (effectiveCollapsed) return;
    void loadMounts();
    const onChanged = (): void => {
      setTreeCache((current) => {
        const next: Record<string, MountTreeEntry[]> = {};
        for (const [k, v] of Object.entries(current)) {
          if (!k.includes("|4|")) next[k] = v;
        }
        return next;
      });
      setMediaRefreshTick((t) => t + 1);
      void loadMounts();
    };
    window.addEventListener(CALCITE_MOUNTS_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(CALCITE_MOUNTS_CHANGED_EVENT, onChanged);
  }, [effectiveCollapsed, loadMounts, refreshKey]);

  useEffect(() => {
    if (desktop) {
      setTicket(null);
      return;
    }
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const issueTicket = transport.issueMediaTicket;
    if (typeof issueTicket !== "function" || transport.mode !== "live") {
      setTicket(null);
      return () => {
        alive = false;
      };
    }
    const refresh = (): void => {
      void issueTicket
        .call(transport)
        .then((res) => {
          if (!alive) return;
          setTicket(res.ticket);
          const delay = Math.max(30_000, res.expiresAt - Date.now() - 30_000);
          timer = setTimeout(refresh, delay);
        })
        .catch(() => {
          if (alive) setTicket(null);
        });
    };
    refresh();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [desktop, transport]);

  useEffect(() => {
    if (effectiveCollapsed || view !== "media") return;
    let alive = true;
    const depth = includeSubdirs ? 3 : 1;
    setMediaLoading(true);
    void loadTree(selectedAlias, mediaSubPath, { depth, mediaOnly: true })
      .then((entries) => {
        if (!alive) return;
        setMediaEntries(entries);
      })
      .finally(() => {
        if (alive) setMediaLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [effectiveCollapsed, view, selectedAlias, mediaSubPath, includeSubdirs, mediaRefreshTick, loadTree]);

  const toggleRoot = useCallback(
    (alias: string): void => {
      setSelectedAlias(alias);
      const next = toggleResourceRootState(treeStateRef.current, alias);
      treeStateRef.current = next;
      setTreeState(next);
      saveResourceDrawerTreeState(scopeKeyRef.current, next);
      if (next.expandedRoots[alias] === true) {
        void loadTree(alias, "");
        for (const subPath of collectOpenSubpathsForAlias(next, alias)) {
          void loadTree(alias, subPath);
        }
      }
    },
    [loadTree],
  );

  const toggleDir = useCallback(
    async (alias: string, entry: MountTreeEntry): Promise<void> => {
      const next = toggleResourceDirState(treeStateRef.current, alias, entry.relativePath);
      const key = resourceDirStateKey(alias, entry.relativePath);
      const nextOpen = next.expandedDirs[key] === true;
      treeStateRef.current = next;
      setTreeState(next);
      saveResourceDrawerTreeState(scopeKeyRef.current, next);
      if (nextOpen) {
        await loadTree(alias, entry.relativePath);
        for (const subPath of collectOpenSubpathsForAlias(next, alias, entry.relativePath)) {
          void loadTree(alias, subPath);
        }
      }
    },
    [loadTree],
  );

  const childEntries = useCallback(
    (alias: string, relativePath: string): MountTreeEntry[] =>
      treeCache[cacheKey(alias, relativePath, 1, false)] ?? [],
    [treeCache],
  );

  const rawUrl = useCallback(
    (alias: string, relativePath: string): string => {
      if (transport.mode !== "live") return "";
      if (!desktop && !ticket) return "";
      try {
        return buildMountRawUrl(baseUrl ?? "", alias, relativePath, desktop ? undefined : (ticket ?? undefined));
      } catch {
        return "";
      }
    },
    [desktop, baseUrl, transport.mode, ticket],
  );

  const openEntry = useCallback(
    async (entry: MountTreeEntry, alias: string): Promise<void> => {
      if (entry.kind === "dir") {
        if (view === "media") {
          setSelectedAlias(alias);
          setMediaSubPath(entry.relativePath);
        } else {
          await toggleDir(alias, entry);
        }
        return;
      }
      const mountMeta = allRoots.find((m) => m.alias === alias);
      const isReadonly = alias !== "workspace" && mountMeta?.access !== "readwrite";
      if (onOpenFile) {
        const lower = entry.name.toLowerCase();
        const isOffice = /\.(pdf|docx|pptx|xlsx|csv|tsv)$/.test(lower);
        const editorKind = isExcalidrawFileName(entry.name)
          ? "excalidraw"
          : isOffice
            ? "office"
            : entry.mediaKind === "image"
              ? "image"
              : entry.mediaKind === "video"
                ? "video"
                : entry.mediaKind === "audio"
                  ? "audio"
                  : "code";
        onOpenFile({
          kind: editorKind,
          title: entry.name,
          alias,
          relativePath: entry.relativePath,
          readonly: isReadonly,
          uri: entry.uri,
          sizeBytes: entry.sizeBytes,
          mimeType: entry.mimeType,
        });
        return;
      }
      if (entry.mediaKind === "image" || entry.mediaKind === "video" || entry.mediaKind === "audio") {
        setLightbox({ alias, entry, src: rawUrl(alias, entry.relativePath) });
        return;
      }
      if (entry.mediaKind === "text") {
        const key = entryKey(alias, entry.relativePath);
        let loaded = textPreview[key];
        if (loaded === undefined) {
          try {
            const res = await transport.rpc<{ content: string }>("mounts.read_text", {
              alias,
              relativePath: entry.relativePath,
            });
            loaded = res?.content ?? "";
            setTextPreview((current) => ({ ...current, [key]: loaded! }));
          } catch (err) {
            notify?.(L(`读取文本失败：${errorText(err)}`, `Failed to read text: ${errorText(err)}`), "error");
            return;
          }
        }
        setLightbox({ alias, entry, src: "", text: loaded });
      }
    },
    [L, allRoots, notify, onOpenFile, rawUrl, textPreview, toggleDir, transport, view],
  );

  const onDragStart = useCallback((event: DragEvent<HTMLElement>, alias: string, entry: MountTreeEntry): void => {
    const payload = serializeMountDragItem(alias, entry);
    event.dataTransfer.setData("application/calcite-mount-item", payload);
    event.dataTransfer.setData("text/plain", entry.uri);
    event.dataTransfer.effectAllowed = "copy";
  }, []);

  const browseDirectory = useCallback(async (): Promise<void> => {
    const picked = await pickLocalDirectory({ title: L("选择要挂载的外部资源目录", "Select external folder to mount") });
    if (!picked) return;
    setForm((current) => ({
      ...current,
      path: picked,
      alias: current.alias || aliasOfPath(picked),
      label: current.label || (picked.split(/[\\/]/).filter(Boolean).pop() ?? ""),
    }));
  }, [L]);

  const submitAdd = useCallback(async (): Promise<void> => {
    const path = form.path.trim();
    const alias = form.alias.trim();
    if (!path) {
      setFormError(L("请选择或填写外部资源目录路径", "Select or enter an external folder path"));
      return;
    }
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(alias)) {
      setFormError(
        L(
          "别名仅允许小写字母、数字、- 和 _，且必须以字母/数字开头（2–32 字符）",
          "Alias must start with a lowercase letter or digit and use only a-z, 0-9, -, _ (1–32 chars)",
        ),
      );
      return;
    }
    if (["workspace", "artifacts"].includes(alias)) {
      setFormError(L("workspace / artifacts 是保留别名", "workspace and artifacts are reserved aliases"));
      return;
    }
    setSubmitting(true);
    setFormError(null);
    try {
      await transport.rpc<MountEntry>("mounts.add", {
        alias,
        path,
        kind: form.kind,
        access: form.access,
        ...(form.label.trim() ? { label: form.label.trim() } : {}),
      });
      setAddOpen(false);
      setForm({ path: "", alias: "", label: "", kind: "folder", access: "readonly" });
      setSelectedAlias(alias);
      setMediaSubPath("");
      const next = setResourceRootExpanded(treeStateRef.current, alias, true);
      treeStateRef.current = next;
      setTreeState(next);
      saveResourceDrawerTreeState(scopeKeyRef.current, next);
      await loadMounts();
      notifyMountsChanged();
      notify(
        L(
          `已挂载 @${alias}（${form.access === "readonly" ? "只读" : "可写"}）`,
          `Mounted @${alias} (${form.access === "readonly" ? "RO" : "RW"})`,
        ),
        "success",
      );
    } catch (err) {
      const msg = L(`挂载失败：${errorText(err)}`, `Mount failed: ${errorText(err)}`);
      setFormError(msg);
      notify(msg, "error");
    } finally {
      setSubmitting(false);
    }
  }, [L, form, loadMounts, notify, transport]);

  const toggleMountAccess = useCallback(
    async (mount: MountEntry): Promise<void> => {
      const next = mount.access === "readonly" ? "readwrite" : "readonly";
      try {
        await transport.rpc<MountEntry>("mounts.update", { alias: mount.alias, access: next });
        await loadMounts();
        notifyMountsChanged();
        notify(
          L(
            `@${mount.alias} 已切换为${next === "readonly" ? "只读 RO" : "可写 RW"}`,
            `@${mount.alias} switched to ${next === "readonly" ? "Read-only (RO)" : "Read/Write (RW)"}`,
          ),
          next === "readwrite" ? "warn" : "info",
        );
      } catch (err) {
        notify(L(`切换权限失败：${errorText(err)}`, `Failed to switch access: ${errorText(err)}`), "error");
      }
    },
    [L, loadMounts, notify, transport],
  );

  const removeMount = useCallback(
    async (mount: MountEntry): Promise<void> => {
      try {
        if (selectedAlias === mount.alias) {
          setMediaEntries([]);
          setMediaSubPath("");
        }
        await transport.rpc("mounts.remove", { alias: mount.alias });
        await loadMounts();
        notifyMountsChanged();
        notify(
          L(`已从列表移除 @${mount.alias}（磁盘文件保持原样）`, `Removed @${mount.alias} from list (disk files untouched)`),
          "info",
        );
      } catch (err) {
        notify(L(`移除挂载失败：${errorText(err)}`, `Failed to remove mount: ${errorText(err)}`), "error");
      }
    },
    [L, loadMounts, notify, transport, selectedAlias],
  );

  const queryLower = search.trim().toLowerCase();
  const hasActiveFilter = queryLower.length > 0 || typeFilter !== "all";
  const resetFilters = useCallback((): void => {
    setSearch("");
    setTypeFilter("all");
  }, []);

  const submitMkdir = useCallback((): void => {
    if (mkdirBusy) return;
    const verdict = validateMkdirName(mkdirName);
    if (!verdict.ok) {
      const msg =
        verdict.error === "文件夹名称不能为空"
          ? L("文件夹名称不能为空", "Folder name cannot be empty")
          : L(verdict.error, 'Folder name cannot contain .. or invalid characters (: * ? " < > |)');
      setMkdirError(msg);
      notify(msg, "warn");
      return;
    }
    setMkdirError(null);
    setMkdirBusy(true);
    void transport
      .rpc("mounts.mkdir", { alias: "workspace", relativePath: verdict.normalized })
      .then(() => {
        setMkdirName("");
        setMkdirError(null);
        setMkdirOpen(false);
        setTreeCache((current) => {
          const next: Record<string, MountTreeEntry[]> = {};
          for (const [k, v] of Object.entries(current)) {
            if (!k.startsWith("workspace|")) next[k] = v;
          }
          return next;
        });
        notifyMountsChanged();
        notify(L("已在主工作区新建文件夹", "Created folder in workspace"), "success");
      })
      .catch((err) => {
        const msg = L(`新建文件夹失败：${errorText(err)}`, `Failed to create folder: ${errorText(err)}`);
        setMkdirError(msg);
        notify(msg, "error");
      })
      .finally(() => setMkdirBusy(false));
  }, [L, mkdirBusy, mkdirName, notify, transport]);

  const filterAndSort = useCallback(
    (entries: MountTreeEntry[]): MountTreeEntry[] => {
      const filtered = entries.filter((entry) => {
        if (!matchesFilter(entry, typeFilter)) return false;
        if (!queryLower) return true;
        return entry.name.toLowerCase().includes(queryLower) || entry.relativePath.toLowerCase().includes(queryLower);
      });
      return sortEntries(filtered, sortMode);
    },
    [queryLower, sortMode, typeFilter],
  );

  useEffect(() => {
    if (effectiveCollapsed || view !== "tree") return;
    if (!queryLower) {
      setSearchLoading(false);
      setSearchResults([]);
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      setSearchLoading(true);
      void Promise.all(
        allRoots.map(async (root) => {
          const key = cacheKey(root.alias, "", 4, false);
          const cached = treeCacheRef.current[key];
          const entries = cached ?? (await loadTree(root.alias, "", { depth: 4, mediaOnly: false }));
          return { root, entries };
        }),
      )
        .then((perRoot) => {
          if (!alive) return;
          const matches: Array<{ alias: string; rootLabel: string; entry: MountTreeEntry }> = [];
          for (const { root, entries } of perRoot) {
            for (const entry of filterAndSort(entries)) {
              matches.push({ alias: root.alias, rootLabel: root.label || root.alias, entry });
            }
          }
          setSearchResults(matches);
        })
        .finally(() => {
          if (alive) setSearchLoading(false);
        });
    }, 180);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [effectiveCollapsed, view, queryLower, allRoots, loadTree, filterAndSort]);

  const openSearchDir = useCallback(
    async (alias: string, relativePath: string): Promise<void> => {
      setSearch("");
      setSelectedAlias(alias);
      let next = setResourceRootExpanded(treeStateRef.current, alias, true);
      const segments = relativePath.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
      let acc = "";
      const toLoad: string[] = [""];
      for (const seg of segments) {
        acc = acc ? `${acc}/${seg}` : seg;
        const key = resourceDirStateKey(alias, acc);
        next = {
          expandedRoots: { ...next.expandedRoots },
          expandedDirs: { ...next.expandedDirs, [key]: true },
        };
        toLoad.push(acc);
      }
      treeStateRef.current = next;
      setTreeState(next);
      saveResourceDrawerTreeState(scopeKeyRef.current, next);
      await Promise.all(toLoad.map((subPath) => loadTree(alias, subPath)));
    },
    [loadTree],
  );

  const mediaDirs = useMemo(
    () => (includeSubdirs ? [] : filterAndSort(mediaEntries.filter((e) => e.kind === "dir"))),
    [filterAndSort, includeSubdirs, mediaEntries],
  );
  const mediaFiles = useMemo(
    () => filterAndSort(mediaEntries.filter((e) => e.kind === "file")),
    [filterAndSort, mediaEntries],
  );
  const breadcrumbSegments = useMemo(() => mediaSubPath.split("/").filter(Boolean), [mediaSubPath]);

  return {
    collapsed,
    setCollapsed,
    selectedAlias,
    setSelectedAlias,
    view,
    setView,
    search,
    setSearch,
    typeFilter,
    setTypeFilter,
    sortMode,
    setSortMode,
    mediaSubPath,
    setMediaSubPath,
    includeSubdirs,
    setIncludeSubdirs,
    loading,
    error,
    treeState,
    setTreeState,
    treeStateRef,
    scopeKeyRef,
    lastLoadedScopeRef,
    loadMountsSeqRef,
    treeCache,
    setTreeCache,
    setLoading,
    setError,
    setMounts,
    setWorkspaceDir,
    setSubmitting,
    desktop,
    ticket,
    notify,
    searchResults,
    searchLoading,
    mediaLoading,
    addOpen,
    setAddOpen,
    mkdirOpen,
    setMkdirOpen,
    mkdirName,
    setMkdirName,
    mkdirError,
    setMkdirError,
    mkdirBusy,
    form,
    setForm,
    formError,
    setFormError,
    formErrorRef,
    submitting,
    lightbox,
    setLightbox,
    bridge,
    allRoots,
    loadMounts,
    loadTree,
    toggleRoot,
    toggleDir,
    childEntries,
    rawUrl,
    openEntry,
    onDragStart,
    browseDirectory,
    submitAdd,
    toggleMountAccess,
    removeMount,
    queryLower,
    hasActiveFilter,
    resetFilters,
    submitMkdir,
    filterAndSort,
    openSearchDir,
    mediaDirs,
    mediaFiles,
    breadcrumbSegments,
  };
}
