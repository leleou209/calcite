/**
 * Selected-node outer animated dashed halo ring.
 *
 * Renders a generous, airy orbiting dashed SVG ring outside the node card and
 * port rails with zero pointer-event interference and full reduced-motion /
 * soft-fx / large-graph degrade compliance.
 */
import { memo, type CSSProperties } from "react";
import type { NodeShapeMode } from "../../types.ts";

export interface NodeSelectionRingProps {
  readonly shape: NodeShapeMode;
  readonly borderRadius: number;
  readonly editingAppearance?: boolean;
  readonly accentColor?: string;
}

export const NodeSelectionRing = memo(function NodeSelectionRing({
  shape,
  borderRadius,
  editingAppearance = false,
  accentColor,
}: NodeSelectionRingProps) {
  const isRound = shape === "circle" || shape === "ellipse";
  const ringRadius =
    shape === "compact"
      ? 28
      : Math.max(12, Math.min(24, Math.round(borderRadius) + 8));

  return (
    <div
      className={`calcite-selection-ring${editingAppearance ? " is-editing" : ""}`}
      data-testid="node-selection-ring"
      data-ring-shape={shape}
      aria-hidden="true"
      style={
        accentColor
          ? ({ "--selection-ring-accent": accentColor } as CSSProperties)
          : undefined
      }
    >
      <svg className="calcite-selection-ring-svg" width="100%" height="100%" aria-hidden="true">
        {isRound ? (
          <ellipse
            className="calcite-selection-ring-dash"
            cx="50%"
            cy="50%"
            rx="50%"
            ry="50%"
          />
        ) : (
          <rect
            className="calcite-selection-ring-dash"
            x="0"
            y="0"
            width="100%"
            height="100%"
            rx={ringRadius}
            ry={ringRadius}
          />
        )}
      </svg>
    </div>
  );
});
