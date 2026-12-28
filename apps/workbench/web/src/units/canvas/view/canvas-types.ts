/**
 * U04 Layer 5 · Public & internal canvas view types, constants, and shared token aliases.
 */
import type { Node as XYNode } from "@xyflow/react";
import type { DaemonTransport } from "../../../api/transport.ts";
import type { CalciteFlowNodeData } from "../../../components/CalciteFlowNode.tsx";
import type { HitlAnswer } from "../../../components/HitlOverlayCard.tsx";
import type { WiringFlowNodeType } from "../../../components/WiringFlowNodes.tsx";
import type { InteractionStore } from "../../../store/interaction-store.ts";
import type { LayoutStore } from "../../../store/layout-store.ts";
import type { ServerTruthState } from "../../../store/server-truth.ts";
import type { MediaAttachment, Prefab, RunStatus, RunView, SlotMeta, Topology } from "../../../types.ts";
import type { RelayPortalArcGeometry } from "../../../lib/wiring-ui.ts";
import { CATEGORY_COLORS, type FlowNodeData } from "../../../lib/flow-graph.ts";
import type { CanvasOverlayContribution } from "../overlays/CanvasOverlaySlot.tsx";

/**
 * FlowCanvas 实际消费的后端状态切片：App 只传这个切片并保持引用稳定，
 * 诊断/版本/供应商等无关状态变化不会再触发整张画布重算。
 */
export type CanvasServerView = Pick<
  ServerTruthState,
  | "activeBranchId"
  | "activeRunView"
  | "slotMetaMap"
  | "pendingGates"
  | "pausingState"
  | "runEvents"
  | "runEventsRunId"
  | "prefabs"
  | "connection"
  | "mediaRevision"
  | "providers"
  | "models"
  | "modelDefaults"
  | "blackboard"
  | "workspaceGraphs"
> & {
  liveCommanderStates?: ServerTruthState["liveCommanderStates"];
};

export interface FlowCanvasProps {
  topology: Topology;
  /** 当前所属项目名称（子流程下钻面包屑左侧只读展示）。 */
  projectName?: string;
  prefabs: Prefab[];
  server: CanvasServerView;
  transport: DaemonTransport;
  layoutStore: LayoutStore;
  interactionStore: InteractionStore;
  mode: "studio" | "run";
  onRefresh: () => Promise<void>;
  /** 阶段 1：草稿轻刷新（不重载运行流/时间轴，只同步拓扑与诊断）。 */
  onRefreshLight?: () => Promise<void>;
  /** 本地 graph.apply 成功后直接同步权威拓扑（避免同哈希 SSE 回声双刷新闪烁与连续操作旧闭包）。 */
  onTopologyApplied?: (graph: Topology, meta?: { hash?: string; draft?: boolean }) => void;
  /** 阶段 1：标记当前图已进入草稿态（顶栏提示「存档」）。 */
  onDraftDirty?: () => void;
  /** 阶段 3：受控室节点下钻路径（由 App 提升管理，缺省则退回内部非受控态以兼容独立测试）。 */
  chamberPath?: string[];
  onChamberPathChange?: (next: string[] | ((prev: string[]) => string[])) => void;
  onGraphChange?: (graphId: string) => void;
  onBranchChange?: (branchId: string) => void;
  onOpenAssistant?: (prefill?: string) => void;
  /** 显式打开右侧节点属性栏（双击节点 / 悬浮栏 ⚙ 属性 / 右键菜单 / 右上角快捷按钮）。 */
  onOpenInspector?: (nodeUid: string, tab?: "config" | "io" | "slots") => void;
  /** 打开连线属性与回环策略检查器。 */
  onOpenEdgeInspector?: (edgeId: string) => void;
  /** 切换画布治理辖区叠加层。 */
  onToggleGovernanceOverlay?: () => void;
  /** 直达设置 → 模型与路由。 */
  onOpenModelSettings?: () => void;
  /** 右侧属性栏或 AI 抽屉当前是否已展开（用于控制画布右上角轻量「⚙ 属性」浮标显隐）。 */
  inspectorVisible?: boolean;
  onOpenEditor?: (nodeUid?: string) => void;
  onAnnotateNodeImage?: (opts: { nodeUid: string; imageUrl: string; title: string }) => void;
  onAnswerGate?: (gateId: string, answer: HitlAnswer) => Promise<void>;
  onToggleConsole?: (tab?: "vars" | "waterfall" | "diff") => void;
  /** Wave 22：外部触发媒体/画板缓存刷新的单调版本号（默认 0）。 */
  mediaRevision?: number;
  /** Wave B：室节点沙箱试运行视图、槽位留档、输出引脚映射与撤销/重做回调。 */
  chamberRunView?: RunView | null;
  chamberSlotMetaMap?: Record<string, SlotMeta>;
  chamberGraphId?: string | null;
  chamberOutputPinSinkUids?: Record<string, string>;
  onStartChamberTestRun?: (opts: {
    chamberPath: string[];
    chamberInputs?: Record<string, string | { content?: string; attachments?: MediaAttachment[] }>;
    target?: { mode: "full" | "run_single_node" | "run_to_node"; nodeUid?: string };
  }) => Promise<{ runId: string; chamberGraphId: string; outputPinSinkUids?: Record<string, string> } | null>;
  onStopChamberTestRun?: () => Promise<void>;
  onClearChamberTestArchive?: () => Promise<void>;
  onUndoTopology?: () => Promise<boolean>;
  onRedoTopology?: () => Promise<boolean>;
  /** 跳转到节点与预制件工厂直接编辑指定预制件。 */
  onOpenInFactory?: (prefabId: string) => void;
  /** 打开预制件工厂页签（供画布内部节点库抽屉直接跳转）。 */
  onOpenFactoryTab?: () => void;
  /** 从预制件工厂「放到画布」跳转回来时，自动在视口中心放置该预制件。 */
  pendingPlacePrefabId?: string | null;
  onConsumePendingPlacePrefab?: () => void;
  /** G22：治理管理视图叠加层（只读；在 ReactFlow 内消费视口变换）。 */
  governanceOverlay?: boolean;
  /** G22：当前聚焦节点，用于叠加层画环形提示（不影响选中态）。 */
  governanceFocusedNodeUid?: string | null;
  /** SW-3：从指挥官节点快捷条直达任务作战室（不关闭治理侧栏）。 */
  onOpenMissionRoom?: () => void;
  /** 顶栏「运行」按钮已收口至左下角浮动控制坞，传入实时运行态与暂停恢复/停止回调。 */
  activeRunStatus?: RunStatus | null;
  onResumeRun?: () => void | Promise<void>;
  onStopRun?: () => void | Promise<void>;
  /** 顶栏「存档」功能下沉至每个画布左下角控制坞，点击弹出存档确认框。 */
  hasDraftChanges?: boolean;
  savingSnapshot?: boolean;
  onSaveSnapshot?: () => void;
  /** Wave B (UX-2)：提升至 App 层受控的时间旅行快照与复跑回调（联动 Inspector 与 BottomConsole）。 */
  timeTravelView?: RunView | null;
  onTimeTravelViewChange?: (view: RunView | null, seq?: number | null) => void;
  onTimeTravelSeqChange?: (seq: number | null, nodeUid?: string | null) => void;
  onReplayFromStep?: (nodeUid: string | null, seq: number) => void;
  /** Declarative read-only canvas overlay contributions (e.g. U13 GovernanceOverlay, HITL layer). */
  overlayContributions?: readonly CanvasOverlayContribution[];
}

type FlowNode = XYNode<CalciteFlowNodeData, "calcite">;
type CanvasNode = FlowNode | WiringFlowNodeType | CalciteGroupNodeType;

interface CalciteGroupNodeData extends Record<string, unknown> {
  groupId: string;
  title: string;
  color: string;
  onRename: (nextTitle: string) => void;
  onCycleColor: () => void;
  onUngroup: () => void;
}

type CalciteGroupNodeType = XYNode<CalciteGroupNodeData, "calciteGroup">;
// CanvasNode 已统一包含 CalciteGroupNodeType 与 WiringFlowNodeType


export interface RelayPeekArcItem extends RelayPortalArcGeometry {
  id: string;
  color: string;
  portalLabel: string;
  groupName?: string;
}

const DEFAULT_EDGE_OPTIONS = { type: "bezier" } as const;
const PRO_OPTIONS = { hideAttribution: true } as const;
const MULTI_SELECTION_KEY_CODE = ["Control", "Meta", "Shift"];
const EMPTY_SELECTED_UIDS: readonly string[] = [];
const MINIMAP_STYLE = {
  width: 132,
  height: 88,
  background: "var(--surface-1, #FBFAF5)",
  border: "1px solid var(--border, #E4DEC9)",
} as const;
const miniMapNodeColor = (node: XYNode): string =>
  node.type === "calciteGroup"
    ? "rgba(100, 116, 139, 0.16)"
    : CATEGORY_COLORS[(node.data as FlowNodeData).category] ?? "#B5AE9E";

const INK = "var(--text-1, #17171A)";
const LINE = "var(--border, #E4DEC9)";
const MUTED = "var(--text-2, #57534E)";
const PAPER = "var(--surface-2, #FBFAF5)";
const SURFACE = "var(--surface-1)";

/** U1-8 / R2-2：非对称适配内边距，顶部预留 0.24 防止首行节点悬浮快捷条被顶栏裁切，左侧 0.24 避开左栏，右侧 0.22 防止最右节点裁切与避开右抽屉边线。 */
const FIT_VIEW_PADDING = { top: 0.24, right: 0.22, bottom: 0.16, left: 0.24 } as const;


export {
  DEFAULT_EDGE_OPTIONS,
  EMPTY_SELECTED_UIDS,
  FIT_VIEW_PADDING,
  INK,
  LINE,
  MINIMAP_STYLE,
  MULTI_SELECTION_KEY_CODE,
  MUTED,
  PAPER,
  PRO_OPTIONS,
  SURFACE,
  miniMapNodeColor,
  type CalciteGroupNodeData,
  type CalciteGroupNodeType,
  type CanvasNode,
  type FlowNode,
};
