/**
 * U06 assistant —— 改图提案审阅卡片（更改后效果缩略预览、按项勾选与内联参数微调、诊断、应用/修复/预览/撤销）。
 */
import { useEffect, useMemo, useState, type MouseEvent as ReactMouseEvent } from "react";
import { isAssistantProposalBlocked } from "../../api/transport.ts";
import { IconUndo, UiIcon } from "../../components/icons.tsx";
import { DEEPSEEK_FAST_MODEL, DEEPSEEK_PRIMARY_MODEL } from "../models/quick-connect-helpers.ts";
import type { LocaleId } from "../../lib/i18n.ts";
import type { CopilotProposal, Topology } from "../../types.ts";
import { opTag, proposalPreviewKey, summarizeOp } from "./assistant-formatters.ts";
import {
  buildCustomizedProposal,
  computeAutoDisabledIndices,
  createInitialSelection,
  extractEditableNodeDefaults,
  isOpEditableNodeOp,
  toggleProposalOpSelection,
  type ProposalOpNodeEdit,
} from "./proposal-selective-ops.ts";
import { buildProposalEffectPreview } from "./proposal-wave-helpers.ts";

export interface AssistantProposalCardProps {
  locale: LocaleId;
  L: (zh: string, en: string) => string;
  proposal: CopilotProposal;
  messageId: string;
  appliedInfo?: { version: number; fromVersion?: number; minor?: boolean };
  canUndoDraft?: boolean;
  topology: Topology | null;
  currentVersion?: number;
  staleProposalIds: Set<string>;
  previewingProposalId: string | null;
  busy: boolean;
  onApply: (proposal: CopilotProposal) => void;
  onTogglePreview: (proposal: CopilotProposal, fallbackId?: string) => void;
  onUndo: (proposalId: string | undefined, appliedInfo: { version: number; fromVersion?: number; minor?: boolean }) => void;
  onFixErrors: (prompt: string) => void;
  onContextMenu: (
    event: ReactMouseEvent<HTMLElement>,
    proposal: CopilotProposal,
    messageId: string,
    isPreviewing: boolean,
    canApply: boolean,
  ) => void;
}

export function AssistantProposalCard(props: AssistantProposalCardProps) {
  const { locale, L, proposal, messageId, appliedInfo, topology, staleProposalIds, previewingProposalId, busy } = props;
  const blocked = isAssistantProposalBlocked(proposal);
  const errors = (proposal.diagnostics ?? []).filter((d) => d.severity === "error");
  const warnings = (proposal.diagnostics ?? []).filter((d) => d.severity !== "error");
  const isApplied = appliedInfo !== undefined;
  const isMinorApplied = appliedInfo?.minor === true;
  const isStale = proposal.id !== undefined && staleProposalIds.has(proposal.id);
  const previewKey = proposalPreviewKey(proposal, messageId);
  const isPreviewing = previewingProposalId === previewKey;
  const canUndoDraft = Boolean(
    isApplied &&
      isMinorApplied &&
      (props.canUndoDraft ??
        (appliedInfo.fromVersion !== undefined &&
          (props.currentVersion === undefined || props.currentVersion === appliedInfo.version))),
  );
  const canUndoVersioned = Boolean(
    isApplied && !isMinorApplied && appliedInfo.fromVersion !== undefined && props.currentVersion === appliedInfo.version,
  );
  const showUndoBtn = Boolean(
    isApplied &&
      ((isMinorApplied && (props.canUndoDraft !== undefined ? props.canUndoDraft : appliedInfo.fromVersion !== undefined)) ||
        (!isMinorApplied && appliedInfo.fromVersion !== undefined)),
  );
  const canUndoApplied = isMinorApplied ? canUndoDraft : canUndoVersioned;
  const canCustomize = !isApplied && !isStale && proposal.ops.length > 0;

  const [selectedIndices, setSelectedIndices] = useState<Set<number>>(() => createInitialSelection(proposal.ops));
  const [opEdits, setOpEdits] = useState<Record<number, ProposalOpNodeEdit>>({});
  const [editingOpIndex, setEditingOpIndex] = useState<number | null>(null);

  useEffect(() => {
    setSelectedIndices(createInitialSelection(proposal.ops));
    setOpEdits({});
    setEditingOpIndex(null);
  }, [proposal.id, proposal.ops.length]);

  const autoDisabledIndices = useMemo(
    () => computeAutoDisabledIndices(proposal.ops, selectedIndices),
    [proposal.ops, selectedIndices],
  );
  const customResult = useMemo(
    () => buildCustomizedProposal(proposal, selectedIndices, opEdits),
    [proposal, selectedIndices, opEdits],
  );
  const effectiveProposal = customResult.effectiveProposal;

  const badgeText = isMinorApplied
    ? L("已生效 · 小变化", "Applied · Minor")
    : isApplied
      ? L(`已应用 v${appliedInfo.version}`, `Applied v${appliedInfo.version}`)
      : blocked
        ? L("存在阻断错误", "Blocking Errors")
        : isStale
          ? L("已过期 · 基线变化", "Outdated · Stale Base")
          : customResult.customized
            ? L(`已选 ${customResult.selectedCount}/${customResult.totalCount} 项`, `${customResult.selectedCount}/${customResult.totalCount} selected`)
            : L(`${proposal.ops.length} 项变更 · 待你确认`, `${proposal.ops.length} changes · Pending`);
  const applyDisabled = blocked || isApplied || isStale || busy || !topology || customResult.selectedCount === 0;
  const effect = buildProposalEffectPreview(effectiveProposal, topology);
  const hasVisualEffect =
    effect.afterNodes.length > 0 || effect.afterFlows.length > 0 || effect.fieldDiffs.length > 0;

  const updateOpEdit = (index: number, patch: Partial<ProposalOpNodeEdit>): void => {
    setOpEdits((prev) => ({
      ...prev,
      [index]: { ...(prev[index] ?? {}), ...patch },
    }));
  };

  const resetCustomizations = (): void => {
    setSelectedIndices(createInitialSelection(proposal.ops));
    setOpEdits({});
    setEditingOpIndex(null);
  };

  return (
    <section
      className={`assistant-proposal ${blocked ? "blocked" : ""} ${isApplied ? "applied" : ""} ${isStale ? "stale" : ""}`}
      data-testid="assistant-proposal-card"
      data-proposal-state={isApplied ? "applied" : isStale ? "stale" : blocked ? "blocked" : "pending"}
      onContextMenu={(event) => props.onContextMenu(event, proposal, messageId, isPreviewing, !applyDisabled)}
    >
      <header className="proposal-head">
        <b>{L("变更提案", "Change Proposal")}</b>
        <span className={isApplied ? "prop-badge done" : blocked ? "prop-badge err" : isStale ? "prop-badge stale" : "prop-badge ok"}>
          {badgeText}
        </span>
      </header>
      <p className="proposal-summary">{proposal.summary}</p>
      {isMinorApplied && (
        <p className="prop-applied-hint">
          {canUndoDraft
            ? L("已就地应用到当前草稿；如需回退可点「撤销」，或按 Ctrl+Z。", "Applied in-place to current draft. Click Undo or press Ctrl+Z to revert.")
            : L("已就地生效（未生成新版本）。你下次显式确认 / 手动编辑时，会与其它小变化一起固化为新版本。", "Applied in-place to draft. It will be committed on your next explicit save or snapshot.")}
        </p>
      )}
      {isApplied && !isMinorApplied && (
        <p className="prop-applied-hint">
          {L(`该提案已落盘为 v${appliedInfo.version}，无需重复应用；如需回退点「撤销」。`, `Applied as v${appliedInfo.version}. Click Undo if you need to revert.`)}
        </p>
      )}
      {isStale && (
        <p className="prop-stale-hint">
          {L("图已被其他地方改动，本提案的基线已过期。请让助手基于最新版本重新给提案。", "The graph changed elsewhere and this proposal is outdated. Ask the assistant for a fresh proposal.")}
        </p>
      )}

      {hasVisualEffect && (
        <div className="proposal-effect-box" data-testid="proposal-effect-preview">
          <div className="proposal-effect-head">
            <UiIcon name="eye" size={11} />
            <b>{L("更改后效果预览", "Post-Change Effect Preview")}</b>
            <div className="proposal-effect-chips" style={{ marginLeft: "auto" }}>
              {effect.counts.addedNodes > 0 && (
                <span className="proposal-effect-chip added">+{effect.counts.addedNodes} {L("节点", "nodes")}</span>
              )}
              {effect.counts.updatedNodes > 0 && (
                <span className="proposal-effect-chip updated">~{effect.counts.updatedNodes} {L("配置", "edits")}</span>
              )}
              {effect.counts.removedNodes > 0 && (
                <span className="proposal-effect-chip removed">-{effect.counts.removedNodes} {L("节点", "nodes")}</span>
              )}
              {effect.counts.addedEdges > 0 && (
                <span className="proposal-effect-chip added">+{effect.counts.addedEdges} {L("连线", "edges")}</span>
              )}
              {effect.counts.removedEdges > 0 && (
                <span className="proposal-effect-chip removed">-{effect.counts.removedEdges} {L("连线", "edges")}</span>
              )}
            </div>
          </div>

          {effect.afterNodes.filter((n) => n.status !== "context").length > 0 && (
            <div className="proposal-after-nodes">
              {effect.afterNodes
                .filter((n) => n.status !== "context")
                .slice(0, 8)
                .map((node) => (
                  <span key={node.uid} className={`proposal-after-node ${node.status}`} title={node.prefabId ? `${node.uid} · ${node.prefabId}` : node.uid}>
                    <span className="mono" style={{ fontWeight: 700 }}>
                      {node.status === "added" ? "+" : node.status === "updated" ? "~" : "-"}
                    </span>
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{node.label}</span>
                  </span>
                ))}
              {effect.afterNodes.filter((n) => n.status !== "context").length > 8 && (
                <span className="mono subtle" style={{ fontSize: 9.5, alignSelf: "center" }}>
                  +{effect.afterNodes.filter((n) => n.status !== "context").length - 8}
                </span>
              )}
            </div>
          )}

          {effect.afterFlows.length > 0 && (
            <div className="proposal-after-flows">
              {effect.afterFlows.slice(0, 6).map((flow) => (
                <div key={flow.id} className={`proposal-after-flow-row ${flow.status}`}>
                  <span className="proposal-after-flow-node" title={flow.fromUid}>{flow.fromLabel}</span>
                  <UiIcon name="chevron-right" size={10} />
                  <span className="proposal-after-flow-node" title={flow.toUid}>{flow.toLabel}</span>
                  {(flow.fromPort || flow.toPort) && (
                    <span className="mono subtle" style={{ fontSize: 8.5, marginLeft: "auto", flex: "none" }}>
                      {flow.fromPort ?? "out"}:{flow.toPort ?? "in"}
                    </span>
                  )}
                </div>
              ))}
              {effect.afterFlows.length > 6 && (
                <span className="hint" style={{ margin: 0, fontSize: 9 }}>
                  {L(`另有 ${effect.afterFlows.length - 6} 条连线变化（可展开下方明细或点画布预览）`, `${effect.afterFlows.length - 6} more edge changes`)}
                </span>
              )}
            </div>
          )}

          {effect.fieldDiffs.length > 0 && (
            <div className="proposal-field-diffs">
              {effect.fieldDiffs.slice(0, 4).map((diff, idx) => (
                <div key={`${diff.nodeUid}-${diff.field}-${idx}`} className="proposal-field-diff-row">
                  <b>{diff.nodeLabel}.{diff.field}</b>: {diff.before ? `${diff.before} -> ` : ""}{diff.after}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {proposal.suggestedPrefabs && proposal.suggestedPrefabs.length > 0 && (
        <div className="prop-prefabs">
          <span className="eyebrow">{L("建议使用的模板", "Suggested Prefabs")}</span>
          <ul>
            {proposal.suggestedPrefabs.map((prefab) => (
              <li key={prefab.id}>
                <b>{prefab.name}</b>
                <span>{prefab.description}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {proposal.ops.length > 0 && (
        <details className="proposal-ops-collapse" data-testid="proposal-ops-details">
          <summary>
            {canCustomize
              ? L(
                  `按项勾选与微调 (${customResult.selectedCount}/${proposal.ops.length} 项 · ${effect.headlineZh})`,
                  `Select & tune ops (${customResult.selectedCount}/${proposal.ops.length} · ${effect.headlineEn})`,
                )
              : L(`展开 ${proposal.ops.length} 项原始变更明细 (${effect.headlineZh})`, `Show ${proposal.ops.length} raw operations (${effect.headlineEn})`)}
          </summary>
          {canCustomize && customResult.customized && (
            <div className="ux2-prop-custom-bar">
              <span>
                {L(
                  `已自选 ${customResult.selectedCount}/${customResult.totalCount} 项${customResult.editedCount > 0 ? ` · 微调 ${customResult.editedCount} 个节点参数` : ""}`,
                  `Selected ${customResult.selectedCount}/${customResult.totalCount}${customResult.editedCount > 0 ? ` · ${customResult.editedCount} node override(s)` : ""}`,
                )}
              </span>
              <button
                type="button"
                className="link"
                data-testid="proposal-reset-selection-btn"
                onClick={resetCustomizations}
              >
                {L("重置全选", "Reset All")}
              </button>
            </div>
          )}
          <ul className="prop-op-list" style={{ marginTop: 6 }}>
            {proposal.ops.map((op, index) => {
              const tag = opTag(op, locale);
              const checked = selectedIndices.has(index);
              const autoDisabled = autoDisabledIndices.has(index);
              const editable = canCustomize && isOpEditableNodeOp(op);
              const isEditing = editingOpIndex === index;
              const defaults = editable ? extractEditableNodeDefaults(op) : null;
              const curEdit = opEdits[index];
              const hasOverride = Boolean(
                curEdit && (curEdit.model?.trim() || curEdit.persona?.trim() || curEdit.maxCostUsd?.trim()),
              );
              return (
                <li
                  key={`${proposal.id}-op-${index}`}
                  className={`ux2-prop-op-item${!checked ? " is-unchecked" : ""}${autoDisabled ? " is-dep-dimmed" : ""}`}
                  data-testid={`proposal-op-row-${index}`}
                >
                  <div className="ux2-prop-op-main">
                    {canCustomize && (
                      <input
                        type="checkbox"
                        className="ux2-prop-op-check"
                        data-testid={`proposal-op-checkbox-${index}`}
                        checked={checked}
                        aria-label={L(`勾选第 ${index + 1} 项变更`, `Toggle operation ${index + 1}`)}
                        onChange={() =>
                          setSelectedIndices((prev) => toggleProposalOpSelection(proposal.ops, prev, index))
                        }
                      />
                    )}
                    <span className={`op-tag ${tag.tone}`}>{tag.label}</span>
                    <span className="ux2-prop-op-summary">{summarizeOp(op, locale)}</span>
                    {autoDisabled && (
                      <span className="ux2-prop-dep-badge" data-testid={`proposal-op-dep-badge-${index}`}>
                        {L("依赖节点未选", "Dep unchecked")}
                      </span>
                    )}
                    {hasOverride && (
                      <span className="ux2-prop-edited-badge" data-testid={`proposal-op-edited-badge-${index}`}>
                        {L("已微调", "Edited")}
                      </span>
                    )}
                    {editable && (
                      <button
                        type="button"
                        className={`icon-btn lite ux2-prop-edit-btn${isEditing ? " is-active" : ""}`}
                        data-testid={`proposal-op-edit-btn-${index}`}
                        title={L("应用前微调模型 / 提示词 / 预算", "Quick-edit model / prompt / budget before applying")}
                        aria-label={L(`微调第 ${index + 1} 项节点参数`, `Quick-edit operation ${index + 1} parameters`)}
                        onClick={() => setEditingOpIndex((cur) => (cur === index ? null : index))}
                      >
                        <UiIcon name="sliders" size={11} />
                      </button>
                    )}
                  </div>
                  {editable && isEditing && defaults && (
                    <div className="ux2-prop-edit-panel" data-testid={`proposal-op-edit-panel-${index}`}>
                      <div className="ux2-prop-edit-row">
                        <label className="ux2-edge-field" style={{ flex: 1 }}>
                          <span>{L("模型覆盖 (Model)", "Model Override")}</span>
                          <input
                            type="text"
                            className="input mono"
                            data-testid={`proposal-op-model-input-${index}`}
                            value={curEdit?.model ?? defaults.model}
                            placeholder={DEEPSEEK_PRIMARY_MODEL}
                            onChange={(e) => updateOpEdit(index, { model: e.target.value })}
                          />
                        </label>
                        <label className="ux2-edge-field" style={{ width: 96 }}>
                          <span>{L("预算 ($)", "Max USD")}</span>
                          <input
                            type="number"
                            min={0.01}
                            step={0.1}
                            className="input mono"
                            data-testid={`proposal-op-budget-input-${index}`}
                            value={curEdit?.maxCostUsd ?? defaults.maxCostUsd}
                            placeholder="1.0"
                            onChange={(e) => updateOpEdit(index, { maxCostUsd: e.target.value })}
                          />
                        </label>
                      </div>
                      <div className="ux2-prop-model-chips">
                        {[DEEPSEEK_PRIMARY_MODEL, DEEPSEEK_FAST_MODEL].map((mId) => (
                          <button
                            key={mId}
                            type="button"
                            className={`ux2-chip-btn mono${(curEdit?.model ?? defaults.model) === mId ? " is-active" : ""}`}
                            data-testid={`proposal-op-model-chip-${index}-${mId}`}
                            onClick={() => updateOpEdit(index, { model: mId })}
                          >
                            {mId}
                          </button>
                        ))}
                      </div>
                      <label className="ux2-edge-field">
                        <span>{L("角色提示词覆盖 (System Prompt)", "System Prompt Override")}</span>
                        <textarea
                          rows={2}
                          className="input"
                          data-testid={`proposal-op-persona-input-${index}`}
                          value={curEdit?.persona ?? defaults.persona}
                          placeholder={L("留空则沿用提案默认值", "Leave empty to keep proposed prompt")}
                          onChange={(e) => updateOpEdit(index, { persona: e.target.value })}
                        />
                      </label>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </details>
      )}

      {errors.length > 0 && (
        <ul className="prop-diagnostics">
          {errors.map((d, index) => (
            <li key={`${d.code}-${index}`} className="err"><b>{d.code}</b> {d.message}</li>
          ))}
        </ul>
      )}
      {warnings.length > 0 && (
        <ul className="prop-diagnostics">
          {warnings.map((d, index) => (
            <li key={`${d.code}-${index}`} className="warn"><b>{d.code}</b> {d.message}</li>
          ))}
        </ul>
      )}

      <div className="prop-actions">
        <button
          type="button"
          className={`btn tiny apply ${isApplied ? "done" : ""}`}
          data-testid="assistant-apply-btn"
          disabled={applyDisabled}
          onClick={() => props.onApply(effectiveProposal)}
        >
          {isMinorApplied
            ? L("已生效（未生成新版本）", "Applied (Draft)")
            : isApplied
              ? L(`已应用 v${appliedInfo.version}`, `Applied v${appliedInfo.version}`)
              : blocked
                ? L("存在阻断错误，无法应用", "Blocked by Errors")
                : isStale
                  ? L("基线已过期，请重新出提案", "Outdated — Re-propose")
                  : customResult.customized
                    ? L(
                        `应用已选 ${customResult.selectedCount}/${customResult.totalCount} 项`,
                        `Apply Selected ${customResult.selectedCount}/${customResult.totalCount}`,
                      )
                    : L("一键应用", "Apply Proposal")}
        </button>
        {blocked && (
          <button
            type="button"
            className="btn tiny warn"
            data-testid="assistant-fix-error-btn"
            onClick={() =>
              props.onFixErrors(
                L(
                  `请根据以下报错自动修复一轮，并重新给出可安全应用的提案：\n${errors.map((e) => `- ${e.code}: ${e.message}`).join("\n")}`,
                  `Fix the following validation errors and submit a clean proposal:\n${errors.map((e) => `- ${e.code}: ${e.message}`).join("\n")}`,
                ),
              )
            }
          >
            {L("让 AI 根据报错修复", "Ask AI to Fix Errors")}
          </button>
        )}
        <button
          type="button"
          className={`btn tiny ${isPreviewing ? "active" : ""}`}
          data-testid="assistant-preview-btn"
          onClick={() => props.onTogglePreview(effectiveProposal, messageId)}
        >
          {isPreviewing ? L("关闭画布预览", "Hide Diff Preview") : <><UiIcon name="eye" size={10} /> {L("画布预览 Diff", "Preview Diff")}</>}
        </button>
        {showUndoBtn && appliedInfo && (
          <button
            type="button"
            className="btn tiny ghost"
            data-testid="assistant-undo-btn"
            disabled={!canUndoApplied || busy}
            title={
              isMinorApplied
                ? canUndoDraft
                  ? L("撤销草稿提案修改", "Undo draft proposal changes")
                  : L("草稿撤销快照已失效，请前往版本历史恢复", "Draft undo snapshot expired; restore in Snapshots")
                : canUndoApplied
                  ? L(`撤销至 v${appliedInfo.fromVersion}`, `Undo to v${appliedInfo.fromVersion}`)
                  : L("已有后续版本，请前往版本历史手动恢复", "Newer versions exist; restore manually in Snapshots")
            }
            onClick={() => props.onUndo(proposal.id, appliedInfo)}
          >
            <IconUndo size={12} /> {L("撤销", "Undo")}
          </button>
        )}
      </div>
    </section>
  );
}
