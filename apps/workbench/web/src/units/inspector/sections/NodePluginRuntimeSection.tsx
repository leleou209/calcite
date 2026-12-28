/**
 * Route B Stage 1 · Inspector configuration section for plugin-backed runtimes:
 * - `builtin:agent-codex` / `externalAgent` (ExternalAgentRuntimeConfig)
 * - `builtin:mcp-tool-node` / `mcpToolNode` (0-LLM deterministic McpToolNodeConfig)
 *
 * Strictly zero native select controls, zero bare hex literals, full zh-CN / en-US bilingual closure.
 */
import { useMemo, useState } from "react";
import { CalciteSelect } from "../../../components/CalciteUi.tsx";
import { UiIcon } from "../../../components/icons.tsx";
import { pickLocale, type LocaleId } from "../../../lib/i18n.ts";

export interface ExternalAgentDraftConfig {
  enabled?: boolean;
  pluginId?: string;
  runtimeId?: string;
  protocol?: "codex-jsonl" | "claude-stream-json" | "pi-json" | "acp-stdio" | "generic-jsonl";
  command?: string;
  argsTemplate?: string[];
  sandboxMode?: "workspace-write" | "read-only" | "danger-full-access";
  model?: string;
  sessionId?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
}

export interface McpToolNodeDraftConfig {
  enabled?: boolean;
  serverId?: string;
  toolName?: string;
  staticArgs?: Record<string, unknown>;
  argMapping?: Record<string, string>;
  timeoutMs?: number;
}

export interface McpCatalogServerLite {
  id: string;
  name: string;
  enabled: boolean;
  cachedTools?: Array<{ name: string; description?: string }>;
}

export interface NodePluginRuntimeSectionProps {
  locale: LocaleId;
  prefabId?: string;
  externalAgent?: ExternalAgentDraftConfig;
  mcpToolNode?: McpToolNodeDraftConfig;
  mcpCatalog?: readonly McpCatalogServerLite[];
  onChangeExternalAgent: (
    next: ExternalAgentDraftConfig,
    opts?: { immediate?: boolean },
  ) => void;
  onChangeMcpToolNode: (
    next: McpToolNodeDraftConfig,
    opts?: { immediate?: boolean },
  ) => void;
}

const PROTOCOL_OPTIONS = [
  { value: "codex-jsonl", labelZh: "Codex JSONL（codex exec --json）", labelEn: "Codex JSONL (codex exec --json)" },
  { value: "claude-stream-json", labelZh: "Claude Stream JSON（claude -p）", labelEn: "Claude Stream JSON (claude -p)" },
  { value: "pi-json", labelZh: "Pi JSON（pi --mode json -p）", labelEn: "Pi JSON (pi --mode json -p)" },
  { value: "acp-stdio", labelZh: "ACP Stdio（通用代理协议）", labelEn: "ACP Stdio (Agent Client Protocol)" },
  { value: "generic-jsonl", labelZh: "通用 JSONL 行流", labelEn: "Generic JSONL Stream" },
] as const;

const EXTERNAL_AGENT_PREFAB_IDS = new Set([
  "builtin:agent-codex",
  "builtin:agent-claude",
  "builtin:agent-pi",
]);

const SANDBOX_OPTIONS = [
  { value: "workspace-write", labelZh: "工作区可写（workspace-write）", labelEn: "Workspace Write (workspace-write)" },
  { value: "read-only", labelZh: "只读隔离（read-only）", labelEn: "Read-Only (read-only)" },
  { value: "danger-full-access", labelZh: "完全访问（谨慎开启）", labelEn: "Full Access (danger-full-access)" },
] as const;

export function NodePluginRuntimeSection({
  locale,
  prefabId,
  externalAgent,
  mcpToolNode,
  mcpCatalog = [],
  onChangeExternalAgent,
  onChangeMcpToolNode,
}: NodePluginRuntimeSectionProps) {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const showExternalAgent = (prefabId ? EXTERNAL_AGENT_PREFAB_IDS.has(prefabId) : false) || Boolean(externalAgent);
  const showMcpToolNode = prefabId === "builtin:mcp-tool-node" || Boolean(mcpToolNode);
  const [newMapKey, setNewMapKey] = useState("");
  const [newMapSource, setNewMapSource] = useState("input");
  const [newEnvKey, setNewEnvKey] = useState("");
  const [newEnvVal, setNewEnvVal] = useState("");

  const selectedServer = useMemo(
    () => mcpCatalog.find((srv) => srv.id === (mcpToolNode?.serverId ?? "")),
    [mcpCatalog, mcpToolNode?.serverId],
  );
  const cachedToolOptions = useMemo(
    () => (selectedServer?.cachedTools ?? []).map((t) => ({ value: t.name, label: t.name })),
    [selectedServer],
  );

  if (!showExternalAgent && !showMcpToolNode) return null;

  const ext: ExternalAgentDraftConfig = {
    enabled: true,
    pluginId:
      prefabId === "builtin:agent-claude"
        ? "builtin:claude-agent"
        : prefabId === "builtin:agent-pi"
          ? "builtin:pi-agent"
          : "builtin:codex-agent",
    runtimeId:
      prefabId === "builtin:agent-claude"
        ? "claude"
        : prefabId === "builtin:agent-pi"
          ? "pi"
          : "codex",
    protocol:
      prefabId === "builtin:agent-claude"
        ? "claude-stream-json"
        : prefabId === "builtin:agent-pi"
          ? "pi-json"
          : "codex-jsonl",
    command:
      prefabId === "builtin:agent-claude"
        ? "claude"
        : prefabId === "builtin:agent-pi"
          ? "pi"
          : "codex",
    argsTemplate:
      prefabId === "builtin:agent-claude"
        ? ["-p", "{{prompt}}", "--output-format", "stream-json", "--verbose"]
        : prefabId === "builtin:agent-pi"
          ? ["--mode", "json", "-p", "{{prompt}}"]
          : ["exec", "--json", "--skip-git-repo-check", "{{prompt}}"],
    sandboxMode: "workspace-write",
    timeoutMs: 300_000,
    ...externalAgent,
  };
  const envEntries = Object.entries(ext.env ?? {});

  const mcp: McpToolNodeDraftConfig = {
    enabled: true,
    serverId: "",
    toolName: "",
    staticArgs: {},
    argMapping: {},
    timeoutMs: 60_000,
    ...mcpToolNode,
  };

  const argMappingEntries = Object.entries(mcp.argMapping ?? {});

  return (
    <div className="plugin-runtime-inspector" data-testid="inspector-plugin-runtime-section">
      {showExternalAgent && (
        <section className="plugin-runtime-card" data-testid="inspector-external-agent-card">
          <div className="plugin-runtime-head">
            <span className="plugin-runtime-title">
              <UiIcon name="terminal" size={13} />
              <span>{L("外部 CLI Agent 运行时（Codex / 插件）", "External CLI Agent Runtime (Codex / Plugin)")}</span>
            </span>
            <label className="plugin-runtime-toggle">
              <input
                type="checkbox"
                data-testid="ext-agent-enabled-toggle"
                checked={ext.enabled !== false}
                onChange={(ev) =>
                  onChangeExternalAgent({ ...ext, enabled: ev.target.checked }, { immediate: true })
                }
              />
              <span>{L("启用", "Enabled")}</span>
            </label>
          </div>

          <div className="plugin-runtime-grid">
            <label className="field compact">
              <span>{L("流式协议", "Stream Protocol")}</span>
              <CalciteSelect
                testId="ext-agent-protocol-select"
                ariaLabel={L("选择外部 Agent 协议", "Select External Agent Protocol")}
                compact
                value={ext.protocol ?? "codex-jsonl"}
                options={PROTOCOL_OPTIONS.map((item) => ({
                  value: item.value,
                  label: L(item.labelZh, item.labelEn),
                }))}
                onValueChange={(value) =>
                  onChangeExternalAgent(
                    { ...ext, protocol: value as ExternalAgentDraftConfig["protocol"] },
                    { immediate: true },
                  )
                }
              />
            </label>

            <label className="field compact">
              <span>{L("沙箱权限模式", "Sandbox Mode")}</span>
              <CalciteSelect
                testId="ext-agent-sandbox-select"
                ariaLabel={L("选择沙箱权限模式", "Select Sandbox Mode")}
                compact
                value={ext.sandboxMode ?? "workspace-write"}
                options={SANDBOX_OPTIONS.map((item) => ({
                  value: item.value,
                  label: L(item.labelZh, item.labelEn),
                }))}
                onValueChange={(value) =>
                  onChangeExternalAgent(
                    { ...ext, sandboxMode: value as ExternalAgentDraftConfig["sandboxMode"] },
                    { immediate: true },
                  )
                }
              />
            </label>

            <label className="field compact">
              <span>{L("CLI 启动命令", "CLI Command")}</span>
              <input
                className="input mono"
                data-testid="ext-agent-command-input"
                value={ext.command ?? "codex"}
                placeholder="codex"
                onChange={(ev) => onChangeExternalAgent({ ...ext, command: ev.target.value })}
              />
            </label>

            <label className="field compact">
              <span>{L("模型覆写（可选）", "Model Override (Optional)")}</span>
              <input
                className="input mono"
                data-testid="ext-agent-model-input"
                value={ext.model ?? ""}
                placeholder={L("留空使用 CLI 默认模型", "Leave empty for CLI default")}
                onChange={(ev) => onChangeExternalAgent({ ...ext, model: ev.target.value || undefined })}
              />
            </label>

            <label className="field compact">
              <span>{L("超时上限（ms）", "Timeout (ms)")}</span>
              <input
                className="input mono"
                type="number"
                min={5_000}
                step={5_000}
                data-testid="ext-agent-timeout-input"
                value={ext.timeoutMs ?? 300_000}
                onChange={(ev) => {
                  const num = Number(ev.target.value);
                  if (Number.isFinite(num) && num >= 1000) {
                    onChangeExternalAgent({ ...ext, timeoutMs: Math.round(num) });
                  }
                }}
              />
            </label>

            <label className="field compact">
              <span>{L("参数模板（argsTemplate，空格分隔）", "Args Template (space-separated)")}</span>
              <input
                className="input mono"
                data-testid="ext-agent-args-input"
                value={(ext.argsTemplate ?? []).join(" ")}
                placeholder="exec --json {{prompt}}"
                onChange={(ev) => {
                  const tokens = ev.target.value.trim() ? ev.target.value.trim().split(/\s+/) : [];
                  onChangeExternalAgent({ ...ext, argsTemplate: tokens });
                }}
              />
            </label>
          </div>

          <div className="plugin-runtime-mapping">
            <span className="field-label">{L("环境变量（env，支持 secret://<id>）", "Environment Variables (supports secret://<id>)")}</span>
            {envEntries.length > 0 && (
              <div className="plugin-mapping-rows">
                {envEntries.map(([envKey, envVal]) => (
                  <div key={envKey} className="plugin-mapping-row">
                    <span className="mono">{envKey}</span>
                    <span className="subtle">=</span>
                    <span className="mono">{envVal.startsWith("secret://") ? envVal : "••••"}</span>
                    <button
                      type="button"
                      className="btn tiny ghost"
                      aria-label={L(`删除环境变量 ${envKey}`, `Remove env ${envKey}`)}
                      onClick={() => {
                        const nextEnv = { ...(ext.env ?? {}) };
                        delete nextEnv[envKey];
                        onChangeExternalAgent({ ...ext, env: nextEnv }, { immediate: true });
                      }}
                    >
                      x
                    </button>
                  </div>
                ))}
              </div>
            )}
            <div className="plugin-mapping-add">
              <input
                className="input mono"
                data-testid="ext-agent-env-key-input"
                value={newEnvKey}
                placeholder="OPENAI_API_KEY"
                onChange={(ev) => setNewEnvKey(ev.target.value)}
              />
              <input
                className="input mono"
                data-testid="ext-agent-env-val-input"
                value={newEnvVal}
                placeholder="secret://my-key"
                onChange={(ev) => setNewEnvVal(ev.target.value)}
              />
              <button
                type="button"
                className="btn tiny"
                data-testid="ext-agent-env-add-btn"
                disabled={!newEnvKey.trim()}
                onClick={() => {
                  const k = newEnvKey.trim();
                  if (!k) return;
                  onChangeExternalAgent(
                    { ...ext, env: { ...(ext.env ?? {}), [k]: newEnvVal } },
                    { immediate: true },
                  );
                  setNewEnvKey("");
                  setNewEnvVal("");
                }}
              >
                {L("添加", "Add")}
              </button>
            </div>
          </div>

          <p className="hint" style={{ margin: 0 }}>
            {L(
              "受 ProcessSupervisor 托管（支持 Windows Job Object 整树回收），支持 Codex / Claude Code / Pi CLI；画布节点与助手侧通用，敏感环境变量请使用 secret://<id>。",
              "Managed by ProcessSupervisor (tree-kill on cancel/timeout), supporting Codex / Claude Code / Pi CLI across graph nodes & assistant.",
            )}
          </p>
        </section>
      )}

      {showMcpToolNode && (
        <section className="plugin-runtime-card" data-testid="inspector-mcp-tool-node-card">
          <div className="plugin-runtime-head">
            <span className="plugin-runtime-title">
              <UiIcon name="plug" size={13} />
              <span>{L("MCP 确定性工具节点（0-LLM）", "Deterministic MCP Tool Node (0-LLM)")}</span>
            </span>
            <label className="plugin-runtime-toggle">
              <input
                type="checkbox"
                data-testid="mcp-node-enabled-toggle"
                checked={mcp.enabled !== false}
                onChange={(ev) =>
                  onChangeMcpToolNode({ ...mcp, enabled: ev.target.checked }, { immediate: true })
                }
              />
              <span>{L("启用", "Enabled")}</span>
            </label>
          </div>

          <div className="plugin-runtime-grid">
            <label className="field compact">
              <span>{L("MCP 服务器", "MCP Server")}</span>
              {mcpCatalog.length > 0 ? (
                <CalciteSelect
                  testId="mcp-node-server-select"
                  ariaLabel={L("选择 MCP 服务器", "Select MCP Server")}
                  compact
                  value={mcp.serverId ?? ""}
                  placeholder={L("选择已配置的 MCP 服务器", "Choose configured MCP server")}
                  options={[
                    { value: "", label: L("手动输入 Server ID...", "Enter Server ID manually...") },
                    ...mcpCatalog.map((srv) => ({
                      value: srv.id,
                      label: `${srv.name} (${srv.id})`,
                    })),
                  ]}
                  onValueChange={(value) =>
                    onChangeMcpToolNode({ ...mcp, serverId: value }, { immediate: true })
                  }
                />
              ) : null}
              <input
                className="input mono"
                data-testid="mcp-node-server-input"
                value={mcp.serverId ?? ""}
                placeholder="filesystem / github / custom-mcp"
                onChange={(ev) => onChangeMcpToolNode({ ...mcp, serverId: ev.target.value })}
              />
            </label>

            <label className="field compact">
              <span>{L("工具名称（Tool Name）", "Tool Name")}</span>
              {cachedToolOptions.length > 0 ? (
                <CalciteSelect
                  testId="mcp-node-tool-select"
                  ariaLabel={L("选择 MCP 工具", "Select MCP Tool")}
                  compact
                  value={mcp.toolName ?? ""}
                  options={[
                    { value: "", label: L("选择或手动输入工具名", "Choose or type tool name") },
                    ...cachedToolOptions,
                  ]}
                  onValueChange={(value) =>
                    onChangeMcpToolNode({ ...mcp, toolName: value }, { immediate: true })
                  }
                />
              ) : null}
              <input
                className="input mono"
                data-testid="mcp-node-tool-input"
                value={mcp.toolName ?? ""}
                placeholder="search_issues / read_file"
                onChange={(ev) => onChangeMcpToolNode({ ...mcp, toolName: ev.target.value })}
              />
            </label>
          </div>

          <div className="plugin-runtime-mapping">
            <span className="field-label">{L("参数映射（argMapping）", "Argument Mapping (argMapping)")}</span>
            {argMappingEntries.length > 0 ? (
              <div className="plugin-mapping-rows">
                {argMappingEntries.map(([argKey, sourceExpr]) => (
                  <div key={argKey} className="plugin-mapping-row">
                    <span className="mono">{argKey}</span>
                    <span className="subtle">&lt;-</span>
                    <span className="mono">{sourceExpr}</span>
                    <button
                      type="button"
                      className="btn tiny ghost"
                      aria-label={L(`删除映射 ${argKey}`, `Remove mapping ${argKey}`)}
                      onClick={() => {
                        const nextMap = { ...(mcp.argMapping ?? {}) };
                        delete nextMap[argKey];
                        onChangeMcpToolNode({ ...mcp, argMapping: nextMap }, { immediate: true });
                      }}
                    >
                      x
                    </button>
                  </div>
                ))}
              </div>
            ) : (
              <p className="hint" style={{ margin: 0 }}>
                {L("将上游输入或端口映射到 MCP 工具参数，零模型调用开销。", "Map upstream input or ports to MCP tool arguments with zero LLM cost.")}
              </p>
            )}
            <div className="plugin-mapping-add">
              <input
                className="input mono"
                data-testid="mcp-node-map-key-input"
                value={newMapKey}
                placeholder={L("参数名（如 query）", "Arg key (e.g. query)")}
                onChange={(ev) => setNewMapKey(ev.target.value)}
              />
              <CalciteSelect
                testId="mcp-node-map-source-select"
                ariaLabel={L("参数来源", "Mapping source")}
                compact
                value={newMapSource}
                options={[
                  { value: "input", label: L("上游主输入 (input)", "Primary Input (input)") },
                  { value: "port:in", label: L("输入端口 (port:in)", "Input Port (port:in)") },
                  { value: "port:args", label: L("参数端口 (port:args)", "Args Port (port:args)") },
                ]}
                onValueChange={setNewMapSource}
              />
              <button
                type="button"
                className="btn tiny"
                data-testid="mcp-node-map-add-btn"
                disabled={!newMapKey.trim()}
                onClick={() => {
                  const key = newMapKey.trim();
                  if (!key) return;
                  onChangeMcpToolNode(
                    { ...mcp, argMapping: { ...(mcp.argMapping ?? {}), [key]: newMapSource } },
                    { immediate: true },
                  );
                  setNewMapKey("");
                }}
              >
                {L("添加", "Add")}
              </button>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
