/**
 * Node v2 · 预设白模模具库与旧图谱无损映射器（纯逻辑，零 React/DOM 依赖）。
 *
 * 所有模具仅定义「离散方格坐标系 + 45° 斜切 + 弹性带 + 对称轴」，
 * 与材质、颜色、运行态着色器完全解耦。
 */
import type {
  GridCellDef,
  GridCellRole,
  NodeGeometryBlueprint,
  NodeShapeMode,
} from "../../../types.ts";

import { createWeldedCartridgeBlueprint } from "./welded-rail-geometry.ts";

export interface GeometryMoldSpec {
  id: string;
  label: string;
  labelEn: string;
  summary: string;
  summaryEn: string;
  blueprint: NodeGeometryBlueprint;
}

function rectCells(
  cols: number,
  rows: number,
  roleOf?: (col: number, row: number) => GridCellRole,
): GridCellDef[] {
  const out: GridCellDef[] = [];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      out.push({ col: c, row: r, role: roleOf ? roleOf(c, r) : r === 0 ? "header" : "body" });
    }
  }
  return out;
}

function buildConvexWingCells(bodyCols = 8, rows = 5, wingTop = 1, wingBottom = 3): GridCellDef[] {
  const out: GridCellDef[] = [];
  const totalCols = bodyCols + 2;
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < totalCols; c += 1) {
      const isLeftWing = c === 0;
      const isRightWing = c === totalCols - 1;
      if (isLeftWing || isRightWing) {
        if (r >= wingTop && r <= wingBottom) {
          out.push({ col: c, row: r, role: "wing" });
        }
        continue;
      }
      out.push({ col: c, row: r, role: r === 0 ? "header" : "body" });
    }
  }
  return out;
}

function buildSdCardCells(cols = 8, rows = 6): GridCellDef[] {
  const out: GridCellDef[] = [];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      // SD 卡经典形态：右上 45° 斜切角 + 左侧第 2 格内凹写保护卡槽
      if (c === 0 && r === 1) continue;
      const isTopRight = c === cols - 1 && r === 0;
      out.push({
        col: c,
        row: r,
        role: r === 0 ? "header" : "body",
        ...(isTopRight ? { chamfer: "tr" as const } : {}),
      });
    }
  }
  return out;
}

function buildTCapCells(cols = 9, rows = 5): GridCellDef[] {
  const out: GridCellDef[] = [];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      if (r === 0) {
        out.push({ col: c, row: r, role: c === 0 || c === cols - 1 ? "wing" : "header" });
      } else if (c >= 1 && c <= cols - 2) {
        out.push({ col: c, row: r, role: "body" });
      }
    }
  }
  return out;
}

function buildSteppedChipCells(cols = 9, rows = 5): GridCellDef[] {
  const out: GridCellDef[] = [];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const chamfer =
        c === 0 && r === 0
          ? ("tl" as const)
          : c === cols - 1 && r === rows - 1
            ? ("br" as const)
            : undefined;
      out.push({
        col: c,
        row: r,
        role: r === 0 ? "header" : "body",
        ...(chamfer ? { chamfer } : {}),
      });
    }
  }
  return out;
}

function buildMediaFrameCells(cols = 10, rows = 7): GridCellDef[] {
  const out: GridCellDef[] = [];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const chamfer = c === cols - 1 && r === rows - 1 ? ("br" as const) : undefined;
      out.push({
        col: c,
        row: r,
        role: r === 0 ? "header" : "body",
        ...(chamfer ? { chamfer } : {}),
      });
    }
  }
  return out;
}

export const GEOMETRY_MOLD_CATALOG: readonly GeometryMoldSpec[] = Object.freeze([
  {
    id: "welded-cartridge",
    label: "一体凸肩卡匣",
    labelEn: "Welded Cartridge",
    summary: "中心主体与左右输入/输出轨槽焊为一体，端口嵌入槽位块，支持延长、滚轮省略与分类折叠。",
    summaryEn: "Welded center body with flush side port rails supporting elongation, scroll ellipsis, and category fold.",
    blueprint: createWeldedCartridgeBlueprint(),
  },
  {
    id: "rect",
    label: "标准方卡",
    labelEn: "Standard Card",
    summary: "规整网格卡片，双向对称弹性伸展。",
    summaryEn: "Clean grid card with symmetric elastic scaling.",
    blueprint: {
      version: 2,
      moldId: "rect",
      cellSize: 28,
      cells: rectCells(9, 5),
      elasticCols: [4],
      elasticRows: [2],
      symmetry: "both",
      cornerRadius: 10,
      defaultInputSide: "left",
      defaultOutputSide: "right",
      defaultParamSocketSide: "left",
    },
  },
  {
    id: "convex-wing",
    label: "凸字双翼",
    labelEn: "Convex Wings",
    summary: "中心主体承载内容与滑条，左右对称耳翼专挂输入输出槽位。",
    summaryEn: "Central body for content & controls; symmetric side wings for sockets.",
    blueprint: {
      version: 2,
      moldId: "convex-wing",
      cellSize: 28,
      cells: buildConvexWingCells(8, 5, 1, 3),
      elasticCols: [4, 5],
      elasticRows: [2],
      symmetry: "horizontal",
      cornerRadius: 9,
      defaultInputSide: "left",
      defaultOutputSide: "right",
      defaultParamSocketSide: "left",
    },
  },
  {
    id: "sd-card",
    label: "SD 卡切角",
    labelEn: "SD Cartridge",
    summary: "右上 45° 斜切角 + 左侧卡槽缺口，适合素材、记忆与媒体载体节点。",
    summaryEn: "45° top-right chamfer with side notch, ideal for media & memory cartridges.",
    blueprint: {
      version: 2,
      moldId: "sd-card",
      cellSize: 28,
      cells: buildSdCardCells(8, 6),
      elasticCols: [4],
      elasticRows: [3],
      symmetry: "none",
      cornerRadius: 8,
      defaultInputSide: "left",
      defaultOutputSide: "right",
      defaultParamSocketSide: "left",
    },
  },
  {
    id: "stepped-chip",
    label: "斜角芯片",
    labelEn: "Chamfered Chip",
    summary: "左上/右下对角 45° 机械倒角，适合脚本、工具与控制节点。",
    summaryEn: "Opposing 45° mechanical chamfers for script & control chips.",
    blueprint: {
      version: 2,
      moldId: "stepped-chip",
      cellSize: 28,
      cells: buildSteppedChipCells(9, 5),
      elasticCols: [4],
      elasticRows: [2],
      symmetry: "none",
      cornerRadius: 7,
      defaultInputSide: "left",
      defaultOutputSide: "right",
      defaultParamSocketSide: "left",
    },
  },
  {
    id: "t-cap",
    label: "T 型顶帽",
    labelEn: "T-Cap Module",
    summary: "宽顶帽承接标题与侧翼状态，下方紧凑主体放微参，左右对称联动。",
    summaryEn: "Wide top header cap with recessed lower control bay and horizontal symmetry.",
    blueprint: {
      version: 2,
      moldId: "t-cap",
      cellSize: 28,
      cells: buildTCapCells(9, 5),
      elasticCols: [4],
      elasticRows: [2],
      symmetry: "horizontal",
      cornerRadius: 9,
      defaultInputSide: "left",
      defaultOutputSide: "right",
      defaultParamSocketSide: "left",
    },
  },
  {
    id: "media-frame",
    label: "画幅展框",
    labelEn: "Media Showcase",
    summary: "大面积内容安全区 + 右下微切角，适合生图、视频与产物交付。",
    summaryEn: "Generous safe content box with subtle corner bevel for media & previews.",
    blueprint: {
      version: 2,
      moldId: "media-frame",
      cellSize: 28,
      cells: buildMediaFrameCells(10, 7),
      elasticCols: [5],
      elasticRows: [3],
      symmetry: "none",
      cornerRadius: 10,
      defaultInputSide: "left",
      defaultOutputSide: "right",
      defaultParamSocketSide: "left",
    },
  },
  {
    id: "compact-bar",
    label: "紧凑胶囊条",
    labelEn: "Compact Bar",
    summary: "两格高超紧凑条形模块，适合快速路由、转发与折叠态参考。",
    summaryEn: "Compact 2-row utility bar for routing and minimal inline modules.",
    blueprint: {
      version: 2,
      moldId: "compact-bar",
      cellSize: 28,
      cells: rectCells(7, 2, (_c, r) => (r === 0 ? "header" : "body")),
      elasticCols: [3],
      elasticRows: [1],
      symmetry: "both",
      cornerRadius: 10,
      defaultInputSide: "left",
      defaultOutputSide: "right",
      defaultParamSocketSide: "left",
    },
  },
]);

export function createMoldBlueprint(moldId: string): NodeGeometryBlueprint {
  const found = GEOMETRY_MOLD_CATALOG.find((m) => m.id === moldId) ?? GEOMETRY_MOLD_CATALOG[0]!;
  return structuredClone(found.blueprint);
}

/**
 * 收缩态自动派生：保留原白模的对称基因与右上/左上切角风格，塌缩为 2 行紧凑网格块。
 */
export function deriveCollapsedBlueprint(blueprint: NodeGeometryBlueprint): NodeGeometryBlueprint {
  if (blueprint.collapsedCells && blueprint.collapsedCells.length > 0) {
    return {
      ...blueprint,
      cells: structuredClone(blueprint.collapsedCells),
      elasticCols: [Math.floor(Math.max(1, ...blueprint.collapsedCells.map((c) => c.col)) / 2)],
      elasticRows: [1],
    };
  }
  const maxCol = Math.max(0, ...blueprint.cells.map((c) => c.col));
  const minCol = Math.min(0, ...blueprint.cells.map((c) => c.col));
  const spanCols = Math.max(6, Math.min(9, maxCol - minCol + 1));
  const hasTopRightChamfer = blueprint.cells.some((c) => c.chamfer === "tr");
  const hasTopLeftChamfer = blueprint.cells.some((c) => c.chamfer === "tl");
  const hasWing = blueprint.cells.some((c) => c.role === "wing");

  const cells: GridCellDef[] = [];
  for (let r = 0; r < 2; r += 1) {
    for (let c = 0; c < spanCols; c += 1) {
      const isEdgeWing = hasWing && (c === 0 || c === spanCols - 1);
      const chamfer =
        r === 0 && c === spanCols - 1 && hasTopRightChamfer
          ? ("tr" as const)
          : r === 0 && c === 0 && hasTopLeftChamfer
            ? ("tl" as const)
            : undefined;
      cells.push({
        col: c,
        row: r,
        role: isEdgeWing ? "wing" : r === 0 ? "header" : "body",
        ...(chamfer ? { chamfer } : {}),
      });
    }
  }
  return {
    version: 2,
    moldId: blueprint.moldId,
    cellSize: blueprint.cellSize ?? 28,
    cells,
    elasticCols: [Math.floor(spanCols / 2)],
    elasticRows: [1],
    symmetry: blueprint.symmetry,
    cornerRadius: blueprint.cornerRadius ?? 10,
    defaultInputSide: blueprint.defaultInputSide ?? "left",
    defaultOutputSide: blueprint.defaultOutputSide ?? "right",
    defaultParamSocketSide: blueprint.defaultParamSocketSide ?? "left",
    socketAnchors: blueprint.socketAnchors,
  };
}

/**
 * 旧图谱 / 未显式配置 geometry 的节点无损自动映射为等价网格白模。
 */
export function blueprintFromLegacyPresentation(input: {
  w?: number;
  h?: number;
  shape?: NodeShapeMode;
  borderRadius?: number;
}): NodeGeometryBlueprint {
  const cellSize: 28 = 28;
  const cols = Math.max(4, Math.min(18, Math.round((input.w ?? 252) / cellSize)));
  const rows = Math.max(2, Math.min(14, Math.round((input.h ?? 140) / cellSize)));
  if (input.shape === "compact") {
    return {
      ...createMoldBlueprint("compact-bar"),
      cells: rectCells(Math.max(5, cols), Math.max(2, Math.min(3, rows))),
      elasticCols: [Math.floor(Math.max(5, cols) / 2)],
      elasticRows: [1],
      cornerRadius: input.borderRadius ?? 10,
    };
  }
  if (input.shape === "diamond") {
    const dCols = Math.max(6, cols);
    const dRows = Math.max(4, rows);
    const cells = rectCells(dCols, dRows).map((cell) => {
      if (cell.col === 0 && cell.row === 0) return { ...cell, chamfer: "tl" as const };
      if (cell.col === dCols - 1 && cell.row === 0) return { ...cell, chamfer: "tr" as const };
      if (cell.col === 0 && cell.row === dRows - 1) return { ...cell, chamfer: "bl" as const };
      if (cell.col === dCols - 1 && cell.row === dRows - 1) return { ...cell, chamfer: "br" as const };
      return cell;
    });
    return {
      version: 2,
      moldId: "diamond-legacy",
      cellSize,
      cells,
      elasticCols: [Math.floor(dCols / 2)],
      elasticRows: [Math.floor(dRows / 2)],
      symmetry: "both",
      cornerRadius: input.borderRadius ?? 8,
      defaultInputSide: "left",
      defaultOutputSide: "right",
      defaultParamSocketSide: "left",
    };
  }
  return {
    version: 2,
    moldId: "rect",
    cellSize,
    cells: rectCells(cols, rows),
    elasticCols: [Math.floor(cols / 2)],
    elasticRows: [Math.floor(rows / 2)],
    symmetry: "both",
    cornerRadius: input.borderRadius ?? 10,
    defaultInputSide: "left",
    defaultOutputSide: "right",
    defaultParamSocketSide: "left",
  };
}
