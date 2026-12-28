/**
 * 离线演示 Daemon：完整内存仿真多图包 / 预制件 / 留档 / 标脏 / Pin / Fork / 运行。
 * Thin facade delegating seed data, domain handlers, and RPC dispatch to `./demo/*`.
 * Preserves 100% of exports.
 */
import type {
  AssistantStreamEvent,
  DaemonTransport,
  RunSubscription,
  SubscribeAssistantOptions,
  SubscribeOptions,
  TransportEvent,
} from "./transport.ts";
import {
  CONTEXT_FILE_WHITELIST,
  DEMO_ENVIRONMENT_MD,
  DEMO_MOUNT_ALIASES,
  DEMO_MOUNT_FILES,
  DemoRpcError,
  clone,
  normalizeDemoPath,
  type DemoBuiltinToolItem,
  type DemoMcpPresetItem,
  type DemoMountNode,
} from "./demo/demo-constants.ts";
import {
  FEATURED_PROVIDER_IDS,
  assistantReplyPlan,
  draftFieldText,
  maskApiKey,
  type AssistantReplyPlan,
  type DemoSnapshot,
} from "./demo/demo-seed-data.ts";
import { DemoDaemonState } from "./demo/demo-state.ts";
import { DEMO_RPC_UNHANDLED, dispatchDemoSystemRpc } from "./demo/demo-rpc-system.ts";
import { dispatchDemoRuntimeRpc } from "./demo/demo-rpc-runtime.ts";
import { markProposalApplied } from "./demo/demo-assistant-handlers.ts";
import { slotMetaFor, summaries } from "./demo/demo-workspace-handlers.ts";

export {
  CONTEXT_FILE_WHITELIST,
  DEMO_ENVIRONMENT_MD,
  DEMO_MOUNT_ALIASES,
  DEMO_MOUNT_FILES,
  DemoRpcError,
  FEATURED_PROVIDER_IDS,
  assistantReplyPlan,
  draftFieldText,
  maskApiKey,
  normalizeDemoPath,
};
export type {
  AssistantReplyPlan,
  DemoBuiltinToolItem,
  DemoMcpPresetItem,
  DemoMountNode,
  DemoSnapshot,
};

export class DemoDaemon extends DemoDaemonState implements DaemonTransport {
  constructor() {
    super();
  }

  snapshot(): DemoSnapshot {
    const main = this.graphs.get("engineering-line")!;
    const run = [...this.runs.values()][0]!;
    return {
      graphs: summaries(this),
      topology: clone(main),
      layout: clone(this.layouts.get(main.id)!),
      prefabs: clone(this.prefabList),
      staleness: clone(this.staleness.get(main.id) ?? {}),
      slotMeta: slotMetaFor(this, main.id),
      entries: clone(this.slotEntries.get(main.id) ?? {}),
      branches: clone(this.branches.get(main.id) ?? []),
      activeBranchId: this.activeBranches.get(main.id) ?? "main",
      blackboard: clone(this.blackboards.get(main.id) ?? {}),
      run: clone(run),
      gates: clone(this.gates),
      diagnostics: clone(this.diagnostics),
      artifacts: clone(this.artifacts),
    };
  }


  async rpc<T = unknown>(method: string, params: unknown = {}): Promise<T> {
    const p = (params ?? {}) as Record<string, unknown>;
    if (method.startsWith("governance.")) {
      return this.governance.handleRpc(method, p) as T;
    }
    if (method.startsWith("trigger.")) {
      return (await this.triggers.dispatch(method, p)) as T;
    }
    switch (method) {
      case "assistant.mark_proposal_applied":
        return markProposalApplied(this, p) as T;
      default:
        break;
    }
    const graphId = typeof p.graphId === "string" && p.graphId ? p.graphId : "engineering-line";
    const sysRes = await dispatchDemoSystemRpc<T>(this, method, p, graphId);
    if (sysRes !== DEMO_RPC_UNHANDLED) return sysRes as T;
    const rtRes = await dispatchDemoRuntimeRpc<T>(this, method, p, graphId);
    if (rtRes !== DEMO_RPC_UNHANDLED) return rtRes as T;
    throw new DemoRpcError(-32601, `Demo 模式未实现方法：${method}`, 404, "METHOD_NOT_FOUND");
  }

  subscribeRun(
    runId: string,
    onEvent: (event: TransportEvent) => void,
    opts: SubscribeOptions = {},
  ): RunSubscription {
    const persistent = (this.runEvents.get(runId) ?? []).filter((event) => event.ephemeral !== true);
    const ephemeral = this.runEphemeral.get(runId) ?? [];
    // 让瞬时流紧跟在锚点持久化事件之后，Demo 里也能直观看到逐字流与工具栈。
    const timeline: TransportEvent[] = [];
    const anchored = new Set<TransportEvent>();
    for (const event of persistent) {
      timeline.push(event);
      for (const extra of ephemeral) {
        if (Number(extra.data?.afterSeq) === event.seq) {
          timeline.push(extra);
          anchored.add(extra);
        }
      }
    }
    for (const extra of ephemeral) if (!anchored.has(extra)) timeline.push(extra);

    const afterSeq = opts.afterSeq ?? 0;
    const delivered = new Set<number>();
    const subscriber = { onEvent, afterSeq, delivered };
    const listeners = this.runListeners.get(runId) ?? new Set();
    listeners.add(subscriber);
    this.runListeners.set(runId, listeners);

    let index = 0;
    let closed = false;
    opts.onStatus?.("open");
    opts.onConnectionHealth?.("demo");
    const timer = setInterval(() => {
      if (closed) return;
      if (index >= timeline.length) {
        clearInterval(timer);
        return;
      }
      const event = timeline[index++]!;
      if (event.ephemeral === true) {
        opts.onEphemeralEvent?.(event);
        return;
      }
      if (event.seq > afterSeq && !delivered.has(event.seq)) {
        delivered.add(event.seq);
        onEvent(clone(event));
      }
    }, 120);
    return {
      close: () => {
        closed = true;
        clearInterval(timer);
        listeners.delete(subscriber);
        if (listeners.size === 0) this.runListeners.delete(runId);
        opts.onStatus?.("closed");
      },
    };
  }


  subscribeGraph(
    graphId: string,
    onEvent: (event: TransportEvent) => void,
    opts: SubscribeOptions = {},
  ): RunSubscription {
    const set = this.graphListeners.get(graphId) ?? new Set<(event: TransportEvent) => void>();
    set.add(onEvent);
    this.graphListeners.set(graphId, set);
    opts.onStatus?.("open");
    opts.onConnectionHealth?.("demo");
    return {
      close: () => {
        set.delete(onEvent);
        if (set.size === 0) this.graphListeners.delete(graphId);
        opts.onStatus?.("closed");
      },
    };
  }


  subscribeAssistant(
    threadId: string,
    onEvent: (event: AssistantStreamEvent) => void,
    opts: SubscribeAssistantOptions = {},
  ): RunSubscription {
    const set = this.assistantListeners.get(threadId) ?? new Set();
    set.add(onEvent);
    this.assistantListeners.set(threadId, set);
    opts.onStatus?.("open");
    opts.onConnectionHealth?.("demo");
    return {
      close: () => {
        set.delete(onEvent);
        if (set.size === 0) this.assistantListeners.delete(threadId);
        opts.onStatus?.("closed");
      },
    };
  }

  // ── Wave 5 · 助手线程 / 流式轮次内部实现 ───────────────────────────

}
