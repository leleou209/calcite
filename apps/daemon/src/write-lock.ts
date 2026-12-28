/**
 * WorkspaceWriteLock —— 工作区写互斥（解决 P1-30）。
 *
 * - 默认 `write` 模式：同 `(graphId, branchId)` 防并发重入：重复 acquire 直接拒绝
 *   （不静默排队掩盖撞车）；跨分支共用主工作区写操作通过**全局异步队列**互斥串行。
 * - `read` 模式：受管只读运行（已确认无图写入）共享读锁，可同分支并发；
 *   任何写锁必须等待全部读者退出，读者也会为排队中的写者让路（公平队列）。
 * - `usesWorktree: true` 的写节点拥有独立工作树，可并行放行。
 */
export interface WriteLockAcquireOptions {
  /** 使用独立 Git Worktree 时不参与主工作区串行（默认 false）。 */
  usesWorktree?: boolean;
  /** `read` = 共享只读锁；`write` = 独占写锁（默认）。 */
  mode?: "read" | "write";
  /**
   * 同 key 写锁冲突时排队等待而不是立即抛 P1-30（仅受管运行使用）。
   * 普通运行保持原有“同分支并发写立即拒绝”，避免静默掩盖重复启动。
   */
  queue?: boolean;
}

type LockMode = "read" | "write";

interface Waiter {
  mode: LockMode;
  resolve: () => void;
}

export class WorkspaceWriteLock {
  private readers = 0;
  private writerActive = false;
  private readonly queue: Waiter[] = [];

  /** A new shared reader cannot jump ahead of a queued writer. */
  blocksNewReader(): boolean {
    return this.writerActive || this.queue.some(item => item.mode === "write");
  }
  private readonly heldReaders = new Map<string, number>();
  private readonly heldWriters = new Map<string, number>();
  /** 已申请（含排队中）的写 key 计数，用于同分支写重入检测。 */
  private readonly reserved = new Map<string, number>();

  private incWriter(key: string): void {
    this.heldWriters.set(key, (this.heldWriters.get(key) ?? 0) + 1);
  }

  private decWriter(key: string): void {
    const count = (this.heldWriters.get(key) ?? 1) - 1;
    if (count > 0) this.heldWriters.set(key, count);
    else this.heldWriters.delete(key);
  }

  /**
   * 获取锁，返回 release 函数。
   * 同 key 写模式已申请（含排队中）时立即抛错（重入拒绝）。
   */
  async acquire(key: string, opts: WriteLockAcquireOptions = {}): Promise<() => void> {
    const mode = opts.mode ?? "write";
    const reserveWrite = (): void => {
      const held = this.reserved.get(key) ?? 0;
      if (held > 0 && opts.queue !== true) {
        throw new Error(`同分支并发写被拒绝（P1-30）：${key}`);
      }
      this.reserved.set(key, held + 1);
    };
    const releaseWriteReservation = (): void => {
      const held = (this.reserved.get(key) ?? 1) - 1;
      if (held > 0) this.reserved.set(key, held);
      else this.reserved.delete(key);
    };
    if (mode === "write") reserveWrite();

    if (mode === "write" && opts.usesWorktree === true) {
      // 独立工作树：放行（同 key 重入仍拒绝，除非显式 queue）；释放严格幂等并按 refcount 维护活跃写者。
      this.incWriter(key);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        releaseWriteReservation();
        this.decWriter(key);
      };
    }

    await this.enter(mode);
    if (mode === "read") {
      this.heldReaders.set(key, (this.heldReaders.get(key) ?? 0) + 1);
    } else {
      this.incWriter(key);
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (mode === "read") {
        const count = (this.heldReaders.get(key) ?? 1) - 1;
        if (count > 0) this.heldReaders.set(key, count);
        else this.heldReaders.delete(key);
        this.readers = Math.max(0, this.readers - 1);
      } else {
        releaseWriteReservation();
        this.decWriter(key);
        this.writerActive = false;
      }
      this.drain();
    };
  }

  private enter(mode: LockMode): Promise<void> {
    if (this.queue.length === 0 && !this.writerActive && (mode === "read" || this.readers === 0)) {
      if (mode === "read") this.readers++;
      else this.writerActive = true;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.queue.push({ mode, resolve });
      this.drain();
    });
  }

  /** 公平放行：队头写者独占；连续读者共享；读者不得越过排队写者。 */
  private drain(): void {
    while (this.queue.length > 0) {
      const head = this.queue[0]!;
      if (head.mode === "write") {
        if (this.writerActive || this.readers > 0) return;
        this.queue.shift();
        this.writerActive = true;
        head.resolve();
        return;
      }
      if (this.writerActive) return;
      while (this.queue.length > 0 && this.queue[0]!.mode === "read") {
        const waiter = this.queue.shift()!;
        this.readers++;
        waiter.resolve();
      }
      return;
    }
  }

  /** 当前持有的锁 key（升序；读者与写者合并）。 */
  activeKeys(): string[] {
    return [...new Set([...this.heldReaders.keys(), ...this.heldWriters.keys()])].sort();
  }

  /** 在锁保护下执行（自动 release，异常也释放）。 */
  async withLock<T>(key: string, fn: () => Promise<T>, opts?: WriteLockAcquireOptions): Promise<T> {
    const release = await this.acquire(key, opts);
    try {
      return await fn();
    } finally {
      release();
    }
  }
}
