/**
 * Canonical public export for U02 Atelier UI Kit.
 *
 * STRICT PURITY (`AG-05`): ZERO imports from business units (`features/`, `units/`,
 * `governance`, `Pages`, `FlowCanvas`, `Inspector`, `AssistantDrawer`, etc.).
 */

// Tokens & geometry
export { Z_INDEX, type ZIndexLayer } from "./tokens/z-index.ts";
export { MIN_HOTZONE_PX, computeInnerBorderRadius } from "./tokens/geometry.ts";

// Layout shells
export { HubPageShell, type HubPageShellProps } from "./layout/HubPageShell.tsx";
export { SplitPane, type SplitPaneProps } from "./layout/SplitPane.tsx";
export { DrawerShell, type DrawerShellProps } from "./layout/DrawerShell.tsx";
export {
  SettingsSubnavLayout,
  type SettingsSubnavItem,
  type SettingsSubnavLayoutProps,
} from "../components/SettingsSubnavLayout.tsx";

// Controls
export { TabStripShell, type TabStripItem, type TabStripShellProps } from "./controls/TabStripShell.tsx";
export { ImeInput, type ImeInputProps } from "./controls/ImeInput.tsx";
export {
  CalciteSelect,
  CalciteMenu,
  type CalciteSelectOption,
  type CalciteSelectGroup,
  type CalciteSelectProps,
  type CalciteMenuItem,
  type CalciteMenuProps,
} from "../components/CalciteUi.tsx";
export {
  ConfirmDialog,
  useConfirmDialog,
  type ConfirmDialogRequest,
  type ConfirmDialogProps,
} from "../components/ConfirmAction.tsx";
// Type-only re-export: import `MarkdownField`/`MarkdownView` directly from `../components/MarkdownField.tsx`
// so `vendor-markdown` stays lazily code-split out of the eager entry bundle.
export type {
  MarkdownFieldProps,
  MarkdownViewProps,
} from "../components/MarkdownField.tsx";
export { SearchInput, type SearchInputProps } from "../components/SearchInput.tsx";

// Feedback primitives
export { ErrorSurface, type ErrorSurfaceProps } from "./feedback/ErrorSurface.tsx";
export { EmptyState, type EmptyStateProps } from "./feedback/EmptyState.tsx";
export { ActionButton, type ActionButtonProps } from "./feedback/ActionButton.tsx";
export {
  ErrorBoundary,
  isDynamicChunkLoadError,
  tryAutoReloadOnChunkError,
  type ErrorBoundaryProps,
} from "../components/ErrorBoundary.tsx";

// Motion primitives
export {
  NumberTicker,
  splitTickerParts,
  formatTickerText,
  ThinkingLoader,
  formatThinkingElapsed,
  ShimmerSkeleton,
  ShimmerText,
  StatusBadge,
  formatBadgeCount,
  LiquidSegmentedControl,
  type NumberTickerProps,
  type NumberTickerPart,
  type ThinkingLoaderProps,
  type ShimmerSkeletonProps,
  type ShimmerTextProps,
  type StatusBadgeProps,
  type StatusBadgeTone,
  type StatusBadgeIconTuple,
  type LiquidSegmentedControlProps,
  type LiquidSegmentOption,
} from "./motion/index.ts";

// Icon primitives
export * from "../components/icons/index.tsx";
