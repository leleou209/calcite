/** 图域依赖的预制件端口（结构类型；@calcite/prefab 的 PrefabRegistry 天然满足）。 */
import type {
  NodeConfig,
  NodeInstanceDef,
  NodePrefabDef,
  OverrideDiff,
} from "@calcite/contract";

export interface PrefabRegistryPort {
  get(prefabId: string): NodePrefabDef | undefined;
  resolveChain(prefabId: string): NodePrefabDef[];
  resolveInstance(instance: NodeInstanceDef): NodeConfig;
  diffOverrides(instance: NodeInstanceDef): OverrideDiff[];
}
