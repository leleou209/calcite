/**
 * Wave SW-2 (Part B) · Ephemeral Swarm Worker Pool.
 *
 * Manages lightweight runtime-only Swarm workers bound to governance orders
 * WITHOUT mutating persistent `GraphTopologyDef` on disk. Workers are bounded
 * by both global pool capacity and per-order `maxNodes` limits, projected into
 * `governance.view`, and automatically retired (GC'd) when their owning order
 * reaches a terminal status.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type EphemeralWorkerStatus = "idle" | "working" | "waiting" | "done" | "retired";

export const EPHEMERAL_STATE_FILENAME = "ephemeral-state.json";

/** Deterministic `.calcite/governance/v1/<domainHash>/ephemeral-state.json` path (matches `journal.ts`). */
export function ephemeralStatePathFor(
  workspaceDir: string,
  domain: { rootGraphId: string; branchId: string },
): string {
  const hash = createHash("sha256")
    .update(JSON.stringify([domain.rootGraphId, domain.branchId]), "utf8")
    .digest("hex");
  return join(workspaceDir, ".calcite", "governance", "v1", hash, EPHEMERAL_STATE_FILENAME);
}

export interface PersistedEphemeralRunRecord {
  runId: string;
  effectId: string;
  orderId: string;
  stepId: string;
  workerId: string;
  prefabId: string;
  label: string;
  state: "running" | "ended" | "interrupted";
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
  worktreePath?: string;
  error?: string;
}

export interface EphemeralStateSnapshot {
  schemaVersion: 1;
  updatedAt: number;
  workers: EphemeralWorkerRecord[];
  runs: PersistedEphemeralRunRecord[];
}

const VALID_STATUSES: ReadonlySet<EphemeralWorkerStatus> = new Set([
  "idle",
  "working",
  "waiting",
  "done",
  "retired",
]);

/** Deterministic `assertSafeId`-compatible workerId for an ephemeral step `(orderId, stepId)`. */
export function ephemeralWorkerIdFor(orderId: string, stepId: string): string {
  const orderSlug = orderId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 10) || "ord";
  const stepSlug = stepId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 14) || "step";
  const hash = createHash("sha256").update(`${orderId}\0${stepId}`).digest("hex").slice(0, 8);
  return `eph_${orderSlug}_${stepSlug}_${hash}`;
}

export interface EphemeralWorkerRecord {
  workerId: string;
  orderId: string;
  stepId?: string;
  prefabId: string;
  label: string;
  model?: string;
  provider?: string;
  ownedPaths?: string[];
  status: EphemeralWorkerStatus;
  createdAt: number;
  updatedAt: number;
  currentTool?: string;
  worktreePath?: string;
  retiredReason?: string;
  ephemeral: true;
}

export interface EphemeralWorkerSpawnSpec {
  workerId?: string;
  orderId: string;
  stepId?: string;
  prefabId: string;
  label: string;
  model?: string;
  provider?: string;
  ownedPaths?: readonly string[];
  status?: Exclude<EphemeralWorkerStatus, "retired">;
  currentTool?: string;
  worktreePath?: string;
  /** Per-order active worker ceiling (typically `order.limits.maxNodes`). */
  maxOrderWorkers?: number;
}

export interface EphemeralWorkerPatch {
  stepId?: string | null;
  label?: string;
  model?: string | null;
  provider?: string | null;
  ownedPaths?: readonly string[] | null;
  status?: EphemeralWorkerStatus;
  currentTool?: string | null;
  worktreePath?: string | null;
  retiredReason?: string;
}

export interface EphemeralWorkerPoolOptions {
  /** Global active (non-retired) worker cap across the domain. Default: 32. */
  maxWorkers?: number;
  /** Default per-order active worker cap when `maxOrderWorkers` is omitted. Default: 16. */
  defaultMaxOrderWorkers?: number;
  /** Maximum retained retired records kept for audit/inspection. Default: 64. */
  maxRetiredHistory?: number;
  /** Clock provider for deterministic tests. Default: Date.now. */
  now?: () => number;
  /** GV-3: Optional atomic persistence file path (`.calcite/governance/v1/<hash>/ephemeral-state.json`). */
  stateFilePath?: string;
}

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`临时工人字段 ${field} 必须是非空字符串`);
  }
  return value.trim();
}

function optionalText(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`临时工人字段 ${field} 必须是非空字符串`);
  }
  return value.trim();
}

function optionalOwnedPaths(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new Error("临时工人字段 ownedPaths 必须是字符串数组");
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || !item.trim() || /[\u0000-\u001f]/.test(item)) {
      throw new Error("临时工人字段 ownedPaths 包含无效路径");
    }
    const norm = item.trim().replace(/\\/g, "/");
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out.length > 0 ? out : undefined;
}

function requirePositiveInt(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`临时工人池配置 ${field} 必须是正整数`);
  }
  return value;
}

export class EphemeralWorkerPool {
  private readonly workers = new Map<string, EphemeralWorkerRecord>();
  private readonly persistedRuns = new Map<string, PersistedEphemeralRunRecord>();
  private readonly maxWorkers: number;
  private readonly defaultMaxOrderWorkers: number;
  private readonly maxRetiredHistory: number;
  private readonly now: () => number;
  private stateFilePath?: string;
  private seq = 0;

  constructor(options: EphemeralWorkerPoolOptions = {}) {
    this.maxWorkers = requirePositiveInt(options.maxWorkers ?? 32, "maxWorkers");
    this.defaultMaxOrderWorkers = requirePositiveInt(
      options.defaultMaxOrderWorkers ?? 16,
      "defaultMaxOrderWorkers",
    );
    const historyCap = options.maxRetiredHistory ?? 64;
    if (!Number.isSafeInteger(historyCap) || historyCap < 0) {
      throw new Error("临时工人池配置 maxRetiredHistory 必须是非负整数");
    }
    this.maxRetiredHistory = historyCap;
    this.now = options.now ?? Date.now;
    if (options.stateFilePath?.trim()) {
      this.attachPersistence(options.stateFilePath.trim());
    }
  }

  /**
   * GV-3: Attach an atomic on-disk `ephemeral-state.json` file, rehydrating any surviving
   * worker & run records without throwing on missing or corrupted files.
   */
  attachPersistence(stateFilePath: string): {
    restoredWorkers: number;
    restoredRuns: PersistedEphemeralRunRecord[];
  } {
    this.stateFilePath = stateFilePath;
    let restoredWorkers = 0;
    const restoredRuns: PersistedEphemeralRunRecord[] = [];
    if (!existsSync(stateFilePath)) {
      return { restoredWorkers, restoredRuns };
    }
    try {
      const parsed = JSON.parse(readFileSync(stateFilePath, "utf8")) as Partial<EphemeralStateSnapshot>;
      if (!parsed || parsed.schemaVersion !== 1) return { restoredWorkers, restoredRuns };
      if (Array.isArray(parsed.workers)) {
        for (const item of parsed.workers) {
          if (
            !item ||
            typeof item !== "object" ||
            typeof item.workerId !== "string" ||
            !item.workerId.trim() ||
            typeof item.orderId !== "string" ||
            typeof item.prefabId !== "string" ||
            typeof item.label !== "string" ||
            !VALID_STATUSES.has(item.status)
          ) {
            continue;
          }
          if (!this.workers.has(item.workerId)) {
            this.workers.set(item.workerId, structuredClone({ ...item, ephemeral: true as const }));
            restoredWorkers += 1;
          }
        }
      }
      if (Array.isArray(parsed.runs)) {
        for (const run of parsed.runs) {
          if (
            !run ||
            typeof run !== "object" ||
            typeof run.runId !== "string" ||
            typeof run.effectId !== "string" ||
            typeof run.orderId !== "string" ||
            typeof run.stepId !== "string" ||
            typeof run.workerId !== "string" ||
            (run.state !== "running" && run.state !== "ended" && run.state !== "interrupted")
          ) {
            continue;
          }
          const copy = structuredClone(run);
          this.persistedRuns.set(copy.effectId, copy);
          restoredRuns.push(structuredClone(copy));
        }
      }
    } catch {
      /* Corrupt ephemeral-state.json degrades safely to clean runtime state */
    }
    return { restoredWorkers, restoredRuns };
  }

  /** GV-3: Atomically persist worker & run records to `ephemeral-state.json` (tmp + rename). */
  flushState(): boolean {
    if (!this.stateFilePath) return false;
    try {
      mkdirSync(dirname(this.stateFilePath), { recursive: true });
      const payload: EphemeralStateSnapshot = {
        schemaVersion: 1,
        updatedAt: this.now(),
        workers: this.list(undefined, { includeRetired: true }),
        runs: this.listPersistedRuns(),
      };
      const tmp = `${this.stateFilePath}.${process.pid}.${Date.now()}.tmp`;
      try {
        writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
        renameSync(tmp, this.stateFilePath);
      } catch (err) {
        try {
          rmSync(tmp, { force: true });
        } catch {
          /* ignore */
        }
        throw err;
      }
      return true;
    } catch {
      return false;
    }
  }

  /** GV-3: Upsert and persist an ephemeral run lifecycle record keyed by `effectId`. */
  recordRun(run: PersistedEphemeralRunRecord): PersistedEphemeralRunRecord {
    const copy = structuredClone(run);
    this.persistedRuns.set(copy.effectId, copy);
    const maxRuns = Math.max(32, this.maxRetiredHistory * 2);
    if (this.persistedRuns.size > maxRuns) {
      const settled = [...this.persistedRuns.values()]
        .filter((r) => r.state !== "running")
        .sort((a, b) => a.updatedAt - b.updatedAt);
      let excess = this.persistedRuns.size - maxRuns;
      for (const old of settled) {
        if (excess <= 0) break;
        this.persistedRuns.delete(old.effectId);
        excess -= 1;
      }
    }
    this.flushState();
    return structuredClone(copy);
  }

  getPersistedRun(effectIdOrRunId: string): PersistedEphemeralRunRecord | undefined {
    const direct = this.persistedRuns.get(effectIdOrRunId);
    if (direct) return structuredClone(direct);
    for (const r of this.persistedRuns.values()) {
      if (r.runId === effectIdOrRunId) return structuredClone(r);
    }
    return undefined;
  }

  listPersistedRuns(): PersistedEphemeralRunRecord[] {
    return [...this.persistedRuns.values()]
      .map((r) => structuredClone(r))
      .sort((a, b) => a.startedAt - b.startedAt || a.effectId.localeCompare(b.effectId));
  }

  /** GV-3: Transition workers still marked `"working"` after a hard crash back to `"idle"`. */
  reconcileInterruptedWorkers(): EphemeralWorkerRecord[] {
    const changed: EphemeralWorkerRecord[] = [];
    const ts = this.now();
    for (const worker of this.workers.values()) {
      if (worker.status === "working") {
        worker.status = "idle";
        delete worker.currentTool;
        worker.updatedAt = ts;
        changed.push(structuredClone(worker));
      }
    }
    if (changed.length > 0) this.flushState();
    return changed;
  }

  /** Number of active (non-retired) workers overall, or scoped to one order. */
  activeCount(orderId?: string): number {
    let count = 0;
    for (const worker of this.workers.values()) {
      if (worker.status === "retired") continue;
      if (orderId !== undefined && worker.orderId !== orderId) continue;
      count += 1;
    }
    return count;
  }

  /** Spawn a runtime-only ephemeral Swarm worker (enforces global + per-order caps). */
  spawn(spec: EphemeralWorkerSpawnSpec): EphemeralWorkerRecord {
    if (!spec || typeof spec !== "object") {
      throw new Error("临时工人规格不能为空");
    }
    const orderId = requireNonEmpty(spec.orderId, "orderId");
    const prefabId = requireNonEmpty(spec.prefabId, "prefabId");
    const label = requireNonEmpty(spec.label, "label");
    const status: EphemeralWorkerStatus = (spec.status ?? "idle") as EphemeralWorkerStatus;
    if (!VALID_STATUSES.has(status) || status === "retired") {
      throw new Error(`临时工人初始状态无效：${String(status)}`);
    }

    const orderCap = spec.maxOrderWorkers ?? this.defaultMaxOrderWorkers;
    if (!Number.isSafeInteger(orderCap) || orderCap < 0) {
      throw new Error("临时工人单任务上限 maxOrderWorkers 无效");
    }
    if (this.activeCount() >= this.maxWorkers) {
      throw new Error(`临时工人池已达全局上限 ${this.maxWorkers}，请先回收已完成或闲置工人`);
    }
    if (orderCap === 0 || this.activeCount(orderId) >= orderCap) {
      throw new Error(`订单 ${orderId} 临时工人数已达上限 ${orderCap}，无法继续派生`);
    }

    const stepId = optionalText(spec.stepId, "stepId");
    const model = optionalText(spec.model, "model");
    const provider = optionalText(spec.provider, "provider");
    const ownedPaths = optionalOwnedPaths(spec.ownedPaths);
    const currentTool = optionalText(spec.currentTool, "currentTool");
    const worktreePath = optionalText(spec.worktreePath, "worktreePath");

    const explicitId = optionalText(spec.workerId, "workerId");
    let workerId: string;
    if (explicitId !== undefined) {
      if (this.workers.has(explicitId)) {
        throw new Error(`临时工人编号已存在：${explicitId}`);
      }
      workerId = explicitId;
    } else {
      const slug = orderId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 12) || "ord";
      do {
        this.seq += 1;
        workerId = `eph_${slug}_${this.seq}`;
      } while (this.workers.has(workerId));
    }

    const ts = this.now();
    const record: EphemeralWorkerRecord = {
      workerId,
      orderId,
      ...(stepId !== undefined ? { stepId } : {}),
      prefabId,
      label,
      ...(model !== undefined ? { model } : {}),
      ...(provider !== undefined ? { provider } : {}),
      ...(ownedPaths !== undefined ? { ownedPaths } : {}),
      status,
      createdAt: ts,
      updatedAt: ts,
      ...(currentTool !== undefined ? { currentTool } : {}),
      ...(worktreePath !== undefined ? { worktreePath } : {}),
      ephemeral: true,
    };
    this.workers.set(workerId, record);
    this.flushState();
    return structuredClone(record);
  }

  /**
   * Spawn or reactivate a worker bound to an explicit `(orderId, workerId)` for step re-runs (rework),
   * enforcing global + per-order caps only when allocating a brand-new active slot.
   */
  upsertForStep(spec: EphemeralWorkerSpawnSpec & { workerId: string }): EphemeralWorkerRecord {
    const existing = this.workers.get(spec.workerId);
    if (existing && existing.orderId === spec.orderId && existing.status !== "retired") {
      return this.updateStatus(existing.workerId, {
        label: spec.label,
        ...(spec.stepId !== undefined ? { stepId: spec.stepId } : {}),
        ...(spec.model !== undefined ? { model: spec.model } : {}),
        ...(spec.provider !== undefined ? { provider: spec.provider } : {}),
        ...(spec.ownedPaths !== undefined ? { ownedPaths: spec.ownedPaths } : {}),
        status: spec.status ?? "idle",
        currentTool: null,
      });
    }
    return this.spawn(spec);
  }

  /** Fetch a single worker record by ID. */
  get(workerId: string): EphemeralWorkerRecord | undefined {
    const found = this.workers.get(workerId);
    return found ? structuredClone(found) : undefined;
  }

  /** Update runtime telemetry/status of an active ephemeral worker. */
  updateStatus(workerId: string, patch: EphemeralWorkerPatch): EphemeralWorkerRecord {
    const id = requireNonEmpty(workerId, "workerId");
    const existing = this.workers.get(id);
    if (!existing) throw new Error(`找不到临时工人：${id}`);
    if (!patch || typeof patch !== "object") throw new Error("临时工人状态补丁不能为空");
    if (existing.status === "retired" && patch.status !== undefined && patch.status !== "retired") {
      throw new Error(`临时工人 ${id} 已退役，不能重新激活`);
    }
    if (patch.status !== undefined && !VALID_STATUSES.has(patch.status)) {
      throw new Error(`临时工人状态无效：${String(patch.status)}`);
    }

    if (patch.label !== undefined) existing.label = requireNonEmpty(patch.label, "label");
    if (patch.stepId === null) delete existing.stepId;
    else if (patch.stepId !== undefined) existing.stepId = requireNonEmpty(patch.stepId, "stepId");
    if (patch.model === null) delete existing.model;
    else if (patch.model !== undefined) existing.model = requireNonEmpty(patch.model, "model");
    if (patch.provider === null) delete existing.provider;
    else if (patch.provider !== undefined) existing.provider = requireNonEmpty(patch.provider, "provider");
    if (patch.ownedPaths === null) delete existing.ownedPaths;
    else if (patch.ownedPaths !== undefined) {
      const paths = optionalOwnedPaths(patch.ownedPaths);
      if (paths) existing.ownedPaths = paths;
      else delete existing.ownedPaths;
    }
    if (patch.currentTool === null) delete existing.currentTool;
    else if (patch.currentTool !== undefined) {
      existing.currentTool = requireNonEmpty(patch.currentTool, "currentTool");
    }
    if (patch.worktreePath === null) delete existing.worktreePath;
    else if (patch.worktreePath !== undefined) {
      existing.worktreePath = requireNonEmpty(patch.worktreePath, "worktreePath");
    }
    if (patch.retiredReason !== undefined) {
      existing.retiredReason = requireNonEmpty(patch.retiredReason, "retiredReason");
    }
    if (patch.status !== undefined) {
      existing.status = patch.status;
      if (patch.status === "retired") {
        delete existing.currentTool;
      }
    }
    existing.updatedAt = this.now();
    if (existing.status === "retired") this.pruneRetired();
    this.flushState();
    return structuredClone(existing);
  }

  /** Retire a single worker (idempotent if already retired). */
  retire(workerId: string, reason?: string): EphemeralWorkerRecord {
    const id = requireNonEmpty(workerId, "workerId");
    const existing = this.workers.get(id);
    if (!existing) throw new Error(`找不到临时工人：${id}`);
    if (existing.status === "retired") {
      return structuredClone(existing);
    }
    existing.status = "retired";
    delete existing.currentTool;
    const cleanReason = optionalText(reason, "reason");
    if (cleanReason !== undefined) existing.retiredReason = cleanReason;
    existing.updatedAt = this.now();
    this.pruneRetired();
    this.flushState();
    return structuredClone(existing);
  }

  /** Auto-retire all non-retired workers owned by an order when it finishes or stops. */
  gcOrder(orderId: string, reason = "order-terminal"): EphemeralWorkerRecord[] {
    if (typeof orderId !== "string" || !orderId.trim()) return [];
    const targetOrderId = orderId.trim();
    const ts = this.now();
    const cleanReason = typeof reason === "string" && reason.trim() ? reason.trim() : "order-terminal";
    const retired: EphemeralWorkerRecord[] = [];
    for (const worker of this.workers.values()) {
      if (worker.orderId !== targetOrderId || worker.status === "retired") continue;
      worker.status = "retired";
      delete worker.currentTool;
      worker.retiredReason = cleanReason;
      worker.updatedAt = ts;
      retired.push(structuredClone(worker));
    }
    if (retired.length > 0) {
      this.pruneRetired();
      this.flushState();
    }
    return retired;
  }

  /** List workers (active-only by default; optional order filter & includeRetired). */
  list(orderId?: string, options?: { includeRetired?: boolean }): EphemeralWorkerRecord[] {
    const includeRetired = options?.includeRetired === true;
    const out: EphemeralWorkerRecord[] = [];
    for (const worker of this.workers.values()) {
      if (!includeRetired && worker.status === "retired") continue;
      if (orderId !== undefined && worker.orderId !== orderId) continue;
      out.push(structuredClone(worker));
    }
    out.sort((a, b) => a.createdAt - b.createdAt || (a.workerId < b.workerId ? -1 : a.workerId > b.workerId ? 1 : 0));
    return out;
  }

  /** View-safe immutable snapshot of active (or optionally all) ephemeral workers. */
  snapshot(options?: { orderId?: string; includeRetired?: boolean }): EphemeralWorkerRecord[] {
    return this.list(options?.orderId, options);
  }

  /** Clear all runtime workers (e.g. on domain host close). */
  clear(): void {
    this.workers.clear();
    this.persistedRuns.clear();
  }

  private pruneRetired(): void {
    const retired: EphemeralWorkerRecord[] = [];
    for (const worker of this.workers.values()) {
      if (worker.status === "retired") retired.push(worker);
    }
    if (retired.length <= this.maxRetiredHistory) return;
    retired.sort((a, b) => a.updatedAt - b.updatedAt || (a.workerId < b.workerId ? -1 : 1));
    const excess = retired.length - this.maxRetiredHistory;
    for (let i = 0; i < excess; i += 1) {
      this.workers.delete(retired[i]!.workerId);
    }
  }
}
