/**
 * @calcite/runtime v2 —— 拓扑初始化、惰性裁剪传播、Barrier/Join 就绪判定、路由/回流/配额与终态裁定。
 */
import {
  sha256Hex,
  type BundleItem,
  type EdgeDefV2,
  type MediaAttachment,
  type NodeResultV2,
  type PortDataType,
  type RunFinalReason,
  type RuntimeNodeStatus,
} from "@calcite/contract";
import { compare, type DeliveryPlan, type NodeRT, type RuntimeV2Host } from "./types.ts";
import { handleReturnOutgoing } from "./persistent-loop.ts";
import { writeSinkDelivery } from "./slot-committer.ts";

export function initializeNodes(host: RuntimeV2Host): void {
  const executeSet = new Set(host.partial.nodesToExecute);
  const reuseSet = new Set(host.partial.nodesReusedFromSlot);
  const prunedSet = new Set(host.partial.nodesPruned);
  const exclusive = new Set<string>();
  for (const list of Object.values(host.plan.exclusiveBranchNodes)) {
    for (const uid of list) exclusive.add(uid);
  }

  for (const uid of host.plan.topoOrder) {
    const plan = host.plan.nodes[uid];
    if (!plan) continue;
    const inRun = executeSet.has(uid) || reuseSet.has(uid);
    const status: RuntimeNodeStatus = prunedSet.has(uid) || !inRun ? "pruned" : "idle";
    // 仅由 error 边驱动的降级节点（无 required/optional/conditional/reject 入边）默认惰性不启动，
    // 仅在上游真正沿 error 边投递时置 demanded=true，避免正常路径提前空跑、失败路径拿不到错误载荷。
    const errorOnlyIncoming =
      plan.incoming.length > 0 &&
      plan.incoming.every((edgeId) => host.plan.edges[edgeId]?.kind === "error");
    host.nodes.set(uid, {
      plan,
      status,
      pending: new Map(),
      deadIncoming: new Set(),
      demanded: inRun && (reuseSet.has(uid) || (!exclusive.has(uid) && !errorOnlyIncoming)),
      forceReady: false,
      rejectCount: 0,
      lastOriginalInput: "",
      pinSuspended: false,
      suppliedEdges: {},
      entryCount: 0,
      quotaAccepted: [],
    });
  }

  for (const rt of host.nodes.values()) {
    if (rt.status === "pruned") markPruned(host, rt, "not_in_partial_plan");
  }
}

export function markPruned(host: RuntimeV2Host, rt: NodeRT, reason: string): void {
  rt.status = "pruned";
  rt.demanded = false;
  host.emit("node_pruned", rt.plan.uid, undefined, { reason });
  propagateDead(host, rt, reason);
}

/** P0-01：把「本轮永不会到达」的入边传播给下游。 */
export function propagateDead(host: RuntimeV2Host, rt: NodeRT, causeReason?: string): void {
  const neverErrors = rt.status === "pruned" || rt.status === "skipped";
  const downstreamSkipReason =
    causeReason === "not_in_partial_plan" || causeReason === "upstream_pruned_by_partial_plan"
      ? "upstream_pruned_by_partial_plan"
      : causeReason === "mute" || causeReason === "upstream_muted"
        ? "upstream_muted"
        : "all_incoming_branches_unmatched";
  for (const edgeId of rt.plan.outgoing) {
    const edge = host.plan.edges[edgeId];
    if (!edge || edge.kind === "reject") continue;
    if (edge.kind === "error" && !neverErrors) continue;
    const target = host.nodes.get(edge.to);
    if (!target) continue;
    if (host.partial.nodesReusedFromSlot.includes(target.plan.uid)) continue;
    target.deadIncoming.add(edgeId);
    propagateDeadBranch(host, target.plan.uid, downstreamSkipReason);
  }
}

function propagateDeadBranch(host: RuntimeV2Host, uid: string, skipReason = "all_incoming_branches_unmatched"): void {
  const rt = host.nodes.get(uid);
  if (!rt || rt.status !== "idle") return;
  // W20-8 红队修复：节点若仍有活跃的 error 入边（上游尚未终结），不可因常规条件边未命中而提前判死，
  // 否则上游抛出 error 时 deliver() 会因 target.status === "skipped" 吞掉错误载荷。
  const errorIncoming = rt.plan.incoming.filter(
    (edgeId) => host.plan.edges[edgeId]?.kind === "error",
  );
  const hasLiveErrorIncoming = errorIncoming.some((edgeId) => {
    if (rt.deadIncoming.has(edgeId)) return false;
    const edge = host.plan.edges[edgeId];
    const src = edge ? host.nodes.get(edge.from) : undefined;
    return src !== undefined && src.status !== "pruned" && src.status !== "skipped";
  });
  if (hasLiveErrorIncoming) return;
  const live = rt.plan.barrierIncoming.filter((edgeId) => !rt.deadIncoming.has(edgeId));
  const allBarrierDead = rt.plan.barrierIncoming.length > 0 && live.length === 0;
  const allErrorOnlyDead =
    rt.plan.barrierIncoming.length === 0 &&
    errorIncoming.length > 0 &&
    rt.plan.incoming.every((edgeId) => rt.deadIncoming.has(edgeId));
  if ((allBarrierDead || allErrorOnlyDead) && rt.pending.size === 0) {
    rt.status = "skipped";
    const missingUpstreams = [
      ...new Set(
        rt.plan.barrierIncoming
          .filter((edgeId) => rt.deadIncoming.has(edgeId))
          .map((edgeId) => host.plan.edges[edgeId]?.from)
          .filter((from): from is string => {
            if (!from) return false;
            const st = host.nodes.get(from)?.status;
            return st === "pruned" || st === "skipped";
          }),
      ),
    ];
    host.emit("node_skipped", uid, undefined, {
      reason: skipReason,
      ...(missingUpstreams.length > 0 ? { missingUpstreams } : {}),
    });
    propagateDead(host, rt, skipReason);
  }
}

// ── 就绪判定 ────────────────────────────────────────────

export function collectReady(host: RuntimeV2Host): NodeRT[] {
  return host.plan.topoOrder
    .map((uid) => host.nodes.get(uid))
    .filter((rt): rt is NodeRT => rt !== undefined)
    .filter((rt) => rt.status === "idle" && rt.demanded && checkJoinReady(host, rt));
}

function checkJoinReady(host: RuntimeV2Host, rt: NodeRT): boolean {
  if (rt.status !== "idle" || !rt.demanded) return false;
  if (rt.forceReady) return true;
  // W20-8 红队修复：错误兜底载荷（edgeKind === "error"）到达即绕过常规 barrier 等待，立即就绪接管兜底流程。
  for (const msg of rt.pending.values()) {
    if (msg.edgeKind === "error") return true;
  }
  // 缓存 / Pin 复用节点无需等待上游：其有效产物已物化。
  if (host.partial.nodesReusedFromSlot.includes(rt.plan.uid)) return true;
  if (rt.plan.barrierIncoming.length === 0) return true;

  const live = rt.plan.barrierIncoming.filter((edgeId) => !rt.deadIncoming.has(edgeId));
  const arrived = live.filter((edgeId) => rt.pending.has(edgeId));

  switch (rt.plan.config.joinPolicy) {
    case "AND": {
      const requiredLive = live.filter((edgeId) => host.plan.edges[edgeId]?.kind === "required");
      const conditionalLive = live.filter((edgeId) => host.plan.edges[edgeId]?.kind === "conditional");
      if (requiredLive.length === 0 && conditionalLive.length === 0) return arrived.length > 0;
      const reqOk = requiredLive.every((edgeId) => rt.pending.has(edgeId));
      const condOk =
        conditionalLive.length === 0 || conditionalLive.some((edgeId) => rt.pending.has(edgeId));
      return reqOk && condOk;
    }
    case "XOR":
      return arrived.length >= 1;
    case "ANY":
      return rt.pending.size >= 1;
    default:
      return false;
  }
}

export async function routeNode(
host: RuntimeV2Host,
  rt: NodeRT,
  result: NodeResultV2,
  fromEntry: number,
  delivery: DeliveryPlan,
  sinkArtifactHandled = false,
  errorCodeOverride?: string,
): Promise<void> {
  const uid = rt.plan.uid;

  if (result.error !== undefined) {
    if (rt.plan.errorOutgoing.length > 0) {
      for (const edgeId of rt.plan.errorOutgoing) {
        const errEdge = host.plan.edges[edgeId];
        const errTarget = errEdge ? host.nodes.get(errEdge.to) : undefined;
        if (errTarget) errTarget.demanded = true;
        deliverEdge(host, rt, edgeId, delivery.byEdge[edgeId]?.content ?? result.error, fromEntry);
      }
      // 失败节点的常规数据出边本轮不会产出：标记 dead，避免下游 Barrier 永久等待。
      for (const edgeId of rt.plan.outgoing) {
        const edge = host.plan.edges[edgeId];
        if (!edge || edge.kind === "error" || edge.kind === "reject") continue;
        const target = host.nodes.get(edge.to);
        if (!target) continue;
        if (host.partial.nodesReusedFromSlot.includes(target.plan.uid)) continue;
        target.deadIncoming.add(edgeId);
        propagateDeadBranch(host, target.plan.uid);
      }
      rt.status = "complete";
      host.emit("node_error_routed", uid, undefined, { error: result.error });
    } else {
      const derivedCode =
        errorCodeOverride ??
        (result.error.startsWith("SCRIPT_EXIT_NONZERO")
          ? "SCRIPT_EXIT_NONZERO"
          : result.error.startsWith("SCRIPT_EXEC_FAILED") ||
              result.error.startsWith("script_command_missing") ||
              result.error.startsWith("script_code_missing")
            ? "SCRIPT_EXEC_FAILED"
            : "node_error");
      host.markFailed(rt, derivedCode, result.error);
    }
    return;
  }

  const hasConditionalForRoute =
    result.route !== undefined &&
    ((rt.plan.conditionalOutgoing[result.route]?.length ?? 0) > 0 ||
      (rt.plan.conditionalOutgoing["*"]?.length ?? 0) > 0);
  if (result.verdict === "REJECT" && !(rt.plan.rejectOutgoing.length === 0 && hasConditionalForRoute)) {
    rt.rejectCount += 1;
    host.emit("node_rejected", uid, undefined, {
      reason: result.reason,
      count: rt.rejectCount,
    });
    const quotaCfg = rt.plan.config.verifier?.quotaLoop;
    const nodeMaxLoop = quotaCfg?.enabled
      ? Math.max(
          host.effectiveMaxLoopCount,
          Math.max(quotaCfg.targetCount, quotaCfg.maxRounds || quotaCfg.targetCount + 2),
        )
      : host.effectiveMaxLoopCount;
    if (rt.rejectCount >= nodeMaxLoop) {
      if (rt.plan.errorOutgoing.length > 0) {
        for (const edgeId of rt.plan.errorOutgoing) {
          const errEdge = host.plan.edges[edgeId];
          const errTarget = errEdge ? host.nodes.get(errEdge.to) : undefined;
          if (errTarget) errTarget.demanded = true;
          deliverEdge(host, rt, edgeId, `max_loop_exceeded: ${result.reason ?? ""}`, fromEntry);
        }
        for (const edgeId of rt.plan.outgoing) {
          const edge = host.plan.edges[edgeId];
          if (!edge || edge.kind === "error" || edge.kind === "reject") continue;
          const target = host.nodes.get(edge.to);
          if (!target) continue;
          if (host.partial.nodesReusedFromSlot.includes(target.plan.uid)) continue;
          target.deadIncoming.add(edgeId);
          propagateDeadBranch(host, target.plan.uid);
        }
        rt.status = "complete";
        host.emit("node_error_routed", uid, undefined, { error: "max_loop_exceeded" });
      } else {
        host.markFailed(rt, "max_loop_exceeded", result.reason ?? "循环上限");
      }
      return;
    }
    if (rt.plan.rejectOutgoing.length === 0) {
      if (rt.plan.primitive === "script" || (typeof result.exitCode === "number" && result.exitCode !== 0)) {
        const hasNonZeroExit = typeof result.exitCode === "number" && result.exitCode !== 0;
        const code = hasNonZeroExit ? "SCRIPT_EXIT_NONZERO" : "SCRIPT_EXEC_FAILED";
        const rawDetail = (result.reason ?? "").trim() || (result.content ?? "").trim();
        const detail = rawDetail
          ? hasNonZeroExit && !rawDetail.includes(`exit code ${result.exitCode}`)
            ? `SCRIPT_EXIT_NONZERO (exit=${result.exitCode}): ${rawDetail}`
            : `${code}: ${rawDetail}`
          : hasNonZeroExit
            ? `SCRIPT_EXIT_NONZERO (exit=${result.exitCode})`
            : "SCRIPT_EXEC_FAILED";
        host.markFailed(rt, code, detail);
        return;
      }
      host.markFailed(rt, "missing_reject_edge", "缺少可用的 reject 边，无法回流");
      return;
    }
    applyRejectReset(host, rt, result, delivery, fromEntry);
    return;
  }

  // W29：确定性控制流回环（EdgeKind: "return"）优先于常规结束路由
  if (result.returnTriggered === true && (rt.plan.returnOutgoing?.length ?? 0) > 0) {
    const handled = await handleReturnOutgoing(host, rt, result, delivery, fromEntry);
    if (handled) {
      return;
    }
    // 轮次上限已耗尽：若有 conditional "exit" 出边，自动降级走 exit 放行
    if (rt.plan.conditionalOutgoing["exit"]?.length) {
      result = { ...result, route: "exit" };
    }
  }

  // 正常完成或进入常驻维持态（W29 sustained）：conditional 分支扇出 + required/optional 自动投递
  const isSustained = result.sustained === true;
  rt.status = isSustained ? "sustained" : "complete";
  rt.forceReady = false;
  rt.pinSuspended = false;

  if (isSustained) {
    host.emit("node_sustained", uid, undefined, {
      entry: fromEntry,
      ...(result.signalMeta ? { meta: result.signalMeta } : {}),
    });
  }

  // 正常完成未走错误分支：标记 error 出边本轮 dead，释放仅等该 error 边的下游汇合点。
  for (const edgeId of rt.plan.errorOutgoing) {
    const edge = host.plan.edges[edgeId];
    if (!edge) continue;
    const errTarget = host.nodes.get(edge.to);
    if (!errTarget) continue;
    if (host.partial.nodesReusedFromSlot.includes(errTarget.plan.uid)) continue;
    errTarget.deadIncoming.add(edgeId);
    propagateDeadBranch(host, errTarget.plan.uid);
  }

  if (Object.keys(rt.plan.conditionalOutgoing).length > 0) {
    const requestedRoutes =
      Array.isArray(result.routes) && result.routes.length > 0
        ? result.routes
        : [result.route ?? "pass"];
    const matched = new Set<string>();
    for (const routeName of requestedRoutes) {
      for (const edgeId of rt.plan.conditionalOutgoing[routeName] ?? []) {
        matched.add(edgeId);
      }
    }
    if (matched.size === 0) {
      for (const edgeId of rt.plan.conditionalOutgoing["*"] ?? []) matched.add(edgeId);
    }
    const routeUnmatched = matched.size === 0;
    if (routeUnmatched) {
      host.emit("node_route_unmatched", uid, undefined, {
        route: requestedRoutes[0] ?? result.route ?? "pass",
        routes: requestedRoutes,
        availableRoutes: Object.keys(rt.plan.conditionalOutgoing).sort(),
      });
    }
    const canLoopAgain =
      (rt.plan.returnIncoming?.length ?? 0) > 0 || (rt.plan.returnOutgoing?.length ?? 0) > 0;
    const loopBodyNodes = new Set<string>();
    for (const retEdgeId of rt.plan.returnIncoming ?? []) {
      const retEdge = host.plan.edges[retEdgeId];
      if (retEdge) loopBodyNodes.add(retEdge.from);
      for (const member of host.plan.returnResetSubgraph?.[retEdgeId] ?? []) {
        loopBodyNodes.add(member);
      }
    }
    const matchedContinuesLoop = [...matched].some((eid) => {
      const e = host.plan.edges[eid];
      return e ? loopBodyNodes.has(e.to) : false;
    });
    const isTerminalRoute =
      !canLoopAgain ||
      !matchedContinuesLoop ||
      requestedRoutes.includes("done") ||
      requestedRoutes.includes("exit") ||
      requestedRoutes.includes("final");
    for (const edgeId of rt.plan.outgoing) {
      const edge = host.plan.edges[edgeId];
      if (!edge || edge.kind !== "conditional") continue;
      const target = host.nodes.get(edge.to);
      if (!target) continue;
      if (matched.has(edgeId)) {
        // W29：循环控制节点在后续轮次命中分支时，复活先前轮次被标 skipped 的目标及专属分支节点。
        if (target.status === "skipped") {
          target.status = "idle";
        }
        target.deadIncoming.delete(edgeId);
        target.demanded = true;
        for (const uid2 of host.plan.exclusiveBranchNodes[edgeId] ?? []) {
          const branchNode = host.nodes.get(uid2);
          if (!branchNode) continue;
          if (branchNode.status === "skipped") branchNode.status = "idle";
          branchNode.demanded = true;
        }
        const edgeBundles = delivery.bundleItemsByEdge?.[edgeId] ?? delivery.bundleItems;
        deliverEdge(host, 
          rt,
          edgeId,
          delivery.byEdge[edgeId]?.content ?? delivery.primary,
          fromEntry,
          delivery.attachmentsByEdge?.[edgeId] ?? delivery.attachments,
          {
            ...(delivery.dataTypeByEdge?.[edgeId] !== undefined
              ? { dataType: delivery.dataTypeByEdge[edgeId] }
              : {}),
            ...(edgeBundles && edgeBundles.length > 0 ? { bundleItems: edgeBundles } : {}),
          },
        );
      } else if (isTerminalRoute) {
        target.deadIncoming.add(edgeId);
        propagateDeadBranch(host, 
          target.plan.uid,
          routeUnmatched ? "route_unmatched" : "all_incoming_branches_unmatched",
        );
      }
    }
  }

  const dataEdges = rt.plan.outgoing.filter((edgeId) => {
    const edge = host.plan.edges[edgeId];
    return edge !== undefined && (edge.kind === "required" || edge.kind === "optional");
  });
  const allowed =
    rt.plan.primitive === "source" && rt.plan.config.source?.supply === "limited"
      ? applySourceQuota(host, rt, dataEdges)
      : dataEdges;
  for (const edgeId of allowed) {
    const edge = host.plan.edges[edgeId];
    // 常驻节点（如 work_browser / work_terminal）启动期仅投递本次实际产出的具名端口
    // （如 ready / snapshot / sustained / output），事件型端口（如 events）留待异步信号唤醒。
    if (
      isSustained &&
      edge?.fromPort &&
      result.portOutputs &&
      !Object.prototype.hasOwnProperty.call(result.portOutputs, edge.fromPort)
    ) {
      continue;
    }
    const target = edge ? host.nodes.get(edge.to) : undefined;
    // 已被激活执行的上游（含经 error 边唤醒的兜底节点）向常规下游投递时，同步激活下游 demand。
    if (target && !target.demanded && target.status !== "pruned") target.demanded = true;
    const edgeBundles = delivery.bundleItemsByEdge?.[edgeId] ?? delivery.bundleItems;
    deliverEdge(host, 
      rt,
      edgeId,
      delivery.byEdge[edgeId]?.content ?? delivery.primary,
      fromEntry,
      delivery.attachmentsByEdge?.[edgeId] ?? delivery.attachments,
      {
        ...(delivery.dataTypeByEdge?.[edgeId] !== undefined
          ? { dataType: delivery.dataTypeByEdge[edgeId] }
          : {}),
        ...(edgeBundles && edgeBundles.length > 0 ? { bundleItems: edgeBundles } : {}),
      },
    );
  }

  if (rt.plan.primitive === "sink") {
    host.outputs[uid] = delivery.primary;
    if (!sinkArtifactHandled) {
      const sinkOutcome = await writeSinkDelivery(host, rt, delivery, fromEntry);
      if (!sinkOutcome.ok) {
        host.markFailed(rt, "artifact_write_failed", sinkOutcome.error ?? "产物写入失败");
        return;
      }
    }
  }

  if (!isSustained) {
    host.emit("node_completed", uid, undefined, {
      verdict: result.verdict,
      route: result.route,
      ...(result.routes && result.routes.length > 0 ? { routes: result.routes } : {}),
      ...(result.routeScores && Object.keys(result.routeScores).length > 0 ? { routeScores: result.routeScores } : {}),
      ...(result.decisionConfidence !== undefined ? { decisionConfidence: result.decisionConfidence } : {}),
      entry: fromEntry,
    });
  }
}

/** P0-05 + P0-07：REJECT 回流重置（Pin 临时挂起 / 多跳中间节点成套重置）。 */
function applyRejectReset(
host: RuntimeV2Host,
  rt: NodeRT,
  result: NodeResultV2,
  delivery: DeliveryPlan,
  fromEntry: number,
): void {
  const judgeUid = rt.plan.uid;
  const chain = new Set<string>();

  for (const edgeId of rt.plan.rejectOutgoing) {
    const edge = host.plan.edges[edgeId];
    if (!edge) continue;
    chain.add(edge.to);
    for (const uid of host.plan.rejectResetSubgraph?.[edgeId] ?? []) chain.add(uid);
  }

  // 先清掉重置链内部与 judge 的旧 pending，避免用旧内容立即重跑。
  for (const uid of chain) {
    const node = host.nodes.get(uid);
    if (!node) continue;
    for (const [edgeId, payload] of [...node.pending]) {
      if (chain.has(payload.fromNodeUid) || payload.fromNodeUid === judgeUid) {
        node.pending.delete(edgeId);
      }
    }
  }
  for (const edgeId of [...rt.pending.keys()]) {
    const payload = rt.pending.get(edgeId)!;
    if (chain.has(payload.fromNodeUid)) rt.pending.delete(edgeId);
  }

  // 重置所有中间节点 + 目标节点。
  for (const uid of chain) {
    const node = host.nodes.get(uid);
    if (!node) continue;
    node.status = "idle";
    node.forceReady = false;
    node.quotaAccepted = [];
    // 回流重跑的节点后续仍可能报错，恢复其 error 出边活性。
    for (const errEdgeId of node.plan.errorOutgoing) {
      const errEdge = host.plan.edges[errEdgeId];
      const errTarget = errEdge ? host.nodes.get(errEdge.to) : undefined;
      if (errTarget) errTarget.deadIncoming.delete(errEdgeId);
    }
  }
  for (const edgeId of rt.plan.rejectOutgoing) {
    const edge = host.plan.edges[edgeId];
    if (!edge) continue;
    const target = host.nodes.get(edge.to);
    if (!target) continue;
    target.forceReady = true;
    target.lastRejectReason = result.reason;
    const pin = host.archive.getSlotMeta(host.graphId, host.branchId, target.plan.uid).pin;
    if (pin?.pinned) {
      target.pinSuspended = true;
      host.emit("pin_suspended_by_reject", target.plan.uid, edgeId, {
        judge: judgeUid,
      });
    }
    target.pending.set(edgeId, {
      fromNodeUid: judgeUid,
      fromEntry,
      edgeKind: "reject",
      content: result.reason ?? result.content,
    });
  }
  rt.status = "idle";
  rt.forceReady = false;
  rt.pinSuspended = false;
  host.emit("reject_reset", judgeUid, undefined, {
    chain: [...chain].sort(compare),
    count: rt.rejectCount,
  });
}

function applySourceQuota(host: RuntimeV2Host, rt: NodeRT, edges: string[]): string[] {
  const quota = rt.plan.config.source?.quota ?? 1;
  const allowed = edges.filter((edgeId) => (rt.suppliedEdges[edgeId] ?? 0) < quota);
  for (const edgeId of allowed) {
    rt.suppliedEdges[edgeId] = (rt.suppliedEdges[edgeId] ?? 0) + 1;
  }
  if (allowed.length === 0) {
    host.emit("source_quota_exhausted", rt.plan.uid, undefined, { quota });
  }
  return allowed;
}

function deliverEdge(
host: RuntimeV2Host,
  rt: NodeRT,
  edgeId: string,
  content: string,
  fromEntry: number,
  attachments?: MediaAttachment[],
  extra?: { dataType?: PortDataType; bundleItems?: BundleItem[] },
): void {
  const edge = host.plan.edges[edgeId];
  if (!edge) return;
  const target = host.nodes.get(edge.to);
  if (!target) return;
  if (target.status === "pruned") return;
  if (target.status === "skipped") {
    if (edge.kind !== "error") return;
    // 纵深防线：error 边投递允许复活已被条件分支标 skipped 的兜底目标。
    target.status = "idle";
    target.deadIncoming.delete(edgeId);
  }
  if (target.status === "complete") {
    host.emit("late_delivery", target.plan.uid, edgeId, {
      from: rt.plan.uid,
      kind: edge.kind,
    });
    return;
  }
  target.pending.set(edgeId, {
    fromNodeUid: rt.plan.uid,
    fromEntry,
    edgeKind: edge.kind,
    content,
    ...(attachments && attachments.length > 0 ? { attachments } : {}),
    ...(extra?.dataType !== undefined ? { dataType: extra.dataType } : {}),
    ...(extra?.bundleItems && extra.bundleItems.length > 0
      ? { bundleItems: extra.bundleItems }
      : {}),
  });
}

export function finalizeUndemanded(host: RuntimeV2Host): void {
  for (const rt of host.nodes.values()) {
    if (rt.status !== "idle" && rt.status !== "running") continue;
    if (!rt.demanded) {
      rt.status = "skipped";
      host.emit("node_skipped", rt.plan.uid, undefined, { reason: "not_demanded" });
      propagateDead(host, rt);
      continue;
    }
    const live = rt.plan.barrierIncoming.filter((edgeId) => !rt.deadIncoming.has(edgeId));
    const allDead =
      rt.plan.barrierIncoming.length > 0 && live.length === 0 && rt.pending.size === 0;
    if (allDead) {
      rt.status = "skipped";
      host.emit("node_skipped", rt.plan.uid, undefined, {
        reason: "all_incoming_branches_unmatched",
      });
      propagateDead(host, rt);
      continue;
    }
    if (hasFailedUpstream(host, rt)) {
      rt.status = "skipped";
      host.emit("node_skipped", rt.plan.uid, undefined, { reason: "upstream_failed" });
    }
  }
}

function hasFailedUpstream(host: RuntimeV2Host, rt: NodeRT): boolean {
  for (const edgeId of rt.plan.incoming) {
    const edge = host.plan.edges[edgeId];
    if (!edge) continue;
    if (host.nodes.get(edge.from)?.status === "failed") return true;
  }
  return false;
}

export function resolveFinalOutcome(host: RuntimeV2Host): {
  status: "completed" | "failed" | "blocked" | "cancelled";
  finalReason: RunFinalReason;
  demandedSinks: string[];
  completedSinks: string[];
} {
  const activeSinks: NodeRT[] = [];
  for (const uid of host.plan.topoOrder) {
    const rt = host.nodes.get(uid);
    if (rt && rt.plan.primitive === "sink" && rt.status !== "pruned") {
      activeSinks.push(rt);
    }
  }
  const explicitlyDemanded = activeSinks.filter((rt) => rt.demanded);
  // 若图里存在未裁剪的 sink 但全在未命中专属分支上（explicitlyDemanded 为空），
  // 仍把全部未裁剪 sink 视为期望交付物，防止「条件全不命中→全 skipped 误报 completed」。
  const effectiveSinks = explicitlyDemanded.length > 0 ? explicitlyDemanded : activeSinks;
  const demandedSinks = effectiveSinks.map((rt) => rt.plan.uid);
  const completedSinks = effectiveSinks
    .filter((rt) => rt.status === "complete" && host.outputs[rt.plan.uid] !== undefined)
    .map((rt) => rt.plan.uid);

  if (host.cancelled) {
    if (host.cancelReason === "stopped_by_user") {
      return { status: "completed", finalReason: "stopped_by_user", demandedSinks, completedSinks };
    }
    return { status: "cancelled", finalReason: "cancelled", demandedSinks, completedSinks };
  }
  const statuses = [...host.nodes.values()].map((rt) => rt.status);
  if (statuses.includes("failed")) {
    return { status: "failed", finalReason: "node_failed", demandedSinks, completedSinks };
  }
  if (statuses.includes("running") || statuses.includes("idle")) {
    return { status: "blocked", finalReason: "blocked_no_ready", demandedSinks, completedSinks };
  }
  if (demandedSinks.length === 0) {
    return { status: "completed", finalReason: "ok", demandedSinks, completedSinks };
  }
  if (demandedSinks.length > 0 && completedSinks.length === 0) {
    return {
      status: "blocked",
      finalReason: "blocked_no_sink_output",
      demandedSinks,
      completedSinks,
    };
  }
  return { status: "completed", finalReason: "ok", demandedSinks, completedSinks };
}
