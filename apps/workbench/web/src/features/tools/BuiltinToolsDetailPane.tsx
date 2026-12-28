/**
 * U08 · BuiltinToolsDetailPane —— 内置工具 9 域文件夹树面板。
 */
import type { Dispatch, SetStateAction } from "react";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import { UiIcon } from "../../components/icons.tsx";
import {
  RISK_BADGE_META,
  estimatePromptTokens,
  inferRiskLevel,
  localizeBuiltinTool,
  type BuiltinToolItem,
  type DualEditorTarget,
} from "./tools-helpers.ts";

export interface BuiltinToolsDetailPaneProps {
  locale: LocaleId;
  builtinCount: number;
  treeSearch: string;
  setTreeSearch: (v: string) => void;
  showBuiltins: boolean;
  setShowBuiltins: Dispatch<SetStateAction<boolean>>;
  groupedBuiltinTools: Array<{ key: string; label: string; labelEn: string; items: BuiltinToolItem[] }>;
  filteredBuiltinGroups: Array<{ key: string; label: string; labelEn: string; items: BuiltinToolItem[] }>;
  collapsedBuiltinKits: Record<string, boolean>;
  setCollapsedBuiltinKits: Dispatch<SetStateAction<Record<string, boolean>>>;
  dualEditor: DualEditorTarget | null;
  openBuiltinDualEditor: (item: BuiltinToolItem) => void;
}

export function BuiltinToolsDetailPane({
  locale,
  builtinCount,
  treeSearch,
  setTreeSearch,
  showBuiltins,
  setShowBuiltins,
  groupedBuiltinTools,
  filteredBuiltinGroups,
  collapsedBuiltinKits,
  setCollapsedBuiltinKits,
  dualEditor,
  openBuiltinDualEditor,
}: BuiltinToolsDetailPaneProps) {
  const data = { builtinTools: { length: builtinCount } };
  return (
    <section className="paper-panel" data-testid="builtin-tools-section" style={{ display: "grid", gap: 10 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
          <UiIcon name="wrench" size={15} />
          <span className="eyebrow" style={{ margin: 0 }}>
            {pickLocale(
              locale,
              `内置工具文件夹 (${groupedBuiltinTools.length} 目录 · ${data.builtinTools.length} 项)`,
              `BUILT-IN TOOL FOLDERS (${groupedBuiltinTools.length} folders · ${data.builtinTools.length} tools)`,
            )}
          </span>
        </div>
        <button
          type="button"
          className="btn tiny ghost"
          onClick={() => {
            const anyOpen = groupedBuiltinTools.some((g) => !collapsedBuiltinKits[g.key]);
            const next: Record<string, boolean> = {};
            for (const g of groupedBuiltinTools) next[g.key] = anyOpen;
            setCollapsedBuiltinKits(next);
            setShowBuiltins(true);
          }}
        >
          {groupedBuiltinTools.some((g) => !collapsedBuiltinKits[g.key])
            ? pickLocale(locale, "全部折叠", "Collapse All")
            : pickLocale(locale, "全部展开", "Expand All")}
        </button>
      </div>

      <div className="tools-search-bar">
        <input
          className="input"
          style={{ flex: 1, minWidth: 160, fontSize: 12, padding: "5px 9px" }}
          value={treeSearch}
          onChange={(e) => setTreeSearch(e.target.value)}
          placeholder={pickLocale(locale, "搜索内置工具文件夹、工具名或说明…", "Filter built-in folders or tools…")}
        />
      </div>

      {showBuiltins && (
        <div className="tools-tree-root">
          {filteredBuiltinGroups.map((group) => {
            const kitOpen = !collapsedBuiltinKits[group.key];
            const kitTokens = group.items.reduce(
              (acc, item) => acc + (item.estimatedTokens ?? estimatePromptTokens(item.effectiveAiPrompt ?? item.aiPrompt ?? "")),
              0,
            );
            return (
              <div key={group.key} className="tools-folder-node" data-testid={`builtin-group-${group.key}`}>
                <div className="tools-folder-row">
                  <button
                    type="button"
                    className="tools-folder-trigger"
                    onClick={() => setCollapsedBuiltinKits((prev) => ({ ...prev, [group.key]: kitOpen }))}
                  >
                    <UiIcon name={kitOpen ? "chevron-down" : "chevron-right"} size={12} />
                    <UiIcon name="folder" size={13} />
                    <span className="tools-folder-title">{group.label}</span>
                    <span className="tools-folder-meta">
                      <span className="badge mono" style={{ fontSize: 9.5 }}>{group.items.length}</span>
                      <span className="badge mono" style={{ fontSize: 9.5, color: "var(--text-2)" }}>~{kitTokens} tok</span>
                    </span>
                  </button>
                </div>

                {kitOpen && (
                  <div className="tools-folder-children">
                    {group.items.map((t) => {
                      const risk = inferRiskLevel(t);
                      const riskMeta = RISK_BADGE_META[risk];
                      const toolDisplay = localizeBuiltinTool(t, locale);
                      const summaryText = t.humanNote || toolDisplay.summary;
                      const tok = t.estimatedTokens ?? estimatePromptTokens(t.effectiveAiPrompt ?? t.aiPrompt ?? "");
                      const isEditing = dualEditor?.toolKey === t.id;
                      const hasCustom = Boolean(t.humanNote || t.aiPromptOverride);
                      return (
                        <button
                          key={t.id}
                          type="button"
                          className={`tools-leaf-row ${isEditing ? "selected" : ""}`}
                          data-testid={`builtin-tool-row-${t.id}`}
                          onClick={() => openBuiltinDualEditor(t)}
                        >
                          <span className="tools-leaf-main">
                            <span className="tools-leaf-title">
                              <span className="mono" style={{ fontSize: 11.5, fontWeight: 600 }}>{toolDisplay.name}</span>
                              <span
                                className="badge"
                                style={{
                                  fontSize: 9.5,
                                  background: `color-mix(in srgb, ${riskMeta.color} 14%, var(--surface-1))`,
                                  borderColor: `color-mix(in srgb, ${riskMeta.color} 42%, var(--border))`,
                                  color: `color-mix(in srgb, ${riskMeta.color} 45%, var(--text-1))`,
                                }}
                              >
                                {pickLocale(locale, riskMeta.label, riskMeta.labelEn)}
                              </span>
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
                            <span className="tools-leaf-summary">{summaryText}</span>
                          </span>
                          <span className="badge mono" style={{ fontSize: 9.5, flexShrink: 0 }}>~{tok} tok</span>
                        </button>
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
