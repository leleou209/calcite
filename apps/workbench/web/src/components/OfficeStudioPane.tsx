/**
 * Unified Office & PDF Preview + Direct Editing Studio Orchestrator (`OfficeStudioPane`).
 *
 * Thin dispatcher delegating to dedicated lazy-compatible editors:
 * - Word (`.docx`) -> `OfficeWordEditorPane` (centered preview, edit, split & direct save)
 * - Excel (`.xlsx`) / CSV -> `OfficeExcelEditorPane` (multi-sheet grid, sort, filter & direct save)
 * - PowerPoint (`.pptx`) -> `OfficePptEditorPane` (16:9 stage, filmstrip, grid & slide editor)
 * - PDF (`.pdf`) -> `OfficePdfEditorPane` (native reader, text extract & pdf-lib editor drawer)
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { writeMountFile } from "../api/daemon-client.ts";
import type { DaemonTransport } from "../api/transport.ts";
import type { WorkspaceIdeClient } from "../api/workspace-ide-client.ts";
import { dispatchAssistantPrompt } from "../features/editor-kernels/editor-ai-events.ts";
import { buildOfficeAiPrompt } from "../features/editors/office-pane-helpers.ts";
import { OfficeEbookReaderPane } from "../features/editors/OfficeEbookReaderPane.tsx";
import { OfficeExcelEditorPane } from "../features/editors/OfficeExcelEditorPane.tsx";
import { OfficePdfEditorPane } from "../features/editors/OfficePdfEditorPane.tsx";
import { OfficePptEditorPane } from "../features/editors/OfficePptEditorPane.tsx";
import { OfficeWordEditorPane } from "../features/editors/OfficeWordEditorPane.tsx";
import type { SelectionCaptureInput } from "../lib/conversation-annotations.ts";
import { notifyMountsChanged, openLocalPath } from "../lib/desktop-bridge.ts";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import type { PersistedDocViewState } from "../lib/workbench-tab-persistence.ts";
import type { ParsedOfficeDocResult } from "../types.ts";
import { UiIcon } from "./icons.tsx";
import "../styles/05-features/office-studio.css";

export interface OfficeStudioPaneProps {
  title: string;
  alias?: string;
  relativePath?: string;
  uri?: string;
  readonly?: boolean;
  rawUrl?: string;
  baseUrl: string;
  authToken?: string;
  transport: DaemonTransport;
  client?: WorkspaceIdeClient;
  onDirtyChange?: (dirty: boolean) => void;
  onFileSaved?: (path: string) => void;
  onOpenFile?: (path: string, opts?: { mountAlias?: string }) => void;
  onOpenExtractedMarkdown?: (title: string, alias: string, relativePath: string, content: string) => void;
  onAddSelection?: (capture: SelectionCaptureInput) => void;
  onNotify: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
  persistedView?: PersistedDocViewState;
  onPersistedViewChange?: (patch: Partial<PersistedDocViewState>) => void;
}

export function OfficeStudioPane(props: OfficeStudioPaneProps) {
  const {
    title, alias, relativePath, uri, readonly, rawUrl, baseUrl, authToken, transport, client,
    onDirtyChange, onFileSaved, onOpenFile, onOpenExtractedMarkdown, onAddSelection, onNotify, persistedView, onPersistedViewChange,
  } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const assetUri = uri ?? (alias && relativePath ? `mount://${alias}/${relativePath}` : undefined);
  const targetKey = `${alias ?? ""}:${relativePath ?? ""}`;
  const loadedKeyRef = useRef<string>("");
  const onDirtyRef = useRef(onDirtyChange);
  onDirtyRef.current = onDirtyChange;
  const [doc, setDoc] = useState<ParsedOfficeDocResult | null>(null);
  const [pdfExactPageCount, setPdfExactPageCount] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  const triggerReload = useCallback(() => setReloadTick((t) => t + 1), []);

  useEffect(() => () => { onDirtyRef.current?.(false); }, [targetKey]);

  useEffect(() => {
    if (!alias || !relativePath) {
      loadedKeyRef.current = "";
      setDoc(null);
      setLoading(false);
      setError(L("缺少文件路径信息", "Missing file path information"));
      return;
    }
    let alive = true;
    const isFileSwitch = loadedKeyRef.current !== targetKey;
    if (isFileSwitch) {
      setDoc(null);
      setPdfExactPageCount(null);
      setLoading(true);
    }
    setError(null);
    void transport
      .rpc<ParsedOfficeDocResult>("mounts.parse_office", { alias, relativePath })
      .then((res) => {
        if (alive) {
          loadedKeyRef.current = targetKey;
          setDoc(res);
        }
      })
      .catch((err) => {
        if (alive) setError((err as Error).message);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => { alive = false; };
  }, [alias, relativePath, transport, reloadTick, targetKey]);

  const exportMarkdownCopy = async (): Promise<void> => {
    if (!doc || exporting) return;
    setExporting(true);
    try {
      const baseName = title.replace(/\.[^.]+$/, "");
      const rel = `extracted/${baseName}.md`;
      if (client && (client.getToken() || !authToken)) {
        await client.writeWorkspaceTextFile(rel, doc.markdown, { alias: "workspace", contentType: "text/markdown; charset=utf-8" });
      } else {
        await writeMountFile({
          baseUrl, alias: "workspace", relativePath: rel, body: doc.markdown,
          contentType: "text/markdown; charset=utf-8", token: authToken ?? client?.getToken(),
        });
      }
      notifyMountsChanged();
      onNotify(L(`已提取结构化 Markdown 至 @workspace/${rel}`, `Exported Markdown to @workspace/${rel}`), "success");
      onOpenExtractedMarkdown?.(`${baseName}.md`, "workspace", rel, doc.markdown);
    } catch (err) {
      onNotify(L(`导出 Markdown 失败：${(err as Error).message}`, `Markdown export failed: ${(err as Error).message}`), "error");
    } finally {
      setExporting(false);
    }
  };

  const openInSystemApp = async (): Promise<void> => {
    if (!doc?.absPath) return;
    const ok = await openLocalPath(doc.absPath);
    if (!ok) onNotify(L("未能唤起系统默认应用，请检查本机是否安装对应办公软件", "Could not launch system app"), "warn");
  };

  return (
    <div className="editor-office-pane office-studio-root" data-testid="editor-office-pane">
      <div className="editor-media-toolbar">
        <div className="editor-media-group">
          <span className="eyebrow" style={{ margin: 0 }}>
            OFFICE STUDIO · {(doc?.sourceExt ? doc.sourceExt.replace(/^\./, "") : (doc?.kind ?? "doc")).toUpperCase()}
          </span>
          {doc && (
            <span className="mono subtle" style={{ fontSize: 11 }}>
              {(doc.kind === "pdf" ? (pdfExactPageCount ?? doc.meta.pageCount) : doc.meta.pageCount)
                ? `${doc.kind === "pdf" ? (pdfExactPageCount ?? doc.meta.pageCount) : doc.meta.pageCount} ${
                    doc.kind === "epub" || doc.kind === "ebook" ? L("章", "ch") : L("页", "pg")
                  } · `
                : ""}
              {doc.meta.sheetCount ? `${doc.meta.sheetCount} ${L("表", "sh")} · ${doc.meta.rowCount ?? 0} ${L("行", "rows")} · ` : ""}
              {doc.meta.wordCount} {L("词", "words")}
            </span>
          )}
        </div>
        <div className="editor-media-group">
          <button
            type="button"
            className="btn tiny"
            data-testid="office-ask-ai-btn"
            disabled={!doc}
            onClick={() => {
              if (!doc) return;
              dispatchAssistantPrompt(
                buildOfficeAiPrompt({ doc, title, alias, relativePath, pdfExactPageCount, isZh: locale === "zh-CN" }),
              );
            }}
          >
            <UiIcon name="sparkles" size={10} /> {L("发给 AI", "Ask AI")}
          </button>
          <button
            type="button"
            className="btn tiny"
            data-testid="office-export-md-btn"
            disabled={!doc || exporting}
            onClick={() => { void exportMarkdownCopy(); }}
          >
            {L("提取为 .md 编辑", "Export as .md")}
          </button>
          {doc?.absPath && (
            <button type="button" className="btn tiny" onClick={() => { void openInSystemApp(); }}>
              <UiIcon name="external-link" size={10} /> {L("用本机软件打开", "Open Externally")}
            </button>
          )}
        </div>
      </div>

      {loading && !doc ? (
        <div style={{ padding: 24, color: "var(--text-3)", fontSize: 13 }}>{L("正在解析办公文档结构...", "Parsing office document...")}</div>
      ) : error && !doc ? (
        <div style={{ padding: 24, color: "var(--red)", fontSize: 13 }}>{L(`解析失败：${error}`, `Parse failed: ${error}`)}</div>
      ) : !doc ? null : doc.kind === "pdf" ? (
        <OfficePdfEditorPane
          doc={doc} title={title} alias={alias} relativePath={relativePath} assetUri={assetUri}
          readonly={readonly} rawUrl={rawUrl} client={client} onDirtyChange={onDirtyChange}
          persistedView={persistedView} onPersistedViewChange={onPersistedViewChange}
          onPageCountResolved={setPdfExactPageCount}
          onReloadDoc={triggerReload} onOpenFile={onOpenFile} onFileSaved={onFileSaved}
          onAddSelection={onAddSelection} onNotify={onNotify}
        />
      ) : doc.kind === "xlsx" || doc.kind === "csv" ? (
        <OfficeExcelEditorPane
          doc={doc} title={title} alias={alias} relativePath={relativePath} assetUri={assetUri}
          readonly={readonly} baseUrl={baseUrl} authToken={authToken} client={client} onDirtyChange={onDirtyChange}
          persistedView={persistedView} onPersistedViewChange={onPersistedViewChange}
          onDocUpdated={setDoc} onFileSaved={onFileSaved}
          onAddSelection={onAddSelection} onNotify={onNotify}
        />
      ) : doc.kind === "pptx" ? (
        <OfficePptEditorPane
          doc={doc} title={title} alias={alias} relativePath={relativePath} assetUri={assetUri}
          rawUrl={rawUrl} authToken={authToken}
          readonly={readonly} client={client} onDirtyChange={onDirtyChange}
          onDocUpdated={setDoc} onFileSaved={onFileSaved}
          onAddSelection={onAddSelection} onNotify={onNotify}
        />
      ) : doc.kind === "epub" || doc.kind === "ebook" ? (
        <OfficeEbookReaderPane
          doc={doc} title={title} alias={alias} relativePath={relativePath} assetUri={assetUri}
          rawUrl={rawUrl} authToken={authToken}
          client={client} persistedView={persistedView} onPersistedViewChange={onPersistedViewChange}
          onOpenFile={onOpenFile} onFileSaved={onFileSaved}
          onOpenExternal={() => { void openInSystemApp(); }}
          onAddSelection={onAddSelection} onNotify={onNotify}
        />
      ) : (
        <OfficeWordEditorPane
          doc={doc} title={title} alias={alias} relativePath={relativePath} assetUri={assetUri}
          rawUrl={rawUrl} authToken={authToken}
          readonly={readonly} client={client} onDirtyChange={onDirtyChange}
          persistedView={persistedView} onPersistedViewChange={onPersistedViewChange}
          onDocUpdated={setDoc} onOpenFile={onOpenFile} onFileSaved={onFileSaved}
          onAddSelection={onAddSelection} onNotify={onNotify}
        />
      )}
    </div>
  );
}
