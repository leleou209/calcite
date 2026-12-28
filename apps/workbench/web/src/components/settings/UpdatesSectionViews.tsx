/**
 * 设置页「版本与更新」三分区视图组件（总览 / 发行版与日志 / 安装包缓存与清理）。
 */
import React from "react";
import { CalciteSelect } from "../CalciteUi.tsx";
import type { ConfirmDialogRequest } from "../ConfirmAction.tsx";
import { UiIcon } from "../icons.tsx";
import {
  formatDownloadSpeed,
  formatFileSize,
  formatTimestamp,
  type AppUpdateState,
  type CachedInstallerPackage,
  type UpdateAssetKind,
  type UpdateReleaseInfo,
} from "./updates-api.ts";

export type LocalizeFn = (zh: string, en: string) => string;

export function installModeLabel(mode: AppUpdateState["installMode"], L: LocalizeFn): string {
  if (mode === "installed") return L("Windows 标准安装版", "Installed Desktop");
  if (mode === "portable") return L("免安装便携版", "Portable Edition");
  return L("源码 / 开发态", "Source / Dev Mode");
}

export function assetKindLabel(kind: CachedInstallerPackage["assetKind"], L: LocalizeFn): string {
  if (kind === "installer") return L("标准安装包", "Installer");
  if (kind === "portable") return L("便携版", "Portable");
  return L("未完成临时文件", "Incomplete Temp");
}

export interface UpdatesOverviewPanelProps {
  state: AppUpdateState;
  locale: "zh-CN" | "en-US";
  L: LocalizeFn;
  checking: boolean;
  isDownloading: boolean;
  busyAction: string | null;
  selectedKind: UpdateAssetKind;
  activeLatestCached?: CachedInstallerPackage;
  onSelectKind: (kind: UpdateAssetKind) => void;
  onCheckUpdates: () => void;
  onDownload: (version: string, kind: UpdateAssetKind) => void;
  onCancelDownload: () => void;
  onInstall: (fileName: string, quitAfterLaunch?: boolean) => void;
  onRevealPath: (fullPath: string) => void;
}

export const UpdatesOverviewPanel: React.FC<UpdatesOverviewPanelProps> = ({
  state,
  locale,
  L,
  checking,
  isDownloading,
  busyAction,
  selectedKind,
  activeLatestCached,
  onSelectKind,
  onCheckUpdates,
  onDownload,
  onCancelDownload,
  onInstall,
  onRevealPath,
}) => {
  const latest = state.latest;
  const download = state.download;
  const buildHead = typeof state.buildStamp?.gitHead === "string" ? state.buildStamp.gitHead : null;

  return (
    <div className="updates-list" data-testid="updates-overview-section">
      <section className="updates-card">
        <div className="updates-card-head">
          <div>
            <h2 className="updates-card-title">
              <UiIcon name="download" size={15} />
              {L("当前版本与在线更新", "Current Version & Online Updates")}
            </h2>
            <p className="updates-card-desc">
              {L(
                "方解石采用每 3 天稳定更新周期，支持自动跟随本机代理拉取 GitHub Releases 并强制 SHA-256 校验。",
                "Calcite ships on a 3-day stable release cadence with proxy-aware GitHub Releases fetching and SHA-256 verification.",
              )}
            </p>
          </div>
          <button
            type="button"
            className="btn small primary"
            data-testid="updates-check-btn"
            disabled={checking || isDownloading}
            onClick={onCheckUpdates}
          >
            <UiIcon name="refresh" size={13} />
            {checking ? L("正在检查…", "Checking…") : L("立即检查更新", "Check for Updates")}
          </button>
        </div>

        <div className="updates-hero-version">
          <span className="updates-version-num" data-testid="updates-current-version">
            v{state.currentVersion}
          </span>
          <span className="updates-badge">{installModeLabel(state.installMode, L)}</span>
          <span className="updates-badge">{`${state.platform} / ${state.arch}`}</span>
          {buildHead ? <span className="updates-badge mono">{`#${buildHead}`}</span> : null}
          <span className="updates-badge">
            {L("上次检查：", "Last checked: ")}
            {formatTimestamp(state.lastCheckedAt, locale)}
          </span>
        </div>

        {state.lastError ? (
          <div className="updates-banner is-error" data-testid="updates-last-error">
            <div className="updates-row-top">
              <strong>
                <UiIcon name="alert" size={13} /> {L("检查更新遇到网络或接口异常", "Update check encountered an error")}
              </strong>
            </div>
            <span className="updates-card-desc">{state.lastError}</span>
          </div>
        ) : null}

        {state.hasUpdate && latest ? (
          <div className="updates-banner has-update" data-testid="updates-available-banner">
            <div className="updates-row-top">
              <div className="updates-hero-version">
                <strong>{L(`发现新版本 v${latest.version}`, `New version v${latest.version} available`)}</strong>
                <span className="updates-badge is-accent">{latest.tagName}</span>
                {latest.prerelease ? <span className="updates-badge is-warn">{L("预览版", "Prerelease")}</span> : null}
                {latest.publishedAt ? <span className="updates-badge">{formatTimestamp(latest.publishedAt, locale)}</span> : null}
              </div>
              <a href={latest.htmlUrl} target="_blank" rel="noreferrer" className="btn tiny ghost">
                <UiIcon name="external-link" size={12} />
                {L("GitHub 发布页", "Release Page")}
              </a>
            </div>

            {latest.body ? <pre className="updates-release-notes">{latest.body}</pre> : null}

            <div className="updates-actions-row">
              {latest.assets.length > 1 ? (
                <div style={{ minWidth: 190 }}>
                  <CalciteSelect
                    testId="updates-asset-kind-select"
                    value={selectedKind}
                    ariaLabel={L("选择更新包类型", "Select installer package type")}
                    onValueChange={(val) => onSelectKind(val === "portable" ? "portable" : "installer")}
                    options={latest.assets.map((a) => ({
                      value: a.kind,
                      label: `${assetKindLabel(a.kind, L)} (${formatFileSize(a.sizeBytes)})`,
                    }))}
                  />
                </div>
              ) : null}

              {activeLatestCached ? (
                <>
                  <button
                    type="button"
                    className="btn small primary"
                    data-testid="updates-install-ready-btn"
                    disabled={busyAction !== null}
                    onClick={() => onInstall(activeLatestCached.fileName)}
                  >
                    <UiIcon name="play" size={13} />
                    {state.installMode === "installed" && activeLatestCached.assetKind === "installer"
                      ? L("立即安装并重启", "Install & Restart")
                      : L("启动安装包", "Launch Package")}
                  </button>
                  <button type="button" className="btn small ghost" onClick={() => onRevealPath(activeLatestCached.filePath)}>
                    <UiIcon name="folder-open" size={13} />
                    {L("打开所在目录", "Show in Folder")}
                  </button>
                  {activeLatestCached.verified ? (
                    <span className="updates-badge is-ok">
                      <UiIcon name="check-circle" size={12} />
                      {L("SHA-256 校验通过", "SHA-256 Verified")}
                    </span>
                  ) : null}
                </>
              ) : (
                <button
                  type="button"
                  className="btn small primary"
                  data-testid="updates-download-btn"
                  disabled={isDownloading || busyAction !== null || latest.assets.length === 0}
                  onClick={() => onDownload(latest.version, selectedKind)}
                >
                  <UiIcon name="download" size={13} />
                  {L(`下载 v${latest.version}`, `Download v${latest.version}`)}
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="updates-banner" data-testid="updates-uptodate-banner">
            <div className="updates-row-top">
              <span className="updates-badge is-ok">
                <UiIcon name="check-circle" size={12} />
                {L("当前已是最新版本", "You are up to date")}
              </span>
              {latest ? (
                <span className="updates-card-desc" style={{ margin: 0 }}>
                  {L(`最新远端版本：v${latest.version}`, `Latest remote: v${latest.version}`)}
                </span>
              ) : (
                <span className="updates-card-desc" style={{ margin: 0 }}>
                  {L("点击右上角「立即检查更新」拉取最新 GitHub Releases。", "Click 'Check for Updates' to fetch GitHub Releases.")}
                </span>
              )}
            </div>
          </div>
        )}

        {download.status !== "idle" ? (
          <div className="updates-banner" data-testid="updates-download-panel">
            <div className="updates-row-top">
              <strong>
                {download.status === "downloading"
                  ? L(`正在下载 ${download.fileName ?? ""}`, `Downloading ${download.fileName ?? ""}`)
                  : download.status === "verifying"
                    ? L("正在校验 SHA-256 完整性…", "Verifying SHA-256 checksum…")
                    : download.status === "ready"
                      ? L(`安装包已就绪：${download.fileName ?? ""}`, `Package ready: ${download.fileName ?? ""}`)
                      : download.status === "cancelled"
                        ? L("已取消下载", "Download cancelled")
                        : L("下载失败", "Download failed")}
              </strong>
              <div className="updates-actions-row">
                {isDownloading ? (
                  <button
                    type="button"
                    className="btn tiny ghost"
                    data-testid="updates-cancel-download-btn"
                    onClick={onCancelDownload}
                  >
                    <UiIcon name="close" size={12} />
                    {L("取消下载", "Cancel")}
                  </button>
                ) : null}
                {download.status === "ready" && download.fileName ? (
                  <button
                    type="button"
                    className="btn tiny primary"
                    data-testid="updates-download-install-btn"
                    disabled={busyAction !== null}
                    onClick={() => onInstall(download.fileName!)}
                  >
                    <UiIcon name="play" size={12} />
                    {L("立即安装", "Install Now")}
                  </button>
                ) : null}
              </div>
            </div>

            <div className="updates-progress-track" role="progressbar" aria-valuenow={download.percent} aria-valuemin={0} aria-valuemax={100}>
              <div className="updates-progress-fill" style={{ width: `${Math.max(0, Math.min(100, download.percent))}%` }} />
            </div>

            <div className="updates-progress-meta">
              <span>
                {formatFileSize(download.downloadedBytes)} / {formatFileSize(download.totalBytes)} ({download.percent}%)
              </span>
              <span>
                {isDownloading
                  ? formatDownloadSpeed(download.speedBytesPerSec)
                  : download.verified
                    ? L("SHA-256 已校验", "SHA-256 Verified")
                    : download.error ?? ""}
              </span>
            </div>
          </div>
        ) : null}
      </section>
    </div>
  );
};

export interface UpdatesVersionsPanelProps {
  releases: UpdateReleaseInfo[];
  cachedByFile: ReadonlyMap<string, CachedInstallerPackage>;
  expandedTags: Readonly<Record<string, boolean>>;
  locale: "zh-CN" | "en-US";
  L: LocalizeFn;
  checking: boolean;
  isDownloading: boolean;
  busyAction: string | null;
  onRefresh: () => void;
  onToggleExpand: (tagName: string) => void;
  onDownload: (version: string, kind: UpdateAssetKind) => void;
  onInstall: (fileName: string, quitAfterLaunch?: boolean) => void;
}

export const UpdatesVersionsPanel: React.FC<UpdatesVersionsPanelProps> = ({
  releases,
  cachedByFile,
  expandedTags,
  locale,
  L,
  checking,
  isDownloading,
  busyAction,
  onRefresh,
  onToggleExpand,
  onDownload,
  onInstall,
}) => (
  <section className="updates-card" data-testid="updates-versions-section">
    <div className="updates-card-head">
      <div>
        <h2 className="updates-card-title">
          <UiIcon name="sparkles" size={15} />
          {L("发行版目录与更新日志", "Release Catalog & Changelogs")}
        </h2>
        <p className="updates-card-desc">
          {L("可查看各版本更新说明，并按需下载安装任意历史版本或切换便携版。", "Inspect changelogs across versions and download or roll back to any release.")}
        </p>
      </div>
      <button type="button" className="btn small ghost" disabled={checking} onClick={onRefresh}>
        <UiIcon name="refresh" size={13} />
        {L("刷新列表", "Refresh")}
      </button>
    </div>

    {releases.length === 0 ? (
      <div className="empty-box">
        {L("暂未拉取到远端发行版，请点击右上角「刷新列表」检查更新。", "No releases fetched yet. Click 'Refresh' to check GitHub Releases.")}
      </div>
    ) : (
      <div className="updates-list">
        {releases.map((rel) => {
          const expanded = Boolean(expandedTags[rel.tagName]);
          const installerAsset = rel.assets.find((a) => a.kind === "installer");
          const portableAsset = rel.assets.find((a) => a.kind === "portable");
          const cachedInstaller = installerAsset ? cachedByFile.get(installerAsset.name) : undefined;
          const cachedPortable = portableAsset ? cachedByFile.get(portableAsset.name) : undefined;

          return (
            <article key={rel.tagName} className="updates-row-card" data-testid={`release-row-${rel.version}`}>
              <div className="updates-row-top">
                <div className="updates-hero-version">
                  <strong className="mono">{rel.tagName}</strong>
                  {rel.name !== rel.tagName ? <span>{rel.name}</span> : null}
                  {rel.isCurrent ? <span className="updates-badge is-ok">{L("当前版本", "Current")}</span> : null}
                  {rel.isNewer ? <span className="updates-badge is-accent">{L("可升级", "Update")}</span> : null}
                  {rel.prerelease ? <span className="updates-badge is-warn">{L("预览版", "Prerelease")}</span> : null}
                </div>
                <span className="updates-card-desc" style={{ margin: 0 }}>
                  {formatTimestamp(rel.publishedAt, locale)}
                </span>
              </div>

              <div className="updates-actions-row">
                {installerAsset ? (
                  cachedInstaller ? (
                    <button type="button" className="btn tiny primary" disabled={busyAction !== null} onClick={() => onInstall(cachedInstaller.fileName)}>
                      <UiIcon name="play" size={12} />
                      {L("安装标准包", "Install Setup")}
                    </button>
                  ) : (
                    <button type="button" className="btn tiny ghost" disabled={isDownloading || busyAction !== null} onClick={() => onDownload(rel.version, "installer")}>
                      <UiIcon name="download" size={12} />
                      {L(`下载安装包 (${formatFileSize(installerAsset.sizeBytes)})`, `Setup (${formatFileSize(installerAsset.sizeBytes)})`)}
                    </button>
                  )
                ) : null}

                {portableAsset ? (
                  cachedPortable ? (
                    <button type="button" className="btn tiny primary" disabled={busyAction !== null} onClick={() => onInstall(cachedPortable.fileName, false)}>
                      <UiIcon name="play" size={12} />
                      {L("启动便携版", "Launch Portable")}
                    </button>
                  ) : (
                    <button type="button" className="btn tiny ghost" disabled={isDownloading || busyAction !== null} onClick={() => onDownload(rel.version, "portable")}>
                      <UiIcon name="download" size={12} />
                      {L(`下载便携版 (${formatFileSize(portableAsset.sizeBytes)})`, `Portable (${formatFileSize(portableAsset.sizeBytes)})`)}
                    </button>
                  )
                ) : null}

                {rel.body ? (
                  <button type="button" className="btn tiny ghost" onClick={() => onToggleExpand(rel.tagName)}>
                    {expanded ? L("收起更新日志", "Hide Notes") : L("查看更新日志", "Release Notes")}
                  </button>
                ) : null}

                <a href={rel.htmlUrl} target="_blank" rel="noreferrer" className="btn tiny ghost">
                  <UiIcon name="external-link" size={12} />
                  GitHub
                </a>
              </div>

              {expanded && rel.body ? <pre className="updates-release-notes">{rel.body}</pre> : null}
            </article>
          );
        })}
      </div>
    )}
  </section>
);

export interface UpdatesPackagesPanelProps {
  packages: AppUpdateState["packages"];
  locale: "zh-CN" | "en-US";
  L: LocalizeFn;
  busyAction: string | null;
  hasDesktopBridge: boolean;
  onCleanupOutdated: () => void;
  onAskCleanupAll: (req: ConfirmDialogRequest) => void;
  onCleanupAllConfirmed: () => Promise<void>;
  onDeleteFile: (fileName: string) => void;
  onInstall: (fileName: string) => void;
  onRevealPath: (fullPath: string) => void;
}

export const UpdatesPackagesPanel: React.FC<UpdatesPackagesPanelProps> = ({
  packages,
  locale,
  L,
  busyAction,
  hasDesktopBridge,
  onCleanupOutdated,
  onAskCleanupAll,
  onCleanupAllConfirmed,
  onDeleteFile,
  onInstall,
  onRevealPath,
}) => (
  <section className="updates-card" data-testid="updates-packages-section">
    <div className="updates-card-head">
      <div>
        <h2 className="updates-card-title">
          <UiIcon name="trash" size={15} />
          {L("本地安装包缓存与清理", "Cached Installers & Cleanup")}
        </h2>
        <p className="updates-card-desc">
          {L("集中管理已下载的更新安装包与未完成临时文件，支持一键清理旧版安装包释放磁盘空间。", "Manage downloaded installers and temp files, and reclaim disk space in one click.")}
        </p>
      </div>
      <div className="updates-actions-row">
        <button
          type="button"
          className="btn small primary"
          data-testid="updates-cleanup-outdated-btn"
          disabled={busyAction !== null || packages.reclaimableBytes === 0}
          onClick={onCleanupOutdated}
        >
          <UiIcon name="trash" size={13} />
          {L(`清理旧包与临时文件 (${formatFileSize(packages.reclaimableBytes)})`, `Clean Outdated & Temp (${formatFileSize(packages.reclaimableBytes)})`)}
        </button>
        <button
          type="button"
          className="btn small ghost"
          data-testid="updates-cleanup-all-btn"
          disabled={busyAction !== null || packages.items.length === 0}
          onClick={() =>
            onAskCleanupAll({
              title: L("清空全部已下载安装包？", "Clear all downloaded installers?"),
              message: L(
                `将删除缓存目录内全部 ${packages.items.length} 个安装包/临时文件（共 ${formatFileSize(packages.totalBytes)}），不影响当前正在运行的方解石程序与用户数据。`,
                `This deletes all ${packages.items.length} cached installer/temp files (${formatFileSize(packages.totalBytes)}). Your installed app and data are untouched.`,
              ),
              confirmLabel: L("确认清空", "Clear All"),
              tone: "danger",
              onConfirm: onCleanupAllConfirmed,
            })
          }
        >
          {L("清空全部", "Clear All")}
        </button>
      </div>
    </div>

    <div className="updates-metrics-grid">
      <div className="updates-metric-box">
        <span className="updates-metric-label">{L("安装包总数", "Cached Files")}</span>
        <span className="updates-metric-value" data-testid="updates-cache-count">{packages.items.length}</span>
      </div>
      <div className="updates-metric-box">
        <span className="updates-metric-label">{L("占用磁盘空间", "Total Disk Usage")}</span>
        <span className="updates-metric-value" data-testid="updates-cache-total">{formatFileSize(packages.totalBytes)}</span>
      </div>
      <div className="updates-metric-box">
        <span className="updates-metric-label">{L("可安全清理（旧版 + 临时）", "Reclaimable Space")}</span>
        <span className="updates-metric-value" data-testid="updates-cache-reclaimable">{formatFileSize(packages.reclaimableBytes)}</span>
      </div>
    </div>

    <div className="updates-row-top">
      <span className="updates-path-chip" data-testid="updates-cache-dir">{packages.updatesDir}</span>
      {hasDesktopBridge ? (
        <button type="button" className="btn tiny ghost" onClick={() => onRevealPath(packages.updatesDir)}>
          <UiIcon name="folder-open" size={12} />
          {L("在资源管理器中打开", "Open Folder")}
        </button>
      ) : null}
    </div>

    {packages.items.length === 0 ? (
      <div className="empty-box" data-testid="updates-cache-empty">
        {L("本地更新缓存目录当前为空，没有遗留的安装包文件。", "Update cache is empty — no leftover installer files.")}
      </div>
    ) : (
      <div className="updates-list">
        {packages.items.map((item) => (
          <div key={item.fileName} className="updates-row-card" data-testid={`cached-pkg-${item.fileName}`}>
            <div className="updates-row-top">
              <div className="updates-hero-version">
                <strong className="mono">{item.fileName}</strong>
                <span className="updates-badge">{assetKindLabel(item.assetKind, L)}</span>
                {item.version ? <span className="updates-badge mono">{`v${item.version}`}</span> : null}
                {item.verified ? (
                  <span className="updates-badge is-ok">
                    <UiIcon name="check-circle" size={11} />
                    {L("SHA-256 已校验", "Verified")}
                  </span>
                ) : null}
                {item.isNewerThanCurrent ? <span className="updates-badge is-accent">{L("新版待安装", "Ready Update")}</span> : null}
                {item.isOlderOrEqualToCurrent ? <span className="updates-badge is-warn">{L("旧版 / 当前版可清理", "Outdated")}</span> : null}
                {item.assetKind === "temp" ? <span className="updates-badge is-danger">{L("未完成临时文件", "Incomplete")}</span> : null}
              </div>
              <span className="mono updates-card-desc" style={{ margin: 0 }}>
                {formatFileSize(item.sizeBytes)} · {formatTimestamp(item.modifiedAt, locale)}
              </span>
            </div>

            <div className="updates-actions-row">
              {item.assetKind !== "temp" && !item.activeDownload ? (
                <button
                  type="button"
                  className="btn tiny primary"
                  data-testid={`install-pkg-${item.fileName}`}
                  disabled={busyAction !== null}
                  onClick={() => onInstall(item.fileName)}
                >
                  <UiIcon name="play" size={12} />
                  {L("运行安装", "Install")}
                </button>
              ) : null}
              <button type="button" className="btn tiny ghost" onClick={() => onRevealPath(item.filePath)}>
                <UiIcon name="folder-open" size={12} />
                {L("定位文件", "Reveal")}
              </button>
              <button
                type="button"
                className="btn tiny ghost"
                data-testid={`delete-pkg-${item.fileName}`}
                disabled={busyAction !== null || item.activeDownload}
                onClick={() => onDeleteFile(item.fileName)}
              >
                <UiIcon name="trash" size={12} />
                {L("删除", "Delete")}
              </button>
            </div>
          </div>
        ))}
      </div>
    )}
  </section>
);
