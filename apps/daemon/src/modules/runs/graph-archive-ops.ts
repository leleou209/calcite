/**
 * @calcite/daemon · U05 runs —— 草稿/版本/室编辑、黑板、槽位归档、分支与 VCS 快照操作。
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  StalenessEngine,
  type ClearOptions,
  type ClearReport,
  type ExecutionPlanV2,
  type PartialExecPlan,
  type PartialExecTarget,
  type SlotEntryRecord,
  type StaleState,
} from "@calcite/archive";
import {
  GraphConflictError,
  GraphValidationError,
  ResourceNotFoundError,
  assertSafeId,
  isSafeId,
  type BranchDiffReport,
  type Governance as G,
  type GraphDiagnostic,
  type GraphLayoutDef,
  type GraphOp,
  type GraphTopologyDef,
  type NodeConfig,
  type SlotPinPayload,
} from "@calcite/contract";
import {
  GraphEditor,
  GraphPackageStore,
  compileGraphV2,
  diagnoseAuthorityTree,
  diagnoseGraphV2,
  getChamberAtPath,
  isChamberBusUid,
  isChamberNode,
  isWiringNodeInstance,
  updateChamberAtPath,
  wrapSelectionIntoChamber,
  type ChamberOuterPortInput,
} from "@calcite/graph";
import { resolveSlotSessionDir, withCabinetMounts } from "@calcite/node-agent";
import { RpcInvalidArgumentError } from "@calcite/rpc";
import { BlackboardWriteError, UnprocessableEntityError, countFilesRecursive, type RunControllerHost } from "./run-types.ts";

export function graphLoad(host: RunControllerHost, graphId: string, version?: number): GraphTopologyDef & {
  revision?: { version: number; minorSeq: number; hash: string };
  hasDraftChanges?: boolean;
} {
  const top = version === undefined ? host.d.packageStore.loadTopology(graphId) : host.d.packageStore.loadVersion(graphId, version);
  if (!top) throw new ResourceNotFoundError("graph", graphId);
  if (version !== undefined) return top;
  const revision = host.d.packageStore.getRevisionInfo(graphId);
  const hasDraftChanges = host.d.packageStore.hasDraftChanges(graphId);
  return {
    ...top,
    ...(revision !== undefined ? { revision } : {}),
    hasDraftChanges,
  };
}
export function graphVersions(host: RunControllerHost, graphId: string): unknown {
  return host.d.packageStore.listVersions(graphId);
}
export function graphValidate(host: RunControllerHost, graph: unknown): { ok: boolean; diagnostics: GraphDiagnostic[] } {
  const diagnostics = diagnoseGraphV2(graph as GraphTopologyDef, host.d.prefabs, {
    loadSubgraph: (id) => host.d.packageStore.tryLoad(id),
  });
  return { ok: diagnostics.every((d) => d.severity !== "error"), diagnostics };
}
export async function graphApply(host: RunControllerHost, input: {
  graphId: string;
  baseVersion: number;
  idempotencyKey: string;
  ops: unknown[];
  message?: string;
  mode?: "version" | "minor";
  commitMode?: "draft" | "snapshot";
  expectedMinorSeq?: number;
  expectedHash?: string;
}): Promise<unknown> {
  const result = await host.d.editor.apply(input.graphId, {
    baseVersion: input.baseVersion,
    idempotencyKey: input.idempotencyKey,
    ops: input.ops as GraphOp[],
    ...(input.message !== undefined ? { message: input.message } : {}),
    ...(input.mode !== undefined ? { mode: input.mode } : {}),
    ...(input.commitMode !== undefined ? { commitMode: input.commitMode } : {}),
    ...(input.expectedMinorSeq !== undefined ? { expectedMinorSeq: input.expectedMinorSeq } : {}),
    ...(input.expectedHash !== undefined ? { expectedHash: input.expectedHash } : {}),
  });
  if (result.ok) {
    const entry = host.d.catalog.getGraph(input.graphId);
    const hasMetaUpdate = (input.ops as GraphOp[]).some((op) => op.op === "update_graph_meta");
    if (entry !== undefined && (entry.version !== result.version || result.minor === true || hasMetaUpdate)) {
      const latest = host.d.packageStore.loadTopology(input.graphId);
      host.d.catalog.registerGraph({
        ...entry,
        ...(latest !== undefined
          ? {
              name: latest.name || entry.name,
              description: latest.description,
              profileTags: latest.profileTags,
            }
          : {}),
        version: result.version,
        updatedAt: host.now(),
      });
    }
    // 版本广播：否则其他客户端（工作台 ServerTruth / 助手）会停留在旧 topology，
    // 随后任何基于旧基线的 graph.apply 都会 409（实机：助手落盘 v5 后 UI 仍停在 v2）。
    host.d.hub.publishGraphEvent(input.graphId, {
      seq: host.nextGraphSeq(input.graphId),
      type: "graph_version_bumped",
      timestamp: host.now(),
      data: {
        version: result.version,
        ...(result.minor === true
          ? {
              minor: true,
              ...(result.draft === true ? { draft: true } : {}),
              ...(result.minorSeq !== undefined ? { minorSeq: result.minorSeq } : {}),
            }
          : {}),
        ...(input.commitMode === "snapshot" ? { snapshot: true } : {}),
        ...(result.hash !== undefined ? { hash: result.hash } : {}),
      },
    });
    // W3-6：group_to_subgraph 产生的新子图立即注册到 WorkspaceCatalog。
    for (const op of input.ops as GraphOp[]) {
      if (op.op !== "group_to_subgraph") continue;
      if (host.d.catalog.getGraph(op.newGraphId) === undefined) {
        host.d.catalog.registerGraph({
          graphId: op.newGraphId,
          name: op.newGraphId,
          profileTags: ["subgraph"],
          version: 1,
          dir: op.newGraphId,
        });
      }
    }
    return result;
  }
  if (result.code === 409) throw new GraphConflictError(input.graphId, result.baseVersion, result.currentVersion);
  throw new GraphValidationError(input.graphId, result.diagnostics);
}

/** 手动归档版本快照：固化当前草稿为不可变版本并广播 SSE（仅在 created=true 时）。 */
export async function graphSnapshot(host: RunControllerHost, input: {
  graphId: string;
  message?: string;
  idempotencyKey?: string;
}): Promise<unknown> {
  const graphId = input.graphId;
  assertSafeId(graphId, "graphId");
  const result = await host.d.editor.snapshot({
    graphId,
    ...(input.message !== undefined ? { message: input.message } : {}),
    ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
  });
  if (result.created) {
    const entry = host.d.catalog.getGraph(graphId);
    if (entry !== undefined) {
      host.d.catalog.registerGraph({ ...entry, version: result.version, updatedAt: host.now() });
    }
    host.d.hub.publishGraphEvent(graphId, {
      seq: host.nextGraphSeq(graphId),
      type: "graph_version_bumped",
      timestamp: host.now(),
      data: {
        version: result.version,
        minor: false,
        snapshot: true,
        minorSeq: result.revision.minorSeq,
        hash: result.revision.hash,
      },
    });
  }
  return result;
}

/** W2-2：追加式版本恢复（409 乐观锁 + 幂等 + 编辑态防坏图），并联动 catalog 与 SSE。 */
export async function graphRestoreVersion(host: RunControllerHost, input: {
  graphId: string;
  baseVersion: number;
  targetVersion: number;
  idempotencyKey: string;
  message?: string;
}): Promise<unknown> {
  const graphId = input.graphId;
  assertSafeId(graphId, "graphId");
  if (!Number.isInteger(input.baseVersion) || input.baseVersion < 1) {
    throw new RpcInvalidArgumentError(`baseVersion 必须是正整数：${String(input.baseVersion)}`);
  }
  if (!Number.isInteger(input.targetVersion) || input.targetVersion < 1) {
    throw new RpcInvalidArgumentError(`targetVersion 必须是正整数：${String(input.targetVersion)}`);
  }
  if (typeof input.idempotencyKey !== "string" || input.idempotencyKey.trim().length === 0) {
    throw new RpcInvalidArgumentError("idempotencyKey 必须是非空字符串");
  }
  const result = await host.d.editor.restoreVersion(graphId, input);
  if (!result.ok) {
    if (result.code === 409) throw new GraphConflictError(graphId, result.baseVersion, result.currentVersion);
    throw new GraphValidationError(graphId, result.diagnostics);
  }
  const entry = host.d.catalog.getGraph(graphId);
  if (entry !== undefined) host.d.catalog.registerGraph({ ...entry, version: result.version });
  host.d.hub.publishGraphEvent(graphId, {
    seq: host.nextGraphSeq(graphId),
    type: "graph_version_bumped",
    timestamp: host.now(),
    data: { version: result.version, restoredFrom: result.restoredFrom },
  });
  return result;
}
export function graphSaveLayout(host: RunControllerHost, graphId: string, layout: unknown): { ok: true } {
  if (host.d.packageStore.loadTopology(graphId) === undefined) throw new ResourceNotFoundError("graph", graphId);
  host.d.packageStore.saveLayout(layout as GraphLayoutDef);
  return { ok: true };
}
export function graphLoadLayout(host: RunControllerHost, graphId: string): GraphLayoutDef | null {
  if (host.d.packageStore.loadTopology(graphId) === undefined) throw new ResourceNotFoundError("graph", graphId);
  return host.d.packageStore.loadLayout(graphId) ?? null;
}

/** 将已演化的轻拓扑以草稿模式落盘（不递增版本号），同步目录并广播 graph_version_bumped。 */
function commitDraftTopology(host: RunControllerHost, 
  graphId: string,
  nextTopology: GraphTopologyDef,
  message?: string,
): {
  version: number;
  minor: true;
  draft: true;
  minorSeq: number;
  hash: string;
  hasDraftChanges: boolean;
  warnings: GraphDiagnostic[];
} {
  assertSafeId(graphId, "graphId");
  const current = host.d.packageStore.loadTopology(graphId);
  if (current === undefined) throw new ResourceNotFoundError("graph", graphId);
  const clean: GraphTopologyDef = {
    ...structuredClone(nextTopology),
    id: graphId,
    version: current.version,
  };
  const diagnostics = diagnoseGraphV2(clean, host.d.prefabs, {
    loadSubgraph: (id) => host.d.packageStore.tryLoad(id),
    mode: "edit",
  });
  const errors = diagnostics.filter((d) => d.severity === "error");
  if (errors.length > 0) {
    throw new GraphValidationError(graphId, diagnostics);
  }
  const { minorSeq, hash } = host.d.packageStore.commitMinor(clean, {
    ...(message !== undefined ? { message } : {}),
    idempotencyKey: `assistant-draft-${randomUUID()}`,
    timestamp: host.now(),
    draft: true,
  });
  const entry = host.d.catalog.getGraph(graphId);
  if (entry !== undefined) {
    host.d.catalog.registerGraph({ ...entry, version: clean.version, updatedAt: host.now() });
  }
  host.d.hub.publishGraphEvent(graphId, {
    seq: host.nextGraphSeq(graphId),
    type: "graph_version_bumped",
    timestamp: host.now(),
    data: {
      version: clean.version,
      minor: true,
      draft: true,
      minorSeq,
      hash,
    },
  });
  return {
    version: clean.version,
    minor: true,
    draft: true,
    minorSeq,
    hash,
    hasDraftChanges: host.d.packageStore.hasDraftChanges(graphId),
    warnings: diagnostics.filter((d) => d.severity === "warning"),
  };
}

/** L1：在任意嵌套深度的室节点内部运行 GraphEditor 语义编辑，同步总排并以草稿落盘。 */
export async function editChamberDraft(host: RunControllerHost, 
  graphId: string,
  chamberPath: string[],
  ops: GraphOp[],
): Promise<{
  ok: true;
  graphId: string;
  chamberPath: string[];
  innerNodeCount: number;
  innerEdgeCount: number;
  version: number;
  minor: true;
  draft: true;
  minorSeq: number;
  hash: string;
  hasDraftChanges: boolean;
  warnings: GraphDiagnostic[];
}> {
  assertSafeId(graphId, "graphId");
  if (!Array.isArray(chamberPath) || chamberPath.length === 0) {
    throw new RpcInvalidArgumentError("chamberPath 必须是非空字符串数组");
  }
  const cleanPath = chamberPath.map((seg) => {
    if (typeof seg !== "string" || seg.trim().length === 0) {
      throw new RpcInvalidArgumentError("chamberPath 必须是非空字符串数组");
    }
    return seg.trim();
  });
  if (!Array.isArray(ops) || ops.length === 0) {
    throw new RpcInvalidArgumentError("ops 必须是非空数组");
  }
  for (const op of ops) {
    if ((op.op === "archive_node" || op.op === "purge_node_hard") && isChamberBusUid(op.uid)) {
      throw new RpcInvalidArgumentError(`禁止删除或归档室节点总排：${op.uid}`);
    }
  }
  const root = host.d.packageStore.loadTopology(graphId);
  if (root === undefined) throw new ResourceNotFoundError("graph", graphId);
  const target = getChamberAtPath(root, cleanPath);
  if (!target) throw new ResourceNotFoundError("chamber", cleanPath.join("/"));

  const originalSubId = target.graph.id;
  const safeSubId = isSafeId(originalSubId) ? originalSubId : "chamber_inline";
  const subGraphForEdit: GraphTopologyDef = { ...structuredClone(target.graph), id: safeSubId };
  const memStore = {
    reconcileIndex: () => ({ graphId: safeSubId, repaired: false, versions: [] }),
    loadTopology: (id: string) => (id === safeSubId ? subGraphForEdit : host.d.packageStore.loadTopology(id)),
    tryLoad: (id: string) => (id === safeSubId ? subGraphForEdit : host.d.packageStore.tryLoad(id)),
  } as unknown as GraphPackageStore;
  const subEditor = new GraphEditor({ store: memStore, prefabs: host.d.prefabs, now: host.now });
  const validated = subEditor.validate(safeSubId, ops);
  if (!validated.ok || !validated.preview) {
    throw new GraphValidationError(graphId, validated.diagnostics);
  }
  const nextSubGraph: GraphTopologyDef = { ...validated.preview, id: originalSubId };
  const updatedRoot = updateChamberAtPath(root, cleanPath, () => ({ graph: nextSubGraph }));
  const committed = commitDraftTopology(host, graphId, updatedRoot, `assistant edit_chamber ${cleanPath.join("/")}`);
  const afterTarget = getChamberAtPath(updatedRoot, cleanPath);
  const innerNodeCount = Object.values(afterTarget?.graph.nodes ?? {}).filter((n) => !isChamberBusUid(n.uid)).length;
  const innerEdgeCount = Object.keys(afterTarget?.graph.edges ?? {}).length;
  return {
    ok: true,
    graphId,
    chamberPath: cleanPath,
    innerNodeCount,
    innerEdgeCount,
    ...committed,
  };
}

/** L1：将选中活跃节点圈选封装为室节点（草稿落盘 + 同步 layout.json + 广播事件）。 */
export async function wrapIntoChamberDraft(host: RunControllerHost, 
  graphId: string,
  input: { nodeUids: string[]; chamberUid: string; chamberLabel?: string },
): Promise<{
  ok: true;
  graphId: string;
  chamberUid: string;
  wrappedCount: number;
  createdInputPins: unknown[];
  createdOutputPins: unknown[];
  version: number;
  minor: true;
  draft: true;
  minorSeq: number;
  hash: string;
  hasDraftChanges: boolean;
  warnings: GraphDiagnostic[];
}> {
  assertSafeId(graphId, "graphId");
  assertSafeId(input.chamberUid, "chamberUid");
  const root = host.d.packageStore.loadTopology(graphId);
  if (root === undefined) throw new ResourceNotFoundError("graph", graphId);
  const layout = host.d.packageStore.loadLayout(graphId);
  const wrapped = wrapSelectionIntoChamber({
    topology: root,
    ...(layout ? { layout } : {}),
    selectedUids: input.nodeUids,
    chamberUid: input.chamberUid,
    ...(input.chamberLabel ? { chamberLabel: input.chamberLabel } : {}),
  });
  const committed = commitDraftTopology(host, graphId, wrapped.topology, `assistant wrap_into_chamber ${wrapped.chamberUid}`);
  if (wrapped.layout) {
    host.d.packageStore.saveLayout(wrapped.layout);
  }
  return {
    ok: true,
    graphId,
    chamberUid: wrapped.chamberUid,
    wrappedCount: input.nodeUids.length,
    createdInputPins: wrapped.createdInputPins,
    createdOutputPins: wrapped.createdOutputPins,
    ...committed,
  };
}

// ═══════════════════════════════════════════════════
// blackboard 域
// ═══════════════════════════════════════════════════
export function blackboardRead(host: RunControllerHost, graphId: string, branchId?: string): unknown {
  if (host.d.packageStore.loadTopology(graphId) === undefined) throw new ResourceNotFoundError("graph", graphId);
  return host.d.archive.readBlackboard(graphId, branchId ?? host.activeBranch(graphId));
}
export async function blackboardWrite(host: RunControllerHost, 
  graphId: string,
  key: string,
  value: unknown,
  branchId?: string,
  expectedVersion?: number,
): Promise<unknown> {
  const topology = host.d.packageStore.loadTopology(graphId);
  if (topology === undefined) throw new ResourceNotFoundError("graph", graphId);
  // W20-6：RPC 写入必须命中 topology.blackboard 声明，键格式受限。
  if (typeof key !== "string" || !/^[a-zA-Z0-9_.:-]{1,64}$/.test(key)) {
    throw new BlackboardWriteError("BLACKBOARD_KEY_NOT_DECLARED", `非法黑板键：${JSON.stringify(key)}`);
  }
  if (!Object.prototype.hasOwnProperty.call(topology.blackboard ?? {}, key)) {
    throw new BlackboardWriteError("BLACKBOARD_KEY_NOT_DECLARED", `黑板键未声明，不能写入：${key}`);
  }
  const branch = branchId ?? host.activeBranch(graphId);
  // W21-7：CAS 校验下沉至 SlotArchiveStore.writeBlackboard 锁内，消除与运行时写入的 TOCTOU 竞态。
  try {
    return await host.d.archive.writeBlackboard(
      graphId,
      branch,
      key,
      value,
      "daemon",
      expectedVersion !== undefined ? { expectedVersion } : undefined,
    );
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === "BLACKBOARD_VERSION_CONFLICT") {
      throw new BlackboardWriteError(
        "VERSION_CONFLICT",
        err instanceof Error ? err.message : `黑板键 ${key} 版本冲突`,
      );
    }
    throw err;
  }
}

// ═══════════════════════════════════════════════════
// archive 域
// ═══════════════════════════════════════════════════
export function archiveStaleness(host: RunControllerHost, graphId: string, branchId?: string): Record<string, StaleState> {
  const topology = host.requireTopology(graphId);
  try {
    const plan = compileGraphV2(topology, host.d.prefabs);
    // W21-R4 P1-4：统一使用 StalenessEngine.evaluate（已原生支持 Pin 负载优先级），与运行时保持 100% 一致。
    return StalenessEngine.evaluate(plan, host.d.archive, graphId, branchId ?? host.activeBranch(graphId));
  } catch (err) {
    // 编辑态尚未连完线（例如刚放入独立 judge 节点）不阻断前端轮询标脏状态。
    if (err instanceof GraphValidationError) return {};
    throw err;
  }
}
export function archivePlanPartial(host: RunControllerHost, graphId: string, target: unknown, branchId?: string): PartialExecPlan & { savedUsdEstimate: number } {
  const plan = compileGraphV2(host.requireTopology(graphId), host.d.prefabs);
  const resolvedBranch = branchId ?? host.activeBranch(graphId);
  const staleness = StalenessEngine.evaluate(plan, host.d.archive, graphId, resolvedBranch);
  const partial = StalenessEngine.planPartialExecution(
    plan,
    staleness,
    target as PartialExecTarget,
    host.d.archive,
    graphId,
    resolvedBranch,
  );
  let savedUsdEstimate = 0;
  for (const uid of partial.nodesReusedFromSlot) {
    const meta = host.d.archive.getSlotMeta(graphId, resolvedBranch, uid);
    const rec = meta.latestEntry === undefined ? undefined : host.d.archive.getEntry(graphId, resolvedBranch, uid, meta.latestEntry);
    if (rec?.cost) savedUsdEstimate += rec.cost.estimatedUsd;
  }
  return { ...partial, savedUsdEstimate };
}
export function archiveGetSlot(host: RunControllerHost, graphId: string, nodeUid: string, _entry?: number, branchId?: string): unknown {
  const resolvedBranch = branchId ?? host.activeBranch(graphId);
  const meta = host.d.archive.getSlotMeta(graphId, resolvedBranch, nodeUid);
  const latestRecord = meta.latestEntry === undefined ? null : (host.d.archive.getEntry(graphId, resolvedBranch, nodeUid, meta.latestEntry) ?? null);
  return {
    nodeUid,
    latestEntry: meta.latestEntry ?? null,
    entryCount: meta.entryCount,
    ...(meta.pin ? { pin: meta.pin } : {}),
    latestRecord,
  };
}
export function archiveGetEntry(host: RunControllerHost, graphId: string, nodeUid: string, entry?: number, branchId?: string): unknown {
  const resolvedBranch = branchId ?? host.activeBranch(graphId);
  if (entry !== undefined) return host.d.archive.getEntry(graphId, resolvedBranch, nodeUid, entry) ?? null;
  const meta = host.d.archive.getSlotMeta(graphId, resolvedBranch, nodeUid);
  if (meta.latestEntry === undefined) return null;
  return host.d.archive.getEntry(graphId, resolvedBranch, nodeUid, meta.latestEntry) ?? null;
}
export function runtimeExportOptions(host: RunControllerHost, assetGraphId?: string): {
  resolveCabinetMounts: (ids: readonly string[], assigned: readonly G.TaskMaterial[] | undefined) => G.TaskMaterial[];
  resolveMountUri?: (uri: string, mode?: "read" | "write") => string | undefined;
  artifactExportRootDir?: string;
  assetGraphId?: string;
} {
  return {
    resolveCabinetMounts: (ids, assigned) => withCabinetMounts(ids, assigned, host.d.vault),
    ...(host.d.resolveMountUri ? { resolveMountUri: host.d.resolveMountUri } : {}),
    ...(host.d.artifactExportRootDir ? { artifactExportRootDir: host.d.artifactExportRootDir } : {}),
    ...(assetGraphId ? { assetGraphId } : {}),
  };
}

function hasNodeInTopology(topology: GraphTopologyDef, nodeUid: string): boolean {
  if (topology.nodes[nodeUid] !== undefined) return true;
  for (const node of Object.values(topology.nodes)) {
    if (!isChamberNode(node)) continue;
    const inlineGraph = node.overrides?.subgraph?.inlineGraph;
    if (inlineGraph && hasNodeInTopology(inlineGraph, nodeUid)) {
      return true;
    }
  }
  return false;
}

export function archiveListEntries(host: RunControllerHost, graphId: string, nodeUid: string, branchId?: string): SlotEntryRecord[] {
  const topology = host.d.packageStore.loadTopology(graphId);
  if (topology !== undefined) {
    if (!hasNodeInTopology(topology, nodeUid)) throw new ResourceNotFoundError("node", nodeUid);
    return host.d.archive.listEntries(graphId, branchId ?? host.activeBranch(graphId), nodeUid);
  }
  if (!host.isChamberArchiveGraph(graphId)) {
    throw new ResourceNotFoundError("graph", graphId);
  }
  assertSafeId(nodeUid, "nodeUid");
  return host.d.archive.listEntries(graphId, branchId ?? host.activeBranch(graphId), nodeUid);
}
export function archivePin(host: RunControllerHost, graphId: string, nodeUid: string, payload: unknown, note?: string, sourceEntry?: number, branchId?: string): unknown {
  const topology = host.d.packageStore.loadTopology(graphId);
  if (topology !== undefined) {
    const plan = compileGraphV2(topology, host.d.prefabs);
    if (!plan.nodes[nodeUid]) throw new ResourceNotFoundError("node", nodeUid);
  } else if (!host.isChamberArchiveGraph(graphId)) {
    throw new ResourceNotFoundError("graph", graphId);
  } else {
    assertSafeId(nodeUid, "nodeUid");
  }
  const resolvedBranch = branchId ?? host.activeBranch(graphId);
  if (sourceEntry !== undefined && !host.d.archive.getEntry(graphId, resolvedBranch, nodeUid, sourceEntry)) {
    throw new ResourceNotFoundError("entry", `${graphId}/${nodeUid}#${sourceEntry}`);
  }
  return host.d.archive.pinSlot(graphId, resolvedBranch, nodeUid, {
    payload: payload as SlotPinPayload,
    note,
    sourceEntry,
  });
}
export function archiveUnpin(host: RunControllerHost, graphId: string, nodeUid: string, branchId?: string): unknown {
  const topology = host.d.packageStore.loadTopology(graphId);
  if (topology !== undefined) {
    const plan = compileGraphV2(topology, host.d.prefabs);
    if (!plan.nodes[nodeUid]) throw new ResourceNotFoundError("node", nodeUid);
  } else if (!host.isChamberArchiveGraph(graphId)) {
    throw new ResourceNotFoundError("graph", graphId);
  } else {
    assertSafeId(nodeUid, "nodeUid");
  }
  const resolvedBranch = branchId ?? host.activeBranch(graphId);
  const meta = host.d.archive.getSlotMeta(graphId, resolvedBranch, nodeUid);
  if (!meta.pin?.pinned) throw new RpcInvalidArgumentError(`节点未处于 Pin 状态：${nodeUid}`);
  host.d.archive.unpinSlot(graphId, resolvedBranch, nodeUid);
  return { ok: true };
}
export async function archiveClearNodes(host: RunControllerHost, graphId: string, nodeUids: string[], options?: unknown, branchId?: string): Promise<ClearReport> {
  const topology = host.d.packageStore.loadTopology(graphId);
  const resolvedBranch = branchId ?? host.activeBranch(graphId);
  if (topology !== undefined) {
    const plan = compileGraphV2(topology, host.d.prefabs);
    return host.d.archive.clearNodes(graphId, resolvedBranch, nodeUids, plan, (options ?? {}) as ClearOptions);
  }
  if (!host.isChamberArchiveGraph(graphId)) {
    throw new ResourceNotFoundError("graph", graphId);
  }
  const snapTopology = host.loadLatestRunTopologyForGraph(graphId);
  if (snapTopology !== undefined) {
    const plan = compileGraphV2(snapTopology, host.d.prefabs);
    if (nodeUids.every((uid) => Boolean(plan.nodes[uid]))) {
      return host.d.archive.clearNodes(graphId, resolvedBranch, nodeUids, plan, (options ?? {}) as ClearOptions);
    }
  }
  const minimalNodes: ExecutionPlanV2["nodes"] = {};
  const forwardAdj: Record<string, string[]> = {};
  for (const uid of nodeUids) {
    assertSafeId(uid, "nodeUid");
    minimalNodes[uid] = {
      uid,
      primitive: "worker",
      execMode: "active",
      config: {} as NodeConfig,
      configHash: "",
      incoming: [],
      outgoing: [],
      barrierIncoming: [],
      rejectIncoming: [],
      rejectOutgoing: [],
      errorOutgoing: [],
      conditionalOutgoing: {},
    };
    forwardAdj[uid] = [];
  }
  const minimalPlan: ExecutionPlanV2 = {
    graphId,
    version: 1,
    maxLoopCount: 5,
    blackboard: {},
    nodes: minimalNodes,
    edges: {},
    topoOrder: [...nodeUids],
    reverseAdj: {},
    forwardAdj,
    exclusiveBranchNodes: {},
  };
  return host.d.archive.clearNodes(graphId, resolvedBranch, nodeUids, minimalPlan, (options ?? {}) as ClearOptions);
}
export async function archiveClearAll(host: RunControllerHost, graphId: string, branchId?: string): Promise<ClearReport> {
  const topology = host.d.packageStore.loadTopology(graphId);
  if (topology === undefined && !host.isChamberArchiveGraph(graphId)) {
    throw new ResourceNotFoundError("graph", graphId);
  }
  const preserveBlackboardKeys = Object.entries(topology?.blackboard ?? {})
    .filter(([, slot]) => slot.persistAcrossRuns === true)
    .map(([key]) => key);
  return host.d.archive.clearAll(graphId, branchId ?? host.activeBranch(graphId), {
    clearSessions: true,
    rollbackWorkspace: false,
    preservePinned: true,
    ...(preserveBlackboardKeys.length > 0 ? { preserveBlackboardKeys } : {}),
  });
}
export async function resetNodeSession(host: RunControllerHost, 
  graphId: string,
  nodeUid: string,
  branchId?: string,
): Promise<{ ok: true; nodeUid: string; branchId: string; clearedFiles: number }> {
  assertSafeId(graphId, "graphId");
  assertSafeId(nodeUid, "nodeUid");
  if (branchId !== undefined) assertSafeId(branchId, "branchId");

  const topology = host.d.packageStore.loadTopology(graphId);
  if (topology !== undefined) {
    if (!topology.nodes[nodeUid]) throw new ResourceNotFoundError("node", nodeUid);
  } else if (!host.isChamberArchiveGraph(graphId)) {
    throw new ResourceNotFoundError("graph", graphId);
  }

  const resolvedBranch = branchId ?? host.activeBranch(graphId);
  assertSafeId(resolvedBranch, "branchId");

  for (const active of host.activeRuns.values()) {
    if (active.graphId === graphId && active.branchId === resolvedBranch) {
      active.runtime.resetNodeExecutor(nodeUid);
    }
  }

  const sessionDir = resolveSlotSessionDir(host.d.workspaceDir, graphId, resolvedBranch, nodeUid);
  const clearedFiles = countFilesRecursive(sessionDir);
  if (existsSync(sessionDir)) {
    rmSync(sessionDir, { recursive: true, force: true });
  }
  return { ok: true, nodeUid, branchId: resolvedBranch, clearedFiles };
}

// ═══════════════════════════════════════════════════
// branch 域
// ═══════════════════════════════════════════════════
export function branchList(host: RunControllerHost, graphId: string): unknown {
  host.requireTopology(graphId);
  return host.d.archive.listBranches(graphId);
}
export function branchFork(host: RunControllerHost, graphId: string, fromBranchId: string, atNodeUid: string, name?: string): unknown {
  let resolvedName: string;
  if (name !== undefined) {
    const trimmed = name.trim();
    if (trimmed.length === 0) {
      throw new RpcInvalidArgumentError("分支名称不能为空");
    }
    resolvedName = trimmed;
  } else {
    resolvedName = `br-${host.now().toString(36)}`;
  }
  const plan = compileGraphV2(host.requireTopology(graphId), host.d.prefabs);
  try {
    return host.d.archive.forkBranch(graphId, {
      fromBranchId,
      atNodeUid,
      name: resolvedName,
      plan,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("无留档")) {
      throw new UnprocessableEntityError(
        `分叉点节点 ${atNodeUid} 在分支 ${fromBranchId} 尚无留档：请先运行一次流程产生结果后再创建分支。`,
      );
    }
    throw err;
  }
}
export function branchSwitch(host: RunControllerHost, graphId: string, branchId: string): { ok: true } {
  host.requireTopology(graphId);
  host.d.archive.switchBranch(graphId, branchId);
  return { ok: true };
}
export function branchDiff(host: RunControllerHost, graphId: string, branchA: string, branchB: string): Promise<BranchDiffReport> {
  host.requireTopology(graphId);
  return host.d.archive.diffBranches(graphId, branchA, branchB);
}
export async function branchPromote(host: RunControllerHost, graphId: string, branchId: string, applyWorkspaceSnap?: boolean): Promise<{ ok: true; appliedSnapRef: string | null }> {
  host.requireTopology(graphId);
  const res = await host.d.archive.promoteBranch(graphId, branchId, { applyWorkspaceSnap });
  return { ok: true, appliedSnapRef: res.appliedSnapRef ?? null };
}

// ═══════════════════════════════════════════════════
// vcs 域
// ═══════════════════════════════════════════════════
export function vcsDiffSnapshots(host: RunControllerHost, snapRefA: string, snapRefB: string, path?: string): Promise<unknown> {
  return host.d.vcs.diffSnapshots(host.d.workspaceDir, snapRefA, snapRefB, { includePatch: true, ...(path ? { path } : {}) });
}
export function vcsRestoreSnapshot(host: RunControllerHost, snapRef: string): Promise<unknown> {
  return host.d.vcs.restoreSnapshot(host.d.workspaceDir, snapRef, { mode: "backup_dirty_first" });
}

// ── 内部 ──

