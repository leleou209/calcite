/**
 * Trae 风格前台主 Agent 切换弹出层（置于 AI 助手输入栏）。
 *
 * 严格区分两类：
 * 1. 原生前台助手（始终仅读项目文件：默认 AI 助手 + 允许前台的只读人格角色）；
 * 2. 外置 CLI 借用引擎（Claude Code / Pi CLI / Codex CLI，带本机就绪探针状态灯）。
 */
import { UiIcon } from "../../components/icons.tsx";
import {
  resolveForegroundAgentDisplay,
  type AssistantSubagentView,
  type ExternalCliEntryView,
} from "./assistant-agents-api.ts";

export { resolveForegroundAgentDisplay };

export interface AssistantForegroundAgentPickerProps {
  L: (zh: string, en: string) => string;
  foregroundAgentId: string;
  assistantAgents: readonly AssistantSubagentView[];
  externalClis: readonly ExternalCliEntryView[];
  switching?: boolean;
  onSelect: (agentId: string) => void;
  onOpenStudio: () => void;
  onClose: () => void;
}

export function AssistantForegroundAgentPicker(props: AssistantForegroundAgentPickerProps) {
  const { L, foregroundAgentId, assistantAgents, externalClis, switching } = props;
  const foregroundRoles = assistantAgents.filter(
    (a) => a.enabled && a.toolProfile === "readonly" && a.allowForeground !== false,
  );

  return (
    <div
      className="assistant-composer-popover fg-agent-popover"
      data-testid="assistant-foreground-agent-popover"
      role="dialog"
      aria-label={L("切换前台主 Agent", "Switch Foreground Agent")}
    >
      <div className="fg-agent-popover-head">
        <span>{L("切换前台主 Agent", "Switch Foreground Agent")}</span>
        <button
          type="button"
          className="icon-btn lite"
          aria-label={L("关闭", "Close")}
          onClick={props.onClose}
        >
          <UiIcon name="close" size={11} />
        </button>
      </div>

      <div className="fg-agent-group">
        <div className="fg-agent-group-label">
          {L("原生助手 · 前台仅读项目文件", "Native Assistant · Read-only Foreground")}
        </div>
        <button
          type="button"
          className={`fg-agent-option ${!foregroundAgentId || foregroundAgentId === "builtin:assistant" ? "is-active" : ""}`}
          data-testid="fg-agent-opt-default"
          disabled={switching}
          onClick={() => {
            props.onSelect("builtin:assistant");
            props.onClose();
          }}
        >
          <span className="fg-agent-opt-icon is-default"><UiIcon name="sparkles" size={12} /></span>
          <span className="fg-agent-opt-copy">
            <strong>{L("AI 助手（默认总协调）", "AI Assistant (Coordinator)")}</strong>
            <small>{L("只读查文档/代码 · 改图提案 · 委派子智能体与蜂群", "Read-only workspace · Graph proposals · Spawn subagents")}</small>
          </span>
          {(!foregroundAgentId || foregroundAgentId === "builtin:assistant") && <UiIcon name="check" size={12} />}
        </button>

        {foregroundRoles.map((role) => {
          const active = foregroundAgentId === role.id;
          return (
            <button
              key={role.id}
              type="button"
              className={`fg-agent-option ${active ? "is-active" : ""}`}
              data-testid={`fg-agent-opt-${role.id}`}
              disabled={switching}
              onClick={() => {
                props.onSelect(role.id);
                props.onClose();
              }}
            >
              <span className={`fg-agent-opt-icon accent-${role.accent ?? "teal"}`}><UiIcon name="robot" size={12} /></span>
              <span className="fg-agent-opt-copy">
                <strong>{role.name}</strong>
                <small>{role.description || L("只读分析角色视角", "Read-only foreground persona")}</small>
              </span>
              {active && <UiIcon name="check" size={12} />}
            </button>
          );
        })}
      </div>

      <div className="fg-agent-group">
        <div className="fg-agent-group-label">
          {L("外置 CLI 借用引擎 · 哪里用填哪里", "External CLI Engines · Dual Use")}
        </div>
        {externalClis.length === 0 ? (
          <div className="fg-agent-empty">{L("尚未扫描到外置 CLI 引擎", "No external CLI engines discovered")}</div>
        ) : (
          externalClis.map((cli) => {
            const active = foregroundAgentId === cli.id;
            const ready = cli.available && cli.trusted;
            return (
              <button
                key={cli.id}
                type="button"
                className={`fg-agent-option ${active ? "is-active" : ""} ${!ready ? "is-unavailable" : ""}`}
                data-testid={`fg-agent-opt-${cli.id}`}
                disabled={switching || !ready}
                onClick={() => {
                  props.onSelect(cli.id);
                  props.onClose();
                }}
              >
                <span className="fg-agent-opt-icon is-cli"><UiIcon name="terminal" size={12} /></span>
                <span className="fg-agent-opt-copy">
                  <span className="fg-agent-opt-title-row">
                    <strong>{cli.name}</strong>
                    <span className={`fg-cli-dot ${ready ? "is-ready" : "is-missing"}`} />
                    <span className="mono fg-cli-ver">
                      {ready ? (cli.version || L("已就绪", "Ready")) : L("未检测到 CLI", "Not Detected")}
                    </span>
                  </span>
                  <small>{L("借调本机 CLI 承接本轮任务并自动带入上下文摘要", "Delegates turn to local CLI with context summary handoff")}</small>
                </span>
                {active && <UiIcon name="check" size={12} />}
              </button>
            );
          })
        )}
      </div>

      <div className="fg-agent-popover-foot">
        <button
          type="button"
          className="fg-agent-manage-btn"
          data-testid="fg-agent-open-studio-btn"
          onClick={() => {
            props.onClose();
            props.onOpenStudio();
          }}
        >
          <UiIcon name="sliders" size={12} />
          <span>{L("编辑提示词、子智能体与上下文 →", "Edit Prompts, Subagents & Context →")}</span>
        </button>
      </div>
    </div>
  );
}
