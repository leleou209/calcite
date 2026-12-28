/**
 * @calcite/copilot/core —— 权限档位说明、模型覆写归一化、配额消息格式化与错误脱敏。
 *
 * 从 assistant-service.ts 拆分而来（U06 · AG-06）。
 */
import type { AssistantPermissionTier } from "../tools.ts";
import type { AssistantServiceOptions } from "./assistant-types.ts";

export function describePermissionTier(
  permissionTier: AssistantPermissionTier,
  readOnlySelectionDiscussion?: boolean,
): string {
  if (readOnlySelectionDiscussion) {
    return "只读讨论（annotated readonly）：本轮带结构化标注且未开启执行授权，严禁任何写操作、改图、提交提案或发起运行，仅依据用户提供的选区快照与只读查阅作答。";
  }
  if (permissionTier === "readonly") {
    return "只读顾问（readonly / read）：仅允许只读诊断、浏览与提交提案；严禁任何写操作、改图或发起运行。";
  }
  if (permissionTier === "autonomous") {
    return "自主模式（autonomous / auto）：可在小额预算内自主试跑与迭代草稿；闸门审批与产线版本保存/新建/克隆/另存预制件仍须用户确认 confirm=true。";
  }
  if (permissionTier === "bypass") {
    return "全自主模式（bypass）：允许端到端免确认执行受控领域写工具与审批流转；仍无任意 bash/write/edit，改图前仍须 validate_ops 与排版校验。";
  }
  if (permissionTier === "autorder") {
    return "监督扩散模式（autorder），可用动作以当前工具为准。";
  }
  return "副驾驶模式（copilot / byhelp，默认）：所有改图与写入均须用户明确确认后传 confirm=true；纯视觉排版与试运行受预算上限保护。";
}

export function normalizeModelOverride(
  raw?: string | { provider?: string; model?: string },
): { provider?: string; model?: string } | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const sep = trimmed.indexOf("::");
    if (sep > 0) {
      const provider = trimmed.slice(0, sep).trim();
      const model = trimmed.slice(sep + 2).trim();
      if (!provider && !model) return undefined;
      return { ...(provider ? { provider } : {}), ...(model ? { model } : {}) };
    }
    return { model: trimmed };
  }
  const provider = typeof raw.provider === "string" && raw.provider.trim() ? raw.provider.trim() : undefined;
  const rawModel = typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : undefined;
  if (!provider && rawModel && rawModel.includes("::")) {
    const sep = rawModel.indexOf("::");
    const p = rawModel.slice(0, sep).trim();
    const m = rawModel.slice(sep + 2).trim();
    if (!p && !m) return undefined;
    return { ...(p ? { provider: p } : {}), ...(m ? { model: m } : {}) };
  }
  if (!provider && !rawModel) return undefined;
  return { ...(provider ? { provider } : {}), ...(rawModel ? { model: rawModel } : {}) };
}

export function resolveAvailabilityContext(
  resolveQuotaContext: AssistantServiceOptions["resolveQuotaContext"],
  override?: { provider?: string; model?: string },
): { providerId: string; modelId?: string; accountId?: string; credentialFingerprint?: string } | undefined {
  const resolved = resolveQuotaContext?.(override);
  if (resolved?.providerId && resolved.providerId.trim()) {
    return {
      providerId: resolved.providerId.trim(),
      ...(resolved.modelId?.trim() ? { modelId: resolved.modelId.trim() } : {}),
      ...(resolved.accountId?.trim() ? { accountId: resolved.accountId.trim() } : {}),
      ...(resolved.credentialFingerprint?.trim()
        ? { credentialFingerprint: resolved.credentialFingerprint.trim() }
        : {}),
    };
  }
  const providerId = override?.provider?.trim();
  if (!providerId) return undefined;
  const modelId = override?.model?.trim();
  return {
    providerId,
    ...(modelId ? { modelId } : {}),
  };
}

export function formatQuotaBlockedMessage(state: {
  scopeId: string;
  resetAtMs?: number;
  sanitizedReason: string;
}): string {
  const resetInfo =
    state.resetAtMs !== undefined
      ? `，预计恢复时间 ${new Date(state.resetAtMs).toISOString()}`
      : "，恢复时间未知（需手动复查或更换配置）";
  return `共享额度已用尽（${state.scopeId}）${resetInfo}${state.sanitizedReason ? `：${state.sanitizedReason}` : ""}`;
}

export function redactAssistantError(rawErrorMessage: string): string {
  return rawErrorMessage
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]")
    .replace(/(sk-[A-Za-z0-9_-]{8,})/g, "[REDACTED]")
    .replace(/((?:api[_-]?key|token|secret)\s*[:=]\s*)([^\s,;'"`]{6,})/gi, "$1[REDACTED]");
}
