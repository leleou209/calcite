/**
 * HubPageShell — Zero-drift left-anchored hub header shell (U02 UI Kit).
 *
 * Enforces `.hub-page-head` geometry:
 * - left-anchored title/tabs, min-height 36px, stable vertical alignment
 * - consumes CSS tokens only; zero business-unit imports
 */
import type { ReactNode } from "react";

export interface HubPageShellProps {
  title: ReactNode;
  subtitle?: ReactNode;
  tabs?: ReactNode;
  actions?: ReactNode;
  className?: string;
  bodyClassName?: string;
  testId?: string;
  children: ReactNode;
}

export function HubPageShell({
  title,
  subtitle,
  tabs,
  actions,
  className,
  bodyClassName,
  testId,
  children,
}: HubPageShellProps) {
  return (
    <section
      className={className ? `hub-page-shell ${className}` : "hub-page-shell"}
      data-testid={testId ?? "hub-page-shell"}
    >
      <header className="hub-page-head" style={{ minHeight: 36 }}>
        <div className="hub-page-head-main">
          <div className="hub-page-title-group">
            <h1 className="hub-page-title">{title}</h1>
            {subtitle && <span className="hub-page-subtitle">{subtitle}</span>}
          </div>
          {tabs && <div className="hub-page-tabs">{tabs}</div>}
        </div>
        {actions && <div className="hub-page-actions">{actions}</div>}
      </header>
      <div className={bodyClassName ? `hub-page-body ${bodyClassName}` : "hub-page-body"}>
        {children}
      </div>
    </section>
  );
}
