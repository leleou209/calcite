/**
 * Rich Lazy Visual Markup (SVG / HTML) & Binary Safety Guard Surfaces
 * (`VisualMarkupDocumentSurface` and `BinaryFileDocumentSurface`).
 *
 * - `.svg`: renders safely as `<img>` from `URL.createObjectURL(Blob)` (zero script execution)
 *   on a semantic checkerboard stage with zoom controls and viewBox/element statistics.
 * - `.html`/`.htm`: renders inside strictly sandboxed `<iframe sandbox="" srcDoc={...} />`.
 * - Binary files (`.zip`, `.calcite-pkg`, `.wasm`, `.sqlite`, etc.): displays magic-byte
 *   metadata + clean 16-column read-only Hex + ASCII head preview (first 512 bytes).
 */
import { useEffect, useMemo, useState } from "react";
import { buildMountRawUrl } from "../../api/client/helpers.ts";
import type { WorkspaceIdeClient } from "../../api/workspace-ide-client.ts";
import { UiIcon } from "../../components/icons.tsx";
import { getDesktopBridge } from "../../lib/desktop-bridge.ts";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import { RICH_PREVIEW_MAX_BYTES } from "../../lib/large-file-guard.ts";
import type { PersistedDocViewState } from "../../lib/workbench-tab-persistence.ts";
import { CodeDocumentSurface, type CodeDocumentSurfaceProps } from "./CodeDocumentSurface.tsx";
import { detectBinaryMagic, formatHexDump, inspectSvgMarkup } from "./document-format-parsers.ts";
import { HtmlLivePreviewStage, useHtmlPreviewSession } from "./HtmlLivePreviewStage.tsx";
import { RichDiskConflictBanner } from "./RichDiskConflictBanner.tsx";
import { useRichDocumentSurface } from "./useRichDocumentSurface.ts";
import "../../styles/05-features/document-surfaces.css";

export type VisualMarkupViewMode = "split" | "preview" | "source";
export type HtmlViewportPreset = "fluid" | "desktop" | "mobile";

export interface VisualMarkupDocumentSurfaceProps extends CodeDocumentSurfaceProps {
  initialView?: VisualMarkupViewMode;
  baseUrl?: string;
  mediaTicket?: string;
  persistedView?: PersistedDocViewState;
  onPersistedViewChange?: (patch: Partial<PersistedDocViewState>) => void;
}

const ZOOM_STEPS = [25, 50, 75, 100, 150, 200, 300, 400];

function resolveVmViewMode(raw: string | undefined, fallback: VisualMarkupViewMode): VisualMarkupViewMode {
  return raw === "split" || raw === "preview" || raw === "source" ? raw : fallback;
}

export function VisualMarkupDocumentSurface(props: VisualMarkupDocumentSurfaceProps) {
  const { initialView = "preview", baseUrl, mediaTicket, persistedView, onPersistedViewChange, ...codeProps } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const kind: "svg" | "html" = /\.svg$/i.test(codeProps.path) ? "svg" : "html";
  const [mode, setModeState] = useState<VisualMarkupViewMode>(() => resolveVmViewMode(persistedView?.viewMode, initialView));
  const {
    surfaceRef, liveContent, dirty, diskConflict, saving, handleContentChange, handleDirtyChange, resolveDiskConflict, handleSave: handleSaveMarkup,
  } = useRichDocumentSurface({
    codeProps,
    saveSuccessMessage: L("已保存文件", "Saved document"),
  });
  const [zoom, setZoomState] = useState<number>(() =>
    typeof persistedView?.zoom === "number" && Number.isFinite(persistedView.zoom)
      ? Math.max(25, Math.min(400, Math.round(persistedView.zoom)))
      : 100,
  );
  const [viewport, setViewportState] = useState<HtmlViewportPreset>(() =>
    persistedView?.viewport === "desktop" || persistedView?.viewport === "mobile" ? persistedView.viewport : "fluid",
  );
  const [svgBlobUrl, setSvgBlobUrl] = useState<string | null>(null);

  const setMode = (next: VisualMarkupViewMode) => {
    setModeState(next);
    onPersistedViewChange?.({ viewMode: next });
  };
  const setZoom = (next: number) => {
    setZoomState(next);
    onPersistedViewChange?.({ zoom: next });
  };
  const setViewport = (next: HtmlViewportPreset) => {
    setViewportState(next);
    onPersistedViewChange?.({ viewport: next });
  };

  const tooLargeForPreview = liveContent.length > RICH_PREVIEW_MAX_BYTES;
  const htmlSession = useHtmlPreviewSession({
    enabled: kind === "html" && mode !== "source",
    path: codeProps.path,
    mountAlias: codeProps.mountAlias || "workspace",
    liveContent,
    dirty,
    baseUrl,
    mediaTicket,
    client: codeProps.client,
  });
  const blockRichPreview = tooLargeForPreview && !(kind === "html" && htmlSession.scriptsEnabled && !dirty);
  const svgInfo = useMemo(() => (kind === "svg" && !tooLargeForPreview ? inspectSvgMarkup(liveContent) : null), [kind, liveContent, tooLargeForPreview]);
  const sanitizedHtmlSrcDoc = useMemo(
    () =>
      kind === "html" && !tooLargeForPreview && !htmlSession.scriptsEnabled
        ? liveContent.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "").replace(/<script\b[^>]*\/?>/gi, "")
        : "",
    [kind, liveContent, tooLargeForPreview, htmlSession.scriptsEnabled],
  );

  useEffect(() => {
    if (kind !== "svg" || tooLargeForPreview || !liveContent.trim()) {
      setSvgBlobUrl(null);
      return;
    }
    const blob = new Blob([liveContent], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    setSvgBlobUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [kind, liveContent, tooLargeForPreview]);

  const stepZoom = (delta: -1 | 1) => {
    setZoomState((prev) => {
      const idx = ZOOM_STEPS.findIndex((z) => z >= prev);
      const safeIdx = idx < 0 ? ZOOM_STEPS.length - 1 : idx;
      const nextZoom = ZOOM_STEPS[Math.max(0, Math.min(ZOOM_STEPS.length - 1, safeIdx + delta))]!;
      onPersistedViewChange?.({ zoom: nextZoom });
      return nextZoom;
    });
  };

  const iframeWidth = viewport === "mobile" ? "390px" : viewport === "desktop" ? "1024px" : "100%";

  return (
    <div ref={surfaceRef} className="doc-surface doc-vm-surface" data-testid="visual-markup-surface" data-vm-kind={kind} data-vm-view={mode}>
      <div className="doc-toolbar">
        <div className="doc-toolbar-group">
          <div className="doc-segmented" role="group" aria-label={L("预览视图模式", "Preview View Mode")}>
            <button
              type="button"
              className={`doc-seg-btn${mode === "preview" ? " is-active" : ""}`}
              data-testid="vm-mode-preview"
              aria-pressed={mode === "preview"}
              onClick={() => setMode("preview")}
            >
              <UiIcon name="eye" size={12} />
              <span>{L("预览", "Preview")}</span>
            </button>
            <button
              type="button"
              className={`doc-seg-btn${mode === "source" ? " is-active" : ""}`}
              data-testid="vm-mode-source"
              aria-pressed={mode === "source"}
              onClick={() => setMode("source")}
            >
              <UiIcon name="code" size={12} />
              <span>{L("源码", "Source")}</span>
            </button>
          </div>

          {kind === "svg" && svgInfo && (
            <span className={`doc-pill ${svgInfo.valid ? "is-ok" : "is-err"}`} data-testid="vm-svg-stats">
              {svgInfo.valid
                ? `${svgInfo.viewBox ? `viewBox ${svgInfo.viewBox}` : `${svgInfo.width ?? "auto"} x ${svgInfo.height ?? "auto"}`} · ${svgInfo.elementCount} ${L("图元", "els")}`
                : L("SVG 语法未闭合", "Invalid SVG")}
            </span>
          )}
        </div>

        <div className="doc-toolbar-group">
          {mode === "preview" && dirty && !codeProps.readonly && (
            <button type="button" className="ide-btn-chip solid" data-testid="vm-save-btn" disabled={saving} onClick={() => { void handleSaveMarkup(); }}><UiIcon name="save" size={11} /><span>{saving ? L("保存中...", "Saving...") : L("保存 (Ctrl+S)", "Save (Ctrl+S)")}</span></button>
          )}
          {kind === "svg" && mode !== "source" && (
            <>
              <button type="button" className="ide-btn-chip" data-testid="vm-svg-zoom-out" onClick={() => stepZoom(-1)}>
                <UiIcon name="zoom-out" size={12} />
              </button>
              <button type="button" className="ide-btn-chip" data-testid="vm-svg-zoom-reset" onClick={() => setZoom(100)}>
                <span>{zoom}%</span>
              </button>
              <button type="button" className="ide-btn-chip" data-testid="vm-svg-zoom-in" onClick={() => stepZoom(1)}>
                <UiIcon name="zoom-in" size={12} />
              </button>
            </>
          )}

          {kind === "html" && mode !== "source" && (
            <>
              <button
                type="button"
                className={`ide-btn-chip${htmlSession.scriptsEnabled ? " accent" : ""}`}
                data-testid="vm-html-scripts-toggle"
                aria-pressed={htmlSession.scriptsEnabled}
                title={htmlSession.scriptsEnabled ? L("当前为隔离沙箱实时运行（支持 JS/Canvas/本地相对资源），点击切换静态预览", "Sandboxed live runtime active; click for strict static preview") : L("当前为静态无脚本预览，点击开启隔离沙箱实时运行", "Static no-script preview; click to enable sandboxed live runtime")}
                onClick={htmlSession.toggleScriptsMode}
              >
                <UiIcon name={htmlSession.scriptsEnabled ? "play" : "shield"} size={11} />
                <span>{htmlSession.scriptsEnabled ? L("实时运行", "Live") : L("静态预览", "Static")}</span>
              </button>
              {htmlSession.scriptsEnabled && (
                <button type="button" className="ide-btn-chip" data-testid="vm-html-reload-btn" title={L("重新加载 HTML 预览", "Reload HTML Preview")} onClick={htmlSession.reload}>
                  <UiIcon name="refresh" size={11} />
                </button>
              )}
              {htmlSession.externalBrowserUrl && (
                <>
                  <button type="button" className="ide-btn-chip" data-testid="vm-html-open-builtin-browser-btn" title={L("在内置浏览器中打开（完整 Chromium 引擎，可配合浏览器节点/AI 操控）", "Open in Built-in Browser")} onClick={htmlSession.openInBuiltinBrowser}><UiIcon name="browser" size={11} /><span>{L("内置浏览器", "Browser")}</span></button>
                  <button type="button" className="ide-btn-chip" data-testid="vm-html-open-external-btn" title={L("在系统浏览器中打开", "Open in External Browser")} onClick={htmlSession.openExternalBrowser}><UiIcon name="external-link" size={11} /></button>
                </>
              )}
              {htmlSession.scriptsEnabled && htmlSession.runtimeErrors.length > 0 && (
                <button type="button" className="doc-pill is-err doc-pill-btn" data-testid="vm-html-error-pill" onClick={htmlSession.toggleErrorsOpen}>
                  <UiIcon name="alert-circle" size={11} />
                  <span>{htmlSession.runtimeErrors.length} {L("错误", "err")}</span>
                </button>
              )}
              <div className="doc-segmented" role="group" aria-label={L("HTML 视口宽度", "HTML Viewport Width")}>
                <button type="button" className={`doc-seg-btn${viewport === "fluid" ? " is-active" : ""}`} data-testid="vm-viewport-fluid" onClick={() => setViewport("fluid")}><UiIcon name="maximize" size={11} /><span>{L("自适应", "Fluid")}</span></button>
                <button type="button" className={`doc-seg-btn${viewport === "desktop" ? " is-active" : ""}`} data-testid="vm-viewport-desktop" onClick={() => setViewport("desktop")}><UiIcon name="monitor" size={11} /><span>{L("桌面", "Desktop")}</span></button>
                <button type="button" className={`doc-seg-btn${viewport === "mobile" ? " is-active" : ""}`} data-testid="vm-viewport-mobile" onClick={() => setViewport("mobile")}><UiIcon name="smartphone" size={11} /><span>{L("移动", "Mobile")}</span></button>
              </div>
            </>
          )}

          <button
            type="button"
            className={`ide-btn-chip${mode === "split" ? " accent" : ""}`}
            data-testid="vm-mode-split"
            aria-pressed={mode === "split"}
            title={mode === "split" ? L("退出分栏，返回预览", "Exit Split Mode") : L("开启左右分栏（左预览 · 右源码）", "Open Split Mode (Preview | Source)")}
            onClick={() => setMode(mode === "split" ? "preview" : "split")}
          >
            <UiIcon name="split" size={12} />
            <span>{L("分栏模式", "Split Mode")}</span>
          </button>
        </div>
      </div>

      <RichDiskConflictBanner conflict={diskConflict} visible={mode !== "source"} onReloadDisk={() => resolveDiskConflict("reload")} onKeepDraft={() => resolveDiskConflict("keep")} onSwitchToSource={() => setMode("source")} />

      <div className="doc-body">
        <div className={mode === "split" ? "doc-split-grid" : "doc-pane"}>
          {mode !== "source" && (
            <div className="doc-pane">
              {blockRichPreview ? (
                <div className="doc-large-preview-guard" data-testid="doc-large-preview-guard">
                  <div className="doc-large-preview-guard-head">
                    <UiIcon name="alert" size={14} />
                    <span>{L("文件超过 256 KB，已自动暂停富视图渲染以防卡顿，请切换「源码」查看", "File exceeds 256 KB; rich preview paused to prevent slowdown. Switch to Source view.")}</span>
                  </div>
                  <button type="button" className="ide-btn-chip" onClick={() => setMode("source")}>{L("切换至源码", "Switch to Source")}</button>
                </div>
              ) : kind === "svg" ? (
                <div className="doc-svg-stage" data-testid="vm-svg-preview-stage">
                  {svgBlobUrl && svgInfo?.valid ? (
                    <img
                      src={svgBlobUrl}
                      alt={codeProps.path}
                      className="doc-svg-img"
                      data-testid="vm-svg-preview-img"
                      style={{ transform: `scale(${zoom / 100})` }}
                    />
                  ) : (
                    <div className="ide-empty-state">
                      <UiIcon name="alert-circle" size={18} />
                      <p className="ide-empty-desc">{svgInfo?.error || L("等待有效 SVG 内容", "Waiting for valid SVG markup")}</p>
                    </div>
                  )}
                </div>
              ) : (
                <HtmlLivePreviewStage path={codeProps.path} iframeWidth={iframeWidth} sanitizedHtmlSrcDoc={sanitizedHtmlSrcDoc} session={htmlSession} />
              )}
            </div>
          )}

          <div className={mode === "preview" ? "doc-pane-hidden" : `doc-pane${mode === "split" ? " has-left-border" : ""}`}>
            <CodeDocumentSurface {...codeProps} suppressContextPublish={Boolean(codeProps.suppressContextPublish) || mode === "preview"} onDirtyChange={handleDirtyChange} onContentChange={handleContentChange} />
          </div>
        </div>
      </div>
    </div>
  );
}

export interface BinaryFileDocumentSurfaceProps {
  path: string;
  mountAlias?: string;
  sizeBytes?: number;
  baseUrl?: string;
  authToken?: string;
  mediaTicket?: string;
  localDiskPath?: string;
  client: WorkspaceIdeClient;
  onNotify?: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

export function BinaryFileDocumentSurface(props: BinaryFileDocumentSurfaceProps) {
  const { path, mountAlias = "workspace", sizeBytes, baseUrl, authToken, mediaTicket, localDiskPath, client, onNotify } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const fileName = path.replace(/\\/g, "/").split("/").pop() || path;
  const [headBytes, setHeadBytes] = useState<Uint8Array>(new Uint8Array(0));
  const [resolvedSize, setResolvedSize] = useState<number | undefined>(sizeBytes);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const rawUrl = useMemo(() => {
    try {
      return buildMountRawUrl(baseUrl || client.getBaseUrl(), mountAlias, path, mediaTicket);
    } catch (err) {
      console.debug("[BinaryFileDocumentSurface] raw URL skipped:", err);
      return "";
    }
  }, [baseUrl, client, mountAlias, path, mediaTicket]);

  useEffect(() => {
    if (!rawUrl) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    const headers: Record<string, string> = { Range: "bytes=0-511" };
    if (authToken) headers.Authorization = `Bearer ${authToken}`;

    fetch(rawUrl, { method: "GET", headers })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const contentRange = res.headers.get("content-range");
        const totalMatch = contentRange ? /\/(\d+)$/.exec(contentRange) : null;
        const buf = await res.arrayBuffer();
        if (cancelled) return;
        const full = new Uint8Array(buf);
        setHeadBytes(full.slice(0, 512));
        if (totalMatch) setResolvedSize(Number(totalMatch[1]));
        else if (sizeBytes === undefined) setResolvedSize(full.length);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setLoadError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });

    return () => { cancelled = true; };
  }, [rawUrl, authToken, sizeBytes]);

  const magic = useMemo(() => detectBinaryMagic(headBytes, fileName), [headBytes, fileName]);
  const hexDump = useMemo(() => formatHexDump(headBytes, 512), [headBytes]);
  const desktopBridge = getDesktopBridge();

  const handleOpenExternal = async () => {
    if (!desktopBridge?.openPath || !localDiskPath) return;
    try {
      await desktopBridge.openPath(localDiskPath);
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : String(err), "warn");
    }
  };

  return (
    <section className="doc-surface doc-binary-surface" data-testid="binary-file-surface" data-file-path={path}>
      <div className="doc-binary-wrap">
        <div className="doc-binary-card">
          <div className="doc-binary-head">
            <div className="doc-binary-title-group">
              <UiIcon name="shield" size={20} />
              <div className="doc-binary-meta">
                <strong>{fileName}</strong>
                <span>
                  {L(magic.label, magic.labelEn)} · {magic.mime}
                  {resolvedSize !== undefined ? ` · ${formatByteSize(resolvedSize)}` : ""}
                </span>
              </div>
            </div>
            <div className="doc-toolbar-group">
              {desktopBridge?.openPath && localDiskPath && (
                <button type="button" className="ide-btn-chip" data-testid="binary-open-external-btn" onClick={() => { void handleOpenExternal(); }}>
                  <UiIcon name="external-link" size={12} />
                  <span>{L("用系统默认应用打开", "Open with System App")}</span>
                </button>
              )}
              {rawUrl && (
                <a className="ide-btn-chip" href={rawUrl} download={fileName} data-testid="binary-download-link">
                  <UiIcon name="download" size={12} />
                  <span>{L("下载文件", "Download")}</span>
                </a>
              )}
            </div>
          </div>

          <div className="doc-binary-notice">
            {L(
              "已启用二进制安全保护：不会将原始字节作为文本载入代码编辑器。下方展示文件头前 512 字节只读十六进制预览。",
              "Binary safety guard active: raw bytes are not loaded into the text editor. Read-only Hex + ASCII preview of the first 512 bytes shown below.",
            )}
          </div>

          {loading ? (
            <div className="ide-empty-state">
              <UiIcon name="refresh" size={16} />
              <p className="ide-empty-desc">{L("正在读取二进制文件头...", "Reading binary header...")}</p>
            </div>
          ) : loadError ? (
            <div className="ide-error-strip">
              <UiIcon name="alert-circle" size={13} />
              <span>{L(`无法读取文件头：${loadError}`, `Could not read binary header: ${loadError}`)}</span>
            </div>
          ) : (
            <pre className="doc-binary-hex" data-testid="binary-hex-dump">
              {hexDump || L("(空文件 · 0 字节)", "(Empty file · 0 bytes)")}
            </pre>
          )}
        </div>
      </div>
    </section>
  );
}
