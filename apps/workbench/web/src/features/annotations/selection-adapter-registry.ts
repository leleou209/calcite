/**
 * U06 annotations —— 跨媒介选区适配器注册表（实现 @calcite/contract SelectionAdapterRegistryPort）。
 *
 * 依赖反转设计（消除 U04/U10 ↔ U06 循环依赖）：
 * - U04 画布与 U10 各编辑器实现 `@calcite/contract` 的 `SelectionAdapter`；
 * - 装配根将适配器注册进本注册表；
 * - `revealRef` 遇版本不一致或适配器缺失时诚实返回 `snapshotOnly`，严禁静默错位跳转。
 */
import type {
  SelectionAdapter,
  SelectionAdapterRegistryPort,
  SelectionCaptureContext,
  SelectionCaptureResult,
  SelectionOrigin,
  SelectionRevealContext,
  SelectionRevealResult,
} from "@calcite/contract";

export class SelectionAdapterRegistry implements SelectionAdapterRegistryPort {
  private readonly adapters = new Map<string, SelectionAdapter>();

  register<THandle = unknown>(adapter: SelectionAdapter<THandle>): () => void {
    const id = adapter.id.trim();
    if (!id) {
      throw new Error("SelectionAdapter.id 必须为非空字符串");
    }
    const stored = adapter as SelectionAdapter;
    this.adapters.set(id, stored);
    return () => {
      if (this.adapters.get(id) === stored) {
        this.adapters.delete(id);
      }
    };
  }

  unregister(adapterId: string): boolean {
    return this.adapters.delete(adapterId.trim());
  }

  get<THandle = unknown>(adapterId: string): SelectionAdapter<THandle> | undefined {
    return this.adapters.get(adapterId.trim()) as SelectionAdapter<THandle> | undefined;
  }

  list(originKind?: SelectionOrigin["kind"]): readonly SelectionAdapter[] {
    const all = [...this.adapters.values()];
    if (!originKind) return all;
    return all.filter((adapter) => adapter.originKind === originKind);
  }

  async captureFrom<THandle = unknown>(
    adapterId: string,
    ctx: SelectionCaptureContext,
    handle?: THandle,
  ): Promise<SelectionCaptureResult<THandle> | null> {
    const adapter = this.get<THandle>(adapterId);
    if (!adapter) return null;
    if (adapter.canCapture && !adapter.canCapture(handle)) {
      return null;
    }
    return await adapter.capture(ctx, handle);
  }

  async revealRef<THandle = unknown>(
    adapterId: string,
    ctx: SelectionRevealContext<THandle>,
  ): Promise<SelectionRevealResult> {
    const adapter = this.get<THandle>(adapterId);
    if (!adapter) {
      return {
        status: "snapshotOnly",
        message: `未找到选区适配器：${adapterId}`,
      };
    }
    if (
      ctx.preferSnapshotOnMismatch &&
      ctx.expectedRevision !== undefined &&
      ctx.expectedRevision !== ctx.ref.revision
    ) {
      return {
        status: "snapshotOnly",
        matchedRevision: ctx.expectedRevision,
        message: "源对象版本已变化，已优先保留原始快照",
      };
    }
    return await adapter.reveal(ctx);
  }
}

/** 创建独立的选择适配器注册表实例（供工作台装配根与单测使用）。 */
export function createSelectionAdapterRegistry(): SelectionAdapterRegistry {
  return new SelectionAdapterRegistry();
}
