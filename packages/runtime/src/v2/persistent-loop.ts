/**
 * @calcite/runtime v2 —— Wave 29 持久图（Persistent Graph）事件唤醒、信号派发与热/冷 `return` 回环重置。
 *
 * 独立子模块避免膨胀 `runtime-v2.ts` / `scheduler-loop.ts`：
 * - `isCacheBypassNode`：常驻终端（longRunning）与工作浏览器节点每次强制真实启动/探测，禁止旧槽假就绪；
 * - `applyReturnReset`：实现 `warm`（保留 sustained 服务）与 `cold`（优雅停机再重跑）回环重置，
 *   并**保留来自回环外部的静态 `pending` 载荷**以彻底防第 2 轮 `AND` 屏障死锁；
 * - `drainPendingSignals`：排空常驻服务/冷却定时器/外部触发器推送的异步信号并局部重激活下游；
 * - `stopCompanionSustainedServices`：流水线模式下非伴随节点完成后优雅停止临时伴随常驻服务。
 */
import {
  resolveNodeClass,
  type BundleItem,
  type CompiledNodePlan,
  type MediaAttachment,
  type NodeResultV2,
  type RuntimeNodeSignal,
} from "@calcite/contract";
import { compare, type DeliveryPlan, type NodeRT, type RuntimeV2Host } from "./types.ts";

/** 常驻终端（末步 longRunning=true）与工作浏览器节点每次运行必须真实启动/探测，禁止复用昨日旧槽。 */
export function isCacheBypassNode(plan: CompiledNodePlan): boolean {
  const cls = resolveNodeClass(plan.primitive, plan.config);
  if (cls === "work_browser") return true;
  if (cls === "work_terminal") {
    const steps = plan.config.workTerminal?.steps ?? [];
    if (steps.length > 0 && steps[steps.length - 1]?.longRunning === true) {
      return true;
    }
  }
  return false;
}

export function listSustainedUids(host: RuntimeV2Host): string[] {
  const out: string[] = [];
  for (const [uid, rt] of host.nodes) {
    if (rt.status === "sustained") out.push(uid);
  }
  return out.sort(compare);
}

export function hasActiveSustainedNodes(host: RuntimeV2Host): boolean {
  for (const rt of host.nodes.values()) {
    if (rt.status === "sustained") return true;
  }
  return false;
}

/**
 * 执行一次 `return` 边重置：
 * - `warm`：保留 `chain` 中处于 `sustained` 的常驻服务，仅重置其余逻辑节点；
 * - `cold`：先调用 `chain` 中常驻服务的 `stopService?.()`，再全部复位为 `idle`；
 * - **外部 AND 屏障保护**：仅清空 `fromNodeUid ∈ (chain ∪ { fromUid })` 的旧 `pending`，
 *   保留来自回环外部的静态上游输入载荷。
 */
export async function executeReturnResetForEdge(
  host: RuntimeV2Host,
  fromRt: NodeRT,
  edgeId: string,
  payloadContent: string,
  fromEntry: number,
  carryState?: unknown,
  media?: { attachments?: MediaAttachment[]; bundleItems?: BundleItem[] },
): Promise<void> {
  const edge = host.plan.edges[edgeId];
  if (!edge || edge.kind !== "return") return;
  const fromUid = fromRt.plan.uid;
  const policy = edge.returnPolicy;
  const resetMode = policy?.resetMode ?? "warm";

  const chain = new Set<string>([edge.to]);
  for (const uid of host.plan.returnResetSubgraph?.[edgeId] ?? []) {
    chain.add(uid);
  }

  // 1. 仅清回环内部来源的 pending（保留回环外部的静态输入，防第 2 轮 AND Barrier 死锁！）
  const internalSources = new Set<string>([...chain, fromUid]);
  for (const uid of chain) {
    const node = host.nodes.get(uid);
    if (!node) continue;
    for (const [inEdgeId, pending] of [...node.pending]) {
      if (internalSources.has(pending.fromNodeUid)) {
        node.pending.delete(inEdgeId);
      }
    }
    // 清理可能被前一轮标死的环内入边死标
    for (const inEdgeId of [...node.deadIncoming]) {
      const inEdge = host.plan.edges[inEdgeId];
      if (inEdge && internalSources.has(inEdge.from)) {
        node.deadIncoming.delete(inEdgeId);
      }
    }
  }
  for (const [inEdgeId, pending] of [...fromRt.pending]) {
    if (internalSources.has(pending.fromNodeUid)) {
      fromRt.pending.delete(inEdgeId);
    }
  }
  for (const inEdgeId of [...fromRt.deadIncoming]) {
    const inEdge = host.plan.edges[inEdgeId];
    if (inEdge && internalSources.has(inEdge.from)) {
      fromRt.deadIncoming.delete(inEdgeId);
    }
  }

  // 2. 按 warm / cold 模式重置环内节点
  for (const uid of [...chain].sort(compare)) {
    const node = host.nodes.get(uid);
    if (!node) continue;
    if (node.status === "sustained") {
      if (resetMode === "warm") {
        // 热回环：保留常驻进程/浏览器实例不动
        continue;
      }
      // 冷回环：先优雅停止常驻服务
      const exec = host.executors.get(uid);
      if (exec) {
        try {
          await exec.stopService?.();
        } catch {
          /* 继续重置 */
        }
      }
    }
    node.status = "idle";
    // 若该中间节点仅通过回环内部的 conditional 边被触发，则复位时暂置 demanded=false，
    // 待回环起点（如 loop-driver）本轮真正命中对应路由（如 body）时再激活，防止循环结束走 done 时误触发。
    const internalIncoming = node.plan.incoming
      .map((id) => host.plan.edges[id])
      .filter((e): e is NonNullable<typeof e> => Boolean(e) && internalSources.has(e.from));
    const gatedByInternalConditional =
      uid !== edge.to &&
      internalIncoming.length > 0 &&
      internalIncoming.every((e) => e.kind === "conditional");
    node.demanded = !gatedByInternalConditional;
    node.forceReady = false;
    for (const errEdgeId of node.plan.errorOutgoing) {
      const errEdge = host.plan.edges[errEdgeId];
      const errTarget = errEdge ? host.nodes.get(errEdge.to) : undefined;
      if (errTarget) errTarget.deadIncoming.delete(errEdgeId);
    }
  }

  // 3. 唤醒回环目标并投递 return 载荷（保留附件与打包集合）；同时将回环起点自身复位为 idle 迎接下一轮
  const target = host.nodes.get(edge.to);
  if (target) {
    const carryObj =
      carryState && typeof carryState === "object" && !Array.isArray(carryState)
        ? (carryState as { attachments?: MediaAttachment[]; bundleItems?: BundleItem[] })
        : undefined;
    const effectiveAttachments =
      media?.attachments && media.attachments.length > 0
        ? media.attachments
        : carryObj?.attachments && carryObj.attachments.length > 0
          ? carryObj.attachments
          : undefined;
    const effectiveBundles =
      media?.bundleItems && media.bundleItems.length > 0
        ? media.bundleItems
        : carryObj?.bundleItems && carryObj.bundleItems.length > 0
          ? carryObj.bundleItems
          : undefined;
    target.status = "idle";
    target.demanded = true;
    target.forceReady = true;
    target.pending.set(edgeId, {
      fromNodeUid: fromUid,
      fromEntry,
      edgeKind: "return",
      content: payloadContent,
      ...(effectiveAttachments ? { attachments: effectiveAttachments } : {}),
      ...(effectiveBundles ? { bundleItems: effectiveBundles } : {}),
    });
  }
  fromRt.status = "idle";
  fromRt.forceReady = false;

  host.emit("return_loop_triggered", fromUid, edgeId, {
    target: edge.to,
    resetMode,
    count: host.returnCounts[edgeId] ?? 0,
    chain: [...chain].sort(compare),
    ...(carryState !== undefined ? { carryState } : {}),
  });
}

/**
 * 节点请求触发 `return` 出边时的统一分发入口（含轮次上限校验与 `cooldownMs` 非阻塞退避调度）。
 * 返回 `true` 表示已接管走回环路径；返回 `false` 表示轮次已耗尽需改走 `exit` / 正常收口。
 */
export async function handleReturnOutgoing(
  host: RuntimeV2Host,
  rt: NodeRT,
  result: NodeResultV2,
  delivery: DeliveryPlan,
  fromEntry: number,
): Promise<boolean> {
  const returnEdges = rt.plan.returnOutgoing ?? [];
  if (returnEdges.length === 0) return false;

  let triggeredAny = false;
  for (const edgeId of returnEdges) {
    const edge = host.plan.edges[edgeId];
    if (!edge) continue;
    const policy = edge.returnPolicy;
    const continuous = policy?.continuous === true;
    const maxIterations = policy?.maxIterations ?? rt.plan.config.flowLoop?.maxIterations ?? 100;
    const currentCount = host.returnCounts[edgeId] ?? 0;

    if (!continuous && currentCount >= maxIterations) {
      host.emit("return_limit_reached", rt.plan.uid, edgeId, {
        maxIterations,
        count: currentCount,
      });
      continue;
    }

    host.returnCounts[edgeId] = currentCount + 1;
    triggeredAny = true;
    const content = delivery.byEdge[edgeId]?.content ?? delivery.primary;
    const edgeAttachments = delivery.attachmentsByEdge?.[edgeId] ?? delivery.attachments;
    const edgeBundles = delivery.bundleItemsByEdge?.[edgeId] ?? delivery.bundleItems;
    const cooldownMs = Math.max(0, policy?.cooldownMs ?? rt.plan.config.flowLoop?.cooldownMs ?? 0);

    if (cooldownMs > 0) {
      // 将起点置为 complete 暂态，交由可取消定时器在冷却到期后投递内部回环信号
      rt.status = "complete";
      const enrichedCarry =
        edgeAttachments.length > 0 || (edgeBundles && edgeBundles.length > 0)
          ? {
              ...(result.returnCarryState && typeof result.returnCarryState === "object"
                ? (result.returnCarryState as Record<string, unknown>)
                : { value: result.returnCarryState }),
              ...(edgeAttachments.length > 0 ? { attachments: edgeAttachments } : {}),
              ...(edgeBundles && edgeBundles.length > 0 ? { bundleItems: edgeBundles } : {}),
            }
          : result.returnCarryState;
      host.scheduleDelayedReturn(rt.plan.uid, edgeId, content, fromEntry, cooldownMs, enrichedCarry);
    } else {
      await executeReturnResetForEdge(
        host,
        rt,
        edgeId,
        content,
        fromEntry,
        result.returnCarryState,
        {
          ...(edgeAttachments.length > 0 ? { attachments: edgeAttachments } : {}),
          ...(edgeBundles && edgeBundles.length > 0 ? { bundleItems: edgeBundles } : {}),
        },
      );
    }
  }
  return triggeredAny;
}

/** 收集从指定目标节点出发的前向反应链子图（跳过 return/reject/pruned/sustained）。 */
function collectReactiveSubgraph(host: RuntimeV2Host, targetUid: string): Set<string> {
  const reactiveSubgraph = new Set<string>([targetUid]);
  const bfsQueue: string[] = [targetUid];
  while (bfsQueue.length > 0) {
    const curUid = bfsQueue.shift()!;
    const curRt = host.nodes.get(curUid);
    if (!curRt) continue;
    for (const outEdgeId of curRt.plan.outgoing) {
      const outEdge = host.plan.edges[outEdgeId];
      if (!outEdge || !outEdge.enabled) continue;
      if (outEdge.kind === "return" || outEdge.kind === "reject") continue;
      const nextRt = host.nodes.get(outEdge.to);
      if (!nextRt || nextRt.status === "pruned" || nextRt.status === "sustained") continue;
      if (!reactiveSubgraph.has(outEdge.to)) {
        reactiveSubgraph.add(outEdge.to);
        bfsQueue.push(outEdge.to);
      }
    }
  }
  return reactiveSubgraph;
}

/** 判断某反应链是否正有未消费/在途的交互波次（避免连续信号覆盖未执行的 pending 载荷）。 */
function isReactiveWaveInFlight(
  host: RuntimeV2Host,
  reactiveSubgraph: Set<string>,
  triggerEdgeId: string,
): boolean {
  if (host.hasPendingCooldownTimers()) return true;
  for (const dsUid of reactiveSubgraph) {
    const dsRt = host.nodes.get(dsUid);
    if (!dsRt) continue;
    if (dsRt.status === "running") return true;
    if (dsRt.status === "idle") {
      if (dsRt.forceReady || dsRt.pending.has(triggerEdgeId)) return true;
      for (const payload of dsRt.pending.values()) {
        if (payload.edgeKind === "return" || reactiveSubgraph.has(payload.fromNodeUid)) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * 排空异步信号队列（常驻节点状态迁移信号 + 冷却到期的回环信号），
 * 将受影响的下游节点局部重激活并投递最新信号载荷。
 */
export async function drainPendingSignals(host: RuntimeV2Host): Promise<number> {
  let processed = 0;
  const deferredSignals: RuntimeNodeSignal[] = [];
  const touchedTargets = new Set<string>();

  while (host.signalQueue.length > 0 && !host.cancelled) {
    const sig = host.signalQueue.shift()!;

    // 内部冷却到期的 return 信号
    if (sig.kind === "__delayed_return__") {
      processed += 1;
      const edgeId = typeof sig.meta?.edgeId === "string" ? sig.meta.edgeId : "";
      const fromEntry = typeof sig.meta?.fromEntry === "number" ? sig.meta.fromEntry : 0;
      const fromRt = host.nodes.get(sig.nodeUid);
      if (fromRt && edgeId) {
        await executeReturnResetForEdge(
          host,
          fromRt,
          edgeId,
          sig.content,
          fromEntry,
          sig.meta?.carryState,
        );
      }
      continue;
    }

    const srcRt = host.nodes.get(sig.nodeUid);
    if (!srcRt) continue;

    // 预判匹配出边：若目标反应链仍在处理前一个信号，保留 FIFO 顺序延后至下一轮调度，杜绝并发信号互相覆盖丢单。
    const route = sig.route ?? sig.kind;
    const matchedEdges: Array<{ edgeId: string; edge: NonNullable<RuntimeV2Host["plan"]["edges"][string]>; target: NodeRT; reactiveSubgraph: Set<string> }> = [];
    let shouldDefer = false;
    if (sig.kind !== "exited" && !(sig.kind === "error" && srcRt.plan.errorOutgoing.length === 0)) {
      for (const edgeId of srcRt.plan.outgoing) {
        const edge = host.plan.edges[edgeId];
        if (!edge) continue;
        if (edge.kind === "reject" || edge.kind === "return") continue;
        if (edge.kind === "error" && sig.kind !== "error") continue;
        if (edge.kind === "conditional" && edge.conditionRoute !== route && edge.conditionRoute !== "*") {
          continue;
        }
        if (edge.kind === "required" || edge.kind === "optional") {
          if (
            edge.fromPort &&
            sig.portOutputs &&
            !Object.prototype.hasOwnProperty.call(sig.portOutputs, edge.fromPort)
          ) {
            continue;
          }
        }
        const target = host.nodes.get(edge.to);
        if (!target || target.status === "pruned") continue;
        const reactiveSubgraph = collectReactiveSubgraph(host, target.plan.uid);
        if (
          touchedTargets.has(target.plan.uid) ||
          isReactiveWaveInFlight(host, reactiveSubgraph, edgeId)
        ) {
          shouldDefer = true;
          break;
        }
        matchedEdges.push({ edgeId, edge, target, reactiveSubgraph });
      }
    }

    if (shouldDefer) {
      deferredSignals.push(sig);
      continue;
    }

    processed += 1;
    host.emit("node_signal", sig.nodeUid, undefined, {
      signalId: sig.signalId,
      kind: sig.kind,
      ...(sig.route !== undefined ? { route: sig.route } : {}),
      ...(sig.meta !== undefined ? { meta: sig.meta } : {}),
    });

    // 状态信号可同步更新源节点自身运行态（如 sustained -> exited / error）
    if (sig.kind === "exited") {
      srcRt.status = "complete";
      continue;
    }
    if (sig.kind === "error" && srcRt.plan.errorOutgoing.length === 0) {
      host.markFailed(srcRt, "NODE_SIGNAL_ERROR", sig.content || "常驻节点发射报错信号");
      continue;
    }

    // 向匹配出边局部重激活下游节点（支持下游从 complete/skipped 重新进入 idle 消费新信号）
    for (const { edgeId, edge, target, reactiveSubgraph } of matchedEdges) {
      touchedTargets.add(target.plan.uid);
      const portOut = edge.fromPort ? sig.portOutputs?.[edge.fromPort] : undefined;
      const content = portOut?.content ?? sig.content;

      for (const dsUid of reactiveSubgraph) {
        const dsRt = host.nodes.get(dsUid);
        if (!dsRt) continue;
        if (dsRt.status === "complete" || dsRt.status === "skipped" || dsRt.status === "failed") {
          dsRt.status = "idle";
        }
        dsRt.forceReady = false;
        // 清理反应链内部上一轮残留的 pending / deadIncoming / return 载荷（保留链外静态 source 载荷防 AND 屏障死锁）
        for (const [pEdgeId, pPayload] of [...dsRt.pending]) {
          if (pPayload.edgeKind === "return" || reactiveSubgraph.has(pPayload.fromNodeUid)) {
            dsRt.pending.delete(pEdgeId);
          }
        }
        for (const dEdgeId of [...dsRt.deadIncoming]) {
          const dEdge = host.plan.edges[dEdgeId];
          if (dEdge && (dEdgeId === edgeId || reactiveSubgraph.has(dEdge.from))) {
            dsRt.deadIncoming.delete(dEdgeId);
          }
        }
        // 新一轮外部交互事件开启时，重置落点在反应链内的 return 边单轮计数，确保每轮对话都有完整 maxIterations 配额
        for (const retEdgeId of dsRt.plan.returnIncoming ?? []) {
          host.returnCounts[retEdgeId] = 0;
        }
        // 新一轮交互开启时同步重置反应链内 FlowLoop（driver/go_back）实例状态，防止上轮 collected/iteration 串入本轮
        if (dsRt.plan.config.flowLoop) {
          dsRt.executorState = undefined;
          dsRt.pendingExecutorRestore = undefined;
          const existingExec = host.executors.get(dsUid);
          if (existingExec) {
            try {
              await existingExec.reset();
            } catch {
              /* reset 失败不阻断调度 */
            }
          }
        }
      }

      target.demanded = true;
      target.deadIncoming.delete(edgeId);
      target.pending.set(edgeId, {
        fromNodeUid: sig.nodeUid,
        fromEntry: srcRt.entryCount,
        edgeKind: edge.kind,
        content,
        ...(portOut?.attachments && portOut.attachments.length > 0
          ? { attachments: portOut.attachments }
          : {}),
        ...(portOut?.dataType !== undefined ? { dataType: portOut.dataType } : {}),
        ...(portOut?.bundleItems && portOut.bundleItems.length > 0
          ? { bundleItems: portOut.bundleItems }
          : {}),
      });
    }
  }
  if (deferredSignals.length > 0) {
    host.signalQueue.unshift(...deferredSignals);
  }
  return processed;
}

/**
 * 运行收束或停机时，对仍处于 sustained 的服务节点逆序优雅停机并转为 complete。
 */
export async function stopCompanionSustainedServices(
  host: RuntimeV2Host,
  reason = "run_completed",
): Promise<void> {
  const sustained = listSustainedUids(host);
  for (const uid of sustained.reverse()) {
    const rt = host.nodes.get(uid);
    const exec = host.executors.get(uid);
    if (exec) {
      try {
        await exec.stopService?.();
      } catch {
        /* 优雅停机兜底 */
      }
    }
    if (rt && rt.status === "sustained") {
      rt.status = "complete";
      host.emit("node_service_stopped", uid, undefined, { reason });
    }
  }
}

export function normalizeRuntimeSignal(
  host: RuntimeV2Host,
  raw: Omit<RuntimeNodeSignal, "signalId" | "timestamp"> & {
    signalId?: string;
    timestamp?: number;
  },
): RuntimeNodeSignal {
  return {
    ...raw,
    signalId: raw.signalId ?? `sig_${host.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    timestamp: raw.timestamp ?? host.now(),
  };
}
