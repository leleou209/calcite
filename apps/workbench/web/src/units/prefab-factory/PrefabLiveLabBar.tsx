/**
 * Prefab Factory 2.0 · 舞台顶部精简 36px 单行下拉实验室条（零按钮堆砌、零 1280px 裁切）。
 */
import type { ExecMode, GridSymmetryMode, PortOverflowMode } from "../../types.ts";
import type { FlowRunState } from "../../lib/flow-graph.ts";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import { CalciteMenu, CalciteSelect, type CalciteMenuItem } from "../../components/CalciteUi.tsx";
import { UiIcon } from "../../components/icons.tsx";
import type { StageGeometryTool } from "./StageGeometryEditorOverlay.tsx";

export type FactoryLabViewMode = "shaded" | "clay" | "split";

export interface PrefabLiveLabBarProps {
  readonly locale: LocaleId;
  readonly labViewMode: FactoryLabViewMode;
  readonly setLabViewMode: (v: FactoryLabViewMode) => void;
  readonly labRunState: FlowRunState;
  readonly setLabRunState: (v: FlowRunState) => void;
  readonly labSelected: boolean;
  readonly setLabSelected: (fn: (prev: boolean) => boolean) => void;
  readonly labExecMode: ExecMode;
  readonly setLabExecMode: (fn: (prev: ExecMode) => ExecMode) => void;
  readonly labCollapsed: boolean;
  readonly setLabCollapsed: (fn: (prev: boolean) => boolean) => void;
  readonly labShowSimWires: boolean;
  readonly setLabShowSimWires: (fn: (prev: boolean) => boolean) => void;
  readonly labExtraInPorts: number;
  readonly setLabExtraInPorts: (fn: (prev: number) => number) => void;
  readonly labExtraOutPorts?: number;
  readonly setLabExtraOutPorts?: (fn: (prev: number) => number) => void;
  readonly onQuickAddPort?: (side: "in" | "out") => void;
  readonly isWeldedMode?: boolean;
  readonly onConvertToFreeform?: () => void;
  readonly hasLabValueOverrides?: boolean;
  readonly onApplyLabValuesAsDefaults?: () => void;
  readonly stageTool?: StageGeometryTool;
  readonly setStageTool?: (tool: StageGeometryTool) => void;
  readonly stageSnapStep?: 0.5 | 1;
  readonly setStageSnapStep?: (step: 0.5 | 1) => void;
  readonly activeSymmetry?: GridSymmetryMode;
  readonly onSetSymmetry?: (sym: GridSymmetryMode) => void;
  readonly activeOverflowMode?: PortOverflowMode;
  readonly onSetOverflowMode?: (mode: PortOverflowMode) => void;
  readonly onResetCustomShape?: () => void;
}

export function PrefabLiveLabBar({
  locale, labViewMode, setLabViewMode, labRunState, setLabRunState, labSelected, setLabSelected,
  labExecMode, setLabExecMode, labCollapsed, setLabCollapsed, labShowSimWires, setLabShowSimWires,
  labExtraInPorts, setLabExtraInPorts, labExtraOutPorts = 0, setLabExtraOutPorts, onQuickAddPort,
  isWeldedMode = false, onConvertToFreeform, hasLabValueOverrides = false, onApplyLabValuesAsDefaults,
  stageTool = "select", setStageTool, stageSnapStep = 0.5, setStageSnapStep,
  activeSymmetry = "none", onSetSymmetry, activeOverflowMode = "elongate_then_scroll", onSetOverflowMode,
  onResetCustomShape,
}: PrefabLiveLabBarProps) {
  const activeSimCount =
    (labSelected ? 1 : 0) + (labCollapsed ? 1 : 0) + (labExecMode !== "active" ? 1 : 0) +
    (labShowSimWires ? 1 : 0) + (labExtraInPorts > 0 ? 1 : 0) + (labExtraOutPorts > 0 ? 1 : 0);

  const sculptItems: CalciteMenuItem[] = [];
  if (setStageSnapStep) {
    sculptItems.push(
      { kind: "label", key: "lbl-snap", label: pickLocale(locale, "坐标吸附", "Grid Snap") },
      { key: "snap-half", label: pickLocale(locale, "半格吸附 (0.5)", "Half Grid (0.5)"), icon: stageSnapStep === 0.5 ? <UiIcon name="check" size={11} /> : undefined, testId: "pf-lab-snap-half", keepOpen: true, onSelect: () => setStageSnapStep(0.5) },
      { key: "snap-full", label: pickLocale(locale, "整格吸附 (1.0)", "Full Grid (1.0)"), icon: stageSnapStep === 1 ? <UiIcon name="check" size={11} /> : undefined, testId: "pf-lab-snap-full", keepOpen: true, onSelect: () => setStageSnapStep(1) },
    );
  }
  if (onSetSymmetry) {
    if (sculptItems.length > 0) sculptItems.push({ kind: "separator", key: "sep-sym" });
    sculptItems.push(
      { kind: "label", key: "lbl-sym", label: pickLocale(locale, "拖点对称联动", "Symmetry") },
      ...([["none", "无对称", "Off"], ["horizontal", "左右对称", "Horizontal"], ["vertical", "上下对称", "Vertical"], ["both", "四向对称", "Both"]] as const).map(([sym, zh, en]) => ({
        key: `sym-${sym}`,
        label: pickLocale(locale, zh, en),
        icon: activeSymmetry === sym ? <UiIcon name="check" size={11} /> : undefined,
        testId: `pf-lab-sym-${sym}`,
        keepOpen: true,
        onSelect: () => onSetSymmetry(sym),
      })),
    );
  }
  if (onSetOverflowMode) {
    if (sculptItems.length > 0) sculptItems.push({ kind: "separator", key: "sep-overflow" });
    sculptItems.push(
      { kind: "label", key: "lbl-overflow", label: pickLocale(locale, "多端口溢出策略", "Port Overflow") },
      ...(
        [
          ["elongate_then_scroll", "延长后滚轮省略", "Elongate -> Scroll"],
          ["elongate", "居中上下延长", "Centered Elongate"],
          ["scroll", "始终滚轮 + 省略槽", "Always Scroll + Ellipsis"],
          ["category_fold", "按分类折叠展开", "Fold by Category"],
        ] as const
      ).map(([mode, zh, en]) => ({
        key: `ovf-${mode}`,
        label: pickLocale(locale, zh, en),
        icon: activeOverflowMode === mode ? <UiIcon name="check" size={11} /> : undefined,
        testId: `pf-lab-overflow-${mode}`,
        keepOpen: true,
        onSelect: () => onSetOverflowMode(mode),
      })),
    );
  }
  if (isWeldedMode && onConvertToFreeform) {
    if (sculptItems.length > 0) sculptItems.push({ kind: "separator", key: "sep-freeform" });
    sculptItems.push({
      key: "convert-freeform",
      label: pickLocale(locale, "转为自由轮廓（可撤销）", "Convert to Freeform (Undoable)"),
      icon: <UiIcon name="shapes" size={11} />,
      testId: "pf-lab-convert-freeform",
      onSelect: onConvertToFreeform,
    });
  }
  if (onResetCustomShape) {
    if (sculptItems.length > 0) sculptItems.push({ kind: "separator", key: "sep-reset" });
    sculptItems.push({
      key: "reset-shape",
      label: pickLocale(locale, "还原默认图形", "Reset Default Shape"),
      danger: true,
      testId: "pf-lab-reset-shape",
      onSelect: onResetCustomShape,
    });
  }

  const addPortItems: CalciteMenuItem[] = onQuickAddPort
    ? [
        { key: "quick-add-in", label: pickLocale(locale, "添加输入端口", "Add Input Port"), icon: <UiIcon name="plus" size={11} />, testId: "pf-lab-add-in-port", onSelect: () => onQuickAddPort("in") },
        { key: "quick-add-out", label: pickLocale(locale, "添加输出端口", "Add Output Port"), icon: <UiIcon name="plus" size={11} />, testId: "pf-lab-add-out-port", onSelect: () => onQuickAddPort("out") },
      ]
    : [];

  const stressSummary = setLabExtraOutPorts
    ? pickLocale(locale, `弹性压测槽位 (+${labExtraInPorts}入/+${labExtraOutPorts}出)`, `Stress Ports (+${labExtraInPorts} in / +${labExtraOutPorts} out)`)
    : pickLocale(locale, `弹性压测槽位 (+${labExtraInPorts})`, `Stress Ports (+${labExtraInPorts})`);

  const simItems: CalciteMenuItem[] = [
    { kind: "label", key: "lbl-sim-state", label: pickLocale(locale, "节点表现", "Node Presentation") },
    { key: "sim-selected", label: pickLocale(locale, "选中高亮态", "Selected State"), icon: labSelected ? <UiIcon name="check" size={11} /> : undefined, testId: "pf-lab-toggle-selected", keepOpen: true, onSelect: () => setLabSelected((v) => !v) },
    { key: "sim-collapsed", label: pickLocale(locale, "折叠收缩态", "Collapsed State"), icon: labCollapsed ? <UiIcon name="check" size={11} /> : undefined, testId: "pf-lab-toggle-collapsed", keepOpen: true, onSelect: () => setLabCollapsed((v) => !v) },
    { key: "sim-bypass", label: "Bypass", hint: pickLocale(locale, "跳过", "Skip"), icon: labExecMode === "bypass" ? <UiIcon name="check" size={11} /> : undefined, testId: "pf-lab-toggle-bypass", keepOpen: true, onSelect: () => setLabExecMode((m) => (m === "bypass" ? "active" : "bypass")) },
    { key: "sim-mute", label: "Mute", hint: pickLocale(locale, "静音", "Silent"), icon: labExecMode === "mute" ? <UiIcon name="check" size={11} /> : undefined, testId: "pf-lab-toggle-mute", keepOpen: true, onSelect: () => setLabExecMode((m) => (m === "mute" ? "active" : "mute")) },
    { key: "sim-wires", label: pickLocale(locale, "模拟连线", "Simulated Wires"), icon: labShowSimWires ? <UiIcon name="check" size={11} /> : undefined, testId: "pf-lab-toggle-wires", keepOpen: true, onSelect: () => setLabShowSimWires((v) => !v) },
    { kind: "separator", key: "sep-ports" },
    { kind: "label", key: "lbl-ports", label: stressSummary },
    { key: "sim-port-inc", label: pickLocale(locale, "增加输入槽", "Add Input Slot"), icon: <UiIcon name="plus" size={11} />, disabled: labExtraInPorts >= 10, testId: "pf-lab-sim-port-inc", keepOpen: true, onSelect: () => setLabExtraInPorts((n) => Math.min(10, n + 1)) },
    { key: "sim-port-dec", label: pickLocale(locale, "减少输入槽", "Remove Input Slot"), icon: <UiIcon name="minus" size={11} />, disabled: labExtraInPorts <= 0, testId: "pf-lab-sim-port-dec", keepOpen: true, onSelect: () => setLabExtraInPorts((n) => Math.max(0, n - 1)) },
    ...(setLabExtraOutPorts
      ? ([
          { key: "sim-out-inc", label: pickLocale(locale, "增加输出槽", "Add Output Slot"), icon: <UiIcon name="plus" size={11} />, disabled: labExtraOutPorts >= 10, testId: "pf-lab-sim-out-inc", keepOpen: true, onSelect: () => setLabExtraOutPorts((n) => Math.min(10, n + 1)) },
          { key: "sim-out-dec", label: pickLocale(locale, "减少输出槽", "Remove Output Slot"), icon: <UiIcon name="minus" size={11} />, disabled: labExtraOutPorts <= 0, testId: "pf-lab-sim-out-dec", keepOpen: true, onSelect: () => setLabExtraOutPorts((n) => Math.max(0, n - 1)) },
        ] as CalciteMenuItem[])
      : []),
    {
      key: "sim-stress-6",
      label: pickLocale(locale, "一键 +6 槽压测", "Stress +6 Slots"),
      icon: <UiIcon name="zap" size={11} />,
      disabled: labExtraInPorts >= 10 && (!setLabExtraOutPorts || labExtraOutPorts >= 10),
      testId: "pf-lab-sim-stress-6",
      keepOpen: true,
      onSelect: () => {
        setLabExtraInPorts((n) => Math.min(10, n + 6));
        setLabExtraOutPorts?.((n) => Math.min(10, n + 6));
      },
    },
    {
      key: "sim-port-clear",
      label: pickLocale(locale, "清空模拟槽", "Clear Stress Slots"),
      icon: <UiIcon name="rotate-ccw" size={11} />,
      disabled: labExtraInPorts === 0 && labExtraOutPorts === 0,
      testId: "pf-lab-sim-port-clear",
      keepOpen: true,
      onSelect: () => {
        setLabExtraInPorts(() => 0);
        setLabExtraOutPorts?.(() => 0);
      },
    },
    ...(hasLabValueOverrides && onApplyLabValuesAsDefaults
      ? ([
          { kind: "separator", key: "sep-apply-defaults" },
          { key: "sim-apply-defaults", label: pickLocale(locale, "将试调值设为默认", "Apply Lab Values as Defaults"), icon: <UiIcon name="check" size={11} />, testId: "pf-lab-apply-defaults-item", onSelect: onApplyLabValuesAsDefaults },
        ] as CalciteMenuItem[])
      : []),
  ];

  const isEditMode = stageTool !== "interact";

  return (
    <div className="pf-lab-bar" data-testid="pf-live-lab-bar" data-stage-mode={isEditMode ? "edit" : "interact"} onPointerDown={(e) => e.stopPropagation()}>
      <div className="pf-lab-group">
        {setStageTool && (
          <CalciteSelect
            compact
            className={`pf-lab-select${isEditMode ? " is-edit-mode" : ""}`}
            data-testid="pf-lab-tool-select"
            ariaLabel={pickLocale(locale, "舞台模式", "Stage Mode")}
            value={stageTool}
            options={[
              { value: "interact", label: pickLocale(locale, "互动预览", "Interact"), hint: "I", icon: <UiIcon name="hand" size={11} /> },
              { value: "select", label: pickLocale(locale, "编辑塑形", "Edit Shape"), hint: "E", icon: <UiIcon name="edit" size={11} /> },
              { value: "pen", label: pickLocale(locale, "连线画形", "Pen Draw"), hint: "P", icon: <UiIcon name="shapes" size={11} /> },
            ]}
            onValueChange={(v) => setStageTool(v as StageGeometryTool)}
          />
        )}

        {isEditMode && sculptItems.length > 0 && (
          <CalciteMenu
            align="start"
            testId="pf-lab-sculpt-menu"
            items={sculptItems}
            trigger={
              <button type="button" className="pf-lab-btn" data-testid="pf-lab-sculpt-menu-btn">
                {pickLocale(locale, "塑形", "Sculpt")} <UiIcon name="chevron-down" size={10} />
              </button>
            }
          />
        )}

        {isEditMode && addPortItems.length > 0 && (
          <CalciteMenu
            align="start"
            testId="pf-lab-add-port-menu"
            items={addPortItems}
            trigger={
              <button type="button" className="pf-lab-btn" data-testid="pf-lab-add-port-menu-btn">
                <UiIcon name="plus" size={11} /> {pickLocale(locale, "端口", "Port")} <UiIcon name="chevron-down" size={10} />
              </button>
            }
          />
        )}
      </div>

      <div className="pf-lab-group">
        {hasLabValueOverrides && onApplyLabValuesAsDefaults && (
          <button
            type="button"
            className="pf-lab-btn is-active"
            data-testid="pf-lab-apply-defaults-btn"
            title={pickLocale(locale, "将当前试调值写回为预制件默认值", "Save current lab control values as prefab defaults")}
            onClick={onApplyLabValuesAsDefaults}
          >
            <UiIcon name="check" size={11} /> {pickLocale(locale, "将试调值设为默认", "Set Defaults")}
          </button>
        )}

        <CalciteSelect
          compact
          className="pf-lab-select"
          data-testid="pf-lab-pass-select"
          ariaLabel={pickLocale(locale, "视图通道", "Render Pass")}
          value={labViewMode}
          options={[
            { value: "shaded", label: pickLocale(locale, "渲染", "Shaded"), icon: <UiIcon name="eye" size={11} /> },
            { value: "clay", label: pickLocale(locale, "白模", "Clay"), icon: <UiIcon name="eye" size={11} /> },
            { value: "split", label: pickLocale(locale, "双屏", "Split"), icon: <UiIcon name="split" size={11} /> },
          ]}
          onValueChange={(v) => setLabViewMode(v as FactoryLabViewMode)}
        />

        <CalciteSelect
          compact
          className="pf-lab-select"
          data-testid="pf-lab-state-select"
          ariaLabel={pickLocale(locale, "演示状态", "Run State")}
          value={labRunState}
          options={[
            { value: "ready", label: pickLocale(locale, "空闲", "Idle"), icon: <UiIcon name="activity" size={11} /> },
            { value: "running", label: pickLocale(locale, "运行中", "Running"), icon: <UiIcon name="activity" size={11} /> },
            { value: "waiting", label: pickLocale(locale, "等待", "Waiting"), icon: <UiIcon name="activity" size={11} /> },
            { value: "complete", label: pickLocale(locale, "完成", "Done"), icon: <UiIcon name="activity" size={11} /> },
            { value: "failed", label: pickLocale(locale, "失败", "Failed"), icon: <UiIcon name="activity" size={11} /> },
          ]}
          onValueChange={(v) => setLabRunState(v as FlowRunState)}
        />

        <CalciteMenu
          align="end"
          testId="pf-lab-sim-menu"
          items={simItems}
          trigger={
            <button
              type="button"
              className={`pf-lab-btn${activeSimCount > 0 ? " is-active" : ""}`}
              data-testid="pf-lab-sim-menu-btn"
            >
              {pickLocale(locale, "模拟", "Simulate")}
              {activeSimCount > 0 ? ` (${activeSimCount})` : ""} <UiIcon name="chevron-down" size={10} />
            </button>
          }
        />
      </div>
    </div>
  );
}
