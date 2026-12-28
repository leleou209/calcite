/**
 * 设置页 · 工具与 MCP 仓库（内置工具 / MCP 服务器 / 应用 CLI 套件三来源目录）。
 *
 * Thin orchestration shell composing split panes under `../features/tools/*`.
 * Preserves 100% of exports and `data-testid`s.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { McpServerConfig } from "../types.ts";
import "../styles/tools-folder-tree.css";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import type { ToolsSourceTab } from "../lib/cli-tools-helper.ts";
import { SettingsSubnavLayout, type SettingsSubnavItem } from "./SettingsSubnavLayout.tsx";
import { useConfirmDialog } from "./ConfirmAction.tsx";
import {
  BuiltinToolsDetailPane,
  CATEGORY_ORDER,
  CliDetailSummaryPane,
  CliKitWizardPane,
  CliToolKitsPane,
  DesktopGuardrailsPane,
  McpConfigPanels,
  McpServersPane,
  SelectedToolInspectorPane,
  WEB_SEARCH_PROVIDER_DEFAULTS,
  emptyMcpForm,
  formatMcpArgs,
  groupBuiltinToolsByCategory,
  humanizeMcpError,
  importWorkspaceMcpConfigFile,
  localizeBuiltinTool,
  localizeMcpPreset,
  notifyMcpChanged,
  splitMcpArgs as splitMcpArgsImpl,
  useCliKitController,
  useToolsDesktopDual,
  type BuiltinToolItem,
  type McpFormState,
  type McpPresetItem,
  type ToolsListResponse,
  type ToolsMcpMenuProps,
} from "../features/tools/index.ts";

export const CALCITE_MCP_CHANGED_EVENT = "calcite:mcp-changed";
export { formatMcpArgs, humanizeMcpError };
export type { ToolsMcpMenuProps };

/** 将命令行参数字符串拆分为数组（支持引号包裹含空格参数）。 */
export function splitMcpArgs(raw: string): string[] {
  return splitMcpArgsImpl(raw);
}

/** 将参数数组格式化为可编辑字符串（含空格的参数自动加引号）。 */

export function ToolsMcpMenu({ transport, baseUrl, authToken, onNotify, onOpenAssistant }: ToolsMcpMenuProps) {
  const [locale] = useLocale();
  const confirm = useConfirmDialog();
  const [sourceTab, setSourceTab] = useState<ToolsSourceTab>("mcp");
  const [data, setData] = useState<ToolsListResponse>({
    builtinTools: [],
    presets: [],
    mcpServers: [],
    cliToolKits: [],
  });
  const [loading, setLoading] = useState(true);
  const [addOpen, setAddOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importJson, setImportJson] = useState("");
  const [importError, setImportError] = useState<string | null>(null);
  const [importingConfig, setImportingConfig] = useState(false);
  const [importConfigResult, setImportConfigResult] = useState<{ text: string; isWarn?: boolean } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [showBuiltins, setShowBuiltins] = useState(true);
  const [collapsedBuiltinKits, setCollapsedBuiltinKits] = useState<Record<string, boolean>>({});
  const [expandedMcpFolders, setExpandedMcpFolders] = useState<Record<string, boolean>>({});
  const [collapsedCliCatFolders, setCollapsedCliCatFolders] = useState<Record<string, boolean>>({});
  const [expandedCliKitFolders, setExpandedCliKitFolders] = useState<Record<string, boolean>>({});
  const [selectedCliKitId, setSelectedCliKitId] = useState<string | null>(null);
  const [treeSearch, setTreeSearch] = useState("");
  const [form, setForm] = useState<McpFormState>(() => emptyMcpForm());
  const selfNotifyTsRef = useRef(0);

  const emitToolsChanged = useCallback((): void => {
    selfNotifyTsRef.current = Date.now();
    notifyMcpChanged();
  }, []);

  const loadRef = useRef<() => Promise<void>>(async () => {});
  const desktopDual = useToolsDesktopDual({
    transport,
    locale,
    load: () => loadRef.current(),
    setData,
    setAddOpen,
    setImportOpen,
    setSelectedCliKitId,
    emitToolsChanged,
    onNotify,
  });

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const res = await transport.rpc<ToolsListResponse>("tools.list", {});
      setData({
        builtinTools: res.builtinTools ?? [],
        presets: res.presets ?? [],
        mcpServers: res.mcpServers ?? [],
        cliToolKits: res.cliToolKits ?? [],
      });
      if (res.desktopControl) desktopDual.setDesktopDraft(res.desktopControl);
      void desktopDual.loadDesktopStatus();
    } catch (err) {
      onNotify?.(pickLocale(locale, `加载工具目录失败：${(err as Error).message}`, `Failed to load tools: ${(err as Error).message}`), "error");
    } finally {
      setLoading(false);
    }
  }, [transport, onNotify, locale]);
  loadRef.current = load;

  useEffect(() => {
    void load();
    const onDesktopStatusChanged = (event: Event): void => {
      const detail = (event as CustomEvent<{ emergencyStopped?: boolean; enabled?: boolean }>).detail;
      desktopDual.setDesktopStatus((prev) =>
        prev
          ? {
              ...prev,
              ...(typeof detail?.emergencyStopped === "boolean" ? { emergencyStopped: detail.emergencyStopped } : {}),
              ...(typeof detail?.enabled === "boolean" ? { enabled: detail.enabled } : {}),
            }
          : prev,
      );
    };
    const onMcpChanged = (): void => {
      if (Date.now() - selfNotifyTsRef.current < 400) return;
      void load();
    };
    window.addEventListener("calcite:desktop-status-changed", onDesktopStatusChanged);
    window.addEventListener(CALCITE_MCP_CHANGED_EVENT, onMcpChanged);
    const offEstop = window.calciteDesktop?.onDesktopEmergencyStop?.(() => {
      void desktopDual.loadDesktopStatus();
    });
    return () => {
      window.removeEventListener("calcite:desktop-status-changed", onDesktopStatusChanged);
      window.removeEventListener(CALCITE_MCP_CHANGED_EVENT, onMcpChanged);
      offEstop?.();
    };
  }, [load, desktopDual.loadDesktopStatus]);

  const cliKits = data.cliToolKits ?? [];
  const cli = useCliKitController({
    transport,
    locale,
    sourceTab,
    setSourceTab,
    cliKits,
    selectedCliKitId,
    setSelectedCliKitId,
    setBusyId,
    load,
    emitToolsChanged,
    onNotify,
    onOpenAssistant,
  });

  const groupedBuiltinTools = useMemo(
    () => groupBuiltinToolsByCategory(data.builtinTools),
    [data.builtinTools],
  );

  const addFromPreset = async (preset: McpPresetItem): Promise<void> => {
    const localized = localizeMcpPreset(preset, locale);
    setBusyId(preset.id);
    try {
      const saved = await transport.rpc<McpServerConfig>("tools.upsert_mcp", {
        id: preset.id,
        name: localized.name,
        transport: preset.transport,
        ...(preset.builtinKind ? { builtinKind: preset.builtinKind } : {}),
        ...(preset.webSearch ? { webSearch: preset.webSearch } : {}),
        ...(preset.command ? { command: preset.command, args: preset.args ?? [] } : {}),
        ...(preset.url ? { url: preset.url } : {}),
        description: localized.description,
        enabled: true,
      });
      await load();
      notifyMcpChanged();
      if (preset.transport === "builtin" && saved) {
        startEditServer(saved);
      }
      onNotify?.(
        pickLocale(locale, `已添加 MCP 服务器「${localized.name}」`, `Added MCP server "${localized.name}"`),
        "success",
      );
    } catch (err) {
      onNotify?.(
        pickLocale(locale, `添加失败：${(err as Error).message}`, `Failed to add server: ${(err as Error).message}`),
        "error",
      );
    } finally {
      setBusyId(null);
    }
  };

  const startEditServer = (srv: McpServerConfig): void => {
    setSourceTab("mcp");
    desktopDual.setDualEditor(null);
    setEditingId(srv.id);
    const ws = srv.webSearch;
    const provider = ws?.provider ?? "tavily";
    setForm({
      ...emptyMcpForm(srv.transport),
      id: srv.id,
      name: srv.name,
      transport: srv.transport,
      command: srv.command ?? "",
      argsText: formatMcpArgs(srv.args ?? []),
      url: srv.url ?? "",
      description: srv.description ?? "",
      webSearchProvider: provider,
      webSearchEndpoint: ws?.endpoint ?? WEB_SEARCH_PROVIDER_DEFAULTS[provider],
      webSearchApiKey: "",
      webSearchApiKeyMask: ws?.apiKeyMask,
      webSearchHasApiKey: Boolean(ws?.hasApiKey),
      webSearchClearApiKey: false,
      webSearchAuthMode: ws?.authMode ?? "auto",
      webSearchAuthHeaderName: ws?.authHeaderName ?? "",
      webSearchMaxResults: ws?.defaultMaxResults ?? 5,
      webSearchDepth: ws?.searchDepth ?? "basic",
      webSearchIncludeAnswer: ws?.includeAnswer !== false,
    });
    setFormError(null);
    setImportOpen(false);
    setAddOpen(true);
  };

  const submitCustom = async (): Promise<void> => {
    const trimmedName = form.name.trim();
    if (!trimmedName) {
      const msg = pickLocale(locale, "请填写 MCP 服务器名称", "Enter an MCP server name");
      setFormError(msg);
      onNotify?.(msg, "warn");
      return;
    }
    if (form.transport === "stdio") {
      if (!form.command.trim()) {
        const msg = pickLocale(locale, "请输入启动命令，例如 npx 或 python", "Enter a launch command, e.g. npx or python");
        setFormError(msg);
        onNotify?.(msg, "warn");
        return;
      }
    } else if (form.transport === "builtin") {
      const trimmedEndpoint = form.webSearchEndpoint.trim();
      let validEndpoint = false;
      if (/^https?:\/\//i.test(trimmedEndpoint)) {
        try {
          const parsed = new URL(trimmedEndpoint);
          validEndpoint = (parsed.protocol === "http:" || parsed.protocol === "https:") && Boolean(parsed.hostname);
        } catch {
          validEndpoint = false;
        }
      }
      if (!validEndpoint) {
        const msg = pickLocale(locale, "请输入以 http:// 或 https:// 开头的 Web Search API 地址", "Enter a Web Search API endpoint starting with http:// or https://");
        setFormError(msg);
        onNotify?.(msg, "warn");
        return;
      }
    } else {
      const trimmedUrl = form.url.trim();
      let validHttpUrl = false;
      if (/^https?:\/\//i.test(trimmedUrl)) {
        try {
          const parsed = new URL(trimmedUrl);
          validHttpUrl = (parsed.protocol === "http:" || parsed.protocol === "https:") && Boolean(parsed.hostname);
        } catch {
          validHttpUrl = false;
        }
      }
      if (!validHttpUrl) {
        const msg = pickLocale(locale, "请输入以 http:// 或 https:// 开头的服务地址", "Enter a server URL starting with http:// or https://");
        setFormError(msg);
        onNotify?.(msg, "warn");
        return;
      }
    }
    setFormError(null);
    setBusyId("custom");
    try {
      const args = splitMcpArgs(form.argsText);
      const targetId = editingId ?? (form.id.trim() || undefined);
      const existing = editingId ? data.mcpServers.find((s) => s.id === editingId) : undefined;
      await transport.rpc("tools.upsert_mcp", {
        id: targetId,
        name: trimmedName,
        transport: form.transport,
        ...(form.transport === "builtin"
          ? {
              builtinKind: "web_search",
              webSearch: {
                provider: form.webSearchProvider,
                endpoint: form.webSearchEndpoint.trim(),
                ...(form.webSearchApiKey.trim() ? { apiKey: form.webSearchApiKey.trim() } : {}),
                ...(form.webSearchClearApiKey ? { clearApiKey: true } : {}),
                authMode: form.webSearchAuthMode,
                ...(form.webSearchAuthHeaderName.trim() ? { authHeaderName: form.webSearchAuthHeaderName.trim() } : {}),
                defaultMaxResults: Math.max(1, Math.min(20, Math.round(form.webSearchMaxResults || 5))),
                searchDepth: form.webSearchDepth,
                includeAnswer: form.webSearchIncludeAnswer,
              },
            }
          : form.transport === "stdio"
            ? { command: form.command.trim(), args }
            : { url: form.url.trim() }),
        description: form.description.trim() || undefined,
        enabled: existing ? existing.enabled : true,
      });
      const wasEditing = Boolean(editingId);
      setAddOpen(false);
      setEditingId(null);
      setFormError(null);
      setForm(emptyMcpForm());
      await load();
      notifyMcpChanged();
      onNotify?.(
        wasEditing
          ? pickLocale(locale, `已更新 MCP 服务器「${trimmedName}」`, `Updated MCP server "${trimmedName}"`)
          : pickLocale(locale, "已保存自定义 MCP 服务器", "Saved custom MCP server"),
        "success",
      );
    } catch (err) {
      const msg = pickLocale(locale, `保存失败：${(err as Error).message}`, `Failed to save: ${(err as Error).message}`);
      setFormError(msg);
      onNotify?.(msg, "error");
    } finally {
      setBusyId(null);
    }
  };

  const submitImport = async (): Promise<void> => {
    const raw = importJson.trim();
    if (!raw) {
      const msg = pickLocale(locale, "请先粘贴 mcp.json 内容", "Paste mcp.json content first");
      setImportError(msg);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      const msg = pickLocale(locale, `JSON 格式错误，无法解析：${(err as Error).message}`, `Invalid JSON: ${(err as Error).message}`);
      setImportError(msg);
      return;
    }
    const mcpServers =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>).mcpServers
        : undefined;
    if (!mcpServers || typeof mcpServers !== "object" || Array.isArray(mcpServers)) {
      const msg = pickLocale(
        locale,
        "格式无效：根对象必须包含 mcpServers 对象字段（如 { \"mcpServers\": { ... } }）",
        'Invalid format: root object must contain an "mcpServers" map (e.g. { "mcpServers": { ... } })',
      );
      setImportError(msg);
      return;
    }
    if (Object.keys(mcpServers as Record<string, unknown>).length === 0) {
      const msg = pickLocale(locale, "mcpServers 为空，未检测到可导入的 MCP 服务器配置", "mcpServers is empty; no servers found to import");
      setImportError(msg);
      return;
    }
    setImportError(null);
    setBusyId("import");
    try {
      const res = await transport.rpc<{ imported: McpServerConfig[]; skipped: string[] }>("tools.import_mcp_json", {
        rawJson: importJson,
      });
      if (!res || res.imported.length === 0) {
        const msg = pickLocale(
          locale,
          "未导入任何有效 MCP 服务器，请检查每项配置是否包含 command 或 url",
          "No valid MCP servers imported; check that each entry specifies command or url",
        );
        setImportError(msg);
        onNotify?.(msg, "warn");
        return;
      }
      setImportOpen(false);
      setImportJson("");
      setImportError(null);
      await load();
      notifyMcpChanged();
      onNotify?.(
        pickLocale(locale, `成功导入 ${res.imported.length} 个 MCP 服务器`, `Imported ${res.imported.length} MCP server(s)`),
        "success",
      );
    } catch (err) {
      const msg = pickLocale(locale, `导入失败：${(err as Error).message}`, `Import failed: ${(err as Error).message}`);
      setImportError(msg);
      onNotify?.(msg, "error");
    } finally {
      setBusyId(null);
    }
  };

  const importWorkspaceMcpConfig = async (): Promise<void> => {
    setImportingConfig(true);
    setImportConfigResult(null);
    try {
      const res = await importWorkspaceMcpConfigFile({ baseUrl, authToken, locale });
      setImportConfigResult({ text: res.message });
      await load();
      emitToolsChanged();
      onNotify?.(res.message, "success");
    } catch (err) {
      const msg = pickLocale(locale, `导入 MCP 配置文件失败：${(err as Error).message}`, `Failed to import MCP config file: ${(err as Error).message}`);
      setImportConfigResult({ text: msg, isWarn: true });
      onNotify?.(msg, "warn");
    } finally {
      setImportingConfig(false);
    }
  };

  const toggleServer = async (srv: McpServerConfig): Promise<void> => {
    setBusyId(srv.id);
    try {
      await transport.rpc("tools.toggle_mcp", { id: srv.id, enabled: !srv.enabled });
      await load();
      notifyMcpChanged();
    } catch (err) {
      onNotify?.(pickLocale(locale, `切换失败：${(err as Error).message}`, `Toggle failed: ${(err as Error).message}`), "error");
    } finally {
      setBusyId(null);
    }
  };

  const testServer = async (srv: McpServerConfig): Promise<void> => {
    setBusyId(srv.id);
    try {
      const res = await transport.rpc<{ ok: boolean; tools: Array<{ name: string }>; durationMs: number; error?: string }>("tools.test_mcp", { id: srv.id, timeoutMs: 8000 });
      await load();
      notifyMcpChanged();
      if (res.ok) {
        onNotify?.(pickLocale(locale, `「${srv.name}」连接成功，发现 ${res.tools.length} 个工具（${res.durationMs}ms）`, `"${srv.name}" connected — discovered ${res.tools.length} tool(s) (${res.durationMs}ms)`), "success");
      } else {
        onNotify?.(pickLocale(locale, `「${srv.name}」连接失败：${res.error ?? "未知错误"}`, `"${srv.name}" connection failed: ${res.error ?? "Unknown error"}`), "warn");
      }
    } catch (err) {
      onNotify?.(pickLocale(locale, `探测失败：${(err as Error).message}`, `Probe failed: ${(err as Error).message}`), "error");
    } finally {
      setBusyId(null);
    }
  };

  const removeServer = async (srv: McpServerConfig): Promise<void> => {
    setBusyId(srv.id);
    try {
      await transport.rpc("tools.remove_mcp", { id: srv.id });
      await load();
      emitToolsChanged();
      onNotify?.(pickLocale(locale, `已移除 MCP「${srv.name}」`, `Removed MCP "${srv.name}"`), "info");
    } catch (err) {
      onNotify?.(pickLocale(locale, `移除失败：${(err as Error).message}`, `Remove failed: ${(err as Error).message}`), "error");
    } finally {
      setBusyId(null);
    }
  };


  const installedIds = useMemo(() => new Set(data.mcpServers.map((s) => s.id)), [data.mcpServers]);
  const searchNeedle = treeSearch.trim().toLowerCase();

  const filteredBuiltinGroups = useMemo(() => {
    if (!searchNeedle) return groupedBuiltinTools;
    return groupedBuiltinTools
      .map((g) => ({
        ...g,
        items: g.items.filter((t) => {
          const disp = localizeBuiltinTool(t, locale);
          return `${t.id} ${disp.name} ${disp.summary} ${t.humanNote ?? ""}`.toLowerCase().includes(searchNeedle);
        }),
      }))
      .filter((g) => g.items.length > 0);
  }, [groupedBuiltinTools, searchNeedle, locale]);

  const filteredMcpServers = useMemo(() => {
    if (!searchNeedle) return data.mcpServers;
    return data.mcpServers.filter((srv) => {
      const toolsStr = (srv.cachedTools ?? []).map((t) => `${t.name} ${t.description ?? ""}`).join(" ");
      return `${srv.id} ${srv.name} ${srv.description ?? ""} ${toolsStr}`.toLowerCase().includes(searchNeedle);
    });
  }, [data.mcpServers, searchNeedle]);

  const filteredCliGroups = useMemo(() => {
    if (!searchNeedle) return cli.groupedCliKits;
    return cli.groupedCliKits
      .map((g) => ({
        ...g,
        kits: g.kits.filter((kit) => {
          const cmdsStr = (kit.commands ?? []).map((c) => `${c.name} ${c.description ?? ""}`).join(" ");
          return `${kit.id} ${kit.name} ${kit.command} ${kit.description ?? ""} ${cmdsStr}`.toLowerCase().includes(searchNeedle);
        }),
      }))
      .filter((g) => g.kits.length > 0);
  }, [cli.groupedCliKits, searchNeedle]);

  const navItems: SettingsSubnavItem<ToolsSourceTab>[] = [
    {
      id: "builtin",
      label: pickLocale(locale, "内置工具", "Built-in Tools"),
      description: pickLocale(locale, `${groupedBuiltinTools.length} 文件夹 · 含桌面护栏`, `${groupedBuiltinTools.length} folders · guardrails`),
      icon: "wrench",
      badge: data.builtinTools.length,
    },
    {
      id: "mcp",
      label: "MCP",
      description: pickLocale(locale, "外部协议套件与工具发现", "External MCP server kits"),
      icon: "plug",
      badge: data.mcpServers.length,
    },
    {
      id: "cli",
      label: "CLI",
      description: pickLocale(locale, "管理应用 CLI · 助手协作", "App CLI kits · Assistant"),
      icon: "terminal",
      badge: cliKits.length,
    },
  ];

  const renderMcpCardError = (srv: McpServerConfig): ReactNode => {
    if (srv.lastStatus !== "error" || !srv.lastError) return null;
    const friendly = humanizeMcpError(srv.lastError, locale);
    return (
      <div
        className="form-error mcp-error-box"
        data-testid={`mcp-card-error-${srv.id}`}
        role="alert"
        style={{ marginLeft: 22 }}
      >
        <div style={{ fontWeight: 600 }}>{friendly.summary}</div>
        <div className="mono" style={{ fontSize: 10.5, opacity: 0.86 }}>
          {pickLocale(locale, "原始详情：", "Details: ")}
          {friendly.detail}
        </div>
      </div>
    );
  };

  const renderInspector = (expectedSource: ToolsSourceTab) => (
    <SelectedToolInspectorPane
      locale={locale}
      expectedSource={expectedSource}
      dualEditor={desktopDual.dualEditor}
      dualSaving={desktopDual.dualSaving}
      onChange={desktopDual.setDualEditor}
      onReset={desktopDual.resetDualEditorToDefault}
      onSave={desktopDual.saveDualEditor}
    />
  );

  const selectedCliKit = cliKits.find((k) => k.id === selectedCliKitId) ?? null;

  const slotMap: Record<ToolsSourceTab, { main: ReactNode; subTop: ReactNode; subBottom: ReactNode }> = {
    builtin: {
      main: (
        <BuiltinToolsDetailPane
          locale={locale}
          builtinCount={data.builtinTools.length}
          treeSearch={treeSearch}
          setTreeSearch={setTreeSearch}
          showBuiltins={showBuiltins}
          setShowBuiltins={setShowBuiltins}
          groupedBuiltinTools={groupedBuiltinTools}
          filteredBuiltinGroups={filteredBuiltinGroups}
          collapsedBuiltinKits={collapsedBuiltinKits}
          setCollapsedBuiltinKits={setCollapsedBuiltinKits}
          dualEditor={desktopDual.dualEditor}
          openBuiltinDualEditor={desktopDual.openBuiltinDualEditor}
        />
      ),
      subTop: renderInspector("builtin"),
      subBottom: (
        <DesktopGuardrailsPane
          locale={locale}
          desktopDraft={desktopDual.desktopDraft}
          desktopStatus={desktopDual.desktopStatus}
          desktopBusy={desktopDual.desktopBusy}
          setDesktopDraft={desktopDual.setDesktopDraft}
          saveDesktopSettings={desktopDual.saveDesktopSettings}
          triggerEmergencyStop={desktopDual.triggerEmergencyStop}
          resetEmergencyStop={desktopDual.resetEmergencyStop}
        />
      ),
    },
    mcp: {
      main: (
        <McpServersPane
          locale={locale}
          data={data}
          loading={loading}
          treeSearch={treeSearch}
          setTreeSearch={setTreeSearch}
          filteredMcpServers={filteredMcpServers}
          expandedMcpFolders={expandedMcpFolders}
          setExpandedMcpFolders={setExpandedMcpFolders}
          importOpen={importOpen}
          setImportOpen={setImportOpen}
          setImportError={setImportError}
          importingConfig={importingConfig}
          importConfigResult={importConfigResult}
          onImportWorkspaceConfig={importWorkspaceMcpConfig}
          addOpen={addOpen}
          setAddOpen={setAddOpen}
          editingId={editingId}
          setEditingId={setEditingId}
          setFormError={setFormError}
          setForm={setForm}
          busyId={busyId}
          dualEditor={desktopDual.dualEditor}
          startEditServer={startEditServer}
          toggleServer={toggleServer}
          testServer={testServer}
          removeServer={removeServer}
          openMcpDualEditor={desktopDual.openMcpDualEditor}
          confirm={confirm}
          renderCardError={renderMcpCardError}
        />
      ),
      subTop: renderInspector("mcp"),
      subBottom: (
        <McpConfigPanels
          locale={locale}
          importOpen={importOpen}
          setImportOpen={setImportOpen}
          importJson={importJson}
          setImportJson={setImportJson}
          importError={importError}
          setImportError={setImportError}
          submitImport={submitImport}
          addOpen={addOpen}
          setAddOpen={setAddOpen}
          editingId={editingId}
          setEditingId={setEditingId}
          form={form}
          setForm={setForm}
          formError={formError}
          setFormError={setFormError}
          submitCustom={submitCustom}
          busyId={busyId}
          presets={data.presets}
          installedIds={installedIds}
          addFromPreset={addFromPreset}
        />
      ),
    },
    cli: {
      main: (
        <CliToolKitsPane
          locale={locale}
          loading={loading}
          cliKits={cliKits}
          treeSearch={treeSearch}
          setTreeSearch={setTreeSearch}
          filteredCliGroups={filteredCliGroups}
          collapsedCliCatFolders={collapsedCliCatFolders}
          setCollapsedCliCatFolders={setCollapsedCliCatFolders}
          expandedCliKitFolders={expandedCliKitFolders}
          setExpandedCliKitFolders={setExpandedCliKitFolders}
          selectedCliKitId={selectedCliKitId}
          setSelectedCliKitId={setSelectedCliKitId}
          setCliAddOpen={() => {}}
          setCliAddMode={cli.setCliAddMode}
          resetCliForm={cli.resetCliForm}
          startEditCliKit={cli.startEditCliKit}
          toggleCliKit={cli.toggleCliKit}
          testCliKit={cli.testCliKit}
          removeCliKit={cli.removeCliKit}
          handoffCliToAssistant={cli.handoffCliToAssistant}
          openCliDualEditor={desktopDual.openCliDualEditor}
          busyId={busyId}
          dualEditor={desktopDual.dualEditor}
          confirm={confirm}
        />
      ),
      subTop: (
        <CliKitWizardPane
          locale={locale}
          cliEditingId={cli.cliEditingId}
          cliAddMode={cli.cliAddMode}
          setCliAddMode={cli.setCliAddMode}
          cliFormError={cli.cliFormError}
          setCliFormError={cli.setCliFormError}
          resetCliForm={cli.resetCliForm}
          discoveringApps={cli.discoveringApps}
          discoverLocalApps={cli.discoverLocalApps}
          appFilter={cli.appFilter}
          setAppFilter={cli.setAppFilter}
          filteredDiscoveredApps={cli.filteredDiscoveredApps}
          cliAssistForm={cli.cliAssistForm}
          setCliAssistForm={cli.setCliAssistForm}
          handoffCliToAssistant={cli.handoffCliToAssistant}
          cliForm={cli.cliForm}
          setCliForm={cli.setCliForm}
          busyId={busyId}
          submitCliKit={cli.submitCliKit}
        />
      ),
      subBottom:
        desktopDual.dualEditor && desktopDual.dualEditor.sourceKind === "cli"
          ? renderInspector("cli")
          : <CliDetailSummaryPane locale={locale} selectedCliKit={selectedCliKit} />,
    },
  };
  const activeSlots = slotMap[sourceTab];

  return (
    <div className="tools-mcp-center" data-testid="tools-mcp-center">
      <SettingsSubnavLayout
        testId="tools-source-tabs"
        navTitle={pickLocale(locale, "工具来源菜单", "Tool Sources")}
        navAriaLabel={pickLocale(locale, "工具来源分类", "Tool Source Categories")}
        items={navItems}
        activeId={sourceTab}
        onSelect={(next: ToolsSourceTab) => { setSourceTab(next); setTreeSearch(""); }}
        main={activeSlots.main}
        subTop={activeSlots.subTop}
        subBottom={activeSlots.subBottom}
        sidebarFooter={
          <div style={{ display: "grid", gap: 4 }}>
            <div className="hint" style={{ margin: 0, fontSize: 11 }}>
              {pickLocale(locale, `内置 ${data.builtinTools.length} · MCP ${data.mcpServers.length} · CLI ${cliKits.length}`, `Built-in ${data.builtinTools.length} · MCP ${data.mcpServers.length} · CLI ${cliKits.length}`)}
            </div>
            <div className="hint mono" style={{ margin: 0, fontSize: 10 }}>~/.calcite/agent/tools-mcp.json</div>
          </div>
        }
      />
      {confirm.dialog}
    </div>
  );
}
