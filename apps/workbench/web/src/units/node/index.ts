/**
 * U03 Node Unit public barrel export.
 */
import "./node-unit-views.tsx";

export {
  NODE_UNIT_REGISTRY,
  SHARED_NODE_SPECS,
  getNodeUnitSpec,
  getSharedNodeSpec,
  matchSharedNodeSpec,
  resolveNodeUnitSpec,
  type SharedNodeMatchContext,
  type SharedNodeSpec,
  type WorkbenchNodeUiSpec,
} from "./node-unit-registry.ts";

export { NodeCardShell, type NodeCardShellProps } from "./NodeCardShell.tsx";
export {
  NodeDesignPortEditor,
  BUNDLE_MODE_OPTIONS,
  DELIVERY_OPTIONS,
  INPUT_ROLES,
  OUTPUT_ROLES,
  PORT_TYPES,
  nextPortId,
  type NodeDesignPortEditorProps,
} from "./NodeDesignPortEditor.tsx";

export {
  clampExposedControlNumber,
  collapsedHandleOffset,
  collapsedPortHandleOffset,
  computeInnerBorderRadius,
  fallbackValueForControl,
  formatPortMetaTags,
  generateRandomSeed,
  handleOffsetStyle,
  handlePositionsFor,
  normalizeExposedControlOptions,
  pseudoNode,
  readExposedBindPath,
  resolveExposedControlValue,
} from "./node-card-helpers.ts";

export type {
  CalciteFlowNodeData,
  CalciteFlowNodeType,
  DisplayAttachment,
  ExposedControlDef,
  ExposedControlOption,
  ExposedControlType,
  ExposedControlValue,
  NodeCardBodyComponent,
  NodeCardBodyProps,
  NodeCardHeaderComponent,
  NodeCardHeaderProps,
  NodeInspectorSectionComponent,
  NodeInspectorSectionProps,
} from "./node-card-types.ts";
