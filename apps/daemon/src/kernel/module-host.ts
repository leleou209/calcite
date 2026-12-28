/**
 * @calcite/daemon · U01 宿主内核 —— DaemonModule 生命周期调度器。
 *
 * 契约：
 * - 按注册顺序依次执行 `init()`；
 * - 若中途任一模块 `init()` 失败，按逆序安全回滚所有已完成初始化的模块并原样抛回原始错误；
 * - `notifyWorkspaceSwitch()` 按顺序通知已初始化模块工作区与稳定 `projectId` 已切换；
 * - `close()` 严格幂等且并发去重，按逆序安全释放全部已初始化模块（单个模块关闭异常不阻断其余模块回收）。
 */

export interface DaemonModule {
  readonly id: string;
  init?(): void | Promise<void>;
  onWorkspaceSwitch?(workspaceDir: string, projectId: string): void | Promise<void>;
  close?(reason?: string): void | Promise<void>;
}

export class DaemonModuleHost {
  private readonly modules: DaemonModule[] = [];
  private readonly registeredIds = new Set<string>();
  private readonly initialized: DaemonModule[] = [];
  private closeInFlight: Promise<void> | null = null;
  private closed = false;

  register(mod: DaemonModule): this {
    if (!mod.id || !mod.id.trim()) {
      throw new Error("DaemonModule 必须声明非空 id");
    }
    if (this.registeredIds.has(mod.id)) {
      throw new Error(`DaemonModule 重复注册：${mod.id}`);
    }
    if (this.closed) {
      throw new Error(`DaemonModuleHost 已关闭，拒绝注册：${mod.id}`);
    }
    this.registeredIds.add(mod.id);
    this.modules.push(mod);
    return this;
  }

  /** 注册并立刻初始化（适用于宿主启动过程中的增量装配）。若失败会立即尝试关闭该模块自身。 */
  async registerAndInit(mod: DaemonModule): Promise<this> {
    this.register(mod);
    try {
      if (mod.init) {
        await mod.init();
      }
      this.initialized.push(mod);
      return this;
    } catch (err) {
      if (mod.close) {
        try {
          await mod.close("init_failed");
        } catch {
          /* 回滚异常不得掩盖原始初始化错误 */
        }
      }
      throw err;
    }
  }

  /** 按注册顺序初始化所有尚未初始化的模块；任一失败则逆序回滚已初始化模块并重抛原错。 */
  async initAll(): Promise<void> {
    if (this.closed) {
      throw new Error("DaemonModuleHost 已关闭，无法初始化");
    }
    const initializedSet = new Set(this.initialized.map((m) => m.id));
    for (const mod of this.modules) {
      if (initializedSet.has(mod.id)) continue;
      try {
        if (mod.init) {
          await mod.init();
        }
        this.initialized.push(mod);
        initializedSet.add(mod.id);
      } catch (err) {
        await this.rollbackInitialized("init_failed");
        throw err;
      }
    }
  }

  async notifyWorkspaceSwitch(workspaceDir: string, projectId: string): Promise<void> {
    for (const mod of this.initialized) {
      if (mod.onWorkspaceSwitch) {
        await mod.onWorkspaceSwitch(workspaceDir, projectId);
      }
    }
  }

  close(reason?: string): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.closeInFlight) return this.closeInFlight;
    this.closeInFlight = this.rollbackInitialized(reason)
      .then(() => {
        this.closed = true;
      })
      .finally(() => {
        this.closeInFlight = null;
      });
    return this.closeInFlight;
  }

  listIds(): string[] {
    return this.modules.map((m) => m.id);
  }

  isInitialized(id: string): boolean {
    return this.initialized.some((m) => m.id === id);
  }

  isClosed(): boolean {
    return this.closed;
  }

  private async rollbackInitialized(reason?: string): Promise<void> {
    const toClose = [...this.initialized].reverse();
    this.initialized.length = 0;
    for (const mod of toClose) {
      if (!mod.close) continue;
      try {
        await mod.close(reason);
      } catch {
        /* 单个清理步骤失败不得跳过其余模块释放 */
      }
    }
  }
}
