/**
 * 并发调度器：控制同一批 ready 节点的并行度。
 * limit = 0 表示不限制（铁律：0 = 不限）；超出时 tryAcquire 返回 false。
 */
import type { Scheduler } from "@calcite/contract";

export class ConcurrencyScheduler implements Scheduler {
  readonly limit: number;
  private readonly active = new Set<string>();

  constructor(limit: number) {
    this.limit = Math.max(0, Math.floor(limit));
  }

  tryAcquire(nodeId: string): boolean {
    if (this.limit !== 0 && this.active.size >= this.limit) return false;
    this.active.add(nodeId);
    return true;
  }

  release(nodeId: string): void {
    this.active.delete(nodeId);
  }

  running(): string[] {
    return [...this.active];
  }
}
