/**
 * Unified Run-Locator & Async `run.view` Request Guard (U05 Stage 1 First Pilot).
 *
 * Pure, framework-agnostic TypeScript module (zero React/DOM/Node dependencies)
 * directly testable in `node --test` and reusable across workbench entry points.
 *
 * Spec references:
 * - docs/unitization-refactor/09-backend-bus-conformance-and-migration.md (§6.2)
 * - docs/unitization-refactor/chapters/U02-ui-kit-openui-and-workbench-shell.md (§2.2)
 */

export type RunLocatorStatus =
  | "idle"
  | "resolved"
  | "locating"
  | "hidden_by_filter"
  | "not_found_or_denied";

export type RunLocatorRecoveryAction =
  | "none"
  | "clear_filter"
  | "return_to_source";

export type RunTargetLookupState =
  | "idle"
  | "loading"
  | "found"
  | "not_found"
  | "denied";

export interface RunLocatorCandidate {
  runId: string;
}

export interface ResolveTargetRunInput {
  /** All known runs before applying the active UI filter (e.g. kindFilter). */
  allRuns: readonly RunLocatorCandidate[];
  /** Runs currently visible after applying the active UI filter. */
  filteredRuns: readonly RunLocatorCandidate[];
  /** Currently selected runId in view state. */
  selectedRunId: string;
  /**
   * Explicit target runId requested by history / external navigation.
   * Pass `null` or `""` in normal browsing mode.
   */
  explicitTargetRunId: string | null | undefined;
  /** Active live runId, used only as a fallback in normal browsing mode. */
  activeRunId?: string | null;
  /** Whether the active live run currently has artifacts (normal browsing fallback only). */
  activeRunHasArtifacts?: boolean;
  /** Terminal/in-flight status of the direct `run.view` lookup for `explicitTargetRunId`. */
  targetLookupState?: RunTargetLookupState;
  /** Whether an active filter is currently narrowing `allRuns`. */
  filterActive?: boolean;
}

export interface ResolveTargetRunResult {
  /** Effective runId that should remain selected (never silently swaps an explicit target). */
  selectedRunId: string;
  /** Explicit target lock still in effect (`null` during normal browsing). */
  explicitTargetRunId: string | null;
  /** Resolution state for UI feedback and empty/error presentation. */
  status: RunLocatorStatus;
  /** Recovery action appropriate for the current state. */
  recoveryAction: RunLocatorRecoveryAction;
  /** True when the effective selection differs from `input.selectedRunId`. */
  didSwitchRun: boolean;
  /** True when existing `view` state must be cleared to prevent showing another run's content. */
  shouldClearView: boolean;
  /** Invariant: viewing historical runs must never trigger `run.start`. */
  allowAutoStart: false;
}

export interface RunViewRequestToken {
  readonly seq: number;
  readonly projectEpoch: number;
  readonly targetRunId: string;
  readonly signal: AbortSignal;
  /** Returns true iff this request is still current and allowed to commit state. */
  isCurrent: () => boolean;
}

export interface RunViewRequestGuard {
  /** Start a new `run.view` / manual refresh request, aborting any prior in-flight request. */
  beginRequest: (targetRunId: string, projectEpoch: number) => RunViewRequestToken;
  /**
   * Check whether a resolved response for `token` is allowed to commit into
   * `view` / `selectedPath` / `loading` / error state.
   * Optionally verifies `resolvedRunId === token.targetRunId`.
   */
  canCommit: (token: RunViewRequestToken, resolvedRunId?: string) => boolean;
  /** Update the active target/project context without issuing a request (aborts if changed). */
  syncContext: (targetRunId: string, projectEpoch: number) => void;
  /** Abort any in-flight request and advance the sequence so late responses cannot commit. */
  abortAll: () => void;
  readonly currentSeq: number;
  readonly currentTargetRunId: string;
  readonly currentProjectEpoch: number;
  readonly abortedCount: number;
}

/**
 * Resolves the stable workspace identifier for assistant selection annotations.
 * Prefers `activeProjectId` (aligned with `App.tsx` tab persistence) so projects
 * sharing the same localhost Daemon URL never leak annotation drafts across projects.
 */
export function resolveAnnotationWorkspaceId(
  activeProjectId: string | null | undefined,
  baseUrl: string | null | undefined,
): string {
  const trimmedProjectId = typeof activeProjectId === "string" ? activeProjectId.trim() : "";
  if (trimmedProjectId) return trimmedProjectId;
  const trimmedBaseUrl = typeof baseUrl === "string" ? baseUrl.trim() : "";
  return trimmedBaseUrl || "default";
}

/**
 * Resolves the target run selection while upholding all `09 §6.2` invariants:
 * - Normal browsing (no explicit target) preserves default & active filter behavior.
 * - Explicit target (e.g. from history) stays locked while locating even if another
 *   run arrives first in the list; never silently displays R2 under R1's title.
 * - Distinguishes `hidden_by_filter` (offer clear filter) from `not_found_or_denied`
 *   (offer return to source); neither silently swaps to another run.
 * - Historical viewing never triggers `run.start` (`allowAutoStart: false`).
 */
export function resolveTargetRunSelection(input: ResolveTargetRunInput): ResolveTargetRunResult {
  const explicitTarget =
    typeof input.explicitTargetRunId === "string" ? input.explicitTargetRunId.trim() : "";

  if (explicitTarget) {
    const lookupState = input.targetLookupState ?? "idle";
    const inFiltered = input.filteredRuns.some((run) => run.runId === explicitTarget);
    const inAll = input.allRuns.some((run) => run.runId === explicitTarget);
    const didSwitchRun = input.selectedRunId !== explicitTarget;

    if (lookupState === "denied" || lookupState === "not_found") {
      return {
        selectedRunId: explicitTarget,
        explicitTargetRunId: explicitTarget,
        status: "not_found_or_denied",
        recoveryAction: "return_to_source",
        didSwitchRun,
        shouldClearView: true,
        allowAutoStart: false,
      };
    }

    if (inFiltered) {
      return {
        selectedRunId: explicitTarget,
        explicitTargetRunId: explicitTarget,
        status: "resolved",
        recoveryAction: "none",
        didSwitchRun,
        shouldClearView: didSwitchRun,
        allowAutoStart: false,
      };
    }

    if (inAll) {
      return {
        selectedRunId: explicitTarget,
        explicitTargetRunId: explicitTarget,
        status: "hidden_by_filter",
        recoveryAction: "clear_filter",
        didSwitchRun,
        shouldClearView: didSwitchRun,
        allowAutoStart: false,
      };
    }

    if (lookupState === "found") {
      return {
        selectedRunId: explicitTarget,
        explicitTargetRunId: explicitTarget,
        status: "resolved",
        recoveryAction: "none",
        didSwitchRun,
        shouldClearView: didSwitchRun,
        allowAutoStart: false,
      };
    }

    // List has not returned the explicit target yet (e.g. R2 arrived first).
    // Keep target locked on R1 in `locating` state; never swap to R2.
    return {
      selectedRunId: explicitTarget,
      explicitTargetRunId: explicitTarget,
      status: "locating",
      recoveryAction: "none",
      didSwitchRun,
      shouldClearView: didSwitchRun,
      allowAutoStart: false,
    };
  }

  // Normal browsing mode (no explicit target lock).
  if (input.filteredRuns.length === 0) {
    return {
      selectedRunId: "",
      explicitTargetRunId: null,
      status: "idle",
      recoveryAction: input.filterActive ? "clear_filter" : "none",
      didSwitchRun: input.selectedRunId !== "",
      shouldClearView: true,
      allowAutoStart: false,
    };
  }

  if (
    input.selectedRunId &&
    input.filteredRuns.some((run) => run.runId === input.selectedRunId)
  ) {
    return {
      selectedRunId: input.selectedRunId,
      explicitTargetRunId: null,
      status: "resolved",
      recoveryAction: "none",
      didSwitchRun: false,
      shouldClearView: false,
      allowAutoStart: false,
    };
  }

  const fallback =
    input.activeRunId &&
    input.activeRunHasArtifacts &&
    input.filteredRuns.some((run) => run.runId === input.activeRunId)
      ? input.activeRunId
      : input.filteredRuns[0]!.runId;
  const didSwitchRun = input.selectedRunId !== fallback;

  return {
    selectedRunId: fallback,
    explicitTargetRunId: null,
    status: "resolved",
    recoveryAction: "none",
    didSwitchRun,
    shouldClearView: didSwitchRun,
    allowAutoStart: false,
  };
}

/**
 * Transitions selection when the user explicitly chooses another run (e.g. picking R2
 * while R1 is still locating). Aborts R1's pending request and releases the explicit lock.
 */
export function transitionOnUserRunSelect(
  nextRunId: string,
  guard: RunViewRequestGuard,
): { selectedRunId: string; explicitTargetRunId: null } {
  guard.abortAll();
  return {
    selectedRunId: nextRunId,
    explicitTargetRunId: null,
  };
}

/**
 * Monotonic `(projectEpoch, requestSeq, targetRunId)` guard covering every async
 * write entry into `view` and `selectedPath` (initial load, selection changes, and
 * manual `refreshRun`).
 */
export function createRunViewRequestGuard(): RunViewRequestGuard {
  let seq = 0;
  let activeTargetRunId = "";
  let activeProjectEpoch = 0;
  let activeController: AbortController | null = null;
  let abortedCount = 0;

  const abortActiveController = (): void => {
    if (activeController && !activeController.signal.aborted) {
      activeController.abort();
      abortedCount += 1;
    }
    activeController = null;
  };

  const canCommit = (token: RunViewRequestToken, resolvedRunId?: string): boolean => {
    if (token.signal.aborted) return false;
    if (token.seq !== seq) return false;
    if (token.projectEpoch !== activeProjectEpoch) return false;
    if (token.targetRunId !== activeTargetRunId) return false;
    if (resolvedRunId !== undefined && resolvedRunId !== token.targetRunId) return false;
    return true;
  };

  return {
    beginRequest(targetRunId: string, projectEpoch: number): RunViewRequestToken {
      abortActiveController();
      seq += 1;
      activeTargetRunId = targetRunId;
      activeProjectEpoch = projectEpoch;
      const controller = new AbortController();
      activeController = controller;
      const tokenSeq = seq;
      const token: RunViewRequestToken = {
        seq: tokenSeq,
        projectEpoch,
        targetRunId,
        signal: controller.signal,
        isCurrent: () => canCommit(token),
      };
      return token;
    },

    canCommit,

    syncContext(targetRunId: string, projectEpoch: number): void {
      if (targetRunId === activeTargetRunId && projectEpoch === activeProjectEpoch) {
        return;
      }
      abortActiveController();
      seq += 1;
      activeTargetRunId = targetRunId;
      activeProjectEpoch = projectEpoch;
    },

    abortAll(): void {
      abortActiveController();
      seq += 1;
    },

    get currentSeq(): number {
      return seq;
    },

    get currentTargetRunId(): string {
      return activeTargetRunId;
    },

    get currentProjectEpoch(): number {
      return activeProjectEpoch;
    },

    get abortedCount(): number {
      return abortedCount;
    },
  };
}

/**
 * Classifies an error from `run.view` so the locator can distinguish missing/deleted
 * or permission-denied runs from transient transport failures.
 */
export function classifyRunViewError(err: unknown): "not_found" | "denied" | "error" {
  if (!err || typeof err !== "object") {
    if (typeof err === "string") {
      return classifyRunViewErrorMessage(err);
    }
    return "error";
  }
  const record = err as { code?: unknown; status?: unknown; statusCode?: unknown; message?: unknown };
  const code = record.code;
  const status = record.status ?? record.statusCode;

  if (
    status === 401 ||
    status === 403 ||
    code === 401 ||
    code === 403 ||
    code === -32003 ||
    code === "FORBIDDEN" ||
    code === "PERMISSION_DENIED" ||
    code === "ACCESS_DENIED" ||
    code === "UNAUTHORIZED"
  ) {
    return "denied";
  }

  if (
    status === 404 ||
    code === 404 ||
    code === -32004 ||
    code === "NOT_FOUND" ||
    code === "RUN_NOT_FOUND"
  ) {
    return "not_found";
  }

  if (typeof record.message === "string") {
    return classifyRunViewErrorMessage(record.message);
  }
  return "error";
}

function classifyRunViewErrorMessage(message: string): "not_found" | "denied" | "error" {
  const lower = message.toLowerCase();
  if (
    lower.includes("permission denied") ||
    lower.includes("access denied") ||
    lower.includes("forbidden") ||
    lower.includes("unauthorized") ||
    message.includes("无权限") ||
    message.includes("拒绝访问")
  ) {
    return "denied";
  }
  if (
    lower.includes("not found") ||
    lower.includes("does not exist") ||
    lower.includes("no such run") ||
    message.includes("不存在") ||
    message.includes("已删除") ||
    message.includes("找不到")
  ) {
    return "not_found";
  }
  return "error";
}
