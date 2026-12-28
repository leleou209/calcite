/**
 * U08 · CliToolKitsPane —— 应用 CLI 套件二级文件夹树 + 选中套件详情摘要面板。
 */
import type { Dispatch, SetStateAction } from "react";
import type { CliToolCommandSpec, CliToolKitConfig } from "../../types.ts";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import type { UseConfirmDialogResult } from "../../components/ConfirmAction.tsx";
import { UiIcon } from "../../components/icons.tsx";
import { estimatePromptTokens, humanizeMcpError, type DualEditorTarget } from "./tools-helpers.ts";

export interface CliToolKitsPaneProps {
  locale: LocaleId;
  loading: boolean;
  cliKits: CliToolKitConfig[];
  treeSearch: string;
  setTreeSearch: (v: string) => void;
  filteredCliGroups: Array<{ category: string; kits: CliToolKitConfig[] }>;
  collapsedCliCatFolders: Record<string, boolean>;
  setCollapsedCliCatFolders: Dispatch<SetStateAction<Record<string, boolean>>>;
  expandedCliKitFolders: Record<string, boolean>;
  setExpandedCliKitFolders: Dispatch<SetStateAction<Record<string, boolean>>>;
  selectedCliKitId: string | null;
  setSelectedCliKitId: (id: string | null) => void;
  setCliAddOpen: (v: boolean) => void;
  setCliAddMode: (mode: "assistant" | "manual") => void;
  resetCliForm: () => void;
  startEditCliKit: (kit: CliToolKitConfig) => void;
  toggleCliKit: (kit: CliToolKitConfig) => void | Promise<void>;
  testCliKit: (kit: CliToolKitConfig) => void | Promise<void>;
  removeCliKit: (kit: CliToolKitConfig) => void | Promise<void>;
  handoffCliToAssistant: (input?: { existingKit?: CliToolKitConfig }) => void;
  openCliDualEditor: (kit: CliToolKitConfig, cmd: CliToolCommandSpec) => void;
  busyId: string | null;
  dualEditor: DualEditorTarget | null;
  confirm: UseConfirmDialogResult;
}

export function CliToolKitsPane({
  locale,
  loading,
  cliKits,
  treeSearch,
  setTreeSearch,
  filteredCliGroups,
  collapsedCliCatFolders,
  setCollapsedCliCatFolders,
  expandedCliKitFolders,
  setExpandedCliKitFolders,
  selectedCliKitId,
  setSelectedCliKitId,
  setCliAddOpen,
  setCliAddMode,
  resetCliForm,
  startEditCliKit,
  toggleCliKit,
  testCliKit,
  removeCliKit,
  handoffCliToAssistant,
  openCliDualEditor,
  busyId,
  dualEditor,
  confirm,
}: CliToolKitsPaneProps) {
  return (
    <section className="paper-panel" data-testid="cli-kits-list" style={{ display: "grid", gap: 10 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
          <UiIcon name="terminal" size={15} />
          <span className="eyebrow" style={{ margin: 0 }}>
            {pickLocale(locale, `管理应用 CLI 目录 (${cliKits.length})`, `MANAGE APP CLI FOLDERS (${cliKits.length})`)}
          </span>
        </div>
        <button
          type="button"
          className="btn tiny primary"
          data-testid="cli-add-kit-btn"
          onClick={() => {
            resetCliForm();
            setCliAddMode("assistant");
          }}
        >
          <UiIcon name="sparkles" size={11} /> {pickLocale(locale, "+ 加入应用作为 CLI", "+ Add App as CLI")}
        </button>
      </div>

      <div className="tools-search-bar">
        <input
          className="input"
          style={{ flex: 1, minWidth: 160, fontSize: 12, padding: "5px 9px" }}
          value={treeSearch}
          onChange={(e) => setTreeSearch(e.target.value)}
          placeholder={pickLocale(locale, "搜索 CLI 分类、应用名或子命令…", "Filter CLI folders, apps, or commands…")}
        />
      </div>

      {loading ? (
        <p className="hint" style={{ margin: 0 }}>
          {pickLocale(locale, "正在读取 CLI 应用目录…", "Loading CLI folders…")}
        </p>
      ) : filteredCliGroups.length === 0 ? (
        <div
          style={{
            padding: "14px 12px",
            borderRadius: 10,
            border: "1px dashed var(--border)",
            background: "var(--surface-2)",
            display: "grid",
            gap: 6,
          }}
        >
          <strong style={{ fontSize: 12.5, color: "var(--text-1)" }}>
            {pickLocale(locale, "尚未加入应用 CLI 文件夹", "No App CLI Folders Yet")}
          </strong>
          <p className="hint" style={{ margin: 0, lineHeight: 1.55 }}>
            {pickLocale(
              locale,
              "在右侧面板选择「让助手协助」（选定本机应用后直接跳转应用助手预填构建）或「手动加入」，完成后即会按分类文件夹显示在此，并可直接被任意画布节点并发装载。",
              "Use the panel on the right to add an app via Assistant handoff or manual setup. Kits appear here as folders and can be mounted concurrently on any node.",
            )}
          </p>
        </div>
      ) : (
        <div className="tools-tree-root">
          {filteredCliGroups.map((group) => {
            const catOpen = !collapsedCliCatFolders[group.category];
            return (
              <div key={group.category} className="tools-folder-node" data-testid={`cli-cat-folder-${group.category}`}>
                <div className="tools-folder-row">
                  <button
                    type="button"
                    className="tools-folder-trigger"
                    onClick={() =>
                      setCollapsedCliCatFolders((prev) => ({ ...prev, [group.category]: catOpen }))
                    }
                  >
                    <UiIcon name={catOpen ? "chevron-down" : "chevron-right"} size={12} />
                    <UiIcon name="folder" size={13} />
                    <span className="tools-folder-title">{group.category}</span>
                    <span className="badge mono" style={{ fontSize: 9.5 }}>{group.kits.length}</span>
                  </button>
                </div>

                {catOpen && (
                  <div className="tools-folder-children">
                    {group.kits.map((kit) => {
                      const cmdLine = [kit.command, ...(kit.baseArgs ?? [])].join(" ");
                      const cmdCount = kit.commands?.length ?? 0;
                      const kitOpen = expandedCliKitFolders[kit.id] ?? true;
                      const isSelectedKit = selectedCliKitId === kit.id || Boolean(dualEditor?.toolKey.startsWith(`cli__${kit.id}__`));
                      const sourceLabel =
                        kit.source === "assistant"
                          ? pickLocale(locale, "助手", "AI")
                          : kit.source === "cli-anything"
                            ? "CLI-Anything"
                            : pickLocale(locale, "手动", "Manual");
                      return (
                        <div key={kit.id} className="tools-folder-node" data-testid={`cli-kit-card-${kit.id}`}>
                          <div className={`tools-folder-row ${isSelectedKit ? "selected" : ""}`}>
                            <button
                              type="button"
                              className="tools-folder-trigger"
                              onClick={() => {
                                setSelectedCliKitId(kit.id);
                                setExpandedCliKitFolders((prev) => ({ ...prev, [kit.id]: !kitOpen }));
                              }}
                            >
                              <UiIcon name={kitOpen ? "chevron-down" : "chevron-right"} size={12} />
                              <UiIcon name="folder" size={13} />
                              <span className="tools-folder-title">{kit.name}</span>
                              <span className="tools-folder-meta">
                                <span className="badge" style={{ fontSize: 9.5 }}>{sourceLabel}</span>
                                {kit.lastStatus === "ok" && (
                                  <span className="badge ok" style={{ fontSize: 9.5 }}>{cmdCount}</span>
                                )}
                                {kit.lastStatus === "error" && (
                                  <span className="badge danger" style={{ fontSize: 9.5 }} title={kit.lastError}>
                                    {pickLocale(locale, "失败", "Err")}
                                  </span>
                                )}
                              </span>
                            </button>
                            <div className="tools-folder-actions">
                              <button
                                type="button"
                                className="btn tiny"
                                data-testid={`cli-assist-opt-btn-${kit.id}`}
                                onClick={() => handoffCliToAssistant({ existingKit: kit })}
                              >
                                <UiIcon name="sparkles" size={10} />
                              </button>
                              <button
                                type="button"
                                className="btn tiny"
                                data-testid={`cli-edit-btn-${kit.id}`}
                                disabled={busyId === `cli:${kit.id}`}
                                onClick={() => startEditCliKit(kit)}
                              >
                                {pickLocale(locale, "编辑", "Edit")}
                              </button>
                              <button
                                type="button"
                                className="btn tiny"
                                data-testid={`cli-test-btn-${kit.id}`}
                                disabled={busyId === `cli:${kit.id}`}
                                onClick={() => void testCliKit(kit)}
                              >
                                {busyId === `cli:${kit.id}` ? "…" : pickLocale(locale, "探测", "Probe")}
                              </button>
                              <button
                                type="button"
                                className={`btn tiny ${kit.enabled ? "primary" : ""}`}
                                disabled={busyId === `cli:${kit.id}`}
                                onClick={() => void toggleCliKit(kit)}
                              >
                                {kit.enabled ? pickLocale(locale, "启用", "On") : pickLocale(locale, "停用", "Off")}
                              </button>
                              <button
                                type="button"
                                className="btn tiny ghost"
                                disabled={busyId === `cli:${kit.id}`}
                                onClick={() => {
                                  confirm.ask({
                                    title: pickLocale(locale, "移除 CLI 应用套件？", "Remove CLI Tool Kit?"),
                                    message: pickLocale(
                                      locale,
                                      `确认移除 CLI 套件「${kit.name}」？已挂载该套件的节点将不再调用其子命令。`,
                                      `Remove CLI kit "${kit.name}"? Mounted nodes will no longer invoke its commands.`,
                                    ),
                                    detail: cmdLine,
                                    confirmLabel: pickLocale(locale, "确认移除", "Remove"),
                                    tone: "danger",
                                    onConfirm: () => removeCliKit(kit),
                                  });
                                }}
                              >
                                {pickLocale(locale, "移除", "Del")}
                              </button>
                            </div>
                          </div>

                          {kit.lastStatus === "error" && kit.lastError && (
                            <div className="form-error mcp-error-box" data-testid={`cli-card-error-${kit.id}`} role="alert" style={{ marginLeft: 22 }}>
                              <div style={{ fontWeight: 600 }}>{kit.lastError}</div>
                            </div>
                          )}

                          {kitOpen && (
                            <div className="tools-folder-children">
                              <div className="mono hint" style={{ margin: "2px 0 4px", fontSize: 10.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                {cmdLine}{kit.lastVersion ? ` · ${kit.lastVersion}` : ""}
                              </div>
                              {kit.commands && kit.commands.length > 0 ? (
                                kit.commands.map((cmd) => {
                                  const cliKey = `cli__${kit.id}__${cmd.name}`;
                                  const isEditingThis = dualEditor?.toolKey === cliKey;
                                  const tok = cmd.estimatedTokens ?? estimatePromptTokens(cmd.effectiveAiPrompt ?? cmd.description ?? cmd.name);
                                  return (
                                    <button
                                      key={cmd.name}
                                      type="button"
                                      className={`tools-leaf-row ${isEditingThis ? "selected" : ""}`}
                                      data-testid={`cli-tool-btn-${kit.id}-${cmd.name}`}
                                      onClick={() => openCliDualEditor(kit, cmd)}
                                    >
                                      <span className="tools-leaf-main">
                                        <span className="tools-leaf-title">
                                          <span className="mono" style={{ fontSize: 11.5, fontWeight: 600 }}>{cmd.name}</span>
                                          {cmd.readOnly && <span className="badge ok" style={{ fontSize: 9 }}>RO</span>}
                                        </span>
                                        {(cmd.humanNote || cmd.description) && (
                                          <span className="tools-leaf-summary">{cmd.humanNote || cmd.description}</span>
                                        )}
                                      </span>
                                      <span className="badge mono" style={{ fontSize: 9.5, flexShrink: 0 }}>~{tok} tok</span>
                                    </button>
                                  );
                                })
                              ) : (
                                <span className="hint" style={{ fontSize: 11, padding: "4px 6px" }}>
                                  {pickLocale(locale, "点击「探测」自动提取子命令，或直接通过 cli__<id>__run 调用。", "Click Probe to extract subcommands, or invoke via cli__<id>__run.")}
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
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

export interface CliDetailSummaryPaneProps {
  locale: LocaleId;
  selectedCliKit: CliToolKitConfig | null;
}

export function CliDetailSummaryPane({ locale, selectedCliKit }: CliDetailSummaryPaneProps) {
  return (
      <section className="paper-panel" data-testid="cli-detail-summary" style={{ display: "grid", gap: 8 }}>
        <span className="eyebrow" style={{ margin: 0 }}>
          {selectedCliKit
            ? pickLocale(locale, `套件概览 · ${selectedCliKit.name}`, `KIT OVERVIEW · ${selectedCliKit.name}`)
            : pickLocale(locale, "并发装载说明", "CONCURRENT MOUNTING")}
        </span>
        {selectedCliKit ? (
          <>
            <div className="mono" style={{ fontSize: 11, color: "var(--text-1)" }}>
              {[selectedCliKit.command, ...(selectedCliKit.baseArgs ?? [])].join(" ")}
            </div>
            {selectedCliKit.skillPrompt && (
              <p className="hint" style={{ margin: 0, lineHeight: 1.5 }}>{selectedCliKit.skillPrompt}</p>
            )}
            {selectedCliKit.lastHelpExcerpt && (
              <pre
                className="mono"
                style={{
                  margin: 0,
                  padding: 8,
                  borderRadius: 8,
                  background: "var(--surface-2)",
                  border: "1px solid var(--border)",
                  fontSize: 10.5,
                  maxHeight: 160,
                  overflow: "auto",
                  whiteSpace: "pre-wrap",
                }}
              >
                {selectedCliKit.lastHelpExcerpt.slice(0, 1200)}
              </pre>
            )}
          </>
        ) : (
          <p className="hint" style={{ margin: 0, lineHeight: 1.55 }}>
            {pickLocale(
              locale,
              "每个 CLI 套件以独立子进程执行（零全局键鼠锁），可在任意画布节点的属性检查器 →「CLI 应用工具套件」中直接勾选并发装载；点击左侧子命令可在此编辑双通道注释与 AI 提示词。",
              "Each CLI kit runs in isolated subprocesses with zero GUI focus locks. Mount them on any canvas node via Inspector → App CLI Tool Kits, or click any subcommand on the left to edit its dual-channel prompt.",
            )}
          </p>
        )}
      </section>

  );
}
