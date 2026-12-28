/**
 * U05 「产线与版本」统一中心页（全部产线 ｜ 版本 ｜ 分支）。
 * Extracted from legacy `components/Pages.tsx` (Stage 4C).
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { activeProjectOf } from "../../api/transport.ts";
import { CalciteSelect, type CalciteSelectOption } from "../../components/CalciteUi.tsx";
import { IconDiff, IconPlus, UiIcon } from "../../components/icons.tsx";
import { pickLocale, t, useLocale } from "../../lib/i18n.ts";
import type { GraphSummary } from "../../types.ts";
import type { PageProps } from "../runs/run-labels.ts";
import "../../styles/05-features/graph-management-hub.css";
import { exportGraphBundleToFile, importGraphBundleFromFile } from "./graph-bundle-actions.ts";
import { BranchManager, VersionsPage } from "./GraphVersionsPage.tsx";
import { StudioGallery } from "./StudioGalleryPage.tsx";

export function GraphManagementHub(props: PageProps & { activeSubpage?: string }) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [importingBundle, setImportingBundle] = useState(false);
  const [exportingBundle, setExportingBundle] = useState(false);
  const [refreshingGraphs, setRefreshingGraphs] = useState(false);
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const hubRefreshRef = useRef<(() => Promise<void>) | null>(null);
  const activeTab: "gallery" | "versions" | "branches" =
    props.activeSubpage === "versions"
      ? "versions"
      : props.activeSubpage === "branches"
        ? "branches"
        : "gallery";

  const handleRefreshGraphs = async (manual = false): Promise<void> => {
    if (refreshingGraphs) return;
    setRefreshingGraphs(true);
    try {
      if (props.onRefreshGraphs) {
        await props.onRefreshGraphs();
      } else if (props.onRefresh) {
        await props.onRefresh();
      } else {
        await props.transport.rpc<GraphSummary[]>("workspace.list_graphs", {});
      }
      if (manual) {
        props.interactionStore.notify(L("已刷新产线列表", "Pipeline list refreshed"), "success");
      }
    } catch (err) {
      if (manual) {
        props.interactionStore.notify(
          L(`刷新产线失败：${(err as Error).message}`, `Failed to refresh pipelines: ${(err as Error).message}`),
          "error",
        );
      }
    } finally {
      setRefreshingGraphs(false);
    }
  };

  hubRefreshRef.current = () => handleRefreshGraphs(false);

  useEffect(() => {
    if (activeTab !== "gallery") return;
    void hubRefreshRef.current?.();
  }, [activeTab]);

  const handleImportFile = async (file: File | null | undefined): Promise<void> => {
    if (!file || importingBundle) return;
    setImportingBundle(true);
    try {
      await importGraphBundleFromFile({
        file,
        transport: props.transport,
        interactionStore: props.interactionStore,
        onRefresh: props.onRefresh,
        onGraphChange: props.onGraphChange,
        locale,
      });
    } finally {
      setImportingBundle(false);
    }
  };

  const handleExportActive = async (): Promise<void> => {
    const graphId = props.server.activeGraphId;
    if (!graphId || exportingBundle) return;
    setExportingBundle(true);
    try {
      await exportGraphBundleToFile({
        transport: props.transport,
        interactionStore: props.interactionStore,
        graphId,
        graphName: props.server.topology?.name ?? graphId,
        locale,
      });
    } finally {
      setExportingBundle(false);
    }
  };

  const activeProject = activeProjectOf(props.project);
  const projectName = activeProject?.name || L("未选择项目", "No Project");
  const projectPath = activeProject?.path || props.project?.activeWorkspaceDir || undefined;
  const activeGraphId = props.server.activeGraphId ?? "";
  const pipelineOptions = useMemo<CalciteSelectOption[]>(() => {
    const items: CalciteSelectOption[] = props.server.workspaceGraphs.map((g) => ({
      value: g.graphId,
      label: g.name || g.graphId,
      hint: `v${g.version}`,
    }));
    if (activeGraphId && !items.some((item) => item.value === activeGraphId)) {
      items.unshift({
        value: activeGraphId,
        label: props.server.topology?.name || activeGraphId,
        ...(props.server.topology?.version !== undefined ? { hint: `v${props.server.topology.version}` } : {}),
      });
    }
    return items;
  }, [props.server.workspaceGraphs, props.server.topology?.name, props.server.topology?.version, activeGraphId]);

  return (
    <div className="page" data-testid="graph-management-hub">
      <header className="page-head hub-page-head">
        <div className="hub-head-top">
          <nav
            className="graph-hub-breadcrumb"
            aria-label={L("产线与版本路径导航", "Pipeline and version breadcrumb")}
            data-testid="graph-hub-breadcrumb"
          >
            <span className="graph-hub-crumb-project" title={projectPath}>
              <UiIcon name="folder" size={13} />
              {props.onOpenProject ? (
                <button
                  type="button"
                  className="graph-hub-crumb-btn"
                  data-testid="graph-hub-project-crumb"
                  onClick={() => props.onOpenProject?.("workspace")}
                >
                  {projectName}
                </button>
              ) : (
                <span className="graph-hub-crumb-label" data-testid="graph-hub-project-crumb">
                  {projectName}
                </span>
              )}
            </span>
            <span className="graph-hub-crumb-sep" aria-hidden="true">/</span>
            {activeTab === "gallery" ? (
              <h1 className="graph-hub-crumb-current">{L("全部产线", "All Pipelines")}</h1>
            ) : (
              <>
                <CalciteSelect
                  compact
                  className="graph-hub-crumb-select"
                  testId="graph-hub-pipeline-select"
                  value={activeGraphId}
                  disabled={pipelineOptions.length === 0}
                  ariaLabel={L("切换当前产线", "Switch active pipeline")}
                  placeholder={L("选择产线", "Select pipeline")}
                  options={
                    pipelineOptions.length > 0
                      ? pipelineOptions
                      : [{ value: "", label: L("暂无产线", "No pipelines") }]
                  }
                  onValueChange={(nextId) => {
                    if (nextId && nextId !== activeGraphId) {
                      props.onGraphChange?.(nextId);
                    }
                  }}
                />
                <span className="graph-hub-crumb-sep" aria-hidden="true">/</span>
                <h1 className="graph-hub-crumb-current">
                  {activeTab === "versions" ? L("版本", "Versions") : L("分支", "Branches")}
                </h1>
              </>
            )}
          </nav>
        </div>
        <div className="hub-head-bar">
          <div className="seg seg-control hub-tabs" role="tablist" aria-label={L("产线与版本分区", "Pipelines and Versions Tabs")}>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "gallery"}
              data-testid="graph-tab-gallery"
              className={`seg-btn ${activeTab === "gallery" ? "active" : ""}`}
              onClick={() => props.interactionStore.setSection("studio", "gallery")}
            >
              <span>{L("全部产线", "All Pipelines")}</span>
              <span className="hub-tab-count">{props.server.workspaceGraphs.length}</span>
            </button>
            <span className="graph-hub-tab-sep" aria-hidden="true" />
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "versions"}
              data-testid="graph-tab-versions"
              className={`seg-btn ${activeTab === "versions" ? "active" : ""}`}
              onClick={() => props.interactionStore.setSection("studio", "versions")}
            >
              <span>{L("版本", "Versions")}</span>
              <span className="hub-tab-count">{props.server.versions.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "branches"}
              data-testid="graph-tab-branches"
              className={`seg-btn ${activeTab === "branches" ? "active" : ""}`}
              onClick={() => props.interactionStore.setSection("studio", "branches")}
            >
              <span>{L("分支", "Branches")}</span>
              <span className="hub-tab-count">{Math.max(1, props.server.branches.length)}</span>
            </button>
          </div>
          <div className="hub-head-actions">
            <input
              ref={importInputRef}
              type="file"
              accept=".json,.calcite.json"
              data-testid="import-graph-bundle-input"
              style={{ display: "none" }}
              onChange={(event) => {
                const picked = event.target.files?.[0];
                event.target.value = "";
                void handleImportFile(picked);
              }}
            />
            {activeTab === "gallery" && (
              <>
                <button
                  type="button"
                  className="btn small"
                  data-testid="graphs-refresh-btn"
                  disabled={refreshingGraphs}
                  onClick={() => void handleRefreshGraphs(true)}
                >
                  {refreshingGraphs ? L("刷新中…", "Refreshing…") : L("刷新", "Refresh")}
                </button>
                <button
                  type="button"
                  className="btn small"
                  data-testid="import-graph-bundle-btn"
                  disabled={importingBundle}
                  onClick={() => importInputRef.current?.click()}
                >
                  {importingBundle ? L("导入中…", "Importing…") : L("导入产线 (.calcite.json)", "Import Pipeline (.calcite.json)")}
                </button>
                <button
                  type="button"
                  className="btn primary"
                  data-testid="graph-hub-new-btn"
                  onClick={() => props.interactionStore.openModal("new-graph")}
                >
                  <IconPlus size={14} /> {L("新建产线", "New Pipeline")}
                </button>
              </>
            )}
            {activeTab === "versions" && (
              <>
                <button
                  type="button"
                  className="btn small"
                  data-testid="export-graph-bundle-btn"
                  disabled={exportingBundle || !props.server.activeGraphId}
                  onClick={() => void handleExportActive()}
                >
                  {exportingBundle ? L("导出中…", "Exporting…") : L("导出产线 (.calcite.json)", "Export Pipeline (.calcite.json)")}
                </button>
                <button
                  type="button"
                  className="btn small"
                  data-testid="versions-hub-goto-diff-btn"
                  onClick={() => props.interactionStore.setSection("run", "diff")}
                >
                  <IconDiff size={13} /> {t("graphs.gotoDiff", locale)}
                </button>
                {props.onSaveSnapshot && (
                  <button
                    type="button"
                    className="btn primary"
                    data-testid="graph-hub-snapshot-btn"
                    disabled={props.savingSnapshot || !props.server.activeGraphId}
                    onClick={() => props.onSaveSnapshot?.()}
                  >
                    {props.savingSnapshot ? L("保存版本中…", "Saving Version…") : L("保存新版本", "Save Version")}
                  </button>
                )}
              </>
            )}
            {activeTab === "branches" && (
              <button
                type="button"
                className="btn small"
                data-testid="branches-goto-diff-btn"
                onClick={() => props.interactionStore.setSection("run", "diff")}
              >
                <IconDiff size={13} /> {t("graphs.gotoDiffShort", locale)}
              </button>
            )}
          </div>
        </div>
      </header>

      {activeTab === "gallery" && <StudioGallery {...props} embedded />}
      {activeTab === "versions" && <VersionsPage {...props} embedded />}
      {activeTab === "branches" && <BranchManager {...props} embedded />}
    </div>
  );
}
