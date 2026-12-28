/**
 * Lazy-loaded core inspection panes for `BottomConsole` (`vars` / `live` / `waterfall`, Track W2-3).
 *
 * Isolates `MarkdownField` (`vendor-markdown`), `MediaOutputStrip`, `LiveStreamPanel`,
 * `EfficiencyWaterfall`, and per-node error/upstream aggregation out of cold boot.
 */
import { Suspense, lazy, useMemo, type Dispatch, type SetStateAction } from "react";
import type { DaemonTransport } from "../api/transport.ts";
import { pickLocale, type LocaleId } from "../lib/i18n.ts";
import { resolveNodeDisplayName } from "../lib/ui-labels.ts";
import { useInteractionSelector } from "../store/hooks.ts";
import type { InteractionStore } from "../store/interaction-store.ts";
import type { ServerTruthState } from "../store/server-truth.ts";
import type { EdgeDef, RunView, SlotEntry, Topology } from "../types.ts";
import { CalciteSelect } from "./CalciteUi.tsx";
import { ConsoleTimeTravelBanner } from "./ConsoleTimeTravelBanner.tsx";
import { MarkdownField } from "./MarkdownField.tsx";
import { MediaOutputStrip } from "./MediaOutputStrip.tsx";
import { ERROR_CALLOUT_STYLE, isChamberBusNode, localizeRound, localizeRunStatus } from "./bottom-console-helpers.ts";
import { IconPin, IconPlay } from "./icons.tsx";

const LiveStreamPanel = lazy(() => import("./LiveStreamPanel.tsx").then((m) => ({ default: m.LiveStreamPanel })));
const EfficiencyWaterfall = lazy(() => import("./EfficiencyWaterfall.tsx").then((m) => ({ default: m.EfficiencyWaterfall })));

export interface BottomConsolePanesProps {
  tab: "vars" | "live" | "waterfall";
  locale: LocaleId;
  server: ServerTruthState;
  topology: Topology | null;
  transport: DaemonTransport;
  interactionStore: InteractionStore;
  run: RunView | null;
  archiveGraphId: string | null;
  entries: Record<string, SlotEntry[]>;
  drafts: Record<string, string>;
  setDrafts: Dispatch<SetStateAction<Record<string, string>>>;
  boardDrafts: Record<string, string>;
  setBoardDrafts: Dispatch<SetStateAction<Record<string, string>>>;
  busyNode: string | null;
  labelOf: (uid: string) => string;
  pinAndRerun: (nodeUid: string, skipPin?: boolean) => Promise<void>;
  saveBoard: (key: string) => Promise<void>;
  toggleBoardPersist: (key: string, nextPersist: boolean) => Promise<void>;
  onRefresh: () => Promise<void>;
  timeTravelSeq?: number | null;
  timeTravelNodeUid?: string | null;
  onExitTimeTravel?: () => void;
  onReplayFromStep?: (nodeUid: string | null, seq: number) => void;
}

const FAILED_LINK_STYLE = { color: "color-mix(in srgb, var(--red) 35%, var(--text-1))" } as const;

export function BottomConsolePanes(props: BottomConsolePanesProps) {
  const {
    tab, locale, server, topology, transport, interactionStore, run, archiveGraphId,
    entries, drafts, setDrafts, boardDrafts, setBoardDrafts, busyNode,
    labelOf, pinAndRerun, saveBoard, toggleBoardPersist, onRefresh,
    timeTravelSeq, timeTravelNodeUid, onExitTimeTravel, onReplayFromStep,
  } = props;
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const selectedNodeUid = useInteractionSelector(interactionStore, (s) => s.selectedNodeUid);

  const nodeErrors = useMemo(() => {
    const map: Record<string, string> = {};
    for (const node of run?.nodes ?? []) {
      const rawError = (node as { error?: unknown }).error;
      if (typeof rawError === "string" && rawError.trim()) map[node.nodeUid] = rawError.trim();
    }
    if (run && (!server.runEventsRunId || server.runEventsRunId === run.runId)) {
      for (const ev of server.runEvents) {
        if (ev.type !== "node_failed") continue;
        const uid = ev.nodeId ?? (typeof ev.data?.nodeUid === "string" ? ev.data.nodeUid : undefined);
        if (!uid) continue;
        const detail = ev.data?.error ?? ev.data?.message ?? ev.data?.reason;
        if (typeof detail === "string" && detail.trim()) map[uid] = detail.trim();
      }
    }
    return map;
  }, [run, server.runEvents, server.runEventsRunId]);

  const failedNodeEntries = useMemo(() => {
    const list: Array<{ nodeUid: string; label: string; error: string }> = [];
    const seen = new Set<string>();
    for (const node of run?.nodes ?? []) {
      const err = nodeErrors[node.nodeUid];
      if (node.status === "failed" || err) {
        seen.add(node.nodeUid);
        list.push({
          nodeUid: node.nodeUid,
          label: resolveNodeDisplayName(node.nodeUid, topology, server.prefabs),
          error: err ?? pickLocale(locale, "节点执行失败（未返回详细错误信息）", "Node execution failed (no error details returned)"),
        });
      }
    }
    for (const [nodeUid, error] of Object.entries(nodeErrors)) {
      if (seen.has(nodeUid)) continue;
      list.push({ nodeUid, label: String(topology?.nodes[nodeUid]?.overrides.label ?? nodeUid), error });
    }
    return list;
  }, [run, nodeErrors, topology, server.prefabs, locale]);

  const runningNodeUid = useMemo(() => {
    if (selectedNodeUid && !isChamberBusNode(selectedNodeUid)) {
      const inTopo = Boolean(
        topology?.nodes[selectedNodeUid] && topology.nodes[selectedNodeUid]?.lifecycle !== "archived",
      );
      const inRun = Boolean(run?.nodes.some((node) => node.nodeUid === selectedNodeUid));
      if (inTopo || inRun || (!topology && !run)) return selectedNodeUid;
    }
    const running = run?.nodes.find((node) => node.status === "running");
    if (running) return running.nodeUid;
    const failed = run?.nodes.find((node) => node.status === "failed");
    return failed?.nodeUid ?? run?.nodes[0]?.nodeUid ?? null;
  }, [run, selectedNodeUid, topology]);

  const activeLiveNodeError = runningNodeUid ? nodeErrors[runningNodeUid] : undefined;
  const activeLiveNodeFailed = runningNodeUid
    ? run?.nodes.find((node) => node.nodeUid === runningNodeUid)?.status === "failed"
    : false;

  const incomingByNode = useMemo(() => {
    const map: Record<string, EdgeDef[]> = {};
    for (const edge of Object.values(topology?.edges ?? {})) (map[edge.to] ??= []).push(edge);
    return map;
  }, [topology?.edges]);

  if (tab === "vars") {
    return (
      <div className="console-vars">
        {timeTravelSeq != null && (
          <ConsoleTimeTravelBanner
            seq={timeTravelSeq}
            stepNodeLabel={timeTravelNodeUid ? labelOf(timeTravelNodeUid) : null}
            locale={locale}
            onReplayFromStep={onReplayFromStep ? () => onReplayFromStep(timeTravelNodeUid ?? null, timeTravelSeq) : undefined}
            onExitTimeTravel={onExitTimeTravel}
          />
        )}
        <div className="var-strip-head">
          <span className="hint">{L("直接修改文本后点击「锁定并重跑下游」，只重跑该步骤之后的部分。", "Edit output text and click \"Pin & Replay Downstream\" to rerun only downstream steps.")}</span>
        </div>
        {run ? (
          <div className="var-grid">
            {run.nodes.map((node) => {
              const list = entries[node.nodeUid] ?? [];
              const latest = list[list.length - 1];
              const upstream = (incomingByNode[node.nodeUid] ?? []).map((edge) => labelOf(edge.from));
              const nodeError = nodeErrors[node.nodeUid];
              const isFailed = node.status === "failed";
              return (
                <article className="var-card" key={node.nodeUid}>
                  <header className="var-head">
                    <span className="var-name">{labelOf(node.nodeUid)}</span>
                    <span className={`var-status ${node.status}`}>{localizeRunStatus(node.status, locale)}</span>
                  </header>
                  <span className="var-src">
                    {latest ? `${localizeRound(latest.entry, locale)} · ${localizeRunStatus(latest.status, locale)}` : L("尚无输出记录", "No output yet")}
                    {upstream.length > 0 ? L(` · 来自「${upstream.join("」「")}」`, ` · from ${upstream.join(", ")}`) : ""}
                  </span>
                  {(nodeError || isFailed) && (
                    <div className="console-node-error" data-testid={`console-node-error-${node.nodeUid}`} role="alert" style={ERROR_CALLOUT_STYLE}>
                      <b style={{ display: "block", marginBottom: 2 }}>{L("执行失败", "Failed")}</b>
                      {nodeError ?? L("步骤执行失败（未返回详细错误信息）", "Step failed (no error details returned)")}
                    </div>
                  )}
                  {Array.isArray(latest?.output.attachments) && latest.output.attachments.length > 0 && (
                    <MediaOutputStrip
                      attachments={latest.output.attachments}
                      baseUrl={server.connection.baseUrl}
                      graphId={archiveGraphId ?? undefined}
                      nodeUid={node.nodeUid}
                      nodeLabel={labelOf(node.nodeUid)}
                      locale={locale}
                      replaying={busyNode === node.nodeUid}
                      onReplayFromHere={archiveGraphId && !isChamberBusNode(node.nodeUid) ? () => void pinAndRerun(node.nodeUid, true) : undefined}
                    />
                  )}
                  <MarkdownField
                    compact
                    textareaClassName="var-edit"
                    value={drafts[node.nodeUid] ?? latest?.output.content ?? ""}
                    placeholder={latest ? "" : isFailed ? L("步骤执行失败，未生成输出", "Step failed; no output produced") : L("步骤尚未运行，暂无输出", "Step has not run yet")}
                    disabled={!latest}
                    onChange={(next) => setDrafts((current) => ({ ...current, [node.nodeUid]: next }))}
                  />
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="btn tiny"
                      disabled={!latest || busyNode === node.nodeUid || !archiveGraphId || isChamberBusNode(node.nodeUid)}
                      onClick={() => void pinAndRerun(node.nodeUid)}
                    >
                      <IconPin size={11} /> {busyNode === node.nodeUid ? L("重跑中…", "Replaying…") : L("锁定并重跑下游", "Pin & Replay Downstream")}
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        ) : (
          <p className="console-empty">{L("还没有运行记录。点击画布左下角或底栏「运行」后，这里会显示每个步骤的输出与共享变量。", "No runs yet. Click Run on the canvas or bottom bar to inspect step outputs and shared variables.")}</p>
        )}
        {Object.keys(server.blackboard).length > 0 && (
          <div className="board-editor">
            <span className="eyebrow">{L("共享变量", "Shared Variables")}</span>
            <div className="var-grid">
              {Object.entries(server.blackboard).map(([key, entry]) => (
                <article className="var-card" key={key}>
                  <header className="var-head">
                    <span className="var-name">{key}</span>
                    <span className="var-src">{L(`第 ${entry.version} 版`, `v${entry.version}`)}</span>
                  </header>
                  <label className="w29-check-row">
                    <input
                      type="checkbox"
                      checked={Boolean(server.topology?.blackboard?.[key]?.persistAcrossRuns)}
                      onChange={(ev) => void toggleBoardPersist(key, ev.target.checked)}
                    />
                    <span>{L("跨运行持久保留", "Persist across runs")}</span>
                  </label>
                  {typeof entry.value === "string" && !/^\s*[\[{]/.test(entry.value) ? (
                    <MarkdownField
                      compact
                      textareaClassName="var-edit"
                      value={boardDrafts[key] ?? ""}
                      onChange={(next) => setBoardDrafts((current) => ({ ...current, [key]: next }))}
                    />
                  ) : (
                    <textarea
                      className="var-edit"
                      value={boardDrafts[key] ?? ""}
                      onChange={(event) => setBoardDrafts((current) => ({ ...current, [key]: event.target.value }))}
                    />
                  )}
                  <button type="button" className="btn tiny" onClick={() => void saveBoard(key)}>{L("保存变量", "Save Variable")}</button>
                </article>
              ))}
            </div>
          </div>
        )}
      </div>
    );
  }

  if (tab === "live") {
    return (
      <div className="console-live">
        <div className="var-strip-head">
          <CalciteSelect
            ariaLabel={L("选择查看实时过程的步骤", "Select step to inspect live stream")}
            testId="console-live-node-select"
            placeholder={L("请选择步骤", "Select step")}
            value={runningNodeUid ?? ""}
            compact
            style={{ minWidth: 180 }}
            onValueChange={(value) => interactionStore.selectNode(value || null)}
            options={Object.keys(topology?.nodes ?? {})
              .filter((uid) => !isChamberBusNode(uid) && topology?.nodes[uid]?.lifecycle !== "archived")
              .map((uid) => ({ value: uid, label: labelOf(uid) }))}
          />
        </div>
        {runningNodeUid && (activeLiveNodeError || activeLiveNodeFailed) && (
          <div className="console-node-error" data-testid="console-live-error" role="alert" style={{ ...ERROR_CALLOUT_STYLE, marginBottom: 8 }}>
            <b style={{ display: "block", marginBottom: 2 }}>{L(`步骤失败 · ${labelOf(runningNodeUid)}`, `Step Failed · ${labelOf(runningNodeUid)}`)}</b>
            {activeLiveNodeError ?? L("步骤执行失败（未返回详细错误信息）", "Step failed (no error details returned)")}
          </div>
        )}
        {!activeLiveNodeError && !activeLiveNodeFailed && failedNodeEntries.length > 0 && (
          <div className="console-node-error" data-testid="console-live-failed-summary" role="alert" style={{ ...ERROR_CALLOUT_STYLE, marginBottom: 8, display: "grid", gap: 4 }}>
            <b>{L("本次运行存在失败步骤：", "Failed steps in this run:")}</b>
            {failedNodeEntries.map((item) => (
              <button
                key={item.nodeUid}
                type="button"
                className="btn tiny ghost"
                onClick={() => interactionStore.selectNode(item.nodeUid)}
                style={{ justifySelf: "start", ...FAILED_LINK_STYLE, textAlign: "left", padding: "2px 4px" }}
              >
                {item.label}: {item.error}
              </button>
            ))}
          </div>
        )}
        {runningNodeUid ? (() => {
          const liveNode = run?.nodes.find((node) => node.nodeUid === runningNodeUid);
          const latestEntry = entries[runningNodeUid]?.[entries[runningNodeUid].length - 1];
          const nodeMetric = server.activeRunMetrics?.spans.find((m) => m.nodeUid === runningNodeUid);
          return (
            <Suspense fallback={null}>
              <LiveStreamPanel
                nodeUid={runningNodeUid}
                interactionStore={interactionStore}
                running={liveNode?.status === "running"}
                nodeStatus={liveNode?.status ?? null}
                elapsedMs={nodeMetric?.durationMs}
                terminalOutput={latestEntry?.output.content ?? null}
                terminalError={activeLiveNodeError ?? null}
                title={labelOf(runningNodeUid)}
                emptyHint={L("该步骤本次运行尚无实时记录。运行后这里会逐字显示生成内容与执行记录。", "No live stream events for this step yet. Tokens and tool logs will appear here during execution.")}
              />
            </Suspense>
          );
        })() : (
          <p className="console-empty">{L("请先在画布上选择一个步骤。", "Select a step on the canvas first.")}</p>
        )}
      </div>
    );
  }

  return (
    <div className="console-waterfall">
      {timeTravelSeq != null && (
        <ConsoleTimeTravelBanner
          seq={timeTravelSeq}
          stepNodeLabel={timeTravelNodeUid ? labelOf(timeTravelNodeUid) : null}
          locale={locale}
          onReplayFromStep={onReplayFromStep ? () => onReplayFromStep(timeTravelNodeUid ?? null, timeTravelSeq) : undefined}
          onExitTimeTravel={onExitTimeTravel}
        />
      )}
      {failedNodeEntries.length > 0 && (
        <div className="console-node-error" data-testid="console-waterfall-errors" role="alert" style={{ ...ERROR_CALLOUT_STYLE, margin: "6px 0 8px", display: "grid", gap: 4 }}>
          <b>{L(`失败步骤错误明细（${failedNodeEntries.length}）`, `Failed Steps (${failedNodeEntries.length})`)}</b>
          {failedNodeEntries.map((item) => (
            <div key={item.nodeUid} style={{ display: "flex", gap: 6, alignItems: "baseline", flexWrap: "wrap" }}>
              <button
                type="button"
                className="btn tiny ghost"
                onClick={() => interactionStore.selectNode(item.nodeUid)}
                style={{ ...FAILED_LINK_STYLE, fontWeight: 700, padding: "1px 4px" }}
              >
                {item.label}
              </button>
              <span>{item.error}</span>
            </div>
          ))}
        </div>
      )}
      {server.activeRunMetrics ? (
        <Suspense fallback={null}>
          <EfficiencyWaterfall metrics={server.activeRunMetrics} resolveNodeName={labelOf} />
        </Suspense>
      ) : (
        <section className="efficiency-panel empty" data-testid="eff-waterfall">
          <span className="eyebrow">{L("运行效率分析", "Efficiency Analysis")}</span>
          <p className="hint">{L("运行结束后自动加载本次耗时、Token 与费用统计：总墙钟、关键路径、并行加速比与耗时瀑布。", "Timing, token, and cost metrics load automatically after a run finishes: wall time, critical path, speedup, and waterfall.")}</p>
        </section>
      )}
      {run && !server.activeRunMetrics && (
        <button
          type="button"
          className="btn tiny"
          onClick={() => void transport.rpc("run.metrics", { runId: run.runId }).then(() => onRefresh()).catch(() => undefined)}
        >
          <IconPlay size={11} /> {L("加载耗时明细", "Load Timing Details")}
        </button>
      )}
    </div>
  );
}
