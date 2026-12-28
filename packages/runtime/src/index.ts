/**
 * @calcite/runtime —— DAG 消息流运行时（方解石的核心价值）
 *
 * 语义：
 *   - required 边 = Barrier：节点的每条 required 入边都到齐才开工。
 *   - 可选入边：本批次没有就跳过（不阻塞）。
 *   - inspector：必须提交结构化判定；PASS → 下游；REJECT → 沿**所有可用** reject 边回流上游，
 *     计数受 maxLoopCount 限制。漏交判定按 REJECT 处理（不静默放行）。
 *   - 全量事件有序落 sink；若提供 CheckpointStore，则同步落盘并在每步后写检查点。
 *
 * 本文件只做编排，不碰 LLM / 文件系统：节点执行走 NodeExecutor 端口，
 * 产物走 ArtifactStore 端口，事件与恢复走 CheckpointStore 端口。
 */
import type {
  ArtifactStore,
  CheckpointStore,
  EventSink,
  ExecutionPlan,
  GraphDef,
  NodeExecutor,
  NodeMessage,
  NodeHooks,
  NodePlan,
  NodeResult,
  RuntimeEvent,
  RuntimeReport,
  RuntimeStateSnapshot,
  NodeStateSnapshot,
  Scheduler,
  Supervisor,
} from "@calcite/contract";
import { compileGraph } from "@calcite/graph";
import { DEFAULT_LIMITS, resolveLimits, type Limits } from "./limits.ts";
import { ConcurrencyScheduler } from "./scheduler.ts";

export { resolveLimits, DEFAULT_LIMITS, type Limits } from "./limits.ts";
export { resolveExplicitLimits } from "./limits.ts";
export { ConcurrencyScheduler } from "./scheduler.ts";
export { LocalSupervisor } from "./supervisor.ts";

export class MemoryEventSink implements EventSink {
  private events: RuntimeEvent[] = [];
  emit(event: RuntimeEvent): void {
    this.events.push(event);
  }
  list(): RuntimeEvent[] {
    return this.events;
  }
}

/** 多 sink 并行（如：落盘 + 内存报表）。 */
class CompositeSink implements EventSink {
  private readonly sinks: EventSink[];
  constructor(sinks: EventSink[]) {
    this.sinks = sinks;
  }
  emit(event: RuntimeEvent): void {
    for (const s of this.sinks) s.emit(event);
  }
  list(): RuntimeEvent[] {
    return this.sinks[0]?.list() ?? [];
  }
}

export interface RuntimeOptions {
  graph: GraphDef;
  createExecutor: (node: NodePlan, hooks: NodeHooks) => Promise<NodeExecutor>;
  sink?: EventSink;
  /** 事件流 + 检查点 + 消息落盘（可重放 / 可恢复）。 */
  store?: CheckpointStore;
  artifacts?: ArtifactStore;
  /** 覆盖图级 maxLoopCount 等上限（只应是「显式」覆盖，不能是默认值）。 */
  limits?: Partial<Limits>;
  /** 并发调度器；缺省用 limits.maxConcurrent 构造。 */
  scheduler?: Scheduler;
  /** 监督器：节点可挂起向人类提问。 */
  supervisor?: Supervisor;
  runId?: string;
  /** 从 store 的最新检查点恢复后继续。 */
  resume?: boolean;
}

interface NodeRT {
  plan: NodePlan;
  executor: NodeExecutor | null;
  state: "idle" | "running" | "complete" | "failed";
  /** 本批次已到齐的入边消息：edgeId → content。 */
  pending: Map<string, string>;
  /** REJECT 回流强制就绪（绕过 Barrier：回流时原数据输入已被消费）。 */
  forceReady: boolean;
  entry: number;
  rejectCount: number;
  /** white 每个出口已供应次数（supply=limited 用）。 */
  suppliedEdges: Record<string, number>;
  /** 最近一次的实际输入（回流时作为「原始任务」回给无状态执行器）。 */
  lastInput: string;
}

function makeRunId(): string {
  const d = new Date();
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `run-${stamp}-${Math.random().toString(36).slice(2, 8)}`;
}

export class MessageFlowRuntime {
  private plan: ExecutionPlan;
  private nodes = new Map<string, NodeRT>();
  /** 运行时展开的临时节点（fan-out 工人），不计入「整跑完成」判定。 */
  private dynamicIds = new Set<string>();
  private sink: EventSink;
  private store?: CheckpointStore;
  private limits?: Partial<Limits>;
  private artifacts?: ArtifactStore;
  private createExecutor: (node: NodePlan, hooks: NodeHooks) => Promise<NodeExecutor>;
  private seq = 0;
  private outputs: Record<string, string> = {};
  private status: "completed" | "failed" | "blocked" = "blocked";
  private maxLoopCount: number;
  private resume: boolean;
  private scheduler: Scheduler;
  private hooks: NodeHooks;
  private waitingForHuman = false;
  private spawnSeq = 0;
  readonly runId: string;

  constructor(opts: RuntimeOptions) {
    this.plan = compileGraph(opts.graph);
    const sinks: EventSink[] = [];
    if (opts.store) sinks.push(opts.store);
    if (opts.sink) sinks.push(opts.sink);
    this.sink = sinks.length === 0 ? new MemoryEventSink() : sinks.length === 1 ? sinks[0]! : new CompositeSink(sinks);
    this.store = opts.store;
    this.limits = opts.limits;
    this.artifacts = opts.artifacts;
    this.createExecutor = opts.createExecutor;
    this.runId = opts.runId ?? makeRunId();
    this.maxLoopCount = opts.limits?.maxLoopCount ?? this.plan.maxLoopCount;
    this.resume = opts.resume === true;
    this.scheduler = opts.scheduler ?? new ConcurrencyScheduler(opts.limits?.maxConcurrent ?? DEFAULT_LIMITS.maxConcurrent);
    this.hooks = this.buildHooks(opts.supervisor);
  }

  /** 把监督器接成节点钩子：提问时发 run_waiting / run_resumed。 */
  private buildHooks(supervisor?: Supervisor): NodeHooks {
    const hooks: NodeHooks = {
      // 孕育：临时子代理，串行于父节点回合内；事件进同一条流。
      spawn: async (parentNodeId, req) => {
        const childId = req.childId ?? `spawn-${parentNodeId}-${++this.spawnSeq}`;
        const plan: NodePlan = {
          id: childId,
          name: childId,
          kind: req.kind,
          persona: req.persona,
          tools: req.tools ?? [],
          incoming: [],
          outgoing: [],
          requiredIncoming: [],
          optionalIncoming: [],
        };
        this.emit("spawn_started", childId, undefined, { parent: parentNodeId, kind: req.kind });
        let executor: NodeExecutor | null = null;
        try {
          executor = await this.createExecutor(plan, hooks);
          const result = await executor.execute({ node: plan, input: req.input, entry: 1, hooks });
          if (result.error) {
            this.emit("spawn_failed", childId, undefined, { error: result.error });
            return { childId, content: "", error: result.error };
          }
          this.emit("spawn_completed", childId, undefined, { content: result.content.slice(0, 200) });
          return { childId, content: result.content };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.emit("spawn_failed", childId, undefined, { error: msg });
          return { childId, content: "", error: msg };
        } finally {
          executor?.dispose();
        }
      },
    };
    if (supervisor) {
      hooks.askHuman = async (nodeId, text) => {
        this.waitingForHuman = true;
        this.emit("run_waiting", nodeId, undefined, { question: text });
        this.snapshot(); // 让 waiting 状态真正落进检查点（否则永远不可达）
        try {
          const answer = await supervisor.ask({ nodeId, text });
          this.emit("run_resumed", nodeId, undefined, { answer: answer.slice(0, 200) });
          return answer;
        } finally {
          this.waitingForHuman = false;
        }
      };
    }
    return hooks;
  }

  private emit(type: string, nodeId?: string, edgeId?: string, data?: Record<string, unknown>): void {
    this.sink.emit({ seq: ++this.seq, type, nodeId, edgeId, timestamp: Date.now(), data });
  }

  getPlan(): ExecutionPlan {
    return this.plan;
  }

  async run(): Promise<RuntimeReport> {
    this.emit("run_started", undefined, undefined, {
      graph: this.plan.graphId,
      runId: this.runId,
      resume: this.resume,
    });

    // 恢复 seq，避免落盘事件撞号
    if (this.store) this.seq = this.store.list().reduce((m, e) => Math.max(m, e.seq), 0);

    // 装配节点
    for (const plan of this.plan.nodes) {
      // white（输入源）与 black（输出汇）是纯节点，不走 LLM。
      const executor = plan.kind === "white" || plan.kind === "black" ? null : await this.createExecutor(plan, this.hooks);
      this.nodes.set(plan.id, {
        plan,
        executor,
        state: "idle",
        pending: new Map(),
        forceReady: false,
        entry: 0,
        rejectCount: 0,
        suppliedEdges: {},
        lastInput: "",
      });
    }

    // 从检查点恢复（如有）
    if (this.resume && this.store) {
      const cp = this.store.latestCheckpoint();
      if (cp) {
        this.applySnapshot(cp.state);
        this.emit("run_resumed", undefined, undefined, { seq: cp.seq });
      }
    }

    // 起始：没有 required 入边的节点直接就绪
    for (const n of this.nodes.values()) {
      if (n.plan.requiredIncoming.length === 0) this.ready(n);
    }

    let guard = 0;
    const maxSteps = this.plan.nodes.length * (this.maxLoopCount + 2) + 8;
    while (guard++ < maxSteps) {
      const ready = [...this.nodes.values()].filter(
        (n) => n.state === "idle" && (n.forceReady || this.barrierOpen(n)),
      );
      if (ready.length === 0) break;
      const batch: NodeRT[] = [];
      for (const n of ready) {
        if (this.scheduler.limit > 0 && batch.length >= this.scheduler.limit) break;
        batch.push(n);
      }
      await Promise.all(batch.map((n) => this.guardedStep(n)));
      this.snapshot();
      if (this.status === "failed") break;
    }

    // 「完成」只看静态图节点；fan-out 工人是 contained 的。
    const staticNodes = [...this.nodes.values()].filter((n) => !this.dynamicIds.has(n.plan.id));
    const allComplete = staticNodes.every((n) => n.state === "complete");
    if (this.status !== "failed") this.status = allComplete ? "completed" : "blocked";
    this.snapshot();
    this.emit("run_ended", undefined, undefined, { status: this.status });

    for (const n of this.nodes.values()) n.executor?.dispose();
    return {
      graphId: this.plan.graphId,
      status: this.status,
      events: this.sink.list(),
      outputs: this.outputs,
      loops: Object.fromEntries([...this.nodes].map(([k, v]) => [k, v.rejectCount])),
    };
  }

  /** Barrier：所有 required 入边都有消息。 */
  private barrierOpen(n: NodeRT): boolean {
    return n.plan.requiredIncoming.every((e) => n.pending.has(e));
  }

  private ready(n: NodeRT): void {
    if (n.state === "idle") this.emit("node_readied", n.plan.id);
  }

  /** required 数据入边的内容（验收员交付下游的产出）。 */
  private requiredDataInput(n: NodeRT): string {
    const parts: string[] = [];
    for (const edgeId of n.plan.requiredIncoming) {
      const msg = n.pending.get(edgeId);
      if (msg !== undefined) parts.push(msg);
    }
    return parts.join("\n\n");
  }

  private nodeInput(n: NodeRT): string {
    const parts: string[] = [];
    // 回流时把原始任务一并给回（无状态执行器没有会话记忆，必须靠输入）。
    const hasReject = n.plan.incoming.some(
      (e) => this.plan.edges.find((x) => x.edgeId === e)?.annotation === "reject" && n.pending.has(e),
    );
    if (hasReject && n.lastInput.trim()) parts.push(`[原始任务]\n${n.lastInput}`);
    for (const edgeId of n.plan.incoming) {
      const msg = n.pending.get(edgeId);
      if (msg === undefined) continue;
      const edge = this.plan.edges.find((e) => e.edgeId === edgeId);
      parts.push(edge?.annotation === "reject" ? `[验收意见]\n${msg}` : msg);
    }
    return parts.join("\n\n");
  }

  /** 受调度器约束的一步：占用槽位 → 执行（异常 containment）→ 释放。 */
  private async guardedStep(n: NodeRT): Promise<void> {
    if (!this.scheduler.tryAcquire(n.plan.id)) return;
    try {
      await this.stepNode(n);
    } catch (err) {
      // 执行器抛出（非返回 error）也要落成 node_failed，而不是让 run() reject。
      const msg = err instanceof Error ? err.message : String(err);
      n.state = "failed";
      this.status = "failed";
      this.emit("node_failed", n.plan.id, undefined, { error: msg });
    } finally {
      this.scheduler.release(n.plan.id);
    }
  }

  private async stepNode(n: NodeRT): Promise<void> {
    n.state = "running";
    n.entry += 1;
    const input = this.nodeInput(n);
    n.lastInput = input;
    const rejectEdge = n.plan.incoming.find((e) => this.plan.edges.find((x) => x.edgeId === e)?.annotation === "reject");
    const req: Parameters<NodeExecutor["execute"]>[0] = {
      node: n.plan,
      input,
      entry: n.entry,
      rejectReason: rejectEdge ? n.pending.get(rejectEdge) : undefined,
      hooks: this.hooks,
    };
    this.emit("node_started", n.plan.id, undefined, { entry: n.entry, kind: n.plan.kind });

    // 纯输入源：主动推送 / 被动拉取；limited 配额。
    if (n.plan.kind === "white") {
      n.pending.clear();
      const w = n.plan.white ?? {};
      if (w.active === false && !input.trim()) {
        // 被动拉取：无上游输入则本批不供应（不阻塞整跑）。
        n.state = "complete";
        this.emit("node_completed", n.plan.id, undefined, { content: "", passive: true });
        return;
      }
      const def = w.defaultContent ?? "";
      const content = def.trim() ? def : input;
      const dataOut = n.plan.outgoing.filter(
        (eid) => this.plan.edges.find((x) => x.edgeId === eid)?.annotation !== "reject",
      );
      const targets = w.supply === "limited"
        ? dataOut.filter((eid) => (n.suppliedEdges[eid] ?? 0) < (w.quota ?? 1))
        : dataOut;
      if (w.supply === "limited" && targets.length === 0) {
        n.state = "complete";
        this.emit("node_completed", n.plan.id, undefined, { content: "", quotaExhausted: true });
        return;
      }
      for (const eid of targets) n.suppliedEdges[eid] = (n.suppliedEdges[eid] ?? 0) + 1;
      n.state = "complete";
      this.recordMessage(n, input, content);
      this.emit("node_completed", n.plan.id, undefined, { content, supplied: targets.length });
      for (const eid of targets) {
        const down = this.nodes.get(this.plan.edges.find((e) => e.edgeId === eid)!.to);
        if (down) down.pending.set(eid, content);
      }
      return;
    }

    // 纯输出汇：把汇聚内容原子写入产物；写失败即失败。
    if (n.plan.kind === "black") {
      n.pending.clear();
      const path = this.plan.blackSinks[n.plan.id];
      if (path && !this.artifacts) {
        // 声明了产物路径却没配产物库：不能静默当没产物。
        n.state = "failed";
        this.status = "failed";
        this.emit("node_failed", n.plan.id, undefined, { error: `节点声明了产物路径但未配置 ArtifactStore：${path}` });
        return;
      }
      if (path && this.artifacts) {
        const w = await this.artifacts.write({ path, content: input });
        this.emit("artifact_written", n.plan.id, undefined, { path, version: w.version, ok: w.ok });
        if (!w.ok) {
          n.state = "failed";
          this.status = "failed";
          this.emit("node_failed", n.plan.id, undefined, { error: w.error ?? w.conflict ?? "产物写入失败" });
          return;
        }
      }
      this.outputs[n.plan.id] = input;
      n.state = "complete";
      this.recordMessage(n, input, input);
      this.emit("node_completed", n.plan.id, undefined, { output: path });
      return;
    }

    if (!n.executor) {
      n.state = "failed";
      this.status = "failed";
      this.emit("node_failed", n.plan.id, undefined, { error: "节点无执行器" });
      return;
    }

    let result: NodeResult;
    try {
      result = await n.executor.execute(req);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      n.state = "failed";
      this.status = "failed";
      this.emit("node_failed", n.plan.id, undefined, { error: msg });
      return;
    }

    // 被验收的产出：required 数据入边的内容（不含可选任务上下文 / reject 反馈）
    const artifact = this.requiredDataInput(n);
    this.recordMessage(n, input, result.content, result.verdict, result.reason);

    if (result.error) {
      n.pending.clear();
      n.forceReady = false;
      n.state = "failed";
      this.status = "failed";
      this.emit("node_failed", n.plan.id, undefined, { error: result.error });
      return;
    }

    switch (n.plan.kind) {
      case "inspector": {
        // 漏交判定绝不静默放行：按 REJECT 处理（不调用工具 = 不合格）。
        const verdict = result.verdict ?? "REJECT";
        const reason = result.reason ?? (result.verdict ? "(未给出理由)" : "inspector 未提交判定（未调用工具）");
        if (verdict === "REJECT") {
          n.rejectCount += 1;
          this.emit("node_rejected", n.plan.id, undefined, { reason, count: n.rejectCount });
          const targets = this.plan.edges.filter(
            (e) => e.from === n.plan.id && e.annotation === "reject" && e.enabled !== false,
          );
          if (n.rejectCount >= this.maxLoopCount) {
            n.state = "failed";
            this.status = "failed";
            this.emit("node_failed", n.plan.id, undefined, { reason: "循环上限" });
            return;
          }
          if (targets.length === 0) {
            n.state = "failed";
            this.status = "failed";
            this.emit("node_failed", n.plan.id, undefined, { reason: "缺少可用的 reject 边，无法回流" });
            return;
          }
          for (const target of targets) {
            const up = this.nodes.get(target.to);
            if (!up) continue;
            // 回流理由里带上被验收的产出；[验收意见] 前缀由 nodeInput 统一加（避免双前缀）。
            up.pending.set(target.edgeId, `${reason}\n\n[被验收的产出]\n${artifact}`);
            up.state = "idle";
            up.forceReady = true;
            // 让验收员等待该上游的重交付：移除其来自该上游的数据入边（其余 required 保留）。
            for (const e of this.plan.edges) {
              if (e.from === target.to && e.to === n.plan.id && e.annotation !== "reject") n.pending.delete(e.edgeId);
            }
          }
          n.state = "idle";
          // 注意：不清空 n.pending —— 其他 required 上游的消息必须留到重跑。
        } else {
          n.pending.clear();
          n.forceReady = false;
          n.state = "complete";
          this.emit("node_completed", n.plan.id, undefined, { verdict });
          // PASS 后流向下游的是被验收的产出本身，而非验收员的话术。
          this.deliver(n, artifact || result.content);
        }
        break;
      }
      default: {
        n.pending.clear();
        n.forceReady = false;
        // 动态展开：节点声明 fanout 且产出了清单 → 展开成 N 个临时工人
        if (n.plan.fanout) {
          if (!result.plan?.length) {
            n.state = "failed";
            this.status = "failed";
            this.emit("node_failed", n.plan.id, undefined, { error: "声明了 fanout 但未提交清单（plan）" });
            return;
          }
          const joined = await this.runFanout(n, result.plan);
          n.state = "complete";
          this.emit("node_completed", n.plan.id, undefined, { fanout: result.plan.length });
          this.deliver(n, joined);
          return;
        }
        // planner 必须提交结构化清单（无论是否 fanout）——未交即不合格。
        if (n.plan.kind === "planner" && !result.plan?.length) {
          n.state = "failed";
          this.status = "failed";
          this.emit("node_failed", n.plan.id, undefined, { error: "planner 未提交清单（未调用 submit_plan）" });
          return;
        }
        // engineer / agent / planner / reader：产出流向下游
        const isPlanner = n.plan.kind === "planner";
        const isAssistant = n.plan.kind === "agent" && !!result.spec;
        const content = isPlanner && result.plan?.length
          ? JSON.stringify(result.plan, null, 2)
          : isAssistant && result.spec
            ? JSON.stringify(result.spec, null, 2)
            : result.content;
        n.state = "complete";
        this.emit("node_completed", n.plan.id, undefined,
          isPlanner ? { plan: result.plan ?? [] } : isAssistant ? { spec: result.spec } : { content });
        this.deliver(n, content);
        return;
      }
    }
  }

  /**
   * 动态展开：把清单变成 N 个临时工人节点，按调度器并发执行，按序汇聚。
   * 父节点回合内让出槽位，工人 tryAcquire 失败会延后重试（不静默丢弃）。
 */
  private async runFanout(parent: NodeRT, tasks: string[]): Promise<string> {
    const cfg = parent.plan.fanout!;
    const items: Array<{ rt: NodeRT; input: string; index: number }> = [];
    for (let i = 0; i < tasks.length; i++) {
      const id = `${parent.plan.id}#${i}`;
      const plan: NodePlan = {
        id,
        name: id,
        kind: cfg.worker.kind,
        persona: cfg.worker.persona,
        tools: cfg.worker.tools ?? [],
        model: cfg.worker.model,
        incoming: [],
        outgoing: [],
        requiredIncoming: [],
        optionalIncoming: [],
      };
      const executor = await this.createExecutor(plan, this.hooks);
      const rt: NodeRT = { plan, executor, state: "running", pending: new Map(), forceReady: false, entry: 1, rejectCount: 0, suppliedEdges: {}, lastInput: "" };
      this.nodes.set(id, rt);
      this.dynamicIds.add(id);
      items.push({ rt, input: tasks[i]!, index: i });
    }
    const parallel = cfg.parallel !== false;
    this.emit("fanout_expanded", parent.plan.id, undefined, { workers: tasks.length, parallel });

    const contents = new Array<string>(tasks.length);
    // 父节点正在占用一个槽：先让出，工人按可用槽并发。
    this.scheduler.release(parent.plan.id);
    try {
      const queue = [...items];
      // parallel=false 强制串行；否则受调度器上限约束（0 = 不限）。
      const chunkLimit = parallel ? (this.scheduler.limit === 0 ? Number.MAX_SAFE_INTEGER : this.scheduler.limit) : 1;
      let guard = 0;
      while (queue.length > 0 && guard++ < queue.length * 4 + 8) {
        const chunk: typeof queue = [];
        while (queue.length > 0 && chunk.length < chunkLimit) {
          chunk.push(queue.shift()!);
        }
        await Promise.all(chunk.map(async ({ rt, input, index }) => {
          if (!this.scheduler.tryAcquire(rt.plan.id)) { queue.push({ rt, input, index }); return; }
          this.emit("fanout_worker_started", rt.plan.id, undefined, { parent: parent.plan.id, index });
          let executor: NodeExecutor | null = rt.executor;
          try {
            const res = await executor!.execute({ node: rt.plan, input, entry: 1, hooks: this.hooks });
            contents[index] = res.content;
            rt.state = res.error ? "failed" : "complete";
            this.recordMessage(rt, input, res.content, res.verdict, res.reason);
            this.emit(res.error ? "fanout_worker_failed" : "fanout_worker_completed", rt.plan.id, undefined,
              { index, error: res.error, content: res.content.slice(0, 160) });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            contents[index] = "";
            rt.state = "failed";
            this.emit("fanout_worker_failed", rt.plan.id, undefined, { index, error: msg });
          } finally {
            // dispose 统一由 run() 收尾做，这里只释放槽位（避免双重 dispose）。
            this.scheduler.release(rt.plan.id);
          }
        }));
      }
    } finally {
      this.scheduler.tryAcquire(parent.plan.id);
    }
    return cfg.join === "json" ? JSON.stringify(contents) : contents.join("\n");
  }

  private recordMessage(n: NodeRT, input: string, output: string, verdict?: "PASS" | "REJECT", reason?: string): void {
    this.store?.appendMessage({
      nodeId: n.plan.id,
      entry: n.entry,
      input,
      output,
      verdict,
      reason,
      timestamp: Date.now(),
    } satisfies NodeMessage);
  }

  /** 把节点产出送到所有数据流出边。已完成的节点不被重触发（重触发只由 reject 回流显式发起）。 */
  private deliver(n: NodeRT, content: string): void {
    for (const edgeId of n.plan.outgoing) {
      const edge = this.plan.edges.find((e) => e.edgeId === edgeId);
      if (!edge || edge.annotation === "reject") continue;
      const down = this.nodes.get(edge.to);
      if (!down) continue;
      down.pending.set(edgeId, content);
    }
  }

  // ── 检查点 / 恢复 ──

  private snapshot(): void {
    if (!this.store) return;
    const nodeState: Record<string, NodeStateSnapshot> = {};
    for (const [id, n] of this.nodes) {
      nodeState[id] = {
        state: n.state === "running" ? "idle" : n.state,
        entry: n.entry,
        rejectCount: n.rejectCount,
        pending: Object.fromEntries(n.pending),
        forceReady: n.forceReady,
      };
    }
    const staticNodes = [...this.nodes.values()].filter((n) => !this.dynamicIds.has(n.plan.id));
    const allComplete = staticNodes.every((n) => n.state === "complete");
    const status: RuntimeStateSnapshot["status"] =
      this.status === "failed" ? "failed"
        : this.waitingForHuman ? "waiting"
          : allComplete ? "completed"
            : "running";
    this.store.checkpoint({ status, nodeState, loops: { ...this.loopsSnapshot() }, outputs: { ...this.outputs } }, this.seq);
  }

  private loopsSnapshot(): Record<string, number> {
    return Object.fromEntries([...this.nodes].map(([k, v]) => [k, v.rejectCount]));
  }

  private applySnapshot(state: RuntimeStateSnapshot): void {
    for (const [id, snap] of Object.entries(state.nodeState)) {
      const n = this.nodes.get(id);
      if (!n) continue;
      if (!("forceReady" in snap)) {
        throw new Error("检查点缺少 forceReady 字段（旧版本遗留），无法安全恢复；请重跑");
      }
      n.state = snap.state === "running" ? "idle" : snap.state;
      n.entry = snap.entry;
      n.rejectCount = snap.rejectCount;
      n.pending = new Map(Object.entries(snap.pending));
      n.forceReady = snap.forceReady;
    }
    this.outputs = { ...state.outputs };
    // 失败状态必须保留，不能被当成「未完成」而翻成 completed。
    this.status = state.status === "failed" ? "failed" : "blocked";
  }
}

// ═══════════════════════════════════════════════════════════
// v2 编排引擎（M4-B）：与 v1 `MessageFlowRuntime` 完全并存
// ═══════════════════════════════════════════════════════════

export {
  MessageFlowRuntimeV2,
  seedDebugBranchFromRun,
  type ResumeDecision,
  type AttentionJoinEvaluator,
  type RuntimeReportV2,
  type RuntimeV2Deps,
  type RuntimeV2Supervisor,
  type SeedDebugBranchDeps,
} from "./runtime-v2.ts";
export {
  applyExposedParamsToConfig,
  interpolateParamTemplates,
  resolveEffectiveParamValues,
  type ParamScalar,
} from "./param-interpolation.ts";
