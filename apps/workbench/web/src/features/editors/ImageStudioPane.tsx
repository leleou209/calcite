/**
 * 内置图片编辑器面板（迁自 WorkbenchEditorModal.tsx，U10 内部拆分）。
 */
import { useEffect, useRef, useState, type MouseEvent } from "react";
import { writeMountFile } from "../../api/daemon-client.ts";
import { notifyMountsChanged } from "../../lib/desktop-bridge.ts";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import type { useConfirmDialog } from "../../components/ConfirmAction.tsx";
import { UiIcon } from "../../components/icons.tsx";
import { SelectionPopover } from "../../components/annotations/SelectionPopover.tsx";
import {
  formatOrdinalBadge,
  type SelectionCaptureInput,
  type SelectionPoint,
  type SelectionRect,
  type SelectionRef,
} from "../../lib/conversation-annotations.ts";
import {
  computePointContextWindow,
  normalizeOrthogonalRotation,
  viewportPointToNormalized,
  viewportRectToNormalized,
  type ImageViewportTransform,
} from "../../lib/image-annotation-geometry.ts";
import {
  loadAnnotationImageFromUrl,
  renderCleanDetailCrop,
  renderNumberedOverview,
  type OverviewMarker,
} from "../../lib/image-annotation-capture.ts";
import type { EditorTab } from "./editor-modal-types.ts";

interface CropRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function ImageStudioPane(props: {
  tab: EditorTab;
  baseUrl: string;
  authToken?: string;
  existingSelections?: SelectionRef[];
  onAddSelection?: (capture: SelectionCaptureInput) => void;
  onAnnotateInExcalidraw?: () => void;
  onAskConfirm: ReturnType<typeof useConfirmDialog>["ask"];
  onSaved: (uri: string, alias: string, rel: string) => void;
  onNotify: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
}) {
  const { tab, baseUrl, authToken, existingSelections = [], onAddSelection, onAnnotateInExcalidraw, onAskConfirm, onSaved, onNotify } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [zoom, setZoom] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [flipH, setFlipH] = useState(false);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const [cropMode, setCropMode] = useState(false);
  const [annotateMode, setAnnotateMode] = useState(false);
  const [cropOnlyIsolation, setCropOnlyIsolation] = useState(false);
  const [cropRect, setCropRect] = useState<CropRect>({ x: 0.1, y: 0.1, w: 0.8, h: 0.8 });
  const [draggingCrop, setDraggingCrop] = useState<{ startX: number; startY: number } | null>(null);
  const [annDrag, setAnnDrag] = useState<{
    startClientX: number;
    startClientY: number;
    currClientX: number;
    currClientY: number;
  } | null>(null);
  const [pendingCandidate, setPendingCandidate] = useState<{
    kind: "point" | "region";
    at?: SelectionPoint;
    rect?: SelectionRect;
    clientX: number;
    clientY: number;
  } | null>(null);
  const [capturingAnn, setCapturingAnn] = useState(false);
  const [savingImg, setSavingImg] = useState(false);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setZoom(1);
    setRotation(0);
    setFlipH(false);
    setCropMode(false);
    setAnnotateMode(false);
    setPendingCandidate(null);
    setAnnDrag(null);
    setCropRect({ x: 0.1, y: 0.1, w: 0.8, h: 0.8 });
  }, [tab.id, tab.mediaUrl]);

  const hasTransform = rotation !== 0 || flipH || cropMode;

  const getViewportTransform = (): ImageViewportTransform | null => {
    const img = imgRef.current;
    if (!img || !img.naturalWidth || !img.naturalHeight) return null;
    const frameEl = img.parentElement;
    if (!frameEl) return null;
    const frameRect = frameEl.getBoundingClientRect();
    const baseW = img.offsetWidth || frameRect.width;
    const baseH = img.offsetHeight || frameRect.height;
    const centerX = frameRect.left + frameRect.width / 2;
    const centerY = frameRect.top + frameRect.height / 2;
    return {
      naturalWidth: img.naturalWidth,
      naturalHeight: img.naturalHeight,
      containerLeft: centerX - baseW / 2,
      containerTop: centerY - baseH / 2,
      containerWidth: baseW,
      containerHeight: baseH,
      zoom,
      panX: 0,
      panY: 0,
      rotation: normalizeOrthogonalRotation(rotation),
      flipH,
    };
  };

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (event: WheelEvent): void => {
      if (cropMode) return;
      event.preventDefault();
      event.stopPropagation();
      const factor = event.deltaY < 0 ? 1.12 : 0.89;
      setZoom((value) => Math.max(0.1, Math.min(8, value * factor)));
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [cropMode]);

  const onStageMouseDown = (e: MouseEvent<HTMLDivElement>): void => {
    if (annotateMode && onAddSelection) {
      const vt = getViewportTransform();
      if (!vt) return;
      const hit = viewportPointToNormalized(e.clientX, e.clientY, vt, false);
      if (!hit) return;
      setAnnDrag({ startClientX: e.clientX, startClientY: e.clientY, currClientX: e.clientX, currClientY: e.clientY });
      return;
    }
    if (!cropMode || !imgRef.current) return;
    const rect = imgRef.current.getBoundingClientRect();
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    setDraggingCrop({ startX: nx, startY: ny });
    setCropRect({ x: nx, y: ny, w: 0.02, h: 0.02 });
  };

  const onStageMouseMove = (e: MouseEvent<HTMLDivElement>): void => {
    if (annDrag) {
      setAnnDrag((prev) => (prev ? { ...prev, currClientX: e.clientX, currClientY: e.clientY } : null));
      return;
    }
    if (!draggingCrop || !imgRef.current) return;
    const rect = imgRef.current.getBoundingClientRect();
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    setCropRect({
      x: Math.min(draggingCrop.startX, nx),
      y: Math.min(draggingCrop.startY, ny),
      w: Math.max(0.02, Math.abs(nx - draggingCrop.startX)),
      h: Math.max(0.02, Math.abs(ny - draggingCrop.startY)),
    });
  };

  const onStageMouseUp = (e: MouseEvent<HTMLDivElement>): void => {
    if (annDrag) {
      const drag = annDrag;
      setAnnDrag(null);
      const vt = getViewportTransform();
      if (!vt) return;
      const dist = Math.hypot(e.clientX - drag.startClientX, e.clientY - drag.startClientY);
      if (dist <= 4) {
        const pt = viewportPointToNormalized(drag.startClientX, drag.startClientY, vt, false);
        if (pt) setPendingCandidate({ kind: "point", at: pt, clientX: e.clientX, clientY: e.clientY });
      } else {
        const rect = viewportRectToNormalized(drag.startClientX, drag.startClientY, e.clientX, e.clientY, vt);
        if (rect) setPendingCandidate({ kind: "region", rect, clientX: e.clientX, clientY: e.clientY });
      }
      return;
    }
    setDraggingCrop(null);
  };

  const confirmImageAnnotation = async (instruction: string): Promise<void> => {
    const candidate = pendingCandidate;
    setPendingCandidate(null);
    if (!candidate || !onAddSelection || !tab.mediaUrl) return;
    setCapturingAnn(true);
    try {
      const decoded = await loadAnnotationImageFromUrl(tab.mediaUrl, authToken);
      try {
        const size = [decoded.width, decoded.height] as const;
        const cropWindow =
          candidate.kind === "point" && candidate.at
            ? computePointContextWindow(candidate.at, size, 0.25)
            : candidate.rect!;
        const detail = await renderCleanDetailCrop(decoded, cropWindow);
        const images = [detail.evidence];
        const blobs: Record<string, string> = { [detail.evidence.digest]: detail.base64 };

        if (!cropOnlyIsolation) {
          const nextOrd = existingSelections.reduce((max, s) => Math.max(max, s.ordinal), 0) + 1;
          const markers: OverviewMarker[] = [
            ...existingSelections
              .filter((s) => s.target.kind === "point" || s.target.kind === "region")
              .map((s) =>
                s.target.kind === "point"
                  ? { ordinal: s.ordinal, kind: "point" as const, at: s.target.at }
                  : { ordinal: s.ordinal, kind: "region" as const, rect: (s.target as { rect: SelectionRect }).rect },
              ),
            candidate.kind === "point"
              ? { ordinal: nextOrd, kind: "point" as const, at: candidate.at }
              : { ordinal: nextOrd, kind: "region" as const, rect: candidate.rect },
          ];
          const overview = await renderNumberedOverview(decoded, markers);
          images.unshift(overview.evidence);
          blobs[overview.evidence.digest] = overview.base64;
        }

        const origin = tab.uri
          ? ({ kind: "asset", uri: tab.uri, ...(tab.nodeUid ? { nodeUid: tab.nodeUid } : {}) } as const)
          : ({ kind: "buffer", tabId: tab.id, label: tab.title } as const);
        const target =
          candidate.kind === "point" && candidate.at
            ? ({ kind: "point", at: candidate.at, size, window: cropWindow } as const)
            : ({ kind: "region", rect: candidate.rect!, size } as const);
        const coordLabel =
          candidate.kind === "point" && candidate.at
            ? `${(candidate.at[0] * 100).toFixed(1)}%, ${(candidate.at[1] * 100).toFixed(1)}%`
            : `选区 ${(cropWindow[2] * 100).toFixed(0)}%×${(cropWindow[3] * 100).toFixed(0)}%`;

        onAddSelection({
          origin,
          revision: decoded.sourceRevision,
          target,
          snapshot: { label: `${tab.title} · ${coordLabel}`, images },
          assetIsolation: cropOnlyIsolation ? "cropOnly" : "allowSourceContext",
          ...(instruction ? { instruction } : {}),
          blobs,
        });
        onNotify(
          L(
            `已加入会话草稿（${coordLabel}${cropOnlyIsolation ? " · 仅局部" : " · 概览+局部"}，未修改原图）`,
            `Added to conversation draft (${coordLabel}, original image untouched)`,
          ),
          "success",
        );
      } finally {
        decoded.dispose();
      }
    } catch (err) {
      onNotify(L(`采集图片选区失败：${(err as Error).message}`, `Failed to capture image region: ${(err as Error).message}`), "error");
    } finally {
      setCapturingAnn(false);
    }
  };

  const exportAndSave = async (targetAlias: string, targetRel: string): Promise<void> => {
    const img = imgRef.current;
    if (!img || !img.naturalWidth || !img.naturalHeight) {
      onNotify(L("图片尚未加载完成", "Image has not finished loading"), "warn");
      return;
    }
    setSavingImg(true);
    try {
      const rad = ((rotation % 360) * Math.PI) / 180;
      const swapped = Math.abs(rotation % 180) === 90;
      const srcW = img.naturalWidth;
      const srcH = img.naturalHeight;
      const fullW = swapped ? srcH : srcW;
      const fullH = swapped ? srcW : srcH;

      const baseCanvas = document.createElement("canvas");
      baseCanvas.width = fullW;
      baseCanvas.height = fullH;
      const bctx = baseCanvas.getContext("2d");
      if (!bctx) throw new Error(L("Canvas 初始化失败", "Failed to initialize canvas"));
      bctx.translate(fullW / 2, fullH / 2);
      bctx.rotate(rad);
      if (flipH) bctx.scale(-1, 1);
      bctx.drawImage(img, -srcW / 2, -srcH / 2);

      let outCanvas = baseCanvas;
      if (cropMode) {
        const cx = Math.round(cropRect.x * fullW);
        const cy = Math.round(cropRect.y * fullH);
        const cw = Math.max(1, Math.round(cropRect.w * fullW));
        const ch = Math.max(1, Math.round(cropRect.h * fullH));
        outCanvas = document.createElement("canvas");
        outCanvas.width = cw;
        outCanvas.height = ch;
        outCanvas.getContext("2d")?.drawImage(baseCanvas, cx, cy, cw, ch, 0, 0, cw, ch);
      }

      const blob = await new Promise<Blob>((resolve, reject) => {
        outCanvas.toBlob((b) => (b ? resolve(b) : reject(new Error(L("导出 PNG 失败", "Failed to export PNG")))), "image/png");
      });
      const res = await writeMountFile({
        baseUrl,
        alias: targetAlias,
        relativePath: targetRel,
        body: blob,
        contentType: "image/png",
        token: authToken,
      });
      notifyMountsChanged();
      onSaved(res.uri, targetAlias, targetRel);
      onNotify(L(`已保存图片至 @${targetAlias}/${targetRel}`, `Saved image to @${targetAlias}/${targetRel}`), "success");
    } catch (err) {
      onNotify(L(`保存图片失败：${(err as Error).message}`, `Failed to save image: ${(err as Error).message}`), "error");
    } finally {
      setSavingImg(false);
    }
  };

  const defaultSaveAsName = (): string => {
    const clean = tab.title.replace(/\.[^.]+$/, "");
    return `edited/${clean}-${Date.now().toString().slice(-4)}.png`;
  };

  return (
    <div className="editor-media-pane" data-testid="editor-image-pane">
      <div className="editor-media-toolbar">
        <div className="editor-media-group">
          <button type="button" className="btn tiny" onClick={() => setZoom((z) => Math.max(0.2, +(z - 0.2).toFixed(2)))}>−</button>
          <span className="mono editor-zoom-readout">{Math.round(zoom * 100)}%</span>
          <button type="button" className="btn tiny" onClick={() => setZoom((z) => Math.min(4, +(z + 0.2).toFixed(2)))}>+</button>
          <button type="button" className="btn tiny" onClick={() => setZoom(1)}>{L("适配", "Fit")}</button>
        </div>
        <div className="editor-media-group">
          <button type="button" className="btn tiny" onClick={() => setRotation((r) => (r + 270) % 360)}><UiIcon name="rotate-ccw" size={10} /> {L("左转 90°", "Rotate Left")}</button>
          <button type="button" className="btn tiny" onClick={() => setRotation((r) => (r + 90) % 360)}><UiIcon name="refresh" size={10} /> {L("右转 90°", "Rotate Right")}</button>
          <button type="button" className={`btn tiny ${flipH ? "primary" : ""}`} onClick={() => setFlipH((f) => !f)}><UiIcon name="flip-horizontal" size={10} /> {L("水平翻转", "Flip H")}</button>
          {onAddSelection && (
            <>
              <button
                type="button"
                className={`btn tiny ${annotateMode ? "primary" : ""}`}
                data-testid="editor-image-conversation-annotate-btn"
                disabled={capturingAnn}
                onClick={() => {
                  setAnnotateMode((v) => !v);
                  setCropMode(false);
                }}
                title={L("单击落点或拖动框选加入当前会话，不保存或改动原图", "Click to pin or drag to select a region for conversation without saving")}
              >
                {annotateMode ? L("退出标注", "Exit Annotate") : L("标注加入会话", "Annotate")}
              </button>
              {annotateMode && (
                <button
                  type="button"
                  className={`btn tiny ${cropOnlyIsolation ? "primary" : ""}`}
                  data-testid="editor-image-crop-only-toggle"
                  onClick={() => setCropOnlyIsolation((v) => !v)}
                  title={L("仅发送局部裁片，不附概览图与原始地址", "Send crop only without overview or source URI")}
                >
                  {cropOnlyIsolation ? L("仅局部", "Crop Only") : L("概览+局部", "Overview+Crop")}
                </button>
              )}
            </>
          )}
          <button
            type="button"
            className={`btn tiny ${cropMode ? "primary" : ""}`}
            data-testid="editor-image-crop-btn"
            onClick={() => {
              setCropMode((c) => !c);
              setAnnotateMode(false);
            }}
          >
            <UiIcon name="crop" size={10} /> {cropMode ? L("取消裁剪", "Cancel Crop") : L("框选裁剪", "Crop")}
          </button>
          {hasTransform && (
            <button type="button" className="btn tiny ghost" onClick={() => { setRotation(0); setFlipH(false); setCropMode(false); setZoom(1); }}>
              {L("重置", "Reset")}
            </button>
          )}
        </div>
        <div className="editor-media-group">
          {onAnnotateInExcalidraw && (
            <button
              type="button"
              className="btn tiny primary"
              data-testid="editor-image-annotate-btn"
              onClick={onAnnotateInExcalidraw}
              title={L("将当前图片铺入 Excalidraw 白板，画红圈、箭头、写批注并导出", "Open this image in Excalidraw to draw circles, arrows, and annotations")}
            >
              <UiIcon name="pen-tool" size={10} /> {L("用 Excalidraw 标注", "Annotate in Excalidraw")}
            </button>
          )}
          {!tab.readonly && tab.alias && tab.relativePath && (
            <button
              type="button"
              className="btn tiny primary"
              data-testid="editor-image-overwrite-btn"
              disabled={savingImg || !hasTransform}
              onClick={() => {
                onAskConfirm({
                  title: L("覆盖原图片文件？", "Overwrite Original Image?"),
                  message: L("将直接覆盖磁盘上的原文件，建议如需保留原图可选择另存副本。", "This overwrites the file on disk. Use Save Copy if you want to keep the original."),
                  detail: `@${tab.alias}/${tab.relativePath}`,
                  confirmLabel: L("覆盖原图", "Overwrite"),
                  tone: "warn",
                  onConfirm: () => exportAndSave(tab.alias!, tab.relativePath!),
                });
              }}
            >
              {savingImg ? L("保存中…", "Saving…") : L("覆盖保存", "Overwrite")}
            </button>
          )}
          <button
            type="button"
            className="btn tiny"
            data-testid="editor-image-save-workspace"
            disabled={savingImg}
            onClick={() => void exportAndSave("workspace", defaultSaveAsName())}
          >
            {savingImg ? L("导出中…", "Exporting…") : L("另存到 @workspace", "Save Copy to @workspace")}
          </button>
        </div>
      </div>

      <div
        ref={stageRef}
        className={`editor-image-stage ${cropMode || annotateMode ? "cropping" : ""}`}
        style={annotateMode ? { cursor: "crosshair" } : undefined}
        onMouseDown={onStageMouseDown}
        onMouseMove={onStageMouseMove}
        onMouseUp={onStageMouseUp}
        onMouseLeave={() => {
          setDraggingCrop(null);
          setAnnDrag(null);
        }}
      >
        {tab.mediaUrl ? (
          <div className="editor-image-frame" style={{ position: "relative", transform: `scale(${zoom})`, transformOrigin: "center center" }}>
            <img
              ref={imgRef}
              src={tab.mediaUrl}
              alt={tab.title}
              draggable={false}
              onLoad={(e) => {
                const el = e.currentTarget;
                setNaturalSize({ w: el.naturalWidth, h: el.naturalHeight });
              }}
              style={{
                transform: `rotate(${rotation}deg)${flipH ? " scaleX(-1)" : ""}`,
                maxWidth: "100%",
                maxHeight: "64vh",
                display: "block",
                userSelect: "none",
              }}
            />
            {cropMode && (
              <div
                className="editor-crop-box"
                style={{ left: `${cropRect.x * 100}%`, top: `${cropRect.y * 100}%`, width: `${cropRect.w * 100}%`, height: `${cropRect.h * 100}%` }}
              />
            )}
            {annDrag && (() => {
              const vt = getViewportTransform();
              const rect = vt
                ? viewportRectToNormalized(annDrag.startClientX, annDrag.startClientY, annDrag.currClientX, annDrag.currClientY, vt)
                : null;
              if (!rect) return null;
              const [rx, ry, rw, rh] = rect;
              return (
                <div
                  className="ann-image-region is-pending"
                  data-testid="image-annotation-drag-preview"
                  style={{ left: `${(flipH ? 1 - rx - rw : rx) * 100}%`, top: `${ry * 100}%`, width: `${rw * 100}%`, height: `${rh * 100}%` }}
                />
              );
            })()}
            {pendingCandidate?.kind === "region" && pendingCandidate.rect && (() => {
              const [rx, ry, rw, rh] = pendingCandidate.rect;
              return (
                <div
                  className="ann-image-region is-pending"
                  data-testid="image-annotation-pending-region"
                  style={{ left: `${(flipH ? 1 - rx - rw : rx) * 100}%`, top: `${ry * 100}%`, width: `${rw * 100}%`, height: `${rh * 100}%` }}
                />
              );
            })()}
            {pendingCandidate?.kind === "point" && pendingCandidate.at && (() => {
              const [nx, ny] = pendingCandidate.at;
              return (
                <span
                  className="ann-image-pin is-pending"
                  data-testid="image-annotation-pending-pin"
                  style={{
                    left: `${(flipH ? 1 - nx : nx) * 100}%`,
                    top: `${ny * 100}%`,
                    transform: `translate(-50%, -50%) rotate(${rotation}deg)`,
                  }}
                >
                  +
                </span>
              );
            })()}
            {existingSelections.map((sel) => {
              if (sel.target.kind === "point") {
                const [nx, ny] = sel.target.at;
                return (
                  <span
                    key={sel.id}
                    className="ann-image-pin"
                    data-testid={`image-annotation-pin-${sel.ordinal}`}
                    title={sel.instruction ? `${formatOrdinalBadge(sel.ordinal)} ${sel.instruction}` : sel.snapshot.label}
                    style={{
                      left: `${(flipH ? 1 - nx : nx) * 100}%`,
                      top: `${ny * 100}%`,
                      transform: `translate(-50%, -50%) rotate(${rotation}deg)`,
                    }}
                  >
                    {sel.ordinal}
                  </span>
                );
              }
              if (sel.target.kind === "region") {
                const [rx, ry, rw, rh] = sel.target.rect;
                return (
                  <div
                    key={sel.id}
                    className="ann-image-region"
                    data-testid={`image-annotation-region-${sel.ordinal}`}
                    style={{ left: `${(flipH ? 1 - rx - rw : rx) * 100}%`, top: `${ry * 100}%`, width: `${rw * 100}%`, height: `${rh * 100}%` }}
                  >
                    <span className="ann-image-pin" style={{ left: 0, top: 0 }}>
                      {sel.ordinal}
                    </span>
                  </div>
                );
              }
              return null;
            })}
          </div>
        ) : (
          <p className="resource-empty">{L("无法加载图片预览", "Unable to load image preview")}</p>
        )}
      </div>
      {pendingCandidate && (
        <SelectionPopover
          x={pendingCandidate.clientX}
          y={pendingCandidate.clientY}
          title={
            pendingCandidate.kind === "point" && pendingCandidate.at
              ? `${tab.title} · ${(pendingCandidate.at[0] * 100).toFixed(1)}%, ${(pendingCandidate.at[1] * 100).toFixed(1)}%`
              : `${tab.title} · 框选区域`
          }
          onConfirm={(instr) => void confirmImageAnnotation(instr)}
          onCancel={() => setPendingCandidate(null)}
        />
      )}
      <div className="editor-media-meta mono">
        <span>{naturalSize ? `${naturalSize.w} × ${naturalSize.h} px` : L("加载中…", "Loading…")}</span>
        {rotation !== 0 && <span>{L(`旋转 ${rotation}°`, `Rotated ${rotation}°`)}</span>}
        {cropMode && naturalSize && (
          <span>
            {L(
              `裁剪区域：${Math.round(cropRect.w * naturalSize.w)} × ${Math.round(cropRect.h * naturalSize.h)} px`,
              `Crop: ${Math.round(cropRect.w * naturalSize.w)} × ${Math.round(cropRect.h * naturalSize.h)} px`,
            )}
          </span>
        )}
        {tab.uri && <span>{tab.uri}</span>}
      </div>
    </div>
  );
}
