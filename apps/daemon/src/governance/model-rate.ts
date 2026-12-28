import type { CompiledNodePlan, GraphTopologyDef, NodeConfig, NodeInstanceDef } from "@calcite/contract";
import { computeConfigHash, type PrefabRegistryPort } from "@calcite/graph";

/**
 * 治理回合的模型费率解析只依赖“当前 actor 自己节点”的配置，绝不对整图做严格编译。
 *
 * 编辑中的图可能暂时不满足 E08 等运行期约束；如果费率解析依赖 `compileGraphV2`，
 * 一个尚未连线的 judge 就会让所有指挥官回合预算暂停，而拥有修复权的子指挥官也拿不到
 * 修复回合，形成死锁。这里按节点直接解析预制件配置：非法中间态最多影响该节点自身的
 * 模型配置，不会阻塞其他指挥官领取修复回合。
 */

export interface ModelQuote {
  rates: { input: number; output: number };
  maxOutputTokens: number;
}

export type ModelQuoteResult = ModelQuote | { reason: string };

export interface ResolvedModelLike {
  model: unknown;
}

export interface ModelResolverPort {
  resolveModelForNode(
    config: { model?: string; provider?: string },
    role?: "node" | "copilot",
  ):
    | { ok: true; model: unknown; providerId?: string; modelId?: string }
    | { ok: false; reason: string };
}

/** 把已解析的模型目录项换算成本回合的计费上界。 */
export function quoteOfResolved(resolved: ResolvedModelLike): ModelQuote {
  const model = resolved.model as {
    cost?: { input?: number; output?: number };
    maxTokens?: number;
  };
  return {
    rates: {
      input: Math.max(0, Number.isFinite(model.cost?.input) ? model.cost!.input! : 0),
      output: Math.max(0, Number.isFinite(model.cost?.output) ? model.cost!.output! : 0),
    },
    // 受限输出：模型声明上限与内置硬上限取较小值，确保费用上界可验证。
    maxOutputTokens: Math.max(
      1,
      Math.min(16_384, Number.isSafeInteger(model.maxTokens) ? model.maxTokens! : 4_096),
    ),
  };
}

export type NodeConfigResolution =
  | { ok: true; instance: NodeInstanceDef; config: NodeConfig }
  | { ok: false; reason: string };

/** 只解析指定节点自己的配置；不做整图诊断/编译。 */
export function resolveNodeConfigForTurn(
  topology: GraphTopologyDef,
  nodeUid: string,
  prefabs: Pick<PrefabRegistryPort, "resolveInstance">,
): NodeConfigResolution {
  const instance = topology.nodes[nodeUid];
  if (instance === undefined) {
    return { ok: false, reason: "指挥官节点不在当前工作图，无法核定模型费率" };
  }
  if (instance.lifecycle !== "active") {
    return { ok: false, reason: `指挥官节点 ${nodeUid} 未激活，无法核定模型费率` };
  }
  try {
    return { ok: true, instance, config: prefabs.resolveInstance(instance) };
  } catch (err) {
    return {
      ok: false,
      reason: `节点 ${nodeUid} 配置不可用：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export type TurnNodeResolution =
  | { ok: true; node: CompiledNodePlan }
  | { ok: false; reason: string };

/**
 * 为治理回合构造只含当前节点的最小编译计划。
 * 不依赖整图 topoOrder / 入出边：指挥官回合只需要自己的配置去创建执行器。
 */
export function compiledNodeForTurn(
  topology: GraphTopologyDef,
  nodeUid: string,
  prefabs: Pick<PrefabRegistryPort, "resolveInstance">,
): TurnNodeResolution {
  const resolution = resolveNodeConfigForTurn(topology, nodeUid, prefabs);
  if (!resolution.ok) return { ok: false, reason: resolution.reason };
  const { instance, config } = resolution;
  return {
    ok: true,
    node: {
      uid: instance.uid,
      primitive: instance.primitive,
      ...(instance.prefabId !== undefined ? { prefabId: instance.prefabId } : {}),
      execMode: instance.execMode,
      config,
      configHash: computeConfigHash(config, instance.primitive),
      ...(instance.syncedPrefabVersion !== undefined
        ? { syncedPrefabVersion: instance.syncedPrefabVersion }
        : {}),
      incoming: [],
      outgoing: [],
      barrierIncoming: [],
      rejectIncoming: [],
      rejectOutgoing: [],
      errorOutgoing: [],
      conditionalOutgoing: {},
    },
  };
}
