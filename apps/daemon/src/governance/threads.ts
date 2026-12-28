import { effectiveReportKind, type Governance as G } from "@calcite/contract";
import type { Projection } from "./store.ts";

export interface ReturnedEscalation {
  fromOrderId: string;
  threadId: string;
  sourceKind: "report" | "request";
  sourceId: string;
  answer: string;
  childOrderId: string;
  childThreadId?: string;
  childReportId?: string;
  childRequestId?: string;
  references?: G.TaskReference[];
}

function decisionSummary(decision: G.Decision): string {
  if (decision.kind === "accept") return decision.reason?.trim() || "accepted";
  return decision.reason.trim();
}

function reportStatus(state: Projection, report: G.Report): G.DiscussionThread["status"] {
  if (effectiveReportKind(report) === "progress") return "closed";
  const decision = state.rulings?.get(report.id)?.at(-1)?.decision;
  if (!decision) return "open";
  if (decision.kind === "hold_escalated") return "escalated";
  return decision.kind === "accept" || decision.kind === "acknowledge" ? "closed" : "answered";
}

function threadOf(report: G.Report) {
  return report.threadId?.trim() || report.id;
}

/** Only an unanswered question in the current attempt can receive an escalation reply. */
function waiting(state: Projection, report: G.Report) {
  const child = state.orders.get(report.orderId)?.order;
  if (child?.attempt !== report.attempt || child.status !== "running" || report.final) return false;
  const status = reportStatus(state, report);
  return status === "open" || status === "escalated";
}

/** Pin shorthand links before committing so later questions cannot retarget them. */
export function pinEscalation(state: Projection, parentId: string, link: G.EscalationLink): G.EscalationLink {
  if (state.orders.get(link.orderId)?.order.parent?.orderId !== parentId) {
    throw new Error("escalatedFrom 必须指向本任务的直属子任务");
  }
  if (link.requestId) {
    const request = state.requests.get(link.requestId);
    if (request?.orderId !== link.orderId || request.state !== "pending" ||
        request.attempt !== state.orders.get(link.orderId)?.order.attempt || link.reportId) {
      throw new Error("请关联直属子任务当前待处理的申请");
    }
    return link;
  }
  const candidates = [...state.reports.values()].filter(r => r.orderId === link.orderId &&
    (!link.reportId || r.id === link.reportId) && (!link.threadId || threadOf(r) === link.threadId) && waiting(state,r));
  if (candidates.length !== 1) throw new Error("请从直属子任务待答复的问题中选择唯一的报告 ID");
  const report = candidates[0]!;
  return {...link, threadId:threadOf(report), reportId:report.id};
}

function reportEntry(report: G.Report): Extract<G.ThreadEntry, { kind: "report" }> {
  return {
    kind: "report",
    id: report.id,
    seq: report.seq,
    atRevision: report.basedOnRevision,
    reportKind: effectiveReportKind(report),
    summary: report.summary,
    ...(report.stepId ? { stepId: report.stepId } : {}),
    ...(report.inReplyTo ? { inReplyTo: report.inReplyTo } : {}),
    ...(report.references?.length ? { references: structuredClone(report.references) } : {}),
    proofsCount: report.proofs.length,
    ...(report.escalatedFrom ? { escalatedFrom: structuredClone(report.escalatedFrom) } : {}),
  };
}

/** History is grouped by order, attempt and topic. Progress never settles another report. */
export function deriveThreads(
  state: Projection,
  options?: { orderIds?: ReadonlySet<string> },
): G.DiscussionThread[] {
  if (!state.reports) return [];
  const byKey = new Map<string, G.Report[]>();
  for (const report of state.reports.values()) {
    if (options?.orderIds && !options.orderIds.has(report.orderId)) continue;
    const threadId = report.threadId?.trim() || report.id;
    const key = JSON.stringify([report.orderId, report.attempt, threadId]);
    const list = byKey.get(key) ?? [];
    list.push(report);
    byKey.set(key, list);
  }

  const threads: G.DiscussionThread[] = [];
  for (const list of byKey.values()) {
    list.sort((a, b) => a.seq - b.seq || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const first = list[0]!;
    const latest = list.findLast(r => reportStatus(state,r) === "open")
      ?? list.findLast(r => reportStatus(state,r) === "escalated")
      ?? list.findLast(r => effectiveReportKind(r) !== "progress")
      ?? list[list.length - 1]!;
    const threadId = first.threadId?.trim() || first.id;
    const entries: G.ThreadEntry[] = [];
    const {stepId, escalatedFrom} = latest;
    for (const report of list) {
      entries.push(reportEntry(report));
      const rulings = state.rulings?.get(report.id) ?? [];
      for (const ruling of rulings) {
        entries.push({
          kind: "ruling",
          reportId: report.id,
          decision: structuredClone(ruling.decision),
        });
      }
    }

    const status = reportStatus(state, latest);

    threads.push({
      threadId,
      orderId: first.orderId,
      attempt: latest.attempt,
      latestKind: effectiveReportKind(latest),
      ...(stepId ? { stepId } : {}),
      latestReportId: latest.id,
      latestReportSeq: latest.seq,
      status,
      ...(escalatedFrom ? { escalatedFrom } : {}),
      entries,
    });
  }

  threads.sort((a, b) =>
    a.orderId < b.orderId ? -1 : a.orderId > b.orderId ? 1 : a.latestReportSeq - b.latestReportSeq,
  );
  return threads;
}

/** 直属下级等待当前订单批阅或答复的活跃线程（proposal / help / milestone / final）。 */
export function pendingChildThreadsFor(state: Projection, parentOrderId: string): G.DiscussionThread[] {
  const pending: G.DiscussionThread[] = [];
  // The scheduler also calls this on idle ticks. Only copy attachments for actionable items.
  for (const report of state.reports?.values() ?? []) {
    const child = state.orders.get(report.orderId)?.order;
    if (child?.parent?.orderId !== parentOrderId || child.attempt !== report.attempt) continue;
    if (report.final
      ? child.status !== "awaiting_review" || child.activeReportId !== report.id
      : child.status !== "running") continue;
    if (reportStatus(state, report) !== "open") continue;
    const entry = reportEntry(report);
    pending.push({
      orderId: report.orderId, attempt: report.attempt, threadId: threadOf(report),
      latestReportId: entry.id, latestReportSeq: entry.seq, latestKind: entry.reportKind, status: "open",
      ...(entry.stepId ? { stepId: entry.stepId } : {}),
      ...(entry.escalatedFrom ? { escalatedFrom: entry.escalatedFrom } : {}),
      entries: [entry],
    });
  }
  return pending.sort((a, b) => a.latestReportSeq - b.latestReportSeq);
}

export function returnedEscalationsFor(state: Projection, orderId: string): ReturnedEscalation[] {
  const out: ReturnedEscalation[] = [];
  const attempt = state.orders.get(orderId)?.order.attempt;
  function append(link: G.EscalationLink, reply: Omit<ReturnedEscalation,"fromOrderId"|"childOrderId">) {
    const child = state.orders.get(link.orderId)?.order;
    if (child?.parent?.orderId !== orderId || child.status !== "running") return;
    if (link.requestId) {
      const request = state.requests?.get(link.requestId);
      if (request?.orderId !== child.id || request.attempt !== child.attempt || request.state !== "pending") return;
      out.push({...reply,fromOrderId:orderId,childOrderId:child.id,childRequestId:request.id});
      return;
    }
    // Legacy shorthand can only be recovered if the entire history is unambiguous.
    let report = link.reportId ? state.reports?.get(link.reportId) : undefined;
    if (!link.reportId) {
      const candidates = [...(state.reports?.values() ?? [])].filter(r => r.orderId === child.id &&
        (!link.threadId || threadOf(r) === link.threadId) && !r.final && effectiveReportKind(r) !== "progress");
      if (candidates.length === 1) report = candidates[0];
    }
    if (!report || report.orderId !== child.id || (link.threadId && threadOf(report) !== link.threadId) ||
        !waiting(state,report)) return;
    out.push({...reply,fromOrderId:orderId,childOrderId:child.id,childThreadId:threadOf(report),childReportId:report.id});
  }
  for (const report of state.reports?.values() ?? []) {
    if (report.orderId !== orderId || report.attempt !== attempt || !report.escalatedFrom) continue;
    const decision = state.rulings?.get(report.id)?.at(-1)?.decision;
    if (!decision || decision.kind === "hold_escalated") continue;
    append(report.escalatedFrom,{threadId:threadOf(report),sourceKind:"report",sourceId:report.id,
      answer:decisionSummary(decision),
      ...(decision.references?.length ? {references:structuredClone(decision.references)} : {})});
  }
  for (const req of state.requests?.values() ?? []) {
    if (req.orderId !== orderId || req.attempt !== attempt || req.input.kind !== "support" || !req.input.escalatedFrom) continue;
    if (!["approved","applied","rejected"].includes(req.state)) continue;
    const resolution = state.resolutions?.get(req.id);
    if (!resolution) continue;
    append(req.input.escalatedFrom,{threadId:req.input.threadId ?? req.id,sourceKind:"request",sourceId:req.id,
      answer:resolution.reason,
      ...(resolution.references?.length ? {references:structuredClone(resolution.references)} : {})});
  }
  return out;
}
