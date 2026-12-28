/**
 * U03 Media frame (shape="media") and compact pill (shape="compact") card bodies.
 */
import type { MutableRefObject } from "react";
import type { ExposedControlDef, MediaAttachment, NodeClassId } from "../../../types.ts";
import { ExcalidrawMiniPreview } from "../../../components/ExcalidrawMiniPreview.tsx";
import { AttachmentIcon, ElementIcon, NodeClassIcon, UiIcon } from "../../../components/icons.tsx";
import { openMediaEditor, openMediaLightbox } from "../../../lib/media-preview.ts";
import { pickLocale, type LocaleId } from "../../../lib/i18n.ts";
import type { CalciteFlowNodeData } from "../node-card-types.ts";
import { RunStateMark } from "../node-card-i18n.tsx";
import { InlineExposedControlsSection } from "../node-card-exposed-section.tsx";
import { INK, LINE, MUTED, NODE_BG, PAPER, tintBg, tintBorder, tintFg } from "../node-card-tokens.ts";

export interface MediaFrameViewProps {
  readonly data: CalciteFlowNodeData;
  readonly nodeClass: NodeClassId;
  readonly locale: LocaleId;
  readonly borderRadius: number;
  readonly isBypassed: boolean;
  readonly isCollapsed: boolean;
  readonly boardPreviewUrl?: string;
  readonly attachments: MediaAttachment[];
  readonly mediaLoadError: boolean;
  readonly setMediaLoadError: (v: boolean) => void;
  readonly videoPoster: string | null;
  readonly setVideoPoster: (v: string | null) => void;
  readonly setNaturalDims: (v: { w: number; h: number } | null) => void;
  readonly mediaRotation: number;
  readonly autoFittedUrlRef: MutableRefObject<string | null>;
  readonly nodeErrorSnippet?: string;
  readonly nodeErrorTitle: string;
  readonly hasVisibleExposedControls: boolean;
  readonly visibleExposedControls: ExposedControlDef[];
  readonly canEditExposedControls: boolean;
  readonly recordMediaPointerDown: (event: { clientX: number; clientY: number }) => void;
  readonly wasMediaPointerDrag: (event: { clientX: number; clientY: number }) => boolean;
}

export function MediaFrameView({
  data,
  nodeClass,
  locale,
  borderRadius,
  isBypassed,
  isCollapsed,
  boardPreviewUrl,
  attachments,
  mediaLoadError,
  setMediaLoadError,
  videoPoster,
  setVideoPoster,
  setNaturalDims,
  mediaRotation,
  autoFittedUrlRef,
  nodeErrorSnippet,
  nodeErrorTitle,
  hasVisibleExposedControls,
  visibleExposedControls,
  canEditExposedControls,
  recordMediaPointerDown,
  wasMediaPointerDrag,
}: MediaFrameViewProps) {
  return (
        <div
          data-testid={`media-frame-body-${data.uid}`}
          style={{
            position: "relative",
            flex: 1,
            minHeight: 0,
            display: "flex",
            flexDirection: "column",
            overflow: "hidden",
            background: PAPER,
          }}
        >
          <div style={{ flex: 1, minHeight: 0, display: "grid", placeItems: "center", position: "relative", overflow: "hidden", padding: (data.mediaPreviewUrl && !mediaLoadError) || (data.isBoardNode && boardPreviewUrl) ? 6 : 12 }}>
            {data.mediaPreviewUrl && !mediaLoadError && data.mediaPreviewKind === "image" ? (
              <img
                src={data.mediaPreviewUrl}
                alt={data.label}
                draggable={false}
                onDragStart={(event) => event.preventDefault()}
                onPointerDown={recordMediaPointerDown}
                onLoad={(e) => {
                  const img = e.currentTarget;
                  if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                    setNaturalDims({ w: img.naturalWidth, h: img.naturalHeight });
                    if (!data.customSized && autoFittedUrlRef.current !== data.mediaPreviewUrl) {
                      autoFittedUrlRef.current = data.mediaPreviewUrl ?? null;
                      data.onAutoFitMediaSize?.(img.naturalWidth, img.naturalHeight);
                    }
                  }
                }}
                onError={() => setMediaLoadError(true)}
                onClick={(event) => {
                  if (wasMediaPointerDrag(event)) return;
                  event.stopPropagation();
                  openMediaLightbox({
                    src: data.mediaPreviewUrl,
                    title: attachments[0]?.name ?? data.label,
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
                style={{
                  width: "100%",
                  height: "100%",
                  objectFit: "contain",
                  borderRadius: 6,
                  display: "block",
                  cursor: "grab",
                  transform: mediaRotation ? `rotate(${mediaRotation}deg)` : undefined,
                }}
              />
            ) : data.mediaPreviewUrl && !mediaLoadError && data.mediaPreviewKind === "video" ? (
              <>
                {/* 隐藏 video 仅负责解码首帧；卡片用 poster 图铺满，避开 Chromium 在缩放画布内联 video 纹理不随 object-fit 缩放的渲染缺陷。 */}
                <video
                  src={data.mediaPreviewUrl}
                  muted
                  playsInline
                  preload="auto"
                  className="nodrag"
                  aria-hidden="true"
                  onLoadedMetadata={(e) => {
                    const v = e.currentTarget;
                    if (v.videoWidth > 0 && v.videoHeight > 0) {
                      setNaturalDims({ w: v.videoWidth, h: v.videoHeight });
                    }
                  }}
                  onLoadedData={(e) => {
                    const v = e.currentTarget;
                    if (v.videoWidth <= 0 || v.videoHeight <= 0) return;
                    const canvas = document.createElement("canvas");
                    const width = Math.min(1280, v.videoWidth);
                    canvas.width = width;
                    canvas.height = Math.max(2, Math.round((width * v.videoHeight) / v.videoWidth));
                    const ctx = canvas.getContext("2d");
                    if (!ctx) return;
                    try {
                      ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
                      // 很多录屏视频是“小窗口 + 大片纯色桌面”：按首帧自动裁掉边缘纯色区域，
                      // 让卡片显示真实画面内容，而不是整块黑/灰留白。
                      let sx = 0;
                      let sy = 0;
                      let sw = canvas.width;
                      let sh = canvas.height;
                      try {
                        const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
                        const at = (x: number, y: number): number => (y * canvas.width + x) * 4;
                        const base = at(canvas.width - 1, canvas.height - 1);
                        const bg = [pixels[base]!, pixels[base + 1]!, pixels[base + 2]!];
                        const colHits = new Array<number>(canvas.width).fill(0);
                        const rowHits = new Array<number>(canvas.height).fill(0);
                        for (let y = 0; y < canvas.height; y += 2) {
                          for (let x = 0; x < canvas.width; x += 2) {
                            const i = at(x, y);
                            if (
                              Math.abs(pixels[i]! - bg[0]!) > 26 ||
                              Math.abs(pixels[i + 1]! - bg[1]!) > 26 ||
                              Math.abs(pixels[i + 2]! - bg[2]!) > 26
                            ) {
                              colHits[x]! += 1;
                              rowHits[y]! += 1;
                            }
                          }
                        }
                        // 用“整列/整行有足够多变化像素”而不是任意单像素噪声来判定画面边界。
                        const minColHits = Math.max(3, Math.floor((canvas.height / 2) * 0.05));
                        const minRowHits = Math.max(3, Math.floor((canvas.width / 2) * 0.05));
                        let minX = canvas.width;
                        let minY = canvas.height;
                        let maxX = -1;
                        let maxY = -1;
                        for (let x = 0; x < canvas.width; x += 1) {
                          if (colHits[x]! >= minColHits) {
                            if (x < minX) minX = x;
                            if (x > maxX) maxX = x;
                          }
                        }
                        for (let y = 0; y < canvas.height; y += 1) {
                          if (rowHits[y]! >= minRowHits) {
                            if (y < minY) minY = y;
                            if (y > maxY) maxY = y;
                          }
                        }
                        if (maxX > minX && maxY > minY) {
                          const pad = 4;
                          const candidateW = Math.min(canvas.width, maxX - minX + 1 + pad * 2);
                          const candidateH = Math.min(canvas.height, maxY - minY + 1 + pad * 2);
                          if (candidateW * candidateH >= canvas.width * canvas.height * 0.12) {
                            sx = Math.max(0, minX - pad);
                            sy = Math.max(0, minY - pad);
                            sw = candidateW;
                            sh = candidateH;
                          }
                        }
                      } catch (err) {
                        console.debug("[MediaFrameView] getImageData crop skipped:", err);
                      }
                      const poster = document.createElement("canvas");
                      poster.width = Math.max(2, sw);
                      poster.height = Math.max(2, sh);
                      poster.getContext("2d")?.drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
                      setVideoPoster(poster.toDataURL("image/jpeg", 0.84));
                      setNaturalDims({ w: sw, h: sh });
                      if (!data.customSized && autoFittedUrlRef.current !== data.mediaPreviewUrl) {
                        autoFittedUrlRef.current = data.mediaPreviewUrl ?? null;
                        data.onAutoFitMediaSize?.(sw, sh);
                      }
                    } catch (err) {
                      console.debug("[MediaFrameView] poster frame capture failed:", err);
                    }
                  }}
                  onError={() => setMediaLoadError(true)}
                  style={{ position: "absolute", width: 1, height: 1, opacity: 0, pointerEvents: "none" }}
                />
                {videoPoster ? (
                  <button
                    type="button"
                    data-testid="video-poster-preview"
                    title={pickLocale(locale, "打开媒体工作室播放", "Open in Media Studio")}
                    draggable={false}
                    onDragStart={(event) => event.preventDefault()}
                    onPointerDown={recordMediaPointerDown}
                    onClick={(event) => {
                      if (wasMediaPointerDrag(event)) return;
                      event.stopPropagation();
                      openMediaEditor({
                        src: data.mediaPreviewUrl,
                        title: attachments[0]?.name ?? data.label,
                        kind: "video",
                      });
                    }}
                    style={{
                      position: "absolute",
                      inset: 0,
                      border: 0,
                      padding: 0,
                      background: "#141416",
                      overflow: "hidden",
                      cursor: "pointer",
                    }}
                  >
                    <img
                      src={videoPoster}
                      alt={attachments[0]?.name ?? data.label}
                      draggable={false}
                      onDragStart={(event) => event.preventDefault()}
                      style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
                    />
                    <span
                      aria-hidden="true"
                      style={{
                        position: "absolute",
                        inset: 0,
                        display: "grid",
                        placeItems: "center",
                        background: "linear-gradient(180deg, rgba(0,0,0,0.04) 0%, rgba(0,0,0,0.24) 100%)",
                      }}
                    >
                      <span
                        style={{
                          width: 38,
                          height: 38,
                          borderRadius: 999,
                          display: "grid",
                          placeItems: "center",
                          background: "rgba(255,255,255,0.88)",
                          color: "var(--ink)",
                          fontSize: 15,
                          paddingLeft: 3,
                          boxShadow: "0 6px 20px rgba(0,0,0,0.28)",
                        }}
                      >
                        <UiIcon name="play" size={15} />
                      </span>
                    </span>
                  </button>
                ) : (
                  <div
                    style={{
                      position: "absolute",
                      inset: 0,
                      display: "grid",
                      placeItems: "center",
                      background: "#141416",
                      color: "rgba(255,255,255,0.7)",
                      fontSize: 10.5,
                    }}
                  >
                    {pickLocale(locale, "加载视频首帧…", "Loading video frame…")}
                  </div>
                )}
              </>
            ) : data.mediaPreviewUrl && !mediaLoadError && data.mediaPreviewKind === "audio" ? (
              <div style={{ width: "100%", padding: "0 12px" }}>
                <audio src={data.mediaPreviewUrl} controls className="nodrag" style={{ width: "100%" }} />
              </div>
            ) : data.isBoardNode && boardPreviewUrl ? (
              <ExcalidrawMiniPreview
                url={boardPreviewUrl}
                title={data.label}
                fallbackSummary={data.summaryFull}
                onOpenEditor={data.onOpenEditor}
              />
            ) : data.isBoardNode && data.summaryFull && data.summaryFull.trim() && data.summaryFull.trim() !== "Excalidraw 画板" && data.summaryFull.trim() !== "手绘白板" ? (
              <div
                data-testid="board-text-preview"
                style={{ width: "100%", height: "100%", padding: "10px 12px", background: PAPER, color: INK, fontSize: 11, lineHeight: 1.5, overflow: "hidden", cursor: "pointer", display: "flex", flexDirection: "column", gap: 4 }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  data.onOpenEditor?.();
                }}
              >
                <span style={{ fontSize: 9.5, fontWeight: 700, color: tintFg("var(--warn-ink)", 36) }}>
                  <UiIcon name="pen-tool" size={9} /> {pickLocale(locale, "画板内容摘要", "Board Summary")}
                </span>
                <div style={{ whiteSpace: "pre-wrap", overflow: "hidden" }}>{data.summaryFull.slice(0, 220)}</div>
              </div>
            ) : (
              <div
                style={{ textAlign: "center", color: MUTED, fontSize: 10.5, display: "grid", gap: 4, cursor: "pointer" }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  data.onOpenEditor?.();
                }}
              >
                <span style={{ display: "inline-flex", justifyContent: "center" }}>
                  {data.isBoardNode || data.label.includes("Excalidraw") || data.label.includes("画板") || data.label.includes("白板")
                    ? <UiIcon name="pen-tool" size={22} />
                    : <AttachmentIcon kind={attachments[0]?.kind} size={22} />}
                </span>
                <span>
                  {mediaLoadError
                    ? pickLocale(locale, `无法预览：${attachments[0]?.name ?? data.label}`, `Cannot preview: ${attachments[0]?.name ?? data.label}`)
                    : (attachments[0]?.name ??
                        (data.isBoardNode || data.label.includes("Excalidraw") || data.label.includes("画板") || data.label.includes("白板")
                          ? pickLocale(locale, "双击打开白板", "Double-click to open whiteboard")
                          : pickLocale(locale, "拖入图片 / 视频 / 音频素材", "Drop image / video / audio assets")))}
                </span>
              </div>
            )}
          </div>
          {!isCollapsed && nodeErrorSnippet && (
            <div
              className="node-error-callout"
              data-testid={`flow-node-error-${data.uid}`}
              title={nodeErrorTitle}
              style={{ margin: "0 8px 6px" }}
            >
              <span className="node-error-callout-icon" aria-hidden="true"><UiIcon name="alert-circle" size={11} /></span>
              <span className="node-error-callout-text">{nodeErrorSnippet}</span>
            </div>
          )}
          {hasVisibleExposedControls && (
            <div style={{ padding: "6px 8px 8px", background: NODE_BG, borderTop: `1px solid ${LINE}`, flex: "none" }}>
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
            </div>
          )}
        </div>
  );
}

export interface CompactPillViewProps {
  readonly data: CalciteFlowNodeData;
  readonly nodeClass: NodeClassId;
  readonly color: string;
  readonly classBadge: string;
  readonly isBypassed: boolean;
  readonly tone: { bg: string; fg: string; border: string };
  readonly localizedStatusLabel: string;
  readonly nodeErrorSnippet?: string;
  readonly nodeErrorTitle: string;
  readonly locale: LocaleId;
}

export function CompactPillView({
  data,
  nodeClass,
  color,
  classBadge,
  isBypassed,
  tone,
  localizedStatusLabel,
  nodeErrorSnippet,
  nodeErrorTitle,
  locale,
}: CompactPillViewProps) {
  return (
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 14px", flex: 1, minHeight: 0 }}>
          <span
            style={{
              width: 26,
              height: 26,
              flex: "none",
              borderRadius: 8,
              display: "grid",
              placeItems: "center",
              color: tintFg(color, 44),
              background: tintBg(color, 14),
              border: `1px solid ${tintBorder(color, 34)}`,
            }}
          >
            {data.prefabIcon ? <ElementIcon icon={data.prefabIcon} nodeClass={nodeClass} size={14} /> : <NodeClassIcon nodeClass={nodeClass} size={14} />}
          </span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <strong style={{ display: "block", fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {data.label}
            </strong>
            {data.runState === "failed" && nodeErrorSnippet ? (
              <span
                className="node-error-callout-inline"
                data-testid={`flow-node-error-${data.uid}`}
                title={nodeErrorTitle}
              >
                <UiIcon name="alert-circle" size={11} /> {nodeErrorSnippet}
              </span>
            ) : (
              <span style={{ fontSize: 9, color: MUTED }}>{classBadge}</span>
            )}
          </div>
          {isBypassed && (
            <span
              className="calcite-node-bypass-badge"
              data-testid="node-bypass-badge"
              title={pickLocale(locale, "已旁路：运行跳过此节点并直通上游输出（Ctrl+B 恢复）", "Bypassed: skipped at runtime with pass-through (Ctrl+B to restore)")}
            >
              {pickLocale(locale, "已旁路", "Bypassed")}
            </span>
          )}
          {(data.runState !== "ready" || data.diffState !== "none") && (
            <span style={{ fontSize: 8.5, padding: "2px 7px", borderRadius: 999, background: tone.bg, color: tone.fg, border: `1px solid ${tone.border}`, display: "inline-flex", alignItems: "center", gap: 3 }}>
              <RunStateMark runState={data.runState} diffState={data.diffState} lastVerdict={data.lastVerdict} />
              {localizedStatusLabel}
            </span>
          )}
        </div>
  );
}
