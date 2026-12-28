import type { Governance } from "@calcite/contract";
import type { OrderDelegationAuditDisplay } from "../panel/GovernancePanelHelpers.ts";

export const MISSION_RPC = {
  landWorktree: "governance.land_worktree",
  discardWorktree: "governance.discard_worktree",
  landOrderWorktrees: "governance.worktree_land_order",
  missionVaultRead: "governance.mission_vault_read",
  missionVaultUpdate: "governance.mission_vault_update",
} as const;

export interface EphemeralWorkerView {
  workerId: string;
  orderId: string;
  stepId?: string;
  prefabId: string;
  label: string;
  model?: string;
  provider?: string;
  ownedPaths?: string[];
  status: "idle" | "working" | "waiting" | "done" | "retired";
  createdAt?: number;
  updatedAt?: number;
  currentTool?: string;
  worktreePath?: string;
  retiredReason?: string;
  ephemeral: true;
}

export interface MissionWorktreeLease {
  runId: string;
  orderId: string;
  stepId: string;
  attempt: number;
  worktreePath: string;
  baseHead?: string;
  rootBaseSnapRef?: string;
  filesChanged?: string[];
  insertions?: number;
  deletions?: number;
  summary?: string;
  upstreamRunIds?: string[];
}

export interface MissionWorktreeConflictPreview {
  runId?: string;
  orderId?: string;
  stepId?: string;
  conflicts?: string[];
  file?: string;
  path?: string;
  reason?: string;
}

export interface MissionConflictEntry {
  runId?: string;
  stepId?: string;
  file?: string;
  reason?: string;
}

export interface MissionOrderWorktreeSummary {
  orderId?: string;
  orderIds?: string[];
  leaseCount: number;
  filesChanged: string[];
  insertions: number;
  deletions: number;
  hasChanges?: boolean;
  summary?: string;
  canLandCleanly?: boolean;
  hasConflicts?: boolean;
  conflicts?: MissionWorktreeConflictPreview[];
}

export interface MissionLandOrderResult {
  ok?: boolean;
  orderIds?: string[];
  landedRunIds?: string[];
  landedCount?: number;
  filesChanged?: string[];
  insertions?: number;
  deletions?: number;
  summary?: string;
  failedRunId?: string;
  failedOrderId?: string;
  failedStepId?: string;
  conflicts?: Array<string | MissionWorktreeConflictPreview>;
  conflictFiles?: string[];
  reason?: string;
  error?: string;
  message?: string;
}

export interface MissionCabinetFile {
  name: string;
  path: string;
  uri?: string;
  digest?: string;
  content?: string;
  preview?: string;
  excerpt?: string;
  updatedAt?: number;
  readOnly?: boolean;
  editable?: boolean;
}

export interface MissionCabinetView {
  orderId?: string;
  cabinetId?: string;
  cabinetRef?: string;
  folderPath?: string;
  title?: string;
  mountAlias?: string;
  writable?: boolean;
  readOnly?: boolean;
  constraintsExcerpt?: string;
  constraintsDigest?: string;
  files: MissionCabinetFile[];
}

export type RawMissionCabinetInput = Omit<MissionCabinetView, "files"> & {
  files?: readonly (MissionCabinetFile | string)[];
};

export interface MissionOrderCostRecord {
  orderId: string;
  spentMicros: number;
  estimatedUsd: number;
  maxCostMicros: number | null;
  exceeded: boolean;
  budgetMode: "legacy_double_ledger" | "metered";
}

export interface MissionOrderUsageSummary {
  inputTokens: number;
  outputTokens: number;
  estimatedUsd: number;
}

export type ExtendedGovernanceView = Omit<
  Governance.View,
  | "ephemeralWorkers"
  | "missionCabinet"
  | "missionCabinetsByOrder"
  | "orderWorktreeSummary"
  | "orderCostByOrder"
  | "boardMessages"
> & {
  ephemeralWorkers?: readonly EphemeralWorkerView[];
  boardMessages?: readonly unknown[];
  worktreeLeases?: readonly MissionWorktreeLease[];
  orderWorktreeSummary?: MissionOrderWorktreeSummary | Record<string, MissionOrderWorktreeSummary>;
  orderWorktreeSummaryByOrder?: Record<string, MissionOrderWorktreeSummary>;
  missionCabinet?: RawMissionCabinetInput | Record<string, RawMissionCabinetInput> | null;
  missionCabinetsByOrder?: Record<string, RawMissionCabinetInput>;
  missionCabinetByOrder?: Record<string, RawMissionCabinetInput>;
  orderCostByOrder?: Record<string, MissionOrderCostRecord>;
  delegationAuditByOrder?: Record<string, OrderDelegationAuditDisplay>;
  modelCalls?: Array<{
    accountId?: string;
    inputTokens?: number;
    outputTokens?: number;
    actualMicros?: number;
    estimatedMicros?: number;
  }>;
  reviewEvidenceByOrder?: Record<string, { items?: Array<{ ref?: string; excerpt?: string }> }>;
};

export function collectSubtreeOrderIds(
  orders: readonly Governance.Order[],
  rootId: string,
): string[] {
  const childrenByParent = new Map<string, string[]>();
  for (const order of orders) {
    const pid = order.parent?.orderId;
    if (!pid) continue;
    const list = childrenByParent.get(pid) ?? [];
    list.push(order.id);
    childrenByParent.set(pid, list);
  }
  const visited = new Set<string>([rootId]);
  const queue = [rootId];
  const out: string[] = [rootId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const childId of childrenByParent.get(cur) ?? []) {
      if (!visited.has(childId)) {
        visited.add(childId);
        out.push(childId);
        queue.push(childId);
      }
    }
  }
  return out;
}

export function findRootOrderId(
  orders: readonly Governance.Order[],
  orderId: string | null,
): string | null {
  if (!orderId) return null;
  const byId = new Map(orders.map((o) => [o.id, o]));
  let cur = byId.get(orderId);
  if (!cur) return orderId;
  const guard = new Set<string>();
  while (cur?.parent?.orderId && byId.has(cur.parent.orderId) && !guard.has(cur.id)) {
    guard.add(cur.id);
    cur = byId.get(cur.parent.orderId);
  }
  return cur?.id ?? orderId;
}

function isSingleSummaryObject(val: unknown): val is MissionOrderWorktreeSummary {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  const rec = val as Record<string, unknown>;
  return typeof rec.leaseCount === "number" || Array.isArray(rec.filesChanged);
}

export function computeOrderWorktreeSummary(
  orderId: string | null,
  scopeOrderIds: readonly string[],
  leases: readonly MissionWorktreeLease[],
  view: ExtendedGovernanceView | null,
): MissionOrderWorktreeSummary | null {
  if (!orderId || leases.length === 0) return null;

  const scopeSet = new Set(scopeOrderIds.length > 0 ? scopeOrderIds : [orderId]);
  const fromByOrder = view?.orderWorktreeSummaryByOrder?.[orderId];
  const rawSummary = view?.orderWorktreeSummary;
  const fromMap =
    !fromByOrder && rawSummary && !isSingleSummaryObject(rawSummary)
      ? rawSummary[orderId]
      : undefined;
  const rawSingle =
    !fromByOrder && !fromMap && isSingleSummaryObject(rawSummary)
      ? rawSummary
      : undefined;

  const singleMatchesScope = Boolean(
    rawSingle &&
      rawSingle.leaseCount === leases.length &&
      (!Array.isArray(rawSingle.orderIds) ||
        rawSingle.orderIds.length === 0 ||
        rawSingle.orderIds.every((id) => scopeSet.has(id))),
  );
  const serverSummary = fromByOrder ?? fromMap ?? (singleMatchesScope ? rawSingle : undefined);

  if (serverSummary && (serverSummary.leaseCount ?? 0) > 0) {
    const files = Array.isArray(serverSummary.filesChanged)
      ? [...new Set(serverSummary.filesChanged)]
      : [];
    const conflicts = Array.isArray(serverSummary.conflicts) ? serverSummary.conflicts : [];
    const hasConflicts =
      serverSummary.hasConflicts === true ||
      serverSummary.canLandCleanly === false ||
      conflicts.length > 0;
    return {
      orderId,
      orderIds: [...scopeSet],
      leaseCount: serverSummary.leaseCount,
      filesChanged: files,
      insertions: typeof serverSummary.insertions === "number" ? serverSummary.insertions : 0,
      deletions: typeof serverSummary.deletions === "number" ? serverSummary.deletions : 0,
      ...(typeof serverSummary.canLandCleanly === "boolean" ? { canLandCleanly: serverSummary.canLandCleanly } : {}),
      ...(typeof serverSummary.summary === "string" ? { summary: serverSummary.summary } : {}),
      hasConflicts,
      ...(conflicts.length > 0 ? { conflicts } : {}),
    };
  }

  const fileSet = new Set<string>();
  let insertions = 0;
  let deletions = 0;
  for (const lease of leases) {
    for (const file of lease.filesChanged ?? []) fileSet.add(file);
    insertions += lease.insertions ?? 0;
    deletions += lease.deletions ?? 0;
  }
  const scopedConflicts = Array.isArray(rawSingle?.conflicts)
    ? rawSingle.conflicts.filter((c) => !c.orderId || scopeSet.has(c.orderId))
    : [];
  const hasConflicts = scopedConflicts.length > 0;
  return {
    orderId,
    orderIds: [...scopeSet],
    leaseCount: leases.length,
    filesChanged: [...fileSet],
    insertions,
    deletions,
    canLandCleanly: !hasConflicts,
    hasConflicts,
    ...(scopedConflicts.length > 0 ? { conflicts: scopedConflicts } : {}),
  };
}

export function normalizeConflictEntries(
  items: readonly (string | MissionWorktreeConflictPreview)[] | undefined,
  fallbackMeta?: { runId?: string; stepId?: string; reason?: string },
): MissionConflictEntry[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const out: MissionConflictEntry[] = [];
  for (const item of items) {
    if (typeof item === "string") {
      if (item.trim()) {
        out.push({
          file: item.trim(),
          ...(fallbackMeta?.runId ? { runId: fallbackMeta.runId } : {}),
          ...(fallbackMeta?.stepId ? { stepId: fallbackMeta.stepId } : {}),
          ...(fallbackMeta?.reason ? { reason: fallbackMeta.reason } : {}),
        });
      }
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const runId = item.runId ?? fallbackMeta?.runId;
    const stepId = item.stepId ?? fallbackMeta?.stepId;
    const reason = item.reason ?? fallbackMeta?.reason;
    if (Array.isArray(item.conflicts) && item.conflicts.length > 0) {
      for (const file of item.conflicts) {
        if (typeof file === "string" && file.trim()) {
          out.push({
            file: file.trim(),
            ...(runId ? { runId } : {}),
            ...(stepId ? { stepId } : {}),
            ...(reason ? { reason } : {}),
          });
        }
      }
    } else {
      const file = item.file ?? item.path;
      if (file || reason || runId) {
        out.push({
          ...(file ? { file } : {}),
          ...(runId ? { runId } : {}),
          ...(stepId ? { stepId } : {}),
          ...(reason ? { reason } : {}),
        });
      }
    }
  }
  return out;
}

export function extractLandConflicts(
  result: MissionLandOrderResult | null | undefined,
): MissionConflictEntry[] {
  if (!result) return [];
  const reason = result.reason ?? result.error ?? result.message;
  const meta = {
    ...(result.failedRunId ? { runId: result.failedRunId } : {}),
    ...(result.failedStepId ? { stepId: result.failedStepId } : {}),
    ...(reason ? { reason } : {}),
  };
  const fromConflicts = normalizeConflictEntries(result.conflicts, meta);
  const fromFiles = normalizeConflictEntries(result.conflictFiles, meta);
  return [...fromConflicts, ...fromFiles];
}

function isCabinetViewObject(val: unknown): val is RawMissionCabinetInput {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  const rec = val as Record<string, unknown>;
  return (
    Array.isArray(rec.files) ||
    typeof rec.cabinetRef === "string" ||
    typeof rec.folderPath === "string"
  );
}

function normalizeCabinet(raw: RawMissionCabinetInput): MissionCabinetView {
  const rawFiles: readonly (MissionCabinetFile | string)[] = Array.isArray(raw.files) ? raw.files : [];
  const files: MissionCabinetFile[] = rawFiles.map((item) => {
    if (typeof item === "string") {
      const base = item.split("/").pop() || item;
      return { name: base, path: item };
    }
    const name = item.name || item.path.split("/").pop() || item.path;
    return { ...item, name };
  });
  return { ...raw, files };
}

export function resolveMissionCabinet(
  view: ExtendedGovernanceView | null,
  selectedOrderId: string | null,
  rootOrderId: string | null,
): MissionCabinetView | null {
  if (!view) return null;
  const byOrder = view.missionCabinetsByOrder ?? view.missionCabinetByOrder;
  if (byOrder) {
    if (selectedOrderId && byOrder[selectedOrderId]) {
      return normalizeCabinet(byOrder[selectedOrderId]!);
    }
    if (rootOrderId && byOrder[rootOrderId]) {
      return normalizeCabinet(byOrder[rootOrderId]!);
    }
  }
  const raw = view.missionCabinet;
  if (!raw) return null;
  if (isCabinetViewObject(raw)) {
    if (
      raw.orderId &&
      rootOrderId &&
      selectedOrderId &&
      raw.orderId !== selectedOrderId &&
      raw.orderId !== rootOrderId
    ) {
      return null;
    }
    return normalizeCabinet(raw);
  }
  const map = raw as Record<string, RawMissionCabinetInput>;
  if (selectedOrderId && map[selectedOrderId]) return normalizeCabinet(map[selectedOrderId]!);
  if (rootOrderId && map[rootOrderId]) return normalizeCabinet(map[rootOrderId]!);
  return null;
}

export function shortWorktreeLabel(worktreePath: string | undefined): string {
  if (!worktreePath) return "";
  const normalized = worktreePath.replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = normalized.split("/");
  return parts[parts.length - 1] || normalized;
}
