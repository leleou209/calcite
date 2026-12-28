/**
 * 节点聚焦工作室左侧输入栏（迁自 NodeFocusStudio.tsx，U10 内部拆分）。
 */
import type { Prefab, SlotEntry, Topology } from "../../../types.ts";
import type { ServerTruthState } from "../../../store/server-truth.ts";
import { MarkdownView } from "../../../components/MarkdownField.tsx";
import {
  formatEdgeKind,
  formatRoundLabel,
  formatUpstreamArtifact,
  resolveNodeDisplayName,
} from "../../../lib/ui-labels.ts";
import { stringifyValue, truncate } from "./focus-studio-helpers.ts";

export function FocusInputsColumn({
  incomingEdges,
  server,
  currentEntry,
  topology,
  prefabsById,
  blackboardKeys,
}: {
  incomingEdges: Array<Topology["edges"][string]>;
  server: Pick<ServerTruthState, "slotMetaMap" | "blackboard">;
  currentEntry: SlotEntry | undefined;
  topology: Topology;
  prefabsById: Record<string, Prefab>;
  blackboardKeys: string[];
}) {
  return (
    <section className="focus-col focus-col-inputs" aria-label="上游输入">
      <header className="focus-col-head">
        <span className="eyebrow">上游输入</span>
        <span className="subtle">{incomingEdges.length} 个来源</span>
      </header>
      <div className="focus-col-body">
        <h4>上游来源与最新输出</h4>
        {incomingEdges.length === 0 && <p className="hint">该节点是起点，没有上游来源。</p>}
        {incomingEdges.map((edge) => {
          const latest = server.slotMetaMap[edge.from]?.latestRecord;
          const consumed = currentEntry?.inputsByEdge[edge.id];
          const upstreamLabel = resolveNodeDisplayName(edge.from, topology, prefabsById);
          return (
            <article className="focus-input-edge" key={edge.id}>
              <div className="focus-input-head">
                <span className={`edge-kind ${edge.kind}`}>{formatEdgeKind(edge.kind)}</span>
                <b>{upstreamLabel}</b>
                {consumed ? (
                  <span className="subtle">{formatUpstreamArtifact(upstreamLabel, consumed.fromEntry)}</span>
                ) : latest ? (
                  <span className="subtle">{formatRoundLabel(latest.entry, { withProduct: true })}</span>
                ) : null}
              </div>
              <MarkdownView
                compact
                content={
                  consumed?.content
                    ? truncate(consumed.content, 480)
                    : latest?.output.content
                      ? truncate(latest.output.content, 480)
                      : ""
                }
                emptyText="（上游尚无运行记录）"
              />
            </article>
          );
        })}

        <h4>引用的共享变量</h4>
        {blackboardKeys.length === 0 && <p className="hint">当前节点未引用共享变量。</p>}
        {blackboardKeys.map((key) => {
          const entry = server.blackboard[key];
          return (
            <div className="focus-board-slice" key={key}>
              <div>
                <b>{key}</b>
                <span className="subtle">
                  第 {entry?.version ?? 0} 版
                  {entry?.updatedBy ? ` · 由「${resolveNodeDisplayName(entry.updatedBy, topology, prefabsById)}」更新` : ""}
                </span>
              </div>
              <pre>{entry ? truncate(stringifyValue(entry.value), 360) : "（尚未写入）"}</pre>
            </div>
          );
        })}
      </div>
    </section>
  );
}
