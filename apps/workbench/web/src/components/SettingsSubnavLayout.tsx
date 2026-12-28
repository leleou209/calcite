/**
 * 通用三栏设置内子导航布局（主区域 + 上下双副区域 + 右置侧边栏菜单）。
 *
 * 设计来源：设置界面推荐线框图：
 * - 左列（主内容区域）：承载核心列表与启停/删除操作；
 * - 中列（副区域 1 上 + 副区域 2 下）：承载围绕主内容的次生配置、标注排序、账号接入、代理分流或参数微调；
 * - 右列（侧边栏菜单）：固定锚定，将复杂能力拆分到多个子页面，避免单列无限堆叠；其他中心页亦可直接复用。
 */
import { useEffect, useRef, type ReactNode } from "react";
import { UiIcon, type UiIconName } from "./icons.tsx";
import "../styles/settings-subnav.css";

export interface SettingsSubnavItem<T extends string = string> {
  id: T;
  label: string;
  description?: string;
  icon: UiIconName;
  badge?: string | number;
}

export interface SettingsSubnavLayoutProps<T extends string = string> {
  navTitle: string;
  navAriaLabel: string;
  items: ReadonlyArray<SettingsSubnavItem<T>>;
  activeId: T;
  onSelect: (id: T) => void;
  main: ReactNode;
  subTop: ReactNode;
  subBottom: ReactNode;
  /** 副区域 1 放置位置：默认放中列上方（subcolumn）；特例页可放左列主区域下方（below-main），让副区域 2 独占中列。 */
  subTopPlacement?: "subcolumn" | "below-main";
  sidebarFooter?: ReactNode;
  testId?: string;
}

export function SettingsSubnavLayout<T extends string = string>(props: SettingsSubnavLayoutProps<T>) {
  const subTopBelowMain = props.subTopPlacement === "below-main";
  const sidebarRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const el = sidebarRef.current;
    if (!el || typeof window === "undefined") return;
    const scroller = el.closest(".app-main-content");
    const dock = document.querySelector<HTMLElement>('[data-testid="global-bottom-dock"]');
    const syncMaxHeight = (): void => {
      if (window.innerWidth <= 780) {
        el.style.removeProperty("--settings-subnav-max-h");
        return;
      }
      const sRect = el.getBoundingClientRect();
      const dockTop = dock ? dock.getBoundingClientRect().top : window.innerHeight - 28;
      const available = Math.max(180, Math.floor(dockTop - sRect.top - 12));
      el.style.setProperty("--settings-subnav-max-h", `${available}px`);
    };
    syncMaxHeight();
    const rafId = window.requestAnimationFrame(syncMaxHeight);
    window.addEventListener("resize", syncMaxHeight);
    scroller?.addEventListener("scroll", syncMaxHeight, { passive: true });
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(syncMaxHeight);
      if (scroller) ro.observe(scroller);
      if (dock) ro.observe(dock);
    }
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("resize", syncMaxHeight);
      scroller?.removeEventListener("scroll", syncMaxHeight);
      ro?.disconnect();
    };
  }, [props.items.length, props.activeId]);

  return (
    <div
      className="settings-subnav-shell"
      data-testid={props.testId ?? "settings-subnav-shell"}
      data-subtop-placement={subTopBelowMain ? "below-main" : "subcolumn"}
    >
      {/* 左列：主要内容区域（特例模式下副区域 1 放在主区域下方） */}
      <div
        className="settings-subnav-main"
        data-testid="settings-subnav-main"
      >
        {props.main}
        {subTopBelowMain && (
          <div
            className="settings-subnav-subtop"
            data-testid="settings-subnav-subtop"
          >
            {props.subTop}
          </div>
        )}
      </div>

      {/* 中列：默认上下双副区域；特例模式下由副区域 2 独占中列 */}
      <div
        className="settings-subnav-subcolumn"
        data-testid="settings-subnav-subcolumn"
      >
        {!subTopBelowMain && (
          <div
            className="settings-subnav-subtop"
            data-testid="settings-subnav-subtop"
          >
            {props.subTop}
          </div>
        )}
        <div
          className="settings-subnav-subbottom"
          data-testid="settings-subnav-subbottom"
        >
          {props.subBottom}
        </div>
      </div>

      {/* 右列：设置内侧边栏菜单 */}
      <nav
        ref={sidebarRef}
        className="paper-panel settings-subnav-sidebar"
        aria-label={props.navAriaLabel}
        data-testid="settings-subnav-sidebar"
        style={{
          padding: "12px 10px",
          display: "flex",
          flexDirection: "column",
          gap: 8,
        }}
      >
        <span className="eyebrow" style={{ margin: "0 4px 2px" }}>{props.navTitle}</span>
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }} role="tablist" aria-orientation="vertical">
          {props.items.map((item) => {
            const active = item.id === props.activeId;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                className="settings-subnav-item"
                data-testid={`settings-subnav-item-${item.id}`}
                onClick={() => props.onSelect(item.id)}
                style={{
                  width: "100%",
                  textAlign: "left",
                  display: "flex",
                  flexDirection: "column",
                  gap: 3,
                  padding: "9px 10px",
                  borderRadius: 9,
                  cursor: "pointer",
                  border: active
                    ? "1px solid var(--accent, var(--primary-bg))"
                    : "1px solid var(--border)",
                  background: active
                    ? "color-mix(in srgb, var(--accent, var(--primary-bg)) 15%, var(--surface-2))"
                    : "var(--surface-2)",
                  color: "var(--text-1)",
                  transition: "background 120ms ease, border-color 120ms ease",
                }}
              >
                <span style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 12, fontWeight: active ? 700 : 600 }}>
                  <UiIcon name={item.icon} size={13} />
                  <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {item.label}
                  </span>
                  {item.badge !== undefined && (
                    <span
                      className={`tag mono ${active ? "green" : ""}`}
                      style={{ fontSize: 8.5, padding: "1px 5px", flex: "none" }}
                    >
                      {item.badge}
                    </span>
                  )}
                </span>
                {item.description && (
                  <span className="hint" style={{ margin: 0, fontSize: 9, lineHeight: 1.4, paddingLeft: 20 }}>
                    {item.description}
                  </span>
                )}
              </button>
            );
          })}
        </div>
        {props.sidebarFooter && (
          <div style={{ borderTop: "1px dashed var(--line)", paddingTop: 8, marginTop: 2 }}>
            {props.sidebarFooter}
          </div>
        )}
      </nav>
    </div>
  );
}
