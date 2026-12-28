/**
 * U11 · TriggerTargetAndPolicyCards —— 触发动作目标（图运行/助手/治理）与并发/失败策略卡。
 */
import type { Dispatch, SetStateAction } from "react";
import type {
  GraphSummary,
  TriggerConcurrencyPolicy,
  TriggerFailurePolicy,
  TriggerTarget,
} from "../../types.ts";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import type { EditorDraft } from "./triggers-draft.ts";

export interface TriggerTargetAndPolicyCardsProps {
  locale: LocaleId;
  draft: EditorDraft;
  setDraft: Dispatch<SetStateAction<EditorDraft>>;
  graphs: GraphSummary[];
}

export function TriggerTargetAndPolicyCards({
  locale,
  draft,
  setDraft,
  graphs,
}: TriggerTargetAndPolicyCardsProps) {
  const L = (zh: string, en: string) => pickLocale(locale, zh, en);
  return (
    <>
          <div className="triggers-section-card">
            <div className="triggers-section-title">
              <span>{L("3. 触发动作目标（决定左侧边栏归属文件夹）", "3. Action Target (Determines Sidebar Folder)")}</span>
            </div>
            <div className="triggers-form-grid">
              <div className="triggers-form-field">
                <label>{L("触发对象类型", "Target Type")}</label>
                <CalciteSelect
                  value={draft.targetKind}
                  disabled={draft.source === "canvas_node"}
                  onValueChange={(v) => setDraft((prev) => ({ ...prev, targetKind: v as TriggerTarget["kind"] }))}
                  ariaLabel={L("触发对象类型", "Target Type")}
                  testId="hub-target-kind-select"
                  compact
                  options={[
                    { value: "graph_run", label: L("运行项目产线", "Run Project Pipeline") },
                    { value: "assistant_message", label: L("唤醒 AI 助手会话", "Wake AI Assistant Thread") },
                    { value: "governance_start", label: L("启动监督扩散治理订单", "Start Governance Order") },
                  ]}
                />
              </div>

              {(draft.targetKind === "graph_run" || draft.targetKind === "assistant_message" || graphs.length > 0) && (
                <div className="triggers-form-field">
                  <label>
                    {draft.targetKind === "graph_run"
                      ? L("目标产线（归属文件夹）", "Target Pipeline (Folder)")
                      : L("关联上下文产线", "Context Pipeline")}
                  </label>
                  <CalciteSelect
                    value={draft.targetGraphId || (draft.targetKind === "assistant_message" && graphs.length === 0 ? "__workspace__" : "")}
                    disabled={draft.source === "canvas_node"}
                    onValueChange={(v) => setDraft((prev) => ({ ...prev, targetGraphId: v }))}
                    ariaLabel={L("目标产线", "Target Pipeline")}
                    testId="hub-target-graph-select"
                    compact
                    options={
                      draft.targetKind === "assistant_message"
                        ? [
                            { value: "__workspace__", label: L("工作区代码模式（无需产线）", "Workspace Code Mode (No Pipeline)") },
                            ...graphs.map((g) => ({ value: g.graphId, label: g.name })),
                          ]
                        : graphs.length > 0
                          ? graphs.map((g) => ({ value: g.graphId, label: g.name }))
                          : [{ value: "", label: L("项目尚无产线", "No pipelines") }]
                    }
                  />
                </div>
              )}

              {draft.targetKind === "graph_run" && (
                <>
                  <div className="triggers-form-field">
                    <label>{L("执行模式", "Run Mode")}</label>
                    <CalciteSelect
                      value={draft.targetRunMode}
                      onValueChange={(v) =>
                        setDraft((prev) => ({ ...prev, targetRunMode: v as "from_trigger" | "full" | "dirty_only" }))
                      }
                      ariaLabel={L("执行模式", "Run Mode")}
                      compact
                      options={[
                        ...(draft.source === "canvas_node"
                          ? [{ value: "from_trigger", label: L("从该触发节点驱动下游", "From trigger node") }]
                          : []),
                        { value: "full", label: L("整条产线运行", "Full pipeline") },
                        { value: "dirty_only", label: L("仅跑脏节点", "Dirty only") },
                      ]}
                    />
                  </div>
                  <div className="triggers-form-field">
                    <label>{L("运行分支", "Branch")}</label>
                    <input
                      className="triggers-input mono"
                      value={draft.targetBranchId}
                      onChange={(e) => setDraft((prev) => ({ ...prev, targetBranchId: e.target.value }))}
                      placeholder="main"
                    />
                  </div>
                  <div className="triggers-form-field full">
                    <label>{L("目标模板（可选，支持变量插值）", "Goal Template (optional)")}</label>
                    <input
                      className="triggers-input"
                      value={draft.targetGoalTemplate}
                      onChange={(e) => setDraft((prev) => ({ ...prev, targetGoalTemplate: e.target.value }))}
                      placeholder="[{{trigger.name}}] {{trigger.payload}}"
                    />
                  </div>
                </>
              )}

              {draft.targetKind === "assistant_message" && (
                <>
                  <div className="triggers-form-field">
                    <label>{L("无人值守权限档位", "Unattended Permission Tier")}</label>
                    <CalciteSelect
                      value={draft.targetPermissionTier}
                      onValueChange={(v) =>
                        setDraft((prev) => ({ ...prev, targetPermissionTier: v as "readonly" | "copilot" | "autonomous" }))
                      }
                      ariaLabel={L("权限档位", "Permission Tier")}
                      compact
                      options={[
                        { value: "copilot", label: L("协作建议（推荐，改动需确认）", "Copilot (recommended)") },
                        { value: "readonly", label: L("只读分析（零修改）", "Read-only") },
                        { value: "autonomous", label: L("自主执行（需谨慎）", "Autonomous") },
                      ]}
                    />
                  </div>
                  <div className="triggers-form-field" style={{ justifyContent: "flex-end" }}>
                    <label className="triggers-check-label">
                      <input
                        type="checkbox"
                        checked={draft.targetNewThreadEachRun}
                        onChange={(e) => setDraft((prev) => ({ ...prev, targetNewThreadEachRun: e.target.checked }))}
                      />
                      <span>{L("每次触发新建独立会话", "Create new thread per run")}</span>
                    </label>
                  </div>
                  <div className="triggers-form-field full">
                    <label>{L("发给 AI 助手的消息模板", "Prompt Template for AI Assistant")}</label>
                    <textarea
                      className="triggers-textarea"
                      data-testid="hub-assistant-prompt-textarea"
                      value={draft.targetPromptTemplate}
                      onChange={(e) => setDraft((prev) => ({ ...prev, targetPromptTemplate: e.target.value }))}
                    />
                    <div className="triggers-var-chips">
                      {[
                        { label: "/goal 自治目标", prefix: "/goal " },
                        { label: "/review 代码审查", prefix: "/review " },
                        { label: "/fix 诊断修复", prefix: "/fix " },
                        { label: "/learn 沉淀经验", prefix: "/learn " },
                      ].map((cmd) => (
                        <button
                          key={cmd.prefix}
                          type="button"
                          className="triggers-var-chip"
                          data-testid={`hub-assistant-slash-chip-${cmd.prefix.trim().slice(1)}`}
                          onClick={() =>
                            setDraft((prev) => ({
                              ...prev,
                              targetPromptTemplate: prev.targetPromptTemplate.trimStart().startsWith("/")
                                ? prev.targetPromptTemplate.replace(/^\/[a-zA-Z0-9_-]+\s*/, cmd.prefix)
                                : `${cmd.prefix}${prev.targetPromptTemplate}`,
                            }))
                          }
                        >
                          {cmd.label}
                        </button>
                      ))}
                      {["{{trigger.name}}", "{{trigger.firedAt}}", "{{trigger.payload}}", "{{trigger.files}}"].map((v) => (
                        <button
                          key={v}
                          type="button"
                          className="triggers-var-chip"
                          onClick={() => setDraft((prev) => ({ ...prev, targetPromptTemplate: `${prev.targetPromptTemplate} ${v}` }))}
                        >
                          + {v}
                        </button>
                      ))}
                    </div>
                  </div>
                </>
              )}

              {draft.targetKind === "governance_start" && (
                <>
                  <div className="triggers-form-field">
                    <label>{L("治理授权模式", "Governance Mode")}</label>
                    <CalciteSelect
                      value={draft.targetGovMode}
                      onValueChange={(v) => setDraft((prev) => ({ ...prev, targetGovMode: v as "proposal" | "bounded" }))}
                      ariaLabel={L("治理授权模式", "Governance Mode")}
                      compact
                      options={[
                        { value: "proposal", label: L("提案模式（默认安全）", "Proposal (safe default)") },
                        { value: "bounded", label: L("授权内自治", "Bounded autonomy") },
                      ]}
                    />
                  </div>
                  <div className="triggers-form-field" style={{ justifyContent: "flex-end" }}>
                    <label className="triggers-check-label">
                      <input
                        type="checkbox"
                        checked={draft.targetHumanFinalReview}
                        onChange={(e) => setDraft((prev) => ({ ...prev, targetHumanFinalReview: e.target.checked }))}
                      />
                      <span>{L("根交付强制人工终审（推荐）", "Require human final sign-off")}</span>
                    </label>
                  </div>
                  <div className="triggers-form-field full">
                    <label>{L("治理根任务目标模板", "Governance Objective Template")}</label>
                    <textarea
                      className="triggers-textarea"
                      value={draft.targetObjectiveTemplate}
                      onChange={(e) => setDraft((prev) => ({ ...prev, targetObjectiveTemplate: e.target.value }))}
                    />
                  </div>
                </>
              )}
            </div>
          </div>

          {/* 4. 并发与失败升级 */}
          <div className="triggers-section-card">
            <div className="triggers-section-title">{L("4. 并发防重入与失败升级", "4. Concurrency & Failure Escalation")}</div>
            <div className="triggers-form-grid">
              <div className="triggers-form-field">
                <label>{L("并发策略", "Concurrency Policy")}</label>
                <CalciteSelect
                  value={draft.concurrencyPolicy}
                  onValueChange={(v) => setDraft((prev) => ({ ...prev, concurrencyPolicy: v as TriggerConcurrencyPolicy }))}
                  ariaLabel={L("并发策略", "Concurrency Policy")}
                  compact
                  options={[
                    { value: "skip", label: L("跳过（上次未结束不重复触发）", "Skip if running") },
                    { value: "queue", label: L("排队顺次执行", "Queue sequentially") },
                    { value: "parallel", label: L("允许并行", "Allow parallel") },
                  ]}
                />
              </div>
              <div className="triggers-form-field">
                <label>{L("失败后处置", "On Failure")}</label>
                <CalciteSelect
                  value={draft.onFailure}
                  onValueChange={(v) => setDraft((prev) => ({ ...prev, onFailure: v as TriggerFailurePolicy }))}
                  ariaLabel={L("失败后处置", "On Failure")}
                  compact
                  options={[
                    { value: "notify", label: L("记录并标记告警", "Log & alert") },
                    { value: "escalate_assistant", label: L("自动带上下文升级给 AI 助手诊断", "Auto-escalate to AI Assistant") },
                    { value: "none", label: L("仅静默记录", "Silent log") },
                  ]}
                />
              </div>
            </div>
          </div>

    </>
  );
}
