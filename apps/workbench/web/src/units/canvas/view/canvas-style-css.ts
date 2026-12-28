/**
 * U04 Layer 5 · Runtime canvas stylesheet text & mount hook (semantic CSS vars, zero hardcoded white/black hex).
 */
import { useEffect } from "react";
import { LINE } from "./canvas-types.ts";

let canvasCssMountCount = 0;

function useCanvasStylesheet(): void {
  useEffect(() => {
    if (typeof document === "undefined") return;
    canvasCssMountCount += 1;
    let el = document.getElementById("calcite-flow-canvas-css") as HTMLStyleElement | null;
    if (!el) {
      el = document.createElement("style");
      el.id = "calcite-flow-canvas-css";
      el.textContent = CANVAS_CSS;
      document.head.appendChild(el);
    }
    return () => {
      canvasCssMountCount = Math.max(0, canvasCssMountCount - 1);
      if (canvasCssMountCount === 0) {
        const existing = document.getElementById("calcite-flow-canvas-css");
        existing?.remove();
      }
    };
  }, []);
}

const CANVAS_CSS = `
.calcite-flow-canvas .react-flow__pane { cursor: default; }
.calcite-flow-canvas.space-panning .react-flow__pane { cursor: grab; }
.calcite-flow-canvas[data-panning="true"] .react-flow__pane { cursor: grab; }
.calcite-flow-canvas.space-panning .react-flow__pane:active,
.calcite-flow-canvas.middle-panning .react-flow__pane,
.calcite-flow-canvas[data-panning="true"] .react-flow__pane:active { cursor: grabbing; }
.calcite-flow-canvas .calcite-quickbar-icon-btn {
  width: 28px;
  height: 28px;
  padding: 0;
  border-radius: 8px;
  border: 1px solid var(--border-strong, #DDD6C5);
  background: var(--surface-1);
  color: var(--text-1, #17171A);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  box-shadow: var(--node-shadow, 0 3px 10px rgba(58, 48, 24, 0.12));
  transition: transform .12s ease, background-color .12s ease, border-color .12s ease, color .12s ease, box-shadow .12s ease;
}
.calcite-flow-canvas .calcite-quickbar-icon-btn:hover:not(:disabled) {
  transform: translateY(-1px);
  background: var(--surface-hover, #ECE7DA);
  border-color: var(--theme-accent, #C7BEA6);
  color: var(--text-1, #17171A);
  box-shadow: var(--node-shadow-hover, 0 5px 14px rgba(58, 48, 24, 0.16));
}
.calcite-flow-canvas .calcite-quickbar-icon-btn.is-primary {
  border-color: color-mix(in srgb, #EAB308 55%, var(--border-strong, #CFC7B4));
  background: color-mix(in srgb, #EAB308 16%, var(--surface-1));
  color: color-mix(in srgb, #B45309 36%, var(--text-1, #17171A));
}
.calcite-flow-canvas .calcite-quickbar-icon-btn.is-primary:hover:not(:disabled) {
  background: color-mix(in srgb, #EAB308 26%, var(--surface-1));
  border-color: #D97706;
  color: color-mix(in srgb, #92400E 36%, var(--text-1, #17171A));
}
.calcite-flow-canvas .calcite-quickbar-icon-btn.is-pinned {
  border-color: color-mix(in srgb, #F59E0B 60%, var(--border-strong, #CFC7B4));
  background: color-mix(in srgb, #F59E0B 20%, var(--surface-1));
  color: color-mix(in srgb, #B45309 36%, var(--text-1, #17171A));
}
.calcite-flow-canvas .calcite-quickbar-icon-btn:disabled {
  opacity: 0.42;
  cursor: default;
}
.calcite-flow-canvas .react-flow__node { cursor: pointer; transition: transform .05s linear; }
.calcite-flow-canvas .react-flow__node.dragging { cursor: move; transition: none !important; }
.calcite-flow-canvas .react-flow__handle { cursor: crosshair !important; transition: transform .14s ease, box-shadow .14s ease; z-index: 36 !important; }
.calcite-flow-canvas .react-flow__handle.is-docked-hidden { pointer-events: none !important; z-index: 4 !important; }
/* W15：30x30 隐形点击热区，视觉克制但连线极易命中；W22：34x34 扩大命中热区 */
.calcite-flow-canvas .react-flow__handle::before {
  content: "";
  position: absolute;
  left: 50%;
  top: 50%;
  width: 34px;
  height: 34px;
  margin: -17px;
  border-radius: 999px;
  background: transparent;
}
.calcite-flow-canvas .react-flow__handle::after {
  content: "";
  position: absolute;
  inset: -9px;
  border-radius: 999px;
  background: transparent;
}
/* P1 端口连线命中：真实 DOM 36x36 热区与 13px 视觉圆点同心，UIA/指针都能稳定抓到端口。
   studio 下显式开启 handle 命中；run 模式保持只读不可连。 */
.calcite-flow-canvas .calcite-port-handle .calcite-port-hit {
  position: absolute;
  left: 50%;
  top: 50%;
  width: 36px;
  height: 36px;
  margin: -18px 0 0 -18px;
  transform: none;
  border-radius: 999px;
  background: transparent;
  pointer-events: none;
  z-index: 40;
}
.calcite-flow-canvas .calcite-port-handle.is-rail-slot .calcite-port-hit {
  margin: 0;
  transform: translate(-50%, -50%);
}
.calcite-flow-canvas[data-mode="studio"] .calcite-port-handle {
  pointer-events: all;
}
.calcite-flow-canvas[data-mode="studio"] .calcite-port-handle .calcite-port-hit {
  pointer-events: auto;
}
/* Shift classic 36x36 port hit zones outward so collapsed node expand buttons stay 100% unobstructed */
.calcite-flow-canvas .react-flow__handle-left:not(.is-rail-slot) .calcite-port-hit {
  margin-left: -28px;
}
.calcite-flow-canvas .react-flow__handle-right:not(.is-rail-slot) .calcite-port-hit {
  margin-left: -8px;
}
/* Ensure pseudo-element hit areas on .calcite-port-handle never overlap collapsed expand buttons */
.calcite-flow-canvas .calcite-port-handle::before,
.calcite-flow-canvas .calcite-port-handle::after {
  pointer-events: none !important;
}
.calcite-flow-canvas .calcite-flow-node-card.drop-connect-target {
  box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.35), 0 8px 20px rgba(37, 99, 235, 0.16) !important;
  border-color: #2563EB !important;
}
.calcite-flow-canvas .react-flow__handle:hover {
  transform: scale(1.36);
  z-index: 42 !important;
}
.calcite-flow-canvas .react-flow__handle.calcite-socket-box.has-geo-coord:hover {
  transform: translate(-50%, -50%) scale(1.12) !important;
  z-index: 42 !important;
}
/* W15：拖线期间全局点亮可接入目标端口 + 磁吸光环（纯 compositor opacity 动画，零主线程 box-shadow 重绘） */
.calcite-flow-canvas.connecting-active .react-flow__handle.calcite-port-target {
  transform: scale(1.32);
  box-shadow: 0 0 0 6px rgba(234, 179, 8, 0.36), 0 0 0 1.5px #D9A400 !important;
  animation: calcite-port-magnet 1.1s ease-in-out infinite;
}
.calcite-flow-canvas.connecting-active .react-flow__handle.calcite-port-target.has-geo-coord {
  transform: translate(-50%, -50%) scale(1.18) !important;
}
.calcite-flow-canvas.connecting-active .react-flow__resize-control {
  pointer-events: none !important;
}
@keyframes calcite-port-magnet {
  0%, 100% { opacity: 0.72; }
  50% { opacity: 1; }
}
.calcite-flow-canvas .react-flow__selection {
  background: rgba(234, 179, 8, 0.14);
  border: 1.5px solid #D9A400;
  border-radius: 6px;
}
.calcite-flow-canvas .react-flow__edges { z-index: 2 !important; }
.calcite-flow-canvas .react-flow__nodes { z-index: 4 !important; }
.calcite-flow-canvas .react-flow__node-calciteGroup,
.calcite-flow-canvas .react-flow__node-calciteGroup:hover,
.calcite-flow-canvas .react-flow__node-calciteGroup:focus-within {
  z-index: 0 !important;
  cursor: default;
}
.calcite-flow-canvas .react-flow__node.selected { z-index: 1000 !important; }
/* NodeResizer 必须严格低于端口 Handle (z-index: 36)，防止选中态的 12px 边线遮挡贴边端口导致拖拽连线无法触发 */
.calcite-flow-canvas .react-flow__resize-control { z-index: 20 !important; }
.calcite-flow-canvas .react-flow__resize-control.handle {
  z-index: 22 !important;
  width: 8px !important;
  height: 8px !important;
  border-radius: 999px !important;
  background: var(--surface-1) !important;
  border: 1.5px solid color-mix(in oklab, var(--theme-accent, var(--accent)) 56%, var(--border-strong)) !important;
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.14);
  opacity: 0.42;
  transition: opacity .15s ease, transform .15s ease, background-color .15s ease, border-color .15s ease, box-shadow .15s ease;
}
.calcite-flow-canvas .react-flow__resize-control.handle::before {
  content: "";
  position: absolute;
  inset: -6px;
  border-radius: 999px;
  background: transparent;
}
.calcite-flow-canvas .calcite-flow-node-card:hover .react-flow__resize-control.handle,
.calcite-flow-canvas .calcite-flow-node-card.editing-appearance .react-flow__resize-control.handle {
  opacity: 0.82;
}
.calcite-flow-canvas .react-flow__resize-control.handle:hover {
  opacity: 1 !important;
  border-color: var(--theme-accent, var(--accent)) !important;
  background: color-mix(in oklab, var(--theme-accent, var(--accent)) 22%, var(--surface-1)) !important;
  box-shadow: 0 0 0 3px color-mix(in oklab, var(--theme-accent, var(--accent)) 20%, transparent);
}
.calcite-flow-canvas .react-flow__resize-control.line.top,
.calcite-flow-canvas .react-flow__resize-control.line.bottom {
  height: 12px !important;
  border-width: 0 !important;
  background: transparent !important;
  cursor: ns-resize !important;
}
.calcite-flow-canvas .react-flow__resize-control.line.top::after,
.calcite-flow-canvas .react-flow__resize-control.line.bottom::after {
  content: "";
  position: absolute;
  left: 6px;
  right: 6px;
  top: 50%;
  height: 1.5px;
  border-radius: 999px;
  transform: translateY(-50%);
  background: color-mix(in oklab, var(--theme-accent, var(--accent)) 46%, transparent);
  opacity: 0;
  pointer-events: none;
  transition: opacity .14s ease, height .12s ease, background-color .12s ease;
}
.calcite-flow-canvas .react-flow__resize-control.line.top:hover::after,
.calcite-flow-canvas .react-flow__resize-control.line.bottom:hover::after {
  opacity: 1;
  height: 2px;
  background: color-mix(in oklab, var(--theme-accent, var(--accent)) 68%, transparent);
}
.calcite-flow-canvas .react-flow__resize-control.line.left,
.calcite-flow-canvas .react-flow__resize-control.line.right {
  width: 12px !important;
  border-width: 0 !important;
  background: transparent !important;
  cursor: ew-resize !important;
}
.calcite-flow-canvas .react-flow__resize-control.line.left::after,
.calcite-flow-canvas .react-flow__resize-control.line.right::after {
  content: "";
  position: absolute;
  top: 6px;
  bottom: 6px;
  left: 50%;
  width: 1.5px;
  border-radius: 999px;
  transform: translateX(-50%);
  background: color-mix(in oklab, var(--theme-accent, var(--accent)) 46%, transparent);
  opacity: 0;
  pointer-events: none;
  transition: opacity .14s ease, width .12s ease, background-color .12s ease;
}
.calcite-flow-canvas .react-flow__resize-control.line.left:hover::after,
.calcite-flow-canvas .react-flow__resize-control.line.right:hover::after {
  opacity: 1;
  width: 2px;
  background: color-mix(in oklab, var(--theme-accent, var(--accent)) 68%, transparent);
}
.calcite-flow-canvas .react-flow__node.run-running .calcite-flow-node-card {
  position: relative;
  box-shadow: 0 0 0 3px rgba(245, 158, 11, 0.28), 0 12px 28px rgba(217, 119, 6, 0.16);
}
.calcite-flow-canvas .react-flow__node.run-running .calcite-flow-node-card:not(.has-v2-geometry)::after {
  content: "";
  position: absolute;
  inset: -4px;
  border-radius: inherit;
  pointer-events: none;
  box-shadow: 0 0 0 3px rgba(245, 158, 11, 0.42), 0 16px 34px rgba(217, 119, 6, 0.24);
  animation: calcite-node-flow 1.7s ease-in-out infinite;
}
@keyframes calcite-node-flow {
  0%, 100% { opacity: 0.25; }
  50% { opacity: 0.95; }
}
.calcite-flow-canvas .react-flow__edge.edge-reject .react-flow__edge-path {
  stroke-dasharray: 8 5;
  filter: drop-shadow(0 0 2px rgba(244,63,94,.22));
}
.calcite-flow-canvas .react-flow__edge.edge-active .react-flow__edge-path,
.calcite-flow-canvas .react-flow__edge.edge-flow-flowing .react-flow__edge-path {
  stroke-dasharray: 8 6;
  animation: calcite-flow-dash 0.85s linear infinite;
}
.calcite-flow-canvas .react-flow__edge.edge-flow-traversed .react-flow__edge-path {
  stroke-dasharray: none;
}
.calcite-flow-canvas .react-flow__edge.edge-flow-blocked .react-flow__edge-path {
  stroke-dasharray: 6 4;
}
.calcite-flow-canvas .react-flow__edge.edge-flow-failed .react-flow__edge-path {
  filter: drop-shadow(0 0 2px rgba(239, 68, 68, 0.28));
}
.calcite-flow-canvas .react-flow__edge.edge-flow-pending .react-flow__edge-path {
  opacity: 0.32;
}
.calcite-flow-canvas .react-flow__edge.diff-added .react-flow__edge-path { stroke-dasharray: 6 4; }
.calcite-flow-canvas .react-flow__edge.diff-deleted .react-flow__edge-path { stroke-dasharray: 2 6; }
@keyframes calcite-flow-dash { to { stroke-dashoffset: -28; } }
.calcite-flow-canvas .react-flow__minimap {
  border-radius: 12px; overflow: hidden; border: 1px solid ${LINE};
  box-shadow: 0 10px 24px rgba(58,48,24,.10);
}
.calcite-flow-canvas .react-flow__controls { display: none; }
.calcite-flow-canvas .react-flow__attribution { display: none; }
.calcite-flow-canvas .scrubber-bar {
  position: static !important;
  left: auto !important;
  bottom: auto !important;
  transform: none !important;
  width: 100% !important;
  max-width: none !important;
  border: none !important;
  border-radius: 0 !important;
  box-shadow: none !important;
  background: transparent !important;
  padding: 6px 12px !important;
}
`;

export { CANVAS_CSS, useCanvasStylesheet };
