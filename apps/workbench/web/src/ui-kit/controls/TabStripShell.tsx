/**
 * TabStripShell — Reusable tab strip primitive (U02 UI Kit · 01 §2.2 & Chapter 11).
 *
 * Supports:
 * - Middle-click close
 * - Keyboard ArrowLeft / ArrowRight / Home / End navigation
 * - Active state indicator + optional dirty dot + optional icon slot
 * - Optional trailing add-button slot and per-tab context menu callback
 */
import type { KeyboardEvent, MouseEvent, ReactNode } from "react";
import { UiIcon } from "../../components/icons.tsx";

export interface TabStripItem {
  id: string;
  label: string;
  title?: string;
  icon?: ReactNode;
  dirty?: boolean;
  closable?: boolean;
  badge?: string | number;
  testId?: string;
}

export interface TabStripShellProps {
  items: ReadonlyArray<TabStripItem>;
  activeId: string | null;
  onActivate: (id: string) => void;
  onClose?: (id: string) => void;
  onContextMenu?: (id: string, event: MouseEvent<HTMLDivElement>) => void;
  addSlot?: ReactNode;
  trailingSlot?: ReactNode;
  ariaLabel?: string;
  className?: string;
  testId?: string;
}

export function TabStripShell({
  items,
  activeId,
  onActivate,
  onClose,
  onContextMenu,
  addSlot,
  trailingSlot,
  ariaLabel = "Tabs",
  className,
  testId,
}: TabStripShellProps) {
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>, index: number) => {
    if (items.length === 0) return;
    if (event.key === "ArrowRight") {
      event.preventDefault();
      const next = items[(index + 1) % items.length];
      if (next) onActivate(next.id);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      const prev = items[(index - 1 + items.length) % items.length];
      if (prev) onActivate(prev.id);
    } else if (event.key === "Home") {
      event.preventDefault();
      const first = items[0];
      if (first) onActivate(first.id);
    } else if (event.key === "End") {
      event.preventDefault();
      const last = items[items.length - 1];
      if (last) onActivate(last.id);
    }
  };

  return (
    <div
      className={className ? `calcite-tab-strip ${className}` : "calcite-tab-strip"}
      role="tablist"
      aria-label={ariaLabel}
      data-testid={testId ?? "tab-strip-shell"}
    >
      <div className="calcite-tab-strip-scroll">
        {items.map((item, index) => {
          const active = item.id === activeId;
          const closable = item.closable !== false && Boolean(onClose);
          return (
            <div
              key={item.id}
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              title={item.title ?? item.label}
              data-testid={item.testId ?? `tab-strip-item-${item.id}`}
              data-active={active ? "true" : "false"}
              className={`calcite-tab-strip-item${active ? " active" : ""}${item.dirty ? " dirty" : ""}`}
              onClick={() => onActivate(item.id)}
              onKeyDown={(event) => handleKeyDown(event, index)}
              onAuxClick={(event) => {
                if (event.button === 1 && closable && onClose) {
                  event.preventDefault();
                  onClose(item.id);
                }
              }}
              onContextMenu={(event) => onContextMenu?.(item.id, event)}
            >
              {item.icon && <span className="calcite-tab-strip-icon" aria-hidden="true">{item.icon}</span>}
              <span className="calcite-tab-strip-label">{item.label}</span>
              {item.badge !== undefined && <span className="calcite-tab-strip-badge">{item.badge}</span>}
              {item.dirty && <i className="calcite-tab-strip-dirty" aria-label="Unsaved changes" />}
              {closable && onClose && (
                <button
                  type="button"
                  className="calcite-tab-strip-close"
                  aria-label={`Close ${item.label}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    onClose(item.id);
                  }}
                >
                  <UiIcon name="close" size={11} />
                </button>
              )}
            </div>
          );
        })}
        {addSlot && <div className="calcite-tab-strip-add">{addSlot}</div>}
      </div>
      {trailingSlot && <div className="calcite-tab-strip-trailing">{trailingSlot}</div>}
    </div>
  );
}
