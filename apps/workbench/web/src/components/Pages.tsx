/**
 * Thin compatibility facade for legacy `components/Pages.tsx` imports.
 *
 * Stage 4C deconstructed the 4,688-line monolith into cohesive modules under
 * `features/graphs/` and `features/runs/tabs/`. This facade preserves 100% of
 * existing public export names and types so callers (`App.tsx`, tests, etc.)
 * continue working with zero breakage.
 */
export type { PageProps } from "../features/runs/run-labels.ts";
export {
  ASSISTANT_LOOP_TEMPLATE,
  BranchManager,
  EmptyWorkspace,
  GraphManagementHub,
  OnboardingChecklist,
  PrefabLibrary,
  ProjectStrip,
  SettingsPage,
  StudioGallery,
  VersionsPage,
} from "../features/graphs/index.ts";
export {
  Artifacts,
  BranchDiff,
  RunAndBranchCompare,
  RunHistory,
  RunLaunch,
  RunRoomHub,
  Supervise,
} from "../features/runs/index.ts";
