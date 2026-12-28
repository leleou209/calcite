/**
 * U05 branch diff & run-to-run comparison tab views.
 * Extracted from legacy `components/Pages.tsx` (Stage 4C).
 */
import { useEffect, useMemo, useState } from "react";
import { CalciteSelect } from "../../../components/CalciteUi.tsx";
import { useConfirmDialog } from "../../../components/ConfirmAction.tsx";
import { pickLocale, t, useLocale } from "../../../lib/i18n.ts";
import { inferRunKind, resolveNodeDisplayName, RUN_KIND_META } from "../../../lib/ui-labels.ts";
import type { RunEfficiencyMetrics, RunSummary, RunView } from "../../../types.ts";
import {
  localizeBranchName,
  localizeDuration,
  localizeRoundLabel,
  localizeRunDisplayName,
  localizeRunKind,
  localizeRunStatus,
  localizeRunText,
  localizeVerdict,
  sortRunSummariesDesc,
  type PageProps,
} from "../run-labels.ts";

export function BranchDiff(props: PageProps & { embedded?: boolean }) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const confirmDialog = useConfirmDialog();
  const branches = props.server.branches.length > 0 ? props.server.branches : [{ id: "main", name: L("主线", "main"), createdAt: 0 }];
  const [a, setA] = useState(branches[0]?.id ?? "main");
  const [b, setB] = useState(branches[1]?.id ?? branches[0]?.id ?? "main");
  const [busy, setBusy] = useState(false);
  const [diff, setDiff] = useState<
    Array<{
      nodeUid: string;
      entryA?: number;
      entryB?: number;
      outputChanged: boolean;
      verdictA?: string;
      verdictB?: string;
      costDeltaUsd: number;
      workspaceFileDiffs: Array<{ path: string; status: string; additions: number; deletions: number }>;
    }>
  >([]);
  const branchNameOf = (id: string): string => {
    const found = branches.find((item) => item.id === id);
    return found ? localizeBranchName(found.name, found.id, locale) : id;
  };
  const labelA = branchNameOf(a);
  const labelB = branchNameOf(b);
  const sameBranch = !a || !b || a === b;
  const load = async (): Promise<void> => {
    if (busy || !a || !b) return;
    setBusy(true);
    try {
      const res = await props.transport.rpc<{ nodeDiffs: typeof diff }>("branch.diff", {
        graphId: props.server.activeGraphId,
        branchA: a,
        branchB: b,
      });
      setDiff(res.nodeDiffs ?? []);
    } catch (err) {
      props.interactionStore.notify((err as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };
  const promote = async (): Promise<void> => {
    if (busy || sameBranch) return;
    setBusy(true);
    try {
      await props.transport.rpc("branch.promote", {
        graphId: props.server.activeGraphId,
        branchId: b,
        applyWorkspaceSnap: true,
      });
      await props.onRefresh();
      props.interactionStore.notify(L(`已晋升分支「${labelB}」为主线`, `Promoted branch "${labelB}" to main`), "success");
    } catch (err) {
      props.interactionStore.notify((err as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };
  const requestPromote = (): void => {
    if (busy || sameBranch) return;
    confirmDialog.ask({
      title: L("确认晋升分支并覆盖工作区文件？", "Promote Branch & Overwrite Workspace?"),
      message: L(
        `将把分支「${labelB}」的改动晋升为主分支并同步覆写本地工作区文件，请确认已保存未提交修改。`,
        `Promoting "${labelB}" makes it main and overwrites local workspace files. Make sure uncommitted edits are saved.`,
      ),
      detail: labelB !== b ? L(`分支 ID: ${b}`, `Branch ID: ${b}`) : undefined,
      confirmLabel: L("确认晋升", "Promote"),
      tone: "danger",
      onConfirm: promote,
    });
  };
  return (
    <div className={props.embedded ? "hub-body" : "page"}>
      {!props.embedded ? (
        <header className="page-head hub-page-head">
          <div>
            <h1>{L("对比不同运行", "Compare Runs")}</h1>
            <p>{L("双栏对比两条分支的产出、验收、费用与文件差异。", "Compare outputs, verdicts, costs, and file diffs side by side across two branches.")}</p>
          </div>
          <div className="row-actions">
            <CalciteSelect
              value={a}
              onValueChange={setA}
              ariaLabel={L("对比分支 A", "Compare Branch A")}
              testId="branch-diff-a"
              compact
              options={branches.map((x) => ({ value: x.id, label: localizeBranchName(x.name, x.id, locale) }))}
            />
            <span className="mono">vs</span>
            <CalciteSelect
              value={b}
              onValueChange={setB}
              ariaLabel={L("对比分支 B", "Compare Branch B")}
              testId="branch-diff-b"
              compact
              options={branches.map((x) => ({ value: x.id, label: localizeBranchName(x.name, x.id, locale) }))}
            />
            <button className="btn small" disabled={busy || !a || !b} onClick={() => void load()}>
              {busy ? L("处理中…", "Comparing…") : L("对比", "Compare")}
            </button>
            <button
              className="btn small primary"
              disabled={!a || !b || a === b || busy}
              title={a === b ? L("对比的两条分支相同，无需晋升", "Both branches are identical") : L(`晋升分支「${labelB}」为主线`, `Promote branch "${labelB}" to main`)}
              onClick={requestPromote}
            >
              {L(`晋升 ${labelB}`, `Promote ${labelB}`)}
            </button>
          </div>
        </header>
      ) : (
        <div className="hub-subbar">
          <div className="hub-subbar-copy">
            <b>{t("runRoom.compareBranches", locale)}</b>
            <span className="hint">{L("双栏对比两条分支的产出、验收、费用与工作区文件差异。", "Compare outputs, verdicts, costs, and workspace file diffs across two branches.")}</span>
          </div>
          <div className="row-actions" style={{ marginTop: 0 }}>
            <CalciteSelect
              value={a}
              onValueChange={setA}
              ariaLabel={L("对比分支 A", "Compare Branch A")}
              testId="branch-diff-a"
              compact
              options={branches.map((x) => ({ value: x.id, label: localizeBranchName(x.name, x.id, locale) }))}
            />
            <span className="mono">vs</span>
            <CalciteSelect
              value={b}
              onValueChange={setB}
              ariaLabel={L("对比分支 B", "Compare Branch B")}
              testId="branch-diff-b"
              compact
              options={branches.map((x) => ({ value: x.id, label: localizeBranchName(x.name, x.id, locale) }))}
            />
            <button className="btn small" disabled={busy || !a || !b} onClick={() => void load()}>
              {busy ? L("处理中…", "Comparing…") : L("对比", "Compare")}
            </button>
            <button
              className="btn small primary"
              disabled={!a || !b || a === b || busy}
              title={a === b ? L("对比的两条分支相同，无需晋升", "Both branches are identical") : L(`晋升分支「${labelB}」为主线`, `Promote branch "${labelB}" to main`)}
              onClick={requestPromote}
            >
              {L(`晋升 ${labelB}`, `Promote ${labelB}`)}
            </button>
          </div>
        </div>
      )}
      <div className="diff-columns">
        {diff.length === 0 ? (
          <div className="empty-box" style={{ display: "grid", gap: 8, justifyItems: "start" }}>
            <span>{L("还没有对比结果。选择两条不同分支后点击「对比」查看双栏差异。", "No comparison loaded yet. Select two branches and click Compare to view side-by-side diffs.")}</span>
            {branches.length <= 1 && (
              <span className="hint">
                {L(
                  `当前仅有「${labelA}」一条分支；在运行历史中点「调试」或在步骤上创建分叉后即可对比。`,
                  `Only "${labelA}" exists so far. Click Debug on a run or fork a new branch to compare.`,
                )}
              </span>
            )}
          </div>
        ) : (
          <>
            <div
              className="paper-panel"
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
                gap: 12,
                padding: "10px 14px",
              }}
            >
              <div>
                <span className="eyebrow">{L("基线分支 A", "Baseline Branch A")}</span>
                <div style={{ fontWeight: 700, fontSize: 13 }}>{labelA}</div>
                {labelA !== a && (
                  <span className="mono subtle" style={{ fontSize: 10 }}>
                    {a}
                  </span>
                )}
              </div>
              <div>
                <span className="eyebrow">{L("候选分支 B（晋升目标）", "Candidate Branch B (Promote Target)")}</span>
                <div style={{ fontWeight: 700, fontSize: 13 }}>{labelB}</div>
                {labelB !== b && (
                  <span className="mono subtle" style={{ fontSize: 10 }}>
                    {b}
                  </span>
                )}
              </div>
            </div>
            {diff.map((row) => {
              const nodeLabel = resolveNodeDisplayName(row.nodeUid, props.server.topology, props.server.prefabs);
              return (
                <div key={row.nodeUid} className="diff-row">
                  <div className="diff-side">
                    <span className="eyebrow" title={a}>
                      {labelA}
                    </span>
                    <b title={row.nodeUid}>{nodeLabel}</b>
                    <span className="subtle">{localizeRoundLabel(row.entryA, locale, { withProduct: true })}</span>
                    <span className={`verdict ${row.verdictA ?? ""}`}>{localizeVerdict(row.verdictA, locale)}</span>
                  </div>
                  <div className="diff-file">
                    <span className={row.outputChanged ? "changed" : "same"}>
                      {row.outputChanged ? L("输出有变化", "Changed") : L("输出一致", "Identical")}
                    </span>
                    {row.workspaceFileDiffs.map((file) => (
                      <span key={file.path} className="mono">
                        Δ {file.path} +{file.additions}/-{file.deletions}
                      </span>
                    ))}
                  </div>
                  <div className="diff-side right">
                    <span className="eyebrow" title={b}>
                      {labelB}
                    </span>
                    <b title={row.nodeUid}>{nodeLabel}</b>
                    <span className="subtle">{localizeRoundLabel(row.entryB, locale, { withProduct: true })}</span>
                    <span className={`verdict ${row.verdictB ?? ""}`}>{localizeVerdict(row.verdictB, locale)}</span>
                  </div>
                  <span className={`cost-delta ${row.costDeltaUsd >= 0 ? "up" : "down"}`}>${row.costDeltaUsd.toFixed(3)}</span>
                </div>
              );
            })}
          </>
        )}
      </div>
      {confirmDialog.dialog}
    </div>
  );
}

interface RunCompareSnapshot {
  runId: string;
  view: RunView;
  summary: RunSummary | null;
  durationMs: number | null;
}

/**
 * 「运行室 → 运行对比」：
 * 支持「任意两次运行对比」（并行拉取 run.view 展示总览与逐节点差异）与「分支产出对比」（BranchDiff）双模式切换。
 */
export function RunAndBranchCompare(
  props: PageProps & {
    embedded?: boolean;
    preferredRunIdA?: string;
    preferredRunIdB?: string;
    compareRequestNonce?: number;
  },
) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [compareMode, setCompareMode] = useState<"runs" | "branches">("runs");
  const sortedRuns = useMemo(() => sortRunSummariesDesc(props.server.runSummaries), [props.server.runSummaries]);
  const [runIdA, setRunIdA] = useState<string>(() => props.preferredRunIdA ?? sortedRuns[1]?.runId ?? sortedRuns[0]?.runId ?? "");
  const [runIdB, setRunIdB] = useState<string>(() => props.preferredRunIdB ?? sortedRuns[0]?.runId ?? "");
  const [busy, setBusy] = useState(false);
  const [pair, setPair] = useState<{ a: RunCompareSnapshot; b: RunCompareSnapshot } | null>(null);

  useEffect(() => {
    if (sortedRuns.length === 0) return;
    if (!runIdB || !sortedRuns.some((r) => r.runId === runIdB)) {
      setRunIdB(props.preferredRunIdB ?? sortedRuns[0]!.runId);
    }
    if (!runIdA || !sortedRuns.some((r) => r.runId === runIdA)) {
      setRunIdA(props.preferredRunIdA ?? sortedRuns[1]?.runId ?? sortedRuns[0]!.runId);
    }
  }, [sortedRuns, runIdA, runIdB, props.preferredRunIdA, props.preferredRunIdB]);

  const runOptions = useMemo(() => {
    if (sortedRuns.length === 0) return [{ value: "", label: pickLocale(locale, "暂无运行记录", "No runs recorded") }];
    return sortedRuns.map((run, idx) => {
      const kindLabel = localizeRunKind(inferRunKind(run), locale);
      return {
        value: run.runId,
        label: `[${kindLabel}] ${localizeRunDisplayName(sortedRuns.length - idx, locale, { status: run.status, goal: run.goal })}`,
      };
    });
  }, [sortedRuns, locale]);

  const loadRunComparison = async (explicitA?: string, explicitB?: string): Promise<void> => {
    const targetA = explicitA ?? runIdA;
    const targetB = explicitB ?? runIdB;
    if (busy || !targetA || !targetB) return;
    setBusy(true);
    try {
      const [viewA, viewB, metricsA, metricsB] = await Promise.all([
        props.transport.rpc<RunView>("run.view", { runId: targetA }),
        props.transport.rpc<RunView>("run.view", { runId: targetB }),
        props.transport.rpc<RunEfficiencyMetrics>("run.metrics", { runId: targetA }).catch(() => null),
        props.transport.rpc<RunEfficiencyMetrics>("run.metrics", { runId: targetB }).catch(() => null),
      ]);
      const sumA = sortedRuns.find((r) => r.runId === targetA) ?? null;
      const sumB = sortedRuns.find((r) => r.runId === targetB) ?? null;
      const durationOf = (metrics: RunEfficiencyMetrics | null, sum: RunSummary | null): number | null => {
        if (metrics && typeof metrics.totalDurationMs === "number") return metrics.totalDurationMs;
        if (sum?.createdAt && sum.updatedAt && sum.updatedAt >= sum.createdAt) {
          return sum.updatedAt - sum.createdAt;
        }
        return null;
      };
      setPair({
        a: { runId: targetA, view: viewA, summary: sumA, durationMs: durationOf(metricsA, sumA) },
        b: { runId: targetB, view: viewB, summary: sumB, durationMs: durationOf(metricsB, sumB) },
      });
    } catch (err) {
      props.interactionStore.notify(L(`加载运行对比失败：${(err as Error).message}`, `Failed to load run comparison: ${(err as Error).message}`), "error");
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!props.preferredRunIdA || !props.preferredRunIdB) return;
    setCompareMode("runs");
    setRunIdA(props.preferredRunIdA);
    setRunIdB(props.preferredRunIdB);
    void loadRunComparison(props.preferredRunIdA, props.preferredRunIdB);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.preferredRunIdA, props.preferredRunIdB, props.compareRequestNonce]);

  const mergedNodeRows = useMemo(() => {
    if (!pair) return [];
    const mapA = new Map(pair.a.view.nodes.map((node) => [node.nodeUid, node]));
    const mapB = new Map(pair.b.view.nodes.map((node) => [node.nodeUid, node]));
    const artifactsA = new Map<string, number>();
    const artifactsB = new Map<string, number>();
    for (const item of pair.a.view.artifacts) {
      artifactsA.set(item.producerNodeUid, (artifactsA.get(item.producerNodeUid) ?? 0) + 1);
    }
    for (const item of pair.b.view.artifacts) {
      artifactsB.set(item.producerNodeUid, (artifactsB.get(item.producerNodeUid) ?? 0) + 1);
    }
    const uids: string[] = [];
    const seen = new Set<string>();
    for (const node of [...pair.a.view.nodes, ...pair.b.view.nodes]) {
      if (!seen.has(node.nodeUid)) {
        seen.add(node.nodeUid);
        uids.push(node.nodeUid);
      }
    }
    return uids.map((uid) => {
      const nodeA = mapA.get(uid);
      const nodeB = mapB.get(uid);
      const costA = nodeA?.costUsd ?? 0;
      const costB = nodeB?.costUsd ?? 0;
      const artA = artifactsA.get(uid) ?? 0;
      const artB = artifactsB.get(uid) ?? 0;
      const changed =
        nodeA?.status !== nodeB?.status ||
        nodeA?.latestEntry !== nodeB?.latestEntry ||
        nodeA?.lastVerdict !== nodeB?.lastVerdict ||
        artA !== artB;
      return {
        nodeUid: uid,
        label: resolveNodeDisplayName(uid, props.server.topology, props.server.prefabs),
        nodeA,
        nodeB,
        costA,
        costB,
        costDelta: costB - costA,
        artA,
        artB,
        changed,
      };
    });
  }, [pair, props.server.topology, props.server.prefabs]);

  const costDeltaTotal = pair ? pair.b.view.costSummary.totalUsd - pair.a.view.costSummary.totalUsd : 0;
  const durationDeltaTotal =
    pair && pair.a.durationMs !== null && pair.b.durationMs !== null ? pair.b.durationMs - pair.a.durationMs : null;

  return (
    <div className={props.embedded ? "hub-body" : "page"} data-testid="run-and-branch-compare">
      <div className="hub-subbar">
        <div className="seg seg-control" role="tablist" aria-label={locale === "zh-CN" ? "对比模式" : "Compare Mode"} data-testid="compare-mode-toggle">
          <button
            type="button"
            role="tab"
            aria-selected={compareMode === "runs"}
            data-testid="compare-mode-runs"
            className={`seg-btn ${compareMode === "runs" ? "active" : ""}`}
            onClick={() => setCompareMode("runs")}
          >
            {t("runRoom.compareRuns", locale)}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={compareMode === "branches"}
            data-testid="compare-mode-branches"
            className={`seg-btn ${compareMode === "branches" ? "active" : ""}`}
            onClick={() => setCompareMode("branches")}
          >
            {t("runRoom.compareBranches", locale)}
          </button>
        </div>
        {compareMode === "runs" && (
          <div className="row-actions run-compare-controls" style={{ marginTop: 0, flexWrap: "wrap", flex: "1 1 560px" }}>
            <CalciteSelect
              value={runIdA}
              onValueChange={setRunIdA}
              ariaLabel={locale === "zh-CN" ? "选择基线运行 A" : "Select Baseline Run A"}
              testId="run-compare-a"
              className="run-compare-select"
              style={{ minWidth: 260, maxWidth: 380, flex: "1 1 260px" }}
              options={runOptions}
            />
            <span className="mono">vs</span>
            <CalciteSelect
              value={runIdB}
              onValueChange={setRunIdB}
              ariaLabel={locale === "zh-CN" ? "选择目标运行 B" : "Select Target Run B"}
              testId="run-compare-b"
              className="run-compare-select"
              style={{ minWidth: 260, maxWidth: 380, flex: "1 1 260px" }}
              options={runOptions}
            />
            <button
              type="button"
              className="btn small primary"
              data-testid="run-compare-submit-btn"
              disabled={busy || !runIdA || !runIdB}
              onClick={() => void loadRunComparison()}
            >
              {busy ? t("runRoom.comparing", locale) : t("runRoom.startCompare", locale)}
            </button>
          </div>
        )}
      </div>

      {compareMode === "branches" ? (
        <BranchDiff {...props} embedded />
      ) : (
        <div data-testid="run-to-run-compare" style={{ display: "grid", gap: 12 }}>
          {!pair ? (
            <div className="empty-box" style={{ display: "grid", gap: 6, justifyItems: "start" }}>
              <span>
                {L(
                  "选择任意两次历史运行后点击「开始对比」，即可并排查看状态、费用、耗时与逐步骤差异。",
                  "Select any two runs and click Compare to inspect status, cost, duration, and step-by-step differences.",
                )}
              </span>
              {sortedRuns.length < 2 && (
                <span className="hint">
                  {L(
                    `当前仅有 ${sortedRuns.length} 条运行记录；也可选择同一条运行查看节点摘要，或先再运行一次。`,
                    `Only ${sortedRuns.length} ${sortedRuns.length === 1 ? "run" : "runs"} recorded so far. Run the workflow again or pick the same run to inspect its summary.`,
                  )}
                </span>
              )}
            </div>
          ) : (
            <>
              <div className="compare-summary-grid" data-testid="run-compare-summary">
                {[
                  { tag: L("基线运行 A", "Baseline Run A"), snap: pair.a },
                  { tag: L("目标运行 B", "Target Run B"), snap: pair.b },
                ].map(({ tag, snap }) => {
                  const kind = inferRunKind(snap.summary ?? snap.view);
                  const kindMeta = RUN_KIND_META[kind];
                  return (
                    <section key={tag} className="paper-panel" style={{ display: "grid", gap: 6 }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <span className="eyebrow" style={{ margin: 0 }}>
                          {tag}
                        </span>
                        <span className={`run-kind-pill ${kindMeta.tone}`}>{localizeRunKind(kind, locale)}</span>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <span className={`status ${snap.view.status}`}>{localizeRunStatus(snap.view.status, locale)}</span>
                        <span className="mono" style={{ fontWeight: 700 }}>
                          ${snap.view.costSummary.totalUsd.toFixed(3)}
                        </span>
                        <span className="subtle" style={{ fontSize: 11 }}>
                          {L("耗时 ", "Duration ")}
                          {snap.durationMs !== null ? localizeDuration(snap.durationMs, locale) : "—"}
                        </span>
                        <span className="subtle" style={{ fontSize: 11 }}>
                          {L(
                            `产物 ${snap.view.artifacts.length} 项`,
                            `${snap.view.artifacts.length} ${snap.view.artifacts.length === 1 ? "artifact" : "artifacts"}`,
                          )}
                        </span>
                      </div>
                      <p className="hint" style={{ margin: 0 }} title={localizeRunText(snap.view.goal.text, locale) || snap.runId}>
                        {L("目标：", "Goal: ")}
                        {localizeRunText(snap.view.goal.text, locale) || snap.runId}
                      </p>
                    </section>
                  );
                })}
                <section className="paper-panel compare-delta-card">
                  <span className="eyebrow" style={{ margin: 0 }}>
                    {L("差值（B − A）", "Delta (B − A)")}
                  </span>
                  <div style={{ display: "flex", alignItems: "baseline", gap: 10, flexWrap: "wrap", marginTop: 4 }}>
                    <span className={`cost-delta ${costDeltaTotal >= 0 ? "up" : "down"}`} style={{ fontSize: 15, fontWeight: 700 }}>
                      {costDeltaTotal >= 0 ? "+" : ""}${costDeltaTotal.toFixed(3)}
                    </span>
                    <span className="subtle" style={{ fontSize: 11 }}>
                      {L("耗时差：", "Duration Δ: ")}
                      {durationDeltaTotal !== null ? `${durationDeltaTotal >= 0 ? "+" : "-"}${localizeDuration(Math.abs(durationDeltaTotal), locale)}` : "—"}
                    </span>
                  </div>
                  <span className="hint">
                    {L("变化步骤：", "Changed steps: ")}
                    {mergedNodeRows.filter((r) => r.changed).length} / {mergedNodeRows.length}
                  </span>
                </section>
              </div>

              <table className="data-table" data-testid="run-compare-nodes">
                <thead>
                  <tr>
                    <th>{L("步骤", "Step")}</th>
                    <th>{L("运行 A（状态 / 轮次 / 费用）", "Run A (Status / Round / Cost)")}</th>
                    <th>{L("差异", "Diff")}</th>
                    <th>{L("运行 B（状态 / 轮次 / 费用）", "Run B (Status / Round / Cost)")}</th>
                    <th>{L("费用差", "Cost Δ")}</th>
                  </tr>
                </thead>
                <tbody>
                  {mergedNodeRows.map((row) => (
                    <tr key={row.nodeUid}>
                      <td title={row.nodeUid}>
                        <b>{row.label}</b>
                      </td>
                      <td>
                        {row.nodeA ? (
                          <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <span className={`status ${row.nodeA.status}`}>{localizeRunStatus(row.nodeA.status, locale)}</span>
                            <span className="subtle">{localizeRoundLabel(row.nodeA.latestEntry, locale)}</span>
                            {row.nodeA.lastVerdict && <span className={`verdict ${row.nodeA.lastVerdict}`}>{localizeVerdict(row.nodeA.lastVerdict, locale)}</span>}
                            <span className="mono">${row.costA.toFixed(3)}</span>
                          </div>
                        ) : (
                          <span className="subtle">{L("未执行", "Not run")}</span>
                        )}
                      </td>
                      <td>
                        <span className={row.changed ? "tag yellow" : "tag"}>
                          {row.changed ? L("有变化", "Changed") : L("一致", "Same")}
                        </span>
                      </td>
                      <td>
                        {row.nodeB ? (
                          <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <span className={`status ${row.nodeB.status}`}>{localizeRunStatus(row.nodeB.status, locale)}</span>
                            <span className="subtle">{localizeRoundLabel(row.nodeB.latestEntry, locale)}</span>
                            {row.nodeB.lastVerdict && <span className={`verdict ${row.nodeB.lastVerdict}`}>{localizeVerdict(row.nodeB.lastVerdict, locale)}</span>}
                            <span className="mono">${row.costB.toFixed(3)}</span>
                          </div>
                        ) : (
                          <span className="subtle">{L("未执行", "Not run")}</span>
                        )}
                      </td>
                      <td>
                        <span className={`cost-delta ${row.costDelta >= 0 ? "up" : "down"}`}>
                          {row.costDelta >= 0 ? "+" : ""}${row.costDelta.toFixed(3)}
                        </span>
                      </td>
                    </tr>
                  ))}
                  {mergedNodeRows.length === 0 && (
                    <tr>
                      <td colSpan={5} className="empty-cell">
                        {L("两次运行均未包含节点执行记录", "Neither run contains step execution records")}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </>
          )}
        </div>
      )}
    </div>
  );
}
