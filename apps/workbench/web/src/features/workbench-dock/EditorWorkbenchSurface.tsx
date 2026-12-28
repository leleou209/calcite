/**
 * Calcite Editor Workbench Surface (`EditorWorkbenchSurface`).
 *
 * Hosts all multi-open files, Git/worktree diffs, media, Excalidraw boards, and node scripts
 * inside `[编辑器]` with a visually unmistakable flat-underline Document Strip (recessed 32px
 * matte ribbon + monospace color-coded file micro-badges + inline `+ 新建文件` + 50/50 split).
 */
import { Suspense, lazy, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { buildMountRawUrl } from "../../api/client/helpers.ts";
import type { DaemonTransport } from "../../api/transport.ts";
import type { WorkspaceEditorConfig, WorkspaceIdeClient } from "../../api/workspace-ide-client.ts";
import { useConfirmDialog } from "../../components/ConfirmAction.tsx";
import { UiIcon } from "../../components/icons.tsx";
import type { EditorExternalTarget, EditorFileOpenRequest, EditorTabKind } from "../../components/WorkbenchEditorModal.tsx";
import type { SelectionCaptureInput, SelectionDraftState, SelectionRef } from "../../lib/conversation-annotations.ts";
import { useHorizontalWheelStrip } from "../../lib/horizontal-wheel-scroll.ts";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import type { PersistedDocViewState } from "../../lib/workbench-tab-persistence.ts";
import type { InteractionStore } from "../../store/interaction-store.ts";
import type { Prefab, Topology } from "../../types.ts";
import { EditorContextMenu } from "../editor-kernels/EditorContextMenu.tsx";
import { EditorStripOverflowMenu } from "../editor-kernels/EditorStripOverflowMenu.tsx";
import type { CodeInsertFilePayload, CodeSelectionPayload } from "./CodeDocumentSurface.tsx";
import { editorBufferStore } from "./editor-buffer-store.ts";
import {
  resolveEditorDocBadge,
  validateNewEditorFilePath,
  type EditorDocStripState,
  type EditorDocumentEntry,
} from "./editor-doc-strip-state.ts";
import {
  buildEditorDocTabContextMenuItems,
  copyRelativePathToClipboard,
  selectClosableOtherDocs,
  selectClosableRightDocs,
} from "./editor-tab-context-menu.ts";
import { detectEditorSurfaceFlavor } from "./editor-tab-helpers.ts";
import { EditorWelcomeStudio } from "./EditorWelcomeStudio.tsx";
import { buildActiveEditorDocContextPatch } from "./editor-ux-helpers.ts";
import { findCanvasNodesReferencingFile, formatSaveAllSummary, saveAllDirtyEditorDocs } from "./round5-ux-helpers.ts";
import { workbenchContextBus } from "../../shell/workbench-context-bus.ts";
import "../../styles/05-features/calcite-dockview.css";

const LazyCodeDocumentSurface = lazy(() => import("./CodeDocumentSurface.tsx").then((m) => ({ default: m.CodeDocumentSurface })));
const LazyDiffDocumentSurface = lazy(() => import("./DiffDocumentSurface.tsx").then((m) => ({ default: m.DiffDocumentSurface })));
const LazyMarkdownDocumentSurface = lazy(() => import("./MarkdownDocumentSurface.tsx").then((m) => ({ default: m.MarkdownDocumentSurface })));
const LazyStructuredDataSurface = lazy(() => import("./StructuredDataSurface.tsx").then((m) => ({ default: m.StructuredDataSurface })));
const LazyCsvTableDocumentSurface = lazy(() => import("./CsvTableDocumentSurface.tsx").then((m) => ({ default: m.CsvTableDocumentSurface })));
const LazyVisualMarkupDocumentSurface = lazy(() => import("./VisualMarkupAndBinarySurfaces.tsx").then((m) => ({ default: m.VisualMarkupDocumentSurface })));
const LazyBinaryFileDocumentSurface = lazy(() => import("./VisualMarkupAndBinarySurfaces.tsx").then((m) => ({ default: m.BinaryFileDocumentSurface })));
const LazyNodeDocumentSurface = lazy(() => import("./NodeDocumentSurface.tsx").then((m) => ({ default: m.NodeDocumentSurface })));
const LazyOfficeStudioPane = lazy(() => import("../../components/OfficeStudioPane.tsx").then((m) => ({ default: m.OfficeStudioPane })));
const LazyWorkbenchEditorModal = lazy(() => import("../../components/WorkbenchEditorModal.tsx").then((m) => ({ default: m.WorkbenchEditorModal })));

export interface EditorWorkbenchSurfaceProps {
  stripState: EditorDocStripState;
  onFocusDoc: (docId: string) => void;
  onOpenFile: (path: string, opts?: { line?: number; mountAlias?: string; readonly?: boolean }) => void;
  onOpenDiff: (path: string, staged?: boolean) => void;
  onCloseDoc: (docId: string) => void;
  onCloseOtherDocs?: (keepId: string) => void;
  onCloseRightDocs?: (pivotId: string) => void;
  onCloseAllDocs?: () => void;
  onTogglePinDoc?: (docId: string) => void;
  onReorderDocs?: (fromId: string, toId: string) => void;
  onToggleSplit?: (targetDocId?: string) => void;
  onClearSplit?: () => void;
  onDocDirtyChange?: (docId: string, dirty: boolean) => void;
  docViews?: Record<string, PersistedDocViewState>;
  onUpdateDocView?: (docId: string, patch: Partial<PersistedDocViewState>) => void;
  onCreateNewFile?: (relPath: string, initialContent?: string) => Promise<void> | void;
  client: WorkspaceIdeClient;
  transport: DaemonTransport;
  topology: Topology | null;
  prefabs: Prefab[];
  interactionStore: InteractionStore;
  baseUrl?: string;
  authToken?: string;
  mediaTicket?: string;
  workspaceDir?: string;
  editorConfig?: Partial<WorkspaceEditorConfig>;
  externalTarget?: EditorExternalTarget | null;
  onRefresh: () => Promise<void>;
  onOpenQuickOpen?: () => void;
  onOpenResourcesSidebar?: () => void;
  onOpenSearchSidebar?: () => void;
  onFileSaved?: (path: string) => void;
  onStageDiff?: (path: string) => void | Promise<void>;
  onUnstageDiff?: (path: string) => void | Promise<void>;
  onDiscardDiff?: (path: string) => void | Promise<void>;
  onSendSelectionToAssistant?: (payload: CodeSelectionPayload) => void;
  onInsertFileToCanvas?: (payload: CodeInsertFilePayload) => void;
  onNotify?: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
  annotationDraft?: SelectionDraftState;
  annotationScopeUnbound?: boolean;
  annotationThreadTitle?: string;
  onAddSelection?: (capture: SelectionCaptureInput) => void;
  onRemoveSelection?: (id: string) => void;
  onUndoSelection?: () => void;
  onUpdateSelectionInstruction?: (id: string, instruction: string) => void;
  onInspectSelection?: (item: SelectionRef) => void;
  onGoToConversation?: () => void;
}

const AUDIO_EXT_RE = /\.(mp3|wav|ogg|m4a|flac)$/i;

function buildStarterFileContent(relPath: string): string {
  const lower = relPath.toLowerCase();
  if (/\.excalidraw$/i.test(lower)) return `${JSON.stringify({ type: "excalidraw", version: 2, source: "calcite", elements: [], appState: {} }, null, 2)}\n`;
  return /\.json$/i.test(lower) ? "{\n}\n" : "";
}

function buildModalRequestForDoc(doc: EditorDocumentEntry): EditorFileOpenRequest | null {
  if (doc.mode !== "file" || !doc.relPath) return null;
  const fileName = doc.fileName || doc.title;
  const flavor = doc.flavor ?? detectEditorSurfaceFlavor(fileName);
  if (flavor !== "image" && flavor !== "media" && flavor !== "excalidraw") return null;
  const kind: EditorTabKind = flavor === "image" ? "image" : flavor === "excalidraw" ? "excalidraw" : (doc.mimeType?.startsWith("audio/") || AUDIO_EXT_RE.test(fileName) ? "audio" : "video");
  return {
    nonce: doc.lineNonce ?? 1, kind, title: fileName, alias: doc.mountAlias || "workspace", relativePath: doc.relPath,
    ...(doc.uri ? { uri: doc.uri } : {}), ...(doc.mimeType ? { mimeType: doc.mimeType } : {}),
    ...(doc.sizeBytes !== undefined ? { sizeBytes: doc.sizeBytes } : {}), ...(doc.readonly ? { readonly: true } : {}),
  };
}

export function EditorWorkbenchSurface(props: EditorWorkbenchSurfaceProps) {
  const {
    stripState, onFocusDoc, onOpenFile, onOpenDiff, onCloseDoc, onCloseOtherDocs, onCloseRightDocs, onCloseAllDocs,
    onTogglePinDoc, onReorderDocs, onToggleSplit, onClearSplit, onDocDirtyChange, docViews, onUpdateDocView, onCreateNewFile, client, transport, topology,
    prefabs, interactionStore, baseUrl = "", authToken, mediaTicket, editorConfig, externalTarget,
    onRefresh, onOpenQuickOpen, onOpenResourcesSidebar, onOpenSearchSidebar, onFileSaved,
    onStageDiff, onUnstageDiff, onDiscardDiff, onSendSelectionToAssistant, onInsertFileToCanvas, onNotify,
  } = props;

  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const confirmDialog = useConfirmDialog();
  const [newFileBarOpen, setNewFileBarOpen] = useState(false);
  const [newFileName, setNewFileName] = useState("");
  const [newFileBusy, setNewFileBusy] = useState(false);
  const [newFileError, setNewFileError] = useState<string | null>(null);
  const [zenFocus, setZenFocus] = useState(false);
  const [savingAll, setSavingAll] = useState(false);
  const [tabCtxMenu, setTabCtxMenu] = useState<{ open: boolean; x: number; y: number; docId: string | null }>({ open: false, x: 0, y: 0, docId: null });
  const composingRef = useRef(false);
  const refCycleIdxRef = useRef(0);

  useEffect(() => { if (stripState.docs.length === 0 && zenFocus) setZenFocus(false); }, [stripState.docs.length, zenFocus]);

  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape" && zenFocus) {
        e.preventDefault();
        setZenFocus(false);
      } else if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === "z" && stripState.docs.length > 0) {
        e.preventDefault();
        setZenFocus((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [zenFocus, stripState.docs.length]);

  const activeDoc = useMemo<EditorDocumentEntry | null>(
    () => (stripState.docs.length === 0 ? null : stripState.docs.find((d) => d.id === stripState.activeDocId) ?? stripState.docs[0] ?? null),
    [stripState.docs, stripState.activeDocId],
  );
  const splitDoc = useMemo<EditorDocumentEntry | null>(
    () => (!stripState.splitDocId || !activeDoc || stripState.splitDocId === activeDoc.id ? null : stripState.docs.find((d) => d.id === stripState.splitDocId) ?? null),
    [stripState.docs, stripState.splitDocId, activeDoc],
  );
  const { ref: docStripTabsRef, canScrollLeft: docCanScrollLeft, canScrollRight: docCanScrollRight, overflowing: docOverflowing, scrollByStep: scrollDocsByStep } = useHorizontalWheelStrip<HTMLDivElement>(activeDoc?.id, stripState.docs.length);
  const effectiveBaseUrl = baseUrl || client.getBaseUrl();
  const canvasRefs = useMemo(
    () => (activeDoc?.mode === "file" ? findCanvasNodesReferencingFile(topology, activeDoc.relPath || activeDoc.path, activeDoc.mountAlias) : []),
    [topology, activeDoc],
  );
  useEffect(() => { refCycleIdxRef.current = 0; const patch = buildActiveEditorDocContextPatch(activeDoc); if (patch) workbenchContextBus.publish(patch); else workbenchContextBus.clear(); }, [activeDoc]);
  useEffect(() => () => { workbenchContextBus.clear(); }, []);
  const handleJumpCanvasRef = () => {
    if (canvasRefs.length === 0) return;
    const idx = refCycleIdxRef.current % canvasRefs.length;
    refCycleIdxRef.current = idx + 1;
    const target = canvasRefs[idx]!;
    window.dispatchEvent(new CustomEvent("calcite:focus-node", { detail: { nodeUid: target.uid } }));
    if (canvasRefs.length > 1) onNotify?.(L(`已定位画布节点「${target.label}」(${idx + 1}/${canvasRefs.length})`, `Focused node "${target.label}" (${idx + 1}/${canvasRefs.length})`), "info");
  };
  const handleSaveAllDirty = async () => {
    if (savingAll) return;
    setSavingAll(true);
    try {
      const res = await saveAllDirtyEditorDocs({ docs: stripState.docs, client, onDocSaved: onFileSaved, onDocDirtyChange });
      const summary = formatSaveAllSummary(res, locale);
      onNotify?.(summary.message, summary.tone);
    } finally { setSavingAll(false); }
  };

  const guardDirtyClose = (dirtyDocs: EditorDocumentEntry[], onConfirm: () => void) => {
    if (dirtyDocs.length === 0) { onConfirm(); return; }
    const names = dirtyDocs.slice(0, 3).map((d) => L(`「${d.title}」`, `"${d.title}"`)).join(L("、", ", "));
    const extra = dirtyDocs.length > 3 ? L(` 等 ${dirtyDocs.length} 份`, ` (+${dirtyDocs.length - 3})`) : "";
    confirmDialog.ask({
      title: L("放弃未保存更改？", "Discard Unsaved Changes?"),
      message: L(`${names}${extra} 有未保存改动，关闭后将丢失。`, `${names}${extra} has unsaved changes that will be lost.`),
      confirmLabel: L("放弃并关闭", "Discard & Close"), cancelLabel: L("取消", "Cancel"), tone: "danger", onConfirm,
    });
  };
  const requestCloseDoc = (id: string) => guardDirtyClose(stripState.docs.filter((d) => d.id === id && d.dirty), () => { editorBufferStore.evictDocs(stripState.docs.filter((d) => d.id === id)); onCloseDoc(id); });
  const requestCloseOtherDocs = (keepId: string) => { const closing = selectClosableOtherDocs(stripState.docs, keepId); guardDirtyClose(closing.filter((d) => d.dirty), () => { editorBufferStore.evictDocs(closing); onCloseOtherDocs?.(keepId); }); };
  const requestCloseRightDocs = (pivotId: string) => { const closing = selectClosableRightDocs(stripState.docs, pivotId); guardDirtyClose(closing.filter((d) => d.dirty), () => { editorBufferStore.evictDocs(closing); onCloseRightDocs?.(pivotId); }); };
  const requestCloseAllDocs = () => guardDirtyClose(stripState.docs.filter((d) => d.dirty), () => { editorBufferStore.clearAll(); onCloseAllDocs?.(); });
  const ctxMenuDoc = useMemo(() => (tabCtxMenu.docId ? stripState.docs.find((d) => d.id === tabCtxMenu.docId) ?? null : null), [tabCtxMenu.docId, stripState.docs]);
  const tabCtxItems = useMemo(() => (
    ctxMenuDoc ? buildEditorDocTabContextMenuItems({
      doc: ctxMenuDoc, docs: stripState.docs, activeDocId: activeDoc?.id ?? null, splitDocId: splitDoc?.id ?? null, locale,
      onTogglePin: onTogglePinDoc, onToggleSplit, onOpenDiff: (p) => onOpenDiff(p, false),
      onCopyRelativePath: (p) => { void copyRelativePathToClipboard(p).then((ok) => onNotify?.(ok ? L(`已复制路径 ${p}`, `Copied ${p}`) : L("无法写入剪贴板", "Clipboard unavailable"), ok ? "success" : "warn")); },
      onCloseDoc: requestCloseDoc, onCloseOtherDocs: onCloseOtherDocs ? requestCloseOtherDocs : undefined,
      onCloseRightDocs: onCloseRightDocs ? requestCloseRightDocs : undefined, onCloseAllDocs: onCloseAllDocs ? requestCloseAllDocs : undefined,
    }) : []
  ), [ctxMenuDoc, stripState.docs, activeDoc?.id, splitDoc?.id, locale, onTogglePinDoc, onToggleSplit, onOpenDiff, onNotify, onCloseOtherDocs, onCloseRightDocs, onCloseAllDocs]);

  const handleConfirmNewFile = async () => {
    if (newFileBusy) return;
    const verdict = validateNewEditorFilePath(newFileName);
    if (!verdict.ok) {
      setNewFileError(
        verdict.reason === "empty"
          ? L("请输入相对文件路径，例如 notes/draft.md", "Enter a relative file path, e.g. notes/draft.md")
          : verdict.reason === "traversal"
            ? L("文件路径不允许包含 .. 或空段", "Path cannot contain '..' or empty segments")
            : L("文件名包含非法字符", "Filename contains unsupported characters"),
      );
      return;
    }
    setNewFileBusy(true);
    setNewFileError(null);
    const isOfficeStarter = /\.(docx|xlsx|pptx|pdf|odt|rtf)$/i.test(verdict.relPath);
    const starter = isOfficeStarter ? "" : buildStarterFileContent(verdict.relPath);
    try {
      if (isOfficeStarter) await client.createOfficeStarter({ path: verdict.relPath });
      else if (onCreateNewFile) await onCreateNewFile(verdict.relPath, starter);
      else await client.writeWorkspaceTextFile(verdict.relPath, starter);
      onOpenFile(verdict.relPath);
      onFileSaved?.(verdict.relPath);
      onNotify?.(L(`已创建 ${verdict.relPath}`, `Created ${verdict.relPath}`), "success");
      setNewFileName("");
      setNewFileBarOpen(false);
    } catch (err) {
      setNewFileError(err instanceof Error ? err.message : String(err));
    } finally {
      setNewFileBusy(false);
    }
  };

  const handleNewFileKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      setNewFileBarOpen(false);
      setNewFileError(null);
    } else if (e.key === "Enter" && !composingRef.current && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      void handleConfirmNewFile();
    }
  };

  const loadingFallback = (
    <div className="ide-empty-state" data-testid="editor-tab-loading">
      <UiIcon name="refresh" size={18} />
      <p className="ide-empty-desc">{L("正在加载编辑器视图...", "Loading editor surface...")}</p>
    </div>
  );

  const renderInlineModal = (openRequest: EditorFileOpenRequest | null, selectedNodeId: string | undefined, onClose: () => void, keyId: string) => (
    <Suspense key={keyId} fallback={loadingFallback}>
      <LazyWorkbenchEditorModal
        open inline onClose={onClose} topology={topology} prefabs={prefabs}
        selectedNode={selectedNodeId && topology ? topology.nodes[selectedNodeId] : undefined}
        transport={transport} baseUrl={baseUrl || client.getBaseUrl()} authToken={authToken}
        mediaTicket={mediaTicket} interactionStore={interactionStore} onRefresh={onRefresh}
        openRequest={openRequest} externalTarget={externalTarget}
        annotationDraft={props.annotationDraft} annotationScopeUnbound={props.annotationScopeUnbound}
        annotationThreadTitle={props.annotationThreadTitle} onAddSelection={props.onAddSelection}
        onRemoveSelection={props.onRemoveSelection} onUndoSelection={props.onUndoSelection}
        onUpdateSelectionInstruction={props.onUpdateSelectionInstruction}
        onInspectSelection={props.onInspectSelection} onGoToConversation={props.onGoToConversation}
      />
    </Suspense>
  );

  const renderDocSurface = (doc: EditorDocumentEntry, suppressContextPublish = false) => {
    if (doc.mode === "file") {
      const relPath = doc.relPath || "";
      const mountAlias = doc.mountAlias || "workspace";
      const flavor = doc.flavor ?? detectEditorSurfaceFlavor(doc.fileName || relPath);
      const commonCodeProps = {
        path: relPath, mountAlias, readonly: doc.readonly, suppressContextPublish,
        targetLine: doc.line, targetNonce: doc.lineNonce, client, transport,
        editorConfig, topology,
        onDirtyChange: onDocDirtyChange ? (dirty: boolean) => onDocDirtyChange(doc.id, dirty) : undefined,
        onFileSaved,
        onOpenFileAtLine: (nextPath: string, line?: number) => onOpenFile(nextPath, { line, mountAlias: doc.mountAlias }),
        onOpenDiffForFile: (diffPath: string) => onOpenDiff(diffPath, false),
        onSendSelectionToAssistant,
        onInsertFileToCanvas,
        onNotify,
      };
      const viewProps = {
        persistedView: docViews?.[doc.id],
        onPersistedViewChange: onUpdateDocView ? (patch: Partial<PersistedDocViewState>) => onUpdateDocView(doc.id, patch) : undefined,
      };
      if (flavor === "markdown") return <Suspense key={doc.id} fallback={loadingFallback}><LazyMarkdownDocumentSurface {...commonCodeProps} {...viewProps} baseUrl={effectiveBaseUrl} mediaTicket={mediaTicket} initialView="preview" /></Suspense>;
      if (flavor === "structured") return <Suspense key={doc.id} fallback={loadingFallback}><LazyStructuredDataSurface {...commonCodeProps} {...viewProps} initialView="tree" /></Suspense>;
      if (flavor === "csv") return <Suspense key={doc.id} fallback={loadingFallback}><LazyCsvTableDocumentSurface {...commonCodeProps} {...viewProps} initialView="table" /></Suspense>;
      if (flavor === "svg" || flavor === "html") return <Suspense key={doc.id} fallback={loadingFallback}><LazyVisualMarkupDocumentSurface {...commonCodeProps} {...viewProps} baseUrl={effectiveBaseUrl} mediaTicket={mediaTicket} initialView="preview" /></Suspense>;
      if (flavor === "binary") {
        const localDiskPath = mountAlias === "workspace" && props.workspaceDir ? `${props.workspaceDir.replace(/[\\/]+$/, "")}/${relPath.replace(/^\/+/, "")}` : undefined;
        return <Suspense key={doc.id} fallback={loadingFallback}><LazyBinaryFileDocumentSurface path={relPath} mountAlias={mountAlias} sizeBytes={doc.sizeBytes} localDiskPath={localDiskPath} baseUrl={effectiveBaseUrl} authToken={authToken} mediaTicket={mediaTicket} client={client} onNotify={onNotify} /></Suspense>;
      }
      if (flavor === "pdf" || flavor === "office") {
        return (
          <Suspense key={doc.id} fallback={loadingFallback}>
            <LazyOfficeStudioPane
              title={doc.fileName || doc.title} alias={mountAlias} relativePath={relPath}
              uri={doc.uri} readonly={doc.readonly}
              rawUrl={buildMountRawUrl(effectiveBaseUrl, mountAlias, relPath, mediaTicket)}
              baseUrl={effectiveBaseUrl} authToken={authToken} transport={transport} client={client}
              onDirtyChange={onDocDirtyChange ? (dirty) => onDocDirtyChange(doc.id, dirty) : undefined}
              onFileSaved={onFileSaved} onOpenFile={onOpenFile} onAddSelection={props.onAddSelection}
              onOpenExtractedMarkdown={(_mdTitle, mdAlias, mdRel) => onOpenFile(mdRel, { mountAlias: mdAlias })}
              onNotify={onNotify ?? (() => undefined)}
              {...viewProps}
            />
          </Suspense>
        );
      }
      if (flavor === "code") {
        return (
          <Suspense key={doc.id} fallback={loadingFallback}>
            <LazyCodeDocumentSurface {...commonCodeProps} />
          </Suspense>
        );
      }
    }
    if (doc.mode === "diff") {
      return (
        <Suspense key={doc.id} fallback={loadingFallback}>
          <LazyDiffDocumentSurface
            path={doc.path || doc.relPath || ""} title={doc.title} staged={Boolean(doc.staged)} suppressContextPublish={suppressContextPublish} client={client}
            onOpenFile={(filePath, line) => onOpenFile(filePath, { line })}
            onStage={onStageDiff} onUnstage={onUnstageDiff} onDiscard={onDiscardDiff}
            onClose={() => requestCloseDoc(doc.id)}
          />
        </Suspense>
      );
    }
    if (doc.mode === "node" && doc.nodeUid) {
      return <Suspense key={doc.id} fallback={loadingFallback}><LazyNodeDocumentSurface nodeUid={doc.nodeUid} topology={topology} prefabs={prefabs} transport={transport} suppressContextPublish={suppressContextPublish} onDirtyChange={onDocDirtyChange ? (dirty) => onDocDirtyChange(doc.id, dirty) : undefined} onRefresh={onRefresh} onNotify={onNotify} /></Suspense>;
    }
    return renderInlineModal(buildModalRequestForDoc(doc), undefined, () => requestCloseDoc(doc.id), doc.id);
  };

  const splitBadge = splitDoc ? resolveEditorDocBadge(splitDoc) : null;

  return (
    <div
      className={`wb-builtin-tab-host editor-wb-surface${zenFocus ? " is-zen-focus" : ""}`}
      data-testid="builtin-tab-editor"
      data-doc-count={stripState.docs.length}
      data-split-active={splitDoc ? "true" : "false"}
      data-zen-focus={zenFocus ? "true" : "false"}
    >
      {zenFocus && (
        <button
          type="button"
          className="editor-zen-exit-pill"
          data-testid="editor-zen-exit-btn"
          onClick={() => setZenFocus(false)}
        >
          <UiIcon name="minimize" size={12} />
          <span>{L("退出专注 (Esc)", "Exit Zen (Esc)")}</span>
        </button>
      )}
      {/* Row 1: Recessed flat-underline Document Strip (distinct from topbar rounded pills) */}
      <div className="editor-doc-strip" data-testid="editor-doc-strip" role="toolbar" aria-label={L("文档标签栏", "Document Strip")}>
        <div
          className="editor-doc-strip-scroll-shell"
          data-overflowing={docOverflowing ? "true" : undefined}
          data-overflow-left={docCanScrollLeft ? "true" : undefined}
          data-overflow-right={docCanScrollRight ? "true" : undefined}
        >
          {docOverflowing && (
            <button
              type="button"
              className="editor-doc-scroll-btn is-left"
              data-testid="editor-doc-scroll-left"
              disabled={!docCanScrollLeft}
              aria-label={L("向左滚动文档标签", "Scroll document tabs left")}
              title={L("向左滚动文档标签（也可直接滚动鼠标滚轮）", "Scroll document tabs left (or use mouse wheel)")}
              onClick={() => scrollDocsByStep(-1)}
            >
              <UiIcon name="chevron-left" size={12} />
            </button>
          )}
          <div className="editor-doc-strip-tabs calcite-hstrip-scroller doc-strip-scroll" ref={docStripTabsRef} role="tablist">
            {stripState.docs.map((doc) => {
              const badge = resolveEditorDocBadge(doc);
              const isActive = activeDoc?.id === doc.id;
              const isSplit = splitDoc?.id === doc.id;
              return (
                <div
                  key={doc.id} role="tab" tabIndex={0} aria-selected={isActive}
                  draggable
                  onDragStart={(ev) => { ev.dataTransfer.setData("application/calcite-editor-doc-id", doc.id); if (doc.mode === "file" && doc.relPath) { const alias = doc.mountAlias || "workspace"; ev.dataTransfer.setData("application/calcite-mount-item", JSON.stringify({ alias, entry: { name: doc.fileName || doc.title, relativePath: doc.relPath, kind: "file", uri: doc.uri || `mount://${alias}/${doc.relPath}` } })); } ev.dataTransfer.effectAllowed = "copyMove"; }}
                  onDragOver={(ev) => { if (onReorderDocs && ev.dataTransfer.types.includes("application/calcite-editor-doc-id")) { ev.preventDefault(); ev.dataTransfer.dropEffect = "move"; } }}
                  onDrop={(ev) => { const fromId = ev.dataTransfer.getData("application/calcite-editor-doc-id"); if (fromId && fromId !== doc.id) { ev.preventDefault(); onReorderDocs?.(fromId, doc.id); } }}
                  className={`editor-doc-tab${isActive ? " is-active" : ""}${isSplit ? " is-split" : ""}${doc.pinned ? " is-pinned" : ""}`}
                  data-testid={`editor-doc-tab-${doc.id}`} data-active={isActive ? "true" : "false"} data-pinned={doc.pinned ? "true" : "false"}
                  title={doc.subtitle || doc.relPath || doc.path || doc.title}
                  onClick={() => onFocusDoc(doc.id)} onDoubleClick={() => onTogglePinDoc?.(doc.id)}
                  onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); setTabCtxMenu({ open: true, x: e.clientX, y: e.clientY, docId: doc.id }); }}
                  onMouseDown={(e) => { if (e.button === 1 && !doc.pinned) { e.preventDefault(); requestCloseDoc(doc.id); } }}
                  onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onFocusDoc(doc.id); } }}
                >
                  {doc.pinned && <UiIcon name="pin" size={10} />}
                  <span className={`editor-doc-badge tone-${badge.tone}`} data-testid={`editor-doc-badge-${doc.id}`}>{badge.label}</span>
                  <span className="editor-doc-tab-title">{doc.title}</span>
                  {doc.dirty && <span className="editor-doc-dirty-dot" aria-label={L("未保存更改", "Unsaved changes")} />}
                  <button type="button" className="editor-doc-tab-close" data-testid={`editor-doc-close-${doc.id}`} aria-label={doc.pinned ? L(`取消钉选 ${doc.title}`, `Unpin ${doc.title}`) : L(`关闭 ${doc.title}`, `Close ${doc.title}`)} onClick={(e) => { e.stopPropagation(); if (doc.pinned) onTogglePinDoc?.(doc.id); else requestCloseDoc(doc.id); }}>
                    <UiIcon name={doc.pinned ? "pin" : "close"} size={11} />
                  </button>
                </div>
              );
            })}
          </div>
          {docOverflowing && (
            <button
              type="button"
              className="editor-doc-scroll-btn is-right"
              data-testid="editor-doc-scroll-right"
              disabled={!docCanScrollRight}
              aria-label={L("向右滚动文档标签", "Scroll document tabs right")}
              title={L("向右滚动文档标签（也可直接滚动鼠标滚轮）", "Scroll document tabs right (or use mouse wheel)")}
              onClick={() => scrollDocsByStep(1)}
            >
              <UiIcon name="chevron-right" size={12} />
            </button>
          )}
        </div>

        <EditorStripOverflowMenu
          docs={stripState.docs}
          activeDocId={activeDoc?.id ?? null}
          overflowing={docOverflowing}
          L={L}
          onFocusDoc={onFocusDoc}
          onCloseDoc={requestCloseDoc}
          onSaveAllDirty={handleSaveAllDirty}
          savingAll={savingAll}
        />

        <div className="editor-doc-strip-actions">
          {canvasRefs.length > 0 && (
            <button
              type="button"
              className="editor-doc-util-btn is-active"
              data-testid="editor-canvas-ref-pill"
              title={L(`点击跳转画布引用节点：${canvasRefs.map((r) => r.label).join("、")}`, `Jump to Canvas node(s): ${canvasRefs.map((r) => r.label).join(", ")}`)}
              onClick={handleJumpCanvasRef}
            >
              <UiIcon name="workflow" size={11} />
              <span>{L(`引用节点 (${canvasRefs.length})`, `Canvas Refs (${canvasRefs.length})`)}</span>
            </button>
          )}
          <button
            type="button"
            className={`editor-doc-new-btn${newFileBarOpen ? " is-open" : ""}`}
            data-testid="editor-doc-new-file-btn"
            aria-expanded={newFileBarOpen}
            aria-label={L("新建文件", "New File")}
            title={L("新建文件", "New File")}
            onClick={() => { setNewFileBarOpen((prev) => !prev); setNewFileError(null); }}
          >
            <UiIcon name="plus" size={13} />
          </button>
          {stripState.docs.length >= 1 && (
            <button
              type="button"
              className={`editor-doc-util-btn${zenFocus ? " is-active" : ""}`}
              data-testid="editor-zen-toggle-btn"
              aria-pressed={zenFocus}
              title={L("专注阅读/写作 (Alt+Z)", "Zen Focus Mode (Alt+Z)")}
              onClick={() => setZenFocus((prev) => !prev)}
            >
              <UiIcon name={zenFocus ? "minimize" : "maximize"} size={12} />
              <span>{L("专注", "Zen")}</span>
            </button>
          )}
          {stripState.docs.length >= 2 && (
            <>
              {onToggleSplit && (
                <button
                  type="button"
                  className={`editor-doc-util-btn${splitDoc ? " is-active" : ""}`}
                  data-testid="editor-doc-split-toggle"
                  aria-pressed={Boolean(splitDoc)}
                  title={L("并排对比两份文档", "Compare two documents side-by-side")}
                  onClick={() => onToggleSplit()}
                >
                  <UiIcon name="split" size={12} />
                  <span>{L("并排对比", "Split View")}</span>
                </button>
              )}
              {onCloseOtherDocs && activeDoc && (
                <button
                  type="button" className="editor-doc-util-btn" data-testid="editor-doc-close-others"
                  title={L("关闭其他文档", "Close Other Documents")}
                  onClick={() => requestCloseOtherDocs(activeDoc.id)}
                >
                  <span>{L("关闭其他", "Close Others")}</span>
                </button>
              )}
              {onCloseAllDocs && (
                <button
                  type="button" className="editor-doc-util-btn is-icon-only" data-testid="editor-doc-close-all"
                  aria-label={L("全部关闭", "Close All Documents")} title={L("全部关闭", "Close All Documents")}
                  onClick={() => requestCloseAllDocs()}
                >
                  <UiIcon name="x-circle" size={13} />
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {/* Inline lightweight New File Bar */}
      {newFileBarOpen && (
        <div className="editor-new-file-bar" data-testid="editor-new-file-bar">
          <UiIcon name="file-plus" size={13} />
          <input
            type="text" className="editor-new-file-input" data-testid="editor-new-file-name"
            autoFocus value={newFileName} disabled={newFileBusy}
            placeholder={L("输入相对路径，例如 notes/draft.md 或 src/helper.ts", "Relative path, e.g. notes/draft.md or src/helper.ts")}
            onChange={(e) => { setNewFileName(e.target.value); if (newFileError) setNewFileError(null); }}
            onCompositionStart={() => { composingRef.current = true; }}
            onCompositionEnd={() => { composingRef.current = false; }}
            onKeyDown={handleNewFileKeyDown}
          />
          <button
            type="button" className="editor-new-file-confirm" data-testid="editor-new-file-confirm"
            disabled={newFileBusy} onClick={() => void handleConfirmNewFile()}
          >
            <UiIcon name="check" size={12} />
            <span>{newFileBusy ? L("创建中...", "Creating...") : L("创建并打开", "Create")}</span>
          </button>
          <button
            type="button" className="editor-new-file-cancel" data-testid="editor-new-file-cancel"
            disabled={newFileBusy} onClick={() => { setNewFileBarOpen(false); setNewFileError(null); }}
          >
            <UiIcon name="close" size={12} />
          </button>
          {newFileError && (
            <span className="editor-new-file-error" role="alert" data-testid="editor-new-file-error">{newFileError}</span>
          )}
        </div>
      )}

      {/* Row 2: Document Body */}
      {activeDoc && splitDoc ? (
        <div className="editor-doc-split-body" data-testid="editor-doc-split-body">
          <div className="editor-doc-pane is-primary" data-testid="editor-doc-pane-primary">
            {renderDocSurface(activeDoc)}
          </div>
          <div className="editor-doc-pane is-secondary" data-testid="editor-doc-pane-secondary">
            <div className="editor-doc-split-subhead">
              {splitBadge && <span className={`editor-doc-badge tone-${splitBadge.tone}`}>{splitBadge.label}</span>}
              <span className="editor-doc-split-title" title={splitDoc.subtitle || splitDoc.title}>{splitDoc.title}</span>
              <button type="button" className="editor-doc-util-btn" onClick={() => onFocusDoc(splitDoc.id)}>
                <span>{L("设为主视图", "Focus")}</span>
              </button>
              <button
                type="button" className="editor-doc-util-btn is-icon-only" data-testid="editor-doc-split-close"
                aria-label={L("关闭并排对比", "Exit Split View")} title={L("关闭并排对比", "Exit Split View")}
                onClick={() => (onClearSplit ? onClearSplit() : onToggleSplit?.())}
              >
                <UiIcon name="close" size={12} />
              </button>
            </div>
            <div className="editor-doc-pane-content">{renderDocSurface(splitDoc, true)}</div>
          </div>
        </div>
      ) : activeDoc ? (
        <div className="editor-doc-single-body" data-testid="editor-doc-single-body">
          {renderDocSurface(activeDoc)}
        </div>
      ) : externalTarget ? (
        <div className="editor-doc-single-body" data-testid="editor-doc-single-body">
          {renderInlineModal(null, undefined, () => onNotify?.(L("已关闭外部文件预览", "Closed external preview"), "info"), "external-target")}
        </div>
      ) : (
        <EditorWelcomeStudio
          client={client}
          docViews={docViews}
          onOpenFile={onOpenFile}
          onCreateNewFile={onCreateNewFile}
          onTriggerCustomNewFile={() => { setNewFileBarOpen(true); setNewFileError(null); }}
          onOpenQuickOpen={onOpenQuickOpen}
          onOpenResourcesSidebar={onOpenResourcesSidebar}
          onOpenSearchSidebar={onOpenSearchSidebar}
          onFileSaved={onFileSaved}
          onNotify={onNotify}
        />
      )}
      <EditorContextMenu open={tabCtxMenu.open && Boolean(ctxMenuDoc)} x={tabCtxMenu.x} y={tabCtxMenu.y} items={tabCtxItems} onClose={() => setTabCtxMenu((p) => ({ ...p, open: false }))} testId="editor-doc-tab-context-menu" />
      {confirmDialog.dialog}
    </div>
  );
}
