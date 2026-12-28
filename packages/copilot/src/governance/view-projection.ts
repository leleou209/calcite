/**
 * @calcite/copilot —— 治理视图裁剪与分页读取。
 */
import { canonicalDeepEqual, type Governance as G } from "@calcite/contract";
import type {
  AssistantGovernanceActiveRoot,
  AssistantGovernanceHost,
  AssistantGovernanceRootView,
  AssistantGovernanceScopedView,
  GovernanceAcceptedWork,
  GovernanceChildReportEvidence,
} from "./types.ts";
import { fail } from "./validators.ts";

export function sameEndpoint(a: G.Endpoint | "user", b: G.Endpoint | "user"): boolean {
  if (a === "user" || b === "user") return a === b;
  return canonicalDeepEqual(a, b);
}

export function endpointLabel(endpoint: G.Endpoint | "user"): string {
  if (endpoint === "user") return "user";
  return endpoint.kind === "assistant"
    ? `assistant:${endpoint.threadId}`
    : `commander:${endpoint.nodeUid}`;
}

export async function activeRootsOf(host: AssistantGovernanceHost): Promise<AssistantGovernanceActiveRoot[]> {
  if (host.listActiveRoots) return await host.listActiveRoots();
  try {
    const full = await host.view({ limit: 200 });
    const scoped = scopeGovernanceView(full, host.endpoint);
    return scoped.roots
      .filter(({ order }) => ["issued", "running", "awaiting_review"].includes(order.status))
      .map(({ order }) => ({
        orderId: order.id,
        revision: order.revision,
        status: order.status,
        objective: order.objective,
        criteria: order.criteria,
        deadlineMs: order.deadlineMs,
        ...(order.activeReportId !== undefined ? { activeReportId: order.activeReportId } : {}),
        ...(order.hold !== undefined ? { hold: order.hold } : {}),
        ...(order.requirements?.length ? { requirements: order.requirements } : {}),
      }));
  } catch {
    return [];
  }
}

type ExtendedView = G.View & {
  acceptedWorkByOrder?: Record<string, { runs?: string[]; childReports?: string[] }>;
  reviewEvidenceByOrder?: Record<string, GovernanceChildReportEvidence>;
};

/** 只暴露本会话签发/受理的根任务及其后代，绝不把其他会话的任务投影给模型。 */
export function scopeGovernanceView(view: G.View, endpoint: G.Endpoint): AssistantGovernanceScopedView {
  const orders = view.orders ?? [];
  const visible = new Set<string>();
  const roots: G.Order[] = [];
  for (const order of orders) {
    if (order.parent) continue;
    if (sameEndpoint(order.issuer, endpoint) || sameEndpoint(order.assignee, endpoint)) {
      visible.add(order.id);
      roots.push(order);
    }
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const order of orders) {
      if (order.parent && visible.has(order.parent.orderId) && !visible.has(order.id)) {
        visible.add(order.id);
        changed = true;
      }
    }
  }
  const detail = (order: G.Order): AssistantGovernanceRootView => ({
    order,
    goals: (view.goalsByOrder?.[order.id] ?? []).map((goal) => structuredClone(goal)),
    steps: (view.stepsByOrder?.[order.id] ?? []).map((step) => structuredClone(step)),
  });
  const members = (view.members ?? []).filter(
    (member) => member.owner?.kind === "assistant" && member.active !== false,
  );
  const ext = view as ExtendedView;
  const acceptedWorkByOrder: Record<string, GovernanceAcceptedWork> = {};
  for (const orderId of visible) {
    const runs = new Set(ext.acceptedWorkByOrder?.[orderId]?.runs ?? []);
    for (const step of view.stepsByOrder?.[orderId] ?? []) {
      if (step.status === "accepted" && step.execution?.kind === "run") runs.add(step.execution.runId);
    }
    const childReports = [...new Set(ext.acceptedWorkByOrder?.[orderId]?.childReports ?? [])];
    if (runs.size || childReports.length) {
      acceptedWorkByOrder[orderId] = { runs: [...runs], childReports };
    }
  }
  const reviewEvidenceByOrder: Record<string, GovernanceChildReportEvidence> = {};
  for (const orderId of visible) {
    const evidence = ext.reviewEvidenceByOrder?.[orderId];
    if (evidence) reviewEvidenceByOrder[orderId] = structuredClone(evidence);
  }
  const boardMessages = Array.isArray(view.boardMessages)
    ? view.boardMessages.slice(-30).map((m) => structuredClone(m))
    : undefined;
  const delegationAuditByOrder: Record<string, unknown> = {};
  if (view.delegationAuditByOrder && typeof view.delegationAuditByOrder === "object") {
    for (const orderId of visible) {
      if (orderId in view.delegationAuditByOrder) {
        delegationAuditByOrder[orderId] = structuredClone(view.delegationAuditByOrder[orderId]);
      }
    }
  }
  const missionCabinetsByOrder: Record<string, G.MissionCabinetInfo> = {};
  if (view.missionCabinetsByOrder && typeof view.missionCabinetsByOrder === "object") {
    for (const orderId of visible) {
      const cab = view.missionCabinetsByOrder[orderId];
      if (cab) missionCabinetsByOrder[orderId] = structuredClone(cab);
    }
  }
  const missionCabinet =
    view.missionCabinet && (!view.missionCabinet.orderId || visible.has(view.missionCabinet.orderId))
      ? structuredClone(view.missionCabinet)
      : roots.length > 0 && missionCabinetsByOrder[roots[0]!.id]
        ? structuredClone(missionCabinetsByOrder[roots[0]!.id]!)
        : undefined;
  const ephemeralWorkers = Array.isArray(view.ephemeralWorkers)
    ? view.ephemeralWorkers.filter((w) => visible.has(w.orderId)).map((w) => structuredClone(w))
    : undefined;
  const orderCostByOrder: Record<string, G.OrderCostSummary> = {};
  if (view.orderCostByOrder && typeof view.orderCostByOrder === "object") {
    for (const orderId of visible) {
      const cost = view.orderCostByOrder[orderId];
      if (cost) orderCostByOrder[orderId] = structuredClone(cost);
    }
  }
  return {
    domain: { rootGraphId: endpoint.rootGraphId, branchId: endpoint.branchId },
    endpoint,
    roots: roots.map(detail),
    children: orders.filter((order) => order.parent && visible.has(order.id)).map(detail),
    pending: (view.pending ?? []).filter((item) => visible.has(item.orderId)).map((item) => ({
      orderId: item.orderId,
      report: structuredClone(item.report),
    })),
    requests: (view.requests ?? [])
      .filter((record) => visible.has(record.orderId) ||
        record.recipient !== "user" && sameEndpoint(record.recipient, endpoint))
      .map((record) => structuredClone(record)),
    balances: (view.balances ?? []).filter((balance) => visible.has(balance.orderId))
      .map((balance) => structuredClone(balance)),
    policies: Object.fromEntries(
      Object.entries(view.policies ?? {}).filter(([orderId]) => visible.has(orderId)).map(([orderId, policy]) => [
        orderId,
        structuredClone(policy),
      ]),
    ),
    members: members.map((member) => structuredClone(member)),
    acceptedWorkByOrder,
    reviewEvidenceByOrder,
    ...(view.threads ? { threads: view.threads.filter((t) => visible.has(t.orderId)).map((t) => structuredClone(t)) } : {}),
    ...(boardMessages !== undefined ? { boardMessages } : {}),
    ...(Object.keys(delegationAuditByOrder).length > 0 ? { delegationAuditByOrder } : {}),
    ...(missionCabinet !== undefined ? { missionCabinet } : {}),
    ...(Object.keys(missionCabinetsByOrder).length > 0 ? { missionCabinetsByOrder } : {}),
    ...(ephemeralWorkers !== undefined ? { ephemeralWorkers } : {}),
    ...(view.orderWorktreeSummary !== undefined ? { orderWorktreeSummary: structuredClone(view.orderWorktreeSummary) } : {}),
    ...(Object.keys(orderCostByOrder).length > 0 ? { orderCostByOrder } : {}),
  };
}

/** 分页读取完整视图；上限 10 页，避免宿主返回异常游标时死循环。 */
export async function readGovernanceView(host: AssistantGovernanceHost): Promise<G.View> {
  let cursor: string | undefined;
  let merged: ExtendedView | undefined;
  for (let page = 0; page < 10; page++) {
    const current = (await host.view({ limit: 200, ...(cursor ? { cursor } : {}) })) as ExtendedView;
    if (!merged) {
      merged = {
        ...current,
        orders: [...current.orders],
        goalsByOrder: { ...current.goalsByOrder },
        stepsByOrder: { ...current.stepsByOrder },
        pending: [...current.pending],
        members: [...current.members],
        requests: [...current.requests],
        balances: [...current.balances],
        policies: { ...current.policies },
        previews: { ...current.previews },
        ...(current.threads ? { threads: [...current.threads] } : {}),
        acceptedWorkByOrder: { ...(current.acceptedWorkByOrder ?? {}) },
        reviewEvidenceByOrder: { ...(current.reviewEvidenceByOrder ?? {}) },
        ...(current.boardMessages !== undefined ? { boardMessages: [...current.boardMessages] } : {}),
        ...(current.delegationAuditByOrder ? { delegationAuditByOrder: { ...current.delegationAuditByOrder } } : {}),
        ...(current.missionCabinet ? { missionCabinet: structuredClone(current.missionCabinet) } : {}),
        ...(current.missionCabinetsByOrder ? { missionCabinetsByOrder: { ...current.missionCabinetsByOrder } } : {}),
        ...(current.ephemeralWorkers ? { ephemeralWorkers: [...current.ephemeralWorkers] } : {}),
        ...(current.orderWorktreeSummary !== undefined ? { orderWorktreeSummary: structuredClone(current.orderWorktreeSummary) } : {}),
        ...(current.orderCostByOrder ? { orderCostByOrder: { ...current.orderCostByOrder } } : {}),
      };
    } else {
      merged.orders.push(...current.orders);
      Object.assign(merged.goalsByOrder, current.goalsByOrder);
      Object.assign(merged.stepsByOrder, current.stepsByOrder);
      merged.pending.push(...current.pending);
      merged.members = current.members;
      merged.requests.push(...current.requests);
      merged.balances.push(...current.balances);
      Object.assign(merged.policies, current.policies);
      Object.assign(merged.previews, current.previews);
      if (current.threads?.length) {
        merged.threads = [...(merged.threads ?? []), ...current.threads];
      }
      Object.assign(merged.acceptedWorkByOrder ??= {}, current.acceptedWorkByOrder ?? {});
      Object.assign(merged.reviewEvidenceByOrder ??= {}, current.reviewEvidenceByOrder ?? {});
      if (current.boardMessages !== undefined) merged.boardMessages = [...current.boardMessages];
      if (current.delegationAuditByOrder) {
        Object.assign(merged.delegationAuditByOrder ??= {}, current.delegationAuditByOrder);
      }
      if (current.missionCabinet) merged.missionCabinet = structuredClone(current.missionCabinet);
      if (current.missionCabinetsByOrder) {
        Object.assign(merged.missionCabinetsByOrder ??= {}, current.missionCabinetsByOrder);
      }
      if (current.ephemeralWorkers) merged.ephemeralWorkers = [...current.ephemeralWorkers];
      if (current.orderWorktreeSummary !== undefined) {
        merged.orderWorktreeSummary = structuredClone(current.orderWorktreeSummary);
      }
      if (current.orderCostByOrder) {
        Object.assign(merged.orderCostByOrder ??= {}, current.orderCostByOrder);
      }
      merged.seq = current.seq;
    }
    if (!current.nextCursor) break;
    cursor = current.nextCursor;
  }
  if (!merged) fail("治理视图不可读");
  return merged;
}
