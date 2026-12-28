import type { CSSProperties, ReactNode } from "react";

/**
 * Viewport-synchronized shimmering skeleton blocks and luminous text sweep.
 * All skeleton blocks on screen share a single fixed gradient sweep so they shimmer
 * together across columns and cards.
 */

export type ShimmerSkeletonProps = {
  /** Width in px (number) or any CSS length; defaults to 100% */
  width?: number | string;
  /** Height in px (number) or any CSS length; defaults to 12px */
  height?: number | string;
  /** Corner radius in px (number) or any CSS length; defaults to 6px */
  radius?: number | string;
  /** Circular shape (e.g. avatar placeholder); uses width for both sides */
  circle?: boolean;
  className?: string;
  style?: CSSProperties;
  "data-testid"?: string;
};

export type ShimmerTextProps = {
  children: ReactNode;
  /** Duration in seconds for one highlight sweep pass (default: 2) */
  duration?: number;
  className?: string;
  "data-testid"?: string;
};

const toLength = (v: number | string | undefined) => (typeof v === "number" ? `${v}px` : v);

export function ShimmerSkeleton({
  width,
  height,
  radius,
  circle = false,
  className,
  style,
  "data-testid": testId,
}: ShimmerSkeletonProps) {
  const w = toLength(width);
  return (
    <span
      className={["calcite-shm", className].filter(Boolean).join(" ")}
      aria-hidden="true"
      data-testid={testId}
      style={{
        flexShrink: circle || typeof width === "number" ? 0 : undefined,
        width: w,
        height: circle ? (w ?? toLength(height)) : toLength(height),
        borderRadius: circle ? "50%" : toLength(radius),
        ...style,
      }}
    />
  );
}

export function ShimmerText({
  children,
  duration = 2,
  className,
  "data-testid": testId,
}: ShimmerTextProps) {
  const safeDuration = Number.isFinite(duration) && duration > 0 ? duration : 2;
  return (
    <span
      className={["calcite-shm-text", className].filter(Boolean).join(" ")}
      data-testid={testId}
      style={{ "--calcite-shm-text-dur": `${safeDuration}s` } as CSSProperties}
    >
      {children}
    </span>
  );
}
