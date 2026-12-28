/**
 * 终端网格左侧编排与设置侧栏（迁自 TerminalDock.tsx，U10 内部拆分）。
 */
import { CalciteSelect } from "../../components/CalciteUi.tsx";
import { UiIcon } from "../../components/icons.tsx";
import {
  TERMINAL_FONT_OPTIONS,
  TERMINAL_THEME_OPTIONS,
  createBlueprintCells,
  mergeBlueprintCells,
  splitBlueprintCell,
  type GridBlueprintCell,
  type TerminalGridPrefs,
  type TerminalShellId,
  type TerminalThemeId,
} from "../../lib/terminal-grid-model.ts";
import { QUICK_LAUNCH_COMMANDS } from "./terminal-dock-types.ts";

export function TerminalGridSidebar({
  L,
  designerRows,
  designerCols,
  hoverDim,
  setHoverDim,
  handlePickMatrixDim,
  blueprintCells,
  setBlueprintCells,
  selectedBlueprintIds,
  setSelectedBlueprintIds,
  toggleBlueprintSelect,
  canMergeSelected,
  canSplitSelected,
  gridBusy,
  applyBlueprintToActiveTab,
  createGridTabFromBlueprint,
  broadcastOpen,
  handleSendCommand,
  gridPrefs,
  updateGridPrefs,
}: {
  L: (zh: string, en: string) => string;
  designerRows: number;
  designerCols: number;
  hoverDim: { r: number; c: number } | null;
  setHoverDim: (dim: { r: number; c: number } | null) => void;
  handlePickMatrixDim: (r: number, c: number) => void;
  blueprintCells: GridBlueprintCell[];
  setBlueprintCells: (cells: GridBlueprintCell[]) => void;
  selectedBlueprintIds: string[];
  setSelectedBlueprintIds: (ids: string[]) => void;
  toggleBlueprintSelect: (id: string) => void;
  canMergeSelected: boolean;
  canSplitSelected: boolean;
  gridBusy: boolean;
  applyBlueprintToActiveTab: (rows: number, cols: number, bp: readonly GridBlueprintCell[], name?: string) => Promise<void>;
  createGridTabFromBlueprint: (rows: number, cols: number, bp: readonly GridBlueprintCell[], name?: string) => Promise<unknown>;
  broadcastOpen: boolean;
  handleSendCommand: (cmd: string, toAll: boolean) => Promise<void>;
  gridPrefs: TerminalGridPrefs;
  updateGridPrefs: (patch: Partial<TerminalGridPrefs>) => void;
}) {
  return (
    <aside className="tg-sidebar" data-testid="terminal-grid-sidebar">
      <div className="tg-card">
        <div className="tg-card-title">
          <span>{L("选择网格大小与合并", "Grid Matrix & Merge")}</span>
          <span className="mono">{designerRows}×{designerCols}</span>
        </div>
        <div className="tg-matrix-picker" onMouseLeave={() => setHoverDim(null)} data-testid="terminal-matrix-picker">
          {[1, 2, 3, 4].map((r) =>
            [1, 2, 3, 4].map((c) => {
              const activeR = hoverDim ? hoverDim.r : designerRows;
              const activeC = hoverDim ? hoverDim.c : designerCols;
              const inRange = r <= activeR && c <= activeC;
              return (
                <button
                  key={`${r}_${c}`}
                  type="button"
                  className={`tg-matrix-cell ${inRange ? "is-in-range" : ""}`}
                  aria-label={`${r}x${c}`}
                  onMouseEnter={() => setHoverDim({ r, c })}
                  onClick={() => handlePickMatrixDim(r, c)}
                />
              );
            }),
          )}
        </div>
        <div className="tg-matrix-dim">
          {(hoverDim ? hoverDim.r : designerRows)} × {(hoverDim ? hoverDim.c : designerCols)}
        </div>

        <div className="tg-blueprint-wrap">
          <div
            className="tg-blueprint-grid"
            style={{
              gridTemplateRows: `repeat(${designerRows}, 1fr)`,
              gridTemplateColumns: `repeat(${designerCols}, 1fr)`,
            }}
          >
            {blueprintCells.map((cell, idx) => {
              const selected = selectedBlueprintIds.includes(cell.id);
              const merged = cell.rowSpan > 1 || cell.colSpan > 1;
              return (
                <button
                  key={cell.id}
                  type="button"
                  className={`tg-blueprint-tile ${merged ? "is-merged" : ""} ${selected ? "is-selected" : ""}`}
                  style={{
                    gridRow: `${cell.row + 1} / span ${cell.rowSpan}`,
                    gridColumn: `${cell.col + 1} / span ${cell.colSpan}`,
                  }}
                  onClick={() => toggleBlueprintSelect(cell.id)}
                  title={L("点击选择单元格以合并或拆分", "Click to select cell for merge/split")}
                >
                  {idx + 1}
                </button>
              );
            })}
          </div>
          <div className="tg-blueprint-actions">
            <button
              type="button"
              className="tg-icon-btn"
              data-testid="terminal-blueprint-merge"
              disabled={!canMergeSelected}
              onClick={() => {
                const merged = mergeBlueprintCells(blueprintCells, selectedBlueprintIds);
                if (merged) {
                  setBlueprintCells(merged);
                  setSelectedBlueprintIds([]);
                }
              }}
            >
              <UiIcon name="merge" size={11} />
              <span>{L("合并", "Merge")}</span>
            </button>
            <button
              type="button"
              className="tg-icon-btn"
              data-testid="terminal-blueprint-split"
              disabled={!canSplitSelected}
              onClick={() => {
                const split = splitBlueprintCell(blueprintCells, selectedBlueprintIds[0]!);
                if (split) {
                  setBlueprintCells(split);
                  setSelectedBlueprintIds([]);
                }
              }}
            >
              <UiIcon name="split" size={11} />
              <span>{L("拆分", "Split")}</span>
            </button>
            <button
              type="button"
              className="tg-icon-btn"
              onClick={() => {
                setBlueprintCells(createBlueprintCells(designerRows, designerCols));
                setSelectedBlueprintIds([]);
              }}
            >
              <UiIcon name="rotate-ccw" size={11} />
              <span>{L("重置", "Reset")}</span>
            </button>
          </div>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
          <button
            type="button"
            className="tg-icon-btn is-active"
            data-testid="terminal-apply-grid-btn"
            disabled={gridBusy}
            onClick={() => void applyBlueprintToActiveTab(designerRows, designerCols, blueprintCells)}
          >
            <UiIcon name="play" size={10} />
            <span>{gridBusy ? L("创建中…", "Working…") : L("应用网格", "Apply Grid")}</span>
          </button>
          <button
            type="button"
            className="tg-icon-btn"
            data-testid="terminal-open-new-grid-btn"
            disabled={gridBusy}
            onClick={() => void createGridTabFromBlueprint(designerRows, designerCols, blueprintCells)}
          >
            <UiIcon name="plus" size={10} />
            <span>{L("新标签打开", "New Tab")}</span>
          </button>
        </div>
      </div>

      <div className="tg-card">
        <div className="tg-card-title">
          <span>{L("一键启动 CLI", "Quick Launch")}</span>
          <span>{broadcastOpen ? L("全部格", "All") : L("当前格", "Active")}</span>
        </div>
        <div className="tg-quick-chips">
          {QUICK_LAUNCH_COMMANDS.map((item) => (
            <button
              key={item.id}
              type="button"
              className="tg-quick-chip"
              onClick={() => void handleSendCommand(item.command, broadcastOpen)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      <div className="tg-card">
        <div className="tg-card-title">
          <span>{L("终端设置", "Terminal Settings")}</span>
          <UiIcon name="sliders" size={11} />
        </div>

        <div className="tg-setting-row">
          <span>{L("缩放", "Zoom")}</span>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            <button type="button" className="tg-icon-btn" onClick={() => updateGridPrefs({ zoomPct: Math.max(75, gridPrefs.zoomPct - 10) })}>
              <UiIcon name="minus" size={10} />
            </button>
            <span className="mono" style={{ minWidth: 38, textAlign: "center", color: "var(--text-1)" }}>
              {gridPrefs.zoomPct}%
            </span>
            <button type="button" className="tg-icon-btn" onClick={() => updateGridPrefs({ zoomPct: Math.min(160, gridPrefs.zoomPct + 10) })}>
              <UiIcon name="plus" size={10} />
            </button>
          </div>
        </div>

        <div className="tg-setting-row">
          <span>{L("默认 Shell", "Shell")}</span>
          <CalciteSelect
            testId="terminal-shell-select"
            value={gridPrefs.defaultShell}
            ariaLabel={L("选择默认终端 Shell", "Select default terminal shell")}
            onValueChange={(val) => updateGridPrefs({ defaultShell: val as TerminalShellId })}
            style={{ minWidth: 122 }}
            options={[
              { value: "powershell", label: "PowerShell" },
              { value: "cmd", label: "CMD" },
              { value: "bash", label: "Bash" },
            ]}
          />
        </div>

        <div className="tg-setting-row">
          <span>{L("终端画布", "Canvas")}</span>
          <CalciteSelect
            testId="terminal-theme-select"
            value={gridPrefs.themeId}
            ariaLabel={L("选择终端画布配色", "Select terminal canvas theme")}
            onValueChange={(val) => updateGridPrefs({ themeId: val as TerminalThemeId })}
            style={{ minWidth: 122 }}
            options={TERMINAL_THEME_OPTIONS.map((t) => ({ value: t.id, label: L(t.labelZh, t.labelEn) }))}
          />
        </div>

        <div className="tg-setting-row">
          <span>{L("字体", "Font")}</span>
          <CalciteSelect
            testId="terminal-font-select"
            value={gridPrefs.fontFamily}
            ariaLabel={L("选择终端字体", "Select terminal font")}
            onValueChange={(val) => updateGridPrefs({ fontFamily: val })}
            style={{ minWidth: 122 }}
            options={TERMINAL_FONT_OPTIONS.map((f) => ({ value: f.value, label: f.label }))}
          />
        </div>
      </div>
    </aside>
  );
}
