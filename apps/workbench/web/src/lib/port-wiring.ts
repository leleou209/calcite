/**
 * Workbench 前端浏览器安全纯逻辑层（透明门面）：强类型端口演化、投递策略、集合/封包打包与室节点（Chamber）树工具。
 * 核心实现已拆分至 `units/canvas/model/port-wiring-*.ts`（纯 TS，单文件 <= 780 行）。
 */
export {
  CHAMBER_INPUT_BUS_UID,
  CHAMBER_OUTPUT_BUS_UID,
  COLLECTION_PACKABLE_TYPES,
  INPUT_DELIVERY_LABELS,
  INPUT_DELIVERY_LABELS_EN,
  PORT_BUNDLE_MODE_LABELS,
  PORT_BUNDLE_MODE_LABELS_EN,
  PORT_TYPE_LABELS,
  PORT_TYPE_LABELS_EN,
  RAIL_EMPTY_IN_HANDLE_PREFIX,
  RAIL_EMPTY_OUT_HANDLE_PREFIX,
  checkPortCompatibility,
  defaultDeliveryForType,
  getInputDeliveryLabel,
  getPortBundleModeLabel,
  getPortTypeLabel,
  inferOutputDataType,
  localizePortLabel,
  parseRailEmptyHandleId,
  railEmptyHandleId,
  type ChamberBusPinUsage,
  type ChamberPathTarget,
  type ChamberPortSyncDirection,
  type CreateEmptyChamberOptions,
  type DisconnectCleanupPlan,
  type EmptyChamberBundle,
  type PlanDisconnectCleanupInput,
  type PlanWireConnectionInput,
  type PortCompatibilityResult,
  type WireConnectionAction,
  type WireConnectionPlan,
  type WrapSelectionIntoChamberInput,
  type WrapSelectionIntoChamberResult,
} from "../units/canvas/model/port-wiring-schema.ts";
export {
  planDisconnectCleanup,
  planGrowOutputPort,
  planWireConnection,
} from "../units/canvas/model/port-wiring-planner.ts";
export {
  createEmptyChamber,
  getChamberAtPath,
  getChamberBusPinUsage,
  isChamberBusUid,
  isChamberNode,
  syncChamberPorts,
  updateChamberAtPath,
} from "../units/canvas/model/port-wiring-chamber.ts";
export {
  diffTopologiesToOps,
  resolveChamberTestGraphId,
  wrapSelectionIntoChamber,
} from "../units/canvas/model/port-wiring-wrap.ts";
