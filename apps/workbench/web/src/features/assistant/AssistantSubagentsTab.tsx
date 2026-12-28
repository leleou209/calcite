/**
 * 右侧栏「智能体」子页签：层级收纳卡片（所有弹窗表单统一收口至 AssistantSubagentModals）。
 *
 * 视觉梯度：
 * - 顶部操作栏：搜索 + 「+ 新建」弹窗入口
 * - Tier 1 · 前台主助手（紧凑摘要卡 → 点击打开主提示词弹窗）
 * - Tier 2 · 子智能体（自定义 + 内置紧凑卡 → 点击打开子智能体配置与提示词弹窗）
 * - Tier 3 · 外置 CLI 借用引擎（默认折叠收纳，点击「配置」弹窗统一管理路径与附加提示词）
 * - Tier 4 · 近期子智能体 / 蜂群运行记录（默认折叠，仅存在运行中任务时自动展开）
 */
import { useMemo, useState } from "react";
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import { UiIcon } from "../../components/icons.tsx";
import type {
  AssistantAgentsUpsertPayload,
  AssistantSubagentAccent,
  AssistantSubagentToolProfile,
  AssistantSubagentView,
  ExternalCliEntryView,
  MainAssistantPromptView,
  SubagentRunView,
} from "./assistant-agents-api.ts";
import { AssistantSubagentModals } from "./AssistantSubagentModals.tsx";
import { estimateTextTokens } from "./hud-helpers.ts";

export interface AssistantSubagentsTabProps {
  L: (zh: string, en: string) => string;
  loading: boolean;
  agents: readonly AssistantSubagentView[];
  externalClis: readonly ExternalCliEntryView[];
  runs: readonly SubagentRunView[];
  mainPrompt: MainAssistantPromptView | null;
  externalCliPrompts: Record<string, string>;
  cliOverrides: Record<string, string>;
  modelSelectOptions: ReadonlyArray<{ value: string; label: string }>;
  busyKey: string | null;
  onSaveMainPrompt: (prompt: string | null) => Promise<boolean>;
  onSaveExternalCliConfig: (
    cli: ExternalCliEntryView,
    next: { command: string; prompt: string | null },
  ) => Promise<boolean>;
  onProbeCli: (cli: ExternalCliEntryView, commandOverride?: string) => Promise<boolean>;
  onSaveAgent: (payload: AssistantAgentsUpsertPayload) => Promise<boolean>;
  onResetBuiltin: (agent: AssistantSubagentView) => Promise<AssistantSubagentView | null>;
  onQuickModelChange: (agent: AssistantSubagentView, value: string) => void;
  onToggleEnabled: (agent: AssistantSubagentView) => void;
  onDeleteCustom: (agent: AssistantSubagentView) => void;
  onAbortRun: (runId: string) => void;
  onOpenFile?: (relPath: string) => void;
}

function formatModelBadge(agent: AssistantSubagentView, L: (zh: string, en: string) => string): string {
  if (agent.modelMode !== "override" || !agent.modelOverride?.model) {
    return L("跟随主模型", "Follow Main");
  }
  return agent.modelOverride.model;
}

function currentModelValueOf(agent: AssistantSubagentView): string {
  return agent.modelMode === "override" && agent.modelOverride?.model
    ? `${agent.modelOverride.provider ?? ""}::${agent.modelOverride.model}`
    : "__follow__";
}

function parseModelChoice(val: string) {
  if (!val || val === "__follow__") {
    return { modelMode: "follow-main" as const, modelOverride: null };
  }
  const [provider, model] = val.split("::");
  return {
    modelMode: "override" as const,
    modelOverride: { ...(provider ? { provider } : {}), ...(model ? { model } : {}) },
  };
}

export function AssistantSubagentsTab(props: AssistantSubagentsTabProps) {
  const { L, loading, agents, externalClis, runs, mainPrompt, externalCliPrompts, cliOverrides, modelSelectOptions, busyKey } = props;
  const [query, setQuery] = useState("");

  const [mainModalOpen, setMainModalOpen] = useState(false);
  const [mainDraft, setMainDraft] = useState("");

  const [agentModalOpen, setAgentModalOpen] = useState(false);
  const [editingAgent, setEditingAgent] = useState<AssistantSubagentView | null>(null);
  const [editingId, setEditingId] = useState<string | undefined>(undefined);
  const [draftName, setDraftName] = useState("");
  const [draftDesc, setDraftDesc] = useState("");
  const [draftPrompt, setDraftPrompt] = useState("");
  const [draftProfile, setDraftProfile] = useState<AssistantSubagentToolProfile>("builder");
  const [draftModelVal, setDraftModelVal] = useState("__follow__");
  const [draftAccent, setDraftAccent] = useState<AssistantSubagentAccent>("amber");
  const [draftAllowFg, setDraftAllowFg] = useState(false);

  const [editingCli, setEditingCli] = useState<ExternalCliEntryView | null>(null);
  const [cliCmdDraft, setCliCmdDraft] = useState("");
  const [cliPromptDraft, setCliPromptDraft] = useState("");

  const qLower = query.trim().toLowerCase();
  const filteredAgents = useMemo(() => {
    if (!qLower) return agents;
    return agents.filter(
      (a) =>
        a.name.toLowerCase().includes(qLower) ||
        a.id.toLowerCase().includes(qLower) ||
        a.description.toLowerCase().includes(qLower) ||
        a.systemPrompt.toLowerCase().includes(qLower),
    );
  }, [agents, qLower]);
  const customAgents = useMemo(() => filteredAgents.filter((a) => !a.builtin), [filteredAgents]);
  const builtinAgents = useMemo(() => filteredAgents.filter((a) => a.builtin), [filteredAgents]);
  const readyCliCount = useMemo(() => externalClis.filter((c) => c.available).length, [externalClis]);
  const hasRunningRuns = useMemo(() => runs.some((r) => r.status === "running"), [runs]);

  const openMainPromptModal = () => {
    setMainDraft(mainPrompt?.prompt ?? "");
    setMainModalOpen(true);
  };

  const openCreateForm = () => {
    setEditingAgent(null);
    setEditingId(undefined);
    setDraftName("");
    setDraftDesc("");
    setDraftPrompt("");
    setDraftProfile("builder");
    setDraftModelVal("__follow__");
    setDraftAccent("amber");
    setDraftAllowFg(false);
    setAgentModalOpen(true);
  };

  const openEditForm = (agent: AssistantSubagentView) => {
    setEditingAgent(agent);
    setEditingId(agent.id);
    setDraftName(agent.name);
    setDraftDesc(agent.description);
    setDraftPrompt(agent.systemPrompt);
    setDraftProfile(agent.toolProfile);
    setDraftModelVal(currentModelValueOf(agent));
    setDraftAccent(agent.accent ?? "amber");
    setDraftAllowFg(Boolean(agent.allowForeground));
    setAgentModalOpen(true);
  };

  const openCliModal = (cli: ExternalCliEntryView) => {
    setEditingCli(cli);
    setCliCmdDraft(cliOverrides[cli.runtimeId] ?? cli.command);
    setCliPromptDraft(externalCliPrompts[cli.runtimeId] ?? "");
  };

  const submitMainPrompt = async () => {
    if (await props.onSaveMainPrompt(mainDraft)) setMainModalOpen(false);
  };

  const submitAgentDraft = async () => {
    const m = parseModelChoice(draftModelVal);
    const ok = await props.onSaveAgent({
      ...(editingId ? { id: editingId } : {}),
      name: draftName.trim(),
      description: draftDesc.trim(),
      systemPrompt: draftPrompt.trim(),
      toolProfile: draftProfile,
      modelMode: m.modelMode,
      modelOverride: m.modelOverride,
      allowForeground: draftProfile === "readonly" && draftAllowFg,
      accent: draftAccent,
    });
    if (ok) setAgentModalOpen(false);
  };

  const handleResetCurrentBuiltin = async () => {
    if (!editingAgent?.builtin) return;
    const restored = await props.onResetBuiltin(editingAgent);
    if (restored) {
      setEditingAgent(restored);
      setDraftDesc(restored.description);
      setDraftPrompt(restored.systemPrompt);
    }
  };

  const submitCliConfig = async () => {
    if (!editingCli) return;
    const ok = await props.onSaveExternalCliConfig(editingCli, {
      command: cliCmdDraft.trim(),
      prompt: cliPromptDraft.trim() ? cliPromptDraft : null,
    });
    if (ok) setEditingCli(null);
  };

  return (
    <>
      <div className="subagent-toolbar">
        <div className="subagent-search-box">
          <UiIcon name="search" size={12} />
          <input
            type="search"
            data-testid="subagent-search-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={L("搜索子智能体…", "Search subagents…")}
          />
        </div>
        <button
          type="button"
          className="btn small primary"
          data-testid="subagent-create-btn"
          onClick={openCreateForm}
        >
          <UiIcon name="plus" size={12} />
          <span>{L("新建", "New")}</span>
        </button>
      </div>

      {/* Tier 1 · 前台主助手 */}
      <section className="ctx-tier" data-testid="main-assistant-prompt-section">
        <div className="ctx-tier-head">
          <span className="ctx-tier-title">
            <UiIcon name="sparkles" size={11} />
            {L("前台主助手", "Foreground Assistant")}
          </span>
          <span className="mono subtle">~{estimateTextTokens(mainPrompt?.prompt ?? "")} tok</span>
        </div>
        <article className="subagent-card is-main-hero">
          <div className="subagent-avatar accent-violet">
            <UiIcon name="sparkles" size={14} />
          </div>
          <div className="subagent-card-main">
            <div className="subagent-card-title-row">
              <strong>{L("AI 助手（本体）", "AI Assistant")}</strong>
              <span className="subagent-pill">{L("仅读文件", "Read-only")}</span>
              <span className={`subagent-pill ${mainPrompt?.customized ? "is-accent" : ""}`}>
                {mainPrompt?.customized ? L("已自定义", "Custom") : L("默认", "Default")}
              </span>
            </div>
            <p className="ctx-item-snippet mono">
              {mainPrompt?.prompt || L("使用内置主助手系统提示词", "Using default system prompt")}
            </p>
          </div>
          <button
            type="button"
            className="btn tiny"
            data-testid="main-assistant-edit-prompt-btn"
            onClick={openMainPromptModal}
          >
            <UiIcon name="edit" size={11} />
            <span>{L("提示词", "Prompt")}</span>
          </button>
        </article>
      </section>

      {/* Tier 2 · 自定义与内置子智能体 */}
      <section className="ctx-tier" data-testid="subagent-custom-section">
        <div className="ctx-tier-head">
          <span className="ctx-tier-title">
            <UiIcon name="robot" size={11} />
            {L("自定义子智能体", "Custom Subagents")}
          </span>
          <span className="mono subtle">{customAgents.length}</span>
        </div>
        {customAgents.length === 0 ? (
          <div className="subagent-empty-hint">
            {L("暂无自定义子智能体，点击右上角「+ 新建」通过弹窗表单预制专属角色。", "No custom subagents yet. Click + New to create one.")}
          </div>
        ) : (
          <div className="subagent-card-list">
            {customAgents.map((agent) => (
              <article
                key={agent.id}
                className={`subagent-card ${!agent.enabled ? "is-disabled" : ""}`}
                data-testid={`subagent-card-${agent.id}`}
              >
                <div className={`subagent-avatar accent-${agent.accent ?? "amber"}`}>
                  <UiIcon name="robot" size={14} />
                </div>
                <div className="subagent-card-main">
                  <div className="subagent-card-title-row">
                    <strong>{agent.name}</strong>
                    <span className="subagent-pill mono">{formatModelBadge(agent, L)}</span>
                    <span className="subagent-pill">
                      {agent.toolSummaryLabel || (agent.toolProfile === "readonly" ? L("只读", "Read-only") : L("全部工具", "All tools"))}
                    </span>
                  </div>
                  <p className="subagent-card-desc">{agent.description || agent.systemPrompt.slice(0, 80)}</p>
                </div>
                <div className="subagent-card-actions">
                  <button
                    type="button"
                    className="btn tiny ghost"
                    data-testid={`subagent-edit-${agent.id}`}
                    title={L("弹窗编辑提示词与配置", "Edit prompt & config")}
                    onClick={() => openEditForm(agent)}
                  >
                    <UiIcon name="edit" size={11} />
                    <span>{L("编辑", "Edit")}</span>
                  </button>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={agent.enabled}
                    className={`subagent-switch ${agent.enabled ? "is-on" : ""}`}
                    data-testid={`subagent-toggle-${agent.id}`}
                    disabled={busyKey === `toggle:${agent.id}`}
                    onClick={() => props.onToggleEnabled(agent)}
                  >
                    <span className="subagent-switch-knob" />
                  </button>
                  <button
                    type="button"
                    className="icon-btn lite danger"
                    title={L("删除", "Delete")}
                    data-testid={`subagent-delete-${agent.id}`}
                    disabled={busyKey === `del:${agent.id}`}
                    onClick={() => props.onDeleteCustom(agent)}
                  >
                    <UiIcon name="trash" size={12} />
                  </button>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      <section className="ctx-tier" data-testid="subagent-builtin-section">
        <div className="ctx-tier-head">
          <span className="ctx-tier-title">
            <UiIcon name="layers" size={11} />
            {L("内置子智能体", "Built-in Subagents")}
          </span>
          <span className="mono subtle">{builtinAgents.length}</span>
        </div>
        <div className="subagent-card-list">
          {builtinAgents.map((agent) => (
            <article
              key={agent.id}
              className={`subagent-card ${!agent.enabled ? "is-disabled" : ""}`}
              data-testid={`subagent-card-${agent.id}`}
            >
              <div className={`subagent-avatar accent-${agent.accent ?? "blue"}`}>
                <UiIcon name={agent.toolProfile === "readonly" ? "search" : "wrench"} size={14} />
              </div>
              <div className="subagent-card-main">
                <div className="subagent-card-title-row">
                  <strong>{agent.name}</strong>
                  <span className="subagent-pill">
                    {agent.toolSummaryLabel || (agent.toolProfile === "readonly" ? L("只读", "Read-only") : L("全部工具", "All tools"))}
                  </span>
                  {agent.customized && (
                    <span className="subagent-pill is-accent">{L("已改写", "Custom")}</span>
                  )}
                </div>
                <p className="subagent-card-desc">{agent.description}</p>
                <div className="subagent-builtin-controls">
                  <CalciteSelect
                    testId={`subagent-model-${agent.id}`}
                    ariaLabel={L(`${agent.name} 模型选择`, `${agent.name} model`)}
                    compact
                    value={currentModelValueOf(agent)}
                    options={[...modelSelectOptions]}
                    onValueChange={(val) => props.onQuickModelChange(agent, val)}
                  />
                  <button
                    type="button"
                    className="btn tiny"
                    data-testid={`subagent-edit-${agent.id}`}
                    onClick={() => openEditForm(agent)}
                  >
                    <UiIcon name="edit" size={11} />
                    <span>{L("编辑", "Edit")}</span>
                  </button>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={agent.enabled}
                    className={`subagent-switch ${agent.enabled ? "is-on" : ""}`}
                    data-testid={`subagent-toggle-${agent.id}`}
                    disabled={busyKey === `toggle:${agent.id}`}
                    onClick={() => props.onToggleEnabled(agent)}
                  >
                    <span className="subagent-switch-knob" />
                  </button>
                </div>
              </div>
            </article>
          ))}
        </div>
      </section>

      {/* Tier 3 · 外置 CLI 借用引擎（默认折叠收纳，点击配置弹窗填写） */}
      <details className="ctx-collapsible" data-testid="subagent-external-cli-section">
        <summary>
          <span className="ctx-item-title-wrap">
            <UiIcon name="terminal" size={12} />
            <span>{L("外置 CLI 借用引擎", "External CLI Engines")}</span>
          </span>
          <span className={`subagent-pill mono ${readyCliCount > 0 ? "is-accent" : ""}`}>
            {L(`${readyCliCount}/${externalClis.length} 就绪`, `${readyCliCount}/${externalClis.length} ready`)}
          </span>
        </summary>
        <div className="ctx-collapsible-body">
          {externalClis.map((cli) => {
            const hasPrompt = Boolean(externalCliPrompts[cli.runtimeId]?.trim());
            return (
              <article key={cli.id} className="subagent-card is-cli-card" data-testid={`external-cli-card-${cli.runtimeId}`}>
                <div className="subagent-avatar is-cli">
                  <UiIcon name="terminal" size={14} />
                </div>
                <div className="subagent-card-main">
                  <div className="subagent-card-title-row">
                    <strong>{cli.name}</strong>
                    <span className={`subagent-cli-status ${cli.available ? "is-ready" : "is-missing"}`}>
                      {cli.available
                        ? L(`就绪 · ${cli.version || cli.command}`, `Ready · ${cli.version || cli.command}`)
                        : L("未检测", "Missing")}
                    </span>
                    {hasPrompt && <span className="subagent-pill is-accent">{L("已配提示词", "Prompt")}</span>}
                  </div>
                  <p className="subagent-card-desc mono">{cliOverrides[cli.runtimeId] ?? cli.command}</p>
                </div>
                <div className="subagent-card-actions">
                  <button
                    type="button"
                    className="btn tiny ghost"
                    disabled={busyKey === `probe:${cli.runtimeId}`}
                    onClick={() => void props.onProbeCli(cli)}
                  >
                    {L("检测", "Probe")}
                  </button>
                  <button
                    type="button"
                    className="btn tiny"
                    data-testid={`external-cli-prompt-btn-${cli.runtimeId}`}
                    onClick={() => openCliModal(cli)}
                  >
                    <UiIcon name="sliders" size={11} />
                    <span>{L("配置", "Config")}</span>
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      </details>

      {/* Tier 4 · 近期子智能体 / 蜂群记录 */}
      {runs.length > 0 && (
        <details className="ctx-collapsible" open={hasRunningRuns} data-testid="subagent-runs-section">
          <summary>
            <span className="ctx-item-title-wrap">
              <UiIcon name="activity" size={12} />
              <span>{L("近期子智能体 / 蜂群记录", "Recent Subagent & Team Runs")}</span>
            </span>
            <span className="subagent-pill mono">{runs.length}</span>
          </summary>
          <div className="ctx-collapsible-body">
            {runs.slice(0, 8).map((r) => (
              <div key={r.runId} className={`subagent-run-row status-${r.status}`}>
                <div className="subagent-run-top">
                  <span className={`subagent-run-dot status-${r.status}`} />
                  <strong>{r.agentName}</strong>
                  {r.teamName && <span className="subagent-pill">{r.teamName}</span>}
                  {r.durationMs && <span className="mono subtle">{(r.durationMs / 1000).toFixed(1)}s</span>}
                  {r.status === "running" && (
                    <button
                      type="button"
                      className="btn tiny ghost"
                      disabled={busyKey === `abort:${r.runId}`}
                      onClick={() => props.onAbortRun(r.runId)}
                    >
                      {L("中止", "Stop")}
                    </button>
                  )}
                </div>
                <div className="subagent-run-task">{r.task.slice(0, 120)}</div>
                {r.changedFiles.length > 0 && (
                  <div className="subagent-run-files">
                    {r.changedFiles.map((f) => (
                      <button
                        key={f}
                        type="button"
                        className="subagent-file-chip mono"
                        onClick={() => props.onOpenFile?.(f)}
                      >
                        {f}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </details>
      )}

      {loading && agents.length === 0 && (
        <p className="hint">{L("正在加载子智能体与本机 CLI 探针…", "Loading subagents & CLI probes…")}</p>
      )}

      <AssistantSubagentModals
        L={L}
        busyKey={busyKey}
        modelSelectOptions={modelSelectOptions}
        mainPrompt={mainPrompt}
        mainModalOpen={mainModalOpen}
        mainDraft={mainDraft}
        onChangeMainDraft={setMainDraft}
        onCloseMainModal={() => setMainModalOpen(false)}
        onSubmitMainPrompt={() => void submitMainPrompt()}
        onResetMainPrompt={async () => {
          if (await props.onSaveMainPrompt(null)) setMainModalOpen(false);
        }}
        agentModalOpen={agentModalOpen}
        editingAgent={editingAgent}
        editingId={editingId}
        draftName={draftName}
        onChangeDraftName={setDraftName}
        draftDesc={draftDesc}
        onChangeDraftDesc={setDraftDesc}
        draftPrompt={draftPrompt}
        onChangeDraftPrompt={setDraftPrompt}
        draftProfile={draftProfile}
        onChangeDraftProfile={setDraftProfile}
        draftModelVal={draftModelVal}
        onChangeDraftModelVal={setDraftModelVal}
        draftAccent={draftAccent}
        onChangeDraftAccent={setDraftAccent}
        draftAllowFg={draftAllowFg}
        onChangeDraftAllowFg={setDraftAllowFg}
        onCloseAgentModal={() => setAgentModalOpen(false)}
        onSubmitAgentDraft={() => void submitAgentDraft()}
        onResetCurrentBuiltin={() => void handleResetCurrentBuiltin()}
        editingCli={editingCli}
        cliCmdDraft={cliCmdDraft}
        onChangeCliCmdDraft={setCliCmdDraft}
        cliPromptDraft={cliPromptDraft}
        onChangeCliPromptDraft={setCliPromptDraft}
        onCloseCliModal={() => setEditingCli(null)}
        onSubmitCliConfig={() => void submitCliConfig()}
        onProbeEditingCli={() => {
          if (editingCli) void props.onProbeCli(editingCli, cliCmdDraft);
        }}
      />
    </>
  );
}
