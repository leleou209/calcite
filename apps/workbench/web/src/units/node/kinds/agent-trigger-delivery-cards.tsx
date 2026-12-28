/**
 * U03 Delivery galleries, web source, inline text source, text/script previews,
 * exposed parameter controls footer, delivery tray footer, and agent cost bar.
 */
import type { ExposedControlDef, MediaAttachment, NodeClassId, NodeConfig } from "../../../types.ts";
import { ExcalidrawMiniPreview } from "../../../components/ExcalidrawMiniPreview.tsx";
import { AttachmentIcon, UiIcon } from "../../../components/icons.tsx";
import { MarkdownView } from "../../../components/MarkdownField.tsx";
import { MediaOutputStrip } from "../../../components/MediaOutputStrip.tsx";
import {
  SINGLE_TEXT_MAX_H_DEFAULT,
  SINGLE_TEXT_MAX_H_DELIVERY,
} from "../../../lib/canvas-constants.ts";
import { extractScriptErrorDetail } from "../../../lib/error-diagnostics-ui.ts";
import { openMediaEditor, openMediaLightbox } from "../../../lib/media-preview.ts";
import { pickLocale, type LocaleId } from "../../../lib/i18n.ts";
import type { CalciteFlowNodeData, DisplayAttachment } from "../node-card-types.ts";
import { InlineDraftInput, InlineDraftTextarea } from "../node-card-controls.tsx";
import { InlineExposedControlsSection } from "../node-card-exposed-section.tsx";
import { localizeEmptySummaryForPrimitive, localizeFallbackBodyText, localizePreviewModeText } from "../node-card-i18n.tsx";
import { WebSourceCard } from "./web-source-card.tsx";
import { CHIP_BG, DIVIDER, INK, LINE, MUTED, NODE_BG, PAPER, tintBg, tintBorder, tintFg } from "../node-card-tokens.ts";

export interface DeliveryAndPreviewSectionsProps {
  readonly data: CalciteFlowNodeData;
  readonly nodeClass: NodeClassId;
  readonly locale: LocaleId;
  readonly color: string;
  readonly isMediaFrame: boolean;
  readonly isWebSource: boolean;
  readonly isCollapsed: boolean;
  readonly isChamber: boolean;
  readonly canInlineEdit: boolean;
  readonly canEditExposedControls: boolean;
  readonly hasVisibleExposedControls: boolean;
  readonly visibleExposedControls: ExposedControlDef[];
  readonly hasExplicitCardSections: boolean;
  readonly showSection: (sectionId: string) => boolean;
  readonly badgeSurface: string;
  readonly badgeInk: string;
  readonly badgeBorderBase: string;
  readonly attachments: MediaAttachment[];
  readonly displayAttachments: DisplayAttachment[];
  readonly boardPreviewUrl?: string;
  readonly fullText: string;
  readonly rawNodeError: string;
  readonly nodeErrorSnippet?: string;
  readonly nodeErrorTitle: string;
  readonly scriptErrorDetail: string;
  readonly mediaLoadError: boolean;
  readonly setMediaLoadError: (v: boolean) => void;
  readonly mediaRotation: number;
  readonly patchConfigInline: (patch: Partial<NodeConfig>, label?: string) => void;
  readonly resolveMarkdownImageSrc: (rawSrc: string) => string | null;
  readonly openMarkdownImage: (rawSrc: string, alt: string) => void;
  readonly recordMediaPointerDown: (event: { clientX: number; clientY: number }) => void;
  readonly wasMediaPointerDrag: (event: { clientX: number; clientY: number }) => boolean;
  readonly bodySummaryText: string;
  readonly showGenericSummary: boolean;
  readonly inputPortCount: number;
  readonly outputPortCount: number;
}

export function DeliveryAndPreviewSections({
  data,
  nodeClass,
  locale,
  color,
  isMediaFrame,
  isWebSource,
  isCollapsed,
  isChamber,
  canInlineEdit,
  canEditExposedControls,
  hasVisibleExposedControls,
  visibleExposedControls,
  hasExplicitCardSections,
  showSection,
  badgeSurface,
  badgeInk,
  badgeBorderBase,
  attachments,
  displayAttachments,
  boardPreviewUrl,
  fullText,
  rawNodeError,
  nodeErrorSnippet,
  nodeErrorTitle,
  scriptErrorDetail,
  mediaLoadError,
  setMediaLoadError,
  mediaRotation,
  patchConfigInline,
  resolveMarkdownImageSrc,
  openMarkdownImage,
  recordMediaPointerDown,
  wasMediaPointerDrag,
  bodySummaryText,
  showGenericSummary,
  inputPortCount,
  outputPortCount,
}: DeliveryAndPreviewSectionsProps) {
  return (
    <>
        {!data.showModel && ((showSection("metrics") && data.rounds > 0) || (showSection("output") && data.hasOutput && data.onOpenOutput)) && (
          <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap", flex: "none" }}>
            {showSection("metrics") && data.rounds > 0 && (
              <span
                style={{
                  padding: "1.5px 7px",
                  borderRadius: 999,
                  background: tintBg("var(--yellow)", 16, badgeSurface),
                  border: `1px solid ${tintBorder("var(--yellow)", 46, badgeBorderBase)}`,
                  color: tintFg("var(--warn-ink)", 36, badgeInk),
                  fontSize: 8.5,
                  fontWeight: 700,
                }}
              >
                {pickLocale(locale, `第 ${data.rounds} 轮`, `Round ${data.rounds}`)}
              </span>
            )}
            {showSection("output") && data.hasOutput && data.onOpenOutput && (
              <button
                type="button"
                className="nodrag nopan"
                data-testid={`flow-node-view-output-${data.uid}`}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  data.onOpenOutput?.();
                }}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                  minHeight: 22,
                  padding: "4px 9px",
                  borderRadius: 999,
                  background: tintBg("var(--green)", 16, badgeSurface),
                  border: `1px solid ${tintBorder("var(--green)", 44, badgeBorderBase)}`,
                  color: tintFg("var(--green)", 36, badgeInk),
                  fontSize: 10.5,
                  lineHeight: 1.25,
                  fontWeight: 700,
                  boxSizing: "border-box",
                  cursor: "pointer",
                }}
                title={pickLocale(locale, "在右侧「运行」页签查看完整产出内容", "View full output in the Run tab")}
              >
                <UiIcon name="file-text" size={10} /> {pickLocale(locale, "查看产物", "View Output")}
              </button>
            )}
          </div>
        )}

        {data.isBoardNode && showSection("preview") && (data.mediaPreviewUrl || boardPreviewUrl) && (
          <div
            data-testid={`flow-node-board-preview-${data.uid}`}
            style={{
              height: 112,
              borderRadius: 8,
              overflow: "hidden",
              border: `1px solid ${LINE}`,
              background: PAPER,
              flex: "none",
            }}
          >
            {data.mediaPreviewKind === "image" && data.mediaPreviewUrl && !mediaLoadError ? (
              <img
                src={data.mediaPreviewUrl}
                alt={data.label}
                draggable={false}
                onDragStart={(event) => event.preventDefault()}
                onPointerDown={recordMediaPointerDown}
                onError={() => setMediaLoadError(true)}
                onClick={(event) => {
                  if (wasMediaPointerDrag(event)) return;
                  event.stopPropagation();
                  openMediaLightbox({
                    src: data.mediaPreviewUrl,
                    title: data.label,
                    kind: "image",
                    nodeUid: data.uid,
                  });
                }}
                onDoubleClick={(event) => {
                  event.stopPropagation();
                  const target = event.currentTarget as HTMLImageElement;
                  openMediaEditor({
                    src: target.currentSrc || target.src,
                    title: target.alt || data.label,
                    kind: "image",
                  });
                }}
                style={{ width: "100%", height: "100%", objectFit: "contain", display: "block", cursor: "grab" }}
              />
            ) : boardPreviewUrl ? (
              <ExcalidrawMiniPreview
                url={boardPreviewUrl}
                title={data.label}
                fallbackSummary={data.summary}
                onOpenEditor={data.onOpenEditor}
              />
            ) : null}
          </div>
        )}

        {/* 交付节点 (delivery) 内联图片/媒体完整画廊预览（绝不缩成 20px 小图标） */}
        {nodeClass === "delivery" && showSection("preview") && displayAttachments.some((a) => a.kind === "image" && (a.resolvedUrl || /^(https?:|data:|blob:)/.test(a.uri))) && (() => {
          const imgs = displayAttachments.filter((a) => a.kind === "image" && (a.resolvedUrl || /^(https?:|data:|blob:)/.test(a.uri)));
          return (
            <div
              data-testid={`delivery-media-gallery-${data.uid}`}
              style={{
                display: "grid",
                gridTemplateColumns: imgs.length === 1 ? "1fr" : "repeat(2, 1fr)",
                gap: 5,
                height: imgs.length === 1 ? 168 : imgs.length === 2 ? 148 : imgs.length <= 4 ? 236 : 316,
                flex: "none",
                borderRadius: 8,
                padding: 4,
                background: tintBg("var(--green)", 10),
                border: `1px solid ${tintBorder("var(--green)", 38)}`,
                overflow: "hidden",
              }}
            >
              {imgs.slice(0, 6).map((att, idx) => (
                <img
                  key={att.id ?? `${att.uri}-${idx}`}
                  src={att.resolvedUrl ?? att.uri}
                  alt={att.name ?? att.uri}
                  draggable={false}
                  onDragStart={(event) => event.preventDefault()}
                  onPointerDown={recordMediaPointerDown}
                  onClick={(event) => {
                    if (wasMediaPointerDrag(event)) return;
                    event.stopPropagation();
                    openMediaLightbox({
                      src: att.resolvedUrl ?? att.uri,
                      title: att.name ?? att.uri,
                      kind: "image",
                      nodeUid: data.uid,
                    });
                  }}
                  onDoubleClick={(event) => {
                    event.stopPropagation();
                    const target = event.currentTarget as HTMLImageElement;
                    openMediaEditor({
                      src: target.currentSrc || target.src,
                      title: target.alt || data.label,
                      kind: "image",
                    });
                  }}
                  style={{ width: "100%", height: "100%", objectFit: "contain", background: NODE_BG, borderRadius: 5, display: "block", cursor: "grab" }}
                />
              ))}
            </div>
          );
        })()}

        {/* 交付节点 (delivery) 内联视频 / 音频播放器（支持文案->生图->视频成片直播） */}
        {nodeClass === "delivery" && showSection("preview") && displayAttachments.some((a) => a.kind === "video" || a.kind === "audio") && (
          <MediaOutputStrip
            compact
            attachments={displayAttachments.filter((a) => a.kind === "video" || a.kind === "audio")}
            baseUrl={data.mediaBaseUrl}
            mediaTicket={data.mediaTicket}
            graphId={data.mediaGraphId}
            nodeUid={String(data.uid)}
            nodeLabel={data.label}
            locale={locale}
          />
        )}

        {showSection("attachments") && displayAttachments.length > 0 && nodeClass !== "media_image" && nodeClass !== "media_video" && !(nodeClass === "delivery" && displayAttachments.every((a) => a.kind === "image" && (a.resolvedUrl || /^(https?:|data:|blob:)/.test(a.uri)))) && (
          <div data-testid={`flow-node-attachments-${data.uid}`} style={{ display: "flex", gap: 5, flexWrap: "wrap", flex: "none" }}>
            {displayAttachments.slice(0, 16).map((attachment, idx) => {
              const name = attachment.name ?? attachment.uri;
              const thumbUrl = attachment.resolvedUrl ?? (/^(https?:|data:|blob:)/.test(attachment.uri) ? attachment.uri : undefined);
              const previewable = attachment.kind === "image" && Boolean(thumbUrl);
              const label = name;
              return (
                <span
                  key={attachment.id ?? `${attachment.uri}-${idx}`}
                  title={attachment.uri}
                  data-testid="flow-node-attachment"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                    maxWidth: 220,
                    padding: previewable ? "3px 7px 3px 3px" : "2.5px 7px",
                    borderRadius: 7,
                    background: CHIP_BG,
                    border: `1px solid ${LINE}`,
                    fontSize: 8.5,
                    color: INK,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {previewable && thumbUrl ? (
                    <img src={thumbUrl} alt={name} draggable={false} onDragStart={(event) => event.preventDefault()} style={{ width: 34, height: 34, objectFit: "contain", background: PAPER, borderRadius: 4, flex: "none" }} />
                  ) : (
                    <AttachmentIcon kind={attachment.kind} size={11} />
                  )}
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</span>
                </span>
              );
            })}
            {displayAttachments.length > 16 && (
              <span style={{ fontSize: 8.5, color: MUTED }}>+{displayAttachments.length - 16}</span>
            )}
          </div>
        )}

        {!isCollapsed && nodeErrorSnippet && nodeClass !== "script" && (
          <div
            className="node-error-callout"
            data-testid={`flow-node-error-${data.uid}`}
            title={nodeErrorTitle}
          >
            <span className="node-error-callout-icon" aria-hidden="true"><UiIcon name="alert-circle" size={11} /></span>
            <span className="node-error-callout-text">{nodeErrorSnippet}</span>
          </div>
        )}

        {/* 网页资源专属浏览器卡片（source.mode === "web"） */}
        {isWebSource && showSection("preview") && (
          <WebSourceCard
            nodeUid={String(data.uid)}
            label={data.label}
            webSource={data.webSource}
            screenshotUrl={data.webScreenshotUrl}
            fetching={data.webFetching}
            canInlineEdit={canInlineEdit}
            locale={locale}
            onPatchConfig={patchConfigInline}
            onFetch={data.onFetchWebSource}
          />
        )}

        {/* ComfyUI 风格内联直改文本源（resource 非媒体/非网页卡片在编辑模式下可直接编辑文本） */}
        {nodeClass === "resource" && showSection("preview") && !isMediaFrame && !data.isBoardNode && !isWebSource && canInlineEdit && (
          <div className="nodrag nowheel calcite-inline-widget" onMouseDown={(e) => e.stopPropagation()}>
            <InlineDraftTextarea
              testId={`inline-source-text-${data.uid}`}
              value={data.sourceDefaultContent ?? ""}
              placeholder={pickLocale(locale, "直接输入任务目标或固定文本素材…", "Enter task goal or text snippet…")}
              rows={3}
              maxHeight={SINGLE_TEXT_MAX_H_DEFAULT}
              style={{
                minHeight: 58,
                background: PAPER,
                borderColor: LINE,
                color: INK,
              }}
              onCommit={(next) =>
                patchConfigInline(
                  { source: { defaultContent: next } },
                  "更新素材文本",
                )
              }
            />
          </div>
        )}

        {/* 单个纯文本预览区：单块内限高滚动（maxHeight），而外框始终完整包裹全部内容块（绝不裸露溢出） */}
        {nodeClass !== "bundle_ops" &&
          nodeClass !== "media_image" &&
          nodeClass !== "media_video" &&
          nodeClass !== "knowledge" &&
          !isWebSource &&
          !(nodeClass === "resource" && !isMediaFrame && !data.isBoardNode && canInlineEdit) &&
          !(nodeClass === "verifier" && data.classCard?.verifierMode === "compare_picker") &&
          (nodeClass === "delivery"
            ? showSection("preview")
            : nodeClass === "resource"
              ? showSection("preview")
              : nodeClass === "script"
                ? (data.hasOutput ? showSection("output") : showSection("command"))
                : nodeClass === "gate"
                  ? showSection("approval")
                  : nodeClass === "subgraph"
                    ? showSection("target")
                    : nodeClass === "verifier"
                      ? (showSection("criteria") || showSection("verdict"))
                      : (data.hasOutput ? showSection("output") : showSection("prompt"))) &&
          !(
            isChamber &&
            (!fullText ||
              fullText === `包含 ${data.chamberInnerCount ?? 0} 个步骤` ||
              fullText === "空白子流程 · 双击进入编排步骤")
          ) && (() => {
            const isPlainMonoBody =
              nodeClass === "script" || (nodeClass === "delivery" && data.classCard?.previewMode === "json");
            const scriptPreservedPreview =
              nodeClass === "script"
                ? data.runState === "failed"
                  ? data.scriptCodePreview?.trim() ||
                    (fullText && fullText !== rawNodeError ? fullText : "")
                  : data.hasOutput
                    ? fullText
                    : data.scriptCodePreview?.trim() || fullText
                : fullText;
            const bodyContent =
              nodeClass === "delivery" && !data.hasOutput
                ? ""
                : localizeFallbackBodyText(scriptPreservedPreview, data.primitive, locale);
            const bodyEmptyText =
              nodeClass === "delivery" && !data.hasOutput
                ? pickLocale(locale, "运行后在此预览最终结果", "Final output will preview here after running")
                : attachments.length > 0
                  ? pickLocale(locale, "素材已就绪，等待运行。", "Assets ready; waiting to run.")
                  : localizeEmptySummaryForPrimitive(data.primitive, locale);
            return (
              <>
                <div
                  title={
                    nodeClass === "delivery" && !data.hasOutput
                      ? pickLocale(locale, "运行后在此预览最终结果", "Final output will preview here after running")
                      : bodyContent
                  }
                  data-testid={nodeClass === "script" ? "script-terminal-body" : nodeClass === "delivery" ? "delivery-preview-body" : undefined}
                  onMouseEnter={(e) => {
                    const el = e.currentTarget;
                    el.classList.toggle("nowheel", el.scrollHeight > el.clientHeight + 2);
                  }}
                  style={{
                    margin: 0,
                    flex: "1 0 auto",
                    minHeight: nodeClass === "delivery" ? 88 : 52,
                    maxHeight: nodeClass === "delivery" ? SINGLE_TEXT_MAX_H_DELIVERY : SINGLE_TEXT_MAX_H_DEFAULT,
                    overflow: "auto",
                    whiteSpace: isPlainMonoBody ? "pre-wrap" : undefined,
                    overflowWrap: "anywhere",
                    color: nodeClass === "script" ? "#D5F5EE" : INK,
                    fontFamily: isPlainMonoBody ? "var(--mono, monospace)" : undefined,
                    fontSize: nodeClass === "script" ? 9.5 : 10,
                    lineHeight: 1.55,
                    background:
                      nodeClass === "script"
                        ? "#0D1A1B"
                        : nodeClass === "delivery"
                          ? tintBg("var(--green)", 6, PAPER)
                          : nodeClass === "resource"
                            ? tintBg("var(--yellow)", 5, PAPER)
                            : PAPER,
                    border:
                      nodeClass === "script"
                        ? "1px solid #134E4A"
                        : nodeClass === "delivery"
                          ? `1px solid ${tintBorder("var(--green)", 32)}`
                          : `1px solid ${LINE}`,
                    borderRadius: 8,
                    padding: "6px 8px",
                  }}
                >
                  {isPlainMonoBody ? (
                    bodyContent || bodyEmptyText
                  ) : (
                    <MarkdownView
                      compact
                      content={bodyContent}
                      emptyText={bodyEmptyText}
                      resolveImageSrc={resolveMarkdownImageSrc}
                      onImageClick={openMarkdownImage}
                    />
                  )}
                </div>
                {!isCollapsed && nodeClass === "script" && data.runState === "failed" && nodeErrorSnippet && (
                  <div
                    className="script-node-error-stack"
                    data-testid={`flow-node-script-error-${data.uid}`}
                  >
                    <div
                      className="node-error-callout"
                      data-testid={`flow-node-error-${data.uid}`}
                      title={nodeErrorTitle}
                    >
                      <span className="node-error-callout-icon" aria-hidden="true"><UiIcon name="alert-circle" size={11} /></span>
                      <span className="node-error-callout-text">{nodeErrorSnippet}</span>
                    </div>
                    {scriptErrorDetail && scriptErrorDetail !== nodeErrorSnippet && (
                      <div
                        className="script-node-error-detail"
                        data-testid={`flow-node-script-error-detail-${data.uid}`}
                        title={nodeErrorTitle}
                      >
                        {scriptErrorDetail}
                      </div>
                    )}
                  </div>
                )}
              </>
            );
          })()}

        {/* ── ComfyUI 风格内联调值区（Prefab / 实例声明的 showOnCard 暴露参数） ── */}
        {hasVisibleExposedControls && (
          <InlineExposedControlsSection
            nodeUid={String(data.uid)}
            controls={visibleExposedControls}
            paramValues={data.paramValues}
            socketizedParams={data.socketizedParams}
            isV2Geometry={Boolean(data.geometry)}
            disabled={!canEditExposedControls}
            locale={locale}
            onUpdate={data.onUpdateExposedControl}
            onToggleParamSocket={data.onToggleParamSocket}
          />
        )}

        {/* ── 2. 交付节点 (delivery) 底部保存文件 / 仅预览状态栏（编辑模式支持直改保存开关与输出路径） ── */}
        {nodeClass === "delivery" && showSection("export") && (
          <div
            data-testid="delivery-tray-footer"
            className={canInlineEdit ? "nodrag nowheel" : undefined}
            onMouseDown={canInlineEdit ? (e) => e.stopPropagation() : undefined}
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 6,
              padding: "3px 7px",
              borderRadius: 6,
              background: data.classCard?.writeFile ? tintBg("var(--green)", 14) : CHIP_BG,
              border: `1px solid ${data.classCard?.writeFile ? tintBorder("var(--green)", 40) : LINE}`,
              color: data.classCard?.writeFile ? tintFg("var(--green)", 36) : MUTED,
              fontSize: 8.5,
              fontWeight: 700,
              flex: "none",
              overflow: "hidden",
            }}
          >
            {canInlineEdit ? (
              <div
                data-testid={`inline-delivery-controls-${data.uid}`}
                className="calcite-inline-widget-row"
                style={{ flex: 1, minWidth: 0, flexWrap: "nowrap" }}
              >
                <button
                  type="button"
                  className="nodrag nopan"
                  onClick={(e) => {
                    e.stopPropagation();
                    const nextWrite = !data.classCard?.writeFile;
                    patchConfigInline(
                      {
                        sink: {
                          writeFile: nextWrite,
                          ...(nextWrite && !data.classCard?.outputPath
                            ? { outputPath: pickLocale(locale, "输出/交付结果.md", "output/result.md") }
                            : {}),
                        },
                      },
                      nextWrite ? "开启保存文件" : "切换为仅预览",
                    );
                  }}
                  style={{
                    border: `1px solid ${data.classCard?.writeFile ? tintBorder("var(--green)", 44) : LINE}`,
                    background: NODE_BG,
                    color: data.classCard?.writeFile ? tintFg("var(--green)", 36) : INK,
                    borderRadius: 5,
                    padding: "1.5px 6px",
                    fontSize: 8.5,
                    fontWeight: 700,
                    cursor: "pointer",
                    whiteSpace: "nowrap",
                    flex: "none",
                  }}
                >
                  <UiIcon name={data.classCard?.writeFile ? "save" : "eye"} size={10} />{" "}
                  {data.classCard?.writeFile
                    ? pickLocale(locale, "保存文件", "Save File")
                    : pickLocale(locale, "仅预览", "Preview Only")}
                </button>
                {data.classCard?.writeFile ? (
                  <InlineDraftInput
                    testId={`inline-delivery-path-${data.uid}`}
                    value={data.classCard?.outputPath || ""}
                    placeholder={pickLocale(locale, "输出/交付结果.md", "output/result.md")}
                    onCommit={(next) =>
                      patchConfigInline({ sink: { writeFile: true, outputPath: next.trim() } }, "更新保存路径")
                    }
                  />
                ) : (
                  <span style={{ flex: 1, fontSize: 8.5, opacity: 0.78, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {pickLocale(locale, "仅画布预览", "Canvas preview only")}
                  </span>
                )}
              </div>
            ) : (
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {data.classCard?.writeFile
                  ? pickLocale(
                      locale,
                      `保存文件 ${data.classCard.outputPath || "输出/交付结果.md"}`,
                      `Save ${data.classCard.outputPath || "output/result.md"}`,
                    )
                  : <><UiIcon name="eye" size={10} /> {pickLocale(locale, "仅预览", "Preview Only")}</>}
              </span>
            )}
            <span style={{ opacity: 0.75, flex: "none" }}>
              {localizePreviewModeText(data.classCard?.previewMode, locale)}
            </span>
          </div>
        )}

        {/* ── 3. AI 角色 (agent) 底部费用 / 状态条（仅产生费用时显示） ── */}
        {nodeClass === "agent" && showSection("metrics") && typeof data.classCard?.costUsd === "number" && data.classCard.costUsd > 0 && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              fontSize: 8.5,
              color: MUTED,
              flex: "none",
            }}
          >
            <span>{pickLocale(locale, "费用", "Cost")}</span>
            <span className="mono">${data.classCard.costUsd.toFixed(4)}</span>
          </div>
        )}

        {/* ── 显式配置 cardSections 时的端口/引脚摘要底条（工厂与画布保持 1:1 一致） ── */}
        {hasExplicitCardSections && (showSection("ports") || (isChamber && showSection("pinSummary"))) && nodeClass !== "bundle_ops" && (
          <div
            data-testid={`flow-node-ports-summary-${data.uid}`}
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              fontSize: 8.5,
              color: MUTED,
              paddingTop: 4,
              borderTop: `1px dashed ${LINE}`,
              flex: "none",
            }}
          >
            <span>{pickLocale(locale, `输入 ${inputPortCount}`, `Inputs ${inputPortCount}`)}</span>
            <span>{pickLocale(locale, `输出 ${outputPortCount}`, `Outputs ${outputPortCount}`)}</span>
          </div>
        )}
    </>
  );
}
