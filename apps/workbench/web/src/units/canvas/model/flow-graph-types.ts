/**
 * Canvas Model Layer · Flow graph types, layout dimensions, and quickbar action specs.
 * Pure TypeScript — zero DOM / React dependencies.
 */
import type {
  AuthorityRole,
  CopilotProposal,
  EdgeDef,
  EdgeKind,
  ExecMode,
  GateRequest,
  InputDeliveryMode,
  LayoutEntry,
  MediaAttachment,
  NodeClassId,
  NodeConfig,
  NodeGeometryBlueprint,
  NodeInstance,
  NodeOrientation,
  NodePortsConfig,
  NodeShapeMode,
  PortBundleMode,
  PortDataType,
  PortDef,
  PortOrigin,
  PortOverflowMode,
  PortRole,
  Prefab,
  Primitive,
  RunView,
  SlotMeta,
  Topology,
} from "../../../types.ts";
import type { InteractionStore } from "../../../store/interaction-store.ts";
import type { LiveCommanderState } from "../../../store/server-truth.ts";
import { CANVAS_NODE_H, CANVAS_NODE_W } from "../../../lib/canvas-constants.ts";
import { getNodeKindSpec } from "../../../lib/node-kind-registry.ts";

export const FLOW_NODE_WIDTH = CANVAS_NODE_W;
export const FLOW_NODE_HEIGHT = CANVAS_NODE_H;
export const FLOW_NODE_COLLAPSED_HEIGHT = 60;

export type FlowCategory =
  | "source"
  | "assistant"
  | "planner"
  | "worker"
  | "judge"
  | "script"
  | "gate"
  | "sink"
  | "subgraph";

export type FlowRunState = "ready" | "pending" | "running" | "sustained" | "waiting" | "complete" | "failed" | "skipped";
export type FlowEdgeRunState = "idle" | "pending" | "flowing" | "traversed" | "blocked" | "failed";
export type FlowDiffState = "none" | "added" | "modified" | "deleted";

export interface FlowResizeParams {
  width: number;
  height: number;
  /** NodeResizer 在从左 / 上侧拉伸时会同步改变左上角坐标。 */
  x?: number;
  y?: number;
}

/** 预制件工厂中央舞台 ↔ 检查器双向悬停联动部件描述。 */
export type StageHoveredPart =
  | { kind: "port"; side: "in" | "out"; portId: string }
  | { kind: "edge"; edgeIndex?: number; role?: string }
  | { kind: "vertex"; vertexIndex: number }
  | { kind: "rail"; direction: "in" | "out" }
  | { kind: "shoulder"; side?: "left" | "right" }
  | { kind: "control"; key: string }
  | { kind: "body" }
  | null;

/** 轨槽内拖拽重排端口时的 2px 强调色插入横线指示器。 */
export interface RailInsertIndicator {
  direction: "in" | "out";
  slotIndex: number;
  coordPx?: number;
}

export interface FlowNodeData extends Record<string, unknown> {
  uid: string;
  primitive: Primitive;
  /** 一等节点大类（12 类架构）。 */
  nodeClass?: NodeClassId;
  /** 卡片短标签徽章（如 绘图 / 视频 / 封包 / 知识库 / 对比台 / 素材 / 交付）。 */
  classTag?: string;
  /** 类专属结构化摘要（如 16:9 · 1080p · 5s、配额 3 份 / 最多 5 轮）。 */
  classMetaSummary?: string;
  /** 类专属画布视觉元数据（供 CalciteFlowNode 渲染差异化卡片骨架）。 */
  classCard?: {
    aspectRatio?: string;
    resolution?: string;
    count?: number;
    durationSec?: number;
    fps?: number;
    mediaPrompt?: string;
    bundleMode?: "pack" | "unpack" | "switch";
    bundleStrategy?: string;
    bundleChips?: string[];
    knowledgeKind?: NonNullable<NodeConfig["knowledge"]>["storeKind"];
    knowledgeItems?: string[];
    knowledgeEntries?: Array<{ title: string; detail?: string; avoidRule?: string }>;
    allowWriteBack?: boolean;
    collectionKind?: "shelf" | "folder" | "album" | "document" | "basket";
    collectionItems?: MediaAttachment[];
    collectionCount?: number;
    collectionPreviewFamily?: "media" | "document" | "mixed";
    collectionAuto?: boolean;
    collectionFolderUri?: string;
    collectionFolderSyncedAt?: number;
    writeFile?: boolean;
    outputPath?: string;
    previewMode?: string;
    verifierMode?: "ai_verify" | "compare_picker";
    compareView?: string;
    comparePorts?: Array<{ id: string; label: string; preview?: string }>;
    acceptanceItems?: string[];
    quotaEnabled?: boolean;
    quotaTarget?: number;
    quotaMaxRounds?: number;
    scriptRuntime?: "system" | "js" | "python" | "command";
    gateOptions?: string[];
    costUsd?: number;
  };
  category: FlowCategory;
  label: string;
  roleLabel: string;
  model: string;
  rounds: number;
  tools: number;
  /** 卡片摘要（2 行截断）。 */
  summary: string;
  /** 未截断全文：拉伸后可滚动展示。 */
  summaryFull: string;
  /** Wave 7：source 节点的素材附件（来自 config.source.attachments）。 */
  attachments: MediaAttachment[];
  /** 节点执行模式（active / bypass / mute）。 */
  execMode?: ExecMode;
  runState: FlowRunState;
  lastVerdict?: "PASS" | "REJECT";
  errorMessage?: string;
  statusLabel: string;
  diffState: FlowDiffState;
  selected: boolean;
  archived: boolean;
  pinned: boolean;
  mode: "studio" | "run";
  /** 节点是否可自由拉伸（编辑视图常开）。 */
  resizable: boolean;
  /** 用户是否已手动拉伸过（决定正文是否展开全文）。 */
  customSized: boolean;
  /** 是否展示模型胶囊 / 工具数（仅 AI 角色）。 */
  showModel: boolean;
  /** Wave 8：方格展示形态与端口朝向旋转（存于 layout.json，文字恒正立）。 */
  shape: NodeShapeMode;
  orientation: NodeOrientation;
  mediaRotation: NodeOrientation;
  /** Wave 13：纯 UI 外观自定义（存于 layout.json）与按需节点编辑态（仅右键进入时开启拉伸与外观编辑）。 */
  accentColor?: string;
  surfaceColor?: string;
  borderRadius?: number;
  showPortLabels?: boolean;
  /** 卡片展示模块白名单（继承自 prefab.presentation.cardSections 或实例 layout 覆盖；未设置时按大类默认全显）。 */
  cardSections?: string[];
  /** 预制件工厂单节点舞台交互回调：点击边缘端口时选中该端口进入端口编辑。 */
  onSelectPort?: (side: "in" | "out", portId: string) => void;
  /** 预制件工厂单节点舞台交互回调：按住端口沿外轮廓周长自由拖动停靠。 */
  onPortPointerDown?: (
    side: "in" | "out",
    portId: string,
    event: {
      clientX: number;
      clientY: number;
      button: number;
      pointerId?: number;
      stopPropagation(): void;
      preventDefault(): void;
    },
  ) => void;
  /** 预制件工厂当前选中的端口（高亮显示）。 */
  selectedPort?: { side: "in" | "out"; id: string } | null;
  /** 标记当前节点正渲染于预制件工厂预览舞台（隐藏画布快捷条/右键，保留完整真实节点外观与调值菜单）。 */
  isFactoryPreview?: boolean;
  /** ComfyUI 风格单行折叠态（存于 layout.json）。 */
  collapsed?: boolean;
  editingAppearance?: boolean;
  onExitAppearanceEdit?: () => void;
  /** Wave 8：节点自定义强类型多输入/多输出端口声明。 */
  ports?: NodePortsConfig;
  /** Wave 8：媒体画框可直显的实机缩略图/流 URL（由 FlowCanvas 注入 ticket）。 */
  mediaPreviewUrl?: string;
  mediaPreviewKind?: "image" | "video" | "audio";
  /** 工作区媒体解析上下文（Markdown 内联图片用）。 */
  mediaBaseUrl?: string;
  mediaTicket?: string;
  mediaGraphId?: string;
  /** Wave 15：Excalidraw 画板源文件 URI 与实时矢量预览 URL。 */
  boardSourceUri?: string;
  boardSourceUrl?: string;
  boardPreviewUrl?: string;
  /** Wave 22：数据源模式、统一解析后的附件列表与拖线悬停高亮。 */
  sourceMode?: string;
  resolvedAttachments?: Array<{
    id?: string;
    kind: string;
    uri: string;
    name?: string;
    mimeType?: string;
    resolvedUrl?: string;
  }>;
  dropConnectHighlight?: boolean;
  /** Wave 12：节点预制件与角色语义标记（决定快捷栏菜单与默认尺寸）。 */
  prefabId?: string;
  /** 预制件自定义图标名（元素自定义 → 画布/卡片统一使用）。 */
  prefabIcon?: string;
  /** 治理角色与辖区标识（AI 助手 / 指挥官编号+层级 / worker）。 */
  authorityRole?: "assistant" | "commander" | "worker" | "supervisor";
  authorityCommanderId?: string;
  authorityParentCommanderId?: string;
  authorityOwnerCommanderId?: string;
  authorityLevel?: number;
  authorityColor?: string;
  authoritySkills?: string[];
  authorityThreadId?: string;
  authorityThreadTitle?: string;
  /** 治理节点专用摘要：只取 order/goals/plan 或会话绑定，绝不混入运行产物。 */
  authoritySummary?: string;
  commanderStatus?: string;
  /** SW-3：指挥官实时进度标签（如 2/4）、当前执行工具与待验收标志。 */
  liveProgressLabel?: string;
  liveActiveTool?: string;
  livePendingReview?: boolean;
  isBoardNode?: boolean;
  isExecutable?: boolean;
  /** Stage 3：室节点（芯片内联子图）与内部总排（Input/Output Bus）视觉元数据。 */
  isChamber?: boolean;
  chamberInnerCount?: number;
  isChamberBus?: "in" | "out";
  busPinUsage?: Record<string, number>;
  busPinOutputs?: Record<string, string>;
  onEnterChamber?: () => void;
  onAddChamberPin?: () => void;
  onRemoveChamberPin?: (pinId: string) => void;
  /** 节点是否已产出真实内容或附件（用于卡片直显「查看产物」快捷入口）。 */
  hasOutput?: boolean;
  onOpenOutput?: () => void;
  /** 节点卡悬停快捷条（由 FlowCanvas 注入）。 */
  onQuickRun?: () => void;
  /** 指挥官专用：生成下级指挥官（自动编号/层级/颜色并连线）。 */
  onSpawnChildCommander?: () => void;
  /** 指挥官专用：沿圆周生成工作 agent 子节点。 */
  onSpawnChildWorker?: () => void;
  /** SW-3：指挥官快捷跳转任务作战室（不关闭治理侧栏）。 */
  onOpenMissionRoom?: () => void;
  /** 管理位（指挥官/AI 助手）的动态表面接触点：每条已有关系只有自己的点，无空槽。 */
  managementAnchors?: Array<{
    id: string;
    edgeId: string;
    peerUid: string;
    kind: "in" | "out";
    angle: number;
  }>;
  onOpenAssistant?: () => void;
  onOpenEditor?: () => void;
  onAnnotateImage?: () => void;
  onOpenInspector?: () => void;
  onAutoFitMediaSize?: (naturalW: number, naturalH: number) => void;
  onFitMediaAspect?: (naturalW: number, naturalH: number) => void;
  onFocus?: () => void;
  onPin?: () => void;
  onRotateOrientation?: () => void;
  onToggleCollapse?: () => void;
  onResetSession?: () => void;
  /** 独立实时流订阅通道（仅 running 节点内部挂载 LiveNodeMiniTicker，其他节点零订阅）。 */
  interactionStore?: InteractionStore;
  /** ComfyUI 风格卡片内联直改配置回调（草稿模式落盘，不涨版本号）。 */
  onPatchNodeConfig?: (patch: Partial<NodeConfig>, label?: string) => void;
  /** source 节点文本原文（供卡片内联直改，独立于运行产物摘要）。 */
  sourceDefaultContent?: string;
  /** Node v2：自由白模 / 一体焊接凸肩几何蓝图、单实例网格拉伸增量、渲染通道与参数转输入槽位。 */
  geometry?: NodeGeometryBlueprint;
  gridResizeDelta?: { cols?: number; rows?: number };
  renderPass?: "shaded" | "clay";
  showGeometryCoordinates?: boolean;
  socketizedParams?: string[];
  onToggleParamSocket?: (nodeUid: string, paramKey: string) => void;
  /** Node v2.1：一体焊接轨槽滚轮滚动偏移、分类折叠展开集与临时溢出模式覆写（支持双屏同步）。 */
  railScroll?: { in: number; out: number };
  onChangeRailScroll?: (direction: "in" | "out", nextOffset: number) => void;
  expandedPortGroups?: ReadonlySet<string>;
  onTogglePortGroup?: (groupKey: string) => void;
  overflowModeOverride?: PortOverflowMode;
  /** 预制件工厂：点击轨槽内空槽位 `+` 直接新增对应侧端口。 */
  onRailEmptySlotClick?: (direction: "in" | "out", slotIndex: number) => void;
  /** 预制件工厂：点击轨槽 `···` 省略汇流槽回调（可弹出隐藏端口清单或自定义滚动）。 */
  onRailDockClick?: (
    direction: "in" | "out",
    tile: {
      id: string;
      kind: "ellipsis-top" | "ellipsis-bottom" | "category-collapsed" | "category-expanded";
      portIds: string[];
      portLabels: string[];
      count: number;
      x: number;
      y: number;
      size: number;
    },
  ) => void;
  /** 预制件工厂：当前悬停的舞台部件（端口 / 边 / 顶点 / 轨槽 / 凸肩）。 */
  hoveredStagePart?: StageHoveredPart;
  /** 预制件工厂：节点卡内悬停端口或轨槽时同步回传舞台高亮。 */
  onHoverStagePart?: (part: StageHoveredPart) => void;
  /** 预制件工厂：轨槽内拖拽重排端口时的 2px 强调色插入线。 */
  railInsertIndicator?: RailInsertIndicator | null;
  /** `<NodeResizer>` 结束回调（由 FlowCanvas 注入 → layoutStore 持久化）。 */
  onResizeNode?: (uid: string, params: FlowResizeParams) => void;
}

export type QuickbarActionId =
  | "enter"
  | "run"
  | "edit"
  | "annotate"
  | "fit_aspect"
  | "rotate"
  | "pin"
  | "session"
  | "connect"
  | "collection"
  | "spawn_child"
  | "spawn_worker"
  | "mission_room"
  | "reset_session"
  | "settings";

export interface QuickbarActionSpec {
  id: QuickbarActionId;
  label: string;
  title: string;
  primary?: boolean;
}

/** Wave 12 · 仅可执行原语允许「单跑」与「Pin 运行槽位」；静态照片/画板/文本/闸门/交付绝不出现单跑。 */
export function isExecutablePrimitive(primitive: Primitive): boolean {
  return primitive === "worker" || primitive === "judge" || primitive === "script" || primitive === "subgraph";
}

/** Wave 12 · 按节点真实语义生成顶部悬浮快捷栏（彻底消除照片节点出现「单跑/聚焦/Pin」的错位菜单；旋转已收纳进右键菜单与外观面板）。 */
export function quickbarActionsForNode(input: {
  primitive: Primitive;
  shape: NodeShapeMode;
  nodeClass?: NodeClassId;
  verifierMode?: "ai_verify" | "compare_picker";
  isBoardNode?: boolean;
  isChamber?: boolean;
  isChamberBus?: "in" | "out";
  mediaPreviewKind?: "image" | "video" | "audio";
  hasAttachments?: boolean;
  pinned?: boolean;
  orientation?: NodeOrientation;
  canFitAspect?: boolean;
  authorityRole?: "assistant" | "commander" | "worker" | "supervisor";
  /** SW-3：画布已接入任务作战室回调时，在指挥官快捷条露出「作战室」入口。 */
  hasMissionRoom?: boolean;
}): QuickbarActionSpec[] {
  // 0a. 室内部总排节点（Input / Output Bus）
  if (input.isChamberBus) {
    return [
      { id: "settings", label: "接口", title: "管理输入输出接口", primary: true },
    ];
  }
  // 0b. 室节点（芯片内联子图）
  if (input.isChamber) {
    return [
      { id: "enter", label: "进入内部", title: "进入编辑子流程", primary: true },
      { id: "run", label: "单跑", title: "单独运行此子流程" },
      { id: "settings", label: "属性", title: "在右侧栏查看与配置节点属性" },
      { id: "pin", label: input.pinned ? "已锁定" : "锁定", title: input.pinned ? "取消锁定结果" : "锁定当前结果作为后续输入" },
    ];
  }
  if (input.nodeClass === "collection") {
    return [
      { id: "collection", label: "集合", title: "打开集合编辑器：增删、排序、预览与拖出", primary: true },
      { id: "settings", label: "属性", title: "在右侧栏配置集合类型与清单落盘" },
    ];
  }
  // 1. 白板节点
  if (input.isBoardNode) {
    const items: QuickbarActionSpec[] = [
      { id: "edit", label: "画板", title: "白板编辑", primary: true },
    ];
    if (input.canFitAspect) {
      items.push({ id: "fit_aspect", label: "适配", title: "按画板导图原比例适配卡片尺寸" });
    }
    items.push({ id: "settings", label: "属性", title: "在右侧栏查看与配置节点属性" });
    return items;
  }
  // 2. 照片 / 图片 / 视频 / 音频素材节点（绝无单跑 / 锁定 / 聚焦）
  if (input.primitive === "source" && (input.shape === "media" || Boolean(input.mediaPreviewKind))) {
    const items: QuickbarActionSpec[] = [];
    if (input.mediaPreviewKind === "image") {
      items.push({ id: "annotate", label: "标注", title: "白板标注", primary: true });
      items.push({ id: "edit", label: "编辑", title: "在图片工作室裁剪 / 旋转 / 缩放" });
      if (input.canFitAspect) {
        items.push({ id: "fit_aspect", label: "适配", title: "按照片原始宽高比适配卡片大小" });
      }
    } else if (input.mediaPreviewKind === "video") {
      items.push({ id: "edit", label: "预览", title: "在媒体工作室全屏播放与倍速预览", primary: true });
      if (input.canFitAspect) {
        items.push({ id: "fit_aspect", label: "适配", title: "按视频画面比例适配卡片大小" });
      }
    } else if (input.mediaPreviewKind === "audio") {
      items.push({ id: "edit", label: "试听", title: "在音频工作室播放预览", primary: true });
    } else {
      items.push({ id: "edit", label: "素材", title: "打开编辑器或从左侧资源库拖入素材", primary: true });
    }
    items.push({ id: "settings", label: "属性", title: "在右侧栏查看与配置节点属性" });
    return items;
  }
  // 3. 文本 / 文档素材源节点
  if (input.primitive === "source") {
    return [
      { id: "edit", label: "编辑", title: "在大窗编辑器中编辑素材文本", primary: true },
      { id: "settings", label: "属性", title: "在右侧栏查看与配置节点属性" },
    ];
  }
  // 4. 人工闸门
  if (input.primitive === "gate") {
    return [
      { id: "settings", label: "规则", title: "在右侧属性栏查看与配置审批规则", primary: true },
    ];
  }
  // 5. 交付 / 预览汇聚节点
  if (input.primitive === "sink") {
    return [
      { id: "settings", label: "产物", title: "查看交付设置与最新产物", primary: true },
    ];
  }
  // 6. 脚本节点（可执行）
  if (input.primitive === "script") {
    return [
      { id: "run", label: "单跑", title: "单节点试跑脚本" },
      { id: "edit", label: "代码", title: "打开脚本编辑器", primary: true },
      { id: "settings", label: "属性", title: "在右侧栏查看与配置节点属性" },
      { id: "pin", label: input.pinned ? "已锁定" : "锁定", title: input.pinned ? "取消锁定结果" : "锁定当前结果作为后续输入" },
    ];
  }
  // 7. 治理管理位：只保留与会话/状态相关的最小入口，不暴露产物与提示词。
  if (input.authorityRole === "assistant") {
    return [
      { id: "spawn_child", label: "建指挥官", title: "创建一个顶层指挥官（自动编号）", primary: true },
      { id: "connect", label: "连线", title: "从球面拉出一条双向关系线" },
      { id: "session", label: "会话", title: "打开节点绑定的侧边栏会话" },
      { id: "settings", label: "属性", title: "在右侧栏绑定会话与配置治理角色" },
    ];
  }
  if (input.authorityRole === "commander") {
    const items: QuickbarActionSpec[] = [
      { id: "connect", label: "连线", title: "从球面拉出一条双向关系线", primary: true },
      { id: "spawn_child", label: "生子", title: "生成下级指挥官（自动编号与层级 +1）" },
      { id: "spawn_worker", label: "生工作节点", title: "沿圆周生成一个工作 agent 并建立关系" },
      { id: "run", label: "单跑", title: "试跑指挥官的本轮 order" },
    ];
    if (input.hasMissionRoom) {
      items.push({
        id: "mission_room",
        label: "作战室",
        title: "打开任务作战室查看实时看板、流式思维与差异",
      });
    }
    items.push({ id: "settings", label: "属性", title: "在右侧栏管理辖区、order 与 skills" });
    return items;
  }
  // 8. AI 角色 / 子流程节点（可执行）
  const items: QuickbarActionSpec[] = [
    { id: "run", label: "单跑", title: "单节点试跑" },
    { id: "edit", label: "指令", title: "在大窗编辑器中编辑核心指令", primary: true },
    { id: "settings", label: "属性", title: "在右侧栏查看与配置节点属性" },
    { id: "pin", label: input.pinned ? "已锁定" : "锁定", title: input.pinned ? "取消锁定结果" : "锁定当前结果作为后续输入" },
  ];
  const supportsSessionReset =
    input.nodeClass === "agent" ||
    (input.nodeClass === "verifier" && input.verifierMode !== "compare_picker");
  if (supportsSessionReset) {
    items.push({
      id: "reset_session",
      label: "重置对话",
      title: "清空该节点的多轮会话上下文，下次运行从零开始",
    });
  }
  return items;
}

export interface FlowGraphNode {
  id: string;
  type: "calcite";
  position: { x: number; y: number };
  data: FlowNodeData;
  width: number;
  height: number;
  style: { width: number; height: number };
  draggable: boolean;
  selectable: boolean;
  selected?: boolean;
  className?: string;
  zIndex?: number;
}

export interface FlowGraphEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string;
  targetHandle: string;
  type: "bezier" | "management";
  animated: boolean;
  label?: string;
  data: {
    kind: EdgeKind;
    diffState: FlowDiffState;
    active: boolean;
    flowState: FlowEdgeRunState;
    reject: boolean;
    error: boolean;
    /** 管理关系的权属语义：由已有上下级/辖区元数据计算，不由连线方向决定。 */
    relationLabel?: string;
  };
  className?: string;
  zIndex?: number;
}

export interface BuildFlowGraphInput {
  topology: Topology;
  prefabs?: readonly Prefab[];
  layout?: Record<string, LayoutEntry>;
  preview?: CopilotProposal | null;
  runView?: RunView | null;
  slotMetaMap?: Record<string, SlotMeta>;
  selectedNodeUids?: readonly string[];
  selectedEdgeId?: string | null;
  mode?: "studio" | "run";
  pinnedNodeUids?: readonly string[];
  /** SW-3：指挥官实时遥测状态（按节点 uid 或 commanderId 索引，缺省保持静息态向后兼容）。 */
  liveCommanderStates?: Readonly<Record<string, LiveCommanderState>>;
}

export interface FlowScopeOverlay {
  id: string;
  commanderUid: string;
  commanderId: string;
  level: number;
  color: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** 不规则辖区包络（流坐标）；缺省时退回圆角矩形。 */
  points?: Array<{ x: number; y: number }>;
  /** 本辖区直接/间接包含的节点 uid（含指挥官自身）。 */
  memberUids: string[];
}

export interface BuildFlowGraphResult {
  nodes: FlowGraphNode[];
  edges: FlowGraphEdge[];
  /** 指挥官辖区背景层（只读，不参与连线/命中）。 */
  scopes?: FlowScopeOverlay[];
}

// ═══════════════════════════════════════════════════════════════════════
// G21 · 治理归属 / 管理线 / 工作边（纯逻辑）
//
// 约束：
//  - 只有 authority.ownerCommanderId / parentCommanderId / sharedNode.ownerCommanderId
//    这类显式元数据才算“直接归属”；
//  - 旧图缺元数据时，只允许按“管理线”给推断提示，绝不把工作/数据边当授权；
//  - 容器（芯片）内成员不按画布包含关系推断归属，等服务器固化后再显示。
// ═══════════════════════════════════════════════════════════════════════

