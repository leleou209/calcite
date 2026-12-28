/**
 * DrawerShell — Docked drawer wrapper with Escape-key dismissal handling (U02 UI Kit).
 */
import { useEffect, type CSSProperties, type ReactNode } from "react";
import { UiIcon } from "../../components/icons.tsx";

export interface DrawerShellProps {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  headerActions?: ReactNode;
  side?: "left" | "right" | "bottom";
  closeOnEscape?: boolean;
  closeLabel?: string;
  className?: string;
  style?: CSSProperties;
  testId?: string;
  children: ReactNode;
}

export function DrawerShell({
  open,
  onClose,
  title,
  headerActions,
  side = "right",
  closeOnEscape = true,
  closeLabel = "Close",
  className,
  style,
  testId,
  children,
}: DrawerShellProps) {
  useEffect(() => {
    if (!open || !closeOnEscape || typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, closeOnEscape, onClose]);

  if (!open) return null;

  return (
    <aside
      className={className ? `calcite-drawer-shell side-${side} ${className}` : `calcite-drawer-shell side-${side}`}
      data-side={side}
      data-testid={testId ?? "drawer-shell"}
      style={style}
    >
      {(title || headerActions) && (
        <header className="calcite-drawer-head">
          <div className="calcite-drawer-title">{title}</div>
          <div className="calcite-drawer-actions">
            {headerActions}
            <button
              type="button"
              className="calcite-drawer-close"
              aria-label={closeLabel}
              title={closeLabel}
              onClick={onClose}
            >
              <UiIcon name="close" size={14} />
            </button>
          </div>
        </header>
      )}
      <div className="calcite-drawer-body">{children}</div>
    </aside>
  );
}
