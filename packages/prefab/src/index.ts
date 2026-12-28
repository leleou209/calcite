/**
 * @calcite/prefab —— Unity 式预制件库（PrefabRegistry / Variant / Override）。
 *
 * 内置 14 个只读预制件（W7-1 起：原 11 个 + source-media / source-text / sink-preview）；
 * 工作区自定义件（ws:）支持继承链、Override Diff / Apply / Revert。
 */
export { BUILTIN_PREFABS, PRIMITIVE_FALLBACK_DEFAULTS } from "./builtins.ts";
export {
  BUILTIN_CODEX_AGENT_PLUGIN_MANIFEST,
  BUILTIN_CLAUDE_AGENT_PLUGIN_MANIFEST,
  BUILTIN_PI_AGENT_PLUGIN_MANIFEST,
  BUILTIN_EXTERNAL_AGENT_PLUGIN_MANIFESTS,
} from "./plugins/codex-agent.plugin.ts";
export {
  defaultNodeSize,
  isLegacyLayoutSize,
  resolveEffectiveNodeSize,
  LAYOUT_NODE_BASE_W,
  LAYOUT_NODE_BASE_H,
  LAYOUT_NODE_MIN_W,
  LAYOUT_NODE_MIN_H,
  LAYOUT_MEDIA_MIN_W,
  LAYOUT_MEDIA_MIN_H,
  LAYOUT_GRID_STEP,
  LAYOUT_COL_GAP,
  LAYOUT_COL_GAP_MIN,
  LAYOUT_ROW_GAP,
  LAYOUT_ROW_GAP_MIN,
  LAYOUT_VIEWPORT_DEFAULTS,
  LAYOUT_DELIVERY_MEDIA_RESERVE_H,
  clampLayoutGap,
  type EffectiveNodeSize,
  type EffectiveNodeSizeInput,
  type LayoutViewport,
  type NodeDefaultSize,
} from "./layout-size.ts";
export {
  PrefabRegistry,
  encodePrefabFileComponent,
  type PrefabListFilter,
  type PrefabRegistryOptions,
} from "./registry.ts";
export {
  SHARED_NODE_SPECS,
  getSharedNodeSpec,
  matchSharedNodeSpec,
} from "./shared-node-specs.ts";
export { READONLY_TOOLS, WRITE_TOOLS } from "./tools.ts";
