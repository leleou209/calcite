/**
 * `CodeDocumentSurface` 缓冲加载、保存、外部改盘热更新与 AI 光标插码 Hook。
 *
 * 将缓冲生命周期抽离出 `CodeDocumentSurface.tsx`，严格保持单文件 <= 520 行门禁。
 */
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import type { DaemonTransport } from "../../api/transport.ts";
import type { WorkspaceIdeClient } from "../../api/workspace-ide-client.ts";
import type { MonacoCursorMetrics } from "../editor-kernels/MonacoCodeMount.tsx";
import {
  editorBufferStore,
  makeEditorBufferKey,
  normalizeEditorRelPath,
  type EditorDiskConflict,
} from "./editor-buffer-store.ts";

export interface UseCodeDocumentBufferOptions {
  path: string;
  mountAlias: string;
  initialContent?: string;
  maxBytes: number;
  expandedDocKey: string | null;
  effectiveReadonly: boolean;
  isTruncatedGuard?: boolean;
  client: WorkspaceIdeClient;
  transport?: DaemonTransport;
  externalSync?: { content: string; rev: number };
  cursorRef: MutableRefObject<MonacoCursorMetrics>;
  L: (zh: string, en: string) => string;
  onDirtyChange?: (dirty: boolean) => void;
  onContentChange?: (next: string) => void;
  onFileSaved?: (path: string) => void;
  onNotify?: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
}

export const EDITOR_AUTOSAVE_STORAGE_KEY = "calcite.editor.autoSave";

function readAutoSavePref(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(EDITOR_AUTOSAVE_STORAGE_KEY) === "1";
  } catch (err) {
    console.debug("[useCodeDocumentBuffer] autoSave pref read skipped:", err);
    return false;
  }
}

export function useCodeDocumentBuffer(opts: UseCodeDocumentBufferOptions) {
  const {
    path, mountAlias, initialContent, maxBytes: readLimitBytes, expandedDocKey, effectiveReadonly,
    isTruncatedGuard, client, transport, externalSync, cursorRef, L,
    onDirtyChange, onContentChange, onFileSaved, onNotify,
  } = opts;
  const docKey = makeEditorBufferKey(mountAlias, path);
  const cachedInit = initialContent === undefined ? editorBufferStore.get(docKey) : undefined;
  const cachedInitDirty = Boolean(cachedInit && !cachedInit.truncated && cachedInit.content !== cachedInit.savedContent);
  const usableInit = cachedInit && (!cachedInit.stale || cachedInitDirty) ? cachedInit : undefined;

  const [content, setContent] = useState(initialContent ?? usableInit?.content ?? "");
  const [savedContent, setSavedContent] = useState(initialContent ?? usableInit?.savedContent ?? "");
  const [fileMeta, setFileMeta] = useState<{ sizeBytes: number; truncated: boolean }>({
    sizeBytes: initialContent?.length ?? usableInit?.sizeBytes ?? 0,
    truncated: usableInit?.truncated ?? false,
  });
  const [diskConflict, setDiskConflict] = useState<EditorDiskConflict | null>(usableInit?.diskConflict ?? null);
  const [loading, setLoading] = useState(initialContent === undefined && !usableInit);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [autoSaveEnabled, setAutoSaveEnabled] = useState<boolean>(readAutoSavePref);

  const toggleAutoSave = useCallback(() => {
    setAutoSaveEnabled((prev) => {
      const next = !prev;
      try { localStorage.setItem(EDITOR_AUTOSAVE_STORAGE_KEY, next ? "1" : "0"); } catch (err) { console.debug("[useCodeDocumentBuffer] autoSave pref save skipped:", err); }
      return next;
    });
  }, []);

  const contentRef = useRef(content);
  contentRef.current = content;
  const savedContentRef = useRef(savedContent);
  savedContentRef.current = savedContent;
  const diskConflictRef = useRef(diskConflict);
  diskConflictRef.current = diskConflict;
  const onContentChangeRef = useRef(onContentChange);
  onContentChangeRef.current = onContentChange;
  const lastExternalRevRef = useRef<number | null>(null);
  const skipNextEchoRef = useRef<string | null>(null);
  const effectiveTruncated = Boolean(isTruncatedGuard || fileMeta.truncated);
  const resolvedReadonly = effectiveReadonly || effectiveTruncated;

  useEffect(() => {
    if (loading) return;
    if (initialContent === undefined) editorBufferStore.setDraft(docKey, content);
    if (skipNextEchoRef.current === content) {
      skipNextEchoRef.current = null;
      return;
    }
    onContentChangeRef.current?.(content);
  }, [content, docKey, initialContent, loading]);

  useEffect(() => {
    if (initialContent !== undefined) return;
    return editorBufferStore.subscribeKey(docKey, (entry) => {
      if (!entry) return;
      if (entry.content !== contentRef.current) setContent(entry.content);
      if (entry.savedContent !== savedContentRef.current) setSavedContent(entry.savedContent);
      setFileMeta((prev) =>
        prev.sizeBytes === entry.sizeBytes && prev.truncated === entry.truncated
          ? prev
          : { sizeBytes: entry.sizeBytes, truncated: entry.truncated },
      );
      if (entry.diskConflict !== diskConflictRef.current) setDiskConflict(entry.diskConflict);
    });
  }, [docKey, initialContent]);

  useEffect(() => {
    if (!externalSync || externalSync.rev === lastExternalRevRef.current) return;
    lastExternalRevRef.current = externalSync.rev;
    if (externalSync.content !== contentRef.current) {
      skipNextEchoRef.current = externalSync.content;
      setContent(externalSync.content);
      if (initialContent === undefined) editorBufferStore.setDraft(docKey, externalSync.content);
    }
  }, [docKey, externalSync, initialContent]);

  useEffect(() => {
    if (initialContent !== undefined) {
      setContent(initialContent);
      setSavedContent(initialContent);
      setFileMeta({ sizeBytes: initialContent.length, truncated: false });
      setDiskConflict(null);
      setLoading(false);
      setError(null);
      return;
    }
    const existing = editorBufferStore.get(docKey);
    const existingDirty = Boolean(existing && !existing.truncated && existing.content !== existing.savedContent);
    if (existing && (!existing.stale || existingDirty) && (expandedDocKey !== docKey || !existing.truncated)) {
      setContent(existing.content);
      setSavedContent(existing.savedContent);
      setFileMeta({ sizeBytes: existing.sizeBytes, truncated: existing.truncated });
      setDiskConflict(existing.diskConflict);
      setLoading(false);
      setError(null);
      if (!existing.stale) return;
      let cancelled = false;
      client
        .readWorkspaceTextFile(path, { alias: mountAlias, maxBytes: readLimitBytes, transport })
        .then((res) => {
          if (cancelled || res.truncated) return;
          const result = editorBufferStore.applyExternalDiskRead(docKey, res.content, res.sizeBytes);
          if (result.status === "reloaded" && result.entry) {
            setContent(result.entry.content);
            setSavedContent(result.entry.savedContent);
            setFileMeta({ sizeBytes: result.entry.sizeBytes, truncated: result.entry.truncated });
            setDiskConflict(null);
          } else if (result.status === "conflict" && result.entry) {
            setDiskConflict(result.entry.diskConflict);
          }
        })
        .catch((err) => {
          if (!cancelled) console.debug("[useCodeDocumentBuffer] stale dirty disk check skipped:", err);
        });
      return () => { cancelled = true; };
    }
    const ac = new AbortController();
    setLoading(true);
    setError(null);
    client
      .readWorkspaceTextFile(path, { alias: mountAlias, maxBytes: readLimitBytes, transport, signal: ac.signal })
      .then((res) => {
        if (ac.signal.aborted) return;
        const entry = editorBufferStore.setLoaded(docKey, {
          content: res.content,
          sizeBytes: res.sizeBytes,
          truncated: Boolean(res.truncated),
        });
        setContent(entry.content);
        setSavedContent(entry.savedContent);
        setFileMeta({ sizeBytes: entry.sizeBytes, truncated: entry.truncated });
        setDiskConflict(entry.diskConflict);
        setLoading(false);
      })
      .catch((err) => {
        if (ac.signal.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });
    return () => ac.abort();
  }, [path, mountAlias, docKey, expandedDocKey, initialContent, readLimitBytes, client, transport]);

  const checkExternalDiskChange = useCallback(async () => {
    if (initialContent !== undefined || saving || effectiveTruncated) return;
    try {
      const res = await client.readWorkspaceTextFile(path, { alias: mountAlias, maxBytes: readLimitBytes, transport });
      if (res.truncated) return;
      const result = editorBufferStore.applyExternalDiskRead(docKey, res.content, res.sizeBytes);
      if (result.status === "reloaded" && result.entry) {
        setContent(result.entry.content);
        setSavedContent(result.entry.savedContent);
        setFileMeta({ sizeBytes: result.entry.sizeBytes, truncated: result.entry.truncated });
        setDiskConflict(null);
      } else if (result.status === "conflict" && result.entry) {
        setDiskConflict(result.entry.diskConflict);
      }
    } catch (err) {
      console.debug("[useCodeDocumentBuffer] external disk check skipped:", err);
    }
  }, [client, docKey, effectiveTruncated, initialContent, mountAlias, path, readLimitBytes, saving, transport]);

  useEffect(() => {
    if (initialContent !== undefined) return;
    const normPath = normalizeEditorRelPath(path);
    const unsubFiles = editorBufferStore.subscribeFilesChanged((changed) => {
      if (!changed || changed.length === 0 || changed.includes(normPath)) void checkExternalDiskChange();
    });
    const onFocus = (): void => { void checkExternalDiskChange(); };
    window.addEventListener("focus", onFocus);
    return () => { unsubFiles(); window.removeEventListener("focus", onFocus); };
  }, [checkExternalDiskChange, initialContent, path]);

  useEffect(() => {
    if (resolvedReadonly) return;
    const normPath = normalizeEditorRelPath(path);
    return editorBufferStore.registerInsertTextHandler(({ text, filePath }) => {
      if (filePath && normalizeEditorRelPath(filePath) !== normPath) return false;
      const lines = contentRef.current.split(/\r?\n/);
      const insertIdx = Math.max(0, Math.min(lines.length, cursorRef.current.endLine));
      const next = [...lines.slice(0, insertIdx), text, ...lines.slice(insertIdx)].join("\n");
      setContent(next);
      onNotify?.(L(`已插入代码至 ${path} 第 ${insertIdx + 1} 行`, `Inserted snippet into ${path} at line ${insertIdx + 1}`), "success");
      return true;
    });
  }, [L, cursorRef, resolvedReadonly, onNotify, path]);

  const handleSave = useCallback(async () => {
    if (resolvedReadonly || saving) return;
    const latest = contentRef.current;
    setSaving(true);
    setError(null);
    try {
      await client.writeWorkspaceTextFile(path, latest, { alias: mountAlias });
      setSavedContent(latest);
      setDiskConflict(null);
      if (initialContent === undefined) editorBufferStore.markSaved(docKey, latest);
      onFileSaved?.(path);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      onNotify?.(msg, "error");
    } finally {
      setSaving(false);
    }
  }, [resolvedReadonly, saving, client, path, mountAlias, initialContent, docKey, onFileSaved, onNotify]);

  const resolveDiskConflict = useCallback((action: "reload" | "keep") => {
    const resolved = editorBufferStore.resolveConflict(docKey, action);
    if (action === "reload" && resolved) {
      setContent(resolved.content);
      setSavedContent(resolved.savedContent);
    }
    setDiskConflict(null);
  }, [docKey]);

  useEffect(() => {
    if (!autoSaveEnabled || resolvedReadonly || effectiveTruncated || loading || saving || diskConflict) return;
    if (content === savedContent) return;
    const timer = setTimeout(() => { void handleSave(); }, 1200);
    return () => clearTimeout(timer);
  }, [autoSaveEnabled, content, diskConflict, resolvedReadonly, handleSave, effectiveTruncated, loading, savedContent, saving]);

  return {
    docKey, content, setContent, savedContent, fileMeta, diskConflict, loading, saving, error,
    autoSaveEnabled, toggleAutoSave, contentRef, handleSave, resolveDiskConflict, onDirtyChange,
  };
}
