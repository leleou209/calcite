/** 纯函数：图 op 预演、真包围盒 FIT、RPC 形状归一化。 */
import type { EdgeDef, GraphApplyResult, NodeConfig, NodeInstance, Prefab, RunSummary, SlotEntry, SlotMeta, Topology } from "../types.ts";
import { canonicalDeepEqual, deepMergeConfigField, resolvePrefabDefaults } from "./prefab-diff.ts";

export interface FitViewport { scale: number; tx: number; ty: number }

export function computeFit(
  positions: Array<{ x: number; y: number; w: number; h: number }>,
  box: { width: number; height: number },
  padding = 60,
): FitViewport {
  if (positions.length === 0) return { scale: 1, tx: 0, ty: 0 };
  const minX = Math.min(...positions.map((p) => p.x));
  const minY = Math.min(...positions.map((p) => p.y));
  const maxX = Math.max(...positions.map((p) => p.x + p.w));
  const maxY = Math.max(...positions.map((p) => p.y + p.h));
  const bw = Math.max(1, maxX - minX);
  const bh = Math.max(1, maxY - minY);
  const scale = Math.max(0.18, Math.min(1, (box.width - padding * 2) / bw, (box.height - padding * 2) / bh));
  const tx = (box.width - bw * scale) / 2 - minX * scale;
  const ty = (box.height - bh * scale) / 2 - minY * scale;
  return { scale, tx, ty };
}

/** 空槽 / 旧 SlotEntryRecord / 新 SlotMeta 全部安全归一；绝不因 undefined 抛 TypeError。 */
export function normalizeSlotMeta(raw: unknown, nodeUid: string): SlotMeta {
  if (!raw || typeof raw !== "object") return { nodeUid, entryCount: 0 };
  const obj = raw as Record<string, unknown>;
  const pin = (obj.pin && typeof obj.pin === "object" ? obj.pin : undefined) as SlotMeta["pin"];
  if (typeof obj.latestEntry === "number" || typeof obj.entryCount === "number") {
    return {
      nodeUid: typeof obj.nodeUid === "string" ? obj.nodeUid : nodeUid,
      ...(typeof obj.latestEntry === "number" ? { latestEntry: obj.latestEntry } : {}),
      entryCount: typeof obj.entryCount === "number" ? obj.entryCount : 0,
      ...(pin ? { pin } : {}),
      ...(obj.latestRecord && typeof obj.latestRecord === "object" ? { latestRecord: obj.latestRecord as SlotEntry } : {}),
    };
  }
  // 旧后端：archive.get_slot 返回完整 SlotEntryRecord。
  if (typeof obj.entry === "number") {
    return {
      nodeUid: typeof obj.nodeUid === "string" ? obj.nodeUid : nodeUid,
      latestEntry: obj.entry,
      entryCount: typeof obj.entryCount === "number" ? obj.entryCount : 1,
      ...(pin ? { pin } : {}),
      latestRecord: raw as SlotEntry,
    };
  }
  return { nodeUid, entryCount: 0 };
}

export function normalizeRunSummary(raw: unknown): RunSummary {
  const obj = (raw ?? {}) as Record<string, unknown>;
  const goalRaw = obj.goal as { text?: unknown } | string | undefined;
  const goal = typeof goalRaw === "string" ? goalRaw : typeof goalRaw?.text === "string" ? goalRaw.text : "";
  const cost = typeof obj.costUsd === "number" ? obj.costUsd : undefined;
  const runKind =
    obj.runKind === "production" || obj.runKind === "trial" || obj.runKind === "chamber_test"
      ? obj.runKind
      : undefined;
  const targetObj = obj.target && typeof obj.target === "object" ? (obj.target as Record<string, unknown>) : null;
  const targetMode =
    typeof obj.targetMode === "string" && obj.targetMode.trim()
      ? obj.targetMode.trim()
      : typeof targetObj?.mode === "string" && targetObj.mode.trim()
        ? targetObj.mode.trim()
        : undefined;
  const chamberPath =
    Array.isArray(obj.chamberPath) && obj.chamberPath.length > 0
      ? obj.chamberPath.map((seg) => String(seg)).filter((seg) => seg.length > 0)
      : undefined;
  const chamberGraphId =
    typeof obj.chamberGraphId === "string" && obj.chamberGraphId.trim() ? obj.chamberGraphId.trim() : undefined;
  const chamberTest = typeof obj.chamberTest === "boolean" ? obj.chamberTest : undefined;
  const parentRunObj =
    obj.parentRun && typeof obj.parentRun === "object" ? (obj.parentRun as Record<string, unknown>) : null;
  const parentRun =
    parentRunObj && typeof parentRunObj.runId === "string" && parentRunObj.runId.trim()
      ? { runId: parentRunObj.runId.trim(), nodeUid: String(parentRunObj.nodeUid ?? "") }
      : undefined;
  const rootGraphId =
    typeof obj.rootGraphId === "string" && obj.rootGraphId.trim() ? obj.rootGraphId.trim() : undefined;
  const lastError =
    typeof obj.lastError === "string" && obj.lastError.trim() ? obj.lastError.trim() : undefined;
  const createdAt = typeof obj.createdAt === "number" ? obj.createdAt : undefined;
  return {
    runId: String(obj.runId ?? "run-unknown"),
    graphId: String(obj.graphId ?? ""),
    goal,
    status: String(obj.status ?? "unknown"),
    ...(cost !== undefined ? { costUsd: cost } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    updatedAt: typeof obj.updatedAt === "number" ? obj.updatedAt : typeof obj.endedAt === "number" ? obj.endedAt : typeof obj.createdAt === "number" ? obj.createdAt : 0,
    ...(lastError ? { lastError } : {}),
    ...(runKind ? { runKind } : {}),
    ...(targetMode ? { targetMode } : {}),
    ...(chamberPath && chamberPath.length > 0 ? { chamberPath } : {}),
    ...(chamberGraphId ? { chamberGraphId } : {}),
    ...(chamberTest !== undefined ? { chamberTest } : {}),
    ...(parentRun ? { parentRun } : {}),
    ...(rootGraphId ? { rootGraphId } : {}),
  };
}

/**
 * 在内存里预演 GraphOp（用于 409 冲突的「拉最新版并重新校验」）。
 * 只做 UI 预演；真正落盘仍必须 graph.apply。
 */
export function applyOpsToTopology(topology: Topology, ops: Array<Record<string, unknown>>, prefabs: Prefab[]): Topology {
  const draft = clone(topology);
  for (const op of ops) {
    const kind = String(op.op ?? "");
    if (kind === "instantiate_prefab") {
      const uid = String(op.uid ?? `n_${Math.random().toString(36).slice(2, 8)}`);
      const prefab = prefabs.find((p) => p.id === op.prefabId);
      draft.nodes[uid] = {
        uid,
        ...(prefab ? { prefabId: prefab.id, primitive: prefab.primitive } : { primitive: "worker" as const }),
        overrides: { ...(prefab?.defaults ?? {}), ...(op.overrides as Partial<NodeConfig> | undefined) },
        lifecycle: "active",
        execMode: "active",
      };
    } else if (kind === "add_custom_node") {
      const uid = String(op.uid ?? `n_custom_${Math.random().toString(36).slice(2, 8)}`);
      draft.nodes[uid] = { uid, primitive: (op.primitive ?? "worker") as NodeInstance["primitive"], overrides: (op.config ?? {}) as Partial<NodeConfig>, lifecycle: "active", execMode: "active" };
    } else if (kind === "patch_node_overrides") {
      const target = draft.nodes[String(op.uid)];
      if (!target) continue;
      target.overrides = { ...target.overrides, ...(op.patch as Partial<NodeConfig>) };
      for (const field of (op.unsetFields as string[] | undefined) ?? []) {
        delete (target.overrides as Record<string, unknown>)[field];
      }
    } else if (kind === "set_node_exec_mode") {
      const target = draft.nodes[String(op.uid)];
      if (target) target.execMode = op.execMode as NodeInstance["execMode"];
    } else if (kind === "archive_node") {
      const target = draft.nodes[String(op.uid)];
      if (target) {
        target.lifecycle = "archived";
        for (const e of Object.values(draft.edges)) if (e.from === target.uid || e.to === target.uid) e.enabled = false;
      }
    } else if (kind === "restore_node") {
      const target = draft.nodes[String(op.uid)];
      if (target) target.lifecycle = "active";
    } else if (kind === "purge_node_hard") {
      const uid = String(op.uid);
      if (op.confirmUid === uid) {
        delete draft.nodes[uid];
        for (const [id, edge] of Object.entries(draft.edges)) if (edge.from === uid || edge.to === uid) delete draft.edges[id];
      }
    } else if (kind === "add_edge") {
      const edge = op.edge as EdgeDef | undefined;
      if (edge && draft.nodes[edge.from] && draft.nodes[edge.to]) draft.edges[edge.id] = { ...edge, enabled: edge.enabled !== false };
    } else if (kind === "update_edge") {
      const id = String(op.id);
      if (draft.edges[id]) draft.edges[id] = { ...draft.edges[id]!, ...(op.patch as Partial<EdgeDef>) };
    } else if (kind === "delete_edge") {
      delete draft.edges[String(op.id)];
    } else if (kind === "update_graph_meta") {
      Object.assign(draft, op.patch);
    } else if (kind === "upsert_blackboard_slot") {
      const slot = op.slot as { key: string; title?: string; valueType?: string };
      if (slot?.key) draft.blackboard[slot.key] = { key: slot.key, title: slot.title ?? slot.key, valueType: slot.valueType ?? "json" };
    } else if (kind === "delete_blackboard_slot") {
      delete draft.blackboard[String(op.key)];
    } else if (kind === "rebind_node_prefab") {
      // W2-4：本地预演重绑 / Unpack。真正落盘仍必须 graph.apply。
      const uid = String(op.uid);
      const target = draft.nodes[uid];
      if (!target) continue;
      const prefabsById = Object.fromEntries(prefabs.map((prefab) => [prefab.id, prefab]));
      if (op.prefabId === undefined || op.prefabId === null) {
        // Unpack：把当前生效配置展平写入 overrides 并解绑。
        const { defaults } = resolvePrefabDefaults(target.prefabId, prefabsById);
        target.overrides = deepMergeConfigField(defaults, target.overrides) as Partial<NodeConfig>;
        delete target.prefabId;
        delete target.syncedPrefabVersion;
        continue;
      }
      const targetPrefab = prefabsById[String(op.prefabId)];
      if (!targetPrefab || targetPrefab.primitive !== target.primitive) continue;
      const effectiveBefore = deepMergeConfigField(
        resolvePrefabDefaults(target.prefabId, prefabsById).defaults,
        target.overrides,
      ) as Record<string, unknown>;
      if (op.clearMatchingOverrides !== false) {
        const targetDefaults = resolvePrefabDefaults(targetPrefab.id, prefabsById).defaults as Record<string, unknown>;
        const nextOverrides: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(effectiveBefore)) {
          if (!canonicalDeepEqual(value, targetDefaults[key])) nextOverrides[key] = value;
        }
        target.overrides = nextOverrides as Partial<NodeConfig>;
      }
      target.prefabId = targetPrefab.id;
      target.syncedPrefabVersion = targetPrefab.version;
    }
  }
  return draft;
}

export function applyResultVersion(result: GraphApplyResult | undefined): number | undefined {
  return result?.ok && typeof result.version === "number" ? result.version : undefined;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}
