import { useCallback } from "react";
import {
  governanceActionLabel,
  summarizeBalance,
  type GovernanceActionButton,
} from "../../../lib/governance-view.ts";
import { pickLocale, useLocale } from "../../../lib/i18n.ts";

export function BudgetBar({
  summary,
}: {
  summary: NonNullable<ReturnType<typeof summarizeBalance>>;
}) {
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);
  const percent = Math.round(summary.utilization * 100);
  return (
    <div>
      <div className="gov-budget-bar">
        <i
          className={summary.exhausted ? "danger" : summary.utilization > 0.8 ? "warn" : ""}
          style={{ width: `${percent}%` }}
        />
      </div>
      <div className="gov-budget-caption">
        <span>
          {L(
            `已用 ${summary.spentUsd} · 预留 ${summary.reservedUsd}`,
            `Spent ${summary.spentUsd} · Reserved ${summary.reservedUsd}`,
          )}
        </span>
        <span>
          {L(
            `可用 ${summary.availableUsd} / ${summary.authorizedUsd}`,
            `Available ${summary.availableUsd} / ${summary.authorizedUsd}`,
          )}
        </span>
      </div>
    </div>
  );
}

export function ActionButton({
  button,
  onClick,
}: {
  button: GovernanceActionButton;
  onClick: () => void;
}) {
  const [locale] = useLocale();
  return (
    <div className="gov-action-wrap">
      <button
        type="button"
        className={`gov-action${button.danger ? " danger" : ""}${button.locked ? " locked" : ""}`}
        disabled={!button.enabled}
        title={button.reason}
        onClick={onClick}
      >
        {governanceActionLabel(button.id, locale)}
        {button.locked ? "…" : ""}
      </button>
      {button.reason && !button.enabled ? (
        <div className="gov-action-reason">{button.reason}</div>
      ) : null}
    </div>
  );
}
