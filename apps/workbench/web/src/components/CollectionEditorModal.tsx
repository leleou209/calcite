/**
 * 独立集合编辑器：网格/列表、多选删除、拖拽排序、单项预览、目录同步、拖入/拖出。
 * 只编辑节点 collection 配置，不复制文件。
 */
import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import type { DaemonTransport } from "../api/transport.ts";
import type {
  CollectionConfig,
  MediaAttachment,
  MediaAttachmentKind,
  MountTreeEntry,
} from "../types.ts";
import { AttachmentIcon, UiIcon } from "./icons.tsx";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import { parseMountDragItem, MOUNT_DRAG_MIME } from "../lib/desktop-bridge.ts";
import {
  collectionAcceptHint,
  collectionPreviewFamily,
  computeCollectionManifestHash,
  isDocumentLike,
  mergeCollectionItems,
} from "../lib/collection-logic.ts";
import { parseMountUri, resolveMediaUrl } from "../lib/media-url.ts";

export interface CollectionEditorModalProps {
  open: boolean;
  nodeUid: string;
  nodeLabel: string;
  collection: CollectionConfig;
  transport: DaemonTransport;
  baseUrl?: string;
  mediaTicket?: string;
  onClose: () => void;
  onSave: (collection: CollectionConfig) => Promise<boolean> | boolean;
}

function kindFromName(name: string): MediaAttachmentKind {
  const ext = name.toLowerCase().split(/[?#]/)[0]?.split(".").pop() ?? "";
  if (/^(png|jpe?g|webp|gif|bmp|svg|avif)$/.test(ext)) return "image";
  if (/^(mp4|webm|mov|mkv|avi)$/.test(ext)) return "video";
  if (/^(mp3|wav|ogg|m4a|flac|aac)$/.test(ext)) return "audio";
  if (/^(md|markdown|txt|csv|tsv|json)$/.test(ext)) return "text";
  return "file";
}

function mimeFromName(name: string): string {
  const ext = name.toLowerCase().split(/[?#]/)[0]?.split(".").pop() ?? "";
  const map: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
    gif: "image/gif",
    svg: "image/svg+xml",
    mp4: "video/mp4",
    webm: "video/webm",
    mov: "video/quicktime",
    mp3: "audio/mpeg",
    wav: "audio/wav",
    ogg: "audio/ogg",
    md: "text/markdown",
    txt: "text/plain",
    csv: "text/csv",
    tsv: "text/tab-separated-values",
    json: "application/json",
    pdf: "application/pdf",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  };
  return map[ext] ?? "application/octet-stream";
}

function attachmentFromUri(uri: string, name?: string): MediaAttachment | null {
  const trimmed = String(uri ?? "").trim();
  if (!trimmed) return null;
  const fileName =
    name?.trim() ||
    trimmed.split(/[\\/]/).filter(Boolean).pop() ||
    trimmed;
  return {
    id: `collection-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    kind: kindFromName(fileName),
    uri: trimmed,
    mimeType: mimeFromName(fileName),
    name: fileName,
  };
}

function attachmentFromTreeEntry(entry: MountTreeEntry): MediaAttachment | null {
  if (entry.kind !== "file") return null;
  const kind =
    entry.mediaKind === "image" || entry.mediaKind === "video" || entry.mediaKind === "audio"
      ? entry.mediaKind
      : entry.mediaKind === "text"
        ? "text"
        : kindFromName(entry.name);
  return {
    id: `collection-${entry.uri}`,
    kind,
    uri: entry.uri,
    mimeType: entry.mimeType || mimeFromName(entry.name),
    name: entry.name,
    ...(typeof entry.sizeBytes === "number" ? { sizeBytes: entry.sizeBytes } : {}),
  };
}

function dragPayloadForItem(item: MediaAttachment): string | null {
  const parsed = parseMountUri(item.uri);
  if (!parsed) return null;
  return JSON.stringify({
    alias: parsed.alias,
    uri: item.uri,
    name: item.name || parsed.relativePath.split("/").pop() || parsed.relativePath,
    kind: item.kind === "text" ? "text" : item.kind === "file" ? "file" : item.kind,
    entryKind: "file",
    ...(item.kind === "image" || item.kind === "video" || item.kind === "audio"
      ? { mediaKind: item.kind }
      : {}),
    ...(item.mimeType ? { mimeType: item.mimeType } : {}),
  });
}

export function CollectionEditorModal(props: CollectionEditorModalProps) {
  const [locale] = useLocale();
  const [items, setItems] = useState<MediaAttachment[]>(props.collection.items ?? []);
  const [title, setTitle] = useState(props.collection.title ?? props.nodeLabel);
  const [outputPath, setOutputPath] = useState(props.collection.outputPath ?? "");
  const [saveManifest, setSaveManifest] = useState(props.collection.saveManifest !== false);
  const [folderUri, setFolderUri] = useState(props.collection.folder?.uri ?? "");
  const [includeSubdirs, setIncludeSubdirs] = useState(props.collection.folder?.includeSubdirs !== false);
  const [folderSyncedAt, setFolderSyncedAt] = useState<number | undefined>(props.collection.folder?.syncedAt);
  const [folderManifestHash, setFolderManifestHash] = useState<string | undefined>(props.collection.folder?.manifestHash);
  const initialItemsRef = useRef(props.collection.items ?? []);
  const [view, setView] = useState<"grid" | "list">("grid");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [pathInput, setPathInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const dragIndexRef = useRef<number | null>(null);

  useEffect(() => {
    if (!props.open) return;
    // 只在打开 / 切换节点时装载草稿；父级运行事件导致的 props 重建不能覆盖未保存编辑。
    initialItemsRef.current = props.collection.items ?? [];
    setItems(props.collection.items ?? []);
    setTitle(props.collection.title ?? props.nodeLabel);
    setOutputPath(props.collection.outputPath ?? "");
    setSaveManifest(props.collection.saveManifest !== false);
    setFolderUri(props.collection.folder?.uri ?? "");
    setIncludeSubdirs(props.collection.folder?.includeSubdirs !== false);
    setFolderSyncedAt(props.collection.folder?.syncedAt);
    setFolderManifestHash(props.collection.folder?.manifestHash);
    setSelected(new Set());
    setPreviewId(null);
    setError("");
  }, [props.open, props.nodeUid]);

  useEffect(() => {
    if (!props.open) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") props.onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [props.open, props.onClose]);

  const kind = props.collection.kind;
  const family = collectionPreviewFamily(kind);
  const preview = items.find((item) => item.id === previewId) ?? null;
  const previewUrl = useMemo(
    () => (preview ? resolveMediaUrl(preview.uri, { baseUrl: props.baseUrl, ticket: props.mediaTicket }) : null),
    [preview, props.baseUrl, props.mediaTicket],
  );

  if (!props.open) return null;

  const notifyError = (message: string): void => {
    setError(message);
  };

  const addIncoming = (incoming: MediaAttachment[]): void => {
    const merged = mergeCollectionItems(items, incoming, kind);
    setItems(merged.items);
    if (merged.rejected.length > 0) {
      notifyError(
        pickLocale(
          locale,
          `${merged.rejected.length} 项类型不匹配，已被${kind === "album" ? "相册" : "文档篮"}拒绝`,
          `${merged.rejected.length} items rejected by this basket's preview family`,
        ),
      );
    } else {
      setError("");
    }
  };

  const addPath = (): void => {
    const attachment = attachmentFromUri(pathInput);
    if (!attachment) return;
    addIncoming([attachment]);
    setPathInput("");
  };

  const onDropFiles = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    event.stopPropagation();
    const payload = parseMountDragItem(event.dataTransfer.getData(MOUNT_DRAG_MIME));
    if (payload) {
      const attachment = attachmentFromUri(payload.uri, payload.name);
      if (attachment) addIncoming([attachment]);
      return;
    }
    if (event.dataTransfer.files.length > 0) {
      notifyError(
        pickLocale(
          locale,
          "集合编辑器暂不直接导入本地文件；请先在左侧资源库挂载目录后拖入引用",
          "Import local files from Resources first; the collection stores references only",
        ),
      );
      return;
    }
    const raw = event.dataTransfer.getData("text/plain").trim();
    if (raw) {
      const attachment = attachmentFromUri(raw);
      if (attachment) addIncoming([attachment]);
    }
  };

  const syncFolder = async (): Promise<void> => {
    const parsed = parseMountUri(folderUri);
    if (!parsed) {
      notifyError(pickLocale(locale, "目录 URI 非法，请使用 mount://alias/path 或工作区相对路径", "Invalid folder URI"));
      return;
    }
    setBusy(true);
    setError("");
    try {
      const result = await props.transport.rpc<
        MountTreeEntry[] | { entries?: MountTreeEntry[] }
      >("mounts.tree", {
        alias: parsed.alias,
        subPath: parsed.relativePath === "." ? "" : parsed.relativePath,
        depth: includeSubdirs ? 12 : 1,
        mediaOnly: false,
      });
      const entries = Array.isArray(result) ? result : (result.entries ?? []);
      const synced = entries
        .map(attachmentFromTreeEntry)
        .filter((item): item is MediaAttachment => Boolean(item));
      setItems(synced);
      setSelected(new Set());
      setPreviewId(synced[0]?.id ?? null);
      setFolderSyncedAt(Date.now());
      setFolderManifestHash(computeCollectionManifestHash(synced));
    } catch (err) {
      notifyError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const removeSelected = (): void => {
    if (selected.size === 0) return;
    setItems((current) => current.filter((item) => !selected.has(item.id)));
    setSelected(new Set());
    setPreviewId(null);
  };

  const toggleSelected = (id: string): void => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const reorder = (from: number, to: number): void => {
    if (from === to || from < 0 || to < 0) return;
    setItems((current) => {
      const next = [...current];
      const [moved] = next.splice(from, 1);
      if (!moved) return current;
      next.splice(to, 0, moved);
      return next;
    });
  };

  const onItemDragStart = (event: DragEvent<HTMLElement>, item: MediaAttachment, index: number): void => {
    dragIndexRef.current = index;
    const payload = dragPayloadForItem(item);
    if (payload) event.dataTransfer.setData(MOUNT_DRAG_MIME, payload);
    event.dataTransfer.setData("text/plain", item.uri);
    event.dataTransfer.effectAllowed = "copyMove";
  };

  const onItemDropReorder = (event: DragEvent<HTMLElement>, targetIndex: number): void => {
    event.preventDefault();
    event.stopPropagation();
    const from = dragIndexRef.current;
    dragIndexRef.current = null;
    if (from === null) return;
    reorder(from, targetIndex);
  };

  const save = async (): Promise<void> => {
    setBusy(true);
    setError("");
    try {
      const itemsDirty = JSON.stringify(items) !== JSON.stringify(initialItemsRef.current);
      const next: CollectionConfig = {
        ...props.collection,
        kind,
        title: title.trim() || props.nodeLabel,
        items,
        ...(itemsDirty
          ? { autoMode: "snapshot" as const }
          : props.collection.autoMode
            ? { autoMode: props.collection.autoMode }
            : {}),
        // 清空 URI 时显式写空 folder；不能省略，否则服务端嵌套 merge 会保留旧目录。
        folder: folderUri.trim()
          ? {
              uri: folderUri.trim(),
              includeSubdirs,
              ...(folderManifestHash ? { manifestHash: folderManifestHash } : {}),
              ...(folderSyncedAt ? { syncedAt: folderSyncedAt } : {}),
            }
          : { uri: "", includeSubdirs: false },
        ...(kind === "basket"
          ? { outputPath: outputPath.trim(), saveManifest }
          : {}),
      };
      const ok = await props.onSave(next);
      if (ok) props.onClose();
      else notifyError(pickLocale(locale, "保存失败，请重试", "Save failed"));
    } finally {
      setBusy(false);
    }
  };

  const openSingle = (item: MediaAttachment): void => {
    if (item.kind === "image" || item.kind === "video") {
      const url = resolveMediaUrl(item.uri, { baseUrl: props.baseUrl, ticket: props.mediaTicket });
      if (url) {
        window.dispatchEvent(
          new CustomEvent("calcite:open-media", {
            detail: { src: url, title: item.name || item.uri, kind: item.kind === "video" ? "video" : "image" },
          }),
        );
      }
      return;
    }
    const parsed = parseMountUri(item.uri);
    window.dispatchEvent(
      new CustomEvent("calcite:open-file", {
        detail: {
          kind: item.kind === "audio" ? "audio" : isDocumentLike(item)
            ? /\.(pdf|docx?|pptx?|xlsx?|csv|tsv)$/i.test(item.name || item.uri)
              ? "office"
              : "code"
            : "code",
          title: item.name || item.uri,
          ...(parsed ? { alias: parsed.alias, relativePath: parsed.relativePath } : { uri: item.uri }),
          ...(item.mimeType ? { mimeType: item.mimeType } : {}),
          ...(typeof item.sizeBytes === "number" ? { sizeBytes: item.sizeBytes } : {}),
        },
      }),
    );
  };

  return (
    <div
      className="calcite-collection-editor-overlay"
      onClick={props.onClose}
      onDragOver={(event) => { event.preventDefault(); event.stopPropagation(); }}
      onDrop={(event) => { event.preventDefault(); event.stopPropagation(); }}
    >
      <div
        className="calcite-collection-editor"
        data-testid="collection-editor"
        onClick={(event) => event.stopPropagation()}
        onDragOver={(event) => { event.preventDefault(); event.stopPropagation(); }}
        onDrop={(event) => { event.preventDefault(); event.stopPropagation(); }}
        style={{
          width: "min(1040px, 94vw)",
          height: "min(720px, 88vh)",
          display: "flex",
          flexDirection: "column",
          background: "var(--surface-1)",
          borderRadius: 16,
          boxShadow: "0 24px 64px rgba(23,23,26,.26)",
          overflow: "hidden",
        }}
      >
        <header style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 14px", borderBottom: "1px solid var(--border)" }}>
          <UiIcon name="archive" size={16} />
          <strong style={{ fontSize: 13 }}>{props.nodeLabel} · {kind === "album" ? "相册" : kind === "document" ? "文档篮" : kind === "basket" ? "产物篮" : kind === "folder" ? "文件夹" : "资源栏"}</strong>
          <span style={{ fontSize: 10, color: "var(--text-2)" }}>{collectionAcceptHint(kind)}</span>
          <span style={{ flex: 1 }} />
          <button type="button" onClick={() => setView("grid")} disabled={view === "grid"}>网格</button>
          <button type="button" onClick={() => setView("list")} disabled={view === "list"}>列表</button>
          <button type="button" data-testid="collection-editor-save" disabled={busy} onClick={() => void save()}>保存</button>
          <button type="button" data-testid="collection-editor-close" onClick={props.onClose}>关闭</button>
        </header>

        <div style={{ flex: 1, minHeight: 0, display: "flex" }}>
          <main
            onDragOver={(event) => { event.preventDefault(); event.stopPropagation(); }}
            onDrop={onDropFiles}
            style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", padding: 12, gap: 8 }}
          >
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
              <input
                data-testid="collection-editor-title"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder="集合标题"
                style={{ minWidth: 160, flex: "1 1 180px" }}
              />
              {kind === "folder" && (
                <>
                  <input
                    data-testid="collection-editor-folder-uri"
                    value={folderUri}
                    onChange={(event) => setFolderUri(event.target.value)}
                    placeholder="mount://workspace/outputs/images"
                    style={{ minWidth: 220, flex: "2 1 260px" }}
                  />
                  <label style={{ fontSize: 10 }}><input type="checkbox" checked={includeSubdirs} onChange={(event) => setIncludeSubdirs(event.target.checked)} /> 含子目录</label>
                  <button type="button" data-testid="collection-editor-sync-folder" disabled={busy} onClick={() => void syncFolder()}>同步目录</button>
                </>
              )}
            </div>
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <input
                data-testid="collection-editor-add-path"
                value={pathInput}
                onChange={(event) => setPathInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229) addPath();
                }}
                placeholder="工作区路径 / mount:// 或直接拖资源进来"
                style={{ flex: 1 }}
              />
              <button type="button" data-testid="collection-editor-add" onClick={addPath}>添加</button>
              <button type="button" disabled={selected.size === 0} onClick={removeSelected}>删除选中 {selected.size > 0 ? `(${selected.size})` : ""}</button>
              <span style={{ fontSize: 10, color: "var(--text-2)" }}>{items.length} 项</span>
            </div>
            {error && <div style={{ color: "var(--red)", fontSize: 10 }}>{error}</div>}

            <div style={{ flex: 1, minHeight: 0, overflow: "auto", border: "1px solid var(--border)", borderRadius: 10, padding: 8 }}>
              {items.length === 0 ? (
                <div style={{ height: "100%", display: "grid", placeItems: "center", color: "var(--text-2)", fontSize: 11 }}>
                  拖入资源、输入路径，或同步目录
                </div>
              ) : view === "grid" ? (
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(110px, 1fr))", gap: 8 }}>
                  {items.map((item, index) => {
                    const url = resolveMediaUrl(item.uri, { baseUrl: props.baseUrl, ticket: props.mediaTicket });
                    const active = selected.has(item.id);
                    return (
                      <div
                        key={item.id}
                        data-testid={`collection-editor-item-${item.id}`}
                        draggable
                        onDragStart={(event) => onItemDragStart(event, item, index)}
                        onDragOver={(event) => { event.preventDefault(); event.stopPropagation(); }}
                        onDrop={(event) => onItemDropReorder(event, index)}
                        onClick={() => { setPreviewId(item.id); toggleSelected(item.id); }}
                        onDoubleClick={() => openSingle(item)}
                        style={{
                          position: "relative",
                          border: active ? "2px solid var(--accent)" : "1px solid var(--border)",
                          borderRadius: 10,
                          overflow: "hidden",
                          cursor: "pointer",
                          background: "var(--surface-2)",
                        }}
                      >
                        {item.kind === "image" && url ? (
                          <img src={url} alt={item.name || ""} loading="lazy" style={{ width: "100%", height: 86, objectFit: "cover", display: "block" }} />
                        ) : (
                          <div style={{ height: 86, display: "grid", placeItems: "center" }}><AttachmentIcon kind={item.kind} size={26} /></div>
                        )}
                        <div style={{ padding: "4px 6px", fontSize: 9, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }} title={item.uri}>
                          {item.name || item.uri}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div style={{ display: "grid", gap: 4 }}>
                  {items.map((item, index) => {
                    const active = selected.has(item.id);
                    return (
                      <div
                        key={item.id}
                        draggable
                        onDragStart={(event) => onItemDragStart(event, item, index)}
                        onDragOver={(event) => { event.preventDefault(); event.stopPropagation(); }}
                        onDrop={(event) => onItemDropReorder(event, index)}
                        onClick={() => { setPreviewId(item.id); toggleSelected(item.id); }}
                        style={{ display: "flex", alignItems: "center", gap: 6, padding: "4px 6px", borderRadius: 7, border: active ? "1px solid var(--accent)" : "1px solid transparent", background: active ? "color-mix(in srgb, var(--accent) 9%, var(--surface-2))" : "transparent", cursor: "pointer", fontSize: 10 }}
                      >
                        <AttachmentIcon kind={item.kind} size={13} />
                        <span style={{ minWidth: 0, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{item.name || item.uri}</span>
                        <span style={{ fontSize: 8, color: "var(--text-2)" }}>{item.kind}</span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </main>

          <aside style={{ width: 320, borderLeft: "1px solid var(--border)", padding: 12, display: "flex", flexDirection: "column", gap: 10, minWidth: 0 }}>
            <strong style={{ fontSize: 11 }}>预览 · {family === "media" ? "媒体预览体系" : family === "document" ? "文档预览体系" : "混合预览"}</strong>
            {!preview ? (
              <div style={{ color: "var(--text-2)", fontSize: 10 }}>选择一项查看预览</div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 8, minHeight: 0, overflow: "auto" }}>
                <div style={{ fontSize: 10, wordBreak: "break-all", color: "var(--text-2)" }}>{preview.name || preview.uri}</div>
                {preview.kind === "image" && previewUrl ? (
                  <img src={previewUrl} alt={preview.name || ""} style={{ width: "100%", borderRadius: 8 }} />
                ) : preview.kind === "video" && previewUrl ? (
                  <video src={previewUrl} controls style={{ width: "100%", borderRadius: 8 }} />
                ) : preview.kind === "audio" && previewUrl ? (
                  <audio src={previewUrl} controls style={{ width: "100%" }} />
                ) : (
                  <div style={{ display: "grid", gap: 6, padding: 10, borderRadius: 8, border: "1px solid var(--border)", background: "var(--surface-2)" }}>
                    <AttachmentIcon kind={preview.kind} size={26} />
                    <span style={{ fontSize: 10, color: "var(--text-2)" }}>{isDocumentLike(preview) ? "文档预览体系" : "混合文件"}</span>
                  </div>
                )}
                <button type="button" data-testid="collection-editor-open-item" onClick={() => openSingle(preview)}>在编辑器中打开</button>
                <button
                  type="button"
                  data-testid="collection-editor-extract-item"
                  onClick={() => {
                    window.dispatchEvent(
                      new CustomEvent("calcite:extract-collection-item", {
                        detail: { nodeUid: props.nodeUid, item: preview, remove: false },
                      }),
                    );
                  }}
                >
                  抽出为节点
                </button>
                <button type="button" onClick={() => setItems((current) => current.filter((item) => item.id !== preview.id))}>从集合移除</button>
              </div>
            )}
            {kind === "basket" && (
              <div style={{ borderTop: "1px solid var(--border)", paddingTop: 8, display: "grid", gap: 6 }}>
                <strong style={{ fontSize: 10 }}>清单落盘</strong>
                <label style={{ fontSize: 9 }}><input type="checkbox" checked={saveManifest} onChange={(event) => setSaveManifest(event.target.checked)} /> 运行后保存清单</label>
                <input value={outputPath} onChange={(event) => setOutputPath(event.target.value)} placeholder="outputs/collection/manifest.md" style={{ fontSize: 9 }} />
              </div>
            )}
          </aside>
        </div>
      </div>
    </div>
  );
}