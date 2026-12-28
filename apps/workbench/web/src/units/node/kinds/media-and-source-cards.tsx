/**
 * U03 Chamber chip bar, media_image viewfinder, and media_video filmstrip card bodies.
 */
import { UiIcon } from "../../../components/icons.tsx";
import { openMediaEditor, openMediaLightbox } from "../../../lib/media-preview.ts";
import { SINGLE_TEXT_MAX_H_COMPACT_PROMPT } from "../../../lib/canvas-constants.ts";
import { pickLocale, type LocaleId } from "../../../lib/i18n.ts";
import type { CalciteFlowNodeData, DisplayAttachment } from "../node-card-types.ts";
import { InlineDraftTextarea } from "../node-card-controls.tsx";
import { localizeFallbackBodyText } from "../node-card-i18n.tsx";
import { CHIP_BG, INK, LINE, MUTED, NODE_BG, PAPER, tintBg, tintBorder, tintFg } from "../node-card-tokens.ts";

export interface ChamberChipBarProps {
  readonly data: CalciteFlowNodeData;
  readonly locale: LocaleId;
}

export function ChamberChipBar({ data, locale }: ChamberChipBarProps) {
  return (
          <div
            data-testid={`chamber-chip-bar-${data.uid}`}
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 6,
              padding: "4px 7px",
              borderRadius: 8,
              background: `linear-gradient(90deg, ${tintBg("#6366F1", 12)} 0%, ${tintBg("#EAB308", 10)} 100%)`,
              border: `1px solid ${tintBorder("#6366F1", 34)}`,
              flex: "none",
            }}
          >
            <span
              data-testid={`chamber-badge-${data.uid}`}
              style={{
                fontSize: 9.5,
                fontWeight: 700,
                color: tintFg("#6366F1", 40),
                whiteSpace: "nowrap",
              }}
            >
              <UiIcon name="cpu" size={9} /> {pickLocale(
                locale,
                `子流程 · ${data.chamberInnerCount ?? 0} 个步骤`,
                `Chamber · ${data.chamberInnerCount ?? 0} step(s)`,
              )}
            </span>
            {data.onEnterChamber ? (
              <button
                type="button"
                className="nodrag nopan"
                data-testid={`chamber-enter-btn-${data.uid}`}
                onMouseDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  data.onEnterChamber?.();
                }}
                style={{
                  border: `1px solid ${tintBorder("#6366F1", 44)}`,
                  background: NODE_BG,
                  color: tintFg("#6366F1", 40),
                  borderRadius: 6,
                  padding: "1.5px 7px",
                  fontSize: 9,
                  fontWeight: 700,
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                <UiIcon name="chevron-right" size={10} /> {pickLocale(locale, "进入内部", "Enter")}
              </button>
            ) : null}
          </div>
  );
}

export interface MediaImageCardBodyProps {
  readonly data: CalciteFlowNodeData;
  readonly locale: LocaleId;
  readonly displayAttachments: DisplayAttachment[];
  readonly fullText: string;
  readonly mediaLoadError: boolean;
  readonly setMediaLoadError: (v: boolean) => void;
  readonly canInlineEdit: boolean;
  readonly showSection: (sectionId: string) => boolean;
  readonly patchConfigInline: (patch: Record<string, unknown>, label?: string) => void;
  readonly recordMediaPointerDown: (event: { clientX: number; clientY: number }) => void;
  readonly wasMediaPointerDrag: (event: { clientX: number; clientY: number }) => boolean;
}

export function MediaImageCardBody({
  data,
  locale,
  displayAttachments,
  fullText,
  mediaLoadError,
  setMediaLoadError,
  canInlineEdit,
  showSection,
  patchConfigInline,
  recordMediaPointerDown,
  wasMediaPointerDrag,
}: MediaImageCardBodyProps) {
  return (
    <>
        {/* ── 5. 绘图节点 (media_image)：暗房工作室取景器（object-fit: contain 完整预览，绝不裁切） ── */}
        {(showSection("preview") || showSection("prompt")) && (() => {
          const imageThumbs = displayAttachments.filter((a) => a.kind === "image" && a.resolvedUrl);
          const heroUrl =
            data.mediaPreviewUrl && !mediaLoadError && data.mediaPreviewKind === "image"
              ? data.mediaPreviewUrl
              : imageThumbs[0]?.resolvedUrl;
          const ar = data.classCard?.aspectRatio || "1:1";
          return (
            <div data-testid="media-image-viewfinder" style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", gap: 6 }}>
              {showSection("preview") && (
              <div
                className="calcite-viewfinder-canvas"
                style={{
                  flex: 1,
                  minHeight: 136,
                  borderRadius: 9,
                  border: "1px solid rgba(167, 139, 250, 0.42)",
                  display: "grid",
                  placeItems: "center",
                  overflow: "hidden",
                  position: "relative",
                  padding: heroUrl ? 4 : 10,
                }}
              >
                <span className="vf-corner tl" aria-hidden="true" />
                <span className="vf-corner tr" aria-hidden="true" />
                <span className="vf-corner bl" aria-hidden="true" />
                <span className="vf-corner br" aria-hidden="true" />
                {heroUrl ? (
                  imageThumbs.length >= 2 ? (
                    <div
                      style={{
                        width: "100%",
                        height: "100%",
                        display: "grid",
                        gridTemplateColumns: "1fr 1fr",
                        gap: 4,
                        overflow: "hidden",
                      }}
                    >
                      {imageThumbs.slice(0, 4).map((img, idx) => (
                        <img
                          key={img.id ?? `${img.uri}-${idx}`}
                          src={img.resolvedUrl}
                          alt={img.name ?? data.label}
                          draggable={false}
                          onDragStart={(event) => event.preventDefault()}
                          onPointerDown={recordMediaPointerDown}
                          onClick={(event) => {
                            if (wasMediaPointerDrag(event)) return;
                            event.stopPropagation();
                            openMediaLightbox({
                              src: img.resolvedUrl,
                              title: img.name ?? data.label,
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
                          style={{ width: "100%", height: "100%", objectFit: "contain", background: "#110E1B", borderRadius: 5, display: "block", cursor: "grab" }}
                        />
                      ))}
                    </div>
                  ) : (
                    <img
                      src={heroUrl}
                      alt={data.label}
                      draggable={false}
                      onDragStart={(event) => event.preventDefault()}
                      onPointerDown={recordMediaPointerDown}
                      onError={() => setMediaLoadError(true)}
                      onClick={(event) => {
                        if (wasMediaPointerDrag(event)) return;
                        event.stopPropagation();
                        openMediaLightbox({
                          src: heroUrl,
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
                      style={{ width: "100%", height: "100%", objectFit: "contain", display: "block", borderRadius: 6, cursor: "grab" }}
                    />
                  )
                ) : (
                  <div style={{ display: "grid", placeItems: "center", gap: 6, textAlign: "center", maxWidth: "92%" }}>
                    <div
                      aria-hidden="true"
                      style={{
                        width: ar === "16:9" || ar === "21:9" ? 92 : ar === "9:16" ? 44 : ar === "3:4" ? 56 : ar === "4:3" ? 78 : 66,
                        height: ar === "16:9" || ar === "21:9" ? 52 : ar === "9:16" ? 78 : ar === "3:4" ? 74 : ar === "4:3" ? 58 : 66,
                        borderRadius: 6,
                        border: "1.5px dashed rgba(196, 181, 253, 0.72)",
                        background: "rgba(124, 58, 237, 0.16)",
                        display: "grid",
                        placeItems: "center",
                        color: "#EDE9FE",
                        fontSize: 16,
                      }}
                    >
                      <UiIcon name="image" size={22} />
                    </div>
                    <div
                      className="nodrag nowheel"
                      style={{
                        fontSize: 9.5,
                        lineHeight: 1.45,
                        color: "#DDD6FE",
                        maxHeight: 54,
                        overflow: "auto",
                        whiteSpace: "pre-wrap",
                        overflowWrap: "anywhere",
                      }}
                    >
                      {canInlineEdit
                        ? pickLocale(locale, "等待生成预览", "Waiting for preview")
                        : fullText && fullText !== data.classMetaSummary
                          ? localizeFallbackBodyText(fullText, data.primitive, locale)
                          : pickLocale(locale, "等待生成预览", "Waiting for preview")}
                    </div>
                  </div>
                )}
              </div>
              )}
              {showSection("prompt") && (canInlineEdit ? (
                <div
                  className="nodrag nowheel calcite-inline-widget"
                  data-testid={`inline-media-controls-${data.uid}`}
                  onMouseDown={(e) => e.stopPropagation()}
                >
                  <div className="calcite-inline-widget-row">
                    <div className="calcite-inline-pills" role="group" aria-label={pickLocale(locale, "画幅比例", "Aspect Ratio")}>
                      {(["1:1", "16:9", "9:16"] as const).map((ratio) => (
                        <button
                          key={ratio}
                          type="button"
                          className={`calcite-inline-pill${ar === ratio ? " active" : ""}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            patchConfigInline({ mediaGen: { kind: "image", aspectRatio: ratio } }, `画幅 ${ratio}`);
                          }}
                        >
                          {ratio}
                        </button>
                      ))}
                    </div>
                    <div className="calcite-inline-stepper" aria-label={pickLocale(locale, "生成张数", "Count")}>
                      <button
                        type="button"
                        aria-label={pickLocale(locale, "减少张数", "Decrease count")}
                        onClick={(e) => {
                          e.stopPropagation();
                          const nextCount = Math.max(1, (data.classCard?.count ?? 1) - 1);
                          patchConfigInline({ mediaGen: { kind: "image", count: nextCount } }, `张数 ${nextCount}`);
                        }}
                      >
                        −
                      </button>
                      <span>×{data.classCard?.count ?? 1}</span>
                      <button
                        type="button"
                        aria-label={pickLocale(locale, "增加张数", "Increase count")}
                        onClick={(e) => {
                          e.stopPropagation();
                          const nextCount = Math.min(8, (data.classCard?.count ?? 1) + 1);
                          patchConfigInline({ mediaGen: { kind: "image", count: nextCount } }, `张数 ${nextCount}`);
                        }}
                      >
                        +
                      </button>
                    </div>
                  </div>
                  <InlineDraftTextarea
                    testId={`inline-media-prompt-${data.uid}`}
                    value={data.classCard?.mediaPrompt ?? ""}
                    placeholder={pickLocale(locale, "直接输入绘图提示词…", "Enter image prompt…")}
                    rows={2}
                    maxHeight={62}
                    onCommit={(next) => patchConfigInline({ mediaGen: { kind: "image", prompt: next } }, "更新绘图提示词")}
                  />
                </div>
              ) : (
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 6,
                    padding: "4px 8px",
                    borderRadius: 7,
                    background: tintBg("#7C3AED", 14),
                    border: `1px solid ${tintBorder("#7C3AED", 38)}`,
                    color: tintFg("#7C3AED", 38),
                    fontFamily: "var(--mono, monospace)",
                    fontSize: 9,
                    fontWeight: 700,
                    flex: "none",
                  }}
                >
                  <span><UiIcon name="palette" size={10} /> {ar} · {data.classCard?.resolution || "1024×1024"}</span>
                  <span>
                    ×{data.classCard?.count ?? 1}
                    {imageThumbs.length > 0
                      ? pickLocale(locale, ` · ${imageThumbs.length}图`, ` · ${imageThumbs.length} img`)
                      : ""}
                  </span>
                </div>
              ))}
            </div>
          );
        })()}
    </>
  );
}

export interface MediaVideoCardBodyProps {
  readonly data: CalciteFlowNodeData;
  readonly locale: LocaleId;
  readonly displayAttachments: DisplayAttachment[];
  readonly fullText: string;
  readonly mediaLoadError: boolean;
  readonly setMediaLoadError: (v: boolean) => void;
  readonly canInlineEdit: boolean;
  readonly showSection: (sectionId: string) => boolean;
  readonly patchConfigInline: (patch: Record<string, unknown>, label?: string) => void;
  readonly recordMediaPointerDown: (event: { clientX: number; clientY: number }) => void;
  readonly wasMediaPointerDrag: (event: { clientX: number; clientY: number }) => boolean;
}

export function MediaVideoCardBody({
  data,
  locale,
  displayAttachments,
  fullText,
  mediaLoadError,
  setMediaLoadError,
  canInlineEdit,
  showSection,
  patchConfigInline,
  recordMediaPointerDown,
  wasMediaPointerDrag,
}: MediaVideoCardBodyProps) {
  return (
    <>
        {/* ── 6. 视频生成节点 (media_video)：宽幅影院首尾帧 / 视频播放器 + 时间码条 ── */}
        {(showSection("preview") || showSection("prompt") || showSection("metrics")) && (() => {
          const imageThumbs = displayAttachments.filter((a) => a.kind === "image" && a.resolvedUrl);
          const videoAtt = displayAttachments.find((a) => a.kind === "video" && a.resolvedUrl);
          const firstUrl = imageThumbs[0]?.resolvedUrl ?? (data.mediaPreviewKind === "image" && !mediaLoadError ? data.mediaPreviewUrl : undefined);
          const lastUrl = imageThumbs[1]?.resolvedUrl;
          return (
            <div data-testid="media-video-filmstrip" style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", gap: 6 }}>
              {showSection("preview") && (videoAtt?.resolvedUrl ? (
                <div style={{ flex: 1, minHeight: 118, borderRadius: 8, overflow: "hidden", background: "#120C14", border: "1px solid rgba(244, 114, 182, 0.35)" }}>
                  <video src={videoAtt.resolvedUrl} controls playsInline className="nodrag" style={{ width: "100%", height: "100%", objectFit: "contain", display: "block" }} />
                </div>
              ) : (
                <div style={{ flex: 1, minHeight: 108, display: "grid", gridTemplateColumns: "1fr auto 1fr", alignItems: "stretch", gap: 6 }}>
                  <div
                    style={{
                      borderRadius: 8,
                      border: "1px dashed rgba(244, 114, 182, 0.55)",
                      background: "#1B111E",
                      display: "grid",
                      placeItems: "center",
                      overflow: "hidden",
                      color: "#F9A8D4",
                      fontSize: 9.5,
                      fontWeight: 700,
                      padding: 3,
                    }}
                  >
                    {firstUrl ? (
                      <img src={firstUrl} alt={pickLocale(locale, "首帧", "First Frame")} draggable={false} onDragStart={(event) => event.preventDefault()} style={{ width: "100%", height: "100%", objectFit: "contain", display: "block" }} />
                    ) : (
                      <span>{pickLocale(locale, "首帧", "First Frame")}</span>
                    )}
                  </div>
                  <span style={{ alignSelf: "center", color: "#DB2777", display: "inline-flex" }}><UiIcon name="chevron-right" size={13} /></span>
                  <div
                    style={{
                      borderRadius: 8,
                      border: "1px dashed rgba(244, 114, 182, 0.42)",
                      background: "#1B111E",
                      display: "grid",
                      placeItems: "center",
                      overflow: "hidden",
                      color: "#F472B6",
                      fontSize: 9.5,
                      fontWeight: 600,
                      padding: 3,
                    }}
                  >
                    {lastUrl ? (
                      <img src={lastUrl} alt={pickLocale(locale, "尾帧", "Last Frame")} draggable={false} onDragStart={(event) => event.preventDefault()} style={{ width: "100%", height: "100%", objectFit: "contain", display: "block" }} />
                    ) : (
                      <span>{pickLocale(locale, "尾帧", "Last Frame")}</span>
                    )}
                  </div>
                </div>
              ))}
              {canInlineEdit ? (showSection("prompt") && (
                <div
                  className="nodrag nowheel calcite-inline-widget"
                  data-testid={`inline-video-controls-${data.uid}`}
                  onMouseDown={(e) => e.stopPropagation()}
                >
                  <div className="calcite-inline-widget-row">
                    <div className="calcite-inline-pills" role="group" aria-label={pickLocale(locale, "视频画幅", "Video Aspect Ratio")}>
                      {(["16:9", "9:16"] as const).map((ratio) => {
                        const curRatio = data.classCard?.aspectRatio || "16:9";
                        return (
                          <button
                            key={ratio}
                            type="button"
                            className={`calcite-inline-pill${curRatio === ratio ? " active" : ""}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              patchConfigInline({ mediaGen: { kind: "video", aspectRatio: ratio } }, `视频画幅 ${ratio}`);
                            }}
                          >
                            {ratio}
                          </button>
                        );
                      })}
                    </div>
                    <div className="calcite-inline-stepper" aria-label={pickLocale(locale, "视频时长", "Duration")}>
                      <button
                        type="button"
                        aria-label={pickLocale(locale, "缩短时长", "Decrease duration")}
                        onClick={(e) => {
                          e.stopPropagation();
                          const nextSec = Math.max(2, (data.classCard?.durationSec ?? 5) - 1);
                          patchConfigInline({ mediaGen: { kind: "video", durationSec: nextSec } }, `时长 ${nextSec}s`);
                        }}
                      >
                        −
                      </button>
                      <span>{data.classCard?.durationSec ?? 5}s</span>
                      <button
                        type="button"
                        aria-label={pickLocale(locale, "增加时长", "Increase duration")}
                        onClick={(e) => {
                          e.stopPropagation();
                          const nextSec = Math.min(30, (data.classCard?.durationSec ?? 5) + 1);
                          patchConfigInline({ mediaGen: { kind: "video", durationSec: nextSec } }, `时长 ${nextSec}s`);
                        }}
                      >
                        +
                      </button>
                    </div>
                  </div>
                  <InlineDraftTextarea
                    testId={`inline-video-prompt-${data.uid}`}
                    value={data.classCard?.mediaPrompt ?? ""}
                    placeholder={pickLocale(locale, "直接输入视频运镜与画面提示词…", "Enter video camera & scene prompt…")}
                    rows={2}
                    maxHeight={SINGLE_TEXT_MAX_H_COMPACT_PROMPT}
                    onCommit={(next) => patchConfigInline({ mediaGen: { kind: "video", prompt: next } }, "更新视频提示词")}
                  />
                </div>
              )) : (
                <>
                  {showSection("prompt") && fullText && fullText !== data.classMetaSummary && (
                    <div
                      className="nodrag nowheel"
                      style={{
                        maxHeight: SINGLE_TEXT_MAX_H_COMPACT_PROMPT,
                        overflow: "auto",
                        fontSize: 9.5,
                        lineHeight: 1.4,
                        color: INK,
                        background: tintBg("#DB2777", 10),
                        border: `1px solid ${tintBorder("#DB2777", 34)}`,
                        borderRadius: 6,
                        padding: "3px 7px",
                        whiteSpace: "pre-wrap",
                        flex: "none",
                      }}
                    >
                      {fullText}
                    </div>
                  )}
                  {showSection("metrics") && (
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                      padding: "4px 8px",
                      borderRadius: 7,
                      background: tintBg("#DB2777", 14),
                      border: `1px solid ${tintBorder("#DB2777", 38)}`,
                      color: tintFg("#DB2777", 38),
                      fontFamily: "var(--mono, monospace)",
                      fontSize: 9,
                      fontWeight: 700,
                      flex: "none",
                    }}
                  >
                    <span><UiIcon name="film" size={10} /> {data.classCard?.aspectRatio || "16:9"} · {data.classCard?.durationSec ?? 5}s</span>
                    <span>{data.classCard?.fps ?? 24}fps · {data.classCard?.resolution || "1080p"}</span>
                  </div>
                  )}
                </>
              )}
            </div>
          );
        })()}
    </>
  );
}
