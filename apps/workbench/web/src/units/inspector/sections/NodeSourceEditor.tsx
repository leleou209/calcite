import { AttachmentIcon, IconPlus } from "../../../components/icons.tsx";
import { dispatchOpenWorkspaceFile } from "../../../features/editor-kernels/editor-ai-events.ts";
import { isDesktopApp } from "../../../lib/desktop-bridge.ts";
import { resolveMediaUrl } from "../../../lib/media-url.ts";
import { openMediaLightbox } from "../../../lib/media-preview.ts";
import { pickLocale } from "../../../lib/i18n.ts";
import { CalciteSelect } from "../../../components/CalciteUi.tsx";
import { MarkdownField } from "../../../components/MarkdownField.tsx";
import type { InspectorCtx } from "../useInspectorNodeState.ts";
import { formatAttachmentKindLocalized, SOURCE_MODE_OPTIONS, WEB_FETCH_MODE_OPTIONS, WEB_REFRESH_POLICY_OPTIONS } from "../inspector-helpers.tsx";
import { createExposedControlsRenderers } from "./NodeExposedControlsSection.tsx";

export function createSourceEditorRenderer(ctx: InspectorCtx) {
  const {
    props, locale, selectedNode, topology, server, transport,
    attachmentUriDraft, setAttachmentUriDraft, previewAttachmentId, setPreviewAttachmentId, attachmentError, setAttachmentError,
    webFetchBusy, webFetchError, setWebFetchError, sourceConfig, sourceAttachments, setSourceConfig,
    webSourceConfig, setWebSourceConfig, videoParseConfig, setVideoParseConfig, triggerWebFetchPreview
  } = ctx;

  const { resolveAttachmentPreviewUrl, addAttachmentFromDraft, removeAttachment } = createExposedControlsRenderers(ctx);
  const renderSourceEditor = () => {
    const isWebMode = String(sourceConfig.mode ?? "goal") === "web";
    const isVideoSource =
      selectedNode.prefabId === "builtin:source-video" ||
      (Array.isArray(sourceConfig.attachments) &&
        sourceConfig.attachments.some(
          (attachment) =>
            attachment?.kind === "video" ||
            attachment?.mimeType?.toLowerCase().startsWith("video/") === true,
        ));
    const cachedSnap = webSourceConfig.cachedSnapshot;
    const sourceModeOptions = locale === "en-US"
      ? [
          { value: "goal", label: "Task Goal", hint: "Provided at runtime" },
          { value: "text", label: "Text / Snippet", hint: "Fixed text content" },
          { value: "media", label: "Media Assets", hint: "Images / Video / Audio" },
          { value: "files", label: "Files / Directory", hint: "Workspace or external mount" },
          { value: "web", label: "Web URL", hint: "Fetch page Markdown & screenshot" },
        ]
      : SOURCE_MODE_OPTIONS;
    const webFetchModeOptions = locale === "en-US"
      ? [
          { value: "fast", label: "Fast Static Markdown", hint: "Lightweight for docs & articles" },
          { value: "browser", label: "Browser Render + Screenshot", hint: "For dynamic SPAs & screenshots" },
        ]
      : WEB_FETCH_MODE_OPTIONS;
    const webRefreshPolicyOptions = locale === "en-US"
      ? [
          { value: "cached", label: "Reuse Cached Snapshot", hint: "Prefer last fetched snapshot" },
          { value: "always", label: "Refetch Every Run", hint: "Always fetch fresh content" },
        ]
      : WEB_REFRESH_POLICY_OPTIONS;
    return (
    <div className="field schema-field" data-testid="inspector-source-editor">
      <span className="field-label">{pickLocale(locale, "素材来源", "Source Mode")}</span>
      <CalciteSelect
        value={String(sourceConfig.mode ?? "goal")}
        testId="inspector-source-mode"
        ariaLabel={pickLocale(locale, "素材模式", "Source Mode")}
        options={sourceModeOptions}
        onValueChange={(next) => {
          if (next === "web" && !sourceConfig.web) {
            setSourceConfig(
              { mode: next, web: { url: "", fetchMode: "fast", refreshPolicy: "cached", includeScreenshot: false } },
              { immediate: true },
            );
          } else {
            setSourceConfig({ mode: next }, { immediate: true });
          }
        }}
      />

      {selectedNode.primitive === "source" && isWebMode && (
        <div
          data-testid="inspector-web-source-config"
          style={{
            marginTop: 10,
            padding: "10px",
            borderRadius: 10,
            border: "1px solid var(--border)",
            background: "var(--surface-2)",
            color: "var(--text-1)",
            display: "grid",
            gap: 8,
          }}
        >
          <span className="eyebrow" style={{ margin: 0 }}>
            {pickLocale(locale, "WEB RESOURCE · 网页资源配置", "WEB SOURCE CONFIG")}
          </span>
          <label style={{ display: "grid", gap: 4, fontSize: 11.5 }}>
            {pickLocale(locale, "目标网页 URL", "Target URL")}
            <input
              data-testid="inspector-web-url"
              className="mono"
              value={String(webSourceConfig.url ?? "")}
              placeholder="https://example.com/article"
              onChange={(e) => {
                setWebFetchError(null);
                setWebSourceConfig({ url: e.target.value });
              }}
            />
          </label>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            <div style={{ display: "grid", gap: 4 }}>
              <span style={{ fontSize: 11.5, color: "var(--text-2)" }}>{pickLocale(locale, "抓取方式", "Fetch Mode")}</span>
              <CalciteSelect
                compact
                testId="inspector-web-fetch-mode"
                ariaLabel={pickLocale(locale, "网页抓取方式", "Fetch Mode")}
                value={webSourceConfig.fetchMode === "browser" ? "browser" : "fast"}
                options={webFetchModeOptions}
                onValueChange={(next) =>
                  setWebSourceConfig({ fetchMode: next === "browser" ? "browser" : "fast" }, { immediate: true })
                }
              />
            </div>
            <div style={{ display: "grid", gap: 4 }}>
              <span style={{ fontSize: 11.5, color: "var(--text-2)" }}>{pickLocale(locale, "刷新策略", "Refresh Policy")}</span>
              <CalciteSelect
                compact
                testId="inspector-web-refresh-policy"
                ariaLabel={pickLocale(locale, "网页刷新策略", "Refresh Policy")}
                value={webSourceConfig.refreshPolicy === "always" ? "always" : "cached"}
                options={webRefreshPolicyOptions}
                onValueChange={(next) =>
                  setWebSourceConfig({ refreshPolicy: next === "always" ? "always" : "cached" }, { immediate: true })
                }
              />
            </div>
          </div>
          <label style={{ display: "grid", gap: 4, fontSize: 11.5 }}>
            {pickLocale(locale, "等待选择器（可选，浏览器渲染模式下生效）", "Wait Selector (optional, browser mode only)")}
            <input
              data-testid="inspector-web-wait-selector"
              className="mono"
              value={String(webSourceConfig.waitSelector ?? "")}
              placeholder={pickLocale(locale, "例如：main, article, .content", "e.g. main, article, .content")}
              onChange={(e) => setWebSourceConfig({ waitSelector: e.target.value })}
            />
          </label>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11.5, cursor: "pointer" }}>
              <input
                type="checkbox"
                data-testid="inspector-web-include-screenshot"
                checked={Boolean(webSourceConfig.includeScreenshot)}
                onChange={(e) => setWebSourceConfig({ includeScreenshot: e.target.checked }, { immediate: true })}
              />
              {pickLocale(locale, "附带网页截图", "Include Screenshot")}
            </label>
            <button
              type="button"
              className="btn tiny primary"
              data-testid="inspector-web-fetch-preview-btn"
              disabled={webFetchBusy || !String(webSourceConfig.url ?? "").trim()}
              onClick={() => void triggerWebFetchPreview()}
            >
              {webFetchBusy
                ? pickLocale(locale, "抓取中…", "Fetching…")
                : pickLocale(locale, "立即抓取预览", "Fetch Preview")}
            </button>
          </div>
          {webFetchError && (
            <p className="hint" data-testid="inspector-web-fetch-error" style={{ margin: 0, color: "var(--red, #DC2626)" }}>
              {webFetchError}
            </p>
          )}
          {cachedSnap && (
            <div
              data-testid="inspector-web-snapshot-card"
              style={{
                padding: "8px 10px",
                borderRadius: 8,
                border: "1px solid var(--border)",
                background: "var(--surface-1)",
                color: "var(--text-1)",
                display: "grid",
                gap: 4,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                <strong style={{ fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {cachedSnap.title || cachedSnap.url}
                </strong>
                <span className="badge mono" style={{ fontSize: 10 }}>
                  {cachedSnap.fetchModeUsed === "browser"
                    ? pickLocale(locale, "浏览器渲染", "Browser")
                    : pickLocale(locale, "静态速抓", "Fast")}
                </span>
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8, fontSize: 10.5, color: "var(--text-2)" }}>
                <span>
                  {pickLocale(
                    locale,
                    `正文字数：${(cachedSnap.charCount ?? cachedSnap.markdown.length).toLocaleString()} 字`,
                    `Length: ${(cachedSnap.charCount ?? cachedSnap.markdown.length).toLocaleString()} chars`,
                  )}
                </span>
                <span>
                  {pickLocale(locale, "抓取时间：", "Fetched: ")}
                  {new Date(cachedSnap.fetchedAt).toLocaleString()}
                </span>
                <span>
                  {cachedSnap.screenshotUri
                    ? pickLocale(locale, `已截图 (${cachedSnap.screenshotUri})`, `Screenshot (${cachedSnap.screenshotUri})`)
                    : pickLocale(locale, "无截图", "No screenshot")}
                </span>
              </div>
              {cachedSnap.excerpt && (
                <p style={{ margin: "2px 0 0", fontSize: 11, color: "var(--text-2)", lineHeight: 1.45 }}>
                  {cachedSnap.excerpt}
                </p>
              )}
            </div>
          )}
        </div>
      )}

      {selectedNode.primitive === "source" && isVideoSource && (
        <div
          data-testid="inspector-video-parse-config"
          style={{
            marginTop: 10,
            padding: "10px",
            borderRadius: 10,
            border: "1px solid var(--border)",
            background: "var(--surface-2)",
            color: "var(--text-1)",
            display: "grid",
            gap: 8,
          }}
        >
          <span className="eyebrow" style={{ margin: 0 }}>
            {pickLocale(locale, "原生视频解析 · 内置 FFMPEG", "NATIVE VIDEO PARSE · BUNDLED FFMPEG")}
          </span>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11.5, cursor: "pointer" }}>
            <input
              type="checkbox"
              data-testid="inspector-video-parse-enabled"
              checked={videoParseConfig.enabled === true}
              onChange={(event) => setVideoParseConfig({ enabled: event.target.checked }, { immediate: true })}
            />
            {pickLocale(locale, "运行时抽帧并生成镜头时间码索引", "Extract frames and build a timecode index at runtime")}
          </label>
          {videoParseConfig.enabled === true && (
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8 }}>
              <label style={{ display: "grid", gap: 4, fontSize: 11 }}>
                {pickLocale(locale, "间隔（秒）", "Interval (s)")}
                <input
                  data-testid="inspector-video-interval"
                  type="number"
                  min={0.5}
                  max={30}
                  step={0.5}
                  value={Number(videoParseConfig.intervalSec ?? 2)}
                  onChange={(event) =>
                    setVideoParseConfig({ intervalSec: Number(event.target.value) || 2 }, { immediate: true })
                  }
                />
              </label>
              <label style={{ display: "grid", gap: 4, fontSize: 11 }}>
                {pickLocale(locale, "最多帧数", "Max frames")}
                <input
                  data-testid="inspector-video-max-frames"
                  type="number"
                  min={1}
                  max={60}
                  value={Number(videoParseConfig.maxFrames ?? 16)}
                  onChange={(event) =>
                    setVideoParseConfig({ maxFrames: Number(event.target.value) || 16 }, { immediate: true })
                  }
                />
              </label>
              <label style={{ display: "grid", gap: 4, fontSize: 11 }}>
                {pickLocale(locale, "帧宽", "Frame width")}
                <input
                  data-testid="inspector-video-frame-width"
                  type="number"
                  min={160}
                  max={1920}
                  step={40}
                  value={Number(videoParseConfig.frameWidth ?? 640)}
                  onChange={(event) =>
                    setVideoParseConfig({ frameWidth: Number(event.target.value) || 640 }, { immediate: true })
                  }
                />
              </label>
            </div>
          )}
          <p className="hint" style={{ margin: 0 }}>
            {pickLocale(
              locale,
              "帧写入工作区 video-frames/，下游视觉 Agent 可直接读取；关闭时保持普通视频素材透传。",
              "Frames are written to workspace video-frames/ for downstream vision agents; disabled keeps plain pass-through.",
            )}
          </p>
        </div>
      )}

      <span className="field-label" style={{ marginTop: 10 }}>{pickLocale(locale, "文本内容", "Text Content")}</span>
      <MarkdownField
        data-testid="inspector-source-content"
        ariaLabel={pickLocale(locale, "文本内容", "Text Content")}
        rows={5}
        value={String(sourceConfig.defaultContent ?? "")}
        placeholder={pickLocale(locale, "粘贴固定文本 / 片段，或留空由运行时任务目标提供。", "Paste fixed text/snippet, or leave empty to use runtime task goal.")}
        onChange={(next) => setSourceConfig({ defaultContent: next })}
      />

      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 10 }}>
        <span className="field-label" style={{ margin: 0 }}>
          {pickLocale(locale, `素材附件 · ${sourceAttachments.length}`, `Attachments · ${sourceAttachments.length}`)}
        </span>
        {sourceAttachments.length > 0 && (
          <button
            type="button"
            className="link"
            onClick={() => {
              setSourceConfig({ attachments: [] }, { immediate: true });
              setPreviewAttachmentId(null);
            }}
          >
            {pickLocale(locale, "清空全部", "Clear All")}
          </button>
        )}
      </div>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        <input
          data-testid="inspector-attachment-uri"
          value={attachmentUriDraft}
          placeholder={pickLocale(locale, "输入项目内文件路径（如 docs/说明.md）", "Workspace file path (e.g. docs/spec.md)")}
          onChange={(event) => {
            setAttachmentUriDraft(event.target.value);
            setAttachmentError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              event.preventDefault();
              addAttachmentFromDraft();
            }
          }}
          style={{ flex: "1 1 220px", minWidth: 0 }}
        />
        <button type="button" className="btn tiny primary" data-testid="inspector-add-attachment" onClick={addAttachmentFromDraft}>
          <IconPlus size={10} /> {pickLocale(locale, "添加素材", "Add Asset")}
        </button>
      </div>
      {attachmentError && <p className="hint" style={{ color: "var(--red, #b3403a)" }}>{attachmentError}</p>}
      {sourceAttachments.length === 0 ? (
        <p className="hint">
          {pickLocale(
            locale,
            "还没有素材。可从左侧「素材库」直接拖到画布，或输入文件路径添加。",
            "No attachments yet. Drag files from Resources onto canvas or enter a file path above.",
          )}
        </p>
      ) : (
        <ul className="override-list" data-testid="inspector-attachment-list" style={{ listStyle: "none", padding: 0, margin: "6px 0 0", display: "grid", gap: 6 }}>
          {sourceAttachments.map((attachment) => {
            const isDirectUrl = /^(https?:|data:|blob:)/i.test(String(attachment.uri ?? "").trim());
            const canLoadLocalMedia =
              isDirectUrl || (transport.mode === "live" && (isDesktopApp() || Boolean(props.mediaTicket)));
            const resolvedUrl =
              (attachment.kind === "image" || attachment.kind === "video" || attachment.kind === "audio") && canLoadLocalMedia
                ? resolveMediaUrl(attachment.uri, {
                    baseUrl: server.connection.baseUrl,
                    graphId: topology.id,
                    ticket: isDesktopApp() ? undefined : props.mediaTicket,
                    cacheKey: `${topology.version}-${server.mediaRevision}`,
                  })
                : null;
            const previewable = Boolean(resolvedUrl);
            const sizeKb = typeof attachment.sizeBytes === "number" ? `${(attachment.sizeBytes / 1024).toFixed(1)} KB` : null;
            return (
              <li
                key={attachment.id}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  padding: "6px 8px",
                  borderRadius: 8,
                  border: "1px solid var(--border)",
                  background: "var(--surface-2)",
                  color: "var(--text-1)",
                  flexWrap: "wrap",
                }}
              >
                {attachment.kind === "image" && resolvedUrl ? (
                  <img
                    src={resolvedUrl}
                    alt={attachment.name ?? attachment.uri}
                    onClick={() =>
                      openMediaLightbox({
                        src: resolvedUrl,
                        title: attachment.name ?? attachment.uri,
                        kind: "image",
                        nodeUid: selectedNode.uid,
                      })
                    }
                    style={{ width: 26, height: 26, objectFit: "cover", borderRadius: 5, border: "1px solid var(--border)", flex: "none", cursor: "zoom-in" }}
                  />
                ) : (
                  <span title={attachment.uri} style={{ display: "inline-flex", color: "var(--text-2)" }}><AttachmentIcon kind={attachment.kind} size={14} /></span>
                )}
                <div style={{ flex: "1 1 150px", minWidth: 0, display: "grid", gap: 1 }}>
                  <span style={{ fontSize: 11.5, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {attachment.name ?? attachment.uri}
                  </span>
                  <span className="subtle" title={attachment.uri} style={{ fontSize: 10, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {formatAttachmentKindLocalized(attachment.kind, locale)}{sizeKb ? ` · ${sizeKb}` : ""}
                  </span>
                </div>
                {attachment.uri.startsWith("mount://workspace/") && (
                  <button
                    type="button"
                    className="link"
                    data-testid="source-attachment-open-editor"
                    onClick={() => dispatchOpenWorkspaceFile({ path: attachment.uri.replace(/^mount:\/\/workspace\//, "") })}
                  >
                    {pickLocale(locale, "编辑器打开", "Edit")}
                  </button>
                )}
                <button
                  type="button"
                  className="link"
                  onClick={() => setPreviewAttachmentId(previewAttachmentId === attachment.id ? null : attachment.id)}
                >
                  {previewAttachmentId === attachment.id
                    ? pickLocale(locale, "收起", "Hide")
                    : pickLocale(locale, "预览", "Preview")}
                </button>
                <button type="button" className="link" onClick={() => removeAttachment(attachment.id)}>
                  {pickLocale(locale, "移除", "Remove")}
                </button>
                {previewAttachmentId === attachment.id && (
                  <div style={{ flexBasis: "100%", marginTop: 4 }}>
                    {previewable && resolvedUrl && attachment.kind === "image" ? (
                      <img
                        src={resolvedUrl}
                        alt={attachment.name ?? attachment.uri}
                        onClick={() =>
                          openMediaLightbox({
                            src: resolvedUrl,
                            title: attachment.name ?? attachment.uri,
                            kind: "image",
                            nodeUid: selectedNode.uid,
                          })
                        }
                        style={{ maxWidth: "100%", maxHeight: 180, borderRadius: 8, border: "1px solid var(--border)", display: "block", cursor: "zoom-in" }}
                      />
                    ) : previewable && resolvedUrl && attachment.kind === "video" ? (
                      <video
                        src={resolvedUrl}
                        controls
                        playsInline
                        onClick={() =>
                          openMediaLightbox({
                            src: resolvedUrl,
                            title: attachment.name ?? attachment.uri,
                            kind: "video",
                            nodeUid: selectedNode.uid,
                          })
                        }
                        style={{ width: "100%", maxHeight: 180, borderRadius: 8, background: "#141416", cursor: "zoom-in" }}
                      />
                    ) : previewable && resolvedUrl && attachment.kind === "audio" ? (
                      <audio src={resolvedUrl} controls style={{ width: "100%" }} />
                    ) : (
                      <span className="mono" style={{ fontSize: 9.5, color: "var(--text-2)", wordBreak: "break-all" }}>{attachment.uri}</span>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
    );
  };

  return { renderSourceEditor };
}
