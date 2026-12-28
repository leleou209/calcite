/**
 * @calcite/graph —— RT-5 批量预制件用法升级引擎（纯逻辑，零 I/O）。
 *
 * 语义约定：
 * - `planPrefabUsagesUpgrade(graphs, prefabId, targetVersion, registry)`：
 *   纯只读 dry-run 预演，扫描所有图（含任意深度嵌套室节点 `inlineGraph`）中直接绑定 `prefabId` 的活跃实例，
 *   输出逐图/逐节点的版本差值（`fromVersion -> toVersion`）、完整保留的实例覆盖键（`preservedOverrideKeys`）、
 *   将由新版本预制件自动继承生效的默认字段键（`newlyInheritedDefaultKeys`），以及与新默认值一致的可选冗余键。
 * - `applyPrefabUsagesUpgrade(graphs, prefabId, targetVersion, registry, opts)`：
 *   不可变批量升级，将目标节点的 `syncedPrefabVersion` 精确推进至 `targetVersion`，
 *   默认 100% 保留全部显式实例覆盖（`overrides`），绝不静默抹除用户个体定制。
 */
import {
  PrefabError,
  type GraphTopologyDef,
  type NodeConfig,
  type NodeInstanceDef,
  type NodePrefabDef,
} from "@calcite/contract";
import type { PrefabRegistryPort } from "./ports.ts";

export interface PrefabUsageUpgradeNodePlan {
  graphId: string;
  graphName: string;
  nodeUid: string;
  nodeLabel: string;
  /** 位于室节点内部时记录外层到内层的室 UID 路径；顶层节点为空数组。 */
  chamberPath: string[];
  prefabId: string;
  fromVersion: number | undefined;
  toVersion: number;
  needsUpgrade: boolean;
  /** 升级后完整保留的实例覆盖字段键（字典序）。 */
  preservedOverrideKeys: string[];
  /** 实例未覆盖、因而将从预制件新版本继承生效的默认字段键（含嵌套对象新增子键 `parent.child`，字典序）。 */
  newlyInheritedDefaultKeys: string[];
  /** 与目标预制件默认值完全等价的冗余覆盖键（仅报告；仅在 `pruneRedundantOverrides: true` 时移除）。 */
  redundantOverrideKeys: string[];
}

export interface PrefabUsageUpgradeGraphPlan {
  graphId: string;
  graphName: string;
  matchedNodes: number;
  upgradableNodes: number;
  nodes: PrefabUsageUpgradeNodePlan[];
}

export interface PrefabUsagesUpgradePlan {
  prefabId: string;
  targetVersion: number;
  currentRegistryVersion: number;
  dryRun: true;
  totalMatchedNodes: number;
  totalUpgradableNodes: number;
  affectedGraphIds: string[];
  graphs: PrefabUsageUpgradeGraphPlan[];
}

export interface ApplyPrefabUsagesUpgradeOptions {
  /** 可选：仅升级指定图 ID；缺省涵盖全部受影响图。 */
  graphIds?: readonly string[];
  /** 可选：仅升级指定节点 UID；缺省涵盖全部命中节点。 */
  nodeUids?: readonly string[];
  /** 可选：若为 true，同时清理与新版本预制件默认值等价的冗余覆盖键（默认 false，严格保留全部显式 overrides）。 */
  pruneRedundantOverrides?: boolean;
  /** 若为 true，即使节点已处于 `targetVersion` 也执行一次同步（默认 false，幂等跳过）。 */
  force?: boolean;
}

export interface ApplyPrefabUsagesUpgradeResult {
  prefabId: string;
  targetVersion: number;
  upgradedGraphIds: string[];
  upgradedNodesCount: number;
  graphs: GraphTopologyDef[];
  plan: PrefabUsagesUpgradePlan;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collectChainDefaultKeys(chain: readonly NodePrefabDef[]): Map<string, Record<string, unknown> | true> {
  const merged = new Map<string, Record<string, unknown> | true>();
  for (const def of chain) {
    const defaults = def.defaults as Record<string, unknown>;
    for (const [key, val] of Object.entries(defaults)) {
      if (val === undefined) {
        merged.delete(key);
        continue;
      }
      if (isPlainObject(val)) {
        const prev = merged.get(key);
        const obj: Record<string, unknown> = isPlainObject(prev) ? { ...prev } : {};
        for (const [subKey, subVal] of Object.entries(val)) {
          if (subVal === undefined) delete obj[subKey];
          else obj[subKey] = subVal;
        }
        merged.set(key, obj);
      } else {
        merged.set(key, true);
      }
    }
  }
  return merged;
}

function resolveSafeNodeLabel(node: NodeInstanceDef, registry: PrefabRegistryPort, targetDef: NodePrefabDef): string {
  try {
    const resolved = registry.resolveInstance(node);
    if (typeof resolved.label === "string" && resolved.label.length > 0) return resolved.label;
  } catch {
    /* fallback */
  }
  return node.overrides.label ?? targetDef.name ?? node.uid;
}

function inspectNodeUpgrade(
  graphId: string,
  graphName: string,
  node: NodeInstanceDef,
  chamberPath: readonly string[],
  prefabId: string,
  targetVersion: number,
  targetDef: NodePrefabDef,
  chainDefaults: Map<string, Record<string, unknown> | true>,
  registry: PrefabRegistryPort,
): PrefabUsageUpgradeNodePlan {
  const overrideRecord = (node.overrides ?? {}) as Record<string, unknown>;
  const explicitOverrideKeys = Object.keys(overrideRecord)
    .filter((k) => overrideRecord[k] !== undefined)
    .sort((a, b) => a.localeCompare(b));
  const explicitOverrideSet = new Set(explicitOverrideKeys);

  let diffFieldSet: Set<string>;
  try {
    diffFieldSet = new Set(registry.diffOverrides(node).map((d) => String(d.field)));
  } catch {
    diffFieldSet = new Set(explicitOverrideKeys);
  }

  const redundantOverrideKeys = explicitOverrideKeys.filter((k) => !diffFieldSet.has(k));
  const preservedOverrideKeys = explicitOverrideKeys.slice();

  const newlyInheritedSet = new Set<string>();
  for (const [key, defaultSpec] of chainDefaults.entries()) {
    if (!explicitOverrideSet.has(key)) {
      newlyInheritedSet.add(key);
      continue;
    }
    const instVal = overrideRecord[key];
    if (isPlainObject(defaultSpec) && isPlainObject(instVal)) {
      for (const subKey of Object.keys(defaultSpec)) {
        if (!Object.prototype.hasOwnProperty.call(instVal, subKey) || instVal[subKey] === undefined) {
          newlyInheritedSet.add(`${key}.${subKey}`);
        }
      }
    }
  }

  return {
    graphId,
    graphName,
    nodeUid: node.uid,
    nodeLabel: resolveSafeNodeLabel(node, registry, targetDef),
    chamberPath: [...chamberPath],
    prefabId,
    fromVersion: node.syncedPrefabVersion,
    toVersion: targetVersion,
    needsUpgrade: node.syncedPrefabVersion !== targetVersion,
    preservedOverrideKeys,
    newlyInheritedDefaultKeys: [...newlyInheritedSet].sort((a, b) => a.localeCompare(b)),
    redundantOverrideKeys,
  };
}

/**
 * 批量预制件用法升级 Dry-Run 规划：
 * 扫描 `graphs`（含所有层级嵌套室节点），计算每个绑定 `prefabId` 的活跃节点升级方案。
 */
export function planPrefabUsagesUpgrade(
  graphs: readonly GraphTopologyDef[],
  prefabId: string,
  targetVersion: number,
  registry: PrefabRegistryPort,
): PrefabUsagesUpgradePlan {
  const targetDef = registry.get(prefabId);
  if (!targetDef) {
    throw new PrefabError("prefab_not_found", prefabId);
  }
  if (!Number.isInteger(targetVersion) || targetVersion < 1) {
    throw new PrefabError("invalid_prefab_version", { prefabId, targetVersion });
  }

  const chain = registry.resolveChain(prefabId);
  const chainDefaults = collectChainDefaultKeys(chain);

  const graphPlans: PrefabUsageUpgradeGraphPlan[] = [];
  const affectedGraphIds: string[] = [];
  let totalMatchedNodes = 0;
  let totalUpgradableNodes = 0;

  for (const graph of graphs) {
    const nodePlans: PrefabUsageUpgradeNodePlan[] = [];

    const visitGraph = (current: GraphTopologyDef, chamberPath: readonly string[]): void => {
      const sortedUids = Object.keys(current.nodes).sort((a, b) => a.localeCompare(b));
      for (const uid of sortedUids) {
        const node = current.nodes[uid]!;
        if (node.lifecycle !== "active") continue;
        if (node.prefabId === prefabId) {
          nodePlans.push(
            inspectNodeUpgrade(
              graph.id,
              graph.name,
              node,
              chamberPath,
              prefabId,
              targetVersion,
              targetDef,
              chainDefaults,
              registry,
            ),
          );
        }
        const inlineGraph = node.overrides?.subgraph?.inlineGraph;
        if (inlineGraph && typeof inlineGraph === "object" && inlineGraph.nodes) {
          visitGraph(inlineGraph, [...chamberPath, node.uid]);
        }
      }
    };

    visitGraph(graph, []);

    const matchedNodes = nodePlans.length;
    const upgradableNodes = nodePlans.filter((n) => n.needsUpgrade).length;
    totalMatchedNodes += matchedNodes;
    totalUpgradableNodes += upgradableNodes;

    if (matchedNodes > 0) {
      if (upgradableNodes > 0) affectedGraphIds.push(graph.id);
      graphPlans.push({
        graphId: graph.id,
        graphName: graph.name,
        matchedNodes,
        upgradableNodes,
        nodes: nodePlans,
      });
    }
  }

  return {
    prefabId,
    targetVersion,
    currentRegistryVersion: targetDef.version,
    dryRun: true,
    totalMatchedNodes,
    totalUpgradableNodes,
    affectedGraphIds,
    graphs: graphPlans,
  };
}

/**
 * 批量执行预制件用法升级（不可变纯函数，不修改输入 `graphs`）：
 * 推进 `syncedPrefabVersion` 至 `targetVersion`，同时 100% 保留每个实例的显式 `overrides`。
 */
export function applyPrefabUsagesUpgrade(
  graphs: readonly GraphTopologyDef[],
  prefabId: string,
  targetVersion: number,
  registry: PrefabRegistryPort,
  opts: ApplyPrefabUsagesUpgradeOptions = {},
): ApplyPrefabUsagesUpgradeResult {
  const plan = planPrefabUsagesUpgrade(graphs, prefabId, targetVersion, registry);
  const graphIdFilter = opts.graphIds ? new Set(opts.graphIds) : undefined;
  const nodeUidFilter = opts.nodeUids ? new Set(opts.nodeUids) : undefined;
  const pruneRedundant = opts.pruneRedundantOverrides === true;
  const force = opts.force === true;

  const redundantByPathKey = new Map<string, readonly string[]>();
  for (const gp of plan.graphs) {
    for (const np of gp.nodes) {
      const pathKey = `${gp.graphId}::${np.chamberPath.join("/")}/${np.nodeUid}`;
      redundantByPathKey.set(pathKey, np.redundantOverrideKeys);
    }
  }

  const upgradedGraphIds: string[] = [];
  let upgradedNodesCount = 0;

  const nextGraphs = graphs.map((graph) => {
    if (graphIdFilter && !graphIdFilter.has(graph.id)) {
      return structuredClone(graph);
    }
    const cloned = structuredClone(graph);
    let graphChanged = false;

    const upgradeTree = (current: GraphTopologyDef, chamberPath: readonly string[]): void => {
      for (const node of Object.values(current.nodes)) {
        if (node.lifecycle !== "active") continue;

        if (node.prefabId === prefabId) {
          const allowedByUid = !nodeUidFilter || nodeUidFilter.has(node.uid);
          const needsUpgrade = node.syncedPrefabVersion !== targetVersion;
          if (allowedByUid && (needsUpgrade || force)) {
            node.syncedPrefabVersion = targetVersion;
            if (pruneRedundant) {
              const pathKey = `${graph.id}::${chamberPath.join("/")}/${node.uid}`;
              const redundantKeys = redundantByPathKey.get(pathKey) ?? [];
              const overrideRec = node.overrides as Record<string, unknown>;
              for (const k of redundantKeys) {
                delete overrideRec[k];
              }
              node.overrides = overrideRec as Partial<NodeConfig>;
            }
            graphChanged = true;
            upgradedNodesCount += 1;
          }
        }

        const inlineGraph = node.overrides?.subgraph?.inlineGraph;
        if (inlineGraph && typeof inlineGraph === "object" && inlineGraph.nodes) {
          upgradeTree(inlineGraph, [...chamberPath, node.uid]);
        }
      }
    };

    upgradeTree(cloned, []);
    if (graphChanged) upgradedGraphIds.push(cloned.id);
    return cloned;
  });

  return {
    prefabId,
    targetVersion,
    upgradedGraphIds,
    upgradedNodesCount,
    graphs: nextGraphs,
    plan,
  };
}
