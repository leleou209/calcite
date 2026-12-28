/**
 * Shared buffer, dirty-tracking, two-way `CodeDocumentSurface` sync, and `Ctrl+S` save lifecycle
 * for all 4 rich document surfaces (Markdown, CSV/TSV, Structured Data, Visual SVG/HTML).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { CodeDocumentSurfaceProps } from "./CodeDocumentSurface.tsx";
import {
  attachWindowSaveShortcut,
  editorBufferStore,
  makeEditorBufferKey,
  persistEditorSurfaceText,
  type EditorBufferEntry,
  type EditorDiskConflict,
} from "./editor-buffer-store.ts";
import { evaluateRichContentPush, resolveActiveRichDiskConflict } from "./round5-ux-helpers.ts";

export { evaluateRichContentPush, resolveActiveRichDiskConflict };

export interface UseRichDocumentSurfaceOptions {
  codeProps: Pick<
    CodeDocumentSurfaceProps,
    "path" | "mountAlias" | "initialContent" | "readonly" | "client" | "onDirtyChange" | "onContentChange" | "onFileSaved" | "onNotify"
  >;
  saveSuccessMessage: string;
  /** Whether window-level Ctrl+S shortcut should be active (default: true). */
  shortcutEnabled?: boolean;
  /** Optional predicate to trigger Ctrl+S even when dirty is false (e.g. uncommitted inline cell edit). */
  hasPendingEdits?: () => boolean;
  /** Optional hook called right before saving to flush pending edits and return latest text. */
  beforeSave?: () => string;
}

function readInitialRichContent(docKey: string, initialContent?: string): string {
  if (initialContent !== undefined) return initialContent;
  const cached = editorBufferStore.get(docKey);
  if (!cached || (cached.stale && (cached.truncated || cached.content === cached.savedContent))) return "";
  return cached.content;
}

export function useRichDocumentSurface(opts: UseRichDocumentSurfaceOptions) {
  const { codeProps, shortcutEnabled = true } = opts;
  const { path, mountAlias, initialContent, readonly, client } = codeProps;
  const docKey = makeEditorBufferKey(mountAlias || "workspace", path);

  const [liveContent, setLiveContent] = useState(() => readInitialRichContent(docKey, initialContent));
  const [syncState, setSyncState] = useState<{ content: string; rev: number } | undefined>(undefined);
  const [dirty, setDirty] = useState(() => initialContent === undefined && editorBufferStore.hasDirty(docKey));
  const [diskConflict, setDiskConflict] = useState<EditorDiskConflict | null>(
    () => (initialContent === undefined ? editorBufferStore.get(docKey)?.diskConflict ?? null : null),
  );
  const [saving, setSaving] = useState(false);

  const optsRef = useRef(opts);
  optsRef.current = opts;
  const liveContentRef = useRef(liveContent);
  liveContentRef.current = liveContent;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const diskConflictRef = useRef(diskConflict);
  diskConflictRef.current = diskConflict;
  const savingRef = useRef(false);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const prevDocKeyRef = useRef(docKey);

  useEffect(() => {
    if (prevDocKeyRef.current === docKey) return;
    prevDocKeyRef.current = docKey;
    const nextContent = readInitialRichContent(docKey, initialContent);
    const nextDirty = initialContent === undefined && editorBufferStore.hasDirty(docKey);
    const nextConflict = initialContent === undefined ? editorBufferStore.get(docKey)?.diskConflict ?? null : null;
    liveContentRef.current = nextContent;
    dirtyRef.current = nextDirty;
    diskConflictRef.current = nextConflict;
    setLiveContent(nextContent);
    setSyncState(undefined);
    setDirty(nextDirty);
    setDiskConflict(nextConflict);
  }, [docKey, initialContent]);

  useEffect(() => {
    if (initialContent !== undefined) {
      diskConflictRef.current = null;
      setDiskConflict(null);
      return;
    }
    const syncFromEntry = (entry: EditorBufferEntry | null | undefined) => {
      const nextConflict = entry?.diskConflict ?? null;
      diskConflictRef.current = nextConflict;
      setDiskConflict((prev) => (prev === nextConflict ? prev : nextConflict));
      if (!entry) return;
      const nextDirty = !entry.truncated && entry.content !== entry.savedContent;
      if (nextDirty !== dirtyRef.current) {
        dirtyRef.current = nextDirty;
        setDirty(nextDirty);
        optsRef.current.codeProps.onDirtyChange?.(nextDirty);
      }
      if (entry.content !== liveContentRef.current) {
        liveContentRef.current = entry.content;
        setLiveContent(entry.content);
      }
    };
    syncFromEntry(editorBufferStore.get(docKey));
    return editorBufferStore.subscribeKey(docKey, syncFromEntry);
  }, [docKey, initialContent]);

  const handleContentChange = useCallback((next: string) => {
    liveContentRef.current = next;
    setLiveContent(next);
    optsRef.current.codeProps.onContentChange?.(next);
  }, []);

  const handleDirtyChange = useCallback((nextDirty: boolean) => {
    dirtyRef.current = nextDirty;
    setDirty(nextDirty);
    optsRef.current.codeProps.onDirtyChange?.(nextDirty);
  }, []);

  const pushRichContent = useCallback((next: string): string => {
    const cached = initialContent === undefined ? editorBufferStore.get(docKey) : undefined;
    const savedBaseline = cached ? cached.savedContent : (initialContent ?? liveContentRef.current);
    const currentlyDirty = dirtyRef.current || (initialContent === undefined && editorBufferStore.hasDirty(docKey));
    const verdict = evaluateRichContentPush({
      next,
      currentLive: liveContentRef.current,
      savedBaseline,
      currentlyDirty,
    });
    if (verdict.skip) return liveContentRef.current;
    liveContentRef.current = verdict.effectiveNext;
    dirtyRef.current = verdict.nextDirty;
    setLiveContent(verdict.effectiveNext);
    setSyncState((prev) => ({ content: verdict.effectiveNext, rev: (prev?.rev ?? 0) + 1 }));
    setDirty(verdict.nextDirty);
    if (initialContent === undefined) editorBufferStore.setDraft(docKey, verdict.effectiveNext);
    optsRef.current.codeProps.onDirtyChange?.(verdict.nextDirty);
    optsRef.current.codeProps.onContentChange?.(verdict.effectiveNext);
    return verdict.effectiveNext;
  }, [docKey, initialContent]);

  const resolveDiskConflict = useCallback((action: "reload" | "keep") => {
    const resolved = editorBufferStore.resolveConflict(docKey, action);
    diskConflictRef.current = null;
    setDiskConflict(null);
    if (action === "reload" && resolved) {
      liveContentRef.current = resolved.content;
      dirtyRef.current = false;
      setLiveContent(resolved.content);
      setDirty(false);
      optsRef.current.codeProps.onDirtyChange?.(false);
      optsRef.current.codeProps.onContentChange?.(resolved.content);
    }
  }, [docKey]);

  const handleSave = useCallback(async () => {
    if (readonly || savingRef.current) return;
    const activeConflict = resolveActiveRichDiskConflict(docKey, diskConflictRef.current, initialContent === undefined);
    if (activeConflict) {
      diskConflictRef.current = activeConflict;
      setDiskConflict(activeConflict);
      optsRef.current.codeProps.onNotify?.(
        "磁盘文件已被外部修改，请先在上方冲突条选择「加载磁盘最新版」或「保留我的草稿」后再保存",
        "warn",
      );
      return;
    }
    const latest = optsRef.current.beforeSave ? optsRef.current.beforeSave() : liveContentRef.current;
    savingRef.current = true;
    setSaving(true);
    try {
      const ok = await persistEditorSurfaceText({
        docKey,
        path,
        mountAlias,
        content: latest,
        trackBuffer: initialContent === undefined,
        writeText: (p, c, o) => client.writeWorkspaceTextFile(p, c, o),
      });
      if (!ok) return;
      dirtyRef.current = false;
      setDirty(false);
      optsRef.current.codeProps.onDirtyChange?.(false);
      optsRef.current.codeProps.onFileSaved?.(path);
      optsRef.current.codeProps.onNotify?.(optsRef.current.saveSuccessMessage, "success");
    } catch (err) {
      optsRef.current.codeProps.onNotify?.(err instanceof Error ? err.message : String(err), "error");
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [client, docKey, initialContent, mountAlias, path, readonly]);

  const saveShortcutRef = useRef(() => {
    if (dirtyRef.current || optsRef.current.hasPendingEdits?.()) void handleSave();
  });
  saveShortcutRef.current = () => {
    if (dirtyRef.current || optsRef.current.hasPendingEdits?.()) void handleSave();
  };

  useEffect(
    () => attachWindowSaveShortcut(() => surfaceRef.current, () => shortcutEnabled && !readonly, () => saveShortcutRef.current()),
    [readonly, shortcutEnabled],
  );

  return {
    docKey, surfaceRef, liveContent, liveContentRef, syncState, dirty, dirtyRef, diskConflict, saving,
    handleContentChange, handleDirtyChange, pushRichContent, resolveDiskConflict, handleSave,
  };
}
