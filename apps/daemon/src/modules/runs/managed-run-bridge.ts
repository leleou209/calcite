/**
 * @calcite/daemon · U05 runs —— 面向 U13 治理的受管运行桥接模块（零 `governance/` 反向导入！）。
 *
 * 所有守卫类型、幂等 runId、计划权限校验与预算配置均从 `@calcite/contract` 消费（AG-05）。
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  actionRunId,
  checkManagedPlan,
  lookupManagedRunRecord,
  parseManagedRunBudget,
  type ExecutorFactoryV2,
  type Governance as G,
  type ManagedGrant,
  type ManagedGuard,
  type ManagedPlanAccess,
  type ManagedRunBudgetConfig,
  type WorkspaceVcsPort,
} from "@calcite/contract";
import type { PartialExecTarget } from "@calcite/archive";
import { RunMetaStore, writeFileAtomic } from "@calcite/store";
import type { RunControllerHost } from "./run-types.ts";

export interface ManagedWorktreeLease {
  runId: string;
  orderId: string;
  stepId: string;
  attempt: number;
  worktreePath: string;
  baseHead: string;
  createdAt: number;
}

export interface ManagedWorktreeDiffSummary {
  filesChanged: string[];
  insertions: number;
  deletions: number;
  summary: string;
  hasChanges: boolean;
}

/** 面向 U05 运行层的隔离 Worktree 窄端口（结构兼容 GovernanceWorktreePool，保持 AG-05 零反向导入）。 */
export interface ManagedWorktreePoolPort {
  isEligible(workspaceDir: string): boolean;
  allocate(key: {
    runId: string;
    orderId: string;
    stepId: string;
    attempt: number;
  }): Promise<ManagedWorktreeLease | null>;
  collectDiffSummary(runId: string): Promise<ManagedWorktreeDiffSummary | null>;
  discard(runId: string): Promise<boolean>;
}

export interface ManagedWorktreeReceipt {
  worktreeRunId: string;
  worktreePath: string;
  baseHead: string;
  diffSummary?: ManagedWorktreeDiffSummary;
}

export type ManagedRunWorktreeExt = G.ManagedRun & {
  /** 显式开关隔离工作树；false / "shared" 强制走主工作区串行锁。 */
  isolatedWorktree?: boolean;
  useWorktree?: boolean;
  worktreeMode?: "isolated" | "shared" | "auto";
};

export type ManagedGrantWorktreeExt = ManagedGrant & {
  worktreePool?: ManagedWorktreePoolPort;
  isolatedWorktree?: boolean;
  useWorktree?: boolean;
  worktreeMode?: "isolated" | "shared" | "auto";
};

const attachedWorktreePools = new WeakMap<object, ManagedWorktreePoolPort>();
const managedWorktreeReceipts = new Map<string, ManagedWorktreeReceipt>();

export interface ManagedRunLiveContext {
  graphId: string;
  orderId: string;
  stepId: string;
}

const managedRunLiveContexts = new Map<string, ManagedRunLiveContext>();

export function registerManagedRunContext(runId: string, ctx: ManagedRunLiveContext): void {
  managedRunLiveContexts.set(runId, ctx);
}

export function getManagedRunContext(runId: string): ManagedRunLiveContext | undefined {
  return managedRunLiveContexts.get(runId);
}

export function unregisterManagedRunContext(runId: string): void {
  managedRunLiveContexts.delete(runId);
}

/** 将隔离 Worktree 池挂接到宿主依赖对象或锁对象（零耦合 U13）。 */
export function attachManagedWorktreePool(
  target: object,
  pool: ManagedWorktreePoolPort | undefined,
): void {
  if (pool === undefined) attachedWorktreePools.delete(target);
  else attachedWorktreePools.set(target, pool);
}

/** 读取最近落盘或内存缓存的受管运行 Worktree 回执元数据。 */
export function getManagedWorktreeReceipt(runId: string): ManagedWorktreeReceipt | undefined {
  const cached = managedWorktreeReceipts.get(runId);
  return cached ? structuredClone(cached) : undefined;
}

export function readManagedWorktreeReceipt(runDir: string): ManagedWorktreeReceipt | undefined {
  const file = join(runDir, "managed.json");
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { worktree?: ManagedWorktreeReceipt };
    return parsed?.worktree && typeof parsed.worktree.worktreePath === "string"
      ? parsed.worktree
      : undefined;
  } catch {
    return undefined;
  }
}

export function resolveManagedWorktreePool(
  host: RunControllerHost,
  managedReq: G.ManagedRun,
  grant?: ManagedGrant,
  explicitPool?: ManagedWorktreePoolPort,
): ManagedWorktreePoolPort | undefined {
  const reqExt = managedReq as ManagedRunWorktreeExt;
  const grantExt = grant as ManagedGrantWorktreeExt | undefined;
  if (
    reqExt.useWorktree === false ||
    reqExt.isolatedWorktree === false ||
    reqExt.worktreeMode === "shared" ||
    grantExt?.useWorktree === false ||
    grantExt?.isolatedWorktree === false ||
    grantExt?.worktreeMode === "shared"
  ) {
    return undefined;
  }
  const hostDepsExt = host.d as unknown as { worktreePool?: ManagedWorktreePoolPort };
  return (
    explicitPool ??
    grantExt?.worktreePool ??
    hostDepsExt.worktreePool ??
    attachedWorktreePools.get(host.d) ??
    attachedWorktreePools.get(host.d.lock)
  );
}

export function buildInitialWorktreeReceipt(lease: ManagedWorktreeLease): ManagedWorktreeReceipt {
  const receipt: ManagedWorktreeReceipt = {
    worktreeRunId: lease.runId,
    worktreePath: lease.worktreePath,
    baseHead: lease.baseHead,
  };
  managedWorktreeReceipts.set(lease.runId, receipt);
  return receipt;
}

export async function finalizeManagedWorktreeReceipt(
  pool: ManagedWorktreePoolPort,
  lease: ManagedWorktreeLease,
  runDir: string,
): Promise<ManagedWorktreeReceipt> {
  let diffSummary: ManagedWorktreeDiffSummary | undefined;
  try {
    diffSummary = (await pool.collectDiffSummary(lease.runId)) ?? undefined;
  } catch {
    diffSummary = undefined;
  }
  const receipt: ManagedWorktreeReceipt = {
    worktreeRunId: lease.runId,
    worktreePath: lease.worktreePath,
    baseHead: lease.baseHead,
    ...(diffSummary !== undefined ? { diffSummary } : {}),
  };
  managedWorktreeReceipts.set(lease.runId, receipt);
  try {
    const file = join(runDir, "managed.json");
    if (existsSync(file)) {
      const prior = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      writeFileAtomic(file, JSON.stringify({ ...prior, worktree: receipt }));
    }
  } catch {
    /* 回执更新失败不掩盖运行终态 */
  }
  return receipt;
}

/** 将执行器工厂的 workspaceDir 与单次 execute 的 cwd 绑定到隔离 worktree 路径（透传 withRunBudget）。 */
export function wrapExecutorsForWorktree(
  base: ExecutorFactoryV2,
  worktreePath: string,
): ExecutorFactoryV2 {
  const wrapper: ExecutorFactoryV2 & {
    withRunBudget?: (budget: unknown) => ExecutorFactoryV2;
  } = {
    create: async (node, ctx) => {
      const inner = await base.create(node, { ...ctx, workspaceDir: worktreePath });
      return {
        nodeUid: inner.nodeUid,
        execute: (req) => inner.execute({ ...req, cwd: worktreePath }),
        refresh: () => inner.refresh(),
        reset: () => inner.reset(),
        dispose: () => inner.dispose(),
      };
    },
  };
  const attach = (base as ExecutorFactoryV2 & {
    withRunBudget?: (budget: unknown) => ExecutorFactoryV2;
  }).withRunBudget;
  if (typeof attach === "function") {
    wrapper.withRunBudget = (budget) =>
      wrapExecutorsForWorktree(attach.call(base, budget), worktreePath);
  }
  return wrapper;
}

/** 将运行期快照重定向至隔离 worktree，避免并发步骤互相污染主工作区前后快照。 */
export function wrapVcsForWorktree(
  base: WorkspaceVcsPort,
  mainWorkspaceDir: string,
  worktreePath: string,
): WorkspaceVcsPort {
  const normalizedMain = resolve(mainWorkspaceDir);
  const remap = (dir: string): string => (resolve(dir) === normalizedMain ? worktreePath : dir);
  return {
    kind: base.kind,
    supportsParallelWriteIsolation: base.supportsParallelWriteIsolation,
    isGitRepo: (dir) => base.isGitRepo(dir),
    captureSnapshot: (dir, meta) => base.captureSnapshot(remap(dir), meta),
    restoreSnapshot: (dir, snapRef, opts) => base.restoreSnapshot(remap(dir), snapRef, opts),
    diffSnapshots: (dir, snapA, snapB, opts) => base.diffSnapshots(dir, snapA, snapB, opts),
    pruneSnapshots: (dir, keep) => base.pruneSnapshots(dir, keep),
    acquireWorktree: (dir, req) => base.acquireWorktree(dir, req),
    mergeWorktree: (dir, handle) => base.mergeWorktree(dir, handle),
    releaseWorktree: (dir, handle) => base.releaseWorktree(dir, handle),
  };
}

export {
  actionRunId,
  checkManagedPlan,
  type ManagedGrant,
  type ManagedGuard,
  type ManagedPlanAccess,
  type ManagedRunBudgetConfig,
};

/**
 * 解析当前进程环境下的受管运行预算配置（零导入 `./governance/run-budget.ts`）。
 */
export function resolveManagedRunBudget(
  env: Record<string, string | undefined> = process.env,
): ManagedRunBudgetConfig {
  return parseManagedRunBudget(env);
}

/**
 * 查询某治理动作在磁盘/活跃表上的受管运行状态（基于 `@calcite/contract` 纯校验内核）。
 */
export function lookupRun(
  dir: string,
  domain: G.Domain,
  actionId: string,
  active: boolean,
  request?: G.ManagedRun,
): G.RunLookup {
  return lookupManagedRunRecord(
    dir,
    domain,
    actionId,
    active,
    {
      exists: existsSync,
      readText: (p) => readFileSync(p, "utf8"),
      readMeta: (d) => new RunMetaStore(d).readMeta(),
      joinPath: (...segments) => join(...segments),
    },
    request,
  );
}

export function managedExecTarget(target: PartialExecTarget): PartialExecTarget {
  return target.mode === "run_single_node" ? { ...target, rollbackWorkspace: false } : target;
}

/**
 * G24：观测指定治理域的只读并发容量与可写占用状态（供调度层避免无意义排队）。
 */
export function managedReadCapacity(
  host: RunControllerHost,
  graphId: string,
  branchId: string,
  parallelism: number,
) {
  const key = `${graphId}:${branchId}`;
  const slot = host.managedReadSlots.get(key);
  const write = host.managedWriteSlots.get(key);
  const active = slot?.active ?? 0;
  const queued = slot?.waiters.length ?? 0;
  const writeActive = write?.active ?? 0;
  const writeQueued = write?.queued ?? 0;
  const limit = parallelism > 1 ? parallelism : resolveManagedRunBudget(process.env).maxParallel;
  const writeBlocked = writeActive > 0 || writeQueued > 0 || host.d.lock.blocksNewReader();
  return {
    limit,
    active,
    queued,
    available: writeBlocked ? 0 : Math.max(0, limit - active),
    writableActive: writeActive,
    writableQueued: writeQueued,
    writeBlocked,
  };
}

export async function acquireManagedWriteLock(
  host: RunControllerHost,
  key: string,
  opts: { usesWorktree?: boolean } = {},
): Promise<() => void> {
  if (opts.usesWorktree === true) {
    // 独立隔离 Worktree：走并发非阻塞写锁，不阻断其他 worktree 写者与只读运行。
    return host.d.lock.acquire(key, { mode: "write", queue: true, usesWorktree: true });
  }
  let state = host.managedWriteSlots.get(key);
  if (!state) {
    state = { active: 0, queued: 0 };
    host.managedWriteSlots.set(key, state);
  }
  state.queued++;
  let release: () => void;
  try {
    release = await host.d.lock.acquire(key, { mode: "write", queue: true });
  } catch (err) {
    state.queued--;
    if (state.active === 0 && state.queued === 0) host.managedWriteSlots.delete(key);
    throw err;
  }
  state.queued--;
  state.active++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    state!.active--;
    if (state!.active === 0 && state!.queued === 0) host.managedWriteSlots.delete(key);
    release();
  };
}

export async function acquireManagedReadSlot(
  host: RunControllerHost,
  key: string,
  limit: number,
): Promise<() => void> {
  let slot = host.managedReadSlots.get(key);
  if (!slot) {
    slot = { active: 0, waiters: [] };
    host.managedReadSlots.set(key, slot);
  }
  const cap = Number.isInteger(limit) && limit > 0 ? limit : 1;
  while (slot.active >= cap) {
    await new Promise<void>((resolve) => slot!.waiters.push(resolve));
  }
  slot.active++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    slot!.active--;
    const next = slot!.waiters.shift();
    if (next) next();
    else if (slot!.active === 0) host.managedReadSlots.delete(key);
  };
}
