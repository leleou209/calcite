/**
 * 节点聚焦工作室右侧输出栏（实时流 / 历史记录 / 文件改动 / 轮次对比，迁自 NodeFocusStudio.tsx，U10）。
 */
import type { SlotEntry } from "../../../types.ts";
import type { ComponentProps } from "react";
import type {
  PersistedToolTrace,
  buildRoundComparison,
  computeLineDiff,
} from "../../../components/wave3-ui-logic.ts";
import { LiveStreamPanel } from "../../../components/LiveStreamPanel.tsx";
import { MarkdownView } from "../../../components/MarkdownField.tsx";
import { CalciteSelect } from "../../../components/CalciteUi.tsx";
import { UiIcon } from "../../../components/icons.tsx";
import {
  formatDuration,
  formatFileStatus,
  formatRoundLabel,
  formatRunStatus,
  formatVerdict,
} from "../../../lib/ui-labels.ts";
import {
  conditionMark,
  signedDuration,
  signedUsd,
  truncate,
  type FocusRightTab,
} from "./focus-studio-helpers.ts";

export interface FocusOutputColumnProps {
  focusUid: string;
  rightTab: FocusRightTab;
  setRightTab: (tab: FocusRightTab) => void;
  stream: ComponentProps<typeof LiveStreamPanel>["stream"];
  streamRunning: boolean;
  persistedTraces: PersistedToolTrace[];
  entries: SlotEntry[];
  entryIndex: number;
  setEntryIndex: (idx: number) => void;
  currentEntry: SlotEntry | undefined;
  diffRows: Array<Record<string, unknown>> | null;
  diffLoading: boolean;
  loadDiff: () => Promise<void>;
  leftRoundIndex: number;
  setLeftRoundIndex: (idx: number) => void;
  rightRoundIndex: number;
  setRightRoundIndex: (idx: number) => void;
  leftRound: SlotEntry | undefined;
  rightRound: SlotEntry | undefined;
  roundComparison: ReturnType<typeof buildRoundComparison> | null;
  roundDiffRows: ReturnType<typeof computeLineDiff>;
  upstreamRejectReasons: string[];
}

export function FocusOutputColumn({
  focusUid,
  rightTab,
  setRightTab,
  stream,
  streamRunning,
  persistedTraces,
  entries,
  entryIndex,
  setEntryIndex,
  currentEntry,
  diffRows,
  diffLoading,
  loadDiff,
  leftRoundIndex,
  setLeftRoundIndex,
  rightRoundIndex,
  setRightRoundIndex,
  leftRound,
  rightRound,
  roundComparison,
  roundDiffRows,
  upstreamRejectReasons,
}: FocusOutputColumnProps) {
  return (
    <section className="focus-col focus-col-output" aria-label="运行结果">
      <header className="focus-col-head focus-output-tabs">
        {([
          ["stream", "实时流", "focus-tab-stream"],
          ["slots", "历史记录", "focus-tab-slots"],
          ["diff", "文件改动", "focus-tab-diff"],
          ["round", "轮次对比", "focus-tab-round-diff"],
        ] as const).map(([id, label, testId]) => (
          <button
            key={id}
            type="button"
            data-testid={testId}
            className={rightTab === id ? "on" : ""}
            aria-selected={rightTab === id}
            onClick={() => setRightTab(id)}
          >
            {label}
            {id === "stream" && streamRunning && <i className="stream-dot" />}
          </button>
        ))}
      </header>
      <div className="focus-col-body focus-output-body">
        {rightTab === "stream" && (
          <LiveStreamPanel
            nodeUid={focusUid}
            stream={stream}
            running={streamRunning}
            persistedTraces={persistedTraces}
            emptyHint={streamRunning ? "等待输出内容…" : "尚无实时输出，点击顶部「单点试跑」可实时查看。"}
          />
        )}

        {rightTab === "slots" && (
          <div className="focus-slots">
            <div className="round-tabs">
              {entries.length === 0 && <span className="hint">尚未执行</span>}
              {entries.map((entry, index) => (
                <button key={entry.entry} type="button" className={entryIndex === index ? "on" : ""} onClick={() => setEntryIndex(index)}>
                  {formatRoundLabel(entry.entry)}{entry.status === "rejected" ? "（已打回）" : ""}{entry.output.verdict ? ` · ${formatVerdict(entry.output.verdict)}` : ""}
                </button>
              ))}
            </div>
            {currentEntry ? (
              <article className="focus-slot-detail">
                <div className="slot-meta">
                  <span className={`status ${currentEntry.status}`}>{formatRunStatus(currentEntry.status)}</span>
                  {currentEntry.output.verdict && <span className={`verdict ${currentEntry.output.verdict}`}>{formatVerdict(currentEntry.output.verdict)}</span>}
                  <span>{currentEntry.cost ? `$${currentEntry.cost.estimatedUsd.toFixed(3)}` : "—"}</span>
                  <span>{currentEntry.cost ? formatDuration(currentEntry.cost.durationMs) : ""}</span>
                </div>
                {currentEntry.output.reason && <p className="warn-text">{currentEntry.output.reason}</p>}
                {currentEntry.output.conditions && (
                  <ul className="conditions">
                    {currentEntry.output.conditions.map((condition) => (
                      <li key={condition.criterion} className={String(condition.met)}>
                        <span style={{ display: "inline-flex", marginRight: 4 }}>
                          <UiIcon name={condition.met === true ? "check-circle" : condition.met === "unverifiable" ? "help" : "x-circle"} size={10} />
                        </span>
                        {condition.criterion}
                      </li>
                    ))}
                  </ul>
                )}
                <MarkdownView content={truncate(currentEntry.output.content, 8000)} emptyText="暂无内容" />
              </article>
            ) : (
              <p className="hint">该节点还没有运行记录。运行一次后会出现第 1 轮结果。</p>
            )}
          </div>
        )}

        {rightTab === "diff" && (
          <div className="focus-diff">
            <div className="row-actions" style={{ marginTop: 0 }}>
              <button type="button" className="btn small" disabled={diffLoading || !currentEntry} onClick={() => void loadDiff()}>
                {diffLoading ? "加载中…" : "查看本轮文件改动"}
              </button>
              <span className="hint">对比本轮运行前后的文件改动</span>
            </div>
            {!currentEntry && <p className="hint">先运行一次，或在「历史记录」选择某一轮。</p>}
            {currentEntry && (!currentEntry.workspaceSnapBefore || !currentEntry.workspaceSnapAfter) && (
              <p className="hint">该轮运行记录缺少文件备份，无法对比文件改动。</p>
            )}
            {diffRows && diffRows.length === 0 && <p className="hint">本轮运行没有改动任何文件。</p>}
            {(diffRows ?? []).map((row, index) => (
              <div className="focus-diff-file" key={`${String(row.path)}-${index}`}>
                <div className="focus-diff-head">
                  <b className="mono">{String(row.path ?? "")}</b>
                  <span className={`tag ${String(row.status) === "modified" ? "yellow" : ""}`}>{formatFileStatus(String(row.status ?? ""))}</span>
                  <span className="mono">+{Number(row.additions ?? 0)} / -{Number(row.deletions ?? 0)}</span>
                </div>
                {typeof row.patch === "string" && (
                  <pre className="focus-diff-patch">
                    {row.patch.split("\n").map((line, lineIndex) => (
                      <span
                        key={lineIndex}
                        className={line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "ctx"}
                      >
                        {line}{"\n"}
                      </span>
                    ))}
                  </pre>
                )}
              </div>
            ))}
          </div>
        )}

        {rightTab === "round" && (
          <div className="focus-round-diff">
            {entries.length < 2 || !leftRound || !rightRound || !roundComparison ? (
              <p className="hint">
                该节点目前只有 {entries.length} 条运行记录；至少需要 2 轮（如打回重做后的第 1 轮与第 2 轮产物）才能对比。
              </p>
            ) : (
              <>
                <div className="round-diff-pickers">
                  <label>
                    <span>左轮</span>
                    <CalciteSelect
                      value={String(leftRoundIndex)}
                      ariaLabel="左轮"
                      options={entries.map((entry, index) => ({
                        value: String(index),
                        label: `${formatRoundLabel(entry.entry, { withProduct: true })} · ${formatRunStatus(entry.status)}${entry.output.verdict ? ` · ${formatVerdict(entry.output.verdict)}` : ""}`,
                      }))}
                      onValueChange={(value) => setLeftRoundIndex(Number(value))}
                    />
                  </label>
                  <span className="round-diff-vs">vs</span>
                  <label>
                    <span>右轮</span>
                    <CalciteSelect
                      value={String(rightRoundIndex)}
                      ariaLabel="右轮"
                      options={entries.map((entry, index) => ({
                        value: String(index),
                        label: `${formatRoundLabel(entry.entry, { withProduct: true })} · ${formatRunStatus(entry.status)}${entry.output.verdict ? ` · ${formatVerdict(entry.output.verdict)}` : ""}`,
                      }))}
                      onValueChange={(value) => setRightRoundIndex(Number(value))}
                    />
                  </label>
                </div>

                <div className="round-diff-head">
                  <span className="round-diff-title">
                    {formatRoundLabel(roundComparison.leftEntry, { withProduct: true })} → {formatRoundLabel(roundComparison.rightEntry, { withProduct: true })}
                  </span>
                  <div className={roundComparison.statusChanged ? "round-cell changed" : "round-cell"}>
                    <span>状态</span>
                    <b>{formatRunStatus(roundComparison.statusFrom)} → {formatRunStatus(roundComparison.statusTo)}</b>
                  </div>
                  <div className={`round-cell ${roundComparison.verdictChanged ? "changed" : ""} ${(roundComparison.verdictTo || "").toLowerCase()}`}>
                    <span>评审结论</span>
                    <b>{formatVerdict(roundComparison.verdictFrom)} → {formatVerdict(roundComparison.verdictTo)}</b>
                  </div>
                  <div className="round-cell">
                    <span>耗时</span>
                    <b>{roundComparison.durationDeltaMs === null ? "—" : signedDuration(roundComparison.durationDeltaMs)}</b>
                  </div>
                  <div className="round-cell">
                    <span>费用</span>
                    <b>{roundComparison.costDeltaUsd === null ? "—" : signedUsd(roundComparison.costDeltaUsd)}</b>
                  </div>
                </div>

                {roundComparison.conditions.length > 0 && (
                  <section className="round-section">
                    <h4>验收标准变化 · {roundComparison.conditions.length}</h4>
                    <ul className="round-condition-list">
                      {roundComparison.conditions.map((change) => (
                        <li key={change.criterion} className={change.kind}>
                          <span className="tag">{change.kind === "added" ? "+ 新增" : change.kind === "removed" ? "− 移除" : "~ 变化"}</span>
                          <span>{change.criterion}</span>
                          <span className="mono">{conditionMark(change.from)} → {conditionMark(change.to)}</span>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}

                {(roundComparison.rejectReasons.length > 0 || upstreamRejectReasons.length > 0) && (
                  <section className="round-section">
                    <h4>打回原因</h4>
                    <ul className="round-reject-list">
                      {roundComparison.rejectReasons.map((reason, index) => (
                        <li key={`self-${index}`}>本节点 · {reason}</li>
                      ))}
                      {upstreamRejectReasons.map((reason, index) => (
                        <li key={`up-${index}`}>上游 · {reason}</li>
                      ))}
                    </ul>
                  </section>
                )}

                <section className="round-section">
                  <h4>
                    逐行对比 · {formatRoundLabel(roundComparison.leftEntry, { withProduct: true })} → {formatRoundLabel(roundComparison.rightEntry, { withProduct: true })}
                    <span className="mono subtle">
                      +{roundDiffRows.filter((row) => row.kind === "add").length} / -{roundDiffRows.filter((row) => row.kind === "del").length}
                    </span>
                  </h4>
                  {roundDiffRows.every((row) => row.kind === "same") ? (
                    <p className="hint">两轮输出内容完全一致。</p>
                  ) : (
                    <pre className="round-diff-pre">
                      {roundDiffRows.map((row, index) => (
                        <span key={index} className={`round-diff-line ${row.kind}`}>
                          {row.kind === "add" ? "+ " : row.kind === "del" ? "- " : "  "}
                          {row.text}{"\n"}
                        </span>
                      ))}
                    </pre>
                  )}
                </section>
              </>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
