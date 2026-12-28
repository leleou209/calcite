/**
 * U06 annotations —— 内存会话标注草稿控制器与流式 [[ref:N]] 引用解析。
 *
 * 从 lib/conversation-annotations.ts 拆分而来（U06 · AG-06）。
 * 严禁写入 localStorage；按 (workspaceId, graphId, branchId, threadId) 严格隔离。
 */
import { generateSelectionId } from "./selection-crypto-and-span.ts";
import {
  CIRCLED_DIGITS,
  CLIENT_SELECTION_LIMITS,
  formatOrdinalBadge,
  isUnboundScope,
  scopeKeyOf,
  UNBOUND_SCOPE,
  utf8ByteLength,
  type AssetIsolationPolicy,
  type SelectionBlob,
  type SelectionBundle,
  type SelectionConversationMode,
  type SelectionDeliveryMode,
  type SelectionEvidence,
  type SelectionOrigin,
  type SelectionRef,
  type SelectionRelation,
  type SelectionScope,
  type SelectionTarget,
} from "./selection-types.ts";

export interface SelectionCaptureInput {
  origin: SelectionOrigin;
  revision: string;
  target: SelectionTarget;
  snapshot: {
    label: string;
    excerpt?: string;
    images: SelectionEvidence[];
  };
  assetIsolation?: AssetIsolationPolicy;
  instruction?: string;
  blobs?: Record<string, string>;
}

export interface RemovedSelectionUndoEntry {
  item: SelectionRef;
  index: number;
  removedRelations: SelectionRelation[];
  blobs: Record<string, string>;
}

export interface SelectionDraftState {
  revision: number;
  nextOrdinal: number;
  items: SelectionRef[];
  relations: SelectionRelation[];
  blobs: Record<string, string>;
  delivery: SelectionDeliveryMode;
  mode: SelectionConversationMode;
  allowActions: boolean;
  undoStack: RemovedSelectionUndoEntry[];
  bufferReboundFrom?: Record<string, string>;
}

export interface DraftBudgetBreakdown {
  itemCount: number;
  uniqueImageCount: number;
  rawImageBytes: number;
  excerptUtf8Bytes: number;
  estimatedRpcUtf8Bytes: number;
  overBudget: boolean;
  reasons: string[];
  perItemBytes: Array<{ id: string; ordinal: number; label: string; bytes: number }>;
}

interface PendingFrozenDraft {
  requestId: string;
  content: string;
  bundle: SelectionBundle;
  snapshotState: SelectionDraftState;
}

function emptyDraft(): SelectionDraftState {
  return {
    revision: 0,
    nextOrdinal: 1,
    items: [],
    relations: [],
    blobs: {},
    delivery: "selectedEvidence",
    mode: "ask",
    allowActions: false,
    undoStack: [],
  };
}

function cloneDraft(d: SelectionDraftState): SelectionDraftState {
  return {
    revision: d.revision,
    nextOrdinal: d.nextOrdinal,
    items: d.items.map((it) => ({
      ...it,
      snapshot: { ...it.snapshot, images: it.snapshot.images.map((ev) => ({ ...ev })) },
    })),
    relations: d.relations.map((r) => ({ ...r })),
    blobs: { ...d.blobs },
    delivery: d.delivery,
    mode: d.mode,
    allowActions: d.allowActions,
    undoStack: [...d.undoStack],
    ...(d.bufferReboundFrom ? { bufferReboundFrom: { ...d.bufferReboundFrom } } : {}),
  };
}

function pruneUnusedBlobs(items: SelectionRef[], blobs: Record<string, string>): Record<string, string> {
  const needed = new Set<string>();
  for (const item of items) {
    for (const ev of item.snapshot.images) needed.add(ev.digest);
  }
  const next: Record<string, string> = {};
  for (const [digest, b64] of Object.entries(blobs)) {
    if (needed.has(digest)) next[digest] = b64;
  }
  return next;
}

export function deriveContentFromSelections(items: ReadonlyArray<SelectionRef>): string {
  const lines: string[] = [];
  for (const item of items) {
    const instr = item.instruction?.trim();
    if (instr) lines.push(`${formatOrdinalBadge(item.ordinal)} ${instr}`);
  }
  return lines.join("\n");
}

export function detectBrokenRefMentions(content: string, items: ReadonlyArray<{ ordinal: number }>): number[] {
  const active = new Set(items.map((i) => i.ordinal));
  const broken = new Set<number>();
  for (let i = 0; i < CIRCLED_DIGITS.length; i++) {
    const badge = CIRCLED_DIGITS[i]!;
    if (content.includes(badge) && !active.has(i + 1)) {
      broken.add(i + 1);
    }
  }
  const refRe = /\[\[ref:(\d+)\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = refRe.exec(content)) !== null) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n > 0 && !active.has(n)) broken.add(n);
  }
  return [...broken].sort((a, b) => a - b);
}

export function findDraftCropOnlyConflicts(
  items: ReadonlyArray<SelectionRef>,
  attachmentUris: ReadonlyArray<string>,
): string[] {
  if (attachmentUris.length === 0) return [];
  const attSet = new Set(attachmentUris.map((u) => u.trim().replace(/\\/g, "/")));
  const conflicts: string[] = [];
  for (const item of items) {
    if (item.assetIsolation === "cropOnly" && item.origin.kind === "asset") {
      const norm = item.origin.uri.trim().replace(/\\/g, "/");
      if (attSet.has(norm) && !conflicts.includes(norm)) conflicts.push(norm);
    }
  }
  return conflicts;
}

export class SelectionDraftController {
  private readonly drafts = new Map<string, SelectionDraftState>();
  private readonly pending = new Map<string, PendingFrozenDraft>();
  private readonly listeners = new Set<() => void>();

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    for (const l of this.listeners) l();
  }

  private ensure(scope: SelectionScope): SelectionDraftState {
    const key = scopeKeyOf(scope);
    let d = this.drafts.get(key);
    if (!d) {
      d = emptyDraft();
      this.drafts.set(key, d);
    }
    return d;
  }

  getDraft(scope: SelectionScope): SelectionDraftState {
    return cloneDraft(this.drafts.get(scopeKeyOf(scope)) ?? emptyDraft());
  }

  getDraftRevision(scope: SelectionScope): number {
    return this.drafts.get(scopeKeyOf(scope))?.revision ?? 0;
  }

  hasAnyUnsentDrafts(): boolean {
    for (const d of this.drafts.values()) {
      if (d.items.length > 0) return true;
    }
    return false;
  }

  adoptUnboundDraft(targetScope: SelectionScope): number {
    if (isUnboundScope(targetScope)) return 0;
    const unboundKey = scopeKeyOf(UNBOUND_SCOPE);
    const unbound = this.drafts.get(unboundKey);
    if (!unbound || unbound.items.length === 0) return 0;
    const target = this.ensure(targetScope);
    const idMap = new Map<string, string>();
    let added = 0;
    for (const item of unbound.items) {
      if (target.items.length >= CLIENT_SELECTION_LIMITS.maxItems) break;
      const newId = generateSelectionId("sel");
      idMap.set(item.id, newId);
      const ordinal = target.nextOrdinal++;
      target.items.push({ ...item, id: newId, ordinal });
      added++;
    }
    for (const rel of unbound.relations) {
      if (rel.kind === "compare" || rel.kind === "reference") {
        const s = idMap.get(rel.subject);
        const o = idMap.get(rel.other);
        if (s && o && s !== o) target.relations.push({ ...rel, subject: s, other: o });
      } else if (rel.kind === "preserve" || rel.kind === "assume") {
        const t = idMap.get(rel.targetId);
        if (t) target.relations.push({ ...rel, targetId: t });
      }
    }
    Object.assign(target.blobs, unbound.blobs);
    target.blobs = pruneUnusedBlobs(target.items, target.blobs);
    target.revision += 1;
    this.drafts.delete(unboundKey);
    this.emit();
    return added;
  }

  add(scope: SelectionScope, capture: SelectionCaptureInput, expectedRevision?: number): SelectionRef | null {
    const d = this.ensure(scope);
    if (expectedRevision !== undefined && d.revision !== expectedRevision) return null;
    if (d.items.length >= CLIENT_SELECTION_LIMITS.maxItems) {
      throw new Error(`单轮最多添加 ${CLIENT_SELECTION_LIMITS.maxItems} 条标注`);
    }
    const ordinal = d.nextOrdinal++;
    const item: SelectionRef = {
      id: generateSelectionId("sel"),
      ordinal,
      origin: capture.origin,
      revision: capture.revision,
      target: capture.target,
      snapshot: {
        label: capture.snapshot.label,
        ...(capture.snapshot.excerpt !== undefined ? { excerpt: capture.snapshot.excerpt } : {}),
        images: capture.snapshot.images.map((ev) => ({ ...ev })),
      },
      ...(capture.assetIsolation ? { assetIsolation: capture.assetIsolation } : {}),
      ...(capture.instruction?.trim() ? { instruction: capture.instruction.trim() } : {}),
    };
    d.items.push(item);
    if (capture.blobs) {
      for (const [digest, b64] of Object.entries(capture.blobs)) d.blobs[digest] = b64;
    }
    d.blobs = pruneUnusedBlobs(d.items, d.blobs);
    d.revision += 1;
    this.emit();
    return item;
  }

  replace(scope: SelectionScope, id: string, capture: SelectionCaptureInput): SelectionRef | null {
    const d = this.ensure(scope);
    const idx = d.items.findIndex((it) => it.id === id);
    if (idx < 0) return null;
    const prev = d.items[idx]!;
    const updated: SelectionRef = {
      id: prev.id,
      ordinal: prev.ordinal,
      origin: capture.origin,
      revision: capture.revision,
      target: capture.target,
      snapshot: {
        label: capture.snapshot.label,
        ...(capture.snapshot.excerpt !== undefined ? { excerpt: capture.snapshot.excerpt } : {}),
        images: capture.snapshot.images.map((ev) => ({ ...ev })),
      },
      ...(capture.assetIsolation !== undefined
        ? { assetIsolation: capture.assetIsolation }
        : prev.assetIsolation
          ? { assetIsolation: prev.assetIsolation }
          : {}),
      ...(capture.instruction !== undefined
        ? capture.instruction.trim()
          ? { instruction: capture.instruction.trim() }
          : {}
        : prev.instruction
          ? { instruction: prev.instruction }
          : {}),
    };
    d.items[idx] = updated;
    if (capture.blobs) {
      for (const [digest, b64] of Object.entries(capture.blobs)) d.blobs[digest] = b64;
    }
    d.blobs = pruneUnusedBlobs(d.items, d.blobs);
    d.revision += 1;
    this.emit();
    return updated;
  }

  updateInstruction(scope: SelectionScope, id: string, instruction: string): void {
    const d = this.ensure(scope);
    const item = d.items.find((it) => it.id === id);
    if (!item) return;
    const trimmed = instruction.trim();
    if (trimmed) item.instruction = trimmed;
    else delete item.instruction;
    d.revision += 1;
    this.emit();
  }

  setAssetIsolation(scope: SelectionScope, id: string, policy: AssetIsolationPolicy): void {
    const d = this.ensure(scope);
    const item = d.items.find((it) => it.id === id);
    if (!item) return;
    item.assetIsolation = policy;
    if (policy === "cropOnly") {
      item.snapshot.images = item.snapshot.images.filter((ev) => ev.role !== "overview");
      d.blobs = pruneUnusedBlobs(d.items, d.blobs);
    }
    d.revision += 1;
    this.emit();
  }

  remove(scope: SelectionScope, id: string): { removedRelations: SelectionRelation[] } {
    const d = this.ensure(scope);
    const idx = d.items.findIndex((it) => it.id === id);
    if (idx < 0) return { removedRelations: [] };
    const [removed] = d.items.splice(idx, 1);
    const keptRelations: SelectionRelation[] = [];
    const removedRelations: SelectionRelation[] = [];
    for (const rel of d.relations) {
      const referencesRemoved =
        rel.kind === "compare" || rel.kind === "reference"
          ? rel.subject === id || rel.other === id
          : rel.kind === "preserve" || rel.kind === "assume"
            ? rel.targetId === id
            : false;
      if (referencesRemoved) removedRelations.push(rel);
      else keptRelations.push(rel);
    }
    d.relations = keptRelations;
    const savedBlobs: Record<string, string> = {};
    for (const ev of removed!.snapshot.images) {
      if (d.blobs[ev.digest]) savedBlobs[ev.digest] = d.blobs[ev.digest]!;
    }
    d.undoStack.push({ item: removed!, index: idx, removedRelations, blobs: savedBlobs });
    if (d.undoStack.length > 20) d.undoStack.shift();
    d.blobs = pruneUnusedBlobs(d.items, d.blobs);
    d.revision += 1;
    this.emit();
    return { removedRelations };
  }

  undo(scope: SelectionScope): SelectionRef | null {
    const d = this.ensure(scope);
    const entry = d.undoStack.pop();
    if (!entry) return null;
    if (d.items.length >= CLIENT_SELECTION_LIMITS.maxItems) {
      d.undoStack.push(entry);
      return null;
    }
    const insertAt = Math.max(0, Math.min(d.items.length, entry.index));
    d.items.splice(insertAt, 0, entry.item);
    Object.assign(d.blobs, entry.blobs);
    const activeIds = new Set(d.items.map((it) => it.id));
    for (const rel of entry.removedRelations) {
      const valid =
        rel.kind === "compare" || rel.kind === "reference"
          ? activeIds.has(rel.subject) && activeIds.has(rel.other) && rel.subject !== rel.other
          : rel.kind === "preserve" || rel.kind === "assume"
            ? activeIds.has(rel.targetId)
            : false;
      if (valid) d.relations.push(rel);
    }
    d.revision += 1;
    this.emit();
    return entry.item;
  }

  rebindBufferToAsset(scope: SelectionScope, id: string, uri: string, newRevision: string, label?: string): boolean {
    const d = this.ensure(scope);
    const item = d.items.find((it) => it.id === id);
    if (!item || item.origin.kind !== "buffer") return false;
    const oldLabel = item.origin.label;
    item.origin = { kind: "asset", uri };
    item.revision = newRevision;
    if (label) item.snapshot.label = label;
    d.bufferReboundFrom = { ...(d.bufferReboundFrom ?? {}), [id]: oldLabel };
    d.revision += 1;
    this.emit();
    return true;
  }

  addRelation(scope: SelectionScope, relation: SelectionRelation): void {
    const d = this.ensure(scope);
    const activeIds = new Set(d.items.map((it) => it.id));
    if (relation.kind === "compare" || relation.kind === "reference") {
      if (!activeIds.has(relation.subject) || !activeIds.has(relation.other) || relation.subject === relation.other) {
        throw new Error("无效的关系指向或禁止自指");
      }
    } else if (relation.kind === "preserve" || relation.kind === "assume") {
      if (!activeIds.has(relation.targetId)) throw new Error("无效的约束/假设指向");
      if (relation.kind === "assume" && !relation.assumption.trim()) throw new Error("假设内容不能为空");
    }
    d.relations.push(relation);
    d.revision += 1;
    this.emit();
  }

  removeRelation(scope: SelectionScope, index: number): void {
    const d = this.ensure(scope);
    if (index < 0 || index >= d.relations.length) return;
    d.relations.splice(index, 1);
    d.revision += 1;
    this.emit();
  }

  setDelivery(scope: SelectionScope, delivery: SelectionDeliveryMode): void {
    const d = this.ensure(scope);
    d.delivery = delivery;
    d.revision += 1;
    this.emit();
  }

  setMode(scope: SelectionScope, mode: SelectionConversationMode): void {
    const d = this.ensure(scope);
    d.mode = mode;
    if (mode !== "ask") d.allowActions = false;
    d.revision += 1;
    this.emit();
  }

  setAllowActions(scope: SelectionScope, allow: boolean): void {
    const d = this.ensure(scope);
    d.allowActions = d.mode === "ask" ? allow : false;
    d.revision += 1;
    this.emit();
  }

  clearScope(scope: SelectionScope): void {
    if (this.drafts.delete(scopeKeyOf(scope))) this.emit();
  }

  estimateBudget(scope: SelectionScope, content: string): DraftBudgetBreakdown {
    const d = this.drafts.get(scopeKeyOf(scope)) ?? emptyDraft();
    const reasons: string[] = [];
    const seenDigests = new Set<string>();
    let rawImageBytes = 0;
    let totalDecodedPixels = 0;
    let excerptUtf8Bytes = 0;
    const perItemBytes: Array<{ id: string; ordinal: number; label: string; bytes: number }> = [];

    for (const item of d.items) {
      let itemBytes = utf8ByteLength(JSON.stringify(item));
      if (item.snapshot.excerpt) excerptUtf8Bytes += utf8ByteLength(item.snapshot.excerpt);
      for (const ev of item.snapshot.images) {
        const b64 = d.blobs[ev.digest] ?? "";
        itemBytes += b64.length;
        if (!seenDigests.has(ev.digest)) {
          seenDigests.add(ev.digest);
          rawImageBytes += Math.floor((b64.length * 3) / 4);
          totalDecodedPixels += ev.width * ev.height;
        }
      }
      perItemBytes.push({ id: item.id, ordinal: item.ordinal, label: item.snapshot.label, bytes: itemBytes });
    }

    const bundlePreview: SelectionBundle = {
      version: 1,
      requestId: "req-preview-00000000",
      items: d.items,
      ...(d.relations.length > 0 ? { relations: d.relations } : {}),
      delivery: d.delivery,
      ...(d.allowActions ? { allowActions: true } : {}),
      mode: d.mode,
      blobs: [...seenDigests].map((digest) => ({ digest, base64: d.blobs[digest] ?? "" })),
    };
    const estimatedRpcUtf8Bytes = utf8ByteLength(JSON.stringify({ content, selectionBundle: bundlePreview }));

    if (d.items.length > CLIENT_SELECTION_LIMITS.maxItems) reasons.push(`标注条数 ${d.items.length} 超过上限 ${CLIENT_SELECTION_LIMITS.maxItems}`);
    if (seenDigests.size > CLIENT_SELECTION_LIMITS.maxImages) reasons.push(`图片数 ${seenDigests.size} 超过上限 ${CLIENT_SELECTION_LIMITS.maxImages}`);
    if (rawImageBytes > CLIENT_SELECTION_LIMITS.maxRawImageBytes) reasons.push(`原始图片体积 ${(rawImageBytes / 1024 / 1024).toFixed(2)} MiB 超过 2.00 MiB`);
    if (totalDecodedPixels > CLIENT_SELECTION_LIMITS.maxTotalDecodedPixels) reasons.push(`总解码像素 ${(totalDecodedPixels / 1e6).toFixed(1)}M 超过 16M`);
    if (excerptUtf8Bytes > CLIENT_SELECTION_LIMITS.maxExcerptUtf8Bytes) reasons.push(`摘录体积 ${(excerptUtf8Bytes / 1024).toFixed(1)} KiB 超过 32 KiB`);
    if (estimatedRpcUtf8Bytes > CLIENT_SELECTION_LIMITS.clientRpcBudgetBytes) reasons.push(`完整请求体积 ${(estimatedRpcUtf8Bytes / 1024 / 1024).toFixed(2)} MiB 超过客户端预算 3.50 MiB`);

    return {
      itemCount: d.items.length,
      uniqueImageCount: seenDigests.size,
      rawImageBytes,
      excerptUtf8Bytes,
      estimatedRpcUtf8Bytes,
      overBudget: reasons.length > 0,
      reasons,
      perItemBytes,
    };
  }

  freeze(scope: SelectionScope, rawContent: string): { content: string; selectionBundle: SelectionBundle } {
    const key = scopeKeyOf(scope);
    const d = this.drafts.get(key);
    if (!d || d.items.length === 0) throw new Error("当前草稿为空，无需构造 selectionBundle");
    const content = rawContent.trim() || deriveContentFromSelections(d.items);
    if (!content) throw new Error("想问这几处什么？请填写问题或至少一条局部说明");
    const budget = this.estimateBudget(scope, content);
    if (budget.overBudget) throw new Error(`选区体积超限：${budget.reasons.join("；")}`);

    const requestId = generateSelectionId("req");
    const uniqueDigests = new Set<string>();
    for (const item of d.items) {
      for (const ev of item.snapshot.images) uniqueDigests.add(ev.digest);
    }
    const blobs: SelectionBlob[] = [];
    for (const digest of uniqueDigests) {
      const base64 = d.blobs[digest];
      if (!base64) throw new Error(`图片快照 ${digest.slice(0, 12)} 缺失，请重新选取`);
      blobs.push({ digest, base64 });
    }

    const selectionBundle: SelectionBundle = {
      version: 1,
      requestId,
      items: d.items.map((it) => ({
        ...it,
        snapshot: { ...it.snapshot, images: it.snapshot.images.map((ev) => ({ ...ev })) },
      })),
      ...(d.relations.length > 0 ? { relations: d.relations.map((r) => ({ ...r })) } : {}),
      delivery: d.delivery,
      ...(d.allowActions && d.mode === "ask" ? { allowActions: true } : {}),
      mode: d.mode,
      blobs,
    };

    const snapshotState = cloneDraft(d);
    this.pending.set(`${key}::${requestId}`, { requestId, content, bundle: selectionBundle, snapshotState });
    this.drafts.set(key, emptyDraft());
    this.emit();
    return { content, selectionBundle };
  }

  settle(scope: SelectionScope, requestId: string, result: "accepted" | "rejected" | "unknown"): void {
    const key = scopeKeyOf(scope);
    const pKey = `${key}::${requestId}`;
    const frozen = this.pending.get(pKey);
    if (!frozen || result === "unknown") return;
    this.pending.delete(pKey);
    if (result === "accepted") {
      this.emit();
      return;
    }
    const current = this.drafts.get(key);
    const restored = cloneDraft(frozen.snapshotState);
    if (current && current.items.length > 0) {
      const idMap = new Map<string, string>();
      for (const item of current.items) {
        if (restored.items.length >= CLIENT_SELECTION_LIMITS.maxItems) break;
        const ordinal = restored.nextOrdinal++;
        idMap.set(item.id, item.id);
        restored.items.push({ ...item, ordinal });
      }
      for (const rel of current.relations) {
        if (rel.kind === "compare" || rel.kind === "reference") {
          if (idMap.has(rel.subject) && idMap.has(rel.other)) restored.relations.push(rel);
        } else if ((rel.kind === "preserve" || rel.kind === "assume") && idMap.has(rel.targetId)) {
          restored.relations.push(rel);
        }
      }
      Object.assign(restored.blobs, current.blobs);
      restored.blobs = pruneUnusedBlobs(restored.items, restored.blobs);
    }
    restored.revision += 1;
    this.drafts.set(key, restored);
    this.emit();
  }

  getPending(scope: SelectionScope, requestId: string): SelectionBundle | undefined {
    return this.pending.get(`${scopeKeyOf(scope)}::${requestId}`)?.bundle;
  }
}

export type RefTextSegment =
  | { type: "text"; text: string }
  | { type: "ref"; ordinal: number; badge: string };

export function parseRefTokensStreaming(
  text: string,
  validOrdinals: ReadonlySet<number>,
  streaming = false,
): { segments: RefTextSegment[]; bufferedTail: string } {
  let body = text;
  let bufferedTail = "";
  if (streaming) {
    const partialMatch = body.match(/(\[(?:\[(?:r(?:e(?:f(?::(?:\d+(?:\])?)?)?)?)?)?)?)$/);
    if (partialMatch && partialMatch[1]) {
      bufferedTail = partialMatch[1];
      body = body.slice(0, body.length - bufferedTail.length);
    }
  }
  const segments: RefTextSegment[] = [];
  const re = /\[\[ref:(\d+)\]\]/g;
  let lastIdx = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    if (m.index > lastIdx) segments.push({ type: "text", text: body.slice(lastIdx, m.index) });
    const ordinal = Number(m[1]);
    if (validOrdinals.has(ordinal)) segments.push({ type: "ref", ordinal, badge: formatOrdinalBadge(ordinal) });
    else segments.push({ type: "text", text: m[0] });
    lastIdx = m.index + m[0].length;
  }
  if (lastIdx < body.length) segments.push({ type: "text", text: body.slice(lastIdx) });
  return { segments, bufferedTail };
}

export function normalizeRefMarkersForCopy(text: string, items: ReadonlyArray<{ ordinal: number }>): string {
  const valid = new Set(items.map((i) => i.ordinal));
  return text.replace(/\[\[ref:(\d+)\]\]/g, (raw, numStr) => {
    const n = Number(numStr);
    return valid.has(n) ? formatOrdinalBadge(n) : raw;
  });
}
