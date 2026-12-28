/**
 * Wave 8 · W8-2 朴实干净的画布右键菜单框架（零堆砌，只保留高频基础能力）。
 *
 * 按落点精准分为三类：
 * - 空白画布：快捷添加常用节点 / 一键排版 / 适配视图 / 打开编辑器；
 * - 节点：在编辑器中打开 / 聚焦 / 单跑 / 旋转端口 90° / 切换形态 / Pin / 复制 / 删除；
 * - 连线：切换语义 / 断开连线。
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { EdgeKind, ExecMode, NodeClassId, NodeShapeMode } from "../types.ts";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import { ElementIcon, UiIcon } from "./icons.tsx";

export type CanvasContextTarget =
  | { kind: "pane"; x: number; y: number; flowPoint: { x: number; y: number } }
  | {
      kind: "node";
      x: number;
      y: number;
      nodeUid: string;
      label: string;
      shape: NodeShapeMode;
      orientation: 0 | 90 | 180 | 270;
      pinned: boolean;
      execMode?: ExecMode;
      isExecutable?: boolean;
      isBoardNode?: boolean;
      hasImageMedia?: boolean;
      nodeClass?: NodeClassId;
      verifierMode?: "ai_verify" | "compare_picker";
      collapsed?: boolean;
      isChamber?: boolean;
      isChamberBus?: "in" | "out";
      inChamber?: boolean;
      selectedCount?: number;
    }
  | { kind: "edge"; x: number; y: number; edgeId: string; edgeKind: EdgeKind };

export interface CanvasContextMenuProps {
  target: CanvasContextTarget | null;
  onClose: () => void;
  onQuickAddNode: (prefabId: string, flowPoint: { x: number; y: number }) => void;
  onAutoLayout: () => void;
  onFitView: () => void;
  onOpenInspector?: (nodeUid: string) => void;
  onOpenEdgeInspector?: (edgeId: string) => void;
  onAddChamberPin?: (side: "in" | "out") => void;
  onPruneUnwiredChamberPins?: (side: "in" | "out") => void;
  onEnterChamber?: (nodeUid: string) => void;
  onWrapSelectionIntoChamber?: (nodeUid: string) => void;
  onSaveSelectionAsPack?: (nodeUid: string) => void;
  onSaveSelectionAsChamberPrefab?: (nodeUid: string) => void;
  onOpenEditor: (nodeUid?: string) => void;
  onAskAssistant?: (nodeUid?: string) => void;
  onAnnotateNodeImage?: (nodeUid: string) => void;
  onEditNodeDesign?: (nodeUid: string) => void;
  onFocusNode: (nodeUid: string) => void;
  onQuickRunNode: (nodeUid: string) => void;
  onResetSession?: (nodeUid: string) => void;
  onToggleCollapse?: (nodeUid: string) => void;
  onCreateGroup?: (nodeUid: string) => void;
  onRotateNode?: (nodeUid: string) => void;
  onRotatePorts?: (nodeUid: string) => void;
  onChangeNodeShape: (nodeUid: string, shape: NodeShapeMode) => void;
  onTogglePin: (nodeUid: string) => void;
  onToggleBypass?: (nodeUid: string) => void;
  onToggleMute?: (nodeUid: string) => void;
  onDuplicateNode: (nodeUid: string) => void;
  onDeleteNode: (nodeUid: string) => void;
  onUpdateEdgeKind: (edgeId: string, kind: EdgeKind) => void;
  onDeleteEdge: (edgeId: string) => void;
  onQuickAddRelayPair?: (flowPoint: { x: number; y: number }) => void;
  onInsertRerouteOnEdge?: (edgeId: string) => void;
  onSplitEdgeToRelayPair?: (edgeId: string) => void;
}

const NON_CODE_EDITOR_CLASSES: ReadonlySet<NodeClassId> = new Set([
  "delivery",
  "bundle_ops",
  "knowledge",
  "gate",
  "chamber",
  "media_image",
  "media_video",
  "wiring",
]);

const QUICK_ADD_WIRING_CHOICES: Array<{ kind: "prefab" | "relay_pair"; prefabId?: string; zh: string; en: string; testId: string }> = [
  { kind: "prefab", prefabId: "builtin:wiring-reroute", zh: "线头（过线折点）", en: "Reroute (Wire Bend)", testId: "ctx-add-wiring-reroute" },
  { kind: "prefab", prefabId: "builtin:wiring-hub", zh: "集线器（排线盒）", en: "Hub (Bus Splitter)", testId: "ctx-add-wiring-hub" },
  { kind: "relay_pair", zh: "传线盒组（收线 + 出线）", en: "Relay Pair (In + Out)", testId: "ctx-add-wiring-relay-pair" },
  { kind: "prefab", prefabId: "builtin:wiring-relay-out", zh: "出线盒（单独引出端）", en: "Relay Out (Receiver)", testId: "ctx-add-wiring-relay-out" },
];

const QUICK_ADD_CHOICES: Array<{ prefabId: string; zh: string; en: string }> = [
  { prefabId: "builtin:agent-llm-step", zh: "单步大脑 (LangGraph)", en: "LLM Step (LangGraph)" },
  { prefabId: "builtin:tool-node", zh: "工具执行节点 (0-LLM)", en: "ToolNode (0-LLM)" },
  { prefabId: "builtin:media-image", zh: "绘图节点", en: "Image Generator" },
  { prefabId: "builtin:engineer", zh: "代码工程师", en: "Code Engineer" },
  { prefabId: "builtin:script-js", zh: "自定义脚本", en: "Custom Script" },
  { prefabId: "builtin:source-board", zh: "手绘白板", en: "Whiteboard" },
  { prefabId: "builtin:source-media", zh: "参考图 / 媒体素材", en: "Media / Reference" },
  { prefabId: "builtin:sink-preview", zh: "画布预览卡", en: "Preview Card" },
];

export function CanvasContextMenu(props: CanvasContextMenuProps): ReactNode {
  const { target, onClose } = props;
  const [locale] = useLocale();
  const isZh = locale === "zh-CN";
  const L = (zh: string, en: string) => pickLocale(locale, zh, en);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [measuredPos, setMeasuredPos] = useState<{
    target: CanvasContextTarget;
    left: number;
    top: number;
  } | null>(null);

  useEffect(() => {
    if (!target) return;
    const onDown = (event: MouseEvent): void => {
      if (!menuRef.current?.contains(event.target as Node)) onClose();
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [target, onClose]);

  useLayoutEffect(() => {
    if (!target || !menuRef.current || typeof window === "undefined") {
      setMeasuredPos(null);
      return;
    }
    const rect = menuRef.current.getBoundingClientRect();
    const curVw = window.innerWidth;
    const curVh = window.innerHeight;
    const nextLeft = Math.max(8, Math.min(target.x, curVw - rect.width - 8));
    let nextTop = target.y;
    if (nextTop + rect.height > curVh - 8) {
      nextTop = Math.max(8, curVh - rect.height - 8);
    }
    if (nextTop < 8) nextTop = 8;
    setMeasuredPos((prev) =>
      prev && prev.target === target && prev.left === nextLeft && prev.top === nextTop
        ? prev
        : { target, left: nextLeft, top: nextTop },
    );
  }, [target]);

  if (!target || typeof document === "undefined") return null;

  const vw = typeof window !== "undefined" ? window.innerWidth : 1440;
  const vh = typeof window !== "undefined" ? window.innerHeight : 900;
  const menuW = 224;
  const estH = target.kind === "node" ? 490 : target.kind === "pane" ? 320 : 220;
  const estLeft = Math.max(8, Math.min(target.x, vw - menuW - 8));
  const estTop = Math.max(8, Math.min(target.y, vh - estH - 8));
  const left = measuredPos && measuredPos.target === target ? measuredPos.left : estLeft;
  const top = measuredPos && measuredPos.target === target ? measuredPos.top : estTop;

  const run = (fn: () => void): void => {
    onClose();
    fn();
  };
  const rotatePorts = props.onRotatePorts ?? props.onRotateNode;

  return createPortal(
    <div
      ref={menuRef}
      className="calcite-menu-content canvas-ctx-menu"
      data-testid="canvas-context-menu"
      data-context-kind={target.kind}
      role="menu"
      style={{
        position: "fixed",
        left,
        top,
        width: menuW,
        maxHeight: "calc(100vh - 16px)",
        overflowY: "auto",
        zIndex: 260,
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {target.kind === "pane" && (
        <>
          <div className="calcite-menu-label">{L("在此新建节点", "Add Node Here")}</div>
          {QUICK_ADD_CHOICES.map((item) => (
            <button
              key={item.prefabId}
              type="button"
              role="menuitem"
              className="calcite-menu-item ctx-btn"
              onClick={() => run(() => props.onQuickAddNode(item.prefabId, target.flowPoint))}
            >
              <span><UiIcon name="plus" size={10} /> {L(item.zh, item.en)}</span>
            </button>
          ))}
          <div className="calcite-menu-sep" />
          <div className="calcite-menu-label">{L("布线与理线", "Wiring & Routing")}</div>
          {QUICK_ADD_WIRING_CHOICES.map((item) => (
            <button
              key={item.testId}
              type="button"
              role="menuitem"
              className="calcite-menu-item ctx-btn"
              data-testid={item.testId}
              onClick={() =>
                run(() => {
                  if (item.kind === "relay_pair") {
                    if (props.onQuickAddRelayPair) props.onQuickAddRelayPair(target.flowPoint);
                    else props.onQuickAddNode("builtin:wiring-relay-in", target.flowPoint);
                  } else if (item.prefabId) {
                    props.onQuickAddNode(item.prefabId, target.flowPoint);
                  }
                })
              }
            >
              <span><UiIcon name="plus" size={10} /> {L(item.zh, item.en)}</span>
            </button>
          ))}
          <div className="calcite-menu-sep" />
          <button type="button" role="menuitem" className="calcite-menu-item ctx-btn" onClick={() => run(props.onAutoLayout)}>
            <span><UiIcon name="layout" size={11} /> {L("自动整理排版", "Auto Layout")}</span>
          </button>
          <button type="button" role="menuitem" className="calcite-menu-item ctx-btn" onClick={() => run(props.onFitView)}>
            <span><UiIcon name="maximize" size={11} /> {L("适配视图", "Fit View")}</span>
          </button>
          <button type="button" role="menuitem" className="calcite-menu-item ctx-btn" onClick={() => run(() => props.onOpenEditor())}>
            <span><UiIcon name="code" size={11} /> {L("打开详细编辑器", "Open Editor")}</span>
            <span className="calcite-menu-hint">Ctrl+E</span>
          </button>
          {props.onAskAssistant ? (
            <button
              type="button"
              role="menuitem"
              className="calcite-menu-item ctx-btn"
              data-testid="ctx-open-assistant"
              onClick={() => run(() => props.onAskAssistant?.())}
            >
              <span>{isZh ? <><UiIcon name="sparkles" size={11} /> 打开 AI 助手</> : <><UiIcon name="sparkles" size={11} /> Open AI Assistant</>}</span>
              <span className="calcite-menu-hint">Ctrl+I</span>
            </button>
          ) : null}
        </>
      )}

      {target.kind === "node" && target.isChamberBus && (
        <>
          <div className="calcite-menu-label">
            {target.isChamberBus === "in" ? L("子流程入口", "Subflow Input Bus") : L("子流程出口", "Subflow Output Bus")}
          </div>
          {props.onAddChamberPin ? (
            <button
              type="button"
              role="menuitem"
              className="calcite-menu-item ctx-btn"
              data-testid="ctx-bus-add-pin"
              onClick={() => run(() => props.onAddChamberPin?.(target.isChamberBus!))}
            >
              <span>
                <UiIcon name="plus" size={11} />{" "}
                {target.isChamberBus === "in" ? L("新增输入接口", "Add Input Pin") : L("新增输出接口", "Add Output Pin")}
              </span>
            </button>
          ) : null}
          {props.onPruneUnwiredChamberPins ? (
            <button
              type="button"
              role="menuitem"
              className="calcite-menu-item ctx-btn"
              data-testid="ctx-bus-prune-pins"
              onClick={() => run(() => props.onPruneUnwiredChamberPins?.(target.isChamberBus!))}
            >
              <span><UiIcon name="trash" size={11} /> {L("清理未连线接口", "Prune Unwired Pins")}</span>
            </button>
          ) : null}
          {props.onOpenInspector ? (
            <button
              type="button"
              role="menuitem"
              className="calcite-menu-item ctx-btn"
              data-testid="ctx-open-inspector"
              onClick={() => run(() => props.onOpenInspector?.(target.nodeUid))}
            >
              <span><UiIcon name="settings" size={11} /> {L("管理接口（改名 / 类型 / 删除）", "Manage Pins (Rename / Type / Delete)")}</span>
              <span className="calcite-menu-hint">{L("双击", "Dbl-Click")}</span>
            </button>
          ) : null}
          <div className="calcite-menu-sep" />
          {rotatePorts ? (
            <button
              type="button"
              role="menuitem"
              className="calcite-menu-item ctx-btn"
              data-testid="ctx-rotate-ports"
              onClick={() => run(() => rotatePorts(target.nodeUid))}
            >
              <span><UiIcon name="refresh" size={11} /> {L("顺时针旋转端口 90°", "Rotate Ports 90° CW")}</span>
              <span className="calcite-menu-hint">{target.orientation}°</span>
            </button>
          ) : null}
          <button
            type="button"
            role="menuitem"
            className="calcite-menu-item ctx-btn"
            data-testid="ctx-edit-node-design"
            onClick={() => run(() => props.onEditNodeDesign?.(target.nodeUid))}
          >
            <span><UiIcon name="sliders" size={11} /> {L("调整外观与接口", "Appearance & Ports")}</span>
          </button>
        </>
      )}

      {target.kind === "node" && !target.isChamberBus && (
        <>
          <div className="calcite-menu-label">{target.label}</div>
          {target.isChamber && props.onEnterChamber ? (
            <button
              type="button"
              role="menuitem"
              className="calcite-menu-item ctx-btn"
              data-testid="ctx-enter-chamber"
              onClick={() => run(() => props.onEnterChamber?.(target.nodeUid))}
            >
              <span><ElementIcon name="chamber" size={12} /> {L("进入子流程", "Enter Subflow")}</span>
              <span className="calcite-menu-hint">{L("双击", "Dbl-Click")}</span>
            </button>
          ) : null}
          {props.onOpenInspector ? (
            <button
              type="button"
              role="menuitem"
              className="calcite-menu-item ctx-btn"
              data-testid="ctx-open-inspector"
              onClick={() => run(() => props.onOpenInspector?.(target.nodeUid))}
            >
              <span><UiIcon name="settings" size={11} /> {L("节点属性与配置", "Node Properties")}</span>
              <span className="calcite-menu-hint">{target.isChamber ? L("属性", "Inspect") : L("双击", "Dbl-Click")}</span>
            </button>
          ) : null}
          {!target.isChamberBus && props.onWrapSelectionIntoChamber ? (
            <button
              type="button"
              role="menuitem"
              className="calcite-menu-item ctx-btn"
              data-testid="ctx-wrap-chamber"
              onClick={() => run(() => props.onWrapSelectionIntoChamber?.(target.nodeUid))}
            >
              <span><ElementIcon name="chamber" size={12} /> {L("打包为子流程", "Wrap into Subflow")}</span>
              {(target.selectedCount ?? 1) > 1 ? (
                <span className="calcite-menu-hint">{L(`${target.selectedCount} 节点`, `${target.selectedCount} nodes`)}</span>
              ) : null}
            </button>
          ) : null}
          {!target.isChamberBus && props.onSaveSelectionAsPack ? (
            <button
              type="button"
              role="menuitem"
              className="calcite-menu-item ctx-btn"
              data-testid="ctx-save-as-pack"
              onClick={() => run(() => props.onSaveSelectionAsPack?.(target.nodeUid))}
            >
              <span><ElementIcon name="package" size={12} /> {L("存为节点包（进工厂）", "Save as Node Pack")}</span>
              {(target.selectedCount ?? 1) > 1 ? (
                <span className="calcite-menu-hint">{L(`${target.selectedCount} 节点`, `${target.selectedCount} nodes`)}</span>
              ) : null}
            </button>
          ) : null}
          {!target.isChamberBus && props.onSaveSelectionAsChamberPrefab ? (
            <button
              type="button"
              role="menuitem"
              className="calcite-menu-item ctx-btn"
              data-testid="ctx-save-as-chamber-prefab"
              onClick={() => run(() => props.onSaveSelectionAsChamberPrefab?.(target.nodeUid))}
            >
              <span><ElementIcon name="chamber" size={12} /> {L("存为子流程预制件（进工厂）", "Save as Subflow Prefab")}</span>
              {(target.selectedCount ?? 1) > 1 ? (
                <span className="calcite-menu-hint">{L(`${target.selectedCount} 节点`, `${target.selectedCount} nodes`)}</span>
              ) : null}
            </button>
          ) : null}
          {target.hasImageMedia && props.onAnnotateNodeImage ? (
            <button type="button" role="menuitem" className="calcite-menu-item ctx-btn" onClick={() => run(() => props.onAnnotateNodeImage?.(target.nodeUid))}>
              <span><UiIcon name="pen-tool" size={11} /> {L("圈画标注", "Annotate Image")}</span>
            </button>
          ) : null}
          {(!target.nodeClass || !NON_CODE_EDITOR_CLASSES.has(target.nodeClass) || target.isBoardNode || target.hasImageMedia) ? (
            <button
              type="button"
              role="menuitem"
              className="calcite-menu-item ctx-btn"
              data-testid="ctx-open-editor"
              onClick={() => run(() => props.onOpenEditor(target.nodeUid))}
            >
              <span>
                {target.isBoardNode ? (
                  <><UiIcon name="pen-tool" size={11} /> {L("打开白板", "Open Whiteboard")}</>
                ) : target.hasImageMedia ? (
                  <><UiIcon name="image" size={11} /> {L("在图片工作室编辑", "Edit in Image Studio")}</>
                ) : (
                  <><UiIcon name="edit" size={11} /> {L("在编辑器中打开", "Open in Editor")}</>
                )}
              </span>
              <span className="calcite-menu-hint">Ctrl+E</span>
            </button>
          ) : null}
          {typeof props.onFocusNode === "function" ? (
            <button
              type="button"
              role="menuitem"
              className="calcite-menu-item ctx-btn"
              data-testid="ctx-focus-node"
              onClick={() => run(() => props.onFocusNode(target.nodeUid))}
            >
              <span><UiIcon name="focus" size={11} /> {L("聚焦大窗编辑", "Focus Edit")}</span>
            </button>
          ) : null}
          {props.onAskAssistant ? (
            <button
              type="button"
              role="menuitem"
              className="calcite-menu-item ctx-btn"
              data-testid="ctx-ask-assistant"
              onClick={() => run(() => props.onAskAssistant?.(target.nodeUid))}
            >
              <span>{isZh ? <><UiIcon name="sparkles" size={11} /> 问 AI 助手（分析/调优）</> : <><UiIcon name="sparkles" size={11} /> Ask AI Assistant</>}</span>
            </button>
          ) : null}
          {target.isExecutable !== false && target.nodeClass !== "resource" ? (
            <button
              type="button"
              role="menuitem"
              className="calcite-menu-item ctx-btn"
              data-testid="ctx-quick-run"
              onClick={() => run(() => props.onQuickRunNode(target.nodeUid))}
            >
              <span><UiIcon name="play" size={11} /> {L("单跑此节点", "Run This Node")}</span>
            </button>
          ) : null}
          {(target.nodeClass === "agent" || (target.nodeClass === "verifier" && target.verifierMode !== "compare_picker")) &&
          props.onResetSession ? (
            <button
              type="button"
              role="menuitem"
              className="calcite-menu-item ctx-btn"
              data-testid="ctx-reset-session"
              onClick={() => run(() => props.onResetSession?.(target.nodeUid))}
            >
              <span><UiIcon name="rotate-ccw" size={11} /> {L("重置 AI 对话记忆", "Reset AI Memory")}</span>
            </button>
          ) : null}
          <div className="calcite-menu-sep" />
          {props.onToggleCollapse ? (
            <button
              type="button"
              role="menuitem"
              className="calcite-menu-item ctx-btn"
              data-testid="ctx-toggle-collapse"
              onClick={() => run(() => props.onToggleCollapse?.(target.nodeUid))}
            >
              <span>
                {target.collapsed ? (
                  <><UiIcon name="chevron-right" size={11} /> {L("展开节点", "Expand Node")}</>
                ) : (
                  <><UiIcon name="chevron-down" size={11} /> {L("折叠节点", "Collapse Node")}</>
                )}
              </span>
            </button>
          ) : null}
          {!target.inChamber && props.onCreateGroup ? (
            <button
              type="button"
              role="menuitem"
              className="calcite-menu-item ctx-btn"
              data-testid="ctx-create-group"
              onClick={() => run(() => props.onCreateGroup?.(target.nodeUid))}
            >
              <span><UiIcon name="folder-plus" size={11} /> {L("设为阶段分组", "Group Selection")}</span>
              {(target.selectedCount ?? 1) > 1 ? (
                <span className="calcite-menu-hint">{L(`${target.selectedCount} 节点`, `${target.selectedCount} nodes`)}</span>
              ) : null}
            </button>
          ) : null}
          {rotatePorts ? (
            <button
              type="button"
              role="menuitem"
              className="calcite-menu-item ctx-btn"
              data-testid="ctx-rotate-ports"
              onClick={() => run(() => rotatePorts(target.nodeUid))}
            >
              <span><UiIcon name="refresh" size={11} /> {L("顺时针旋转端口 90°", "Rotate Ports 90° CW")}</span>
              <span className="calcite-menu-hint">{target.orientation}°</span>
            </button>
          ) : null}
          <button
            type="button"
            role="menuitem"
            className="calcite-menu-item ctx-btn"
            data-testid="ctx-edit-node-design"
            onClick={() => run(() => props.onEditNodeDesign?.(target.nodeUid))}
          >
            <span><UiIcon name="sliders" size={11} /> {L("调整外观与接口", "Appearance & Ports")}</span>
          </button>
          <div className="calcite-menu-sep" />
          {target.isExecutable !== false && target.nodeClass !== "resource" ? (
            <button
              type="button"
              role="menuitem"
              className="calcite-menu-item ctx-btn"
              data-testid="ctx-toggle-pin"
              onClick={() => run(() => props.onTogglePin(target.nodeUid))}
            >
              <span>{target.pinned ? L("取消锁定结果", "Unpin Output") : L("锁定当前结果", "Pin Output")}</span>
            </button>
          ) : null}
          {target.nodeClass !== "wiring" && props.onToggleBypass ? (
            <button
              type="button"
              role="menuitem"
              className="calcite-menu-item ctx-btn"
              data-testid="ctx-toggle-bypass"
              onClick={() => run(() => props.onToggleBypass?.(target.nodeUid))}
            >
              <span>
                <UiIcon name={target.execMode === "bypass" ? "check" : "step-forward"} size={11} />{" "}
                {target.execMode === "bypass" ? L("取消旁路", "Disable Bypass") : L("旁路（直通跳过）", "Bypass (Pass Through)")}
              </span>
              <span className="calcite-menu-hint">Ctrl+B</span>
            </button>
          ) : null}
          {target.nodeClass !== "wiring" && props.onToggleMute ? (
            <button
              type="button"
              role="menuitem"
              className="calcite-menu-item ctx-btn"
              data-testid="ctx-toggle-mute"
              onClick={() => run(() => props.onToggleMute?.(target.nodeUid))}
            >
              <span>
                <UiIcon name={target.execMode === "mute" ? "check" : "eye-off"} size={11} />{" "}
                {target.execMode === "mute" ? L("取消静音", "Unmute Node") : L("静音（阻断执行）", "Mute (Disable)")}
              </span>
            </button>
          ) : null}
          {!target.isChamberBus ? (
            <>
              <button type="button" role="menuitem" className="calcite-menu-item ctx-btn" onClick={() => run(() => props.onDuplicateNode(target.nodeUid))}>
                <span>{L("复制此节点", "Duplicate Node")}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="calcite-menu-item ctx-btn danger"
                data-testid="ctx-delete-node"
                onClick={() => run(() => props.onDeleteNode(target.nodeUid))}
              >
                <span>
                  {target.inChamber
                    ? (target.selectedCount ?? 1) > 1
                      ? L(`删除 ${target.selectedCount} 个步骤`, `Delete ${target.selectedCount} Steps`)
                      : L("删除此步骤", "Delete Step")
                    : (target.selectedCount ?? 1) > 1
                      ? L(`删除 ${target.selectedCount} 个节点`, `Delete ${target.selectedCount} Nodes`)
                      : L("删除节点", "Delete Node")}
                </span>
              </button>
            </>
          ) : null}
        </>
      )}

      {target.kind === "edge" && (
        <>
          {props.onOpenEdgeInspector ? (
            <>
              <button
                type="button"
                role="menuitem"
                className="calcite-menu-item ctx-btn"
                data-testid="ctx-edge-open-inspector"
                onClick={() => run(() => props.onOpenEdgeInspector?.(target.edgeId))}
              >
                <span><UiIcon name="sliders" size={11} /> {L("编辑连线与回环策略", "Edit Edge & Loop Policy")}</span>
              </button>
              <div className="calcite-menu-sep" />
            </>
          ) : null}
          <div className="calcite-menu-label">{L("连线关系", "Edge Kind")}</div>
          {([
            ["required", "正常流转", "Required Flow"],
            ["optional", "可选参考", "Optional Context"],
            ["conditional", "条件路由", "Conditional Route"],
            ["return", "回环重入", "Return Loop"],
            ["reject", "打回重做", "Reject / Rework"],
            ["error", "出错时走这里", "On Error"],
          ] as const).map(([kind, zh, en]) => {
            const label = L(zh, en);
            return (
              <button
                key={kind}
                type="button"
                role="menuitem"
                className="calcite-menu-item ctx-btn"
                onClick={() => run(() => props.onUpdateEdgeKind(target.edgeId, kind))}
              >
                <span>{target.edgeKind === kind ? <><UiIcon name="check" size={10} /> {label}</> : label}</span>
              </button>
            );
          })}
          <div className="calcite-menu-sep" />
          <div className="calcite-menu-label">{L("快速理线", "Quick Routing")}</div>
          {props.onInsertRerouteOnEdge ? (
            <button
              type="button"
              role="menuitem"
              className="calcite-menu-item ctx-btn"
              data-testid="ctx-edge-insert-reroute"
              onClick={() => run(() => props.onInsertRerouteOnEdge?.(target.edgeId))}
            >
              <span>{L("在线上插入线头（折点）", "Insert Reroute Node")}</span>
            </button>
          ) : null}
          {props.onSplitEdgeToRelayPair ? (
            <button
              type="button"
              role="menuitem"
              className="calcite-menu-item ctx-btn"
              data-testid="ctx-edge-split-relay"
              onClick={() => run(() => props.onSplitEdgeToRelayPair?.(target.edgeId))}
            >
              <span>{L("转为传线盒对（无线传送）", "Convert to Relay Pair")}</span>
            </button>
          ) : null}
          <div className="calcite-menu-sep" />
          <button type="button" role="menuitem" className="calcite-menu-item ctx-btn danger" onClick={() => run(() => props.onDeleteEdge(target.edgeId))}>
            <span>{L("断开连线", "Delete Edge")}</span>
          </button>
        </>
      )}
    </div>,
    document.body,
  ) as unknown as ReactNode;
}
