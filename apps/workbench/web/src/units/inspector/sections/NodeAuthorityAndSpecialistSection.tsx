import type { CommanderNodeConfig } from "../../../types.ts";
import { pickLocale } from "../../../lib/i18n.ts";
import { CalciteSelect } from "../../../components/CalciteUi.tsx";
import { AUTHORITY_SKILL_OPTIONS } from "../../../lib/authority-skills.ts";
import type { InspectorCtx } from "../useInspectorNodeState.ts";

export function NodeAuthorityAndSpecialistSection({ ctx }: { ctx: InspectorCtx }) {
  const {
    locale, selectedNode, topology, draft, commanderIssues, setDraftPath,
    assistantProxyConfig, setAssistantProxyConfig, appSpecialistConfig, setAppSpecialistConfig, specialistChoices, isAppSpecialistNode,
    authorityConfig, setAuthorityConfig, authoritySkillIds, toggleAuthoritySkill, commanderConfig, setCommanderConfig
  } = ctx;

  return (
    <>
                      {draft.authority && (
                        <div
                          className="field schema-field"
                          data-testid="inspector-authority-editor"
                          style={{
                            display: "grid",
                            gap: 8,
                            padding: "9px 10px",
                            borderRadius: 10,
                            border: "1px solid color-mix(in srgb, var(--violet) 38%, var(--border))",
                            background: "color-mix(in srgb, var(--violet) 7%, var(--surface-2))",
                            color: "var(--text-1)",
                          }}
                        >
                          <span className="eyebrow" style={{ margin: 0 }}>
                            {draft.authority.role === "assistant"
                              ? pickLocale(locale, "治理角色 · AI 助手（秘书/总协调）", "GOVERNANCE · AI ASSISTANT")
                              : draft.authority.role === "supervisor"
                                ? pickLocale(locale, "治理角色 · 督工（验收/修正，无指挥权）", "GOVERNANCE · SUPERVISOR")
                                : pickLocale(locale, "治理角色 · 指挥官辖区", "GOVERNANCE · COMMANDER SCOPE")}
                          </span>
                          {draft.authority.role === "commander" ? (
                            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                              <label style={{ display: "grid", gap: 4, fontSize: 11 }}>
                                {pickLocale(locale, "指挥官编号", "Commander ID")}
                                <input
                                  data-testid="inspector-commander-id"
                                  value={String(authorityConfig.commanderId ?? "C-01")}
                                  onChange={(event) => setAuthorityConfig({ commanderId: event.target.value })}
                                />
                              </label>
                              <label style={{ display: "grid", gap: 4, fontSize: 11 }}>
                                {pickLocale(locale, "层级", "Level")}
                                <input
                                  data-testid="inspector-commander-level"
                                  type="number"
                                  min={1}
                                  max={20}
                                  value={Number(authorityConfig.level ?? 1)}
                                  onChange={(event) =>
                                    setAuthorityConfig({ level: Math.max(1, Number(event.target.value) || 1) })
                                  }
                                />
                              </label>
                              <label style={{ display: "grid", gap: 4, fontSize: 11 }}>
                                {pickLocale(locale, "上级指挥官编号", "Parent Commander ID")}
                                <input
                                  data-testid="inspector-commander-parent"
                                  value={String(authorityConfig.parentCommanderId ?? "")}
                                  placeholder="C-01"
                                  onChange={(event) => setAuthorityConfig({ parentCommanderId: event.target.value })}
                                />
                              </label>
                              <label style={{ display: "grid", gap: 4, fontSize: 11 }}>
                                {pickLocale(locale, "辖区颜色", "Jurisdiction Color")}
                                <input
                                  data-testid="inspector-commander-color"
                                  type="color"
                                  value={String(authorityConfig.color ?? "#7C3AED")}
                                  onChange={(event) => setAuthorityConfig({ color: event.target.value })}
                                />
                              </label>
                              {commanderIssues.length > 0 && (
                                <div
                                  data-testid="inspector-commander-issues"
                                  style={{
                                    gridColumn: "1 / -1",
                                    display: "grid",
                                    gap: 3,
                                    padding: "6px 8px",
                                    borderRadius: 8,
                                    border: "1px solid color-mix(in srgb, var(--coral) 38%, var(--border))",
                                    background: "color-mix(in srgb, var(--coral) 8%, var(--surface-2))",
                                    color: "color-mix(in srgb, var(--red) 72%, var(--text-1))",
                                    fontSize: 10,
                                    lineHeight: 1.45,
                                  }}
                                >
                                  {commanderIssues.map((issue) => (
                                    <span key={`${issue.kind}-${issue.uid}-${issue.message}`}>· {issue.message}</span>
                                  ))}
                                </div>
                              )}
                            </div>
                          ) : (
                            <div style={{ display: "grid", gap: 6 }}>
                              <label style={{ display: "grid", gap: 4, fontSize: 11 }}>
                                {pickLocale(locale, "绑定的侧边栏会话 Thread ID", "Bound Sidebar Thread ID")}
                                <input
                                  data-testid="inspector-assistant-thread-id"
                                  className="mono"
                                  value={String(authorityConfig.threadId ?? "")}
                                  placeholder="th-..."
                                  onChange={(event) => setAuthorityConfig({ threadId: event.target.value })}
                                />
                              </label>
                              <label style={{ display: "grid", gap: 4, fontSize: 11 }}>
                                {pickLocale(locale, "会话标题（可选）", "Thread Title (optional)")}
                                <input
                                  data-testid="inspector-assistant-thread-title"
                                  value={String(authorityConfig.threadTitle ?? "")}
                                  onChange={(event) => setAuthorityConfig({ threadTitle: event.target.value })}
                                />
                              </label>
                              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                                <p className="hint" style={{ margin: 0 }}>
                                  {pickLocale(
                                    locale,
                                    "AI 助手节点是会话投影，不保存提示词；覆盖整条产线、无辖区色、不能成为子流程成员。",
                                    "The assistant node projects a sidebar thread; it stores no prompt, has no jurisdiction tint, and cannot be a subflow member.",
                                  )}
                                </p>
                                <button
                                  type="button"
                                  className="btn tiny"
                                  data-testid="inspector-assistant-open-thread"
                                  disabled={!String(authorityConfig.threadId ?? "").trim()}
                                  onClick={() =>
                                    window.dispatchEvent(
                                      new CustomEvent("calcite:open-assistant-thread", {
                                        detail: { threadId: String(authorityConfig.threadId ?? "").trim() },
                                      }),
                                    )
                                  }
                                >
                                  {pickLocale(locale, "打开会话", "Open Thread")}
                                </button>
                              </div>
                            </div>
                          )}
                          {draft.authority.role === "commander" && (
                            <div style={{ display: "grid", gap: 6 }}>
                              <span className="field-label">{pickLocale(locale, "order → goal → plan 运行时", "Order → Goal → Plan Runtime")}</span>
                              <label style={{ display: "grid", gap: 4, fontSize: 11 }}>
                                {pickLocale(locale, "当前 order（上级/用户下达）", "Current Order")}
                                <textarea
                                  data-testid="inspector-commander-order"
                                  rows={2}
                                  value={String(commanderConfig.currentOrder ?? "")}
                                  onChange={(event) => setCommanderConfig({ currentOrder: event.target.value })}
                                  placeholder={pickLocale(locale, "例如：为本辖区搭建需求→实现→测试→评审流水线", "e.g. Build a requirement→implementation→test→review pipeline for this scope")}
                                />
                              </label>
                              <label style={{ display: "grid", gap: 4, fontSize: 11 }}>
                                {pickLocale(locale, "plan 面板", "Plan Panel")}
                                <textarea
                                  data-testid="inspector-commander-plan"
                                  rows={3}
                                  value={String(commanderConfig.plan ?? "")}
                                  onChange={(event) => setCommanderConfig({ plan: event.target.value })}
                                />
                              </label>
                              <label style={{ display: "grid", gap: 4, fontSize: 11 }}>
                                {pickLocale(locale, "向上报告（未报告不算完成）", "Upward Report (required to finish)")}
                                <textarea
                                  data-testid="inspector-commander-report"
                                  rows={2}
                                  value={String(commanderConfig.report ?? "")}
                                  onChange={(event) => setCommanderConfig({ report: event.target.value })}
                                />
                              </label>
                              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                                <label style={{ display: "grid", gap: 4, fontSize: 11 }}>
                                  {pickLocale(locale, "经验记忆库", "Experience Memory")}
                                  <textarea
                                    data-testid="inspector-commander-memory"
                                    rows={3}
                                    value={String(commanderConfig.memory ?? "")}
                                    onChange={(event) => setCommanderConfig({ memory: event.target.value })}
                                  />
                                </label>
                                <label style={{ display: "grid", gap: 4, fontSize: 11 }}>
                                  {pickLocale(locale, "错题本", "Mistake Book")}
                                  <textarea
                                    data-testid="inspector-commander-mistake-book"
                                    rows={3}
                                    value={String(commanderConfig.mistakeBook ?? "")}
                                    onChange={(event) => setCommanderConfig({ mistakeBook: event.target.value })}
                                  />
                                </label>
                              </div>
                              <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11 }}>
                                <span>{pickLocale(locale, "运行状态", "Status")}</span>
                                <CalciteSelect
                                  compact
                                  value={String(commanderConfig.status ?? "idle")}
                                  ariaLabel={pickLocale(locale, "指挥官运行状态", "Commander Status")}
                                  options={[
                                    { value: "idle", label: pickLocale(locale, "空闲", "Idle") },
                                    { value: "parsing_order", label: pickLocale(locale, "解析 order", "Parsing Order") },
                                    { value: "planning", label: pickLocale(locale, "制定 plan", "Planning") },
                                    { value: "executing", label: pickLocale(locale, "执行", "Executing") },
                                    { value: "reporting", label: pickLocale(locale, "向上报告", "Reporting") },
                                    { value: "done", label: pickLocale(locale, "完成", "Done") },
                                    { value: "rework", label: pickLocale(locale, "返工", "Rework") },
                                  ]}
                                  onValueChange={(next) =>
                                    setCommanderConfig({ status: next as CommanderNodeConfig["status"] }, { immediate: true })
                                  }
                                />
                              </div>
                            </div>
                          )}
                          <div style={{ display: "grid", gap: 5 }}>
                            <span className="field-label">{pickLocale(locale, "专属 skills", "Exclusive Skills")}</span>
                            {AUTHORITY_SKILL_OPTIONS.map((skill) => (
                              <label
                                key={skill.id}
                                style={{ display: "flex", alignItems: "flex-start", gap: 6, fontSize: 11, lineHeight: 1.4 }}
                                title={skill.description}
                              >
                                <input
                                  data-testid={`inspector-authority-skill-${skill.id}`}
                                  type="checkbox"
                                  checked={authoritySkillIds.has(skill.id)}
                                  onChange={() => toggleAuthoritySkill(skill.id)}
                                  style={{ marginTop: 2 }}
                                />
                                <span>
                                  <b>{skill.title}</b>
                                  <span style={{ color: "var(--text-2)" }}> · {skill.description}</span>
                                </span>
                              </label>
                            ))}
                          </div>
                          <p className="hint" style={{ margin: 0 }}>
                            {draft.authority.role === "assistant"
                              ? pickLocale(
                                  locale,
                                  "只有 AI 助手能创建子流程/预制件与共享节点；共享节点 owner 必须是所有共享者的共同上级（LCA）。",
                                  "Only the assistant creates subflows/prefabs and shared nodes; a shared node's owner must be the lowest common ancestor (LCA) of all sharers.",
                                )
                              : pickLocale(
                                  locale,
                                  "指挥官只能引用已有子流程，不能创建；不要改兄弟辖区。督工属验收体系，无指挥权。",
                                  "Commanders may only reference existing subflows, never create them, and must not edit sibling scopes. Supervisors belong to acceptance, not command.",
                                )}
                          </p>
                        </div>
                      )}
                      {draft.assistantProxy && (
                        <div
                          data-testid="inspector-assistant-proxy"
                          style={{
                            display: "grid",
                            gap: 6,
                            padding: "9px 10px",
                            borderRadius: 10,
                            border: "1px solid color-mix(in srgb, var(--yellow) 38%, var(--border))",
                            background: "color-mix(in srgb, var(--yellow) 7%, var(--surface-2))",
                          }}
                        >
                          <span className="eyebrow" style={{ margin: 0 }}>
                            {pickLocale(
                              locale,
                              `AI 助手代理 · ${assistantProxyConfig.mode === "controller" ? "控制器" : "监听器"}`,
                              `ASSISTANT PROXY · ${assistantProxyConfig.mode === "controller" ? "CONTROLLER" : "LISTENER"}`,
                            )}
                          </span>
                          <label style={{ display: "grid", gap: 4, fontSize: 11 }}>
                            {pickLocale(locale, "绑定的侧边栏会话 Thread ID", "Bound Sidebar Thread ID")}
                            <input
                              data-testid="inspector-assistant-proxy-thread-id"
                              className="mono"
                              value={String(assistantProxyConfig.threadId ?? "")}
                              placeholder="th-..."
                              onChange={(event) => setAssistantProxyConfig({ threadId: event.target.value })}
                            />
                          </label>
                          <label style={{ display: "grid", gap: 4, fontSize: 11 }}>
                            {pickLocale(locale, "会话标题（可选）", "Thread Title (optional)")}
                            <input
                              data-testid="inspector-assistant-proxy-thread-title"
                              value={String(assistantProxyConfig.threadTitle ?? "")}
                              onChange={(event) => setAssistantProxyConfig({ threadTitle: event.target.value })}
                            />
                          </label>
                          <button
                            type="button"
                            data-testid="inspector-assistant-proxy-open-thread"
                            disabled={!String(assistantProxyConfig.threadId ?? "").trim()}
                            onClick={() => {
                              window.dispatchEvent(
                                new CustomEvent("calcite:open-assistant-thread", {
                                  detail: { threadId: assistantProxyConfig.threadId },
                                }),
                              );
                            }}
                            style={{ width: "fit-content" }}
                          >
                            {pickLocale(locale, "打开绑定会话", "Open Bound Thread")}
                          </button>
                          <p className="hint" style={{ margin: 0 }}>
                            {pickLocale(
                              locale,
                              "AI 助手不能成为子流程成员；监听器/控制器在子流程内代理它的会话能力。",
                              "The assistant cannot be a subflow member; listener/controller nodes proxy its session inside a subflow.",
                            )}
                          </p>
                        </div>
                      )}
                      {isAppSpecialistNode && (() => {
                        const currentAppId = String(appSpecialistConfig.appId ?? "wechat").trim() || "wechat";
                        const dupPeer = Object.values(topology.nodes).find((other) => {
                          if (other.uid === selectedNode.uid) return false;
                          const otherId = (other.overrides as { appSpecialist?: { appId?: string } } | undefined)?.appSpecialist?.appId?.trim();
                          return otherId === currentAppId;
                        });
                        const options = specialistChoices.some((c) => c.appId === currentAppId)
                          ? specialistChoices
                          : [...specialistChoices, { appId: currentAppId, displayName: currentAppId }];
                        return (
                          <div
                            data-testid="inspector-app-specialist"
                            style={{
                              display: "grid",
                              gap: 7,
                              padding: "9px 10px",
                              borderRadius: 10,
                              border: "1px solid color-mix(in srgb, var(--violet) 38%, var(--border))",
                              background: "color-mix(in srgb, var(--violet) 7%, var(--surface-2))",
                            }}
                          >
                            <span className="eyebrow" style={{ margin: 0 }}>
                              {pickLocale(locale, "独一应用专员服务节点（模式 4）", "UNIQUE APP SPECIALIST (MODE 4)")}
                            </span>
                            <label style={{ display: "grid", gap: 4, fontSize: 11 }}>
                              {pickLocale(locale, "绑定应用专员（整条产线按 appId 独一）", "Bound Specialist (Unique per Pipeline)")}
                              <CalciteSelect
                                compact
                                testId="inspector-app-specialist-appid"
                                value={currentAppId}
                                onValueChange={(nextId) => {
                                  const picked = options.find((o) => o.appId === nextId);
                                  setAppSpecialistConfig({ appId: nextId }, { immediate: true });
                                  if (picked) {
                                    setDraftPath("label", locale === "en-US" ? (picked.displayNameEn || picked.displayName) : picked.displayName, { immediate: true });
                                  }
                                }}
                                options={options.map((c) => ({
                                  value: c.appId,
                                  label: `${locale === "en-US" ? (c.displayNameEn || c.displayName) : c.displayName} (${c.appId})`,
                                }))}
                              />
                            </label>
                            {dupPeer && (
                              <div
                                data-testid="inspector-app-specialist-duplicate-warn"
                                style={{
                                  fontSize: 11,
                                  color: "var(--red)",
                                  padding: "5px 7px",
                                  borderRadius: 6,
                                  background: "color-mix(in srgb, var(--coral) 10%, var(--surface-1))",
                                  border: "1px solid color-mix(in srgb, var(--coral) 35%, var(--border))",
                                }}
                              >
                                {pickLocale(
                                  locale,
                                  `注意：当前画布已存在绑定「${currentAppId}」的专员节点（${dupPeer.uid}），同应用整条产线应保持独一。`,
                                  `Duplicate: node ${dupPeer.uid} already binds "${currentAppId}" in this pipeline.`,
                                )}
                              </div>
                            )}
                            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
                              <label style={{ display: "grid", gap: 4, fontSize: 11 }}>
                                {pickLocale(locale, "默认工单模式", "Default Ticket Mode")}
                                <CalciteSelect
                                  compact
                                  testId="inspector-app-specialist-mode"
                                  value={appSpecialistConfig.defaultMode === "write" ? "write" : "read"}
                                  onValueChange={(v) =>
                                    setAppSpecialistConfig({ defaultMode: v === "write" ? "write" : "read" }, { immediate: true })
                                  }
                                  options={[
                                    { value: "read", label: pickLocale(locale, "只读 (read)", "Read-Only") },
                                    { value: "write", label: pickLocale(locale, "自主守门 (write)", "Autonomous Guarded") },
                                  ]}
                                />
                              </label>
                              <label style={{ display: "grid", gap: 4, fontSize: 11 }}>
                                {pickLocale(locale, "排队优先级", "Queue Priority")}
                                <CalciteSelect
                                  compact
                                  testId="inspector-app-specialist-priority"
                                  value={appSpecialistConfig.priority ?? "normal"}
                                  onValueChange={(v) =>
                                    setAppSpecialistConfig(
                                      { priority: v === "high" || v === "low" ? v : "normal" },
                                      { immediate: true },
                                    )
                                  }
                                  options={[
                                    { value: "high", label: pickLocale(locale, "高 (high)", "High") },
                                    { value: "normal", label: pickLocale(locale, "普通 (normal)", "Normal") },
                                    { value: "low", label: pickLocale(locale, "低 (low)", "Low") },
                                  ]}
                                />
                              </label>
                            </div>
                            <label style={{ display: "grid", gap: 4, fontSize: 11 }}>
                              {pickLocale(locale, "默认目标提示（可选，如 文件传输助手）", "Default Target Hint (optional)")}
                              <input
                                data-testid="inspector-app-specialist-target"
                                value={String(appSpecialistConfig.targetHint ?? "")}
                                placeholder={pickLocale(locale, "文件传输助手 / 最近播放", "File Transfer / Recent")}
                                onChange={(event) => setAppSpecialistConfig({ targetHint: event.target.value })}
                              />
                            </label>
                            <button
                              type="button"
                              className="btn small"
                              data-testid="inspector-app-specialist-open-hub"
                              onClick={() => {
                                window.dispatchEvent(
                                  new CustomEvent("calcite:open-app-specialists", {
                                    detail: { appId: currentAppId },
                                  }),
                                );
                              }}
                              style={{ width: "fit-content" }}
                            >
                              {pickLocale(locale, "打开应用专员中控台 →", "Open App Specialists Hub →")}
                            </button>
                          </div>
                        );
                      })()}
    </>
  );
}
