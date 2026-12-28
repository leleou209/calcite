/**
 * @calcite/prefab —— 内置预制件按需选配的 Node v2 白模几何蓝图构造器（零外部依赖，深冻结安全）。
 */
import type { GridCellDef, NodeGeometryBlueprint } from "@calcite/contract";

function fillRect(
  cols: number,
  rows: number,
  roleFn?: (col: number, row: number) => GridCellDef["role"],
): GridCellDef[] {
  const out: GridCellDef[] = [];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      out.push({ col: c, row: r, role: roleFn ? roleFn(c, r) : r === 0 ? "header" : "body" });
    }
  }
  return out;
}

/** 凸字双翼芯片（左右各 1 列对称端口翼 + 中心主内容区，端口增多自动弹性扩行并双侧镜像联动）。 */
export function convexWingBlueprint(rows = 6): NodeGeometryBlueprint {
  const cells: GridCellDef[] = [];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 1; c <= 8; c += 1) {
      cells.push({ col: c, row: r, role: r === 0 ? "header" : "body" });
    }
  }
  for (let r = 1; r <= rows - 2; r += 1) {
    cells.push({ col: 0, row: r, role: "wing" });
    cells.push({ col: 9, row: r, role: "wing" });
  }
  return {
    version: 2,
    moldId: "convex-wing",
    cellSize: 28,
    cells,
    elasticCols: [4, 5],
    elasticRows: [Math.floor(rows / 2)],
    symmetry: "horizontal",
    cornerRadius: 10,
    defaultInputSide: "left",
    defaultOutputSide: "right",
    defaultParamSocketSide: "left",
  };
}

/** SD 卡切角卡（右上 45° 斜切角，经典静态素材/存储卡语义）。 */
export function sdCardBlueprint(rows = 5): NodeGeometryBlueprint {
  const cells = fillRect(9, rows).map((cell) =>
    cell.col === 8 && cell.row === 0 ? { ...cell, chamfer: "tr" as const } : cell,
  );
  return {
    version: 2,
    moldId: "sd-card",
    cellSize: 28,
    cells,
    elasticCols: [4],
    elasticRows: [2],
    symmetry: "none",
    cornerRadius: 10,
    defaultInputSide: "left",
    defaultOutputSide: "right",
    defaultParamSocketSide: "left",
  };
}

/** 斜角运算芯片（左上 + 右下双 45° 对角切角，脚本/路由引擎辨识度极高）。 */
export function steppedChipBlueprint(rows = 5): NodeGeometryBlueprint {
  const cells = fillRect(9, rows).map((cell) => {
    if (cell.col === 0 && cell.row === 0) return { ...cell, chamfer: "tl" as const };
    if (cell.col === 8 && cell.row === rows - 1) return { ...cell, chamfer: "br" as const };
    return cell;
  });
  return {
    version: 2,
    moldId: "stepped-chip",
    cellSize: 28,
    cells,
    elasticCols: [4],
    elasticRows: [2],
    symmetry: "none",
    cornerRadius: 8,
    defaultInputSide: "left",
    defaultOutputSide: "right",
    defaultParamSocketSide: "left",
  };
}

/** T 型顶帽（顶部宽额标题带 + 下方对称收束主体，适合规划器与验收官）。 */
export function tCapBlueprint(rows = 5): NodeGeometryBlueprint {
  const cells: GridCellDef[] = [];
  for (let c = 0; c < 10; c += 1) {
    cells.push({ col: c, row: 0, role: "header" });
  }
  for (let r = 1; r < rows; r += 1) {
    for (let c = 1; c <= 8; c += 1) {
      cells.push({ col: c, row: r, role: "body" });
    }
  }
  return {
    version: 2,
    moldId: "t-cap",
    cellSize: 28,
    cells,
    elasticCols: [4, 5],
    elasticRows: [2],
    symmetry: "horizontal",
    cornerRadius: 10,
    defaultInputSide: "left",
    defaultOutputSide: "right",
    defaultParamSocketSide: "left",
  };
}
