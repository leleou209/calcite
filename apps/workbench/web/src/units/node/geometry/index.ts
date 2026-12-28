export {
  GEOMETRY_MOLD_CATALOG,
  blueprintFromLegacyPresentation,
  createMoldBlueprint,
  deriveCollapsedBlueprint,
  type GeometryMoldSpec,
} from "./grid-geometry-presets.ts";
export {
  compileNodeGeometry,
  isGridConnected,
  toggleCellWithSymmetry,
  toggleChamferWithSymmetry,
  validChamfersForCell,
  type CompileGeometryRuntimeInput,
  type CompiledGeometryEdge,
  type CompiledGeometryVertex,
  type CompiledGridCell,
  type CompiledNodeGeometry,
  type CompiledSocketSlot,
  type RuntimeSocketSpec,
} from "./grid-geometry-compiler.ts";
export {
  buildCompiledVerticesAndEdges,
  classifyEdgeSide,
  compilePolygonGeometry,
  computePolygonSafeContentRect,
  ensureClockwise,
  projectPointOntoPolygonPerimeter,
} from "./polygon-geometry-compiler.ts";
export {
  DEFAULT_WELDED_SHOULDER_DROP,
  clampShoulderDrop,
  compileWeldedRailGeometry,
  createWeldedCartridgeBlueprint,
  classifyPortCategory,
  normalizeRailConfig,
  type CompiledRailDockTile,
  type CompiledRailEmptySlot,
  type CompiledRailTrack,
  type PortCategoryInfo,
  type WeldedBodyBounds,
  type WeldedRailBridgeCue,
} from "./welded-rail-geometry.ts";
export {
  blueprintToPolygon,
  finalizePenPolygon,
  hasSelfIntersection,
  insertVertexOnEdge,
  moveEdgeWithSymmetry,
  moveVertexWithSymmetry,
  removeVertexFromPolygon,
  segmentsIntersect,
  stretchGeometryBlueprint,
} from "./polygon-geometry-editor.ts";
