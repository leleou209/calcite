/**
 * 资源引入器右键上下文菜单、内联新建文件表单与内联重命名输入框（Sprint v0.7.0 Track E1C）。
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { MountEntry, MountTreeEntry } from "../../types.ts";
import { UiIcon } from "../../components/icons.tsx";

export type ResourceContextTarget =
  | { kind: "root"; mount: MountEntry }
  | { kind: "dir"; alias: string; mount: MountEntry; entry: MountTreeEntry }
  | { kind: "file"; alias: string; mount: MountEntry; entry: MountTreeEntry };

export interface ResourceContextMenuState {
  x: number;
  y: number;
  target: ResourceContextTarget;
}

export interface ResourceRenameTarget {
  alias: string;
  relativePath: string;
  name: string;
  kind: "file" | "dir";
}

export interface ResourceContextActionItem {
  kind?: "item";
  key: string;
  testId: string;
  label: string;
  icon: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

export type ResourceContextEntry = ResourceContextActionItem | { kind: "separator"; key: string };

export interface ResourceContextMenuProps {
  menu: ResourceContextMenuState;
  L: (zh: string, en: string) => string;
  bridge: unknown;
  onClose: () => void;
  onNewFile: (parentDir: string) => void;
  onNewFolder: (parentDir: string) => void;
  onOpenEntry: (entry: MountTreeEntry, alias: string) => void;
  onStartRename: (alias: string, entry: MountTreeEntry) => void;
  onDuplicateFile: (entry: MountTreeEntry) => void;
  onCopyToWorkspace: (alias: string, entry: MountTreeEntry) => void;
  onCopyPath: (alias: string, relativePath: string) => void;
  onReveal: (mount: MountEntry, relativePath?: string) => void;
  onRefresh: (alias: string, subPath?: string) => void;
  onDeleteEntry: (entry: MountTreeEntry) => void;
  onToggleMountAccess: (mount: MountEntry) => void;
  onRemoveMount: (mount: MountEntry) => void;
  onSendToVault?: (alias: string, entry: MountTreeEntry) => void;
  onImportDiscrete?: () => void;
  onImportFromVault?: () => void;
  onPackageFolder?: (parentDir: string, initialPaths: string[]) => void;
}

export function ResourceContextMenu(p: ResourceContextMenuProps) {
  const { menu, L, onClose } = p;
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: menu.x, top: menu.y });

  useLayoutEffect(() => {
    const el = panelRef.current;
    const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
    const vh = typeof window !== "undefined" ? window.innerHeight : 800;
    const w = el?.offsetWidth ?? 216;
    const h = el?.offsetHeight ?? 240;
    const left = Math.max(8, Math.min(menu.x, vw - w - 8));
    const top = Math.max(8, Math.min(menu.y, vh - h - 8));
    setPos({ left, top });
  }, [menu.x, menu.y, menu.target]);

  useEffect(() => {
    const onPointerDown = (e: MouseEvent): void => {
      if (panelRef.current && panelRef.current.contains(e.target as Node)) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    const onWindowChange = (): void => onClose();
    window.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onWindowChange);
    return () => {
      window.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onWindowChange);
    };
  }, [onClose]);

  const items: ResourceContextEntry[] = [];
  const t = menu.target;
  const canReveal = Boolean(p.bridge) && Boolean(t.mount.path);

  if (t.kind === "root") {
    const isWs = t.mount.alias === "workspace";
    if (isWs) {
      items.push(
        { key: "new-file", testId: "res-ctx-new-file", label: L("新建文件…", "New File…"), icon: <UiIcon name="file-text" size={12} />, onSelect: () => p.onNewFile("") },
        { key: "new-folder", testId: "res-ctx-new-folder", label: L("新建文件夹…", "New Folder…"), icon: <UiIcon name="folder" size={12} />, onSelect: () => p.onNewFolder("") },
        ...(p.onImportDiscrete
          ? [{ key: "import-discrete", testId: "res-ctx-import-discrete", label: L("导入离散文件…", "Import Discrete Files…"), icon: <UiIcon name="upload" size={12} />, onSelect: () => p.onImportDiscrete?.() }]
          : []),
        ...(p.onImportFromVault
          ? [{ key: "import-vault", testId: "res-ctx-import-vault", label: L("从知识库平铺导入…", "Import from Vault (Flat)…"), icon: <UiIcon name="archive" size={12} />, onSelect: () => p.onImportFromVault?.() }]
          : []),
        { kind: "separator", key: "sep-ws-1" },
        { key: "reveal", testId: "res-ctx-reveal", label: L("在资源管理器中打开", "Reveal in File Explorer"), icon: <UiIcon name="external-link" size={12} />, disabled: !canReveal, onSelect: () => p.onReveal(t.mount) },
        { key: "refresh", testId: "res-ctx-refresh", label: L("刷新目录", "Refresh Folder"), icon: <UiIcon name="refresh" size={12} />, onSelect: () => p.onRefresh("workspace", "") },
      );
    } else {
      items.push(
        {
          key: "access",
          testId: "res-ctx-toggle-access",
          label: t.mount.access === "readonly" ? L("切换为可写 (RW)", "Switch to Read/Write (RW)") : L("切换为只读 (RO)", "Switch to Read-only (RO)"),
          icon: <UiIcon name="lock" size={12} />,
          onSelect: () => p.onToggleMountAccess(t.mount),
        },
        { key: "refresh", testId: "res-ctx-refresh", label: L("刷新目录", "Refresh Folder"), icon: <UiIcon name="refresh" size={12} />, onSelect: () => p.onRefresh(t.mount.alias, "") },
        { key: "reveal", testId: "res-ctx-reveal", label: L("在资源管理器中打开", "Reveal in File Explorer"), icon: <UiIcon name="external-link" size={12} />, disabled: !canReveal, onSelect: () => p.onReveal(t.mount) },
        { kind: "separator", key: "sep-ext-1" },
        { key: "remove", testId: "res-ctx-remove-mount", label: L("从列表移除", "Remove from List"), icon: <UiIcon name="trash" size={12} />, danger: true, onSelect: () => p.onRemoveMount(t.mount) },
      );
    }
  } else if (t.kind === "dir") {
    const isWs = t.alias === "workspace";
    if (isWs) {
      items.push(
        { key: "new-file", testId: "res-ctx-new-file", label: L("新建文件…", "New File…"), icon: <UiIcon name="file-text" size={12} />, onSelect: () => p.onNewFile(t.entry.relativePath) },
        { key: "new-folder", testId: "res-ctx-new-folder", label: L("新建子文件夹…", "New Subfolder…"), icon: <UiIcon name="folder" size={12} />, onSelect: () => p.onNewFolder(t.entry.relativePath) },
        ...(p.onPackageFolder
          ? [{ key: "package-dir", testId: "res-ctx-package-folder", label: L("封包目录内离散文件…", "Package Discrete Files…"), icon: <UiIcon name="layers" size={12} />, onSelect: () => p.onPackageFolder?.(t.entry.relativePath, []) }]
          : []),
        { kind: "separator", key: "sep-dir-1" },
        { key: "rename", testId: "res-ctx-rename", label: L("重命名", "Rename"), icon: <UiIcon name="edit" size={12} />, onSelect: () => p.onStartRename(t.alias, t.entry) },
        { key: "copy-path", testId: "res-ctx-copy-path", label: L("复制相对路径", "Copy Relative Path"), icon: <UiIcon name="copy" size={12} />, onSelect: () => p.onCopyPath(t.alias, t.entry.relativePath) },
        { key: "refresh", testId: "res-ctx-refresh", label: L("刷新目录", "Refresh Folder"), icon: <UiIcon name="refresh" size={12} />, onSelect: () => p.onRefresh(t.alias, t.entry.relativePath) },
        { kind: "separator", key: "sep-dir-2" },
        { key: "delete", testId: "res-ctx-delete", label: L("删除文件夹", "Delete Folder"), icon: <UiIcon name="trash" size={12} />, danger: true, onSelect: () => p.onDeleteEntry(t.entry) },
      );
    } else {
      items.push(
        { key: "open", testId: "res-ctx-open", label: L("展开 / 打开目录", "Open Folder"), icon: <UiIcon name="folder-open" size={12} />, onSelect: () => p.onOpenEntry(t.entry, t.alias) },
        { key: "copy-path", testId: "res-ctx-copy-path", label: L("复制路径", "Copy Path"), icon: <UiIcon name="copy" size={12} />, onSelect: () => p.onCopyPath(t.alias, t.entry.relativePath) },
        { key: "refresh", testId: "res-ctx-refresh", label: L("刷新目录", "Refresh Folder"), icon: <UiIcon name="refresh" size={12} />, onSelect: () => p.onRefresh(t.alias, t.entry.relativePath) },
      );
    }
  } else {
    const isWs = t.alias === "workspace";
    const fileParentDir = t.entry.relativePath.includes("/")
      ? t.entry.relativePath.slice(0, t.entry.relativePath.lastIndexOf("/"))
      : "";
    items.push({ key: "open", testId: "res-ctx-open", label: L("打开文件", "Open File"), icon: <UiIcon name="eye" size={12} />, onSelect: () => p.onOpenEntry(t.entry, t.alias) });
    if (p.onSendToVault) {
      items.push({
        key: "send-to-vault",
        testId: "res-ctx-send-to-vault",
        label: L("收入知识库…", "Save to Knowledge Vault…"),
        icon: <UiIcon name="archive" size={12} />,
        onSelect: () => p.onSendToVault?.(t.alias, t.entry),
      });
    }
    if (isWs) {
      items.push(
        ...(p.onPackageFolder
          ? [{ key: "package-file", testId: "res-ctx-package-folder", label: L("封包为文件夹…", "Package into Folder…"), icon: <UiIcon name="layers" size={12} />, onSelect: () => p.onPackageFolder?.(fileParentDir || "imported", [t.entry.relativePath]) }]
          : []),
        { key: "rename", testId: "res-ctx-rename", label: L("重命名（含扩展名）", "Rename (incl. extension)"), icon: <UiIcon name="edit" size={12} />, onSelect: () => p.onStartRename(t.alias, t.entry) },
        { key: "duplicate", testId: "res-ctx-duplicate", label: L("创建副本", "Duplicate"), icon: <UiIcon name="copy" size={12} />, onSelect: () => p.onDuplicateFile(t.entry) },
        { kind: "separator", key: "sep-file-1" },
        { key: "copy-path", testId: "res-ctx-copy-path", label: L("复制相对路径", "Copy Relative Path"), icon: <UiIcon name="link" size={12} />, onSelect: () => p.onCopyPath(t.alias, t.entry.relativePath) },
        { key: "reveal", testId: "res-ctx-reveal", label: L("在资源管理器中定位", "Reveal in File Explorer"), icon: <UiIcon name="external-link" size={12} />, disabled: !canReveal, onSelect: () => p.onReveal(t.mount, t.entry.relativePath) },
        { kind: "separator", key: "sep-file-2" },
        { key: "delete", testId: "res-ctx-delete", label: L("删除文件", "Delete File"), icon: <UiIcon name="trash" size={12} />, danger: true, onSelect: () => p.onDeleteEntry(t.entry) },
      );
    } else {
      items.push(
        { key: "copy-ws", testId: "res-ctx-copy-to-ws", label: L("复制到工作区并打开", "Copy to Workspace & Open"), icon: <UiIcon name="download" size={12} />, onSelect: () => p.onCopyToWorkspace(t.alias, t.entry) },
        { key: "copy-path", testId: "res-ctx-copy-path", label: L("复制路径", "Copy Path"), icon: <UiIcon name="link" size={12} />, onSelect: () => p.onCopyPath(t.alias, t.entry.relativePath) },
      );
    }
  }

  const menuNode = (
    <div
      ref={panelRef}
      className="resource-context-menu"
      role="menu"
      data-testid="resource-context-menu"
      style={{ left: pos.left, top: pos.top }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {items.map((item) =>
        item.kind === "separator" ? (
          <div key={item.key} className="resource-context-sep" role="separator" />
        ) : (
          <button
            key={item.key}
            type="button"
            role="menuitem"
            className={`resource-context-item${item.danger ? " danger" : ""}`}
            data-testid={item.testId}
            disabled={item.disabled}
            onClick={() => {
              onClose();
              item.onSelect();
            }}
          >
            <span className="resource-context-icon" aria-hidden="true">{item.icon}</span>
            <span>{item.label}</span>
          </button>
        ),
      )}
    </div>
  );

  return typeof document !== "undefined" ? createPortal(menuNode, document.body) : menuNode;
}

export function ResourceNewFileForm({
  L,
  parentDir,
  fileName,
  setFileName,
  error,
  setError,
  busy,
  onSubmit,
  onCancel,
}: {
  L: (zh: string, en: string) => string;
  parentDir: string;
  fileName: string;
  setFileName: (value: string) => void;
  error: string | null;
  setError: (err: string | null) => void;
  busy: boolean;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  return (
    <section className="resource-add-form resource-inline-form" data-testid="resource-newfile-form">
      {parentDir && (
        <div className="resource-inline-prefix mono" title={parentDir}>
          {L("目录：", "Dir: ")}
          <span>{parentDir}/</span>
        </div>
      )}
      <div style={{ display: "flex", gap: 5, alignItems: "center" }}>
        <input
          data-testid="resource-newfile-input"
          autoFocus
          value={fileName}
          placeholder={L("例如 notes.md 或 src/helper.ts", "e.g. notes.md or src/helper.ts")}
          onChange={(e) => {
            setFileName(e.target.value);
            if (error) setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              onCancel();
            } else if (e.key === "Enter") {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              e.preventDefault();
              onSubmit();
            }
          }}
          style={{ flex: 1, minWidth: 0 }}
        />
        <button type="button" className="btn small primary" data-testid="resource-newfile-submit" disabled={busy} onClick={onSubmit}>
          {busy ? L("创建中…", "Creating…") : L("新建", "Create")}
        </button>
      </div>
      {error && (
        <div className="resource-error" data-testid="resource-newfile-error" role="alert" style={{ margin: "4px 0 0" }}>
          {error}
        </div>
      )}
    </section>
  );
}

export function ResourceRenameInline({
  target,
  busy,
  onCommit,
  onCancel,
}: {
  target: ResourceRenameTarget;
  busy: boolean;
  onCommit: (nextName: string) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(target.name);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const settledRef = useRef(false);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    const dotIdx = target.kind === "file" ? target.name.lastIndexOf(".") : -1;
    if (dotIdx > 0) {
      el.setSelectionRange(0, dotIdx);
    } else {
      el.select();
    }
  }, [target.kind, target.name]);

  const commit = (): void => {
    if (settledRef.current) return;
    settledRef.current = true;
    const trimmed = draft.trim();
    if (!trimmed || trimmed === target.name) {
      onCancel();
      return;
    }
    onCommit(trimmed);
  };

  return (
    <input
      ref={inputRef}
      type="text"
      className="resource-rename-input"
      data-testid="resource-rename-input"
      value={draft}
      disabled={busy}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => commit()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape") {
          settledRef.current = true;
          e.preventDefault();
          onCancel();
        } else if (e.key === "Enter") {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          e.preventDefault();
          commit();
        }
      }}
    />
  );
}
