/**
 * U11 · TriggerTargetPort —— 触发器目标派发反转端口。
 *
 * U11 触发器引擎绝不直接依赖 U06（AI 助手）或 U13（监督治理）实现；
 * 统一通过 TriggerTargetRegistry 按 target.kind 反向注册目标处理器
 * （graph_run / assistant_message / governance_start）。
 */
import type {
  TriggerFireOutcome,
  TriggerFireReason,
  TriggerTarget,
  WorkspaceTriggerItem,
} from "@calcite/contract";

export type TriggerTargetKind = TriggerTarget["kind"];

export interface TriggerTargetDispatchContext {
  item: WorkspaceTriggerItem;
  fireId: string;
  startedAt: number;
  reason: TriggerFireReason;
  payload: string;
  changedFiles?: string[];
  headers?: Record<string, string>;
  query?: Record<string, string>;
  templateVars: Record<string, string>;
  /** 供异步目标（如 graph_run 监听终态 / assistant_message 回合结束）回报完成状态。 */
  onAsyncComplete: (
    outcome: TriggerFireOutcome,
    extra?: { runId?: string; graphId?: string; threadId?: string; orderId?: string; error?: string },
  ) => void;
  /** 供运行类目标登记活跃 runId 绑定，以便 handleRunLifecycleUpdate 跟踪审批挂起与终态。 */
  registerRunBinding: (runId: string, graphId: string) => void;
  /** 记录执行开始时的关联标识（runId / threadId / graphId）到历史与运行态。 */
  recordTargetIds: (ids: { runId?: string; threadId?: string; graphId?: string }) => void;
}

export interface TriggerTargetDispatchResult {
  status: TriggerFireOutcome | "running";
  runId?: string;
  threadId?: string;
  orderId?: string;
  graphId?: string;
  /** 若返回 true，表示目标已同步完结，Dispatcher 不必再等待异步回调。 */
  completedSynchronously?: boolean;
}

export interface TriggerTargetPort<K extends TriggerTargetKind = TriggerTargetKind> {
  readonly kind: K;
  dispatch(
    target: Extract<TriggerTarget, { kind: K }>,
    ctx: TriggerTargetDispatchContext,
  ): Promise<TriggerTargetDispatchResult>;
}

export interface TriggerFailureEscalationPort {
  escalate(input: {
    item: WorkspaceTriggerItem;
    fireId: string;
    errorText: string;
    runId?: string;
    graphId?: string;
  }): Promise<string | undefined>;
}

export interface TriggerTargetRegistry {
  register<K extends TriggerTargetKind>(port: TriggerTargetPort<K>): void;
  get<K extends TriggerTargetKind>(kind: K): TriggerTargetPort<K> | undefined;
  has(kind: TriggerTargetKind): boolean;
  kinds(): TriggerTargetKind[];
  dispatch(
    target: TriggerTarget,
    ctx: TriggerTargetDispatchContext,
  ): Promise<TriggerTargetDispatchResult>;
}

export function createTriggerTargetRegistry(
  initialPorts: readonly TriggerTargetPort<any>[] = [],
): TriggerTargetRegistry {
  const ports = new Map<TriggerTargetKind, TriggerTargetPort<any>>();

  for (const port of initialPorts) {
    ports.set(port.kind, port);
  }

  return {
    register<K extends TriggerTargetKind>(port: TriggerTargetPort<K>): void {
      ports.set(port.kind, port);
    },
    get<K extends TriggerTargetKind>(kind: K): TriggerTargetPort<K> | undefined {
      return ports.get(kind) as TriggerTargetPort<K> | undefined;
    },
    has(kind: TriggerTargetKind): boolean {
      return ports.has(kind);
    },
    kinds(): TriggerTargetKind[] {
      return [...ports.keys()];
    },
    async dispatch(
      target: TriggerTarget,
      ctx: TriggerTargetDispatchContext,
    ): Promise<TriggerTargetDispatchResult> {
      const port = ports.get(target.kind);
      if (!port) {
        throw new Error(`触发目标处理器未注册：${target.kind}`);
      }
      return port.dispatch(target as never, ctx);
    },
  };
}
