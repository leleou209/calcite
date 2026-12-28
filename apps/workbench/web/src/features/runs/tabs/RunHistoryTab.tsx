/**
 * U05 run history tab view.
 * Extracted from legacy `components/Pages.tsx` (Stage 4C).
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { IconBug, IconClose, IconDiff, IconSearch } from "../../../components/icons.tsx";
import { normalizeRunSummary } from "../../../lib/graph-ops.ts";
import { pickLocale, t, useLocale } from "../../../lib/i18n.ts";
import { inferRunKind, resolveNodeDisplayName, RUN_KIND_META } from "../../../lib/ui-labels.ts";
import type { Branch, RunSummary, RunView } from "../../../types.ts";
import {
  countRunsByKind,
  localizeRunKind,
  localizeRunStatus,
  localizeRunText,
  RUN_KIND_FILTERS,
  sortRunSummariesDesc,
  type PageProps,
  type RunKindFilter,
} from "../run-labels.ts";
import {
  countRunsByStatus,
  filterRunHistory,
  RUN_STATUS_FILTERS,
  toggleCompareRunId,
  type RunStatusFilter,
} from "../run-history-filters.ts";

export function RunHistory(
  props: PageProps & {
    embedded?: boolean;
    onOpenArtifactsForRun?: (runId: string) => void;
    onCompareRuns?: (runIdA: string, runIdB: string) => void;
    onOpenCustomLaunch?: () => void;
  },
) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [runs, setRuns] = useState<RunSummary[]>(() => sortRunSummariesDesc(props.server.runSummaries));
  const [loading, setLoading] = useState<boolean>(() => props.server.runSummaries.length === 0);
  const [kindFilter, setKindFilter] = useState<RunKindFilter>("all");
  const [statusFilter, setStatusFilter] = useState<RunStatusFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [compareIds, setCompareIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const runsCountRef = useRef(runs.length);
  runsCountRef.current = runs.length;

  useEffect(() => {
    if (props.server.runSummaries.length === 0) return;
    setRuns(sortRunSummariesDesc(props.server.runSummaries));
    setLoading(false);
  }, [props.server.runSummaries]);

  useEffect(() => {
    let live = true;
    if (runsCountRef.current === 0) setLoading(true);
    props.transport
      .rpc<unknown[]>("run.list", {})
      .then((list) => {
        if (!live) return;
        const summaries = (list ?? []).map((raw) => normalizeRunSummary(raw));
        setRuns(sortRunSummariesDesc(summaries));
      })
      .catch(() => {
        /* 瞬时失败保留已有缓存，不清空为 [] */
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [props.transport, props.server.activeRunView?.status]);

  const kindCounts = useMemo(() => countRunsByKind(runs), [runs]);
  const statusCounts = useMemo(() => countRunsByStatus(runs), [runs]);
  const graphNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const g of props.server.workspaceGraphs) map.set(g.graphId, g.name);
    return map;
  }, [props.server.workspaceGraphs]);
  const runIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    runs.forEach((run, idx) => map.set(run.runId, runs.length - idx));
    return map;
  }, [runs]);
  const filteredRuns = useMemo(
    () =>
      filterRunHistory(runs, {
        kindFilter,
        statusFilter,
        query: searchQuery,
        graphNameMap,
      }),
    [runs, kindFilter, statusFilter, searchQuery, graphNameMap],
  );
  const hasActiveFilters =
    kindFilter !== "all" || statusFilter !== "all" || searchQuery.trim().length > 0;

  const view = async (runId: string): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      const run = await props.transport.rpc<RunView>("run.view", { runId });
      props.onRunStarted?.(run);
      props.interactionStore.setSubpage("live");
    } catch (err) {
      props.interactionStore.notify((err as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };
  // W20-2/3 / W22-3：interrupted / waiting / paused 可一键继续，并同步订阅与切回画布。
  const resume = async (runId: string): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      if (props.onResumeRun) {
        await props.onResumeRun(runId);
        return;
      }
      await props.transport.rpc("run.resume", { runId });
      const resumedView = await props.transport.rpc<RunView>("run.view", { runId }).catch(() => null);
      if (resumedView) props.onRunStarted?.(resumedView);
      await props.onRefresh();
      props.interactionStore.setSection("studio", "canvas");
      props.interactionStore.notify(L(`已继续运行 ${runId}`, `Resumed run ${runId}`), "success");
    } catch (err) {
      props.interactionStore.notify((err as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };
  const debug = async (runId: string): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      const runView = await props.transport.rpc<RunView>("run.view", { runId });
      const focus =
        runView.nodes.find((n) => n.status === "failed")?.nodeUid ??
        runView.nodes.find((n) => n.status === "waiting")?.nodeUid ??
        runView.nodes[runView.nodes.length - 1]?.nodeUid;
      const res = await props.transport.rpc<{ branch: Branch; pinnedNodeUids: string[] }>("run.debug_in_editor", {
        runId,
        focusNodeUid: focus ?? "",
      });
      await props.transport.rpc("branch.switch", { graphId: props.server.activeGraphId, branchId: res.branch.id });
      await props.onRefresh();
      props.interactionStore.setSubpage("live");
      props.interactionStore.notify(L(`已拉入调试分支：${res.branch.name}`, `Opened debug branch: ${res.branch.name}`));
    } catch (err) {
      props.interactionStore.notify((err as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={props.embedded ? "hub-body" : "page"}>
      {!props.embedded && (
        <header className="page-head hub-page-head">
          <div>
            <h1>{t("runRoom.tabHistory", locale)}</h1>
            <p>{L("失败现场可一键拉入调试分支；上游输出自动锁定。", "Pull any failed run into a debug branch with one click; upstream outputs are auto-pinned.")}</p>
          </div>
        </header>
      )}
      <div className="history-toolbar" data-testid="history-filter-toolbar">
        <div className="history-search-box">
          <IconSearch size={13} />
          <input
            type="search"
            className="history-search-input"
            data-testid="history-search-input"
            aria-label={L("搜索运行目标、产线名或 ID", "Search runs by goal, pipeline, or run ID")}
            placeholder={L("搜索目标 / 产线 / Run ID...", "Search goal, pipeline, or run ID...")}
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
          />
          {searchQuery.length > 0 && (
            <button
              type="button"
              className="history-search-clear"
              data-testid="history-search-clear-btn"
              aria-label={L("清空搜索", "Clear search")}
              onClick={() => setSearchQuery("")}
            >
              <IconClose size={11} />
            </button>
          )}
        </div>
        <div
          className="history-status-chips"
          data-testid="history-status-filter"
          role="tablist"
          aria-label={L("按运行状态筛选", "Filter by run status")}
        >
          {RUN_STATUS_FILTERS.map((item) => {
            const active = statusFilter === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`run-kind-filter-btn ${active ? "active" : ""}`}
                data-testid={`history-status-${item.id}`}
                onClick={() => setStatusFilter(item.id)}
              >
                <span>{L(item.label, item.labelEn)}</span>
                <span className="run-kind-count">{statusCounts[item.id]}</span>
              </button>
            );
          })}
        </div>
        <div className="history-compare-bar">
          <button
            type="button"
            className={`btn tiny ${compareIds.length === 2 ? "primary" : ""}`}
            data-testid="history-compare-selected-btn"
            disabled={compareIds.length !== 2}
            title={
              compareIds.length === 2
                ? L("并排对比已勾选的 2 次运行", "Compare the 2 selected runs side by side")
                : L("请先勾选任意 2 次运行", "Select 2 runs to compare")
            }
            onClick={() => {
              if (compareIds.length !== 2) return;
              if (props.onCompareRuns) {
                props.onCompareRuns(compareIds[0]!, compareIds[1]!);
              } else {
                props.interactionStore.setSection("run", "diff");
              }
            }}
          >
            <IconDiff size={11} />{" "}
            {L(
              `对比所选运行 (${compareIds.length}/2)`,
              `Compare Selected (${compareIds.length}/2)`,
            )}
          </button>
          {compareIds.length > 0 && (
            <button
              type="button"
              className="btn tiny ghost"
              data-testid="history-compare-clear-btn"
              onClick={() => setCompareIds([])}
            >
              {L("清除选择", "Clear")}
            </button>
          )}
        </div>
      </div>
      <div className="run-kind-filter" data-testid="history-kind-filter" role="tablist" aria-label={L("按运行类型筛选", "Filter by run type")}>
        {RUN_KIND_FILTERS.map((item) => {
          const active = kindFilter === item.id;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={active}
              className={`run-kind-filter-btn ${active ? "active" : ""}`}
              data-testid={`history-kind-${item.id}`}
              onClick={() => setKindFilter(item.id)}
            >
              <span>{L(item.label, item.labelEn)}</span>
              <span className="run-kind-count">{kindCounts[item.id]}</span>
            </button>
          );
        })}
      </div>
      <table className="data-table">
        <thead>
          {locale === "zh-CN" ? (
            <tr>
              <th style={{ width: 34 }} aria-label="勾选对比" />
              <th>运行次序</th>
              <th>所属产线</th>
              <th>类型</th>
              <th>目标</th>
              <th>状态</th>
              <th>费用</th>
              <th>操作</th>
            </tr>
          ) : (
            <tr>
              <th style={{ width: 34 }} aria-label="Compare" />
              <th>Run</th>
              <th>Pipeline</th>
              <th>Type</th>
              <th>Goal</th>
              <th>Status</th>
              <th>Cost</th>
              <th>Actions</th>
            </tr>
          )}
        </thead>
        <tbody>
          {filteredRuns.map((run, idx) => {
            const kind = inferRunKind(run);
            const meta = RUN_KIND_META[kind];
            const pipelineName = run.graphId ? (graphNameMap.get(run.graphId) || run.graphId) : "—";
            const chamberNodeUid = run.chamberPath && run.chamberPath.length > 0 ? run.chamberPath[run.chamberPath.length - 1] : undefined;
            const chamberLabel = chamberNodeUid
              ? resolveNodeDisplayName(chamberNodeUid, props.server.topology, props.server.prefabs)
              : null;
            const runSeq = runIndexMap.get(run.runId) ?? filteredRuns.length - idx;
            const checkedForCompare = compareIds.includes(run.runId);
            return (
              <tr key={run.runId} data-run-kind={kind} data-run-id={run.runId} className={checkedForCompare ? "history-row-selected" : undefined}>
                <td>
                  <input
                    type="checkbox"
                    className="history-compare-checkbox"
                    data-testid={`history-compare-check-${run.runId}`}
                    aria-label={L(`勾选第 ${runSeq} 次运行用于对比`, `Select Run #${runSeq} to compare`)}
                    checked={checkedForCompare}
                    onChange={() => setCompareIds((prev) => toggleCompareRunId(prev, run.runId))}
                  />
                </td>
                <td title={run.runId}>
                  <b>{L(`第 ${runSeq} 次运行`, `Run #${runSeq}`)}</b>
                  {run.updatedAt ? (
                    <span className="subtle" style={{ marginLeft: 6, fontSize: 10.5 }}>
                      {new Date(run.updatedAt).toLocaleTimeString(locale === "en-US" ? "en-US" : "zh-CN", { hour: "2-digit", minute: "2-digit" })}
                    </span>
                  ) : null}
                </td>
                <td>
                  <span
                    className="run-kind-sub run-pipeline-pill"
                    data-testid="run-history-pipeline-pill"
                    title={pipelineName}
                    style={{ display: "inline-block", maxWidth: 132, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", verticalAlign: "middle" }}
                  >
                    {pipelineName}
                  </span>
                </td>
                <td>
                  <div className="run-kind-cell">
                    <span className={`run-kind-pill ${meta.tone}`} data-run-kind={kind}>
                      {localizeRunKind(kind, locale)}
                    </span>
                    {chamberLabel && (
                      <span className="run-kind-sub" title={run.chamberPath?.join(" / ")}>
                        {chamberLabel}
                      </span>
                    )}
                    {run.parentRun && <span className="run-kind-sub">{L("室内部", "Inside Chamber")}</span>}
                  </div>
                </td>
                <td
                  className="ellipsis run-goal-cell"
                  title={localizeRunText(run.goal, locale) || run.graphId || undefined}
                  style={{ maxWidth: 280, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                >
                  {localizeRunText(run.goal, locale) || run.graphId || "—"}
                </td>
                <td>
                  <span className={`status ${run.status}`}>{localizeRunStatus(run.status, locale)}</span>
                </td>
                <td className="mono">{typeof run.costUsd === "number" ? `$${run.costUsd.toFixed(3)}` : "—"}</td>
                <td className="row-actions">
                  <button className="btn tiny" disabled={busy} onClick={() => void view(run.runId)}>
                    {L("查看", "View")}
                  </button>
                  <button
                    type="button"
                    className="btn tiny"
                    data-testid="history-view-artifacts-btn"
                    disabled={busy}
                    onClick={() => {
                      if (props.onOpenArtifactsForRun) {
                        props.onOpenArtifactsForRun(run.runId);
                      } else {
                        props.interactionStore.setSection("artifacts", "library");
                      }
                    }}
                  >
                    {L("查看产物", "Artifacts")}
                  </button>
                  {(run.status === "interrupted" || run.status === "waiting" || run.status === "paused") && (
                    <button className="btn tiny primary" disabled={busy} onClick={() => void resume(run.runId)}>
                      {L("继续", "Resume")}
                    </button>
                  )}
                  <button className="btn tiny" disabled={busy} onClick={() => void debug(run.runId)}>
                    <IconBug size={11} /> {L("调试", "Debug")}
                  </button>
                </td>
              </tr>
            );
          })}
          {loading && runs.length === 0 && (
            <tr>
              <td colSpan={8} className="empty-cell">
                {L("正在加载运行记录…", "Loading run history…")}
              </td>
            </tr>
          )}
          {!loading && filteredRuns.length === 0 && (
            <tr>
              <td colSpan={8} className="empty-cell">
                {runs.length === 0 ? (
                  <div
                    className="run-history-empty"
                    data-testid="run-history-empty-state"
                    style={{ display: "grid", gap: 10, justifyItems: "center", padding: "18px 8px" }}
                  >
                    <span>
                      {locale === "zh-CN"
                        ? "还没有运行记录。去画布直接运行一次流程，或通过定制启动指定目标与预算。"
                        : t("runRoom.emptyHistory", locale)}
                    </span>
                    <div className="row-actions" style={{ justifyContent: "center", gap: 8, marginTop: 0 }}>
                      <button
                        type="button"
                        className="btn small primary"
                        data-testid="run-history-goto-canvas-btn"
                        onClick={() => props.interactionStore.setSection("studio", "canvas")}
                      >
                        {locale === "zh-CN" ? "前往画布运行" : t("runRoom.gotoCanvas", locale)}
                      </button>
                      <button
                        type="button"
                        className="btn small"
                        data-testid="run-history-custom-launch-btn"
                        onClick={() => {
                          if (props.onOpenCustomLaunch) {
                            props.onOpenCustomLaunch();
                          } else {
                            props.interactionStore.setSection("run", "launch");
                          }
                        }}
                      >
                        {locale === "zh-CN" ? "定制启动" : t("runRoom.customLaunchShort", locale)}
                      </button>
                    </div>
                  </div>
                ) : hasActiveFilters ? (
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span>{L("没有匹配当前搜索或筛选条件的运行记录", "No runs match the current search or filter")}</span>
                    <button
                      type="button"
                      className="btn tiny"
                      data-testid="history-reset-filters-btn"
                      onClick={() => {
                        setSearchQuery("");
                        setStatusFilter("all");
                        setKindFilter("all");
                      }}
                    >
                      {L("重置筛选", "Reset Filters")}
                    </button>
                  </div>
                ) : (
                  L("还没有运行记录", "No runs yet")
                )}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
