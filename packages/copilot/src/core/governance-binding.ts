/**
 * @calcite/copilot/core —— 线程治理绑定辅助（工作探测 / 延后标记）。
 *
 * 从 assistant-service.ts 拆分而来（U06 · AG-06）。
 */
import { canonicalDeepEqual } from "@calcite/contract";
import { readGovernanceView, scopeGovernanceView, type AssistantGovernanceClaim } from "../governance-tools.ts";
import type { GovernanceBinding } from "./assistant-types.ts";

/** 只按本会话端点的视角判断是否有可推进的治理工作；避免空领取烧掉 idleTurns。 */
export async function hasGovernanceWork(binding: GovernanceBinding): Promise<boolean> {
  const full = await readGovernanceView(binding.host);
  const scoped = scopeGovernanceView(full, binding.host.endpoint);
  const endpoint = binding.host.endpoint;
  if (
    scoped.requests.some(
      (record) =>
        record.state === "pending" &&
        record.recipient !== "user" &&
        canonicalDeepEqual(record.recipient, endpoint),
    )
  ) {
    return true;
  }
  if (
    scoped.children.some(
      (entry) => entry.order.status === "awaiting_review" && entry.order.activeReportId !== undefined,
    )
  ) {
    return true;
  }
  if (
    scoped.roots.some(
      (entry) =>
        entry.order.status === "awaiting_review" &&
        canonicalDeepEqual(entry.order.issuer, endpoint) &&
        !canonicalDeepEqual(entry.order.assignee, endpoint),
    )
  ) {
    return true;
  }
  return scoped.roots.some(({ order, steps }) => {
    if (!canonicalDeepEqual(order.assignee, endpoint)) return false;
    if (order.status === "issued") return true;
    if (order.status !== "running" || (order.hold && order.hold !== "waiting")) return false;
    return steps.some((step) => step.status === "ready") || !steps.some((step) => step.status === "running");
  });
}

/** 标记治理回合因用户对话延后；没有宿主 meter 的直调路径仍以明确错误拒绝。 */
export function deferGovernanceClaim(claim: AssistantGovernanceClaim, reason: string): void {
  const meter = claim.meter as
    | (NonNullable<AssistantGovernanceClaim["meter"]> & {
        deferred?: boolean;
        deferReason?: string;
      })
    | undefined;
  if (meter !== undefined) {
    meter.deferred = true;
    meter.deferReason = reason;
    return;
  }
  throw new Error(reason);
}
