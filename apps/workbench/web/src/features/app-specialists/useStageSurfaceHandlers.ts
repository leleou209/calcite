/**
 * @calcite/workbench —— 应用专员画布指针/滚轮/键盘接管与批注交互纯逻辑 hook。
 */
import {
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { clampUnit, type CanvasAnnotation } from "../../components/app-specialist-annotations.ts";
import type { DragDraftBox, TakeoverDragState } from "./types.ts";

export interface UseSurfaceHandlersParams {
  surfaceRef: RefObject<HTMLDivElement | null>;
  isAnnotating: boolean;
  canvasTakeover: boolean;
  dragDraft: DragDraftBox | null;
  setDragDraft: React.Dispatch<React.SetStateAction<DragDraftBox | null>>;
  takeoverDrag: TakeoverDragState | null;
  setTakeoverDrag: React.Dispatch<React.SetStateAction<TakeoverDragState | null>>;
  setAnnotations: React.Dispatch<React.SetStateAction<CanvasAnnotation[]>>;
  setEditingAnnId: React.Dispatch<React.SetStateAction<string | null>>;
  setLastClickDot: React.Dispatch<React.SetStateAction<{ rx: number; ry: number; ts: number } | null>>;
  handleCanvasInteract: (payload: {
    kind: "click" | "double_click" | "right_click" | "scroll" | "drag" | "type" | "hotkey";
    rx?: number;
    ry?: number;
    toRx?: number;
    toRy?: number;
    deltaX?: number;
    deltaY?: number;
    text?: string;
    keys?: string;
  }) => Promise<void>;
}

const SPECIAL_KEYS = new Set([
  "Enter",
  "Backspace",
  "Delete",
  "Tab",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "F1",
  "F2",
  "F3",
  "F4",
  "F5",
  "F6",
  "F7",
  "F8",
  "F9",
  "F10",
  "F11",
  "F12",
]);

export function useStageSurfaceHandlers(p: UseSurfaceHandlersParams) {
  const wheelAccumRef = useRef<{ rx: number; ry: number; deltaX: number; deltaY: number; timer: number | null }>({
    rx: 0.5,
    ry: 0.5,
    deltaX: 0,
    deltaY: 0,
    timer: null,
  });

  const clientToUnit = (clientX: number, clientY: number): { rx: number; ry: number } | null => {
    const el = p.surfaceRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      rx: clampUnit((clientX - rect.left) / rect.width),
      ry: clampUnit((clientY - rect.top) / rect.height),
    };
  };

  const handleSurfacePointerDown = (ev: ReactPointerEvent<HTMLDivElement>) => {
    if (ev.button !== 0) return;
    const pt = clientToUnit(ev.clientX, ev.clientY);
    if (!pt) return;
    if (p.isAnnotating) {
      ev.currentTarget.setPointerCapture(ev.pointerId);
      p.setEditingAnnId(null);
      p.setDragDraft({ startRx: pt.rx, startRy: pt.ry, curRx: pt.rx, curRy: pt.ry });
      return;
    }
    if (p.canvasTakeover) {
      ev.currentTarget.focus({ preventScroll: true });
      ev.currentTarget.setPointerCapture(ev.pointerId);
      p.setTakeoverDrag({
        startRx: pt.rx,
        startRy: pt.ry,
        curRx: pt.rx,
        curRy: pt.ry,
        startClientX: ev.clientX,
        startClientY: ev.clientY,
        moved: false,
      });
    }
  };

  const handleSurfacePointerMove = (ev: ReactPointerEvent<HTMLDivElement>) => {
    if (p.isAnnotating && p.dragDraft) {
      const pt = clientToUnit(ev.clientX, ev.clientY);
      if (!pt) return;
      p.setDragDraft((prev) => (prev ? { ...prev, curRx: pt.rx, curRy: pt.ry } : null));
      return;
    }
    if (p.canvasTakeover && p.takeoverDrag) {
      const pt = clientToUnit(ev.clientX, ev.clientY);
      if (!pt) return;
      const dist = Math.hypot(ev.clientX - p.takeoverDrag.startClientX, ev.clientY - p.takeoverDrag.startClientY);
      p.setTakeoverDrag((prev) => (prev ? { ...prev, curRx: pt.rx, curRy: pt.ry, moved: prev.moved || dist >= 6 } : null));
    }
  };

  const handleSurfacePointerUp = (ev: ReactPointerEvent<HTMLDivElement>) => {
    if (p.isAnnotating && p.dragDraft) {
      if (ev.currentTarget.hasPointerCapture(ev.pointerId)) {
        ev.currentTarget.releasePointerCapture(ev.pointerId);
      }
      const pt = clientToUnit(ev.clientX, ev.clientY) ?? { rx: p.dragDraft.curRx, ry: p.dragDraft.curRy };
      const dx = Math.abs(pt.rx - p.dragDraft.startRx);
      const dy = Math.abs(pt.ry - p.dragDraft.startRy);
      const id = `ann_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

      if (dx >= 0.018 || dy >= 0.018) {
        const x = Math.min(p.dragDraft.startRx, pt.rx);
        const y = Math.min(p.dragDraft.startRy, pt.ry);
        const w = Math.max(0.012, dx);
        const h = Math.max(0.012, dy);
        p.setAnnotations((prev) => [
          ...prev,
          { id, kind: "box", x, y, w, h, rx: clampUnit(x + w / 2), ry: clampUnit(y + h / 2), note: "", createdAt: Date.now() },
        ]);
      } else {
        p.setAnnotations((prev) => [
          ...prev,
          { id, kind: "pin", rx: pt.rx, ry: pt.ry, note: "", createdAt: Date.now() },
        ]);
      }
      p.setDragDraft(null);
      p.setEditingAnnId(id);
      return;
    }

    if (p.canvasTakeover && p.takeoverDrag) {
      if (ev.currentTarget.hasPointerCapture(ev.pointerId)) {
        ev.currentTarget.releasePointerCapture(ev.pointerId);
      }
      const pt = clientToUnit(ev.clientX, ev.clientY) ?? { rx: p.takeoverDrag.curRx, ry: p.takeoverDrag.curRy };
      const { moved: wasDrag, startRx, startRy } = p.takeoverDrag;
      p.setTakeoverDrag(null);
      p.setLastClickDot({ rx: pt.rx, ry: pt.ry, ts: Date.now() });
      if (wasDrag) {
        void p.handleCanvasInteract({ kind: "drag", rx: startRx, ry: startRy, toRx: pt.rx, toRy: pt.ry });
      } else {
        void p.handleCanvasInteract({ kind: ev.detail >= 2 ? "double_click" : "click", rx: pt.rx, ry: pt.ry });
      }
    }
  };

  const handleSurfaceContextMenu = (ev: ReactMouseEvent<HTMLDivElement>) => {
    if (!p.canvasTakeover) return;
    ev.preventDefault();
    const pt = clientToUnit(ev.clientX, ev.clientY);
    if (!pt) return;
    p.setLastClickDot({ rx: pt.rx, ry: pt.ry, ts: Date.now() });
    void p.handleCanvasInteract({ kind: "right_click", rx: pt.rx, ry: pt.ry });
  };

  const handleSurfaceWheel = (ev: ReactWheelEvent<HTMLDivElement>) => {
    if (!p.canvasTakeover) return;
    ev.preventDefault();
    const pt = clientToUnit(ev.clientX, ev.clientY);
    if (!pt) return;
    const acc = wheelAccumRef.current;
    acc.rx = pt.rx;
    acc.ry = pt.ry;
    acc.deltaX += ev.deltaX;
    acc.deltaY += ev.deltaY;
    if (acc.timer === null) {
      acc.timer = window.setTimeout(() => {
        const { deltaX: dx, deltaY: dy, rx, ry } = acc;
        acc.deltaX = 0;
        acc.deltaY = 0;
        acc.timer = null;
        if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
          void p.handleCanvasInteract({ kind: "scroll", rx, ry, deltaX: dx, deltaY: dy });
        }
      }, 90);
    }
  };

  const handleSurfaceKeyDown = (ev: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!p.canvasTakeover || ev.nativeEvent.isComposing) return;
    if (ev.key === "Escape") {
      if (ev.shiftKey) {
        ev.preventDefault();
        ev.stopPropagation();
        void p.handleCanvasInteract({ kind: "hotkey", keys: "Esc" });
      }
      return;
    }
    if (ev.key === "Control" || ev.key === "Shift" || ev.key === "Alt" || ev.key === "Meta") return;

    const mods: string[] = [];
    if (ev.ctrlKey) mods.push("Ctrl");
    if (ev.altKey) mods.push("Alt");
    if (ev.shiftKey && (ev.key.length > 1 || ev.ctrlKey || ev.altKey)) mods.push("Shift");

    if (mods.length > 0 || SPECIAL_KEYS.has(ev.key) || ev.key === " ") {
      ev.preventDefault();
      ev.stopPropagation();
      const keyName = ev.key === " " ? "Space" : ev.key;
      void p.handleCanvasInteract({ kind: "hotkey", keys: mods.length > 0 ? `${mods.join("+")}+${keyName}` : keyName });
      return;
    }

    if (ev.key.length === 1) {
      ev.preventDefault();
      ev.stopPropagation();
      void p.handleCanvasInteract({ kind: "type", text: ev.key });
    }
  };

  return {
    handleSurfacePointerDown,
    handleSurfacePointerMove,
    handleSurfacePointerUp,
    handleSurfaceContextMenu,
    handleSurfaceWheel,
    handleSurfaceKeyDown,
  };
}
