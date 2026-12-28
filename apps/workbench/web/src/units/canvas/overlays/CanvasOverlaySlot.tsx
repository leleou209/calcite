/**
 * U04 Layer 3 · Pluggable read-only world-coordinate canvas overlay slot.
 *
 * Allows U13 `GovernanceOverlay`, U04/U05 `HitlOverlayLayer`, and future canvas
 * overlays to mount declaratively without hardcoding unit-specific logic inside
 * `FlowCanvas`.
 */
import { Component, type ErrorInfo, type ReactNode } from "react";
import {
  resolveActiveOverlayContributions,
  type CanvasOverlayContext,
  type CanvasOverlayContribution,
  type CanvasOverlayNodeRect,
} from "./canvas-overlay-registry.ts";

export {
  resolveActiveOverlayContributions,
  type CanvasOverlayContext,
  type CanvasOverlayContribution,
  type CanvasOverlayNodeRect,
};

interface OverlayBoundaryProps {
  readonly contributionId: string;
  readonly children: ReactNode;
}

interface OverlayBoundaryState {
  readonly hasError: boolean;
}

/** Isolates each overlay contribution so a failing overlay never crashes the canvas. */
class CanvasOverlayErrorBoundary extends Component<OverlayBoundaryProps, OverlayBoundaryState> {
  override state: OverlayBoundaryState = { hasError: false };

  static getDerivedStateFromError(): OverlayBoundaryState {
    return { hasError: true };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Intentionally swallow raw internal error strings from UI; isolate overlay failure.
  }

  override render(): ReactNode {
    if (this.state.hasError) return null;
    return this.props.children;
  }
}

export interface CanvasOverlaySlotProps {
  readonly contributions?: readonly CanvasOverlayContribution[];
  readonly context: CanvasOverlayContext;
  readonly className?: string;
}

/**
 * Renders registered canvas overlay contributions in deterministic order inside
 * isolated error boundaries and non-blocking pointer-event wrappers.
 */
export function CanvasOverlaySlot({
  contributions,
  context,
  className,
}: CanvasOverlaySlotProps): ReactNode {
  const active = resolveActiveOverlayContributions(contributions, context);
  if (active.length === 0) return null;

  return (
    <div
      className={className ?? "canvas-overlay-slot"}
      data-testid="canvas-overlay-slot"
      style={{
        position: "absolute",
        inset: 0,
        pointerEvents: "none",
        overflow: "visible",
      }}
    >
      {active.map((item) => (
        <div
          key={item.id}
          data-canvas-overlay-id={item.id}
          data-overlay-order={item.order ?? 0}
          style={{
            position: "absolute",
            inset: 0,
            pointerEvents: item.pointerEvents ?? "none",
          }}
        >
          <CanvasOverlayErrorBoundary contributionId={item.id}>
            {item.render(context)}
          </CanvasOverlayErrorBoundary>
        </div>
      ))}
    </div>
  );
}
