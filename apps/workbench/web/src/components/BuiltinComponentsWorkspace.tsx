/**
 * 设置 →「工作台工具」三栏管理中心（薄壳编排器）。
 * 面板内容已模块化至 `features/environment/`，保留 100% 原有导出与静态门禁契约。
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type { DaemonTransport } from "../api/transport.ts";
import type { InteractionStore } from "../store/interaction-store.ts";
import type { DesktopControlSettings, DesktopControlStatus } from "../types.ts";
import { CalciteSelect } from "./CalciteUi.tsx";
import { useConfirmDialog } from "./ConfirmAction.tsx";
import { UiIcon } from "./icons.tsx";
import { SettingsSubnavLayout, type SettingsSubnavItem } from "./SettingsSubnavLayout.tsx";
import { CALCITE_MCP_CHANGED_EVENT } from "./ToolsMcpMenu.tsx";
import { getDesktopBridge, isDesktopApp } from "../lib/desktop-bridge.ts";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import {
  FUTURE_EXTENSION_SLOTS,
  resolveBrowserPartition,
  type BrowserCookiePolicy,
  type BrowserSearchEngineId,
  type BuiltinComponentSubpage,
  type DesktopExecutionVisibility,
  type DesktopMultiInstanceIsolation,
  type ExcalidrawLibraryItem,
} from "../lib/builtin-components-prefs.ts";
import { useBuiltinComponentsPrefs } from "../lib/use-builtin-components-prefs.ts";
import { BROWSER_SEARCH_ENGINES, isValidCustomSearchTemplate } from "../lib/browser-state-store.ts";
import { useBrowserBookmarks, useBrowserHistory } from "../lib/use-browser-state.ts";
import {
  ExcalidrawMainContent,
  ExcalidrawSubBottomPanel,
  ExcalidrawSubTopPanel,
} from "../features/environment/ExcalidrawSettingsPanels.tsx";
import {
  EditorMainContent,
  EditorSubBottomPanel,
  EditorSubTopPanel,
  ExtensionsMainContent,
  ExtensionsSubBottomPanel,
  ExtensionsSubTopPanel,
} from "../features/environment/EditorAndExtensionsPanels.tsx";
import {
  CollabTableSettingsSlots,
  TerminalSettingsSlots,
} from "../features/environment/TerminalAndCollabPanels.tsx";
import {
  BrowserMainContent,
  DesktopMainContent,
} from "../features/environment/DesktopSettingsSubpanels.tsx";

export interface BuiltinComponentsWorkspaceProps {
  transport: DaemonTransport;
  interactionStore: InteractionStore;
  onNavigateSettingsTab?: (tab: "models" | "tools" | "components" | "network" | "environment" | "appearance" | "habits") => void;
}

const DEFAULT_DAEMON_DESKTOP: DesktopControlSettings = {
  enabled: false,
  defaultWindowScope: "",
  defaultMaxSteps: 30,
  captureEveryStep: true,
  killSwitchHint: "Ctrl+Shift+Alt+X",
};

interface ToolsListDesktopSlice {
  desktopControl?: DesktopControlSettings;
}

export function BuiltinComponentsWorkspace(props: BuiltinComponentsWorkspaceProps) {
  const { transport, interactionStore, onNavigateSettingsTab } = props;
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);
  const confirmDialog = useConfirmDialog();
  const desktop = isDesktopApp();
  const [browserBookmarks] = useBrowserBookmarks();
  const [browserHistory, updateBrowserHistory] = useBrowserHistory();

  const [prefs, updatePrefs] = useBuiltinComponentsPrefs();
  const [clearingCookies, setClearingCookies] = useState(false);

  const [desktopDraft, setDesktopDraft] = useState<DesktopControlSettings>(DEFAULT_DAEMON_DESKTOP);
  const [desktopStatus, setDesktopStatus] = useState<DesktopControlStatus | null>(null);
  const [desktopBusy, setDesktopBusy] = useState(false);

  const [newLibName, setNewLibName] = useState("");
  const [newLibLocation, setNewLibLocation] = useState("");

  const loadDesktopState = useCallback(async (): Promise<void> => {
    try {
      const [toolsRes, stRes] = await Promise.all([
        transport.rpc<ToolsListDesktopSlice>("tools.list", {}).catch(() => null),
        transport.rpc<DesktopControlStatus>("desktop.status", {}).catch(() => null),
      ]);
      if (toolsRes?.desktopControl) {
        setDesktopDraft({ ...DEFAULT_DAEMON_DESKTOP, ...toolsRes.desktopControl });
      }
      if (stRes && typeof stRes === "object") {
        setDesktopStatus(stRes);
      }
    } catch (err) {
      console.debug("[BuiltinComponentsWorkspace] desktop status unavailable:", err);
    }
  }, [transport]);

  useEffect(() => {
    void loadDesktopState();
    const onChanged = (): void => { void loadDesktopState(); };
    window.addEventListener("calcite:desktop-status-changed", onChanged);
    window.addEventListener(CALCITE_MCP_CHANGED_EVENT, onChanged);
    return () => {
      window.removeEventListener("calcite:desktop-status-changed", onChanged);
      window.removeEventListener(CALCITE_MCP_CHANGED_EVENT, onChanged);
    };
  }, [loadDesktopState]);

  const saveDesktopGuardrails = useCallback(
    async (patch: Partial<DesktopControlSettings>, toastText?: string): Promise<void> => {
      setDesktopBusy(true);
      try {
        const updated = await transport.rpc<DesktopControlSettings>("tools.update_desktop_settings", patch);
        const merged: DesktopControlSettings = {
          ...DEFAULT_DAEMON_DESKTOP,
          ...desktopDraft,
          ...patch,
          ...(updated && typeof updated === "object" ? updated : {}),
        };
        setDesktopDraft(merged);
        window.dispatchEvent(new CustomEvent("calcite:desktop-status-changed", { detail: { enabled: merged.enabled } }));
        window.dispatchEvent(new CustomEvent(CALCITE_MCP_CHANGED_EVENT));
        void loadDesktopState();
        if (toastText) interactionStore.notify(toastText, "success");
      } catch (err) {
        interactionStore.notify(
          L(`保存桌面操控设置失败：${(err as Error).message}`, `Failed to save desktop settings: ${(err as Error).message}`),
          "error",
        );
      } finally {
        setDesktopBusy(false);
      }
    },
    [transport, desktopDraft, loadDesktopState, interactionStore, L],
  );

  const triggerDesktopEstop = useCallback(async (): Promise<void> => {
    setDesktopBusy(true);
    try {
      await Promise.allSettled([
        transport.rpc<DesktopControlStatus>("desktop.emergency_stop", {
          reason: L("用户在工作台工具管理触发立即急停", "Manual emergency stop triggered from Workbench Tools"),
        }),
        window.calciteDesktop?.desktopEmergencyStop?.("builtin-components") ?? Promise.resolve(true),
      ]);
      setDesktopStatus((prev) => ({
        platform: prev?.platform ?? "",
        supported: prev?.supported ?? true,
        enabled: prev?.enabled ?? desktopDraft.enabled,
        killSwitchHint: prev?.killSwitchHint ?? desktopDraft.killSwitchHint ?? "Ctrl+Shift+Alt+X",
        ...(prev ?? {}),
        emergencyStopped: true,
      }));
      window.dispatchEvent(new CustomEvent("calcite:desktop-status-changed", { detail: { emergencyStopped: true } }));
      window.dispatchEvent(new CustomEvent(CALCITE_MCP_CHANGED_EVENT));
      interactionStore.notify(L("已触发桌面操控立即急停，所有桌面自动化调用已熔断", "Desktop control emergency stop activated"), "warn");
    } catch (err) {
      interactionStore.notify(L(`触发急停失败：${(err as Error).message}`, `Emergency stop failed: ${(err as Error).message}`), "error");
    } finally {
      setDesktopBusy(false);
    }
  }, [transport, desktopDraft.enabled, desktopDraft.killSwitchHint, interactionStore, L]);

  const resetDesktopEstop = useCallback(async (): Promise<void> => {
    setDesktopBusy(true);
    try {
      await transport.rpc<DesktopControlStatus>("desktop.reset_stop", {});
      setDesktopStatus((prev) => ({
        platform: prev?.platform ?? "",
        supported: prev?.supported ?? true,
        enabled: prev?.enabled ?? desktopDraft.enabled,
        killSwitchHint: prev?.killSwitchHint ?? desktopDraft.killSwitchHint ?? "Ctrl+Shift+Alt+X",
        ...(prev ?? {}),
        emergencyStopped: false,
      }));
      window.dispatchEvent(new CustomEvent("calcite:desktop-status-changed", { detail: { emergencyStopped: false } }));
      window.dispatchEvent(new CustomEvent(CALCITE_MCP_CHANGED_EVENT));
      interactionStore.notify(L("已解除桌面操控急停状态", "Desktop control resumed"), "success");
    } catch (err) {
      interactionStore.notify(L(`解除急停失败：${(err as Error).message}`, `Resume failed: ${(err as Error).message}`), "error");
    } finally {
      setDesktopBusy(false);
    }
  }, [transport, desktopDraft.enabled, desktopDraft.killSwitchHint, interactionStore, L]);

  const activePartition = useMemo(() => resolveBrowserPartition(prefs.browser), [prefs.browser]);

  const handleClearBrowserCookies = useCallback((): void => {
    confirmDialog.ask({
      title: L("清除内置浏览器 Cookies 与站点数据？", "Clear Built-in Browser Cookies & Site Data?"),
      message: L(
        "将清空内置浏览器所有持久化和会话分区的 Cookies、本地存储与缓存，已登录网页需要重新登录。",
        "Clears all persistent and session cookies, site storage, and cache for the built-in browser. Logged-in sites will require signing in again.",
      ),
      confirmLabel: L("立即清除", "Clear Now"),
      tone: "danger",
      onConfirm: async () => {
        setClearingCookies(true);
        try {
          const bridge = getDesktopBridge();
          if (bridge?.clearBrowserSessionData) await bridge.clearBrowserSessionData(activePartition);
          updatePrefs((prev) => ({
            ...prev,
            browser: { ...prev.browser, sessionResetNonce: prev.browser.sessionResetNonce + 1 },
          }));
          interactionStore.notify(L("已清除内置浏览器 Cookies 与站点数据并重置会话分区", "Built-in browser cookies cleared and session reset"), "success");
        } catch (err) {
          interactionStore.notify(L(`清除失败：${(err as Error).message}`, `Clear failed: ${(err as Error).message}`), "error");
        } finally {
          setClearingCookies(false);
        }
      },
    });
  }, [confirmDialog, activePartition, updatePrefs, interactionStore, L]);

  const handlePickLibraryFile = useCallback(async (): Promise<void> => {
    const bridge = getDesktopBridge();
    if (!bridge) {
      interactionStore.notify(L("网页预览模式下请直接粘贴本地路径或素材库 URL", "In Web mode, paste a local path or library URL directly"), "info");
      return;
    }
    try {
      const picked = await bridge.pickFiles({
        title: L("选择 Excalidraw 素材库文件 (.excalidrawlib)", "Select Excalidraw Library (.excalidrawlib)"),
        filters: [{ name: "Excalidraw Library", extensions: ["excalidrawlib", "json"] }],
      });
      const first = picked?.[0];
      if (first) {
        setNewLibLocation(first);
        if (!newLibName.trim()) setNewLibName(first.split(/[\\/]/).pop()?.replace(/\.excalidrawlib$/i, "") ?? "Custom Library");
      }
    } catch (err) {
      console.debug("[BuiltinComponentsWorkspace] library file pick cancelled:", err);
    }
  }, [interactionStore, L, newLibName]);

  const handleAddExcalidrawLibrary = useCallback((): void => {
    const loc = newLibLocation.trim();
    if (!loc) {
      interactionStore.notify(L("请填写素材库路径或 URL", "Enter a library file path or URL"), "warn");
      return;
    }
    const derivedName = newLibName.trim() || loc.split(/[\\/]/).pop()?.replace(/\.excalidrawlib$/i, "") || "Custom Library";
    const newItem: ExcalidrawLibraryItem = {
      id: `lib_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      name: derivedName,
      source: /^https?:\/\//i.test(loc) ? "url" : "local",
      location: loc,
      enabled: true,
    };
    updatePrefs((prev) => ({ ...prev, excalidraw: { ...prev.excalidraw, libraries: [...prev.excalidraw.libraries, newItem] } }));
    setNewLibName("");
    setNewLibLocation("");
    interactionStore.notify(L(`已添加素材库「${derivedName}」`, `Added library "${derivedName}"`), "success");
  }, [newLibLocation, newLibName, updatePrefs, interactionStore, L]);

  const enabledCoreCount =
    Number(prefs.browser.enabled) +
    Number(desktopDraft.enabled) +
    Number(prefs.terminal.enabled) +
    Number(prefs.collabTable.enabled) +
    Number(prefs.excalidraw.enabled) +
    Number(prefs.editor.enabled);

  const activeSubpage: BuiltinComponentSubpage = prefs.activeSubpage;
  const setActiveSubpage = (sub: BuiltinComponentSubpage): void => {
    updatePrefs((prev) => ({ ...prev, activeSubpage: sub }));
  };

  const navItems: ReadonlyArray<SettingsSubnavItem<BuiltinComponentSubpage>> = useMemo(
    () => [
      { id: "browser", label: L("浏览器", "Browser"), description: L("全局 Cookies、代理跟随与会话重置", "Global cookies, proxy & session reset"), icon: "browser", badge: prefs.browser.enabled ? L("已启用", "ON") : L("停用", "OFF") },
      { id: "desktop", label: L("桌面操控", "Desktop Control"), description: L("窗口显隐模式、安全护栏与多实例测试", "Visibility mode, guardrails & multi-instance"), icon: "monitor", badge: desktopDraft.enabled ? (desktopStatus?.emergencyStopped ? L("急停", "STOP") : L("已启用", "ON")) : L("停用", "OFF") },
      { id: "terminal", label: L("终端", "Terminal"), description: L("多标签 Shell、底部抽屉/全屏与终端节点", "Multi-tab shell, drawer/fullscreen & node"), icon: "terminal", badge: prefs.terminal.enabled ? L("已启用", "ON") : L("停用", "OFF") },
      { id: "collab-table", label: L("数据知识库", "Data & Knowledge"), description: L("无 SQL 结构化工作板与 CSV/JSONL 互通", "No-SQL collaborative board & CSV/JSONL"), icon: "database", badge: prefs.collabTable.enabled ? L("已启用", "ON") : L("停用", "OFF") },
      { id: "excalidraw", label: L("EL 画布", "EL Canvas"), description: L("画板仓库、素材库与导出清晰度", "Board repo, libraries & export settings"), icon: "pen-tool", badge: prefs.excalidraw.enabled ? L("已启用", "ON") : L("停用", "OFF") },
      { id: "editor", label: L("编辑器", "Editor"), description: L("子功能块开关、代码排版与补全", "Sub-modules, formatting & autocomplete"), icon: "code", badge: prefs.editor.enabled ? L("已启用", "ON") : L("停用", "OFF") },
      { id: "extensions", label: L("扩展预留", "Future Extensions"), description: L("协同批注板、PDF 批注与媒体剪辑规划", "Review board, PDF & media timeline"), icon: "package", badge: FUTURE_EXTENSION_SLOTS.length },
    ],
    [L, prefs.browser.enabled, desktopDraft.enabled, desktopStatus?.emergencyStopped, prefs.terminal.enabled, prefs.collabTable.enabled, prefs.excalidraw.enabled, prefs.editor.enabled],
  );

  const cookiePolicySelect = (
    <div className="field">
      <label>{L("全局 Cookies 与站点存储策略", "Global Cookies & Site Storage Policy")}</label>
      <CalciteSelect
        testId="comp-browser-cookie-policy"
        value={prefs.browser.cookiePolicy}
        disabled={!prefs.browser.enabled}
        ariaLabel={L("选择全局 Cookies 策略", "Select global cookie policy")}
        onValueChange={(val) => {
          const policy = val as BrowserCookiePolicy;
          updatePrefs((prev) => ({ ...prev, browser: { ...prev.browser, cookiePolicy: policy } }));
          interactionStore.notify(L("已更新内置浏览器 Cookies 策略", "Updated browser cookie policy"), "success");
        }}
        options={[
          { value: "persistent", label: L("持久化保留（默认 · 跨重启保留站点登录态与 Cookies）", "Persistent (Default · Retain logins across restarts)") },
          { value: "session", label: L("仅本次会话内存保留（退出软件自动清空 Cookies）", "Session Memory Only (Cleared on app exit)") },
          { value: "incognito", label: L("无痕隔离模式（不向磁盘写入 Cookies 与站点缓存）", "Incognito Isolated (No disk persistence)") },
        ]}
      />
      <span className="hint">
        {prefs.browser.cookiePolicy === "persistent"
          ? L("适合日常在内置浏览器登录工作后台或 AI 门户，重启方解石后无需重复扫码。", "Best for staying logged into work portals across restarts.")
          : prefs.browser.cookiePolicy === "session"
            ? L("适合单次任务采集或测试账号：运行期间可复用登录态，关闭软件即全部销毁。", "Keeps logins in memory for this session only; wiped automatically on exit.")
            : L("每次都会进入干净的无痕分区，不残留任何历史 Cookies 与站点数据。", "Always runs inside an ephemeral partition without persisting cookies or cache.")}
      </span>
    </div>
  );

  const browserMain = (
    <section className="paper-panel" data-testid="comp-panel-browser-main" style={{ display: "grid", gap: 14 }}>
      <BrowserMainContent
        L={L}
        prefs={prefs}
        updatePrefs={updatePrefs}
        clearingCookies={clearingCookies}
        handleClearBrowserCookies={handleClearBrowserCookies}
        onNotify={(msg, tone) => interactionStore.notify(msg, tone)}
        cookiePolicySelect={cookiePolicySelect}
      />
    </section>
  );

  const browserSubTop = (
    <section className="paper-panel" data-testid="comp-panel-browser-subtop" style={{ display: "grid", gap: 12 }}>
      <span className="eyebrow" style={{ margin: 0 }}>{L("网络代理、后台执行与起始页", "Proxy, Background Run & Home URL")}</span>
      <label className="check-row" style={{ alignItems: "flex-start" }}>
        <input
          type="checkbox"
          data-testid="comp-browser-bg-run"
          disabled={!prefs.browser.enabled}
          checked={prefs.browser.allowBackgroundRun}
          onChange={(e) => updatePrefs((prev) => ({ ...prev, browser: { ...prev.browser, allowBackgroundRun: e.target.checked } }))}
        />
        <span>
          <strong>{L("允许网页任务在后台隐藏/折叠态运行", "Allow hidden/collapsed background web tasks")}</strong>
          <div className="hint" style={{ marginTop: 2 }}>
            {L("AI 浏览网页抓数或截图时，无需强制弹出侧栏遮挡主画布。", "Lets agents run browser snapshots without forcing the browser dock open.")}
          </div>
        </span>
      </label>

      <label className="check-row" style={{ alignItems: "flex-start" }}>
        <input
          type="checkbox"
          data-testid="comp-browser-follow-proxy"
          disabled={!prefs.browser.enabled}
          checked={prefs.browser.followSystemProxy}
          onChange={(e) => updatePrefs((prev) => ({ ...prev, browser: { ...prev.browser, followSystemProxy: e.target.checked } }))}
        />
        <span>
          <strong>{L("跟随全局网络代理与系统分流设置", "Follow global system proxy & smart routing")}</strong>
          <div className="hint" style={{ marginTop: 2 }}>
            {L("由「设置 → 网络代理」统一控制内置浏览器的独立分区代理。", "Managed under Settings -> Network Proxy for the isolated browser partition.")}
          </div>
          {onNavigateSettingsTab && (
            <button
              type="button"
              className="btn tiny"
              data-testid="comp-browser-open-network-settings"
              style={{ marginTop: 4 }}
              onClick={() => onNavigateSettingsTab("network")}
            >
              <UiIcon name="network" size={10} /> {L("前往网络代理设置", "Open Network Proxy Settings")}
            </button>
          )}
        </span>
      </label>

      <div className="field">
        <label>{L("默认搜索引擎", "Default Search Engine")}</label>
        <CalciteSelect
          testId="comp-browser-search-engine"
          disabled={!prefs.browser.enabled}
          value={prefs.browser.searchEngineId}
          ariaLabel={L("选择默认搜索引擎", "Select default search engine")}
          onValueChange={(val) => updatePrefs((prev) => ({ ...prev, browser: { ...prev.browser, searchEngineId: val as BrowserSearchEngineId } }))}
          options={BROWSER_SEARCH_ENGINES.map((engine) => ({
            value: engine.id,
            label: engine.id === "custom" ? L("自定义搜索引擎（使用 %s 占位符）", "Custom Search Engine (%s placeholder)") : locale === "en-US" ? engine.nameEn : engine.nameZh,
          }))}
        />
        <span className="hint">
          {L("在地址栏或新标签页输入关键词时自动调用所选搜索引擎，也可在浏览器地址栏左侧快速切换。", "Used when searching keywords from the Omnibox or New Tab Page.")}
        </span>
      </div>

      {prefs.browser.searchEngineId === "custom" && (
        <div className="field">
          <label>{L("自定义搜索 URL 模板", "Custom Search URL Template")}</label>
          <input
            type="text"
            data-testid="comp-browser-custom-engine-url"
            disabled={!prefs.browser.enabled}
            value={prefs.browser.customSearchUrlTemplate}
            placeholder="https://www.google.com/search?q=%s"
            onChange={(e) => updatePrefs((prev) => ({ ...prev, browser: { ...prev.browser, customSearchUrlTemplate: e.target.value } }))}
          />
          <span className="hint">
            {prefs.browser.customSearchUrlTemplate && !isValidCustomSearchTemplate(prefs.browser.customSearchUrlTemplate)
              ? L("模板需以 http:// 或 https:// 开头并包含 %s 占位符，未通过校验时将回退至 Bing。", "Must start with http(s):// and include %s; falls back to Bing if invalid.")
              : L("使用 %s 代表搜索关键词，例如 https://www.bing.com/search?q=%s。", "Use %s as the query placeholder, e.g. https://www.bing.com/search?q=%s.")}
          </span>
        </div>
      )}

      <label className="check-row" style={{ alignItems: "flex-start" }}>
        <input
          type="checkbox"
          data-testid="comp-browser-show-bookmarks-bar"
          disabled={!prefs.browser.enabled}
          checked={prefs.browser.showBookmarksBar}
          onChange={(e) => updatePrefs((prev) => ({ ...prev, browser: { ...prev.browser, showBookmarksBar: e.target.checked } }))}
        />
        <span>
          <strong>{L("浏览网页时显示紧凑书签栏", "Show compact bookmarks bar while browsing")}</strong>
          <div className="hint" style={{ marginTop: 2 }}>
            {L("当全局网页收藏夹非空时，在地址栏下方展示一行快捷书签栏。", "Displays a compact quick bookmarks bar under the address bar when bookmarks exist.")}
          </div>
        </span>
      </label>

      <div className="field">
        <label>{L("默认起始页 URL", "Default Home URL")}</label>
        <input
          type="text"
          data-testid="comp-browser-home-url"
          disabled={!prefs.browser.enabled}
          value={prefs.browser.defaultHomeUrl}
          placeholder="about:blank"
          onChange={(e) => updatePrefs((prev) => ({ ...prev, browser: { ...prev.browser, defaultHomeUrl: e.target.value } }))}
        />
        <span className="hint">
          {L("留空或设为 about:blank 时，将展示内置新标签起始页（搜索框 + 全局收藏夹 + 最近访问）。", "Leave blank or set about:blank to open the built-in New Tab Page.")}
        </span>
      </div>
    </section>
  );

  const browserSubBottom = (
    <section className="paper-panel" data-testid="comp-panel-browser-subbottom" style={{ display: "grid", gap: 8 }}>
      <span className="eyebrow" style={{ margin: 0 }}>{L("当前会话分区诊断", "Active Session Partition")}</span>
      <div style={{ display: "grid", gap: 6, fontSize: 12 }}>
        <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
          <span className="subtle">{L("运行宿主", "Host Runtime")}</span>
          <span className="mono">{desktop ? "Electron WebView" : "Web Fallback"}</span>
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
          <span className="subtle">{L("生效分区", "Partition")}</span>
          <span className="mono" data-testid="comp-browser-partition-value">{activePartition}</span>
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
          <span className="subtle">{L("全局收藏夹", "Global Bookmarks")}</span>
          <span className="mono" data-testid="comp-browser-bookmarks-count">{browserBookmarks.length}</span>
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <span className="subtle">{L("最近访问记录", "Recent History")}</span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <span className="mono" data-testid="comp-browser-history-count">{browserHistory.length}</span>
            {browserHistory.length > 0 && (
              <button
                type="button"
                className="btn tiny ghost"
                data-testid="comp-browser-clear-history-btn"
                onClick={() => {
                  updateBrowserHistory(() => []);
                  interactionStore.notify(L("已清空最近访问记录", "Recent browsing history cleared"), "info");
                }}
              >
                {L("清空", "Clear")}
              </button>
            )}
          </span>
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
          <span className="subtle">{L("会话重置次数", "Session Resets")}</span>
          <span className="mono">{prefs.browser.sessionResetNonce}</span>
        </div>
      </div>
    </section>
  );

  const desktopMain = (
    <section className="paper-panel" data-testid="comp-panel-desktop-main" style={{ display: "grid", gap: 14 }}>
      <DesktopMainContent
        L={L}
        desktopDraft={desktopDraft}
        setDesktopDraft={setDesktopDraft}
        desktopStatus={desktopStatus}
        desktopBusy={desktopBusy}
        saveDesktopGuardrails={saveDesktopGuardrails}
        triggerDesktopEstop={triggerDesktopEstop}
        resetDesktopEstop={resetDesktopEstop}
      />
    </section>
  );

  const desktopSubTop = (
    <section className="paper-panel" data-testid="comp-panel-desktop-subtop" style={{ display: "grid", gap: 12 }}>
      <span className="eyebrow" style={{ margin: 0 }}>{L("窗口显隐与防干扰模式", "Execution Visibility & Non-Intrusive Mode")}</span>
      <div className="field" style={{ margin: 0 }}>
        <label>{L("执行显隐策略", "Execution Visibility Mode")}</label>
        <CalciteSelect
          testId="comp-desktop-visibility"
          value={prefs.desktop.executionVisibility}
          ariaLabel={L("选择电脑操控显隐模式", "Select desktop control visibility mode")}
          onValueChange={(val) => {
            const nextVis = val as DesktopExecutionVisibility;
            updatePrefs((prev) => ({ ...prev, desktop: { ...prev.desktop, executionVisibility: nextVis } }));
            void saveDesktopGuardrails({ executionVisibility: nextVis });
          }}
          options={[
            { value: "background_preferred", label: L("后台静默优先（推荐 · 网页隐藏跑，原生窗口优先后台 UIA）", "Background Preferred (Recommended · Hidden web + UIA)") },
            { value: "foreground_hud", label: L("前台可见 + 悬浮提示（直操桌面窗口并展示执行状态）", "Foreground Visible + HUD Indicator") },
            { value: "foreground_confirm", label: L("严格前台 + 每步确认（高风险写操作前等待人工放行）", "Strict Foreground + Step Confirmation") },
          ]}
        />
      </div>

      <label className="check-row" style={{ alignItems: "flex-start" }}>
        <input
          type="checkbox"
          data-testid="comp-desktop-pause-mouse"
          checked={prefs.desktop.pauseOnUserMouseMove}
          onChange={(e) => {
            const checked = e.target.checked;
            updatePrefs((prev) => ({ ...prev, desktop: { ...prev.desktop, pauseOnUserMouseMove: checked } }));
            void saveDesktopGuardrails({ pauseOnUserMouseMove: checked });
          }}
        />
        <span>
          <strong>{L("检测到人为移动鼠标时自动暂停操控", "Auto-pause when user moves the mouse")}</strong>
          <div className="hint" style={{ marginTop: 2 }}>
            {L("避免 AI 操作与你的键鼠输入抢焦点，把控制权随时让还给人类。", "Prevents cursor fighting and yields focus immediately when you move the mouse.")}
          </div>
        </span>
      </label>

      <div style={{ padding: "9px 11px", borderRadius: 9, border: "1px solid var(--border)", background: "var(--surface-2)", fontSize: 11.5, lineHeight: 1.55, color: "var(--text-2)" }}>
        {L(
          "技术说明：网页类操作可在方解石内置隐藏浏览器中零干扰执行；但 Windows 真实桌面的模拟键鼠点击受操作系统安全模型约束，必须作用于可见窗口。选择「后台静默优先」时，引擎会优先用内置浏览器和后台 UIA 控件树完成任务，仅在确需模拟键鼠时才拉起目标窗口。",
          "Technical note: Web tasks run silently in the embedded hidden webview. Real OS keyboard/mouse injection requires a visible target window under Windows security rules; Background Preferred uses hidden webview & background UIA whenever possible.",
        )}
      </div>
    </section>
  );

  const desktopSubBottom = (
    <section className="paper-panel" data-testid="comp-panel-desktop-subbottom" style={{ display: "grid", gap: 12 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <span className="eyebrow" style={{ margin: 0 }}>{L("多实例隔离测试协同", "Multi-Instance Isolated Testing")}</span>
        <span className={`tag ${prefs.desktop.multiInstance.enabled ? "green" : ""}`}>
          {prefs.desktop.multiInstance.enabled ? L("已开启", "ON") : L("关闭", "OFF")}
        </span>
      </div>

      <label className="check-row" style={{ alignItems: "flex-start" }}>
        <input
          type="checkbox"
          data-testid="comp-desktop-multi-enabled"
          checked={prefs.desktop.multiInstance.enabled}
          onChange={(e) => {
            const nextMi = { ...prefs.desktop.multiInstance, enabled: e.target.checked };
            updatePrefs((prev) => ({ ...prev, desktop: { ...prev.desktop, multiInstance: nextMi } }));
            void saveDesktopGuardrails({ multiInstance: nextMi });
          }}
        />
        <span>
          <strong>{L("允许并行隔离测试实例", "Enable parallel isolated test instances")}</strong>
          <div className="hint" style={{ marginTop: 2 }}>
            {L("支持多个 Agent / 监督扩散节点分别操作独立窗口或独立浏览器会话，互不抢锁。", "Allows multiple agents to run isolated UI test instances without fighting over a single window.")}
          </div>
        </span>
      </label>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
        <div className="field" style={{ margin: 0 }}>
          <label>{L("最大并发测试实例", "Max Concurrent Instances")}</label>
          <CalciteSelect
            testId="comp-desktop-max-instances"
            disabled={!prefs.desktop.multiInstance.enabled}
            value={String(prefs.desktop.multiInstance.maxConcurrentInstances)}
            ariaLabel={L("最大并发测试实例数", "Max concurrent test instances")}
            onValueChange={(val) => {
              const nextMi = { ...prefs.desktop.multiInstance, maxConcurrentInstances: Number(val) || 2 };
              updatePrefs((prev) => ({ ...prev, desktop: { ...prev.desktop, multiInstance: nextMi } }));
              void saveDesktopGuardrails({ multiInstance: nextMi });
            }}
            options={[1, 2, 3, 4, 5, 6].map((n) => ({ value: String(n), label: L(`${n} 个并发实例`, `${n} instance${n > 1 ? "s" : ""}`) }))}
          />
        </div>

        <div className="field" style={{ margin: 0 }}>
          <label>{L("隔离策略", "Isolation Mode")}</label>
          <CalciteSelect
            testId="comp-desktop-isolation-mode"
            disabled={!prefs.desktop.multiInstance.enabled}
            value={prefs.desktop.multiInstance.isolationMode}
            ariaLabel={L("选择多实例隔离模式", "Select isolation mode")}
            onValueChange={(val) =>
              updatePrefs((prev) => ({
                ...prev,
                desktop: { ...prev.desktop, multiInstance: { ...prev.desktop.multiInstance, isolationMode: val as DesktopMultiInstanceIsolation } },
              }))
            }
            options={[
              { value: "isolated_windows", label: L("独立隔离窗口 + 独立会话", "Isolated Windows & Sessions") },
              { value: "shared_desktop", label: L("共享桌面串行排队锁", "Shared Desktop Serial Lock") },
              { value: "virtual_desktop", label: L("虚拟桌面隔离（实验性）", "Virtual Desktop (Experimental)") },
            ]}
          />
        </div>
      </div>

      <label className="check-row">
        <input
          type="checkbox"
          data-testid="comp-desktop-auto-cleanup"
          disabled={!prefs.desktop.multiInstance.enabled}
          checked={prefs.desktop.multiInstance.autoCleanupTestWindows}
          onChange={(e) =>
            updatePrefs((prev) => ({
              ...prev,
              desktop: { ...prev.desktop, multiInstance: { ...prev.desktop.multiInstance, autoCleanupTestWindows: e.target.checked } },
            }))
          }
        />
        <span>{L("测试运行结束后自动清理临时测试窗口与临时用户目录", "Auto-cleanup temporary test windows and profiles after runs")}</span>
      </label>
    </section>
  );

  const slotMap: Record<BuiltinComponentSubpage, { main: ReactNode; subTop: ReactNode; subBottom: ReactNode }> = {
    browser: { main: browserMain, subTop: browserSubTop, subBottom: browserSubBottom },
    desktop: { main: desktopMain, subTop: desktopSubTop, subBottom: desktopSubBottom },
    terminal: TerminalSettingsSlots({ L, prefs, updatePrefs }),
    "collab-table": CollabTableSettingsSlots({ L, prefs, updatePrefs }),
    excalidraw: {
      main: (
        <section className="paper-panel" data-testid="comp-panel-excalidraw-main" style={{ display: "grid", gap: 14 }}>
          <ExcalidrawMainContent
            L={L}
            prefs={prefs}
            updatePrefs={updatePrefs}
            newLibName={newLibName}
            setNewLibName={setNewLibName}
            newLibLocation={newLibLocation}
            setNewLibLocation={setNewLibLocation}
            handlePickLibraryFile={handlePickLibraryFile}
            handleAddExcalidrawLibrary={handleAddExcalidrawLibrary}
          />
        </section>
      ),
      subTop: <ExcalidrawSubTopPanel L={L} prefs={prefs} updatePrefs={updatePrefs} />,
      subBottom: <ExcalidrawSubBottomPanel L={L} prefs={prefs} updatePrefs={updatePrefs} />,
    },
    editor: {
      main: (
        <section className="paper-panel" data-testid="comp-panel-editor-main" style={{ display: "grid", gap: 14 }}>
          <EditorMainContent L={L} prefs={prefs} updatePrefs={updatePrefs} onNotify={(msg, tone) => interactionStore.notify(msg, tone)} />
        </section>
      ),
      subTop: <EditorSubTopPanel L={L} prefs={prefs} updatePrefs={updatePrefs} />,
      subBottom: <EditorSubBottomPanel L={L} prefs={prefs} updatePrefs={updatePrefs} />,
    },
    extensions: {
      main: (
        <section className="paper-panel" data-testid="comp-panel-extensions-main" style={{ display: "grid", gap: 14 }}>
          <ExtensionsMainContent L={L} prefs={prefs} updatePrefs={updatePrefs} />
        </section>
      ),
      subTop: <ExtensionsSubTopPanel L={L} />,
      subBottom: <ExtensionsSubBottomPanel L={L} onNavigateSettingsTab={onNavigateSettingsTab} />,
    },
  };

  const activeSlots = slotMap[activeSubpage] ?? slotMap.browser;

  return (
    <div data-testid="builtin-components-workspace">
      <SettingsSubnavLayout
        testId="builtin-components-subnav"
        navTitle={L("工作台工具菜单", "Workbench Tools")}
        navAriaLabel={L("工作台工具子菜单", "Workbench tools sub-navigation")}
        items={navItems}
        activeId={activeSubpage}
        onSelect={setActiveSubpage}
        main={activeSlots.main}
        subTop={activeSlots.subTop}
        subBottom={activeSlots.subBottom}
        sidebarFooter={
          <div style={{ display: "grid", gap: 6 }}>
            <div style={{ fontSize: 11.5, color: "var(--text-2)" }}>
              {L(`已启用 ${enabledCoreCount} / 6 个核心工作台工具`, `${enabledCoreCount} / 6 core tools active`)}
            </div>
            <div className="hint" style={{ margin: 0 }}>
              {L("修改会实时生效并持久化到本地工作台。", "Changes apply immediately and persist locally.")}
            </div>
          </div>
        }
      />
      {confirmDialog.dialog}
    </div>
  );
}
