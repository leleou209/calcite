/**
 * Wave E · 文件回滚点面板（AssistantCheckpointBar）与自定义斜杠技能弹窗（AssistantCustomSlashModal）。
 *
 * 严格遵循 AG-13a：本组件调用 `useConfirmDialog()` 后直接在自身 JSX 中挂载 `{confirmDialog.dialog}`。
 */
import { useEffect, useState } from "react";
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import { UiIcon } from "../../components/icons.tsx";
import { useConfirmDialog } from "../../components/ConfirmAction.tsx";
import { AssistantFormModal } from "./AssistantFormModal.tsx";
import type { FileCheckpointView, SlashCommandView } from "./assistant-agents-api.ts";

/** 按与后端 `saveCustomSlashCommand` 一致的 YAML frontmatter 格式拼装自定义技能 `.md` 源码预览。 */
export function formatCustomSlashMarkdown(cmd: SlashCommandView): string {
  const fmLines = ["---"];
  if (cmd.description?.trim()) fmLines.push(`description: ${cmd.description.trim()}`);
  if (cmd.descriptionZh?.trim()) fmLines.push(`descriptionZh: ${cmd.descriptionZh.trim()}`);
  if (cmd.argumentHint?.trim()) fmLines.push(`argumentHint: ${cmd.argumentHint.trim()}`);
  if (cmd.mode === "goal" || cmd.mode === "plan") fmLines.push(`mode: ${cmd.mode}`);
  if (cmd.maxRounds && cmd.maxRounds >= 1) fmLines.push(`maxRounds: ${cmd.maxRounds}`);
  fmLines.push("---", "", (cmd.template ?? "").trim(), "");
  return fmLines.join("\n");
}

export interface AssistantCheckpointBarProps {
  checkpoints: readonly FileCheckpointView[];
  busyId: string | null;
  L: (zh: string, en: string) => string;
  onClose: () => void;
  onRefresh: () => void;
  onOpenDiff?: (relPath: string) => void;
  onRevert: (checkpointId: string) => Promise<void>;
}

export function AssistantCheckpointBar(props: AssistantCheckpointBarProps) {
  const { checkpoints, busyId, L } = props;
  const confirmDialog = useConfirmDialog();

  const requestRevert = (ckpt: FileCheckpointView): void => {
    confirmDialog.ask({
      title: L("确认一键撤回文件改动", "Revert Checkpoint Edits"),
      message: L(
        `将恢复「${ckpt.agentName}」本次修改的 ${ckpt.files.length} 个文件至修改前快照（新建文件将被移除）：`,
        `Restore ${ckpt.files.length} file(s) modified by "${ckpt.agentName}" to their pre-run snapshot:`,
      ),
      detail: ckpt.files.slice(0, 6).join("\n"),
      confirmLabel: L("确认撤回", "Revert Files"),
      cancelLabel: L("取消", "Cancel"),
      tone: "danger",
      onConfirm: () => props.onRevert(ckpt.checkpointId),
    });
  };

  return (
    <section className="assistant-checkpoint-bar" data-testid="assistant-checkpoint-bar">
      <div className="assistant-checkpoint-head">
        <span className="assistant-checkpoint-title">
          <UiIcon name="refresh" size={12} />
          <strong>{L("文件改动回滚点 (Checkpoints)", "File Edit Checkpoints")}</strong>
          <span className="mono subtle">{checkpoints.length}</span>
        </span>
        <div className="assistant-checkpoint-tools">
          <button type="button" className="icon-btn lite" onClick={props.onRefresh} title={L("刷新快照", "Refresh")}>
            <UiIcon name="refresh" size={11} />
          </button>
          <button type="button" className="icon-btn lite" onClick={props.onClose} aria-label={L("关闭回滚点", "Close")}>
            <UiIcon name="close" size={11} />
          </button>
        </div>
      </div>

      {checkpoints.length === 0 ? (
        <div className="assistant-checkpoint-empty">
          {L("暂无子智能体改盘记录；当 Builder 修改工作区文件时会自动生成安全回滚点。", "No checkpoints yet. Created automatically before subagents write files.")}
        </div>
      ) : (
        <div className="assistant-checkpoint-list">
          {checkpoints.slice(0, 8).map((ckpt) => (
            <div key={ckpt.checkpointId} className={`assistant-checkpoint-row ${ckpt.revertedAt ? "is-reverted" : ""}`} data-testid={`checkpoint-row-${ckpt.checkpointId}`}>
              <div className="assistant-checkpoint-main">
                <div className="assistant-checkpoint-meta">
                  <strong>{ckpt.agentName}</strong>
                  <span className="mono subtle">{ckpt.files.length} {L("个文件", "files")}</span>
                  {ckpt.revertedAt && <span className="assistant-slash-tag">{L("已撤回", "Reverted")}</span>}
                </div>
                <div className="assistant-checkpoint-task" title={ckpt.task}>{ckpt.task}</div>
                <div className="assistant-checkpoint-files">
                  {ckpt.files.slice(0, 4).map((f) => (
                    <button
                      key={f}
                      type="button"
                      className="subagent-file-chip mono"
                      onClick={() => props.onOpenDiff?.(f)}
                    >
                      {f.split("/").pop() || f}
                    </button>
                  ))}
                  {ckpt.files.length > 4 && <span className="mono subtle">+{ckpt.files.length - 4}</span>}
                </div>
              </div>
              <button
                type="button"
                className="btn tiny danger"
                data-testid={`checkpoint-revert-btn-${ckpt.checkpointId}`}
                disabled={Boolean(ckpt.revertedAt) || busyId === ckpt.checkpointId}
                onClick={() => requestRevert(ckpt)}
              >
                {busyId === ckpt.checkpointId
                  ? L("撤回中…", "Reverting…")
                  : ckpt.revertedAt
                    ? L("已恢复", "Restored")
                    : L("撤回改动", "Revert")}
              </button>
            </div>
          ))}
        </div>
      )}
      {confirmDialog.dialog}
    </section>
  );
}

export interface AssistantCustomSlashModalProps {
  open: boolean;
  saving: boolean;
  deleting?: boolean;
  initialCommand?: SlashCommandView | null;
  initialTab?: "edit" | "source";
  L: (zh: string, en: string) => string;
  onClose: () => void;
  onSave: (payload: {
    name: string;
    scope: "workspace" | "user";
    descriptionZh: string;
    argumentHint?: string;
    mode: "prompt" | "goal" | "plan";
    maxRounds?: number;
    body: string;
    previous?: { name: string; scope: "workspace" | "user" };
  }) => Promise<void>;
  onDelete?: (cmd: SlashCommandView) => Promise<void>;
  onCopy?: (text: string, toast: string) => void;
}

export function AssistantCustomSlashModal(props: AssistantCustomSlashModalProps) {
  const { open, saving, deleting, initialCommand, initialTab = "edit", L } = props;
  const isEditing = Boolean(initialCommand && initialCommand.source !== "builtin");
  const deleteConfirm = useConfirmDialog();
  const [activeTab, setActiveTab] = useState<"edit" | "source">(initialTab);
  const [name, setName] = useState("");
  const [scope, setScope] = useState<"workspace" | "user">("workspace");
  const [mode, setMode] = useState<"prompt" | "goal" | "plan">("prompt");
  const [desc, setDesc] = useState("");
  const [argHint, setArgHint] = useState("");
  const [body, setBody] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    if (initialCommand && initialCommand.source !== "builtin") {
      setName(initialCommand.name);
      setScope(initialCommand.source === "user" ? "user" : "workspace");
      setMode(initialCommand.mode === "goal" || initialCommand.mode === "plan" ? initialCommand.mode : "prompt");
      setDesc(initialCommand.descriptionZh || initialCommand.description || "");
      setArgHint(initialCommand.argumentHint || "");
      setBody(initialCommand.template ?? "");
      setActiveTab(initialTab);
    } else {
      setName("");
      setScope("workspace");
      setMode("prompt");
      setDesc("");
      setArgHint("");
      setBody("");
      setActiveTab("edit");
    }
    setError(null);
  }, [open, initialCommand, initialTab]);

  const handleSubmit = async (): Promise<void> => {
    const cleanName = name.trim().replace(/^\/+/, "");
    if (!cleanName || !body.trim()) {
      setError(L("请填写命令名与技能提示词模板", "Please enter command name and prompt template"));
      return;
    }
    setError(null);
    try {
      await props.onSave({
        name: cleanName,
        scope,
        descriptionZh: desc.trim() || `自定义技能 /${cleanName}`,
        ...(argHint.trim() ? { argumentHint: argHint.trim() } : {}),
        mode,
        ...(mode === "goal" ? { maxRounds: initialCommand?.maxRounds ?? 4 } : {}),
        body: body.trim(),
        ...(initialCommand && initialCommand.source !== "builtin"
          ? { previous: { name: initialCommand.name, scope: initialCommand.source } }
          : {}),
      });
      props.onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const requestDelete = (): void => {
    if (!initialCommand || initialCommand.source === "builtin" || !props.onDelete) return;
    const target = initialCommand;
    deleteConfirm.ask({
      title: L("删除自定义斜杠技能", "Delete Custom Slash Skill"),
      message: L(
        `确定永久删除自定义技能 /${target.name} 吗？磁盘上对应的 .md 文件将被移除。`,
        `Permanently delete custom skill /${target.name}? Its .md file will be removed from disk.`,
      ),
      detail: target.filePath,
      confirmLabel: L("确认删除", "Delete Skill"),
      cancelLabel: L("取消", "Cancel"),
      tone: "danger",
      onConfirm: async () => {
        await props.onDelete?.(target);
        props.onClose();
      },
    });
  };

  const rawMarkdown = initialCommand ? formatCustomSlashMarkdown(initialCommand) : "";

  return (
    <>
      <AssistantFormModal
        open={open}
        title={
          isEditing && initialCommand
            ? activeTab === "source"
              ? L(`自定义技能源码 · /${initialCommand.name}`, `Skill Source · /${initialCommand.name}`)
              : L(`编辑自定义技能 · /${initialCommand.name}`, `Edit Custom Skill · /${initialCommand.name}`)
            : L("新建自定义 / 斜杠技能", "New Custom / Slash Skill")
        }
        subtitle={
          isEditing && initialCommand?.filePath
            ? initialCommand.filePath
            : L(
                "自动保存为 .calcite/commands/<名称>.md，可在聊天框与定时触发器中直接用 /名称 呼出",
                "Saved to .calcite/commands/<name>.md and usable in chat & triggers via /name",
              )
        }
        badge={
          isEditing && initialCommand
            ? initialCommand.source === "user"
              ? L("全局技能", "User")
              : L("项目技能", "Workspace")
            : undefined
        }
        badgeAccent={isEditing}
        icon={activeTab === "source" ? "file-text" : "sparkles"}
        size="md"
        testId="assistant-custom-slash-modal"
        onClose={props.onClose}
        onSubmit={activeTab === "edit" ? () => void handleSubmit() : undefined}
        footerLeft={
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            {isEditing && props.onDelete && (
              <button
                type="button"
                className="btn small danger"
                data-testid="custom-slash-delete-btn"
                disabled={Boolean(deleting) || saving}
                onClick={requestDelete}
              >
                <UiIcon name="trash" size={11} />
                <span>{deleting ? L("删除中…", "Deleting…") : L("删除技能", "Delete Skill")}</span>
              </button>
            )}
            {error && <span className="afm-error-text">{error}</span>}
          </div>
        }
        footerRight={
          activeTab === "source" ? (
            <>
              {props.onCopy && (
                <button
                  type="button"
                  className="btn small ghost"
                  data-testid="custom-slash-copy-source-btn"
                  onClick={() => props.onCopy?.(rawMarkdown, L("已复制 .md 源码", "Copied .md source"))}
                >
                  <UiIcon name="copy" size={12} />
                  <span>{L("复制源码", "Copy .md")}</span>
                </button>
              )}
              <button
                type="button"
                className="btn small primary"
                data-testid="custom-slash-switch-edit-btn"
                onClick={() => setActiveTab("edit")}
              >
                <UiIcon name="edit" size={12} />
                <span>{L("编辑此技能", "Edit Skill")}</span>
              </button>
            </>
          ) : (
            <>
              <button type="button" className="btn small" onClick={props.onClose}>
                {L("取消", "Cancel")}
              </button>
              <button
                type="button"
                className="btn small primary"
                data-testid="custom-slash-save-btn"
                disabled={saving || Boolean(deleting)}
                onClick={() => void handleSubmit()}
              >
                {saving ? L("保存中…", "Saving…") : isEditing ? L("更新技能", "Update Skill") : L("保存技能", "Save Skill")}
              </button>
            </>
          )
        }
      >
        {isEditing && initialCommand && (
          <div className="afm-quick-bar" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <button
                type="button"
                className={`btn tiny ${activeTab === "edit" ? "primary" : "ghost"}`}
                data-testid="custom-slash-tab-edit"
                onClick={() => setActiveTab("edit")}
              >
                <UiIcon name="edit" size={11} />
                <span>{L("编辑表单", "Edit Form")}</span>
              </button>
              <button
                type="button"
                className={`btn tiny ${activeTab === "source" ? "primary" : "ghost"}`}
                data-testid="custom-slash-tab-source"
                onClick={() => setActiveTab("source")}
              >
                <UiIcon name="file-text" size={11} />
                <span>{L(".md 源码", ".md Source")}</span>
              </button>
            </div>
            {initialCommand.filePath && props.onCopy && (
              <button
                type="button"
                className="btn tiny ghost"
                data-testid="custom-slash-copy-path-btn"
                onClick={() => props.onCopy?.(initialCommand.filePath!, L("已复制 .md 路径", "Copied .md path"))}
              >
                <UiIcon name="copy" size={11} />
                <span>{L("复制路径", "Copy Path")}</span>
              </button>
            )}
          </div>
        )}

        {activeTab === "source" && initialCommand ? (
          <pre className="afm-preview-pre mono" data-testid="custom-slash-source-preview">
            {rawMarkdown}
          </pre>
        ) : (
          <>
            <div className="afm-grid-2">
              <label className="afm-field">
                <span>{L("命令名（无需前导 /）", "Command Name (no leading /)")}</span>
                <input
                  type="text"
                  className="afm-input mono"
                  data-testid="custom-slash-name-input"
                  value={name}
                  onChange={(e) => { setName(e.target.value); if (error) setError(null); }}
                  placeholder="daily-audit"
                />
              </label>
              <label className="afm-field">
                <span>{L("存放范围", "Scope")}</span>
                <CalciteSelect
                  value={scope}
                  onValueChange={(v) => { setScope(v === "user" ? "user" : "workspace"); if (error) setError(null); }}
                  ariaLabel={L("存放范围", "Scope")}
                  compact
                  options={[
                    { value: "workspace", label: L("当前项目 (.calcite/commands)", "Workspace (.calcite/commands)") },
                    { value: "user", label: L("本机全局 (~/.calcite/commands)", "User Global (~/.calcite/commands)") },
                  ]}
                />
              </label>
            </div>

            <div className="afm-grid-2">
              <label className="afm-field">
                <span>{L("执行模式", "Execution Mode")}</span>
                <CalciteSelect
                  value={mode}
                  onValueChange={(v) => { setMode(v === "goal" || v === "plan" ? v : "prompt"); if (error) setError(null); }}
                  ariaLabel={L("执行模式", "Execution Mode")}
                  compact
                  options={[
                    { value: "prompt", label: L("标准技能指令", "Standard Prompt Skill") },
                    { value: "goal", label: L("长程自治目标 (/goal 闭环)", "Autonomous Goal Loop") },
                    { value: "plan", label: L("只读方案规划 (/plan)", "Read-Only Plan") },
                  ]}
                />
              </label>
              <label className="afm-field">
                <span>{L("参数占位提示（可选）", "Argument Hint (optional)")}</span>
                <input
                  type="text"
                  className="afm-input mono"
                  value={argHint}
                  onChange={(e) => { setArgHint(e.target.value); if (error) setError(null); }}
                  placeholder="<module>"
                />
              </label>
            </div>

            <label className="afm-field">
              <span>{L("简短说明", "Short Description")}</span>
              <input
                type="text"
                className="afm-input"
                data-testid="custom-slash-desc-input"
                value={desc}
                onChange={(e) => { setDesc(e.target.value); if (error) setError(null); }}
                placeholder={L("例如：自动巡检 Git 变更与测试状态并生成日报", "e.g. Inspect git diff & test status")}
              />
            </label>

            <label className="afm-field">
              <span>{L("技能提示词模板（支持 {{args}} 接收参数）", "Prompt Template (use {{args}} for input)")}</span>
              <textarea
                className="afm-textarea mono"
                data-testid="custom-slash-body-input"
                rows={6}
                value={body}
                onChange={(e) => { setBody(e.target.value); if (error) setError(null); }}
                placeholder={L("请对 {{args}} 执行代码审查并运行相关单测，最后给出修改建议。", "Inspect {{args}} and run tests...")}
              />
            </label>
          </>
        )}
      </AssistantFormModal>
      {deleteConfirm.dialog}
    </>
  );
}
