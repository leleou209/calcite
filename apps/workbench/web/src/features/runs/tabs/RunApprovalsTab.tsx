/**
 * U05 HITL approval queue tab view (`Supervise`).
 * Extracted from legacy `components/Pages.tsx` (Stage 4C).
 */
import type { UiActionPayload } from "@calcite/openui";
import { useEffect, useState } from "react";
import { useConfirmDialog } from "../../../components/ConfirmAction.tsx";
import { MarkdownField } from "../../../components/MarkdownField.tsx";
import { CalciteOpenUiRenderer } from "../../../components/openui/CalciteOpenUiRenderer.tsx";
import { canRenderUiArtifact, mapOpenUiActionToGateAnswer } from "../../../components/openui/openui-renderer-logic.ts";
import { pickLocale, t, useLocale } from "../../../lib/i18n.ts";
import { resolveNodeDisplayName } from "../../../lib/ui-labels.ts";
import type { GateRequest } from "../../../types.ts";
import type { PageProps } from "../run-labels.ts";

export function Supervise(props: PageProps & { embedded?: boolean }) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const confirmDialog = useConfirmDialog();
  const gates = props.server.pendingGates;
  const [selected, setSelected] = useState<GateRequest | null>(null);
  const [payload, setPayload] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const gate = selected ?? gates[0] ?? null;
  useEffect(() => {
    if (gate && !selected) setSelected(gate);
  }, [gate, selected]);
  useEffect(() => {
    if (selected && !gates.some((g) => g.id === selected.id)) setSelected(null);
  }, [gates, selected]);
  useEffect(() => {
    setPayload(gate?.currentPayload ?? "");
  }, [gate?.id]);
  const answer = async (action: "approve" | "reject" | "route", route?: string): Promise<void> => {
    if (!gate || busy) return;
    const edited = payload !== gate.currentPayload;
    const finalAction = edited && action === "approve" ? "edit_and_approve" : action;
    setBusy(true);
    try {
      await props.transport.rpc("supervise.answer_gate", {
        gateId: gate.id,
        action: finalAction,
        ...(action === "reject" ? { reason: reason || L("人工打回", "Rejected by human") } : {}),
        ...(action === "route" ? { route } : {}),
        ...(edited ? { editedPayload: payload } : {}),
      });
      await props.onRefresh();
      props.interactionStore.notify(
        action === "approve"
          ? L("闸门已批准", "Gate approved")
          : action === "reject"
            ? L("闸门已打回", "Gate rejected")
            : L("闸门已路由", "Gate routed"),
        "success",
      );
      setSelected(null);
    } catch (err) {
      props.interactionStore.notify((err as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };
  const grantExtraBudget = async (): Promise<void> => {
    if (!gate || busy) return;
    setBusy(true);
    try {
      await props.transport.rpc("run.resume", { runId: gate.runId, grantExtraBudgetUsd: 1 });
      await props.onRefresh();
      props.interactionStore.notify(L("预算已放宽 +$1.00", "Granted +$1.00 extra budget"), "success");
    } catch (err) {
      props.interactionStore.notify((err as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };
  const answerFromOpenUi = async (actionPayload: UiActionPayload): Promise<void> => {
    if (!gate || busy) return;
    const mapped = mapOpenUiActionToGateAnswer(actionPayload, {
      allowEditPayload: gate.allowEditPayload,
      currentPayload: gate.currentPayload,
    });
    setBusy(true);
    try {
      await props.transport.rpc("supervise.answer_gate", {
        gateId: gate.id,
        action: mapped.action,
        ...(mapped.reason ? { reason: mapped.reason } : {}),
        ...(mapped.comment ? { comment: mapped.comment } : {}),
        ...(mapped.route ? { route: mapped.route, chosenOption: mapped.chosenOption ?? mapped.route } : {}),
        ...(mapped.editedPayload !== undefined ? { editedPayload: mapped.editedPayload } : {}),
        ...(mapped.formValues ? { formValues: mapped.formValues } : {}),
        ...(mapped.itemDecisions ? { itemDecisions: mapped.itemDecisions } : {}),
        uiState: mapped.uiState,
      });
      await props.onRefresh();
      props.interactionStore.notify(
        mapped.action === "reject"
          ? L("闸门已定向打回", "Gate rejected")
          : mapped.action === "route"
            ? L("闸门已按选定方案路由", "Gate routed")
            : L("闸门已批准并记录交互状态", "Gate approved"),
        "success",
      );
      setSelected(null);
    } catch (err) {
      props.interactionStore.notify((err as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };
  const gateOpenUiReady = gate ? canRenderUiArtifact(gate.uiArtifact).ok : false;
  return (
    <div className={props.embedded ? "hub-body" : "page"}>
      {!props.embedded && (
        <header className="page-head hub-page-head">
          <div>
            <h1>{L("人工确认队列", "Approval Queue")}</h1>
            <p>{L("人工审批、修改输出内容、放宽预算。等待确认时会高亮提示。", "Approve, edit payloads, or extend budgets for paused workflow gates.")}</p>
          </div>
        </header>
      )}
      <div className="supervise-grid">
        <div className="paper-panel gate-list">
          {gates.length === 0 && (
            <div style={{ display: "grid", gap: 10, justifyItems: "start" }}>
              <p className="hint" style={{ margin: 0 }}>
                {t("runRoom.emptySupervise", locale)}
              </p>
              <button
                type="button"
                className="btn small primary"
                data-testid="supervise-empty-cta"
                onClick={() => props.interactionStore.setSection("studio", "canvas")}
              >
                {t("runRoom.returnCanvasRun", locale)}
              </button>
            </div>
          )}
          {gates.map((g) => {
            const gateNodeName = resolveNodeDisplayName(g.nodeUid, props.server.topology, props.server.prefabs);
            return (
              <button key={g.id} className={`gate-item ${gate?.id === g.id ? "on" : ""}`} onClick={() => setSelected(g)} title={g.id}>
                <b>{L(`「${gateNodeName}」等待确认`, `"${gateNodeName}" Awaiting Approval`)}</b>
                <p>{g.prompt}</p>
              </button>
            );
          })}
        </div>
        {gate && (
          <div className="paper-panel">
            {gateOpenUiReady && gate.uiArtifact ? (
              <div style={{ display: "grid", gap: 10 }} data-testid="supervise-openui-console">
                <span className="eyebrow">{L("定制决策控制台", "Decision Console")}</span>
                <CalciteOpenUiRenderer
                  artifact={gate.uiArtifact}
                  mode="interactive"
                  busy={busy}
                  onAction={(actionPayload) => void answerFromOpenUi(actionPayload)}
                />
                <div className="row-actions">
                  <button className="btn small" disabled={busy} onClick={() => void grantExtraBudget()}>
                    {L("放宽预算 +$1", "Add +$1 Budget")}
                  </button>
                </div>
              </div>
            ) : (
              <>
                <span className="eyebrow">{L("待确认内容", "Pending Payload")}</span>
                <MarkdownField
                  rows={8}
                  value={payload}
                  onChange={setPayload}
                  placeholder={L("待确认内容（点击编辑原文，失焦自动渲染）", "Pending content (click to edit source; renders on blur)")}
                />
                <label className="field">
                  <span>{L("打回理由", "Rejection Reason")}</span>
                  <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder={L("打回时可填写修改意见", "Optional feedback when rejecting")} />
                </label>
                <div className="row-actions">
                  <button className="btn primary" disabled={busy} onClick={() => void answer("approve")}>
                    {L("批准并继续", "Approve & Continue")}
                  </button>
                  <button
                    className="btn warn"
                    disabled={busy}
                    onClick={() =>
                      confirmDialog.ask({
                        title: L("确认打回当前步骤？", "Reject Current Step?"),
                        message: L("该步骤将被驳回重做，可能触发上游回流。", "This step will be rejected and may loop back upstream for revision."),
                        detail: L(
                          `步骤：${String(props.server.topology?.nodes[gate.nodeUid]?.overrides.label ?? gate.nodeUid)}${reason.trim() ? ` · 理由：${reason.trim()}` : ""}`,
                          `Step: ${String(props.server.topology?.nodes[gate.nodeUid]?.overrides.label ?? gate.nodeUid)}${reason.trim() ? ` · Reason: ${reason.trim()}` : ""}`,
                        ),
                        confirmLabel: L("确认打回", "Reject"),
                        tone: "warn",
                        onConfirm: () => answer("reject"),
                      })
                    }
                  >
                    {L("打回", "Reject")}
                  </button>
                  <button className="btn small" disabled={busy} onClick={() => void grantExtraBudget()}>
                    {L("放宽预算 +$1", "Add +$1 Budget")}
                  </button>
                  {gate.options?.map((option) => (
                    <button key={option} className="btn small" disabled={busy} onClick={() => void answer("route", option)}>
                      {L(`选择「${option}」`, `Choose "${option}"`)}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        )}
      </div>
      {confirmDialog.dialog}
    </div>
  );
}
