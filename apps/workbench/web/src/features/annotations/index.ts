/**
 * U06 annotations —— 跨媒介会话标注公开出口。
 */
export {
  CIRCLED_DIGITS,
  CLIENT_SELECTION_LIMITS,
  formatOrdinalBadge,
  isUnboundScope,
  scopeKeyOf,
  UNBOUND_SCOPE,
  utf8ByteLength,
  type AssetIsolationPolicy,
  type LocateResult,
  type SelectionAdapter,
  type SelectionAdapterRegistryPort,
  type SelectionBlob,
  type SelectionBundle,
  type SelectionCaptureContext,
  type SelectionCaptureResult,
  type SelectionConversationMode,
  type SelectionDeliveryMode,
  type SelectionEvidence,
  type SelectionImagePayload,
  type SelectionOrigin,
  type SelectionPoint,
  type SelectionRect,
  type SelectionRef,
  type SelectionRelation,
  type SelectionRevealContext,
  type SelectionRevealResult,
  type SelectionScope,
  type SelectionSize,
  type SelectionSpan,
  type SelectionTarget,
  type StoredSelection,
} from "./selection-types.ts";

export {
  buildSafeTextSpan,
  generateSelectionId,
  relocateTextSpan,
  sha256HexAsync,
  sha256HexSync,
} from "./selection-crypto-and-span.ts";

export {
  deriveContentFromSelections,
  detectBrokenRefMentions,
  findDraftCropOnlyConflicts,
  normalizeRefMarkersForCopy,
  parseRefTokensStreaming,
  SelectionDraftController,
  type DraftBudgetBreakdown,
  type RefTextSegment,
  type RemovedSelectionUndoEntry,
  type SelectionCaptureInput,
  type SelectionDraftState,
} from "./selection-draft-store.ts";

export {
  createSelectionAdapterRegistry,
  SelectionAdapterRegistry,
} from "./selection-adapter-registry.ts";
