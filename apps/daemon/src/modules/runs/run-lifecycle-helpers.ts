/**
 * @calcite/daemon · U05 runs —— 运行生命周期辅助模块（AG-06 拆分）。
 *
 * 收敛受管叠加工作树上游解析、室试跑外层输入汇集、启动自愈（reconcileOnBoot）、
 * 运行目录定位与工作区 GC（systemGc）。严格遵循 AG-05：零导入 `governance/`。
 */
import { existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  ResourceNotFoundError,
  type BundleItem,
  type Governance as G,
  type GraphTopologyDef,
  type MediaAttachment,
} from "@calcite/contract";
import {
  getChamberAtPath,
  resolveChamberTestGraphId,
  type ChamberOuterPortInput,
} from "@calcite/graph";
import { RpcInvalidArgumentError } from "@calcite/rpc";
import { RunMetaStore, RunStore } from "@calcite/store";
import type {
  ManagedGrant,
  ManagedWorktreeLease,
  ManagedWorktreePoolPort,
} from "./managed-run-bridge.ts";
import type { RunControllerHost } from "./run-types.ts";
import { updateRunIndex } from "./run-view-projector.ts";

export type StackedPoolExt = ManagedWorktreePoolPort & {
  allocate(k: {
    runId: string;
    orderId: string;
    stepId: string;
    attempt: number;
    upstreamRunIds?: readonly string[];
    orderIds?: readonly string[];
  }): Promise<ManagedWorktreeLease | null>;
  listLeases?(orderId?: string): ReadonlyArray<ManagedWorktreeLease>;
};

export type UpstreamHint = {
  upstreamRunIds?: readonly string[];
  orderIds?: readonly string[];
};

export function resolveWorktreeUpstreams(
  host: RunControllerHost,
  pool: StackedPoolExt,
  req: G.ManagedRun,
  grant?: ManagedGrant,
): UpstreamHint {
  const g = grant as (ManagedGrant & UpstreamHint) | undefined;
  const r = req as G.ManagedRun & UpstreamHint;
  const orderIds = g?.orderIds ?? r.orderIds;
  const explicit = g?.upstreamRunIds ?? r.upstreamRunIds;
  if (explicit !== undefined) return { upstreamRunIds: explicit, ...(orderIds ? { orderIds } : {}) };
  const done = typeof pool.listLeases === "function"
    ? pool.listLeases(req.orderId).filter((l) => !host.activeRuns.has(l.runId) && host.findRun(l.runId)?.metaStore.readMeta()?.status === "completed").map((l) => l.runId)
    : [];
  return { ...(done.length > 0 ? { upstreamRunIds: done } : {}), ...(orderIds ? { orderIds } : {}) };
}

/** 收集室节点外层已接线的总线留档数据，并合并调用方显式传入的 chamberInputs。 */
export function collectChamberOuterPortInputs(
  host: RunControllerHost,
  params: {
    rootGraphId: string;
    requestedBranchId: string;
    rootTopology: GraphTopologyDef;
    chamberPath: readonly string[];
    chamberUid: string;
    defaultInPinId: string;
    rawChamberInputs: unknown;
  },
): Record<string, ChamberOuterPortInput> {
  const {
    rootGraphId,
    requestedBranchId,
    rootTopology,
    chamberPath,
    chamberUid,
    defaultInPinId,
    rawChamberInputs,
  } = params;

  const outerPortInputs: Record<string, ChamberOuterPortInput> = {};
  const parentTopology =
    chamberPath.length === 1
      ? rootTopology
      : getChamberAtPath(rootTopology, chamberPath.slice(0, -1))?.graph;
  const parentArchiveGraphId =
    chamberPath.length === 1
      ? rootGraphId
      : resolveChamberTestGraphId(rootGraphId, chamberPath.slice(0, -1));
  const parentBranches = host.d.archive.listBranches(parentArchiveGraphId);
  const parentBranchId = parentBranches.branches.some((b) => b.id === requestedBranchId)
    ? requestedBranchId
    : parentBranches.activeBranchId || "main";

  if (parentTopology) {
    const parentEdges = Object.values(parentTopology.edges)
      .filter((e) => e.enabled && e.to === chamberUid)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const edge of parentEdges) {
      const slotMeta = host.d.archive.getSlotMeta(parentArchiveGraphId, parentBranchId, edge.from);
      const latestRec =
        slotMeta.latestEntry === undefined
          ? undefined
          : host.d.archive.getEntry(parentArchiveGraphId, parentBranchId, edge.from, slotMeta.latestEntry);
      if (!slotMeta.pin?.pinned && !latestRec) continue;

      const pinId = edge.toPort?.trim() || defaultInPinId;
      const content = slotMeta.pin?.pinned
        ? (slotMeta.pin.payload.content ?? "")
        : (latestRec?.output.content ?? "");
      const attachments = slotMeta.pin?.pinned ? undefined : latestRec?.output.attachments;
      const bundleItems = slotMeta.pin?.pinned ? undefined : latestRec?.output.bundleItems;

      const existing = outerPortInputs[pinId];
      if (!existing) {
        outerPortInputs[pinId] = {
          content,
          ...(attachments && attachments.length > 0 ? { attachments: [...attachments] } : {}),
          ...(bundleItems && bundleItems.length > 0 ? { bundleItems: [...bundleItems] } : {}),
        };
      } else {
        const mergedContent = [existing.content, content].filter((s) => s.length > 0).join("\n\n");
        const mergedAtts: MediaAttachment[] = [...(existing.attachments ?? [])];
        const seenUri = new Set(mergedAtts.map((a) => a.uri));
        for (const att of attachments ?? []) {
          if (!seenUri.has(att.uri)) {
            seenUri.add(att.uri);
            mergedAtts.push(att);
          }
        }
        const mergedBundles: BundleItem[] = [
          ...(existing.bundleItems ?? []),
          ...(bundleItems ?? []),
        ];
        outerPortInputs[pinId] = {
          content: mergedContent,
          ...(mergedAtts.length > 0 ? { attachments: mergedAtts } : {}),
          ...(mergedBundles.length > 0 ? { bundleItems: mergedBundles } : {}),
        };
      }
    }
  }

  if (rawChamberInputs !== undefined) {
    if (
      typeof rawChamberInputs !== "object" ||
      rawChamberInputs === null ||
      Array.isArray(rawChamberInputs)
    ) {
      throw new RpcInvalidArgumentError("chamberInputs 必须是引脚名到载荷的映射对象");
    }
    for (const [rawPinId, rawVal] of Object.entries(rawChamberInputs as Record<string, unknown>)) {
      const pinId = rawPinId.trim();
      if (!pinId) continue;
      if (typeof rawVal === "string") {
        outerPortInputs[pinId] = { content: rawVal };
      } else if (rawVal && typeof rawVal === "object" && !Array.isArray(rawVal)) {
        const obj = rawVal as {
          content?: unknown;
          attachments?: unknown;
          dataType?: unknown;
          bundleItems?: unknown;
        };
        const prev = outerPortInputs[pinId];
        const content = typeof obj.content === "string" ? obj.content : (prev?.content ?? "");
        const attachments = Array.isArray(obj.attachments)
          ? (obj.attachments as MediaAttachment[])
          : prev?.attachments;
        const bundleItems = Array.isArray(obj.bundleItems)
          ? (obj.bundleItems as BundleItem[])
          : prev?.bundleItems;
        outerPortInputs[pinId] = {
          content,
          ...(attachments && attachments.length > 0 ? { attachments } : {}),
          ...(typeof obj.dataType === "string"
            ? { dataType: obj.dataType as ChamberOuterPortInput["dataType"] }
            : {}),
          ...(bundleItems && bundleItems.length > 0 ? { bundleItems } : {}),
        };
      }
    }
  }

  return outerPortInputs;
}

/** W4-3 / W21-7：启动时自愈。修复 meta 崩溃窗口；孤立 running → interrupted（补发 run_ended + 更新 state.json，坏档跳过不崩）。 */
export async function reconcileOnBoot(host: RunControllerHost): Promise<{ reconciledRuns: number; repairedSlots: number }> {
  const root = join(host.d.workspaceDir, ".calcite", "graphs");
  let repairedSlots = 0;
  let reconciledRuns = 0;
  const markOrphanInterrupted = (runDir: string, runId: string, metaStore: RunMetaStore): void => {
    const endedAt = host.now();
    metaStore.updateStatus("interrupted", endedAt, { finalReason: "daemon_restart" });
    updateRunIndex(host, runId, { status: "interrupted", updatedAt: endedAt, endedAt });
    try {
      const runStore = new RunStore(runDir, runId);
      const existing = runStore.list();
      let lastStartIdx = -1;
      for (let i = existing.length - 1; i >= 0; i--) {
        if (existing[i]!.type === "run_resumed" || existing[i]!.type === "run_started") {
          lastStartIdx = i;
          break;
        }
      }
      if (!existing.slice(lastStartIdx + 1).some((e) => e.type === "run_ended")) {
        runStore.emit({
          seq: 0,
          type: "run_ended",
          timestamp: endedAt,
          data: { status: "interrupted", finalReason: "daemon_restart", runId },
        });
      }
      const cp = runStore.latestCheckpoint();
      if (cp && cp.state.status !== "interrupted") {
        runStore.checkpoint({ ...cp.state, status: "interrupted" }, runStore.lastSeq());
      }
    } catch (err) {
      console.warn(`[calcite] reconcileOnBoot 更新事件/检查点失败 (${runId}):`, err);
    }
    reconciledRuns += 1;
  };

  if (existsSync(root)) {
    for (const graphId of readdirSync(root)) {
      const branchesDir = join(root, graphId, "archive", "branches");
      if (existsSync(branchesDir)) {
        for (const branchId of readdirSync(branchesDir)) {
          const slotsDir = join(branchesDir, branchId, "slots");
          if (!existsSync(slotsDir)) continue;
          for (const uid of readdirSync(slotsDir)) {
            try {
              host.d.archive.reconcileSlotMeta(graphId, branchId, uid);
              repairedSlots += 1;
            } catch { /* 损坏则如实保留 */ }
          }
        }
      }
      const runsDir = join(root, graphId, "runs");
      if (!existsSync(runsDir)) continue;
      for (const runId of readdirSync(runsDir)) {
        const runDir = join(runsDir, runId);
        try {
          const metaStore = new RunMetaStore(runDir);
          const meta = metaStore.readMeta();
          if (!meta) continue;
          if (meta.status === "running") {
            markOrphanInterrupted(runDir, runId, metaStore);
            continue;
          }
          if (meta.status === "waiting" || meta.status === "paused") {
            // 有 pending 闸门的 waiting 保留（HITL 可继续应答）；其余暂停/预算挂起在重启后收敛为 interrupted。
            const pending = host.d.supervision.listGates({ runId, status: "pending" });
            if (meta.status === "waiting" && pending.length > 0) continue;
            markOrphanInterrupted(runDir, runId, metaStore);
          }
        } catch (err) {
          console.warn(`[calcite] reconcileOnBoot 跳过损坏运行 (${graphId}/${runId}):`, err);
        }
      }
    }
  }
  return { reconciledRuns, repairedSlots };
}

export function locateRunDir(host: RunControllerHost, runId: string): string {
  const root = join(host.d.workspaceDir, ".calcite", "graphs");
  if (!existsSync(root)) throw new ResourceNotFoundError("run", runId);
  for (const graphId of readdirSync(root)) {
    const dir = join(root, graphId, "runs", runId);
    if (existsSync(dir)) return dir;
  }
  throw new ResourceNotFoundError("run", runId);
}

/** W4-3：#79 system.gc。清理孤立快照 + 过期 .trash。 */
export async function systemGc(host: RunControllerHost, maxTrashAgeMs = 24 * 60 * 60 * 1000, dryRun = false): Promise<unknown> {
  const keep = new Set<string>();
  const root = join(host.d.workspaceDir, ".calcite", "graphs");
  if (existsSync(root)) {
    for (const graphId of readdirSync(root)) {
      const branchesDir = join(root, graphId, "archive", "branches");
      if (!existsSync(branchesDir)) continue;
      for (const branchId of readdirSync(branchesDir)) {
        const slotsDir = join(branchesDir, branchId, "slots");
        if (!existsSync(slotsDir)) continue;
        for (const uid of readdirSync(slotsDir)) {
          try {
            const meta = host.d.archive.getSlotMeta(graphId, branchId, uid);
            const rec = meta.latestEntry === undefined ? undefined : host.d.archive.getEntry(graphId, branchId, uid, meta.latestEntry);
            if (rec?.workspaceSnapBefore) keep.add(rec.workspaceSnapBefore);
            if (rec?.workspaceSnapAfter) keep.add(rec.workspaceSnapAfter);
          } catch { /* 损坏槽位跳过 */ }
        }
      }
    }
  }
  let prunedSnapshots = 0;
  if (host.d.vcs && !dryRun) {
    const res = await host.d.vcs.pruneSnapshots(host.d.workspaceDir, keep);
    prunedSnapshots = res.pruned;
  }
  let prunedTrashDirs = 0;
  const trashRoots: string[] = [];
  const collectTrash = (dir: string): void => {
    if (!existsSync(dir)) return;
    let entries: string[];
    try { entries = readdirSync(dir); } catch { return; }
    for (const entry of entries) {
      const full = join(dir, entry);
      let st: ReturnType<typeof lstatSync>;
      try { st = lstatSync(full); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (entry === ".trash") trashRoots.push(full);
        else collectTrash(full);
      }
    }
  };
  collectTrash(join(host.d.workspaceDir, ".calcite"));
  const now = host.now();
  for (const trash of trashRoots) {
    let children: string[];
    try { children = readdirSync(trash); } catch { continue; }
    for (const child of children) {
      const full = join(trash, child);
      try {
        const st = lstatSync(full);
        if (st.isSymbolicLink()) continue;
        if (now - st.mtimeMs > maxTrashAgeMs) {
          if (!dryRun) rmSync(full, { recursive: true, force: true });
          prunedTrashDirs += 1;
        }
      } catch { /* ignore */ }
    }
  }
  return { prunedSnapshots, prunedTrashDirs, keptSnapshots: keep.size };
}
