import { useCallback } from "react";
import type { Governance } from "@calcite/contract";
import { CalciteSelect } from "../../../components/CalciteUi.tsx";
import {
  clearGovernanceFilter,
  formatMicros,
  isGovernanceFilterEmpty,
  orderStatusLabel,
  summarizeBalance,
  type GovernanceFilterState,
  type GovernanceViewState,
  type GovernanceWorkspaceProjection,
} from "../../../lib/governance-view.ts";
import { pickLocale, useLocale } from "../../../lib/i18n.ts";
import { ORDER_STATUS_IDS } from "./GovernancePanelHelpers.ts";

export interface OrdersOverviewTabProps {
  effectiveDomain: Governance.Domain | null;
  state: GovernanceViewState;
  workspace: GovernanceWorkspaceProjection | null;
  filter: GovernanceFilterState;
  selectedOrderId: string | null;
  onFilter: (next: GovernanceFilterState | ((previous: GovernanceFilterState) => GovernanceFilterState)) => void;
  onLocate: () => void;
  onNewTask: () => void;
  onSelectOrder: (orderId: string) => void;
}

export function OrdersOverviewTab({
  effectiveDomain,
  state,
  workspace,
  filter,
  selectedOrderId,
  onFilter,
  onLocate,
  onNewTask,
  onSelectOrder,
}: OrdersOverviewTabProps) {
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);
  return (
    <>
      <section className="gov-column" aria-label={L("治理域", "Governance domain")}>
        <div className="gov-column-head">
          <div className="gov-column-title">
            <span>{L("① 域", "1. Domain")}</span>
            <b>{effectiveDomain ? effectiveDomain.branchId : "—"}</b>
          </div>
        </div>
        <div className="gov-column-body">
          <div className="gov-kpi-row">
            <div className="gov-kpi">
              <span>{L("任务", "Tasks")}</span>
              <b>{workspace?.orders.length ?? 0}</b>
            </div>
            <div className="gov-kpi">
              <span>{L("待验收", "Awaiting review")}</span>
              <b>{workspace?.pendingReportCount ?? 0}</b>
            </div>
            <div className="gov-kpi">
              <span>{L("待决申请", "Pending requests")}</span>
              <b>{workspace?.pendingRequestCount ?? 0}</b>
            </div>
            {workspace?.hasBudgetLedger ? (
              <div className="gov-kpi">
                <span>{L("可用预算", "Available budget")}</span>
                <b>{formatMicros(workspace.totalAvailableMicros)}</b>
              </div>
            ) : null}
          </div>
          <div className="gov-filter">
            <div className="gov-search-row">
              <input
                className="gov-input"
                value={filter.text}
                placeholder={L("筛选或粘贴任务/申请 ID", "Filter or paste a task / request ID")}
                aria-label={L("筛选治理任务", "Filter governance tasks")}
                onChange={(event) =>
                  onFilter((previous) => ({ ...previous, text: event.target.value }))
                }
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    onLocate();
                  }
                }}
              />
              <button type="button" className="gov-action" onClick={onLocate} disabled={!state.view}>
                {L("定位", "Locate")}
              </button>
            </div>
            <div className="gov-filter-row">
              <CalciteSelect
                compact
                className="gov-filter-select"
                ariaLabel={L("按任务状态筛选", "Filter by task status")}
                value={filter.statuses[0] ?? ""}
                onValueChange={(value) =>
                  onFilter((previous) => ({
                    ...previous,
                    statuses: value ? [value as Governance.Order["status"]] : [],
                  }))
                }
                options={[
                  { value: "", label: L("全部状态", "All statuses") },
                  ...ORDER_STATUS_IDS.map((value) => ({
                    value,
                    label: orderStatusLabel(value, locale),
                  })),
                ]}
              />
              <label className="gov-check">
                <input
                  type="checkbox"
                  checked={filter.pendingOnly}
                  onChange={(event) =>
                    onFilter((previous) => ({ ...previous, pendingOnly: event.target.checked }))
                  }
                />
                {L("只看待验收", "Awaiting review only")}
              </label>
              <button
                type="button"
                className="gov-action"
                onClick={() => onFilter(clearGovernanceFilter())}
                disabled={isGovernanceFilterEmpty(filter)}
              >
                {L("清空筛选", "Clear Filters")}
              </button>
            </div>
          </div>
          <button
            type="button"
            className="gov-action primary"
            onClick={onNewTask}
            disabled={!effectiveDomain}
          >
            {L("+ 交付新任务", "+ New Delivery Task")}
          </button>
          <p className="gov-hint">
            {L(
              "域由当前产线与分支决定。切换画布后旧域响应会被丢弃；任务详情中的按钮只在服务端修订一致时可用。",
              "The domain is determined by the current pipeline and branch. Old-domain responses are dropped after switching canvases; action buttons are enabled only when the server revision matches.",
            )}
          </p>
        </div>
      </section>

      <section className="gov-column" aria-label={L("治理任务", "Governance tasks")}>
        <div className="gov-column-head">
          <div className="gov-column-title">
            <span>{L("② 任务", "2. Tasks")}</span>
            <b>{L(`${workspace?.orders.length ?? 0} 项`, `${workspace?.orders.length ?? 0} total`)}</b>
          </div>
        </div>
        <div className="gov-column-body">
          {!state.view ? (
            <div className="gov-empty">
              <b>{L("尚未加载治理视图", "Governance view not loaded")}</b>
              {effectiveDomain
                ? L("正在按域读取任务…", "Loading tasks for this domain…")
                : L("先在画布选择一条产线与分支。", "Select a pipeline and branch on the canvas first.")}
            </div>
          ) : workspace && workspace.orders.length === 0 ? (
            <div className="gov-empty">
              <b>{L("没有符合条件的任务", "No matching tasks")}</b>
              {L("清空筛选，或在域面板交付一个新任务。", "Clear filters, or create a new task in the Domain section.")}
            </div>
          ) : (
            <div className="gov-order-list">
              {workspace?.orders.map((card) => {
                const order = card.order;
                const cardBudget = summarizeBalance(card.balance);
                return (
                  <button
                    type="button"
                    key={order.id}
                    className={`gov-order-card${order.id === selectedOrderId ? " active" : ""}`}
                    onClick={() => onSelectOrder(order.id)}
                  >
                    <div className="gov-order-title">
                      <span className="gov-order-objective">{order.objective}</span>
                      <span className={`gov-chip status-${order.status}`}>{card.statusLabel}</span>
                    </div>
                    <div className="gov-order-meta">
                      {card.holdLabel ? <span className="gov-chip hold">{card.holdLabel}</span> : null}
                      <span className="gov-chip">{L(`尝试 ${order.attempt}`, `Attempt ${order.attempt}`)}</span>
                      <span className="gov-chip count">{L(`修订 ${order.revision}`, `Revision ${order.revision}`)}</span>
                      {card.goalTotal > 0 ? (
                        <span className="gov-chip">{L(`目标 ${card.goalDone}/${card.goalTotal}`, `Goals ${card.goalDone}/${card.goalTotal}`)}</span>
                      ) : null}
                      {card.pendingReport ? <span className="gov-chip pending">{L("待验收报告", "Report awaiting review")}</span> : null}
                      {card.pendingRequestCount > 0 ? (
                        <span className="gov-chip pending">
                          {L(`${card.pendingRequestCount} 份待决申请`, `${card.pendingRequestCount} pending request(s)`)}
                        </span>
                      ) : null}
                    </div>
                    <div className="gov-order-sub">{order.id}</div>
                    {cardBudget ? (
                      <div className="gov-order-budget">
                        <div className="gov-budget-bar">
                          <i
                            className={cardBudget.exhausted ? "danger" : cardBudget.utilization > 0.8 ? "warn" : ""}
                            style={{ width: `${Math.round(cardBudget.utilization * 100)}%` }}
                          />
                        </div>
                        <div className="gov-budget-caption">
                          <span>{L(`可用 ${cardBudget.availableUsd}`, `Available ${cardBudget.availableUsd}`)}</span>
                          <span>{L(`已用 ${cardBudget.spentUsd}`, `Spent ${cardBudget.spentUsd}`)}</span>
                        </div>
                      </div>
                    ) : null}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </section>
    </>
  );
}
