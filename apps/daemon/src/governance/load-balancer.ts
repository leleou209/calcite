/**
 * Scenario 3 · Supervised Diffusion Load Balancer & Adaptive Concurrency Controller.
 *
 * Provides:
 * - `parsePoolRef` / `isPoolStepAssignee` / `poolPrefabFromAssignee`: pool-addressed step helpers (`pool:<prefabId>` / `pool:any`).
 * - `selectWorkerForStep`: deterministic scoring across static workers + ephemeral burst spillover
 *   using `(inFlightCount, prefabMatch, providerAvailabilityHealth, recentErrorRate)`.
 * - `AdaptiveConcurrencyController`: dynamic concurrency scaling `[1..configuredMax]` with
 *   backpressure on provider cooldown / 429 / elevated error rate (replaces hardcoded cap of 4).
 */
import type {
  CommanderDiffusionPolicy,
  Governance as G,
  GraphTopologyDef,
} from "@calcite/contract";
import type { ProviderAvailabilityService } from "@calcite/node-agent";
import type { PrefabRegistry } from "@calcite/prefab";

export type WorkerProviderHealth = "healthy" | "degraded" | "cooldown";

export interface PoolTargetRef {
  prefabId: string | "any";
}

/** Route B Stage 1+: shorthand aliases accepted after `pool:` (e.g. `pool:codex`, `pool:claude`, `pool:pi`). */
export const POOL_PREFAB_ALIASES: Readonly<Record<string, string>> = {
  codex: "builtin:agent-codex",
  "agent-codex": "builtin:agent-codex",
  "codex-agent": "builtin:agent-codex",
  claude: "builtin:agent-claude",
  "agent-claude": "builtin:agent-claude",
  "claude-agent": "builtin:agent-claude",
  "claude-code": "builtin:agent-claude",
  pi: "builtin:agent-pi",
  "agent-pi": "builtin:agent-pi",
  "pi-agent": "builtin:agent-pi",
  "pi-cli": "builtin:agent-pi",
};

export function normalizePoolPrefabAlias(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  if (trimmed === "any" || trimmed === "*") return "any";
  return POOL_PREFAB_ALIASES[trimmed.toLowerCase()] ?? trimmed;
}

export function parsePoolRef(ref: string | undefined): PoolTargetRef | undefined {
  if (typeof ref !== "string") return undefined;
  const trimmed = ref.trim();
  if (!trimmed.startsWith("pool:")) return undefined;
  const suffix = trimmed.slice("pool:".length).trim();
  if (!suffix) return undefined;
  const normalized = normalizePoolPrefabAlias(suffix);
  return { prefabId: normalized === "any" ? "any" : normalized };
}

export function isPoolStepAssignee(
  assignee: G.Step["assignee"],
): assignee is G.NodeKey & { kind: "worker"; incarnation: `pool:${string}` } {
  return (
    assignee.kind === "worker" &&
    typeof assignee.incarnation === "string" &&
    assignee.incarnation.startsWith("pool:")
  );
}

export function poolPrefabFromAssignee(assignee: G.Step["assignee"]): string | undefined {
  if (!isPoolStepAssignee(assignee)) return undefined;
  const suffix = assignee.incarnation.slice("pool:".length).trim();
  if (!suffix) return undefined;
  return normalizePoolPrefabAlias(suffix);
}

export interface WorkerCandidate {
  memberRef: string;
  nodeUid: string;
  prefabId?: string;
  providerId?: string;
  modelId?: string;
  /** Number of currently running steps assigned to this worker. */
  inFlightCount: number;
  /** Recent error rate in [0, 1] computed from archived slot entries. */
  recentErrorRate?: number;
  /** Live provider health from ProviderAvailabilityService. */
  providerHealth?: WorkerProviderHealth;
}

export interface WorkerSelectionInput {
  candidates: readonly WorkerCandidate[];
  /** Target prefabId or `"any"` (undefined also matches any worker). */
  requiredPrefabId?: string;
  /** Diffusion routing strategy (default `"least_loaded"`). */
  strategy?: CommanderDiffusionPolicy["strategy"];
  /** Whether spillover to `EphemeralWorkerPool` is permitted when static workers are saturated. */
  allowEphemeralBurst?: boolean;
  /** Per-worker in-flight count threshold considered saturated (default 1). */
  saturationThreshold?: number;
  /** Current round-robin cursor (used by `"round_robin"`). */
  roundRobinCursor?: number;
  /** Resolved prefabId to spawn if bursting into `EphemeralWorkerPool`. */
  burstPrefabId?: string;
}

export type WorkerSelectionDecision =
  | {
      kind: "static";
      worker: WorkerCandidate;
      score: number;
      nextCursor: number;
      reason: string;
    }
  | {
      kind: "ephemeral_burst";
      prefabId: string;
      nextCursor: number;
      reason: string;
    }
  | {
      kind: "none";
      nextCursor: number;
      reason: string;
    };

function prefabMatchScore(candidatePrefab: string | undefined, requiredPrefab: string | undefined): number {
  if (!requiredPrefab || requiredPrefab === "any") return 1.0;
  if (!candidatePrefab) return 0;
  if (candidatePrefab === requiredPrefab) return 1.0;
  // Support short suffix match (e.g. "engineer" matches "builtin:engineer").
  if (!requiredPrefab.includes(":") && candidatePrefab.endsWith(`:${requiredPrefab}`)) return 0.9;
  return 0;
}

function scoreCandidate(candidate: WorkerCandidate, matchScore: number): number {
  const inFlight = Math.max(0, candidate.inFlightCount);
  const errorRate = Math.max(0, Math.min(1, candidate.recentErrorRate ?? 0));
  const healthPenalty =
    candidate.providerHealth === "cooldown"
      ? 1000
      : candidate.providerHealth === "degraded"
        ? 25
        : 0;
  const loadPenalty = inFlight * 10;
  const errorPenalty = errorRate * 40;
  const prefabPenalty = (1 - matchScore) * 15;
  return loadPenalty + prefabPenalty + healthPenalty + errorPenalty;
}

/**
 * Score candidate static workers and optional ephemeral burst spillover.
 * Lower score = better candidate.
 */
export function selectWorkerForStep(input: WorkerSelectionInput): WorkerSelectionDecision {
  const strategy = input.strategy ?? "least_loaded";
  const threshold = Math.max(1, Math.floor(input.saturationThreshold ?? 1));
  const cursor = Math.max(0, Math.floor(input.roundRobinCursor ?? 0));
  const required = normalizePoolPrefabAlias(input.requiredPrefabId ?? "") || "any";
  const allowBurst = input.allowEphemeralBurst === true;
  const burstPrefab =
    (input.burstPrefabId?.trim() ? normalizePoolPrefabAlias(input.burstPrefabId) : undefined) ||
    (required !== "any" ? required : undefined);

  const matched = input.candidates
    .map((worker) => {
      const match = prefabMatchScore(worker.prefabId, required);
      return { worker, match, score: scoreCandidate(worker, match) };
    })
    .filter((entry) => entry.match > 0);

  const healthyAvailable = matched.filter(
    (entry) => entry.worker.providerHealth !== "cooldown" && entry.worker.inFlightCount < threshold,
  );

  // Strategy: ephemeral_burst — prefer bursting when no idle healthy static worker is free (or when burst requested with zero idle workers).
  if (strategy === "ephemeral_burst") {
    if (healthyAvailable.length > 0) {
      healthyAvailable.sort(
        (a, b) =>
          a.score - b.score ||
          a.worker.inFlightCount - b.worker.inFlightCount ||
          a.worker.nodeUid.localeCompare(b.worker.nodeUid),
      );
      const best = healthyAvailable[0]!;
      return {
        kind: "static",
        worker: best.worker,
        score: best.score,
        nextCursor: cursor + 1,
        reason: `ephemeral_burst selected idle static worker ${best.worker.nodeUid} (score=${best.score.toFixed(1)})`,
      };
    }
    if (allowBurst && burstPrefab) {
      return {
        kind: "ephemeral_burst",
        prefabId: burstPrefab,
        nextCursor: cursor + 1,
        reason: matched.length === 0
          ? `ephemeral_burst spawning ${burstPrefab} (no static workers match ${required})`
          : `ephemeral_burst spawning ${burstPrefab} (all ${matched.length} static workers saturated or in cooldown)`,
      };
    }
    // Fall back to least-loaded static if burst disabled.
    if (matched.length > 0) {
      matched.sort((a, b) => a.score - b.score || a.worker.nodeUid.localeCompare(b.worker.nodeUid));
      const best = matched[0]!;
      return {
        kind: "static",
        worker: best.worker,
        score: best.score,
        nextCursor: cursor + 1,
        reason: `ephemeral_burst fallback to static worker ${best.worker.nodeUid} (burst unavailable)`,
      };
    }
    return {
      kind: "none",
      nextCursor: cursor,
      reason: `No static worker matches pool '${required}' and ephemeral burst is unavailable`,
    };
  }

  // Strategy: round_robin — cycle evenly across healthy available static workers; spillover if saturated.
  if (strategy === "round_robin") {
    if (healthyAvailable.length > 0) {
      const ordered = [...healthyAvailable].sort((a, b) => a.worker.nodeUid.localeCompare(b.worker.nodeUid));
      const chosen = ordered[cursor % ordered.length]!;
      return {
        kind: "static",
        worker: chosen.worker,
        score: chosen.score,
        nextCursor: (cursor + 1) % Math.max(1, ordered.length),
        reason: `round_robin selected ${chosen.worker.nodeUid} (slot ${cursor % ordered.length}/${ordered.length})`,
      };
    }
    if (allowBurst && burstPrefab) {
      return {
        kind: "ephemeral_burst",
        prefabId: burstPrefab,
        nextCursor: cursor + 1,
        reason: `round_robin spillover to ephemeral ${burstPrefab} (no healthy idle static worker)`,
      };
    }
    const nonCooldown = matched
      .filter((entry) => entry.worker.providerHealth !== "cooldown")
      .sort((a, b) => a.worker.nodeUid.localeCompare(b.worker.nodeUid));
    const pool = nonCooldown.length > 0
      ? nonCooldown
      : [...matched].sort((a, b) => a.worker.nodeUid.localeCompare(b.worker.nodeUid));
    if (pool.length > 0) {
      const chosen = pool[cursor % pool.length]!;
      return {
        kind: "static",
        worker: chosen.worker,
        score: chosen.score,
        nextCursor: (cursor + 1) % pool.length,
        reason: `round_robin selected busy static worker ${chosen.worker.nodeUid}`,
      };
    }
    return {
      kind: "none",
      nextCursor: cursor,
      reason: `No static worker matches pool '${required}' and ephemeral burst is unavailable`,
    };
  }

  // Default strategy: least_loaded
  if (healthyAvailable.length > 0) {
    healthyAvailable.sort(
      (a, b) =>
        a.score - b.score ||
        a.worker.inFlightCount - b.worker.inFlightCount ||
        a.worker.nodeUid.localeCompare(b.worker.nodeUid),
    );
    const best = healthyAvailable[0]!;
    return {
      kind: "static",
      worker: best.worker,
      score: best.score,
      nextCursor: cursor + 1,
      reason: `least_loaded selected ${best.worker.nodeUid} (inFlight=${best.worker.inFlightCount}, score=${best.score.toFixed(1)})`,
    };
  }

  if (allowBurst && burstPrefab) {
    return {
      kind: "ephemeral_burst",
      prefabId: burstPrefab,
      nextCursor: cursor + 1,
      reason: matched.length === 0
        ? `least_loaded spillover to ephemeral ${burstPrefab} (no static worker matches ${required})`
        : `least_loaded spillover to ephemeral ${burstPrefab} (all ${matched.length} static workers saturated/cooldown)`,
    };
  }

  if (matched.length > 0) {
    matched.sort(
      (a, b) =>
        a.score - b.score ||
        a.worker.inFlightCount - b.worker.inFlightCount ||
        a.worker.nodeUid.localeCompare(b.worker.nodeUid),
    );
    const best = matched[0]!;
    return {
      kind: "static",
      worker: best.worker,
      score: best.score,
      nextCursor: cursor + 1,
      reason: `least_loaded selected saturated static worker ${best.worker.nodeUid} (score=${best.score.toFixed(1)})`,
    };
  }

  return {
    kind: "none",
    nextCursor: cursor,
    reason: `No static worker matches pool '${required}' and ephemeral burst is unavailable`,
  };
}

/** Query ProviderAvailabilityService for live cooldown status of a provider. */
export function providerHealthFromAvailability(
  availability: Pick<ProviderAvailabilityService, "listStates"> | undefined,
  providerId: string | undefined,
  nowMs = Date.now(),
): WorkerProviderHealth {
  if (!availability || !providerId?.trim()) return "healthy";
  const target = providerId.trim().toLowerCase();
  try {
    const states = availability.listStates();
    for (const state of states) {
      if (state.providerId.trim().toLowerCase() !== target) continue;
      if (state.resetAtMs === undefined || state.resetAtMs > nowMs) {
        return "cooldown";
      }
    }
  } catch {
    /* ignore availability lookup errors */
  }
  return "healthy";
}

/** Resolve CommanderDiffusionPolicy from the commander node's effective config (overrides + prefab defaults). */
export function resolveCommanderDiffusionPolicy(
  topology: GraphTopologyDef | undefined,
  prefabs: Pick<PrefabRegistry, "resolveInstance"> | undefined,
  actor: G.Endpoint,
): CommanderDiffusionPolicy | undefined {
  if (!topology || actor.kind !== "commander") return undefined;
  const node = topology.nodes[actor.nodeUid];
  if (!node) return undefined;
  if (prefabs) {
    try {
      const resolved = prefabs.resolveInstance(node);
      if (resolved?.commander?.diffusionPolicy) return resolved.commander.diffusionPolicy;
    } catch {
      /* fallback to raw overrides */
    }
  }
  return node.overrides?.commander?.diffusionPolicy;
}

export interface AdaptiveConcurrencyOptions {
  /** Safety hard ceiling (default 16; no legacy cap of 4). */
  hardMax?: number;
  /** Minimum concurrency floor (default 1). */
  minConcurrency?: number;
  /** Consecutive healthy completions required to recover +1 concurrency slot (default 3). */
  recoveryStreak?: number;
  /** Sliding-window error rate threshold triggering backpressure reduction (default 0.35). */
  errorRateThreshold?: number;
  /** Number of recent turn outcomes retained in sliding window (default 10). */
  windowSize?: number;
  /** Backoff hold window after a 429 / rate-limit event (default 15_000 ms). */
  rateLimitBackoffMs?: number;
  now?: () => number;
}

export interface AdaptiveConcurrencyComputeInput {
  /** Requested max concurrency (from order limits.parallelism and/or diffusionPolicy.maxConcurrency). */
  configuredMax: number;
  /** Whether adaptive backpressure is enabled (defaults to true). */
  backpressureEnabled?: boolean;
  /** Active credential-scoped quota blocks in this domain. */
  activeCooldownScopes?: number;
  /** Optional shared ProviderAvailabilityService for live cooldown inspection. */
  availability?: Pick<ProviderAvailabilityService, "listStates">;
}

export class AdaptiveConcurrencyController {
  private readonly hardMax: number;
  private readonly minConcurrency: number;
  private readonly recoveryStreak: number;
  private readonly errorRateThreshold: number;
  private readonly windowSize: number;
  private readonly rateLimitBackoffMs: number;
  private readonly now: () => number;

  private throttledCap: number | null = null;
  private lastConfiguredMax = 1;
  private consecutiveHealthy = 0;
  private rateLimitedUntilMs = 0;
  private readonly outcomes: Array<"ok" | "error" | "rate_limit"> = [];

  constructor(opts: AdaptiveConcurrencyOptions = {}) {
    this.hardMax = Math.max(1, Math.floor(opts.hardMax ?? 16));
    this.minConcurrency = Math.max(1, Math.floor(opts.minConcurrency ?? 1));
    this.recoveryStreak = Math.max(1, Math.floor(opts.recoveryStreak ?? 3));
    this.errorRateThreshold = Math.max(0.05, Math.min(1, opts.errorRateThreshold ?? 0.35));
    this.windowSize = Math.max(3, Math.floor(opts.windowSize ?? 10));
    this.rateLimitBackoffMs = Math.max(500, Math.floor(opts.rateLimitBackoffMs ?? 15_000));
    this.now = opts.now ?? Date.now;
  }

  private hasActiveAvailabilityCooldown(
    availability: Pick<ProviderAvailabilityService, "listStates"> | undefined,
    nowMs: number,
  ): boolean {
    if (!availability) return false;
    try {
      return availability.listStates().some((s) => s.resetAtMs === undefined || s.resetAtMs > nowMs);
    } catch {
      return false;
    }
  }

  recentErrorRate(): number {
    if (this.outcomes.length === 0) return 0;
    const failures = this.outcomes.filter((o) => o !== "ok").length;
    return failures / this.outcomes.length;
  }

  recordOutcome(outcome: "ok" | "error" | "rate_limit"): void {
    const nowMs = this.now();
    this.outcomes.push(outcome);
    if (this.outcomes.length > this.windowSize) {
      this.outcomes.splice(0, this.outcomes.length - this.windowSize);
    }
    const baseline = this.throttledCap ?? this.lastConfiguredMax;
    if (outcome === "rate_limit") {
      this.consecutiveHealthy = 0;
      const inWindow = nowMs < this.rateLimitedUntilMs;
      this.rateLimitedUntilMs = nowMs + this.rateLimitBackoffMs;
      this.throttledCap = inWindow
        ? this.minConcurrency
        : Math.max(this.minConcurrency, Math.floor(baseline / 2));
      return;
    }
    if (outcome === "error") {
      this.consecutiveHealthy = 0;
      if (this.outcomes.length >= 3 && this.recentErrorRate() >= this.errorRateThreshold) {
        this.throttledCap = Math.max(this.minConcurrency, Math.floor(baseline / 2));
      }
      return;
    }
    // outcome === "ok"
    if (nowMs < this.rateLimitedUntilMs) return;
    if (this.throttledCap !== null) {
      this.consecutiveHealthy += 1;
      if (this.consecutiveHealthy >= this.recoveryStreak) {
        this.consecutiveHealthy = 0;
        const nextCap = this.throttledCap + 1;
        this.throttledCap = nextCap >= this.lastConfiguredMax ? null : nextCap;
      }
    }
  }

  computeLimit(input: AdaptiveConcurrencyComputeInput): number {
    const safeConfigured = Number.isFinite(input.configuredMax) ? Math.floor(input.configuredMax) : 1;
    const clampedMax = Math.max(this.minConcurrency, Math.min(safeConfigured, this.hardMax));
    this.lastConfiguredMax = clampedMax;
    if (input.backpressureEnabled === false) {
      return clampedMax;
    }
    const nowMs = this.now();
    const cooldownActive =
      (input.activeCooldownScopes ?? 0) > 0 ||
      this.hasActiveAvailabilityCooldown(input.availability, nowMs);

    if (cooldownActive) {
      const current = this.throttledCap ?? clampedMax;
      this.throttledCap = Math.max(this.minConcurrency, Math.floor(current / 2));
      this.consecutiveHealthy = 0;
      return Math.max(this.minConcurrency, Math.min(clampedMax, this.throttledCap));
    }

    if (this.throttledCap !== null) {
      if (this.throttledCap >= clampedMax) {
        this.throttledCap = null;
        return clampedMax;
      }
      return Math.max(this.minConcurrency, Math.min(clampedMax, this.throttledCap));
    }
    return clampedMax;
  }

  snapshot(): {
    currentCap: number;
    throttled: boolean;
    consecutiveHealthy: number;
    recentErrorRate: number;
    rateLimitedUntilMs: number;
  } {
    return {
      currentCap: this.throttledCap ?? this.lastConfiguredMax,
      throttled: this.throttledCap !== null,
      consecutiveHealthy: this.consecutiveHealthy,
      recentErrorRate: this.recentErrorRate(),
      rateLimitedUntilMs: this.rateLimitedUntilMs,
    };
  }

  reset(): void {
    this.throttledCap = null;
    this.consecutiveHealthy = 0;
    this.rateLimitedUntilMs = 0;
    this.outcomes.length = 0;
  }
}
