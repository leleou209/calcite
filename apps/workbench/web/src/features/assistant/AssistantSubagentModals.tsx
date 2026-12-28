/**
 * 右侧栏「智能体」配套弹窗表单集合（3 个独立弹窗）：
 * 1. 前台主助手提示词编辑弹窗
 * 2. 新建 / 编辑子智能体弹窗（名称、模型、工具档位、提示词、主题色）
 * 3. 外置 CLI（Claude / Pi / Codex）路径与附加系统提示词配置弹窗
 */
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import { UiIcon } from "../../components/icons.tsx";
import type {
  AssistantSubagentAccent,
  AssistantSubagentToolProfile,
  AssistantSubagentView,
  ExternalCliEntryView,
  MainAssistantPromptView,
} from "./assistant-agents-api.ts";
import { AssistantFormModal } from "./AssistantFormModal.tsx";
import { estimateTextTokens } from "./hud-helpers.ts";

const ACCENT_OPTIONS: readonly AssistantSubagentAccent[] = ["amber", "blue", "teal", "violet", "rose"];

export interface AssistantSubagentModalsProps {
  L: (zh: string, en: string) => string;
  busyKey: string | null;
  modelSelectOptions: ReadonlyArray<{ value: string; label: string }>;
  // 1. 主助手弹窗
  mainPrompt: MainAssistantPromptView | null;
  mainModalOpen: boolean;
  mainDraft: string;
  onChangeMainDraft: (v: string) => void;
  onCloseMainModal: () => void;
  onSubmitMainPrompt: () => void;
  onResetMainPrompt: () => void;
  // 2. 子智能体弹窗
  agentModalOpen: boolean;
  editingAgent: AssistantSubagentView | null;
  editingId: string | undefined;
  draftName: string;
  onChangeDraftName: (v: string) => void;
  draftDesc: string;
  onChangeDraftDesc: (v: string) => void;
  draftPrompt: string;
  onChangeDraftPrompt: (v: string) => void;
  draftProfile: AssistantSubagentToolProfile;
  onChangeDraftProfile: (v: AssistantSubagentToolProfile) => void;
  draftModelVal: string;
  onChangeDraftModelVal: (v: string) => void;
  draftAccent: AssistantSubagentAccent;
  onChangeDraftAccent: (v: AssistantSubagentAccent) => void;
  draftAllowFg: boolean;
  onChangeDraftAllowFg: (v: boolean) => void;
  onCloseAgentModal: () => void;
  onSubmitAgentDraft: () => void;
  onResetCurrentBuiltin: () => void;
  // 3. 外置 CLI 弹窗
  editingCli: ExternalCliEntryView | null;
  cliCmdDraft: string;
  onChangeCliCmdDraft: (v: string) => void;
  cliPromptDraft: string;
  onChangeCliPromptDraft: (v: string) => void;
  onCloseCliModal: () => void;
  onSubmitCliConfig: () => void;
  onProbeEditingCli: () => void;
}

export function AssistantSubagentModals(props: AssistantSubagentModalsProps) {
  const { L, busyKey, mainPrompt, editingAgent, editingId, editingCli } = props;
  const isEditingBuiltin = Boolean(editingAgent?.builtin);

  return (
    <>
      {/* 弹窗 1：编辑前台主助手提示词 */}
      <AssistantFormModal
        open={props.mainModalOpen}
        title={L("编辑前台主助手提示词", "Edit Foreground Assistant Prompt")}
        subtitle={L("定义主 AI 助手本体的人格、沟通风格与子智能体委派原则", "Configure the main foreground AI Assistant persona and delegation rules")}
        badge={mainPrompt?.customized ? L("已自定义", "Customized") : L("内置默认", "Built-in Default")}
        badgeAccent={Boolean(mainPrompt?.customized)}
        icon="sparkles"
        size="lg"
        testId="main-assistant-prompt-modal"
        closeLabel={L("关闭", "Close")}
        onClose={props.onCloseMainModal}
        onSubmit={props.onSubmitMainPrompt}
        footerLeft={
          <button
            type="button"
            className="btn small ghost"
            data-testid="main-assistant-reset-prompt-btn"
            disabled={busyKey === "save-main-prompt" || !mainPrompt?.customized}
            onClick={props.onResetMainPrompt}
          >
            <UiIcon name="rotate-ccw" size={12} />
            <span>{L("恢复默认", "Reset Default")}</span>
          </button>
        }
        footerRight={
          <>
            <button type="button" className="btn small ghost" onClick={props.onCloseMainModal}>
              {L("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="btn small primary"
              data-testid="main-assistant-save-prompt-btn"
              disabled={busyKey === "save-main-prompt"}
              onClick={props.onSubmitMainPrompt}
            >
              {L("保存提示词", "Save Prompt")}
            </button>
          </>
        }
      >
        <textarea
          className="input mono afm-textarea"
          rows={11}
          data-testid="main-assistant-prompt-textarea"
          value={props.mainDraft}
          onChange={(e) => props.onChangeMainDraft(e.target.value)}
          placeholder={L("输入前台主 AI 助手的人格、沟通风格与协作规则…", "Define main AI Assistant persona, tone, and collaboration rules…")}
        />
        <div className="afm-meta-bar mono">
          <span>
            {props.mainDraft.length} {L("字", "ch")} · ~{estimateTextTokens(props.mainDraft)} tok
          </span>
          <span>{L("Ctrl+Enter 快速保存", "Ctrl+Enter to save")}</span>
        </div>
      </AssistantFormModal>

      {/* 弹窗 2：新建 / 编辑子智能体 */}
      <AssistantFormModal
        open={props.agentModalOpen}
        title={
          isEditingBuiltin
            ? L(`编辑内置子智能体 · ${editingAgent?.name}`, `Edit Built-in · ${editingAgent?.name}`)
            : editingId
              ? L("编辑自定义子智能体", "Edit Custom Subagent")
              : L("新建自定义子智能体", "New Custom Subagent")
        }
        subtitle={
          isEditingBuiltin
            ? L("可随时改写内置角色的系统提示词、简介与绑定模型，并支持一键恢复默认", "Customize built-in role prompt, description, and model; reset anytime")
            : L("预制专属分工角色，供前台主助手在任务中自动委派或组建蜂群调用", "Create a specialized subagent available for delegation and swarm teams")
        }
        icon="robot"
        size="lg"
        testId="subagent-editor-modal"
        closeLabel={L("关闭", "Close")}
        onClose={props.onCloseAgentModal}
        onSubmit={props.onSubmitAgentDraft}
        footerLeft={
          isEditingBuiltin ? (
            <button
              type="button"
              className="btn small ghost"
              data-testid="subagent-reset-builtin-btn"
              disabled={busyKey === `reset:${editingAgent?.id}` || !editingAgent?.customized}
              onClick={props.onResetCurrentBuiltin}
            >
              <UiIcon name="rotate-ccw" size={12} />
              <span>{L("恢复默认提示词", "Reset Default")}</span>
            </button>
          ) : (
            <div className="subagent-accent-dots">
              {ACCENT_OPTIONS.map((acc) => (
                <button
                  key={acc}
                  type="button"
                  className={`subagent-accent-dot accent-${acc} ${props.draftAccent === acc ? "is-selected" : ""}`}
                  aria-label={acc}
                  onClick={() => props.onChangeDraftAccent(acc)}
                />
              ))}
            </div>
          )
        }
        footerRight={
          <>
            <button type="button" className="btn small ghost" onClick={props.onCloseAgentModal}>
              {L("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="btn small primary"
              data-testid="subagent-save-btn"
              disabled={busyKey === "save-editor"}
              onClick={props.onSubmitAgentDraft}
            >
              {L("保存配置", "Save")}
            </button>
          </>
        }
      >
        <div className="subagent-editor-row2">
          {!isEditingBuiltin && (
            <label className="field compact">
              <span>{L("名称", "Name")}</span>
              <input
                className="input"
                data-testid="subagent-draft-name"
                value={props.draftName}
                onChange={(e) => props.onChangeDraftName(e.target.value)}
                placeholder={L("例如：builder / doc-reviewer", "e.g. builder / doc-reviewer")}
              />
            </label>
          )}
          <label className="field compact">
            <span>{L("绑定模型", "Model")}</span>
            <CalciteSelect
              testId="subagent-draft-model"
              ariaLabel={L("绑定模型", "Model")}
              compact
              value={props.draftModelVal}
              options={[...props.modelSelectOptions]}
              onValueChange={props.onChangeDraftModelVal}
            />
          </label>
          {!isEditingBuiltin && (
            <label className="field compact">
              <span>{L("工具权限档位", "Tool Profile")}</span>
              <CalciteSelect
                testId="subagent-draft-profile"
                ariaLabel={L("工具权限档位", "Tool Profile")}
                compact
                value={props.draftProfile}
                options={[
                  { value: "readonly", label: L("只读探索（4 工具）", "Read-only Explore (4 tools)") },
                  { value: "builder", label: L("Builder 读写构建（全部工具）", "Builder Read/Write (All tools)") },
                  { value: "all", label: L("通用全能（全部工具）", "General Purpose (All tools)") },
                ]}
                onValueChange={(v) => props.onChangeDraftProfile(v as AssistantSubagentToolProfile)}
              />
            </label>
          )}
          <label className="field compact">
            <span>{L("职责简介", "Description")}</span>
            <input
              className="input"
              data-testid="subagent-draft-desc"
              value={props.draftDesc}
              onChange={(e) => props.onChangeDraftDesc(e.target.value)}
              placeholder={L("一句话说明适用场景", "One-line summary")}
            />
          </label>
        </div>

        {!isEditingBuiltin && props.draftProfile === "readonly" && (
          <label className="subagent-inline-check">
            <input
              type="checkbox"
              checked={props.draftAllowFg}
              onChange={(e) => props.onChangeDraftAllowFg(e.target.checked)}
            />
            <span>{L("允许在前台主助手下拉列表中直接切换为该只读角色", "Allow switching to this read-only role in foreground picker")}</span>
          </label>
        )}

        <label className="field compact">
          <span className="prompt-field-head">
            <span>{L("系统提示词（System Prompt）", "System Prompt")}</span>
            <span className="mono subtle">
              {props.draftPrompt.length} {L("字", "ch")} · ~{estimateTextTokens(props.draftPrompt)} tok
            </span>
          </span>
          <textarea
            className="input mono afm-textarea"
            rows={10}
            data-testid="subagent-draft-prompt"
            value={props.draftPrompt}
            onChange={(e) => props.onChangeDraftPrompt(e.target.value)}
            placeholder={L("定义该子智能体的角色人格、分工边界、编码风格与输出格式…", "Define persona, responsibilities, constraints, and output format…")}
          />
        </label>
      </AssistantFormModal>

      {/* 弹窗 3：配置外置 CLI（可执行路径 + 附加提示词） */}
      <AssistantFormModal
        open={Boolean(editingCli)}
        title={editingCli ? L(`配置外置 CLI · ${editingCli.name}`, `Configure ${editingCli.name}`) : ""}
        subtitle={L("统一设置本机可执行路径及每次调用自动附带的系统提示词（图流与助手共用）", "Configure binary path and persistent system prompt prefix (shared by graph & assistant)")}
        badge={editingCli?.available ? L("已就绪", "Ready") : L("未检测到", "Missing")}
        badgeAccent={Boolean(editingCli?.available)}
        icon="terminal"
        size="md"
        testId="external-cli-config-modal"
        closeLabel={L("关闭", "Close")}
        onClose={props.onCloseCliModal}
        onSubmit={props.onSubmitCliConfig}
        footerLeft={
          editingCli ? (
            <button
              type="button"
              className="btn small ghost"
              disabled={busyKey === `cli-cfg:${editingCli.runtimeId}` || !props.cliPromptDraft.trim()}
              onClick={() => props.onChangeCliPromptDraft("")}
            >
              {L("清空提示词", "Clear Prompt")}
            </button>
          ) : undefined
        }
        footerRight={
          editingCli ? (
            <>
              <button type="button" className="btn small ghost" onClick={props.onCloseCliModal}>
                {L("取消", "Cancel")}
              </button>
              <button
                type="button"
                className="btn small primary"
                data-testid={`external-cli-prompt-save-${editingCli.runtimeId}`}
                disabled={busyKey === `cli-cfg:${editingCli.runtimeId}`}
                onClick={props.onSubmitCliConfig}
              >
                {L("保存配置", "Save Config")}
              </button>
            </>
          ) : undefined
        }
      >
        {editingCli && (
          <>
            <label className="field compact">
              <span>{L("可执行命令或绝对路径", "Executable Command / Path")}</span>
              <div className="subagent-cli-path-row">
                <input
                  className="input mono"
                  data-testid={`external-cli-path-${editingCli.runtimeId}`}
                  value={props.cliCmdDraft}
                  onChange={(e) => props.onChangeCliCmdDraft(e.target.value)}
                  placeholder={editingCli.command}
                />
                <button
                  type="button"
                  className="btn tiny ghost"
                  disabled={busyKey === `probe:${editingCli.runtimeId}`}
                  onClick={props.onProbeEditingCli}
                >
                  {L("探针检测", "Probe")}
                </button>
              </div>
            </label>
            {!editingCli.available && editingCli.installCommand && (
              <div className="subagent-cli-install-hint mono">
                <span>{L("本机安装命令：", "Install: ")}</span>
                <code>{editingCli.installCommand}</code>
              </div>
            )}

            <div className="afm-divider-title">
              <span>{L("附加系统提示词（可选前缀）", "Persistent System Prompt Prefix")}</span>
              <span className="mono subtle">
                {props.cliPromptDraft.length} {L("字", "ch")} · ~{estimateTextTokens(props.cliPromptDraft)} tok
              </span>
            </div>
            <textarea
              className="input mono afm-textarea is-compact"
              rows={7}
              data-testid={`external-cli-prompt-textarea-${editingCli.runtimeId}`}
              value={props.cliPromptDraft}
              onChange={(e) => props.onChangeCliPromptDraft(e.target.value)}
              placeholder={L(
                `为 ${editingCli.name} 配置每次调用自动附带的系统提示词或项目约束…`,
                `System instructions prepended to every ${editingCli.name} invocation…`,
              )}
            />
          </>
        )}
      </AssistantFormModal>
    </>
  );
}
