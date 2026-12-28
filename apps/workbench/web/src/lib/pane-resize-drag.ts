/**
 * 面板分割条通用拖拽控制器（`startPaneResizeDrag`）。
 *
 * 解决拖拽分割条经过嵌入式 `<iframe>`（HTML 预览 / PDF / EPUB / 自定义应用）或
 * Electron `<webview>`（内置浏览器）时，事件被子文档吞没导致 `mouseup` 丢失、
 * 指针与拖拽状态永久“锁死”的经典问题：
 * 1. 按下瞬间在 `<html>` 上标记 `data-pane-resizing`，配合 CSS 令全部
 *    `iframe / webview / object / embed` 暂时 `pointer-events: none !important`；
 * 2. 优先使用 `setPointerCapture(pointerId)` 锁定事件投递，即使拖出窗口仍可追踪与释放；
 * 3. 在移动回调中检测 `(e.buttons & 1) === 0` 兜底自动结束，防止任何丢包导致的拖拽粘连；
 * 4. 捕获阶段监听 `pointerup / mouseup / pointercancel / lostpointercapture / blur / contextmenu / visibilitychange / Escape`，
 *    确保任何异常中断都能幂等释放状态与指针锁。
 */

export interface PaneResizePointerEventLike {
  button?: number;
  clientX: number;
  clientY: number;
  pointerId?: number;
  currentTarget?: EventTarget | null;
  preventDefault(): void;
}

export interface StartPaneResizeDragOptions {
  /** 每次指针移动时回调，传入相对起点的位移（dx / dy）及当前坐标 */
  onMove: (delta: { dx: number; dy: number; clientX: number; clientY: number }) => void;
  /** 拖拽开始时回调（可用于设置 is-resizing 视觉态） */
  onStart?: () => void;
  /** 拖拽结束或被取消时幂等回调 */
  onEnd?: () => void;
}

let activeResizeCount = 0;

function setDocumentPaneResizing(active: boolean): void {
  if (typeof document === "undefined") return;
  if (active) {
    activeResizeCount += 1;
    document.documentElement.dataset.paneResizing = "true";
  } else {
    activeResizeCount = Math.max(0, activeResizeCount - 1);
    if (activeResizeCount === 0) {
      delete document.documentElement.dataset.paneResizing;
    }
  }
}

export function startPaneResizeDrag(
  event: PaneResizePointerEventLike,
  options: StartPaneResizeDragOptions,
): () => void {
  if (typeof event.button === "number" && event.button !== 0) {
    return () => undefined;
  }
  event.preventDefault();

  const startX = event.clientX;
  const startY = event.clientY;
  const hostEl = event.currentTarget instanceof Element ? event.currentTarget : null;
  const pointerId = typeof event.pointerId === "number" ? event.pointerId : null;
  let captured = false;

  if (hostEl && pointerId !== null && typeof hostEl.setPointerCapture === "function") {
    try {
      hostEl.setPointerCapture(pointerId);
      captured = true;
    } catch {
      captured = false;
    }
  }

  let finished = false;
  setDocumentPaneResizing(true);
  options.onStart?.();

  const finish = (): void => {
    if (finished) return;
    finished = true;
    setDocumentPaneResizing(false);

    if (typeof window !== "undefined") {
      window.removeEventListener("pointermove", onPointerMove, true);
      window.removeEventListener("mousemove", onMouseMove, true);
      window.removeEventListener("pointerup", finish, true);
      window.removeEventListener("mouseup", finish, true);
      window.removeEventListener("pointercancel", finish, true);
      window.removeEventListener("contextmenu", finish, true);
      window.removeEventListener("blur", finish);
      window.removeEventListener("keydown", onKeyDown, true);
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibility);
      if (document.pointerLockElement && typeof document.exitPointerLock === "function") {
        try {
          document.exitPointerLock();
        } catch (err) {
          console.debug("[pane-resize-drag] exitPointerLock skipped:", err);
        }
      }
    }
    if (hostEl && captured && pointerId !== null) {
      hostEl.removeEventListener("lostpointercapture", finish);
      try {
        if (typeof hostEl.hasPointerCapture !== "function" || hostEl.hasPointerCapture(pointerId)) {
          hostEl.releasePointerCapture(pointerId);
        }
      } catch (err) {
        console.debug("[pane-resize-drag] releasePointerCapture skipped:", err);
      }
      captured = false;
    }
    options.onEnd?.();
  };

  const handleMove = (clientX: number, clientY: number, buttons: number | undefined): void => {
    if (finished) return;
    if (typeof buttons === "number" && (buttons & 1) === 0) {
      finish();
      return;
    }
    options.onMove({ dx: clientX - startX, dy: clientY - startY, clientX, clientY });
  };

  const onPointerMove = (e: PointerEvent): void => {
    if (pointerId !== null && e.pointerId !== pointerId) return;
    handleMove(e.clientX, e.clientY, e.buttons);
  };

  const onMouseMove = (e: MouseEvent): void => {
    // 已有指针事件支持时仅用 pointermove，避免重复触发
    if (pointerId !== null) return;
    handleMove(e.clientX, e.clientY, e.buttons);
  };

  const onVisibility = (): void => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") finish();
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key === "Escape") finish();
  };

  if (typeof window !== "undefined") {
    window.addEventListener("pointermove", onPointerMove, true);
    window.addEventListener("mousemove", onMouseMove, true);
    window.addEventListener("pointerup", finish, true);
    window.addEventListener("mouseup", finish, true);
    window.addEventListener("pointercancel", finish, true);
    window.addEventListener("contextmenu", finish, true);
    window.addEventListener("blur", finish);
    window.addEventListener("keydown", onKeyDown, true);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibility);
  }
  if (hostEl && captured) {
    hostEl.addEventListener("lostpointercapture", finish);
  }

  return finish;
}
