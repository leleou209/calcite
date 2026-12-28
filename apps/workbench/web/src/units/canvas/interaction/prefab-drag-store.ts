/**
 * U04 Layer 4 · 预制件拖拽三态预览状态机：
 * 1. 未进入画布（!overCanvas）：跟随指针显示紧凑「拖拽缩略」胶囊；
 * 2. 进入画布未放手（overCanvas && !committing）：隐藏缩略，在画布落点按实时缩放渲染带虚化效果的 1:1 真实节点预览；
 * 3. 放入完成（committing → idle）：解除虚化平滑落位，待异步建节点完成后无缝交接给画布实体节点。
 */
import { useSyncExternalStore } from "react";
import type { Prefab } from "../../../types.ts";
import { PREFAB_MIME } from "./canvas-dnd.ts";

export interface PrefabDragState {
  readonly active: boolean;
  readonly prefab: Prefab | null;
  readonly clientX: number;
  readonly clientY: number;
  readonly overCanvas: boolean;
  readonly committing: boolean;
}

const IDLE_STATE: PrefabDragState = Object.freeze({
  active: false,
  prefab: null,
  clientX: 0,
  clientY: 0,
  overCanvas: false,
  committing: false,
});

let state: PrefabDragState = IDLE_STATE;
const listeners = new Set<() => void>();
let detachWindowListeners: (() => void) | null = null;
let commitSafetyTimer: ReturnType<typeof setTimeout> | null = null;
let cachedBlankDragImage: HTMLCanvasElement | null = null;

function emit(next: PrefabDragState): void {
  if (
    state.active === next.active &&
    state.prefab === next.prefab &&
    state.clientX === next.clientX &&
    state.clientY === next.clientY &&
    state.overCanvas === next.overCanvas &&
    state.committing === next.committing
  ) {
    return;
  }
  state = next;
  for (const listener of listeners) listener();
}

function clearSafetyTimer(): void {
  if (commitSafetyTimer !== null) {
    clearTimeout(commitSafetyTimer);
    commitSafetyTimer = null;
  }
}

function detachListeners(): void {
  if (detachWindowListeners) {
    detachWindowListeners();
    detachWindowListeners = null;
  }
}

/** 1×1 透明画布：用于在 dragstart 阶段压制浏览器原生缩略鬼影，改由三态预览层精准接管。 */
function getTransparentDragImage(): HTMLCanvasElement | null {
  if (typeof document === "undefined") return null;
  if (!cachedBlankDragImage) {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    cachedBlankDragImage = canvas;
  }
  return cachedBlankDragImage;
}

/** 判断拖拽事件目标是否处于可落位的工作室主画布开阔区（排除悬浮节点库/弹窗遮罩）。 */
export function isTargetOverStudioCanvas(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const canvas = target.closest('[data-testid="flow-canvas"][data-mode="studio"]');
  if (!canvas) return false;
  const blocked = target.closest(
    '[data-testid="flow-node-library"], [data-testid="quick-run-popover"], .wire-drop-menu, .cmd-palette-backdrop, .modal-layer',
  );
  return !blocked;
}

function attachWindowDragListeners(): void {
  detachListeners();
  if (typeof window === "undefined") return;

  const onWindowDragOver = (event: DragEvent): void => {
    if (!state.active || state.committing) return;
    const overCanvas = isTargetOverStudioCanvas(event.target);
    const hasPoint = event.clientX !== 0 || event.clientY !== 0;
    const nextX = hasPoint ? event.clientX : state.clientX;
    const nextY = hasPoint ? event.clientY : state.clientY;
    emit({
      ...state,
      clientX: nextX,
      clientY: nextY,
      overCanvas,
    });
  };

  const onDocumentDragLeave = (event: DragEvent): void => {
    if (!state.active || state.committing) return;
    if (!event.relatedTarget) {
      emit({ ...state, overCanvas: false });
    }
  };

  const onWindowDragEnd = (): void => {
    if (!state.active) return;
    if (state.committing) return;
    endPrefabDrag();
  };

  const onWindowKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Escape" && state.active && !state.committing) {
      endPrefabDrag();
    }
  };

  window.addEventListener("dragover", onWindowDragOver, true);
  document.addEventListener("dragleave", onDocumentDragLeave, true);
  window.addEventListener("dragend", onWindowDragEnd, true);
  window.addEventListener("keydown", onWindowKeyDown, true);

  detachWindowListeners = () => {
    window.removeEventListener("dragover", onWindowDragOver, true);
    document.removeEventListener("dragleave", onDocumentDragLeave, true);
    window.removeEventListener("dragend", onWindowDragEnd, true);
    window.removeEventListener("keydown", onWindowKeyDown, true);
  };
}

export interface PrefabDragStartEventLike {
  readonly clientX: number;
  readonly clientY: number;
  readonly dataTransfer: {
    setData(format: string, data: string): void;
    effectAllowed?: string;
    setDragImage?: (image: Element, x: number, y: number) => void;
  };
}

/** 从左侧栏或画布节点库起拖预制件的统一入口。 */
export function startPrefabDrag(event: PrefabDragStartEventLike, prefab: Prefab): void {
  clearSafetyTimer();
  event.dataTransfer.setData(PREFAB_MIME, prefab.id);
  event.dataTransfer.effectAllowed = "copy";
  const blank = getTransparentDragImage();
  if (blank && typeof event.dataTransfer.setDragImage === "function") {
    try {
      event.dataTransfer.setDragImage(blank, 0, 0);
    } catch (err) {
      console.debug("[prefab-drag] setDragImage skipped:", err);
    }
  }
  emit({
    active: true,
    prefab,
    clientX: Number.isFinite(event.clientX) ? event.clientX : 0,
    clientY: Number.isFinite(event.clientY) ? event.clientY : 0,
    overCanvas: false,
    committing: false,
  });
  attachWindowDragListeners();
}

/** 画布 dragover/dragleave 同步入口，确保进入/离开画布与指针坐标严格实时一致。 */
export function syncPrefabDragOverCanvas(overCanvas: boolean, clientX?: number, clientY?: number): void {
  if (!state.active || state.committing) return;
  const nextX = typeof clientX === "number" && Number.isFinite(clientX) && (clientX !== 0 || clientY !== 0)
    ? clientX
    : state.clientX;
  const nextY = typeof clientY === "number" && Number.isFinite(clientY) && (clientX !== 0 || clientY !== 0)
    ? clientY
    : state.clientY;
  emit({
    ...state,
    clientX: nextX,
    clientY: nextY,
    overCanvas,
  });
}

/** 放手落位：立刻解除虚化进入落位态，等待异步建节点完成后由 endPrefabDrag 卸载。 */
export function beginPrefabDragCommit(clientX: number, clientY: number): void {
  if (!state.active) return;
  detachListeners();
  clearSafetyTimer();
  emit({
    ...state,
    clientX: Number.isFinite(clientX) ? clientX : state.clientX,
    clientY: Number.isFinite(clientY) ? clientY : state.clientY,
    overCanvas: true,
    committing: true,
  });
  commitSafetyTimer = setTimeout(() => {
    endPrefabDrag();
  }, 2500);
}

/** 结束或取消拖拽，清空三态预览。 */
export function endPrefabDrag(): void {
  clearSafetyTimer();
  detachListeners();
  emit(IDLE_STATE);
}

export function getPrefabDragSnapshot(): PrefabDragState {
  return state;
}

export function subscribePrefabDrag(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function usePrefabDragState(): PrefabDragState {
  return useSyncExternalStore(subscribePrefabDrag, getPrefabDragSnapshot, getPrefabDragSnapshot);
}
