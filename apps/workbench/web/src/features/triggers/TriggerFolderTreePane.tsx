/**
 * U11 · TriggerFolderTreePane —— 触发器中心左侧单位文件夹树与搜索区。
 */
import type { TriggerFolderGroup, WorkspaceTriggerItem } from "../../types.ts";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import {
  formatFolderUnitName,
  formatNextFireRelative,
  formatTriggerRuleShort,
  formatTriggerStatusLabel,
} from "../../lib/triggers-tree.ts";
import { IconGraph, IconPlus, UiIcon } from "../../components/icons.tsx";

export interface TriggerFolderTreePaneProps {
  locale: LocaleId;
  isZh: boolean;
  query: string;
  setQuery: (v: string) => void;
  kindFilter: "all" | "schedule" | "file_watch" | "webhook";
  setKindFilter: (v: "all" | "schedule" | "file_watch" | "webhook") => void;
  filteredFolders: TriggerFolderGroup[];
  collapsed: Record<string, boolean>;
  setCollapsed: (fn: (prev: Record<string, boolean>) => Record<string, boolean>) => void;
  selectedId: string | null;
  busy: boolean;
  selectItem: (item: WorkspaceTriggerItem) => void;
  handleToggle: (item: WorkspaceTriggerItem) => void | Promise<void>;
  startCreate: (unit?: { unitType: "graph" | "assistant"; unitId: string }) => void;
}

export function TriggerFolderTreePane({
  locale,
  isZh,
  query,
  setQuery,
  kindFilter,
  setKindFilter,
  filteredFolders,
  collapsed,
  setCollapsed,
  selectedId,
  busy,
  selectItem,
  handleToggle,
  startCreate,
}: TriggerFolderTreePaneProps) {
  const L = (zh: string, en: string) => pickLocale(locale, zh, en);
  return (
        <aside className="triggers-hub-tree-pane" data-testid="triggers-hub-folder-tree">
          <div className="triggers-hub-tree-toolbar">
            <input
              type="search"
              className="triggers-input"
              data-testid="triggers-hub-search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={L("搜索任务名、所属产线或 ID…", "Search triggers, pipelines, or IDs…")}
            />
            <div className="triggers-hub-filter-chips">
              {(
                [
                  { id: "all", zh: "全部", en: "All" },
                  { id: "schedule", zh: "定时", en: "Schedule" },
                  { id: "file_watch", zh: "文件", en: "Files" },
                  { id: "webhook", zh: "Webhook", en: "Webhook" },
                ] as const
              ).map((chip) => (
                <button
                  key={chip.id}
                  type="button"
                  className={`triggers-preset-chip ${kindFilter === chip.id ? "active" : ""}`}
                  onClick={() => setKindFilter(chip.id)}
                >
                  {isZh ? chip.zh : chip.en}
                </button>
              ))}
            </div>
          </div>

          <div className="triggers-hub-tree-scroll">
            {filteredFolders.map((folder) => {
              const fKey = `${folder.unitType}:${folder.unitId}`;
              const isOpen = !collapsed[fKey];
              const label = formatFolderUnitName(folder, isZh);
              return (
                <div
                  key={fKey}
                  className={`left-trigger-folder is-${folder.unitType}`}
                  data-testid={`hub-folder-${folder.unitType}-${folder.unitId}`}
                >
                  <div className="left-trigger-folder-head">
                    <button
                      type="button"
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 5,
                        flex: 1,
                        minWidth: 0,
                        border: 0,
                        background: "transparent",
                        color: "inherit",
                        padding: 0,
                        cursor: "pointer",
                        textAlign: "left",
                        font: "inherit",
                      }}
                      onClick={() => setCollapsed((prev) => ({ ...prev, [fKey]: !prev[fKey] }))}
                    >
                      <span className={`left-trigger-folder-chevron ${isOpen ? "is-open" : ""}`}>
                        <UiIcon name="chevron-right" size={11} />
                      </span>
                      <span className="left-trigger-folder-icon">
                        {folder.unitType === "assistant" ? (
                          <UiIcon name="sparkles" size={12} />
                        ) : folder.unitType === "orphan" ? (
                          <UiIcon name="alert-circle" size={12} />
                        ) : (
                          <IconGraph size={12} />
                        )}
                      </span>
                      <span className="left-trigger-folder-name">{label}</span>
                      <span className="left-trigger-folder-count">
                        {folder.enabledCount}/{folder.totalCount}
                      </span>
                    </button>
                    {folder.unitType !== "orphan" && (
                      <button
                        type="button"
                        className="left-trigger-folder-add"
                        title={L(`在此单位下新建任务`, `Create trigger under ${label}`)}
                        onClick={() =>
                          startCreate({
                            unitType: folder.unitType === "assistant" ? "assistant" : "graph",
                            unitId: folder.unitId,
                          })
                        }
                      >
                        <IconPlus size={11} />
                      </button>
                    )}
                  </div>
                  {isOpen && (
                    <div className="left-trigger-list">
                      {folder.items.length === 0 ? (
                        <div style={{ padding: "5px 8px", fontSize: 11, color: "var(--text-3)" }}>
                          {L("暂无任务，点右侧 + 新建", "Empty — click + to add")}
                        </div>
                      ) : (
                        folder.items.map((item) => (
                          <div
                            key={item.id}
                            className={`left-trigger-row ${item.enabled ? "is-armed" : "is-paused"}`}
                            style={
                              selectedId === item.id
                                ? {
                                    background: "color-mix(in srgb 10%, transparent)",
                                    borderColor: "color-mix(in srgb 40%, var(--border))",
                                  }
                                : undefined
                            }
                            data-testid={`hub-trigger-row-${item.id}`}
                          >
                            <button
                              type="button"
                              className="left-trigger-row-main"
                              onClick={() => selectItem(item)}
                            >
                              <span className="left-trigger-kind-ico">
                                <UiIcon
                                  name={item.kind === "file_watch" ? "eye" : item.kind === "webhook" ? "globe" : "clock"}
                                  size={12}
                                />
                              </span>
                              <span className="left-trigger-row-body">
                                <span className="left-trigger-row-top">
                                  <span className="left-trigger-row-name">{item.name}</span>
                                  <span className="left-trigger-src-tag">
                                    {item.source === "canvas_node"
                                      ? L("节点", "Node")
                                      : item.target.kind === "governance_start"
                                        ? L("治理", "Gov")
                                        : L("任务", "Task")}
                                  </span>
                                </span>
                                <span className="left-trigger-row-sub">
                                  <span className={`trigger-status-dot is-${item.runtime.status}`} />
                                  <span className="left-trigger-rule-text">
                                    {formatTriggerRuleShort(item, isZh)}
                                  </span>
                                </span>
                              </span>
                            </button>
                            <button
                              type="button"
                              role="switch"
                              aria-checked={item.enabled}
                              className={`trigger-mini-switch ${item.enabled ? "is-on" : ""}`}
                              disabled={busy}
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleToggle(item);
                              }}
                            />
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </aside>

  );
}
