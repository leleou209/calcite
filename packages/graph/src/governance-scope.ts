import {
  canonicalDeepEqual,
  parseWorkerTuning,
  resolveNodeClass,
  workerTuningKeys,
  canonicalJson,
  checkPortTypeCompatibility,
  defaultPortsForPrimitive,
  edgeKindForOutputPort,
  sha256Hex,
  type EdgeDefV2,
  type Governance as G,
  type GraphOp,
  type GraphTopologyDef,
  type NodeConfig,
  type NodeInstanceDef,
  type NodePrimitive,
  type PortDef,
} from "@calcite/contract";
import { collectAuthorityTree, diagnoseAuthorityTree, type AuthorityTreeRecord } from "./authority-tree.ts";
import type { PrefabRegistryPort } from "./ports.ts";

export function memberAddress(key: G.NodeKey): string {
  return JSON.stringify([key.rootGraphId, key.branchId, key.chamberPath, key.nodeUid]);
}

function lineage(index: G.ScopeIndex, key: G.NodeKey): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  let member = index.byAddress.get(memberAddress(key));
  if (!member?.owner) throw new Error(`节点 ${key.nodeUid} 不属于当前辖区，请先确认归属`);
  while (member?.owner?.kind === "commander") {
    const id = member.owner.commanderId;
    if (seen.has(id)) throw new Error(`指挥官 ${id} 的上级关系形成循环，请重新指定上级`);
    seen.add(id);
    ids.push(id);
    const parent = index.commanders.get(id);
    member = parent && index.byAddress.get(memberAddress(parent));
    if (!member?.owner) throw new Error(`节点 ${key.nodeUid} 的上级 ${id} 无效，请重新绑定`);
  }
  return ids;
}

export const commonOwner: G.ScopeKernel["commonOwner"] = (index, consumers) => {
  if (!consumers.length) throw new Error("请至少指定一个共享使用者");
  const [first, ...others] = consumers.map(key => lineage(index, key));
  const sets = others.map(ids => new Set(ids));
  const id = first.find(candidate => sets.every(set => set.has(candidate)));
  return id ? { kind: "commander", commanderId: id } : { kind: "assistant" };
};

// The host owns instance generations and scoped references. Neither comes from a model or a graph label.
export function scopeReader(
  prefabs: PrefabRegistryPort,
  incarnationOf: (key: G.NodeKey) => string,
  referenceFor: (key: G.NodeKey, incarnation: string, revision: G.Revision) => string,
): Pick<G.ScopeKernel, "derive" | "commonOwner"> {
  return {
    commonOwner,
    derive(domain, graph, revision) {
      const { branchId, rootGraphId } = domain;
      if (!branchId.trim() || graph.id !== rootGraphId || !rootGraphId.trim() || revision.version !== graph.version) {
        throw new Error("图、分支或版本不匹配，请重新加载辖区");
      }
      const records = collectAuthorityTree(graph, prefabs, { requireComplete: true });
      const errors = diagnoseAuthorityTree(graph, prefabs).filter(d => d.severity === "error");
      if (errors.length) throw new Error(errors.map(d => d.message).join("\n"));
      const byAddress = new Map<string, G.Member>();
      const commanders = new Map<string, G.NodeKey>();
      const children = new Map<string, G.NodeKey[]>();
      const refs = new Set<string>();
      for (const record of records) {
        const key = { rootGraphId, branchId, chamberPath: record.path.slice(0, -1), nodeUid: record.nodeUid };
        if (record.node.uid !== key.nodeUid) throw new Error(`节点 ${key.nodeUid} 的标识不一致，请修复图`);
        const incarnation = incarnationOf(key);
        const memberRef = referenceFor(key, incarnation, revision);
        if (!incarnation.trim() || !memberRef.trim() || refs.has(memberRef)) {
          throw new Error(`节点 ${key.nodeUid} 的实例引用缺失或重复，请重新绑定`);
        }
        refs.add(memberRef);
        const member: G.Member = { key, memberRef, incarnation, active: true };
        if (record.role === "commander") {
          const id = record.commanderId?.trim();
          if (!id || id !== record.commanderId) throw new Error(`请修复节点 ${key.nodeUid} 的指挥官编号`);
          member.commanderId = id;
          commanders.set(id, key);
          member.owner = record.parentCommanderId
            ? { kind: "commander", commanderId: record.parentCommanderId }
            : { kind: "assistant" };
        } else if (record.role !== "assistant") {
          const id = record.config.authority?.ownerCommanderId?.trim();
          if (id) member.owner = { kind: "commander", commanderId: id };
        }
        byAddress.set(memberAddress(key), member);
      }
      const index: G.ScopeIndex = { revision: { ...revision }, byAddress, commanders, children };
      for (const member of byAddress.values()) {
        if (!member.owner) continue;
        const parent = member.owner.kind === "assistant" ? "assistant" : "commander:" + member.owner.commanderId;
        const list = children.get(parent) ?? [];
        list.push(member.key);
        children.set(parent, list);
      }
      for (const record of records) {
        if (record.role !== "commander" || !record.commanderId) continue;
        const depth = lineage(index, commanders.get(record.commanderId)!).length + 1;
        if (record.level !== undefined && record.level !== depth) {
          throw new Error(`指挥官 ${record.commanderId} 层级应为 ${depth}，请核对上级`);
        }
      }
      return index;
    },
  };
}

/**
 * 影响实际能力 / 权限的配置字段。authorityHash 必须覆盖它们，否则收紧 script、
 * 挂载、MCP、浏览器等能力后旧运行仍会被当成“未变化”。
 *
 * 仅排除纯展示 / 纯执行字段：label、persona、model、provider、thinkingLevel、
 * maxTokens、outputContract、retry、joinPolicy 不改变节点可访问的资源与可执行动作；
 * commander 运行时状态（plan/report/memory）随时间变化，纳入会使每次汇报都失效。
 */
const CAPABILITY_CONFIG_KEYS = [
  "authority", "sharedNode", "assistantProxy",
  "toolMode", "tools", "references",
  "mountGrants", "mcpServers", "cliToolKits", "knowledgeAccess", "script", "source", "sink", "gate",
  "subgraph", "mediaGen", "bundleOps", "knowledge", "collection", "verifier",
  "wiring", "fanout", "session", "ports", "blackboardReads", "blackboardWrites",
  "workspaceIsolation", "snapshotBeforeRun", "nodeClass", "specCarrierPath",
  "exposedControls", "paramValues", "toolPromptOverrides", "browser", "desktop",
] as const;

export function authorityDigest(graph: Parameters<G.ScopeKernel["derive"]>[1], prefabs: PrefabRegistryPort) {
  return sha256Hex(canonicalJson(collectAuthorityTree(graph, prefabs, { requireComplete: true })
    .map(({ path, config, node }) => [path, node.prefabId, node.execMode,
      ...CAPABILITY_CONFIG_KEYS.map((key) => config[key]),
      ...(config.cabinetMounts?.length ? [config.cabinetMounts] : [])])));
}

// ═══════════════════════════════════════════════════════════
// M1 · G12：组织批次展开与提交授权（受限 Intent → GraphOp）
// ═══════════════════════════════════════════════════════════

/** 预制件实际内容摘要；组织批次必须按此值重新预演，模板升级后旧 hash 自动失效。 */
export function prefabRevisionHash(prefabs: PrefabRegistryPort, prefabId: string): string {
  const chain = prefabs.resolveChain(prefabId);
  return sha256Hex(canonicalJson(chain.map((def) =>
    [def.id, def.version, def.primitive, def.assetKind ?? null, def.extendsPrefabId ?? null, def.defaults])));
}

/**
 * listCapabilities 的单条能力。与 authorize 共用端口与绑定判定：
 * 这里列出的输入、输出和可配置绑定，就是组织批次实际会放行的范围。
 */
export function describeCapability(prefabs: PrefabRegistryPort, prefabId: string): G.Capability | undefined {
  const prefab = prefabs.get(prefabId);
  if (prefab === undefined) return undefined;
  const declared = prefab.defaults.ports;
  const inputs = declared?.inputs ?? defaultPortsForPrimitive(prefab.primitive).inputs;
  const outputs = declared?.outputs ?? defaultPortsForPrimitive(prefab.primitive).outputs;
  return {
    prefabId: prefab.id,
    revisionHash: prefabRevisionHash(prefabs, prefab.id),
    purpose: (prefab.description ?? "").trim() || (prefab.name ?? "").trim() || prefab.id,
    inputs: inputs.map((port) => port.id),
    outputs: outputs.map((port) => port.id),
    allowedBindings: [...declaredBindings(prefabs, prefab.id)].sort(),
    access: prefab.defaults.authority?.role === "commander" ? "management"
      : prefab.primitive === "judge" || prefab.primitive === "gate" ? "approval"
        : prefab.defaults.toolMode === "readwrite" ? "write" : "read",
  };
}

/** 策略视图：revision + 本次允许的预制件白名单；可选创建/委派开关。 */
export type ScopePolicyView = Pick<G.Policy, "revision" | "allowedPrefabIds"> &
  Partial<Pick<G.Policy, "allowCreation" | "allowDelegation">>;

/**
 * 组织批次的原子守卫：本批创建的 judge / inspector 必须在本批或既有图上有启用入边。
 *
 * 为什么必须整批拒绝而不是先落图再补线：E08 在编辑模式只是 warning，但模型费率解析
 * 曾按整图严格编译，留下“judge 无入边”的中间态会让所有指挥官回合无法核定费率，
 * 同时根又因未知孙节点引用无法替子辖区补线，形成死锁。这里在提交前就把不可修复的
 * 中间态挡掉，并给出可改正的错误（同批 wire 入边）。
 */
export function assertCreatedJudgesHaveInput(
  base: GraphTopologyDef | undefined,
  ops: readonly GraphOp[],
  prefabs: PrefabRegistryPort,
): void {
  const created = new Map<string, NodePrimitive>();
  for (const op of ops) {
    if (op.op === "instantiate_prefab") {
      if (typeof op.uid !== "string" || !op.uid) continue;
      const prefab = prefabs.get(op.prefabId);
      if (prefab !== undefined) created.set(op.uid, prefab.primitive);
      continue;
    }
    if (op.op === "add_custom_node" && typeof op.uid === "string" && op.uid) {
      created.set(op.uid, op.primitive);
    }
  }
  if (created.size === 0) return;
  const inbound = new Set<string>();
  for (const edge of Object.values(base?.edges ?? {})) {
    if (edge.enabled === true) inbound.add(edge.to);
  }
  for (const op of ops) {
    if (op.op === "add_edge" && op.edge.enabled === true) inbound.add(op.edge.to);
  }
  for (const [uid, primitive] of created) {
    if (primitive !== "judge") continue;
    if (!inbound.has(uid)) {
      throw new Error(
        `裁判节点 ${uid} 需要同批 wire 入边（或连接既有启用入边）；` +
        "本次组织批次没有提供启用入边，整批已拒绝，图未发生任何变化",
      );
    }
  }
}


export interface ScopeKernelOptions {
  canMountCabinet?: (actor: G.Endpoint, ref: string) => boolean;
  prefabs: PrefabRegistryPort;
  /** 静态白名单；未声明时 create 默认拒绝。 */
  allowedPrefabIds?: readonly string[];
  /** 可信策略来源（daemon 侧）。显式提供时校验 batch.policyRevision；返回 undefined 视为拒绝。 */
  policy?: (ctx: G.TurnContext, batch: G.ScopeBatch) => ScopePolicyView | undefined;
  /**
   * 可信资源上限来源（daemon 侧）。显式提供时按订单 limits 校验本批创建的
   * 节点总数与指挥官层级；返回 undefined 视为失败关闭。
   */
  limits?: (ctx: G.TurnContext, batch: G.ScopeBatch) => { maxNodes: number; maxDepth: number } | undefined;
  incarnationOf?: (key: G.NodeKey) => string;
  referenceFor?: (key: G.NodeKey, incarnation: string, revision: G.Revision) => string;
}

interface IndexedNode {
  key: G.NodeKey;
  uid: string;
  prefabId?: string;
  primitive: NodePrimitive;
  config: NodeConfig;
  created: boolean;
}

interface CreatedNode extends IndexedNode {
  ref: string;
  overrides: Partial<NodeConfig>;
}

interface DerivedScope {
  domain: G.Domain;
  revision: G.Revision;
  configs: ReadonlyMap<string, IndexedNode>;
  commanderLevels: ReadonlyMap<string, number>;
  commanderIds: ReadonlySet<string>;
  rootUids: ReadonlySet<string>;
  edgeKeys: ReadonlySet<string>;
  edgeIds: ReadonlySet<string>;
}

const BINDING_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;

/** 组织批次绝不允许触碰的特权字段（角色、身份、工具、路径、嵌套图、共享关系等）。 */
const PRIVILEGED_BINDINGS: ReadonlySet<string> = new Set([
  "authority", "sharedNode", "assistantProxy", "commander", "subgraph",
  "toolMode", "tools", "references", "mountGrants", "mcpServers", "cliToolKits", "knowledgeAccess", "cabinetMounts",
  "script", "source", "sink", "gate", "mediaGen", "bundleOps", "knowledge",
  "collection", "verifier", "wiring", "fanout", "session", "ports",
  "specCarrierPath", "snapshotBeforeRun", "workspaceIsolation",
  "blackboardReads", "blackboardWrites", "exposedControls", "paramValues",
  "toolPromptOverrides", "browser", "desktop", "nodeClass", "outputContract",
  "retry", "joinPolicy",
]);

function defaultIncarnation(key: G.NodeKey): string {
  return sha256Hex(canonicalJson([key.rootGraphId, key.branchId, key.chamberPath, key.nodeUid]));
}

function defaultReference(key: G.NodeKey, incarnation: string): string {
  return sha256Hex(canonicalJson([incarnation, memberAddress(key)]));
}

/**
 * 建立可提交的辖区内核：derive 产出的 ScopeIndex 会附带实例配置（端口/预制件绑定），
 * authorize 才可在不信任调用方的情况下复核白名单、预制件摘要、端口与直属辖区。
 */
export function createScopeKernel(options: ScopeKernelOptions): G.ScopeKernel {
  const prefabs = options?.prefabs;
  if (!prefabs) throw new Error("ScopeKernel 需要预制件注册表");
  // 配置快照只对同一内核实例的 derive 结果生效，避免跨实例复用到未复核的索引。
  const derivedScopes = new WeakMap<G.ScopeIndex, DerivedScope>();
  const reader = scopeReader(
    prefabs,
    options.incarnationOf ?? defaultIncarnation,
    options.referenceFor ?? defaultReference,
  );

  const derive: G.ScopeKernel["derive"] = (domain, graph, revision) => {
    const index = reader.derive(domain, graph, revision);
    const records = collectAuthorityTree(graph, prefabs, { requireComplete: true });
    const configs = new Map<string, IndexedNode>();
    const rootUids = new Set<string>();
    const commanderRecords = new Map<string, AuthorityTreeRecord>();
    for (const record of records) {
      const key: G.NodeKey = {
        rootGraphId: domain.rootGraphId,
        branchId: domain.branchId,
        chamberPath: record.path.slice(0, -1),
        nodeUid: record.nodeUid,
      };
      configs.set(memberAddress(key), {
        key,
        uid: record.nodeUid,
        ...(record.node.prefabId !== undefined ? { prefabId: record.node.prefabId } : {}),
        primitive: record.node.primitive,
        config: record.config,
        created: false,
      });
      if (record.path.length === 1) rootUids.add(record.nodeUid);
      if (record.role === "commander" && record.commanderId) {
        if (!commanderRecords.has(record.commanderId)) commanderRecords.set(record.commanderId, record);
      }
    }
    const commanderLevels = new Map<string, number>();
    const resolveLevel = (id: string, seen: Set<string>): number => {
      const record = commanderRecords.get(id);
      if (record === undefined) return 1;
      if (typeof record.level === "number") return record.level;
      const parent = record.parentCommanderId;
      if (!parent || seen.has(parent)) return 1;
      seen.add(parent);
      return resolveLevel(parent, seen) + 1;
    };
    for (const id of commanderRecords.keys()) commanderLevels.set(id, resolveLevel(id, new Set([id])));
    const commanderIds = new Set(commanderRecords.keys());

    const edgeKeys = new Set<string>();
    const edgeIds = new Set<string>();
    for (const edge of Object.values(graph.edges ?? {})) {
      if (edge === undefined || edge.enabled === false) continue;
      edgeIds.add(edge.id);
      const from = configs.get(memberAddress({ ...domain, chamberPath: [], nodeUid: edge.from }));
      const to = configs.get(memberAddress({ ...domain, chamberPath: [], nodeUid: edge.to }));
      const fromPort = resolvePortId(from, "outputs", edge.fromPort);
      const toPort = resolvePortId(to, "inputs", edge.toPort);
      edgeKeys.add(edgeKey(edge.from, fromPort, edge.to, toPort, edge.kind));
    }

    derivedScopes.set(index, {
      domain: { rootGraphId: domain.rootGraphId, branchId: domain.branchId },
      revision: { ...revision },
      configs,
      commanderLevels,
      commanderIds,
      rootUids,
      edgeKeys,
      edgeIds,
    });
    return index;
  };

  const authorize: G.ScopeKernel["authorize"] = (ctx, index, batch) => {
    const info = derivedScopes.get(index);
    if (info === undefined) {
      throw new Error("辖区索引缺少可复核的实例配置，请通过 ScopeKernel.derive 重新建立索引");
    }
    validateBatch(batch);
    if (!canonicalDeepEqual(batch.expected, index.revision)) {
      throw new Error("图或授权版本已变化，请重新预演后再提交");
    }
    if (ctx.actor.rootGraphId !== info.domain.rootGraphId || ctx.actor.branchId !== info.domain.branchId) {
      throw new Error("调用者与当前辖区不属于同一图或分支");
    }
    const policy = resolvePolicy(options, ctx, batch);
    const caller = resolveCaller(ctx, index, info);
    const operable = operableAddresses(index, caller);
    const direct = new Map<string, G.Member>();
    for (const member of index.byAddress.values()) {
      if (!direct.has(member.memberRef)) direct.set(member.memberRef, member);
    }

    const creates = batch.intents.filter(
      (intent): intent is Extract<G.Intent, { kind: "create" }> => intent.kind === "create",
    );
    if (policy.allowCreation === false && creates.length > 0) {
      throw new Error("当前策略不允许创建节点，请先申请权限");
    }
    const limits = options.limits?.(ctx, batch);
    if (options.limits !== undefined && limits === undefined) {
      throw new Error("当前任务没有可用的资源上限，请重新核对授权");
    }
    if (limits !== undefined) {
      if (!Number.isSafeInteger(limits.maxNodes) || limits.maxNodes < 0 ||
          !Number.isSafeInteger(limits.maxDepth) || limits.maxDepth < 1) {
        throw new Error("任务资源上限无效，请重新核对授权");
      }
      const used = subtreeNodeCount(index, caller);
      if (creates.length > 0 && used + creates.length > limits.maxNodes) {
        throw new Error(`创建后将超过任务节点上限 ${limits.maxNodes}（当前 ${used}，新增 ${creates.length}）`);
      }
    }

    // 第一遍：分配全部 uid / 指挥官编号，并固定服务端归属。
    const createByRef = new Map<string, CreatedNode>();
    const usedUids = new Set(info.rootUids);
    const assignedCommanderIds = new Set(info.commanderIds);
    const createOps: GraphOp[] = [];
    for (const intent of creates) {
      const ref = typeof intent.ref === "string" ? intent.ref.trim() : "";
      if (!ref) throw new Error("创建意图缺少临时引用名");
      if (createByRef.has(ref)) throw new Error(`批次内临时引用 ${ref} 重复，请为每个新节点使用唯一临时名`);
      if (direct.has(ref)) throw new Error(`临时引用 ${ref} 与既有成员引用冲突，请更换临时名`);
      const prefab = prefabs.get(intent.prefabId);
      if (prefab === undefined) throw new Error(`预制件不存在：${intent.prefabId}`);
      if (prefab.assetKind === "pack") throw new Error(`预制件 ${prefab.id} 是多节点模板包，不能直接实例化`);
      if (!policy.allowedPrefabIds.includes(prefab.id)) {
        throw new Error(`预制件 ${prefab.id} 未获准用于本次组织，请重新申请权限`);
      }
      ensurePrefabPinned(prefabs, batch, prefab.id);
      if (prefab.assetKind === "chamber" || prefab.defaults.subgraph?.mode === "chamber") {
        throw new Error("当前不支持创建芯片或嵌套目标（M1 仅支持根层）");
      }
      if (prefab.defaults.authority?.role === "assistant") {
        throw new Error("AI 助手全局唯一，不能通过组织批次创建");
      }
      if (prefab.defaults.sharedNode !== undefined) throw new Error("当前不支持创建共享节点");
      if (prefab.defaults.assistantProxy !== undefined) throw new Error("当前不支持创建助手代理");

      let overrides: Partial<NodeConfig>;
      if (prefab.defaults.authority?.role === "commander") {
        if (policy.allowDelegation === false) throw new Error("当前策略不允许委派指挥官，请先申请权限");
        const parentId = caller.kind === "commander" ? caller.commanderId : undefined;
        const level = caller.kind === "commander" ? caller.level + 1 : 1;
        if (limits !== undefined && level > limits.maxDepth) {
          throw new Error(`新建指挥官层级 ${level} 超过任务深度上限 ${limits.maxDepth}`);
        }
        const commanderId = nextCommanderId(assignedCommanderIds, parentId);
        if (assignedCommanderIds.has(commanderId)) {
          throw new Error(`指挥官编号 ${commanderId} 已被占用，请重新预演`);
        }
        assignedCommanderIds.add(commanderId);
        overrides = {
          authority: {
            role: "commander",
            commanderId,
            level,
            ...(parentId !== undefined ? { parentCommanderId: parentId } : {}),
          },
        };
      } else {
        if (caller.kind !== "commander") {
          throw new Error("助手直接创建普通节点必须明确直属指挥官；请在指挥官辖区内创建或补充归属");
        }
        overrides = { authority: { role: "worker", ownerCommanderId: caller.commanderId } };
      }

      const uid = allocateUid(ref, usedUids);
      const instance: NodeInstanceDef = {
        uid,
        prefabId: prefab.id,
        syncedPrefabVersion: prefab.version,
        primitive: prefab.primitive,
        overrides,
        lifecycle: "active",
        execMode: "active",
      };
      const config = prefabs.resolveInstance(instance);
      const key: G.NodeKey = { ...info.domain, chamberPath: [], nodeUid: uid };
      createByRef.set(ref, {
        ref, key, uid, prefabId: prefab.id, primitive: prefab.primitive, config, overrides, created: true,
      });
      createOps.push({ op: "instantiate_prefab", uid, prefabId: prefab.id, overrides: structuredClone(overrides) });
    }

    const resolve = (ref: string): IndexedNode => {
      const created = createByRef.get(ref);
      if (created !== undefined) return created;
      const member = direct.get(ref);
      if (member === undefined) throw new Error(`未知引用 ${ref}，只能使用本批临时名或 daemon 签发的直辖引用`);
      if (member.key.chamberPath.length > 0) {
        throw new Error("当前不支持嵌套目标（M1 仅支持根层）");
      }
      if (!member.active) throw new Error(`成员 ${member.memberRef} 已失效，请重新核对`);
      const indexed = info.configs.get(memberAddress(member.key));
      if (indexed === undefined) throw new Error(`成员 ${ref} 缺少可复核配置，请重新建立辖区索引`);
      return indexed;
    };
    const assertOperable = (node: IndexedNode, ref: string): void => {
      if (node.created) return;
      if (!operable.has(memberAddress(node.key))) {
        throw new Error(`引用 ${ref} 不在调用者的直属可操作辖区，请先申请上级协调`);
      }
    };

    // 第二遍：连线（两端必须在本批或直属可操作集，端口存在且类型兼容）。
    const wireOps: GraphOp[] = [];
    const edgeKeys = new Set(info.edgeKeys);
    const edgeIds = new Set(info.edgeIds);
    for (const intent of batch.intents) {
      if (intent.kind !== "wire") continue;
      const from = resolve(intent.from);
      const to = resolve(intent.to);
      assertOperable(from, intent.from);
      assertOperable(to, intent.to);
      if (from.uid === to.uid) throw new Error(`禁止自环连线：${intent.from} → ${intent.to}`);
      const outPortId = typeof intent.outPort === "string" ? intent.outPort.trim() : "";
      const inPortId = typeof intent.inPort === "string" ? intent.inPort.trim() : "";
      if (!outPortId) throw new Error(`连线 ${intent.from} 缺少输出端口`);
      if (!inPortId) throw new Error(`连线 ${intent.to} 缺少输入端口`);
      for (const node of [from, to]) {
        if (node.prefabId !== undefined) ensurePrefabPinned(prefabs, batch, node.prefabId);
      }
      const outPort = findPort(from, "outputs", outPortId);
      if (outPort === undefined) {
        throw new Error(`端口不存在：${intent.from}.${outPortId} 不是节点 ${from.uid} 的输出端口`);
      }
      const inPort = findPort(to, "inputs", inPortId);
      if (inPort === undefined) {
        throw new Error(`端口不存在：${intent.to}.${inPortId} 不是节点 ${to.uid} 的输入端口`);
      }
      const compat = checkPortTypeCompatibility(outPort.dataType, inPort.dataType);
      if (!compat.compatible) {
        throw new Error(
          `端口类型不兼容：${from.uid}.${outPortId}(${outPort.dataType}) → ${to.uid}.${inPortId}(${inPort.dataType})`,
        );
      }
      const kind = edgeKindForOutputPort(outPort);
      const key = edgeKey(from.uid, outPortId, to.uid, inPortId, kind);
      if (edgeKeys.has(key)) {
        throw new Error(`重复连线：${from.uid}.${outPortId} → ${to.uid}.${inPortId}`);
      }
      const id = `e_${sha256Hex(canonicalJson([batch.actionId, key])).slice(0, 16)}`;
      if (edgeIds.has(id)) throw new Error(`连线标识冲突：${id}，请重新预演`);
      edgeKeys.add(key);
      edgeIds.add(id);
      const edge: EdgeDefV2 = {
        id,
        from: from.uid,
        to: to.uid,
        fromPort: outPortId,
        toPort: inPortId,
        kind,
        enabled: true,
        ...(kind === "conditional" && outPort.routeKey !== undefined ? { conditionRoute: outPort.routeKey } : {}),
      };
      wireOps.push({ op: "add_edge", edge });
    }

    // 第三遍：受限配置（只允许预制件显式声明的字符串绑定，拒绝特权字段）。
    const patchByUid = new Map<string, Record<string, string>>();
    const cabinetChanges = new Map<string, {ids:Set<string>, actions:Map<string,string>}>();
    for (const intent of batch.intents) {
      if (intent.kind !== "configure") continue;
      const target = resolve(intent.ref);
      assertOperable(target, intent.ref);
      if (target.prefabId === undefined) {
        throw new Error(`节点 ${target.uid} 没有预制件声明的输入绑定，不能通过组织批次配置`);
      }
      ensurePrefabPinned(prefabs, batch, target.prefabId);
      const declared = declaredBindings(prefabs, target.prefabId);
      for (const [key, value] of Object.entries(intent.inputBindings)) {
        if (!BINDING_NAME.test(key)) throw new Error(`绑定字段名非法：${key}`);
        if (PRIVILEGED_BINDINGS.has(key)) {
          throw new Error(`绑定字段 ${key} 属于特权配置，不允许通过组织批次修改`);
        }
        if (!declared.has(key)) {
          throw new Error(`预制件 ${target.prefabId} 未声明输入绑定 ${key}`);
        }
        if (typeof value !== "string") throw new Error(`输入绑定 ${key} 必须是字符串`);
        const patch = patchByUid.get(target.uid) ?? {};
        if (key === "mountCabinet" || key === "unmountCabinet") {
          const id = /^cabinetId:\/\/([^/\\\s]+)$/.exec(value)?.[1];
          if (!id || target.primitive !== "worker" || resolveNodeClass(target.primitive,target.config) !== "agent" ||
              (target.config.authority && target.config.authority.role !== "worker")) {
            throw new Error("请为直属工作 Agent 提供有效文件柜引用 cabinetId://…");
          }
          if (key === "mountCabinet" && !options.canMountCabinet?.(ctx.actor,value)) {
            throw new Error("文件柜不存在或当前指挥官无权使用，请检查知识图书馆与节点挂载");
          }
          const change = cabinetChanges.get(target.uid) ??
            {ids:new Set(target.config.cabinetMounts), actions:new Map<string,string>()};
          if (change.actions.has(id) && change.actions.get(id) !== key) {
            throw new Error("同一批次不能同时挂载和解除同一文件柜");
          }
          change.actions.set(id,key);
          if (key === "mountCabinet") change.ids.add(id);
          else change.ids.delete(id);
          cabinetChanges.set(target.uid,change);
          patchByUid.set(target.uid,patch);
          continue;
        }
        const prior = patch[key];
        if (prior !== undefined && prior !== value) {
          throw new Error(`同一节点 ${target.uid} 的输入绑定 ${key} 出现冲突值，请合并后重新预演`);
        }
        patch[key] = value;
        patchByUid.set(target.uid, patch);
      }
    }
    const patchOps: GraphOp[] = [];
    for (const [uid, patch] of patchByUid) {
      const params: Record<string, unknown> = {};
      for (const key of workerTuningKeys) {
        if (!Object.hasOwn(patch, key)) continue;
        if (key === "maxTokens" && !/^[1-9]\d*$/.test(patch[key]!)) {
          throw new Error(`节点 ${uid} 的 maxTokens 必须是正整数`);
        }
        params[key] = key === "maxTokens" ? Number(patch[key]) : patch[key];
      }
      const tuning = Object.keys(params).length ? parseWorkerTuning(params) : {};
      const cabinets = cabinetChanges.get(uid);
      patchOps.push({ op: "patch_node_overrides", uid, patch: { ...patch, ...tuning,
        ...(cabinets ? {cabinetMounts:[...cabinets.ids]} : {}) } });
    }

    return [...createOps, ...wireOps, ...patchOps];
  };

  return { derive, commonOwner, authorize };
}

function validateBatch(batch: G.ScopeBatch): void {
  if (batch === null || typeof batch !== "object") throw new Error("提交批次无效");
  if (typeof batch.actionId !== "string" || batch.actionId.trim().length === 0) {
    throw new Error("提交批次缺少动作标识");
  }
  if (!Number.isSafeInteger(batch.policyRevision) || batch.policyRevision < 0) {
    throw new Error(`提交批次的策略版本非法：${String(batch.policyRevision)}`);
  }
  if (batch.prefabHashes === null || typeof batch.prefabHashes !== "object" || Array.isArray(batch.prefabHashes)) {
    throw new Error("提交批次缺少预制件摘要表");
  }
  if (!Array.isArray(batch.intents)) throw new Error("提交批次的意图列表无效");
  for (const raw of batch.intents as unknown[]) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("提交批次包含无效意图");
    }
    const intent = raw as Record<string, unknown>;
    if (intent.kind === "create") {
      if (typeof intent.ref !== "string" || typeof intent.prefabId !== "string") {
        throw new Error("创建意图缺少临时引用名或预制件编号");
      }
      continue;
    }
    if (intent.kind === "wire") {
      if (typeof intent.from !== "string" || typeof intent.to !== "string" ||
          typeof intent.outPort !== "string" || typeof intent.inPort !== "string") {
        throw new Error("连线意图缺少两端引用或端口");
      }
      continue;
    }
    if (intent.kind === "configure") {
      if (typeof intent.ref !== "string" || intent.inputBindings === null ||
          typeof intent.inputBindings !== "object" || Array.isArray(intent.inputBindings)) {
        throw new Error("配置意图缺少目标引用或输入绑定表");
      }
      continue;
    }
    throw new Error(`不支持的意图类型：${String(intent.kind)}`);
  }
}

function resolvePolicy(
  options: ScopeKernelOptions,
  ctx: G.TurnContext,
  batch: G.ScopeBatch,
): { allowedPrefabIds: readonly string[]; allowCreation?: boolean; allowDelegation?: boolean } {
  if (options.policy === undefined) {
    return { allowedPrefabIds: options.allowedPrefabIds ?? [] };
  }
  const policy = options.policy(ctx, batch);
  if (policy === undefined) throw new Error("当前任务没有可用策略，请重新核对授权");
  if (policy.revision !== batch.policyRevision) {
    throw new Error(`策略版本已变化（期望 ${batch.policyRevision}，当前 ${policy.revision}），请重新预演`);
  }
  return policy;
}

function resolveCaller(
  ctx: G.TurnContext,
  index: G.ScopeIndex,
  info: DerivedScope,
): { kind: "assistant" } | { kind: "commander"; commanderId: string; level: number; key: G.NodeKey } {
  if (ctx.actor.kind === "assistant") {
    if (typeof ctx.actor.threadId !== "string" || ctx.actor.threadId.trim().length === 0) {
      throw new Error("AI 助手调用缺少会话标识，请重新绑定");
    }
    return { kind: "assistant" };
  }
  if (ctx.actor.kind !== "commander") throw new Error("调用者身份无法用于组织提交");
  if (ctx.actor.chamberPath.length > 0) throw new Error("当前不支持嵌套目标（M1 仅支持根层）");
  const member = index.byAddress.get(memberAddress(ctx.actor));
  if (member === undefined || !member.active || !member.commanderId) {
    throw new Error("调用者不在当前辖区或不是有效指挥官，请重新核对身份");
  }
  if (member.incarnation !== ctx.actor.incarnation) {
    throw new Error("指挥官实例已更替，请重新绑定后提交");
  }
  const level = info.commanderLevels.get(member.commanderId) ?? 1;
  return { kind: "commander", commanderId: member.commanderId, level, key: member.key };
}

function operableAddresses(
  index: G.ScopeIndex,
  caller: { kind: "assistant" } | { kind: "commander"; commanderId: string; key: G.NodeKey },
): ReadonlySet<string> {
  const out = new Set<string>();
  if (caller.kind === "commander") {
    out.add(memberAddress(caller.key));
    for (const key of index.children.get("commander:" + caller.commanderId) ?? []) {
      out.add(memberAddress(key));
    }
  } else {
    for (const key of index.children.get("assistant") ?? []) out.add(memberAddress(key));
  }
  return out;
}

/** 调用者辖区现有成员数（含自身与所有后代），用于 maxNodes 校验。 */
function subtreeNodeCount(
  index: G.ScopeIndex,
  caller: { kind: "assistant" } | { kind: "commander"; commanderId: string; key: G.NodeKey },
): number {
  if (caller.kind === "assistant") return index.byAddress.size;
  let count = 1;
  for (const member of index.byAddress.values()) {
    if (canonicalDeepEqual(member.key, caller.key)) continue;
    try {
      if (lineage(index, member.key).includes(caller.commanderId)) count += 1;
    } catch {
      // 无归属的节点不属于任何指挥官辖区，不计入本子树。
    }
  }
  return count;
}

function ensurePrefabPinned(prefabs: PrefabRegistryPort, batch: G.ScopeBatch, prefabId: string): void {
  const expected = batch.prefabHashes[prefabId];
  if (expected === undefined || expected !== prefabRevisionHash(prefabs, prefabId)) {
    throw new Error(`预制件 ${prefabId} 已变化或未获批准，请重新预演（prefabHashes 与当前 revision hash 不一致）`);
  }
}

function declaredBindings(prefabs: PrefabRegistryPort, prefabId: string): ReadonlySet<string> {
  const keys = new Set<string>();
  const prefab = prefabs.get(prefabId);
  if (prefab?.primitive === "worker" && resolveNodeClass(prefab.primitive, prefab.defaults) === "agent" &&
      !prefab.defaults.subgraph && !prefab.defaults.script &&
      !prefab.defaults.assistantProxy && !prefab.defaults.sharedNode && !prefab.defaults.browser &&
      (!prefab.defaults.authority || prefab.defaults.authority.role === "worker")) {
    for (const key of workerTuningKeys) keys.add(key);
    keys.add("mountCabinet");
    keys.add("unmountCabinet");
  }
  for (const def of prefabs.resolveChain(prefabId)) {
    for (const [key, value] of Object.entries(def.defaults)) {
      if (typeof value === "string" && !PRIVILEGED_BINDINGS.has(key)) keys.add(key);
    }
  }
  return keys;
}

function findPort(node: IndexedNode, direction: "inputs" | "outputs", id: string): PortDef | undefined {
  const declared = node.config.ports?.[direction];
  const ports = declared !== undefined ? declared : defaultPortsForPrimitive(node.primitive)[direction];
  return ports.find((port) => port.id === id);
}

function resolvePortId(node: IndexedNode | undefined, direction: "inputs" | "outputs", id?: string): string {
  if (node === undefined) return id?.trim() ?? "";
  if (typeof id === "string" && id.trim().length > 0) return id.trim();
  const declared = node.config.ports?.[direction];
  const ports = declared !== undefined ? declared : defaultPortsForPrimitive(node.primitive)[direction];
  return ports[0]?.id ?? "";
}

function edgeKey(from: string, fromPort: string, to: string, toPort: string, kind: string): string {
  return canonicalJson([from, fromPort, to, toPort, kind]);
}

function allocateUid(ref: string, used: Set<string>): string {
  const slug = ref.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/^_+|_+$/g, "").toLowerCase() || "node";
  let uid = `n_${slug}`;
  let suffix = 2;
  while (used.has(uid)) {
    uid = `n_${slug}_${suffix}`;
    suffix++;
  }
  used.add(uid);
  return uid;
}

function nextCommanderId(ids: ReadonlySet<string>, parentId?: string): string {
  if (parentId !== undefined) {
    const prefix = `${parentId}-`;
    let max = 0;
    for (const id of ids) {
      if (!id.startsWith(prefix)) continue;
      const suffix = Number(id.slice(prefix.length));
      if (Number.isFinite(suffix) && suffix > max) max = suffix;
    }
    return `${prefix}${String(max + 1).padStart(2, "0")}`;
  }
  let max = 0;
  for (const id of ids) {
    const match = /^C-(\d+)$/.exec(id);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return `C-${String(max + 1).padStart(2, "0")}`;
}
