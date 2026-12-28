import type { NodeConfig } from "../../types.ts";
import { pickLocale } from "../../lib/i18n.ts";
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import { UiIcon } from "../../components/icons.tsx";
import {
  sanitizeControlKey,
  type CapabilityModuleId,
  type ExposedControlDef,
} from "../../lib/prefab-factory-logic.ts";
import type { PrefabFactoryCtx } from "./usePrefabFactoryCanvas.tsx";
import { localizePresetControl } from "./factory-helpers.ts";
import { InspectorScrubField, InspectorSwitch } from "./InspectorScrubField.tsx";

export interface CapabilityEditorOptions {
  readonly onPinFieldToControls?: (template: ExposedControlDef) => void;
}

export function createCapabilityInlineEditor(
  ctx: PrefabFactoryCtx,
  opts?: CapabilityEditorOptions,
) {
  const {
    locale,
    setInspectorTab,
    draft,
    effectivePorts,
    exposedControls,
    updateDefaults,
    updateExposedControls,
  } = ctx;

  const isFieldPinned = (template: ExposedControlDef): boolean =>
    exposedControls.some(
      (c) => (template.bindPath && c.bindPath === template.bindPath) || c.key === template.key,
    );

  const togglePinField = (template: ExposedControlDef) => {
    if (opts?.onPinFieldToControls) {
      opts.onPinFieldToControls(template);
      return;
    }
    const matchIdx = exposedControls.findIndex(
      (c) => (template.bindPath && c.bindPath === template.bindPath) || c.key === template.key,
    );
    if (matchIdx >= 0) {
      updateExposedControls((prev) => prev.filter((_, i) => i !== matchIdx));
      return;
    }
    const localized = localizePresetControl(template, locale);
    updateExposedControls((prev) => {
      const existingKeys = new Set(prev.map((c) => c.key));
      const key = existingKeys.has(localized.key)
        ? sanitizeControlKey(localized.key, existingKeys)
        : localized.key;
      return [
        ...prev,
        {
          ...structuredClone(localized),
          key,
          showOnCard: localized.showOnCard ?? true,
          socketable: localized.socketable ?? true,
        },
      ];
    });
  };

  const renderFieldHead = (label: string, pinTemplate?: ExposedControlDef) => {
    if (!pinTemplate) return <span>{label}</span>;
    const pinned = isFieldPinned(pinTemplate);
    return (
      <span className="pf-field-head">
        <span>{label}</span>
        <button
          type="button"
          className={`pf-pin-btn${pinned ? " is-pinned is-active" : ""}`}
          data-testid={`pf-cap-pin-${pinTemplate.key}`}
          aria-pressed={pinned}
          title={
            pinned
              ? pickLocale(locale, "已钉选至卡面调值（点击取消）", "Pinned to card controls (click to unpin)")
              : pickLocale(locale, "钉选至卡面调值", "Pin to card controls")
          }
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            togglePinField(pinTemplate);
          }}
        >
          <UiIcon name="sliders" size={11} />
        </button>
      </span>
    );
  };

  const renderCapabilityInlineEditor = (
    modId: CapabilityModuleId,
    modelOptions: Array<{ value: string; label: string; hint?: string }>,
  ) => {
    switch (modId) {
      case "prompt_model": {
        const thinkingValue = String((draft.defaults as Record<string, unknown>).thinkingLevel ?? "medium");
        const thinkingPin: ExposedControlDef = {
          key: "thinkingLevel",
          label: "思考深度",
          type: "select",
          bindPath: "thinkingLevel",
          options: [
            { value: "off", label: "关闭" },
            { value: "low", label: "轻量" },
            { value: "medium", label: "标准" },
            { value: "high", label: "深度" },
          ],
          defaultValue: thinkingValue,
          showOnCard: true,
          socketable: true,
        };
        const personaPin: ExposedControlDef = {
          key: "persona",
          label: "核心指令",
          type: "textarea",
          bindPath: "persona",
          defaultValue: draft.defaults.persona ?? "",
          showOnCard: true,
          socketable: true,
        };
        return (
          <div className="pf-cap-inline-body">
            <div className="pf-field">
              <span>{pickLocale(locale, "默认模型", "Default Model")}</span>
              <CalciteSelect
                compact
                value={draft.defaults.model ?? ""}
                options={modelOptions}
                onValueChange={(v) => updateDefaults({ model: v || undefined })}
              />
            </div>
            <div className="pf-field">
              {renderFieldHead(pickLocale(locale, "思考深度", "Thinking Depth"), thinkingPin)}
              <CalciteSelect
                compact
                value={thinkingValue}
                options={[
                  { value: "off", label: pickLocale(locale, "关闭", "Off") },
                  { value: "low", label: pickLocale(locale, "轻量", "Low") },
                  { value: "medium", label: pickLocale(locale, "标准", "Medium") },
                  { value: "high", label: pickLocale(locale, "深度", "High") },
                ]}
                onValueChange={(lv) =>
                  updateDefaults((prev) => ({
                    ...prev,
                    ...({ thinkingLevel: lv } as Partial<NodeConfig>),
                  }))
                }
              />
            </div>
            <div className="pf-field">
              {renderFieldHead(pickLocale(locale, "核心指令", "System Prompt"), personaPin)}
              <textarea
                rows={3}
                value={draft.defaults.persona ?? ""}
                placeholder={pickLocale(
                  locale,
                  "描述这个角色要如何思考、执行和组织回答…",
                  "Describe how this role should think, execute, and format output…",
                )}
                onChange={(e) => updateDefaults({ persona: e.target.value })}
              />
            </div>
          </div>
        );
      }

      case "tools_mcp":
        return (
          <div className="pf-cap-inline-body">
            <div className="pf-field">
              <span>{pickLocale(locale, "工具权限级别", "Tool Permission Level")}</span>
              <CalciteSelect
                compact
                value={draft.defaults.toolMode ?? "readonly"}
                options={[
                  { value: "none", label: pickLocale(locale, "无", "None") },
                  { value: "readonly", label: pickLocale(locale, "只读", "Read-only") },
                  { value: "readwrite", label: pickLocale(locale, "读写", "Read/Write") },
                  { value: "custom", label: pickLocale(locale, "自定义", "Custom") },
                ]}
                onValueChange={(tm) =>
                  updateDefaults({ toolMode: tm as "none" | "readonly" | "readwrite" | "custom" })
                }
              />
            </div>
            <label className="pf-field">
              <span>{pickLocale(locale, "允许工具列表（逗号分隔）", "Allowed Tools (comma-separated)")}</span>
              <input
                type="text"
                value={(draft.defaults.tools ?? []).join(", ")}
                placeholder="read, grep, edit, bash"
                onChange={(e) =>
                  updateDefaults({
                    tools: e.target.value
                      .split(/[,，]/)
                      .map((s) => s.trim())
                      .filter(Boolean),
                  })
                }
              />
            </label>
            <label className="pf-field">
              <span>{pickLocale(locale, "扩展工具服务（MCP，逗号分隔）", "MCP Servers (comma-separated)")}</span>
              <input
                type="text"
                value={(draft.defaults.mcpServers ?? []).join(", ")}
                placeholder="figma, github, search"
                onChange={(e) =>
                  updateDefaults({
                    mcpServers: e.target.value
                      .split(/[,，]/)
                      .map((s) => s.trim())
                      .filter(Boolean),
                  })
                }
              />
            </label>
          </div>
        );

      case "media_gen": {
        if (!draft.defaults.mediaGen) return null;
        const batchCount = draft.defaults.mediaGen.count ?? 1;
        const countPin: ExposedControlDef = {
          key: "count",
          label: "生成张数",
          type: "slider",
          bindPath: "mediaGen.count",
          min: 1,
          max: 8,
          step: 1,
          defaultValue: batchCount,
          unit: "张",
          showOnCard: true,
          socketable: true,
        };
        const promptPin: ExposedControlDef = {
          key: "prompt",
          label: "画面提示词",
          type: "textarea",
          bindPath: "mediaGen.prompt",
          defaultValue: draft.defaults.mediaGen.prompt ?? "",
          showOnCard: true,
          socketable: true,
        };
        return (
          <div className="pf-cap-inline-body">
            <div className="pf-grid-2">
              <div className="pf-field">
                <span>{pickLocale(locale, "媒体类型", "Media Kind")}</span>
                <CalciteSelect
                  compact
                  value={draft.defaults.mediaGen.kind}
                  options={[
                    { value: "image", label: pickLocale(locale, "图像", "Image") },
                    { value: "video", label: pickLocale(locale, "视频", "Video") },
                    { value: "game_asset", label: pickLocale(locale, "游戏素材", "Game Asset") },
                  ]}
                  onValueChange={(v) =>
                    updateDefaults({
                      mediaGen: { ...draft.defaults.mediaGen!, kind: v as "image" | "video" | "game_asset" },
                    })
                  }
                />
              </div>
              <div className="pf-field">
                {renderFieldHead(pickLocale(locale, "生成数量", "Batch Count"), countPin)}
                <InspectorScrubField
                  value={batchCount}
                  min={1}
                  max={8}
                  step={1}
                  ariaLabel={pickLocale(locale, "生成数量", "Batch Count")}
                  onChange={(next) =>
                    updateDefaults({
                      mediaGen: { ...draft.defaults.mediaGen!, count: Math.max(1, Math.min(8, Math.round(next))) },
                    })
                  }
                />
              </div>
            </div>
            <div className="pf-field">
              {renderFieldHead(pickLocale(locale, "默认画面提示词", "Default Visual Prompt"), promptPin)}
              <textarea
                rows={2}
                value={draft.defaults.mediaGen.prompt ?? ""}
                onChange={(e) =>
                  updateDefaults({ mediaGen: { ...draft.defaults.mediaGen!, prompt: e.target.value } })
                }
              />
            </div>
          </div>
        );
      }

      case "verifier_quota": {
        const targetCount = draft.defaults.verifier?.quotaLoop?.targetCount ?? 1;
        const maxRounds = draft.defaults.verifier?.quotaLoop?.maxRounds ?? 3;
        const targetPin: ExposedControlDef = {
          key: "targetCount",
          label: "达标目标数量",
          type: "number",
          bindPath: "verifier.quotaLoop.targetCount",
          min: 1,
          max: 20,
          step: 1,
          defaultValue: targetCount,
          unit: "份",
          showOnCard: true,
          socketable: true,
        };
        const retryPin: ExposedControlDef = {
          key: "maxAttempts",
          label: "最大重绘轮次",
          type: "slider",
          bindPath: "verifier.quotaLoop.maxAttempts",
          min: 1,
          max: 12,
          step: 1,
          defaultValue: maxRounds,
          unit: "轮",
          showOnCard: true,
          socketable: true,
        };
        return (
          <div className="pf-cap-inline-body">
            <label className="pf-field">
              <span>{pickLocale(locale, "验收标准（每行一条）", "Acceptance Criteria (one per line)")}</span>
              <textarea
                rows={3}
                value={(draft.defaults.outputContract?.acceptance ?? []).join("\n")}
                onChange={(e) =>
                  updateDefaults({
                    outputContract: {
                      mode: draft.defaults.outputContract?.mode ?? "verdict",
                      ...draft.defaults.outputContract,
                      acceptance: e.target.value
                        .split("\n")
                        .map((s) => s.trim())
                        .filter(Boolean),
                    },
                  })
                }
              />
            </label>
            <div className="pf-grid-2">
              <div className="pf-field">
                {renderFieldHead(pickLocale(locale, "目标达标数", "Target Pass"), targetPin)}
                <InspectorScrubField
                  value={targetCount}
                  min={1}
                  max={20}
                  step={1}
                  ariaLabel={pickLocale(locale, "目标达标数", "Target Pass Count")}
                  onChange={(next) =>
                    updateDefaults({
                      verifier: {
                        ...draft.defaults.verifier,
                        quotaLoop: {
                          enabled: true,
                          targetCount: Math.max(1, Math.min(20, Math.round(next))),
                          maxRounds,
                        },
                      },
                    })
                  }
                />
              </div>
              <div className="pf-field">
                {renderFieldHead(pickLocale(locale, "重试次数", "Max Retries"), retryPin)}
                <InspectorScrubField
                  value={maxRounds}
                  min={1}
                  max={12}
                  step={1}
                  ariaLabel={pickLocale(locale, "最大补生成轮次", "Max Refill Rounds")}
                  onChange={(next) =>
                    updateDefaults({
                      verifier: {
                        ...draft.defaults.verifier,
                        quotaLoop: {
                          enabled: true,
                          targetCount,
                          maxRounds: Math.max(1, Math.min(12, Math.round(next))),
                        },
                      },
                    })
                  }
                />
              </div>
            </div>
          </div>
        );
      }

      case "knowledge_mount": {
        if (!draft.defaults.knowledge) return null;
        const topK = draft.defaults.knowledge.topK ?? 5;
        const topKPin: ExposedControlDef = {
          key: "topK",
          label: "检索条数",
          type: "slider",
          bindPath: "knowledge.topK",
          min: 1,
          max: 30,
          step: 1,
          defaultValue: topK,
          unit: "条",
          showOnCard: true,
          socketable: true,
        };
        return (
          <div className="pf-cap-inline-body">
            <div className="pf-grid-2">
              <div className="pf-field">
                <span>{pickLocale(locale, "知识形态", "Store Kind")}</span>
                <CalciteSelect
                  compact
                  value={draft.defaults.knowledge.storeKind}
                  options={[
                    { value: "rag", label: pickLocale(locale, "文档检索库", "Document RAG") },
                    { value: "memory", label: pickLocale(locale, "长期记忆", "Memory Store") },
                    { value: "workspace_dir", label: pickLocale(locale, "工作区目录", "Workspace Index") },
                    { value: "mistake_book", label: pickLocale(locale, "错题避坑本", "Mistake Book") },
                  ]}
                  onValueChange={(v) =>
                    updateDefaults({
                      knowledge: {
                        ...draft.defaults.knowledge!,
                        storeKind: v as "rag" | "memory" | "workspace_dir" | "mistake_book",
                      },
                    })
                  }
                />
              </div>
              <div className="pf-field">
                {renderFieldHead(pickLocale(locale, "检索条数", "Top-K"), topKPin)}
                <InspectorScrubField
                  value={topK}
                  min={1}
                  max={30}
                  step={1}
                  ariaLabel={pickLocale(locale, "检索条数", "Top-K Results")}
                  onChange={(next) =>
                    updateDefaults({
                      knowledge: { ...draft.defaults.knowledge!, topK: Math.max(1, Math.min(30, Math.round(next))) },
                    })
                  }
                />
              </div>
            </div>
            <InspectorSwitch
              checked={Boolean(draft.defaults.knowledge.allowWriteBack)}
              label={pickLocale(locale, "运行后自动沉淀回写经验", "Auto writeback lessons after runs")}
              onCheckedChange={(checked) =>
                updateDefaults({
                  knowledge: { ...draft.defaults.knowledge!, allowWriteBack: checked },
                })
              }
            />
          </div>
        );
      }

      case "bundle_ops": {
        if (!draft.defaults.bundleOps) return null;
        const modePin: ExposedControlDef = {
          key: "mode",
          label: "打包分流模式",
          type: "select",
          bindPath: "bundleOps.mode",
          options: [
            { value: "pack", label: "合并封包" },
            { value: "unpack", label: "拆分展开" },
            { value: "switch", label: "条件分流" },
          ],
          defaultValue: draft.defaults.bundleOps.mode,
          showOnCard: true,
          socketable: true,
        };
        return (
          <div className="pf-cap-inline-body">
            <div className="pf-field">
              {renderFieldHead(pickLocale(locale, "操作模式", "Mode"), modePin)}
              <CalciteSelect
                compact
                value={draft.defaults.bundleOps.mode}
                options={[
                  { value: "pack", label: pickLocale(locale, "合并封包", "Pack") },
                  { value: "unpack", label: pickLocale(locale, "拆分展开", "Unpack") },
                  { value: "switch", label: pickLocale(locale, "条件分流", "Switch") },
                ]}
                onValueChange={(m) =>
                  updateDefaults({
                    bundleOps: { ...draft.defaults.bundleOps!, mode: m as "pack" | "unpack" | "switch" },
                  })
                }
              />
            </div>
          </div>
        );
      }

      case "script_exec": {
        if (!draft.defaults.script) return null;
        const timeoutSec = Math.max(5, Math.round((draft.defaults.script.timeoutMs ?? 30_000) / 1000));
        const timeoutPin: ExposedControlDef = {
          key: "timeoutSec",
          label: "超时秒数",
          type: "slider",
          min: 5,
          max: 300,
          step: 5,
          defaultValue: timeoutSec,
          unit: "s",
          showOnCard: true,
          socketable: true,
        };
        return (
          <div className="pf-cap-inline-body">
            <div className="pf-grid-2">
              <div className="pf-field">
                <span>{pickLocale(locale, "运行环境", "Runtime")}</span>
                <CalciteSelect
                  compact
                  value={draft.defaults.script.runtime ?? "js"}
                  options={[
                    { value: "js", label: "JS" },
                    { value: "python", label: "Python" },
                    { value: "command", label: pickLocale(locale, "命令", "Command") },
                    { value: "system", label: pickLocale(locale, "内置工具", "Built-in Tool") },
                  ]}
                  onValueChange={(rt) =>
                    updateDefaults({
                      script: {
                        ...draft.defaults.script!,
                        runtime: rt as "js" | "python" | "command" | "system",
                      },
                    })
                  }
                />
              </div>
              <div className="pf-field">
                {renderFieldHead(pickLocale(locale, "超时秒数", "Timeout"), timeoutPin)}
                <InspectorScrubField
                  value={timeoutSec}
                  min={5}
                  max={300}
                  step={5}
                  unit="s"
                  ariaLabel={pickLocale(locale, "超时秒数", "Timeout (s)")}
                  onChange={(next) =>
                    updateDefaults({
                      script: {
                        ...draft.defaults.script!,
                        timeoutMs: Math.max(5, Math.min(300, Math.round(next))) * 1000,
                      },
                    })
                  }
                />
              </div>
            </div>
            <label className="pf-field">
              <span>{pickLocale(locale, "命令 / 脚本代码", "Command / Script Code")}</span>
              <textarea
                rows={3}
                className="mono"
                placeholder={
                  (draft.defaults.script.runtime ?? "js") === "js"
                    ? pickLocale(
                        locale,
                        "return input; // 可用变量：input / inputs / text / ctx",
                        "return input; // Available: input / inputs / text / ctx",
                      )
                    : undefined
                }
                value={
                  draft.defaults.script.runtime === "command"
                    ? draft.defaults.script.command
                    : draft.defaults.script.code ?? draft.defaults.script.command
                }
                onChange={(e) =>
                  updateDefaults({
                    script:
                      draft.defaults.script!.runtime === "command"
                        ? { ...draft.defaults.script!, command: e.target.value }
                        : { ...draft.defaults.script!, code: e.target.value },
                  })
                }
              />
              {(draft.defaults.script.runtime ?? "js") === "js" && (
                <span className="hint mono pf-sandbox-hint" data-testid="pf-js-sandbox-hint">
                  {pickLocale(
                    locale,
                    "沙箱可用变量：input / inputs / text / ctx（例如 return input; 或 return inputs.in;）",
                    "Sandbox variables: input / inputs / text / ctx (e.g. return input; or return inputs.in;)",
                  )}
                </span>
              )}
            </label>
          </div>
        );
      }

      case "delivery_sink": {
        if (!draft.defaults.sink) return null;
        const outputPathPin: ExposedControlDef = {
          key: "outputPath",
          label: "导出路径",
          type: "text",
          bindPath: "sink.outputPath",
          defaultValue: draft.defaults.sink.outputPath ?? "artifacts/output.md",
          showOnCard: true,
          socketable: true,
        };
        const writeFilePin: ExposedControlDef = {
          key: "writeFile",
          label: "自动写入文件",
          type: "boolean",
          bindPath: "sink.writeFile",
          defaultValue: Boolean(draft.defaults.sink.writeFile),
          showOnCard: true,
          socketable: true,
        };
        return (
          <div className="pf-cap-inline-body">
            <div className="pf-field">
              {renderFieldHead(pickLocale(locale, "默认导出路径", "Default Export Path"), outputPathPin)}
              <input
                type="text"
                className="mono"
                value={draft.defaults.sink.outputPath ?? ""}
                onChange={(e) => updateDefaults({ sink: { ...draft.defaults.sink!, outputPath: e.target.value } })}
              />
            </div>
            <div className="pf-field-head">
              <InspectorSwitch
                checked={Boolean(draft.defaults.sink.writeFile)}
                label={pickLocale(locale, "运行完成自动保存写入工作区", "Auto-save output to workspace")}
                onCheckedChange={(checked) =>
                  updateDefaults({ sink: { ...draft.defaults.sink!, writeFile: checked } })
                }
              />
              {renderFieldHead("", writeFilePin)}
            </div>
          </div>
        );
      }

      case "custom_ports":
        return (
          <div className="pf-cap-inline-body">
            <div className="pf-field-head" style={{ fontSize: 11.5, color: "var(--text-2)" }}>
              <span>
                {pickLocale(
                  locale,
                  `当前 ${effectivePorts.inputs.length} 个输入 / ${effectivePorts.outputs.length} 个输出`,
                  `Current: ${effectivePorts.inputs.length} input(s) / ${effectivePorts.outputs.length} output(s)`,
                )}
              </span>
              <button type="button" className="pf-link-btn" onClick={() => setInspectorTab("interface")}>
                {pickLocale(locale, "去编辑端口", "Edit Ports")} <UiIcon name="chevron-right" size={10} />
              </button>
            </div>
          </div>
        );
    }
  };

  return renderCapabilityInlineEditor;
}
