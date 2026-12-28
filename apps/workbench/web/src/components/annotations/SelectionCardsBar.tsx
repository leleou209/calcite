/**
 * 会话标注草稿卡片栏（§1.2 / §3 / §8）：
 * 既用于 AssistantDrawer 输入框上方，也用于编辑器的轻量底栏摘要。
 */
import { useState } from "react";
import {
  formatOrdinalBadge,
  type AssetIsolationPolicy,
  type DraftBudgetBreakdown,
  type SelectionConversationMode,
  type SelectionDeliveryMode,
  type SelectionDraftState,
  type SelectionRef,
  type SelectionRelation,
} from "../../lib/conversation-annotations.ts";
import "./annotations.css";

export interface SelectionCardsBarProps {
  draft: SelectionDraftState;
  budget?: DraftBudgetBreakdown;
  brokenOrdinals?: number[];
  cropConflicts?: string[];
  unbound?: boolean;
  targetThreadTitle?: string;
  compact?: boolean;
  onInspectItem: (item: SelectionRef) => void;
  onInspectCompare?: () => void;
  onUpdateInstruction: (id: string, instruction: string) => void;
  onSetAssetIsolation?: (id: string, policy: AssetIsolationPolicy) => void;
  onRemoveItem: (id: string) => void;
  onUndoRemove: () => void;
  onAddRelation?: (rel: SelectionRelation) => void;
  onRemoveRelation?: (index: number) => void;
  onSetDelivery?: (delivery: SelectionDeliveryMode) => void;
  onSetMode?: (mode: SelectionConversationMode) => void;
  onSetAllowActions?: (allow: boolean) => void;
  onGoToConversation?: () => void;
}

function summarizeItemSub(item: SelectionRef): string {
  if (item.instruction?.trim()) return `要求：${item.instruction.trim()}`;
  if (item.snapshot.excerpt?.trim()) {
    const clean = item.snapshot.excerpt.replace(/\s+/g, " ").trim();
    return `“${clean.length > 36 ? `${clean.slice(0, 36)}…` : clean}”`;
  }
  const t = item.target;
  if (t.kind === "point") return `${(t.at[0] * 100).toFixed(1)}%, ${(t.at[1] * 100).toFixed(1)}%`;
  if (t.kind === "region") return `区域 ${(t.rect[2] * 100).toFixed(0)}%×${(t.rect[3] * 100).toFixed(0)}%`;
  if (t.kind === "slideObject") return `第 ${t.page} 页 · ${t.objectType}`;
  if (t.kind === "slideText") return `第 ${t.page} 页摘录`;
  if (t.kind === "drawing") return `画板 ${t.elementIds.length} 元素`;
  if (t.kind === "cells") return `${t.sheet} · ${t.rowIds.length} 行`;
  if (t.kind === "graphObjects") return `${t.nodeUids.length} 节点 / ${t.edgeIds.length} 连线`;
  return "";
}

export function SelectionCardsBar(props: SelectionCardsBarProps) {
  const {
    draft,
    budget,
    brokenOrdinals = [],
    cropConflicts = [],
    unbound = false,
    targetThreadTitle,
    compact = false,
    onInspectItem,
    onInspectCompare,
    onUpdateInstruction,
    onSetAssetIsolation,
    onRemoveItem,
    onUndoRemove,
    onAddRelation,
    onRemoveRelation,
    onSetDelivery,
    onSetMode,
    onSetAllowActions,
    onGoToConversation,
  } = props;

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const [relMenuForId, setRelMenuForId] = useState<string | null>(null);
  const [assumeForId, setAssumeForId] = useState<string | null>(null);
  const [assumeText, setAssumeText] = useState("");

  if (draft.items.length === 0 && draft.undoStack.length === 0) return null;

  const itemById = new Map(draft.items.map((it) => [it.id, it]));
  const hasImages = draft.items.some((it) => it.snapshot.images.length > 0);
  const isReadOnly = draft.mode !== "ask" || !draft.allowActions;

  return (
    <div className="ann-bar" data-testid="selection-cards-bar">
      <div className="ann-bar-header">
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <strong>
            {unbound
              ? `暂选标注 (${draft.items.length}) · 尚未绑定，打开产线后选择会话`
              : `${targetThreadTitle ? `当前会话「${targetThreadTitle}」· ` : ""}已加入 ${draft.items.length} 处标注`}
          </strong>
          {!compact && (
            <span className="ann-pill is-active" data-testid="selection-readonly-indicator">
              {isReadOnly ? "仅讨论" : "按当前权限执行"}
            </span>
          )}
          {draft.undoStack.length > 0 && (
            <button
              type="button"
              className="ann-pill"
              data-testid="selection-undo-remove-btn"
              onClick={onUndoRemove}
            >
              撤销移除
            </button>
          )}
        </div>

        <div className="ann-bar-controls">
          {!compact && draft.items.length >= 2 && onInspectCompare && (
            <button type="button" className="ann-pill" onClick={onInspectCompare}>
              并排查看
            </button>
          )}
          {!compact && hasImages && onSetDelivery && (
            <button
              type="button"
              className={`ann-pill ${draft.delivery === "textOnly" ? "is-active" : ""}`}
              data-testid="selection-delivery-toggle"
              onClick={() =>
                onSetDelivery(draft.delivery === "selectedEvidence" ? "textOnly" : "selectedEvidence")
              }
            >
              {draft.delivery === "textOnly" ? "仅发文字（不附图）" : "带选区图"}
            </button>
          )}
          {!compact && onSetMode && (
            <>
              {(["ask", "explain", "compare", "reason"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  className={`ann-pill ${draft.mode === m ? "is-active" : ""}`}
                  data-testid={`selection-mode-${m}`}
                  onClick={() => onSetMode(m)}
                >
                  {m === "ask" ? "问答" : m === "explain" ? "解释" : m === "compare" ? "对比" : "推演"}
                </button>
              ))}
            </>
          )}
          {!compact && draft.mode === "ask" && onSetAllowActions && (
            <button
              type="button"
              className={`ann-pill ${draft.allowActions ? "is-active" : ""}`}
              data-testid="selection-allow-actions-toggle"
              onClick={() => onSetAllowActions(!draft.allowActions)}
            >
              {draft.allowActions ? "已允许执行" : "允许执行"}
            </button>
          )}
          {onGoToConversation && (
            <button
              type="button"
              className="btn tiny primary"
              data-testid="selection-go-to-conversation"
              onClick={onGoToConversation}
            >
              去会话 ({draft.items.length})
            </button>
          )}
        </div>
      </div>

      {/* 卡片列表 */}
      {draft.items.length > 0 && (
        <div className="ann-cards">
          {draft.items.map((item) => {
            const isEditing = editingId === item.id;
            const hasImage = item.snapshot.images.length > 0;
            const isCropOnly = item.assetIsolation === "cropOnly";
            const otherItems = draft.items.filter((other) => other.id !== item.id);
            return (
              <div key={item.id} className="ann-card" data-testid={`selection-card-${item.ordinal}`}>
                <span className="ann-badge">{formatOrdinalBadge(item.ordinal)}</span>
                <div className="ann-card-main" onClick={() => onInspectItem(item)}>
                  <span className="ann-card-title" title={item.snapshot.label}>
                    {item.snapshot.label}
                    {isCropOnly ? " · 仅局部" : ""}
                  </span>
                  {isEditing ? (
                    <input
                      autoFocus
                      value={editText}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => setEditText(e.target.value)}
                      onBlur={() => {
                        onUpdateInstruction(item.id, editText);
                        setEditingId(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                          onUpdateInstruction(item.id, editText);
                          setEditingId(null);
                        } else if (e.key === "Escape") {
                          setEditingId(null);
                        }
                      }}
                      placeholder="局部说明（可留空）"
                      style={{
                        fontSize: 11,
                        padding: "2px 6px",
                        borderRadius: 4,
                        border: "1px solid var(--border)",
                        background: "var(--surface-2)",
                        color: "var(--text-1)",
                      }}
                    />
                  ) : (
                    <span className="ann-card-sub" title={summarizeItemSub(item)}>
                      {summarizeItemSub(item) || "点击查看快照"}
                    </span>
                  )}
                </div>

                <div className="ann-card-actions">
                  {!compact && (
                    <button
                      type="button"
                      className="ann-icon-btn"
                      title="编辑局部说明"
                      onClick={() => {
                        setEditingId(item.id);
                        setEditText(item.instruction ?? "");
                      }}
                    >
                      改
                    </button>
                  )}
                  {!compact && hasImage && onSetAssetIsolation && (
                    <button
                      type="button"
                      className="ann-icon-btn"
                      title={isCropOnly ? "当前：仅局部（不附概览与原图地址）" : "切换为仅局部隔离"}
                      onClick={() =>
                        onSetAssetIsolation(item.id, isCropOnly ? "allowSourceContext" : "cropOnly")
                      }
                    >
                      {isCropOnly ? "仅局部" : "含概览"}
                    </button>
                  )}
                  {!compact && onAddRelation && (
                    <button
                      type="button"
                      className="ann-icon-btn"
                      title="设定参照 / 保持 / 假设"
                      data-testid={`selection-rel-btn-${item.ordinal}`}
                      onClick={() => setRelMenuForId(relMenuForId === item.id ? null : item.id)}
                    >
                      关系
                    </button>
                  )}
                  <button
                    type="button"
                    className="ann-icon-btn"
                    title="移除该标注"
                    data-testid={`selection-remove-${item.ordinal}`}
                    onClick={() => onRemoveItem(item.id)}
                  >
                    ×
                  </button>
                </div>

                {!compact && relMenuForId === item.id && onAddRelation && (
                  <div
                    style={{
                      display: "flex",
                      flexWrap: "wrap",
                      gap: 4,
                      width: "100%",
                      paddingTop: 4,
                      borderTop: "1px dashed var(--border)",
                    }}
                  >
                    <button
                      type="button"
                      className="ann-pill"
                      onClick={() => {
                        onAddRelation({ kind: "preserve", targetId: item.id });
                        setRelMenuForId(null);
                      }}
                    >
                      保持不变
                    </button>
                    <button
                      type="button"
                      className="ann-pill"
                      onClick={() => {
                        setAssumeForId(item.id);
                        setAssumeText("");
                        setRelMenuForId(null);
                      }}
                    >
                      作为假设…
                    </button>
                    {otherItems.map((other) => (
                      <button
                        key={`ref-${other.id}`}
                        type="button"
                        className="ann-pill"
                        onClick={() => {
                          onAddRelation({ kind: "reference", subject: item.id, other: other.id });
                          setRelMenuForId(null);
                        }}
                      >
                        参照 {formatOrdinalBadge(other.ordinal)}
                      </button>
                    ))}
                    {otherItems.map((other) => (
                      <button
                        key={`cmp-${other.id}`}
                        type="button"
                        className="ann-pill"
                        onClick={() => {
                          onAddRelation({ kind: "compare", subject: item.id, other: other.id });
                          setRelMenuForId(null);
                        }}
                      >
                        对比 {formatOrdinalBadge(other.ordinal)}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* 假设变更输入框 */}
      {assumeForId && onAddRelation && (
        <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
          <span style={{ fontSize: 11 }}>
            基于 {formatOrdinalBadge(itemById.get(assumeForId)?.ordinal ?? 0)} 假设：
          </span>
          <input
            autoFocus
            value={assumeText}
            onChange={(e) => setAssumeText(e.target.value)}
            placeholder="例如：只取消首次购买限制"
            style={{
              flex: 1,
              minWidth: 160,
              padding: "4px 8px",
              fontSize: 12,
              borderRadius: 6,
              border: "1px solid var(--border)",
              background: "var(--surface-1)",
              color: "var(--text-1)",
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && assumeText.trim()) {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                onAddRelation({ kind: "assume", targetId: assumeForId, assumption: assumeText.trim() });
                setAssumeForId(null);
              } else if (e.key === "Escape") {
                setAssumeForId(null);
              }
            }}
          />
          <button
            type="button"
            className="btn tiny primary"
            disabled={!assumeText.trim()}
            onClick={() => {
              if (!assumeText.trim()) return;
              onAddRelation({ kind: "assume", targetId: assumeForId, assumption: assumeText.trim() });
              setAssumeForId(null);
            }}
          >
            确定假设
          </button>
          <button type="button" className="btn tiny" onClick={() => setAssumeForId(null)}>
            取消
          </button>
        </div>
      )}

      {/* 已设置的关系与约束 */}
      {!compact && draft.relations.length > 0 && (
        <div className="ann-relations" data-testid="selection-relations-list">
          {draft.relations.map((rel, idx) => {
            let label = "";
            if (rel.kind === "compare" || rel.kind === "reference") {
              const s = itemById.get(rel.subject);
              const o = itemById.get(rel.other);
              if (!s || !o) return null;
              label = `${formatOrdinalBadge(s.ordinal)} ${rel.kind === "compare" ? "对比" : "参照"} ${formatOrdinalBadge(o.ordinal)}`;
            } else if (rel.kind === "preserve") {
              const t = itemById.get(rel.targetId);
              if (!t) return null;
              label = `保持 ${formatOrdinalBadge(t.ordinal)} 不变`;
            } else if (rel.kind === "assume") {
              const t = itemById.get(rel.targetId);
              if (!t) return null;
              label = `假设 ${formatOrdinalBadge(t.ordinal)}：「${rel.assumption}」`;
            }
            return (
              <span key={idx} className="ann-rel-chip">
                {label}
                {onRemoveRelation && (
                  <button
                    type="button"
                    className="ann-icon-btn"
                    style={{ minWidth: 16, minHeight: 16, padding: 0 }}
                    onClick={() => onRemoveRelation(idx)}
                  >
                    ×
                  </button>
                )}
              </span>
            );
          })}
        </div>
      )}

      {/* 告警区：失效编号 / 仅局部与整图附件冲突 / 预算超限 */}
      {brokenOrdinals.length > 0 && (
        <div className="ann-warn" data-testid="selection-broken-ordinal-warn">
          <span>
            正文中引用了已移除的编号：{brokenOrdinals.map(formatOrdinalBadge).join("、")}，请检查并修正正文。
          </span>
        </div>
      )}
      {cropConflicts.length > 0 && (
        <div className="ann-warn" data-testid="selection-crop-conflict-warn">
          <span>
            以下文件同时作为「仅局部」标注与普通整图附件发送，存在整图外发冲突：{cropConflicts.join("、")}（请先移除对应整图附件或关闭仅局部隔离）。
          </span>
        </div>
      )}
      {budget?.overBudget && (
        <div className="ann-warn" data-testid="selection-budget-warn">
          <span>
            体积超限：{budget.reasons.join("；")}（可切换仅局部、改仅发文字或拆轮发送，绝不静默裁字丢图）。
          </span>
        </div>
      )}
      {!compact && draft.items.length > 0 && (
        <div style={{ fontSize: 10.5, color: "var(--text-3)" }}>
          选区副本随对话保存，不修改源文件；{budget ? `约 ${(budget.estimatedRpcUtf8Bytes / 1024).toFixed(1)} KiB` : ""}
        </div>
      )}
    </div>
  );
}
