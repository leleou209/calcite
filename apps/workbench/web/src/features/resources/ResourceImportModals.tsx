/**
 * 资源栏三大引入与整理弹窗：
 * 1. ResourceDiscreteImportModal —— 离散单文件/多文件导入（支持桌面多选、浏览器上传、拖放、手输路径，可选直接平铺或封装为文件夹）；
 * 2. ResourceVaultFlatImportModal —— 从知识库批量导入资源至独立平铺目录 `knowledge-imports/`；
 * 3. ResourcePackageFolderModal —— 将散落离散文件一键封包整理为独立文件夹（移动收纳 / 复制封包）。
 */
import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { createPortal } from "react-dom";
import type { DaemonTransport } from "../../api/transport.ts";
import type { MountTreeEntry } from "../../types.ts";
import { UiIcon } from "../../components/icons.tsx";
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import { getDroppedFilePath, pickLocalFiles } from "../../lib/desktop-bridge.ts";
import type { VaultCabinetView } from "../../components/vault-catalog.ts";
import type { VaultFileMetaView, VaultTreeView } from "../knowledge/vault/vault-types.ts";
import {
  DISCRETE_IMPORT_DIR,
  VAULT_FLAT_IMPORT_DIR,
  fileListToInlinePayload,
  importDiscreteFilesToWorkspace,
  importVaultDocsFlatToResources,
  packageDiscreteFilesToFolder,
  type ImportDiscreteFilesResponse,
  type PackageDiscreteFilesResponse,
} from "./resource-vault-bridge.ts";

interface PickedDiscreteItem {
  id: string;
  name: string;
  sourcePath?: string;
  file?: File;
}

export interface ResourceDiscreteImportModalProps {
  transport: DaemonTransport;
  baseUrl?: string;
  authToken?: string;
  bridge: unknown;
  L: (zh: string, en: string) => string;
  onClose: () => void;
  onImported: (res: ImportDiscreteFilesResponse) => void;
}

export function ResourceDiscreteImportModal(p: ResourceDiscreteImportModalProps) {
  const { L, onClose } = p;
  const [items, setItems] = useState<PickedDiscreteItem[]>([]);
  const [manualPath, setManualPath] = useState("");
  const [mode, setMode] = useState<"flat" | "package">("flat");
  const [packageName, setPackageName] = useState("");
  const [overwrite, setOverwrite] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const appendLocalPaths = (paths: readonly string[]): void => {
    setItems((cur) => {
      const seen = new Set(cur.map((i) => i.sourcePath).filter(Boolean));
      const next = [...cur];
      for (const raw of paths) {
        const clean = raw.trim();
        if (!clean || seen.has(clean)) continue;
        seen.add(clean);
        const name = clean.split(/[\\/]/).pop() || clean;
        next.push({ id: `path:${clean}`, name, sourcePath: clean });
      }
      return next;
    });
    setError(null);
  };

  const appendBrowserFiles = (fileList: FileList | File[]): void => {
    const arr = Array.from(fileList);
    if (arr.length === 0) return;
    setItems((cur) => {
      const next = [...cur];
      for (const f of arr) {
        const nativePath = getDroppedFilePath(f);
        if (nativePath) {
          if (next.some((it) => it.sourcePath === nativePath)) continue;
          next.push({ id: `path:${nativePath}`, name: f.name || nativePath.split(/[\\/]/).pop() || "file", sourcePath: nativePath });
        } else {
          const id = `file:${f.name}:${f.size}:${f.lastModified}`;
          if (next.some((it) => it.id === id)) continue;
          next.push({ id, name: f.name || "imported-file", file: f });
        }
      }
      return next;
    });
    setError(null);
  };

  const handleBrowseFiles = async (): Promise<void> => {
    if (p.bridge) {
      const picked = await pickLocalFiles({ title: L("选择要导入的离散文件（支持多选）", "Select Discrete Files to Import") });
      if (picked && picked.length > 0) {
        appendLocalPaths(picked);
        return;
      }
      if (picked !== null) return;
    }
    fileInputRef.current?.click();
  };

  const handleAddManualPath = (): void => {
    const clean = manualPath.trim().replace(/^['"]|['"]$/g, "");
    if (!clean) return;
    appendLocalPaths([clean]);
    setManualPath("");
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    setDragOver(false);
    if (event.dataTransfer?.files && event.dataTransfer.files.length > 0) {
      appendBrowserFiles(event.dataTransfer.files);
    }
  };

  const handleSubmit = async (): Promise<void> => {
    if (busy) return;
    if (items.length === 0) {
      setError(L("请先选择或拖入至少 1 个离散文件", "Pick or drop at least 1 file"));
      return;
    }
    if (mode === "package" && !packageName.trim()) {
      setError(L("封包导入必须填写封包文件夹名称", "Enter a package folder name"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const sourcePaths = items.map((i) => i.sourcePath).filter((v): v is string => Boolean(v));
      const browserFiles = items.map((i) => i.file).filter((v): v is File => Boolean(v));
      const inlineFiles = browserFiles.length > 0 ? await fileListToInlinePayload(browserFiles) : [];
      const res = await importDiscreteFilesToWorkspace(
        { transport: p.transport, baseUrl: p.baseUrl, token: p.authToken },
        {
          sourcePaths,
          files: inlineFiles,
          targetDir: DISCRETE_IMPORT_DIR,
          ...(mode === "package" ? { packageName: packageName.trim() } : {}),
          overwrite,
        },
      );
      p.onImported(res);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const targetPreview =
    mode === "package"
      ? `${DISCRETE_IMPORT_DIR}/${packageName.trim() || "<封包名>"}/`
      : `${DISCRETE_IMPORT_DIR}/`;

  const node = (
    <div className="res-bridge-modal-backdrop" data-testid="resource-discrete-import-modal" role="dialog" aria-modal="true" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="res-bridge-modal-card">
        <header className="res-bridge-modal-head">
          <div className="res-bridge-modal-title">
            <UiIcon name="upload" size={14} />
            <strong>{L("导入离散文件（单文件 / 多选封包）", "Import Discrete Files")}</strong>
          </div>
          <button type="button" className="icon-btn lite" aria-label={L("关闭", "Close")} onClick={onClose}>
            <UiIcon name="close" size={13} />
          </button>
        </header>

        <div className="res-bridge-modal-body">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            style={{ display: "none" }}
            data-testid="discrete-file-native-input"
            onChange={(e) => {
              if (e.target.files) appendBrowserFiles(e.target.files);
              e.target.value = "";
            }}
          />

          <div
            className={`res-bridge-dropzone${dragOver ? " is-over" : ""}`}
            data-testid="discrete-file-dropzone"
            onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
            onDragLeave={() => setDragOver(false)}
            onDrop={handleDrop}
          >
            <UiIcon name="file-text" size={18} />
            <div className="res-bridge-dropzone-text">
              <strong>{L("拖入单个或多个本地文件，或点击下方按钮挑选", "Drop one or more local files here, or pick below")}</strong>
              <span>{L("无需挂载整个父目录，支持图片 / PDF / Word / Markdown / 音频 / 视频 / 代码等任意单文件", "No need to mount the whole parent folder — supports any standalone files")}</span>
            </div>
            <button
              type="button"
              className="btn small primary"
              data-testid="discrete-pick-files-btn"
              onClick={() => void handleBrowseFiles()}
            >
              <UiIcon name="folder-open" size={12} /> {L("选择本地文件…", "Pick Files…")}
            </button>
          </div>

          <div className="res-bridge-inline-add">
            <input
              type="text"
              className="mono"
              data-testid="discrete-manual-path-input"
              value={manualPath}
              placeholder={L("也可粘贴本机绝对文件路径后按回车添加…", "Or paste a local file path and press Enter…")}
              onChange={(e) => setManualPath(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  handleAddManualPath();
                }
              }}
            />
            <button type="button" className="btn small" data-testid="discrete-add-path-btn" onClick={handleAddManualPath}>
              {L("添加", "Add")}
            </button>
          </div>

          {items.length > 0 && (
            <div className="res-bridge-picked-list" data-testid="discrete-picked-list">
              <div className="res-bridge-list-head">
                <span>{L(`已选 ${items.length} 个离散文件`, `${items.length} file(s) selected`)}</span>
                <button type="button" className="btn tiny" onClick={() => setItems([])}>
                  {L("清空", "Clear")}
                </button>
              </div>
              <div className="res-bridge-list-scroll">
                {items.map((it) => (
                  <div key={it.id} className="res-bridge-picked-row">
                    <UiIcon name="file-text" size={11} />
                    <span className="res-bridge-picked-name" title={it.sourcePath || it.name}>{it.name}</span>
                    <button
                      type="button"
                      className="icon-btn lite"
                      aria-label={L("移除", "Remove")}
                      onClick={() => setItems((cur) => cur.filter((x) => x.id !== it.id))}
                    >
                      <UiIcon name="close" size={10} />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="res-bridge-seg-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "flat"}
              className={`res-bridge-seg-tab${mode === "flat" ? " active" : ""}`}
              data-testid="discrete-mode-flat"
              onClick={() => setMode("flat")}
            >
              {L("平铺到离散资源区 (imported/)", "Flat into imported/")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "package"}
              className={`res-bridge-seg-tab${mode === "package" ? " active" : ""}`}
              data-testid="discrete-mode-package"
              onClick={() => setMode("package")}
            >
              {L("直接封包为独立文件夹", "Package as Folder")}
            </button>
          </div>

          {mode === "package" && (
            <label className="res-bridge-field">
              <span>{L("封包文件夹名称", "Package Folder Name")}</span>
              <input
                type="text"
                data-testid="discrete-package-name-input"
                value={packageName}
                placeholder={L("例如：角色参考包 或 需求素材集", "e.g. character-refs")}
                onChange={(e) => setPackageName(e.target.value)}
              />
            </label>
          )}

          <label className="res-bridge-checkbox-row">
            <input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} />
            <span>{L("覆盖同名文件（取消勾选则自动追加 -2 / -3 后缀）", "Overwrite same-name files (unchecked auto-renames)")}</span>
          </label>

          <div className="res-bridge-preview mono">
            {L("落盘目录：", "Destination: ")}
            <strong>@workspace/{targetPreview}</strong>
          </div>

          {error && <div className="resource-error" role="alert" data-testid="discrete-import-error">{error}</div>}
        </div>

        <footer className="res-bridge-modal-foot">
          <button type="button" className="btn small" onClick={onClose}>{L("取消", "Cancel")}</button>
          <button
            type="button"
            className="btn small primary"
            data-testid="discrete-import-submit"
            disabled={busy || items.length === 0}
            onClick={() => void handleSubmit()}
          >
            {busy ? L("导入中…", "Importing…") : L(`导入 ${items.length} 个文件`, `Import ${items.length} File(s)`)}
          </button>
        </footer>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(node, document.body) : node;
}

export interface ResourceVaultFlatImportModalProps {
  transport: DaemonTransport;
  baseUrl?: string;
  authToken?: string;
  L: (zh: string, en: string) => string;
  onClose: () => void;
  onImported: (res: ImportDiscreteFilesResponse) => void;
}

export function ResourceVaultFlatImportModal(p: ResourceVaultFlatImportModalProps) {
  const { L, onClose, transport } = p;
  const [loading, setLoading] = useState(true);
  const [files, setFiles] = useState<VaultFileMetaView[]>([]);
  const [cabinets, setCabinets] = useState<VaultCabinetView[]>([]);
  const [cabinetFilter, setCabinetFilter] = useState<string>("__all__");
  const [query, setQuery] = useState("");
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set());
  const [overwrite, setOverwrite] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    void transport
      .rpc<VaultTreeView>("vault.tree", {})
      .then((res) => {
        if (!alive) return;
        setFiles(Array.isArray(res?.files) ? res.files : []);
        setCabinets(Array.isArray(res?.cabinets) ? res.cabinets : []);
      })
      .catch((err) => {
        if (alive) setError(L(`读取知识库失败：${String(err)}`, `Failed to load Vault: ${String(err)}`));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => { alive = false; };
  }, [L, transport]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const filteredFiles = useMemo(() => {
    const q = query.trim().toLowerCase();
    return files.filter((f) => {
      if (cabinetFilter !== "__all__") {
        if (cabinetFilter === "__root__") {
          if (f.folder) return false;
        } else if (f.folder !== cabinetFilter && !f.folder.startsWith(`${cabinetFilter}/`)) {
          return false;
        }
      }
      if (!q) return true;
      return (
        f.title.toLowerCase().includes(q) ||
        f.path.toLowerCase().includes(q) ||
        f.name.toLowerCase().includes(q)
      );
    });
  }, [cabinetFilter, files, query]);

  const filterOptions = useMemo(() => {
    const opts = [{ value: "__all__", label: L("全部书柜与目录", "All Cabinets & Folders") }];
    for (const cb of cabinets) {
      opts.push({ value: cb.folder, label: `${L("[书柜]", "[Cabinet]")} ${cb.title || cb.folder}` });
    }
    opts.push({ value: "__root__", label: L("未归档根目录", "Vault Root") });
    return opts;
  }, [cabinets, L]);

  const togglePath = (path: string): void => {
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const handleSubmit = async (): Promise<void> => {
    if (busy || selectedPaths.size === 0) return;
    setBusy(true);
    setError(null);
    try {
      const res = await importVaultDocsFlatToResources(
        { transport, baseUrl: p.baseUrl, token: p.authToken },
        Array.from(selectedPaths),
        { overwrite, targetDir: VAULT_FLAT_IMPORT_DIR },
      );
      p.onImported(res);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const node = (
    <div className="res-bridge-modal-backdrop" data-testid="resource-vault-import-modal" role="dialog" aria-modal="true" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="res-bridge-modal-card">
        <header className="res-bridge-modal-head">
          <div className="res-bridge-modal-title">
            <UiIcon name="download" size={14} />
            <strong>{L("从知识库导入到资源栏（平铺文件夹）", "Import from Knowledge Vault (Flat)")}</strong>
          </div>
          <button type="button" className="icon-btn lite" aria-label={L("关闭", "Close")} onClick={onClose}>
            <UiIcon name="close" size={13} />
          </button>
        </header>

        <div className="res-bridge-modal-body">
          <div className="res-bridge-hint-banner">
            <UiIcon name="folder" size={12} />
            <span>
              {L(
                `所有从知识库选中的文档都将统一平铺落盘到独立目录 @workspace/${VAULT_FLAT_IMPORT_DIR}/（不嵌套多层子目录）。`,
                `All selected Vault docs are imported flat into @workspace/${VAULT_FLAT_IMPORT_DIR}/ without nested subfolders.`,
              )}
            </span>
          </div>

          <div className="res-bridge-grid-2">
            <input
              type="text"
              data-testid="vault-import-search"
              value={query}
              placeholder={L("搜索知识库文档标题或路径…", "Search Vault docs…")}
              onChange={(e) => setQuery(e.target.value)}
            />
            <CalciteSelect
              value={cabinetFilter}
              onValueChange={setCabinetFilter}
              options={filterOptions}
              ariaLabel={L("按书柜筛选", "Filter by cabinet")}
              compact
            />
          </div>

          <div className="res-bridge-picked-list" data-testid="vault-import-list">
            <div className="res-bridge-list-head">
              <span>{L(`共 ${filteredFiles.length} 篇 · 已选 ${selectedPaths.size} 篇`, `${filteredFiles.length} docs · ${selectedPaths.size} selected`)}</span>
              <div style={{ display: "flex", gap: 6 }}>
                <button
                  type="button"
                  className="btn tiny"
                  onClick={() => setSelectedPaths(new Set(filteredFiles.map((f) => f.path)))}
                >
                  {L("全选", "All")}
                </button>
                <button type="button" className="btn tiny" onClick={() => setSelectedPaths(new Set())}>
                  {L("清空", "None")}
                </button>
              </div>
            </div>
            <div className="res-bridge-list-scroll is-tall">
              {loading ? (
                <div className="res-bridge-loading">{L("正在扫描知识库…", "Scanning Vault…")}</div>
              ) : filteredFiles.length === 0 ? (
                <div className="res-bridge-loading">{L("当前条件下暂无可导入的知识库文档", "No matching Vault documents")}</div>
              ) : (
                filteredFiles.map((file) => {
                  const checked = selectedPaths.has(file.path);
                  return (
                    <label key={file.path} className={`res-bridge-check-row${checked ? " is-checked" : ""}`} data-testid={`vault-import-row-${file.path}`}>
                      <input type="checkbox" checked={checked} onChange={() => togglePath(file.path)} />
                      <span className={`vault-fmt-badge is-${file.format}`}>{file.format.toUpperCase()}</span>
                      <span className="res-bridge-picked-name">
                        <strong>{file.title || file.name}</strong>
                        <small className="mono">{file.path}</small>
                      </span>
                    </label>
                  );
                })
              )}
            </div>
          </div>

          <label className="res-bridge-checkbox-row">
            <input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} />
            <span>{L("覆盖同名文件（默认保留并自动追加 -2 后缀）", "Overwrite existing same-name files")}</span>
          </label>

          {error && <div className="resource-error" role="alert">{error}</div>}
        </div>

        <footer className="res-bridge-modal-foot">
          <button type="button" className="btn small" onClick={onClose}>{L("取消", "Cancel")}</button>
          <button
            type="button"
            className="btn small primary"
            data-testid="vault-import-submit"
            disabled={busy || selectedPaths.size === 0}
            onClick={() => void handleSubmit()}
          >
            {busy ? L("正在平铺导入…", "Importing…") : L(`平铺导入 ${selectedPaths.size} 篇`, `Import ${selectedPaths.size} Flat`)}
          </button>
        </footer>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(node, document.body) : node;
}

export interface ResourcePackageFolderModalProps {
  transport: DaemonTransport;
  baseUrl?: string;
  authToken?: string;
  initialSelectedPaths: string[];
  candidateEntries: MountTreeEntry[];
  parentDir: string;
  L: (zh: string, en: string) => string;
  onClose: () => void;
  onPackaged: (res: PackageDiscreteFilesResponse) => void;
}

export function ResourcePackageFolderModal(p: ResourcePackageFolderModalProps) {
  const { L, onClose } = p;
  const fileCandidates = useMemo(
    () => p.candidateEntries.filter((e) => e.kind === "file"),
    [p.candidateEntries],
  );
  const [selected, setSelected] = useState<Set<string>>(() => {
    if (p.initialSelectedPaths.length > 0) return new Set(p.initialSelectedPaths);
    return new Set(fileCandidates.map((f) => f.relativePath));
  });
  const [packageName, setPackageName] = useState("");
  const [mode, setMode] = useState<"move" | "copy">("move");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const toggle = (relPath: string): void => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(relPath)) next.delete(relPath);
      else next.add(relPath);
      return next;
    });
  };

  const handleSubmit = async (): Promise<void> => {
    if (busy) return;
    if (selected.size === 0) {
      setError(L("请至少勾选 1 个离散文件", "Select at least 1 file to package"));
      return;
    }
    if (!packageName.trim()) {
      setError(L("请填写封包文件夹名称", "Enter a package folder name"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await packageDiscreteFilesToFolder(
        { transport: p.transport, baseUrl: p.baseUrl, token: p.authToken },
        {
          paths: Array.from(selected),
          packageName: packageName.trim(),
          targetParentDir: p.parentDir || DISCRETE_IMPORT_DIR,
          mode,
        },
      );
      p.onPackaged(res);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const cleanParent = (p.parentDir || DISCRETE_IMPORT_DIR).replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const node = (
    <div className="res-bridge-modal-backdrop" data-testid="resource-package-folder-modal" role="dialog" aria-modal="true" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="res-bridge-modal-card">
        <header className="res-bridge-modal-head">
          <div className="res-bridge-modal-title">
            <UiIcon name="folder" size={14} />
            <strong>{L("离散资源文件夹封包", "Package Discrete Files into Folder")}</strong>
          </div>
          <button type="button" className="icon-btn lite" aria-label={L("关闭", "Close")} onClick={onClose}>
            <UiIcon name="close" size={13} />
          </button>
        </header>

        <div className="res-bridge-modal-body">
          <label className="res-bridge-field">
            <span>{L("封包文件夹名称", "Package Folder Name")}</span>
            <input
              type="text"
              autoFocus
              data-testid="package-folder-name-input"
              value={packageName}
              placeholder={L("例如：场景素材包 / 参考文档封包", "e.g. scene-assets-pack")}
              onChange={(e) => setPackageName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  void handleSubmit();
                }
              }}
            />
          </label>

          <div className="res-bridge-seg-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "move"}
              className={`res-bridge-seg-tab${mode === "move" ? " active" : ""}`}
              onClick={() => setMode("move")}
            >
              {L("移动收纳（推荐）", "Move into Package")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "copy"}
              className={`res-bridge-seg-tab${mode === "copy" ? " active" : ""}`}
              onClick={() => setMode("copy")}
            >
              {L("复制封包（保留原文件）", "Copy into Package")}
            </button>
          </div>

          <div className="res-bridge-picked-list">
            <div className="res-bridge-list-head">
              <span>{L(`选择待封包离散文件（已选 ${selected.size}）`, `Select files to package (${selected.size} selected)`)}</span>
              <div style={{ display: "flex", gap: 6 }}>
                <button type="button" className="btn tiny" onClick={() => setSelected(new Set(fileCandidates.map((f) => f.relativePath)))}>
                  {L("全选", "All")}
                </button>
                <button type="button" className="btn tiny" onClick={() => setSelected(new Set())}>
                  {L("清空", "None")}
                </button>
              </div>
            </div>
            <div className="res-bridge-list-scroll">
              {fileCandidates.map((f) => {
                const checked = selected.has(f.relativePath);
                return (
                  <label key={f.relativePath} className={`res-bridge-check-row${checked ? " is-checked" : ""}`}>
                    <input type="checkbox" checked={checked} onChange={() => toggle(f.relativePath)} />
                    <span className="res-bridge-picked-name">
                      <strong>{f.name}</strong>
                      <small className="mono">{f.relativePath}</small>
                    </span>
                  </label>
                );
              })}
            </div>
          </div>

          <div className="res-bridge-preview mono">
            {L("封包位置：", "Package Path: ")}
            <strong>@workspace/{cleanParent}/{packageName.trim() || "<封包名>"}/</strong>
          </div>

          {error && <div className="resource-error" role="alert">{error}</div>}
        </div>

        <footer className="res-bridge-modal-foot">
          <button type="button" className="btn small" onClick={onClose}>{L("取消", "Cancel")}</button>
          <button
            type="button"
            className="btn small primary"
            data-testid="package-folder-submit"
            disabled={busy || selected.size === 0 || !packageName.trim()}
            onClick={() => void handleSubmit()}
          >
            {busy ? L("封包中…", "Packaging…") : L(`封包 ${selected.size} 个文件`, `Package ${selected.size} File(s)`)}
          </button>
        </footer>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(node, document.body) : node;
}
