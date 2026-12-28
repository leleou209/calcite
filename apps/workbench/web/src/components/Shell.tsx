/**
 * Wave 5+ · 50px 单行极简顶栏（5 等级空间收口版）。
 *
 * 左侧：方解石晶体 Logo 按钮 + 轻量项目锚点；
 * 中部：浏览器 / VS Code 风格多标签页栏（复数产线画布 / 预制件工厂 / 工作台工具 / 版本与分支 / 设置原生共存）；
 * 右侧：快捷启动区 —— 怎么用 + 工作台工具（含桌面操控急停红点，点即开页签）+（Web 模式）连接状态 + AI 助手（含 AI 助手/治理滑块）。
 */
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import type { BuiltinComponentTab, InteractionState, Section } from "../store/interaction-store.ts";
import type { ServerTruthState } from "../store/server-truth.ts";
import { CalciteMark, IconBrowser, IconFolder, IconGear, IconHelp, IconPlus, IconSparkles, UiIcon } from "./icons.tsx";
import { CalciteMenu, type CalciteMenuItem } from "./CalciteUi.tsx";
import { connectionBannerFor } from "./wave3-ui-logic.ts";
import {
  isDesktopApp,
  subscribeWindowMaximized,
  windowClose,
  windowIsMaximized,
  windowMinimize,
  windowToggleMaximize,
} from "../lib/desktop-bridge.ts";
import { t, useLocale } from "../lib/i18n.ts";
import { useBuiltinComponentsPrefs } from "../lib/use-builtin-components-prefs.ts";
import { readAppCenterEnabledMap, subscribeAppCenterEnabled } from "../shell/workbench-kernel.ts";

export type RunTargetMode = "full" | "dirty_only" | "replay_from_node";

export interface ShellProps {
  server: ServerTruthState;
  interaction: Pick<InteractionState, "section" | "subpage">;
  mode: "live" | "demo";
  totalCost: number;
  assistantOpen?: boolean;
  /** App Center 开关：是否显示右侧 AI 助手入口。 */
  showAssistantDock?: boolean;
  /** G22：监督治理面板当前是否停靠在右侧。 */
  governanceOpen?: boolean;
  /** 右侧「上下文与提示词」配置台当前是否打开。 */
  assistantContextOpen?: boolean;
  /** SW-3：待处理治理条目数（待验收 + 待用户拍板请示），用于顶栏 AI 助手按钮上的极简提醒圆点。 */
  governancePendingCount?: number;
  running?: boolean;
  /** W6-6：当前项目工作区（顶栏永远展示真实本地目录）。 */
  project?: { name: string; path: string } | null;
  onOpenProject?: () => void;
  onOpenGuide?: () => void;
  onOpenEditor?: () => void;
  onSection: (section: Section) => void;
  onSubpage: (subpage: string) => void;
  onOpenConnect: () => void;
  onOpenNewGraph: () => void;
  onToggleAssistant?: () => void;
  /** 工作台工具专属整页入口（顶栏单一披露菜单触发）。 */
  onOpenBuiltinComponent?: (tab: BuiltinComponentTab) => void;
  onOpenBuiltinSettings?: () => void;
  /** 内嵌实时浏览器面板切换与状态（向后兼容）。 */
  onToggleBrowser?: () => void;
  browserBusy?: boolean;
  /** 内置工作区终端与共享协同数据表切换（向后兼容）。 */
  onToggleTerminal?: () => void;
  onToggleCollabTable?: () => void;
  onOpenEnvironmentMonitor?: () => void;
  /** 电脑控制（CUA）急停状态与触发/恢复回调。 */
  desktopControlEnabled?: boolean;
  desktopEmergencyStopped?: boolean;
  onDesktopEmergencyStop?: () => void;
  onDesktopResetStop?: () => void;
  /** W3-8：401 一键热重连（绝不强踢回 Demo）。 */
  onUpdateToken?: (token: string) => Promise<boolean>;
  /** W3-8：断线后的立即重试。 */
  onReconnect?: () => void;
  /** 左侧三段式书签栏当前是否展开 + 收放回调（供主菜单快捷键条目使用）。 */
  sidebarOpen?: boolean;
  onToggleSidebar?: () => void;
  /** 左上角方解石应用主菜单回调。 */
  onOpenSettings?: () => void;
  onOpenCommandPalette?: () => void;
  onOpenShortcuts?: () => void;
  /** 顶栏中区浏览器式多标签页槽位。 */
  tabBar?: ReactNode;
  children: ReactNode;
}

export function Shell(props: ShellProps) {
  const { server, interaction, mode } = props;
  const [locale] = useLocale();
  const [compPrefs] = useBuiltinComponentsPrefs();
  const [appEnabledMap, setAppEnabledMap] = useState<Record<string, boolean>>(() => readAppCenterEnabledMap());
  useEffect(() => subscribeAppCenterEnabled(() => setAppEnabledMap(readAppCenterEnabledMap())), []);
  const showAssistantDock = props.showAssistantDock ?? (appEnabledMap["builtin:assistant-brain"] !== false);
  const banner = connectionBannerFor(server.connectionHealth);
  const [tokenDraft, setTokenDraft] = useState("");
  const [reconnecting, setReconnecting] = useState(false);

  const isComponentsPage = interaction.section === "components";
  const governancePendingCount = props.governancePendingCount ?? server.governancePendingCount ?? 0;

  const openComponentTab = (tab: BuiltinComponentTab): void => {
    if (props.onOpenBuiltinComponent) {
      props.onOpenBuiltinComponent(tab);
      return;
    }
    if (tab === "editor") props.onOpenEditor?.();
    else if (tab === "browser") props.onToggleBrowser?.();
    else if (tab === "terminal") props.onToggleTerminal?.();
    else if (tab === "collab-table") props.onToggleCollabTable?.();
    else if (tab === "desktop") props.onOpenEnvironmentMonitor?.();
  };

  const appMenuItems: CalciteMenuItem[] = [
    {
      kind: "label",
      key: "app-menu-label",
      label: locale === "zh-CN" ? "方解石 · Calcite" : "Calcite Workbench",
    },
    {
      key: "app-switch-project",
      testId: "app-menu-project",
      label: locale === "zh-CN" ? "切换 / 管理项目…" : "Switch / Manage Project…",
      icon: <IconFolder size={13} />,
      onSelect: () => props.onOpenProject?.(),
    },
    {
      key: "app-new-graph",
      testId: "app-menu-new-graph",
      label: locale === "zh-CN" ? "新建产线…" : "New Pipeline…",
      icon: <IconPlus size={13} />,
      onSelect: () => props.onOpenNewGraph(),
    },
    {
      key: "app-command-palette",
      testId: "app-menu-command",
      label: locale === "zh-CN" ? "命令面板" : "Command Palette",
      hint: "Ctrl+K",
      icon: <UiIcon name="command" size={13} />,
      onSelect: () => props.onOpenCommandPalette?.(),
    },
    { kind: "separator", key: "app-sep-1" },
    {
      key: "app-settings",
      testId: "app-menu-settings",
      label: locale === "zh-CN" ? "工作台设置" : "Workbench Settings",
      hint: "Ctrl+,",
      icon: <IconGear size={13} />,
      onSelect: () => {
        if (props.onOpenSettings) props.onOpenSettings();
        else {
          props.onSection("settings");
          props.onSubpage("connection");
        }
      },
    },
    {
      key: "app-guide",
      testId: "app-menu-guide",
      label: locale === "zh-CN" ? "使用手册与结构速查" : "User Manual & Workbench Map",
      icon: <IconHelp size={13} />,
      onSelect: () => props.onOpenGuide?.(),
    },
    {
      key: "app-shortcuts",
      testId: "app-menu-shortcuts",
      label: locale === "zh-CN" ? "快捷键速查" : "Keyboard Shortcuts",
      hint: "?",
      icon: <UiIcon name="keyboard" size={13} />,
      onSelect: () => props.onOpenShortcuts?.(),
    },
    { kind: "separator", key: "app-sep-2" },
    {
      key: "app-toggle-sidebar",
      testId: "app-menu-toggle-sidebar",
      label: props.sidebarOpen
        ? (locale === "zh-CN" ? "收起左侧边栏" : "Collapse Left Sidebar")
        : (locale === "zh-CN" ? "展开左侧边栏" : "Expand Left Sidebar"),
      hint: "Ctrl+B",
      icon: <UiIcon name="panel-left" size={13} />,
      onSelect: () => props.onToggleSidebar?.(),
    },
  ];

  const builtinMenuItems: CalciteMenuItem[] = [
    {
      kind: "label",
      key: "builtin-label",
      label: locale === "zh-CN" ? "工作台工具" : "Workbench Tools",
    },
    ...(compPrefs.browser.enabled
      ? [
          {
            key: "browser",
            testId: "topbar-browser-btn",
            label: locale === "zh-CN" ? "浏览器" : "Browser",
            hint: props.browserBusy ? (locale === "zh-CN" ? "运行中" : "Active") : "WebView",
            icon: <IconBrowser size={13} />,
            onSelect: () => openComponentTab("browser"),
          } satisfies CalciteMenuItem,
        ]
      : []),
    ...(compPrefs.terminal.enabled
      ? [
          {
            key: "terminal",
            testId: "topbar-terminal-btn",
            label: locale === "zh-CN" ? "终端" : "Terminal",
            hint: "Ctrl+`",
            icon: <UiIcon name="terminal" size={13} />,
            onSelect: () => openComponentTab("terminal"),
          } satisfies CalciteMenuItem,
        ]
      : []),
    ...(compPrefs.collabTable.enabled
      ? [
          {
            key: "collab-table",
            testId: "topbar-collab-table-btn",
            label: locale === "zh-CN" ? "数据知识库" : "Data & Knowledge",
            hint: locale === "zh-CN" ? "总览 / 图书馆 / 表格" : "Overview / KB / Tables",
            icon: <UiIcon name="database" size={13} />,
            onSelect: () => openComponentTab("collab-table"),
          } satisfies CalciteMenuItem,
        ]
      : []),
    ...(appEnabledMap["builtin:app-specialists"] !== false
      ? [
          {
            key: "app-specialists",
            testId: "topbar-app-specialists-btn",
            label: locale === "zh-CN" ? "应用专员" : "App Specialists",
            hint: locale === "zh-CN" ? "专员 / 工单队列" : "Specialists / Tickets",
            icon: <UiIcon name="robot" size={13} />,
            onSelect: () => openComponentTab("app-specialists"),
          } satisfies CalciteMenuItem,
        ]
      : []),
    ...(appEnabledMap["builtin:desktop-control"] !== false
      ? [
          {
            key: "desktop",
            testId: "topbar-desktop-env-btn",
            label: locale === "zh-CN" ? "桌面操控" : "Desktop Control",
            hint: props.desktopEmergencyStopped
              ? (locale === "zh-CN" ? "已急停" : "Stopped")
              : props.desktopControlEnabled
                ? (locale === "zh-CN" ? "已启用" : "Armed")
                : undefined,
            icon: <UiIcon name="monitor" size={13} />,
            trailingAction:
              props.onDesktopEmergencyStop || props.onDesktopResetStop
                ? {
                    testId: "topbar-desktop-estop-btn",
                    dot: true,
                    stopped: Boolean(props.desktopEmergencyStopped),
                    label: props.desktopEmergencyStopped ? t("topbar.desktopResume", locale) : undefined,
                    title: props.desktopEmergencyStopped
                      ? t("topbar.desktopResumeTitle", locale)
                      : t("topbar.desktopEstopTitle", locale),
                    onClick: () => {
                      if (props.desktopEmergencyStopped) {
                        props.onDesktopResetStop?.();
                      } else {
                        props.onDesktopEmergencyStop?.();
                      }
                    },
                  }
                : undefined,
            onSelect: () => openComponentTab("desktop"),
          } satisfies CalciteMenuItem,
        ]
      : []),
    { kind: "separator", key: "builtin-sep" },
    {
      key: "builtin-settings",
      testId: "topbar-builtin-settings-btn",
      label: locale === "zh-CN" ? "管理工作台工具…" : "Manage Workbench Tools…",
      icon: <IconGear size={13} />,
      onSelect: () => {
        if (props.onOpenBuiltinSettings) {
          props.onOpenBuiltinSettings();
        } else {
          props.onSection("settings");
          props.onSubpage("connection");
        }
      },
    },
  ];

  const submitToken = async (): Promise<void> => {
    const token = tokenDraft.trim();
    if (!token || !props.onUpdateToken) return;
    setReconnecting(true);
    try {
      const ok = await props.onUpdateToken(token);
      if (ok) setTokenDraft("");
    } finally {
      setReconnecting(false);
    }
  };

  const desktop = isDesktopApp();
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (!desktop) return;
    let alive = true;
    void windowIsMaximized().then((value) => {
      if (alive) setMaximized(value);
    });
    const unsubscribe = subscribeWindowMaximized((next) => {
      if (alive) setMaximized(next);
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [desktop]);

  return (
    <div className={`app ${banner && !desktop ? "has-conn-banner" : ""}`}>
      <header className="topbar topbar-ide" data-testid="app-topbar">
        <div className="tb-left">
          <CalciteMenu
            align="start"
            testId="topbar-app-menu"
            items={appMenuItems}
            trigger={(
              <button
                type="button"
                className="topbar-brand-toggle"
                data-testid="topbar-app-menu-btn"
                aria-label={`${t("topbar.brandName", locale)} · ${locale === "zh-CN" ? "应用主菜单" : "App Menu"}`}
              >
                <CalciteMark size={20} />
                <span className="zcode-hover-tip align-start" role="tooltip" data-testid="app-menu-tip">
                  <span>{locale === "zh-CN" ? "方解石主菜单" : "Calcite Menu"}</span>
                </span>
              </button>
            )}
          />
        </div>

        <div className="tb-center tb-tabbar-zone" data-testid="topbar-nav">
          {props.tabBar}
        </div>

        <div className="tb-right">
          <button
            type="button"
            className="topbar-guide-btn"
            data-testid="topbar-guide-btn"
            title={t("topbar.guideTitle", locale)}
            onClick={props.onOpenGuide}
          >
            <span className="topbar-guide-mark" aria-hidden="true"><IconHelp size={14} /></span>
            <span className="topbar-guide-label">{t("topbar.guide", locale)}</span>
          </button>
          {/* 顶部工作台工具披露菜单：单一胶囊收口，不拼接当前工具名避免与激活页签重复 */}
          <div
            className="topbar-builtin-bar"
            data-testid="topbar-builtin-bar"
            style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
          >
            <CalciteMenu
              align="end"
              testId="topbar-builtin-menu"
              items={builtinMenuItems}
              trigger={(
                <button
                  type="button"
                  className={`topbar-browser-btn ${isComponentsPage ? "active" : ""} ${props.browserBusy ? "busy" : ""}`}
                  data-testid="topbar-builtin-menu-btn"
                  aria-current={isComponentsPage ? "page" : undefined}
                  title={
                    locale === "zh-CN"
                      ? "工作台工具（浏览器 / 终端 / 数据知识库 / 应用专员 / 桌面操控）"
                      : "Workbench Tools (Browser / Terminal / Data & Knowledge / App Specialists / Desktop Control)"
                  }
                >
                  <UiIcon name="layers" size={13} />
                  <span className="topbar-browser-label">
                    {locale === "zh-CN" ? "工具" : "Tools"}
                  </span>
                  {props.browserBusy && <i className="topbar-browser-busy-dot" aria-hidden="true" />}
                  {props.desktopEmergencyStopped && <i className="topbar-estop-indicator-dot" aria-hidden="true" />}
                  <UiIcon name="chevron-down" size={11} />
                </button>
              )}
            />
          </div>
          {!desktop && (
            <button type="button" className={`conn-btn ${mode}`} onClick={props.onOpenConnect} title={t("topbar.connectionSettings", locale)}>
              <i />
              {server.connection.connected ? t("topbar.connected", locale) : t("topbar.disconnected", locale)}
            </button>
          )}
          {props.totalCost > 0 && <span className="cost-readout mono">${props.totalCost.toFixed(3)}</span>}
          {showAssistantDock && (
            <button
              type="button"
              className={`btn-ai ${props.assistantOpen || props.governanceOpen || props.assistantContextOpen ? "active" : ""}`}
              data-testid="topbar-ai-btn"
              onClick={props.onToggleAssistant}
              title={t("topbar.assistantTitle", locale)}
            >
              <span aria-hidden="true"><IconSparkles size={14} /></span> <span className="ai-label">{t("topbar.assistant", locale)}</span>
              {governancePendingCount > 0 && (
                <span
                  className="topbar-gov-pending-dot"
                  data-testid="topbar-gov-pending-dot"
                  title={
                    locale === "zh-CN"
                      ? `${governancePendingCount} 项治理待处理`
                      : `${governancePendingCount} pending governance item${governancePendingCount === 1 ? "" : "s"}`
                  }
                  aria-label={
                    locale === "zh-CN"
                      ? `${governancePendingCount} 项治理待处理`
                      : `${governancePendingCount} pending governance item${governancePendingCount === 1 ? "" : "s"}`
                  }
                />
              )}
              <kbd className="kbd">Ctrl I</kbd>
            </button>
          )}
          {desktop && (
            <div
              className="desktop-win-controls"
              data-testid="desktop-window-controls"
              role="group"
              aria-label={t("topbar.windowControls", locale)}
            >
              <button
                type="button"
                className="desktop-win-btn"
                data-testid="win-btn-minimize"
                title={t("topbar.winMinimize", locale)}
                aria-label={t("topbar.winMinimize", locale)}
                onClick={() => void windowMinimize()}
              >
                <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                  <path d="M1 5.5h8" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
                </svg>
              </button>
              <button
                type="button"
                className="desktop-win-btn"
                data-testid="win-btn-maximize"
                title={maximized ? t("topbar.winRestore", locale) : t("topbar.winMaximize", locale)}
                aria-label={maximized ? t("topbar.winRestore", locale) : t("topbar.winMaximize", locale)}
                onClick={() => {
                  void windowToggleMaximize().then((next) => setMaximized(next));
                }}
              >
                {maximized ? (
                  <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                    <path d="M3 3V1.5h5.5V7H7" stroke="currentColor" strokeWidth="1.15" strokeLinejoin="round" />
                    <rect x="1.5" y="3" width="5.5" height="5.5" rx="0.8" stroke="currentColor" strokeWidth="1.15" />
                  </svg>
                ) : (
                  <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                    <rect x="1.5" y="1.5" width="7" height="7" rx="0.8" stroke="currentColor" strokeWidth="1.15" />
                  </svg>
                )}
              </button>
              <button
                type="button"
                className="desktop-win-btn close"
                data-testid="win-btn-close"
                title={t("topbar.winCloseToTray", locale)}
                aria-label={t("topbar.winClose", locale)}
                onClick={() => void windowClose()}
              >
                <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                  <path d="M1.8 1.8l6.4 6.4M8.2 1.8l-6.4 6.4" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
                </svg>
              </button>
            </div>
          )}
        </div>
      </header>

      {banner && !desktop && (
        <div className={`conn-health-banner ${banner.tone}`} role={banner.tone === "warn" ? "alert" : "status"}>
          <span className="conn-health-dot" aria-hidden="true" />
          <div className="conn-health-copy">
            <b>{banner.title}</b>
            <span>{banner.detail}</span>
          </div>
          {server.connectionHealth === "reconnecting" && (
            <button type="button" className="btn tiny" onClick={() => props.onReconnect?.()}>
              {t("topbar.retryNow", locale)}
            </button>
          )}
          {server.connectionHealth === "auth_failed" && (
            <div className="conn-health-token">
              <input
                type="password"
                value={tokenDraft}
                placeholder={t("topbar.tokenPlaceholder", locale)}
                aria-label={t("topbar.tokenAria", locale)}
                autoComplete="off"
                onChange={(event) => setTokenDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                    event.preventDefault();
                    void submitToken();
                  }
                }}
              />
              <button
                type="button"
                className="btn tiny primary"
                disabled={reconnecting || !tokenDraft.trim()}
                onClick={() => void submitToken()}
              >
                {reconnecting ? t("topbar.reconnecting", locale) : t("topbar.reconnectNow", locale)}
              </button>
            </div>
          )}
        </div>
      )}

      <main className="main">{props.children}</main>
    </div>
  );
}
