/**
 * @calcite/workbench —— 设置 → 内置组件 → 工作区终端与共享协同数据表面板。
 */
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import { UiIcon } from "../../components/icons.tsx";
import type {
  BuiltinComponentsPrefsSnapshot,
  TerminalDefaultShell,
} from "../../lib/builtin-components-prefs.ts";

export interface SimpleComponentPanelsProps {
  L: (zh: string, en: string) => string;
  prefs: BuiltinComponentsPrefsSnapshot;
  updatePrefs: (updater: (prev: BuiltinComponentsPrefsSnapshot) => BuiltinComponentsPrefsSnapshot) => void;
}

export function TerminalSettingsSlots(p: SimpleComponentPanelsProps) {
  const { L, prefs, updatePrefs } = p;
  return {
    main: (
      <section className="paper-panel" data-testid="comp-panel-terminal-main" style={{ display: "grid", gap: 14 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <UiIcon name="terminal" size={16} />
            <span className="eyebrow" style={{ margin: 0 }}>{L("内置工作区终端 · 总开关与 Shell 偏好", "Built-in Terminal · Master & Shell")}</span>
          </div>
          <span className={`tag ${prefs.terminal.enabled ? "green" : ""}`}>
            {prefs.terminal.enabled ? L("已启用", "Enabled") : L("已停用", "Disabled")}
          </span>
        </div>

        <label className="check-row" style={{ alignItems: "flex-start" }}>
          <input
            type="checkbox"
            data-testid="comp-terminal-enabled-toggle"
            checked={prefs.terminal.enabled}
            onChange={(e) => updatePrefs((prev) => ({ ...prev, terminal: { ...prev.terminal, enabled: e.target.checked } }))}
          />
          <span>
            <strong>{L("启用内置工作区终端（顶栏内置功能栏 + Ctrl+` 呼出）", "Enable Built-in Workspace Terminal (Topbar + Ctrl+`)")}</strong>
            <div className="hint" style={{ marginTop: 2 }}>
              {L("支持底部可拖拽抽屉与一键全屏切换，并与画布「内置终端节点」共用工作区上下文。", "Supports resizable bottom drawer, fullscreen toggle, and Built-in Terminal workflow nodes.")}
            </div>
          </span>
        </label>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
          <div className="field" style={{ margin: 0 }}>
            <label>{L("新建标签默认 Shell", "Default Shell")}</label>
            <CalciteSelect
              testId="comp-terminal-default-shell"
              disabled={!prefs.terminal.enabled}
              value={prefs.terminal.defaultShell}
              ariaLabel={L("选择默认终端 Shell", "Select default shell")}
              onValueChange={(val) =>
                updatePrefs((prev) => ({
                  ...prev,
                  terminal: { ...prev.terminal, defaultShell: val as TerminalDefaultShell },
                }))
              }
              options={[
                { value: "powershell", label: "Windows PowerShell" },
                { value: "cmd", label: "Command Prompt (CMD)" },
                { value: "bash", label: "Bash / Git Bash" },
              ]}
            />
          </div>
          <div className="field" style={{ margin: 0 }}>
            <label>{L("终端字体大小", "Terminal Font Size")}</label>
            <CalciteSelect
              testId="comp-terminal-font-size"
              disabled={!prefs.terminal.enabled}
              value={String(prefs.terminal.fontSize)}
              ariaLabel={L("选择终端字号", "Select terminal font size")}
              onValueChange={(val) =>
                updatePrefs((prev) => ({
                  ...prev,
                  terminal: { ...prev.terminal, fontSize: Number(val) || 12 },
                }))
              }
              options={[11, 12, 13, 14, 15, 16].map((sz) => ({ value: String(sz), label: `${sz}px` }))}
            />
          </div>
        </div>
      </section>
    ),
    subTop: (
      <section className="paper-panel" data-testid="comp-panel-terminal-subtop" style={{ display: "grid", gap: 10 }}>
        <span className="eyebrow" style={{ margin: 0 }}>{L("安全与输出缓冲", "Safety & Output Buffer")}</span>
        <label className="check-row">
          <input
            type="checkbox"
            disabled={!prefs.terminal.enabled}
            checked={prefs.terminal.confirmDangerousCommands}
            onChange={(e) =>
              updatePrefs((prev) => ({
                ...prev,
                terminal: { ...prev.terminal, confirmDangerousCommands: e.target.checked },
              }))
            }
          />
          <span>{L("对高危破坏性命令（删除目录/强制重置）启用人工提示", "Prompt before dangerous destructive commands")}</span>
        </label>
      </section>
    ),
    subBottom: (
      <section className="paper-panel" data-testid="comp-panel-terminal-subbottom" style={{ display: "grid", gap: 8 }}>
        <span className="eyebrow" style={{ margin: 0 }}>{L("与工作流画布联动", "Workflow Integration")}</span>
        <div className="hint" style={{ lineHeight: 1.55 }}>
          {L("可在预制件工厂或画布中拖入「内置终端节点（builtin:terminal-shell）」，零 Token 成本运行构建、测试与 CLI 脚本。", "Drag the Built-in Terminal Node (builtin:terminal-shell) onto any workflow to run CLI builds/tests at zero LLM cost.")}
        </div>
      </section>
    ),
  };
}

export function CollabTableSettingsSlots(p: SimpleComponentPanelsProps) {
  const { L, prefs, updatePrefs } = p;
  return {
    main: (
      <section className="paper-panel" data-testid="comp-panel-collab-table-main" style={{ display: "grid", gap: 14 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <UiIcon name="database" size={16} />
            <span className="eyebrow" style={{ margin: 0 }}>{L("共享结构化协同数据表 · 总控", "Collaborative Structured Table · Master")}</span>
          </div>
          <span className={`tag ${prefs.collabTable.enabled ? "green" : ""}`}>
            {prefs.collabTable.enabled ? L("已启用", "Enabled") : L("已停用", "Disabled")}
          </span>
        </div>

        <label className="check-row" style={{ alignItems: "flex-start" }}>
          <input
            type="checkbox"
            data-testid="comp-collab-table-enabled-toggle"
            checked={prefs.collabTable.enabled}
            onChange={(e) => updatePrefs((prev) => ({ ...prev, collabTable: { ...prev.collabTable, enabled: e.target.checked } }))}
          />
          <span>
            <strong>{L("启用共享协同数据表（无需写 SQL，支持 CSV / JSONL 互通）", "Enable Collaborative Table (No-SQL, CSV & JSONL)")}</strong>
            <div className="hint" style={{ marginTop: 2 }}>
              {L("人类与多 Agent 共享工作区结构化表格，用于跟踪任务状态、产物链接与验收批注。", "Shared workspace table for humans and agents to track tasks, artifact links, and review notes.")}
            </div>
          </span>
        </label>

        <div className="field" style={{ margin: 0 }}>
          <label>{L("默认导出格式", "Default Export Format")}</label>
          <CalciteSelect
            testId="comp-collab-table-format"
            disabled={!prefs.collabTable.enabled}
            value={prefs.collabTable.defaultExportFormat}
            ariaLabel={L("选择协同表默认导出格式", "Select default export format")}
            onValueChange={(val) =>
              updatePrefs((prev) => ({
                ...prev,
                collabTable: { ...prev.collabTable, defaultExportFormat: val === "jsonl" ? "jsonl" : "csv" },
              }))
            }
            options={[
              { value: "csv", label: L("CSV（Excel / 表格软件通用）", "CSV (Spreadsheet compatible)") },
              { value: "jsonl", label: L("JSONL（适合脚本与 AI 批量消费）", "JSONL (Agent / pipeline friendly)") },
            ]}
          />
        </div>
      </section>
    ),
    subTop: (
      <section className="paper-panel" data-testid="comp-panel-collab-table-subtop" style={{ display: "grid", gap: 10 }}>
        <span className="eyebrow" style={{ margin: 0 }}>{L("显示密度", "Display Density")}</span>
        <label className="check-row">
          <input
            type="checkbox"
            disabled={!prefs.collabTable.enabled}
            checked={prefs.collabTable.compactRows}
            onChange={(e) => updatePrefs((prev) => ({ ...prev, collabTable: { ...prev.collabTable, compactRows: e.target.checked } }))}
          />
          <span>{L("使用紧凑行高显示更多记录", "Use compact row density")}</span>
        </label>
      </section>
    ),
    subBottom: (
      <section className="paper-panel" data-testid="comp-panel-collab-table-subbottom" style={{ display: "grid", gap: 8 }}>
        <span className="eyebrow" style={{ margin: 0 }}>{L("本地存储位置", "Local Storage")}</span>
        <div className="hint mono">{"<workspace>/.calcite/tables/*.json"}</div>
        <div className="hint">
          {L("同样支持作为「协同数据表节点（builtin:collab-table）」拖入画布向 AI 节点供数。", "Also available as the Collaborative Table Node (builtin:collab-table) on the workflow canvas.")}
        </div>
      </section>
    ),
  };
}
