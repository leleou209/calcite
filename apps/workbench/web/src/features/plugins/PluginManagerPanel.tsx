/**
 * Stage K0 + K2 + K3 · Unified Calcite App Center (`Calcite App Spec v2`), Self-Authored App Studio
 * (`.calcite-pkg` scaffold/pack/install), Detachable Built-in Catalog & Open-Standard LSP Status.
 * Strictly separated from MCP (headless tool connectors live under Tools & MCP).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { useConfirmDialog } from "../../components/ConfirmAction.tsx";
import { UiIcon, type UiIconName } from "../../components/icons.tsx";
import { clearActiveThemePack, readActiveThemePack } from "../../lib/appearance-theme.ts";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import {
  readAppCenterEnabledMap, subscribeAppCenterEnabled, toggleBuiltinAppEnabled, workbenchKernel,
  type CalciteAppCategory, type CalciteAppKind, type CalciteAppManifest,
} from "../../shell/workbench-kernel.ts";
import { dispatchOpenWorkspaceFile } from "../editor-kernels/editor-ai-events.ts";
import { AppScaffoldModal } from "./AppScaffoldModal.tsx";
import {
  arrayBufferToBase64,
  authHeaders,
  formatBytes,
  localizeAppApiError,
  normalizeAppUiEntry,
  normalizeBaseUrl,
  normalizePluginRecord,
  resolveWorkspaceAppSourcePath,
  type LspExternalServerView,
  type LspStatusView,
  type PluginCliProbeView,
  type PluginListEntryView,
} from "./plugin-manager-helpers.ts";

export type {
  LspExternalServerView,
  LspStatusView,
  PluginCliProbeView,
  PluginListEntryView,
};

export interface PluginManagerPanelProps {
  baseUrl: string;
  authToken?: string;
  onNotify?: (message: string, tone?: "info" | "success" | "warn" | "error") => void;
  onOpenMcpCenter?: () => void;
  onOpenCustomApp?: (app: { id: string; name: string; entryUiPath?: string }) => void;
}

type BuiltinAppFilter = "all" | "core" | "editor" | "tools";

const SURFACE_ICON_MAP: Readonly<Record<string, UiIconName>> = {
  workflow: "workflow", sparkles: "sparkles", folder: "folder", blocks: "box",
  shield: "shield", "git-branch": "git-branch", terminal: "terminal", code: "code",
  diff: "git-branch", image: "image", film: "film", "pen-tool": "pen-tool",
  globe: "globe", database: "database", zap: "zap", monitor: "monitor", cpu: "cpu", search: "search",
};

const BUILTIN_LSP_LABELS: Readonly<Record<string, { zh: string; en: string }>> = {
  typescript: { zh: "TypeScript / JavaScript", en: "TypeScript / JavaScript" },
  json: { zh: "JSON 语法诊断", en: "JSON Diagnostics" },
  markdown: { zh: "Markdown 大纲与断链检测", en: "Markdown Outline & Links" },
};

function iconForApp(app: CalciteAppManifest): UiIconName {
  const raw = app.contributes?.surfaces?.[0]?.icon;
  if (raw && raw in SURFACE_ICON_MAP) return SURFACE_ICON_MAP[raw]!;
  return app.category === "agent" ? "sparkles" : app.category === "editor" ? "code" : app.category === "manager" ? "layers" : "box";
}

function matchesBuiltinFilter(category: CalciteAppCategory, filter: BuiltinAppFilter): boolean {
  if (filter === "all") return true;
  if (filter === "core") return category === "core";
  if (filter === "editor") return category === "editor";
  return category === "tool" || category === "manager" || category === "agent" || category === "theme";
}

export function PluginManagerPanel({
  baseUrl, authToken, onNotify, onOpenMcpCenter, onOpenCustomApp,
}: PluginManagerPanelProps) {
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);
  const uninstallConfirm = useConfirmDialog();
  const [discoveredApps, setDiscoveredApps] = useState<PluginListEntryView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyAppId, setBusyAppId] = useState<string | null>(null);
  const [packingAppId, setPackingAppId] = useState<string | null>(null);
  const [uninstallingAppId, setUninstallingAppId] = useState<string | null>(null);
  const [packResult, setPackResult] = useState<{ text: string; isWarn?: boolean } | null>(null);
  const [scaffoldOpen, setScaffoldOpen] = useState(false);
  const [installOpen, setInstallOpen] = useState(false);
  const [installPkgPath, setInstallPkgPath] = useState("");
  const [installPkgBase64, setInstallPkgBase64] = useState<string | null>(null);
  const [installFileName, setInstallFileName] = useState<string | null>(null);
  const [installScope, setInstallScope] = useState<"workspace" | "user">("workspace");
  const [installOverwrite, setInstallOverwrite] = useState(true);
  const [installingPkg, setInstallingPkg] = useState(false);
  const [installResult, setInstallResult] = useState<{ text: string; isWarn?: boolean } | null>(null);
  const [lspStatus, setLspStatus] = useState<LspStatusView | null>(null);
  const [lspUnavailable, setLspUnavailable] = useState(false);
  const [builtinFilter, setBuiltinFilter] = useState<BuiltinAppFilter>("all");
  const [enabledMap, setEnabledMap] = useState<Record<string, boolean>>(() => readAppCenterEnabledMap());
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const apiBase = normalizeBaseUrl(baseUrl);

  useEffect(() => subscribeAppCenterEnabled(() => setEnabledMap(readAppCenterEnabledMap())), []);

  const loadLspStatus = useCallback(async (): Promise<void> => {
    try {
      const res = await fetch(`${apiBase}/api/lsp/status`, { method: "GET", headers: authHeaders(authToken) });
      if (!res.ok) {
        setLspStatus(null);
        setLspUnavailable(true);
        return;
      }
      const data = (await res.json()) as { ok?: boolean; builtinProviders?: unknown[]; externalServers?: unknown[] };
      const builtinProviders = Array.isArray(data?.builtinProviders)
        ? data.builtinProviders.filter((x): x is string => typeof x === "string")
        : [];
      const externalServers = Array.isArray(data?.externalServers)
        ? (data.externalServers as LspExternalServerView[]).filter((s) => s && typeof s.id === "string")
        : [];
      setLspStatus({ builtinProviders, externalServers });
      setLspUnavailable(false);
    } catch (err) {
      console.debug("[AppCenter] LSP status unavailable:", err);
      setLspStatus(null);
      setLspUnavailable(true);
    }
  }, [apiBase, authToken]);

  const loadApps = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      let res = await fetch(`${apiBase}/api/apps`, { method: "GET", headers: authHeaders(authToken) });
      if (res.status === 404) res = await fetch(`${apiBase}/api/plugins`, { method: "GET", headers: authHeaders(authToken) });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(localizeAppApiError(errBody.error || `HTTP ${res.status}`, locale));
      }
      const data = (await res.json()) as { apps?: unknown[]; plugins?: unknown[] } | unknown[];
      const rawList = Array.isArray(data) ? data : Array.isArray(data?.apps) ? data.apps : Array.isArray(data?.plugins) ? data.plugins : [];
      setDiscoveredApps(rawList.map(normalizePluginRecord).filter((item): item is PluginListEntryView => item !== null));
    } catch (err) {
      setError(L(`应用目录暂不可用（${(err as Error).message}）`, `App catalog unavailable (${(err as Error).message})`));
    } finally {
      setLoading(false);
    }
  }, [L, apiBase, authToken]);

  useEffect(() => {
    void loadApps();
    void loadLspStatus();
  }, [loadApps, loadLspStatus]);

  const toggleTrust = async (app: PluginListEntryView): Promise<void> => {
    setBusyAppId(app.id);
    const nextTrusted = !app.trusted;
    try {
      const payload = JSON.stringify({ appId: app.id, pluginId: app.id, trusted: nextTrusted });
      let res = await fetch(`${apiBase}/api/apps/trust`, { method: "POST", headers: authHeaders(authToken), body: payload });
      if (res.status === 404) res = await fetch(`${apiBase}/api/plugins/trust`, { method: "POST", headers: authHeaders(authToken), body: payload });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(localizeAppApiError(errBody.error || `HTTP ${res.status}`, locale));
      }
      setDiscoveredApps((prev) => prev.map((item) => (item.id === app.id ? { ...item, trusted: nextTrusted } : item)));
      onNotify?.(nextTrusted ? L(`已授予应用「${app.name}」执行信任`, `Trusted app "${app.name}"`) : L(`已撤销应用「${app.name}」执行信任`, `Revoked trust for "${app.name}"`), "success");
    } catch (err) {
      onNotify?.(L(`更新信任状态失败：${(err as Error).message}`, `Failed to update trust: ${(err as Error).message}`), "error");
    } finally {
      setBusyAppId(null);
    }
  };

  const handlePackApp = async (app: PluginListEntryView): Promise<void> => {
    setPackingAppId(app.id);
    setPackResult(null);
    try {
      const res = await fetch(`${apiBase}/api/apps/pack`, {
        method: "POST",
        headers: authHeaders(authToken),
        body: JSON.stringify({ appId: app.id }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean; pkgPath?: string; sizeBytes?: number; entryCount?: number; error?: string;
      };
      if (!res.ok || body.ok === false) {
        throw new Error(localizeAppApiError(body.error || `HTTP ${res.status}`, locale));
      }
      const sizeStr = typeof body.sizeBytes === "number" ? formatBytes(body.sizeBytes) : "";
      const text = L(
        `已导出「${app.name}」应用包：${body.pkgPath ?? ".calcite/exports/"}${sizeStr ? `（${sizeStr}）` : ""}`,
        `Exported "${app.name}" package: ${body.pkgPath ?? ".calcite/exports/"}${sizeStr ? ` (${sizeStr})` : ""}`,
      );
      setPackResult({ text });
      onNotify?.(text, "success");
    } catch (err) {
      const text = L(`导出 .calcite-pkg 失败：${(err as Error).message}`, `Failed to export .calcite-pkg: ${(err as Error).message}`);
      setPackResult({ text, isWarn: true });
      onNotify?.(text, "warn");
    } finally {
      setPackingAppId(null);
    }
  };

  const handleSelectPkgFile = async (ev: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = ev.target.files?.[0];
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      setInstallPkgBase64(arrayBufferToBase64(buf));
      setInstallFileName(file.name);
      setInstallResult(null);
    } catch (err) {
      setInstallResult({ text: L(`读取应用包失败：${(err as Error).message}`, `Failed to read package: ${(err as Error).message}`), isWarn: true });
    }
  };

  const handleInstallPkg = async (): Promise<void> => {
    const trimmedPath = installPkgPath.trim();
    if (!installPkgBase64 && !trimmedPath) {
      setInstallResult({ text: L("请选择本地 .calcite-pkg 文件或填写工作区相对路径", "Pick a local .calcite-pkg file or enter a workspace-relative path"), isWarn: true });
      return;
    }
    setInstallingPkg(true);
    setInstallResult(null);
    try {
      const payload = installPkgBase64
        ? { pkgBase64: installPkgBase64, scope: installScope, overwrite: installOverwrite }
        : { pkgPath: trimmedPath, scope: installScope, overwrite: installOverwrite };
      const res = await fetch(`${apiBase}/api/apps/install-pkg`, {
        method: "POST",
        headers: authHeaders(authToken),
        body: JSON.stringify(payload),
      });
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; appId?: string; dir?: string; error?: string };
      if (!res.ok || body.ok === false) {
        throw new Error(localizeAppApiError(body.error || `HTTP ${res.status}`, locale));
      }
      const text = L(
        `已安装应用包「${body.appId ?? "app"}」${body.dir ? `（${body.dir}）` : ""}；含高危权限需手动授予信任。`,
        `Installed app "${body.appId ?? "app"}"${body.dir ? ` (${body.dir})` : ""}; grant trust manually if it requests exec/fs:write.`,
      );
      setInstallResult({ text });
      setInstallPkgBase64(null);
      setInstallFileName(null);
      setInstallPkgPath("");
      await loadApps();
      onNotify?.(text, "success");
    } catch (err) {
      const text = L(`安装 .calcite-pkg 失败：${(err as Error).message}`, `Failed to install .calcite-pkg: ${(err as Error).message}`);
      setInstallResult({ text, isWarn: true });
      onNotify?.(text, "warn");
    } finally {
      setInstallingPkg(false);
    }
  };

  const handleUninstallApp = (app: PluginListEntryView): void => {
    uninstallConfirm.ask({
      title: L(`卸载自制应用「${app.name}」`, `Uninstall "${app.name}"`),
      message: L(
        `确认从${app.kind === "workspace" ? "工作区 .calcite/apps" : "个人 ~/.calcite/apps"}永久删除「${app.name}」(${app.id}) 吗？此操作无法撤销。`,
        `Permanently remove "${app.name}" (${app.id}) from ${app.kind === "workspace" ? "workspace .calcite/apps" : "user ~/.calcite/apps"}? This cannot be undone.`,
      ),
      confirmLabel: L("确认卸载", "Uninstall"),
      cancelLabel: L("取消", "Cancel"),
      tone: "danger",
      onConfirm: async () => {
        setUninstallingAppId(app.id);
        try {
          const res = await fetch(`${apiBase}/api/apps/${encodeURIComponent(app.id)}`, {
            method: "DELETE",
            headers: authHeaders(authToken),
          });
          const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
          if (!res.ok || body.ok === false) {
            throw new Error(localizeAppApiError(body.error || `HTTP ${res.status}`, locale));
          }
          if (readActiveThemePack()?.appId === app.id) clearActiveThemePack();
          setDiscoveredApps((prev) => prev.filter((item) => item.id !== app.id));
          await loadApps();
          onNotify?.(L(`已卸载应用「${app.name}」`, `Uninstalled app "${app.name}"`), "success");
        } catch (err) {
          onNotify?.(
            L(`卸载应用失败：${(err as Error).message}`, `Failed to uninstall app: ${(err as Error).message}`),
            "error",
          );
        } finally {
          setUninstallingAppId(null);
        }
      },
    });
  };

  const handleEditAppSource = (app: PluginListEntryView): void => {
    const sourcePath = resolveWorkspaceAppSourcePath(app);
    if (!sourcePath) return;
    dispatchOpenWorkspaceFile({ path: sourcePath });
    onNotify?.(L(`已在编辑器打开 ${sourcePath}`, `Opened ${sourcePath} in Editor`), "info");
  };

  const builtinCatalog = useMemo(() => workbenchKernel.listApps(), []);
  const filterCounts = useMemo(() => {
    const core = builtinCatalog.filter((a) => a.category === "core").length;
    const editor = builtinCatalog.filter((a) => a.category === "editor").length;
    return { all: builtinCatalog.length, core, editor, tools: builtinCatalog.length - core - editor };
  }, [builtinCatalog]);
  const filteredBuiltinApps = useMemo(() => builtinCatalog.filter((a) => matchesBuiltinFilter(a.category, builtinFilter)), [builtinCatalog, builtinFilter]);

  const handleToggleBuiltinApp = (app: CalciteAppManifest, checked: boolean): void => {
    toggleBuiltinAppEnabled(app.id, checked);
    setEnabledMap(readAppCenterEnabledMap());
    const surfaceLabels = app.contributes?.surfaces?.[0]?.labels;
    const label = surfaceLabels ? pickLocale(locale, surfaceLabels.zh, surfaceLabels.en) : app.name;
    onNotify?.(checked ? L(`已启用内置应用块「${label}」`, `Enabled built-in app "${label}"`) : L(`已停用内置应用块「${label}」`, `Disabled built-in app "${label}"`), "info");
  };

  const kindLabel = (kind: CalciteAppKind): string =>
    kind === "builtin" ? L("官方内置", "Built-in") : kind === "workspace" ? L("工作区自制", "Workspace App") : L("个人自制", "User App");

  const categoryLabel = (category: CalciteAppCategory): string =>
    category === "core" ? L("核心内核", "Core Kernel")
      : category === "editor" ? L("文档编辑器", "Editor")
        : category === "tool" ? L("交互工具", "Tool")
          : category === "manager" ? L("管理中心", "Manager")
            : category === "agent" ? L("外部 Agent", "Agent Runtime") : L("原生主题", "Theme");

  return (
    <div className="plugin-manager-panel" data-testid="plugin-manager-panel">
      <div className="app-center-separation-banner" data-testid="app-center-mcp-separation-notice" role="note">
        <div className="app-center-separation-copy">
          <UiIcon name="info" size={14} />
          <span>{L("MCP 属于无头工具与外部连接协议，已与方解石应用严格分治，请在「工具与 MCP」中统一管理。", "MCP is a headless tool & connector protocol strictly separated from Calcite Apps. Manage MCP servers in Tools & MCP.")}</span>
        </div>
        {onOpenMcpCenter ? (
          <button type="button" className="btn tiny" data-testid="app-center-open-mcp-btn" onClick={onOpenMcpCenter}>
            <UiIcon name="plug" size={12} />
            <span>{L("前往工具与 MCP", "Open Tools & MCP")}</span>
          </button>
        ) : null}
      </div>

      <section className="paper-panel plugin-manager-section" data-testid="app-center-external-section">
        <div className="plugin-manager-head">
          <div>
            <span className="eyebrow">{L("方解石应用中心 · CALCITE APP SPEC V2", "CALCITE APP CENTER · APP SPEC V2")}</span>
            <h2>{L("自制与外置应用（Calcite App Spec v2）", "Custom & External Apps (Calcite App Spec v2)")}</h2>
            <p className="hint" style={{ margin: 0 }}>{L("统一管理工作区 .calcite/apps/*/calcite-app.json 自制应用、.calcite-pkg 打包分享与外部 Agent 信任授权。", "Manage workspace .calcite/apps/*/calcite-app.json apps, .calcite-pkg packaging, and execution trust allowlists.")}</p>
          </div>
          <div className="row-actions" style={{ marginTop: 0 }}>
            <button type="button" className="btn small primary" data-testid="app-center-scaffold-btn" onClick={() => setScaffoldOpen(true)}>
              <UiIcon name="sparkles" size={12} />
              <span>{L("+ 创建自制应用", "+ New Custom App")}</span>
            </button>
            <button
              type="button"
              className="btn small"
              data-testid="app-center-install-pkg-btn"
              aria-expanded={installOpen}
              onClick={() => { setInstallOpen((v) => !v); setInstallResult(null); }}
            >
              <UiIcon name="box" size={12} />
              <span>{L("导入 .calcite-pkg", "Import .calcite-pkg")}</span>
            </button>
            <button type="button" className="btn small ghost" data-testid="plugin-refresh-btn" disabled={loading} onClick={() => { void loadApps(); void loadLspStatus(); }}>
              <UiIcon name="refresh" size={12} />
              <span>{L("刷新", "Refresh")}</span>
            </button>
          </div>
        </div>

        {installOpen ? (
          <div className="app-install-pkg-box" data-testid="app-install-pkg-panel">
            <div className="app-install-pkg-row">
              <input
                className="input mono"
                data-testid="app-install-pkg-path"
                value={installPkgPath}
                onChange={(ev) => { setInstallPkgPath(ev.target.value); setInstallPkgBase64(null); setInstallFileName(null); }}
                placeholder={L("输入工作区相对路径，如 .calcite/exports/my-app-1.0.0.calcite-pkg", "Workspace-relative path, e.g. .calcite/exports/my-app-1.0.0.calcite-pkg")}
              />
              <input
                ref={fileInputRef}
                type="file"
                accept=".calcite-pkg,.zip"
                data-testid="app-install-pkg-file-input"
                style={{ display: "none" }}
                onChange={(ev) => void handleSelectPkgFile(ev)}
              />
              <button type="button" className="btn tiny" data-testid="app-install-pkg-pick-file-btn" onClick={() => fileInputRef.current?.click()}>
                {installFileName ? L(`已选：${installFileName}`, `File: ${installFileName}`) : L("选择本地文件", "Choose File")}
              </button>
              <button type="button" className="btn tiny primary" data-testid="app-install-pkg-submit-btn" disabled={installingPkg} onClick={() => void handleInstallPkg()}>
                {installingPkg ? L("安装中…", "Installing…") : L("确认安装", "Install Package")}
              </button>
            </div>
            <div className="app-install-pkg-meta">
              <div className="app-center-filter-pills" role="group" aria-label={L("安装范围", "Install Scope")}>
                <button type="button" className={`app-center-filter-btn ${installScope === "workspace" ? "is-active" : ""}`} onClick={() => setInstallScope("workspace")}>
                  {L("工作区", "Workspace")}
                </button>
                <button type="button" className={`app-center-filter-btn ${installScope === "user" ? "is-active" : ""}`} onClick={() => setInstallScope("user")}>
                  {L("个人目录", "User")}
                </button>
              </div>
              <label className="app-center-toggle-label">
                <input type="checkbox" data-testid="app-install-pkg-overwrite" checked={installOverwrite} onChange={(ev) => setInstallOverwrite(ev.target.checked)} />
                <span>{L("允许覆盖同名已安装应用", "Overwrite existing app")}</span>
              </label>
            </div>
            {installResult ? (
              <div className={`plugin-inline-notice ${installResult.isWarn ? "is-warn" : ""}`} data-testid="app-install-pkg-result" role="status">
                {installResult.text}
              </div>
            ) : null}
          </div>
        ) : null}

        {packResult ? (
          <div className={`plugin-inline-notice ${packResult.isWarn ? "is-warn" : ""}`} data-testid="app-pack-result" role="status">
            {packResult.text}
          </div>
        ) : null}

        {error ? <div className="plugin-inline-notice is-warn" data-testid="plugin-manager-error" role="alert">{error}</div> : null}

        {loading && discoveredApps.length === 0 ? (
          <p className="hint">{L("正在扫描方解石应用与运行探针…", "Scanning Calcite apps and runtime probes…")}</p>
        ) : (
          <div className="plugin-card-list" data-testid="plugin-card-list">
            {discoveredApps.map((app) => {
              const desc = pickLocale(locale, app.descriptionZh || app.description || "", app.description || app.descriptionZh || "");
              return (
                <article key={app.id} className="plugin-card" data-testid={`plugin-card-${app.id}`}>
                  <div className="plugin-card-top">
                    <div className="plugin-card-identity">
                      <strong>{app.name}</strong>
                      <span className="tag mono">v{app.version}</span>
                      <span className={`tag mono app-spec-tag ${app.apiVersion === "2" ? "is-v2" : ""}`} data-testid={`app-spec-badge-${app.id}`}>
                        Spec v{app.apiVersion}
                      </span>
                      <span className="tag">{kindLabel(app.kind)}</span>
                      {app.probe ? (
                        <span className={`plugin-probe-badge ${app.probe.available ? "is-ok" : "is-missing"}`} data-testid={`plugin-probe-${app.id}`}>
                          {app.probe.available
                            ? L(`CLI 就绪${app.probe.version ? ` · ${app.probe.version}` : ""}`, `CLI Ready${app.probe.version ? ` · ${app.probe.version}` : ""}`)
                            : L("未检测到本机 CLI", "CLI Not Detected")}
                        </span>
                      ) : null}
                    </div>
                    <div className="app-card-actions">
                      {app.hasSurfaceUi ? (
                        <button
                          type="button"
                          className="btn tiny"
                          data-testid={`app-open-surface-btn-${app.id}`}
                          onClick={() => {
                            if (onOpenCustomApp) {
                              onOpenCustomApp({
                                id: app.id,
                                name: app.name,
                                entryUiPath: normalizeAppUiEntry(app.entryUiPath),
                              });
                            } else {
                              onNotify?.(L(`「${app.name}」将在自由停靠工作台主区中打开`, `"${app.name}" opens in the dockable workspace host`), "info");
                            }
                          }}
                        >
                          <UiIcon name="layout" size={11} />
                          <span>{L("打开面板", "Open Panel")}</span>
                        </button>
                      ) : null}
                      {app.kind === "workspace" ? (
                        <button
                          type="button"
                          className="btn tiny ghost"
                          data-testid={`plugin-edit-source-${app.id}`}
                          onClick={() => handleEditAppSource(app)}
                        >
                          <UiIcon name="code" size={11} />
                          <span>{L("编辑源码", "Edit Source")}</span>
                        </button>
                      ) : null}
                      {app.kind !== "builtin" ? (
                        <button
                          type="button"
                          className="btn tiny ghost"
                          data-testid={`app-pack-btn-${app.id}`}
                          disabled={packingAppId === app.id}
                          onClick={() => void handlePackApp(app)}
                        >
                          {packingAppId === app.id ? L("打包中…", "Packing…") : L("导出 .calcite-pkg", "Export .calcite-pkg")}
                        </button>
                      ) : null}
                      {app.kind !== "builtin" && !app.builtin ? (
                        <button
                          type="button"
                          className="btn tiny warn"
                          data-testid={`plugin-uninstall-${app.id}`}
                          disabled={uninstallingAppId === app.id}
                          onClick={() => handleUninstallApp(app)}
                        >
                          {uninstallingAppId === app.id ? L("卸载中…", "Removing…") : L("卸载", "Uninstall")}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className={`btn tiny ${app.trusted ? "primary" : ""}`}
                        data-testid={`plugin-trust-toggle-${app.id}`}
                        disabled={busyAppId === app.id}
                        aria-pressed={app.trusted}
                        onClick={() => void toggleTrust(app)}
                      >
                        {busyAppId === app.id ? L("更新中…", "Saving…") : app.trusted ? L("已信任", "Trusted") : L("授予信任", "Trust App")}
                      </button>
                    </div>
                  </div>
                  {desc ? <p className="hint" style={{ margin: 0 }}>{desc}</p> : null}
                  {app.requiresMcp.length > 0 ? (
                    <div className="plugin-perm-row" data-testid={`app-requires-mcp-${app.id}`}>
                      <span className="subtle">{L("依赖 MCP：", "Requires MCP:")}</span>
                      {app.requiresMcp.map((mcpId) => (
                        <span key={mcpId} className="app-mcp-dep-badge mono">
                          <UiIcon name="plug" size={10} />
                          <span>{mcpId}</span>
                        </span>
                      ))}
                    </div>
                  ) : null}
                  <div className="plugin-perm-row">
                    <span className="mono subtle">{app.id}</span>
                    {app.permissions.map((perm) => <span key={perm} className="tag mono">{perm}</span>)}
                  </div>
                </article>
              );
            })}
            {!loading && discoveredApps.length === 0 && !error ? (
              <p className="hint">{L("尚未发现外置应用。点击上方「+ 创建自制应用」或导入 .calcite-pkg。", "No external apps discovered yet. Click \"+ New Custom App\" or import a .calcite-pkg.")}</p>
            ) : null}
          </div>
        )}
      </section>

      <section className="paper-panel plugin-manager-section" data-testid="plugin-detachable-modules">
        <div className="plugin-manager-head">
          <div>
            <span className="eyebrow">{L("内置工作台应用块 · 统一可拆卸目录", "BUILT-IN WORKBENCH APPS · MODULAR CATALOG")}</span>
            <h2>{L("内置工作台应用块（统一可拆卸目录）", "Built-in Workbench Apps (Unified Detachable Catalog)")}</h2>
            <p className="hint" style={{ margin: 0 }}>{L("全部官方工作台能力均按 Calcite App Spec v2 声明槽位与文档处理器；核心基座常驻，文档编辑器与工具模块支持按需启停。", "All native workbench modules declare surfaces and handlers via Calcite App Spec v2. Core kernel apps stay active; editors and tools can be toggled on demand.")}</p>
          </div>
          <div className="app-center-filter-pills" role="tablist" aria-label={L("内置应用分类筛选", "Filter Built-in Apps")} data-testid="app-center-filter-pills">
            {(
              [
                ["all", L("全部", "All"), filterCounts.all],
                ["core", L("核心内核", "Core Kernel"), filterCounts.core],
                ["editor", L("文档编辑器", "Editors"), filterCounts.editor],
                ["tools", L("工具与管理器", "Tools & Managers"), filterCounts.tools],
              ] as const
            ).map(([key, label, count]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={builtinFilter === key}
                data-testid={`app-center-filter-${key}`}
                className={`app-center-filter-btn ${builtinFilter === key ? "is-active" : ""}`}
                onClick={() => setBuiltinFilter(key)}
              >
                <span>{label}</span>
                <span className="app-center-filter-count">{count}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="app-center-builtin-grid" data-testid="app-center-builtin-grid">
          {filteredBuiltinApps.map((app) => {
            const surface = app.contributes?.surfaces?.[0];
            const displayName = surface?.labels ? pickLocale(locale, surface.labels.zh, surface.labels.en) : app.name;
            const desc = pickLocale(locale, app.descriptionZh || app.description || "", app.description || app.descriptionZh || "");
            const enabled = enabledMap[app.id] !== false;
            return (
              <article key={app.id} className={`app-center-builtin-card ${enabled ? "" : "is-disabled"}`} data-testid={`builtin-app-card-${app.id}`}>
                <div className="app-center-builtin-top">
                  <div className="app-center-builtin-title">
                    <span className="app-center-builtin-icon"><UiIcon name={iconForApp(app)} size={14} /></span>
                    <div className="app-center-builtin-name-wrap">
                      <strong>{displayName}</strong>
                      <span className="mono subtle">{app.id}</span>
                    </div>
                  </div>
                  <div className="app-center-builtin-controls">
                    {!app.detachable ? (
                      app.id === "builtin:assistant-brain" || app.id === "builtin:mission-room" ? (
                        <span
                          className="app-center-core-badge"
                          data-testid={`builtin-app-core-badge-${app.id}`}
                          title={L("核心内置能力（内核保留，入口显隐可调）", "Core capability (kernel retained; entry visibility toggleable)")}
                        >
                          {L("核心能力 · 入口可调", "Core Capability · Entry Toggle")}
                        </span>
                      ) : (
                        <span
                          className="app-center-core-badge"
                          data-testid={`builtin-app-core-badge-${app.id}`}
                          data-readonly="true"
                          title={L("核心工作台基座（常驻只读，不可卸载）", "Core workbench kernel (read-only, always active)")}
                        >
                          {L("核心内核 · 常驻", "Core Kernel · Always On")}
                        </span>
                      )
                    ) : (
                      <label className="app-center-toggle-label">
                        <input type="checkbox" data-testid={`builtin-app-toggle-${app.id}`} checked={enabled} onChange={(ev) => handleToggleBuiltinApp(app, ev.target.checked)} />
                        <span>{enabled ? L("已启用", "On") : L("已停用", "Off")}</span>
                      </label>
                    )}
                    {app.id === "builtin:assistant-brain" ? (
                      <label className="app-center-toggle-label" title={L("控制工作台右侧 AI 助手入口显隐", "Toggle AI Assistant right dock entry visibility")}>
                        <input type="checkbox" data-testid="module-toggle-assistant-dock" checked={enabled} onChange={(ev) => handleToggleBuiltinApp(app, ev.target.checked)} />
                        <span>{L("右侧入口", "Dock Entry")}</span>
                      </label>
                    ) : null}
                    {app.id === "builtin:mission-room" ? (
                      <label className="app-center-toggle-label" title={L("控制侧栏任务作战室入口显隐", "Toggle Mission Room sidebar entry visibility")}>
                        <input type="checkbox" data-testid="module-toggle-mission-room" checked={enabled} onChange={(ev) => handleToggleBuiltinApp(app, ev.target.checked)} />
                        <span>{L("侧栏入口", "Sidebar Entry")}</span>
                      </label>
                    ) : null}
                  </div>
                </div>
                {desc ? <p className="hint app-center-builtin-desc">{desc}</p> : null}
                <div className="plugin-perm-row">
                  <span className="tag">{categoryLabel(app.category)}</span>
                  {surface ? <span className="tag mono">{L("槽位", "slot")}: {surface.defaultSlot}</span> : null}
                  {app.contributes?.documentHandlers?.length ? (
                    <span className="tag mono">{app.contributes.documentHandlers.length} {L("处理器", "handler(s)")}</span>
                  ) : null}
                </div>
              </article>
            );
          })}
        </div>
      </section>

      <section className="paper-panel plugin-manager-section" data-testid="app-center-lsp-section">
        <div className="plugin-manager-head">
          <div>
            <span className="eyebrow">{L("开放标准语义引擎 · OPEN LSP (STAGE K3)", "OPEN-STANDARD SEMANTIC ENGINE · LSP (STAGE K3)")}</span>
            <h2>{L("开放标准 LSP 代码理解引擎（Stage K3）", "Open-Standard LSP Semantic Engine (Stage K3)")}</h2>
            <p className="hint" style={{ margin: 0 }}>{L("零外部依赖内置 TypeScript/JSON/Markdown 实时诊断、悬停与跳转，并可按需接入本机标准 stdio LSP 服务器。", "Zero-install built-in TypeScript/JSON/Markdown diagnostics, hover, and jump-to-definition, plus optional local stdio LSP servers.")}</p>
          </div>
        </div>

        {lspUnavailable || !lspStatus ? (
          <p className="hint" data-testid="app-center-lsp-offline" style={{ margin: 0 }}>
            {L("当前引擎未启用 /api/lsp/status 接口或暂离线；启用后将自动展示内置与本机 LSP 服务器探针。", "Daemon /api/lsp/status endpoint is currently offline; built-in and external LSP probes appear automatically once connected.")}
          </p>
        ) : (
          <div className="app-lsp-grid">
            {lspStatus.builtinProviders.map((providerId) => {
              const meta = BUILTIN_LSP_LABELS[providerId] ?? { zh: providerId, en: providerId };
              return (
                <article key={providerId} className="app-lsp-card" data-testid={`lsp-builtin-${providerId}`}>
                  <div className="app-lsp-card-top">
                    <strong>{L(meta.zh, meta.en)}</strong>
                    <span className="plugin-probe-badge is-ok">{L("内置已就绪", "Built-in Ready")}</span>
                  </div>
                  <span className="mono subtle">builtin-lsp:{providerId}</span>
                </article>
              );
            })}
            {lspStatus.externalServers.map((srv) => (
              <article key={srv.id} className="app-lsp-card" data-testid={`lsp-external-${srv.id}`}>
                <div className="app-lsp-card-top">
                  <strong>{srv.id}</strong>
                  <span className={`plugin-probe-badge ${srv.available ? "is-ok" : "is-missing"}`}>
                    {srv.running ? L("运行中", "Running") : srv.available ? L("已检测", "Detected") : L("未安装", "Not Installed")}
                  </span>
                </div>
                <div className="plugin-perm-row">
                  <span className="mono subtle">{srv.command}</span>
                  {srv.languages.map((lang) => <span key={lang} className="tag mono">{lang}</span>)}
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      <AppScaffoldModal
        open={scaffoldOpen}
        baseUrl={apiBase}
        authToken={authToken}
        onClose={() => setScaffoldOpen(false)}
        onCreated={() => void loadApps()}
        onOpenCustomApp={onOpenCustomApp}
        onNotify={onNotify}
      />
      {uninstallConfirm.dialog}
    </div>
  );
}
