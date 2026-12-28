/**
 * U06 annotations —— 契约类型零重复重导出与基础作用域/字节工具。
 *
 * 从 lib/conversation-annotations.ts 拆分而来（U06 · AG-06），
 * 除前端要求必填 workspaceId/branchId 的 SelectionScope 外，全部共享契约直接重导出自 @calcite/contract。
 */
import type { SelectionScope as ContractSelectionScope } from "@calcite/contract";

export type {
  AssetIsolationPolicy,
  LocateResult,
  SelectionBlob,
  SelectionBundle,
  SelectionConversationMode,
  SelectionDeliveryMode,
  SelectionEvidence,
  SelectionImagePayload,
  SelectionOrigin,
  SelectionPoint,
  SelectionRect,
  SelectionRef,
  SelectionRelation,
  SelectionSize,
  SelectionSpan,
  SelectionTarget,
  StoredSelection,
} from "@calcite/contract";

export type {
  SelectionAdapter,
  SelectionAdapterRegistryPort,
  SelectionCaptureContext,
  SelectionCaptureResult,
  SelectionRevealContext,
  SelectionRevealResult,
} from "@calcite/contract";

/** 前端草稿作用域（要求 workspaceId / branchId 必填，严禁串台）。 */
export type SelectionScope = Required<ContractSelectionScope>;

export const CLIENT_SELECTION_LIMITS = {
  maxItems: 12,
  maxImages: 8,
  maxRawImageBytes: 2 * 1024 * 1024,
  maxExcerptUtf8Bytes: 32 * 1024,
  maxInstructionUnits: 2000,
  maxBeforeAfterUnits: 32,
  maxImageEdgePx: 2048,
  maxTotalDecodedPixels: 16_000_000,
  clientRpcBudgetBytes: Math.floor(3.5 * 1024 * 1024),
} as const;

export const UNBOUND_SCOPE: SelectionScope = {
  workspaceId: "__unbound__",
  graphId: "__unbound__",
  branchId: "main",
  threadId: "__unbound__",
};

export function scopeKeyOf(scope: SelectionScope): string {
  return `${scope.workspaceId || "default"}::${scope.graphId || "__unbound__"}::${scope.branchId || "main"}::${scope.threadId || "__unbound__"}`;
}

export function isUnboundScope(scope: SelectionScope): boolean {
  return !scope.graphId || scope.graphId === "__unbound__" || !scope.threadId || scope.threadId === "__unbound__";
}

export const CIRCLED_DIGITS = [
  "①", "②", "③", "④", "⑤", "⑥", "⑦", "⑧", "⑨", "⑩",
  "⑪", "⑫", "⑬", "⑭", "⑮", "⑯", "⑰", "⑱", "⑲", "⑳",
] as const;

export function formatOrdinalBadge(ordinal: number): string {
  if (Number.isInteger(ordinal) && ordinal >= 1 && ordinal <= CIRCLED_DIGITS.length) {
    return CIRCLED_DIGITS[ordinal - 1]!;
  }
  return `[${ordinal}]`;
}

export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}
