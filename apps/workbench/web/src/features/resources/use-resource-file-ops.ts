/**
 * 资源引入器文件操作 Hook（右键菜单、新建文件、内联重命名含扩展名、副本、删除、外部文件复制到工作区）。
 *
 * 与后端 `/api/workspace/file/{create,rename,duplicate,delete}` 对接，所有操作完成后自动失效缓存并刷新目录树。
 */
import { useCallback, useMemo, useState, type MouseEvent } from "react";
import type { DaemonTransport } from "../../api/transport.ts";
import { buildMountRawUrl } from "../../api/daemon-client.ts";
import { WorkspaceIdeClient, WorkspaceIdeError } from "../../api/workspace-ide-client.ts";
import type { MountEntry, MountTreeEntry } from "../../types.ts";
import { notifyMountsChanged, revealLocalPath } from "../../lib/desktop-bridge.ts";
import {
  collectOpenSubpathsForAlias,
  errorText,
  setResourceRootExpanded,
  saveResourceDrawerTreeState,
  type ResourceDrawerTreeState,
} from "./resource-tree-state.ts";
import type { ResourceContextMenuState, ResourceContextTarget, ResourceRenameTarget } from "./ResourceContextMenu.tsx";

const INVALID_NAME_CHARS_RE = /[:*?"<>|\0]/;

export function validateWorkspaceRelativeFileInput(
  raw: string,
): { ok: true; normalized: string } | { ok: false; error: string } {
  const normalized = raw.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!normalized) return { ok: false, error: "文件名不能为空" };
  if (normalized.split("/").some((seg) => !seg || seg === "." || seg === "..")) {
    return { ok: false, error: "文件名不能包含 .. 或非法路径段" };
  }
  if (INVALID_NAME_CHARS_RE.test(normalized)) {
    return { ok: false, error: '文件名不能包含非法字符 (: * ? " < > |)' };
  }
  return { ok: true, normalized };
}

export function validateSingleEntryName(
  raw: string,
): { ok: true; name: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: "名称不能为空" };
  if (trimmed === "." || trimmed === ".." || /[\\/]/.test(trimmed) || INVALID_NAME_CHARS_RE.test(trimmed)) {
    return { ok: false, error: '名称不能包含路径分隔符或非法字符 (: * ? " < > |)' };
  }
  return { ok: true, name: trimmed };
}

export function joinRelativeResourcePath(parentDir: string, leaf: string): string {
  const cleanParent = parentDir.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const cleanLeaf = leaf.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!cleanParent) return cleanLeaf;
  if (!cleanLeaf) return cleanParent;
  return `${cleanParent}/${cleanLeaf}`;
}

export function computeRenamedRelativePath(oldRelPath: string, newLeafName: string): string {
  const norm = oldRelPath.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const slashIdx = norm.lastIndexOf("/");
  if (slashIdx < 0) return newLeafName.trim();
  return `${norm.slice(0, slashIdx)}/${newLeafName.trim()}`;
}

export function buildWorkspaceImportTargetPath(fileName: string, suffixIndex = 0): string {
  const safeName = fileName.trim().replace(/[\\/:*?"<>|\0]/g, "_") || "imported-file";
  if (suffixIndex <= 0) return `imported/${safeName}`;
  const dotIdx = safeName.lastIndexOf(".");
  if (dotIdx > 0) {
    return `imported/${safeName.slice(0, dotIdx)}.copy${suffixIndex > 1 ? suffixIndex : ""}${safeName.slice(dotIdx)}`;
  }
  return `imported/${safeName}.copy${suffixIndex > 1 ? suffixIndex : ""}`;
}

function readTransportAuthToken(transport: DaemonTransport, explicitToken?: string): string {
  if (explicitToken && explicitToken.trim()) return explicitToken.trim();
  const carrier = transport as unknown as { getToken?: () => string; token?: string };
  if (typeof carrier.getToken === "function") {
    const t = carrier.getToken();
    if (typeof t === "string" && t.trim()) return t.trim();
  }
  if (typeof carrier.token === "string" && carrier.token.trim()) return carrier.token.trim();
  return "";
}

export interface ConfirmAskOptions {
  title: string;
  message: string;
  detail?: string;
  confirmLabel?: string;
  tone?: "warn" | "danger" | "primary";
  onConfirm: () => void | Promise<void>;
}

export interface UseResourceFileOpsInput {
  transport: DaemonTransport;
  ideClient?: WorkspaceIdeClient;
  baseUrl?: string;
  authToken?: string;
  L: (zh: string, en: string) => string;
  notify: (text: string, tone?: "info" | "success" | "warn" | "error") => void;
  askConfirm: (opts: ConfirmAskOptions) => void;
  rawUrl: (alias: string, relativePath: string) => string;
  openEntry: (entry: MountTreeEntry, alias: string) => Promise<void>;
  loadTree: (alias: string, subPath?: string) => Promise<MountTreeEntry[]>;
  setTreeCache: (updater: (cur: Record<string, MountTreeEntry[]>) => Record<string, MountTreeEntry[]>) => void;
  treeStateRef: { current: ResourceDrawerTreeState };
  scopeKeyRef: { current: string };
  setTreeState: (next: ResourceDrawerTreeState) => void;
  setMkdirOpen: (updater: (v: boolean) => boolean) => void;
  setMkdirName: (v: string) => void;
  setMkdirError: (err: string | null) => void;
  setAddOpen: (updater: (v: boolean) => boolean) => void;
}

export function useResourceFileOps(input: UseResourceFileOpsInput) {
  const {
    transport,
    ideClient,
    baseUrl,
    authToken,
    L,
    notify,
    askConfirm,
    rawUrl,
    openEntry,
    loadTree,
    setTreeCache,
    treeStateRef,
    scopeKeyRef,
    setTreeState,
    setMkdirOpen,
    setMkdirName,
    setMkdirError,
    setAddOpen,
  } = input;

  const [contextMenu, setContextMenu] = useState<ResourceContextMenuState | null>(null);
  const [newFileOpen, setNewFileOpen] = useState(false);
  const [newFileParentDir, setNewFileParentDir] = useState("");
  const [newFileName, setNewFileName] = useState("");
  const [newFileError, setNewFileError] = useState<string | null>(null);
  const [newFileBusy, setNewFileBusy] = useState(false);
  const [renamingTarget, setRenamingTarget] = useState<ResourceRenameTarget | null>(null);
  const [renameBusy, setRenameBusy] = useState(false);

  const client = useMemo(
    () => ideClient ?? new WorkspaceIdeClient({ baseUrl: baseUrl ?? "", token: readTransportAuthToken(transport, authToken) }),
    [authToken, baseUrl, ideClient, transport],
  );

  const syncAndGetToken = useCallback((): string => {
    const tok = readTransportAuthToken(transport, authToken) || client.getToken();
    if (tok && !ideClient) client.updateToken(tok);
    return tok;
  }, [authToken, client, ideClient, transport]);

  const refreshWorkspaceTree = useCallback(
    async (extraSubPaths: string[] = []): Promise<void> => {
      setTreeCache((current) => {
        const next: Record<string, MountTreeEntry[]> = {};
        for (const [k, v] of Object.entries(current)) {
          if (!k.startsWith("workspace|")) next[k] = v;
        }
        return next;
      });
      const openSubpaths = new Set<string>(["", ...collectOpenSubpathsForAlias(treeStateRef.current, "workspace")]);
      for (const sp of extraSubPaths) {
        const clean = sp.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
        if (clean) openSubpaths.add(clean);
      }
      await Promise.all(Array.from(openSubpaths).map((sp) => loadTree("workspace", sp)));
      notifyMountsChanged();
    },
    [loadTree, setTreeCache, treeStateRef],
  );

  const ensureWorkspaceExpanded = useCallback((): void => {
    if (treeStateRef.current.expandedRoots.workspace === true) return;
    const next = setResourceRootExpanded(treeStateRef.current, "workspace", true);
    treeStateRef.current = next;
    setTreeState(next);
    saveResourceDrawerTreeState(scopeKeyRef.current, next);
  }, [scopeKeyRef, setTreeState, treeStateRef]);

  const openContextMenu = useCallback((event: MouseEvent, target: ResourceContextTarget): void => {
    event.preventDefault();
    event.stopPropagation();
    setContextMenu({ x: event.clientX, y: event.clientY, target });
  }, []);

  const closeContextMenu = useCallback((): void => setContextMenu(null), []);

  const startNewFile = useCallback(
    (parentDir = ""): void => {
      setNewFileParentDir(parentDir.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""));
      setNewFileName("");
      setNewFileError(null);
      setNewFileOpen(true);
      setMkdirOpen(() => false);
      setAddOpen(() => false);
    },
    [setAddOpen, setMkdirOpen],
  );

  const startNewFolder = useCallback(
    (parentDir = ""): void => {
      const clean = parentDir.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
      setMkdirName(clean ? `${clean}/` : "");
      setMkdirError(null);
      setMkdirOpen(() => true);
      setNewFileOpen(false);
      setAddOpen(() => false);
    },
    [setAddOpen, setMkdirError, setMkdirName, setMkdirOpen],
  );

  const submitNewFile = useCallback(async (): Promise<void> => {
    if (newFileBusy) return;
    const joined = joinRelativeResourcePath(newFileParentDir, newFileName);
    const verdict = validateWorkspaceRelativeFileInput(joined);
    if (!verdict.ok) {
      setNewFileError(L(verdict.error, "Invalid file name"));
      return;
    }
    setNewFileBusy(true);
    setNewFileError(null);
    try {
      syncAndGetToken();
      const res = await client.createWorkspaceFile({ path: verdict.normalized, content: "" });
      const createdPath = res.path || verdict.normalized;
      const leafName = createdPath.split("/").pop() || createdPath;
      const parentDir = createdPath.includes("/") ? createdPath.slice(0, createdPath.lastIndexOf("/")) : "";
      setNewFileOpen(false);
      setNewFileName("");
      setNewFileParentDir("");
      ensureWorkspaceExpanded();
      await refreshWorkspaceTree(parentDir ? [parentDir] : []);
      notify(L(`已新建文件 ${createdPath}`, `Created file ${createdPath}`), "success");
      await openEntry(
        { name: leafName, relativePath: createdPath, kind: "file", uri: `mount://workspace/${createdPath}`, sizeBytes: 0 },
        "workspace",
      );
    } catch (err) {
      const msg =
        err instanceof WorkspaceIdeError && err.status === 409
          ? L("同名文件已存在", "A file with that name already exists")
          : L(`新建文件失败：${errorText(err)}`, `Failed to create file: ${errorText(err)}`);
      setNewFileError(msg);
      notify(msg, "error");
    } finally {
      setNewFileBusy(false);
    }
  }, [authToken, client, ensureWorkspaceExpanded, L, newFileBusy, newFileName, newFileParentDir, notify, openEntry, refreshWorkspaceTree, transport]);

  const startRename = useCallback((alias: string, entry: MountTreeEntry): void => {
    if (alias !== "workspace") return;
    setRenamingTarget({ alias, relativePath: entry.relativePath, name: entry.name, kind: entry.kind });
  }, []);

  const cancelRename = useCallback((): void => setRenamingTarget(null), []);

  const commitRename = useCallback(
    async (nextName: string): Promise<void> => {
      if (!renamingTarget || renameBusy) return;
      const verdict = validateSingleEntryName(nextName);
      if (!verdict.ok) {
        notify(L(verdict.error, "Invalid name"), "warn");
        setRenamingTarget(null);
        return;
      }
      const fromPath = renamingTarget.relativePath;
      const toPath = computeRenamedRelativePath(fromPath, verdict.name);
      if (toPath === fromPath) {
        setRenamingTarget(null);
        return;
      }
      setRenameBusy(true);
      try {
        syncAndGetToken();
        await client.renameWorkspaceFile({ fromPath, toPath });
        setRenamingTarget(null);
        await refreshWorkspaceTree();
        notify(L(`已重命名为 ${verdict.name}`, `Renamed to ${verdict.name}`), "success");
      } catch (err) {
        const msg =
          err instanceof WorkspaceIdeError && err.status === 409
            ? L(`重命名失败：目标 ${verdict.name} 已存在`, `Rename failed: ${verdict.name} already exists`)
            : L(`重命名失败：${errorText(err)}`, `Rename failed: ${errorText(err)}`);
        notify(msg, "error");
        setRenamingTarget(null);
      } finally {
        setRenameBusy(false);
      }
    },
    [authToken, client, L, notify, refreshWorkspaceTree, renameBusy, renamingTarget, transport],
  );

  const duplicateFile = useCallback(
    async (entry: MountTreeEntry): Promise<void> => {
      try {
        syncAndGetToken();
        const res = await client.duplicateWorkspaceFile({ path: entry.relativePath });
        await refreshWorkspaceTree();
        notify(L(`已创建副本 ${res.name || res.toPath}`, `Duplicated as ${res.name || res.toPath}`), "success");
      } catch (err) {
        notify(L(`创建副本失败：${errorText(err)}`, `Duplicate failed: ${errorText(err)}`), "error");
      }
    },
    [authToken, client, L, notify, refreshWorkspaceTree, transport],
  );

  const deleteEntry = useCallback(
    (entry: MountTreeEntry): void => {
      const isDir = entry.kind === "dir";
      askConfirm({
        title: isDir ? L("删除文件夹？", "Delete Folder?") : L("删除文件？", "Delete File?"),
        message: isDir
          ? L(`确认永久删除文件夹「${entry.name}」及其全部内容？此操作不可撤销。`, `Permanently delete folder "${entry.name}" and all its contents? This cannot be undone.`)
          : L(`确认永久删除文件「${entry.name}」？此操作不可撤销。`, `Permanently delete file "${entry.name}"? This cannot be undone.`),
        detail: entry.relativePath,
        confirmLabel: L("确认删除", "Delete"),
        tone: "danger",
        onConfirm: async () => {
          try {
            syncAndGetToken();
            await client.deleteWorkspaceFile({ path: entry.relativePath });
            await refreshWorkspaceTree();
            notify(L(`已删除 ${entry.name}`, `Deleted ${entry.name}`), "info");
          } catch (err) {
            notify(L(`删除失败：${errorText(err)}`, `Delete failed: ${errorText(err)}`), "error");
          }
        },
      });
    },
    [askConfirm, authToken, client, L, notify, refreshWorkspaceTree, transport],
  );

  const copyExternalToWorkspaceAndOpen = useCallback(
    async (alias: string, entry: MountTreeEntry): Promise<void> => {
      const tok = syncAndGetToken();
      try {
        const srcUrl = rawUrl(alias, entry.relativePath);
        let writtenPath = buildWorkspaceImportTargetPath(entry.name, 0);
        let sizeBytes = entry.sizeBytes ?? 0;
        if (srcUrl && typeof fetch === "function") {
          const resp = await fetch(srcUrl, tok ? { headers: { Authorization: `Bearer ${tok}` } } : undefined);
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const buf = await resp.arrayBuffer();
          sizeBytes = buf.byteLength;
          const mimeType = resp.headers.get("content-type") || entry.mimeType || "application/octet-stream";
          const putUrl = buildMountRawUrl(baseUrl ?? "", "workspace", writtenPath);
          const putResp = await fetch(putUrl, {
            method: "PUT",
            headers: { "Content-Type": mimeType, ...(tok ? { Authorization: `Bearer ${tok}` } : {}) },
            body: buf,
          });
          if (!putResp.ok) throw new Error(`PUT HTTP ${putResp.status}`);
        } else {
          const readRes = await transport.rpc<{ content?: string }>("mounts.read_text", { alias, relativePath: entry.relativePath });
          const text = readRes?.content ?? "";
          sizeBytes = text.length;
          await client.createWorkspaceFile({ path: writtenPath, content: text, overwrite: true });
        }
        ensureWorkspaceExpanded();
        await refreshWorkspaceTree(["imported"]);
        notify(L(`已复制到工作区 ${writtenPath}`, `Copied to workspace: ${writtenPath}`), "success");
        await openEntry(
          {
            name: writtenPath.split("/").pop() || entry.name,
            relativePath: writtenPath,
            kind: "file",
            uri: `mount://workspace/${writtenPath}`,
            sizeBytes,
            mediaKind: entry.mediaKind,
            mimeType: entry.mimeType,
          },
          "workspace",
        );
      } catch (err) {
        notify(L(`复制到工作区失败：${errorText(err)}`, `Copy to workspace failed: ${errorText(err)}`), "error");
      }
    },
    [authToken, baseUrl, client, ensureWorkspaceExpanded, L, notify, openEntry, rawUrl, refreshWorkspaceTree, transport],
  );

  const copyPath = useCallback(
    (alias: string, relativePath: string): void => {
      const text = alias === "workspace" ? relativePath : `@${alias}/${relativePath}`;
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(text).then(
          () => notify(L(`已复制路径：${text}`, `Copied path: ${text}`), "info"),
          () => notify(L(`路径：${text}`, `Path: ${text}`), "info"),
        );
      } else {
        notify(L(`路径：${text}`, `Path: ${text}`), "info");
      }
    },
    [L, notify],
  );

  const revealEntry = useCallback((mount: MountEntry, relativePath?: string): void => {
    if (!mount.path) return;
    if (!relativePath) {
      void revealLocalPath(mount.path);
      return;
    }
    const sep = mount.path.includes("\\") ? "\\" : "/";
    const cleanRoot = mount.path.replace(/[\\/]+$/, "");
    const cleanRel = relativePath.replace(/^[/\\]+/, "").replace(/[\\/]/g, sep);
    void revealLocalPath(`${cleanRoot}${sep}${cleanRel}`);
  }, []);

  return {
    contextMenu,
    openContextMenu,
    closeContextMenu,
    newFileOpen,
    setNewFileOpen,
    newFileParentDir,
    newFileName,
    setNewFileName,
    newFileError,
    setNewFileError,
    newFileBusy,
    startNewFile,
    startNewFolder,
    submitNewFile,
    renamingTarget,
    renameBusy,
    startRename,
    cancelRename,
    commitRename,
    duplicateFile,
    deleteEntry,
    copyExternalToWorkspaceAndOpen,
    copyPath,
    revealEntry,
  };
}

export type ResourceFileOpsApi = ReturnType<typeof useResourceFileOps>;
