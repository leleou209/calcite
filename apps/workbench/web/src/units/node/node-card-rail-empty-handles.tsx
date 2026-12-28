/**
 * Node v2.1 轨槽空槽位交互层：
 * - 预制件工厂编辑态（传入 onRailEmptySlotClick）：点击 `+` 按钮直接新建端口；
 * - 主画布工作室态（mode === "studio" && !isFactoryPreview）：渲染真实 ReactFlow `<Handle>`，
 *   支持从空输出槽位直接拖出连线、或向空输入槽位拖入连线，松手自动生长新端口并完成连接。
 */
import { Handle, Position } from "@xyflow/react";
import type { CSSProperties } from "react";
import type { SocketEdgeSide } from "../../types.ts";
import { UiIcon } from "../../components/icons.tsx";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import { railEmptyHandleId } from "../../lib/port-wiring.ts";
import type { CompiledRailTrack } from "./geometry/welded-rail-geometry.ts";
import type { CalciteFlowNodeData } from "./node-card-types.ts";

function socketSideToPosition(side: SocketEdgeSide): Position {
  if (side === "right") return Position.Right;
  if (side === "top") return Position.Top;
  if (side === "bottom") return Position.Bottom;
  return Position.Left;
}

export interface NodeRailEmptySlotsProps {
  readonly rail: CompiledRailTrack;
  readonly data: CalciteFlowNodeData;
  readonly locale: LocaleId;
  readonly onWheel?: (e: { deltaX?: number; deltaY: number; stopPropagation(): void }) => void;
}

export function NodeRailEmptySlots({
  rail,
  data,
  locale,
  onWheel,
}: NodeRailEmptySlotsProps) {
  if (rail.emptySlots.length === 0) return null;

  if (data.onRailEmptySlotClick) {
    return (
      <>
        {rail.emptySlots.map((slot, idx) => (
          <button
            key={`empty-add-${rail.direction}-${idx}`}
            type="button"
            className="calcite-rail-empty-slot-btn nodrag nopan"
            data-testid={`calcite-rail-empty-add-${rail.direction}-${idx}`}
            title={pickLocale(
              locale,
              rail.direction === "in" ? "在此空槽位新增输入端口" : "在此空槽位新增输出端口",
              rail.direction === "in" ? "Add input port here" : "Add output port here",
            )}
            aria-label={pickLocale(
              locale,
              rail.direction === "in" ? "新增输入端口" : "新增输出端口",
              rail.direction === "in" ? "Add input port" : "Add output port",
            )}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              data.onRailEmptySlotClick?.(rail.direction, idx);
            }}
            style={{ left: slot.x, top: slot.y, width: slot.size, height: slot.size }}
          >
            <UiIcon name="plus" size={11} />
          </button>
        ))}
      </>
    );
  }

  if (data.mode !== "studio" || data.isFactoryPreview) return null;

  const isInput = rail.direction === "in";
  const handlePosition = socketSideToPosition(rail.side);
  const slotTitle = isInput
    ? pickLocale(
        locale,
        "空输入槽位 · 拖线至此自动新建输入端口",
        "Empty input slot · Drop a wire here to create an input port",
      )
    : pickLocale(
        locale,
        "空输出槽位 · 拖出连线自动新建输出端口",
        "Empty output slot · Drag out a wire to create an output port",
      );

  return (
    <>
      {rail.emptySlots.map((slot, idx) => {
        const handleId = railEmptyHandleId(rail.direction, idx);
        const cx = slot.x + slot.size / 2;
        const cy = slot.y + slot.size / 2;
        return (
          <Handle
            key={handleId}
            id={handleId}
            type={isInput ? "target" : "source"}
            position={handlePosition}
            title={slotTitle}
            className={`calcite-port-handle ${isInput ? "calcite-port-target" : "calcite-port-source"} calcite-socket-box has-geo-coord is-rail-slot is-rail-empty-slot${rail.overflowing ? " nowheel" : ""}`}
            data-testid={`calcite-rail-empty-handle-${rail.direction}-${idx}`}
            data-rail-empty-slot="true"
            data-rail-empty-direction={rail.direction}
            onWheel={onWheel}
            style={{
              left: `${cx}px`,
              top: `${cy}px`,
              right: "auto",
              bottom: "auto",
              width: slot.size,
              height: slot.size,
            } as CSSProperties}
          >
            <span aria-hidden="true" className="calcite-rail-empty-slot-plus">
              <UiIcon name="plus" size={11} />
            </span>
            <span aria-hidden="true" className="calcite-port-hit" />
          </Handle>
        );
      })}
    </>
  );
}
