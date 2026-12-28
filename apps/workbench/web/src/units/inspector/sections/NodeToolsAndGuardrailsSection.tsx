import { KNOWLEDGE_BUILTIN_TOOL_IDS, NodeKnowledgeAccessField, resolveUiKnowledgeMode, VAULT_BUILTIN_TOOL_IDS } from "../../../components/NodeKnowledgeAccessField.tsx";
import { UiIcon } from "../../../components/icons.tsx";
import { pickLocale } from "../../../lib/i18n.ts";
import { CabinetMountField } from "../../../components/LibraryNodeEditor.tsx";
import { MarkdownField } from "../../../components/MarkdownField.tsx";
import { formatToolName } from "../../../lib/ui-labels.ts";
import type { NodeConfigFieldSchema } from "../../../lib/prefab-diff.ts";
import type { InspectorCtx } from "../useInspectorNodeState.ts";
import { lineText, splitComma, splitLines, BROWSER_TOOL_GROUP, DESKTOP_TOOL_GROUP, estimatePromptTokens, ToggleMark } from "../inspector-helpers.tsx";
import { UpstreamBindingBar } from "../components/UpstreamBindingBar.tsx";
import { FieldOverrideDot } from "./NodeFieldControls.tsx";

export function NodeToolsAndGuardrailsSection({ ctx, schema, activeTools, commonTools, hasWriteTool, currentPreset, applyToolPreset, toggleTool, draftBox, renderControl, renderMountGrants }: { ctx: InspectorCtx; schema: (path: string) => NodeConfigFieldSchema; activeTools: string[]; commonTools: string[]; hasWriteTool: boolean; currentPreset: "chat" | "readonly" | "readwrite"; applyToolPreset: (preset: "chat" | "readonly" | "readwrite") => void; toggleTool: (tool: string) => void; draftBox: (field: "persona" | "acceptance") => React.ReactNode; renderControl: (field: NodeConfigFieldSchema) => React.ReactNode; renderMountGrants: () => React.ReactNode; }) {
  const {
    props, locale, selectedNode, transport, draft, rawListFields,
    setRawListFields, mcpCatalog, cliCatalog, builtinToolMeta, globalDesktopSettings, customToolsOpen,
    setCustomToolsOpen, toolOverridesOpen, setToolOverridesOpen, aiBusy, pendingRef, flushPending,
    requestAiDraft, overrideFields, setDraftPaths, setDraftPath, kindSpec, nodeClass, browserConfig,
    desktopConfig, setBrowserConfig, setDesktopConfig
  } = ctx;
  const hasPrefabLink = Boolean(selectedNode.prefabId);

  return (
    <>
                      <div className="field schema-field">
                        <span className="field-label">
                          {pickLocale(locale, "使用模型", "Model")}
                          <FieldOverrideDot
                            active={hasPrefabLink && (overrideFields.includes("model") || overrideFields.includes("provider"))}
                            locale={locale}
                            fieldKey="model"
                          />
                        </span>
                        {renderControl(schema("model"))}
                      </div>
                      {draft.authority?.role !== "assistant" && !draft.assistantProxy && !draft.collection && (
                      <div className="field schema-field">
                        <div className="field-label-bar">
                          <span className="field-label">
                            {pickLocale(locale, "核心指令", "System Prompt")}
                            <FieldOverrideDot
                              active={hasPrefabLink && overrideFields.includes("persona")}
                              locale={locale}
                              fieldKey="persona"
                            />
                          </span>
                          <div className="field-mini-actions">
                            <button
                              type="button"
                              className="link"
                              data-testid="inspector-ai-draft-btn"
                              disabled={aiBusy}
                              onClick={() => void requestAiDraft("persona")}
                            >
                              <UiIcon name="sparkles" size={10} /> {pickLocale(locale, "AI 优化", "AI Polish")}
                            </button>
                            <button
                              type="button"
                              className="link"
                              onClick={() => {
                                if (pendingRef.current) void flushPending();
                                props.interactionStore.openFocusNode(selectedNode.uid);
                              }}
                            >
                              {pickLocale(locale, "大窗编辑", "Full Editor")}
                            </button>
                          </div>
                        </div>
                        <UpstreamBindingBar
                          nodeUid={selectedNode.uid}
                          topology={props.topology}
                          prefabs={props.prefabs}
                          locale={locale}
                          onInsertToken={(token) => {
                            const cur = String(draft.persona ?? "");
                            const next = cur ? `${cur}${cur.endsWith(" ") || cur.endsWith("\n") ? "" : " "}${token}` : token;
                            setDraftPath("persona", next, { immediate: true });
                          }}
                          onOpenBlackboard={() => window.dispatchEvent(new CustomEvent("calcite:force-open-blackboard"))}
                        />
                        <MarkdownField
                          rows={5}
                          ariaLabel={pickLocale(locale, "核心指令", "System Prompt")}
                          value={String(draft.persona ?? "")}
                          placeholder={pickLocale(locale, "说明这个节点要完成什么任务、输出什么格式。", "Describe the node's role, task, and expected output format.")}
                          onChange={(next) => setDraftPath("persona", next)}
                        />
                        {draftBox("persona")}
                      </div>
                      )}
                      {(kindSpec.showAcceptance || draft.outputContract?.acceptance !== undefined) && (
                        <div className="field schema-field">
                          <div className="field-label-bar">
                            <span className="field-label">
                              {pickLocale(locale, "验收标准", "Acceptance Criteria")}
                              <FieldOverrideDot
                                active={hasPrefabLink && overrideFields.includes("outputContract")}
                                locale={locale}
                                fieldKey="outputContract"
                              />
                            </span>
                            <button
                              type="button"
                              className="link"
                              data-testid="inspector-ai-acceptance-btn"
                              disabled={aiBusy}
                              onClick={() => void requestAiDraft("acceptance")}
                            >
                              <UiIcon name="sparkles" size={10} /> {pickLocale(locale, "AI 优化", "AI Polish")}
                            </button>
                          </div>
                          <MarkdownField
                            rows={4}
                            ariaLabel={pickLocale(locale, "验收标准", "Acceptance Criteria")}
                            value={rawListFields["core.acceptance"] ?? (draft.outputContract?.acceptance ?? []).join("\n")}
                            placeholder={pickLocale(locale, "每行一条可核验的验收标准。", "One verifiable acceptance criterion per line.")}
                            onChange={(raw) => {
                              setRawListFields((prev) => ({ ...prev, "core.acceptance": raw }));
                              setDraftPath("outputContract", {
                                ...(draft.outputContract ?? { mode: "verdict" }),
                                acceptance: splitLines(raw),
                              });
                            }}
                            onBlur={() => setRawListFields((prev) => { const next = { ...prev }; delete next["core.acceptance"]; return next; })}
                          />
                          {draftBox("acceptance")}
                        </div>
                      )}

                      <div className="field schema-field insp-divider-top">
                        <span className="field-label">
                          {pickLocale(locale, "工具权限", "Tool Permissions")}
                          <FieldOverrideDot
                            active={hasPrefabLink && (overrideFields.includes("tools") || overrideFields.includes("toolMode"))}
                            locale={locale}
                            fieldKey="tools"
                          />
                        </span>
                        <div className="seg-control full" role="group" aria-label={pickLocale(locale, "工具权限预设", "Tool Permission Presets")} data-testid="inspector-tool-preset">
                          {([
                            ["chat", pickLocale(locale, "仅对话", "Chat Only")],
                            ["readonly", pickLocale(locale, "只读核查", "Read-only")],
                            ["readwrite", pickLocale(locale, "读写执行", "Read/Write")],
                          ] as const).map(([id, label]) => (
                            <button
                              key={id}
                              type="button"
                              className={`seg-btn ${currentPreset === id ? "active" : ""}`}
                              onClick={() => applyToolPreset(id)}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      </div>

                      <details
                        className="insp-expert-drawer"
                        data-testid="inspector-expert-drawer"
                        open={
                          activeTools.some((t) => t.startsWith("browser_") || t.startsWith("desktop_")) ||
                          Boolean(draft.browser) ||
                          Boolean(draft.desktop)
                        }
                      >
                        <summary className="insp-expert-summary" data-testid="inspector-expert-drawer-toggle">
                          <span className="insp-expert-drawer-title">
                            <UiIcon name="sliders" size={11} />
                            {pickLocale(locale, "高级工具、护栏与挂载", "Advanced Tools, Guardrails & Mounts")}
                          </span>
                          <span className="insp-expert-drawer-meta">
                            {pickLocale(
                              locale,
                              `${activeTools.length} 工具${(draft.mcpServers?.length ?? 0) > 0 ? ` · ${draft.mcpServers!.length} MCP` : ""}`,
                              `${activeTools.length} tool(s)${(draft.mcpServers?.length ?? 0) > 0 ? ` · ${draft.mcpServers!.length} MCP` : ""}`,
                            )}
                          </span>
                        </summary>
                        <div className="insp-expert-body">
                        {(() => {
                          const hasAnyBrowser = activeTools.some((t) => t.startsWith("browser_"));
                          const hasAllBrowser = BROWSER_TOOL_GROUP.every((t) => activeTools.includes(t));
                          const hasAnyDesktop = activeTools.some((t) => t.startsWith("desktop_"));
                          const hasAllDesktop = DESKTOP_TOOL_GROUP.every((t) => activeTools.includes(t));
                          const toggleToolGroup = (group: readonly string[], isOn: boolean): void => {
                            const nextTools = isOn
                              ? activeTools.filter((t) => !group.includes(t))
                              : Array.from(new Set([...activeTools, ...group]));
                            if (!isOn && draft.toolMode === "none") {
                              setDraftPaths(
                                [
                                  ["toolMode", "custom"],
                                  ["tools", nextTools],
                                ],
                                { immediate: true },
                              );
                            } else {
                              setDraftPath("tools", nextTools, { immediate: true });
                            }
                          };
                          return (
                            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 6 }} data-testid="inspector-tool-group-presets">
                              <button
                                type="button"
                                className={`tool-chip ${hasAnyBrowser ? "on" : ""}`}
                                data-testid="inspector-toggle-browser-tools"
                                aria-pressed={hasAnyBrowser}
                                onClick={() => toggleToolGroup(BROWSER_TOOL_GROUP, hasAllBrowser || hasAnyBrowser)}
                              >
                                <ToggleMark on={hasAnyBrowser} /> {pickLocale(locale, "内置浏览器工具组 (browser_*)", "Browser Tools (browser_*)")}
                              </button>
                              <button
                                type="button"
                                className={`tool-chip ${hasAnyDesktop ? "on" : ""}`}
                                data-testid="inspector-toggle-desktop-tools"
                                aria-pressed={hasAnyDesktop}
                                onClick={() => toggleToolGroup(DESKTOP_TOOL_GROUP, hasAllDesktop || hasAnyDesktop)}
                              >
                                <ToggleMark on={hasAnyDesktop} /> {pickLocale(locale, "内置电脑控制工具组 (desktop_*)", "Desktop Control Tools (desktop_*)")}
                              </button>
                            </div>
                          );
                        })()}
                        <button
                          type="button"
                          className="link insp-subtoggle"
                          aria-expanded={customToolsOpen}
                          onClick={() => setCustomToolsOpen((v) => !v)}
                        >
                          {pickLocale(
                            locale,
                            `自选底层工具（已启 ${activeTools.length} 项）`,
                            `Custom Tools (${activeTools.length} enabled)`,
                          )}
                          <UiIcon name={customToolsOpen ? "chevron-up" : "chevron-down"} size={10} />
                        </button>
                        {customToolsOpen && (
                          <div style={{ display: "grid", gap: 8 }}>
                            <div className="tool-pills">
                              {commonTools.map((tool) => (
                                <button
                                  key={tool}
                                  type="button"
                                  className={`tool-toggle ${activeTools.includes(tool) ? "on" : ""}`}
                                  aria-pressed={activeTools.includes(tool)}
                                  onClick={() => toggleTool(tool)}
                                >
                                  <ToggleMark on={activeTools.includes(tool)} /> {locale === "en-US" ? tool : formatToolName(tool)}
                                </button>
                              ))}
                            </div>
                            <div style={{ display: "grid", gap: 4 }}>
                              <span className="subtle" style={{ fontSize: 10.5 }}>
                                {pickLocale(locale, "内置浏览器工具", "Embedded Browser Tools")}
                              </span>
                              <div className="tool-pills">
                                {BROWSER_TOOL_GROUP.map((tool) => (
                                  <button
                                    key={tool}
                                    type="button"
                                    className={`tool-toggle ${activeTools.includes(tool) ? "on" : ""}`}
                                    aria-pressed={activeTools.includes(tool)}
                                    onClick={() => toggleTool(tool)}
                                  >
                                    <ToggleMark on={activeTools.includes(tool)} /> {locale === "en-US" ? tool : (builtinToolMeta[tool]?.name ?? formatToolName(tool))}
                                  </button>
                                ))}
                              </div>
                            </div>
                            <div style={{ display: "grid", gap: 4 }}>
                              <span className="subtle" style={{ fontSize: 10.5 }}>
                                {pickLocale(locale, "内置电脑控制工具（需先开启设置总开关）", "Desktop Control Tools (requires global switch in Settings)")}
                              </span>
                              <div className="tool-pills">
                                {DESKTOP_TOOL_GROUP.map((tool) => (
                                  <button
                                    key={tool}
                                    type="button"
                                    className={`tool-toggle ${activeTools.includes(tool) ? "on" : ""}`}
                                    aria-pressed={activeTools.includes(tool)}
                                    onClick={() => toggleTool(tool)}
                                  >
                                    <ToggleMark on={activeTools.includes(tool)} /> {locale === "en-US" ? tool : (builtinToolMeta[tool]?.name ?? formatToolName(tool))}
                                  </button>
                                ))}
                              </div>
                            </div>
                          </div>
                        )}
                      {nodeClass === "agent" && <CabinetMountField transport={transport}
                        value={draft.cabinetMounts}
                        vaultEnabled={resolveUiKnowledgeMode(draft.knowledgeAccess?.vault, draft.toolMode) !== "off"}
                        writable={draft.authority?.role === "commander" &&
                          (draft.toolMode === "readwrite" || draft.toolMode === "custom") &&
                          resolveUiKnowledgeMode(draft.knowledgeAccess?.vault, draft.toolMode) === "readwrite"}
                        onChange={ids => setDraftPath("cabinetMounts", ids, { immediate: true })} />}
                      {draft.toolMode !== "none" && (
                        <NodeKnowledgeAccessField
                          toolMode={draft.toolMode}
                          value={draft.knowledgeAccess}
                          locale={locale}
                          onChange={(next) => setDraftPath("knowledgeAccess", next, { immediate: true })}
                        />
                      )}
                      {draft.toolMode !== "none" && mcpCatalog.filter((m) => m.enabled).length > 0 && (
                        <div className="field schema-field" data-testid="inspector-mcp-grants">
                          <span className="field-label">{pickLocale(locale, "扩展与 MCP（按需开启）", "Extensions & MCP (Opt-in)")}</span>
                          <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
                            {mcpCatalog
                              .filter((m) => m.enabled)
                              .map((m) => {
                                const cur = Array.isArray(draft.mcpServers) ? draft.mcpServers : [];
                                const checked = cur.includes(m.id);
                                return (
                                  <button
                                    key={m.id}
                                    type="button"
                                    className={`tool-chip ${checked ? "on" : ""}`}
                                    onClick={() => {
                                      const next = checked ? cur.filter((id) => id !== m.id) : [...cur, m.id];
                                      setDraftPath("mcpServers", next, { immediate: true });
                                    }}
                                  >
                                    <ToggleMark on={checked} /> {m.name}
                                  </button>
                                );
                              })}
                          </div>
                        </div>
                      )}
                      {draft.toolMode !== "none" && cliCatalog.filter((k) => k.enabled).length > 0 && (
                        <div className="field schema-field" data-testid="inspector-cli-grants">
                          <span className="field-label">{pickLocale(locale, "CLI 应用工具套件（并发装载）", "App CLI Tool Kits (Concurrent)")}</span>
                          <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
                            {cliCatalog
                              .filter((k) => k.enabled)
                              .map((k) => {
                                const cur = Array.isArray(draft.cliToolKits) ? draft.cliToolKits : [];
                                const checked = cur.includes(k.id);
                                return (
                                  <button
                                    key={k.id}
                                    type="button"
                                    className={`tool-chip ${checked ? "on" : ""}`}
                                    title={k.command}
                                    onClick={() => {
                                      const next = checked ? cur.filter((id) => id !== k.id) : [...cur, k.id];
                                      setDraftPath("cliToolKits", next, { immediate: true });
                                    }}
                                  >
                                    <ToggleMark on={checked} /> {k.name}
                                  </button>
                                );
                              })}
                          </div>
                        </div>
                      )}

                      {/* 节点级 AI 工具提示词覆写（toolPromptOverrides） */}
                      {(() => {
                        const mountedMcpIds = Array.isArray(draft.mcpServers) ? draft.mcpServers : [];
                        const mcpToolEntries: Array<{ id: string; label: string; globalPrompt?: string }> = [];
                        for (const srvId of mountedMcpIds) {
                          const srv = mcpCatalog.find((m) => m.id === srvId && m.enabled);
                          if (!srv?.cachedTools) continue;
                          for (const tool of srv.cachedTools) {
                            mcpToolEntries.push({
                              id: `mcp__${srv.id}__${tool.name}`,
                              label: `${srv.name} · ${tool.name}`,
                              globalPrompt: tool.effectiveAiPrompt ?? tool.description,
                            });
                          }
                        }
                        const mountedCliIds = Array.isArray(draft.cliToolKits) ? draft.cliToolKits : [];
                        const cliToolEntries: Array<{ id: string; label: string; globalPrompt?: string }> = [];
                        for (const kitId of mountedCliIds) {
                          const kit = cliCatalog.find((k) => k.id === kitId && k.enabled);
                          if (!kit) continue;
                          for (const cmd of kit.commands ?? []) {
                            cliToolEntries.push({
                              id: `cli__${kit.id}__${cmd.name}`,
                              label: `${kit.name} · ${cmd.name}`,
                              globalPrompt: cmd.effectiveAiPrompt ?? cmd.description,
                            });
                          }
                        }
                        const vaultAccessMode = resolveUiKnowledgeMode(draft.knowledgeAccess?.vault, draft.toolMode);
                        const kbAccessMode = resolveUiKnowledgeMode(draft.knowledgeAccess?.knowledgeLibrary, draft.toolMode);
                        const knowledgeSuiteToolIds: string[] = [
                          ...(vaultAccessMode === "off"
                            ? []
                            : vaultAccessMode === "readonly"
                              ? VAULT_BUILTIN_TOOL_IDS.filter((id) => !id.endsWith("write") && !id.endsWith("append") && !id.endsWith("kv_set"))
                              : [...VAULT_BUILTIN_TOOL_IDS]),
                          ...(kbAccessMode === "off"
                            ? []
                            : kbAccessMode === "readonly"
                              ? KNOWLEDGE_BUILTIN_TOOL_IDS.filter((id) => !id.endsWith("record") && !id.endsWith("anchor") && !id.endsWith("recipe"))
                              : [...KNOWLEDGE_BUILTIN_TOOL_IDS]),
                        ].filter((id) => !activeTools.includes(id));
                        const enabledToolEntries: Array<{ id: string; label: string; globalPrompt?: string }> = [
                          ...[...activeTools, ...knowledgeSuiteToolIds].map((toolId) => ({
                            id: toolId,
                            label: locale === "en-US" ? toolId : (builtinToolMeta[toolId]?.name ?? formatToolName(toolId)),
                            globalPrompt: builtinToolMeta[toolId]?.effectiveAiPrompt,
                          })),
                          ...mcpToolEntries,
                          ...cliToolEntries,
                        ];
                        const overridesMap: Record<string, string> =
                          draft.toolPromptOverrides && typeof draft.toolPromptOverrides === "object"
                            ? draft.toolPromptOverrides
                            : {};
                        const overriddenCount = Object.values(overridesMap).filter((v) => typeof v === "string" && v.trim().length > 0).length;
                        if (enabledToolEntries.length === 0 && overriddenCount === 0) return null;

                        const setNodeToolOverride = (toolId: string, nextVal: string, immediate = false): void => {
                          const next: Record<string, string> = { ...overridesMap };
                          if (nextVal.trim().length === 0) {
                            delete next[toolId];
                          } else {
                            next[toolId] = nextVal;
                          }
                          setDraftPath("toolPromptOverrides", Object.keys(next).length > 0 ? next : undefined, { immediate });
                        };

                        return (
                          <div className="field schema-field" data-testid="inspector-tool-prompt-overrides" style={{ display: "grid", gap: 6 }}>
                            <button
                              type="button"
                              className="link insp-subtoggle"
                              data-testid="inspector-tool-overrides-toggle"
                              aria-expanded={toolOverridesOpen}
                              onClick={() => setToolOverridesOpen((v) => !v)}
                            >
                              {pickLocale(
                                locale,
                                `节点级 AI 提示词覆写${overriddenCount > 0 ? `（已覆写 ${overriddenCount} 项）` : "（按需定制）"}`,
                                `Per-Node AI Prompt Overrides${overriddenCount > 0 ? ` (${overriddenCount} active)` : " (Optional)"}`,
                              )}
                              <UiIcon name={toolOverridesOpen ? "chevron-up" : "chevron-down"} size={10} />
                            </button>
                            {toolOverridesOpen && (
                              <div
                                style={{
                                  padding: "8px 10px",
                                  borderRadius: 9,
                                  border: "1px solid var(--border)",
                                  background: "var(--surface-2)",
                                  color: "var(--text-1)",
                                  display: "grid",
                                  gap: 8,
                                }}
                              >
                                <p className="hint" style={{ margin: 0 }}>
                                  {pickLocale(
                                    locale,
                                    "仅影响当前节点传给 AI 模型的工具提示词，绝不修改全局工具注释或其他节点（留空则继承全局设置）。",
                                    "Overrides only the tool prompt sent to the model for this node; leaves global annotations and other nodes untouched (blank inherits global).",
                                  )}
                                </p>
                                {enabledToolEntries.map((entry) => {
                                  const val = overridesMap[entry.id] ?? "";
                                  const isCustom = val.trim().length > 0;
                                  const tok = estimatePromptTokens(val.trim() || entry.globalPrompt || "");
                                  return (
                                    <div
                                      key={entry.id}
                                      data-testid={`inspector-tool-override-row-${entry.id}`}
                                      style={{
                                        padding: "7px 8px",
                                        borderRadius: 7,
                                        border: `1px solid ${isCustom ? "var(--accent-solid, var(--theme-accent))" : "var(--border)"}`,
                                        background: "var(--surface-1)",
                                        display: "grid",
                                        gap: 4,
                                      }}
                                    >
                                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                                        <span className="mono" style={{ fontSize: 11, fontWeight: 600, color: "var(--text-1)" }}>
                                          {entry.label}
                                        </span>
                                        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                                          <span className="badge mono" style={{ fontSize: 9.5 }}>~{tok} tok</span>
                                          {isCustom && (
                                            <button
                                              type="button"
                                              className="link"
                                              onClick={() => setNodeToolOverride(entry.id, "", true)}
                                            >
                                              {pickLocale(locale, "清除", "Clear")}
                                            </button>
                                          )}
                                        </div>
                                      </div>
                                      <textarea
                                        rows={2}
                                        className="mono"
                                        data-testid={`inspector-tool-override-input-${entry.id}`}
                                        value={val}
                                        placeholder={
                                          entry.globalPrompt
                                            ? pickLocale(locale, `留空继承全局：${entry.globalPrompt}`, `Blank inherits global: ${entry.globalPrompt}`)
                                            : pickLocale(locale, "例如：Only read prices, never click checkout", "e.g. Only read prices, never click checkout")
                                        }
                                        onChange={(e) => setNodeToolOverride(entry.id, e.target.value, false)}
                                        style={{
                                          width: "100%",
                                          fontSize: 11,
                                          padding: "5px 7px",
                                          borderRadius: 6,
                                          border: "1px solid var(--border)",
                                          background: "var(--surface-2)",
                                          color: "var(--text-1)",
                                          resize: "vertical",
                                        }}
                                      />
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        );
                      })()}

                      {/* 内置浏览器节点安全策略（browser_* 或 config.browser 存在时展示） */}
                      {(activeTools.some((t) => t.startsWith("browser_")) || Boolean(draft.browser)) && (
                        <div
                          className="field schema-field"
                          data-testid="inspector-browser-policy"
                          style={{
                            padding: "10px",
                            borderRadius: 10,
                            border: "1px solid color-mix(in srgb, var(--violet, #7C3AED) 36%, var(--border))",
                            background: "color-mix(in srgb, var(--violet, #7C3AED) 7%, var(--surface-2))",
                            color: "var(--text-1)",
                            display: "grid",
                            gap: 8,
                          }}
                        >
                          <span className="eyebrow" style={{ margin: 0 }}>
                            {pickLocale(locale, "BROWSER POLICY · 浏览器安全策略", "BROWSER POLICY")}
                          </span>
                          <label style={{ display: "grid", gap: 4, fontSize: 11.5 }}>
                            {pickLocale(locale, "初始网址（startUrl）", "Start URL (startUrl)")}
                            <input
                              data-testid="inspector-browser-start-url"
                              className="mono"
                              value={String(browserConfig.startUrl ?? "")}
                              placeholder="https://example.com"
                              onChange={(e) => setBrowserConfig({ startUrl: e.target.value })}
                            />
                          </label>
                          <label style={{ display: "grid", gap: 4, fontSize: 11.5 }}>
                            {pickLocale(locale, "允许域名白名单（逗号或换行分隔，留空不限）", "Allowed Domains (comma or newline separated; empty = any)")}
                            <textarea
                              rows={2}
                              className="mono"
                              data-testid="inspector-browser-allowed-domains"
                              value={rawListFields["browser.allowedDomains"] ?? lineText(browserConfig.allowedDomains)}
                              placeholder={"example.com\n*.github.com"}
                              onChange={(e) => {
                                const raw = e.target.value;
                                setRawListFields((prev) => ({ ...prev, "browser.allowedDomains": raw }));
                                setBrowserConfig({ allowedDomains: splitComma(raw) });
                              }}
                              onBlur={() =>
                                setRawListFields((prev) => {
                                  const next = { ...prev };
                                  delete next["browser.allowedDomains"];
                                  return next;
                                })
                              }
                            />
                          </label>
                          <label style={{ display: "grid", gap: 4, fontSize: 11.5 }}>
                            {pickLocale(locale, "禁止域名黑名单（逗号或换行分隔）", "Blocked Domains (comma or newline separated)")}
                            <textarea
                              rows={2}
                              className="mono"
                              data-testid="inspector-browser-blocked-domains"
                              value={rawListFields["browser.blockedDomains"] ?? lineText(browserConfig.blockedDomains)}
                              placeholder={"pay.example.com\ncheckout.example.com"}
                              onChange={(e) => {
                                const raw = e.target.value;
                                setRawListFields((prev) => ({ ...prev, "browser.blockedDomains": raw }));
                                setBrowserConfig({ blockedDomains: splitComma(raw) });
                              }}
                              onBlur={() =>
                                setRawListFields((prev) => {
                                  const next = { ...prev };
                                  delete next["browser.blockedDomains"];
                                  return next;
                                })
                              }
                            />
                          </label>
                          <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11.5, cursor: "pointer" }}>
                            <input
                              type="checkbox"
                              data-testid="inspector-browser-require-human"
                              checked={browserConfig.requireHumanOnSensitive !== false}
                              onChange={(e) =>
                                setBrowserConfig({ requireHumanOnSensitive: e.target.checked }, { immediate: true })
                              }
                            />
                            {pickLocale(locale, "支付 / 登录 / 提交前暂停请求人工确认", "Pause for human confirmation before payment / login / submit")}
                          </label>
                        </div>
                      )}

                      {/* 内置电脑控制护栏策略（desktop_* 或 config.desktop 存在时展示） */}
                      {(activeTools.some((t) => t.startsWith("desktop_")) || Boolean(draft.desktop)) && (
                        <div
                          className="field schema-field"
                          data-testid="inspector-desktop-guardrails"
                          style={{
                            padding: "10px",
                            borderRadius: 10,
                            border: "1px solid color-mix(in srgb, var(--red, #DC2626) 40%, var(--border))",
                            background: "color-mix(in srgb, var(--red, #DC2626) 7%, var(--surface-2))",
                            color: "var(--text-1)",
                            display: "grid",
                            gap: 8,
                          }}
                        >
                          <span className="eyebrow" style={{ margin: 0 }}>
                            {pickLocale(locale, "DESKTOP GUARDRAILS · 电脑操控安全护栏", "DESKTOP CONTROL GUARDRAILS")}
                          </span>
                          <div
                            data-testid="inspector-desktop-global-reminder"
                            style={{
                              padding: "6px 8px",
                              borderRadius: 7,
                              border: `1px solid ${
                                globalDesktopSettings?.enabled
                                  ? "color-mix(in srgb, var(--green, #059669) 40%, var(--border))"
                                  : "color-mix(in srgb, var(--red, #DC2626) 45%, var(--border))"
                              }`,
                              background: "var(--surface-1)",
                              fontSize: 11,
                              color: "var(--text-1)",
                              lineHeight: 1.45,
                            }}
                          >
                            {globalDesktopSettings?.enabled ? (
                              <>
                                <span style={{ display: "inline-flex", marginTop: 1 }}><UiIcon name="check-circle" size={11} /></span>
                                <span>{pickLocale(
                                  locale,
                                  "全局「内置电脑控制」总开关已开启；本节点将严格受以下窗口锁与步数上限约束。",
                                  "Global Desktop Control master switch is enabled; this node is strictly constrained by the window lock and step cap below.",
                                )}</span>
                              </>
                            ) : (
                              <>
                                <span style={{ display: "inline-flex", marginTop: 1 }}><UiIcon name="alert" size={11} /></span>
                                <span>{pickLocale(
                                  locale,
                                  "提醒：全局「内置电脑控制」总开关当前处于关闭状态。请在「设置 → 扩展与 MCP」中开启总开关后，本节点才可执行桌面操控。",
                                  "Global Desktop Control master switch is currently OFF. Enable it in Settings → Extensions & MCP before running this node.",
                                )}</span>
                              </>
                            )}
                          </div>
                          <label style={{ display: "grid", gap: 4, fontSize: 11.5 }}>
                            {pickLocale(locale, "窗口作用域锁（仅允许操控匹配的标题或进程名）", "Window Scope Lock (matching title or process name)")}
                            <input
                              data-testid="inspector-desktop-window-scope"
                              value={String(desktopConfig.windowScope ?? "")}
                              placeholder={globalDesktopSettings?.defaultWindowScope || pickLocale(locale, "例如：微信|Excel|记事本", "e.g. WeChat|Excel|Notepad")}
                              onChange={(e) => setDesktopConfig({ windowScope: e.target.value })}
                            />
                          </label>
                          <label style={{ display: "grid", gap: 4, fontSize: 11.5 }}>
                            {pickLocale(locale, "最大操控步数（maxSteps）", "Max Steps (maxSteps)")}
                            <input
                              type="number"
                              min={1}
                              max={500}
                              data-testid="inspector-desktop-max-steps"
                              value={desktopConfig.maxSteps ?? globalDesktopSettings?.defaultMaxSteps ?? 30}
                              onChange={(e) => {
                                const parsed = Number(e.target.value);
                                setDesktopConfig({
                                  maxSteps: Number.isFinite(parsed) ? Math.max(1, Math.min(500, Math.round(parsed))) : 30,
                                });
                              }}
                            />
                          </label>
                          <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11.5, cursor: "pointer" }}>
                            <input
                              type="checkbox"
                              data-testid="inspector-desktop-capture-every-step"
                              checked={desktopConfig.captureEveryStep !== false}
                              onChange={(e) =>
                                setDesktopConfig({ captureEveryStep: e.target.checked }, { immediate: true })
                              }
                            />
                            {pickLocale(locale, "每步自动截屏留痕", "Capture screenshot on every step")}
                          </label>
                          <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11.5, cursor: "pointer" }}>
                            <input
                              type="checkbox"
                              data-testid="inspector-desktop-allow-launch"
                              checked={Boolean(desktopConfig.allowLaunchApp)}
                              onChange={(e) =>
                                setDesktopConfig({ allowLaunchApp: e.target.checked }, { immediate: true })
                              }
                            />
                            {pickLocale(locale, "允许启动新应用（默认关闭）", "Allow launching apps (off by default)")}
                          </label>
                        </div>
                      )}

                      {kindSpec.showMountGrants && renderMountGrants()}
                        </div>
                      </details>
    </>
  );
}
