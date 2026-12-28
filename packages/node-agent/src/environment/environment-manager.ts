/**
 * @calcite/node-agent/environment —— 统一执行环境管理器（ExecutionEnvironmentManager）。
 *
 * 核心机制：
 * 1. 分级 Provider 注册与按需派生（host / browser / application / hidden-desktop / container / vm / remote）；
 * 2. 按 `inputLockKey` 公平排队租约调度：
 *    - 共享宿主机鼠标（"host:win32-input"）→ 严格串行互斥；
 *    - 独立 BrowserContext / Container / VM / App-RPC（"env:<id>"）→ 100% 并发执行；
 * 3. 单写多读监督观测权限（`authorizedObservers`）：监督 Agent 无需抢锁即可只读查看实时画面与操作历史；
 * 4. 并发实例硬预算保护（读取 `maxConcurrentInstances`，防止扩散失控）；
 * 5. 全局急停一键熔断所有环境并拒绝排队写动作。
 */
import type {
  CreateEnvironmentRequest,
  DesktopEnvironmentAction,
  EnvironmentExecuteResult,
  EnvironmentLease,
  EnvironmentObserveResult,
  EnvironmentProvider,
  EnvironmentSnapshotSummary,
  ExecutionEnvironment,
  ExecutionEnvironmentKind,
  VisualHistoryEntry,
} from "@calcite/contract";

export interface ExecutionEnvironmentManagerOptions {
  /** 允许同时运行的最大隔离环境实例数（默认 4，可动态读取设置同步）。 */
  getMaxConcurrentInstances?: () => number;
  /** 写租约默认 TTL（毫秒，默认 30_000）。 */
  defaultLeaseTtlMs?: number;
  /** 变更事件回调（供 Daemon SSE 推送到运行室监视中心）。 */
  onEnvironmentChanged?: (summary: EnvironmentSnapshotSummary) => void;
}

interface PendingWaiter {
  envId: string;
  inputLockKey: string;
  holderAgentId: string;
  ttlMs?: number;
  resolve: (lease: EnvironmentLease) => void;
  reject: (err: Error) => void;
}

export class ExecutionEnvironmentManager {
  private static readonly MAX_LEASE_TTL_MS = 24 * 60 * 60_000; // 24h，远低于 32 位 setTimeout 上限 2_147_483_647
  private readonly providers = new Map<ExecutionEnvironmentKind, EnvironmentProvider>();
  private readonly envs = new Map<string, ExecutionEnvironment>();
  private readonly activeLeasesByKey = new Map<string, EnvironmentLease>();
  private readonly leaseTimersByKey = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly waitQueuesByKey = new Map<string, PendingWaiter[]>();
  private readonly takeoverEnvs = new Set<string>();
  private readonly takeoverEpochByEnv = new Map<string, number>();
  private readonly opts: ExecutionEnvironmentManagerOptions;
  private emergencyStopped = false;
  private emergencyReason?: string;
  private leaseSeq = 0;
  private pendingDynamicCreates = 0;

  constructor(opts: ExecutionEnvironmentManagerOptions = {}) {
    this.opts = opts;
  }

  registerProvider(provider: EnvironmentProvider): void {
    this.providers.set(provider.kind, provider);
  }

  getRegisteredKinds(): ExecutionEnvironmentKind[] {
    return [...this.providers.keys()];
  }

  private getMaxInstances(): number {
    const raw = this.opts.getMaxConcurrentInstances?.() ?? 4;
    return Math.max(1, Math.min(16, Math.round(raw)));
  }

  async create(req: CreateEnvironmentRequest): Promise<ExecutionEnvironment> {
    if (this.emergencyStopped) {
      throw new Error(`Cannot create environment while emergency stop is active (${this.emergencyReason ?? "manual"}).`);
    }
    const provider = this.providers.get(req.kind);
    if (!provider) {
      throw new Error(`No EnvironmentProvider registered for kind "${req.kind}".`);
    }

    // 预算保护：宿主机默认常驻实例不重复占用多实例派生配额，其余动态实例（含在途创建）严格受上限控制
    const isDynamic = req.id !== "host-default";
    const activeDynamicCount = [...this.envs.values()].filter(
      (e) => e.descriptor.status !== "disposed" && e.descriptor.id !== "host-default",
    ).length;
    const totalDynamicCount = activeDynamicCount + this.pendingDynamicCreates;
    const maxAllowed = this.getMaxInstances();
    if (isDynamic && totalDynamicCount >= maxAllowed) {
      throw new Error(
        `Environment concurrency budget exceeded (${totalDynamicCount}/${maxAllowed}). Dispose an idle environment or raise maxConcurrentInstances in Settings -> Built-in Components.`,
      );
    }

    if (isDynamic) this.pendingDynamicCreates += 1;
    let env: ExecutionEnvironment;
    try {
      env = await provider.create(req);
    } finally {
      if (isDynamic) this.pendingDynamicCreates = Math.max(0, this.pendingDynamicCreates - 1);
    }

    if (this.emergencyStopped) {
      await env.dispose().catch(() => undefined);
      throw new Error(`Cannot create environment while emergency stop is active (${this.emergencyReason ?? "manual"}).`);
    }

    this.envs.set(env.descriptor.id, env);
    this.emitChange(env.descriptor.id);
    return env;
  }

  get(envId: string): ExecutionEnvironment | undefined {
    return this.envs.get(envId);
  }

  list(): EnvironmentSnapshotSummary[] {
    const out: EnvironmentSnapshotSummary[] = [];
    for (const env of this.envs.values()) {
      if (env.descriptor.status === "disposed") continue;
      out.push(this.summarize(env));
    }
    return out;
  }

  summarize(env: ExecutionEnvironment): EnvironmentSnapshotSummary {
    const key = env.descriptor.inputLockKey;
    const lease = this.activeLeasesByKey.get(key);
    const activeLease = lease && lease.envId === env.descriptor.id ? lease : undefined;
    const queue = this.waitQueuesByKey.get(key) ?? [];
    const latest = env.getLatestFrame();
    return {
      descriptor: { ...env.descriptor },
      ...(activeLease ? { activeLease: { ...activeLease } } : {}),
      waitingLeasesCount: queue.filter((w) => w.envId === env.descriptor.id).length,
      frameCount: latest ? Number(latest.frameId.replace(/\D/g, "")) || 1 : 0,
      historyCount: env.getHistory(200).length,
      ...(latest ? { latestFrame: latest } : {}),
    };
  }

  authorizeObserver(envId: string, observerAgentId: string): boolean {
    const env = this.envs.get(envId);
    if (!env) return false;
    if (!env.descriptor.authorizedObservers.includes(observerAgentId)) {
      env.descriptor.authorizedObservers.push(observerAgentId);
      env.descriptor.updatedAt = Date.now();
      this.emitChange(envId);
    }
    return true;
  }

  canObserve(envId: string, requesterAgentId: string): boolean {
    const env = this.envs.get(envId);
    if (!env) return false;
    if (requesterAgentId === "human" || requesterAgentId === "system") return true;
    if (!env.descriptor.ownerAgentId || env.descriptor.ownerAgentId === requesterAgentId) return true;
    return env.descriptor.authorizedObservers.includes(requesterAgentId);
  }

  /** 单写多读观测入口：监督 Agent 无需抢占写租约即可查看任意已授权环境的实时画面。 */
  async observeAs(
    envId: string,
    requesterAgentId: string,
    opts?: { windowTitle?: string; includeElements?: boolean },
  ): Promise<EnvironmentObserveResult> {
    const env = this.envs.get(envId);
    if (!env || env.descriptor.status === "disposed") {
      throw new Error(`Environment "${envId}" not found.`);
    }
    if (!this.canObserve(envId, requesterAgentId)) {
      throw new Error(`Agent "${requesterAgentId}" is not authorized to observe environment "${envId}".`);
    }
    const res = await env.observe(opts);
    this.emitChange(envId);
    return res;
  }

  getHistoryAs(envId: string, requesterAgentId: string, limit = 50): VisualHistoryEntry[] {
    const env = this.envs.get(envId);
    if (!env || env.descriptor.status === "disposed") {
      throw new Error(`Environment "${envId}" not found.`);
    }
    if (!this.canObserve(envId, requesterAgentId)) {
      throw new Error(`Agent "${requesterAgentId}" is not authorized to inspect history of "${envId}".`);
    }
    return env.getHistory(limit);
  }

  /** 按环境 `inputLockKey` 获取独占写租约（同键串行排队，异键立即并行获得）。 */
  async acquireWriteLease(envId: string, holderAgentId: string, ttlMs?: number): Promise<EnvironmentLease> {
    if (this.emergencyStopped) {
      throw new Error(`Desktop/Environment emergency stop active (${this.emergencyReason ?? "manual"}).`);
    }
    const env = this.envs.get(envId);
    if (!env || env.descriptor.status === "disposed") {
      throw new Error(`Environment "${envId}" not found.`);
    }
    if (env.descriptor.ownerAgentId && env.descriptor.ownerAgentId !== holderAgentId && holderAgentId !== "system") {
      throw new Error(
        `Agent "${holderAgentId}" cannot acquire write lease on environment "${envId}" owned by "${env.descriptor.ownerAgentId}".`,
      );
    }

    const key = env.descriptor.inputLockKey;
    this.evictExpiredLease(key);

    const existing = this.activeLeasesByKey.get(key);
    const now = Date.now();
    const effectiveTtl = this.resolveTtlMs(ttlMs);
    const keyInTakeover = this.isKeyInTakeover(key);
    const hasWaitingQueue = (this.waitQueuesByKey.get(key)?.length ?? 0) > 0;

    if (!existing && !hasWaitingQueue && !keyInTakeover) {
      const lease: EnvironmentLease = {
        leaseId: `lease_${++this.leaseSeq}`,
        envId,
        inputLockKey: key,
        holderAgentId,
        mode: "write",
        acquiredAt: now,
        expiresAt: now + effectiveTtl,
      };
      this.activeLeasesByKey.set(key, lease);
      this.scheduleLeaseExpiry(key, lease);
      this.emitChange(envId);
      return lease;
    }

    // 同一持有者同环境可重入续期（人工接管中禁止续期）
    if (existing && existing.envId === envId && existing.holderAgentId === holderAgentId && !keyInTakeover) {
      existing.expiresAt = now + effectiveTtl;
      this.scheduleLeaseExpiry(key, existing);
      return { ...existing };
    }

    // 同 inputLockKey 已被占用、存在前序等待者或正处于人工接管 → 进入公平 FIFO 队列等待
    return new Promise<EnvironmentLease>((resolve, reject) => {
      const queue = this.waitQueuesByKey.get(key) ?? [];
      queue.push({ envId, inputLockKey: key, holderAgentId, ttlMs, resolve, reject });
      this.waitQueuesByKey.set(key, queue);
      this.emitChange(envId);
    });
  }

  releaseLease(leaseId: string): void {
    for (const [key, lease] of this.activeLeasesByKey.entries()) {
      if (lease.leaseId !== leaseId) continue;
      this.clearLeaseTimer(key);
      this.activeLeasesByKey.delete(key);
      this.emitChange(lease.envId);
      this.dispatchNextWaiter(key);
      return;
    }
  }

  /** 持租约执行动作并在结束或异常时保证释放租约。 */
  async executeWithLease(
    envId: string,
    holderAgentId: string,
    action: DesktopEnvironmentAction,
  ): Promise<EnvironmentExecuteResult> {
    const env = this.envs.get(envId);
    if (!env || env.descriptor.status === "disposed") {
      throw new Error(`Environment "${envId}" not found.`);
    }
    const lease = await this.acquireWriteLease(envId, holderAgentId);
    try {
      const res = await env.execute(action);
      this.emitChange(envId);
      return res;
    } finally {
      this.releaseLease(lease.leaseId);
    }
  }

  async pause(envId: string, reason?: string): Promise<boolean> {
    const env = this.envs.get(envId);
    if (!env) return false;
    await env.pause(reason);
    this.emitChange(envId);
    return true;
  }

  async resume(envId: string): Promise<boolean> {
    const env = this.envs.get(envId);
    if (!env) return false;
    await env.resume();
    this.emitChange(envId);
    return true;
  }

  private bumpTakeoverEpoch(envId: string): number {
    const next = (this.takeoverEpochByEnv.get(envId) ?? 0) + 1;
    this.takeoverEpochByEnv.set(envId, next);
    return next;
  }

  async enterTakeover(envId: string, reason?: string): Promise<boolean> {
    const env = this.envs.get(envId);
    if (!env || env.descriptor.status === "disposed") return false;
    if (this.emergencyStopped) return false;
    // 先递增单调 epoch 并标记人工接管状态，确保释放现有租约时不会立刻派发给排队中的下一个 AI Agent
    const epoch = this.bumpTakeoverEpoch(envId);
    this.takeoverEnvs.add(envId);
    try {
      await env.enterTakeover(reason);
    } catch (err) {
      if (this.takeoverEpochByEnv.get(envId) === epoch) {
        this.takeoverEnvs.delete(envId);
        this.dispatchNextWaiter(env.descriptor.inputLockKey);
      }
      throw err;
    }
    const statusAfter = env.descriptor.status as ExecutionEnvironment["descriptor"]["status"];
    if (
      this.takeoverEpochByEnv.get(envId) !== epoch ||
      this.emergencyStopped ||
      !this.envs.has(envId) ||
      statusAfter === "disposed"
    ) {
      if (this.emergencyStopped && statusAfter === "takeover") {
        await env.pause(`Emergency stop: ${this.emergencyReason ?? "manual"}`).catch(() => undefined);
      } else if (!this.takeoverEnvs.has(envId) && statusAfter === "takeover" && this.envs.has(envId)) {
        await env.releaseTakeover().catch(() => undefined);
      }
      return false;
    }
    const key = env.descriptor.inputLockKey;
    const lease = this.activeLeasesByKey.get(key);
    if (lease && (lease.envId === envId || lease.inputLockKey === key)) {
      this.clearLeaseTimer(key);
      this.activeLeasesByKey.delete(key);
      if (lease.envId !== envId) {
        this.emitChange(lease.envId);
      }
    }
    this.emitChange(envId);
    return true;
  }

  async releaseTakeover(envId: string): Promise<boolean> {
    const env = this.envs.get(envId);
    if (!env) return false;
    const epoch = this.bumpTakeoverEpoch(envId);
    await env.releaseTakeover();
    if (this.takeoverEpochByEnv.get(envId) !== epoch || !this.envs.has(envId)) {
      if (
        this.takeoverEnvs.has(envId) &&
        env.descriptor.status !== "takeover" &&
        !this.emergencyStopped &&
        this.envs.has(envId)
      ) {
        await env.enterTakeover().catch(() => undefined);
      }
      return false;
    }
    this.takeoverEnvs.delete(envId);
    this.emitChange(envId);
    this.dispatchNextWaiter(env.descriptor.inputLockKey);
    return true;
  }

  async dispose(envId: string): Promise<boolean> {
    const env = this.envs.get(envId);
    if (!env) return false;
    this.bumpTakeoverEpoch(envId);
    this.takeoverEnvs.delete(envId);
    const key = env.descriptor.inputLockKey;
    const lease = this.activeLeasesByKey.get(key);
    if (lease && lease.envId === envId) {
      this.clearLeaseTimer(key);
      this.activeLeasesByKey.delete(key);
    }
    const queue = this.waitQueuesByKey.get(key);
    if (queue) {
      const remaining: PendingWaiter[] = [];
      for (const w of queue) {
        if (w.envId === envId) {
          w.reject(new Error(`Environment "${envId}" disposed while waiting for lease.`));
        } else {
          remaining.push(w);
        }
      }
      if (remaining.length > 0) this.waitQueuesByKey.set(key, remaining);
      else this.waitQueuesByKey.delete(key);
    }
    try {
      await env.dispose();
    } finally {
      this.envs.delete(envId);
      this.takeoverEpochByEnv.delete(envId);
      this.dispatchNextWaiter(key);
    }
    return true;
  }

  async disposeByRunId(runId: string): Promise<number> {
    const targets = [...this.envs.values()]
      .filter((e) => e.descriptor.runId === runId && e.descriptor.id !== "host-default")
      .map((e) => e.descriptor.id);
    for (const id of targets) {
      await this.dispose(id);
    }
    return targets.length;
  }

  /** 全局急停：立刻暂停全部环境、清空所有写租约与接管标记并拒绝全部等待者。 */
  async emergencyStopAll(reason = "manual"): Promise<void> {
    this.emergencyStopped = true;
    this.emergencyReason = reason;
    this.clearAllLeaseTimers();
    this.activeLeasesByKey.clear();
    this.takeoverEnvs.clear();
    for (const envId of new Set([...this.envs.keys(), ...this.takeoverEpochByEnv.keys()])) {
      this.bumpTakeoverEpoch(envId);
    }
    for (const [, queue] of this.waitQueuesByKey.entries()) {
      for (const w of queue) {
        w.reject(new Error(`Emergency stop triggered (${reason}).`));
      }
    }
    this.waitQueuesByKey.clear();
    for (const env of this.envs.values()) {
      await env.pause(`Emergency stop: ${reason}`).catch(() => undefined);
      this.emitChange(env.descriptor.id);
    }
  }

  async resetEmergencyStop(): Promise<void> {
    this.emergencyStopped = false;
    this.emergencyReason = undefined;
    for (const env of this.envs.values()) {
      if (env.descriptor.status === "paused") {
        await env.resume().catch(() => undefined);
        this.emitChange(env.descriptor.id);
      }
    }
  }

  isEmergencyStopped(): boolean {
    return this.emergencyStopped;
  }

  private resolveTtlMs(ttlMs?: number): number {
    const raw = ttlMs ?? this.opts.defaultLeaseTtlMs ?? 30_000;
    if (!Number.isFinite(raw)) return 30_000;
    return Math.min(Math.max(10, Math.round(raw)), ExecutionEnvironmentManager.MAX_LEASE_TTL_MS);
  }

  private isKeyInTakeover(key: string): boolean {
    for (const env of this.envs.values()) {
      if (env.descriptor.status === "disposed") continue;
      if (env.descriptor.inputLockKey !== key) continue;
      if (this.takeoverEnvs.has(env.descriptor.id) || env.descriptor.status === "takeover") {
        return true;
      }
    }
    return false;
  }

  private clearLeaseTimer(key: string): void {
    const timer = this.leaseTimersByKey.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.leaseTimersByKey.delete(key);
    }
  }

  private clearAllLeaseTimers(): void {
    for (const timer of this.leaseTimersByKey.values()) {
      clearTimeout(timer);
    }
    this.leaseTimersByKey.clear();
  }

  private scheduleLeaseExpiry(key: string, lease: EnvironmentLease): void {
    this.clearLeaseTimer(key);
    const delay = Math.min(Math.max(1, lease.expiresAt - Date.now()), ExecutionEnvironmentManager.MAX_LEASE_TTL_MS);
    const timer = setTimeout(() => {
      this.leaseTimersByKey.delete(key);
      this.onLeaseExpired(key, lease.leaseId);
    }, delay);
    timer.unref?.();
    this.leaseTimersByKey.set(key, timer);
  }

  private onLeaseExpired(key: string, expectedLeaseId: string): void {
    const active = this.activeLeasesByKey.get(key);
    if (!active || active.leaseId !== expectedLeaseId) return;
    if (Date.now() < active.expiresAt) {
      this.scheduleLeaseExpiry(key, active);
      return;
    }
    this.clearLeaseTimer(key);
    this.activeLeasesByKey.delete(key);
    this.emitChange(active.envId);
    this.dispatchNextWaiter(key);
  }

  private evictExpiredLease(key: string): void {
    const lease = this.activeLeasesByKey.get(key);
    if (lease && Date.now() >= lease.expiresAt) {
      this.clearLeaseTimer(key);
      this.activeLeasesByKey.delete(key);
      this.emitChange(lease.envId);
      this.dispatchNextWaiter(key);
    }
  }

  private dispatchNextWaiter(key: string): void {
    while (!this.emergencyStopped && !this.activeLeasesByKey.has(key) && !this.isKeyInTakeover(key)) {
      const queue = this.waitQueuesByKey.get(key);
      if (!queue || queue.length === 0) return;
      const next = queue.shift()!;
      if (queue.length === 0) this.waitQueuesByKey.delete(key);

      const targetEnv = this.envs.get(next.envId);
      if (!targetEnv || targetEnv.descriptor.status === "disposed") {
        next.reject(new Error(`Environment "${next.envId}" not found.`));
        continue;
      }

      const now = Date.now();
      const ttl = this.resolveTtlMs(next.ttlMs);
      const lease: EnvironmentLease = {
        leaseId: `lease_${++this.leaseSeq}`,
        envId: next.envId,
        inputLockKey: key,
        holderAgentId: next.holderAgentId,
        mode: "write",
        acquiredAt: now,
        expiresAt: now + ttl,
      };
      this.activeLeasesByKey.set(key, lease);
      this.scheduleLeaseExpiry(key, lease);
      this.emitChange(next.envId);
      next.resolve(lease);
      return;
    }
  }

  private emitChange(envId: string): void {
    if (!this.opts.onEnvironmentChanged) return;
    const env = this.envs.get(envId);
    if (!env) return;
    try {
      this.opts.onEnvironmentChanged(this.summarize(env));
    } catch {
      /* ignore listener errors */
    }
  }
}
