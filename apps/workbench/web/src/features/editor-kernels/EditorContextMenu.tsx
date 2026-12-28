/**
 * Unified Calcite Editor Context Menu (`EditorContextMenu`).
 *
 * Replaces raw third-party sharp-cornered English menus (Monaco, Tiptap, etc.) with
 * Calcite's native frosted rounded bilingual menu design (`.calcite-menu-content` / `.ctx-menu`),
 * viewport edge clamping, keyboard Escape / Arrow navigation, vector icons, and shortcut hints.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { createPortal } from "react-dom";
import { UiIcon, type UiIconName } from "../../components/icons.tsx";
import { CONTEXT_MENU_SCROLL_GRACE_MS, shouldIgnoreContextMenuScroll } from "../workbench-dock/dock-layout-helpers.ts";
export { CONTEXT_MENU_SCROLL_GRACE_MS, shouldIgnoreContextMenuScroll };

export type EditorContextMenuItem =
  | {
      kind: "separator";
      id: string;
    }
  | {
      kind?: "item";
      id: string;
      label: string;
      icon?: UiIconName;
      shortcut?: string;
      disabled?: boolean;
      accent?: boolean;
      danger?: boolean;
      onSelect: () => void;
    };

export interface EditorContextMenuProps {
  open: boolean;
  x: number;
  y: number;
  items: readonly EditorContextMenuItem[];
  onClose: () => void;
  testId?: string;
}

export function EditorContextMenu(props: EditorContextMenuProps): ReactElement | null {
  const { open, x, y, items, onClose, testId = "calcite-editor-context-menu" } = props;
  const menuRef = useRef<HTMLDivElement | null>(null);
  const openedAtRef = useRef<number>(0);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: x, top: y });
  const [focusIdx, setFocusIdx] = useState<number>(-1);

  const actionableIndices = items
    .map((it, idx) => (it.kind === "separator" || it.disabled ? -1 : idx))
    .filter((i) => i >= 0);

  useLayoutEffect(() => {
    if (!open) return;
    openedAtRef.current = Date.now();
    const el = menuRef.current;
    const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
    const vh = typeof window !== "undefined" ? window.innerHeight : 800;
    const mw = el?.offsetWidth || 230;
    const mh = el?.offsetHeight || 280;
    const left = Math.max(8, Math.min(x, vw - mw - 8));
    const top = Math.max(8, Math.min(y, vh - mh - 8));
    setPos({ left, top });
    setFocusIdx(-1);
  }, [open, x, y, items.length]);

  useEffect(() => {
    if (!open) return;
    if (openedAtRef.current === 0) openedAtRef.current = Date.now();
    const onPointerDown = (ev: MouseEvent) => {
      if (menuRef.current && menuRef.current.contains(ev.target as Node)) return;
      onClose();
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        onClose();
        return;
      }
      if (ev.key === "ArrowDown" && actionableIndices.length > 0) {
        ev.preventDefault();
        setFocusIdx((cur) => {
          const posInList = actionableIndices.indexOf(cur);
          return actionableIndices[(posInList + 1) % actionableIndices.length]!;
        });
        return;
      }
      if (ev.key === "ArrowUp" && actionableIndices.length > 0) {
        ev.preventDefault();
        setFocusIdx((cur) => {
          const posInList = actionableIndices.indexOf(cur);
          return actionableIndices[(posInList <= 0 ? actionableIndices.length : posInList) - 1]!;
        });
        return;
      }
      if (ev.key === "Enter" && focusIdx >= 0) {
        const target = items[focusIdx];
        if (target && target.kind !== "separator" && !target.disabled) {
          ev.preventDefault();
          onClose();
          target.onSelect();
        }
      }
    };
    const onBlur = () => onClose();
    const onScroll = (ev: Event) => {
      if (menuRef.current && ev.target instanceof Node && menuRef.current.contains(ev.target)) return;
      if (shouldIgnoreContextMenuScroll({ target: ev.target, openedAt: openedAtRef.current, now: Date.now() })) return;
      onClose();
    };
    window.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onBlur);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open, onClose, actionableIndices, focusIdx, items]);

  if (!open || typeof document === "undefined") return null;

  return (
    <>
      {createPortal(
        <div
          ref={menuRef}
          role="menu"
          className="calcite-menu-content ctx-menu calcite-editor-ctx-menu"
          data-testid={testId}
          style={{ left: pos.left, top: pos.top }}
          onContextMenu={(e) => e.preventDefault()}
        >
          {items.map((item, idx) => {
            if (item.kind === "separator") {
              return <div key={item.id} role="separator" className="calcite-menu-sep" />;
            }
            const highlighted = idx === focusIdx;
            return (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                disabled={item.disabled}
                data-highlighted={highlighted ? "" : undefined}
                data-disabled={item.disabled ? "" : undefined}
                data-testid={`editor-ctx-${item.id}`}
                className={`calcite-menu-item calcite-editor-ctx-item${item.accent ? " is-accent" : ""}${item.danger ? " danger" : ""}`}
                onMouseEnter={() => setFocusIdx(idx)}
                onClick={() => {
                  if (item.disabled) return;
                  onClose();
                  item.onSelect();
                }}
              >
                {item.icon && (
                  <span className="calcite-menu-icon">
                    <UiIcon name={item.icon} size={13} />
                  </span>
                )}
                <span className="calcite-editor-ctx-label">{item.label}</span>
                {item.shortcut && <span className="calcite-menu-hint mono">{item.shortcut}</span>}
              </button>
            );
          })}
        </div>,
        document.body,
      ) as unknown as ReactElement}
    </>
  );
}
