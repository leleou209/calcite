/**
 * Calcite Motion UI-Kit — reusable zero-dependency motion primitives.
 *
 * All CSS lives in `styles/02b-motion-and-micro-ui.css` (`AG-01` compliant).
 * All colors consume semantic Calcite CSS custom properties (`AG-02` compliant).
 * Zero imports from business units (`AG-05` compliant).
 */

export {
  NumberTicker,
  splitTickerParts,
  formatTickerText,
  type NumberTickerProps,
  type NumberTickerPart,
} from "./NumberTicker.tsx";

export {
  ThinkingLoader,
  formatThinkingElapsed,
  type ThinkingLoaderProps,
} from "./ThinkingLoader.tsx";

export {
  ShimmerSkeleton,
  ShimmerText,
  type ShimmerSkeletonProps,
  type ShimmerTextProps,
} from "./ShimmerLoader.tsx";

export {
  StatusBadge,
  formatBadgeCount,
  type StatusBadgeProps,
  type StatusBadgeTone,
  type StatusBadgeIconTuple,
} from "./StatusBadge.tsx";

export {
  LiquidSegmentedControl,
  type LiquidSegmentedControlProps,
  type LiquidSegmentOption,
} from "./LiquidSegmentedControl.tsx";
