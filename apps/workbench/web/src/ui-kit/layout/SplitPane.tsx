/**
 * SplitPane — Controlled drag splitter with >= 10px hotzone and transition suppression during drag.
 */
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { MIN_HOTZONE_PX } from "../tokens/geometry.ts";
import { Z_INDEX } from "../tokens/z-index.ts";

export interface SplitPaneProps {
  orientation?: "horizontal" | "vertical";
  /** Controlled primary pane size in pixels. */
  size: number;
  minSize?: number;
  maxSize?: number;
  /** Which side `size` measures relative to the splitter. */
  primarySide?: "start" | "end";
  onSizeChange: (nextSize: number) => void;
  startPane: ReactNode;
  endPane: ReactNode;
  className?: string;
  splitterAriaLabel?: string;
  testId?: string;
}

export function SplitPane({
  orientation = "horizontal",
  size,
  minSize = 160,
  maxSize = 960,
  primarySide = "start",
  onSizeChange,
  startPane,
  endPane,
  className,
  splitterAriaLabel,
  testId,
}: SplitPaneProps) {
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{ startCoord: number; startSize: number } | null>(null);
  const isHorizontal = orientation === "horizontal";

  const clamp = useCallback(
    (next: number) => Math.max(minSize, Math.min(maxSize, Math.round(next))),
    [minSize, maxSize],
  );

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      const coord = isHorizontal ? event.clientX : event.clientY;
      dragRef.current = { startCoord: coord, startSize: size };
      setDragging(true);
    },
    [isHorizontal, size],
  );

  useEffect(() => {
    if (!dragging) return;
    const onMove = (event: PointerEvent) => {
      const origin = dragRef.current;
      if (!origin) return;
      const coord = isHorizontal ? event.clientX : event.clientY;
      const delta = coord - origin.startCoord;
      const next = primarySide === "start" ? origin.startSize + delta : origin.startSize - delta;
      onSizeChange(clamp(next));
    };
    const onUp = () => {
      dragRef.current = null;
      setDragging(false);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, [dragging, isHorizontal, primarySide, clamp, onSizeChange]);

  const primaryStyle = isHorizontal
    ? { width: size, flex: "0 0 auto", transition: dragging ? "none" : undefined }
    : { height: size, flex: "0 0 auto", transition: dragging ? "none" : undefined };

  const secondaryStyle = {
    flex: "1 1 0%",
    minWidth: 0,
    minHeight: 0,
    transition: dragging ? "none" : undefined,
  };

  return (
    <div
      className={className ? `calcite-split-pane ${className}` : "calcite-split-pane"}
      data-orientation={orientation}
      data-dragging={dragging ? "true" : "false"}
      data-testid={testId ?? "split-pane"}
      style={{
        display: "flex",
        flexDirection: isHorizontal ? "row" : "column",
        minWidth: 0,
        minHeight: 0,
        width: "100%",
        height: "100%",
      }}
    >
      <div style={primarySide === "start" ? primaryStyle : secondaryStyle}>{startPane}</div>
      <div
        role="separator"
        aria-orientation={orientation}
        aria-label={splitterAriaLabel ?? "Resize pane"}
        aria-valuenow={size}
        aria-valuemin={minSize}
        aria-valuemax={maxSize}
        tabIndex={0}
        className="calcite-split-handle"
        onPointerDown={handlePointerDown}
        style={{
          flex: "0 0 auto",
          width: isHorizontal ? MIN_HOTZONE_PX : "100%",
          height: isHorizontal ? "100%" : MIN_HOTZONE_PX,
          cursor: isHorizontal ? "col-resize" : "row-resize",
          zIndex: Z_INDEX.splitter,
          touchAction: "none",
        }}
      />
      <div style={primarySide === "end" ? primaryStyle : secondaryStyle}>{endPane}</div>
    </div>
  );
}
