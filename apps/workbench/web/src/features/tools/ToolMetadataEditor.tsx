/**
 * U08 · ToolMetadataEditor —— 双通道工具编辑器（人类备注 0 Token / AI 提示词）。
 */
import type { Dispatch, SetStateAction } from "react";
import type { LocaleId } from "../../lib/i18n.ts";
import { pickLocale } from "../../lib/i18n.ts";
import type { ToolsSourceTab } from "../../lib/cli-tools-helper.ts";
import { estimatePromptTokens, type DualEditorTarget } from "./tools-helpers.ts";

export interface ToolDualChannelEditorProps {
  locale: LocaleId;
  dualEditor: DualEditorTarget | null;
  dualSaving: boolean;
  onChange: Dispatch<SetStateAction<DualEditorTarget | null>>;
  onReset: () => void;
  onSave: () => void;
  toolKey: string;
  builtinSummary?: string;
  builtinNotes?: string;
}

export function ToolDualChannelEditor({
  locale,
  dualEditor,
  dualSaving,
  onChange: setDualEditor,
  onReset: resetDualEditorToDefault,
  onSave: saveDualEditor,
  toolKey,
  builtinSummary,
  builtinNotes,
}: ToolDualChannelEditorProps) {
  const meta = { toolKey, builtinSummary, builtinNotes };
    if (!dualEditor || dualEditor.toolKey !== meta.toolKey) return null;
    const liveAiText = dualEditor.aiPrompt.trim() || dualEditor.defaultAiPrompt;
    const liveTokens = estimatePromptTokens(liveAiText);
    return (
      <div
        className="tool-dual-editor"
        data-testid={`tool-dual-editor-${meta.toolKey}`}
        style={{
          marginTop: 8,
          padding: "10px 12px",
          borderRadius: 10,
          border: "1px solid var(--border-strong, var(--line))",
          background: "var(--surface-1)",
          color: "var(--text-1)",
          display: "grid",
          gap: 10,
        }}
      >
        {/* 通道 1：人类注释 */}
        <div
          style={{
            padding: "8px 10px",
            borderRadius: 8,
            border: "1px solid var(--border, var(--line))",
            background: "var(--surface-2)",
            display: "grid",
            gap: 6,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, flexWrap: "wrap" }}>
            <strong style={{ fontSize: 11.5, color: "var(--text-1)" }}>
              {pickLocale(locale, "通道 1：人类注释（仅 UI 展示 · 0 Token）", "Channel 1: Human Annotation (UI Only · 0 Token)")}
            </strong>
            <span
              className="badge"
              style={{
                fontSize: 10,
                background: "color-mix(in srgb, var(--green) 14%, var(--surface-1))",
                color: "color-mix(in srgb, var(--green) 45%, var(--text-1))",
                borderColor: "color-mix(in srgb, var(--green) 35%, var(--border))",
              }}
            >
              {pickLocale(locale, "0 Token · 不发给模型", "0 Token · Never sent to model")}
            </span>
          </div>
          {(meta.builtinSummary || meta.builtinNotes) && (
            <div style={{ fontSize: 11, color: "var(--text-2)", lineHeight: 1.45 }}>
              {meta.builtinSummary && (
                <div>
                  {pickLocale(locale, "内置摘要：", "Built-in Summary: ")}
                  {meta.builtinSummary}
                </div>
              )}
              {meta.builtinNotes && (
                <div style={{ marginTop: 2 }}>
                  {pickLocale(locale, "内置说明：", "Built-in Notes: ")}
                  {meta.builtinNotes}
                </div>
              )}
            </div>
          )}
          <textarea
            rows={2}
            data-testid={`tool-dual-human-${meta.toolKey}`}
            value={dualEditor.humanNote}
            onChange={(e) => setDualEditor((prev) => (prev ? { ...prev, humanNote: e.target.value } : null))}
            placeholder={pickLocale(
              locale,
              "补充给团队成员看的中文备注、适用场景或避坑提醒（永不注入模型上下文）…",
              "Add team notes, usage tips, or caveats (never injected into model context)…",
            )}
            style={{
              width: "100%",
              fontSize: 11.5,
              padding: "6px 8px",
              borderRadius: 6,
              border: "1px solid var(--border, var(--line))",
              background: "var(--surface-1)",
              color: "var(--text-1)",
              resize: "vertical",
            }}
          />
        </div>

        {/* 通道 2：AI 调用提示词 */}
        <div
          style={{
            padding: "8px 10px",
            borderRadius: 8,
            border: "1px solid color-mix(in srgb, var(--accent-solid) 40%, var(--border))",
            background: "color-mix(in srgb, var(--accent-solid) 8%, var(--surface-2))",
            display: "grid",
            gap: 6,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, flexWrap: "wrap" }}>
            <strong style={{ fontSize: 11.5, color: "var(--text-1)" }}>
              {pickLocale(
                locale,
                `通道 2：AI 调用提示词（注入模型 · ~${liveTokens} tok）`,
                `Channel 2: AI Tool Prompt (Injected · ~${liveTokens} tok)`,
              )}
            </strong>
            <span
              className="badge mono"
              style={{
                fontSize: 10,
                background: "color-mix(in srgb, var(--accent-solid) 18%, var(--surface-1))",
                color: "var(--text-1)",
              }}
            >
              ~{liveTokens} tok
            </span>
          </div>
          <textarea
            rows={3}
            className="mono"
            data-testid={`tool-dual-ai-${meta.toolKey}`}
            value={dualEditor.aiPrompt}
            onChange={(e) => setDualEditor((prev) => (prev ? { ...prev, aiPrompt: e.target.value } : null))}
            placeholder={pickLocale(
              locale,
              "精简英文调用契约（触发条件、参数约束、安全边界），将直接注入模型 Tool Schema…",
              "Concise English tool contract (triggers, parameter rules, safety limits) injected into model Tool Schema…",
            )}
            style={{
              width: "100%",
              fontSize: 11.5,
              padding: "6px 8px",
              borderRadius: 6,
              border: "1px solid var(--border, var(--line))",
              background: "var(--surface-1)",
              color: "var(--text-1)",
              resize: "vertical",
            }}
          />
        </div>

        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <button
            type="button"
            className="btn tiny ghost"
            data-testid={`tool-dual-reset-${meta.toolKey}`}
            disabled={dualSaving}
            onClick={() => void resetDualEditorToDefault()}
          >
            {pickLocale(locale, "恢复默认", "Reset Default")}
          </button>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              type="button"
              className="btn tiny ghost"
              disabled={dualSaving}
              onClick={() => setDualEditor(null)}
            >
              {pickLocale(locale, "收起", "Close")}
            </button>
            <button
              type="button"
              className="btn tiny primary"
              data-testid={`tool-dual-save-${meta.toolKey}`}
              disabled={dualSaving}
              onClick={() => void saveDualEditor()}
            >
              {dualSaving
                ? pickLocale(locale, "保存中…", "Saving…")
                : pickLocale(locale, "保存双通道配置", "Save Dual-Channel")}
            </button>
          </div>
        </div>
      </div>
    );

}

export interface SelectedToolInspectorPaneProps {
  locale: LocaleId;
  expectedSource: ToolsSourceTab;
  dualEditor: DualEditorTarget | null;
  dualSaving: boolean;
  onChange: Dispatch<SetStateAction<DualEditorTarget | null>>;
  onReset: () => void;
  onSave: () => void;
}

export function SelectedToolInspectorPane({
  locale,
  expectedSource,
  dualEditor,
  dualSaving,
  onChange,
  onReset,
  onSave,
}: SelectedToolInspectorPaneProps) {
  const renderDualChannelEditor = (meta: {
    toolKey: string;
    builtinSummary?: string;
    builtinNotes?: string;
  }) => (
    <ToolDualChannelEditor
      locale={locale}
      dualEditor={dualEditor}
      dualSaving={dualSaving}
      onChange={onChange}
      onReset={onReset}
      onSave={onSave}
      {...meta}
    />
  );
    const activeTarget = dualEditor && dualEditor.sourceKind === expectedSource ? dualEditor : null;
    return (
      <section className="paper-panel" data-testid={`tools-dual-inspector-${expectedSource}`} style={{ display: "grid", gap: 10 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <span className="eyebrow" style={{ margin: 0 }}>
            {activeTarget
              ? pickLocale(locale, `双通道工具编辑 · ${activeTarget.title}`, `DUAL-CHANNEL EDITOR · ${activeTarget.title}`)
              : pickLocale(locale, "双通道工具编辑（人类备注 / AI 提示词）", "DUAL-CHANNEL TOOL EDITOR")}
          </span>
          {activeTarget && (
            <span className="badge mono" style={{ fontSize: 10 }}>{activeTarget.toolKey}</span>
          )}
        </div>
        {activeTarget ? (
          renderDualChannelEditor({
            toolKey: activeTarget.toolKey,
            builtinSummary: activeTarget.builtinSummary,
            builtinNotes: activeTarget.builtinNotes,
          })
        ) : (
          <p className="hint" style={{ margin: 0, lineHeight: 1.55 }}>
            {pickLocale(
              locale,
              "点击左侧文件夹树中的任意工具条目，即可在此独立编辑「人类备注（0 Token）」与「AI 调用提示词（注入模型）」，并实时查看 Token 估算。",
              "Click any tool inside the left folder tree to customize its Human Note (0 Token) and AI Prompt here.",
            )}
          </p>
        )}
      </section>
    );

}
