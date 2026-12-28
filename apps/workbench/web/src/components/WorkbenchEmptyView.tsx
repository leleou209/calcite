/**
 * 工作台空标签起始页（关闭全部顶栏标签页后的干净空态视图）。
 *
 * 快捷卡片完全由 `shell/tab-page-registry.ts`（`getEmptyQuickCardSpecs()`）派生，
 * 保证与顶栏 `+` 菜单及左侧边栏 100% 同源，不遗漏 `triggers` / `data-knowledge` / `desktop`。
 */
import type { GraphTemplateId } from "../types.ts";
import type { WorkbenchTabKind } from "../lib/workbench-tabs.ts";
import { getEmptyQuickCardSpecs } from "../shell/tab-page-registry.ts";
import { SCENARIO_STARTERS } from "../features/graphs/scenario-templates.ts";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import { UiIcon } from "./icons.tsx";

export interface WorkbenchEmptyViewProps {
  projectName?: string;
  graphs: Array<{ graphId: string; name: string }>;
  onNewGraph: (template?: GraphTemplateId) => void;
  onOpenGraphTab: (graphId: string) => void;
  onOpenKindTab: (kind: Exclude<WorkbenchTabKind, "canvas" | "versions">) => void;
}

export function WorkbenchEmptyView({
  projectName,
  graphs,
  onNewGraph,
  onOpenGraphTab,
  onOpenKindTab,
}: WorkbenchEmptyViewProps) {
  const [locale] = useLocale();
  const isZh = locale !== "en-US";
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const quickTools = getEmptyQuickCardSpecs();

  return (
    <div className="wb-empty-tabs-view" data-testid="wb-empty-tabs-view">
      <div className="wb-empty-tabs-inner">
        <div className="wb-empty-tabs-head">
          <div className="wb-empty-tabs-mark" aria-hidden="true">
            <UiIcon name="layers" size={20} />
          </div>
          <h2>{L("当前没有打开的标签页", "No Open Tabs")}</h2>
          <p>
            {projectName
              ? L(`当前项目：${projectName} · 从下方快速打开产线或工作台工具，或点击顶栏「+」新建标签。`, `Project: ${projectName} · Open a pipeline or tool below, or click + in the tab bar.`)
              : L("从下方快速打开产线或工作台工具，或点击顶栏「+」新建标签。", "Open a pipeline or tool below, or click + in the tab bar.")}
          </p>
          <div className="wb-empty-tabs-primary">
            <button
              type="button"
              className="btn small primary"
              data-testid="wb-empty-new-graph-btn"
              onClick={() => onNewGraph()}
            >
              <UiIcon name="plus" size={13} />
              <span>{L("新建产线", "New Pipeline")}</span>
            </button>
            {graphs[0] && (
              <button
                type="button"
                className="btn small"
                data-testid="wb-empty-reopen-graph-btn"
                onClick={() => onOpenGraphTab(graphs[0]!.graphId)}
              >
                <UiIcon name="workflow" size={13} />
                <span>{L(`打开「${graphs[0].name}」`, `Open "${graphs[0].name}"`)}</span>
              </button>
            )}
          </div>
        </div>

        <section className="wb-empty-tabs-section" data-testid="wb-empty-scenarios-section">
          <div className="wb-empty-tabs-section-title">
            <UiIcon name="sparkles" size={12} />
            <span>{L("核心场景模板", "Core Scenario Templates")}</span>
          </div>
          <div className="wb-empty-tabs-tools">
            {SCENARIO_STARTERS.map((spec) => (
              <button
                key={spec.id}
                type="button"
                className="wb-empty-tabs-tool-card"
                data-testid={`wb-empty-scenario-${spec.id}`}
                onClick={() => onNewGraph(spec.templateId)}
              >
                <span className="wb-empty-tabs-tool-icon" aria-hidden="true">
                  <UiIcon name={spec.icon} size={14} />
                </span>
                <span className="wb-empty-tabs-tool-label">
                  {L(spec.titleZh, spec.titleEn)}
                </span>
              </button>
            ))}
          </div>
        </section>

        {graphs.length > 0 && (
          <section className="wb-empty-tabs-section">
            <div className="wb-empty-tabs-section-title">
              <UiIcon name="workflow" size={12} />
              <span>{L("项目产线", "Project Pipelines")}</span>
            </div>
            <div className="wb-empty-tabs-chips">
              {graphs.slice(0, 10).map((g) => (
                <button
                  key={g.graphId}
                  type="button"
                  className="wb-empty-tabs-chip"
                  onClick={() => onOpenGraphTab(g.graphId)}
                >
                  <UiIcon name="workflow" size={12} />
                  <span>{g.name}</span>
                </button>
              ))}
            </div>
          </section>
        )}

        <section className="wb-empty-tabs-section">
          <div className="wb-empty-tabs-section-title">
            <UiIcon name="grid" size={12} />
            <span>{L("工作台工具", "Workbench Tools")}</span>
          </div>
          <div className="wb-empty-tabs-tools">
            {quickTools.map((spec) => (
              <button
                key={spec.kind}
                type="button"
                className="wb-empty-tabs-tool-card"
                data-testid={`wb-empty-tool-${spec.kind}`}
                onClick={() => {
                  if (spec.kind !== "canvas" && spec.kind !== "versions") {
                    onOpenKindTab(spec.kind);
                  }
                }}
              >
                <span className="wb-empty-tabs-tool-icon" aria-hidden="true">
                  <UiIcon name={spec.meta.icon} size={14} />
                </span>
                <span className="wb-empty-tabs-tool-label">
                  {isZh ? spec.meta.labels.zh : spec.meta.labels.en}
                </span>
                {spec.meta.shortcut && <kbd className="wb-empty-tabs-kbd">{spec.meta.shortcut}</kbd>}
              </button>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
