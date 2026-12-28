/**
 * U02 · GlobalBottomDock Tab Registry & Scope Helpers (`D-27` / `AG-12`).
 *
 * Pure metadata + scope state resolution (zero imports of U05 business views,
 * zero runtime `.tsx` imports so Node `--test` can run directly).
 */
import type { ReactNode } from "react";

export type BottomDockTabId =
  | "vars"
  | "live"
  | "waterfall"
  | "artifacts"
  | "diff"
  | "approvals"
  | "history";

export type BottomDockScopeMode = "graph" | "global";
export type BottomDockFollowMode = "follow-active-graph" | "pinned-graph";

export interface BottomDockTabRenderContext {
  scope: GlobalBottomDockScope;
}

export interface BottomDockTabSpec {
  readonly id: BottomDockTabId;
  readonly labelKey: string;
  readonly labels: { readonly zh: string; readonly en: string };
  readonly scopeMode: BottomDockScopeMode;
  readonly order: number;
  readonly badgeCount?: number;
  readonly render?: (ctx: BottomDockTabRenderContext) => ReactNode;
}

export interface GlobalBottomDockScope {
  readonly mode: BottomDockFollowMode;
  readonly projectId: string;
  readonly projectName: string | null;
  readonly pipelineName: string | null;
  readonly branchName: string | null;
  readonly chamberLabel: string | null;
  readonly pinnedGraphId: string | null;
  readonly pinnedRunId: string | null;
  readonly effectiveGraphId: string | null;
  readonly effectiveGraphName: string | null;
  readonly scopeLabelZh: string;
  readonly scopeLabelEn: string;
  readonly projectChanged: boolean;
}

export interface ResolveBottomDockScopeInput {
  pinnedGraphId: string | null;
  pinnedRunId: string | null;
  activeCanvasGraphId: string | null;
  activeProjectId: string;
  activeProjectName?: string | null;
  activeBranchName?: string | null;
  chamberLabel?: string | null;
  prevProjectId: string | null;
  graphNames?: Readonly<Record<string, string>>;
}

/**
 * Resolve effective GlobalBottomDock Scope.
 *
 * Rules (`D-27` / `AG-12`):
 * - Whenever `activeProjectId` changes from a non-null `prevProjectId`,
 *   `pinnedGraphId` and `pinnedRunId` are automatically cleared so runs/pipelines
 *   never leak across workspaces.
 * - When a pipeline is pinned (and project did not just change), follow mode is
 *   `"pinned-graph"` and `effectiveGraphId` stays anchored to `pinnedGraphId`.
 * - Otherwise follow mode is `"follow-active-graph"` and follows
 *   `activeCanvasGraphId` (or falls back to null / `全部产线`).
 */
export function resolveBottomDockScope(input: ResolveBottomDockScopeInput): GlobalBottomDockScope {
  const projectChanged =
    input.prevProjectId !== null && input.prevProjectId !== input.activeProjectId;

  const nextPinnedGraphId = projectChanged ? null : (input.pinnedGraphId || null);
  const nextPinnedRunId = projectChanged ? null : (input.pinnedRunId || null);
  const mode: BottomDockFollowMode = nextPinnedGraphId ? "pinned-graph" : "follow-active-graph";
  const effectiveGraphId = nextPinnedGraphId ?? (input.activeCanvasGraphId || null);
  const effectiveGraphName = effectiveGraphId
    ? (input.graphNames?.[effectiveGraphId] ?? effectiveGraphId)
    : null;
  const projectName = input.activeProjectName?.trim() || null;
  const pipelineName = effectiveGraphName;
  const branchName = input.activeBranchName?.trim() || null;
  const chamberLabel = input.chamberLabel?.trim() || null;

  const scopeLabelZh = effectiveGraphName
    ? projectName
      ? `${projectName} / ${effectiveGraphName}`
      : `当前产线 ${effectiveGraphName}`
    : projectName
      ? `${projectName} / 全部产线`
      : "全部产线";
  const scopeLabelEn = effectiveGraphName
    ? projectName
      ? `${projectName} / ${effectiveGraphName}`
      : `Pipeline: ${effectiveGraphName}`
    : projectName
      ? `${projectName} / All Pipelines`
      : "All Pipelines";

  return {
    mode,
    projectId: input.activeProjectId,
    projectName,
    pipelineName,
    branchName,
    chamberLabel,
    pinnedGraphId: nextPinnedGraphId,
    pinnedRunId: nextPinnedRunId,
    effectiveGraphId,
    effectiveGraphName,
    scopeLabelZh,
    scopeLabelEn,
    projectChanged,
  };
}

export interface BottomDockCountState {
  readonly label: string;
  readonly known: boolean;
  readonly stale: boolean;
  readonly numericValue: number | null;
}

/**
 * Format running/pending counts safely so reconnecting state never fakes `0`.
 */
export function formatBottomDockCount(params: {
  count: number;
  connected: boolean;
  reconnecting?: boolean;
  lastKnownCount?: number | null;
}): BottomDockCountState {
  const { count, connected, reconnecting = false, lastKnownCount = null } = params;
  if (!connected || reconnecting) {
    if (lastKnownCount !== null && Number.isFinite(lastKnownCount)) {
      return {
        label: `${lastKnownCount}?`,
        known: false,
        stale: true,
        numericValue: lastKnownCount,
      };
    }
    return {
      label: "—",
      known: false,
      stale: true,
      numericValue: null,
    };
  }
  return {
    label: String(count),
    known: true,
    stale: false,
    numericValue: count,
  };
}

/**
 * Default 7-tab metadata: 5 single-graph debug tabs + 2 cross-graph queues.
 */
export const DEFAULT_BOTTOM_DOCK_TAB_SPECS: readonly BottomDockTabSpec[] = [
  {
    id: "vars",
    labelKey: "dock.tab.vars",
    labels: { zh: "步骤输出", en: "Step Outputs" },
    scopeMode: "graph",
    order: 10,
  },
  {
    id: "live",
    labelKey: "dock.tab.live",
    labels: { zh: "实时过程", en: "Live Stream" },
    scopeMode: "graph",
    order: 20,
  },
  {
    id: "waterfall",
    labelKey: "dock.tab.waterfall",
    labels: { zh: "耗时与费用", en: "Timing & Cost" },
    scopeMode: "graph",
    order: 30,
  },
  {
    id: "artifacts",
    labelKey: "dock.tab.artifacts",
    labels: { zh: "产物与证据", en: "Artifacts" },
    scopeMode: "graph",
    order: 40,
  },
  {
    id: "diff",
    labelKey: "dock.tab.diff",
    labels: { zh: "运行对比", en: "Run Diff" },
    scopeMode: "graph",
    order: 50,
  },
  {
    id: "approvals",
    labelKey: "dock.tab.approvals",
    labels: { zh: "人工审批", en: "Approvals" },
    scopeMode: "global",
    order: 60,
  },
  {
    id: "history",
    labelKey: "dock.tab.history",
    labels: { zh: "运行记录", en: "Run History" },
    scopeMode: "global",
    order: 70,
  },
];

export class BottomDockTabRegistry {
  private readonly specs = new Map<BottomDockTabId, BottomDockTabSpec>();

  constructor(initial: readonly BottomDockTabSpec[] = DEFAULT_BOTTOM_DOCK_TAB_SPECS) {
    for (const spec of initial) {
      this.specs.set(spec.id, spec);
    }
  }

  register(spec: BottomDockTabSpec): void {
    this.specs.set(spec.id, spec);
  }

  get(id: BottomDockTabId): BottomDockTabSpec | undefined {
    return this.specs.get(id);
  }

  list(): BottomDockTabSpec[] {
    return [...this.specs.values()].sort((a, b) => a.order - b.order);
  }

  listByScope(scopeMode: BottomDockScopeMode): BottomDockTabSpec[] {
    return this.list().filter((spec) => spec.scopeMode === scopeMode);
  }
}

export const defaultBottomDockTabRegistry = new BottomDockTabRegistry();
