/**
 * 权属/指挥关系内核（与画布连线方向解耦）。
 *
 * - 连线只表示“有联系”；管辖/服从/监督/协作由 authority 元数据计算。
 * - 共享节点 owner 必须是所有共享者的共同上级（LCA）。
 * - 子流程/预制件/共享节点只有 AI 助手可主动创建，指挥官只能引用。
 */
import type { AuthorityConfig, AuthorityRole } from "../types.ts";

export type AuthorityRelation =
  | "监督"
  | "汇报"
  | "管辖"
  | "服从"
  | "协作"
  | "任务"
  | "调度"
  | "关联";

export function resolveAuthorityRelation(
  sourceAuthority: AuthorityConfig | undefined,
  targetAuthority: AuthorityConfig | undefined,
): AuthorityRelation {
  if (sourceAuthority?.role === "assistant" && targetAuthority?.role === "commander") return "监督";
  if (sourceAuthority?.role === "commander" && targetAuthority?.role === "assistant") return "汇报";
  if (sourceAuthority?.role === "supervisor" && targetAuthority?.role === "commander") return "汇报";
  if (sourceAuthority?.role === "commander" && targetAuthority?.role === "supervisor") return "任务";
  if (sourceAuthority?.role === "supervisor" && targetAuthority?.role === "worker") return "任务";
  if (sourceAuthority?.role === "worker" && targetAuthority?.role === "supervisor") return "汇报";
  if (sourceAuthority?.role === "supervisor" && targetAuthority?.role === "supervisor") return "协作";
  if (sourceAuthority?.role === "assistant" && targetAuthority?.role === "supervisor") return "调度";
  if (sourceAuthority?.role === "supervisor" && targetAuthority?.role === "assistant") return "汇报";
  if (sourceAuthority?.role === "commander" && targetAuthority?.role === "commander") {
    const sourceId = String(sourceAuthority.commanderId ?? "").trim();
    const targetId = String(targetAuthority.commanderId ?? "").trim();
    if (sourceId && targetAuthority.parentCommanderId?.trim() === sourceId) return "管辖";
    if (targetId && sourceAuthority.parentCommanderId?.trim() === targetId) return "服从";
    return "协作";
  }
  if (sourceAuthority?.role === "commander") return "任务";
  if (sourceAuthority?.role === "assistant") return "调度";
  return "关联";
}

export interface CommanderOwnershipSlot {
  commanderId: string;
  parentCommanderId?: string;
  level: number;
}

/** 从某指挥官向上追溯（含自身），遇到断链即停。 */
export function commanderAncestry(
  commanderId: string,
  slots: readonly CommanderOwnershipSlot[],
): string[] {
  const byId = new Map(slots.map((slot) => [slot.commanderId, slot]));
  const chain: string[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined = commanderId;
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    chain.push(cursor);
    cursor = byId.get(cursor)?.parentCommanderId?.trim() || undefined;
  }
  return chain;
}

/** 所有共享者的共同上级（LCA）；无共同上级返回 undefined。 */
export function sharedNodeOwner(
  sharerCommanderIds: readonly string[],
  slots: readonly CommanderOwnershipSlot[],
): string | undefined {
  const ids = sharerCommanderIds.map((id) => id.trim()).filter(Boolean);
  if (ids.length === 0) return undefined;
  const chains = ids.map((id) => commanderAncestry(id, slots));
  if (chains.some((chain) => chain.length === 0)) return undefined;
  const first = chains[0]!;
  for (const candidate of first) {
    if (chains.every((chain) => chain.includes(candidate))) return candidate;
  }
  return undefined;
}

/** 子流程/预制件主动创建权：仅 AI 助手。 */
export function canCreateChip(role: AuthorityRole | undefined): boolean {
  return role === "assistant";
}

/** 共享节点主动创建权：仅 AI 助手。 */
export function canCreateSharedNode(role: AuthorityRole | undefined): boolean {
  return role === "assistant";
}

/** 结构指挥权：只有 AI 助手与指挥官能生成/调整子节点；督工/worker 无主动性。 */
export function canCommandStructure(role: AuthorityRole | undefined): boolean {
  return role === "assistant" || role === "commander";
}

/** 共享节点写权：owner 可写，其余共享者只读/引用。 */
export function canWriteSharedNode(
  writerRole: AuthorityRole | undefined,
  writerCommanderId: string | undefined,
  ownerCommanderId: string | undefined,
): boolean {
  if (!ownerCommanderId) return false;
  if (writerRole === "assistant") return true;
  if (writerRole !== "commander") return false;
  return String(writerCommanderId ?? "").trim() === ownerCommanderId;
}

/**
 * AI 助手放置约束（指导文件）：
 * - 整条产线独一存在；
 * - 不能成为子流程成员（子流程内需要其能力时用监听器/控制器代理）。
 */
export function assistantPlacementError(input: {
  hasActiveAssistant: boolean;
  inChamber: boolean;
}): string | undefined {
  if (input.inChamber) return "AI 助手不能成为子流程成员；子流程内请使用监听器/控制器代理";
  if (input.hasActiveAssistant) return "AI 助手在整条产线独一存在，不能重复创建";
  return undefined;
}