/**
 * Pure state reducers for Top-Level Workbench Tab Free-Docking (Track T1).
 * Zero React / DOM dependencies so Node native `node:test` verifies every transition directly.
 */

export type TopLevelSplitDirection = "right" | "below" | "left" | "above";

export interface TopLevelDockPaneEntry {
  readonly tabId: string;
  readonly direction?: TopLevelSplitDirection;
  readonly anchorTabId?: string;
}

export interface TopLevelDockState {
  readonly active: boolean;
  readonly panes: readonly TopLevelDockPaneEntry[];
  readonly focusedTabId: string | null;
}

export const CALCITE_TAB_DRAG_MIME = "application/x-calcite-tab-id";

export function createSinglePaneDockState(focusedTabId: string | null = null): TopLevelDockState {
  return { active: false, panes: [], focusedTabId };
}

export function isTabInTopLevelDock(state: TopLevelDockState, tabId: string): boolean {
  return state.active && state.panes.some((pane) => pane.tabId === tabId);
}

/** Splits `incomingTabId` alongside `primaryTabId` in `direction` (self-split is a no-op). */
export function splitTopLevelTab(
  state: TopLevelDockState,
  primaryTabId: string,
  incomingTabId: string,
  direction: TopLevelSplitDirection = "right",
): TopLevelDockState {
  const primary = primaryTabId.trim();
  const incoming = incomingTabId.trim();
  if (!primary || !incoming || primary === incoming) return state;

  if (!state.active || state.panes.length === 0) {
    return {
      active: true,
      panes: [{ tabId: primary }, { tabId: incoming, direction, anchorTabId: primary }],
      focusedTabId: incoming,
    };
  }

  const nextPanes: TopLevelDockPaneEntry[] = state.panes.slice();
  if (!nextPanes.some((p) => p.tabId === primary)) nextPanes.push({ tabId: primary });

  const existingIdx = nextPanes.findIndex((p) => p.tabId === incoming);
  const entry: TopLevelDockPaneEntry = { tabId: incoming, direction, anchorTabId: primary };
  if (existingIdx >= 0) nextPanes[existingIdx] = entry;
  else nextPanes.push(entry);

  return { active: true, panes: nextPanes, focusedTabId: incoming };
}

/** Removes `tabId` from the active dock, auto-collapsing to single-pane whenever `<= 1` survives. */
export function removeTopLevelDockPane(state: TopLevelDockState, tabId: string): TopLevelDockState {
  if (!state.active) {
    return state.focusedTabId === tabId ? createSinglePaneDockState(null) : state;
  }
  const idx = state.panes.findIndex((p) => p.tabId === tabId);
  if (idx < 0) return state;

  const remaining = state.panes.filter((p) => p.tabId !== tabId);
  if (remaining.length <= 1) return createSinglePaneDockState(remaining[0]?.tabId ?? null);

  const fallbackAnchor = remaining[0]!.tabId;
  const cleaned = remaining.map((entry, pos): TopLevelDockPaneEntry => {
    if (pos === 0) return { tabId: entry.tabId };
    if (entry.anchorTabId === tabId) {
      return { tabId: entry.tabId, ...(entry.direction ? { direction: entry.direction } : {}), anchorTabId: fallbackAnchor };
    }
    return entry;
  });

  let nextFocused = state.focusedTabId;
  if (!nextFocused || nextFocused === tabId || !cleaned.some((p) => p.tabId === nextFocused)) {
    nextFocused = (cleaned[Math.min(idx, cleaned.length - 1)] ?? cleaned[0]!).tabId;
  }
  return { active: true, panes: cleaned, focusedTabId: nextFocused };
}

export function focusTopLevelDockPane(state: TopLevelDockState, tabId: string): TopLevelDockState {
  if (state.focusedTabId === tabId) return state;
  if (state.active && !state.panes.some((p) => p.tabId === tabId)) return state;
  return { ...state, focusedTabId: tabId };
}

export function mergeTopLevelDockToSingle(
  state: TopLevelDockState,
  keepTabId?: string | null,
): TopLevelDockState {
  const surviving = keepTabId !== undefined ? keepTabId : (state.focusedTabId ?? state.panes[0]?.tabId ?? null);
  return createSinglePaneDockState(surviving);
}

/** Swaps the primary two split panes' positions while keeping split orientation & focused tab intact. */
export function swapTopLevelDockPanes(state: TopLevelDockState): TopLevelDockState {
  if (!state.active || state.panes.length < 2) return state;
  const first = state.panes[0]!;
  const second = state.panes[1]!;
  const dir: TopLevelSplitDirection = second.direction ?? "right";
  const rest = state.panes.slice(2);
  return {
    active: true,
    panes: [
      { tabId: second.tabId },
      { tabId: first.tabId, direction: dir, anchorTabId: second.tabId },
      ...rest,
    ],
    focusedTabId: state.focusedTabId,
  };
}

function flipSplitDir(dir: TopLevelSplitDirection | undefined): TopLevelSplitDirection {
  if (dir === "below") return "right";
  if (dir === "above") return "left";
  if (dir === "left") return "above";
  return "below";
}

/** Flips horizontal <-> vertical split orientation across all docked split panes (`right<->below`, `left<->above`). */
export function toggleTopLevelSplitDirection(state: TopLevelDockState): TopLevelDockState {
  if (!state.active || state.panes.length < 2) return state;
  const nextPanes = state.panes.map((entry, pos): TopLevelDockPaneEntry => {
    if (pos === 0) return entry;
    return {
      tabId: entry.tabId,
      direction: flipSplitDir(entry.direction),
      ...(entry.anchorTabId ? { anchorTabId: entry.anchorTabId } : {}),
    };
  });
  return { ...state, panes: nextPanes };
}

/** Cycles keyboard focus across docked panes (`delta = 1` forward, `-1` backward). */
export function cycleTopLevelDockFocus(state: TopLevelDockState, delta: 1 | -1 = 1): TopLevelDockState {
  if (!state.active || state.panes.length < 2) return state;
  const curIdx = state.panes.findIndex((p) => p.tabId === state.focusedTabId);
  const baseIdx = curIdx < 0 ? 0 : curIdx;
  const nextIdx = (baseIdx + delta + state.panes.length) % state.panes.length;
  const target = state.panes[nextIdx]!.tabId;
  return target === state.focusedTabId ? state : { ...state, focusedTabId: target };
}

/** Focuses a docked pane directly by 0-based index (e.g. `Alt+1` -> `0`, `Alt+2` -> `1`). */
export function focusTopLevelDockPaneByIndex(state: TopLevelDockState, index: number): TopLevelDockState {
  if (!state.active || index < 0 || index >= state.panes.length) return state;
  const target = state.panes[index]!.tabId;
  return target === state.focusedTabId ? state : { ...state, focusedTabId: target };
}

/** Reconciles `dockState` against currently open topbar tabs, pruning closed tabs & auto-collapsing if `<= 1`. */
export function syncTopLevelDockWithOpenTabs(
  state: TopLevelDockState,
  openTabIds: readonly string[],
): TopLevelDockState {
  const openSet = new Set(openTabIds);
  if (!state.active) {
    return state.focusedTabId && !openSet.has(state.focusedTabId)
      ? createSinglePaneDockState(openTabIds[0] ?? null)
      : state;
  }

  const surviving = state.panes.filter((p) => openSet.has(p.tabId));
  if (surviving.length <= 1) return createSinglePaneDockState(surviving[0]?.tabId ?? openTabIds[0] ?? null);

  const fallbackAnchor = surviving[0]!.tabId;
  let mutated = surviving.length !== state.panes.length;
  const cleaned = surviving.map((entry, pos): TopLevelDockPaneEntry => {
    if (pos === 0) {
      if (entry.anchorTabId !== undefined || entry.direction !== undefined) {
        mutated = true;
        return { tabId: entry.tabId };
      }
      return entry;
    }
    if (entry.anchorTabId && !openSet.has(entry.anchorTabId)) {
      mutated = true;
      return { tabId: entry.tabId, ...(entry.direction ? { direction: entry.direction } : {}), anchorTabId: fallbackAnchor };
    }
    return entry;
  });

  const nextFocused = state.focusedTabId && cleaned.some((p) => p.tabId === state.focusedTabId)
    ? state.focusedTabId
    : cleaned[0]!.tabId;
  if (nextFocused !== state.focusedTabId) mutated = true;
  return mutated ? { active: true, panes: cleaned, focusedTabId: nextFocused } : state;
}
