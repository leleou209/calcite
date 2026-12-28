/**
 * Word & Doc Family High-Fidelity Preview (`docx-preview`) + WYSIWYG Editor (`Tiptap v3`) Pane.
 *
 * Supports `.docx`/`.dotx` (high-fidelity original preview + rich WYSIWYG direct save),
 * `.docm`/`.dotm` (macro-safe Save-As `.docx`), `.odt`/`.rtf` (rich WYSIWYG + Save-As `.docx`),
 * and legacy binary `.doc`/`.wps` (read-only preview + one-click Convert to `.docx` & Edit).
 */
import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import type { WorkspaceIdeClient } from "../../api/workspace-ide-client.ts";
import { UiIcon } from "../../components/icons.tsx";
import { MarkdownView } from "../../components/MarkdownField.tsx";
import { buildSafeTextSpan, sha256HexSync, type SelectionCaptureInput } from "../../lib/conversation-annotations.ts";
import { notifyMountsChanged } from "../../lib/desktop-bridge.ts";
import { estimateReadingMetrics } from "../../lib/document-studio-helpers.ts";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import type { PersistedDocViewState } from "../../lib/workbench-tab-persistence.ts";
import type { ParsedOfficeDocResult } from "../../types.ts";
import { attachWindowSaveShortcut } from "../workbench-dock/editor-buffer-store.ts";
import { deriveDocxSiblingPath } from "./office-pane-helpers.ts";

const LazyTiptapRichMarkdownEditor = lazy(() =>
  import("../editor-kernels/TiptapRichMarkdownEditor.tsx").then((m) => ({ default: m.TiptapRichMarkdownEditor })),
);
const LazyDocxFidelityPreview = lazy(() =>
  import("../editor-kernels/DocxFidelityPreview.tsx").then((m) => ({ default: m.DocxFidelityPreview })),
);

export type WordViewMode = "preview" | "edit" | "split";

export interface OfficeWordEditorPaneProps {
  doc: ParsedOfficeDocResult;
  title: string;
  alias?: string;
  relativePath?: string;
  assetUri?: string;
  rawUrl?: string;
  authToken?: string;
  readonly?: boolean;
  client?: WorkspaceIdeClient;
  onDirtyChange?: (dirty: boolean) => void;
  persistedView?: PersistedDocViewState;
  onPersistedViewChange?: (patch: Partial<PersistedDocViewState>) => void;
  onDocUpdated: (nextDoc: ParsedOfficeDocResult) => void;
  onOpenFile?: (path: string, opts?: { mountAlias?: string }) => void;
  onFileSaved?: (path: string) => void;
  onAddSelection?: (capture: SelectionCaptureInput) => void;
  onNotify: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
}

function resolveWordMode(raw: string | undefined): WordViewMode {
  return raw === "preview" || raw === "edit" || raw === "split" ? raw : "preview";
}

export function OfficeWordEditorPane(props: OfficeWordEditorPaneProps) {
  const {
    doc, title, alias, relativePath, assetUri, rawUrl, authToken, readonly, client, onDirtyChange,
    persistedView, onPersistedViewChange, onDocUpdated, onOpenFile, onFileSaved, onAddSelection, onNotify,
  } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const extLower = (doc.sourceExt || (relativePath || title).match(/\.[^/.]+$/)?.[0] || "").toLowerCase();
  const isLegacyBinary = doc.kind === "doc";
  const isMacroDoc = extLower === ".docm" || extLower === ".dotm";
  const isOdt = doc.kind === "odt";
  const isRtf = doc.kind === "rtf";
  const supportsFidelityDocx = Boolean(rawUrl && !isLegacyBinary && !isOdt && !isRtf && /\.(docx|dotx|docm|dotm)$/i.test(extLower || title));

  const [mode, setModeState] = useState<WordViewMode>(() => (isLegacyBinary ? "preview" : resolveWordMode(persistedView?.viewMode)));
  const [fidelityPreview, setFidelityPreview] = useState<boolean>(supportsFidelityDocx);
  const [editSourceRaw, setEditSourceRaw] = useState(false);
  const [fidelityRev, setFidelityRev] = useState(0);
  const [draft, setDraft] = useState<string>(doc.markdown ?? "");
  const [savedDraft, setSavedDraft] = useState<string>(doc.markdown ?? "");
  const [saving, setSaving] = useState(false);
  const [converting, setConverting] = useState(false);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const paneRef = useRef<HTMLDivElement | null>(null);
  const updateDraft = (next: string) => { draftRef.current = next; setDraft(next); };

  useEffect(() => {
    const nextMd = doc.markdown ?? "";
    draftRef.current = nextMd;
    setDraft(nextMd);
    setSavedDraft(nextMd);
    setFidelityPreview(supportsFidelityDocx);
    if (isLegacyBinary) setModeState("preview");
  }, [doc.markdown, relativePath, isLegacyBinary, supportsFidelityDocx]);

  const canWriteWorkspace = Boolean(client && !readonly && alias === "workspace" && relativePath);
  const canEdit = !isLegacyBinary && canWriteWorkspace;
  const dirty = draft !== savedDraft;
  const onDirtyRef = useRef(onDirtyChange);
  onDirtyRef.current = onDirtyChange;
  useEffect(() => { onDirtyRef.current?.(dirty); }, [dirty]);
  useEffect(() => () => { onDirtyRef.current?.(false); }, []);
  const reading = useMemo(() => estimateReadingMetrics(draft), [draft]);

  const setMode = (next: WordViewMode) => {
    if (isLegacyBinary) return;
    setModeState(next);
    onPersistedViewChange?.({ viewMode: next });
  };

  const convertOrSaveAsDocx = async (content: string) => {
    if (!client || converting) return;
    setConverting(true);
    try {
      const targetPath = alias === "workspace"
        ? deriveDocxSiblingPath(relativePath, title)
        : `extracted/${deriveDocxSiblingPath(title, title).split("/").pop() || "converted.docx"}`;
      await client.saveOfficeDocx({ path: targetPath, markdown: content, title });
      setSavedDraft(content);
      notifyMountsChanged();
      onFileSaved?.(targetPath);
      onNotify(L(`已生成并打开 ${targetPath}`, `Saved and opened ${targetPath}`), "success");
      onOpenFile?.(targetPath, { mountAlias: "workspace" });
    } catch (err) {
      onNotify(L(`转为 .docx 失败：${(err as Error).message}`, `Convert to .docx failed: ${(err as Error).message}`), "error");
    } finally {
      setConverting(false);
    }
  };

  const handleSave = async () => {
    if (!canWriteWorkspace || !client || !relativePath || saving) return;
    const latest = draftRef.current;
    if (isMacroDoc) { await convertOrSaveAsDocx(latest); return; }
    setSaving(true);
    try {
      const res = isOdt
        ? await client.saveOfficeOdt({ path: relativePath, markdown: latest, title })
        : isRtf
          ? await client.saveOfficeRtf({ path: relativePath, markdown: latest, title })
          : await client.saveOfficeDocx({ path: relativePath, markdown: latest, title });
      setSavedDraft(latest);
      setFidelityRev((r) => r + 1);
      onDocUpdated(res.parsed);
      notifyMountsChanged();
      onFileSaved?.(relativePath);
      const extLabel = isOdt ? ".odt" : isRtf ? ".rtf" : ".docx";
      onNotify(L(`已保存文档 ${title} (${extLabel})`, `Saved ${title} (${extLabel})`), "success");
    } catch (err) {
      onNotify(L(`保存文档失败：${(err as Error).message}`, `Save failed: ${(err as Error).message}`), "error");
    } finally {
      setSaving(false);
    }
  };

  const handleAddSelection = () => {
    if (!onAddSelection || !assetUri || !draft) return;
    const sel = typeof window !== "undefined" ? window.getSelection()?.toString().trim() : "";
    const chosen = sel || draft.slice(0, 800);
    const idx = draft.indexOf(chosen);
    const span = buildSafeTextSpan(draft, Math.max(0, idx), Math.max(0, idx) + chosen.length);
    if (!span) return;
    onAddSelection({
      origin: { kind: "asset", uri: assetUri },
      revision: sha256HexSync(draft),
      target: { kind: "text", representation: "visible", span },
      snapshot: { label: `${title} · ${L("文档摘录", "Document excerpt")}`, excerpt: span.exact, images: [] },
    });
    onNotify(L("已加入会话：文档摘录", "Added excerpt to conversation"), "info");
  };

  const saveBtnTestId = isOdt ? "office-save-odt-btn" : isRtf ? "office-save-rtf-btn" : "office-save-docx-btn";
  const saveBtnLabel = isMacroDoc ? L("另存为 .docx", "Save As .docx") : isOdt ? L("保存 .odt", "Save .odt") : isRtf ? L("保存 .rtf", "Save .rtf") : L("保存 .docx", "Save .docx");
  const saveShortcutRef = useRef(() => { if (draftRef.current !== savedDraft || isMacroDoc) void handleSave(); });
  saveShortcutRef.current = () => { if (draftRef.current !== savedDraft || isMacroDoc) void handleSave(); };
  useEffect(() => attachWindowSaveShortcut(() => paneRef.current, () => canEdit, () => saveShortcutRef.current()), [canEdit]);

  return (
    <div ref={paneRef} className="office-pane-body" data-testid="office-word-pane" data-office-view={mode}>
      <div className="office-subbar">
        <div className="office-subbar-group">
          {!isLegacyBinary && (
            <div className="office-segmented" role="group" aria-label={L("文档视图模式", "Document View Mode")}>
              <button type="button" className={`office-seg-btn${mode === "preview" ? " is-active" : ""}`} data-testid="office-word-mode-preview" aria-pressed={mode === "preview"} onClick={() => setMode("preview")}>
                <UiIcon name="eye" size={12} /><span>{L("预览", "Preview")}</span>
              </button>
              <button type="button" className={`office-seg-btn${mode === "edit" ? " is-active" : ""}`} data-testid="office-word-mode-edit" aria-pressed={mode === "edit"} onClick={() => setMode("edit")}>
                <UiIcon name="edit" size={12} /><span>{L("富文本编辑", "Rich Edit")}</span>
              </button>
            </div>
          )}
          {mode !== "edit" && supportsFidelityDocx && (
            <button type="button" className={`office-chip-btn${fidelityPreview ? " is-active" : ""}`} data-testid="office-word-fidelity-toggle" onClick={() => setFidelityPreview((v) => !v)}>
              <UiIcon name="file" size={11} /><span>{fidelityPreview ? L("原版排版", "Original") : L("结构视图", "Structured")}</span>
            </button>
          )}
          {mode !== "preview" && !isLegacyBinary && (
            <button type="button" className={`office-chip-btn${editSourceRaw ? " is-active" : ""}`} data-testid="office-word-raw-toggle" onClick={() => setEditSourceRaw((v) => !v)}>
              <UiIcon name="code" size={11} /><span>{editSourceRaw ? L("Markdown 源码", "MD Source") : L("所见即所得", "WYSIWYG")}</span>
            </button>
          )}
          {dirty && <span className="doc-pill">{L("有未保存修改", "Unsaved")}</span>}
          {reading.minutes > 0 && (
            <span className="doc-pill" data-testid="office-word-reading-time">
              <UiIcon name="clock" size={11} /><span>{L(`约 ${reading.minutes} 分钟`, `~${reading.minutes} min read`)}</span>
            </span>
          )}
        </div>

        <div className="office-subbar-group">
          {onAddSelection && assetUri && draft && (
            <button type="button" className="office-chip-btn" data-testid="office-doc-add-selection" onClick={handleAddSelection}>
              <span>{L("摘录加入会话", "Add Excerpt")}</span>
            </button>
          )}
          {(isOdt || isRtf) && client && (
            <button type="button" className="office-chip-btn" data-testid="office-convert-to-docx-btn" disabled={converting} onClick={() => { void convertOrSaveAsDocx(draft); }}>
              <UiIcon name="copy" size={11} /><span>{converting ? L("转换中...", "Converting...") : L("另存为 .docx", "Save As .docx")}</span>
            </button>
          )}
          {canEdit && (
            <button type="button" className={`office-chip-btn${dirty || isMacroDoc ? " is-primary" : ""}`} data-testid={saveBtnTestId} disabled={(!dirty && !isMacroDoc) || saving || converting} onClick={() => { void handleSave(); }}>
              <UiIcon name="save" size={12} /><span>{saving || converting ? L("保存中...", "Saving...") : dirty || isMacroDoc ? saveBtnLabel : L("已保存", "Saved")}</span>
            </button>
          )}
          {!isLegacyBinary && (
            <button type="button" className={`office-chip-btn${mode === "split" ? " is-active" : ""}`} data-testid="office-word-mode-split" aria-pressed={mode === "split"} onClick={() => setMode(mode === "split" ? "preview" : "split")}>
              <UiIcon name="split" size={12} /><span>{L("分栏模式", "Split Mode")}</span>
            </button>
          )}
        </div>
      </div>

      {isLegacyBinary && (
        <div className="office-legacy-banner" data-testid="office-doc-legacy-banner">
          <div className="office-legacy-banner-text">
            <UiIcon name="info" size={14} />
            <span>{doc.readOnlyReason || L("传统二进制 .doc / .wps 为只读安全预览；可一键转为标准 .docx 继续富文本编辑。", "Legacy binary .doc / .wps is read-only; convert to .docx to edit.")}</span>
          </div>
          {client && (
            <button type="button" className="office-chip-btn is-primary" data-testid="office-convert-to-docx-btn" disabled={converting} onClick={() => { void convertOrSaveAsDocx(draft); }}>
              <UiIcon name="edit" size={11} /><span>{converting ? L("转换中...", "Converting...") : L("转为 .docx 并编辑", "Convert to .docx & Edit")}</span>
            </button>
          )}
        </div>
      )}

      {isMacroDoc && (
        <div className="office-legacy-banner" data-testid="office-doc-macro-banner">
          <div className="office-legacy-banner-text">
            <UiIcon name="shield" size={14} />
            <span>{doc.readOnlyReason || L("含宏文档（.docm / .dotm）保存时将自动另存为无宏 .docx 副本。", "Macro-enabled document saves as a macro-free .docx copy.")}</span>
          </div>
        </div>
      )}

      <div className={mode === "split" ? "office-split-grid" : "office-pane-col"}>
        {mode !== "edit" && (
          <div className="office-pane-col" data-testid="office-word-preview-pane">
            {fidelityPreview && supportsFidelityDocx && rawUrl ? (
              <Suspense fallback={<div className="ide-empty-state"><UiIcon name="refresh" size={16} /><p className="ide-empty-desc">{L("正在加载原版 Word 渲染引擎…", "Loading docx-preview…")}</p></div>}>
                <LazyDocxFidelityPreview rawUrl={rawUrl} authToken={authToken} reloadKey={fidelityRev} onFallbackToEditorial={() => setFidelityPreview(false)} />
              </Suspense>
            ) : (
              <div className="office-word-scroll">
                <article className="office-word-page">
                  <MarkdownView content={draft} emptyText={L("空白文档，点击「富文本编辑」开始撰写", "Empty document; switch to Rich Edit to write")} />
                </article>
              </div>
            )}
          </div>
        )}

        {mode !== "preview" && !isLegacyBinary && (
          <div className={`office-pane-col${mode === "split" ? " has-left-border" : ""}`} data-testid="office-word-edit-pane">
            {editSourceRaw ? (
              <textarea
                className="office-word-textarea"
                data-testid="office-word-textarea"
                value={draft}
                readOnly={!canEdit}
                placeholder={L("在此编辑文档 Markdown 源码...", "Edit document Markdown source...")}
                onChange={(e) => updateDraft(e.target.value)}
              />
            ) : (
              <Suspense fallback={<div className="ide-empty-state"><UiIcon name="refresh" size={16} /><p className="ide-empty-desc">{L("正在加载 Tiptap 富文本内核…", "Loading Tiptap WYSIWYG…")}</p></div>}>
                <LazyTiptapRichMarkdownEditor
                  value={draft}
                  readOnly={!canEdit}
                  testId="office-word-rich-editor"
                  onChange={updateDraft}
                  onSave={() => { void handleSave(); }}
                />
              </Suspense>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
