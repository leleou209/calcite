/**
 * @calcite/workbench —— 设置 → 工作台工具 → 编辑器与扩展预留面板。
 */
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import { UiIcon, type UiIconName } from "../../components/icons.tsx";
import {
  FUTURE_EXTENSION_SLOTS,
  type BuiltinComponentsPrefsSnapshot,
  type EditorSubmoduleToggles,
} from "../../lib/builtin-components-prefs.ts";

const EDITOR_MODULES_META: ReadonlyArray<{
  key: keyof EditorSubmoduleToggles;
  icon: UiIconName;
  nameZh: string;
  nameEn: string;
  descZh: string;
  descEn: string;
}> = [
  {
    key: "codeMarkdown",
    icon: "code",
    nameZh: "代码与 Markdown 编辑器",
    nameEn: "Code & Markdown Editor",
    descZh: "CodeMirror 6 语法高亮、脚本试跑沙箱与节点指令大窗编辑",
    descEn: "CodeMirror 6 syntax highlighting, script sandbox, and node prompt editor",
  },
  {
    key: "imageStudio",
    icon: "image",
    nameZh: "图片工作室（裁剪 / 旋转 / 标注）",
    nameEn: "Image Studio (Crop / Rotate / Annotate)",
    descZh: "支持 90 度旋转、镜像翻转、比例裁剪与一键转入 EL 画布批注",
    descEn: "Zoom, 90° rotation, flip, aspect-ratio crop, and send to EL Canvas",
  },
  {
    key: "mediaPlayer",
    icon: "video",
    nameZh: "音视频预览器",
    nameEn: "Audio & Video Player",
    descZh: "倍速播放、分辨率与时长查看，承接产线生成的视听产物",
    descEn: "Playback speed controls, duration/resolution preview for media artifacts",
  },
  {
    key: "officePreview",
    icon: "file-text",
    nameZh: "Office 文档预览与解析",
    nameEn: "Office Document Preview",
    descZh: "查看 Word / Excel / PPT / PDF 并一键提取 Markdown 文本",
    descEn: "Preview Word, Excel, PPT, PDF files and extract clean Markdown",
  },
  {
    key: "excalidrawTab",
    icon: "pen-tool",
    nameZh: "编辑器内 EL 画布标签页",
    nameEn: "In-Editor EL Canvas Tab",
    descZh: "允许在多标签编辑器中直接打开与新建 Excalidraw 白板标签",
    descEn: "Open and create Excalidraw board tabs inside the multi-tab editor",
  },
];

const EXT_ICONS: Record<string, UiIconName> = {
  "collab-review-board": "layers",
  "pdf-annotator": "file-text",
  "media-timeline": "video",
};

export interface EditorPanelsProps {
  L: (zh: string, en: string) => string;
  prefs: BuiltinComponentsPrefsSnapshot;
  updatePrefs: (updater: (prev: BuiltinComponentsPrefsSnapshot) => BuiltinComponentsPrefsSnapshot) => void;
  onNotify: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
}

export function EditorMainContent(p: EditorPanelsProps) {
  const { L, prefs, updatePrefs } = p;
  return (
    <>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <UiIcon name="code" size={16} />
          <span className="eyebrow" style={{ margin: 0 }}>{L("编辑器 · 总开关与功能块管理", "Editor · Master & Sub-Modules")}</span>
        </div>
        <span className={`tag ${prefs.editor.enabled ? "green" : ""}`}>
          {prefs.editor.enabled ? L("已启用", "Enabled") : L("已停用", "Disabled")}
        </span>
      </div>

      <label className="check-row" style={{ alignItems: "flex-start" }}>
        <input
          type="checkbox"
          data-testid="comp-editor-enabled-toggle"
          checked={prefs.editor.enabled}
          onChange={(e) => {
            const enabled = e.target.checked;
            updatePrefs((prev) => ({ ...prev, editor: { ...prev.editor, enabled } }));
            p.onNotify(
              enabled ? L("已启用编辑器", "Editor enabled") : L("已停用编辑器（入口已隐藏）", "Editor disabled"),
              "info",
            );
          }}
        />
        <span>
          <strong>{L("启用统一多标签编辑器（Ctrl+E）", "Enable Multi-Tab Editor (Ctrl+E)")}</strong>
          <div className="hint" style={{ marginTop: 2 }}>
            {L("可按需独立启停下方 5 个编辑器内嵌功能块，保持界面清爽。", "Toggle individual built-in editor sub-modules below to tailor your workspace.")}
          </div>
        </span>
      </label>

      <div style={{ display: "grid", gap: 8 }}>
        {EDITOR_MODULES_META.map((mod) => {
          const checked = prefs.editor.modules[mod.key];
          return (
            <label
              key={mod.key}
              data-testid={`comp-editor-mod-${mod.key}`}
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: 10,
                padding: "9px 11px",
                borderRadius: 9,
                border: "1px solid var(--border)",
                background: checked ? "var(--surface-2)" : "var(--surface-1)",
                opacity: prefs.editor.enabled ? 1 : 0.55,
                cursor: prefs.editor.enabled ? "pointer" : "not-allowed",
              }}
            >
              <input
                type="checkbox"
                disabled={!prefs.editor.enabled}
                checked={checked}
                onChange={(e) => {
                  const nextVal = e.target.checked;
                  updatePrefs((prev) => ({
                    ...prev,
                    editor: {
                      ...prev.editor,
                      modules: { ...prev.editor.modules, [mod.key]: nextVal },
                    },
                  }));
                }}
              />
              <span style={{ display: "inline-flex", alignItems: "center", paddingTop: 2, color: "var(--text-2)" }}>
                <UiIcon name={mod.icon} size={14} />
              </span>
              <span style={{ minWidth: 0, display: "grid", gap: 2 }}>
                <strong style={{ fontSize: 12.5 }}>{L(mod.nameZh, mod.nameEn)}</strong>
                <span className="hint">{L(mod.descZh, mod.descEn)}</span>
              </span>
            </label>
          );
        })}
      </div>
    </>
  );
}

export function EditorSubTopPanel(p: Omit<EditorPanelsProps, "onNotify">) {
  const { L, prefs, updatePrefs } = p;
  return (
    <section className="paper-panel" data-testid="comp-panel-editor-subtop" style={{ display: "grid", gap: 12 }}>
      <span className="eyebrow" style={{ margin: 0 }}>{L("代码排版与显示", "Code Formatting & Display")}</span>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
        <div className="field" style={{ margin: 0 }}>
          <label>{L("字体大小", "Font Size")}</label>
          <CalciteSelect
            testId="comp-editor-font-size"
            disabled={!prefs.editor.enabled}
            value={String(prefs.editor.fontSize)}
            ariaLabel={L("选择编辑器字号", "Select editor font size")}
            onValueChange={(val) =>
              updatePrefs((prev) => ({
                ...prev,
                editor: { ...prev.editor, fontSize: Number(val) || 13 },
              }))
            }
            options={[11, 12, 13, 14, 15, 16, 18].map((sz) => ({ value: String(sz), label: `${sz}px` }))}
          />
        </div>
        <div className="field" style={{ margin: 0 }}>
          <label>{L("缩进宽度", "Tab Size")}</label>
          <CalciteSelect
            testId="comp-editor-tab-size"
            disabled={!prefs.editor.enabled}
            value={String(prefs.editor.tabSize)}
            ariaLabel={L("选择代码缩进宽度", "Select tab size")}
            onValueChange={(val) =>
              updatePrefs((prev) => ({
                ...prev,
                editor: { ...prev.editor, tabSize: val === "4" ? 4 : 2 },
              }))
            }
            options={[
              { value: "2", label: L("2 个空格", "2 spaces") },
              { value: "4", label: L("4 个空格", "4 spaces") },
            ]}
          />
        </div>
      </div>

      <label className="check-row">
        <input
          type="checkbox"
          data-testid="comp-editor-word-wrap"
          disabled={!prefs.editor.enabled}
          checked={prefs.editor.wordWrap}
          onChange={(e) => updatePrefs((prev) => ({ ...prev, editor: { ...prev.editor, wordWrap: e.target.checked } }))}
        />
        <span>{L("长行自动折行（Word Wrap）", "Wrap long lines automatically")}</span>
      </label>

      <label className="check-row">
        <input
          type="checkbox"
          data-testid="comp-editor-line-numbers"
          disabled={!prefs.editor.enabled}
          checked={prefs.editor.lineNumbers}
          onChange={(e) => updatePrefs((prev) => ({ ...prev, editor: { ...prev.editor, lineNumbers: e.target.checked } }))}
        />
        <span>{L("显示左侧行号", "Show line numbers")}</span>
      </label>

      <label className="check-row">
        <input
          type="checkbox"
          data-testid="comp-editor-code-folding"
          disabled={!prefs.editor.enabled}
          checked={prefs.editor.codeFolding}
          onChange={(e) => updatePrefs((prev) => ({ ...prev, editor: { ...prev.editor, codeFolding: e.target.checked } }))}
        />
        <span>{L("启用代码折叠槽", "Enable code folding gutter")}</span>
      </label>
    </section>
  );
}

export function EditorSubBottomPanel(p: Omit<EditorPanelsProps, "onNotify">) {
  const { L, prefs, updatePrefs } = p;
  return (
    <section className="paper-panel" data-testid="comp-panel-editor-subbottom" style={{ display: "grid", gap: 12 }}>
      <span className="eyebrow" style={{ margin: 0 }}>{L("智能辅助与存盘", "Smart Editing & Save")}</span>

      <label className="check-row" style={{ alignItems: "flex-start" }}>
        <input
          type="checkbox"
          data-testid="comp-editor-var-autocomplete"
          disabled={!prefs.editor.enabled}
          checked={prefs.editor.variableAutocomplete}
          onChange={(e) =>
            updatePrefs((prev) => ({
              ...prev,
              editor: { ...prev.editor, variableAutocomplete: e.target.checked },
            }))
          }
        />
        <span>
          <strong>{L("启用 {{node.port}} 变量自动补全", "Enable {{node.port}} variable autocomplete")}</strong>
          <div className="hint" style={{ marginTop: 2 }}>
            {L("在脚本和节点提示词中输入 {{ 时自动提示上游端口与共享黑板变量。", "Suggests upstream node ports and blackboard variables when typing {{.")}
          </div>
        </span>
      </label>

      <label className="check-row">
        <input
          type="checkbox"
          data-testid="comp-editor-auto-save"
          disabled={!prefs.editor.enabled}
          checked={prefs.editor.autoSave}
          onChange={(e) => updatePrefs((prev) => ({ ...prev, editor: { ...prev.editor, autoSave: e.target.checked } }))}
        />
        <span>{L("切换标签或关闭浮窗前优先自动保存修改", "Auto-save writable tabs before switching or closing")}</span>
      </label>
    </section>
  );
}

export function ExtensionsMainContent(p: Omit<EditorPanelsProps, "onNotify">) {
  const { L, prefs, updatePrefs } = p;
  return (
    <>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <UiIcon name="package" size={16} />
          <span className="eyebrow" style={{ margin: 0 }}>{L("工作台工具扩展位（路线图预留）", "Workbench Tool Extension Slots (Roadmap)")}</span>
        </div>
        <span className="tag">{L("统一托管架构", "Unified Registry")}</span>
      </div>

      <p className="hint" style={{ margin: 0 }}>
        {L(
          "后续新增的工作台工具将自动接入此管理中心，统一提供启停开关、数据留存政策与安全护栏。点击关注可标记优先演进方向。",
          "Upcoming workbench tools will register here automatically with unified enable toggles, storage policies, and safety guardrails.",
        )}
      </p>

      <div style={{ display: "grid", gap: 10 }}>
        {FUTURE_EXTENSION_SLOTS.map((slot) => {
          const watched = Boolean(prefs.extensionsWatchlist[slot.id]);
          return (
            <div
              key={slot.id}
              data-testid={`comp-ext-slot-${slot.id}`}
              style={{
                display: "flex",
                alignItems: "flex-start",
                justifyContent: "space-between",
                gap: 12,
                padding: "11px 12px",
                borderRadius: 10,
                border: "1px solid var(--border)",
                background: "var(--surface-2)",
              }}
            >
              <div style={{ display: "flex", alignItems: "flex-start", gap: 10, minWidth: 0 }}>
                <span
                  style={{
                    width: 30,
                    height: 30,
                    borderRadius: 8,
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    background: "var(--surface-1)",
                    border: "1px solid var(--border)",
                    color: "var(--text-2)",
                    flex: "none",
                  }}
                >
                  <UiIcon name={EXT_ICONS[slot.id] ?? "box"} size={15} />
                </span>
                <div style={{ display: "grid", gap: 3, minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <strong style={{ fontSize: 13 }}>{L(slot.nameZh, slot.nameEn)}</strong>
                    <span className="tag" style={{ fontSize: 10 }}>{slot.phase}</span>
                  </div>
                  <span className="hint">{L(slot.descZh, slot.descEn)}</span>
                </div>
              </div>

              <button
                type="button"
                className={`btn tiny ${watched ? "primary" : ""}`}
                onClick={() =>
                  updatePrefs((prev) => ({
                    ...prev,
                    extensionsWatchlist: { ...prev.extensionsWatchlist, [slot.id]: !watched },
                  }))
                }
              >
                {watched ? L("已关注", "Watching") : L("标记期待", "Watch")}
              </button>
            </div>
          );
        })}
      </div>
    </>
  );
}

export function ExtensionsSubTopPanel(p: { L: (zh: string, en: string) => string }) {
  const { L } = p;
  return (
    <section className="paper-panel" data-testid="comp-panel-extensions-subtop" style={{ display: "grid", gap: 8 }}>
      <span className="eyebrow" style={{ margin: 0 }}>{L("工具接入规范", "Tool Governance")}</span>
      <div className="hint" style={{ lineHeight: 1.6 }}>
        {L(
          "1. 每个工作台工具独立提供总开关，停用即释放 UI 入口并阻断静默调用；2. 涉及本地存储与会话状态的工具必须提供清理与隔离策略；3. 涉及系统写入的工具必须受急停熔断与权限等级约束。",
          "1. Every workbench tool has an independent master switch; 2. Stateful tools expose isolation & wipe controls; 3. System-acting tools obey emergency stop & permission tiers.",
        )}
      </div>
    </section>
  );
}

export function ExtensionsSubBottomPanel(p: {
  L: (zh: string, en: string) => string;
  onNavigateSettingsTab?: (tab: "models" | "tools" | "components" | "network" | "environment" | "appearance" | "habits") => void;
}) {
  const { L, onNavigateSettingsTab } = p;
  return (
    <section className="paper-panel" data-testid="comp-panel-extensions-subbottom" style={{ display: "grid", gap: 10 }}>
      <span className="eyebrow" style={{ margin: 0 }}>{L("现在就需要更多工具？", "Need External Tools Today?")}</span>
      <div className="hint">
        {L("可以通过 MCP 服务器立即接入本地终端、SQLite、Playwright 或自定义工具。", "Attach MCP servers today for SQLite, Playwright, GitHub, or custom local tools.")}
      </div>
      {onNavigateSettingsTab && (
        <button
          type="button"
          className="btn small"
          onClick={() => onNavigateSettingsTab("tools")}
          style={{ justifySelf: "start", display: "inline-flex", alignItems: "center", gap: 6 }}
        >
          <UiIcon name="wrench" size={12} /> {L("前往扩展与 MCP", "Open Extensions & MCP")}
        </button>
      )}
    </section>
  );
}
