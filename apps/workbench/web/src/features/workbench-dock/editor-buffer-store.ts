/**
 * 集中式编辑器内存缓冲仓库（EditorBufferStore）与外部改盘同步总线。
 *
 * 解决两大核心数据安全问题：
 * 1. 多文档页签切换 / 顶栏切回画布时组件卸载不再丢弃未保存修改（含 content / savedContent / fileMeta）；
 * 2. 外部进程（AI 子智能体、全局替换、终端命令、磁盘编辑器）改动文件后，干净页签自动无感热更新，
 *    脏页签弹出非破坏性冲突条（从磁盘重新加载 / 保留我的修改 / 对比 Diff），严防 Ctrl+S 静默覆盖。
 */

export interface EditorDiskConflict {
  diskContent: string;
  sizeBytes: number;
  detectedAt: number;
}

export interface EditorBufferEntry {
  key: string;
  content: string;
  savedContent: string;
  sizeBytes: number;
  truncated: boolean;
  loadedAt: number;
  diskConflict: EditorDiskConflict | null;
  stale?: boolean;
}

type BufferListener = (entry: EditorBufferEntry | null) => void;
type FilesChangedListener = (paths?: readonly string[]) => void;
type InsertTextListener = (payload: { text: string; filePath?: string }) => boolean;

export function normalizeEditorRelPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
}

export function makeEditorBufferKey(mountAlias: string, path: string): string {
  return `${mountAlias || "workspace"}:${normalizeEditorRelPath(path)}`;
}

export function isSaveShortcutEvent(ev: {
  ctrlKey: boolean;
  metaKey: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  key: string;
}): boolean {
  return (ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey && ev.key.toLowerCase() === "s";
}

export function attachWindowSaveShortcut(
  getHost: () => HTMLElement | null,
  isEnabled: () => boolean,
  onSave: () => void,
): () => void {
  if (typeof window === "undefined") return () => undefined;
  const onKeyDown = (ev: KeyboardEvent): void => {
    if (ev.defaultPrevented || !isSaveShortcutEvent(ev) || !isEnabled()) return;
    const host = getHost();
    if (!host || host.getClientRects().length === 0) return;
    const target = ev.target instanceof HTMLElement ? ev.target : null;
    if (target?.closest(".monaco-editor")) return;
    const insideHost = Boolean(target && host.contains(target));
    if (!insideHost) {
      const active = document.activeElement;
      if (active && active !== document.body && active !== document.documentElement) return;
      if (document.querySelector('[role="dialog"], [aria-modal="true"]')) return;
      if (host.closest('[data-testid="editor-doc-pane-secondary"]')) return;
    }
    ev.preventDefault();
    ev.stopPropagation();
    onSave();
  };
  window.addEventListener("keydown", onKeyDown);
  return () => window.removeEventListener("keydown", onKeyDown);
}

export async function persistEditorSurfaceText(params: {
  docKey: string;
  path: string;
  mountAlias?: string;
  content: string;
  trackBuffer: boolean;
  writeText: (path: string, content: string, opts: { alias: string }) => Promise<unknown>;
}): Promise<boolean> {
  if (params.trackBuffer && editorBufferStore.get(params.docKey)?.truncated) return false;
  await params.writeText(params.path, params.content, { alias: params.mountAlias || "workspace" });
  if (params.trackBuffer) editorBufferStore.markSaved(params.docKey, params.content);
  return true;
}

class EditorBufferStore {
  private readonly entries = new Map<string, EditorBufferEntry>();
  private readonly keyListeners = new Map<string, Set<BufferListener>>();
  private readonly filesChangedListeners = new Set<FilesChangedListener>();
  private readonly insertTextListeners = new Set<InsertTextListener>();

  get(key: string): EditorBufferEntry | undefined {
    return this.entries.get(key);
  }

  hasDirty(key?: string): boolean {
    if (key) {
      const e = this.entries.get(key);
      return Boolean(e && !e.truncated && e.content !== e.savedContent);
    }
    for (const e of this.entries.values()) {
      if (!e.truncated && e.content !== e.savedContent) return true;
    }
    return false;
  }

  setLoaded(key: string, snap: { content: string; sizeBytes: number; truncated: boolean }): EditorBufferEntry {
    const existing = this.entries.get(key);
    if (existing && !existing.truncated && existing.content !== existing.savedContent) {
      // 已有未保存草稿，绝不静默覆盖；若磁盘内容与上次 savedContent 不同则记录冲突
      const next: EditorBufferEntry = {
        ...existing,
        stale: false,
        diskConflict:
          snap.content !== existing.savedContent && snap.content !== existing.content
            ? { diskContent: snap.content, sizeBytes: snap.sizeBytes, detectedAt: Date.now() }
            : existing.diskConflict,
      };
      this.entries.set(key, next);
      this.emitKey(key, next);
      return next;
    }
    const next: EditorBufferEntry = {
      key,
      content: snap.content,
      savedContent: snap.content,
      sizeBytes: snap.sizeBytes,
      truncated: snap.truncated,
      loadedAt: Date.now(),
      diskConflict: null,
      stale: false,
    };
    this.entries.set(key, next);
    this.emitKey(key, next);
    return next;
  }

  setDraft(key: string, nextContent: string): EditorBufferEntry | undefined {
    const existing = this.entries.get(key);
    if (!existing) return undefined;
    if (existing.content === nextContent) return existing;
    const next: EditorBufferEntry = {
      ...existing,
      content: nextContent,
      diskConflict:
        existing.diskConflict && existing.diskConflict.diskContent === nextContent
          ? null
          : existing.diskConflict,
    };
    this.entries.set(key, next);
    this.emitKey(key, next);
    return next;
  }

  markSaved(key: string, savedContent: string): EditorBufferEntry | undefined {
    const existing = this.entries.get(key);
    const next: EditorBufferEntry = {
      key,
      content: savedContent,
      savedContent,
      sizeBytes: savedContent.length,
      truncated: existing?.truncated ?? false,
      loadedAt: Date.now(),
      diskConflict: null,
      stale: false,
    };
    this.entries.set(key, next);
    this.emitKey(key, next);
    return next;
  }

  applyExternalDiskRead(
    key: string,
    diskContent: string,
    sizeBytes: number,
  ): { status: "unchanged" | "reloaded" | "conflict"; entry: EditorBufferEntry | undefined } {
    const existing = this.entries.get(key);
    if (!existing) {
      const created = this.setLoaded(key, { content: diskContent, sizeBytes, truncated: false });
      return { status: "reloaded", entry: created };
    }
    if (diskContent === existing.savedContent) {
      if (existing.stale) {
        const next: EditorBufferEntry = { ...existing, stale: false };
        this.entries.set(key, next);
        return { status: "unchanged", entry: next };
      }
      return { status: "unchanged", entry: existing };
    }
    const isDirty = !existing.truncated && existing.content !== existing.savedContent;
    if (!isDirty) {
      const next: EditorBufferEntry = {
        ...existing,
        content: diskContent,
        savedContent: diskContent,
        sizeBytes,
        loadedAt: Date.now(),
        diskConflict: null,
        stale: false,
      };
      this.entries.set(key, next);
      this.emitKey(key, next);
      return { status: "reloaded", entry: next };
    }
    if (diskContent === existing.content) {
      const next: EditorBufferEntry = {
        ...existing,
        savedContent: diskContent,
        sizeBytes,
        diskConflict: null,
        stale: false,
      };
      this.entries.set(key, next);
      this.emitKey(key, next);
      return { status: "reloaded", entry: next };
    }
    const next: EditorBufferEntry = {
      ...existing,
      diskConflict: { diskContent, sizeBytes, detectedAt: Date.now() },
      stale: false,
    };
    this.entries.set(key, next);
    this.emitKey(key, next);
    return { status: "conflict", entry: next };
  }

  resolveConflict(key: string, action: "reload" | "keep"): EditorBufferEntry | undefined {
    const existing = this.entries.get(key);
    if (!existing) return undefined;
    if (action === "reload" && existing.diskConflict) {
      const next: EditorBufferEntry = {
        ...existing,
        content: existing.diskConflict.diskContent,
        savedContent: existing.diskConflict.diskContent,
        sizeBytes: existing.diskConflict.sizeBytes,
        loadedAt: Date.now(),
        diskConflict: null,
        stale: false,
      };
      this.entries.set(key, next);
      this.emitKey(key, next);
      return next;
    }
    const next: EditorBufferEntry = { ...existing, diskConflict: null, stale: false };
    this.entries.set(key, next);
    this.emitKey(key, next);
    return next;
  }

  evict(key: string): void {
    if (!this.entries.delete(key)) return;
    this.emitKey(key, null);
  }

  evictDocs(docs: ReadonlyArray<{ mountAlias?: string; relPath?: string; path?: string }>): void {
    for (const d of docs) {
      const p = d.relPath ?? d.path;
      if (p) this.evict(makeEditorBufferKey(d.mountAlias ?? "workspace", p));
    }
  }

  clearAll(): void {
    const keys = [...this.entries.keys()];
    this.entries.clear();
    for (const k of keys) this.emitKey(k, null);
  }

  subscribeKey(key: string, cb: BufferListener): () => void {
    let set = this.keyListeners.get(key);
    if (!set) {
      set = new Set();
      this.keyListeners.set(key, set);
    }
    set.add(cb);
    return () => {
      set?.delete(cb);
      if (set && set.size === 0) this.keyListeners.delete(key);
    };
  }

  notifyFilesChanged(paths?: readonly string[]): void {
    const norm = paths?.map(normalizeEditorRelPath).filter(Boolean);
    const matchAll = !norm || norm.length === 0;
    const normSet = norm && norm.length > 0 ? new Set(norm) : null;
    for (const [key, entry] of this.entries.entries()) {
      const colonIdx = key.indexOf(":");
      const relPath = colonIdx >= 0 ? key.slice(colonIdx + 1) : key;
      if (!matchAll && !normSet!.has(relPath)) continue;
      if (!entry.stale) {
        this.entries.set(key, { ...entry, stale: true });
      }
    }
    for (const cb of this.filesChangedListeners) {
      try {
        cb(norm);
      } catch (err) {
        console.debug("[EditorBufferStore] filesChanged listener error:", err);
      }
    }
  }

  subscribeFilesChanged(cb: FilesChangedListener): () => void {
    this.filesChangedListeners.add(cb);
    return () => {
      this.filesChangedListeners.delete(cb);
    };
  }

  /** 向当前活跃代码编辑器光标处插入文本（供 AI 助手代码块一键插入使用）。 */
  registerInsertTextHandler(cb: InsertTextListener): () => void {
    this.insertTextListeners.add(cb);
    return () => {
      this.insertTextListeners.delete(cb);
    };
  }

  dispatchInsertText(payload: { text: string; filePath?: string }): boolean {
    for (const cb of this.insertTextListeners) {
      try {
        if (cb(payload)) return true;
      } catch (err) {
        console.debug("[EditorBufferStore] insertText listener error:", err);
      }
    }
    return false;
  }

  private emitKey(key: string, entry: EditorBufferEntry | null): void {
    const set = this.keyListeners.get(key);
    if (!set) return;
    for (const cb of set) {
      try {
        cb(entry);
      } catch (err) {
        console.debug("[EditorBufferStore] key listener error:", err);
      }
    }
  }
}

export const editorBufferStore = new EditorBufferStore();
