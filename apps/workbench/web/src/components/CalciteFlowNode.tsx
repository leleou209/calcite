/**
 * W5-5 / W7-3 · Dify 风格富节点卡薄装配壳（`@xyflow/react` 自定义 Node）。
 *
 * U03 单元重构后，核心渲染壳、多类卡片主体与内联暴露参数组件统一收归
 * `apps/workbench/web/src/units/node/`，本文件仅保留 100% 向后兼容的薄门面导出。
 */
import { memo } from "react";
import type { NodeProps } from "@xyflow/react";
import {
  NodeCardShell,
  clampExposedControlNumber,
  fallbackValueForControl,
  generateRandomSeed,
  normalizeExposedControlOptions,
  readExposedBindPath,
  resolveExposedControlValue,
  type CalciteFlowNodeData,
  type CalciteFlowNodeType,
  type ExposedControlDef,
  type ExposedControlOption,
  type ExposedControlType,
  type ExposedControlValue,
} from "../units/node/index.ts";

export type {
  CalciteFlowNodeData,
  CalciteFlowNodeType,
  ExposedControlDef,
  ExposedControlOption,
  ExposedControlType,
  ExposedControlValue,
};

export {
  clampExposedControlNumber,
  fallbackValueForControl,
  generateRandomSeed,
  normalizeExposedControlOptions,
  readExposedBindPath,
  resolveExposedControlValue,
};

export const CalciteFlowNode = memo(function CalciteFlowNode({
  id,
  data,
  selected,
}: NodeProps<CalciteFlowNodeType>) {
  return (
    <NodeCardShell
      id={id}
      data={data}
      selected={selected}
      mode={data.isFactoryPreview ? "preview" : "canvas"}
    />
  );
});

/** 供 FlowCanvas 直接传给 `<ReactFlow nodeTypes={...}>`。 */
export const calciteNodeTypes = { calcite: CalciteFlowNode };
