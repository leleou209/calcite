/**
 * 组织停滞（org-stall）判定夹具：自包含替代原本地 gitignored 外部 harness 辅助模块，
 * 用于回归验证“弱假活动（running 无 execution / 仅残留预留）超过 orgStallMs 必须判停滞，
 * 而真实绑定运行中 run 的活动不得误判停滞”。
 */

export interface StallViewStep {
  id?: string;
  status?: string;
  execution?: { kind?: string; runId?: string; orderId?: string };
}

export interface StallViewOrder {
  id: string;
  parent?: { orderId?: string; stepId?: string };
  status?: string;
  attempt?: number;
  activeReportId?: string | null;
  hold?: unknown;
  revision?: number;
}

export interface StallViewBalance {
  orderId: string;
  authorized?: number;
  spent?: number;
  reserved?: number;
  available?: number;
}

export interface StallViewSnapshot {
  orders?: StallViewOrder[];
  stepsByOrder?: Record<string, StallViewStep[]>;
  members?: unknown[];
  pending?: unknown[];
  requests?: unknown[];
  orderBalances?: StallViewBalance[];
  graphRevision?: number;
}

export interface StallRunSummary {
  runId: string;
  status: string;
  endedAt?: number;
  createdAt?: number;
}

export interface ActiveRunDetail {
  active: boolean;
  strong: boolean;
  weak: boolean;
}

const LIVE_RUN_STATUSES = new Set(["running", "paused", "waiting"]);

export function activeRunDetail(view: StallViewSnapshot | null | undefined, runs: readonly StallRunSummary[] = []): ActiveRunDetail {
  const liveRunIds = new Set(
    runs
      .filter((r) => r && typeof r.runId === "string" && LIVE_RUN_STATUSES.has(String(r.status)))
      .map((r) => r.runId),
  );

  let strong = false;
  let weak = false;

  const stepsByOrder = view?.stepsByOrder ?? {};
  for (const steps of Object.values(stepsByOrder)) {
    if (!Array.isArray(steps)) continue;
    for (const step of steps) {
      if (step?.status !== "running") continue;
      if (step.execution?.kind === "run" && typeof step.execution.runId === "string" && liveRunIds.has(step.execution.runId)) {
        strong = true;
      } else {
        weak = true;
      }
    }
  }

  if (!strong) {
    const balances = view?.orderBalances ?? [];
    for (const bal of balances) {
      if (typeof bal?.reserved === "number" && bal.reserved > 0) {
        weak = true;
        break;
      }
    }
  }

  return {
    active: strong || weak,
    strong,
    weak: !strong && weak,
  };
}

export function activeRun(view: StallViewSnapshot | null | undefined, runs: readonly StallRunSummary[] = []): boolean {
  return activeRunDetail(view, runs).active;
}

export interface JudgeOptions {
  orgStallMs?: number;
  startedAt?: number;
}

export interface JudgeEvalResult {
  stop: boolean;
  reason: string | null;
  orgStalled: boolean;
  activeRun: boolean;
  weakActive: boolean;
}

export class Judge {
  private readonly orgStallMs: number;
  private lastProgressAt: number;
  private lastDigest: string | null = null;
  private lastDetail: ActiveRunDetail = { active: false, strong: false, weak: false };

  constructor(options: JudgeOptions = {}) {
    this.orgStallMs = options.orgStallMs ?? 1_800_000;
    this.lastProgressAt = options.startedAt ?? 0;
  }

  observe(input: { view?: StallViewSnapshot; runs?: StallRunSummary[]; now?: number }): ActiveRunDetail {
    const now = typeof input.now === "number" ? input.now : Date.now();
    const view = input.view;
    const runs = input.runs ?? [];
    const detail = activeRunDetail(view, runs);
    this.lastDetail = detail;

    const digest = JSON.stringify({
      orders: (view?.orders ?? []).map((o) => [o.id, o.status, o.revision, o.activeReportId, o.attempt]),
      pending: view?.pending ?? [],
      requests: view?.requests ?? [],
      graphRevision: view?.graphRevision ?? 0,
      liveRuns: runs.filter((r) => LIVE_RUN_STATUSES.has(String(r.status))).map((r) => r.runId).sort(),
    });

    if (detail.strong || this.lastDigest === null || digest !== this.lastDigest) {
      this.lastDigest = digest;
      this.lastProgressAt = now;
    }

    return detail;
  }

  evaluate(now: number = Date.now()): JudgeEvalResult {
    if (this.lastDetail.strong) {
      return {
        stop: false,
        reason: null,
        orgStalled: false,
        activeRun: true,
        weakActive: false,
      };
    }

    const elapsed = Math.max(0, now - this.lastProgressAt);
    if (elapsed > this.orgStallMs) {
      return {
        stop: true,
        reason: "org-stall",
        orgStalled: true,
        activeRun: false,
        weakActive: this.lastDetail.weak,
      };
    }

    return {
      stop: false,
      reason: null,
      orgStalled: false,
      activeRun: this.lastDetail.active,
      weakActive: this.lastDetail.weak,
    };
  }
}
