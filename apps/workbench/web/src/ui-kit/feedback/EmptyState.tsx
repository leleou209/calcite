/**
 * EmptyState — Unified five-state empty surface with optional CTA slot (U02 UI Kit).
 */
import type { ReactNode } from "react";
import { UiIcon, type UiIconName } from "../../components/icons.tsx";

export interface EmptyStateProps {
  icon?: UiIconName;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  compact?: boolean;
  className?: string;
  testId?: string;
}

export function EmptyState({
  icon = "inbox",
  title,
  description,
  action,
  compact = false,
  className,
  testId,
}: EmptyStateProps) {
  return (
    <div
      className={
        className
          ? `calcite-empty-state${compact ? " compact" : ""} ${className}`
          : `calcite-empty-state${compact ? " compact" : ""}`
      }
      data-testid={testId ?? "empty-state"}
    >
      <span className="calcite-empty-state-icon" aria-hidden="true">
        <UiIcon name={icon} size={compact ? 18 : 24} />
      </span>
      <div className="calcite-empty-state-title">{title}</div>
      {description && <p className="calcite-empty-state-desc">{description}</p>}
      {action && <div className="calcite-empty-state-action">{action}</div>}
    </div>
  );
}
