/**
 * 设置页「版本与更新」三分区独立工作区（遵循 Calcite SettingsSubnavLayout 标准，<= 450 行）。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getDesktopBridge } from "../../lib/desktop-bridge.ts";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import { CalciteSelect } from "../CalciteUi.tsx";
import { useConfirmDialog } from "../ConfirmAction.tsx";
import { SettingsSubnavLayout, type SettingsSubnavItem } from "../SettingsSubnavLayout.tsx";
import { UiIcon } from "../icons.tsx";
import {
  cancelUpdateDownload,
  checkForUpdates,
  cleanupUpdatePackages,
  fetchUpdateState,
  formatFileSize,
  installUpdatePackage,
  saveUpdaterConfig,
  startUpdateDownload,
  type AppUpdateState,
  type CachedInstallerPackage,
  type UpdateAssetKind,
  type UpdateChannel,
  type UpdateReleaseInfo,
} from "./updates-api.ts";
import {
  UpdatesOverviewPanel,
  UpdatesPackagesPanel,
  UpdatesVersionsPanel,
} from "./UpdatesSectionViews.tsx";
import "../../styles/updates-workspace.css";

export interface UpdatesSettingsWorkspaceProps {
  baseUrl: string;
  authToken?: string;
  onNotify: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
}

type UpdatesSectionId = "overview" | "versions" | "packages";

export const UpdatesSettingsWorkspace: React.FC<UpdatesSettingsWorkspaceProps> = ({
  baseUrl,
  authToken,
  onNotify,
}) => {
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);
  const [activeSection, setActiveSection] = useState<UpdatesSectionId>("overview");
  const [state, setState] = useState<AppUpdateState | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [selectedKind, setSelectedKind] = useState<UpdateAssetKind>("installer");
  const [mirrorInput, setMirrorInput] = useState("");
  const [expandedTags, setExpandedTags] = useState<Record<string, boolean>>({});
  const confirm = useConfirmDialog();
  const desktopBridge = getDesktopBridge();
  const pollTimerRef = useRef<number | null>(null);

  const applyLoadedState = useCallback((next: AppUpdateState) => {
    setState(next);
    setMirrorInput(next.config.mirrorPrefix);
    setSelectedKind((prev) => {
      if (next.latest?.recommendedAssetKind && prev === "installer" && next.installMode === "portable") {
        return next.latest.recommendedAssetKind;
      }
      return prev;
    });
  }, []);

  const loadState = useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      if (!baseUrl.trim()) {
        setLoading(false);
        setLoadError(L("当前未连接到本地引擎服务，无法管理在线更新。", "Not connected to local daemon; update management unavailable."));
        return;
      }
      try {
        const next = await fetchUpdateState(baseUrl, authToken, signal);
        if (signal?.aborted) return;
        applyLoadedState(next);
        setLoadError(null);
      } catch (err) {
        if (signal?.aborted) return;
        setLoadError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [L, applyLoadedState, authToken, baseUrl],
  );

  useEffect(() => {
    const ctrl = new AbortController();
    void loadState(ctrl.signal);
    return () => ctrl.abort();
  }, [loadState]);

  const isDownloading = state?.download.status === "downloading" || state?.download.status === "verifying";

  useEffect(() => {
    if (!isDownloading || !baseUrl.trim()) {
      if (pollTimerRef.current !== null) {
        window.clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      return;
    }
    const id = window.setInterval(() => {
      void fetchUpdateState(baseUrl, authToken)
        .then((next) => {
          setState(next);
          if (next.download.status === "ready") {
            onNotify(
              L(`安装包 ${next.download.fileName ?? ""} 下载并校验完成，可立即安装`, `Package ${next.download.fileName ?? ""} downloaded and verified`),
              "success",
            );
          } else if (next.download.status === "error" && next.download.error) {
            onNotify(next.download.error, "error");
          }
        })
        .catch((err) => {
          console.debug("[UpdatesSettingsWorkspace] download poll retry:", err);
        });
    }, 450);
    pollTimerRef.current = id;
    return () => {
      window.clearInterval(id);
      if (pollTimerRef.current === id) pollTimerRef.current = null;
    };
  }, [L, authToken, baseUrl, isDownloading, onNotify]);

  const handleCheckUpdates = useCallback(
    async (force = true): Promise<void> => {
      if (!baseUrl.trim() || checking) return;
      setChecking(true);
      try {
        const next = await checkForUpdates(baseUrl, authToken, { force });
        applyLoadedState(next);
        if (next.lastError) onNotify(next.lastError, "warn");
        else if (next.hasUpdate && next.latest) onNotify(L(`发现新版本 v${next.latest.version}`, `New version v${next.latest.version} available`), "success");
        else onNotify(L(`当前 v${next.currentVersion} 已是最新版本`, `v${next.currentVersion} is up to date`), "info");
      } catch (err) {
        onNotify(L(`检查更新失败：${err instanceof Error ? err.message : String(err)}`, `Update check failed: ${err instanceof Error ? err.message : String(err)}`), "error");
      } finally {
        setChecking(false);
      }
    },
    [L, applyLoadedState, authToken, baseUrl, checking, onNotify],
  );

  const handleDownload = useCallback(
    async (version: string, assetKind: UpdateAssetKind): Promise<void> => {
      if (!baseUrl.trim()) return;
      setBusyAction(`download:${version}`);
      try {
        const res = await startUpdateDownload(baseUrl, authToken, { version, assetKind });
        setState(res.state);
        if (res.reused) onNotify(L(`已复用本地已校验安装包（v${version}），可直接安装`, `Reused verified cached installer for v${version}`), "success");
        else onNotify(L(`已开始下载 v${version}…`, `Downloading v${version}…`), "info");
      } catch (err) {
        onNotify(L(`下载启动失败：${err instanceof Error ? err.message : String(err)}`, `Failed to start download: ${err instanceof Error ? err.message : String(err)}`), "error");
      } finally {
        setBusyAction(null);
      }
    },
    [L, authToken, baseUrl, onNotify],
  );

  const handleCancelDownload = useCallback(async (): Promise<void> => {
    if (!baseUrl.trim()) return;
    setBusyAction("cancel");
    try {
      setState(await cancelUpdateDownload(baseUrl, authToken));
      onNotify(L("已取消下载并清理临时文件", "Download cancelled and temp file removed"), "info");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusyAction(null);
    }
  }, [L, authToken, baseUrl, onNotify]);

  const handleInstall = useCallback(
    async (fileName: string, quitAfterLaunch?: boolean): Promise<void> => {
      if (!baseUrl.trim()) return;
      setBusyAction(`install:${fileName}`);
      try {
        const res = await installUpdatePackage(baseUrl, authToken, {
          fileName,
          ...(quitAfterLaunch !== undefined ? { quitAfterLaunch } : {}),
        });
        onNotify(res.detail ?? L(`已启动安装包 ${fileName}`, `Launched installer ${fileName}`), res.ok ? "success" : "warn");
        void loadState();
      } catch (err) {
        onNotify(L(`启动安装失败：${err instanceof Error ? err.message : String(err)}`, `Failed to launch installer: ${err instanceof Error ? err.message : String(err)}`), "error");
      } finally {
        setBusyAction(null);
      }
    },
    [L, authToken, baseUrl, loadState, onNotify],
  );

  const handleCleanup = useCallback(
    async (mode: "outdated" | "all" | "file", fileName?: string): Promise<void> => {
      if (!baseUrl.trim()) return;
      setBusyAction(`cleanup:${mode}:${fileName ?? ""}`);
      try {
        const res = await cleanupUpdatePackages(baseUrl, authToken, { mode, ...(fileName ? { fileName } : {}) });
        setState(res.state);
        if (res.removedCount === 0) onNotify(L("没有需要清理的安装包文件", "No installer packages needed cleanup"), "info");
        else onNotify(L(`已清理 ${res.removedCount} 个文件，释放 ${formatFileSize(res.freedBytes)}`, `Removed ${res.removedCount} file(s), freed ${formatFileSize(res.freedBytes)}`), "success");
      } catch (err) {
        onNotify(L(`清理失败：${err instanceof Error ? err.message : String(err)}`, `Cleanup failed: ${err instanceof Error ? err.message : String(err)}`), "error");
      } finally {
        setBusyAction(null);
      }
    },
    [L, authToken, baseUrl, onNotify],
  );

  const handleConfigPatch = useCallback(
    async (patch: Partial<AppUpdateState["config"]>): Promise<void> => {
      if (!baseUrl.trim()) return;
      setSavingConfig(true);
      try {
        applyLoadedState(await saveUpdaterConfig(baseUrl, authToken, patch));
        onNotify(L("更新偏好已保存", "Update preferences saved"), "success");
      } catch (err) {
        onNotify(L(`保存更新配置失败：${err instanceof Error ? err.message : String(err)}`, `Failed to save update config: ${err instanceof Error ? err.message : String(err)}`), "error");
      } finally {
        setSavingConfig(false);
      }
    },
    [L, applyLoadedState, authToken, baseUrl, onNotify],
  );

  const handleRevealPath = useCallback(
    (fullPath: string): void => {
      if (desktopBridge) void desktopBridge.revealInFolder(fullPath);
      else onNotify(L(`安装包本地路径：${fullPath}`, `Local installer path: ${fullPath}`), "info");
    },
    [L, desktopBridge, onNotify],
  );

  const navItems: ReadonlyArray<SettingsSubnavItem<UpdatesSectionId>> = useMemo(
    () => [
      {
        id: "overview",
        label: L("版本与检查更新", "Updates Overview"),
        description: L("检查新版、流式下载与一键安装", "Check releases, download & install"),
        icon: "download",
        ...(state?.hasUpdate && state.latest ? { badge: `v${state.latest.version}` } : {}),
      },
      {
        id: "versions",
        label: L("发行版与更新日志", "Releases & Notes"),
        description: L("浏览历史版本、说明与回滚下载", "Browse versions & release notes"),
        icon: "sparkles",
        ...(state ? { badge: state.releases.length } : {}),
      },
      {
        id: "packages",
        label: L("本地安装包与清理", "Installer Cache"),
        description: L("管理已下载安装包与释放磁盘空间", "Manage downloaded packages & cleanup"),
        icon: "trash",
        ...(state && state.packages.items.length > 0 ? { badge: state.packages.items.length } : {}),
      },
    ],
    [L, state],
  );

  const cachedByFile = useMemo(() => {
    const map = new Map<string, CachedInstallerPackage>();
    for (const item of state?.packages.items ?? []) map.set(item.fileName, item);
    return map;
  }, [state?.packages.items]);

  const findCachedForRelease = useCallback(
    (rel: UpdateReleaseInfo, kind: UpdateAssetKind): CachedInstallerPackage | undefined => {
      const asset = rel.assets.find((a) => a.kind === kind);
      return asset ? cachedByFile.get(asset.name) : undefined;
    },
    [cachedByFile],
  );

  if (loading) {
    return (
      <div className="updates-card" data-testid="updates-loading">
        <span className="updates-card-desc">{L("正在读取版本与安装包状态…", "Loading version & installer status…")}</span>
      </div>
    );
  }

  if (loadError || !state) {
    return (
      <div className="updates-card" data-testid="updates-error">
        <div className="updates-banner is-error">
          <strong>{L("无法加载版本与更新服务", "Failed to load update service")}</strong>
          <span className="updates-card-desc">{loadError ?? L("未知错误", "Unknown error")}</span>
          <div className="updates-actions-row">
            <button type="button" className="btn small primary" onClick={() => void loadState()}>
              <UiIcon name="refresh" size={13} />
              {L("重试", "Retry")}
            </button>
          </div>
        </div>
      </div>
    );
  }

  const activeLatestCached = state.latest ? findCachedForRelease(state.latest, selectedKind) : undefined;

  const subTop = (
    <section className="updates-card" data-testid="updates-preferences-panel">
      <h3 className="updates-card-title">
        <UiIcon name="settings" size={14} />
        {L("更新策略与通道", "Update Policy & Channel")}
      </h3>
      <label className="field" style={{ margin: 0 }}>
        <span>{L("接收通道", "Release Channel")}</span>
        <CalciteSelect
          testId="updates-channel-select"
          value={state.config.channel}
          ariaLabel={L("更新通道", "Update channel")}
          disabled={savingConfig}
          onValueChange={(val) =>
            void handleConfigPatch({ channel: (val === "prerelease" ? "prerelease" : "stable") as UpdateChannel })
          }
          options={[
            { value: "stable", label: L("稳定版（推荐 · 每 3 天周期）", "Stable (Recommended · 3-day cadence)") },
            { value: "prerelease", label: L("包含预览版 / RC", "Include Prereleases / RC") },
          ]}
        />
      </label>
      <div className="updates-toggle-row">
        <div className="updates-toggle-copy">
          <strong>{L("启动时后台检查更新", "Auto-check on Startup")}</strong>
          <span>{L("静默检查 GitHub Releases，有新版时提醒", "Quietly check GitHub Releases and notify when available")}</span>
        </div>
        <input
          type="checkbox"
          data-testid="updates-autocheck-toggle"
          checked={state.config.autoCheck}
          disabled={savingConfig}
          onChange={(e) => void handleConfigPatch({ autoCheck: e.target.checked })}
        />
      </div>
      <div className="updates-toggle-row">
        <div className="updates-toggle-copy">
          <strong>{L("升级后自动清理旧安装包", "Auto-clean After Upgrade")}</strong>
          <span>{L("新版首次启动后自动删除已完成安装的旧安装包与临时文件", "Automatically delete installed package and temp files after upgrade")}</span>
        </div>
        <input
          type="checkbox"
          data-testid="updates-autoclean-toggle"
          checked={state.config.autoCleanupAfterInstall}
          disabled={savingConfig}
          onChange={(e) => void handleConfigPatch({ autoCleanupAfterInstall: e.target.checked })}
        />
      </div>
      <label className="field" style={{ margin: 0 }}>
        <span>{L("下载加速镜像前缀（可选）", "Download Mirror Prefix (Optional)")}</span>
        <div className="updates-actions-row">
          <input
            type="text"
            className="input"
            data-testid="updates-mirror-input"
            style={{ flex: 1, minWidth: 160 }}
            value={mirrorInput}
            placeholder={L("留空默认直连或走系统代理，如 https://gh-proxy.example/", "Empty = direct/proxy, e.g. https://mirror.example/")}
            onChange={(e) => setMirrorInput(e.target.value)}
          />
          <button
            type="button"
            className="btn small ghost"
            data-testid="updates-mirror-save-btn"
            disabled={savingConfig}
            onClick={() => void handleConfigPatch({ mirrorPrefix: mirrorInput })}
          >
            {L("保存", "Save")}
          </button>
        </div>
      </label>
    </section>
  );

  const subBottom = (
    <section className="updates-card" data-testid="updates-quick-cache-panel">
      <h3 className="updates-card-title">
        <UiIcon name="trash" size={14} />
        {L("安装包空间快览", "Cache Quick Summary")}
      </h3>
      <div className="updates-metrics-grid">
        <div className="updates-metric-box">
          <span className="updates-metric-label">{L("已占用", "Used")}</span>
          <span className="updates-metric-value">{formatFileSize(state.packages.totalBytes)}</span>
        </div>
        <div className="updates-metric-box">
          <span className="updates-metric-label">{L("可清理", "Reclaimable")}</span>
          <span className="updates-metric-value">{formatFileSize(state.packages.reclaimableBytes)}</span>
        </div>
      </div>
      {state.lastAutoCleanup ? (
        <span className="updates-card-desc" style={{ margin: 0 }}>
          {L(`上次自动清理：释放 ${formatFileSize(state.lastAutoCleanup.freedBytes)}（${state.lastAutoCleanup.removedCount} 个文件）`, `Last auto-clean freed ${formatFileSize(state.lastAutoCleanup.freedBytes)} (${state.lastAutoCleanup.removedCount} file(s))`)}
        </span>
      ) : null}
      <div className="updates-actions-row">
        <button
          type="button"
          className="btn small ghost"
          disabled={busyAction !== null || state.packages.reclaimableBytes === 0}
          onClick={() => void handleCleanup("outdated")}
        >
          <UiIcon name="trash" size={13} />
          {L("一键清理旧安装包", "Clean Outdated")}
        </button>
        {activeSection !== "packages" ? (
          <button type="button" className="btn small ghost" onClick={() => setActiveSection("packages")}>
            {L("管理全部安装包", "Manage All")}
          </button>
        ) : null}
      </div>
    </section>
  );

  return (
    <>
      <SettingsSubnavLayout
        navTitle={L("版本与更新", "Updates & Versions")}
        navAriaLabel={L("版本与更新分区导航", "Updates and versions navigation")}
        items={navItems}
        activeId={activeSection}
        onSelect={setActiveSection}
        main={
          activeSection === "versions" ? (
            <UpdatesVersionsPanel
              releases={state.releases}
              cachedByFile={cachedByFile}
              expandedTags={expandedTags}
              locale={locale}
              L={L}
              checking={checking}
              isDownloading={isDownloading}
              busyAction={busyAction}
              onRefresh={() => void handleCheckUpdates(true)}
              onToggleExpand={(tagName) => setExpandedTags((prev) => ({ ...prev, [tagName]: !prev[tagName] }))}
              onDownload={(v, k) => void handleDownload(v, k)}
              onInstall={(f, q) => void handleInstall(f, q)}
            />
          ) : activeSection === "packages" ? (
            <UpdatesPackagesPanel
              packages={state.packages}
              locale={locale}
              L={L}
              busyAction={busyAction}
              hasDesktopBridge={Boolean(desktopBridge)}
              onCleanupOutdated={() => void handleCleanup("outdated")}
              onAskCleanupAll={(req) => confirm.ask(req)}
              onCleanupAllConfirmed={() => handleCleanup("all")}
              onDeleteFile={(f) => void handleCleanup("file", f)}
              onInstall={(f) => void handleInstall(f)}
              onRevealPath={handleRevealPath}
            />
          ) : (
            <UpdatesOverviewPanel
              state={state}
              locale={locale}
              L={L}
              checking={checking}
              isDownloading={isDownloading}
              busyAction={busyAction}
              selectedKind={selectedKind}
              activeLatestCached={activeLatestCached}
              onSelectKind={setSelectedKind}
              onCheckUpdates={() => void handleCheckUpdates(true)}
              onDownload={(v, k) => void handleDownload(v, k)}
              onCancelDownload={() => void handleCancelDownload()}
              onInstall={(f, q) => void handleInstall(f, q)}
              onRevealPath={handleRevealPath}
            />
          )
        }
        subTop={subTop}
        subBottom={subBottom}
        testId="updates-settings-workspace"
        sidebarFooter={
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span className="mono subtle" style={{ fontSize: 9 }}>
              {L(`当前版本 v${state.currentVersion}`, `Current v${state.currentVersion}`)}
            </span>
            <span className="mono subtle" style={{ fontSize: 8.5 }}>
              {state.repo}
            </span>
          </div>
        }
      />
      {confirm.dialog}
    </>
  );
};
