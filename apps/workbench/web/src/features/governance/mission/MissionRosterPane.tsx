import { useCallback } from "react";
import type { Governance } from "@calcite/contract";
import { UiIcon } from "../../../components/icons.tsx";
import { governanceBalances, orderStatusLabel, summarizeBalance } from "../../../lib/governance-view.ts";
import { pickLocale, useLocale } from "../../../lib/i18n.ts";
import type { LiveCommanderState } from "../../../store/server-truth.ts";
import {
  shortWorktreeLabel,
  type EphemeralWorkerView,
  type ExtendedGovernanceView,
  type MissionOrderUsageSummary,
  type MissionWorktreeLease,
} from "./mission-types.ts";

export interface MissionRosterPaneProps {
  view: ExtendedGovernanceView | null;
  roots: readonly Governance.Order[];
  childrenByParent: ReadonlyMap<string, Governance.Order[]>;
  activeRootId: string | null;
  selectedOrderId: string | null;
  ephemeralWorkers: readonly EphemeralWorkerView[];
  worktreeLeases: readonly MissionWorktreeLease[];
  liveCommanderStates?: Readonly<Record<string, LiveCommanderState>>;
  liveToolsByActor: Readonly<Record<string, string>>;
  mutating: boolean;
  usageForOrder: (orderId: string) => MissionOrderUsageSummary | null;
  onSelectRoot: (rootOrderId: string) => void;
  onSelectOrder: (orderId: string) => void;
  onControl: (order: Governance.Order, action: "pause" | "resume") => void;
  onLocateNode?: (nodeUid: string) => void;
  onMentionActor: (actorId: string) => void;
}

export function MissionRosterPane({
  view,
  roots,
  childrenByParent,
  activeRootId,
  selectedOrderId,
  ephemeralWorkers,
  worktreeLeases,
  liveCommanderStates,
  liveToolsByActor,
  mutating,
  usageForOrder,
  onSelectRoot,
  onSelectOrder,
  onControl,
  onLocateNode,
  onMentionActor,
}: MissionRosterPaneProps) {
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);

  const ephemeralStatusLabel = (status: EphemeralWorkerView["status"]): string => {
    switch (status) {
      case "working":
        return L("执行中", "Working");
      case "waiting":
        return L("等待中", "Waiting");
      case "done":
        return L("已完成", "Done");
      case "retired":
        return L("已回收", "Retired");
      default:
        return L("空闲", "Idle");
    }
  };

  const worktreeByWorkerOrStep = new Map<string, string>();
  for (const lease of worktreeLeases) {
    if (lease.stepId) worktreeByWorkerOrStep.set(`${lease.orderId}:${lease.stepId}`, lease.worktreePath);
  }

  const visibleRoots =
    roots.length > 1 && activeRootId
      ? roots.filter((r) => r.id === activeRootId)
      : roots;

  const renderOrderNode = (order: Governance.Order) => {
    const active = order.id === selectedOrderId;
    const paused = order.hold === "paused";
    const terminal = ["accepted", "cancelled", "superseded"].includes(order.status);
    const commanderUid = order.assignee.kind === "commander" ? order.assignee.nodeUid : null;
    const balSummary = summarizeBalance(
      governanceBalances(view as Governance.View | null).find((b) => b.orderId === order.id),
    );
    const usage = usageForOrder(order.id);
    const costLabel = balSummary
      ? balSummary.spentUsd
      : usage && usage.estimatedUsd > 0
        ? `$${usage.estimatedUsd.toFixed(3)}`
        : orderStatusLabel(order.status, locale);
    const children = childrenByParent.get(order.id) ?? [];

    return (
      <div key={order.id}>
        <div
          className={`mr-order-row${active ? " active" : ""}`}
          data-testid={`mission-order-item-${order.id}`}
          onClick={() => onSelectOrder(order.id)}
        >
          <div className="mr-order-row-top">
            <span className={`mr-dot status-${paused ? "paused" : order.status}`} />
            <button type="button" className="mr-order-row-title" onClick={() => onSelectOrder(order.id)}>
              {order.objective}
            </button>
          </div>
          <div className="mr-order-row-foot">
            <span className="mr-order-row-meta">
              {order.status === "awaiting_review" ? L("待验收 · ", "Review · ") : ""}
              {costLabel}
            </span>
            <div className="mr-order-row-actions">
              {!terminal ? (
                <button
                  type="button"
                  className="mr-icon-btn"
                  data-testid={paused ? `mission-resume-${order.id}` : `mission-pause-${order.id}`}
                  title={paused ? L("恢复任务", "Resume mission") : L("暂停任务", "Pause mission")}
                  aria-label={paused ? L("恢复任务", "Resume mission") : L("暂停任务", "Pause mission")}
                  disabled={mutating}
                  onClick={(e) => {
                    e.stopPropagation();
                    onControl(order, paused ? "resume" : "pause");
                  }}
                >
                  <UiIcon name={paused ? "play" : "pause"} size={11} />
                </button>
              ) : null}
              {commanderUid && onLocateNode ? (
                <button
                  type="button"
                  className="mr-icon-btn"
                  data-testid={`mission-locate-${order.id}`}
                  title={L("定位画布", "Locate on canvas")}
                  aria-label={L("定位画布", "Locate on canvas")}
                  onClick={(e) => {
                    e.stopPropagation();
                    onLocateNode(commanderUid);
                  }}
                >
                  <UiIcon name="crosshair" size={11} />
                </button>
              ) : null}
            </div>
          </div>
        </div>
        {children.length > 0 ? <div className="mr-tree-children">{children.map(renderOrderNode)}</div> : null}
      </div>
    );
  };

  return (
    <aside className="mr-pane" data-testid="mission-roster-pane" aria-label={L("任务树与成员花名册", "Orders & Roster")}>
      <header className="mr-pane-head">
        <span className="mr-pane-title">
          <UiIcon name="users" size={12} />
          <span>{L("任务与团队", "Orders & Team")}</span>
        </span>
        <span className="mr-chip mono">{view?.orders.length ?? 0}</span>
      </header>

      <div className="mr-pane-scroll">
        {roots.length > 1 ? (
          <div className="mr-root-switcher" data-testid="mission-root-switcher" role="tablist" aria-label={L("切换活跃主任务", "Switch active root mission")}>
            <div className="mr-section-label">
              <span>{L("并发主任务", "Active Missions")}</span>
              <span>{roots.length}</span>
            </div>
            <div className="mr-root-pills">
              {roots.map((root) => {
                const isSelected = root.id === activeRootId;
                return (
                  <button
                    key={root.id}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    className={`mr-root-pill${isSelected ? " active" : ""}`}
                    data-testid={`mission-root-tab-${root.id}`}
                    title={root.objective}
                    onClick={() => onSelectRoot(root.id)}
                  >
                    <span className={`mr-dot status-${root.hold === "paused" ? "paused" : root.status}`} />
                    <span className="mr-root-pill-text">{root.objective}</span>
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        <div className="mr-section-label">
          <span>{L("任务树", "Order Tree")}</span>
          <span>{view?.orders.length ?? 0}</span>
        </div>
        <div className="mr-tree-list">
          {visibleRoots.length === 0 ? (
            <div className="mr-empty">{L("尚无运行中的任务", "No missions yet")}</div>
          ) : (
            visibleRoots.map(renderOrderNode)
          )}
        </div>

        <div className="mr-section-label">
          <span>{L("成员花名册", "Live Roster")}</span>
          <span>{(view?.members.length ?? 0) + ephemeralWorkers.length}</span>
        </div>
        <div className="mr-roster-list">
          {(view?.members ?? []).map((member) => {
            const uid = member.key.nodeUid;
            const liveCmd = liveCommanderStates?.[uid];
            const activeTool = liveToolsByActor[uid] ?? liveCmd?.activeTool;
            return (
              <div key={member.memberRef || uid} className="mr-roster-item" data-testid={`mission-roster-member-${uid}`}>
                <span className={`mr-dot status-${activeTool || liveCmd?.status === "working" ? "working" : member.active ? "done" : "retired"}`} />
                <div className="mr-roster-main">
                  <span className="mr-roster-name">{uid}</span>
                  <span className="mr-roster-sub">
                    <span>{member.commanderId ? L("指挥官", "Commander") : L("成员", "Member")}</span>
                    {activeTool ? <span className="mr-chip tone-info">{activeTool}</span> : null}
                  </span>
                </div>
                <button
                  type="button"
                  className="mr-icon-btn"
                  title={`@${uid}`}
                  aria-label={`@${uid}`}
                  onClick={() => onMentionActor(uid)}
                >
                  <UiIcon name="message" size={11} />
                </button>
              </div>
            );
          })}

          {ephemeralWorkers.map((worker) => {
            const activeTool = liveToolsByActor[worker.workerId] ?? worker.currentTool;
            const wtPath =
              worker.worktreePath ??
              (worker.stepId ? worktreeByWorkerOrStep.get(`${worker.orderId}:${worker.stepId}`) : undefined);
            const wtLabel = shortWorktreeLabel(wtPath);
            return (
              <div
                key={worker.workerId}
                className="mr-roster-item is-ephemeral"
                data-testid={`mission-roster-ephemeral-${worker.workerId}`}
              >
                <span className={`mr-dot status-${worker.status}`} />
                <div className="mr-roster-main">
                  <span className="mr-roster-name">{worker.label}</span>
                  <span className="mr-roster-sub">
                    <span
                      className="mr-chip tone-warn"
                      data-testid={`mission-ephemeral-pill-${worker.workerId}`}
                    >
                      {L("临时", "Ephemeral")}
                    </span>
                    <span className="mr-chip">{ephemeralStatusLabel(worker.status)}</span>
                    {activeTool ? <span className="mr-chip tone-info">{activeTool}</span> : null}
                    {wtLabel ? (
                      <span
                        className="mr-chip mono tone-ok"
                        data-testid={`mission-ephemeral-worktree-${worker.workerId}`}
                        title={wtPath}
                      >
                        <UiIcon name="git-branch" size={9} />
                        <span>{wtLabel}</span>
                      </span>
                    ) : null}
                  </span>
                </div>
                <button
                  type="button"
                  className="mr-icon-btn"
                  title={`@${worker.workerId}`}
                  aria-label={`@${worker.workerId}`}
                  onClick={() => onMentionActor(worker.workerId)}
                >
                  <UiIcon name="message" size={11} />
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </aside>
  );
}
