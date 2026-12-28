/**
 * W5-5 · 运行中就地人机交互浮卡（`data-testid="hitl-overlay-card"`）。
 *
 * 清晰区分：
 *  - 「需求助手 / 节点提问（ASK HUMAN / ask_human）」：推荐选项一点即提交，或自由回复后续跑；
 *  - 「人工确认（gate）」：批准 / 打回 / 编辑内容，或按选项继续。
 * 提交统一走 `supervise.answer_gate`（由 FlowCanvas 注入 onSubmit）。
 */
import { useEffect, useMemo, useState } from "react";
import type { UiActionPayload, VerdictItemDecision } from "@calcite/openui";
import { UiIcon } from "./icons.tsx";
import type { GateRequest } from "../types.ts";
import { buildHitlPayload } from "../lib/flow-graph.ts";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import { MarkdownField, MarkdownView } from "./MarkdownField.tsx";
import { CalciteOpenUiRenderer } from "./openui/CalciteOpenUiRenderer.tsx";
import { canRenderUiArtifact, mapOpenUiActionToGateAnswer } from "./openui/openui-renderer-logic.ts";

export interface HitlAnswer {
  action: string;
  comment?: string;
  /** 打回理由（与 `supervise.answer_gate` 的 reason 字段对齐）。 */
  reason?: string;
  chosenOption?: string;
  /** 与 `supervise.answer_gate` 的 route 字段对齐（选项提交时使用）。 */
  route?: string;
  editedPayload?: string;
  /** W27：OpenUI 审批台提交的结构化参数、局部裁决与完整状态快照。 */
  formValues?: Record<string, unknown>;
  itemDecisions?: Record<string, VerdictItemDecision>;
  uiState?: Record<string, unknown>;
}

export interface HitlOverlayCardProps {
  gate: GateRequest;
  nodeLabel?: string;
  onSubmit: (gateId: string, answer: HitlAnswer) => Promise<void> | void;
}

const INK = "var(--text-1)";
const LINE = "var(--border)";
const MUTED = "var(--text-2)";

/** 小P优化：判断闸门选项是否仅由默认 approve/reject 二选一组成（此时由底部中文双按钮统一承接，避免中英文两套按钮重复）。 */
function isDefaultBinaryGateOptions(options: readonly string[]): boolean {
  if (options.length === 0 || options.length > 2) return false;
  return options.every((opt) => {
    const lower = opt.trim().toLowerCase();
    return lower === "approve" || lower === "reject" || lower === "pass";
  });
}

export function HitlOverlayCard({ gate, nodeLabel, onSubmit }: HitlOverlayCardProps) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const payload = buildHitlPayload(gate, { nodeLabel });
  const readablePrompt = (() => {
    const raw = payload.prompt;
    if (nodeLabel && gate.nodeUid && raw.includes(gate.nodeUid)) {
      const replaced = raw.split(gate.nodeUid).join(`「${nodeLabel}」`);
      if (/^请审批节点\s*「.+」\s*的产出[。.]?$/.test(replaced)) {
        return L(`请确认「${nodeLabel}」步骤的内容是否放行。`, `Please review and approve output from "${nodeLabel}".`);
      }
      return replaced;
    }
    return raw;
  })();
  const visibleRouteOptions =
    payload.kind === "gate" && isDefaultBinaryGateOptions(payload.options) ? [] : payload.options;
  const [reply, setReply] = useState("");
  const [edited, setEdited] = useState(payload.currentPayload);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [forceClassic, setForceClassic] = useState(false);

  const openUiCheck = useMemo(() => canRenderUiArtifact(gate.uiArtifact), [gate.uiArtifact]);
  const useOpenUiConsole = openUiCheck.ok && !forceClassic;

  useEffect(() => {
    setReply("");
    setEdited(payload.currentPayload);
    setError(null);
    setForceClassic(false);
  }, [gate.id, payload.currentPayload]);

  const handleOpenUiAction = (actionPayload: UiActionPayload): void => {
    const mapped = mapOpenUiActionToGateAnswer(actionPayload, {
      allowEditPayload: payload.allowEditPayload,
      currentPayload: payload.currentPayload,
    });
    void submit(mapped);
  };

  const submit = async (answer: HitlAnswer): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(gate.id, answer);
    } catch (err) {
      setError((err as Error).message || "提交失败，请重试");
    } finally {
      setBusy(false);
    }
  };

  const submitFreeText = (): void => {
    const text = reply.trim();
    const editedPayload = payload.allowEditPayload && edited !== payload.currentPayload ? edited : undefined;
    if (payload.kind === "question") {
      void submit({
        action: "approve",
        ...(text ? { comment: text } : {}),
        ...(editedPayload ? { editedPayload } : {}),
      });
      return;
    }
    void submit({
      action: editedPayload ? "edit_and_approve" : "approve",
      ...(text ? { comment: text } : {}),
      ...(editedPayload ? { editedPayload } : {}),
    });
  };

  const canSubmit = payload.kind === "question"
    ? reply.trim().length > 0 || payload.options.length > 0
    : true;

  return (
    <div
      className="hitl-overlay-card"
      data-testid="hitl-overlay-card"
      data-hitl-kind={payload.kind}
      role="dialog"
      aria-label={payload.kind === "question" ? L("节点提问，需要你的回答", "Step Question") : L("人工确认", "Human Approval")}
      style={{
        width: "min(480px, calc(100% - 28px))",
        background: "var(--surface-1)",
        border: `1.5px solid ${LINE}`,
        borderRadius: 16,
        boxShadow: "0 20px 48px rgba(15,23,42,.24), 0 0 0 4px rgba(234,179,8,.12)",
        color: INK,
        fontFamily: "var(--sans, system-ui, sans-serif)",
        overflow: "hidden",
      }}
    >
      <header
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "10px 14px",
          background: "var(--surface-2)",
          borderBottom: `1px solid ${LINE}`,
        }}
      >
        <span
          aria-hidden="true"
          style={{ width: 8, height: 8, borderRadius: 999, background: "var(--yellow)", boxShadow: "0 0 0 4px color-mix(in srgb, var(--yellow) 16%, transparent)" }}
        />
        <strong style={{ fontSize: 12.5 }}>
          {payload.kind === "question" ? L("需求助手 · 节点提问", "Step Question") : L("人工确认", "Human Approval")}
        </strong>
        <span style={{ marginLeft: "auto", fontSize: 11, color: MUTED, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {payload.nodeLabel}
        </span>
        {openUiCheck.ok && (
          <button
            type="button"
            className="btn tiny ghost"
            data-testid="hitl-toggle-view-mode"
            onClick={() => setForceClassic((v) => !v)}
          >
            {forceClassic ? L("交互控制台", "Console") : L("经典视图", "Classic")}
          </button>
        )}
      </header>

      <div style={{ padding: "12px 14px 14px", display: "grid", gap: 9 }}>
        {useOpenUiConsole && gate.uiArtifact ? (
          <>
            <CalciteOpenUiRenderer
              artifact={gate.uiArtifact}
              mode="interactive"
              busy={busy}
              onAction={handleOpenUiAction}
              testId="hitl-openui-console"
            />
            {error && <p style={{ margin: 0, color: "var(--red)", fontSize: 11 }}>{error}</p>}
          </>
        ) : (
        <>
        <p style={{ margin: 0, fontSize: 12, lineHeight: 1.6, fontWeight: 600 }}>{readablePrompt}</p>

        <div
          title={payload.contextSummary}
          style={{
            background: "var(--surface-2)",
            border: `1px solid ${LINE}`,
            borderRadius: 9,
            padding: "7px 9px",
            color: MUTED,
            fontSize: 11,
            lineHeight: 1.55,
            maxHeight: 96,
            overflow: "auto",
            overflowWrap: "anywhere",
          }}
        >
          <span style={{ display: "block", fontSize: 10, fontWeight: 600, color: MUTED, marginBottom: 3 }}>
            {L("待确认内容摘要", "Context Summary")}
          </span>
          <MarkdownView compact content={payload.contextSummary} />
        </div>

        {payload.allowEditPayload && payload.kind === "gate" && (
          <div style={{ display: "grid", gap: 4, fontSize: 11, color: MUTED }}>
            <span>{L("可修改内容后继续（批准时一并提交）", "Editable content (submitted on approval)")}</span>
            <MarkdownField
              compact
              rows={3}
              value={edited}
              onChange={setEdited}
              placeholder={L("点击编辑待确认内容（支持 Markdown）", "Click to edit payload before approving")}
            />
          </div>
        )}

        {visibleRouteOptions.length > 0 && (
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {visibleRouteOptions.map((option, index) => (
              <button
                key={option}
                type="button"
                disabled={busy}
                onClick={() =>
                  void submit({
                    action: "route",
                    chosenOption: option,
                    route: option,
                    ...(payload.allowEditPayload && payload.kind === "gate" && edited !== payload.currentPayload
                      ? { editedPayload: edited }
                      : {}),
                  })
                }
                style={{
                  border: `1px solid ${index === 0 ? "color-mix(in srgb, var(--yellow) 65%, var(--border))" : LINE}`,
                  background: index === 0 ? "color-mix(in srgb, var(--yellow) 16%, var(--surface-1))" : "var(--surface-1)",
                  color: INK,
                  borderRadius: 8,
                  padding: "5px 10px",
                  fontSize: 11,
                  fontWeight: 600,
                  cursor: busy ? "wait" : "pointer",
                }}
              >
                {index === 0 ? <><UiIcon name="star" size={10} /> </> : null}{option}
              </button>
            ))}
          </div>
        )}

        <textarea
          rows={2}
          value={reply}
          onChange={(event) => setReply(event.target.value)}
          placeholder={payload.kind === "question" ? L("自由回复，例如：先支持 IPv4，再补 IPv6 用例…", "Type your answer…") : L("补充说明 / 打回理由（可选）", "Optional comment or rejection reason")}
          style={{
            width: "100%",
            resize: "vertical",
            border: `1px solid ${LINE}`,
            borderRadius: 9,
            padding: "8px 9px",
            background: "var(--surface-1)",
            color: INK,
            fontSize: 11.5,
            lineHeight: 1.55,
          }}
        />

        {error && <p style={{ margin: 0, color: "var(--red)", fontSize: 11 }}>{error}</p>}

        <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
          <span style={{ fontSize: 10.5, color: MUTED }}>{L("确认后将从当前步骤继续运行", "Workflow resumes from this step")}</span>
          <div style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
            {payload.kind === "gate" && (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  const reason = reply.trim() || L("人工打回", "Rejected by reviewer");
                  void submit({ action: "reject", comment: reason, reason });
                }}
                style={{
                  border: "1px solid color-mix(in srgb, var(--red) 45%, var(--border))",
                  background: "color-mix(in srgb, var(--red) 12%, var(--surface-1))",
                  color: "color-mix(in srgb, var(--red) 75%, var(--text-1))",
                  borderRadius: 8,
                  padding: "6px 11px",
                  fontSize: 11.5,
                  fontWeight: 700,
                  cursor: busy ? "wait" : "pointer",
                }}
              >
                {L("打回重做", "Reject")}
              </button>
            )}
            <button
              type="button"
              data-testid="hitl-submit"
              disabled={busy || !canSubmit}
              onClick={submitFreeText}
              className="btn small primary"
              style={{
                borderRadius: 8,
                padding: "6px 13px",
                fontSize: 11.5,
                fontWeight: 700,
              }}
            >
              {busy ? L("提交中…", "Submitting…") : payload.kind === "question" ? L("提交并续跑", "Submit & Continue") : L("批准并继续", "Approve & Continue")}
            </button>
          </div>
        </div>
        </>
        )}
      </div>
    </div>
  );
}
