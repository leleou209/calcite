/**
 * @calcite/node-agent/desktop —— 精准坐标转换与帧有效性校验（CoordinateMapper）。
 *
 * 自动处理：
 * 1. 单窗口截图偏移（bounds.x / bounds.y）；
 * 2. 图像缩放比例（bounds.width / image.width）；
 * 3. 局部放大观测帧（regionOf.cropRect + regionOf.zoom）反算回真实屏幕物理坐标；
 * 4. 多显示器负坐标（如左侧副屏 x < 0）；
 * 5. 动作前过期帧校验（窗口切换、窗口移动/缩放 > 8px、或帧年龄超限拒绝盲点）。
 */
import type { DesktopFrame, DesktopWindowInfo, Rect } from "@calcite/contract";

export interface MappedScreenPoint {
  x: number;
  y: number;
  source: "frame-relative" | "region-zoom" | "direct-screen";
}

export interface FrameFreshnessCheck {
  fresh: boolean;
  reason?: "frame_expired" | "window_changed" | "window_bounds_shifted";
  detail?: string;
}

/**
 * 将模型基于指定 `DesktopFrame` 给出的像素坐标 `(imgX, imgY)` 精确换算为目标屏幕绝对坐标。
 */
export function mapFramePointToScreen(
  frame: DesktopFrame | null | undefined,
  imgX: number,
  imgY: number,
): MappedScreenPoint {
  if (!frame) {
    return {
      x: Math.round(imgX),
      y: Math.round(imgY),
      source: "direct-screen",
    };
  }

  // 局部放大帧：frame.bounds 记录的是裁剪区对应的屏幕物理矩形，frame.image 是放大后像素尺寸
  if (frame.regionOf) {
    const zoom = frame.regionOf.zoom > 0 ? frame.regionOf.zoom : 1;
    const scaleX = frame.image.width > 0 ? frame.bounds.width / frame.image.width : 1 / zoom;
    const scaleY = frame.image.height > 0 ? frame.bounds.height / frame.image.height : 1 / zoom;
    return {
      x: Math.round(frame.bounds.x + imgX * scaleX),
      y: Math.round(frame.bounds.y + imgY * scaleY),
      source: "region-zoom",
    };
  }

  const scaleX = frame.image.width > 0 && frame.bounds.width > 0 ? frame.bounds.width / frame.image.width : 1;
  const scaleY = frame.image.height > 0 && frame.bounds.height > 0 ? frame.bounds.height / frame.image.height : 1;
  return {
    x: Math.round(frame.bounds.x + imgX * scaleX),
    y: Math.round(frame.bounds.y + imgY * scaleY),
    source: "frame-relative",
  };
}

/**
 * 将屏幕绝对矩形转换为相对于某帧图像像素坐标系的局部矩形。
 */
export function mapScreenRectToFrame(frame: Pick<DesktopFrame, "bounds" | "image">, screenRect: Rect): Rect {
  const scaleX = frame.bounds.width > 0 && frame.image.width > 0 ? frame.image.width / frame.bounds.width : 1;
  const scaleY = frame.bounds.height > 0 && frame.image.height > 0 ? frame.image.height / frame.bounds.height : 1;
  return {
    x: Math.round((screenRect.x - frame.bounds.x) * scaleX),
    y: Math.round((screenRect.y - frame.bounds.y) * scaleY),
    width: Math.max(1, Math.round(screenRect.width * scaleX)),
    height: Math.max(1, Math.round(screenRect.height * scaleY)),
  };
}

/**
 * 校验用于点击/拖拽的 `frame` 在当前时刻是否仍然有效（防止窗口切走或移动后盲点）。
 */
export function checkFrameFreshness(params: {
  frame: DesktopFrame;
  currentWindow?: DesktopWindowInfo | null;
  now?: number;
  maxAgeMs?: number;
  boundsShiftTolerancePx?: number;
}): FrameFreshnessCheck {
  const now = params.now ?? Date.now();
  const maxAgeMs = params.maxAgeMs ?? 15_000;
  const tolerance = params.boundsShiftTolerancePx ?? 8;

  if (now - params.frame.capturedAt > maxAgeMs) {
    return {
      fresh: false,
      reason: "frame_expired",
      detail: `Frame "${params.frame.frameId}" is ${now - params.frame.capturedAt}ms old (limit ${maxAgeMs}ms).`,
    };
  }

  if (params.frame.window && params.currentWindow) {
    if (
      params.frame.window.handle &&
      params.currentWindow.handle &&
      params.frame.window.handle.toLowerCase() !== params.currentWindow.handle.toLowerCase()
    ) {
      return {
        fresh: false,
        reason: "window_changed",
        detail: `Target window handle changed from ${params.frame.window.handle} to ${params.currentWindow.handle}.`,
      };
    }

    // 非局部裁剪帧：校验窗口几何位置是否大幅偏移
    if (!params.frame.regionOf && params.frame.captureSource !== "virtual-screen") {
      const dx = Math.abs(params.currentWindow.x - params.frame.bounds.x);
      const dy = Math.abs(params.currentWindow.y - params.frame.bounds.y);
      const dw = Math.abs(params.currentWindow.width - params.frame.bounds.width);
      const dh = Math.abs(params.currentWindow.height - params.frame.bounds.height);
      if (dx > tolerance || dy > tolerance || dw > tolerance || dh > tolerance) {
        return {
          fresh: false,
          reason: "window_bounds_shifted",
          detail: `Window bounds shifted (dx=${dx}, dy=${dy}, dw=${dw}, dh=${dh}) beyond ${tolerance}px tolerance.`,
        };
      }
    }
  }

  return { fresh: true };
}
