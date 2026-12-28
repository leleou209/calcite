/**
 * UX-P2-6 · Canvas Supervised Diffusion & Load-Balancing Telemetry HUD.
 * Compact collapsible top-left HUD visible whenever the graph contains Commanders or active governance states.
 */
import { useMemo, useState } from "react";
import { Panel } from "@xyflow/react";
import { UiIcon } from "../../../components/icons.tsx";
import { pickLocale, type LocaleId } from "../../../lib/i18n.ts";
import type { LiveCommanderState } from "../../../store/server-truth.ts";
import type { Topology } from "../../../types.ts";

export interface DiffusionStatusHudProps {
  topology: Topology;
  liveCommanderStates?: Readonly<Record<string, LiveCommanderState>>;
  governanceOverlayOn: boolean;
  locale: LocaleId;
  onOpenMissionRoom?: () => void;
  onToggleOverlay?: () => void;
}

export function DiffusionStatusHud({
  topology,
  liveCommanderStates,
  governanceOverlayOn,
  locale,
  onOpenMissionRoom,
  onToggleOverlay,
}: DiffusionStatusHudProps) {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [collapsed, setCollapsed] = useState(false);

  const summary = useMemo(() => {
    const activeNodes = Object.values(topology.nodes).filter((n) => n.lifecycle === "active");
    const commanders = activeNodes.filter((n) => n.overrides.authority?.role === "commander");
    const isolatedWorkers = activeNodes.filter((n) => n.overrides.workspaceIsolation === "worktree").length;
    const states = Object.values(liveCommanderStates ?? {});
    const busyCount = states.filter((s) => s.status === "working" || s.status === "planning").length;
    const reviewCount = states.filter((s) => s.status === "awaiting_review" || s.pendingReview).length;
    const activeTool = states.find((s) => s.activeTool)?.activeTool ?? null;
    return {
      commanderCount: commanders.length,
      liveStateCount: states.length,
      isolatedWorkers,
      busyCount,
      reviewCount,
      activeTool,
    };
  }, [topology.nodes, liveCommanderStates]);

  if (summary.commanderCount === 0 && summary.liveStateCount === 0) return null;

  return (
    <Panel position="top-left" style={{ margin: "10px 0 0 12px", zIndex: 24 }}>
      <div
        className="ux2-diffusion-hud nodrag nopan"
        data-testid="canvas-diffusion-hud"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          className="icon-btn lite"
          data-testid="diffusion-hud-collapse-btn"
          aria-label={collapsed ? L("展开扩散遥测", "Expand Diffusion HUD") : L("折叠扩散遥测", "Collapse Diffusion HUD")}
          onClick={() => setCollapsed((v) => !v)}
        >
          <UiIcon name={collapsed ? "chevron-right" : "users"} size={12} />
        </button>

        {collapsed ? (
          <span className="ux2-hud-pill">
            {L(`指挥 ${summary.commanderCount}`, `Cmd ${summary.commanderCount}`)}
          </span>
        ) : (
          <>
            <div className="ux2-diffusion-hud-metrics">
              <span className={`ux2-hud-pill${summary.busyCount > 0 ? " is-live" : ""}`} data-testid="diffusion-hud-load">
                <UiIcon name="activity" size={10} />
                <span>
                  {summary.busyCount > 0
                    ? L(`活跃 ${summary.busyCount}/${Math.max(summary.commanderCount, summary.liveStateCount)}`, `Active ${summary.busyCount}/${Math.max(summary.commanderCount, summary.liveStateCount)}`)
                    : L(`指挥编队 ${summary.commanderCount}`, `Commanders ${summary.commanderCount}`)}
                </span>
              </span>
              {summary.isolatedWorkers > 0 && (
                <span className="ux2-hud-pill" data-testid="diffusion-hud-worktrees">
                  <UiIcon name="git-branch" size={10} />
                  <span>{L(`副本池 ${summary.isolatedWorkers}`, `Worktrees ${summary.isolatedWorkers}`)}</span>
                </span>
              )}
              {summary.reviewCount > 0 && (
                <span className="ux2-hud-pill is-warn" data-testid="diffusion-hud-reviews">
                  <UiIcon name="alert-circle" size={10} />
                  <span>{L(`${summary.reviewCount} 待验收`, `${summary.reviewCount} Review`)}</span>
                </span>
              )}
              {summary.activeTool && (
                <span className="ux2-hud-pill mono">{summary.activeTool}</span>
              )}
            </div>
            {onToggleOverlay && (
              <button
                type="button"
                className={`btn tiny${governanceOverlayOn ? " primary" : ""}`}
                data-testid="diffusion-hud-overlay-btn"
                onClick={onToggleOverlay}
              >
                <UiIcon name="layers" size={10} />
                <span>{L("辖区", "Scopes")}</span>
              </button>
            )}
            {onOpenMissionRoom && (
              <button
                type="button"
                className="btn tiny primary"
                data-testid="diffusion-hud-missions-btn"
                onClick={onOpenMissionRoom}
              >
                <UiIcon name="rocket" size={10} />
                <span>{L("作战室", "Mission Room")}</span>
              </button>
            )}
          </>
        )}
      </div>
    </Panel>
  );
}
