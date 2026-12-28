/** Vault 文件与文件柜共享目录，专著和项目入口保留各自的读写方式。 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import "../styles/05-features/vault-workspace.css";
import { useConfirmDialog } from "./ConfirmAction.tsx";
import { buildCatalog } from "./vault-catalog.ts";
import { VaultCatalog } from "./VaultCatalog.tsx";
import type { DaemonTransport } from "../api/transport.ts";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import { CALCITE_VAULT_CHANGED_EVENT } from "../lib/desktop-bridge.ts";
import { importVaultDocsFlatToResources } from "../features/resources/resource-vault-bridge.ts";
import { workbenchContextBus } from "../shell/workbench-context-bus.ts";
import { UiIcon } from "./icons.tsx";
import {
  KnowledgeLibraryPage,
  type KnowledgeBookMetaView,
} from "./KnowledgeLibraryPage.tsx";
import { CollabTableModal } from "./CollabTableModal.tsx";
import { VaultEditorFormats } from "../features/knowledge/vault/VaultEditorFormats.tsx";
import { VaultInspectorPane } from "../features/knowledge/vault/VaultInspectorPane.tsx";
import { VaultTreeScrollSection } from "../features/knowledge/vault/VaultTreeSidebarSection.tsx";
import { VaultEditorHeader, VaultInlineCreateForms, VaultSidebarTop } from "../features/knowledge/vault/VaultSidebarAndHeader.tsx";
import { localizeKnowledgeTitle } from "../features/knowledge/DataKnowledgePanels.tsx";
import {
  parseCsvClient, serializeCsvClient, tierLabel,
  type CollabTableListItem, type ProjectVaultFileItem, type VaultFileMetaView, type VaultFormat,
  type VaultKvRecordView, type VaultOutlineView, type VaultReadView, type VaultRevisionView,
  type VaultSelectionTarget, type VaultTier, type VaultTreeView,
} from "../features/knowledge/vault/vault-types.ts";

export type {
  VaultFileMetaView, VaultFormat, VaultKvRecordView, VaultOutlineView,
  VaultReadView, VaultRevisionView, VaultSelectionTarget, VaultTier, VaultTreeView,
};

const inFlightVaultTreeByTransport = new WeakMap<DaemonTransport, Map<string, Promise<VaultTreeView>>>();

/** Coalesce concurrent identical `vault.tree` RPCs across Hub & VaultWorkspacePage. */
export function fetchVaultTree(
  transport: DaemonTransport,
  params: { format?: VaultFormat; tag?: string; query?: string } = {},
): Promise<VaultTreeView> {
  const key = JSON.stringify([params.format ?? "", params.tag ?? "", params.query ?? ""]);
  let byKey = inFlightVaultTreeByTransport.get(transport);
  if (!byKey) {
    byKey = new Map();
    inFlightVaultTreeByTransport.set(transport, byKey);
  }
  const existing = byKey.get(key);
  if (existing) return existing;
  const req = transport.rpc<VaultTreeView>("vault.tree", params).finally(() => {
    const map = inFlightVaultTreeByTransport.get(transport);
    if (map?.get(key) === req) map.delete(key);
  });
  byKey.set(key, req);
  return req;
}

export interface VaultWorkspacePageProps {
  transport: DaemonTransport;
  initialSelection?: VaultSelectionTarget | null;
  hideSidebar?: boolean;
  newFileNonce?: number;
  newPlaybookNonce?: number;
  starredIds?: Set<string>;
  onToggleFavorite?: (item: {
    id: string;
    kind: "vault";
    title: string;
    subtitle?: string;
    vaultPath: string;
    vaultFormat: VaultFormat;
  }) => void;
  onVaultChanged?: () => void;
  onNotify?: (message: string, tone?: "info" | "success" | "warn" | "error") => void;
}

export function VaultWorkspacePage(props: VaultWorkspacePageProps) {
  const [locale] = useLocale();
  const isZh = locale === "zh-CN";
  const L = useCallback((zh: string, en: string) => pickLocale(locale, zh, en), [locale]);

  const [tree, setTree] = useState<VaultTreeView | null>(null);
  const [playbooks, setPlaybooks] = useState<KnowledgeBookMetaView[]>([]);
  const [projectFiles, setProjectFiles] = useState<ProjectVaultFileItem[]>([]);
  const [collabTables, setCollabTables] = useState<CollabTableListItem[]>([]);
  const [loadingTree, setLoadingTree] = useState(false);
  const [folder, setFolder] = useState("");
  const [treeFailed, setTreeFailed] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const [loadedSelection, setLoadedSelection] = useState<VaultSelectionTarget | null>(null);
  const treeRequest = useRef(0);
  const contentRequest = useRef(0);
  const confirm = useConfirmDialog();

  const [searchQuery, setSearchQuery] = useState("");
  const [formatFilter, setFormatFilter] = useState<"all" | VaultFormat | "playbook">("all");
  const [activeTag, setActiveTag] = useState<string>("");
  const [collapsedFolders, setCollapsedFolders] = useState<Record<string, boolean>>({});
  const [inspectorOpen, setInspectorOpen] = useState(true);

  // 当前选中对象（全局文件 / 项目文件 / 操机控制说明 / 项目协同表）
  const [selection, setSelection] = useState<VaultSelectionTarget | null>(props.initialSelection ?? null);
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const prevInitialSelectionRef = useRef<VaultSelectionTarget | null | undefined>(props.initialSelection);
  const navigateRef = useRef<(target: VaultSelectionTarget | null, path?: string) => void>(() => undefined);
  const [activeTableMeta, setActiveTableMeta] = useState<{ id: string; name: string } | null>(null);
  const [readData, setReadData] = useState<VaultReadView | null>(null);
  const [outlineData, setOutlineData] = useState<VaultOutlineView | null>(null);
  const [revisions, setRevisions] = useState<VaultRevisionView[]>([]);
  const [projectReadTitle, setProjectReadTitle] = useState<string>("");
  const [draftContent, setDraftContent] = useState<string>("");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [jumpToLineRequest, setJumpToLineRequest] = useState<{ line: number; text?: string; nonce: number } | null>(null);
  const creatingWikiRef = useRef(false);

  // 编辑器视图模式
  const [mdMode, setMdMode] = useState<"split" | "preview" | "source">("split");
  const [csvMode, setCsvMode] = useState<"grid" | "source">("grid");
  const [kvMode, setKvMode] = useState<"table" | "source">("table");
  const [kvFilter, setKvFilter] = useState("");
  const [newKvKey, setNewKvKey] = useState("");
  const [newKvVal, setNewKvVal] = useState("");
  const [newKvNote, setNewKvNote] = useState("");

  // 新建文件 / 目录表单
  const [showNewFile, setShowNewFile] = useState(false);
  const [newFileFormat, setNewFileFormat] = useState<VaultFormat>("md");
  const [newFileTier, setNewFileTier] = useState<VaultTier>("active");
  const [newFilePath, setNewFilePath] = useState("");
  const [showNewFolder, setShowNewFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [internalNewPlaybookNonce, setInternalNewPlaybookNonce] = useState(0);

  const loadTree = useCallback(async () => {
    setLoadingTree(true);
    const request = ++treeRequest.current;
    setTreeFailed(false);
    try {
      const [treeRes, kbRes, projRes, tblRes] = await Promise.all([
        fetchVaultTree(props.transport, {
          ...(formatFilter !== "all" && formatFilter !== "playbook" ? { format: formatFilter } : {}),
          ...(activeTag ? { tag: activeTag } : {}),
          ...(searchQuery.trim() ? { query: searchQuery.trim() } : {}),
        }),
        props.transport
          .rpc<{ books: KnowledgeBookMetaView[] }>("knowledge.catalog", {
            ...(searchQuery.trim() ? { query: searchQuery.trim() } : {}),
          })
          .catch(() => ({ books: [] })),
        props.transport
          .rpc<{ files: ProjectVaultFileItem[] }>("vault.project_files", {})
          .catch(() => ({ files: [] })),
        props.transport
          .rpc<{ tables?: CollabTableListItem[] } | CollabTableListItem[]>("collab_table.list", {})
          .catch(() => ({ tables: [] })),
      ]);
      if (request !== treeRequest.current) return;
      setTree(treeRes);
      setPlaybooks(Array.isArray(kbRes?.books) ? kbRes.books : []);
      setProjectFiles(projRes.files ?? []);
      const tblList = Array.isArray(tblRes)
        ? tblRes
        : Array.isArray(tblRes?.tables)
          ? tblRes.tables
          : [];
      setCollabTables(tblList);

    } catch {
      if (request !== treeRequest.current) return;
      setTreeFailed(true);
    } finally {
      if (request === treeRequest.current) setLoadingTree(false);
    }
  }, [props.transport, formatFilter, activeTag, searchQuery]);

  useEffect(() => {
    void loadTree();
    const onVaultExternal = () => { void loadTree(); };
    window.addEventListener(CALCITE_VAULT_CHANGED_EVENT, onVaultExternal);
    return () => window.removeEventListener(CALCITE_VAULT_CHANGED_EVENT, onVaultExternal);
  }, [loadTree]);

  useEffect(() => {
    const next = props.initialSelection;
    if (!next || next === prevInitialSelectionRef.current) return;
    prevInitialSelectionRef.current = next;
    if (JSON.stringify(selectionRef.current) === JSON.stringify(next)) return;
    navigateRef.current(next);
  }, [props.initialSelection]);

  useEffect(() => {
    if (props.newFileNonce && props.newFileNonce > 0) {
      setShowNewFile(true);
      setShowNewFolder(false);
    }
  }, [props.newFileNonce]);

  useEffect(() => {
    if (props.newPlaybookNonce && props.newPlaybookNonce > 0) {
      setSelection({ kind: "playbook", bookId: playbooks[0]?.bookId ?? "" });
      setInternalNewPlaybookNonce((n) => n + 1);
    }
  }, [props.newPlaybookNonce, playbooks]);

  const loadSelectedContent = useCallback(
    async (sel: VaultSelectionTarget | null) => {
      const request = ++contentRequest.current;
      setReadFailed(false);
      setLoadedSelection(null);
      if (!sel || sel.kind === "playbook" || sel.kind === "table") {
        setReadData(null);
        setOutlineData(null);
        setRevisions([]);
        setDraftContent("");
        setDirty(false);
        return;
      }
      if (sel.kind === "project") {
        try {
          const res = await props.transport.rpc<{
            relPath: string;
            title: string;
            format: VaultFormat;
            exists: boolean;
            content: string;
            updatedAt: number | null;
          }>("vault.project_read", { relPath: sel.relPath });
          if (request !== contentRequest.current) return;
          setProjectReadTitle(res.title);
          setLoadedSelection(sel);
          setReadData(null);
          setOutlineData(null);
          setRevisions([]);
          setDraftContent(res.content);
          setDirty(false);
        } catch {
          if (request === contentRequest.current) setReadFailed(true);
        }
        return;
      }
      try {
        const [r, o, h] = await Promise.all([
          props.transport.rpc<VaultReadView>("vault.read", { path: sel.path, recordHit: false }),
          props.transport.rpc<VaultOutlineView>("vault.outline", { path: sel.path }).catch(() => null),
          props.transport.rpc<{ revisions: VaultRevisionView[] }>("vault.history", { path: sel.path }).catch(() => ({ revisions: [] })),
        ]);
        if (request !== contentRequest.current) return;
        setLoadedSelection(sel);
        setReadData(r);
        setOutlineData(o);
        setRevisions(h.revisions ?? []);
        setDraftContent(r.content);
        setDirty(false);
      } catch {
        if (request !== contentRequest.current) return;
        setReadFailed(true);
        setReadData(null);
        setOutlineData(null);
        setRevisions([]);
      }
    },
    [props.transport],
  );

  useEffect(() => {
    setActiveTableMeta(null);
    void loadSelectedContent(selection);
  }, [selection, loadSelectedContent]);

  useEffect(() => {
    if (selection?.kind === "global" && selection.path) {
      workbenchContextBus.publish({ uri: `vault://${selection.path}`, surfaceId: "surface:vault", filePath: selection.path, languageId: "markdown" });
    } else if (selection?.kind === "project" && selection.relPath) {
      workbenchContextBus.publish({ uri: `workspace://${selection.relPath}`, surfaceId: "surface:vault", filePath: selection.relPath, languageId: "markdown" });
    } else if (workbenchContextBus.get()?.surfaceId === "surface:vault") {
      workbenchContextBus.clear();
    }
  }, [selection]);

  useEffect(() => () => {
    if (workbenchContextBus.get()?.surfaceId === "surface:vault") workbenchContextBus.clear();
  }, []);

  const handleSave = useCallback(
    async (overrideContent?: string) => {
      if (!selection || (selection.kind !== "global" && selection.kind !== "project")) return;
      const contentToSave = overrideContent ?? draftContent;
      setSaving(true);
      try {
        if (selection.kind === "project") {
          await props.transport.rpc("vault.project_write", { relPath: selection.relPath, content: contentToSave });
          setDirty(false);
          props.onNotify?.(L("已保存项目记忆文件", "Saved project memory file"), "success");
          await loadTree();
          return;
        }
        await props.transport.rpc("vault.write", {
          path: selection.path,
          content: contentToSave,
          updatedBy: L("工作台用户", "Workbench User"),
        });
        setDirty(false);
        props.onNotify?.(L("已保存到全局仓库（历史版本已留痕）", "Saved to Global Vault (revision snapshotted)"), "success");
        await Promise.all([loadTree(), loadSelectedContent(selection)]);
        props.onVaultChanged?.();
      } catch (err) {
        props.onNotify?.(`${L("保存失败：", "Save failed: ")}${String(err)}`, "error");
      } finally {
        setSaving(false);
      }
    },
    [selection, draftContent, props, L, loadTree, loadSelectedContent],
  );

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "s") {
        if (selection && (selection.kind === "global" || selection.kind === "project") && dirty) {
          ev.preventDefault();
          void handleSave();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selection, dirty, handleSave]);

  const handleSetTier = async (nextTier: VaultTier) => {
    if (!selection || selection.kind !== "global") return;
    try {
      await props.transport.rpc("vault.set_tier", {
        path: selection.path,
        tier: nextTier,
        updatedBy: L("工作台用户", "Workbench User"),
      });
      await Promise.all([loadTree(), loadSelectedContent(selection)]);
      props.onVaultChanged?.();
      props.onNotify?.(
        L(`已调整等级为「${tierLabel(nextTier, true)}」`, `Tier updated to "${tierLabel(nextTier, false)}"`),
        "success",
      );
    } catch (err) {
      props.onNotify?.(`${L("等级更新失败：", "Failed to update tier: ")}${String(err)}`, "error");
    }
  };

  const handleCreateFile = async () => {
    const raw = newFilePath.trim();
    if (!raw || /[\\/]$/.test(raw) || dirty) {
      props.onNotify?.(dirty ? L("请先保存当前文档", "Save the current file first") : L("请填写文件名", "Enter a file name"), "warn");
      return;
    }
    const starter =
      newFileFormat === "md"
        ? `# ${raw.split("/").pop()?.replace(/\.md$/i, "") || "新记忆"}\n\n#记忆\n\n在此记录全局方法、操作经验或任意知识，可用 [[文件名]] 建立双向链接。\n`
        : newFileFormat === "csv"
          ? "名称,分类,说明,状态\n示例项,通用,可直接在线增删行列,生效中\n"
          : newFileFormat === "kv"
            ? JSON.stringify(
                {
                  schemaVersion: 1,
                  description: `${raw} 键值配置`,
                  entries: { example_key: { value: "example_value", note: "示例键值说明" } },
                },
                null,
                2,
              )
            : "在此输入纯文本备忘、提示词片段或日志记录。\n";
    try {
      const res = await props.transport.rpc<{ meta: VaultFileMetaView }>("vault.write", {
        path: raw,
        format: newFileFormat,
        tier: newFileTier,
        content: starter,
        updatedBy: L("工作台用户", "Workbench User"),
      });
      setShowNewFile(false);
      setNewFilePath("");
      setSelection({ kind: "global", path: res.meta.path });
      await loadTree();
      props.onVaultChanged?.();
      props.onNotify?.(L(`已创建 ${res.meta.path}`, `Created ${res.meta.path}`), "success");
    } catch (err) {
      props.onNotify?.(`${L("创建失败：", "Create failed: ")}${String(err)}`, "error");
    }
  };

  const handleCreateFolder = async () => {
    const folder = newFolderName.trim();
    if (!folder) return;
    try {
      await props.transport.rpc("vault.mkdir", { folder });
      setShowNewFolder(false);
      setNewFolderName("");
      setFolder(folder);
      props.onVaultChanged?.();
      await loadTree();
      props.onNotify?.(L(`已新建目录 ${folder}`, `Created folder ${folder}`), "success");
    } catch (err) {
      props.onNotify?.(`${L("新建目录失败：", "Create folder failed: ")}${String(err)}`, "error");
    }
  };

  const handleDeleteFile = async () => {
    if (!selection || selection.kind !== "global") return;
    try {
      await props.transport.rpc("vault.delete", { path: selection.path });
      props.onNotify?.(L(`已删除 ${selection.path}`, `Deleted ${selection.path}`), "info");
      setSelection(null);
      await loadTree();
      props.onVaultChanged?.();
    } catch (err) {
      props.onNotify?.(`${L("删除失败：", "Delete failed: ")}${String(err)}`, "error");
    }
  };

  const handleRollback = async (revision: number) => {
    if (!selection || selection.kind !== "global") return;
    try {
      await props.transport.rpc("vault.rollback", {
        path: selection.path,
        revision,
        updatedBy: L("用户回滚", "User Rollback"),
      });
      props.onNotify?.(L(`已回滚至版本 rev ${revision}`, `Rolled back to rev ${revision}`), "success");
      await Promise.all([loadTree(), loadSelectedContent(selection)]);
      props.onVaultChanged?.();
    } catch (err) {
      props.onNotify?.(`${L("回滚失败：", "Rollback failed: ")}${String(err)}`, "error");
    }
  };

  const handleExportToResources = async (vaultPath: string) => {
    try {
      const res = await importVaultDocsFlatToResources({ transport: props.transport }, [vaultPath]);
      const dest = res.imported[0]?.path || `knowledge-imports/${vaultPath.split("/").pop() || vaultPath}`;
      props.onNotify?.(L(`已平铺导入至资源栏：${dest}`, `Imported flat to resources: ${dest}`), "success");
    } catch (err) {
      props.onNotify?.(`${L("导入到资源栏失败：", "Import to resources failed: ")}${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };

  const handlePromoteProjectFile = async (sourcePath: string) => {
    try {
      const res = await props.transport.rpc<{ meta: VaultFileMetaView }>("vault.promote_to_global", {
        sourcePath,
        updatedBy: L("用户提升", "User Promote"),
      });
      setSelection({ kind: "global", path: res.meta.path });
      await loadTree();
      props.onVaultChanged?.();
      props.onNotify?.(L(`已提升至全局仓库：${res.meta.path}`, `Promoted to Global Vault: ${res.meta.path}`), "success");
    } catch (err) {
      props.onNotify?.(`${L("提升失败：", "Promote failed: ")}${String(err)}`, "error");
    }
  };

  const handlePromoteTableToGlobal = async (tableId: string) => {
    try {
      const res = await props.transport.rpc<{ meta: VaultFileMetaView }>("vault.promote_table_to_global", {
        tableId,
        updatedBy: L("用户沉淀", "User Promote"),
      });
      setSelection({ kind: "global", path: res.meta.path });
      await loadTree();
      props.onVaultChanged?.();
      props.onNotify?.(
        L(`协同表已沉淀为全局 CSV：${res.meta.path}`, `Table promoted to global CSV: ${res.meta.path}`),
        "success",
      );
    } catch (err) {
      props.onNotify?.(`${L("沉淀失败：", "Promote failed: ")}${String(err)}`, "error");
    }
  };

  const coreFiles = useMemo(() => (tree?.files ?? []).filter((f) => f.tier === "core"), [tree]);
  const catalog = useMemo(() => buildCatalog(tree), [tree]);
  const filtered = Boolean(activeTag || searchQuery.trim() || formatFilter !== "all");
  const clearFilters = () => {
    setSearchQuery("");
    setActiveTag("");
    setFormatFilter("all");
  };
  const navigate = (target: VaultSelectionTarget | null, path?: string) => {
    if (saving) return;
    const proceed = () => {
      if (path !== undefined) setFolder(path);
      setSelection(target);
    };
    if (!dirty) return proceed();
    confirm.ask({
      title: L("放弃未保存的更改？", "Discard unsaved changes?"),
      message: L("继续将离开当前文档。取消后可以先保存。", "Cancel to save your current file first."),
      confirmLabel: L("放弃并继续", "Discard and continue"),
      cancelLabel: L("取消", "Cancel"),
      onConfirm: proceed,
    });
  };
  navigateRef.current = navigate;
  const current = selection?.kind === "global" ? selection.path.split("/").slice(0, -1).join("/") : folder;
  const openWikiTarget = (targetRaw: string) => {
    const cleanInput = targetRaw.split("#")[0]?.trim() ?? "";
    const files = tree?.files ?? [];
    const low = cleanInput.toLowerCase();
    const matched = files.find((f) => {
      const noExt = f.name.replace(/\.(md|markdown|csv|txt|kv\.json|kv)$/i, "").toLowerCase();
      const pathNoExt = f.path.replace(/\.(md|markdown|csv|txt|kv\.json|kv)$/i, "").toLowerCase();
      if (low.startsWith("fileid://")) return Boolean(f.fileId) && "fileid://" + f.fileId === low;
      return f.path.toLowerCase() === low || pathNoExt === low || noExt === low || f.title.toLowerCase() === low;
    });
    if (matched) { navigate({ kind: "global", path: matched.path }); return; }
    const clean = cleanInput.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!clean || low.startsWith("fileid://") || clean.includes("..") || clean.endsWith("/")) {
      props.onNotify?.(L(`未找到双链目标「${targetRaw}」`, `Linked note "${targetRaw}" not found`), "warn");
      return;
    }
    if (saving || creatingWikiRef.current) return;
    creatingWikiRef.current = true;
    const withMd = /\.(md|markdown)$/i.test(clean) ? clean : `${clean}.md`;
    const targetPath = clean.includes("/") || !current ? withMd : `${current}/${withMd}`;
    const noteTitle = (clean.split("/").pop() || clean).replace(/\.(md|markdown)$/i, "").trim() || clean;
    void (async () => {
      try {
        if (dirty && selection?.kind === "global") {
          await props.transport.rpc("vault.write", { path: selection.path, content: draftContent, updatedBy: L("工作台用户", "Workbench User") });
          setDirty(false);
        } else if (dirty && selection?.kind === "project" && selection.relPath === ".calcite/environment.md") {
          await props.transport.rpc("vault.project_write", { relPath: selection.relPath, content: draftContent });
          setDirty(false);
        }
        const res = await props.transport.rpc<{ meta: VaultFileMetaView }>("vault.write", {
          path: targetPath, format: "md", tier: "active", content: `# ${noteTitle}\n\n`, updatedBy: L("工作台用户", "Workbench User"),
        });
        setFolder(res.meta.folder);
        setSelection({ kind: "global", path: res.meta.path });
        await loadTree();
        props.onVaultChanged?.();
        props.onNotify?.(L(`已自动创建并打开笔记：${res.meta.path}`, `Created and opened note: ${res.meta.path}`), "success");
      } catch (err) {
        props.onNotify?.(`${L("自动创建笔记失败：", "Auto-create note failed: ")}${String(err)}`, "error");
      } finally {
        creatingWikiRef.current = false;
      }
    })();
  };
  const navigator = {
    catalog, current, filtered,
    onFolder: (path: string) => navigate(null, path),
    onFile: (file: VaultFileMetaView) => navigate({ kind: "global", path: file.path }, file.folder),
  };

  const activeFormat: VaultFormat = selection?.kind === "project" ? "md" : readData?.meta.format ?? "md";
  const csvTable = useMemo(() => (activeFormat === "csv" ? parseCsvClient(draftContent) : null), [activeFormat, draftContent]);
  const updateCsv = (nextHeaders: string[], nextRows: string[][]) => {
    setDraftContent(serializeCsvClient(nextHeaders, nextRows));
    setDirty(true);
  };

  const kvDoc = useMemo(() => {
    if (activeFormat !== "kv") return null;
    try {
      const parsed = JSON.parse(draftContent) as {
        description?: string;
        entries?: Record<string, VaultKvRecordView>;
      };
      return { schemaVersion: 1 as const, description: parsed.description ?? "", entries: parsed.entries ?? {} };
    } catch {
      return { schemaVersion: 1 as const, description: "", entries: {} as Record<string, VaultKvRecordView> };
    }
  }, [activeFormat, draftContent]);

  const persistKvEntries = async (nextEntries: Record<string, VaultKvRecordView>, desc?: string) => {
    const nextStr = `${JSON.stringify({ schemaVersion: 1, ...(desc ? { description: desc } : {}), entries: nextEntries }, null, 2)}\n`;
    setDraftContent(nextStr);
    setDirty(true);
    await handleSave(nextStr);
  };

  const handleAddKvRow = async () => {
    const k = newKvKey.trim();
    if (!k || !kvDoc) return;
    let parsedVal: unknown = newKvVal;
    const trimmedVal = newKvVal.trim();
    if (trimmedVal === "true") parsedVal = true;
    else if (trimmedVal === "false") parsedVal = false;
    else if (trimmedVal !== "" && !Number.isNaN(Number(trimmedVal)) && /^-?\d+(\.\d+)?$/.test(trimmedVal)) {
      parsedVal = Number(trimmedVal);
    } else if ((trimmedVal.startsWith("{") && trimmedVal.endsWith("}")) || (trimmedVal.startsWith("[") && trimmedVal.endsWith("]"))) {
      try {
        parsedVal = JSON.parse(trimmedVal);
      } catch {
        parsedVal = newKvVal;
      }
    }
    const nextEntries: Record<string, VaultKvRecordView> = {
      ...kvDoc.entries,
      [k]: {
        value: parsedVal,
        ...(newKvNote.trim() ? { note: newKvNote.trim() } : {}),
        updatedAt: Date.now(),
        updatedBy: L("工作台用户", "Workbench User"),
      },
    };
    setNewKvKey("");
    setNewKvVal("");
    setNewKvNote("");
    await persistKvEntries(nextEntries, kvDoc.description);
  };

  const activeFavId = selection?.kind === "global" ? `vault:${selection.path}` : null;
  const isStarred = activeFavId ? Boolean(props.starredIds?.has(activeFavId)) : false;
  const showGlobalFiles = formatFilter !== "playbook";

  return (
    <div className="vault-shell" data-testid="vault-workspace-shell">
      {confirm.dialog}
      {!props.hideSidebar && (
      <aside className="vault-sidebar" data-testid="vault-sidebar">
        <VaultSidebarTop
          L={L} cabinetCount={catalog.cabinets.length} current={current}
          showNewFile={showNewFile} setShowNewFile={setShowNewFile} setNewFilePath={setNewFilePath}
          showNewFolder={showNewFolder} setShowNewFolder={setShowNewFolder} setNewFolderName={setNewFolderName}
          searchQuery={searchQuery} setSearchQuery={setSearchQuery} formatFilter={formatFilter} setFormatFilter={setFormatFilter}
          playbookCount={playbooks.length} tree={tree} navigate={navigate}
        />
        <VaultInlineCreateForms
          L={L} isZh={isZh} showNewFile={showNewFile} setShowNewFile={setShowNewFile}
          newFileFormat={newFileFormat} setNewFileFormat={setNewFileFormat} newFileTier={newFileTier} setNewFileTier={setNewFileTier}
          newFilePath={newFilePath} setNewFilePath={setNewFilePath} dirty={dirty} handleCreateFile={handleCreateFile}
          showNewFolder={showNewFolder} setShowNewFolder={setShowNewFolder} newFolderName={newFolderName} setNewFolderName={setNewFolderName}
          handleCreateFolder={handleCreateFolder}
        />
        <VaultTreeScrollSection
          L={L} showGlobalFiles={showGlobalFiles} coreFiles={coreFiles} selection={selection} navigate={navigate}
          tree={tree} playbooks={playbooks} loadingTree={loadingTree} navigator={navigator} formatFilter={formatFilter}
          collapsedFolders={collapsedFolders} setCollapsedFolders={setCollapsedFolders}
          setInternalNewPlaybookNonce={setInternalNewPlaybookNonce} projectFiles={projectFiles}
          collabTables={collabTables} activeTag={activeTag} setActiveTag={setActiveTag}
        />
      </aside>
      )}

      {/* ── 中栏：按对象类型自适应渲染（MD / CSV / KV / TXT / 应用控制说明 / 项目协同表） ── */}
      {treeFailed && !selection ? (
        <div className="vault-empty-center" role="alert">
          {L("馆藏目录加载失败，请检查工作台连接。", "Library unavailable. Check your connection.")}
          <button type="button" className="btn small" onClick={() => void loadTree()}>{L("重新加载", "Reload")}</button>
        </div>
      ) : !selection ? (
        <VaultCatalog {...navigator} transport={props.transport} onClear={clearFilters}
          onSaved={async path => {
            setFolder(path);
            if (filtered) clearFilters();
            else await loadTree();
            props.onVaultChanged?.();
            props.onNotify?.(L("文件柜已创建", "Cabinet created"), "success");
          }}
          onCreate={(path, kind) => {
            const prefix = path ? path + "/" : "";
            setShowNewFile(kind === "file");
            setShowNewFolder(kind === "folder");
            if (kind === "file") setNewFilePath(prefix);
            else setNewFolderName(prefix);
          }}
        />
      ) : selection.kind === "playbook" ? (
        <main className="vault-embedded-pane" data-testid="vault-playbook-pane">
          <KnowledgeLibraryPage
            transport={props.transport}
            embedded
            initialBookId={selection.bookId || null}
            initialLayer={selection.layer}
            newBookNonce={internalNewPlaybookNonce}
            onBooksChanged={() => {
              void loadTree();
              props.onVaultChanged?.();
            }}
            onNotify={props.onNotify}
          />
        </main>
      ) : selection?.kind === "table" ? (
        <main className="vault-embedded-pane" data-testid="vault-table-pane">
          {(() => {
            const activeTableId = activeTableMeta?.id ?? selection.tableId ?? collabTables[0]?.id;
            const activeTableName =
              activeTableMeta?.name ??
              collabTables.find((t) => t.id === activeTableId)?.name ??
              L("项目协同数据表", "Project Collab Tables");
            return (
              <>
                <div className="vault-project-table-bar">
                  <div className="vault-editor-crumb">
                    <span className="vault-fmt-badge is-csv">{L("项目热表", "Project Table")}</span>
                    <strong data-testid="vault-active-table-title">
                      {localizeKnowledgeTitle(activeTableName, isZh)}
                    </strong>
                  </div>
                  {activeTableId && (
                    <button
                      type="button"
                      className="btn small primary"
                      data-testid="vault-promote-table-btn"
                      onClick={() => void handlePromoteTableToGlobal(activeTableId)}
                    >
                      <UiIcon name="upload" size={12} /> {L("沉淀为全局 CSV", "Promote to Global CSV")}
                    </button>
                  )}
                </div>
                <div className="vault-embedded-body">
                  <CollabTableModal
                    open
                    inline
                    preferredTableId={selection.tableId}
                    transport={props.transport}
                    onClose={() => undefined}
                    onActiveTableChange={setActiveTableMeta}
                    onTablesChanged={() => {
                      void loadTree();
                      props.onVaultChanged?.();
                    }}
                    onNotify={props.onNotify}
                  />
                </div>
              </>
            );
          })()}
        </main>
      ) : (
        <main className="vault-editor-pane" data-testid="vault-editor-pane">
          {readFailed ? (
            <div className="vault-empty-center" role="alert">
              {L("文件已移动或暂时无法读取，请刷新目录或重试。", "This file has moved or is unavailable. Refresh or retry.")}
              <button className="btn small" type="button" onClick={() => void loadSelectedContent(selection)}>{L("重试", "Retry")}</button>
              <button className="btn small" type="button" onClick={() => { navigate(null, current); void loadTree(); }}>{L("刷新目录", "Refresh folders")}</button>
            </div>
          ) : loadedSelection !== selection ? (
            <div className="vault-empty-center" role="status">{L("正在读取文件…", "Reading document…")}</div>
          ) : (
            <>
              <VaultEditorHeader
                L={L} isZh={isZh} selection={selection} currentFolder={current} activeFormat={activeFormat}
                projectReadTitle={projectReadTitle} readData={readData} dirty={dirty} saving={saving}
                mdMode={mdMode} setMdMode={setMdMode} csvMode={csvMode} setCsvMode={setCsvMode}
                kvMode={kvMode} setKvMode={setKvMode} isStarred={isStarred}
                inspectorOpen={inspectorOpen} setInspectorOpen={setInspectorOpen}
                onToggleFavorite={props.onToggleFavorite} navigate={navigate}
                handleSetTier={handleSetTier} handlePromoteProjectFile={handlePromoteProjectFile}
                handleExportToResources={handleExportToResources} handleSave={handleSave}
                onRequestDelete={() =>
                  confirm.ask({
                    title: L("删除文件？", "Delete file?"),
                    message: selection.kind === "global" ? selection.path : "",
                    confirmLabel: L("删除", "Delete"),
                    cancelLabel: L("取消", "Cancel"),
                    onConfirm: handleDeleteFile,
                  })
                }
              />

              <VaultEditorFormats
                L={L} activeFormat={activeFormat} selection={selection} mdMode={mdMode} csvMode={csvMode} kvMode={kvMode}
                draftContent={draftContent} setDraftContent={setDraftContent} setDirty={setDirty}
                openWikiTarget={openWikiTarget} jumpToLineRequest={jumpToLineRequest}
                csvTable={csvTable} updateCsv={updateCsv} kvDoc={kvDoc}
                newKvKey={newKvKey} setNewKvKey={setNewKvKey} newKvVal={newKvVal} setNewKvVal={setNewKvVal}
                newKvNote={newKvNote} setNewKvNote={setNewKvNote} kvFilter={kvFilter} setKvFilter={setKvFilter}
                handleAddKvRow={handleAddKvRow} persistKvEntries={persistKvEntries}
              />
            </>
          )}
        </main>
      )}

      {inspectorOpen && selection?.kind === "global" && readData && (
        <VaultInspectorPane
          L={L} isZh={isZh} readData={readData} outlineData={outlineData} revisions={revisions}
          navigate={navigate} openWikiTarget={openWikiTarget}
          onJumpToLine={(line, text) => setJumpToLineRequest({ line, text, nonce: Date.now() })}
          handleRollback={handleRollback}
        />
      )}
    </div>
  );
}
