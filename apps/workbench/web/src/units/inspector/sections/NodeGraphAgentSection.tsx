/**
 * Wave 30 —— LangGraph 级图 Agent 节点配置区（ToolNode 执行器 / 单步推理 stepMode / messages 状态绑定 / 节点级中断）。
 *
 * 零原生下拉选择控件、零硬编码 hex 色值，全部通过 `CalciteSelect` 与 CSS 变量渲染。
 */
import { useEffect, useState } from "react";
import type {
  AgentStepMode,
  NodeInterruptConfig,
  NodeStateBindingConfig,
  ToolNodeConfig,
} from "../../../types.ts";
import { CalciteSelect } from "../../../components/CalciteUi.tsx";
import { UiIcon } from "../../../components/icons.tsx";
import { pickLocale, type LocaleId } from "../../../lib/i18n.ts";

const TOOL_NODE_PRESET_TOOLS = ["read", "write", "edit", "ls", "grep", "find"] as const;

export interface NodeGraphAgentSectionProps {
  locale: LocaleId;
  primitive: string;
  stepMode?: AgentStepMode;
  stateBinding?: NodeStateBindingConfig;
  interrupt?: NodeInterruptConfig;
  toolNode?: ToolNodeConfig;
  blackboardKeys?: readonly string[];
  onOpenBlackboard?: () => void;
  onChangeStepMode: (next: AgentStepMode) => void;
  onChangeStateBinding: (next: NodeStateBindingConfig | undefined) => void;
  onChangeInterrupt: (next: NodeInterruptConfig | undefined) => void;
  onChangeToolNode: (next: ToolNodeConfig) => void;
}

export function NodeGraphAgentSection(props: NodeGraphAgentSectionProps) {
  const { locale, primitive, stepMode, stateBinding, interrupt, toolNode } = props;
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const isToolNode = toolNode?.enabled === true;
  const showStepMode = primitive === "worker";
  const showInterrupt = primitive === "worker" || primitive === "script" || primitive === "subgraph";
  const hasActiveAgentConfig =
    stepMode === "single_turn" ||
    Boolean(interrupt?.before) ||
    Boolean(interrupt?.after) ||
    Boolean(stateBinding?.messagesKey);
  const [controlsOpen, setControlsOpen] = useState(hasActiveAgentConfig);
  useEffect(() => {
    if (hasActiveAgentConfig) setControlsOpen(true);
  }, [hasActiveAgentConfig]);

  if (!isToolNode && !showStepMode && !showInterrupt) return null;

  const activeTools = toolNode?.tools ?? [...TOOL_NODE_PRESET_TOOLS];

  return (
    <div style={{ display: "grid", gap: 8 }}>
      {isToolNode && toolNode && (
        <div
          className="field schema-field"
          data-testid="inspector-tool-node-editor"
          style={{
            display: "grid",
            gap: 8,
            padding: "9px 10px",
            borderRadius: 10,
            border: "1px solid color-mix(in srgb, var(--accent-solid) 35%, var(--border))",
            background: "color-mix(in srgb, var(--accent-solid) 7%, var(--surface-2))",
          }}
        >
          <span className="field-label" style={{ margin: 0 }}>
            {L("工具执行节点（ToolNode · 0-LLM）", "Tool Executor (ToolNode · 0-LLM)")}
          </span>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {TOOL_NODE_PRESET_TOOLS.map((toolName) => {
              const checked = activeTools.includes(toolName);
              return (
                <label key={toolName} className="check-row" style={{ fontSize: 11.5 }}>
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(event) => {
                      const next = event.target.checked
                        ? [...new Set([...activeTools, toolName])]
                        : activeTools.filter((item) => item !== toolName);
                      props.onChangeToolNode({ ...toolNode, tools: next });
                    }}
                  />
                  <span className="mono">{toolName}</span>
                </label>
              );
            })}
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            <div style={{ display: "grid", gap: 4 }}>
              <span className="field-label">{L("并发上限", "Max Concurrency")}</span>
              <input
                type="number"
                min={1}
                max={16}
                value={toolNode.maxConcurrency ?? 4}
                onChange={(e) =>
                  props.onChangeToolNode({
                    ...toolNode,
                    maxConcurrency: Math.max(1, Math.min(16, Number(e.target.value) || 4)),
                  })
                }
              />
            </div>
            <div style={{ display: "grid", gap: 4 }}>
              <span className="field-label">{L("messages 黑板槽", "Messages Slot Key")}</span>
              <input
                type="text"
                className="mono"
                placeholder="messages"
                value={toolNode.messagesKey ?? ""}
                onChange={(e) =>
                  props.onChangeToolNode({
                    ...toolNode,
                    messagesKey: e.target.value.trim() || undefined,
                  })
                }
              />
            </div>
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
            <label className="check-row" style={{ fontSize: 11.5 }}>
              <input
                type="checkbox"
                checked={toolNode.parallel !== false}
                onChange={(e) => props.onChangeToolNode({ ...toolNode, parallel: e.target.checked })}
              />
              {L("并行执行多个工具调用", "Run parallel tool calls")}
            </label>
            <label className="check-row" style={{ fontSize: 11.5 }}>
              <input
                type="checkbox"
                checked={toolNode.autoReturn !== false}
                onChange={(e) => props.onChangeToolNode({ ...toolNode, autoReturn: e.target.checked })}
              />
              {L("执行后自动沿 return 边回流", "Auto-return to LLM")}
            </label>
            <label className="check-row" style={{ fontSize: 11.5 }}>
              <input
                type="checkbox"
                checked={toolNode.continueOnError !== false}
                onChange={(e) => props.onChangeToolNode({ ...toolNode, continueOnError: e.target.checked })}
              />
              {L("单工具报错回传模型继续决策", "Return tool errors to LLM")}
            </label>
          </div>
        </div>
      )}

      {(showStepMode || showInterrupt) && (
        <details
          className="field schema-field"
          data-testid="inspector-graph-agent-controls"
          open={controlsOpen}
          onToggle={(ev) => setControlsOpen(ev.currentTarget.open)}
          style={{
            display: "block",
            padding: "8px 10px",
            borderRadius: 10,
            border: "1px solid var(--border)",
            background: "var(--surface-2)",
          }}
        >
          <summary style={{ cursor: "pointer", fontSize: 11.5, fontWeight: 600, color: "var(--text-1)" }}>
            {L("图 Agent 步态、状态绑定与断点中断", "Graph Agent Step, State & Interrupts")}
          </summary>
          {controlsOpen && (
          <div style={{ display: "grid", gap: 8, marginTop: 8 }}>
            {showStepMode && (
              <div style={{ display: "grid", gap: 4 }}>
                <span className="field-label">{L("推理步态（Step Mode）", "Agent Step Mode")}</span>
                <CalciteSelect
                  value={stepMode ?? "autonomous"}
                  ariaLabel={L("推理步态", "Agent Step Mode")}
                  compact
                  options={[
                    { value: "autonomous", label: L("自主循环（内置完整工具链）", "Autonomous (Full Loop)") },
                    { value: "single_turn", label: L("单步推理（输出 tool_calls / final）", "Single Turn (Emit tool_calls / final)") },
                  ]}
                  onValueChange={(val) => props.onChangeStepMode(val as AgentStepMode)}
                />
              </div>
            )}

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              <div style={{ display: "grid", gap: 4 }}>
                <span className="field-label">{L("绑定 messages 状态槽", "Messages State Key")}</span>
                <input
                  type="text"
                  className="mono"
                  placeholder={L("如 messages", "e.g. messages")}
                  value={stateBinding?.messagesKey ?? ""}
                  onChange={(e) => {
                    const key = e.target.value.trim();
                    props.onChangeStateBinding(
                      key || stateBinding?.writeKey
                        ? { ...stateBinding, messagesKey: key || undefined }
                        : undefined,
                    );
                  }}
                />
              </div>
              <div style={{ display: "grid", gap: 4 }}>
                <span className="field-label">{L("主输出归并写入槽", "Write Output to Slot")}</span>
                <input
                  type="text"
                  className="mono"
                  placeholder={L("可选黑板键", "Optional slot key")}
                  value={stateBinding?.writeKey ?? ""}
                  onChange={(e) => {
                    const key = e.target.value.trim();
                    props.onChangeStateBinding(
                      key || stateBinding?.messagesKey
                        ? { ...stateBinding, writeKey: key || undefined }
                        : undefined,
                    );
                  }}
                />
              </div>
            </div>

            {((props.blackboardKeys && props.blackboardKeys.length > 0) || props.onOpenBlackboard) && (
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 5 }}>
                {(props.blackboardKeys ?? []).map((bbKey) => (
                  <button
                    key={bbKey}
                    type="button"
                    className={`ux2-chip-btn mono${stateBinding?.messagesKey === bbKey ? " is-active" : ""}`}
                    data-testid={`graph-agent-bb-chip-${bbKey}`}
                    onClick={() => props.onChangeStateBinding({ ...stateBinding, messagesKey: bbKey })}
                  >
                    ${bbKey}
                  </button>
                ))}
                {props.onOpenBlackboard && (
                  <button
                    type="button"
                    className="link"
                    data-testid="graph-agent-open-bb-btn"
                    onClick={props.onOpenBlackboard}
                  >
                    <UiIcon name="database" size={10} /> {L("管理状态槽", "Manage Slots")}
                  </button>
                )}
              </div>
            )}

            {showInterrupt && (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
                <label className="check-row" style={{ fontSize: 11.5 }}>
                  <input
                    type="checkbox"
                    data-testid="inspector-interrupt-before"
                    checked={interrupt?.before === true}
                    onChange={(e) =>
                      props.onChangeInterrupt(
                        e.target.checked || interrupt?.after
                          ? { ...interrupt, before: e.target.checked, allowEditPayload: interrupt?.allowEditPayload !== false }
                          : undefined,
                      )
                    }
                  />
                  {L("执行前人工中断审批（interrupt_before）", "Interrupt Before Execution")}
                </label>
                <label className="check-row" style={{ fontSize: 11.5 }}>
                  <input
                    type="checkbox"
                    data-testid="inspector-interrupt-after"
                    checked={interrupt?.after === true}
                    onChange={(e) =>
                      props.onChangeInterrupt(
                        e.target.checked || interrupt?.before
                          ? { ...interrupt, after: e.target.checked, allowEditPayload: interrupt?.allowEditPayload !== false }
                          : undefined,
                      )
                    }
                  />
                  {L("执行后人工中断审阅（interrupt_after）", "Interrupt After Execution")}
                </label>
              </div>
            )}
          </div>
          )}
        </details>
      )}
    </div>
  );
}
