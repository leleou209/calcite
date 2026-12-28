/**
 * U05 artifacts & evidence browser tab view.
 * Preserves 100% of Wave 1 `run-locator.ts` race guards & locator status UI.
 * Extracted from legacy `components/Pages.tsx` (Stage 4C).
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  byteLength,
  collectEvidenceRefs,
  pickArtifactEntry,
  selectEvidenceTraces,
  snapshotPairOf,
  type EvidenceTraceLike,
} from "../../../api/transport.ts";
import { canRenderUiArtifact } from "../../../components/openui/openui-renderer-logic.ts";
import { pickLocale, t, useLocale } from "../../../lib/i18n.ts";
import { inferRunKind, resolveNodeDisplayName, RUN_KIND_META } from "../../../lib/ui-labels.ts";
import type { RunSummary, RunView, SlotEntry } from "../../../types.ts";
import {
  countRunsByKind,
  localizeRunKind,
  sortRunSummariesDesc,
  type PageProps,
  type RunKindFilter,
} from "../run-labels.ts";
import {
  classifyRunViewError,
  createRunViewRequestGuard,
  resolveAnnotationWorkspaceId,
  resolveTargetRunSelection,
  transitionOnUserRunSelect,
  type RunTargetLookupState,
} from "../run-locator.ts";
import {
  ArtifactDetailPane,
  ArtifactSidebarPane,
  CODE_OR_DATA_EXT_RE,
  type ArtifactTab,
  type VcsDiffFile,
} from "./RunArtifactPreview.tsx";

/**
 * W4-7 · IDE 级双栏「产物与证据链浏览器」：
 * 左栏 = 历史 Run 切换 + 产物文件列表 + 可点击 evidenceRef 的逐字验收清单；
 * 右栏 = 正文预览（复制/下载）｜统一 Diff（vcs.diff_snapshots 内嵌着色）｜验收证据（run.tools）。
 */
export function Artifacts(props: PageProps & { embedded?: boolean; preferredRunId?: string }) {
  const { server } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const activeRun = server.activeRunView;

  const runs = useMemo<RunSummary[]>(() => {
    const list = [...server.runSummaries];
    if (activeRun && !list.some((run) => run.runId === activeRun.runId)) {
      list.unshift({
        runId: activeRun.runId,
        graphId: activeRun.graphId,
        goal: activeRun.goal.text,
        status: activeRun.status,
        costUsd: activeRun.costSummary.totalUsd,
        updatedAt: Date.now(),
        ...(activeRun.runKind ? { runKind: activeRun.runKind } : {}),
        ...(activeRun.targetMode ? { targetMode: activeRun.targetMode } : {}),
        ...(activeRun.chamberPath ? { chamberPath: activeRun.chamberPath } : {}),
        ...(activeRun.chamberGraphId ? { chamberGraphId: activeRun.chamberGraphId } : {}),
        ...(activeRun.chamberTest !== undefined ? { chamberTest: activeRun.chamberTest } : {}),
        ...(activeRun.parentRun ? { parentRun: activeRun.parentRun } : {}),
        ...(activeRun.rootGraphId ? { rootGraphId: activeRun.rootGraphId } : {}),
      });
    }
    return sortRunSummariesDesc(list);
  }, [server.runSummaries, activeRun]);

  const [kindFilter, setKindFilter] = useState<RunKindFilter>("all");
  const kindCounts = useMemo(() => countRunsByKind(runs), [runs]);
  const filteredRuns = useMemo(
    () => (kindFilter === "all" ? runs : runs.filter((run) => inferRunKind(run) === kindFilter)),
    [runs, kindFilter],
  );

  const initialExplicitTarget = props.preferredRunId?.trim() || null;
  const initialRunId = initialExplicitTarget
    ? initialExplicitTarget
    : activeRun && activeRun.artifacts.length > 0
      ? activeRun.runId
      : (runs[0]?.runId ?? activeRun?.runId ?? "");
  const [explicitTargetRunId, setExplicitTargetRunId] = useState<string | null>(initialExplicitTarget);
  const [targetLookupState, setTargetLookupState] = useState<RunTargetLookupState>("idle");
  const [selectedRunId, setSelectedRunId] = useState<string>(initialRunId);
  const [rawView, setView] = useState<RunView | null>(
    activeRun && activeRun.runId === initialRunId ? activeRun : null,
  );
  // 永远只投影与当前 selectedRunId 匹配的 RunView，绝不在 R1 标题下展示 R2 内容。
  const view = rawView && rawView.runId === selectedRunId ? rawView : null;
  const [selectedPath, setSelectedPath] = useState<string>(
    activeRun && activeRun.runId === initialRunId ? (activeRun.artifacts[0]?.path ?? "") : "",
  );
  const [tab, setTab] = useState<ArtifactTab>("preview");
  const [entries, setEntries] = useState<SlotEntry[]>([]);
  const [diffs, setDiffs] = useState<VcsDiffFile[]>([]);
  const [traces, setTraces] = useState<EvidenceTraceLike[]>([]);
  const [focusRef, setFocusRef] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  // W5-6 / W27：Markdown 产物支持富渲染 / 源码 / OpenUI 历史审计回放切换。
  const [mdView, setMdView] = useState<"render" | "source" | "replay">("render");

  const projectKey = resolveAnnotationWorkspaceId(
    props.project?.activeProjectId,
    server.connection.baseUrl,
  );
  const prevProjectKeyRef = useRef(projectKey);
  const projectEpochRef = useRef(0);
  if (prevProjectKeyRef.current !== projectKey) {
    prevProjectKeyRef.current = projectKey;
    projectEpochRef.current += 1;
  }
  const runViewGuardRef = useRef<ReturnType<typeof createRunViewRequestGuard> | null>(null);
  if (!runViewGuardRef.current) {
    runViewGuardRef.current = createRunViewRequestGuard();
  }
  const runViewGuard = runViewGuardRef.current;

  // 切换项目或卸载时，立即取消在飞 run.view 请求并清理旧项目视图。
  const prevProjectEffectKeyRef = useRef(projectKey);
  useEffect(() => {
    if (prevProjectEffectKeyRef.current === projectKey) return;
    prevProjectEffectKeyRef.current = projectKey;
    runViewGuard.abortAll();
    setView(null);
    setSelectedPath("");
    setFocusRef(null);
    setTargetLookupState("idle");
    setLoading(false);
  }, [projectKey, runViewGuard]);

  useEffect(() => {
    return () => {
      runViewGuard.abortAll();
    };
  }, [runViewGuard]);

  // 外部（历史记录等）明确指定目标 Run 时锁定目标，不静默清除用户筛选，也不触发启动操作。
  const prevPreferredRunIdRef = useRef<string | undefined>(props.preferredRunId);
  useEffect(() => {
    if (prevPreferredRunIdRef.current === props.preferredRunId) return;
    prevPreferredRunIdRef.current = props.preferredRunId;
    const nextTarget = props.preferredRunId?.trim() || null;
    setExplicitTargetRunId(nextTarget);
    setTargetLookupState("idle");
    if (!nextTarget) return;
    runViewGuard.abortAll();
    setFocusRef(null);
    setView((prev) => (prev && prev.runId === nextTarget ? prev : null));
    setSelectedPath("");
    setSelectedRunId(nextTarget);
  }, [props.preferredRunId, runViewGuard]);

  const isSelectedInFiltered = filteredRuns.some((run) => run.runId === selectedRunId);
  const runResolution = useMemo(
    () =>
      resolveTargetRunSelection({
        allRuns: runs,
        filteredRuns,
        selectedRunId,
        explicitTargetRunId,
        activeRunId: activeRun?.runId ?? null,
        activeRunHasArtifacts: Boolean(activeRun && activeRun.artifacts.length > 0),
        targetLookupState,
        filterActive: kindFilter !== "all",
      }),
    [runs, filteredRuns, selectedRunId, explicitTargetRunId, activeRun?.runId, activeRun?.artifacts.length, targetLookupState, kindFilter],
  );

  // 普通浏览保持筛选自动对齐；显式定位目标时绝不擅自换对象到其他运行。
  useEffect(() => {
    if (runResolution.selectedRunId === selectedRunId) return;
    runViewGuard.syncContext(runResolution.selectedRunId, projectEpochRef.current);
    setFocusRef(null);
    if (runResolution.shouldClearView) {
      setView(null);
      setSelectedPath("");
    }
    setSelectedRunId(runResolution.selectedRunId);
  }, [runResolution.selectedRunId, runResolution.shouldClearView, selectedRunId, runViewGuard]);

  // 切换历史 Run / 当前 Run 状态变化 → 经统一守卫拉一次 run.view（含产物 + 验收）。
  useEffect(() => {
    if (!selectedRunId) {
      runViewGuard.abortAll();
      setView(null);
      setLoading(false);
      return;
    }
    const token = runViewGuard.beginRequest(selectedRunId, projectEpochRef.current);
    const isExplicit = explicitTargetRunId === selectedRunId;
    setLoading(true);
    if (isExplicit) {
      setTargetLookupState("loading");
    }
    props.transport
      .rpc<RunView>("run.view", { runId: token.targetRunId })
      .then((next) => {
        if (!runViewGuard.canCommit(token, next?.runId)) return;
        if (!next) {
          if (isExplicit) {
            setTargetLookupState("not_found");
            setView(null);
            setSelectedPath("");
          }
          return;
        }
        setView(next);
        setSelectedPath((prev) =>
          next.artifacts.some((item) => item.path === prev) ? prev : (next.artifacts[0]?.path ?? ""),
        );
        if (isExplicit) {
          setTargetLookupState("found");
        }
      })
      .catch((err) => {
        if (!runViewGuard.canCommit(token)) return;
        const kind = classifyRunViewError(err);
        if (isExplicit && (kind === "not_found" || kind === "denied")) {
          setTargetLookupState(kind);
          setView(null);
          setSelectedPath("");
          return;
        }
        props.interactionStore.notify(L(`读取运行失败：${(err as Error).message}`, `Failed to load run: ${(err as Error).message}`), "error");
      })
      .finally(() => {
        if (runViewGuard.canCommit(token)) setLoading(false);
      });
    return () => {
      runViewGuard.abortAll();
    };
  }, [selectedRunId, explicitTargetRunId, activeRun?.status, activeRun?.runId, projectKey, props.transport, runViewGuard]);

  // 当前查看的就是活跃 Run 时，跟随 App 的运行态投影实时更新产物 / 验收。
  useEffect(() => {
    if (!activeRun || selectedRunId !== activeRun.runId) return;
    setView(activeRun);
    setSelectedPath((prev) =>
      activeRun.artifacts.some((item) => item.path === prev) ? prev : (activeRun.artifacts[0]?.path ?? ""),
    );
    if (explicitTargetRunId === activeRun.runId) {
      setTargetLookupState((prev) => (prev === "not_found" || prev === "denied" ? prev : "found"));
    }
  }, [activeRun, selectedRunId, explicitTargetRunId]);

  const artifact = view?.artifacts.find((item) => item.path === selectedPath) ?? null;
  const graphId = view?.graphId ?? server.activeGraphId ?? "";
  const branchId = view?.branchId;

  // 选中产物 → 生产者节点留档 → 快照对 → 统一 Diff。
  useEffect(() => {
    if (!artifact || !graphId) {
      setEntries([]);
      setDiffs([]);
      return;
    }
    let alive = true;
    void (async () => {
      const list = await props.transport
        .rpc<SlotEntry[]>("archive.list_entries", {
          graphId,
          nodeUid: artifact.producerNodeUid,
          ...(branchId ? { branchId } : {}),
        })
        .catch(() => [] as SlotEntry[]);
      if (!alive) return;
      const safeList = Array.isArray(list) ? list : [];
      setEntries(safeList);
      const pair = snapshotPairOf(pickArtifactEntry(safeList, artifact.path));
      if (pair) {
        const files = await props.transport
          .rpc<VcsDiffFile[]>("vcs.diff_snapshots", { snapRefA: pair.snapRefA, snapRefB: pair.snapRefB, path: artifact.path })
          .catch(() => [] as VcsDiffFile[]);
        if (alive) setDiffs(Array.isArray(files) ? files : []);
        return;
      }
      // sink 等聚合节点自身不改写工作区 Git：回退聚合本 Run 各执行节点最早 Before → 最晚 After 快照，展示本次运行真实代码 Diff。
      const nodeUids = (view?.nodes ?? [])
        .map((node) => node.nodeUid)
        .filter((uid) => uid !== artifact.producerNodeUid);
      let earliestBefore: { ts: number; ref: string } | null = null;
      let latestAfter: { ts: number; ref: string } | null = null;
      for (const uid of nodeUids) {
        const nodeEntries = await props.transport
          .rpc<SlotEntry[]>("archive.list_entries", {
            graphId,
            nodeUid: uid,
            ...(branchId ? { branchId } : {}),
          })
          .catch(() => [] as SlotEntry[]);
        for (const entry of Array.isArray(nodeEntries) ? nodeEntries : []) {
          const entryRunId = (entry as { runId?: string }).runId;
          if (view?.runId && entryRunId && entryRunId !== view.runId) continue;
          const p = snapshotPairOf(entry);
          if (!p) continue;
          const ts = entry.timestamp ?? 0;
          if (!earliestBefore || ts < earliestBefore.ts) earliestBefore = { ts, ref: p.snapRefA };
          if (!latestAfter || ts >= latestAfter.ts) latestAfter = { ts, ref: p.snapRefB };
        }
      }
      if (!alive) return;
      if (!earliestBefore || !latestAfter) {
        setDiffs([]);
        return;
      }
      const files = await props.transport
        .rpc<VcsDiffFile[]>("vcs.diff_snapshots", { snapRefA: earliestBefore.ref, snapRefB: latestAfter.ref })
        .catch(() => [] as VcsDiffFile[]);
      if (alive) setDiffs(Array.isArray(files) ? files : []);
    })();
    return () => {
      alive = false;
    };
  }, [artifact?.path, artifact?.producerNodeUid, view?.runId, graphId, branchId, props.transport]);

  // 证据 Tab：历史 Run 通过 run.tools 回填持久化工具留痕（缺失时保持空态）。
  useEffect(() => {
    if (!view?.runId) {
      setTraces([]);
      return;
    }
    let alive = true;
    props.transport
      .rpc<EvidenceTraceLike[]>("run.tools", { runId: view.runId })
      .then((list) => {
        if (alive) setTraces(Array.isArray(list) ? list : []);
      })
      .catch(() => {
        if (alive) setTraces([]);
      });
    return () => {
      alive = false;
    };
  }, [view?.runId, props.transport]);

  const selectedEntry = pickArtifactEntry(entries, artifact?.path);
  const previewContent = selectedEntry?.output?.content ?? "";
  const selectedEntryUi = selectedEntry?.uiArtifact ?? selectedEntry?.output?.uiArtifact;
  const hasReplayUi = canRenderUiArtifact(selectedEntryUi).ok;
  const isCodeOrDataArtifact = CODE_OR_DATA_EXT_RE.test(artifact?.path ?? "");
  useEffect(() => {
    setMdView(hasReplayUi ? "replay" : isCodeOrDataArtifact ? "source" : "render");
  }, [artifact?.path, isCodeOrDataArtifact, hasReplayUi]);
  const sizeHint = artifact && typeof (artifact as { size?: number }).size === "number"
    ? (artifact as { size?: number }).size!
    : byteLength(previewContent);
  const evidenceRefs = collectEvidenceRefs(view?.acceptance?.checked);
  const visibleTraces = selectEvidenceTraces(traces, evidenceRefs, focusRef);

  const copyContent = async (): Promise<void> => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(previewContent);
      } else {
        const area = document.createElement("textarea");
        area.value = previewContent;
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        document.execCommand("copy");
        area.remove();
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch (err) {
      props.interactionStore.notify(L(`复制失败：${(err as Error).message}`, `Copy failed: ${(err as Error).message}`), "error");
    }
  };

  const downloadContent = (): void => {
    try {
      const blob = new Blob([previewContent], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = artifact?.path.split("/").pop() || "artifact.txt";
      link.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      props.interactionStore.notify(L(`下载失败：${(err as Error).message}`, `Download failed: ${(err as Error).message}`), "error");
    }
  };

  const refreshRun = async (): Promise<void> => {
    if (!selectedRunId) return;
    const token = runViewGuard.beginRequest(selectedRunId, projectEpochRef.current);
    const isExplicit = explicitTargetRunId === token.targetRunId;
    setLoading(true);
    if (isExplicit) {
      setTargetLookupState("loading");
    }
    try {
      const next = await props.transport.rpc<RunView>("run.view", { runId: token.targetRunId });
      if (!runViewGuard.canCommit(token, next?.runId)) return;
      if (!next) {
        if (isExplicit) {
          setTargetLookupState("not_found");
          setView(null);
          setSelectedPath("");
        }
        return;
      }
      setView(next);
      setSelectedPath((prev) =>
        next.artifacts.some((item) => item.path === prev) ? prev : (next.artifacts[0]?.path ?? ""),
      );
      if (isExplicit) {
        setTargetLookupState("found");
      }
    } catch (err) {
      if (!runViewGuard.canCommit(token)) return;
      const kind = classifyRunViewError(err);
      if (isExplicit && (kind === "not_found" || kind === "denied")) {
        setTargetLookupState(kind);
        setView(null);
        setSelectedPath("");
        return;
      }
      props.interactionStore.notify(
        L(`读取运行失败：${(err as Error).message}`, `Failed to load run: ${(err as Error).message}`),
        "error",
      );
    } finally {
      if (runViewGuard.canCommit(token)) {
        setLoading(false);
      }
    }
  };

  const tabs: Array<{ id: ArtifactTab; label: string }> = [
    { id: "preview", label: t("runRoom.tabPreview", locale) },
    { id: "diff", label: t("runRoom.tabFileDiff", locale) },
    { id: "evidence", label: t("runRoom.tabEvidence", locale) },
  ];

  const selectedRunSummary = useMemo(
    () => filteredRuns.find((run) => run.runId === selectedRunId) ?? runs.find((run) => run.runId === selectedRunId) ?? null,
    [filteredRuns, runs, selectedRunId],
  );
  const selectedRunKind = selectedRunSummary
    ? inferRunKind(selectedRunSummary)
    : view
      ? inferRunKind(view)
      : null;
  const selectedRunKindMeta = selectedRunKind ? RUN_KIND_META[selectedRunKind] : null;
  const selectedChamberNodeUid =
    selectedRunSummary?.chamberPath?.[selectedRunSummary.chamberPath.length - 1] ??
    view?.chamberPath?.[view.chamberPath.length - 1];
  const selectedChamberLabel = selectedChamberNodeUid
    ? resolveNodeDisplayName(selectedChamberNodeUid, server.topology, server.prefabs)
    : null;
  const selectedHasParentRun = Boolean(selectedRunSummary?.parentRun ?? view?.parentRun);

  return (
    <div className={props.embedded ? "hub-body" : "page"} data-testid="artifacts-explorer">
      {!props.embedded ? (
        <header className="page-head hub-page-head">
          <div>
            <h1>{t("runRoom.artifactsTitle", locale)}</h1>
            <p>{t("runRoom.artifactsDesc", locale)}</p>
          </div>
          <div className="row-actions" style={{ minWidth: 0 }}>
            {selectedRunKindMeta && selectedRunKind && (
              <span
                className={`run-kind-pill ${selectedRunKindMeta.tone}`}
                data-testid="artifact-header-kind-pill"
                data-run-kind={selectedRunKind}
              >
                {localizeRunKind(selectedRunKind, locale)}
              </span>
            )}
            <button className="btn small" onClick={() => void refreshRun()} disabled={!selectedRunId}>
              {t("runRoom.refresh", locale)}
            </button>
          </div>
        </header>
      ) : (
        <div className="hub-subbar">
          <div className="hub-subbar-copy">
            <b>{t("runRoom.artifactsTitle", locale)}</b>
            <span className="hint">{t("runRoom.artifactsDesc", locale)}</span>
          </div>
          <div className="row-actions" style={{ minWidth: 0, marginTop: 0 }}>
            {selectedRunKindMeta && selectedRunKind && (
              <span
                className={`run-kind-pill ${selectedRunKindMeta.tone}`}
                data-testid="artifact-header-kind-pill"
                data-run-kind={selectedRunKind}
              >
                {localizeRunKind(selectedRunKind, locale)}
              </span>
            )}
            <button className="btn small" onClick={() => void refreshRun()} disabled={!selectedRunId}>
              {t("runRoom.refresh", locale)}
            </button>
          </div>
        </div>
      )}

      {loading && <p className="hint">{L("正在加载该次运行的产物记录…", "Loading artifacts for this run…")}</p>}

      {runResolution.status === "locating" && (
        <div
          className="paper-panel"
          data-testid="artifact-locator-status"
          data-locator-status="locating"
          style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 10 }}
        >
          <span className="hint">{L("正在定位指定运行…", "Locating requested run…")}</span>
        </div>
      )}

      {runResolution.status === "hidden_by_filter" && (
        <div
          className="paper-panel"
          data-testid="artifact-locator-status"
          data-locator-status="hidden_by_filter"
          style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 10, flexWrap: "wrap" }}
        >
          <span className="hint">
            {L("指定运行被当前筛选条件隐藏，不会自动切换到其他运行。", "The requested run is hidden by the active filter.")}
          </span>
          <button
            type="button"
            className="btn tiny"
            data-testid="artifact-locator-clear-filter"
            onClick={() => setKindFilter("all")}
          >
            {L("清除筛选", "Clear filter")}
          </button>
        </div>
      )}

      {runResolution.status === "not_found_or_denied" && (
        <div
          className="paper-panel"
          data-testid="artifact-locator-status"
          data-locator-status="not_found_or_denied"
          style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 10, flexWrap: "wrap" }}
        >
          <span className="hint">
            {L("指定运行不存在、已删除或暂无访问权限。", "The requested run was not found, deleted, or access is denied.")}
          </span>
          <button
            type="button"
            className="btn tiny"
            data-testid="artifact-locator-return-btn"
            onClick={() => {
              runViewGuard.abortAll();
              setExplicitTargetRunId(null);
              setTargetLookupState("idle");
              props.onSubpage?.("history");
            }}
          >
            {L("返回来源", "Return to history")}
          </button>
        </div>
      )}

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "minmax(250px, 0.92fr) minmax(0, 1.58fr)",
          gap: 12,
          alignItems: "start",
          minWidth: 0,
        }}
      >
        <ArtifactSidebarPane
          locale={locale}
          kindFilter={kindFilter}
          onKindFilterChange={setKindFilter}
          kindCounts={kindCounts}
          filteredRuns={filteredRuns}
          isSelectedInFiltered={isSelectedInFiltered}
          selectedRunId={selectedRunId}
          onSelectRun={(value) => {
            const next = transitionOnUserRunSelect(value, runViewGuard);
            setFocusRef(null);
            setExplicitTargetRunId(next.explicitTargetRunId);
            setTargetLookupState("idle");
            if (next.selectedRunId !== selectedRunId) {
              setView(null);
              setSelectedPath("");
            }
            setSelectedRunId(next.selectedRunId);
          }}
          selectedRunSummary={selectedRunSummary}
          selectedRunKind={selectedRunKind}
          selectedRunKindMeta={selectedRunKindMeta}
          selectedChamberLabel={selectedChamberLabel}
          selectedHasParentRun={selectedHasParentRun}
          view={view}
          selectedPath={selectedPath}
          onSelectArtifact={(path) => {
            setSelectedPath(path);
            setFocusRef(null);
          }}
          sizeHint={sizeHint}
          topology={server.topology}
          prefabs={server.prefabs}
          onJumpToCanvas={() => props.interactionStore.setSection("studio", "canvas")}
          onJumpToEvidence={(ref) => {
            setFocusRef(ref);
            setTab("evidence");
          }}
        />

        <ArtifactDetailPane
          locale={locale}
          tabs={tabs}
          tab={tab}
          onTabChange={setTab}
          mdView={mdView}
          onMdViewChange={setMdView}
          artifact={artifact}
          selectedEntry={selectedEntry}
          selectedEntryUi={selectedEntryUi}
          hasReplayUi={hasReplayUi}
          previewContent={previewContent}
          sizeHint={sizeHint}
          copied={copied}
          onCopy={() => void copyContent()}
          onDownload={downloadContent}
          diffs={diffs}
          evidenceRefs={evidenceRefs}
          visibleTraces={visibleTraces}
          focusRef={focusRef}
          onFocusRefChange={setFocusRef}
          selectedRunKind={selectedRunKind}
          selectedRunKindMeta={selectedRunKindMeta}
          topology={server.topology}
          prefabs={server.prefabs}
        />
      </div>
    </div>
  );
}
