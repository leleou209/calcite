/**
 * G22 · 工作台接线纯逻辑（零 DOM / 零 React）。
 *
 * 只做三件事：
 *  - 把当前画布（根图 + 活跃分支）换算成治理域；
 *  - 用 G19 的事件判定收敛 governance_changed：按域丢弃、按序号丢弃重复、
 *    序号跳跃时要求一次全量核对；
 *  - 右侧停靠一次只开一个（治理面板与 AI 助手互斥）。
 */
import type { Governance } from "@calcite/contract";
import type {
  GovernanceLiveSnapshot,
  GovernanceStreamEventLike,
  LiveCommanderState,
  LiveCommanderStatus,
} from "../store/server-truth.ts";
import {
  classifyGovernanceChangedEvent,
  createGovernanceViewState,
  type GovernanceChangedEvent,
} from "./governance-view.ts";

export interface GovernanceEventCursor {
  domain: Governance.Domain | null;
  seq: number;
}

export function createGovernanceEventCursor(
  domain: Governance.Domain | null = null,
): GovernanceEventCursor {
  return { domain, seq: 0 };
}

/** 画布根图 + 活跃分支 → 治理域；缺少图时返回 null（面板不打开）。 */
export function governanceDomainForCanvas(
  activeGraphId: string | null | undefined,
  activeBranchId: string | null | undefined,
): Governance.Domain | null {
  const rootGraphId = typeof activeGraphId === "string" ? activeGraphId.trim() : "";
  if (!rootGraphId) return null;
  const branchId = typeof activeBranchId === "string" && activeBranchId.trim().length > 0
    ? activeBranchId.trim()
    : "main";
  return { rootGraphId, branchId };
}

export type GovernanceEventAction = "refresh" | "resync" | "drop_domain" | "drop_duplicate";

export interface GovernanceEventReduction {
  cursor: GovernanceEventCursor;
  action: GovernanceEventAction;
}

/**
 * governance_changed 只携带域 / seq / orderId / revision：
 *  - 其他域：丢弃，绝不污染当前面板；
 *  - 同域旧序号：丢弃（重复广播/自己的回声）；
 *  - 序号跳跃：仍刷新，但标记 resync，由面板重取第一页；
 *  - 正常递增：刷新当前视图（不清空选择，保留未提交输入）。
 */
export function reduceGovernanceChangedEvent(
  cursor: GovernanceEventCursor,
  activeDomain: Governance.Domain | null,
  event: GovernanceChangedEvent,
): GovernanceEventReduction {
  if (activeDomain === null) return { cursor, action: "drop_domain" };
  const state = {
    ...createGovernanceViewState(activeDomain),
    lastAcceptedSeq: cursor.seq,
  };
  const decision = classifyGovernanceChangedEvent(state, event);
  if (decision === "drop_domain") return { cursor, action: "drop_domain" };
  if (decision === "drop_duplicate") return { cursor, action: "drop_duplicate" };
  // apply / resync 都要求服务端事实重新对账；resync 额外要求从第一页全量核对。
  const seq = Number.isSafeInteger(event.seq) && event.seq > cursor.seq ? event.seq : cursor.seq;
  return {
    cursor: { domain: { ...activeDomain }, seq },
    action: decision === "resync" ? "resync" : "refresh",
  };
}

export interface GovernanceDockState {
  governanceOpen: boolean;
  assistantOpen: boolean;
}

/** 打开治理面板会收起 AI 助手；关闭保持另一侧不变。 */
export function toggleGovernanceDock(state: GovernanceDockState): GovernanceDockState {
  const next = !state.governanceOpen;
  return {
    governanceOpen: next,
    assistantOpen: next ? false : state.assistantOpen,
  };
}

/** 打开 AI 助手会收起治理面板。 */
export function toggleAssistantDock(state: GovernanceDockState): GovernanceDockState {
  const next = !state.assistantOpen;
  return {
    governanceOpen: next ? false : state.governanceOpen,
    assistantOpen: next,
  };
}

/** 治理叠加层只在根图可见（面板展开或存在活跃治理任务时）；室内视图不画跨区管理线。 */
export function governanceOverlayVisible(input: {
  panelOpen: boolean;
  chamberPath: readonly string[];
  hasActiveGovernanceOrders?: boolean;
}): boolean {
  return (input.panelOpen || input.hasActiveGovernanceOrders === true) && input.chamberPath.length === 0;
}

/** 叠加层激活时抑制 built.scopes 指挥官虚线包络，避免两层辖区包络重叠渲染。 */
export function shouldRenderBuiltCommanderScopes(governanceOverlay: boolean | undefined): boolean {
  return !governanceOverlay;
}

const ACTIVE_GOVERNANCE_ORDER_STATUSES = new Set(["issued", "running", "awaiting_review"]);
const LIVE_ACTIVE_TOOL_TTL_MS = 60_000;

function orderPriorityRank(order: Governance.Order): number {
  switch (order.status) {
    case "running":
      return 4;
    case "awaiting_review":
      return 3;
    case "issued":
      return 2;
    case "accepted":
      return 1;
    default:
      return 0;
  }
}

/** 将 `governance.view` 轻量投影为 Layer A 实时治理摘要（纯函数，可直接单测）。 */
export function summarizeGovernanceViewToLiveSnapshot(
  view: Governance.View | null | undefined,
  prevCommanders: Readonly<Record<string, LiveCommanderState>> = {},
  now: number = Date.now(),
): GovernanceLiveSnapshot {
  const orders = Array.isArray(view?.orders) ? view.orders : [];
  const ordersById = new Map(orders.map((order) => [order.id, order]));
  const pendingReviewOrderIds = new Set<string>();
  for (const item of view?.pending ?? []) {
    const order = ordersById.get(item.orderId);
    if (!order || order.status !== "awaiting_review") continue;
    if (!order.activeReportId || order.activeReportId !== item.report.id) continue;
    if (item.report.orderId !== item.orderId) continue;
    pendingReviewOrderIds.add(order.id);
  }
  const userPendingRequestCount = (view?.requests ?? []).filter(
    (req) => req.state === "pending" && req.recipient === "user",
  ).length;
  const governancePendingCount = pendingReviewOrderIds.size + userPendingRequestCount;
  const governanceActiveCount = orders.filter((order) =>
    ACTIVE_GOVERNANCE_ORDER_STATUSES.has(order.status),
  ).length;

  const bestOrderByNode = new Map<string, Governance.Order>();
  for (const order of orders) {
    if (order.assignee.kind !== "commander" || !order.assignee.nodeUid) continue;
    const uid = order.assignee.nodeUid;
    const current = bestOrderByNode.get(uid);
    if (!current) {
      bestOrderByNode.set(uid, order);
      continue;
    }
    const nextRank = orderPriorityRank(order);
    const curRank = orderPriorityRank(current);
    if (nextRank > curRank || (nextRank === curRank && order.revision >= current.revision)) {
      bestOrderByNode.set(uid, order);
    }
  }

  const liveCommanderStates: Record<string, LiveCommanderState> = {};
  for (const [uid, order] of bestOrderByNode.entries()) {
    const steps = (view?.stepsByOrder?.[order.id] ?? []).filter((step) => step.status !== "void");
    const goals = (view?.goalsByOrder?.[order.id] ?? []).filter((goal) => goal.status !== "void");
    let progressLabel: string | undefined;
    if (steps.length > 0) {
      const acceptedCount = steps.filter((step) => step.status === "accepted").length;
      progressLabel = `${acceptedCount}/${steps.length}`;
    } else if (goals.length > 0) {
      const doneGoals = goals.filter((goal) => goal.status === "done").length;
      progressLabel = `${doneGoals}/${goals.length}`;
    }
    const pendingReview = pendingReviewOrderIds.has(order.id);
    const prev = prevCommanders[uid];
    const hasFreshTool = Boolean(
      prev &&
        prev.orderId === order.id &&
        prev.activeTool &&
        now - prev.updatedAt < LIVE_ACTIVE_TOOL_TTL_MS,
    );
    let status: LiveCommanderStatus;
    if (order.status === "accepted") {
      status = "done";
    } else if (order.status === "cancelled" || order.status === "superseded") {
      status = "idle";
    } else if (order.status === "awaiting_review") {
      status = "awaiting_review";
    } else if (order.hold === "blocked" || order.hold === "budget") {
      status = "blocked";
    } else if (order.hold === "waiting" || order.hold === "paused") {
      status = "waiting";
    } else if (order.status === "issued") {
      status = "planning";
    } else {
      status = steps.length === 0 && !hasFreshTool ? "planning" : "working";
    }
    const canKeepTool = (status === "working" || status === "planning") && hasFreshTool;
    liveCommanderStates[uid] = {
      orderId: order.id,
      status,
      ...(canKeepTool && prev?.activeTool ? { activeTool: prev.activeTool } : {}),
      ...(progressLabel ? { progressLabel } : {}),
      ...(pendingReview ? { pendingReview: true } : {}),
      updatedAt: canKeepTool && prev ? Math.max(prev.updatedAt, now) : now,
    };
  }

  return {
    governancePendingCount,
    governanceActiveCount,
    liveCommanderStates,
  };
}

/** 瞬时治理事件纯归约器：仅返回变更后的指挥官状态条目（不碰图拓扑）。 */
export function reduceGovernanceStreamEvent(params: {
  activeGraphId: string | null;
  activeBranchId: string | null;
  prevStates: Readonly<Record<string, LiveCommanderState>>;
  event: GovernanceStreamEventLike;
}): { nodeUid: string; entry: LiveCommanderState; coalesce: boolean } | null {
  const { activeGraphId, activeBranchId, prevStates, event } = params;
  const data = event.data;
  if (!data || typeof data !== "object") return null;
  const rootGraphId = typeof data.rootGraphId === "string" ? data.rootGraphId : "";
  const branchId = typeof data.branchId === "string" ? data.branchId : "";
  if (rootGraphId && activeGraphId && rootGraphId !== activeGraphId) return null;
  if (branchId && activeBranchId && branchId !== activeBranchId) return null;

  const actor =
    data.actor && typeof data.actor === "object"
      ? (data.actor as Record<string, unknown>)
      : null;
  const nodeUid =
    (actor?.kind === "commander" && typeof actor.nodeUid === "string" && actor.nodeUid.trim()) ||
    (typeof data.nodeUid === "string" && data.nodeUid.trim()) ||
    (typeof data.commanderUid === "string" && data.commanderUid.trim()) ||
    "";
  if (!nodeUid) return null;

  const prev = prevStates[nodeUid];
  const orderId = (typeof data.orderId === "string" && data.orderId.trim()) || prev?.orderId || "";
  const sameOrder = Boolean(prev && prev.orderId === orderId);
  const updatedAt =
    typeof data.at === "number"
      ? data.at
      : typeof event.timestamp === "number"
        ? event.timestamp
        : Date.now();
  const preservedProgress = sameOrder ? prev?.progressLabel : undefined;

  switch (event.type) {
    case "governance_turn_started":
      return {
        nodeUid,
        coalesce: false,
        entry: {
          orderId,
          status: "working",
          ...(preservedProgress ? { progressLabel: preservedProgress } : {}),
          pendingReview: false,
          updatedAt,
        },
      };
    case "governance_turn_delta":
      return {
        nodeUid,
        coalesce: true,
        entry: {
          orderId,
          status: sameOrder && prev?.status === "planning" ? "planning" : "working",
          ...(sameOrder && prev?.activeTool ? { activeTool: prev.activeTool } : {}),
          ...(preservedProgress ? { progressLabel: preservedProgress } : {}),
          ...(sameOrder && prev?.pendingReview ? { pendingReview: true } : {}),
          updatedAt,
        },
      };
    case "governance_tool_call": {
      const toolName =
        (typeof data.toolName === "string" && data.toolName.trim()) ||
        (typeof data.tool === "string" && data.tool.trim()) ||
        undefined;
      const phase = data.phase === "end" ? "end" : "start";
      if (phase === "end") {
        return {
          nodeUid,
          coalesce: false,
          entry: {
            orderId,
            status: sameOrder && prev ? prev.status : "working",
            ...(preservedProgress ? { progressLabel: preservedProgress } : {}),
            ...(sameOrder && prev?.pendingReview ? { pendingReview: true } : {}),
            updatedAt,
          },
        };
      }
      return {
        nodeUid,
        coalesce: false,
        entry: {
          orderId,
          status: toolName === "updatePlan" ? "planning" : "working",
          ...(toolName ? { activeTool: toolName } : {}),
          ...(preservedProgress ? { progressLabel: preservedProgress } : {}),
          pendingReview: false,
          updatedAt,
        },
      };
    }
    case "governance_turn_finished": {
      const outcome = typeof data.outcome === "string" ? data.outcome.toLowerCase() : "";
      let status: LiveCommanderStatus = "waiting";
      let pendingReview = false;
      if (
        outcome === "blocked" ||
        outcome === "error" ||
        outcome === "failed" ||
        outcome === "aborted" ||
        outcome === "timeout"
      ) {
        status = "blocked";
      } else if (outcome === "awaiting_review" || outcome === "reported") {
        status = "awaiting_review";
        pendingReview = true;
      } else if (outcome === "done" || outcome === "accepted" || outcome === "completed") {
        status = "done";
      }
      return {
        nodeUid,
        coalesce: false,
        entry: {
          orderId,
          status,
          ...(preservedProgress ? { progressLabel: preservedProgress } : {}),
          ...(pendingReview ? { pendingReview: true } : {}),
          updatedAt,
        },
      };
    }
    case "governance_stall_warning":
      return {
        nodeUid,
        coalesce: false,
        entry: {
          orderId,
          status: "blocked",
          ...(preservedProgress ? { progressLabel: preservedProgress } : {}),
          updatedAt,
        },
      };
    default:
      return null;
  }
}
