/**
 * Wave 28 · 左侧边栏「定时任务与触发器」项目树状管理组件。
 *
 * 产品语义：
 * - 统一管理项目内全部定时触发节点、定时任务、文件监听与 Webhook 触发任务；
 * - 按触发对象所属单位组织（各产线 / AI 助手与监督治理 / 异常待修复）；
 * - 支持行内一键启停、实时状态灯、跨产线定位画布节点、直达调度中心新建/管理。
 */
import { useCallback, useEffect, useState } from "react";
import type { DaemonTransport } from "../api/transport.ts";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import {
  formatFolderUnitName,
  formatNextFireRelative,
  formatTriggerRuleShort,
  formatTriggerStatusLabel,
} from "../lib/triggers-tree.ts";
import type {
  TriggerFolderGroup,
  TriggerKind,
  TriggerListResult,
  WorkspaceTriggerItem,
} from "../types.ts";
import { IconGraph, IconPlus, UiIcon } from "./icons.tsx";

export interface LeftSchedulesSectionProps {
  transport: DaemonTransport;
  /** 当前活动产线 ID（顶部 `+` 优先为当前产线新建触发规则）。 */
  activeGraphId?: string | null;
  /** 项目/产线变更刷新键。 */
  refreshKey?: string;
  /** 拓扑更新计数（画布编辑触发器节点时同步刷新）。 */
  topologyVersionKey?: string;
  /** 打开调度中心页签（可选预选某条任务，或按所属单位直接打开新建）。 */
  onOpenTriggersHub: (opts?: {
    selectedId?: string;
    createForUnit?: { unitType: "graph" | "assistant"; unitId: string };
  }) => void;
  /** 跨产线打开并定位画布触发器节点。 */
  onLocateCanvasTrigger: (graphId: string, nodeUid: string) => void;
}

function iconForTriggerKind(kind: TriggerKind) {
  if (kind === "file_watch") return <UiIcon name="eye" size={12} />;
  if (kind === "webhook") return <UiIcon name="globe" size={12} />;
  return <UiIcon name="clock" size={12} />;
}

export function LeftSchedulesSection(props: LeftSchedulesSectionProps) {
  const { transport, activeGraphId, refreshKey, topologyVersionKey, onOpenTriggersHub, onLocateCanvasTrigger } = props;
  const [locale] = useLocale();
  const isZh = locale === "zh-CN";
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const [data, setData] = useState<TriggerListResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  const loadTriggers = useCallback(async () => {
    setLoading(true);
    try {
      const res = await transport.rpc<TriggerListResult>("trigger.list", {
        includeEmptyGraphs: false,
        includeEmptyAssistant: false,
      });
      setData(res);
    } catch (err) {
      console.debug("[left-schedules] trigger.list refresh skipped:", err);
    } finally {
      setLoading(false);
    }
  }, [transport]);

  useEffect(() => {
    void loadTriggers();
  }, [loadTriggers, refreshKey, topologyVersionKey]);

  useEffect(() => {
    const onChanged = (): void => {
      void loadTriggers();
    };
    window.addEventListener("calcite:triggers-changed", onChanged);
    return () => window.removeEventListener("calcite:triggers-changed", onChanged);
  }, [loadTriggers]);

  const toggleFolder = (key: string): void => {
    setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const handleToggleItem = async (item: WorkspaceTriggerItem): Promise<void> => {
    if (busyId) return;
    setBusyId(item.id);
    try {
      await transport.rpc("trigger.toggle", { triggerId: item.id, enabled: !item.enabled });
      await loadTriggers();
      window.dispatchEvent(new CustomEvent("calcite:triggers-changed", { detail: { triggerId: item.id } }));
    } catch {
      /* 失败时刷新真实状态 */
      await loadTriggers();
    } finally {
      setBusyId(null);
    }
  };

  const folders: TriggerFolderGroup[] = data?.folders ?? [];
  const totalCount = data?.summary.total ?? 0;
  const enabledCount = data?.summary.enabled ?? 0;

  return (
    <section className="left-pane-section" data-testid="sidebar-section-schedules">
      <div className="left-section-head left-triggers-section-head">
        <span
          className="left-section-title"
          title={L("项目定时任务与触发器（按所属对象分组）", "Project Schedules & Triggers (grouped by target)")}
        >
          {L("定时与触发", "Triggers")}
        </span>
        <div className="left-trigger-head-actions">
          <span
            className="sidebar-count-badge"
            data-testid="sidebar-triggers-count"
            title={L(`已启用 ${enabledCount} / 总计 ${totalCount}`, `${enabledCount} active / ${totalCount} total`)}
          >
            {enabledCount}/{totalCount}
          </span>
          <button
            type="button"
            className="left-mini-btn"
            data-testid="sidebar-new-trigger-btn"
            title={L("新建定时任务或触发器", "New schedule or trigger")}
            onClick={() =>
              onOpenTriggersHub({
                createForUnit: activeGraphId
                  ? { unitType: "graph", unitId: activeGraphId }
                  : { unitType: "assistant", unitId: "assistant" },
              })
            }
          >
            <IconPlus size={11} />
          </button>
          <button
            type="button"
            className="left-mini-btn"
            data-testid="sidebar-open-triggers-hub-btn"
            title={L("打开定时任务与触发器中心", "Open Schedules & Triggers Hub")}
            onClick={() => onOpenTriggersHub()}
          >
            {L("管理", "Manage")}
          </button>
        </div>
      </div>

      {folders.length === 0 ? (
        <div className="sidebar-empty-hint left-triggers-empty" data-testid="sidebar-triggers-empty">
          {loading
            ? L("加载中…", "Loading…")
            : L("暂无触发规则", "No trigger rules yet")}
        </div>
      ) : (
        <div className="left-trigger-folders" data-testid="sidebar-trigger-folders">
          {folders.map((folder) => {
            const folderKey = `${folder.unitType}:${folder.unitId}`;
            const isOpen = !collapsed[folderKey];
            const unitLabel = formatFolderUnitName(folder, isZh);
            return (
              <div
                key={folderKey}
                className={`left-trigger-folder is-${folder.unitType}`}
                data-testid={`sidebar-trigger-folder-${folder.unitType}-${folder.unitId}`}
              >
                <div className="left-trigger-folder-head" role="group" aria-label={unitLabel}>
                  <button
                    type="button"
                    className="left-trigger-folder-toggle"
                    aria-expanded={isOpen}
                    onClick={() => toggleFolder(folderKey)}
                    data-testid={`sidebar-trigger-folder-toggle-${folder.unitType}-${folder.unitId}`}
                  >
                    <span className={`left-trigger-folder-chevron ${isOpen ? "is-open" : ""}`}>
                      <UiIcon name="chevron-right" size={11} />
                    </span>
                    <span className="left-trigger-folder-icon" aria-hidden="true">
                      {folder.unitType === "assistant" ? (
                        <UiIcon name="sparkles" size={12} />
                      ) : folder.unitType === "orphan" ? (
                        <UiIcon name="alert-circle" size={12} />
                      ) : (
                        <IconGraph size={12} />
                      )}
                    </span>
                    <span className="left-trigger-folder-name" title={unitLabel}>
                      {unitLabel}
                    </span>
                    <span className="left-trigger-folder-count">
                      {folder.enabledCount}/{folder.totalCount}
                    </span>
                  </button>
                  {folder.unitType !== "orphan" && (
                    <button
                      type="button"
                      className="left-trigger-folder-add"
                      title={L(`在「${unitLabel}」下新建定时/触发任务`, `Add trigger under ${unitLabel}`)}
                      onClick={() =>
                        onOpenTriggersHub({
                          createForUnit: {
                            unitType: folder.unitType === "assistant" ? "assistant" : "graph",
                            unitId: folder.unitId,
                          },
                        })
                      }
                    >
                      <IconPlus size={11} />
                    </button>
                  )}
                </div>

                {isOpen && (
                  <div className="left-trigger-list">
                    {folder.items.map((item) => {
                      const ruleText = formatTriggerRuleShort(item, isZh);
                      const nextText =
                        item.kind === "schedule" && item.enabled && item.runtime.nextFireAt
                          ? formatNextFireRelative(item.runtime.nextFireAt, isZh)
                          : formatTriggerStatusLabel(item.runtime.status, isZh);
                      const srcTag =
                        item.source === "canvas_node"
                          ? L("节点", "Node")
                          : item.target.kind === "governance_start"
                            ? L("治理", "Gov")
                            : L("任务", "Task");
                      return (
                        <div
                          key={item.id}
                          className={`left-trigger-row ${item.enabled ? "is-armed" : "is-paused"}`}
                          data-testid={`sidebar-trigger-item-${item.id}`}
                        >
                          <button
                            type="button"
                            className="left-trigger-row-main"
                            title={
                              item.source === "canvas_node"
                                ? L(`定位到画布节点：${item.name}`, `Locate canvas node: ${item.name}`)
                                : L(`在调度中心打开：${item.name}`, `Open in Triggers Hub: ${item.name}`)
                            }
                            onClick={() => {
                              if (item.source === "canvas_node" && item.graphId && item.nodeUid) {
                                onLocateCanvasTrigger(item.graphId, item.nodeUid);
                              } else {
                                onOpenTriggersHub({ selectedId: item.id });
                              }
                            }}
                          >
                            <span className="left-trigger-kind-ico" aria-hidden="true">
                              {iconForTriggerKind(item.kind)}
                            </span>
                            <span className="left-trigger-row-body">
                              <span className="left-trigger-row-top">
                                <span className="left-trigger-row-name">{item.name}</span>
                                <span className="left-trigger-src-tag">{srcTag}</span>
                              </span>
                              <span className="left-trigger-row-sub">
                                <span
                                  className={`trigger-status-dot is-${item.runtime.status}`}
                                  title={formatTriggerStatusLabel(item.runtime.status, isZh)}
                                />
                                <span className="left-trigger-rule-text">
                                  {ruleText} · {nextText}
                                </span>
                              </span>
                            </span>
                          </button>

                          <button
                            type="button"
                            role="switch"
                            aria-checked={item.enabled}
                            aria-label={item.enabled ? L("停用触发器", "Disable trigger") : L("启用触发器", "Enable trigger")}
                            title={item.enabled ? L("已启用（点击暂停）", "Enabled (click to pause)") : L("已暂停（点击启用）", "Paused (click to enable)")}
                            className={`trigger-mini-switch ${item.enabled ? "is-on" : ""}`}
                            data-testid={`sidebar-trigger-toggle-${item.id}`}
                            disabled={busyId === item.id}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleToggleItem(item);
                            }}
                          />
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
