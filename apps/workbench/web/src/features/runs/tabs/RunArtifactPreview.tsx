/**
 * U05 artifact preview / snapshot diff / evidence trace detail pane.
 * Extracted from legacy `components/Pages.tsx::Artifacts` (Stage 4C).
 */
import { formatBytes, parsePatchLines, type EvidenceTraceLike } from "../../../api/transport.ts";
import { CalciteSelect } from "../../../components/CalciteUi.tsx";
import { UiIcon } from "../../../components/icons.tsx";
import { dispatchOpenWorkspaceFile } from "../../editor-kernels/editor-ai-events.ts";
import { MarkdownView } from "../../../components/MarkdownField.tsx";
import { CalciteOpenUiRenderer } from "../../../components/openui/CalciteOpenUiRenderer.tsx";
import { pickLocale, t, type LocaleId } from "../../../lib/i18n.ts";
import {
  formatArtifactFileName,
  formatAssurance,
  formatRunDisplayName,
  inferRunKind,
  resolveNodeDisplayName,
  RUN_KIND_META,
} from "../../../lib/ui-labels.ts";
import type { Prefab, RunKind, RunSummary, RunView, SlotEntry, Topology } from "../../../types.ts";
import {
  localizeAssurance,
  localizeDuration,
  localizeFileStatus,
  localizeNodeRoundArtifact,
  localizeRunKind,
  localizeRunStatus,
  localizeRunText,
  localizeToolName,
  RUN_KIND_FILTERS,
  type RunKindFilter,
} from "../run-labels.ts";

export interface VcsDiffFile {
  path?: string;
  status?: string;
  additions?: number;
  deletions?: number;
  patch?: string;
}

export type ArtifactTab = "preview" | "diff" | "evidence";

export const CODE_OR_DATA_EXT_RE =
  /\.(json|jsonl|ts|tsx|js|jsx|mjs|cjs|py|css|scss|less|html|htm|xml|yaml|yml|toml|sh|bash|zsh|ps1|sql|rs|go|java|c|cpp|h|hpp)$/i;

export interface ArtifactSidebarPaneProps {
  locale: LocaleId;
  kindFilter: RunKindFilter;
  onKindFilterChange: (next: RunKindFilter) => void;
  kindCounts: Record<RunKindFilter, number>;
  filteredRuns: RunSummary[];
  isSelectedInFiltered: boolean;
  selectedRunId: string;
  onSelectRun: (runId: string) => void;
  selectedRunSummary: RunSummary | null;
  selectedRunKind: RunKind | null;
  selectedRunKindMeta: (typeof RUN_KIND_META)[RunKind] | null;
  selectedChamberLabel: string | null;
  selectedHasParentRun: boolean;
  view: RunView | null;
  selectedPath: string;
  onSelectArtifact: (path: string) => void;
  sizeHint: number;
  topology: Topology | null;
  prefabs: Record<string, Prefab>;
  onJumpToCanvas: () => void;
  onJumpToEvidence: (ref: string) => void;
}

export function ArtifactSidebarPane(props: ArtifactSidebarPaneProps) {
  const {
    locale,
    kindFilter,
    onKindFilterChange,
    kindCounts,
    filteredRuns,
    isSelectedInFiltered,
    selectedRunId,
    onSelectRun,
    selectedRunSummary,
    selectedRunKind,
    selectedRunKindMeta,
    selectedChamberLabel,
    selectedHasParentRun,
    view,
    selectedPath,
    onSelectArtifact,
    sizeHint,
    topology,
    prefabs,
    onJumpToCanvas,
    onJumpToEvidence,
  } = props;
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const checkedItems = view?.acceptance?.checked ?? [];
  const passedItems = checkedItems.filter((item) => item.met === true);
  const failedItems = checkedItems.filter((item) => item.met === false);
  const hasAcceptanceCriteria = Boolean(
    view?.acceptance && (passedItems.length > 0 || failedItems.length > 0 || checkedItems.length > 0),
  );

  return (
    <aside style={{ display: "grid", gap: 10, minWidth: 0 }}>
      <section className="paper-panel" style={{ minWidth: 0, display: "grid", gap: 8 }}>
        <span className="eyebrow">{L(`运行筛选 · ${filteredRuns.length}`, `Filter Runs · ${filteredRuns.length}`)}</span>
        <div
          className="run-kind-filter compact"
          data-testid="artifacts-kind-filter"
          role="tablist"
          aria-label={L("按运行类型筛选产物", "Filter artifacts by run type")}
        >
          {RUN_KIND_FILTERS.map((item) => {
            const active = kindFilter === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`run-kind-filter-btn ${active ? "active" : ""}`}
                data-testid={`artifacts-kind-${item.id}`}
                onClick={() => onKindFilterChange(item.id)}
              >
                <span>{L(item.label, item.labelEn)}</span>
                <span className="run-kind-count">{kindCounts[item.id]}</span>
              </button>
            );
          })}
        </div>
        <CalciteSelect
          data-testid="artifact-run-select"
          testId="artifact-run-select"
          value={isSelectedInFiltered ? selectedRunId : ""}
          onValueChange={onSelectRun}
          ariaLabel={L("选择运行", "Select run")}
          style={{ width: "100%", maxWidth: "100%" }}
          options={
            filteredRuns.length === 0
              ? [
                  {
                    value: "",
                    label:
                      kindFilter === "all"
                        ? L("暂无运行", "No runs")
                        : L(`暂无${RUN_KIND_META[kindFilter].label}`, `No ${localizeRunKind(kindFilter, locale).toLowerCase()} runs`),
                  },
                ]
              : filteredRuns.map((run, idx) => {
                  const runKind = inferRunKind(run);
                  const kindLabel = localizeRunKind(runKind, locale);
                  const statusLabel = localizeRunStatus(run.status, locale);
                  const localizedGoal = localizeRunText(run.goal, locale).trim();
                  const goalShort = localizedGoal
                    ? localizedGoal.length > 26
                      ? `${localizedGoal.slice(0, 26)}…`
                      : localizedGoal
                    : "";
                  return {
                    value: run.runId,
                    label:
                      locale === "zh-CN"
                        ? `[${kindLabel}] ${formatRunDisplayName(filteredRuns.length - idx, { status: run.status, goal: run.goal })}`
                        : `[${kindLabel}] Run #${Math.max(1, filteredRuns.length - idx)} (${statusLabel})${goalShort ? ` · ${goalShort}` : ""}`,
                  };
                })
          }
        />
        {selectedRunKindMeta && selectedRunKind && (
          <div className="artifact-run-info-bar" data-testid="artifact-run-info-bar">
            <span className={`run-kind-pill ${selectedRunKindMeta.tone}`} data-run-kind={selectedRunKind}>
              {localizeRunKind(selectedRunKind, locale)}
            </span>
            {(selectedRunSummary?.status ?? view?.status) && (
              <span className={`status ${selectedRunSummary?.status ?? view?.status}`}>
                {localizeRunStatus(selectedRunSummary?.status ?? view?.status, locale)}
              </span>
            )}
            {selectedChamberLabel && <span className="run-kind-sub">{selectedChamberLabel}</span>}
            {selectedHasParentRun && <span className="run-kind-sub">{L("室内部", "Inside Chamber")}</span>}
          </div>
        )}
      </section>

      <section className="paper-panel" style={{ minWidth: 0 }}>
        <span className="eyebrow">{L(`生成产物 · ${view?.artifacts.length ?? 0}`, `Artifacts · ${view?.artifacts.length ?? 0}`)}</span>
        <ul data-testid="artifact-file-list" style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 6 }}>
          {(view?.artifacts ?? []).map((item) => {
            const producerName = resolveNodeDisplayName(item.producerNodeUid, topology, prefabs);
            const fileName = formatArtifactFileName(item.path);
            return (
              <li key={item.path} style={{ minWidth: 0 }}>
                <button
                  className={`btn tiny ${item.path === selectedPath ? "primary" : ""}`}
                  data-testid="artifact-file"
                  title={item.path}
                  onClick={() => onSelectArtifact(item.path)}
                  style={{ width: "100%", textAlign: "left", display: "grid", gap: 2, minWidth: 0 }}
                >
                  <span style={{ overflowWrap: "anywhere", fontSize: 11.5, fontWeight: 600 }}>
                    {localizeNodeRoundArtifact(producerName, item.version, locale)}
                  </span>
                  <span className="hint" style={{ fontSize: 10, overflowWrap: "anywhere" }}>
                    {fileName}
                    {item.path === selectedPath ? ` · ${formatBytes(sizeHint)}` : ""}
                  </span>
                </button>
              </li>
            );
          })}
          {view && view.artifacts.length === 0 && (
            <li style={{ display: "grid", gap: 8, justifyItems: "start" }}>
              <span className="hint">{L("该运行还没有产物。", "No artifacts produced in this run yet.")}</span>
              <button
                type="button"
                className="btn tiny primary"
                data-testid="artifacts-empty-cta"
                onClick={onJumpToCanvas}
              >
                {t("runRoom.emptyArtifactsCta", locale)}
              </button>
            </li>
          )}
          {!view && (
            <li style={{ display: "grid", gap: 8, justifyItems: "start" }}>
              <span className="hint">
                {filteredRuns.length === 0 && kindFilter !== "all"
                  ? L(
                      `当前分类下还没有${RUN_KIND_META[kindFilter].label}记录，可切换上方分类查看其他运行。`,
                      `No ${localizeRunKind(kindFilter, locale).toLowerCase()} runs yet. Switch the filter above to inspect other runs.`,
                    )
                  : L("选择一个历史运行查看产物，或先去画布运行一次工作流。", "Select a past run to inspect artifacts, or run a workflow on the canvas first.")}
              </span>
              <button
                type="button"
                className="btn tiny primary"
                data-testid="artifacts-empty-cta"
                onClick={onJumpToCanvas}
              >
                {t("runRoom.emptyArtifactsCta", locale)}
              </button>
            </li>
          )}
        </ul>
      </section>

      <section className="paper-panel" style={{ minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, flexWrap: "wrap", marginBottom: 6 }}>
          <span className="eyebrow" style={{ margin: 0 }}>
            {hasAcceptanceCriteria
              ? L(
                  `验收结果 · ${view?.assurance ? formatAssurance(view.assurance) : "—"}`,
                  `Verification · ${view?.assurance ? localizeAssurance(view.assurance, locale) : "—"}`,
                )
              : L("验收：未配置标准", "Verification: No Criteria Configured")}
          </span>
          {!hasAcceptanceCriteria && (
            <span className="tag" data-testid="acceptance-unconfigured-badge">
              {L("验收：未配置标准", "No Criteria")}
            </span>
          )}
        </div>
        <ul className="conditions" data-testid="acceptance-checklist" style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 6 }}>
          {checkedItems.map((item) => {
            const markIcon = item.met === true ? "check-circle" : item.met === "unverifiable" ? "help" : "x-circle";
            const toneClass = item.met === true ? "is-pass" : item.met === "unverifiable" ? "is-pending" : "is-fail";
            return (
              <li key={item.criterion} className={String(item.met)} style={{ display: "grid", gap: 3, minWidth: 0 }}>
                <span className={`acceptance-item-text ${toneClass}`} style={{ overflowWrap: "anywhere", display: "inline-flex", alignItems: "flex-start", gap: 4 }}>
                  <span style={{ display: "inline-flex", marginTop: 1 }}>
                    <UiIcon name={markIcon} size={10} />
                  </span>
                  {item.criterion}
                </span>
                {item.evidenceRef && (
                  <button
                    className="tag"
                    data-testid="evidence-badge"
                    title={L(`定位核验依据（${item.evidenceRef}）`, `Jump to evidence (${item.evidenceRef})`)}
                    onClick={() => onJumpToEvidence(item.evidenceRef!)}
                    style={{ justifySelf: "start", maxWidth: "100%", overflowWrap: "anywhere" }}
                  >
                    {L("查看核验依据", "View Evidence")}
                  </button>
                )}
              </li>
            );
          })}
          {!hasAcceptanceCriteria && (
            <li className="hint">{L("当前流程未配置验收标准；可在画布质检步骤中补充验收条件。", "No acceptance criteria configured. Add criteria in a verifier step on the canvas.")}</li>
          )}
        </ul>
      </section>
    </aside>
  );
}

export interface ArtifactDetailPaneProps {
  locale: LocaleId;
  tabs: Array<{ id: ArtifactTab; label: string }>;
  tab: ArtifactTab;
  onTabChange: (tab: ArtifactTab) => void;
  mdView: "render" | "source" | "replay";
  onMdViewChange: (view: "render" | "source" | "replay") => void;
  artifact: RunView["artifacts"][number] | null;
  selectedEntry: SlotEntry | null;
  selectedEntryUi: SlotEntry["uiArtifact"] | undefined;
  hasReplayUi: boolean;
  previewContent: string;
  sizeHint: number;
  copied: boolean;
  onCopy: () => void;
  onDownload: () => void;
  diffs: VcsDiffFile[];
  evidenceRefs: string[];
  visibleTraces: EvidenceTraceLike[];
  focusRef: string | null;
  onFocusRefChange: (ref: string | null) => void;
  selectedRunKind: RunKind | null;
  selectedRunKindMeta: (typeof RUN_KIND_META)[RunKind] | null;
  topology: Topology | null;
  prefabs: Record<string, Prefab>;
}

export function ArtifactDetailPane(props: ArtifactDetailPaneProps) {
  const {
    locale,
    tabs,
    tab,
    onTabChange,
    mdView,
    onMdViewChange,
    artifact,
    selectedEntry,
    selectedEntryUi,
    hasReplayUi,
    previewContent,
    sizeHint,
    copied,
    onCopy,
    onDownload,
    diffs,
    evidenceRefs,
    visibleTraces,
    focusRef,
    onFocusRefChange,
    selectedRunKind,
    selectedRunKindMeta,
    topology,
    prefabs,
  } = props;
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  return (
    <section className="paper-panel" style={{ minWidth: 0 }}>
      <div className="row-actions" style={{ marginBottom: 8, flexWrap: "wrap" }}>
        {tabs.map((item) => (
          <button
            key={item.id}
            className={`btn small ${tab === item.id ? "primary" : ""}`}
            data-testid={`artifact-tab-${item.id}`}
            onClick={() => onTabChange(item.id)}
          >
            {item.label}
          </button>
        ))}
        {selectedRunKindMeta && selectedRunKind && (
          <span className={`run-kind-pill ${selectedRunKindMeta.tone}`} data-run-kind={selectedRunKind}>
            {localizeRunKind(selectedRunKind, locale)}
          </span>
        )}
        <span className="subtle" style={{ fontSize: 11, overflowWrap: "anywhere" }} title={artifact?.path}>
          {artifact
            ? `${localizeNodeRoundArtifact(resolveNodeDisplayName(artifact.producerNodeUid, topology, prefabs), artifact.version, locale)} · ${formatArtifactFileName(artifact.path)}`
            : L("未选择产物", "No artifact selected")}
        </span>
      </div>

      {tab === "preview" && (
        <div style={{ display: "grid", gap: 8, minWidth: 0 }}>
          <div className="row-actions" style={{ flexWrap: "wrap" }}>
            <button className="btn tiny" data-testid="artifact-preview-copy" disabled={!previewContent} onClick={onCopy}>
              {copied ? (
                <>
                  <UiIcon name="check" size={10} /> {L("已复制", "Copied")}
                </>
              ) : (
                L("复制内容", "Copy Content")
              )}
            </button>
            <button className="btn tiny" data-testid="artifact-preview-download" disabled={!previewContent} onClick={onDownload}>
              {L("下载文件", "Download")}
            </button>
            {artifact?.path && (
              <button
                type="button"
                className="btn tiny"
                data-testid="artifact-preview-open-editor"
                onClick={() => dispatchOpenWorkspaceFile({ path: artifact.path })}
              >
                <UiIcon name="external-link" size={10} /> {L("编辑器打开", "Open in Editor")}
              </button>
            )}
            <span
              className="artifact-md-toggle"
              style={{
                display: "inline-flex",
                gap: 3,
                border: "1px solid var(--border)",
                borderRadius: 8,
                padding: 2,
                background: "var(--surface-2)",
              }}
            >
              {hasReplayUi && (
                <button
                  type="button"
                  className={`btn tiny ${mdView === "replay" ? "primary" : "ghost"}`}
                  data-testid="artifact-md-replay"
                  aria-pressed={mdView === "replay"}
                  onClick={() => onMdViewChange("replay")}
                >
                  {locale === "zh-CN" ? "交互回放" : "Replay UI"}
                </button>
              )}
              <button
                type="button"
                className={`btn tiny ${mdView === "render" ? "primary" : "ghost"}`}
                data-testid="artifact-md-render"
                aria-pressed={mdView === "render"}
                onClick={() => onMdViewChange("render")}
              >
                {locale === "zh-CN" ? "渲染" : "Rendered"}
              </button>
              <button
                type="button"
                className={`btn tiny ${mdView === "source" ? "primary" : "ghost"}`}
                data-testid="artifact-md-source"
                aria-pressed={mdView === "source"}
                onClick={() => onMdViewChange("source")}
              >
                {locale === "zh-CN" ? "原文" : "Source"}
              </button>
            </span>
            <span className="hint" style={{ fontSize: 10 }}>
              {formatBytes(sizeHint)}
              {selectedEntry
                ? L(
                    ` · 第 ${selectedEntry.entry} 轮 · ${formatAssurance(selectedEntry.assurance)}`,
                    ` · Round ${selectedEntry.entry} · ${localizeAssurance(selectedEntry.assurance, locale)}`,
                  )
                : L(" · 无输出记录", " · No output entry")}
            </span>
          </div>
          {mdView === "replay" && hasReplayUi && selectedEntryUi ? (
            <div data-testid="artifact-openui-replay" style={{ maxHeight: "48vh", overflow: "auto", minWidth: 0 }}>
              <CalciteOpenUiRenderer
                artifact={selectedEntryUi}
                mode="replay"
                testId="artifact-openui-replay-renderer"
              />
            </div>
          ) : mdView === "render" ? (
            <div
              className="artifact-markdown"
              data-testid="artifact-preview-content"
              style={{
                padding: "12px 14px",
                borderRadius: 10,
                background: "var(--surface-1)",
                color: "var(--text-1)",
                border: "1px solid var(--border)",
                maxHeight: "46vh",
                overflow: "auto",
                minWidth: 0,
              }}
            >
              <MarkdownView
                content={previewContent}
                emptyText={L(
                  "该产物暂无正文内容（尚未运行或该步骤未生成输出内容）。",
                  "No content available for this artifact yet (not run or step produced no text output).",
                )}
              />
            </div>
          ) : (
            <pre
              className="mono"
              data-testid="artifact-preview-content"
              style={{
                margin: 0,
                padding: 10,
                borderRadius: 6,
                background: "var(--surface-2)",
                color: "var(--text-1)",
                border: "1px solid var(--border)",
                fontSize: 11.5,
                lineHeight: 1.55,
                maxHeight: "46vh",
                overflow: "auto",
                whiteSpace: "pre-wrap",
                overflowWrap: "anywhere",
                minWidth: 0,
              }}
            >
              {previewContent ||
                L(
                  "该产物暂无正文内容（尚未运行或该步骤未生成输出内容）。",
                  "No content available for this artifact yet (not run or step produced no text output).",
                )}
            </pre>
          )}
        </div>
      )}

      {tab === "diff" && (
        <div data-testid="artifact-diff-view" style={{ display: "grid", gap: 10, minWidth: 0 }}>
          {diffs.length === 0 && (
            <p className="hint">{L("该产物暂无前后快照对或补丁为空。", "No workspace snapshot diff available for this artifact.")}</p>
          )}
          {diffs.map((file, index) => (
            <div key={`${file.path ?? artifact?.path ?? "diff"}-${index}`} className="diff-file" style={{ minWidth: 0 }}>
              <div className="row-actions" style={{ flexWrap: "wrap" }}>
                <span className="mono" style={{ fontSize: 11, overflowWrap: "anywhere" }}>
                  {file.path ?? artifact?.path}
                </span>
                <span className="tag">{localizeFileStatus(file.status ?? "modified", locale)}</span>
                <span className="mono" style={{ fontSize: 10 }}>
                  +{file.additions ?? 0} / -{file.deletions ?? 0}
                </span>
              </div>
              <pre
                className="mono"
                style={{
                  margin: 0,
                  padding: 8,
                  borderRadius: 6,
                  background: "rgba(127,127,127,0.06)",
                  fontSize: 11,
                  lineHeight: 1.5,
                  overflowX: "auto",
                  minWidth: 0,
                }}
              >
                {parsePatchLines(file.patch).map((line, lineIndex) => (
                  <span
                    key={lineIndex}
                    style={{
                      display: "block",
                      whiteSpace: "pre",
                      background:
                        line.kind === "add"
                          ? "rgba(46,160,67,0.16)"
                          : line.kind === "del"
                            ? "rgba(248,81,73,0.16)"
                            : "transparent",
                      color: line.kind === "meta" ? "var(--muted, #8a8f98)" : undefined,
                    }}
                  >
                    {line.text || " "}
                  </span>
                ))}
              </pre>
            </div>
          ))}
        </div>
      )}

      {tab === "evidence" && (
        <div data-testid="artifact-evidence-view" style={{ display: "grid", gap: 8, minWidth: 0 }}>
          <div className="row-actions" style={{ flexWrap: "wrap" }}>
            <span className="eyebrow">{L(`核验依据 · ${evidenceRefs.length} 项`, `Evidence Refs · ${evidenceRefs.length}`)}</span>
            {focusRef && (
              <button className="btn tiny" onClick={() => onFocusRefChange(null)}>
                {L("显示全部证据", "Show All Evidence")}
              </button>
            )}
          </div>
          {evidenceRefs.length > 0 && (
            <div className="tag-row">
              {evidenceRefs.map((ref, idx) => (
                <button
                  key={ref}
                  className={`tag ${focusRef === ref ? "yellow" : ""}`}
                  onClick={() => onFocusRefChange(ref)}
                  title={L(`只查看该条核验依据（${ref}）`, `Filter to this evidence (${ref})`)}
                >
                  {L(`核验依据 ${idx + 1}`, `Evidence ${idx + 1}`)}
                </button>
              ))}
            </div>
          )}
          {visibleTraces.length === 0 && (
            <p className="hint">{L("该次运行暂无执行记录（尚未调用外部工具，或记录已清理）。", "No tool traces recorded for this run.")}</p>
          )}
          {visibleTraces.map((trace, idx) => (
            <article key={trace.id} className="paper-panel" style={{ minWidth: 0, display: "grid", gap: 4 }}>
              <div className="row-actions" style={{ flexWrap: "wrap" }}>
                <span style={{ fontSize: 11.5, fontWeight: 600 }} title={trace.id}>
                  {L(`第 ${idx + 1} 次操作`, `Call #${idx + 1}`)}
                </span>
                <span className="tag">{localizeToolName(trace.tool, locale)}</span>
                <span className="tag">{localizeRunStatus(trace.status, locale)}</span>
                {typeof trace.durationMs === "number" && (
                  <span className="mono" style={{ fontSize: 10 }}>
                    {localizeDuration(trace.durationMs, locale)}
                  </span>
                )}
              </div>
              <p style={{ margin: 0, fontSize: 12, overflowWrap: "anywhere" }}>{trace.summary ?? "—"}</p>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
