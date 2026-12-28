/**
 * Wave C (UX-5) · Lazy-Loaded Guided "Quick Author" Mode for Prefab Factory.
 * Lets users create/edit prefabs in 1 structured page (Identity, ws:/user: Scope,
 * Prompt/Tools, Ports, Exposed Controls, 1-click Save) and switch into full
 * Shape Studio only when geometry/visual sculpting is needed.
 *
 * Strictly zero native select controls, zero bare hex literals, full zh-CN/en-US.
 */
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import { UiIcon } from "../../components/icons.tsx";
import { pickLocale } from "../../lib/i18n.ts";
import type { ExposedControlDef } from "../../lib/prefab-factory-logic.ts";
import type { PrefabFactoryCtx } from "./usePrefabFactoryCanvas.tsx";

const QUICK_TOOL_CHIPS = ["read", "write", "edit", "bash", "grep", "find", "ls", "ask_human"] as const;

const QUICK_EXPOSED_PRESETS: ReadonlyArray<{
  key: string;
  bindPath: string;
  labelZh: string;
  labelEn: string;
  type: ExposedControlDef["type"];
}> = [
  { key: "model", bindPath: "model", labelZh: "模型", labelEn: "Model", type: "text" },
  { key: "temperature", bindPath: "temperature", labelZh: "采样温度", labelEn: "Temperature", type: "number" },
  { key: "sandbox", bindPath: "externalAgent.sandboxMode", labelZh: "沙箱模式", labelEn: "Sandbox Mode", type: "text" },
];

export type PrefabScopePrefix = "ws" | "user";

export function detectPrefabScope(prefabId: string): PrefabScopePrefix {
  return prefabId.startsWith("user:") ? "user" : "ws";
}

export function rewritePrefabIdScope(prefabId: string, scope: PrefabScopePrefix): string {
  const clean = prefabId.trim() || `${scope}:custom-node`;
  const colonIdx = clean.indexOf(":");
  const slug = (colonIdx >= 0 ? clean.slice(colonIdx + 1) : clean) || "custom-node";
  return `${scope}:${slug}`;
}

export interface QuickAuthorViewProps {
  ctx: PrefabFactoryCtx;
  onSwitchToShapeStudio: () => void;
}

export function QuickAuthorView({ ctx, onSwitchToShapeStudio }: QuickAuthorViewProps) {
  const {
    locale,
    draft,
    dirty,
    saving,
    isBuiltin,
    effectivePorts,
    exposedControls,
    mutateEditableDraft,
    updateDefaults,
    updateExposedControls,
    handleAddPort,
    handleUpdatePort,
    handleRemovePort,
    handleCreateVariant,
    handleSavePrefab,
    handlePlaceOnCanvas,
  } = ctx;

  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const currentScope = detectPrefabScope(draft.id);
  const activeTools = Array.isArray(draft.defaults.tools) ? draft.defaults.tools : [];
  const personaValue = typeof draft.defaults.persona === "string" ? draft.defaults.persona : "";

  const toggleTool = (tool: string) => {
    const next = activeTools.includes(tool)
      ? activeTools.filter((item) => item !== tool)
      : [...activeTools, tool];
    updateDefaults({ tools: next });
  };

  const toggleExposedPreset = (preset: (typeof QUICK_EXPOSED_PRESETS)[number]) => {
    const exists = exposedControls.some((c) => c.bindPath === preset.bindPath || c.key === preset.key);
    if (exists) {
      updateExposedControls((prev) => prev.filter((c) => c.bindPath !== preset.bindPath && c.key !== preset.key));
      return;
    }
    const nextCtrl: ExposedControlDef = {
      key: preset.key,
      label: L(preset.labelZh, preset.labelEn),
      type: preset.type,
      bindPath: preset.bindPath,
      showOnCard: true,
    };
    updateExposedControls((prev) => [...prev, nextCtrl]);
  };

  const switchScope = (scope: PrefabScopePrefix) => {
    mutateEditableDraft((prev) => ({
      ...prev,
      id: rewritePrefabIdScope(prev.id, scope),
    }));
  };

  return (
    <div className="wc-quick-author" data-testid="pf-quick-author-view">
      <div className="wc-quick-author-banner">
        <div className="wc-quick-author-banner-copy">
          <span className="wc-quick-author-eyebrow">
            <UiIcon name="sparkles" size={12} /> {L("快速制作模式 · QUICK AUTHOR", "QUICK AUTHOR MODE")}
          </span>
          <h3>{L("一页完成预制件定义、端口与暴露参数", "Author identity, prompt, ports & exposed controls in one guided view")}</h3>
        </div>
        <button
          type="button"
          className="btn small"
          data-testid="qa-switch-shape-studio-btn"
          onClick={onSwitchToShapeStudio}
        >
          <UiIcon name="sliders" size={12} /> {L("进入几何与外观工坊", "Open Shape Studio")}
        </button>
      </div>

      {isBuiltin && (
        <div className="wc-quick-author-notice" data-testid="qa-builtin-readonly-notice">
          <span>
            {L(
              "当前正在查看官方内置预制件；修改任意字段将自动派生自定义版本，或点击右侧按钮立即派生。",
              "Viewing a built-in prefab; editing any field automatically forks a custom copy, or click Fork now.",
            )}
          </span>
          <button
            type="button"
            className="btn tiny primary"
            data-testid="qa-fork-builtin-btn"
            onClick={handleCreateVariant}
          >
            {L("派生自定义版", "Fork Custom")}
          </button>
        </div>
      )}

      <div className="wc-quick-author-grid">
        <section className="wc-qa-card">
          <h4>{L("1. 身份与作用域", "1. Identity & Scope")}</h4>
          <label className="field compact">
            <span>{L("预制件名称", "Prefab Name")}</span>
            <input
              className="input"
              data-testid="qa-prefab-name"
              value={draft.name}
              placeholder={L("例如：视频分镜专家", "e.g. Storyboard Specialist")}
              onChange={(ev) => mutateEditableDraft((prev) => ({ ...prev, name: ev.target.value }))}
            />
          </label>
          <label className="field compact">
            <span>{L("简介说明", "Description")}</span>
            <textarea
              className="input"
              rows={2}
              data-testid="qa-prefab-desc"
              value={draft.description ?? ""}
              placeholder={L("简述该预制件的输入、职责与产出…", "Describe inputs, role, and expected output…")}
              onChange={(ev) => mutateEditableDraft((prev) => ({ ...prev, description: ev.target.value }))}
            />
          </label>
          <div className="wc-qa-scope-row">
            <span className="field-label">{L("保存作用域", "Library Scope")}</span>
            <div className="seg-control" role="group" aria-label={L("预制件作用域", "Prefab Scope")}>
              <button
                type="button"
                className={`seg-btn${currentScope === "ws" ? " active" : ""}`}
                data-testid="qa-scope-ws"
                aria-pressed={currentScope === "ws"}
                onClick={() => switchScope("ws")}
              >
                {L("ws:* 当前工作区", "ws:* Workspace")}
              </button>
              <button
                type="button"
                className={`seg-btn${currentScope === "user" ? " active" : ""}`}
                data-testid="qa-scope-user"
                aria-pressed={currentScope === "user"}
                onClick={() => switchScope("user")}
              >
                {L("user:* 跨项目个人库", "user:* User Library")}
              </button>
            </div>
            <span className="wc-qa-id-hint mono" data-testid="qa-prefab-id-preview">{draft.id}</span>
          </div>
        </section>

        <section className="wc-qa-card">
          <h4>{L("2. 指令与工具能力", "2. Prompt & Tools")}</h4>
          <label className="field compact">
            <span>{L("节点基元", "Primitive")}</span>
            <CalciteSelect
              testId="qa-primitive-select"
              ariaLabel={L("选择节点基元", "Select Node Primitive")}
              compact
              value={draft.primitive}
              options={[
                { value: "worker", label: L("AI 执行者 (worker)", "AI Worker (worker)") },
                { value: "judge", label: L("质检裁判 (judge)", "Verifier Judge (judge)") },
                { value: "script", label: L("确定性脚本 (script)", "Deterministic Script (script)") },
                { value: "source", label: L("素材来源 (source)", "Source Input (source)") },
                { value: "sink", label: L("成果输出 (sink)", "Output Sink (sink)") },
              ]}
              onValueChange={(value) =>
                mutateEditableDraft((prev) => ({ ...prev, primitive: value as typeof prev.primitive }))
              }
            />
          </label>
          <label className="field compact">
            <span>{L("角色指令（System Prompt）", "System Prompt")}</span>
            <textarea
              className="input"
              rows={3}
              data-testid="qa-prefab-persona"
              value={personaValue}
              placeholder={L("设定节点角色、约束与输出格式…", "Define role instructions, guardrails, and output schema…")}
              onChange={(ev) => updateDefaults({ persona: ev.target.value })}
            />
          </label>
          <div className="wc-qa-chips-block">
            <span className="field-label">{L("默认工具集", "Default Tools")}</span>
            <div className="wc-qa-chips">
              {QUICK_TOOL_CHIPS.map((tool) => {
                const active = activeTools.includes(tool);
                return (
                  <button
                    key={tool}
                    type="button"
                    className={`wc-qa-chip mono${active ? " is-active" : ""}`}
                    data-testid={`qa-tool-chip-${tool}`}
                    aria-pressed={active}
                    onClick={() => toggleTool(tool)}
                  >
                    {tool}
                  </button>
                );
              })}
            </div>
          </div>
        </section>

        <section className="wc-qa-card">
          <div className="wc-qa-card-head">
            <h4>{L("3. 输入 / 输出端口", "3. Input / Output Ports")}</h4>
            <div className="wc-qa-inline-actions">
              <button type="button" className="btn tiny" data-testid="qa-add-in-port-btn" onClick={() => handleAddPort("in")}>
                <UiIcon name="plus" size={10} /> {L("输入", "In")}
              </button>
              <button type="button" className="btn tiny" data-testid="qa-add-out-port-btn" onClick={() => handleAddPort("out")}>
                <UiIcon name="plus" size={10} /> {L("输出", "Out")}
              </button>
            </div>
          </div>
          <div className="wc-qa-ports-grid">
            {(["in", "out"] as const).map((side) => {
              const list = side === "in" ? effectivePorts.inputs : effectivePorts.outputs;
              return (
                <div key={side} className="wc-qa-port-col">
                  <span className="field-label">
                    {side === "in" ? L(`输入 (${list.length})`, `Inputs (${list.length})`) : L(`输出 (${list.length})`, `Outputs (${list.length})`)}
                  </span>
                  {list.map((port, idx) => (
                    <div key={`${side}-${port.id}`} className="wc-qa-port-row">
                      <input
                        className="input mono"
                        aria-label={`${side}-${port.id}`}
                        value={port.label || port.id}
                        onChange={(ev) => handleUpdatePort(side, idx, { label: ev.target.value })}
                      />
                      <button
                        type="button"
                        className="icon-btn lite"
                        aria-label={L("移除端口", "Remove port")}
                        onClick={() => handleRemovePort(side, idx)}
                      >
                        <UiIcon name="trash" size={11} />
                      </button>
                    </div>
                  ))}
                </div>
              );
            })}
          </div>
        </section>

        <section className="wc-qa-card">
          <h4>{L("4. 画布暴露调值控件", "4. Exposed Canvas Controls")}</h4>
          <p className="hint" style={{ margin: 0 }}>
            {L("勾选的参数会直接暴露在画布卡片与检查器顶部，便于一键微调。", "Selected parameters surface directly on canvas cards and top of the Inspector.")}
          </p>
          <div className="wc-qa-chips">
            {QUICK_EXPOSED_PRESETS.map((preset) => {
              const active = exposedControls.some((c) => c.bindPath === preset.bindPath || c.key === preset.key);
              return (
                <button
                  key={preset.key}
                  type="button"
                  className={`wc-qa-chip${active ? " is-active" : ""}`}
                  data-testid={`qa-exposed-preset-${preset.key}`}
                  aria-pressed={active}
                  onClick={() => toggleExposedPreset(preset)}
                >
                  {active && <UiIcon name="check" size={10} />}
                  <span>{L(preset.labelZh, preset.labelEn)}</span>
                </button>
              );
            })}
          </div>
          <span className="wc-qa-meta-count">
            {L(`当前已配置 ${exposedControls.length} 项暴露控件`, `${exposedControls.length} exposed control(s) configured`)}
          </span>
        </section>
      </div>

      <footer className="wc-quick-author-footer">
        <button
          type="button"
          className="btn primary"
          data-testid="qa-save-prefab-btn"
          disabled={saving}
          onClick={() => {
            if (isBuiltin) {
              handleCreateVariant();
            } else {
              void handleSavePrefab();
            }
          }}
        >
          <UiIcon name="save" size={12} />{" "}
          {saving
            ? L("保存中…", "Saving…")
            : isBuiltin
              ? L("派生并编辑", "Fork & Edit")
              : dirty
                ? L("一键保存预制件", "Save Prefab")
                : L("已保存", "Saved")}
        </button>
        <button
          type="button"
          className="btn"
          data-testid="qa-insert-canvas-btn"
          disabled={saving}
          onClick={() => void handlePlaceOnCanvas()}
        >
          {L("放入当前画布", "Insert to Canvas")} <UiIcon name="chevron-right" size={11} />
        </button>
      </footer>
    </div>
  );
}
