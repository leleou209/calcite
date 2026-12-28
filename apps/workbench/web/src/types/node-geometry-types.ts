/** Node v2 · 自由白模 / 一体焊接凸肩轨槽几何蓝图与槽位锚定类型（纯类型定义，零运行时依赖）。 */
export type GridSymmetryMode = "none" | "horizontal" | "vertical" | "both";
export type CornerChamfer = "tl" | "tr" | "bl" | "br";
export type SocketEdgeSide = "left" | "right" | "top" | "bottom";
export type GridCellRole = "body" | "wing" | "header";

/**
 * 端口溢出策略：
 * - `elongate_then_scroll`（默认）：先居中向上下弹性延长至 `maxVisibleSlots`，超出后自动切入滑轮 + 上/下 `···` 省略汇流区；
 * - `elongate`：始终居中向上下对称弹性延长（联动对称边与主体）；
 * - `scroll`：保持紧凑基线高度，超出即启用滑轮 + 上/下 `···` 省略汇流区；
 * - `category_fold`：按端口语义分类折叠成类簇槽位，点击原位展开/收起。
 */
export type PortOverflowMode =
  | "elongate_then_scroll"
  | "elongate"
  | "scroll"
  | "category_fold";

export interface NodeRailConfig {
  /** 开启一体焊接输入/输出侧轨（凸肩卡匣结构）。 */
  enabled: boolean;
  /** 中心主体基准宽度（px，默认 244）。 */
  bodyWidth?: number;
  /** 中心主体基准高度（px，默认 168）。 */
  bodyHeight?: number;
  /** 左右侧轨槽宽度（px，默认 34，内嵌 26px 方形槽位块）。 */
  railWidth?: number;
  /** 顶部肩部台阶下沉高度（px，默认 56，对齐 3px 色带 + 53px 顶栏）。 */
  shoulderDrop?: number;
  /** 默认可见槽位基线格数（默认 4）。 */
  minSlots?: number;
  /** 弹性延长最大可见槽位数上限（默认 6；超过后在 `elongate_then_scroll` 模式切入滚轮省略）。 */
  maxVisibleSlots?: number;
  /** 端口溢出策略（默认 `elongate_then_scroll`）。 */
  overflowMode?: PortOverflowMode;
  /** 溢出延长时是否以轨槽中心为基准向上下双向延展（默认 true）。 */
  centeredGrowth?: boolean;
  /** 某一侧 0 端口时自动收平该侧翼边（默认 true）。 */
  retractEmptySide?: boolean;
  /** 轨槽形态：`bridged`（默认，独立圆角主卡 + 独立圆角轨槽舱 + 6px 桥接暗示）或 `welded`（一体焊接凸肩轮廓）。 */
  railStyle?: "bridged" | "welded";
}

export interface GridCellDef {
  col: number;
  row: number;
  role: GridCellRole;
  chamfer?: CornerChamfer;
}

export interface GeometryVertex {
  x: number;
  y: number;
}

export interface NodeSocketAnchorDef {
  portId: string;
  direction: "in" | "out";
  side: SocketEdgeSide;
  slotIndex?: number;
  edgeIndex?: number;
  t?: number;
}

export interface NodeGeometryBlueprint {
  version: 2;
  moldId?: string;
  mode?: "grid" | "polygon" | "welded";
  cellSize?: 24 | 28 | 32;
  cells: GridCellDef[];
  vertices?: GeometryVertex[];
  collapsedCells?: GridCellDef[];
  elasticCols: number[];
  elasticRows: number[];
  symmetry: GridSymmetryMode;
  cornerRadius?: number;
  defaultInputSide?: SocketEdgeSide;
  defaultOutputSide?: SocketEdgeSide;
  defaultParamSocketSide?: SocketEdgeSide;
  socketAnchors?: NodeSocketAnchorDef[];
  /** Node v2.1：一体焊接侧轨（输入边 / 输出边）参数化配置。 */
  rail?: NodeRailConfig;
}

export type ExposedControlType =
  | "text"
  | "textarea"
  | "number"
  | "slider"
  | "select"
  | "boolean"
  | "seed";

export interface ExposedControlOption {
  value: string;
  label: string;
}

export interface ExposedControlDef {
  key: string;
  label: string;
  type: ExposedControlType;
  defaultValue?: string | number | boolean;
  description?: string;
  bindPath?: string;
  min?: number;
  max?: number;
  step?: number;
  options?: ExposedControlOption[];
  showOnCard?: boolean;
  socketable?: boolean;
  unit?: string;
}
