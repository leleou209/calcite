/**
 * U08 · McpServersPane —— MCP 服务套件文件夹树、JSON 导入、自定义表单与精选预设。
 */
import { useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import type { McpServerConfig, McpToolInfo, WebSearchAuthMode, WebSearchProviderPreset } from "../../types.ts";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import type { UseConfirmDialogResult } from "../../components/ConfirmAction.tsx";
import { UiIcon } from "../../components/icons.tsx";
import {
  WEB_SEARCH_PROVIDER_DEFAULTS,
  emptyMcpForm,
  estimatePromptTokens,
  localizeMcpPreset,
  localizeMcpServerName,
  type DualEditorTarget,
  type McpFormState,
  type McpPresetItem,
  type ToolsListResponse,
} from "./tools-helpers.ts";

export interface McpServersPaneProps {
  locale: LocaleId;
  data: ToolsListResponse;
  loading: boolean;
  treeSearch: string;
  setTreeSearch: (v: string) => void;
  filteredMcpServers: McpServerConfig[];
  expandedMcpFolders: Record<string, boolean>;
  setExpandedMcpFolders: Dispatch<SetStateAction<Record<string, boolean>>>;
  importOpen: boolean;
  setImportOpen: Dispatch<SetStateAction<boolean>>;
  setImportError: (v: string | null) => void;
  importingConfig?: boolean;
  importConfigResult?: { text: string; isWarn?: boolean } | null;
  onImportWorkspaceConfig?: () => void | Promise<void>;
  addOpen: boolean;
  setAddOpen: Dispatch<SetStateAction<boolean>>;
  editingId: string | null;
  setEditingId: (v: string | null) => void;
  setFormError: (v: string | null) => void;
  setForm: Dispatch<SetStateAction<McpFormState>>;
  busyId: string | null;
  dualEditor: DualEditorTarget | null;
  startEditServer: (srv: McpServerConfig) => void;
  toggleServer: (srv: McpServerConfig) => void | Promise<void>;
  testServer: (srv: McpServerConfig) => void | Promise<void>;
  removeServer: (srv: McpServerConfig) => void | Promise<void>;
  openMcpDualEditor: (srv: McpServerConfig, tool: McpToolInfo) => void;
  confirm: UseConfirmDialogResult;
  renderCardError: (srv: McpServerConfig) => ReactNode;
}

export function McpServersPane({
  locale,
  data,
  loading,
  treeSearch,
  setTreeSearch,
  filteredMcpServers,
  expandedMcpFolders,
  setExpandedMcpFolders,
  importOpen,
  setImportOpen,
  setImportError,
  importingConfig,
  importConfigResult,
  onImportWorkspaceConfig,
  addOpen,
  setAddOpen,
  editingId,
  setEditingId,
  setFormError,
  setForm,
  busyId,
  dualEditor,
  startEditServer,
  toggleServer,
  testServer,
  removeServer,
  openMcpDualEditor,
  confirm,
  renderCardError,
}: McpServersPaneProps) {
  return (
    <section className="paper-panel" data-testid="mcp-folder-tree-panel" style={{ display: "grid", gap: 10 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
          <UiIcon name="plug" size={15} />
          <span className="eyebrow" style={{ margin: 0 }}>
            {pickLocale(locale, `MCP 服务套件目录 (${data.mcpServers.length})`, `MCP SERVER FOLDERS (${data.mcpServers.length})`)}
          </span>
        </div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {onImportWorkspaceConfig ? (
            <button
              type="button"
              className="btn tiny"
              data-testid="mcp-import-config-btn"
              disabled={importingConfig}
              onClick={() => void onImportWorkspaceConfig()}
            >
              <UiIcon name="plug" size={11} />
              <span>
                {importingConfig
                  ? pickLocale(locale, "正在导入…", "Importing…")
                  : pickLocale(locale, "导入 MCP 配置文件", "Import MCP Config File")}
              </span>
            </button>
          ) : null}
          <button
            type="button"
            className="btn tiny"
            data-testid="mcp-import-json-btn"
            onClick={() => { setImportOpen((v) => !v); setAddOpen(false); setImportError(null); }}
          >
            {pickLocale(locale, "导入 mcp.json", "Import mcp.json")}
          </button>
          <button
            type="button"
            className={`btn tiny ${addOpen && !editingId ? "mcp-add-btn-expanded" : "primary"}`}
            data-testid="mcp-add-btn"
            aria-expanded={addOpen && !editingId}
            onClick={() => {
              if (addOpen && !editingId) {
                setAddOpen(false);
              } else {
                setEditingId(null);
                setForm(emptyMcpForm());
                setAddOpen(true);
              }
              setImportOpen(false);
              setFormError(null);
            }}
          >
            {addOpen && !editingId
              ? pickLocale(locale, "收起表单", "Hide Form")
              : pickLocale(locale, "+ 添加 MCP", "+ Add MCP")}
          </button>
        </div>
      </div>

      <div className="tools-search-bar">
        <input
          className="input"
          style={{ flex: 1, minWidth: 160, fontSize: 12, padding: "5px 9px" }}
          value={treeSearch}
          onChange={(e) => setTreeSearch(e.target.value)}
          placeholder={pickLocale(locale, "搜索 MCP 文件夹或工具名…", "Filter MCP folders or tools…")}
        />
      </div>

      {importConfigResult ? (
        <div
          className={`plugin-inline-notice ${importConfigResult.isWarn ? "is-warn" : ""}`}
          data-testid="mcp-import-config-result"
          role="status"
        >
          {importConfigResult.text}
        </div>
      ) : null}

      {loading ? (
        <p className="hint" style={{ margin: 0 }}>
          {pickLocale(locale, "正在读取 MCP 工具目录…", "Loading MCP folders…")}
        </p>
      ) : filteredMcpServers.length === 0 ? (
        <p className="hint" style={{ margin: 0, lineHeight: 1.55 }}>
          {pickLocale(
            locale,
            "暂无匹配的 MCP 服务文件夹。可在右侧「精选一键预设」直接添加，或点击上方「+ 添加 MCP」/「导入 mcp.json」。",
            'No matching MCP folders. Pick one from Curated Presets on the right or click "+ Add MCP".',
          )}
        </p>
      ) : (
        <div className="tools-tree-root">
          {filteredMcpServers.map((srv) => {
            const toolsCount = srv.cachedTools?.length ?? 0;
            const isOpen = expandedMcpFolders[srv.id] ?? (toolsCount > 0 && toolsCount <= 12);
            const hasActiveTool = Boolean(dualEditor?.toolKey.startsWith(`mcp__${srv.id}__`));
            return (
              <div key={srv.id} className="tools-folder-node" data-testid={`mcp-card-${srv.id}`}>
                <div className={`tools-folder-row ${hasActiveTool ? "selected" : ""}`}>
                  <button
                    type="button"
                    className="tools-folder-trigger"
                    onClick={() => setExpandedMcpFolders((prev) => ({ ...prev, [srv.id]: !isOpen }))}
                  >
                    <UiIcon name={isOpen ? "chevron-down" : "chevron-right"} size={12} />
                    <UiIcon name="folder" size={13} />
                    <span className="tools-folder-title">{localizeMcpServerName(srv.name, locale)}</span>
                    <span className="tools-folder-meta">
                      <span className="badge mono" style={{ fontSize: 9.5 }}>
                        {srv.transport === "builtin" && srv.webSearch ? `web:${srv.webSearch.provider}` : srv.transport}
                      </span>
                      {srv.transport === "builtin" && srv.webSearch?.apiKeyMask && (
                        <span className="badge mono" style={{ fontSize: 9.5 }}>{srv.webSearch.apiKeyMask}</span>
                      )}
                      {srv.lastStatus === "ok" && (
                        <span className="badge ok" style={{ fontSize: 9.5 }}>{toolsCount}</span>
                      )}
                      {srv.lastStatus === "error" && (
                        <span className="badge danger" style={{ fontSize: 9.5 }} title={srv.lastError}>
                          {pickLocale(locale, "失败", "Err")}
                        </span>
                      )}
                    </span>
                  </button>
                  <div className="tools-folder-actions">
                    <button
                      type="button"
                      className="btn tiny"
                      data-testid={`mcp-edit-btn-${srv.id}`}
                      disabled={busyId === srv.id}
                      onClick={() => startEditServer(srv)}
                    >
                      {pickLocale(locale, "编辑", "Edit")}
                    </button>
                    <button
                      type="button"
                      className="btn tiny"
                      disabled={busyId === srv.id}
                      onClick={() => void testServer(srv)}
                    >
                      {busyId === srv.id ? pickLocale(locale, "探测…", "…") : pickLocale(locale, "探测", "Probe")}
                    </button>
                    <button
                      type="button"
                      className={`btn tiny ${srv.enabled ? "primary" : ""}`}
                      disabled={busyId === srv.id}
                      onClick={() => void toggleServer(srv)}
                    >
                      {srv.enabled ? pickLocale(locale, "启用", "On") : pickLocale(locale, "停用", "Off")}
                    </button>
                    <button
                      type="button"
                      className="btn tiny ghost"
                      disabled={busyId === srv.id}
                      onClick={() => {
                        confirm.ask({
                          title: pickLocale(locale, "移除 MCP 服务器？", "Remove MCP Server?"),
                          message: pickLocale(
                            locale,
                            `确认移除 MCP 服务器「${srv.name}」？已挂载该工具的节点将不再调用此服务。`,
                            `Remove MCP server "${srv.name}"? Nodes mounted to it will no longer invoke its tools.`,
                          ),
                          detail: srv.transport === "stdio" ? `${srv.command ?? ""} ${(srv.args ?? []).join(" ")}`.trim() : srv.url,
                          confirmLabel: pickLocale(locale, "确认移除", "Remove"),
                          tone: "danger",
                          onConfirm: () => removeServer(srv),
                        });
                      }}
                    >
                      {pickLocale(locale, "移除", "Del")}
                    </button>
                  </div>
                </div>

                {renderCardError(srv)}

                {isOpen && (
                  <div className="tools-folder-children">
                    <div className="mono hint" style={{ margin: "2px 0 4px", fontSize: 10.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {srv.transport === "builtin"
                        ? `${srv.webSearch?.provider ?? "tavily"} · ${srv.webSearch?.endpoint ?? srv.url ?? ""}`
                        : srv.transport === "stdio"
                          ? `${srv.command} ${(srv.args ?? []).join(" ")}`
                          : srv.url}
                    </div>
                    {srv.cachedTools && srv.cachedTools.length > 0 ? (
                      srv.cachedTools.map((t) => {
                        const mcpKey = `mcp__${srv.id}__${t.name}`;
                        const isEditingThis = dualEditor?.toolKey === mcpKey;
                        const hasCustom = Boolean(
                          t.humanNote ||
                            t.aiPromptOverride ||
                            srv.toolOverrides?.[t.name]?.humanNote ||
                            srv.toolOverrides?.[t.name]?.aiPrompt,
                        );
                        const tok = t.estimatedTokens ?? estimatePromptTokens(t.effectiveAiPrompt ?? t.description ?? t.name);
                        return (
                          <button
                            key={t.name}
                            type="button"
                            className={`tools-leaf-row ${isEditingThis ? "selected" : ""}`}
                            data-testid={`mcp-tool-btn-${srv.id}-${t.name}`}
                            onClick={() => openMcpDualEditor(srv, t)}
                          >
                            <span className="tools-leaf-main">
                              <span className="tools-leaf-title">
                                <span className="mono" style={{ fontSize: 11.5, fontWeight: 600 }}>{t.name}</span>
                                {hasCustom && (
                                  <span
                                    style={{
                                      width: 6,
                                      height: 6,
                                      borderRadius: "50%",
                                      background: "var(--blue)",
                                      display: "inline-block",
                                      flexShrink: 0,
                                    }}
                                  />
                                )}
                              </span>
                              {(t.humanNote || t.description) && (
                                <span className="tools-leaf-summary">{t.humanNote || t.description}</span>
                              )}
                            </span>
                            <span className="badge mono" style={{ fontSize: 9.5, flexShrink: 0 }}>~{tok} tok</span>
                          </button>
                        );
                      })
                    ) : (
                      <span className="hint" style={{ fontSize: 11, padding: "4px 6px" }}>
                        {pickLocale(locale, "尚未探测工具列表，点击上方「探测」拉取该套件工具。", "Click Probe above to discover tools in this kit.")}
                      </span>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

export interface McpConfigPanelsProps {
  locale: LocaleId;
  importOpen: boolean;
  setImportOpen: (v: boolean) => void;
  importJson: string;
  setImportJson: (v: string) => void;
  importError: string | null;
  setImportError: (v: string | null) => void;
  submitImport: () => void | Promise<void>;
  addOpen: boolean;
  setAddOpen: (v: boolean) => void;
  editingId: string | null;
  setEditingId: (v: string | null) => void;
  form: McpFormState;
  setForm: (v: McpFormState) => void;
  formError: string | null;
  setFormError: (v: string | null) => void;
  submitCustom: () => void | Promise<void>;
  busyId: string | null;
  presets: McpPresetItem[];
  installedIds: Set<string>;
  addFromPreset: (preset: McpPresetItem) => void | Promise<void>;
}

export function McpConfigPanels({
  locale,
  importOpen,
  setImportOpen,
  importJson,
  setImportJson,
  importError,
  setImportError,
  submitImport,
  addOpen,
  setAddOpen,
  editingId,
  setEditingId,
  form,
  setForm,
  formError,
  setFormError,
  submitCustom,
  busyId,
  presets,
  installedIds,
  addFromPreset,
}: McpConfigPanelsProps) {
  const data = { presets };
  const [showWsKey, setShowWsKey] = useState(false);
  return (
    <>
      {importOpen && (
    <section className="paper-panel" data-testid="mcp-import-panel" style={{ display: "grid", gap: 8 }}>
      <span className="eyebrow">
        {pickLocale(locale, "导入 mcp.json · 兼容 Claude Desktop / Cursor / Pi", "Import mcp.json · Claude / Cursor / Pi")}
      </span>
      <textarea
        rows={6}
        className="mono"
        data-testid="mcp-import-textarea"
        value={importJson}
        onChange={(e) => { setImportJson(e.target.value); if (importError) setImportError(null); }}
        placeholder={'{\n  "mcpServers": {\n    "fetch": { "command": "uvx", "args": ["mcp-server-fetch"] }\n  }\n}'}
        style={{ fontSize: 11.5 }}
      />
      {importError && (
        <div className="form-error mcp-form-error" data-testid="mcp-import-error" role="alert">
          {importError}
        </div>
      )}
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
        <button type="button" className="btn small ghost" onClick={() => { setImportOpen(false); setImportError(null); }}>
          {pickLocale(locale, "取消", "Cancel")}
        </button>
        <button
          type="button"
          className="btn small primary"
          data-testid="mcp-import-submit"
          disabled={!importJson.trim() || busyId === "import"}
          onClick={() => void submitImport()}
        >
          {busyId === "import"
            ? pickLocale(locale, "导入中…", "Importing…")
            : pickLocale(locale, "确认导入", "Confirm Import")}
        </button>
      </div>
    </section>

      )}
      {addOpen && (
    <section className="paper-panel" data-testid="mcp-add-panel" style={{ display: "grid", gap: 10 }}>
      <span className="eyebrow" style={{ margin: 0 }}>
        {editingId
          ? pickLocale(locale, `编辑 MCP 服务器 · ${editingId}`, `EDIT MCP SERVER · ${editingId}`)
          : pickLocale(locale, "自定义 MCP 配置", "CUSTOM MCP SERVER")}
      </span>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
        <label style={{ display: "grid", gap: 4, fontSize: 11.5 }}>
          {pickLocale(locale, "名称", "Name")}
          <input
            className="input"
            data-testid="mcp-custom-name"
            value={form.name}
            onChange={(e) => { setForm({ ...form, name: e.target.value }); if (formError) setFormError(null); }}
            placeholder={pickLocale(locale, "例如：本地文档服务", "e.g. Local Docs Server")}
          />
        </label>
        <label style={{ display: "grid", gap: 4, fontSize: 11.5 }}>
          {pickLocale(locale, "标识 ID（可选）", "Server ID (Optional)")}
          <input className="input mono" disabled={Boolean(editingId)} value={form.id} onChange={(e) => setForm({ ...form, id: e.target.value })} placeholder="my-mcp" />
        </label>
      </div>
      <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
        <span style={{ fontSize: 11.5, color: "var(--muted)" }}>{pickLocale(locale, "传输协议：", "Transport:")}</span>
        {(["stdio", "http", "sse", "builtin"] as const).map((t) => (
          <button
            key={t}
            type="button"
            className={`btn tiny ${form.transport === t ? "primary" : ""}`}
            onClick={() => {
              setForm({
                ...form,
                transport: t,
                ...(t === "builtin" && !form.webSearchEndpoint.trim()
                  ? { webSearchEndpoint: WEB_SEARCH_PROVIDER_DEFAULTS[form.webSearchProvider] }
                  : {}),
              });
              setFormError(null);
            }}
          >
            {t === "builtin" ? pickLocale(locale, "内置 WEB SEARCH", "BUILTIN WEB SEARCH") : t.toUpperCase()}
          </button>
        ))}
      </div>
      {form.transport === "stdio" ? (
        <div style={{ display: "grid", gridTemplateColumns: "120px 1fr", gap: 8 }}>
          <label style={{ display: "grid", gap: 4, fontSize: 11.5 }}>
            {pickLocale(locale, "启动命令", "Command")}
            <input className="input mono" data-testid="mcp-custom-command" value={form.command} onChange={(e) => { setForm({ ...form, command: e.target.value }); if (formError) setFormError(null); }} placeholder="npx / uvx / python" />
          </label>
          <label style={{ display: "grid", gap: 4, fontSize: 11.5 }}>
            {pickLocale(locale, "参数（空格分隔）", "Args (space-separated)")}
            <input className="input mono" data-testid="mcp-custom-args" value={form.argsText} onChange={(e) => setForm({ ...form, argsText: e.target.value })} placeholder="-y @modelcontextprotocol/server-filesystem ." />
          </label>
        </div>
      ) : form.transport === "builtin" ? (
        <div style={{ display: "grid", gap: 8 }} data-testid="mcp-web-search-config">
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            <label style={{ display: "grid", gap: 4, fontSize: 11.5 }}>
              {pickLocale(locale, "搜索服务商预设", "Search Provider Preset")}
              <CalciteSelect
                value={form.webSearchProvider}
                ariaLabel={pickLocale(locale, "搜索服务商预设", "Search Provider Preset")}
                compact
                onValueChange={(nextVal) => {
                  const nextProvider = nextVal as WebSearchProviderPreset;
                  const prevDefault = WEB_SEARCH_PROVIDER_DEFAULTS[form.webSearchProvider];
                  const shouldReplaceEndpoint =
                    !form.webSearchEndpoint.trim() || form.webSearchEndpoint.trim() === prevDefault;
                  setForm({
                    ...form,
                    webSearchProvider: nextProvider,
                    ...(shouldReplaceEndpoint ? { webSearchEndpoint: WEB_SEARCH_PROVIDER_DEFAULTS[nextProvider] } : {}),
                  });
                }}
                options={[
                  { value: "tavily", label: "Tavily (Recommended)" },
                  { value: "brave", label: "Brave Search" },
                  { value: "serper", label: "Serper (Google)" },
                  { value: "exa", label: "Exa AI" },
                  { value: "custom", label: pickLocale(locale, "自定义 Search API", "Custom Search API") },
                ]}
              />
            </label>
            <label style={{ display: "grid", gap: 4, fontSize: 11.5 }}>
              {pickLocale(locale, "鉴权方式", "Auth Mode")}
              <CalciteSelect
                value={form.webSearchAuthMode}
                ariaLabel={pickLocale(locale, "鉴权方式", "Auth Mode")}
                compact
                onValueChange={(v) => setForm({ ...form, webSearchAuthMode: v as WebSearchAuthMode })}
                options={[
                  { value: "auto", label: pickLocale(locale, "自动匹配服务商", "Auto (Match Provider)") },
                  { value: "body_api_key", label: "JSON Body (api_key)" },
                  { value: "bearer", label: "Authorization: Bearer" },
                  { value: "header", label: pickLocale(locale, "自定义请求头", "Custom Header") },
                ]}
              />
            </label>
          </div>
          <label style={{ display: "grid", gap: 4, fontSize: 11.5 }}>
            {pickLocale(locale, "Search API 地址", "Search API Endpoint")}
            <input
              className="input mono"
              data-testid="mcp-web-search-endpoint"
              value={form.webSearchEndpoint}
              onChange={(e) => { setForm({ ...form, webSearchEndpoint: e.target.value }); if (formError) setFormError(null); }}
              placeholder="https://api.tavily.com/search"
            />
          </label>
          {form.webSearchAuthMode === "header" && (
            <label style={{ display: "grid", gap: 4, fontSize: 11.5 }}>
              {pickLocale(locale, "自定义鉴权头名称", "Custom Auth Header Name")}
              <input
                className="input mono"
                value={form.webSearchAuthHeaderName}
                onChange={(e) => setForm({ ...form, webSearchAuthHeaderName: e.target.value })}
                placeholder="X-API-Key"
              />
            </label>
          )}
          <div style={{ display: "grid", gap: 4, fontSize: 11.5 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <span>{pickLocale(locale, "API Key（仅保存在本机 0600 文件）", "API Key (stored locally, 0600)")}</span>
              {form.webSearchHasApiKey && !form.webSearchClearApiKey && (
                <span className="badge mono" style={{ fontSize: 10 }}>
                  {pickLocale(locale, `已保存 · ${form.webSearchApiKeyMask ?? "***"}`, `Saved · ${form.webSearchApiKeyMask ?? "***"}`)}
                </span>
              )}
            </div>
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <input
                type={showWsKey ? "text" : "password"}
                className="input mono"
                data-testid="mcp-web-search-apikey"
                autoComplete="new-password"
                style={{ flex: 1, minWidth: 0 }}
                value={form.webSearchApiKey}
                onChange={(e) => setForm({ ...form, webSearchApiKey: e.target.value, webSearchClearApiKey: false })}
                placeholder={
                  form.webSearchHasApiKey
                    ? pickLocale(locale, "留空则保留当前已保存密钥，输入新密钥可覆盖", "Leave blank to keep saved key, or enter new key")
                    : "tvly-..."
                }
              />
              <button type="button" className="btn tiny" onClick={() => setShowWsKey((v) => !v)}>
                {showWsKey ? pickLocale(locale, "隐藏", "Hide") : pickLocale(locale, "显示", "Show")}
              </button>
              {form.webSearchHasApiKey && (
                <button
                  type="button"
                  className="btn tiny ghost"
                  onClick={() => setForm({ ...form, webSearchApiKey: "", webSearchClearApiKey: !form.webSearchClearApiKey })}
                >
                  {form.webSearchClearApiKey ? pickLocale(locale, "撤销清空", "Undo Clear") : pickLocale(locale, "清空密钥", "Clear Key")}
                </button>
              )}
            </div>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8, alignItems: "end" }}>
            <label style={{ display: "grid", gap: 4, fontSize: 11.5 }}>
              {pickLocale(locale, "默认条数 (1-20)", "Max Results (1-20)")}
              <input
                type="number"
                min={1}
                max={20}
                className="input mono"
                value={form.webSearchMaxResults}
                onChange={(e) => setForm({ ...form, webSearchMaxResults: Math.max(1, Math.min(20, Number(e.target.value) || 5)) })}
              />
            </label>
            <label style={{ display: "grid", gap: 4, fontSize: 11.5 }}>
              {pickLocale(locale, "搜索深度", "Search Depth")}
              <CalciteSelect
                value={form.webSearchDepth}
                ariaLabel={pickLocale(locale, "搜索深度", "Search Depth")}
                compact
                onValueChange={(v) => setForm({ ...form, webSearchDepth: v === "advanced" ? "advanced" : "basic" })}
                options={[
                  { value: "basic", label: pickLocale(locale, "标准 (basic)", "Basic") },
                  { value: "advanced", label: pickLocale(locale, "深度 (advanced)", "Advanced") },
                ]}
              />
            </label>
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11.5, paddingBottom: 6, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={form.webSearchIncludeAnswer}
                onChange={(e) => setForm({ ...form, webSearchIncludeAnswer: e.target.checked })}
              />
              {pickLocale(locale, "包含摘要答案", "Include Answer")}
            </label>
          </div>
        </div>
      ) : (
        <label style={{ display: "grid", gap: 4, fontSize: 11.5 }}>
          {pickLocale(locale, "服务地址", "Server URL")}
          <input className="input mono" data-testid="mcp-custom-url" value={form.url} onChange={(e) => { setForm({ ...form, url: e.target.value }); if (formError) setFormError(null); }} placeholder="http://127.0.0.1:8080/mcp" />
        </label>
      )}
      {formError && (
        <div className="form-error mcp-form-error" data-testid="mcp-custom-error" role="alert">
          {formError}
        </div>
      )}
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
        <button type="button" className="btn small ghost" onClick={() => { setAddOpen(false); setEditingId(null); setFormError(null); }}>
          {pickLocale(locale, "取消", "Cancel")}
        </button>
        <button
          type="button"
          className="btn small primary"
          data-testid="mcp-custom-submit"
          disabled={busyId === "custom"}
          onClick={() => void submitCustom()}
        >
          {editingId ? pickLocale(locale, "保存修改", "Save Changes") : pickLocale(locale, "保存 MCP", "Save MCP")}
        </button>
      </div>
    </section>
      )}
    <section className="paper-panel" data-testid="mcp-presets-panel" style={{ display: "grid", gap: 8 }}>
      <span className="eyebrow" style={{ margin: 0 }}>{pickLocale(locale, "精选一键 MCP 预设", "CURATED MCP PRESETS")}</span>
      <div style={{ display: "grid", gap: 6 }}>
        {data.presets.map((preset) => {
          const already = installedIds.has(preset.id);
          const presetDisplay = localizeMcpPreset(preset, locale);
          return (
            <div
              key={preset.id}
              className="mcp-preset-card"
              style={{
                padding: "8px 10px",
                borderRadius: 9,
                border: "1px solid var(--border)",
                background: "var(--surface-2)",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              <div style={{ minWidth: 0, display: "grid", gap: 2 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <strong style={{ fontSize: 12, color: "var(--text-1)" }}>{presetDisplay.name}</strong>
                  <span className="badge" style={{ fontSize: 9.5 }}>{presetDisplay.category}</span>
                </div>
                <span className="hint" style={{ margin: 0, fontSize: 11, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {presetDisplay.description}
                </span>
              </div>
              <button
                type="button"
                className={`btn tiny ${already ? "" : "primary"}`}
                data-testid={`mcp-preset-add-${preset.id}`}
                disabled={busyId === preset.id}
                onClick={() => void addFromPreset(preset)}
                style={{ flexShrink: 0 }}
              >
                {already ? pickLocale(locale, "更新", "Update") : pickLocale(locale, "+ 添加", "+ Add")}
              </button>
            </div>
          );
        })}
      </div>
    </section>

    </>
  );
}
