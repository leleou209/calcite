/**
 * Node v2 · 预制件工厂「轮廓、轨翼样式与自由方格坐标系雕刻台」。
 *
 * 能力：
 * - 起手造型模具下拉（支持分体桥接 / 一体焊接卡匣、方格白模与自定义多边形）；
 * - 轨翼样式（分体桥接默认 / 一体焊接）与肩部台阶微调（对称与画笔工具统一归口舞台工具栏，端口溢出与槽数统一归口「接口 -> 端口显示行为」）；
 * - 实时 X/Y 坐标系交互点格与弹性行列轴切换（单连通断岛防护）；
 * - 零硬编码色值（严格遵守 AG-02）。
 */
import { useState } from "react";
import type {
  CornerChamfer,
  NodeGeometryBlueprint,
  NodeShapeMode,
} from "../../types.ts";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import { CalciteMenu, CalciteSelect } from "../../components/CalciteUi.tsx";
import { UiIcon } from "../../components/icons.tsx";
import {
  GEOMETRY_MOLD_CATALOG,
  blueprintFromLegacyPresentation,
  compileNodeGeometry,
  createMoldBlueprint,
  createWeldedCartridgeBlueprint,
  normalizeRailConfig,
  toggleCellWithSymmetry,
  toggleChamferWithSymmetry,
} from "../node/geometry/index.ts";
import { InspectorScrubField } from "./InspectorScrubField.tsx";

type SculptTool = "body" | "wing" | "chamfer" | "erase";

function ChamferGlyph({ chamfer }: { chamfer: CornerChamfer }) {
  const pts =
    chamfer === "tl"
      ? "1,11 11,1 11,11"
      : chamfer === "tr"
        ? "1,1 11,11 1,11"
        : chamfer === "bl"
          ? "1,1 11,1 11,11"
          : "1,1 11,1 1,11";
  return (
    <svg width="10" height="10" viewBox="0 0 12 12" aria-hidden="true">
      <polygon points={pts} fill="currentColor" opacity="0.82" />
    </svg>
  );
}

export interface GeometryGridSculptorProps {
  readonly locale: LocaleId;
  readonly geometry?: NodeGeometryBlueprint;
  readonly fallbackShape: NodeShapeMode;
  readonly fallbackW: number;
  readonly fallbackH: number;
  readonly isBuiltin?: boolean;
  readonly onChangeGeometry: (next: NodeGeometryBlueprint | undefined) => void;
  readonly onResetGeometry?: () => void;
  readonly onOpenPenTool?: () => void;
  readonly onBlockedIsland?: () => void;
}

export function GeometryGridSculptor({
  locale,
  geometry,
  fallbackShape,
  fallbackW,
  fallbackH,
  onChangeGeometry,
  onResetGeometry,
  onBlockedIsland,
}: GeometryGridSculptorProps) {
  const [tool, setTool] = useState<SculptTool>("body");

  const isPolygonMode = geometry?.mode === "polygon" && (geometry.vertices?.length ?? 0) >= 3;
  const isWeldedMode =
    geometry?.mode === "welded" ||
    Boolean(geometry?.rail?.enabled) ||
    (!geometry && fallbackShape === "card");
  const activeBlueprint: NodeGeometryBlueprint =
    geometry ??
    (fallbackShape === "card"
      ? createWeldedCartridgeBlueprint({
          bodyWidth: Math.max(220, fallbackW),
          bodyHeight: Math.max(168, fallbackH),
        })
      : blueprintFromLegacyPresentation({
          shape: fallbackShape,
          w: fallbackW,
          h: fallbackH,
        }));
  const activeRail = normalizeRailConfig(activeBlueprint.rail);
  const compiled = compileNodeGeometry(activeBlueprint);
  const cellMap = new Map(activeBlueprint.cells.map((c) => [`${c.col},${c.row}`, c] as const));
  const maxCol =
    activeBlueprint.cells.length > 0
      ? Math.max(compiled.cols - 1, ...activeBlueprint.cells.map((c) => c.col))
      : Math.max(3, compiled.cols - 1);
  const maxRow =
    activeBlueprint.cells.length > 0
      ? Math.max(compiled.rows - 1, ...activeBlueprint.cells.map((c) => c.row))
      : Math.max(1, compiled.rows - 1);
  const gridCols = Math.min(14, Math.max(4, maxCol + 1));
  const gridRows = Math.min(10, Math.max(2, maxRow + 1));

  const commit = (next: NodeGeometryBlueprint) => {
    onChangeGeometry(next);
  };

  const toggleElasticCol = (col: number) => {
    const cur = activeBlueprint.elasticCols ?? [];
    const exists = cur.includes(col);
    const next = exists ? cur.filter((c) => c !== col) : [...cur, col].sort((a, b) => a - b);
    commit({ ...activeBlueprint, elasticCols: next.length > 0 ? next : [Math.floor(gridCols / 2)] });
  };

  const toggleElasticRow = (row: number) => {
    const cur = activeBlueprint.elasticRows ?? [];
    const exists = cur.includes(row);
    const next = exists ? cur.filter((r) => r !== row) : [...cur, row].sort((a, b) => a - b);
    commit({ ...activeBlueprint, elasticRows: next.length > 0 ? next : [Math.floor(gridRows / 2)] });
  };

  const handleCellClick = (col: number, row: number) => {
    const existing = cellMap.get(`${col},${row}`);
    if (tool === "chamfer") {
      if (!existing) return;
      commit(toggleChamferWithSymmetry(activeBlueprint, col, row));
      return;
    }
    if (tool === "erase") {
      if (!existing) return;
      const next = toggleCellWithSymmetry(activeBlueprint, col, row, "remove");
      if (next.cells.length === activeBlueprint.cells.length) {
        onBlockedIsland?.();
        return;
      }
      commit(next);
      return;
    }
    if (existing && existing.role === tool) {
      const next = toggleCellWithSymmetry(activeBlueprint, col, row, "remove");
      if (next.cells.length === activeBlueprint.cells.length) {
        onBlockedIsland?.();
        return;
      }
      commit(next);
      return;
    }
    commit(toggleCellWithSymmetry(activeBlueprint, col, row, "add", tool));
  };

  const growCanvas = (axis: "col" | "row") => {
    if (axis === "col" && gridCols < 13) {
      commit(toggleCellWithSymmetry(activeBlueprint, gridCols, Math.floor(gridRows / 2), "add", "wing"));
    } else if (axis === "row" && gridRows < 9) {
      commit(toggleCellWithSymmetry(activeBlueprint, Math.floor(gridCols / 2), gridRows, "add", "body"));
    }
  };

  const activeMoldValue = geometry
    ? (geometry.moldId ?? (isWeldedMode ? "welded-cartridge" : "custom"))
    : isWeldedMode
      ? "welded-cartridge"
      : "__classic__";

  return (
    <section className="pf-section" data-testid="pf-geometry-sculptor">
      <div className="pf-section-title">
        <span>{pickLocale(locale, "节点轮廓与轨翼", "Silhouette & Rails")}</span>
        <div className="pf-inline-actions">
          <span className="pf-section-sub mono" data-testid="pf-geo-dims">
            {isWeldedMode
              ? `${compiled.width}×${compiled.height}`
              : isPolygonMode
                ? `${compiled.vertices.length}v · ${compiled.width}×${compiled.height}`
                : `${compiled.cols}×${compiled.rows}`}
          </span>
          {onResetGeometry && Boolean(geometry) && (
            <button
              type="button"
              className="pf-link-btn"
              data-testid="pf-reset-shape-btn"
              onClick={onResetGeometry}
            >
              {pickLocale(locale, "还原默认造型", "Reset Shape")}
            </button>
          )}
        </div>
      </div>

      {/* 1. 起手造型下拉 */}
      <div className="pf-field" data-testid="pf-geo-molds">
        <span>{pickLocale(locale, "起手造型", "Base Shape")}</span>
        <CalciteSelect
          compact
          data-testid="pf-mold-select"
          value={activeMoldValue}
          options={[
            ...(!geometry && !isWeldedMode
              ? [{ value: "__classic__", label: pickLocale(locale, "经典卡片形态", "Classic Shape") }]
              : []),
            ...GEOMETRY_MOLD_CATALOG.map((mold) => ({
              value: mold.id,
              label:
                mold.id === "welded-cartridge"
                  ? pickLocale(locale, "模块化轨翼卡匣", "Modular Wing Cartridge")
                  : pickLocale(locale, mold.label, mold.labelEn),
            })),
            ...(geometry && !GEOMETRY_MOLD_CATALOG.some((m) => m.id === geometry.moldId)
              ? [{ value: geometry.moldId ?? "custom", label: pickLocale(locale, "自定义多边形", "Custom Polygon") }]
              : []),
          ]}
          onValueChange={(v) => {
            if (GEOMETRY_MOLD_CATALOG.some((m) => m.id === v)) {
              commit(createMoldBlueprint(v));
            }
          }}
        />
      </div>

      {/* 2. 分体桥接 / 一体焊接轨翼参数 或 多边形摘要 或 方格雕刻台 */}
      {isWeldedMode ? (
        <div className="pf-welded-rail-params" data-testid="pf-welded-rail-params">
          <div className="pf-grid-2">
            <div className="pf-field">
              <span>{pickLocale(locale, "轨翼样式", "Rail Style")}</span>
              <CalciteSelect
                compact
                data-testid="pf-rail-style-select"
                value={activeRail.railStyle}
                options={[
                  { value: "bridged", label: pickLocale(locale, "分体桥接（默认）", "Bridged Pods (Default)") },
                  { value: "welded", label: pickLocale(locale, "一体焊接", "Welded Shell") },
                ]}
                onValueChange={(style) =>
                  commit({
                    ...activeBlueprint,
                    mode: "welded",
                    rail: { ...activeRail, railStyle: style as "bridged" | "welded" },
                  })
                }
              />
            </div>

            <InspectorScrubField
              label={pickLocale(locale, "肩", "S")}
              title={pickLocale(locale, "肩部台阶下沉高度 (px)", "Shoulder Drop (px)")}
              value={activeRail.shoulderDrop}
              min={0}
              max={120}
              step={4}
              unit="px"
              testId="pf-rail-shoulder-input"
              onChange={(next) =>
                commit({
                  ...activeBlueprint,
                  mode: "welded",
                  rail: { ...activeRail, shoulderDrop: Math.max(0, Math.min(120, Math.round(next))) },
                })
              }
            />
          </div>
        </div>
      ) : isPolygonMode ? (
        <div className="pf-poly-compact-row" data-testid="pf-polygon-mode-banner">
          <span>
            {pickLocale(
              locale,
              `自由多边形 · ${compiled.vertices.length} 顶点（可在顶部工具栏切画笔重绘）`,
              `Polygon · ${compiled.vertices.length} vertices (switch to Pen in top bar to redraw)`,
            )}
          </span>
        </div>
      ) : (
        <>
          <div className="pf-field">
            <span>{pickLocale(locale, "格距", "Cell Unit")}</span>
            <CalciteSelect
              compact
              data-testid="pf-cellsize-select"
              value={String(activeBlueprint.cellSize ?? 28)}
              options={[
                { value: "24", label: "24 px" },
                { value: "28", label: "28 px" },
                { value: "32", label: "32 px" },
              ]}
              onValueChange={(sz) =>
                commit({ ...activeBlueprint, cellSize: Number(sz) as 24 | 28 | 32 })
              }
            />
          </div>

          <div className="pf-sculpt-bar" data-testid="pf-sculpt-tools">
            <CalciteSelect
              compact
              data-testid="pf-sculpt-tool-select"
              ariaLabel={pickLocale(locale, "雕刻画笔", "Sculpt Brush")}
              value={tool}
              options={[
                { value: "body", label: pickLocale(locale, "画笔 · 主体格", "Brush · Body") },
                { value: "wing", label: pickLocale(locale, "画笔 · 端口翼格", "Brush · Wing") },
                { value: "chamfer", label: pickLocale(locale, "画笔 · 45° 斜切", "Brush · 45° Chamfer") },
                { value: "erase", label: pickLocale(locale, "画笔 · 擦格", "Brush · Erase") },
              ]}
              onValueChange={(v) => setTool(v as SculptTool)}
            />
            <CalciteMenu
              align="end"
              testId="pf-sculpt-grid-menu"
              items={[
                {
                  key: "grow-col",
                  label: pickLocale(locale, "扩增 1 列", "Add 1 Column"),
                  icon: <UiIcon name="plus" size={11} />,
                  disabled: gridCols >= 13,
                  testId: "pf-sculpt-grow-col",
                  onSelect: () => growCanvas("col"),
                },
                {
                  key: "grow-row",
                  label: pickLocale(locale, "扩增 1 行", "Add 1 Row"),
                  icon: <UiIcon name="plus" size={11} />,
                  disabled: gridRows >= 9,
                  testId: "pf-sculpt-grow-row",
                  onSelect: () => growCanvas("row"),
                },
              ]}
              trigger={
                <button
                  type="button"
                  className="pf-mini-btn"
                  data-testid="pf-sculpt-grid-menu-btn"
                >
                  <UiIcon name="grid" size={11} /> {pickLocale(locale, "网格", "Grid")}{" "}
                  <UiIcon name="chevron-down" size={10} />
                </button>
              }
            />
          </div>

          {/* 3. X / Y 坐标系可交互点格矩阵（点击轴坐标切换弹性行/列） */}
          <div
            className="pf-sculpt-grid"
            data-testid="pf-sculpt-matrix"
            style={{
              gridTemplateColumns: `22px repeat(${gridCols}, 22px)`,
              overflowX: "auto",
            }}
          >
            <span
              className="pf-sculpt-axis-btn"
              title={pickLocale(locale, "点击行列编号切换弹性轴", "Click axis numbers to toggle elastic bands")}
            >
              XY
            </span>
            {Array.from({ length: gridCols }, (_, col) => {
              const isElastic = activeBlueprint.elasticCols.includes(col);
              return (
                <button
                  key={`cx-${col}`}
                  type="button"
                  className={`pf-sculpt-axis-btn${isElastic ? " is-elastic" : ""}`}
                  data-testid={`pf-elastic-col-${col}`}
                  title={pickLocale(locale, `第 ${col} 列：切换弹性列`, `Col ${col}: toggle elastic`)}
                  onClick={() => toggleElasticCol(col)}
                >
                  {col}
                </button>
              );
            })}

            {Array.from({ length: gridRows }, (_, row) => {
              const isElasticRow = activeBlueprint.elasticRows.includes(row);
              return [
                <button
                  key={`ry-${row}`}
                  type="button"
                  className={`pf-sculpt-axis-btn${isElasticRow ? " is-elastic" : ""}`}
                  data-testid={`pf-elastic-row-${row}`}
                  title={pickLocale(locale, `第 ${row} 行：切换弹性行`, `Row ${row}: toggle elastic`)}
                  onClick={() => toggleElasticRow(row)}
                >
                  {row}
                </button>,
                ...Array.from({ length: gridCols }, (_, col) => {
                  const cell = cellMap.get(`${col},${row}`);
                  return (
                    <button
                      key={`cell-${col}-${row}`}
                      type="button"
                      className={`pf-sculpt-cell${cell ? ` is-on role-${cell.role}` : ""}${cell?.chamfer ? " has-chamfer" : ""}`}
                      data-testid={`pf-sculpt-cell-${col}-${row}`}
                      data-cell-role={cell?.role ?? "empty"}
                      data-cell-chamfer={cell?.chamfer ?? ""}
                      title={`(${col}, ${row})`}
                      onClick={() => handleCellClick(col, row)}
                    >
                      {cell?.chamfer ? <ChamferGlyph chamfer={cell.chamfer} /> : cell?.role === "wing" ? "W" : null}
                    </button>
                  );
                }),
              ];
            })}
          </div>
        </>
      )}
    </section>
  );
}
